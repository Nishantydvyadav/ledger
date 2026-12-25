from __future__ import annotations

import hashlib
import io
import json
import os
import re
import stat
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any

import chardet
import pandas as pd
import polars as pl

from app.config import settings
from app.models.schemas import CANONICAL_FIELDS


FIELD_ALIASES: dict[str, list[str]] = {
    "transaction_id": [
        "transaction_id", "tx_id", "txn_id", "trans_id", "entry_id", "journal_id",
        "voucher_no", "document_no", "doc_id", "id", "record_id", "line_id",
    ],
    "date": [
        "date", "tx_date", "transaction_date", "posting_date", "posted_at", "post_date",
        "invoice_date", "created_at", "timestamp", "entry_date", "doc_date", "order_date", "received_date",
    ],
    "amount": [
        "amount", "total_amount", "invoice_amount", "net_amount", "gross_amount",
        "tx_amount", "value", "total", "line_total", "debit_amount", "payment_amount",
    ],
    "vendor_id": [
        "vendor_id", "supplier_id", "vendor_code", "supplier_code", "vend_id", "payee_id", "party_id",
    ],
    "vendor_name": [
        "vendor_name", "supplier_name", "vendor", "supplier", "payee", "merchant", "counterparty", "party_name",
    ],
    "invoice_no": [
        "invoice_no", "invoice_number", "inv_no", "inv_num", "invoice_id", "bill_no", "invoice", "reference_no",
    ],
    "po_reference": [
        "po_reference", "po_ref", "po_no", "po_number", "po_id", "purchase_order", "purchase_order_no", "order_no",
    ],
    "grn_reference": [
        "grn_reference", "grn_ref", "grn_no", "grn_number", "grn_id", "receipt_no", "goods_receipt_no", "gr_no",
    ],
    "unit_price": [
        "unit_price", "price", "rate", "unit_cost", "item_price", "price_per_unit", "unit_rate",
    ],
    "quantity": [
        "quantity", "qty", "units", "received_qty", "invoiced_qty", "ordered_qty", "count", "item_qty",
    ],
}

DATE_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("ISO-8601 (YYYY-MM-DDTHH:MM:SS)", re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?")),
    ("ISO Date (YYYY-MM-DD)", re.compile(r"^\d{4}-\d{2}-\d{2}$")),
    ("Slash Date (YYYY/MM/DD)", re.compile(r"^\d{4}/\d{2}/\d{2}$")),
    ("US/EU Slash Date (MM/DD/YYYY or DD/MM/YYYY)", re.compile(r"^\d{1,2}/\d{1,2}/\d{4}(\s+\d{1,2}:\d{2}(:\d{2})?)?$")),
    ("Dash Date (DD-MM-YYYY)", re.compile(r"^\d{1,2}-\d{1,2}-\d{4}$")),
    ("Named Month (DD-MMM-YYYY)", re.compile(r"^\d{1,2}-[A-Za-z]{3}-\d{4}$")),
]


def sanitize_filename(filename: str) -> str:
    base = Path(filename).name
    return re.sub(r"[^A-Za-z0-9._-]", "_", base) or "dataset.csv"


def compute_sha256(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def save_immutable_file(audit_id: str, dataset_id: str, filename: str, content: bytes, sha256_hex: str) -> Path:
    audit_dir = settings.upload_dir / audit_id
    audit_dir.mkdir(parents=True, exist_ok=True)
    safe_name = sanitize_filename(filename)
    dest = audit_dir / f"{dataset_id}_{sha256_hex[:12]}_{safe_name}"
    if dest.exists() and compute_sha256(dest.read_bytes()) == sha256_hex:
        return dest
    dest.write_bytes(content)
    try:
        os.chmod(dest, stat.S_IREAD | stat.S_IRGRP | stat.S_IROTH)
    except OSError:
        pass
    return dest


def detect_encoding(raw_bytes: bytes) -> str:
    if raw_bytes.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    sample = raw_bytes[:65536]
    result = chardet.detect(sample)
    encoding = (result.get("encoding") or "utf-8").lower()
    if encoding in {"ascii", "utf8"}:
        return "utf-8"
    return encoding


def load_dataframe_from_bytes(filename: str, content: bytes) -> tuple[pl.DataFrame, str]:
    ext = Path(filename).suffix.lower()
    if ext == ".csv" or ext == ".txt":
        encoding = detect_encoding(content)
        text = content.decode(encoding, errors="replace")
        df = pl.read_csv(
            io.StringIO(text),
            infer_schema_length=1000,
            ignore_errors=True,
            try_parse_dates=False,
        )
        return df, encoding
    if ext in {".xlsx", ".xls"}:
        pdf = pd.read_excel(io.BytesIO(content), engine="openpyxl" if ext == ".xlsx" else None)
        for col in pdf.columns:
            if pd.api.types.is_datetime64_any_dtype(pdf[col]):
                pdf[col] = pdf[col].dt.strftime("%Y-%m-%d %H:%M:%S").fillna("")
        df = pl.from_pandas(pdf)
        return df, "binary/xlsx"
    if ext == ".json":
        encoding = detect_encoding(content)
        text = content.decode(encoding, errors="replace")
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            for key in ("data", "records", "rows", "items", "transactions"):
                if key in parsed and isinstance(parsed[key], list):
                    parsed = parsed[key]
                    break
            else:
                parsed = [parsed]
        if not isinstance(parsed, list):
            raise ValueError("JSON upload must contain an array of records or a wrapper object with a list.")
        pdf = pd.DataFrame(parsed)
        df = pl.from_pandas(pdf)
        return df, encoding
    raise ValueError(f"Unsupported file format '{ext}'. Supported formats: CSV, XLSX, JSON.")


def load_dataframe_from_path(file_path: str | Path) -> pl.DataFrame:
    path = Path(file_path)
    content = path.read_bytes()
    df, _ = load_dataframe_from_bytes(path.name, content)
    return df


def _normalize_col_name(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", name.strip().lower()).strip("_")


def _score_column_match(canonical: str, source_col: str, series: pl.Series) -> float:
    norm = _normalize_col_name(source_col)
    aliases = FIELD_ALIASES.get(canonical, [canonical])

    if norm == canonical:
        base = 1.0
    elif norm in aliases:
        idx = aliases.index(norm)
        base = max(0.84, 0.98 - idx * 0.015)
    else:
        best_sim = max(SequenceMatcher(None, norm, alias).ratio() for alias in aliases)
        # Bonus if alias is a token inside normalized name
        token_bonus = 0.08 if any(alias in norm for alias in aliases[:4]) else 0.0
        base = min(0.82, best_sim + token_bonus)

    # Value-type heuristics
    non_null = series.drop_nulls().head(50)
    if len(non_null) > 0:
        sample_strs = [str(v).strip() for v in non_null.to_list() if str(v).strip() != ""]
        if canonical in {"amount", "unit_price", "quantity"} and sample_strs:
            numeric_hits = sum(
                1 for s in sample_strs if re.match(r"^-?[\$€£,]?\d+(\.\d+)?$", s.replace(",", ""))
            )
            ratio = numeric_hits / len(sample_strs)
            if ratio > 0.7:
                base += 0.06
            elif ratio < 0.2:
                base -= 0.25
        elif canonical == "date" and sample_strs:
            date_hits = sum(
                1 for s in sample_strs if any(pat.match(s) for _, pat in DATE_PATTERNS)
            )
            ratio = date_hits / len(sample_strs)
            if ratio > 0.6:
                base += 0.08
            elif ratio < 0.1:
                base -= 0.25

    return max(0.0, min(1.0, round(base, 3)))


def infer_column_mapping(df: pl.DataFrame, dataset_type: str = "transactions") -> dict[str, dict[str, Any]]:
    columns = list(df.columns)
    candidates: list[tuple[float, str, str]] = []

    for canonical in CANONICAL_FIELDS:
        for col in columns:
            score = _score_column_match(canonical, col, df[col])
            if score >= 0.55:
                candidates.append((score, canonical, col))

    candidates.sort(key=lambda x: x[0], reverse=True)

    assigned_fields: dict[str, dict[str, Any]] = {}
    used_cols: set[str] = set()

    # Prioritize dataset-specific primary reference fields first
    priority_order = list(CANONICAL_FIELDS)
    if dataset_type == "purchase_orders":
        priority_order = ["po_reference", "vendor_id", "vendor_name", "unit_price", "quantity", "amount", "date"]
    elif dataset_type == "grns":
        priority_order = ["grn_reference", "po_reference", "vendor_id", "vendor_name", "quantity", "date"]

    for field in priority_order:
        field_cands = [c for c in candidates if c[1] == field and c[2] not in used_cols]
        if field_cands:
            best_score, _, best_col = field_cands[0]
            assigned_fields[field] = {"source_column": best_col, "confidence": best_score}
            used_cols.add(best_col)

    for canonical in CANONICAL_FIELDS:
        if canonical not in assigned_fields:
            field_cands = [c for c in candidates if c[1] == canonical and c[2] not in used_cols]
            if field_cands:
                best_score, _, best_col = field_cands[0]
                assigned_fields[canonical] = {"source_column": best_col, "confidence": best_score}
                used_cols.add(best_col)
            else:
                assigned_fields[canonical] = {"source_column": None, "confidence": 0.0}

    return assigned_fields


def _json_safe_value(val: Any) -> Any:
    if val is None:
        return None
    if isinstance(val, (str, int, float, bool)):
        if isinstance(val, float) and (val != val):  # NaN
            return None
        return val
    return str(val)


def run_preflight_diagnostics(
    df: pl.DataFrame,
    encoding: str,
    inferred_mapping: dict[str, dict[str, Any]],
    dataset_type: str = "transactions",
) -> dict[str, Any]:
    row_count = df.height
    column_count = df.width
    columns = list(df.columns)

    # Identify primary key column for null check
    pk_field = "transaction_id"
    if dataset_type == "purchase_orders":
        pk_field = "po_reference"
    elif dataset_type == "grns":
        pk_field = "grn_reference"

    pk_col = inferred_mapping.get(pk_field, {}).get("source_column")
    if not pk_col and columns:
        pk_col = columns[0]

    null_primary_keys = 0
    if pk_col and pk_col in df.columns:
        s = df[pk_col]
        null_primary_keys = int(s.null_count() + (s.cast(pl.Utf8).str.strip_chars() == "").sum())

    duplicate_rows = int(df.is_duplicated().sum()) if row_count > 0 else 0

    date_formats: set[str] = set()
    date_col = inferred_mapping.get("date", {}).get("source_column")
    if date_col and date_col in df.columns:
        sample_dates = df[date_col].drop_nulls().head(1000).to_list()
        for raw in sample_dates:
            text = str(raw).strip()
            if not text:
                continue
            matched = False
            for label, pat in DATE_PATTERNS:
                if pat.match(text):
                    date_formats.add(label)
                    matched = True
                    break
            if not matched:
                date_formats.add("Other / Freeform")

    sample_rows = [
        {k: _json_safe_value(v) for k, v in row.items()}
        for row in df.head(8).to_dicts()
    ]

    return {
        "encoding": encoding,
        "row_count": row_count,
        "column_count": column_count,
        "columns": columns,
        "primary_key_column": pk_col,
        "null_primary_keys": null_primary_keys,
        "duplicate_rows": duplicate_rows,
        "date_formats": sorted(date_formats) if date_formats else ["No date column detected"],
        "sample_rows": sample_rows,
    }
