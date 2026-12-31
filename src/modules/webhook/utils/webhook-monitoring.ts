/**
 * Bounded, process-local HTTP delivery observations. This is deliberately independent
 * of message history, the outbox, the database and payload-retention configuration.
 * Never pass an event body, URL, recipient, secret, header or remote error string here.
 */
export const WEBHOOK_MONITOR_MAX_HOOKS = 256;
export const WEBHOOK_MONITOR_MAX_DELIVERIES = 40;
export const WEBHOOK_MONITOR_WINDOW_MS = 24 * 60 * 60 * 1000;

export type WebhookMonitoringOutcome = 'delivered' | 'exhausted' | 'retry_possible';

export interface WebhookMonitoringReport {
  version: 1;
  source: 'process-local-sample';
  windowHours: number;
  maxDeliveries: number;
  processStartedAt: string;
  oldestObservedAt: string | null;
  summary: {
    deliveries: number;
    delivered: number;
    exhausted: number;
    retryPossible: number;
    attempts: number;
    retryAttempts: number;
    httpErrors: number;
    transportErrors: number;
    successRate: number | null;
    averageLatencyMs: number | null;
  };
  rows: Array<{
    observedAt: string;
    statusCode: number | null;
    latencyMs: number;
    attempt: number;
    maxAttempts: number;
    attemptsObserved: number;
    outcome: WebhookMonitoringOutcome;
  }>;
}
export interface WebhookAttemptIdentity {
  sessionId: string;
  webhookId: string;
  deliveryId: string;
  attempt: number;
  maxAttempts: number;
}

interface Observation {
  observedAt: number;
  attempts: number;
  retryAttempts: number;
  latencySumMs: number;
  httpErrors: number;
  transportErrors: number;
  lastStatusCode: number | null;
  lastLatencyMs: number;
  lastAttempt: number;
  maxAttempts: number;
  outcome: WebhookMonitoringOutcome;
}

interface HookSample {
  deliveries: Map<string, Observation>;
}

const safeId = (id: string): boolean => typeof id === 'string' && id.length > 0 && id.length <= 200;
const safeAttempt = (value: number): number => Math.max(1, Math.min(100, Math.trunc(value) || 1));

/** LRU cap plus per-hook cap: at most 10,240 delivery summaries for this Engine process. */
export class WebhookMonitoring {
  private readonly hooks = new Map<string, HookSample>();
  private readonly startedAt: number;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxHooks = WEBHOOK_MONITOR_MAX_HOOKS,
    private readonly maxDeliveries = WEBHOOK_MONITOR_MAX_DELIVERIES,
  ) {
    this.startedAt = now();
  }

  record(identity: WebhookAttemptIdentity, status: number | null, durationMs: number, success: boolean): void {
    const { sessionId, webhookId, deliveryId } = identity;
    if (![sessionId, webhookId, deliveryId].every(safeId)) return;
    const now = this.now();
    const key = JSON.stringify([sessionId, webhookId]);
    // Touch only the sampled hook: no global scan on the hot delivery path.
    const hook = this.hooks.get(key) ?? { deliveries: new Map<string, Observation>() };
    this.hooks.delete(key);
    this.hooks.set(key, hook);
    while (this.hooks.size > this.maxHooks) {
      const oldest = this.hooks.keys().next();
      if (oldest.done) break;
      this.hooks.delete(oldest.value);
    }
    this.prune(hook, now);
    const prior = hook.deliveries.get(deliveryId);
    const attempt = safeAttempt(identity.attempt);
    const maxAttempts = safeAttempt(identity.maxAttempts);
    const latencyMs = Number.isFinite(durationMs) ? Math.max(0, Math.min(600000, Math.round(durationMs))) : 0;
    const statusCode = status !== null && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
    const delivered = success && statusCode !== null && statusCode >= 200 && statusCode < 300;
    // A later replay may fail even after a successful HTTP answer. Once a particular
    // delivery id was observed delivered, keep that successful outcome.
    const outcome: WebhookMonitoringOutcome =
      delivered || prior?.outcome === 'delivered'
        ? 'delivered'
        : attempt >= maxAttempts
          ? 'exhausted'
          : 'retry_possible';
    hook.deliveries.delete(deliveryId);
    hook.deliveries.set(deliveryId, {
      observedAt: now,
      attempts: (prior?.attempts ?? 0) + 1,
      retryAttempts: (prior?.retryAttempts ?? 0) + (attempt > 1 ? 1 : 0),
      latencySumMs: (prior?.latencySumMs ?? 0) + latencyMs,
      httpErrors: (prior?.httpErrors ?? 0) + (!delivered && statusCode !== null ? 1 : 0),
      transportErrors: (prior?.transportErrors ?? 0) + (statusCode === null ? 1 : 0),
      lastStatusCode: statusCode,
      lastLatencyMs: latencyMs,
      lastAttempt: attempt,
      maxAttempts,
      outcome,
    });
    while (hook.deliveries.size > this.maxDeliveries) {
      const oldest = hook.deliveries.keys().next();
      if (oldest.done) break;
      hook.deliveries.delete(oldest.value);
    }
  }

  private prune(hook: HookSample, now: number): void {
    for (const [id, row] of hook.deliveries) {
      if (now - row.observedAt >= WEBHOOK_MONITOR_WINDOW_MS) hook.deliveries.delete(id);
      else break; // Map insertion order is last-observed order.
    }
  }

  report(sessionId: string, webhookId: string): WebhookMonitoringReport {
    const now = this.now();
    const key = JSON.stringify([sessionId, webhookId]);
    const hook = this.hooks.get(key);
    if (hook) this.prune(hook, now);
    const rows = hook ? Array.from(hook.deliveries.values()).reverse() : [];
    const delivered = rows.filter(row => row.outcome === 'delivered').length;
    const exhausted = rows.filter(row => row.outcome === 'exhausted').length;
    const attempts = rows.reduce((total, row) => total + row.attempts, 0);
    const completed = delivered + exhausted;
    return {
      version: 1,
      source: 'process-local-sample',
      windowHours: 24,
      maxDeliveries: this.maxDeliveries,
      processStartedAt: new Date(this.startedAt).toISOString(),
      oldestObservedAt: rows.length ? new Date(rows[rows.length - 1].observedAt).toISOString() : null,
      summary: {
        deliveries: rows.length,
        delivered,
        exhausted,
        retryPossible: rows.length - completed,
        attempts,
        retryAttempts: rows.reduce((total, row) => total + row.retryAttempts, 0),
        httpErrors: rows.reduce((total, row) => total + row.httpErrors, 0),
        transportErrors: rows.reduce((total, row) => total + row.transportErrors, 0),
        successRate: completed ? Math.round((delivered / completed) * 10000) / 100 : null,
        averageLatencyMs: attempts
          ? Math.round(rows.reduce((total, row) => total + row.latencySumMs, 0) / attempts)
          : null,
      },
      // The delivery id is only an in-memory grouping key. Never expose it.
      rows: rows.map(row => ({
        observedAt: new Date(row.observedAt).toISOString(),
        statusCode: row.lastStatusCode,
        latencyMs: row.lastLatencyMs,
        attempt: row.lastAttempt,
        maxAttempts: row.maxAttempts,
        attemptsObserved: row.attempts,
        outcome: row.outcome,
      })),
    };
  }
}

export const webhookMonitoring = new WebhookMonitoring();
