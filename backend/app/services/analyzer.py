from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timezone
import time
from typing import Any
import uuid

import duckdb
import polars as pl
from sqlalchemy import delete, insert, select
from sqlalchemy.orm import Session

from app.caats import get_default_rules
from app.caats.base import RuleFinding
from app.models.db import Audit, AuditLog, AuditRun, Dataset, TransactionFinding
from app.reconciler import ThreeWayReconciler
from app.services.ingestion import load_dataframe_from_path
from app.services.normalizer import build_normalized_dataframe, register_norm_table


def compute_severity(risk_score: int) -> str:
    if risk_score >= 60:
        return "High"
    if risk_score >= 30:
        return "Medium"
    return "Low"


def _load_category_dataframe(
    datasets: list[Dataset],
    default_id_prefix: str,
) -> tuple[pl.DataFrame, list[dict[str, Any]], list[str]]:
    frames: list[pl.DataFrame] = []
    all_raw_dicts: list[dict[str, Any]] = []
    row_dataset_ids: list[str] = []
    offset = 0
    for ds in datasets:
        mapping = ds.confirmed_mapping_json or {
            k: v.get("source_column") for k, v in (ds.inferred_mapping_json or {}).items()
        }
        df_raw = load_dataframe_from_path(ds.file_path)
        norm_df, raw_dicts = build_normalized_dataframe(
            df_raw,
            mapping,
            default_id_prefix=default_id_prefix,
            row_offset=offset,
        )
        if norm_df.height > 0:
            frames.append(norm_df)
            all_raw_dicts.extend(raw_dicts)
            row_dataset_ids.extend([ds.id] * norm_df.height)
            offset += norm_df.height
    if not frames:
        empty_df, _ = build_normalized_dataframe(pl.DataFrame(), {}, default_id_prefix=default_id_prefix)
        return empty_df, [], []
    combined = frames[0] if len(frames) == 1 else pl.concat(frames, how="vertical")
    return combined, all_raw_dicts, row_dataset_ids


def run_audit_analysis(session: Session, audit: Audit, actor: str = "Lead Auditor") -> dict[str, Any]:
    """Load confirmed datasets across all files per category, execute DuckDB CAATs & 3-way matching, score, and persist findings."""
    ds_result = session.execute(select(Dataset).where(Dataset.audit_id == audit.id).order_by(Dataset.uploaded_at))
    all_datasets = list(ds_result.scalars().all())
    # Analyze source datasets (excluding child extractions so extracted subsets aren't double-counted)
    datasets = [d for d in all_datasets if not d.parent_dataset_id] or all_datasets

    tx_datasets = [d for d in datasets if d.dataset_type == "transactions"]
    if not tx_datasets:
        raise ValueError("No transactions/invoices dataset has been uploaded for this audit.")

    po_datasets = [d for d in datasets if d.dataset_type == "purchase_orders"]
    grn_datasets = [d for d in datasets if d.dataset_type == "grns"]

    tx_norm_df, raw_tx_dicts, row_dataset_ids = _load_category_dataframe(tx_datasets, default_id_prefix="TX")
    if tx_norm_df.height == 0:
        raise ValueError("Uploaded transactions/invoices dataset(s) contain 0 rows.")

    params = dict(audit.config_json or {})
    gap_col = str(params.get("gap_sequence_column") or "invoice_no").strip()
    if gap_col and gap_col not in tx_norm_df.columns:
        tx_norm_df = tx_norm_df.with_columns(
            pl.Series(
                "gap_seq_raw",
                [str(r.get(gap_col)) if r.get(gap_col) is not None else "" for r in raw_tx_dicts],
            )
        )

    conn = duckdb.connect(":memory:")
    try:
        register_norm_table(conn, "tx_norm", tx_norm_df)
        import pandas as pd

        if "gap_seq_raw" in tx_norm_df.columns:
            gap_pdf = tx_norm_df.select(["row_index", "gap_seq_raw"]).to_dict(as_series=False)
            conn.register("_gap_seq_src", pd.DataFrame(gap_pdf))
            conn.execute(
                """
                ALTER TABLE tx_norm ADD COLUMN gap_seq_raw VARCHAR;
                UPDATE tx_norm SET gap_seq_raw = g.gap_seq_raw
                FROM _gap_seq_src g
                WHERE tx_norm.row_index = g.row_index;
                """
            )

        # Attach optional Journal Entry columns (debit_account, credit_account, entry_type) when present in raw records
        def _pick_raw_field(raw: dict[str, Any], candidates: tuple[str, ...]) -> str:
            low_map = {str(k).strip().lower(): v for k, v in raw.items()}
            for c in candidates:
                if c in low_map and low_map[c] is not None:
                    return str(low_map[c]).strip()
            return ""

        if raw_tx_dicts:
            je_rows = [
                {
                    "row_index": i,
                    "debit_account": _pick_raw_field(r, ("debit_account", "dr_account", "debit_acct", "gl_debit")),
                    "credit_account": _pick_raw_field(r, ("credit_account", "cr_account", "credit_acct", "gl_credit")),
                    "entry_type": _pick_raw_field(r, ("entry_type", "journal_type", "posting_type", "source", "je_type")),
                }
                for i, r in enumerate(raw_tx_dicts)
            ]
            conn.register("_je_cols_src", pd.DataFrame(je_rows))
            conn.execute(
                """
                ALTER TABLE tx_norm ADD COLUMN debit_account VARCHAR;
                ALTER TABLE tx_norm ADD COLUMN credit_account VARCHAR;
                ALTER TABLE tx_norm ADD COLUMN entry_type VARCHAR;
                UPDATE tx_norm
                SET debit_account = j.debit_account,
                    credit_account = j.credit_account,
                    entry_type = j.entry_type
                FROM _je_cols_src j
                WHERE tx_norm.row_index = j.row_index;
                """
            )

        po_table_name: str | None = None
        if po_datasets:
            po_norm_df, _, _ = _load_category_dataframe(po_datasets, default_id_prefix="PO")
            if po_norm_df.height > 0:
                register_norm_table(conn, "po_norm", po_norm_df)
                po_table_name = "po_norm"

        grn_table_name: str | None = None
        if grn_datasets:
            grn_norm_df, _, _ = _load_category_dataframe(grn_datasets, default_id_prefix="GRN")
            if grn_norm_df.height > 0:
                register_norm_table(conn, "grn_norm", grn_norm_df)
                grn_table_name = "grn_norm"

        findings_by_row: dict[int, list[RuleFinding]] = defaultdict(list)
        rule_counts: dict[str, int] = defaultdict(int)
        rules_executed: list[dict[str, Any]] = []
        benford_meta: dict[str, Any] = {}
        benford_first_two_meta: dict[str, Any] = {}
        gaps_meta: list[dict[str, Any]] = []
        gap_summary: dict[str, Any] = {}
        stratification_meta: list[dict[str, Any]] = []
        aging_meta: list[dict[str, Any]] = []
        aging_as_of_date: str | None = None
        rsf_vendors_meta: list[dict[str, Any]] = []
        fuzzy_clusters_meta: list[dict[str, Any]] = []
        rare_pairs_meta: list[dict[str, Any]] = []
        cutoff_timeline_meta: list[dict[str, Any]] = []
        p99_threshold = 0.0

        for rule in get_default_rules():
            t0 = time.perf_counter()
            res = rule.execute(conn, "tx_norm", params)
            dur_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            rules_executed.append(
                {
                    "rule_id": rule.rule_id,
                    "rule_name": rule.rule_name,
                    "finding_count": len(res.findings),
                    "duration_ms": dur_ms,
                }
            )
            if "benford" in res.metadata:
                benford_meta = res.metadata["benford"]
            if "benford_first_two" in res.metadata:
                benford_first_two_meta = res.metadata["benford_first_two"]
            if "gaps" in res.metadata:
                gaps_meta = res.metadata["gaps"]
                gap_summary = {
                    "gap_column": res.metadata.get("gap_column"),
                    "gap_range_count": res.metadata.get("gap_range_count", 0),
                    "total_missing": res.metadata.get("total_missing", 0),
                }
            if "stratification" in res.metadata:
                stratification_meta = res.metadata["stratification"]
            if "aging" in res.metadata:
                aging_meta = res.metadata["aging"]
                aging_as_of_date = res.metadata.get("aging_as_of_date")
            if "rsf_vendors" in res.metadata:
                rsf_vendors_meta = res.metadata["rsf_vendors"]
            if "fuzzy_clusters" in res.metadata:
                fuzzy_clusters_meta = res.metadata["fuzzy_clusters"]
            if "rare_pairs" in res.metadata:
                rare_pairs_meta = res.metadata["rare_pairs"]
            if "cutoff_timeline" in res.metadata:
                cutoff_timeline_meta = res.metadata["cutoff_timeline"]
            if "p99_threshold" in res.metadata:
                p99_threshold = float(res.metadata["p99_threshold"])
            for f in res.findings:
                findings_by_row[f.row_index].append(f)
                rule_counts[f.rule_id] += 1

        reconciler = ThreeWayReconciler()
        tol = float(params.get("price_variance_tolerance", 0.01))
        t0_twm = time.perf_counter()
        twm_findings, twm_cards = reconciler.execute(
            conn=conn,
            tx_table="tx_norm",
            po_table=po_table_name,
            grn_table=grn_table_name,
            price_variance_tolerance=tol,
        )
        rules_executed.append(
            {
                "rule_id": reconciler.rule_id,
                "rule_name": reconciler.rule_name,
                "finding_count": len(twm_findings),
                "duration_ms": round((time.perf_counter() - t0_twm) * 1000.0, 2),
            }
        )
        for f in twm_findings:
            findings_by_row[f.row_index].append(f)
            rule_counts[f.rule_id] += 1
    finally:
        conn.close()

    # Clear previous findings for this audit
    session.execute(delete(TransactionFinding).where(TransactionFinding.audit_id == audit.id))

    now = datetime.now(timezone.utc)
    tx_rows = tx_norm_df.to_dicts()
    finding_payloads: list[dict[str, Any]] = []

    high_count = 0
    medium_count = 0
    low_count = 0
    exception_count = 0
    total_amount = 0.0
    flagged_exposure = 0.0
    twm_discrepancy_count = len(twm_findings)

    for row in tx_rows:
        idx = int(row["row_index"])
        amt = float(row["amount"] or 0.0)
        total_amount += abs(amt)

        row_findings = findings_by_row.get(idx, [])
        raw_score = sum(f.points for f in row_findings)
        risk_score = min(100, raw_score)
        severity = compute_severity(risk_score)

        if severity == "High":
            high_count += 1
        elif severity == "Medium":
            medium_count += 1
        else:
            low_count += 1

        triggered_rules: list[str] = []
        breakdown: list[dict[str, Any]] = []
        for f in row_findings:
            if f.rule_id not in triggered_rules:
                triggered_rules.append(f.rule_id)
            breakdown.append(
                {
                    "rule_id": f.rule_id,
                    "label": f.rule_name,
                    "points": f.points,
                    "evidence": f.evidence,
                    "details": f.details,
                }
            )

        if triggered_rules:
            exception_count += 1
        if risk_score >= 30:
            flagged_exposure += abs(amt)

        finding_payloads.append(
            {
                "id": str(uuid.uuid4()),
                "audit_id": audit.id,
                "dataset_id": row_dataset_ids[idx] if idx < len(row_dataset_ids) else tx_datasets[0].id,
                "row_index": idx,
                "transaction_id": row["transaction_id"],
                "tx_date": row["tx_date_str"],
                "amount": amt,
                "vendor_id": row["vendor_id"] or None,
                "vendor_name": row["vendor_name"] or None,
                "invoice_no": row["invoice_no"] or None,
                "po_reference": row["po_reference"] or None,
                "grn_reference": row["grn_reference"] or None,
                "unit_price": row["unit_price"],
                "quantity": row["quantity"],
                "raw_record_json": raw_tx_dicts[idx] if idx < len(raw_tx_dicts) else {},
                "risk_score": risk_score,
                "severity": severity,
                "triggered_rules_json": triggered_rules,
                "score_breakdown_json": breakdown,
                "three_way_match_json": twm_cards.get(idx),
                "investigation_status": "Open",
                "auditor_notes": "",
                "ai_memo": None,
                "ai_memo_model": None,
                "updated_at": now,
            }
        )

    chunk_size = 2000
    for start in range(0, len(finding_payloads), chunk_size):
        session.execute(insert(TransactionFinding), finding_payloads[start : start + chunk_size])

    summary: dict[str, Any] = {
        "total_audited": len(finding_payloads),
        "exception_count": exception_count,
        "high_risk_count": high_count,
        "medium_risk_count": medium_count,
        "low_risk_count": low_count,
        "total_amount_audited": round(total_amount, 2),
        "flagged_amount_exposure": round(flagged_exposure, 2),
        "three_way_discrepancy_count": twm_discrepancy_count,
        "rule_counts": dict(rule_counts),
        "benford": benford_meta,
        "benford_first_two": benford_first_two_meta,
        "gaps": gaps_meta,
        "gap_summary": gap_summary,
        "stratification": stratification_meta,
        "aging": aging_meta,
        "aging_as_of_date": aging_as_of_date,
        "rsf_vendors": rsf_vendors_meta,
        "fuzzy_clusters": fuzzy_clusters_meta,
        "rare_pairs": rare_pairs_meta,
        "cutoff_timeline": cutoff_timeline_meta,
        "rules_executed": rules_executed,
        "p99_threshold": p99_threshold,
        "last_run_at": now.isoformat(),
    }

    audit.summary_json = summary
    audit.status = "completed"
    audit.updated_at = now

    run_record = AuditRun(
        id=str(uuid.uuid4()),
        audit_id=audit.id,
        actor=actor,
        status="completed",
        rules_executed_json=rules_executed,
        config_snapshot_json=params,
        summary_json={
            "total_audited": summary["total_audited"],
            "exception_count": summary["exception_count"],
            "high_risk_count": high_count,
            "medium_risk_count": medium_count,
            "three_way_discrepancy_count": twm_discrepancy_count,
            "rule_counts": dict(rule_counts),
        },
        executed_at=now,
    )
    session.add(run_record)

    session.add(
        AuditLog(
            audit_id=audit.id,
            action="ANALYSIS_EXECUTED",
            actor=actor,
            details_json={
                "run_id": run_record.id,
                "total_audited": summary["total_audited"],
                "exception_count": summary["exception_count"],
                "high_risk_count": high_count,
                "medium_risk_count": medium_count,
                "three_way_discrepancy_count": twm_discrepancy_count,
                "rules_executed": len(rules_executed),
            },
        )
    )
    session.commit()
    return summary
