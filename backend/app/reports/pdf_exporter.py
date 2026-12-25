from __future__ import annotations

from datetime import datetime, timezone
import io
from typing import Any
from xml.sax.saxutils import escape

from reportlab.graphics.charts.barcharts import VerticalBarChart
from reportlab.graphics.shapes import Drawing, String
from reportlab.lib import colors
from reportlab.lib.pagesizes import LETTER, landscape
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import inch
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from app.models.db import Audit, Dataset, ManagementLetter, TransactionFinding


def _build_risk_chart(summary: dict[str, Any]) -> Drawing:
    drawing = Drawing(460, 175)
    drawing.add(String(10, 160, "Exception Severity Distribution (Transaction Counts)", fontSize=10, fontName="Helvetica-Bold", fillColor=colors.HexColor("#0f172a")))

    high = int(summary.get("high_risk_count", 0))
    med = int(summary.get("medium_risk_count", 0))
    low = int(summary.get("low_risk_count", 0))

    bc = VerticalBarChart()
    bc.x = 50
    bc.y = 30
    bc.height = 115
    bc.width = 360
    bc.data = [[high, med, low]]
    bc.categoryAxis.categoryNames = ["High Risk (60-100)", "Medium Risk (30-59)", "Low Risk (0-29)"]
    bc.valueAxis.valueMin = 0
    bc.valueAxis.valueMax = max(high, med, low, 5) * 1.15
    bc.bars[0].fillColor = colors.HexColor("#1e293b")
    bc.bars[(0, 0)].fillColor = colors.HexColor("#dc2626")
    bc.bars[(0, 1)].fillColor = colors.HexColor("#d97706")
    bc.bars[(0, 2)].fillColor = colors.HexColor("#16a34a")
    bc.barLabelFormat = "%d"
    bc.barLabels.nudge = 6
    bc.barLabels.fontSize = 8
    drawing.add(bc)
    return drawing


def generate_pdf_working_paper(
    audit: Audit,
    datasets: list[Dataset],
    findings: list[TransactionFinding],
) -> bytes:
    buffer = io.BytesIO()
    doc = SimpleDocTemplate(
        buffer,
        pagesize=landscape(LETTER),
        leftMargin=0.5 * inch,
        rightMargin=0.5 * inch,
        topMargin=0.45 * inch,
        bottomMargin=0.45 * inch,
    )

    styles = getSampleStyleSheet()
    title_style = ParagraphStyle(
        "LPTitle",
        parent=styles["Heading1"],
        fontSize=16,
        textColor=colors.HexColor("#0f172a"),
        spaceAfter=4,
    )
    subtitle_style = ParagraphStyle(
        "LPSub",
        parent=styles["Normal"],
        fontSize=9,
        textColor=colors.HexColor("#475569"),
        spaceAfter=10,
    )
    section_style = ParagraphStyle(
        "LPSec",
        parent=styles["Heading2"],
        fontSize=11,
        textColor=colors.HexColor("#0f172a"),
        spaceBefore=10,
        spaceAfter=6,
    )
    cell_style = ParagraphStyle("LPCell", parent=styles["Normal"], fontSize=7.5, leading=9.5)

    summary = audit.summary_json or {}
    benford = summary.get("benford") or {}
    generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")

    story: list[Any] = []
    story.append(Paragraph("LEDGERPULSE — CAATs AUDIT WORKING PAPER", title_style))
    story.append(
        Paragraph(
            f"<b>Engagement:</b> {audit.name} &nbsp;|&nbsp; <b>Client:</b> {audit.client_name} &nbsp;|&nbsp; "
            f"<b>Financial Year:</b> {audit.financial_year} &nbsp;|&nbsp; <b>Generated:</b> {generated_at}",
            subtitle_style,
        )
    )

    # Cryptographic Dataset Traceability Table
    story.append(Paragraph("1. Source Evidence Cryptographic Integrity (SHA-256)", section_style))
    ds_rows = [["Dataset Type", "Filename", "Rows", "SHA-256 Fingerprint", "Uploaded At"]]
    for d in datasets:
        ds_rows.append(
            [
                d.dataset_type.upper(),
                Paragraph(d.filename, cell_style),
                f"{d.row_count:,}",
                Paragraph(d.sha256_hash, cell_style),
                d.uploaded_at.strftime("%Y-%m-%d %H:%M"),
            ]
        )
    if len(ds_rows) == 1:
        ds_rows.append(["N/A", "No datasets recorded", "0", "-", "-"])

    ds_table = Table(ds_rows, colWidths=[1.2 * inch, 2.0 * inch, 0.8 * inch, 4.4 * inch, 1.4 * inch])
    ds_table.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0f172a")),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                ("FONTSIZE", (0, 0), (-1, -1), 8),
                ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#cbd5e1")),
                ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#f8fafc")]),
            ]
        )
    )
    story.append(ds_table)

    # Executive Summary + Chart
    story.append(Paragraph("2. Executive Analytical Summary", section_style))
    kpi_rows = [
        ["Metric", "Value", "Metric", "Value"],
        [
            "Total Transactions Audited",
            f"{summary.get('total_audited', 0):,}",
            "Total Exceptions Flagged",
            f"{summary.get('exception_count', 0):,}",
        ],
        [
            "High Risk (60-100)",
            f"{summary.get('high_risk_count', 0):,}",
            "Medium Risk (30-59)",
            f"{summary.get('medium_risk_count', 0):,}",
        ],
        [
            "Flagged Exposure ($)",
            f"${summary.get('flagged_amount_exposure', 0.0):,.2f}",
            "3-Way Match Discrepancies",
            f"{summary.get('three_way_discrepancy_count', 0):,}",
        ],
        [
            "Benford's Law Status",
            str(benford.get("conformity_status", "N/A")),
            "Benford Chi-Square / MAD",
            f"{benford.get('chi_square', 'N/A')} / {benford.get('mad', 'N/A')}",
        ],
    ]
    kpi_table = Table(kpi_rows, colWidths=[2.3 * inch, 2.5 * inch, 2.3 * inch, 2.7 * inch])
    kpi_table.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#1e293b")),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                ("FONTNAME", (0, 1), (0, -1), "Helvetica-Bold"),
                ("FONTNAME", (2, 1), (2, -1), "Helvetica-Bold"),
                ("FONTSIZE", (0, 0), (-1, -1), 8.5),
                ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#cbd5e1")),
                ("BACKGROUND", (0, 1), (-1, -1), colors.HexColor("#f8fafc")),
            ]
        )
    )
    story.append(kpi_table)
    story.append(Spacer(1, 8))
    story.append(_build_risk_chart(summary))

    # Itemized High & Medium Risk Schedule
    priority_findings = [f for f in findings if f.risk_score >= 30][:120]
    story.append(
        Paragraph(
            f"3. Itemized High & Medium Risk Exception Schedule (Showing {len(priority_findings)} prioritized items)",
            section_style,
        )
    )

    sched_rows = [["Tx ID", "Date", "Vendor", "Amount ($)", "Score", "Triggered Rules & Evidence", "Status", "Auditor Notes"]]
    for f in priority_findings:
        evidence_summary = " | ".join(
            f"[{b.get('rule_id')}: +{b.get('points')}] {b.get('evidence')}"
            for b in (f.score_breakdown_json or [])
        )
        sched_rows.append(
            [
                Paragraph(f.transaction_id, cell_style),
                Paragraph((f.tx_date or "")[:10], cell_style),
                Paragraph(f.vendor_name or f.vendor_id or "-", cell_style),
                f"${f.amount:,.2f}",
                f"{f.risk_score} ({f.severity})",
                Paragraph(evidence_summary or "-", cell_style),
                f.investigation_status,
                Paragraph(f.auditor_notes or "-", cell_style),
            ]
        )

    if len(sched_rows) == 1:
        sched_rows.append(["-", "-", "No High/Medium risk exceptions detected", "$0.00", "0", "-", "-", "-"])

    sched_table = Table(
        sched_rows,
        colWidths=[0.85 * inch, 0.78 * inch, 1.3 * inch, 0.9 * inch, 0.85 * inch, 3.15 * inch, 0.72 * inch, 1.25 * inch],
        repeatRows=1,
    )
    sched_table.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0f172a")),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                ("FONTSIZE", (0, 0), (-1, -1), 7.5),
                ("GRID", (0, 0), (-1, -1), 0.35, colors.HexColor("#cbd5e1")),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#f8fafc")]),
            ]
        )
    )
    story.append(sched_table)

    doc.build(story)
    return buffer.getvalue()


def generate_management_letter_pdf(
    audit: Audit,
    letter: ManagementLetter,
) -> bytes:
    buffer = io.BytesIO()
    doc = SimpleDocTemplate(
        buffer,
        pagesize=LETTER,
        leftMargin=0.65 * inch,
        rightMargin=0.65 * inch,
        topMargin=0.55 * inch,
        bottomMargin=0.55 * inch,
    )

    styles = getSampleStyleSheet()
    title_style = ParagraphStyle(
        "MLTitle",
        parent=styles["Heading1"],
        fontSize=15,
        textColor=colors.HexColor("#0f172a"),
        spaceAfter=4,
    )
    meta_style = ParagraphStyle(
        "MLMeta",
        parent=styles["Normal"],
        fontSize=8.5,
        textColor=colors.HexColor("#475569"),
        spaceAfter=10,
    )
    sec_style = ParagraphStyle(
        "MLSec",
        parent=styles["Heading2"],
        fontSize=11,
        textColor=colors.HexColor("#0f172a"),
        spaceBefore=10,
        spaceAfter=4,
    )
    body_style = ParagraphStyle(
        "MLBody",
        parent=styles["Normal"],
        fontSize=9,
        leading=13,
        textColor=colors.HexColor("#1e293b"),
        spaceAfter=6,
    )
    label_style = ParagraphStyle(
        "MLLabel",
        parent=styles["Normal"],
        fontSize=8.5,
        leading=12,
        textColor=colors.HexColor("#0f172a"),
    )

    story: list[Any] = [
        Paragraph(escape(letter.title), title_style),
        Paragraph(
            escape(
                f"Client: {audit.client_name} | Engagement: {audit.name} ({audit.financial_year}) | "
                f"Drafted By: {letter.created_by} | Model: {letter.model_used} | "
                f"Updated: {letter.updated_at.strftime('%Y-%m-%d %H:%M UTC') if letter.updated_at else datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}"
            ),
            meta_style,
        ),
        Paragraph("Executive Summary (ISA 265 / ISA 240)", sec_style),
        Paragraph(escape(letter.executive_summary or ""), body_style),
    ]

    if letter.edited_markdown and letter.edited_markdown.strip():
        story.append(Paragraph("Auditor Working Notes & Custom Commentary", sec_style))
        for para in letter.edited_markdown.strip().split("\n\n"):
            story.append(Paragraph(escape(para).replace("\n", "<br/>"), body_style))

    story.append(Paragraph("Control Deficiencies & Remediation Schedule", sec_style))
    for idx, f in enumerate(letter.findings_json or [], 1):
        f_title = f.get("finding_title", "Control Finding")
        sev = f.get("severity", "High")
        exp = float(f.get("exposure_amount", 0.0) or 0.0)
        cnt = int(f.get("affected_count", 0) or 0)
        story.append(
            Paragraph(
                escape(f"{idx}. {f_title} [{sev} Risk | {cnt} Exceptions | ${exp:,.2f} Exposure]"),
                ParagraphStyle(
                    f"MLF_{idx}",
                    parent=sec_style,
                    fontSize=10,
                    textColor=colors.HexColor("#991b1b" if sev == "High" else "#0f172a"),
                    spaceBefore=8,
                    spaceAfter=3,
                ),
            )
        )
        rows = [
            [Paragraph("<b>Observation</b>", label_style), Paragraph(escape(str(f.get("observation", ""))), label_style)],
            [Paragraph("<b>Risk Impact</b>", label_style), Paragraph(escape(str(f.get("risk_impact", ""))), label_style)],
            [Paragraph("<b>Root Cause</b>", label_style), Paragraph(escape(str(f.get("root_cause", ""))), label_style)],
            [Paragraph("<b>Recommendation</b>", label_style), Paragraph(escape(str(f.get("recommendation", ""))), label_style)],
        ]
        tbl = Table(rows, colWidths=[1.35 * inch, 5.85 * inch])
        tbl.setStyle(
            TableStyle(
                [
                    ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#cbd5e1")),
                    ("BACKGROUND", (0, 0), (0, -1), colors.HexColor("#f8fafc")),
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ("TOPPADDING", (0, 0), (-1, -1), 5),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
                    ("LEFTPADDING", (0, 0), (-1, -1), 6),
                    ("RIGHTPADDING", (0, 0), (-1, -1), 6),
                ]
            )
        )
        story.append(tbl)
        story.append(Spacer(1, 6))

    doc.build(story)
    return buffer.getvalue()
