import type { ThrottlerStorage } from '@nestjs/throttler';
import { MAX_TIMER_MS, resolvePositiveIntEnv } from '../../config/configuration';

export interface IngressAdmission {
  ok: boolean;
  headers: Record<string, string>;
}

/**
 * The per-instance ingress rate bucket, charged by IngressService only once a delivery has passed
 * signature verification. Providers deliver every tenant's webhooks from one egress IP, so this is
 * what keeps a noisy (pluginId, instanceId) from starving its neighbours, up to INGRESS_IP_LIMIT:
 * every request also spends the per-client-IP tier first. Traffic that fails earlier is bounded by
 * the per-client-IP tier in InstanceThrottlerGuard alone.
 *
 * Header names and values match what the throttler guard emitted for this tier. Every value is a
 * string, because safeAckHeaders drops anything else on the way to the wire.
 */
export async function admitIngressInstance(
  storage: ThrottlerStorage,
  pluginId: string,
  instanceId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<IngressAdmission> {
  // Blank-as-unset and positive-only: blank or 0 must never produce a 0 limit/window.
  const limit = resolvePositiveIntEnv(env.INGRESS_INSTANCE_LIMIT, 120);
  const ttl = resolvePositiveIntEnv(env.INGRESS_INSTANCE_TTL, 60000, MAX_TIMER_MS);
  // The block lasts one window, as the guard's `blockDuration || ttl` did; 0 would never block.
  const record = await storage.increment(`ingress-instance:${pluginId}:${instanceId}`, ttl, limit, ttl, 'instance');
  if (record.isBlocked) {
    const wait = String(record.timeToBlockExpire);
    return { ok: false, headers: { 'Retry-After-instance': wait, 'Retry-After': wait } };
  }
  return {
    ok: true,
    headers: {
      'X-RateLimit-Limit-instance': String(limit),
      'X-RateLimit-Remaining-instance': String(Math.max(0, limit - record.totalHits)),
      'X-RateLimit-Reset-instance': String(record.timeToExpire),
    },
  };
}
