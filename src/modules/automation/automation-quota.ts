import { createHash, createHmac } from 'node:crypto';

/**
 * Opt-in hosted quota gate. No customer text, phone number, rule content or engine API key
 * leaves this process. A configured deployment denies automation unless its billing service
 * explicitly authorizes the reservation; absent configuration preserves standalone behavior.
 */
type QuotaAction = 'probe' | 'reserve' | 'release';
type QuotaConfig = { url: string; secret: string };
type Mode = 'standalone' | 'unavailable' | QuotaConfig;
export type AutomationQuotaReservation =
  { kind: 'standalone' } | { kind: 'denied' } | { kind: 'reserved'; sessionId: string; requestId: string };

function configuration(): Mode {
  const url = process.env.AUTOMATION_QUOTA_URL?.trim() ?? '';
  const secret = process.env.AUTOMATION_QUOTA_SECRET?.trim() ?? '';
  const requiredFlag = process.env.AUTOMATION_QUOTA_REQUIRED?.trim().toLowerCase() ?? '';
  const required = Boolean(requiredFlag && requiredFlag !== 'false');
  if (!required && !url && !secret) return 'standalone';
  if (!/^[a-f\d]{64}$/i.test(secret)) return 'unavailable';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash || parsed.search) {
      return 'unavailable';
    }
    return { url: parsed.href, secret };
  } catch {
    return 'unavailable';
  }
}

async function callQuota(
  config: QuotaConfig,
  action: QuotaAction,
  sessionId: string,
  requestId?: string,
): Promise<boolean> {
  const body = JSON.stringify({ action, sessionId, ...(requestId ? { requestId } : {}) });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', Buffer.from(config.secret, 'hex'))
    .update(timestamp + '.' + body)
    .digest('hex');
  try {
    const response = await fetch(config.url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
      headers: {
        'content-type': 'application/json',
        'x-openwa-quota-timestamp': timestamp,
        'x-openwa-quota-signature': 'sha256=' + signature,
      },
      body,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const value: unknown = await response.json();
    return Boolean(value && typeof value === 'object' && (value as Record<string, unknown>).allowed === true);
  } catch {
    // No retry: an ambiguous reservation must never authorize a send.
    return false;
  }
}

/** A billing probe is read-only; the SaaS uses this header before enabling a rule. */
export async function automationQuotaStatus(sessionId: string): Promise<'standalone' | 'ready' | 'unavailable'> {
  const mode = configuration();
  if (typeof mode === 'string') return mode;
  // Do not advertise hosted readiness unless the operator explicitly opted into fail-closed mode.
  if (process.env.AUTOMATION_QUOTA_REQUIRED !== 'true') return 'unavailable';
  return (await callQuota(mode, 'probe', sessionId)) ? 'ready' : 'unavailable';
}

export async function reserveAutomationQuota(
  sessionId: string,
  inboundId: unknown,
): Promise<AutomationQuotaReservation> {
  const mode = configuration();
  if (mode === 'standalone') return { kind: 'standalone' };
  if (mode === 'unavailable' || typeof inboundId !== 'string' || !inboundId) return { kind: 'denied' };
  // Bind retries or replays to the same inbound message, not a new billable authorization.
  const requestId = createHash('sha256')
    .update(JSON.stringify([sessionId, inboundId]))
    .digest('hex');
  return (await callQuota(mode, 'reserve', sessionId, requestId))
    ? { kind: 'reserved', sessionId, requestId }
    : { kind: 'denied' };
}

/** Call only when no network send has been attempted (including a pacing refusal). */
export async function releaseAutomationQuota(reservation: AutomationQuotaReservation): Promise<void> {
  if (reservation.kind !== 'reserved') return;
  const mode = configuration();
  if (typeof mode === 'string') return;
  await callQuota(mode, 'release', reservation.sessionId, reservation.requestId);
}
