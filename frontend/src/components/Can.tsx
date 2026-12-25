import React from 'react';
import { useAuth } from '../context/AuthContext';
import type { UserRole } from '../types/audit';

interface CanProps {
  roles: UserRole[];
  fallback?: React.ReactNode;
  children: React.ReactNode;
}

export const Can: React.FC<CanProps> = ({ roles, fallback = null, children }) => {
  const { user } = useAuth();
  if (!user || !roles.includes(user.role)) {
    return <>{fallback}</>;
  }
  return <>{children}</>;
};
