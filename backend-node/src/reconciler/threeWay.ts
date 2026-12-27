import type { RuleFinding } from "../caats/base.js";
import type { DuckDbSession } from "../db/duckdb.js";

export interface ThreeWayDiscrepancy {
  rule: string;
  code: string;
  message: string;
}

export interface ThreeWayMatchResult {
  findings: RuleFinding[];
  cards: Record<number, Record<string, any>>;
}

function optNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export class ThreeWayReconciler {
  rule_id = "PO_GRN_MISMATCH";
  rule_name = "Three-Way Match Discrepancy";
  score_weight = 30;

  async execute(
    conn: DuckDbSession,
    txTable: string,
    poTable: string | null,
    grnTable: string | null,
    priceVarianceTolerance = 0.01
  ): Promise<ThreeWayMatchResult> {
    if (!poTable && !grnTable) {
      return { findings: [], cards: {} };
    }

    if (poTable) {
      await conn.run(`
        CREATE OR REPLACE TEMP TABLE po_lookup AS
        SELECT
          norm_po_ref,
          FIRST(po_reference) AS po_id,
          FIRST(vendor_name) AS po_vendor,
          FIRST(norm_vendor) AS po_norm_vendor,
          AVG(unit_price) AS po_unit_price,
          SUM(COALESCE(quantity, 0)) AS po_qty,
          SUM(COALESCE(amount, 0)) AS po_amount
        FROM ${poTable}
        WHERE norm_po_ref != ''
        GROUP BY norm_po_ref
      `);
    }

    if (grnTable) {
      await conn.run(`
        CREATE OR REPLACE TEMP TABLE grn_by_ref AS
        SELECT
          norm_grn_ref,
          FIRST(grn_reference) AS grn_id,
          FIRST(vendor_name) AS grn_vendor,
          SUM(COALESCE(quantity, 0)) AS grn_qty
        FROM ${grnTable}
        WHERE norm_grn_ref != ''
        GROUP BY norm_grn_ref
      `);
      await conn.run(`
        CREATE OR REPLACE TEMP TABLE grn_by_po AS
        SELECT
          norm_po_ref,
          STRING_AGG(DISTINCT grn_reference, ', ') AS grn_id,
          FIRST(vendor_name) AS grn_vendor,
          SUM(COALESCE(quantity, 0)) AS grn_qty
        FROM ${grnTable}
        WHERE norm_po_ref != ''
        GROUP BY norm_po_ref
      `);
    }

    const poCols = poTable
      ? "p.po_id, p.po_vendor, p.po_norm_vendor, p.po_unit_price, p.po_qty, p.po_amount"
      : "NULL AS po_id, NULL AS po_vendor, NULL AS po_norm_vendor, NULL AS po_unit_price, NULL AS po_qty, NULL AS po_amount";
    const grnCols = grnTable
      ? "COALESCE(gr.grn_id, gp.grn_id) AS grn_id, COALESCE(gr.grn_qty, gp.grn_qty) AS grn_qty, COALESCE(gr.grn_vendor, gp.grn_vendor) AS grn_vendor"
      : "NULL AS grn_id, NULL AS grn_qty, NULL AS grn_vendor";

    const poJoin = poTable ? "LEFT JOIN po_lookup p ON t.norm_po_ref = p.norm_po_ref" : "";
    const grnJoin = grnTable
      ? "LEFT JOIN grn_by_ref gr ON t.norm_grn_ref = gr.norm_grn_ref LEFT JOIN grn_by_po gp ON t.norm_po_ref = gp.norm_po_ref"
      : "";

    const rows = await conn.queryAll(`
      SELECT
        t.row_index,
        t.transaction_id,
        t.invoice_no,
        t.vendor_name AS inv_vendor,
        t.norm_vendor AS inv_norm_vendor,
        t.po_reference,
        t.norm_po_ref,
        t.grn_reference,
        t.norm_grn_ref,
        t.quantity AS inv_qty,
        t.unit_price AS inv_unit_price,
        t.amount AS inv_amount,
        ${poCols},
        ${grnCols}
      FROM ${txTable} t
      ${poJoin}
      ${grnJoin}
      ORDER BY t.row_index
    `);

    const findings: RuleFinding[] = [];
    const cards: Record<number, Record<string, any>> = {};

    for (const r of rows) {
      const idx = Number(r.row_index);
      const txId = String(r.transaction_id ?? "");
      const invoiceNo = r.invoice_no ? String(r.invoice_no) : "";
      const invVendor = r.inv_vendor ? String(r.inv_vendor) : "";
      const invNormVendor = r.inv_norm_vendor ? String(r.inv_norm_vendor) : "";
      const poRef = r.po_reference ? String(r.po_reference) : "";
      const grnRef = r.grn_reference ? String(r.grn_reference) : "";
      const invQty = optNum(r.inv_qty);
      const invUnitPrice = optNum(r.inv_unit_price);
      const invAmount = optNum(r.inv_amount);

      const poId = r.po_id ? String(r.po_id) : null;
      const poVendor = r.po_vendor ? String(r.po_vendor) : null;
      const poNormVendor = r.po_norm_vendor ? String(r.po_norm_vendor) : null;
      const poUnitPrice = optNum(r.po_unit_price);
      const poQty = optNum(r.po_qty);
      const poAmount = optNum(r.po_amount);

      const grnId = r.grn_id ? String(r.grn_id) : null;
      const grnQty = optNum(r.grn_qty);
      const grnVendor = r.grn_vendor ? String(r.grn_vendor) : null;

      const discrepancies: ThreeWayDiscrepancy[] = [];

      // Rule B: Reference Matching
      if (poTable) {
        if (!poRef) {
          discrepancies.push({
            rule: "Rule B (Reference Matching)",
            code: "MISSING_PO_REF",
            message: "Invoice has no Purchase Order reference.",
          });
        } else if (!poId) {
          discrepancies.push({
            rule: "Rule B (Reference Matching)",
            code: "PO_NOT_FOUND",
            message: `Referenced PO '${poRef}' does not exist in Purchase Order register.`,
          });
        }
      }

      // Rule A: Vendor Consistency
      if (poId && poNormVendor && invNormVendor && poNormVendor !== invNormVendor) {
        discrepancies.push({
          rule: "Rule A (Vendor Consistency)",
          code: "VENDOR_MISMATCH",
          message: `Invoice vendor '${invVendor}' differs from PO vendor '${poVendor}'.`,
        });
      }

      // Rule C: Quantity Received vs. Billed
      if (grnTable && invQty !== null) {
        if (grnId === null) {
          if (poId || grnRef) {
            discrepancies.push({
              rule: "Rule C (Quantity Received vs. Billed)",
              code: "GRN_MISSING",
              message: `No Goods Received Note (GRN) record found matching PO '${poRef}' / GRN '${grnRef}'.`,
            });
          }
        } else if (invQty > (grnQty ?? 0.0) + 1e-6) {
          discrepancies.push({
            rule: "Rule C (Quantity Received vs. Billed)",
            code: "QUANTITY_MISMATCH",
            message: `Over-billed quantity: Invoiced ${invQty.toFixed(0)} units vs. GRN Received ${(grnQty ?? 0.0).toFixed(0)} units.`,
          });
        }
      }

      // Rule D: Price Variance
      if (poId && poUnitPrice !== null && invUnitPrice !== null && poUnitPrice > 0) {
        const variancePct = Math.abs(invUnitPrice - poUnitPrice) / poUnitPrice;
        if (variancePct > priceVarianceTolerance) {
          discrepancies.push({
            rule: "Rule D (Price Variance)",
            code: "PRICE_VARIANCE",
            message:
              `Unit price variance ${(variancePct * 100).toFixed(2)}% exceeds ${(priceVarianceTolerance * 100).toFixed(1)}% tolerance ` +
              `(PO: $${poUnitPrice.toFixed(2)} vs. Invoice: $${invUnitPrice.toFixed(2)}).`,
          });
        }
      }

      const status =
        discrepancies.length > 0
          ? "Discrepancy"
          : poId && (!grnTable || grnId)
          ? "Matched"
          : "Unmatched";

      const card = {
        status,
        invoice: {
          invoice_no: invoiceNo || txId,
          vendor: invVendor,
          po_reference: poRef,
          grn_reference: grnRef,
          quantity: invQty,
          unit_price: invUnitPrice,
          amount: invAmount,
        },
        purchase_order: poId
          ? {
              po_id: poId,
              vendor: poVendor,
              quantity: poQty,
              unit_price: poUnitPrice,
              amount: poAmount,
            }
          : null,
        grn: grnId
          ? {
              grn_id: grnId,
              vendor: grnVendor,
              quantity_received: grnQty,
            }
          : null,
        discrepancies,
      };
      cards[idx] = card;

      if (discrepancies.length > 0) {
        const combinedMsg = discrepancies.map((d) => `[${d.code}] ${d.message}`).join(" | ");
        findings.push({
          row_index: idx,
          rule_id: this.rule_id,
          rule_name: this.rule_name,
          points: this.score_weight,
          evidence: combinedMsg,
          details: card,
        });
      }
    }

    return { findings, cards };
  }
}
