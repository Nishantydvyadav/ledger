from __future__ import annotations

from datetime import datetime, timezone
import io
import json
from typing import Any

from openpyxl import Workbook
from openpyxl.chart import BarChart, PieChart, Reference
from openpyxl.formatting.rule import CellIsRule, ColorScaleRule, DataBarRule
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

from app.models.db import Audit, AuditLog, Dataset, TransactionFinding


# Muted corporate slate palette
TITLE_FILL = PatternFill(start_color="0F172A", end_color="0F172A", fill_type="solid")
HEADER_FILL = PatternFill(start_color="1E293B", end_color="1E293B", fill_type="solid")
SECTION_FILL = PatternFill(start_color="334155", end_color="334155", fill_type="solid")
ZEBRA_FILL = PatternFill(start_color="F8FAFC", end_color="F8FAFC", fill_type="solid")
TOTAL_FILL = PatternFill(start_color="E2E8F0", end_color="E2E8F0", fill_type="solid")
VARIANCE_FILL = PatternFill(start_color="FEF3C7", end_color="FEF3C7", fill_type="solid")
HIGH_FILL = PatternFill(start_color="FEE2E2", end_color="FEE2E2", fill_type="solid")
MED_FILL = PatternFill(start_color="FEF3C7", end_color="FEF3C7", fill_type="solid")
LOW_FILL = PatternFill(start_color="DCFCE7", end_color="DCFCE7", fill_type="solid")

HEADER_FONT = Font(name="Calibri", color="FFFFFF", bold=True, size=10)
TITLE_FONT = Font(name="Calibri", color="FFFFFF", bold=True, size=14)
SECTION_FONT = Font(name="Calibri", color="FFFFFF", bold=True, size=10)
BODY_FONT = Font(name="Calibri", color="0F172A", size=10)
BOLD_FONT = Font(name="Calibri", color="0F172A", bold=True, size=10)
MONO_FONT = Font(name="Consolas", color="334155", size=9)
VARIANCE_FONT = Font(name="Calibri", color="9A3412", bold=True, size=10)

THIN_SIDE = Side(border_style="thin", color="CBD5E1")
MED_TOP = Side(border_style="medium", color="475569")
DOUBLE_BOTTOM = Side(border_style="double", color="475569")

CELL_BORDER = Border(left=THIN_SIDE, right=THIN_SIDE, top=THIN_SIDE, bottom=THIN_SIDE)
TOTAL_BORDER = Border(left=THIN_SIDE, right=THIN_SIDE, top=MED_TOP, bottom=DOUBLE_BOTTOM)

FMT_CURRENCY = "$#,##0.00;($#,##0.00);\"-\""
FMT_INT = "#,##0"
FMT_PCT = "0.00%"
FMT_DEC = "#,##0.00"


def _style_header_row(ws: Any, row_idx: int = 1, max_col: int | None = None, freeze: bool = True) -> None:
    if freeze:
        ws.freeze_panes = f"A{row_idx + 1}"
    ws.row_dimensions[row_idx].height = 24
    col_limit = max_col or ws.max_column
    for c in range(1, col_limit + 1):
        cell = ws.cell(row=row_idx, column=c)
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.border = CELL_BORDER
        cell.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)


def _style_section_banner(ws: Any, row_idx: int, title: str, span_cols: int) -> None:
    ws.cell(row=row_idx, column=1, value=title)
    if span_cols > 1:
        ws.merge_cells(start_row=row_idx, start_column=1, end_row=row_idx, end_column=span_cols)
    ws.row_dimensions[row_idx].height = 22
    for c in range(1, span_cols + 1):
        cell = ws.cell(row=row_idx, column=c)
        cell.fill = SECTION_FILL
        cell.font = SECTION_FONT
        cell.border = CELL_BORDER
        cell.alignment = Alignment(horizontal="left", vertical="center")


def _style_data_range(ws: Any, start_row: int, end_row: int, max_col: int, zebra: bool = True) -> None:
    for r in range(start_row, end_row + 1):
        ws.row_dimensions[r].height = 19
        use_zebra = zebra and ((r - start_row) % 2 == 1)
        for c in range(1, max_col + 1):
            cell = ws.cell(row=r, column=c)
            if cell.font == Font():
                cell.font = BODY_FONT
            elif cell.font.name == "Calibri" and not cell.font.bold and cell.font.color is None:
                cell.font = BODY_FONT
            if use_zebra and cell.fill.fill_type is None:
                cell.fill = ZEBRA_FILL
            cell.border = CELL_BORDER
            cell.alignment = Alignment(vertical="center")


def _style_total_row(ws: Any, row_idx: int, max_col: int) -> None:
    ws.row_dimensions[row_idx].height = 21
    for c in range(1, max_col + 1):
        cell = ws.cell(row=row_idx, column=c)
        cell.fill = TOTAL_FILL
        cell.font = BOLD_FONT
        cell.border = TOTAL_BORDER
        cell.alignment = Alignment(vertical="center")


def _auto_fit(ws: Any, min_width: int = 12, max_width: int = 48) -> None:
    for col in ws.columns:
        col_letter = get_column_letter(col[0].column)
        max_len = 0
        for cell in col:
            val = str(cell.value or "")
            if val.startswith("="):
                val = "$1,234,567.89"
            max_len = max(max_len, min(len(val), max_width))
        ws.column_dimensions[col_letter].width = max(min_width, max_len + 4)


def _apply_autofilter(ws: Any, header_row: int, last_row: int, max_col: int) -> None:
    if last_row >= header_row:
        ws.auto_filter.ref = f"A{header_row}:{get_column_letter(max_col)}{last_row}"


def generate_excel_working_paper(
    audit: Audit,
    datasets: list[Dataset],
    findings: list[TransactionFinding],
    logs: list[AuditLog],
    integrity_reports: list[dict[str, Any]] | None = None,
) -> bytes:
    wb = Workbook()
    summary = audit.summary_json or {}
    benford = summary.get("benford") or {}

    # ------------------------------------------------------------------
    # Build detail sheets first so Executive Summary knows exact row bounds
    # ------------------------------------------------------------------

    # Tab 1 placeholder (becomes Executive Summary)
    ws_exec = wb.active
    ws_exec.title = "Executive Summary"

    # Tab 2: Control Totals & Stats
    ws_ctrl = wb.create_sheet("Control Totals & Stats")
    # Tab 3: CAAT Exceptions
    ws_caat = wb.create_sheet("CAAT Exceptions")
    # Tab 4: Three-Way Match
    ws_twm = wb.create_sheet("Three-Way Match")
    # Tab 5: Gap & Fuzzy Results
    ws_idea = wb.create_sheet("Gap & Fuzzy Results")
    # Tab 6: Audit Log Trail
    ws_log = wb.create_sheet("Audit Log Trail")

    # ==================================================================
    # Populate Tab 3: CAAT Exceptions
    # ==================================================================
    caat_headers = [
        "Row Index",
        "Transaction ID",
        "Date",
        "Vendor",
        "Invoice No",
        "Amount ($)",
        "Risk Score",
        "Severity",
        "Score Formula",
        "Triggered Rules",
        "Evidence Breakdown",
        "Status",
        "Auditor Notes",
    ]
    ws_caat.append(caat_headers)
    _style_header_row(ws_caat, row_idx=1, max_col=len(caat_headers), freeze=True)

    exception_findings = [f for f in findings if f.triggered_rules_json]
    for f in exception_findings:
        formula_desc = " + ".join(
            f"{b['points']} ({b['label']})" for b in (f.score_breakdown_json or []) if b.get("points", 0) > 0
        ) or "0"
        evidence = " | ".join(f"[{b['rule_id']}] {b['evidence']}" for b in (f.score_breakdown_json or []))
        ws_caat.append([
            f.row_index,
            f.transaction_id,
            f.tx_date or "",
            f.vendor_name or f.vendor_id or "",
            f.invoice_no or "",
            float(f.amount or 0.0),
            int(f.risk_score or 0),
            f.severity,
            formula_desc,
            ", ".join(f.triggered_rules_json),
            evidence,
            f.investigation_status,
            f.auditor_notes or "",
        ])
        r = ws_caat.max_row
        ws_caat.cell(row=r, column=1).number_format = FMT_INT
        ws_caat.cell(row=r, column=6).number_format = FMT_CURRENCY
        ws_caat.cell(row=r, column=7).number_format = FMT_INT
        sev_cell = ws_caat.cell(row=r, column=8)
        sev_cell.alignment = Alignment(horizontal="center", vertical="center")
        if f.severity == "High":
            sev_cell.fill = HIGH_FILL
            sev_cell.font = Font(name="Calibri", color="991B1B", bold=True, size=10)
        elif f.severity == "Medium":
            sev_cell.fill = MED_FILL
            sev_cell.font = Font(name="Calibri", color="92400E", bold=True, size=10)
        else:
            sev_cell.fill = LOW_FILL
            sev_cell.font = Font(name="Calibri", color="166534", bold=True, size=10)

    caat_last_row = max(2, ws_caat.max_row)
    if exception_findings:
        _style_data_range(ws_caat, 2, ws_caat.max_row, len(caat_headers))
    _apply_autofilter(ws_caat, 1, ws_caat.max_row, len(caat_headers))

    # Conditional formatting: Color scale on Risk Score (G) + Data bars on Amount (F)
    ws_caat.conditional_formatting.add(
        f"G2:G{caat_last_row}",
        ColorScaleRule(
            start_type="num", start_value=0, start_color="63BE7B",
            mid_type="num", mid_value=50, mid_color="FFEB84",
            end_type="num", end_value=100, end_color="F8696B",
        ),
    )
    ws_caat.conditional_formatting.add(
        f"F2:F{caat_last_row}",
        DataBarRule(start_type="min", end_type="max", color="3B82F6", showValue=True),
    )
    _auto_fit(ws_caat)

    # ==================================================================
    # Populate Tab 4: Three-Way Match (Highlighted Variance Formulas)
    # ==================================================================
    twm_headers = [
        "Transaction ID",
        "Invoice No",
        "PO Reference",
        "GRN Reference",
        "Invoice Vendor",
        "PO Vendor",
        "PO Qty",
        "GRN Qty",
        "Invoiced Qty",
        "Qty Variance (Inv - GRN)",
        "PO Unit Price ($)",
        "Invoice Unit Price ($)",
        "Price Variance %",
        "Extended Variance ($)",
        "Invoice Amount ($)",
        "Match Status",
        "Discrepancy Details",
        "Investigation Status",
    ]
    ws_twm.append(twm_headers)
    _style_header_row(ws_twm, row_idx=1, max_col=len(twm_headers), freeze=True)

    twm_rows_count = 0
    for f in findings:
        twm = f.three_way_match_json
        if not twm or not twm.get("discrepancies"):
            continue
        po = twm.get("purchase_order") or {}
        grn = twm.get("grn") or {}
        inv = twm.get("invoice") or {}
        disc_text = " | ".join(f"{d.get('rule')}: {d.get('message')}" for d in twm.get("discrepancies", []))
        r = ws_twm.max_row + 1
        ws_twm.append([
            f.transaction_id,
            f.invoice_no or "",
            f.po_reference or "",
            f.grn_reference or "",
            inv.get("vendor") or "",
            po.get("vendor") or "",
            po.get("quantity"),
            grn.get("quantity_received"),
            inv.get("quantity"),
            f"=IF(AND(ISNUMBER(I{r}),ISNUMBER(H{r})),I{r}-H{r},0)",
            po.get("unit_price"),
            inv.get("unit_price"),
            f"=IF(AND(ISNUMBER(K{r}),K{r}>0,ISNUMBER(L{r})),(L{r}-K{r})/K{r},0)",
            f"=IF(AND(ISNUMBER(I{r}),ISNUMBER(K{r}),ISNUMBER(L{r})),(L{r}-K{r})*I{r},0)",
            float(f.amount or 0.0),
            twm.get("status") or "",
            disc_text,
            f.investigation_status,
        ])
        twm_rows_count += 1
        for qty_col in (7, 8, 9, 10):
            ws_twm.cell(row=r, column=qty_col).number_format = FMT_DEC
        for cur_col in (11, 12, 14, 15):
            ws_twm.cell(row=r, column=cur_col).number_format = FMT_CURRENCY
        ws_twm.cell(row=r, column=13).number_format = FMT_PCT
        # Highlight formula variance columns (J, M, N)
        for vcol in (10, 13, 14):
            vc = ws_twm.cell(row=r, column=vcol)
            vc.fill = VARIANCE_FILL
            vc.font = VARIANCE_FONT

    twm_data_end = max(2, 1 + twm_rows_count)
    if twm_rows_count > 0:
        _style_data_range(ws_twm, 2, twm_data_end, len(twm_headers))
        tot_r = twm_data_end + 1
        ws_twm.append([
            "TOTALS",
            f"=COUNTA(A2:A{twm_data_end})&\" Mismatches\"",
            "", "", "", "",
            f"=SUM(G2:G{twm_data_end})",
            f"=SUM(H2:H{twm_data_end})",
            f"=SUM(I2:I{twm_data_end})",
            f"=SUM(J2:J{twm_data_end})",
            "", "",
            f"=IFERROR(AVERAGE(M2:M{twm_data_end}),0)",
            f"=SUM(N2:N{twm_data_end})",
            f"=SUM(O2:O{twm_data_end})",
            "", "", "",
        ])
        _style_total_row(ws_twm, tot_r, len(twm_headers))
        for qty_col in (7, 8, 9, 10):
            ws_twm.cell(row=tot_r, column=qty_col).number_format = FMT_DEC
        ws_twm.cell(row=tot_r, column=13).number_format = FMT_PCT
        ws_twm.cell(row=tot_r, column=14).number_format = FMT_CURRENCY
        ws_twm.cell(row=tot_r, column=15).number_format = FMT_CURRENCY

    _apply_autofilter(ws_twm, 1, twm_data_end, len(twm_headers))
    ws_twm.conditional_formatting.add(
        f"N2:N{twm_data_end}",
        CellIsRule(operator="greaterThan", formula=["0.01"], fill=HIGH_FILL, font=Font(color="991B1B", bold=True)),
    )
    _auto_fit(ws_twm)

    # ==================================================================
    # Populate Tab 2: Control Totals & Stats
    # ==================================================================
    ws_ctrl.append(["LedgerPulse Data Integrity & Control Totals"])
    ws_ctrl.merge_cells("A1:I1")
    ws_ctrl["A1"].fill = TITLE_FILL
    ws_ctrl["A1"].font = TITLE_FONT
    ws_ctrl.row_dimensions[1].height = 28

    _style_section_banner(ws_ctrl, 3, "1. Dataset Control Totals (DuckDB Vectorized Integrity)", 9)
    ctrl_headers = [
        "Dataset Name",
        "Dataset Type",
        "Record Count",
        "Net Amount ($)",
        "Absolute Value ($)",
        "Debit Total ($)",
        "Credit Total ($)",
        "Null Key Count",
        "SHA-256 Hash",
    ]
    ws_ctrl.append(ctrl_headers)
    _style_header_row(ws_ctrl, row_idx=4, max_col=9, freeze=False)
    ws_ctrl.freeze_panes = "A5"

    integrity_by_ds = {rep.get("dataset_id"): rep for rep in (integrity_reports or [])}
    ctrl_start = 5
    for ds in datasets:
        rep = integrity_by_ds.get(ds.id) or {}
        ct = rep.get("control_totals") or {}
        rec_cnt = ct.get("record_count", ds.row_count)
        net_amt = ct.get("net_amount", 0.0)
        abs_amt = ct.get("absolute_amount", 0.0)
        debit_tot = ct.get("debit_total", 0.0)
        credit_tot = ct.get("credit_total", 0.0)
        null_keys = ct.get("null_key_count", (ds.diagnostics_json or {}).get("null_primary_keys", 0))
        ws_ctrl.append([
            ds.filename,
            ds.dataset_type,
            int(rec_cnt or 0),
            float(net_amt or 0.0),
            float(abs_amt or 0.0),
            float(debit_tot or 0.0),
            float(credit_tot or 0.0),
            int(null_keys or 0),
            ds.sha256_hash,
        ])
        r = ws_ctrl.max_row
        ws_ctrl.cell(row=r, column=3).number_format = FMT_INT
        for c_idx in (4, 5, 6, 7):
            ws_ctrl.cell(row=r, column=c_idx).number_format = FMT_CURRENCY
        ws_ctrl.cell(row=r, column=8).number_format = FMT_INT
        ws_ctrl.cell(row=r, column=9).font = MONO_FONT

    ctrl_end = max(ctrl_start, ws_ctrl.max_row)
    if datasets:
        _style_data_range(ws_ctrl, ctrl_start, ctrl_end, 9)
        tot_r = ctrl_end + 1
        ws_ctrl.append([
            "ALL DATASETS TOTAL",
            "",
            f"=SUM(C{ctrl_start}:C{ctrl_end})",
            f"=SUM(D{ctrl_start}:D{ctrl_end})",
            f"=SUM(E{ctrl_start}:E{ctrl_end})",
            f"=SUM(F{ctrl_start}:F{ctrl_end})",
            f"=SUM(G{ctrl_start}:G{ctrl_end})",
            f"=SUM(H{ctrl_start}:H{ctrl_end})",
            "",
        ])
        _style_total_row(ws_ctrl, tot_r, 9)
        ws_ctrl.cell(row=tot_r, column=3).number_format = FMT_INT
        for c_idx in (4, 5, 6, 7):
            ws_ctrl.cell(row=tot_r, column=c_idx).number_format = FMT_CURRENCY
        ws_ctrl.cell(row=tot_r, column=8).number_format = FMT_INT

    ws_ctrl.append([])
    stats_banner_row = ws_ctrl.max_row + 1
    _style_section_banner(ws_ctrl, stats_banner_row, "2. Numeric & Date Field Statistics (CaseWare IDEA Profile)", 13)
    stat_headers = [
        "Dataset Name",
        "Column Name",
        "Canonical Field",
        "Field Type",
        "Min / Earliest",
        "Max / Latest",
        "Average",
        "Sum",
        "Std Dev",
        "Zero Count",
        "Negative Count",
        "Null Count",
        "Unique Count",
    ]
    ws_ctrl.append(stat_headers)
    stat_hdr_row = ws_ctrl.max_row
    _style_header_row(ws_ctrl, row_idx=stat_hdr_row, max_col=13, freeze=False)

    stat_start = stat_hdr_row + 1
    for rep in (integrity_reports or []):
        ds_name = rep.get("filename", "")
        for fs in rep.get("field_statistics", []):
            is_num = fs.get("field_type") == "numeric"
            ws_ctrl.append([
                ds_name,
                fs.get("column_name"),
                fs.get("canonical_field") or "-",
                fs.get("field_type"),
                fs.get("min") if is_num else (fs.get("earliest_date") or "-"),
                fs.get("max") if is_num else (fs.get("latest_date") or "-"),
                fs.get("avg"),
                fs.get("sum"),
                fs.get("std_dev"),
                int(fs.get("zero_count") or 0),
                int(fs.get("negative_count") or 0),
                int(fs.get("null_count") or 0),
                int(fs.get("unique_count") or 0),
            ])
            r = ws_ctrl.max_row
            if is_num:
                for c_idx in (5, 6, 7, 8, 9):
                    ws_ctrl.cell(row=r, column=c_idx).number_format = FMT_DEC
            for c_idx in (10, 11, 12, 13):
                ws_ctrl.cell(row=r, column=c_idx).number_format = FMT_INT
            if int(fs.get("negative_count") or 0) > 0:
                ws_ctrl.cell(row=r, column=11).fill = MED_FILL
            if int(fs.get("null_count") or 0) > 0:
                ws_ctrl.cell(row=r, column=12).fill = HIGH_FILL

    if ws_ctrl.max_row >= stat_start:
        _style_data_range(ws_ctrl, stat_start, ws_ctrl.max_row, 13)
    _auto_fit(ws_ctrl)

    # ==================================================================
    # Populate Tab 5: Gap & Fuzzy Results
    # ==================================================================
    ws_idea.append(["LedgerPulse IDEA 10 Sequence Gap, Fuzzy Duplicate & RSF Results"])
    ws_idea.merge_cells("A1:I1")
    ws_idea["A1"].fill = TITLE_FILL
    ws_idea["A1"].font = TITLE_FONT
    ws_idea.row_dimensions[1].height = 28

    # Section 1: Gaps
    _style_section_banner(ws_idea, 3, "1. Sequence Gap Detection (Missing Document Ranges)", 8)
    ws_idea.append(["Column", "Start Gap", "End Gap", "Missing Count", "Previous Key", "Next Key", "Boundary Tx ID", "Sample Missing"])
    _style_header_row(ws_idea, row_idx=4, max_col=8, freeze=False)
    ws_idea.freeze_panes = "A5"

    gaps = summary.get("gaps") or []
    gap_start = 5
    for g in gaps:
        ws_idea.append([
            g.get("column", ""),
            g.get("start_gap"),
            g.get("end_gap"),
            int(g.get("missing_count") or 0),
            g.get("prev_key", ""),
            g.get("next_key", ""),
            g.get("boundary_tx_id", ""),
            ", ".join(str(x) for x in (g.get("sample_missing") or [])),
        ])
        r = ws_idea.max_row
        ws_idea.cell(row=r, column=2).number_format = FMT_INT
        ws_idea.cell(row=r, column=3).number_format = FMT_INT
        ws_idea.cell(row=r, column=4).number_format = FMT_INT
    if gaps:
        gap_end = ws_idea.max_row
        _style_data_range(ws_idea, gap_start, gap_end, 8)
        ws_idea.append(["TOTAL MISSING", "", "", f"=SUM(D{gap_start}:D{gap_end})", "", "", "", ""])
        _style_total_row(ws_idea, ws_idea.max_row, 8)
        ws_idea.cell(row=ws_idea.max_row, column=4).number_format = FMT_INT
    else:
        ws_idea.append(["No sequence gaps detected", "", "", 0, "", "", "", ""])

    ws_idea.append([])
    # Section 2: Fuzzy Duplicates
    fuzzy_banner = ws_idea.max_row + 1
    _style_section_banner(ws_idea, fuzzy_banner, "2. Fuzzy Duplicate Clusters (Levenshtein & Jaro-Winkler)", 9)
    ws_idea.append([
        "Pair Transactions",
        "Overall Similarity",
        "Vendor Similarity",
        "Invoice Similarity",
        "Vendor Levenshtein",
        "Invoice Levenshtein",
        "Vendors",
        "Invoices",
        "Amounts ($)",
    ])
    _style_header_row(ws_idea, row_idx=ws_idea.max_row, max_col=9, freeze=False)
    fuzzy_start = ws_idea.max_row + 1
    fuzzy_clusters = summary.get("fuzzy_clusters") or []
    for fc in fuzzy_clusters:
        ws_idea.append([
            " <-> ".join(fc.get("pair_transactions") or []),
            float(fc.get("similarity_score") or 0.0),
            float(fc.get("vendor_similarity") or 0.0),
            float(fc.get("invoice_similarity") or 0.0),
            int(fc.get("vendor_levenshtein") or 0),
            int(fc.get("invoice_levenshtein") or 0),
            " | ".join(fc.get("vendors") or []),
            " | ".join(fc.get("invoices") or []),
            " | ".join(f"${float(a):,.2f}" for a in (fc.get("amounts") or [])),
        ])
        r = ws_idea.max_row
        for c_idx in (2, 3, 4):
            ws_idea.cell(row=r, column=c_idx).number_format = FMT_PCT
    if fuzzy_clusters:
        _style_data_range(ws_idea, fuzzy_start, ws_idea.max_row, 9)
    else:
        ws_idea.append(["No fuzzy duplicate clusters flagged", "", "", "", "", "", "", "", ""])

    ws_idea.append([])
    # Section 3: Relative Size Factor (RSF)
    rsf_banner = ws_idea.max_row + 1
    _style_section_banner(ws_idea, rsf_banner, "3. Relative Size Factor (RSF) Vendor Outlier Analysis", 9)
    ws_idea.append([
        "Vendor",
        "Max 1 Tx ID",
        "Max 1 Amount ($)",
        "Max 2 Tx ID",
        "Max 2 Amount ($)",
        "RSF Multiple",
        "Tx Count",
        "Vendor Total ($)",
        "Flagged",
    ])
    _style_header_row(ws_idea, row_idx=ws_idea.max_row, max_col=9, freeze=False)
    rsf_start = ws_idea.max_row + 1
    rsf_vendors = summary.get("rsf_vendors") or []
    for rv in rsf_vendors:
        ws_idea.append([
            rv.get("vendor", ""),
            rv.get("max1_tx_id", ""),
            float(rv.get("max_1") or 0.0),
            rv.get("max2_tx_id", ""),
            float(rv.get("max_2") or 0.0),
            float(rv.get("rsf") or 0.0),
            int(rv.get("tx_count") or 0),
            float(rv.get("vendor_total") or 0.0),
            "YES" if rv.get("flagged") else "NO",
        ])
        r = ws_idea.max_row
        ws_idea.cell(row=r, column=3).number_format = FMT_CURRENCY
        ws_idea.cell(row=r, column=5).number_format = FMT_CURRENCY
        ws_idea.cell(row=r, column=6).number_format = "0.00\"x\""
        ws_idea.cell(row=r, column=7).number_format = FMT_INT
        ws_idea.cell(row=r, column=8).number_format = FMT_CURRENCY
        if rv.get("flagged"):
            ws_idea.cell(row=r, column=9).fill = HIGH_FILL
    if rsf_vendors:
        _style_data_range(ws_idea, rsf_start, ws_idea.max_row, 9)
    else:
        ws_idea.append(["No RSF vendor outliers detected", "", "", "", "", "", "", "", ""])
    _auto_fit(ws_idea)

    # ==================================================================
    # Populate Tab 6: Audit Log Trail
    # ==================================================================
    log_headers = ["Log ID", "Timestamp (UTC)", "Action", "Actor", "Transaction ID", "Details"]
    ws_log.append(log_headers)
    _style_header_row(ws_log, row_idx=1, max_col=len(log_headers), freeze=True)
    for log in logs:
        details_str = json.dumps(log.details_json, default=str) if isinstance(log.details_json, dict) else str(log.details_json)
        ws_log.append([
            log.id,
            log.created_at.isoformat() if log.created_at else "",
            log.action,
            log.actor,
            log.transaction_id or "",
            details_str,
        ])
        ws_log.cell(row=ws_log.max_row, column=1).number_format = FMT_INT
    if logs:
        _style_data_range(ws_log, 2, ws_log.max_row, len(log_headers))
    _apply_autofilter(ws_log, 1, ws_log.max_row, len(log_headers))
    _auto_fit(ws_log, max_width=65)

    # ==================================================================
    # Populate Tab 1: Executive Summary (Live COUNTIF/SUMIF/AVERAGE + Charts)
    # ==================================================================
    ws_exec.append(["LedgerPulse Substantive Audit Working Paper — Executive Summary", "", "", ""])
    ws_exec.merge_cells("A1:D1")
    ws_exec["A1"].fill = TITLE_FILL
    ws_exec["A1"].font = TITLE_FONT
    ws_exec.row_dimensions[1].height = 30

    meta_rows = [
        ("Engagement Name", audit.name),
        ("Client Entity", audit.client_name),
        ("Financial Year", audit.financial_year),
        ("Audit Engagement ID", audit.id),
        ("Workflow Status", audit.status.upper()),
        ("Last CAAT Execution (UTC)", summary.get("last_run_at", "N/A")),
        ("Working Paper Generated (UTC)", datetime.now(timezone.utc).isoformat()),
    ]
    for label, val in meta_rows:
        ws_exec.append([label, val])
        r = ws_exec.max_row
        ws_exec.cell(row=r, column=1).font = BOLD_FONT
        ws_exec.cell(row=r, column=1).fill = ZEBRA_FILL
        ws_exec.cell(row=r, column=1).border = CELL_BORDER
        ws_exec.cell(row=r, column=2).font = BODY_FONT
        ws_exec.cell(row=r, column=2).border = CELL_BORDER

    ws_exec.append([])
    kpi_banner = ws_exec.max_row + 1
    _style_section_banner(ws_exec, kpi_banner, "Formula-Driven Executive KPIs (Linked to Detail Tabs)", 4)
    ws_exec.append(["KPI Metric", "Formula / Value", "Unit", "Audit Reference"])
    _style_header_row(ws_exec, row_idx=ws_exec.max_row, max_col=4, freeze=False)

    caat_ref_end = max(2, ws_caat.max_row)
    twm_ref_end = max(2, twm_data_end)
    kpi_rows = [
        ("Total Audited Population", int(summary.get("total_audited", 0)), FMT_INT, "Full Ledger Population"),
        ("Total Flagged Exceptions", f"=COUNTIF('CAAT Exceptions'!H2:H{caat_ref_end},\"<>\")", FMT_INT, "CAAT Exceptions!H"),
        ("High Risk Exceptions (60-100)", f"=COUNTIF('CAAT Exceptions'!H2:H{caat_ref_end},\"High\")", FMT_INT, "CAAT Exceptions!H"),
        ("Medium Risk Exceptions (30-59)", f"=COUNTIF('CAAT Exceptions'!H2:H{caat_ref_end},\"Medium\")", FMT_INT, "CAAT Exceptions!H"),
        ("Low Risk Exceptions (0-29)", f"=COUNTIF('CAAT Exceptions'!H2:H{caat_ref_end},\"Low\")", FMT_INT, "CAAT Exceptions!H"),
        ("Total Flagged Exposure ($)", f"=SUMIF('CAAT Exceptions'!H2:H{caat_ref_end},\"<>\",'CAAT Exceptions'!F2:F{caat_ref_end})", FMT_CURRENCY, "CAAT Exceptions!F"),
        ("High Risk Exposure ($)", f"=SUMIF('CAAT Exceptions'!H2:H{caat_ref_end},\"High\",'CAAT Exceptions'!F2:F{caat_ref_end})", FMT_CURRENCY, "CAAT Exceptions!F"),
        ("Average Exception Risk Score", f"=IFERROR(AVERAGE('CAAT Exceptions'!G2:G{caat_ref_end}),0)", FMT_DEC, "CAAT Exceptions!G"),
        ("Average Flagged Amount ($)", f"=IFERROR(AVERAGE('CAAT Exceptions'!F2:F{caat_ref_end}),0)", FMT_CURRENCY, "CAAT Exceptions!F"),
        ("Open / Escalated Exceptions", f"=COUNTIF('CAAT Exceptions'!L2:L{caat_ref_end},\"Open\")+COUNTIF('CAAT Exceptions'!L2:L{caat_ref_end},\"Escalated\")", FMT_INT, "CAAT Exceptions!L"),
        ("Three-Way Match Discrepancies", f"=COUNTIF('Three-Way Match'!A2:A{twm_ref_end},\"<>\")", FMT_INT, "Three-Way Match!A"),
        ("Three-Way Extended Price Variance ($)", f"=SUM('Three-Way Match'!N2:N{twm_ref_end})", FMT_CURRENCY, "Three-Way Match!N"),
    ]
    kpi_start = ws_exec.max_row + 1
    for label, val, num_fmt, ref_note in kpi_rows:
        unit = "$" if num_fmt == FMT_CURRENCY else ("Score" if "Score" in label else "Count")
        ws_exec.append([label, val, unit, ref_note])
        r = ws_exec.max_row
        ws_exec.cell(row=r, column=1).font = BOLD_FONT
        ws_exec.cell(row=r, column=2).number_format = num_fmt
        ws_exec.cell(row=r, column=2).font = BOLD_FONT
    _style_data_range(ws_exec, kpi_start, ws_exec.max_row, 4)

    # Risk Severity Summary Matrix (Chart Source Range)
    ws_exec.append([])
    sev_banner = ws_exec.max_row + 1
    _style_section_banner(ws_exec, sev_banner, "Risk Severity Distribution Matrix (Formula-Backed Chart Source)", 4)
    ws_exec.append(["Severity Band", "Exception Count", "Exposure ($)", "Average Risk Score"])
    sev_hdr_row = ws_exec.max_row
    _style_header_row(ws_exec, row_idx=sev_hdr_row, max_col=4, freeze=False)

    sev_start = sev_hdr_row + 1
    for band in ("High", "Medium", "Low"):
        ws_exec.append([
            band,
            f"=COUNTIF('CAAT Exceptions'!H2:H{caat_ref_end},\"{band}\")",
            f"=SUMIF('CAAT Exceptions'!H2:H{caat_ref_end},\"{band}\",'CAAT Exceptions'!F2:F{caat_ref_end})",
            f"=IFERROR(AVERAGEIF('CAAT Exceptions'!H2:H{caat_ref_end},\"{band}\",'CAAT Exceptions'!G2:G{caat_ref_end}),0)",
        ])
        r = ws_exec.max_row
        ws_exec.cell(row=r, column=2).number_format = FMT_INT
        ws_exec.cell(row=r, column=3).number_format = FMT_CURRENCY
        ws_exec.cell(row=r, column=4).number_format = FMT_DEC
    sev_end = ws_exec.max_row
    _style_data_range(ws_exec, sev_start, sev_end, 4)

    # Source Datasets (SHA-256 Traceability)
    ws_exec.append([])
    ds_banner = ws_exec.max_row + 1
    _style_section_banner(ws_exec, ds_banner, "Source Evidence Cryptographic Traceability (SHA-256)", 4)
    ws_exec.append(["Dataset Type", "Filename", "Row Count", "SHA-256 Hash"])
    _style_header_row(ws_exec, row_idx=ws_exec.max_row, max_col=4, freeze=False)
    ds_start = ws_exec.max_row + 1
    for d in datasets:
        ws_exec.append([d.dataset_type, d.filename, int(d.row_count or 0), d.sha256_hash])
        r = ws_exec.max_row
        ws_exec.cell(row=r, column=3).number_format = FMT_INT
        ws_exec.cell(row=r, column=4).font = MONO_FONT
    if datasets:
        _style_data_range(ws_exec, ds_start, ws_exec.max_row, 4)

    # Benford First-Digit Table (if available)
    benford_digits = benford.get("digits") or []
    ben_hdr_row = None
    ben_end_row = None
    if benford_digits:
        ws_exec.append([])
        ben_banner = ws_exec.max_row + 1
        _style_section_banner(
            ws_exec,
            ben_banner,
            f"Benford's Law 1st-Digit Summary (Status: {benford.get('conformity_status', 'N/A')} | Chi-Sq: {benford.get('chi_square', 'N/A')} | MAD: {benford.get('mad', 'N/A')})",
            4,
        )
        ws_exec.append(["Digit", "Observed %", "Expected %", "Observed Count"])
        ben_hdr_row = ws_exec.max_row
        _style_header_row(ws_exec, row_idx=ben_hdr_row, max_col=4, freeze=False)
        for item in benford_digits:
            ws_exec.append([
                str(item.get("digit")),
                float(item.get("observed_pct") or 0.0) / 100.0,
                float(item.get("expected_pct") or 0.0) / 100.0,
                int(item.get("observed_count") or 0),
            ])
            r = ws_exec.max_row
            ws_exec.cell(row=r, column=2).number_format = FMT_PCT
            ws_exec.cell(row=r, column=3).number_format = FMT_PCT
            ws_exec.cell(row=r, column=4).number_format = FMT_INT
        ben_end_row = ws_exec.max_row
        _style_data_range(ws_exec, ben_hdr_row + 1, ben_end_row, 4)

    # Embedded Charts on Executive Summary (Column F onwards)
    pie = PieChart()
    pie.title = "Exceptions by Severity Band"
    pie.style = 10
    pie.width = 13
    pie.height = 8
    pie_data = Reference(ws_exec, min_col=2, min_row=sev_hdr_row, max_row=sev_end)
    pie_cats = Reference(ws_exec, min_col=1, min_row=sev_start, max_row=sev_end)
    pie.add_data(pie_data, titles_from_data=True)
    pie.set_categories(pie_cats)
    ws_exec.add_chart(pie, "F3")

    bar_exp = BarChart()
    bar_exp.type = "col"
    bar_exp.style = 10
    bar_exp.title = "Risk Exposure ($) by Severity"
    bar_exp.y_axis.title = "USD ($)"
    bar_exp.width = 13
    bar_exp.height = 8
    exp_data = Reference(ws_exec, min_col=3, min_row=sev_hdr_row, max_row=sev_end)
    bar_exp.add_data(exp_data, titles_from_data=True)
    bar_exp.set_categories(pie_cats)
    ws_exec.add_chart(bar_exp, "F19")

    if ben_hdr_row and ben_end_row:
        bar_ben = BarChart()
        bar_ben.type = "col"
        bar_ben.grouping = "clustered"
        bar_ben.style = 10
        bar_ben.title = "Benford's Law: Observed % vs Expected %"
        bar_ben.width = 13
        bar_ben.height = 8
        ben_data = Reference(ws_exec, min_col=2, max_col=3, min_row=ben_hdr_row, max_row=ben_end_row)
        ben_cats = Reference(ws_exec, min_col=1, min_row=ben_hdr_row + 1, max_row=ben_end_row)
        bar_ben.add_data(ben_data, titles_from_data=True)
        bar_ben.set_categories(ben_cats)
        ws_exec.add_chart(bar_ben, "F35")

    _auto_fit(ws_exec, min_width=16, max_width=52)
    ws_exec.column_dimensions["D"].width = 66

    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
