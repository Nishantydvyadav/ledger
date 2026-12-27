import { Router } from "express";
import fs from "node:fs";
import multer from "multer";
import {
  asyncHandler,
  ensureAuditUnlocked,
  HttpError,
  mapDatasetRow,
  requireAuditor,
  requireClientOrAuditor,
  verifyAuditAccess,
  verifyDatasetAccess,
  type DatasetRecord,
} from "../core/rbac.js";
import {
  DatasetExtractRequestSchema,
  DatasetFormulaRequestSchema,
  DatasetJoinRequestSchema,
  DatasetPivotRequestSchema,
  DatasetSampleRequestSchema,
  DatasetTransformRequestSchema,
  MappingConfirmRequestSchema,
} from "../core/schemas.js";
import { db } from "../db/client.js";
import {
  executeDirectExtraction,
  executeStatisticalSampling,
} from "../services/governance.js";
import { jsonSafeRow, loadTabularFromPath } from "../services/ingestion.js";
import { computeDatasetIntegrity } from "../services/integrity.js";
import { notifyUser } from "../services/notifications.js";
import { executeDatasetPivot, getDatasetDistinctValues } from "../services/pivot.js";
import {
  applyCalculatedFormula,
  applyTransformPipeline,
  executeCrossSheetJoin,
} from "../services/powerQuery.js";
import { ingestDatasetBytes } from "../services/seed.js";

export const datasetsRouter = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
});

const VALID_DATASET_TYPES = new Set([
  "transactions",
  "purchase_orders",
  "grns",
  "vendor_master",
  "employee_master",
]);

datasetsRouter.post(
  "/audits/:auditId/datasets/upload",
  requireClientOrAuditor,
  upload.single("file"),
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), user)
    );
    const file = req.file;
    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new HttpError(400, "Uploaded file is empty");
    }

    const rawType = String(req.body?.dataset_type || "transactions");
    if (!VALID_DATASET_TYPES.has(rawType)) {
      throw new HttpError(422, `Invalid dataset_type '${rawType}'.`);
    }
    const datasetType = rawType as DatasetRecord["dataset_type"];
    const replaceDatasetId = req.body?.replace_dataset_id ? String(req.body.replace_dataset_id) : null;

    let ds: DatasetRecord;
    try {
      ds = await ingestDatasetBytes({
        audit,
        datasetType,
        filename: file.originalname || "upload.csv",
        content: file.buffer,
        autoConfirm: false,
        replaceDatasetId,
        actor: user.email,
      });
    } catch (err: any) {
      if (err?.message === "Target dataset to replace was not found") {
        throw new HttpError(404, err.message);
      }
      throw new HttpError(400, `Failed to parse uploaded file: ${err?.message || err}`);
    }

    if (user.role === "CLIENT") {
      await notifyUser({
        recipientUserId: audit.owner_id,
        auditId: audit.id,
        notifType: "CLIENT_UPLOAD",
        title: `Client Evidence Uploaded: ${ds.filename}`,
        message: `${user.full_name} (${user.organization_name}) uploaded ${ds.row_count} rows under '${ds.dataset_type}'.`,
      });
    }

    res.json(ds);
  })
);

datasetsRouter.delete(
  "/audits/:auditId/datasets/:datasetId",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const datasetId = String(req.params.datasetId);
    const dsRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [datasetId, audit.id]
    );
    if (!dsRow) {
      throw new HttpError(404, "Dataset not found");
    }
    const ds = mapDatasetRow(dsRow);

    await db.execute("DELETE FROM datasets WHERE id = ?", [ds.id]);
    await db.execute("DELETE FROM transaction_findings WHERE audit_id = ?", [audit.id]);

    const rem = await db.queryOne<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM datasets WHERE audit_id = ?",
      [audit.id]
    );
    const newStatus = Number(rem?.cnt ?? 0) > 0 ? "uploaded" : "created";
    const nowIso = new Date().toISOString();

    await db.execute(
      "UPDATE audits SET summary_json = NULL, status = ?, updated_at = ? WHERE id = ?",
      [newStatus, nowIso, audit.id]
    );
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'DATASET_REMOVED', 'Lead Auditor', ?, ?)`,
      [audit.id, { dataset_id: ds.id, filename: ds.filename, dataset_type: ds.dataset_type }, nowIso]
    );

    res.json({ deleted: true, id: ds.id });
  })
);

datasetsRouter.get(
  "/audits/:auditId/datasets/:datasetId/download",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!);
    const dsRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [String(req.params.datasetId), audit.id]
    );
    if (!dsRow) {
      throw new HttpError(404, "Dataset not found");
    }
    const ds = mapDatasetRow(dsRow);
    if (!ds.file_path || !fs.existsSync(ds.file_path)) {
      throw new HttpError(404, "Source file is no longer present on disk");
    }

    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${ds.filename}"`);
    res.send(fs.readFileSync(ds.file_path));
  })
);

datasetsRouter.get(
  "/audits/:auditId/datasets/:datasetId/preview",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!);
    const dsRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [String(req.params.datasetId), audit.id]
    );
    if (!dsRow) {
      throw new HttpError(404, "Dataset not found");
    }
    const ds = mapDatasetRow(dsRow);
    if (!ds.file_path || !fs.existsSync(ds.file_path)) {
      throw new HttpError(404, "Source file is no longer present on disk");
    }

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const page = Math.max(1, Number(req.query.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(req.query.page_size || 50)));

    const loaded = loadTabularFromPath(ds.file_path);
    let pageRows: Record<string, any>[];
    let totalMatching: number;

    if (search) {
      const needle = search.toLowerCase();
      const filtered = loaded.rows
        .slice(0, 5000)
        .map(jsonSafeRow)
        .filter((row) =>
          Object.values(row).some((v) => v !== null && String(v).toLowerCase().includes(needle))
        );
      totalMatching = filtered.length;
      const start = (page - 1) * pageSize;
      pageRows = filtered.slice(start, start + pageSize);
    } else {
      totalMatching = ds.row_count;
      const start = (page - 1) * pageSize;
      pageRows = loaded.rows.slice(start, start + pageSize).map(jsonSafeRow);
    }

    res.json({
      dataset: {
        id: ds.id,
        filename: ds.filename,
        dataset_type: ds.dataset_type,
        row_count: ds.row_count,
        encoding: ds.diagnostics_json?.encoding || "utf-8",
        sha256_hash: ds.sha256_hash,
        uploaded_at: ds.uploaded_at,
        columns: loaded.columns,
      },
      rows: pageRows,
      total_matching: totalMatching,
      page,
      page_size: pageSize,
    });
  })
);

datasetsRouter.get(
  "/audits/:auditId/datasets/:datasetId/integrity",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    const dsRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [String(req.params.datasetId), audit.id]
    );
    if (!dsRow) {
      throw new HttpError(404, "Dataset not found");
    }
    const ds = mapDatasetRow(dsRow);
    if (!ds.file_path || !fs.existsSync(ds.file_path)) {
      throw new HttpError(404, "Source file is no longer present on disk");
    }
    res.json(await computeDatasetIntegrity(ds));
  })
);

datasetsRouter.post(
  "/audits/:auditId/datasets/:datasetId/confirm-mapping",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = MappingConfirmRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid mapping payload.");
    }
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const dsRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [String(req.params.datasetId), audit.id]
    );
    if (!dsRow) {
      throw new HttpError(404, "Dataset not found");
    }
    const ds = mapDatasetRow(dsRow);
    const nowIso = new Date().toISOString();

    await db.execute(
      "UPDATE datasets SET confirmed_mapping_json = ?, mapping_confirmed = ? WHERE id = ?",
      [parsed.data.mapping, true, ds.id]
    );
    if (audit.status === "created" || audit.status === "uploaded") {
      await db.execute("UPDATE audits SET status = 'mapped', updated_at = ? WHERE id = ?", [
        nowIso,
        audit.id,
      ]);
    }
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'MAPPING_CONFIRMED', 'Lead Auditor', ?, ?)`,
      [audit.id, { dataset_id: ds.id, filename: ds.filename, mapping: parsed.data.mapping }, nowIso]
    );

    const updated = await db.queryOne("SELECT * FROM datasets WHERE id = ?", [ds.id]);
    res.json(mapDatasetRow(updated!));
  })
);

datasetsRouter.post(
  "/datasets/:datasetId/extract",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = DatasetExtractRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid extract payload.");
    }
    const { dataset, audit } = await verifyDatasetAccess(String(req.params.datasetId), req.user!, {
      requireOwner: true,
    });
    if (!parsed.data.preview_only) {
      ensureAuditUnlocked(audit);
    }
    try {
      res.json(await executeDirectExtraction(dataset, parsed.data));
    } catch (err: any) {
      throw new HttpError(400, err?.message || "Extraction failed.");
    }
  })
);

datasetsRouter.post(
  "/datasets/:datasetId/sample",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = DatasetSampleRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid sampling payload.");
    }
    const { dataset, audit } = await verifyDatasetAccess(String(req.params.datasetId), req.user!, {
      requireOwner: true,
    });
    ensureAuditUnlocked(audit);
    try {
      res.json(await executeStatisticalSampling(dataset, parsed.data));
    } catch (err: any) {
      throw new HttpError(400, err?.message || "Sampling failed.");
    }
  })
);

datasetsRouter.post(
  "/datasets/:datasetId/pivot",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = DatasetPivotRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid pivot payload.");
    }
    const { dataset } = await verifyDatasetAccess(String(req.params.datasetId), req.user!, {
      requireOwner: true,
    });
    try {
      res.json(await executeDatasetPivot(dataset, parsed.data));
    } catch (err: any) {
      throw new HttpError(400, err?.message || "Pivot failed.");
    }
  })
);

datasetsRouter.get(
  "/datasets/:datasetId/distinct-values",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const { dataset } = await verifyDatasetAccess(String(req.params.datasetId), req.user!, {
      requireOwner: true,
    });
    const field = typeof req.query.field === "string" ? req.query.field : "";
    if (!field) {
      throw new HttpError(422, "Query parameter 'field' is required.");
    }
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit || 200)));
    try {
      res.json(await getDatasetDistinctValues(dataset, field, limit));
    } catch (err: any) {
      throw new HttpError(400, err?.message || "Failed to fetch distinct values.");
    }
  })
);

datasetsRouter.post(
  "/datasets/:datasetId/transform",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = DatasetTransformRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid transform payload.");
    }
    const { dataset, audit } = await verifyDatasetAccess(String(req.params.datasetId), req.user!, {
      requireOwner: true,
    });
    if (!parsed.data.preview_only) ensureAuditUnlocked(audit);
    try {
      res.json(await applyTransformPipeline(dataset, parsed.data));
    } catch (err: any) {
      throw new HttpError(400, err?.message || "Transform pipeline failed.");
    }
  })
);

datasetsRouter.post(
  "/datasets/:datasetId/formula",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = DatasetFormulaRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid formula payload.");
    }
    const { dataset, audit } = await verifyDatasetAccess(String(req.params.datasetId), req.user!, {
      requireOwner: true,
    });
    if (!parsed.data.preview_only) ensureAuditUnlocked(audit);
    try {
      res.json(await applyCalculatedFormula(dataset, parsed.data));
    } catch (err: any) {
      throw new HttpError(400, err?.message || "Formula evaluation failed.");
    }
  })
);

datasetsRouter.post(
  "/audits/:auditId/datasets/join",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = DatasetJoinRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid join payload.");
    }
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    if (!parsed.data.preview_only) ensureAuditUnlocked(audit);

    const leftRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [parsed.data.left_dataset_id, audit.id]
    );
    const rightRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [parsed.data.right_dataset_id, audit.id]
    );
    if (!leftRow || !rightRow) {
      throw new HttpError(404, "One or both selected datasets were not found.");
    }

    try {
      res.json(
        await executeCrossSheetJoin(audit, mapDatasetRow(leftRow), mapDatasetRow(rightRow), parsed.data)
      );
    } catch (err: any) {
      throw new HttpError(400, err?.message || "Cross-sheet join failed.");
    }
  })
);
