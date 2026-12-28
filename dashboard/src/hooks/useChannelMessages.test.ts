// WhatsApp Web refuses the posts of a channel while it reloads its page, which it does under a session that still reads
// ready. The pane goes on loading and has them once the page is back, as an open chat has its history.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactNode } from 'react';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { useChannelMessages as useChannelMessagesFn } from './useChannelMessages.ts';

let rtl: typeof import('@testing-library/react');
let useChannelMessages: typeof useChannelMessagesFn;
let client: QueryClient;
let reads = 0;
let answer: () => Response;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const reloading = () => json({ code: 'ENGINE_PAGE_RELOADING', message: 'reloading' }, 409);
const moment = () => new Promise(resolve => setTimeout(resolve, 100));

function open() {
  client = new QueryClient({ defaultOptions: { queries: { gcTime: 60_000 } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  return rtl.renderHook(
    () => {
      const { data, error, isLoading } = useChannelMessages('s1', 'news@newsletter');
      return { posts: data?.map(post => post.id), error, isLoading };
    },
    { wrapper },
  );
}

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  sessionStorage.setItem('openwa_api_key_id', 'k');
  // The five seconds between two asks pass at once, and so does the second before the one retry of any other failure.
  const after = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, ms?: number) =>
    after(run, ms === 5_000 ? 5 : ms === 1_000 ? 1 : ms)) as typeof setTimeout;
  globalThis.fetch = (() => {
    reads++;
    return Promise.resolve(answer());
  }) as typeof fetch;
  rtl = await import('@testing-library/react');
  ({ useChannelMessages } = await import('./useChannelMessages.ts'));
});

afterEach(async () => {
  rtl.cleanup();
  await client.cancelQueries();
  client.clear();
  reads = 0;
  focusManager.setFocused(undefined);
});

test('the posts refused while WhatsApp Web reloads its page are asked for until they come', async () => {
  answer = reloading;
  const { result } = open();
  await rtl.waitFor(() => assert.ok(reads > 3));
  assert.deepEqual(result.current, { posts: undefined, error: null, isLoading: true });

  answer = () => json([{ id: 'P1', body: 'news', timestamp: 1 }]);
  await rtl.waitFor(() => assert.deepEqual(result.current, { posts: ['P1'], error: null, isLoading: false }));
  const asked = reads;
  await moment();
  assert.equal(reads, asked, 'asked for after they came');
});

test('they are not asked for in a tab nobody looks at, nor for a channel that was closed', async () => {
  answer = reloading;
  const { unmount } = open();
  await rtl.waitFor(() => assert.ok(reads > 1));
  focusManager.setFocused(false);
  await moment();
  let asked = reads;
  await moment();
  assert.equal(reads, asked, 'asked for in a hidden tab');

  focusManager.setFocused(true);
  await rtl.waitFor(() => assert.ok(reads > asked));
  unmount();
  await moment();
  asked = reads;
  await moment();
  assert.equal(reads, asked, 'asked for a closed channel');
});

test('posts refused for another reason are asked for once more, then show the failure', async () => {
  answer = () => json({ message: 'down' }, 503);
  const { result } = open();
  await rtl.waitFor(() => assert.equal((result.current.error as { status?: number } | null)?.status, 503));
  assert.equal(reads, 2);
});

test('posts refused for another reason once the page is back are asked for once more, then show the failure', async () => {
  answer = reloading;
  const { result } = open();
  await rtl.waitFor(() => assert.ok(reads > 1));
  const asked = reads;
  answer = () => json({ message: 'down' }, 503);
  await rtl.waitFor(() => assert.equal((result.current.error as { status?: number } | null)?.status, 503));
  assert.equal(reads, asked + 2);
});

// A read that brings the same posts draws nothing, so the next one starts from the same render.
test('every later read of the posts has a second try of its own', async () => {
  const posts = () => json([{ id: 'P1', body: 'news', timestamp: 1 }]);
  answer = posts;
  const { result } = open();
  await rtl.waitFor(() => assert.deepEqual(result.current.posts, ['P1']));
  for (const read of ['the first', 'the second']) {
    const asked = reads;
    answer = () => {
      answer = posts;
      return json({ message: 'down' }, 503);
    };
    await rtl.act(() => client.invalidateQueries());
    assert.equal(reads, asked + 2, `${read} was not tried again`);
    assert.equal(result.current.error, null);
  }
});
