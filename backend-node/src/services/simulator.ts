import { FuzzyDuplicateRule, RelativeSizeFactorRule } from "../caats/ideaRules.js";
import {
  BenfordLawRule,
  DuplicateInvoiceRule,
  HighValueRoundNumberRule,
  SplitTransactionRule,
  WeekendOffHoursRule,
} from "../caats/rules.js";
import { mapDatasetRow, type AuditRecord, type DatasetRecord } from "../core/rbac.js";
import { AuditConfigSchema } from "../core/schemas.js";
import { db } from "../db/client.js";
import { DuckDbSession } from "../db/duckdb.js";
import { ThreeWayReconciler } from "../reconciler/threeWay.js";
import { computeSeverity, loadCategoryRows } from "./analyzer.js";
import type { NormalizedRow } from "./normalizer.js";

interface SimCacheEntry {
  sig: string;
  txRows: NormalizedRow[];
  poRows: NormalizedRow[] | null;
  grnRows: NormalizedRow[] | null;
}

const MAX_CACHE_ENTRIES = 8;
const SIM_DF_CACHE = new Map<string, SimCacheEntry>();

function getCachedFrames(
  auditId: string,
  txDatasets: DatasetRecord[],
  poDatasets: DatasetRecord[],
  grnDatasets: DatasetRecord[]
): { txRows: NormalizedRow[]; poRows: NormalizedRow[] | null; grnRows: NormalizedRow[] | null } {
  const sig = [...txDatasets, ...poDatasets, ...grnDatasets]
    .map((d) => `${d.id}:${d.sha256_hash}:${d.mapping_confirmed}`)
    .join("|");

  const hit = SIM_DF_CACHE.get(auditId);
  if (hit && hit.sig === sig) {
    // LRU touch
    SIM_DF_CACHE.delete(auditId);
    SIM_DF_CACHE.set(auditId, hit);
    return { txRows: hit.txRows, poRows: hit.poRows, grnRows: hit.grnRows };
  }

  const { normRows: txRows } = loadCategoryRows(txDatasets, "TX");
  let poRows: NormalizedRow[] | null = null;
  if (poDatasets.length > 0) {
    const loaded = loadCategoryRows(poDatasets, "PO").normRows;
    if (loaded.length > 0) poRows = loaded;
  }
  let grnRows: NormalizedRow[] | null = null;
  if (grnDatasets.length > 0) {
    const loaded = loadCategoryRows(grnDatasets, "GRN").normRows;
    if (loaded.length > 0) grnRows = loaded;
  }

  SIM_DF_CACHE.set(auditId, { sig, txRows, poRows, grnRows });
  if (SIM_DF_CACHE.size > MAX_CACHE_ENTRIES) {
    const oldestKey = SIM_DF_CACHE.keys().next().value;
    if (oldestKey !== undefined) SIM_DF_CACHE.delete(oldestKey);
  }
  return { txRows, poRows, grnRows };
}

function mergeSimulationParams(baseConfig: Record<string, any>, payload: Record<string, any>) {
  const defaults = AuditConfigSchema.parse({});
  const params: Record<string, any> = { ...defaults, ...(baseConfig || {}) };

  if (payload.split_threshold != null) params.approval_threshold = Number(payload.split_threshold);
  else if (payload.approval_threshold != null) params.approval_threshold = Number(payload.approval_threshold);

  if (payload.split_lower_pct != null) params.split_lower_pct = Number(payload.split_lower_pct);
  if (payload.split_window_hours != null) params.split_window_hours = Number(payload.split_window_hours);

  if (payload.price_tolerance_pct != null) {
    params.price_variance_tolerance = Number(payload.price_tolerance_pct) / 100.0;
  } else if (payload.price_variance_tolerance != null) {
    params.price_variance_tolerance = Number(payload.price_variance_tolerance);
  }

  if (payload.high_value_percentile != null) {
    let hp = Number(payload.high_value_percentile);
    if (hp > 1.0) hp /= 100.0;
    params.high_value_percentile = Math.min(Math.max(hp, 0.5), 0.9999);
  }

  if (payload.rsf_threshold != null) params.rsf_threshold = Number(payload.rsf_threshold);
  if (payload.fuzzy_similarity_threshold != null) {
    params.fuzzy_similarity_threshold = Number(payload.fuzzy_similarity_threshold);
  }
  if (payload.off_hours_start != null) params.off_hours_start = Number(payload.off_hours_start);
  if (payload.off_hours_end != null) params.off_hours_end = Number(payload.off_hours_end);
  if (payload.flag_weekends != null) params.flag_weekends = Boolean(payload.flag_weekends);

  return params;
}

async function evaluateInDuckDb(
  conn: DuckDbSession,
  txAmounts: Map<number, number>,
  hasPo: boolean,
  hasGrn: boolean,
  params: Record<string, any>
): Promise<Record<string, any>> {
  const rowPoints = new Map<number, number>();
  const rowTriggered = new Set<number>();
  const ruleCounts: Record<string, number> = {};
  let rsfFlaggedVendors = 0;
  let pThresholdVal = 0.0;

  const rules = [
    new DuplicateInvoiceRule(),
    new BenfordLawRule(),
    new WeekendOffHoursRule(),
    new SplitTransactionRule(),
    new HighValueRoundNumberRule(),
    new FuzzyDuplicateRule(),
    new RelativeSizeFactorRule(),
  ];

  for (const rule of rules) {
    const res = await rule.execute(conn, "tx_norm", params);
    if (rule.rule_id === "RELATIVE_SIZE_FACTOR") {
      rsfFlaggedVendors = Number(res.metadata.flagged_vendor_count || res.findings.length);
    }
    if (res.metadata.p99_threshold !== undefined) {
      pThresholdVal = Number(res.metadata.p99_threshold);
    }
    for (const f of res.findings) {
      rowPoints.set(f.row_index, (rowPoints.get(f.row_index) || 0) + f.points);
      rowTriggered.add(f.row_index);
      ruleCounts[f.rule_id] = (ruleCounts[f.rule_id] || 0) + 1;
    }
  }

  let twmCount = 0;
  if (hasPo || hasGrn) {
    const twmRes = await new ThreeWayReconciler().execute(
      conn,
      "tx_norm",
      hasPo ? "po_norm" : null,
      hasGrn ? "grn_norm" : null,
      Number(params.price_variance_tolerance ?? 0.01)
    );
    twmCount = twmRes.findings.length;
    for (const f of twmRes.findings) {
      rowPoints.set(f.row_index, (rowPoints.get(f.row_index) || 0) + f.points);
      rowTriggered.add(f.row_index);
      ruleCounts[f.rule_id] = (ruleCounts[f.rule_id] || 0) + 1;
    }
  }

  let highCount = 0;
  let mediumCount = 0;
  let lowCount = 0;
  let totalAmount = 0.0;
  let flaggedExposure = 0.0;
  let highExposure = 0.0;

  for (const [idx, amt] of txAmounts.entries()) {
    const absAmt = Math.abs(amt);
    totalAmount += absAmt;
    const score = Math.min(100, rowPoints.get(idx) || 0);
    const sev = computeSeverity(score);
    if (sev === "High") {
      highCount++;
      highExposure += absAmt;
    } else if (sev === "Medium") {
      mediumCount++;
    } else {
      lowCount++;
    }
    if (score >= 30) flaggedExposure += absAmt;
  }

  return {
    total_audited: txAmounts.size,
    exception_count: rowTriggered.size,
    high_risk_count: highCount,
    medium_risk_count: mediumCount,
    low_risk_count: lowCount,
    total_amount_audited: Math.round(totalAmount * 100) / 100,
    flagged_amount_exposure: Math.round(flaggedExposure * 100) / 100,
    high_risk_exposure: Math.round(highExposure * 100) / 100,
    three_way_discrepancy_count: twmCount,
    rsf_flagged_vendors: rsfFlaggedVendors,
    p_threshold_value: pThresholdVal,
    rule_counts: ruleCounts,
  };
}

export async function simulateAuditThresholds(
  audit: AuditRecord,
  payload: Record<string, any>
): Promise<Record<string, any>> {
  const t0 = performance.now();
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

  const { txRows, poRows, grnRows } = getCachedFrames(
    audit.id,
    txDatasets,
    poDatasets,
    grnDatasets
  );
  if (txRows.length === 0) {
    throw new Error("Uploaded transactions/invoices dataset(s) contain 0 rows.");
  }

  const txAmounts = new Map<number, number>();
  for (const r of txRows) {
    txAmounts.set(r.row_index, Number(r.amount || 0.0));
  }

  const defaults = AuditConfigSchema.parse({});
  const baseParams = { ...defaults, ...(audit.config_json || {}) };
  const simParams = mergeSimulationParams(baseParams, payload);

  const conn = await DuckDbSession.create();
  let simulated: Record<string, any>;
  let baseline: Record<string, any>;
  try {
    await conn.registerNormTable("tx_norm", txRows);
    const hasPo = poRows !== null && poRows.length > 0;
    const hasGrn = grnRows !== null && grnRows.length > 0;
    if (hasPo) await conn.registerNormTable("po_norm", poRows!);
    if (hasGrn) await conn.registerNormTable("grn_norm", grnRows!);

    simulated = await evaluateInDuckDb(conn, txAmounts, hasPo, hasGrn, simParams);

    if (audit.summary_json) {
      const committed = audit.summary_json;
      const hiRow = await db.queryOne<{ hi_exp: number }>(
        "SELECT COALESCE(SUM(ABS(amount)), 0.0) AS hi_exp FROM transaction_findings WHERE audit_id = ? AND risk_score >= 60",
        [audit.id]
      );
      const rsfList = Array.isArray(committed.rsf_vendors) ? committed.rsf_vendors : [];
      baseline = {
        total_audited: Number(committed.total_audited ?? txAmounts.size),
        exception_count: Number(committed.exception_count ?? 0),
        high_risk_count: Number(committed.high_risk_count ?? 0),
        medium_risk_count: Number(committed.medium_risk_count ?? 0),
        low_risk_count: Number(committed.low_risk_count ?? 0),
        total_amount_audited: Number(committed.total_amount_audited ?? 0.0),
        flagged_amount_exposure: Number(committed.flagged_amount_exposure ?? 0.0),
        high_risk_exposure: Math.round(Number(hiRow?.hi_exp ?? 0.0) * 100) / 100,
        three_way_discrepancy_count: Number(committed.three_way_discrepancy_count ?? 0),
        rsf_flagged_vendors: rsfList.filter((v: any) => v?.flagged).length,
        p_threshold_value: Number(committed.p99_threshold ?? 0.0),
        rule_counts: committed.rule_counts || {},
      };
    } else {
      baseline = await evaluateInDuckDb(conn, txAmounts, hasPo, hasGrn, baseParams);
    }
  } finally {
    conn.close();
  }

  const baseExc = Number(baseline.exception_count || 0);
  const excDelta = Number(simulated.exception_count || 0) - baseExc;
  const excDeltaPct = baseExc > 0 ? Math.round((excDelta / baseExc) * 1000) / 10 : 0.0;

  return {
    baseline,
    simulated,
    deltas: {
      exception_delta: excDelta,
      exception_delta_pct: excDeltaPct,
      high_risk_count_delta: Number(simulated.high_risk_count || 0) - Number(baseline.high_risk_count || 0),
      flagged_exposure_delta:
        Math.round((Number(simulated.flagged_amount_exposure || 0) - Number(baseline.flagged_amount_exposure || 0)) * 100) / 100,
      high_risk_exposure_delta:
        Math.round((Number(simulated.high_risk_exposure || 0) - Number(baseline.high_risk_exposure || 0)) * 100) / 100,
      three_way_delta:
        Number(simulated.three_way_discrepancy_count || 0) - Number(baseline.three_way_discrepancy_count || 0),
      rsf_vendor_delta: Number(simulated.rsf_flagged_vendors || 0) - Number(baseline.rsf_flagged_vendors || 0),
    },
    params_used: {
      split_threshold: Number(simParams.approval_threshold),
      split_lower_pct: Number(simParams.split_lower_pct),
      split_window_hours: Number(simParams.split_window_hours),
      price_tolerance_pct: Math.round(Number(simParams.price_variance_tolerance) * 10000) / 100,
      high_value_percentile: Number(simParams.high_value_percentile),
      rsf_threshold: Number(simParams.rsf_threshold),
      fuzzy_similarity_threshold: Number(simParams.fuzzy_similarity_threshold),
      off_hours_start: Number(simParams.off_hours_start),
      off_hours_end: Number(simParams.off_hours_end),
      flag_weekends: Boolean(simParams.flag_weekends),
    },
    duration_ms: Math.round((performance.now() - t0) * 100) / 100,
  };
}
