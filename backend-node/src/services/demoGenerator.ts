import { serializeRowsToCsv } from "./ingestion.js";

const VENDORS: Array<[string, string]> = [
  ["VND-1001", "Apex Industrial Supply Co."],
  ["VND-1002", "Northstar Logistics LLC"],
  ["VND-1003", "Meridian Cloud Systems"],
  ["VND-1004", "Cobalt Precision Mfg"],
  ["VND-1005", "Stratos Consulting Group"],
  ["VND-1006", "Vanguard Packaging Corp"],
  ["VND-1007", "Silverline Freight Partners"],
  ["VND-1008", "Horizon Facilities Mgmt"],
  ["VND-1009", "Orion Microelectronics"],
  ["VND-1010", "Kestrel Security Services"],
];

function createSeededPrng(seed: number) {
  let state = (seed >>> 0) || 1;
  return {
    next(): number {
      state |= 0;
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    randint(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    uniform(min: number, max: number): number {
      return min + this.next() * (max - min);
    },
    choice<T>(arr: T[]): T {
      return arr[Math.floor(this.next() * arr.length)];
    },
  };
}

function benfordAmount(rng: ReturnType<typeof createSeededPrng>, minAmt = 120.0, maxAmt = 28000.0): number {
  const logMin = Math.log10(minAmt);
  const logMax = Math.log10(maxAmt);
  return Math.round(Math.pow(10, rng.uniform(logMin, logMax)) * 100) / 100;
}

function addDaysUtc(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86_400_000);
}

function addHoursUtc(d: Date, hours: number): Date {
  return new Date(d.getTime() + hours * 3_600_000);
}

function isWeekendUtc(d: Date): boolean {
  const day = d.getUTCDay();
  return day === 0 || day === 6;
}

function fmtDateUtc(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function fmtDateTimeUtc(d: Date): string {
  return d.toISOString().replace("T", " ").slice(0, 19);
}

function rowsToBuffer(headers: string[], matrix: any[][]): Buffer {
  const objs = matrix.map((arr) => {
    const obj: Record<string, any> = {};
    headers.forEach((h, i) => {
      obj[h] = arr[i];
    });
    return obj;
  });
  return Buffer.from(serializeRowsToCsv(headers, objs), "utf-8");
}

export const DEMO_AUDIT_PRESETS = [
  {
    key: "aetherion",
    name: "Procurement & AP Substantive Audit",
    client_name: "Aetherion Manufacturing Corp.",
    financial_year: "FY 2025",
    seed: 101,
    base_rows: 260,
  },
  {
    key: "meridian",
    name: "Expense & Vendor Payment Audit",
    client_name: "Meridian Retail Logistics",
    financial_year: "FY 2025",
    seed: 202,
    base_rows: 250,
  },
  {
    key: "apex",
    name: "Inventory & Billing Substantive Audit",
    client_name: "Apex Pharma Solutions",
    financial_year: "FY 2025",
    seed: 303,
    base_rows: 240,
  },
  {
    key: "nova",
    name: "SaaS Vendor & Subscriptions Audit",
    client_name: "Nova Cloud Technologies",
    financial_year: "FY 2026",
    seed: 404,
    base_rows: 240,
  },
] as const;

export function generateDemoCsvBytes(seed = 42, baseRows = 1200): Record<string, Buffer> {
  const rng = createSeededPrng(seed);
  const startDt = new Date(Date.UTC(2025, 0, 6, 8, 30, 0));

  const poHeader = ["po_id", "po_date", "vendor_id", "vendor_name", "unit_price", "ordered_qty", "po_amount"];
  const grnHeader = ["grn_id", "received_date", "po_reference", "vendor_id", "vendor_name", "received_qty"];
  const txHeader = [
    "transaction_id",
    "posting_timestamp",
    "vendor_id",
    "vendor_name",
    "invoice_no",
    "po_reference",
    "grn_reference",
    "quantity",
    "unit_price",
    "amount",
    "cost_center",
  ];

  const poRows: any[][] = [];
  const grnRows: any[][] = [];
  const txRows: any[][] = [];

  for (let i = 1; i <= baseRows; i++) {
    let dt = addDaysUtc(startDt, rng.randint(0, 320));
    while (isWeekendUtc(dt)) dt = addDaysUtc(dt, 1);
    dt = new Date(
      Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate(), rng.randint(8, 17), rng.randint(0, 59), rng.randint(0, 59))
    );

    const [vendId, vendName] = rng.choice(VENDORS);
    const qty = rng.randint(5, 150);
    const targetAmt = benfordAmount(rng, 150.0, 26000.0);
    const unitPrice = Math.round((targetAmt / qty) * 100) / 100;
    const amt = Math.round(unitPrice * qty * 100) / 100;

    const poId = `PO-2025-${String(i).padStart(5, "0")}`;
    const grnId = `GRN-2025-${String(i).padStart(5, "0")}`;
    const invNo = `INV-${20250000 + i}`;
    const txId = `TXN-${String(i).padStart(6, "0")}`;

    poRows.push([poId, fmtDateUtc(addDaysUtc(dt, -5)), vendId, vendName, unitPrice, qty, amt]);
    grnRows.push([grnId, fmtDateUtc(addDaysUtc(dt, -2)), poId, vendId, vendName, qty]);
    txRows.push([
      txId,
      fmtDateTimeUtc(dt),
      vendId,
      vendName,
      invNo,
      poId,
      grnId,
      qty,
      unitPrice,
      amt,
      `CC-${rng.randint(100, 490)}`,
    ]);
  }

  let dupIndices = [15, 88, 240, 512].filter((idx) => idx < txRows.length);
  if (dupIndices.length === 0 && txRows.length > 0) dupIndices = [0];
  dupIndices.forEach((srcIdx, k) => {
    const base = [...txRows[srcIdx]];
    const dtDup = addHoursUtc(new Date(String(base[1]).replace(" ", "T") + "Z"), 73);
    txRows.push([
      `TXN-${String(baseRows + k + 1).padStart(6, "0")}`,
      fmtDateTimeUtc(dtDup),
      base[2],
      base[3],
      String(base[4]).replace("INV-", "000INV "),
      base[5],
      base[6],
      base[7],
      base[8],
      base[9],
      base[10],
    ]);
  });

  const splitClusters: Array<[string, string, Date, number, number]> = [
    ["VND-1005", "Stratos Consulting Group", new Date(Date.UTC(2025, 5, 14, 22, 15, 0)), 48900.0, 47500.0],
    ["VND-1003", "Meridian Cloud Systems", new Date(Date.UTC(2025, 8, 18, 14, 20, 0)), 46250.0, 48800.0],
    ["VND-1009", "Orion Microelectronics", new Date(Date.UTC(2025, 10, 2, 23, 40, 0)), 49500.0, 49200.0],
  ];
  let nextIdx = baseRows + dupIndices.length + 1;
  splitClusters.forEach(([vId, vName, cDt, a1, a2], ci) => {
    [a1, a2].forEach((pAmt, pi) => {
      const poId = `PO-SPL-${ci + 1}-${pi + 1}`;
      const grnId = `GRN-SPL-${ci + 1}-${pi + 1}`;
      const pDt = addHoursUtc(cDt, pi * 14);
      poRows.push([poId, fmtDateUtc(addDaysUtc(pDt, -3)), vId, vName, pAmt, 1, pAmt]);
      grnRows.push([grnId, fmtDateUtc(addDaysUtc(pDt, -1)), poId, vId, vName, 1]);
      txRows.push([
        `TXN-${String(nextIdx++).padStart(6, "0")}`,
        fmtDateTimeUtc(pDt),
        vId,
        vName,
        `INV-SPL-${ci + 1}${pi + 1}`,
        poId,
        grnId,
        1,
        pAmt,
        pAmt,
        "CC-900",
      ]);
    });
  });

  // 3-Way Match planted exceptions
  poRows.push(["PO-2025-9001", "2025-07-01", "VND-1004", "Cobalt Precision Mfg", 420.0, 100, 42000.0]);
  grnRows.push(["GRN-2025-9001", "2025-07-04", "PO-2025-9001", "VND-1004", "Cobalt Precision Mfg", 100]);
  txRows.push([
    `TXN-${String(nextIdx++).padStart(6, "0")}`,
    "2025-07-05 22:45:00",
    "VND-1004",
    "Cobalt Precision Mfg",
    "INV-9001",
    "PO-2025-9001",
    "GRN-2025-9001",
    120,
    420.0,
    50400.0,
    "CC-310",
  ]);

  poRows.push(["PO-2025-9002", "2025-08-10", "VND-1001", "Apex Industrial Supply Co.", 1000.0, 80, 80000.0]);
  grnRows.push(["GRN-2025-9002", "2025-08-12", "PO-2025-9002", "VND-1001", "Apex Industrial Supply Co.", 80]);
  txRows.push([
    `TXN-${String(nextIdx++).padStart(6, "0")}`,
    "2025-08-15 16:10:00",
    "VND-1001",
    "Apex Industrial Supply Co.",
    "INV-9002",
    "PO-2025-9002",
    "GRN-2025-9002",
    80,
    1180.0,
    94400.0,
    "CC-210",
  ]);

  poRows.push(["PO-2025-9003", "2025-10-01", "VND-1002", "Northstar Logistics LLC", 650.0, 60, 39000.0]);
  txRows.push([
    `TXN-${String(nextIdx++).padStart(6, "0")}`,
    "2025-10-04 03:15:00",
    "VND-1007",
    "Silverline Freight Partners",
    "INV-9003",
    "PO-2025-9003",
    "",
    60,
    650.0,
    39000.0,
    "CC-410",
  ]);

  txRows.push([
    `TXN-${String(nextIdx++).padStart(6, "0")}`,
    "2025-11-16 11:05:00",
    "VND-1005",
    "Stratos Consulting Group",
    "INV-9004",
    "",
    "",
    1,
    125000.0,
    125000.0,
    "CC-999",
  ]);

  for (let b = 0; b < 75; b++) {
    const bAmt = Math.round(rng.uniform(9100.0, 9950.0) * 100) / 100;
    let bDt = new Date(
      Date.UTC(2025, rng.randint(0, 10), rng.randint(1, 25), rng.randint(9, 17), rng.randint(0, 59), 0)
    );
    while (isWeekendUtc(bDt)) bDt = addDaysUtc(bDt, 1);
    const [vId, vName] = rng.choice(VENDORS);
    const poId = `PO-2025-${9500 + b}`;
    const grnId = `GRN-2025-${9500 + b}`;
    poRows.push([poId, fmtDateUtc(addDaysUtc(bDt, -4)), vId, vName, bAmt, 1, bAmt]);
    grnRows.push([grnId, fmtDateUtc(addDaysUtc(bDt, -1)), poId, vId, vName, 1]);
    txRows.push([
      `TXN-${String(nextIdx++).padStart(6, "0")}`,
      fmtDateTimeUtc(bDt),
      vId,
      vName,
      `INV-${95000 + b}`,
      poId,
      grnId,
      1,
      bAmt,
      bAmt,
      "CC-150",
    ]);
  }

  if (txRows.length > 12) {
    const src = txRows[10];
    const fuzzyVendor = String(src[3])
      .replace("Logistics", "Logstics")
      .replace("Industrial", "Industral")
      .replace("Systems", "Systms")
      .replace("Consulting", "Consultng")
      .replace("Packaging", "Packagng")
      .replace("Facilities", "Facilties")
      .replace("Security", "Securty")
      .replace("Precision", "Precison")
      .replace("Freight", "Frieght")
      .replace("Microelectronics", "Microelectrnics");
    txRows.push([
      `TXN-${String(nextIdx++).padStart(6, "0")}`,
      "2025-05-14 15:20:00",
      src[2],
      fuzzyVendor,
      `${src[4]}A`,
      src[5],
      src[6],
      src[7],
      src[8],
      src[9],
      src[10],
    ]);
  }

  poRows.push(["PO-2025-9901", "2025-04-02", "VND-1011", "Zephyr Heavy Equipment", 4200.0, 1, 4200.0]);
  grnRows.push(["GRN-2025-9901", "2025-04-05", "PO-2025-9901", "VND-1011", "Zephyr Heavy Equipment", 1]);
  txRows.push([
    `TXN-${String(nextIdx++).padStart(6, "0")}`,
    "2025-04-06 11:00:00",
    "VND-1011",
    "Zephyr Heavy Equipment",
    "INV-99001",
    "PO-2025-9901",
    "GRN-2025-9901",
    1,
    4200.0,
    4200.0,
    "CC-510",
  ]);
  poRows.push(["PO-2025-9902", "2025-09-10", "VND-1011", "Zephyr Heavy Equipment", 64000.0, 1, 64000.0]);
  grnRows.push(["GRN-2025-9902", "2025-09-12", "PO-2025-9902", "VND-1011", "Zephyr Heavy Equipment", 1]);
  txRows.push([
    `TXN-${String(nextIdx++).padStart(6, "0")}`,
    "2025-09-15 14:30:00",
    "VND-1011",
    "Zephyr Heavy Equipment",
    "INV-99002",
    "PO-2025-9902",
    "GRN-2025-9902",
    1,
    64000.0,
    64000.0,
    "CC-510",
  ]);

  return {
    "transactions.csv": rowsToBuffer(txHeader, txRows),
    "purchase_orders.csv": rowsToBuffer(poHeader, poRows),
    "grns.csv": rowsToBuffer(grnHeader, grnRows),
  };
}

export function generatePresetDemoCsvBytes(presetKey: string): Record<string, Buffer> {
  const preset = DEMO_AUDIT_PRESETS.find((p) => p.key === presetKey) || DEMO_AUDIT_PRESETS[0];
  const rng = createSeededPrng(preset.seed);
  const baseRows = preset.base_rows;
  const year = preset.financial_year === "FY 2026" ? 2026 : 2025;
  let startDt = new Date(Date.UTC(year, 0, 5, 9, 0, 0));
  while (isWeekendUtc(startDt)) startDt = addDaysUtc(startDt, 1);

  const poHeader = ["po_id", "po_date", "vendor_id", "vendor_name", "unit_price", "ordered_qty", "po_amount"];
  const grnHeader = ["grn_id", "received_date", "po_reference", "vendor_id", "vendor_name", "received_qty"];
  const txHeader = [
    "transaction_id",
    "posting_timestamp",
    "vendor_id",
    "vendor_name",
    "invoice_no",
    "po_reference",
    "grn_reference",
    "quantity",
    "unit_price",
    "amount",
    "cost_center",
  ];

  const poRows: any[][] = [];
  const grnRows: any[][] = [];
  const txRows: any[][] = [];

  let invSeq = 1;
  for (let i = 1; i <= baseRows; i++) {
    if (presetKey === "apex" && (i === 50 || i === 140)) invSeq += 6;
    let dt = addDaysUtc(startDt, rng.randint(0, 310));
    while (isWeekendUtc(dt)) dt = addDaysUtc(dt, 1);
    dt = new Date(
      Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate(), rng.randint(8, 17), rng.randint(0, 59), rng.randint(0, 59))
    );

    const [vendId, vendName] = rng.choice(VENDORS);
    const qty = rng.randint(4, 120);
    const targetAmt = benfordAmount(rng, 140.0, 22000.0);
    const unitPrice = Math.round((targetAmt / qty) * 100) / 100;
    const amt = Math.round(unitPrice * qty * 100) / 100;

    const poId = `PO-${year}-${String(i).padStart(5, "0")}`;
    const grnId = `GRN-${year}-${String(i).padStart(5, "0")}`;
    const invNo = `INV-${year}${String(invSeq).padStart(4, "0")}`;
    const txId = `TXN-${String(i).padStart(6, "0")}`;
    invSeq++;

    poRows.push([poId, fmtDateUtc(addDaysUtc(dt, -5)), vendId, vendName, unitPrice, qty, amt]);
    grnRows.push([grnId, fmtDateUtc(addDaysUtc(dt, -2)), poId, vendId, vendName, qty]);
    txRows.push([
      txId,
      fmtDateTimeUtc(dt),
      vendId,
      vendName,
      invNo,
      poId,
      grnId,
      qty,
      unitPrice,
      amt,
      `CC-${rng.randint(100, 490)}`,
    ]);
  }

  let nextIdx = baseRows + 1;

  if (presetKey === "aetherion") {
    for (const idx of [12, 45, 110]) {
      const base = [...txRows[idx]];
      const dtDup = addDaysUtc(new Date(String(base[1]).replace(" ", "T") + "Z"), 2);
      txRows.push([
        `TXN-${String(nextIdx++).padStart(6, "0")}`,
        fmtDateTimeUtc(dtDup),
        base[2],
        base[3],
        String(base[4]).replace("INV-", "000INV "),
        base[5],
        base[6],
        base[7],
        base[8],
        base[9],
        base[10],
      ]);
    }
    const specs: Array<[number, number, number, number, Date]> = [
      [100, 100, 120, 410.0, new Date(Date.UTC(year, 5, 14, 15, 30, 0))],
      [80, 80, 105, 520.0, new Date(Date.UTC(year, 7, 17, 11, 20, 0))],
    ];
    specs.forEach(([qtyOrd, qtyRec, qtyInv, uPrice, wDt], idx) => {
      const k = idx + 1;
      const poId = `PO-AET-${k}`;
      const grnId = `GRN-AET-${k}`;
      poRows.push([poId, "2025-06-01", "VND-1004", "Cobalt Precision Mfg", uPrice, qtyOrd, Math.round(uPrice * qtyOrd * 100) / 100]);
      grnRows.push([grnId, "2025-06-05", poId, "VND-1004", "Cobalt Precision Mfg", qtyRec]);
      txRows.push([
        `TXN-${String(nextIdx++).padStart(6, "0")}`,
        fmtDateTimeUtc(wDt),
        "VND-1004",
        "Cobalt Precision Mfg",
        `INV-AET-${k}`,
        poId,
        grnId,
        qtyInv,
        uPrice,
        Math.round(uPrice * qtyInv * 100) / 100,
        "CC-310",
      ]);
    });
  } else if (presetKey === "meridian") {
    const splits: Array<[string, string, Date, number, number]> = [
      ["VND-1005", "Stratos Consulting Group", new Date(Date.UTC(year, 4, 13, 22, 40, 0)), 48900.0, 47500.0],
      ["VND-1002", "Northstar Logistics LLC", new Date(Date.UTC(year, 8, 10, 2, 15, 0)), 49200.0, 48600.0],
    ];
    splits.forEach(([vId, vName, dt0, a1, a2], ci) => {
      [a1, a2].forEach((amt, partIdx) => {
        const poId = `PO-MRD-${ci + 1}-${partIdx + 1}`;
        const grnId = `GRN-MRD-${ci + 1}-${partIdx + 1}`;
        const pDt = addHoursUtc(dt0, partIdx * 16);
        poRows.push([poId, fmtDateUtc(addDaysUtc(pDt, -3)), vId, vName, amt, 1, amt]);
        grnRows.push([grnId, fmtDateUtc(addDaysUtc(pDt, -1)), poId, vId, vName, 1]);
        txRows.push([
          `TXN-${String(nextIdx++).padStart(6, "0")}`,
          fmtDateTimeUtc(pDt),
          vId,
          vName,
          `INV-MRD-${ci + 1}${partIdx + 1}`,
          poId,
          grnId,
          1,
          amt,
          amt,
          "CC-700",
        ]);
      });
    });
    const src = txRows[18];
    txRows.push([
      `TXN-${String(nextIdx++).padStart(6, "0")}`,
      "2025-07-16 23:10:00",
      src[2],
      String(src[3]).replace("Supply", "Suply").replace("Logistics", "Logstics").replace("Systems", "Systms"),
      `${src[4]}A`,
      src[5],
      src[6],
      src[7],
      src[8],
      src[9],
      src[10],
    ]);
  } else if (presetKey === "apex") {
    [185000.0, 240000.0, 25000.0, 40000.0].forEach((roundAmt, idx) => {
      const k = idx + 1;
      const poId = `PO-APX-${k}`;
      const grnId = `GRN-APX-${k}`;
      let pDt = new Date(Date.UTC(year, 3 + k, 12, 14, 15, 0));
      while (isWeekendUtc(pDt)) pDt = addDaysUtc(pDt, 1);
      poRows.push([poId, fmtDateUtc(addDaysUtc(pDt, -4)), "VND-1001", "Apex Industrial Supply Co.", roundAmt, 1, roundAmt]);
      grnRows.push([grnId, fmtDateUtc(addDaysUtc(pDt, -1)), poId, "VND-1001", "Apex Industrial Supply Co.", 1]);
      txRows.push([
        `TXN-${String(nextIdx++).padStart(6, "0")}`,
        fmtDateTimeUtc(pDt),
        "VND-1001",
        "Apex Industrial Supply Co.",
        `INV-${year}${9000 + k}`,
        poId,
        grnId,
        1,
        roundAmt,
        roundAmt,
        "CC-610",
      ]);
    });
  } else if (presetKey === "nova") {
    const varSpecs: Array<[number, number, number]> = [
      [500.0, 595.0, 40],
      [1200.0, 1410.0, 25],
    ];
    varSpecs.forEach(([poPrice, invPrice, qty], idx) => {
      const k = idx + 1;
      const poId = `PO-NOV-PV-${k}`;
      const grnId = `GRN-NOV-PV-${k}`;
      poRows.push([poId, "2026-03-01", "VND-1003", "Meridian Cloud Systems", poPrice, qty, Math.round(poPrice * qty * 100) / 100]);
      grnRows.push([grnId, "2026-03-03", poId, "VND-1003", "Meridian Cloud Systems", qty]);
      txRows.push([
        `TXN-${String(nextIdx++).padStart(6, "0")}`,
        "2026-03-05 11:15:00",
        "VND-1003",
        "Meridian Cloud Systems",
        `INV-NOV-PV${k}`,
        poId,
        grnId,
        qty,
        invPrice,
        Math.round(invPrice * qty * 100) / 100,
        "CC-810",
      ]);
    });

    for (let b = 0; b < 45; b++) {
      const bAmt = Math.round(rng.uniform(9100.0, 9950.0) * 100) / 100;
      let bDt = new Date(Date.UTC(year, rng.randint(0, 9), rng.randint(1, 24), 10, 15, 0));
      while (isWeekendUtc(bDt)) bDt = addDaysUtc(bDt, 1);
      const poId = `PO-NOV-B${b}`;
      const grnId = `GRN-NOV-B${b}`;
      poRows.push([poId, fmtDateUtc(addDaysUtc(bDt, -3)), "VND-1003", "Meridian Cloud Systems", bAmt, 1, bAmt]);
      grnRows.push([grnId, fmtDateUtc(addDaysUtc(bDt, -1)), poId, "VND-1003", "Meridian Cloud Systems", 1]);
      txRows.push([
        `TXN-${String(nextIdx++).padStart(6, "0")}`,
        fmtDateTimeUtc(bDt),
        "VND-1003",
        "Meridian Cloud Systems",
        `INV-NOV-B${b}`,
        poId,
        grnId,
        1,
        bAmt,
        bAmt,
        "CC-820",
      ]);
    }

    [-1250.0, -420.0, 0.0].forEach((specialAmt, idx) => {
      const zi = idx + 1;
      txRows.push([
        `TXN-${String(nextIdx++).padStart(6, "0")}`,
        `2026-06-1${zi} 14:00:00`,
        "VND-1005",
        "Stratos Consulting Group",
        `INV-NOV-CM${zi}`,
        "",
        "",
        1,
        specialAmt,
        specialAmt,
        "CC-890",
      ]);
    });
  }

  return {
    "transactions.csv": rowsToBuffer(txHeader, txRows),
    "purchase_orders.csv": rowsToBuffer(poHeader, poRows),
    "grns.csv": rowsToBuffer(grnHeader, grnRows),
  };
}
