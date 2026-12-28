import { useState, useEffect, useCallback, useMemo, useLayoutEffect } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { sessionApi, type Chat } from '../services/api';
import { unacknowledgedIncomingIds, type ChatMessageView } from '../utils/chatMessages';
import { getActiveApiKeyId } from '../utils/authLifecycle';
import { wordReadError } from '../utils/timeoutText';
import { createTrailingCoalescer } from '../utils/trailingCoalescer';
import { useToastActions } from './useToast';
import { messagesQueryKey, flattenMessagePages, type MessagesData } from './useChatMessages';
import { readKey, type ChatsSessionList } from './useChatsSessionList';

// Quiet window for coalescing mark-as-read RPCs (see markReadCoalescer below).
const MARK_READ_DEBOUNCE_MS = 750;
// Most messages the gateway takes in one read (MarkChatReadDto).
const MARK_READ_MESSAGE_IDS_MAX = 100;

/**
 * Whether a chat's thread has loaded nothing so far, whether its load is still running or has failed: nobody has seen
 * what a read of the chat would acknowledge, so the read waits for the thread (see the effect on its state). A load
 * that is still running may fail after the read would have gone out, which is why it counts as unseen too.
 */
function threadUnseen(queryClient: QueryClient, sessionId: string, chatId: string): boolean {
  const state = queryClient.getQueryState(messagesQueryKey(sessionId, chatId));
  return state !== undefined && state.data === undefined;
}

interface UseChatMarkReadParams {
  sessionList: ChatsSessionList;
  activeChat: Chat | null;
  canMarkRead: boolean;
  engineType: string | null;
  messages: ChatMessageView[];
  loadingMessages: boolean;
  messagesError: boolean;
}

export function useChatMarkRead({
  sessionList,
  activeChat,
  canMarkRead,
  engineType,
  messages,
  loadingMessages,
  messagesError,
}: UseChatMarkReadParams) {
  const { selectedSessionId, activeChatIdRef, chatsRef, listedSessionRef, markRowRead, markRowUnread } = sessionList;
  const { t } = useTranslation();
  const { warning: showWarningToast } = useToastActions();
  const queryClient = useQueryClient();

  // Coalesce mark-as-read RPCs per chat: every incoming message in the visible chat raises a
  // read event, and a per-event POST sprays the gateway into 429s. One trailing call per chat
  // after a quiet window carries the same effect.
  // A chat marked unread takes no automatic read until it is opened again, and Mark as unread waits for a
  // read already sent: otherwise a read queued from the open room lands after the unread and undoes it.
  // Keyed by session and chat, since a session switch still flushes the previous session's reads.
  // A read due while the tab is hidden is withheld, since nobody has seen what it would acknowledge: it goes out
  // when the tab is visible again (see sendWithheldRead).
  const [readsInFlight] = useState(() => new Map<string, Promise<void>>());
  const [keptUnread] = useState(() => new Set<string>());
  const [withheldReads] = useState(() => new Set<string>());
  // The unread count each chat had when it was opened, for the row that comes back if its thread never shows.
  const [unreadAtOpen] = useState(() => new Map<string, number>());
  // The chat on screen, by its session, which a read that falls due later asks whether its chat was left (see the
  // layout effect that keeps it), and the chats it found left with their thread unseen, whose rows come back unread
  // in an effect, for the tick that says there are some.
  const [shown] = useState(() => new Map<string, string>());
  const [leftUnseen] = useState(() => new Set<string>());
  const [leftUnseenTick, setLeftUnseenTick] = useState(0);
  // Baileys acknowledges the messages a read names, and without any only the newest one it holds. A read names the
  // incoming messages of the thread that an earlier read has not acknowledged (the ones it named, per chat).
  const [acknowledged] = useState(() => new Map<string, Set<string>>());
  // The read the gateway last acknowledged for the chat on screen (see the effect that zeroes its row).
  const [readAck, setReadAck] = useState<{ sessionId: string; chatId: string } | null>(null);

  useLayoutEffect(() => {
    shown.clear();
    if (activeChat) shown.set(selectedSessionId, activeChat.id);
  });

  const markReadCoalescer = useMemo(
    () =>
      createTrailingCoalescer<string>(chatId => {
        const key = readKey(selectedSessionId, chatId);
        const unseen = threadUnseen(queryClient, selectedSessionId, chatId);
        if (document.visibilityState === 'hidden' || unseen) {
          withheldReads.add(key);
          // A chat left before its thread showed was not read: its row, cleared when it was opened, is unread again.
          if (unseen && shown.get(selectedSessionId) !== chatId && unreadAtOpen.has(key)) {
            leftUnseen.add(key);
            setLeftUnseenTick(tick => tick + 1);
          }
          return;
        }
        let named: string[] = [];
        if (engineType === 'baileys') {
          const thread = queryClient.getQueryData<MessagesData>(messagesQueryKey(selectedSessionId, chatId));
          named = unacknowledgedIncomingIds(
            thread ? flattenMessagePages(thread) : [],
            acknowledged.get(key) ?? new Set(),
            MARK_READ_MESSAGE_IDS_MAX,
          );
        }
        const read = sessionApi.markChatRead(selectedSessionId, chatId, named).then(
          result => {
            if (!result.success) return;
            // The chat still open has nothing unread now (see the effect on readAck).
            setReadAck({ sessionId: selectedSessionId, chatId });
            if (named.length === 0) return;
            const sent = acknowledged.get(key) ?? new Set<string>();
            for (const id of named) sent.add(id);
            acknowledged.set(key, sent);
          },
          err => {
            showWarningToast(
              t('chats.errors.markRead'),
              err instanceof Error ? wordReadError(err.message, t) : undefined,
            );
          },
        );
        readsInFlight.set(key, read);
        void read.finally(() => {
          if (readsInFlight.get(key) === read) readsInFlight.delete(key);
        });
      }, MARK_READ_DEBOUNCE_MS),
    [
      selectedSessionId,
      t,
      showWarningToast,
      readsInFlight,
      withheldReads,
      unreadAtOpen,
      shown,
      leftUnseen,
      acknowledged,
      engineType,
      queryClient,
    ],
  );

  // Flush pending trailing calls on unmount / session switch: the mark-as-read POST is
  // fire-and-forget (a failure only raises a warning toast), so firing on the way out is safe,
  // and dropping the pending call would leave the last messages of a quickly-exited chat unread.
  // The flush closure still references the PREVIOUS session on a session switch, which is exactly
  // where those queued reads belong. Logout removes the key before the page unmounts, though: a
  // read flushed then goes out keyless and its 401 reloads the login form, so drop it instead.
  useEffect(
    () => () => {
      if (getActiveApiKeyId()) markReadCoalescer.flush();
      else markReadCoalescer.cancel();
    },
    [markReadCoalescer],
  );

  // Marking a chat read is an operator write (chats:manage); a read-only key, or one blocked from it, would only collect
  // 403 toasts. A session switch rebuilds the coalescer for the new session, and until that session's list is on
  // screen the list is still the previous account's, so nothing is marked read.
  const markChatRead = useCallback(
    (chatId: string) => {
      if (keptUnread.has(readKey(selectedSessionId, chatId))) return;
      if (canMarkRead && listedSessionRef.current === selectedSessionId) markReadCoalescer.call(chatId);
    },
    [markReadCoalescer, canMarkRead, selectedSessionId, keptUnread, listedSessionRef],
  );

  // A list asked for before a read reached the gateway still counts what came before it, so once the gateway has
  // acknowledged the read the row of the chat still open is zeroed through the remembered patches, which keep the
  // zero over such a list. A chat that was left in the meantime keeps whatever count it has gathered since.
  useEffect(() => {
    if (readAck && canMarkRead && readAck.sessionId === selectedSessionId && readAck.chatId === activeChat?.id) {
      markRowRead(readAck.chatId);
    }
  }, [readAck, canMarkRead, selectedSessionId, activeChat?.id, markRowRead]);

  // The read withheld from a hidden tab is sent when the tab is visible again, if its chat is still the open one.
  useEffect(() => {
    const sendWithheldRead = () => {
      if (document.visibilityState === 'hidden') return;
      const open = activeChatIdRef.current;
      const withheld = open !== undefined && withheldReads.has(readKey(selectedSessionId, open));
      withheldReads.clear();
      if (!withheld) return;
      markChatRead(open);
      // The messages that came while the tab was hidden are counted unread by any list reloaded meanwhile, and
      // are read now: the row says so, as it does when the chat is opened.
      if (canMarkRead) markRowRead(open);
    };
    document.addEventListener('visibilitychange', sendWithheldRead);
    return () => document.removeEventListener('visibilitychange', sendWithheldRead);
  }, [selectedSessionId, markChatRead, markRowRead, canMarkRead, withheldReads, activeChatIdRef]);

  // Side effects when the active chat changes: mark-as-read on the gateway + clear sidebar unread badge.
  // The message-history fetch is driven by useChatMessages; scroll restoration is driven by
  // useChatScrollPosition (both keyed off activeChat?.id, the latter with the session too). Deliberately keying
  // off `activeChat?.id` (not the whole object) so a sidebar reshuffle that mutates the activeChat instance
  // doesn't re-fire the mark-as-read RPC for the same chat.
  useEffect(() => {
    if (!activeChat) return;
    // Opening a chat is what reads it again after Mark as unread.
    keptUnread.delete(readKey(selectedSessionId, activeChat.id));
    markChatRead(activeChat.id);
    // A key that cannot mark it read sends no mark-as-read, so the chat stays unread on the gateway;
    // clearing the badge here would only have the next chat-list load bring it back.
    if (canMarkRead) {
      const unread = chatsRef.current.find(c => c.id === activeChat.id)?.unreadCount ?? 0;
      unreadAtOpen.set(readKey(selectedSessionId, activeChat.id), unread);
      markRowRead(activeChat.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChat?.id, markChatRead, canMarkRead]);

  // The rows of the chats whose read fell due after they were left with their thread unseen come back unread: nobody
  // saw what they hold. The ones of another session are left to its own list, which asks the gateway.
  useEffect(() => {
    for (const key of leftUnseen) {
      const [sessionId, chatId] = key.split('\u0000');
      const unread = unreadAtOpen.get(key) ?? 0;
      if (sessionId === selectedSessionId && unread !== 0) markRowUnread(chatId, unread);
    }
    leftUnseen.clear();
  }, [leftUnseenTick, leftUnseen, unreadAtOpen, selectedSessionId, markRowUnread]);

  // A thread that has loaded nothing shows nothing, so the chat cleared on open was not read: a thread that fails to load
  // brings its badge back, and the read that was withheld while it loaded goes out, with the badge cleared again, once a
  // later load of the thread succeeds. A refresh that fails after the thread showed leaves what was read as it is.
  useEffect(() => {
    if (!activeChat || !canMarkRead || loadingMessages) return;
    const key = readKey(selectedSessionId, activeChat.id);
    if (messagesError && threadUnseen(queryClient, selectedSessionId, activeChat.id)) {
      const opened = unreadAtOpen.get(key) ?? 0;
      if (opened !== 0) markRowUnread(activeChat.id, opened);
      return;
    }
    if (messagesError || !withheldReads.delete(key)) return;
    markChatRead(activeChat.id);
    markRowRead(activeChat.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChat?.id, loadingMessages, messagesError, canMarkRead]);

  // On Baileys a read names the incoming messages of the thread. The read of an opened chat waits for its thread
  // (see threadUnseen), so it names what the thread holds; once the thread is there the chat is read again, which the
  // coalescer merges with the read that waited when the two are close.
  useEffect(() => {
    if (activeChat && engineType === 'baileys' && !loadingMessages && messages.length > 0) {
      markChatRead(activeChat.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChat?.id, loadingMessages, engineType]);

  return {
    markChatRead,
    markReadCoalescer,
    readsInFlight,
    keptUnread,
  };
}

export type ChatMarkReadState = ReturnType<typeof useChatMarkRead>;
