from __future__ import annotations

import io
from pathlib import Path
import sys

import duckdb
import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.caats.rules import (
    BenfordLawRule,
    DuplicateInvoiceRule,
    HighValueRoundNumberRule,
    SplitTransactionRule,
    WeekendOffHoursRule,
)
from app.reconciler.three_way import ThreeWayReconciler
from app.services.demo_generator import generate_demo_csv_bytes
from app.services.ingestion import compute_sha256, infer_column_mapping, load_dataframe_from_bytes, run_preflight_diagnostics
from app.services.normalizer import build_normalized_dataframe, register_norm_table


def test_ingestion_sha256_and_automapping():
    demo = generate_demo_csv_bytes(seed=7, base_rows=50)
    tx_bytes = demo["transactions.csv"]
    sha = compute_sha256(tx_bytes)
    assert len(sha) == 64

    df, encoding = load_dataframe_from_bytes("transactions.csv", tx_bytes)
    assert len(df) > 50
    assert encoding in {"utf-8", "ascii"}

    inferred = infer_column_mapping(df, dataset_type="transactions")
    assert inferred["transaction_id"]["source_column"] == "transaction_id"
    assert inferred["amount"]["source_column"] == "amount"
    assert inferred["invoice_no"]["source_column"] == "invoice_no"
    assert inferred["po_reference"]["source_column"] == "po_reference"
    assert inferred["grn_reference"]["source_column"] == "grn_reference"

    diag = run_preflight_diagnostics(df, encoding, inferred, "transactions")
    assert diag["row_count"] == len(df)
    assert diag["null_primary_keys"] == 0


def test_caats_rules_and_three_way_matching():
    tx_csv = (
        "transaction_id,date,vendor_id,vendor_name,invoice_no,po_reference,grn_reference,quantity,unit_price,amount\n"
        "TX-1,2025-06-14 22:30:00,V1,Acme Corp,INV-0010,PO-1,GRN-1,100,100.00,10000.00\n"
        "TX-2,2025-06-16 10:00:00,V1,Acme Corp,000INV 10,PO-1,GRN-1,100,100.00,10000.00\n"
        "TX-3,2025-06-17 11:00:00,V2,Beta LLC,INV-200,PO-2,GRN-2,1,48000.00,48000.00\n"
        "TX-4,2025-06-18 09:00:00,V2,Beta LLC,INV-201,PO-3,GRN-3,1,47500.00,47500.00\n"
        "TX-5,2025-06-19 14:00:00,V3,Gamma Inc,INV-300,PO-4,GRN-4,120,50.00,6000.00\n"
        "TX-6,2025-06-20 14:00:00,V4,Delta Co,INV-400,PO-5,GRN-5,10,120.00,1200.00\n"
        "TX-7,2025-06-20 14:05:00,V5,Epsilon,INV-500,PO-6,GRN-6,10,10.00,100.00\n"
        "TX-8,2025-06-20 14:10:00,V5,Epsilon,INV-501,PO-6,GRN-6,10,10.00,100.00\n"
        "TX-9,2025-06-20 14:15:00,V5,Epsilon,INV-502,PO-6,GRN-6,10,10.00,100.00\n"
        "TX-10,2025-06-20 14:20:00,V5,Epsilon,INV-503,PO-6,GRN-6,10,10.00,100.00\n"
    ).encode("utf-8")

    po_csv = (
        "po_reference,vendor_id,vendor_name,unit_price,quantity,amount\n"
        "PO-1,V1,Acme Corp,100.00,100,10000.00\n"
        "PO-2,V2,Beta LLC,48000.00,1,48000.00\n"
        "PO-3,V2,Beta LLC,47500.00,1,47500.00\n"
        "PO-4,V3,Gamma Inc,50.00,100,5000.00\n"
        "PO-5,V4,Delta Co,100.00,10,1000.00\n"
        "PO-6,V5,Epsilon,10.00,10,100.00\n"
    ).encode("utf-8")

    grn_csv = (
        "grn_reference,po_reference,vendor_id,vendor_name,quantity\n"
        "GRN-1,PO-1,V1,Acme Corp,100\n"
        "GRN-2,PO-2,V2,Beta LLC,1\n"
        "GRN-3,PO-3,V2,Beta LLC,1\n"
        "GRN-4,PO-4,V3,Gamma Inc,100\n"
        "GRN-5,PO-5,V4,Delta Co,10\n"
        "GRN-6,PO-6,V5,Epsilon,10\n"
    ).encode("utf-8")

    tx_df, _ = load_dataframe_from_bytes("tx.csv", tx_csv)
    po_df, _ = load_dataframe_from_bytes("po.csv", po_csv)
    grn_df, _ = load_dataframe_from_bytes("grn.csv", grn_csv)

    tx_map = {k: v["source_column"] for k, v in infer_column_mapping(tx_df, "transactions").items()}
    po_map = {k: v["source_column"] for k, v in infer_column_mapping(po_df, "purchase_orders").items()}
    grn_map = {k: v["source_column"] for k, v in infer_column_mapping(grn_df, "grns").items()}

    tx_norm, _ = build_normalized_dataframe(tx_df, tx_map)
    po_norm, _ = build_normalized_dataframe(po_df, po_map)
    grn_norm, _ = build_normalized_dataframe(grn_df, grn_map)

    conn = duckdb.connect(":memory:")
    register_norm_table(conn, "tx_norm", tx_norm)
    register_norm_table(conn, "po_norm", po_norm)
    register_norm_table(conn, "grn_norm", grn_norm)

    # 1. Duplicate invoice (TX-1 & TX-2 normalized INV-0010 == 000INV 10)
    dup_res = DuplicateInvoiceRule().execute(conn, "tx_norm", {})
    assert {f.row_index for f in dup_res.findings} == {0, 1}

    # 2. Weekend + Off-Hours (TX-1 is Saturday 22:30)
    time_res = WeekendOffHoursRule().execute(conn, "tx_norm", {"off_hours_start": 21, "off_hours_end": 7})
    rules_tx1 = {f.rule_id for f in time_res.findings if f.row_index == 0}
    assert rules_tx1 == {"WEEKEND_POSTING", "OFF_HOURS_POSTING"}

    # 3. Split transactions (TX-3 & TX-4 within 48h under $50k)
    split_res = SplitTransactionRule().execute(conn, "tx_norm", {"approval_threshold": 50000, "split_lower_pct": 0.90, "split_window_hours": 48})
    assert {f.row_index for f in split_res.findings} == {2, 3}

    # 4. High value P99 (TX-3 = 48000) & Round numbers
    hv_res = HighValueRoundNumberRule().execute(conn, "tx_norm", {})
    assert any(f.row_index == 2 and f.rule_id == "HIGH_VALUE_OUTLIER" for f in hv_res.findings)

    # 5. Benford calculation returns 9 digits
    ben_res = BenfordLawRule().execute(conn, "tx_norm", {})
    assert len(ben_res.metadata["benford"]["digits"]) == 9

    # 6. Three-Way Match: TX-5 quantity mismatch (120 vs 100), TX-6 price variance (120 vs 100)
    twm_findings, cards = ThreeWayReconciler().execute(conn, "tx_norm", "po_norm", "grn_norm", price_variance_tolerance=0.01)
    assert {f.row_index for f in twm_findings} == {4, 5}
    assert cards[4]["discrepancies"][0]["code"] == "QUANTITY_MISMATCH"
    assert cards[5]["discrepancies"][0]["code"] == "PRICE_VARIANCE"
    conn.close()


def test_multi_file_concatenation_and_duplicate_across_files():
    f1_csv = (
        "transaction_id,date,vendor_id,vendor_name,invoice_no,amount\n"
        "TX-A1,2025-05-01 10:00:00,V1,Acme Corp,INV-0077,1500.00\n"
    ).encode("utf-8")
    f2_csv = (
        "transaction_id,date,vendor_id,vendor_name,invoice_no,amount\n"
        "TX-B1,2025-05-02 11:00:00,V1,Acme Corp,000INV 77,1500.00\n"
    ).encode("utf-8")

    df1, _ = load_dataframe_from_bytes("part1.csv", f1_csv)
    df2, _ = load_dataframe_from_bytes("part2.csv", f2_csv)
    m1 = {k: v["source_column"] for k, v in infer_column_mapping(df1, "transactions").items()}
    m2 = {k: v["source_column"] for k, v in infer_column_mapping(df2, "transactions").items()}

    n1, _ = build_normalized_dataframe(df1, m1, row_offset=0)
    n2, _ = build_normalized_dataframe(df2, m2, row_offset=len(n1))
    combined = pd.concat([n1, n2], ignore_index=True)

    conn = duckdb.connect(":memory:")
    register_norm_table(conn, "tx_norm", combined)
    dup_res = DuplicateInvoiceRule().execute(conn, "tx_norm", {})
    assert {f.row_index for f in dup_res.findings} == {0, 1}
    conn.close()


def test_idea10_integrity_and_sha256_cache(tmp_path):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session, sessionmaker

    from app.models.db import Base, Dataset
    from app.services.integrity import compute_dataset_integrity

    csv_bytes = (
        "transaction_id,posting_date,amount,quantity\n"
        "TX-1,2025-01-10,100.00,2\n"
        "TX-2,2025-02-15,-40.00,1\n"
        ",2025-03-20,0.00,0\n"
        "TX-4,,50.00,\n"
    ).encode("utf-8")
    csv_file = tmp_path / "idea10.csv"
    csv_file.write_bytes(csv_bytes)
    sha = compute_sha256(csv_bytes)

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    with LocalSession() as db:
        ds = Dataset(
            id="ds-idea-1",
            audit_id="aud-idea-1",
            dataset_type="transactions",
            filename="idea10.csv",
            file_path=str(csv_file),
            sha256_hash=sha,
            file_size_bytes=len(csv_bytes),
            row_count=4,
            diagnostics_json={"encoding": "utf-8", "primary_key_column": "transaction_id"},
            inferred_mapping_json={},
            confirmed_mapping_json={
                "transaction_id": "transaction_id",
                "date": "posting_date",
                "amount": "amount",
                "quantity": "quantity",
            },
            mapping_confirmed=True,
        )
        res1 = compute_dataset_integrity(db, ds)
        assert res1["cached"] is False
        assert res1["file_hash_sha256"] == sha

        ct = res1["control_totals"]
        assert ct["record_count"] == 4
        assert ct["net_amount"] == 110.0
        assert ct["absolute_amount"] == 190.0
        assert ct["debit_total"] == 150.0
        assert ct["credit_total"] == -40.0
        assert ct["null_key_count"] == 1

        stats = {s["column_name"]: s for s in res1["field_statistics"]}
        amt = stats["amount"]
        assert amt["field_type"] == "numeric"
        assert amt["min"] == -40.0
        assert amt["max"] == 100.0
        assert amt["sum"] == 110.0
        assert amt["zero_count"] == 1
        assert amt["negative_count"] == 1
        assert amt["null_count"] == 0

        qty = stats["quantity"]
        assert qty["zero_count"] == 1
        assert qty["null_count"] == 1

        dt = stats["posting_date"]
        assert dt["field_type"] == "date"
        assert dt["null_count"] == 1
        assert dt["earliest_date"].startswith("2025-01-10")
        assert dt["latest_date"].startswith("2025-03-20")

        # Second call hits SHA-256 cache immediately
        res2 = compute_dataset_integrity(db, ds)
        assert res2["cached"] is True
        assert res2["control_totals"] == res1["control_totals"]


def test_idea10_five_caat_rules():
    from app.caats.idea_rules import (
        BenfordFirstTwoRule,
        FuzzyDuplicateRule,
        GapDetectionRule,
        RelativeSizeFactorRule,
        StratificationAgingRule,
    )

    rows = [
        "transaction_id,date,vendor_id,vendor_name,invoice_no,amount",
        "TX-1,2025-12-10,V1,Acme Industrial Supply,INV-1001,500.00",
        "TX-2,2025-11-10,V1,Acme Industral Suply,INV-1002,500.00",
        "TX-3,2025-10-10,V2,Beta Logistics,INV-1005,2500.00",
        "TX-4,2025-08-01,V2,Beta Logistics,INV-1006,25000.00",
        "TX-5,2025-07-01,V3,Solo Vendor Inc,INV-1009,75000.00",
    ]
    # Add 99 Benford 2-digit spike rows at 49 ($4,900-$4,998) + 30 normal rows
    for i in range(6, 105):
        rows.append(f"TX-{i},2025-12-01,V4,Normal Vendor,INV-{1009 + i},{4900 + (i - 6)}.00")
    for j in range(105, 135):
        rows.append(f"TX-{j},2025-12-05,V4,Normal Vendor,INV-{1009 + j},{1200 + j}.00")

    csv_bytes = ("\n".join(rows)).encode("utf-8")
    df, _ = load_dataframe_from_bytes("idea_rules.csv", csv_bytes)
    mapping = {k: v["source_column"] for k, v in infer_column_mapping(df, "transactions").items()}
    norm_df, _ = build_normalized_dataframe(df, mapping)

    conn = duckdb.connect(":memory:")
    register_norm_table(conn, "tx_norm", norm_df)

    # 1. Gap Detection (missing 1003-1004, 1007-1008, and 1010-1014)
    gap_res = GapDetectionRule().execute(conn, "tx_norm", {"gap_sequence_column": "invoice_no"})
    gaps = gap_res.metadata["gaps"]
    assert [(g["start_gap"], g["end_gap"], g["missing_count"]) for g in gaps] == [
        (1003, 1004, 2),
        (1007, 1008, 2),
        (1010, 1014, 5),
    ]

    # 2. Fuzzy Duplicate Matching
    fuzz_res = FuzzyDuplicateRule().execute(
        conn, "tx_norm", {"fuzzy_similarity_threshold": 0.88, "fuzzy_same_amount_only": True}
    )
    assert {f.row_index for f in fuzz_res.findings} == {0, 1}
    assert fuzz_res.findings[0].details["similarity_score"] >= 0.88

    # 3. Stratification & Date Aging
    strat_res = StratificationAgingRule().execute(
        conn,
        "tx_norm",
        {"stratification_bands": [1000, 10000, 50000, 100000], "aging_as_of_date": "2025-12-15"},
    )
    strat = {b["band"]: b for b in strat_res.metadata["stratification"]}
    assert strat["$0–$1k"]["count"] == 2
    assert strat["$50k–$100k"]["count"] == 1
    aging = {b["bucket"]: b for b in strat_res.metadata["aging"]}
    assert aging["0–30 Days"]["count"] >= 1
    assert aging["90+ Days"]["count"] >= 2

    # 4. Relative Size Factor (Beta Logistics: 25000 / 2500 = 10.0x; Solo Vendor handled cleanly)
    rsf_res = RelativeSizeFactorRule().execute(conn, "tx_norm", {"rsf_threshold": 5.0})
    assert {f.row_index for f in rsf_res.findings} == {3}
    assert rsf_res.findings[0].details["rsf"] == 10.0

    # 5. Benford First-Two Digits (90 buckets 10..99, spike on 49)
    b2_res = BenfordFirstTwoRule().execute(conn, "tx_norm", {})
    b2_meta = b2_res.metadata["benford_first_two"]
    assert len(b2_meta["digits"]) == 90
    assert 49 in b2_meta["spike_digits"]
    conn.close()


def test_governance_extract_sample_and_history_graph(tmp_path):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session, sessionmaker

    from app.models.db import Audit, Base, Dataset
    from app.models.schemas import DatasetExtractRequest, DatasetSampleRequest, ExtractCondition, ExtractGroup
    from app.services.governance import (
        build_history_graph,
        compile_extract_ast,
        execute_direct_extraction,
        execute_statistical_sampling,
    )

    csv_bytes = (
        "transaction_id,date,vendor_name,amount\n"
        "TX-1,2025-01-10,Acme Corp,500.00\n"
        "TX-2,2025-02-12,Beta LLC,4500.00\n"
        "TX-3,2025-03-14,Acme Holdings,18000.00\n"
        "TX-4,2025-04-16,Gamma Inc,62000.00\n"
        "TX-5,2025-05-18,Delta Co,120000.00\n"
    ).encode("utf-8")
    src_file = tmp_path / "gov.csv"
    src_file.write_bytes(csv_bytes)
    sha = compute_sha256(csv_bytes)

    # SQL injection protection check on invalid column name
    with pytest.raises(ValueError):
        compile_extract_ast(
            ExtractCondition(field="amount; DROP TABLE datasets--", operator=">", value=10),
            valid_columns={"transaction_id", "date", "vendor_name", "amount"},
            numeric_cols={"amount"},
            params=[],
        )

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    with LocalSession() as db:
        audit = Audit(id="aud-gov-1", name="Gov Audit", client_name="Gov Corp", financial_year="FY 2025", config_json={})
        ds = Dataset(
            id="ds-gov-1",
            audit_id=audit.id,
            dataset_type="transactions",
            filename="gov.csv",
            file_path=str(src_file),
            sha256_hash=sha,
            file_size_bytes=len(csv_bytes),
            row_count=5,
            diagnostics_json={"encoding": "utf-8", "columns": ["transaction_id", "date", "vendor_name", "amount"]},
            inferred_mapping_json={},
            confirmed_mapping_json={"transaction_id": "transaction_id", "date": "date", "vendor_name": "vendor_name", "amount": "amount"},
            mapping_confirmed=True,
        )
        db.add(audit)
        db.add(ds)
        db.commit()

        # 1. Direct Extraction (nested AND/OR criteria)
        criteria = ExtractGroup(
            logic="AND",
            children=[
                ExtractCondition(field="amount", operator="BETWEEN", value=4000, value_end=70000),
                ExtractGroup(
                    logic="OR",
                    children=[
                        ExtractCondition(field="vendor_name", operator="CONTAINS", value="Acme"),
                        ExtractCondition(field="vendor_name", operator="IN", value="Gamma Inc"),
                    ],
                ),
            ],
        )
        prev = execute_direct_extraction(db, ds, DatasetExtractRequest(name="Subset", criteria=criteria, preview_only=True))
        assert prev["matched_rows"] == 2  # TX-3 ($18k Acme) and TX-4 ($62k Gamma)

        ext = execute_direct_extraction(db, ds, DatasetExtractRequest(name="Acme_Gamma_Subset", criteria=criteria, preview_only=False))
        assert ext["matched_rows"] == 2
        assert ext["dataset"]["parent_dataset_id"] == ds.id
        assert len(ext["dataset"]["sha256_hash"]) == 64

        # 2. Reproducible Random & MUS Sampling
        s1 = execute_statistical_sampling(db, ds, DatasetSampleRequest(method="random", sample_size=3, random_seed=77777))
        s2 = execute_statistical_sampling(db, ds, DatasetSampleRequest(method="random", sample_size=3, random_seed=77777))
        assert s1["transaction_ids"] == s2["transaction_ids"]
        assert len(s1["transaction_ids"]) == 3

        mus = execute_statistical_sampling(db, ds, DatasetSampleRequest(method="mus", sample_size=3, random_seed=12345))
        assert mus["sampling_interval"] > 0
        assert "TX-5" in mus["transaction_ids"]  # $120k > interval (~$68.3k) guaranteed hit

        # 3. History Graph lineage
        graph = build_history_graph(db, audit)
        node_types = {n["node_type"] for n in graph["nodes"]}
        assert {"upload", "extraction", "sampling"}.issubset(node_types)
        assert len(graph["edges"]) >= 3


def test_duckdb_pivot_and_distinct_slicers(tmp_path):
    from app.models.db import Dataset
    from app.models.schemas import DatasetPivotRequest, PivotFilterSpec, PivotValueSpec
    from app.services.pivot import execute_dataset_pivot, get_dataset_distinct_values

    csv_bytes = (
        "transaction_id,region,vendor_name,amount\n"
        "T1,East,Acme,1000\n"
        "T2,East,Acme,2000\n"
        "T3,West,Acme,500\n"
        "T4,West,Beta,4000\n"
    ).encode("utf-8")
    pfile = tmp_path / "piv.csv"
    pfile.write_bytes(csv_bytes)

    ds = Dataset(
        id="ds-piv-1",
        audit_id="aud-piv-1",
        dataset_type="transactions",
        filename="piv.csv",
        file_path=str(pfile),
        sha256_hash=compute_sha256(csv_bytes),
        file_size_bytes=len(csv_bytes),
        row_count=4,
        diagnostics_json={},
        inferred_mapping_json={},
        confirmed_mapping_json={},
        mapping_confirmed=True,
    )

    dv = get_dataset_distinct_values(ds, "region")
    assert {x["value"]: x["count"] for x in dv} == {"East": 2, "West": 2}

    # 1D grouped pivot
    p1 = execute_dataset_pivot(
        ds,
        DatasetPivotRequest(
            rows=["vendor_name"],
            columns=[],
            values=[
                PivotValueSpec(field="amount", agg="SUM"),
                PivotValueSpec(field="transaction_id", agg="COUNT_DISTINCT"),
            ],
            filters=[],
        ),
    )
    assert p1["column_totals"]["SUM(amount)"] == 7500.0
    assert p1["column_totals"]["COUNT_DISTINCT(transaction_id)"] == 4

    # 2D cross-tab pivot with slicer filter (region=West)
    p2 = execute_dataset_pivot(
        ds,
        DatasetPivotRequest(
            rows=["vendor_name"],
            columns=["region"],
            values=[PivotValueSpec(field="amount", agg="SUM")],
            filters=[PivotFilterSpec(field="region", values=["West"])],
        ),
    )
    assert p2["total_source_rows"] == 2
    assert p2["column_totals"]["Row Total"] == 4500.0


def test_power_query_formula_and_cross_sheet_join(tmp_path):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session, sessionmaker

    from app.models.db import Audit, Base, Dataset
    from app.models.schemas import (
        DatasetFormulaRequest,
        DatasetJoinRequest,
        DatasetTransformRequest,
        JoinKeyPair,
        TransformStep,
    )
    from app.services.power_query import (
        apply_calculated_formula,
        apply_transform_pipeline,
        compile_formula_expression,
        execute_cross_sheet_join,
    )

    tx_csv = (
        "transaction_id,vendor_name,raw_code,amount,junk_col\n"
        "TX-1,  acme corp ,A-100,1000,dropme\n"
        "TX-2,,A-200,2500,dropme\n"
        "TX-2,,A-200,2500,dropme\n"
        "TX-3,Beta LLC,B-300,60000,dropme\n"
    ).encode("utf-8")
    vm_csv = (
        "vendor_key,risk_tier,payment_terms\n"
        "ACME-CORP,High,NET30\n"
        "BETA-LLC,Low,NET60\n"
    ).encode("utf-8")

    tx_file = tmp_path / "tx_pq.csv"
    tx_file.write_bytes(tx_csv)
    vm_file = tmp_path / "vm_pq.csv"
    vm_file.write_bytes(vm_csv)

    # Disallowed SQL checks
    for bad_expr in [
        "amount; DROP TABLE datasets",
        "1 + 1 -- comment",
        "DELETE FROM datasets",
        "ATTACH 'evil.db'",
    ]:
        with pytest.raises(ValueError):
            compile_formula_expression(bad_expr)

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    with LocalSession() as db:
        audit = Audit(id="aud-pq-1", name="PQ Audit", client_name="PQ Corp", financial_year="FY 2025", config_json={})
        ds_tx = Dataset(
            id="ds-pq-tx",
            audit_id=audit.id,
            dataset_type="transactions",
            filename="tx_pq.csv",
            file_path=str(tx_file),
            source_file_path=str(tx_file),
            sha256_hash=compute_sha256(tx_csv),
            file_size_bytes=len(tx_csv),
            row_count=4,
            diagnostics_json={"encoding": "utf-8", "columns": ["transaction_id", "vendor_name", "raw_code", "amount", "junk_col"]},
            inferred_mapping_json={},
            confirmed_mapping_json={"transaction_id": "transaction_id", "vendor_name": "vendor_name", "amount": "amount"},
            mapping_confirmed=True,
            transform_pipeline=[],
        )
        ds_vm = Dataset(
            id="ds-pq-vm",
            audit_id=audit.id,
            dataset_type="vendor_master",
            filename="vm_pq.csv",
            file_path=str(vm_file),
            source_file_path=str(vm_file),
            sha256_hash=compute_sha256(vm_csv),
            file_size_bytes=len(vm_csv),
            row_count=2,
            diagnostics_json={"encoding": "utf-8", "columns": ["vendor_key", "risk_tier", "payment_terms"]},
            inferred_mapping_json={},
            confirmed_mapping_json={},
            mapping_confirmed=True,
            transform_pipeline=[],
        )
        db.add(audit)
        db.add(ds_tx)
        db.add(ds_vm)
        db.commit()

        # 1. Power Query multi-step transform pipeline
        steps = [
            TransformStep(type="TRIM", column="vendor_name"),
            TransformStep(type="FILL_DOWN", column="vendor_name"),
            TransformStep(type="UPPERCASE", column="vendor_name"),
            TransformStep(type="REPLACE_VALUE", column="vendor_name", find_value="CORP", replace_value="INC"),
            TransformStep(type="SPLIT_COLUMN", column="raw_code", delimiter="-", into_prefix="code", max_parts=2),
            TransformStep(type="REMOVE_DUPLICATES", columns=["transaction_id"]),
            TransformStep(type="CHANGE_TYPE", column="amount", target_type="DOUBLE"),
            TransformStep(type="RENAME_COLUMN", column="vendor_name", new_name="vendor_clean"),
            TransformStep(type="DROP_COLUMN", column="junk_col"),
        ]
        pq_res = apply_transform_pipeline(db, ds_tx, DatasetTransformRequest(steps=steps, preview_only=False))
        assert pq_res["row_count"] == 3
        assert "junk_col" not in pq_res["columns"]
        assert "vendor_clean" in pq_res["columns"]
        assert "code_1" in pq_res["columns"] and "code_2" in pq_res["columns"]
        assert pq_res["rows"][1]["vendor_clean"] == "ACME INC"  # Filled down & uppercased & replaced
        assert ds_tx.source_file_path == str(tx_file)  # Original source preserved

        # Non-destructive replay: drop the REPLACE_VALUE step and confirm ACME CORP returns
        replay_steps = [s for s in steps if s.type != "REPLACE_VALUE"]
        replay_res = apply_transform_pipeline(db, ds_tx, DatasetTransformRequest(steps=replay_steps, preview_only=False))
        assert replay_res["rows"][0]["vendor_clean"] == "ACME CORP"

        # 2. Visual Calculated Formula (IF + SUM OVER window function)
        f_res = apply_calculated_formula(
            db,
            ds_tx,
            DatasetFormulaRequest(
                column_name="high_flag",
                expression="IF(amount >= 50000, 'HIGH', 'NORMAL')",
                preview_only=False,
            ),
        )
        assert "high_flag" in f_res["columns"]
        assert f_res["rows"][2]["high_flag"] == "HIGH"

        w_res = apply_calculated_formula(
            db,
            ds_tx,
            DatasetFormulaRequest(
                column_name="vendor_total",
                expression="SUM(amount) OVER (PARTITION BY vendor_clean)",
                preview_only=False,
            ),
        )
        assert "vendor_total" in w_res["columns"]
        assert float(w_res["rows"][0]["vendor_total"]) == 3500.0  # TX-1 (1000) + TX-2 (2500)

        # 3. Cross-Sheet Join (LEFT & INNER with fuzzy_normalize=True)
        join_prev = execute_cross_sheet_join(
            db,
            audit,
            ds_tx,
            ds_vm,
            DatasetJoinRequest(
                left_dataset_id=ds_tx.id,
                right_dataset_id=ds_vm.id,
                join_type="LEFT",
                join_keys=[JoinKeyPair(left_col="vendor_clean", right_col="vendor_key")],
                fuzzy_normalize=True,
                left_columns=["transaction_id", "vendor_clean", "amount"],
                right_columns=["risk_tier", "payment_terms"],
                output_name="TX_With_Vendor_Master",
                preview_only=True,
            ),
        )
        assert join_prev["total_rows"] == 3
        assert join_prev["matched_rows"] == 3
        assert join_prev["unmatched_left_rows"] == 0

        join_saved = execute_cross_sheet_join(
            db,
            audit,
            ds_tx,
            ds_vm,
            DatasetJoinRequest(
                left_dataset_id=ds_tx.id,
                right_dataset_id=ds_vm.id,
                join_type="INNER",
                join_keys=[JoinKeyPair(left_col="vendor_clean", right_col="vendor_key")],
                fuzzy_normalize=True,
                left_columns=["transaction_id", "vendor_clean", "amount"],
                right_columns=["risk_tier"],
                output_name="TX_Inner_Join",
                preview_only=False,
            ),
        )
        assert join_saved["dataset"]["parent_dataset_id"] == ds_tx.id
        assert join_saved["dataset"]["row_count"] == 3


def test_what_if_simulator_and_excel_working_paper(tmp_path):
    from openpyxl import load_workbook
    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import Session, sessionmaker

    from app.models.db import Audit, AuditLog, AuditRun, Base, Dataset, TransactionFinding
    from app.models.schemas import AuditConfig, AuditSimulateRequest
    from app.reports.excel_exporter import generate_excel_working_paper
    from app.services.analyzer import run_audit_analysis
    from app.services.integrity import compute_dataset_integrity
    from app.services.simulator import simulate_audit_thresholds

    demo = generate_demo_csv_bytes(seed=11, base_rows=80)
    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    with LocalSession() as db:
        audit = Audit(
            id="aud-sim-1",
            name="Sim & Excel Audit",
            client_name="Meridian Industrial",
            financial_year="FY 2025",
            config_json=AuditConfig().model_dump(),
        )
        db.add(audit)
        datasets: list[Dataset] = []
        for dtype, fname in [
            ("transactions", "transactions.csv"),
            ("purchase_orders", "purchase_orders.csv"),
            ("grns", "grns.csv"),
        ]:
            raw = demo[fname]
            fpath = tmp_path / fname
            fpath.write_bytes(raw)
            df, enc = load_dataframe_from_bytes(fname, raw)
            inferred = infer_column_mapping(df, dataset_type=dtype)
            diag = run_preflight_diagnostics(df, enc, inferred, dataset_type=dtype)
            ds = Dataset(
                id=f"ds-sim-{dtype}",
                audit_id=audit.id,
                dataset_type=dtype,
                filename=fname,
                file_path=str(fpath),
                source_file_path=str(fpath),
                sha256_hash=compute_sha256(raw),
                file_size_bytes=len(raw),
                row_count=len(df),
                diagnostics_json=diag,
                inferred_mapping_json=inferred,
                confirmed_mapping_json={k: v.get("source_column") for k, v in inferred.items()},
                mapping_confirmed=True,
            )
            db.add(ds)
            datasets.append(ds)
        db.commit()

        summary = run_audit_analysis(db, audit, actor="Test Runner")
        runs_before = len(db.execute(select(AuditRun).where(AuditRun.audit_id == audit.id)).scalars().all())
        assert runs_before == 1

        # 1. What-If simulation changing multiple thresholds without touching committed run
        sim = simulate_audit_thresholds(
            db,
            audit,
            AuditSimulateRequest(
                split_threshold=20000.0,
                price_tolerance_pct=5.0,
                high_value_percentile=92.0,
                rsf_threshold=2.0,
            ),
        )
        assert sim["committed_unchanged"] is True
        assert sim["baseline"]["total_audited"] == summary["total_audited"]
        assert sim["simulated"]["high_risk_count"] >= sim["baseline"]["high_risk_count"]
        runs_after = len(db.execute(select(AuditRun).where(AuditRun.audit_id == audit.id)).scalars().all())
        assert runs_after == 1

        # 2. Formula-driven 6-tab Excel working paper export
        findings = list(db.execute(select(TransactionFinding).where(TransactionFinding.audit_id == audit.id)).scalars().all())
        logs = list(db.execute(select(AuditLog).where(AuditLog.audit_id == audit.id)).scalars().all())
        integrity_reports = [compute_dataset_integrity(db, ds) for ds in datasets]

        xlsx_bytes = generate_excel_working_paper(audit, datasets, findings, logs, integrity_reports=integrity_reports)
        wb = load_workbook(io.BytesIO(xlsx_bytes), data_only=False)
        assert wb.sheetnames == [
            "Executive Summary",
            "Control Totals & Stats",
            "CAAT Exceptions",
            "Three-Way Match",
            "Gap & Fuzzy Results",
            "Audit Log Trail",
        ]

        ws_exec = wb["Executive Summary"]
        formulas_text = " ".join(
            str(cell.value)
            for row in ws_exec.iter_rows(values_only=False)
            for cell in row
            if isinstance(cell.value, str) and cell.value.startswith("=")
        )
        assert "COUNTIF(" in formulas_text
        assert "SUMIF(" in formulas_text
        assert "AVERAGE(" in formulas_text
        assert len(ws_exec._charts) >= 2

        ws_caat = wb["CAAT Exceptions"]
        assert ws_caat.freeze_panes == "A2"
        assert ws_caat.auto_filter.ref is not None
        assert len(ws_caat.conditional_formatting) >= 2

        ws_twm = wb["Three-Way Match"]
        assert ws_twm.freeze_panes == "A2"
        if ws_twm.max_row >= 2:
            assert str(ws_twm["J2"].value).startswith("=IF(")
            assert str(ws_twm["M2"].value).startswith("=IF(")
            assert str(ws_twm["N2"].value).startswith("=IF(")


def test_dual_role_auth_jwt_and_rbac():
    from fastapi import HTTPException, Response
    from fastapi.security import HTTPAuthorizationCredentials
    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import Session, sessionmaker

    from app.api.auth_routes import login_account, logout_account, register_account
    from app.api.client_routes import (
        assign_client_audits,
        create_client,
        list_clients,
        reset_client_password,
        update_client_status,
    )
    from app.models.db import Audit, AuditLog, Base, User
    from app.models.schemas import (
        ClientAssignAuditsRequest,
        ClientCreateRequest,
        ClientResetPasswordRequest,
        ClientStatusUpdateRequest,
        LoginRequest,
        RegisterRequest,
    )
    from app.services.auth import (
        decode_access_token,
        ensure_audit_access,
        require_auditor,
        require_client_or_auditor,
        seed_demo_auth_accounts,
        verify_password,
    )

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    with LocalSession() as db:
        aud_a = Audit(id="aud-a", name="Meridian FY25 Audit", client_name="Meridian Global Holdings", financial_year="FY 2025", config_json={})
        aud_b = Audit(id="aud-b", name="Other Client Audit", client_name="Unrelated Corp", financial_year="FY 2025", config_json={})
        db.add(aud_a)
        db.add(aud_b)
        db.commit()

        seed_demo_auth_accounts(db)
        demo_aud = db.execute(select(User).where(User.email == "auditor@ledgerpulse.local")).scalar_one()
        demo_cli = db.execute(select(User).where(User.email == "client@meridianglobal.local")).scalar_one()
        assert demo_aud.role == "AUDITOR"
        assert demo_cli.role == "CLIENT"
        assert demo_cli.created_by_auditor_id == demo_aud.user_id
        assert verify_password("Auditor@123", demo_aud.password_hash)
        assert verify_password("Client@123", demo_cli.password_hash)

        # Public registration MUST block role="CLIENT" with 403
        with pytest.raises(HTTPException) as reg_cli_exc:
            register_account(
                RegisterRequest(
                    email="blocked@client.io",
                    full_name="Blocked Client",
                    password="Password123",
                    role="CLIENT",
                    organization_name="Unrelated Corp",
                ),
                Response(),
                db,
            )
        assert reg_cli_exc.value.status_code == 403

        # Public registration succeeds for role="AUDITOR"
        reg_aud2 = register_account(
            RegisterRequest(
                email="second.auditor@firm.io",
                full_name="Second Auditor",
                password="Password123",
                role="AUDITOR",
                organization_name="Partner Firm LLP",
            ),
            Response(),
            db,
        )
        auditor2 = db.execute(select(User).where(User.user_id == reg_aud2.user.user_id)).scalar_one()
        assert auditor2.role == "AUDITOR"

        # Cross-auditor ownership check: auditor2 cannot access demo_aud's audits
        with pytest.raises(HTTPException) as cross_aud_exc:
            ensure_audit_access(db, "aud-a", auditor2)
        assert cross_aud_exc.value.status_code == 403

        # Portal role mismatch must raise 403
        with pytest.raises(HTTPException) as exc_info:
            login_account(
                LoginRequest(email="auditor@ledgerpulse.local", password="Auditor@123", portal_role="CLIENT"),
                Response(),
                db,
            )
        assert exc_info.value.status_code == 403

        # Successful Auditor login returns JWT with sub, role, org, exp
        res_aud = login_account(
            LoginRequest(email="auditor@ledgerpulse.local", password="Auditor@123", portal_role="AUDITOR"),
            Response(),
            db,
        )
        claims = decode_access_token(res_aud.access_token)
        assert claims["sub"] == demo_aud.user_id
        assert claims["role"] == "AUDITOR"
        assert claims["org"] == "LedgerPulse Assurance LLP"
        assert "exp" in claims

        # Auditor creates a second Client via /api/v1/clients assigned only to aud-b
        created_cli2 = create_client(
            ClientCreateRequest(
                full_name="Jane Client",
                organization_name="Unrelated Corp",
                email="finance@unrelated.io",
                password="ClientPass@456",
                audit_ids=["aud-b"],
            ),
            auditor=demo_aud,
            db=db,
        )
        assert created_cli2.created_by_auditor_id == demo_aud.user_id
        assert created_cli2.assigned_audit_count == 1
        cli2 = db.execute(select(User).where(User.user_id == created_cli2.user_id)).scalar_one()

        # Auditor lists only their own clients; auditor2 sees 0 clients
        assert len(list_clients(auditor=demo_aud, db=db)) == 2
        assert len(list_clients(auditor=auditor2, db=db)) == 0

        # RBAC dependency checks
        assert require_auditor(demo_aud).user_id == demo_aud.user_id
        with pytest.raises(HTTPException) as rbac_exc:
            require_auditor(demo_cli)
        assert rbac_exc.value.status_code == 403
        assert require_client_or_auditor(demo_cli).user_id == demo_cli.user_id

        # Engagement-level client isolation via audit_access
        assert ensure_audit_access(db, "aud-a", demo_cli).id == "aud-a"
        with pytest.raises(HTTPException) as iso_exc:
            ensure_audit_access(db, "aud-b", demo_cli)
        assert iso_exc.value.status_code == 403
        assert ensure_audit_access(db, "aud-b", cli2).id == "aud-b"
        assert ensure_audit_access(db, "aud-b", demo_aud).id == "aud-b"

        # Assign & revoke audits for cli2
        reassigned = assign_client_audits(
            cli2.user_id,
            ClientAssignAuditsRequest(audit_ids=["aud-a", "aud-b"], mode="set"),
            auditor=demo_aud,
            db=db,
        )
        assert reassigned.assigned_audit_count == 2
        revoked = assign_client_audits(
            cli2.user_id,
            ClientAssignAuditsRequest(audit_ids=["aud-a"], mode="revoke"),
            auditor=demo_aud,
            db=db,
        )
        assert [a.id for a in revoked.assigned_audits] == ["aud-b"]

        # Reset client password and verify login works with new temp password
        reset_res = reset_client_password(cli2.user_id, ClientResetPasswordRequest(), auditor=demo_aud, db=db)
        login_res = login_account(
            LoginRequest(email="finance@unrelated.io", password=reset_res.temporary_password, portal_role="CLIENT"),
            Response(),
            db,
        )
        assert login_res.user.role == "CLIENT"

        # Deactivate client -> login blocked with 403
        update_client_status(cli2.user_id, ClientStatusUpdateRequest(is_active=False), auditor=demo_aud, db=db)
        with pytest.raises(HTTPException) as disabled_exc:
            login_account(
                LoginRequest(email="finance@unrelated.io", password=reset_res.temporary_password, portal_role="CLIENT"),
                Response(),
                db,
            )
        assert disabled_exc.value.status_code == 403

        # Logout records AUTH_LOGOUT in audit_logs
        logout_account(
            Response(),
            credentials=HTTPAuthorizationCredentials(scheme="Bearer", credentials=res_aud.access_token),
            cookie_token=None,
            db=db,
        )
        actions = {log.action for log in db.execute(select(AuditLog)).scalars().all()}
        assert {
            "AUTH_LOGIN",
            "AUTH_LOGIN_ROLE_MISMATCH",
            "AUTH_REGISTER",
            "AUTH_LOGOUT",
            "CREATE_CLIENT",
            "CLIENT_ACCESS_UPDATED",
            "CLIENT_PASSWORD_RESET",
            "CLIENT_STATUS_CHANGED",
        }.issubset(actions)


def test_strict_rbac_matrix_and_client_filtering(tmp_path):
    from fastapi import HTTPException
    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import Session, sessionmaker

    from app.api.routes import (
        add_client_inquiry_response,
        export_excel,
        export_pdf,
        get_audit_logs,
        list_audits,
        list_shared_inquiries,
        toggle_share_reports_with_client,
    )
    from app.core.rbac import require_auditor, require_client_or_auditor, verify_audit_access
    from app.models.db import Audit, AuditAccess, AuditLog, Base, Dataset, TransactionFinding, User
    from app.models.schemas import AuditConfig, AuditShareReportsRequest, ClientInquiryCommentRequest
    from app.services.auth import hash_password

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    with LocalSession() as db:
        auditor = User(
            user_id="aud-u1",
            email="aud1@firm.io",
            full_name="Lead Auditor",
            password_hash=hash_password("Pass123"),
            role="AUDITOR",
            organization_name="Firm",
            is_active=True,
        )
        client = User(
            user_id="cli-u1",
            email="cli1@corp.io",
            full_name="Client CFO",
            password_hash=hash_password("Pass123"),
            role="CLIENT",
            organization_name="Corp",
            created_by_auditor_id="aud-u1",
            is_active=True,
        )
        db.add(auditor)
        db.add(client)

        audit = Audit(
            id="rbac-aud-1",
            name="RBAC Matrix Audit",
            client_name="Corp",
            financial_year="FY 2025",
            status="completed",
            owner_id="aud-u1",
            shared_with_client=False,
            config_json=AuditConfig().model_dump(),
            summary_json={"total_audited": 10, "high_risk_count": 3, "p99_threshold": 50000.0},
        )
        db.add(audit)
        db.add(AuditAccess(audit_id=audit.id, user_id=client.user_id, access_level="CONTRIBUTOR"))

        csv_file = tmp_path / "tx.csv"
        csv_file.write_text("transaction_id,amount\nTX-1,100\n", encoding="utf-8")
        ds = Dataset(
            id="rbac-ds-1",
            audit_id=audit.id,
            dataset_type="transactions",
            filename="tx.csv",
            file_path=str(csv_file),
            source_file_path=str(csv_file),
            sha256_hash=compute_sha256(b"transaction_id,amount\nTX-1,100\n"),
            file_size_bytes=26,
            row_count=1,
            diagnostics_json={},
            inferred_mapping_json={},
            confirmed_mapping_json={},
            mapping_confirmed=True,
        )
        db.add(ds)

        tf_shared = TransactionFinding(
            id="tf-shared",
            audit_id=audit.id,
            dataset_id=ds.id,
            row_index=0,
            transaction_id="TX-1",
            amount=9500.0,
            risk_score=75,
            severity="High",
            triggered_rules_json=["SPLIT_TRANSACTION"],
            score_breakdown_json=[{"rule_id": "SPLIT_TRANSACTION", "label": "Split", "points": 30, "evidence": "Evidence A"}],
            investigation_status="Escalated",
            auditor_notes="SUPER SECRET INTERNAL NOTE",
            shared_with_client=True,
            client_responses_json=[],
        )
        tf_internal = TransactionFinding(
            id="tf-internal",
            audit_id=audit.id,
            dataset_id=ds.id,
            row_index=1,
            transaction_id="TX-2",
            amount=500.0,
            risk_score=20,
            severity="Low",
            triggered_rules_json=[],
            score_breakdown_json=[],
            investigation_status="Open",
            auditor_notes="Internal review only",
            shared_with_client=False,
            client_responses_json=[],
        )
        db.add(tf_shared)
        db.add(tf_internal)
        db.add(AuditLog(audit_id=audit.id, action="CREATE_CLIENT", actor="aud1@firm.io", details_json={"secret": 1}))
        db.add(AuditLog(audit_id=audit.id, action="ANALYSIS_EXECUTED", actor="aud1@firm.io", details_json={"total_audited": 10}))
        db.commit()

        # 1. Role dependency checks
        assert require_auditor(auditor).user_id == auditor.user_id
        with pytest.raises(HTTPException) as exc_role:
            require_auditor(client)
        assert exc_role.value.status_code == 403
        assert "Insufficient role permissions" in exc_role.value.detail
        assert require_client_or_auditor(client).user_id == client.user_id

        # verify_audit_access with require_owner=True denies assigned client
        with pytest.raises(HTTPException) as exc_own:
            verify_audit_access(audit.id, client, db, require_owner=True)
        assert exc_own.value.status_code == 403

        # 2. Client summary redaction hides high_risk_count / p99_threshold
        cli_audits = list_audits(current_user=client, db=db)
        assert len(cli_audits) == 1
        assert "high_risk_count" not in (cli_audits[0].summary_json or {})

        # 3. Inquiry filtering: Auditor adds 1 internal note & 1 public query; Client sees ONLY public query!
        add_client_inquiry_response(
            audit.id,
            tf_shared.id,
            ClientInquiryCommentRequest(message="Internal suspicion note", is_internal=True),
            current_user=auditor,
            db=db,
        )
        add_client_inquiry_response(
            audit.id,
            tf_shared.id,
            ClientInquiryCommentRequest(message="Please upload signed PO", is_internal=False),
            current_user=auditor,
            db=db,
        )
        cli_inqs = list_shared_inquiries(audit.id, current_user=client, db=db)
        assert len(cli_inqs) == 1
        assert cli_inqs[0].transaction_id == "TX-1"
        assert [c["message"] for c in cli_inqs[0].client_responses] == ["Please upload signed PO"]

        # Client cannot reply to unshared transaction tf_internal (403)
        with pytest.raises(HTTPException) as exc_unshared:
            add_client_inquiry_response(
                audit.id,
                tf_internal.id,
                ClientInquiryCommentRequest(message="Trying unshared"),
                current_user=client,
                db=db,
            )
        assert exc_unshared.value.status_code == 403

        # 4. Working paper export gating by shared_with_client
        with pytest.raises(HTTPException) as exc_pdf:
            export_pdf(audit.id, current_user=client, db=db)
        assert exc_pdf.value.status_code == 403
        with pytest.raises(HTTPException) as exc_xlsx:
            export_excel(audit.id, current_user=client, db=db)
        assert exc_xlsx.value.status_code == 403

        # Auditor shares working papers -> Client can download
        toggle_share_reports_with_client(
            audit.id,
            AuditShareReportsRequest(shared_with_client=True),
            auditor=auditor,
            db=db,
        )
        pdf_resp = export_pdf(audit.id, current_user=client, db=db)
        assert pdf_resp.media_type == "application/pdf"
        xlsx_resp = export_excel(audit.id, current_user=client, db=db)
        assert len(xlsx_resp.body) > 1000

        # 5. Audit logs hide internal CREATE_CLIENT from client
        cli_logs = get_audit_logs(audit.id, current_user=client, db=db)
        cli_actions = {l.action for l in cli_logs}
        assert "CREATE_CLIENT" not in cli_actions
        assert "ANALYSIS_EXECUTED" in cli_actions


def test_forgot_and_reset_password_flow(monkeypatch):
    from datetime import datetime, timedelta, timezone
    from urllib.parse import parse_qs, urlparse

    from fastapi import HTTPException, Response
    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import Session, sessionmaker

    from app.api.auth_routes import forgot_password, login_account, reset_password
    from app.config import settings
    from app.models.db import AuditLog, Base, PasswordResetToken, User
    from app.models.schemas import ForgotPasswordRequest, LoginRequest, ResetPasswordRequest
    from app.services.auth import hash_password

    monkeypatch.setattr(settings, "expose_dev_reset_link", True)

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    with LocalSession() as db:
        auditor = User(
            user_id="fp-aud-1",
            email="aud@firm.local",
            full_name="Auditor FP",
            password_hash=hash_password("OldPass@123"),
            role="AUDITOR",
            organization_name="Firm",
            is_active=True,
        )
        client = User(
            user_id="fp-cli-1",
            email="cli@corp.local",
            full_name="Client FP",
            password_hash=hash_password("OldClient@123"),
            role="CLIENT",
            organization_name="Corp",
            created_by_auditor_id="fp-aud-1",
            is_active=True,
        )
        db.add(auditor)
        db.add(client)
        db.commit()

        # 1. Unknown email still returns generic 200 without dev_reset_url
        unk = forgot_password(ForgotPasswordRequest(email="nobody@nowhere.local", portal_role="AUDITOR"), db)
        assert "If an account exists" in unk.message
        assert unk.dev_reset_url is None

        # 2. Request twice for client -> first unused token invalidated, second valid
        r1 = forgot_password(ForgotPasswordRequest(email="cli@corp.local", portal_role="CLIENT"), db)
        r2 = forgot_password(ForgotPasswordRequest(email="cli@corp.local", portal_role="CLIENT"), db)
        assert r1.dev_reset_url and r2.dev_reset_url
        tok1 = parse_qs(urlparse(r1.dev_reset_url).query)["token"][0]
        tok2 = parse_qs(urlparse(r2.dev_reset_url).query)["token"][0]

        # Ensure plain token is NOT stored in DB (only SHA-256 hash)
        stored_hashes = [row.token_hash for row in db.execute(select(PasswordResetToken)).scalars().all()]
        assert tok2 not in stored_hashes
        assert all(len(h) == 64 for h in stored_hashes)

        # Superseded token tok1 must fail
        with pytest.raises(HTTPException) as exc_old:
            reset_password(ResetPasswordRequest(token=tok1, new_password="NewClient@123", portal_role="CLIENT"), db)
        assert exc_old.value.status_code == 400

        # Mismatched portal_role for tok2 must fail
        with pytest.raises(HTTPException) as exc_role:
            reset_password(ResetPasswordRequest(token=tok2, new_password="NewClient@123", portal_role="AUDITOR"), db)
        assert exc_role.value.status_code == 400

        # Valid reset succeeds, updates password, and marks token used (single-use)
        done = reset_password(ResetPasswordRequest(token=tok2, new_password="NewClient@123", portal_role="CLIENT"), db)
        assert "reset successfully" in done.message

        with pytest.raises(HTTPException) as exc_reuse:
            reset_password(ResetPasswordRequest(token=tok2, new_password="AnotherPass@123", portal_role="CLIENT"), db)
        assert exc_reuse.value.status_code == 400

        # Client logs in with new password
        logged = login_account(LoginRequest(email="cli@corp.local", password="NewClient@123", portal_role="CLIENT"), Response(), db)
        assert logged.user.email == "cli@corp.local"

        # 3. Expired token rejected
        r3 = forgot_password(ForgotPasswordRequest(email="aud@firm.local", portal_role="AUDITOR"), db)
        tok3 = parse_qs(urlparse(r3.dev_reset_url).query)["token"][0]
        latest = db.execute(
            select(PasswordResetToken).where(PasswordResetToken.user_id == "fp-aud-1", PasswordResetToken.used_at.is_(None))
        ).scalar_one()
        latest.expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
        db.commit()
        with pytest.raises(HTTPException) as exc_exp:
            reset_password(ResetPasswordRequest(token=tok3, new_password="NewAud@123", portal_role="AUDITOR"), db)
        assert exc_exp.value.status_code == 400

        actions = {l.action for l in db.execute(select(AuditLog)).scalars().all()}
        assert {"PASSWORD_RESET_REQUESTED", "PASSWORD_RESET_COMPLETED"}.issubset(actions)

        # 4. EXPOSE_DEV_RESET_LINK=false suppresses dev_reset_url and SMTP settings send TLS email cleanly
        from app import config as app_config
        import smtplib

        sent_msgs = []

        class _FakeSMTP:
            def __init__(self, host, port, timeout=15):
                self.host = host
                self.port = port
                self.tls_called = False
                self.logged_in = None

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def ehlo(self):
                pass

            def starttls(self):
                self.tls_called = True

            def login(self, u, p):
                self.logged_in = (u, p)

            def send_message(self, msg):
                sent_msgs.append((self.host, self.port, self.tls_called, self.logged_in, msg))

        orig_smtp = smtplib.SMTP
        orig_cfg = (
            app_config.settings.expose_dev_reset_link,
            app_config.settings.smtp_host,
            app_config.settings.smtp_port,
            app_config.settings.smtp_username,
            app_config.settings.smtp_password,
            app_config.settings.smtp_from_email,
            app_config.settings.smtp_from_name,
            app_config.settings.smtp_use_tls,
        )
        try:
            smtplib.SMTP = _FakeSMTP  # type: ignore[assignment]
            app_config.settings.expose_dev_reset_link = False
            app_config.settings.smtp_host = "smtp.gmail.com"
            app_config.settings.smtp_port = 587
            app_config.settings.smtp_username = "yourgmail@gmail.com"
            app_config.settings.smtp_password = "your_16_char_app_password"
            app_config.settings.smtp_from_email = "yourgmail@gmail.com"
            app_config.settings.smtp_from_name = "LedgerPulse Security"
            app_config.settings.smtp_use_tls = True

            r4 = forgot_password(ForgotPasswordRequest(email="cli@corp.local", portal_role="CLIENT"), db)
            assert r4.dev_reset_url is None
            assert len(sent_msgs) == 1
            host, port, tls_called, logged_in, msg = sent_msgs[0]
            assert host == "smtp.gmail.com" and port == 587 and tls_called is True
            assert logged_in == ("yourgmail@gmail.com", "your_16_char_app_password")
            assert "LedgerPulse Security <yourgmail@gmail.com>" in msg["From"]
        finally:
            smtplib.SMTP = orig_smtp  # type: ignore[assignment]
            (
                app_config.settings.expose_dev_reset_link,
                app_config.settings.smtp_host,
                app_config.settings.smtp_port,
                app_config.settings.smtp_username,
                app_config.settings.smtp_password,
                app_config.settings.smtp_from_email,
                app_config.settings.smtp_from_name,
                app_config.settings.smtp_use_tls,
            ) = orig_cfg


def test_seed_multiple_demo_audits_and_idempotency():
    import shutil
    from pathlib import Path

    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import Session, sessionmaker

    from app.api.routes import list_audits, seed_multiple_demo_audits
    from app.models.db import Audit, AuditLog, Base, Dataset, User
    from app.models.schemas import SeedDemosRequest
    from app.services.auth import hash_password

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    created_dirs: list[Path] = []
    try:
        with LocalSession() as db:
            aud1 = User(
                user_id="seed-aud-1",
                email="aud1@seed.local",
                full_name="Auditor One",
                password_hash=hash_password("Pass@1234"),
                role="AUDITOR",
                organization_name="Firm A",
                is_active=True,
            )
            aud2 = User(
                user_id="seed-aud-2",
                email="aud2@seed.local",
                full_name="Auditor Two",
                password_hash=hash_password("Pass@1234"),
                role="AUDITOR",
                organization_name="Firm B",
                is_active=True,
            )
            db.add(aud1)
            db.add(aud2)
            db.commit()

            resp1 = seed_multiple_demo_audits(SeedDemosRequest(count=4), auditor=aud1, db=db)
            assert len(resp1.created) == 4
            assert resp1.skipped_count == 0
            assert resp1.message == "Created 4 demo audits ready to inspect or assign to clients."

            for ds_path in db.execute(select(Dataset.file_path)).scalars().all():
                created_dirs.append(Path(ds_path).parent.parent)

            aud1_audits = list_audits(current_user=aud1, db=db)
            aud2_audits = list_audits(current_user=aud2, db=db)
            assert len(aud1_audits) == 4
            assert len(aud2_audits) == 0

            by_client: dict[str, Audit] = {a.client_name: a for a in aud1_audits}
            assert set(by_client.keys()) == {
                "Aetherion Manufacturing Corp.",
                "Meridian Retail Logistics",
                "Apex Pharma Solutions",
                "Nova Cloud Technologies",
            }
            for item in resp1.created:
                assert 240 <= item.row_count <= 320
                assert item.exception_count > 0

            # Scenario-specific checks across the 4 presets
            aeth_rules = (by_client["Aetherion Manufacturing Corp."].summary_json or {}).get("rule_counts", {})
            assert aeth_rules.get("DUPLICATE_INVOICE", 0) > 0
            assert aeth_rules.get("PO_GRN_MISMATCH", 0) > 0
            assert aeth_rules.get("WEEKEND_POSTING", 0) > 0

            mer_rules = (by_client["Meridian Retail Logistics"].summary_json or {}).get("rule_counts", {})
            assert mer_rules.get("SPLIT_TRANSACTION", 0) > 0
            assert mer_rules.get("FUZZY_DUPLICATE", 0) > 0
            assert mer_rules.get("OFF_HOURS_POSTING", 0) > 0

            apex_rules = (by_client["Apex Pharma Solutions"].summary_json or {}).get("rule_counts", {})
            assert apex_rules.get("GAP_DETECTION", 0) > 0
            assert apex_rules.get("HIGH_VALUE_OUTLIER", 0) > 0

            nova_rules = (by_client["Nova Cloud Technologies"].summary_json or {}).get("rule_counts", {})
            assert nova_rules.get("PO_GRN_MISMATCH", 0) > 0
            assert nova_rules.get("BENFORD_ANOMALY", 0) > 0 or nova_rules.get("BENFORD_FIRST_TWO", 0) > 0

            # Sample audit logs exist per audit
            logs_count = len(db.execute(select(AuditLog)).scalars().all())
            assert logs_count >= 8

            # Idempotent re-call skips all 4 existing presets for aud1
            resp2 = seed_multiple_demo_audits(None, auditor=aud1, db=db)
            assert len(resp2.created) == 0
            assert resp2.skipped_count == 4

            # Second auditor gets their own independent 4 demo audits
            resp_aud2 = seed_multiple_demo_audits(SeedDemosRequest(count=4), auditor=aud2, db=db)
            assert len(resp_aud2.created) == 4
            assert len(list_audits(current_user=aud2, db=db)) == 4

            for ds_path in db.execute(select(Dataset.file_path)).scalars().all():
                created_dirs.append(Path(ds_path).parent.parent)
    finally:
        for d in set(created_dirs):
            shutil.rmtree(d, ignore_errors=True)


def test_ai_and_automation_modules_and_rbac():
    import asyncio
    import shutil
    from pathlib import Path

    from fastapi import HTTPException
    import pytest
    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import Session, sessionmaker

    from app.api.routes import (
        ask_ledger_query,
        export_management_letter_pdf,
        generate_management_letter_endpoint,
        get_ml_anomalies_endpoint,
        list_management_letters,
        run_ml_anomalies_endpoint,
        seed_multiple_demo_audits,
        update_management_letter,
    )
    from app.core.rbac import require_auditor
    from app.models.db import Audit, AuditAccess, Base, Dataset, ManagementLetter, MlAnomalySignal, TransactionFinding, User
    from app.models.schemas import (
        AskLedgerRequest,
        ManagementLetterUpdateRequest,
        MlAnomaliesRequest,
        SeedDemosRequest,
    )
    from app.services.ask_ledger import _describe_schema_only, validate_safe_select_sql
    from app.services.auth import hash_password

    # 1. SQL Safety Validator checks
    for unsafe_sql in [
        "DROP TABLE ledger_data",
        "DELETE FROM ledger_data WHERE 1=1",
        "UPDATE ledger_data SET amount = 0",
        "INSERT INTO ledger_data VALUES (1)",
        "ALTER TABLE ledger_data ADD COLUMN x INT",
        "ATTACH 'evil.db' AS e",
        "COPY ledger_data TO 'out.csv'",
        "CREATE TABLE x AS SELECT * FROM ledger_data",
        "SELECT * FROM ledger_data; DROP TABLE ledger_data;",
    ]:
        with pytest.raises(ValueError):
            validate_safe_select_sql(unsafe_sql)

    safe_cte = validate_safe_select_sql("WITH x AS (SELECT * FROM ledger_data) SELECT * FROM x")
    assert safe_cte.endswith("LIMIT 500")
    assert validate_safe_select_sql("SELECT * FROM ledger_data LIMIT 9999").endswith("LIMIT 500")

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    created_dirs: list[Path] = []
    try:
        with LocalSession() as db:
            aud1 = User(
                user_id="ai-aud-1",
                email="aud1@ai.local",
                full_name="AI Auditor",
                password_hash=hash_password("Pass@1234"),
                role="AUDITOR",
                organization_name="Firm A",
                is_active=True,
            )
            aud2 = User(
                user_id="ai-aud-2",
                email="aud2@ai.local",
                full_name="Other Auditor",
                password_hash=hash_password("Pass@1234"),
                role="AUDITOR",
                organization_name="Firm B",
                is_active=True,
            )
            cli = User(
                user_id="ai-cli-1",
                email="cli@ai.local",
                full_name="Client User",
                password_hash=hash_password("Pass@1234"),
                role="CLIENT",
                organization_name="Client Org",
                created_by_auditor_id="ai-aud-1",
                is_active=True,
            )
            db.add_all([aud1, aud2, cli])
            db.commit()

            seeded = seed_multiple_demo_audits(SeedDemosRequest(count=1), auditor=aud1, db=db)
            audit_id = seeded.created[0].audit_id
            db.add(AuditAccess(audit_id=audit_id, user_id=cli.user_id, access_level="CONTRIBUTOR"))
            db.commit()

            tx_ds = db.execute(
                select(Dataset).where(Dataset.audit_id == audit_id, Dataset.dataset_type == "transactions")
            ).scalar_one()
            for ds_path in db.execute(select(Dataset.file_path)).scalars().all():
                created_dirs.append(Path(ds_path).parent.parent)

            # Schema-only leak test
            import pandas as pd
            schema_only = _describe_schema_only(pd.DataFrame({"vendor_name": ["Secret Vendor 999"], "amount": [12345.67]}))
            assert "Secret Vendor 999" not in str(schema_only)

            # 2. Ask Your Ledger (NL -> DuckDB SELECT)
            ask_res = asyncio.run(
                ask_ledger_query(
                    audit_id,
                    AskLedgerRequest(question="Show me all weekend invoices over ₹50,000 from Cobalt", dataset_id=tx_ds.id),
                    current_user=aud1,
                    db=db,
                )
            )
            assert "SELECT" in ask_res.sql.upper()
            assert "LIMIT" in ask_res.sql.upper()
            assert ask_res.row_count >= 1
            assert any("Cobalt" in str(r.get("vendor_name", "")) for r in ask_res.rows)

            # 3. Management Letter Drafter + Update + PDF
            letter = asyncio.run(generate_management_letter_endpoint(audit_id, current_user=aud1, db=db))
            assert len(letter.findings) >= 1
            assert letter.findings[0].observation and letter.findings[0].risk_impact
            assert letter.findings[0].root_cause and letter.findings[0].recommendation
            assert len(list_management_letters(audit_id, current_user=aud1, db=db)) == 1

            updated_letter = update_management_letter(
                audit_id,
                letter.id,
                ManagementLetterUpdateRequest(edited_markdown="Partner Sign-off: Verified remediation timeline."),
                current_user=aud1,
                db=db,
            )
            assert "Partner Sign-off" in (updated_letter.edited_markdown or "")

            pdf_resp = export_management_letter_pdf(audit_id, letter.id, current_user=aud1, db=db)
            assert pdf_resp.media_type == "application/pdf"
            assert pdf_resp.body.startswith(b"%PDF-")

            # 4. Isolation Forest ML Anomaly Signals (isolated from deterministic CAAT scores)
            before_scores = {
                r[0]: r[1]
                for r in db.execute(
                    select(TransactionFinding.id, TransactionFinding.risk_score).where(TransactionFinding.audit_id == audit_id)
                ).all()
            }
            ml_res = run_ml_anomalies_endpoint(
                audit_id,
                MlAnomaliesRequest(dataset_id=tx_ds.id, contamination=0.05),
                current_user=aud1,
                db=db,
            )
            assert ml_res.stats.flagged_count >= 1
            assert len(ml_res.signals) == ml_res.stats.flagged_count
            assert len(ml_res.signals[0].feature_contributions) >= 1
            assert len(db.execute(select(MlAnomalySignal).where(MlAnomalySignal.audit_id == audit_id)).scalars().all()) == ml_res.stats.flagged_count

            after_scores = {
                r[0]: r[1]
                for r in db.execute(
                    select(TransactionFinding.id, TransactionFinding.risk_score).where(TransactionFinding.audit_id == audit_id)
                ).all()
            }
            assert before_scores == after_scores

            saved_ml = get_ml_anomalies_endpoint(audit_id, dataset_id=tx_ds.id, current_user=aud1, db=db)
            assert saved_ml is not None and saved_ml.stats.flagged_count == ml_res.stats.flagged_count

            # 5. Strict RBAC: non-owner Auditor (403) and Client (403)
            with pytest.raises(HTTPException) as exc_aud2:
                asyncio.run(
                    ask_ledger_query(
                        audit_id,
                        AskLedgerRequest(question="Show top 5 invoices", dataset_id=tx_ds.id),
                        current_user=aud2,
                        db=db,
                    )
                )
            assert exc_aud2.value.status_code == 403

            with pytest.raises(HTTPException) as exc_ml_aud2:
                run_ml_anomalies_endpoint(audit_id, MlAnomaliesRequest(dataset_id=tx_ds.id), current_user=aud2, db=db)
            assert exc_ml_aud2.value.status_code == 403

            with pytest.raises(HTTPException) as exc_let_aud2:
                asyncio.run(generate_management_letter_endpoint(audit_id, current_user=aud2, db=db))
            assert exc_let_aud2.value.status_code == 403

            with pytest.raises(HTTPException) as exc_cli_role:
                require_auditor(cli)
            assert exc_cli_role.value.status_code == 403
    finally:
        for d in set(created_dirs):
            shutil.rmtree(d, ignore_errors=True)


def test_audit_governance_signoff_pbc_and_materiality():
    import asyncio
    import io
    import shutil
    from pathlib import Path

    from fastapi import HTTPException, UploadFile
    import pytest
    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import Session, sessionmaker

    from app.api.routes import (
        add_client_inquiry_response,
        analyze_audit,
        create_pbc_request,
        delete_audit,
        get_materiality_config,
        list_pbc_requests,
        review_pbc_request,
        seed_multiple_demo_audits,
        sign_off_audit,
        update_transaction_investigation,
        upload_pbc_evidence,
        upsert_materiality_config,
    )
    from app.core.rbac import require_audit_unlocked, require_auditor
    from app.models.db import Audit, AuditAccess, AuditLog, Base, Dataset, TransactionFinding, User
    from app.models.schemas import (
        ClientInquiryCommentRequest,
        MaterialityUpdateRequest,
        PbcCreateRequest,
        PbcReviewRequest,
        SeedDemosRequest,
        SignOffRequest,
        TransactionUpdateRequest,
    )
    from app.services.auth import hash_password

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    created_dirs: list[Path] = []
    try:
        with LocalSession() as db:
            aud1 = User(
                user_id="gov-aud-1",
                email="aud1@gov.local",
                full_name="Lead Auditor",
                password_hash=hash_password("Pass@1234"),
                role="AUDITOR",
                organization_name="Firm A",
                is_active=True,
            )
            aud2 = User(
                user_id="gov-aud-2",
                email="aud2@gov.local",
                full_name="Other Auditor",
                password_hash=hash_password("Pass@1234"),
                role="AUDITOR",
                organization_name="Firm B",
                is_active=True,
            )
            cli1 = User(
                user_id="gov-cli-1",
                email="cli1@gov.local",
                full_name="Assigned Client",
                password_hash=hash_password("Pass@1234"),
                role="CLIENT",
                organization_name="Corp A",
                created_by_auditor_id="gov-aud-1",
                is_active=True,
            )
            cli2 = User(
                user_id="gov-cli-2",
                email="cli2@gov.local",
                full_name="Unassigned Client",
                password_hash=hash_password("Pass@1234"),
                role="CLIENT",
                organization_name="Corp B",
                created_by_auditor_id="gov-aud-1",
                is_active=True,
            )
            db.add_all([aud1, aud2, cli1, cli2])
            db.commit()

            seeded = seed_multiple_demo_audits(SeedDemosRequest(count=1), auditor=aud1, db=db)
            audit_id = seeded.created[0].audit_id
            db.add(AuditAccess(audit_id=audit_id, user_id=cli1.user_id, access_level="CONTRIBUTOR"))
            db.commit()

            audit_obj = db.execute(select(Audit).where(Audit.id == audit_id)).scalar_one()
            finding = db.execute(select(TransactionFinding).where(TransactionFinding.audit_id == audit_id).limit(1)).scalar_one()
            for ds_path in db.execute(select(Dataset.file_path)).scalars().all():
                created_dirs.append(Path(ds_path).parent.parent)

            # 1. Materiality Calculator
            def_mat = get_materiality_config(audit_id, auditor=aud1, db=db)
            assert def_mat.overall_materiality == 100000.0
            saved_mat = upsert_materiality_config(
                audit_id,
                MaterialityUpdateRequest(
                    benchmark_type="REVENUE",
                    benchmark_amount=5000000.0,
                    overall_pct=2.0,
                    performance_pct=75.0,
                    trivial_pct=5.0,
                ),
                auditor=aud1,
                _unlocked=audit_obj,
                db=db,
            )
            assert saved_mat.overall_materiality == 100000.0
            assert saved_mat.performance_materiality == 75000.0
            assert saved_mat.clearly_trivial_threshold == 5000.0

            with pytest.raises(HTTPException) as exc_mat_aud2:
                get_materiality_config(audit_id, auditor=aud2, db=db)
            assert exc_mat_aud2.value.status_code == 403

            # 2. PBC Tracker (Auditor publish -> Client upload -> Auditor reject/verify)
            pbc = create_pbc_request(
                audit_id,
                PbcCreateRequest(
                    title="Q4 Vendor Invoices",
                    category="transactions",
                    description="Upload CSV ledger",
                    due_date="2026-01-31",
                ),
                auditor=aud1,
                _unlocked=audit_obj,
                db=db,
            )
            assert pbc.status == "PENDING"
            assert len(list_pbc_requests(audit_id, current_user=cli1, db=db)) == 1

            with pytest.raises(HTTPException) as exc_pbc_cli2:
                list_pbc_requests(audit_id, current_user=cli2, db=db)
            assert exc_pbc_cli2.value.status_code == 403

            csv_upload = UploadFile(
                filename="pbc_q4.csv",
                file=io.BytesIO(b"transaction_id,date,amount,vendor_name,invoice_no\nTX-PBC-1,2025-12-01,1500.00,Acme,INV-1\n"),
            )
            uploaded_pbc = asyncio.run(
                upload_pbc_evidence(
                    audit_id,
                    pbc.pbc_id,
                    file=csv_upload,
                    client_note="Reconciled to Q4 GL",
                    current_user=cli1,
                    _unlocked=audit_obj,
                    db=db,
                )
            )
            assert uploaded_pbc.status == "UPLOADED"
            assert uploaded_pbc.client_note == "Reconciled to Q4 GL"
            assert uploaded_pbc.linked_dataset_id is not None

            for ds_path in db.execute(select(Dataset.file_path)).scalars().all():
                created_dirs.append(Path(ds_path).parent.parent)

            rejected = review_pbc_request(
                audit_id,
                pbc.pbc_id,
                PbcReviewRequest(status="REJECTED", auditor_feedback="Include PO column"),
                auditor=aud1,
                _unlocked=audit_obj,
                db=db,
            )
            assert rejected.status == "REJECTED"
            verified = review_pbc_request(
                audit_id,
                pbc.pbc_id,
                PbcReviewRequest(status="VERIFIED", auditor_feedback="Accepted"),
                auditor=aud1,
                _unlocked=audit_obj,
                db=db,
            )
            assert verified.status == "VERIFIED"

            # 3. Partner Sign-Off Hierarchy & 423 Locking
            with pytest.raises(HTTPException) as exc_order:
                sign_off_audit(audit_id, SignOffRequest(stage="Reviewed"), auditor=aud1, _unlocked=audit_obj, db=db)
            assert exc_order.value.status_code == 400

            with pytest.raises(HTTPException) as exc_lock_early:
                sign_off_audit(
                    audit_id,
                    SignOffRequest(stage="Partner Approved & Locked"),
                    auditor=aud1,
                    _unlocked=audit_obj,
                    db=db,
                )
            assert exc_lock_early.value.status_code == 400

            s1 = sign_off_audit(audit_id, SignOffRequest(stage="Prepared"), auditor=aud1, _unlocked=audit_obj, db=db)
            assert s1.lock_status == "IN_REVIEW" and s1.prepared_by is not None and s1.prepared_at is not None

            s2 = sign_off_audit(audit_id, SignOffRequest(stage="Reviewed"), auditor=aud1, _unlocked=audit_obj, db=db)
            assert s2.lock_status == "IN_REVIEW" and s2.reviewed_by is not None and s2.reviewed_at is not None

            s3 = sign_off_audit(
                audit_id,
                SignOffRequest(stage="Partner Approved & Locked"),
                auditor=aud1,
                _unlocked=audit_obj,
                db=db,
            )
            assert s3.lock_status == "FINALIZED_LOCKED"
            assert s3.partner_approved_by is not None and s3.partner_approved_at is not None

            # require_audit_unlocked raises 423 Locked
            with pytest.raises(HTTPException) as exc_423:
                require_audit_unlocked(audit_id, db=db)
            assert exc_423.value.status_code == 423

            # Verify audit logs recorded sign-off and lock
            actions = {
                a.action for a in db.execute(select(AuditLog).where(AuditLog.audit_id == audit_id)).scalars().all()
            }
            assert "AUDIT_SIGN_OFF" in actions
            assert "AUDIT_LOCKED" in actions
            assert "PBC_REVIEWED" in actions
            assert "MATERIALITY_UPDATED" in actions

            # Non-auditor denied
            with pytest.raises(HTTPException) as exc_cli_auditor_only:
                require_auditor(cli1)
            assert exc_cli_auditor_only.value.status_code == 403
    finally:
        for d in set(created_dirs):
            shutil.rmtree(d, ignore_errors=True)


def test_vendor_network_je_rules_and_yoy_compare():
    import asyncio
    import io
    import shutil
    from pathlib import Path

    from fastapi import HTTPException, UploadFile
    import pytest
    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import Session, sessionmaker

    from app.api.routes import (
        analyze_audit,
        create_audit,
        upload_dataset,
        vendor_network_endpoint,
        yoy_compare_endpoint,
    )
    from app.models.db import Audit, Base, Dataset, TransactionFinding, User
    from app.models.schemas import AuditCreate, VendorNetworkRequest, YoyCompareRequest
    from app.services.auth import hash_password

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    created_dirs: list[Path] = []
    try:
        with LocalSession() as db:
            aud1 = User(
                user_id="fin-aud-1",
                email="aud1@fin.local",
                full_name="Fin Auditor",
                password_hash=hash_password("Pass@1234"),
                role="AUDITOR",
                organization_name="Firm A",
                is_active=True,
            )
            aud2 = User(
                user_id="fin-aud-2",
                email="aud2@fin.local",
                full_name="Other Auditor",
                password_hash=hash_password("Pass@1234"),
                role="AUDITOR",
                organization_name="Firm B",
                is_active=True,
            )
            db.add_all([aud1, aud2])
            db.commit()

            audit = create_audit(
                AuditCreate(name="FY25 Financial & Fraud Analytics", client_name="Apex Corp", financial_year="FY 2025"),
                current_user=aud1,
                db=db,
            )

            # 1. Vendor Network + Employee Cross-Check
            vendor_csv = (
                "vendor_id,vendor_name,bank_account,tax_id,phone,email,address\n"
                "V-001,Alpha Supply Co,ACCT-998877,GSTIN-27ABC1234Z,9876543210,ap@alpha.com,100 Main St Suite 4\n"
                "V-002,Beta Shell LLC,ACCT-998877,GSTIN-27ABC1234Z,9111222333,payroll@shell.com,200 Oak Ave\n"
                "V-003,Gamma Services,+1 (987) 654-3210,,987-654-3210,ops@gamma.com,100 Main St. Suite 4!\n"
                "V-004,Clean Vendor Inc,ACCT-111222,GSTIN-99CLEAN,8005551212,info@clean.com,999 Harbor Rd\n"
            ).encode("utf-8")
            emp_csv = (
                "employee_id,employee_name,bank_account,tax_id,phone,email,address\n"
                "E-101,John Insider,ACCT-998877,EMP-TAX-1,7778889999,payroll@shell.com,55 Pine St\n"
            ).encode("utf-8")

            v_ds = asyncio.run(
                upload_dataset(
                    audit.id,
                    file=UploadFile(filename="vendors.csv", file=io.BytesIO(vendor_csv)),
                    dataset_type="vendor_master",
                    replace_dataset_id=None,
                    current_user=aud1,
                    _unlocked=audit,
                    db=db,
                )
            )
            e_ds = asyncio.run(
                upload_dataset(
                    audit.id,
                    file=UploadFile(filename="employees.csv", file=io.BytesIO(emp_csv)),
                    dataset_type="employee_master",
                    replace_dataset_id=None,
                    current_user=aud1,
                    _unlocked=audit,
                    db=db,
                )
            )

            net = vendor_network_endpoint(
                audit.id,
                VendorNetworkRequest(vendor_dataset_id=v_ds.id, employee_dataset_id=e_ds.id),
                auditor=aud1,
                db=db,
            )
            assert net.vendor_count == 4
            assert net.employee_count == 1
            assert net.conflict_count >= 4
            assert net.flagged_vendor_count >= 3
            assert net.flagged_employee_count == 1
            node_types = {n.type for n in net.nodes}
            assert {"VENDOR", "EMPLOYEE", "BANK", "TAX_ID", "PHONE", "EMAIL", "ADDRESS"}.issubset(node_types)

            # 2. Journal Entry Testing (RARE_ACCOUNT_PAIR & PERIOD_END_CUTOFF)
            je_lines = ["transaction_id,date,amount,vendor_name,invoice_no,debit_account,credit_account,entry_type\n"]
            for i in range(1, 25):
                je_lines.append(
                    f"JE-{i:03d},2025-06-{(i % 20) + 1:02d} 10:00:00,{1200 + i * 10:.2f},Std Vendor,INV-{i},Operating Expense,Accounts Payable,SYSTEM\n"
                )
            je_lines.append("JE-RARE,2025-12-30 14:00:00,95000.00,Direct Cash Co,INV-R1,Cash,Revenue,MANUAL\n")
            je_lines.append("JE-CUTOFF,2025-12-31 17:30:00,45000.00,YearEnd Adj,INV-C1,Accrued Expense,Accounts Payable,MANUAL\n")
            je_csv = "".join(je_lines).encode("utf-8")

            je_ds = asyncio.run(
                upload_dataset(
                    audit.id,
                    file=UploadFile(filename="journal_fy25.csv", file=io.BytesIO(je_csv)),
                    dataset_type="transactions",
                    replace_dataset_id=None,
                    current_user=aud1,
                    _unlocked=audit,
                    db=db,
                )
            )
            ana = analyze_audit(audit.id, auditor=aud1, _unlocked=audit, db=db)
            rc = ana["summary"]["rule_counts"]
            assert rc.get("RARE_ACCOUNT_PAIR", 0) >= 1
            assert rc.get("PERIOD_END_CUTOFF", 0) >= 2
            assert any(rp["debit_account"] == "Cash" and rp["credit_account"] == "Revenue" for rp in ana["summary"]["rare_pairs"])
            assert len(ana["summary"]["cutoff_timeline"]) > 0

            # 3. YoY Multi-Period Comparison
            prior_csv = (
                "transaction_id,date,amount,vendor_name\n"
                "P-1,2024-03-10,10000.00,Stable Supply Co\n"
                "P-2,2024-05-12,10000.00,Spike Vendor Inc\n"
                "P-3,2024-07-15,20000.00,Drop Vendor Ltd\n"
                "P-4,2024-09-20,15000.00,Retired Recurring Co\n"
            ).encode("utf-8")
            curr_csv = (
                "transaction_id,date,amount,vendor_name\n"
                "C-1,2025-03-10,11000.00,Stable Supply Co\n"
                "C-2,2025-05-12,25000.00,Spike Vendor Inc\n"
                "C-3,2025-07-15,5000.00,Drop Vendor Ltd\n"
                "C-4,2025-11-01,18000.00,Brand New Vendor LLC\n"
            ).encode("utf-8")
            p_ds = asyncio.run(
                upload_dataset(
                    audit.id,
                    file=UploadFile(filename="fy24.csv", file=io.BytesIO(prior_csv)),
                    dataset_type="transactions",
                    replace_dataset_id=None,
                    current_user=aud1,
                    _unlocked=audit,
                    db=db,
                )
            )
            c_ds = asyncio.run(
                upload_dataset(
                    audit.id,
                    file=UploadFile(filename="fy25.csv", file=io.BytesIO(curr_csv)),
                    dataset_type="transactions",
                    replace_dataset_id=None,
                    current_user=aud1,
                    _unlocked=audit,
                    db=db,
                )
            )
            for ds_path in db.execute(select(Dataset.file_path)).scalars().all():
                created_dirs.append(Path(ds_path).parent.parent)

            yoy = yoy_compare_endpoint(
                audit.id,
                YoyCompareRequest(prior_dataset_id=p_ds.id, current_dataset_id=c_ds.id, group_by="vendor_name"),
                auditor=aud1,
                db=db,
            )
            assert yoy.summary.new_vendors_count == 1
            assert yoy.summary.missing_recurring_count == 1
            assert yoy.summary.spikes_count == 1
            assert yoy.summary.drops_count == 1
            cls_map = {r.entity_name: r.classification for r in yoy.rows}
            assert cls_map["Spike Vendor Inc"] == "SPIKE"
            assert cls_map["Drop Vendor Ltd"] == "DROP"
            assert cls_map["Brand New Vendor LLC"] == "NEW_VENDOR"
            assert cls_map["Retired Recurring Co"] == "MISSING_RECURRING"
            assert cls_map["Stable Supply Co"] == "STABLE"

            # 4. Non-owner Auditor RBAC checks (403)
            with pytest.raises(HTTPException) as exc_net:
                vendor_network_endpoint(audit.id, VendorNetworkRequest(vendor_dataset_id=v_ds.id), auditor=aud2, db=db)
            assert exc_net.value.status_code == 403
            with pytest.raises(HTTPException) as exc_yoy:
                yoy_compare_endpoint(audit.id, YoyCompareRequest(prior_dataset_id=p_ds.id, current_dataset_id=c_ds.id), auditor=aud2, db=db)
            assert exc_yoy.value.status_code == 403
    finally:
        for d in set(created_dirs):
            shutil.rmtree(d, ignore_errors=True)


def test_notifications_2fa_and_export_bundle():
    import asyncio
    import io
    import json
    import shutil
    from pathlib import Path
    import zipfile

    from fastapi import HTTPException, Response, UploadFile
    import pyotp
    import pytest
    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import Session, sessionmaker

    from app.api.auth_routes import disable_2fa, login_account, setup_2fa, verify_enable_2fa
    from app.api.routes import (
        add_client_inquiry_response,
        create_pbc_request,
        export_working_paper_bundle,
        generate_management_letter_endpoint,
        list_notifications,
        mark_all_notifications_read,
        mark_notification_read,
        review_pbc_request,
        seed_multiple_demo_audits,
        toggle_share_reports_with_client,
        upload_dataset,
    )
    from app.models.db import Audit, AuditAccess, Base, Dataset, User
    from app.models.schemas import (
        AuditShareReportsRequest,
        ClientInquiryCommentRequest,
        LoginRequest,
        PbcCreateRequest,
        PbcReviewRequest,
        SeedDemosRequest,
        TwoFaDisableRequest,
        TwoFaVerifyRequest,
    )
    from app.services.auth import hash_password

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    created_dirs: list[Path] = []
    try:
        with LocalSession() as db:
            aud = User(
                user_id="pol-aud-1",
                email="aud@pol.local",
                full_name="Polish Auditor",
                password_hash=hash_password("Pass@1234"),
                role="AUDITOR",
                organization_name="Firm Pol",
                is_active=True,
            )
            cli = User(
                user_id="pol-cli-1",
                email="cli@pol.local",
                full_name="Polish Client",
                password_hash=hash_password("Pass@1234"),
                role="CLIENT",
                organization_name="Corp Pol",
                created_by_auditor_id="pol-aud-1",
                is_active=True,
            )
            db.add_all([aud, cli])
            db.commit()

            # 1. 2FA TOTP Setup -> Verify -> Login requires_2fa -> Login with TOTP -> Disable
            setup = setup_2fa(current_user=aud, db=db)
            assert setup.qr_code_data_url.startswith("data:image/png;base64,")
            assert len(setup.secret) >= 16

            totp = pyotp.TOTP(setup.secret)
            with pytest.raises(HTTPException) as exc_bad_otp:
                verify_enable_2fa(TwoFaVerifyRequest(totp_code="000000"), current_user=aud, db=db)
            assert exc_bad_otp.value.status_code == 400

            enabled = verify_enable_2fa(TwoFaVerifyRequest(totp_code=totp.now()), current_user=aud, db=db)
            assert enabled.is_2fa_enabled is True

            step1 = login_account(
                LoginRequest(email="aud@pol.local", password="Pass@1234", portal_role="AUDITOR"),
                Response(),
                db=db,
            )
            assert step1.requires_2fa is True and step1.access_token is None

            step2 = login_account(
                LoginRequest(email="aud@pol.local", password="Pass@1234", portal_role="AUDITOR", totp_code=totp.now()),
                Response(),
                db=db,
            )
            assert step2.requires_2fa is False and step2.access_token is not None

            disabled = disable_2fa(TwoFaDisableRequest(password="Pass@1234"), current_user=aud, db=db)
            assert disabled.is_2fa_enabled is False

            # 2. Notifications Center (Client -> Auditor & Auditor -> Client)
            seeded = seed_multiple_demo_audits(SeedDemosRequest(count=1), auditor=aud, db=db)
            audit_id = seeded.created[0].audit_id
            db.add(AuditAccess(audit_id=audit_id, user_id=cli.user_id, access_level="CONTRIBUTOR"))
            db.commit()
            audit_obj = db.execute(select(Audit).where(Audit.id == audit_id)).scalar_one()

            # Client uploads a file -> Auditor notified
            asyncio.run(
                upload_dataset(
                    audit_id,
                    file=UploadFile(
                        filename="cli_upload.csv",
                        file=io.BytesIO(b"transaction_id,date,amount,vendor_name\nTX-C1,2025-10-01,100.00,Vnd\n"),
                    ),
                    dataset_type="transactions",
                    replace_dataset_id=None,
                    current_user=cli,
                    _unlocked=audit_obj,
                    db=db,
                )
            )
            aud_notifs = list_notifications(current_user=aud, db=db)
            assert aud_notifs.unread_count >= 1
            assert any(n.type == "CLIENT_UPLOAD" for n in aud_notifs.items)

            first_id = aud_notifs.items[0].notification_id
            marked = mark_notification_read(first_id, current_user=aud, db=db)
            assert marked.is_read is True

            # Auditor creates PBC, rejects PBC, and shares reports -> Client notified
            pbc = create_pbc_request(
                audit_id,
                PbcCreateRequest(title="Q4 Ledger", category="transactions", description="Need CSV", due_date="2026-01-15"),
                auditor=aud,
                _unlocked=audit_obj,
                db=db,
            )
            review_pbc_request(
                audit_id,
                pbc.pbc_id,
                PbcReviewRequest(status="REJECTED", auditor_feedback="Missing column"),
                auditor=aud,
                _unlocked=audit_obj,
                db=db,
            )
            toggle_share_reports_with_client(
                audit_id,
                AuditShareReportsRequest(shared_with_client=True),
                auditor=aud,
                _unlocked=audit_obj,
                db=db,
            )

            cli_notifs = list_notifications(current_user=cli, db=db)
            cli_types = {n.type for n in cli_notifs.items}
            assert {"PBC_CREATED", "PBC_REJECTED", "REPORT_SHARED"}.issubset(cli_types)
            assert cli_notifs.unread_count >= 3

            mark_all_notifications_read(current_user=cli, db=db)
            assert list_notifications(current_user=cli, db=db).unread_count == 0

            # 3. One-Click Working Paper Bundle (ZIP)
            asyncio.run(generate_management_letter_endpoint(audit_id, current_user=aud, _unlocked=audit_obj, db=db))
            for ds_path in db.execute(select(Dataset.file_path)).scalars().all():
                created_dirs.append(Path(ds_path).parent.parent)

            zip_resp = export_working_paper_bundle(audit_id, auditor=aud, db=db)
            assert zip_resp.media_type == "application/zip"
            with zipfile.ZipFile(io.BytesIO(zip_resp.body), "r") as zf:
                names = zf.namelist()
                assert "01_Working_Papers/Working_Paper_Summary.pdf" in names
                assert "01_Working_Papers/Working_Paper_Workbook.xlsx" in names
                assert "02_Management_Letter/Management_Letter.pdf" in names
                assert any(n.startswith("03_Source_Evidence/") for n in names)
                assert "04_Audit_Trail/SHA256_Manifest.json" in names
                assert "04_Audit_Trail/Audit_Log_Trail.csv" in names
                manifest = json.loads(zf.read("04_Audit_Trail/SHA256_Manifest.json"))
                assert manifest["audit_id"] == audit_id
                assert len(manifest["source_files"]) >= 4
    finally:
        for d in set(created_dirs):
            shutil.rmtree(d, ignore_errors=True)


def test_seed_database_creates_accounts_and_linked_demo_audits():
    import shutil
    from pathlib import Path

    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import Session, sessionmaker

    from app.models.db import AuditAccess, Base, Dataset, User
    from app.services.seed import seed_database

    eng = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(bind=eng)
    LocalSession = sessionmaker(bind=eng, class_=Session)

    created_dirs: list[Path] = []
    try:
        with LocalSession() as db:
            summary1 = seed_database(db, include_demo_audits=True)
            assert summary1["users_count"] == 2
            assert summary1["audits_count"] == 4
            assert summary1["created_demo_audits"] == 4
            assert summary1["findings_count"] > 0

            for ds_path in db.execute(select(Dataset.file_path)).scalars().all():
                created_dirs.append(Path(ds_path).parent.parent)

            client_u = db.execute(
                select(User).where(User.email == "client@meridianglobal.local")
            ).scalar_one()
            client_access = db.execute(
                select(AuditAccess).where(AuditAccess.user_id == client_u.user_id)
            ).scalars().all()
            assert len(client_access) == 1

            # Running seed_database a second time must be idempotent
            summary2 = seed_database(db, include_demo_audits=True)
            assert summary2["users_count"] == 2
            assert summary2["audits_count"] == 4
            assert summary2["created_demo_audits"] == 0
    finally:
        for d in set(created_dirs):
            shutil.rmtree(d, ignore_errors=True)


def test_sanitize_postgres_url_encodes_special_chars():
    from app.config import _sanitize_postgres_url

    raw = "postgresql://postgres:9_#-8ezunQi,+Y@@db.example.supabase.co:5432/postgres"
    sanitized = _sanitize_postgres_url(raw)
    assert sanitized == (
        "postgresql+psycopg2://postgres:9_%23-8ezunQi%2C%2BY%40@db.example.supabase.co:5432/postgres?sslmode=require"
    )
    # Already-encoded URL stays idempotent
    assert _sanitize_postgres_url(sanitized) == sanitized



