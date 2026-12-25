import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Briefcase,
  Building2,
  CheckCircle2,
  Eye,
  EyeOff,
  Info,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  ShieldCheck,
  Sparkles,
  User,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import type { UserRole } from '../types/audit';

interface Props {
  initialMode?: 'login' | 'register';
}

const DEMO_CREDS: Record<UserRole, { email: string; password: string; org: string }> = {
  AUDITOR: {
    email: 'auditor@ledgerpulse.local',
    password: 'Auditor@123',
    org: 'LedgerPulse Assurance LLP',
  },
  CLIENT: {
    email: 'client@meridianglobal.local',
    password: 'Client@123',
    org: 'Meridian Global Holdings',
  },
};

export const LoginPage: React.FC<Props> = ({ initialMode = 'login' }) => {
  const { login, register, currentPath, currentSearch, navigate } = useAuth();

  const [mode, setMode] = useState<'login' | 'register'>(initialMode);
  const [portalRole, setPortalRole] = useState<UserRole>('AUDITOR');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [organizationName, setOrganizationName] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [awaiting2fa, setAwaiting2fa] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const nextMode = currentPath === '/register' ? 'register' : 'login';
    setMode(nextMode);
    if (nextMode === 'register') {
      setPortalRole('AUDITOR');
    } else {
      const roleParam = new URLSearchParams(currentSearch).get('role');
      if (roleParam === 'CLIENT' || roleParam === 'AUDITOR') {
        setPortalRole(roleParam);
      }
    }
    setError(null);
  }, [currentPath, currentSearch]);

  const handleToggleMode = (nextMode: 'login' | 'register') => {
    setMode(nextMode);
    setAwaiting2fa(false);
    setTotpCode('');
    if (nextMode === 'register') {
      setPortalRole('AUDITOR');
    }
    setError(null);
    navigate(nextMode === 'register' ? '/register' : '/login');
  };

  const handleFillDemo = () => {
    const creds = DEMO_CREDS[portalRole];
    setEmail(creds.email);
    setPassword(creds.password);
    if (mode === 'register') {
      setOrganizationName(creds.org);
    }
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setError('Please enter a valid work email address.');
      return;
    }
    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (mode === 'register') {
      if (fullName.trim().length < 2) {
        setError('Please enter your full name.');
        return;
      }
      if (organizationName.trim().length < 2) {
        setError('Please enter your audit firm or practice name.');
        return;
      }
    }

    setSubmitting(true);
    try {
      if (mode === 'login') {
        const res = await login(trimmedEmail, password, portalRole, awaiting2fa ? totpCode.trim() : undefined);
        if (res.requires2fa) {
          setAwaiting2fa(true);
          setTotpCode('');
        }
      } else {
        await register({
          email: trimmedEmail,
          full_name: fullName.trim(),
          password,
          role: 'AUDITOR',
          organization_name: organizationName.trim(),
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const isAuditor = mode === 'register' ? true : portalRole === 'AUDITOR';

  return (
    <div className="flex min-h-screen bg-slate-950 text-slate-100">
      {/* Left Brand / Architecture Panel */}
      <div className="hidden flex-col justify-between border-r border-slate-800/80 bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 p-10 lg:flex lg:w-5/12 xl:w-1/2">
        <div>
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 ring-1 ring-emerald-400/40">
              <ShieldCheck className="h-6 w-6 text-emerald-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xl font-bold tracking-tight text-white">LedgerPulse</span>
                <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300 ring-1 ring-slate-700">
                  CAATs RBAC
                </span>
              </div>
              <p className="text-xs text-slate-400">
                100% Deterministic Audit Exceptions &amp; Cryptographic Evidence Chain
              </p>
            </div>
          </div>

          <div className="mt-14 max-w-lg space-y-6">
            <h1 className="text-3xl font-bold leading-tight tracking-tight text-white">
              One Auditor Workspace. <span className="text-emerald-400">Isolated Client Portals.</span>
            </h1>
            <p className="text-sm leading-relaxed text-slate-400">
              Auditors manage multiple client organizations from a single login—provisioning dedicated client accounts,
              assigning specific engagements, running DuckDB CAATs, and exporting 6-tab formula working papers.
            </p>

            <div className="space-y-3 pt-2">
              <div className="flex items-start gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                <Briefcase className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
                <div>
                  <div className="text-xs font-semibold text-white">Auditor Portal (1-to-Many Management)</div>
                  <p className="mt-0.5 text-xs text-slate-400">
                    Create and switch between client engagements, provision client credentials, run CAATs, simulate
                    What-If thresholds, and review exceptions.
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                <Building2 className="mt-0.5 h-5 w-5 shrink-0 text-sky-400" />
                <div>
                  <div className="text-xs font-semibold text-white">Client Portal (Auditor-Provisioned Access)</div>
                  <p className="mt-0.5 text-xs text-slate-400">
                    Clients sign in with credentials issued by their Auditor and interact strictly with their assigned
                    engagements—uploading evidence, replying to inquiries, and downloading shared reports.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-4 text-[11px] text-slate-500">
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
            Bcrypt + Signed JWT
          </span>
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
            1-to-Many Auditor Scoping
          </span>
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
            Immutable Audit Logs
          </span>
        </div>
      </div>

      {/* Right Login / Register Card */}
      <div className="flex flex-1 flex-col items-center justify-center bg-slate-50 px-4 py-10 text-slate-900 sm:px-8">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-7 shadow-xl">
          {/* Mobile Brand Header */}
          <div className="mb-5 flex items-center justify-between lg:hidden">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-6 w-6 text-emerald-600" />
              <span className="text-lg font-bold text-slate-900">LedgerPulse</span>
            </div>
            <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-600">
              CAATs v1.0
            </span>
          </div>

          <div className="mb-5">
            <h2 className="text-xl font-bold text-slate-900">
              {mode === 'login' ? 'Sign in to LedgerPulse' : 'Create Auditor Account'}
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              {mode === 'login'
                ? 'Select your portal role below to continue.'
                : 'Register an internal Auditor workspace. Client logins are provisioned by their Auditor.'}
            </p>
          </div>

          {/* Role Switcher Toggle on /login; Auditor-Only Badge on /register */}
          {mode === 'login' ? (
            <div className="grid grid-cols-2 gap-2 rounded-xl border border-slate-200 bg-slate-100 p-1.5">
              <button
                type="button"
                onClick={() => {
                  setPortalRole('AUDITOR');
                  setError(null);
                }}
                className={`flex flex-col items-start rounded-lg p-2.5 text-left transition-all ${
                  isAuditor
                    ? 'bg-slate-900 text-white shadow-sm'
                    : 'text-slate-600 hover:bg-white/70 hover:text-slate-900'
                }`}
              >
                <div className="flex items-center gap-1.5 text-xs font-bold">
                  <Briefcase className={`h-3.5 w-3.5 ${isAuditor ? 'text-emerald-400' : 'text-slate-500'}`} />
                  Auditor Portal
                </div>
                <span className={`mt-1 text-[10px] leading-snug ${isAuditor ? 'text-slate-300' : 'text-slate-500'}`}>
                  Manage audits, run CAATs &amp; review exceptions
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setPortalRole('CLIENT');
                  setError(null);
                }}
                className={`flex flex-col items-start rounded-lg p-2.5 text-left transition-all ${
                  !isAuditor
                    ? 'bg-sky-700 text-white shadow-sm'
                    : 'text-slate-600 hover:bg-white/70 hover:text-slate-900'
                }`}
              >
                <div className="flex items-center gap-1.5 text-xs font-bold">
                  <Building2 className={`h-3.5 w-3.5 ${!isAuditor ? 'text-sky-200' : 'text-slate-500'}`} />
                  Client Portal
                </div>
                <span className={`mt-1 text-[10px] leading-snug ${!isAuditor ? 'text-sky-100' : 'text-slate-500'}`}>
                  Upload requested files &amp; respond to audit queries
                </span>
              </button>
            </div>
          ) : (
            <div className="flex items-start gap-2.5 rounded-xl border border-slate-200 bg-slate-900 p-3 text-white">
              <Briefcase className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              <div className="text-xs">
                <div className="font-bold">Auditor Account Registration</div>
                <p className="mt-0.5 text-[11px] text-slate-300">
                  Public registration is restricted to Auditor accounts. Clients receive logins directly from their Auditor.
                </p>
              </div>
            </div>
          )}

          {/* Client Portal Guidance Note (on /login -> Client Portal) */}
          {mode === 'login' && !isAuditor && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] text-sky-900">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-600" />
              <span>Use the email and password provided by your Auditor.</span>
            </div>
          )}

          {/* Demo Credentials Helper (login mode only) */}
          {mode === 'login' && (
            <div className="mt-3 flex items-center justify-between rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-2">
              <div className="text-[11px] text-slate-600">
                <span className="font-semibold text-slate-800">Demo {isAuditor ? 'Auditor' : 'Client'}:</span>{' '}
                <code className="font-mono text-[10px] text-slate-700">{DEMO_CREDS[portalRole].email}</code>
              </div>
              <button
                type="button"
                onClick={handleFillDemo}
                className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-100"
              >
                <Sparkles className="h-3 w-3 text-amber-500" />
                Use Demo
              </button>
            </div>
          )}

          {error && (
            <div className="mt-4 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-700">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="mt-4 space-y-3.5">
            {mode === 'register' && (
              <>
                <div>
                  <label className="block text-xs font-semibold text-slate-700">Full Name</label>
                  <div className="relative mt-1">
                    <User className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                    <input
                      type="text"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="e.g., Elena Vance, CPA"
                      className="w-full rounded-lg border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                      required
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700">Audit Firm / Practice Name</label>
                  <div className="relative mt-1">
                    <Building2 className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                    <input
                      type="text"
                      value={organizationName}
                      onChange={(e) => setOrganizationName(e.target.value)}
                      placeholder="e.g., LedgerPulse Assurance LLP"
                      className="w-full rounded-lg border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                      required
                    />
                  </div>
                </div>
              </>
            )}

            <div>
              <label className="block text-xs font-semibold text-slate-700">Work Email</label>
              <div className="relative mt-1">
                <Mail className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={isAuditor ? 'auditor@ledgerpulse.local' : 'client@meridianglobal.local'}
                  className="w-full rounded-lg border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                  required
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700">Password</label>
              <div className="relative mt-1">
                <Lock className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full rounded-lg border border-slate-300 bg-white py-2 pl-9 pr-10 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-2.5 top-2 rounded p-0.5 text-slate-400 hover:text-slate-700"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              {mode === 'login' && !awaiting2fa && (
                <div className="mt-1.5 flex justify-end">
                  <button
                    type="button"
                    onClick={() => navigate(`/forgot-password?role=${portalRole}`)}
                    className="text-xs font-semibold text-slate-600 hover:text-sky-700 hover:underline"
                  >
                    Forgot password?
                  </button>
                </div>
              )}
            </div>

            {mode === 'login' && awaiting2fa && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3.5">
                <div className="flex items-center justify-between">
                  <label className="flex items-center gap-1.5 text-xs font-bold text-emerald-950">
                    <KeyRound className="h-3.5 w-3.5 text-emerald-700" />
                    Two-Factor Verification Code
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setAwaiting2fa(false);
                      setTotpCode('');
                      setError(null);
                    }}
                    className="text-[11px] font-semibold text-slate-600 hover:underline"
                  >
                    Cancel 2FA
                  </button>
                </div>
                <p className="mt-1 text-[11px] text-emerald-800">
                  Enter the 6-digit code from your authenticator app to complete sign-in.
                </p>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={8}
                  autoFocus
                  required
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="123456"
                  className="mt-2 w-full rounded-lg border border-emerald-300 bg-white px-3 py-2 text-center font-mono text-base font-bold tracking-[0.35em] text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || (awaiting2fa && totpCode.trim().length < 6)}
              className={`mt-2 flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold text-white transition-colors disabled:opacity-60 ${
                isAuditor ? 'bg-slate-900 hover:bg-slate-800' : 'bg-sky-700 hover:bg-sky-600'
              }`}
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {mode === 'login' ? 'Authenticating...' : 'Creating Auditor Account...'}
                </>
              ) : (
                <>
                  <KeyRound className="h-4 w-4" />
                  {mode === 'login'
                    ? `Sign In to ${isAuditor ? 'Auditor Portal' : 'Client Portal'}`
                    : 'Create Auditor Account'}
                </>
              )}
            </button>
          </form>

          {/* Footer link: hidden on Client Portal login! */}
          {(mode === 'register' || isAuditor) && (
            <div className="mt-5 border-t border-slate-200 pt-4 text-center text-xs text-slate-600">
              {mode === 'login' ? (
                <>
                  New Audit Team Member?{' '}
                  <button
                    type="button"
                    onClick={() => handleToggleMode('register')}
                    className="font-semibold text-slate-900 underline decoration-slate-400 underline-offset-2 hover:text-sky-700"
                  >
                    Create Auditor Account
                  </button>
                </>
              ) : (
                <>
                  Already have an Auditor account?{' '}
                  <button
                    type="button"
                    onClick={() => handleToggleMode('login')}
                    className="font-semibold text-slate-900 underline decoration-slate-400 underline-offset-2 hover:text-sky-700"
                  >
                    Back to Sign In
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
