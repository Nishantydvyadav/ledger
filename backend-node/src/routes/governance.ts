import { randomUUID } from "node:crypto";
import { Router } from "express";
import multer from "multer";
import path from "node:path";
import {
  asyncHandler,
  ensureAuditUnlocked,
  getCurrentUser,
  HttpError,
  mapDatasetRow,
  requireAuditor,
  requireClientOrAuditor,
  verifyAuditAccess,
} from "../core/rbac.js";
import {
  AskLedgerRequestSchema,
  ManagementLetterUpdateRequestSchema,
  MaterialityUpdateRequestSchema,
  MlAnomaliesRequestSchema,
  PbcCreateRequestSchema,
  PbcReviewRequestSchema,
  PbcUpdateRequestSchema,
  VendorNetworkRequestSchema,
  YoyCompareRequestSchema,
} from "../core/schemas.js";
import { db, parseJsonCol, toIsoStr } from "../db/client.js";
import {
  generateManagementLetterPdf,
  generatePdfWorkingPaper,
} from "../reports/pdfExporter.js";
import { generateExcelWorkingPaper } from "../reports/excelExporter.js";
import { generateWorkingPaperBundleZip } from "../reports/zipBundle.js";
import { askYourLedger } from "../services/askLedger.js";
import { computeSha256, saveImmutableFile } from "../services/ingestion.js";
import { computeDatasetIntegrity } from "../services/integrity.js";
import { draftManagementLetter, mapManagementLetterRow } from "../services/managementLetter.js";
import { getSavedMlAnomalies, runIsolationForestAnomalies } from "../services/mlAnomalies.js";
import { mapNotificationRow, notifyAssignedClients, notifyUser } from "../services/notifications.js";
import { ingestDatasetBytes } from "../services/seed.js";
import { analyzeVendorNetwork } from "../services/vendorNetwork.js";
import { compareYoyPeriods } from "../services/yoyCompare.js";

export const governanceRouter = Router();

const pbcUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
});

function mapPbcRow(r: Record<string, any>) {
  return {
    pbc_id: String(r.pbc_id),
    audit_id: String(r.audit_id),
    title: String(r.title),
    category: String(r.category || "transactions"),
    description: String(r.description || ""),
    due_date: r.due_date ? String(r.due_date) : null,
    status: String(r.status || "PENDING"),
    linked_dataset_id: r.linked_dataset_id ? String(r.linked_dataset_id) : null,
    linked_filename: r.linked_filename ? String(r.linked_filename) : null,
    client_note: String(r.client_note || ""),
    auditor_feedback: String(r.auditor_feedback || ""),
    created_by: String(r.created_by || "Lead Auditor"),
    created_at: toIsoStr(r.created_at) || new Date().toISOString(),
    updated_at: toIsoStr(r.updated_at) || new Date().toISOString(),
  };
}

function mapMaterialityRow(r: Record<string, any>) {
  return {
    audit_id: String(r.audit_id),
    benchmark_type: String(r.benchmark_type),
    benchmark_amount: Number(r.benchmark_amount),
    overall_pct: Number(r.overall_pct),
    performance_pct: Number(r.performance_pct),
    trivial_pct: Number(r.trivial_pct),
    overall_materiality: Number(r.overall_materiality),
    performance_materiality: Number(r.performance_materiality),
    clearly_trivial_threshold: Number(r.clearly_trivial_threshold),
    updated_by: String(r.updated_by),
    updated_at: toIsoStr(r.updated_at) || new Date().toISOString(),
  };
}

// --- Exports: PDF, Excel, ZIP ---
governanceRouter.get(
  "/audits/:auditId/export/pdf",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const audit = await verifyAuditAccess(String(req.params.auditId), user);
    if (user.role === "CLIENT" && !audit.shared_with_client) {
      throw new HttpError(
        403,
        "Working paper exports are only available once shared by your Auditor."
      );
    }
    const dsRows = await db.queryAll("SELECT * FROM datasets WHERE audit_id = ? ORDER BY uploaded_at ASC", [audit.id]);
    const findings = await db.queryAll(
      "SELECT * FROM transaction_findings WHERE audit_id = ? ORDER BY risk_score DESC",
      [audit.id]
    );

    const pdfBytes = await generatePdfWorkingPaper({
      audit,
      datasets: dsRows.map(mapDatasetRow),
      findings,
    });
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'EXPORT_PDF', ?, ?, ?)`,
      [audit.id, user.email, { bytes: pdfBytes.length, role: user.role }, new Date().toISOString()]
    );

    const fname = `LedgerPulse_WorkingPaper_${audit.financial_year.replace(/\s+/g, "_")}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
    res.send(pdfBytes);
  })
);

governanceRouter.get(
  "/audits/:auditId/export/xlsx",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const audit = await verifyAuditAccess(String(req.params.auditId), user);
    if (user.role === "CLIENT" && !audit.shared_with_client) {
      throw new HttpError(
        403,
        "Working paper exports are only available once shared by your Auditor."
      );
    }
    const dsRows = await db.queryAll("SELECT * FROM datasets WHERE audit_id = ? ORDER BY uploaded_at ASC", [audit.id]);
    const datasets = dsRows.map(mapDatasetRow);
    const findings = await db.queryAll(
      "SELECT * FROM transaction_findings WHERE audit_id = ? ORDER BY risk_score DESC",
      [audit.id]
    );
    const logs = await db.queryAll(
      "SELECT * FROM audit_logs WHERE audit_id = ? ORDER BY created_at DESC",
      [audit.id]
    );

    const integrityReports: Record<string, any>[] = [];
    for (const ds of datasets) {
      try {
        integrityReports.push(await computeDatasetIntegrity(ds));
      } catch {
        // skip if source missing
      }
    }

    const xlsxBytes = await generateExcelWorkingPaper({
      audit,
      datasets,
      findings,
      logs,
      integrityReports,
    });
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'EXPORT_XLSX', ?, ?, ?)`,
      [audit.id, user.email, { bytes: xlsxBytes.length, role: user.role }, new Date().toISOString()]
    );

    const fname = `LedgerPulse_WorkingPaper_${audit.financial_year.replace(/\s+/g, "_")}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
    res.send(xlsxBytes);
  })
);

governanceRouter.get(
  "/audits/:auditId/export-bundle",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const audit = await verifyAuditAccess(String(req.params.auditId), auditor, {
      requireOwner: true,
    });
    const dsRows = await db.queryAll("SELECT * FROM datasets WHERE audit_id = ? ORDER BY uploaded_at ASC", [audit.id]);
    const datasets = dsRows.map(mapDatasetRow);
    const findings = await db.queryAll(
      "SELECT * FROM transaction_findings WHERE audit_id = ? ORDER BY risk_score DESC",
      [audit.id]
    );
    const logs = await db.queryAll(
      "SELECT * FROM audit_logs WHERE audit_id = ? ORDER BY created_at DESC",
      [audit.id]
    );
    const letterRow = await db.queryOne(
      "SELECT * FROM management_letters WHERE audit_id = ? ORDER BY created_at DESC LIMIT 1",
      [audit.id]
    );
    const latestLetter = letterRow ? mapManagementLetterRow(letterRow) : null;

    const integrityReports: Record<string, any>[] = [];
    for (const ds of datasets) {
      try {
        integrityReports.push(await computeDatasetIntegrity(ds));
      } catch {
        // skip
      }
    }

    const zipBytes = await generateWorkingPaperBundleZip({
      audit,
      datasets,
      findings,
      logs,
      integrityReports,
      latestLetter,
    });

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'EXPORT_BUNDLE_ZIP', ?, ?, ?)`,
      [audit.id, auditor.email, { bytes: zipBytes.length, dataset_count: datasets.length }, new Date().toISOString()]
    );

    const fname = `LedgerPulse_WorkingPaperBundle_${audit.financial_year.replace(/\s+/g, "_")}.zip`;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
    res.send(zipBytes);
  })
);

// --- Ask Your Ledger (NLQ) ---
governanceRouter.post(
  "/audits/:auditId/ask-ledger",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = AskLedgerRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid query payload.");
    }
    const auditor = req.user!;
    const audit = await verifyAuditAccess(String(req.params.auditId), auditor, {
      requireOwner: true,
    });
    const dsRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [parsed.data.dataset_id, audit.id]
    );
    if (!dsRow) {
      throw new HttpError(404, "Dataset not found for this audit.");
    }
    const ds = mapDatasetRow(dsRow);

    let result: Record<string, any>;
    try {
      result = await askYourLedger(ds, parsed.data.question);
    } catch (err: any) {
      throw new HttpError(400, err?.message || "NLQ execution failed.");
    }

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'ASK_LEDGER_QUERY', ?, ?, ?)`,
      [
        audit.id,
        auditor.email,
        {
          dataset_id: ds.id,
          question: parsed.data.question,
          sql: result.sql,
          row_count: result.row_count,
          used_llm: result.used_llm,
        },
        new Date().toISOString(),
      ]
    );

    res.json(result);
  })
);

// --- Management Letters ---
governanceRouter.post(
  "/audits/:auditId/management-letter",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const letter = await draftManagementLetter(audit, auditor.email);
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'MANAGEMENT_LETTER_DRAFTED', ?, ?, ?)`,
      [audit.id, auditor.email, { letter_id: letter.id, model_used: letter.model_used }, new Date().toISOString()]
    );
    res.json(letter);
  })
);

governanceRouter.get(
  "/audits/:auditId/management-letters",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    const rows = await db.queryAll(
      "SELECT * FROM management_letters WHERE audit_id = ? ORDER BY created_at DESC",
      [audit.id]
    );
    res.json(rows.map(mapManagementLetterRow));
  })
);

governanceRouter.patch(
  "/audits/:auditId/management-letters/:letterId",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = ManagementLetterUpdateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid management letter payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const row = await db.queryOne(
      "SELECT * FROM management_letters WHERE id = ? AND audit_id = ?",
      [String(req.params.letterId), audit.id]
    );
    if (!row) {
      throw new HttpError(404, "Management letter not found.");
    }
    const letter = mapManagementLetterRow(row);
    const nowIso = new Date().toISOString();

    await db.execute(
      `UPDATE management_letters
       SET title = ?, executive_summary = ?, findings_json = ?, edited_markdown = ?, updated_at = ?
       WHERE id = ?`,
      [
        payload.title !== undefined && payload.title !== null ? payload.title : letter.title,
        payload.executive_summary !== undefined && payload.executive_summary !== null
          ? payload.executive_summary
          : letter.executive_summary,
        payload.findings !== undefined && payload.findings !== null ? payload.findings : letter.findings,
        payload.edited_markdown !== undefined ? payload.edited_markdown : letter.edited_markdown,
        nowIso,
        letter.id,
      ]
    );
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'MANAGEMENT_LETTER_UPDATED', ?, ?, ?)`,
      [audit.id, auditor.email, { letter_id: letter.id }, nowIso]
    );
    const updated = await db.queryOne("SELECT * FROM management_letters WHERE id = ?", [letter.id]);
    res.json(mapManagementLetterRow(updated!));
  })
);

governanceRouter.get(
  "/audits/:auditId/management-letters/:letterId/pdf",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const audit = await verifyAuditAccess(String(req.params.auditId), auditor, {
      requireOwner: true,
    });
    const row = await db.queryOne(
      "SELECT * FROM management_letters WHERE id = ? AND audit_id = ?",
      [String(req.params.letterId), audit.id]
    );
    if (!row) {
      throw new HttpError(404, "Management letter not found.");
    }
    const letter = mapManagementLetterRow(row);
    const pdfBytes = await generateManagementLetterPdf({ audit, letter });

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'EXPORT_MANAGEMENT_LETTER_PDF', ?, ?, ?)`,
      [audit.id, auditor.email, { letter_id: letter.id, bytes: pdfBytes.length }, new Date().toISOString()]
    );

    const fname = `LedgerPulse_ManagementLetter_${audit.financial_year.replace(/\s+/g, "_")}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
    res.send(pdfBytes);
  })
);

// --- ML Isolation Forest Anomalies ---
governanceRouter.post(
  "/audits/:auditId/ml-anomalies",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = MlAnomaliesRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid ML payload.");
    }
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const dsRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [parsed.data.dataset_id, audit.id]
    );
    if (!dsRow) {
      throw new HttpError(404, "Dataset not found for this audit.");
    }
    const ds = mapDatasetRow(dsRow);

    let result: Record<string, any>;
    try {
      result = await runIsolationForestAnomalies(audit, ds, parsed.data.contamination);
    } catch (err: any) {
      throw new HttpError(400, err?.message || "ML Isolation Forest failed.");
    }

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'ML_ISOLATION_FOREST_RUN', ?, ?, ?)`,
      [
        audit.id,
        auditor.email,
        {
          dataset_id: ds.id,
          contamination: parsed.data.contamination,
          flagged_count: result.flagged_count,
          novel_ml_only_count: result.novel_ml_only_count,
        },
        new Date().toISOString(),
      ]
    );
    res.json(result);
  })
);

governanceRouter.get(
  "/audits/:auditId/ml-anomalies",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    const datasetId = String(req.query.dataset_id || "");
    if (!datasetId) {
      throw new HttpError(422, "Query parameter 'dataset_id' is required.");
    }
    const dsRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [datasetId, audit.id]
    );
    if (!dsRow) {
      throw new HttpError(404, "Dataset not found for this audit.");
    }
    res.json(await getSavedMlAnomalies(audit, mapDatasetRow(dsRow)));
  })
);

// --- PBC Requests ---
governanceRouter.get(
  "/audits/:auditId/pbc",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!);
    const rows = await db.queryAll(
      "SELECT * FROM pbc_requests WHERE audit_id = ? ORDER BY created_at DESC",
      [audit.id]
    );
    res.json(rows.map(mapPbcRow));
  })
);

governanceRouter.post(
  "/audits/:auditId/pbc",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = PbcCreateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid PBC payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const pbcId = randomUUID();
    const nowIso = new Date().toISOString();

    await db.execute(
      `INSERT INTO pbc_requests (
        pbc_id, audit_id, title, category, description, due_date, status,
        client_note, auditor_feedback, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', '', '', ?, ?, ?)`,
      [
        pbcId,
        audit.id,
        payload.title.trim(),
        payload.category,
        payload.description.trim(),
        payload.due_date ?? null,
        auditor.email,
        nowIso,
        nowIso,
      ]
    );
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'PBC_CREATED', ?, ?, ?)`,
      [audit.id, auditor.email, { pbc_id: pbcId, title: payload.title.trim(), category: payload.category }, nowIso]
    );

    await notifyAssignedClients({
      auditId: audit.id,
      notifType: "PBC_CREATED",
      title: `New PBC Document Request: ${payload.title.trim()}`,
      message: `${auditor.full_name} requested '${payload.title.trim()}'${payload.due_date ? ` (due ${payload.due_date})` : ""}.`,
    });

    const row = await db.queryOne("SELECT * FROM pbc_requests WHERE pbc_id = ?", [pbcId]);
    res.json(mapPbcRow(row!));
  })
);

governanceRouter.patch(
  "/audits/:auditId/pbc/:pbcId",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = PbcUpdateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid PBC update payload.");
    }
    const payload = parsed.data;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), req.user!, { requireOwner: true })
    );
    const row = await db.queryOne(
      "SELECT * FROM pbc_requests WHERE pbc_id = ? AND audit_id = ?",
      [String(req.params.pbcId), audit.id]
    );
    if (!row) {
      throw new HttpError(404, "PBC request not found");
    }
    const pbc = mapPbcRow(row);
    const nowIso = new Date().toISOString();

    await db.execute(
      `UPDATE pbc_requests
       SET title = ?, category = ?, description = ?, due_date = ?, updated_at = ?
       WHERE pbc_id = ?`,
      [
        payload.title !== undefined && payload.title !== null ? payload.title.trim() : pbc.title,
        payload.category !== undefined && payload.category !== null ? payload.category : pbc.category,
        payload.description !== undefined && payload.description !== null
          ? payload.description.trim()
          : pbc.description,
        payload.due_date !== undefined ? payload.due_date : pbc.due_date,
        nowIso,
        pbc.pbc_id,
      ]
    );

    const updated = await db.queryOne("SELECT * FROM pbc_requests WHERE pbc_id = ?", [pbc.pbc_id]);
    res.json(mapPbcRow(updated!));
  })
);

governanceRouter.delete(
  "/audits/:auditId/pbc/:pbcId",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const row = await db.queryOne(
      "SELECT * FROM pbc_requests WHERE pbc_id = ? AND audit_id = ?",
      [String(req.params.pbcId), audit.id]
    );
    if (!row) {
      throw new HttpError(404, "PBC request not found");
    }
    await db.execute("DELETE FROM pbc_requests WHERE pbc_id = ?", [String(row.pbc_id)]);
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'PBC_DELETED', ?, ?, ?)`,
      [audit.id, auditor.email, { pbc_id: row.pbc_id, title: row.title }, new Date().toISOString()]
    );
    res.json({ deleted: true, pbc_id: String(row.pbc_id) });
  })
);

governanceRouter.post(
  "/audits/:auditId/pbc/:pbcId/review",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = PbcReviewRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid PBC review payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const row = await db.queryOne(
      "SELECT * FROM pbc_requests WHERE pbc_id = ? AND audit_id = ?",
      [String(req.params.pbcId), audit.id]
    );
    if (!row) {
      throw new HttpError(404, "PBC request not found");
    }
    const nowIso = new Date().toISOString();

    await db.execute(
      "UPDATE pbc_requests SET status = ?, auditor_feedback = ?, updated_at = ? WHERE pbc_id = ?",
      [payload.status, payload.auditor_feedback.trim(), nowIso, String(row.pbc_id)]
    );
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'PBC_REVIEWED', ?, ?, ?)`,
      [
        audit.id,
        auditor.email,
        { pbc_id: row.pbc_id, status: payload.status, feedback: payload.auditor_feedback.trim() },
        nowIso,
      ]
    );

    const notifType = payload.status === "REJECTED" ? "PBC_REJECTED" : "PBC_VERIFIED";
    await notifyAssignedClients({
      auditId: audit.id,
      notifType,
      title: `PBC ${payload.status === "REJECTED" ? "Rejected" : "Verified"}: ${row.title}`,
      message: payload.auditor_feedback.trim() || `${auditor.full_name} marked '${row.title}' as ${payload.status}.`,
    });

    const updated = await db.queryOne("SELECT * FROM pbc_requests WHERE pbc_id = ?", [String(row.pbc_id)]);
    res.json(mapPbcRow(updated!));
  })
);

governanceRouter.post(
  "/audits/:auditId/pbc/:pbcId/upload",
  requireClientOrAuditor,
  pbcUpload.single("file"),
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), user)
    );
    const row = await db.queryOne(
      "SELECT * FROM pbc_requests WHERE pbc_id = ? AND audit_id = ?",
      [String(req.params.pbcId), audit.id]
    );
    if (!row) {
      throw new HttpError(404, "PBC request not found");
    }
    const item = mapPbcRow(row);
    const file = req.file;
    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new HttpError(400, "Uploaded file is empty");
    }

    const filename = file.originalname || "pbc_evidence";
    const ext = path.extname(filename).toLowerCase();
    const clientNote = String(req.body?.client_note || "").trim();
    let linkedDatasetId: string | null = item.linked_dataset_id;

    if (
      ["transactions", "purchase_orders", "grns"].includes(item.category) &&
      [".csv", ".xlsx", ".xls", ".json"].includes(ext)
    ) {
      try {
        const ds = await ingestDatasetBytes({
          audit,
          datasetType: item.category as any,
          filename,
          content: file.buffer,
          autoConfirm: false,
          replaceDatasetId: item.linked_dataset_id,
          actor: user.email,
        });
        linkedDatasetId = ds.id;
      } catch (err: any) {
        throw new HttpError(400, `Failed to parse uploaded file: ${err?.message || err}`);
      }
    } else {
      const sha256Hex = computeSha256(file.buffer);
      saveImmutableFile(audit.id, item.pbc_id, filename, file.buffer, sha256Hex);
    }

    const nowIso = new Date().toISOString();
    await db.execute(
      `UPDATE pbc_requests
       SET status = 'UPLOADED', client_note = ?, linked_filename = ?, linked_dataset_id = ?, updated_at = ?
       WHERE pbc_id = ?`,
      [clientNote, filename, linkedDatasetId, nowIso, item.pbc_id]
    );
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'PBC_EVIDENCE_UPLOADED', ?, ?, ?)`,
      [
        audit.id,
        user.email,
        { pbc_id: item.pbc_id, title: item.title, filename, linked_dataset_id: linkedDatasetId },
        nowIso,
      ]
    );

    if (user.role === "CLIENT") {
      await notifyUser({
        recipientUserId: audit.owner_id,
        auditId: audit.id,
        notifType: "PBC_UPLOADED",
        title: `PBC Fulfilled: ${item.title}`,
        message: `${user.full_name} uploaded '${filename}' for '${item.title}'.`,
      });
    }

    const updated = await db.queryOne("SELECT * FROM pbc_requests WHERE pbc_id = ?", [item.pbc_id]);
    res.json(mapPbcRow(updated!));
  })
);

// --- Materiality Config ---
governanceRouter.get(
  "/audits/:auditId/materiality",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    const row = await db.queryOne("SELECT * FROM materiality_configs WHERE audit_id = ?", [audit.id]);
    if (row) {
      res.json(mapMaterialityRow(row));
      return;
    }
    res.json({
      audit_id: audit.id,
      benchmark_type: "REVENUE",
      benchmark_amount: 10_000_000.0,
      overall_pct: 1.0,
      performance_pct: 75.0,
      trivial_pct: 5.0,
      overall_materiality: 100_000.0,
      performance_materiality: 75_000.0,
      clearly_trivial_threshold: 5_000.0,
      updated_by: "System Default",
      updated_at: audit.updated_at,
    });
  })
);

governanceRouter.put(
  "/audits/:auditId/materiality",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = MaterialityUpdateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid materiality payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );

    const overall = Math.round(payload.benchmark_amount * (payload.overall_pct / 100.0) * 100) / 100;
    const perf = Math.round(overall * (payload.performance_pct / 100.0) * 100) / 100;
    const trivial = Math.round(overall * (payload.trivial_pct / 100.0) * 100) / 100;
    const nowIso = new Date().toISOString();

    const existing = await db.queryOne("SELECT audit_id FROM materiality_configs WHERE audit_id = ?", [
      audit.id,
    ]);
    if (existing) {
      await db.execute(
        `UPDATE materiality_configs
         SET benchmark_type = ?, benchmark_amount = ?, overall_pct = ?, performance_pct = ?,
             trivial_pct = ?, overall_materiality = ?, performance_materiality = ?,
             clearly_trivial_threshold = ?, updated_by = ?, updated_at = ?
         WHERE audit_id = ?`,
        [
          payload.benchmark_type,
          payload.benchmark_amount,
          payload.overall_pct,
          payload.performance_pct,
          payload.trivial_pct,
          overall,
          perf,
          trivial,
          auditor.email,
          nowIso,
          audit.id,
        ]
      );
    } else {
      await db.execute(
        `INSERT INTO materiality_configs (
          audit_id, benchmark_type, benchmark_amount, overall_pct, performance_pct, trivial_pct,
          overall_materiality, performance_materiality, clearly_trivial_threshold, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          audit.id,
          payload.benchmark_type,
          payload.benchmark_amount,
          payload.overall_pct,
          payload.performance_pct,
          payload.trivial_pct,
          overall,
          perf,
          trivial,
          auditor.email,
          nowIso,
        ]
      );
    }

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'MATERIALITY_UPDATED', ?, ?, ?)`,
      [
        audit.id,
        auditor.email,
        {
          benchmark_type: payload.benchmark_type,
          overall_materiality: overall,
          performance_materiality: perf,
          clearly_trivial_threshold: trivial,
        },
        nowIso,
      ]
    );

    const row = await db.queryOne("SELECT * FROM materiality_configs WHERE audit_id = ?", [audit.id]);
    res.json(mapMaterialityRow(row!));
  })
);

// --- Vendor Network & YoY Comparison ---
governanceRouter.post(
  "/audits/:auditId/vendor-network",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = VendorNetworkRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid vendor network payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const audit = await verifyAuditAccess(String(req.params.auditId), auditor, {
      requireOwner: true,
    });

    const vRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [payload.vendor_dataset_id, audit.id]
    );
    if (!vRow) {
      throw new HttpError(404, "Vendor Master dataset not found for this audit.");
    }
    let eDs = null;
    if (payload.employee_dataset_id) {
      const eRow = await db.queryOne(
        "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
        [payload.employee_dataset_id, audit.id]
      );
      if (!eRow) {
        throw new HttpError(404, "Employee Master dataset not found for this audit.");
      }
      eDs = mapDatasetRow(eRow);
    }

    let result: Record<string, any>;
    try {
      result = await analyzeVendorNetwork(mapDatasetRow(vRow), eDs);
    } catch (err: any) {
      throw new HttpError(400, err?.message || "Vendor network analysis failed.");
    }

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'VENDOR_NETWORK_ANALYZED', ?, ?, ?)`,
      [
        audit.id,
        auditor.email,
        {
          vendor_dataset_id: payload.vendor_dataset_id,
          employee_dataset_id: payload.employee_dataset_id ?? null,
          conflict_count: result.conflict_count,
        },
        new Date().toISOString(),
      ]
    );

    res.json(result);
  })
);

governanceRouter.post(
  "/audits/:auditId/yoy-compare",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = YoyCompareRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid YoY compare payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const audit = await verifyAuditAccess(String(req.params.auditId), auditor, {
      requireOwner: true,
    });

    const pRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [payload.prior_dataset_id, audit.id]
    );
    const cRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [payload.current_dataset_id, audit.id]
    );
    if (!pRow || !cRow) {
      throw new HttpError(404, "Prior or current period dataset not found for this audit.");
    }

    let result: Record<string, any>;
    try {
      result = await compareYoyPeriods(mapDatasetRow(pRow), mapDatasetRow(cRow), payload.group_by);
    } catch (err: any) {
      throw new HttpError(400, err?.message || "YoY comparison failed.");
    }

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'YOY_COMPARISON_EXECUTED', ?, ?, ?)`,
      [
        audit.id,
        auditor.email,
        {
          prior_dataset_id: payload.prior_dataset_id,
          current_dataset_id: payload.current_dataset_id,
          group_by: payload.group_by,
          entity_count: result.summary?.entity_count,
        },
        new Date().toISOString(),
      ]
    );

    res.json(result);
  })
);

// --- Notifications Center ---
governanceRouter.get(
  "/notifications",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const rows = await db.queryAll(
      "SELECT * FROM notifications WHERE recipient_user_id = ? ORDER BY created_at DESC LIMIT 40",
      [user.user_id]
    );
    const unreadRow = await db.queryOne<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM notifications WHERE recipient_user_id = ? AND is_read = ?",
      [user.user_id, false]
    );
    res.json({
      items: rows.map(mapNotificationRow),
      unread_count: Number(unreadRow?.cnt ?? 0),
    });
  })
);

governanceRouter.patch(
  "/notifications/:notificationId/read",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const row = await db.queryOne(
      "SELECT * FROM notifications WHERE notification_id = ? AND recipient_user_id = ?",
      [String(req.params.notificationId), user.user_id]
    );
    if (!row) {
      throw new HttpError(404, "Notification not found");
    }
    await db.execute("UPDATE notifications SET is_read = ? WHERE notification_id = ?", [
      true,
      String(row.notification_id),
    ]);
    const updated = await db.queryOne("SELECT * FROM notifications WHERE notification_id = ?", [
      String(row.notification_id),
    ]);
    res.json(mapNotificationRow(updated!));
  })
);

governanceRouter.post(
  "/notifications/read-all",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const resExec = await db.execute(
      "UPDATE notifications SET is_read = ? WHERE recipient_user_id = ? AND is_read = ?",
      [true, user.user_id, false]
    );
    res.json({ marked_read: Number(resExec.rowCount || 0) });
  })
);
