import type { EngineFactory } from '../../engine/engine.factory';
import type { Session } from './entities/session.entity';

export type CredentialState = 'absent' | 'unknown' | 'current' | 'superseded';

export type CredentialStateRow = Pick<Session, 'pairedCredential' | 'pairedCredentialAt' | 'connectedAt'>;

type CredentialProbe = Pick<EngineFactory, 'hasAuthCredentials'> &
  Partial<Pick<EngineFactory, 'credentialFingerprint'>>;

function toEpochMs(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Classify local credentials for `sessionId` against the session row's recorded pairing fingerprint:
 * - `'absent'` when the local volume holds no linked credentials (or no factory is wired).
 * - `'unknown'` when the row has no trusted fingerprint (NULL fingerprint, NULL timestamp, or a
 *   `pairedCredentialAt` that no longer equals `connectedAt` after an older release's `READY`), or
 *   when the local fingerprint could not be read (`null`).
 * - `'current'` when the local fingerprint matches the trusted row fingerprint.
 * - `'superseded'` when the row holds a trusted fingerprint and the local volume holds a different
 *   fingerprint or an untokened (`''`) whatsapp-web.js profile marker.
 */
export function credentialState(
  engineFactory: CredentialProbe | undefined,
  sessionId: string,
  row: CredentialStateRow,
): CredentialState {
  if (!engineFactory?.hasAuthCredentials(sessionId)) return 'absent';

  const recorded = row.pairedCredential;
  const pairedAtMs = toEpochMs(row.pairedCredentialAt);
  const connectedAtMs = toEpochMs(row.connectedAt);
  if (!recorded || pairedAtMs === null || connectedAtMs === null || pairedAtMs !== connectedAtMs) {
    return 'unknown';
  }

  const local = engineFactory.credentialFingerprint?.(sessionId);
  if (local === undefined || local === null) return 'unknown';
  return local === recorded ? 'current' : 'superseded';
}

/** True when local credentials exist and are either current or cannot be shown to be superseded. */
export function hasCurrentCredentials(
  engineFactory: CredentialProbe | undefined,
  sessionId: string,
  row: CredentialStateRow,
): boolean {
  const state = credentialState(engineFactory, sessionId, row);
  return state === 'current' || state === 'unknown';
}
