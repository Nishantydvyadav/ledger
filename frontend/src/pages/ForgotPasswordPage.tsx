import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Briefcase,
  Building2,
  CheckCircle2,
  ExternalLink,
  Loader2,
  Mail,
  Send,
  ShieldCheck,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { api } from '../services/api';
import type { UserRole } from '../types/audit';

export const ForgotPasswordPage: React.FC = () => {
  const { currentSearch, navigate } = useAuth();
  const [portalRole, setPortalRole] = useState<UserRole>('AUDITOR');
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [devResetUrl, setDevResetUrl] = useState<string | null>(null);

  useEffect(() => {
    const roleParam = new URLSearchParams(currentSearch).get('role');
    if (roleParam === 'CLIENT' || roleParam === 'AUDITOR') {
      setPortalRole(roleParam);
    }
  }, [currentSearch]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);
    setDevResetUrl(null);

    const trimmed = email.trim();
    if (!trimmed || !trimmed.includes('@')) {
      setError('Please enter a valid work email address.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.forgotPassword(trimmed, portalRole);
      setSuccessMsg(res.message);
      if (res.dev_reset_url) {
        setDevResetUrl(res.dev_reset_url);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to process password reset request.');
    } finally {
      setSubmitting(false);
    }
  };

  const openDevLink = () => {
    if (!devResetUrl) return;
    try {
      const urlObj = new URL(devResetUrl, window.location.origin);
      navigate(`${urlObj.pathname}${urlObj.search}`);
    } catch {
      navigate(devResetUrl);
    }
  };

  const isAuditor = portalRole === 'AUDITOR';

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-950 px-4 py-10 text-slate-900">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-white p-7 shadow-2xl">
        <div className="mb-5 flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-900 text-emerald-400">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-bold text-slate-900">Reset Your Password</h1>
            <p className="text-xs text-slate-500">LedgerPulse Auditor &amp; Client Account Recovery</p>
          </div>
        </div>

        {/* Role Switcher */}
        <div className="grid grid-cols-2 gap-2 rounded-xl border border-slate-200 bg-slate-100 p-1.5">
          <button
            type="button"
            onClick={() => {
              setPortalRole('AUDITOR');
              setError(null);
            }}
            className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold transition-all ${
              isAuditor ? 'bg-slate-900 text-white shadow-sm' : 'text-slate-600 hover:bg-white/70'
            }`}
          >
            <Briefcase className={`h-3.5 w-3.5 ${isAuditor ? 'text-emerald-400' : 'text-slate-500'}`} />
            Auditor Portal
          </button>
          <button
            type="button"
            onClick={() => {
              setPortalRole('CLIENT');
              setError(null);
            }}
            className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold transition-all ${
              !isAuditor ? 'bg-sky-700 text-white shadow-sm' : 'text-slate-600 hover:bg-white/70'
            }`}
          >
            <Building2 className={`h-3.5 w-3.5 ${!isAuditor ? 'text-sky-200' : 'text-slate-500'}`} />
            Client Portal
          </button>
        </div>

        {error && (
          <div className="mt-4 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {successMsg && (
          <div className="mt-4 space-y-3">
            <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs text-emerald-800">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{successMsg}</span>
            </div>

            {devResetUrl && (
              <div className="rounded-xl border border-amber-200 bg-amber-50/90 p-3 text-xs text-amber-950">
                <div className="font-semibold text-amber-900">Dev Mode — Open Reset Link</div>
                <p className="mt-0.5 text-[11px] text-amber-800">
                  No SMTP server is configured in local mode. Click below to open your single-use reset link:
                </p>
                <button
                  type="button"
                  onClick={openDevLink}
                  className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-amber-900 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-amber-800"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open Password Reset Page
                </button>
              </div>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700">Account Work Email</label>
            <div className="relative mt-1">
              <Mail className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={isAuditor ? 'auditor@ledgerpulse.local' : 'client@meridianglobal.local'}
                className="w-full rounded-lg border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className={`flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold text-white transition-colors disabled:opacity-60 ${
              isAuditor ? 'bg-slate-900 hover:bg-slate-800' : 'bg-sky-700 hover:bg-sky-600'
            }`}
          >
            {submitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Sending Reset Link...
              </>
            ) : (
              <>
                <Send className="h-4 w-4" />
                Send Reset Link
              </>
            )}
          </button>
        </form>

        <div className="mt-5 border-t border-slate-200 pt-4 text-center">
          <button
            type="button"
            onClick={() => navigate(`/login?role=${portalRole}`)}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 hover:text-slate-950"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Sign In
          </button>
        </div>
      </div>
    </div>
  );
};
