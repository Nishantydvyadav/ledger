import React, { useEffect, useState } from 'react';
import { GitMerge, Play, Plus, Save, Trash2, X } from 'lucide-react';
import { api } from '../services/api';
import type { Dataset, JoinKeyPair, JoinResponse } from '../types/audit';

interface Props {
  auditId: string;
  datasets: Dataset[];
  open: boolean;
  onClose: () => void;
  onJoined: (derived: Dataset) => void;
}

export const CrossSheetJoinModal: React.FC<Props> = ({ auditId, datasets, open, onClose, onJoined }) => {
  const [leftId, setLeftId] = useState(datasets[0]?.id || '');
  const [rightId, setRightId] = useState(datasets[1]?.id || datasets[0]?.id || '');
  const [joinType, setJoinType] = useState<'LEFT' | 'INNER' | 'RIGHT' | 'FULL OUTER'>('LEFT');
  const [fuzzyNormalize, setFuzzyNormalize] = useState(true);
  const [joinKeys, setJoinKeys] = useState<JoinKeyPair[]>([{ left_col: '', right_col: '' }]);
  const [rightColsSelected, setRightColsSelected] = useState<string[]>([]);
  const [outputName, setOutputName] = useState('Joined_Audit_Table');

  const [preview, setPreview] = useState<JoinResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const leftDs = datasets.find((d) => d.id === leftId) || datasets[0];
  const rightDs = datasets.find((d) => d.id === rightId) || datasets[1] || datasets[0];

  const leftCols = leftDs?.diagnostics_json.columns || [];
  const rightCols = rightDs?.diagnostics_json.columns || [];

  useEffect(() => {
    if (open && datasets.length > 0) {
      const l = datasets[0];
      const r = datasets[1] || datasets[0];
      setLeftId(l.id);
      setRightId(r.id);
      const lCols = l.diagnostics_json.columns || [];
      const rCols = r.diagnostics_json.columns || [];
      const defaultLeft =
        l.confirmed_mapping_json?.po_reference || lCols.find((c) => c.toLowerCase().includes('po')) || lCols[0] || '';
      const defaultRight =
        r.confirmed_mapping_json?.po_reference || rCols.find((c) => c.toLowerCase().includes('po')) || rCols[0] || '';
      setJoinKeys([{ left_col: defaultLeft, right_col: defaultRight }]);
      setRightColsSelected(rCols.filter((c) => c !== defaultRight).slice(0, 5));
      setPreview(null);
      setError(null);
    }
  }, [open, datasets]);

  if (!open || datasets.length === 0) return null;

  const runJoin = async (previewOnly: boolean) => {
    if (!leftDs || !rightDs) return;
    if (previewOnly) setLoading(true);
    else setSaving(true);
    setError(null);
    try {
      const res = await api.joinDatasets(auditId, {
        left_dataset_id: leftDs.id,
        right_dataset_id: rightDs.id,
        join_type: joinType,
        join_keys: joinKeys.filter((k) => k.left_col && k.right_col),
        fuzzy_normalize: fuzzyNormalize,
        left_columns: leftCols,
        right_columns: rightColsSelected,
        output_name: outputName.trim() || 'Joined_Dataset',
        preview_only: previewOnly,
      });
      if (previewOnly) {
        setPreview(res);
      } else if (res.dataset) {
        onJoined(res.dataset);
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Join failed');
    } finally {
      setLoading(false);
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-900 px-6 py-4 text-white">
          <div>
            <h3 className="flex items-center gap-2 text-base font-bold">
              <GitMerge className="h-4 w-4 text-sky-400" />
              Visual Cross-Sheet Joiner (XLOOKUP / VLOOKUP Merge)
            </h3>
            <p className="mt-0.5 text-xs text-slate-300">
              Combine datasets in DuckDB and inspect matched vs. unmatched row counts before saving as a derived dataset.
            </p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>
          )}

          {/* Table Selectors + Join Type */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700">Table A (Left)</label>
              <select
                value={leftId}
                onChange={(e) => {
                  const id = e.target.value;
                  setLeftId(id);
                  const ds = datasets.find((d) => d.id === id);
                  const firstCol = ds?.diagnostics_json.columns[0] || '';
                  setJoinKeys([{ left_col: firstCol, right_col: joinKeys[0]?.right_col || '' }]);
                }}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium"
              >
                {datasets.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.filename} ({d.row_count.toLocaleString()} rows)
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700">Join Type</label>
              <select
                value={joinType}
                onChange={(e) => setJoinType(e.target.value as typeof joinType)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 font-mono text-xs font-bold"
              >
                <option value="LEFT">LEFT JOIN (XLOOKUP)</option>
                <option value="INNER">INNER JOIN (Matched Only)</option>
                <option value="RIGHT">RIGHT JOIN</option>
                <option value="FULL OUTER">FULL OUTER JOIN</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700">Table B (Right)</label>
              <select
                value={rightId}
                onChange={(e) => {
                  const id = e.target.value;
                  setRightId(id);
                  const ds = datasets.find((d) => d.id === id);
                  const rCols = ds?.diagnostics_json.columns || [];
                  setRightColsSelected(rCols.slice(0, 4));
                  setJoinKeys([{ left_col: joinKeys[0]?.left_col || '', right_col: rCols[0] || '' }]);
                }}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium"
              >
                {datasets.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.filename} ({d.row_count.toLocaleString()} rows)
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Join Keys & Output Name */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-bold text-slate-800">Join Key Mapping</span>
                <button
                  type="button"
                  onClick={() =>
                    setJoinKeys((prev) => [...prev, { left_col: leftCols[0] || '', right_col: rightCols[0] || '' }])
                  }
                  className="inline-flex items-center gap-1 text-xs font-semibold text-sky-700 hover:underline"
                >
                  <Plus className="h-3 w-3" /> Add Key
                </button>
              </div>
              <div className="space-y-2">
                {joinKeys.map((kp, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <select
                      value={kp.left_col}
                      onChange={(e) =>
                        setJoinKeys((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, left_col: e.target.value } : x)),
                        )
                      }
                      className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                    >
                      {leftCols.map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                    <span className="font-mono text-xs font-bold text-slate-400">=</span>
                    <select
                      value={kp.right_col}
                      onChange={(e) =>
                        setJoinKeys((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, right_col: e.target.value } : x)),
                        )
                      }
                      className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                    >
                      {rightCols.map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                    {joinKeys.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setJoinKeys((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-slate-400 hover:text-red-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <label className="mt-3 inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={fuzzyNormalize}
                  onChange={(e) => setFuzzyNormalize(e.target.checked)}
                  className="rounded border-slate-300 text-slate-900"
                />
                <span>Fuzzy-normalize keys (strip punctuation, whitespace &amp; leading zeroes)</span>
              </label>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-bold text-slate-800">Columns to Bring From Table B</span>
                <span className="font-mono text-[11px] text-slate-500">{rightColsSelected.length} selected</span>
              </div>
              <div className="grid max-h-32 grid-cols-2 gap-1 overflow-y-auto rounded border border-slate-200 bg-white p-2">
                {rightCols.map((c) => (
                  <label key={c} className="flex cursor-pointer items-center gap-1.5 truncate text-[11px]">
                    <input
                      type="checkbox"
                      checked={rightColsSelected.includes(c)}
                      onChange={(e) =>
                        setRightColsSelected((prev) =>
                          e.target.checked ? [...prev, c] : prev.filter((x) => x !== c),
                        )
                      }
                      className="rounded border-slate-300 text-slate-900"
                    />
                    <span className="truncate font-mono">{c}</span>
                  </label>
                ))}
              </div>

              <div className="mt-3">
                <label className="block text-xs font-semibold text-slate-700">Output Dataset Name</label>
                <input
                  value={outputName}
                  onChange={(e) => setOutputName(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
                />
              </div>
            </div>
          </div>

          {/* Match Diagnostics Preview */}
          {preview && (
            <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
                <div className="rounded-lg bg-slate-50 p-2.5">
                  <div className="text-slate-500">Total Output Rows</div>
                  <div className="font-mono text-base font-bold text-slate-900">{preview.total_rows.toLocaleString()}</div>
                </div>
                <div className="rounded-lg bg-emerald-50 p-2.5">
                  <div className="text-emerald-700">Matched Rows</div>
                  <div className="font-mono text-base font-bold text-emerald-800">{preview.matched_rows.toLocaleString()}</div>
                </div>
                <div className="rounded-lg bg-amber-50 p-2.5">
                  <div className="text-amber-800">Unmatched Left (A)</div>
                  <div className="font-mono text-base font-bold text-amber-900">{preview.unmatched_left_rows.toLocaleString()}</div>
                </div>
                <div className="rounded-lg bg-slate-50 p-2.5">
                  <div className="text-slate-500">Unmatched Right (B)</div>
                  <div className="font-mono text-base font-bold text-slate-800">{preview.unmatched_right_rows.toLocaleString()}</div>
                </div>
              </div>

              {preview.rows && preview.rows.length > 0 && (
                <div className="max-h-48 overflow-auto rounded-lg border border-slate-200">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 bg-slate-100 text-[10.5px] uppercase text-slate-600">
                      <tr>
                        {preview.columns.map((c) => (
                          <th key={c} className="whitespace-nowrap border-r border-slate-200 px-2.5 py-1.5">{c}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {preview.rows.slice(0, 20).map((r, i) => (
                        <tr key={i}>
                          {preview.columns.map((c) => (
                            <td key={c} className="max-w-[160px] truncate whitespace-nowrap border-r border-slate-100 px-2.5 py-1 font-mono text-[11px]">
                              {r[c] != null ? String(r[c]) : '—'}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-6 py-3.5">
          <button
            type="button"
            onClick={() => runJoin(true)}
            disabled={loading || saving}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5 text-sky-600" />
            {loading ? 'Joining...' : 'Preview Match Counts'}
          </button>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100">
              Cancel
            </button>
            <button
              type="button"
              onClick={() => runJoin(false)}
              disabled={saving || loading}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Saving Joined Dataset...' : 'Save Joined Dataset'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
