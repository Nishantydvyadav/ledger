from __future__ import annotations

import csv
import io
import random
from datetime import datetime, timedelta
from pathlib import Path


VENDORS = [
    ("VND-1001", "Apex Industrial Supply Co."),
    ("VND-1002", "Northstar Logistics LLC"),
    ("VND-1003", "Meridian Cloud Systems"),
    ("VND-1004", "Cobalt Precision Mfg"),
    ("VND-1005", "Stratos Consulting Group"),
    ("VND-1006", "Vanguard Packaging Corp"),
    ("VND-1007", "Silverline Freight Partners"),
    ("VND-1008", "Horizon Facilities Mgmt"),
    ("VND-1009", "Orion Microelectronics"),
    ("VND-1010", "Kestrel Security Services"),
]


def _benford_amount(rng: random.Random, min_amt: float = 120.0, max_amt: float = 28000.0) -> float:
    # Log-uniform generates natural Benford-compliant numbers
    import math

    log_min = math.log10(min_amt)
    log_max = math.log10(max_amt)
    val = 10 ** rng.uniform(log_min, log_max)
    return round(val, 2)


def generate_demo_csv_bytes(seed: int = 42, base_rows: int = 1200) -> dict[str, bytes]:
    """Generate realistic Transactions, Purchase Orders, and GRNs CSV bytes with planted audit exceptions."""
    rng = random.Random(seed)
    start_dt = datetime(2025, 1, 6, 8, 30)  # Monday

    po_rows: list[list[object]] = []
    grn_rows: list[list[object]] = []
    tx_rows: list[list[object]] = []

    po_header = ["po_id", "po_date", "vendor_id", "vendor_name", "unit_price", "ordered_qty", "po_amount"]
    grn_header = ["grn_id", "received_date", "po_reference", "vendor_id", "vendor_name", "received_qty"]
    tx_header = [
        "transaction_id",
        "posting_timestamp",
        "vendor_id",
        "vendor_name",
        "invoice_no",
        "po_reference",
        "grn_reference",
        "quantity",
        "unit_price",
        "amount",
        "cost_center",
    ]

    for i in range(1, base_rows + 1):
        day_offset = rng.randint(0, 320)
        dt = start_dt + timedelta(days=day_offset)
        # Keep normal entries on weekdays 08:00-18:00
        while dt.weekday() >= 5:
            dt += timedelta(days=1)
        dt = dt.replace(hour=rng.randint(8, 17), minute=rng.randint(0, 59), second=rng.randint(0, 59))

        vend_id, vend_name = rng.choice(VENDORS)
        qty = rng.randint(5, 150)
        # Produce Benford-compliant totals by deriving unit_price from log-uniform target
        target_amt = _benford_amount(rng, 150.0, 26000.0)
        unit_price = round(target_amt / qty, 2)
        amt = round(unit_price * qty, 2)

        po_id = f"PO-2025-{i:05d}"
        grn_id = f"GRN-2025-{i:05d}"
        inv_no = f"INV-{20250000 + i}"
        tx_id = f"TXN-{i:06d}"

        po_rows.append([po_id, (dt - timedelta(days=5)).strftime("%Y-%m-%d"), vend_id, vend_name, unit_price, qty, amt])
        grn_rows.append([grn_id, (dt - timedelta(days=2)).strftime("%Y-%m-%d"), po_id, vend_id, vend_name, qty])
        tx_rows.append([
            tx_id,
            dt.strftime("%Y-%m-%d %H:%M:%S"),
            vend_id,
            vend_name,
            inv_no,
            po_id,
            grn_id,
            qty,
            unit_price,
            amt,
            f"CC-{rng.randint(100, 490)}",
        ])

    # Planted Exception 1: Duplicate invoices with whitespace/punctuation/leading-zero variations (+40)
    dup_indices = [idx for idx in (15, 88, 240, 512) if idx < len(tx_rows)]
    if not dup_indices and tx_rows:
        dup_indices = [0]
    for k, src_idx in enumerate(dup_indices, start=1):
        base = list(tx_rows[src_idx])
        new_id = f"TXN-{base_rows + k:06d}"
        dt_dup = datetime.strptime(str(base[1]), "%Y-%m-%d %H:%M:%S") + timedelta(days=3, hours=1)
        raw_inv = str(base[4]).replace("INV-", "000INV ")
        tx_rows.append([
            new_id,
            dt_dup.strftime("%Y-%m-%d %H:%M:%S"),
            base[2],
            base[3],
            raw_inv,
            base[5],
            base[6],
            base[7],
            base[8],
            base[9],
            base[10],
        ])

    # Planted Exception 2: Split transactions under $50,000 threshold within 48 hours (+30)
    # Also posted on weekend/off-hours for realistic multi-rule High Risk scoring!
    split_clusters = [
        ("VND-1005", "Stratos Consulting Group", datetime(2025, 6, 14, 22, 15, 0), 48900.00, 47500.00),  # Saturday + off-hours + split!
        ("VND-1003", "Meridian Cloud Systems", datetime(2025, 9, 18, 14, 20, 0), 46250.00, 48800.00),
        ("VND-1009", "Orion Microelectronics", datetime(2025, 11, 2, 23, 40, 0), 49500.00, 49200.00),   # Sunday + off-hours + split!
    ]
    next_idx = base_rows + len(dup_indices) + 1
    for c_i, (v_id, v_name, c_dt, amt1, amt2) in enumerate(split_clusters, start=1):
        for part, p_amt in enumerate([amt1, amt2], start=1):
            po_id = f"PO-SPL-{c_i}-{part}"
            grn_id = f"GRN-SPL-{c_i}-{part}"
            p_dt = c_dt + timedelta(hours=(part - 1) * 14)
            po_rows.append([po_id, (p_dt - timedelta(days=3)).strftime("%Y-%m-%d"), v_id, v_name, p_amt, 1, p_amt])
            grn_rows.append([grn_id, (p_dt - timedelta(days=1)).strftime("%Y-%m-%d"), po_id, v_id, v_name, 1])
            tx_rows.append([
                f"TXN-{next_idx:06d}",
                p_dt.strftime("%Y-%m-%d %H:%M:%S"),
                v_id,
                v_name,
                f"INV-SPL-{c_i}{part}",
                po_id,
                grn_id,
                1,
                p_amt,
                p_amt,
                "CC-900",
            ])
            next_idx += 1

    # Planted Exception 3: Three-Way Match Discrepancies (Quantity over-billing, Price variance, Vendor mismatch, Missing PO)
    # 3a: Ordered 100, Received 100, Invoiced 120 (Rule C Quantity Mismatch) + Weekend
    po_rows.append(["PO-2025-9001", "2025-07-01", "VND-1004", "Cobalt Precision Mfg", 420.00, 100, 42000.00])
    grn_rows.append(["GRN-2025-9001", "2025-07-04", "PO-2025-9001", "VND-1004", "Cobalt Precision Mfg", 100])
    tx_rows.append([
        f"TXN-{next_idx:06d}", "2025-07-05 22:45:00", "VND-1004", "Cobalt Precision Mfg",
        "INV-9001", "PO-2025-9001", "GRN-2025-9001", 120, 420.00, 50400.00, "CC-310",
    ])
    next_idx += 1

    # 3b: Price Variance (+18% over PO unit price) + High-Value Outlier
    po_rows.append(["PO-2025-9002", "2025-08-10", "VND-1001", "Apex Industrial Supply Co.", 1000.00, 80, 80000.00])
    grn_rows.append(["GRN-2025-9002", "2025-08-12", "PO-2025-9002", "VND-1001", "Apex Industrial Supply Co.", 80])
    tx_rows.append([
        f"TXN-{next_idx:06d}", "2025-08-15 16:10:00", "VND-1001", "Apex Industrial Supply Co.",
        "INV-9002", "PO-2025-9002", "GRN-2025-9002", 80, 1180.00, 94400.00, "CC-210",
    ])
    next_idx += 1

    # 3c: Vendor Mismatch (PO issued to VND-1002, Invoice from VND-1007) + Missing GRN
    po_rows.append(["PO-2025-9003", "2025-10-01", "VND-1002", "Northstar Logistics LLC", 650.00, 60, 39000.00])
    tx_rows.append([
        f"TXN-{next_idx:06d}", "2025-10-04 03:15:00", "VND-1007", "Silverline Freight Partners",
        "INV-9003", "PO-2025-9003", "", 60, 650.00, 39000.00, "CC-410",
    ])
    next_idx += 1

    # 3d: High-value round-number outlier without PO reference (Rule B Missing PO + High Value + Weekend)
    tx_rows.append([
        f"TXN-{next_idx:06d}", "2025-11-16 11:05:00", "VND-1005", "Stratos Consulting Group",
        "INV-9004", "", "", 1, 125000.00, 125000.00, "CC-999",
    ])
    next_idx += 1

    # Planted Exception 4: Benford spike on leading digit '9' (e.g. $9,100–$9,999 manual threshold dodging)
    for b in range(75):
        b_amt = round(rng.uniform(9100.0, 9950.0), 2)
        b_dt = datetime(2025, rng.randint(1, 11), rng.randint(1, 25), rng.randint(9, 17), rng.randint(0, 59))
        while b_dt.weekday() >= 5:
            b_dt += timedelta(days=1)
        v_id, v_name = rng.choice(VENDORS)
        po_id = f"PO-2025-{9500 + b}"
        grn_id = f"GRN-2025-{9500 + b}"
        po_rows.append([po_id, (b_dt - timedelta(days=4)).strftime("%Y-%m-%d"), v_id, v_name, b_amt, 1, b_amt])
        grn_rows.append([grn_id, (b_dt - timedelta(days=1)).strftime("%Y-%m-%d"), po_id, v_id, v_name, 1])
        tx_rows.append([
            f"TXN-{next_idx:06d}",
            b_dt.strftime("%Y-%m-%d %H:%M:%S"),
            v_id,
            v_name,
            f"INV-{95000 + b}",
            po_id,
            grn_id,
            1,
            b_amt,
            b_amt,
            "CC-150",
        ])
        next_idx += 1

    # Planted Exception 5: Fuzzy near-duplicate vendor & invoice typo
    if len(tx_rows) > 12:
        src = tx_rows[10]
        fuzzy_vendor = str(src[3]).replace("Logistics", "Logstics").replace("Industrial", "Industral").replace("Systems", "Systms").replace("Consulting", "Consultng").replace("Packaging", "Packagng").replace("Facilities", "Facilties").replace("Security", "Securty").replace("Precision", "Precison").replace("Freight", "Frieght").replace("Microelectronics", "Microelectrnics")
        tx_rows.append([
            f"TXN-{next_idx:06d}",
            "2025-05-14 15:20:00",
            src[2],
            fuzzy_vendor,
            f"{src[4]}A",
            src[5],
            src[6],
            src[7],
            src[8],
            src[9],
            src[10],
        ])
        next_idx += 1

    # Planted Exception 6: High Relative Size Factor (RSF > 5.0x) vendor spike
    po_rows.append(["PO-2025-9901", "2025-04-02", "VND-1011", "Zephyr Heavy Equipment", 4200.00, 1, 4200.00])
    grn_rows.append(["GRN-2025-9901", "2025-04-05", "PO-2025-9901", "VND-1011", "Zephyr Heavy Equipment", 1])
    tx_rows.append([
        f"TXN-{next_idx:06d}", "2025-04-06 11:00:00", "VND-1011", "Zephyr Heavy Equipment",
        "INV-99001", "PO-2025-9901", "GRN-2025-9901", 1, 4200.00, 4200.00, "CC-510",
    ])
    next_idx += 1
    po_rows.append(["PO-2025-9902", "2025-09-10", "VND-1011", "Zephyr Heavy Equipment", 64000.00, 1, 64000.00])
    grn_rows.append(["GRN-2025-9902", "2025-09-12", "PO-2025-9902", "VND-1011", "Zephyr Heavy Equipment", 1])
    tx_rows.append([
        f"TXN-{next_idx:06d}", "2025-09-15 14:30:00", "VND-1011", "Zephyr Heavy Equipment",
        "INV-99002", "PO-2025-9902", "GRN-2025-9902", 1, 64000.00, 64000.00, "CC-510",
    ])
    next_idx += 1

    def to_csv_bytes(header: list[str], rows: list[list[object]]) -> bytes:
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(header)
        writer.writerows(rows)
        return buf.getvalue().encode("utf-8")

    return {
        "transactions.csv": to_csv_bytes(tx_header, tx_rows),
        "purchase_orders.csv": to_csv_bytes(po_header, po_rows),
        "grns.csv": to_csv_bytes(grn_header, grn_rows),
    }


def write_sample_data_files(target_dir: Path) -> None:
    target_dir.mkdir(parents=True, exist_ok=True)
    files = generate_demo_csv_bytes()
    for name, content in files.items():
        (target_dir / name).write_bytes(content)


DEMO_AUDIT_PRESETS: list[dict[str, object]] = [
    {
        "key": "aetherion",
        "name": "Procurement & AP Substantive Audit",
        "client_name": "Aetherion Manufacturing Corp.",
        "financial_year": "FY 2025",
        "seed": 101,
        "base_rows": 260,
    },
    {
        "key": "meridian",
        "name": "Expense & Vendor Payment Audit",
        "client_name": "Meridian Retail Logistics",
        "financial_year": "FY 2025",
        "seed": 202,
        "base_rows": 250,
    },
    {
        "key": "apex",
        "name": "Inventory & Billing Substantive Audit",
        "client_name": "Apex Pharma Solutions",
        "financial_year": "FY 2025",
        "seed": 303,
        "base_rows": 240,
    },
    {
        "key": "nova",
        "name": "SaaS Vendor & Subscriptions Audit",
        "client_name": "Nova Cloud Technologies",
        "financial_year": "FY 2026",
        "seed": 404,
        "base_rows": 240,
    },
]


def generate_preset_demo_csv_bytes(preset_key: str) -> dict[str, bytes]:
    """Generate tailored 240-320 row CSV datasets with scenario-specific audit exceptions."""
    preset = next((p for p in DEMO_AUDIT_PRESETS if p["key"] == preset_key), DEMO_AUDIT_PRESETS[0])
    rng = random.Random(int(preset["seed"]))
    base_rows = int(preset["base_rows"])
    year = 2026 if preset["financial_year"] == "FY 2026" else 2025
    start_dt = datetime(year, 1, 5, 9, 0)
    while start_dt.weekday() >= 5:
        start_dt += timedelta(days=1)

    po_header = ["po_id", "po_date", "vendor_id", "vendor_name", "unit_price", "ordered_qty", "po_amount"]
    grn_header = ["grn_id", "received_date", "po_reference", "vendor_id", "vendor_name", "received_qty"]
    tx_header = [
        "transaction_id",
        "posting_timestamp",
        "vendor_id",
        "vendor_name",
        "invoice_no",
        "po_reference",
        "grn_reference",
        "quantity",
        "unit_price",
        "amount",
        "cost_center",
    ]

    po_rows: list[list[object]] = []
    grn_rows: list[list[object]] = []
    tx_rows: list[list[object]] = []

    inv_seq = 1
    for i in range(1, base_rows + 1):
        # For Apex Pharma (GAP_DETECTION), introduce clean sequence gaps in invoice numbers
        if preset_key == "apex" and i in {50, 140}:
            inv_seq += 6
        dt = start_dt + timedelta(days=rng.randint(0, 310))
        while dt.weekday() >= 5:
            dt += timedelta(days=1)
        dt = dt.replace(hour=rng.randint(8, 17), minute=rng.randint(0, 59), second=rng.randint(0, 59))

        vend_id, vend_name = rng.choice(VENDORS)
        qty = rng.randint(4, 120)
        target_amt = _benford_amount(rng, 140.0, 22000.0)
        unit_price = round(target_amt / qty, 2)
        amt = round(unit_price * qty, 2)

        po_id = f"PO-{year}-{i:05d}"
        grn_id = f"GRN-{year}-{i:05d}"
        inv_no = f"INV-{year}{inv_seq:04d}"
        tx_id = f"TXN-{i:06d}"
        inv_seq += 1

        po_rows.append([po_id, (dt - timedelta(days=5)).strftime("%Y-%m-%d"), vend_id, vend_name, unit_price, qty, amt])
        grn_rows.append([grn_id, (dt - timedelta(days=2)).strftime("%Y-%m-%d"), po_id, vend_id, vend_name, qty])
        tx_rows.append([
            tx_id,
            dt.strftime("%Y-%m-%d %H:%M:%S"),
            vend_id,
            vend_name,
            inv_no,
            po_id,
            grn_id,
            qty,
            unit_price,
            amt,
            f"CC-{rng.randint(100, 490)}",
        ])

    next_idx = base_rows + 1

    if preset_key == "aetherion":
        # Duplicate invoices + PO/GRN quantity mismatches + weekend postings
        for idx in (12, 45, 110):
            base = list(tx_rows[idx])
            dt_dup = datetime.strptime(str(base[1]), "%Y-%m-%d %H:%M:%S") + timedelta(days=2)
            tx_rows.append([
                f"TXN-{next_idx:06d}", dt_dup.strftime("%Y-%m-%d %H:%M:%S"),
                base[2], base[3], str(base[4]).replace("INV-", "000INV "),
                base[5], base[6], base[7], base[8], base[9], base[10],
            ])
            next_idx += 1
        for k, (qty_ord, qty_rec, qty_inv, u_price, w_dt) in enumerate([
            (100, 100, 120, 410.0, datetime(year, 6, 14, 15, 30)),  # Saturday + Qty mismatch
            (80, 80, 105, 520.0, datetime(year, 8, 17, 11, 20)),    # Sunday + Qty mismatch
        ], start=1):
            po_id = f"PO-AET-{k}"
            grn_id = f"GRN-AET-{k}"
            po_rows.append([po_id, "2025-06-01", "VND-1004", "Cobalt Precision Mfg", u_price, qty_ord, round(u_price * qty_ord, 2)])
            grn_rows.append([grn_id, "2025-06-05", po_id, "VND-1004", "Cobalt Precision Mfg", qty_rec])
            tx_rows.append([
                f"TXN-{next_idx:06d}", w_dt.strftime("%Y-%m-%d %H:%M:%S"),
                "VND-1004", "Cobalt Precision Mfg", f"INV-AET-{k}", po_id, grn_id,
                qty_inv, u_price, round(u_price * qty_inv, 2), "CC-310",
            ])
            next_idx += 1

    elif preset_key == "meridian":
        # Split transactions just below $50k + fuzzy vendor duplicates + off-hours postings
        for c_i, (v_id, v_name, dt0, a1, a2) in enumerate([
            ("VND-1005", "Stratos Consulting Group", datetime(year, 5, 13, 22, 40), 48900.0, 47500.0),
            ("VND-1002", "Northstar Logistics LLC", datetime(year, 9, 10, 2, 15), 49200.0, 48600.0),
        ], start=1):
            for part, amt in enumerate((a1, a2), start=1):
                po_id = f"PO-MRD-{c_i}-{part}"
                grn_id = f"GRN-MRD-{c_i}-{part}"
                p_dt = dt0 + timedelta(hours=(part - 1) * 16)
                po_rows.append([po_id, (p_dt - timedelta(days=3)).strftime("%Y-%m-%d"), v_id, v_name, amt, 1, amt])
                grn_rows.append([grn_id, (p_dt - timedelta(days=1)).strftime("%Y-%m-%d"), po_id, v_id, v_name, 1])
                tx_rows.append([
                    f"TXN-{next_idx:06d}", p_dt.strftime("%Y-%m-%d %H:%M:%S"),
                    v_id, v_name, f"INV-MRD-{c_i}{part}", po_id, grn_id, 1, amt, amt, "CC-700",
                ])
                next_idx += 1
        src = list(tx_rows[18])
        tx_rows.append([
            f"TXN-{next_idx:06d}", "2025-07-16 23:10:00",
            src[2], str(src[3]).replace("Supply", "Suply").replace("Logistics", "Logstics").replace("Systems", "Systms"),
            f"{src[4]}A", src[5], src[6], src[7], src[8], src[9], src[10],
        ])
        next_idx += 1

    elif preset_key == "apex":
        # Sequence gaps already planted above; add high-value outliers (>P99) & exact round amounts
        for k, round_amt in enumerate((185000.0, 240000.0, 25000.0, 40000.0), start=1):
            po_id = f"PO-APX-{k}"
            grn_id = f"GRN-APX-{k}"
            p_dt = datetime(year, 4 + k, 12, 14, 15)
            while p_dt.weekday() >= 5:
                p_dt += timedelta(days=1)
            po_rows.append([po_id, (p_dt - timedelta(days=4)).strftime("%Y-%m-%d"), "VND-1001", "Apex Industrial Supply Co.", round_amt, 1, round_amt])
            grn_rows.append([grn_id, (p_dt - timedelta(days=1)).strftime("%Y-%m-%d"), po_id, "VND-1001", "Apex Industrial Supply Co.", 1])
            tx_rows.append([
                f"TXN-{next_idx:06d}", p_dt.strftime("%Y-%m-%d %H:%M:%S"),
                "VND-1001", "Apex Industrial Supply Co.", f"INV-{year}{9000 + k}", po_id, grn_id,
                1, round_amt, round_amt, "CC-610",
            ])
            next_idx += 1

    elif preset_key == "nova":
        # Price tolerance variances (>1%), Benford '9' spike, and negative/zero entries
        for k, (po_price, inv_price, qty) in enumerate([(500.0, 595.0, 40), (1200.0, 1410.0, 25)], start=1):
            po_id = f"PO-NOV-PV-{k}"
            grn_id = f"GRN-NOV-PV-{k}"
            po_rows.append([po_id, "2026-03-01", "VND-1003", "Meridian Cloud Systems", po_price, qty, round(po_price * qty, 2)])
            grn_rows.append([grn_id, "2026-03-03", po_id, "VND-1003", "Meridian Cloud Systems", qty])
            tx_rows.append([
                f"TXN-{next_idx:06d}", "2026-03-05 11:15:00", "VND-1003", "Meridian Cloud Systems",
                f"INV-NOV-PV{k}", po_id, grn_id, qty, inv_price, round(inv_price * qty, 2), "CC-810",
            ])
            next_idx += 1

        # Benford leading digit '9' anomaly cluster
        for b in range(45):
            b_amt = round(rng.uniform(9100.0, 9950.0), 2)
            b_dt = datetime(year, rng.randint(1, 10), rng.randint(1, 24), 10, 15)
            while b_dt.weekday() >= 5:
                b_dt += timedelta(days=1)
            po_id = f"PO-NOV-B{b}"
            grn_id = f"GRN-NOV-B{b}"
            po_rows.append([po_id, (b_dt - timedelta(days=3)).strftime("%Y-%m-%d"), "VND-1003", "Meridian Cloud Systems", b_amt, 1, b_amt])
            grn_rows.append([grn_id, (b_dt - timedelta(days=1)).strftime("%Y-%m-%d"), po_id, "VND-1003", "Meridian Cloud Systems", 1])
            tx_rows.append([
                f"TXN-{next_idx:06d}", b_dt.strftime("%Y-%m-%d %H:%M:%S"), "VND-1003", "Meridian Cloud Systems",
                f"INV-NOV-B{b}", po_id, grn_id, 1, b_amt, b_amt, "CC-820",
            ])
            next_idx += 1

        # Negative credit memos & zero-value entries
        for z_i, special_amt in enumerate((-1250.0, -420.0, 0.0), start=1):
            tx_rows.append([
                f"TXN-{next_idx:06d}", f"2026-06-1{z_i} 14:00:00", "VND-1005", "Stratos Consulting Group",
                f"INV-NOV-CM{z_i}", "", "", 1, special_amt, special_amt, "CC-890",
            ])
            next_idx += 1

    def to_csv_bytes(header: list[str], rows: list[list[object]]) -> bytes:
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(header)
        writer.writerows(rows)
        return buf.getvalue().encode("utf-8")

    return {
        "transactions.csv": to_csv_bytes(tx_header, tx_rows),
        "purchase_orders.csv": to_csv_bytes(po_header, po_rows),
        "grns.csv": to_csv_bytes(grn_header, grn_rows),
    }
