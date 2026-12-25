import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  FunctionSquare,
  Lock,
  Play,
  Plus,
  Save,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import { api } from '../services/api';
import type { Dataset, TransformStep, TransformStepType } from '../types/audit';

interface Props {
  dataset: Dataset;
  onDatasetTransformed: (updated: Dataset) => void;
}

const STEP_TYPES: { type: TransformStepType; label: string }[] = [
  { type: 'TRIM', label: 'Trim Whitespace' },
  { type: 'UPPERCASE', label: 'Uppercase' },
  { type: 'LOWERCASE', label: 'Lowercase' },
  { type: 'REMOVE_DUPLICATES', label: 'Remove Duplicates' },
  { type: 'FILL_DOWN', label: 'Fill Down Blanks' },
  { type: 'REPLACE_VALUE', label: 'Replace Value' },
  { type: 'CHANGE_TYPE', label: 'Change Data Type' },
  { type: 'SPLIT_COLUMN', label: 'Split Column (Text-to-Cols)' },
  { type: 'RENAME_COLUMN', label: 'Rename Column' },
  { type: 'DROP_COLUMN', label: 'Drop Column' },
];

const FORMULA_TEMPLATES: { label: string; colName: string; expr: string }[] = [
  {
    label: 'Flag High Value',
    colName: 'is_high_value',
    expr: 'IF(ABS("amount") > 50000, \'HIGH\', \'NORMAL\')',
  },
  {
    label: 'Variance %',
    colName: 'line_variance_pct',
    expr: 'ROUND((("amount" - ("unit_price" * "quantity")) / NULLIF("amount", 0)) * 100, 2)',
  },
  {
    label: 'Days Between Dates',
    colName: 'days_since_2025_start',
    expr: 'DATEDIFF(\'day\', DATE \'2025-01-01\', TRY_CAST("posting_timestamp" AS DATE))',
  },
  {
    label: 'Vendor Running Total (SUM OVER)',
    colName: 'vendor_total_spend',
    expr: 'ROUND(SUM(ABS("amount")) OVER (PARTITION BY "vendor_name"), 2)',
  },
  {
    label: 'Vendor Tx Count (COUNT OVER)',
    colName: 'vendor_tx_count',
    expr: 'COUNT(*) OVER (PARTITION BY "vendor_name")',
  },
  {
    label: 'Clean Label (CONCAT)',
    colName: 'vendor_invoice_key',
    expr: 'CONCAT(COALESCE("vendor_id", \'\'), \'|\', COALESCE("invoice_no", \'\'))',
  },
];

export const PowerQueryPanel: React.FC<Props> = ({ dataset, onDatasetTransformed }) => {
  const [steps, setSteps] = useState<TransformStep[]>(dataset.transform_pipeline || []);
  const [columns, setColumns] = useState<string[]>(dataset.diagnostics_json.columns || []);
  const [rows, setRows] = useState<Record<string, unknown>[]>(dataset.diagnostics_json.sample_rows || []);
  const [rowCount, setRowCount] = useState<number>(dataset.row_count);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // New step builder state
  const [newStepType, setNewStepType] = useState<TransformStepType>('TRIM');
  const [stepCol, setStepCol] = useState<string>(columns[0] || '');
  const [newName, setNewName] = useState('');
  const [findVal, setFindVal] = useState('');
  const [replaceVal, setReplaceVal] = useState('');
  const [targetType, setTargetType] = useState<'VARCHAR' | 'DOUBLE' | 'BIGINT' | 'DATE'>('DOUBLE');
  const [delimiter, setDelimiter] = useState('-');
  const [splitRegex, setSplitRegex] = useState('');
  const [splitPrefix, setSplitPrefix] = useState('');
  const [maxParts, setMaxParts] = useState(3);

  // Calculated Formula Builder state
  const [formulaColName, setFormulaColName] = useState('is_high_value');
  const [formulaExpr, setFormulaExpr] = useState('IF(ABS("amount") > 50000, \'HIGH\', \'NORMAL\')');
  const [formulaLoading, setFormulaLoading] = useState(false);

  const previewPipeline = useCallback(
    async (stepList: TransformStep[]) => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.transformDataset(dataset.id, stepList, true);
        setColumns(res.columns);
        setRows(res.rows);
        setRowCount(res.row_count);
        if (res.columns.length > 0 && !res.columns.includes(stepCol)) {
          setStepCol(res.columns[0]);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Preview failed');
      } finally {
        setLoading(false);
      }
    },
    [dataset.id, stepCol],
  );

  useEffect(() => {
    const initial = dataset.transform_pipeline || [];
    setSteps(initial);
    previewPipeline(initial);
  }, [dataset.id]);

  const handleAddStep = async () => {
    const step: TransformStep = { type: newStepType };
    if (newStepType === 'REMOVE_DUPLICATES') {
      step.columns = stepCol ? [stepCol] : columns;
    } else {
      step.column = stepCol;
    }
    if (newStepType === 'RENAME_COLUMN') step.new_name = newName;
    if (newStepType === 'REPLACE_VALUE') {
      step.find_value = findVal;
      step.replace_value = replaceVal;
    }
    if (newStepType === 'CHANGE_TYPE') step.target_type = targetType;
    if (newStepType === 'SPLIT_COLUMN') {
      step.delimiter = splitRegex ? null : delimiter;
      step.regex = splitRegex || null;
      step.into_prefix = splitPrefix || `${stepCol}_part`;
      step.max_parts = maxParts;
    }

    const nextSteps = [...steps, step];
    setSteps(nextSteps);
    await previewPipeline(nextSteps);
  };

  const handleRemoveStep = async (idx: number) => {
    const next = steps.filter((_, i) => i !== idx);
    setSteps(next);
    await previewPipeline(next);
  };

  const handleMoveStep = async (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= steps.length) return;
    const next = [...steps];
    [next[idx], next[target]] = [next[target], next[idx]];
    setSteps(next);
    await previewPipeline(next);
  };

  const handleCommitPipeline = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await api.transformDataset(dataset.id, steps, false);
      setColumns(res.columns);
      setRows(res.rows);
      setRowCount(res.row_count);
      if (res.dataset) {
        onDatasetTransformed(res.dataset);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to commit pipeline');
    } finally {
      setSaving(false);
    }
  };

  const handlePreviewFormula = async () => {
    setFormulaLoading(true);
    setError(null);
    try {
      const res = await api.addFormulaColumn(dataset.id, formulaColName, formulaExpr, true);
      setColumns(res.columns);
      setRows(res.rows);
      setRowCount(res.row_count);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid formula');
    } finally {
      setFormulaLoading(false);
    }
  };

  const handleApplyFormula = async () => {
    setFormulaLoading(true);
    setError(null);
    try {
      const res = await api.addFormulaColumn(dataset.id, formulaColName, formulaExpr, false);
      setSteps(res.transform_pipeline);
      setColumns(res.columns);
      setRows(res.rows);
      setRowCount(res.row_count);
      if (res.dataset) {
        onDatasetTransformed(res.dataset);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply formula');
    } finally {
      setFormulaLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
          {error}
        </div>
      )}

      {/* Calculated Column (Formula) Builder */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <FunctionSquare className="h-4 w-4 text-indigo-600" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800">
              Visual Calculated Column (Formula) Builder
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {FORMULA_TEMPLATES.map((tpl) => (
              <button
                key={tpl.label}
                type="button"
                onClick={() => {
                  setFormulaColName(tpl.colName);
                  setFormulaExpr(tpl.expr);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10.5px] font-semibold text-indigo-700 hover:bg-indigo-100"
              >
                <Sparkles className="h-2.5 w-2.5" />
                {tpl.label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
          <input
            value={formulaColName}
            onChange={(e) => setFormulaColName(e.target.value)}
            placeholder="New column name"
            className="rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-xs text-slate-900"
          />
          <input
            value={formulaExpr}
            onChange={(e) => setFormulaExpr(e.target.value)}
            placeholder='e.g. IF(ABS("amount") > 50000, "HIGH", "NORMAL") or SUM("amount") OVER (PARTITION BY "vendor_name")'
            className="rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-xs text-slate-900 sm:col-span-2"
          />
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handlePreviewFormula}
              disabled={formulaLoading}
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
            >
              <Play className="h-3 w-3 text-sky-600" />
              Preview
            </button>
            <button
              type="button"
              onClick={handleApplyFormula}
              disabled={formulaLoading}
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Column
            </button>
          </div>
        </div>

        {/* Clickable Column Chips */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1">
          <span className="text-[10.5px] font-medium text-slate-500">Insert column:</span>
          {columns.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setFormulaExpr((prev) => `${prev}${prev.endsWith(' ') || prev === '' ? '' : ' '}"${c}"`)}
              className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-700 hover:bg-slate-200"
            >
              {c}
            </button>
          ))}
        </div>
      </div>

      {/* Main Split: Live Preview Table (Left) + Applied Steps (Right) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Left: Live Preview Table */}
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
            <div className="flex items-center gap-2 text-xs">
              <span className="font-bold text-slate-900">Power Query Live Preview</span>
              <span className="font-mono text-slate-500">
                {rowCount.toLocaleString()} rows × {columns.length} cols
              </span>
            </div>
            <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700">
              <Lock className="h-2.5 w-2.5" />
              Original Source Preserved (Non-Destructive)
            </span>
          </div>

          <div className="max-h-[460px] overflow-auto">
            {loading ? (
              <div className="py-12 text-center text-xs text-slate-400">Running DuckDB transformation preview...</div>
            ) : (
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-100 text-[10.5px] font-semibold uppercase text-slate-600">
                  <tr>
                    <th className="border-r border-slate-200 px-2.5 py-2 font-mono text-slate-400">#</th>
                    {columns.map((c) => (
                      <th key={c} className="whitespace-nowrap border-r border-slate-200 px-2.5 py-2">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rows.slice(0, 100).map((r, idx) => (
                    <tr key={idx} className="hover:bg-slate-50">
                      <td className="border-r border-slate-100 px-2.5 py-1.5 font-mono text-[10.5px] text-slate-400">
                        {idx + 1}
                      </td>
                      {columns.map((c) => (
                        <td
                          key={c}
                          className="max-w-[200px] truncate whitespace-nowrap border-r border-slate-100 px-2.5 py-1.5 font-mono text-[11px] text-slate-800"
                          title={r[c] != null ? String(r[c]) : ''}
                        >
                          {r[c] != null && r[c] !== '' ? String(r[c]) : '—'}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        {/* Right: Step Builder & Applied Steps List */}
        <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-slate-800">
              <Wand2 className="h-3.5 w-3.5 text-sky-600" />
              Applied Steps ({steps.length})
            </h3>
            <button
              type="button"
              onClick={handleCommitPipeline}
              disabled={saving || loading}
              className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Save className="h-3 w-3" />
              {saving ? 'Saving...' : 'Commit Pipeline'}
            </button>
          </div>

          {/* Add Step Form */}
          <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
            <div className="grid grid-cols-2 gap-1.5">
              <select
                value={newStepType}
                onChange={(e) => setNewStepType(e.target.value as TransformStepType)}
                className="rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium"
              >
                {STEP_TYPES.map((s) => (
                  <option key={s.type} value={s.type}>
                    {s.label}
                  </option>
                ))}
              </select>

              <select
                value={stepCol}
                onChange={(e) => setStepCol(e.target.value)}
                className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              >
                {columns.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            {newStepType === 'RENAME_COLUMN' && (
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="New column name"
                className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              />
            )}

            {newStepType === 'REPLACE_VALUE' && (
              <div className="grid grid-cols-2 gap-1.5">
                <input
                  value={findVal}
                  onChange={(e) => setFindVal(e.target.value)}
                  placeholder="Find..."
                  className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                />
                <input
                  value={replaceVal}
                  onChange={(e) => setReplaceVal(e.target.value)}
                  placeholder="Replace with..."
                  className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                />
              </div>
            )}

            {newStepType === 'CHANGE_TYPE' && (
              <select
                value={targetType}
                onChange={(e) => setTargetType(e.target.value as typeof targetType)}
                className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
              >
                <option value="DOUBLE">Decimal (DOUBLE)</option>
                <option value="BIGINT">Integer (BIGINT)</option>
                <option value="DATE">Date (DATE)</option>
                <option value="VARCHAR">Text (VARCHAR)</option>
              </select>
            )}

            {newStepType === 'SPLIT_COLUMN' && (
              <div className="space-y-1.5">
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    value={delimiter}
                    onChange={(e) => setDelimiter(e.target.value)}
                    placeholder="Delimiter (e.g. -)"
                    className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                  />
                  <input
                    value={splitRegex}
                    onChange={(e) => setSplitRegex(e.target.value)}
                    placeholder="Or Regex"
                    className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                  />
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    value={splitPrefix}
                    onChange={(e) => setSplitPrefix(e.target.value)}
                    placeholder="Prefix"
                    className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                  />
                  <input
                    type="number"
                    min={2}
                    max={8}
                    value={maxParts}
                    onChange={(e) => setMaxParts(Number(e.target.value))}
                    className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                  />
                </div>
              </div>
            )}

            <button
              type="button"
              onClick={handleAddStep}
              disabled={loading}
              className="inline-flex w-full items-center justify-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" /> Add Step &amp; Preview
            </button>
          </div>

          {/* Applied Steps Ordered List */}
          <div className="max-h-72 space-y-1.5 overflow-y-auto">
            {steps.map((s, idx) => (
              <div
                key={idx}
                className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/80 px-2.5 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-[10px] font-bold text-slate-400">#{idx + 1}</span>
                    <span className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
                      {s.type}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10.5px] text-slate-600">
                    {s.type === 'ADD_FORMULA'
                      ? `${s.column_name} = ${s.expression}`
                      : s.column || (s.columns ? s.columns.join(', ') : '')}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => handleMoveStep(idx, -1)}
                    className="rounded p-1 text-slate-500 hover:bg-slate-200 disabled:opacity-30"
                    title="Move up"
                  >
                    <ArrowUp className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === steps.length - 1}
                    onClick={() => handleMoveStep(idx, 1)}
                    className="rounded p-1 text-slate-500 hover:bg-slate-200 disabled:opacity-30"
                    title="Move down"
                  >
                    <ArrowDown className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRemoveStep(idx)}
                    className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                    title="Remove step"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </div>
            ))}
            {steps.length === 0 && (
              <div className="py-6 text-center text-xs text-slate-400">
                No transformation steps applied yet.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
