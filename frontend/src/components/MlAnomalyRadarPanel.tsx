import React, { useEffect, useMemo, useState } from 'react';
import {
  CartesianGrid,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from 'recharts';
import { Brain, Cpu, Info, Play, ShieldCheck, Sparkles } from 'lucide-react';
import { api } from '../services/api';
import type { Dataset, MlAnomaliesResponse } from '../types/audit';

interface Props {
  auditId: string;
  datasets: Dataset[];
  selectedDatasetId: string;
  onSelectDataset: (id: string) => void;
}

export const MlAnomalyRadarPanel: React.FC<Props> = ({
  auditId,
  datasets,
  selectedDatasetId,
  onSelectDataset,
}) => {
  const activeDsId = selectedDatasetId || datasets[0]?.id || '';
  const [contamination, setContamination] = useState<number>(0.02);
  const [novelOnly, setNovelOnly] = useState<boolean>(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<MlAnomaliesResponse | null>(null);

  useEffect(() => {
    if (!activeDsId) return;
    setError(null);
    api
      .getMlAnomalies(auditId, activeDsId)
      .then((res) => setData(res))
      .catch(() => setData(null));
  }, [auditId, activeDsId]);

  const handleRunScan = async () => {
    if (!activeDsId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.runMlAnomalies(auditId, activeDsId, contamination);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ML anomaly scan failed');
    } finally {
      setLoading(false);
    }
  };

  const visibleSignals = useMemo(() => {
    if (!data) return [];
    return novelOnly ? data.signals.filter((s) => !s.is_deterministic_exception) : data.signals;
  }, [data, novelOnly]);

  const scatterGroups = useMemo(() => {
    const pts = data?.scatter_points || [];
    return {
      normal: pts.filter((p) => !p.is_ml_outlier),
      overlap: pts.filter((p) => p.is_ml_outlier && p.is_deterministic_exception),
      novel: pts.filter((p) => p.is_ml_outlier && !p.is_deterministic_exception),
    };
  }, [data]);

  return (
    <div className="space-y-4">
      {/* Control Header */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Brain className="h-4 w-4 text-purple-600" />
              <h3 className="text-sm font-bold text-slate-900">ML Anomaly Radar (Isolation Forest)</h3>
              <span className="rounded-full bg-purple-50 px-2 py-0.5 text-[10px] font-semibold text-purple-700 ring-1 ring-purple-200">
                Supplemental Statistical Signal · Isolated from CAAT Scores
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              Unsupervised multi-dimensional outlier clustering across amount magnitude, cyclical posting time, period-end cutoff, and vendor frequency.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <select
              value={activeDsId}
              onChange={(e) => onSelectDataset(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700"
            >
              {datasets.map((ds) => (
                <option key={ds.id} value={ds.id}>
                  {ds.filename}
                </option>
              ))}
            </select>

            <label className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
              <span>Top Outliers:</span>
              <select
                value={contamination}
                onChange={(e) => setContamination(Number(e.target.value))}
                className="bg-transparent font-mono font-semibold text-slate-900 focus:outline-none"
              >
                <option value={0.01}>1%</option>
                <option value={0.02}>2% (Default)</option>
                <option value={0.05}>5%</option>
                <option value={0.1}>10%</option>
              </select>
            </label>

            <button
              type="button"
              onClick={handleRunScan}
              disabled={loading || !activeDsId}
              className="inline-flex items-center gap-1.5 rounded-lg bg-purple-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-purple-700 disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              {loading ? 'Scoring Population...' : 'Run Isolation Forest'}
            </button>
          </div>
        </div>

        <div className="mt-3 flex items-center gap-2 rounded-lg border border-purple-100 bg-purple-50/70 px-3 py-2 text-[11px] text-purple-900">
          <Info className="h-3.5 w-3.5 shrink-0 text-purple-600" />
          <span>
            <strong>Explainability Guardrail:</strong> ML Supplemental Signals are stored in a dedicated table and never alter deterministic CAAT composite risk scores (0–100).
          </span>
        </div>

        {error && (
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>
        )}
      </div>

      {!data ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <Cpu className="mx-auto h-9 w-9 text-purple-400" />
          <h4 className="mt-3 text-sm font-semibold text-slate-900">Run Unsupervised ML Outlier Detection</h4>
          <p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
            Click <strong>Run Isolation Forest</strong> to surface subtle multi-feature anomalies that did not trigger rigid rule thresholds.
          </p>
        </div>
      ) : (
        <>
          {/* Summary Stats */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
              <div className="text-[11px] font-medium text-slate-500">Population Scored</div>
              <div className="mt-1 font-mono text-xl font-bold text-slate-900">
                {data.stats.total_rows.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
              <div className="text-[11px] font-medium text-slate-500">ML Outliers ({(data.stats.contamination * 100).toFixed(0)}%)</div>
              <div className="mt-1 font-mono text-xl font-bold text-slate-900">
                {data.stats.flagged_count.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl border border-purple-200 bg-purple-50/60 p-3.5 shadow-sm">
              <div className="text-[11px] font-semibold text-purple-700">Novel ML-Only (No CAAT Rule)</div>
              <div className="mt-1 font-mono text-xl font-bold text-purple-900">
                {data.stats.novel_ml_only_count.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3.5 shadow-sm">
              <div className="text-[11px] font-semibold text-amber-800">Also Flagged by CAAT Rules</div>
              <div className="mt-1 font-mono text-xl font-bold text-amber-900">
                {data.stats.overlap_caat_count.toLocaleString()}
              </div>
            </div>
          </div>

          {/* Scatter Plot: Amount vs Anomaly Score */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-bold uppercase tracking-wide text-slate-700">
                  Outlier Cluster Separation (Amount vs. ML Anomaly Score)
                </h4>
                <p className="text-[11px] text-slate-500">
                  Higher Anomaly Score (0–100) indicates shorter isolation path depth across feature space.
                </p>
              </div>
              <div className="flex items-center gap-3 text-[11px]">
                <span className="inline-flex items-center gap-1.5 text-slate-600">
                  <span className="h-2.5 w-2.5 rounded-full bg-slate-300" /> Normal Baseline
                </span>
                <span className="inline-flex items-center gap-1.5 font-medium text-amber-700">
                  <span className="h-2.5 w-2.5 rounded-full bg-amber-500" /> Overlap CAAT
                </span>
                <span className="inline-flex items-center gap-1.5 font-semibold text-purple-700">
                  <span className="h-2.5 w-2.5 rounded-full bg-purple-600" /> Novel ML-Only Outlier
                </span>
              </div>
            </div>

            <div className="mt-4 h-72 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <ScatterChart margin={{ top: 10, right: 20, bottom: 16, left: 10 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis
                    type="number"
                    dataKey="amount"
                    name="Amount"
                    tickFormatter={(v) => `$${Number(v).toLocaleString()}`}
                    tick={{ fontSize: 11, fill: '#64748b' }}
                  />
                  <YAxis
                    type="number"
                    dataKey="anomaly_score"
                    name="ML Score"
                    domain={[0, 100]}
                    tick={{ fontSize: 11, fill: '#64748b' }}
                  />
                  <ZAxis range={[45, 90]} />
                  <Tooltip
                    cursor={{ strokeDasharray: '3 3' }}
                    formatter={(val: unknown, name: string) =>
                      name === 'Amount' ? `$${Number(val).toLocaleString()}` : `${Number(val).toFixed(1)} / 100`
                    }
                    labelFormatter={(_, payload) => {
                      const pt = payload?.[0]?.payload;
                      return pt ? `${pt.transaction_id} · ${pt.vendor_name || 'Unknown Vendor'}` : '';
                    }}
                  />
                  <Scatter name="Normal" data={scatterGroups.normal} fill="#cbd5e1" fillOpacity={0.6} />
                  <Scatter name="Overlap CAAT" data={scatterGroups.overlap} fill="#f59e0b" />
                  <Scatter name="Novel ML-Only" data={scatterGroups.novel} fill="#9333ea" />
                </ScatterChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Flagged Records List with Feature Contributions */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-purple-600" />
                <h4 className="text-xs font-bold uppercase tracking-wide text-slate-800">
                  Flagged ML Supplemental Signals ({visibleSignals.length})
                </h4>
              </div>
              <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setNovelOnly(true)}
                  className={`rounded-md px-2.5 py-1 font-semibold ${
                    novelOnly ? 'bg-white text-purple-800 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  Novel ML-Only ({data.stats.novel_ml_only_count})
                </button>
                <button
                  type="button"
                  onClick={() => setNovelOnly(false)}
                  className={`rounded-md px-2.5 py-1 font-semibold ${
                    !novelOnly ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  All ML Outliers ({data.stats.flagged_count})
                </button>
              </div>
            </div>

            <div className="mt-4 space-y-3">
              {visibleSignals.length === 0 ? (
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-6 text-center text-xs text-slate-500">
                  No records match the selected ML filter. Toggle to &quot;All ML Outliers&quot; or adjust contamination %.
                </div>
              ) : (
                visibleSignals.map((sig) => (
                  <div
                    key={sig.id}
                    className={`rounded-xl border p-4 ${
                      sig.is_deterministic_exception
                        ? 'border-amber-200 bg-amber-50/30'
                        : 'border-purple-200 bg-purple-50/30'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-bold text-slate-900">{sig.transaction_id}</span>
                        <span className="text-xs font-medium text-slate-700">{sig.vendor_name || 'Unknown Vendor'}</span>
                        <span className="font-mono text-xs font-semibold text-slate-900">
                          ${sig.amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                        {sig.tx_date && (
                          <span className="font-mono text-[11px] text-slate-500">{sig.tx_date}</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {sig.is_deterministic_exception ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                            <ShieldCheck className="h-3 w-3" />
                            Also CAAT: {sig.deterministic_rules.join(', ')}
                          </span>
                        ) : (
                          <span className="rounded-full bg-purple-100 px-2 py-0.5 text-[10px] font-bold text-purple-800">
                            ML-Only Signal (Missed by Rigid Rules)
                          </span>
                        )}
                        <span className="rounded-lg bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-bold text-purple-300">
                          ML Score {sig.anomaly_score.toFixed(1)}
                        </span>
                      </div>
                    </div>

                    <p className="mt-2 text-xs text-slate-600">{sig.explanation}</p>

                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {sig.feature_contributions.map((fc) => (
                        <div
                          key={fc.feature}
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px]"
                        >
                          <span className="font-semibold text-slate-800">{fc.label}:</span>{' '}
                          <span className="font-mono text-slate-700">{fc.value}</span>{' '}
                          <span
                            className={`font-mono font-semibold ${
                              Math.abs(fc.z_score) >= 2 ? 'text-purple-700' : 'text-slate-500'
                            }`}
                          >
                            (z={fc.z_score > 0 ? `+${fc.z_score}` : fc.z_score})
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};
