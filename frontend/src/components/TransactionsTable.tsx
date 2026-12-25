import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnPinningState,
  type VisibilityState,
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronRight,
  Filter,
  GitCompare,
  Pin,
  PinOff,
  Search,
  X,
} from 'lucide-react';
import { api } from '../services/api';
import { getMaterialityBadge } from './MaterialityModal';
import type {
  ConditionalFormatRule,
  DistinctValueItem,
  MaterialityConfig,
  SortSpecItem,
  TransactionFinding,
} from '../types/audit';

interface Props {
  auditId: string;
  data: TransactionFinding[];
  selectedId?: string | null;
  sortSpec: SortSpecItem[];
  onSortChange: (col: string, multi: boolean) => void;
  columnFilters: Record<string, string[]>;
  onColumnFilterChange: (col: string, values: string[]) => void;
  dateRange: { from: string; to: string };
  onDateRangeChange: (next: { from: string; to: string }) => void;
  columnVisibility: VisibilityState;
  columnPinning: ColumnPinningState;
  onTogglePin: (colId: string) => void;
  cfRules: ConditionalFormatRule[];
  materiality?: MaterialityConfig | null;
  onSelectRow: (tx: TransactionFinding) => void;
}

const columnHelper = createColumnHelper<TransactionFinding>();

const SEVERITY_BADGE: Record<string, string> = {
  High: 'bg-red-50 text-red-700 ring-1 ring-red-200',
  Medium: 'bg-amber-50 text-amber-700 ring-1 ring-amber-200',
  Low: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200',
};

const STATUS_BADGE: Record<string, string> = {
  Open: 'bg-slate-100 text-slate-700',
  'In Review': 'bg-sky-50 text-sky-700 ring-1 ring-sky-200',
  Escalated: 'bg-rose-50 text-rose-700 ring-1 ring-rose-200',
  Closed: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200',
};

const RULE_SHORT: Record<string, string> = {
  DUPLICATE_INVOICE: 'Dup Inv (+40)',
  FUZZY_DUPLICATE: 'Fuzzy Dup (+25)',
  SPLIT_TRANSACTION: 'Split (+30)',
  PO_GRN_MISMATCH: '3-Way (+30)',
  HIGH_VALUE_OUTLIER: 'P99 (+20)',
  RELATIVE_SIZE_FACTOR: 'RSF (+20)',
  WEEKEND_POSTING: 'Wknd (+15)',
  OFF_HOURS_POSTING: 'Off-Hr (+3)',
  GAP_DETECTION: 'Seq Gap',
  ROUND_NUMBER: 'Round',
  BENFORD_ANOMALY: 'Benford 1D',
  BENFORD_FIRST_TWO: 'Benford 2D',
  RARE_ACCOUNT_PAIR: 'Rare JE (+20)',
  PERIOD_END_CUTOFF: 'Cut-Off (+15)',
};

const SORTABLE_COLS = new Set([
  'transaction_id',
  'tx_date',
  'vendor_name',
  'amount',
  'risk_score',
  'invoice_no',
  'po_reference',
  'unit_price',
  'quantity',
  'investigation_status',
]);

const AUTOFILTER_COLS = new Set([
  'transaction_id',
  'tx_date',
  'vendor_name',
  'invoice_no',
  'po_reference',
  'grn_reference',
  'investigation_status',
]);

const THRESHOLD_BG: Record<string, string> = {
  red: 'bg-red-100/90 text-red-900',
  amber: 'bg-amber-100/90 text-amber-900',
  emerald: 'bg-emerald-100/90 text-emerald-900',
  sky: 'bg-sky-100/90 text-sky-900',
};

export const TransactionsTable: React.FC<Props> = ({
  auditId,
  data,
  selectedId,
  sortSpec,
  onSortChange,
  columnFilters,
  onColumnFilterChange,
  dateRange,
  onDateRangeChange,
  columnVisibility,
  columnPinning,
  onTogglePin,
  cfRules,
  materiality,
  onSelectRow,
}) => {
  const parentRef = useRef<HTMLDivElement>(null);
  const [openFilterCol, setOpenFilterCol] = useState<string | null>(null);
  const [filterSearch, setFilterSearch] = useState('');
  const [distinctItems, setDistinctItems] = useState<DistinctValueItem[]>([]);
  const [distinctLoading, setDistinctLoading] = useState(false);
  const [draftSelection, setDraftSelection] = useState<Set<string>>(new Set());
  const [draftDateFrom, setDraftDateFrom] = useState('');
  const [draftDateTo, setDraftDateTo] = useState('');

  // Compute column min/max bounds for Color Scale and Data Bars
  const numericBounds = useMemo(() => {
    const cols: Array<'amount' | 'risk_score' | 'unit_price' | 'quantity'> = [
      'amount',
      'risk_score',
      'unit_price',
      'quantity',
    ];
    const bounds: Record<string, { min: number; max: number }> = {};
    for (const c of cols) {
      let min = Infinity;
      let max = -Infinity;
      for (const r of data) {
        const v = r[c];
        if (typeof v === 'number' && Number.isFinite(v)) {
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }
      bounds[c] = {
        min: min === Infinity ? 0 : min,
        max: max === -Infinity ? 1 : max,
      };
    }
    return bounds;
  }, [data]);

  const getNumericCellVisual = (
    col: 'amount' | 'risk_score' | 'unit_price' | 'quantity',
    val: number | null | undefined,
  ): { className: string; style?: React.CSSProperties; barPct?: number; barColor?: string } => {
    if (val === null || val === undefined || !Number.isFinite(val)) {
      return { className: '' };
    }
    const active = cfRules.filter((r) => r.column === col);
    if (active.length === 0) return { className: '' };

    let className = '';
    let style: React.CSSProperties | undefined;
    let barPct: number | undefined;
    let barColor: string | undefined;

    const b = numericBounds[col] || { min: 0, max: 1 };
    const span = Math.max(1e-9, b.max - b.min);
    const ratio = Math.max(0, Math.min(1, (val - b.min) / span));

    for (const rule of active) {
      if (rule.type === 'color_scale') {
        // Green (low) -> Amber (mid) -> Rose/Red (high)
        const hue = Math.round(140 - ratio * 140);
        style = { backgroundColor: `hsla(${hue}, 82%, 88%, 0.78)` };
      } else if (rule.type === 'data_bars') {
        barPct = Math.round(Math.max(4, ratio * 100));
        barColor =
          rule.color === 'red'
            ? 'rgba(239, 68, 68, 0.22)'
            : rule.color === 'amber'
            ? 'rgba(245, 158, 11, 0.22)'
            : rule.color === 'emerald'
            ? 'rgba(16, 185, 129, 0.22)'
            : 'rgba(14, 165, 233, 0.22)';
      } else if (rule.type === 'threshold' && rule.threshold !== undefined) {
        const t = rule.threshold;
        const op = rule.operator || '>';
        const hit =
          (op === '>' && val > t) ||
          (op === '<' && val < t) ||
          (op === '>=' && val >= t) ||
          (op === '<=' && val <= t);
        if (hit) {
          className = THRESHOLD_BG[rule.color || 'red'];
        }
      }
    }
    return { className, style, barPct, barColor };
  };

  useEffect(() => {
    if (!openFilterCol) return;
    setDraftDateFrom(dateRange.from);
    setDraftDateTo(dateRange.to);
    if (!AUTOFILTER_COLS.has(openFilterCol)) return;

    let cancelled = false;
    setDistinctLoading(true);
    api
      .getTransactionDistinctValues(auditId, openFilterCol, filterSearch || undefined)
      .then((items) => {
        if (cancelled) return;
        setDistinctItems(items);
        const existing = columnFilters[openFilterCol];
        if (existing && existing.length > 0) {
          setDraftSelection(new Set(existing));
        } else {
          setDraftSelection(new Set(items.map((i) => i.value)));
        }
      })
      .finally(() => {
        if (!cancelled) setDistinctLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auditId, openFilterCol, filterSearch]);

  const columns = useMemo(
    () => [
      columnHelper.accessor('transaction_id', {
        header: 'Tx ID',
        size: 130,
        minSize: 90,
        cell: (info) => (
          <span className="font-mono text-xs font-semibold text-slate-900">{info.getValue()}</span>
        ),
      }),
      columnHelper.accessor('tx_date', {
        header: 'Posted At',
        size: 150,
        minSize: 110,
        cell: (info) => (
          <span className="font-mono text-xs text-slate-600">
            {(info.getValue() || 'N/A').replace('T', ' ').slice(0, 16)}
          </span>
        ),
      }),
      columnHelper.accessor('vendor_name', {
        header: 'Vendor / Counterparty',
        size: 215,
        minSize: 130,
        cell: (info) => (
          <div className="truncate">
            <div className="truncate text-xs font-medium text-slate-900">
              {info.getValue() || info.row.original.vendor_id || 'Unknown'}
            </div>
            {info.row.original.invoice_no && (
              <div className="truncate font-mono text-[11px] text-slate-400">
                {info.row.original.invoice_no}
              </div>
            )}
          </div>
        ),
      }),
      columnHelper.accessor('invoice_no', {
        header: 'Invoice No',
        size: 130,
        minSize: 95,
        cell: (info) => (
          <span className="font-mono text-xs text-slate-700">{info.getValue() || '—'}</span>
        ),
      }),
      columnHelper.accessor('po_reference', {
        header: 'PO Ref',
        size: 130,
        minSize: 95,
        cell: (info) => (
          <span className="font-mono text-xs text-slate-700">{info.getValue() || '—'}</span>
        ),
      }),
      columnHelper.accessor('quantity', {
        header: 'Qty',
        size: 85,
        minSize: 70,
        cell: (info) => {
          const v = info.getValue();
          const vis = getNumericCellVisual('quantity', v);
          return (
            <div
              className={`relative flex h-full w-full items-center justify-end rounded px-1.5 py-1 ${vis.className}`}
              style={vis.style}
            >
              {vis.barPct !== undefined && (
                <div
                  className="pointer-events-none absolute inset-y-0.5 left-0.5 rounded"
                  style={{ width: `${vis.barPct}%`, backgroundColor: vis.barColor }}
                />
              )}
              <span className="relative font-mono text-xs text-slate-800">
                {v !== null && v !== undefined ? v.toLocaleString() : '—'}
              </span>
            </div>
          );
        },
      }),
      columnHelper.accessor('unit_price', {
        header: 'Unit Price',
        size: 110,
        minSize: 85,
        cell: (info) => {
          const v = info.getValue();
          const vis = getNumericCellVisual('unit_price', v);
          return (
            <div
              className={`relative flex h-full w-full items-center justify-end rounded px-1.5 py-1 ${vis.className}`}
              style={vis.style}
            >
              {vis.barPct !== undefined && (
                <div
                  className="pointer-events-none absolute inset-y-0.5 left-0.5 rounded"
                  style={{ width: `${vis.barPct}%`, backgroundColor: vis.barColor }}
                />
              )}
              <span className="relative font-mono text-xs text-slate-800">
                {v !== null && v !== undefined ? `$${v.toLocaleString(undefined, { minimumFractionDigits: 2 })}` : '—'}
              </span>
            </div>
          );
        },
      }),
      columnHelper.accessor('amount', {
        header: 'Amount',
        size: 195,
        minSize: 125,
        cell: (info) => {
          const v = info.getValue();
          const vis = getNumericCellVisual('amount', v);
          const matBadge = getMaterialityBadge(v, materiality);
          return (
            <div
              className={`relative flex h-full w-full flex-col items-end justify-center rounded px-2 py-1 ${vis.className}`}
              style={vis.style}
            >
              {vis.barPct !== undefined && (
                <div
                  className="pointer-events-none absolute inset-y-0.5 left-0.5 rounded"
                  style={{ width: `${vis.barPct}%`, backgroundColor: vis.barColor }}
                />
              )}
              <span className="relative font-mono text-xs font-semibold text-slate-900">
                ${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
              {matBadge && (
                <span className={`relative mt-0.5 rounded px-1.5 py-0.2 text-[9px] font-bold ${matBadge.className}`}>
                  {matBadge.label}
                </span>
              )}
            </div>
          );
        },
      }),
      columnHelper.accessor('risk_score', {
        header: 'Risk Score & Formula',
        size: 185,
        minSize: 130,
        cell: (info) => {
          const row = info.row.original;
          const pts = row.score_breakdown_json.filter((b) => b.points > 0).map((b) => `+${b.points}`);
          const formula = pts.length > 0 ? pts.join(' ') : '0';
          const vis = getNumericCellVisual('risk_score', row.risk_score);
          return (
            <div className={`relative flex items-center gap-2 rounded px-1 py-0.5 ${vis.className}`} style={vis.style}>
              {vis.barPct !== undefined && (
                <div
                  className="pointer-events-none absolute inset-y-0 left-0 rounded"
                  style={{ width: `${vis.barPct}%`, backgroundColor: vis.barColor }}
                />
              )}
              <span
                className={`relative inline-flex items-center rounded-md px-2 py-0.5 font-mono text-xs font-bold ${
                  SEVERITY_BADGE[row.severity]
                }`}
              >
                {row.risk_score} · {row.severity}
              </span>
              {pts.length > 0 && (
                <span className="relative truncate font-mono text-[11px] text-slate-500" title={formula}>
                  ({formula})
                </span>
              )}
            </div>
          );
        },
      }),
      columnHelper.accessor('triggered_rules_json', {
        header: 'Triggered CAAT Rules',
        size: 240,
        minSize: 150,
        cell: (info) => {
          const rules = info.getValue() || [];
          const twm = info.row.original.three_way_match_json;
          return (
            <div className="flex flex-wrap items-center gap-1">
              {rules.length === 0 ? (
                <span className="text-[11px] text-slate-400">No exceptions</span>
              ) : (
                rules.slice(0, 3).map((r) => (
                  <span
                    key={r}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                      r === 'DUPLICATE_INVOICE' || r === 'PO_GRN_MISMATCH' || r === 'SPLIT_TRANSACTION'
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    {RULE_SHORT[r] || r}
                  </span>
                ))
              )}
              {rules.length > 3 && (
                <span className="text-[10px] font-semibold text-slate-500">+{rules.length - 3}</span>
              )}
              {twm && twm.status === 'Discrepancy' && (
                <GitCompare className="h-3.5 w-3.5 text-red-600" aria-label="3-Way Discrepancy" />
              )}
            </div>
          );
        },
      }),
      columnHelper.accessor('investigation_status', {
        header: 'Status',
        size: 115,
        minSize: 90,
        cell: (info) => (
          <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_BADGE[info.getValue()]}`}>
            {info.getValue()}
          </span>
        ),
      }),
      columnHelper.display({
        id: 'open',
        size: 40,
        enableResizing: false,
        cell: () => <ChevronRight className="h-4 w-4 text-slate-400" />,
      }),
    ],
    [cfRules, numericBounds],
  );

  const table = useReactTable({
    data,
    columns,
    state: {
      columnVisibility,
      columnPinning,
    },
    columnResizeMode: 'onChange',
    enableColumnResizing: true,
    getCoreRowModel: getCoreRowModel(),
  });

  const { rows } = table.getRowModel();

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 52,
    overscan: 12,
  });

  // Compute sticky left offsets for pinned columns (Freeze Panes)
  const pinnedOffsets = useMemo(() => {
    const leftIds = columnPinning.left || [];
    const offsets: Record<string, number> = {};
    let acc = 0;
    for (const h of table.getFlatHeaders()) {
      if (leftIds.includes(h.column.id) && h.column.getIsVisible()) {
        offsets[h.column.id] = acc;
        acc += h.getSize();
      }
    }
    return offsets;
  }, [columnPinning, columnVisibility, table.getState().columnSizing]);

  const totalTableWidth = table.getTotalSize();

  return (
    <div className="relative overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
      <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] text-slate-500">
        <span>
          Tip: <strong>Shift+Click</strong> column headers for multi-column sorting · Drag column edges to resize · Pin icon freezes panes
        </span>
        {sortSpec.length > 0 && (
          <span className="font-mono text-[10.5px] text-slate-600">
            Sort: {sortSpec.map((s, i) => `${i + 1}.${s.id}(${s.desc ? '↓' : '↑'})`).join(' → ')}
          </span>
        )}
      </div>

      <div ref={parentRef} className="h-[560px] overflow-auto">
        <table className="border-collapse text-left" style={{ width: Math.max(totalTableWidth, 900) }}>
          <thead className="sticky top-0 z-20 border-b border-slate-200 bg-slate-100/95 backdrop-blur">
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id} className="flex items-center">
                {hg.headers.map((header) => {
                  const colId = header.column.id;
                  const canSort = SORTABLE_COLS.has(colId);
                  const canFilter = AUTOFILTER_COLS.has(colId);
                  const sortIdx = sortSpec.findIndex((s) => s.id === colId);
                  const sortEntry = sortIdx >= 0 ? sortSpec[sortIdx] : null;
                  const isPinned = (columnPinning.left || []).includes(colId);
                  const hasFilter =
                    (columnFilters[colId] && columnFilters[colId].length > 0) ||
                    (colId === 'tx_date' && (dateRange.from || dateRange.to));

                  return (
                    <th
                      key={header.id}
                      style={{
                        width: header.getSize(),
                        position: isPinned ? 'sticky' : 'relative',
                        left: isPinned ? pinnedOffsets[colId] : undefined,
                        zIndex: isPinned ? 30 : 10,
                      }}
                      className={`group flex shrink-0 items-center justify-between gap-1 border-r border-slate-200/80 px-2.5 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-600 ${
                        isPinned ? 'bg-slate-200/95 shadow-[2px_0_4px_-2px_rgba(15,23,42,0.2)]' : 'bg-slate-100'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={(e) => canSort && onSortChange(colId, e.shiftKey)}
                        className={`flex min-w-0 flex-1 items-center gap-1 text-left ${
                          canSort ? 'cursor-pointer hover:text-slate-900' : 'cursor-default'
                        }`}
                      >
                        <span className="truncate">
                          {flexRender(header.column.columnDef.header, header.getContext())}
                        </span>
                        {canSort && (
                          <span className="inline-flex shrink-0 items-center text-slate-500">
                            {sortEntry ? (
                              <span className="inline-flex items-center font-mono text-[10px] font-bold text-sky-700">
                                {sortSpec.length > 1 && <span className="mr-0.5">{sortIdx + 1}</span>}
                                {sortEntry.desc ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />}
                              </span>
                            ) : (
                              <ArrowUpDown className="h-3 w-3 opacity-40 group-hover:opacity-100" />
                            )}
                          </span>
                        )}
                      </button>

                      <div className="flex shrink-0 items-center gap-0.5">
                        {colId !== 'open' && (
                          <button
                            type="button"
                            onClick={() => onTogglePin(colId)}
                            title={isPinned ? 'Unpin column' : 'Freeze / Pin column left'}
                            className={`rounded p-0.5 transition-opacity ${
                              isPinned
                                ? 'text-sky-700 opacity-100'
                                : 'text-slate-400 opacity-0 hover:text-slate-700 group-hover:opacity-100'
                            }`}
                          >
                            {isPinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
                          </button>
                        )}
                        {canFilter && (
                          <button
                            type="button"
                            onClick={() => {
                              setFilterSearch('');
                              setOpenFilterCol(openFilterCol === colId ? null : colId);
                            }}
                            title="Column AutoFilter"
                            className={`rounded p-0.5 ${
                              hasFilter
                                ? 'bg-sky-100 text-sky-700'
                                : 'text-slate-400 opacity-60 hover:text-slate-800 group-hover:opacity-100'
                            }`}
                          >
                            <Filter className="h-3 w-3" />
                          </button>
                        )}
                      </div>

                      {header.column.getCanResize() && (
                        <div
                          onMouseDown={header.getResizeHandler()}
                          onTouchStart={header.getResizeHandler()}
                          className={`absolute right-0 top-0 h-full w-1.5 cursor-col-resize select-none touch-none hover:bg-sky-500 ${
                            header.column.getIsResizing() ? 'bg-sky-600' : ''
                          }`}
                        />
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>

          <tbody
            style={{
              height: `${rowVirtualizer.getTotalSize()}px`,
              position: 'relative',
              display: 'block',
            }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const row = rows[virtualRow.index];
              const isSelected = row.original.id === selectedId;
              return (
                <tr
                  key={row.id}
                  onClick={() => onSelectRow(row.original)}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: Math.max(totalTableWidth, 900),
                    height: `${virtualRow.size}px`,
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                  className={`flex cursor-pointer items-center border-b border-slate-100 transition-colors ${
                    isSelected ? 'bg-sky-50/80' : 'hover:bg-slate-50'
                  }`}
                >
                  {row.getVisibleCells().map((cell) => {
                    const colId = cell.column.id;
                    const isPinned = (columnPinning.left || []).includes(colId);
                    return (
                      <td
                        key={cell.id}
                        style={{
                          width: cell.column.getSize(),
                          position: isPinned ? 'sticky' : 'relative',
                          left: isPinned ? pinnedOffsets[colId] : undefined,
                          zIndex: isPinned ? 10 : 1,
                        }}
                        className={`shrink-0 truncate border-r border-slate-100/80 px-2.5 py-2 ${
                          isPinned
                            ? isSelected
                              ? 'bg-sky-50 shadow-[2px_0_4px_-2px_rgba(15,23,42,0.12)]'
                              : 'bg-white shadow-[2px_0_4px_-2px_rgba(15,23,42,0.12)]'
                            : ''
                        }`}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr className="flex h-48 w-full items-center justify-center">
                <td className="text-sm text-slate-400">No transactions match the active filter criteria.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Excel AutoFilter Popover */}
      {openFilterCol && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4" onClick={() => setOpenFilterCol(null)}>
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-4 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
              <div>
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-800">
                  AutoFilter — <span className="font-mono text-sky-700">{openFilterCol}</span>
                </h4>
              </div>
              <button type="button" onClick={() => setOpenFilterCol(null)} className="text-slate-400 hover:text-slate-800">
                <X className="h-4 w-4" />
              </button>
            </div>

            {openFilterCol === 'tx_date' && (
              <div className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-slate-50 p-2.5 text-xs">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600">Date From</label>
                  <input
                    type="date"
                    value={draftDateFrom}
                    onChange={(e) => setDraftDateFrom(e.target.value)}
                    className="mt-1 w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600">Date To</label>
                  <input
                    type="date"
                    value={draftDateTo}
                    onChange={(e) => setDraftDateTo(e.target.value)}
                    className="mt-1 w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                  />
                </div>
              </div>
            )}

            <div className="relative mt-3">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
              <input
                value={filterSearch}
                onChange={(e) => setFilterSearch(e.target.value)}
                placeholder="Search distinct values..."
                className="w-full rounded-lg border border-slate-300 py-1.5 pl-8 pr-3 text-xs focus:border-slate-900 focus:outline-none"
              />
            </div>

            <div className="mt-2 flex items-center justify-between text-[11px]">
              <button
                type="button"
                onClick={() => setDraftSelection(new Set(distinctItems.map((i) => i.value)))}
                className="font-semibold text-sky-700 hover:underline"
              >
                Select All ({distinctItems.length})
              </button>
              <button
                type="button"
                onClick={() => setDraftSelection(new Set())}
                className="font-semibold text-slate-500 hover:underline"
              >
                Clear All
              </button>
            </div>

            <div className="mt-2 max-h-52 space-y-1 overflow-y-auto rounded-lg border border-slate-200 p-2">
              {distinctLoading ? (
                <div className="py-6 text-center text-xs text-slate-400">Loading values...</div>
              ) : (
                distinctItems.map((item) => (
                  <label key={item.value} className="flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-xs hover:bg-slate-50">
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={draftSelection.has(item.value)}
                        onChange={(e) => {
                          const next = new Set(draftSelection);
                          if (e.target.checked) next.add(item.value);
                          else next.delete(item.value);
                          setDraftSelection(next);
                        }}
                        className="rounded border-slate-300 text-slate-900"
                      />
                      <span className="truncate font-mono text-[11px] text-slate-800">{item.value}</span>
                    </span>
                    <span className="font-mono text-[10px] text-slate-400">{item.count}</span>
                  </label>
                ))
              )}
            </div>

            <div className="mt-3 flex items-center justify-between">
              <button
                type="button"
                onClick={() => {
                  onColumnFilterChange(openFilterCol, []);
                  if (openFilterCol === 'tx_date') onDateRangeChange({ from: '', to: '' });
                  setOpenFilterCol(null);
                }}
                className="text-xs font-semibold text-slate-500 hover:text-slate-800"
              >
                Reset Filter
              </button>
              <button
                type="button"
                onClick={() => {
                  if (draftSelection.size === distinctItems.length && !filterSearch) {
                    onColumnFilterChange(openFilterCol, []);
                  } else {
                    onColumnFilterChange(openFilterCol, Array.from(draftSelection));
                  }
                  if (openFilterCol === 'tx_date') {
                    onDateRangeChange({ from: draftDateFrom, to: draftDateTo });
                  }
                  setOpenFilterCol(null);
                }}
                className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Apply Filter
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
