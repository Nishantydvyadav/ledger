import { randomUUID } from "node:crypto";
import { Router } from "express";
import {
  asyncHandler,
  ensureAuditUnlocked,
  HttpError,
  mapAuditRow,
  mapDatasetRow,
  mapUserRow,
  requireAuditor,
  requireClientOrAuditor,
  verifyAuditAccess,
  type AuditRecord,
  type AuthenticatedUser,
} from "../core/rbac.js";
import {
  AuditAccessAssignRequestSchema,
  AuditConfigSchema,
  AuditCreateSchema,
  AuditShareReportsRequestSchema,
  AuditSimulateRequestSchema,
  SeedDemosRequestSchema,
  SignOffRequestSchema,
} from "../core/schemas.js";
import { db, parseJsonCol, toIsoStr } from "../db/client.js";
import { runAuditAnalysis } from "../services/analyzer.js";
import { generateDemoCsvBytes } from "../services/demoGenerator.js";
import { buildHistoryGraph } from "../services/governance.js";
import { serializeRowsToCsv } from "../services/ingestion.js";
import { notifyAssignedClients } from "../services/notifications.js";
import { ingestDatasetBytes, seedDemoAuditsForAuditor } from "../services/seed.js";
import { simulateAuditThresholds } from "../services/simulator.js";

export const auditsRouter = Router();

export async function loadAuditDatasets(auditId: string) {
  const rows = await db.queryAll(
    "SELECT * FROM datasets WHERE audit_id = ? ORDER BY uploaded_at ASC",
    [auditId]
  );
  return rows.map(mapDatasetRow);
}

export async function serializeAuditForUser(audit: AuditRecord, user: AuthenticatedUser) {
  const datasets = await loadAuditDatasets(audit.id);
  if (user.role === "CLIENT") {
    const filteredSummary = audit.summary_json
      ? {
          total_audited: audit.summary_json.total_audited ?? 0,
          total_amount_audited: audit.summary_json.total_amount_audited ?? 0.0,
          last_run_at: audit.summary_json.last_run_at ?? null,
        }
      : null;
    return {
      ...audit,
      summary_json: filteredSummary,
      datasets: datasets.filter((d) => !d.parent_dataset_id),
    };
  }
  return { ...audit, datasets };
}

auditsRouter.get(
  "/health",
  asyncHandler(async (_req, res) => {
    let dbOk = false;
    let dbError: string | null = null;
    try {
      await db.queryOne("SELECT 1 AS ok");
      dbOk = true;
    } catch (err: any) {
      dbError = `${err?.name || "Error"}: ${err?.message || err}`;
    }
    res.json({
      status: "ok",
      service: "LedgerPulse CAATs Engine",
      database: db.dialect,
      db_connected: dbOk,
      db_error: dbError,
    });
  })
);

auditsRouter.get(
  "/audits",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const user = req.user!;
    let rows: Record<string, any>[];
    if (user.role === "CLIENT") {
      rows = await db.queryAll(
        `SELECT a.* FROM audits a
         JOIN audit_access aa ON aa.audit_id = a.id
         WHERE aa.user_id = ?
         ORDER BY a.created_at DESC`,
        [user.user_id]
      );
    } else {
      rows = await db.queryAll(
        "SELECT * FROM audits WHERE owner_id = ? ORDER BY created_at DESC",
        [user.user_id]
      );
    }
    const audits = await Promise.all(
      rows.map((r) => serializeAuditForUser(mapAuditRow(r), user))
    );
    res.json(audits);
  })
);

auditsRouter.post(
  "/audits",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = AuditCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid audit payload.");
    }
    const payload = parsed.data;
    const currentUser = req.user!;
    const auditId = randomUUID();
    const nowIso = new Date().toISOString();

    await db.execute(
      `INSERT INTO audits (
        id, name, client_name, financial_year, status, owner_id, shared_with_client,
        lock_status, config_json, summary_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'created', ?, ?, 'DRAFT', ?, NULL, ?, ?)`,
      [
        auditId,
        payload.name,
        payload.client_name,
        payload.financial_year,
        currentUser.user_id,
        false,
        payload.config,
        nowIso,
        nowIso,
      ]
    );
    await db.execute(
      "INSERT INTO audit_access (audit_id, user_id, access_level, created_at) VALUES (?, ?, 'OWNER', ?)",
      [auditId, currentUser.user_id, nowIso]
    );

    const clientLow = payload.client_name.trim().toLowerCase();
    if (clientLow.length >= 3) {
      const clientUsers = await db.queryAll(
        "SELECT * FROM users WHERE role = 'CLIENT' AND is_active = ? AND created_by_auditor_id = ?",
        [true, currentUser.user_id]
      );
      for (const cuRow of clientUsers) {
        const cu = mapUserRow(cuRow);
        const orgLow = cu.organization_name.trim().toLowerCase();
        if (orgLow.length >= 3 && (clientLow.includes(orgLow) || orgLow.includes(clientLow))) {
          await db.execute(
            "INSERT INTO audit_access (audit_id, user_id, access_level, created_at) VALUES (?, ?, 'CONTRIBUTOR', ?)",
            [auditId, cu.user_id, nowIso]
          );
        }
      }
    }

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'AUDIT_CREATED', ?, ?, ?)`,
      [
        auditId,
        currentUser.email,
        {
          name: payload.name,
          client_name: payload.client_name,
          financial_year: payload.financial_year,
        },
        nowIso,
      ]
    );

    const createdRow = await db.queryOne("SELECT * FROM audits WHERE id = ?", [auditId]);
    res.json(await serializeAuditForUser(mapAuditRow(createdRow!), currentUser));
  })
);

auditsRouter.post(
  "/audits/seed-demos",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = SeedDemosRequestSchema.safeParse(req.body || {});
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid seed payload.");
    }
    const result = await seedDemoAuditsForAuditor(req.user!, parsed.data.count, false);
    res.json(result);
  })
);

auditsRouter.post(
  "/audits/demo",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const auditId = randomUUID();
    const nowIso = new Date().toISOString();
    const defaultCfg = AuditConfigSchema.parse({});

    await db.execute(
      `INSERT INTO audits (
        id, name, client_name, financial_year, status, owner_id, shared_with_client,
        lock_status, config_json, summary_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'FY 2025', 'created', ?, ?, 'DRAFT', ?, NULL, ?, ?)`,
      [
        auditId,
        "FY25 Procurement & AP Substantive Audit (Demo)",
        "Meridian Global Holdings",
        auditor.user_id,
        false,
        defaultCfg,
        nowIso,
        nowIso,
      ]
    );
    await db.execute(
      "INSERT INTO audit_access (audit_id, user_id, access_level, created_at) VALUES (?, ?, 'OWNER', ?)",
      [auditId, auditor.user_id, nowIso]
    );
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'AUDIT_CREATED', ?, ?, ?)`,
      [auditId, auditor.email, { demo: true }, nowIso]
    );

    const audRow = await db.queryOne("SELECT * FROM audits WHERE id = ?", [auditId]);
    const audit = mapAuditRow(audRow!);
    const demoFiles = generateDemoCsvBytes(42, 1200);
    await ingestDatasetBytes({
      audit,
      datasetType: "transactions",
      filename: "transactions.csv",
      content: demoFiles["transactions.csv"],
      autoConfirm: true,
      actor: "System Seed",
    });
    await ingestDatasetBytes({
      audit,
      datasetType: "purchase_orders",
      filename: "purchase_orders.csv",
      content: demoFiles["purchase_orders.csv"],
      autoConfirm: true,
      actor: "System Seed",
    });
    await ingestDatasetBytes({
      audit,
      datasetType: "grns",
      filename: "grns.csv",
      content: demoFiles["grns.csv"],
      autoConfirm: true,
      actor: "System Seed",
    });

    await runAuditAnalysis(audit, "System Seed");
    const updated = await db.queryOne("SELECT * FROM audits WHERE id = ?", [auditId]);
    res.json(await serializeAuditForUser(mapAuditRow(updated!), auditor));
  })
);

auditsRouter.get(
  "/audits/:auditId",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!);
    res.json(await serializeAuditForUser(audit, req.user!));
  })
);

auditsRouter.patch(
  "/audits/:auditId/share-reports",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = AuditShareReportsRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid payload.");
    }
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const shared = Boolean(parsed.data.shared_with_client);
    const nowIso = new Date().toISOString();

    await db.execute("UPDATE audits SET shared_with_client = ?, updated_at = ? WHERE id = ?", [
      shared,
      nowIso,
      audit.id,
    ]);
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        audit.id,
        shared ? "REPORTS_SHARED_WITH_CLIENT" : "REPORTS_UNSHARED",
        auditor.email,
        { shared_with_client: shared },
        nowIso,
      ]
    );
    if (shared) {
      await notifyAssignedClients({
        auditId: audit.id,
        notifType: "REPORT_SHARED",
        title: `Working Papers Shared: ${audit.name}`,
        message: `${auditor.full_name} shared finalized PDF & Excel working papers with your organization.`,
      });
    }

    const updated = await db.queryOne("SELECT * FROM audits WHERE id = ?", [audit.id]);
    res.json(await serializeAuditForUser(mapAuditRow(updated!), auditor));
  })
);

auditsRouter.patch(
  "/audits/:auditId/config",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = AuditConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid config payload.");
    }
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const nowIso = new Date().toISOString();
    await db.execute("UPDATE audits SET config_json = ?, updated_at = ? WHERE id = ?", [
      parsed.data,
      nowIso,
      audit.id,
    ]);
    const updated = await db.queryOne("SELECT * FROM audits WHERE id = ?", [audit.id]);
    res.json(await serializeAuditForUser(mapAuditRow(updated!), auditor));
  })
);

auditsRouter.delete(
  "/audits/:auditId",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    await db.execute("DELETE FROM audits WHERE id = ?", [audit.id]);
    res.json({ deleted: true, id: audit.id });
  })
);

auditsRouter.get(
  "/audits/:auditId/access",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    const rows = await db.queryAll(
      `SELECT aa.id, aa.audit_id, aa.user_id, aa.access_level, aa.created_at,
              u.email, u.full_name, u.role, u.organization_name
       FROM audit_access aa
       JOIN users u ON aa.user_id = u.user_id
       WHERE aa.audit_id = ?
       ORDER BY aa.created_at ASC`,
      [audit.id]
    );
    res.json(
      rows.map((r) => ({
        id: Number(r.id),
        audit_id: String(r.audit_id),
        user_id: String(r.user_id),
        email: String(r.email),
        full_name: String(r.full_name),
        role: String(r.role),
        organization_name: String(r.organization_name),
        access_level: String(r.access_level),
        created_at: toIsoStr(r.created_at) || new Date().toISOString(),
      }))
    );
  })
);

auditsRouter.post(
  "/audits/:auditId/access",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = AuditAccessAssignRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid access payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );

    let targetRow: Record<string, any> | null = null;
    if (payload.user_id) {
      targetRow = await db.queryOne("SELECT * FROM users WHERE user_id = ?", [payload.user_id]);
    } else if (payload.email) {
      targetRow = await db.queryOne("SELECT * FROM users WHERE email = ?", [
        payload.email.trim().toLowerCase(),
      ]);
    }
    if (!targetRow) {
      throw new HttpError(404, "User not found");
    }
    const targetUser = mapUserRow(targetRow);
    if (targetUser.role === "CLIENT" && targetUser.created_by_auditor_id !== auditor.user_id) {
      throw new HttpError(403, "Cannot assign a client account owned by another Auditor.");
    }

    const nowIso = new Date().toISOString();
    const existing = await db.queryOne<{ id: number }>(
      "SELECT id FROM audit_access WHERE audit_id = ? AND user_id = ?",
      [audit.id, targetUser.user_id]
    );
    let accessId: number;
    if (existing) {
      await db.execute("UPDATE audit_access SET access_level = ? WHERE id = ?", [
        payload.access_level,
        existing.id,
      ]);
      accessId = existing.id;
    } else {
      await db.execute(
        "INSERT INTO audit_access (audit_id, user_id, access_level, created_at) VALUES (?, ?, ?, ?)",
        [audit.id, targetUser.user_id, payload.access_level, nowIso]
      );
      const inserted = await db.queryOne<{ id: number }>(
        "SELECT id FROM audit_access WHERE audit_id = ? AND user_id = ?",
        [audit.id, targetUser.user_id]
      );
      accessId = Number(inserted!.id);
    }

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'CLIENT_ACCESS_GRANTED', ?, ?, ?)`,
      [
        audit.id,
        auditor.email,
        {
          granted_user_id: targetUser.user_id,
          email: targetUser.email,
          access_level: payload.access_level,
        },
        nowIso,
      ]
    );

    res.json({
      id: accessId,
      audit_id: audit.id,
      user_id: targetUser.user_id,
      email: targetUser.email,
      full_name: targetUser.full_name,
      role: targetUser.role,
      organization_name: targetUser.organization_name,
      access_level: payload.access_level,
      created_at: nowIso,
    });
  })
);

auditsRouter.delete(
  "/audits/:auditId/access/:userId",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const targetUserId = String(req.params.userId);
    const existing = await db.queryOne(
      "SELECT id FROM audit_access WHERE audit_id = ? AND user_id = ?",
      [audit.id, targetUserId]
    );
    if (!existing) {
      throw new HttpError(404, "Access entry not found");
    }
    await db.execute("DELETE FROM audit_access WHERE id = ?", [existing.id]);
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'CLIENT_ACCESS_REVOKED', ?, ?, ?)`,
      [audit.id, auditor.email, { revoked_user_id: targetUserId }, new Date().toISOString()]
    );
    res.json({ revoked: true, user_id: targetUserId });
  })
);

auditsRouter.post(
  "/audits/:auditId/clear-history",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    const nowIso = new Date().toISOString();

    await db.execute("DELETE FROM transaction_findings WHERE audit_id = ?", [audit.id]);
    await db.execute("DELETE FROM datasets WHERE audit_id = ?", [audit.id]);
    await db.execute("DELETE FROM audit_runs WHERE audit_id = ?", [audit.id]);
    await db.execute("DELETE FROM audit_logs WHERE audit_id = ?", [audit.id]);
    await db.execute("UPDATE audits SET summary_json = NULL, status = 'created', updated_at = ? WHERE id = ?", [
      nowIso,
      audit.id,
    ]);
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'WORKSPACE_CLEARED', 'Lead Auditor', ?, ?)`,
      [audit.id, { cleared_at: nowIso }, nowIso]
    );

    const updated = await db.queryOne("SELECT * FROM audits WHERE id = ?", [audit.id]);
    res.json(await serializeAuditForUser(mapAuditRow(updated!), auditor));
  })
);

auditsRouter.post(
  "/audits/:auditId/analyze",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );
    try {
      const summary = await runAuditAnalysis(audit, auditor.email);
      res.json({ audit_id: audit.id, status: "completed", summary });
    } catch (err: any) {
      throw new HttpError(400, err?.message || "Analysis failed.");
    }
  })
);

auditsRouter.post(
  "/audits/:auditId/simulate",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = AuditSimulateRequestSchema.safeParse(req.body || {});
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid simulation payload.");
    }
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    try {
      const result = await simulateAuditThresholds(audit, parsed.data);
      res.json(result);
    } catch (err: any) {
      throw new HttpError(400, err?.message || "Simulation failed.");
    }
  })
);

auditsRouter.get(
  "/audits/:auditId/logs",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const audit = await verifyAuditAccess(String(req.params.auditId), user);
    let rows = await db.queryAll(
      "SELECT * FROM audit_logs WHERE audit_id = ? ORDER BY created_at DESC LIMIT 200",
      [audit.id]
    );
    if (user.role === "CLIENT") {
      const allowedActions = new Set([
        "ANALYSIS_EXECUTED",
        "REPORTS_SHARED_WITH_CLIENT",
        "REPORTS_UNSHARED",
        "AUDITOR_INQUIRY_REPLY",
        "CLIENT_INQUIRY_RESPONSE",
        "EXPORT_PDF",
        "EXPORT_XLSX",
      ]);
      rows = rows.filter(
        (r) => String(r.actor) === user.email || allowedActions.has(String(r.action))
      );
    }
    res.json(
      rows.map((r) => ({
        id: Number(r.id),
        audit_id: r.audit_id ? String(r.audit_id) : null,
        transaction_finding_id: r.transaction_finding_id ? String(r.transaction_finding_id) : null,
        transaction_id: r.transaction_id ? String(r.transaction_id) : null,
        action: String(r.action),
        actor: String(r.actor),
        details_json: parseJsonCol(r.details_json, {}),
        created_at: toIsoStr(r.created_at) || new Date().toISOString(),
      }))
    );
  })
);

auditsRouter.get(
  "/audits/:auditId/runs",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    const rows = await db.queryAll(
      "SELECT * FROM audit_runs WHERE audit_id = ? ORDER BY executed_at DESC LIMIT 100",
      [audit.id]
    );
    res.json(
      rows.map((r) => ({
        id: String(r.id),
        audit_id: String(r.audit_id),
        actor: String(r.actor),
        status: String(r.status),
        rules_executed_json: parseJsonCol(r.rules_executed_json, []),
        config_snapshot_json: parseJsonCol(r.config_snapshot_json, {}),
        summary_json: parseJsonCol(r.summary_json, {}),
        executed_at: toIsoStr(r.executed_at) || new Date().toISOString(),
      }))
    );
  })
);

auditsRouter.get(
  "/audits/:auditId/runs/:runId/sample-csv",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const audit = await verifyAuditAccess(String(req.params.auditId), req.user!, {
      requireOwner: true,
    });
    const run = await db.queryOne(
      "SELECT * FROM audit_runs WHERE id = ? AND audit_id = ?",
      [String(req.params.runId), audit.id]
    );
    if (!run) {
      throw new HttpError(404, "Audit run not found");
    }
    const summary = parseJsonCol<Record<string, any>>(run.summary_json, {});
    const sampledRows: Record<string, any>[] = summary.sampled_rows || [];
    const cols = ["transaction_id", "tx_date", "vendor_name", "amount", "stratum", "selection_count", "sampling_point"];
    const csvStr = serializeRowsToCsv(cols, sampledRows);
    const fname = `LedgerPulse_${summary.method || "sample"}_sample_seed_${summary.random_seed || "na"}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
    res.send(csvStr);
  })
);

auditsRouter.get(
  "/audits/:auditId/history-graph",
  requireClientOrAuditor,
  asyncHandler(async (req, res) => {
    const user = req.user!;
    const audit = await verifyAuditAccess(String(req.params.auditId), user);
    const graph = await buildHistoryGraph(audit);
    if (user.role === "CLIENT") {
      const allowedTypes = new Set(["upload", "analysis", "export"]);
      const visibleNodes = graph.nodes.filter((n) => allowedTypes.has(String(n.node_type)));
      const visibleIds = new Set(visibleNodes.map((n) => String(n.id)));
      const visibleEdges = graph.edges.filter(
        (e) => visibleIds.has(e.source) && visibleIds.has(e.target)
      );
      res.json({ nodes: visibleNodes, edges: visibleEdges });
      return;
    }
    res.json(graph);
  })
);

auditsRouter.post(
  "/audits/:auditId/sign-off",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = SignOffRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid sign-off payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const audit = ensureAuditUnlocked(
      await verifyAuditAccess(String(req.params.auditId), auditor, { requireOwner: true })
    );

    const nowIso = new Date().toISOString();
    const actorLabel = `${auditor.full_name} (${auditor.email})`;

    let { prepared_by, prepared_at, reviewed_by, reviewed_at, partner_approved_by, partner_approved_at, lock_status } = audit;

    if (payload.stage === "Prepared") {
      if (prepared_at) throw new HttpError(400, "Audit engagement is already marked Prepared.");
      prepared_by = actorLabel;
      prepared_at = nowIso;
      lock_status = "IN_REVIEW";
    } else if (payload.stage === "Reviewed") {
      if (!prepared_at) throw new HttpError(400, "Engagement must be Prepared before it can be Reviewed.");
      if (reviewed_at) throw new HttpError(400, "Audit engagement is already marked Reviewed.");
      reviewed_by = actorLabel;
      reviewed_at = nowIso;
      lock_status = "IN_REVIEW";
    } else if (payload.stage === "Partner Approved & Locked") {
      if (!reviewed_at) {
        throw new HttpError(400, "Engagement must be Prepared and Reviewed before Partner Approval & Lock.");
      }
      partner_approved_by = actorLabel;
      partner_approved_at = nowIso;
      lock_status = "FINALIZED_LOCKED";
    }

    await db.execute(
      `UPDATE audits
       SET prepared_by = ?, prepared_at = ?, reviewed_by = ?, reviewed_at = ?,
           partner_approved_by = ?, partner_approved_at = ?, lock_status = ?, updated_at = ?
       WHERE id = ?`,
      [
        prepared_by,
        prepared_at,
        reviewed_by,
        reviewed_at,
        partner_approved_by,
        partner_approved_at,
        lock_status,
        nowIso,
        audit.id,
      ]
    );

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        audit.id,
        lock_status === "FINALIZED_LOCKED" ? "AUDIT_LOCKED" : "AUDIT_SIGN_OFF",
        auditor.email,
        { stage: payload.stage, actor_name: auditor.full_name, lock_status, note: payload.note ?? null },
        nowIso,
      ]
    );

    const updated = await db.queryOne("SELECT * FROM audits WHERE id = ?", [audit.id]);
    res.json(await serializeAuditForUser(mapAuditRow(updated!), auditor));
  })
);
