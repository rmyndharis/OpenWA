import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { retryDashboardQuery } from './gatewayRetry.ts';

test('bounded query retries never retry access refusals', () => {
  for (const status of [502, 503, 504]) {
    assert.equal(retryDashboardQuery(2, { status }), true);
    assert.equal(retryDashboardQuery(3, { status }), false);
  }
  for (const status of [401, 403]) assert.equal(retryDashboardQuery(0, { status }), false);
  assert.equal(retryDashboardQuery(1, new Error()), false);
});

const script = readFileSync(new URL('../../public/openwa-recovery.js', import.meta.url), 'utf8');
async function simulate(path: string, statuses: number[], method = 'GET', mode = 'navigate', retryAfter = false) {
  const origin = 'https://test.onrender.com';
  let handle!: (event: object) => void;
  let response: Promise<Response> | undefined;
  let calls = 0;
  runInNewContext(script, {
    URL,
    self: {
      location: { origin },
      addEventListener: (_: string, fn: typeof handle) => {
        handle = fn;
      },
    },
    setTimeout: (resolve: () => void) => resolve(),
    fetch: async () =>
      new Response(null, { status: statuses[calls++] ?? 500, headers: retryAfter ? { 'Retry-After': '60' } : {} }),
  });
  handle({
    request: { method, mode, url: new URL(path, origin).href, signal: { aborted: false } },
    respondWith: (work: Promise<Response>) => {
      response = work;
    },
  });
  return [(await response)?.status, calls];
}
test('Chats navigation recovers after a short gateway outage, stops on persistent failures', async () => {
  assert.deepEqual(await simulate('/chats', [502, 503, 200]), [200, 3]);
  assert.deepEqual(await simulate('/', [504, 504, 502, 502, 200]), [502, 4]);
  assert.deepEqual(await simulate('/', [403, 200]), [403, 1]);
  assert.deepEqual(await simulate('/', [503, 200], 'GET', 'navigate', true), [503, 1]);
});
test('worker leaves API, foreign origins, resources and writes untouched', async () => {
  for (const path of ['/api/sessions', '/socket.io/', '/assets/main.js', 'https://example.com/chats']) {
    assert.deepEqual(await simulate(path, [502]), [undefined, 0]);
  }
  assert.deepEqual(await simulate('/chats', [502], 'POST'), [undefined, 0]);
  assert.deepEqual(await simulate('/chats', [502], 'GET', 'cors'), [undefined, 0]);
});
