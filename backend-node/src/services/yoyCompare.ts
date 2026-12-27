import type { DatasetRecord } from "../core/rbac.js";
import { DuckDbSession } from "../db/duckdb.js";
import { loadTabularFromPath } from "./ingestion.js";
import { buildNormalizedRows } from "./normalizer.js";

function findGlCol(columns: string[]): string | null {
  for (const col of columns) {
    if (/(gl|account|debit_account|cost_center|category|expense)/i.test(col)) {
      return col;
    }
  }
  return null;
}

function preparePeriodRows(dataset: DatasetRecord, groupBy: "vendor_name" | "gl_account") {
  const loaded = loadTabularFromPath(dataset.file_path);
  const mapping: Record<string, string | null> =
    dataset.confirmed_mapping_json && Object.keys(dataset.confirmed_mapping_json).length > 0
      ? dataset.confirmed_mapping_json
      : Object.fromEntries(
          Object.entries(dataset.inferred_mapping_json || {}).map(([k, v]: [string, any]) => [
            k,
            v?.source_column ?? null,
          ])
        );

  const normRows = buildNormalizedRows(loaded.rows, mapping, "TX");
  if (normRows.length === 0) {
    throw new Error(`Dataset '${dataset.filename}' contains 0 rows.`);
  }

  const glCol = findGlCol(loaded.columns);
  return normRows.map((row, idx) => {
    const raw = loaded.rows[idx] || {};
    let display: string;
    let normKey: string;
    if (groupBy === "gl_account") {
      display = glCol ? String(raw[glCol] ?? "").trim() : "";
      if (!display) display = String(row.po_reference || "Unassigned GL").trim();
      normKey = display.toLowerCase().replace(/\s+/g, " ").trim();
    } else {
      display = String(row.vendor_name || row.vendor_id || "Unknown Vendor").trim();
      normKey = display.toLowerCase().replace(/[^a-z0-9]/g, "") || "unknownvendor";
    }
    return {
      norm_key: normKey,
      display_name: display,
      amount: Number(row.amount || 0.0),
    };
  });
}

export async function compareYoyPeriods(
  priorDataset: DatasetRecord,
  currentDataset: DatasetRecord,
  groupBy: "vendor_name" | "gl_account" = "vendor_name"
): Promise<Record<string, any>> {
  const priorRows = preparePeriodRows(priorDataset, groupBy);
  const currRows = preparePeriodRows(currentDataset, groupBy);

  const conn = await DuckDbSession.create();
  let rawRows: Record<string, any>[] = [];
  try {
    const cols = ["norm_key", "display_name", "amount"];
    const types = { norm_key: "VARCHAR" as const, display_name: "VARCHAR" as const, amount: "DOUBLE" as const };
    await conn.registerVarcharOrTypedTable("prior_src", cols, priorRows, types);
    await conn.registerVarcharOrTypedTable("curr_src", cols, currRows, types);

    rawRows = await conn.queryAll(`
      WITH prior_agg AS (
        SELECT
          norm_key,
          ANY_VALUE(display_name) AS prior_label,
          COUNT(*) AS prior_count,
          ROUND(SUM(amount), 2) AS prior_total
        FROM prior_src
        GROUP BY norm_key
      ),
      curr_agg AS (
        SELECT
          norm_key,
          ANY_VALUE(display_name) AS curr_label,
          COUNT(*) AS current_count,
          ROUND(SUM(amount), 2) AS current_total
        FROM curr_src
        GROUP BY norm_key
      ),
      joined AS (
        SELECT
          COALESCE(c.norm_key, p.norm_key) AS norm_key,
          COALESCE(c.curr_label, p.prior_label) AS entity_name,
          COALESCE(p.prior_count, 0) AS prior_count,
          COALESCE(c.current_count, 0) AS current_count,
          ROUND(COALESCE(p.prior_total, 0.0), 2) AS prior_total,
          ROUND(COALESCE(c.current_total, 0.0), 2) AS current_total
        FROM prior_agg p
        FULL OUTER JOIN curr_agg c ON p.norm_key = c.norm_key
      )
      SELECT
        norm_key,
        entity_name,
        prior_count,
        current_count,
        prior_total,
        current_total,
        ROUND(current_total - prior_total, 2) AS abs_variance,
        CASE
          WHEN ABS(prior_total) > 0.001
          THEN ROUND(((current_total - prior_total) / ABS(prior_total)) * 100.0, 2)
          ELSE NULL
        END AS pct_variance,
        CASE
          WHEN prior_total = 0 AND current_total != 0 THEN 'NEW_VENDOR'
          WHEN current_total = 0 AND prior_total != 0 THEN 'MISSING_RECURRING'
          WHEN ABS(prior_total) > 0.001 AND ((current_total - prior_total) / ABS(prior_total)) * 100.0 > 30.0 THEN 'SPIKE'
          WHEN ABS(prior_total) > 0.001 AND ((current_total - prior_total) / ABS(prior_total)) * 100.0 < -30.0 THEN 'DROP'
          ELSE 'STABLE'
        END AS classification
      FROM joined
      ORDER BY ABS(current_total - prior_total) DESC
    `);
  } finally {
    conn.close();
  }

  let priorGrand = 0.0;
  let currGrand = 0.0;
  const counts: Record<string, number> = {
    NEW_VENDOR: 0,
    MISSING_RECURRING: 0,
    SPIKE: 0,
    DROP: 0,
    STABLE: 0,
  };

  const rows = rawRows.map((r) => {
    const pVal = Number(r.prior_total || 0);
    const cVal = Number(r.current_total || 0);
    const cls = String(r.classification || "STABLE");
    priorGrand += pVal;
    currGrand += cVal;
    counts[cls] = (counts[cls] || 0) + 1;
    return {
      norm_key: String(r.norm_key),
      entity_name: String(r.entity_name),
      prior_count: Number(r.prior_count || 0),
      current_count: Number(r.current_count || 0),
      prior_total: pVal,
      current_total: cVal,
      abs_variance: Number(r.abs_variance || 0),
      pct_variance: r.pct_variance !== null && r.pct_variance !== undefined ? Number(r.pct_variance) : null,
      classification: cls,
    };
  });

  const netVar = Math.round((currGrand - priorGrand) * 100) / 100;
  const netPct =
    Math.abs(priorGrand) > 0.001
      ? Math.round(((currGrand - priorGrand) / Math.abs(priorGrand)) * 10000) / 100
      : null;

  const top10Chart = [...rows]
    .sort(
      (a, b) =>
        Math.max(Math.abs(b.prior_total), Math.abs(b.current_total)) -
        Math.max(Math.abs(a.prior_total), Math.abs(a.current_total))
    )
    .slice(0, 10);

  return {
    group_by: groupBy,
    prior_dataset_name: priorDataset.filename,
    current_dataset_name: currentDataset.filename,
    summary: {
      prior_grand_total: Math.round(priorGrand * 100) / 100,
      current_grand_total: Math.round(currGrand * 100) / 100,
      net_variance: netVar,
      net_pct_variance: netPct,
      entity_count: rows.length,
      new_vendors_count: counts.NEW_VENDOR,
      missing_recurring_count: counts.MISSING_RECURRING,
      spikes_count: counts.SPIKE,
      drops_count: counts.DROP,
    },
    top_10_chart: top10Chart,
    rows,
  };
}
