import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  KeyRound,
  Lock,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { api } from '../services/api';
import type { TwoFaSetupResponse } from '../types/audit';

interface Props {
  open: boolean;
  onClose: () => void;
}

export const Security2FAModal: React.FC<Props> = ({ open, onClose }) => {
  const { user, refreshProfile } = useAuth();
  const [setupData, setSetupData] = useState<TwoFaSetupResponse | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [disablePassword, setDisablePassword] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setSetupData(null);
      setTotpCode('');
      setDisablePassword('');
      setDisableCode('');
      setError(null);
      setNotice(null);
    }
  }, [open]);

  if (!open || !user) return null;

  const isEnabled = Boolean(user.is_2fa_enabled);

  const handleStartSetup = async () => {
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.setup2fa();
      setSetupData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to initialize 2FA setup');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyEnable = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.verifyEnable2fa(totpCode.trim());
      setNotice(res.message);
      setSetupData(null);
      setTotpCode('');
      await refreshProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setLoading(false);
    }
  };

  const handleDisable = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.disable2fa({
        password: disablePassword || undefined,
        totp_code: disableCode.trim() || undefined,
      });
      setNotice(res.message);
      setDisablePassword('');
      setDisableCode('');
      await refreshProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disable 2FA');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[1px]">
      <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-900 px-6 py-4 text-white">
          <div className="flex items-center gap-2.5">
            <KeyRound className="h-5 w-5 text-emerald-400" />
            <div>
              <h3 className="text-sm font-bold">Account Security &amp; 2FA (TOTP)</h3>
              <p className="text-[11px] text-slate-300">
                {user.email} · {user.role}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-6 text-xs">
          <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className={`h-4 w-4 ${isEnabled ? 'text-emerald-600' : 'text-slate-400'}`} />
              <span className="font-semibold text-slate-900">Two-Factor Authentication Status</span>
            </div>
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                isEnabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-700'
              }`}
            >
              {isEnabled ? 'ENABLED' : 'DISABLED'}
            </span>
          </div>

          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {notice && (
            <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-800">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{notice}</span>
            </div>
          )}

          {!isEnabled ? (
            !setupData ? (
              <div className="space-y-3 rounded-xl border border-slate-200 p-4">
                <p className="leading-relaxed text-slate-600">
                  Protect your LedgerPulse account using Google Authenticator, Authy, or 1Password TOTP verification codes on every sign-in.
                </p>
                <button
                  type="button"
                  disabled={loading}
                  onClick={handleStartSetup}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  <KeyRound className="h-3.5 w-3.5 text-emerald-400" />
                  {loading ? 'Generating Secret...' : 'Set Up Authenticator 2FA'}
                </button>
              </div>
            ) : (
              <form onSubmit={handleVerifyEnable} className="space-y-4 rounded-xl border border-slate-200 p-4">
                <div className="flex flex-col items-center gap-3 sm:flex-row">
                  <img
                    src={setupData.qr_code_data_url}
                    alt="2FA Authenticator QR Code"
                    className="h-36 w-36 rounded-lg border border-slate-200 bg-white p-1"
                  />
                  <div className="flex-1 space-y-2">
                    <p className="font-semibold text-slate-900">1. Scan QR Code with Authenticator App</p>
                    <p className="text-[11px] text-slate-600">
                      Or manually enter this setup key into Google Authenticator / Authy:
                    </p>
                    <div className="flex items-center gap-1.5">
                      <code className="flex-1 rounded bg-slate-100 px-2.5 py-1.5 font-mono text-[11px] font-bold text-slate-900">
                        {setupData.secret}
                      </code>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(setupData.secret);
                          setCopiedSecret(true);
                          window.setTimeout(() => setCopiedSecret(false), 2000);
                        }}
                        className="rounded border border-slate-300 px-2 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        {copiedSecret ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700">2. Enter 6-Digit Verification Code</label>
                  <div className="mt-1.5 flex gap-2">
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={8}
                      required
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value)}
                      placeholder="123456"
                      className="w-40 rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm tracking-widest text-slate-900"
                    />
                    <button
                      type="submit"
                      disabled={loading || totpCode.trim().length < 6}
                      className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      {loading ? 'Verifying...' : 'Verify & Enable 2FA'}
                    </button>
                  </div>
                </div>
              </form>
            )
          ) : (
            <form onSubmit={handleDisable} className="space-y-3 rounded-xl border border-rose-200 bg-rose-50/40 p-4">
              <div className="flex items-center gap-1.5 font-bold text-rose-900">
                <Lock className="h-3.5 w-3.5" />
                Disable Two-Factor Authentication
              </div>
              <p className="text-[11px] text-slate-600">
                Confirm your account password or current 6-digit authenticator code to disable 2FA.
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  type="password"
                  value={disablePassword}
                  onChange={(e) => setDisablePassword(e.target.value)}
                  placeholder="Account password"
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
                />
                <input
                  type="text"
                  inputMode="numeric"
                  value={disableCode}
                  onChange={(e) => setDisableCode(e.target.value)}
                  placeholder="Or 6-digit 2FA code"
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs"
                />
              </div>
              <button
                type="submit"
                disabled={loading || (!disablePassword && !disableCode.trim())}
                className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-50"
              >
                {loading ? 'Disabling...' : 'Disable 2FA'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
