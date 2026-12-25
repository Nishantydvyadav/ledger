import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  Play,
  RotateCcw,
  Settings2,
  SlidersHorizontal,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import { api } from '../services/api';
import type { Audit, AuditConfig, AuditSimulateResponse } from '../types/audit';

interface Props {
  audit: Audit;
  open: boolean;
  onClose: () => void;
  onAuditUpdated: (updated: Audit) => Promise<void> | void;
}

const formatCompactUsd = (val: number): string => {
  const sign = val < 0 ? '-' : '';
  const abs = Math.abs(val);
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  return `${sign}$${abs.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
};

const formatSignedUsd = (val: number): string => {
  if (Math.abs(val) < 0.01) return '$0';
  return `${val > 0 ? '+' : ''}${formatCompactUsd(val)}`;
};

export const CaatConfigDrawer: React.FC<Props> = ({ audit, open, onClose, onAuditUpdated }) => {
  const baseConfig = useMemo<AuditConfig>(() => {
    const c = (audit.config_json || {}) as Partial<AuditConfig>;
    return {
      approval_threshold: Number(c.approval_threshold ?? 50000),
      split_lower_pct: Number(c.split_lower_pct ?? 0.9),
      split_window_hours: Number(c.split_window_hours ?? 48),
      off_hours_start: Number(c.off_hours_start ?? 21),
      off_hours_end: Number(c.off_hours_end ?? 7),
      flag_weekends: c.flag_weekends ?? true,
      price_variance_tolerance: Number(c.price_variance_tolerance ?? 0.01),
      gap_sequence_column: c.gap_sequence_column ?? 'invoice_no',
      fuzzy_similarity_threshold: Number(c.fuzzy_similarity_threshold ?? 0.88),
      fuzzy_same_amount_only: Boolean(c.fuzzy_same_amount_only),
      stratification_bands: c.stratification_bands ?? [1000, 10000, 50000, 100000],
      aging_as_of_date: c.aging_as_of_date ?? null,
      rsf_threshold: Number(c.rsf_threshold ?? 5.0),
      high_value_percentile: Number(c.high_value_percentile ?? 0.99),
      rare_pair_max_pct: Number(c.rare_pair_max_pct ?? 0.005),
      rare_pair_max_count: Number(c.rare_pair_max_count ?? 2),
      cutoff_days: Number(c.cutoff_days ?? 3),
      fiscal_year_end_month: Number(c.fiscal_year_end_month ?? 12),
    };
  }, [audit.config_json]);

  const toPctDisplay = (p: number) => (p <= 1.0 ? Number((p * 100).toFixed(2)) : Number(p.toFixed(2)));

  const [splitThreshold, setSplitThreshold] = useState<number>(baseConfig.approval_threshold);
  const [priceTolPct, setPriceTolPct] = useState<number>(Number((baseConfig.price_variance_tolerance * 100).toFixed(2)));
  const [hvPercentile, setHvPercentile] = useState<number>(toPctDisplay(baseConfig.high_value_percentile ?? 0.99));
  const [rsfThreshold, setRsfThreshold] = useState<number>(baseConfig.rsf_threshold ?? 5.0);
  const [draft, setDraft] = useState<AuditConfig>(baseConfig);

  const [simResult, setSimResult] = useState<AuditSimulateResponse | null>(null);
  const [simLoading, setSimLoading] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const reqSeqRef = useRef(0);
  const hasTransactions = audit.datasets.some((d) => d.dataset_type === 'transactions');

  // Sync when drawer opens or audit switches
  useEffect(() => {
    setSplitThreshold(baseConfig.approval_threshold);
    setPriceTolPct(Number((baseConfig.price_variance_tolerance * 100).toFixed(2)));
    setHvPercentile(toPctDisplay(baseConfig.high_value_percentile ?? 0.99));
    setRsfThreshold(baseConfig.rsf_threshold ?? 5.0);
    setDraft(baseConfig);
  }, [audit.id, baseConfig, open]);

  // Debounced live DuckDB simulation on slider changes
  useEffect(() => {
    if (!open || !hasTransactions) return;
    const seq = ++reqSeqRef.current;
    const timer = window.setTimeout(async () => {
      setSimLoading(true);
      setSimError(null);
      try {
        const res = await api.simulateAudit(audit.id, {
          split_threshold: splitThreshold,
          split_lower_pct: draft.split_lower_pct,
          split_window_hours: draft.split_window_hours,
          price_tolerance_pct: priceTolPct,
          high_value_percentile: hvPercentile,
          rsf_threshold: rsfThreshold,
          fuzzy_similarity_threshold: draft.fuzzy_similarity_threshold,
          off_hours_start: draft.off_hours_start,
          off_hours_end: draft.off_hours_end,
          flag_weekends: draft.flag_weekends,
        });
        if (seq === reqSeqRef.current) {
          setSimResult(res);
        }
      } catch (err) {
        if (seq === reqSeqRef.current) {
          setSimError(err instanceof Error ? err.message : 'Simulation failed');
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setSimLoading(false);
        }
      }
    }, 160);

    return () => window.clearTimeout(timer);
  }, [
    open,
    hasTransactions,
    audit.id,
    splitThreshold,
    priceTolPct,
    hvPercentile,
    rsfThreshold,
    draft.split_lower_pct,
    draft.split_window_hours,
    draft.fuzzy_similarity_threshold,
    draft.off_hours_start,
    draft.off_hours_end,
    draft.flag_weekends,
  ]);

  if (!open) return null;

  const baseSplit = baseConfig.approval_threshold;
  const basePriceTol = Number((baseConfig.price_variance_tolerance * 100).toFixed(2));
  const baseHvPct = toPctDisplay(baseConfig.high_value_percentile ?? 0.99);
  const baseRsf = baseConfig.rsf_threshold ?? 5.0;

  const isDirty =
    splitThreshold !== baseSplit ||
    priceTolPct !== basePriceTol ||
    hvPercentile !== baseHvPct ||
    rsfThreshold !== baseRsf ||
    draft.split_window_hours !== baseConfig.split_window_hours ||
    draft.off_hours_start !== baseConfig.off_hours_start ||
    draft.off_hours_end !== baseConfig.off_hours_end ||
    draft.gap_sequence_column !== baseConfig.gap_sequence_column ||
    draft.fuzzy_similarity_threshold !== baseConfig.fuzzy_similarity_threshold ||
    draft.fuzzy_same_amount_only !== baseConfig.fuzzy_same_amount_only;

  const handleReset = () => {
    setSplitThreshold(baseSplit);
    setPriceTolPct(basePriceTol);
    setHvPercentile(baseHvPct);
    setRsfThreshold(baseRsf);
    setDraft(baseConfig);
  };

  const handleApplyAndRun = async () => {
    setApplying(true);
    setSimError(null);
    try {
      const updatedConfig: AuditConfig = {
        ...draft,
        approval_threshold: splitThreshold,
        price_variance_tolerance: Number((priceTolPct / 100).toFixed(4)),
        high_value_percentile: Number((hvPercentile / 100).toFixed(4)),
        rsf_threshold: rsfThreshold,
      };
      await api.updateConfig(audit.id, updatedConfig);
      await api.runAnalysis(audit.id);
      const fresh = await api.getAudit(audit.id);
      await onAuditUpdated(fresh);
      onClose();
    } catch (err) {
      setSimError(err instanceof Error ? err.message : 'Failed to apply configuration');
    } finally {
      setApplying(false);
    }
  };

  const base = simResult?.baseline;
  const sim = simResult?.simulated;
  const dlt = simResult?.deltas;

  const changePhrases: string[] = [];
  if (splitThreshold !== baseSplit) {
    changePhrases.push(`Split Threshold ${formatCompactUsd(baseSplit)} → ${formatCompactUsd(splitThreshold)}`);
  }
  if (priceTolPct !== basePriceTol) {
    changePhrases.push(`Price Tol ${basePriceTol}% → ${priceTolPct}%`);
  }
  if (hvPercentile !== baseHvPct) {
    changePhrases.push(`High-Value Cutoff P${baseHvPct} → P${hvPercentile}`);
  }
  if (rsfThreshold !== baseRsf) {
    changePhrases.push(`RSF ${baseRsf}x → ${rsfThreshold}x`);
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-[1px]">
      <div className="flex h-full w-full max-w-2xl flex-col bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-900 px-6 py-4 text-white">
          <div className="flex items-center gap-2.5">
            <SlidersHorizontal className="h-5 w-5 text-sky-400" />
            <div>
              <h2 className="text-sm font-bold tracking-tight">CAATs &amp; Risk Configuration · What-If Simulator</h2>
              <p className="text-[11px] text-slate-300">
                Goal-Seek materiality sensitivity in DuckDB without overwriting the committed audit run
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
            aria-label="Close CAAT configuration drawer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          {!hasTransactions ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-800">
              Upload a Ledger / Vendor Invoices dataset first to run real-time What-If sensitivity simulations.
            </div>
          ) : (
            <>
              {/* Live What-If Delta Callout */}
              <div className="rounded-xl border border-slate-200 bg-gradient-to-br from-slate-900 to-slate-800 p-4 text-white shadow-sm">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-sky-300">
                    <Activity className="h-3.5 w-3.5" />
                    Live DuckDB Sensitivity Impact
                  </div>
                  <div className="flex items-center gap-2 text-[11px] text-slate-300">
                    {simLoading ? (
                      <span className="inline-flex items-center gap-1 text-sky-300">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Simulating...
                      </span>
                    ) : simResult ? (
                      <span className="font-mono text-emerald-300">
                        {simResult.duration_ms} ms · Committed run intact
                      </span>
                    ) : null}
                  </div>
                </div>

                {changePhrases.length > 0 && sim && base && dlt ? (
                  <p className="mt-2 rounded-lg bg-white/10 px-3 py-2 text-xs font-medium text-slate-100">
                    Changing <span className="font-semibold text-sky-300">{changePhrases.join(' & ')}</span>: Exceptions{' '}
                    <span className="font-mono font-bold">
                      {base.exception_count.toLocaleString()} → {sim.exception_count.toLocaleString()}
                    </span>{' '}
                    <span
                      className={`font-mono font-bold ${
                        dlt.exception_delta > 0
                          ? 'text-rose-300'
                          : dlt.exception_delta < 0
                            ? 'text-emerald-300'
                            : 'text-slate-300'
                      }`}
                    >
                      ({dlt.exception_delta >= 0 ? '+' : ''}
                      {dlt.exception_delta_pct}%)
                    </span>
                    , High Risk Exposure{' '}
                    <span
                      className={`font-mono font-bold ${
                        dlt.high_risk_exposure_delta > 0
                          ? 'text-rose-300'
                          : dlt.high_risk_exposure_delta < 0
                            ? 'text-emerald-300'
                            : 'text-slate-300'
                      }`}
                    >
                      {formatSignedUsd(dlt.high_risk_exposure_delta)}
                    </span>
                    .
                  </p>
                ) : (
                  <p className="mt-2 text-xs text-slate-300">
                    Drag any threshold slider below to simulate exception volume and dollar exposure deltas in real time.
                  </p>
                )}

                {sim && base && dlt && (
                  <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    <div className="rounded-lg bg-white/5 p-2.5 ring-1 ring-white/10">
                      <div className="text-[10px] uppercase text-slate-400">Exceptions</div>
                      <div className="mt-1 flex items-baseline gap-1 font-mono text-sm font-bold">
                        <span>{base.exception_count}</span>
                        <ArrowRight className="h-3 w-3 text-slate-400" />
                        <span className="text-sky-300">{sim.exception_count}</span>
                      </div>
                      <div
                        className={`mt-0.5 inline-flex items-center gap-0.5 font-mono text-[10px] ${
                          dlt.exception_delta > 0
                            ? 'text-rose-300'
                            : dlt.exception_delta < 0
                              ? 'text-emerald-300'
                              : 'text-slate-400'
                        }`}
                      >
                        {dlt.exception_delta > 0 ? (
                          <TrendingUp className="h-3 w-3" />
                        ) : dlt.exception_delta < 0 ? (
                          <TrendingDown className="h-3 w-3" />
                        ) : null}
                        {dlt.exception_delta >= 0 ? '+' : ''}
                        {dlt.exception_delta} ({dlt.exception_delta >= 0 ? '+' : ''}
                        {dlt.exception_delta_pct}%)
                      </div>
                    </div>

                    <div className="rounded-lg bg-white/5 p-2.5 ring-1 ring-white/10">
                      <div className="text-[10px] uppercase text-slate-400">High Risk (60-100)</div>
                      <div className="mt-1 flex items-baseline gap-1 font-mono text-sm font-bold">
                        <span>{base.high_risk_count}</span>
                        <ArrowRight className="h-3 w-3 text-slate-400" />
                        <span className="text-rose-300">{sim.high_risk_count}</span>
                      </div>
                      <div className="mt-0.5 font-mono text-[10px] text-slate-300">
                        Delta: {dlt.high_risk_count_delta >= 0 ? '+' : ''}
                        {dlt.high_risk_count_delta}
                      </div>
                    </div>

                    <div className="rounded-lg bg-white/5 p-2.5 ring-1 ring-white/10">
                      <div className="text-[10px] uppercase text-slate-400">High Risk Exposure</div>
                      <div className="mt-1 font-mono text-sm font-bold text-amber-300">
                        {formatCompactUsd(sim.high_risk_exposure)}
                      </div>
                      <div
                        className={`mt-0.5 font-mono text-[10px] ${
                          dlt.high_risk_exposure_delta > 0
                            ? 'text-rose-300'
                            : dlt.high_risk_exposure_delta < 0
                              ? 'text-emerald-300'
                              : 'text-slate-400'
                        }`}
                      >
                        {formatSignedUsd(dlt.high_risk_exposure_delta)} vs baseline
                      </div>
                    </div>

                    <div className="rounded-lg bg-white/5 p-2.5 ring-1 ring-white/10">
                      <div className="text-[10px] uppercase text-slate-400">3-Way / RSF Hits</div>
                      <div className="mt-1 font-mono text-sm font-bold text-emerald-300">
                        {sim.three_way_discrepancy_count} / {sim.rsf_flagged_vendors}
                      </div>
                      <div className="mt-0.5 font-mono text-[10px] text-slate-300">
                        Δ {dlt.three_way_delta >= 0 ? '+' : ''}
                        {dlt.three_way_delta} TWM · {dlt.rsf_vendor_delta >= 0 ? '+' : ''}
                        {dlt.rsf_vendor_delta} RSF
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {simError && (
                <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>{simError}</span>
                </div>
              )}

              {/* What-If Interactive Range Sliders */}
              <div className="space-y-4 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                    What-If Materiality &amp; Threshold Sliders
                  </h3>
                  <button
                    onClick={handleReset}
                    disabled={!isDirty}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Reset Baseline
                  </button>
                </div>

                {/* Slider 1: Split Approval Threshold */}
                <div className="rounded-lg border border-slate-200 bg-white p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-800">Split Transaction Approval Threshold</span>
                    <span className="font-mono font-bold text-slate-900">
                      ${splitThreshold.toLocaleString()}
                      {splitThreshold !== baseSplit && (
                        <span className="ml-1.5 text-[11px] font-normal text-slate-500">
                          (Base: ${baseSplit.toLocaleString()})
                        </span>
                      )}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={5000}
                    max={250000}
                    step={1000}
                    value={Math.min(250000, Math.max(5000, splitThreshold))}
                    onChange={(e) => setSplitThreshold(Number(e.target.value))}
                    className="mt-2 h-2 w-full cursor-pointer accent-slate-900"
                  />
                  <div className="mt-1 flex justify-between font-mono text-[10px] text-slate-400">
                    <span>$5,000</span>
                    <span>$25,000</span>
                    <span>$50,000</span>
                    <span>$125,000</span>
                    <span>$250,000</span>
                  </div>
                </div>

                {/* Slider 2: 3-Way Price Tolerance */}
                <div className="rounded-lg border border-slate-200 bg-white p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-800">3-Way Match Price Variance Tolerance</span>
                    <span className="font-mono font-bold text-slate-900">
                      {priceTolPct.toFixed(2)}%
                      {priceTolPct !== basePriceTol && (
                        <span className="ml-1.5 text-[11px] font-normal text-slate-500">
                          (Base: {basePriceTol.toFixed(2)}%)
                        </span>
                      )}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={10}
                    step={0.25}
                    value={Math.min(10, Math.max(0, priceTolPct))}
                    onChange={(e) => setPriceTolPct(Number(e.target.value))}
                    className="mt-2 h-2 w-full cursor-pointer accent-slate-900"
                  />
                  <div className="mt-1 flex justify-between font-mono text-[10px] text-slate-400">
                    <span>0.0% (Strict)</span>
                    <span>1.0%</span>
                    <span>2.5%</span>
                    <span>5.0%</span>
                    <span>10.0%</span>
                  </div>
                </div>

                {/* Slider 3: High-Value Outlier Percentile */}
                <div className="rounded-lg border border-slate-200 bg-white p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-800">High-Value Outlier Percentile Cutoff</span>
                    <span className="font-mono font-bold text-slate-900">
                      P{hvPercentile}
                      {sim ? ` (${formatCompactUsd(sim.p_threshold_value)})` : ''}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={90}
                    max={99.9}
                    step={0.5}
                    value={Math.min(99.9, Math.max(90, hvPercentile))}
                    onChange={(e) => setHvPercentile(Number(e.target.value))}
                    className="mt-2 h-2 w-full cursor-pointer accent-slate-900"
                  />
                  <div className="mt-1 flex justify-between font-mono text-[10px] text-slate-400">
                    <span>P90 (Top 10%)</span>
                    <span>P95</span>
                    <span>P98</span>
                    <span>P99</span>
                    <span>P99.9</span>
                  </div>
                </div>

                {/* Slider 4: RSF Threshold */}
                <div className="rounded-lg border border-slate-200 bg-white p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-800">Relative Size Factor (RSF) Multiplier</span>
                    <span className="font-mono font-bold text-slate-900">
                      {rsfThreshold.toFixed(1)}x
                      {rsfThreshold !== baseRsf && (
                        <span className="ml-1.5 text-[11px] font-normal text-slate-500">
                          (Base: {baseRsf.toFixed(1)}x)
                        </span>
                      )}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={1.5}
                    max={20}
                    step={0.5}
                    value={Math.min(20, Math.max(1.5, rsfThreshold))}
                    onChange={(e) => setRsfThreshold(Number(e.target.value))}
                    className="mt-2 h-2 w-full cursor-pointer accent-slate-900"
                  />
                  <div className="mt-1 flex justify-between font-mono text-[10px] text-slate-400">
                    <span>1.5x</span>
                    <span>5.0x (Default)</span>
                    <span>10.0x</span>
                    <span>15.0x</span>
                    <span>20.0x</span>
                  </div>
                </div>
              </div>

              {/* Rule Breakdown Comparison */}
              {sim && base && (
                <div className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-600">
                    Simulated Rule Counts vs Committed Run
                  </div>
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    {Array.from(
                      new Set([...Object.keys(base.rule_counts || {}), ...Object.keys(sim.rule_counts || {})]),
                    ).map((ruleId) => {
                      const bCnt = base.rule_counts?.[ruleId] ?? 0;
                      const sCnt = sim.rule_counts?.[ruleId] ?? 0;
                      const diff = sCnt - bCnt;
                      return (
                        <div
                          key={ruleId}
                          className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-700"
                        >
                          <span className="font-semibold text-slate-900">{ruleId}:</span> {bCnt} → {sCnt}
                          {diff !== 0 && (
                            <span className={`ml-1 font-bold ${diff > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                              ({diff > 0 ? `+${diff}` : diff})
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Collapsible Advanced Config */}
              <div className="rounded-xl border border-slate-200 bg-white">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="flex w-full items-center justify-between px-4 py-3 text-left text-xs font-semibold text-slate-800 hover:bg-slate-50"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Settings2 className="h-3.5 w-3.5 text-slate-500" />
                    Additional Rule &amp; IDEA 10 Parameters
                  </span>
                  <span className="text-[11px] text-slate-500">{showAdvanced ? 'Hide' : 'Expand'}</span>
                </button>
                {showAdvanced && (
                  <div className="grid grid-cols-2 gap-3 border-t border-slate-200 p-4 text-xs">
                    <div>
                      <label className="block text-slate-600">Split Window (hrs)</label>
                      <input
                        type="number"
                        value={draft.split_window_hours}
                        onChange={(e) => setDraft({ ...draft, split_window_hours: Number(e.target.value) })}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600">Fuzzy Similarity Threshold</label>
                      <input
                        type="number"
                        step="0.02"
                        min={0.5}
                        max={1}
                        value={draft.fuzzy_similarity_threshold ?? 0.88}
                        onChange={(e) => setDraft({ ...draft, fuzzy_similarity_threshold: Number(e.target.value) })}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600">Off-Hours Start (0-23)</label>
                      <input
                        type="number"
                        min={0}
                        max={23}
                        value={draft.off_hours_start}
                        onChange={(e) => setDraft({ ...draft, off_hours_start: Number(e.target.value) })}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600">Off-Hours End (0-23)</label>
                      <input
                        type="number"
                        min={0}
                        max={23}
                        value={draft.off_hours_end}
                        onChange={(e) => setDraft({ ...draft, off_hours_end: Number(e.target.value) })}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600">Gap Sequence Column</label>
                      <input
                        type="text"
                        value={draft.gap_sequence_column ?? 'invoice_no'}
                        onChange={(e) => setDraft({ ...draft, gap_sequence_column: e.target.value })}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600">Aging As-Of Date</label>
                      <input
                        type="date"
                        value={draft.aging_as_of_date || ''}
                        onChange={(e) => setDraft({ ...draft, aging_as_of_date: e.target.value || null })}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600">JE Rare Pair Max %</label>
                      <input
                        type="number"
                        step="0.1"
                        min={0.1}
                        max={25}
                        value={Number(((draft.rare_pair_max_pct ?? 0.005) * 100).toFixed(2))}
                        onChange={(e) =>
                          setDraft({ ...draft, rare_pair_max_pct: Math.max(0.0005, Number(e.target.value) / 100) })
                        }
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600">JE Rare Pair Max Count</label>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        value={draft.rare_pair_max_count ?? 2}
                        onChange={(e) => setDraft({ ...draft, rare_pair_max_count: Number(e.target.value) })}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600">Period-End Cut-Off Days (±N)</label>
                      <input
                        type="number"
                        min={1}
                        max={31}
                        value={draft.cutoff_days ?? 3}
                        onChange={(e) => setDraft({ ...draft, cutoff_days: Number(e.target.value) })}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600">Fiscal Year-End Month (1–12)</label>
                      <input
                        type="number"
                        min={1}
                        max={12}
                        value={draft.fiscal_year_end_month ?? 12}
                        onChange={(e) => setDraft({ ...draft, fiscal_year_end_month: Number(e.target.value) })}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-6 py-3.5">
          <div className="flex items-center gap-1.5 text-[11px] text-slate-600">
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
            <span>Simulation never modifies committed audit runs.</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              Close
            </button>
            <button
              onClick={handleApplyAndRun}
              disabled={applying || !hasTransactions}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              {applying ? 'Re-Running Committed CAATs...' : 'Apply & Re-Run Committed CAATs'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
