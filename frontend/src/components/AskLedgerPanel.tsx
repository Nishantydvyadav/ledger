import React, { useMemo, useState } from 'react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Check,
  MessageSquare,
  Send,
  Sparkles,
} from 'lucide-react';
import { api } from '../services/api';
import type { AskLedgerResponse, Dataset } from '../types/audit';

interface Props {
  auditId: string;
  datasets: Dataset[];
  selectedDatasetId: string;
  onSelectDataset: (id: string) => void;
}

const EXAMPLE_PROMPTS: string[] = [
  'Show me all weekend invoices over 50,000',
  'Summarize spend and transaction counts by vendor',
  'Show duplicate invoices with same vendor and amount',
  'Show transactions without a PO reference',
  'List top 25 largest transactions',
  'Show all off-hours entries over 10,000',
];

const columnHelper = createColumnHelper<Record<string, unknown>>();

export const AskLedgerPanel: React.FC<Props> = ({
  auditId,
  datasets,
  selectedDatasetId,
  onSelectDataset,
}) => {
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AskLedgerResponse | null>(null);
  const [showSql, setShowSql] = useState(true);
  const [copied, setCopied] = useState(false);

  const activeDsId = selectedDatasetId || datasets[0]?.id || '';

  const runQuery = async (promptText?: string) => {
    const q = (promptText ?? question).trim();
    if (!q || !activeDsId) return;
    if (promptText) setQuestion(promptText);
    setLoading(true);
    setError(null);
    try {
      const res = await api.askLedger(auditId, activeDsId, q);
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Query failed');
    } finally {
      setLoading(false);
    }
  };

  const columns = useMemo(() => {
    if (!result?.columns?.length) return [];
    return result.columns.map((colName) =>
      columnHelper.accessor((row) => row[colName], {
        id: colName,
        header: colName,
        cell: (info) => {
          const v = info.getValue();
          if (v === null || v === undefined || v === '') {
            return <span className="text-slate-300">—</span>;
          }
          if (typeof v === 'number') {
            return (
              <span className="font-mono text-slate-900">
                {Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { maximumFractionDigits: 2 })}
              </span>
            );
          }
          return <span className="text-slate-700">{String(v)}</span>;
        },
      }),
    );
  }, [result?.columns]);

  const table = useReactTable({
    data: result?.rows || [],
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  const handleCopySql = () => {
    if (!result?.sql) return;
    navigator.clipboard.writeText(result.sql);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <MessageSquare className="h-4 w-4 text-sky-600" />
              <h3 className="text-sm font-bold text-slate-900">Ask Your Ledger (Natural Language → DuckDB SQL)</h3>
              <span className="rounded-full bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 ring-1 ring-sky-200">
                Read-Only SELECT · LIMIT 500
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              Only the table name and anonymized column schema are shared for translation—raw ledger rows stay strictly inside DuckDB.
            </p>
          </div>

          <select
            value={activeDsId}
            onChange={(e) => onSelectDataset(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700"
          >
            {datasets.map((ds) => (
              <option key={ds.id} value={ds.id}>
                {ds.filename} ({ds.row_count.toLocaleString()} rows)
              </option>
            ))}
          </select>
        </div>

        {/* Prompt Bar */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            runQuery();
          }}
          className="mt-4 flex gap-2"
        >
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder='Ask e.g. "Show me all weekend invoices over 50,000 from Cobalt"'
            className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={loading || !question.trim() || !activeDsId}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            {loading ? 'Translating...' : 'Ask Ledger'}
          </button>
        </form>

        {/* Example Prompt Chips */}
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-400">
            <Sparkles className="h-3 w-3 text-sky-500" />
            Try:
          </span>
          {EXAMPLE_PROMPTS.map((chip) => (
            <button
              key={chip}
              type="button"
              onClick={() => runQuery(chip)}
              disabled={loading || !activeDsId}
              className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:border-sky-300 hover:bg-sky-50 hover:text-sky-800 disabled:opacity-50"
            >
              {chip}
            </button>
          ))}
        </div>

        {error && (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>

      {/* Collapsible Generated SQL Viewer + Result TanStack Table */}
      {result && (
        <div className="space-y-3">
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-900 text-slate-100 shadow-sm">
            <div className="flex items-center justify-between px-4 py-2.5">
              <button
                type="button"
                onClick={() => setShowSql((s) => !s)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-sky-300 hover:text-sky-200"
              >
                {showSql ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                <Code2 className="h-3.5 w-3.5" />
                Generated DuckDB SQL
                <span className="ml-2 rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                  {result.used_llm ? result.model : 'Deterministic Fallback'}
                </span>
              </button>
              <div className="flex items-center gap-2">
                <span className="font-mono text-[11px] text-emerald-300">
                  {result.row_count.toLocaleString()} row{result.row_count === 1 ? '' : 's'}
                </span>
                <button
                  type="button"
                  onClick={handleCopySql}
                  className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[10px] font-medium text-slate-200 hover:bg-slate-700"
                >
                  {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                  {copied ? 'Copied' : 'Copy SQL'}
                </button>
              </div>
            </div>
            {showSql && (
              <pre className="overflow-x-auto border-t border-slate-800 bg-slate-950/70 px-4 py-3 font-mono text-[11px] leading-relaxed text-emerald-200">
                {result.sql}
              </pre>
            )}
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            {result.rows.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                Query executed cleanly in DuckDB and returned 0 matching rows.
              </div>
            ) : (
              <div className="max-h-[460px] overflow-auto">
                <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                  <thead className="sticky top-0 z-10 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    {table.getHeaderGroups().map((hg) => (
                      <tr key={hg.id}>
                        {hg.headers.map((header) => (
                          <th key={header.id} className="whitespace-nowrap px-3 py-2.5">
                            {flexRender(header.column.columnDef.header, header.getContext())}
                          </th>
                        ))}
                      </tr>
                    ))}
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {table.getRowModel().rows.map((row) => (
                      <tr key={row.id} className="hover:bg-slate-50">
                        {row.getVisibleCells().map((cell) => (
                          <td key={cell.id} className="whitespace-nowrap px-3 py-2">
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
