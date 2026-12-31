import type { SessionStats } from '../services/api.ts';

export interface SessionCapacity {
  used: number;
  limit: number;
  full: boolean;
}

/** Only the gateway may supply its local limit. Scoped keys and old versions omit it. */
export function finiteSessionCapacity(stats?: SessionStats): SessionCapacity | null {
  const limit = stats?.maxConcurrentSessions;
  const used = stats?.occupiedSlots;
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    typeof used !== 'number' ||
    !Number.isInteger(used) ||
    used < 0
  )
    return null;
  return { limit, used, full: used >= limit };
}

/** Compatibility with older servers, without interpreting arbitrary transport errors as capacity. */
export function isSessionCapacityError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const apiError = error as Error & { code?: string; status?: number };
  return (
    apiError.code === 'SESSION_CAPACITY_REACHED' ||
    (apiError.status === 400 && /^Maximum concurrent sessions reached \(\d+\)/.test(error.message))
  );
}
