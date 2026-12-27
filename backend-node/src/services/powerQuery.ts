import { randomUUID } from "node:crypto";
import { mapDatasetRow, type AuditRecord, type DatasetRecord } from "../core/rbac.js";
import { db } from "../db/client.js";
import { DuckDbSession } from "../db/duckdb.js";
import {
  computeSha256,
  inferColumnMapping,
  jsonSafeRow,
  loadTabularFromBytes,
  loadTabularFromPath,
  runPreflightDiagnostics,
  saveImmutableFile,
  serializeRowsToCsv,
} from "./ingestion.js";
import { classifyColumn, numericExpr, quoteIdent } from "./integrity.js";

const DISALLOWED_SQL_RE =
  /\b(DROP|DELETE|INSERT|UPDATE|ALTER|CREATE|ATTACH|DETACH|COPY|EXPORT|IMPORT|PRAGMA|CALL|LOAD|INSTALL|EXEC|EXECUTE|UNION|READ_CSV|READ_PARQUET|READ_JSON|READ_TEXT|GLOB|SYSTEM|TRUNCATE|VACUUM)\b/i;

function sanitizeSqlString(val: string): string {
  return "'" + val.replace(/'/g, "''") + "'";
}

async function getTableColumns(conn: DuckDbSession, tbl: string): Promise<string[]> {
  const info = await conn.queryAll(`PRAGMA table_info('${tbl}')`);
  return info.map((r) => String(r.name)).filter((n) => n !== "_pq_row_id");
}

function splitTopLevelArgs(argStr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSingle = false;
  let current: string[] = [];
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i];
    if (ch === "'") {
      inSingle = !inSingle;
      current.push(ch);
    } else if (!inSingle) {
      if (ch === "(") {
        depth++;
        current.push(ch);
      } else if (ch === ")") {
        depth = Math.max(0, depth - 1);
        current.push(ch);
      } else if (ch === "," && depth === 0) {
        parts.push(current.join("").trim());
        current = [];
        continue;
      } else {
        current.push(ch);
      }
    } else {
      current.push(ch);
    }
  }
  const tail = current.join("").trim();
  if (tail) parts.push(tail);
  return parts;
}

function translateIfCalls(expr: string): string {
  const out = expr;
  const m = /\bIF\s*\(/i.exec(out);
  if (!m) return out;
  const start = m.index;
  const openIdx = out.indexOf("(", start);
  let depth = 0;
  let inSingle = false;
  let closeIdx = -1;
  for (let i = openIdx; i < out.length; i++) {
    const ch = out[i];
    if (ch === "'") inSingle = !inSingle;
    else if (!inSingle) {
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
  }
  if (closeIdx === -1) return out;
  const inner = out.slice(openIdx + 1, closeIdx);
  const args = splitTopLevelArgs(inner);
  if (args.length !== 3) {
    throw new Error("IF(condition, true_val, false_val) requires exactly 3 arguments.");
  }
  const translatedArgs = args.map(translateIfCalls);
  const replacement = `CASE WHEN (${translatedArgs[0]}) THEN (${translatedArgs[1]}) ELSE (${translatedArgs[2]}) END`;
  return out.slice(0, start) + replacement + translateIfCalls(out.slice(closeIdx + 1));
}

export function compileFormulaExpression(expression: string, columns: string[]): string {
  let expr = expression.trim();
  if (!expr) throw new Error("Formula expression cannot be empty.");
  if (expr.includes(";") || expr.includes("--") || expr.includes("/*") || expr.includes("*/")) {
    throw new Error("Disallowed SQL comment or multi-statement characters in formula.");
  }
  if (DISALLOWED_SQL_RE.test(expr)) {
    throw new Error("Formula contains disallowed SQL keywords.");
  }

  expr = translateIfCalls(expr);
  expr = expr.replace(/\bDATEDIFF\s*\(/gi, "DATE_DIFF(");

  const sortedCols = [...columns].sort((a, b) => b.length - a.length);
  for (const col of sortedCols) {
    const esc = col.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pat = new RegExp(`(?<!["'\\w])${esc}(?!["'\\w])`, "g");
    expr = expr.replace(pat, quoteIdent(col));
  }
  return expr;
}

export async function applyTransformPipeline(
  dataset: DatasetRecord,
  payload: { steps: Array<Record<string, any>>; preview_only: boolean }
): Promise<Record<string, any>> {
  const sourcePath = dataset.source_file_path || dataset.file_path;
  const data = loadTabularFromPath(sourcePath);

  const conn = await DuckDbSession.create();
  let cur = "pq_0";
  let finalCols: string[] = [];
  let rowCount = 0;
  let previewRows: Record<string, any>[] = [];
  let allCols: string[] = [];
  let allRows: Record<string, any>[] = [];

  try {
    const initCols = ["_pq_row_id", ...data.columns];
    const initRows = data.rows.map((r, i) => ({ _pq_row_id: i, ...r }));
    const colTypes: Record<string, "INTEGER" | "VARCHAR"> = { _pq_row_id: "INTEGER" };
    await conn.registerVarcharOrTypedTable(cur, initCols, initRows, colTypes);

    for (let idx = 0; idx < payload.steps.length; idx++) {
      const step = payload.steps[idx];
      const nextTbl = `pq_${idx + 1}`;
      const cols = await getTableColumns(conn, cur);
      const colSet = new Set(cols);
      const stype = String(step.type);

      if (stype === "TRIM" || stype === "UPPERCASE" || stype === "LOWERCASE") {
        const col = step.column;
        if (!col || !colSet.has(col)) throw new Error(`Invalid column '${col}' for ${stype}.`);
        const fn = stype === "TRIM" ? "TRIM" : stype === "UPPERCASE" ? "UPPER" : "LOWER";
        const q = quoteIdent(col);
        const sel = cols.map((c) =>
          c === col ? `${fn}(CAST(${q} AS VARCHAR)) AS ${q}` : quoteIdent(c)
        );
        await conn.run(
          `CREATE OR REPLACE TABLE ${nextTbl} AS SELECT _pq_row_id, ${sel.join(", ")} FROM ${cur}`
        );
      } else if (stype === "REMOVE_DUPLICATES") {
        const subset: string[] =
          Array.isArray(step.columns) && step.columns.length > 0 ? step.columns : cols;
        for (const c of subset) {
          if (!colSet.has(c)) throw new Error(`Invalid column '${c}' for REMOVE_DUPLICATES.`);
        }
        const part = subset
          .map((c) => `COALESCE(CAST(${quoteIdent(c)} AS VARCHAR), '')`)
          .join(", ");
        const sel = cols.map((c) => quoteIdent(c)).join(", ");
        await conn.run(`
          CREATE OR REPLACE TABLE ${nextTbl} AS
          SELECT _pq_row_id, ${sel}
          FROM (
            SELECT _pq_row_id, ${sel},
                   ROW_NUMBER() OVER (PARTITION BY ${part} ORDER BY _pq_row_id) AS _rn
            FROM ${cur}
          )
          WHERE _rn = 1
          ORDER BY _pq_row_id
        `);
      } else if (stype === "FILL_DOWN") {
        const col = step.column;
        if (!col || !colSet.has(col)) throw new Error(`Invalid column '${col}' for FILL_DOWN.`);
        const q = quoteIdent(col);
        const sel = cols.map((c) =>
          c === col
            ? `COALESCE(NULLIF(TRIM(CAST(${q} AS VARCHAR)), ''), LAST_VALUE(NULLIF(TRIM(CAST(${q} AS VARCHAR)), '') IGNORE NULLS) OVER (ORDER BY _pq_row_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)) AS ${q}`
            : quoteIdent(c)
        );
        await conn.run(
          `CREATE OR REPLACE TABLE ${nextTbl} AS SELECT _pq_row_id, ${sel.join(", ")} FROM ${cur} ORDER BY _pq_row_id`
        );
      } else if (stype === "REPLACE_VALUE") {
        const col = step.column;
        if (!col || !colSet.has(col)) throw new Error(`Invalid column '${col}' for REPLACE_VALUE.`);
        const oldVal = String(step.old_value ?? "");
        const newVal = String(step.new_value ?? "");
        const q = quoteIdent(col);
        const expr = step.use_regex
          ? `REGEXP_REPLACE(COALESCE(CAST(${q} AS VARCHAR), ''), ${sanitizeSqlString(oldVal)}, ${sanitizeSqlString(newVal)}, 'i')`
          : `REPLACE(COALESCE(CAST(${q} AS VARCHAR), ''), ${sanitizeSqlString(oldVal)}, ${sanitizeSqlString(newVal)})`;
        const sel = cols.map((c) => (c === col ? `${expr} AS ${q}` : quoteIdent(c)));
        await conn.run(
          `CREATE OR REPLACE TABLE ${nextTbl} AS SELECT _pq_row_id, ${sel.join(", ")} FROM ${cur}`
        );
      } else if (stype === "CHANGE_TYPE") {
        const col = step.column;
        if (!col || !colSet.has(col)) throw new Error(`Invalid column '${col}' for CHANGE_TYPE.`);
        const ttype = step.target_type || "string";
        const q = quoteIdent(col);
        let expr: string;
        if (ttype === "number") expr = numericExpr(col);
        else if (ttype === "integer") expr = `TRY_CAST(ROUND(${numericExpr(col)}, 0) AS BIGINT)`;
        else if (ttype === "date") expr = `TRY_CAST(CAST(${q} AS VARCHAR) AS DATE)`;
        else expr = `CAST(${q} AS VARCHAR)`;
        const sel = cols.map((c) => (c === col ? `${expr} AS ${q}` : quoteIdent(c)));
        await conn.run(
          `CREATE OR REPLACE TABLE ${nextTbl} AS SELECT _pq_row_id, ${sel.join(", ")} FROM ${cur}`
        );
      } else if (stype === "DROP_COLUMN") {
        const toDrop = new Set<string>(
          Array.isArray(step.columns) && step.columns.length > 0
            ? step.columns
            : step.column
            ? [step.column]
            : []
        );
        const kept = cols.filter((c) => !toDrop.has(c));
        if (kept.length === 0) throw new Error("Cannot drop all columns from dataset.");
        await conn.run(
          `CREATE OR REPLACE TABLE ${nextTbl} AS SELECT _pq_row_id, ${kept.map(quoteIdent).join(", ")} FROM ${cur}`
        );
      } else if (stype === "RENAME_COLUMN") {
        const col = step.column;
        const newName = String(step.new_name ?? "").trim();
        if (!col || !colSet.has(col)) throw new Error(`Invalid column '${col}' for RENAME_COLUMN.`);
        if (!newName || (colSet.has(newName) && newName !== col)) {
          throw new Error(`Invalid or duplicate new column name '${newName}'.`);
        }
        const sel = cols.map((c) =>
          c === col ? `${quoteIdent(c)} AS ${quoteIdent(newName)}` : quoteIdent(c)
        );
        await conn.run(
          `CREATE OR REPLACE TABLE ${nextTbl} AS SELECT _pq_row_id, ${sel.join(", ")} FROM ${cur}`
        );
      } else if (stype === "SPLIT_COLUMN") {
        const col = step.column;
        if (!col || !colSet.has(col)) throw new Error(`Invalid column '${col}' for SPLIT_COLUMN.`);
        const delim = String(step.delimiter ?? "-");
        if (!delim) throw new Error("SPLIT_COLUMN delimiter cannot be empty.");
        const maxParts = Math.max(2, Math.min(12, Number(step.max_parts || 4)));
        const prefix = String(step.part_prefix ?? `${col}_part`).trim() || `${col}_part`;
        const splitFn = step.use_regex ? "REGEXP_SPLIT_TO_ARRAY" : "STR_SPLIT";
        const q = quoteIdent(col);
        const existingSel = cols.map((c) => quoteIdent(c));
        const partSels: string[] = [];
        for (let p = 1; p <= maxParts; p++) {
          let pname = `${prefix}_${p}`;
          if (colSet.has(pname)) pname = `${pname}_split`;
          partSels.push(`NULLIF(TRIM(_parts[${p}]), '') AS ${quoteIdent(pname)}`);
        }
        await conn.run(`
          CREATE OR REPLACE TABLE ${nextTbl} AS
          SELECT _pq_row_id, ${[...existingSel, ...partSels].join(", ")}
          FROM (
            SELECT *, ${splitFn}(COALESCE(CAST(${q} AS VARCHAR), ''), ${sanitizeSqlString(delim)}) AS _parts
            FROM ${cur}
          )
          ORDER BY _pq_row_id
        `);
      } else {
        throw new Error(`Unsupported transform step '${stype}'.`);
      }
      cur = nextTbl;
    }

    finalCols = await getTableColumns(conn, cur);
    const cntRow = await conn.queryOne(`SELECT COUNT(*) AS cnt FROM ${cur}`);
    rowCount = Number(cntRow?.cnt ?? 0);
    const selList = finalCols.map(quoteIdent).join(", ");
    const prevRows = await conn.queryAll(
      `SELECT ${selList} FROM ${cur} ORDER BY _pq_row_id LIMIT 100`
    );
    previewRows = prevRows.map(jsonSafeRow);

    if (payload.preview_only) {
      return {
        preview_only: true,
        columns: finalCols,
        rows: previewRows,
        row_count: rowCount,
        transform_pipeline: payload.steps,
      };
    }

    const fullRows = await conn.queryAll(`SELECT ${selList} FROM ${cur} ORDER BY _pq_row_id`);
    allCols = finalCols;
    allRows = fullRows;
  } finally {
    conn.close();
  }

  const csvBytes = Buffer.from(serializeRowsToCsv(allCols, allRows), "utf-8");
  const sha256Hex = computeSha256(csvBytes);
  const tsTag = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const destPath = saveImmutableFile(
    dataset.audit_id,
    dataset.id,
    `pq_${tsTag}_${dataset.filename}.csv`,
    csvBytes,
    sha256Hex
  );

  const newData = loadTabularFromBytes(dataset.filename, csvBytes);
  const inferred = inferColumnMapping(newData, dataset.dataset_type);
  const diagnostics = runPreflightDiagnostics(newData, inferred, dataset.dataset_type);

  const finalColSet = new Set(finalCols);
  const confirmedMap: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(dataset.confirmed_mapping_json || {})) {
    confirmedMap[k] = v && finalColSet.has(v) ? v : inferred[k]?.source_column ?? null;
  }

  const nowIso = new Date().toISOString();
  await db.execute(
    `UPDATE datasets
     SET file_path = ?, sha256_hash = ?, file_size_bytes = ?, row_count = ?,
         diagnostics_json = ?, inferred_mapping_json = ?, confirmed_mapping_json = ?,
         transform_pipeline = ?
     WHERE id = ?`,
    [
      destPath,
      sha256Hex,
      csvBytes.length,
      newData.rows.length,
      diagnostics,
      inferred,
      confirmedMap,
      payload.steps,
      dataset.id,
    ]
  );

  await db.execute("DELETE FROM transaction_findings WHERE audit_id = ?", [dataset.audit_id]);
  await db.execute(
    "UPDATE audits SET summary_json = NULL, status = 'uploaded', updated_at = ? WHERE id = ?",
    [nowIso, dataset.audit_id]
  );
  await db.execute(
    `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
     VALUES (?, 'DATASET_TRANSFORMED', 'Lead Auditor', ?, ?)`,
    [
      dataset.audit_id,
      {
        dataset_id: dataset.id,
        filename: dataset.filename,
        step_count: payload.steps.length,
        steps: payload.steps,
        sha256_hash: sha256Hex,
        row_count: newData.rows.length,
      },
      nowIso,
    ]
  );

  const updatedRow = await db.queryOne("SELECT * FROM datasets WHERE id = ?", [dataset.id]);
  return {
    preview_only: false,
    columns: finalCols,
    rows: previewRows,
    row_count: newData.rows.length,
    transform_pipeline: payload.steps,
    dataset: mapDatasetRow(updatedRow!),
  };
}

export async function applyCalculatedFormula(
  dataset: DatasetRecord,
  payload: { column_name: string; expression: string; preview_only: boolean }
): Promise<Record<string, any>> {
  const newCol = payload.column_name.trim();
  if (!/^[a-zA-Z0-9_]+$/.test(newCol)) {
    throw new Error("Calculated column name must be alphanumeric/underscore only.");
  }

  const data = loadTabularFromPath(dataset.file_path);
  const compiledSql = compileFormulaExpression(payload.expression, data.columns);

  const conn = await DuckDbSession.create();
  let finalCols: string[] = [];
  let rowCount = 0;
  let previewRows: Record<string, any>[] = [];
  let fullRows: Record<string, any>[] = [];

  try {
    const initCols = ["_pq_row_id", ...data.columns];
    const initRows = data.rows.map((r, i) => ({ _pq_row_id: i, ...r }));
    const colTypes: Record<string, "DOUBLE" | "INTEGER" | "VARCHAR"> = { _pq_row_id: "INTEGER" };
    for (const c of data.columns) {
      if (classifyColumn(data, c) === "numeric") {
        colTypes[c] = "DOUBLE";
      }
    }
    await conn.registerVarcharOrTypedTable("fm_ds", initCols, initRows, colTypes);

    const existingCols = data.columns.filter((c) => c !== newCol);
    const selectParts = [...existingCols.map(quoteIdent), `(${compiledSql}) AS ${quoteIdent(newCol)}`];
    await conn.run(
      `CREATE OR REPLACE TABLE fm_out AS SELECT _pq_row_id, ${selectParts.join(", ")} FROM fm_ds ORDER BY _pq_row_id`
    );

    finalCols = [...existingCols, newCol];
    const cntRow = await conn.queryOne("SELECT COUNT(*) AS cnt FROM fm_out");
    rowCount = Number(cntRow?.cnt ?? 0);
    const selList = finalCols.map(quoteIdent).join(", ");
    const prev = await conn.queryAll(`SELECT ${selList} FROM fm_out ORDER BY _pq_row_id LIMIT 100`);
    previewRows = prev.map(jsonSafeRow);

    if (payload.preview_only) {
      return {
        preview_only: true,
        column_name: newCol,
        compiled_sql: compiledSql,
        columns: finalCols,
        rows: previewRows,
        row_count: rowCount,
      };
    }

    fullRows = await conn.queryAll(`SELECT ${selList} FROM fm_out ORDER BY _pq_row_id`);
  } finally {
    conn.close();
  }

  const csvBytes = Buffer.from(serializeRowsToCsv(finalCols, fullRows), "utf-8");
  const sha256Hex = computeSha256(csvBytes);
  const tsTag = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const destPath = saveImmutableFile(
    dataset.audit_id,
    dataset.id,
    `fm_${tsTag}_${dataset.filename}.csv`,
    csvBytes,
    sha256Hex
  );

  const newData = loadTabularFromBytes(dataset.filename, csvBytes);
  const inferred = inferColumnMapping(newData, dataset.dataset_type);
  const diagnostics = runPreflightDiagnostics(newData, inferred, dataset.dataset_type);

  const pipeline = [...(dataset.transform_pipeline || []), { type: "CALCULATED_COLUMN", column_name: newCol, expression: payload.expression }];
  const nowIso = new Date().toISOString();

  await db.execute(
    `UPDATE datasets
     SET file_path = ?, sha256_hash = ?, file_size_bytes = ?, row_count = ?,
         diagnostics_json = ?, inferred_mapping_json = ?, transform_pipeline = ?
     WHERE id = ?`,
    [destPath, sha256Hex, csvBytes.length, newData.rows.length, diagnostics, inferred, pipeline, dataset.id]
  );
  await db.execute(
    `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
     VALUES (?, 'CALCULATED_COLUMN_ADDED', 'Lead Auditor', ?, ?)`,
    [
      dataset.audit_id,
      {
        dataset_id: dataset.id,
        column_name: newCol,
        expression: payload.expression,
        sha256_hash: sha256Hex,
      },
      nowIso,
    ]
  );

  const updatedRow = await db.queryOne("SELECT * FROM datasets WHERE id = ?", [dataset.id]);
  return {
    preview_only: false,
    column_name: newCol,
    compiled_sql: compiledSql,
    columns: finalCols,
    rows: previewRows,
    row_count: newData.rows.length,
    dataset: mapDatasetRow(updatedRow!),
  };
}

export async function executeCrossSheetJoin(
  audit: AuditRecord,
  leftDs: DatasetRecord,
  rightDs: DatasetRecord,
  payload: {
    join_type: "LEFT" | "INNER" | "RIGHT" | "FULL OUTER";
    join_keys: Array<{ left: string; right: string }>;
    fuzzy_normalize: boolean;
    left_columns: string[];
    right_columns: string[];
    output_name: string;
    preview_only: boolean;
  }
): Promise<Record<string, any>> {
  const leftData = loadTabularFromPath(leftDs.file_path);
  const rightData = loadTabularFromPath(rightDs.file_path);
  const leftValid = new Set(leftData.columns);
  const rightValid = new Set(rightData.columns);

  for (const kp of payload.join_keys) {
    if (!leftValid.has(kp.left)) throw new Error(`Invalid left join key '${kp.left}'.`);
    if (!rightValid.has(kp.right)) throw new Error(`Invalid right join key '${kp.right}'.`);
  }

  const leftCols = payload.left_columns.length > 0
    ? payload.left_columns.filter((c) => leftValid.has(c))
    : leftData.columns;
  const rightCols = payload.right_columns.length > 0
    ? payload.right_columns.filter((c) => rightValid.has(c))
    : rightData.columns;

  if (leftCols.length === 0 && rightCols.length === 0) {
    throw new Error("Select at least one output column for the joined table.");
  }

  const normKeyExpr = (alias: string, col: string) => {
    const ref = `${alias}.${quoteIdent(col)}`;
    if (payload.fuzzy_normalize) {
      return `LTRIM(REGEXP_REPLACE(LOWER(TRIM(COALESCE(CAST(${ref} AS VARCHAR), ''))), '[^a-z0-9]', '', 'g'), '0')`;
    }
    return `TRIM(COALESCE(CAST(${ref} AS VARCHAR), ''))`;
  };

  const joinConds = payload.join_keys.map(
    (kp) =>
      `(${normKeyExpr("l", kp.left)} = ${normKeyExpr("r", kp.right)} AND ${normKeyExpr("l", kp.left)} != '')`
  );
  const onSql = joinConds.join(" AND ");

  const selectItems: string[] = [];
  const outCols: string[] = [];
  const usedOut = new Set<string>();
  for (const c of leftCols) {
    usedOut.add(c);
    outCols.push(c);
    selectItems.push(`l.${quoteIdent(c)} AS ${quoteIdent(c)}`);
  }
  for (const c of rightCols) {
    const outName = usedOut.has(c) ? `right_${c}` : c;
    usedOut.add(outName);
    outCols.push(outName);
    selectItems.push(`r.${quoteIdent(c)} AS ${quoteIdent(outName)}`);
  }

  const joinKeyword = `${payload.join_type} JOIN`;
  const leftFirst = quoteIdent(leftData.columns[0]);
  const rightFirst = quoteIdent(rightData.columns[0]);

  const conn = await DuckDbSession.create();
  let diagRow: Record<string, any> | null = null;
  let previewRows: Record<string, any>[] = [];
  let fullRows: Record<string, any>[] = [];

  try {
    await conn.registerVarcharOrTypedTable("j_left", leftData.columns, leftData.rows);
    await conn.registerVarcharOrTypedTable("j_right", rightData.columns, rightData.rows);

    await conn.run(`
      CREATE OR REPLACE TABLE j_out AS
      SELECT ${selectItems.join(", ")}
      FROM j_left l
      ${joinKeyword} j_right r ON ${onSql}
    `);

    diagRow = await conn.queryOne(`
      SELECT
        COUNT(*) AS total_joined,
        COUNT(*) FILTER (WHERE l.${leftFirst} IS NOT NULL AND r.${rightFirst} IS NOT NULL) AS matched_both,
        COUNT(*) FILTER (WHERE l.${leftFirst} IS NOT NULL AND r.${rightFirst} IS NULL) AS left_only,
        COUNT(*) FILTER (WHERE l.${leftFirst} IS NULL AND r.${rightFirst} IS NOT NULL) AS right_only
      FROM j_left l
      ${joinKeyword} j_right r ON ${onSql}
    `);

    const prev = await conn.queryAll("SELECT * FROM j_out LIMIT 100");
    previewRows = prev.map(jsonSafeRow);

    if (payload.preview_only) {
      return {
        preview_only: true,
        columns: outCols,
        rows: previewRows,
        diagnostics: {
          left_rows: leftDs.row_count,
          right_rows: rightDs.row_count,
          total_joined: Number(diagRow?.total_joined ?? 0),
          matched_rows: Number(diagRow?.matched_both ?? 0),
          unmatched_left: Number(diagRow?.left_only ?? 0),
          unmatched_right: Number(diagRow?.right_only ?? 0),
        },
      };
    }

    fullRows = await conn.queryAll("SELECT * FROM j_out");
  } finally {
    conn.close();
  }

  const csvBytes = Buffer.from(serializeRowsToCsv(outCols, fullRows), "utf-8");
  const sha256Hex = computeSha256(csvBytes);
  const safeBase = payload.output_name
    .trim()
    .split("")
    .map((ch) => (/[a-zA-Z0-9_-]/.test(ch) ? ch : "_"))
    .join("")
    .slice(0, 48) || "joined";
  const filename = `${safeBase}.csv`;
  const childId = randomUUID();
  const destPath = saveImmutableFile(audit.id, childId, filename, csvBytes, sha256Hex);

  const joinedData = loadTabularFromBytes(filename, csvBytes);
  const inferred = inferColumnMapping(joinedData, leftDs.dataset_type);
  const diagnostics = runPreflightDiagnostics(joinedData, inferred, leftDs.dataset_type);
  const confirmedMap = Object.fromEntries(
    Object.entries(inferred).map(([k, v]) => [k, v.source_column])
  );

  const nowIso = new Date().toISOString();
  await db.execute(
    `INSERT INTO datasets (
      id, audit_id, dataset_type, filename, file_path, sha256_hash, file_size_bytes, row_count,
      diagnostics_json, inferred_mapping_json, confirmed_mapping_json, mapping_confirmed,
      parent_dataset_id, extraction_criteria_json, source_file_path, transform_pipeline, uploaded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      childId,
      audit.id,
      leftDs.dataset_type,
      filename,
      destPath,
      sha256Hex,
      csvBytes.length,
      joinedData.rows.length,
      diagnostics,
      inferred,
      confirmedMap,
      true,
      leftDs.id,
      {
        join: {
          left_dataset_id: leftDs.id,
          right_dataset_id: rightDs.id,
          join_type: payload.join_type,
          join_keys: payload.join_keys,
          fuzzy_normalize: payload.fuzzy_normalize,
        },
      },
      destPath,
      [],
      nowIso,
    ]
  );

  await db.execute(
    `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
     VALUES (?, 'DATASETS_JOINED', 'Lead Auditor', ?, ?)`,
    [
      audit.id,
      {
        left_dataset_id: leftDs.id,
        right_dataset_id: rightDs.id,
        derived_dataset_id: childId,
        join_type: payload.join_type,
        row_count: joinedData.rows.length,
        sha256_hash: sha256Hex,
      },
      nowIso,
    ]
  );

  const childRow = await db.queryOne("SELECT * FROM datasets WHERE id = ?", [childId]);
  return {
    preview_only: false,
    columns: outCols,
    rows: previewRows,
    diagnostics: {
      left_rows: leftDs.row_count,
      right_rows: rightDs.row_count,
      total_joined: Number(diagRow?.total_joined ?? 0),
      matched_rows: Number(diagRow?.matched_both ?? 0),
      unmatched_left: Number(diagRow?.left_only ?? 0),
      unmatched_right: Number(diagRow?.right_only ?? 0),
    },
    dataset: mapDatasetRow(childRow!),
  };
}
