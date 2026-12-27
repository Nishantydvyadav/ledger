import { randomUUID } from "node:crypto";
import type { AuditRecord, DatasetRecord } from "../core/rbac.js";
import { db, parseBoolCol, parseJsonCol, toIsoStr } from "../db/client.js";
import { loadTabularFromPath } from "./ingestion.js";
import { buildNormalizedRows, parseTimestamp } from "./normalizer.js";

const DUE_DATE_COL_RE = /(due|maturity|payment_due|settlement).*date|due_dt/i;

const FEATURE_LABELS: Record<string, string> = {
  amount: "Transaction Amount",
  log_amount: "Log-Scaled Amount Magnitude",
  day_of_week: "Posting Day of Week",
  hour_of_day: "Posting Hour of Day",
  days_to_due_date: "Days to Due / Period-End Cutoff",
  vendor_frequency: "Vendor Transaction Frequency",
};

function findDueDateColumn(columns: string[]): string | null {
  return columns.find((col) => DUE_DATE_COL_RE.test(col)) ?? null;
}

function daysToMonthEnd(dt: Date): number {
  const yr = dt.getUTCFullYear();
  const mon = dt.getUTCMonth();
  const lastDay = new Date(Date.UTC(yr, mon + 1, 0));
  const curDay = new Date(Date.UTC(yr, mon, dt.getUTCDate()));
  return Math.round((lastDay.getTime() - curDay.getTime()) / 86_400_000);
}

// Deterministic Mulberry32 PRNG seeded with 42
function createSeededRng(seed: number) {
  let a = seed >>> 0;
  return {
    nextFloat(): number {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    nextInt(maxExclusive: number): number {
      return Math.floor(this.nextFloat() * maxExclusive);
    },
    uniform(min: number, max: number): number {
      return min + this.nextFloat() * (max - min);
    },
    sampleIndices(nTotal: number, size: number): number[] {
      const idx = Array.from({ length: nTotal }, (_, i) => i);
      for (let i = 0; i < size; i++) {
        const j = i + this.nextInt(nTotal - i);
        const tmp = idx[i];
        idx[i] = idx[j];
        idx[j] = tmp;
      }
      return idx.slice(0, size);
    },
  };
}

function cFactor(n: number): number {
  if (n > 2) {
    return 2.0 * (Math.log(n - 1.0) + 0.5772156649) - (2.0 * (n - 1.0)) / n;
  }
  if (n === 2) return 1.0;
  return 0.0;
}

function buildAndScoreItree(
  xSub: number[][],
  xEval: number[][],
  heightLimit: number,
  rng: ReturnType<typeof createSeededRng>
): number[] {
  const lengths = new Array<number>(xEval.length).fill(0);
  const dims = xSub[0]?.length ?? 0;

  function recurse(subPts: number[][], evalIdx: number[], depth: number) {
    if (evalIdx.length === 0) return;
    const nSub = subPts.length;
    if (depth >= heightLimit || nSub <= 1 || dims === 0) {
      const val = depth + cFactor(nSub);
      for (const ei of evalIdx) lengths[ei] = val;
      return;
    }

    const validCols: number[] = [];
    const colMins: number[] = [];
    const colMaxs: number[] = [];
    for (let c = 0; c < dims; c++) {
      let mn = Infinity;
      let mx = -Infinity;
      for (const p of subPts) {
        if (p[c] < mn) mn = p[c];
        if (p[c] > mx) mx = p[c];
      }
      colMins[c] = mn;
      colMaxs[c] = mx;
      if (mx - mn > 1e-12) validCols.push(c);
    }

    if (validCols.length === 0) {
      const val = depth + cFactor(nSub);
      for (const ei of evalIdx) lengths[ei] = val;
      return;
    }

    const col = validCols[rng.nextInt(validCols.length)];
    const minV = colMins[col];
    const maxV = colMaxs[col];
    if (maxV <= minV) {
      const val = depth + cFactor(nSub);
      for (const ei of evalIdx) lengths[ei] = val;
      return;
    }

    const splitVal = rng.uniform(minV, maxV);
    const leftPts: number[][] = [];
    const rightPts: number[][] = [];
    for (const p of subPts) {
      if (p[col] < splitVal) leftPts.push(p);
      else rightPts.push(p);
    }
    if (leftPts.length === 0 || rightPts.length === 0) {
      const val = depth + cFactor(nSub);
      for (const ei of evalIdx) lengths[ei] = val;
      return;
    }

    const leftEval: number[] = [];
    const rightEval: number[] = [];
    for (const ei of evalIdx) {
      if (xEval[ei][col] < splitVal) leftEval.push(ei);
      else rightEval.push(ei);
    }
    recurse(leftPts, leftEval, depth + 1);
    recurse(rightPts, rightEval, depth + 1);
  }

  recurse(xSub, Array.from({ length: xEval.length }, (_, i) => i), 0);
  return lengths;
}

function runIsolationForest(
  xScaled: number[][],
  contamination: number,
  nEstimators = 200,
  randomState = 42
): { preds: number[]; rawScores: number[] } {
  const nRows = xScaled.length;
  if (nRows === 0) return { preds: [], rawScores: [] };
  if (nRows === 1) return { preds: [1], rawScores: [0.0] };

  const rng = createSeededRng(randomState);
  const maxSamples = Math.min(256, nRows);
  const heightLimit = Math.max(1, Math.ceil(Math.log2(Math.max(maxSamples, 2))));
  const cPsi = Math.max(cFactor(maxSamples), 1e-6);

  const totalPaths = new Array<number>(nRows).fill(0);
  for (let t = 0; t < nEstimators; t++) {
    const sampleIdx = rng.sampleIndices(nRows, maxSamples);
    const xSub = sampleIdx.map((idx) => xScaled[idx]);
    const treeLengths = buildAndScoreItree(xSub, xScaled, heightLimit, rng);
    for (let i = 0; i < nRows; i++) totalPaths[i] += treeLengths[i];
  }

  const sVals = totalPaths.map((tp) => Math.pow(2.0, -(tp / nEstimators) / cPsi));
  const contam = Math.min(Math.max(Number(contamination), 1e-4), 0.5);

  const sortedS = [...sVals].sort((a, b) => a - b);
  const pos = (1.0 - contam) * (sortedS.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sortedS.length - 1);
  const frac = pos - lo;
  const threshold = sortedS[lo] * (1.0 - frac) + sortedS[hi] * frac;

  const rawScores = sVals.map((s) => threshold - s);
  const preds = rawScores.map((r) => (r < 0.0 ? -1 : 1));
  return { preds, rawScores };
}

export async function runIsolationForestAnomalies(
  audit: AuditRecord,
  dataset: DatasetRecord,
  contamination = 0.02
): Promise<Record<string, any>> {
  const loaded = loadTabularFromPath(dataset.file_path);
  const mapping: Record<string, string | null> =
    dataset.confirmed_mapping_json && Object.keys(dataset.confirmed_mapping_json).length > 0
      ? dataset.confirmed_mapping_json
      : Object.fromEntries(
          Object.entries(dataset.inferred_mapping_json || {}).map(([k, v]: [string, any]) => [
            k,
            v?.source_column ?? null,
          ])
        );

  const normRows = buildNormalizedRows(loaded.rows, mapping, "TX");
  if (normRows.length === 0) {
    throw new Error("Selected dataset contains 0 rows.");
  }

  const dueCol = findDueDateColumn(loaded.columns);
  const vendorCounts = new Map<string, number>();
  for (const r of normRows) {
    const k = (r.norm_vendor || r.vendor_name || r.vendor_id || "unknown").toLowerCase();
    vendorCounts.set(k, (vendorCounts.get(k) || 0) + 1);
  }

  const xRaw: number[][] = [];
  const interpDicts: Array<Record<string, number>> = [];
  const metaRows: Array<{
    row_index: number;
    transaction_id: string;
    tx_date: string | null;
    vendor_name: string | null;
    amount: number;
  }> = [];

  for (let i = 0; i < normRows.length; i++) {
    const r = normRows[i];
    const raw = loaded.rows[i] || {};
    const amt = Number(r.amount || 0.0);
    const absAmt = Math.abs(amt);
    const logAmt = amt < 0 ? -Math.log1p(absAmt) : Math.log1p(absAmt);

    let dt = r.tx_timestamp;
    if (!dt) {
      dt = parseTimestamp(r.tx_date_str).ts || new Date(Date.UTC(2025, 0, 15, 12, 0));
    }
    // Python weekday: 0=Mon..6=Sun (JS getUTCDay: 0=Sun..6=Sat -> (d+6)%7)
    const dow = (dt.getUTCDay() + 6) % 7;
    const hour = dt.getUTCHours() + dt.getUTCMinutes() / 60.0;

    const dowSin = Math.sin((2.0 * Math.PI * dow) / 7.0);
    const dowCos = Math.cos((2.0 * Math.PI * dow) / 7.0);
    const hrSin = Math.sin((2.0 * Math.PI * hour) / 24.0);
    const hrCos = Math.cos((2.0 * Math.PI * hour) / 24.0);

    let daysToDue = daysToMonthEnd(dt);
    if (dueCol && raw[dueCol] != null) {
      const dueDt = parseTimestamp(raw[dueCol]).ts;
      if (dueDt) {
        const curDay = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
        const dueDay = Date.UTC(dueDt.getUTCFullYear(), dueDt.getUTCMonth(), dueDt.getUTCDate());
        daysToDue = Math.round((dueDay - curDay) / 86_400_000);
      }
    }

    const vKey = (r.norm_vendor || r.vendor_name || r.vendor_id || "unknown").toLowerCase();
    const vFreq = vendorCounts.get(vKey) || 1;

    xRaw.push([amt, logAmt, dowSin, dowCos, hrSin, hrCos, daysToDue, vFreq]);
    interpDicts.push({
      amount: Math.round(amt * 100) / 100,
      log_amount: Math.round(logAmt * 10000) / 10000,
      day_of_week: Math.round(dow * 10) / 10,
      hour_of_day: Math.round(hour * 100) / 100,
      days_to_due_date: Math.round(daysToDue * 10) / 10,
      vendor_frequency: vFreq,
    });
    metaRows.push({
      row_index: r.row_index,
      transaction_id: r.transaction_id,
      tx_date: r.tx_date_str || null,
      vendor_name: r.vendor_name || r.vendor_id || null,
      amount: amt,
    });
  }

  // Z-score standardize
  const nRows = metaRows.length;
  const dims = 8;
  const means = new Array<number>(dims).fill(0);
  const stds = new Array<number>(dims).fill(0);
  for (let j = 0; j < dims; j++) {
    let sum = 0;
    for (let i = 0; i < nRows; i++) sum += xRaw[i][j];
    means[j] = sum / nRows;
    let sq = 0;
    for (let i = 0; i < nRows; i++) sq += Math.pow(xRaw[i][j] - means[j], 2);
    const s = Math.sqrt(sq / nRows);
    stds[j] = s < 1e-12 ? 1.0 : s;
  }
  const xScaled = xRaw.map((vec) => vec.map((v, j) => (v - means[j]) / stds[j]));

  const { preds, rawScores } = runIsolationForest(xScaled, contamination, 200, 42);
  const minS = Math.min(...rawScores);
  const maxS = Math.max(...rawScores);
  const normScores = rawScores.map((rs) =>
    maxS > minS ? ((maxS - rs) / (maxS - minS)) * 100.0 : 50.0
  );

  // Lookup deterministic CAAT flags
  const tfRows = await db.queryAll(
    "SELECT row_index, transaction_id, triggered_rules_json FROM transaction_findings WHERE audit_id = ? AND dataset_id = ?",
    [audit.id, dataset.id]
  );
  const caatByRowIdx = new Map<number, string[]>();
  const caatByTxId = new Map<string, string[]>();
  for (const r of tfRows) {
    const rules = parseJsonCol<string[]>(r.triggered_rules_json, []);
    caatByRowIdx.set(Number(r.row_index), rules);
    caatByTxId.set(String(r.transaction_id), rules);
  }

  const interpKeys = Object.keys(FEATURE_LABELS);
  const popMeans = new Array<number>(interpKeys.length).fill(0);
  const popStds = new Array<number>(interpKeys.length).fill(1);
  for (let j = 0; j < interpKeys.length; j++) {
    const k = interpKeys[j];
    const mean = interpDicts.reduce((acc, d) => acc + d[k], 0) / nRows;
    popMeans[j] = mean;
    const sd = Math.sqrt(
      interpDicts.reduce((acc, d) => acc + Math.pow(d[k] - mean, 2), 0) / nRows
    );
    popStds[j] = sd < 1e-6 ? 1.0 : sd;
  }

  await db.execute(
    "DELETE FROM ml_anomaly_signals WHERE audit_id = ? AND dataset_id = ?",
    [audit.id, dataset.id]
  );

  const nowIso = new Date().toISOString();
  const outliersToSave: Array<Record<string, any>> = [];
  const scatterOutliers: Array<Record<string, any>> = [];
  const scatterNormals: Array<Record<string, any>> = [];
  let novelMlOnly = 0;
  let overlapCaat = 0;

  for (let i = 0; i < nRows; i++) {
    const m = metaRows[i];
    const score = Math.round(normScores[i] * 100) / 100;
    const rawDec = Math.round(rawScores[i] * 100000) / 100000;
    let rules = caatByRowIdx.get(m.row_index) ?? caatByTxId.get(m.transaction_id) ?? [];
    const isCaat = rules.length > 0;
    const isOutlier = preds[i] === -1;

    if (isOutlier) {
      if (isCaat) overlapCaat++;
      else novelMlOnly++;

      const contribs = interpKeys.map((k, j) => {
        const val = interpDicts[i][k];
        const z = (val - popMeans[j]) / popStds[j];
        return {
          feature: k,
          label: FEATURE_LABELS[k] || k,
          value: val,
          population_mean: Math.round(popMeans[j] * 100) / 100,
          z_score: Math.round(z * 100) / 100,
          abs_z: Math.abs(z),
        };
      });
      contribs.sort((a, b) => b.abs_z - a.abs_z);
      const topDrivers = contribs.slice(0, 3).map(({ abs_z: _az, ...rest }) => rest);

      const driverPhrases = topDrivers
        .filter((d) => Math.abs(d.z_score) >= 0.8)
        .map((d) => `${d.label}=${d.value} (z=${d.z_score >= 0 ? "+" : ""}${d.z_score.toFixed(1)})`);
      const explanation =
        driverPhrases.length > 0
          ? "Isolation Forest flagged multi-dimensional outlier driven by " + driverPhrases.join("; ")
          : "Isolation Forest isolated this record via combined multivariate feature rarity.";

      const sigId = randomUUID();
      outliersToSave.push({
        id: sigId,
        audit_id: audit.id,
        dataset_id: dataset.id,
        row_index: m.row_index,
        transaction_id: m.transaction_id,
        tx_date: m.tx_date,
        vendor_name: m.vendor_name,
        amount: Math.round(m.amount * 100) / 100,
        anomaly_score: score,
        raw_decision_score: rawDec,
        is_deterministic_exception: isCaat,
        deterministic_rules_json: rules,
        features_json: interpDicts[i],
        feature_contributions_json: topDrivers,
        explanation,
        contamination,
        created_at: nowIso,
      });
      scatterOutliers.push({
        transaction_id: m.transaction_id,
        amount: Math.round(m.amount * 100) / 100,
        anomaly_score: score,
        is_outlier: true,
        is_deterministic_exception: isCaat,
        vendor_name: m.vendor_name,
      });
    } else if (scatterNormals.length < 350) {
      scatterNormals.push({
        transaction_id: m.transaction_id,
        amount: Math.round(m.amount * 100) / 100,
        anomaly_score: score,
        is_outlier: false,
        is_deterministic_exception: isCaat,
        vendor_name: m.vendor_name,
      });
    }
  }

  for (const s of outliersToSave) {
    await db.execute(
      `INSERT INTO ml_anomaly_signals (
        id, audit_id, dataset_id, row_index, transaction_id, tx_date, vendor_name,
        amount, anomaly_score, raw_decision_score, is_deterministic_exception,
        deterministic_rules_json, features_json, feature_contributions_json,
        explanation, contamination, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        s.id,
        s.audit_id,
        s.dataset_id,
        s.row_index,
        s.transaction_id,
        s.tx_date,
        s.vendor_name,
        s.amount,
        s.anomaly_score,
        s.raw_decision_score,
        s.is_deterministic_exception,
        s.deterministic_rules_json,
        s.features_json,
        s.feature_contributions_json,
        s.explanation,
        s.contamination,
        s.created_at,
      ]
    );
  }

  const orderedSignals = [...outliersToSave].sort((a, b) => b.anomaly_score - a.anomaly_score);
  return {
    audit_id: audit.id,
    dataset_id: dataset.id,
    dataset_name: dataset.filename,
    contamination,
    total_evaluated: nRows,
    flagged_count: orderedSignals.length,
    novel_ml_only_count: novelMlOnly,
    overlap_with_caat_count: overlapCaat,
    signals: orderedSignals,
    scatter_points: [...scatterOutliers, ...scatterNormals],
  };
}

export async function getSavedMlAnomalies(
  audit: AuditRecord,
  dataset: DatasetRecord
): Promise<Record<string, any> | null> {
  const rows = await db.queryAll(
    `SELECT * FROM ml_anomaly_signals
     WHERE audit_id = ? AND dataset_id = ?
     ORDER BY anomaly_score DESC`,
    [audit.id, dataset.id]
  );
  if (rows.length === 0) return null;

  const signals = rows.map((r) => ({
    id: String(r.id),
    audit_id: String(r.audit_id),
    dataset_id: String(r.dataset_id),
    row_index: Number(r.row_index),
    transaction_id: String(r.transaction_id),
    tx_date: r.tx_date ? String(r.tx_date) : null,
    vendor_name: r.vendor_name ? String(r.vendor_name) : null,
    amount: Number(r.amount),
    anomaly_score: Number(r.anomaly_score),
    raw_decision_score: Number(r.raw_decision_score),
    is_deterministic_exception: parseBoolCol(r.is_deterministic_exception),
    deterministic_rules_json: parseJsonCol<string[]>(r.deterministic_rules_json, []),
    features_json: parseJsonCol<Record<string, any>>(r.features_json, {}),
    feature_contributions_json: parseJsonCol<Array<Record<string, any>>>(r.feature_contributions_json, []),
    explanation: String(r.explanation || ""),
    contamination: Number(r.contamination),
    created_at: toIsoStr(r.created_at) || new Date().toISOString(),
  }));

  const novel = signals.filter((s) => !s.is_deterministic_exception).length;
  return {
    audit_id: audit.id,
    dataset_id: dataset.id,
    dataset_name: dataset.filename,
    contamination: signals[0].contamination,
    total_evaluated: dataset.row_count,
    flagged_count: signals.length,
    novel_ml_only_count: novel,
    overlap_with_caat_count: signals.length - novel,
    signals,
    scatter_points: signals.map((s) => ({
      transaction_id: s.transaction_id,
      amount: s.amount,
      anomaly_score: s.anomaly_score,
      is_outlier: true,
      is_deterministic_exception: s.is_deterministic_exception,
      vendor_name: s.vendor_name,
    })),
  };
}
