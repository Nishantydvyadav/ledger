import React from 'react';
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { BenfordFirstTwoSummary } from '../types/audit';

interface Props {
  benfordTwo?: BenfordFirstTwoSummary;
  onFilterRule?: (ruleId: string) => void;
}

export const BenfordFirstTwoChart: React.FC<Props> = ({ benfordTwo, onFilterRule }) => {
  if (!benfordTwo || !benfordTwo.digits || benfordTwo.digits.length === 0) {
    return null;
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">
            Benford&apos;s Law First-Two Digits (10–99)
          </h3>
          <p className="text-xs text-slate-500">
            Sample N = {benfordTwo.sample_size.toLocaleString()} · P(d) = log₁₀(1 + 1/d) · Spikes Z &gt; 2.58
          </p>
        </div>

        <div className="flex items-center gap-2">
          {benfordTwo.spike_digits.length > 0 && onFilterRule && (
            <button
              type="button"
              onClick={() => onFilterRule('BENFORD_FIRST_TWO')}
              className="rounded-lg bg-red-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-red-700"
            >
              Inspect {benfordTwo.spike_digits.length} Spike Bucket{benfordTwo.spike_digits.length === 1 ? '' : 's'}
            </button>
          )}
          <div
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
              benfordTwo.is_abnormal
                ? 'bg-red-50 text-red-700 ring-1 ring-red-200'
                : 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
            }`}
          >
            {benfordTwo.is_abnormal ? (
              <AlertTriangle className="h-3.5 w-3.5" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5" />
            )}
            {benfordTwo.spike_digits.length > 0
              ? `${benfordTwo.spike_digits.length} Statistically Significant Spike(s)`
              : 'No Significant Spikes'}
          </div>
        </div>
      </div>

      <div className="mb-3 grid grid-cols-1 gap-2 rounded-lg bg-slate-50 p-2.5 text-xs sm:grid-cols-3">
        <div>
          <span className="text-slate-500">Chi-Square (df=89): </span>
          <span
            className={`font-mono font-semibold ${
              benfordTwo.chi_square > benfordTwo.chi_square_critical ? 'text-red-600' : 'text-slate-900'
            }`}
          >
            {benfordTwo.chi_square}
          </span>
          <span className="text-slate-400"> / {benfordTwo.chi_square_critical}</span>
        </div>
        <div>
          <span className="text-slate-500">MAD (90 buckets): </span>
          <span className="font-mono font-semibold text-slate-900">{benfordTwo.mad}</span>
        </div>
        <div className="truncate" title={benfordTwo.spike_digits.join(', ')}>
          <span className="text-slate-500">Spike Digits: </span>
          <span className="font-mono font-semibold text-red-600">
            {benfordTwo.spike_digits.length > 0 ? benfordTwo.spike_digits.join(', ') : 'None'}
          </span>
        </div>
      </div>

      <div className="h-72 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={benfordTwo.digits} margin={{ top: 10, right: 12, left: -12, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis
              dataKey="digits"
              interval={4}
              tick={{ fontSize: 10, fill: '#475569' }}
            />
            <YAxis unit="%" tick={{ fontSize: 11, fill: '#475569' }} />
            <Tooltip
              formatter={(value: number, name: string) => [`${value}%`, name]}
              labelFormatter={(label, payload) => {
                const item = payload?.[0]?.payload as BenfordFirstTwoSummary['digits'][number] | undefined;
                return item
                  ? `Digits ${label} · Count=${item.observed_count} · Z=${item.z_stat}`
                  : `Digits ${label}`;
              }}
              contentStyle={{ fontSize: '12px', borderRadius: '8px', borderColor: '#cbd5e1' }}
            />
            <Legend wrapperStyle={{ fontSize: '12px' }} />
            <Bar dataKey="observed_pct" name="Observed (%)" radius={[2, 2, 0, 0]}>
              {benfordTwo.digits.map((entry) => (
                <Cell key={entry.digits} fill={entry.is_spike ? '#dc2626' : '#334155'} />
              ))}
            </Bar>
            <Line
              type="monotone"
              dataKey="expected_pct"
              name="Benford Expected (%)"
              stroke="#0284c7"
              strokeWidth={2}
              dot={false}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
};
