from __future__ import annotations

import re
from typing import Any

import duckdb
import pandas as pd
import polars as pl
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.db import Dataset, DatasetIntegrityCache
from app.services.ingestion import DATE_PATTERNS, load_dataframe_from_path


_INTEGRITY_MEM_CACHE: dict[str, dict[str, Any]] = {}


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _numeric_expr(col: str) -> str:
    q = _quote_ident(col)
    # Strip currency symbols, commas, and whitespace; handle (123.45) negatives safely
    cleaned = f"NULLIF(TRIM(REGEXP_REPLACE(CAST({q} AS VARCHAR), '[\\$€£,\\s]', '', 'g')), '')"
    return f"""
    CASE
        WHEN {cleaned} IS NULL THEN NULL
        WHEN LEFT({cleaned}, 1) = '(' AND RIGHT({cleaned}, 1) = ')'
            THEN -TRY_CAST(SUBSTR({cleaned}, 2, LENGTH({cleaned}) - 2) AS DOUBLE)
        ELSE TRY_CAST({cleaned} AS DOUBLE)
    END
    """


def _date_expr(col: str) -> str:
    q = _quote_ident(col)
    cleaned = f"NULLIF(TRIM(CAST({q} AS VARCHAR)), '')"
    return f"""
    COALESCE(
        TRY_CAST(REPLACE({cleaned}, 'T', ' ') AS TIMESTAMP),
        TRY_STRPTIME({cleaned}, '%Y-%m-%d %H:%M:%S'),
        TRY_STRPTIME({cleaned}, '%Y-%m-%d'),
        TRY_STRPTIME({cleaned}, '%Y/%m/%d %H:%M:%S'),
        TRY_STRPTIME({cleaned}, '%Y/%m/%d'),
        TRY_STRPTIME({cleaned}, '%m/%d/%Y %H:%M:%S'),
        TRY_STRPTIME({cleaned}, '%m/%d/%Y'),
        TRY_STRPTIME({cleaned}, '%d/%m/%Y %H:%M:%S'),
        TRY_STRPTIME({cleaned}, '%d/%m/%Y'),
        TRY_STRPTIME({cleaned}, '%d-%m-%Y'),
        TRY_STRPTIME({cleaned}, '%d-%b-%Y')
    )
    """


def _classify_column(df: pl.DataFrame, col: str) -> str:
    series = df[col]
    dtype = series.dtype
    if dtype in {
        pl.Int8, pl.Int16, pl.Int32, pl.Int64,
        pl.UInt8, pl.UInt16, pl.UInt32, pl.UInt64,
        pl.Float32, pl.Float64, pl.Decimal,
    }:
        return "numeric"
    if dtype in {pl.Date, pl.Datetime, pl.Time}:
        return "date"

    non_null = [str(v).strip() for v in series.drop_nulls().head(100).to_list() if str(v).strip() != ""]
    if not non_null:
        return "text"

    num_hits = sum(
        1
        for s in non_null
        if re.match(r"^\(?-?[\$€£,]?\d[\d,]*(\.\d+)?\)?$", s.replace(" ", ""))
    )
    if num_hits / len(non_null) >= 0.7:
        return "numeric"

    date_hits = sum(
        1 for s in non_null if any(pat.match(s) for _, pat in DATE_PATTERNS)
    )
    if date_hits / len(non_null) >= 0.6:
        return "date"

    return "text"


def _round_opt(val: Any, digits: int = 2) -> float | None:
    if val is None:
        return None
    f = float(val)
    if f != f:
        return None
    return round(f, digits)


def compute_dataset_integrity(
    session: Session,
    dataset: Dataset,
) -> dict[str, Any]:
    """Compute CaseWare IDEA 10 Control Totals & Field Statistics via DuckDB, cached by SHA-256."""
    mapping = dataset.confirmed_mapping_json or {
        k: v.get("source_column") for k, v in (dataset.inferred_mapping_json or {}).items()
    }
    reverse_map = {src: canon for canon, src in mapping.items() if src}

    diagnostics = dataset.diagnostics_json or {}
    amount_col = mapping.get("amount")
    pk_col = (
        mapping.get("transaction_id")
        or mapping.get("po_reference")
        or mapping.get("grn_reference")
        or diagnostics.get("primary_key_column")
    )

    cache_key = f"{dataset.sha256_hash}:{amount_col or ''}:{pk_col or ''}"
    if cache_key in _INTEGRITY_MEM_CACHE:
        cached_payload = dict(_INTEGRITY_MEM_CACHE[cache_key])
        cached_payload["dataset_id"] = dataset.id
        cached_payload["filename"] = dataset.filename
        cached_payload["dataset_type"] = dataset.dataset_type
        cached_payload["cached"] = True
        return cached_payload

    db_cached = session.execute(
        select(DatasetIntegrityCache).where(DatasetIntegrityCache.cache_key == cache_key)
    ).scalar_one_or_none()
    if db_cached:
        payload = dict(db_cached.payload_json)
        _INTEGRITY_MEM_CACHE[cache_key] = payload
        out = dict(payload)
        out["dataset_id"] = dataset.id
        out["filename"] = dataset.filename
        out["dataset_type"] = dataset.dataset_type
        out["cached"] = True
        return out

    df = load_dataframe_from_path(dataset.file_path)
    columns = list(df.columns)
    if not pk_col and columns:
        pk_col = columns[0]

    col_types = {col: _classify_column(df, col) for col in columns}
    if not amount_col:
        amount_col = next((c for c in columns if col_types[c] == "numeric"), None)

    pdf = pd.DataFrame({col: df[col].to_list() for col in columns}) if columns else pd.DataFrame()
    conn = duckdb.connect(":memory:")
    try:
        conn.register("_raw_ds_src", pdf)
        conn.execute("CREATE TABLE raw_ds AS SELECT * FROM _raw_ds_src")

        # 1. Control Totals
        if amount_col and amount_col in columns:
            amt_sql = _numeric_expr(amount_col)
            amt_select = f"""
                COALESCE(SUM({amt_sql}), 0.0) AS net_amount,
                COALESCE(SUM(ABS({amt_sql})), 0.0) AS absolute_amount,
                COALESCE(SUM(CASE WHEN ({amt_sql}) > 0 THEN ({amt_sql}) ELSE 0.0 END), 0.0) AS debit_total,
                COALESCE(SUM(CASE WHEN ({amt_sql}) < 0 THEN ({amt_sql}) ELSE 0.0 END), 0.0) AS credit_total
            """
        else:
            amt_select = (
                "0.0 AS net_amount, 0.0 AS absolute_amount, 0.0 AS debit_total, 0.0 AS credit_total"
            )

        if pk_col and pk_col in columns:
            q_pk = _quote_ident(pk_col)
            pk_select = f"COUNT(*) FILTER (WHERE {q_pk} IS NULL OR TRIM(CAST({q_pk} AS VARCHAR)) = '') AS null_key_count"
        else:
            pk_select = "0 AS null_key_count"

        ct_row = conn.execute(
            f"SELECT COUNT(*) AS record_count, {amt_select}, {pk_select} FROM raw_ds"
        ).fetchone()

        control_totals = {
            "record_count": int(ct_row[0]) if ct_row else 0,
            "net_amount": round(float(ct_row[1] or 0.0), 2) if ct_row else 0.0,
            "absolute_amount": round(float(ct_row[2] or 0.0), 2) if ct_row else 0.0,
            "debit_total": round(float(ct_row[3] or 0.0), 2) if ct_row else 0.0,
            "credit_total": round(float(ct_row[4] or 0.0), 2) if ct_row else 0.0,
            "null_key_count": int(ct_row[5]) if ct_row else 0,
            "amount_column": amount_col,
            "primary_key_column": pk_col,
        }

        # 2. Field Statistics for every numeric and date column
        field_statistics: list[dict[str, Any]] = []
        for col in columns:
            ftype = col_types[col]
            if ftype not in {"numeric", "date"}:
                continue

            q_col = _quote_ident(col)
            blank_filter = f"({q_col} IS NULL OR TRIM(CAST({q_col} AS VARCHAR)) = '')"

            if ftype == "numeric":
                num_sql = _numeric_expr(col)
                row = conn.execute(
                    f"""
                    WITH vals AS (
                        SELECT
                            {blank_filter} AS is_blank,
                            {num_sql} AS v
                        FROM raw_ds
                    )
                    SELECT
                        MIN(v),
                        MAX(v),
                        AVG(v),
                        SUM(v),
                        STDDEV_SAMP(v),
                        COUNT(*) FILTER (WHERE v = 0),
                        COUNT(*) FILTER (WHERE v < 0),
                        COUNT(*) FILTER (WHERE is_blank OR v IS NULL),
                        COUNT(DISTINCT v)
                    FROM vals
                    """
                ).fetchone()
                field_statistics.append(
                    {
                        "column_name": col,
                        "canonical_field": reverse_map.get(col),
                        "field_type": "numeric",
                        "min": _round_opt(row[0], 4),
                        "max": _round_opt(row[1], 4),
                        "avg": _round_opt(row[2], 4),
                        "sum": _round_opt(row[3], 2),
                        "std_dev": _round_opt(row[4], 4),
                        "zero_count": int(row[5] or 0),
                        "negative_count": int(row[6] or 0),
                        "null_count": int(row[7] or 0),
                        "unique_count": int(row[8] or 0),
                        "earliest_date": None,
                        "latest_date": None,
                    }
                )
            else:
                dt_sql = _date_expr(col)
                row = conn.execute(
                    f"""
                    WITH vals AS (
                        SELECT
                            {blank_filter} AS is_blank,
                            {dt_sql} AS dt
                        FROM raw_ds
                    )
                    SELECT
                        MIN(dt),
                        MAX(dt),
                        COUNT(*) FILTER (WHERE is_blank OR dt IS NULL),
                        COUNT(DISTINCT dt)
                    FROM vals
                    """
                ).fetchone()
                earliest = row[0].isoformat() if row and row[0] is not None else None
                latest = row[1].isoformat() if row and row[1] is not None else None
                field_statistics.append(
                    {
                        "column_name": col,
                        "canonical_field": reverse_map.get(col),
                        "field_type": "date",
                        "min": earliest,
                        "max": latest,
                        "avg": None,
                        "sum": None,
                        "std_dev": None,
                        "zero_count": 0,
                        "negative_count": 0,
                        "null_count": int(row[2] or 0) if row else 0,
                        "unique_count": int(row[3] or 0) if row else 0,
                        "earliest_date": earliest,
                        "latest_date": latest,
                    }
                )
    finally:
        conn.close()

    base_payload = {
        "file_hash_sha256": dataset.sha256_hash,
        "control_totals": control_totals,
        "field_statistics": field_statistics,
    }
    _INTEGRITY_MEM_CACHE[cache_key] = base_payload
    session.merge(
        DatasetIntegrityCache(
            cache_key=cache_key,
            file_hash_sha256=dataset.sha256_hash,
            payload_json=base_payload,
        )
    )
    session.commit()

    return {
        **base_payload,
        "dataset_id": dataset.id,
        "filename": dataset.filename,
        "dataset_type": dataset.dataset_type,
        "cached": False,
    }
