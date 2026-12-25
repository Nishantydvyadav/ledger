import React, { useEffect, useState } from 'react';
import { Calculator, CheckCircle2, Lock, X } from 'lucide-react';
import { api } from '../services/api';
import type { MaterialityBenchmark, MaterialityConfig } from '../types/audit';

export interface MaterialityBadgeInfo {
  label: string;
  tier: 'overall' | 'performance' | 'trivial';
  className: string;
}

export function getMaterialityBadge(
  amount: number,
  materiality: MaterialityConfig | null | undefined,
): MaterialityBadgeInfo | null {
  if (!materiality) return null;
  const absVal = Math.abs(Number(amount || 0));
  if (absVal >= materiality.overall_materiality) {
    return {
      label: 'Above Overall Materiality',
      tier: 'overall',
      className: 'bg-rose-100 text-rose-800 ring-1 ring-rose-300',
    };
  }
  if (absVal >= materiality.performance_materiality) {
    return {
      label: 'Above Performance Materiality',
      tier: 'performance',
      className: 'bg-amber-100 text-amber-800 ring-1 ring-amber-300',
    };
  }
  if (absVal <= materiality.clearly_trivial_threshold) {
    return {
      label: 'Clearly Trivial',
      tier: 'trivial',
      className: 'bg-slate-100 text-slate-600 ring-1 ring-slate-200',
    };
  }
  return null;
}

interface Props {
  auditId: string;
  auditName: string;
  locked?: boolean;
  open: boolean;
  initialConfig?: MaterialityConfig | null;
  onClose: () => void;
  onSaved: (cfg: MaterialityConfig) => void;
}

export const MaterialityModal: React.FC<Props> = ({
  auditId,
  auditName,
  locked = false,
  open,
  initialConfig,
  onClose,
  onSaved,
}) => {
  const [benchmarkType, setBenchmarkType] = useState<MaterialityBenchmark>('REVENUE');
  const [benchmarkAmount, setBenchmarkAmount] = useState<number>(10000000);
  const [overallPct, setOverallPct] = useState<number>(1.0);
  const [performancePct, setPerformancePct] = useState<number>(75.0);
  const [trivialPct, setTrivialPct] = useState<number>(5.0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSavedNotice(null);
    const applyCfg = (cfg: MaterialityConfig) => {
      setBenchmarkType(cfg.benchmark_type);
      setBenchmarkAmount(cfg.benchmark_amount);
      setOverallPct(cfg.overall_pct);
      setPerformancePct(cfg.performance_pct);
      setTrivialPct(cfg.trivial_pct);
    };
    if (initialConfig) {
      applyCfg(initialConfig);
    } else {
      api.getMateriality(auditId).then(applyCfg).catch(() => {});
    }
  }, [open, auditId, initialConfig]);

  if (!open) return null;

  const overallMat = Math.round(benchmarkAmount * (overallPct / 100) * 100) / 100;
  const perfMat = Math.round(overallMat * (performancePct / 100) * 100) / 100;
  const trivialThresh = Math.round(overallMat * (trivialPct / 100) * 100) / 100;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (locked) return;
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const saved = await api.updateMateriality(auditId, {
        benchmark_type: benchmarkType,
        benchmark_amount: benchmarkAmount,
        overall_pct: overallPct,
        performance_pct: performancePct,
        trivial_pct: trivialPct,
      });
      onSaved(saved);
      setSavedNotice('Materiality thresholds saved and applied to Exception Explorer & Executive Analytics.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save materiality thresholds');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[1px]">
      <div className="w-full max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-900 px-6 py-4 text-white">
          <div className="flex items-center gap-2.5">
            <Calculator className="h-5 w-5 text-sky-400" />
            <div>
              <h3 className="text-sm font-bold">ISA 320 Materiality Calculator</h3>
              <p className="text-[11px] text-slate-300">{auditName} · Real-Time Benchmark &amp; Thresholds</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="space-y-5 p-6 text-xs">
          {locked && (
            <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-900">
              <Lock className="h-4 w-4 text-emerald-700" />
              <span>Engagement is Finalized &amp; Locked. Thresholds are read-only.</span>
            </div>
          )}
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">{error}</div>
          )}
          {savedNotice && (
            <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-800">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              <span>{savedNotice}</span>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block font-semibold text-slate-700">Financial Benchmark</label>
              <select
                value={benchmarkType}
                disabled={locked}
                onChange={(e) => setBenchmarkType(e.target.value as MaterialityBenchmark)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-900 disabled:bg-slate-50"
              >
                <option value="REVENUE">Total Revenue</option>
                <option value="TOTAL_ASSETS">Total Assets</option>
                <option value="NET_PROFIT">Net Profit Before Tax</option>
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700">Benchmark Amount ($)</label>
              <input
                type="number"
                min={1}
                step="any"
                disabled={locked}
                value={benchmarkAmount}
                onChange={(e) => setBenchmarkAmount(Math.max(0, Number(e.target.value)))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 disabled:bg-slate-50"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="block font-semibold text-slate-700">Overall % of Benchmark</label>
              <input
                type="number"
                min={0.05}
                max={50}
                step={0.05}
                disabled={locked}
                value={overallPct}
                onChange={(e) => setOverallPct(Math.max(0.01, Number(e.target.value)))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700">Performance % of Overall</label>
              <input
                type="number"
                min={1}
                max={100}
                step={1}
                disabled={locked}
                value={performancePct}
                onChange={(e) => setPerformancePct(Math.max(1, Number(e.target.value)))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs disabled:bg-slate-50"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700">Clearly Trivial % of Overall</label>
              <input
                type="number"
                min={0}
                max={50}
                step={0.5}
                disabled={locked}
                value={trivialPct}
                onChange={(e) => setTrivialPct(Math.max(0, Number(e.target.value)))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs disabled:bg-slate-50"
              />
            </div>
          </div>

          {/* Live Calculated Output Cards */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-rose-200 bg-rose-50/60 p-3.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-rose-700">Overall Materiality</div>
              <div className="mt-1 font-mono text-lg font-bold text-rose-950">
                ${overallMat.toLocaleString(undefined, { maximumFractionDigits: 2 })}
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-rose-700">
                {benchmarkType.replace('_', ' ')} × {overallPct}%
              </div>
            </div>
            <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-amber-800">
                Performance Materiality
              </div>
              <div className="mt-1 font-mono text-lg font-bold text-amber-950">
                ${perfMat.toLocaleString(undefined, { maximumFractionDigits: 2 })}
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-amber-800">Overall × {performancePct}%</div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-600">
                Clearly Trivial Threshold
              </div>
              <div className="mt-1 font-mono text-lg font-bold text-slate-900">
                ${trivialThresh.toLocaleString(undefined, { maximumFractionDigits: 2 })}
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-slate-500">Overall × {trivialPct}%</div>
            </div>
          </div>

          <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Close
            </button>
            {!locked && (
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {saving ? 'Saving...' : 'Save Materiality Thresholds'}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};
