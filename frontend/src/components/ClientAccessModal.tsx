import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Building2,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  KeyRound,
  Link2,
  Plus,
  Power,
  RefreshCw,
  ShieldCheck,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { PbcChecklistPanel } from './PbcChecklistPanel';
import { api } from '../services/api';
import type { Audit, ClientManagedAccount } from '../types/audit';

interface Props {
  audits: Audit[];
  activeAudit: Audit | null;
  open: boolean;
  onClose: () => void;
  onSelectAudit?: (auditId: string) => void;
}

const generateClientPassword = (): string => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = 'Lp!';
  for (let i = 0; i < 9; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
};

export const ClientAccessModal: React.FC<Props> = ({
  audits,
  activeAudit,
  open,
  onClose,
  onSelectAudit,
}) => {
  const [clients, setClients] = useState<ClientManagedAccount[]>([]);
  const [modalTab, setModalTab] = useState<'clients' | 'pbc'>('clients');
  const [pbcAuditId, setPbcAuditId] = useState<string>(activeAudit?.id || audits[0]?.id || '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add Client form state
  const [showAddForm, setShowAddForm] = useState(false);
  const [fullName, setFullName] = useState('');
  const [organizationName, setOrganizationName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newClientAuditIds, setNewClientAuditIds] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);

  // Copyable credentials card (after create or password reset)
  const [credentialsCard, setCredentialsCard] = useState<{
    title: string;
    email: string;
    password: string;
  } | null>(null);
  const [copiedCreds, setCopiedCreds] = useState(false);

  // Inline Assign Audits panel
  const [editingAssignClientId, setEditingAssignClientId] = useState<string | null>(null);
  const [assignAuditIds, setAssignAuditIds] = useState<string[]>([]);
  const [savingAssign, setSavingAssign] = useState(false);

  // Inline Reset Password confirmation / input
  const [resettingClientId, setResettingClientId] = useState<string | null>(null);

  const fetchClients = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api.listClients();
      setClients(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load client accounts');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      fetchClients();
      setCredentialsCard(null);
      setNotice(null);
      setError(null);
      setEditingAssignClientId(null);
      setPbcAuditId(activeAudit?.id || audits[0]?.id || '');
      setNewClientAuditIds(activeAudit ? [activeAudit.id] : []);
      if (activeAudit && !organizationName) {
        setOrganizationName(activeAudit.client_name);
      }
    }
  }, [open, activeAudit, fetchClients]);

  if (!open) return null;

  const toggleAuditId = (list: string[], id: string, setter: (next: string[]) => void) => {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  const handleCreateClient = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setCreating(true);
    try {
      const created = await api.createClient({
        full_name: fullName.trim(),
        organization_name: organizationName.trim(),
        email: email.trim(),
        password: password.trim() || undefined,
        audit_ids: newClientAuditIds,
      });
      setCredentialsCard({
        title: `Client Login Created for ${created.full_name} (${created.organization_name})`,
        email: created.email,
        password: created.temporary_password || password.trim(),
      });
      setCopiedCreds(false);
      setFullName('');
      setOrganizationName('');
      setEmail('');
      setPassword('');
      setShowAddForm(false);
      setNotice(`Provisioned client account ${created.email} with ${created.assigned_audit_count} assigned engagement(s).`);
      await fetchClients();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create client account');
    } finally {
      setCreating(false);
    }
  };

  const handleStartAssign = (client: ClientManagedAccount) => {
    setEditingAssignClientId(client.user_id);
    setAssignAuditIds(client.assigned_audits.map((a) => a.id));
    setError(null);
    setNotice(null);
  };

  const handleSaveAssign = async (client: ClientManagedAccount) => {
    setSavingAssign(true);
    setError(null);
    try {
      await api.assignClientAudits(client.user_id, assignAuditIds, 'set');
      setEditingAssignClientId(null);
      setNotice(`Updated engagement access for ${client.email}.`);
      await fetchClients();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update audit assignments');
    } finally {
      setSavingAssign(false);
    }
  };

  const handleResetPassword = async (client: ClientManagedAccount) => {
    setResettingClientId(client.user_id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.resetClientPassword(client.user_id);
      setCredentialsCard({
        title: `Password Reset for ${client.full_name} (${client.organization_name})`,
        email: res.email,
        password: res.temporary_password,
      });
      setCopiedCreds(false);
      setNotice(`Generated a new temporary password for ${res.email}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset client password');
    } finally {
      setResettingClientId(null);
    }
  };

  const handleToggleStatus = async (client: ClientManagedAccount) => {
    setError(null);
    setNotice(null);
    try {
      await api.updateClientStatus(client.user_id, !client.is_active);
      setNotice(
        `${client.email} has been ${!client.is_active ? 'activated' : 'deactivated'}.`,
      );
      await fetchClients();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update client status');
    }
  };

  const handleCopyCredentials = async () => {
    if (!credentialsCard) return;
    const text = `LedgerPulse Client Portal Login\nURL: ${window.location.origin}/login\nEmail: ${credentialsCard.email}\nPassword: ${credentialsCard.password}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCreds(true);
      window.setTimeout(() => setCopiedCreds(false), 2500);
    } catch {
      // clipboard fallback ignored
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[1px]">
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-900 px-6 py-4 text-white">
          <div className="flex items-center gap-2.5">
            <Users className="h-5 w-5 text-sky-400" />
            <div>
              <h3 className="text-sm font-bold">Client Accounts &amp; Engagement Access (1-to-Many)</h3>
              <p className="text-[11px] text-slate-300">
                Provision client logins, assign specific audits, reset passwords, or deactivate access
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {modalTab === 'clients' && (
              <button
                type="button"
                onClick={() => {
                  setShowAddForm((v) => !v);
                  setError(null);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400"
              >
                <UserPlus className="h-3.5 w-3.5" />
                {showAddForm ? 'Close Form' : '+ Add Client'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
              aria-label="Close Client Access modal"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Modal Sub-Tabs */}
        <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-6 py-2">
          <button
            type="button"
            onClick={() => setModalTab('clients')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
              modalTab === 'clients' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Users className="h-3.5 w-3.5" />
            Client Accounts ({clients.length})
          </button>
          <button
            type="button"
            onClick={() => setModalTab('pbc')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
              modalTab === 'pbc' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <ClipboardCheck className="h-3.5 w-3.5" />
            PBC Checklist
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 space-y-4 overflow-y-auto p-6 text-xs">
          {modalTab === 'pbc' ? (
            <PbcChecklistPanel
              mode="auditor"
              audit={audits.find((a) => a.id === pbcAuditId) || activeAudit || audits[0] || null}
              audits={audits}
              onSelectAuditId={setPbcAuditId}
            />
          ) : (
            <>
          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-red-700">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {notice && (
            <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-emerald-800">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{notice}</span>
            </div>
          )}

          {/* Copyable Credentials Banner */}
          {credentialsCard && (
            <div className="rounded-xl border border-sky-300 bg-sky-50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-bold text-sky-950">
                  <KeyRound className="h-4 w-4 text-sky-700" />
                  <span>{credentialsCard.title}</span>
                </div>
                <button
                  type="button"
                  onClick={handleCopyCredentials}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-700 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-sky-600"
                >
                  {copiedCreds ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedCreds ? 'Copied!' : 'Copy Credentials'}
                </button>
              </div>
              <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="rounded-lg border border-sky-200 bg-white px-3 py-2">
                  <div className="text-[10px] font-semibold uppercase text-slate-500">Client Portal Email</div>
                  <div className="mt-0.5 font-mono text-xs font-bold text-slate-900">{credentialsCard.email}</div>
                </div>
                <div className="rounded-lg border border-sky-200 bg-white px-3 py-2">
                  <div className="text-[10px] font-semibold uppercase text-slate-500">Password</div>
                  <div className="mt-0.5 font-mono text-xs font-bold text-slate-900">{credentialsCard.password}</div>
                </div>
              </div>
              <p className="mt-2 text-[11px] text-sky-800">
                Share these credentials directly with your client so they can sign in via the{' '}
                <strong>Client Portal</strong> tab.
              </p>
            </div>
          )}

          {/* Add Client Form */}
          {showAddForm && (
            <form
              onSubmit={handleCreateClient}
              className="space-y-3.5 rounded-xl border border-slate-200 bg-slate-50 p-4"
            >
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                  Provision New Client Portal Account
                </h4>
                <span className="text-[11px] text-slate-500">Scoped to your Auditor workspace</span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block font-semibold text-slate-700">Contact Full Name *</label>
                  <input
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="e.g., Sarah Jenkins"
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700">Client Company / Organization *</label>
                  <input
                    type="text"
                    required
                    value={organizationName}
                    onChange={(e) => setOrganizationName(e.target.value)}
                    placeholder="e.g., Meridian Global Holdings"
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700">Client Work Email *</label>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="e.g., finance@clientcorp.com"
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700">
                    Initial Password <span className="font-normal text-slate-400">(optional — auto-generated if blank)</span>
                  </label>
                  <div className="mt-1 flex gap-1.5">
                    <input
                      type="text"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Leave blank or click Generate"
                      className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                    />
                    <button
                      type="button"
                      onClick={() => setPassword(generateClientPassword())}
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      Generate
                    </button>
                  </div>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700">
                  Assign Engagements ({newClientAuditIds.length} selected)
                </label>
                {audits.length === 0 ? (
                  <p className="mt-1 text-[11px] text-slate-500">
                    No engagements created yet. You can still create the client and assign engagements later.
                  </p>
                ) : (
                  <div className="mt-1.5 grid max-h-36 grid-cols-1 gap-1.5 overflow-y-auto rounded-lg border border-slate-200 bg-white p-2.5 sm:grid-cols-2">
                    {audits.map((a) => (
                      <label
                        key={a.id}
                        className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-slate-50"
                      >
                        <input
                          type="checkbox"
                          checked={newClientAuditIds.includes(a.id)}
                          onChange={() => toggleAuditId(newClientAuditIds, a.id, setNewClientAuditIds)}
                          className="rounded border-slate-300 text-slate-900"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-semibold text-slate-900">{a.name}</div>
                          <div className="truncate text-[10px] text-slate-500">
                            {a.client_name} · {a.financial_year}
                          </div>
                        </div>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowAddForm(false)}
                  className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 font-semibold text-slate-700 hover:bg-slate-100"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {creating ? 'Creating Client...' : 'Create Client & Generate Credentials'}
                </button>
              </div>
            </form>
          )}

          {/* Managed Clients Table */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Your Provisioned Clients ({clients.length})
              </h4>
              <button
                type="button"
                onClick={fetchClients}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600 hover:text-slate-900"
              >
                <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>

            {loading && clients.length === 0 ? (
              <div className="rounded-xl border border-slate-200 p-8 text-center text-slate-500">
                Loading your client accounts...
              </div>
            ) : clients.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-slate-500">
                No client accounts created yet. Click <strong>+ Add Client</strong> above to provision portal access
                for a client.
              </div>
            ) : (
              <div className="overflow-hidden rounded-xl border border-slate-200">
                <table className="w-full border-collapse text-left">
                  <thead className="bg-slate-100 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                    <tr>
                      <th className="px-3.5 py-2.5">Client &amp; Organization</th>
                      <th className="px-3.5 py-2.5">Email</th>
                      <th className="px-3.5 py-2.5">Assigned Audits</th>
                      <th className="px-3.5 py-2.5">Status</th>
                      <th className="px-3.5 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 bg-white">
                    {clients.map((c) => (
                      <React.Fragment key={c.user_id}>
                        <tr className="hover:bg-slate-50/70">
                          <td className="px-3.5 py-3">
                            <div className="flex items-center gap-2">
                              <Building2 className="h-4 w-4 shrink-0 text-slate-400" />
                              <div>
                                <div className="font-semibold text-slate-900">{c.full_name}</div>
                                <div className="text-[11px] text-slate-500">{c.organization_name}</div>
                              </div>
                            </div>
                          </td>
                          <td className="px-3.5 py-3 font-mono text-[11px] text-slate-700">{c.email}</td>
                          <td className="px-3.5 py-3">
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-bold text-slate-800">
                                {c.assigned_audit_count}
                              </span>
                              {c.assigned_audits.slice(0, 2).map((a) => (
                                <button
                                  key={a.id}
                                  type="button"
                                  onClick={() => {
                                    if (onSelectAudit) {
                                      onSelectAudit(a.id);
                                      onClose();
                                    }
                                  }}
                                  className="max-w-[140px] truncate rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-800 ring-1 ring-sky-200 hover:bg-sky-100"
                                  title={`Switch to ${a.name}`}
                                >
                                  {a.name}
                                </button>
                              ))}
                              {c.assigned_audits.length > 2 && (
                                <span className="text-[10px] text-slate-400">
                                  +{c.assigned_audits.length - 2} more
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-3.5 py-3">
                            {c.is_active ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 ring-1 ring-emerald-200">
                                <ShieldCheck className="h-3 w-3" />
                                Active
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-700 ring-1 ring-rose-200">
                                Disabled
                              </span>
                            )}
                          </td>
                          <td className="px-3.5 py-3 text-right">
                            <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  editingAssignClientId === c.user_id
                                    ? setEditingAssignClientId(null)
                                    : handleStartAssign(c)
                                }
                                className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                              >
                                <Link2 className="h-3 w-3" />
                                Assign Audits
                              </button>
                              <button
                                type="button"
                                disabled={resettingClientId === c.user_id}
                                onClick={() => handleResetPassword(c)}
                                className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                              >
                                <KeyRound className="h-3 w-3" />
                                {resettingClientId === c.user_id ? 'Resetting...' : 'Reset PW'}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleToggleStatus(c)}
                                className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-semibold ${
                                  c.is_active
                                    ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100'
                                    : 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                                }`}
                              >
                                <Power className="h-3 w-3" />
                                {c.is_active ? 'Disable' : 'Enable'}
                              </button>
                            </div>
                          </td>
                        </tr>

                        {/* Inline Assign Audits Drawer Row */}
                        {editingAssignClientId === c.user_id && (
                          <tr className="bg-slate-50">
                            <td colSpan={5} className="px-4 py-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-semibold text-slate-800">
                                  Assign Engagements for {c.full_name} ({c.email})
                                </span>
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => setEditingAssignClientId(null)}
                                    className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700"
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    disabled={savingAssign}
                                    onClick={() => handleSaveAssign(c)}
                                    className="rounded bg-slate-900 px-3 py-1 text-[11px] font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                                  >
                                    {savingAssign ? 'Saving...' : 'Save Assignments'}
                                  </button>
                                </div>
                              </div>
                              {audits.length === 0 ? (
                                <p className="mt-2 text-[11px] text-slate-500">No owned engagements available.</p>
                              ) : (
                                <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                                  {audits.map((a) => (
                                    <label
                                      key={a.id}
                                      className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 ${
                                        assignAuditIds.includes(a.id)
                                          ? 'border-sky-300 bg-sky-50'
                                          : 'border-slate-200 bg-white'
                                      }`}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={assignAuditIds.includes(a.id)}
                                        onChange={() =>
                                          toggleAuditId(assignAuditIds, a.id, setAssignAuditIds)
                                        }
                                        className="rounded border-slate-300 text-slate-900"
                                      />
                                      <div className="min-w-0 flex-1">
                                        <div className="truncate font-semibold text-slate-900">{a.name}</div>
                                        <div className="truncate text-[10px] text-slate-500">
                                          {a.client_name} · {a.financial_year}
                                        </div>
                                      </div>
                                    </label>
                                  ))}
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
