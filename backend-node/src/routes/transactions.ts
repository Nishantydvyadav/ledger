import { randomUUID } from "node:crypto";
import { Router } from "express";
import {
  asyncHandler,
  ensureAuditUnlocked,
  HttpError,
  mapDatasetRow,
  requireAuditor,
  requireClientOrAuditor,
  verifyAuditAccess,
} from "../core/rbac.js";
import {
  ClientInquiryCommentRequestSchema,
  TransactionUpdateRequestSchema,
} from "../core/schemas.js";
import { db, parseBoolCol, parseJsonCol, toIsoStr } from "../db/client.js";
import { generateEvidenceMemo } from "../services/aiMemo.js";
import { notifyAssignedClients, notifyUser } from "../services/notifications.js";

export const transactionsRouter = Router();

export function mapFindingRow(r: Record<string, any>) {
  return {
    id: String(r.id),
    audit_id: String(r.audit_id),
    dataset_id: String(r.dataset_id),
    row_index: Number(r.row_index),
    transaction_id: String(r.transaction_id),
    tx_date: r.tx_date ? String(r.tx_date) : null,
    amount: Number(r.amount || 0),
    vendor_id: r.vendor_id ? String(r.vendor_id) : null,
    vendor_name: r.vendor_name ? String(r.vendor_name) : null,
    invoice_no: r.invoice_no ? String(r.invoice_no) : null,
    po_reference: r.po_reference ? String(r.po_reference) : null,
    grn_reference: r.grn_reference ? String(r.grn_reference) : null,
    unit_price: r.unit_price !== null && r.unit_price !== undefined ? Number(r.unit_price) : null,
    quantity: r.quantity !== null && r.quantity !== undefined ? Number(r.quantity) : null,
    raw_record_json: parseJsonCol(r.raw_record_json, {}),
    risk_score: Number(r.risk_score || 0),
    severity: String(r.severity || "Low"),
    triggered_rules_json: parseJsonCol<string[]>(r.triggered_rules_json, []),
    score_breakdown_json: parseJsonCol<Record<string, any>[]>(r.score_breakdown_json, []),
    three_way_match_json: r.three_way_match_json ? parseJsonCol(r.three_way_match_json, null) : null,
    investigation_status: String(r.investigation_status || "Open"),
    auditor_notes: String(r.auditor_notes || ""),
    client_responses_json: parseJsonCol<Record<string, any>[]>(r.client_responses_json, []),
    shared_with_client: parseBoolCol(r.shared_with_client),
    ai_memo: r.ai_memo ? String(r.ai_memo) : null,
    ai_memo_model: r.ai_memo_model ? String(r.ai_memo_model) : null,
    updated_at: toIsoStr(r.updated_at) || new Date().toISOString(),
  };
}

function formatInquiryResponse(finding: ReturnType<typeof mapFindingRow>, role: "AUDITOR" | "CLIENT") {
  const rawThread = finding.client_responses_json || [];
  const visibleThread =
    role === "CLIENT" ? rawThread.filter((e) => !e?.is_internal) : rawThread;
  const evidenceItems = (finding.score_breakdown_json || [])
    .slice(0, 3)
    .filter((b) => Boolean(b?.evidence))
    .map((b) => `${b.label}: ${b.evidence}`);

  return {
    id: finding.id,
    audit_id: finding.audit_id,
    transaction_id: finding.transaction_id,
    tx_date: finding.tx_date,
    amount: finding.amount,
    vendor_name: finding.vendor_name,
    invoice_no: finding.invoice_no,
    po_reference: finding.po_reference,
    investigation_status: finding.investigation_status,
    triggered_rules: finding.triggered_rules_json,
    evidence_items: evidenceItems,
    client_responses: visibleThread,
    updated_at: finding.updated_at,
  };
}

const SORT_COL_MAP: Record<string, string> = {
  risk_score: "risk_score",
  amount: "amount",
  tx_date: "tx_date",
  row_index: "row_index",
  transaction_id: "transaction_id",
  vendor_name: "vendor_name",
  invoice_no: "invoice_no",
  po_reference: "po_reference",
  unit_price: "unit_price",
  quantity: "quantity",
  investigation_status: "investigation_status",
};

const FILTER_COL_MAP: Record<string, string> = {
  transaction_id: "transaction_id",
  tx_date: "tx_date",
  vendor_name: "vendor_name",
  invoice_no: "invoice_no",
  po_reference: "po_reference",
  grn_reference: "grn_reference",
  severity: "severity",
  investigation_status: "investigation_status",
  amount: "CAST(amount AS TEXT)",
  risk_score: "CAST(risk_score AS TEXT)",
};

transactionsRouter.get(
  "/audits/:auditId/transactions",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });

    const where: string[] = ["audit_id = ?"];
    const params: any[] = [audit.id];

    const q = req.query;
    if (typeof q.dataset_id === "string" && q.dataset_id) {
      where.push("dataset_id = ?");
      params.push(q.dataset_id);
    }
    if (typeof q.severity === "string" && q.severity && q.severity !== "All") {
      where.push("severity = ?");
      params.push(q.severity);
    }
    if (typeof q.status === "string" && q.status && q.status !== "All") {
      where.push("investigation_status = ?");
      params.push(q.status);
    }
    if (String(q.exceptions_only || "").toLowerCase() === "true") {
      where.push(
        db.dialect === "postgresql"
          ? "jsonb_array_length(triggered_rules_json::jsonb) > 0"
          : "json_array_length(triggered_rules_json) > 0"
      );
    }
    if (typeof q.rule === "string" && q.rule && q.rule !== "All") {
      where.push("CAST(triggered_rules_json AS TEXT) LIKE ?");
      params.push(`%${q.rule}%`);
    }
    if (typeof q.date_from === "string" && q.date_from.trim()) {
      where.push("tx_date >= ?");
      params.push(q.date_from.trim());
    }
    if (typeof q.date_to === "string" && q.date_to.trim()) {
      where.push("tx_date <= ?");
      params.push(`${q.date_to.trim()}T23:59:59`);
    }

    if (typeof q.column_filters === "string" && q.column_filters.trim()) {
      let cfMap: Record<string, any> = {};
      try {
        cfMap = JSON.parse(q.column_filters);
      } catch {
        cfMap = {};
      }
      if (cfMap && typeof cfMap === "object") {
        for (const [colKey, vals] of Object.entries(cfMap)) {
          const sqlExpr = FILTER_COL_MAP[colKey];
          if (sqlExpr && Array.isArray(vals) && vals.length > 0) {
            const includeBlank = vals.includes("(Blank)");
            const cleanVals = vals.filter((v) => v !== "(Blank)").map(String);
            const subConds: string[] = [];
            if (cleanVals.length > 0) {
              const ph = cleanVals.map(() => "?").join(", ");
              subConds.push(`${sqlExpr} IN (${ph})`);
              params.push(...cleanVals);
            }
            if (includeBlank) {
              subConds.push(`(${sqlExpr} IS NULL OR ${sqlExpr} = '')`);
            }
            if (subConds.length > 0) {
              where.push(`(${subConds.join(" OR ")})`);
            }
          }
        }
      }
    }

    if (
      typeof q.field_name === "string" &&
      q.field_name &&
      typeof q.anomaly_type === "string" &&
      ["negative", "zero", "blank"].includes(q.anomaly_type)
    ) {
      if (db.dialect === "postgresql") {
        const key = q.field_name;
        const rv = "(raw_record_json::jsonb ->> ?)";
        const rt = `TRIM(CAST(${rv} AS TEXT))`;
        const cn = `REPLACE(REPLACE(${rt}, '$', ''), ',', '')`;
        if (q.anomaly_type === "blank") {
          where.push(`(${rv} IS NULL OR ${rt} = '')`);
          params.push(key, key);
        } else if (q.anomaly_type === "negative") {
          where.push(`(${rv} IS NOT NULL AND ${rt} != '' AND CAST(${cn} AS DOUBLE PRECISION) < 0)`);
          params.push(key, key, key);
        } else {
          where.push(`(${rv} IS NOT NULL AND ${rt} != '' AND CAST(${cn} AS DOUBLE PRECISION) = 0)`);
          params.push(key, key, key);
        }
      } else {
        const escapedKey = q.field_name.replace(/"/g, '\\"');
        const rawValExpr = `json_extract(raw_record_json, '$."${escapedKey}"')`;
        const rawTextExpr = `TRIM(CAST(${rawValExpr} AS TEXT))`;
        const cleanedNum = `REPLACE(REPLACE(${rawTextExpr}, '$', ''), ',', '')`;
        if (q.anomaly_type === "blank") {
          where.push(`(${rawValExpr} IS NULL OR ${rawTextExpr} = '')`);
        } else if (q.anomaly_type === "negative") {
          where.push(`(${rawValExpr} IS NOT NULL AND ${rawTextExpr} != '' AND CAST(${cleanedNum} AS REAL) < 0)`);
        } else {
          where.push(`(${rawValExpr} IS NOT NULL AND ${rawTextExpr} != '' AND CAST(${cleanedNum} AS REAL) = 0)`);
        }
      }
    }

    if (typeof q.search === "string" && q.search.trim()) {
      const like = `%${q.search.trim().toLowerCase()}%`;
      where.push(
        "(LOWER(COALESCE(transaction_id, '')) LIKE ? OR LOWER(COALESCE(vendor_name, '')) LIKE ? OR LOWER(COALESCE(invoice_no, '')) LIKE ? OR LOWER(COALESCE(po_reference, '')) LIKE ?)"
      );
      params.push(like, like, like, like);
    }

    const whereSql = where.join(" AND ");
    const cntRow = await db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM transaction_findings WHERE ${whereSql}`,
      params
    );
    const total = Number(cntRow?.cnt ?? 0);

    const orderParts: string[] = [];
    if (typeof q.sort_spec === "string" && q.sort_spec.trim()) {
      for (const part of q.sort_spec.split(",")) {
        const trimmed = part.trim();
        if (trimmed.includes(":")) {
          const [sCol, sDir] = trimmed.split(":", 2);
          if (SORT_COL_MAP[sCol]) {
            orderParts.push(`${SORT_COL_MAP[sCol]} ${sDir === "asc" ? "ASC" : "DESC"}`);
          }
        }
      }
    }
    if (orderParts.length === 0) {
      const sortBy = typeof q.sort_by === "string" && SORT_COL_MAP[q.sort_by] ? SORT_COL_MAP[q.sort_by] : "risk_score";
      const sortDir = q.sort_dir === "asc" ? "ASC" : "DESC";
      orderParts.push(`${sortBy} ${sortDir}`);
    }
    orderParts.push("row_index ASC");

    const page = Math.max(1, Number(q.page || 1));
    const pageSize = Math.min(5000, Math.max(1, Number(q.page_size || 500)));
    const offset = (page - 1) * pageSize;

    const rows = await db.queryAll(
      `SELECT * FROM transaction_findings WHERE ${whereSql} ORDER BY ${orderParts.join(", ")} LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );

    res.json({
      items: rows.map(mapFindingRow),
      total,
      page,
      page_size: pageSize,
    });
  })
);

transactionsRouter.get(
  "/audits/:auditId/transactions-distinct",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    const allowedCols = new Set([
      "transaction_id",
      "tx_date",
      "vendor_name",
      "invoice_no",
      "po_reference",
      "grn_reference",
      "severity",
      "investigation_status",
    ]);
    const col = String(req.query.column || "");
    if (!allowedCols.has(col)) {
      throw new HttpError(422, "Invalid distinct column requested.");
    }
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 150)));

    const where = ["audit_id = ?"];
    const params: any[] = [audit.id];
    if (search) {
      where.push(`LOWER(COALESCE(${col}, '')) LIKE ?`);
      params.push(`%${search.toLowerCase()}%`);
    }

    const rows = await db.queryAll<{ val: any; cnt: number }>(
      `SELECT ${col} AS val, COUNT(*) AS cnt FROM transaction_findings WHERE ${where.join(" AND ")} GROUP BY ${col} ORDER BY cnt DESC LIMIT ?`,
      [...params, limit]
    );
    res.json(
      rows.map((r) => ({
        value: r.val !== null && r.val !== undefined && String(r.val) !== "" ? String(r.val) : "(Blank)",
        count: Number(r.cnt),
      }))
    );
  })
);

transactionsRouter.get(
  "/audits/:auditId/transactions/:txFindingId",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    const row = await db.queryOne(
      "SELECT * FROM transaction_findings WHERE id = ? AND audit_id = ?",
      [String(req.params.txFindingId), audit.id]
    );
    if (!row) {
      throw new HttpError(404, "Transaction finding not found");
    }
    res.json(mapFindingRow(row));
  })
);

transactionsRouter.get(
  "/audits/:auditId/inquiries",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const audit = await verifyAuditAccess(String(req.params.auditId), user);
    const rows = await db.queryAll(
      `SELECT * FROM transaction_findings
       WHERE audit_id = ? AND (shared_with_client = ? OR investigation_status = 'Escalated')
       ORDER BY updated_at DESC`,
      [audit.id, true]
    );
    res.json(rows.map((r) => formatInquiryResponse(mapFindingRow(r), user.role)));
  })
);

transactionsRouter.patch(
  "/audits/:auditId/transactions/:txFindingId",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = TransactionUpdateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid update payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const row = await db.queryOne(
      "SELECT * FROM transaction_findings WHERE id = ? AND audit_id = ?",
      [String(req.params.txFindingId), audit.id]
    );
    if (!row) {
      throw new HttpError(404, "Transaction finding not found");
    }
    const finding = mapFindingRow(row);
    const changes: Record<string, any> = {};
    let nextStatus = finding.investigation_status;
    let nextShared = finding.shared_with_client;
    let nextNotes = finding.auditor_notes;

    if (payload.investigation_status && payload.investigation_status !== finding.investigation_status) {
      changes.status = { from: finding.investigation_status, to: payload.investigation_status };
      nextStatus = payload.investigation_status;
      if (payload.investigation_status === "Escalated") nextShared = true;
    }
    if (payload.auditor_notes !== undefined && payload.auditor_notes !== null && payload.auditor_notes !== finding.auditor_notes) {
      changes.notes_updated = true;
      nextNotes = payload.auditor_notes;
    }

    const nowIso = new Date().toISOString();
    await db.execute(
      `UPDATE transaction_findings
       SET investigation_status = ?, shared_with_client = ?, auditor_notes = ?, updated_at = ?
       WHERE id = ?`,
      [nextStatus, nextShared, nextNotes, nowIso, finding.id]
    );

    if (Object.keys(changes).length > 0) {
      await db.execute(
        `INSERT INTO audit_logs (audit_id, transaction_finding_id, transaction_id, action, actor, details_json, created_at)
         VALUES (?, ?, ?, 'INVESTIGATION_UPDATED', ?, ?, ?)`,
        [audit.id, finding.id, finding.transaction_id, auditor.email, changes, nowIso]
      );
    }

    const updated = await db.queryOne("SELECT * FROM transaction_findings WHERE id = ?", [finding.id]);
    res.json(mapFindingRow(updated!));
  })
);

transactionsRouter.post(
  "/audits/:auditId/transactions/:txFindingId/client-response",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const parsed = ClientInquiryCommentRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid comment payload.");
    }
    const payload = parsed.data;
    const user = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), user)
    );
    const row = await db.queryOne(
      "SELECT * FROM transaction_findings WHERE id = ? AND audit_id = ?",
      [String(req.params.txFindingId), audit.id]
    );
    if (!row) {
      throw new HttpError(404, "Transaction finding not found");
    }
    const finding = mapFindingRow(row);

    if (
      user.role === "CLIENT" &&
      !(finding.shared_with_client || finding.investigation_status === "Escalated")
    ) {
      throw new HttpError(
        403,
        "This transaction has not been shared by the Auditor for client inquiry."
      );
    }

    const isInternal = user.role === "AUDITOR" ? Boolean(payload.is_internal) : false;
    let nextShared = finding.shared_with_client;
    if (user.role === "AUDITOR" && !isInternal) nextShared = true;

    const nowIso = new Date().toISOString();
    const thread = [...(finding.client_responses_json || [])];
    thread.push({
      id: randomUUID(),
      author_name: user.full_name,
      author_email: user.email,
      author_role: user.role,
      organization_name: user.organization_name,
      message: payload.message.trim(),
      is_internal: isInternal,
      created_at: nowIso,
    });

    await db.execute(
      `UPDATE transaction_findings
       SET client_responses_json = ?, shared_with_client = ?, updated_at = ?
       WHERE id = ?`,
      [thread, nextShared, nowIso, finding.id]
    );
    await db.execute(
      `INSERT INTO audit_logs (audit_id, transaction_finding_id, transaction_id, action, actor, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        audit.id,
        finding.id,
        finding.transaction_id,
        user.role === "CLIENT" ? "CLIENT_INQUIRY_RESPONSE" : "AUDITOR_INQUIRY_REPLY",
        user.email,
        { role: user.role, is_internal: isInternal, message: payload.message.trim().slice(0, 250) },
        nowIso,
      ]
    );

    if (user.role === "CLIENT") {
      await notifyUser({
        recipientUserId: audit.owner_id,
        auditId: audit.id,
        notifType: "CLIENT_INQUIRY_REPLY",
        title: `Client Reply on ${finding.transaction_id}`,
        message: `${user.full_name}: ${payload.message.trim().slice(0, 140)}`,
      });
    } else if (!isInternal) {
      await notifyAssignedClients({
        auditId: audit.id,
        notifType: "AUDITOR_INQUIRY",
        title: `New Auditor Inquiry (${finding.transaction_id})`,
        message: `${user.full_name}: ${payload.message.trim().slice(0, 140)}`,
      });
    }

    const updated = await db.queryOne("SELECT * FROM transaction_findings WHERE id = ?", [finding.id]);
    res.json(formatInquiryResponse(mapFindingRow(updated!), user.role));
  })
);

transactionsRouter.post(
  "/audits/:auditId/transactions/:txFindingId/memo",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const row = await db.queryOne(
      "SELECT * FROM transaction_findings WHERE id = ? AND audit_id = ?",
      [String(req.params.txFindingId), audit.id]
    );
    if (!row) {
      throw new HttpError(404, "Transaction finding not found");
    }
    const finding = mapFindingRow(row);
    const dsRow = await db.queryOne("SELECT * FROM datasets WHERE id = ?", [finding.dataset_id]);
    const dataset = dsRow ? mapDatasetRow(dsRow) : null;

    const { memo, model, evidence } = await generateEvidenceMemo(audit, finding, dataset);
    const nowIso = new Date().toISOString();

    await db.execute(
      "UPDATE transaction_findings SET ai_memo = ?, ai_memo_model = ?, updated_at = ? WHERE id = ?",
      [memo, model, nowIso, finding.id]
    );
    await db.execute(
      `INSERT INTO audit_logs (audit_id, transaction_finding_id, transaction_id, action, actor, details_json, created_at)
       VALUES (?, ?, ?, 'AI_MEMO_GENERATED', 'Lead Auditor', ?, ?)`,
      [audit.id, finding.id, finding.transaction_id, { model }, nowIso]
    );

    res.json({
      transaction_finding_id: finding.id,
      transaction_id: finding.transaction_id,
      memo,
      model,
      evidence_payload: evidence,
    });
  })
);
