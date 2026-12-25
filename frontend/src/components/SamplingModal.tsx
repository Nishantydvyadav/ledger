import React, { useEffect, useState } from 'react';
import { Calculator, Dices, Download, Play, ShieldCheck, X } from 'lucide-react';
import { api } from '../services/api';
import type { Dataset, SampleResult } from '../types/audit';

interface Props {
  auditId: string;
  dataset: Dataset | null;
  onClose: () => void;
  onSampleGenerated?: (result: SampleResult) => void;
}

export const SamplingModal: React.FC<Props> = ({ auditId, dataset, onClose, onSampleGenerated }) => {
  const [method, setMethod] = useState<'random' | 'stratified' | 'mus'>('mus');
  const [confidenceLevel, setConfidenceLevel] = useState<number>(95);
  const [tolerableMisstatement, setTolerableMisstatement] = useState<string>('50000');
  const [sampleSize, setSampleSize] = useState<number>(30);
  const [perStratumCount, setPerStratumCount] = useState<number>(8);
  const [randomSeed, setRandomSeed] = useState<number>(() => Math.floor(100000 + Math.random() * 899999));

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SampleResult | null>(null);

  useEffect(() => {
    setResult(null);
    setError(null);
  }, [dataset?.id]);

  if (!dataset) return null;

  const randomizeSeed = () => {
    setRandomSeed(Math.floor(100000 + Math.random() * 899999));
  };

  // AICPA / IDEA Poisson reliability factor helper for MUS
  const reliabilityFactor = confidenceLevel >= 99 ? 4.61 : confidenceLevel >= 95 ? 3.0 : 2.31;

  const handleGenerate = async () => {
    setRunning(true);
    setError(null);
    try {
      const tol = tolerableMisstatement ? Number(tolerableMisstatement) : null;
      const res = await api.sampleDataset(dataset.id, {
        method,
        sample_size: sampleSize,
        per_stratum_count: perStratumCount,
        stratification_bands: [1000, 10000, 50000, 100000],
        random_seed: randomSeed,
        confidence_level: confidenceLevel,
        tolerable_misstatement: tol,
      });
      setResult(res);
      onSampleGenerated?.(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sampling failed');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-900 px-6 py-4 text-white">
          <div>
            <h3 className="flex items-center gap-2 text-base font-bold">
              <Calculator className="h-4 w-4 text-sky-400" />
              Statistical Audit Sampling (Random · Stratified · MUS)
            </h3>
            <p className="mt-0.5 text-xs text-slate-300">
              Source: <span className="font-mono font-semibold">{dataset.filename}</span> ({dataset.row_count.toLocaleString()} rows) · Reproducible &amp; logged to <code className="text-sky-300">audit_runs</code>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {error}
            </div>
          )}

          {/* Method Tabs */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {[
              { id: 'mus', title: 'Monetary Unit Sampling (MUS)', desc: 'Systematic dollar-unit interval selection' },
              { id: 'stratified', title: 'Stratified Random', desc: 'Sample N items across each amount stratum' },
              { id: 'random', title: 'Simple Random', desc: 'Uniform random selection with seed' },
            ].map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setMethod(m.id as 'random' | 'stratified' | 'mus')}
                className={`rounded-xl border p-3 text-left transition-colors ${
                  method === m.id
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-200 bg-slate-50 text-slate-800 hover:border-slate-300'
                }`}
              >
                <div className="text-xs font-bold">{m.title}</div>
                <div className={`mt-0.5 text-[11px] ${method === m.id ? 'text-slate-300' : 'text-slate-500'}`}>
                  {m.desc}
                </div>
              </button>
            ))}
          </div>

          {/* Parameters Grid */}
          <div className="grid grid-cols-1 gap-4 rounded-xl border border-slate-200 bg-slate-50 p-4 sm:grid-cols-4">
            <div>
              <label className="block text-xs font-medium text-slate-600">Confidence Level (%)</label>
              <select
                value={confidenceLevel}
                onChange={(e) => setConfidenceLevel(Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs text-slate-900"
              >
                <option value={90}>90% (R = 2.31)</option>
                <option value={95}>95% (R = 3.00)</option>
                <option value={99}>99% (R = 4.61)</option>
              </select>
            </div>

            {method === 'stratified' ? (
              <div>
                <label className="block text-xs font-medium text-slate-600">Items Per Amount Band</label>
                <input
                  type="number"
                  min={1}
                  max={5000}
                  value={perStratumCount}
                  onChange={(e) => setPerStratumCount(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs text-slate-900"
                />
              </div>
            ) : (
              <div>
                <label className="block text-xs font-medium text-slate-600">Sample Size (n)</label>
                <input
                  type="number"
                  min={1}
                  max={50000}
                  value={sampleSize}
                  onChange={(e) => setSampleSize(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs text-slate-900"
                />
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-600">Tolerable Misstatement ($)</label>
              <input
                type="number"
                value={tolerableMisstatement}
                onChange={(e) => setTolerableMisstatement(e.target.value)}
                placeholder="Optional"
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs text-slate-900"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600">Reproducible Seed</label>
              <div className="mt-1 flex gap-1.5">
                <input
                  type="number"
                  value={randomSeed}
                  onChange={(e) => setRandomSeed(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                />
                <button
                  type="button"
                  onClick={randomizeSeed}
                  title="Generate new random seed"
                  className="rounded-lg border border-slate-300 bg-white px-2 text-slate-600 hover:bg-slate-100"
                >
                  <Dices className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {method === 'mus' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3.5 py-2 text-xs text-sky-900">
              <span>
                Reliability Factor at {confidenceLevel}% confidence: <strong className="font-mono">{reliabilityFactor}</strong> ·
                MUS Interval = <code className="font-mono">Total Value / n</code>
              </span>
              <button
                type="button"
                onClick={handleGenerate}
                disabled={running}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                {running ? 'Sampling...' : 'Generate Sample'}
              </button>
            </div>
          )}

          {method !== 'mus' && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleGenerate}
                disabled={running}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                {running ? 'Sampling...' : 'Generate Reproducible Sample'}
              </button>
            </div>
          )}

          {/* Sample Output */}
          {result && (
            <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-200">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    Persisted Seed: <code className="font-mono font-bold">{result.random_seed}</code>
                  </span>
                  <span className="font-mono text-xs text-slate-600">
                    Run ID: {result.run_id.slice(0, 8)}...
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    api.downloadFile(
                      api.sampleCsvExportUrl(auditId, result.run_id),
                      `LedgerPulse_sample_seed_${result.random_seed}.csv`,
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-sky-700"
                >
                  <Download className="h-3.5 w-3.5" />
                  Export Sample Schedule (CSV)
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-lg bg-slate-50 p-3 text-xs">
                  <div className="text-slate-500">Sampled Items</div>
                  <div className="mt-1 font-mono text-lg font-bold text-slate-900">
                    {result.sample_count.toLocaleString()}
                  </div>
                </div>
                <div className="rounded-lg bg-slate-50 p-3 text-xs">
                  <div className="text-slate-500">Sampled Value</div>
                  <div className="mt-1 font-mono text-lg font-bold text-slate-900">
                    ${result.sampled_value.toLocaleString()}
                  </div>
                </div>
                <div className="rounded-lg bg-slate-50 p-3 text-xs">
                  <div className="text-slate-500">Value Coverage</div>
                  <div className="mt-1 font-mono text-lg font-bold text-sky-700">{result.coverage_pct}%</div>
                </div>
                <div className="rounded-lg bg-slate-50 p-3 text-xs">
                  <div className="text-slate-500">
                    {result.sampling_interval ? 'MUS Interval' : 'Population'}
                  </div>
                  <div className="mt-1 font-mono text-lg font-bold text-slate-900">
                    {result.sampling_interval
                      ? `$${result.sampling_interval.toLocaleString()}`
                      : result.total_population.toLocaleString()}
                  </div>
                </div>
              </div>

              {result.strata_summary.length > 0 && (
                <div className="overflow-x-auto rounded-lg border border-slate-200">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 text-[10.5px] uppercase text-slate-500">
                      <tr>
                        <th className="px-3 py-1.5">Stratum</th>
                        <th className="px-3 py-1.5 text-right">Population</th>
                        <th className="px-3 py-1.5 text-right">Sampled</th>
                        <th className="px-3 py-1.5 text-right">Sampled Value</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono">
                      {result.strata_summary.map((s) => (
                        <tr key={s.stratum}>
                          <td className="px-3 py-1.5 font-sans font-semibold">{s.stratum}</td>
                          <td className="px-3 py-1.5 text-right">{s.population_count.toLocaleString()}</td>
                          <td className="px-3 py-1.5 text-right font-bold">{s.sampled_count.toLocaleString()}</td>
                          <td className="px-3 py-1.5 text-right">${s.sampled_value.toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="max-h-60 overflow-auto rounded-lg border border-slate-200">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-slate-100 text-[10.5px] uppercase text-slate-600">
                    <tr>
                      <th className="px-3 py-2">Tx ID</th>
                      <th className="px-3 py-2">Date</th>
                      <th className="px-3 py-2">Vendor</th>
                      <th className="px-3 py-2 text-right">Amount</th>
                      <th className="px-3 py-2">Stratum / Hits</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {result.sampled_rows.slice(0, 100).map((r) => (
                      <tr key={r.row_index} className="hover:bg-slate-50">
                        <td className="px-3 py-1.5 font-mono font-semibold text-slate-900">{r.transaction_id}</td>
                        <td className="px-3 py-1.5 font-mono text-slate-600">{String(r.date || '—').slice(0, 10)}</td>
                        <td className="max-w-[200px] truncate px-3 py-1.5 text-slate-800">{r.vendor || '—'}</td>
                        <td className="px-3 py-1.5 text-right font-mono font-semibold">${r.amount.toLocaleString()}</td>
                        <td className="px-3 py-1.5 text-slate-600">
                          {r.stratum} {r.selection_count > 1 ? `(${r.selection_count}x)` : ''}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
