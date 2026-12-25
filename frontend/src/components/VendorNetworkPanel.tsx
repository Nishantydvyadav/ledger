import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  GitBranch,
  Network,
  Play,
  Upload,
  UserCheck,
} from 'lucide-react';
import { api } from '../services/api';
import type {
  Dataset,
  VendorConflictCluster,
  VendorNetworkNode,
  VendorNetworkResponse,
} from '../types/audit';

interface Props {
  auditId: string;
  datasets: Dataset[];
  locked?: boolean;
  onDatasetsChanged?: () => Promise<void> | void;
}

const NODE_COLORS: Record<VendorNetworkNode['type'], { fill: string; stroke: string; text: string }> = {
  VENDOR: { fill: '#fef2f2', stroke: '#dc2626', text: '#991b1b' },
  EMPLOYEE: { fill: '#fff1f2', stroke: '#e11d48', text: '#9f1239' },
  BANK: { fill: '#eff6ff', stroke: '#2563eb', text: '#1e40af' },
  TAX_ID: { fill: '#fef3c7', stroke: '#d97706', text: '#92400e' },
  PHONE: { fill: '#f3e8ff', stroke: '#9333ea', text: '#6b21a8' },
  EMAIL: { fill: '#ecfeff', stroke: '#0891b2', text: '#155e75' },
  ADDRESS: { fill: '#f1f5f9', stroke: '#475569', text: '#1e293b' },
};

export const VendorNetworkPanel: React.FC<Props> = ({
  auditId,
  datasets,
  locked = false,
  onDatasetsChanged,
}) => {
  const defaultVendorDs =
    datasets.find((d) => d.dataset_type === 'vendor_master')?.id || datasets[0]?.id || '';
  const defaultEmpDs = datasets.find((d) => d.dataset_type === 'employee_master')?.id || '';

  const [vendorDsId, setVendorDsId] = useState<string>(defaultVendorDs);
  const [empDsId, setEmpDsId] = useState<string>(defaultEmpDs);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<VendorNetworkResponse | null>(null);
  const [selectedCluster, setSelectedCluster] = useState<VendorConflictCluster | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  const handleUploadMaster = async (type: 'vendor_master' | 'employee_master', file: File) => {
    setUploading(type);
    setError(null);
    try {
      const ds = await api.uploadDataset(auditId, file, type);
      if (type === 'vendor_master') setVendorDsId(ds.id);
      else setEmpDsId(ds.id);
      if (onDatasetsChanged) await onDatasetsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Master file upload failed');
    } finally {
      setUploading(null);
    }
  };

  const handleAnalyze = async () => {
    if (!vendorDsId) return;
    setLoading(true);
    setError(null);
    setSelectedCluster(null);
    setSelectedNodeId(null);
    try {
      const res = await api.analyzeVendorNetwork(auditId, vendorDsId, empDsId || null);
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Vendor network cross-check failed');
    } finally {
      setLoading(false);
    }
  };

  // Deterministic clean 3-tier / radial SVG layout:
  // Left column: Vendors, Middle column: Shared Identifiers (Bank/Tax/Phone/Email/Address), Right column: Employees (or split Vendors)
  const layout = useMemo(() => {
    if (!result) return { positions: new Map<string, { x: number; y: number }>(), width: 880, height: 420 };
    const attrTypes = new Set(['BANK', 'TAX_ID', 'PHONE', 'EMAIL', 'ADDRESS']);
    const vendors = result.nodes.filter((n) => n.type === 'VENDOR');
    const attrs = result.nodes.filter((n) => attrTypes.has(n.type));
    const emps = result.nodes.filter((n) => n.type === 'EMPLOYEE');

    const maxRows = Math.max(vendors.length, attrs.length, emps.length, 4);
    const height = Math.max(380, maxRows * 52 + 60);
    const width = 880;
    const positions = new Map<string, { x: number; y: number }>();

    const placeCol = (list: VendorNetworkNode[], x: number) => {
      const step = (height - 60) / Math.max(list.length, 1);
      list.forEach((n, i) => {
        positions.set(n.id, { x, y: 40 + i * step + step / 2 });
      });
    };

    if (emps.length > 0 || attrs.length > 0) {
      placeCol(vendors, 150);
      placeCol(attrs, emps.length > 0 ? 440 : 660);
      if (emps.length > 0) placeCol(emps, 730);
    } else {
      placeCol(vendors, 440);
    }
    return { positions, width, height };
  }, [result]);

  const highlightedNodes = useMemo(() => {
    if (!selectedCluster) return new Set<string>();
    const set = new Set<string>();
    const attrId = `${selectedCluster.shared_type}::${selectedCluster.shared_value}`;
    set.add(attrId);
    selectedCluster.entities.forEach((e) => set.add(`${e.entity_type}::${e.entity_id}`));
    // Also match edges from selected attr node
    result?.edges.forEach((edge) => {
      if (
        selectedCluster.entities.some(
          (e) => edge.source === `${e.entity_type}::${e.entity_id}` || edge.target === `${e.entity_type}::${e.entity_id}`,
        )
      ) {
        set.add(edge.source);
        set.add(edge.target);
      }
    });
    return set;
  }, [selectedCluster, result]);

  return (
    <div className="space-y-4">
      {/* Control Header */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Network className="h-4 w-4 text-rose-600" />
              <h3 className="text-sm font-bold text-slate-900">
                Vendor Master Cross-Check &amp; Shell-Company Network Graph
              </h3>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              DuckDB self-joins detect distinct vendors sharing Bank Accounts, Tax IDs/GSTINs, Phones, Emails, Addresses, or Employee records.
            </p>
          </div>

          {!locked && (
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                <Upload className="h-3.5 w-3.5 text-sky-600" />
                {uploading === 'vendor_master' ? 'Uploading...' : 'Upload Vendor Master'}
                <input
                  type="file"
                  accept=".csv,.xlsx,.json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleUploadMaster('vendor_master', f);
                    e.target.value = '';
                  }}
                />
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                <Upload className="h-3.5 w-3.5 text-purple-600" />
                {uploading === 'employee_master' ? 'Uploading...' : '+ Employee Master (Optional)'}
                <input
                  type="file"
                  accept=".csv,.xlsx,.json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleUploadMaster('employee_master', f);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-end gap-3">
          <div className="min-w-[220px] flex-1">
            <label className="block text-[11px] font-semibold text-slate-600">Vendor Master / Entity Dataset</label>
            <select
              value={vendorDsId}
              onChange={(e) => setVendorDsId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              {datasets.map((ds) => (
                <option key={ds.id} value={ds.id}>
                  {ds.filename} ({ds.dataset_type.replace('_', ' ')} · {ds.row_count.toLocaleString()} rows)
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-[220px] flex-1">
            <label className="block text-[11px] font-semibold text-slate-600">Employee Master (Optional Cross-Check)</label>
            <select
              value={empDsId}
              onChange={(e) => setEmpDsId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              <option value="">— None (Vendors Only) —</option>
              {datasets.map((ds) => (
                <option key={ds.id} value={ds.id}>
                  {ds.filename} ({ds.dataset_type.replace('_', ' ')} · {ds.row_count.toLocaleString()} rows)
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            onClick={handleAnalyze}
            disabled={loading || !vendorDsId}
            className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5" />
            {loading ? 'Running DuckDB Self-Joins...' : 'Detect Shared Identifiers'}
          </button>
        </div>

        {error && (
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>
        )}
      </div>

      {result && (
        <>
          {/* Summary KPIs */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span>Vendors Scanned</span>
                <Building2 className="h-3.5 w-3.5 text-slate-400" />
              </div>
              <div className="mt-1 font-mono text-xl font-bold text-slate-900">{result.vendor_count}</div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span>Employees Cross-Checked</span>
                <UserCheck className="h-3.5 w-3.5 text-slate-400" />
              </div>
              <div className="mt-1 font-mono text-xl font-bold text-slate-900">{result.employee_count}</div>
            </div>
            <div className="rounded-xl border border-rose-200 bg-rose-50/60 p-3.5 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold text-rose-700">
                <span>Flagged Conflict Clusters</span>
                <AlertTriangle className="h-3.5 w-3.5 text-rose-600" />
              </div>
              <div className="mt-1 font-mono text-xl font-bold text-rose-900">{result.conflict_count}</div>
            </div>
            <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3.5 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold text-amber-800">
                <span>Flagged Entities</span>
                <GitBranch className="h-3.5 w-3.5 text-amber-700" />
              </div>
              <div className="mt-1 font-mono text-xl font-bold text-amber-950">
                {result.flagged_vendor_count + result.flagged_employee_count}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
            {/* Interactive SVG Network Graph */}
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm xl:col-span-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-bold uppercase tracking-wide text-slate-700">
                  Vendor Relationship Network Graph
                </h4>
                {selectedCluster && (
                  <button
                    type="button"
                    onClick={() => setSelectedCluster(null)}
                    className="text-[11px] font-semibold text-sky-700 hover:underline"
                  >
                    Clear Cluster Highlight
                  </button>
                )}
              </div>
              <div className="overflow-auto rounded-lg border border-slate-100 bg-slate-50/70">
                {result.edges.length === 0 ? (
                  <div className="p-10 text-center text-xs text-slate-500">
                    No shared identifiers or kickback links detected across {result.vendor_count} vendors.
                  </div>
                ) : (
                  <svg
                    viewBox={`0 0 ${layout.width} ${layout.height}`}
                    className="h-[380px] w-full min-w-[640px]"
                  >
                    {/* Edges */}
                    {result.edges.map((edge, idx) => {
                      const p1 = layout.positions.get(edge.source);
                      const p2 = layout.positions.get(edge.target);
                      if (!p1 || !p2) return null;
                      const isActive =
                        selectedCluster
                          ? highlightedNodes.has(edge.source) && highlightedNodes.has(edge.target)
                          : selectedNodeId
                            ? edge.source === selectedNodeId || edge.target === selectedNodeId
                            : true;
                      return (
                        <g key={`${edge.source}-${edge.target}-${idx}`}>
                          <line
                            x1={p1.x}
                            y1={p1.y}
                            x2={p2.x}
                            y2={p2.y}
                            stroke={isActive ? '#dc2626' : '#cbd5e1'}
                            strokeWidth={isActive ? 2.2 : 1}
                            strokeOpacity={isActive ? 0.85 : 0.4}
                          />
                        </g>
                      );
                    })}

                    {/* Nodes */}
                    {result.nodes.map((node) => {
                      const pos = layout.positions.get(node.id);
                      if (!pos) return null;
                      const style = NODE_COLORS[node.type] || NODE_COLORS.VENDOR;
                      const isHigh =
                        (selectedNodeId && selectedNodeId === node.id) ||
                        (selectedCluster && highlightedNodes.has(node.id));
                      const fill = node.flagged && (node.type === 'VENDOR' || node.type === 'EMPLOYEE') ? '#fee2e2' : style.fill;
                      const stroke = isHigh ? '#0f172a' : node.flagged ? '#dc2626' : style.stroke;
                      const label = node.label.length > 24 ? `${node.label.slice(0, 22)}…` : node.label;
                      return (
                        <g
                          key={node.id}
                          transform={`translate(${pos.x}, ${pos.y})`}
                          className="cursor-pointer"
                          onClick={() => setSelectedNodeId((prev) => (prev === node.id ? null : node.id))}
                        >
                          <rect
                            x={-88}
                            y={-16}
                            width={176}
                            height={32}
                            rx={8}
                            fill={fill}
                            stroke={stroke}
                            strokeWidth={isHigh ? 2.5 : node.flagged ? 1.8 : 1}
                          />
                          <text
                            textAnchor="middle"
                            y={-2}
                            fontSize={8}
                            fontWeight={700}
                            fill={style.text}
                          >
                            {node.type}
                          </text>
                          <text
                            textAnchor="middle"
                            y={10}
                            fontSize={9.5}
                            fontWeight={600}
                            fill="#0f172a"
                          >
                            {label}
                          </text>
                        </g>
                      );
                    })}
                  </svg>
                )}
              </div>
            </div>

            {/* Clickable Conflict Clusters Table */}
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm xl:col-span-2">
              <h4 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-700">
                Detected Conflict Clusters ({result.clusters.length})
              </h4>
              <div className="max-h-[380px] space-y-2.5 overflow-y-auto pr-1">
                {result.clusters.length === 0 ? (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-6 text-center text-xs text-slate-500">
                    Clean Vendor Master — zero overlapping identifiers found.
                  </div>
                ) : (
                  result.clusters.map((cl) => {
                    const active = selectedCluster?.cluster_id === cl.cluster_id;
                    return (
                      <button
                        key={cl.cluster_id}
                        type="button"
                        onClick={() => setSelectedCluster(active ? null : cl)}
                        className={`w-full rounded-xl border p-3 text-left text-xs transition-colors ${
                          active
                            ? 'border-rose-500 bg-rose-50/70 ring-1 ring-rose-300'
                            : 'border-slate-200 bg-slate-50/60 hover:border-rose-300 hover:bg-rose-50/30'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] font-bold text-slate-900">
                            {cl.cluster_id} · {cl.shared_type}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                              cl.risk_level === 'HIGH'
                                ? 'bg-red-100 text-red-700'
                                : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            {cl.risk_level}
                          </span>
                        </div>
                        <div className="mt-1 font-mono text-[11px] font-semibold text-rose-800">
                          Shared: {cl.shared_value}
                        </div>
                        <div className="mt-1 text-[11px] text-slate-600">{cl.reason}</div>
                        <div className="mt-2 flex flex-wrap gap-1">
                          {cl.entities.map((e, i) => (
                            <span
                              key={`${e.entity_type}-${e.entity_id}-${i}`}
                              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                e.entity_type === 'EMPLOYEE'
                                  ? 'bg-rose-100 text-rose-900'
                                  : 'bg-white text-slate-800 ring-1 ring-slate-200'
                              }`}
                            >
                              {e.entity_type}: {e.entity_name}
                            </span>
                          ))}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
