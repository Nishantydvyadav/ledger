import ExcelJS from "exceljs";
import type { AuditRecord, DatasetRecord } from "../core/rbac.js";
import { parseJsonCol } from "../db/client.js";

const HEADER_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E293B" } };
const SUBHEADER_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF334155" } };
const HIGH_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } };
const MED_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF3C7" } };
const LOW_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCFCE7" } };
const ZEBRA_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
const VARIANCE_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF3C7" } };
const TOTAL_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };

const THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: "thin", color: { argb: "FFCBD5E1" } },
  left: { style: "thin", color: { argb: "FFCBD5E1" } },
  bottom: { style: "thin", color: { argb: "FFCBD5E1" } },
  right: { style: "thin", color: { argb: "FFCBD5E1" } },
};

const TOTAL_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: "medium", color: { argb: "FF334155" } },
  bottom: { style: "double", color: { argb: "FF334155" } },
};

function styleHeaderRow(ws: ExcelJS.Worksheet, rowIdx: number, colCount: number, fill: ExcelJS.Fill = HEADER_FILL) {
  const row = ws.getRow(rowIdx);
  row.height = 24;
  for (let c = 1; c <= colCount; c++) {
    const cell = row.getCell(c);
    cell.fill = fill;
    cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 10, name: "Calibri" };
    cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    cell.border = THIN_BORDER;
  }
}

function styleBannerRow(ws: ExcelJS.Worksheet, rowIdx: number, title: string, spanCols: number) {
  ws.mergeCells(rowIdx, 1, rowIdx, spanCols);
  const row = ws.getRow(rowIdx);
  row.height = 22;
  const cell = row.getCell(1);
  cell.value = title;
  cell.fill = SUBHEADER_FILL;
  cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 10, name: "Calibri" };
  cell.alignment = { vertical: "middle", horizontal: "left" };
}

function styleTotalRow(ws: ExcelJS.Worksheet, rowIdx: number, colCount: number) {
  const row = ws.getRow(rowIdx);
  row.height = 21;
  for (let c = 1; c <= colCount; c++) {
    const cell = row.getCell(c);
    cell.fill = TOTAL_FILL;
    cell.font = { bold: true, color: { argb: "FF0F172A" }, size: 10, name: "Calibri" };
    cell.border = TOTAL_BORDER;
  }
}

function autoFitColumns(ws: ExcelJS.Worksheet, minWidth = 10, maxWidth = 46) {
  ws.columns.forEach((col) => {
    let maxLen = minWidth;
    col.eachCell?.({ includeEmpty: false }, (cell) => {
      const v = cell.value;
      const text =
        v && typeof v === "object" && "formula" in v
          ? "1234567890"
          : String(v ?? "");
      for (const line of text.split("\n")) {
        maxLen = Math.max(maxLen, line.length + 3);
      }
    });
    col.width = Math.min(maxLen, maxWidth);
  });
}

function colLetter(colIdx1Based: number): string {
  let n = colIdx1Based;
  let str = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    str = String.fromCharCode(65 + rem) + str;
    n = Math.floor((n - 1) / 26);
  }
  return str;
}

export async function generateExcelWorkingPaper(params: {
  audit: AuditRecord;
  datasets: DatasetRecord[];
  findings: Record<string, any>[];
  logs: Record<string, any>[];
  integrityReports?: Record<string, any>[];
}): Promise<Buffer> {
  const { audit, datasets, findings, logs, integrityReports = [] } = params;
  const wb = new ExcelJS.Workbook();
  wb.creator = "LedgerPulse CAATs Engine";
  wb.created = new Date();

  const summary = audit.summary_json || {};
  const benford = summary.benford || {};
  const gaps = Array.isArray(summary.gaps) ? summary.gaps : [];
  const fuzzyClusters = Array.isArray(summary.fuzzy_clusters) ? summary.fuzzy_clusters : [];
  const rsfVendors = Array.isArray(summary.rsf_vendors) ? summary.rsf_vendors : [];

  // Create sheets in exact tab order matching Python openpyxl workbook
  const wsExec = wb.addWorksheet("Executive Summary");
  const wsCtrl = wb.addWorksheet("Control Totals & Stats");
  const wsCaat = wb.addWorksheet("CAAT Exceptions");
  const wsTwm = wb.addWorksheet("Three-Way Match");
  const wsIdea = wb.addWorksheet("Gap & Fuzzy Results");
  const wsLog = wb.addWorksheet("Audit Log Trail");

  // =========================================================================
  // TAB 3: CAAT Exceptions
  // =========================================================================
  const caatHeaders = [
    "TX ID", "Posting Date", "Vendor ID", "Vendor Name", "Invoice No",
    "Amount ($)", "Risk Score", "Severity", "Triggered Rules", "Points Breakdown",
    "Status", "Auditor Notes", "AI Inquiry Memo",
  ];
  wsCaat.addRow(caatHeaders);
  styleHeaderRow(wsCaat, 1, caatHeaders.length);
  wsCaat.views = [{ state: "frozen", ySplit: 1 }];

  const sortedFindings = [...findings].sort(
    (a, b) => Number(b.risk_score || 0) - Number(a.risk_score || 0)
  );
  sortedFindings.forEach((f, idx) => {
    const rIdx = idx + 2;
    const triggeredRules = parseJsonCol<string[]>(f.triggered_rules_json, []);
    const breakdown = parseJsonCol<Array<Record<string, any>>>(f.score_breakdown_json, []);
    const breakdownText = breakdown
      .map((b) => `+${b.points || 0} ${b.label || b.rule_id}: ${b.evidence || ""}`)
      .join(" | ");
    const row = wsCaat.addRow([
      String(f.transaction_id),
      String(f.tx_date || ""),
      String(f.vendor_id || ""),
      String(f.vendor_name || ""),
      String(f.invoice_no || ""),
      Number(f.amount || 0),
      Number(f.risk_score || 0),
      String(f.severity || "Low"),
      triggeredRules.join(", "),
      breakdownText,
      String(f.investigation_status || "Open"),
      String(f.auditor_notes || ""),
      String(f.ai_memo || ""),
    ]);
    row.getCell(6).numFmt = "$#,##0.00;($#,##0.00);\"-\"";
    row.getCell(7).numFmt = "0";
    for (let c = 1; c <= caatHeaders.length; c++) {
      row.getCell(c).border = THIN_BORDER;
      if (idx % 2 === 1) row.getCell(c).fill = ZEBRA_FILL;
    }
    const sevCell = row.getCell(8);
    sevCell.font = { bold: true };
    if (f.severity === "High") sevCell.fill = HIGH_FILL;
    else if (f.severity === "Medium") sevCell.fill = MED_FILL;
    else sevCell.fill = LOW_FILL;
  });

  const caatLastRow = Math.max(2, sortedFindings.length + 1);
  wsCaat.autoFilter = `A1:M${caatLastRow}`;
  if (sortedFindings.length > 0) {
    wsCaat.addConditionalFormatting({
      ref: `G2:G${caatLastRow}`,
      rules: [
        {
          type: "colorScale",
          priority: 1,
          cfvo: [{ type: "num", value: 0 }, { type: "num", value: 50 }, { type: "num", value: 100 }],
          color: [{ argb: "FF63BE7B" }, { argb: "FFFFEB84" }, { argb: "FFF8696B" }],
        },
      ],
    });
    wsCaat.addConditionalFormatting({
      ref: `F2:F${caatLastRow}`,
      rules: [{ type: "dataBar", priority: 2, cfvo: [{ type: "min" }, { type: "max" }], color: { argb: "FF3B82F6" } } as any],
    });
  }
  autoFitColumns(wsCaat);

  // =========================================================================
  // TAB 4: Three-Way Match
  // =========================================================================
  const twmHeaders = [
    "TX ID", "Invoice No", "Invoice Vendor", "PO Reference", "PO Vendor", "GRN Reference",
    "Status", "PO Qty", "Invoiced Qty", "Qty Variance (Formula)", "PO Unit Price ($)",
    "Invoice Unit Price ($)", "Price Variance % (Formula)", "Total Variance Impact ($)",
    "Discrepancy Codes", "Evidence Summary", "Investigation Status", "Auditor Notes",
  ];
  wsTwm.addRow(twmHeaders);
  styleHeaderRow(wsTwm, 1, twmHeaders.length);
  wsTwm.views = [{ state: "frozen", ySplit: 1 }];

  const twmRows = sortedFindings.filter((f) => parseJsonCol(f.three_way_match_json, null) !== null);
  twmRows.forEach((f, idx) => {
    const rIdx = idx + 2;
    const card: Record<string, any> = parseJsonCol(f.three_way_match_json, {});
    const inv = card.invoice || {};
    const po = card.purchase_order || {};
    const grn = card.grn || {};
    const discs: Array<Record<string, any>> = card.discrepancies || [];

    const row = wsTwm.addRow([
      String(f.transaction_id),
      String(inv.invoice_no || f.invoice_no || ""),
      String(inv.vendor || f.vendor_name || ""),
      String(po.po_id || f.po_reference || ""),
      String(po.vendor || ""),
      String(grn.grn_id || f.grn_reference || ""),
      String(card.status || ""),
      po.quantity !== undefined && po.quantity !== null ? Number(po.quantity) : null,
      inv.quantity !== undefined && inv.quantity !== null ? Number(inv.quantity) : null,
      { formula: `IF(AND(ISNUMBER(I${rIdx}),ISNUMBER(H${rIdx})),I${rIdx}-H${rIdx},0)` },
      po.unit_price !== undefined && po.unit_price !== null ? Number(po.unit_price) : null,
      inv.unit_price !== undefined && inv.unit_price !== null ? Number(inv.unit_price) : null,
      { formula: `IF(AND(ISNUMBER(K${rIdx}),K${rIdx}>0,ISNUMBER(L${rIdx})),(L${rIdx}-K${rIdx})/K${rIdx},0)` },
      { formula: `IF(AND(ISNUMBER(I${rIdx}),ISNUMBER(K${rIdx}),ISNUMBER(L${rIdx})),(L${rIdx}-K${rIdx})*I${rIdx},0)` },
      discs.map((d) => String(d.code || "")).join(", "),
      discs.map((d) => String(d.message || "")).join(" | "),
      String(f.investigation_status || "Open"),
      String(f.auditor_notes || ""),
    ]);

    row.getCell(8).numFmt = "#,##0.00";
    row.getCell(9).numFmt = "#,##0.00";
    row.getCell(10).numFmt = "#,##0.00;(#,##0.00);\"-\"";
    row.getCell(11).numFmt = "$#,##0.00";
    row.getCell(12).numFmt = "$#,##0.00";
    row.getCell(13).numFmt = "0.00%";
    row.getCell(14).numFmt = "$#,##0.00;($#,##0.00);\"-\"";

    for (let c = 1; c <= twmHeaders.length; c++) {
      row.getCell(c).border = THIN_BORDER;
      if (idx % 2 === 1) row.getCell(c).fill = ZEBRA_FILL;
    }
    for (const c of [10, 13, 14]) {
      row.getCell(c).fill = VARIANCE_FILL;
      row.getCell(c).font = { bold: true, color: { argb: "FF92400E" } };
    }
    if (card.status === "Discrepancy") {
      row.getCell(7).fill = HIGH_FILL;
      row.getCell(7).font = { bold: true, color: { argb: "FF991B1B" } };
    }
  });

  const twmDataEnd = Math.max(2, twmRows.length + 1);
  if (twmRows.length > 0) {
    const totR = twmDataEnd + 1;
    const totRow = wsTwm.addRow([
      "TOTAL / SUMMARY", "", "", "", "", "",
      { formula: `COUNTA(A2:A${twmDataEnd})` },
      { formula: `SUM(H2:H${twmDataEnd})` },
      { formula: `SUM(I2:I${twmDataEnd})` },
      { formula: `SUM(J2:J${twmDataEnd})` },
      "", "",
      { formula: `IFERROR(AVERAGE(M2:M${twmDataEnd}),0)` },
      { formula: `SUM(N2:N${twmDataEnd})` },
      "", "", "", "",
    ]);
    styleTotalRow(wsTwm, totR, twmHeaders.length);
    totRow.getCell(13).numFmt = "0.00%";
    totRow.getCell(14).numFmt = "$#,##0.00";
    wsTwm.addConditionalFormatting({
      ref: `N2:N${twmDataEnd}`,
      rules: [
        {
          type: "cellIs",
          operator: "greaterThan",
          priority: 1,
          formulae: [0.01],
          style: { fill: HIGH_FILL, font: { bold: true, color: { argb: "FF991B1B" } } },
        },
      ],
    });
  }
  wsTwm.autoFilter = `A1:R${twmDataEnd}`;
  autoFitColumns(wsTwm);

  // =========================================================================
  // TAB 2: Control Totals & Stats
  // =========================================================================
  wsCtrl.mergeCells(1, 1, 1, 8);
  const ctrlTitle = wsCtrl.getCell(1, 1);
  ctrlTitle.value = `LEDGERPULSE — CONTROL TOTALS & FIELD STATISTICS (${audit.client_name})`;
  ctrlTitle.fill = HEADER_FILL;
  ctrlTitle.font = { bold: true, size: 12, color: { argb: "FFFFFFFF" } };
  ctrlTitle.alignment = { vertical: "middle", horizontal: "left" };
  wsCtrl.getRow(1).height = 28;

  styleBannerRow(wsCtrl, 3, "1. Dataset Control Totals", 8);
  const ctHeaders = ["Dataset Filename", "Type", "Record Count", "Net Amount ($)", "Absolute Value ($)", "Debit Total ($)", "Credit Total ($)", "Null Keys"];
  wsCtrl.addRow(ctHeaders);
  styleHeaderRow(wsCtrl, 4, ctHeaders.length);
  wsCtrl.views = [{ state: "frozen", ySplit: 4 }];

  let rCursor = 5;
  const ctStart = rCursor;
  if (integrityReports.length > 0) {
    for (const rep of integrityReports) {
      const ct = rep.control_totals || {};
      const row = wsCtrl.addRow([
        String(rep.filename || ""),
        String(rep.dataset_type || "").toUpperCase(),
        Number(ct.record_count || 0),
        Number(ct.net_amount || 0),
        Number(ct.absolute_amount || 0),
        Number(ct.debit_total || 0),
        Number(ct.credit_total || 0),
        Number(ct.null_key_count || 0),
      ]);
      row.getCell(3).numFmt = "#,##0";
      for (const ci of [4, 5, 6, 7]) row.getCell(ci).numFmt = "$#,##0.00;($#,##0.00);\"-\"";
      row.getCell(8).numFmt = "#,##0";
      for (let c = 1; c <= 8; c++) row.getCell(c).border = THIN_BORDER;
      rCursor++;
    }
    const ctEnd = rCursor - 1;
    const ctTot = wsCtrl.addRow([
      "GRAND TOTAL", "",
      { formula: `SUM(C${ctStart}:C${ctEnd})` },
      { formula: `SUM(D${ctStart}:D${ctEnd})` },
      { formula: `SUM(E${ctStart}:E${ctEnd})` },
      { formula: `SUM(F${ctStart}:F${ctEnd})` },
      { formula: `SUM(G${ctStart}:G${ctEnd})` },
      { formula: `SUM(H${ctStart}:H${ctEnd})` },
    ]);
    styleTotalRow(wsCtrl, rCursor, 8);
    ctTot.getCell(3).numFmt = "#,##0";
    for (const ci of [4, 5, 6, 7]) ctTot.getCell(ci).numFmt = "$#,##0.00";
    rCursor++;
  } else {
    wsCtrl.addRow(["No dataset control totals recorded", "", 0, 0, 0, 0, 0, 0]);
    rCursor++;
  }

  rCursor++;
  styleBannerRow(wsCtrl, rCursor, "2. Numeric & Date Field Statistics", 11);
  rCursor++;
  const fsHeaders = ["Dataset", "Column Name", "Type", "Min", "Max", "Average", "Sum", "Std Dev", "Zero Count", "Negative Count", "Null Count"];
  wsCtrl.addRow(fsHeaders);
  styleHeaderRow(wsCtrl, rCursor, fsHeaders.length);
  rCursor++;

  for (const rep of integrityReports) {
    for (const fsItem of rep.field_statistics || []) {
      const row = wsCtrl.addRow([
        String(rep.filename || ""),
        String(fsItem.column_name || ""),
        String(fsItem.field_type || "").toUpperCase(),
        fsItem.field_type === "numeric" ? fsItem.min : fsItem.earliest_date || "-",
        fsItem.field_type === "numeric" ? fsItem.max : fsItem.latest_date || "-",
        fsItem.field_type === "numeric" ? fsItem.avg : "-",
        fsItem.field_type === "numeric" ? fsItem.sum : "-",
        fsItem.field_type === "numeric" ? fsItem.std_dev : "-",
        Number(fsItem.zero_count || 0),
        Number(fsItem.negative_count || 0),
        Number(fsItem.null_count || 0),
      ]);
      for (let c = 1; c <= 11; c++) row.getCell(c).border = THIN_BORDER;
      if (Number(fsItem.negative_count || 0) > 0) row.getCell(10).fill = MED_FILL;
      if (Number(fsItem.null_count || 0) > 0) row.getCell(11).fill = HIGH_FILL;
      rCursor++;
    }
  }
  autoFitColumns(wsCtrl);

  // =========================================================================
  // TAB 5: Gap & Fuzzy Results
  // =========================================================================
  wsIdea.mergeCells(1, 1, 1, 8);
  const ideaTitle = wsIdea.getCell(1, 1);
  ideaTitle.value = "LEDGERPULSE — GAP DETECTION, FUZZY DUPLICATES & RELATIVE SIZE FACTOR (RSF)";
  ideaTitle.fill = HEADER_FILL;
  ideaTitle.font = { bold: true, size: 12, color: { argb: "FFFFFFFF" } };
  ideaTitle.alignment = { vertical: "middle", horizontal: "left" };
  wsIdea.getRow(1).height = 28;

  styleBannerRow(wsIdea, 3, "1. Sequence Gap Detection", 8);
  wsIdea.addRow(["Column", "Start Missing", "End Missing", "Missing Count", "Previous Key", "Next Key", "Sample Missing Numbers"]);
  styleHeaderRow(wsIdea, 4, 7);
  let rIdea = 5;
  const gapStart = rIdea;
  if (gaps.length > 0) {
    for (const g of gaps) {
      const row = wsIdea.addRow([
        String(g.column || ""),
        g.start_gap,
        g.end_gap,
        Number(g.missing_count || 0),
        String(g.prev_key || ""),
        String(g.next_key || ""),
        (Array.isArray(g.sample_missing) ? g.sample_missing.slice(0, 10) : []).join(", "),
      ]);
      for (let c = 1; c <= 7; c++) row.getCell(c).border = THIN_BORDER;
      rIdea++;
    }
    const gTot = wsIdea.addRow(["TOTAL MISSING", "", "", { formula: `SUM(D${gapStart}:D${rIdea - 1})` }, "", "", ""]);
    styleTotalRow(wsIdea, rIdea, 7);
    gTot.getCell(4).numFmt = "#,##0";
    rIdea++;
  } else {
    wsIdea.addRow(["No sequence gaps detected", "-", "-", 0, "-", "-", "-"]);
    rIdea++;
  }

  rIdea++;
  styleBannerRow(wsIdea, rIdea, "2. Fuzzy Duplicate Clusters (Jaro-Winkler / Levenshtein)", 8);
  rIdea++;
  wsIdea.addRow(["TX A", "TX B", "Vendor A", "Vendor B", "Invoice A", "Invoice B", "Amount A ($)", "Combined Similarity"]);
  styleHeaderRow(wsIdea, rIdea, 8);
  rIdea++;
  if (fuzzyClusters.length > 0) {
    for (const fc of fuzzyClusters) {
      const row = wsIdea.addRow([
        String(fc.tx_a || ""),
        String(fc.tx_b || ""),
        String(fc.vendor_a || ""),
        String(fc.vendor_b || ""),
        String(fc.invoice_a || ""),
        String(fc.invoice_b || ""),
        Number(fc.amount_a || 0),
        Number(fc.similarity_score || 0),
      ]);
      row.getCell(7).numFmt = "$#,##0.00";
      row.getCell(8).numFmt = "0.00%";
      for (let c = 1; c <= 8; c++) row.getCell(c).border = THIN_BORDER;
      rIdea++;
    }
  } else {
    wsIdea.addRow(["No fuzzy duplicate matches above threshold", "-", "-", "-", "-", "-", 0, 0]);
    rIdea++;
  }

  rIdea++;
  styleBannerRow(wsIdea, rIdea, "3. Vendor Relative Size Factor (RSF = Max1 / Max2)", 7);
  rIdea++;
  wsIdea.addRow(["Vendor Name", "TX Count", "Vendor Total ($)", "Largest TX ($)", "2nd Largest ($)", "RSF Ratio", "Flagged"]);
  styleHeaderRow(wsIdea, rIdea, 7);
  rIdea++;
  if (rsfVendors.length > 0) {
    for (const rv of rsfVendors) {
      const row = wsIdea.addRow([
        String(rv.vendor_name || ""),
        Number(rv.tx_count || 0),
        Number(rv.vendor_total || 0),
        Number(rv.max_1 || 0),
        Number(rv.max_2 || 0),
        Number(rv.rsf || 0),
        rv.flagged ? "FLAGGED" : "Normal",
      ]);
      for (const ci of [3, 4, 5]) row.getCell(ci).numFmt = "$#,##0.00";
      row.getCell(6).numFmt = '0.00"x"';
      for (let c = 1; c <= 7; c++) row.getCell(c).border = THIN_BORDER;
      if (rv.flagged) row.getCell(7).fill = HIGH_FILL;
      rIdea++;
    }
  } else {
    wsIdea.addRow(["No multi-transaction vendors evaluated", 0, 0, 0, 0, 0, "N/A"]);
  }
  autoFitColumns(wsIdea);

  // =========================================================================
  // TAB 6: Audit Log Trail
  // =========================================================================
  const logHeaders = ["Log ID", "Timestamp (UTC)", "Actor", "Action", "Transaction ID", "Details"];
  wsLog.addRow(logHeaders);
  styleHeaderRow(wsLog, 1, logHeaders.length);
  wsLog.views = [{ state: "frozen", ySplit: 1 }];
  logs.forEach((l, idx) => {
    const row = wsLog.addRow([
      l.id,
      String(l.created_at || ""),
      String(l.actor || ""),
      String(l.action || ""),
      String(l.transaction_id || "-"),
      JSON.stringify(parseJsonCol(l.details_json, {})),
    ]);
    for (let c = 1; c <= 6; c++) {
      row.getCell(c).border = THIN_BORDER;
      if (idx % 2 === 1) row.getCell(c).fill = ZEBRA_FILL;
    }
  });
  wsLog.autoFilter = `A1:F${Math.max(2, logs.length + 1)}`;
  autoFitColumns(wsLog, 10, 65);

  // =========================================================================
  // TAB 1: Executive Summary (Formula-Driven)
  // =========================================================================
  wsExec.mergeCells(1, 1, 1, 8);
  const execTitle = wsExec.getCell(1, 1);
  execTitle.value = "LEDGERPULSE — EXECUTIVE AUDIT WORKING PAPER";
  execTitle.fill = HEADER_FILL;
  execTitle.font = { bold: true, size: 13, color: { argb: "FFFFFFFF" } };
  execTitle.alignment = { vertical: "middle", horizontal: "left" };
  wsExec.getRow(1).height = 30;

  const metaPairs: Array<[string, string, string, string]> = [
    ["Engagement Name", audit.name, "Client Entity", audit.client_name],
    ["Financial Year", audit.financial_year, "Export Timestamp (UTC)", new Date().toISOString().slice(0, 19).replace("T", " ")],
    ["Engine Status", audit.status.toUpperCase(), "Benford Conformity", String(benford.conformity_status || "N/A")],
  ];
  let rowPtr = 3;
  for (const [k1, v1, k2, v2] of metaPairs) {
    const row = wsExec.getRow(rowPtr);
    row.getCell(1).value = k1;
    row.getCell(1).font = { bold: true, color: { argb: "FF334155" } };
    row.getCell(2).value = v1;
    row.getCell(3).value = k2;
    row.getCell(3).font = { bold: true, color: { argb: "FF334155" } };
    row.getCell(4).value = v2;
    rowPtr++;
  }

  rowPtr = 7;
  styleBannerRow(wsExec, rowPtr, "Live Formula KPI Summary (Linked to Exception & 3-Way Match Schedules)", 4);
  rowPtr++;
  wsExec.getRow(rowPtr).values = ["KPI Metric", "Formula Value", "Formula Logic / Benchmark"];
  styleHeaderRow(wsExec, rowPtr, 3);
  rowPtr++;

  const excSheetRef = `'CAAT Exceptions'`;
  const twmSheetRef = `'Three-Way Match'`;
  const kpiFormulas: Array<[string, string, string, string]> = [
    ["Total Records Analyzed", `COUNTA(${excSheetRef}!A2:A${caatLastRow})`, "#,##0", "Total ledger records ingested"],
    ["High-Risk Exceptions (60-100)", `COUNTIF(${excSheetRef}!H2:H${caatLastRow},"High")`, "#,##0", "COUNTIF Severity = High"],
    ["Medium-Risk Exceptions (30-59)", `COUNTIF(${excSheetRef}!H2:H${caatLastRow},"Medium")`, "#,##0", "COUNTIF Severity = Medium"],
    ["Low-Risk Records (0-29)", `COUNTIF(${excSheetRef}!H2:H${caatLastRow},"Low")`, "#,##0", "COUNTIF Severity = Low"],
    ["High-Risk Dollar Exposure ($)", `SUMIF(${excSheetRef}!H2:H${caatLastRow},"High",${excSheetRef}!F2:F${caatLastRow})`, "$#,##0.00", "SUMIF Exposure where Severity = High"],
    ["Flagged Exposure >= 30 ($)", `SUMIF(${excSheetRef}!H2:H${caatLastRow},"High",${excSheetRef}!F2:F${caatLastRow})+SUMIF(${excSheetRef}!H2:H${caatLastRow},"Medium",${excSheetRef}!F2:F${caatLastRow})`, "$#,##0.00", "High + Medium exposure"],
    ["Average Risk Score", `IFERROR(AVERAGE(${excSheetRef}!G2:G${caatLastRow}),0)`, "0.0", "Mean composite CAAT score"],
    ["Three-Way Match Items", `COUNTIF(${twmSheetRef}!A2:A${twmDataEnd},"<>")`, "#,##0", "Invoices evaluated against PO/GRN"],
    ["3-Way Match Variance Impact ($)", `SUM(${twmSheetRef}!N2:N${twmDataEnd})`, "$#,##0.00", "Net price x qty variance impact"],
  ];

  for (const [label, formula, numFmt, desc] of kpiFormulas) {
    const r = wsExec.getRow(rowPtr);
    r.getCell(1).value = label;
    r.getCell(1).font = { bold: true };
    r.getCell(2).value = { formula };
    r.getCell(2).numFmt = numFmt;
    r.getCell(2).font = { bold: true, color: { argb: "FF0F172A" } };
    r.getCell(3).value = desc;
    for (let c = 1; c <= 3; c++) r.getCell(c).border = THIN_BORDER;
    rowPtr++;
  }

  rowPtr++;
  styleBannerRow(wsExec, rowPtr, "Risk Severity Distribution Matrix", 4);
  rowPtr++;
  wsExec.getRow(rowPtr).values = ["Severity Band", "Record Count", "Total Value ($)", "Average Risk Score"];
  styleHeaderRow(wsExec, rowPtr, 4);
  rowPtr++;
  const sevStart = rowPtr;
  for (const sev of ["High", "Medium", "Low"]) {
    const r = wsExec.getRow(rowPtr);
    r.getCell(1).value = sev;
    r.getCell(1).fill = sev === "High" ? HIGH_FILL : sev === "Medium" ? MED_FILL : LOW_FILL;
    r.getCell(1).font = { bold: true };
    r.getCell(2).value = { formula: `COUNTIF(${excSheetRef}!H2:H${caatLastRow},"${sev}")` };
    r.getCell(2).numFmt = "#,##0";
    r.getCell(3).value = { formula: `SUMIF(${excSheetRef}!H2:H${caatLastRow},"${sev}",${excSheetRef}!F2:F${caatLastRow})` };
    r.getCell(3).numFmt = "$#,##0.00";
    r.getCell(4).value = { formula: `IFERROR(AVERAGEIF(${excSheetRef}!H2:H${caatLastRow},"${sev}",${excSheetRef}!G2:G${caatLastRow}),0)` };
    r.getCell(4).numFmt = "0.0";
    for (let c = 1; c <= 4; c++) r.getCell(c).border = THIN_BORDER;
    rowPtr++;
  }
  const sevTotR = rowPtr;
  const stRow = wsExec.getRow(sevTotR);
  stRow.getCell(1).value = "TOTAL";
  stRow.getCell(2).value = { formula: `SUM(B${sevStart}:B${sevTotR - 1})` };
  stRow.getCell(2).numFmt = "#,##0";
  stRow.getCell(3).value = { formula: `SUM(C${sevStart}:C${sevTotR - 1})` };
  stRow.getCell(3).numFmt = "$#,##0.00";
  stRow.getCell(4).value = { formula: `IFERROR(AVERAGE(${excSheetRef}!G2:G${caatLastRow}),0)` };
  stRow.getCell(4).numFmt = "0.0";
  styleTotalRow(wsExec, sevTotR, 4);
  rowPtr = sevTotR + 2;

  styleBannerRow(wsExec, rowPtr, "Source Evidence Cryptographic Manifest (SHA-256)", 4);
  rowPtr++;
  wsExec.getRow(rowPtr).values = ["Dataset Type", "Filename", "Row Count", "SHA-256 Hash"];
  styleHeaderRow(wsExec, rowPtr, 4);
  rowPtr++;
  for (const d of datasets) {
    const r = wsExec.getRow(rowPtr);
    r.getCell(1).value = d.dataset_type;
    r.getCell(2).value = d.filename;
    r.getCell(3).value = d.row_count;
    r.getCell(3).numFmt = "#,##0";
    r.getCell(4).value = d.sha256_hash;
    for (let c = 1; c <= 4; c++) r.getCell(c).border = THIN_BORDER;
    rowPtr++;
  }

  const digits: Array<Record<string, any>> = benford.digits || [];
  if (digits.length > 0) {
    rowPtr++;
    styleBannerRow(wsExec, rowPtr, "Benford's Law First-Digit Analysis", 5);
    rowPtr++;
    wsExec.getRow(rowPtr).values = ["Digit", "Observed Count", "Observed %", "Expected %", "Z-Stat"];
    styleHeaderRow(wsExec, rowPtr, 5);
    rowPtr++;
    for (const d of digits) {
      const r = wsExec.getRow(rowPtr);
      r.getCell(1).value = d.digit;
      r.getCell(2).value = d.observed_count;
      r.getCell(2).numFmt = "#,##0";
      r.getCell(3).value = Number(d.observed_pct || 0) / 100;
      r.getCell(3).numFmt = "0.0%";
      r.getCell(4).value = Number(d.expected_pct || 0) / 100;
      r.getCell(4).numFmt = "0.0%";
      r.getCell(5).value = Number(d.z_stat || 0);
      r.getCell(5).numFmt = "0.00";
      for (let c = 1; c <= 5; c++) r.getCell(c).border = THIN_BORDER;
      rowPtr++;
    }
  }

  void colLetter;
  autoFitColumns(wsExec);

  const arrayBuffer = await wb.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}
