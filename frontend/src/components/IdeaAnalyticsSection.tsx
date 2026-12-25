import React from 'react';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ArrowRight, BookOpenCheck, CalendarClock, CopyCheck, Layers, ListOrdered, TrendingUp } from 'lucide-react';
import { BenfordFirstTwoChart } from './BenfordFirstTwoChart';
import type { AuditSummary } from '../types/audit';

interface Props {
  summary: AuditSummary;
  onNavigateInvestigation: (severity?: string, rule?: string) => void;
}

export const IdeaAnalyticsSection: React.FC<Props> = ({ summary, onNavigateInvestigation }) => {
  const strat = summary.stratification || [];
  const aging = summary.aging || [];
  const rsf = summary.rsf_vendors || [];
  const gaps = summary.gaps || [];
  const fuzzy = summary.fuzzy_clusters || [];
  const rarePairs = summary.rare_pairs || [];
  const cutoffTimeline = summary.cutoff_timeline || [];

  return (
    <div className="space-y-6">
      {/* Benford First-Two-Digit Upgrade (10-99) */}
      <BenfordFirstTwoChart
        benfordTwo={summary.benford_first_two}
        onFilterRule={(ruleId) => onNavigateInvestigation('All', ruleId)}
      />

      {/* Amount Stratification & Date Aging */}
      {(strat.length > 0 || aging.length > 0) && (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
          {/* Amount Stratification */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                  <Layers className="h-4 w-4 text-sky-600" />
                  Amount Stratification (IDEA 10)
                </h3>
                <p className="text-xs text-slate-500">Population distribution across monetary bands</p>
              </div>
            </div>

            <div className="mb-4 h-44 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={strat} margin={{ top: 6, right: 12, left: -12, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="band" tick={{ fontSize: 10, fill: '#475569' }} />
                  <YAxis tick={{ fontSize: 11, fill: '#475569' }} />
                  <Tooltip
                    formatter={(val: number, name: string) =>
                      name === 'Total Value ($)' ? `$${val.toLocaleString()}` : val.toLocaleString()
                    }
                    contentStyle={{ fontSize: '12px', borderRadius: '8px' }}
                  />
                  <Bar dataKey="count" name="Transactions" fill="#0f172a" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[10.5px] uppercase text-slate-500">
                  <tr>
                    <th className="px-2.5 py-2">Band</th>
                    <th className="px-2.5 py-2 text-right">Count</th>
                    <th className="px-2.5 py-2 text-right">% Count</th>
                    <th className="px-2.5 py-2 text-right">Total Value</th>
                    <th className="px-2.5 py-2 text-right">% Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono">
                  {strat.map((row) => (
                    <tr key={row.band} className="hover:bg-slate-50">
                      <td className="px-2.5 py-1.5 font-sans font-semibold text-slate-800">{row.band}</td>
                      <td className="px-2.5 py-1.5 text-right">{row.count.toLocaleString()}</td>
                      <td className="px-2.5 py-1.5 text-right text-slate-500">{row.pct_of_count}%</td>
                      <td className="px-2.5 py-1.5 text-right font-semibold">${row.total_value.toLocaleString()}</td>
                      <td className="px-2.5 py-1.5 text-right text-slate-500">{row.pct_of_value}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Date Aging */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                  <CalendarClock className="h-4 w-4 text-indigo-600" />
                  Date Aging Analysis
                </h3>
                <p className="text-xs text-slate-500">
                  Relative to As-Of Date: <span className="font-mono font-semibold">{summary.aging_as_of_date || 'N/A'}</span>
                </p>
              </div>
            </div>

            <div className="mb-4 h-44 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={aging} margin={{ top: 6, right: 12, left: -12, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="bucket" tick={{ fontSize: 10, fill: '#475569' }} />
                  <YAxis tick={{ fontSize: 11, fill: '#475569' }} />
                  <Tooltip
                    formatter={(val: number, name: string) =>
                      name === 'Total Value ($)' ? `$${val.toLocaleString()}` : val.toLocaleString()
                    }
                    contentStyle={{ fontSize: '12px', borderRadius: '8px' }}
                  />
                  <Bar dataKey="count" name="Transactions" fill="#0284c7" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[10.5px] uppercase text-slate-500">
                  <tr>
                    <th className="px-2.5 py-2">Aging Bucket</th>
                    <th className="px-2.5 py-2 text-right">Count</th>
                    <th className="px-2.5 py-2 text-right">% Count</th>
                    <th className="px-2.5 py-2 text-right">Total Value</th>
                    <th className="px-2.5 py-2 text-right">% Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono">
                  {aging.map((row) => (
                    <tr key={row.bucket} className="hover:bg-slate-50">
                      <td className="px-2.5 py-1.5 font-sans font-semibold text-slate-800">{row.bucket}</td>
                      <td className="px-2.5 py-1.5 text-right">{row.count.toLocaleString()}</td>
                      <td className="px-2.5 py-1.5 text-right text-slate-500">{row.pct_of_count}%</td>
                      <td className="px-2.5 py-1.5 text-right font-semibold">${row.total_value.toLocaleString()}</td>
                      <td className="px-2.5 py-1.5 text-right text-slate-500">{row.pct_of_value}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* RSF Leaderboard, Sequence Gap Detection, and Fuzzy Duplicate Pairs */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        {/* Relative Size Factor */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                <TrendingUp className="h-4 w-4 text-rose-600" />
                Relative Size Factor (RSF)
              </h3>
              <p className="text-xs text-slate-500">Vendor Max₁ / Max₂ ratio outliers</p>
            </div>
            {rsf.some((r) => r.flagged) && (
              <button
                type="button"
                onClick={() => onNavigateInvestigation('All', 'RELATIVE_SIZE_FACTOR')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-sky-700 hover:text-sky-900"
              >
                Filter <ArrowRight className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="max-h-64 overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase text-slate-500">
                <tr>
                  <th className="px-2 py-1.5">Vendor</th>
                  <th className="px-2 py-1.5 text-right">Max₁</th>
                  <th className="px-2 py-1.5 text-right">Max₂</th>
                  <th className="px-2 py-1.5 text-right">RSF</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rsf.slice(0, 12).map((v) => (
                  <tr key={v.norm_vendor} className="hover:bg-slate-50">
                    <td className="max-w-[120px] truncate px-2 py-1.5 font-medium text-slate-800" title={v.vendor}>
                      {v.vendor}
                    </td>
                    <td className="px-2 py-1.5 text-right font-mono">${v.max_1.toLocaleString()}</td>
                    <td className="px-2 py-1.5 text-right font-mono text-slate-500">${v.max_2.toLocaleString()}</td>
                    <td className="px-2 py-1.5 text-right">
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-bold ${
                          v.flagged ? 'bg-red-50 text-red-700 ring-1 ring-red-200' : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {v.rsf}x
                      </span>
                    </td>
                  </tr>
                ))}
                {rsf.length === 0 && (
                  <tr>
                    <td colSpan={4} className="py-6 text-center text-slate-400">
                      No multi-transaction vendors found.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Sequence Gap Detection */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                <ListOrdered className="h-4 w-4 text-amber-600" />
                Sequence Gap Detection
              </h3>
              <p className="text-xs text-slate-500">
                Key: <code className="font-mono">{summary.gap_summary?.gap_column || 'invoice_no'}</code> ·{' '}
                {(summary.gap_summary?.total_missing || 0).toLocaleString()} missing IDs
              </p>
            </div>
            {gaps.length > 0 && (
              <button
                type="button"
                onClick={() => onNavigateInvestigation('All', 'GAP_DETECTION')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-sky-700 hover:text-sky-900"
              >
                Filter <ArrowRight className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="max-h-64 space-y-2 overflow-y-auto">
            {gaps.slice(0, 20).map((g, idx) => (
              <div key={idx} className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-mono font-bold text-slate-900">
                    {g.start_gap} – {g.end_gap}
                  </span>
                  <span className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-800">
                    {g.missing_count.toLocaleString()} missing
                  </span>
                </div>
                <div className="mt-1 truncate font-mono text-[10.5px] text-slate-500">
                  {g.prev_key} → {g.next_key}
                </div>
              </div>
            ))}
            {gaps.length === 0 && (
              <div className="py-8 text-center text-xs text-slate-400">No sequence gaps detected.</div>
            )}
          </div>
        </div>

        {/* Fuzzy Duplicate Matches */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                <CopyCheck className="h-4 w-4 text-purple-600" />
                Fuzzy Duplicate Clusters
              </h3>
              <p className="text-xs text-slate-500">Jaro-Winkler &amp; Levenshtein similarity matches</p>
            </div>
            {fuzzy.length > 0 && (
              <button
                type="button"
                onClick={() => onNavigateInvestigation('All', 'FUZZY_DUPLICATE')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-sky-700 hover:text-sky-900"
              >
                Filter <ArrowRight className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="max-h-64 space-y-2 overflow-y-auto">
            {fuzzy.slice(0, 20).map((f, idx) => (
              <div key={idx} className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-mono font-bold text-slate-900">
                    {f.pair_transactions.join(' ↔ ')}
                  </span>
                  <span className="rounded bg-purple-100 px-1.5 py-0.5 font-mono text-[10px] font-bold text-purple-800">
                    {(f.similarity_score * 100).toFixed(1)}% match
                  </span>
                </div>
                <div className="mt-1 truncate text-[11px] text-slate-600">
                  {f.vendors[0]} / {f.vendors[1]}
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                  {f.invoices[0]} vs {f.invoices[1]} · Lev({f.vendor_levenshtein}, {f.invoice_levenshtein})
                </div>
              </div>
            ))}
            {fuzzy.length === 0 && (
              <div className="py-8 text-center text-xs text-slate-400">
                No fuzzy near-duplicates above threshold.
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Journal Entry Insights: Rare Account Pairings & Period-End Cut-Off Timeline */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                <BookOpenCheck className="h-4 w-4 text-rose-600" />
                Journal Entry Insights: Rare Debit/Credit Pairs
              </h3>
              <p className="text-xs text-slate-500">
                Combinations occurring below configured frequency threshold (&lt;0.5% or ≤2 entries)
              </p>
            </div>
            {rarePairs.length > 0 && (
              <button
                type="button"
                onClick={() => onNavigateInvestigation('All', 'RARE_ACCOUNT_PAIR')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-sky-700 hover:text-sky-900"
              >
                Filter <ArrowRight className="h-3 w-3" />
              </button>
            )}
          </div>
          {rarePairs.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50 p-8 text-center text-xs text-slate-400">
              No rare debit/credit account pairs detected (upload debit_account &amp; credit_account columns to activate).
            </div>
          ) : (
            <div className="max-h-60 overflow-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[10.5px] uppercase text-slate-500">
                  <tr>
                    <th className="px-2.5 py-2">Debit Account</th>
                    <th className="px-2.5 py-2">Credit Account</th>
                    <th className="px-2.5 py-2 text-right">Count</th>
                    <th className="px-2.5 py-2 text-right">% Pop</th>
                    <th className="px-2.5 py-2 text-right">Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rarePairs.slice(0, 12).map((rp, i) => (
                    <tr key={`${rp.debit_account}-${rp.credit_account}-${i}`} className="hover:bg-rose-50/40">
                      <td className="px-2.5 py-1.5 font-medium text-slate-900">{rp.debit_account}</td>
                      <td className="px-2.5 py-1.5 font-medium text-slate-700">{rp.credit_account}</td>
                      <td className="px-2.5 py-1.5 text-right font-mono font-bold text-rose-700">{rp.count}</td>
                      <td className="px-2.5 py-1.5 text-right font-mono text-slate-500">{rp.pct}%</td>
                      <td className="px-2.5 py-1.5 text-right font-mono font-semibold">
                        ${rp.total_amount.toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                <CalendarClock className="h-4 w-4 text-amber-600" />
                Period-End Cut-Off Timeline (± Days Around Close)
              </h3>
              <p className="text-xs text-slate-500">
                Amber bars highlight entries posted within the configured fiscal year-end cut-off window
              </p>
            </div>
            {(summary.rule_counts?.PERIOD_END_CUTOFF || 0) > 0 && (
              <button
                type="button"
                onClick={() => onNavigateInvestigation('All', 'PERIOD_END_CUTOFF')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-sky-700 hover:text-sky-900"
              >
                Filter ({summary.rule_counts.PERIOD_END_CUTOFF}) <ArrowRight className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="h-56 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={cutoffTimeline} margin={{ top: 6, right: 12, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#475569' }} />
                <YAxis tick={{ fontSize: 11, fill: '#475569' }} />
                <Tooltip
                  formatter={(val: unknown, name: string) =>
                    name === 'Total Amount' ? `$${Number(val).toLocaleString()}` : Number(val).toLocaleString()
                  }
                  contentStyle={{ fontSize: '12px', borderRadius: '8px' }}
                />
                <Bar dataKey="count" name="Postings" radius={[4, 4, 0, 0]}>
                  {cutoffTimeline.map((pt, index) => (
                    <Cell key={`cell-${index}`} fill={pt.in_cutoff_window ? '#d97706' : '#0f172a'} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
    </div>
  );
};
