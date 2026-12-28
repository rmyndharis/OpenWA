import { createHmac } from 'node:crypto';
import { automationQuotaStatus, reserveAutomationQuota, releaseAutomationQuota } from './automation-quota';

describe('hosted automation quota gate', () => {
  const url = process.env.AUTOMATION_QUOTA_URL;
  const secret = process.env.AUTOMATION_QUOTA_SECRET;
  const required = process.env.AUTOMATION_QUOTA_REQUIRED;
  const testKey = 'a'.repeat(64);
  beforeEach(() => {
    delete process.env.AUTOMATION_QUOTA_URL;
    delete process.env.AUTOMATION_QUOTA_SECRET;
    delete process.env.AUTOMATION_QUOTA_REQUIRED;
  });
  afterEach(() => {
    if (url === undefined) delete process.env.AUTOMATION_QUOTA_URL;
    else process.env.AUTOMATION_QUOTA_URL = url;
    if (secret === undefined) delete process.env.AUTOMATION_QUOTA_SECRET;
    else process.env.AUTOMATION_QUOTA_SECRET = secret;
    if (required === undefined) delete process.env.AUTOMATION_QUOTA_REQUIRED;
    else process.env.AUTOMATION_QUOTA_REQUIRED = required;
    jest.restoreAllMocks();
  });
  const configured = () => {
    process.env.AUTOMATION_QUOTA_URL = 'https://cloud.example/internal/automation-quota';
    process.env.AUTOMATION_QUOTA_SECRET = testKey;
    process.env.AUTOMATION_QUOTA_REQUIRED = 'true';
  };

  it('standalone deployments are unchanged, partial or insecure configuration denies sends', async () => {
    const fetcher = jest.spyOn(globalThis, 'fetch');
    expect(await reserveAutomationQuota('s1', undefined)).toEqual({ kind: 'standalone' });
    process.env.AUTOMATION_QUOTA_REQUIRED = 'true';
    expect(await reserveAutomationQuota('s1', 'msg1')).toEqual({ kind: 'denied' });
    process.env.AUTOMATION_QUOTA_SECRET = testKey;
    expect(await reserveAutomationQuota('s1', 'msg1')).toEqual({ kind: 'denied' });
    process.env.AUTOMATION_QUOTA_URL = 'http://cloud.example/internal/automation-quota';
    expect(await automationQuotaStatus('s1')).toBe('unavailable');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('signs the precise request, binds release and duplicate reservations to an opaque ID', async () => {
    configured();
    const requests: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    jest.spyOn(globalThis, 'fetch').mockImplementation((_url, options) => {
      const headers = new Headers(options?.headers);
      const body = options?.body;
      if (typeof body !== 'string') throw new Error('missing raw body');
      const stamp = headers.get('x-openwa-quota-timestamp');
      expect(headers.get('x-openwa-quota-signature')).toBe(
        'sha256=' +
          createHmac('sha256', Buffer.from(testKey, 'hex'))
            .update(stamp + '.' + body)
            .digest('hex'),
      );
      expect(options?.redirect).toBe('error');
      const value = JSON.parse(body) as Record<string, unknown>;
      requests.push(value);
      let allowed = true;
      if (value.action === 'reserve') {
        const id = String(value.requestId);
        allowed = !seen.has(id);
        seen.add(id);
      }
      return Promise.resolve(Response.json({ allowed }));
    });
    delete process.env.AUTOMATION_QUOTA_REQUIRED;
    expect(await automationQuotaStatus('s1')).toBe('unavailable');
    process.env.AUTOMATION_QUOTA_REQUIRED = 'true';
    expect(await automationQuotaStatus('s1')).toBe('ready');
    const reservation = await reserveAutomationQuota('s1', 'msg1');
    expect(reservation.kind).toBe('reserved');
    expect(await reserveAutomationQuota('s1', 'msg1')).toEqual({ kind: 'denied' });
    await releaseAutomationQuota(reservation);
    expect(requests[0]).toEqual({ action: 'probe', sessionId: 's1' });
    expect(requests[1].requestId).toEqual(requests[2].requestId);
    expect(requests[3]).toEqual({ action: 'release', sessionId: 's1', requestId: requests[1].requestId });
    expect(JSON.stringify(requests)).not.toContain('msg1');
  });

  it('fails closed on network errors, invalid response or denied quota, without retry', async () => {
    configured();
    const fetcher = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(Response.json({ allowed: false }))
      .mockResolvedValueOnce(Response.json({ allowed: 'true' }));
    for (let i = 0; i < 3; i++) expect(await reserveAutomationQuota('s1', 'msg1')).toEqual({ kind: 'denied' });
    expect(await reserveAutomationQuota('s1', undefined)).toEqual({ kind: 'denied' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
