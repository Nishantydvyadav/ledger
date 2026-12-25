import React, { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ArrowDownUp, ArrowLeftRight, Play, TrendingDown, TrendingUp } from 'lucide-react';
import { api } from '../services/api';
import type { Dataset, YoyClassification, YoyCompareResponse } from '../types/audit';

interface Props {
  auditId: string;
  datasets: Dataset[];
}

const CLS_BADGE: Record<YoyClassification, { label: string; className: string }> = {
  NEW_VENDOR: { label: 'New Vendor', className: 'bg-purple-100 text-purple-800' },
  SPIKE: { label: 'Spike (>+30%)', className: 'bg-rose-100 text-rose-800' },
  DROP: { label: 'Drop (<-30%)', className: 'bg-amber-100 text-amber-800' },
  MISSING_RECURRING: { label: 'Missing Recurring', className: 'bg-sky-100 text-sky-800' },
  STABLE: { label: 'Stable', className: 'bg-slate-100 text-slate-600' },
};

export const YoyComparePanel: React.FC<Props> = ({ auditId, datasets }) => {
  const [priorDsId, setPriorDsId] = useState<string>(datasets[1]?.id || datasets[0]?.id || '');
  const [currDsId, setCurrDsId] = useState<string>(datasets[0]?.id || '');
  const [groupBy, setGroupBy] = useState<'vendor_name' | 'gl_account'>('vendor_name');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<YoyCompareResponse | null>(null);
  const [clsFilter, setClsFilter] = useState<'ALL' | YoyClassification>('ALL');
  const [sortCol, setSortCol] = useState<'abs_variance' | 'prior_total' | 'current_total' | 'pct_variance'>('abs_variance');
  const [sortAsc, setSortAsc] = useState(false);

  const handleRunCompare = async () => {
    if (!priorDsId || !currDsId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.compareYoy(auditId, priorDsId, currDsId, groupBy);
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'YoY comparison failed');
    } finally {
      setLoading(false);
    }
  };

  const filteredRows = useMemo(() => {
    if (!result) return [];
    const base = clsFilter === 'ALL' ? result.rows : result.rows.filter((r) => r.classification === clsFilter);
    return [...base].sort((a, b) => {
      const va = sortCol === 'abs_variance' ? Math.abs(a.abs_variance) : Number(a[sortCol] ?? 0);
      const vb = sortCol === 'abs_variance' ? Math.abs(b.abs_variance) : Number(b[sortCol] ?? 0);
      return sortAsc ? va - vb : vb - va;
    });
  }, [result, clsFilter, sortCol, sortAsc]);

  const toggleSort = (col: typeof sortCol) => {
    if (sortCol === col) setSortAsc((s) => !s);
    else {
      setSortCol(col);
      setSortAsc(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ArrowLeftRight className="h-4 w-4 text-sky-600" />
              <h3 className="text-sm font-bold text-slate-900">Year-over-Year (YoY) Multi-Period Comparison</h3>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              DuckDB FULL OUTER JOIN across Prior and Current period datasets classifying Spikes (&gt;+30%), Drops (&lt;-30%), New Vendors, and Missing Recurring items.
            </p>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-end gap-3">
          <div className="min-w-[200px] flex-1">
            <label className="block text-[11px] font-semibold text-slate-600">Prior Period Dataset (e.g., FY 2024)</label>
            <select
              value={priorDsId}
              onChange={(e) => setPriorDsId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              {datasets.map((ds) => (
                <option key={ds.id} value={ds.id}>
                  {ds.filename} ({ds.row_count.toLocaleString()} rows)
                </option>
              ))}
            </select>
          </div>

          <div className="min-w-[200px] flex-1">
            <label className="block text-[11px] font-semibold text-slate-600">Current Period Dataset (e.g., FY 2025)</label>
            <select
              value={currDsId}
              onChange={(e) => setCurrDsId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              {datasets.map((ds) => (
                <option key={ds.id} value={ds.id}>
                  {ds.filename} ({ds.row_count.toLocaleString()} rows)
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-600">Group By</label>
            <select
              value={groupBy}
              onChange={(e) => setGroupBy(e.target.value as 'vendor_name' | 'gl_account')}
              className="mt-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              <option value="vendor_name">Vendor Name</option>
              <option value="gl_account">GL Account</option>
            </select>
          </div>

          <button
            type="button"
            onClick={handleRunCompare}
            disabled={loading || !priorDsId || !currDsId}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5" />
            {loading ? 'Comparing Periods...' : 'Run YoY Comparison'}
          </button>
        </div>

        {error && (
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>
        )}
      </div>

      {result && (
        <>
          {/* Side-by-side KPIs */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
              <div className="text-[11px] text-slate-500">Prior Period Total</div>
              <div className="mt-1 font-mono text-lg font-bold text-slate-900">
                ${result.summary.prior_grand_total.toLocaleString(undefined, { maximumFractionDigits: 0 })}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
              <div className="text-[11px] text-slate-500">Current Period Total</div>
              <div className="mt-1 font-mono text-lg font-bold text-slate-900">
                ${result.summary.current_grand_total.toLocaleString(undefined, { maximumFractionDigits: 0 })}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span>Net YoY Variance</span>
                {result.summary.net_variance >= 0 ? (
                  <TrendingUp className="h-3.5 w-3.5 text-rose-500" />
                ) : (
                  <TrendingDown className="h-3.5 w-3.5 text-emerald-500" />
                )}
              </div>
              <div
                className={`mt-1 font-mono text-lg font-bold ${
                  result.summary.net_variance >= 0 ? 'text-rose-600' : 'text-emerald-700'
                }`}
              >
                {result.summary.net_variance >= 0 ? '+' : ''}$
                {result.summary.net_variance.toLocaleString(undefined, { maximumFractionDigits: 0 })}
              </div>
              {result.summary.net_pct_variance !== null && (
                <div className="font-mono text-[10px] text-slate-500">
                  ({result.summary.net_pct_variance > 0 ? '+' : ''}
                  {result.summary.net_pct_variance}%)
                </div>
              )}
            </div>
            <div className="rounded-xl border border-purple-200 bg-purple-50/50 p-3.5 shadow-sm">
              <div className="text-[11px] font-semibold text-purple-800">New / Missing Recurring</div>
              <div className="mt-1 font-mono text-lg font-bold text-purple-950">
                {result.summary.new_vendors_count} / {result.summary.missing_recurring_count}
              </div>
            </div>
            <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-3.5 shadow-sm">
              <div className="text-[11px] font-semibold text-rose-800">Spikes / Drops (&gt;30%)</div>
              <div className="mt-1 font-mono text-lg font-bold text-rose-950">
                {result.summary.spikes_count} / {result.summary.drops_count}
              </div>
            </div>
          </div>

          {/* Top 10 Grouped Bar Chart */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h4 className="text-xs font-bold uppercase tracking-wide text-slate-700">
              Top 10 Entities — Prior vs. Current Spend
            </h4>
            <div className="mt-3 h-72 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={result.top_10_chart} margin={{ top: 10, right: 20, left: 10, bottom: 30 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis
                    dataKey="entity_name"
                    tick={{ fontSize: 10, fill: '#475569' }}
                    interval={0}
                    angle={-15}
                    textAnchor="end"
                  />
                  <YAxis tickFormatter={(v) => `$${Number(v).toLocaleString()}`} tick={{ fontSize: 10, fill: '#475569' }} />
                  <Tooltip formatter={(val: unknown) => `$${Number(val).toLocaleString()}`} />
                  <Legend wrapperStyle={{ fontSize: '11px' }} />
                  <Bar dataKey="prior_total" name="Prior Period" fill="#94a3b8" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="current_total" name="Current Period" fill="#0f172a" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Variance Filter Chips + Sortable Table */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {(
                  [
                    { key: 'ALL', label: `All (${result.rows.length})` },
                    { key: 'NEW_VENDOR', label: `New Vendors (${result.summary.new_vendors_count})` },
                    { key: 'SPIKE', label: `Spikes (${result.summary.spikes_count})` },
                    { key: 'DROP', label: `Drops (${result.summary.drops_count})` },
                    { key: 'MISSING_RECURRING', label: `Missing Recurring (${result.summary.missing_recurring_count})` },
                  ] as const
                ).map((chip) => (
                  <button
                    key={chip.key}
                    type="button"
                    onClick={() => setClsFilter(chip.key)}
                    className={`rounded-full px-3 py-1 font-semibold transition-colors ${
                      clsFilter === chip.key
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="max-h-96 overflow-auto">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 border-b border-slate-200 bg-slate-50 text-[11px] uppercase text-slate-500">
                  <tr>
                    <th className="px-3 py-2">{result.group_by === 'gl_account' ? 'GL Account' : 'Vendor'}</th>
                    <th
                      onClick={() => toggleSort('prior_total')}
                      className="cursor-pointer px-3 py-2 text-right hover:text-slate-900"
                    >
                      <span className="inline-flex items-center gap-1">
                        Prior Total <ArrowDownUp className="h-3 w-3" />
                      </span>
                    </th>
                    <th
                      onClick={() => toggleSort('current_total')}
                      className="cursor-pointer px-3 py-2 text-right hover:text-slate-900"
                    >
                      <span className="inline-flex items-center gap-1">
                        Current Total <ArrowDownUp className="h-3 w-3" />
                      </span>
                    </th>
                    <th
                      onClick={() => toggleSort('abs_variance')}
                      className="cursor-pointer px-3 py-2 text-right hover:text-slate-900"
                    >
                      <span className="inline-flex items-center gap-1">
                        Abs Variance <ArrowDownUp className="h-3 w-3" />
                      </span>
                    </th>
                    <th
                      onClick={() => toggleSort('pct_variance')}
                      className="cursor-pointer px-3 py-2 text-right hover:text-slate-900"
                    >
                      <span className="inline-flex items-center gap-1">
                        % Variance <ArrowDownUp className="h-3 w-3" />
                      </span>
                    </th>
                    <th className="px-3 py-2">Classification</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredRows.map((row) => {
                    const badge = CLS_BADGE[row.classification];
                    return (
                      <tr key={row.norm_key} className="hover:bg-slate-50">
                        <td className="px-3 py-2 font-medium text-slate-900">{row.entity_name}</td>
                        <td className="px-3 py-2 text-right font-mono text-slate-700">
                          ${row.prior_total.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-slate-900">
                          ${row.current_total.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                        </td>
                        <td
                          className={`px-3 py-2 text-right font-mono font-semibold ${
                            row.abs_variance >= 0 ? 'text-rose-600' : 'text-emerald-700'
                          }`}
                        >
                          {row.abs_variance >= 0 ? '+' : ''}$
                          {row.abs_variance.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-slate-700">
                          {row.pct_variance !== null
                            ? `${row.pct_variance > 0 ? '+' : ''}${row.pct_variance}%`
                            : 'N/A'}
                        </td>
                        <td className="px-3 py-2">
                          <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badge.className}`}>
                            {badge.label}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
