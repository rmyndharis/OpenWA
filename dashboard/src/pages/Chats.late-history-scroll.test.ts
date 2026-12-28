// A chat opened while WhatsApp Web refuses its history shows the messages the gateway stored, and the ones only WhatsApp
// Web holds land above them once it answers. The reader is at the newest message, and stays there.
//
// jsdom has no layout, so the thread is modelled from the document: 100px for every message in it, in a box of 400px.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider, type Query } from '@tanstack/react-query';
import type { Chat, ChatMessage, Session } from '../services/api';
import { holdConnect, lastSocket, resetSocketDouble } from '../test-helpers/socket-io-double.ts';

const SESSION: Session = {
  id: 'session-1',
  name: 'Main',
  status: 'ready',
  phone: '15551234567',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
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
/** The id WhatsApp keeps Alice's chat by. */
const ALICE_LID = '262813461250071@lid';
const AT = 1_700_000_000;
const storedRow = (n: number): ChatMessage => ({
  id: `db-${n}`,
  waMessageId: `wamid.${n}`,
  chatId: ALICE.id,
  from: ALICE.id,
  to: 'me',
  body: `stored ${n}`,
  type: 'text',
  direction: 'incoming',
  status: 'delivered',
  timestamp: AT + n,
  createdAt: new Date((AT + n) * 1000).toISOString(),
});
const HISTORY = Array.from({ length: 30 }, (_, n) => ({
  id: `old.${n}`,
  chatId: ALICE.id,
  from: ALICE.id,
  to: 'me',
  body: `older ${n}`,
  type: 'text',
  timestamp: AT - 1000 + n,
  fromMe: false,
}));

const ROW_HEIGHT = 100;
const BOX_HEIGHT = 400;
const isThread = (el: Element) => el.classList.contains('room-messages');
const rowsOf = (el: Element) => [...el.children].filter(child => child.hasAttribute('data-scroll-anchor'));
const rowCount = (el: Element) => rowsOf(el).length;
const heightOf = (el: Element) => Math.max(BOX_HEIGHT, rowCount(el) * ROW_HEIGHT);
const maxTop = (el: Element) => heightOf(el) - BOX_HEIGHT;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

/** What the history is refused with, until it is answered, and whether it is answered at all. */
let refusal: object | null = null;
let held = false;
/** How many messages the gateway has stored. */
let storedCount = 10;
/** What the account sent after them, newest first. */
let sent: ChatMessage[] = [];
/** The older pages asked for and not answered yet, for a test that answers them itself. */
let olderPages: Array<() => void> | null = null;
let rtl: typeof import('@testing-library/react');
let Chats: (typeof import('./Chats.tsx'))['Chats'];
let RoleProvider: (typeof import('../components/RoleProvider.tsx'))['RoleProvider'];
let ToastProvider: (typeof import('../components/Toast.tsx'))['ToastProvider'];
let client: QueryClient | undefined;
const queries = new Set<Query>();
const tops = new WeakMap<Element, number>();
let boxOf: () => DOMRect;
const every = globalThis.setInterval;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  boxOf = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const thread = this.closest('.room-messages');
    if (!thread) return boxOf.call(this);
    const n = rowsOf(thread).indexOf(this);
    return n === -1
      ? new DOMRect(0, 0, 0, BOX_HEIGHT)
      : new DOMRect(0, n * ROW_HEIGHT - thread.scrollTop, 0, ROW_HEIGHT);
  };
  const inherited = (key: 'scrollHeight' | 'clientHeight' | 'scrollTop') =>
    Object.getOwnPropertyDescriptor(Element.prototype, key) as PropertyDescriptor;
  const measured = (key: 'scrollHeight' | 'clientHeight', of: (el: Element) => number) => ({
    configurable: true,
    get(this: Element) {
      return isThread(this) ? of(this) : inherited(key).get!.call(this);
    },
  });
  Object.defineProperties(window.HTMLDivElement.prototype, {
    scrollHeight: measured('scrollHeight', heightOf),
    clientHeight: measured('clientHeight', () => BOX_HEIGHT),
    scrollTop: {
      configurable: true,
      get(this: Element) {
        return isThread(this) ? Math.min(tops.get(this) ?? 0, maxTop(this)) : inherited('scrollTop').get!.call(this);
      },
      set(this: Element, value: number) {
        if (isThread(this)) tops.set(this, Math.max(0, Math.min(value, maxTop(this))));
        else inherited('scrollTop').set!.call(this, value);
      },
    },
  });
  // The five seconds between two asks for the history pass at once.
  globalThis.setInterval = ((run: () => void, ms?: number) => every(run, ms === 5_000 ? 5 : ms)) as typeof setInterval;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    if (path === '/api/sessions') return Promise.resolve(json([SESSION]));
    if (/\/chats\?/.test(path)) return Promise.resolve(json([ALICE]));
    if (path.includes('/contacts/profile-pictures')) return Promise.resolve(json({ pictures: {} }));
    if (/\/profile-picture$/.test(path)) return Promise.resolve(json({ url: null }));
    if (/\/contacts\/[^/]+\/phone$/.test(path)) {
      return Promise.resolve(json({ contactId: ALICE_LID, phone: '15550001111' }));
    }
    if (path.includes('/contacts')) return Promise.resolve(json([]));
    if (path.includes('/templates')) return Promise.resolve(json([]));
    if (/\/messages\/[^/]+\/history/.test(path)) {
      if (held) return new Promise(() => undefined);
      // It takes a moment, as over a network: the page shows that it asks before the answer is there.
      const answer = refusal ? json(refusal, 409) : json(HISTORY);
      return new Promise(resolve => setTimeout(() => resolve(answer), 10));
    }
    if (path.includes('/messages?')) {
      const query = new URL(path, 'http://localhost').searchParams;
      const offset = Number(query.get('offset') ?? '0');
      const rows = [...sent, ...Array.from({ length: storedCount }, (_, n) => storedRow(storedCount - 1 - n))];
      const page = json({ messages: rows.slice(offset, offset + Number(query.get('limit'))), total: rows.length });
      if (offset === 0) return Promise.resolve(page);
      return new Promise(resolve => {
        if (olderPages) olderPages.push(() => resolve(page));
        else setTimeout(() => resolve(page), 10);
      });
    }
    if (path.endsWith('/chats/read')) return Promise.resolve(json({ success: true }));
    if (init?.method === 'DELETE' && /\/chats\/[^/]+\/messages$/.test(path)) {
      storedCount = 2; // what came since
      return Promise.resolve(json({ success: true }));
    }
    return Promise.resolve(json({ message: `unstubbed ${path}` }, 404));
  }) as typeof fetch;
  window.sessionStorage.setItem('openwa_engine_type', 'whatsapp-web.js');
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ Chats } = await import('./Chats.tsx'));
});

afterEach(async () => {
  await rtl.waitFor(() => assert.equal(client?.isFetching() ?? 0, 0));
  rtl.cleanup();
  resetSocketDouble();
  await client?.cancelQueries();
  client?.clear();
  for (const query of queries) query.destroy();
  queries.clear();
  client = undefined;
  held = false;
  refusal = null;
  storedCount = 10;
  sent = [];
  olderPages = null;
});

after(() => {
  for (const key of ['scrollHeight', 'clientHeight', 'scrollTop'] as const) {
    delete (window.HTMLDivElement.prototype as unknown as Record<string, unknown>)[key];
  }
  Element.prototype.getBoundingClientRect = boxOf;
  globalThis.setInterval = every;
  window.sessionStorage.clear();
});

const showPage = (cache: QueryClient) =>
  rtl.render(
    createElement(
      QueryClientProvider,
      { client: cache },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Chats))),
    ),
  );

/** The nth message of Alice that comes while the page is open. */
function receive(n: number, chatId = ALICE.id): void {
  const socket = lastSocket();
  assert.ok(socket);
  const timestamp = AT + 60 * n;
  rtl.act(() =>
    socket.receive('message', {
      type: 'event',
      timestamp: new Date(timestamp * 1000).toISOString(),
      payload: {
        event: 'message.received',
        sessionId: SESSION.id,
        data: {
          id: `wamid.live${n}`,
          chatId,
          from: chatId,
          to: 'me',
          body: `news ${n} from alice`,
          type: 'text',
          fromMe: false,
          timestamp,
        },
      },
    }),
  );
}

/** Picks the chat in the list, and waits for as many rows as it should have. */
async function pickAlice(rows: number): Promise<HTMLDivElement> {
  const { screen, fireEvent, waitFor } = rtl;
  const listed = (await screen.findByText('Alice', { selector: '.chat-item-name' })).closest('[role="button"]');
  fireEvent.click(listed as HTMLElement);
  return waitFor(() => {
    const el = document.querySelector('.room-messages') as HTMLDivElement;
    assert.equal(rowCount(el), rows);
    return el;
  });
}

/** Opens the page and the chat in it. */
async function openAlice(rows: number): Promise<{ cache: QueryClient; thread: HTMLDivElement }> {
  const { fireEvent } = rtl;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } });
  client = cache;
  cache.getQueryCache().subscribe(event => {
    if (event.type === 'added') queries.add(event.query);
  });
  showPage(cache);
  const thread = await pickAlice(rows);
  fireEvent.scroll(thread); // the event of the write that opened it at its newest message
  assert.equal(thread.scrollTop, maxTop(thread));
  return { cache, thread };
}

for (const [what, first, again] of [
  ['its history lands after a page reload', { code: 'ENGINE_PAGE_RELOADING' }, async () => {}],
  // As a reconnect of the dashboard's socket has it. The session was not ready yet when the chat was opened.
  ['a refresh brings its history', { message: 'not ready' }, of => of.invalidateQueries({ queryKey: ['messages'] })],
] satisfies Array<[string, object, (of: QueryClient) => Promise<void>]>) {
  test(`a chat at its newest message stays there as ${what}, and follows the next message`, async () => {
    const { fireEvent, waitFor } = rtl;
    refusal = first;
    const { cache, thread } = await openAlice(10);

    refusal = null;
    void again(cache);
    await waitFor(() => assert.equal(rowCount(thread), 40));
    assert.equal(thread.scrollTop, maxTop(thread), 'the reader was left among the older messages');
    fireEvent.scroll(thread);

    receive(1);
    await waitFor(() => assert.equal(rowCount(thread), 41));
    assert.equal(thread.scrollTop, maxTop(thread), 'the next message was not followed');
  });
}

test('a reader further back stays where they are as the room goes on under the lid the answer names', async () => {
  const { fireEvent, waitFor } = rtl;
  refusal = { message: 'not ready' }; // what the gateway stored is all there is
  storedCount = 30;
  const { cache, thread } = await openAlice(30);
  thread.scrollTop = 550;
  fireEvent.scroll(thread);

  receive(1, ALICE_LID);
  await waitFor(() => {
    const read = cache.getQueryState(['messages', SESSION.id, ALICE_LID]);
    assert.ok(read && read.dataUpdateCount > 1 && read.fetchStatus === 'idle', 'the thread was not read under the lid');
  });
  const room = document.querySelector('.room-messages') as HTMLElement;
  assert.equal(rowCount(room), 30);
  assert.equal(room.scrollTop, 550);
});

// WhatsApp's own copy took the place of a message the chat was read with while it was being sent, and more were sent
// since. Their events can name the chat by its other id, so nothing tells this thread of them.
test('a chat at its newest message stays there as what was sent after one still on its way is found', async () => {
  const opened = Date.now();
  const own = (n: number, waMessageId?: string): ChatMessage => ({
    ...storedRow(n),
    id: `own-${waMessageId ?? n}`,
    waMessageId,
    direction: 'outgoing',
    status: waMessageId ? 'sent' : 'pending',
    timestamp: undefined,
    createdAt: new Date(opened + n).toISOString(),
  });
  sent = [own(0)];
  const { thread } = await openAlice(41);
  sent = [3, 2, 1].map(n => own(n, `wamid.own${n}`));
  await rtl.waitFor(() => assert.equal(rowCount(thread), 43));
  assert.equal(thread.scrollTop, maxTop(thread), 'what was sent is below the fold');
});

test('a reader who scrolls back to the top during a refresh gets the older messages and those the chat missed', async () => {
  const { fireEvent, waitFor } = rtl;
  storedCount = 150;
  const { cache, thread } = await openAlice(130);
  held = true;
  void cache.invalidateQueries({ queryKey: ['messages'] });
  await waitFor(() => assert.equal(cache.isFetching({ queryKey: ['messages'] }), 1));

  held = false;
  storedCount = 152;
  thread.scrollTop = 0;
  fireEvent.scroll(thread);
  await waitFor(() => assert.equal(rowCount(thread), 182));
});

// A thread that was left for long is read again from its newest page only. The place of its reader is above that, and an
// older page is asked for on a scroll event, which a browser raises only where the position changed.
for (const [what, back] of [
  ['is back on their message', 160],
  ['can scroll up for the next one when their message is further back', 240],
] as const) {
  test(`a reader far back in a chat who returns long after gets an older page at once and ${what}`, async () => {
    const { fireEvent, waitFor } = rtl;
    refusal = { message: 'not ready' }; // what the gateway stored is all there is
    storedCount = 250;
    const { cache, thread } = await openAlice(100);
    for (const rows of [200, 250]) {
      thread.scrollTop = 0;
      fireEvent.scroll(thread);
      await waitFor(() => assert.equal(rowCount(thread), rows));
    }
    thread.scrollTop = (250 - back) * ROW_HEIGHT + 50;
    fireEvent.scroll(thread);
    fireEvent.click(document.querySelector('.room-back') as HTMLElement);
    cache.removeQueries({ queryKey: ['messages'] }); // as after five minutes

    const again = await pickAlice(100);
    if (again.scrollTop !== 0) fireEvent.scroll(again);
    await waitFor(() => assert.equal(rowCount(again), 200, 'no older page was asked for'));
    if (back < 200) {
      assert.equal(again.scrollTop, (200 - back) * ROW_HEIGHT + 50);
      return;
    }
    assert.ok(again.scrollTop > 0, 'there is nothing to scroll up from');
    again.scrollTop = 0;
    fireEvent.scroll(again);
    await waitFor(() => assert.equal(rowCount(again), 250));
  });
}

type Frame = { type?: string; sessionId?: string; events?: string[]; requestId?: string };
const subscribes = () =>
  (lastSocket()?.emitted ?? [])
    .map(({ args }) => args[0] as Frame)
    .filter(frame => frame?.type === 'subscribe' && frame.sessionId === SESSION.id);

// The older page the reader asked for was read before what the chat missed, and lands after.
for (const [what, missed] of [
  [
    'the socket was down',
    async () => {
      rtl.act(() => lastSocket()?.receive('disconnect', 'transport close'));
      rtl.act(() => lastSocket()?.receive('connect'));
    },
  ],
  [
    'another page was open',
    async of => {
      rtl.cleanup();
      holdConnect(); // the page alone sees to it, with or without a live feed
      showPage(of);
      await rtl.screen.findByText('Alice', { selector: '.chat-item-name' });
    },
  ],
  [
    'its room was not joined yet',
    async () => {
      const [first] = subscribes();
      const asked = subscribes().length;
      rtl.act(() =>
        lastSocket()?.receive('message', { type: 'error', code: 'INTERNAL_ERROR', requestId: first.requestId }),
      );
      await rtl.waitFor(() => assert.ok(subscribes().length > asked), { timeout: 5_000 });
      rtl.act(() => lastSocket()?.receive('message', { ...subscribes().at(-1), type: 'subscribed' }));
    },
  ],
] satisfies Array<[string, (of: QueryClient) => Promise<void>]>) {
  test(`a chat left with an older page on its way shows what came while ${what}`, async () => {
    const { fireEvent, waitFor } = rtl;
    storedCount = 150;
    olderPages = [];
    const { cache, thread } = await openAlice(130);
    thread.scrollTop = 0;
    fireEvent.scroll(thread);
    await waitFor(() => assert.equal(olderPages?.length, 1));
    fireEvent.click(document.querySelector('.room-back') as HTMLElement);

    storedCount = 152;
    await missed(cache);
    const [land] = olderPages;
    olderPages = null;
    land();
    await waitFor(() => assert.equal(cache.isFetching({ queryKey: ['messages'] }), 0));
    await pickAlice(182);
  });
}

// A refresh keeps the history a thread has when WhatsApp Web refuses it, and what was asked for before the clear can
// still land. The place its reader had is in messages that are gone.
for (const [what, left] of [
  ['', false],
  [' that was left with an older page on its way', true],
] as const) {
  test(`a cleared chat${what} has only what came since, although its history is refused right after, and follows what comes next`, async () => {
    const { screen, fireEvent, waitFor, within } = rtl;
    storedCount = 150;
    olderPages = [];
    const { cache, thread } = await openAlice(130);
    thread.scrollTop = left ? 0 : 5_000;
    fireEvent.scroll(thread);
    if (left) {
      await waitFor(() => assert.equal(olderPages?.length, 1));
      fireEvent.click(document.querySelector('.room-back') as HTMLElement);
    }
    refusal = { code: 'ENGINE_PAGE_RELOADING' };
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Alice' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear chat' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Clear chat' }));
    await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
    olderPages.forEach(land => land());
    if (left) {
      await waitFor(() => assert.equal(cache.isFetching({ queryKey: ['messages'] }), 0));
      await pickAlice(2);
    }
    const cleared = document.querySelector('.room-messages') as HTMLDivElement;
    await waitFor(() => assert.equal(rowCount(cleared), 2));
    for (let n = 1; n <= 5; n++) {
      const { scrollTop } = cleared;
      receive(n);
      await waitFor(() => assert.equal(rowCount(cleared), 2 + n));
      if (cleared.scrollTop !== scrollTop) fireEvent.scroll(cleared);
    }
    assert.equal(cleared.scrollTop, maxTop(cleared), 'what came next is below the fold');
  });
}
