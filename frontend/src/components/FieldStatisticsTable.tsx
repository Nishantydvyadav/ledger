import React, { useMemo, useState } from 'react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from '@tanstack/react-table';
import { ArrowDown, ArrowUp, ArrowUpDown, Calendar, CheckCircle2, Hash } from 'lucide-react';
import type { DatasetType, FieldStatistic } from '../types/audit';

interface Props {
  data: FieldStatistic[];
  datasetType: DatasetType;
  loading: boolean;
  onFilterAnomaly: (fieldName: string, anomalyType: 'negative' | 'zero' | 'blank') => void;
}

const columnHelper = createColumnHelper<FieldStatistic>();

function fmtNum(val: number | string | null | undefined, digits = 2): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'string') return val.replace('T', ' ').slice(0, 19);
  return val.toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export const FieldStatisticsTable: React.FC<Props> = ({
  data,
  datasetType,
  loading,
  onFilterAnomaly,
}) => {
  const [sorting, setSorting] = useState<SortingState>([]);
  const canFilterGrid = datasetType === 'transactions';

  const columns = useMemo(
    () => [
      columnHelper.accessor('column_name', {
        header: 'Field / Column',
        cell: (info) => {
          const row = info.row.original;
          return (
            <div className="flex items-center gap-2">
              {row.field_type === 'numeric' ? (
                <Hash className="h-3.5 w-3.5 shrink-0 text-sky-600" />
              ) : (
                <Calendar className="h-3.5 w-3.5 shrink-0 text-indigo-600" />
              )}
              <div>
                <div className="font-mono text-xs font-semibold text-slate-900">{info.getValue()}</div>
                <div className="flex items-center gap-1.5 text-[10px] text-slate-500">
                  <span className="uppercase">{row.field_type}</span>
                  {row.canonical_field && (
                    <span className="rounded bg-slate-100 px-1 py-0.5 font-mono text-slate-600">
                      → {row.canonical_field}
                    </span>
                  )}
                </div>
              </div>
            </div>
          );
        },
      }),
      columnHelper.accessor('min', {
        header: 'Min / Earliest',
        cell: (info) => (
          <span className="font-mono text-xs text-slate-800">{fmtNum(info.getValue())}</span>
        ),
      }),
      columnHelper.accessor('max', {
        header: 'Max / Latest',
        cell: (info) => (
          <span className="font-mono text-xs text-slate-800">{fmtNum(info.getValue())}</span>
        ),
      }),
      columnHelper.accessor('avg', {
        header: 'Average',
        cell: (info) => (
          <span className="font-mono text-xs text-slate-700">{fmtNum(info.getValue())}</span>
        ),
      }),
      columnHelper.accessor('sum', {
        header: 'Sum',
        cell: (info) => (
          <span className="font-mono text-xs font-semibold text-slate-900">{fmtNum(info.getValue())}</span>
        ),
      }),
      columnHelper.accessor('std_dev', {
        header: 'Std Dev',
        cell: (info) => (
          <span className="font-mono text-xs text-slate-600">{fmtNum(info.getValue())}</span>
        ),
      }),
      columnHelper.accessor('unique_count', {
        header: 'Unique',
        cell: (info) => (
          <span className="font-mono text-xs text-slate-700">{info.getValue().toLocaleString()}</span>
        ),
      }),
      columnHelper.display({
        id: 'anomalies',
        header: 'Anomalies (Click to Filter Grid)',
        cell: (info) => {
          const row = info.row.original;
          const hasAny = row.negative_count > 0 || row.zero_count > 0 || row.null_count > 0;
          if (!hasAny) {
            return (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                <CheckCircle2 className="h-3 w-3" />
                Clean
              </span>
            );
          }

          return (
            <div className="flex flex-wrap items-center gap-1.5">
              {row.negative_count > 0 && (
                <button
                  type="button"
                  disabled={!canFilterGrid}
                  onClick={() => onFilterAnomaly(row.column_name, 'negative')}
                  title={
                    canFilterGrid
                      ? `Filter main grid for negative values in ${row.column_name}`
                      : 'Grid filtering applies to Transactions/Invoices datasets'
                  }
                  className="rounded-full bg-red-50 px-2.5 py-0.5 text-[11px] font-semibold text-red-700 ring-1 ring-red-200 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {row.negative_count.toLocaleString()} Negative Value{row.negative_count === 1 ? '' : 's'}
                </button>
              )}
              {row.zero_count > 0 && (
                <button
                  type="button"
                  disabled={!canFilterGrid}
                  onClick={() => onFilterAnomaly(row.column_name, 'zero')}
                  title={
                    canFilterGrid
                      ? `Filter main grid for zero values in ${row.column_name}`
                      : 'Grid filtering applies to Transactions/Invoices datasets'
                  }
                  className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 ring-1 ring-amber-200 transition-colors hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {row.zero_count.toLocaleString()} Zero Value{row.zero_count === 1 ? '' : 's'}
                </button>
              )}
              {row.null_count > 0 && (
                <button
                  type="button"
                  disabled={!canFilterGrid}
                  onClick={() => onFilterAnomaly(row.column_name, 'blank')}
                  title={
                    canFilterGrid
                      ? `Filter main grid for blank/null values in ${row.column_name}`
                      : 'Grid filtering applies to Transactions/Invoices datasets'
                  }
                  className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-700 ring-1 ring-slate-300 transition-colors hover:bg-slate-200 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {row.null_count.toLocaleString()} Blank{row.null_count === 1 ? '' : 's'}
                </button>
              )}
            </div>
          );
        },
      }),
    ],
    [canFilterGrid, onFilterAnomaly],
  );

  const table = useReactTable({
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
      {!canFilterGrid && (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800">
          Viewing statistics for a <strong>{datasetType.replace('_', ' ')}</strong> file. Select a Transactions/Invoices dataset in Control Totals to cross-filter the main ledger grid.
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left">
          <thead className="border-b border-slate-200 bg-slate-100">
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((header) => {
                  const canSort = header.column.getCanSort();
                  const sorted = header.column.getIsSorted();
                  return (
                    <th
                      key={header.id}
                      onClick={canSort ? header.column.getToggleSortingHandler() : undefined}
                      className={`whitespace-nowrap px-3.5 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-600 ${
                        canSort ? 'cursor-pointer select-none hover:text-slate-900' : ''
                      }`}
                    >
                      <div className="flex items-center gap-1">
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        {canSort && (
                          <span className="text-slate-400">
                            {sorted === 'asc' ? (
                              <ArrowUp className="h-3 w-3" />
                            ) : sorted === 'desc' ? (
                              <ArrowDown className="h-3 w-3" />
                            ) : (
                              <ArrowUpDown className="h-3 w-3" />
                            )}
                          </span>
                        )}
                      </div>
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr>
                <td colSpan={8} className="px-4 py-12 text-center text-sm text-slate-400">
                  Computing DuckDB field statistics...
                </td>
              </tr>
            ) : table.getRowModel().rows.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-12 text-center text-sm text-slate-400">
                  No numeric or date fields detected in this dataset.
                </td>
              </tr>
            ) : (
              table.getRowModel().rows.map((row) => (
                <tr key={row.id} className="hover:bg-slate-50">
                  {row.getVisibleCells().map((cell) => (
                    <td key={cell.id} className="whitespace-nowrap px-3.5 py-2.5">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
