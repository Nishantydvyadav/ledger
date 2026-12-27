import { randomUUID } from "node:crypto";
import { mapAuditRow, mapDatasetRow, mapUserRow, type AuditRecord, type AuthenticatedUser, type DatasetRecord } from "../core/rbac.js";
import { AuditConfigSchema } from "../core/schemas.js";
import { db } from "../db/client.js";
import { runAuditAnalysis } from "./analyzer.js";
import { seedDemoAuthAccounts } from "./auth.js";
import { DEMO_AUDIT_PRESETS, generatePresetDemoCsvBytes } from "./demoGenerator.js";
import {
  computeSha256,
  inferColumnMapping,
  loadTabularFromBytes,
  runPreflightDiagnostics,
  saveImmutableFile,
} from "./ingestion.js";

export async function ingestDatasetBytes(params: {
  audit: AuditRecord;
  datasetType: DatasetRecord["dataset_type"];
  filename: string;
  content: Buffer;
  autoConfirm?: boolean;
  replaceDatasetId?: string | null;
  actor?: string;
}): Promise<DatasetRecord> {
  const { audit, datasetType, filename, content, autoConfirm = false, replaceDatasetId = null, actor = "Lead Auditor" } = params;
  const sha256Hex = computeSha256(content);
  const loaded = loadTabularFromBytes(filename, content);

  let targetDs: DatasetRecord | null = null;
  if (replaceDatasetId) {
    const targetRow = await db.queryOne(
      "SELECT * FROM datasets WHERE id = ? AND audit_id = ?",
      [replaceDatasetId, audit.id]
    );
    if (!targetRow) {
      throw new Error("Target dataset to replace was not found");
    }
    targetDs = mapDatasetRow(targetRow);
  }

  const datasetId = targetDs ? targetDs.id : randomUUID();
  const destPath = saveImmutableFile(audit.id, datasetId, filename, content, sha256Hex);
  const inferred = inferColumnMapping(loaded, datasetType);
  const diagnostics = runPreflightDiagnostics(loaded, inferred, datasetType);
  const confirmedMap = Object.fromEntries(
    Object.entries(inferred).map(([k, v]) => [k, v.source_column])
  );
  const nowIso = new Date().toISOString();

  if (targetDs) {
    await db.execute(
      `UPDATE datasets
       SET dataset_type = ?, filename = ?, file_path = ?, source_file_path = ?,
           transform_pipeline = ?, sha256_hash = ?, file_size_bytes = ?, row_count = ?,
           diagnostics_json = ?, inferred_mapping_json = ?, confirmed_mapping_json = ?,
           mapping_confirmed = ?, uploaded_at = ?
       WHERE id = ?`,
      [
        datasetType,
        filename,
        destPath,
        destPath,
        [],
        sha256Hex,
        content.length,
        loaded.rows.length,
        diagnostics,
        inferred,
        confirmedMap,
        autoConfirm,
        nowIso,
        datasetId,
      ]
    );
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'DATASET_REPLACED', ?, ?, ?)`,
      [
        audit.id,
        actor,
        {
          dataset_id: datasetId,
          dataset_type: datasetType,
          old_filename: targetDs.filename,
          old_sha256_hash: targetDs.sha256_hash,
          filename,
          sha256_hash: sha256Hex,
          row_count: loaded.rows.length,
        },
        nowIso,
      ]
    );
  } else {
    await db.execute(
      `INSERT INTO datasets (
        id, audit_id, dataset_type, filename, file_path, source_file_path,
        sha256_hash, file_size_bytes, row_count, diagnostics_json,
        inferred_mapping_json, confirmed_mapping_json, mapping_confirmed,
        parent_dataset_id, extraction_criteria_json, transform_pipeline, uploaded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      [
        datasetId,
        audit.id,
        datasetType,
        filename,
        destPath,
        destPath,
        sha256Hex,
        content.length,
        loaded.rows.length,
        diagnostics,
        inferred,
        confirmedMap,
        autoConfirm,
        [],
        nowIso,
      ]
    );
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'DATASET_UPLOADED', ?, ?, ?)`,
      [
        audit.id,
        actor,
        {
          dataset_id: datasetId,
          dataset_type: datasetType,
          filename,
          sha256_hash: sha256Hex,
          row_count: loaded.rows.length,
        },
        nowIso,
      ]
    );
  }

  await db.execute("DELETE FROM transaction_findings WHERE audit_id = ?", [audit.id]);
  await db.execute(
    "UPDATE audits SET summary_json = NULL, status = 'uploaded', updated_at = ? WHERE id = ?",
    [nowIso, audit.id]
  );

  const dsRow = await db.queryOne("SELECT * FROM datasets WHERE id = ?", [datasetId]);
  return mapDatasetRow(dsRow!);
}

export async function seedDemoAuditsForAuditor(
  auditor: AuthenticatedUser,
  count = 4,
  attachDemoClient = false
) {
  const existingRows = await db.queryAll<{ client_name: string; financial_year: string }>(
    "SELECT client_name, financial_year FROM audits WHERE owner_id = ?",
    [auditor.user_id]
  );
  const existingKeys = new Set(existingRows.map((r) => `${r.client_name}|||${r.financial_year}`));

  const createdItems: Array<{
    audit_id: string;
    name: string;
    client_name: string;
    financial_year: string;
    row_count: number;
    exception_count: number;
  }> = [];
  let skippedCount = 0;
  const createdAudits: AuditRecord[] = [];

  for (const preset of DEMO_AUDIT_PRESETS.slice(0, count)) {
    const key = `${preset.client_name}|||${preset.financial_year}`;
    if (existingKeys.has(key)) {
      skippedCount++;
      continue;
    }

    const auditId = randomUUID();
    const nowIso = new Date().toISOString();
    const defaultCfg = AuditConfigSchema.parse({});
    await db.execute(
      `INSERT INTO audits (
        id, name, client_name, financial_year, status, owner_id, shared_with_client,
        lock_status, config_json, summary_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'created', ?, ?, 'DRAFT', ?, NULL, ?, ?)`,
      [
        auditId,
        preset.name,
        preset.client_name,
        preset.financial_year,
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
      [
        auditId,
        auditor.email,
        {
          name: preset.name,
          client_name: preset.client_name,
          financial_year: preset.financial_year,
          preset: preset.key,
        },
        nowIso,
      ]
    );

    const auditRow = await db.queryOne("SELECT * FROM audits WHERE id = ?", [auditId]);
    const audit = mapAuditRow(auditRow!);
    const demoFiles = generatePresetDemoCsvBytes(preset.key);
    await ingestDatasetBytes({
      audit,
      datasetType: "transactions",
      filename: `${preset.key}_transactions.csv`,
      content: demoFiles["transactions.csv"],
      autoConfirm: true,
      actor: auditor.email,
    });
    await ingestDatasetBytes({
      audit,
      datasetType: "purchase_orders",
      filename: `${preset.key}_purchase_orders.csv`,
      content: demoFiles["purchase_orders.csv"],
      autoConfirm: true,
      actor: auditor.email,
    });
    await ingestDatasetBytes({
      audit,
      datasetType: "grns",
      filename: `${preset.key}_grns.csv`,
      content: demoFiles["grns.csv"],
      autoConfirm: true,
      actor: auditor.email,
    });

    const summary = await runAuditAnalysis(audit, auditor.email);

    const topFinding = await db.queryOne<{ id: string; transaction_id: string; risk_score: number }>(
      "SELECT id, transaction_id, risk_score FROM transaction_findings WHERE audit_id = ? ORDER BY risk_score DESC LIMIT 1",
      [audit.id]
    );
    if (topFinding) {
      await db.execute(
        "UPDATE transaction_findings SET investigation_status = 'In Review', auditor_notes = ? WHERE id = ?",
        [`Initial substantive triage opened for ${preset.client_name} (${preset.key}).`, topFinding.id]
      );
      await db.execute(
        `INSERT INTO audit_logs (audit_id, transaction_finding_id, action, actor, details_json, created_at)
         VALUES (?, ?, 'EXCEPTION_TRIAGED', ?, ?, ?)`,
        [
          audit.id,
          topFinding.id,
          auditor.email,
          {
            transaction_id: topFinding.transaction_id,
            status: "In Review",
            risk_score: topFinding.risk_score,
          },
          new Date().toISOString(),
        ]
      );
    }

    existingKeys.add(key);
    createdAudits.push(audit);
    createdItems.push({
      audit_id: audit.id,
      name: audit.name,
      client_name: audit.client_name,
      financial_year: audit.financial_year,
      row_count: Number(summary.total_audited ?? 0),
      exception_count: Number(summary.exception_count ?? 0),
    });
  }

  if (attachDemoClient) {
    const demoClient = await db.queryOne<{ user_id: string }>(
      "SELECT user_id FROM users WHERE email = 'client@meridianglobal.local'"
    );
    if (demoClient) {
      const hasAccess = await db.queryOne(
        "SELECT id FROM audit_access WHERE user_id = ? LIMIT 1",
        [demoClient.user_id]
      );
      if (!hasAccess) {
        const candidates =
          createdAudits.length > 0
            ? createdAudits
            : (await db.queryAll("SELECT * FROM audits WHERE owner_id = ?", [auditor.user_id])).map(
                mapAuditRow
              );
        const target =
          candidates.find(
            (a) =>
              a.client_name.toLowerCase().includes("meridian") ||
              a.name.toLowerCase().includes("meridian")
          ) || candidates[0];
        if (target) {
          await db.execute(
            "INSERT INTO audit_access (audit_id, user_id, access_level, created_at) VALUES (?, ?, 'CONTRIBUTOR', ?)",
            [target.id, demoClient.user_id, new Date().toISOString()]
          );
        }
      }
    }
  }

  const message =
    createdItems.length > 0
      ? `Created ${createdItems.length} demo audit${createdItems.length !== 1 ? "s" : ""} ready to inspect or assign to clients.`
      : "All 4 preset demo audits already exist in your workspace.";

  return { created: createdItems, skipped_count: skippedCount, message };
}

export async function seedDatabase(options: { includeDemoAudits?: boolean; forceDemoAudits?: boolean } = {}) {
  const { includeDemoAudits = true, forceDemoAudits = false } = options;
  await seedDemoAuthAccounts();

  let createdDemoAudits = 0;
  let skippedDemoAudits = 0;

  if (includeDemoAudits) {
    const audCntRow = await db.queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM audits");
    const existingAudits = Number(audCntRow?.cnt ?? 0);
    if (existingAudits === 0 || forceDemoAudits) {
      const audRow = await db.queryOne(
        "SELECT * FROM users WHERE email = 'auditor@ledgerpulse.local'"
      );
      if (audRow) {
        const res = await seedDemoAuditsForAuditor(mapUserRow(audRow), 4, true);
        createdDemoAudits = res.created.length;
        skippedDemoAudits = res.skipped_count;
      }
    }
  }

  const uRow = await db.queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM users");
  const aRow = await db.queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM audits");
  const fRow = await db.queryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM transaction_findings");

  return {
    dialect: db.dialect,
    users_count: Number(uRow?.cnt ?? 0),
    audits_count: Number(aRow?.cnt ?? 0),
    findings_count: Number(fRow?.cnt ?? 0),
    created_demo_audits: createdDemoAudits,
    skipped_demo_audits: skippedDemoAudits,
  };
}
