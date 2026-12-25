from __future__ import annotations

import time
from typing import Any

import duckdb
import pandas as pd

from app.models.db import Dataset
from app.models.schemas import DatasetPivotRequest, PivotValueSpec
from app.services.ingestion import load_dataframe_from_path
from app.services.integrity import _classify_column, _numeric_expr, _quote_ident


def _agg_sql(spec: PivotValueSpec, numeric_cols: set[str], valid_cols: set[str]) -> str:
    if spec.field not in valid_cols:
        raise ValueError(f"Unknown value field '{spec.field}'.")
    q = _quote_ident(spec.field)
    if spec.agg == "COUNT":
        return f"COUNT({q})"
    if spec.agg == "COUNT_DISTINCT":
        return f"COUNT(DISTINCT {q})"

    expr = _numeric_expr(spec.field) if spec.field in numeric_cols else f"TRY_CAST({q} AS DOUBLE)"
    fn = {"SUM": "SUM", "AVG": "AVG", "MIN": "MIN", "MAX": "MAX"}[spec.agg]
    return f"COALESCE({fn}({expr}), 0.0)" if spec.agg == "SUM" else f"{fn}({expr})"


def _spec_label(spec: PivotValueSpec) -> str:
    return spec.label or f"{spec.agg}({spec.field})"


def get_dataset_distinct_values(dataset: Dataset, field: str, limit: int = 200) -> list[dict[str, Any]]:
    df = load_dataframe_from_path(dataset.file_path)
    if field not in df.columns:
        raise ValueError(f"Unknown column '{field}'.")
    pdf = pd.DataFrame({field: df[field].to_list()})
    conn = duckdb.connect(":memory:")
    try:
        conn.register("_dv_src", pdf)
        q = _quote_ident(field)
        rows = conn.execute(
            f"""
            SELECT COALESCE(NULLIF(TRIM(CAST({q} AS VARCHAR)), ''), '(Blank)') AS val, COUNT(*) AS cnt
            FROM _dv_src
            GROUP BY 1
            ORDER BY 2 DESC, 1 ASC
            LIMIT ?
            """,
            [limit],
        ).fetchall()
        return [{"value": str(r[0]), "count": int(r[1])} for r in rows]
    finally:
        conn.close()


def execute_dataset_pivot(dataset: Dataset, payload: DatasetPivotRequest) -> dict[str, Any]:
    """Execute server-side DuckDB GROUP BY / PIVOT summarization with optional slicers."""
    t0 = time.perf_counter()
    df = load_dataframe_from_path(dataset.file_path)
    columns = list(df.columns)
    valid_cols = set(columns)
    numeric_cols = {c for c in columns if _classify_column(df, c) == "numeric"}

    row_fields = [r for r in payload.rows if r]
    col_fields = [c for c in payload.columns if c]
    for f in row_fields + col_fields:
        if f not in valid_cols:
            raise ValueError(f"Unknown dimension field '{f}'.")

    values = payload.values or [PivotValueSpec(field=columns[0], agg="COUNT")]

    # Build parameterized WHERE clause from slicers
    where_clauses: list[str] = []
    params: list[Any] = []
    for flt in payload.filters:
        if flt.field not in valid_cols:
            raise ValueError(f"Unknown filter field '{flt.field}'.")
        if not flt.values:
            continue
        q = _quote_ident(flt.field)
        placeholders = ", ".join(["?"] * len(flt.values))
        where_clauses.append(
            f"COALESCE(NULLIF(TRIM(CAST({q} AS VARCHAR)), ''), '(Blank)') IN ({placeholders})"
        )
        params.extend(flt.values)

    where_sql = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""

    pdf = pd.DataFrame({col: df[col].to_list() for col in columns}) if columns else pd.DataFrame()
    conn = duckdb.connect(":memory:")
    try:
        conn.register("_piv_src", pdf)
        conn.execute("CREATE TABLE piv_ds AS SELECT * FROM _piv_src")

        filtered_total = int(
            conn.execute(f"SELECT COUNT(*) FROM piv_ds {where_sql}", params).fetchone()[0]
        )

        # Case 1: 1D / Multi-Row Group By (no column dimensions)
        if not col_fields:
            row_select = ", ".join(
                f"COALESCE(NULLIF(TRIM(CAST({_quote_ident(rf)} AS VARCHAR)), ''), '(Blank)') AS {_quote_ident(rf)}"
                for rf in row_fields
            )
            agg_selects = ", ".join(
                f"{_agg_sql(v, numeric_cols, valid_cols)} AS {_quote_ident(_spec_label(v))}"
                for v in values
            )
            group_by = f"GROUP BY {', '.join(str(i + 1) for i in range(len(row_fields)))}" if row_fields else ""
            select_parts = ", ".join(p for p in (row_select, agg_selects) if p)
            first_metric_idx = len(row_fields) + 1
            order_by = f"ORDER BY {first_metric_idx} DESC" if row_fields else ""

            sql = f"SELECT {select_parts} FROM piv_ds {where_sql} {group_by} {order_by} LIMIT {int(payload.limit)}"
            raw_rows = conn.execute(sql, params).fetchall()

            metric_labels = [_spec_label(v) for v in values]
            out_rows: list[dict[str, Any]] = []
            for r in raw_rows:
                rec: dict[str, Any] = {}
                for i, rf in enumerate(row_fields):
                    rec[rf] = r[i]
                for j, ml in enumerate(metric_labels):
                    val = r[len(row_fields) + j]
                    rec[ml] = round(float(val), 2) if isinstance(val, float) else val
                out_rows.append(rec)

            # Grand totals
            tot_row = conn.execute(f"SELECT {agg_selects} FROM piv_ds {where_sql}", params).fetchone()
            column_totals: dict[str, Any] = {}
            for j, ml in enumerate(metric_labels):
                val = tot_row[j] if tot_row else 0
                column_totals[ml] = round(float(val), 2) if isinstance(val, float) else val

            return {
                "dataset_id": dataset.id,
                "row_fields": row_fields,
                "column_fields": [],
                "pivot_columns": metric_labels,
                "rows": out_rows,
                "column_totals": column_totals,
                "total_source_rows": filtered_total,
                "duration_ms": round((time.perf_counter() - t0) * 1000.0, 2),
            }

        # Case 2: 2D Cross-Tab Pivot (rows x columns)
        col_key_expr = " || ' · ' || ".join(
            f"COALESCE(NULLIF(TRIM(CAST({_quote_ident(cf)} AS VARCHAR)), ''), '(Blank)')"
            for cf in col_fields
        )
        top_cols_sql = f"""
        SELECT {col_key_expr} AS ck, COUNT(*) AS cnt
        FROM piv_ds
        {where_sql}
        GROUP BY 1
        ORDER BY 2 DESC, 1 ASC
        LIMIT 20
        """
        col_keys = [str(r[0]) for r in conn.execute(top_cols_sql, params).fetchall()]

        row_select = ", ".join(
            f"COALESCE(NULLIF(TRIM(CAST({_quote_ident(rf)} AS VARCHAR)), ''), '(Blank)') AS {_quote_ident(rf)}"
            for rf in row_fields
        )
        agg_selects = ", ".join(
            f"{_agg_sql(v, numeric_cols, valid_cols)} AS {_quote_ident(_spec_label(v))}"
            for v in values
        )
        group_cols = ", ".join(str(i + 1) for i in range(len(row_fields) + 1))
        select_parts = ", ".join(p for p in [row_select, f"({col_key_expr}) AS _col_key", agg_selects] if p)

        raw_long = conn.execute(
            f"SELECT {select_parts} FROM piv_ds {where_sql} GROUP BY {group_cols}",
            params,
        ).fetchall()

        metric_labels = [_spec_label(v) for v in values]
        # Build pivot matrix in Python cleanly from DuckDB pre-aggregated tuples
        pivot_columns: list[str] = []
        for ck in col_keys:
            for ml in metric_labels:
                col_name = ck if len(metric_labels) == 1 else f"{ck} | {ml}"
                pivot_columns.append(col_name)
        for ml in metric_labels:
            pivot_columns.append(f"Total {ml}" if len(metric_labels) > 1 else "Row Total")

        row_map: dict[tuple[Any, ...], dict[str, Any]] = {}
        for r in raw_long:
            r_key = tuple(r[: len(row_fields)])
            ck = str(r[len(row_fields)])
            if ck not in col_keys:
                continue
            entry = row_map.setdefault(
                r_key,
                {rf: r_key[i] for i, rf in enumerate(row_fields)},
            )
            for j, ml in enumerate(metric_labels):
                col_name = ck if len(metric_labels) == 1 else f"{ck} | {ml}"
                val = r[len(row_fields) + 1 + j]
                entry[col_name] = round(float(val), 2) if isinstance(val, float) else val

        # Compute Row Totals & Grand Column Totals
        out_rows = list(row_map.values())
        for entry in out_rows:
            for ml in metric_labels:
                tot_lbl = f"Total {ml}" if len(metric_labels) > 1 else "Row Total"
                matching_vals = [
                    entry.get(ck if len(metric_labels) == 1 else f"{ck} | {ml}", 0) or 0
                    for ck in col_keys
                ]
                if values[metric_labels.index(ml)].agg in {"SUM", "COUNT", "COUNT_DISTINCT"}:
                    entry[tot_lbl] = round(sum(float(x) for x in matching_vals), 2)
                elif values[metric_labels.index(ml)].agg == "MAX":
                    entry[tot_lbl] = max((float(x) for x in matching_vals), default=0)
                elif values[metric_labels.index(ml)].agg == "MIN":
                    non_z = [float(x) for x in matching_vals if x is not None]
                    entry[tot_lbl] = min(non_z) if non_z else 0
                else:
                    non_z = [float(x) for x in matching_vals if x is not None]
                    entry[tot_lbl] = round(sum(non_z) / len(non_z), 2) if non_z else 0

        # Sort by first total descending and apply limit
        first_tot_col = f"Total {metric_labels[0]}" if len(metric_labels) > 1 else "Row Total"
        out_rows.sort(key=lambda x: float(x.get(first_tot_col) or 0), reverse=True)
        out_rows = out_rows[: payload.limit]

        column_totals: dict[str, Any] = {}
        for pc in pivot_columns:
            column_totals[pc] = round(sum(float(row.get(pc) or 0) for row in out_rows), 2)

        return {
            "dataset_id": dataset.id,
            "row_fields": row_fields,
            "column_fields": col_fields,
            "pivot_columns": pivot_columns,
            "rows": out_rows,
            "column_totals": column_totals,
            "total_source_rows": filtered_total,
            "duration_ms": round((time.perf_counter() - t0) * 1000.0, 2),
        }
    finally:
        conn.close()
