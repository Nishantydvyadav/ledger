from __future__ import annotations

from typing import Any

import duckdb

from app.caats.base import RuleFinding


class ThreeWayReconciler:
    """Deterministic DuckDB three-way matching engine: Purchase Orders vs. Invoices vs. GRNs."""

    rule_id = "PO_GRN_MISMATCH"
    rule_name = "Three-Way Match Discrepancy"
    score_weight = 30

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        tx_table: str,
        po_table: str | None,
        grn_table: str | None,
        price_variance_tolerance: float = 0.01,
    ) -> tuple[list[RuleFinding], dict[int, dict[str, Any]]]:
        """
        Execute Rules A, B, C, D across transactions, purchase orders, and GRNs.
        Returns:
          - list of RuleFinding (at most one +30 PO_GRN_MISMATCH per transaction row_index)
          - per-row structured three_way_match payload for UI cards & Excel export
        """
        if not po_table and not grn_table:
            return [], {}

        po_agg_sql = "NULL AS po_id, NULL AS po_vendor, NULL AS po_norm_vendor, NULL AS po_unit_price, NULL AS po_qty, NULL AS po_amount"
        po_join_sql = ""
        if po_table:
            conn.execute(
                f"""
                CREATE OR REPLACE TEMP TABLE po_lookup AS
                SELECT
                    norm_po_ref,
                    FIRST(po_reference) AS po_id,
                    FIRST(vendor_name) AS po_vendor,
                    FIRST(norm_vendor) AS po_norm_vendor,
                    AVG(unit_price) AS po_unit_price,
                    SUM(COALESCE(quantity, 0)) AS po_qty,
                    SUM(COALESCE(amount, 0)) AS po_amount
                FROM {po_table}
                WHERE norm_po_ref != ''
                GROUP BY norm_po_ref
                """
            )
            po_agg_sql = (
                "p.po_id, p.po_vendor, p.po_norm_vendor, p.po_unit_price, p.po_qty, p.po_amount"
            )
            po_join_sql = "LEFT JOIN po_lookup p ON t.norm_po_ref = p.norm_po_ref"

        grn_join_sql = ""
        grn_cols_sql = "NULL AS grn_id, NULL AS grn_qty, NULL AS grn_vendor"
        if grn_table:
            conn.execute(
                f"""
                CREATE OR REPLACE TEMP TABLE grn_by_ref AS
                SELECT
                    norm_grn_ref,
                    FIRST(grn_reference) AS grn_id,
                    FIRST(vendor_name) AS grn_vendor,
                    SUM(COALESCE(quantity, 0)) AS grn_qty
                FROM {grn_table}
                WHERE norm_grn_ref != ''
                GROUP BY norm_grn_ref
                """
            )
            conn.execute(
                f"""
                CREATE OR REPLACE TEMP TABLE grn_by_po AS
                SELECT
                    norm_po_ref,
                    STRING_AGG(DISTINCT grn_reference, ', ') AS grn_id,
                    FIRST(vendor_name) AS grn_vendor,
                    SUM(COALESCE(quantity, 0)) AS grn_qty
                FROM {grn_table}
                WHERE norm_po_ref != ''
                GROUP BY norm_po_ref
                """
            )
            grn_cols_sql = (
                "COALESCE(gr.grn_id, gp.grn_id) AS grn_id, "
                "COALESCE(gr.grn_qty, gp.grn_qty) AS grn_qty, "
                "COALESCE(gr.grn_vendor, gp.grn_vendor) AS grn_vendor"
            )
            grn_join_sql = (
                "LEFT JOIN grn_by_ref gr ON t.norm_grn_ref = gr.norm_grn_ref "
                "LEFT JOIN grn_by_po gp ON t.norm_po_ref = gp.norm_po_ref"
            )

        query = f"""
        SELECT
            t.row_index,
            t.transaction_id,
            t.invoice_no,
            t.po_reference,
            t.grn_reference,
            t.vendor_name,
            t.norm_vendor,
            t.quantity AS inv_qty,
            t.unit_price AS inv_unit_price,
            t.amount AS inv_amount,
            {po_agg_sql},
            {grn_cols_sql}
        FROM {tx_table} t
        {po_join_sql}
        {grn_join_sql}
        ORDER BY t.row_index
        """

        findings: list[RuleFinding] = []
        match_cards: dict[int, dict[str, Any]] = {}

        for row in conn.execute(query).fetchall():
            (
                row_index,
                tx_id,
                invoice_no,
                po_ref,
                grn_ref,
                inv_vendor,
                inv_norm_vendor,
                inv_qty,
                inv_unit_price,
                inv_amount,
                po_id,
                po_vendor,
                po_norm_vendor,
                po_unit_price,
                po_qty,
                po_amount,
                grn_id,
                grn_qty,
                grn_vendor,
            ) = row

            discrepancies: list[dict[str, Any]] = []

            # Rule B: Reference Matching
            if po_table:
                if not po_ref:
                    discrepancies.append(
                        {
                            "rule": "Rule B - Missing PO Reference",
                            "code": "MISSING_PO_REF",
                            "message": "Invoice/transaction has no Purchase Order reference.",
                        }
                    )
                elif not po_id:
                    discrepancies.append(
                        {
                            "rule": "Rule B - Unmatched PO Reference",
                            "code": "PO_NOT_FOUND",
                            "message": f"PO reference '{po_ref}' was not found in the Purchase Order register.",
                        }
                    )

            # Rule A: Vendor Consistency
            if po_id and po_norm_vendor and inv_norm_vendor and po_norm_vendor != inv_norm_vendor:
                discrepancies.append(
                    {
                        "rule": "Rule A - Vendor Mismatch",
                        "code": "VENDOR_MISMATCH",
                        "message": f"PO vendor '{po_vendor}' does not match Invoice vendor '{inv_vendor}'.",
                    }
                )

            # Rule C: Quantity Received vs. Billed
            if grn_table and inv_qty is not None:
                if grn_id is None:
                    if po_id or grn_ref:
                        discrepancies.append(
                            {
                                "rule": "Rule C - Missing Goods Receipt",
                                "code": "GRN_MISSING",
                                "message": (
                                    f"Invoiced quantity {inv_qty:g} has no corresponding Goods Received Note "
                                    f"(PO: {po_ref or 'N/A'}, GRN: {grn_ref or 'N/A'})."
                                ),
                            }
                        )
                elif float(inv_qty) > float(grn_qty or 0.0) + 1e-6:
                    discrepancies.append(
                        {
                            "rule": "Rule C - Quantity Received vs. Billed",
                            "code": "QUANTITY_MISMATCH",
                            "message": (
                                f"Ordered: {po_qty if po_qty is not None else 'N/A'}, "
                                f"Received (GRN): {float(grn_qty or 0.0):g}, "
                                f"Invoiced: {float(inv_qty):g} (+{float(inv_qty) - float(grn_qty or 0.0):g} over-billed)."
                            ),
                        }
                    )

            # Rule D: Price Variance
            if po_id and po_unit_price is not None and inv_unit_price is not None and float(po_unit_price) > 0:
                variance = abs(float(inv_unit_price) - float(po_unit_price)) / float(po_unit_price)
                if variance > price_variance_tolerance:
                    pct = variance * 100.0
                    tol_pct = price_variance_tolerance * 100.0
                    discrepancies.append(
                        {
                            "rule": "Rule D - Price Variance",
                            "code": "PRICE_VARIANCE",
                            "message": (
                                f"Invoice unit price ${float(inv_unit_price):,.2f} deviates by {pct:.2f}% "
                                f"from PO unit price ${float(po_unit_price):,.2f} (tolerance: {tol_pct:.2f}%)."
                            ),
                        }
                    )

            if discrepancies:
                match_status = "Discrepancy"
            elif po_id and (not grn_table or grn_id):
                match_status = "Matched"
            else:
                match_status = "Unmatched"

            card_payload = {
                "status": match_status,
                "invoice": {
                    "invoice_no": invoice_no or tx_id,
                    "vendor": inv_vendor,
                    "po_reference": po_ref,
                    "grn_reference": grn_ref,
                    "quantity": inv_qty,
                    "unit_price": inv_unit_price,
                    "amount": inv_amount,
                },
                "purchase_order": (
                    {
                        "po_id": po_id,
                        "vendor": po_vendor,
                        "quantity": po_qty,
                        "unit_price": po_unit_price,
                        "amount": po_amount,
                    }
                    if po_id
                    else None
                ),
                "grn": (
                    {
                        "grn_id": grn_id,
                        "vendor": grn_vendor,
                        "quantity_received": grn_qty,
                    }
                    if grn_id
                    else None
                ),
                "discrepancies": discrepancies,
            }
            match_cards[int(row_index)] = card_payload

            if discrepancies:
                summary_msgs = " | ".join(d["message"] for d in discrepancies)
                findings.append(
                    RuleFinding(
                        row_index=int(row_index),
                        rule_id=self.rule_id,
                        rule_name=self.rule_name,
                        points=self.score_weight,
                        evidence=summary_msgs,
                        details={
                            "discrepancy_codes": [d["code"] for d in discrepancies],
                            "discrepancies": discrepancies,
                            "po_id": po_id,
                            "grn_id": grn_id,
                        },
                    )
                )

        return findings, match_cards
