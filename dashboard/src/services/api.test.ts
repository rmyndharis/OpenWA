// The API client's handling of a response that proves the stored key unusable. A 401, or a 403 because
// the key's allowedIps refuse this client, must sign the dashboard out; a role 403 must not, or every
// page an operator cannot open would log them out.
import '../test-helpers/register-hooks.ts';
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let sessionApi: (typeof import('./api.ts'))['sessionApi'];
let pluginsApi: (typeof import('./api.ts'))['pluginsApi'];
const navigations: string[] = [];

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  // jsdom's location.assign cannot be spied on (it is unforgeable) and does not navigate anyway.
  Object.defineProperty(globalThis, 'window', {
    value: { location: { assign: (url: string) => navigations.push(url) } },
    configurable: true,
    writable: true,
  });
  ({ sessionApi, pluginsApi } = await import('./api.ts'));
});

beforeEach(() => {
  navigations.length = 0;
  sessionStorage.clear();
  sessionStorage.setItem('openwa_api_key_id', 'key-actor-1');
});

function answer(status: number, message: string): void {
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(JSON.stringify({ statusCode: status, message }), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    )) as typeof fetch;
}

const settled = (promise: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 20)),
  ]);

for (const [status, message] of [
  [401, 'Invalid API key'],
  [403, 'IP address not allowed'],
  [403, 'Client IP could not be determined'],
] as const) {
  test(`a ${status} "${message}" clears the session actor, broadcasts logout to sibling tabs, and returns to login`, async () => {
    localStorage.clear();
    answer(status, message);
    const call = sessionApi.list();
    assert.equal(await settled(call), false, 'the call settled, so its caller would render the failure');
    assert.equal(sessionStorage.getItem('openwa_api_key_id'), null);
    assert.deepEqual(navigations, ['/']);
    const syncRaw = localStorage.getItem('openwa_auth_sync');
    assert.ok(syncRaw, 'expected cross-tab logout broadcast');
    const syncEvent = JSON.parse(syncRaw) as { type?: string };
    assert.equal(syncEvent.type, 'logout');
  });
}

test('a role 403 keeps the session actor and rejects with the status', async () => {
  answer(403, 'Insufficient permissions. Required: operator');
  await assert.rejects(sessionApi.list(), (err: Error & { status?: number }) => {
    assert.equal(err.status, 403);
    assert.equal(err.message, 'Insufficient permissions. Required: operator');
    return true;
  });
  assert.equal(sessionStorage.getItem('openwa_api_key_id'), 'key-actor-1');
  assert.deepEqual(navigations, []);
});

test('all request shapes send cookie credentials and X-Requested-With without an X-API-Key header', async () => {
  sessionStorage.setItem('openwa_api_key', 'should-never-be-sent');
  const seen: Array<{ credentials?: RequestCredentials; csrf: string | null; apiKeyHeader: string | null }> = [];
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      credentials: init?.credentials,
      csrf: headers.get('X-Requested-With'),
      apiKeyHeader: headers.get('X-API-Key'),
    });
    return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
  }) as typeof fetch;

  await sessionApi.list();
  await pluginsApi.getConfigUi('p1');
  await sessionApi.getMessageMediaBlob('s1', '100@c.us', 'WA1');

  assert.deepEqual(seen, [
    { credentials: 'include', csrf: 'OpenWA-Dashboard', apiKeyHeader: null },
    { credentials: 'include', csrf: 'OpenWA-Dashboard', apiKeyHeader: null },
    { credentials: 'include', csrf: 'OpenWA-Dashboard', apiKeyHeader: null },
  ]);
});

// Each response shape the client reads, so the session check covers every path into the failure handler.
const shapes = [
  ['JSON', () => sessionApi.get('s1')],
  ['text', () => pluginsApi.getConfigUi('p1')],
  ['blob', () => sessionApi.getMessageMediaBlob('s1', '100@c.us', 'WA1')],
] as const;

// Hold every response until the test releases them, recording request headers and credentials.
function deferAnswers(
  status: number,
  message: string,
): {
  sent: Array<{ credentials?: RequestCredentials; csrf: string | null; apiKeyHeader: string | null }>;
  release: () => void;
} {
  const sent: Array<{ credentials?: RequestCredentials; csrf: string | null; apiKeyHeader: string | null }> = [];
  const releases: (() => void)[] = [];
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({
      credentials: init?.credentials,
      csrf: headers.get('X-Requested-With'),
      apiKeyHeader: headers.get('X-API-Key'),
    });
    return new Promise<Response>(resolve => {
      releases.push(() =>
        resolve(
          new Response(JSON.stringify({ statusCode: status, message }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );
    });
  }) as typeof fetch;
  return { sent, release: () => releases.forEach(release => release()) };
}

// Both answers that prove a session unusable: a 401, and a 403 because allowedIps refuse this client.
const keyFailures = [
  [401, 'API key is revoked'],
  [403, 'IP address not allowed'],
] as const;

// A stale answer wrongly left pending drains the event loop, and node:test then cancels every later test;
// holding a timer open past the per-test timeout lets that timeout fail just the one test instead.
const stale = { timeout: 2000 };
async function rejectsWithStatus(result: Promise<unknown>, status: number): Promise<void> {
  const hold = setTimeout(() => {}, 3000);
  try {
    await assert.rejects(result, (err: Error & { status?: number }) => err.status === status);
  } finally {
    clearTimeout(hold);
  }
}

for (const [status, message] of keyFailures) {
  for (const [shape, call] of shapes) {
    test(
      `a late ${status} ${shape} answer for a session signed out since keeps the session signed in now`,
      stale,
      async () => {
        const pending = deferAnswers(status, message);
        const result = call();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(pending.sent, [{ credentials: 'include', csrf: 'OpenWA-Dashboard', apiKeyHeader: null }]);
        sessionStorage.removeItem('openwa_api_key_id');
        sessionStorage.setItem('openwa_api_key_id', 'key-actor-2');
        pending.release();
        await rejectsWithStatus(result, status);
        assert.equal(sessionStorage.getItem('openwa_api_key_id'), 'key-actor-2');
        assert.deepEqual(navigations, []);
      },
    );

    test(`a ${status} ${shape} answer for the session still in use clears it and returns to login`, async () => {
      const pending = deferAnswers(status, message);
      const result = call();
      await new Promise(resolve => setImmediate(resolve));
      pending.release();
      assert.equal(await settled(result), false, 'the call settled, so its caller would render the failure');
      assert.equal(sessionStorage.getItem('openwa_api_key_id'), null);
      assert.deepEqual(navigations, ['/']);
    });

    test(`a late ${status} ${shape} answer while signed out stays silent and stays on the login form`, async () => {
      const pending = deferAnswers(status, message);
      const result = call();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(pending.sent, [{ credentials: 'include', csrf: 'OpenWA-Dashboard', apiKeyHeader: null }]);
      sessionStorage.removeItem('openwa_api_key_id');
      pending.release();
      assert.equal(await settled(result), false, 'the call settled, so its caller would render the failure');
      assert.equal(sessionStorage.getItem('openwa_api_key_id'), null);
      assert.deepEqual(navigations, []);
    });
  }

  test(`a burst of ${status}s for the session still in use keeps every call pending and navigates once`, async () => {
    const pending = deferAnswers(status, message);
    const results = shapes.map(([, call]) => call());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pending.sent.length, 3);
    pending.release();
    for (const result of results) {
      assert.equal(await settled(result), false, 'the call settled, so its caller would render the failure');
    }
    assert.equal(sessionStorage.getItem('openwa_api_key_id'), null);
    assert.deepEqual(navigations, ['/']);
  });
}

test('a 401 for a request sent without a session while none is stored stays silent on the login form', async () => {
  sessionStorage.removeItem('openwa_api_key_id');
  answer(401, 'API key is required');
  const result = sessionApi.list();
  assert.equal(await settled(result), false, 'the call settled, so its caller would render the failure');
  assert.equal(sessionStorage.getItem('openwa_api_key_id'), null);
  assert.deepEqual(navigations, []);
});

test('a late 401 for a request sent while signed out keeps the session signed in since', stale, async () => {
  sessionStorage.removeItem('openwa_api_key_id');
  const pending = deferAnswers(401, 'API key is required');
  const result = sessionApi.get('s1');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pending.sent, [{ credentials: 'include', csrf: 'OpenWA-Dashboard', apiKeyHeader: null }]);
  sessionStorage.setItem('openwa_api_key_id', 'key-actor-2');
  pending.release();
  await rejectsWithStatus(result, 401);
  assert.equal(sessionStorage.getItem('openwa_api_key_id'), 'key-actor-2');
  assert.deepEqual(navigations, []);
});

test('archived media forwards cancellation through fetch and the response body', async () => {
  const controller = new AbortController();
  let requested: string | undefined;
  let options: RequestInit | undefined;
  let reading = false;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    requested = String(input);
    options = init;
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        reading = true;
        init?.signal?.addEventListener('abort', () => ctrl.error(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  }) as typeof fetch;
  const bytes = sessionApi.getMessageMediaBlob('s1', '100@c.us', 'WA1', controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(reading);
  assert.ok(requested?.endsWith('/sessions/s1/messages/100%40c.us/WA1/media'));
  assert.equal(options?.credentials, 'include');
  assert.equal((options?.headers as Record<string, string>)['X-Requested-With'], 'OpenWA-Dashboard');
  assert.equal((options?.headers as Record<string, string>)['X-API-Key'], undefined);
  assert.ok(options?.signal instanceof AbortSignal);
  assert.equal(options.signal.aborted, false);
  controller.abort();
  assert.equal(options.signal.aborted, true);
  await assert.rejects(bytes, { name: 'AbortError' });
});

test('a refused media download carries the Retry-After seconds it was sent, and none without the header', async () => {
  const refuse = (headers: Record<string, string>) => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ statusCode: 503, message: 'Too many media downloads are in progress' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json', ...headers },
        }),
      )) as typeof fetch;
  };
  refuse({ 'Retry-After': '3' });
  await assert.rejects(
    sessionApi.getMessageMediaBlob('s1', '100@c.us', 'WA1'),
    (err: Error & { status?: number; retryAfterSeconds?: number }) => {
      assert.equal(err.status, 503);
      assert.equal(err.retryAfterSeconds, 3);
      return true;
    },
  );
  refuse({});
  await assert.rejects(
    sessionApi.getMessageMediaBlob('s1', '100@c.us', 'WA1'),
    (err: Error & { retryAfterSeconds?: number }) => {
      assert.equal('retryAfterSeconds' in err, false);
      return true;
    },
  );
});

test('the contact list walks past the 1000 contacts one response carries', async () => {
  const { contactApi } = await import('./api.ts');
  const requested: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url.replace(/^.*\/api/, ''));
    const count = url.includes('offset=0') ? 1000 : 5;
    const contacts = Array.from({ length: count }, (_, i) => ({ id: `${i}@c.us`, name: null, number: `${i}` }));
    return Promise.resolve(
      new Response(JSON.stringify(contacts), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  }) as typeof fetch;

  const contacts = await contactApi.list('s1');
  assert.equal(contacts.length, 1005);
  assert.deepEqual(requested, [
    '/sessions/s1/contacts?limit=1000&offset=0',
    '/sessions/s1/contacts?limit=1000&offset=1000',
  ]);
});

test('the contact list is not cut off at 10,000 contacts', async () => {
  const { contactApi } = await import('./api.ts');
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const offset = Number(new URL(String(input), 'http://x').searchParams.get('offset'));
    const count = offset < 11_000 ? 1000 : 5;
    const contacts = Array.from({ length: count }, (_, i) => ({ id: `${offset + i}@c.us`, name: null }));
    return Promise.resolve(
      new Response(JSON.stringify(contacts), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  }) as typeof fetch;

  assert.equal((await contactApi.list('s1')).length, 11_005);
});

test('the contact list rejects instead of returning a partial list when a later page stays throttled', async () => {
  const { contactApi } = await import('./api.ts');
  globalThis.fetch = ((input: RequestInfo | URL) => {
    if (!String(input).includes('offset=0')) {
      return Promise.resolve(
        new Response(JSON.stringify({ statusCode: 429, message: 'Too Many Requests' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    const contacts = Array.from({ length: 1000 }, (_, i) => ({ id: `${i}@c.us`, name: null }));
    return Promise.resolve(
      new Response(JSON.stringify(contacts), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  }) as typeof fetch;

  await assert.rejects(
    contactApi.list('s1'),
    (err: Error & { status?: number }) => err.status === 429 && err.message === 'Too Many Requests',
  );
});

// The session, group and webhook routes answer at most 1000 rows, the first 1000 when no window is named.
const pagedLists = [
  ['session list', '/api/sessions', () => sessionApi.list()],
  ['group list', '/api/sessions/s1/groups', () => sessionApi.getGroups('s1')],
  ['webhook list', '/api/webhooks', async () => (await import('./api.ts')).webhookApi.listAll()],
] as const;

for (const [name, path, read] of pagedLists) {
  for (const size of [3, 1000, 2500]) {
    test(`the ${name} of ${size} rows is read whole, its first page as the plain path`, async () => {
      const requested: string[] = [];
      globalThis.fetch = ((input: RequestInfo | URL) => {
        const sent = String(input).replace(/^https?:\/\/[^/]+/, '');
        requested.push(sent);
        const offset = Number(new URL(sent, 'http://x').searchParams.get('offset'));
        const rows = Array.from({ length: Math.max(0, Math.min(1000, size - offset)) }, (_, i) => ({
          id: `row-${offset + i}`,
        }));
        return Promise.resolve(
          new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );
      }) as typeof fetch;

      const rows = await read();

      assert.equal(rows.length, size);
      assert.equal(rows.at(-1)?.id, `row-${size - 1}`);
      // Each page after the first starts 100 rows back, and the last one is short.
      const later = size < 1000 ? 0 : Math.floor((size - 1000) / 900) + 1;
      assert.deepEqual(requested, [
        path,
        ...Array.from({ length: later }, (_, i) => `${path}?limit=1000&offset=${(i + 1) * 900}`),
      ]);
    });
  }
}

test('a session created while the list is read is listed once', async () => {
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const offset = Number(new URL(String(input), 'http://x').searchParams.get('offset'));
    // The new session, listed first, moves the first page's last row onto the second page.
    const rows =
      offset === 0 ? Array.from({ length: 1000 }, (_, i) => ({ id: `s${i}` })) : [{ id: 's999' }, { id: 's1000' }];
    return Promise.resolve(
      new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  }) as typeof fetch;

  const ids = (await sessionApi.list()).map(session => session.id);

  assert.equal(ids.length, 1001);
  assert.equal(new Set(ids).size, 1001);
  assert.equal(ids.at(-1), 's1000');
});

// The cap counts each row once: a page of rows already read brings nothing, which ends the walk.
test('a page that brings no row not read yet ends the session list read', async () => {
  let requests = 0;
  globalThis.fetch = (() => {
    requests++;
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: `s${i}` }));
    return Promise.resolve(
      new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  }) as typeof fetch;

  const ids = (await sessionApi.list()).map(session => session.id);

  assert.equal(ids.length, 1000);
  assert.equal(requests, 2);
});

test('a session deleted while the list is read leaves no later session out', async () => {
  let sessions = Array.from({ length: 1500 }, (_, i) => ({ id: `s${i}` }));
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const query = new URL(String(input), 'http://x').searchParams;
    const offset = Number(query.get('offset') ?? 0);
    const rows = sessions.slice(offset, offset + 1000);
    // Deleted once the first page is read: every later session moves a place up, s1000 onto that page's last place.
    if (!query.has('offset')) sessions = sessions.slice(1);
    return Promise.resolve(
      new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  }) as typeof fetch;

  const ids = (await sessionApi.list()).map(session => session.id);

  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(
    ids,
    Array.from({ length: 1500 }, (_, i) => `s${i}`),
  );
});

test('the session list rejects instead of returning a partial list when a later page stays throttled', async () => {
  globalThis.fetch = ((input: RequestInfo | URL) => {
    if (String(input).includes('offset=')) {
      return Promise.resolve(
        new Response(JSON.stringify({ statusCode: 429, message: 'Too Many Requests' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    const sessions = Array.from({ length: 1000 }, (_, i) => ({ id: `s${i}` }));
    return Promise.resolve(
      new Response(JSON.stringify(sessions), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  }) as typeof fetch;

  await assert.rejects(
    sessionApi.list(),
    (err: Error & { status?: number }) => err.status === 429 && err.message === 'Too Many Requests',
  );
});

function chatResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

for (const size of [1001, 2000, 11001]) {
  test(`the chat list loads all ${size} conversations in bounded pages`, async () => {
    const offsets: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      const offset = Number(url.searchParams.get('offset'));
      assert.equal(url.searchParams.get('limit'), '1000');
      offsets.push(offset);
      return chatResponse(
        Array.from({ length: Math.min(1000, size - offset) }, (_, i) => ({ id: `chat-${offset + i}` })),
      );
    }) as typeof fetch;
    const chats = await sessionApi.getChats('s1');
    assert.equal(chats.length, size);
    assert.equal(chats.at(-1)?.id, `chat-${size - 1}`);
    assert.deepEqual(
      offsets,
      Array.from({ length: Math.floor(size / 1000) + 1 }, (_, i) => i * 1000),
    );
  });
}

test('chat pagination preserves first-seen order and deduplicates moving rows', async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const offset = Number(new URL(String(input), 'http://localhost').searchParams.get('offset'));
    return chatResponse(
      offset === 0
        ? Array.from({ length: 1000 }, (_, i) => ({ id: `chat-${i}` }))
        : [{ id: 'chat-999' }, { id: 'tail' }],
    );
  }) as typeof fetch;
  const chats = await sessionApi.getChats('s1');
  assert.equal(chats.length, 1001);
  assert.equal(chats[999].id, 'chat-999');
  assert.equal(chats[1000].id, 'tail');
});

for (const status of [500, 429]) {
  test(`chat pagination rejects a later ${status} without returning a partial list`, async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const offset = Number(new URL(String(input), 'http://localhost').searchParams.get('offset'));
      if (offset === 0) return chatResponse(Array.from({ length: 1000 }, (_, i) => ({ id: `chat-${i}` })));
      attempts++;
      return chatResponse({ message: 'Later page failed' }, status);
    }) as typeof fetch;
    await assert.rejects(sessionApi.getChats('s1'), (err: Error & { status?: number }) => err.status === status);
    assert.equal(attempts, status === 429 ? 3 : 1);
  });
}

test('the chat list request carries the caller signal, so an abort cuts a request that never answers', async () => {
  const controller = new AbortController();
  let seen: AbortSignal | null | undefined;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    seen = init?.signal;
    // A half-open connection: the request answers only when its signal aborts it.
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
  }) as typeof fetch;

  const result = sessionApi.getChats('s1', controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  // Asserted before waiting on the result, which would never settle without the signal.
  assert.ok(seen, 'the request carried no signal');
  controller.abort();
  assert.equal(seen.aborted, true, 'the signal of the request did not follow the caller');
  await assert.rejects(result, { name: 'AbortError' });
});

for (const change of ['replace key', 'sign out', 'abort'] as const) {
  test(`chat pagination stops before the next page after ${change}`, async () => {
    let release!: (response: Response) => void;
    let requests = 0;
    const pending = new Promise<Response>(resolve => {
      release = resolve;
    });
    const controller = new AbortController();
    globalThis.fetch = (async () => {
      requests++;
      return pending;
    }) as typeof fetch;
    const result = sessionApi.getChats('s1', controller.signal);
    if (change === 'replace key') sessionStorage.setItem('openwa_api_key_id', 'key-actor-2');
    if (change === 'sign out') sessionStorage.removeItem('openwa_api_key_id');
    if (change === 'abort') controller.abort();
    release(chatResponse(Array.from({ length: 1000 }, (_, i) => ({ id: `chat-${i}` }))));
    await assert.rejects(result, change === 'abort' ? { name: 'AbortError' } : /Signed out/);
    assert.equal(requests, 1);
  });
}

test('dynamic path segments and stats period are URL-encoded across every API group', async () => {
  const { webhookApi, templateApi, contactApi, apiKeyApi, messageApi, pluginInstancesApi, statsApi } =
    await import('./api.ts');
  const requested: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    requested.push(
      String(input)
        .replace(/^https?:\/\/[^/]+/, '')
        .replace(/^\/api/, ''),
    );
    // The group list is read page by page, so it needs a list back.
    const body = String(input).endsWith('/groups') ? [] : {};
    return Promise.resolve(
      new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  }) as typeof fetch;

  const tricky = '../admin/x?a=1#frag';
  const encTricky = encodeURIComponent(tricky);
  const tricky2 = 'sub/id?b=2#h';
  const encTricky2 = encodeURIComponent(tricky2);

  await sessionApi.get(tricky);
  await sessionApi.start(tricky);
  await sessionApi.getConfig(tricky);
  await sessionApi.getGroups(tricky);
  await sessionApi.getSubscribedChannels(tricky);
  await sessionApi.getContactStatuses(tricky);
  await webhookApi.listBySession(tricky);
  await webhookApi.update(tricky, tricky2, { active: false });
  await webhookApi.delete(tricky, tricky2);
  await webhookApi.test(tricky, tricky2);
  await templateApi.list(tricky);
  await templateApi.update(tricky, tricky2, { body: 'hi' });
  await templateApi.delete(tricky, tricky2);
  await contactApi.listBlocked(tricky);
  await contactApi.block(tricky, tricky2);
  await apiKeyApi.update(tricky, { name: 'k' });
  await apiKeyApi.delete(tricky);
  await apiKeyApi.revoke(tricky);
  await messageApi.sendText(tricky, '1555@c.us', 'hi');
  await messageApi.react(tricky, { chatId: '1555@c.us', messageId: 'm1', emoji: '👍' });
  await pluginsApi.get(tricky);
  await pluginsApi.enable(tricky);
  await pluginsApi.updateSessionConfig(tricky, tricky2, {});
  await pluginsApi.getConfigUi(tricky);
  await pluginInstancesApi.list(tricky);
  await pluginInstancesApi.regenerateSecret(tricky, tricky2);
  await pluginInstancesApi.update(tricky, tricky2, { enabled: false });
  await pluginInstancesApi.remove(tricky, tricky2);
  await statsApi.getMessages('7d&x=1' as '7d');

  assert.deepEqual(requested, [
    `/sessions/${encTricky}`,
    `/sessions/${encTricky}/start`,
    `/sessions/${encTricky}/config`,
    `/sessions/${encTricky}/groups`,
    `/sessions/${encTricky}/channels`,
    `/sessions/${encTricky}/status`,
    `/sessions/${encTricky}/webhooks`,
    `/sessions/${encTricky}/webhooks/${encTricky2}`,
    `/sessions/${encTricky}/webhooks/${encTricky2}`,
    `/sessions/${encTricky}/webhooks/${encTricky2}/test`,
    `/sessions/${encTricky}/templates`,
    `/sessions/${encTricky}/templates/${encTricky2}`,
    `/sessions/${encTricky}/templates/${encTricky2}`,
    `/sessions/${encTricky}/contacts/blocked`,
    `/sessions/${encTricky}/contacts/${encTricky2}/block`,
    `/auth/api-keys/${encTricky}`,
    `/auth/api-keys/${encTricky}`,
    `/auth/api-keys/${encTricky}/revoke`,
    `/sessions/${encTricky}/messages/send-text`,
    `/sessions/${encTricky}/messages/react`,
    `/plugins/${encTricky}`,
    `/plugins/${encTricky}/enable`,
    `/plugins/${encTricky}/config/${encTricky2}`,
    `/plugins/${encTricky}/config-ui`,
    `/integration/plugins/${encTricky}/instances`,
    `/integration/plugins/${encTricky}/instances/${encTricky2}/regenerate-secret`,
    `/integration/plugins/${encTricky}/instances/${encTricky2}`,
    `/integration/plugins/${encTricky}/instances/${encTricky2}`,
    `/stats/messages?period=${encodeURIComponent('7d&x=1')}`,
  ]);
});

test('chat and contact list pagination stop at the 50,000 item ceiling on non-terminating servers', async () => {
  const { contactApi } = await import('./api.ts');
  let chatPages = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const offset = Number(new URL(String(input), 'http://localhost').searchParams.get('offset'));
    chatPages++;
    if (chatPages > 52) throw new Error('pagination exceeded ceiling');
    return chatResponse(Array.from({ length: 1000 }, (_, i) => ({ id: `chat-${offset + i}` })));
  }) as typeof fetch;

  const chats = await sessionApi.getChats('s1');
  assert.equal(chats.length, 50_000);
  assert.equal(chatPages, 50);

  let contactPages = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const offset = Number(new URL(String(input), 'http://localhost').searchParams.get('offset'));
    contactPages++;
    if (contactPages > 52) throw new Error('pagination exceeded ceiling');
    return chatResponse(
      Array.from({ length: 1000 }, (_, i) => ({ id: `${offset + i}@c.us`, number: `${offset + i}` })),
    );
  }) as typeof fetch;

  const contacts = await contactApi.list('s1');
  assert.equal(contacts.length, 50_000);
  assert.equal(contactPages, 50);
});

test('authApi.deleteSession uses keepalive and authApi.createSession waits for in-flight logout to settle', async () => {
  const { authApi } = await import('./api.ts');
  const order: string[] = [];
  let finishDelete!: () => void;
  let deleteKeepalive: boolean | undefined;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const url = String(input);
    if (method === 'DELETE' && url.endsWith('/auth/session')) {
      deleteKeepalive = init?.keepalive;
      order.push('delete:start');
      return new Promise<Response>(resolve => {
        finishDelete = () => {
          order.push('delete:end');
          resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        };
      });
    }
    if (method === 'POST' && url.endsWith('/auth/session')) {
      order.push('create:start');
      return Promise.resolve(
        new Response(JSON.stringify({ valid: true, role: 'admin', apiKeyId: 'k-new' }), { status: 200 }),
      );
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
  }) as typeof fetch;

  const delPromise = authApi.deleteSession();
  const createPromise = authApi.createSession('owa_new_key');

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(deleteKeepalive, true, 'expected keepalive: true on DELETE /auth/session');
  assert.deepEqual(order, ['delete:start'], 'createSession must wait until pending deleteSession finishes');

  finishDelete();
  await Promise.all([delPromise, createPromise]);
  assert.deepEqual(order, ['delete:start', 'delete:end', 'create:start']);
});

test('authApi.deleteSession confirms sign-out only on 200 { ok: true } and does not retry proxy or refusal statuses', async () => {
  const { authApi } = await import('./api.ts');
  const cases = [
    {
      label: '200 { ok: true }',
      reply: () =>
        new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      expected: { ok: true, status: 200 },
    },
    {
      label: '200 HTML page',
      reply: () =>
        new Response('<!doctype html><html><body>Sign in</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      expected: { ok: false, status: 200 },
    },
    {
      label: '401',
      reply: () => new Response('Unauthorized', { status: 401 }),
      expected: { ok: false, status: 401 },
    },
    {
      label: '404',
      reply: () => new Response('Not Found', { status: 404 }),
      expected: { ok: false, status: 404 },
    },
    {
      label: '403',
      reply: () =>
        new Response(JSON.stringify({ message: 'CSRF check failed' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }),
      expected: { ok: false, status: 403 },
    },
  ] as const;

  for (const { label, reply, expected } of cases) {
    let calls = 0;
    globalThis.fetch = (() => {
      calls++;
      return Promise.resolve(reply());
    }) as typeof fetch;

    const result = await authApi.deleteSession({ retryDelayMs: 0 });
    assert.deepEqual(result, expected, label);
    assert.equal(calls, 1, `${label} should not trigger a retry`);
  }
});

test('authApi.deleteSession retries once on 502 or network failure and reports failure when both attempts fail', async () => {
  const { authApi } = await import('./api.ts');

  let attempts502 = 0;
  globalThis.fetch = (() => {
    attempts502++;
    return Promise.resolve(new Response('Bad Gateway', { status: 502 }));
  }) as typeof fetch;
  const res502 = await authApi.deleteSession({ retryDelayMs: 0 });
  assert.deepEqual(res502, { ok: false, status: 502 });
  assert.equal(attempts502, 2);

  let attemptsRecovered = 0;
  globalThis.fetch = (() => {
    attemptsRecovered++;
    if (attemptsRecovered === 1) return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  }) as typeof fetch;
  const resRecovered = await authApi.deleteSession({ retryDelayMs: 0 });
  assert.deepEqual(resRecovered, { ok: true, status: 200 });
  assert.equal(attemptsRecovered, 2);

  let attemptsNet = 0;
  globalThis.fetch = (() => {
    attemptsNet++;
    return Promise.reject(new TypeError('Failed to fetch'));
  }) as typeof fetch;
  const resNet = await authApi.deleteSession({ retryDelayMs: 0 });
  assert.deepEqual(resNet, { ok: false });
  assert.equal(attemptsNet, 2);
});

test('authApi.deleteSession enforces its timeout and authApi.createSession bounds waiting on pendingLogout', async () => {
  const { authApi } = await import('./api.ts');
  let createCalled = false;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const url = String(input);
    if (method === 'DELETE' && url.endsWith('/auth/session')) {
      return new Promise<Response>(() => {});
    }
    if (method === 'POST' && url.endsWith('/auth/session')) {
      createCalled = true;
      return Promise.resolve(
        new Response(JSON.stringify({ valid: true, role: 'admin', apiKeyId: 'k-after-hang' }), { status: 200 }),
      );
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
  }) as typeof fetch;

  const delPromise = authApi.deleteSession({ timeoutMs: 80, retryDelayMs: 0 });
  const createPromise = authApi.createSession('owa_after_hang', { logoutWaitMs: 30 });

  const createRes = await createPromise;
  assert.equal(createCalled, true, 'createSession must not hang forever behind a stalled logout');
  assert.equal(createRes.status, 200);

  const delRes = await delPromise;
  assert.deepEqual(delRes, { ok: false });
});

test('keyed messageApi sends attach Idempotency-Key when supplied and omit it otherwise', async () => {
  const { messageApi } = await import('./api.ts');
  const seen: Array<{ path: string; key: string | null }> = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(/^.*\/api/, '');
    const headers = new Headers(init?.headers);
    seen.push({ path, key: headers.get('Idempotency-Key') });
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'm1', timestamp: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  await messageApi.sendText('s1', '100@c.us', 'hi', 'idem-1');
  await messageApi.sendText('s1', '100@c.us', 'hi');
  await messageApi.reply('s1', { chatId: '100@c.us', quotedMessageId: 'q1', text: 're' }, 'idem-2');
  await messageApi.sendMedia('s1', '100@c.us', 'image', { url: 'https://example.com/a.jpg' }, 'idem-3');
  await messageApi.sendLocation('s1', { chatId: '100@c.us', latitude: 1, longitude: 2 }, 'idem-4');
  await messageApi.sendContact('s1', { chatId: '100@c.us', contactName: 'A', contactNumber: '123' }, 'idem-5');
  await messageApi.sendSticker('s1', '100@c.us', { url: 'https://example.com/s.webp' }, 'idem-6');
  await messageApi.sendPoll('s1', { chatId: '100@c.us', name: 'Q', options: ['a', 'b'] }, 'idem-7');
  await messageApi.forward('s1', { fromChatId: '1@c.us', toChatId: '2@c.us', messageId: 'm0' }, 'idem-8');
  await messageApi.clickButton('s1', { chatId: '100@c.us', messageId: 'm0', buttonId: 'b1' }, 'idem-9');

  assert.deepEqual(seen, [
    { path: '/sessions/s1/messages/send-text', key: 'idem-1' },
    { path: '/sessions/s1/messages/send-text', key: null },
    { path: '/sessions/s1/messages/reply', key: 'idem-2' },
    { path: '/sessions/s1/messages/send-image', key: 'idem-3' },
    { path: '/sessions/s1/messages/send-location', key: 'idem-4' },
    { path: '/sessions/s1/messages/send-contact', key: 'idem-5' },
    { path: '/sessions/s1/messages/send-sticker', key: 'idem-6' },
    { path: '/sessions/s1/messages/send-poll', key: 'idem-7' },
    { path: '/sessions/s1/messages/forward', key: 'idem-8' },
    { path: '/sessions/s1/messages/click-button', key: 'idem-9' },
  ]);
});

test('request() and getBatchStatus attach a default timeout signal and honor timeoutMs override', async () => {
  const { messageApi, infraApi, DEFAULT_REQUEST_TIMEOUT_MS, DATA_MIGRATION_TIMEOUT_MS } = await import('./api.ts');
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 30_000);
  assert.ok(DATA_MIGRATION_TIMEOUT_MS > DEFAULT_REQUEST_TIMEOUT_MS);

  const seenSignals: Array<AbortSignal | null | undefined> = [];
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    seenSignals.push(init?.signal);
    return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
  }) as typeof fetch;

  await sessionApi.get('s1');
  await messageApi.getBatchStatus('s1', 'b1');
  await infraApi.exportData();
  await infraApi.importData({});

  assert.equal(seenSignals.length, 4);
  for (const sig of seenSignals) {
    assert.ok(sig instanceof AbortSignal, 'expected request to carry a timeout AbortSignal');
    assert.equal(sig.aborted, false);
  }

  // A hung getBatchStatus aborts cleanly when its timeout elapses.
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () => reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')),
        { once: true },
      );
    });
  }) as typeof fetch;

  const hold = setTimeout(() => {}, 1_000);
  try {
    await assert.rejects(messageApi.getBatchStatus('s1', 'b1', { timeoutMs: 25 }), { name: 'TimeoutError' });
  } finally {
    clearTimeout(hold);
  }
});

test('requestBlob composes caller AbortSignal with the default timeout so downloads cannot hang forever', async () => {
  const controller = new AbortController();
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () => reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')),
        { once: true },
      );
    });
  }) as typeof fetch;

  const hold = setTimeout(() => {}, 1_000);
  try {
    await assert.rejects(sessionApi.getMessageMediaBlob('s1', '100@c.us', 'WA1', controller.signal, 25), {
      name: 'TimeoutError',
    });
    assert.equal(controller.signal.aborted, false, 'timeout must not mutate caller controller');
  } finally {
    clearTimeout(hold);
  }
});

test('authApi.createSession and getSession attach default timeout signals', async () => {
  const { authApi } = await import('./api.ts');
  const seenSignals: Array<AbortSignal | null | undefined> = [];
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    seenSignals.push(init?.signal);
    return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
  }) as typeof fetch;

  await authApi.createSession('k1', { logoutWaitMs: 0 });
  await authApi.getSession();
  assert.equal(seenSignals.length, 2);
  for (const sig of seenSignals) {
    assert.ok(sig instanceof AbortSignal, 'expected authApi request to carry a timeout AbortSignal');
    assert.equal(sig.aborted, false);
  }

  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () => reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')),
        { once: true },
      );
    });
  }) as typeof fetch;

  const hold = setTimeout(() => {}, 1_000);
  try {
    await assert.rejects(authApi.getSession({ timeoutMs: 25 }), { name: 'TimeoutError' });
    await assert.rejects(authApi.createSession('k1', { logoutWaitMs: 0, timeoutMs: 25 }), { name: 'TimeoutError' });
  } finally {
    clearTimeout(hold);
  }
});

const enc = new TextEncoder();
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
};

function gateway(status = 200) {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  let respond!: (response: Response) => void;
  let seen: AbortSignal | undefined;
  let requestedPath = '';
  const stream = new ReadableStream<Uint8Array>({ start: controller => void (body = controller) });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    requestedPath = String(input).replace(/^.*\/api/, '');
    seen = init?.signal ?? undefined;
    if (seen?.aborted) return Promise.reject(seen.reason);
    return new Promise<Response>((resolve, reject) => {
      respond = resolve;
      seen?.addEventListener(
        'abort',
        () => {
          reject(seen!.reason);
          try {
            body.error(seen!.reason);
          } catch {
            /* already closed */
          }
        },
        { once: true },
      );
    });
  }) as typeof fetch;
  return {
    answer: () => respond(new Response(stream, { status, headers: { 'Content-Type': 'application/json' } })),
    push: (text: string) => body.enqueue(enc.encode(text)),
    end: () => body.close(),
    die: (error: Error) => body.error(error),
    signal: () => seen,
    path: () => requestedPath,
  };
}

const outcome = <T>(promise: Promise<T>) => {
  const state: { done: boolean; error?: Error; value?: T } = { done: false };
  promise.then(
    value => Object.assign(state, { done: true, value }),
    (error: Error) => Object.assign(state, { done: true, error }),
  );
  return state;
};

test('infraApi.restart does not bound a caller signal and uses DATA_MIGRATION_TIMEOUT_MS without one', async t => {
  const { infraApi, DATA_MIGRATION_TIMEOUT_MS, REQUEST_TIMEOUT_MESSAGE } = await import('./api.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const controller = new AbortController();
  const gw1 = gateway();
  const controlled = outcome(infraApi.restart(['redis'], [], controller.signal));
  await settle();
  assert.equal(gw1.signal(), controller.signal);
  t.mock.timers.tick(24 * 60 * 60_000);
  await settle();
  assert.equal(controlled.done, false, 'caller-controlled restart must not attach a silence timer');
  controller.abort(new DOMException('Stopped by caller', 'AbortError'));
  await settle();
  assert.equal(controlled.error?.name, 'AbortError');

  const gw2 = gateway();
  const timed = outcome(infraApi.restart(['redis'], []));
  await settle();
  t.mock.timers.tick(DATA_MIGRATION_TIMEOUT_MS - 1);
  await settle();
  assert.equal(timed.done, false);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(timed.error?.name, 'TimeoutError');
  assert.equal(timed.error?.message, REQUEST_TIMEOUT_MESSAGE);
  assert.equal(gw2.signal()?.aborted, true);
});

test('long-running plugin and media endpoints use LONG_REQUEST_TIMEOUT_MS', async t => {
  const { messageApi, LONG_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MESSAGE } =
    await import('./api.ts');
  assert.equal(LONG_REQUEST_TIMEOUT_MS, 120_000);
  assert.ok(LONG_REQUEST_TIMEOUT_MS > DEFAULT_REQUEST_TIMEOUT_MS);

  t.mock.timers.enable({ apis: ['setTimeout'] });

  const cases: Array<[string, () => Promise<unknown>]> = [
    ['/plugins/install-url', () => pluginsApi.installFromUrl('https://example.com/plugin.zip')],
    ['/plugins/p1/update', () => pluginsApi.updateFromUrl('p1', 'https://example.com/plugin-v2.zip')],
    ['/plugins/catalog', () => pluginsApi.catalog()],
    [
      '/sessions/s1/messages/send-image',
      () => messageApi.sendMedia('s1', '100@c.us', 'image', { url: 'https://example.com/a.jpg' }),
    ],
    [
      '/sessions/s1/messages/send-sticker',
      () => messageApi.sendSticker('s1', '100@c.us', { url: 'https://example.com/s.webp' }),
    ],
    ['/sessions/s1/status/send-image', () => sessionApi.postImageStatus('s1', { url: 'https://example.com/st.jpg' })],
  ];

  for (const [expectedPath, invoke] of cases) {
    const gw = gateway();
    const res = outcome(invoke());
    await settle();
    assert.equal(gw.path(), expectedPath);
    t.mock.timers.tick(LONG_REQUEST_TIMEOUT_MS - 1);
    await settle();
    assert.equal(res.done, false, `${expectedPath} timed out early`);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(res.error?.name, 'TimeoutError', expectedPath);
    assert.equal(res.error?.message, REQUEST_TIMEOUT_MESSAGE, expectedPath);
    assert.equal(gw.signal()?.aborted, true, expectedPath);
  }
});

test('slow session, media blob, bulk send, backup, and plugin lifecycle endpoints enforce their silence bounds', async t => {
  const {
    contactApi,
    infraApi,
    messageApi,
    DATA_BACKUP_TIMEOUT_MS,
    DATA_MIGRATION_TIMEOUT_MS,
    LONG_REQUEST_TIMEOUT_MS,
    DEFAULT_REQUEST_TIMEOUT_MS,
    REQUEST_TIMEOUT_MESSAGE,
  } = await import('./api.ts');
  assert.equal(DATA_BACKUP_TIMEOUT_MS, 60 * 60_000);

  t.mock.timers.enable({ apis: ['setTimeout'] });

  const cases: Array<[string, number, () => Promise<unknown>]> = [
    ['/sessions/s1/start', DATA_MIGRATION_TIMEOUT_MS, () => sessionApi.start('s1')],
    ['/sessions/s1/start?relink=true', DATA_MIGRATION_TIMEOUT_MS, () => sessionApi.start('s1', { relink: true })],
    ['/sessions/s1/stop', LONG_REQUEST_TIMEOUT_MS, () => sessionApi.stop('s1')],
    [
      '/sessions/s1/contacts/profile-pictures?ids=100%40c.us',
      LONG_REQUEST_TIMEOUT_MS,
      () => contactApi.profilePictures('s1', ['100@c.us']),
    ],
    ['/sessions/s1/pairing-code', LONG_REQUEST_TIMEOUT_MS, () => sessionApi.requestPairingCode('s1', '628123456789')],
    [
      '/sessions/s1/groups/g1%40g.us/picture',
      LONG_REQUEST_TIMEOUT_MS,
      () => sessionApi.setGroupPicture('s1', 'g1@g.us', 'AA==', 'image/png'),
    ],
    ['/sessions/s1', LONG_REQUEST_TIMEOUT_MS, () => sessionApi.delete('s1')],
    ['/sessions/s1/logout', LONG_REQUEST_TIMEOUT_MS, () => sessionApi.logout('s1')],
    ['/sessions/s1/force-kill', LONG_REQUEST_TIMEOUT_MS, () => sessionApi.forceKill('s1')],
    [
      '/sessions/s1/messages/100%40c.us/history?limit=50',
      DEFAULT_REQUEST_TIMEOUT_MS,
      () => sessionApi.getChatHistory('s1', '100@c.us', 50, false),
    ],
    [
      '/sessions/s1/messages/100%40c.us/history?limit=50&includeMedia=true',
      LONG_REQUEST_TIMEOUT_MS,
      () => sessionApi.getChatHistory('s1', '100@c.us', 50, true),
    ],
    [
      '/sessions/s1/messages/100%40c.us/WA1/media',
      LONG_REQUEST_TIMEOUT_MS,
      () => sessionApi.getMessageMediaBlob('s1', '100@c.us', 'WA1'),
    ],
    ['/sessions/s1/status/ST1/media', LONG_REQUEST_TIMEOUT_MS, () => sessionApi.getStatusMediaBlob('s1', 'ST1')],
    [
      '/sessions/s1/messages/send-bulk',
      LONG_REQUEST_TIMEOUT_MS,
      () => messageApi.sendBulk('s1', { messages: [{ chatId: '100@c.us', type: 'text', content: { text: 'hi' } }] }),
    ],
    [
      '/plugins/install',
      LONG_REQUEST_TIMEOUT_MS,
      () => pluginsApi.install(new File(['zip'], 'plugin.zip', { type: 'application/zip' })),
    ],
    ['/plugins/p1/enable', LONG_REQUEST_TIMEOUT_MS, () => pluginsApi.enable('p1')],
    ['/plugins/p1/disable', LONG_REQUEST_TIMEOUT_MS, () => pluginsApi.disable('p1')],
    ['/plugins/p1', LONG_REQUEST_TIMEOUT_MS, () => pluginsApi.uninstall('p1')],
    ['/infra/storage/files/count', LONG_REQUEST_TIMEOUT_MS, () => infraApi.getStorageFileCount()],
    ['/infra/export-data', DATA_BACKUP_TIMEOUT_MS, () => infraApi.exportData()],
    ['/infra/import-data', DATA_BACKUP_TIMEOUT_MS, () => infraApi.importData({})],
  ];

  for (const [expectedPath, boundMs, invoke] of cases) {
    const gw = gateway();
    const res = outcome(invoke());
    await settle();
    assert.equal(gw.path(), expectedPath);
    t.mock.timers.tick(boundMs - 1);
    await settle();
    assert.equal(res.done, false, `${expectedPath} timed out early`);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(res.error?.name, 'TimeoutError', expectedPath);
    assert.equal(res.error?.message, REQUEST_TIMEOUT_MESSAGE, expectedPath);
    assert.equal(gw.signal()?.aborted, true, expectedPath);
  }
});

test('a response that keeps arriving is never cut by the request bound', async t => {
  const { infraApi } = await import('./api.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tail =
    '{"exportedAt":"2026-12-16T00:00:00.000Z","tables":{},"counts":{},"skippedTables":[],"omittedInlineMedia":{"messages":0,"messageBatches":0}}';

  const gwExport = gateway();
  const exportRes = outcome(infraApi.exportData());
  await settle();
  gwExport.answer();
  for (let i = 0; i < 43; i++) {
    t.mock.timers.tick(20_000);
    gwExport.push(' ');
    await settle();
    assert.equal(exportRes.done, false, `export still open after ${(i + 1) * 20} s`);
  }
  gwExport.push(tail);
  gwExport.end();
  await settle();
  assert.equal(exportRes.error, undefined);
  assert.equal(await exportRes.value?.text(), ' '.repeat(43) + tail);

  const gwMedia = gateway();
  const mediaRes = outcome(sessionApi.getMessageMediaBlob('s1', 'c1@c.us', 'm1'));
  await settle();
  gwMedia.answer();
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(10_000);
    gwMedia.push('x');
    await settle();
    assert.equal(mediaRes.done, false, `media download still open after ${(i + 1) * 10} s`);
  }
  gwMedia.push(tail);
  gwMedia.end();
  await settle();
  assert.equal(mediaRes.error, undefined);
  assert.equal(await mediaRes.value?.text(), 'x'.repeat(20) + tail);

  const gwJson = gateway();
  const jsonRes = outcome(sessionApi.getChatMessages('s1', 'c1@c.us'));
  await settle();
  gwJson.answer();
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(5_000);
    gwJson.push(' ');
    await settle();
    assert.equal(jsonRes.done, false, `JSON response still open after ${(i + 1) * 5} s`);
  }
  gwJson.push('{"messages":[],"hasMore":false}');
  gwJson.end();
  await settle();
  assert.equal(jsonRes.error, undefined);
  assert.deepEqual(jsonRes.value, { messages: [], hasMore: false });
});

// Every delete answers 204. Node gives such an answer no body; Chrome gives it an empty stream, and a Response of that
// status refuses to be built around one.
test('a 204 with the empty body a browser gives it is an answer, not a failure', async () => {
  const noContent = new Response(null, { status: 204 });
  Object.defineProperty(noContent, 'body', { value: new ReadableStream({ start: stream => stream.close() }) });
  globalThis.fetch = (() => Promise.resolve(noContent)) as typeof fetch;
  assert.equal(await sessionApi.delete('s1'), undefined);
});

test('silence-bounded fetch handles fast completion, stalled bodies, network drops, proxy delays, and caller aborts', async t => {
  const { infraApi, messageApi, DATA_BACKUP_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MESSAGE } =
    await import('./api.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });

  // 1. Fast request completes and leaves no active timer behind.
  const gwFast = gateway();
  const fastRes = outcome(sessionApi.get('s1'));
  await settle();
  gwFast.answer();
  gwFast.push('{"id":"s1"}');
  gwFast.end();
  await settle();
  t.mock.timers.tick(24 * 60 * 60_000);
  await settle();
  assert.deepEqual(fastRes.value, { id: 's1' });

  // 2. Slow first byte rejects at DEFAULT_REQUEST_TIMEOUT_MS with fixed message and aborts fetch.
  const gwFirstByte = gateway();
  const slowHead = outcome(messageApi.getBatchStatus('s1', 'b1'));
  await settle();
  t.mock.timers.tick(DEFAULT_REQUEST_TIMEOUT_MS - 1);
  await settle();
  assert.equal(slowHead.done, false);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(slowHead.error?.name, 'TimeoutError');
  assert.equal(slowHead.error?.message, REQUEST_TIMEOUT_MESSAGE);
  assert.equal(gwFirstByte.signal()?.aborted, true);

  // 3. Stalled stream after initial bytes rejects once silence hits the bound.
  const gwStalled = gateway();
  const stalled = outcome(infraApi.exportData());
  await settle();
  gwStalled.answer();
  gwStalled.push(' ');
  await settle();
  t.mock.timers.tick(DATA_BACKUP_TIMEOUT_MS - 1);
  await settle();
  assert.equal(stalled.done, false);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(stalled.error?.name, 'TimeoutError');
  assert.equal(stalled.error?.message, REQUEST_TIMEOUT_MESSAGE);
  assert.equal(gwStalled.signal()?.aborted, true);

  // 4. Server dies mid-stream: network TypeError is forwarded, not masked as TimeoutError.
  const gwDie = gateway();
  const died = outcome(infraApi.exportData());
  await settle();
  gwDie.answer();
  gwDie.push(' ');
  await settle();
  gwDie.die(new TypeError('network error'));
  await settle();
  assert.equal(died.error?.name, 'TypeError');
  assert.equal(died.error?.message, 'network error');

  // 5. Caller abort pre-aborted and mid-stream, plus 204 no-body and stream cancel cleanup.
  const preAborted = new AbortController();
  preAborted.abort(new DOMException('Already cancelled', 'AbortError'));
  const gwPre = gateway();
  const preRes = outcome(sessionApi.getMessageMediaBlob('s1', 'c1@c.us', 'm1', preAborted.signal));
  await settle();
  assert.equal(gwPre.signal()?.aborted, true);
  assert.equal(preRes.error?.name, 'AbortError');

  const midAbort = new AbortController();
  const gwMid = gateway();
  const midRes = outcome(sessionApi.getMessageMediaBlob('s1', 'c1@c.us', 'm1', midAbort.signal));
  await settle();
  gwMid.answer();
  gwMid.push('x');
  await settle();
  midAbort.abort(new DOMException('User left', 'AbortError'));
  await settle();
  assert.equal(gwMid.signal()?.aborted, true);
  assert.equal(midRes.error?.name, 'AbortError');

  // 204 No Content response (no body) settles without retaining caller signal listeners.
  const noBodySignal = new AbortController();
  let removed = 0;
  const origRemove = noBodySignal.signal.removeEventListener.bind(noBodySignal.signal);
  noBodySignal.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
    removed++;
    return origRemove(...args);
  }) as AbortSignal['removeEventListener'];
  globalThis.fetch = (() => Promise.resolve(new Response(null, { status: 204 }))) as typeof fetch;
  await infraApi.healthCheck(noBodySignal.signal);
  assert.equal(removed, 1);

  // Stream cancel on auth Response forwards cancellation cleanly.
  const { authApi } = await import('./api.ts');
  const gwCancel = gateway();
  const authResPromise = authApi.getSession();
  await settle();
  gwCancel.answer();
  const authRes = await authResPromise;
  await authRes.body?.cancel('done');

  // 6. Error response preserves status and machine code through the body wrapper.
  const gwErr = gateway(409);
  const errRes = outcome(infraApi.exportData());
  await settle();
  gwErr.answer();
  gwErr.push(JSON.stringify({ message: 'Export already running', code: 'EXPORT_IN_PROGRESS' }));
  gwErr.end();
  await settle();
  const typedErr = errRes.error as (Error & { status?: number; code?: string }) | undefined;
  assert.equal(typedErr?.status, 409);
  assert.equal(typedErr?.code, 'EXPORT_IN_PROGRESS');

  // 7. Buffering proxy holds keepalives for 20 minutes, then delivers the export whole.
  const gwProxy = gateway();
  const proxyRes = outcome(infraApi.exportData());
  await settle();
  gwProxy.answer();
  t.mock.timers.tick(20 * 60_000);
  await settle();
  assert.equal(proxyRes.done, false);
  const tail = '{"exportedAt":"2026-12-16T00:00:00.000Z","tables":{}}';
  gwProxy.push(tail);
  gwProxy.end();
  await settle();
  assert.equal(await proxyRes.value?.text(), tail);
});
