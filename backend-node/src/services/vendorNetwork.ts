import type { DatasetRecord } from "../core/rbac.js";
import { DuckDbSession } from "../db/duckdb.js";
import { jsonSafeRow, loadTabularFromPath } from "./ingestion.js";

const COL_PATTERNS: Record<string, RegExp[]> = {
  entity_id: [/^(vendor|supplier|emp|employee|staff)_?id$|^id$|^code$/i],
  entity_name: [/^(vendor|supplier|emp|employee|staff|full|company)_?name$|^name$/i],
  BANK: [/bank_?acc|acct_?no|account_?num|iban|routing/i],
  TAX_ID: [/tax_?id|gstin|gst_?no|tin|ein|pan|vat_?id|tax_?no/i],
  PHONE: [/phone|mobile|tel|contact_?no|fax/i],
  EMAIL: [/email|e_?mail|contact_?mail|remittance_?mail/i],
  ADDRESS: [/address|street|billing_?addr|registered_?addr|location|addr$/i],
};

function findCol(columns: string[], key: string): string | null {
  for (const pat of COL_PATTERNS[key] || []) {
    for (const col of columns) {
      if (pat.test(col.trim())) return col;
    }
  }
  return null;
}

function normIdentifier(attrType: string, raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  const s = String(raw).trim();
  if (!s || ["nan", "none", "null", "n/a", "-"].includes(s.toLowerCase())) return "";
  if (attrType === "PHONE") {
    const digits = s.replace(/\D/g, "");
    return digits.length >= 10 ? digits.slice(-10) : digits;
  }
  if (attrType === "EMAIL") return s.toLowerCase();
  if (attrType === "ADDRESS" || attrType === "NAME") {
    return s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  }
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function extractEntities(dataset: DatasetRecord, entityRole: "VENDOR" | "EMPLOYEE") {
  const data = loadTabularFromPath(dataset.file_path);
  const cols = data.columns;
  const idCol = findCol(cols, "entity_id");
  const nameCol = findCol(cols, "entity_name");
  const bankCol = findCol(cols, "BANK");
  const taxCol = findCol(cols, "TAX_ID");
  const phoneCol = findCol(cols, "PHONE");
  const emailCol = findCol(cols, "EMAIL");
  const addrCol = findCol(cols, "ADDRESS");

  const records: Record<string, string>[] = [];
  const seenIds = new Set<string>();
  const prefix = entityRole.slice(0, 3);

  data.rows.forEach((rawRow, idx) => {
    const row = jsonSafeRow(rawRow);
    const rawId = idCol ? String(row[idCol] ?? "").trim() : "";
    const rawName = nameCol ? String(row[nameCol] ?? "").trim() : "";
    const entId = rawId || rawName || `${prefix}-${idx + 1}`;
    if (seenIds.has(entId)) return;
    seenIds.add(entId);
    const entName = rawName || entId;
    records.push({
      entity_type: entityRole,
      entity_id: entId,
      entity_name: entName,
      norm_name: normIdentifier("NAME", entName),
      raw_bank: bankCol ? String(row[bankCol] ?? "").trim() : "",
      norm_bank: bankCol ? normIdentifier("BANK", row[bankCol]) : "",
      raw_tax_id: taxCol ? String(row[taxCol] ?? "").trim() : "",
      norm_tax_id: taxCol ? normIdentifier("TAX_ID", row[taxCol]) : "",
      raw_phone: phoneCol ? String(row[phoneCol] ?? "").trim() : "",
      norm_phone: phoneCol ? normIdentifier("PHONE", row[phoneCol]) : "",
      raw_email: emailCol ? String(row[emailCol] ?? "").trim() : "",
      norm_email: emailCol ? normIdentifier("EMAIL", row[emailCol]) : "",
      raw_address: addrCol ? String(row[addrCol] ?? "").trim() : "",
      norm_address: addrCol ? normIdentifier("ADDRESS", row[addrCol]) : "",
    });
  });

  if (records.length === 0) {
    throw new Error(`${entityRole[0] + entityRole.slice(1).toLowerCase()} dataset contains 0 rows.`);
  }
  return records;
}

export async function analyzeVendorNetwork(
  vendorDataset: DatasetRecord,
  employeeDataset: DatasetRecord | null = null
): Promise<Record<string, any>> {
  const vRecords = extractEntities(vendorDataset, "VENDOR");
  const eRecords = employeeDataset ? extractEntities(employeeDataset, "EMPLOYEE") : null;
  const cols = Object.keys(vRecords[0]);

  const conn = await DuckDbSession.create();
  try {
    await conn.registerVarcharOrTypedTable("vendors", cols, vRecords);
    if (eRecords) {
      await conn.registerVarcharOrTypedTable("employees", cols, eRecords);
    }

    const attrSpecs: Array<[string, string, string, string, string]> = [
      ["BANK", "norm_bank", "raw_bank", "SHARED_BANK_ACCOUNT", "HIGH"],
      ["TAX_ID", "norm_tax_id", "raw_tax_id", "SHARED_TAX_ID", "HIGH"],
      ["PHONE", "norm_phone", "raw_phone", "SHARED_PHONE", "MEDIUM"],
      ["EMAIL", "norm_email", "raw_email", "SHARED_EMAIL", "MEDIUM"],
      ["ADDRESS", "norm_address", "raw_address", "SHARED_ADDRESS", "MEDIUM"],
    ];

    const nodesMap = new Map<string, Record<string, any>>();
    const edgesSet = new Set<string>();
    const edgeList: Array<{ source: string; target: string; relation: string }> = [];
    const addEdge = (s: string, t: string, r: string) => {
      const k = `${s}|||${t}|||${r}`;
      if (!edgesSet.has(k)) {
        edgesSet.add(k);
        edgeList.push({ source: s, target: t, relation: r });
      }
    };

    for (const r of vRecords) {
      const nid = `VENDOR::${r.entity_id}`;
      nodesMap.set(nid, {
        id: nid,
        label: r.entity_name !== r.entity_id ? `${r.entity_name} (${r.entity_id})` : r.entity_id,
        type: "VENDOR",
        flagged: false,
      });
    }
    if (eRecords) {
      for (const r of eRecords) {
        const nid = `EMPLOYEE::${r.entity_id}`;
        nodesMap.set(nid, {
          id: nid,
          label: r.entity_name !== r.entity_id ? `${r.entity_name} (${r.entity_id})` : r.entity_id,
          type: "EMPLOYEE",
          flagged: false,
        });
      }
    }

    const clusters: Record<string, any>[] = [];
    let clusterIdx = 1;

    for (const [nodeType, normCol, rawCol, relName, severity] of attrSpecs) {
      const rows = await conn.queryAll(`
        SELECT
          ${normCol} AS norm_val,
          ANY_VALUE(${rawCol}) AS display_val,
          LIST(DISTINCT entity_id || '||' || entity_name) AS matched_vendors
        FROM vendors
        WHERE ${normCol} != ''
        GROUP BY ${normCol}
        HAVING COUNT(DISTINCT entity_id) > 1
        ORDER BY LENGTH(${normCol}) DESC
      `);

      for (const row of rows) {
        const normVal = String(row.norm_val);
        const displayVal = String(row.display_val || normVal);
        const attrNodeId = `${nodeType}::${normVal}`;
        nodesMap.set(attrNodeId, {
          id: attrNodeId,
          label: displayVal,
          type: nodeType,
          flagged: true,
        });
        const entList: Array<Record<string, string>> = [];
        for (const item of Array.isArray(row.matched_vendors) ? row.matched_vendors : []) {
          const [eid, ename] = String(item).split("||", 2);
          const vnId = `VENDOR::${eid}`;
          if (nodesMap.has(vnId)) nodesMap.get(vnId)!.flagged = true;
          addEdge(vnId, attrNodeId, relName);
          entList.push({ entity_type: "VENDOR", entity_id: eid, entity_name: ename ?? eid });
        }
        clusters.push({
          cluster_id: `CL-${String(clusterIdx++).padStart(3, "0")}`,
          shared_type: nodeType,
          shared_value: displayVal,
          risk_level: severity,
          reason: `${entList.length} distinct vendors share identical ${nodeType.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}`,
          entities: entList,
        });
      }
    }

    if (eRecords) {
      const crossSpecs: Array<[string, string, string, string, string]> = [
        ...attrSpecs,
        ["NAME", "norm_name", "entity_name", "VENDOR_EMPLOYEE_NAME_MATCH", "HIGH"],
      ];
      for (const [nodeType, normCol, rawCol, relName] of crossSpecs) {
        const rows = await conn.queryAll(`
          SELECT
            v.${normCol} AS norm_val,
            ANY_VALUE(v.${rawCol}) AS display_val,
            LIST(DISTINCT v.entity_id || '||' || v.entity_name) AS matched_vendors,
            LIST(DISTINCT e.entity_id || '||' || e.entity_name) AS matched_emps
          FROM vendors v
          INNER JOIN employees e ON v.${normCol} = e.${normCol}
          WHERE v.${normCol} != ''
          GROUP BY v.${normCol}
        `);
        for (const row of rows) {
          const normVal = String(row.norm_val);
          const displayVal = String(row.display_val || normVal);
          const attrNodeId =
            nodeType === "NAME" ? `VENDOR::EMP::${normVal}` : `${nodeType}::${normVal}`;
          if (nodeType !== "NAME") {
            nodesMap.set(attrNodeId, {
              id: attrNodeId,
              label: displayVal,
              type: nodeType,
              flagged: true,
            });
          }
          const entList: Array<Record<string, string>> = [];
          const vIds: string[] = [];
          for (const item of Array.isArray(row.matched_vendors) ? row.matched_vendors : []) {
            const [eid, ename] = String(item).split("||", 2);
            const vnId = `VENDOR::${eid}`;
            vIds.push(vnId);
            if (nodesMap.has(vnId)) nodesMap.get(vnId)!.flagged = true;
            if (nodeType !== "NAME") addEdge(vnId, attrNodeId, `VENDOR_${relName}`);
            entList.push({ entity_type: "VENDOR", entity_id: eid, entity_name: ename ?? eid });
          }
          for (const item of Array.isArray(row.matched_emps) ? row.matched_emps : []) {
            const [eid, ename] = String(item).split("||", 2);
            const enId = `EMPLOYEE::${eid}`;
            if (nodesMap.has(enId)) nodesMap.get(enId)!.flagged = true;
            if (nodeType === "NAME") {
              for (const vnId of vIds) addEdge(enId, vnId, relName);
            } else {
              addEdge(enId, attrNodeId, `EMPLOYEE_${relName}`);
            }
            entList.push({ entity_type: "EMPLOYEE", entity_id: eid, entity_name: ename ?? eid });
          }
          clusters.push({
            cluster_id: `CL-${String(clusterIdx++).padStart(3, "0")}`,
            shared_type: nodeType,
            shared_value: displayVal,
            risk_level: "HIGH",
            reason: `Vendor-Employee overlap detected on ${nodeType.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}`,
            entities: entList,
          });
        }
      }
    }

    const allNodes = Array.from(nodesMap.values());
    const flaggedNodes = allNodes.filter((n) => n.flagged);
    const unflaggedNodes = allNodes.filter((n) => !n.flagged).slice(0, 15);
    edgeList.sort((a, b) =>
      `${a.source}|${a.target}|${a.relation}`.localeCompare(`${b.source}|${b.target}|${b.relation}`)
    );

    return {
      vendor_count: vRecords.length,
      employee_count: eRecords ? eRecords.length : 0,
      conflict_count: clusters.length,
      flagged_vendor_count: flaggedNodes.filter((n) => n.type === "VENDOR").length,
      flagged_employee_count: flaggedNodes.filter((n) => n.type === "EMPLOYEE").length,
      nodes: [...flaggedNodes, ...unflaggedNodes],
      edges: edgeList,
      clusters,
    };
  } finally {
    conn.close();
  }
}
