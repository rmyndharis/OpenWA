// A refresh of a loaded thread that fails (the reconnect invalidates it and its stored read is refused) leaves the newest
// page stale. The retry the strip offers must be that refresh: an older page that landed instead would end the error and
// the invalidation, and the messages of the gap would stay missing.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  sessionStorage.setItem('openwa_api_key_id', 'k');
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname.includes('/history')) return Promise.resolve(json([]));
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
