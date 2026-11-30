// New-message alerts on the Chats page, driven by real socket frames: off until the header's button turns them on
// for the session on screen, which is where notification permission is asked for; then one tone and one notification
// per new incoming message of a session that is on, including one not being viewed, and none for the account's own
// messages, a muted chat, the chat on screen while the page has the focus, a session that is off, or a frame
// delivered twice. A notification's click opens its chat, switching to that session when another is on screen.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Chat, Session } from '../services/api';
import { lastSocket, resetSocketDouble } from '../test-helpers/socket-io-double.ts';

const base = { status: 'ready' as const, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const SESSION_1: Session = { ...base, id: 'session-1', name: 'Main', phone: '15551234567' };
const SESSION_2: Session = { ...base, id: 'session-2', name: 'Second', phone: '15559876543' };
const ALICE: Chat = {
  id: '15550001111@c.us',
  name: 'Alice',
  isGroup: false,
  kind: 'individual',
  unreadCount: 0,
  timestamp: 1_700_000_000,
  lastMessage: 'hello from alice',
  archived: false,
  pinned: false,
  muted: false,
};
const CAROL: Chat = { ...ALICE, id: '15550002222@c.us', name: 'Carol', lastMessage: 'hello from carol' };
const MUTED: Chat = { ...ALICE, id: '15550003333@c.us', name: 'Dave', muted: true, muteExpiration: 0 };
// The second session lists a chat under Carol's id with another name: a notification of the first must not open it.
const CAROL_ELSEWHERE: Chat = { ...CAROL, name: 'Carol at work' };

const BUTTON = 'New message alerts for this session';
const INSECURE = 'Browser notifications need the dashboard over HTTPS or on localhost, so only the sound plays.';
const UNSUPPORTED = 'This browser cannot show notifications, so only the sound plays.';
const BLOCKED =
  "Notifications are blocked for this site, so only the sound plays. Allow them in the browser's site settings to see who wrote.";

/** A browser notification as the page made it. */
interface Shown {
  title: string;
  options: NotificationOptions;
  onclick: (() => void) | null;
  closed: boolean;
}
const shown: Shown[] = [];
const permissionAsks: string[] = [];
let permission: NotificationPermission = 'default';
let answer: NotificationPermission = 'granted';
const notes: number[] = [];

class FakeNotification {
  static get permission(): NotificationPermission {
    return permission;
  }
  static requestPermission(): Promise<NotificationPermission> {
    permissionAsks.push(permission);
    permission = answer;
    return Promise.resolve(answer);
  }
  readonly record: Shown;
  constructor(title: string, options: NotificationOptions) {
    this.record = { title, options, onclick: null, closed: false };
    shown.push(this.record);
  }
  set onclick(handler: () => void) {
    this.record.onclick = handler;
  }
  close(): void {
    this.record.closed = true;
  }
}

class FakeAudioContext {
  state = 'suspended';
  currentTime = 0;
  destination = {};
  resume(): Promise<void> {
    this.state = 'running';
    return Promise.resolve();
  }
  createGain() {
    return { connect() {}, gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} } };
  }
  createOscillator() {
    const note = { type: '', frequency: { value: 0 }, connect() {}, stop() {}, start: () => notes.push(1) };
    return note;
  }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

let rtl: typeof import('@testing-library/react');
let Chats: (typeof import('./Chats.tsx'))['Chats'];
let RoleProvider: (typeof import('../components/RoleProvider.tsx'))['RoleProvider'];
let ToastProvider: (typeof import('../components/Toast.tsx'))['ToastProvider'];
let resetAlertTone: () => void;
let client: QueryClient | undefined;
let pageHasFocus = true;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  Object.defineProperty(window, 'Notification', { configurable: true, writable: true, value: FakeNotification });
  Object.defineProperty(window, 'AudioContext', { configurable: true, writable: true, value: FakeAudioContext });
  Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => pageHasFocus });
  window.focus = () => undefined;
  Element.prototype.scrollIntoView = () => undefined;
  globalThis.fetch = ((input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    if (path === '/api/sessions') return Promise.resolve(json([SESSION_1, SESSION_2]));
    if (path.startsWith('/api/sessions/session-1/chats?')) return Promise.resolve(json([ALICE, CAROL, MUTED]));
    if (path.startsWith('/api/sessions/session-2/chats?')) return Promise.resolve(json([CAROL_ELSEWHERE]));
    if (path.includes('/contacts/profile-pictures')) return Promise.resolve(json({ pictures: {} }));
    if (/\/profile-picture$/.test(path)) return Promise.resolve(json({ url: null }));
    if (path.includes('/contacts/blocked')) return Promise.resolve(json([]));
    if (path.includes('/contacts?')) return Promise.resolve(json([]));
    if (path.includes('/messages?')) return Promise.resolve(json({ messages: [], total: 0 }));
    if (/\/messages\/[^/]+\/history/.test(path)) return Promise.resolve(json([]));
    if (/\/contacts\/[^/]+\/phone$/.test(path)) return Promise.resolve(json({ contactId: '', phone: null }));
    if (path.endsWith('/chats/read')) return Promise.resolve(json({ success: true }));
    return Promise.resolve(json({ message: `unstubbed ${path}` }, 404));
  }) as typeof fetch;
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  window.sessionStorage.setItem('openwa_engine_type', 'whatsapp-web.js');
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ Chats } = await import('./Chats.tsx'));
  ({ resetAlertTone } = await import('../utils/messageAlerts.ts'));
});

afterEach(async () => {
  rtl.cleanup();
  resetSocketDouble();
  await client?.cancelQueries();
  client?.clear();
  client = undefined;
  window.localStorage.clear();
  shown.length = 0;
  permissionAsks.length = 0;
  notes.length = 0;
  permission = 'default';
  answer = 'granted';
  pageHasFocus = true;
  resetAlertTone();
});

after(() => {
  window.sessionStorage.clear();
});

async function renderChats(): Promise<HTMLElement> {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const { container } = rtl.render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Chats))),
    ),
  );
  await rtl.screen.findByText('Carol', { selector: '.chat-item-name' });
  await rtl.waitFor(() => assert.ok(lastSocket()?.connected));
  return container;
}

let sequence = 0;
/** Delivers a message frame as the gateway pushes it, dated now unless told otherwise. */
function deliver(chatId: string, patch: Record<string, unknown> = {}, sessionId = SESSION_1.id): string {
  const id = (patch.id as string | undefined) ?? `wamid.alert-${++sequence}`;
  rtl.act(() => {
    lastSocket()?.receive('message', {
      type: 'event',
      timestamp: new Date().toISOString(),
      payload: {
        event: patch.fromMe ? 'message.sent' : 'message.received',
        sessionId,
        data: {
          id,
          chatId,
          from: chatId,
          to: 'me',
          body: 'are you there?',
          type: 'text',
          fromMe: false,
          timestamp: Math.floor(Date.now() / 1000),
          ...patch,
        },
      },
    });
  });
  return id;
}

/** Lets the alert's claim settle, then says what was shown. */
async function settled(): Promise<Shown[]> {
  await rtl.act(() => new Promise(resolve => setTimeout(resolve, 0)));
  return shown;
}

const alertsButton = () => rtl.screen.getByRole('button', { name: BUTTON });

async function turnOn(): Promise<void> {
  rtl.fireEvent.click(alertsButton());
  await rtl.waitFor(() => assert.equal(alertsButton().getAttribute('aria-pressed'), 'true'));
}

test('alerts are off until the header button turns them on, which is when permission is asked for', async () => {
  await renderChats();
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'false');
  deliver(CAROL.id);
  assert.equal((await settled()).length, 0, 'a message alerted with alerts off');
  assert.equal(notes.length, 0);
  assert.deepEqual(permissionAsks, [], 'permission was asked for without a press');

  await turnOn();
  assert.deepEqual(permissionAsks, ['default']);
  assert.equal(window.localStorage.getItem('openwa_message_alerts'), '["session-1"]');

  deliver(CAROL.id, { body: 'lunch at one?' });
  const [notice] = await settled();
  assert.equal(shown.length, 1);
  assert.equal(notice.title, 'Carol');
  assert.equal(notice.options.body, 'lunch at one?');
  assert.equal(notice.options.tag, `openwa:${SESSION_1.id}:${CAROL.id}`);
  assert.equal(notice.options.dir, 'auto');
  assert.ok(notes.length > 0, 'no tone was played');

  // Turned off again: nothing more, and the choice is forgotten.
  rtl.fireEvent.click(alertsButton());
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'false');
  assert.equal(window.localStorage.getItem('openwa_message_alerts'), null);
  deliver(CAROL.id);
  assert.equal((await settled()).length, 1);
});

test('the choice is kept in the browser, and a frame delivered twice alerts once', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'true');
  const id = deliver(ALICE.id, { type: 'image', body: '' });
  deliver(ALICE.id, { id, type: 'image', body: '' });
  const notices = await settled();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].options.body, 'Image');
  assert.deepEqual(permissionAsks, []);
});

test('own messages, a muted chat, a session that is off and an old message are not announced', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  deliver(CAROL.id, { fromMe: true });
  deliver(MUTED.id);
  deliver(CAROL.id, {}, SESSION_2.id);
  deliver(CAROL.id, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
  assert.equal((await settled()).length, 0);
  assert.equal(notes.length, 0);
});

test('a previous global on keeps every session on, and a message of another session that is on is announced', async () => {
  window.localStorage.setItem('openwa_message_alerts', 'on');
  permission = 'granted';
  const container = await renderChats();
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'true');
  const { within, fireEvent, screen } = rtl;
  fireEvent.click(container.querySelector('.session-switcher-btn') as HTMLElement);
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Second/ }));
  await screen.findByText('Carol at work', { selector: '.chat-item-name' });
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'true');
  fireEvent.click(container.querySelector('.session-switcher-btn') as HTMLElement);
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Main/ }));
  await screen.findByText('Alice', { selector: '.chat-item-name' });
  deliver(CAROL.id, { body: 'from the other line' }, SESSION_2.id);
  const [notice] = await settled();
  assert.equal(shown.length, 1);
  assert.equal(notice.title, 'Carol at work');
  assert.equal(notice.options.body, 'from the other line');
  assert.equal(notice.options.tag, `openwa:${SESSION_2.id}:${CAROL.id}`);
  assert.ok(notes.length > 0, 'no tone was played');
});

test('the bell is for the session on screen, and an enabled session still alerts after a switch', async () => {
  permission = 'granted';
  const container = await renderChats();
  await turnOn();
  assert.equal(window.localStorage.getItem('openwa_message_alerts'), '["session-1"]');

  const { within, fireEvent, screen } = rtl;
  fireEvent.click(container.querySelector('.session-switcher-btn') as HTMLElement);
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Second/ }));
  await screen.findByText('Carol at work', { selector: '.chat-item-name' });
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'false');

  const subscribed = (lastSocket()?.emitted ?? [])
    .map(entry => entry.args[0] as { type?: string; sessionId?: string; events?: string[] })
    .filter(
      frame =>
        frame?.type === 'subscribe' && frame.sessionId === SESSION_1.id && frame.events?.includes('message.received'),
    );
  assert.ok(subscribed.length > 0, 'the session left with alerts on was not subscribed for message.received');

  deliver(CAROL.id, { body: 'still watching the first line' }, SESSION_1.id);
  const [notice] = await settled();
  assert.equal(shown.length, 1);
  assert.equal(notice.title, 'Carol');
  assert.equal(notice.options.body, 'still watching the first line');
  deliver(CAROL.id, { body: 'second line is off' }, SESSION_2.id);
  assert.equal((await settled()).length, 1);
});

test('the open chat is announced only while the page does not have the focus', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  rtl.fireEvent.click(rtl.screen.getByText('Carol', { selector: '.chat-item-name' }).closest('[role="button"]')!);
  await rtl.screen.findByRole('heading', { name: 'Carol' });
  deliver(CAROL.id);
  assert.equal((await settled()).length, 0, 'the chat being read was announced');
  pageHasFocus = false;
  deliver(CAROL.id);
  assert.equal((await settled()).length, 1);
});

test('a notification click opens its chat, switching back when another session is on screen', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  const container = await renderChats();
  deliver(CAROL.id);
  const [toCarol] = await settled();
  rtl.act(() => toCarol.onclick?.());
  assert.equal(toCarol.closed, true);
  await rtl.screen.findByRole('heading', { name: 'Carol' });

  const { within, fireEvent, screen } = rtl;
  fireEvent.click(container.querySelector('.session-switcher-btn') as HTMLElement);
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Second/ }));
  await screen.findByText('Carol at work', { selector: '.chat-item-name' });
  rtl.act(() => toCarol.onclick?.());
  await screen.findByRole('heading', { name: 'Carol' });
  assert.equal(
    screen.queryByRole('heading', { name: 'Carol at work' }),
    null,
    'the same chat id of the session on screen opened',
  );
  assert.equal(screen.getByText('Carol', { selector: '.chat-item-name' }).textContent, 'Carol');
});

test('a site with notifications blocked keeps the tone and says why once, from the press', async () => {
  permission = 'denied';
  await renderChats();
  await turnOn();
  await rtl.screen.findByText(BLOCKED);
  assert.deepEqual(permissionAsks, [], 'a blocked permission was asked for again');
  deliver(CAROL.id);
  assert.equal((await settled()).length, 0);
  assert.ok(notes.length > 0, 'the tone did not play');
});

test('a refused request keeps the tone and says why', async () => {
  answer = 'denied';
  await renderChats();
  await turnOn();
  await rtl.screen.findByText(BLOCKED);
  assert.deepEqual(permissionAsks, ['default']);
});

test('over plain http on a LAN address the press says HTTPS is needed, asks for nothing and keeps the tone', async () => {
  // A dashboard opened at http://<lan-or-vpn-host>:2785: the browser keeps the Notification API from the page, or
  // denies it without asking, so neither "cannot show notifications" nor "blocked" would be true.
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
  permission = 'denied';
  try {
    await renderChats();
    await turnOn();
    await rtl.screen.findByText(INSECURE);
    assert.equal(rtl.screen.queryByText(BLOCKED), null);
    assert.equal(rtl.screen.queryByText(UNSUPPORTED), null);
    assert.deepEqual(permissionAsks, [], 'permission was asked for where the browser can only refuse it');
    deliver(CAROL.id);
    assert.equal((await settled()).length, 0);
    assert.ok(notes.length > 0, 'the tone did not play');
  } finally {
    delete (window as { isSecureContext?: boolean }).isSecureContext;
  }
});

test('a browser without notifications keeps the tone and says so from the press', async () => {
  const notification = Object.getOwnPropertyDescriptor(window, 'Notification')!;
  delete (window as { Notification?: unknown }).Notification;
  try {
    await renderChats();
    await turnOn();
    await rtl.screen.findByText(UNSUPPORTED);
    deliver(CAROL.id);
    await settled();
    assert.ok(notes.length > 0, 'the tone did not play');
  } finally {
    Object.defineProperty(window, 'Notification', notification);
  }
});

test('a browser that refuses to make a notification (Chrome on Android) still rings and keeps the page', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  class RefusedNotification extends FakeNotification {
    constructor(title: string, options: NotificationOptions) {
      super(title, options);
      throw new TypeError('Illegal constructor');
    }
  }
  Object.defineProperty(window, 'Notification', { configurable: true, writable: true, value: RefusedNotification });
  try {
    await renderChats();
    deliver(CAROL.id);
    await settled();
    assert.ok(notes.length > 0, 'the tone did not play');
    assert.ok(rtl.screen.getByText('Carol', { selector: '.chat-item-name' }));
  } finally {
    Object.defineProperty(window, 'Notification', { configurable: true, writable: true, value: FakeNotification });
  }
});

test('turning alerts on in another tab turns them on here', async () => {
  await renderChats();
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  rtl.act(() => {
    window.dispatchEvent(
      new window.StorageEvent('storage', { key: 'openwa_message_alerts', newValue: '["session-1"]' }),
    );
  });
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'true');
});

test('a previous global on in another tab turns them on here for the session on screen', async () => {
  await renderChats();
  window.localStorage.setItem('openwa_message_alerts', 'on');
  rtl.act(() => {
    window.dispatchEvent(new window.StorageEvent('storage', { key: 'openwa_message_alerts', newValue: 'on' }));
  });
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'true');
});
