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
  loadMoreOfThread as loadMoreFn,
  upsertCachedMessage as upsertFn,
  useChatMessages as useChatMessagesFn,
} from './useChatMessages.ts';

type RTL = typeof import('@testing-library/react');
let rtl: RTL;
let useChatMessages: typeof useChatMessagesFn;
let loadMoreOfThread: typeof loadMoreFn;
let upsertCachedMessage: typeof upsertFn;
const clients: QueryClient[] = [];
const stored: Array<{ offset: number }> = [];
let storedStatus = 200;
let historyReads = 0;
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
      stored.push({ offset });
      if (storedStatus !== 200) return Promise.resolve(json({ message: 'refused' }, storedStatus));
      // Newest first, as the gateway answers. The first page is full, so an older one exists.
      const rows = Array.from({ length: 250 }, (_, i) => row(i));
      return Promise.resolve(json({ messages: rows.slice(offset, offset + 100), total: rows.length }));
    }
    return Promise.resolve(json({ message: 'unstubbed ' + url.pathname }, 404));
  }) as typeof fetch;
  rtl = await import('@testing-library/react');
  ({ useChatMessages, loadMoreOfThread, upsertCachedMessage } = await import('./useChatMessages.ts'));
});

afterEach(async () => {
  rtl.cleanup();
  for (const client of clients.splice(0)) {
    await client.cancelQueries();
    client.clear();
  }
  stored.length = 0;
  storedStatus = 200;
  historyReads = 0;
  history = () => json([]);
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
  await rtl.act(() => loadMoreOfThread(result.current));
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
  await rtl.act(() => loadMoreOfThread(result.current));
  await rtl.waitFor(() => assert.equal(result.current.isError, false));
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

  history = () => json({ message: 'busy' }, 503);
  const busyFrom = historyReads;
  await rtl.waitFor(() => assert.ok(historyReads > busyFrom + 2, 'a busy gateway is taken for the last word'));

  history = () => json([inHistory('H1', 'before the gateway')]);
  await rtl.waitFor(() => assert.equal(result.current.data?.length, 101));
  assert.equal(result.current.data?.[0].body, 'before the gateway');
  const reads = historyReads;
  await moment();
  assert.equal(historyReads, reads, 'asked for after it came');
  assert.equal(stored.length, 1, 'the stored messages were read again with it');
});

test('a history refused for another reason once the page is back is not asked for again', async () => {
  history = () => json([inHistory('H1', 'before the gateway')]);
  const { client, result } = await open();
  history = reloading;
  await rtl.act(() => client.invalidateQueries({ queryKey: KEY }));
  await rtl.waitFor(() => assert.ok(historyReads > 2));
  history = () => json({ message: 'not ready' }, 409);
  await moment();
  const reads = historyReads;
  await moment();
  assert.equal(historyReads, reads);
  assert.equal(result.current.data?.[0].body, 'before the gateway', 'the history the thread had is gone');
});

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
