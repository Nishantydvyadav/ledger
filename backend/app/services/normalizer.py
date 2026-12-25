from __future__ import annotations

from datetime import datetime
import re
from typing import Any

import duckdb
import pandas as pd
import polars as pl


_TIME_RE = re.compile(r"\d{1,2}:\d{2}")


def _clean_str(val: Any) -> str:
    if val is None:
        return ""
    s = str(val).strip()
    if s.lower() in {"nan", "none", "null", "nat"}:
        return ""
    return s


def normalize_vendor(vendor_id: Any, vendor_name: Any) -> str:
    v = _clean_str(vendor_id) or _clean_str(vendor_name)
    return re.sub(r"[^a-z0-9]", "", v.lower())


def normalize_invoice_no(invoice_no: Any) -> str:
    s = re.sub(r"[^A-Za-z0-9]", "", _clean_str(invoice_no)).upper()
    s = s.lstrip("0")
    s = re.sub(r"(?<![0-9])0+(\d)", r"\1", s)
    return s or ("0" if _clean_str(invoice_no) else "")


def normalize_ref(ref: Any) -> str:
    return re.sub(r"[^A-Za-z0-9]", "", _clean_str(ref)).upper()


def parse_float(val: Any) -> float | None:
    if val is None:
        return None
    if isinstance(val, (int, float)):
        if val != val:
            return None
        return float(val)
    s = _clean_str(val)
    if not s:
        return None
    s = re.sub(r"[\$€£,\s]", "", s)
    if s.startswith("(") and s.endswith(")"):
        s = "-" + s[1:-1]
    try:
        return float(s)
    except ValueError:
        return None


def parse_timestamp(val: Any) -> tuple[datetime | None, bool]:
    s = _clean_str(val)
    if not s:
        return None, False
    has_time = bool(_TIME_RE.search(s))
    s_clean = s.replace("T", " ").rstrip("Z")
    formats = [
        "%Y-%m-%d %H:%M:%S.%f",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%d",
        "%Y/%m/%d %H:%M:%S",
        "%Y/%m/%d",
        "%m/%d/%Y %H:%M:%S",
        "%m/%d/%Y %H:%M",
        "%m/%d/%Y",
        "%d/%m/%Y %H:%M:%S",
        "%d/%m/%Y",
        "%d-%m-%Y %H:%M:%S",
        "%d-%m-%Y",
        "%d-%b-%Y",
    ]
    for fmt in formats:
        try:
            return datetime.strptime(s_clean, fmt), has_time
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(s_clean), has_time
    except ValueError:
        return None, False


def _json_safe_dict(row: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in row.items():
        if v is None:
            out[k] = None
        elif isinstance(v, float) and (v != v):
            out[k] = None
        elif isinstance(v, (str, int, float, bool)):
            out[k] = v
        else:
            out[k] = str(v)
    return out


def build_normalized_dataframe(
    df: pl.DataFrame,
    mapping: dict[str, str | None],
    default_id_prefix: str = "TX",
    row_offset: int = 0,
) -> tuple[pl.DataFrame, list[dict[str, Any]]]:
    """Convert raw Polars DataFrame + confirmed column mapping into canonical typed columns."""
    raw_dicts = [_json_safe_dict(r) for r in df.to_dicts()]

    def get_val(row: dict[str, Any], field: str) -> Any:
        col = mapping.get(field)
        return row.get(col) if col else None

    records: list[dict[str, Any]] = []
    for idx, row in enumerate(raw_dicts):
        tx_id = _clean_str(get_val(row, "transaction_id"))
        if not tx_id:
            tx_id = _clean_str(get_val(row, "po_reference")) or _clean_str(get_val(row, "grn_reference")) or f"{default_id_prefix}-{row_offset + idx + 1:06d}"

        raw_date = get_val(row, "date")
        ts, has_time = parse_timestamp(raw_date)
        vendor_id = _clean_str(get_val(row, "vendor_id"))
        vendor_name = _clean_str(get_val(row, "vendor_name")) or vendor_id
        invoice_no = _clean_str(get_val(row, "invoice_no"))
        po_ref = _clean_str(get_val(row, "po_reference"))
        grn_ref = _clean_str(get_val(row, "grn_reference"))
        amount = parse_float(get_val(row, "amount"))
        unit_price = parse_float(get_val(row, "unit_price"))
        quantity = parse_float(get_val(row, "quantity"))

        if amount is None and unit_price is not None and quantity is not None:
            amount = round(unit_price * quantity, 2)
        if unit_price is None and amount is not None and quantity is not None and quantity != 0:
            unit_price = round(amount / quantity, 4)

        records.append(
            {
                "row_index": row_offset + idx,
                "transaction_id": tx_id,
                "tx_date_str": ts.isoformat() if ts else _clean_str(raw_date),
                "tx_timestamp": ts,
                "has_time": has_time,
                "amount": float(amount) if amount is not None else 0.0,
                "vendor_id": vendor_id,
                "vendor_name": vendor_name,
                "norm_vendor": normalize_vendor(vendor_id, vendor_name),
                "invoice_no": invoice_no,
                "norm_invoice_no": normalize_invoice_no(invoice_no),
                "po_reference": po_ref,
                "norm_po_ref": normalize_ref(po_ref),
                "grn_reference": grn_ref,
                "norm_grn_ref": normalize_ref(grn_ref),
                "unit_price": unit_price,
                "quantity": quantity,
            }
        )

    schema = {
        "row_index": pl.Int64,
        "transaction_id": pl.Utf8,
        "tx_date_str": pl.Utf8,
        "tx_timestamp": pl.Datetime("us"),
        "has_time": pl.Boolean,
        "amount": pl.Float64,
        "vendor_id": pl.Utf8,
        "vendor_name": pl.Utf8,
        "norm_vendor": pl.Utf8,
        "invoice_no": pl.Utf8,
        "norm_invoice_no": pl.Utf8,
        "po_reference": pl.Utf8,
        "norm_po_ref": pl.Utf8,
        "grn_reference": pl.Utf8,
        "norm_grn_ref": pl.Utf8,
        "unit_price": pl.Float64,
        "quantity": pl.Float64,
    }
    norm_df = pl.DataFrame(records, schema=schema) if records else pl.DataFrame(schema=schema)
    return norm_df, raw_dicts


def register_norm_table(conn: duckdb.DuckDBPyConnection, table_name: str, norm_df: pl.DataFrame) -> None:
    pdf = pd.DataFrame(norm_df.to_dict(as_series=False))
    conn.register(f"_{table_name}_src", pdf)
    conn.execute(
        f"""
        CREATE OR REPLACE TABLE {table_name} AS
        SELECT
            CAST(row_index AS BIGINT) AS row_index,
            CAST(transaction_id AS VARCHAR) AS transaction_id,
            CAST(tx_date_str AS VARCHAR) AS tx_date_str,
            TRY_CAST(tx_timestamp AS TIMESTAMP) AS tx_timestamp,
            CAST(has_time AS BOOLEAN) AS has_time,
            CAST(amount AS DOUBLE) AS amount,
            CAST(vendor_id AS VARCHAR) AS vendor_id,
            CAST(vendor_name AS VARCHAR) AS vendor_name,
            CAST(norm_vendor AS VARCHAR) AS norm_vendor,
            CAST(invoice_no AS VARCHAR) AS invoice_no,
            CAST(norm_invoice_no AS VARCHAR) AS norm_invoice_no,
            CAST(po_reference AS VARCHAR) AS po_reference,
            CAST(norm_po_ref AS VARCHAR) AS norm_po_ref,
            CAST(grn_reference AS VARCHAR) AS grn_reference,
            CAST(norm_grn_ref AS VARCHAR) AS norm_grn_ref,
            TRY_CAST(unit_price AS DOUBLE) AS unit_price,
            TRY_CAST(quantity AS DOUBLE) AS quantity
        FROM _{table_name}_src
        """
    )
