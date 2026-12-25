from __future__ import annotations

import csv
from datetime import datetime, timezone
import io
import re
from typing import Any
import uuid

import duckdb
import pandas as pd
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.models.db import Audit, AuditLog, Dataset, TransactionFinding
from app.models.schemas import (
    DatasetFormulaRequest,
    DatasetJoinRequest,
    DatasetTransformRequest,
    TransformStep,
)
from app.services.ingestion import (
    _json_safe_value,
    compute_sha256,
    infer_column_mapping,
    load_dataframe_from_bytes,
    load_dataframe_from_path,
    run_preflight_diagnostics,
    save_immutable_file,
)
from app.services.integrity import _numeric_expr, _quote_ident


_DISALLOWED_SQL_RE = re.compile(
    r"\b(DROP|DELETE|INSERT|UPDATE|ALTER|CREATE|ATTACH|DETACH|COPY|EXPORT|IMPORT|PRAGMA|"
    r"CALL|LOAD|INSTALL|EXEC|EXECUTE|UNION|READ_CSV|READ_PARQUET|READ_JSON|READ_TEXT|"
    r"GLOB|SYSTEM|TRUNCATE|VACUUM)\b",
    re.IGNORECASE,
)


def _translate_excel_if(expr: str) -> str:
    """Translate Excel IF(cond, true_expr, false_expr) calls into SQL CASE WHEN ... END."""
    out = expr
    while True:
        match = re.search(r"\bIF\s*\(", out, re.IGNORECASE)
        if not match:
            break
        start = match.start()
        open_paren = match.end() - 1
        depth = 0
        args: list[str] = []
        arg_start = open_paren + 1
        in_str: str | None = None
        end_pos = -1

        i = open_paren
        while i < len(out):
            ch = out[i]
            if in_str:
                if ch == in_str:
                    if i + 1 < len(out) and out[i + 1] == in_str:
                        i += 2
                        continue
                    in_str = None
            else:
                if ch in ("'", '"'):
                    in_str = ch
                elif ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
                    if depth == 0:
                        args.append(out[arg_start:i].strip())
                        end_pos = i
                        break
                elif ch == "," and depth == 1:
                    args.append(out[arg_start:i].strip())
                    arg_start = i + 1
            i += 1

        if end_pos == -1 or len(args) != 3:
            raise ValueError("Excel IF() requires exactly 3 arguments: IF(condition, true_value, false_value).")

        replacement = f"(CASE WHEN {args[0]} THEN {args[1]} ELSE {args[2]} END)"
        out = out[:start] + replacement + out[end_pos + 1 :]
    return out


def compile_formula_expression(expression: str) -> str:
    expr = (expression or "").strip()
    if not expr:
        raise ValueError("Formula expression cannot be empty.")
    if ";" in expr or "--" in expr or "/*" in expr or "*/" in expr:
        raise ValueError("Disallowed SQL syntax (semicolons or comments) in formula expression.")
    bad = _DISALLOWED_SQL_RE.search(expr)
    if bad:
        raise ValueError(f"Disallowed SQL keyword '{bad.group(1).upper()}' in formula expression.")

    compiled = _translate_excel_if(expr)
    compiled = re.sub(r"\bDATEDIFF\s*\(", "DATE_DIFF(", compiled, flags=re.IGNORECASE)
    return compiled


def _load_source_df(dataset: Dataset) -> Any:
    src = dataset.source_file_path or dataset.file_path
    return load_dataframe_from_path(src)


def _table_columns(conn: duckdb.DuckDBPyConnection, tbl: str) -> list[str]:
    return [r[1] for r in conn.execute(f"PRAGMA table_info('{tbl}')").fetchall() if r[1] != "_pq_row_id"]


def _execute_steps_in_duckdb(
    conn: duckdb.DuckDBPyConnection,
    steps: list[TransformStep],
) -> tuple[str, list[str]]:
    curr = "pq_0"
    for idx, step in enumerate(steps):
        nxt = f"pq_{idx + 1}"
        cols = _table_columns(conn, curr)
        col_set = set(cols)

        if step.type in {"TRIM", "UPPERCASE", "LOWERCASE", "FILL_DOWN", "REPLACE_VALUE", "CHANGE_TYPE", "DROP_COLUMN", "RENAME_COLUMN", "SPLIT_COLUMN"}:
            if not step.column or step.column not in col_set:
                raise ValueError(f"Step {idx + 1} ({step.type}): unknown column '{step.column}'.")

        if step.type == "TRIM":
            exprs = [
                f"TRIM(CAST({_quote_ident(c)} AS VARCHAR)) AS {_quote_ident(c)}" if c == step.column else _quote_ident(c)
                for c in cols
            ]
            conn.execute(f"CREATE TABLE {nxt} AS SELECT _pq_row_id, {', '.join(exprs)} FROM {curr}")

        elif step.type == "UPPERCASE":
            exprs = [
                f"UPPER(CAST({_quote_ident(c)} AS VARCHAR)) AS {_quote_ident(c)}" if c == step.column else _quote_ident(c)
                for c in cols
            ]
            conn.execute(f"CREATE TABLE {nxt} AS SELECT _pq_row_id, {', '.join(exprs)} FROM {curr}")

        elif step.type == "LOWERCASE":
            exprs = [
                f"LOWER(CAST({_quote_ident(c)} AS VARCHAR)) AS {_quote_ident(c)}" if c == step.column else _quote_ident(c)
                for c in cols
            ]
            conn.execute(f"CREATE TABLE {nxt} AS SELECT _pq_row_id, {', '.join(exprs)} FROM {curr}")

        elif step.type == "REMOVE_DUPLICATES":
            key_cols = [c for c in (step.columns or cols) if c in col_set]
            if not key_cols:
                key_cols = cols
            part = ", ".join(_quote_ident(c) for c in key_cols)
            col_list = ", ".join(_quote_ident(c) for c in cols)
            conn.execute(
                f"""
                CREATE TABLE {nxt} AS
                WITH ranked AS (
                    SELECT _pq_row_id, {col_list},
                           ROW_NUMBER() OVER (PARTITION BY {part} ORDER BY _pq_row_id) AS _rn
                    FROM {curr}
                )
                SELECT _pq_row_id, {col_list} FROM ranked WHERE _rn = 1 ORDER BY _pq_row_id
                """
            )

        elif step.type == "FILL_DOWN":
            q = _quote_ident(step.column)  # type: ignore[arg-type]
            exprs = []
            for c in cols:
                if c == step.column:
                    exprs.append(
                        f"LAST_VALUE(NULLIF(TRIM(CAST({q} AS VARCHAR)), '') IGNORE NULLS) "
                        f"OVER (ORDER BY _pq_row_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {q}"
                    )
                else:
                    exprs.append(_quote_ident(c))
            conn.execute(f"CREATE TABLE {nxt} AS SELECT _pq_row_id, {', '.join(exprs)} FROM {curr} ORDER BY _pq_row_id")

        elif step.type == "REPLACE_VALUE":
            find_val = step.find_value or ""
            rep_val = step.replace_value or ""
            q = _quote_ident(step.column)  # type: ignore[arg-type]
            params: list[Any] = []
            exprs = []
            for c in cols:
                if c == step.column:
                    if step.match_case:
                        exprs.append(f"REPLACE(COALESCE(CAST({q} AS VARCHAR), ''), ?, ?) AS {q}")
                        params.extend([find_val, rep_val])
                    else:
                        escaped_find = re.escape(find_val)
                        exprs.append(f"REGEXP_REPLACE(COALESCE(CAST({q} AS VARCHAR), ''), ?, ?, 'i') AS {q}")
                        params.extend([escaped_find, rep_val])
                else:
                    exprs.append(_quote_ident(c))
            conn.execute(f"CREATE TABLE {nxt} AS SELECT _pq_row_id, {', '.join(exprs)} FROM {curr}", params)

        elif step.type == "CHANGE_TYPE":
            target = step.target_type or "VARCHAR"
            q = _quote_ident(step.column)  # type: ignore[arg-type]
            exprs = []
            for c in cols:
                if c == step.column:
                    if target in {"DOUBLE", "BIGINT"}:
                        num_expr = _numeric_expr(c)
                        cast_expr = f"TRY_CAST(ROUND({num_expr}, 0) AS BIGINT)" if target == "BIGINT" else num_expr
                        exprs.append(f"{cast_expr} AS {q}")
                    elif target == "DATE":
                        exprs.append(f"TRY_CAST(NULLIF(TRIM(CAST({q} AS VARCHAR)), '') AS DATE) AS {q}")
                    else:
                        exprs.append(f"CAST({q} AS VARCHAR) AS {q}")
                else:
                    exprs.append(_quote_ident(c))
            conn.execute(f"CREATE TABLE {nxt} AS SELECT _pq_row_id, {', '.join(exprs)} FROM {curr}")

        elif step.type == "DROP_COLUMN":
            remaining = [_quote_ident(c) for c in cols if c != step.column]
            if not remaining:
                raise ValueError("Cannot drop the last remaining column.")
            conn.execute(f"CREATE TABLE {nxt} AS SELECT _pq_row_id, {', '.join(remaining)} FROM {curr}")

        elif step.type == "RENAME_COLUMN":
            new_name = (step.new_name or "").strip()
            if not new_name:
                raise ValueError("New column name cannot be empty.")
            if new_name in col_set and new_name != step.column:
                raise ValueError(f"Column '{new_name}' already exists.")
            exprs = [
                f"{_quote_ident(c)} AS {_quote_ident(new_name)}" if c == step.column else _quote_ident(c)
                for c in cols
            ]
            conn.execute(f"CREATE TABLE {nxt} AS SELECT _pq_row_id, {', '.join(exprs)} FROM {curr}")

        elif step.type == "SPLIT_COLUMN":
            q = _quote_ident(step.column)  # type: ignore[arg-type]
            prefix = (step.into_prefix or f"{step.column}_part").strip()
            max_parts = max(2, min(12, int(step.max_parts or 4)))
            params = []
            if step.regex:
                arr_expr = f"REGEXP_SPLIT_TO_ARRAY(COALESCE(CAST({q} AS VARCHAR), ''), ?)"
                params.append(step.regex)
            else:
                delim = step.delimiter if step.delimiter is not None else "-"
                arr_expr = f"STR_SPLIT(COALESCE(CAST({q} AS VARCHAR), ''), ?)"
                params.append(delim)

            part_exprs = [
                f"NULLIF(TRIM(_parts[{p}]), '') AS {_quote_ident(f'{prefix}_{p}')}"
                for p in range(1, max_parts + 1)
            ]
            orig_select = ", ".join(_quote_ident(c) for c in cols)
            conn.execute(
                f"""
                CREATE TABLE {nxt} AS
                WITH split_cte AS (
                    SELECT _pq_row_id, {orig_select}, {arr_expr} AS _parts
                    FROM {curr}
                )
                SELECT _pq_row_id, {orig_select}, {', '.join(part_exprs)}
                FROM split_cte
                """,
                params,
            )

        elif step.type == "ADD_FORMULA":
            col_name = (step.column_name or "").strip()
            if not col_name:
                raise ValueError("Formula column_name cannot be empty.")
            compiled = compile_formula_expression(step.expression or "")
            orig_cols = [c for c in cols if c != col_name]
            orig_select = ", ".join(_quote_ident(c) for c in orig_cols)
            q_new = _quote_ident(col_name)
            prefix = f"{orig_select}, " if orig_select else ""
            conn.execute(
                f"CREATE TABLE {nxt} AS SELECT _pq_row_id, {prefix}({compiled}) AS {q_new} FROM {curr} ORDER BY _pq_row_id"
            )

        curr = nxt

    return curr, _table_columns(conn, curr)


def apply_transform_pipeline(
    session: Session,
    dataset: Dataset,
    payload: DatasetTransformRequest,
) -> dict[str, Any]:
    """Replay Power Query steps non-destructively from immutable source_file_path."""
    df = _load_source_df(dataset)
    orig_cols = list(df.columns)
    pdf = pd.DataFrame({col: df[col].to_list() for col in orig_cols}) if orig_cols else pd.DataFrame()
    pdf.insert(0, "_pq_row_id", range(len(pdf)))

    conn = duckdb.connect(":memory:")
    try:
        conn.register("_pq_src", pdf)
        conn.execute("CREATE TABLE pq_0 AS SELECT * FROM _pq_src")
        final_tbl, final_cols = _execute_steps_in_duckdb(conn, payload.steps)

        total_rows = int(conn.execute(f"SELECT COUNT(*) FROM {final_tbl}").fetchone()[0])
        col_select = ", ".join(_quote_ident(c) for c in final_cols)

        if payload.preview_only:
            sample_tuples = conn.execute(
                f"SELECT {col_select} FROM {final_tbl} ORDER BY _pq_row_id LIMIT 100"
            ).fetchall()
            preview_rows = [
                {final_cols[i]: _json_safe_value(r[i]) for i in range(len(final_cols))}
                for r in sample_tuples
            ]
            return {
                "preview_only": True,
                "columns": final_cols,
                "rows": preview_rows,
                "row_count": total_rows,
                "transform_pipeline": [s.model_dump() for s in payload.steps],
            }

        all_tuples = conn.execute(
            f"SELECT {col_select} FROM {final_tbl} ORDER BY _pq_row_id"
        ).fetchall()
    finally:
        conn.close()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(final_cols)
    writer.writerows(all_tuples)
    csv_bytes = buf.getvalue().encode("utf-8")

    if not dataset.source_file_path:
        dataset.source_file_path = dataset.file_path

    sha256_hex = compute_sha256(csv_bytes)
    derived_name = f"pq_{dataset.filename.replace('.xlsx', '.csv').replace('.json', '.csv')}"
    dest_path = save_immutable_file(dataset.audit_id, dataset.id, derived_name, csv_bytes, sha256_hex)

    new_df, encoding = load_dataframe_from_bytes(derived_name, csv_bytes)
    inferred = infer_column_mapping(new_df, dataset_type=dataset.dataset_type)
    diagnostics = run_preflight_diagnostics(new_df, encoding, inferred, dataset_type=dataset.dataset_type)

    # Preserve existing mapped columns that still exist
    final_col_set = set(final_cols)
    confirmed_map = {
        k: (v if v in final_col_set else inferred.get(k, {}).get("source_column"))
        for k, v in (dataset.confirmed_mapping_json or {}).items()
    }

    dataset.file_path = str(dest_path)
    dataset.sha256_hash = sha256_hex
    dataset.file_size_bytes = len(csv_bytes)
    dataset.row_count = int(len(new_df))
    dataset.diagnostics_json = diagnostics
    dataset.inferred_mapping_json = inferred
    dataset.confirmed_mapping_json = confirmed_map
    dataset.transform_pipeline = [s.model_dump() for s in payload.steps]

    # Invalidate stale findings until CAATs are re-run on transformed data
    session.execute(delete(TransactionFinding).where(TransactionFinding.audit_id == dataset.audit_id))
    audit = session.execute(select(Audit).where(Audit.id == dataset.audit_id)).scalar_one_or_none()
    if audit:
        audit.summary_json = None
        audit.status = "uploaded"
        audit.updated_at = datetime.now(timezone.utc)

    session.add(
        AuditLog(
            audit_id=dataset.audit_id,
            action="DATASET_TRANSFORMED",
            actor="Lead Auditor",
            details_json={
                "dataset_id": dataset.id,
                "filename": dataset.filename,
                "step_count": len(payload.steps),
                "steps": [s.model_dump() for s in payload.steps],
                "sha256_hash": sha256_hex,
                "row_count": int(len(new_df)),
            },
        )
    )
    session.commit()
    session.refresh(dataset)

    preview_rows = [
        {k: _json_safe_value(v) for k, v in row.items()}
        for row in new_df.head(100).to_dict(orient="records")
    ]
    return {
        "preview_only": False,
        "columns": final_cols,
        "rows": preview_rows,
        "row_count": int(len(new_df)),
        "transform_pipeline": dataset.transform_pipeline,
        "dataset": {
            "id": dataset.id,
            "audit_id": dataset.audit_id,
            "dataset_type": dataset.dataset_type,
            "filename": dataset.filename,
            "sha256_hash": dataset.sha256_hash,
            "file_size_bytes": dataset.file_size_bytes,
            "row_count": dataset.row_count,
            "diagnostics_json": dataset.diagnostics_json,
            "inferred_mapping_json": dataset.inferred_mapping_json,
            "confirmed_mapping_json": dataset.confirmed_mapping_json,
            "mapping_confirmed": dataset.mapping_confirmed,
            "parent_dataset_id": dataset.parent_dataset_id,
            "extraction_criteria_json": dataset.extraction_criteria_json,
            "transform_pipeline": dataset.transform_pipeline,
            "uploaded_at": dataset.uploaded_at.isoformat(),
        },
    }


def apply_calculated_formula(
    session: Session,
    dataset: Dataset,
    payload: DatasetFormulaRequest,
) -> dict[str, Any]:
    """Validate & evaluate calculated formula column in DuckDB, and persist into transform_pipeline."""
    compile_formula_expression(payload.expression)
    existing_steps = [TransformStep(**s) for s in (dataset.transform_pipeline or [])]
    formula_step = TransformStep(
        type="ADD_FORMULA",
        column_name=payload.column_name.strip(),
        expression=payload.expression.strip(),
    )
    res = apply_transform_pipeline(
        session,
        dataset,
        DatasetTransformRequest(
            steps=[*existing_steps, formula_step],
            preview_only=payload.preview_only,
        ),
    )
    if not payload.preview_only:
        session.add(
            AuditLog(
                audit_id=dataset.audit_id,
                action="FORMULA_COLUMN_ADDED",
                actor="Lead Auditor",
                details_json={
                    "dataset_id": dataset.id,
                    "column_name": formula_step.column_name,
                    "expression": formula_step.expression,
                },
            )
        )
        session.commit()
    return res


def execute_cross_sheet_join(
    session: Session,
    audit: Audit,
    left_ds: Dataset,
    right_ds: Dataset,
    payload: DatasetJoinRequest,
) -> dict[str, Any]:
    """Execute LEFT/INNER/RIGHT/FULL OUTER DuckDB join across two datasets with optional fuzzy key normalization."""
    df_a = load_dataframe_from_path(left_ds.file_path)
    df_b = load_dataframe_from_path(right_ds.file_path)
    cols_a = list(df_a.columns)
    cols_b = list(df_b.columns)
    set_a, set_b = set(cols_a), set(cols_b)

    for kp in payload.join_keys:
        if kp.left_col not in set_a:
            raise ValueError(f"Unknown left join key '{kp.left_col}' in {left_ds.filename}.")
        if kp.right_col not in set_b:
            raise ValueError(f"Unknown right join key '{kp.right_col}' in {right_ds.filename}.")

    sel_a = [c for c in (payload.left_columns or cols_a) if c in set_a]
    sel_b = [c for c in payload.right_columns if c in set_b]
    if not sel_a:
        sel_a = cols_a

    used_names = set(sel_a)
    out_cols: list[str] = list(sel_a)
    select_exprs: list[str] = [f"a.{_quote_ident(c)} AS {_quote_ident(c)}" for c in sel_a]

    for c in sel_b:
        alias = c if c not in used_names else f"{c}_right"
        while alias in used_names:
            alias += "_r"
        used_names.add(alias)
        out_cols.append(alias)
        select_exprs.append(f"b.{_quote_ident(c)} AS {_quote_ident(alias)}")

    def _norm_key(side: str, col: str) -> str:
        q = f"{side}.{_quote_ident(col)}"
        if payload.fuzzy_normalize:
            return f"LTRIM(REGEXP_REPLACE(LOWER(TRIM(COALESCE(CAST({q} AS VARCHAR), ''))), '[^a-z0-9]', '', 'g'), '0')"
        return f"TRIM(COALESCE(CAST({q} AS VARCHAR), ''))"

    on_clauses = [
        f"{_norm_key('a', kp.left_col)} = {_norm_key('b', kp.right_col)} AND {_norm_key('a', kp.left_col)} != ''"
        for kp in payload.join_keys
    ]
    on_sql = " AND ".join(on_clauses)

    pdf_a = pd.DataFrame({c: df_a[c].to_list() for c in cols_a}) if cols_a else pd.DataFrame()
    pdf_b = pd.DataFrame({c: df_b[c].to_list() for c in cols_b}) if cols_b else pd.DataFrame()
    pdf_a["_a_present"] = 1
    pdf_b["_b_present"] = 1

    conn = duckdb.connect(":memory:")
    try:
        conn.register("_tbl_a", pdf_a)
        conn.register("_tbl_b", pdf_b)

        join_kw = payload.join_type
        diag_row = conn.execute(
            f"""
            SELECT
                COUNT(*) AS total_rows,
                COUNT(*) FILTER (WHERE a._a_present IS NOT NULL AND b._b_present IS NOT NULL) AS matched_rows,
                COUNT(*) FILTER (WHERE a._a_present IS NOT NULL AND b._b_present IS NULL) AS unmatched_left,
                COUNT(*) FILTER (WHERE a._a_present IS NULL AND b._b_present IS NOT NULL) AS unmatched_right
            FROM _tbl_a a
            {join_kw} JOIN _tbl_b b ON {on_sql}
            """
        ).fetchone()

        total_rows = int(diag_row[0]) if diag_row else 0
        matched_rows = int(diag_row[1]) if diag_row else 0
        unmatched_left = int(diag_row[2]) if diag_row else 0
        unmatched_right = int(diag_row[3]) if diag_row else 0

        select_sql = ", ".join(select_exprs)
        if payload.preview_only:
            sample_tuples = conn.execute(
                f"SELECT {select_sql} FROM _tbl_a a {join_kw} JOIN _tbl_b b ON {on_sql} LIMIT 50"
            ).fetchall()
            preview_rows = [
                {out_cols[i]: _json_safe_value(r[i]) for i in range(len(out_cols))}
                for r in sample_tuples
            ]
            return {
                "preview_only": True,
                "columns": out_cols,
                "rows": preview_rows,
                "total_rows": total_rows,
                "matched_rows": matched_rows,
                "unmatched_left_rows": unmatched_left,
                "unmatched_right_rows": unmatched_right,
            }

        all_tuples = conn.execute(
            f"SELECT {select_sql} FROM _tbl_a a {join_kw} JOIN _tbl_b b ON {on_sql}"
        ).fetchall()
    finally:
        conn.close()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(out_cols)
    writer.writerows(all_tuples)
    csv_bytes = buf.getvalue().encode("utf-8")

    sha256_hex = compute_sha256(csv_bytes)
    safe_base = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in payload.output_name.strip())[:48] or "joined"
    filename = f"{safe_base}.csv"

    child_id = str(uuid.uuid4())
    dest_path = save_immutable_file(audit.id, child_id, filename, csv_bytes, sha256_hex)
    joined_df, encoding = load_dataframe_from_bytes(filename, csv_bytes)
    inferred = infer_column_mapping(joined_df, dataset_type=left_ds.dataset_type)
    diagnostics = run_preflight_diagnostics(joined_df, encoding, inferred, dataset_type=left_ds.dataset_type)
    confirmed_map = {k: v.get("source_column") for k, v in inferred.items()}

    derived_ds = Dataset(
        id=child_id,
        audit_id=audit.id,
        dataset_type=left_ds.dataset_type,
        filename=filename,
        file_path=str(dest_path),
        source_file_path=str(dest_path),
        sha256_hash=sha256_hex,
        file_size_bytes=len(csv_bytes),
        row_count=int(len(joined_df)),
        diagnostics_json=diagnostics,
        inferred_mapping_json=inferred,
        confirmed_mapping_json=confirmed_map,
        mapping_confirmed=True,
        parent_dataset_id=left_ds.id,
        extraction_criteria_json={
            "join": {
                "left_dataset_id": left_ds.id,
                "right_dataset_id": right_ds.id,
                "join_type": payload.join_type,
                "join_keys": [kp.model_dump() for kp in payload.join_keys],
                "fuzzy_normalize": payload.fuzzy_normalize,
            }
        },
    )
    session.add(derived_ds)
    session.add(
        AuditLog(
            audit_id=audit.id,
            action="DATASETS_JOINED",
            actor="Lead Auditor",
            details_json={
                "left_dataset_id": left_ds.id,
                "right_dataset_id": right_ds.id,
                "derived_dataset_id": child_id,
                "filename": filename,
                "join_type": payload.join_type,
                "matched_rows": matched_rows,
                "unmatched_left_rows": unmatched_left,
                "unmatched_right_rows": unmatched_right,
                "sha256_hash": sha256_hex,
            },
        )
    )
    session.commit()
    session.refresh(derived_ds)

    return {
        "preview_only": False,
        "columns": out_cols,
        "total_rows": total_rows,
        "matched_rows": matched_rows,
        "unmatched_left_rows": unmatched_left,
        "unmatched_right_rows": unmatched_right,
        "dataset": {
            "id": derived_ds.id,
            "audit_id": derived_ds.audit_id,
            "dataset_type": derived_ds.dataset_type,
            "filename": derived_ds.filename,
            "sha256_hash": derived_ds.sha256_hash,
            "file_size_bytes": derived_ds.file_size_bytes,
            "row_count": derived_ds.row_count,
            "diagnostics_json": derived_ds.diagnostics_json,
            "inferred_mapping_json": derived_ds.inferred_mapping_json,
            "confirmed_mapping_json": derived_ds.confirmed_mapping_json,
            "mapping_confirmed": derived_ds.mapping_confirmed,
            "parent_dataset_id": derived_ds.parent_dataset_id,
            "extraction_criteria_json": derived_ds.extraction_criteria_json,
            "transform_pipeline": derived_ds.transform_pipeline,
            "uploaded_at": derived_ds.uploaded_at.isoformat(),
        },
    }
