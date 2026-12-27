import PDFDocument from "pdfkit";
import type { AuditRecord, DatasetRecord } from "../core/rbac.js";
import type { ManagementLetterRecord } from "../services/managementLetter.js";

function docToBuffer(buildFn: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ autoFirstPage: false });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    buildFn(doc);
    doc.end();
  });
}

function drawTable(
  doc: PDFKit.PDFDocument,
  headers: string[],
  rows: string[][],
  colWidths: number[],
  options: { headerBg?: string; rowFontSize?: number } = {}
): void {
  const headerBg = options.headerBg || "#1e293b";
  const fontSize = options.rowFontSize || 8;
  const startX = doc.page.margins.left;
  const bottomLimit = doc.page.height - doc.page.margins.bottom - 24;

  const renderHeader = (yPos: number): number => {
    const h = 20;
    let x = startX;
    doc.save();
    doc.rect(startX, yPos, colWidths.reduce((a, b) => a + b, 0), h).fill(headerBg);
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(fontSize);
    headers.forEach((lbl, idx) => {
      doc.text(lbl, x + 5, yPos + 6, { width: colWidths[idx] - 10, lineBreak: false, ellipsis: true });
      x += colWidths[idx];
    });
    doc.restore();
    return yPos + h;
  };

  let y = renderHeader(doc.y);
  rows.forEach((row, rIdx) => {
    doc.font("Helvetica").fontSize(fontSize);
    const heights = row.map((cell, ci) =>
      doc.heightOfString(String(cell ?? ""), { width: Math.max(20, colWidths[ci] - 10) })
    );
    const rowH = Math.max(18, Math.max(...heights) + 8);
    if (y + rowH > bottomLimit) {
      doc.addPage();
      y = renderHeader(doc.page.margins.top);
    }
    const bg = rIdx % 2 === 1 ? "#f8fafc" : "#ffffff";
    const totalW = colWidths.reduce((a, b) => a + b, 0);
    doc.save();
    doc.rect(startX, y, totalW, rowH).fill(bg);
    doc.rect(startX, y, totalW, rowH).strokeColor("#cbd5e1").lineWidth(0.5).stroke();
    let x = startX;
    doc.fillColor("#0f172a");
    row.forEach((cell, ci) => {
      doc.text(String(cell ?? ""), x + 5, y + 4, {
        width: Math.max(20, colWidths[ci] - 10),
      });
      x += colWidths[ci];
    });
    doc.restore();
    y += rowH;
  });

  doc.y = y + 10;
}

export async function generatePdfWorkingPaper(params: {
  audit: AuditRecord;
  datasets: DatasetRecord[];
  findings: Record<string, any>[];
}): Promise<Buffer> {
  const { audit, datasets, findings } = params;
  const summary = audit.summary_json || {};
  const highCount = Number(summary.high_risk_count ?? 0);
  const medCount = Number(summary.medium_risk_count ?? 0);
  const lowCount = Number(summary.low_risk_count ?? 0);
  const totalAudited = Number(summary.total_audited ?? findings.length);
  const exceptionCount = Number(summary.exception_count ?? 0);
  const flaggedExp = Number(summary.flagged_amount_exposure ?? 0.0);
  const twmCount = Number(summary.three_way_discrepancy_count ?? 0);
  const benford = summary.benford || {};

  return docToBuffer((doc) => {
    doc.addPage({ size: "LETTER", layout: "landscape", margins: { left: 36, right: 36, top: 32, bottom: 32 } });
    const leftX = doc.page.margins.left;
    const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    // Title Banner
    doc.font("Helvetica-Bold").fontSize(16).fillColor("#0f172a").text("LEDGERPULSE — AUDIT WORKING PAPER (CAATs & 3-WAY RECONCILIATION)");
    doc.moveDown(0.3);
    const metaText =
      `Engagement: ${audit.name} | Client: ${audit.client_name} | Financial Year: ${audit.financial_year} | ` +
      `Generated (UTC): ${new Date().toISOString().slice(0, 19).replace("T", " ")}`;
    doc.font("Helvetica").fontSize(9.5).fillColor("#475569").text(metaText);
    doc.moveDown(0.8);

    // 1. Source Evidence Hash Table
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1e293b").text("1. Source Evidence Cryptographic Integrity (SHA-256)");
    doc.moveDown(0.3);
    const dsRows =
      datasets.length > 0
        ? datasets.map((d) => [
            d.dataset_type.toUpperCase(),
            d.filename,
            d.row_count.toLocaleString("en-US"),
            d.sha256_hash,
            String(d.uploaded_at || "").slice(0, 19).replace("T", " "),
          ])
        : [["-", "No datasets recorded", "0", "-", "-"]];
    drawTable(doc, ["Dataset Type", "Filename", "Rows", "SHA-256 Fingerprint", "Uploaded At"], dsRows, [95, 145, 55, 305, 120], {
      headerBg: "#1e293b",
      rowFontSize: 7.5,
    });

    // 2. Executive Analytical Summary
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1e293b").text("2. Executive Analytical Summary");
    doc.moveDown(0.3);
    const kpiRows = [
      ["Total Transactions Audited", totalAudited.toLocaleString("en-US"), "Three-Way Match Discrepancies", twmCount.toLocaleString("en-US")],
      ["Transactions with Exceptions", exceptionCount.toLocaleString("en-US"), "Flagged Exposure (Risk >= 30)", `$${flaggedExp.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`],
      ["High-Risk Items (60-100)", highCount.toLocaleString("en-US"), "Benford's Law Status", String(benford.conformity_status || "N/A")],
      ["Medium-Risk Items (30-59)", medCount.toLocaleString("en-US"), "Benford Chi2 / MAD", `${Number(benford.chi_square || 0).toFixed(2)} / ${Number(benford.mad || 0).toFixed(4)}`],
    ];
    drawTable(doc, ["Metric", "Value", "Metric", "Value"], kpiRows, [185, 140, 215, 180], {
      headerBg: "#0f172a",
      rowFontSize: 8.5,
    });

    // Vector Risk Severity Bar Chart
    if (doc.y + 135 > doc.page.height - doc.page.margins.bottom) doc.addPage();
    const chartX = leftX + 10;
    const chartY = doc.y + 6;
    const chartW = Math.min(440, contentWidth - 20);
    const chartH = 110;
    doc.save();
    doc.rect(chartX, chartY, chartW, chartH).strokeColor("#cbd5e1").lineWidth(0.6).stroke();
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#1e293b").text("Risk Severity Distribution", chartX + 10, chartY + 8);
    const bars = [
      { label: `High (${highCount})`, val: highCount, color: "#dc2626" },
      { label: `Medium (${medCount})`, val: medCount, color: "#d97706" },
      { label: `Low (${lowCount})`, val: lowCount, color: "#16a34a" },
    ];
    const maxVal = Math.max(1, highCount, medCount, lowCount);
    const plotTop = chartY + 26;
    const plotH = 56;
    const barW = 56;
    const gap = (chartW - 80 - bars.length * barW) / Math.max(1, bars.length - 1);
    bars.forEach((b, idx) => {
      const bx = chartX + 40 + idx * (barW + gap);
      const bh = Math.max(3, (b.val / maxVal) * plotH);
      const by = plotTop + plotH - bh;
      doc.rect(bx, by, barW, bh).fill(b.color);
      doc.font("Helvetica").fontSize(7.5).fillColor("#334155").text(b.label, bx - 10, plotTop + plotH + 5, {
        width: barW + 20,
        align: "center",
      });
    });
    doc.restore();
    doc.y = chartY + chartH + 14;

    // 3. Itemized High & Medium Risk Exceptions
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1e293b").text("3. Itemized High & Medium Risk Exception Schedule (Risk Score >= 30)");
    doc.moveDown(0.3);
    const highMed = findings.filter((f) => Number(f.risk_score || 0) >= 30).slice(0, 120);
    const excRows =
      highMed.length > 0
        ? highMed.map((f) => {
            let rules: string[] = [];
            try {
              rules = Array.isArray(f.triggered_rules_json)
                ? f.triggered_rules_json
                : JSON.parse(String(f.triggered_rules_json || "[]"));
            } catch {
              rules = [];
            }
            const note = String(f.auditor_notes || "").trim() || "-";
            return [
              String(f.transaction_id),
              String(f.tx_date || "-").slice(0, 16),
              String(f.vendor_name || "-").slice(0, 22),
              `$${Number(f.amount || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
              `${f.risk_score} (${f.severity})`,
              rules.join(", "),
              String(f.investigation_status || "Open"),
              note.slice(0, 90),
            ];
          })
        : [["-", "-", "No Medium/High risk exceptions found", "$0.00", "0", "-", "-", "-"]];

    drawTable(
      doc,
      ["TX ID", "Date", "Vendor", "Amount", "Score", "Triggered Rules", "Status", "Auditor Notes"],
      excRows,
      [62, 68, 95, 65, 58, 130, 56, 186],
      { headerBg: "#991b1b", rowFontSize: 7.2 }
    );
  });
}

export async function generateManagementLetterPdf(params: {
  audit: AuditRecord;
  letter: ManagementLetterRecord;
}): Promise<Buffer> {
  const { audit, letter } = params;
  return docToBuffer((doc) => {
    doc.addPage({ size: "LETTER", layout: "portrait", margins: { left: 46, right: 46, top: 40, bottom: 40 } });

    doc.font("Helvetica-Bold").fontSize(15).fillColor("#0f172a").text(letter.title);
    doc.moveDown(0.3);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#475569")
      .text(
        `Engagement: ${audit.name} | Client: ${audit.client_name} | Period: ${audit.financial_year} | Prepared By: ${letter.created_by} | Engine: ${letter.model_used}`
      );
    doc.moveDown(0.8);

    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1e293b").text("Executive Summary (ISA 265 / ISA 240)");
    doc.moveDown(0.25);
    doc.font("Helvetica").fontSize(9.5).fillColor("#1e293b").text(letter.executive_summary || "");
    doc.moveDown(0.7);

    if (letter.edited_markdown && letter.edited_markdown.trim()) {
      doc.font("Helvetica-Bold").fontSize(11).fillColor("#1e293b").text("Auditor Working Notes & Custom Commentary");
      doc.moveDown(0.25);
      doc.font("Helvetica").fontSize(9.5).fillColor("#1e293b").text(letter.edited_markdown.trim());
      doc.moveDown(0.7);
    }

    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1e293b").text("Control Deficiencies & Remediation Schedule");
    doc.moveDown(0.4);

    letter.findings.forEach((sec, idx) => {
      if (doc.y + 130 > doc.page.height - doc.page.margins.bottom) doc.addPage();
      const title = String(sec.finding_title || sec.title || `Finding ${idx + 1}`);
      const sev = String(sec.severity || "High").toUpperCase();
      const exp = Number(sec.exposure_amount || 0).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      const cnt = Number(sec.affected_count || 0);
      doc
        .font("Helvetica-Bold")
        .fontSize(10.5)
        .fillColor("#1e293b")
        .text(`${idx + 1}. ${title}  [${sev} | ${cnt} items | $${exp}]`);
      doc.moveDown(0.2);

      drawTable(
        doc,
        ["Dimension", "Details"],
        [
          ["Observation", String(sec.observation || "")],
          ["Risk Impact", String(sec.risk_impact || "")],
          ["Root Cause", String(sec.root_cause || "")],
          ["Recommendation", String(sec.recommendation || "")],
        ],
        [95, 425],
        { headerBg: "#1e293b", rowFontSize: 8.5 }
      );
    });
  });
}
