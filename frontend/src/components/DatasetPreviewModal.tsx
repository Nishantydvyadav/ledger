import React, { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, FileText, Lock, Search, X } from 'lucide-react';
import { api } from '../services/api';
import type { Dataset } from '../types/audit';

interface Props {
  auditId: string;
  dataset: Dataset | null;
  onClose: () => void;
  onDownload: (ds: Dataset) => void;
}

const CATEGORY_LABEL: Record<string, string> = {
  transactions: 'Ledger / Vendor Invoices',
  purchase_orders: 'Purchase Orders (PO)',
  grns: 'Goods Received Notes (GRN)',
};

export const DatasetPreviewModal: React.FC<Props> = ({ auditId, dataset, onClose, onDownload }) => {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [columns, setColumns] = useState<string[]>([]);
  const [rows, setRows] = useState<Record<string, unknown>[]>([]);
  const [totalMatching, setTotalMatching] = useState(0);

  const loadPreview = useCallback(async () => {
    if (!dataset) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.previewDataset(auditId, dataset.id, {
        search: search.trim() || undefined,
        page,
        page_size: pageSize,
      });
      setColumns(res.dataset.columns);
      setRows(res.rows);
      setTotalMatching(res.total_matching);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load file preview');
    } finally {
      setLoading(false);
    }
  }, [auditId, dataset, search, page, pageSize]);

  useEffect(() => {
    if (dataset) {
      setSearch('');
      setPage(1);
    }
  }, [dataset?.id]);

  useEffect(() => {
    if (dataset) {
      loadPreview();
    }
  }, [dataset, loadPreview]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    if (dataset) {
      document.addEventListener('keydown', onKeyDown);
    }
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [dataset, onClose]);

  if (!dataset) return null;

  const totalPages = Math.max(1, Math.ceil(totalMatching / pageSize));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 bg-slate-900 px-6 py-4 text-white">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <FileText className="h-4 w-4 text-sky-400" />
              <h3 className="truncate text-base font-bold">{dataset.filename}</h3>
              <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-sky-300">
                {CATEGORY_LABEL[dataset.dataset_type] || dataset.dataset_type}
              </span>
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                <Lock className="h-2.5 w-2.5" />
                Read-Only Source
              </span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-slate-300">
              <span>{dataset.row_count.toLocaleString()} rows</span>
              <span>Encoding: {dataset.diagnostics_json.encoding}</span>
              <span>Uploaded: {dataset.uploaded_at.replace('T', ' ').slice(0, 19)} UTC</span>
            </div>
            <div className="mt-1 break-all font-mono text-[10.5px] text-slate-400">
              SHA-256: {dataset.sha256_hash}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onDownload(dataset)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400"
            >
              <Download className="h-3.5 w-3.5" />
              Download File
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Search & Pagination Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50 px-6 py-3">
          <div className="relative flex-1 min-w-[220px] max-w-md">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
            <input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Search parsed rows..."
              className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
            <label className="flex items-center gap-1.5">
              <span>Rows/page:</span>
              <select
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
                className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              >
                <option value={50}>50</option>
                <option value={100}>100</option>
              </select>
            </label>
            <span className="font-mono">
              Showing {rows.length} of {totalMatching.toLocaleString()} rows (Page {page}/{totalPages})
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={page <= 1 || loading}
                onClick={() => setPage((p) => p - 1)}
                className="rounded border border-slate-300 bg-white p-1 hover:bg-slate-100 disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={page >= totalPages || loading}
                onClick={() => setPage((p) => p + 1)}
                className="rounded border border-slate-300 bg-white p-1 hover:bg-slate-100 disabled:opacity-40"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* Table Body */}
        <div className="flex-1 overflow-auto bg-white">
          {error ? (
            <div className="p-6 text-sm text-red-600">{error}</div>
          ) : loading && rows.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">Loading parsed evidence rows...</div>
          ) : rows.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-400">No rows match the current filter.</div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-100 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                <tr>
                  <th className="border-r border-slate-200 px-3 py-2 font-mono text-slate-400">#</th>
                  {columns.map((col) => (
                    <th key={col} className="whitespace-nowrap border-r border-slate-200 px-3 py-2">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row, idx) => (
                  <tr key={idx} className="hover:bg-slate-50">
                    <td className="border-r border-slate-100 px-3 py-1.5 font-mono text-[11px] text-slate-400">
                      {(page - 1) * pageSize + idx + 1}
                    </td>
                    {columns.map((col) => (
                      <td
                        key={col}
                        className="max-w-[240px] truncate whitespace-nowrap border-r border-slate-100 px-3 py-1.5 font-mono text-[11px] text-slate-800"
                        title={row[col] != null ? String(row[col]) : ''}
                      >
                        {row[col] != null && row[col] !== '' ? String(row[col]) : '—'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};
