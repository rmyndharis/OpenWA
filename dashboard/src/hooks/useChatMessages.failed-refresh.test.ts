// How a thread recovers from a read the gateway refused, or one that came too early.
//
// A refresh of a loaded thread that fails (the reconnect invalidates it and its stored read is refused) leaves the newest
// page stale. The retry the strip offers must be that refresh: an older page that landed instead would end the error and
// the invalidation, and the messages of the gap would stay missing.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactNode } from 'react';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  clearThread as clearFn,
  loadMoreOfThread as loadMoreFn,
  readThreadsAgain as readAgainFn,
  updateCachedMessages as updateFn,
  upsertCachedMessage as upsertFn,
  useChatMessages as useChatMessagesFn,
} from './useChatMessages.ts';

type RTL = typeof import('@testing-library/react');
let rtl: RTL;
let useChatMessages: typeof useChatMessagesFn;
let clearThread: typeof clearFn;
let loadMoreOfThread: typeof loadMoreFn;
let readThreadsAgain: typeof readAgainFn;
let updateCachedMessages: typeof updateFn;
let upsertCachedMessage: typeof upsertFn;
const clients: QueryClient[] = [];
const stored: Array<{ chat: string; offset: number; limit: number; media: boolean }> = [];
let storedStatus = 200;
/** Whether a stored read that asks for files is refused. */
let filesRefused = false;
/** The stored reads with this offset are answered by hand, with the rows of when they were asked for, or never. */
let unanswered: number | undefined;
const late: Array<() => void> = [];
let historyReads = 0;
/** The newest stored messages, newest first, for a test that needs its own, and how many older ones there are. */
let newest: Array<ReturnType<typeof outgoing>> = [];
let older = 250;
/** What the engine history answers. */
let history = (): Response | Promise<Response> => json([]);

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const row = (n: number) => ({
  id: 'm' + n,
  sessionId: 's1',
  chatId: 'c1@c.us',
  direction: 'incoming',
  type: 'text',
  body: 'stored ' + n,
  createdAt: new Date(1_700_000_000_000 - n * 1000).toISOString(),
});

/** A message of the account, as the gateway stores it before it is handed to WhatsApp. */
const outgoing = (createdAt: number) => ({
  ...row(0),
  id: 'stored',
  waMessageId: undefined as string | undefined,
  direction: 'outgoing' as const,
  status: 'pending' as 'pending' | 'sent' | 'delivered' | 'failed',
  type: 'text' as const,
  from: 'me',
  to: 'c1@c.us',
  body: 'on its way',
  createdAt: new Date(createdAt).toISOString(),
  mediaPath: undefined as string | undefined,
  metadata: undefined as
    | {
        media: { mimetype: string; data?: string; omitted?: boolean; archived?: boolean };
        edited?: boolean;
        reactions?: Record<string, string>;
      }
    | undefined,
});

const photo = { mimetype: 'image/png', data: 'AAAA' };
/** What a stored row keeps of it once the archive has the file; it is drawn from there only with the row's path. */
const archived = { mimetype: 'image/png', omitted: true, archived: true };
/** How the gateway answers a read without inline media. */
const withoutFile = (m: ReturnType<typeof outgoing>) => ({
  ...m,
  metadata: { media: { mimetype: photo.mimetype, omitted: true } },
});

const reloading = () => json({ code: 'ENGINE_PAGE_RELOADING', message: 'reloading' }, 409);
const inHistory = (id: string, body: string) => ({
  id,
  chatId: 'c1@c.us',
  body,
  type: 'text',
  timestamp: 1,
  fromMe: false,
});
const KEY = ['messages', 's1', 'c1@c.us'] as const;

/** Opens the thread, and waits for its first page. */
async function open(historySupported = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } });
  clients.push(client);
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const mounted = rtl.renderHook(() => useChatMessages('s1', 'c1@c.us', historySupported), { wrapper });
  // Reading the data is also what has the hook render when it changes.
  await rtl.waitFor(() => assert.ok(mounted.result.current.data));
  return { client, ...mounted };
}
const moment = () => new Promise(resolve => setTimeout(resolve, 100));

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  sessionStorage.setItem('openwa_api_key_id', 'k');
  // The five seconds between two asks pass at once.
  const every = globalThis.setInterval;
  globalThis.setInterval = ((run: () => void, ms?: number) => every(run, ms === 5_000 ? 5 : ms)) as typeof setInterval;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname.includes('/history')) {
      historyReads++;
      return Promise.resolve(history());
    }
    if (url.pathname.endsWith('/messages')) {
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit'));
      const chat = url.searchParams.get('chatId') ?? '';
      const media = url.searchParams.get('inlineMedia') !== 'false';
      stored.push({ chat, offset, limit, media });
      // Newest first and at most 100 rows, as the gateway answers. The first page is full, so an older one exists.
      const rows = [
        ...newest.map(m => (media || !m.metadata?.media.data ? m : withoutFile(m))),
        ...Array.from({ length: older }, (_, i) => row(i)),
      ];
      const status = media && filesRefused ? 503 : storedStatus;
      const answer =
        status === 200
          ? json({ messages: rows.slice(offset, offset + Math.min(limit, 100)), total: rows.length })
          : json({ message: 'refused' }, status);
      if (offset === unanswered) return new Promise(resolve => late.push(() => resolve(answer)));
      return Promise.resolve(answer);
    }
    return Promise.resolve(json({ message: 'unstubbed ' + url.pathname }, 404));
  }) as typeof fetch;
  rtl = await import('@testing-library/react');
  ({ useChatMessages, clearThread, loadMoreOfThread, readThreadsAgain, updateCachedMessages, upsertCachedMessage } =
    await import('./useChatMessages.ts'));
});

afterEach(async () => {
  rtl.cleanup();
  for (const client of clients.splice(0)) {
    await client.cancelQueries();
    client.clear();
  }
  stored.length = 0;
  storedStatus = 200;
  filesRefused = false;
  unanswered = undefined;
  late.length = 0;
  historyReads = 0;
  history = () => json([]);
  newest = [];
  older = 250;
  focusManager.setFocused(undefined);
});

test('the retry of a failed refresh is the refresh, and the newest page is read again', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } });
  clients.push(client);
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const { result } = rtl.renderHook(() => useChatMessages('s1', 'c1@c.us', false), { wrapper });
  await rtl.waitFor(() => assert.equal(result.current.isSuccess, true));
  assert.equal(result.current.hasNextPage, true);

  // The reconnect invalidates the thread and the stored read is refused: the loaded thread stays, with the failure.
  storedStatus = 503;
  await rtl.act(() => client.invalidateQueries({ queryKey: ['messages', 's1', 'c1@c.us'] }));
  await rtl.waitFor(() => assert.equal(result.current.isRefetchError, true));
  assert.equal(result.current.isFetchNextPageError, false);
  assert.ok(result.current.data && result.current.data.length > 0, 'the loaded thread is kept');

  // The strip asks again, and the gateway answers: the newest page is what is read, not an older one.
  storedStatus = 200;
  stored.length = 0;
  await rtl.act(() => loadMoreOfThread(client, KEY, result.current));
  await rtl.waitFor(() => assert.equal(result.current.isError, false));
  assert.deepEqual(
    stored.map(read => read.offset),
    [0],
  );
});

test('the retry of a failed older page is still an older page', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } });
  clients.push(client);
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const { result } = rtl.renderHook(() => useChatMessages('s1', 'c1@c.us', false), { wrapper });
  await rtl.waitFor(() => assert.equal(result.current.isSuccess, true));

  storedStatus = 503;
  await rtl.act(() => result.current.fetchNextPage());
  await rtl.waitFor(() => assert.equal(result.current.isFetchNextPageError, true));

  storedStatus = 200;
  stored.length = 0;
  await rtl.act(() => loadMoreOfThread(client, KEY, result.current));
  await rtl.waitFor(() => assert.equal(result.current.isError, false));
  assert.deepEqual(
    stored.map(read => read.offset),
    [100],
  );
});

// The library cancels a refresh that is still running for an older page, and the landing of that page ends the mark.
for (const left of [false, true]) {
  test(`an older page asked for during a refresh ${left ? 'leaves a chat that was left due for it' : 'does not take its place'}`, async () => {
    const { client, result, unmount } = await open();
    history = () => new Promise<Response>(() => undefined); // the refresh is still out when the reader gets to the top
    void client.invalidateQueries({ queryKey: KEY });
    await rtl.waitFor(() => assert.equal(result.current.isRefetching, true));
    newest = [{ ...outgoing(Date.now()), status: 'sent', waMessageId: 'GAP' }]; // what the thread missed
    history = () => json([]);

    await rtl.act(async () => {
      const page = loadMoreOfThread(client, KEY, result.current);
      if (left) unmount();
      await page;
    });
    const cached = client.getQueryData<{ pages: unknown[] }>(KEY);
    assert.equal(cached?.pages.length, 2, 'the older page is not there');
    if (left) assert.equal(client.getQueryState(KEY)?.isInvalidated, true);
    else await rtl.waitFor(() => assert.deepEqual(onItsWay(result.current.data), [['GAP', 'sent']]));
  });
}

// A refresh that starts while an older page is out cancels that page in turn. A reader at the very top raises no further
// scroll event that would ask for it.
for (const [what, status, left, reads] of [
  ['is asked for again after it', 200, false, [100, 0, 100]],
  ['is not asked for in a chat that was left', 200, true, [100, 0]],
  ['does not take the place of its retry when it failed', 500, false, [100, 0]],
] as const) {
  test(`an older page that a refresh cancels ${what}`, async () => {
    const { client, result, unmount } = await open();
    stored.length = 0;
    unanswered = 100;
    await rtl.act(async () => {
      const page = loadMoreOfThread(client, KEY, result.current);
      await rtl.waitFor(() => assert.equal(stored.length, 1));
      unanswered = undefined;
      storedStatus = status;
      newest = [{ ...outgoing(Date.now()), status: 'sent', waMessageId: 'GAP' }]; // what the thread missed
      void client.invalidateQueries({ queryKey: KEY });
      if (left) unmount();
      await page;
    });
    await moment();
    assert.deepEqual(
      stored.map(read => read.offset),
      reads,
    );
    assert.equal(client.getQueryState(KEY)?.isInvalidated, status !== 200);
    if (!left) assert.deepEqual(onItsWay(result.current.data), status === 200 ? [['GAP', 'sent']] : []);
  });
}

// The page view that asked for it was left on another chat, or on none, and what it asks for now is that chat's.
for (const [where, leftFor] of [
  ['on another chat', 'c2@c.us'],
  ['with its chat closed', null],
] as const) {
  test(`an older page asked for from a page view left ${where} is not asked for again from there`, async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } });
    clients.push(client);
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const view = rtl.renderHook(({ chat }: { chat: string | null }) => useChatMessages('s1', chat), {
      wrapper,
      initialProps: { chat: KEY[2] as string | null },
    });
    await rtl.waitFor(() => assert.ok(view.result.current.data));
    unanswered = 100;
    void loadMoreOfThread(client, KEY, view.result.current);
    view.rerender({ chat: leftFor });
    await moment();
    view.unmount();
    const { result } = rtl.renderHook(() => useChatMessages('s1', KEY[2]), { wrapper });
    assert.equal(result.current.data?.length, 100);

    stored.length = 0;
    await rtl.act(() => client.invalidateQueries({ queryKey: KEY }));
    await moment();
    assert.deepEqual(
      stored.map(read => [read.chat, read.offset]),
      [[KEY[2], 0]],
    );
  });
}

test('an older page asked for again while such a refresh is out is read once', async () => {
  const { client, result } = await open();
  stored.length = 0;
  unanswered = 100;
  await rtl.act(async () => {
    const first = loadMoreOfThread(client, KEY, result.current);
    await rtl.waitFor(() => assert.equal(stored.length, 1));
    unanswered = 0;
    void client.invalidateQueries({ queryKey: KEY });
    await rtl.waitFor(() => assert.equal(stored.length, 2));
    unanswered = undefined;
    await Promise.all([first, loadMoreOfThread(client, KEY, result.current)]);
  });
  await moment();
  // The page, the refresh that cancelled it, the page as it is asked for again, and the thread with both pages.
  assert.deepEqual(
    stored.map(read => read.offset),
    [100, 0, 100, 0, 100],
  );
});

// Any read that lands ends the mark of its thread, one sent before the messages of the gap included.
const gap = () => ({ ...outgoing(Date.now()), status: 'sent' as const, waMessageId: 'GAP' });

for (const [what, failed] of [
  ['an older page', false],
  ['the retry of an older page that failed', true],
] as const) {
  for (const back of [false, true]) {
    test(`a thread due for a new read while ${what} is out is ${back ? 'read again as the reader is back' : 'due for it still'} once that lands`, async () => {
      const { client, result, unmount } = await open();
      if (failed) {
        storedStatus = 503;
        await rtl.act(() => loadMoreOfThread(client, KEY, result.current));
        await rtl.waitFor(() => assert.equal(result.current.isFetchNextPageError, true));
        storedStatus = 200;
      }
      unanswered = 100;
      void loadMoreOfThread(client, KEY, result.current);
      await rtl.waitFor(() => assert.equal(late.length, 1));
      unmount();
      newest = [gap()]; // what the thread missed
      await readThreadsAgain(client, ['messages', 's1']);
      unanswered = undefined;
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children);
      const again = back ? rtl.renderHook(() => useChatMessages('s1', KEY[2]), { wrapper }) : undefined;
      assert.equal(again?.result.current.data?.length, back ? 100 : undefined);

      await rtl.act(async () => {
        late[0]();
        await moment();
      });
      assert.equal(client.getQueryData<{ pages: unknown[] }>(KEY)?.pages.length, 2, 'the older page is not there');
      assert.equal(client.getQueryState(KEY)?.isInvalidated, !back);
      if (again) assert.deepEqual(onItsWay(again.result.current.data), [['GAP', 'sent']]);
    });
  }
}

for (const left of [false, true]) {
  test(`a chat ${left ? 'left before it loaded' : 'still loading'} when its session is read again does not miss what came meanwhile`, async () => {
    unanswered = 0;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } });
    clients.push(client);
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result, unmount } = rtl.renderHook(() => useChatMessages('s1', KEY[2]), { wrapper });
    assert.equal(result.current.data, undefined);
    await rtl.waitFor(() => assert.equal(late.length, 1));
    if (left) unmount();
    newest = [gap()];
    unanswered = undefined;
    void readThreadsAgain(client, ['messages', 's1']);
    await rtl.act(async () => {
      late[0]();
      await moment();
    });
    if (left) assert.equal(client.getQueryState(KEY)?.isInvalidated, true);
    else assert.deepEqual(onItsWay(result.current.data), [['GAP', 'sent']]);
  });
}

test('a refresh still out for a chat that was left does not end the mark of the next', async () => {
  const { client, unmount } = await open();
  unanswered = 0;
  void readThreadsAgain(client, ['messages', 's1']);
  await rtl.waitFor(() => assert.equal(late.length, 1));
  unmount();
  await readThreadsAgain(client, ['messages', 's1']);
  late[0]();
  await moment();
  assert.equal(client.getQueryState(KEY)?.isInvalidated, true);
});

test('an open thread that is read again is read once, also while its refresh or an older page is out', async () => {
  const { client, result } = await open();
  stored.length = 0;
  await rtl.act(() => readThreadsAgain(client, ['messages', 's1']));
  await moment();
  assert.deepEqual(
    stored.map(read => read.offset),
    [0],
  );

  stored.length = 0;
  unanswered = 100;
  await rtl.act(async () => {
    const page = loadMoreOfThread(client, KEY, result.current);
    await rtl.waitFor(() => assert.equal(stored.length, 1));
    unanswered = undefined;
    void readThreadsAgain(client, ['messages', 's1']);
    void readThreadsAgain(client, ['messages', 's1']);
    await page;
  });
  await moment();
  assert.deepEqual(
    stored.map(read => read.offset),
    [100, 0, 0, 100],
  );
});

test('an older page asked for with nothing else due reads that page alone', async () => {
  const { client, result } = await open();
  stored.length = 0;
  await rtl.act(() => loadMoreOfThread(client, KEY, result.current));
  await moment();
  assert.deepEqual(
    stored.map(read => read.offset),
    [100],
  );
});

// A reconnect marks every cached thread for a new read, and the events that follow it are written into those threads.
const live = { ...row(-1), id: 'WA9', waMessageId: 'WA9', from: 'c1@c.us', to: 'me', type: 'text' as const };

test('a live message leaves a closed chat due for the new read that brings the messages of the gap', async () => {
  const { client, unmount } = await open(false);
  unmount();
  upsertCachedMessage(client, KEY, { ...live, direction: 'incoming' });
  assert.equal(client.getQueryState(KEY)?.isInvalidated, false, 'a message alone has the thread read again');
  await client.invalidateQueries({ queryKey: KEY });
  upsertCachedMessage(client, KEY, { ...live, direction: 'incoming' });
  assert.equal(client.getQueryState(KEY)?.isInvalidated, true);
});

test('a live message leaves the failure of a refresh, and its retry', async () => {
  const { client, result } = await open(false);
  storedStatus = 503;
  await rtl.act(() => client.invalidateQueries({ queryKey: KEY }));
  await rtl.waitFor(() => assert.equal(result.current.isRefetchError, true));
  rtl.act(() => upsertCachedMessage(client, KEY, { ...live, direction: 'incoming' }));
  await rtl.waitFor(() => assert.equal(result.current.data?.length, 101));
  assert.equal(result.current.isRefetchError, true);
});

test('a history refused while WhatsApp Web reloads its page is asked for again on its own, until it comes', async () => {
  history = reloading;
  const { result } = await open();
  assert.equal(result.current.data?.length, 100);
  await rtl.waitFor(() => assert.ok(historyReads > 2));
  assert.equal(result.current.data?.length, 100);

  history = () => json([inHistory('H1', 'before the gateway')]);
  await rtl.waitFor(() => assert.equal(result.current.data?.length, 101));
  assert.equal(result.current.data?.[0].body, 'before the gateway');
  const reads = historyReads;
  await moment();
  assert.equal(historyReads, reads, 'asked for after it came');
  assert.equal(stored.length, 1, 'the stored messages were read again with it');
});

// An open tab would spend most of what the gateway allows a client in an hour on a question that is refused each time.
for (const [what, refuse] of [
  ['with the session not ready', () => json({ message: 'not ready' }, 409)],
  ['by a gateway that timed out', () => json({ message: 'timeout' }, 408)],
  ['by a gateway that was asked too often', () => json({ message: 'too many' }, 429)],
  ['by a gateway that is down', () => json({ message: 'down' }, 503)],
  ['without an answer', () => Promise.reject(new TypeError('Failed to fetch'))],
] as const) {
  test(`a history refused ${what} once the page is back is not asked for again until the thread is read`, async () => {
    history = () => json([inHistory('H1', 'before the gateway')]);
    const { client, result } = await open();
    history = reloading;
    await rtl.act(() => client.invalidateQueries({ queryKey: KEY }));
    await rtl.waitFor(() => assert.ok(historyReads > 2));
    history = refuse;
    await moment();
    const reads = historyReads;
    await moment();
    assert.equal(historyReads, reads);
    assert.equal(result.current.data?.[0].body, 'before the gateway', 'the history the thread had is gone');

    history = () => json([inHistory('H1', 'before the gateway'), inHistory('H2', 'and after')]);
    await rtl.act(() => client.invalidateQueries({ queryKey: KEY }));
    await rtl.waitFor(() => assert.equal(result.current.data?.length, 102));
  });
}

test('a history refused for a session that is not connected is not asked for again', async () => {
  history = () => json({ message: 'not ready' }, 409);
  await open();
  await moment();
  assert.equal(historyReads, 1);
});

test('the history is not asked for in a tab nobody looks at, nor for a chat the reader left', async () => {
  history = reloading;
  const { unmount } = await open();
  await rtl.waitFor(() => assert.ok(historyReads > 1));
  focusManager.setFocused(false);
  await moment();
  let reads = historyReads;
  await moment();
  assert.equal(historyReads, reads, 'asked for in a hidden tab');

  focusManager.setFocused(true);
  await rtl.waitFor(() => assert.ok(historyReads > reads));
  unmount();
  await moment();
  reads = historyReads;
  await moment();
  assert.equal(historyReads, reads, 'asked for a closed chat');
});

test('a history that comes after the refresh of its thread failed leaves the failure, and its retry', async () => {
  history = reloading;
  const { client, result } = await open();
  storedStatus = 503;
  await rtl.act(() => client.invalidateQueries({ queryKey: KEY }));
  await rtl.waitFor(() => assert.equal(result.current.isRefetchError, true));
  history = () => json([inHistory('H1', 'before the gateway')]);
  await rtl.waitFor(() => assert.equal(result.current.data?.length, 101));
  assert.equal(result.current.isRefetchError, true);
});

test('a history that comes after its thread was marked for a new read leaves the mark', async () => {
  history = reloading;
  const { client, unmount } = await open();
  let answer: (response: Response) => void = () => {};
  let asked = 0;
  history = () => {
    asked++;
    return new Promise<Response>(resolve => (answer = resolve));
  };
  await rtl.waitFor(() => assert.equal(asked, 1));
  await moment();
  assert.equal(asked, 1, 'asked again while the answer was out');
  unmount();
  await client.invalidateQueries({ queryKey: KEY });
  answer(json([inHistory('H1', 'before the gateway')]));
  await moment();
  assert.equal(client.getQueryState(KEY)?.isInvalidated, true, 'the chat would open without the messages of the gap');
});

test('a history that comes after a refresh brought a newer one changes nothing', async () => {
  history = reloading;
  const { client, result } = await open();
  let answer: ((response: Response) => void) | undefined;
  history = () => new Promise<Response>(resolve => (answer = resolve));
  await rtl.waitFor(() => assert.ok(answer));
  const late = answer;
  history = () => json([inHistory('H1', 'before the gateway'), inHistory('H2', 'and after')]);
  await rtl.act(() => client.invalidateQueries({ queryKey: KEY }));
  await rtl.waitFor(() => assert.equal(result.current.data?.length, 102));
  late?.(json([inHistory('H1', 'before the gateway')]));
  await moment();
  assert.equal(result.current.data?.length, 102);
});

test('a refresh keeps the history a thread has while WhatsApp Web reloads its page', async () => {
  history = () => json([inHistory('H1', 'before the gateway')]);
  const { client, result } = await open();
  assert.equal(result.current.data?.length, 101);
  history = reloading;
  await rtl.act(() => client.invalidateQueries({ queryKey: KEY }));
  await rtl.waitFor(() => assert.ok(historyReads > 2, 'it is not asked for again'));
  assert.equal(result.current.data?.[0].body, 'before the gateway');

  history = () => json([inHistory('H1', 'before the gateway'), inHistory('H2', 'and after')]);
  await rtl.waitFor(() => assert.equal(result.current.data?.length, 102));
});

// The stored row of a message being sent has no WhatsApp id yet, and the events that name one do not find it.
const onItsWay = (messages: ReturnType<typeof useChatMessagesFn>['data']) =>
  messages?.filter(m => m.body === 'on its way').map(m => [m.waMessageId ?? null, m.status]);

test('a message read while it was being sent is asked about on its own, and shown once', async () => {
  newest = [{ ...outgoing(Date.now()), metadata: { media: photo } }];
  const { client, result } = await open(false);
  assert.deepEqual(onItsWay(result.current.data), [[null, 'pending']]);
  await rtl.act(() => result.current.fetchNextPage());
  await rtl.waitFor(() => assert.equal(result.current.data?.length, 200));

  // Its event names the id WhatsApp gave it, which the stored row did not have yet.
  const sent = { ...newest[0], waMessageId: 'WA1', status: 'sent' as const, metadata: undefined };
  rtl.act(() => upsertCachedMessage(client, KEY, { ...sent, id: 'WA1' }));
  newest = [{ ...sent, metadata: { media: photo } }];
  stored.length = 0;
  await rtl.waitFor(() => assert.deepEqual(onItsWay(result.current.data), [['WA1', 'sent']]));
  assert.deepEqual(result.current.data?.at(-1)?.metadata?.media, photo, 'the image it was sent with is gone');
  assert.ok(stored.length > 0 && stored.every(read => read.offset === 0 && read.limit < 20 && !read.media));

  const reads = stored.length;
  await moment();
  assert.equal(stored.length, reads, 'asked about after it was sent');
});

test('a message read while it was being sent shows that it failed', async () => {
  newest = [outgoing(Date.now())];
  const { client, result } = await open(false);
  const thread = client.getQueryData(KEY);
  await rtl.waitFor(() => assert.ok(stored.length > 2));
  assert.equal(client.getQueryData(KEY), thread, 'the thread is written with nothing new to say');
  newest = [{ ...newest[0], status: 'failed' }];
  await rtl.waitFor(() => assert.deepEqual(onItsWay(result.current.data), [[null, 'failed']]));
});

test('every message read while it was being sent is asked about, whatever came between and after', async () => {
  const at = Date.now() - 1_000;
  const others = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...outgoing(from - i),
      id: `o${from - i}`,
      waMessageId: `O${from - i}`,
      status: 'sent' as const,
      body: 'another',
    }));
  const between = others(at + 12, 12);
  const [first, last] = [outgoing(at), { ...outgoing(at + 20), id: 'last' }];
  newest = [last, ...between, first];
  const { result } = await open(false);
  assert.equal(onItsWay(result.current.data)?.length, 2);
  // The three newest are messages that no event told the page of.
  newest = [...others(at + 30, 3), { ...last, status: 'failed' }, ...between, { ...first, status: 'failed' }];
  await rtl.waitFor(() =>
    assert.deepEqual(onItsWay(result.current.data), [
      [null, 'failed'],
      [null, 'failed'],
    ]),
  );
  // One look reaches both: the fourteen rows from the first of them on, and ten more.
  assert.deepEqual([...new Set(stored.slice(1).map(read => read.limit))], [24]);
});

for (const chat of ['a long chat', 'a chat with no other message']) {
  for (const told of [true, false]) {
    test(`in ${chat}, a message whose own copy from WhatsApp took its place is shown once${told ? '' : ', though no event told this thread of it'}`, async () => {
      older = chat === 'a long chat' ? 250 : 0;
      newest = [outgoing(Date.now())];
      const { client, result } = await open(false);
      const echo = { ...newest[0], id: 'echo', waMessageId: 'WA1', status: 'sent' as const };
      // On whatsapp-web.js the event can name the chat by its other id, which is another thread here.
      const thread = told ? KEY : (['messages', 's1', '1@lid'] as const);
      client.setQueryData(['messages', 's1', '1@lid'], {
        pages: [{ db: [], history: [], fetched: 0 }],
        pageParams: [0],
      });
      rtl.act(() => upsertCachedMessage(client, thread, { ...echo, id: 'WA1' }));
      newest = [echo];
      await rtl.waitFor(() => assert.deepEqual(onItsWay(result.current.data), [['WA1', 'sent']]));
      assert.equal(result.current.data?.length, Math.min(older, 99) + 1);
      assert.equal(stored.filter(read => read.media).length, 1, 'read again with files, though it has none');
    });
  }
}

for (const [what, told, media, mediaPath] of [
  ['', false, photo, undefined],
  [', though the event of that one had no file', true, photo, undefined],
  [', though the event of that one had no file and only the archive has it', true, archived, 'chat-media/s1/1.png'],
] as const) {
  test(`a picture whose own copy from WhatsApp took its place while it was being sent is still shown${what}`, async () => {
    newest = [{ ...outgoing(Date.now()), metadata: { media: photo } }];
    const { client, result } = await open(false);
    const echo = { ...newest[0], id: 'echo', waMessageId: 'WA1', status: 'sent' as const };
    newest = [{ ...echo, mediaPath, metadata: { media } }];
    if (told) rtl.act(() => upsertCachedMessage(client, KEY, { ...echo, id: 'WA1', metadata: undefined }));
    await rtl.waitFor(() => assert.deepEqual(onItsWay(result.current.data), [['WA1', 'sent']]));
    const shown = result.current.data?.at(-1);
    assert.deepEqual([shown?.metadata?.media, shown?.mediaPath], [media, mediaPath]);
    // The page it was read with, and the few rows of the answer that has it.
    assert.deepEqual(
      stored.filter(read => read.media).map(read => read.limit),
      [100, 11 + Number(told)],
    );
  });
}

// A message is asked about for two minutes: the read of its file is asked for again in the next turn, while there is one.
for (const turn of ['the last', 'one more']) {
  test(`a picture whose own copy took its place is shown sent after a refused read of its file, ${turn === 'the last' ? 'without it when no other follows' : 'with it when another follows'}`, async () => {
    newest = [{ ...outgoing(Date.now() - (turn === 'the last' ? 117_000 : 0)), metadata: { media: photo } }];
    const { result } = await open(false);
    unanswered = 0;
    newest = [{ ...newest[0], id: 'echo', waMessageId: 'WA1', status: 'sent' }];
    await rtl.waitFor(() => assert.equal(late.length, 1));
    storedStatus = 500;
    late[0]();
    await rtl.waitFor(() => assert.equal(late.length, 2));
    assert.equal(stored.at(-1)?.media, true);
    storedStatus = 200;
    unanswered = undefined;
    late[1]();
    await rtl.waitFor(() => assert.deepEqual(onItsWay(result.current.data), [['WA1', 'sent']]));
    await moment();
    assert.equal(result.current.data?.at(-1)?.metadata?.media?.data, turn === 'the last' ? undefined : photo.data);
  });
}

const lastMedia = (messages: ReturnType<typeof useChatMessagesFn>['data']) => messages?.at(-1)?.metadata?.media;

// That turn can come after those two minutes: the tab was hidden or the chat closed, or another read was slow.
for (const file of [true, false]) {
  test(`a picture whose file was refused reads sent, and ${file ? 'is shown with it' : 'is asked about no more when it is refused again'} in a turn after its two minutes`, async t => {
    newest = [{ ...outgoing(Date.now()), metadata: { media: photo } }];
    const { client, result } = await open(false);
    filesRefused = true;
    newest = [{ ...newest[0], id: 'echo', waMessageId: 'WA1', status: 'sent' }];
    await rtl.waitFor(() => assert.deepEqual(onItsWay(result.current.data), [['WA1', 'sent']]));
    focusManager.setFocused(false);
    await moment();
    assert.equal(lastMedia(result.current.data)?.omitted, true, 'it has no button that loads its file');
    // Its event can come after that, and names no file either.
    rtl.act(() => upsertCachedMessage(client, KEY, { ...withoutFile(newest[0]), id: 'WA1' }));

    const now = Date.now;
    t.mock.method(Date, 'now', () => now() + 120_000);
    filesRefused = !file;
    stored.length = 0;
    focusManager.setFocused(true);
    await rtl.waitFor(() =>
      assert.deepEqual(
        stored.map(read => read.media),
        [false, true],
      ),
    );
    await moment();
    assert.equal(stored.length, 2, 'asked about after that turn');
    assert.deepEqual(onItsWay(result.current.data), [['WA1', 'sent']]);
    assert.equal(lastMedia(result.current.data)?.data, file ? photo.data : undefined);
  });
}

for (const [what, id] of [
  ['', 'text'],
  [' whose own copy took its place', 'echo of the text'],
] as const) {
  test(`a text${what} does not wait for the file of a picture sent with it`, async () => {
    const text = { ...outgoing(Date.now() - 1_000), id: 'text' };
    const picture = { ...outgoing(Date.now()), metadata: { media: photo } };
    newest = [picture, text];
    const { result } = await open(false);
    filesRefused = true;
    newest = [
      { ...picture, id: 'echo', waMessageId: 'WA2', status: 'sent' },
      { ...text, id, waMessageId: 'WA1', status: 'sent' },
    ];
    const sent = [
      ['WA1', 'sent'],
      ['WA2', 'sent'],
    ];
    await rtl.waitFor(() => assert.deepEqual(onItsWay(result.current.data), sent));
    filesRefused = false;
    await rtl.waitFor(() => assert.deepEqual(lastMedia(result.current.data), photo));
    assert.deepEqual(onItsWay(result.current.data), sent);
  });
}

test('a picture whose file was refused is asked about no more under more messages than an answer holds', async () => {
  newest = [{ ...outgoing(Date.now() - 1_000), metadata: { media: photo } }];
  const { result } = await open(false);
  filesRefused = true;
  newest = [{ ...newest[0], id: 'echo', waMessageId: 'WA1', status: 'sent' }];
  await rtl.waitFor(() => assert.deepEqual(onItsWay(result.current.data), [['WA1', 'sent']]));
  const newer = { ...outgoing(Date.now()), status: 'sent' as const, body: 'newer' };
  newest = [...Array.from({ length: 20 }, (_, i) => ({ ...newer, id: `n${i}`, waMessageId: `N${i}` })), ...newest];
  await moment();
  const reads = stored.length;
  await moment();
  assert.equal(stored.length, reads);
  assert.deepEqual(onItsWay(result.current.data?.slice(-1)), [['WA1', 'sent']], 'some of the newer ones are missing');
});

// What the thread learned of a message since is newer than the answer that says what became of it.
for (const by of ['its events', 'a refresh']) {
  test(`a message that ${by} changed while it was asked about does not go back to how it was sent`, async () => {
    newest = [{ ...outgoing(Date.now()), metadata: { media: photo } }];
    const { client, result } = await open(false);
    unanswered = 0;
    const sent = { ...newest[0], waMessageId: 'WA1', status: 'sent' as const };
    newest = [sent];
    await rtl.waitFor(() => assert.equal(late.length, 1));

    const since = { body: 'edited', status: 'delivered' as const };
    const marks = { edited: true, reactions: { '1@c.us': 'ok' } };
    if (by === 'a refresh') {
      unanswered = undefined;
      newest = [{ ...sent, ...since, metadata: { media: photo, ...marks } }];
      await rtl.act(() => client.invalidateQueries({ queryKey: KEY }));
    } else {
      rtl.act(() => upsertCachedMessage(client, KEY, { ...sent, ...since, id: 'WA1', metadata: marks }));
    }
    await rtl.act(async () => {
      late[0]();
      await moment();
    });
    assert.deepEqual(
      result.current.data?.filter(m => m.direction === 'outgoing').map(m => [m.id, m.body, m.status, m.metadata]),
      // Its row keeps the id it was read with, by which a reader on it is held.
      [['stored', 'edited', 'delivered', { media: photo, ...marks }]],
    );
  });
}

test('the messages a thread has are not written over or shown twice by those read to ask about one being sent', async () => {
  const now = Date.now();
  const other = (n: number, body: string) => ({
    ...outgoing(now - n),
    id: `other_${n}`,
    waMessageId: `OTHER${n}`,
    status: 'sent' as const,
    body,
  });
  const known = { ...other(2, 'as it was sent'), metadata: { media: photo } };
  newest = [outgoing(now), known];
  const { client, result } = await open(false);
  // The composer shows what the reader sends under an id of its own, and keeps it for what was not sent.
  const own = (['failed', 'pending'] as const).map((status, n) => ({
    ...outgoing(now + 1 + n),
    body: 'mine',
    status,
  }));
  rtl.act(() => {
    updateCachedMessages(client, KEY, list => list.map(m => (m.id === known.id ? { ...m, body: 'edited' } : m)));
    own.forEach(m => upsertCachedMessage(client, KEY, { ...m, id: `temp_${m.status}` }));
  });
  const echo = { ...newest[0], id: 'echo', waMessageId: 'WA1', status: 'sent' as const };
  newest = [...own.map(m => ({ ...m, id: `stored_${m.status}` })).reverse(), echo, other(1, 'missed'), known];
  await rtl.waitFor(() => assert.deepEqual(onItsWay(result.current.data), [['WA1', 'sent']]));
  assert.deepEqual(
    result.current.data?.slice(-5).map(m => [m.body, m.status]),
    [
      ['edited', 'sent'],
      ['missed', 'sent'],
      ['on its way', 'sent'],
      ['mine', 'failed'],
      ['mine', 'pending'],
    ],
  );
  const page = client.getQueryData<{ pages: Array<{ db: Array<{ body: string }> }> }>(KEY)?.pages[0].db;
  assert.deepEqual(
    page?.slice(-2).map(m => m.body),
    ['missed', 'on its way'],
    'not added oldest first',
  );
  assert.equal(stored.filter(read => read.media).length, 1, 'read again for a file the thread has');
});

for (const [what, id, reads] of [
  ['under its own id', 'stored', 1],
  ['as the copy WhatsApp reported', 'echo', 1],
  ['as that copy, read again with its picture,', 'echo', 2],
] as const) {
  test(`a message found ${what} does not come back into a chat that was cleared while it was asked about`, async () => {
    const send = { ...outgoing(Date.now() - 1_000), metadata: reads === 2 ? { media: photo } : undefined };
    const others = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        ...outgoing(from - i),
        id: `other${from - i}`,
        waMessageId: `OTHER${from - i}`,
        status: 'sent' as const,
      }));
    const [after, before] = [others(Date.now(), 98), others(Date.now() - 2_000, 1)];
    older = 0;
    newest = [...after, send, ...before];
    const { client, result } = await open(false);
    unanswered = 0;
    newest = [...after, { ...send, id, waMessageId: 'WA1', status: 'sent' }, ...before];
    await rtl.waitFor(() => assert.equal(late.length, 1));
    if (reads === 2) {
      late[0]();
      await rtl.waitFor(() => assert.equal(stored.at(-1)?.media, true));
    }
    unanswered = undefined;
    newest = [];
    await rtl.act(() => clearThread(client, KEY));
    await rtl.waitFor(() => assert.deepEqual(result.current.data, []));
    await rtl.act(async () => {
      late[reads - 1]();
      await moment();
    });
    assert.deepEqual(result.current.data, []);
  });
}

test('a history asked for before a chat was cleared does not fill it again, though WhatsApp Web reloads once more', async () => {
  older = 0;
  history = reloading;
  const { client, result } = await open();
  const asked: Array<(history: Response) => void> = [];
  history = () => new Promise<Response>(resolve => asked.push(resolve));
  await rtl.waitFor(() => assert.equal(asked.length, 1));
  history = reloading;
  await rtl.act(() => clearThread(client, KEY));
  await rtl.act(async () => {
    asked[0](json([inHistory('OLD', 'deleted')]));
    await moment();
  });
  assert.deepEqual(result.current.data, []);
  history = () => json([inHistory('NEW', 'came since')]);
  await rtl.waitFor(() =>
    assert.deepEqual(
      result.current.data?.map(m => m.body),
      ['came since'],
    ),
  );
});

test('what became of a message leaves the mark of a thread that is due for a new read', async t => {
  newest = [outgoing(Date.now())];
  const { client, unmount } = await open(false);
  const gateway = globalThis.fetch;
  t.after(() => (globalThis.fetch = gateway));
  let answer = () => {};
  let asked = false;
  globalThis.fetch = (...request) => {
    asked = true;
    return new Promise<void>(resolve => (answer = resolve)).then(() => gateway(...request));
  };
  await rtl.waitFor(() => assert.equal(asked, true));
  unmount();
  await client.invalidateQueries({ queryKey: KEY });
  newest = [{ ...newest[0], waMessageId: 'WA1', status: 'sent' }];
  answer();
  await moment();
  assert.equal(client.getQueryState(KEY)?.isInvalidated, true, 'the chat would open without the messages of the gap');
});

test('a message still being sent under a hundred newer ones stays in the thread', async () => {
  newest = [outgoing(Date.now() - 1_000)];
  const { client, result } = await open(false);
  const newer = Array.from({ length: 120 }, (_, i) => ({
    ...outgoing(Date.now() + i),
    id: 'n' + i,
    waMessageId: 'N' + i,
    status: 'sent' as const,
    body: 'newer',
  }));
  rtl.act(() => newer.forEach(message => upsertCachedMessage(client, KEY, message)));
  newest = [...[...newer].reverse(), ...newest];
  stored.length = 0;
  await rtl.waitFor(() => assert.ok(stored.length > 1));
  assert.deepEqual(onItsWay(result.current.data), [[null, 'pending']]);
});

for (const [what, message] of [
  ['whose outcome nobody knows', outgoing(Date.now() - 180_000)],
  ['being sent from here', { ...outgoing(Date.now()), id: 'temp_1' }],
] as const) {
  test(`a message ${what} is not asked about`, async () => {
    const { client, result } = await open(false);
    rtl.act(() => upsertCachedMessage(client, KEY, message));
    await moment();
    assert.equal(stored.length, 1);
    assert.equal(result.current.data?.length, 101);
  });
}
