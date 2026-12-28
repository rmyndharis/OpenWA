import '../test-helpers/register-hooks.ts';
import { test, before, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Chat } from '../services/api.ts';
import type { ChatsSessionList } from './useChatsSessionList.ts';
import type { useChatMarkRead as useChatMarkReadFn } from './useChatMarkRead.ts';
import type { messagesQueryKey as messagesQueryKeyFn } from './useChatMessages.ts';
import type { ToastActionsContext as ToastActionsContextType } from './useToast.ts';

type RTL = typeof import('@testing-library/react');

let rtl: RTL;
let useChatMarkRead: typeof useChatMarkReadFn;
let messagesQueryKey: typeof messagesQueryKeyFn;
let ToastActionsContext: typeof ToastActionsContextType;
const clients: QueryClient[] = [];

const noopToast = {
  addToast: () => undefined,
  removeToast: () => undefined,
  success: () => undefined,
  error: () => undefined,
  warning: () => undefined,
  info: () => undefined,
};

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  window.sessionStorage.setItem('openwa_api_key_id', 'key-mark-read-1');
  rtl = await import('@testing-library/react');
  ({ useChatMarkRead } = await import('./useChatMarkRead.ts'));
  ({ messagesQueryKey } = await import('./useChatMessages.ts'));
  ({ ToastActionsContext } = await import('./useToast.ts'));
});

afterEach(async () => {
  mock.timers.reset();
  rtl.cleanup();
  for (const client of clients.splice(0)) {
    await client.cancelQueries();
    client.clear();
  }
});

function makeChat(id: string, unreadCount: number): Chat {
  return {
    id,
    name: id,
    isGroup: false,
    kind: 'individual',
    unreadCount,
    timestamp: 1_700_000_000,
    lastMessage: 'hello',
    archived: false,
    pinned: false,
    muted: false,
  };
}

function makeHarness(chats: Chat[], sessionId = 's1') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const readCalls: string[] = [];
  const unreadCalls: Array<{ chatId: string; unreadCount: number }> = [];
  const sessionList = {
    selectedSessionId: sessionId,
    activeChatIdRef: { current: undefined as string | undefined },
    chatsRef: { current: chats },
    listedSessionRef: { current: sessionId },
    markRowRead: (chatId: string) => {
      readCalls.push(chatId);
    },
    markRowUnread: (chatId: string, unreadCount: number) => {
      unreadCalls.push({ chatId, unreadCount });
    },
  } as unknown as ChatsSessionList;

  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(ToastActionsContext.Provider, { value: noopToast }, children),
    );

  return { client, sessionList, readCalls, unreadCalls, wrapper };
}

test('leaving a manually marked-unread (-1) chat before its thread loads restores unreadCount -1', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const manualUnreadChat = makeChat('15550001111@c.us', -1);
  const alreadyReadChat = makeChat('15550002222@c.us', 0);
  const { client, sessionList, readCalls, unreadCalls, wrapper } = makeHarness([manualUnreadChat, alreadyReadChat]);

  // Seed both thread queries as unseen (query entry exists with data === undefined).
  client.getQueryCache().build(client, { queryKey: messagesQueryKey('s1', manualUnreadChat.id) });
  client.getQueryCache().build(client, { queryKey: messagesQueryKey('s1', alreadyReadChat.id) });

  const { rerender } = rtl.renderHook(
    ({ activeChat }: { activeChat: Chat | null }) =>
      useChatMarkRead({
        sessionList,
        activeChat,
        canMarkRead: true,
        engineType: 'baileys',
        messages: [],
        loadingMessages: true,
        messagesError: false,
      }),
    { initialProps: { activeChat: manualUnreadChat as Chat | null }, wrapper },
  );

  assert.deepEqual(readCalls, [manualUnreadChat.id]);

  // Leave the manually marked-unread chat before its thread renders, moving to an already-read chat.
  rerender({ activeChat: alreadyReadChat });
  rerender({ activeChat: null });

  // Fire the coalesced mark-read timer; both left while unseen, only the -1 chat is restored.
  rtl.act(() => mock.timers.tick(1_000));
  assert.deepEqual(unreadCalls, [{ chatId: manualUnreadChat.id, unreadCount: -1 }]);
});

test('initial message load failure on a manually marked-unread (-1) chat restores unreadCount -1', () => {
  const manualUnreadChat = makeChat('15550003333@c.us', -1);
  const { client, sessionList, readCalls, unreadCalls, wrapper } = makeHarness([manualUnreadChat]);
  client.getQueryCache().build(client, { queryKey: messagesQueryKey('s1', manualUnreadChat.id) });

  const { rerender } = rtl.renderHook(
    ({ loadingMessages, messagesError }: { loadingMessages: boolean; messagesError: boolean }) =>
      useChatMarkRead({
        sessionList,
        activeChat: manualUnreadChat,
        canMarkRead: true,
        engineType: 'baileys',
        messages: [],
        loadingMessages,
        messagesError,
      }),
    { initialProps: { loadingMessages: true, messagesError: false }, wrapper },
  );

  assert.deepEqual(readCalls, [manualUnreadChat.id]);
  assert.deepEqual(unreadCalls, []);

  // Initial load fails while thread data is still undefined.
  rerender({ loadingMessages: false, messagesError: true });
  assert.deepEqual(unreadCalls, [{ chatId: manualUnreadChat.id, unreadCount: -1 }]);
});

test('initial message load failure on a chat with unreadCount 0 does not mark it unread', () => {
  const readChat = makeChat('15550004444@c.us', 0);
  const { client, sessionList, unreadCalls, wrapper } = makeHarness([readChat]);
  client.getQueryCache().build(client, { queryKey: messagesQueryKey('s1', readChat.id) });

  const { rerender } = rtl.renderHook(
    ({ loadingMessages, messagesError }: { loadingMessages: boolean; messagesError: boolean }) =>
      useChatMarkRead({
        sessionList,
        activeChat: readChat,
        canMarkRead: true,
        engineType: 'baileys',
        messages: [],
        loadingMessages,
        messagesError,
      }),
    { initialProps: { loadingMessages: true, messagesError: false }, wrapper },
  );

  rerender({ loadingMessages: false, messagesError: true });
  assert.deepEqual(unreadCalls, []);
});

test('a read without an answer is reported in the words of the page, not in those of the browser', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('Failed to fetch')));
  const warning = t.mock.method(noopToast, 'warning');
  const chat = makeChat('15550005555@c.us', 1);
  const { sessionList, wrapper } = makeHarness([chat]);
  rtl.renderHook(
    () =>
      useChatMarkRead({
        sessionList,
        activeChat: chat,
        canMarkRead: true,
        engineType: 'baileys',
        messages: [],
        loadingMessages: false,
        messagesError: false,
      }),
    { wrapper },
  );
  t.mock.timers.tick(1_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(
    warning.mock.calls.map(call => call.arguments),
    [['chats.errors.markRead', 'toast.connectionLost.message']],
  );
});
