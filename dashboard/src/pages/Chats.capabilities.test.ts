// The Chats page for a key whose capability blocklist removes some surfaces. The stub answers a blocked capability
// the way the gateway's guard does (403 naming it), so a test can tell what the page shows such a key and what it
// asks again when nothing is pushed to it.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider, timeoutManager } from '@tanstack/react-query';
import type { Session, Chat, ChatMessage } from '../services/api';
import type { installJsdomGlobals as installJsdomGlobalsFn } from '../test-helpers/jsdom.ts';
import { lastSocket, resetSocketDouble } from '../test-helpers/socket-io-double.ts';

const SESSION: Session = {
  id: 'session-1',
  name: 'Main',
  status: 'ready',
  phone: '15551234567',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const chat = (id: string, name: string, ts: number): Chat => ({
  id,
  name,
  isGroup: false,
  kind: 'individual',
  unreadCount: 1,
  timestamp: ts,
  lastMessage: `hello from ${name}`,
  archived: false,
  pinned: false,
  muted: false,
});
const ALICE = chat('15550001111@c.us', 'Alice', 1_700_000_100);
const CAROL = chat('15550003333@c.us', 'Carol', 1_700_000_050);
const stored = (chatId: string, id: string, body: string, ts: number): ChatMessage => ({
  id,
  waMessageId: id,
  chatId,
  from: chatId,
  to: 'me',
  body,
  type: 'text',
  direction: 'incoming',
  status: 'delivered',
  timestamp: ts,
  createdAt: new Date(ts * 1000).toISOString(),
});
// What the gateway has stored for each chat; a test appends to it to model a message arriving.
const rows = new Map<string, ChatMessage[]>();
let denied: string[] = [];
const calls: string[] = [];

const json = (data: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }));
const blocked = (capability: string) =>
  json(
    { statusCode: 403, message: `API key is blocked from this capability (${capability})`, error: 'Forbidden' },
    403,
  );

function installFetchStub(): void {
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    calls.push(`${method} ${path}`);
    if (method === 'GET' && path === '/api/sessions') {
      return denied.includes('sessions:read') ? blocked('sessions:read') : json([SESSION]);
    }
    if (method === 'GET' && /^\/api\/sessions\/[^/]+\/chats\?/.test(path)) return json([ALICE, CAROL]);
    if (method === 'POST' && path === `/api/sessions/${SESSION.id}/chats/read`) {
      return denied.includes('chats:manage') ? blocked('chats:manage') : json({ success: true });
    }
    if (method === 'GET' && path.startsWith(`/api/sessions/${SESSION.id}/messages?`)) {
      const chatId = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('chatId') ?? '';
      const list = rows.get(chatId) ?? [];
      return json({ messages: list, total: list.length });
    }
    if (method === 'GET' && path.includes('/contacts/')) {
      if (denied.includes('contacts:read')) return blocked('contacts:read');
      if (path.includes('/contacts/profile-pictures')) return json({ pictures: {} });
      if (/\/contacts\/[^/]+\/profile-picture$/.test(path)) return json({ url: null });
      if (path.endsWith('/contacts/blocked')) return json([]);
    }
    return json({ message: `unstubbed ${method} ${path}` }, 404);
  };
}

type RTL = typeof import('@testing-library/react');
let rtl: RTL;
let Chats: (typeof import('./Chats.tsx'))['Chats'];
let RoleProvider: (typeof import('../components/RoleProvider.tsx'))['RoleProvider'];
let ToastProvider: (typeof import('../components/Toast.tsx'))['ToastProvider'];
let installJsdomGlobals: typeof installJsdomGlobalsFn;
let queryClient: QueryClient | undefined;

before(async () => {
  // Unref React Query's gc timers, so one left armed cannot hold the test process open after the last case.
  const unrefTimer = <T>(id: T): T => {
    if (typeof id === 'object' && id !== null) (id as { unref?: () => void }).unref?.();
    return id;
  };
  timeoutManager.setTimeoutProvider({
    setTimeout: (callback, delay) => unrefTimer(setTimeout(callback, delay)),
    clearTimeout: id => clearTimeout(id),
    setInterval: (callback, delay) => unrefTimer(setInterval(callback, delay)),
    clearInterval: id => clearInterval(id),
  });
  ({ installJsdomGlobals } = await import('../test-helpers/jsdom.ts'));
  await installJsdomGlobals();
  installFetchStub();
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ Chats } = await import('./Chats.tsx'));
});

afterEach(async () => {
  await queryClient?.cancelQueries();
  rtl.cleanup();
  sessionStorage.clear();
  resetSocketDouble();
  queryClient?.clear();
  queryClient = undefined;
  denied = [];
  calls.length = 0;
  rows.clear();
});

function renderAs(deniedPermissions: string[]): HTMLElement {
  denied = deniedPermissions;
  sessionStorage.setItem('openwa_user_role', 'operator');
  sessionStorage.setItem('openwa_engine_type', 'baileys');
  // useWebSocket dials only for an active actor id; the client it reaches is the socket.io double.
  sessionStorage.setItem('openwa_api_key_id', 'key-1');
  if (deniedPermissions.length) sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(deniedPermissions));
  rows.set(ALICE.id, [stored(ALICE.id, 'wamid.a1', 'hello from Alice', 1_700_000_100)]);
  rows.set(CAROL.id, [stored(CAROL.id, 'wamid.c1', 'hello from Carol', 1_700_000_050)]);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  return rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Chats))),
    ),
  ).container;
}

async function open(container: HTMLElement, name: string): Promise<HTMLElement> {
  const sidebar = await rtl.waitFor(() => {
    const found = container.querySelector('.chats-sidebar');
    assert.ok(found, 'no sidebar yet');
    return found as HTMLElement;
  });
  rtl.fireEvent.click(await rtl.within(sidebar).findByText(name));
  const room = await rtl.waitFor(() => {
    const found = container.querySelector('.room-container');
    assert.ok(found, 'no room yet');
    return found as HTMLElement;
  });
  await rtl.within(room.querySelector('.room-header') as HTMLElement).findByText(name);
  return room;
}

const threadReads = (chatId: string): number =>
  calls.filter(c => c.startsWith(`GET /api/sessions/${SESSION.id}/messages?chatId=${encodeURIComponent(chatId)}&`))
    .length;

test('a key blocked from events:read is told the page is not live, and Refresh reads the open thread again', async () => {
  const container = renderAs(['events:read']);
  const room = await open(container, 'Alice');
  await rtl.within(room).findByText('hello from Alice');
  assert.equal(lastSocket(), null, 'a socket was opened for a key that blocks events:read');

  // No push ever reaches this key, so a message the gateway stores meanwhile shows only once the page reads again.
  const banner = (await rtl.screen.findByText('Disconnected')).closest('[role="alert"]') as HTMLElement | null;
  assert.ok(banner, 'the page did not say it is not live');
  const readsBefore = threadReads(ALICE.id);
  rows.get(ALICE.id)!.push(stored(ALICE.id, 'wamid.a2', 'a newer message', 1_700_000_200));
  rtl.fireEvent.click(rtl.within(banner).getByRole('button', { name: 'Refresh' }));
  await rtl.within(room).findByText('a newer message');
  assert.ok(threadReads(ALICE.id) > readsBefore, 'the open thread was not read again');
  assert.equal(lastSocket(), null, 'Refresh dialled a socket for a key that blocks events:read');
});
