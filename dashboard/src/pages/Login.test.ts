// Login page under the bare `node --test` runner, on the jsdom harness the other page tests use. The
// key typed at sign-in is the one the dashboard stores and compares against its API key prefixes, so it
// must be stored trimmed; a gateway that is down is not reported as an invalid key; and the form's
// alignment must follow the document direction set on <html>.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';

let sentKey: string | null = null;
let sentUrl: string | null = null;
let sentCredentials: RequestCredentials | undefined;
let reply: () => Response = okReply;
// The GET that follows a successful exchange: it only succeeds when the browser kept the session cookie.
let confirmReply: () => Response = okReply;
const requests: string[] = [];

function okReply(): Response {
  return new Response(
    JSON.stringify({ valid: true, role: 'admin', engineType: 'baileys', scoped: false, apiKeyId: 'key-admin-1' }),
    {
      headers: { 'Content-Type': 'application/json' },
    },
  );
}

function installFetchStub(): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url}`);
    if (method === 'GET') return Promise.resolve(confirmReply());
    sentUrl = url;
    sentKey = new Headers(init?.headers).get('X-API-Key');
    sentCredentials = init?.credentials;
    return Promise.resolve(reply());
  }) as typeof fetch;
}

let rtl: typeof import('@testing-library/react');
let Login: (typeof import('./Login.tsx'))['Login'];

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  (globalThis as Record<string, unknown>).__APP_VERSION__ = '0.0.0-test';
  (globalThis as Record<string, unknown>).__BUILD_TIME__ = '2026-01-01T00:00:00.000Z';
  installFetchStub();
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ Login } = await import('./Login.tsx'));
});

afterEach(() => {
  sentKey = null;
  sentUrl = null;
  sentCredentials = undefined;
  reply = okReply;
  confirmReply = okReply;
  requests.length = 0;
  sessionStorage.clear();
  localStorage.clear();
  rtl.cleanup();
});

test('a key pasted with surrounding whitespace is exchanged at /auth/session trimmed and never stored in web storage', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const logins: unknown[] = [];
  rtl.render(
    createElement(Login, {
      onLogin: ((session: unknown) => logins.push(session)) as never,
    }),
  );

  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: '  owa_k1_secret ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

  await waitFor(() => assert.equal(logins.length, 1));
  assert.equal(sentUrl, '/api/auth/session');
  assert.equal(sentKey, 'owa_k1_secret');
  assert.equal(sentCredentials, 'include');
  assert.deepEqual(requests, ['POST /api/auth/session', 'GET /api/auth/session']);
  assert.deepEqual(logins, [
    { role: 'admin', engineType: 'baileys', scoped: false, apiKeyId: 'key-admin-1', deniedPermissions: [] },
  ]);
  assert.equal(sessionStorage.getItem('openwa_api_key'), null);
  assert.equal(localStorage.getItem('openwa_api_key'), null);
});

async function submitAndReadError(): Promise<string> {
  const { screen, fireEvent } = rtl;
  rtl.render(createElement(Login, { onLogin: () => assert.fail('a refused key signed in') }));
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'owa_k1_secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  const message = await rtl.waitFor(() => {
    const el = document.querySelector('.error-message');
    assert.ok(el);
    return el.textContent ?? '';
  });
  return message;
}

// The only feedback a failed sign-in gives is this message, so it has to reach a screen reader and name the field it
// is about.
test('a refused sign-in is announced and tied to the key field', async () => {
  reply = () => new Response('', { status: 401 });
  await submitAndReadError();
  const alert = rtl.screen.getByRole('alert');
  assert.equal(alert.textContent, 'Invalid API key');
  const input = rtl.screen.getByLabelText('API Key');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(input.getAttribute('aria-describedby'), alert.id);
});

test('a proxy error page while the gateway is down is a connection error, not an invalid key', async () => {
  reply = () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
  assert.equal(await submitAndReadError(), 'Unable to connect to server. Please try again.');
});

test('a 5xx with a JSON message is still a connection error', async () => {
  reply = () => new Response(JSON.stringify({ statusCode: 503, message: 'Service Unavailable' }), { status: 503 });
  assert.equal(await submitAndReadError(), 'Unable to connect to server. Please try again.');
});

test('a refused key keeps the reason the gateway gave', async () => {
  reply = () => new Response(JSON.stringify({ statusCode: 401, message: 'API key has expired' }), { status: 401 });
  assert.equal(await submitAndReadError(), 'API key has expired');
});

test('a 401 without a message reads as an invalid key', async () => {
  reply = () => new Response('', { status: 401 });
  assert.equal(await submitAndReadError(), 'Invalid API key');
  assert.deepEqual(requests, ['POST /api/auth/session']);
});

// A browser that refuses the session cookie (an API on another site, blocked third-party cookies, a Secure cookie on
// a plain-http page) still gets a 200 from the exchange, and every request after it answers 401.
test('an exchange whose session cookie the browser did not keep stays on the form and says why', async () => {
  confirmReply = () =>
    new Response(JSON.stringify({ statusCode: 401, message: 'Session is required' }), { status: 401 });
  assert.equal(
    await submitAndReadError(),
    'The key was accepted, but this browser did not keep the session cookie. The dashboard and the API must be on the same site, or served from the same origin.',
  );
  assert.deepEqual(requests, ['POST /api/auth/session', 'GET /api/auth/session']);
});

// A 200 that is not the gateway's answer (a reverse proxy serving the app's HTML for a misrouted /api) or that does not
// say the key is valid signed in any typed text as a viewer, and every page then failed its first read.
for (const [label, body] of [
  ['an HTML page', '<!doctype html><title>OpenWA</title>'],
  ['valid: false', JSON.stringify({ valid: false })],
] as const) {
  test(`a 200 carrying ${label} is a connection error, not a sign-in`, async () => {
    const { screen, fireEvent } = rtl;
    reply = () => new Response(body, { status: 200 });
    // Recorded, not thrown: the form's own catch would turn a throw here into the very error this test expects.
    const logins: unknown[] = [];
    rtl.render(createElement(Login, { onLogin: ((session: unknown) => logins.push(session)) as never }));
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'owa_k1_secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await rtl.waitFor(() => assert.ok(logins.length > 0 || document.querySelector('.error-message')));
    assert.deepEqual(logins, [], 'the answer signed the key in');
    assert.equal(screen.getByRole('alert').textContent, 'Unable to connect to server. Please try again.');
  });
}

test('a refusal other than 401 without a message is a connection error, not an invalid key', async () => {
  reply = () => new Response('', { status: 403 });
  assert.equal(await submitAndReadError(), 'Unable to connect to server. Please try again.');
});

test('the login form aligns to the document direction, which is set on <html>', () => {
  const css = readFileSync(fileURLToPath(new URL('./Login.css', import.meta.url)), 'utf8');
  // i18n sets `dir` on the document element only, so a `[dir]` compound after another selector part
  // would need a second element carrying `dir` inside the page and never matches.
  assert.deepEqual(css.match(/[^\s,{}][^,{}]*\s\[dir[^\]]*\][^{]*/g) ?? [], []);
  assert.match(css, /\.login-container \.login-form \{\s*text-align: start;\s*\}/);
});

// The language picker shows the language in use; its name says it picks the language and keeps the shown words.
test('the language picker is named for what it sets and for the language it shows', () => {
  rtl.render(createElement(Login, { onLogin: () => undefined }));
  assert.ok(rtl.screen.getByRole('button', { name: 'Language, English' }));
});

test('an explicit sign-out notice renders inside an alert banner on the login screen', () => {
  const notice = 'Sign-out did not reach the gateway. Your browser session cookie may still be active.';
  rtl.render(createElement(Login, { onLogin: () => undefined, notice }));
  const alert = rtl.screen.getByRole('alert');
  assert.equal(alert.textContent, notice);
});
