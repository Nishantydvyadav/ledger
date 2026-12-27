import { OpenAI } from "openai";
import { settings } from "../core/config.js";
import type { AuditRecord, DatasetRecord } from "../core/rbac.js";

const SYSTEM_PROMPT = `You are a senior external financial auditor drafting an audit inquiry working paper memo under ISA 240 and ISA 330.
STRICT RULES:
1. Rely ONLY on the structured JSON evidence payload provided. Do NOT invent amounts, dates, vendor details, policies, or motivations.
2. Never accuse individuals of fraud or criminal intent; use neutral, objective audit terminology (e.g., 'analytical exception', 'control override indicator', 'requires management explanation and corroborating documentation').
3. Structure the memo with:
   - Subject & Traceability Reference (Transaction ID, Dataset SHA-256, Risk Score & Severity)
   - Factual Summary of Exceptions Triggered (citing exact point weights and deterministic evidence)
   - Three-Way Reconciliation Findings (if present)
   - Recommended Audit Procedures & Management Inquiry Questions (concrete verification steps under ISA 240/330).
`;

export function buildEvidencePayload(
  audit: AuditRecord,
  finding: Record<string, any>,
  dataset: DatasetRecord | null
): Record<string, any> {
  return {
    audit_engagement: {
      audit_name: audit.name,
      client_name: audit.client_name,
      financial_year: audit.financial_year,
    },
    source_traceability: {
      dataset_filename: dataset ? dataset.filename : "Unknown",
      sha256_hash: dataset ? dataset.sha256_hash : "N/A",
      row_index: finding.row_index,
    },
    transaction: {
      transaction_id: finding.transaction_id,
      date: finding.tx_date,
      amount: finding.amount,
      vendor_id: finding.vendor_id,
      vendor_name: finding.vendor_name,
      invoice_no: finding.invoice_no,
      po_reference: finding.po_reference,
      grn_reference: finding.grn_reference,
      unit_price: finding.unit_price,
      quantity: finding.quantity,
    },
    risk_assessment: {
      composite_risk_score: finding.risk_score,
      severity: finding.severity,
      triggered_rules: finding.triggered_rules_json,
      score_breakdown: finding.score_breakdown_json,
    },
    three_way_match: finding.three_way_match_json,
    investigation_status: finding.investigation_status,
    auditor_notes: finding.auditor_notes || "",
  };
}

function deterministicIsa240Memo(payload: Record<string, any>): string {
  const eng = payload.audit_engagement;
  const trace = payload.source_traceability;
  const tx = payload.transaction;
  const risk = payload.risk_assessment;
  const twm = payload.three_way_match;
  const breakdown: Array<Record<string, any>> = risk.score_breakdown || [];

  const formulaParts = breakdown
    .filter((item) => Number(item.points || 0) > 0)
    .map((item) => `+${item.points} (${item.label})`);
  const formulaStr = formulaParts.length > 0 ? formulaParts.join(" ") : "0 (Informational indicators only)";

  const amtStr = Number(tx.amount || 0).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const lines: string[] = [
    "MEMORANDUM — AUDIT EXCEPTION INQUIRY (ISA 240 / ISA 330)",
    `Engagement: ${eng.audit_name} | Client: ${eng.client_name} | Period: ${eng.financial_year}`,
    `Transaction Ref: ${tx.transaction_id} | Vendor: ${tx.vendor_name || tx.vendor_id || "N/A"} | Amount: $${amtStr} | Date: ${tx.date || "N/A"}`,
    `Cryptographic Traceability: File '${trace.dataset_filename}' | SHA-256: ${String(trace.sha256_hash).slice(0, 16)}... | Row #${trace.row_index}`,
    `Composite Risk Score: ${risk.composite_risk_score}/100 (${risk.severity} Risk) — Formula: ${formulaStr}`,
    "",
    "1. OBSERVED ANALYTICAL EXCEPTIONS",
  ];

  if (breakdown.length === 0) {
    lines.push("- No automated CAAT exceptions were triggered for this record.");
  } else {
    breakdown.forEach((item, idx) => {
      lines.push(`   ${idx + 1}. [${item.rule_id}] ${item.label} (+${item.points} pts): ${item.evidence}`);
    });
  }

  if (twm && Array.isArray(twm.discrepancies) && twm.discrepancies.length > 0) {
    lines.push("");
    lines.push("2. THREE-WAY RECONCILIATION DISCREPANCIES (PO / GRN / INVOICE)");
    for (const disc of twm.discrepancies) {
      lines.push(`   - ${disc.rule}: ${disc.message}`);
    }
  }

  lines.push("");
  lines.push("3. RECOMMENDED AUDIT PROCEDURES & MANAGEMENT INQUIRY");
  const triggered = new Set<string>(risk.triggered_rules || []);
  if (triggered.has("DUPLICATE_INVOICE")) {
    lines.push("   - Obtain vendor statement reconciliation and bank clearing proof to verify whether multiple disbursements occurred for the same underlying obligation.");
  }
  if (triggered.has("SPLIT_TRANSACTION")) {
    lines.push("   - Inspect procurement approval workflow and purchase requisitions for the related vendor cluster to assess potential segregation-of-duties or authorization-limit circumvention.");
  }
  if (triggered.has("PO_GRN_MISMATCH")) {
    lines.push("   - Vouch physical receiving logs, signed delivery dockets, and approved price-variance change orders against the Purchase Order and vendor invoice.");
  }
  if (triggered.has("HIGH_VALUE_OUTLIER") || triggered.has("ROUND_NUMBER")) {
    lines.push("   - Inspect underlying contract, executive sign-off, and supporting cost breakdown for this statistically significant value.");
  }
  if (triggered.has("WEEKEND_POSTING") || triggered.has("OFF_HOURS_POSTING")) {
    lines.push("   - Review ERP user-session audit logs to confirm authorized personnel posted the entry and evaluate business rationale for non-standard posting timing.");
  }
  if (triggered.size === 0) {
    lines.push("   - Perform standard substantive vouching if selected in statistical sampling.");
  }

  if (payload.auditor_notes) {
    lines.push("");
    lines.push(`4. EXISTING AUDITOR WORK NOTES: ${payload.auditor_notes}`);
  }

  lines.push("");
  lines.push(
    "Note: This inquiry memo is strictly grounded in deterministic CAAT rule outputs and requires professional auditor judgment before concluding."
  );
  return lines.join("\n");
}

export async function generateEvidenceMemo(
  audit: AuditRecord,
  finding: Record<string, any>,
  dataset: DatasetRecord | null
): Promise<{ memo: string; model: string; evidence: Record<string, any> }> {
  const payload = buildEvidencePayload(audit, finding, dataset);

  if (settings.openaiApiKey || settings.openaiBaseUrl) {
    try {
      const client = new OpenAI({
        apiKey: settings.openaiApiKey || "ollama",
        baseURL: settings.openaiBaseUrl || undefined,
        timeout: 20_000,
      });
      const resp = await client.chat.completions.create({
        model: settings.openaiModel,
        temperature: 0.1,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          {
            role: "user",
            content:
              "Draft an evidence-grounded audit inquiry memo based strictly on this JSON finding:\n\n" +
              JSON.stringify(payload, null, 2),
          },
        ],
      });
      const content = (resp.choices[0]?.message?.content || "").trim();
      if (content) {
        return { memo: content, model: settings.openaiModel, evidence: payload };
      }
    } catch {
      // Fallback to deterministic memo
    }
  }

  return {
    memo: deterministicIsa240Memo(payload),
    model: "deterministic-isa240-synthesizer",
    evidence: payload,
  };
}
