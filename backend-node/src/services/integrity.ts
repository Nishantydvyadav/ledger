import type { DatasetRecord } from "../core/rbac.js";
import { db, parseJsonCol } from "../db/client.js";
import { DuckDbSession } from "../db/duckdb.js";
import { DATE_PATTERNS, loadTabularFromPath, type LoadedTabularData } from "./ingestion.js";

const INTEGRITY_MEM_CACHE = new Map<string, Record<string, any>>();

export function quoteIdent(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"';
}

export function numericExpr(col: string): string {
  const q = quoteIdent(col);
  const cleaned = `NULLIF(TRIM(REGEXP_REPLACE(CAST(${q} AS VARCHAR), '[\\$€£,\\s]', '', 'g')), '')`;
  return `
    CASE
      WHEN ${cleaned} IS NULL THEN NULL
      WHEN LEFT(${cleaned}, 1) = '(' AND RIGHT(${cleaned}, 1) = ')'
        THEN -TRY_CAST(SUBSTR(${cleaned}, 2, LENGTH(${cleaned}) - 2) AS DOUBLE)
      ELSE TRY_CAST(${cleaned} AS DOUBLE)
    END
  `;
}

export function dateExpr(col: string): string {
  const q = quoteIdent(col);
  const cleaned = `NULLIF(TRIM(CAST(${q} AS VARCHAR)), '')`;
  return `
    COALESCE(
      TRY_CAST(REPLACE(${cleaned}, 'T', ' ') AS TIMESTAMP),
      TRY_STRPTIME(${cleaned}, '%Y-%m-%d %H:%M:%S'),
      TRY_STRPTIME(${cleaned}, '%Y-%m-%d'),
      TRY_STRPTIME(${cleaned}, '%Y/%m/%d %H:%M:%S'),
      TRY_STRPTIME(${cleaned}, '%Y/%m/%d'),
      TRY_STRPTIME(${cleaned}, '%m/%d/%Y %H:%M:%S'),
      TRY_STRPTIME(${cleaned}, '%m/%d/%Y'),
      TRY_STRPTIME(${cleaned}, '%d/%m/%Y %H:%M:%S'),
      TRY_STRPTIME(${cleaned}, '%d/%m/%Y'),
      TRY_STRPTIME(${cleaned}, '%d-%m-%Y'),
      TRY_STRPTIME(${cleaned}, '%d-%b-%Y')
    )
  `;
}

export function classifyColumn(data: LoadedTabularData, col: string): "numeric" | "date" | "text" {
  const samples: string[] = [];
  let numJsCount = 0;
  let dateJsCount = 0;
  for (const r of data.rows) {
    const v = r[col];
    if (v === null || v === undefined) continue;
    if (typeof v === "number" && !Number.isNaN(v)) numJsCount++;
    if (v instanceof Date) dateJsCount++;
    const s = String(v).trim();
    if (s !== "") {
      samples.push(s);
      if (samples.length >= 100) break;
    }
  }
  if (samples.length === 0) return "text";
  if (numJsCount / samples.length >= 0.8) return "numeric";
  if (dateJsCount / samples.length >= 0.8) return "date";

  const numHits = samples.filter((s) =>
    /^\(?-?[$€£,]?\d[\d,]*(\.\d+)?\)?$/.test(s.replace(/\s+/g, ""))
  ).length;
  if (numHits / samples.length >= 0.7) return "numeric";

  const dateHits = samples.filter((s) => DATE_PATTERNS.some(([, pat]) => pat.test(s))).length;
  if (dateHits / samples.length >= 0.6) return "date";

  return "text";
}

function roundOpt(val: unknown, digits = 2): number | null {
  if (val === null || val === undefined) return null;
  const f = Number(val);
  if (!Number.isFinite(f)) return null;
  const factor = Math.pow(10, digits);
  return Math.round(f * factor) / factor;
}

export async function computeDatasetIntegrity(dataset: DatasetRecord): Promise<Record<string, any>> {
  const mapping: Record<string, string | null> =
    dataset.confirmed_mapping_json && Object.keys(dataset.confirmed_mapping_json).length > 0
      ? dataset.confirmed_mapping_json
      : Object.fromEntries(
          Object.entries(dataset.inferred_mapping_json || {}).map(([k, v]: [string, any]) => [
            k,
            v?.source_column ?? null,
          ])
        );

  const reverseMap: Record<string, string> = {};
  for (const [canon, src] of Object.entries(mapping)) {
    if (src) reverseMap[src] = canon;
  }

  const diagnostics = dataset.diagnostics_json || {};
  let amountCol = mapping.amount ?? null;
  let pkCol =
    mapping.transaction_id ||
    mapping.po_reference ||
    mapping.grn_reference ||
    (diagnostics.primary_key_column as string | undefined) ||
    null;

  const cacheKey = `${dataset.sha256_hash}:${amountCol || ""}:${pkCol || ""}`;
  if (INTEGRITY_MEM_CACHE.has(cacheKey)) {
    return {
      ...INTEGRITY_MEM_CACHE.get(cacheKey)!,
      dataset_id: dataset.id,
      filename: dataset.filename,
      dataset_type: dataset.dataset_type,
      cached: true,
    };
  }

  const dbCached = await db.queryOne<{ payload_json: any }>(
    "SELECT payload_json FROM dataset_integrity_cache WHERE cache_key = ?",
    [cacheKey]
  );
  if (dbCached) {
    const cachedPayload = parseJsonCol<Record<string, any>>(dbCached.payload_json, {});
    INTEGRITY_MEM_CACHE.set(cacheKey, cachedPayload);
    return {
      ...cachedPayload,
      dataset_id: dataset.id,
      filename: dataset.filename,
      dataset_type: dataset.dataset_type,
      cached: true,
    };
  }

  const data = loadTabularFromPath(dataset.file_path);
  const columns = data.columns;
  if (!pkCol && columns.length > 0) pkCol = columns[0];

  const colTypes: Record<string, "numeric" | "date" | "text"> = {};
  for (const col of columns) colTypes[col] = classifyColumn(data, col);
  if (!amountCol) {
    amountCol = columns.find((c) => colTypes[c] === "numeric") ?? null;
  }

  const conn = await DuckDbSession.create();
  try {
    await conn.registerVarcharOrTypedTable("raw_ds", columns, data.rows);

    let amtSelect =
      "0.0 AS net_amount, 0.0 AS absolute_amount, 0.0 AS debit_total, 0.0 AS credit_total";
    if (amountCol && columns.includes(amountCol)) {
      const amtSql = numericExpr(amountCol);
      amtSelect = `
        COALESCE(SUM(${amtSql}), 0.0) AS net_amount,
        COALESCE(SUM(ABS(${amtSql})), 0.0) AS absolute_amount,
        COALESCE(SUM(CASE WHEN (${amtSql}) > 0 THEN (${amtSql}) ELSE 0.0 END), 0.0) AS debit_total,
        COALESCE(SUM(CASE WHEN (${amtSql}) < 0 THEN (${amtSql}) ELSE 0.0 END), 0.0) AS credit_total
      `;
    }

    const pkSelect =
      pkCol && columns.includes(pkCol)
        ? `COUNT(*) FILTER (WHERE ${quoteIdent(pkCol)} IS NULL OR TRIM(CAST(${quoteIdent(pkCol)} AS VARCHAR)) = '') AS null_key_count`
        : "0 AS null_key_count";

    const ctRow = await conn.queryOne(`SELECT COUNT(*) AS record_count, ${amtSelect}, ${pkSelect} FROM raw_ds`);
    const controlTotals = {
      record_count: Number(ctRow?.record_count ?? 0),
      net_amount: Math.round(Number(ctRow?.net_amount ?? 0.0) * 100) / 100,
      absolute_amount: Math.round(Number(ctRow?.absolute_amount ?? 0.0) * 100) / 100,
      debit_total: Math.round(Number(ctRow?.debit_total ?? 0.0) * 100) / 100,
      credit_total: Math.round(Number(ctRow?.credit_total ?? 0.0) * 100) / 100,
      null_key_count: Number(ctRow?.null_key_count ?? 0),
      amount_column: amountCol,
      primary_key_column: pkCol,
    };

    const fieldStatistics: Record<string, any>[] = [];
    for (const col of columns) {
      const ftype = colTypes[col];
      if (ftype !== "numeric" && ftype !== "date") continue;
      const qCol = quoteIdent(col);
      const blankFilter = `(${qCol} IS NULL OR TRIM(CAST(${qCol} AS VARCHAR)) = '')`;

      if (ftype === "numeric") {
        const numSql = numericExpr(col);
        const r = await conn.queryOne(`
          WITH vals AS (
            SELECT ${blankFilter} AS is_blank, ${numSql} AS v FROM raw_ds
          )
          SELECT
            MIN(v) AS min_v,
            MAX(v) AS max_v,
            AVG(v) AS avg_v,
            SUM(v) AS sum_v,
            STDDEV_SAMP(v) AS std_v,
            COUNT(*) FILTER (WHERE v = 0) AS zero_cnt,
            COUNT(*) FILTER (WHERE v < 0) AS neg_cnt,
            COUNT(*) FILTER (WHERE is_blank OR v IS NULL) AS null_cnt,
            COUNT(DISTINCT v) AS uniq_cnt
          FROM vals
        `);
        fieldStatistics.push({
          column_name: col,
          canonical_field: reverseMap[col] ?? null,
          field_type: "numeric",
          min: roundOpt(r?.min_v, 4),
          max: roundOpt(r?.max_v, 4),
          avg: roundOpt(r?.avg_v, 4),
          sum: roundOpt(r?.sum_v, 2),
          std_dev: roundOpt(r?.std_v, 4),
          zero_count: Number(r?.zero_cnt ?? 0),
          negative_count: Number(r?.neg_cnt ?? 0),
          null_count: Number(r?.null_cnt ?? 0),
          unique_count: Number(r?.uniq_cnt ?? 0),
          earliest_date: null,
          latest_date: null,
        });
      } else {
        const dtSql = dateExpr(col);
        const r = await conn.queryOne(`
          WITH vals AS (
            SELECT ${blankFilter} AS is_blank, ${dtSql} AS dt FROM raw_ds
          )
          SELECT
            MIN(dt) AS min_dt,
            MAX(dt) AS max_dt,
            COUNT(*) FILTER (WHERE is_blank OR dt IS NULL) AS null_cnt,
            COUNT(DISTINCT dt) AS uniq_cnt
          FROM vals
        `);
        fieldStatistics.push({
          column_name: col,
          canonical_field: reverseMap[col] ?? null,
          field_type: "date",
          min: null,
          max: null,
          avg: null,
          sum: null,
          std_dev: null,
          zero_count: 0,
          negative_count: 0,
          null_count: Number(r?.null_cnt ?? 0),
          unique_count: Number(r?.uniq_cnt ?? 0),
          earliest_date: r?.min_dt ? String(r.min_dt).replace(" ", "T") : null,
          latest_date: r?.max_dt ? String(r.max_dt).replace(" ", "T") : null,
        });
      }
    }

    const computedAt = new Date().toISOString();
    const basePayload = {
      sha256_hash: dataset.sha256_hash,
      control_totals: controlTotals,
      field_statistics: fieldStatistics,
      computed_at: computedAt,
    };

    INTEGRITY_MEM_CACHE.set(cacheKey, basePayload);
    await db.execute(
      `INSERT INTO dataset_integrity_cache (cache_key, file_hash_sha256, payload_json, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (cache_key) DO NOTHING`,
      [cacheKey, dataset.sha256_hash, basePayload, computedAt]
    );

    return {
      ...basePayload,
      dataset_id: dataset.id,
      filename: dataset.filename,
      dataset_type: dataset.dataset_type,
      cached: false,
    };
  } finally {
    conn.close();
  }
}
