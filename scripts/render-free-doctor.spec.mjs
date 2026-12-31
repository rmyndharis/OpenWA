import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkGateway, planHours } from './render-free-doctor.mjs';

const ready = () => Response.json({ status: 'ok', details: { mainDatabase: { status: 'up' }, dataDatabase: { status: 'up' } } });
const auth = () => Response.json({ status: 'ok', version: 'test' });
const url = 'https://gateway.example';

test('single monthly plan, double service exhaustion, remaining workspace quota', () => {
  assert.deepEqual(planHours(31, 24), { expectedInstanceHours: 744, workspaceLimit: 750, remainingHours: 6, withinLimit: true });
  assert.equal(planHours(31, 24, 24).remainingHours, -738);
  assert.equal(planHours(30, 12, 5, 50).remainingHours, 190);
  assert.equal(planHours(31, 24, 0, 7).withinLimit, false);
  assert.throws(() => planHours(31, 25));
  assert.throws(() => planHours(32, 2));
  assert.throws(() => planHours(30, NaN));
});

test('bounded read-only retry, authentication, status counts without PII', async () => {
  const calls = []; let delayCount = 0;
  const result = await checkGateway({ url, apiKey: 'fixture-key', wait: async () => delayCount++,
    fetcher: async (path, opts) => {
      calls.push([path, opts]);
      if (calls.length === 1) return new Response('', { status: 503 });
      if (calls.length === 2) return ready();
      if (calls.length === 3) return auth();
      return Response.json([{ status: 'ready', phone: 'sensitive', name: 'secret-name' }, { status: 'qr_ready' }]);
    } });
  assert.equal(delayCount, 1); assert.equal(result.readySession, true);
  assert.deepEqual(result.sessionStatusCounts, { ready: 1, qr_ready: 1 });
  assert.ok(!JSON.stringify(result).includes('sensitive'));
  for (const [, opts] of calls) { assert.equal(opts.method, 'GET'); assert.equal(opts.redirect, 'error'); }
  assert.ok(!calls[0][1].headers['X-API-Key']); assert.equal(calls[2][1].headers['X-API-Key'], 'fixture-key');
});

test('readiness is not authentication, stopped or QR sessions are not ready', async () => {
  let n = 0;
  const invalidKey = await checkGateway({ url, apiKey: 'bad', attempts: 1, fetcher: async () => ++n === 1 ? ready() : Response.json({ status: 'ok' }) });
  assert.equal(invalidKey.authenticated, false); assert.equal(n, 2);
  n = 0;
  const inactive = await checkGateway({ url, apiKey: 'key', attempts: 1, fetcher: async () => ++n === 1 ? ready() : n === 2 ? auth() : Response.json([{ status: 'qr_ready' }]) });
  assert.equal(inactive.readySession, false);
  const partial = await checkGateway({ url, attempts: 1, fetcher: async () => ready() });
  assert.equal(partial.readiness, true); assert.equal(partial.authenticated, false);
});

test('refuses unsafe origins; stops on incorrect endpoint instead of sending a key', async () => {
  for (const invalid of ['http://bad.example','https://user:pass@example.com','https://gateway.example/path','https://gateway.example/?secret=1']) {
    await assert.rejects(checkGateway({ url: invalid, fetcher: async () => { throw Error('must not call'); } }));
  }
  let n = 0;
  const result = await checkGateway({ url, apiKey: 'key', fetcher: async () => { n++; return new Response('', { status: 404 }); } });
  assert.equal(n, 1); assert.equal(result.readiness, false); assert.equal(result.authenticated, false);
});
