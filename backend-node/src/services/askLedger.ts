import { OpenAI } from "openai";
import { settings } from "../core/config.js";
import type { DatasetRecord } from "../core/rbac.js";
import { DuckDbSession } from "../db/duckdb.js";
import { jsonSafeRow, loadTabularFromPath } from "./ingestion.js";
import { buildNormalizedRows } from "./normalizer.js";

const FORBIDDEN_SQL_KEYWORDS =
  /\b(DROP|DELETE|UPDATE|INSERT|ALTER|ATTACH|DETACH|COPY|CREATE|REPLACE|TRUNCATE|GRANT|REVOKE|PRAGMA|CALL|EXPORT|IMPORT|INSTALL|LOAD|VACUUM|EXECUTE|SET|USE|MERGE|READ_CSV|READ_CSV_AUTO|READ_PARQUET|READ_JSON|READ_JSON_AUTO|GLOB|HTTPFS|SQLITE_SCAN|POSTGRES_SCAN|SYSTEM)\b/i;

const TRAILING_LIMIT_RE = /\bLIMIT\s+(\d+)\s*$/i;

function stripSingleQuotedLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "''");
}

export function validateSafeSelectSql(rawSql: string, maxLimit = 500): string {
  let sql = rawSql.trim();
  if (sql.startsWith("```")) {
    sql = sql.replace(/^```(?:sql)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  if (!sql) throw new Error("Generated SQL query is empty.");
  if (sql.includes("--") || sql.includes("/*") || sql.includes("*/")) {
    throw new Error("SQL comments are not allowed in Ask Your Ledger queries.");
  }
  if (sql.endsWith(";")) sql = sql.slice(0, -1).trim();
  if (sql.includes(";")) {
    throw new Error("Multiple SQL statements or embedded semicolons are forbidden.");
  }
  if (!/^(SELECT|WITH)\b/i.test(sql)) {
    throw new Error("Only read-only SELECT or WITH ... SELECT statements are permitted.");
  }
  if (/^WITH\b/i.test(sql) && !/\bSELECT\b/i.test(sql)) {
    throw new Error("WITH CTE query must contain a SELECT statement.");
  }

  const unquoted = stripSingleQuotedLiterals(sql);
  const bad = FORBIDDEN_SQL_KEYWORDS.exec(unquoted);
  if (bad) {
    throw new Error(`Forbidden SQL keyword detected: '${bad[1].toUpperCase()}'.`);
  }

  const mLim = TRAILING_LIMIT_RE.exec(sql);
  if (mLim) {
    const n = Number(mLim[1]);
    if (n > maxLimit || n <= 0) {
      sql = sql.replace(TRAILING_LIMIT_RE, `LIMIT ${maxLimit}`);
    }
  } else {
    sql = `${sql} LIMIT ${maxLimit}`;
  }
  return sql;
}

function sanitizeColName(name: string): string {
  const cleaned = String(name).trim().replace(/[^a-zA-Z0-9_]/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
  return cleaned || "col";
}

function parseHumanNumber(numStr: string, suffix?: string): number {
  let val = Number(numStr.replace(/,/g, ""));
  if (suffix) {
    const s = suffix.toLowerCase();
    if (s === "k") val *= 1_000;
    else if (s === "lakh" || s === "lakhs") val *= 100_000;
    else if (s === "cr" || s === "crore" || s === "crores") val *= 10_000_000;
    else if (s === "m" || s === "million") val *= 1_000_000;
  }
  return val;
}

function deterministicNlToSql(question: string, schema: Array<Record<string, string>>): string {
  const q = question.trim();
  const qLow = q.toLowerCase();
  const colNames = new Set(schema.map((c) => c.column));
  const whereClauses: string[] = [];

  if (["weekend", "saturday", "sunday"].some((w) => qLow.includes(w))) {
    whereClauses.push("DAYOFWEEK(tx_timestamp) IN (0, 6)");
  }
  if (["off-hours", "off hours", "after hours", "night"].some((w) => qLow.includes(w))) {
    whereClauses.push("(EXTRACT('hour' FROM tx_timestamp) >= 21 OR EXTRACT('hour' FROM tx_timestamp) < 7)");
  }

  const numPat = /(?:₹|\$|€|rs\.?|inr|usd)?\s*([\d,]+(?:\.\d+)?)\s*(k|lakh|lakhs|cr|crore|crores|m|million)?\b/;
  const betweenRe = new RegExp(`\\bbetween\\s+${numPat.source}\\s+and\\s+${numPat.source}`, "i");
  const bm = betweenRe.exec(qLow);
  if (bm) {
    const lowV = parseHumanNumber(bm[1], bm[2]);
    const highV = parseHumanNumber(bm[3], bm[4]);
    whereClauses.push(`amount BETWEEN ${Math.min(lowV, highV)} AND ${Math.max(lowV, highV)}`);
  } else {
    const gtRe = new RegExp(`(?:over|above|greater than|more than|exceeding|at least|>=|>)\\s+${numPat.source}`, "i");
    const gm = gtRe.exec(qLow);
    if (gm) {
      const v = parseHumanNumber(gm[1], gm[2]);
      const op = gm[0].includes("at least") || gm[0].includes(">=") ? ">=" : ">";
      whereClauses.push(`amount ${op} ${v}`);
    }
    const ltRe = new RegExp(`(?:under|below|less than|at most|<=|<)\\s+${numPat.source}`, "i");
    const lm = ltRe.exec(qLow);
    if (lm) {
      const v = parseHumanNumber(lm[1], lm[2]);
      const op = lm[0].includes("at most") || lm[0].includes("<=") ? "<=" : "<";
      whereClauses.push(`amount ${op} ${v}`);
    }
  }

  if (qLow.includes("negative")) whereClauses.push("amount < 0");
  if (/\bzero\b/.test(qLow)) whereClauses.push("amount = 0");
  if (qLow.includes("round") && ["amount", "number", "invoice", "transaction"].some((w) => qLow.includes(w))) {
    whereClauses.push("ABS(amount) >= 1000 AND CAST(ROUND(ABS(amount), 0) AS BIGINT) % 1000 = 0");
  }
  if (/\b(?:without|missing|no|blank)\s+po\b/.test(qLow)) {
    whereClauses.push("COALESCE(TRIM(po_reference), '') = ''");
  }
  if (/\b(?:without|missing|no|blank)\s+grn\b/.test(qLow)) {
    whereClauses.push("COALESCE(TRIM(grn_reference), '') = ''");
  }

  const yrM = /\b(202[0-9])\b/.exec(qLow);
  if (yrM) whereClauses.push(`EXTRACT('year' FROM tx_timestamp) = ${yrM[1]}`);

  let vendorTerm: string | null = null;
  const quotedV = /(?:vendor|supplier|from|for)\s+['"]([^'"]+)['"]/i.exec(q);
  if (quotedV) {
    vendorTerm = quotedV[1].trim();
  } else {
    const plainV =
      /\b(?:from|vendor|supplier)\s+([A-Za-z0-9][A-Za-z0-9 &.,'-]{1,45}?)(?=\s+(?:over|under|above|below|with|without|in|on|during|exceeding|greater|less|between|posted|invoices?|transactions?)\b|$)/i.exec(
        q
      );
    if (plainV) {
      const cand = plainV[1].replace(/^[ .,?!]+|[ .,?!]+$/g, "");
      if (!["the", "all", "any", "this", "dataset", "ledger", "weekend", "saturday", "sunday"].includes(cand.toLowerCase())) {
        vendorTerm = cand;
      }
    }
  }
  if (vendorTerm) {
    const esc = vendorTerm.toLowerCase().replace(/'/g, "''");
    whereClauses.push(`(LOWER(vendor_name) LIKE '%${esc}%' OR LOWER(vendor_id) LIKE '%${esc}%')`);
  }

  const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "";

  if (qLow.includes("duplicate") && qLow.includes("invoice")) {
    return (
      "SELECT vendor_name, invoice_no, amount, COUNT(*) AS duplicate_count, SUM(amount) AS total_exposure " +
      `FROM ledger_data${whereSql} GROUP BY vendor_name, invoice_no, amount HAVING COUNT(*) > 1 ` +
      "ORDER BY duplicate_count DESC, amount DESC LIMIT 200"
    );
  }
  if (["by vendor", "per vendor", "vendor summary", "top vendor", "each vendor"].some((p) => qLow.includes(p))) {
    return (
      "SELECT vendor_name, COUNT(*) AS transaction_count, ROUND(SUM(amount), 2) AS total_amount, " +
      `ROUND(AVG(amount), 2) AS avg_amount, ROUND(MAX(amount), 2) AS max_amount FROM ledger_data${whereSql} ` +
      "GROUP BY vendor_name ORDER BY total_amount DESC LIMIT 100"
    );
  }
  if (/^(?:how many|count)\b/.test(qLow) && !qLow.includes("show") && !qLow.includes("list")) {
    return `SELECT COUNT(*) AS matching_count, ROUND(COALESCE(SUM(amount), 0), 2) AS total_amount FROM ledger_data${whereSql} LIMIT 1`;
  }

  const topM = /\btop\s+(\d+)\b/.exec(qLow);
  const limit = topM ? Math.min(Number(topM[1]), 500) : 200;

  const selectCols = [
    "transaction_id",
    "tx_date",
    "vendor_name",
    "invoice_no",
    "po_reference",
    "grn_reference",
    "amount",
    "quantity",
    "unit_price",
  ].filter((c) => colNames.has(c));
  const colsSql = selectCols.length > 0 ? selectCols.join(", ") : "*";
  const orderDir = ["smallest", "lowest", "oldest"].some((w) => qLow.includes(w)) ? "ASC" : "DESC";
  const orderCol = ["recent", "latest", "oldest", "chronological"].some((w) => qLow.includes(w))
    ? "tx_timestamp"
    : "amount";
  return `SELECT ${colsSql} FROM ledger_data${whereSql} ORDER BY ${orderCol} ${orderDir} LIMIT ${limit}`;
}

export async function askYourLedger(
  dataset: DatasetRecord,
  question: string
): Promise<Record<string, any>> {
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

  // Extra non-canonical columns sanitized
  const extraCols: Array<{ safe: string; rawCol: string }> = [];
  const baseCols = [
    "row_index",
    "transaction_id",
    "tx_date",
    "tx_timestamp",
    "has_time",
    "amount",
    "vendor_id",
    "vendor_name",
    "norm_vendor",
    "invoice_no",
    "norm_invoice_no",
    "po_reference",
    "norm_po_ref",
    "grn_reference",
    "norm_grn_ref",
    "unit_price",
    "quantity",
  ];
  const existingCols = new Set(baseCols.map((c) => c.toLowerCase()));
  for (const rawCol of loaded.columns) {
    const safe = sanitizeColName(rawCol);
    if (!existingCols.has(safe) && safe !== "tx_date" && safe !== "tx_timestamp") {
      extraCols.push({ safe, rawCol });
      existingCols.add(safe);
    }
  }

  const allCols = [...baseCols, ...extraCols.map((e) => e.safe)];
  const colTypes: Record<string, "DOUBLE" | "INTEGER" | "BOOLEAN" | "TIMESTAMP" | "VARCHAR"> = {
    row_index: "INTEGER",
    transaction_id: "VARCHAR",
    tx_date: "VARCHAR",
    tx_timestamp: "TIMESTAMP",
    has_time: "BOOLEAN",
    amount: "DOUBLE",
    vendor_id: "VARCHAR",
    vendor_name: "VARCHAR",
    norm_vendor: "VARCHAR",
    invoice_no: "VARCHAR",
    norm_invoice_no: "VARCHAR",
    po_reference: "VARCHAR",
    norm_po_ref: "VARCHAR",
    grn_reference: "VARCHAR",
    norm_grn_ref: "VARCHAR",
    unit_price: "DOUBLE",
    quantity: "DOUBLE",
  };
  const ledgerRows = normRows.map((nr, i) => {
    const raw = loaded.rows[i] || {};
    const out: Record<string, any> = {
      row_index: nr.row_index,
      transaction_id: nr.transaction_id,
      tx_date: nr.tx_date_str,
      tx_timestamp: nr.tx_timestamp,
      has_time: nr.has_time,
      amount: nr.amount,
      vendor_id: nr.vendor_id,
      vendor_name: nr.vendor_name,
      norm_vendor: nr.norm_vendor,
      invoice_no: nr.invoice_no,
      norm_invoice_no: nr.norm_invoice_no,
      po_reference: nr.po_reference,
      norm_po_ref: nr.norm_po_ref,
      grn_reference: nr.grn_reference,
      norm_grn_ref: nr.norm_grn_ref,
      unit_price: nr.unit_price,
      quantity: nr.quantity,
    };
    for (const ex of extraCols) {
      const v = raw[ex.rawCol];
      out[ex.safe] = v === null || v === undefined ? null : String(v);
    }
    return out;
  });

  const conn = await DuckDbSession.create();
  try {
    await conn.registerVarcharOrTypedTable("ledger_data", allCols, ledgerRows, colTypes);
    const descRows = await conn.queryAll("DESCRIBE ledger_data");
    const schema = descRows.map((r) => {
      const colName = String(r.column_name);
      const colType = String(r.column_type);
      const low = colType.toUpperCase();
      let fmt = "text string (use LOWER(col) LIKE '%term%' for case-insensitive matching)";
      if (low.includes("TIMESTAMP") || low.includes("DATE")) {
        fmt = "ISO timestamp/date (supports DAYOFWEEK(), EXTRACT('hour'|'year'), DATE_TRUNC)";
      } else if (["DOUBLE", "FLOAT", "BIGINT", "INTEGER"].some((k) => low.includes(k))) {
        fmt = "numeric value (e.g., 12500.50)";
      }
      return { column: colName, type: colType, format_hint: fmt };
    });

    let usedLlm = false;
    let modelName = "deterministic-nl-parser";
    let candidateSql = "";

    if (settings.openaiApiKey || settings.openaiBaseUrl) {
      try {
        const client = new OpenAI({
          apiKey: settings.openaiApiKey || "ollama",
          baseURL: settings.openaiBaseUrl || undefined,
          timeout: 20_000,
        });
        const systemMsg =
          "You are an expert DuckDB SQL generator for financial audit datasets.\n" +
          "Translate the user's question into a SINGLE read-only DuckDB SELECT (or WITH ... SELECT) query.\n" +
          "Rules:\n" +
          "1. Query ONLY the table named `ledger_data`.\n" +
          "2. Use ONLY columns listed in the schema below. Never invent columns or read external files.\n" +
          "3. Always include LIMIT <= 500.\n" +
          "4. For case-insensitive text matching, use LOWER(col) LIKE '%term%'.\n" +
          "5. Return ONLY raw SQL with no explanation or markdown.";
        const resp = await client.chat.completions.create({
          model: settings.openaiModel,
          temperature: 0.0,
          messages: [
            { role: "system", content: systemMsg },
            { role: "user", content: JSON.stringify({ table_name: "ledger_data", schema, question }, null, 2) },
          ],
        });
        const llmSql = (resp.choices[0]?.message?.content || "").trim();
        if (llmSql) {
          candidateSql = validateSafeSelectSql(llmSql, 500);
          usedLlm = true;
          modelName = settings.openaiModel;
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes("Forbidden") || (err as Error).message.includes("Only read-only")) {
          throw err;
        }
        candidateSql = "";
      }
    }

    if (!candidateSql) {
      candidateSql = validateSafeSelectSql(deterministicNlToSql(question, schema), 500);
    }

    let queryRes: { columns: string[]; rows: Record<string, any>[] };
    try {
      queryRes = await conn.queryColumnsAndRows(candidateSql);
    } catch (err: any) {
      throw new Error(`DuckDB SQL execution failed: ${err?.message || err}`);
    }

    const safeRows = queryRes.rows.map(jsonSafeRow);
    return {
      question,
      sql: candidateSql,
      columns: queryRes.columns,
      rows: safeRows,
      row_count: safeRows.length,
      used_llm: usedLlm,
      model: modelName,
    };
  } finally {
    conn.close();
  }
}
