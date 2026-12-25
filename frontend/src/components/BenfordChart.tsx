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
import type { BenfordSummary } from '../types/audit';

interface Props {
  benford?: BenfordSummary;
}

export const BenfordChart: React.FC<Props> = ({ benford }) => {
  if (!benford || !benford.digits || benford.digits.length === 0) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h3 className="text-sm font-semibold text-slate-900">Benford&apos;s Law 1st-Digit Analysis</h3>
        <p className="mt-8 text-center text-sm text-slate-400">Run analysis to compute Benford digit distribution.</p>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Benford&apos;s Law 1st-Digit Distribution</h3>
          <p className="text-xs text-slate-500">
            Sample N = {benford.sample_size.toLocaleString()} (|Amount| ≥ $10) · P(d) = log₁₀(1 + 1/d)
          </p>
        </div>
        <div
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
            benford.is_abnormal
              ? 'bg-red-50 text-red-700 ring-1 ring-red-200'
              : 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
          }`}
        >
          {benford.is_abnormal ? <AlertTriangle className="h-3.5 w-3.5" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
          {benford.conformity_status}
        </div>
      </div>

      <div className="mb-3 grid grid-cols-3 gap-2 rounded-lg bg-slate-50 p-2.5 text-xs">
        <div>
          <span className="text-slate-500">Chi-Square (χ²): </span>
          <span className={`font-mono font-semibold ${benford.chi_square > benford.chi_square_critical ? 'text-red-600' : 'text-slate-900'}`}>
            {benford.chi_square}
          </span>
          <span className="text-slate-400"> / {benford.chi_square_critical}</span>
        </div>
        <div>
          <span className="text-slate-500">MAD: </span>
          <span className={`font-mono font-semibold ${benford.mad > benford.mad_threshold ? 'text-red-600' : 'text-slate-900'}`}>
            {benford.mad}
          </span>
          <span className="text-slate-400"> / {benford.mad_threshold}</span>
        </div>
        <div>
          <span className="text-slate-500">Spike Digits: </span>
          <span className="font-mono font-semibold text-slate-900">
            {benford.anomalous_digits.length > 0 ? benford.anomalous_digits.join(', ') : 'None'}
          </span>
        </div>
      </div>

      <div className="h-64 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={benford.digits} margin={{ top: 10, right: 12, left: -12, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="digit" tick={{ fontSize: 12, fill: '#475569' }} />
            <YAxis unit="%" tick={{ fontSize: 11, fill: '#475569' }} />
            <Tooltip
              formatter={(value: number, name: string) => [`${value}%`, name]}
              labelFormatter={(label) => `Leading Digit ${label}`}
              contentStyle={{ fontSize: '12px', borderRadius: '8px', borderColor: '#cbd5e1' }}
            />
            <Legend wrapperStyle={{ fontSize: '12px' }} />
            <Bar dataKey="observed_pct" name="Observed (%)" radius={[4, 4, 0, 0]}>
              {benford.digits.map((entry) => (
                <Cell key={entry.digit} fill={entry.is_spike ? '#dc2626' : '#0f172a'} />
              ))}
            </Bar>
            <Line
              type="monotone"
              dataKey="expected_pct"
              name="Benford Expected (%)"
              stroke="#0284c7"
              strokeWidth={2.5}
              dot={{ r: 3.5, fill: '#0284c7' }}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
};
