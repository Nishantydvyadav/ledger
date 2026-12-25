import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { BarChart3, Filter, Layers, Play, Plus, Table2, Trash2 } from 'lucide-react';
import { api } from '../services/api';
import type { Dataset, DistinctValueItem, PivotAgg, PivotResponse, PivotValueSpec } from '../types/audit';

interface Props {
  dataset: Dataset;
}

const CHART_PALETTE = ['#0f172a', '#0284c7', '#16a34a', '#d97706', '#dc2626', '#7c3aed', '#0d9488'];
const AGGS: PivotAgg[] = ['SUM', 'COUNT', 'AVG', 'MIN', 'MAX', 'COUNT_DISTINCT'];

export const PivotTablePanel: React.FC<Props> = ({ dataset }) => {
  const columns = dataset.diagnostics_json.columns || [];
  const mapping = dataset.confirmed_mapping_json || {};

  const defaultRowField =
    mapping.vendor_name || columns.find((c) => c.toLowerCase().includes('vendor')) || columns[0] || '';
  const defaultValField =
    mapping.amount || columns.find((c) => c.toLowerCase().includes('amount')) || columns[0] || '';

  const [rowFields, setRowFields] = useState<string[]>(defaultRowField ? [defaultRowField] : []);
  const [colFields, setColFields] = useState<string[]>([]);
  const [valueSpecs, setValueSpecs] = useState<PivotValueSpec[]>(
    defaultValField ? [{ field: defaultValField, agg: 'SUM' }] : [],
  );

  // Slicers: field -> selected values
  const [slicerFields, setSlicerFields] = useState<string[]>([]);
  const [slicerOptions, setSlicerOptions] = useState<Record<string, DistinctValueItem[]>>({});
  const [slicerSelected, setSlicerSelected] = useState<Record<string, string[]>>({});

  const [pivotResult, setPivotResult] = useState<PivotResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'table' | 'bar' | 'stacked' | 'line'>('table');
  const [dragField, setDragField] = useState<string | null>(null);

  const runPivot = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const filters = Object.entries(slicerSelected)
        .filter(([, vals]) => vals.length > 0)
        .map(([field, vals]) => ({ field, values: vals }));
      const res = await api.pivotDataset(dataset.id, {
        rows: rowFields,
        columns: colFields,
        values: valueSpecs,
        filters,
        limit: 300,
      });
      setPivotResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pivot query failed');
    } finally {
      setLoading(false);
    }
  }, [dataset.id, rowFields, colFields, valueSpecs, slicerSelected]);

  useEffect(() => {
    runPivot();
  }, [runPivot]);

  const addSlicerField = async (field: string) => {
    if (!field || slicerFields.includes(field)) return;
    setSlicerFields((prev) => [...prev, field]);
    try {
      const vals = await api.getDatasetDistinctValues(dataset.id, field, 120);
      setSlicerOptions((prev) => ({ ...prev, [field]: vals }));
    } catch {
      // ignore
    }
  };

  const handleDropZone = (zone: 'rows' | 'columns' | 'values' | 'slicers', field: string) => {
    if (!field) return;
    if (zone === 'rows' && !rowFields.includes(field)) {
      setRowFields((prev) => [...prev, field]);
    } else if (zone === 'columns' && !colFields.includes(field)) {
      setColFields((prev) => [...prev, field]);
    } else if (zone === 'values') {
      setValueSpecs((prev) => [...prev, { field, agg: 'SUM' }]);
    } else if (zone === 'slicers') {
      addSlicerField(field);
    }
    setDragField(null);
  };

  const chartData = useMemo(() => {
    if (!pivotResult) return [];
    return pivotResult.rows.slice(0, 20).map((r) => {
      const label =
        pivotResult.row_fields.length > 0
          ? pivotResult.row_fields.map((rf) => String(r[rf] ?? '')).join(' · ')
          : 'Total';
      return {
        ...r,
        _label: label.length > 22 ? label.slice(0, 20) + '…' : label,
      };
    });
  }, [pivotResult]);

  const chartSeriesKeys = useMemo(() => {
    if (!pivotResult) return [];
    return pivotResult.pivot_columns.filter((c) => c !== 'Row Total' && !c.startsWith('Total ')).slice(0, 7);
  }, [pivotResult]);

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>
      )}

      {/* Pivot Builder Panel */}
      <div className="grid grid-cols-1 gap-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm lg:grid-cols-5">
        {/* Field Palette */}
        <div className="lg:col-span-1">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Dataset Fields</span>
            <span className="font-mono text-[10px] text-slate-400">Drag or +</span>
          </div>
          <div className="max-h-56 space-y-1 overflow-y-auto pr-1">
            {columns.map((col) => (
              <div
                key={col}
                draggable
                onDragStart={() => setDragField(col)}
                onDragEnd={() => setDragField(null)}
                className="flex cursor-grab items-center justify-between gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] hover:border-slate-400"
              >
                <span className="truncate font-mono font-medium text-slate-800" title={col}>
                  {col}
                </span>
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => handleDropZone('rows', col)}
                    title="Add to Rows"
                    className="rounded px-1 text-[9px] font-bold text-slate-600 hover:bg-slate-200"
                  >
                    R
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDropZone('columns', col)}
                    title="Add to Columns"
                    className="rounded px-1 text-[9px] font-bold text-sky-700 hover:bg-sky-100"
                  >
                    C
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDropZone('values', col)}
                    title="Add to Values"
                    className="rounded px-1 text-[9px] font-bold text-emerald-700 hover:bg-emerald-100"
                  >
                    Σ
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDropZone('slicers', col)}
                    title="Add Slicer"
                    className="rounded px-1 text-[9px] font-bold text-indigo-700 hover:bg-indigo-100"
                  >
                    F
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Drop Zones */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:col-span-4 lg:grid-cols-4">
          {/* Rows Zone */}
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => dragField && handleDropZone('rows', dragField)}
            className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-3"
          >
            <div className="mb-2 flex items-center justify-between text-xs font-bold text-slate-700">
              <span>Rows</span>
              <select
                value=""
                onChange={(e) => e.target.value && handleDropZone('rows', e.target.value)}
                className="w-24 rounded border border-slate-300 bg-white px-1 py-0.5 text-[10px]"
              >
                <option value="">+ Add</option>
                {columns.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              {rowFields.map((rf) => (
                <div key={rf} className="flex items-center justify-between rounded bg-white px-2 py-1 text-xs shadow-sm">
                  <span className="truncate font-mono text-[11px]">{rf}</span>
                  <button
                    type="button"
                    onClick={() => setRowFields((p) => p.filter((x) => x !== rf))}
                    className="text-slate-400 hover:text-red-600"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {rowFields.length === 0 && <div className="text-[11px] text-slate-400">Drop row fields here</div>}
            </div>
          </div>

          {/* Columns Zone */}
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => dragField && handleDropZone('columns', dragField)}
            className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-3"
          >
            <div className="mb-2 flex items-center justify-between text-xs font-bold text-slate-700">
              <span>Columns</span>
              <select
                value=""
                onChange={(e) => e.target.value && handleDropZone('columns', e.target.value)}
                className="w-24 rounded border border-slate-300 bg-white px-1 py-0.5 text-[10px]"
              >
                <option value="">+ Add</option>
                {columns.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              {colFields.map((cf) => (
                <div key={cf} className="flex items-center justify-between rounded bg-white px-2 py-1 text-xs shadow-sm">
                  <span className="truncate font-mono text-[11px]">{cf}</span>
                  <button
                    type="button"
                    onClick={() => setColFields((p) => p.filter((x) => x !== cf))}
                    className="text-slate-400 hover:text-red-600"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {colFields.length === 0 && <div className="text-[11px] text-slate-400">Optional cross-tab</div>}
            </div>
          </div>

          {/* Values Zone */}
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => dragField && handleDropZone('values', dragField)}
            className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-3"
          >
            <div className="mb-2 flex items-center justify-between text-xs font-bold text-slate-700">
              <span>Values (Σ)</span>
              <select
                value=""
                onChange={(e) => e.target.value && handleDropZone('values', e.target.value)}
                className="w-24 rounded border border-slate-300 bg-white px-1 py-0.5 text-[10px]"
              >
                <option value="">+ Add</option>
                {columns.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              {valueSpecs.map((vs, idx) => (
                <div key={idx} className="flex items-center gap-1 rounded bg-white p-1 text-xs shadow-sm">
                  <select
                    value={vs.agg}
                    onChange={(e) => {
                      const agg = e.target.value as PivotAgg;
                      setValueSpecs((prev) => prev.map((x, i) => (i === idx ? { ...x, agg } : x)));
                    }}
                    className="rounded border border-slate-200 bg-slate-50 px-1 py-0.5 font-mono text-[10px] font-bold"
                  >
                    {AGGS.map((a) => (
                      <option key={a} value={a}>{a}</option>
                    ))}
                  </select>
                  <span className="min-w-0 flex-1 truncate font-mono text-[10.5px]">{vs.field}</span>
                  <button
                    type="button"
                    onClick={() => setValueSpecs((p) => p.filter((_, i) => i !== idx))}
                    className="text-slate-400 hover:text-red-600"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Slicers Zone */}
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => dragField && handleDropZone('slicers', dragField)}
            className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-3"
          >
            <div className="mb-2 flex items-center justify-between text-xs font-bold text-slate-700">
              <span>Slicers (Filters)</span>
              <select
                value=""
                onChange={(e) => e.target.value && addSlicerField(e.target.value)}
                className="w-24 rounded border border-slate-300 bg-white px-1 py-0.5 text-[10px]"
              >
                <option value="">+ Add</option>
                {columns.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              {slicerFields.map((sf) => (
                <div key={sf} className="rounded bg-white p-1.5 text-[11px] shadow-sm">
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-semibold text-slate-800">{sf}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setSlicerFields((p) => p.filter((x) => x !== sf));
                        setSlicerSelected((p) => {
                          const c = { ...p };
                          delete c[sf];
                          return c;
                        });
                      }}
                      className="text-slate-400 hover:text-red-600"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                  <select
                    value={(slicerSelected[sf] || [])[0] || ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSlicerSelected((prev) => ({
                        ...prev,
                        [sf]: val ? [val] : [],
                      }));
                    }}
                    className="mt-1 w-full rounded border border-slate-200 bg-slate-50 px-1.5 py-1 text-[10.5px]"
                  >
                    <option value="">All Values</option>
                    {(slicerOptions[sf] || []).map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.value} ({opt.count})
                      </option>
                    ))}
                  </select>
                </div>
              ))}
              {slicerFields.length === 0 && <div className="text-[11px] text-slate-400">Drop slicer fields here</div>}
            </div>
          </div>
        </div>
      </div>

      {/* Pivot View Mode Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
        <div className="flex items-center gap-2 text-xs text-slate-600">
          <Layers className="h-4 w-4 text-sky-600" />
          <span>
            DuckDB Pivot: <strong className="font-mono text-slate-900">{pivotResult?.rows.length || 0}</strong> groups from{' '}
            <strong className="font-mono text-slate-900">{pivotResult?.total_source_rows.toLocaleString() || 0}</strong> rows
            {pivotResult && <span className="ml-1 text-slate-400">({pivotResult.duration_ms}ms)</span>}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg bg-slate-100 p-1 text-xs">
            {[
              { id: 'table', label: 'Pivot Grid', icon: <Table2 className="h-3.5 w-3.5" /> },
              { id: 'bar', label: 'Bar Chart', icon: <BarChart3 className="h-3.5 w-3.5" /> },
              { id: 'stacked', label: 'Stacked Bar', icon: <BarChart3 className="h-3.5 w-3.5" /> },
              { id: 'line', label: 'Line Chart', icon: <BarChart3 className="h-3.5 w-3.5" /> },
            ].map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setViewMode(m.id as typeof viewMode)}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold ${
                  viewMode === m.id ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {m.icon}
                {m.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={runPivot}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
          >
            <Play className="h-3 w-3" />
            {loading ? 'Running...' : 'Refresh Pivot'}
          </button>
        </div>
      </div>

      {/* Pivot Output: Grid or Recharts PivotChart */}
      {pivotResult && viewMode === 'table' && (
        <div className="overflow-auto rounded-xl border border-slate-200 bg-white shadow-sm max-h-[520px]">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-100 text-[11px] font-semibold uppercase text-slate-600">
              <tr>
                {pivotResult.row_fields.map((rf) => (
                  <th key={rf} className="whitespace-nowrap border-r border-slate-200 px-3 py-2.5">
                    {rf}
                  </th>
                ))}
                {pivotResult.pivot_columns.map((pc) => (
                  <th key={pc} className="whitespace-nowrap border-r border-slate-200 px-3 py-2.5 text-right">
                    {pc}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {pivotResult.rows.map((row, idx) => (
                <tr key={idx} className="hover:bg-slate-50">
                  {pivotResult.row_fields.map((rf) => (
                    <td key={rf} className="whitespace-nowrap border-r border-slate-100 px-3 py-2 font-medium text-slate-900">
                      {String(row[rf] ?? '—')}
                    </td>
                  ))}
                  {pivotResult.pivot_columns.map((pc) => {
                    const val = row[pc];
                    return (
                      <td
                        key={pc}
                        className={`whitespace-nowrap border-r border-slate-100 px-3 py-2 text-right font-mono ${
                          pc === 'Row Total' || pc.startsWith('Total ') ? 'bg-slate-50 font-bold text-slate-900' : 'text-slate-700'
                        }`}
                      >
                        {typeof val === 'number'
                          ? val.toLocaleString(undefined, { maximumFractionDigits: 2 })
                          : String(val ?? '0')}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
            <tfoot className="sticky bottom-0 border-t-2 border-slate-300 bg-slate-900 text-white">
              <tr>
                {pivotResult.row_fields.map((rf, idx) => (
                  <td key={rf} className="px-3 py-2 text-xs font-bold uppercase">
                    {idx === 0 ? 'Grand Total' : ''}
                  </td>
                ))}
                {pivotResult.pivot_columns.map((pc) => {
                  const val = pivotResult.column_totals[pc];
                  return (
                    <td key={pc} className="whitespace-nowrap px-3 py-2 text-right font-mono text-xs font-bold">
                      {typeof val === 'number'
                        ? val.toLocaleString(undefined, { maximumFractionDigits: 2 })
                        : val ?? '0'}
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {pivotResult && viewMode !== 'table' && (
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-2 text-xs font-semibold text-slate-700">
            Recharts PivotChart (Top {chartData.length} row groups)
          </div>
          <div className="h-80 w-full">
            <ResponsiveContainer width="100%" height="100%">
              {viewMode === 'line' ? (
                <LineChart data={chartData} margin={{ top: 10, right: 16, left: 0, bottom: 20 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="_label" tick={{ fontSize: 10, fill: '#475569' }} />
                  <YAxis tick={{ fontSize: 11, fill: '#475569' }} />
                  <Tooltip contentStyle={{ fontSize: '12px', borderRadius: '8px' }} />
                  <Legend wrapperStyle={{ fontSize: '11px' }} />
                  {chartSeriesKeys.map((k, idx) => (
                    <Line
                      key={k}
                      type="monotone"
                      dataKey={k}
                      stroke={CHART_PALETTE[idx % CHART_PALETTE.length]}
                      strokeWidth={2}
                      dot={{ r: 3 }}
                    />
                  ))}
                </LineChart>
              ) : (
                <BarChart data={chartData} margin={{ top: 10, right: 16, left: 0, bottom: 20 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="_label" tick={{ fontSize: 10, fill: '#475569' }} />
                  <YAxis tick={{ fontSize: 11, fill: '#475569' }} />
                  <Tooltip contentStyle={{ fontSize: '12px', borderRadius: '8px' }} />
                  <Legend wrapperStyle={{ fontSize: '11px' }} />
                  {chartSeriesKeys.map((k, idx) => (
                    <Bar
                      key={k}
                      dataKey={k}
                      stackId={viewMode === 'stacked' ? 'stack' : undefined}
                      fill={CHART_PALETTE[idx % CHART_PALETTE.length]}
                      radius={viewMode === 'stacked' ? undefined : [4, 4, 0, 0]}
                    />
                  ))}
                </BarChart>
              )}
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </div>
  );
};
