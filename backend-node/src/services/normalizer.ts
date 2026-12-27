export interface NormalizedRow {
  row_index: number;
  transaction_id: string;
  tx_date_str: string;
  tx_timestamp: Date | null;
  has_time: boolean;
  amount: number;
  vendor_id: string;
  vendor_name: string;
  norm_vendor: string;
  invoice_no: string;
  norm_invoice_no: string;
  po_reference: string;
  norm_po_ref: string;
  grn_reference: string;
  norm_grn_ref: string;
  unit_price: number | null;
  quantity: number | null;
  gap_seq_raw?: string;
  debit_account?: string;
  credit_account?: string;
  entry_type?: string;
}

const TIME_RE = /\d{1,2}:\d{2}/;

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

export function cleanStr(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "number" && Number.isNaN(val)) return "";
  const s = String(val).trim();
  if (["nan", "none", "null", "nat"].includes(s.toLowerCase())) return "";
  return s;
}

export function normalizeVendor(vendorId: unknown, vendorName: unknown): string {
  const src = cleanStr(vendorId) || cleanStr(vendorName);
  return src.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function normalizeInvoiceNo(invoiceNo: unknown): string {
  const raw = cleanStr(invoiceNo);
  if (!raw) return "";
  let s = raw.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (!s) return "";
  s = s.replace(/^0+/, "");
  s = s.replace(/(?<![0-9])0+(\d)/g, "$1");
  return s || "0";
}

export function normalizeRef(ref: unknown): string {
  const raw = cleanStr(ref);
  if (!raw) return "";
  return raw.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

export function parseFloatSafe(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") {
    return Number.isNaN(val) ? null : val;
  }
  let s = cleanStr(val);
  if (!s) return null;
  let negative = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/[$€£,\s]/g, "");
  if (!s || s === "-") return null;
  const num = Number(s);
  if (!Number.isFinite(num)) return null;
  return negative ? -num : num;
}

function makeUtcDate(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0
): Date | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return d;
}

export function parseTimestamp(raw: unknown): { ts: Date | null; hasTime: boolean } {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const hasTime =
      raw.getUTCHours() !== 0 || raw.getUTCMinutes() !== 0 || raw.getUTCSeconds() !== 0;
    return { ts: raw, hasTime };
  }
  let text = cleanStr(raw);
  if (!text) return { ts: null, hasTime: false };
  const hasTime = TIME_RE.test(text);
  text = text.replace("T", " ").replace(/Z$/, "").trim();

  // YYYY-MM-DD or YYYY/MM/DD with optional HH:MM(:SS)?(.ms)?
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?$/.exec(
    text
  );
  if (m) {
    const ts = makeUtcDate(
      Number(m[1]),
      Number(m[2]),
      Number(m[3]),
      Number(m[4] || 0),
      Number(m[5] || 0),
      Number(m[6] || 0)
    );
    return { ts, hasTime };
  }

  // MM/DD/YYYY or DD/MM/YYYY with optional time
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (m) {
    const p1 = Number(m[1]);
    const p2 = Number(m[2]);
    const yr = Number(m[3]);
    const hr = Number(m[4] || 0);
    const mn = Number(m[5] || 0);
    const sc = Number(m[6] || 0);
    // Python checks %m/%d/%Y first, then %d/%m/%Y
    let ts = makeUtcDate(yr, p1, p2, hr, mn, sc);
    if (!ts) ts = makeUtcDate(yr, p2, p1, hr, mn, sc);
    return { ts, hasTime };
  }

  // DD-MM-YYYY with optional time
  m = /^(\d{1,2})-(\d{1,2})-(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (m) {
    const ts = makeUtcDate(
      Number(m[3]),
      Number(m[2]),
      Number(m[1]),
      Number(m[4] || 0),
      Number(m[5] || 0),
      Number(m[6] || 0)
    );
    return { ts, hasTime };
  }

  // DD-MMM-YYYY
  m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(text);
  if (m) {
    const mon = MONTH_MAP[m[2].toLowerCase()];
    if (mon) {
      return { ts: makeUtcDate(Number(m[3]), mon, Number(m[1])), hasTime: false };
    }
  }

  // Fallback native ISO parsing
  const isoTry = new Date(text.replace(" ", "T") + "Z");
  if (!Number.isNaN(isoTry.getTime())) {
    return { ts: isoTry, hasTime };
  }
  return { ts: null, hasTime: false };
}

export function formatTimestampIsoNaive(dt: Date | null): string {
  if (!dt || Number.isNaN(dt.getTime())) return "";
  // Match Python naive datetime.isoformat() (YYYY-MM-DDTHH:MM:SS)
  return dt.toISOString().slice(0, 19);
}

export function buildNormalizedRows(
  rawRows: Record<string, any>[],
  mapping: Record<string, string | null | undefined>,
  defaultIdPrefix = "TX",
  rowOffset = 0
): NormalizedRow[] {
  const getVal = (row: Record<string, any>, field: string): any => {
    const col = mapping[field];
    return col ? row[col] : undefined;
  };

  const out: NormalizedRow[] = [];
  for (let idx = 0; idx < rawRows.length; idx++) {
    const row = rawRows[idx];
    let txId = cleanStr(getVal(row, "transaction_id"));
    if (!txId) {
      txId =
        cleanStr(getVal(row, "po_reference")) ||
        cleanStr(getVal(row, "grn_reference")) ||
        `${defaultIdPrefix}-${String(rowOffset + idx + 1).padStart(6, "0")}`;
    }

    const rawDate = getVal(row, "date");
    const { ts, hasTime } = parseTimestamp(rawDate);
    const vendorId = cleanStr(getVal(row, "vendor_id"));
    const vendorName = cleanStr(getVal(row, "vendor_name")) || vendorId;
    const invoiceNo = cleanStr(getVal(row, "invoice_no"));
    const poRef = cleanStr(getVal(row, "po_reference"));
    const grnRef = cleanStr(getVal(row, "grn_reference"));
    let amount = parseFloatSafe(getVal(row, "amount"));
    let unitPrice = parseFloatSafe(getVal(row, "unit_price"));
    const quantity = parseFloatSafe(getVal(row, "quantity"));

    if (amount === null && unitPrice !== null && quantity !== null) {
      amount = Math.round(unitPrice * quantity * 100) / 100;
    }
    if (unitPrice === null && amount !== null && quantity !== null && quantity !== 0) {
      unitPrice = Math.round((amount / quantity) * 10000) / 10000;
    }

    out.push({
      row_index: rowOffset + idx,
      transaction_id: txId,
      tx_date_str: ts ? formatTimestampIsoNaive(ts) : cleanStr(rawDate),
      tx_timestamp: ts,
      has_time: hasTime,
      amount: amount !== null ? amount : 0.0,
      vendor_id: vendorId,
      vendor_name: vendorName,
      norm_vendor: normalizeVendor(vendorId, vendorName),
      invoice_no: invoiceNo,
      norm_invoice_no: normalizeInvoiceNo(invoiceNo),
      po_reference: poRef,
      norm_po_ref: normalizeRef(poRef),
      grn_reference: grnRef,
      norm_grn_ref: normalizeRef(grnRef),
      unit_price: unitPrice,
      quantity,
    });
  }
  return out;
}
