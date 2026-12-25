from __future__ import annotations

import re
from typing import Any, Literal

import duckdb
import pandas as pd

from app.models.db import Dataset
from app.services.ingestion import load_dataframe_from_path
from app.services.normalizer import build_normalized_dataframe


_GL_COL_RE = re.compile(r"^(gl_?account|account_?code|account_?name|account|debit_?account|cost_?center)$", re.I)


def _find_gl_col(columns: list[str]) -> str | None:
    for col in columns:
        if _GL_COL_RE.search(col.strip()):
            return col
    return None


def _prepare_period_df(dataset: Dataset, group_by: Literal["vendor_name", "gl_account"]) -> pd.DataFrame:
    df_raw = load_dataframe_from_path(dataset.file_path)
    mapping = dataset.confirmed_mapping_json or {
        k: v.get("source_column") for k, v in (dataset.inferred_mapping_json or {}).items()
    }
    norm_df, raw_dicts = build_normalized_dataframe(df_raw, mapping, default_id_prefix="TX")
    if len(norm_df) == 0:
        raise ValueError(f"Dataset '{dataset.filename}' contains 0 rows.")

    gl_col = _find_gl_col(list(df_raw.columns))
    rows = norm_df.where(pd.notnull(norm_df), None).to_dict(orient="records")
    out: list[dict[str, Any]] = []
    for row, raw in zip(rows, raw_dicts):
        if group_by == "gl_account":
            display = str(raw.get(gl_col) or "").strip() if gl_col else ""
            if not display:
                display = str(row.get("po_reference") or "Unassigned GL").strip()
            norm_k = re.sub(r"\s+", " ", display.lower()).strip()
        else:
            display = str(row.get("vendor_name") or row.get("vendor_id") or "Unknown Vendor").strip()
            norm_k = re.sub(r"[^a-z0-9]", "", display.lower()) or "unknownvendor"

        out.append(
            {
                "norm_key": norm_k,
                "display_name": display,
                "amount": float(row.get("amount") or 0.0),
            }
        )
    return pd.DataFrame(out)


def compare_yoy_periods(
    prior_dataset: Dataset,
    current_dataset: Dataset,
    group_by: Literal["vendor_name", "gl_account"] = "vendor_name",
) -> dict[str, Any]:
    """Run a DuckDB FULL OUTER JOIN comparing two periods by normalized vendor_name or gl_account."""
    prior_pdf = _prepare_period_df(prior_dataset, group_by)
    curr_pdf = _prepare_period_df(current_dataset, group_by)

    conn = duckdb.connect(":memory:")
    try:
        conn.register("prior_src", prior_pdf)
        conn.register("curr_src", curr_pdf)

        sql = """
        WITH prior_agg AS (
            SELECT
                norm_key,
                ANY_VALUE(display_name) AS prior_label,
                COUNT(*) AS prior_count,
                ROUND(SUM(amount), 2) AS prior_total
            FROM prior_src
            GROUP BY norm_key
        ),
        curr_agg AS (
            SELECT
                norm_key,
                ANY_VALUE(display_name) AS curr_label,
                COUNT(*) AS current_count,
                ROUND(SUM(amount), 2) AS current_total
            FROM curr_src
            GROUP BY norm_key
        ),
        joined AS (
            SELECT
                COALESCE(c.norm_key, p.norm_key) AS norm_key,
                COALESCE(c.curr_label, p.prior_label) AS entity_name,
                COALESCE(p.prior_count, 0) AS prior_count,
                COALESCE(c.current_count, 0) AS current_count,
                ROUND(COALESCE(p.prior_total, 0.0), 2) AS prior_total,
                ROUND(COALESCE(c.current_total, 0.0), 2) AS current_total
            FROM prior_agg p
            FULL OUTER JOIN curr_agg c
              ON p.norm_key = c.norm_key
        )
        SELECT
            norm_key,
            entity_name,
            prior_count,
            current_count,
            prior_total,
            current_total,
            ROUND(current_total - prior_total, 2) AS abs_variance,
            CASE
                WHEN ABS(prior_total) > 0.001
                THEN ROUND(((current_total - prior_total) / ABS(prior_total)) * 100.0, 2)
                ELSE NULL
            END AS pct_variance,
            CASE
                WHEN prior_total = 0 AND current_total != 0 THEN 'NEW_VENDOR'
                WHEN current_total = 0 AND prior_total != 0 THEN 'MISSING_RECURRING'
                WHEN ABS(prior_total) > 0.001 AND ((current_total - prior_total) / ABS(prior_total)) * 100.0 > 30.0 THEN 'SPIKE'
                WHEN ABS(prior_total) > 0.001 AND ((current_total - prior_total) / ABS(prior_total)) * 100.0 < -30.0 THEN 'DROP'
                ELSE 'STABLE'
            END AS classification
        FROM joined
        ORDER BY ABS(current_total - prior_total) DESC
        """
        raw_rows = conn.execute(sql).fetchall()
    finally:
        conn.close()

    rows: list[dict[str, Any]] = []
    prior_grand = 0.0
    curr_grand = 0.0
    counts = {"NEW_VENDOR": 0, "MISSING_RECURRING": 0, "SPIKE": 0, "DROP": 0, "STABLE": 0}

    for nk, name, p_cnt, c_cnt, p_tot, c_tot, abs_var, pct_var, cls in raw_rows:
        p_val = float(p_tot or 0.0)
        c_val = float(c_tot or 0.0)
        prior_grand += p_val
        curr_grand += c_val
        counts[str(cls)] = counts.get(str(cls), 0) + 1
        rows.append(
            {
                "norm_key": str(nk),
                "entity_name": str(name),
                "prior_count": int(p_cnt),
                "current_count": int(c_cnt),
                "prior_total": p_val,
                "current_total": c_val,
                "abs_variance": float(abs_var or 0.0),
                "pct_variance": float(pct_var) if pct_var is not None else None,
                "classification": str(cls),
            }
        )

    net_var = round(curr_grand - prior_grand, 2)
    net_pct = round(((curr_grand - prior_grand) / abs(prior_grand)) * 100.0, 2) if abs(prior_grand) > 0.001 else None

    top_10_chart = sorted(rows, key=lambda r: max(abs(r["prior_total"]), abs(r["current_total"])), reverse=True)[:10]

    return {
        "group_by": group_by,
        "prior_dataset_name": prior_dataset.filename,
        "current_dataset_name": current_dataset.filename,
        "summary": {
            "prior_grand_total": round(prior_grand, 2),
            "current_grand_total": round(curr_grand, 2),
            "net_variance": net_var,
            "net_pct_variance": net_pct,
            "entity_count": len(rows),
            "new_vendors_count": counts["NEW_VENDOR"],
            "missing_recurring_count": counts["MISSING_RECURRING"],
            "spikes_count": counts["SPIKE"],
            "drops_count": counts["DROP"],
        },
        "top_10_chart": top_10_chart,
        "rows": rows,
    }
