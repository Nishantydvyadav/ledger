import React, { useEffect, useState } from 'react';
import { Filter, FolderTree, Play, Plus, Save, Trash2, X } from 'lucide-react';
import { api } from '../services/api';
import type { Dataset, ExtractCondition, ExtractGroup, ExtractOperator } from '../types/audit';

interface Props {
  dataset: Dataset | null;
  onClose: () => void;
  onExtracted: (childDataset: Dataset) => void;
}

const OPERATORS: { value: ExtractOperator; label: string }[] = [
  { value: '=', label: '=' },
  { value: '!=', label: '!=' },
  { value: '>', label: '>' },
  { value: '<', label: '<' },
  { value: '>=', label: '>=' },
  { value: '<=', label: '<=' },
  { value: 'CONTAINS', label: 'CONTAINS' },
  { value: 'IN', label: 'IN (comma-list)' },
  { value: 'BETWEEN', label: 'BETWEEN' },
  { value: 'IS_NULL', label: 'IS NULL / BLANK' },
];

function serializeAst(node: ExtractGroup | ExtractCondition): Record<string, unknown> {
  if (node.kind === 'condition') {
    return {
      field: node.field,
      operator: node.operator,
      value: node.value ?? null,
      value_end: node.value_end ?? null,
    };
  }
  return {
    logic: node.logic,
    children: node.children.map(serializeAst),
  };
}

export const FilterBuilderModal: React.FC<Props> = ({ dataset, onClose, onExtracted }) => {
  const columns = dataset?.diagnostics_json.columns || [];
  const defaultField = columns.includes('amount') ? 'amount' : columns[0] || '';

  const [extractName, setExtractName] = useState('');
  const [rootGroup, setRootGroup] = useState<ExtractGroup>({
    kind: 'group',
    logic: 'AND',
    children: [
      {
        kind: 'condition',
        field: defaultField,
        operator: '>',
        value: '10000',
      },
    ],
  });
  const [previewCount, setPreviewCount] = useState<{ matched: number; total: number } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (dataset) {
      const cols = dataset.diagnostics_json.columns || [];
      const firstField = cols.includes('amount') ? 'amount' : cols[0] || '';
      setExtractName(`${dataset.filename.replace(/\.[^.]+$/, '')}_extract`);
      setRootGroup({
        kind: 'group',
        logic: 'AND',
        children: [{ kind: 'condition', field: firstField, operator: '>', value: '10000' }],
      });
      setPreviewCount(null);
      setError(null);
    }
  }, [dataset?.id]);

  if (!dataset) return null;

  const updateNodeAtPath = (
    path: number[],
    updater: (node: ExtractGroup | ExtractCondition) => ExtractGroup | ExtractCondition | null,
  ) => {
    const clone = (node: ExtractGroup | ExtractCondition, idxPath: number[]): ExtractGroup | ExtractCondition | null => {
      if (idxPath.length === 0) {
        return updater(node);
      }
      if (node.kind !== 'group') return node;
      const [head, ...rest] = idxPath;
      const nextChildren: Array<ExtractGroup | ExtractCondition> = [];
      node.children.forEach((child, i) => {
        if (i === head) {
          const updated = clone(child, rest);
          if (updated) nextChildren.push(updated);
        } else {
          nextChildren.push(child);
        }
      });
      return { ...node, children: nextChildren };
    };
    const nextRoot = clone(rootGroup, path);
    if (nextRoot && nextRoot.kind === 'group') {
      setRootGroup(nextRoot);
      setPreviewCount(null);
    }
  };

  const handlePreview = async () => {
    setPreviewing(true);
    setError(null);
    try {
      const res = await api.extractDataset(dataset.id, {
        name: extractName.trim() || 'Extracted Subset',
        criteria: serializeAst(rootGroup) as { logic: 'AND' | 'OR'; children: unknown[] },
        preview_only: true,
      });
      setPreviewCount({ matched: res.matched_rows, total: res.total_rows });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Preview failed');
    } finally {
      setPreviewing(false);
    }
  };

  const handleSaveExtract = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await api.extractDataset(dataset.id, {
        name: extractName.trim() || 'Extracted Subset',
        criteria: serializeAst(rootGroup) as { logic: 'AND' | 'OR'; children: unknown[] },
        preview_only: false,
      });
      if (res.dataset) {
        onExtracted(res.dataset);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Direct extraction failed');
    } finally {
      setSaving(false);
    }
  };

  const renderNode = (node: ExtractGroup | ExtractCondition, path: number[]): React.ReactNode => {
    if (node.kind === 'group') {
      return (
        <div
          key={path.join('-') || 'root'}
          className={`space-y-2.5 rounded-xl border p-3 ${
            path.length === 0 ? 'border-slate-300 bg-slate-50/70' : 'border-sky-200 bg-sky-50/40'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                {path.length === 0 ? 'Root Group' : 'Nested Group'}
              </span>
              <div className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5 text-xs">
                {(['AND', 'OR'] as const).map((logic) => (
                  <button
                    key={logic}
                    type="button"
                    onClick={() => updateNodeAtPath(path, (n) => (n.kind === 'group' ? { ...n, logic } : n))}
                    className={`rounded-md px-2.5 py-0.5 font-mono text-[11px] font-bold ${
                      node.logic === logic ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {logic}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() =>
                  updateNodeAtPath(path, (n) =>
                    n.kind === 'group'
                      ? {
                          ...n,
                          children: [
                            ...n.children,
                            { kind: 'condition', field: defaultField, operator: '=', value: '' },
                          ],
                        }
                      : n,
                  )
                }
                className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
              >
                <Plus className="h-3 w-3" /> Condition
              </button>
              <button
                type="button"
                onClick={() =>
                  updateNodeAtPath(path, (n) =>
                    n.kind === 'group'
                      ? {
                          ...n,
                          children: [
                            ...n.children,
                            {
                              kind: 'group',
                              logic: node.logic === 'AND' ? 'OR' : 'AND',
                              children: [{ kind: 'condition', field: defaultField, operator: '=', value: '' }],
                            },
                          ],
                        }
                      : n,
                  )
                }
                className="inline-flex items-center gap-1 rounded-md border border-sky-300 bg-white px-2 py-1 text-[11px] font-semibold text-sky-700 hover:bg-sky-50"
              >
                <FolderTree className="h-3 w-3" /> + Group
              </button>
              {path.length > 0 && (
                <button
                  type="button"
                  onClick={() => updateNodeAtPath(path, () => null)}
                  className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                  title="Remove group"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="space-y-2 pl-1">
            {node.children.map((child, idx) => renderNode(child, [...path, idx]))}
            {node.children.length === 0 && (
              <div className="text-xs italic text-slate-400">Empty group (matches all rows).</div>
            )}
          </div>
        </div>
      );
    }

    return (
      <div
        key={path.join('-')}
        className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-white p-2"
      >
        <select
          value={node.field}
          onChange={(e) =>
            updateNodeAtPath(path, (n) => (n.kind === 'condition' ? { ...n, field: e.target.value } : n))
          }
          className="min-w-[140px] rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900"
        >
          {columns.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>

        <select
          value={node.operator}
          onChange={(e) =>
            updateNodeAtPath(path, (n) =>
              n.kind === 'condition' ? { ...n, operator: e.target.value as ExtractOperator } : n,
            )
          }
          className="rounded-md border border-slate-300 bg-slate-50 px-2 py-1 font-mono text-xs font-semibold text-slate-800"
        >
          {OPERATORS.map((op) => (
            <option key={op.value} value={op.value}>
              {op.label}
            </option>
          ))}
        </select>

        {node.operator !== 'IS_NULL' && (
          <input
            value={node.value || ''}
            onChange={(e) =>
              updateNodeAtPath(path, (n) => (n.kind === 'condition' ? { ...n, value: e.target.value } : n))
            }
            placeholder={node.operator === 'IN' ? 'val1, val2, ...' : 'Value'}
            className="min-w-[130px] flex-1 rounded-md border border-slate-300 px-2.5 py-1 font-mono text-xs text-slate-900"
          />
        )}

        {node.operator === 'BETWEEN' && (
          <>
            <span className="text-xs font-semibold text-slate-400">and</span>
            <input
              value={node.value_end || ''}
              onChange={(e) =>
                updateNodeAtPath(path, (n) => (n.kind === 'condition' ? { ...n, value_end: e.target.value } : n))
              }
              placeholder="End value"
              className="min-w-[110px] rounded-md border border-slate-300 px-2.5 py-1 font-mono text-xs text-slate-900"
            />
          </>
        )}

        <button
          type="button"
          onClick={() => updateNodeAtPath(path, () => null)}
          className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
          title="Remove condition"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-900 px-6 py-4 text-white">
          <div>
            <h3 className="flex items-center gap-2 text-base font-bold">
              <Filter className="h-4 w-4 text-sky-400" />
              Criteria-Based Direct Extraction (IDEA 10)
            </h3>
            <p className="mt-0.5 text-xs text-slate-300">
              Source: <span className="font-mono font-semibold">{dataset.filename}</span> ({dataset.row_count.toLocaleString()} rows) · Saved read-only with SHA-256 lineage
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-6">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {error}
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold text-slate-700">Child Extraction Dataset Name</label>
            <input
              value={extractName}
              onChange={(e) => setExtractName(e.target.value)}
              placeholder="e.g. HighValue_Q4_Invoices"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium text-slate-900 focus:border-slate-900 focus:outline-none"
            />
          </div>

          {renderNode(rootGroup, [])}

          {previewCount && (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-4 py-2.5 text-xs text-sky-900">
              Preview Match: <span className="font-mono font-bold">{previewCount.matched.toLocaleString()}</span> of{' '}
              <span className="font-mono">{previewCount.total.toLocaleString()}</span> source rows (
              {previewCount.total > 0 ? ((previewCount.matched / previewCount.total) * 100).toFixed(1) : '0.0'}%)
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-6 py-3.5">
          <button
            type="button"
            onClick={handlePreview}
            disabled={previewing || saving}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5 text-sky-600" />
            {previewing ? 'Counting...' : 'Preview Row Count'}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSaveExtract}
              disabled={saving || previewing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Extracting & Hashing...' : 'Save Child Extraction'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
