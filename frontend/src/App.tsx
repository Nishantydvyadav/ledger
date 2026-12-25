import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Briefcase,
  ChevronDown,
  ClipboardList,
  History,
  KeyRound,
  LogOut,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  UploadCloud,
  Users,
  X,
} from 'lucide-react';
import { Can } from './components/Can';
import { ClientAccessModal } from './components/ClientAccessModal';
import { HistoryFlowchart } from './components/HistoryFlowchart';
import { NotificationBell } from './components/NotificationBell';
import { ProtectedRoute } from './components/ProtectedRoute';
import { Security2FAModal } from './components/Security2FAModal';
import { SignOffStampBar } from './components/SignOffStampBar';
import { AuthProvider, defaultHomeForRole, useAuth } from './context/AuthContext';
import { api } from './services/api';
import { ClientPortalPage } from './pages/ClientPortalPage';
import { ForgotPasswordPage } from './pages/ForgotPasswordPage';
import { InvestigationPage } from './pages/InvestigationPage';
import { LoginPage } from './pages/LoginPage';
import { ResetPasswordPage } from './pages/ResetPasswordPage';
import { TriageDashboardPage } from './pages/TriageDashboardPage';
import { UploadMappingPage } from './pages/UploadMappingPage';
import type { Audit, AuditLogEntry, AuditRunEntry, HistoryGraphResponse, SeedDemosResponse } from './types/audit';

type Tab = 'upload' | 'analytics' | 'investigation' | 'logs';

function AuditorWorkspace() {
  const { user, logout } = useAuth();
  const [audits, setAudits] = useState<Audit[]>([]);
  const [selectedAudit, setSelectedAudit] = useState<Audit | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>('upload');
  const [severityFilter, setSeverityFilter] = useState<string>('All');
  const [ruleFilter, setRuleFilter] = useState<string>('All');
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [runs, setRuns] = useState<AuditRunEntry[]>([]);
  const [historyGraph, setHistoryGraph] = useState<HistoryGraphResponse | null>(null);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [auditSearch, setAuditSearch] = useState('');
  const [clientFilter, setClientFilter] = useState<string>('ALL');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [seedingDemos, setSeedingDemos] = useState(false);
  const [seedToast, setSeedToast] = useState<string | null>(null);
  const [showClientAccessModal, setShowClientAccessModal] = useState(false);
  const [show2faModal, setShow2faModal] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const loadAudits = useCallback(async () => {
    try {
      const list = await api.listAudits();
      setAudits(list);
      if (list.length > 0) {
        setSelectedAudit((prev) => {
          if (prev) return prev;
          if (list[0].summary_json) {
            setActiveTab('analytics');
          }
          return list[0];
        });
      }
      return list;
    } catch {
      return [];
    }
  }, []);

  const handleDemosSeeded = useCallback(
    async (res: SeedDemosResponse) => {
      const list = await loadAudits();
      if (list.length > 0) {
        setSelectedAudit((prev) => {
          if (prev) return prev;
          const firstCreated = res.created[0]?.audit_id;
          return list.find((a) => a.id === firstCreated) || list[0];
        });
      }
      setSeedToast(res.message);
    },
    [loadAudits],
  );

  const handleSeedDemosFromHeader = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setSeedingDemos(true);
    try {
      const res = await api.seedDemoAudits(4);
      await handleDemosSeeded(res);
      setDropdownOpen(false);
    } catch (err) {
      setSeedToast(err instanceof Error ? err.message : 'Failed to seed demo audits');
    } finally {
      setSeedingDemos(false);
    }
  };

  useEffect(() => {
    if (!seedToast) return;
    const t = window.setTimeout(() => setSeedToast(null), 6000);
    return () => window.clearTimeout(t);
  }, [seedToast]);

  useEffect(() => {
    loadAudits();
  }, [loadAudits]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, []);

  useEffect(() => {
    setLogs([]);
    setRuns([]);
    setHistoryGraph(null);
    if (activeTab === 'logs' && selectedAudit) {
      api.listLogs(selectedAudit.id).then(setLogs).catch(() => {});
      api.listRuns(selectedAudit.id).then(setRuns).catch(() => {});
      api.getHistoryGraph(selectedAudit.id).then(setHistoryGraph).catch(() => {});
    }
  }, [activeTab, selectedAudit]);

  const handleSelectAudit = (audit: Audit) => {
    setSelectedAudit(audit);
    setDropdownOpen(false);
    setLogs([]);
    if (!audit.summary_json && (activeTab === 'analytics' || activeTab === 'investigation')) {
      setActiveTab('upload');
    }
  };

  const handleAuditUpdated = (updated: Audit) => {
    setSelectedAudit(updated);
    setAudits((prev) => {
      const exists = prev.some((a) => a.id === updated.id);
      return exists ? prev.map((a) => (a.id === updated.id ? updated : a)) : [updated, ...prev];
    });
    if (!updated.summary_json && (activeTab === 'analytics' || activeTab === 'investigation')) {
      setActiveTab('upload');
    }
  };

  const handleDeleteAudit = async (e: React.MouseEvent, audit: Audit) => {
    e.stopPropagation();
    const confirmed = window.confirm(
      `Delete engagement "${audit.name}" (${audit.financial_year})? This will permanently remove its datasets and findings.`,
    );
    if (!confirmed) return;

    setDeletingId(audit.id);
    try {
      await api.deleteAudit(audit.id);
    } catch {
      // Even if already absent on server, keep UI consistent
    } finally {
      setDeletingId(null);
    }

    const remaining = audits.filter((a) => a.id !== audit.id);
    setAudits(remaining);
    if (selectedAudit?.id === audit.id) {
      const fallback = remaining[0] || null;
      setSelectedAudit(fallback);
      if (!fallback) {
        setActiveTab('upload');
      } else if (!fallback.summary_json && activeTab === 'investigation') {
        setActiveTab('analytics');
      }
    }
    if (remaining.length === 0) {
      setDropdownOpen(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-slate-900 text-white shadow-sm">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-sky-500 text-slate-950">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-base font-bold tracking-tight">LedgerPulse</span>
                <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                  CAATs v1.0
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                100% Explainable Ledger Exceptions · Cryptographically Traceable
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div ref={dropdownRef} className="relative">
              <button
                type="button"
                onClick={() => setDropdownOpen((open) => !open)}
                aria-haspopup="listbox"
                aria-expanded={dropdownOpen}
                className="inline-flex max-w-xs items-center justify-between gap-2 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:border-slate-500 focus:border-sky-400 focus:outline-none"
              >
                <span className="truncate">
                  {selectedAudit
                    ? `${selectedAudit.name} (${selectedAudit.financial_year})`
                    : audits.length === 0
                      ? 'Engagements (0)'
                      : 'Select engagement'}
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform ${
                    dropdownOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {dropdownOpen && (
                <div
                  role="listbox"
                  className="absolute right-0 z-40 mt-1.5 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-slate-700 bg-slate-800 py-1 shadow-xl"
                >
                    <div className="border-b border-slate-700/80 px-3 py-2">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        Engagement Workspaces ({audits.length})
                      </div>
                      <div className="relative mt-1.5">
                        <Search className="pointer-events-none absolute left-2 top-2 h-3 w-3 text-slate-400" />
                        <input
                          type="text"
                          value={auditSearch}
                          onChange={(e) => setAuditSearch(e.target.value)}
                          onClick={(e) => e.stopPropagation()}
                          placeholder="Filter by engagement or client..."
                          className="w-full rounded-md border border-slate-600 bg-slate-900 py-1 pl-6 pr-2 text-[11px] text-white placeholder:text-slate-400 focus:border-sky-400 focus:outline-none"
                        />
                      </div>
                      {Array.from(new Set(audits.map((a) => a.client_name))).length > 1 && (
                        <div className="mt-1.5 flex flex-wrap gap-1" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            onClick={() => setClientFilter('ALL')}
                            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              clientFilter === 'ALL'
                                ? 'bg-sky-500 text-slate-950'
                                : 'bg-slate-700 text-slate-300 hover:text-white'
                            }`}
                          >
                            All Clients
                          </button>
                          {Array.from(new Set(audits.map((a) => a.client_name))).map((cname) => (
                            <button
                              key={cname}
                              type="button"
                              onClick={() => setClientFilter(cname)}
                              className={`max-w-[120px] truncate rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                clientFilter === cname
                                  ? 'bg-sky-500 text-slate-950'
                                  : 'bg-slate-700 text-slate-300 hover:text-white'
                              }`}
                            >
                              {cname}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <ul className="max-h-72 overflow-y-auto divide-y divide-slate-700/50">
                      {audits
                        .filter((a) => {
                          if (clientFilter !== 'ALL' && a.client_name !== clientFilter) return false;
                          const q = auditSearch.trim().toLowerCase();
                          if (!q) return true;
                          return (
                            a.name.toLowerCase().includes(q) ||
                            a.client_name.toLowerCase().includes(q) ||
                            a.financial_year.toLowerCase().includes(q)
                          );
                        })
                        .map((a) => {
                        const isActive = selectedAudit?.id === a.id;
                        return (
                          <li
                            key={a.id}
                            role="option"
                            aria-selected={isActive}
                            onClick={() => handleSelectAudit(a)}
                            className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs transition-colors ${
                              isActive
                                ? 'bg-slate-700/80 text-white'
                                : 'text-slate-300 hover:bg-slate-700/40 hover:text-white'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium">
                                {a.name} ({a.financial_year})
                              </div>
                              <div className="truncate text-[10px] text-slate-400">{a.client_name}</div>
                            </div>
                            <Can roles={['AUDITOR']}>
                              <button
                                type="button"
                                onClick={(e) => handleDeleteAudit(e, a)}
                                disabled={deletingId === a.id || a.lock_status === 'FINALIZED_LOCKED'}
                                title={a.lock_status === 'FINALIZED_LOCKED' ? 'Finalized & Locked' : `Delete ${a.name}`}
                                aria-label={`Delete ${a.name}`}
                                className="shrink-0 rounded p-1 text-slate-400 transition-colors hover:bg-slate-700 hover:text-red-400 disabled:opacity-40"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </Can>
                          </li>
                        );
                      })}
                      {audits.length === 0 && (
                        <li className="px-3 py-4 text-center text-[11px] text-slate-400">
                          No engagements yet. Seed 4 realistic demo audits below or create a blank workspace.
                        </li>
                      )}
                    </ul>
                    <Can roles={['AUDITOR']}>
                      <div className="border-t border-slate-700/80 px-3 py-2">
                        <button
                          type="button"
                          onClick={handleSeedDemosFromHeader}
                          disabled={seedingDemos}
                          className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-[11px] font-bold text-slate-950 transition-colors hover:bg-emerald-400 disabled:opacity-60"
                        >
                          <Sparkles className="h-3.5 w-3.5" />
                          {seedingDemos ? 'Generating 4 Demo Audits...' : 'Load Demo Audits (4)'}
                        </button>
                      </div>
                    </Can>
                  </div>
                )}
              </div>

            <Can roles={['AUDITOR']}>
              <nav className="flex items-center gap-1 rounded-lg bg-slate-800 p-1">
                <button
                  onClick={() => setActiveTab('upload')}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                    activeTab === 'upload' ? 'bg-white text-slate-900' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  <UploadCloud className="h-3.5 w-3.5" />
                  Ingestion &amp; Mapping
                </button>
                <button
                  onClick={() => setActiveTab('analytics')}
                  disabled={!selectedAudit}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
                    activeTab === 'analytics' ? 'bg-white text-slate-900' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  <BarChart3 className="h-3.5 w-3.5" />
                  Executive Analytics
                </button>
                <button
                  onClick={() => {
                    setSeverityFilter('All');
                    setRuleFilter('All');
                    setActiveTab('investigation');
                  }}
                  disabled={!selectedAudit?.summary_json}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
                    activeTab === 'investigation' ? 'bg-white text-slate-900' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  <ClipboardList className="h-3.5 w-3.5" />
                  Investigation Workspace
                </button>
                <button
                  onClick={() => setActiveTab('logs')}
                  disabled={!selectedAudit}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
                    activeTab === 'logs' ? 'bg-white text-slate-900' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  <History className="h-3.5 w-3.5" />
                  Audit Trail
                </button>
              </nav>

              <button
                type="button"
                onClick={() => setShowClientAccessModal(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-sky-300 hover:bg-slate-700"
                title="Manage Client Accounts & Engagement Access"
              >
                <Users className="h-3.5 w-3.5" />
                Client Access
              </button>
            </Can>

            {user && (
              <>
                <NotificationBell
                  onSelectNotification={(notif) => {
                    if (notif.audit_id) {
                      const match = audits.find((a) => a.id === notif.audit_id);
                      if (match) handleSelectAudit(match);
                      if (notif.type === 'PBC_UPLOADED') {
                        setShowClientAccessModal(true);
                      } else if (notif.type === 'CLIENT_INQUIRY_REPLY' && match?.summary_json) {
                        setActiveTab('investigation');
                      }
                    }
                  }}
                />
                <div className="flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800/90 px-2.5 py-1">
                  <Briefcase className="h-3.5 w-3.5 text-emerald-400" />
                  <div className="leading-tight">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-white">
                      <span className="max-w-[120px] truncate">{user.full_name}</span>
                      <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[9px] font-bold text-emerald-300">
                        AUDITOR
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShow2faModal(true)}
                    className="ml-1 inline-flex items-center gap-1 rounded bg-slate-700 px-2 py-1 text-[10px] font-semibold text-emerald-200 hover:bg-slate-600"
                    title="Security & 2FA Settings"
                  >
                    <KeyRound className="h-3 w-3" />
                    2FA
                  </button>
                  <button
                    type="button"
                    onClick={logout}
                    className="inline-flex items-center gap-1 rounded bg-slate-700 px-2 py-1 text-[10px] font-semibold text-slate-200 hover:bg-red-950 hover:text-red-300"
                  >
                    <LogOut className="h-3 w-3" />
                    Sign Out
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        {selectedAudit && (
          <div className="mb-4">
            <SignOffStampBar audit={selectedAudit} onAuditUpdated={handleAuditUpdated} />
          </div>
        )}
        {seedToast && (
          <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-900 shadow-sm">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-emerald-600" />
              <span>{seedToast}</span>
            </div>
            <button
              type="button"
              onClick={() => setSeedToast(null)}
              aria-label="Dismiss notification"
              className="rounded p-0.5 text-emerald-700 hover:bg-emerald-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        {activeTab === 'upload' && (
          <UploadMappingPage
            key={selectedAudit?.id || 'new-workspace'}
            audit={selectedAudit}
            onAuditUpdated={handleAuditUpdated}
            onAnalysisComplete={() => setActiveTab('analytics')}
            onDemosSeeded={handleDemosSeeded}
          />
        )}

        {activeTab === 'analytics' && selectedAudit && (
          <TriageDashboardPage
            key={selectedAudit.id}
            audit={selectedAudit}
            onAuditUpdated={handleAuditUpdated}
            onNavigateInvestigation={(sev = 'All', r = 'All') => {
              setSeverityFilter(sev);
              setRuleFilter(r);
              setActiveTab('investigation');
            }}
          />
        )}

        {activeTab === 'investigation' && selectedAudit && (
          <InvestigationPage
            key={selectedAudit.id}
            audit={selectedAudit}
            initialSeverity={severityFilter}
            initialRule={ruleFilter}
            onAuditUpdated={handleAuditUpdated}
          />
        )}

        {activeTab === 'logs' && selectedAudit && (
          <div className="space-y-6">
            <HistoryFlowchart graph={historyGraph} />

            {/* CAATs Execution Runs (audit_runs) */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="mb-4 flex items-center gap-2">
                <Activity className="h-4 w-4 text-sky-600" />
                <h2 className="text-base font-semibold text-slate-900">CAATs Execution History (audit_runs)</h2>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase text-slate-500">
                    <tr>
                      <th className="px-3 py-2">Executed At (UTC)</th>
                      <th className="px-3 py-2">Run ID</th>
                      <th className="px-3 py-2">Actor</th>
                      <th className="px-3 py-2">Rules Executed</th>
                      <th className="px-3 py-2">Findings Summary</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {runs.map((run) => (
                      <tr key={run.id} className="hover:bg-slate-50">
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-500">
                          {run.executed_at.replace('T', ' ').slice(0, 19)}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-700">{run.id.slice(0, 8)}...</td>
                        <td className="px-3 py-2 text-slate-700">{run.actor}</td>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap gap-1">
                            {run.rules_executed_json.map((r) => (
                              <span
                                key={r.rule_id}
                                className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700"
                              >
                                {r.rule_id}: {r.finding_count} ({r.duration_ms}ms)
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-600">
                          {JSON.stringify(run.summary_json)}
                        </td>
                      </tr>
                    ))}
                    {runs.length === 0 && (
                      <tr>
                        <td colSpan={5} className="px-3 py-6 text-center text-slate-400">
                          No CAAT execution runs recorded yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="mb-4 flex items-center gap-2">
              <Activity className="h-4 w-4 text-slate-700" />
              <h2 className="text-base font-semibold text-slate-900">Immutable Audit Log Trail</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase text-slate-500">
                  <tr>
                    <th className="px-3 py-2">Timestamp (UTC)</th>
                    <th className="px-3 py-2">Action</th>
                    <th className="px-3 py-2">Actor</th>
                    <th className="px-3 py-2">Tx Ref</th>
                    <th className="px-3 py-2">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {logs.map((log) => (
                    <tr key={log.id} className="hover:bg-slate-50">
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-500">
                        {log.created_at.replace('T', ' ').slice(0, 19)}
                      </td>
                      <td className="px-3 py-2">
                        <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-800">
                          {log.action}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-slate-700">{log.actor}</td>
                      <td className="px-3 py-2 font-mono text-slate-700">{log.transaction_id || '-'}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-600">
                        {JSON.stringify(log.details_json)}
                      </td>
                    </tr>
                  ))}
                  {logs.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-slate-400">
                        No audit log events recorded yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
          </div>
        )}
      </main>
      <ClientAccessModal
        audits={audits}
        activeAudit={selectedAudit}
        open={showClientAccessModal}
        onClose={() => setShowClientAccessModal(false)}
        onSelectAudit={(auditId) => {
          const found = audits.find((a) => a.id === auditId);
          if (found) handleSelectAudit(found);
        }}
      />
      <Security2FAModal open={show2faModal} onClose={() => setShow2faModal(false)} />
    </div>
  );
}

function AppRoutes() {
  const { user, loading, currentPath, navigate } = useAuth();

  useEffect(() => {
    if (loading) return;
    if (currentPath === '/' || currentPath === '') {
      navigate(user ? defaultHomeForRole(user.role) : '/login', true);
    } else if ((currentPath === '/login' || currentPath === '/register') && user) {
      navigate(defaultHomeForRole(user.role), true);
    }
  }, [loading, user, currentPath, navigate]);

  if (currentPath === '/login' || currentPath === '/register') {
    return <LoginPage initialMode={currentPath === '/register' ? 'register' : 'login'} />;
  }

  if (currentPath === '/forgot-password') {
    return <ForgotPasswordPage />;
  }

  if (currentPath === '/reset-password') {
    return <ResetPasswordPage />;
  }

  if (currentPath === '/client-portal') {
    return (
      <ProtectedRoute allowedRoles={['CLIENT']}>
        <ClientPortalPage />
      </ProtectedRoute>
    );
  }

  return (
    <ProtectedRoute allowedRoles={['AUDITOR']}>
      <AuditorWorkspace />
    </ProtectedRoute>
  );
}

export function App() {
  return (
    <AuthProvider>
      <AppRoutes />
    </AuthProvider>
  );
}

export default App;
