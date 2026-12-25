import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import {
  api,
  clearStoredToken,
  getStoredToken,
  registerForbiddenHandler,
  registerUnauthorizedHandler,
  setStoredToken,
} from '../services/api';
import type { UserProfile, UserRole } from '../types/audit';

interface AuthContextValue {
  user: UserProfile | null;
  loading: boolean;
  currentPath: string;
  currentSearch: string;
  navigate: (path: string, replace?: boolean) => void;
  login: (
    email: string,
    password: string,
    portalRole: UserRole,
    totpCode?: string,
  ) => Promise<{ requires2fa: boolean; user?: UserProfile }>;
  register: (payload: {
    email: string;
    full_name: string;
    password: string;
    role: UserRole;
    organization_name: string;
  }) => Promise<UserProfile>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const defaultHomeForRole = (role: UserRole): string =>
  role === 'AUDITOR' ? '/dashboard' : '/client-portal';

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [currentPath, setCurrentPath] = useState<string>(() => window.location.pathname || '/');
  const [currentSearch, setCurrentSearch] = useState<string>(() => window.location.search || '');
  const [forbiddenMessage, setForbiddenMessage] = useState<string | null>(null);

  const navigate = useCallback((path: string, replace = false) => {
    const normalized = path.startsWith('/') ? path : `/${path}`;
    const qIdx = normalized.indexOf('?');
    const pathnameOnly = qIdx >= 0 ? normalized.slice(0, qIdx) : normalized;
    const searchOnly = qIdx >= 0 ? normalized.slice(qIdx) : '';

    if (window.location.pathname + window.location.search !== normalized) {
      if (replace) {
        window.history.replaceState({}, '', normalized);
      } else {
        window.history.pushState({}, '', normalized);
      }
    }
    setCurrentPath(pathnameOnly || '/');
    setCurrentSearch(searchOnly);
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setCurrentPath(window.location.pathname || '/');
      setCurrentSearch(window.location.search || '');
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    registerUnauthorizedHandler(() => {
      clearStoredToken();
      setUser(null);
      navigate('/login', true);
    });

    let timer: number | undefined;
    registerForbiddenHandler((detail) => {
      setForbiddenMessage(
        detail && detail !== 'Insufficient role permissions'
          ? `You do not have permission to perform this action. (${detail})`
          : 'You do not have permission to perform this action.',
      );
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => setForbiddenMessage(null), 5000);
    });

    const bootstrap = async () => {
      const token = getStoredToken();
      if (!token) {
        setLoading(false);
        return;
      }
      try {
        const profile = await api.me();
        setUser(profile);
      } catch {
        clearStoredToken();
        setUser(null);
      } finally {
        setLoading(false);
      }
    };
    bootstrap();
    return () => {
      if (timer) window.clearTimeout(timer);
    };
  }, [navigate]);

  const login = useCallback(
    async (
      email: string,
      password: string,
      portalRole: UserRole,
      totpCode?: string,
    ): Promise<{ requires2fa: boolean; user?: UserProfile }> => {
      const res = await api.login({
        email,
        password,
        portal_role: portalRole,
        totp_code: totpCode,
      });
      if (res.requires_2fa || !res.access_token || !res.user) {
        return { requires2fa: true };
      }
      setStoredToken(res.access_token);
      setUser(res.user);
      navigate(defaultHomeForRole(res.user.role), true);
      return { requires2fa: false, user: res.user };
    },
    [navigate],
  );

  const register = useCallback(
    async (payload: {
      email: string;
      full_name: string;
      password: string;
      role: UserRole;
      organization_name: string;
    }): Promise<UserProfile> => {
      const res = await api.register(payload);
      if (!res.access_token || !res.user) {
        throw new Error('Registration returned incomplete credentials.');
      }
      setStoredToken(res.access_token);
      setUser(res.user);
      navigate(defaultHomeForRole(res.user.role), true);
      return res.user;
    },
    [navigate],
  );

  const refreshProfile = useCallback(async () => {
    try {
      const profile = await api.me();
      setUser(profile);
    } catch {
      // ignore
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // ignore network error on logout
    } finally {
      clearStoredToken();
      setUser(null);
      navigate('/login', true);
    }
  }, [navigate]);

  return (
    <AuthContext.Provider value={{ user, loading, currentPath, currentSearch, navigate, login, register, logout, refreshProfile }}>
      {children}
      {forbiddenMessage && (
        <div
          role="alert"
          className="fixed bottom-5 right-5 z-[100] flex max-w-md items-start gap-2.5 rounded-xl border border-rose-300 bg-rose-950 px-4 py-3 text-xs text-rose-100 shadow-2xl"
        >
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <div className="flex-1 leading-relaxed">{forbiddenMessage}</div>
          <button
            type="button"
            onClick={() => setForbiddenMessage(null)}
            className="rounded p-0.5 text-rose-300 hover:bg-rose-900 hover:text-white"
            aria-label="Dismiss permission warning"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextValue => {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
};
