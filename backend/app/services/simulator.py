from __future__ import annotations

from collections import OrderedDict, defaultdict
import time
from typing import Any

import duckdb
import polars as pl
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.caats.base import BaseRule
from app.caats.idea_rules import FuzzyDuplicateRule, RelativeSizeFactorRule
from app.caats.rules import (
    BenfordLawRule,
    DuplicateInvoiceRule,
    HighValueRoundNumberRule,
    SplitTransactionRule,
    WeekendOffHoursRule,
)
from app.models.db import Audit, Dataset, TransactionFinding
from app.models.schemas import AuditConfig, AuditSimulateRequest
from app.reconciler import ThreeWayReconciler
from app.services.analyzer import _load_category_dataframe, compute_severity
from app.services.normalizer import register_norm_table


_SIM_DF_CACHE: OrderedDict[str, tuple[tuple[tuple[str, str], ...], pl.DataFrame, pl.DataFrame | None, pl.DataFrame | None]] = OrderedDict()
_MAX_CACHE_ENTRIES = 8


def _get_cached_frames(
    audit_id: str,
    tx_datasets: list[Dataset],
    po_datasets: list[Dataset],
    grn_datasets: list[Dataset],
) -> tuple[pl.DataFrame, pl.DataFrame | None, pl.DataFrame | None]:
    sig = tuple(
        (d.id, f"{d.sha256_hash}:{d.mapping_confirmed}")
        for d in [*tx_datasets, *po_datasets, *grn_datasets]
    )
    cached = _SIM_DF_CACHE.get(audit_id)
    if cached and cached[0] == sig:
        _SIM_DF_CACHE.move_to_end(audit_id)
        return cached[1], cached[2], cached[3]

    tx_norm_df, _, _ = _load_category_dataframe(tx_datasets, default_id_prefix="TX")
    po_norm_df: pl.DataFrame | None = None
    if po_datasets:
        po_df, _, _ = _load_category_dataframe(po_datasets, default_id_prefix="PO")
        if po_df.height > 0:
            po_norm_df = po_df
    grn_norm_df: pl.DataFrame | None = None
    if grn_datasets:
        grn_df, _, _ = _load_category_dataframe(grn_datasets, default_id_prefix="GRN")
        if grn_df.height > 0:
            grn_norm_df = grn_df

    _SIM_DF_CACHE[audit_id] = (sig, tx_norm_df, po_norm_df, grn_norm_df)
    if len(_SIM_DF_CACHE) > _MAX_CACHE_ENTRIES:
        _SIM_DF_CACHE.popitem(last=False)
    return tx_norm_df, po_norm_df, grn_norm_df


def _merge_simulation_params(base_config: dict[str, Any], payload: AuditSimulateRequest) -> dict[str, Any]:
    defaults = AuditConfig().model_dump()
    params = {**defaults, **(base_config or {})}

    if payload.split_threshold is not None:
        params["approval_threshold"] = float(payload.split_threshold)
    elif payload.approval_threshold is not None:
        params["approval_threshold"] = float(payload.approval_threshold)

    if payload.split_lower_pct is not None:
        params["split_lower_pct"] = float(payload.split_lower_pct)
    if payload.split_window_hours is not None:
        params["split_window_hours"] = int(payload.split_window_hours)

    if payload.price_tolerance_pct is not None:
        params["price_variance_tolerance"] = float(payload.price_tolerance_pct) / 100.0
    elif payload.price_variance_tolerance is not None:
        params["price_variance_tolerance"] = float(payload.price_variance_tolerance)

    if payload.high_value_percentile is not None:
        hp = float(payload.high_value_percentile)
        params["high_value_percentile"] = hp / 100.0 if hp > 1.0 else hp

    if payload.rsf_threshold is not None:
        params["rsf_threshold"] = float(payload.rsf_threshold)
    if payload.fuzzy_similarity_threshold is not None:
        params["fuzzy_similarity_threshold"] = float(payload.fuzzy_similarity_threshold)
    if payload.off_hours_start is not None:
        params["off_hours_start"] = int(payload.off_hours_start)
    if payload.off_hours_end is not None:
        params["off_hours_end"] = int(payload.off_hours_end)
    if payload.flag_weekends is not None:
        params["flag_weekends"] = bool(payload.flag_weekends)

    return params


def _evaluate_in_duckdb(
    conn: duckdb.DuckDBPyConnection,
    tx_amounts: dict[int, float],
    po_table: str | None,
    grn_table: str | None,
    params: dict[str, Any],
) -> dict[str, Any]:
    rules: list[BaseRule] = [
        DuplicateInvoiceRule(),
        BenfordLawRule(),
        WeekendOffHoursRule(),
        SplitTransactionRule(),
        HighValueRoundNumberRule(),
        FuzzyDuplicateRule(),
        RelativeSizeFactorRule(),
    ]

    points_by_row: dict[int, int] = defaultdict(int)
    rows_with_rules: set[int] = set()
    rule_counts: dict[str, int] = defaultdict(int)
    p_threshold_val = 0.0
    rsf_flagged_vendors = 0

    for rule in rules:
        res = rule.execute(conn, "tx_norm", params)
        if "p99_threshold" in res.metadata:
            p_threshold_val = float(res.metadata["p99_threshold"])
        if "rsf_vendors" in res.metadata:
            rsf_flagged_vendors = sum(1 for v in res.metadata["rsf_vendors"] if v.get("flagged"))
        for f in res.findings:
            points_by_row[f.row_index] += int(f.points)
            rows_with_rules.add(f.row_index)
            rule_counts[f.rule_id] += 1

    reconciler = ThreeWayReconciler()
    tol = float(params.get("price_variance_tolerance", 0.01))
    twm_findings, _ = reconciler.execute(
        conn=conn,
        tx_table="tx_norm",
        po_table=po_table,
        grn_table=grn_table,
        price_variance_tolerance=tol,
    )
    for f in twm_findings:
        points_by_row[f.row_index] += int(f.points)
        rows_with_rules.add(f.row_index)
        rule_counts[f.rule_id] += 1

    high_count = 0
    medium_count = 0
    low_count = 0
    flagged_exposure = 0.0
    high_risk_exposure = 0.0
    total_amount = 0.0

    for idx, amt in tx_amounts.items():
        abs_amt = abs(amt)
        total_amount += abs_amt
        score = min(100, points_by_row.get(idx, 0))
        sev = compute_severity(score)
        if sev == "High":
            high_count += 1
            high_risk_exposure += abs_amt
        elif sev == "Medium":
            medium_count += 1
        else:
            low_count += 1
        if score >= 30:
            flagged_exposure += abs_amt

    return {
        "total_audited": len(tx_amounts),
        "exception_count": len(rows_with_rules),
        "high_risk_count": high_count,
        "medium_risk_count": medium_count,
        "low_risk_count": low_count,
        "total_amount_audited": round(total_amount, 2),
        "flagged_amount_exposure": round(flagged_exposure, 2),
        "high_risk_exposure": round(high_risk_exposure, 2),
        "three_way_discrepancy_count": len(twm_findings),
        "rsf_flagged_vendors": rsf_flagged_vendors,
        "p_threshold_value": round(p_threshold_val, 2),
        "rule_counts": dict(rule_counts),
    }


def simulate_audit_thresholds(
    session: Session,
    audit: Audit,
    payload: AuditSimulateRequest,
) -> dict[str, Any]:
    """Run non-destructive DuckDB What-If threshold simulation without touching committed audit runs."""
    t0 = time.perf_counter()
    ds_result = session.execute(select(Dataset).where(Dataset.audit_id == audit.id).order_by(Dataset.uploaded_at))
    all_datasets = list(ds_result.scalars().all())
    datasets = [d for d in all_datasets if not d.parent_dataset_id] or all_datasets

    tx_datasets = [d for d in datasets if d.dataset_type == "transactions"]
    if not tx_datasets:
        raise ValueError("No transactions/invoices dataset has been uploaded for this audit.")

    po_datasets = [d for d in datasets if d.dataset_type == "purchase_orders"]
    grn_datasets = [d for d in datasets if d.dataset_type == "grns"]

    tx_norm_df, po_norm_df, grn_norm_df = _get_cached_frames(
        audit.id, tx_datasets, po_datasets, grn_datasets
    )
    if tx_norm_df.height == 0:
        raise ValueError("Uploaded transactions/invoices dataset(s) contain 0 rows.")

    tx_amounts = {
        int(idx): float(amt or 0.0)
        for idx, amt in zip(tx_norm_df["row_index"].to_list(), tx_norm_df["amount"].to_list())
    }

    base_params = {**AuditConfig().model_dump(), **(audit.config_json or {})}
    sim_params = _merge_simulation_params(base_params, payload)

    conn = duckdb.connect(":memory:")
    try:
        register_norm_table(conn, "tx_norm", tx_norm_df)
        po_table = None
        if po_norm_df is not None:
            register_norm_table(conn, "po_norm", po_norm_df)
            po_table = "po_norm"
        grn_table = None
        if grn_norm_df is not None:
            register_norm_table(conn, "grn_norm", grn_norm_df)
            grn_table = "grn_norm"

        # Baseline: use committed summary if present, enriched with committed high_risk_exposure
        summary = audit.summary_json
        if summary and summary.get("total_audited"):
            high_exp = session.execute(
                select(func.coalesce(func.sum(func.abs(TransactionFinding.amount)), 0.0)).where(
                    TransactionFinding.audit_id == audit.id,
                    TransactionFinding.risk_score >= 60,
                )
            ).scalar_one()
            rsf_base = sum(1 for v in (summary.get("rsf_vendors") or []) if v.get("flagged"))
            baseline = {
                "total_audited": int(summary.get("total_audited", len(tx_amounts))),
                "exception_count": int(summary.get("exception_count", 0)),
                "high_risk_count": int(summary.get("high_risk_count", 0)),
                "medium_risk_count": int(summary.get("medium_risk_count", 0)),
                "low_risk_count": int(summary.get("low_risk_count", 0)),
                "total_amount_audited": float(summary.get("total_amount_audited", 0.0)),
                "flagged_amount_exposure": float(summary.get("flagged_amount_exposure", 0.0)),
                "high_risk_exposure": round(float(high_exp or 0.0), 2),
                "three_way_discrepancy_count": int(summary.get("three_way_discrepancy_count", 0)),
                "rsf_flagged_vendors": int(rsf_base),
                "p_threshold_value": float(summary.get("p99_threshold", 0.0)),
                "rule_counts": dict(summary.get("rule_counts") or {}),
            }
        else:
            baseline = _evaluate_in_duckdb(conn, tx_amounts, po_table, grn_table, base_params)

        simulated = _evaluate_in_duckdb(conn, tx_amounts, po_table, grn_table, sim_params)
    finally:
        conn.close()

    exc_delta = simulated["exception_count"] - baseline["exception_count"]
    exc_delta_pct = (
        round((exc_delta / baseline["exception_count"]) * 100.0, 1)
        if baseline["exception_count"] > 0
        else (100.0 if exc_delta > 0 else 0.0)
    )
    high_delta = simulated["high_risk_count"] - baseline["high_risk_count"]
    flagged_exp_delta = round(simulated["flagged_amount_exposure"] - baseline["flagged_amount_exposure"], 2)
    high_exp_delta = round(simulated["high_risk_exposure"] - baseline["high_risk_exposure"], 2)
    twm_delta = simulated["three_way_discrepancy_count"] - baseline["three_way_discrepancy_count"]
    rsf_delta = simulated["rsf_flagged_vendors"] - baseline["rsf_flagged_vendors"]

    duration_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    return {
        "audit_id": audit.id,
        "preview_only": True,
        "committed_unchanged": True,
        "duration_ms": duration_ms,
        "baseline_params": {
            "split_threshold": float(base_params.get("approval_threshold", 50000.0)),
            "price_tolerance_pct": round(float(base_params.get("price_variance_tolerance", 0.01)) * 100.0, 2),
            "high_value_percentile": round(
                (float(base_params.get("high_value_percentile", 0.99)) * 100.0)
                if float(base_params.get("high_value_percentile", 0.99)) <= 1.0
                else float(base_params.get("high_value_percentile", 99.0)),
                2,
            ),
            "rsf_threshold": float(base_params.get("rsf_threshold", 5.0)),
        },
        "simulated_params": {
            "split_threshold": float(sim_params.get("approval_threshold", 50000.0)),
            "price_tolerance_pct": round(float(sim_params.get("price_variance_tolerance", 0.01)) * 100.0, 2),
            "high_value_percentile": round(
                (float(sim_params.get("high_value_percentile", 0.99)) * 100.0)
                if float(sim_params.get("high_value_percentile", 0.99)) <= 1.0
                else float(sim_params.get("high_value_percentile", 99.0)),
                2,
            ),
            "rsf_threshold": float(sim_params.get("rsf_threshold", 5.0)),
        },
        "baseline": baseline,
        "simulated": simulated,
        "deltas": {
            "exception_delta": exc_delta,
            "exception_delta_pct": exc_delta_pct,
            "high_risk_count_delta": high_delta,
            "flagged_exposure_delta": flagged_exp_delta,
            "high_risk_exposure_delta": high_exp_delta,
            "three_way_delta": twm_delta,
            "rsf_vendor_delta": rsf_delta,
        },
    }
