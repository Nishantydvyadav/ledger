from __future__ import annotations

import re
from typing import Any

import duckdb
import pandas as pd

from app.models.db import Dataset
from app.services.ingestion import load_dataframe_from_path


_COL_PATTERNS: dict[str, list[re.Pattern[str]]] = {
    "entity_id": [re.compile(r"^(vendor|supplier|emp|employee|staff)_?id$|^id$|^code$", re.I)],
    "entity_name": [re.compile(r"^(vendor|supplier|emp|employee|staff|full|company)_?name$|^name$", re.I)],
    "BANK": [re.compile(r"bank_?acc|acct_?no|account_?num|iban|routing", re.I)],
    "TAX_ID": [re.compile(r"tax_?id|gstin|gst_?no|tin|ein|pan|vat_?id|tax_?no", re.I)],
    "PHONE": [re.compile(r"phone|mobile|tel|contact_?no|fax", re.I)],
    "EMAIL": [re.compile(r"email|e_?mail|contact_?mail|remittance_?mail", re.I)],
    "ADDRESS": [re.compile(r"address|street|billing_?addr|registered_?addr|location|addr$", re.I)],
}


def _find_col(columns: list[str], key: str) -> str | None:
    patterns = _COL_PATTERNS.get(key, [])
    for pat in patterns:
        for col in columns:
            if pat.search(col.strip()):
                return col
    return None


def _norm_identifier(attr_type: str, raw: Any) -> str:
    if raw is None:
        return ""
    s = str(raw).strip()
    if not s or s.lower() in {"nan", "none", "null", "n/a", "-"}:
        return ""
    if attr_type == "PHONE":
        digits = re.sub(r"\D", "", s)
        return digits[-10:] if len(digits) >= 10 else digits
    if attr_type == "EMAIL":
        return s.lower()
    if attr_type == "ADDRESS":
        return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", " ", s.lower())).strip()
    if attr_type == "NAME":
        return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", " ", s.lower())).strip()
    # BANK, TAX_ID
    return re.sub(r"[^A-Z0-9]", "", s.upper())


def _extract_entities_dataframe(dataset: Dataset, entity_role: str) -> pd.DataFrame:
    df = load_dataframe_from_path(dataset.file_path)
    cols = list(df.columns)
    id_col = _find_col(cols, "entity_id")
    name_col = _find_col(cols, "entity_name")
    bank_col = _find_col(cols, "BANK")
    tax_col = _find_col(cols, "TAX_ID")
    phone_col = _find_col(cols, "PHONE")
    email_col = _find_col(cols, "EMAIL")
    addr_col = _find_col(cols, "ADDRESS")

    records: list[dict[str, str]] = []
    seen_ids: set[str] = set()
    for idx, row in enumerate(df.where(pd.notnull(df), None).to_dict(orient="records")):
        raw_id = str(row.get(id_col) or "").strip() if id_col else ""
        raw_name = str(row.get(name_col) or "").strip() if name_col else ""
        ent_id = raw_id or raw_name or f"{entity_role[:3]}-{idx + 1}"
        if ent_id in seen_ids:
            # Avoid duplicate identical vendor master rows creating false self-conflicts
            continue
        seen_ids.add(ent_id)
        ent_name = raw_name or ent_id
        records.append(
            {
                "entity_type": entity_role,
                "entity_id": ent_id,
                "entity_name": ent_name,
                "norm_name": _norm_identifier("NAME", ent_name),
                "raw_bank": str(row.get(bank_col) or "").strip() if bank_col else "",
                "norm_bank": _norm_identifier("BANK", row.get(bank_col)) if bank_col else "",
                "raw_tax_id": str(row.get(tax_col) or "").strip() if tax_col else "",
                "norm_tax_id": _norm_identifier("TAX_ID", row.get(tax_col)) if tax_col else "",
                "raw_phone": str(row.get(phone_col) or "").strip() if phone_col else "",
                "norm_phone": _norm_identifier("PHONE", row.get(phone_col)) if phone_col else "",
                "raw_email": str(row.get(email_col) or "").strip() if email_col else "",
                "norm_email": _norm_identifier("EMAIL", row.get(email_col)) if email_col else "",
                "raw_address": str(row.get(addr_col) or "").strip() if addr_col else "",
                "norm_address": _norm_identifier("ADDRESS", row.get(addr_col)) if addr_col else "",
            }
        )
    if not records:
        raise ValueError(f"{entity_role.title()} dataset contains 0 rows.")
    return pd.DataFrame(records)


def analyze_vendor_network(
    vendor_dataset: Dataset,
    employee_dataset: Dataset | None = None,
) -> dict[str, Any]:
    """Run DuckDB vectorized self-joins & vendor-employee cross-checks to build conflict network graph."""
    v_pdf = _extract_entities_dataframe(vendor_dataset, "VENDOR")
    e_pdf = _extract_entities_dataframe(employee_dataset, "EMPLOYEE") if employee_dataset else None

    conn = duckdb.connect(":memory:")
    try:
        conn.register("vendors", v_pdf)
        if e_pdf is not None:
            conn.register("employees", e_pdf)

        attr_specs = [
            ("BANK", "norm_bank", "raw_bank", "SHARED_BANK_ACCOUNT", "HIGH"),
            ("TAX_ID", "norm_tax_id", "raw_tax_id", "SHARED_TAX_ID", "HIGH"),
            ("PHONE", "norm_phone", "raw_phone", "SHARED_PHONE", "MEDIUM"),
            ("EMAIL", "norm_email", "raw_email", "SHARED_EMAIL", "MEDIUM"),
            ("ADDRESS", "norm_address", "raw_address", "SHARED_ADDRESS", "MEDIUM"),
        ]

        nodes_map: dict[str, dict[str, Any]] = {}
        edges_set: set[tuple[str, str, str]] = set()
        clusters: list[dict[str, Any]] = []

        # Populate base vendor nodes
        for _, r in v_pdf.iterrows():
            nid = f"VENDOR::{r['entity_id']}"
            nodes_map[nid] = {
                "id": nid,
                "label": f"{r['entity_name']} ({r['entity_id']})" if r["entity_name"] != r["entity_id"] else r["entity_id"],
                "type": "VENDOR",
                "flagged": False,
            }

        if e_pdf is not None:
            for _, r in e_pdf.iterrows():
                nid = f"EMPLOYEE::{r['entity_id']}"
                nodes_map[nid] = {
                    "id": nid,
                    "label": f"{r['entity_name']} ({r['entity_id']})" if r["entity_name"] != r["entity_id"] else r["entity_id"],
                    "type": "EMPLOYEE",
                    "flagged": False,
                }

        cluster_idx = 1

        # 1. DuckDB vectorized grouping across distinct Vendors sharing identifiers
        for node_type, norm_col, raw_col, rel_name, severity in attr_specs:
            sql = f"""
            SELECT
                {norm_col} AS norm_val,
                ANY_VALUE({raw_col}) AS display_val,
                LIST(DISTINCT entity_id || '||' || entity_name) AS matched_vendors
            FROM vendors
            WHERE {norm_col} != ''
            GROUP BY {norm_col}
            HAVING COUNT(DISTINCT entity_id) > 1
            ORDER BY LENGTH({norm_col}) DESC
            """
            for norm_val, display_val, matched in conn.execute(sql).fetchall():
                attr_node_id = f"{node_type}::{norm_val}"
                nodes_map[attr_node_id] = {
                    "id": attr_node_id,
                    "label": str(display_val or norm_val),
                    "type": node_type,
                    "flagged": True,
                }
                ent_list = []
                for item in matched:
                    eid, ename = str(item).split("||", 1)
                    vn_id = f"VENDOR::{eid}"
                    if vn_id in nodes_map:
                        nodes_map[vn_id]["flagged"] = True
                    edges_set.add((vn_id, attr_node_id, rel_name))
                    ent_list.append({"entity_type": "VENDOR", "entity_id": eid, "entity_name": ename})

                clusters.append(
                    {
                        "cluster_id": f"CL-{cluster_idx:03d}",
                        "shared_type": node_type,
                        "shared_value": str(display_val or norm_val),
                        "risk_level": severity,
                        "reason": f"{len(ent_list)} distinct vendors share identical {node_type.replace('_', ' ').title()}",
                        "entities": ent_list,
                    }
                )
                cluster_idx += 1

        # 2. Vendor-to-Employee cross-check via DuckDB JOIN
        if e_pdf is not None:
            cross_specs = attr_specs + [("NAME", "norm_name", "entity_name", "VENDOR_EMPLOYEE_NAME_MATCH", "HIGH")]
            for node_type, norm_col, raw_col, rel_name, _ in cross_specs:
                sql = f"""
                SELECT
                    v.{norm_col} AS norm_val,
                    ANY_VALUE(v.{raw_col}) AS display_val,
                    LIST(DISTINCT v.entity_id || '||' || v.entity_name) AS matched_vendors,
                    LIST(DISTINCT e.entity_id || '||' || e.entity_name) AS matched_emps
                FROM vendors v
                JOIN employees e
                  ON v.{norm_col} = e.{norm_col}
                WHERE v.{norm_col} != ''
                GROUP BY v.{norm_col}
                """
                for norm_val, display_val, m_vendors, m_emps in conn.execute(sql).fetchall():
                    target_type = "VENDOR" if node_type == "NAME" else node_type
                    attr_node_id = f"{target_type}::EMP::{norm_val}" if node_type == "NAME" else f"{node_type}::{norm_val}"
                    if node_type != "NAME":
                        nodes_map[attr_node_id] = {
                            "id": attr_node_id,
                            "label": str(display_val or norm_val),
                            "type": node_type,
                            "flagged": True,
                        }
                    ent_list = []
                    v_ids: list[str] = []
                    for item in m_vendors:
                        eid, ename = str(item).split("||", 1)
                        vn_id = f"VENDOR::{eid}"
                        v_ids.append(vn_id)
                        if vn_id in nodes_map:
                            nodes_map[vn_id]["flagged"] = True
                        if node_type != "NAME":
                            edges_set.add((vn_id, attr_node_id, f"VENDOR_{rel_name}"))
                        ent_list.append({"entity_type": "VENDOR", "entity_id": eid, "entity_name": ename})

                    for item in m_emps:
                        eid, ename = str(item).split("||", 1)
                        en_id = f"EMPLOYEE::{eid}"
                        if en_id in nodes_map:
                            nodes_map[en_id]["flagged"] = True
                        if node_type == "NAME":
                            for vn_id in v_ids:
                                edges_set.add((en_id, vn_id, rel_name))
                        else:
                            edges_set.add((en_id, attr_node_id, f"EMPLOYEE_{rel_name}"))
                        ent_list.append({"entity_type": "EMPLOYEE", "entity_id": eid, "entity_name": ename})

                    clusters.append(
                        {
                            "cluster_id": f"CL-{cluster_idx:03d}",
                            "shared_type": node_type,
                            "shared_value": str(display_val or norm_val),
                            "risk_level": "HIGH",
                            "reason": f"Vendor-Employee overlap detected on {node_type.replace('_', ' ').title()}",
                            "entities": ent_list,
                        }
                    )
                    cluster_idx += 1
    finally:
        conn.close()

    # Keep graph readable: include all flagged nodes + edges, plus up to 15 unflagged sample vendors if graph is small
    flagged_nodes = [n for n in nodes_map.values() if n["flagged"]]
    unflagged_nodes = [n for n in nodes_map.values() if not n["flagged"]][:15]
    final_nodes = flagged_nodes + unflagged_nodes
    edges = [{"source": s, "target": t, "relation": r} for (s, t, r) in sorted(edges_set)]

    return {
        "vendor_count": int(len(v_pdf)),
        "employee_count": int(len(e_pdf)) if e_pdf is not None else 0,
        "conflict_count": len(clusters),
        "flagged_vendor_count": sum(1 for n in flagged_nodes if n["type"] == "VENDOR"),
        "flagged_employee_count": sum(1 for n in flagged_nodes if n["type"] == "EMPLOYEE"),
        "nodes": final_nodes,
        "edges": edges,
        "clusters": clusters,
    }
