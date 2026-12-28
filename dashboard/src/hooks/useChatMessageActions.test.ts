import '../test-helpers/register-hooks.ts';
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ChatMessageView } from '../utils/chatMessages.ts';

let rtl: typeof import('@testing-library/react');
let useChatMessageActions: (typeof import('./useChatMessageActions.ts'))['useChatMessageActions'];
let useMediaFetches: (typeof import('./useChatMessageActions.ts'))['useMediaFetches'];
let ToastProvider: (typeof import('../components/Toast.tsx'))['ToastProvider'];
let queryClient: QueryClient;
let realFetch: typeof fetch;

const MSG: ChatMessageView = {
  id: 'db-1',
  waMessageId: 'wamid.btn-1',
  chatId: 'alice@c.us',
  from: 'alice@c.us',
  to: 'me',
  body: 'Confirm?',
  type: 'text',
  direction: 'incoming',
  status: 'delivered',
  timestamp: 1_700_000_000,
  createdAt: '2026-01-01T00:00:00.000Z',
};

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  realFetch = globalThis.fetch;
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ useChatMessageActions, useMediaFetches } = await import('./useChatMessageActions.ts'));
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
});

afterEach(() => {
  rtl.cleanup();
  queryClient.clear();
  globalThis.fetch = realFetch;
});

after(() => {
  rtl.cleanup();
  queryClient.clear();
  globalThis.fetch = realFetch;
});

function renderActions() {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, createElement(ToastProvider, null, children));
  return rtl.renderHook(
    () =>
      useChatMessageActions({
        selectedSessionId: 'sess-1',
        activeChatId: 'alice@c.us',
        selectedSessionPhone: '15550000000',
      }),
    { wrapper },
  );
}

test('handleClickButton attaches Idempotency-Key, retains it across retriable errors, and mints fresh keys after success', async () => {
  const sentKeys: Array<string | null> = [];
  let nextStatus = 500;

  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    sentKeys.push(new Headers(init?.headers).get('Idempotency-Key'));
    if (nextStatus >= 400) {
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'temporary failure' }), {
          status: nextStatus,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'clicked-1', timestamp: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  const { result } = renderActions();

  await rtl.act(async () => {
    await assert.rejects(result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' }));
  });
  assert.equal(sentKeys.length, 1);
  assert.ok(sentKeys[0], 'expected Idempotency-Key header on clickButton');
  assert.ok(document.querySelector('.toast-warning[role="alert"]'), 'expected warning toast on HTTP 500');

  // Retry reuses the same key, clears it on success, and marks the prompt settled.
  nextStatus = 200;
  await rtl.act(async () => {
    await result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' });
  });
  assert.equal(sentKeys.length, 2);
  assert.equal(sentKeys[1], sentKeys[0], 'retry after 500 must reuse Idempotency-Key');
  assert.deepEqual(result.current.getButtonPromptState('wamid.btn-1'), { done: true, selectedId: 'yes' });

  // A repeat click on the already-settled prompt is blocked synchronously.
  await rtl.act(async () => {
    await result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' });
  });
  assert.equal(sentKeys.length, 2, 'settled prompt must block subsequent clicks');

  // A definite 400 refusal on a distinct prompt surfaces an error toast.
  const msgDefinite: ChatMessageView = { ...MSG, id: 'db-err', waMessageId: 'wamid.btn-err' };
  nextStatus = 400;
  await rtl.act(async () => {
    await assert.rejects(result.current.handleClickButton(msgDefinite, { id: 'yes', text: 'Yes' }));
  });
  assert.equal(sentKeys.length, 3);
  assert.ok(document.querySelector('.toast-error[role="alert"]'), 'expected error toast on HTTP 400');

  // Clicking a distinct prompt mints a fresh Idempotency-Key and succeeds.
  const msg2: ChatMessageView = { ...MSG, id: 'db-2', waMessageId: 'wamid.btn-2' };
  nextStatus = 200;
  await rtl.act(async () => {
    await result.current.handleClickButton(msg2, { id: 'yes', text: 'Yes' });
  });
  assert.equal(sentKeys.length, 4);
  assert.ok(sentKeys[3]);
  assert.notEqual(sentKeys[3], sentKeys[0], 'distinct prompt click must mint a fresh Idempotency-Key');
});

test('handleClickButton warns on uncertain outcomes and drops non-retriable Idempotency-Key errors', async () => {
  const sentKeys: Array<string | null> = [];
  let mode: '503' | 'unknown' | 'reused' | 'ok' = '503';

  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    sentKeys.push(new Headers(init?.headers).get('Idempotency-Key'));
    if (mode === '503') {
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'Service Unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    if (mode === 'unknown') {
      return Promise.resolve(
        new Response(
          JSON.stringify({ statusCode: 409, code: 'IDEMPOTENCY_OUTCOME_UNKNOWN', message: 'Outcome unknown' }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    }
    if (mode === 'reused') {
      return Promise.resolve(
        new Response(JSON.stringify({ statusCode: 422, code: 'IDEMPOTENCY_KEY_REUSED', message: 'Key reused' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'clicked-ok', timestamp: 2 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  const { result } = renderActions();

  // 1. 503 shows warning toast and retains the key.
  await rtl.act(async () => {
    await assert.rejects(result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' }));
  });
  const warnToast = document.querySelector('.toast-warning[role="alert"]');
  assert.ok(warnToast, 'expected warning toast on HTTP 503');
  assert.match(warnToast.textContent ?? '', /outcome uncertain/i);

  // 2. Retry reuses the 503 key; 409 IDEMPOTENCY_OUTCOME_UNKNOWN warns AND drops the key.
  mode = 'unknown';
  await rtl.act(async () => {
    await assert.rejects(result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' }));
  });
  assert.equal(sentKeys[1], sentKeys[0], 'retry after 503 must reuse key');

  // 3. Retry after IDEMPOTENCY_OUTCOME_UNKNOWN mints a fresh key; 422 IDEMPOTENCY_KEY_REUSED also drops it.
  mode = 'reused';
  await rtl.act(async () => {
    await assert.rejects(result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' }));
  });
  assert.ok(sentKeys[2]);
  assert.notEqual(sentKeys[2], sentKeys[1], 'retry after IDEMPOTENCY_OUTCOME_UNKNOWN must mint a fresh key');

  // 4. Retry after IDEMPOTENCY_KEY_REUSED mints a fresh key and succeeds.
  mode = 'ok';
  await rtl.act(async () => {
    await result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' });
  });
  assert.ok(sentKeys[3]);
  assert.notEqual(sentKeys[3], sentKeys[2], 'retry after IDEMPOTENCY_KEY_REUSED must mint a fresh key');
});

test('handleClickButton clears retained retry keys on session change, avoids colon collisions, and bounds map size', async () => {
  const sentKeys: Array<string | null> = [];
  let rejectPending: (() => void) | null = null;
  let holdNext = false;

  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    sentKeys.push(new Headers(init?.headers).get('Idempotency-Key'));
    const failResponse = () =>
      new Response(JSON.stringify({ message: 'temporary failure' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    if (holdNext) {
      holdNext = false;
      return new Promise<Response>(resolve => {
        rejectPending = () => resolve(failResponse());
      });
    }
    return Promise.resolve(failResponse());
  }) as typeof fetch;

  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, createElement(ToastProvider, null, children));
  const { result, rerender } = rtl.renderHook(
    ({ sessionId }: { sessionId: string }) =>
      useChatMessageActions({
        selectedSessionId: sessionId,
        activeChatId: 'alice@c.us',
        selectedSessionPhone: '15550000000',
      }),
    { initialProps: { sessionId: 'sess-1' }, wrapper },
  );

  // Fail once on sess-1 to retain a retry key, then switch sessions and switch back.
  await rtl.act(async () => {
    await assert.rejects(result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' }));
  });
  const firstKey = sentKeys[0];
  assert.ok(firstKey);

  // Start another request on sess-1, switch to sess-2 before it rejects, then return to sess-1.
  holdNext = true;
  const inflight = result.current.handleClickButton(MSG, { id: 'no', text: 'No' });
  await rtl.waitFor(() => assert.equal(typeof rejectPending, 'function'));
  const inflightKey = sentKeys[1];
  rerender({ sessionId: 'sess-2' });
  await rtl.act(async () => {
    rejectPending?.();
    await assert.rejects(inflight);
  });
  rerender({ sessionId: 'sess-1' });

  // Neither the earlier failed click nor the late rejection from sess-1 may survive the session switch.
  await rtl.act(async () => {
    await assert.rejects(result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' }));
    await assert.rejects(result.current.handleClickButton(MSG, { id: 'no', text: 'No' }));
  });
  assert.notEqual(sentKeys[2], firstKey, 'session switch must clear retained retry keys');
  assert.notEqual(sentKeys[3], inflightKey, 'late rejection from prior session must not repopulate retry keys');

  // Colon characters inside messageId and buttonId must not collide.
  const msgA: ChatMessageView = { ...MSG, id: 'a:b', waMessageId: 'a:b' };
  const msgB: ChatMessageView = { ...MSG, id: 'a', waMessageId: 'a' };
  const beforeCollision = sentKeys.length;
  await rtl.act(async () => {
    await assert.rejects(result.current.handleClickButton(msgA, { id: 'c', text: 'C' }));
    await assert.rejects(result.current.handleClickButton(msgB, { id: 'b:c', text: 'BC' }));
  });
  assert.notEqual(
    sentKeys[beforeCollision],
    sentKeys[beforeCollision + 1],
    'distinct (msgId, buttonId) pairs containing colons must not share a retry key',
  );

  // Bounded map size: inserting 205 distinct failures evicts the earliest entry.
  const firstEvictableIndex = sentKeys.length;
  await rtl.act(async () => {
    for (let i = 0; i < 205; i++) {
      const m: ChatMessageView = { ...MSG, id: `m-${i}`, waMessageId: `wamid.cap-${i}` };
      await assert.rejects(result.current.handleClickButton(m, { id: 'btn', text: 'Btn' }));
    }
  });
  const evictedKey = sentKeys[firstEvictableIndex];
  const retryIndex = sentKeys.length;
  await rtl.act(async () => {
    const m0: ChatMessageView = { ...MSG, id: 'm-0', waMessageId: 'wamid.cap-0' };
    await assert.rejects(result.current.handleClickButton(m0, { id: 'btn', text: 'Btn' }));
  });
  assert.notEqual(sentKeys[retryIndex], evictedKey, 'oldest retry key must be evicted past the 200-entry bound');
});

test('useChatMessageActions preserves prompt locks across room close, chat switch, and session switch, and enforces the 500-entry bound', async () => {
  let callCount = 0;
  let resolvePending: ((ok: boolean) => void) | null = null;
  let hold = false;

  globalThis.fetch = (() => {
    callCount += 1;
    const okRes = () =>
      new Response(JSON.stringify({ messageId: `clicked-${callCount}`, timestamp: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    const errRes = () =>
      new Response(JSON.stringify({ message: 'temporary failure' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    if (hold) {
      hold = false;
      return new Promise<Response>(resolve => {
        resolvePending = ok => resolve(ok ? okRes() : errRes());
      });
    }
    return Promise.resolve(okRes());
  }) as typeof fetch;

  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, createElement(ToastProvider, null, children));

  const { result, rerender } = rtl.renderHook(
    ({ sessionId, chatId }: { sessionId: string; chatId: string | undefined }) =>
      useChatMessageActions({
        selectedSessionId: sessionId,
        activeChatId: chatId,
        selectedSessionPhone: '15550000000',
      }),
    { initialProps: { sessionId: 'sess-1', chatId: 'alice@c.us' as string | undefined }, wrapper },
  );

  // Start an in-flight click on (sess-1, alice@c.us).
  hold = true;
  let inflight!: Promise<void>;
  rtl.act(() => {
    inflight = result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' });
    // Synchronous duplicate click is ignored.
    void result.current.handleClickButton(MSG, { id: 'no', text: 'No' });
  });
  assert.equal(callCount, 1);
  assert.deepEqual(result.current.buttonPromptState['wamid.btn-1'], { loadingId: 'yes' });

  // Simulate room close (activeChat = null) -> reopen: lock survives.
  rerender({ sessionId: 'sess-1', chatId: undefined });
  assert.deepEqual(result.current.buttonPromptState, {});
  rerender({ sessionId: 'sess-1', chatId: 'alice@c.us' });
  assert.deepEqual(result.current.buttonPromptState['wamid.btn-1'], { loadingId: 'yes' });

  // Simulate session switch (sess-1 -> sess-2 -> sess-1): sess-2 stays isolated, sess-1 stays locked.
  rerender({ sessionId: 'sess-2', chatId: 'alice@c.us' });
  assert.equal(result.current.buttonPromptState['wamid.btn-1'], undefined);
  rerender({ sessionId: 'sess-1', chatId: 'alice@c.us' });
  assert.deepEqual(result.current.buttonPromptState['wamid.btn-1'], { loadingId: 'yes' });

  // Settle while closed (simulating tab switch away), then reopen -> shows settled state.
  rerender({ sessionId: 'sess-1', chatId: undefined });
  await rtl.act(async () => {
    resolvePending?.(true);
    await inflight;
  });
  rerender({ sessionId: 'sess-1', chatId: 'alice@c.us' });
  assert.deepEqual(result.current.buttonPromptState['wamid.btn-1'], { done: true, selectedId: 'yes' });

  // Bounded 500-entry settled map evicts oldest entry past 500 prompts.
  await rtl.act(async () => {
    for (let i = 0; i < 501; i++) {
      const m: ChatMessageView = { ...MSG, id: `cap-${i}`, waMessageId: `wamid.bound-${i}` };
      await result.current.handleClickButton(m, { id: 'ok', text: 'OK' });
    }
  });
  assert.equal(result.current.getButtonPromptState('wamid.btn-1'), undefined);
  assert.equal(result.current.getButtonPromptState('wamid.bound-0'), undefined);
  assert.deepEqual(result.current.getButtonPromptState('wamid.bound-500'), { done: true, selectedId: 'ok' });
});

test('what the presses on left out files came to is kept by session and chat, for the last 500 of them', () => {
  const { result, rerender } = rtl.renderHook(
    ({ sessionId, chatId }: { sessionId: string; chatId: string | undefined }) => useMediaFetches(sessionId, chatId),
    { initialProps: { sessionId: 'sess-1', chatId: 'alice@c.us' as string | undefined } },
  );
  const noteInAlice = result.current.noteMediaFetch;
  rtl.act(() => noteInAlice('wamid.1', 'loading'));
  assert.deepEqual(result.current.mediaFetchOf('wamid.1'), { status: 'loading', found: 0 });

  // A press ends in the chat it was made in, whichever is open by then.
  rerender({ sessionId: 'sess-1', chatId: undefined });
  assert.equal(result.current.mediaFetchOf('wamid.1'), undefined);
  rerender({ sessionId: 'sess-1', chatId: 'bob@c.us' });
  rtl.act(() => noteInAlice('wamid.1', undefined, true));
  assert.equal(result.current.mediaFetchOf('wamid.1'), undefined);
  rerender({ sessionId: 'sess-2', chatId: 'alice@c.us' });
  assert.equal(result.current.mediaFetchOf('wamid.1'), undefined);
  rerender({ sessionId: 'sess-1', chatId: 'alice@c.us' });
  assert.deepEqual(result.current.mediaFetchOf('wamid.1'), { status: undefined, found: 1 });

  // A later press that fails keeps the count, which one that finds the file raises.
  rtl.act(() => noteInAlice('wamid.1', { reason: 'later' }));
  rtl.act(() => noteInAlice('wamid.1', undefined, true));
  assert.deepEqual(result.current.mediaFetchOf('wamid.1'), { status: undefined, found: 2 });

  rtl.act(() => {
    for (let n = 0; n < 500; n++) noteInAlice(`wamid.next-${n}`, 'unavailable');
  });
  assert.equal(result.current.mediaFetchOf('wamid.1'), undefined);
  assert.equal(result.current.mediaFetchOf('wamid.next-0')?.status, 'unavailable');
});

test('handleStoreMedia notes a fetched file on the marker of its message, and only there', async () => {
  const { messagesQueryKey } = await import('./useChatMessages.ts');
  const key = messagesQueryKey('sess-1', 'alice@c.us');
  const reactions = { 'bob@c.us': '👍' };
  const marker: ChatMessageView = {
    ...MSG,
    id: 'db-old',
    waMessageId: 'wamid.old',
    type: 'document',
    metadata: { reactions, media: { mimetype: '', omitted: true } },
  };
  const held: ChatMessageView = {
    ...MSG,
    id: 'db-held',
    waMessageId: 'wamid.held',
    type: 'image',
    metadata: { media: { mimetype: 'image/jpeg', data: 'eA==' } },
  };
  queryClient.setQueryDefaults(key, { gcTime: Infinity });
  queryClient.setQueryData(key, { pages: [{ db: [marker, held], history: [] }], pageParams: [0] });
  const rows = () => queryClient.getQueryData<{ pages: Array<{ db: ChatMessageView[] }> }>(key)?.pages[0].db ?? [];

  const calls: string[] = [];
  const answers: Array<[number, Record<string, unknown>]> = [
    [422, { message: 'refused', code: 'REFUSED_BY_SETTING', setting: 'MESSAGE_RETENTION_DAYS' }],
    [200, { mimetype: 'application/pdf', sizeBytes: 9, filename: 'a.pdf', fetched: true }],
    [200, { mimetype: 'image/jpeg', sizeBytes: 1, fetched: false }],
  ];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method} ${new URL(String(input), 'http://localhost').pathname}`);
    const [status, body] = answers.shift() ?? [500, {}];
    return Promise.resolve(
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
    );
  }) as typeof fetch;
  const { result } = renderActions();

  // A refusal reaches the caller with the setting it names, and leaves the message as it was.
  await rtl.act(async () => {
    await assert.rejects(result.current.handleStoreMedia('wamid.old'), {
      status: 422,
      setting: 'MESSAGE_RETENTION_DAYS',
    });
  });
  assert.deepEqual(rows(), [marker, held]);

  await rtl.act(async () => {
    await result.current.handleStoreMedia('wamid.old');
  });
  const { media, ...others } = rows()[0].metadata ?? {};
  assert.equal(media?.omitted, true);
  assert.equal(media?.filename, 'a.pdf');
  assert.equal(media?.sizeBytes, 9);
  assert.deepEqual(others, { reactions });

  // A message whose bytes the list got meanwhile keeps them.
  await rtl.act(async () => {
    await result.current.handleStoreMedia('wamid.held');
  });
  assert.deepEqual(rows()[1], held);
  const chat = `/api/sessions/sess-1/messages/${encodeURIComponent('alice@c.us')}`;
  assert.deepEqual(calls, [
    `POST ${chat}/wamid.old/media`,
    `POST ${chat}/wamid.old/media`,
    `POST ${chat}/wamid.held/media`,
  ]);
});
