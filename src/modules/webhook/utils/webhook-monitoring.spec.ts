import { WEBHOOK_MONITOR_WINDOW_MS, WebhookMonitoring } from './webhook-monitoring';

describe('bounded webhook monitoring', () => {
  let now: number;
  let monitor: WebhookMonitoring;
  const id = (sessionId = 's1', webhookId = 'wh1', deliveryId = 'd1', attempt = 1, maxAttempts = 3) => ({
    sessionId,
    webhookId,
    deliveryId,
    attempt,
    maxAttempts,
  });

  beforeEach(() => {
    now = Date.parse('2026-12-30T00:00:00Z');
    monitor = new WebhookMonitoring(() => now, 2, 2);
  });

  it('has no fabricated success rate and separates unresolved HTTP failures from exhausted deliveries', () => {
    expect(monitor.report('s1', 'wh1').summary.successRate).toBeNull();
    monitor.record(id(), 503, 100, false);
    let report = monitor.report('s1', 'wh1');
    expect(report.summary).toMatchObject({
      deliveries: 1,
      delivered: 0,
      exhausted: 0,
      retryPossible: 1,
      successRate: null,
      httpErrors: 1,
      retryAttempts: 0,
    });
    monitor.record(id('s1', 'wh1', 'd1', 2), 204, 50, true);
    monitor.record(id('s1', 'wh1', 'd2', 3), null, 150, false);
    report = monitor.report('s1', 'wh1');
    expect(report.summary).toMatchObject({
      deliveries: 2,
      delivered: 1,
      exhausted: 1,
      retryPossible: 0,
      attempts: 3,
      retryAttempts: 2,
      httpErrors: 1,
      transportErrors: 1,
      successRate: 50,
      averageLatencyMs: 100,
    });
    expect(report.rows[0]).toMatchObject({ outcome: 'exhausted', statusCode: null });
    expect(report.rows[1]).toMatchObject({ outcome: 'delivered', statusCode: 204, attemptsObserved: 2 });
    expect(JSON.stringify(report)).not.toContain('deliveryId');
  });

  it('keeps delivered outcome if the same observed delivery is later replayed unsuccessfully', () => {
    monitor.record(id(), 200, 10, true);
    monitor.record(id('s1', 'wh1', 'd1', 2), 500, 10, false);
    expect(monitor.report('s1', 'wh1').summary).toMatchObject({
      deliveries: 1,
      delivered: 1,
      attempts: 2,
      successRate: 100,
    });
  });

  it('does not confuse webhook/session ids and isolates per-session reports', () => {
    monitor.record(id('s1', 'same'), 200, 10, true);
    monitor.record(id('s2', 'same'), 500, 10, false);
    expect(monitor.report('s1', 'same').summary.delivered).toBe(1);
    expect(monitor.report('s2', 'same').summary.delivered).toBe(0);
    expect(monitor.report('s3', 'same').summary.deliveries).toBe(0);
  });

  it('evicts oldest deliveries, hooks and expired samples without unbounded growth', () => {
    monitor.record(id('s1', 'wh1', 'old'), 200, 10, true);
    now++;
    monitor.record(id('s1', 'wh1', 'middle'), 200, 10, true);
    now++;
    monitor.record(id('s1', 'wh1', 'newest'), 500, 10, false);
    expect(monitor.report('s1', 'wh1').summary).toMatchObject({ deliveries: 2, delivered: 1 });
    monitor.record(id('s1', 'wh2'), 200, 20, true);
    monitor.record(id('s1', 'wh3'), 200, 20, true);
    expect(monitor.report('s1', 'wh1').summary.deliveries).toBe(0);
    now += WEBHOOK_MONITOR_WINDOW_MS;
    expect(monitor.report('s1', 'wh2').summary.deliveries).toBe(0);
  });

  it('ignores oversized identities and normalizes zero retry config to one attempt', () => {
    monitor.record(id('s1', 'wh1', 'x'.repeat(201)), 200, 10, true);
    monitor.record(id('s1', 'wh1', 'safe', 1, 0), 400, 10, false);
    expect(monitor.report('s1', 'wh1').summary).toMatchObject({ deliveries: 1, exhausted: 1, successRate: 0 });
  });
});
