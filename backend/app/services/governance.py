from __future__ import annotations

import csv
from datetime import datetime, timezone
import io
import random
import time
from typing import Any
import uuid

import duckdb
import pandas as pd
from sqlalchemy import asc, select
from sqlalchemy.orm import Session

from app.models.db import Audit, AuditLog, AuditRun, Dataset
from app.models.schemas import (
    DatasetExtractRequest,
    DatasetSampleRequest,
    ExtractCondition,
    ExtractGroup,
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
from app.services.integrity import _classify_column, _numeric_expr, _quote_ident
from app.services.normalizer import parse_float


def _coerce_number(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return float(val)
    return parse_float(val)


def compile_extract_ast(
    node: ExtractGroup | ExtractCondition,
    valid_columns: set[str],
    numeric_cols: set[str],
    params: list[Any],
) -> str:
    """Safely compile structured AST filter tree into parameterized DuckDB SQL."""
    if isinstance(node, ExtractGroup):
        if not node.children:
            return "1=1"
        compiled_children = [
            f"({compile_extract_ast(child, valid_columns, numeric_cols, params)})"
            for child in node.children
        ]
        joiner = " AND " if node.logic == "AND" else " OR "
        return joiner.join(compiled_children)

    field = node.field
    if field not in valid_columns:
        raise ValueError(f"Unknown column '{field}' in extraction criteria.")

    q_col = _quote_ident(field)
    op = node.operator
    is_num = field in numeric_cols
    num_sql = _numeric_expr(field) if is_num else f"CAST({q_col} AS VARCHAR)"

    if op == "IS_NULL":
        return f"({q_col} IS NULL OR TRIM(CAST({q_col} AS VARCHAR)) = '')"

    if op == "CONTAINS":
        params.append(str(node.value if node.value is not None else ""))
        return f"LOWER(COALESCE(CAST({q_col} AS VARCHAR), '')) LIKE '%' || LOWER(?) || '%'"

    if op == "IN":
        raw_vals = node.value
        if isinstance(raw_vals, str):
            items = [x.strip() for x in raw_vals.split(",") if x.strip() != ""]
        elif isinstance(raw_vals, list):
            items = [x for x in raw_vals if x is not None and str(x).strip() != ""]
        else:
            items = [raw_vals] if raw_vals is not None else []
        if not items:
            return "1=0"
        if is_num:
            coerced = [_coerce_number(x) for x in items]
            coerced = [x for x in coerced if x is not None]
            if not coerced:
                return "1=0"
            placeholders = ", ".join(["?"] * len(coerced))
            params.extend(coerced)
            return f"({num_sql}) IN ({placeholders})"
        str_items = [str(x).strip() for x in items]
        placeholders = ", ".join(["?"] * len(str_items))
        params.extend(str_items)
        return f"TRIM(CAST({q_col} AS VARCHAR)) IN ({placeholders})"

    if op == "BETWEEN":
        if is_num:
            v1 = _coerce_number(node.value)
            v2 = _coerce_number(node.value_end)
            if v1 is None or v2 is None:
                raise ValueError(f"Numeric BETWEEN requires valid start and end values for '{field}'.")
            low, high = (v1, v2) if v1 <= v2 else (v2, v1)
            params.extend([low, high])
            return f"({num_sql}) BETWEEN ? AND ?"
        v1_s = str(node.value or "")
        v2_s = str(node.value_end or "")
        params.extend([v1_s, v2_s])
        return f"CAST({q_col} AS VARCHAR) BETWEEN ? AND ?"

    if op in {">", "<", ">=", "<="}:
        if is_num:
            num_v = _coerce_number(node.value)
            if num_v is None:
                raise ValueError(f"Operator '{op}' on numeric field '{field}' requires a valid number.")
            params.append(num_v)
            return f"({num_sql}) {op} ?"
        params.append(str(node.value or ""))
        return f"CAST({q_col} AS VARCHAR) {op} ?"

    if op in {"=", "!="}:
        if is_num:
            num_v = _coerce_number(node.value)
            if num_v is not None:
                params.append(num_v)
                return f"({num_sql}) {op} ?"
        params.append(str(node.value if node.value is not None else ""))
        return f"TRIM(COALESCE(CAST({q_col} AS VARCHAR), '')) {op} ?"

    raise ValueError(f"Unsupported operator '{op}'.")


def execute_direct_extraction(
    session: Session,
    dataset: Dataset,
    payload: DatasetExtractRequest,
) -> dict[str, Any]:
    """Run parameterized DuckDB direct extraction and optionally save as read-only child dataset."""
    df = load_dataframe_from_path(dataset.file_path)
    columns = list(df.columns)
    valid_cols = set(columns)
    numeric_cols = {c for c in columns if _classify_column(df, c) == "numeric"}

    params: list[Any] = []
    where_sql = compile_extract_ast(payload.criteria, valid_cols, numeric_cols, params)

    pdf = pd.DataFrame({col: df[col].to_list() for col in columns}) if columns else pd.DataFrame()
    conn = duckdb.connect(":memory:")
    try:
        conn.register("_ext_src", pdf)
        conn.execute("CREATE TABLE ext_ds AS SELECT * FROM _ext_src")

        if payload.preview_only:
            count_row = conn.execute(f"SELECT COUNT(*) FROM ext_ds WHERE {where_sql}", params).fetchone()
            matched = int(count_row[0]) if count_row else 0
            return {
                "preview_only": True,
                "matched_rows": matched,
                "total_rows": dataset.row_count,
                "parent_dataset_id": dataset.id,
            }

        extracted_rows = conn.execute(f"SELECT * FROM ext_ds WHERE {where_sql}", params).fetchall()
    finally:
        conn.close()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(columns)
    writer.writerows(extracted_rows)
    csv_bytes = buf.getvalue().encode("utf-8")

    sha256_hex = compute_sha256(csv_bytes)
    safe_base = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in payload.name.strip())[:48] or "extract"
    filename = f"{safe_base}.csv"

    child_id = str(uuid.uuid4())
    dest_path = save_immutable_file(dataset.audit_id, child_id, filename, csv_bytes, sha256_hex)

    child_df, encoding = load_dataframe_from_bytes(filename, csv_bytes)
    inferred = infer_column_mapping(child_df, dataset_type=dataset.dataset_type)
    diagnostics = run_preflight_diagnostics(child_df, encoding, inferred, dataset_type=dataset.dataset_type)

    # Preserve parent's confirmed mapping where columns still exist
    confirmed_map = {
        k: (v if v in valid_cols else inferred.get(k, {}).get("source_column"))
        for k, v in (dataset.confirmed_mapping_json or {}).items()
    }
    if not confirmed_map:
        confirmed_map = {k: v.get("source_column") for k, v in inferred.items()}

    child_ds = Dataset(
        id=child_id,
        audit_id=dataset.audit_id,
        dataset_type=dataset.dataset_type,
        filename=filename,
        file_path=str(dest_path),
        sha256_hash=sha256_hex,
        file_size_bytes=len(csv_bytes),
        row_count=int(len(child_df)),
        diagnostics_json=diagnostics,
        inferred_mapping_json=inferred,
        confirmed_mapping_json=confirmed_map,
        mapping_confirmed=dataset.mapping_confirmed,
        parent_dataset_id=dataset.id,
        extraction_criteria_json=payload.criteria.model_dump(),
    )
    session.add(child_ds)

    session.add(
        AuditLog(
            audit_id=dataset.audit_id,
            action="DATASET_EXTRACTED",
            actor="Lead Auditor",
            details_json={
                "parent_dataset_id": dataset.id,
                "parent_filename": dataset.filename,
                "child_dataset_id": child_id,
                "child_filename": filename,
                "sha256_hash": sha256_hex,
                "row_count": int(len(child_df)),
                "criteria": payload.criteria.model_dump(),
            },
        )
    )
    session.commit()
    session.refresh(child_ds)

    return {
        "preview_only": False,
        "matched_rows": int(len(child_df)),
        "total_rows": dataset.row_count,
        "parent_dataset_id": dataset.id,
        "dataset": {
            "id": child_ds.id,
            "audit_id": child_ds.audit_id,
            "dataset_type": child_ds.dataset_type,
            "filename": child_ds.filename,
            "sha256_hash": child_ds.sha256_hash,
            "file_size_bytes": child_ds.file_size_bytes,
            "row_count": child_ds.row_count,
            "diagnostics_json": child_ds.diagnostics_json,
            "inferred_mapping_json": child_ds.inferred_mapping_json,
            "confirmed_mapping_json": child_ds.confirmed_mapping_json,
            "mapping_confirmed": child_ds.mapping_confirmed,
            "parent_dataset_id": child_ds.parent_dataset_id,
            "extraction_criteria_json": child_ds.extraction_criteria_json,
            "uploaded_at": child_ds.uploaded_at.isoformat(),
        },
    }


def execute_statistical_sampling(
    session: Session,
    dataset: Dataset,
    payload: DatasetSampleRequest,
) -> dict[str, Any]:
    """Perform reproducible Random, Stratified, or Monetary Unit Sampling and log to audit_runs."""
    t0 = time.perf_counter()
    df = load_dataframe_from_path(dataset.file_path)
    total_rows = int(len(df))
    if total_rows == 0:
        raise ValueError("Cannot sample from an empty dataset.")

    mapping = dataset.confirmed_mapping_json or {
        k: v.get("source_column") for k, v in (dataset.inferred_mapping_json or {}).items()
    }
    columns = list(df.columns)
    tx_id_col = (
        mapping.get("transaction_id")
        or mapping.get("po_reference")
        or mapping.get("grn_reference")
        or (columns[0] if columns else None)
    )
    amount_col = mapping.get("amount") or next(
        (c for c in columns if _classify_column(df, c) == "numeric"),
        None,
    )
    vendor_col = mapping.get("vendor_name") or mapping.get("vendor_id")
    date_col = mapping.get("date")

    raw_dicts = [{k: _json_safe_value(v) for k, v in r.items()} for r in df.to_dict(orient="records")]
    amounts: list[float] = []
    tx_ids: list[str] = []
    for idx, row in enumerate(raw_dicts):
        raw_id = row.get(tx_id_col) if tx_id_col else None
        tx_ids.append(str(raw_id).strip() if raw_id not in (None, "") else f"ROW-{idx + 1:06d}")
        amt_val = parse_float(row.get(amount_col)) if amount_col else 0.0
        amounts.append(float(amt_val) if amt_val is not None else 0.0)

    total_value = round(sum(abs(a) for a in amounts), 2)
    seed = payload.random_seed if payload.random_seed is not None else random.SystemRandom().randint(100000, 999999)
    rng = random.Random(seed)

    strata_summary: list[dict[str, Any]] = []
    selected_indices: list[int] = []
    selection_meta: dict[int, dict[str, Any]] = {}
    sampling_interval: float | None = None

    if payload.method == "random":
        k = min(payload.sample_size, total_rows)
        selected_indices = sorted(rng.sample(range(total_rows), k))
        for idx in selected_indices:
            selection_meta[idx] = {"selection_count": 1, "stratum": "Unstratified"}

    elif payload.method == "stratified":
        cutoffs = sorted({float(x) for x in payload.stratification_bands if float(x) > 0})
        if not cutoffs:
            cutoffs = [1000.0, 10000.0, 50000.0, 100000.0]

        def _fmt_k(v: float) -> str:
            return f"${int(v // 1000)}k" if v >= 1000 and v % 1000 == 0 else f"${v:,.0f}"

        band_buckets: dict[str, list[int]] = {}
        band_order: list[str] = []
        prev = 0.0
        for c in cutoffs:
            lbl = f"{_fmt_k(prev)}–{_fmt_k(c)}"
            band_buckets[lbl] = []
            band_order.append(lbl)
            prev = c
        last_lbl = f"{_fmt_k(prev)}+"
        band_buckets[last_lbl] = []
        band_order.append(last_lbl)

        for idx, amt in enumerate(amounts):
            abs_a = abs(amt)
            placed = False
            prev_c = 0.0
            for c_idx, c in enumerate(cutoffs):
                if abs_a < c:
                    band_buckets[band_order[c_idx]].append(idx)
                    placed = True
                    break
                prev_c = c
            if not placed:
                band_buckets[last_lbl].append(idx)

        for lbl in band_order:
            pop_idxs = band_buckets[lbl]
            if not pop_idxs:
                strata_summary.append(
                    {"stratum": lbl, "population_count": 0, "sampled_count": 0, "sampled_value": 0.0}
                )
                continue
            take = min(payload.per_stratum_count, len(pop_idxs))
            chosen = sorted(rng.sample(pop_idxs, take))
            selected_indices.extend(chosen)
            s_val = sum(abs(amounts[i]) for i in chosen)
            for i in chosen:
                selection_meta[i] = {"selection_count": 1, "stratum": lbl}
            strata_summary.append(
                {
                    "stratum": lbl,
                    "population_count": len(pop_idxs),
                    "sampled_count": take,
                    "sampled_value": round(s_val, 2),
                }
            )
        selected_indices = sorted(selected_indices)

    elif payload.method == "mus":
        if total_value <= 0:
            raise ValueError("Monetary Unit Sampling requires positive cumulative monetary value.")
        sampling_interval = total_value / float(payload.sample_size)
        start_point = rng.uniform(0.0, sampling_interval)

        cumulative = 0.0
        next_point = start_point
        seen_set: set[int] = set()

        for idx, amt in enumerate(amounts):
            abs_a = abs(amt)
            if abs_a <= 0:
                continue
            cumulative += abs_a
            hits = 0
            first_point = None
            while next_point <= cumulative + 1e-9:
                if first_point is None:
                    first_point = round(next_point, 2)
                hits += 1
                next_point += sampling_interval
            if hits > 0:
                if idx not in seen_set:
                    seen_set.add(idx)
                    selected_indices.append(idx)
                selection_meta[idx] = {
                    "selection_count": hits,
                    "stratum": "Top Stratum (100%)" if abs_a >= sampling_interval else "MUS Interval",
                    "sampling_point": first_point,
                }
    else:
        raise ValueError(f"Unsupported sampling method '{payload.method}'.")

    sampled_rows: list[dict[str, Any]] = []
    sampled_tx_ids: list[str] = []
    sampled_value = 0.0
    for idx in selected_indices:
        row = raw_dicts[idx]
        tx_id = tx_ids[idx]
        amt = amounts[idx]
        sampled_value += abs(amt)
        sampled_tx_ids.append(tx_id)
        meta = selection_meta.get(idx, {})
        sampled_rows.append(
            {
                "row_index": idx,
                "transaction_id": tx_id,
                "date": row.get(date_col) if date_col else None,
                "vendor": row.get(vendor_col) if vendor_col else None,
                "amount": round(amt, 2),
                "stratum": meta.get("stratum"),
                "selection_count": meta.get("selection_count", 1),
                "sampling_point": meta.get("sampling_point"),
            }
        )

    dur_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    run_id = str(uuid.uuid4())
    now = datetime.now(timezone.utc)

    config_snapshot = {
        "dataset_id": dataset.id,
        "dataset_filename": dataset.filename,
        "dataset_sha256": dataset.sha256_hash,
        "method": payload.method,
        "sample_size_requested": payload.sample_size,
        "per_stratum_count": payload.per_stratum_count,
        "stratification_bands": payload.stratification_bands,
        "random_seed": seed,
        "confidence_level": payload.confidence_level,
        "tolerable_misstatement": payload.tolerable_misstatement,
        "sampling_interval": round(sampling_interval, 2) if sampling_interval is not None else None,
    }
    run_summary = {
        "sample_count": len(sampled_rows),
        "total_population": total_rows,
        "sampled_value": round(sampled_value, 2),
        "total_value": total_value,
        "coverage_pct": round((sampled_value / total_value) * 100.0, 2) if total_value > 0 else 0.0,
        "random_seed": seed,
        "sampling_interval": round(sampling_interval, 2) if sampling_interval is not None else None,
        "strata_summary": strata_summary,
        "transaction_ids": sampled_tx_ids,
        "sampled_rows": sampled_rows[:5000],
    }

    run_record = AuditRun(
        id=run_id,
        audit_id=dataset.audit_id,
        actor=payload.actor,
        status="sample",
        rules_executed_json=[
            {
                "rule_id": f"SAMPLE_{payload.method.upper()}",
                "rule_name": f"{payload.method.upper()} Statistical Sample",
                "finding_count": len(sampled_rows),
                "duration_ms": dur_ms,
            }
        ],
        config_snapshot_json=config_snapshot,
        summary_json=run_summary,
        executed_at=now,
    )
    session.add(run_record)
    session.add(
        AuditLog(
            audit_id=dataset.audit_id,
            action="SAMPLE_GENERATED",
            actor=payload.actor,
            details_json={
                "run_id": run_id,
                "dataset_id": dataset.id,
                "filename": dataset.filename,
                "sha256_hash": dataset.sha256_hash,
                "method": payload.method,
                "random_seed": seed,
                "sample_count": len(sampled_rows),
                "sampled_value": round(sampled_value, 2),
            },
        )
    )
    session.commit()

    return {
        "run_id": run_id,
        "audit_id": dataset.audit_id,
        "dataset_id": dataset.id,
        "method": payload.method,
        "random_seed": seed,
        "confidence_level": payload.confidence_level,
        "sampling_interval": round(sampling_interval, 2) if sampling_interval is not None else None,
        "sample_count": len(sampled_rows),
        "total_population": total_rows,
        "sampled_value": round(sampled_value, 2),
        "total_value": total_value,
        "coverage_pct": run_summary["coverage_pct"],
        "strata_summary": strata_summary,
        "transaction_ids": sampled_tx_ids,
        "sampled_rows": sampled_rows,
        "executed_at": now.isoformat(),
    }


def build_history_graph(session: Session, audit: Audit) -> dict[str, Any]:
    """Construct read-only visual lineage graph (nodes & edges) from datasets, audit_runs, and audit_logs."""
    datasets = list(
        session.execute(
            select(Dataset).where(Dataset.audit_id == audit.id).order_by(asc(Dataset.uploaded_at))
        ).scalars().all()
    )
    runs = list(
        session.execute(
            select(AuditRun).where(AuditRun.audit_id == audit.id).order_by(asc(AuditRun.executed_at))
        ).scalars().all()
    )
    logs = list(
        session.execute(
            select(AuditLog).where(AuditLog.audit_id == audit.id).order_by(asc(AuditLog.id))
        ).scalars().all()
    )

    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []
    dataset_node_map: dict[str, str] = {}
    last_clean_by_ds: dict[str, str] = {}
    latest_caat_node: str | None = None

    # 1. Source Uploads & Child Extractions
    for ds in datasets:
        if ds.parent_dataset_id:
            node_id = f"ds-{ds.id}"
            nodes.append(
                {
                    "id": node_id,
                    "node_type": "extraction",
                    "title": f"Direct Extraction: {ds.filename}",
                    "subtitle": f"Child of parent dataset ({ds.dataset_type.replace('_', ' ')})",
                    "sha256_hash": ds.sha256_hash,
                    "timestamp": ds.uploaded_at.isoformat(),
                    "actor": "Lead Auditor",
                    "row_count": ds.row_count,
                    "metadata": {
                        "dataset_id": ds.id,
                        "parent_dataset_id": ds.parent_dataset_id,
                        "criteria": ds.extraction_criteria_json,
                    },
                }
            )
            parent_nid = dataset_node_map.get(ds.parent_dataset_id) or f"ds-{ds.parent_dataset_id}"
            edges.append(
                {
                    "id": f"edge-{parent_nid}-{node_id}",
                    "source": parent_nid,
                    "target": node_id,
                    "label": "Direct Extract",
                }
            )
        else:
            node_id = f"ds-{ds.id}"
            nodes.append(
                {
                    "id": node_id,
                    "node_type": "upload",
                    "title": f"Source Upload: {ds.filename}",
                    "subtitle": f"{ds.dataset_type.replace('_', ' ').upper()} · {ds.diagnostics_json.get('encoding', 'utf-8')}",
                    "sha256_hash": ds.sha256_hash,
                    "timestamp": ds.uploaded_at.isoformat(),
                    "actor": "Lead Auditor",
                    "row_count": ds.row_count,
                    "metadata": {"dataset_id": ds.id, "dataset_type": ds.dataset_type},
                }
            )
        dataset_node_map[ds.id] = node_id

    # 2. Cleaning / Schema Mapping & Power Query Transformation Events
    for log in logs:
        if log.action in {"MAPPING_CONFIRMED", "DATASET_TRANSFORMED", "FORMULA_COLUMN_ADDED"}:
            ds_id = str((log.details_json or {}).get("dataset_id") or "")
            nid = f"map-{log.id}"
            ds_obj = next((d for d in datasets if d.id == ds_id), None)
            if log.action == "DATASET_TRANSFORMED":
                title = f"Power Query ({(log.details_json or {}).get('step_count', 0)} steps)"
            elif log.action == "FORMULA_COLUMN_ADDED":
                title = f"Calculated Column: {(log.details_json or {}).get('column_name', '')}"
            else:
                title = "Schema Normalization & Mapping"
            nodes.append(
                {
                    "id": nid,
                    "node_type": "cleaning",
                    "title": title,
                    "subtitle": ds_obj.filename if ds_obj else (log.details_json or {}).get("dataset_type", "Dataset"),
                    "sha256_hash": (log.details_json or {}).get("sha256_hash") or (ds_obj.sha256_hash if ds_obj else None),
                    "timestamp": log.created_at.isoformat(),
                    "actor": log.actor,
                    "row_count": (log.details_json or {}).get("row_count") or (ds_obj.row_count if ds_obj else None),
                    "metadata": log.details_json,
                }
            )
            src = last_clean_by_ds.get(ds_id) or dataset_node_map.get(ds_id)
            if src:
                edges.append(
                    {
                        "id": f"edge-{src}-{nid}",
                        "source": src,
                        "target": nid,
                        "label": "Transformed" if log.action != "MAPPING_CONFIRMED" else "Normalized",
                    }
                )
                last_clean_by_ds[ds_id] = nid

    # 3. CAAT Runs & Statistical Sampling Runs
    for run in runs:
        if run.status == "sample":
            cfg = run.config_snapshot_json or {}
            summ = run.summary_json or {}
            ds_id = str(cfg.get("dataset_id") or "")
            nid = f"sample-{run.id}"
            nodes.append(
                {
                    "id": nid,
                    "node_type": "sampling",
                    "title": f"{str(cfg.get('method', '')).upper()} Sample (Seed {cfg.get('random_seed')})",
                    "subtitle": f"{summ.get('sample_count', 0)} items · ${float(summ.get('sampled_value', 0)):,.2f}",
                    "sha256_hash": cfg.get("dataset_sha256"),
                    "timestamp": run.executed_at.isoformat(),
                    "actor": run.actor,
                    "row_count": int(summ.get("sample_count", 0)),
                    "metadata": cfg,
                }
            )
            src = last_clean_by_ds.get(ds_id) or dataset_node_map.get(ds_id)
            if src:
                edges.append(
                    {
                        "id": f"edge-{src}-{nid}",
                        "source": src,
                        "target": nid,
                        "label": f"{str(cfg.get('method', '')).upper()} Sample",
                    }
                )
        else:
            summ = run.summary_json or {}
            nid = f"run-{run.id}"
            tx_ds = next((d for d in datasets if d.dataset_type == "transactions"), None)
            nodes.append(
                {
                    "id": nid,
                    "node_type": "caat_run",
                    "title": "CAATs & 3-Way Match Execution",
                    "subtitle": f"{len(run.rules_executed_json)} rules · {summ.get('exception_count', 0)} exceptions",
                    "sha256_hash": tx_ds.sha256_hash if tx_ds else None,
                    "timestamp": run.executed_at.isoformat(),
                    "actor": run.actor,
                    "row_count": int(summ.get("total_audited", 0)),
                    "metadata": {"run_id": run.id, "rules": run.rules_executed_json},
                }
            )
            latest_caat_node = nid
            for ds in datasets:
                if not ds.parent_dataset_id:
                    src = last_clean_by_ds.get(ds.id) or dataset_node_map.get(ds.id)
                    if src:
                        edges.append(
                            {
                                "id": f"edge-{src}-{nid}",
                                "source": src,
                                "target": nid,
                                "label": "Analyzed",
                            }
                        )

    # 4. Working Paper Export Events
    for log in logs:
        if log.action in {"EXPORT_PDF", "EXPORT_XLSX"}:
            nid = f"exp-{log.id}"
            fmt = "PDF Working Paper" if log.action == "EXPORT_PDF" else "Excel Workbook (4 Tabs)"
            nodes.append(
                {
                    "id": nid,
                    "node_type": "export",
                    "title": f"Exported {fmt}",
                    "subtitle": f"{(log.details_json or {}).get('bytes', 0):,} bytes",
                    "sha256_hash": None,
                    "timestamp": log.created_at.isoformat(),
                    "actor": log.actor,
                    "row_count": None,
                    "metadata": log.details_json,
                }
            )
            if latest_caat_node:
                edges.append(
                    {
                        "id": f"edge-{latest_caat_node}-{nid}",
                        "source": latest_caat_node,
                        "target": nid,
                        "label": "Exported",
                    }
                )

    return {
        "audit_id": audit.id,
        "audit_name": audit.name,
        "nodes": nodes,
        "edges": edges,
    }
