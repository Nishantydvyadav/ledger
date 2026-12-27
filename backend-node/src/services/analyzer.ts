import { randomUUID } from "node:crypto";
import type { RuleFinding } from "../caats/base.js";
import { getDefaultRules } from "../caats/index.js";
import { mapDatasetRow, type AuditRecord, type DatasetRecord } from "../core/rbac.js";
import { db } from "../db/client.js";
import { DuckDbSession } from "../db/duckdb.js";
import { ThreeWayReconciler } from "../reconciler/threeWay.js";
import { loadTabularFromPath } from "./ingestion.js";
import { buildNormalizedRows, type NormalizedRow } from "./normalizer.js";

export function computeSeverity(riskScore: number): "High" | "Medium" | "Low" {
  if (riskScore >= 60) return "High";
  if (riskScore >= 30) return "Medium";
  return "Low";
}

function pickRawField(raw: Record<string, any>, candidates: string[]): string {
  const lowMap: Record<string, any> = {};
  for (const [k, v] of Object.entries(raw)) {
    lowMap[String(k).trim().toLowerCase()] = v;
  }
  for (const c of candidates) {
    if (lowMap[c] !== undefined && lowMap[c] !== null) {
      return String(lowMap[c]).trim();
    }
  }
  return "";
}

export function loadCategoryRows(
  datasets: DatasetRecord[],
  defaultIdPrefix: string,
  gapColumn = ""
): {
  normRows: NormalizedRow[];
  rawDicts: Record<string, any>[];
  rowDatasetIds: string[];
} {
  const normRows: NormalizedRow[] = [];
  const rawDicts: Record<string, any>[] = [];
  const rowDatasetIds: string[] = [];
  let offset = 0;

  for (const ds of datasets) {
    const mapping: Record<string, string | null> =
      ds.confirmed_mapping_json && Object.keys(ds.confirmed_mapping_json).length > 0
        ? ds.confirmed_mapping_json
        : Object.fromEntries(
            Object.entries(ds.inferred_mapping_json || {}).map(([k, v]: [string, any]) => [
              k,
              v?.source_column ?? null,
            ])
          );

    const loaded = loadTabularFromPath(ds.file_path);
    const built = buildNormalizedRows(loaded.rows, mapping, defaultIdPrefix, offset);
    for (let i = 0; i < built.length; i++) {
      const r = built[i];
      const raw = loaded.rows[i] || {};
      if (gapColumn && !(gapColumn in r)) {
        r.gap_seq_raw = raw[gapColumn] !== undefined && raw[gapColumn] !== null ? String(raw[gapColumn]) : "";
      }
      r.debit_account = pickRawField(raw, ["debit_account", "dr_account", "debit_acct", "gl_debit"]);
      r.credit_account = pickRawField(raw, ["credit_account", "cr_account", "credit_acct", "gl_credit"]);
      r.entry_type = pickRawField(raw, ["entry_type", "journal_type", "posting_type", "source", "je_type"]);
      normRows.push(r);
      rawDicts.push(raw);
      rowDatasetIds.push(ds.id);
    }
    offset += built.length;
  }

  return { normRows, rawDicts, rowDatasetIds };
}

export async function runAuditAnalysis(
  audit: AuditRecord,
  actor = "Lead Auditor"
): Promise<Record<string, any>> {
  const dsRows = await db.queryAll(
    "SELECT * FROM datasets WHERE audit_id = ? ORDER BY uploaded_at ASC",
    [audit.id]
  );
  const allDatasets = dsRows.map(mapDatasetRow);
  const rootDatasets = allDatasets.filter((d) => !d.parent_dataset_id);
  const datasets = rootDatasets.length > 0 ? rootDatasets : allDatasets;

  const txDatasets = datasets.filter((d) => d.dataset_type === "transactions");
  if (txDatasets.length === 0) {
    throw new Error("No transactions/invoices dataset has been uploaded for this audit.");
  }

  const poDatasets = datasets.filter((d) => d.dataset_type === "purchase_orders");
  const grnDatasets = datasets.filter((d) => d.dataset_type === "grns");

  const params: Record<string, any> = { ...(audit.config_json || {}) };
  const gapCol = String(params.gap_sequence_column || "invoice_no").trim();

  const { normRows: txNormRows, rawDicts: rawTxDicts, rowDatasetIds } = loadCategoryRows(
    txDatasets,
    "TX",
    gapCol
  );
  if (txNormRows.length === 0) {
    throw new Error("Uploaded transactions/invoices dataset(s) contain 0 rows.");
  }

  const findingsByRow = new Map<number, RuleFinding[]>();
  const addFinding = (f: RuleFinding) => {
    const arr = findingsByRow.get(f.row_index) || [];
    arr.push(f);
    findingsByRow.set(f.row_index, arr);
  };

  const ruleCounts: Record<string, number> = {};
  const rulesExecuted: Array<Record<string, any>> = [];
  let benfordMeta: Record<string, any> = {};
  let benfordFirstTwoMeta: Record<string, any> = {};
  let gapsMeta: Record<string, any>[] = [];
  let gapSummary: Record<string, any> = {};
  let stratificationMeta: Record<string, any>[] = [];
  let agingMeta: Record<string, any>[] = [];
  let agingAsOfDate: string | null = null;
  let rsfVendorsMeta: Record<string, any>[] = [];
  let fuzzyClustersMeta: Record<string, any>[] = [];
  let rarePairsMeta: Record<string, any>[] = [];
  let cutoffTimelineMeta: Record<string, any>[] = [];
  let p99Threshold = 0.0;
  let twmDiscrepancyCount = 0;
  let twmCards: Record<number, Record<string, any>> = {};

  const conn = await DuckDbSession.create();
  try {
    await conn.registerNormTable("tx_norm", txNormRows);

    let poTableName: string | null = null;
    if (poDatasets.length > 0) {
      const { normRows: poRows } = loadCategoryRows(poDatasets, "PO");
      if (poRows.length > 0) {
        await conn.registerNormTable("po_norm", poRows);
        poTableName = "po_norm";
      }
    }

    let grnTableName: string | null = null;
    if (grnDatasets.length > 0) {
      const { normRows: grnRows } = loadCategoryRows(grnDatasets, "GRN");
      if (grnRows.length > 0) {
        await conn.registerNormTable("grn_norm", grnRows);
        grnTableName = "grn_norm";
      }
    }

    for (const rule of getDefaultRules()) {
      const t0 = performance.now();
      const res = await rule.execute(conn, "tx_norm", params);
      const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

      for (const f of res.findings) {
        addFinding(f);
        ruleCounts[f.rule_id] = (ruleCounts[f.rule_id] || 0) + 1;
      }

      if (res.metadata.benford) benfordMeta = res.metadata.benford;
      if (res.metadata.benford_first_two) benfordFirstTwoMeta = res.metadata.benford_first_two;
      if (res.metadata.p99_threshold !== undefined) p99Threshold = Number(res.metadata.p99_threshold);
      if (res.metadata.gaps) {
        gapsMeta = res.metadata.gaps;
        gapSummary = {
          gap_column: res.metadata.gap_column,
          gap_range_count: res.metadata.gap_range_count,
          total_missing: res.metadata.total_missing,
        };
      }
      if (res.metadata.stratification) {
        stratificationMeta = res.metadata.stratification;
        agingMeta = res.metadata.aging || [];
        agingAsOfDate = res.metadata.aging_as_of_date ?? null;
      }
      if (res.metadata.rsf_vendors) rsfVendorsMeta = res.metadata.rsf_vendors;
      if (res.metadata.fuzzy_clusters) fuzzyClustersMeta = res.metadata.fuzzy_clusters;
      if (res.metadata.rare_pairs) rarePairsMeta = res.metadata.rare_pairs;
      if (res.metadata.cutoff_timeline) cutoffTimelineMeta = res.metadata.cutoff_timeline;

      rulesExecuted.push({
        rule_id: res.rule_id,
        rule_name: res.rule_name,
        finding_count: res.findings.length,
        duration_ms: elapsedMs,
      });
    }

    const tTwm = performance.now();
    const reconciler = new ThreeWayReconciler();
    const twmRes = await reconciler.execute(
      conn,
      "tx_norm",
      poTableName,
      grnTableName,
      Number(params.price_variance_tolerance ?? 0.01)
    );
    const twmElapsed = Math.round((performance.now() - tTwm) * 100) / 100;
    twmCards = twmRes.cards;
    twmDiscrepancyCount = twmRes.findings.length;
    rulesExecuted.push({
      rule_id: reconciler.rule_id,
      rule_name: reconciler.rule_name,
      finding_count: twmDiscrepancyCount,
      duration_ms: twmElapsed,
    });
    for (const f of twmRes.findings) {
      addFinding(f);
      ruleCounts[f.rule_id] = (ruleCounts[f.rule_id] || 0) + 1;
    }
  } finally {
    conn.close();
  }

  const nowIso = new Date().toISOString();
  let highCount = 0;
  let mediumCount = 0;
  let lowCount = 0;
  let exceptionCount = 0;
  let totalAmount = 0.0;
  let flaggedExposure = 0.0;

  const payloads: Array<Record<string, any>> = [];
  for (const row of txNormRows) {
    const idx = row.row_index;
    const amt = Number(row.amount || 0.0);
    totalAmount += Math.abs(amt);

    const rowFindings = findingsByRow.get(idx) || [];
    const rawScore = rowFindings.reduce((acc, f) => acc + f.points, 0);
    const riskScore = Math.min(100, rawScore);
    const severity = computeSeverity(riskScore);

    if (severity === "High") highCount++;
    else if (severity === "Medium") mediumCount++;
    else lowCount++;

    const triggeredRules: string[] = [];
    const breakdown: Array<Record<string, any>> = [];
    for (const f of rowFindings) {
      if (!triggeredRules.includes(f.rule_id)) triggeredRules.push(f.rule_id);
      breakdown.push({
        rule_id: f.rule_id,
        label: f.rule_name,
        points: f.points,
        evidence: f.evidence,
        details: f.details,
      });
    }

    if (triggeredRules.length > 0) exceptionCount++;
    if (riskScore >= 30) flaggedExposure += Math.abs(amt);

    payloads.push({
      id: randomUUID(),
      audit_id: audit.id,
      dataset_id: rowDatasetIds[idx] ?? txDatasets[0].id,
      row_index: idx,
      transaction_id: row.transaction_id,
      tx_date: row.tx_date_str || null,
      amount: amt,
      vendor_id: row.vendor_id || null,
      vendor_name: row.vendor_name || null,
      invoice_no: row.invoice_no || null,
      po_reference: row.po_reference || null,
      grn_reference: row.grn_reference || null,
      unit_price: row.unit_price,
      quantity: row.quantity,
      raw_record_json: rawTxDicts[idx] || {},
      risk_score: riskScore,
      severity,
      triggered_rules_json: triggeredRules,
      score_breakdown_json: breakdown,
      three_way_match_json: twmCards[idx] ?? null,
      investigation_status: "Open",
      auditor_notes: "",
      client_responses_json: [],
      shared_with_client: false,
      ai_memo: null,
      ai_memo_model: null,
      updated_at: nowIso,
    });
  }

  const summary: Record<string, any> = {
    total_audited: txNormRows.length,
    exception_count: exceptionCount,
    high_risk_count: highCount,
    medium_risk_count: mediumCount,
    low_risk_count: lowCount,
    total_amount_audited: Math.round(totalAmount * 100) / 100,
    flagged_amount_exposure: Math.round(flaggedExposure * 100) / 100,
    three_way_discrepancy_count: twmDiscrepancyCount,
    rule_counts: ruleCounts,
    benford: benfordMeta,
    benford_first_two: benfordFirstTwoMeta,
    gaps: gapsMeta,
    gap_summary: gapSummary,
    stratification: stratificationMeta,
    aging: agingMeta,
    aging_as_of_date: agingAsOfDate,
    rsf_vendors: rsfVendorsMeta,
    fuzzy_clusters: fuzzyClustersMeta,
    rare_pairs: rarePairsMeta,
    cutoff_timeline: cutoffTimelineMeta,
    rules_executed: rulesExecuted,
    p99_threshold: p99Threshold,
    last_run_at: nowIso,
  };

  await db.transaction(async (tx) => {
    await tx.execute("DELETE FROM transaction_findings WHERE audit_id = ?", [audit.id]);

    const chunkSize = tx.dialect === "sqlite" ? 30 : 200;
    for (let start = 0; start < payloads.length; start += chunkSize) {
      const chunk = payloads.slice(start, start + chunkSize);
      const valuesSql = chunk
        .map(
          () =>
            "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .join(", ");
      const flatParams: any[] = [];
      for (const p of chunk) {
        flatParams.push(
          p.id,
          p.audit_id,
          p.dataset_id,
          p.row_index,
          p.transaction_id,
          p.tx_date,
          p.amount,
          p.vendor_id,
          p.vendor_name,
          p.invoice_no,
          p.po_reference,
          p.grn_reference,
          p.unit_price,
          p.quantity,
          p.raw_record_json,
          p.risk_score,
          p.severity,
          p.triggered_rules_json,
          p.score_breakdown_json,
          p.three_way_match_json,
          p.investigation_status,
          p.auditor_notes,
          p.client_responses_json,
          p.shared_with_client,
          p.ai_memo,
          p.ai_memo_model,
          p.updated_at
        );
      }
      await tx.execute(
        `INSERT INTO transaction_findings (
          id, audit_id, dataset_id, row_index, transaction_id, tx_date, amount,
          vendor_id, vendor_name, invoice_no, po_reference, grn_reference,
          unit_price, quantity, raw_record_json, risk_score, severity,
          triggered_rules_json, score_breakdown_json, three_way_match_json,
          investigation_status, auditor_notes, client_responses_json,
          shared_with_client, ai_memo, ai_memo_model, updated_at
        ) VALUES ${valuesSql}`,
        flatParams
      );
    }

    await tx.execute(
      "UPDATE audits SET summary_json = ?, status = 'completed', updated_at = ? WHERE id = ?",
      [summary, nowIso, audit.id]
    );

    const runSummary = {
      total_audited: txNormRows.length,
      exception_count: exceptionCount,
      high_risk_count: highCount,
      medium_risk_count: mediumCount,
      three_way_discrepancy_count: twmDiscrepancyCount,
      rule_counts: ruleCounts,
    };
    await tx.execute(
      `INSERT INTO audit_runs (id, audit_id, actor, status, rules_executed_json, config_snapshot_json, summary_json, executed_at)
       VALUES (?, ?, ?, 'completed', ?, ?, ?, ?)`,
      [randomUUID(), audit.id, actor, rulesExecuted, params, runSummary, nowIso]
    );

    await tx.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'ANALYSIS_EXECUTED', ?, ?, ?)`,
      [
        audit.id,
        actor,
        {
          total_audited: txNormRows.length,
          exception_count: exceptionCount,
          high_risk_count: highCount,
          three_way_discrepancy_count: twmDiscrepancyCount,
          dataset_files: datasets.map((d) => ({
            id: d.id,
            type: d.dataset_type,
            filename: d.filename,
            sha256: d.sha256_hash,
          })),
        },
        nowIso,
      ]
    );
  });

  return summary;
}
