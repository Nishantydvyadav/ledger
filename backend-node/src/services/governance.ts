import { randomUUID } from "node:crypto";
import { mapDatasetRow, type AuditRecord, type DatasetRecord } from "../core/rbac.js";
import type { ExtractGroupType } from "../core/schemas.js";
import { db, parseJsonCol, toIsoStr } from "../db/client.js";
import { DuckDbSession } from "../db/duckdb.js";
import {
  computeSha256,
  inferColumnMapping,
  jsonSafeRow,
  loadTabularFromBytes,
  loadTabularFromPath,
  runPreflightDiagnostics,
  saveImmutableFile,
  serializeRowsToCsv,
} from "./ingestion.js";
import { classifyColumn, numericExpr, quoteIdent } from "./integrity.js";
import { parseFloatSafe } from "./normalizer.js";

function coerceNumber(val: unknown): number | null {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  return parseFloatSafe(val);
}

// Seeded Mulberry32 matching Python random.Random reproducibility
function createPrng(seed: number) {
  let state = (seed >>> 0) || 1;
  return {
    next(): number {
      state |= 0;
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    uniform(min: number, max: number): number {
      return min + this.next() * (max - min);
    },
    sample(pool: number[], k: number): number[] {
      const copy = [...pool];
      const count = Math.min(k, copy.length);
      for (let i = 0; i < count; i++) {
        const j = i + Math.floor(this.next() * (copy.length - i));
        const tmp = copy[i];
        copy[i] = copy[j];
        copy[j] = tmp;
      }
      return copy.slice(0, count);
    },
  };
}

export function compileExtractAst(
  node: ExtractGroupType | { kind: "condition"; field: string; operator: string; value?: any; value_end?: any },
  validColumns: Set<string>,
  numericCols: Set<string>,
  params: any[]
): string {
  if (node.kind === "group") {
    if (!node.children || node.children.length === 0) return "1=1";
    const compiled = node.children.map(
      (child) => `(${compileExtractAst(child, validColumns, numericCols, params)})`
    );
    return compiled.join(node.logic === "AND" ? " AND " : " OR ");
  }

  if (!validColumns.has(node.field)) {
    throw new Error(`Invalid filter field '${node.field}'.`);
  }

  const qCol = quoteIdent(node.field);
  const isNum = numericCols.has(node.field);
  const colExpr = isNum ? numericExpr(node.field) : `COALESCE(CAST(${qCol} AS VARCHAR), '')`;
  const op = node.operator;

  if (op === "IS_NULL") {
    return `(${qCol} IS NULL OR TRIM(CAST(${qCol} AS VARCHAR)) = '')`;
  }

  if (op === "CONTAINS") {
    if (node.value === null || node.value === undefined) return "1=1";
    params.push(`%${String(node.value).trim().toLowerCase()}%`);
    return `LOWER(COALESCE(CAST(${qCol} AS VARCHAR), '')) LIKE ?`;
  }

  if (op === "IN") {
    const rawVals = Array.isArray(node.value)
      ? node.value
      : String(node.value ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
    if (rawVals.length === 0) return "1=0";
    if (isNum) {
      const parsed = rawVals.map(coerceNumber).filter((x): x is number => x !== null);
      if (parsed.length === 0) return "1=0";
      const ph = parsed.map(() => "?").join(", ");
      params.push(...parsed);
      return `${colExpr} IN (${ph})`;
    }
    const cleanStrs = rawVals.map((v) => String(v).trim().toLowerCase());
    const ph = cleanStrs.map(() => "?").join(", ");
    params.push(...cleanStrs);
    return `LOWER(TRIM(${colExpr})) IN (${ph})`;
  }

  if (op === "BETWEEN") {
    if (isNum) {
      const v1 = coerceNumber(node.value);
      const v2 = coerceNumber(node.value_end);
      if (v1 === null || v2 === null) {
        throw new Error(`BETWEEN on numeric field '${node.field}' requires two numeric values.`);
      }
      const lo = Math.min(v1, v2);
      const hi = Math.max(v1, v2);
      params.push(lo, hi);
      return `(${colExpr} >= ? AND ${colExpr} <= ?)`;
    }
    const s1 = String(node.value ?? "").trim();
    const s2 = String(node.value_end ?? "").trim();
    params.push(s1, s2);
    return `(CAST(${qCol} AS VARCHAR) >= ? AND CAST(${qCol} AS VARCHAR) <= ?)`;
  }

  if (op === "=" || op === "!=" || op === ">" || op === "<" || op === ">=" || op === "<=") {
    if (isNum) {
      const numVal = coerceNumber(node.value);
      if (numVal === null) {
        throw new Error(`Operator '${op}' on numeric field '${node.field}' requires a numeric value.`);
      }
      params.push(numVal);
      return `${colExpr} ${op} ?`;
    }
    const strVal = String(node.value ?? "").trim();
    if (op === "=" || op === "!=") {
      params.push(strVal.toLowerCase());
      return `LOWER(TRIM(${colExpr})) ${op} ?`;
    }
    params.push(strVal);
    return `CAST(${qCol} AS VARCHAR) ${op} ?`;
  }

  throw new Error(`Unsupported operator '${op}'.`);
}

export async function executeDirectExtraction(
  dataset: DatasetRecord,
  payload: {
    name: string;
    criteria: ExtractGroupType;
    preview_only: boolean;
  }
): Promise<Record<string, any>> {
  const data = loadTabularFromPath(dataset.file_path);
  const columns = data.columns;
  const validCols = new Set(columns);
  const numericCols = new Set(columns.filter((c) => classifyColumn(data, c) === "numeric"));

  const params: any[] = [];
  const whereSql = compileExtractAst(payload.criteria, validCols, numericCols, params);

  const conn = await DuckDbSession.create();
  let matchedCount = 0;
  let sampleRows: Record<string, any>[] = [];
  let matchedRows: Record<string, any>[] = [];
  try {
    await conn.registerVarcharOrTypedTable("ext_ds", columns, data.rows);
    const cntRow = await conn.queryOne(`SELECT COUNT(*) AS cnt FROM ext_ds WHERE ${whereSql}`, params);
    matchedCount = Number(cntRow?.cnt ?? 0);

    if (payload.preview_only) {
      const preview = await conn.queryAll(`SELECT * FROM ext_ds WHERE ${whereSql} LIMIT 25`, params);
      sampleRows = preview.map(jsonSafeRow);
      return {
        preview_only: true,
        matched_rows: matchedCount,
        total_rows: dataset.row_count,
        sample_rows: sampleRows,
        columns,
      };
    }

    if (matchedCount === 0) {
      throw new Error("Filter criteria matched 0 records; cannot save an empty extraction.");
    }

    const res = await conn.queryAll(`SELECT * FROM ext_ds WHERE ${whereSql}`, params);
    matchedRows = res;
  } finally {
    conn.close();
  }

  const csvStr = serializeRowsToCsv(columns, matchedRows);
  const csvBytes = Buffer.from(csvStr, "utf-8");
  const sha256Hex = computeSha256(csvBytes);

  const safeBase = payload.name
    .trim()
    .split("")
    .map((ch) => (/[a-zA-Z0-9_-]/.test(ch) ? ch : "_"))
    .join("")
    .slice(0, 48) || "extraction";
  const filename = `${safeBase}.csv`;
  const childId = randomUUID();
  const destPath = saveImmutableFile(dataset.audit_id, childId, filename, csvBytes, sha256Hex);

  const childData = loadTabularFromBytes(filename, csvBytes);
  const inferred = inferColumnMapping(childData, dataset.dataset_type);
  const diagnostics = runPreflightDiagnostics(childData, inferred, dataset.dataset_type);
  const confirmedMap =
    dataset.confirmed_mapping_json && Object.keys(dataset.confirmed_mapping_json).length > 0
      ? dataset.confirmed_mapping_json
      : Object.fromEntries(Object.entries(inferred).map(([k, v]) => [k, v.source_column]));

  const nowIso = new Date().toISOString();
  await db.execute(
    `INSERT INTO datasets (
      id, audit_id, dataset_type, filename, file_path, sha256_hash, file_size_bytes, row_count,
      diagnostics_json, inferred_mapping_json, confirmed_mapping_json, mapping_confirmed,
      parent_dataset_id, extraction_criteria_json, source_file_path, transform_pipeline, uploaded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      childId,
      dataset.audit_id,
      dataset.dataset_type,
      filename,
      destPath,
      sha256Hex,
      csvBytes.length,
      childData.rows.length,
      diagnostics,
      inferred,
      confirmedMap,
      dataset.mapping_confirmed,
      dataset.id,
      payload.criteria,
      destPath,
      [],
      nowIso,
    ]
  );

  await db.execute(
    `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
     VALUES (?, 'DATASET_EXTRACTED', 'Lead Auditor', ?, ?)`,
    [
      dataset.audit_id,
      {
        parent_dataset_id: dataset.id,
        parent_filename: dataset.filename,
        child_dataset_id: childId,
        child_filename: filename,
        sha256_hash: sha256Hex,
        row_count: childData.rows.length,
        criteria: payload.criteria,
      },
      nowIso,
    ]
  );

  const childRow = await db.queryOne("SELECT * FROM datasets WHERE id = ?", [childId]);
  return {
    preview_only: false,
    matched_rows: childData.rows.length,
    total_rows: dataset.row_count,
    parent_dataset_id: dataset.id,
    dataset: mapDatasetRow(childRow!),
  };
}

function bandLabel(lo: number, hi: number | null): string {
  const fmt = (v: number) =>
    v >= 1000 && v % 1000 === 0 ? `$${Math.trunc(v / 1000)}k` : `$${Math.round(v).toLocaleString("en-US")}`;
  return hi === null ? `${fmt(lo)}+` : `${fmt(lo)}–${fmt(hi)}`;
}

export async function executeStatisticalSampling(
  dataset: DatasetRecord,
  payload: {
    method: "random" | "stratified" | "mus";
    sample_size: number;
    per_stratum_count: number;
    stratification_bands: number[];
    random_seed?: number | null;
    confidence_level: number;
    tolerable_misstatement?: number | null;
    actor: string;
  }
): Promise<Record<string, any>> {
  const t0 = performance.now();
  const data = loadTabularFromPath(dataset.file_path);
  const totalRows = data.rows.length;
  if (totalRows === 0) throw new Error("Cannot sample from an empty dataset.");

  const mapping: Record<string, string | null> =
    dataset.confirmed_mapping_json && Object.keys(dataset.confirmed_mapping_json).length > 0
      ? dataset.confirmed_mapping_json
      : Object.fromEntries(
          Object.entries(dataset.inferred_mapping_json || {}).map(([k, v]: [string, any]) => [
            k,
            v?.source_column ?? null,
          ])
        );

  const columns = data.columns;
  const txIdCol =
    mapping.transaction_id || mapping.po_reference || mapping.grn_reference || columns[0] || null;
  const amountCol =
    mapping.amount || columns.find((c) => classifyColumn(data, c) === "numeric") || null;
  const vendorCol = mapping.vendor_name || mapping.vendor_id || null;
  const dateCol = mapping.date || null;

  const rawDicts = data.rows.map(jsonSafeRow);
  const amounts: number[] = [];
  const txIds: string[] = [];
  for (let i = 0; i < rawDicts.length; i++) {
    const row = rawDicts[i];
    const rawId = txIdCol ? row[txIdCol] : null;
    txIds.push(
      rawId !== null && rawId !== undefined && String(rawId).trim() !== ""
        ? String(rawId).trim()
        : `ROW-${String(i + 1).padStart(6, "0")}`
    );
    const amt = amountCol ? parseFloatSafe(row[amountCol]) : 0.0;
    amounts.push(amt ?? 0.0);
  }

  const totalValue = Math.round(amounts.reduce((acc, a) => acc + Math.abs(a), 0.0) * 100) / 100;
  const seed =
    payload.random_seed !== null && payload.random_seed !== undefined
      ? Number(payload.random_seed)
      : Math.floor(100000 + Math.random() * 899999);
  const rng = createPrng(seed);

  const selectedIndices: number[] = [];
  const selectionCounts = new Map<number, number>();
  const samplingPoints = new Map<number, number>();
  const stratumLabels = new Map<number, string>();
  let samplingInterval: number | null = null;
  let stratumBreakdown: Record<string, any>[] = [];

  if (payload.method === "random") {
    const k = Math.min(payload.sample_size, totalRows);
    const allIdx = Array.from({ length: totalRows }, (_, i) => i);
    const picked = rng.sample(allIdx, k).sort((a, b) => a - b);
    for (const idx of picked) {
      selectedIndices.push(idx);
      selectionCounts.set(idx, 1);
      stratumLabels.set(idx, "Simple Random");
    }
  } else if (payload.method === "stratified") {
    const cutoffs = Array.from(new Set(payload.stratification_bands.filter((b) => b > 0))).sort(
      (a, b) => a - b
    );
    const bounds: Array<[number, number | null, string]> = [];
    let prev = 0.0;
    for (const hi of cutoffs) {
      bounds.push([prev, hi, bandLabel(prev, hi)]);
      prev = hi;
    }
    bounds.push([prev, null, bandLabel(prev, null)]);

    const buckets = new Map<string, number[]>();
    for (const [, , lbl] of bounds) buckets.set(lbl, []);

    for (let idx = 0; idx < amounts.length; idx++) {
      const absA = Math.abs(amounts[idx]);
      for (const [, hi, lbl] of bounds) {
        if (hi === null || absA < hi) {
          buckets.get(lbl)!.push(idx);
          break;
        }
      }
    }

    for (const [, , lbl] of bounds) {
      const popIdxs = buckets.get(lbl)!;
      if (popIdxs.length === 0) {
        stratumBreakdown.push({ stratum: lbl, population_count: 0, sampled_count: 0, population_value: 0.0 });
        continue;
      }
      const k = Math.min(payload.per_stratum_count, popIdxs.length);
      const chosen = rng.sample(popIdxs, k).sort((a, b) => a - b);
      for (const idx of chosen) {
        selectedIndices.push(idx);
        selectionCounts.set(idx, 1);
        stratumLabels.set(idx, lbl);
      }
      const popVal = Math.round(popIdxs.reduce((acc, i) => acc + Math.abs(amounts[i]), 0) * 100) / 100;
      stratumBreakdown.push({
        stratum: lbl,
        population_count: popIdxs.length,
        sampled_count: chosen.length,
        population_value: popVal,
      });
    }
    selectedIndices.sort((a, b) => a - b);
  } else {
    // MUS systematic interval selection
    if (totalValue <= 0) {
      throw new Error("Monetary Unit Sampling requires positive transaction values.");
    }
    const targetN = Math.max(1, payload.sample_size);
    samplingInterval = Math.round((totalValue / targetN) * 100) / 100;
    const startPoint = rng.uniform(0.0, samplingInterval);
    let nextPoint = startPoint;
    let cumulative = 0.0;

    for (let idx = 0; idx < amounts.length; idx++) {
      const absA = Math.abs(amounts[idx]);
      if (absA <= 0) continue;
      cumulative += absA;
      let hits = 0;
      let firstHitPt: number | null = null;
      while (nextPoint <= cumulative + 1e-9) {
        if (firstHitPt === null) firstHitPt = nextPoint;
        hits++;
        nextPoint += samplingInterval;
      }
      if (hits > 0) {
        selectedIndices.push(idx);
        selectionCounts.set(idx, hits);
        samplingPoints.set(idx, Math.round((firstHitPt ?? 0) * 100) / 100);
        stratumLabels.set(
          idx,
          absA >= samplingInterval ? "Top Stratum (100%)" : "MUS Interval"
        );
      }
    }
  }

  const sampledRows = selectedIndices.map((idx) => {
    const raw = rawDicts[idx];
    return {
      row_index: idx,
      transaction_id: txIds[idx],
      tx_date: dateCol ? raw[dateCol] ?? null : null,
      vendor_name: vendorCol ? raw[vendorCol] ?? null : null,
      amount: Math.round(amounts[idx] * 100) / 100,
      stratum: stratumLabels.get(idx) || payload.method.toUpperCase(),
      selection_count: selectionCounts.get(idx) || 1,
      sampling_point: samplingPoints.get(idx) ?? null,
    };
  });

  const sampleValue = Math.round(
    sampledRows.reduce((acc, r) => acc + Math.abs(Number(r.amount)), 0) * 100
  ) / 100;
  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

  const runSummary = {
    method: payload.method,
    dataset_id: dataset.id,
    dataset_filename: dataset.filename,
    random_seed: seed,
    confidence_level: payload.confidence_level,
    tolerable_misstatement: payload.tolerable_misstatement ?? null,
    population_count: totalRows,
    population_value: totalValue,
    sample_count: sampledRows.length,
    sample_value: sampleValue,
    sampling_interval: samplingInterval,
    stratum_breakdown: stratumBreakdown,
    sampled_transaction_ids: sampledRows.map((r) => r.transaction_id),
    sampled_rows: sampledRows,
  };

  const runId = randomUUID();
  const nowIso = new Date().toISOString();
  await db.execute(
    `INSERT INTO audit_runs (id, audit_id, actor, status, rules_executed_json, config_snapshot_json, summary_json, executed_at)
     VALUES (?, ?, ?, 'sample', ?, ?, ?, ?)`,
    [
      runId,
      dataset.audit_id,
      payload.actor,
      [{ rule_id: `SAMPLE_${payload.method.toUpperCase()}`, rule_name: `Statistical Sample (${payload.method.toUpperCase()})`, finding_count: sampledRows.length, duration_ms: elapsedMs }],
      {
        method: payload.method,
        sample_size: payload.sample_size,
        per_stratum_count: payload.per_stratum_count,
        random_seed: seed,
        confidence_level: payload.confidence_level,
        tolerable_misstatement: payload.tolerable_misstatement ?? null,
        dataset_id: dataset.id,
      },
      runSummary,
      nowIso,
    ]
  );

  await db.execute(
    `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
     VALUES (?, 'SAMPLE_GENERATED', ?, ?, ?)`,
    [
      dataset.audit_id,
      payload.actor,
      {
        run_id: runId,
        dataset_id: dataset.id,
        dataset_filename: dataset.filename,
        method: payload.method,
        random_seed: seed,
        sample_count: sampledRows.length,
        sample_value: sampleValue,
      },
      nowIso,
    ]
  );

  return { run_id: runId, executed_at: nowIso, ...runSummary };
}

export async function buildHistoryGraph(audit: AuditRecord): Promise<{
  nodes: Record<string, any>[];
  edges: Array<{ source: string; target: string; label?: string }>;
}> {
  const dsRows = await db.queryAll(
    "SELECT * FROM datasets WHERE audit_id = ? ORDER BY uploaded_at ASC",
    [audit.id]
  );
  const datasets = dsRows.map(mapDatasetRow);

  const runRows = await db.queryAll(
    "SELECT * FROM audit_runs WHERE audit_id = ? ORDER BY executed_at ASC",
    [audit.id]
  );

  const logRows = await db.queryAll(
    "SELECT * FROM audit_logs WHERE audit_id = ? ORDER BY created_at ASC",
    [audit.id]
  );

  const nodes: Record<string, any>[] = [];
  const edges: Array<{ source: string; target: string; label?: string }> = [];

  const rootNodeId = `audit-${audit.id}`;
  nodes.push({
    id: rootNodeId,
    node_type: "engagement",
    title: audit.name,
    subtitle: `${audit.client_name} (${audit.financial_year})`,
    timestamp: audit.created_at,
    actor: "Lead Auditor",
    sha256_hash: null,
    row_count: null,
    metadata: { status: audit.status },
  });

  const txUploadIds: string[] = [];
  const allSourceUploadIds: string[] = [];
  const dsNodeById = new Map<string, string>();

  for (const ds of datasets) {
    const nid = `ds-${ds.id}`;
    dsNodeById.set(ds.id, nid);

    if (ds.parent_dataset_id) {
      const parentNid = dsNodeById.get(ds.parent_dataset_id) || rootNodeId;
      nodes.push({
        id: nid,
        node_type: "extraction",
        title: `Direct Extraction: ${ds.filename}`,
        subtitle: `${ds.row_count} matched rows`,
        timestamp: ds.uploaded_at,
        actor: "Lead Auditor",
        sha256_hash: ds.sha256_hash,
        row_count: ds.row_count,
        metadata: { dataset_id: ds.id, criteria: ds.extraction_criteria_json },
      });
      edges.push({ source: parentNid, target: nid, label: "Extract" });
    } else {
      allSourceUploadIds.push(nid);
      if (ds.dataset_type === "transactions") txUploadIds.push(nid);
      nodes.push({
        id: nid,
        node_type: "upload",
        title: `Ingested (${ds.dataset_type}): ${ds.filename}`,
        subtitle: `${ds.row_count} rows · ${(ds.diagnostics_json?.encoding || "utf-8")}`,
        timestamp: ds.uploaded_at,
        actor: "Lead Auditor",
        sha256_hash: ds.sha256_hash,
        row_count: ds.row_count,
        metadata: { dataset_id: ds.id, dataset_type: ds.dataset_type },
      });
      edges.push({ source: rootNodeId, target: nid, label: "Upload" });
    }
  }

  for (const log of logRows) {
    const details = parseJsonCol<Record<string, any>>(log.details_json, {});
    const createdAt = toIsoStr(log.created_at) || new Date().toISOString();
    if (log.action === "MAPPING_CONFIRMED" && details.dataset_id) {
      const dsNid = dsNodeById.get(String(details.dataset_id));
      if (dsNid) {
        const cleanId = `clean-${log.id}`;
        nodes.push({
          id: cleanId,
          node_type: "cleaning",
          title: `Schema Confirmed: ${details.filename || "Dataset"}`,
          subtitle: "Canonical column normalization applied",
          timestamp: createdAt,
          actor: String(log.actor),
          sha256_hash: null,
          row_count: null,
          metadata: details,
        });
        edges.push({ source: dsNid, target: cleanId, label: "Normalize" });
      }
    }
  }

  const lastRunIds: string[] = [];
  for (const r of runRows) {
    const nid = `run-${r.id}`;
    const summary = parseJsonCol<Record<string, any>>(r.summary_json, {});
    const configSnap = parseJsonCol<Record<string, any>>(r.config_snapshot_json, {});
    const execAt = toIsoStr(r.executed_at) || new Date().toISOString();

    if (r.status === "sample") {
      const targetDs = configSnap.dataset_id ? dsNodeById.get(String(configSnap.dataset_id)) : undefined;
      nodes.push({
        id: nid,
        node_type: "sample",
        title: `Statistical Sample (${String(summary.method || "").toUpperCase()})`,
        subtitle: `n=${summary.sample_count ?? 0} · Seed ${summary.random_seed ?? ""}`,
        timestamp: execAt,
        actor: String(r.actor),
        sha256_hash: null,
        row_count: Number(summary.sample_count ?? 0),
        metadata: { run_id: r.id, random_seed: summary.random_seed },
      });
      edges.push({
        source: targetDs || allSourceUploadIds[0] || rootNodeId,
        target: nid,
        label: "Sample",
      });
    } else {
      lastRunIds.push(nid);
      nodes.push({
        id: nid,
        node_type: "analysis",
        title: "CAATs & 3-Way Match Execution",
        subtitle: `${summary.exception_count ?? 0} exceptions flagged`,
        timestamp: execAt,
        actor: String(r.actor),
        sha256_hash: null,
        row_count: Number(summary.total_audited ?? 0),
        metadata: { run_id: r.id, rule_counts: summary.rule_counts || {} },
      });
      const parents = allSourceUploadIds.length > 0 ? allSourceUploadIds : txUploadIds;
      for (const p of parents) {
        edges.push({ source: p, target: nid, label: "Analyze" });
      }
      if (parents.length === 0) edges.push({ source: rootNodeId, target: nid, label: "Analyze" });
    }
  }

  for (const log of logRows) {
    if (log.action === "EXPORT_PDF" || log.action === "EXPORT_XLSX") {
      const nid = `exp-${log.id}`;
      const fmt = log.action === "EXPORT_PDF" ? "PDF Working Paper" : "Excel Working Paper";
      nodes.push({
        id: nid,
        node_type: "export",
        title: `Exported ${fmt}`,
        subtitle: "Immutable working paper snapshot",
        timestamp: toIsoStr(log.created_at) || new Date().toISOString(),
        actor: String(log.actor),
        sha256_hash: null,
        row_count: null,
        metadata: parseJsonCol(log.details_json, {}),
      });
      const source = lastRunIds[lastRunIds.length - 1] || allSourceUploadIds[0] || rootNodeId;
      edges.push({ source, target: nid, label: "Export" });
    }
  }

  return { nodes, edges };
}
