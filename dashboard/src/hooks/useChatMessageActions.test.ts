import '../test-helpers/register-hooks.ts';
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ChatMessageView } from '../utils/chatMessages.ts';

let rtl: typeof import('@testing-library/react');
let useChatMessageActions: (typeof import('./useChatMessageActions.ts'))['useChatMessageActions'];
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
  ({ useChatMessageActions } = await import('./useChatMessageActions.ts'));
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
  assert.ok(document.querySelector('.toast-error[role="alert"]'), 'expected error toast on HTTP 500');

  // Retry reuses the same key and clears it on success.
  nextStatus = 200;
  await rtl.act(async () => {
    await result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' });
  });
  assert.equal(sentKeys.length, 2);
  assert.equal(sentKeys[1], sentKeys[0], 'retry after 500 must reuse Idempotency-Key');

  // A later click after success mints a fresh key.
  await rtl.act(async () => {
    await result.current.handleClickButton(MSG, { id: 'yes', text: 'Yes' });
  });
  assert.equal(sentKeys.length, 3);
  assert.ok(sentKeys[2]);
  assert.notEqual(sentKeys[2], sentKeys[0], 'click after success must mint a fresh Idempotency-Key');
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
