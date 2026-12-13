import { useState, useEffect, useCallback, useRef, useLayoutEffect } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type { Session, Chat, Channel, SearchHit } from '../services/api';
import { phoneContactId } from '../utils/chatFilters';
import { isRenderableMessage, timestampOf, type ChatMessageView } from '../utils/chatMessages';
import type { DayJump } from '../components/chats/RoomSearch';
import { useToastActions } from './useToast';
import type { ChatsSessionList } from './useChatsSessionList';

interface UseChatSearchJumpParams {
  sessionList: ChatsSessionList;
  activeChat: Chat | null;
  setActiveChat: Dispatch<SetStateAction<Chat | null>>;
  setActiveTab: Dispatch<SetStateAction<'chats' | 'channels' | 'status'>>;
  setActiveChannel: Dispatch<SetStateAction<Channel | null>>;
  setActiveStatusContactId: Dispatch<SetStateAction<string | null>>;
  switchTab: (tab: 'chats' | 'channels' | 'status') => void;
  openAlertRef: RefObject<(sessionId: string, chatId: string, messageId: string) => void>;
  messages: ChatMessageView[];
  loadingMessages: boolean;
  hasMoreMessages: boolean | undefined;
  messagesContainerRef: RefObject<HTMLDivElement | null>;
  showRow: (row: HTMLElement) => void;
}

export function useChatSearchJump({
  sessionList,
  activeChat,
  setActiveChat,
  setActiveTab,
  setActiveChannel,
  setActiveStatusContactId,
  switchTab,
  openAlertRef,
  messages,
  loadingMessages,
  hasMoreMessages,
  messagesContainerRef,
  showRow,
}: UseChatSearchJumpParams) {
  const {
    selectedSessionId,
    setSelectedSessionId,
    sessions,
    chats,
    chatsRef,
    listedSessionRef,
    loadingChats,
    chatsFailure,
    readSessions,
    activeChatIdRef,
    findListedChat,
  } = sessionList;
  const { t } = useTranslation();
  const { error: showErrorToast, warning: showWarningToast } = useToastActions();

  // Reach the translator and error toast through a ref so language switches do not change callback identity.
  const loadErrorRef = useRef({ t, showErrorToast });
  useEffect(() => {
    loadErrorRef.current = { t, showErrorToast };
  });
  const showLoadError = useCallback((key: string, err: unknown) => {
    const current = loadErrorRef.current;
    current.showErrorToast(current.t(key), err instanceof Error ? err.message : undefined);
  }, []);

  // Global search: jump to a hit's chat (and best-effort scroll to the message).
  // A cross-session hit switches session, which asynchronously reloads the chats list, so the
  // target chat may not be available at click time. pendingHitRef carries the intent across that
  // async gap: the chat-select effect picks it up once the list lands, and the scroll effect runs
  // once the messages have rendered. `opened` marks a hit whose chat has been opened, so the user
  // leaving that chat before its thread renders drops the hit instead of being sent back into it.
  // `resolving` marks a hit whose chat is being looked up (see findHitChat), so the effect below does not ask again.
  const pendingHitRef = useRef<{
    sessionId: string;
    chatId: string;
    waMessageId: string;
    opened?: boolean;
    resolving?: boolean;
  } | null>(null);
  // Bumped with every hit, so a hit in the chat already open still re-runs the scroll effect, where
  // every other state it sets is unchanged and React skips the render.
  const [hitSeq, setHitSeq] = useState(0);
  // The click being handled: a newer hit replaces it, so a hit that waited for the session list can tell it was overtaken.
  const hitClickRef = useRef<object | null>(null);
  // Moves whenever another session or chat is chosen. A continuation of a hit that began before can tell it was overtaken,
  // also when the choice came back to where it began: the ids alone would then look as if nothing had happened.
  const hitContextRef = useRef(0);
  useLayoutEffect(() => {
    hitContextRef.current += 1;
  }, [selectedSessionId, activeChat?.id]);
  // A hit still looking up its chat when the page is left has nothing to open it in: ending it also ends its lookup, and
  // the continuation of a click that waited for the session list says nothing on the page that replaced this one.
  useEffect(
    () => () => {
      pendingHitRef.current = null;
      hitClickRef.current = null;
    },
    [],
  );

  // The listed chat a hit was found in. A stored row keeps the chat id it was written with, which can be another
  // spelling of a listed chat: an API send to the raw `@s.whatsapp.net` form, or to the phone of a contact the list
  // holds under its @lid. The thread read takes those as one chat, and so does this.
  const findHitChat = useCallback(
    async (chatId: string, isWanted?: () => boolean): Promise<Chat | undefined> => {
      const listed = chatsRef.current.find(c => c.id === chatId);
      if (listed || !phoneContactId(chatId)) return listed;
      const id = await findListedChat(chatId, isWanted).catch(() => null);
      return id === null ? undefined : chatsRef.current.find(c => c.id === id);
    },
    [chatsRef, findListedChat],
  );

  // Opens a hit's chat and keeps the hit under the id the list holds the chat by, which is what the scroll below and
  // the effect that drops a hit the user left compare the open chat with. A hit whose chat is not found in the list (only
  // the newest LID_CHATS_SEARCHED privacy-id chats are asked for their phone) is dropped with a notice, so the click is
  // not left without an answer.
  const openHitChat = useCallback(
    (pending: { sessionId: string; waMessageId: string }, chat: Chat | undefined) => {
      if (!chat) {
        pendingHitRef.current = null;
        showWarningToast(t('chats.errors.searchHitChatNotListed'));
        return;
      }
      if (chat.kind === 'channel') {
        // Channels render their own read-only list on the Channels tab, not via activeChat: the
        // hit's message-highlight is intentionally dropped here since that pane has no per-message scroll target.
        switchTab('channels');
        pendingHitRef.current = null;
        return;
      }
      setActiveTab(chat.kind === 'status' ? 'status' : 'chats');
      setActiveChat(chat);
      setActiveChannel(null);
      setActiveStatusContactId(null);
      pendingHitRef.current = {
        sessionId: pending.sessionId,
        chatId: chat.id,
        waMessageId: pending.waMessageId,
        opened: true,
      };
      // The chat may be the open one under another spelling, where nothing else changes.
      setHitSeq(n => n + 1);
    },
    [switchTab, setActiveTab, setActiveChat, setActiveChannel, setActiveStatusContactId, showWarningToast, t],
  );

  // The in-chat search scrolls the open thread itself. Its chat is the one on screen, so a hit needs none of the list
  // lookup a sidebar hit goes through, and only a row the thread has drawn can be scrolled to: false says none matched.
  const scrollToRow = (matches: (row: HTMLElement) => boolean): boolean => {
    const rows = messagesContainerRef.current?.querySelectorAll<HTMLElement>('[data-scroll-anchor]');
    const row = Array.from(rows ?? []).find(matches);
    if (row) showRow(row);
    return row !== undefined;
  };

  // The day jump of the in-chat search (the API needs text to search, so a day alone is answered from the thread).
  // It reads the rows the thread draws, dated as the thread dates them, so it lands on the row under that day's
  // separator. A day with no such row is either further back than what is loaded, which scrolling up fetches, or one
  // the chat has no message of.
  const handleRoomJumpToDate = (bounds: { dateFrom: number; dateTo: number }): DayJump => {
    const drawn = messages.filter(isRenderableMessage);
    const first = drawn.find(m => {
      const ms = timestampOf(m) * 1000;
      return ms >= bounds.dateFrom && ms <= bounds.dateTo;
    });
    if (first && scrollToRow(row => row.dataset.scrollAnchor === first.id)) return 'shown';
    const beforeLoaded = drawn.length === 0 || bounds.dateTo < timestampOf(drawn[0]) * 1000;
    return hasMoreMessages && beforeLoaded ? 'older' : 'none';
  };

  const handleSearchHit = useCallback(
    async (hit: Pick<SearchHit, 'sessionId' | 'chatId' | 'waMessageId'>) => {
      // A newer hit, another session or another chat chosen while the session list is read takes over from this click.
      const click = {};
      hitClickRef.current = click;
      // The hit before it is over, wherever its own lookup has got: it must not open a room that this click would then
      // take for the user's own choice.
      pendingHitRef.current = null;
      const contextAtClick = hitContextRef.current;
      const overtaken = () => hitClickRef.current !== click || hitContextRef.current !== contextAtClick;
      // Search covers stored messages of every session, but the page can only open a ready one, and
      // its list is read on mount. A session missing from it is looked up again, since it may have
      // connected since; one that still is not ready is refused rather than selected with no chats.
      if (hit.sessionId !== selectedSessionId && !sessions.some(s => s.id === hit.sessionId && s.status === 'ready')) {
        let listed: Session[];
        try {
          listed = await readSessions();
        } catch (err) {
          if (!overtaken()) showLoadError('chats.errors.loadSessions', err);
          return;
        }
        if (overtaken()) return;
        if (!listed.some(s => s.id === hit.sessionId && s.status === 'ready')) {
          pendingHitRef.current = null;
          showWarningToast(t('chats.errors.searchHitSessionNotReady'));
          return;
        }
      }
      const sameSession = hit.sessionId === selectedSessionId;
      // Only a list that landed for the hit's session can say whether it holds the chat. One still loading, or still
      // the previous session's, leaves the hit to the effect below, which resolves it once the list lands.
      const listReady = sameSession && !loadingChats && listedSessionRef.current === hit.sessionId;
      // A list that failed to load says nothing about the chat, and its banner already answers the click.
      if (listReady && chatsFailure !== null) {
        pendingHitRef.current = null;
        return;
      }
      const pending = {
        sessionId: hit.sessionId,
        chatId: hit.chatId,
        waMessageId: hit.waMessageId,
        resolving: listReady,
      };
      pendingHitRef.current = pending;
      setHitSeq(n => n + 1);
      if (!sameSession) {
        // Switching session triggers loadChats; the effect below selects the chat once the list lands.
        setSelectedSessionId(hit.sessionId);
        return;
      }
      if (!listReady) return;
      const openBefore = activeChatIdRef.current;
      const contextBefore = hitContextRef.current;
      // The lookup asks the gateway for the phones of privacy-id chats, so it ends, with no further request, as soon as the
      // answer would be dropped below.
      const chat = await findHitChat(
        hit.chatId,
        () => pendingHitRef.current === pending && hitContextRef.current === contextBefore,
      );
      // A newer hit, a session switch, or a chat the user opened while the lookup ran takes over from this one, also when
      // a room was opened and closed again and the open chat is what it was.
      if (
        pendingHitRef.current !== pending ||
        activeChatIdRef.current !== openBefore ||
        hitContextRef.current !== contextBefore
      ) {
        return;
      }
      openHitChat(pending, chat);
    },
    [
      selectedSessionId,
      setSelectedSessionId,
      sessions,
      loadingChats,
      chatsFailure,
      listedSessionRef,
      activeChatIdRef,
      readSessions,
      showLoadError,
      showWarningToast,
      t,
      findHitChat,
      openHitChat,
    ],
  );
  useLayoutEffect(() => {
    openAlertRef.current = (sessionId, chatId, waMessageId) => void handleSearchHit({ sessionId, chatId, waMessageId });
  });

  // After a session switch the chats list reloads: pick up the pending chat once it appears.
  // While the switch's list is loading, `chats` still holds the previous session's list, which can
  // list the same id (a shared group or contact) as a Chat object from the other account. A hit whose
  // chat the session's list lacks, or whose session the user left, is dropped: it would otherwise open
  // on its own once a later list holds that id.
  useEffect(() => {
    const pending = pendingHitRef.current;
    if (!pending) return;
    if (pending.sessionId !== selectedSessionId || (pending.opened && activeChat?.id !== pending.chatId)) {
      pendingHitRef.current = null;
      return;
    }
    if (loadingChats || listedSessionRef.current !== pending.sessionId || activeChat?.id === pending.chatId) return;
    if (pending.resolving) return;
    // The session's list failed to load: its banner answers, and the chat cannot be said to be missing from it.
    if (chatsFailure !== null) {
      pendingHitRef.current = null;
      return;
    }
    const resolving = { ...pending, resolving: true };
    pendingHitRef.current = resolving;
    const openBefore = activeChatIdRef.current;
    const contextBefore = hitContextRef.current;
    void findHitChat(
      pending.chatId,
      () => pendingHitRef.current === resolving && hitContextRef.current === contextBefore,
    ).then(chat => {
      if (
        pendingHitRef.current !== resolving ||
        activeChatIdRef.current !== openBefore ||
        hitContextRef.current !== contextBefore
      ) {
        return;
      }
      openHitChat(pending, chat);
    });
  }, [
    chats,
    loadingChats,
    chatsFailure,
    activeChat,
    selectedSessionId,
    listedSessionRef,
    activeChatIdRef,
    findHitChat,
    openHitChat,
  ]);

  // Best-effort scroll to the hit message. Runs as a layout effect (after useChatScrollPosition's
  // own restore on the same commit) so it overrides the bottom/saved jump with no visible flash.
  // Degrades silently to session+chat selection when the element isn't present: the message is
  // still visible in the conversation. Until the hit's session has its list on screen, a chat open
  // under the hit's chat id is not the one the hit opened.
  useLayoutEffect(() => {
    const pending = pendingHitRef.current;
    if (!pending || listedSessionRef.current !== pending.sessionId || activeChat?.id !== pending.chatId) return;
    if (loadingMessages || messages.length === 0) return;
    const container = messagesContainerRef.current;
    if (container) {
      const el = Array.from(container.querySelectorAll<HTMLElement>('[data-wa-message-id]')).find(
        row => row.dataset.waMessageId === pending.waMessageId,
      );
      // Through the hook, so that the pin the restore just made is not kept for a thread that has left its bottom.
      if (el && typeof el.scrollIntoView === 'function') showRow(el);
    }
    pendingHitRef.current = null;
  }, [activeChat, loadingMessages, messages, messagesContainerRef, listedSessionRef, showRow, hitSeq]);

  return {
    handleSearchHit,
    scrollToRow,
    handleRoomJumpToDate,
  };
}
