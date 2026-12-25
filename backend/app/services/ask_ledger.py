from __future__ import annotations

import json
import re
from typing import Any

import duckdb
from openai import AsyncOpenAI
import pandas as pd
import polars as pl

from app.config import settings
from app.models.db import Dataset
from app.services.ingestion import _json_safe_value, load_dataframe_from_path
from app.services.normalizer import build_normalized_dataframe


FORBIDDEN_SQL_KEYWORDS = re.compile(
    r"\b("
    r"DROP|DELETE|UPDATE|INSERT|ALTER|ATTACH|DETACH|COPY|CREATE|REPLACE|"
    r"TRUNCATE|GRANT|REVOKE|PRAGMA|CALL|EXPORT|IMPORT|INSTALL|LOAD|VACUUM|"
    r"EXECUTE|SET|USE|MERGE|READ_CSV|READ_CSV_AUTO|READ_PARQUET|READ_JSON|"
    r"READ_JSON_AUTO|GLOB|HTTPFS|SQLITE_SCAN|POSTGRES_SCAN|SYSTEM"
    r")\b",
    re.IGNORECASE,
)

_TRAILING_LIMIT_RE = re.compile(r"\bLIMIT\s+(\d+)\s*$", re.IGNORECASE)


def _strip_single_quoted_literals(sql: str) -> str:
    return re.sub(r"'(?:[^']|'')*'", "''", sql)


def validate_safe_select_sql(raw_sql: str, max_limit: int = 500) -> str:
    """Strictly validate that SQL is a single read-only SELECT / WITH...SELECT statement with LIMIT <= 500."""
    sql = raw_sql.strip()
    if sql.startswith("```"):
        sql = re.sub(r"^```(?:sql)?\s*", "", sql, flags=re.IGNORECASE)
        sql = re.sub(r"\s*```$", "", sql)
        sql = sql.strip()

    if not sql:
        raise ValueError("Generated SQL query is empty.")

    if "--" in sql or "/*" in sql or "*/" in sql:
        raise ValueError("SQL comments are not allowed in Ask Your Ledger queries.")

    # Allow at most one trailing semicolon
    if sql.endswith(";"):
        sql = sql[:-1].strip()

    if ";" in sql:
        raise ValueError("Multiple SQL statements or embedded semicolons are forbidden.")

    if not re.match(r"^(SELECT|WITH)\b", sql, re.IGNORECASE):
        raise ValueError("Only read-only SELECT or WITH ... SELECT statements are permitted.")

    if re.match(r"^WITH\b", sql, re.IGNORECASE) and not re.search(r"\bSELECT\b", sql, re.IGNORECASE):
        raise ValueError("WITH CTE query must contain a SELECT statement.")

    unquoted = _strip_single_quoted_literals(sql)
    match_bad = FORBIDDEN_SQL_KEYWORDS.search(unquoted)
    if match_bad:
        raise ValueError(f"Forbidden SQL keyword detected: '{match_bad.group(1).upper()}'.")

    # Enforce LIMIT <= max_limit
    m_lim = _TRAILING_LIMIT_RE.search(sql)
    if m_lim:
        n = int(m_lim.group(1))
        if n > max_limit or n <= 0:
            sql = _TRAILING_LIMIT_RE.sub(f"LIMIT {max_limit}", sql)
    else:
        sql = f"{sql} LIMIT {max_limit}"

    return sql


def _sanitize_col_name(name: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_]", "_", str(name).strip()).strip("_").lower()
    return cleaned or "col"


def _build_ask_dataframe(dataset: Dataset) -> tuple[pd.DataFrame, list[dict[str, str]]]:
    df_raw = load_dataframe_from_path(dataset.file_path)
    mapping = dataset.confirmed_mapping_json or {
        k: v.get("source_column") for k, v in (dataset.inferred_mapping_json or {}).items()
    }
    norm_df, _ = build_normalized_dataframe(df_raw, mapping, default_id_prefix="TX")
    pdf = pd.DataFrame(norm_df.to_dict(as_series=False))
    if "tx_date_str" in pdf.columns and "tx_date" not in pdf.columns:
        pdf = pdf.rename(columns={"tx_date_str": "tx_date"})
    if "tx_timestamp" in pdf.columns:
        pdf["tx_timestamp"] = pd.to_datetime(pdf["tx_timestamp"], errors="coerce")

    # Include any non-canonical extra columns from the uploaded dataset for richer ad-hoc queries
    existing_cols = {c.lower() for c in pdf.columns}
    for raw_col in df_raw.columns:
        safe = _sanitize_col_name(raw_col)
        if safe not in existing_cols and safe not in {"tx_date", "tx_timestamp"}:
            series = df_raw[raw_col]
            if series.dtype in (pl.Int8, pl.Int16, pl.Int32, pl.Int64, pl.Float32, pl.Float64):
                pdf[safe] = series.to_list()
            else:
                pdf[safe] = series.cast(pl.Utf8, strict=False).to_list()
            existing_cols.add(safe)

    return pdf, _describe_schema_only(pdf)


def _describe_schema_only(pdf: pd.DataFrame) -> list[dict[str, str]]:
    """Return ONLY column names, DuckDB types, and anonymized format hints (never raw rows)."""
    conn = duckdb.connect(":memory:")
    try:
        conn.register("_schema_probe", pdf.head(0))
        desc = conn.execute("DESCRIBE _schema_probe").fetchall()
    finally:
        conn.close()

    schema: list[dict[str, str]] = []
    for col_name, col_type, *_ in desc:
        upper_t = str(col_type).upper()
        if "TIMESTAMP" in upper_t or "DATE" in upper_t:
            fmt = "YYYY-MM-DD HH:MM:SS (supports DAYOFWEEK, EXTRACT, DATE_TRUNC)"
        elif any(k in upper_t for k in ("DOUBLE", "FLOAT", "DECIMAL", "INT", "BIGINT")):
            fmt = "numeric value (e.g., 12500.50)"
        else:
            fmt = "text string (use LOWER(col) LIKE '%term%' for case-insensitive matching)"
        schema.append({"column": str(col_name), "type": str(col_type), "format_hint": fmt})
    return schema


def _parse_human_number(num_str: str, suffix: str | None) -> float:
    val = float(num_str.replace(",", ""))
    if suffix:
        s = suffix.lower()
        if s == "k":
            val *= 1_000
        elif s in {"lakh", "lakhs"}:
            val *= 100_000
        elif s in {"cr", "crore", "crores"}:
            val *= 10_000_000
        elif s in {"m", "million"}:
            val *= 1_000_000
    return val


def _deterministic_nl_to_sql(question: str, schema: list[dict[str, str]]) -> str:
    q = question.strip()
    q_low = q.lower()
    col_names = {c["column"] for c in schema}

    where_clauses: list[str] = []

    # Weekend / Off-hours
    if any(w in q_low for w in ("weekend", "saturday", "sunday")):
        where_clauses.append("DAYOFWEEK(tx_timestamp) IN (0, 6)")
    if any(w in q_low for w in ("off-hours", "off hours", "after hours", "night")):
        where_clauses.append("(EXTRACT('hour' FROM tx_timestamp) >= 21 OR EXTRACT('hour' FROM tx_timestamp) < 7)")

    # Amount comparisons
    num_pat = r"(?:₹|\$|€|rs\.?|inr|usd)?\s*([\d,]+(?:\.\d+)?)\s*(k|lakh|lakhs|cr|crore|crores|m|million)?\b"
    between_m = re.search(rf"\bbetween\s+{num_pat}\s+and\s+{num_pat}", q_low)
    if between_m:
        low_v = _parse_human_number(between_m.group(1), between_m.group(2))
        high_v = _parse_human_number(between_m.group(3), between_m.group(4))
        where_clauses.append(f"amount BETWEEN {min(low_v, high_v):g} AND {max(low_v, high_v):g}")
    else:
        gt_m = re.search(
            rf"(?:over|above|greater than|more than|exceeding|at least|>=|>)\s+{num_pat}",
            q_low,
        )
        if gt_m:
            v = _parse_human_number(gt_m.group(1), gt_m.group(2))
            op = ">=" if "at least" in gt_m.group(0) or ">=" in gt_m.group(0) else ">"
            where_clauses.append(f"amount {op} {v:g}")

        lt_m = re.search(
            rf"(?:under|below|less than|at most|<=|<)\s+{num_pat}",
            q_low,
        )
        if lt_m:
            v = _parse_human_number(lt_m.group(1), lt_m.group(2))
            op = "<=" if "at most" in lt_m.group(0) or "<=" in lt_m.group(0) else "<"
            where_clauses.append(f"amount {op} {v:g}")

    if "negative" in q_low:
        where_clauses.append("amount < 0")
    if re.search(r"\bzero\b", q_low):
        where_clauses.append("amount = 0")
    if "round" in q_low and any(w in q_low for w in ("amount", "number", "invoice", "transaction")):
        where_clauses.append("ABS(amount) >= 1000 AND CAST(ROUND(ABS(amount), 0) AS BIGINT) % 1000 = 0")

    # Missing PO / GRN
    if re.search(r"\b(?:without|missing|no|blank)\s+po\b", q_low):
        where_clauses.append("COALESCE(TRIM(po_reference), '') = ''")
    if re.search(r"\b(?:without|missing|no|blank)\s+grn\b", q_low):
        where_clauses.append("COALESCE(TRIM(grn_reference), '') = ''")

    # Year filter
    yr_m = re.search(r"\b(202[0-9])\b", q_low)
    if yr_m:
        where_clauses.append(f"EXTRACT('year' FROM tx_timestamp) = {yr_m.group(1)}")

    # Vendor filter ("from ABC Ltd", "for vendor X", "vendor 'X'")
    vendor_term: str | None = None
    quoted_v = re.search(r"(?:vendor|supplier|from|for)\s+['\"]([^'\"]+)['\"]", q, re.IGNORECASE)
    if quoted_v:
        vendor_term = quoted_v.group(1).strip()
    else:
        plain_v = re.search(
            r"\b(?:from|vendor|supplier)\s+([A-Za-z0-9][A-Za-z0-9 &.,'-]{1,45}?)(?=\s+(?:over|under|above|below|with|without|in|on|during|exceeding|greater|less|between|posted|invoices?|transactions?)\b|$)",
            q,
            re.IGNORECASE,
        )
        if plain_v:
            cand = plain_v.group(1).strip(" .,?!")
            if cand.lower() not in {"the", "all", "any", "this", "dataset", "ledger", "weekend", "saturday", "sunday"}:
                vendor_term = cand
    if vendor_term:
        escaped = vendor_term.lower().replace("'", "''")
        where_clauses.append(f"(LOWER(vendor_name) LIKE '%{escaped}%' OR LOWER(vendor_id) LIKE '%{escaped}%')")

    where_sql = f" WHERE {' AND '.join(where_clauses)}" if where_clauses else ""

    # Duplicate invoice aggregation question
    if "duplicate" in q_low and "invoice" in q_low:
        return (
            "SELECT vendor_name, invoice_no, amount, COUNT(*) AS duplicate_count, SUM(amount) AS total_exposure "
            f"FROM ledger_data{where_sql} "
            "GROUP BY vendor_name, invoice_no, amount "
            "HAVING COUNT(*) > 1 "
            "ORDER BY duplicate_count DESC, amount DESC LIMIT 200"
        )

    # Aggregation by vendor
    if any(p in q_low for p in ("by vendor", "per vendor", "vendor summary", "top vendor", "each vendor")):
        return (
            "SELECT vendor_name, COUNT(*) AS transaction_count, ROUND(SUM(amount), 2) AS total_amount, "
            "ROUND(AVG(amount), 2) AS avg_amount, ROUND(MAX(amount), 2) AS max_amount "
            f"FROM ledger_data{where_sql} "
            "GROUP BY vendor_name "
            "ORDER BY total_amount DESC LIMIT 100"
        )

    # Count / Total summary
    if re.match(r"^(?:how many|count)\b", q_low) and "show" not in q_low and "list" not in q_low:
        return f"SELECT COUNT(*) AS matching_count, ROUND(COALESCE(SUM(amount), 0), 2) AS total_amount FROM ledger_data{where_sql} LIMIT 1"

    # Top N limit
    top_m = re.search(r"\btop\s+(\d+)\b", q_low)
    limit = min(int(top_m.group(1)), 500) if top_m else 200

    select_cols = [
        c
        for c in (
            "transaction_id",
            "tx_date",
            "vendor_name",
            "invoice_no",
            "po_reference",
            "grn_reference",
            "amount",
            "quantity",
            "unit_price",
        )
        if c in col_names
    ]
    cols_sql = ", ".join(select_cols) if select_cols else "*"
    order_dir = "ASC" if any(w in q_low for w in ("smallest", "lowest", "oldest")) else "DESC"
    order_col = "tx_timestamp" if any(w in q_low for w in ("recent", "latest", "oldest", "chronological")) else "amount"
    return f"SELECT {cols_sql} FROM ledger_data{where_sql} ORDER BY {order_col} {order_dir} LIMIT {limit}"


async def ask_your_ledger(dataset: Dataset, question: str) -> dict[str, Any]:
    """Translate a natural-language audit question into validated DuckDB SQL and execute it."""
    pdf, schema = _build_ask_dataframe(dataset)

    used_llm = False
    model_name = "deterministic-nl-parser"
    candidate_sql = ""

    if settings.openai_api_key or settings.openai_base_url:
        try:
            system_msg = (
                "You are an expert DuckDB SQL generator for financial audit datasets.\n"
                "Translate the user's question into a SINGLE read-only DuckDB SELECT (or WITH ... SELECT) query.\n"
                "Rules:\n"
                "1. Query ONLY the table named `ledger_data`.\n"
                "2. Use ONLY columns listed in the schema below. Never invent columns or read external files.\n"
                "3. Always include LIMIT <= 500.\n"
                "4. For case-insensitive text matching, use LOWER(col) LIKE '%term%'.\n"
                "5. Return ONLY raw SQL with no explanation or markdown."
            )
            user_msg = json.dumps(
                {
                    "table_name": "ledger_data",
                    "schema": schema,
                    "question": question,
                },
                indent=2,
            )
            client = AsyncOpenAI(
                api_key=settings.openai_api_key or "ollama",
                base_url=settings.openai_base_url,
                timeout=20.0,
            )
            resp = await client.chat.completions.create(
                model=settings.openai_model,
                temperature=0.0,
                messages=[
                    {"role": "system", "content": system_msg},
                    {"role": "user", "content": user_msg},
                ],
            )
            llm_sql = (resp.choices[0].message.content or "").strip()
            if llm_sql:
                candidate_sql = validate_safe_select_sql(llm_sql, max_limit=500)
                used_llm = True
                model_name = settings.openai_model
        except ValueError:
            raise
        except Exception:
            candidate_sql = ""

    if not candidate_sql:
        candidate_sql = validate_safe_select_sql(_deterministic_nl_to_sql(question, schema), max_limit=500)

    conn = duckdb.connect(":memory:")
    try:
        conn.register("_ledger_src", pdf)
        conn.execute("CREATE TABLE ledger_data AS SELECT * FROM _ledger_src")
        cursor = conn.execute(candidate_sql)
        col_names = [d[0] for d in (cursor.description or [])]
        raw_rows = cursor.fetchall()
    except duckdb.Error as exc:
        raise ValueError(f"DuckDB SQL execution failed: {exc}") from exc
    finally:
        conn.close()

    rows = [
        {col: _json_safe_value(val) for col, val in zip(col_names, row)}
        for row in raw_rows
    ]
    return {
        "question": question,
        "sql": candidate_sql,
        "columns": col_names,
        "rows": rows,
        "row_count": len(rows),
        "used_llm": used_llm,
        "model": model_name,
    }
