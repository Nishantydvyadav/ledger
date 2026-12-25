from __future__ import annotations

from collections import Counter
from datetime import datetime, timedelta
import math
import re
from typing import Any

import numpy as np
from sqlalchemy import delete, desc, select
from sqlalchemy.orm import Session

from app.models.db import Audit, Dataset, MlAnomalySignal, TransactionFinding
from app.services.ingestion import load_dataframe_from_path
from app.services.normalizer import build_normalized_dataframe, parse_timestamp


_DUE_DATE_COL_RE = re.compile(r"(due|maturity|payment_due|settlement).*date|due_dt", re.IGNORECASE)

_FEATURE_LABELS: dict[str, str] = {
    "amount": "Transaction Amount",
    "log_amount": "Log-Scaled Amount Magnitude",
    "day_of_week": "Posting Day of Week",
    "hour_of_day": "Posting Hour of Day",
    "days_to_due_date": "Days to Due / Period-End Cutoff",
    "vendor_frequency": "Vendor Transaction Frequency",
}


def _find_due_date_column(columns: list[str]) -> str | None:
    for col in columns:
        if _DUE_DATE_COL_RE.search(col):
            return col
    return None


def _days_to_month_end(dt: datetime) -> float:
    if dt.month == 12:
        next_first = datetime(dt.year + 1, 1, 1)
    else:
        next_first = datetime(dt.year, dt.month + 1, 1)
    last_day = next_first - timedelta(days=1)
    return float((last_day.date() - dt.date()).days)


def _extract_feature_matrix(
    dataset: Dataset,
) -> tuple[list[dict[str, Any]], np.ndarray, list[dict[str, float]]]:
    df_raw = load_dataframe_from_path(dataset.file_path)
    mapping = dataset.confirmed_mapping_json or {
        k: v.get("source_column") for k, v in (dataset.inferred_mapping_json or {}).items()
    }
    norm_df, raw_dicts = build_normalized_dataframe(df_raw, mapping, default_id_prefix="TX")
    if len(norm_df) == 0:
        raise ValueError("Selected dataset contains 0 rows.")

    due_col = _find_due_date_column(list(df_raw.columns))
    rows = norm_df.to_dict(orient="records")

    vendor_counts = Counter(
        (str(r.get("norm_vendor") or r.get("vendor_name") or r.get("vendor_id") or "unknown")).lower()
        for r in rows
    )

    model_vectors: list[list[float]] = []
    interp_dicts: list[dict[str, float]] = []
    meta_rows: list[dict[str, Any]] = []

    for row, raw in zip(rows, raw_dicts):
        amt = float(row.get("amount") or 0.0)
        abs_amt = abs(amt)
        log_amt = math.copysign(math.log1p(abs_amt), amt) if amt < 0 else math.log1p(abs_amt)

        ts = row.get("tx_timestamp")
        if isinstance(ts, datetime):
            dt = ts
        else:
            parsed, _ = parse_timestamp(row.get("tx_date_str"))
            dt = parsed or datetime(2025, 1, 15, 12, 0)

        dow = float(dt.weekday())  # 0=Mon..6=Sun
        hour = float(dt.hour + dt.minute / 60.0)

        # Cyclical projections for IsolationForest geometry
        dow_sin = math.sin(2.0 * math.pi * dow / 7.0)
        dow_cos = math.cos(2.0 * math.pi * dow / 7.0)
        hr_sin = math.sin(2.0 * math.pi * hour / 24.0)
        hr_cos = math.cos(2.0 * math.pi * hour / 24.0)

        days_to_due = _days_to_month_end(dt)
        if due_col and raw.get(due_col) is not None:
            due_dt, _ = parse_timestamp(raw.get(due_col))
            if due_dt is not None:
                days_to_due = float((due_dt.date() - dt.date()).days)

        v_key = str(row.get("norm_vendor") or row.get("vendor_name") or row.get("vendor_id") or "unknown").lower()
        v_freq = float(vendor_counts[v_key])

        model_vectors.append([amt, log_amt, dow_sin, dow_cos, hr_sin, hr_cos, days_to_due, v_freq])
        interp_dicts.append(
            {
                "amount": round(amt, 2),
                "log_amount": round(log_amt, 4),
                "day_of_week": round(dow, 1),
                "hour_of_day": round(hour, 2),
                "days_to_due_date": round(days_to_due, 1),
                "vendor_frequency": v_freq,
            }
        )
        meta_rows.append(
            {
                "row_index": int(row["row_index"]),
                "transaction_id": str(row["transaction_id"]),
                "tx_date": row.get("tx_date_str"),
                "vendor_name": row.get("vendor_name") or row.get("vendor_id"),
                "amount": amt,
            }
        )

    return meta_rows, np.array(model_vectors, dtype=float), interp_dicts


def _c_factor(n: int) -> float:
    """Average path length of unsuccessful search in a BST (Liu et al., 2008)."""
    if n > 2:
        return 2.0 * (math.log(n - 1.0) + 0.5772156649) - (2.0 * (n - 1.0)) / n
    if n == 2:
        return 1.0
    return 0.0


def _build_and_score_itree(
    X_sub: np.ndarray,
    X_eval: np.ndarray,
    height_limit: int,
    rng: np.random.Generator,
) -> np.ndarray:
    """Build one Isolation Tree on X_sub and return path lengths for every row in X_eval."""
    lengths = np.zeros(X_eval.shape[0], dtype=float)

    def _recurse(sub_pts: np.ndarray, eval_idx: np.ndarray, depth: int) -> None:
        if eval_idx.size == 0:
            return
        n_sub = sub_pts.shape[0]
        if depth >= height_limit or n_sub <= 1:
            lengths[eval_idx] = float(depth) + _c_factor(n_sub)
            return

        ranges = np.ptp(sub_pts, axis=0)
        valid_cols = np.flatnonzero(ranges > 1e-12)
        if valid_cols.size == 0:
            lengths[eval_idx] = float(depth) + _c_factor(n_sub)
            return

        col = int(valid_cols[int(rng.integers(0, valid_cols.size))])
        col_vals = sub_pts[:, col]
        min_v = float(np.min(col_vals))
        max_v = float(np.max(col_vals))
        if max_v <= min_v:
            lengths[eval_idx] = float(depth) + _c_factor(n_sub)
            return

        split_val = float(rng.uniform(min_v, max_v))
        sub_left_mask = col_vals < split_val
        if sub_left_mask.all() or (~sub_left_mask).all():
            lengths[eval_idx] = float(depth) + _c_factor(n_sub)
            return

        eval_left_mask = X_eval[eval_idx, col] < split_val
        _recurse(sub_pts[sub_left_mask], eval_idx[eval_left_mask], depth + 1)
        _recurse(sub_pts[~sub_left_mask], eval_idx[~eval_left_mask], depth + 1)

    _recurse(X_sub, np.arange(X_eval.shape[0], dtype=int), 0)
    return lengths


def _run_numpy_isolation_forest(
    X_scaled: np.ndarray,
    contamination: float,
    n_estimators: int = 200,
    random_state: int = 42,
) -> tuple[np.ndarray, np.ndarray]:
    """Pure-NumPy deterministic IsolationForest matching sklearn's predict/decision_function contract."""
    n_rows = X_scaled.shape[0]
    if n_rows == 0:
        return np.array([], dtype=int), np.array([], dtype=float)
    if n_rows == 1:
        return np.array([1], dtype=int), np.array([0.0], dtype=float)

    rng = np.random.default_rng(random_state)
    max_samples = min(256, n_rows)
    height_limit = max(1, math.ceil(math.log2(max(max_samples, 2))))
    c_psi = max(_c_factor(max_samples), 1e-6)

    total_paths = np.zeros(n_rows, dtype=float)
    for _ in range(n_estimators):
        sample_idx = rng.choice(n_rows, size=max_samples, replace=False)
        total_paths += _build_and_score_itree(X_scaled[sample_idx], X_scaled, height_limit, rng)

    avg_paths = total_paths / float(n_estimators)
    s_vals = np.power(2.0, -avg_paths / c_psi)  # (0, 1], higher = more anomalous

    contam = min(max(float(contamination), 1e-4), 0.5)
    threshold = float(np.quantile(s_vals, 1.0 - contam))
    raw_scores = threshold - s_vals  # lower (negative) = more anomalous, matching sklearn decision_function
    preds = np.where(raw_scores < 0.0, -1, 1)
    return preds, raw_scores


def run_isolation_forest_anomalies(
    db: Session,
    audit: Audit,
    dataset: Dataset,
    contamination: float = 0.02,
) -> dict[str, Any]:
    """Run unsupervised IsolationForest outlier clustering and store ML Supplemental Signals separately from CAAT rules."""
    meta_rows, X_raw, interp_dicts = _extract_feature_matrix(dataset)
    n_rows = len(meta_rows)

    means = np.mean(X_raw, axis=0)
    stds = np.std(X_raw, axis=0)
    stds = np.where(stds < 1e-12, 1.0, stds)
    X_scaled = (X_raw - means) / stds

    preds, raw_scores = _run_numpy_isolation_forest(
        X_scaled,
        contamination=contamination,
        n_estimators=200,
        random_state=42,
    )

    min_s = float(np.min(raw_scores))
    max_s = float(np.max(raw_scores))
    if max_s > min_s:
        norm_scores = ((max_s - raw_scores) / (max_s - min_s)) * 100.0
    else:
        norm_scores = np.full(n_rows, 50.0)

    # Cross-reference deterministic CAAT flags ONLY for labeling (never mutate TransactionFinding scores)
    tf_rows = db.execute(
        select(
            TransactionFinding.row_index,
            TransactionFinding.transaction_id,
            TransactionFinding.triggered_rules_json,
        ).where(TransactionFinding.audit_id == audit.id, TransactionFinding.dataset_id == dataset.id)
    ).all()
    caat_by_row_idx: dict[int, list[str]] = {int(r[0]): list(r[2] or []) for r in tf_rows}
    caat_by_tx_id: dict[str, list[str]] = {str(r[1]): list(r[2] or []) for r in tf_rows}

    # Precompute population means/stds on interpretable features for explanations
    interp_keys = list(_FEATURE_LABELS.keys())
    interp_matrix = np.array([[d[k] for k in interp_keys] for d in interp_dicts], dtype=float)
    pop_means = np.mean(interp_matrix, axis=0)
    pop_stds = np.std(interp_matrix, axis=0)
    pop_stds = np.where(pop_stds < 1e-6, 1.0, pop_stds)

    # Replace previous ML supplemental signals for this dataset
    db.execute(
        delete(MlAnomalySignal).where(
            MlAnomalySignal.audit_id == audit.id,
            MlAnomalySignal.dataset_id == dataset.id,
        )
    )

    signals_models: list[MlAnomalySignal] = []
    scatter_outliers: list[dict[str, Any]] = []
    scatter_normals: list[dict[str, Any]] = []
    novel_ml_only = 0
    overlap_caat = 0

    for i in range(n_rows):
        m = meta_rows[i]
        score = round(float(norm_scores[i]), 2)
        raw_dec = round(float(raw_scores[i]), 5)
        rules = caat_by_row_idx.get(m["row_index"])
        if rules is None:
            rules = caat_by_tx_id.get(m["transaction_id"], [])
        is_caat = len(rules) > 0
        is_outlier = bool(preds[i] == -1)

        if is_outlier:
            if is_caat:
                overlap_caat += 1
            else:
                novel_ml_only += 1

            z_vals = (interp_matrix[i] - pop_means) / pop_stds
            contribs = []
            for idx_k, feat_key in enumerate(interp_keys):
                z = float(z_vals[idx_k])
                contribs.append(
                    {
                        "feature": feat_key,
                        "label": _FEATURE_LABELS[feat_key],
                        "value": round(float(interp_matrix[i, idx_k]), 2),
                        "population_mean": round(float(pop_means[idx_k]), 2),
                        "z_score": round(z, 2),
                        "direction": "high" if z >= 0 else "low",
                    }
                )
            contribs.sort(key=lambda c: abs(c["z_score"]), reverse=True)
            top3 = contribs[:3]
            expl_parts = [
                f"{c['label']} ({c['value']:g} vs mean {c['population_mean']:g}, z={c['z_score']:+.2f})"
                for c in top3
            ]
            explanation = "Isolation Forest statistical outlier driven by: " + "; ".join(expl_parts)

            sig = MlAnomalySignal(
                audit_id=audit.id,
                dataset_id=dataset.id,
                row_index=m["row_index"],
                transaction_id=m["transaction_id"],
                tx_date=m["tx_date"],
                vendor_name=m["vendor_name"],
                amount=round(float(m["amount"]), 2),
                anomaly_score=score,
                raw_decision_score=raw_dec,
                is_deterministic_exception=is_caat,
                deterministic_rules_json=rules,
                features_json=interp_dicts[i],
                feature_contributions_json=top3,
                explanation=explanation,
                contamination=contamination,
            )
            signals_models.append(sig)
            db.add(sig)
            scatter_outliers.append(
                {
                    "row_index": m["row_index"],
                    "transaction_id": m["transaction_id"],
                    "vendor_name": m["vendor_name"],
                    "amount": round(float(m["amount"]), 2),
                    "anomaly_score": score,
                    "is_ml_outlier": True,
                    "is_deterministic_exception": is_caat,
                }
            )
        else:
            scatter_normals.append(
                {
                    "row_index": m["row_index"],
                    "transaction_id": m["transaction_id"],
                    "vendor_name": m["vendor_name"],
                    "amount": round(float(m["amount"]), 2),
                    "anomaly_score": score,
                    "is_ml_outlier": False,
                    "is_deterministic_exception": is_caat,
                }
            )

    db.commit()

    # Cap normal scatter points to <= 240 evenly sampled points so the chart stays crisp on 100k+ row datasets
    if len(scatter_normals) > 240:
        step = max(1, len(scatter_normals) // 240)
        scatter_normals = scatter_normals[::step][:240]

    signals_models.sort(key=lambda s: s.anomaly_score, reverse=True)
    return {
        "dataset_id": dataset.id,
        "stats": {
            "total_rows": n_rows,
            "flagged_count": len(signals_models),
            "novel_ml_only_count": novel_ml_only,
            "overlap_caat_count": overlap_caat,
            "contamination": contamination,
            "features_used": list(_FEATURE_LABELS.keys()),
        },
        "signals": [_serialize_signal(s) for s in signals_models],
        "scatter_points": scatter_normals + scatter_outliers,
    }


def _serialize_signal(s: MlAnomalySignal) -> dict[str, Any]:
    return {
        "id": s.id,
        "audit_id": s.audit_id,
        "dataset_id": s.dataset_id,
        "row_index": s.row_index,
        "transaction_id": s.transaction_id,
        "tx_date": s.tx_date,
        "vendor_name": s.vendor_name,
        "amount": s.amount,
        "anomaly_score": s.anomaly_score,
        "raw_decision_score": s.raw_decision_score,
        "is_deterministic_exception": s.is_deterministic_exception,
        "deterministic_rules": s.deterministic_rules_json or [],
        "features": s.features_json or {},
        "feature_contributions": s.feature_contributions_json or [],
        "explanation": s.explanation,
        "contamination": s.contamination,
    }


def get_saved_ml_anomalies(
    db: Session,
    audit_id: str,
    dataset: Dataset,
) -> dict[str, Any] | None:
    rows = list(
        db.execute(
            select(MlAnomalySignal)
            .where(MlAnomalySignal.audit_id == audit_id, MlAnomalySignal.dataset_id == dataset.id)
            .order_by(desc(MlAnomalySignal.anomaly_score))
        )
        .scalars()
        .all()
    )
    if not rows:
        return None
    novel = sum(1 for r in rows if not r.is_deterministic_exception)
    overlap = len(rows) - novel
    return {
        "dataset_id": dataset.id,
        "stats": {
            "total_rows": dataset.row_count,
            "flagged_count": len(rows),
            "novel_ml_only_count": novel,
            "overlap_caat_count": overlap,
            "contamination": rows[0].contamination,
            "features_used": list(_FEATURE_LABELS.keys()),
        },
        "signals": [_serialize_signal(r) for r in rows],
        "scatter_points": [
            {
                "row_index": r.row_index,
                "transaction_id": r.transaction_id,
                "vendor_name": r.vendor_name,
                "amount": r.amount,
                "anomaly_score": r.anomaly_score,
                "is_ml_outlier": True,
                "is_deterministic_exception": r.is_deterministic_exception,
            }
            for r in rows
        ],
    }
