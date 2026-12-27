import type { DatasetRecord } from "../core/rbac.js";
import { DuckDbSession } from "../db/duckdb.js";
import { loadTabularFromPath } from "./ingestion.js";
import { classifyColumn, numericExpr, quoteIdent } from "./integrity.js";

function aggSql(agg: string, field: string, numericCols: Set<string>): string {
  const q = quoteIdent(field);
  if (agg === "COUNT") return `COUNT(${q})`;
  if (agg === "COUNT_DISTINCT") return `COUNT(DISTINCT ${q})`;
  const expr = numericCols.has(field) ? numericExpr(field) : `TRY_CAST(${q} AS DOUBLE)`;
  if (agg === "SUM") return `COALESCE(SUM(${expr}), 0.0)`;
  if (agg === "AVG") return `COALESCE(AVG(${expr}), 0.0)`;
  if (agg === "MIN") return `COALESCE(MIN(${expr}), 0.0)`;
  if (agg === "MAX") return `COALESCE(MAX(${expr}), 0.0)`;
  throw new Error(`Unsupported aggregation '${agg}'.`);
}

function roundNum(val: unknown): number {
  const f = Number(val ?? 0.0);
  return Number.isFinite(f) ? Math.round(f * 100) / 100 : 0.0;
}

export async function executeDatasetPivot(
  dataset: DatasetRecord,
  payload: {
    rows: string[];
    columns: string[];
    values: Array<{ field: string; agg: string; alias?: string | null }>;
    filters: Array<{ field: string; values: string[] }>;
    limit: number;
  }
): Promise<Record<string, any>> {
  const data = loadTabularFromPath(dataset.file_path);
  const allCols = data.columns;
  const validCols = new Set(allCols);
  const numericCols = new Set(allCols.filter((c) => classifyColumn(data, c) === "numeric"));

  for (const r of payload.rows) {
    if (!validCols.has(r)) throw new Error(`Invalid row dimension '${r}'.`);
  }
  for (const c of payload.columns) {
    if (!validCols.has(c)) throw new Error(`Invalid column dimension '${c}'.`);
  }

  let valueSpecs = payload.values.length > 0 ? payload.values : [];
  if (valueSpecs.length === 0) {
    const defaultField = numericCols.size > 0 ? Array.from(numericCols)[0] : allCols[0];
    valueSpecs = [
      {
        field: defaultField,
        agg: numericCols.has(defaultField) ? "SUM" : "COUNT",
        alias: null,
      },
    ];
  }
  for (const v of valueSpecs) {
    if (!validCols.has(v.field)) throw new Error(`Invalid value field '${v.field}'.`);
  }

  const whereClauses: string[] = [];
  const params: any[] = [];
  for (const flt of payload.filters) {
    if (!validCols.has(flt.field)) throw new Error(`Invalid filter field '${flt.field}'.`);
    if (flt.values && flt.values.length > 0) {
      const q = quoteIdent(flt.field);
      const ph = flt.values.map(() => "?").join(", ");
      params.push(...flt.values.map(String));
      whereClauses.push(`COALESCE(NULLIF(TRIM(CAST(${q} AS VARCHAR)), ''), '(Blank)') IN (${ph})`);
    }
  }
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

  const metricLabels = valueSpecs.map((v) => v.alias || `${v.agg}(${v.field})`);

  const conn = await DuckDbSession.create();
  try {
    await conn.registerVarcharOrTypedTable("pivot_ds", allCols, data.rows);

    if (payload.columns.length === 0) {
      const rowSelects = payload.rows.map(
        (r) => `COALESCE(NULLIF(TRIM(CAST(${quoteIdent(r)} AS VARCHAR)), ''), '(Blank)') AS ${quoteIdent(r)}`
      );
      const aggSelects = valueSpecs.map(
        (v, i) => `${aggSql(v.agg, v.field, numericCols)} AS ${quoteIdent(`__m${i}`)}`
      );
      const groupBySql = payload.rows.length > 0
        ? `GROUP BY ${payload.rows.map((_, i) => i + 1).join(", ")}`
        : "";
      const orderBySql = valueSpecs.length > 0 ? "ORDER BY __m0 DESC" : "";

      const sql = `
        SELECT ${[...rowSelects, ...aggSelects].join(", ")}
        FROM pivot_ds
        ${whereSql}
        ${groupBySql}
        ${orderBySql}
        LIMIT ?
      `;
      const resultRows = await conn.queryAll(sql, [...params, payload.limit]);

      const totSql = `SELECT ${aggSelects.join(", ")} FROM pivot_ds ${whereSql}`;
      const totRow = await conn.queryOne(totSql, params);

      const formattedRows = resultRows.map((r) => {
        const obj: Record<string, any> = {};
        for (const dim of payload.rows) obj[dim] = r[dim];
        metricLabels.forEach((lbl, i) => {
          obj[lbl] = roundNum(r[`__m${i}`]);
        });
        return obj;
      });

      const columnTotals: Record<string, number> = {};
      metricLabels.forEach((lbl, i) => {
        columnTotals[lbl] = totRow ? roundNum(totRow[`__m${i}`]) : 0.0;
      });

      return {
        row_dimensions: payload.rows,
        column_dimensions: [],
        column_keys: [],
        metrics: metricLabels,
        rows: formattedRows,
        column_totals: columnTotals,
        grand_total: metricLabels.length > 0 ? columnTotals[metricLabels[0]] ?? 0.0 : 0.0,
        row_count: formattedRows.length,
      };
    }

    // 2D Cross-tab pivot
    const primaryVal = valueSpecs[0];
    const colConcatExpr = payload.columns
      .map((c) => `COALESCE(NULLIF(TRIM(CAST(${quoteIdent(c)} AS VARCHAR)), ''), '(Blank)')`)
      .join(" || ' · ' || ");
    const primaryAgg = aggSql(primaryVal.agg, primaryVal.field, numericCols);

    const topColRows = await conn.queryAll(
      `SELECT ${colConcatExpr} AS col_key, ${primaryAgg} AS sort_val
       FROM pivot_ds ${whereSql}
       GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
      params
    );
    const columnKeys = topColRows.map((r) => String(r.col_key));

    const rowSelects = payload.rows.map(
      (r) => `COALESCE(NULLIF(TRIM(CAST(${quoteIdent(r)} AS VARCHAR)), ''), '(Blank)') AS ${quoteIdent(r)}`
    );
    const longSql = `
      SELECT ${[...rowSelects, `${colConcatExpr} AS __col_key`, `${primaryAgg} AS __val`].join(", ")}
      FROM pivot_ds
      ${whereSql}
      GROUP BY ${Array.from({ length: payload.rows.length + 1 }, (_, i) => i + 1).join(", ")}
    `;
    const longRows = await conn.queryAll(longSql, params);

    const grouped = new Map<string, { dims: Record<string, string>; cells: Record<string, number> }>();
    for (const r of longRows) {
      const ck = String(r.__col_key);
      if (!columnKeys.includes(ck)) continue;
      const rowKey = payload.rows.map((d) => String(r[d] ?? "(Blank)")).join("|||");
      if (!grouped.has(rowKey)) {
        const dims: Record<string, string> = {};
        for (const d of payload.rows) dims[d] = String(r[d] ?? "(Blank)");
        grouped.set(rowKey, { dims, cells: {} });
      }
      grouped.get(rowKey)!.cells[ck] = roundNum(r.__val);
    }

    const pivotRows: Record<string, any>[] = [];
    for (const entry of grouped.values()) {
      const rowObj: Record<string, any> = { ...entry.dims };
      let rowTotal = 0.0;
      for (const ck of columnKeys) {
        const v = entry.cells[ck] ?? 0.0;
        rowObj[ck] = v;
        rowTotal += v;
      }
      rowObj["Row Total"] = Math.round(rowTotal * 100) / 100;
      pivotRows.push(rowObj);
    }
    pivotRows.sort((a, b) => Number(b["Row Total"] || 0) - Number(a["Row Total"] || 0));
    const limitedRows = pivotRows.slice(0, payload.limit);

    const columnTotals: Record<string, number> = {};
    for (const ck of columnKeys) {
      columnTotals[ck] = Math.round(limitedRows.reduce((s, r) => s + Number(r[ck] || 0), 0) * 100) / 100;
    }
    const grandTotal = Math.round(limitedRows.reduce((s, r) => s + Number(r["Row Total"] || 0), 0) * 100) / 100;
    columnTotals["Row Total"] = grandTotal;

    return {
      row_dimensions: payload.rows,
      column_dimensions: payload.columns,
      column_keys: columnKeys,
      metrics: [metricLabels[0]],
      rows: limitedRows,
      column_totals: columnTotals,
      grand_total: grandTotal,
      row_count: limitedRows.length,
    };
  } finally {
    conn.close();
  }
}

export async function getDatasetDistinctValues(
  dataset: DatasetRecord,
  field: string,
  limit = 200
): Promise<Array<{ value: string; count: number }>> {
  const data = loadTabularFromPath(dataset.file_path);
  if (!data.columns.includes(field)) {
    throw new Error(`Invalid field '${field}'.`);
  }
  const conn = await DuckDbSession.create();
  try {
    await conn.registerVarcharOrTypedTable("dist_ds", data.columns, data.rows);
    const q = quoteIdent(field);
    const rows = await conn.queryAll(
      `SELECT COALESCE(NULLIF(TRIM(CAST(${q} AS VARCHAR)), ''), '(Blank)') AS val, COUNT(*) AS cnt
       FROM dist_ds GROUP BY 1 ORDER BY 2 DESC, 1 ASC LIMIT ?`,
      [limit]
    );
    return rows.map((r) => ({ value: String(r.val), count: Number(r.cnt) }));
  } finally {
    conn.close();
  }
}
