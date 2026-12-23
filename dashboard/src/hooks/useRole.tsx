import { createContext, useContext } from 'react';
import type { RoleContextType } from '../types/role';

export type { UserRole, RoleContextType } from '../types/role';

export const RoleContext = createContext<RoleContextType | undefined>(undefined);

export function useRole(): RoleContextType {
  const context = useContext(RoleContext);
  if (context === undefined) {
    throw new Error('useRole must be used within a RoleProvider');
  }
  return context;
}

const NONE: readonly string[] = [];

/**
 * The capabilities the active key is blocked from. A page sends no request the gateway is known to refuse it, since
 * every refusal is audited as a failed authentication. Outside a RoleProvider, or with no blocklist, none is blocked.
 */
export function useDeniedPermissions(): readonly string[] {
  return useContext(RoleContext)?.deniedPermissions ?? NONE;
}
