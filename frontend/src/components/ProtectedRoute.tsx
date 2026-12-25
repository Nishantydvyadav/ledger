import React, { useEffect } from 'react';
import { Loader2 } from 'lucide-react';
import { defaultHomeForRole, useAuth } from '../context/AuthContext';
import type { UserRole } from '../types/audit';

interface Props {
  allowedRoles?: UserRole[];
  children: React.ReactNode;
}

export const ProtectedRoute: React.FC<Props> = ({ allowedRoles, children }) => {
  const { user, loading, currentPath, navigate } = useAuth();

  useEffect(() => {
    if (loading) return;
    if (!user) {
      if (currentPath !== '/login' && currentPath !== '/register') {
        navigate('/login', true);
      }
      return;
    }
    if (allowedRoles && !allowedRoles.includes(user.role)) {
      navigate(defaultHomeForRole(user.role), true);
    }
  }, [loading, user, allowedRoles, currentPath, navigate]);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-slate-200">
        <div className="flex items-center gap-2.5 text-sm font-medium">
          <Loader2 className="h-5 w-5 animate-spin text-emerald-400" />
          Verifying LedgerPulse session...
        </div>
      </div>
    );
  }

  if (!user) return null;
  if (allowedRoles && !allowedRoles.includes(user.role)) return null;
  return <>{children}</>;
};
