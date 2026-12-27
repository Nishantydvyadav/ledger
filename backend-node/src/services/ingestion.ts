import chardet from "chardet";
import { parse as parseCsv } from "csv-parse/sync";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as XLSX from "xlsx";
import { settings } from "../core/config.js";
import { CANONICAL_FIELDS } from "../core/schemas.js";

export const FIELD_ALIASES: Record<string, string[]> = {
  transaction_id: [
    "transaction_id",
    "tx_id",
    "txn_id",
    "trans_id",
    "entry_id",
    "journal_id",
    "voucher_no",
    "document_no",
    "doc_id",
    "id",
    "record_id",
    "line_id",
  ],
  date: [
    "date",
    "tx_date",
    "transaction_date",
    "posting_date",
    "posted_at",
    "post_date",
    "invoice_date",
    "created_at",
    "timestamp",
    "entry_date",
    "doc_date",
    "order_date",
    "received_date",
  ],
  amount: [
    "amount",
    "total_amount",
    "invoice_amount",
    "net_amount",
    "gross_amount",
    "tx_amount",
    "value",
    "total",
    "line_total",
    "debit_amount",
    "payment_amount",
  ],
  vendor_id: [
    "vendor_id",
    "supplier_id",
    "vendor_code",
    "supplier_code",
    "vend_id",
    "payee_id",
    "party_id",
  ],
  vendor_name: [
    "vendor_name",
    "supplier_name",
    "vendor",
    "supplier",
    "payee",
    "merchant",
    "counterparty",
    "party_name",
  ],
  invoice_no: [
    "invoice_no",
    "invoice_number",
    "inv_no",
    "inv_num",
    "invoice_id",
    "bill_no",
    "invoice",
    "reference_no",
  ],
  po_reference: [
    "po_reference",
    "po_ref",
    "po_no",
    "po_number",
    "po_id",
    "purchase_order",
    "purchase_order_no",
    "order_no",
  ],
  grn_reference: [
    "grn_reference",
    "grn_ref",
    "grn_no",
    "grn_number",
    "grn_id",
    "receipt_no",
    "goods_receipt_no",
    "gr_no",
  ],
  unit_price: ["unit_price", "price", "rate", "unit_cost", "item_price", "price_per_unit", "unit_rate"],
  quantity: ["quantity", "qty", "units", "received_qty", "invoiced_qty", "ordered_qty", "count", "item_qty"],
};

export const DATE_PATTERNS: Array<[string, RegExp]> = [
  ["ISO-8601 (YYYY-MM-DDTHH:MM:SS)", /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?/],
  ["ISO Date (YYYY-MM-DD)", /^\d{4}-\d{2}-\d{2}$/],
  ["Slash Date (YYYY/MM/DD)", /^\d{4}\/\d{2}\/\d{2}$/],
  ["US/EU Slash Date (MM/DD/YYYY or DD/MM/YYYY)", /^\d{1,2}\/\d{1,2}\/\d{4}(\s+\d{1,2}:\d{2}(:\d{2})?)?$/],
  ["Dash Date (DD-MM-YYYY)", /^\d{1,2}-\d{1,2}-\d{4}$/],
  ["Named Month (DD-MMM-YYYY)", /^\d{1,2}-[A-Za-z]{3}-\d{4}$/],
];

export interface LoadedTabularData {
  columns: string[];
  rows: Record<string, any>[];
  encoding: string;
}

export function sanitizeFilename(filename: string): string {
  const base = path.basename(filename);
  return base.replace(/[^A-Za-z0-9._-]/g, "_") || "dataset.csv";
}

export function computeSha256(content: Buffer | string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export function saveImmutableFile(
  auditId: string,
  datasetId: string,
  filename: string,
  content: Buffer,
  sha256Hex: string
): string {
  const auditDir = path.join(settings.uploadDir, auditId);
  fs.mkdirSync(auditDir, { recursive: true });
  const safeName = sanitizeFilename(filename);
  const dest = path.join(auditDir, `${datasetId}_${sha256Hex.slice(0, 12)}_${safeName}`);
  if (fs.existsSync(dest)) {
    try {
      const existing = fs.readFileSync(dest);
      if (computeSha256(existing) === sha256Hex) return dest;
    } catch {
      // rewrite if unreadable
    }
  }
  fs.writeFileSync(dest, content);
  try {
    fs.chmodSync(dest, 0o444);
  } catch {
    // ignore OS chmod restriction
  }
  return dest;
}

export function detectEncoding(rawBytes: Buffer): string {
  if (rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) {
    return "utf-8-sig";
  }
  const sample = rawBytes.subarray(0, 65536);
  const detected = (chardet.detect(sample) || "utf-8").toLowerCase();
  if (detected === "ascii" || detected === "utf8" || detected === "utf-8") {
    return "utf-8";
  }
  return detected;
}

export function jsonSafeValue(val: unknown): any {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") return Number.isNaN(val) ? null : val;
  if (typeof val === "string" || typeof val === "boolean") return val;
  if (typeof val === "bigint") return Number(val);
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  return String(val);
}

export function jsonSafeRow(row: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = jsonSafeValue(v);
  }
  return out;
}

export function loadTabularFromBytes(filename: string, content: Buffer): LoadedTabularData {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".csv" || ext === ".txt") {
    const encoding = detectEncoding(content);
    let text = content.toString(encoding === "utf-8-sig" || encoding === "utf-8" ? "utf8" : "latin1");
    if (text.startsWith("\uFEFF")) text = text.slice(1);
    const records = parseCsv(text, {
      columns: true,
      skip_empty_lines: true,
      relax_column_count: true,
      trim: false,
      bom: true,
    }) as Record<string, any>[];
    const columns =
      records.length > 0
        ? Object.keys(records[0])
        : (parseCsv(text.split(/\r?\n/)[0] || "", { relax_column_count: true })[0] as string[]) || [];
    const safeRows = records.map((r) => {
      const obj: Record<string, any> = {};
      for (const c of columns) {
        obj[c] = r[c] === "" ? null : r[c];
      }
      return obj;
    });
    return { columns, rows: safeRows, encoding };
  }

  if (ext === ".xlsx" || ext === ".xls") {
    const wb = XLSX.read(content, { type: "buffer", cellDates: true });
    const firstSheet = wb.SheetNames[0];
    if (!firstSheet) {
      return { columns: [], rows: [], encoding: "binary/xlsx" };
    }
    const ws = wb.Sheets[firstSheet];
    const rawJson = XLSX.utils.sheet_to_json<Record<string, any>>(ws, { defval: null });
    const colSet = new Set<string>();
    for (const r of rawJson) {
      for (const k of Object.keys(r)) colSet.add(k);
    }
    const columns = Array.from(colSet);
    const rows = rawJson.map((r) => {
      const obj: Record<string, any> = {};
      for (const c of columns) {
        const v = r[c];
        if (v instanceof Date && !Number.isNaN(v.getTime())) {
          obj[c] = v.toISOString().replace("T", " ").slice(0, 19);
        } else {
          obj[c] = v;
        }
      }
      return obj;
    });
    return { columns, rows, encoding: "binary/xlsx" };
  }

  if (ext === ".json") {
    const encoding = detectEncoding(content);
    const text = content.toString("utf8");
    let parsed: any = JSON.parse(text);
    if (parsed && !Array.isArray(parsed) && typeof parsed === "object") {
      let unwrapped = false;
      for (const key of ["data", "records", "rows", "items", "transactions"]) {
        if (Array.isArray(parsed[key])) {
          parsed = parsed[key];
          unwrapped = true;
          break;
        }
      }
      if (!unwrapped) parsed = [parsed];
    }
    if (!Array.isArray(parsed)) {
      throw new Error("JSON upload must contain an array of records or a wrapper object with a list.");
    }
    const colSet = new Set<string>();
    for (const item of parsed) {
      if (item && typeof item === "object") {
        for (const k of Object.keys(item)) colSet.add(k);
      }
    }
    const columns = Array.from(colSet);
    const rows = parsed.map((item: any) => {
      const obj: Record<string, any> = {};
      for (const c of columns) obj[c] = item?.[c] ?? null;
      return obj;
    });
    return { columns, rows, encoding };
  }

  throw new Error(`Unsupported file format '${ext}'. Supported formats: CSV, XLSX, JSON.`);
}

export function loadTabularFromPath(filePath: string): LoadedTabularData {
  const buf = fs.readFileSync(filePath);
  return loadTabularFromBytes(path.basename(filePath), buf);
}

function normalizeColName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// SequenceMatcher-compatible longest-contiguous similarity ratio (matching Python difflib)
function sequenceRatio(a: string, b: string): number {
  if (a === b) return 1.0;
  if (!a.length || !b.length) return 0.0;
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }
  return (2.0 * dp[m][n]) / (m + n);
}

function scoreColumnMatch(canonical: string, sourceCol: string, values: any[]): number {
  const norm = normalizeColName(sourceCol);
  const aliases = FIELD_ALIASES[canonical] || [canonical];

  let base: number;
  if (norm === canonical) {
    base = 1.0;
  } else {
    const idx = aliases.indexOf(norm);
    if (idx !== -1) {
      base = Math.max(0.84, 0.98 - idx * 0.015);
    } else {
      const bestSim = Math.max(...aliases.map((al) => sequenceRatio(norm, al)));
      const tokenBonus = aliases.slice(0, 4).some((al) => norm.includes(al)) ? 0.08 : 0.0;
      base = Math.min(0.82, bestSim + tokenBonus);
    }
  }

  const nonNull: string[] = [];
  for (const v of values) {
    if (v !== null && v !== undefined) {
      const s = String(v).trim();
      if (s !== "") {
        nonNull.push(s);
        if (nonNull.length >= 50) break;
      }
    }
  }

  if (nonNull.length > 0) {
    if (canonical === "amount" || canonical === "unit_price" || canonical === "quantity") {
      const hits = nonNull.filter((s) =>
        /^-?[$€£,]?\d+(\.\d+)?$/.test(s.replace(/,/g, ""))
      ).length;
      const ratio = hits / nonNull.length;
      if (ratio > 0.7) base += 0.06;
      else if (ratio < 0.2) base -= 0.25;
    } else if (canonical === "date") {
      const hits = nonNull.filter((s) => DATE_PATTERNS.some(([, pat]) => pat.test(s))).length;
      const ratio = hits / nonNull.length;
      if (ratio > 0.6) base += 0.08;
      else if (ratio < 0.1) base -= 0.25;
    }
  }

  return Math.max(0.0, Math.min(1.0, Math.round(base * 1000) / 1000));
}

export function inferColumnMapping(
  data: LoadedTabularData,
  datasetType = "transactions"
): Record<string, { source_column: string | null; confidence: number }> {
  const candidates: Array<[number, string, string]> = [];
  for (const canonical of CANONICAL_FIELDS) {
    for (const col of data.columns) {
      const colVals = data.rows.slice(0, 100).map((r) => r[col]);
      const score = scoreColumnMatch(canonical, col, colVals);
      if (score >= 0.55) {
        candidates.push([score, canonical, col]);
      }
    }
  }
  candidates.sort((a, b) => b[0] - a[0]);

  const assigned: Record<string, { source_column: string | null; confidence: number }> = {};
  const usedCols = new Set<string>();

  let priorityOrder: string[] = [...CANONICAL_FIELDS];
  if (datasetType === "purchase_orders") {
    priorityOrder = ["po_reference", "vendor_id", "vendor_name", "unit_price", "quantity", "amount", "date"];
  } else if (datasetType === "grns") {
    priorityOrder = ["grn_reference", "po_reference", "vendor_id", "vendor_name", "quantity", "date"];
  }

  for (const field of priorityOrder) {
    const cand = candidates.find((c) => c[1] === field && !usedCols.has(c[2]));
    if (cand) {
      assigned[field] = { source_column: cand[2], confidence: cand[0] };
      usedCols.add(cand[2]);
    }
  }

  for (const canonical of CANONICAL_FIELDS) {
    if (!assigned[canonical]) {
      const cand = candidates.find((c) => c[1] === canonical && !usedCols.has(c[2]));
      if (cand) {
        assigned[canonical] = { source_column: cand[2], confidence: cand[0] };
        usedCols.add(cand[2]);
      } else {
        assigned[canonical] = { source_column: null, confidence: 0.0 };
      }
    }
  }

  return assigned;
}

export function runPreflightDiagnostics(
  data: LoadedTabularData,
  inferredMapping: Record<string, { source_column: string | null; confidence: number }>,
  datasetType = "transactions"
): Record<string, any> {
  const rowCount = data.rows.length;
  const columnCount = data.columns.length;
  const columns = data.columns;

  let pkField = "transaction_id";
  if (datasetType === "purchase_orders") pkField = "po_reference";
  else if (datasetType === "grns") pkField = "grn_reference";

  let pkCol = inferredMapping[pkField]?.source_column ?? null;
  if (!pkCol && columns.length > 0) pkCol = columns[0];

  let nullPrimaryKeys = 0;
  if (pkCol && columns.includes(pkCol)) {
    for (const r of data.rows) {
      const v = r[pkCol];
      if (v === null || v === undefined || String(v).trim() === "") {
        nullPrimaryKeys++;
      }
    }
  }

  // Duplicate full-row count (count extra occurrences matching pandas duplicated())
  const seen = new Set<string>();
  let duplicateRows = 0;
  for (const r of data.rows) {
    const key = JSON.stringify(columns.map((c) => r[c] ?? null));
    if (seen.has(key)) duplicateRows++;
    else seen.add(key);
  }

  const dateFormats = new Set<string>();
  const dateCol = inferredMapping.date?.source_column ?? null;
  if (dateCol && columns.includes(dateCol)) {
    const limit = Math.min(1000, data.rows.length);
    for (let i = 0; i < limit; i++) {
      const raw = data.rows[i][dateCol];
      if (raw === null || raw === undefined) continue;
      const text = String(raw).trim();
      if (!text) continue;
      let matched = false;
      for (const [label, pat] of DATE_PATTERNS) {
        if (pat.test(text)) {
          dateFormats.add(label);
          matched = true;
          break;
        }
      }
      if (!matched) dateFormats.add("Other / Freeform");
    }
  }

  const sampleRows = data.rows.slice(0, 8).map(jsonSafeRow);

  return {
    encoding: data.encoding,
    row_count: rowCount,
    column_count: columnCount,
    columns,
    primary_key_column: pkCol,
    null_primary_keys: nullPrimaryKeys,
    duplicate_rows: duplicateRows,
    date_formats: dateFormats.size > 0 ? Array.from(dateFormats).sort() : ["No date column detected"],
    sample_rows: sampleRows,
  };
}

export function serializeRowsToCsv(columns: string[], rows: Record<string, any>[]): string {
  const esc = (v: any): string => {
    const safe = jsonSafeValue(v);
    if (safe === null || safe === undefined) return "";
    const s = String(safe);
    if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  const lines = [columns.map(esc).join(",")];
  for (const r of rows) {
    lines.push(columns.map((c) => esc(r[c])).join(","));
  }
  return lines.join("\n") + "\n";
}

