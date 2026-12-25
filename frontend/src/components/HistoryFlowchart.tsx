import React, { useState } from 'react';
import {
  ArrowRight,
  Calculator,
  CheckCircle2,
  Cpu,
  Download,
  Filter,
  GitBranch,
  Lock,
  UploadCloud,
} from 'lucide-react';
import type { HistoryGraphResponse, HistoryNode } from '../types/audit';

interface Props {
  graph: HistoryGraphResponse | null;
}

const NODE_STYLE: Record<
  HistoryNode['node_type'],
  { icon: React.ReactNode; badge: string; border: string; label: string }
> = {
  upload: {
    icon: <UploadCloud className="h-4 w-4 text-sky-600" />,
    badge: 'bg-sky-50 text-sky-700 ring-sky-200',
    border: 'border-sky-200',
    label: 'Source Upload',
  },
  cleaning: {
    icon: <CheckCircle2 className="h-4 w-4 text-emerald-600" />,
    badge: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
    border: 'border-emerald-200',
    label: 'Schema / Clean',
  },
  extraction: {
    icon: <Filter className="h-4 w-4 text-indigo-600" />,
    badge: 'bg-indigo-50 text-indigo-700 ring-indigo-200',
    border: 'border-indigo-200',
    label: 'Child Extraction',
  },
  caat_run: {
    icon: <Cpu className="h-4 w-4 text-slate-900" />,
    badge: 'bg-slate-900 text-white ring-slate-900',
    border: 'border-slate-300',
    label: 'CAATs Engine Run',
  },
  sampling: {
    icon: <Calculator className="h-4 w-4 text-purple-600" />,
    badge: 'bg-purple-50 text-purple-700 ring-purple-200',
    border: 'border-purple-200',
    label: 'Statistical Sample',
  },
  export: {
    icon: <Download className="h-4 w-4 text-amber-600" />,
    badge: 'bg-amber-50 text-amber-800 ring-amber-200',
    border: 'border-amber-200',
    label: 'Working Paper Export',
  },
};

export const HistoryFlowchart: React.FC<Props> = ({ graph }) => {
  const [selectedNode, setSelectedNode] = useState<HistoryNode | null>(null);

  if (!graph || graph.nodes.length === 0) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-400 shadow-sm">
        No governance lineage events recorded yet for this workspace.
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900">
            <GitBranch className="h-4 w-4 text-sky-600" />
            Visual History &amp; Cryptographic Lineage Flowchart
          </h2>
          <p className="text-xs text-slate-500">
            Read-only IDEA 10 governance graph ({graph.nodes.length} steps · {graph.edges.length} lineage links). Click any card to inspect metadata.
          </p>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-700">
          <Lock className="h-3 w-3" /> Read-Only Audit Trail
        </span>
      </div>

      {/* Horizontal Scrollable Flowchart Timeline */}
      <div className="overflow-x-auto pb-2">
        <div className="flex items-stretch gap-2">
          {graph.nodes.map((node, idx) => {
            const style = NODE_STYLE[node.node_type];
            const isSelected = selectedNode?.id === node.id;
            const outgoing = graph.edges.filter((e) => e.source === node.id);

            return (
              <React.Fragment key={node.id}>
                <div
                  onClick={() => setSelectedNode(isSelected ? null : node)}
                  className={`w-64 shrink-0 cursor-pointer rounded-xl border bg-white p-3.5 transition-all ${
                    isSelected ? 'border-slate-900 ring-2 ring-slate-900/15' : `${style.border} hover:shadow-md`
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ring-1 ${style.badge}`}
                    >
                      {style.icon}
                      {style.label}
                    </span>
                    <span className="font-mono text-[10px] text-slate-400">#{idx + 1}</span>
                  </div>

                  <div className="mt-2 truncate text-xs font-bold text-slate-900" title={node.title}>
                    {node.title}
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-slate-500" title={node.subtitle}>
                    {node.subtitle}
                  </div>

                  <div className="mt-3 space-y-1 border-t border-slate-100 pt-2 font-mono text-[10px] text-slate-500">
                    <div className="flex justify-between">
                      <span>Actor:</span>
                      <span className="font-sans font-semibold text-slate-700">{node.actor}</span>
                    </div>
                    {node.row_count !== null && (
                      <div className="flex justify-between">
                        <span>Rows:</span>
                        <span className="font-semibold text-slate-800">{node.row_count.toLocaleString()}</span>
                      </div>
                    )}
                    <div className="flex justify-between">
                      <span>Time:</span>
                      <span>{node.timestamp.replace('T', ' ').slice(0, 19)}</span>
                    </div>
                    {node.sha256_hash && (
                      <div className="truncate text-slate-400" title={node.sha256_hash}>
                        SHA256: {node.sha256_hash.slice(0, 18)}...
                      </div>
                    )}
                  </div>
                </div>

                {idx < graph.nodes.length - 1 && (
                  <div className="flex flex-col items-center justify-center px-1 text-slate-400">
                    <ArrowRight className="h-4 w-4" />
                    {outgoing[0]?.label && (
                      <span className="mt-0.5 whitespace-nowrap text-[9px] font-semibold uppercase tracking-tight text-slate-400">
                        {outgoing[0].label}
                      </span>
                    )}
                  </div>
                )}
              </React.Fragment>
            );
          })}
        </div>
      </div>

      {/* Selected Node Inspector */}
      {selectedNode && (
        <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-bold text-slate-900">
              Lineage Node Details — {selectedNode.title}
            </span>
            <button
              type="button"
              onClick={() => setSelectedNode(null)}
              className="text-xs font-semibold text-slate-500 hover:text-slate-900"
            >
              Close
            </button>
          </div>
          {selectedNode.sha256_hash && (
            <div className="mt-1 font-mono text-[11px] text-slate-600">
              Full SHA-256: {selectedNode.sha256_hash}
            </div>
          )}
          <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-slate-900 p-3 font-mono text-[11px] text-slate-100">
            {JSON.stringify(selectedNode.metadata, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
};
