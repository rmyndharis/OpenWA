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
// A contact under a privacy id: its header asks the engine for the phone behind it.
const DAVE = chat('98765432109876@lid', 'Dave', 1_700_000_020);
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
let profilePictureUrl: string | null = null;
/** Whose stories the gateway holds, and what the next read of them waits for before it answers those of when it was sent. */
let storiesOf = ['Alice'];
let storyRead: Promise<void> | null = null;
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
    if (method === 'GET' && /^\/api\/sessions\/[^/]+\/chats\?/.test(path)) return json([ALICE, CAROL, DAVE]);
    if (method === 'POST' && path === `/api/sessions/${SESSION.id}/chats/read`) {
      return denied.includes('chats:manage') ? blocked('chats:manage') : json({ success: true });
    }
    if (method === 'GET' && path.startsWith(`/api/sessions/${SESSION.id}/messages?`)) {
      const chatId = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('chatId') ?? '';
      const list = rows.get(chatId) ?? [];
      return json({ messages: list, total: list.length });
    }
    if (method === 'GET' && /\/contacts(\/|\?|$)/.test(path)) {
      if (denied.includes('contacts:read')) return blocked('contacts:read');
      if (path.includes('/contacts/profile-pictures')) return json({ pictures: {} });
      if (/\/contacts\/[^/]+\/profile-picture$/.test(path)) return json({ url: profilePictureUrl });
      if (/\/contacts\/[^/]+\/phone$/.test(path)) return json({ contactId: DAVE.id, phone: '15550004444' });
      if (path.endsWith('/contacts/blocked')) return json([]);
      if (path.includes('/contacts?')) return json([]);
    }
    if (method === 'GET' && path === `/api/sessions/${SESSION.id}/templates`) {
      return denied.includes('templates:read') ? blocked('templates:read') : json([]);
    }
    if (method === 'GET' && path === `/api/sessions/${SESSION.id}/channels`) {
      return denied.includes('channels:read')
        ? blocked('channels:read')
        : json([{ id: 'news@newsletter', name: 'Release News', description: 'Updates', subscriberCount: 42 }]);
    }
    if (method === 'GET' && path.startsWith(`/api/sessions/${SESSION.id}/channels/`)) {
      return denied.includes('channels:read')
        ? blocked('channels:read')
        : json([{ id: 'cm-1', body: 'Version 2 is out', timestamp: 1_700_000_300, hasMedia: false }]);
    }
    if (method === 'POST' && path === `/api/sessions/${SESSION.id}/status/send-text`) {
      if (denied.includes('status:send')) return blocked('status:send');
      storiesOf = [...storiesOf, 'My own'];
      return json({ success: true });
    }
    if (method === 'GET' && path === `/api/sessions/${SESSION.id}/status`) {
      if (denied.includes('status:read')) return blocked('status:read');
      const statuses = storiesOf.map((name, n) => ({
        id: `st-${n + 1}`,
        contact: { id: n === 0 ? ALICE.id : `1555000900${n}@c.us`, name },
        type: 'text',
        caption: 'Out of office',
        timestamp: '2026-01-01T10:00:00.000Z',
        expiresAt: '2026-01-02T10:00:00.000Z',
      }));
      const held = storyRead;
      storyRead = null;
      return held ? held.then(() => json({ statuses })) : json({ statuses });
    }
    return json({ message: `unstubbed ${method} ${path}` }, 404);
  };
}

type RTL = typeof import('@testing-library/react');
let rtl: RTL;
let Chats: (typeof import('./Chats.tsx'))['Chats'];
let RoleProvider: (typeof import('../components/RoleProvider.tsx'))['RoleProvider'];
let useRole: (typeof import('../hooks/useRole.tsx'))['useRole'];
let useChannelMessages: (typeof import('../hooks/useChannelMessages.ts'))['useChannelMessages'];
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
  ({ useRole } = await import('../hooks/useRole.tsx'));
  ({ useChannelMessages } = await import('../hooks/useChannelMessages.ts'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ Chats } = await import('./Chats.tsx'));
});

afterEach(async () => {
  await queryClient?.cancelQueries();
  rtl.cleanup();
  sessionStorage.clear();
  profilePictureUrl = null;
  storiesOf = ['Alice'];
  storyRead = null;
  resetSocketDouble();
  queryClient?.clear();
  queryClient = undefined;
  denied = [];
  calls.length = 0;
  rows.clear();
});

function renderAs(deniedPermissions: string[], role: 'operator' | 'viewer' = 'operator'): HTMLElement {
  denied = deniedPermissions;
  sessionStorage.setItem('openwa_user_role', role);
  sessionStorage.setItem('openwa_engine_type', 'baileys');
  // useWebSocket dials only for an active actor id; the client it reaches is the socket.io double.
  sessionStorage.setItem('openwa_api_key_id', 'key-1');
  if (deniedPermissions.length) sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(deniedPermissions));
  rows.set(ALICE.id, [stored(ALICE.id, 'wamid.a1', 'hello from Alice', 1_700_000_100)]);
  rows.set(CAROL.id, [stored(CAROL.id, 'wamid.c1', 'hello from Carol', 1_700_000_050)]);
  rows.set(DAVE.id, [stored(DAVE.id, 'wamid.d1', 'hello from Dave', 1_700_000_020)]);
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

const contactReads = (): string[] => calls.filter(c => /^GET \/api\/sessions\/[^/]+\/contacts(\/|\?|$)/.test(c));
const tabNames = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('.chats-tabs [role="tab"]')].map(tab => tab.textContent ?? '');
const filterPill = (container: HTMLElement, name: string): HTMLElement | null =>
  rtl.within(container.querySelector('.chat-filters') as HTMLElement).queryByRole('button', { name });

// What an operator key that blocks nothing reads and is offered, against which the cases below are told apart.
test('an operator key that blocks nothing reads contacts and templates, and is offered every tab and search', async () => {
  const container = renderAs([]);
  const room = await open(container, 'Dave');
  await rtl.within(room).findByText('hello from Dave');
  await rtl.waitFor(() => {
    assert.ok(
      calls.some(c => c.includes('/contacts/profile-pictures')),
      'no picture batch was read',
    );
    assert.ok(
      calls.some(c => c.endsWith(`/contacts/${encodeURIComponent(DAVE.id)}/phone`)),
      'the phone behind the privacy id was not read',
    );
    assert.ok(
      calls.some(c => c.endsWith('/contacts/blocked')),
      'the blocklist was not read',
    );
    assert.ok(calls.includes(`GET /api/sessions/${SESSION.id}/templates`), 'the templates were not read');
  });
  assert.deepEqual(tabNames(container), ['Chats', 'Channels', 'Status']);
  assert.ok(rtl.screen.getByRole('button', { name: 'Search messages' }));
  assert.ok(rtl.screen.getByRole('button', { name: 'Search in chat' }));
  assert.ok(filterPill(container, 'Unknown'));
});

test('a key blocked from contacts:read asks for no picture, phone, address book or blocklist', async () => {
  const container = renderAs(['contacts:read']);
  const room = await open(container, 'Dave');
  // The thread answers after the room's own reads (its picture and the phone behind the id) have started, and after the
  // list's picture batch and the blocklist.
  await rtl.within(room).findByText('hello from Dave');
  // A chat's menu reads the address book for its Save or Rename entry, in the commit that draws it.
  rtl.fireEvent.click(rtl.within(room).getByRole('button', { name: 'More actions' }));
  await rtl.within(room).findByText('Copy chat ID');
  assert.deepEqual(contactReads(), []);
  // The Unknown filter is decided by the address book, which this key cannot read. Compared as a boolean: a failing
  // assert.equal on a DOM node formats the whole jsdom tree and stalls the runner.
  assert.equal(filterPill(container, 'Unknown') === null, true, 'the Unknown filter was offered');
});

test('a key blocked from channels:read, status:read and status:send is offered only the Chats tab', async () => {
  const container = renderAs(['channels:read', 'status:read', 'status:send']);
  await open(container, 'Alice');
  assert.deepEqual(tabNames(container), ['Chats']);
});

test('an operator key blocked from status:read that may post is offered the Status tab with the compose button and reads no statuses', async () => {
  const container = renderAs(['channels:read', 'status:read']);
  await open(container, 'Alice');
  assert.deepEqual(tabNames(container), ['Chats', 'Status']);

  rtl.fireEvent.click(rtl.screen.getByRole('tab', { name: 'Status' }));
  assert.ok(
    await rtl.screen.findByRole('button', { name: 'Post a status' }),
    'compose button was not offered on the Status tab',
  );
  await rtl.screen.findByText('This key cannot read statuses. It can still post one.');
  assert.deepEqual(
    calls.filter(c => c === `GET /api/sessions/${SESSION.id}/status`),
    [],
    'status list was fetched despite status:read being denied',
  );
});

test('a viewer key blocked from status:read is not offered the Status tab', async () => {
  const container = renderAs(['channels:read', 'status:read'], 'viewer');
  await open(container, 'Alice');
  assert.deepEqual(tabNames(container), ['Chats']);
});

test('an operator key blocked from status:send but allowed status:read sees the Status tab without the compose button', async () => {
  const container = renderAs(['channels:read', 'status:send']);
  await open(container, 'Alice');
  assert.deepEqual(tabNames(container), ['Chats', 'Status']);

  rtl.fireEvent.click(rtl.screen.getByRole('tab', { name: 'Status' }));
  await rtl.within(container.querySelector('.chats-sidebar') as HTMLElement).findByText('Alice');
  assert.equal(
    rtl.screen.queryByRole('button', { name: 'Post a status' }) === null,
    true,
    'compose button was offered despite status:send being denied',
  );
});

test('a key blocked from search:read is offered neither message search', async () => {
  const container = renderAs(['search:read']);
  await open(container, 'Alice');
  assert.equal(rtl.screen.queryByRole('button', { name: 'Search messages' }) === null, true, 'the message search');
  assert.equal(rtl.screen.queryByRole('button', { name: 'Search in chat' }) === null, true, 'the in-chat search');
});

test('a key blocked from templates:read is not sent the template read when a chat opens', async () => {
  const container = renderAs(['templates:read']);
  const room = await open(container, 'Alice');
  // The composer, and its template read, mount with the room, before the thread answers.
  await rtl.within(room).findByText('hello from Alice');
  assert.deepEqual(
    calls.filter(c => c.includes('/templates')),
    [],
  );
});

function renderLiveAs(
  deniedPermissions: string[],
  engineType: 'baileys' | 'whatsapp-web.js' = 'whatsapp-web.js',
): { container: HTMLElement; setDenied: (next: string[]) => void } {
  denied = deniedPermissions;
  sessionStorage.setItem('openwa_user_role', 'operator');
  sessionStorage.setItem('openwa_engine_type', engineType);
  sessionStorage.setItem('openwa_api_key_id', 'key-1');
  if (deniedPermissions.length) sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(deniedPermissions));
  rows.set(ALICE.id, [stored(ALICE.id, 'wamid.a1', 'hello from Alice', 1_700_000_100)]);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  let updateDenied: (next: readonly string[]) => void = () => undefined;
  function RoleBridge() {
    updateDenied = useRole().setDeniedPermissions ?? (() => undefined);
    return createElement(Chats);
  }
  const { container } = rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(RoleBridge))),
    ),
  );
  return {
    container,
    setDenied: next => {
      denied = next;
      rtl.act(() => updateDenied(next));
    },
  };
}

test('revoking channels:read while viewing a channel disables channel messages and resets active channel and tab without a 403 refetch', async () => {
  const { container, setDenied } = renderLiveAs([], 'whatsapp-web.js');
  await rtl.screen.findByText('Alice');

  rtl.fireEvent.click(rtl.screen.getByRole('tab', { name: 'Channels' }));
  rtl.fireEvent.click(await rtl.screen.findByText('Release News'));
  await rtl.screen.findByText('Version 2 is out');
  assert.ok(container.querySelector('.channel-room'), 'channel room did not render');

  const callsBefore = calls.length;
  setDenied(['channels:read']);

  await rtl.waitFor(() => {
    assert.equal(
      container.querySelector('.channel-room') === null,
      true,
      'active channel pane stayed mounted after revocation',
    );
  });
  assert.deepEqual(tabNames(container), ['Chats', 'Status']);
  assert.equal(rtl.screen.getByRole('tab', { name: 'Chats' }).getAttribute('aria-selected'), 'true');

  // Window focus and query invalidation must not fire a 403 refetch against channel endpoints.
  window.dispatchEvent(new window.Event('focus'));
  await rtl.act(async () => {
    await queryClient!.invalidateQueries({ queryKey: ['channel-messages'] });
    await queryClient!.invalidateQueries({ queryKey: ['channels'] });
  });
  assert.deepEqual(
    calls.slice(callsBefore).filter(c => c.includes('/channels')),
    [],
    'revoked channels:read still triggered a channel request',
  );
});

test('useChannelMessages stays disabled when enabled is false even with sessionId and channelId set', async () => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient! }, children);
  const { result, rerender } = rtl.renderHook(
    ({ enabled }: { enabled: boolean }) => useChannelMessages(SESSION.id, 'news@newsletter', enabled),
    { initialProps: { enabled: true }, wrapper },
  );

  await rtl.waitFor(() => assert.equal(result.current.isSuccess, true));
  const callsBefore = calls.length;
  denied = ['channels:read'];
  rerender({ enabled: false });

  await rtl.act(async () => {
    await queryClient!.invalidateQueries({ queryKey: ['channel-messages'] });
  });
  assert.deepEqual(
    calls.slice(callsBefore).filter(c => c.includes('/channels/')),
    [],
    'disabled useChannelMessages still fired a request',
  );
});

test('a status posted while the statuses are first read is listed once that landed', async () => {
  let land = () => {};
  storyRead = new Promise(resolve => (land = resolve));
  const { container } = renderLiveAs([], 'whatsapp-web.js');
  await rtl.screen.findByText('Alice');
  rtl.fireEvent.click(rtl.screen.getByRole('tab', { name: 'Status' }));
  rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: 'Post a status' }));
  const dialog = await rtl.screen.findByRole('dialog');
  rtl.fireEvent.change(rtl.within(dialog).getByLabelText('Text'), { target: { value: 'Back soon' } });
  rtl.fireEvent.click(rtl.within(dialog).getByRole('button', { name: 'Post' }));
  await rtl.waitFor(() => assert.ok(rtl.screen.queryByRole('dialog') === null, 'the status was not posted'));

  land();
  const sidebar = container.querySelector('.chats-sidebar') as HTMLElement;
  await rtl.within(sidebar).findByText('My own');
});

test('revoking status:read while viewing a status clears the status pane, keeps the Status tab when status:send remains, and resets to Chats once status:send is also revoked without a 403 refetch', async () => {
  const { container, setDenied } = renderLiveAs([], 'whatsapp-web.js');
  await rtl.screen.findByText('Alice');

  rtl.fireEvent.click(rtl.screen.getByRole('tab', { name: 'Status' }));
  const sidebar = container.querySelector('.chats-sidebar') as HTMLElement;
  rtl.fireEvent.click(await rtl.within(sidebar).findByText('Alice'));
  await rtl.screen.findByText('Out of office');
  assert.ok(container.querySelector('.channel-room'), 'status room did not render');

  const callsBefore = calls.length;
  setDenied(['status:read']);

  await rtl.waitFor(() => {
    assert.equal(
      container.querySelector('.channel-room') === null,
      true,
      'active status pane stayed mounted after revocation',
    );
  });
  assert.deepEqual(tabNames(container), ['Chats', 'Channels', 'Status']);
  assert.equal(rtl.screen.getByRole('tab', { name: 'Status' }).getAttribute('aria-selected'), 'true');
  assert.ok(rtl.screen.getByRole('button', { name: 'Post a status' }));
  await rtl.screen.findByText('This key cannot read statuses. It can still post one.');

  window.dispatchEvent(new window.Event('focus'));
  await rtl.act(async () => {
    await queryClient!.invalidateQueries({ queryKey: ['contact-statuses'] });
  });
  assert.deepEqual(
    calls.slice(callsBefore).filter(c => c.includes('/status')),
    [],
    'revoked status:read still triggered a status request',
  );

  setDenied(['status:read', 'status:send']);
  await rtl.waitFor(() => {
    assert.deepEqual(tabNames(container), ['Chats', 'Channels']);
  });
  assert.equal(rtl.screen.getByRole('tab', { name: 'Chats' }).getAttribute('aria-selected'), 'true');
});

test('revoking search:read immediately unmounts open RoomSearch', async () => {
  const { container, setDenied } = renderLiveAs([], 'whatsapp-web.js');
  const room = await open(container, 'Alice');

  rtl.fireEvent.click(rtl.within(room).getByRole('button', { name: 'Search in chat' }));
  assert.ok(container.querySelector('.room-search'), 'RoomSearch did not mount');

  setDenied(['search:read']);

  await rtl.waitFor(() => {
    assert.equal(
      container.querySelector('.room-search') === null,
      true,
      'RoomSearch stayed mounted after search:read revocation',
    );
  });
  assert.equal(rtl.within(room).queryByRole('button', { name: 'Search in chat' }) === null, true);
});

test('revoking contacts:read resets Unknown filter, blocks avatar error refetch, and revoking status:send closes status compose modal', async () => {
  profilePictureUrl = 'https://cdn.example.test/alice.jpg';
  const { container, setDenied } = renderLiveAs([], 'whatsapp-web.js');
  const room = await open(container, 'Alice');

  // Switch filter to Unknown while contacts:read is granted.
  const unknownBtn = filterPill(container, 'Unknown');
  assert.ok(unknownBtn, 'Unknown filter pill did not render');
  rtl.fireEvent.click(unknownBtn);
  assert.equal(unknownBtn.getAttribute('aria-pressed'), 'true');

  // Wait for room avatar image to render from profilePictureUrl.
  const avatarImg = await rtl.waitFor(() => {
    const img = room.querySelector('.room-header img') as HTMLImageElement | null;
    assert.ok(img, 'room avatar image did not render');
    return img;
  });

  // Revoke contacts:read: Unknown filter resets to All, and avatar onError does NOT refetch profile-picture.
  const callsBefore = calls.length;
  setDenied(['contacts:read']);
  await rtl.waitFor(() => {
    assert.equal(filterPill(container, 'Unknown') === null, true);
    assert.equal(filterPill(container, 'All')?.getAttribute('aria-pressed'), 'true');
  });

  rtl.fireEvent.error(avatarImg);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(
    calls.slice(callsBefore).filter(c => c.includes('/contacts/')),
    [],
    'avatar error refetched contacts after contacts:read revocation',
  );

  // Open status compose modal on Status tab, then revoke status:send: compose modal closes immediately.
  setDenied([]);
  rtl.fireEvent.click(rtl.screen.getByRole('tab', { name: 'Status' }));
  rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: 'Post a status' }));
  assert.ok(await rtl.screen.findByRole('dialog'), 'status compose modal did not open');

  setDenied(['status:send']);
  await rtl.waitFor(() => {
    assert.equal(
      rtl.screen.queryByRole('dialog') === null,
      true,
      'status compose modal stayed open after status:send revocation',
    );
  });
});
