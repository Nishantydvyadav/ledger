import React from 'react';
import {
  BarChart2,
  Check,
  Copy,
  PanelRightClose,
  PanelRightOpen,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import type { Dataset, DatasetIntegrityResponse } from '../types/audit';

interface Props {
  datasets: Dataset[];
  selectedDatasetId: string;
  onSelectDataset: (datasetId: string) => void;
  integrity: DatasetIntegrityResponse | null;
  loading: boolean;
  error: string | null;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onOpenFieldStats: () => void;
}

function fmtMoney(val: number): string {
  const abs = Math.abs(val).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return val < 0 ? `-$${abs}` : `$${abs}`;
}

export const ControlTotalsPanel: React.FC<Props> = ({
  datasets,
  selectedDatasetId,
  onSelectDataset,
  integrity,
  loading,
  error,
  collapsed,
  onToggleCollapse,
  onOpenFieldStats,
}) => {
  const [copiedHash, setCopiedHash] = React.useState(false);

  if (collapsed) {
    return (
      <div className="shrink-0">
        <button
          type="button"
          onClick={onToggleCollapse}
          title="Expand Control Totals panel"
          className="flex flex-col items-center gap-2 rounded-xl border border-slate-200 bg-white px-2.5 py-4 text-xs font-semibold text-slate-700 shadow-sm hover:border-slate-300 hover:bg-slate-50"
        >
          <PanelRightOpen className="h-4 w-4 text-slate-700" />
          <span className="[writing-mode:vertical-rl] rotate-180 tracking-wide">Control Totals</span>
        </button>
      </div>
    );
  }

  const ct = integrity?.control_totals;

  const handleCopyHash = async () => {
    if (!integrity?.file_hash_sha256) return;
    await navigator.clipboard.writeText(integrity.file_hash_sha256);
    setCopiedHash(true);
    setTimeout(() => setCopiedHash(false), 1800);
  };

  return (
    <aside className="w-full shrink-0 rounded-xl border border-slate-200 bg-white shadow-sm xl:w-80">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-slate-200 bg-slate-900 px-4 py-3 text-white rounded-t-xl">
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wider text-white">Control Totals</h3>
          <p className="text-[10px] text-slate-400">CaseWare IDEA 10 Data Integrity</p>
        </div>
        <button
          type="button"
          onClick={onToggleCollapse}
          title="Collapse panel"
          className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
        >
          <PanelRightClose className="h-4 w-4" />
        </button>
      </div>

      <div className="space-y-4 p-4">
        {/* Dataset Picker */}
        {datasets.length > 0 && (
          <div>
            <label className="block text-[11px] font-medium text-slate-500">Inspected Source File</label>
            <select
              value={selectedDatasetId}
              onChange={(e) => onSelectDataset(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-900 focus:border-slate-900 focus:outline-none"
            >
              {datasets.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.filename} ({d.dataset_type.replace('_', ' ')})
                </option>
              ))}
            </select>
          </div>
        )}

        {/* SHA-256 Verification Badge */}
        {integrity && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-800">
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
                SHA-256 Verified
              </span>
              {integrity.cached && (
                <span className="inline-flex items-center gap-0.5 rounded bg-white/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 ring-1 ring-emerald-200">
                  <Zap className="h-2.5 w-2.5" />
                  Cached
                </span>
              )}
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-1.5">
              <span
                className="truncate font-mono text-[10.5px] text-emerald-900"
                title={integrity.file_hash_sha256}
              >
                {integrity.file_hash_sha256}
              </span>
              <button
                type="button"
                onClick={handleCopyHash}
                title="Copy full SHA-256 hash"
                className="shrink-0 rounded p-1 text-emerald-700 hover:bg-emerald-100"
              >
                {copiedHash ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {error}
          </div>
        )}

        {loading ? (
          <div className="space-y-2 py-6 text-center text-xs text-slate-400">
            Computing DuckDB control totals...
          </div>
        ) : ct ? (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
              <span className="text-xs font-medium text-slate-600">Record Count</span>
              <span className="font-mono text-sm font-bold text-slate-900">
                {ct.record_count.toLocaleString()}
              </span>
            </div>

            <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-3 py-2">
              <span className="text-xs font-medium text-slate-600">Net Value</span>
              <span className="font-mono text-xs font-bold text-slate-900">{fmtMoney(ct.net_amount)}</span>
            </div>

            <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-3 py-2">
              <span className="text-xs font-medium text-slate-600">Abs Value</span>
              <span className="font-mono text-xs font-bold text-slate-900">{fmtMoney(ct.absolute_amount)}</span>
            </div>

            <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50/40 px-3 py-2">
              <span className="text-xs font-medium text-emerald-800">Debit Total (&gt; $0)</span>
              <span className="font-mono text-xs font-bold text-emerald-700">{fmtMoney(ct.debit_total)}</span>
            </div>

            <div className="flex items-center justify-between rounded-lg border border-rose-200 bg-rose-50/40 px-3 py-2">
              <span className="text-xs font-medium text-rose-800">Credit Total (&lt; $0)</span>
              <span className="font-mono text-xs font-bold text-rose-700">{fmtMoney(ct.credit_total)}</span>
            </div>

            <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
              <span className="text-xs font-medium text-slate-600">Null Primary Keys</span>
              <span
                className={`font-mono text-xs font-bold ${
                  ct.null_key_count > 0 ? 'text-amber-600' : 'text-emerald-600'
                }`}
              >
                {ct.null_key_count.toLocaleString()}
              </span>
            </div>

            {ct.amount_column && (
              <div className="text-[10.5px] text-slate-400">
                Computed on amount field <code className="rounded bg-slate-100 px-1 text-slate-700">{ct.amount_column}</code>
              </div>
            )}
          </div>
        ) : null}

        <button
          type="button"
          onClick={onOpenFieldStats}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800"
        >
          <BarChart2 className="h-3.5 w-3.5" />
          View Field Statistics
        </button>
      </div>
    </aside>
  );
};
