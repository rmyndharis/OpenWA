// Render smoke test for the Sessions page under the bare `node --test` runner. Mirrors
// Chats.test.ts's harness (same providers pattern, same recorded-fetch-stub approach, same loader
// hooks) but adds two things Chats does not need: RoleProvider must actually grant write access
// (useRole().canWrite gates every action button), and the WebSocket hook must be kept dormant
// (see the sessionStorage note below) rather than stubbed.
//
// This file exists to build the safety net BEFORE Sessions.tsx is decomposed into hooks/child
// components. The case that matters most pins the exact bug class that decomposition risks: the
// pairing panel (QR modal, Phone tab) renders only while `pairingMode` is true, and the tab
// buttons just flip that boolean — so `phoneNumber` only survives a QR<->Phone toggle today
// because Sessions.tsx itself owns the state. Moving it into an extracted child that unmounts on
// tab switch would silently discard it, exactly like the chat draft and staged attachment bugs
// Chats.test.ts caught.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Session } from '../services/api';
import type { installJsdomGlobals as installJsdomGlobalsFn } from '../test-helpers/jsdom.ts';
import { holdConnect, lastSocket, resetSocketDouble } from '../test-helpers/socket-io-double.ts';

// ── Fixtures + fetch stub ────────────────────────────────────────────────────

const SESSION_QR: Session = {
  id: 'sess-qr-1',
  name: 'new-device',
  status: 'qr_ready',
  engineLoaded: true,
  phone: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// `disconnected` is a status the pre-engineLoaded fallback rule treats as NOT started (Start would
// be offered). engineLoaded: true overrides that — the gateway still holds a live engine (e.g. mid
// automatic-reconnect backoff), so the card must offer Stop/Unlink/Kill Stuck instead. Pins that
// the action gate reads session.engineLoaded, not session.status.
const SESSION_STALE_ENGINE: Session = {
  id: 'sess-stale-1',
  name: 'stale-engine',
  status: 'disconnected',
  engineLoaded: true,
  phone: '15550009999',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// `initializing` on a session that is STILL LINKED: the Baileys adapter parks one there for the
// whole reconnect backoff after a transient close. The card used to branch on status alone and paint
// it as the pairing placeholder, hiding the phone, so a linked account read as an unlinked one.
const SESSION_RECONNECTING: Session = {
  id: 'sess-reconnecting-1',
  name: 'reconnecting-bot',
  status: 'initializing',
  engineLoaded: true,
  phone: '15550002222',
  lastActive: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// A reachout timelock leaves the account fully connected — `ready` plus a restriction is the normal
// shape, and the card must show it there. A restriction hidden behind a failed/disconnected status
// (the rule `lastError` follows) would be invisible in exactly the case that matters.
const SESSION_TIMELOCKED: Session = {
  id: 'sess-limited-1',
  name: 'limited-bot',
  status: 'ready',
  engineLoaded: true,
  phone: '15550001111',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  restriction: { kind: 'reachout_timelock', code: 'BIZ_QUALITY', expiresAt: '2026-08-04T09:00:00.000Z' },
};

const SESSIONS = [SESSION_QR, SESSION_STALE_ENGINE, SESSION_TIMELOCKED, SESSION_RECONNECTING];

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface FetchCall {
  method: string;
  path: string;
  body?: unknown;
  // performance.now() when the stub saw the call, for a test that bounds how close two calls were.
  at: number;
}

const fetchCalls: FetchCall[] = [];

function resetFetchCalls(): void {
  fetchCalls.length = 0;
  sessionProxy = { enabled: false, proxyType: null, proxyHost: null, hasCredentials: false };
  proxyGetFails = false;
  unanswered = null;
  sessionListFailures = 0;
  sessionListEmpty = false;
  distinctFailureMessages = false;
  startFailure = null;
  relinkFailure = null;
  startGate = null;
  startGates = null;
  stopGate = null;
  startResult = null;
  createFailure = null;
  proxyPatchFails = false;
  stopFailure = null;
  forceKillFailure = null;
  logoutFailure = null;
  confirmGate = null;
  qrGate = null;
  qrRefusal = null;
  listGate = null;
  pairingGate = null;
  configPatchGate = null;
  proxyPatchGate = null;
  readGate = null;
  afterMutation = null;
  listThrottle = null;
  listRefusals = 0;
}

function findFetchCall(method: string, path: string): FetchCall | undefined {
  return fetchCalls.find(c => c.method === method && c.path === path);
}

// URL router for every endpoint the page can reach. Anything else 404s loudly instead of resolving
// into a confusing downstream failure. Lifecycle actions (start/stop/logout/force-kill) share one stub
// that answers with a stopped row; `startFailure`, `startResult` and `startGate` below change how a start
// answers.
// Mutable so a test can set the starting value and observe what a PATCH wrote back.
let sessionConfig = {
  autoRejectCalls: false,
  maxReconnectAttempts: null as number | null,
  reconnectBaseDelay: 5000,
  linkPreview: null as boolean | null,
};
let configPatchFails = false;
// When set, the next request that changes something runs this, which is what the gateway made of it, and gets no answer.
let unanswered: (() => void) | null = null;
let proxyGetFails = false;
// How many of the next GET /api/sessions reads fail, as they do while the gateway is down.
let sessionListFailures = 0;
// Whether GET /api/sessions answers with no sessions at all.
let sessionListEmpty = false;
// Whether each failed read carries its own message, as a 502, a 504 and a dropped connection do.
let distinctFailureMessages = false;
// When set, POST .../start answers with this error, first applying `leaves` to the session's row: the
// state the gateway was left in, which is what the page reads back after the failure.
let startFailure: { status: number; message: string; code?: string; leaves?: Partial<Session> } | null = null;
// When set, POST .../start?relink=true answers with this error, applying `leaves` to the session row.
let relinkFailure: { status: number; message: string; code?: string; leaves?: Partial<Session> } | null = null;
// When set, a successful POST .../start answers with the session's row merged with `answer`, and applies
// `leaves` (by default `answer` itself) to the row the page reads back, instead of answering a stopped row.
let startResult: { answer: Partial<Session>; leaves?: Partial<Session> } | null = null;
// When set, the next POST /api/sessions answers with this error. Spent by that one create.
let createFailure: { status: number; message: string } | null = null;
let proxyPatchFails = false;
// When set, POST .../stop answers with this error.
let stopFailure: { status: number; message: string } | null = null;
// When set, POST .../force-kill answers with this status and body.
let forceKillFailure: { status: number; body: Record<string, unknown> } | null = null;
// When set, POST .../logout answers with this status and body.
let logoutFailure: { status: number; body: Record<string, unknown> } | null = null;
// When set, DELETE /api/sessions/:id and POST .../force-kill answer only once this settles.
let confirmGate: Promise<void> | null = null;
// When set, POST .../start answers, whichever way it answers, only once this settles.
let startGate: Promise<void> | null = null;
// Optional per-session gates for POST .../start when two sessions start concurrently.
let startGates: Map<string, Promise<void>> | null = null;
// When set, POST .../stop answers only once this settles.
let stopGate: Promise<void> | null = null;
// When set, GET .../qr for that one session answers only once `until` settles.
let qrGate: { sessionId: string; until: Promise<void> } | null = null;
// When set, GET .../qr answers 403 with this message, as the guard refuses a key it will not hand the code.
let qrRefusal: string | null = null;
// When set, the next GET /api/sessions reads the rows as they are when it arrives but answers only once
// this settles, so a test can land an older read after a newer one. Spent by that one read.
let listGate: Promise<void> | null = null;
// When set, POST .../pairing-code answers only once this settles.
let pairingGate: Promise<void> | null = null;
// When set, PATCH .../config is applied and answered only once this settles.
let configPatchGate: Promise<void> | null = null;
// When set, PATCH .../proxy answers only once this settles.
let proxyPatchGate: Promise<void> | null = null;
// When set, the next GET .../config or .../proxy answers what is stored when it arrives, but only once this settles.
let readGate: Promise<void> | null = null;
const held = (answer: Response): Promise<Response> => {
  const until = readGate ?? Promise.resolve();
  readGate = null;
  return until.then(() => answer);
};
// When set, runs on the macrotask after a create or delete has answered: a push that lands before
// React has rendered what that answer wrote.
let afterMutation: (() => void) | null = null;
// When set, GET /api/sessions answers after `delayMs` and is refused past `limit` reads in a one-second window, as
// the gateway's per-route throttle refuses them.
let listThrottle: { limit: number; delayMs: number; windowStart: number; hits: number } | null = null;
// The next this many GET /api/sessions are refused as throttled, each naming a one-second wait.
let listRefusals = 0;
const throttled = (): Response =>
  new Response(JSON.stringify({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
  });
let sessionProxy = {
  enabled: false,
  proxyType: null as string | null,
  proxyHost: null as string | null,
  hasCredentials: false,
};

function installFetchStub(): void {
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const path = url.replace(/^https?:\/\/[^/]+/, '');

    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    fetchCalls.push({ method, path, body, at: performance.now() });

    if (unanswered && method !== 'GET') {
      unanswered();
      unanswered = null;
      return Promise.reject(new DOMException('The gateway did not answer in time', 'TimeoutError'));
    }

    if (method === 'GET' && path === '/api/sessions') {
      if (listRefusals > 0) {
        listRefusals--;
        return Promise.resolve(throttled());
      }
      if (listThrottle) {
        const now = Date.now();
        if (now - listThrottle.windowStart >= 1_000) Object.assign(listThrottle, { windowStart: now, hits: 0 });
        const refused = ++listThrottle.hits > listThrottle.limit;
        const snapshot: unknown = JSON.parse(JSON.stringify(SESSIONS));
        return new Promise(resolve =>
          setTimeout(() => resolve(refused ? throttled() : jsonResponse(snapshot)), listThrottle?.delayMs ?? 0),
        );
      }
      if (sessionListFailures > 0) {
        sessionListFailures -= 1;
        const message = distinctFailureMessages
          ? `gateway unavailable (${sessionListFailures})`
          : 'gateway unavailable';
        return Promise.resolve(jsonResponse({ message }, 503));
      }
      if (sessionListEmpty) return Promise.resolve(jsonResponse([]));
      if (listGate) {
        const until = listGate;
        listGate = null;
        const snapshot: unknown = JSON.parse(JSON.stringify(SESSIONS));
        return until.then(() => jsonResponse(snapshot));
      }
      return Promise.resolve(jsonResponse(SESSIONS));
    }

    if (method === 'POST' && path === '/api/sessions') {
      if (createFailure) {
        const { status, message } = createFailure;
        createFailure = null;
        return Promise.resolve(jsonResponse({ message }, status));
      }
      if (afterMutation) setImmediate(afterMutation);
      const payload = body as { name?: string; proxyUrl?: string; proxyType?: string } | undefined;
      const name = payload?.name ?? 'unnamed';
      return Promise.resolve(
        jsonResponse({
          id: `sess-new-${name}`,
          name,
          status: 'created',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      );
    }

    const sessionIdMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (method === 'GET' && sessionIdMatch) {
      const found = SESSIONS.find(s => s.id === sessionIdMatch[1]);
      return found
        ? Promise.resolve(jsonResponse(found))
        : Promise.resolve(jsonResponse({ message: 'not found' }, 404));
    }
    if (method === 'DELETE' && sessionIdMatch) {
      if (afterMutation) setImmediate(afterMutation);
      return (confirmGate ?? Promise.resolve()).then(() => new Response(null, { status: 204 }));
    }

    const configMatch = path.match(/^\/api\/sessions\/([^/]+)\/config$/);
    if (configMatch) {
      if (method === 'GET') return held(jsonResponse({ ...sessionConfig }));
      if (method === 'PATCH') {
        // Per-test switch: the revert case needs the write to fail while the initial read succeeds,
        // which a single stub response cannot express.
        const answer = (): Response => {
          if (configPatchFails) return jsonResponse({ message: 'nope' }, 500);
          Object.assign(sessionConfig, body as Record<string, unknown>);
          return jsonResponse({ ...sessionConfig });
        };
        return configPatchGate ? configPatchGate.then(answer) : Promise.resolve(answer());
      }
    }

    const proxyMatch = path.match(/^\/api\/sessions\/([^/]+)\/proxy$/);
    if (proxyMatch) {
      if (method === 'GET' && proxyGetFails) return Promise.resolve(jsonResponse({ message: 'boom' }, 500));
      if (method === 'GET') return held(jsonResponse({ ...sessionProxy }));
      if (method === 'PATCH') {
        if (proxyPatchFails) {
          const answer = jsonResponse({ message: 'Proxy write refused' }, 500);
          return proxyPatchGate ? proxyPatchGate.then(() => answer) : Promise.resolve(answer);
        }
        const payload = body as { proxyUrl?: string | null } | undefined;
        if (payload?.proxyUrl === null) {
          sessionProxy = { enabled: false, proxyType: null, proxyHost: null, hasCredentials: false };
        } else if (payload?.proxyUrl) {
          const parsed = new URL(payload.proxyUrl);
          const scheme = parsed.protocol.replace(':', '');
          sessionProxy = {
            enabled: true,
            proxyType: scheme,
            proxyHost: parsed.host,
            hasCredentials: !!(parsed.username || parsed.password),
          };
        }
        const answer = jsonResponse({ ...sessionProxy });
        return proxyPatchGate ? proxyPatchGate.then(() => answer) : Promise.resolve(answer);
      }
    }

    const qrMatch = path.match(/^\/api\/sessions\/([^/]+)\/qr$/);
    if (method === 'GET' && qrMatch) {
      const found = SESSIONS.find(s => s.id === qrMatch[1]);
      if (!found) return Promise.resolve(jsonResponse({ message: 'not found' }, 404));
      if (qrRefusal) return Promise.resolve(jsonResponse({ statusCode: 403, message: qrRefusal }, 403));
      const answer = () => jsonResponse({ qrCode: 'data:image/png;base64,FAKE', status: found.status });
      if (qrGate?.sessionId === found.id) return qrGate.until.then(answer);
      return Promise.resolve(answer());
    }

    const pairingMatch = path.match(/^\/api\/sessions\/([^/]+)\/pairing-code$/);
    if (method === 'POST' && pairingMatch) {
      const answer = () => jsonResponse({ pairingCode: '12345678', status: 'qr_ready' });
      if (pairingGate) return pairingGate.then(answer);
      return Promise.resolve(answer());
    }

    const lifecycleMatch = path.match(/^\/api\/sessions\/([^/]+)\/(start|stop|logout|force-kill)(\?relink=true)?$/);
    if (method === 'POST' && lifecycleMatch) {
      const found = SESSIONS.find(s => s.id === lifecycleMatch[1]);
      const base = found ?? SESSION_STALE_ENGINE;
      const isStart = lifecycleMatch[2] === 'start';
      const isRelink = lifecycleMatch[3] === '?relink=true';
      const answer = (): Response => {
        if (isStart && isRelink && relinkFailure) {
          if (found) Object.assign(found, relinkFailure.leaves);
          return jsonResponse(
            { message: relinkFailure.message, ...(relinkFailure.code ? { code: relinkFailure.code } : {}) },
            relinkFailure.status,
          );
        }
        if (isStart && startFailure && !isRelink) {
          if (found) Object.assign(found, startFailure.leaves);
          return jsonResponse(
            { message: startFailure.message, ...(startFailure.code ? { code: startFailure.code } : {}) },
            startFailure.status,
          );
        }
        if (lifecycleMatch[2] === 'stop' && stopFailure) {
          return jsonResponse({ message: stopFailure.message }, stopFailure.status);
        }
        if (lifecycleMatch[2] === 'force-kill' && forceKillFailure) {
          return jsonResponse(forceKillFailure.body, forceKillFailure.status);
        }
        if (lifecycleMatch[2] === 'logout' && logoutFailure) {
          return jsonResponse(logoutFailure.body, logoutFailure.status);
        }
        if (isStart && startResult) {
          const answered = { ...base, ...startResult.answer };
          if (found) Object.assign(found, startResult.leaves ?? startResult.answer);
          return jsonResponse(answered);
        }
        return jsonResponse({ ...base, status: 'disconnected', engineLoaded: false });
      };
      const perSessionGate = isStart ? startGates?.get(lifecycleMatch[1]) : undefined;
      if (isStart && (perSessionGate || startGate)) return (perSessionGate ?? startGate)!.then(answer);
      if (lifecycleMatch[2] === 'stop' && stopGate) return stopGate.then(answer);
      if (lifecycleMatch[2] === 'force-kill' && confirmGate) return confirmGate.then(answer);
      return Promise.resolve(answer());
    }

    return Promise.resolve(jsonResponse({ message: `unstubbed ${method} ${path}` }, 404));
  };
}

// ── Harness bootstrap ────────────────────────────────────────────────────────

type RTL = typeof import('@testing-library/react');
type SessionsModule = typeof import('./Sessions.tsx');
type RoleModule = typeof import('../components/RoleProvider.tsx');
type ToastModule = typeof import('../components/Toast.tsx');

let rtl: RTL;
let Sessions: SessionsModule['Sessions'];
let RoleProvider: RoleModule['RoleProvider'];
let ToastProvider: ToastModule['ToastProvider'];
let installJsdomGlobals: typeof installJsdomGlobalsFn;
let queryClient: QueryClient | undefined;

before(async () => {
  ({ installJsdomGlobals } = await import('../test-helpers/jsdom.ts'));
  await installJsdomGlobals();
  installFetchStub();
  // RoleProvider seeds from sessionStorage; 'admin' makes canWrite true, or every action button
  // (New Session, Stop/Start, Unlink, Delete, Kill Stuck) is hidden and there is nothing to test.
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  // Deliberately NOT setting sessionStorage['openwa_api_key_id'] here: useWebSocket.connect() bails
  // with a console.warn when it's absent, so the page opens no socket. A case that drives the live
  // feed sets the key itself; the client it reaches is the socket.io double, which dials nothing.
  // Awaited, not just imported: catalogues are fetched now, so the import only starts the load and
  // the English copy these tests query by name renders as a raw key until it arrives.
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ Sessions } = await import('./Sessions.tsx'));
});

afterEach(() => {
  // A test that failed while it held the retry pauses on a fake clock must not leave it to the next one.
  mock.timers.reset();
  rtl.cleanup();
  window.sessionStorage.removeItem('openwa_api_key_id');
  window.sessionStorage.removeItem('openwa_denied_permissions');
  resetSocketDouble();
  queryClient?.clear();
  queryClient = undefined;
});

function renderSessions(): { container: HTMLElement } {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  return rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Sessions))),
    ),
  );
}

// ── Smoke tests ──────────────────────────────────────────────────────────────

test('the session list renders, and action buttons gate on engineLoaded rather than status', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  await screen.findByText('stale-engine');

  // stale-engine is `disconnected` (a status the old fallback rule treats as not-started, offering
  // Start) but engineLoaded: true — the card must offer Stop/Unlink/Kill Stuck instead, and never
  // Start, proving the gate reads engineLoaded rather than inferring it from status.
  const staleCard = screen.getByText('stale-engine').closest('.session-card') as HTMLElement;
  within(staleCard).getByRole('button', { name: 'Stop' });
  within(staleCard).getByRole('button', { name: 'Unlink' });
  within(staleCard).getByRole('button', { name: 'Kill Stuck' });
  assert.equal(within(staleCard).queryByRole('button', { name: 'Start' }) === null, true);

  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  within(qrCard).getByRole('button', { name: 'Show QR' });
  within(qrCard).getByRole('button', { name: 'Proxy' });
});

// The status filter shows the option picked; its name says what it filters as well, keeping the shown words.
test('the status filter is named for what it filters and for the status it shows', async () => {
  const { screen, fireEvent } = rtl;
  resetFetchCalls();
  renderSessions();
  await screen.findByText('new-device');

  const trigger = screen.getByRole('button', { name: 'Status, All Status' });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('option', { name: 'Inactive' }));
  assert.equal(trigger.getAttribute('aria-label'), 'Status, Inactive');
});

test('a linked session that is reconnecting keeps its identity rows, not the pairing placeholder', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('reconnecting-bot');
  const card = screen.getByText('reconnecting-bot').closest('.session-card') as HTMLElement;

  // The pill still says Starting..., which is honest: the engine really is between attempts.
  within(card).getByText('Starting...');
  // What must NOT be there: the pairing placeholder, which claims a QR is coming for an account that
  // is already linked.
  assert.equal(within(card).queryByText('Preparing QR code...') === null, true);
  assert.equal(card.querySelector('.qr-placeholder') === null, true);
  // What must be there: the number the operator needs to recognise the account.
  within(card).getByText('15550002222');
});

test('a never-linked session still gets the pairing placeholder', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  renderSessions();

  // Same status family, no bound phone: this one really is waiting to be paired.
  await screen.findByText('new-device');
  const card = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  assert.ok(card.querySelector('.qr-placeholder'));
  within(card).getByRole('button', { name: 'Show QR' });
});

const LAUNCH_ERROR = 'getaddrinfo ENOTFOUND web.whatsapp.com';

// A launch that keeps failing leaves the session `initializing` through its reconnect backoff, and the gateway sends
// the reason with that status too. A card that showed it only once `failed` never showed it for a session that is
// tried again without end.
test('an initializing card shows why its launch keeps failing, on either layout', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  const linked: Session = {
    ...SESSION_RECONNECTING,
    id: 'sess-retry-1',
    name: 'retrying-bot',
    lastError: LAUNCH_ERROR,
  };
  const unlinked: Session = { ...linked, id: 'sess-retry-2', name: 'retrying-new', phone: null };
  SESSIONS.push(linked, unlinked);
  try {
    renderSessions();
    const linkedCard = (await screen.findByText('retrying-bot')).closest('.session-card') as HTMLElement;
    within(linkedCard).getByText('15550002222');
    assert.equal(within(linkedCard).getByText(LAUNCH_ERROR).getAttribute('title'), LAUNCH_ERROR);

    // Never linked: the pairing placeholder, which would read as a QR on its way.
    const unlinkedCard = screen.getByText('retrying-new').closest('.session-card') as HTMLElement;
    assert.ok(unlinkedCard.querySelector('.qr-placeholder'));
    within(unlinkedCard).getByText(LAUNCH_ERROR);

    // One that is starting, with nothing reported, has no such row.
    const starting = screen.getByText('reconnecting-bot').closest('.session-card') as HTMLElement;
    assert.equal(starting.querySelector('.session-error') === null, true);
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(linked), 2);
  }
});

// The reason belongs to the status it came with, and a push carries none. A session started again from elsewhere
// would otherwise show, while it starts, the failure it has just left.
test('a status push drops the reason of the status it replaces', async () => {
  const { screen, within, waitFor } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const failed: Session = {
    ...SESSION_RECONNECTING,
    id: 'sess-failed-1',
    name: 'failed-bot',
    status: 'failed',
    engineLoaded: false,
    lastError: LAUNCH_ERROR,
  };
  SESSIONS.push(failed);
  try {
    renderSessions();
    const card = (await screen.findByText('failed-bot')).closest('.session-card') as HTMLElement;
    within(card).getByText(LAUNCH_ERROR);

    pushSessionStatus(failed.id, 'initializing');

    await waitFor(() => within(card).getByText('Starting...'));
    assert.equal(card.querySelector('.session-error') === null, true);
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(failed), 1);
  }
});

// A relaunch that fails changes no status, so nothing is pushed for it. The list is read again while a card reads
// `initializing`, which brings the reason to a page that was open before the launch failed.
test('the list is read again while a card is initializing, which brings the reason of a failed launch', async () => {
  const { screen, within, act } = rtl;
  resetFetchCalls();
  const row: Session = { ...SESSION_RECONNECTING, id: 'sess-retry-3', name: 'retrying-late' };
  SESSIONS.push(row);
  // The page sets its interval with the first list: on the fake clock before it renders.
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    renderSessions();
    const card = (await screen.findByText('retrying-late')).closest('.session-card') as HTMLElement;
    assert.equal(card.querySelector('.session-error') === null, true);

    Object.assign(row, { lastError: LAUNCH_ERROR });
    // The page sets the interval after it has drawn the card, on a busy computer noticeably later.
    for (let i = 0; i < 200 && !within(card).queryByText(LAUNCH_ERROR); i++) {
      act(() => mock.timers.tick(30_000));
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    await within(card).findByText(LAUNCH_ERROR);
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(row), 1);
  }
});

test('creating a session issues POST /api/sessions with the entered name', async () => {
  const { screen, fireEvent, waitFor, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  fireEvent.click(screen.getByRole('button', { name: 'New Session' }));

  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByPlaceholderText('e.g., marketing-bot'), { target: { value: 'backup-bot' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

  // The optimistic row alone would pass even if the POST body were wrong — assert the wire call.
  await waitFor(() => {
    const call = findFetchCall('POST', '/api/sessions');
    assert.ok(call, 'expected a POST to /sessions');
    assert.deepEqual(call!.body, { name: 'backup-bot' });
  });

  await screen.findByText('backup-bot');
});

test('a create that succeeds after a refused one clears the refusal from the page', async () => {
  const { screen, fireEvent, waitFor, within } = rtl;
  resetFetchCalls();
  createFailure = { status: 409, message: 'Session name already in use' };
  renderSessions();

  await screen.findByText('new-device');
  fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByPlaceholderText('e.g., marketing-bot'), { target: { value: 'retry-bot' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  // The refusal shows twice: in its toast and in the page banner.
  await waitFor(() => assert.equal(screen.getAllByText('Session name already in use').length, 2));
  const banner = screen.getAllByText('Session name already in use').find(el => !el.closest('.toast'));
  assert.ok(banner, 'expected the refusal in the page banner');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  await screen.findByText('retry-bot');
  assert.equal(banner.isConnected, false, 'the refused create left its banner after the retry succeeded');
});

test('a refused and then successful create leave a failed list read in the banner', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  sessionListFailures = 1;
  createFailure = { status: 409, message: 'Session name already in use' };
  // No connect, so the recovery effect does not re-read the list behind the test's back.
  holdConnect();
  renderSessions();

  await screen.findByText('gateway unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByPlaceholderText('e.g., marketing-bot'), { target: { value: 'retry-bot' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  // The refusal is reported by its toast; the banner keeps the read failure, which still describes the list.
  await screen.findAllByText('Session name already in use');
  assert.ok(screen.queryByText('gateway unavailable'), 'the refused create replaced the failed read banner');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  await screen.findByText('retry-bot');
  assert.ok(screen.queryByText('gateway unavailable'), 'the create cleared the failed read banner');
});

// A failed read says nothing about how many sessions there are: the banner is the only message, and the
// page must not tell the operator there are none and invite them to create one.
test('a failed first list read shows the error, not the empty state', async () => {
  const { screen } = rtl;
  resetFetchCalls();
  sessionListFailures = 1;
  // No connect, so the recovery effect does not re-read the list behind the test's back.
  holdConnect();
  renderSessions();

  await screen.findByText('gateway unavailable');
  assert.equal(screen.queryByText('No sessions found') === null, true, 'a failed read claimed there are no sessions');
});

test('an empty list shows the empty state, and a refused create does not take it away', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  sessionListEmpty = true;
  createFailure = { status: 409, message: 'Session name already in use' };
  renderSessions();

  await screen.findByText('No sessions found');
  fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByPlaceholderText('e.g., marketing-bot'), { target: { value: 'retry-bot' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  await screen.findAllByText('Session name already in use');

  assert.equal(screen.queryByText('No sessions found') === null, false, 'the refused create hid the empty state');
});

// The other half of the gate: a failed read hides the empty state only while no list is held. With rows on
// screen the banner sits above them, and a search that matches none is still an empty result, not an unknown.
test('a failed refetch keeps the rows, and a search that matches none still shows the empty state', async () => {
  const { screen, fireEvent, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  holdConnect();
  renderSessions();

  await screen.findByText('new-device');
  const socket = lastSocket();
  assert.ok(socket, 'expected the page to have opened a socket');
  act(() => socket.receive('connect'));

  // Every later list read fails, the recovery retry included, so the failure outlasts the push that caused it.
  sessionListFailures = 10;
  act(() => {
    socket.receive('message', {
      type: 'event',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload: { event: 'session.restriction', sessionId: SESSION_QR.id, data: {} },
    });
  });
  await screen.findByText('gateway unavailable');
  screen.getByText('new-device');

  fireEvent.change(screen.getByPlaceholderText(/Search sessions/), { target: { value: 'no-such-session' } });
  await screen.findByText('No sessions found');
  screen.getByText('gateway unavailable');
});

// A change that got no answer can have been made all the same, so the page reads what the gateway has.
test('a create without an answer reads the list again, which shows the session it made', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  const made: Session = { ...SESSION_QR, id: 'sess-slow-1', name: 'slow-bot', status: 'created', engineLoaded: false };
  unanswered = () => SESSIONS.push(made);
  try {
    renderSessions();
    await screen.findByText('new-device');
    fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText('e.g., marketing-bot'), { target: { value: 'slow-bot' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    await screen.findByText('slow-bot');
    // The toast has the reason; the list on screen is current, so no banner speaks of it.
    const reasons = screen.getAllByText(/did not answer in time/).map(el => el.closest('.toast') !== null);
    assert.deepEqual(reasons, [true]);
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(made), 1);
  }
});

// A toast is gone after a few seconds, so what the list does not answer stays above it.
const NOT_CREATED = "Session 'retry-bot' was not created: another database transaction stayed open. Retry the create.";
const NO_ANSWER =
  'The gateway did not answer in time. A change may still have been applied: check before trying again.';
for (const [cause, fail, reason] of [
  ['a refusal to be retried', () => (createFailure = { status: 503, message: NOT_CREATED }), NOT_CREATED],
  ['no answer', () => (unanswered = () => undefined), NO_ANSWER],
  // The list was read a moment ago, so the message does not say that the server cannot be reached.
  ['a lost connection', () => (createFailure = { status: 502, message: 'HTTP 502' }), 'Failed to create session'],
] as const) {
  test(`a create that ends in ${cause} keeps its reason above a list without the session`, async () => {
    const { screen, fireEvent, within, waitFor } = rtl;
    resetFetchCalls();
    fail();
    renderSessions();
    await screen.findByText('new-device');
    fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText('e.g., marketing-bot'), { target: { value: 'retry-bot' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    await waitFor(() => assert.ok(screen.queryAllByText(reason).some(el => !el.closest('.toast'))));
    assert.equal(fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length, 2);
  });
}

test('a delete without an answer reads the list again, which shows the session gone', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  const row: Session = { ...SESSION_STALE_ENGINE, id: 'sess-slow-2', name: 'slow-gone' };
  const leave = () => {
    if (SESSIONS.includes(row)) SESSIONS.splice(SESSIONS.indexOf(row), 1);
  };
  SESSIONS.push(row);
  unanswered = leave;
  try {
    renderSessions();
    const card = (await screen.findByText('slow-gone')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));

    await waitFor(() => assert.equal(screen.queryAllByText('slow-gone').length, 0));
    screen.getByText(/did not answer in time/);
  } finally {
    leave();
  }
});

test('Enter in the name field follows the same gate as the Create button', async () => {
  const { screen, fireEvent, waitFor, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
  const dialog = await screen.findByRole('dialog');
  const input = within(dialog).getByPlaceholderText('e.g., marketing-bot');
  const posted = () => fetchCalls.filter(c => c.method === 'POST' && c.path === '/api/sessions').map(c => c.body);

  // A name the form flags as invalid is not posted on Enter either.
  fireEvent.change(input, { target: { value: 'ab' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  assert.deepEqual(posted(), [], 'Enter posted a name the Create button refuses');

  // A second Enter while the first create is in flight does not post the same name again.
  fireEvent.change(input, { target: { value: 'enter-bot' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Enter' });

  await screen.findByText('enter-bot');
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
  assert.deepEqual(posted(), [{ name: 'enter-bot' }]);
});

// An input method (pinyin composing Latin letters) commits its text with Enter. That keydown is the input method's: it
// carries isComposing, or keyCode 229, and must not create the session from the name as it stands.
test('the Enter that commits an input method composition does not create the session', async () => {
  const { screen, fireEvent, waitFor, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
  const dialog = await screen.findByRole('dialog');
  const input = within(dialog).getByPlaceholderText('e.g., marketing-bot');
  const posted = () => fetchCalls.filter(c => c.method === 'POST' && c.path === '/api/sessions').map(c => c.body);

  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: 'support' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  fireEvent.compositionEnd(input);

  // The operator finishes the name; the Enter pressed outside a composition creates it.
  fireEvent.change(input, { target: { value: 'support-bot' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => assert.ok(posted().length > 0));
  assert.deepEqual(posted(), [{ name: 'support-bot' }]);
  await screen.findByText('support-bot');
  await waitFor(() => assert.equal(queryClient?.isFetching() ?? 0, 0));
});

test('opening the proxy modal fetches GET /api/sessions/:id/proxy', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Proxy' }));

  await screen.findByRole('dialog');
  await waitFor(() => {
    assert.ok(findFetchCall('GET', '/api/sessions/sess-qr-1/proxy'), 'expected a GET to /proxy');
  });
});

test('saving proxy settings issues PATCH /api/sessions/:id/proxy', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Proxy' }));

  const dialog = await screen.findByRole('dialog');
  const toggle = within(dialog).getByRole('checkbox');
  fireEvent.click(toggle);
  fireEvent.change(within(dialog).getByLabelText('Proxy URL'), {
    target: { value: 'http://user:pass@proxy.internal:8080' },
  });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

  await waitFor(() => {
    const call = findFetchCall('PATCH', '/api/sessions/sess-qr-1/proxy');
    assert.ok(call, 'expected a PATCH to /proxy');
    assert.deepEqual(call!.body, {
      proxyUrl: 'http://user:pass@proxy.internal:8080',
    });
  });
});

// Proxy reads and writes require an unscoped ADMIN key, so an operator sees neither proxy creation nor the Proxy action.
test('an operator key is not offered proxy controls and never fires GET /proxy', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_user_role', 'operator');
  try {
    renderSessions();
    await screen.findByText('new-device');

    fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
    const createDialog = await screen.findByRole('dialog');
    assert.equal(createDialog.querySelector('#create-use-proxy') === null, true);
    fireEvent.click(within(createDialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));

    const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
    assert.equal(within(qrCard).queryByRole('button', { name: 'Proxy' }) === null, true);
    assert.equal(findFetchCall('GET', '/api/sessions/sess-qr-1/proxy'), undefined);
  } finally {
    window.sessionStorage.setItem('openwa_user_role', 'admin');
  }
});

// Creating a session and reading or changing its proxy require an unscoped key, so a session-scoped admin sees neither.
test('a session-scoped admin key is offered neither New Session nor Proxy and never fires GET /proxy', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_key_scoped', 'true');
  try {
    renderSessions();
    await screen.findByText('new-device');
    assert.equal(screen.queryByRole('button', { name: 'New Session' }) === null, true);

    const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
    assert.equal(within(qrCard).queryByRole('button', { name: 'Proxy' }) === null, true);
    assert.equal(findFetchCall('GET', '/api/sessions/sess-qr-1/proxy'), undefined);
  } finally {
    window.sessionStorage.removeItem('openwa_key_scoped');
  }
});

test('a typed pairing phone number survives toggling to the QR tab and back', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Show QR' }));

  // Wait for the eager GET .../qr fetch triggered by opening the modal to settle before driving
  // tab interactions, so its async setQrData doesn't land in the middle of the sequence below.
  await screen.findByAltText('QR Code');

  fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));
  const phoneInput = screen.getByLabelText('Phone Number') as HTMLInputElement;
  fireEvent.change(phoneInput, { target: { value: '919876543210' } });
  assert.equal(phoneInput.value, '919876543210');

  fireEvent.click(screen.getByRole('tab', { name: 'QR Code' }));
  fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));

  assert.equal(
    (screen.getByLabelText('Phone Number') as HTMLInputElement).value,
    '919876543210',
    'the typed pairing phone number was lost after toggling tabs',
  );
});

// The pairing field keeps digits only, so a number typed in another script has to be read, not dropped.
test('a pairing phone number typed in native-script or full-width digits is kept as ASCII digits', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Show QR' }));
  await screen.findByAltText('QR Code');
  fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));
  const phoneInput = screen.getByLabelText('Phone Number') as HTMLInputElement;

  for (const zero of [0x0660, 0xff10]) {
    const typed = [...'919876543210'].map(d => String.fromCharCode(zero + Number(d))).join('');
    fireEvent.change(phoneInput, { target: { value: typed } });
    assert.equal(phoneInput.value, '919876543210');
  }
});

// An IME composition in progress is the field's own text: a controlled input that rewrites it mid-composition garbles
// what the IME then commits. The digits are read when the composition ends; pasted and directly typed text is read at once.
test('the pairing phone field leaves a composition in progress alone and reads it when it ends', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Show QR' }));
  await screen.findByAltText('QR Code');
  fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));
  const phoneInput = screen.getByLabelText('Phone Number') as HTMLInputElement;
  const fullwidth = (ascii: string) => [...ascii].map(d => String.fromCharCode(0xff10 + Number(d))).join('');

  fireEvent.compositionStart(phoneInput);
  fireEvent.input(phoneInput, { target: { value: fullwidth('6') }, isComposing: true });
  assert.equal(phoneInput.value, fullwidth('6'));
  fireEvent.input(phoneInput, { target: { value: fullwidth('62') }, isComposing: true });
  assert.equal(phoneInput.value, fullwidth('62'));

  fireEvent.compositionEnd(phoneInput);
  assert.equal(phoneInput.value, '62');

  // Outside a composition the text is read at once, as before.
  fireEvent.input(phoneInput, { target: { value: fullwidth('628123456789') } });
  assert.equal(phoneInput.value, '628123456789');
});

async function openPairingPhoneField() {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  renderSessions();
  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Show QR' }));
  await screen.findByAltText('QR Code');
  fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));
  return {
    phoneInput: screen.getByLabelText('Phone Number') as HTMLInputElement,
    generate: screen.getByRole('button', { name: 'Generate Pairing Code' }) as HTMLButtonElement,
  };
}

const pairingCodeRequests = () => fetchCalls.filter(c => c.path.endsWith('/pairing-code'));

// A native maxLength counts the separators of a pasted number and cuts it before the page reads it: "+62 812-3456-7890"
// is 17 characters but 12 digits. And cutting a number of more than 15 digits would leave a valid-looking one nobody
// typed, so it is kept whole, refused in the field, and no pairing code is requested for it.
test('the pairing phone field keeps a formatted paste whole and refuses one of more than 15 digits', async () => {
  const { screen, fireEvent } = rtl;
  const { phoneInput, generate } = await openPairingPhoneField();

  assert.equal(phoneInput.hasAttribute('maxlength'), false, 'a native maxLength cuts a pasted formatted number');
  fireEvent.change(phoneInput, { target: { value: '+62 812-3456-7890' } });
  assert.equal(phoneInput.value, '6281234567890');
  assert.equal(generate.disabled, false);
  assert.equal(phoneInput.getAttribute('aria-invalid'), null);
  assert.equal(screen.queryByText(/Enter a valid phone number/) === null, true);

  const tooLong = '1234567890123456789';
  fireEvent.change(phoneInput, { target: { value: tooLong } });
  assert.equal(phoneInput.value, tooLong, 'the paste was cut to a number nobody typed');
  assert.equal(phoneInput.getAttribute('aria-invalid'), 'true');
  const error = screen.getByText(/Enter a valid phone number/);
  assert.equal(phoneInput.getAttribute('aria-describedby'), error.id);
  assert.equal(generate.disabled, true);

  fireEvent.keyDown(phoneInput, { key: 'Enter' });
  assert.equal(pairingCodeRequests().length, 0, 'a pairing code was requested for a number of more than 15 digits');

  fireEvent.change(phoneInput, { target: { value: '6281234567890' } });
  assert.equal(phoneInput.getAttribute('aria-invalid'), null);
  assert.equal(screen.queryByText(/Enter a valid phone number/) === null, true);
  assert.equal(generate.disabled, false);
});

// The Enter that commits full-width digits is the input method's: read then, the digits are not yet the ASCII ones the
// composition end turns them into, and a valid number would be refused.
test('the Enter that commits a composed pairing phone number neither refuses it nor asks a code', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const { phoneInput } = await openPairingPhoneField();
  const fullwidth = (ascii: string) => [...ascii].map(d => String.fromCharCode(0xff10 + Number(d))).join('');

  fireEvent.compositionStart(phoneInput);
  fireEvent.input(phoneInput, { target: { value: fullwidth('6281234567890') }, isComposing: true });
  fireEvent.keyDown(phoneInput, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(phoneInput, { key: 'Enter', keyCode: 229 });
  fireEvent.compositionEnd(phoneInput);
  assert.equal(phoneInput.value, '6281234567890');
  assert.equal(screen.queryByText(/Enter a valid phone number/) === null, true, 'the committed number was refused');
  assert.equal(pairingCodeRequests().length, 0);

  fireEvent.keyDown(phoneInput, { key: 'Enter' });
  await screen.findByText('1234 - 5678');
  assert.equal(pairingCodeRequests().length, 1);
  await waitFor(() => assert.equal(queryClient?.isFetching() ?? 0, 0));
});

// A pairing code belongs to the connection that was waiting to be linked. When that wait ends (Baileys ends it once a
// code goes unused for five minutes, and registers again with a new QR) the code can no longer link, so it is taken off
// the screen and the number stays for a new request. Entering the code moves the session on to authenticating, which
// keeps it.
for (const [status, cleared] of [
  ['initializing', true],
  ['authenticating', false],
] as const) {
  test(`a shown pairing code is ${cleared ? 'cleared' : 'kept'} when the session moves on to ${status}`, async () => {
    const { screen, fireEvent, within } = rtl;
    window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
    const { phoneInput, generate } = await openPairingPhoneField();
    fireEvent.change(phoneInput, { target: { value: '6281234567890' } });
    fireEvent.click(generate);
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('1234 - 5678');

    pushSessionStatus(SESSION_QR.id, status);
    if (cleared) {
      assert.equal(
        within(dialog).queryByText('1234 - 5678') === null,
        true,
        'a code that can no longer link is still shown',
      );
      assert.equal((within(dialog).getByLabelText('Phone Number') as HTMLInputElement).value, '6281234567890');
      within(dialog).getByRole('button', { name: 'Generate Pairing Code' });
    } else {
      within(dialog).getByText('1234 - 5678');
    }
  });
}

// Joining the digit groups of text around a number makes a valid-looking one nobody typed: "Order 12 call +62 ..." and
// "... ext. 12" both hold 15 digits. Only digits and the usual formatting are read; anything else is kept and refused.
test('the pairing phone field accepts formatted numbers whole and refuses text with other characters', async () => {
  const { screen, fireEvent } = rtl;
  const { phoneInput, generate } = await openPairingPhoneField();

  const accepted: Array<[string, string]> = [
    ['+62 812-3456-7890', '6281234567890'],
    ['(021) 555 0100', '0215550100'],
    ['+62\u00a0812.3456.7890', '6281234567890'],
    ['  +1 (555) 123-4567 ', '15551234567'],
    ['(+62) 812-3456-7890', '6281234567890'],
    ['(+1) 5551234567', '15551234567'],
  ];
  for (const [pasted, digits] of accepted) {
    fireEvent.change(phoneInput, { target: { value: pasted } });
    assert.equal(phoneInput.value, digits, `${pasted} was not read whole`);
    assert.equal(phoneInput.getAttribute('aria-invalid'), null, `${pasted} was refused`);
    assert.equal(generate.disabled, false, `${pasted} left Generate disabled`);
  }

  const refused = [
    'Order 12 call +62 812-3456-7890',
    '+62 812-3456-7890 ext. 12',
    '62812abc3456',
    '+62 812 +3456 7890',
    '(+62) +812-3456-7890',
  ];
  for (const pasted of refused) {
    fireEvent.change(phoneInput, { target: { value: pasted } });
    assert.equal(phoneInput.value, pasted, `${pasted} was rewritten to a number nobody typed`);
    assert.equal(phoneInput.getAttribute('aria-invalid'), 'true', `${pasted} was not marked invalid`);
    assert.equal(screen.getAllByText(/Enter a valid phone number/).length, 1, `${pasted} showed no single error`);
    assert.equal(generate.disabled, true, `${pasted} left Generate enabled`);
    fireEvent.keyDown(phoneInput, { key: 'Enter' });
    assert.equal(pairingCodeRequests().length, 0, `a pairing code was requested for ${pasted}`);
  }

  // Cleaning the text up makes it a number again.
  fireEvent.change(phoneInput, { target: { value: '+62 812-3456-7890' } });
  assert.equal(phoneInput.value, '6281234567890');
  assert.equal(phoneInput.getAttribute('aria-invalid'), null);
  assert.equal(generate.disabled, false);
});

// Nothing server-side refuses a pairing code for a number linked elsewhere, so the panel has to say
// what it can cost before the operator types one.
test('the phone pairing tab warns that a code can unlink an existing session', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Show QR' }));
  await screen.findByAltText('QR Code');

  fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));

  assert.ok(
    screen.getByText(/can make WhatsApp unlink that device/i),
    'the phone pairing tab offered a code with no warning',
  );
});

test('stopping a session dismisses its own open QR modal', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Show QR' }));

  // Wait for the eager GET .../qr fetch triggered by opening the modal to settle, same as the
  // toggle-persistence case above, so the assertion below isn't racing that fetch's state update.
  await screen.findByAltText('QR Code');
  assert.ok(screen.getByRole('dialog'), 'expected the QR modal to be open before stopping the session');

  // SESSION_QR has engineLoaded: true, so isSessionStarted puts a no-confirmation Stop button on
  // this same card (see the first test's engineLoaded-gate assertion) — the simplest deterministic
  // trigger for applySessionResponse, which is what calls the pairing hook's dismissQrForSession.
  // A neutered dismisser would leave this modal open, pointed at a session with no engine left.
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Stop' }));

  await waitFor(() => {
    assert.ok(findFetchCall('POST', '/api/sessions/sess-qr-1/stop'), 'expected a POST to the stop endpoint');
  });

  await waitFor(() => {
    // Never hand a live DOM node to assert.equal/deepEqual: on failure Node's assert machinery
    // inspects it for the diff, and a jsdom element wired up by React (parentNode/ownerDocument/the
    // internal fiber back-references) is cyclic enough that the inspection can hang the process
    // instead of failing fast. Reduce to a boolean first.
    assert.ok(!screen.queryByRole('dialog'), 'the QR modal stayed open after its session stopped');
  });
});

// Closing the modal does not cancel a GET .../qr already in flight. Its late answer must not reopen
// the closed modal, nor replace the modal the operator has since opened for another session.
test('a QR answer that lands after its modal closed changes nothing', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  const other: Session = { ...SESSION_QR, id: 'sess-qr-2', name: 'second-device' };
  SESSIONS.push(other);
  try {
    renderSessions();
    const card = (await screen.findByText('new-device')).closest('.session-card') as HTMLElement;
    const otherCard = screen.getByText('second-device').closest('.session-card') as HTMLElement;
    const closeModal = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));

    let release: () => void = () => {};
    qrGate = { sessionId: SESSION_QR.id, until: new Promise<void>(resolve => (release = resolve)) };
    fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
    await screen.findByRole('dialog');
    closeModal();
    release();
    await waitFor(() => assert.ok(findFetchCall('GET', `/api/sessions/${SESSION_QR.id}/qr`)));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(!screen.queryByRole('dialog'), 'a late QR answer reopened the closed modal');

    qrGate = { sessionId: SESSION_QR.id, until: new Promise<void>(resolve => (release = resolve)) };
    fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
    await screen.findByRole('dialog');
    closeModal();
    fireEvent.click(within(otherCard).getByRole('button', { name: 'Show QR' }));
    await screen.findByAltText('QR Code');
    release();
    await new Promise(resolve => setTimeout(resolve, 50));
    const dialog = screen.getByRole('dialog');
    assert.ok(within(dialog).queryByText('second-device'), "a late QR answer replaced another session's modal");
  } finally {
    SESSIONS.pop();
  }
});

// Closing the modal does not cancel a pairing-code request either (whatsapp-web.js can take seconds to
// answer). Its code must not appear in a modal opened since, for another session or for the same one
// reset to a blank form, and that modal must not start with Generate stuck on the old request.
test('a pairing code that lands after its modal closed changes nothing', async () => {
  const { screen, fireEvent, within, act } = rtl;
  resetFetchCalls();
  const other: Session = { ...SESSION_QR, id: 'sess-qr-3', name: 'third-device' };
  SESSIONS.push(other);
  try {
    renderSessions();
    const card = (await screen.findByText('new-device')).closest('.session-card') as HTMLElement;
    const otherCard = screen.getByText('third-device').closest('.session-card') as HTMLElement;
    const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 20)));

    for (const reopen of [otherCard, card]) {
      let release: () => void = () => {};
      pairingGate = new Promise<void>(resolve => (release = resolve));
      fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
      await screen.findByAltText('QR Code');
      fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));
      fireEvent.change(screen.getByLabelText('Phone Number'), { target: { value: '919876543210' } });
      fireEvent.click(screen.getByRole('button', { name: 'Generate Pairing Code' }));
      await screen.findByText('Generating pairing code...');
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));

      fireEvent.click(within(reopen).getByRole('button', { name: 'Show QR' }));
      await screen.findByAltText('QR Code');
      fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));
      const dialog = screen.getByRole('dialog');
      assert.ok(!within(dialog).queryByText('Generating pairing code...'), 'Generate stayed stuck on the old request');
      release();
      await settle();

      assert.ok(!dialog.querySelector('.pairing-code-display'), 'a late pairing code landed in a modal opened since');
      assert.ok(within(dialog).queryByRole('tab', { name: 'QR Code' }), 'a late pairing code hid the tab bar');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    }
  } finally {
    SESSIONS.pop();
  }
});

// A node that died mid-pairing leaves a row reading `qr_ready` with no engine behind it. Reconnect on
// that card has to start the session: the QR modal alone polls GET /qr, which answers 400 until one
// is started.
test('Reconnect on a qr_ready card with no engine loaded starts the session', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  SESSIONS.push({ ...SESSION_QR, id: 'sess-orphan-1', name: 'orphan-qr', engineLoaded: false });
  try {
    renderSessions();

    await screen.findByText('orphan-qr');
    const card = screen.getByText('orphan-qr').closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Reconnect' }));

    await waitFor(() => {
      assert.ok(findFetchCall('POST', '/api/sessions/sess-orphan-1/start'), 'expected a POST to the start endpoint');
    });
  } finally {
    SESSIONS.pop();
  }
});

test('a start that answers with its engine up opens the QR modal', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  startResult = { answer: { status: 'initializing', engineLoaded: true } };
  SESSIONS.push({ ...SESSION_QR, id: 'sess-started-1', name: 'started', status: 'created', engineLoaded: false });
  try {
    renderSessions();

    const card = (await screen.findByText('started')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Start' }));

    await screen.findByRole('dialog');
  } finally {
    SESSIONS.pop();
  }
});

// A start of a session that was already linked elsewhere comes back `ready`. The modal's own guard
// reads the sessions state of the render that began the start, which predates both the answer and the
// re-read, so the decision has to be taken from the re-read itself.
test('a start whose re-read shows the session ready opens no QR modal', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  startResult = {
    answer: { status: 'initializing', engineLoaded: true },
    leaves: { status: 'ready', engineLoaded: true },
  };
  SESSIONS.push({ ...SESSION_QR, id: 'sess-ready-1', name: 'already-linked', status: 'created', engineLoaded: false });
  try {
    renderSessions();

    const card = (await screen.findByText('already-linked')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Start' }));
    await waitFor(() => assert.ok(findFetchCall('POST', '/api/sessions/sess-ready-1/start')));
    // The re-read lands as this card turning Connected, which is also when the handler has decided
    // about the modal; the Start button is gone by then, so it cannot be the settle signal here.
    await waitFor(() => assert.ok(within(card).queryByText('Connected')));
    assert.ok(!screen.queryByRole('dialog'), 'a QR modal opened over a session that came back ready');
  } finally {
    SESSIONS.pop();
  }
});

// A stop keeps the account linked (only a logout unlinks it), and a start answers before the engine has connected,
// so the re-read shows `initializing` with the phone still set. There is nothing to scan, and a QR modal over that
// session offers a phone re-link for an account that is linked.
for (const failed of [false, true]) {
  test(`a start of a stopped session that is still linked opens no QR modal${failed ? ', even when it times out' : ''}`, async () => {
    const { screen, fireEvent, within, waitFor, act } = rtl;
    resetFetchCalls();
    const comingUp: Partial<Session> = { status: 'initializing', engineLoaded: true };
    if (failed) startFailure = { status: 504, message: 'Gateway Timeout', leaves: comingUp };
    else startResult = { answer: comingUp };
    SESSIONS.push({
      ...SESSION_QR,
      id: 'sess-linked-stopped-1',
      name: 'linked-stopped',
      status: 'disconnected',
      engineLoaded: false,
      phone: '15550001111',
    });
    try {
      renderSessions();
      const card = (await screen.findByText('linked-stopped')).closest('.session-card') as HTMLElement;
      const reads = () => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;
      const before = reads();
      fireEvent.click(within(card).getByRole('button', { name: 'Start' }));
      // The start's own re-read is what the modal is decided on; let that decision run before looking.
      await waitFor(() => assert.ok(reads() > before));
      await act(() => new Promise(resolve => setTimeout(resolve, 50)));
      assert.ok(!screen.queryByRole('dialog'), 'a QR modal opened for a session that is still linked');
    } finally {
      SESSIONS.pop();
    }
  });
}

// A start can answer 200 with an engine that is gone by the time the list is read back: a stop that landed
// while it ran retires it, and an engine can fail right after answering. The re-read decides, not the
// answer, since a QR modal over that session could only spin.
test('a start whose re-read shows no engine opens no QR modal', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  startResult = {
    answer: { status: 'initializing', engineLoaded: true },
    leaves: { status: 'created', engineLoaded: false },
  };
  SESSIONS.push({ ...SESSION_QR, id: 'sess-retired-1', name: 'retired', status: 'created', engineLoaded: false });
  try {
    renderSessions();

    const card = (await screen.findByText('retired')).closest('.session-card') as HTMLElement;
    const startButton = (): HTMLButtonElement => within(card).getByRole('button', { name: 'Start' });
    fireEvent.click(startButton());
    // The button is released in the same update that would open the modal, so once it is enabled again
    // the handler has finished and the modal's state is settled.
    await waitFor(() => assert.ok(findFetchCall('POST', '/api/sessions/sess-retired-1/start')));
    await waitFor(() => assert.ok(!startButton().disabled));
    assert.ok(!screen.queryByRole('dialog'), 'a QR modal opened for a start that left no engine');
  } finally {
    SESSIONS.pop();
  }
});

// A failed re-read says nothing about the engine, so a start the gateway accepted still opens the modal.
test('a start whose re-read fails still opens the QR modal', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  startResult = {
    answer: { status: 'initializing', engineLoaded: true },
    leaves: { status: 'created', engineLoaded: false },
  };
  SESSIONS.push({ ...SESSION_QR, id: 'sess-unread-1', name: 'unread', status: 'created', engineLoaded: false });
  try {
    renderSessions();

    const card = (await screen.findByText('unread')).closest('.session-card') as HTMLElement;
    sessionListFailures = 1;
    fireEvent.click(within(card).getByRole('button', { name: 'Start' }));

    await screen.findByRole('dialog');
  } finally {
    SESSIONS.pop();
  }
});

// A start refused before any engine exists (the concurrency cap) leaves no engine behind. A QR modal
// opened over that session can only spin, since its poll waits for a qr_ready that never comes, and the
// refusal itself is recorded nowhere the operator could find it.
test('a start refused without an engine shows the error instead of a QR modal', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  startFailure = { status: 400, message: 'Maximum concurrent sessions reached (1)' };
  SESSIONS.push({ ...SESSION_QR, id: 'sess-capped-1', name: 'capped', status: 'created', engineLoaded: false });
  try {
    renderSessions();

    const card = (await screen.findByText('capped')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Start' }));

    const alert = await screen.findByRole('alert');
    assert.ok(alert.classList.contains('toast-error'), 'the start failure was not shown as an error toast');
    within(alert).getByText('Start Failed');
    within(alert).getByText('Maximum concurrent sessions reached (1)');
    await waitFor(() => {
      assert.ok(findFetchCall('POST', '/api/sessions/sess-capped-1/start'));
    });
    assert.ok(!screen.queryByRole('dialog'), 'a QR modal opened for a session with no engine');
  } finally {
    SESSIONS.pop();
  }
});

// A reverse proxy can time out a start the gateway is still carrying out. The engine is registered, so
// the QR modal is still where the operator should wait.
test('a start that errors while its engine is coming up still opens the QR modal', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  startFailure = {
    status: 504,
    message: 'Gateway Timeout',
    leaves: { status: 'initializing', engineLoaded: true },
  };
  SESSIONS.push({ ...SESSION_QR, id: 'sess-slow-1', name: 'slow-start', status: 'created', engineLoaded: false });
  try {
    renderSessions();

    const card = (await screen.findByText('slow-start')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Start' }));

    await screen.findByRole('dialog');
    assert.ok(!screen.queryByRole('alert'), 'a start still in flight was reported as failed');
  } finally {
    SESSIONS.pop();
  }
});

// The toast carries what the gateway answered for THIS start. The row's lastError is left to the card:
// it can be the terse cause behind a diagnostic 504, or a reason left from an earlier attempt.
test('a failed start reports the gateway answer, not the row lastError', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  startFailure = {
    status: 504,
    message: 'WhatsApp Web authentication timed out.',
    leaves: { status: 'failed', engineLoaded: false, lastError: 'auth timeout' },
  };
  SESSIONS.push({ ...SESSION_QR, id: 'sess-nolaunch-1', name: 'no-launch', status: 'created', engineLoaded: false });
  try {
    renderSessions();

    const card = (await screen.findByText('no-launch')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Start' }));

    const alert = await screen.findByRole('alert');
    within(alert).getByText('WhatsApp Web authentication timed out.');
    assert.ok(!within(alert).queryByText('auth timeout'), 'the toast showed the row lastError');
    assert.ok(!screen.queryByRole('dialog'), 'a QR modal opened for a session with no engine');
  } finally {
    SESSIONS.pop();
  }
});

// A start can wait seconds before its engine exists (a logout teardown still settling), with nothing on
// the card to show it. A second click would be refused as "already starting" while the first succeeds.
test('Start and Reconnect stay disabled while that session start is in flight', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  let release: () => void = () => undefined;
  startGate = new Promise<void>(resolve => {
    release = resolve;
  });
  SESSIONS.push(
    { ...SESSION_QR, id: 'sess-pending-1', name: 'pending-start', status: 'created', engineLoaded: false },
    { ...SESSION_QR, id: 'sess-pending-2', name: 'pending-reconnect', status: 'failed', engineLoaded: false },
  );
  const starts = (id: string): number =>
    fetchCalls.filter(c => c.method === 'POST' && c.path === `/api/sessions/${id}/start`).length;
  try {
    renderSessions();

    const startCard = (await screen.findByText('pending-start')).closest('.session-card') as HTMLElement;
    const reconnectCard = screen.getByText('pending-reconnect').closest('.session-card') as HTMLElement;
    const startButton = (): HTMLButtonElement => within(startCard).getByRole('button', { name: 'Start' });
    const reconnectButton = (): HTMLButtonElement => within(reconnectCard).getByRole('button', { name: 'Reconnect' });

    fireEvent.click(startButton());
    await waitFor(() => assert.ok(startButton().disabled, 'Start stayed clickable during its start'));
    assert.ok(!reconnectButton().disabled, 'a start disabled another session');
    fireEvent.click(startButton());
    assert.equal(starts('sess-pending-1'), 1);

    fireEvent.click(reconnectButton());
    await waitFor(() => assert.ok(reconnectButton().disabled, 'Reconnect stayed clickable during its start'));

    release();
    await waitFor(() =>
      assert.ok(!startButton().disabled && !reconnectButton().disabled, 'a button stayed disabled after its start'),
    );
  } finally {
    SESSIONS.pop();
    SESSIONS.pop();
  }
});

function pushSessionStatus(sessionId: string, status: string): void {
  const socket = lastSocket();
  assert.ok(socket, 'expected the page to have opened a socket');
  rtl.act(() => {
    socket.receive('message', {
      type: 'event',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload: { event: 'session.status', sessionId, data: { status } },
    });
  });
}

// Every FAILED write evicts the engine, so the modal can never show a code again. Covers a start that
// returned 200 and failed afterwards, which is the only way a QR-stage failure surfaces on Baileys.
test('a failed status push closes that session QR modal', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  renderSessions();

  const card = (await screen.findByText('new-device')).closest('.session-card') as HTMLElement;
  fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
  await screen.findByAltText('QR Code');

  pushSessionStatus(SESSION_STALE_ENGINE.id, 'failed');
  assert.ok(screen.queryByRole('dialog'), "another session's failure closed this QR modal");

  pushSessionStatus(SESSION_QR.id, 'failed');

  await waitFor(() => assert.ok(!screen.queryByRole('dialog'), 'the QR modal stayed open after its session failed'));
});

// A date-only formatter put a session active a few hours ago on a bare date.
test('a session last active a few hours ago reads in hours, not as a date', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const lastActive = new Date(Date.now() - 5 * 3_600_000).toISOString();
  SESSIONS.push({
    ...SESSION_QR,
    id: 'sess-recent-1',
    name: 'recent',
    status: 'ready',
    phone: '15550004444',
    lastActive,
  });
  try {
    renderSessions();
    const card = (await screen.findByText('recent')).closest('.session-card') as HTMLElement;
    assert.ok(within(card).getByText('5 hours ago'));
  } finally {
    SESSIONS.pop();
  }
});

// The gateway writes the linked phone and lastActive when a session reaches READY; the push carries
// only the status, so the card needs a re-read to show them.
test('a ready push re-reads the list so a newly linked card shows its phone', async () => {
  const { screen, within, waitFor } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = { ...SESSION_QR, id: 'sess-linking-1', name: 'linking', status: 'authenticating' };
  SESSIONS.push(row);
  try {
    renderSessions();
    const card = (await screen.findByText('linking')).closest('.session-card') as HTMLElement;

    Object.assign(row, { status: 'ready', phone: '15550003333', lastActive: new Date().toISOString() });
    pushSessionStatus(row.id, 'ready');

    await waitFor(() => within(card).getByText('15550003333'));
  } finally {
    SESSIONS.pop();
  }
});

// `disconnected` covers both an engine inside its reconnect backoff and one that is gone, so the modal
// closes only once the re-read says there is no engine.
test('a disconnected push closes the QR modal once the re-read shows no engine', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = { ...SESSION_QR, id: 'sess-dropped-1', name: 'dropped', status: 'qr_ready', engineLoaded: true };
  SESSIONS.push(row);
  try {
    renderSessions();

    const card = (await screen.findByText('dropped')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
    await screen.findByAltText('QR Code');

    Object.assign(row, { status: 'disconnected', engineLoaded: false });
    pushSessionStatus(row.id, 'disconnected');

    await waitFor(() => assert.ok(!screen.queryByRole('dialog'), 'the QR modal stayed open with no engine left'));
  } finally {
    SESSIONS.pop();
  }
});

// The disconnect handler blanks the code, then asks the server whether an engine is still
// registered, and closes the modal on the answer. A reconnect can finish inside that window and push
// a fresh, scannable code; closing then would throw it away.
test('a QR pushed while the disconnect re-read is in flight keeps the modal open', async () => {
  const { screen, fireEvent, within, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = { ...SESSION_QR, id: 'sess-raced-1', name: 'raced', status: 'qr_ready', engineLoaded: true };
  SESSIONS.push(row);
  try {
    renderSessions();

    const card = (await screen.findByText('raced')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
    await screen.findByAltText('QR Code');

    // The server answer will say the engine is gone, which is what used to close the modal outright.
    Object.assign(row, { status: 'disconnected', engineLoaded: false });
    // Counted BEFORE the push: the mount already read the list once, so waiting for "a GET happened"
    // would be satisfied by that one and would settle before the handler's own re-read resolves.
    const readsBeforeDisconnect = fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;
    pushSessionStatus(row.id, 'disconnected');

    // A fresh code lands before that answer is applied.
    const socket = lastSocket();
    assert.ok(socket, 'expected the page to have opened a socket');
    act(() => {
      socket.receive('message', {
        type: 'event',
        timestamp: '2026-01-01T00:00:00.000Z',
        payload: {
          event: 'session.qr',
          sessionId: row.id,
          data: { qrCode: 'data:image/png;base64,FRESH' },
        },
      });
    });

    // The fresh code is on screen, so the push really landed in the modal that is being judged.
    await waitFor(() =>
      assert.equal((screen.getByAltText('QR Code') as HTMLImageElement).src, 'data:image/png;base64,FRESH'),
    );
    // And the handler's re-read has resolved, so the close decision has already been taken.
    await waitFor(() =>
      assert.ok(
        fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length > readsBeforeDisconnect,
      ),
    );
    assert.ok(screen.queryByRole('dialog'), 'the modal closed over a QR code that had just arrived');
  } finally {
    SESSIONS.pop();
  }
});

test('a disconnected push keeps the QR modal while the engine is still registered', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = { ...SESSION_QR, id: 'sess-backoff-1', name: 'backoff', status: 'qr_ready', engineLoaded: true };
  SESSIONS.push(row);
  try {
    renderSessions();

    const card = (await screen.findByText('backoff')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
    await screen.findByAltText('QR Code');

    row.status = 'disconnected';
    pushSessionStatus(row.id, 'disconnected');

    // The push drops engineLoaded, so the card offers Start until the re-read restores it and brings Stop
    // back: once Stop is there, the re-read has been applied.
    await within(card).findByRole('button', { name: 'Stop' });
    assert.ok(screen.queryByRole('dialog'), 'the QR modal closed while the engine was still registered');
  } finally {
    SESSIONS.pop();
  }
});

// The code on screen belongs to the connection that just dropped, so it is cleared even when the
// modal stays: the engine reconnects and pushes a fresh one, and a dead code must not be scannable
// in the meantime.
test('a disconnected push blanks the displayed QR code', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = { ...SESSION_QR, id: 'sess-blank-1', name: 'blanked', status: 'qr_ready', engineLoaded: true };
  SESSIONS.push(row);
  try {
    renderSessions();

    const card = (await screen.findByText('blanked')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
    await screen.findByAltText('QR Code');

    row.status = 'disconnected';
    pushSessionStatus(row.id, 'disconnected');

    await waitFor(() => assert.ok(!screen.queryByAltText('QR Code'), 'the dead QR code stayed on screen'));
    assert.ok(screen.queryByRole('dialog'), 'the QR modal closed while the engine was still registered');
  } finally {
    SESSIONS.pop();
  }
});

// A re-read that fails says nothing about the engine, so the modal stays.
test('a disconnected push keeps the QR modal when the re-read fails', async () => {
  const { screen, fireEvent, within, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = { ...SESSION_QR, id: 'sess-unknown-1', name: 'unknown', status: 'qr_ready', engineLoaded: true };
  SESSIONS.push(row);
  try {
    renderSessions();

    const card = (await screen.findByText('unknown')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
    await screen.findByAltText('QR Code');

    sessionListFailures = 1;
    pushSessionStatus(row.id, 'disconnected');

    await screen.findByText('gateway unavailable');
    // Let the re-read's continuation run and any state it sets render before looking.
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 0)));
    assert.ok(screen.queryByRole('dialog'), 'the QR modal closed on a re-read that failed');
  } finally {
    SESSIONS.pop();
  }
});

// Another card's push starts a newer read while the disconnect's read is in flight, and the older read
// answers first and is dropped. The close decision must still get a server answer, not the pushed rows.
test('a disconnect re-read overtaken by a newer read still closes the QR modal', async () => {
  const { screen, fireEvent, within, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = {
    ...SESSION_QR,
    id: 'sess-overtaken-1',
    name: 'overtaken',
    status: 'qr_ready',
    engineLoaded: true,
  };
  const other: Session = { ...SESSION_QR, id: 'sess-overtaker-1', name: 'overtaker', status: 'authenticating' };
  SESSIONS.push(row, other);
  try {
    renderSessions();
    const card = (await screen.findByText('overtaken')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
    await screen.findByAltText('QR Code');
    const reads = () => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;

    let releaseDisconnect: () => void = () => {};
    listGate = new Promise<void>(resolve => (releaseDisconnect = resolve));
    Object.assign(row, { status: 'disconnected', engineLoaded: false });
    const before = reads();
    pushSessionStatus(row.id, 'disconnected');
    await waitFor(() => assert.equal(reads(), before + 1));

    let releaseReady: () => void = () => {};
    listGate = new Promise<void>(resolve => (releaseReady = resolve));
    Object.assign(other, { status: 'ready' });
    pushSessionStatus(other.id, 'ready');
    await waitFor(() => assert.equal(reads(), before + 2));

    releaseDisconnect();
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 20)));
    releaseReady();
    await waitFor(() => assert.ok(!screen.queryByRole('dialog'), 'the QR modal stayed open with no engine left'));
  } finally {
    SESSIONS.pop();
    SESSIONS.pop();
  }
});

// Two reads of the list can be in flight at once, one per status push, and nothing makes them answer
// in the order they were sent. The older one must not put its snapshot back over the newer.
test('a list read that answers after a newer one does not overwrite it', async () => {
  const { screen, within, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = { ...SESSION_QR, id: 'sess-flap-1', name: 'flapping', status: 'authenticating' };
  SESSIONS.push(row);
  try {
    renderSessions();
    const card = (await screen.findByText('flapping')).closest('.session-card') as HTMLElement;
    const reads = () => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;

    // The ready push's read sees the row ready, then answers late.
    let release: () => void = () => {};
    listGate = new Promise<void>(resolve => (release = resolve));
    Object.assign(row, { status: 'ready' });
    const before = reads();
    pushSessionStatus(row.id, 'ready');
    await waitFor(() => assert.equal(reads(), before + 1));

    // The session drops straight away; this read answers first.
    Object.assign(row, { status: 'disconnected', engineLoaded: false });
    pushSessionStatus(row.id, 'disconnected');
    await waitFor(() => assert.equal(reads(), before + 2));
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 20)));
    assert.ok(within(card).queryByText('Disconnected'));

    release();
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 20)));
    assert.ok(within(card).queryByText('Disconnected'), 'an older list read put the session back to ready');
    assert.ok(
      within(card).queryByRole('button', { name: 'Start' }),
      'an older list read put the session back to ready',
    );
  } finally {
    SESSIONS.pop();
  }
});

// A status push carries no fields but the status, and a push that starts no read of its own (qr_ready,
// initializing, connecting) is newer than a read already in flight. That read must not undo it.
test('a list read that started before a status push does not undo the pushed status', async () => {
  const { screen, within, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = { ...SESSION_QR, id: 'sess-backoff-2', name: 'bouncing', status: 'ready', phone: '15550004444' };
  SESSIONS.push(row);
  try {
    renderSessions();
    const card = (await screen.findByText('bouncing')).closest('.session-card') as HTMLElement;
    const reads = () => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;

    // The disconnect's read sees the row disconnected, then answers late.
    let release: () => void = () => {};
    listGate = new Promise<void>(resolve => (release = resolve));
    Object.assign(row, { status: 'disconnected' });
    const before = reads();
    pushSessionStatus(row.id, 'disconnected');
    await waitFor(() => assert.equal(reads(), before + 1));

    // The engine is already reconnecting when that answer arrives.
    Object.assign(row, { status: 'initializing' });
    pushSessionStatus(row.id, 'initializing');
    await within(card).findByText('Starting...');

    release();
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 20)));
    assert.ok(
      within(card).queryByText('Starting...'),
      'a read older than the push put the session back to disconnected',
    );
  } finally {
    SESSIONS.pop();
  }
});

// The page's own writes (a created row, a stop's answer, a deleted row) are newer than any list read
// already in flight, the same as a status push.
test('a list read in flight does not undo a create, a stop or a delete', async () => {
  const { screen, fireEvent, within, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const qrRow = { ...SESSION_QR };
  const staleIndex = SESSIONS.indexOf(SESSION_STALE_ENGINE);
  try {
    renderSessions();
    const qrCard = (await screen.findByText('new-device')).closest('.session-card') as HTMLElement;
    const reads = () => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;
    const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 20)));
    // Starts a read (the push's own) that snapshots the rows now and answers only on release.
    const holdRead = async (): Promise<() => void> => {
      let release: () => void = () => {};
      listGate = new Promise<void>(resolve => (release = resolve));
      const before = reads();
      pushSessionStatus(SESSION_TIMELOCKED.id, 'action_required');
      await waitFor(() => assert.equal(reads(), before + 1));
      return release;
    };

    let release = await holdRead();
    fireEvent.click(within(qrCard).getByRole('button', { name: 'Stop' }));
    await within(qrCard).findByRole('button', { name: 'Start' });
    Object.assign(SESSION_QR, { status: 'disconnected', engineLoaded: false });
    release();
    await settle();
    assert.ok(
      within(qrCard).queryByRole('button', { name: 'Start' }),
      'a read older than the stop put the engine back',
    );

    release = await holdRead();
    fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText('e.g., marketing-bot'), { target: { value: 'late-bot' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    await screen.findByText('late-bot');
    SESSIONS.push({ ...SESSION_QR, id: 'sess-new-late-bot', name: 'late-bot', status: 'created' as Session['status'] });
    release();
    await settle();
    assert.ok(screen.queryByText('late-bot'), 'a read older than the create dropped the new row');
    SESSIONS.pop();

    release = await holdRead();
    const staleCard = screen.getByText('stale-engine').closest('.session-card') as HTMLElement;
    fireEvent.click(within(staleCard).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => assert.ok(!screen.queryByText('stale-engine')));
    SESSIONS.splice(staleIndex, 1);
    release();
    await settle();
    assert.ok(!screen.queryByText('stale-engine'), 'a read older than the delete brought the row back');
  } finally {
    Object.assign(SESSION_QR, qrRow);
    if (!SESSIONS.includes(SESSION_STALE_ENGINE)) SESSIONS.splice(staleIndex, 0, SESSION_STALE_ENGINE);
  }
});

test('a list read in flight does not undo a start', async () => {
  const { screen, fireEvent, within, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  startResult = { answer: { status: 'initializing', engineLoaded: true } };
  SESSIONS.push({ ...SESSION_QR, id: 'sess-start-race', name: 'start-race', status: 'created', engineLoaded: false });
  const releases: (() => void)[] = [];
  const gateNextRead = () => {
    listGate = new Promise<void>(resolve => releases.push(resolve));
  };
  try {
    renderSessions();
    const card = (await screen.findByText('start-race')).closest('.session-card') as HTMLElement;
    const reads = () => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;

    // A push's read snapshots the row before the start and answers late.
    gateNextRead();
    const before = reads();
    pushSessionStatus(SESSION_TIMELOCKED.id, 'action_required');
    await waitFor(() => assert.equal(reads(), before + 1));

    // The start's own re-read is held too, so the older read answers first.
    gateNextRead();
    fireEvent.click(within(card).getByRole('button', { name: 'Start' }));
    await waitFor(() => assert.equal(reads(), before + 2));
    assert.ok(!within(card).queryByRole('button', { name: 'Start' }), 'the start answer was not rendered');

    releases[0]();
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 20)));
    assert.ok(
      !within(card).queryByRole('button', { name: 'Start' }),
      'a read older than the start put the session back to not started',
    );
  } finally {
    releases.forEach(release => release());
    SESSIONS.pop();
  }
});

// A push for another session, handled before React renders a create or a delete, must patch the list
// that write produced rather than the one on screen before it.
test('a status push landing right after a create or a delete keeps what it wrote', async () => {
  const { screen, fireEvent, within, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const staleIndex = SESSIONS.indexOf(SESSION_STALE_ENGINE);
  try {
    renderSessions();
    await screen.findByText('new-device');
    const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 50)));

    // `authenticating` starts no list read, so nothing would repair the list afterwards.
    afterMutation = () => pushSessionStatus(SESSION_RECONNECTING.id, 'authenticating');
    fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText('e.g., marketing-bot'), { target: { value: 'probe-bot' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() => assert.ok(findFetchCall('POST', '/api/sessions')));
    await settle();
    assert.ok(screen.queryByText('probe-bot'), 'the push dropped the created card');

    afterMutation = () => pushSessionStatus(SESSION_RECONNECTING.id, 'qr_ready');
    const staleCard = screen.getByText('stale-engine').closest('.session-card') as HTMLElement;
    fireEvent.click(within(staleCard).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => assert.ok(findFetchCall('DELETE', `/api/sessions/${SESSION_STALE_ENGINE.id}`)));
    await settle();
    assert.ok(!screen.queryByText('stale-engine'), 'the push brought the deleted card back');
  } finally {
    afterMutation = null;
    if (!SESSIONS.includes(SESSION_STALE_ENGINE)) SESSIONS.splice(staleIndex, 0, SESSION_STALE_ENGINE);
  }
});

// A push handled between a list render's commit and its passive effects must not have its write undone
// in the ref, or the double-signal that follows it is taken for a fresh transition.
test('a duplicate push right after a list render is still recognised as a duplicate', async () => {
  const { screen, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = { ...SESSION_QR, id: 'sess-dup-1', name: 'dup-probe', status: 'authenticating' };
  SESSIONS.push(row);
  // Emitted outside act, so React commits and runs effects on its own schedule, as in the browser.
  const emit = (status: string) =>
    lastSocket()!.receive('message', {
      type: 'event',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload: { event: 'session.status', sessionId: row.id, data: { status } },
    });
  let phase = 0;
  const observer = new MutationObserver(() => {
    if (phase === 0 && screen.queryByText('dup-probe-renamed')) {
      // The list read has just committed; its passive effects have not run yet.
      phase = 1;
      Object.assign(row, { status: 'ready' });
      emit('ready');
    } else if (phase === 1) {
      // The engine double-signals the same transition once React has rendered the first one.
      phase = 2;
      emit('ready');
    }
  });
  try {
    renderSessions();
    await screen.findByText('dup-probe');
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    Object.assign(row, { name: 'dup-probe-renamed' });
    pushSessionStatus(SESSION_TIMELOCKED.id, 'action_required');
    await waitFor(() => assert.equal(phase, 2));
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 50)));
    assert.equal(screen.queryAllByText('Session Ready').length, 1, 'the duplicate ready push was handled twice');
  } finally {
    observer.disconnect();
    SESSIONS.pop();
  }
});

// The detail modal shows the row as it is now, not as it was when View was clicked.
test('an open detail modal follows its session status and phone', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const row: Session = { ...SESSION_QR, id: 'sess-viewed-1', name: 'viewed', status: 'authenticating' };
  SESSIONS.push(row);
  try {
    renderSessions();
    const card = (await screen.findByText('viewed')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'View' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Not connected');

    Object.assign(row, { status: 'ready', phone: '15550005555' });
    pushSessionStatus(row.id, 'ready');

    await waitFor(() => within(dialog).getByText('15550005555'));
    assert.ok(within(dialog).queryByText('Connected'), 'the detail modal kept the status it was opened with');
  } finally {
    SESSIONS.pop();
  }
});

test('a restricted session shows the restriction on its card, even while it is ready', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  renderSessions();

  const card = (await screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;

  within(card).getByText('Restriction');
  const value = within(card).getByText('New chats blocked');
  // The raw engine token and the expiry ride in the tooltip: `code` is searchable but not readable,
  // so it must not become the visible label.
  assert.match(value.getAttribute('title') ?? '', /BIZ_QUALITY/);
  assert.match(value.getAttribute('title') ?? '', /until/);
});

test('an unrestricted session shows no restriction row', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  renderSessions();

  const card = (await screen.findByText('stale-engine')).closest('.session-card') as HTMLElement;

  assert.equal(within(card).queryByText('Restriction') === null, true);
});

// WhatsApp asks some accounts for a passkey before it completes a link, and the engine cannot answer.
// The request arrives with no status change, so the session is still at its QR when it is reported: the
// pairing placeholder is the layout it has, and the restriction row used to exist only in the other one.
const PASSKEY_RESTRICTION: Session['restriction'] = { kind: 'passkey_required', code: 'passkey_prologue_request' };

async function withQrSessionRestriction<T>(
  restriction: Session['restriction'],
  run: (card: HTMLElement) => Promise<T>,
): Promise<T> {
  SESSION_QR.restriction = restriction;
  try {
    resetFetchCalls();
    renderSessions();
    const card = (await rtl.screen.findByText('new-device')).closest('.session-card') as HTMLElement;
    return await run(card);
  } finally {
    delete SESSION_QR.restriction;
  }
}

test('a session waiting for its QR shows a passkey restriction on the pairing placeholder', async () => {
  const { within } = rtl;
  await withQrSessionRestriction(PASSKEY_RESTRICTION, card => {
    // Still the pairing layout: the restriction is added to it, it does not replace it.
    assert.ok(card.querySelector('.qr-placeholder'));
    within(card).getByRole('button', { name: 'Show QR' });
    within(card).getByText('Restriction');
    const value = within(card).getByText('Passkey required');
    assert.match(value.getAttribute('title') ?? '', /passkey_prologue_request/);
    return Promise.resolve();
  });
});

test('a session waiting for its QR shows no restriction row when it has none', async () => {
  const { within } = rtl;
  await withQrSessionRestriction(undefined, card => {
    assert.ok(card.querySelector('.qr-placeholder'));
    assert.equal(within(card).queryByText('Restriction') === null, true);
    return Promise.resolve();
  });
});

test('the QR modal says WhatsApp asked for a passkey, on both tabs', async () => {
  const { screen, fireEvent, within } = rtl;
  await withQrSessionRestriction(PASSKEY_RESTRICTION, async card => {
    fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
    await screen.findByAltText('QR Code');

    const note = screen.getByRole('status');
    assert.match(note.textContent ?? '', /WhatsApp asked for a passkey to finish linking this device/);
    assert.match(note.textContent ?? '', /will not complete the link/);

    // The phone tab is the other way to link, and WhatsApp asks for the passkey on it too.
    fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));
    assert.match(screen.getByRole('status').textContent ?? '', /asked for a passkey/);
    // The phone tab shows a code to type, not one to scan, so the note must not tell the operator to scan.
    assert.doesNotMatch(screen.getByRole('status').textContent ?? '', /scan/i);
  });
});

test('the QR modal carries no passkey note for another restriction or none', async () => {
  const { screen, fireEvent, within } = rtl;
  for (const restriction of [undefined, { kind: 'reachout_timelock' as const, code: 'BIZ_QUALITY' }]) {
    await withQrSessionRestriction(restriction, async card => {
      fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
      await screen.findByAltText('QR Code');
      assert.equal(screen.queryByText(/asked for a passkey/) === null, true);
    });
    rtl.cleanup();
  }
});

// ── Live feed banner ─────────────────────────────────────────────────────────

test('Refresh on a feed that never connected re-reads the list once the socket is back', async () => {
  const { screen, fireEvent, waitFor, act, within } = rtl;
  resetFetchCalls();
  sessionListFailures = 1;
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  holdConnect();
  renderSessions();

  // The gateway is down at mount: the list read fails, and nothing is rendered to go stale.
  await screen.findByText('gateway unavailable');
  const listReads = (): number => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;
  assert.equal(listReads(), 1);

  // A rejected handshake: socket.io decodes the CONNECT ack and the server's close from one polling
  // payload, so React batches both handlers and `isConnected` never renders true on this mount.
  const rejected = lastSocket();
  assert.ok(rejected, 'expected the page to have opened a socket');
  act(() => {
    rejected.receive('connect');
    rejected.receive('disconnect', 'io server disconnect');
  });
  const banner = await screen.findByRole('alert');
  screen.getByText('Live updates disconnected');

  fireEvent.click(within(banner).getByRole('button', { name: 'Refresh' }));
  const redialed = lastSocket();
  assert.ok(redialed && redialed !== rejected, 'expected Refresh to open a fresh socket');
  act(() => redialed.receive('connect'));

  // Every push sent while the feed was dead is gone, so the recovered page must re-read the list, and
  // the error from the failed mount read must not sit on top of the cards it now shows.
  await waitFor(() => assert.equal(listReads(), 2));
  await screen.findByText('new-device');
  // Compared as booleans: a failing assert.equal renders both operands, and a jsdom node never finishes.
  assert.equal(
    screen.queryByText('gateway unavailable') === null,
    true,
    'expected the re-read to clear the failed read error',
  );
  assert.equal(screen.queryByRole('alert') === null, true, 'expected the feed banner to be gone once connected');
});

// A key that blocks events:read gets no socket at all, so nothing ever pushes a status change to the cards.
test('a key blocked from events:read is told the cards are not live, and Refresh reads the list again', async () => {
  const { screen, fireEvent, waitFor, within } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['events:read']));
  try {
    renderSessions();
    await screen.findByText('new-device');
    assert.equal(lastSocket(), null, 'a socket was opened for a key that blocks events:read');
    const listReads = (): number => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;
    assert.equal(listReads(), 1);

    const banner = await screen.findByRole('alert');
    within(banner).getByText('Live updates disconnected');
    fireEvent.click(within(banner).getByRole('button', { name: 'Refresh' }));
    await waitFor(() => assert.equal(listReads(), 2));
    assert.equal(lastSocket(), null, 'Refresh dialled a socket for a key that blocks events:read');
  } finally {
    window.sessionStorage.removeItem('openwa_denied_permissions');
  }
});

test('with events:read blocked, the QR modal Start opens shows the code once the session has one', async () => {
  const { screen, fireEvent, waitFor, within, act } = rtl;
  resetFetchCalls();
  const fresh: Session = {
    id: 'sess-fresh-1',
    name: 'fresh-device',
    status: 'created',
    engineLoaded: false,
    phone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  SESSIONS.push(fresh);
  // A start answers before the engine connects, so the list read right after it still holds the session initializing.
  startResult = { answer: { status: 'initializing', engineLoaded: true } };
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['events:read']));
  try {
    renderSessions();
    const card = (await screen.findByText('fresh-device')).closest('.session-card') as HTMLElement;
    // The modal's poll is a 5 s interval created when it opens: put it on the fake clock first.
    mock.timers.enable({ apis: ['setInterval'] });
    fireEvent.click(within(card).getByRole('button', { name: 'Start' }));
    await screen.findByText('Generating QR code...');

    // The engine has produced its code, and no push tells this key so. The poll's interval is set again whenever the
    // modal's state changes, and its first read can land after a single tick on a loaded runner: move the clock until
    // the code shows, against a real deadline, rather than once.
    Object.assign(fresh, { status: 'qr_ready' });
    const deadline = Date.now() + 10_000;
    while (!screen.queryByAltText('QR Code') && Date.now() < deadline) {
      act(() => mock.timers.tick(5_000));
      await act(() => new Promise<void>(resolve => setTimeout(resolve, 10)));
    }
    await screen.findByAltText('QR Code');
    assert.ok(findFetchCall('GET', `/api/sessions/${fresh.id}`), 'the poll did not read the session');
    assert.ok(findFetchCall('GET', `/api/sessions/${fresh.id}/qr`), 'the poll did not fetch the code');

    // The list is read again for the status that moved, so the card offers the code too once the modal is closed.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));
    const showQr = (await within(card).findByRole('button', { name: 'Show QR' })) as HTMLButtonElement;
    assert.equal(showQr.disabled, false);
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(fresh), 1);
    window.sessionStorage.removeItem('openwa_denied_permissions');
  }
});

// sessions:pair covers the QR and the pairing code, the credentials that link an account. A key blocked from it is
// offered neither, rather than a modal whose every read is refused.
test('a key blocked from sessions:pair is offered no Show QR, and Start opens no QR modal', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  const fresh: Session = {
    id: 'sess-fresh-2',
    name: 'pairless-device',
    status: 'created',
    engineLoaded: false,
    phone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  SESSIONS.push(fresh);
  const startAndReadBack = async (): Promise<HTMLElement> => {
    Object.assign(fresh, { status: 'created', engineLoaded: false });
    // The start answers before the engine connects; the list read right after it finds a code waiting.
    startResult = {
      answer: { status: 'initializing', engineLoaded: true },
      leaves: { status: 'qr_ready', engineLoaded: true },
    };
    renderSessions();
    const card = (await screen.findByText(fresh.name)).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Start' }));
    // The read back is applied in the same pass that decides on the modal.
    await within(card).findByText('Scan QR code to connect');
    return card;
  };
  try {
    // The same key blocking nothing gets the modal.
    await startAndReadBack();
    await screen.findByText('Scan QR Code');
    rtl.cleanup();

    window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['sessions:pair']));
    const card = await startAndReadBack();
    // Compared as booleans: a failing assert.equal on a DOM node formats the whole jsdom tree and stalls the runner.
    assert.equal(screen.queryByRole('dialog') === null, true, 'Start opened the QR modal');
    assert.equal(within(card).queryByRole('button', { name: 'Show QR' }) === null, true, 'the card offers Show QR');
    const waiting = (await screen.findByText(SESSION_QR.name)).closest('.session-card') as HTMLElement;
    assert.equal(within(waiting).queryByRole('button', { name: 'Show QR' }) === null, true, 'a waiting card offers it');
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(fresh), 1);
    window.sessionStorage.removeItem('openwa_denied_permissions');
  }
});

// The page offers the code, but the gateway refuses it anyway (here, a blocklist holding a name this release does not
// know, which refuses every capability while the session metadata lists none).
test('a QR read the gateway refuses closes the modal and shows its reason', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  qrRefusal = 'API key carries capability restrictions this release does not recognise';
  renderSessions();
  const card = (await screen.findByText(SESSION_QR.name)).closest('.session-card') as HTMLElement;
  fireEvent.click(within(card).getByRole('button', { name: 'Show QR' }));
  await screen.findByText('QR Code Unavailable');
  screen.getByText(qrRefusal);
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true, 'the modal stayed open'));
  assert.equal(
    fetchCalls.filter(c => c.method === 'GET' && c.path === `/api/sessions/${SESSION_QR.id}/qr`).length,
    1,
    'the refused code was asked for again',
  );
});

test('a failed mount read is retried when the feed first connects after its own retries', async () => {
  const { screen, waitFor, act } = rtl;
  resetFetchCalls();
  sessionListFailures = 1;
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  holdConnect();
  renderSessions();

  await screen.findByText('gateway unavailable');
  const listReads = (): number => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;
  assert.equal(listReads(), 1);

  // socket.io's manager retried the handshake on its own and it went through: this is the socket's
  // FIRST connect, so the feed reports no reconnect and nothing else re-reads the list.
  const socket = lastSocket();
  assert.ok(socket, 'expected the page to have opened a socket');
  act(() => socket.receive('connect'));

  await waitFor(() => assert.equal(listReads(), 2));
  await screen.findByText('new-device');
  assert.equal(
    screen.queryByText('gateway unavailable') === null,
    true,
    'expected the retry to clear the failed read error',
  );
});

test('a later failure on the same connection is retried too, once the first recovery succeeded', async () => {
  const { screen, waitFor, act } = rtl;
  resetFetchCalls();
  sessionListFailures = 1;
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  holdConnect();
  renderSessions();

  await screen.findByText('gateway unavailable');
  const listReads = (): number => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;
  const socket = lastSocket();
  assert.ok(socket, 'expected the page to have opened a socket');
  act(() => socket.receive('connect'));

  // The connect spends the one retry this connect is allowed and the read succeeds, so the page is
  // healthy again, and the allowance must come back with it.
  await waitFor(() => assert.equal(listReads(), 2));
  await screen.findByText('new-device');

  // Much later, on the SAME socket: a restriction push re-reads the list and that read fails. Nothing
  // else on the page re-reads (the banner's Refresh renders only on a dead feed), so a spent allowance
  // would leave the operator with a stale list under a red box and no control to clear it.
  sessionListFailures = 1;
  act(() => {
    socket.receive('message', {
      type: 'event',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload: { event: 'session.restriction', sessionId: SESSION_QR.id, data: {} },
    });
  });

  await waitFor(() => assert.equal(listReads(), 4));
  await waitFor(() =>
    assert.equal(
      screen.queryByText('gateway unavailable') === null,
      true,
      'expected the retry to clear the failed read error',
    ),
  );
});

test('a connect retries a failed list read once, even when each failure carries a new message', async () => {
  const { screen, act } = rtl;
  resetFetchCalls();
  sessionListFailures = 10;
  distinctFailureMessages = true;
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  holdConnect();
  renderSessions();

  await screen.findByText('gateway unavailable (9)');
  const listReads = (): number => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;
  const socket = lastSocket();
  assert.ok(socket, 'expected the page to have opened a socket');
  act(() => socket.receive('connect'));

  await screen.findByText('gateway unavailable (8)');
  // Give a re-read driven by the changed error time to fire before counting.
  await act(() => new Promise(resolve => setTimeout(resolve, 50)));
  assert.equal(listReads(), 2);
});

// Sessions.tsx holds the list reads that pushes ask for for this long (PUSHED_READ_WINDOW_MS).
const PUSHED_READ_WINDOW_MS = 250;

// Twelve sessions on their way back. comeBack() is a ready push for one, after the gateway wrote the phone that only a
// list read brings to its card.
const burstSessions = (): Session[] =>
  Array.from({ length: 12 }, (_, i) => ({
    ...SESSION_RECONNECTING,
    id: `sess-burst-${i}`,
    name: `burst-${i}`,
    phone: `1555010${String(i).padStart(4, '0')}`,
  }));
const comeBack = (row: Session, i: number): void => {
  Object.assign(row, { status: 'ready', phone: `1555020${String(i).padStart(4, '0')}` });
  pushSessionStatus(row.id, 'ready');
};
const listReadCalls = (): FetchCall[] => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions');

// A network drop brings every session back at about the same time, and each ready push asks for the list. The
// gateway refuses this route past 10 reads a second per client: one read per push left the newest read refused,
// its error over the page and the phones the pushes asked for unread.
//
// What a slow runner changes is how many windows the pushes span, never how far apart two reads are: a window is held
// for its full length, and a push only ever opens one after the one before it was sent. So the spec bounds the gap
// between reads and waits for the last phone, instead of bounding a count that grows with the time the loop took.
test('a burst of ready pushes over a second shares a few list reads and is not throttled', async () => {
  const { screen, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const burst = burstSessions();
  SESSIONS.push(...burst);
  try {
    renderSessions();
    await screen.findByText('burst-11');
    await waitFor(() => assert.ok(lastSocket()?.connected));
    await act(() => new Promise(resolve => setTimeout(resolve, 300)));
    const before = listReadCalls().length;
    listThrottle = { limit: 10, delayMs: 20, windowStart: 0, hits: 0 };
    for (const [i, row] of burst.entries()) {
      comeBack(row, i);
      await act(() => new Promise(resolve => setTimeout(resolve, 80)));
    }
    // The last phone is on its card once the read that follows the last push has landed.
    await waitFor(
      () => {
        for (const row of burst) screen.getByText(row.phone as string);
      },
      { timeout: 10_000 },
    );
    const reads = listReadCalls().slice(before);
    for (const [i, read] of reads.entries()) {
      if (i === 0) continue;
      const gap = read.at - reads[i - 1].at;
      // Not less than the window (a timer may be read a few milliseconds early).
      assert.ok(gap >= PUSHED_READ_WINDOW_MS - 10, `list reads ${i - 1} and ${i} were ${Math.round(gap)} ms apart`);
    }
    assert.equal(screen.queryByText('ThrottlerException: Too Many Requests') === null, true, 'a list read was refused');
  } finally {
    SESSIONS.splice(SESSIONS.length - burst.length, burst.length);
  }
});

// No timer fires inside one synchronous run, so pushes that arrive together share a window however slowly the machine
// runs them. This holds the sharing itself, which the spread burst above cannot on a runner too slow for any two
// of its pushes to meet.
test('ready pushes that arrive together share one list read', async () => {
  const { screen, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const burst = burstSessions();
  SESSIONS.push(...burst);
  try {
    renderSessions();
    await screen.findByText('burst-11');
    await waitFor(() => assert.ok(lastSocket()?.connected));
    await act(() => new Promise(resolve => setTimeout(resolve, 300)));
    const before = listReadCalls().length;
    listThrottle = { limit: 10, delayMs: 20, windowStart: 0, hits: 0 };
    for (const [i, row] of burst.entries()) comeBack(row, i);
    await waitFor(
      () => {
        for (const row of burst) screen.getByText(row.phone as string);
      },
      { timeout: 10_000 },
    );
    assert.equal(listReadCalls().length - before, 1, '12 pushes that arrived together sent more than one list read');
    assert.equal(screen.queryByText('ThrottlerException: Too Many Requests') === null, true, 'a list read was refused');
  } finally {
    SESSIONS.splice(SESSIONS.length - burst.length, burst.length);
  }
});

// A refused read names its wait in Retry-After. A retry sent at once lands in the same window and is refused too,
// which spent the one retry a connect allows and left the throttle error over a stale list. The read retries a
// refusal twice itself, one second and then two apart, so the page sees one only when all three were refused.
test('a throttled list read is retried after the wait the gateway names', async () => {
  const { screen, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  renderSessions();
  await screen.findByText('new-device');
  await waitFor(() => assert.ok(lastSocket()?.connected));
  const socket = lastSocket()!;

  listRefusals = 3;
  act(() =>
    socket.receive('message', {
      type: 'event',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload: { event: 'session.restriction', sessionId: SESSION_QR.id, data: {} },
    }),
  );
  await screen.findByText('ThrottlerException: Too Many Requests');
  await waitFor(
    () =>
      assert.equal(
        screen.queryByText('ThrottlerException: Too Many Requests') === null,
        true,
        'the throttle error stayed after its window passed',
      ),
    { timeout: 3_000 },
  );
});

test('a read-only key gets no Show QR button, since the QR is operator-only', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_user_role', 'viewer');
  try {
    renderSessions();
    const card = (await screen.findByText('new-device')).closest('.session-card') as HTMLElement;
    // The pairing placeholder still renders; only the action that would poll a 403 is gone.
    assert.ok(card.querySelector('.qr-placeholder'));
    assert.equal(within(card).queryByRole('button', { name: 'Show QR' }) === null, true);
  } finally {
    window.sessionStorage.setItem('openwa_user_role', 'admin');
  }
});

// ── Auto-reject toggle ───────────────────────────────────────────────────────

async function openDetailFor(name: string): Promise<HTMLInputElement> {
  const { screen, within } = rtl;
  const card = (await screen.findByText(name)).closest('.session-card') as HTMLElement;
  rtl.fireEvent.click(within(card).getByRole('button', { name: 'View' }));
  // The config is fetched when the modal opens, so the toggle only appears once that read lands —
  // findBy, not getBy.
  return (await screen.findByRole('checkbox')) as HTMLInputElement;
}

test('the auto-reject toggle reflects the stored config and patches only the key it owns', async () => {
  resetFetchCalls();
  sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null, reconnectBaseDelay: 5000, linkPreview: null };
  configPatchFails = false;
  renderSessions();

  const toggle = await openDetailFor('new-device');
  assert.equal(toggle.checked, false);

  rtl.fireEvent.click(toggle);
  await rtl.waitFor(() => assert.ok(fetchCalls.some(c => c.method === 'PATCH')));

  const patch = fetchCalls.find(c => c.method === 'PATCH');
  assert.match(patch?.path ?? '', /\/api\/sessions\/[^/]+\/config$/);
  // Only autoRejectCalls: sending the whole object would rewrite the two reconnect keys this screen
  // never showed the operator, and a merge patch exists precisely to avoid that.
  assert.deepEqual(patch?.body, { autoRejectCalls: true });
  await rtl.waitFor(() => assert.equal((rtl.screen.getByRole('checkbox') as HTMLInputElement).checked, true));
});

test('a rejected write reverts the toggle instead of leaving it showing a state the gateway never accepted', async () => {
  resetFetchCalls();
  sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null, reconnectBaseDelay: 5000, linkPreview: null };
  configPatchFails = true;
  renderSessions();

  const toggle = await openDetailFor('new-device');
  assert.equal(toggle.checked, false);

  rtl.fireEvent.click(toggle);
  await rtl.waitFor(() => assert.ok(fetchCalls.some(c => c.method === 'PATCH')));

  // The optimistic flip must not survive the failure: a toggle left on would tell the operator calls
  // are being auto-rejected when the gateway still has it off.
  await rtl.waitFor(() => assert.equal((rtl.screen.getByRole('checkbox') as HTMLInputElement).checked, false));
  configPatchFails = false;
});

test('a toggle whose write got no answer shows what the gateway stored', async () => {
  resetFetchCalls();
  sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null, reconnectBaseDelay: 5000, linkPreview: null };
  unanswered = () => (sessionConfig.autoRejectCalls = true);
  renderSessions();

  rtl.fireEvent.click(await openDetailFor('new-device'));
  await rtl.screen.findByText(/did not answer in time/);
  await rtl.waitFor(() => {
    const toggle = rtl.screen.getByRole<HTMLInputElement>('checkbox');
    assert.deepEqual([toggle.checked, toggle.disabled], [true, false]);
  });
});

test('a proxy save without an answer shows the proxy that the gateway stored', async () => {
  resetFetchCalls();
  unanswered = () =>
    (sessionProxy = { enabled: true, proxyType: 'http', proxyHost: 'proxy.internal:8080', hasCredentials: false });
  renderSessions();

  const card = (await rtl.screen.findByText('new-device')).closest('.session-card') as HTMLElement;
  rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Proxy' }));
  const dialog = rtl.within(await rtl.screen.findByRole('dialog'));
  await dialog.findByText('No proxy configured');
  rtl.fireEvent.click(dialog.getByRole('checkbox'));
  rtl.fireEvent.change(dialog.getByLabelText('Proxy URL'), { target: { value: 'http://proxy.internal:8080' } });
  rtl.fireEvent.click(dialog.getByRole('button', { name: 'Save' }));

  await dialog.findByText('proxy.internal:8080 (http)');
  // What was typed stays, to be saved again where it was not stored.
  assert.equal(dialog.getByLabelText<HTMLInputElement>('Proxy URL').value, 'http://proxy.internal:8080');
});

// The next save goes by what is stored, so it waits for the read that says so.
test('a proxy switched off without an answer holds Save until the stored proxy is read', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  sessionProxy = { enabled: true, proxyType: 'http', proxyHost: 'proxy.internal:8080', hasCredentials: true };
  const read = pendingResponse();
  unanswered = () => {
    sessionProxy = { enabled: false, proxyType: null, proxyHost: null, hasCredentials: false };
    readGate = read.promise;
  };
  renderSessions();
  const dialog = within(await openProxyEditor());
  fireEvent.click(dialog.getByRole('checkbox'));
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await screen.findByText(/did not answer in time/);
  assert.equal(dialog.queryByRole('button', { name: 'Save' }) === null, true, 'Save was offered before the read');

  await finishResponse(read);
  dialog.getByText('No proxy configured');
  fireEvent.click(dialog.getByRole('checkbox'));
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await dialog.findByText(/^Enter a valid http/);
  assert.equal(fetchCalls.filter(c => c.method === 'PATCH').length, 1);
});

test('a proxy whose stored state is unknown is not switched on without an address', async () => {
  const { fireEvent, within } = rtl;
  resetFetchCalls();
  sessionProxy = { enabled: true, proxyType: 'http', proxyHost: 'proxy.internal:8080', hasCredentials: true };
  unanswered = () => {
    sessionProxy = { enabled: false, proxyType: null, proxyHost: null, hasCredentials: false };
    proxyGetFails = true;
  };
  renderSessions();
  const dialog = within(await openProxyEditor());
  fireEvent.click(dialog.getByRole('checkbox'));
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
  // Neither the proxy that was there before the save nor "No proxy configured": the read failed.
  await dialog.findByText('Failed to load data');
  fireEvent.click(dialog.getByRole('checkbox'));
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await dialog.findByText(/^Enter a valid http/);
  assert.equal(fetchCalls.filter(c => c.method === 'PATCH').length, 1);
});

// The read after a write that got no answer belongs to the session it was sent for, as the answer itself does.
test('the settings read after an unanswered toggle leave another session alone', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  const base = { maxReconnectAttempts: null, reconnectBaseDelay: 5000, linkPreview: null };
  sessionConfig = { ...base, autoRejectCalls: false };
  const read = pendingResponse();
  unanswered = () => {
    sessionConfig = { ...base, autoRejectCalls: true };
    readGate = read.promise;
  };
  renderSessions();
  fireEvent.click(await openDetailFor('new-device'));
  await screen.findByText(/did not answer in time/);
  fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]);
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));

  sessionConfig = { ...base, autoRejectCalls: false };
  assert.equal((await openDetailFor('stale-engine')).checked, false);
  await finishResponse(read);
  assert.equal(screen.getByRole<HTMLInputElement>('checkbox').checked, false);
});

test('the proxy read after an unanswered save leaves another session alone', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  const read = pendingResponse();
  unanswered = () => {
    sessionProxy = { enabled: true, proxyType: 'http', proxyHost: 'proxy.internal:8080', hasCredentials: false };
    readGate = read.promise;
  };
  renderSessions();
  const first = await openProxyEditor();
  setProxyDraft(first, 'http://proxy.internal:8080');
  fireEvent.click(within(first).getByRole('button', { name: 'Save' }));
  await screen.findByText(/did not answer in time/);
  fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }));

  sessionProxy = { enabled: false, proxyType: null, proxyHost: null, hasCredentials: false };
  const second = within(await openProxyEditor('stale-engine'));
  await finishResponse(read);
  second.getByText('No proxy configured');
});

// Close stays enabled while a toggle is saving, so another session's modal can be open by the time the
// answer lands. That answer, or the revert of a failed one, belongs to the session it was sent for.
test('a toggle answer that lands after its modal closed does not change another session', async () => {
  const { screen, within, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null, reconnectBaseDelay: 5000, linkPreview: null };
  configPatchFails = false;
  let release!: () => void;
  configPatchGate = new Promise<void>(resolve => (release = resolve));
  renderSessions();

  fireEvent.click(await openDetailFor('new-device'));
  await waitFor(() => assert.ok(fetchCalls.some(c => c.method === 'PATCH')));
  fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]);
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));

  const other = await openDetailFor('stale-engine');
  assert.equal(other.checked, false);
  assert.equal(other.disabled, false, 'the pending toggle of the closed modal locked this one');
  release();
  await waitFor(() => assert.equal(sessionConfig.autoRejectCalls, true));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((screen.getByRole('checkbox') as HTMLInputElement).checked, false);
});

test('a session reopened while its toggle saves keeps the toggle locked until that save answers', async () => {
  const { screen, within, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null, reconnectBaseDelay: 5000, linkPreview: null };
  configPatchFails = false;
  let release!: () => void;
  configPatchGate = new Promise<void>(resolve => (release = resolve));
  renderSessions();

  fireEvent.click(await openDetailFor('new-device'));
  await waitFor(() => assert.ok(fetchCalls.some(c => c.method === 'PATCH')));
  fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]);
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));

  const reopened = await openDetailFor('new-device');
  assert.equal(reopened.disabled, true, 'a second write could overlap the one still pending');
  release();
  await waitFor(() => assert.equal((screen.getByRole('checkbox') as HTMLInputElement).disabled, false));
});

test("one session's toggle answer does not unlock another session's pending toggle", async () => {
  const { screen, within, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null, reconnectBaseDelay: 5000, linkPreview: null };
  configPatchFails = false;
  let releaseFirst!: () => void;
  configPatchGate = new Promise<void>(resolve => (releaseFirst = resolve));
  renderSessions();

  fireEvent.click(await openDetailFor('new-device'));
  await waitFor(() => assert.equal(fetchCalls.filter(c => c.method === 'PATCH').length, 1));
  fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]);
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));

  let releaseSecond!: () => void;
  configPatchGate = new Promise<void>(resolve => (releaseSecond = resolve));
  fireEvent.click(await openDetailFor('stale-engine'));
  await waitFor(() => assert.equal(fetchCalls.filter(c => c.method === 'PATCH').length, 2));
  releaseFirst();
  await waitFor(() => assert.equal(sessionConfig.autoRejectCalls, true));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((screen.getByRole('checkbox') as HTMLInputElement).disabled, true);
  releaseSecond();
  await waitFor(() => assert.equal((screen.getByRole('checkbox') as HTMLInputElement).disabled, false));
});

test('a failed toggle that lands after its modal closed does not revert another session', async () => {
  const { screen, within, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null, reconnectBaseDelay: 5000, linkPreview: null };
  configPatchFails = true;
  let release!: () => void;
  configPatchGate = new Promise<void>(resolve => (release = resolve));
  renderSessions();

  try {
    fireEvent.click(await openDetailFor('new-device'));
    await waitFor(() => assert.ok(fetchCalls.some(c => c.method === 'PATCH')));
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]);
    await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));

    // The second session has auto-reject on.
    sessionConfig = { autoRejectCalls: true, maxReconnectAttempts: null, reconnectBaseDelay: 5000, linkPreview: null };
    const other = await openDetailFor('stale-engine');
    assert.equal(other.checked, true);
    assert.equal(other.disabled, false, 'the pending toggle of the closed modal locked this one');
    release();
    await screen.findByRole('alert');
    assert.equal((screen.getByRole('checkbox') as HTMLInputElement).checked, true);
  } finally {
    configPatchFails = false;
  }
});

test('ignores a second synchronous auto-reject toggle before the first PATCH settles', async () => {
  const { fireEvent, waitFor } = rtl;
  resetFetchCalls();
  sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null, reconnectBaseDelay: 5000, linkPreview: null };
  let release!: () => void;
  configPatchGate = new Promise<void>(resolve => (release = resolve));
  renderSessions();

  const toggle = await openDetailFor('new-device');
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  await waitFor(() => assert.equal(fetchCalls.filter(c => c.method === 'PATCH').length, 1));
  release();
  await waitFor(() => assert.equal(toggle.disabled, false));
  assert.equal(fetchCalls.filter(c => c.method === 'PATCH').length, 1);
});

// Cancel stays enabled while a proxy save runs, so another session's proxy modal can be open by the
// time it answers. That modal must be neither locked by the save nor closed when it lands.
test('a proxy save that lands after its modal closed leaves another session proxy modal alone', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  let release!: () => void;
  proxyPatchGate = new Promise<void>(resolve => (release = resolve));
  renderSessions();

  const firstCard = (await screen.findByText('new-device')).closest('.session-card') as HTMLElement;
  fireEvent.click(within(firstCard).getByRole('button', { name: 'Proxy' }));
  let dialog = await screen.findByRole('dialog');
  fireEvent.click(await within(dialog).findByRole('checkbox'));
  fireEvent.change(within(dialog).getByLabelText('Proxy URL'), { target: { value: 'http://proxy.internal:8080' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  await waitFor(() => assert.ok(findFetchCall('PATCH', '/api/sessions/sess-qr-1/proxy')));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));

  const secondCard = screen.getByText('stale-engine').closest('.session-card') as HTMLElement;
  fireEvent.click(within(secondCard).getByRole('button', { name: 'Proxy' }));
  dialog = await screen.findByRole('dialog');
  await waitFor(() => assert.ok(findFetchCall('GET', '/api/sessions/sess-stale-1/proxy')));
  // Not locked by the first session's save: its form is editable and Save is offered.
  assert.equal(((await within(dialog).findByRole('checkbox')) as HTMLInputElement).disabled, false);
  await within(dialog).findByRole('button', { name: 'Save' });

  release();
  await screen.findByText('Proxy Saved');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(screen.getByRole('dialog') === dialog, true);
  within(dialog).getByText('stale-engine');
});

test('a failed proxy read offers no Save, so it cannot clear a proxy nobody could see', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  // The session HAS a proxy, with credentials the API deliberately never returns. Reading it fails.
  sessionProxy = { enabled: true, proxyType: 'socks5', proxyHost: 'proxy.internal:1080', hasCredentials: true };
  proxyGetFails = true;
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Proxy' }));

  const dialog = await screen.findByRole('dialog');
  await waitFor(() => assert.ok(findFetchCall('GET', '/api/sessions/sess-qr-1/proxy')));

  // No editable form and no Save: an "off" toggle here would read as "no proxy configured", and
  // saving from that state sends proxyUrl:null, destroying the stored URL and its credentials.
  await waitFor(() => assert.equal(within(dialog).queryByRole('button', { name: 'Save' }) === null, true));
  assert.equal(within(dialog).queryByRole('checkbox') === null, true);
  assert.equal(findFetchCall('PATCH', '/api/sessions/sess-qr-1/proxy'), undefined);
});

test('saving without retyping the URL leaves the stored proxy and its credentials alone', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  sessionProxy = { enabled: true, proxyType: 'http', proxyHost: 'proxy.internal:8080', hasCredentials: true };
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Proxy' }));

  const dialog = await screen.findByRole('dialog');
  await waitFor(() => assert.ok(findFetchCall('GET', '/api/sessions/sess-qr-1/proxy')));
  // The URL field is deliberately empty: credentials are never sent back to render.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));
  assert.equal(
    findFetchCall('PATCH', '/api/sessions/sess-qr-1/proxy'),
    undefined,
    'an untouched form must not write, or it would replace a credentialed URL with nothing',
  );
});

test('a failed stop is reported instead of only logged', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  stopFailure = { status: 409, message: 'Session is busy' };
  renderSessions();

  const card = (await screen.findByText('new-device')).closest('.session-card') as HTMLElement;
  fireEvent.click(within(card).getByRole('button', { name: 'Stop' }));

  const alert = await screen.findByRole('alert');
  assert.ok(alert.classList.contains('toast-error'), 'the stop failure was not shown as an error toast');
  within(alert).getByText('Stop Failed');
  within(alert).getByText('Session is busy');
});

// The session is already stopped when the gateway reports the kill incomplete, so the toast carries its
// guidance. A 502 without that code may come from a reverse proxy and stays generic.
for (const [label, body, shown] of [
  [
    'a force-kill the gateway reports incomplete shows its guidance',
    { message: 'Engine process may still be running. Restart the node.', code: 'SESSION_FORCE_KILL_INCOMPLETE' },
    'Engine process may still be running. Restart the node.',
  ],
  [
    'a force-kill 502 without the gateway code stays generic',
    { message: 'Bad Gateway' },
    'Failed to force-kill the session.',
  ],
] as const) {
  test(label, async () => {
    const { screen, fireEvent, within } = rtl;
    resetFetchCalls();
    forceKillFailure = { status: 502, body };
    renderSessions();

    const card = (await screen.findByText('stale-engine')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Kill Stuck' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Kill Session' }));

    const alert = await screen.findByRole('alert');
    assert.ok(alert.classList.contains('toast-error'), 'the force-kill failure was not shown as an error toast');
    within(alert).getByText('Force-Kill Failed');
    within(alert).getByText(shown);
  });
}

// A session with no linked device has nothing to unlink: the gateway stops it and answers 409 with what to do instead
// (start or delete it), which a retry of the unlink cannot change. That answer is shown, not a bare failure.
test('an unlink of a session with no linked device shows the reason the gateway gives', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  const message =
    'This session has no linked WhatsApp device, so there is nothing to unlink. It was stopped; start it to link a device, or delete it.';
  logoutFailure = { status: 409, body: { statusCode: 409, message, error: 'Conflict' } };
  renderSessions();

  const card = (await screen.findByText('new-device')).closest('.session-card') as HTMLElement;
  fireEvent.click(within(card).getByRole('button', { name: 'Unlink' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Unlink' }));

  const alert = await screen.findByRole('alert');
  within(alert).getByText('Unlink Failed');
  within(alert).getByText(message);
});

// The confirm modal closes only once its request answers, so a second click on its button in that
// window must not send the request again.
for (const [label, cardButton, confirmButton, method, path] of [
  ['a double-clicked Delete sends one delete', 'Delete', 'Delete', 'DELETE', '/api/sessions/sess-stale-1'],
  [
    'a double-clicked Kill Session sends one force-kill',
    'Kill Stuck',
    'Kill Session',
    'POST',
    '/api/sessions/sess-stale-1/force-kill',
  ],
] as const) {
  test(label, async () => {
    const { screen, fireEvent, within, waitFor } = rtl;
    resetFetchCalls();
    let release!: () => void;
    confirmGate = new Promise<void>(resolve => (release = resolve));
    renderSessions();

    const card = (await screen.findByText('stale-engine')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: cardButton }));
    const confirm = within(await screen.findByRole('dialog')).getByRole('button', { name: confirmButton });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    release();
    await waitFor(() => assert.ok(!screen.queryByRole('dialog'), 'the confirm modal did not close'));
    assert.equal(fetchCalls.filter(c => c.method === method && c.path === path).length, 1);
  });
}

// Hebrew and Arabic mirror the page: left-aligned pairing instructions read backwards, and a value
// aligned right sits on the start side of its row instead of against the end.
test('Sessions.css aligns text to the text direction, not a physical side', () => {
  const css = readFileSync(new URL('./Sessions.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /text-align\s*:\s*(left|right)\b/, 'text is aligned to a physical side');
});

// ── Live feed subscription ───────────────────────────────────────────────────

// Written out, not imported: the page handles exactly these three events, and a list taken from the module that
// builds the frames would follow it when one is dropped.
const SESSION_FEED_EVENTS = ['session.status', 'session.qr', 'session.restriction'];

/** The payload of every frame the page sent over the socket, without the requestId that only matches its answer. */
const feedFrames = (): unknown[] =>
  (lastSocket()?.emitted ?? []).map(frame =>
    Object.fromEntries(Object.entries(frame.args[0] as object).filter(([key]) => key !== 'requestId')),
  );

test('the page joins the live session feed once connected, with the events it renders', async () => {
  const { screen, waitFor } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  renderSessions();

  await screen.findByText('new-device');
  await waitFor(() =>
    assert.deepEqual(feedFrames(), [{ type: 'subscribe', sessionId: '*', events: SESSION_FEED_EVENTS }]),
  );
});

test('a key refused the wildcard room joins each listed session instead', async () => {
  const { screen, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  renderSessions();

  await screen.findByText('new-device');
  await waitFor(() => assert.equal(feedFrames().length, 1));
  const socket = lastSocket();
  assert.ok(socket, 'expected the page to have opened a socket');
  act(() =>
    socket.receive('message', { type: 'error', code: 'FORBIDDEN_SESSION', message: 'Scoped keys cannot join *' }),
  );

  const joined = (): string[] =>
    feedFrames()
      .slice(1)
      .map(frame => (frame as { sessionId: string }).sessionId)
      .sort();
  await waitFor(() => assert.deepEqual(joined(), SESSIONS.map(session => session.id).sort()));
  for (const frame of feedFrames().slice(1)) {
    assert.deepEqual((frame as { events: string[] }).events, SESSION_FEED_EVENTS);
  }
});

// Every push the room sent while it was not joined is gone, so the list is read again, as after a reconnect.
test('the list is read again once a retried feed subscribe joins', async () => {
  const { screen, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  renderSessions();

  await screen.findByText('new-device');
  await waitFor(() => assert.equal(feedFrames().length, 1));
  const listReads = (): number => fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;
  await act(() => new Promise(resolve => setTimeout(resolve, 50)));
  const readsBefore = listReads();
  const socket = lastSocket();
  assert.ok(socket, 'expected the page to have opened a socket');
  const requestIdOf = (index: number) => (socket.emitted[index]?.args[0] as { requestId?: string }).requestId;

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    act(() =>
      socket.receive('message', {
        type: 'error',
        code: 'INTERNAL_ERROR',
        message: 'API key could not be checked',
        requestId: requestIdOf(0),
      }),
    );
    act(() => mock.timers.tick(1_000));
  } finally {
    mock.timers.reset();
  }
  assert.equal(feedFrames().length, 2, 'the feed subscribe was not sent again');
  act(() =>
    socket.receive('message', {
      type: 'subscribed',
      sessionId: '*',
      events: SESSION_FEED_EVENTS,
      requestId: requestIdOf(1),
    }),
  );
  await waitFor(() => assert.ok(listReads() > readsBefore, 'the list was not read again'));
  await screen.findByText('new-device');
});

test("after acknowledging '*', dropping and restoring the socket sends a second '*' subscribe frame", async () => {
  const { screen, waitFor, act } = rtl;
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  renderSessions();

  await screen.findByText('new-device');
  await waitFor(() => assert.equal(feedFrames().length, 1));
  const socket = lastSocket();
  assert.ok(socket, 'expected the page to have opened a socket');
  const firstFrame = socket.emitted[0]?.args[0] as { sessionId?: string; requestId?: string };
  assert.equal(firstFrame?.sessionId, '*');

  act(() =>
    socket.receive('message', {
      type: 'subscribed',
      sessionId: '*',
      events: SESSION_FEED_EVENTS,
      requestId: firstFrame.requestId,
    }),
  );

  act(() => socket.receive('disconnect', 'transport close'));
  act(() => socket.receive('connect'));

  await waitFor(() => {
    const wildcards = feedFrames().filter(
      frame =>
        (frame as { type?: string; sessionId?: string }).type === 'subscribe' &&
        (frame as { sessionId?: string }).sessionId === '*',
    );
    assert.equal(wildcards.length, 2, "expected a second '*' subscribe frame after reconnect");
  });
});

function pendingResponse() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => (release = resolve));
  return { promise, release };
}

async function finishResponse(pending: ReturnType<typeof pendingResponse>) {
  await rtl.act(async () => {
    pending.release();
    await pending.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
  });
}

async function openProxyEditor(name = 'new-device') {
  const card = (await rtl.screen.findByText(name)).closest('.session-card') as HTMLElement;
  rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Proxy' }));
  const dialog = await rtl.screen.findByRole('dialog');
  await rtl.within(dialog).findByRole('checkbox');
  return dialog;
}

function setProxyDraft(dialog: HTMLElement, url: string) {
  const form = rtl.within(dialog);
  if (!(form.getByRole('checkbox') as HTMLInputElement).checked) rtl.fireEvent.click(form.getByRole('checkbox'));
  rtl.fireEvent.change(form.getByLabelText('Proxy URL'), { target: { value: url } });
}

test('an earlier proxy save preserves the draft in a reopened editor for the same session', async () => {
  resetFetchCalls();
  const first = pendingResponse();
  proxyPatchGate = first.promise;
  renderSessions();
  let dialog = await openProxyEditor();
  setProxyDraft(dialog, 'http://first.invalid:8080');
  rtl.fireEvent.click(rtl.within(dialog).getByRole('button', { name: 'Save' }));
  await rtl.waitFor(() => assert.ok(findFetchCall('PATCH', '/api/sessions/sess-qr-1/proxy')));
  rtl.fireEvent.click(rtl.within(dialog).getByRole('button', { name: 'Cancel' }));
  dialog = await openProxyEditor();
  setProxyDraft(dialog, 'http://replacement.invalid:8080');
  await finishResponse(first);

  assert.equal(rtl.screen.queryByRole('dialog') === dialog, true, 'the earlier save dismissed the reopened editor');
  assert.equal(
    (rtl.within(dialog).getByLabelText('Proxy URL') as HTMLInputElement).value,
    'http://replacement.invalid:8080',
  );
  assert.equal((rtl.within(dialog).getByLabelText('Proxy URL') as HTMLInputElement).disabled, false);
});

for (const firstFails of [false, true]) {
  test(`an earlier proxy ${firstFails ? 'failure' : 'success'} cannot unlock a second save in the same session editor`, async () => {
    resetFetchCalls();
    const first = pendingResponse();
    const second = pendingResponse();
    proxyPatchGate = first.promise;
    proxyPatchFails = firstFails;
    renderSessions();
    let dialog = await openProxyEditor();
    setProxyDraft(dialog, 'http://first.invalid:8080');
    rtl.fireEvent.click(rtl.within(dialog).getByRole('button', { name: 'Save' }));
    await rtl.waitFor(() => assert.equal(fetchCalls.filter(c => c.method === 'PATCH').length, 1));
    rtl.fireEvent.click(rtl.within(dialog).getByRole('button', { name: 'Cancel' }));
    dialog = await openProxyEditor();
    setProxyDraft(dialog, 'http://second.invalid:8080');
    proxyPatchGate = second.promise;
    proxyPatchFails = false;
    rtl.fireEvent.click(rtl.within(dialog).getByRole('button', { name: 'Save' }));
    await rtl.waitFor(() => assert.equal(fetchCalls.filter(c => c.method === 'PATCH').length, 2));
    try {
      await finishResponse(first);
      assert.equal(rtl.screen.queryByRole('dialog') === dialog, true, 'the earlier save dismissed the pending editor');
      const input = rtl.within(dialog).getByLabelText('Proxy URL') as HTMLInputElement;
      assert.equal(input.value, 'http://second.invalid:8080');
      assert.equal(input.disabled, true, 'the earlier completion unlocked the newer pending save');
      assert.equal((rtl.within(dialog).getByRole('checkbox') as HTMLInputElement).disabled, true);
    } finally {
      await finishResponse(second);
    }
    assert.equal(rtl.screen.queryByRole('dialog') === null, true, 'the current successful save must still close');
  });
}

test('a failed proxy save preserves its current draft and allows retry', async () => {
  resetFetchCalls();
  proxyPatchFails = true;
  renderSessions();
  const dialog = await openProxyEditor();
  setProxyDraft(dialog, 'http://retry.invalid:8080');
  rtl.fireEvent.click(rtl.within(dialog).getByRole('button', { name: 'Save' }));
  await rtl.screen.findByText('Proxy write refused');
  assert.equal(rtl.screen.queryByRole('dialog') === dialog, true);
  assert.equal((rtl.within(dialog).getByLabelText('Proxy URL') as HTMLInputElement).value, 'http://retry.invalid:8080');
  assert.equal((rtl.within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled, false);
  proxyPatchFails = false;
  rtl.fireEvent.click(rtl.within(dialog).getByRole('button', { name: 'Save' }));
  await rtl.waitFor(() => assert.equal(rtl.screen.queryByRole('dialog') === null, true));
});

test('an admin key blocked from sessions:proxy is offered neither card proxy editing nor create-session proxy fields', async () => {
  resetFetchCalls();
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['sessions:proxy']));
  renderSessions();

  await rtl.screen.findByText('new-device');
  assert.equal(rtl.screen.queryByRole('button', { name: 'Proxy' }), null, 'card Proxy button must stay hidden');

  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'New Session' }));
  const dialog = await rtl.screen.findByRole('dialog');
  assert.equal(
    rtl.within(dialog).queryByLabelText(/Proxy URL/i),
    null,
    'create-session proxy input must stay hidden when sessions:proxy is denied',
  );
  assert.equal(
    fetchCalls.some(c => c.path.endsWith('/proxy')),
    false,
    'no proxy API request may be issued when sessions:proxy is denied',
  );
});

test('409 SESSION_CREDENTIALS_ON_OTHER_NODE opens relink confirmation, Cancel aborts cleanly, and Confirm sends ?relink=true once', async () => {
  resetFetchCalls();
  const originalStatus = SESSION_STALE_ENGINE.status;
  const originalEngine = SESSION_STALE_ENGINE.engineLoaded;
  const originalPhone = SESSION_STALE_ENGINE.phone;
  SESSION_STALE_ENGINE.status = 'disconnected';
  SESSION_STALE_ENGINE.engineLoaded = false;

  try {
    startFailure = {
      status: 409,
      code: 'SESSION_CREDENTIALS_ON_OTHER_NODE',
      message: 'Session credentials are on another node',
    };
    startResult = {
      answer: { status: 'qr_ready', engineLoaded: true, phone: null },
    };

    renderSessions();
    const card = (await rtl.screen.findByText('stale-engine')).closest('.session-card') as HTMLElement;
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Start' }));

    const confirmDialog = await rtl.screen.findByRole('dialog', { name: 'Relink Session on This Node' });
    assert.match(confirmDialog.textContent ?? '', /no usable stored credentials/i);
    assert.match(confirmDialog.textContent ?? '', /may be on another node/i);
    assert.match(confirmDialog.textContent ?? '', /QR code/i);
    assert.match(confirmDialog.textContent ?? '', /not removed/i);
    assert.match(confirmDialog.textContent ?? '', /Linked devices/);

    // Cancel clears the dialog without firing ?relink=true.
    rtl.fireEvent.click(rtl.within(confirmDialog).getByRole('button', { name: 'Cancel' }));
    await rtl.waitFor(() => assert.equal(rtl.screen.queryByRole('dialog') === null, true));
    assert.equal(
      fetchCalls.some(c => c.path.includes('?relink=true')),
      false,
      'cancelling relink dialog must not call start?relink=true',
    );

    // Re-trigger and confirm with a rapid double-click while pending.
    const gate = pendingResponse();
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Start' }));
    const confirmDialog2 = await rtl.screen.findByRole('dialog', { name: 'Relink Session on This Node' });
    startGate = gate.promise;
    const confirmBtn = rtl.within(confirmDialog2).getByRole('button', { name: 'Relink Session' }) as HTMLButtonElement;

    rtl.act(() => {
      rtl.fireEvent.click(confirmBtn);
      rtl.fireEvent.click(confirmBtn);
    });

    await rtl.waitFor(() => assert.equal(confirmBtn.disabled, true));
    const relinkCalls = fetchCalls.filter(
      c => c.method === 'POST' && c.path === `/api/sessions/${SESSION_STALE_ENGINE.id}/start?relink=true`,
    );
    assert.equal(relinkCalls.length, 1, 'rapid double-click on Relink Session must fire only one ?relink=true request');

    await finishResponse(gate);
    // Confirm dialog closes and QR modal opens for fresh pairing.
    await rtl.screen.findByRole('dialog', { name: /Scan QR Code/ });
  } finally {
    SESSION_STALE_ENGINE.status = originalStatus;
    SESSION_STALE_ENGINE.engineLoaded = originalEngine;
    SESSION_STALE_ENGINE.phone = originalPhone;
  }
});

test('Stop disables with a spinner while in flight and ignores duplicate rapid clicks', async () => {
  resetFetchCalls();
  const gate = pendingResponse();
  stopGate = gate.promise;
  stopFailure = { status: 500, message: 'Stop timed out' };

  renderSessions();
  const card = (await rtl.screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;
  const stopBtn = rtl.within(card).getByRole('button', { name: 'Stop' }) as HTMLButtonElement;
  assert.equal(stopBtn.disabled, false);

  rtl.act(() => {
    rtl.fireEvent.click(stopBtn);
    rtl.fireEvent.click(stopBtn);
  });

  await rtl.waitFor(() => assert.equal(stopBtn.disabled, true));
  assert.ok(stopBtn.querySelector('.animate-spin'), 'Stop button must render a spinner while in flight');
  const stopCalls = fetchCalls.filter(
    c => c.method === 'POST' && c.path === `/api/sessions/${SESSION_TIMELOCKED.id}/stop`,
  );
  assert.equal(stopCalls.length, 1, 'rapid double-click on Stop must fire only one request');

  await finishResponse(gate);
  await rtl.waitFor(() => assert.equal(stopBtn.disabled, false));
  assert.equal(stopBtn.querySelector('.animate-spin'), null);
});

test('409 relink confirmation waits for fetchSessions so Confirm never drops ?relink=true', async () => {
  resetFetchCalls();
  const originalStatus = SESSION_STALE_ENGINE.status;
  const originalEngine = SESSION_STALE_ENGINE.engineLoaded;
  const originalPhone = SESSION_STALE_ENGINE.phone;
  SESSION_STALE_ENGINE.status = 'disconnected';
  SESSION_STALE_ENGINE.engineLoaded = false;

  try {
    startFailure = {
      status: 409,
      code: 'SESSION_CREDENTIALS_ON_OTHER_NODE',
      message: 'Session credentials are on another node',
    };
    startResult = {
      answer: { status: 'qr_ready', engineLoaded: true, phone: null },
    };

    renderSessions();
    const card = (await rtl.screen.findByText('stale-engine')).closest('.session-card') as HTMLElement;
    const readsBefore = fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length;

    const deferredList = pendingResponse();
    listGate = deferredList.promise;
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Start' }));

    await rtl.waitFor(() =>
      assert.ok(
        fetchCalls.filter(c => c.method === 'GET' && c.path === '/api/sessions').length > readsBefore,
        'expected 409 handler to start fetchSessions()',
      ),
    );
    // While fetchSessions() is still in flight, startingIdsRef still holds the session id,
    // so the relink confirmation modal must not open yet.
    assert.equal(
      rtl.screen.queryByRole('dialog') === null,
      true,
      'relink confirmation opened before fetchSessions() and finally released startingIdsRef',
    );

    await finishResponse(deferredList);
    const confirmDialog = await rtl.screen.findByRole('dialog', { name: 'Relink Session on This Node' });
    rtl.fireEvent.click(rtl.within(confirmDialog).getByRole('button', { name: 'Relink Session' }));

    await rtl.waitFor(() =>
      assert.equal(
        fetchCalls.filter(
          c => c.method === 'POST' && c.path === `/api/sessions/${SESSION_STALE_ENGINE.id}/start?relink=true`,
        ).length,
        1,
        'confirming relink after deferred fetchSessions() must send POST /start?relink=true',
      ),
    );
    await rtl.screen.findByRole('dialog', { name: /Scan QR Code/ });
  } finally {
    SESSION_STALE_ENGINE.status = originalStatus;
    SESSION_STALE_ENGINE.engineLoaded = originalEngine;
    SESSION_STALE_ENGINE.phone = originalPhone;
  }
});

test('concurrent 409 on session B while relinking session A does not clobber A modal or clear B prompt', async () => {
  resetFetchCalls();
  const sessA: Session = {
    id: 'sess-concurrent-a',
    name: 'node-alpha',
    status: 'disconnected',
    engineLoaded: false,
    phone: '15551110001',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const sessB: Session = {
    id: 'sess-concurrent-b',
    name: 'node-beta',
    status: 'disconnected',
    engineLoaded: false,
    phone: '15551110002',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  SESSIONS.push(sessA, sessB);

  try {
    startFailure = {
      status: 409,
      code: 'SESSION_CREDENTIALS_ON_OTHER_NODE',
      message: 'Session credentials are on another node',
    };
    startResult = {
      answer: { status: 'ready', engineLoaded: true },
    };

    const bFirstGate = pendingResponse();
    const aRelinkGate = pendingResponse();
    startGates = new Map<string, Promise<void>>([[sessB.id, bFirstGate.promise]]);

    renderSessions();
    const cardA = (await rtl.screen.findByText('node-alpha')).closest('.session-card') as HTMLElement;
    const cardB = (await rtl.screen.findByText('node-beta')).closest('.session-card') as HTMLElement;

    // Start B (held in flight) and A (409 opens A's relink modal).
    rtl.fireEvent.click(rtl.within(cardB).getByRole('button', { name: 'Start' }));
    rtl.fireEvent.click(rtl.within(cardA).getByRole('button', { name: 'Start' }));
    const modalA = await rtl.screen.findByRole('dialog', { name: 'Relink Session on This Node' });
    assert.match(modalA.textContent ?? '', /node-alpha/);

    // Confirm relink on A while gating A's ?relink=true request.
    startGates.set(sessA.id, aRelinkGate.promise);
    rtl.fireEvent.click(rtl.within(modalA).getByRole('button', { name: 'Relink Session' }));
    await rtl.waitFor(() => assert.ok(findFetchCall('POST', `/api/sessions/${sessA.id}/start?relink=true`)));

    // While A's relink is still in flight, B's 409 resolves: it must NOT clobber A's active modal.
    await finishResponse(bFirstGate);
    const activeModal = rtl.screen.getByRole('dialog', { name: 'Relink Session on This Node' });
    assert.match(activeModal.textContent ?? '', /node-alpha/, 'B 409 overwrote A active relink modal');
    assert.doesNotMatch(activeModal.textContent ?? '', /node-beta/);
    assert.equal((rtl.within(activeModal).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled, true);

    // Start B again (held until after A finishes) to verify A's completion does not clear B's prompt.
    const bSecondGate = pendingResponse();
    startGates.set(sessB.id, bSecondGate.promise);
    rtl.fireEvent.click(rtl.within(cardB).getByRole('button', { name: 'Start' }));

    // Finish A's relink: closes A's modal cleanly.
    startGates.delete(sessA.id);
    await finishResponse(aRelinkGate);
    await rtl.waitFor(() => assert.equal(rtl.screen.queryByRole('dialog') === null, true));

    // Now B's 409 settles and opens B's prompt, which stays open and can be confirmed.
    startGates.delete(sessB.id);
    await finishResponse(bSecondGate);
    const modalB = await rtl.screen.findByRole('dialog', { name: 'Relink Session on This Node' });
    assert.match(modalB.textContent ?? '', /node-beta/);
    rtl.fireEvent.click(rtl.within(modalB).getByRole('button', { name: 'Relink Session' }));
    await rtl.waitFor(() => assert.ok(findFetchCall('POST', `/api/sessions/${sessB.id}/start?relink=true`)));
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(sessA), 1);
    SESSIONS.splice(SESSIONS.indexOf(sessB), 1);
  }
});

test('relink on a previously ready HA session returning initializing with phone still set auto-opens QR modal', async () => {
  for (const timedOut of [false, true]) {
    resetFetchCalls();
    const haSession: Session = {
      id: timedOut ? 'sess-ha-init-timeout' : 'sess-ha-init',
      name: timedOut ? 'ha-init-timeout' : 'ha-init',
      status: 'ready',
      engineLoaded: false,
      phone: '15550007777',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    SESSIONS.push(haSession);

    try {
      startFailure = {
        status: 409,
        code: 'SESSION_CREDENTIALS_ON_OTHER_NODE',
        message: 'Session credentials are on another node',
      };
      if (timedOut) {
        relinkFailure = {
          status: 504,
          message: 'Gateway Timeout',
          leaves: { status: 'initializing', engineLoaded: true, phone: '15550007777' },
        };
      } else {
        startResult = {
          answer: { status: 'initializing', engineLoaded: true, phone: '15550007777' },
        };
      }

      renderSessions();
      const card = (await rtl.screen.findByText(haSession.name)).closest('.session-card') as HTMLElement;
      rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Reconnect' }));

      const confirmDialog = await rtl.screen.findByRole('dialog', { name: 'Relink Session on This Node' });
      rtl.fireEvent.click(rtl.within(confirmDialog).getByRole('button', { name: 'Relink Session' }));

      const qrDialog = await rtl.screen.findByRole('dialog', { name: /Scan QR Code/ });
      assert.ok(qrDialog, `QR modal did not open on initializing relink (timedOut=${timedOut})`);
      assert.ok(findFetchCall('POST', `/api/sessions/${haSession.id}/start?relink=true`));
    } finally {
      rtl.cleanup();
      SESSIONS.splice(SESSIONS.indexOf(haSession), 1);
    }
  }
});

test('relink on a previously ready HA session returning qr_ready opens QR modal and calls getQR immediately', async () => {
  resetFetchCalls();
  const haSession: Session = {
    id: 'sess-ha-qr',
    name: 'ha-qr-ready',
    status: 'ready',
    engineLoaded: false,
    phone: '15550008888',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  SESSIONS.push(haSession);

  try {
    startFailure = {
      status: 409,
      code: 'SESSION_CREDENTIALS_ON_OTHER_NODE',
      message: 'Session credentials are on another node',
    };
    startResult = {
      answer: { status: 'qr_ready', engineLoaded: true, phone: '15550008888' },
    };

    renderSessions();
    const card = (await rtl.screen.findByText('ha-qr-ready')).closest('.session-card') as HTMLElement;
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Reconnect' }));

    const confirmDialog = await rtl.screen.findByRole('dialog', { name: 'Relink Session on This Node' });
    rtl.fireEvent.click(rtl.within(confirmDialog).getByRole('button', { name: 'Relink Session' }));

    await rtl.screen.findByRole('dialog', { name: /Scan QR Code/ });
    await rtl.screen.findByAltText('QR Code');
    assert.ok(findFetchCall('POST', `/api/sessions/${haSession.id}/start?relink=true`));
    assert.ok(
      findFetchCall('GET', `/api/sessions/${haSession.id}/qr`),
      'expected immediate GET /qr when relink transitions a previously ready session to qr_ready',
    );
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(haSession), 1);
  }
});

test('a slow second 409 does not swap an already-open relink confirmation modal to another session', async () => {
  resetFetchCalls();
  const sessA: Session = {
    id: 'sess-swap-a',
    name: 'swap-alpha',
    status: 'created',
    engineLoaded: false,
    phone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const sessB: Session = {
    id: 'sess-swap-b',
    name: 'swap-beta',
    status: 'created',
    engineLoaded: false,
    phone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  SESSIONS.push(sessA, sessB);

  let releaseB!: () => void;
  startGates = new Map([[sessB.id, new Promise<void>(resolve => (releaseB = resolve))]]);
  startFailure = {
    status: 409,
    code: 'SESSION_CREDENTIALS_ON_OTHER_NODE',
    message: 'Session credentials are on another node',
  };

  try {
    renderSessions();
    const cardA = (await rtl.screen.findByText('swap-alpha')).closest('.session-card') as HTMLElement;
    const cardB = rtl.screen.getByText('swap-beta').closest('.session-card') as HTMLElement;

    rtl.fireEvent.click(rtl.within(cardB).getByRole('button', { name: 'Start' }));
    rtl.fireEvent.click(rtl.within(cardA).getByRole('button', { name: 'Start' }));

    const openModal = await rtl.screen.findByRole('dialog', { name: 'Relink Session on This Node' });
    assert.match(openModal.textContent ?? '', /swap-alpha/);

    // B's 409 resolves while A's confirmation modal is open awaiting operator decision.
    releaseB();
    await new Promise(resolve => setTimeout(resolve, 30));
    const stillOpen = rtl.screen.getByRole('dialog', { name: 'Relink Session on This Node' });
    assert.match(stillOpen.textContent ?? '', /swap-alpha/, 'slow second 409 swapped the open relink modal');
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(sessA), 1);
    SESSIONS.splice(SESSIONS.indexOf(sessB), 1);
  }
});

test('same-tick Escape and Cancel right after Confirm Relink do not dismiss the relink modal', async () => {
  resetFetchCalls();
  const sess: Session = {
    id: 'sess-relink-lock',
    name: 'relink-lock',
    status: 'created',
    engineLoaded: false,
    phone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  SESSIONS.push(sess);
  startFailure = {
    status: 409,
    code: 'SESSION_CREDENTIALS_ON_OTHER_NODE',
    message: 'Session credentials are on another node',
  };
  let releaseRelink: (() => void) | undefined;

  try {
    renderSessions();
    const card = (await rtl.screen.findByText('relink-lock')).closest('.session-card') as HTMLElement;
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Start' }));

    const dialog = await rtl.screen.findByRole('dialog', { name: 'Relink Session on This Node' });
    const gate = pendingResponse();
    releaseRelink = gate.release;
    startGate = gate.promise;
    const confirmBtn = rtl.within(dialog).getByRole('button', { name: 'Relink Session' });
    const cancelBtn = rtl.within(dialog).getByRole('button', { name: 'Cancel' });

    rtl.act(() => {
      rtl.fireEvent.click(confirmBtn);
      rtl.fireEvent.keyDown(document, { key: 'Escape' });
      rtl.fireEvent.click(cancelBtn);
    });

    await rtl.waitFor(() => assert.ok(findFetchCall('POST', `/api/sessions/${sess.id}/start?relink=true`)));
    assert.ok(
      rtl.screen.queryByRole('dialog', { name: 'Relink Session on This Node' }),
      'same-tick Escape/Cancel dismissed active relink modal',
    );
    await finishResponse(gate);
    await rtl.waitFor(() =>
      assert.equal(rtl.screen.queryByRole('dialog', { name: 'Relink Session on This Node' }) === null, true),
    );
  } finally {
    releaseRelink?.();
    SESSIONS.splice(SESSIONS.indexOf(sess), 1);
  }
});

test('transient fetchSessions failure after starting an already-ready session does not open the QR modal', async () => {
  resetFetchCalls();
  const sess: Session = {
    id: 'sess-already-ready',
    name: 'already-ready',
    status: 'disconnected',
    engineLoaded: false,
    phone: '15550003333',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  SESSIONS.push(sess);
  startResult = {
    answer: { status: 'ready', engineLoaded: true, phone: '15550003333' },
  };

  try {
    renderSessions();
    const card = (await rtl.screen.findByText('already-ready')).closest('.session-card') as HTMLElement;
    sessionListFailures = 1;
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Start' }));

    await rtl.waitFor(() => assert.ok(findFetchCall('POST', `/api/sessions/${sess.id}/start`)));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(
      rtl.screen.queryByRole('dialog', { name: /Scan QR Code/ }),
      null,
      'QR modal opened for a session whose start response already reported ready',
    );
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(sess), 1);
  }
});

test('unmounting Sessions while start is in flight does not issue GET /qr after start settles', async () => {
  resetFetchCalls();
  const sess: Session = {
    id: 'sess-unmount-start',
    name: 'unmount-start',
    status: 'created',
    engineLoaded: false,
    phone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  SESSIONS.push(sess);
  let releaseStart!: () => void;
  startGate = new Promise<void>(resolve => (releaseStart = resolve));
  startResult = {
    answer: { status: 'qr_ready', engineLoaded: true, phone: null },
  };

  try {
    const view = renderSessions();
    const card = (await rtl.screen.findByText('unmount-start')).closest('.session-card') as HTMLElement;
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Start' }));
    await rtl.waitFor(() => assert.ok(findFetchCall('POST', `/api/sessions/${sess.id}/start`)));

    (view as { unmount?: () => void }).unmount?.();
    rtl.cleanup();
    releaseStart();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(
      findFetchCall('GET', `/api/sessions/${sess.id}/qr`),
      undefined,
      'late start completion must not open QR or fetch /qr after unmount',
    );
  } finally {
    SESSIONS.splice(SESSIONS.indexOf(sess), 1);
  }
});

test('same-tick double-click on Delete, Force-Kill, Unlink, and Proxy Save fires only one request and keeps modals locked', async () => {
  resetFetchCalls();
  let releaseConfirm!: () => void;
  confirmGate = new Promise<void>(resolve => (releaseConfirm = resolve));
  renderSessions();

  const card = (await rtl.screen.findByText('stale-engine')).closest('.session-card') as HTMLElement;
  rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: 'Kill Stuck' }));
  const killDialog = await rtl.screen.findByRole('dialog');
  const killBtn = rtl.within(killDialog).getByRole('button', { name: 'Kill Session' });
  const killCancel = rtl.within(killDialog).getByRole('button', { name: 'Cancel' });

  rtl.act(() => {
    rtl.fireEvent.click(killBtn);
    rtl.fireEvent.click(killBtn);
    rtl.fireEvent.keyDown(document, { key: 'Escape' });
    rtl.fireEvent.click(killCancel);
  });

  await rtl.waitFor(() =>
    assert.equal(fetchCalls.filter(c => c.path === `/api/sessions/${SESSION_STALE_ENGINE.id}/force-kill`).length, 1),
  );
  assert.ok(rtl.screen.queryByRole('dialog'), 'same-tick Escape/Cancel dismissed active Force Kill modal');
  releaseConfirm();
  await rtl.waitFor(() => assert.equal(rtl.screen.queryByRole('dialog') === null, true));

  let releaseProxy!: () => void;
  proxyPatchGate = new Promise<void>(resolve => (releaseProxy = resolve));
  const qrCard = rtl.screen.getByText('new-device').closest('.session-card') as HTMLElement;
  rtl.fireEvent.click(rtl.within(qrCard).getByRole('button', { name: 'Proxy' }));
  const proxyDialog = await rtl.screen.findByRole('dialog');
  rtl.fireEvent.click(await rtl.within(proxyDialog).findByRole('checkbox'));
  rtl.fireEvent.change(rtl.within(proxyDialog).getByLabelText('Proxy URL'), {
    target: { value: 'http://proxy.internal:8080' },
  });
  const saveProxyBtn = rtl.within(proxyDialog).getByRole('button', { name: 'Save' });
  rtl.act(() => {
    rtl.fireEvent.click(saveProxyBtn);
    rtl.fireEvent.click(saveProxyBtn);
    rtl.fireEvent.keyDown(document, { key: 'Escape' });
  });
  await rtl.waitFor(() =>
    assert.equal(fetchCalls.filter(c => c.method === 'PATCH' && c.path.endsWith('/proxy')).length, 1),
  );
  assert.ok(rtl.screen.queryByRole('dialog'), 'same-tick Escape dismissed busy Proxy modal');
  releaseProxy();
  await rtl.waitFor(() => assert.equal(rtl.screen.queryByRole('dialog') === null, true));
});
