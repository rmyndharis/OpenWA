import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Chat } from '../services/api.ts';
import { applyChatListFilter, type ChatListFilter } from '../utils/chatFilters.ts';
import type { ChatsSessionList } from './useChatsSessionList.ts';
import type { ChatMarkReadState } from './useChatMarkRead.ts';
import type { useChatRowActions as useChatRowActionsFn } from './useChatRowActions.ts';
import type { ToastActionsContext as ToastActionsContextType } from './useToast.ts';

type RTL = typeof import('@testing-library/react');

let rtl: RTL;
let useChatRowActions: typeof useChatRowActionsFn;
let ToastActionsContext: typeof ToastActionsContextType;
let RoleContext: (typeof import('./useRole.tsx'))['RoleContext'];
const clients: QueryClient[] = [];

const noopToast = {
  addToast: () => undefined,
  removeToast: () => undefined,
  success: () => undefined,
  error: () => undefined,
  warning: () => undefined,
  info: () => undefined,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  window.sessionStorage.setItem('openwa_api_key_id', 'key-row-actions-1');
  rtl = await import('@testing-library/react');
  ({ useChatRowActions } = await import('./useChatRowActions.ts'));
  ({ ToastActionsContext } = await import('./useToast.ts'));
  ({ RoleContext } = await import('./useRole.tsx'));
});

afterEach(async () => {
  rtl.cleanup();
  for (const client of clients.splice(0)) {
    await client.cancelQueries();
    client.clear();
  }
});

function makeChat(id: string): Chat {
  return {
    id,
    name: id,
    isGroup: false,
    kind: 'individual',
    unreadCount: 0,
    timestamp: 1_700_000_000,
    lastMessage: 'hi',
    archived: false,
    pinned: false,
    muted: false,
  };
}

function makeHarness(sessionId = 's1') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const patched: Array<{ sessionId: string; chatId: string; patch: Partial<Chat> }> = [];
  const sessionList = {
    selectedSessionId: sessionId,
    selectedSessionRef: { current: sessionId },
    activeChatIdRef: { current: undefined as string | undefined },
    setChats: () => undefined,
    chatsRequestRef: { current: 1 },
    deletedRowsRef: { current: new Map<string, number>() },
    loadChats: async () => true,
    applyChatPatch: (sid: string, chatId: string, patch: Partial<Chat>) => {
      patched.push({ sessionId: sid, chatId, patch });
    },
  } as unknown as ChatsSessionList;

  const markRead = {
    markChatRead: () => undefined,
    markReadCoalescer: {
      call: () => undefined,
      drop: () => undefined,
      flush: () => undefined,
      cancel: () => undefined,
    },
    readsInFlight: new Map<string, Promise<void>>(),
    keptUnread: new Set<string>(),
  } as unknown as ChatMarkReadState;

  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(ToastActionsContext.Provider, { value: noopToast }, children),
    );

  return { client, sessionList, markRead, patched, wrapper };
}

test('cached resolved phone for a non-active @lid chat preserves saved, blocked, save-contact, and Unknown filter state', async () => {
  const lidChat = makeChat('262813461250071@lid');
  const otherChat = makeChat('15550002222@c.us');
  const unmappedLidChat = makeChat('262813461250099@lid');
  const prevFetch = globalThis.fetch;
  const requests: Array<{ method: string; url: string; body?: string }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    requests.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined });
    if (url.includes('/contacts/blocked')) {
      return json(['15550006666@c.us']);
    }
    if (url.includes('/contacts?limit=')) {
      return json([{ id: '15550006666@c.us', isMyContact: true }]);
    }
    if (method === 'PUT' && url.includes('/contacts/15550006666%40c.us')) {
      return json({ success: true });
    }
    if (method === 'DELETE' && url.includes('/contacts/15550006666%40c.us/block')) {
      return json({ success: true });
    }
    return json({ message: `unexpected ${method} ${url}` }, 404);
  }) as typeof fetch;

  const { client, sessionList, markRead, patched, wrapper } = makeHarness('s1');
  // Populate cached resolved phone for lidChat as if it was previously opened or looked up.
  client.setQueryData(['resolvedPhone', 's1', lidChat.id], '15550006666');

  try {
    const { result } = rtl.renderHook(
      ({ activeChat, chatFilter }: { activeChat: Chat | null; chatFilter: ChatListFilter }) =>
        useChatRowActions({
          sessionList,
          activeChat,
          setActiveChat: () => undefined,
          setActiveTab: () => undefined,
          setContactInfoFor: () => undefined,
          canWrite: true,
          canReadContacts: true,
          chatFilter,
          resolvedPhoneData: undefined,
          markRead,
          chatUpdatedAtRef: { current: new Map() },
          chatUpdateArrivedRef: { current: new Map() },
        }),
      {
        // Active chat is another chat, not lidChat.
        initialProps: { activeChat: otherChat as Chat | null, chatFilter: 'unknown' as ChatListFilter },
        wrapper,
      },
    );

    await rtl.waitFor(() => {
      assert.equal(result.current.rowActions.isSavedContact?.(lidChat), true);
      assert.equal(result.current.rowActions.isBlocked?.(lidChat), true);
    });

    assert.equal(result.current.resolvedPhoneOf(lidChat), '15550006666');
    assert.equal(result.current.rowActions.canSaveContact?.(lidChat), true);
    assert.equal(result.current.rowActions.canSaveContact?.(unmappedLidChat), false);
    assert.equal(result.current.rowActions.isSavedContact?.(unmappedLidChat), false);
    assert.equal(result.current.rowActions.isBlocked?.(unmappedLidChat), false);

    // Unknown filter excludes the non-active @lid chat whose cached resolved phone is saved.
    const unknownList = applyChatListFilter(
      [lidChat, unmappedLidChat],
      'unknown',
      result.current.savedContactKeys,
      result.current.resolvedPhoneOf,
    );
    assert.deepEqual(
      unknownList.map(c => c.id),
      [unmappedLidChat.id],
    );

    // Saving the non-active @lid contact uses the cached resolved phone instead of silently returning.
    await rtl.act(async () => {
      await result.current.handleSaveContact(lidChat, 'Jane', 'Doe');
    });
    const upsertReq = requests.find(r => r.method === 'PUT' && r.url.includes('/contacts/15550006666%40c.us'));
    assert.ok(upsertReq, 'expected contactApi.upsert to target the cached resolved phone JID');
    assert.deepEqual(JSON.parse(upsertReq.body ?? '{}'), { firstName: 'Jane', lastName: 'Doe' });
    assert.deepEqual(patched, [{ sessionId: 's1', chatId: lidChat.id, patch: { name: 'Jane Doe' } }]);

    // Unblocking the non-active @lid contact targets the matched blocklist phone JID.
    rtl.act(() => {
      result.current.rowActions.onToggleBlock?.(lidChat);
    });
    await rtl.waitFor(() => {
      const unblockReq = requests.find(
        r => r.method === 'DELETE' && r.url.includes('/contacts/15550006666%40c.us/block'),
      );
      assert.ok(unblockReq, 'expected contactApi.unblock to target the matched phone JID');
    });
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('active @lid chat falls back to resolvedPhoneData when the query cache has no entry', () => {
  const lidChat = makeChat('262813461250088@lid');
  const { sessionList, markRead, wrapper } = makeHarness('s1');

  const { result } = rtl.renderHook(
    () =>
      useChatRowActions({
        sessionList,
        activeChat: lidChat,
        setActiveChat: () => undefined,
        setActiveTab: () => undefined,
        setContactInfoFor: () => undefined,
        canWrite: false,
        canReadContacts: false,
        chatFilter: 'all',
        resolvedPhoneData: '15550007777',
        markRead,
        chatUpdatedAtRef: { current: new Map() },
        chatUpdateArrivedRef: { current: new Map() },
      }),
    { wrapper },
  );

  assert.equal(result.current.resolvedPhoneOf(lidChat), '15550007777');
  assert.equal(result.current.rowActions.canSaveContact?.(lidChat), true);
});

test('non-string cached resolvedPhone values are ignored instead of crashing row actions', () => {
  const lidChat = makeChat('262813461250090@lid');
  const { client, sessionList, markRead, wrapper } = makeHarness('s1');
  client.setQueryData(['resolvedPhone', 's1', lidChat.id], { unexpected: 123 });

  const { result } = rtl.renderHook(
    () =>
      useChatRowActions({
        sessionList,
        activeChat: null,
        setActiveChat: () => undefined,
        setActiveTab: () => undefined,
        setContactInfoFor: () => undefined,
        canWrite: false,
        canReadContacts: false,
        chatFilter: 'all',
        resolvedPhoneData: undefined,
        markRead,
        chatUpdatedAtRef: { current: new Map() },
        chatUpdateArrivedRef: { current: new Map() },
      }),
    { wrapper },
  );

  assert.equal(result.current.resolvedPhoneOf(lidChat), undefined);
  assert.equal(result.current.rowActions.canSaveContact?.(lidChat), false);
  assert.equal(result.current.rowActions.isBlocked?.(lidChat), false);
});

test('rowActions omits onGroupInfo when groups:read is in deniedPermissions', () => {
  const { client, sessionList, markRead } = makeHarness('s1');
  const deniedWrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        RoleContext.Provider,
        {
          value: {
            role: 'operator',
            setRole: () => undefined,
            isAdmin: false,
            isOperator: true,
            isViewer: false,
            canWrite: true,
            engineType: 'baileys',
            setEngineType: () => undefined,
            scoped: false,
            setScoped: () => undefined,
            deniedPermissions: ['groups:read'],
          },
        },
        createElement(ToastActionsContext.Provider, { value: noopToast }, children),
      ),
    );

  const { result } = rtl.renderHook(
    () =>
      useChatRowActions({
        sessionList,
        activeChat: null,
        setActiveChat: () => undefined,
        setActiveTab: () => undefined,
        setContactInfoFor: () => undefined,
        canWrite: true,
        canReadContacts: true,
        chatFilter: 'all',
        resolvedPhoneData: undefined,
        markRead,
        chatUpdatedAtRef: { current: new Map() },
        chatUpdateArrivedRef: { current: new Map() },
      }),
    { wrapper: deniedWrapper },
  );

  assert.equal(result.current.rowActions.onGroupInfo, undefined);
});
