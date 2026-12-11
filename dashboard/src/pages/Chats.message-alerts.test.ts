// New-message alerts on the Chats page, driven by real socket frames: off until the header's button turns them on
// for the session on screen, which is where notification permission is asked for; then one tone and one notification
// per new incoming message of a session that is on, including one not being viewed, and none for the account's own
// messages, a muted chat, the chat on screen while this or another tab has the focus, a session that is off, or a
// frame delivered twice. A notification's click opens its chat, switching to that session when another is on screen,
// and a message deleted for everyone takes its notification back.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach, after, type TestContext } from 'node:test';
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
  get tag(): string {
    return this.record.options.tag ?? '';
  }
  close(): void {
    this.record.closed = true;
  }
}

class FakeAudioContext {
  static resumes = 0;
  // Safari starts audio only from a press itself: asked outside one, the context stays suspended.
  static stuck = false;
  state = 'suspended';
  currentTime = 0;
  destination = {};
  resume(): Promise<void> {
    FakeAudioContext.resumes += 1;
    if (FakeAudioContext.stuck) return new Promise(() => undefined);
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

// What each session's chat list answers; a test can hold it back or fail it.
const defaultChatLists = (): Record<string, () => Promise<Response>> => ({
  'session-1': () => Promise.resolve(json([ALICE, CAROL, MUTED])),
  'session-2': () => Promise.resolve(json([CAROL_ELSEWHERE])),
});
let chatLists = defaultChatLists();
// Answers for other paths a test drives (a row action), by exact path.
let routes: Record<string, () => Promise<Response>> = {};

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
    if (routes[path]) return routes[path]();
    if (path === '/api/sessions') return Promise.resolve(json([SESSION_1, SESSION_2]));
    const list = /^\/api\/sessions\/([^/]+)\/chats\?/.exec(path);
    if (list) return chatLists[list[1]]?.() ?? Promise.resolve(json([]));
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
  chatLists = defaultChatLists();
  routes = {};
  window.sessionStorage.removeItem('openwa_denied_permissions');
  delete (navigator as { locks?: unknown }).locks;
  delete (navigator as { userActivation?: unknown }).userActivation;
  FakeAudioContext.resumes = 0;
  FakeAudioContext.stuck = false;
  resetAlertTone();
});

after(() => {
  window.sessionStorage.clear();
});

async function renderChats({ socket = true } = {}): Promise<HTMLElement> {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const { container } = rtl.render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Chats))),
    ),
  );
  await rtl.screen.findByText('Carol', { selector: '.chat-item-name' });
  if (socket) await rtl.waitFor(() => assert.ok(lastSocket()?.connected));
  return container;
}

/** The subscribe and unsubscribe frames the page sent, from the `from`-th frame of the socket on. */
type Frame = { type?: string; sessionId?: string; events?: string[] };
const frames = (from = 0): Frame[] =>
  (lastSocket()?.emitted ?? [])
    .slice(from)
    .filter(entry => entry.event === 'message')
    .map(entry => entry.args[0] as Frame);
const emittedCount = () => lastSocket()?.emitted.length ?? 0;
const joinedFor = (sessionId: string, event: string) =>
  frames().some(f => f.type === 'subscribe' && f.sessionId === sessionId && f.events?.includes(event));

async function switchTo(container: HTMLElement, option: RegExp, firstRow: string): Promise<void> {
  const { within, fireEvent, screen } = rtl;
  fireEvent.click(container.querySelector('.session-switcher-btn') as HTMLElement);
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: option }));
  await screen.findByText(firstRow, { selector: '.chat-item-name' });
}

/** Delivers a deletion for everyone; whatsapp-web.js names the notice in `id` and the deleted message in `revokedId`. */
function revoke(id: string, chatId: string, sessionId = SESSION_1.id, revokedId = id): void {
  rtl.act(() => {
    lastSocket()?.receive('message', {
      type: 'event',
      timestamp: new Date().toISOString(),
      payload: {
        event: 'message.revoked',
        sessionId,
        data: { id, revokedId, chatId, from: chatId, to: 'me', body: '', type: 'revoked' },
      },
    });
  });
}

/** Delivers a chat's mute and archive state as the gateway pushes it after a change made anywhere. */
function chatUpdate(
  chatId: string,
  state: { muted: boolean; muteExpiration?: number; archived: boolean; changedAt?: number },
  sessionId = SESSION_1.id,
): void {
  rtl.act(() => {
    lastSocket()?.receive('message', {
      type: 'event',
      timestamp: new Date().toISOString(),
      payload: { event: 'chat.update', sessionId, data: { chatId, ...state } },
    });
  });
}

// Timers of exactly `ms` are held back, to be fired by hand; every other timer keeps the real clock.
function holdTimers(t: TestContext, ms: number): Array<() => void> {
  const fire: Array<() => void> = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((callback: () => void, delay?: number, ...args: unknown[]) => {
    if (delay === ms) {
      fire.push(callback);
      return { unref: () => undefined } as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout);
  return fire;
}

/** The Web Locks API of one browser, shared with its other tabs through `held`. */
function installLocks() {
  const held: Array<{ name: string; mode: string }> = [];
  const locks = {
    request(
      name: string,
      options: { mode?: string; ifAvailable?: boolean },
      callback: (lock: object | null) => unknown,
    ) {
      if (options.ifAvailable && held.some(lock => lock.name === name)) return Promise.resolve(callback(null));
      const lock = { name, mode: options.mode ?? 'exclusive' };
      held.push(lock);
      return Promise.resolve(callback(lock)).finally(() => held.splice(held.indexOf(lock), 1));
    },
    query: () => Promise.resolve({ held: held.slice(), pending: [] }),
  };
  Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
  return held;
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
  // A later message of the chat replaces this one and is announced again, not swapped in silently.
  assert.equal((notice.options as { renotify?: boolean }).renotify, true);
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

test('a session with alerts on that is not on screen is joined, and its message is announced with its own chat name', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'false');
  await rtl.waitFor(() =>
    assert.ok(joinedFor(SESSION_2.id, 'message.received') && joinedFor(SESSION_2.id, 'message.revoked')),
  );
  deliver(CAROL.id, { body: 'from the other line' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  assert.equal(shown[0].title, 'Carol at work');
  assert.equal(shown[0].options.body, 'from the other line');
  assert.equal(shown[0].options.tag, `openwa:${SESSION_2.id}:${CAROL.id}`);
  assert.ok(notes.length > 0, 'no tone was played');
  deliver(CAROL.id, { body: 'the line on screen is off' });
  assert.equal((await settled()).length, 1);
});

test('the bell is for the session on screen, and an enabled session still alerts after a switch', async () => {
  permission = 'granted';
  const container = await renderChats();
  await turnOn();
  assert.equal(window.localStorage.getItem('openwa_message_alerts'), '["session-1"]');

  const before = emittedCount();
  await switchTo(container, /Second/, 'Carol at work');
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'false');

  // The session left gives up only the rooms its alerts do not use: leaving them all would miss its new messages until
  // it was joined again.
  const left = frames(before).filter(frame => frame.sessionId === SESSION_1.id && frame.type === 'unsubscribe');
  assert.equal(left.length, 1, 'the session left kept every room');
  assert.deepEqual(
    [...(left[0].events ?? [])].sort(),
    ['message.ack', 'message.edited', 'message.reaction', 'message.sent', 'status.received'],
    'the session left with alerts on gave up the rooms of its alerts',
  );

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
  assert.ok(
    !screen.queryByRole('heading', { name: 'Carol at work' }),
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
    assert.ok(!rtl.screen.queryByText(BLOCKED), 'the press said notifications are blocked');
    assert.ok(!rtl.screen.queryByText(UNSUPPORTED), 'the press said the browser cannot show notifications');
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

test('a key that follows each session on its own keeps the status feed of a session alerting off screen', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1","session-2"]');
  permission = 'granted';
  const container = await renderChats();
  rtl.act(() =>
    lastSocket()?.receive('message', {
      type: 'error',
      code: 'FORBIDDEN_SESSION',
      message: 'Scoped keys cannot join *',
    }),
  );
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'session.status')));
  const start = emittedCount();

  // The bell of the session on screen, and a switch, leave the rooms of a session that stays on alone.
  rtl.fireEvent.click(alertsButton());
  assert.equal(alertsButton().getAttribute('aria-pressed'), 'false');
  await switchTo(container, /Second/, 'Carol at work');
  await switchTo(container, /Main/, 'Alice');
  await settled();
  const second = () => frames(start).filter(frame => frame.sessionId === SESSION_2.id);
  // Every time all of the second session's rooms are left, its status feed is joined again after.
  second().forEach((frame, i) => {
    if (frame.type !== 'unsubscribe' || frame.events) return;
    assert.ok(
      second()
        .slice(i + 1)
        .some(next => next.type === 'subscribe' && next.events?.includes('session.status')),
      'leaving the session dropped its status feed',
    );
  });
  const unsubscribes = second().filter(frame => frame.type === 'unsubscribe');
  assert.equal(unsubscribes.length, 1, 'a session that stayed on was left for the bell or a switch it was not part of');
  // The switch away from it gave up only rooms its alerts do not use, and kept its status feed.
  assert.ok(unsubscribes[0].events && !unsubscribes[0].events.includes('message.received'));
  assert.ok(!unsubscribes[0].events.includes('session.status'));

  // Turned off in another tab, it gives up the rooms of its alerts only, and its status feed is never left.
  const offAt = emittedCount();
  window.localStorage.removeItem('openwa_message_alerts');
  rtl.act(() => {
    window.dispatchEvent(new window.StorageEvent('storage', { key: 'openwa_message_alerts', newValue: null }));
  });
  await settled();
  const after = frames(offAt).filter(frame => frame.sessionId === SESSION_2.id);
  assert.deepEqual(
    after.map(frame => frame.type),
    ['unsubscribe'],
    'a session turned off was not left, or its status feed was left and joined again',
  );
  assert.deepEqual([...(after[0].events ?? [])].sort(), ['chat.update', 'message.received', 'message.revoked']);
});

test('a key that cannot read messages has no bell and joins no session for alerts', async () => {
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['messages:read']));
  window.localStorage.setItem('openwa_message_alerts', '["session-1","session-2"]');
  permission = 'granted';
  await renderChats();
  assert.ok(!rtl.screen.queryByRole('button', { name: BUTTON }), 'the bell was offered');
  await settled();
  assert.equal(joinedFor(SESSION_2.id, 'message.received'), false);
  deliver(CAROL.id, {}, SESSION_2.id);
  deliver(CAROL.id);
  assert.equal((await settled()).length, 0);
});

test('a key that cannot read events has no bell', async () => {
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['events:read']));
  await renderChats({ socket: false });
  assert.ok(!rtl.screen.queryByRole('button', { name: BUTTON }), 'the bell was offered');
});

test('the gateway dates a frame, so a browser clock that is off neither silences a new message nor rings an old one', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  const realNow = Date.now();
  const realDateNow = Date.now;
  try {
    // Six minutes fast: a message sent just now is still new.
    Date.now = () => realNow + 6 * 60_000;
    deliver(CAROL.id, { timestamp: Math.floor(realNow / 1000) });
    // Six minutes slow: a message the gateway relays six minutes after it was sent is old.
    Date.now = () => realNow - 6 * 60_000;
    deliver(ALICE.id, { timestamp: Math.floor(realNow / 1000) - 6 * 60 });
  } finally {
    Date.now = realDateNow;
  }
  assert.deepEqual(
    (await settled()).map(notice => notice.title),
    ['Carol'],
  );
});

test('messages whose id could not be read are each announced', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  deliver(CAROL.id, { id: '', body: 'first' });
  deliver(ALICE.id, { id: '', body: 'second' });
  assert.deepEqual(
    (await settled()).map(notice => notice.options.body),
    ['first', 'second'],
  );
});

test('a chat another tab of this browser shows with the focus is not announced here, and this tab holds the one it shows', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  const held = installLocks();
  held.push({ name: `openwa-attended:${SESSION_1.id}:${CAROL.id}`, mode: 'shared' });
  await renderChats();
  pageHasFocus = false;
  deliver(CAROL.id, { body: 'read in the other tab' });
  deliver(ALICE.id, { body: 'not open anywhere' });
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  await settled();
  assert.deepEqual(
    shown.map(notice => notice.options.body),
    ['not open anywhere'],
  );

  pageHasFocus = true;
  rtl.fireEvent.click(rtl.screen.getByText('Alice', { selector: '.chat-item-name' }).closest('[role="button"]')!);
  await rtl.screen.findByRole('heading', { name: 'Alice' });
  const mine = `openwa-attended:${SESSION_1.id}:${ALICE.id}`;
  await rtl.waitFor(() => assert.ok(held.some(lock => lock.name === mine && lock.mode === 'shared')));
  pageHasFocus = false;
  rtl.act(() => {
    window.dispatchEvent(new window.Event('blur'));
  });
  await rtl.waitFor(() =>
    assert.equal(
      held.some(lock => lock.name === mine),
      false,
      'the lock outlived the focus',
    ),
  );
});

test('a chat the list on screen does not have yet is judged once the reload the page runs for it lands', async () => {
  const NEWCOMER: Chat = { ...ALICE, id: '15550004444@c.us', name: 'Erin' };
  const QUIET: Chat = { ...MUTED, id: '15550005555@c.us', name: 'Frank' };
  let rows = [ALICE, CAROL, MUTED];
  chatLists['session-1'] = () => Promise.resolve(json(rows));
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  rows = [QUIET, NEWCOMER, ALICE, CAROL, MUTED];
  deliver(QUIET.id, { body: 'muted from the phone' });
  deliver(NEWCOMER.id, { body: 'first message' });
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  await settled();
  assert.deepEqual(
    shown.map(notice => [notice.title, notice.options.body]),
    [['Erin', 'first message']],
  );
});

test('a session alerting off screen whose list failed loads it again for a chat it lacks, and a muted chat stays silent', async () => {
  const MUTED_ELSEWHERE: Chat = { ...MUTED, name: 'Dave at work' };
  let failing = true;
  chatLists['session-2'] = () =>
    Promise.resolve(failing ? json({ message: 'engine busy' }, 500) : json([CAROL_ELSEWHERE, MUTED_ELSEWHERE]));
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'message.received')));
  await settled();
  failing = false;
  deliver(MUTED.id, { body: 'muted there' }, SESSION_2.id);
  deliver(CAROL.id, { body: 'not muted there' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  await settled();
  assert.deepEqual(
    shown.map(notice => [notice.title, notice.options.body]),
    [['Carol at work', 'not muted there']],
  );
});

test('an alert waits for a chat list only so long: a list that never answers still lets the message ring', async t => {
  chatLists['session-2'] = () => new Promise<Response>(() => undefined);
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'message.received')));
  const waits = holdTimers(t, 8_000);
  deliver(CAROL.id, { body: 'anyone?' }, SESSION_2.id);
  await settled();
  t.mock.restoreAll();
  assert.equal(shown.length, 0, 'the alert did not wait for the list');
  assert.equal(waits.length, 1, 'the wait for the list had no limit');
  rtl.act(() => waits[0]());
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  assert.equal(shown[0].options.body, 'anyone?');
});

test('a message deleted for everyone takes its notification back, also in a session not on screen', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1","session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'message.revoked')));
  const here = deliver(CAROL.id, { body: 'oops' });
  const there = deliver(CAROL.id, { body: 'oops there' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(shown.length, 2));
  revoke(here, CAROL.id);
  revoke('wamid.revoke-notice', CAROL.id, SESSION_2.id, there);
  assert.deepEqual(
    shown.map(notice => notice.closed),
    [true, true],
  );
});

// Chromium knows a notification by its tag, so closing one a later message of the chat replaced closes the later one.
// What the browser does is not modeled here: the page must not close a replaced notification at all.
test('a message deleted after a later one of its chat leaves the later notification up, wherever it shows', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  const held = installLocks();
  await renderChats();
  deliver(CAROL.id, { id: 'wamid.first', body: 'first' });
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  deliver(CAROL.id, { id: 'wamid.second', body: 'second' });
  await rtl.waitFor(() => assert.equal(shown.length, 2));
  revoke('wamid.first', CAROL.id);
  assert.equal(shown[0].closed, false, 'the notification the second message replaced was closed');
  revoke('wamid.second', CAROL.id);
  assert.equal(shown[1].closed, true);

  // Another tab shows the next message of the chat: this tab's older notification is replaced all the same.
  deliver(CAROL.id, { id: 'wamid.third', body: 'third' });
  await rtl.waitFor(() => assert.equal(shown.length, 3));
  held.push({ name: `openwa-message-alert:${SESSION_1.id}\u0000wamid.fourth`, mode: 'exclusive' });
  deliver(CAROL.id, { id: 'wamid.fourth', body: 'fourth' });
  await settled();
  assert.equal(shown.length, 3);
  revoke('wamid.third', CAROL.id);
  assert.equal(shown[2].closed, false, "the notification replaced by another tab's was closed");
});

test('a notification clicked while its session loads is dropped once another session is picked', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  const container = await renderChats();
  await switchTo(container, /Second/, 'Carol at work');
  deliver(CAROL.id, {}, SESSION_1.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  let land: (response: Response) => void = () => undefined;
  chatLists['session-1'] = () =>
    new Promise<Response>(resolve => {
      land = resolve;
    });
  rtl.act(() => shown[0].onclick?.());
  await rtl.waitFor(() =>
    assert.equal(container.querySelector('.session-switcher-btn .session-name')?.textContent, SESSION_1.name),
  );
  await switchTo(container, /Second/, 'Carol at work');
  land(json([ALICE, CAROL, MUTED]));
  chatLists = defaultChatLists();
  await switchTo(container, /Main/, 'Alice');
  await settled();
  assert.ok(!rtl.screen.queryByRole('heading', { name: 'Carol' }), 'the click left behind opened its chat');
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

/** A response the test lets land when it chooses. */
function heldBack(): { promise: Promise<Response>; land: (response: Response) => void } {
  let land: (response: Response) => void = () => undefined;
  const promise = new Promise<Response>(resolve => {
    land = resolve;
  });
  return { promise, land };
}

const TOO_MANY =
  'Some live updates and alerts are missing: this connection follows too many sessions. Turn off alerts for other sessions, or reduce the number of sessions.';

test('a message deleted for everyone before its alert goes out is not announced', async () => {
  // Off screen, a chat the list lacks waits for the list to load; a deletion meanwhile must not ring with its text.
  const NEWCOMER = '15550004444@c.us';
  const walk = heldBack();
  let calls = 0;
  chatLists['session-2'] = () => (++calls === 1 ? Promise.resolve(json([CAROL_ELSEWHERE])) : walk.promise);
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'message.revoked')));
  await settled();
  const id = deliver(NEWCOMER, { body: 'sent to the wrong chat' }, SESSION_2.id);
  revoke(id, NEWCOMER, SESSION_2.id);
  walk.land(json([CAROL_ELSEWHERE]));
  await settled();
  await settled();
  assert.equal(shown.length, 0, 'a message deleted while it waited for the list was announced');
  assert.equal(notes.length, 0);

  // Deleted while this tab claims it from the others' copies: the same.
  installLocks();
  const next = deliver(CAROL.id, { body: 'also a mistake' }, SESSION_2.id);
  revoke(next, CAROL.id, SESSION_2.id);
  await settled();
  assert.equal(shown.length, 0, 'a message deleted during the claim was announced');
  assert.equal(notes.length, 0);
});

test('a tab that lost the notification to another still rings, and one nobody has used leaves the tone to another', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  const held = installLocks();
  await renderChats();
  // Another tab showed the notification, and may not be allowed to play sound: this one rings.
  held.push({ name: `openwa-message-alert:${SESSION_1.id}\u0000wamid.taken`, mode: 'exclusive' });
  deliver(CAROL.id, { id: 'wamid.taken' });
  await settled();
  assert.equal(shown.length, 0, 'two tabs showed the notification');
  assert.ok(notes.length > 0, 'the tone went with the notification to a tab that may not play it');

  // This tab, untouched since it loaded, cannot play sound: it shows the notification and leaves the tone free.
  notes.length = 0;
  resetAlertTone();
  Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { hasBeenActive: false } });
  deliver(ALICE.id, { id: 'wamid.quiet' });
  await settled();
  assert.equal(shown.length, 1);
  assert.equal(notes.length, 0);
  assert.ok(
    !held.some(lock => lock.name === `openwa-message-tone:${SESSION_1.id}\u0000wamid.quiet`),
    'a tab that cannot ring took the tone from the others',
  );
});

test('a used tab whose audio will not start outside a press leaves the tone to another, and still notifies', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  const held = installLocks();
  await renderChats();
  // Clicked before the alerts were turned on in another tab, so no press here started the audio.
  Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { hasBeenActive: true } });
  FakeAudioContext.stuck = true;
  deliver(ALICE.id, { id: 'wamid.stuck' });
  await settled();
  assert.equal(shown.length, 1, 'the notification waited for the audio to start');
  await new Promise(resolve => setTimeout(resolve, 300));
  await settled();
  assert.equal(notes.length, 0);
  assert.ok(
    !held.some(lock => lock.name === `openwa-message-tone:${SESSION_1.id}\u0000wamid.stuck`),
    'a tab whose audio would not start took the tone from the others',
  );
});

test('a page whose alerts are on without a press here lets the tone play from the first press or key', async () => {
  await renderChats();
  rtl.fireEvent.pointerUp(document.body);
  assert.equal(FakeAudioContext.resumes, 0, 'audio was started with every alert off');
  // Turned on in another tab, or kept from an earlier visit: no press here started the audio.
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  rtl.act(() => {
    window.dispatchEvent(
      new window.StorageEvent('storage', { key: 'openwa_message_alerts', newValue: '["session-1"]' }),
    );
  });
  rtl.fireEvent.pointerUp(document.body);
  assert.equal(FakeAudioContext.resumes, 1, 'a press did not start the audio');
  rtl.fireEvent.keyDown(document.body, { key: 'a' });
  assert.equal(FakeAudioContext.resumes, 1, 'audio already playing was started again');
});

test('a connection that follows too many sessions is told so, once', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  await renderChats();
  const refuse = () =>
    rtl.act(() =>
      lastSocket()?.receive('message', {
        type: 'error',
        code: 'TOO_MANY_SUBSCRIPTIONS',
        message: 'A connection may hold at most 4096 subscriptions; unsubscribe first',
      }),
    );
  refuse();
  await rtl.screen.findByText(TOO_MANY);
  refuse();
  await settled();
  assert.equal(rtl.screen.getAllByText(TOO_MANY).length, 1);
});

test('an alert still waiting when the page is left is dropped', async () => {
  const walk = heldBack();
  let calls = 0;
  chatLists['session-2'] = () => (++calls === 1 ? Promise.resolve(json([CAROL_ELSEWHERE])) : walk.promise);
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'message.received')));
  await settled();
  deliver('15550004444@c.us', { body: 'after you left' }, SESSION_2.id);
  rtl.cleanup();
  walk.land(json([CAROL_ELSEWHERE]));
  await settled();
  await settled();
  assert.equal(shown.length, 0, 'a message rang after the page was left');
  assert.equal(notes.length, 0);
});

test('a chat the list on screen lacks rings as soon as the reload for it fails', async t => {
  let failing = false;
  chatLists['session-1'] = () =>
    Promise.resolve(failing ? json({ message: 'engine busy' }, 500) : json([ALICE, CAROL, MUTED]));
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  failing = true;
  const waits = holdTimers(t, 8_000);
  deliver('15550004444@c.us', { body: 'new here' });
  await rtl.waitFor(() => assert.equal(shown.length, 1, 'the alert waited out its limit for a reload that failed'), {
    timeout: 3_000,
  });
  t.mock.restoreAll();
  assert.equal(waits.length, 1);
});

test('a contact saved in a session left before the save answered titles its alerts there', async () => {
  const save = heldBack();
  routes[`/api/sessions/${SESSION_1.id}/contacts/${encodeURIComponent(CAROL.id)}`] = () => save.promise;
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  const container = await renderChats();
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Actions for Carol' }));
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Save contact' }));
  const dialog = await rtl.screen.findByRole('dialog');
  rtl.fireEvent.change(rtl.within(dialog).getByLabelText('First name'), { target: { value: 'Caroline' } });
  rtl.fireEvent.click(dialog.querySelector('.modal-footer button:last-child') as HTMLElement);
  await switchTo(container, /Second/, 'Carol at work');
  save.land(json({ success: true }));
  await settled();
  deliver(CAROL.id, { body: 'saved over there' }, SESSION_1.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  assert.equal(shown[0].title, 'Caroline', 'the alert kept the name from before the save');
});

test('a chat archived in a session left before the archive answered stays silent there', async () => {
  const archive = heldBack();
  routes[`/api/sessions/${SESSION_1.id}/chats/archive`] = () => archive.promise;
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  const container = await renderChats();
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Actions for Carol' }));
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Archive chat' }));
  await switchTo(container, /Second/, 'Carol at work');
  archive.land(json({ success: true }));
  await settled();
  deliver(CAROL.id, { body: 'archived over there' }, SESSION_1.id);
  deliver(ALICE.id, { body: 'not archived' }, SESSION_1.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  await settled();
  assert.deepEqual(
    shown.map(notice => notice.options.body),
    ['not archived'],
  );
});

test('a list loaded for a session alerting off screen before a visit does not undo what the visit changed', async () => {
  const walk = heldBack();
  let calls = 0;
  chatLists['session-2'] = () => (++calls === 1 ? walk.promise : Promise.resolve(json([CAROL_ELSEWHERE])));
  routes[`/api/sessions/${SESSION_2.id}/chats/archive`] = () => Promise.resolve(json({ success: true }));
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  const container = await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'message.received')));
  await switchTo(container, /Second/, 'Carol at work');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Actions for Carol at work' }));
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Archive chat' }));
  await rtl.screen.findByText('Chat archived');
  await switchTo(container, /Main/, 'Alice');
  walk.land(json([CAROL_ELSEWHERE]));
  await settled();
  deliver(CAROL.id, { body: 'archived on the visit' }, SESSION_2.id);
  await settled();
  await settled();
  assert.equal(shown.length, 0, 'a list loaded before the visit brought the archived chat back');
});

test('a list loaded for a session alerting off screen before a visit gives way to the list the visit loaded', async () => {
  const walk = heldBack();
  let calls = 0;
  // Muted on the phone while the first list was out, with no frame for it: the visit's own list says so.
  chatLists['session-2'] = () =>
    ++calls === 1 ? walk.promise : Promise.resolve(json([{ ...CAROL_ELSEWHERE, muted: true, muteExpiration: 0 }]));
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  const container = await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'message.received')));
  await switchTo(container, /Second/, 'Carol at work');
  await switchTo(container, /Main/, 'Alice');
  walk.land(json([CAROL_ELSEWHERE]));
  await settled();
  deliver(CAROL.id, { body: 'muted before the visit' }, SESSION_2.id);
  await settled();
  await settled();
  assert.equal(shown.length, 0, 'a list read before the visit replaced the one the visit loaded');
});

test('a chat archived or muted in another tab of this browser stays silent here, and a change here is told to them', async () => {
  routes[`/api/sessions/${SESSION_1.id}/chats/archive`] = () => Promise.resolve(json({ success: true }));
  window.localStorage.setItem('openwa_message_alerts', '["session-1","session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'message.received')));
  await settled();
  const channel = new BroadcastChannel('openwa-chat-flags');
  const heard: unknown[] = [];
  channel.onmessage = event => heard.push(event.data);
  try {
    channel.postMessage({ sessionId: SESSION_2.id, chatId: CAROL.id, patch: { muted: true, muteExpiration: 0 } });
    channel.postMessage({ sessionId: SESSION_1.id, chatId: MUTED.id, patch: { muted: false } });
    await settled();
    deliver(CAROL.id, { body: 'muted in the other tab' }, SESSION_2.id);
    deliver(MUTED.id, { body: 'unmuted in the other tab' });
    await rtl.waitFor(() => assert.equal(shown.length, 1));
    await settled();
    assert.deepEqual(
      shown.map(notice => notice.options.body),
      ['unmuted in the other tab'],
    );

    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Actions for Alice' }));
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Archive chat' }));
    await rtl.waitFor(() => assert.equal(heard.length, 1));
    const { since, ...told } = heard[0] as { since?: number };
    assert.deepEqual(told, { sessionId: SESSION_1.id, chatId: ALICE.id, patch: { archived: true } });
    assert.equal(typeof since, 'number', 'the answer does not say when it was asked for');
  } finally {
    channel.close();
  }
});

test('a chat list older than ten minutes is loaded again before a message is judged by it', async () => {
  let rows1: Chat[] = [ALICE, CAROL, MUTED];
  let rows2: Chat[] = [CAROL_ELSEWHERE];
  let loads1 = 0;
  chatLists['session-1'] = () => {
    loads1 += 1;
    return Promise.resolve(json(rows1));
  };
  chatLists['session-2'] = () => Promise.resolve(json(rows2));
  window.localStorage.setItem('openwa_message_alerts', '["session-1","session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'message.received')));
  await settled();
  // A list loaded just now is trusted.
  const before = loads1;
  deliver(ALICE.id, { body: 'fresh list' });
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  assert.equal(loads1, before, 'a list loaded just now was loaded again');
  shown.length = 0;

  // Archived and muted on the phone, which tells the page nothing, some time ago. Nine minutes on, the list is still
  // trusted: each load of it walks the whole list.
  rows1 = [ALICE, { ...CAROL, archived: true }, MUTED];
  rows2 = [{ ...CAROL_ELSEWHERE, muted: true, muteExpiration: 0 }];
  const realDateNow = Date.now;
  Date.now = () => realDateNow() + 9 * 60_000;
  try {
    deliver(ALICE.id, { body: 'nine minutes on' });
    await rtl.waitFor(() => assert.equal(shown.length, 1));
    await settled();
  } finally {
    Date.now = realDateNow;
  }
  assert.equal(loads1, before, 'a list nine minutes old was loaded again');
  shown.length = 0;
  Date.now = () => realDateNow() + 10 * 60_000 + 1_000;
  try {
    deliver(CAROL.id, { body: 'archived on the phone' });
    deliver(CAROL.id, { body: 'muted on the phone' }, SESSION_2.id);
    deliver(ALICE.id, { body: 'still on' });
    await rtl.waitFor(() => assert.equal(shown.length, 1));
    await settled();
  } finally {
    Date.now = realDateNow;
  }
  assert.deepEqual(
    shown.map(notice => notice.options.body),
    ['still on'],
  );
});

test('after a reconnect a session alerting off screen is joined again', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'message.received')));
  rtl.act(() => lastSocket()?.receive('disconnect', 'transport close'));
  const start = emittedCount();
  rtl.act(() => lastSocket()?.receive('connect'));
  await rtl.waitFor(() =>
    assert.ok(
      frames(start).some(
        frame =>
          frame.type === 'subscribe' && frame.sessionId === SESSION_2.id && frame.events?.includes('message.received'),
      ),
      'a session alerting off screen was not joined again after a reconnect',
    ),
  );
  deliver(CAROL.id, { body: 'after the gap' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));
});

test('a change answered while the next session loads, with the rows left on screen, is kept for the session left', async () => {
  const archive = heldBack();
  const nextList = heldBack();
  routes[`/api/sessions/${SESSION_1.id}/chats/archive`] = () => archive.promise;
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  const container = await renderChats();
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Actions for Carol' }));
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Archive chat' }));
  chatLists['session-2'] = () => nextList.promise;
  const { within, fireEvent, screen } = rtl;
  fireEvent.click(container.querySelector('.session-switcher-btn') as HTMLElement);
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Second/ }));
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_1.id, 'message.received')));
  archive.land(json({ success: true }));
  await settled();
  // The page still holds the first session's rows; a frame of the session picked changes them, and that change must not
  // hand them over as the first session's list again.
  deliver(ALICE.id, { body: 'to the session picked' }, SESSION_2.id);
  await settled();
  deliver(CAROL.id, { body: 'archived while the next list loaded' }, SESSION_1.id);
  deliver(ALICE.id, { body: 'not archived' }, SESSION_1.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  await settled();
  assert.deepEqual(
    shown.map(notice => notice.options.body),
    ['not archived'],
  );
  nextList.land(json([CAROL_ELSEWHERE]));
  await screen.findByText('Carol at work', { selector: '.chat-item-name' });
});

test('a chat muted or unmuted elsewhere while the session picked loads its list decides the next alert', async () => {
  const nextList = heldBack();
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  const container = await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'chat.update')));
  await settled();
  // The alerts loaded the second session's list; the page picks it and its own list is on the way.
  chatLists['session-2'] = () => nextList.promise;
  const { within, fireEvent, screen } = rtl;
  fireEvent.click(container.querySelector('.session-switcher-btn') as HTMLElement);
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Second/ }));
  await rtl.waitFor(() => assert.match(container.querySelector('.session-switcher-btn')?.textContent ?? '', /Second/));

  // The rows on screen are still the first session's, so the change belongs to the list kept for the session picked.
  chatUpdate(CAROL_ELSEWHERE.id, { muted: true, muteExpiration: 0, archived: false }, SESSION_2.id);
  deliver(CAROL_ELSEWHERE.id, { body: 'muted while the list loaded' }, SESSION_2.id);
  await settled();
  assert.equal(shown.length, 0, 'a chat muted while the list loaded rang');
  chatUpdate(CAROL_ELSEWHERE.id, { muted: false, archived: false }, SESSION_2.id);
  deliver(CAROL_ELSEWHERE.id, { body: 'unmuted while the list loaded' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  await settled();
  assert.deepEqual(
    shown.map(notice => notice.options.body),
    ['unmuted while the list loaded'],
  );
  nextList.land(json([CAROL_ELSEWHERE]));
  await screen.findByText('Carol at work', { selector: '.chat-item-name' });
});

test('a chat muted for the session picked while its list loads does not mute the same contact of the session left', async () => {
  // Both accounts talk to Carol, under the same id. The first session's rows stay on screen until the second one's land.
  const nextList = heldBack();
  const backList = heldBack();
  window.localStorage.setItem('openwa_message_alerts', '["session-1","session-2"]');
  permission = 'granted';
  const container = await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'chat.update')));
  await settled();
  const { within, fireEvent, screen } = rtl;
  const pick = async (option: RegExp, label: RegExp) => {
    fireEvent.click(container.querySelector('.session-switcher-btn') as HTMLElement);
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: option }));
    await rtl.waitFor(() => assert.match(container.querySelector('.session-switcher-btn')?.textContent ?? '', label));
  };
  chatLists['session-2'] = () => nextList.promise;
  await pick(/Second/, /Second/);
  chatUpdate(CAROL_ELSEWHERE.id, { muted: true, muteExpiration: 0, archived: false }, SESSION_2.id);

  // Back on the first session, whose own list is on the way: the rows it left are its own again, as they were.
  chatLists['session-1'] = () => backList.promise;
  await pick(/Main/, /Main/);
  deliver(CAROL.id, { body: 'to the first session again' }, SESSION_1.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  await settled();
  assert.deepEqual(
    shown.map(notice => notice.options.body),
    ['to the first session again'],
  );
  backList.land(json([ALICE, CAROL, MUTED]));
  await screen.findByText('Carol', { selector: '.chat-item-name' });
  assert.equal(screen.queryAllByRole('img', { name: 'Muted' }).length, 1, 'only Dave is muted in the first session');
  nextList.land(json([CAROL_ELSEWHERE]));
});

test('a chat.update stamped before one already applied to the chat changes nothing', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  chatUpdate(CAROL.id, { muted: true, muteExpiration: 0, archived: false, changedAt: 1_786_000_000_002 });
  // The unmute before it, delivered late, and a repeat of the mute.
  chatUpdate(CAROL.id, { muted: false, archived: false, changedAt: 1_786_000_000_001 });
  chatUpdate(CAROL.id, { muted: false, archived: false, changedAt: 1_786_000_000_002 });
  deliver(CAROL.id, { body: 'muted by the newest update' });
  deliver(ALICE.id, { body: 'still on' });
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  await settled();
  assert.deepEqual(
    shown.map(notice => notice.options.body),
    ['still on'],
  );
});

test('an archive or mute answered after a newer change of the chat arrived from elsewhere does not undo it', async () => {
  const archive = heldBack();
  routes[`/api/sessions/${SESSION_1.id}/chats/archive`] = () => archive.promise;
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  const channel = new BroadcastChannel('openwa-chat-flags');
  const heard: unknown[] = [];
  channel.onmessage = event => heard.push(event.data);
  try {
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Actions for Carol' }));
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Archive chat' }));
    // The archive lands on the engine and is reported, then the chat is unarchived on the phone, before the answer.
    chatUpdate(CAROL.id, { muted: false, archived: true, changedAt: 1_786_000_000_001 });
    chatUpdate(CAROL.id, { muted: false, archived: false, changedAt: 1_786_000_000_002 });
    archive.land(json({ success: true }));
    await rtl.screen.findByText('Chat archived');
    deliver(CAROL.id, { body: 'unarchived on the phone' });
    await rtl.waitFor(() => assert.equal(shown.length, 1, 'the late answer archived the chat again'));
    await settled();
    assert.deepEqual(heard, [], 'the late answer was told to the other tabs');

    // The same for a mute: unmuted on the phone while the mute's answer was out.
    const mute = heldBack();
    routes[`/api/sessions/${SESSION_1.id}/chats/mute`] = () => mute.promise;
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Actions for Carol' }));
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Mute notifications' }));
    const dialog = await rtl.screen.findByRole('dialog');
    rtl.fireEvent.click(rtl.within(dialog).getByLabelText('Always'));
    rtl.fireEvent.click(rtl.within(dialog).getByRole('button', { name: 'Mute notifications' }));
    chatUpdate(CAROL.id, { muted: true, muteExpiration: 0, archived: false, changedAt: 1_786_000_000_003 });
    chatUpdate(CAROL.id, { muted: false, archived: false, changedAt: 1_786_000_000_004 });
    mute.land(json({ success: true }));
    await settled();
    await settled();
    deliver(CAROL.id, { body: 'unmuted on the phone' });
    await rtl.waitFor(() => assert.equal(shown.length, 2, 'the late answer muted the chat again'));
    await settled();
    assert.deepEqual(heard, [], 'the late answer was told to the other tabs');
  } finally {
    channel.close();
  }
});

test('a chat muted, archived or unmuted elsewhere decides the next alert at once, with no reload', async () => {
  let loads1 = 0;
  let loads2 = 0;
  chatLists['session-1'] = () => {
    loads1 += 1;
    return Promise.resolve(json([ALICE, CAROL, MUTED]));
  };
  chatLists['session-2'] = () => {
    loads2 += 1;
    return Promise.resolve(json([CAROL_ELSEWHERE]));
  };
  window.localStorage.setItem('openwa_message_alerts', '["session-1","session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.ok(joinedFor(SESSION_2.id, 'chat.update')));
  assert.ok(joinedFor(SESSION_1.id, 'chat.update'), 'the session on screen does not follow its chats');
  await rtl.waitFor(() => assert.equal(loads2, 1));
  await settled();
  const onScreenLoads = loads1;

  // Off screen: muted on the phone, then unmuted.
  chatUpdate(CAROL_ELSEWHERE.id, { muted: true, muteExpiration: 0, archived: false }, SESSION_2.id);
  deliver(CAROL_ELSEWHERE.id, { body: 'muted elsewhere' }, SESSION_2.id);
  await settled();
  assert.equal(shown.length, 0);
  chatUpdate(CAROL_ELSEWHERE.id, { muted: false, archived: false }, SESSION_2.id);
  deliver(CAROL_ELSEWHERE.id, { body: 'unmuted elsewhere' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));

  // On screen: Carol archived elsewhere, and Dave, muted in the list, unmuted.
  chatUpdate(CAROL.id, { muted: false, archived: true });
  chatUpdate(MUTED.id, { muted: false, archived: false });
  deliver(CAROL.id, { body: 'archived elsewhere' });
  deliver(MUTED.id, { body: 'unmuted on the phone' });
  await rtl.waitFor(() => assert.equal(shown.length, 2));
  await settled();
  assert.deepEqual(
    shown.map(notice => notice.options.body),
    ['unmuted elsewhere', 'unmuted on the phone'],
  );
  assert.equal(loads2, 1, 'the list of the session off screen was loaded again');
  assert.equal(loads1, onScreenLoads, 'the list on screen was loaded again');
});

test('a change to a chat the list holds under no such id has the list loaded again before the next message', async () => {
  let loads2 = 0;
  let rows2: Chat[] = [CAROL_ELSEWHERE];
  chatLists['session-2'] = () => {
    loads2 += 1;
    return Promise.resolve(json(rows2));
  };
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.equal(loads2, 1));
  await settled();
  // The list holds the chat under its phone number; the change names it by another id.
  rows2 = [{ ...CAROL_ELSEWHERE, muted: true, muteExpiration: 0 }];
  chatUpdate('99990002222@lid', { muted: true, muteExpiration: 0, archived: false }, SESSION_2.id);
  deliver(CAROL_ELSEWHERE.id, { body: 'muted under another id' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(loads2, 2));
  await settled();
  assert.equal(shown.length, 0);
});

/** Holds back each walk of the second session's chat list; `walks` are the walks asked for, in order. */
function holdSecondSessionWalks(): Array<ReturnType<typeof heldBack>> {
  const walks: Array<ReturnType<typeof heldBack>> = [];
  chatLists['session-2'] = () => {
    const walk = heldBack();
    walks.push(walk);
    return walk.promise;
  };
  return walks;
}

test('a chat unmuted elsewhere while the first list of a session alerting off screen loads rings', async () => {
  const walks = holdSecondSessionWalks();
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.equal(walks.length, 1));
  // Unmuted on the phone while the list is out; the list answers with what it read before.
  chatUpdate(CAROL.id, { muted: false, archived: false }, SESSION_2.id);
  walks[0].land(json([{ ...CAROL_ELSEWHERE, muted: true, muteExpiration: 0 }]));
  await settled();
  deliver(CAROL.id, { body: 'unmuted while the list loaded' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1, 'a chat unmuted while the list loaded stayed silent'));
  assert.equal(walks.length, 1, 'the list was walked again');
});

test('a chat muted or archived elsewhere or in another tab while the first list of a session alerting off screen loads stays silent', async () => {
  const DAVE_THERE: Chat = { ...MUTED, name: 'Dave at work', muted: false, muteExpiration: undefined };
  const ALICE_THERE: Chat = { ...ALICE, name: 'Alice at work' };
  const walks = holdSecondSessionWalks();
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.equal(walks.length, 1));
  const channel = new BroadcastChannel('openwa-chat-flags');
  try {
    chatUpdate(CAROL.id, { muted: true, muteExpiration: 0, archived: false }, SESSION_2.id);
    channel.postMessage({ sessionId: SESSION_2.id, chatId: DAVE_THERE.id, patch: { archived: true } });
    await settled();
    walks[0].land(json([CAROL_ELSEWHERE, DAVE_THERE, ALICE_THERE]));
    await settled();
    deliver(CAROL.id, { body: 'muted while the list loaded' }, SESSION_2.id);
    deliver(DAVE_THERE.id, { body: 'archived in the other tab' }, SESSION_2.id);
    deliver(ALICE.id, { body: 'still on' }, SESSION_2.id);
    await rtl.waitFor(() => assert.equal(shown.length, 1));
    await settled();
    assert.deepEqual(
      shown.map(notice => notice.options.body),
      ['still on'],
    );
  } finally {
    channel.close();
  }
});

test('a list loaded for a chat the kept list lacks is kept when another chat changes while it loads', async () => {
  const QUIET: Chat = { ...MUTED, id: '15550005555@c.us', name: 'Frank at work' };
  const walks = holdSecondSessionWalks();
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.equal(walks.length, 1));
  walks[0].land(json([CAROL_ELSEWHERE]));
  await settled();
  // A chat the list lacks, muted on the phone, writes; while its list loads, Carol is archived on the phone.
  deliver(QUIET.id, { body: 'muted from the start' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(walks.length, 2));
  chatUpdate(CAROL.id, { muted: false, archived: true }, SESSION_2.id);
  walks[1].land(json([QUIET, CAROL_ELSEWHERE]));
  await settled();
  await settled();
  deliver(CAROL.id, { body: 'archived while the list loaded' }, SESSION_2.id);
  await settled();
  assert.equal(shown.length, 0, 'a list loaded for a muted chat was dropped for a change to another');
  assert.equal(walks.length, 2);
});

test('a change to a chat the first list holds under no such id, made while it loads, has it loaded again', async () => {
  const walks = holdSecondSessionWalks();
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.equal(walks.length, 1));
  chatUpdate('99990002222@lid', { muted: true, muteExpiration: 0, archived: false }, SESSION_2.id);
  walks[0].land(json([CAROL_ELSEWHERE]));
  await settled();
  deliver(CAROL.id, { body: 'muted under another id' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(walks.length, 2, 'a list read before the change was trusted'));
  walks[1].land(json([{ ...CAROL_ELSEWHERE, muted: true, muteExpiration: 0 }]));
  await settled();
  await settled();
  assert.equal(shown.length, 0);
});

// A chat the lists hold under another id (its phone), named here by its privacy id.
const UNLISTED = '39900313309999@lid';

/** Runs `deliverNext` with the browser clock `ms` ahead. */
function later<T>(ms: number, deliverNext: () => T): T {
  const realDateNow = Date.now;
  Date.now = () => realDateNow() + ms;
  try {
    return deliverNext();
  } finally {
    Date.now = realDateNow;
  }
}

test('messages in a chat the list of a session alerting off screen lacks walk the list at most once a minute', async () => {
  let loads2 = 0;
  chatLists['session-2'] = () => {
    loads2 += 1;
    return Promise.resolve(json([CAROL_ELSEWHERE]));
  };
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.equal(loads2, 1));
  await settled();
  for (let sent = 1; sent <= 5; sent += 1) {
    deliver(UNLISTED, { body: `message ${sent}` }, SESSION_2.id);
    await rtl.waitFor(() => assert.equal(shown.length, sent));
  }
  assert.equal(loads2, 2, 'each message in a chat the list lacks walked the list again');
  later(30_000, () => deliver(UNLISTED, { body: 'half a minute on' }, SESSION_2.id));
  await rtl.waitFor(() => assert.equal(shown.length, 6));
  assert.equal(loads2, 2, 'the list was walked again within the minute');
  later(61_000, () => deliver(UNLISTED, { body: 'a minute on' }, SESSION_2.id));
  await rtl.waitFor(() => assert.equal(shown.length, 7));
  await rtl.waitFor(() => assert.equal(loads2, 3, 'the list was not walked again after a minute'));
});

test('messages in a chat the list on screen lacks walk it once, and none for a minute after a walk failed', async () => {
  let loads1 = 0;
  let failing = false;
  chatLists['session-1'] = () => {
    loads1 += 1;
    return Promise.resolve(failing ? json({ message: 'engine busy' }, 500) : json([ALICE, CAROL, MUTED]));
  };
  await renderChats();
  await settled();
  const before = loads1;
  for (let sent = 1; sent <= 5; sent += 1) {
    deliver(UNLISTED, { body: `message ${sent}` });
    await settled();
    await settled();
  }
  assert.equal(loads1, before + 1, 'each message in a chat the list lacks walked the list again');

  failing = true;
  deliver('15550004444@c.us', { body: 'a new chat' });
  await rtl.waitFor(() => assert.equal(loads1, before + 2));
  await settled();
  for (let sent = 1; sent <= 3; sent += 1) {
    deliver('15550004444@c.us', { body: `again ${sent}` });
    await settled();
    await settled();
  }
  assert.equal(loads1, before + 2, 'a message walked the list again right after a walk failed');
  later(61_000, () => deliver('15550004444@c.us', { body: 'a minute on' }));
  await rtl.waitFor(() => assert.equal(loads1, before + 3));
});

test('after a walk of the list of a session alerting off screen fails, messages are judged by the list in hand for a minute', async () => {
  let loads2 = 0;
  let failing = false;
  chatLists['session-2'] = () => {
    loads2 += 1;
    return Promise.resolve(
      failing ? json({ message: 'engine busy' }, 500) : json([CAROL_ELSEWHERE, { ...MUTED, name: 'Dave at work' }]),
    );
  };
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.equal(loads2, 1));
  await settled();
  failing = true;
  deliver('15550004444@c.us', { body: 'the walk fails' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(shown.length, 1));
  assert.equal(loads2, 2);
  deliver('15550005555@c.us', { body: 'another new chat' }, SESSION_2.id);
  deliver(MUTED.id, { body: 'muted in the list in hand' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(shown.length, 2));
  await settled();
  assert.equal(loads2, 2, 'a message walked the list again right after a walk failed');
  assert.deepEqual(
    shown.map(notice => notice.options.body),
    ['the walk fails', 'another new chat'],
  );
  later(61_000, () => deliver('15550005555@c.us', { body: 'a minute on' }, SESSION_2.id));
  await rtl.waitFor(() => assert.equal(loads2, 3));
});

/** What the unread badge on a chat's row says, or null when it shows none. */
const unreadBadge = (name: string): string | null =>
  rtl.screen
    .getByText(name, { selector: '.chat-item-name' })
    .closest('[role="button"]')
    ?.querySelector('.chat-unread-badge')?.textContent ?? null;

const openChat = async (name: string) => {
  rtl.fireEvent.click(rtl.screen.getByText(name, { selector: '.chat-item-name' }).closest('[role="button"]')!);
  await rtl.screen.findByRole('heading', { name });
  await settled();
};

test('a message in the chat on screen, read with the focus, loads no list however old, and shows no badge', async () => {
  let loads1 = 0;
  let rows1: Chat[] = [ALICE, CAROL, MUTED];
  chatLists['session-1'] = () => {
    loads1 += 1;
    return Promise.resolve(json(rows1));
  };
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  await openChat('Carol');
  const before = loads1;
  // The gateway counts the message unread until the page's read of it lands.
  rows1 = [ALICE, { ...CAROL, unreadCount: 1 }, MUTED];
  const realDateNow = Date.now;
  Date.now = () => realDateNow() + 11 * 60_000;
  try {
    deliver(CAROL.id, { body: 'read as it comes' });
    await settled();
  } finally {
    Date.now = realDateNow;
  }
  assert.equal(shown.length, 0, 'the chat being read was announced');
  assert.equal(loads1, before, 'the list was loaded again for a message that could not alert');
  assert.equal(unreadBadge('Carol'), null, 'the chat on screen showed an unread count');
});

test('a flag change that lands while a list is loading does not bring back a read made before it', async () => {
  const NEWCOMER: Chat = { ...ALICE, id: '15550004444@c.us', name: 'Erin' };
  let rows: Chat[] = [ALICE, { ...CAROL, unreadCount: 2 }, MUTED];
  let hold: ReturnType<typeof heldBack> | null = null;
  chatLists['session-1'] = () => (hold ? hold.promise : Promise.resolve(json(rows)));
  await renderChats();
  // Carol is read on opening and the page remembers it, then another chat is opened and a new message for Carol counts.
  await openChat('Carol');
  await openChat('Alice');
  deliver(CAROL.id, { body: 'a new message' });
  await rtl.waitFor(() => assert.equal(unreadBadge('Carol'), '1'));
  // A list is loading (a message for a chat it lacks) when Carol is muted on the phone.
  hold = heldBack();
  rows = [NEWCOMER, ALICE, { ...CAROL, unreadCount: 1, muted: true, muteExpiration: 0 }, MUTED];
  deliver(NEWCOMER.id, { body: 'a new chat' });
  await settled();
  chatUpdate(CAROL.id, { muted: true, muteExpiration: 0, archived: false });
  hold.land(json(rows));
  await rtl.screen.findByText('Erin', { selector: '.chat-item-name' });
  assert.equal(unreadBadge('Carol'), '1', 'the read made before the new message was held over the list');
});

test('a list on screen asked for before a change to a chat it holds under another id is loaded again for the next message', async () => {
  const walks: Array<ReturnType<typeof heldBack>> = [];
  let loads1 = 0;
  chatLists['session-1'] = () => {
    loads1 += 1;
    if (loads1 === 1) return Promise.resolve(json([ALICE, CAROL, MUTED]));
    const walk = heldBack();
    walks.push(walk);
    return walk.promise;
  };
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  await settled();
  deliver(UNLISTED, { body: 'from a chat the list lacks' });
  await rtl.waitFor(() => assert.equal(walks.length, 1));
  // While that load is out, a mute names a listed chat by another id.
  chatUpdate('99990002222@lid', { muted: true, muteExpiration: 0, archived: false });
  walks[0].land(json([ALICE, CAROL, MUTED]));
  await settled();
  deliver(CAROL.id, { body: 'after the change' });
  await rtl.waitFor(() => assert.equal(walks.length, 2, 'the list read before the change was trusted'));
});

test('a change to a chat the list holds under another id has it loaded again within a minute of a failed load', async () => {
  let loads2 = 0;
  let failing = false;
  chatLists['session-2'] = () => {
    loads2 += 1;
    return Promise.resolve(failing ? json({ message: 'engine busy' }, 500) : json([CAROL_ELSEWHERE]));
  };
  window.localStorage.setItem('openwa_message_alerts', '["session-2"]');
  permission = 'granted';
  await renderChats();
  await rtl.waitFor(() => assert.equal(loads2, 1));
  await settled();
  failing = true;
  deliver(UNLISTED, { body: 'a load that fails' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(loads2, 2));
  await settled();
  failing = false;
  chatUpdate('99990002222@lid', { muted: true, muteExpiration: 0, archived: false }, SESSION_2.id);
  deliver(CAROL_ELSEWHERE.id, { body: 'after the change' }, SESSION_2.id);
  await rtl.waitFor(() => assert.equal(loads2, 3, 'the failed load held back the one the change asks for'));
});

test('a mute another tab asked for before a change that arrived here changes nothing here', async () => {
  window.localStorage.setItem('openwa_message_alerts', '["session-1"]');
  permission = 'granted';
  await renderChats();
  await settled();
  const channel = new BroadcastChannel('openwa-chat-flags');
  try {
    const askedAt = Date.now() - 1_000;
    chatUpdate(CAROL.id, { muted: false, archived: false });
    const patch = { muted: true, muteExpiration: 0 };
    channel.postMessage({ sessionId: SESSION_1.id, chatId: CAROL.id, patch, since: askedAt });
    await settled();
    deliver(CAROL.id, { body: 'still unmuted' });
    await rtl.waitFor(() => assert.equal(shown.length, 1, "the other tab's older answer muted the chat"));
    // One asked for after the change arrived applies.
    channel.postMessage({ sessionId: SESSION_1.id, chatId: CAROL.id, patch, since: Date.now() + 1_000 });
    await settled();
    deliver(CAROL.id, { body: 'muted by the other tab' });
    await settled();
    assert.equal(shown.length, 1);
  } finally {
    channel.close();
  }
});
