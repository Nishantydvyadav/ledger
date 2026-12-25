import React from 'react';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { AuditSummary } from '../types/audit';

interface Props {
  summary?: AuditSummary | null;
}

const RULE_LABELS: Record<string, string> = {
  DUPLICATE_INVOICE: 'Duplicate Inv (+40)',
  FUZZY_DUPLICATE: 'Fuzzy Dup (+25)',
  SPLIT_TRANSACTION: 'Split Tx (+30)',
  PO_GRN_MISMATCH: '3-Way Mismatch (+30)',
  HIGH_VALUE_OUTLIER: 'High Value P99 (+20)',
  RELATIVE_SIZE_FACTOR: 'RSF Outlier (+20)',
  WEEKEND_POSTING: 'Weekend (+15)',
  OFF_HOURS_POSTING: 'Off-Hours (+3)',
  GAP_DETECTION: 'Sequence Gap',
  ROUND_NUMBER: 'Round Number',
  BENFORD_ANOMALY: 'Benford 1D Spike',
  BENFORD_FIRST_TWO: 'Benford 2D Spike',
};

export const RiskDistributionChart: React.FC<Props> = ({ summary }) => {
  if (!summary) {
    return null;
  }

  const severityData = [
    { name: 'High (60-100)', count: summary.high_risk_count, fill: '#dc2626' },
    { name: 'Medium (30-59)', count: summary.medium_risk_count, fill: '#d97706' },
    { name: 'Low (0-29)', count: summary.low_risk_count, fill: '#16a34a' },
  ];

  const ruleData = Object.entries(summary.rule_counts || {})
    .map(([key, count]) => ({
      rule: RULE_LABELS[key] || key,
      count,
    }))
    .sort((a, b) => b.count - a.count);

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Risk Severity &amp; Rule Trigger Breakdown</h3>
          <p className="text-xs text-slate-500">
            Deterministic exception counts across {summary.total_audited.toLocaleString()} audited ledger entries
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="h-64">
          <p className="mb-1 text-xs font-medium text-slate-600">Population by Severity Band</p>
          <ResponsiveContainer width="100%" height="90%">
            <BarChart data={severityData} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="name" tick={{ fontSize: 11, fill: '#475569' }} />
              <YAxis tick={{ fontSize: 11, fill: '#475569' }} />
              <Tooltip contentStyle={{ fontSize: '12px', borderRadius: '8px', borderColor: '#cbd5e1' }} />
              <Bar dataKey="count" name="Transactions" radius={[4, 4, 0, 0]}>
                {severityData.map((d) => (
                  <Cell key={d.name} fill={d.fill} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>

        <div className="h-64">
          <p className="mb-1 text-xs font-medium text-slate-600">Exceptions by Analytical Rule</p>
          <ResponsiveContainer width="100%" height="90%">
            <BarChart data={ruleData} layout="vertical" margin={{ top: 4, right: 16, left: 20, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis type="number" tick={{ fontSize: 11, fill: '#475569' }} />
              <YAxis dataKey="rule" type="category" width={125} tick={{ fontSize: 10, fill: '#334155' }} />
              <Tooltip contentStyle={{ fontSize: '12px', borderRadius: '8px', borderColor: '#cbd5e1' }} />
              <Bar dataKey="count" name="Flagged Rows" fill="#1e293b" radius={[0, 4, 4, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
};
