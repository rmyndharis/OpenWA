// Role gating of the Logs page under the bare `node --test` runner, rendered through the real App so
// both halves are covered: the sidebar entry (Layout) and the route itself (App). GET /audit is
// ADMIN-only, so an operator or viewer reaching /logs only ever saw a load error over an empty table.
import './test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { DASHBOARD_PAGE_CAPABILITIES } from './utils/dashboardAccess.ts';

let role = 'operator';
let scoped = false;
let deniedPermissions: string[] = [];
const requested: string[] = [];

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function installFetchStub(): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    requested.push(path);
    if (path === '/api/auth/session') {
      if (method === 'DELETE') return Promise.resolve(jsonResponse({ ok: true }));
      return Promise.resolve(jsonResponse({ valid: true, role, scoped, deniedPermissions, apiKeyId: 'key-test-1' }));
    }
    if (path === '/api/audit' || path.startsWith('/api/audit?'))
      return Promise.resolve(jsonResponse({ data: [], total: 0 }));
    // One ready session: the Number Checker runs below need one, and the app's query cache keeps the first answer.
    if (path === '/api/sessions')
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Primary', status: 'ready', phone: '1' }]));
    if (path === '/api/webhooks') return Promise.resolve(jsonResponse([]));
    return Promise.resolve(jsonResponse({ message: `unstubbed ${path}` }, 404));
  }) as typeof fetch;
}

let rtl: typeof import('@testing-library/react');
let App: (typeof import('./App.tsx'))['default'];

before(async () => {
  const { installJsdomGlobals } = await import('./test-helpers/jsdom.ts');
  await installJsdomGlobals('http://localhost/logs');
  (globalThis as Record<string, unknown>).__APP_VERSION__ = '0.0.0-test';
  (globalThis as Record<string, unknown>).__BUILD_TIME__ = new Date(0).toISOString();
  // jsdom has no matchMedia; the theme hook reads it for the system preference.
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  installFetchStub();
  // App owns a module-level QueryClient this file cannot clear, and its five-minute gcTime timers would
  // hold the test process open after the last case. Unref them so they never keep the runner alive.
  const { timeoutManager } = await import('@tanstack/react-query');
  const unref = (id: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> => id.unref();
  timeoutManager.setTimeoutProvider({
    setTimeout: (callback, delay) => unref(setTimeout(callback, delay)),
    clearTimeout: id => clearTimeout(id),
    setInterval: (callback, delay) => unref(setInterval(callback, delay)),
    clearInterval: id => clearInterval(id),
  });
  const { i18nReady } = await import('./i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ default: App } = await import('./App.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  scoped = false;
  deniedPermissions = [];
  window.sessionStorage.clear();
});

function renderAt(path: string, as: string): void {
  role = as;
  requested.length = 0;
  window.history.replaceState(null, '', path);
  window.sessionStorage.setItem('openwa_api_key_id', 'key-test-1');
  window.sessionStorage.setItem('openwa_user_role', as);
  rtl.render(createElement(App));
}

const logsLink = (): Element | null => document.querySelector('a[href="/logs"]');

test('an operator gets no Logs entry and /logs sends them home', async () => {
  renderAt('/logs', 'operator');
  // The sidebar renders once the lazy route resolves; wait for a nav entry every role has.
  await rtl.waitFor(() => assert.ok(document.querySelector('a[href="/sessions"]')));
  assert.equal(logsLink() === null, true, 'the Logs nav entry is shown to an operator');
  await rtl.waitFor(() => assert.equal(window.location.pathname, '/'));
});

test('an admin keeps the Logs entry and the route', async () => {
  renderAt('/logs', 'admin');
  await rtl.waitFor(() => assert.ok(logsLink(), 'the Logs nav entry is missing for an admin'));
  // Give the router a chance to redirect before asserting that it did not.
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(window.location.pathname, '/logs');
});

test('an operator opening /number-checker gets the Number Checker page', async () => {
  renderAt('/number-checker', 'operator');
  await rtl.waitFor(() => assert.ok(document.querySelector('.number-checker'), 'the page did not render'), {
    timeout: 10_000,
  });
  assert.equal(window.location.pathname, '/number-checker');
});

for (const [page, capability] of [
  ['sessions', 'sessions:read'],
  ['chats', 'chats:read'],
  // Chats, Auto Reply and Templates start from the session list, and can show nothing but its refusal without it.
  ['chats', 'sessions:read'],
  ['autoreply', 'automation:read'],
  ['autoreply', 'sessions:read'],
  ['number-checker', 'contacts:read'],
  ['webhooks', 'webhooks:read'],
  ['templates', 'templates:read'],
  ['templates', 'sessions:read'],
  ['message-tester', 'messages:send'],
] as const) {
  test(`blocking ${capability} hides /${page} and rejects its direct route`, async () => {
    deniedPermissions = [capability];
    window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(deniedPermissions));
    renderAt(`/${page}`, 'operator');
    // Webhooks stays for a key blocking sessions:read, which loses Sessions and Chats.
    await rtl.waitFor(() =>
      assert.ok(document.querySelector('a[href="/sessions"], a[href="/chats"], a[href="/webhooks"]')),
    );
    await rtl.waitFor(() => assert.notEqual(window.location.pathname, `/${page}`));
    assert.equal(document.querySelector(`a[href="/${page}"]`), null);
  });
}

// Only an unscoped admin's overview reads statistics, so blocking them takes that part away, never the page.
for (const role of ['operator', 'admin']) {
  test(`an ${role} blocked from stats:read keeps the overview, which reads no statistics`, async () => {
    deniedPermissions = ['stats:read'];
    window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(deniedPermissions));
    renderAt('/', role);
    await rtl.waitFor(
      () => assert.ok(document.querySelector('.dashboard .stats-grid'), 'the overview did not render'),
      {
        timeout: 10_000,
      },
    );
    assert.equal(window.location.pathname, '/');
    assert.ok(document.querySelector('a[href="/"]'), 'the overview link is missing');
    // The statistics read starts with the session list's, which the rendered cards have already waited for.
    assert.deepEqual(
      requested.filter(path => path.startsWith('/api/stats/')),
      [],
      'statistics were read for a key that blocks them',
    );
  });
}

for (const [page, capability] of [
  ['api-keys', 'apikeys:manage'],
  ['infrastructure', 'infra:read'],
  ['plugins', 'plugins:read'],
  ['logs', 'audit:read'],
] as const) {
  test(`an admin blocked from ${capability} cannot see or open /${page}`, async () => {
    deniedPermissions = [capability];
    window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(deniedPermissions));
    renderAt(`/${page}`, 'admin');
    await rtl.waitFor(() => assert.ok(document.querySelector('a[href="/sessions"]')));
    await rtl.waitFor(() => assert.notEqual(window.location.pathname, `/${page}`));
    assert.equal(document.querySelector(`a[href="/${page}"]`), null);
  });
}

test('a key blocked from every page gets a stable no-access screen instead of a redirect loop', async () => {
  deniedPermissions = [...new Set(Object.values(DASHBOARD_PAGE_CAPABILITIES).flat())];
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(deniedPermissions));
  renderAt('/', 'operator');
  await rtl.screen.findByRole('alert');
  assert.match(document.querySelector('[role="alert"]')?.textContent ?? '', /blocked from every dashboard page/i);
  assert.equal(document.querySelector('.sidebar-nav a'), null);
});

// API keys, Infrastructure and Plugins read routes that refuse any session-scoped key, so a scoped
// admin opening one by URL or reload must be sent home rather than mount a page whose reads all 403.
for (const page of ['api-keys', 'infrastructure', 'plugins']) {
  test(`a session-scoped admin opening /${page} is sent home without calling its routes`, async () => {
    scoped = true;
    window.sessionStorage.setItem('openwa_key_scoped', 'true');
    renderAt(`/${page}`, 'admin');
    await rtl.waitFor(() => assert.ok(document.querySelector('a[href="/sessions"]')));
    await rtl.waitFor(() => assert.equal(window.location.pathname, '/'));
    await new Promise(resolve => setTimeout(resolve, 50));
    const refused = requested.filter(path => /^\/api\/(auth\/api-keys|infra|plugins)/.test(path));
    assert.deepEqual(refused, [], 'the page sent reads a session-scoped key is refused on');
  });
}

// The startup GET /auth/session hydration is not cancelled by a logout. If it lands after the user
// has signed back in with another key, its answer is about an older session and must not touch
// the new session's role.
test('a startup validation that lands after a sign-in with another key is ignored', async () => {
  const previous = globalThis.fetch;
  let answerStale: ((res: Response) => void) | undefined;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    if (url.endsWith('/api/auth/session')) {
      const newViewer = jsonResponse({ valid: true, role: 'viewer', apiKeyId: 'key-new-viewer' });
      // Only the startup validation is held; the sign-in's own check of the new cookie answers at once.
      if (method === 'GET' && !answerStale) return new Promise<Response>(resolve => (answerStale = resolve));
      if (method === 'DELETE') return Promise.resolve(jsonResponse({ ok: true }));
      return Promise.resolve(newViewer);
    }
    return previous(input, init);
  }) as typeof fetch;
  try {
    window.history.replaceState(null, '', '/');
    window.sessionStorage.setItem('openwa_api_key_id', 'key-old-admin');
    window.sessionStorage.setItem('openwa_user_role', 'admin');
    rtl.render(createElement(App));

    const logout = await rtl.waitFor(() => {
      const button = document.querySelector('.logout-btn');
      assert.ok(button);
      return button;
    });
    rtl.fireEvent.click(logout);
    const input = await rtl.waitFor(() => {
      const field = document.getElementById('apiKey');
      assert.ok(field);
      return field;
    });
    rtl.fireEvent.change(input, { target: { value: 'new-viewer-key' } });
    rtl.fireEvent.submit(input.closest('form')!);
    await rtl.waitFor(() => assert.ok(document.querySelector('a[href="/sessions"]')));
    assert.equal(logsLink() === null, true, 'the Logs nav entry is shown to a viewer');

    assert.ok(answerStale, 'the startup validation was never sent');
    await rtl.act(async () => {
      answerStale!(jsonResponse({ valid: true, role: 'admin', apiKeyId: 'key-old-admin' }));
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    assert.equal(logsLink() === null, true, "the old session's admin role was applied to the new viewer session");
    assert.equal(window.sessionStorage.getItem('openwa_api_key_id'), 'key-new-viewer');
    assert.equal(window.sessionStorage.getItem('openwa_api_key'), null);
  } finally {
    globalThis.fetch = previous;
  }
});

// The Number Checker page is a lazy route, so a bulk run held by the page itself ends with the page. These go
// through the real App: the run has to survive a move to another route, and end with a logout.
const THREE_NUMBERS = '911111111111\n912222222222\n913333333333';

async function startBulkRun(role = 'operator'): Promise<{ lookups: string[]; restore: () => void }> {
  const previous = globalThis.fetch;
  const lookups: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/contacts/check/')) {
      const number = url.split('/contacts/check/')[1];
      lookups.push(number);
      return Promise.resolve(jsonResponse({ number, exists: true, whatsappId: `${number}@c.us` }));
    }
    return previous(input, init);
  }) as typeof fetch;
  renderAt('/number-checker', role);
  rtl.fireEvent.click(await rtl.screen.findByRole('tab', { name: /Bulk/i }, { timeout: 10_000 }));
  await rtl.screen.findByRole('option', { name: /Primary/ });
  rtl.fireEvent.change(rtl.screen.getByPlaceholderText(/9612345678/i), { target: { value: THREE_NUMBERS } });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: /Start Batch Check/i }));
  await rtl.waitFor(() => assert.equal(lookups.length, 1));
  return { lookups, restore: () => (globalThis.fetch = previous) };
}

test('a bulk Number Checker run goes on while another page is open and is there when the page is opened again', async () => {
  const { lookups, restore } = await startBulkRun();
  try {
    rtl.fireEvent.click(document.querySelector('a[href="/webhooks"]')!);
    // Compared as a boolean: a failed assert.equal on a DOM node formats the whole jsdom tree and stalls the runner.
    await rtl.waitFor(() => assert.equal(document.querySelector('.number-checker') === null, true));
    assert.equal(window.location.pathname, '/webhooks');
    await rtl.waitFor(() => assert.equal(lookups.length, 3), { timeout: 5_000 });

    rtl.fireEvent.click(document.querySelector('a[href="/number-checker"]')!);
    await rtl.waitFor(() => assert.ok(document.querySelector('.number-checker')), { timeout: 10_000 });
    const rows = () => document.querySelectorAll('.nc-history-table tbody tr').length;
    await rtl.waitFor(() => assert.equal(rows(), 3));
    assert.deepEqual(lookups, ['911111111111', '912222222222', '913333333333']);
  } finally {
    restore();
  }
});

test('signing out ends a bulk Number Checker run, and the next sign-in starts with no rows', async () => {
  const { lookups, restore } = await startBulkRun();
  try {
    rtl.fireEvent.click(document.querySelector('.logout-btn')!);
    await rtl.waitFor(() => assert.ok(document.getElementById('apiKey')));
    await new Promise(resolve => setTimeout(resolve, 1_500));
    assert.deepEqual(lookups, ['911111111111']);

    const input = document.getElementById('apiKey')!;
    rtl.fireEvent.change(input, { target: { value: 'next-key' } });
    rtl.fireEvent.submit(input.closest('form')!);
    await rtl.waitFor(() => assert.ok(document.querySelector('a[href="/number-checker"]')));
    window.history.replaceState(null, '', '/number-checker');
    rtl.fireEvent.click(document.querySelector('a[href="/number-checker"]')!);
    await rtl.waitFor(() => assert.ok(document.querySelector('.number-checker')), { timeout: 10_000 });
    assert.equal(document.querySelectorAll('.nc-history-table tbody tr').length, 0);
  } finally {
    restore();
  }
});

for (const [label, failDelete] of [
  ['network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['HTTP 502', () => Promise.resolve(new Response('Bad Gateway', { status: 502 }))],
] as const) {
  test(`signing out shows a visible alert on Login when DELETE /auth/session hits a ${label}`, async () => {
    const previous = globalThis.fetch;
    let deleteAttempts = 0;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/api/auth/session') && method === 'DELETE') {
        deleteAttempts++;
        return failDelete();
      }
      return previous(input, init);
    }) as typeof fetch;
    try {
      renderAt('/', 'admin');
      const logout = await rtl.waitFor(() => {
        const button = document.querySelector('.logout-btn');
        assert.ok(button);
        return button;
      });
      rtl.fireEvent.click(logout);
      await rtl.waitFor(() => assert.ok(document.getElementById('apiKey')));
      const alert = await rtl.waitFor(() => rtl.screen.getByRole('alert'), { timeout: 5_000 });
      assert.match(alert.textContent ?? '', /gateway/i);
      assert.match(alert.textContent ?? '', /cookie|session/i);
      assert.equal(deleteAttempts, 2);
    } finally {
      globalThis.fetch = previous;
    }
  });
}

for (const [status, body] of [
  [401, 'Unauthorized'],
  [404, 'Not Found'],
] as const) {
  test(`signing out shows a visible alert on Login after one attempt when DELETE /auth/session returns ${status}`, async () => {
    const previous = globalThis.fetch;
    let deleteAttempts = 0;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/api/auth/session') && method === 'DELETE') {
        deleteAttempts++;
        return Promise.resolve(new Response(body, { status }));
      }
      return previous(input, init);
    }) as typeof fetch;
    try {
      renderAt('/', 'admin');
      const logout = await rtl.waitFor(() => {
        const button = document.querySelector('.logout-btn');
        assert.ok(button);
        return button;
      });
      rtl.fireEvent.click(logout);
      await rtl.waitFor(() => assert.ok(document.getElementById('apiKey')));
      const alert = await rtl.waitFor(() => rtl.screen.getByRole('alert'), { timeout: 5_000 });
      assert.match(alert.textContent ?? '', /gateway/i);
      assert.match(alert.textContent ?? '', /cookie|session/i);
      assert.equal(deleteAttempts, 1);
    } finally {
      globalThis.fetch = previous;
    }
  });
}

test('signing out stays silent on Login when DELETE /auth/session confirms { ok: true }', async () => {
  const previous = globalThis.fetch;
  let answered = false;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    if (url.endsWith('/api/auth/session') && method === 'DELETE') {
      answered = true;
      return Promise.resolve(jsonResponse({ ok: true }));
    }
    return previous(input, init);
  }) as typeof fetch;
  try {
    renderAt('/', 'admin');
    const logout = await rtl.waitFor(() => {
      const button = document.querySelector('.logout-btn');
      assert.ok(button);
      return button;
    });
    rtl.fireEvent.click(logout);
    await rtl.waitFor(() => assert.ok(document.getElementById('apiKey')));
    await rtl.waitFor(() => assert.ok(answered));
    await rtl.act(async () => {});
    assert.equal(rtl.screen.queryByRole('alert'), null);
  } finally {
    globalThis.fetch = previous;
  }
});

// The gateway can be on this machine or on the local network, which a browser without internet reaches all the same.
// The app's own query client is what decides whether a request waits for the browser to call itself online.
test('a list is read and a change is sent while the browser calls itself offline', async () => {
  const { onlineManager } = await import('@tanstack/react-query');
  const rules = '/api/sessions/s1/automation-rules';
  onlineManager.setOnline(false);
  try {
    renderAt('/autoreply', 'operator');
    await rtl.waitFor(() => assert.ok(requested.includes(rules), 'the list waits for the browser to be online'));
    const create = await rtl.screen.findByRole<HTMLButtonElement>('button', { name: 'New Rule' });
    await rtl.waitFor(() => assert.equal(create.disabled, false));
    const asked = () => requested.filter(path => path === rules).length;
    // The stub refuses the list, which is asked for once more before the page says so.
    await rtl.screen.findByText(`unstubbed ${rules}`, undefined, { timeout: 5_000 });
    const before = asked();
    rtl.fireEvent.click(create);
    for (const [label, value] of [
      ['Name', 'Away'],
      ['Reply', 'Back at nine.'],
    ]) {
      rtl.fireEvent.change(rtl.screen.getByLabelText(label), { target: { value } });
    }
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Create' }));
    await rtl.waitFor(() => assert.ok(asked() > before, 'the rule waits for the browser to be online'));
    await rtl.waitFor(() =>
      assert.equal(rtl.screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled, false),
    );
  } finally {
    onlineManager.setOnline(true);
  }
});
