import { useState, useEffect, useCallback, useRef, useMemo, useLayoutEffect } from 'react';
import type { RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { sessionApi, asMessageType, type Session, type Chat, type ChatKind } from '../services/api';
import { nextReconnectState } from '../utils/reconnectState';
import { contactKey } from '../utils/chatFilters';
import { applyIncomingToChatList } from '../utils/chatList';
import {
  applyMessageEdit,
  mergeDeliveryStatus,
  mergeReactionSnapshot,
  findRevokedIndex,
  byRowOf,
  patchMatchingMessage,
  byMessageId,
  isRenderableMessage,
  liveMessageMetadata,
  type ChatMessageView,
  type MessageMedia,
} from '../utils/chatMessages';
import { useWebSocket, type ChatUpdateEvent } from './useWebSocket';
import { useMessageAlerts } from './useMessageAlerts';
import { resolvedPhoneQuery } from './useResolvedPhone';
import { alertContent, shouldAlert, waitAtMost } from '../utils/messageAlerts';
import {
  createSessionFeedState,
  noteSessionFeedError,
  noteSessionFeedSubscribed,
  resetSessionFeedSubscriptions,
  subscribeSessionFeed,
} from '../utils/sessionFeedSubscription';
import { useToastActions } from './useToast';
import {
  useChatMessagesActions,
  updateCachedMessages,
  cachedSessionThreads,
  hasCachedSessionMessage,
  readThreadsAgain,
} from './useChatMessages';
import { createReloadCoalescer, type ReloadCoalescer } from '../utils/reloadCoalescer';
import { BACKGROUND_RELOAD_DEADLINE_MS, readKey, type ChatsSessionList } from './useChatsSessionList';

// How long an alert for a chat its list does not have yet waits for that list to be reloaded.
const ALERT_LIST_WAIT_MS = 8_000;
// How long a chat list is trusted for an alert's mute and archive. A change made on the phone, through the API or by
// another browser arrives as `chat.update`, and a reconnect loads the list again; an older list is still loaded again
// before a message is judged by it, for a frame lost with the connection still up. Each such load walks the whole list,
// and the gateway's default allows a client 1000 requests an hour, so the age is long enough for a busy session not to
// spend it.
const ALERT_LIST_MAX_AGE_MS = 10 * 60_000;
// The rooms the session on screen is joined to, and the part of them a session alerting off screen keeps.
const SESSION_EVENTS = [
  'message.received',
  'message.sent',
  'message.ack',
  'message.reaction',
  'message.revoked',
  'message.edited',
  'status.received',
  'chat.update',
];
const ALERT_EVENTS = ['message.received', 'message.revoked', 'chat.update'];

function lastRenderableIndex(thread: ChatMessageView[]): number {
  for (let i = thread.length - 1; i >= 0; i--) {
    if (isRenderableMessage(thread[i])) return i;
  }
  return -1;
}

interface IncomingWsMessage {
  id: string;
  chatId: string;
  from: string;
  to: string;
  body: string;
  type: string;
  timestamp: number;
  fromMe?: boolean;
  media?: MessageMedia;
  quotedMessage?: { id: string; body: string };
  // The backend emits `call` as a top-level field on the live `message.received` event (it's only
  // folded into `metadata` on the persisted/history path), so declare it here to carry it through.
  call?: { video: boolean; missed: boolean };
  /** Business prompt choices (Baileys); top-level on the live event, folded into metadata for the UI. */
  buttons?: Array<{ id: string; text: string }>;
  poll?: { name: string; options: string[]; allowMultipleAnswers: boolean };
  /** Edited before the gateway stored it; its `message.edited` came first, while no thread held it. */
  edited?: boolean;
  /** On a copy sent beside a photo or video: the id of the message it copies. */
  hdCopyOf?: string;
  metadata?: ChatMessageView['metadata'];
  kind?: ChatKind;
  /** Group poster: `from` is the group JID, so `contact`/`author` identify who actually sent it. */
  contact?: { id?: string; name?: string; pushName?: string };
  author?: string;
}

interface UseChatsRealtimeSyncParams {
  sessionList: ChatsSessionList;
  activeChat: Chat | null;
  canMarkRead: boolean;
  canReadContacts: boolean;
  alertsAvailable: boolean;
  markChatRead: (chatId: string) => void;
  onMessageAppended: (direction: 'incoming' | 'outgoing') => void;
  /** The open chat, opened by its number, is kept under the contact's `lid`. */
  onChatMoved: (sessionId: string, chatId: string, lid: string, arrived: ChatMessageView) => Promise<void>;
  openAlertRef: RefObject<(sessionId: string, chatId: string, messageId: string) => void>;
}

export function useChatsRealtimeSync({
  sessionList,
  activeChat,
  canMarkRead,
  canReadContacts,
  alertsAvailable,
  markChatRead,
  onMessageAppended,
  onChatMoved,
  openAlertRef,
}: UseChatsRealtimeSyncParams) {
  const {
    selectedSessionId,
    setSelectedSessionId,
    listedSessionIds,
    listedSessionsRef,
    setListedSessions,
    selectedSessionRef,
    relistRef,
    relistSessions,
    activeChatIdRef,
    setChats,
    chatsRef,
    chatsOwnerRef,
    chatsBySessionRef,
    alertRoomsRef,
    alertWalksRef,
    chatsRequestRef,
    liveRowsRef,
    listLoadedAtRef,
    walkAsksRef,
    listForcedRef,
    commitWaitersRef,
    requestCommit,
    mayWalkFor,
    noteWalk,
    reloadChatsInBackground,
    applyChatPatch,
    markRowRead,
  } = sessionList;
  const { t } = useTranslation();
  const { warning: showWarningToast } = useToastActions();
  const queryClient = useQueryClient();
  const { appendMessage } = useChatMessagesActions();

  // A notification's click opens its message the way a search hit does (handleSearchHit): in the session it
  // came from, switching to it when another is on screen.
  const openAlert = useCallback(
    (sessionId: string, chatId: string, messageId: string) => openAlertRef.current(sessionId, chatId, messageId),
    [openAlertRef],
  );
  const messageAlerts = useMessageAlerts(selectedSessionId, activeChat?.id, openAlert);
  const { alert: alertMessage, isEnabled: isAlertsOn, withdraw: withdrawAlert } = messageAlerts;
  const isAlertEnabled = useCallback((id: string) => alertsAvailable && isAlertsOn(id), [alertsAvailable, isAlertsOn]);
  // Whether a session left now stays joined for its alerts, as the alert rooms effect decides, for the cleanup of the
  // session's own rooms, which runs before that effect.
  const keepsAlertRoomsRef = useRef<(id: string) => boolean>(() => false);
  useLayoutEffect(() => {
    keepsAlertRoomsRef.current = id =>
      isAlertEnabled(id) && listedSessionsRef.current.some(session => session.id === id);
  });

  // The chat lists of the sessions alerting while another is on screen, reloaded one walk at a time per session, each
  // abandoned at the deadline and all when the page is left.
  const alertListLoadsRef = useRef(new Set<AbortController>());
  const alertListReloadsRef = useRef(new Map<string, ReloadCoalescer>());
  const reloadAlertList = useCallback(
    (sessionId: string): Promise<boolean> => {
      let reload = alertListReloadsRef.current.get(sessionId);
      if (!reload) {
        reload = createReloadCoalescer(
          async deadline => {
            const controller = new AbortController();
            deadline.addEventListener('abort', () => controller.abort(), { once: true });
            alertListLoadsRef.current.add(controller);
            const lists = chatsBySessionRef.current;
            const walk = { held: lists.get(sessionId), patches: [] as Array<[string, Partial<Chat>]> };
            alertWalksRef.current.set(sessionId, walk);
            const askedAt = Date.now();
            const asksBefore = walkAsksRef.current.count;
            try {
              const rows = await sessionApi.getChats(sessionId, controller.signal);
              // A session no longer alerting off screen keeps no list, and one handed over while this walk was out (a
              // visit) is newer than what the walk read. A mute or archive made meanwhile, here, in another tab or
              // elsewhere, is newer too and goes over the rows; one to a chat the rows lack leaves the list to be loaded
              // again before a message is judged by it, as handleChatUpdate asks.
              if (alertRoomsRef.current.has(sessionId) && lists.get(sessionId) === walk.held) {
                const patch = (list: Chat[], [chatId, change]: [string, Partial<Chat>]) =>
                  list.map(c => (c.id === chatId ? { ...c, ...change } : c));
                lists.set(sessionId, walk.patches.reduce(patch, rows));
                if (walk.patches.every(([chatId]) => rows.some(c => c.id === chatId))) {
                  noteWalk(sessionId, askedAt, asksBefore, rows);
                } else listLoadedAtRef.current.delete(sessionId);
              }
              return true;
            } catch {
              noteWalk(sessionId, askedAt, asksBefore, null);
              return false;
            } finally {
              alertListLoadsRef.current.delete(controller);
              if (alertWalksRef.current.get(sessionId) === walk) alertWalksRef.current.delete(sessionId);
            }
          },
          { deadlineMs: BACKGROUND_RELOAD_DEADLINE_MS },
        );
        alertListReloadsRef.current.set(sessionId, reload);
      }
      return reload.run();
    },
    [alertRoomsRef, alertWalksRef, chatsBySessionRef, listLoadedAtRef, noteWalk, walkAsksRef],
  );
  useEffect(() => {
    const loads = alertListLoadsRef.current;
    const reloads = alertListReloadsRef.current;
    return () => {
      for (const reload of reloads.values()) reload.cancel();
      for (const load of loads) load.abort();
    };
  }, []);

  // Announces a new message when its session has alerts on. Mute, archive and title come from the session's chat list;
  // a chat the list does not have yet, or a list older than ALERT_LIST_MAX_AGE_MS, waits, at most ALERT_LIST_WAIT_MS,
  // for the list to be reloaded (`onScreenReload` is the reload the list on screen already runs for it), unless
  // mayWalkFor holds the walk back.
  const announceMessage = useCallback(
    (event: { sessionId: string; timestamp?: string }, msg: IncomingWsMessage, onScreenReload?: Promise<boolean>) => {
      const { sessionId } = event;
      if (!isAlertEnabled(sessionId)) return;
      // The gateway dates the frame, so a browser clock that is off does not make a fresh message late, or an old one fresh.
      const now = Date.parse(event.timestamp ?? '') || Date.now();
      // The rows on screen while they are the selected session's own, else the list kept for the session.
      const listedChat = () =>
        (sessionId === selectedSessionRef.current && chatsOwnerRef.current === sessionId
          ? chatsRef.current
          : chatsBySessionRef.current.get(sessionId)
        )?.find(c => c.id === msg.chatId);
      // Who is looking at the page, read when a message is judged: it can change while one waits for a list.
      const looking = () => ({
        attended: document.visibilityState === 'visible' && document.hasFocus(),
        openChatId: sessionId === selectedSessionRef.current ? activeChatIdRef.current : undefined,
      });
      const judge = (chat: Chat | undefined) => {
        if (!shouldAlert(msg, { chat, ...looking(), now })) return;
        alertMessage({
          sessionId,
          messageId: msg.id,
          chatId: msg.chatId,
          ...alertContent(msg, chat, type =>
            t(`chats.messageType.${type}`, { defaultValue: t('chats.messageType.unknown') }),
          ),
        });
      };
      const chat = listedChat();
      const fresh = Date.now() - (listLoadedAtRef.current.get(sessionId) ?? 0) < ALERT_LIST_MAX_AGE_MS;
      // A message that is not announced whatever its chat (an own one, a deleted one, a call, a status, a late one, one
      // in the chat on screen while the page has the focus) waits for no list.
      if (
        (chat && fresh) ||
        !shouldAlert(msg, { ...looking(), now }) ||
        (!onScreenReload && !mayWalkFor(sessionId, msg.chatId))
      ) {
        judge(chat);
        return;
      }
      const screenReload =
        onScreenReload ?? (sessionId === selectedSessionRef.current ? reloadChatsInBackground(sessionId) : undefined);
      // The list on screen is read once the reload has committed. A reload that failed, or that a newer list overtook,
      // commits nothing itself, so a render is asked for rather than waiting out the limit.
      const reloaded: Promise<unknown> = screenReload
        ? screenReload.then(
            () =>
              new Promise<void>(done => {
                commitWaitersRef.current.push(done);
                requestCommit();
              }),
          )
        : reloadAlertList(sessionId);
      void waitAtMost(reloaded, ALERT_LIST_WAIT_MS).then(() => judge(listedChat()));
    },
    [
      isAlertEnabled,
      alertMessage,
      mayWalkFor,
      reloadAlertList,
      reloadChatsInBackground,
      t,
      selectedSessionRef,
      chatsOwnerRef,
      chatsRef,
      chatsBySessionRef,
      activeChatIdRef,
      listLoadedAtRef,
      commitWaitersRef,
      requestCommit,
    ],
  );

  const handleIncomingMessage = useCallback(
    (event: { sessionId: string; message: Record<string, unknown>; timestamp?: string }) => {
      const newMsg = event.message as unknown as IncomingWsMessage;
      // An HD copy arrives as a message of its own, referencing the standard photo via hdCopyOf; suppress the duplicate.
      if (newMsg.hdCopyOf || newMsg.metadata?.hdCopyOf) return;
      if (
        hasCachedSessionMessage(
          queryClient,
          event.sessionId,
          m => m.chatId === newMsg.chatId && byMessageId(newMsg.id)(m) && m.type === 'revoked',
        )
      ) {
        return;
      }

      if (event.sessionId !== selectedSessionId) {
        announceMessage(event, newMsg);
        return;
      }

      const mappedMessage: ChatMessageView = {
        id: newMsg.id,
        waMessageId: newMsg.id,
        chatId: newMsg.chatId,
        // For a group post `from` is the group JID, so the sender's name is carried on `contact`.
        // Persisted rows keep the same value in `chatName`; normalize both to one field for the thread.
        chatName: newMsg.contact?.pushName ?? newMsg.contact?.name,
        author: newMsg.author,
        from: newMsg.from,
        to: newMsg.to,
        body: newMsg.body,
        type: asMessageType(newMsg.type),
        direction: newMsg.fromMe ? 'outgoing' : 'incoming',
        status: 'sent',
        timestamp: newMsg.timestamp,
        createdAt: new Date(newMsg.timestamp * 1000).toISOString(),
        metadata: liveMessageMetadata(newMsg),
        kind: newMsg.kind,
      };

      // A message the thread already holds merges into its row and adds none (the echo of a send after its response,
      // a message delivered twice), so the scroll heuristic below is not told to expect one.
      const addsRow = !hasCachedSessionMessage(
        queryClient,
        event.sessionId,
        m => m.chatId === newMsg.chatId && byMessageId(newMsg.id)(m),
      );

      // Always write to the React Query cache for this message's session so non-active chats
      // stay up to date and re-opening them shows fresh data without a refetch.
      appendMessage(event.sessionId, newMsg.chatId, mappedMessage);

      // If the message belongs to the currently visible chat, mark-as-read and run the scroll heuristic. Own-account
      // messages (the phone, an API client, an automation) follow a reader at the bottom like any other; a send from
      // this page scrolled through the composer, and its echo finds the reader there already.
      if (activeChat && newMsg.chatId === activeChat.id) {
        markChatRead(activeChat.id);
        if (addsRow) onMessageAppended('incoming');
      }

      // WhatsApp keeps a chat opened by its number under the contact's lid, where the answer arrives: the room goes on
      // there, or it would show neither this message nor the next ones.
      const phone = activeChat ? contactKey(activeChat.id) : '';
      if (
        activeChat &&
        phone !== activeChat.id &&
        canReadContacts &&
        !newMsg.fromMe &&
        newMsg.chatId.endsWith('@lid')
      ) {
        void queryClient
          .fetchQuery(resolvedPhoneQuery(selectedSessionId, newMsg.chatId))
          .catch(() => null)
          .then(answer => {
            if (answer?.replace(/\D/g, '') !== phone) return undefined;
            return onChatMoved(selectedSessionId, activeChat.id, newMsg.chatId, mappedMessage);
          });
      }

      // Update sidebar chat list. Whether the chat is missing is decided against the list on screen,
      // never inside the updater: React double-invokes updaters under StrictMode, and it may defer
      // one to the next render, so a flag set in there was still false when read here and a chat the
      // sidebar does not list never appeared.
      const listOptions = {
        // Only a chat this key marks read is exempt from the unread count (see markChatRead).
        activeChatId: canMarkRead ? activeChat?.id : undefined,
        // A location message's body is the (multi-KB) base64 map thumbnail; show a label instead.
        locationLabel: `📍 ${t('chats.media.location')}`,
        // A contact message's body is the raw vCard; show a short label instead.
        contactLabel: `👤 ${t('chats.media.contact')}`,
      };
      liveRowsRef.current.set(newMsg.chatId, chatsRequestRef.current);
      const { needsSidebarRefetch } = applyIncomingToChatList(chatsRef.current, newMsg, listOptions);
      setChats(prevChats => applyIncomingToChatList(prevChats, newMsg, listOptions).chats);
      const refetch = needsSidebarRefetch && mayWalkFor(selectedSessionId, newMsg.chatId);
      announceMessage(event, newMsg, refetch ? reloadChatsInBackground(selectedSessionId) : undefined);
    },
    [
      selectedSessionId,
      mayWalkFor,
      activeChat,
      canMarkRead,
      canReadContacts,
      reloadChatsInBackground,
      markChatRead,
      appendMessage,
      onMessageAppended,
      onChatMoved,
      queryClient,
      t,
      announceMessage,
      liveRowsRef,
      chatsRequestRef,
      chatsRef,
      setChats,
    ],
  );

  const handleIncomingMessageAck = useCallback(
    (event: { sessionId: string; messageId: string; status: ChatMessageView['status'] }) => {
      if (event.sessionId !== selectedSessionId) return;

      // Acks can arrive for any cached chat under this session, so every thread is checked.
      for (const [key] of cachedSessionThreads(queryClient, event.sessionId, [event.messageId])) {
        updateCachedMessages(queryClient, key, list =>
          patchMatchingMessage(list, event.messageId, m => {
            // Backend now sends the neutral delivery status directly (no engine-specific ack codes).
            // Merge forward-only so an out-of-order/replayed lower ack can't downgrade the tick.
            const status = mergeDeliveryStatus(m.status, event.status) ?? m.status;
            return status === m.status ? m : { ...m, status };
          }),
        );
      }
    },
    [selectedSessionId, queryClient],
  );

  const handleIncomingMessageReaction = useCallback(
    (event: { sessionId: string; messageId: string; reactions?: Record<string, string> }) => {
      if (event.sessionId !== selectedSessionId) return;

      // Reactions update `metadata.reactions` while preserving `metadata.media` / `metadata.quotedMessage`,
      // so we must read the prior message and deep-merge (`updateMessage`'s shallow merge would clobber
      // the rest of metadata).
      //
      // The absent-vs-empty distinction on `reactions` is mergeReactionSnapshot's job; it is a named
      // function so the behaviour is covered by a test.
      for (const [key, thread] of cachedSessionThreads(queryClient, event.sessionId, [event.messageId])) {
        const isReactedTo = byRowOf(thread, event.messageId);
        updateCachedMessages(queryClient, key, list =>
          patchMatchingMessage(list, isReactedTo, m =>
            m.type === 'revoked'
              ? m
              : {
                  ...m,
                  metadata: {
                    ...(m.metadata || {}),
                    reactions: mergeReactionSnapshot(m.metadata?.reactions, event.reactions),
                  },
                },
          ),
        );
      }
    },
    [selectedSessionId, queryClient],
  );

  const handleIncomingMessageRevoked = useCallback(
    (event: { sessionId: string; id: string; revokedId?: string; chatId: string; type: string }) => {
      // A message deleted for everyone takes its notification back, in any session.
      withdrawAlert(event.sessionId, [event.revokedId, event.id]);
      if (event.sessionId !== selectedSessionId) return;

      // Walk every cached chat under this session, find the deleted message and zero it: the
      // backend emits an empty body; the localized "deleted" label is rendered below. Matching is
      // in findRevokedIndex: the event carries two candidate ids and wwebjs's `id` alone can miss.
      const revoked = (m: ChatMessageView): boolean => findRevokedIndex([m], event) !== -1;
      const ids = [event.id, event.revokedId].filter(id => id !== undefined);
      let matchedCachedMessage = false;
      let revokedLastMessage = false;
      for (const [key, thread] of cachedSessionThreads(queryClient, event.sessionId, ids)) {
        if (thread.some(revoked)) {
          matchedCachedMessage = true;
          // The sidebar previews the newest visible row, so deleting that one changes it.
          const newest = thread[lastRenderableIndex(thread)];
          if (key[2] === event.chatId && newest && revoked(newest)) revokedLastMessage = true;
        }
        const type = asMessageType(event.type);
        updateCachedMessages(queryClient, key, list =>
          list.some(revoked) ? list.map(m => (revoked(m) ? { ...m, body: '', type, metadata: undefined } : m)) : list,
        );
      }
      if (revokedLastMessage) {
        setChats(previous =>
          previous.map(chat =>
            chat.id === event.chatId ? { ...chat, lastMessage: '', lastMessageType: 'revoked' } : chat,
          ),
        );
      } else if (!matchedCachedMessage) {
        // No cached thread proves whether the deleted message was the chat's newest; refresh the
        // summaries, as an edit does.
        void reloadChatsInBackground(selectedSessionId);
      }
    },
    [selectedSessionId, queryClient, reloadChatsInBackground, withdrawAlert, setChats],
  );

  const handleIncomingMessageEdited = useCallback(
    (event: { sessionId: string; messageId: string; chatId: string; body: string }) => {
      if (event.sessionId !== selectedSessionId) return;

      let matchedCachedMessage = false;
      let editedLastMessage = false;
      for (const [key, thread] of cachedSessionThreads(queryClient, event.sessionId, [event.messageId])) {
        // Position is asked of the merged thread, never of a page: pages carry only a fraction of
        // the chat each, so "is this the last message" is only ever answerable from the whole thing.
        const isEdited = byRowOf(thread, event.messageId);
        const editedIndex = thread.findIndex(isEdited);
        if (editedIndex === -1 || thread[editedIndex].type === 'revoked') continue;
        matchedCachedMessage = true;
        updateCachedMessages(queryClient, key, list => applyMessageEdit(list, event, isEdited));

        // Only editing the newest visible row changes the sidebar preview. Confirm the thread belongs to
        // the event chat before touching that summary.
        if (key[2] === event.chatId && editedIndex === lastRenderableIndex(thread)) editedLastMessage = true;
      }
      if (editedLastMessage) {
        setChats(previous =>
          previous.map(chat => (chat.id === event.chatId ? { ...chat, lastMessage: event.body } : chat)),
        );
      } else if (!matchedCachedMessage) {
        // The chat may never have been opened, so there is no message cache from which to prove
        // whether this was its latest row. Refresh summaries instead of guessing and overwriting the
        // sidebar with the body of an older edited message.
        void reloadChatsInBackground(selectedSessionId);
      }
    },
    [selectedSessionId, queryClient, reloadChatsInBackground, setChats],
  );

  // A contact's new story lands here instead of in the message pipeline; invalidate the statuses
  // query so the Status tab refetches live. A disabled query (another tab active) just goes stale
  // and refetches on open, with no background fetch either way.
  const handleStatusReceived = useCallback(
    (event: { sessionId: string }) => {
      queryClient.invalidateQueries({ queryKey: ['contact-statuses', event.sessionId] });
    },
    [queryClient],
  );

  // The session switcher shows every session's state and lets only a ready one be picked, so both lists
  // follow the live session feed the Sessions page uses (the '*' room, or one room per listed session for
  // a session-scoped key) instead of the read at mount alone. The open session stays selectable when it
  // drops, so the page does not switch away under the operator.
  const sessionFeedRef = useRef(createSessionFeedState());
  const [sessionFeedError, setSessionFeedError] = useState<string | null>(null);
  const handleSessionStatus = useCallback(
    (event: { sessionId: string; status: string }) => {
      if (!listedSessionsRef.current.some(session => session.id === event.sessionId)) {
        void relistSessions();
        return;
      }
      const status = event.status as Session['status'];
      const withStatus = (session: Session) => (session.id === event.sessionId ? { ...session, status } : session);
      setListedSessions(prev => prev.map(withStatus));
      // loadSessions selects the first ready session; when every session was down at load nothing is selected, so
      // the first one that connects is (the switcher would be blank and the list empty otherwise).
      if (status === 'ready') setSelectedSessionId(selected => selected || event.sessionId);
      // A session that connects has its number and push name written as it does, which the status frame does not
      // carry, so the list is read again. A read already out may have been answered before this change, so it is
      // followed by one more.
      if (status === 'ready' || relistRef.current.running) void relistSessions();
    },
    [listedSessionsRef, setListedSessions, setSelectedSessionId, relistRef, relistSessions],
  );
  // Only the '*' refusal is kept: frames handled before a render keep the last, and another error must not hide it.
  // A connection holds at most 4096 rooms: a subscribe refused for that is said once per connection, since no retry
  // can fit it.
  const tooManyNotedRef = useRef(false);
  const handleServerError = useCallback(
    (frame: { code: string }) => {
      if (frame.code === 'FORBIDDEN_SESSION') setSessionFeedError(frame.code);
      if (frame.code === 'TOO_MANY_SUBSCRIPTIONS' && !tooManyNotedRef.current) {
        tooManyNotedRef.current = true;
        showWarningToast(t('chats.tooManySubscriptions'));
      }
    },
    [showWarningToast, t],
  );

  // A chat muted, unmuted, archived or unarchived anywhere changes the list that holds it at once. A list that holds no
  // chat under that id is loaded again before a message is judged by it. Deliveries are not ordered, so an update
  // stamped at or before the last one applied to the chat is older, or a repeat, and changes nothing.
  // The stamps are forgotten with the connection: a gateway that restarted with its clock set back stamps lower.
  const chatUpdatedAtRef = useRef(new Map<string, number>());
  // When a chat.update of each chat last arrived, by this browser's clock, which its tabs share.
  const chatUpdateArrivedRef = useRef(new Map<string, number>());
  const handleChatUpdate = useCallback(
    ({ sessionId, chatId, muted, muteExpiration, archived, changedAt }: ChatUpdateEvent) => {
      if (changedAt !== undefined) {
        const key = readKey(sessionId, chatId);
        if (changedAt <= (chatUpdatedAtRef.current.get(key) ?? 0)) return;
        chatUpdatedAtRef.current.set(key, changedAt);
      }
      chatUpdateArrivedRef.current.set(readKey(sessionId, chatId), Date.now());
      const list =
        sessionId === selectedSessionRef.current && chatsOwnerRef.current === sessionId
          ? chatsRef.current
          : chatsBySessionRef.current.get(sessionId);
      if (!list?.some(chat => chat.id === chatId)) {
        const forced = listForcedRef.current.get(sessionId) ?? new Map<string, number>();
        forced.set(chatId, ++walkAsksRef.current.count);
        listForcedRef.current.set(sessionId, forced);
        listLoadedAtRef.current.delete(sessionId);
      }
      applyChatPatch(sessionId, chatId, { muted, muteExpiration, archived });
    },
    [
      applyChatPatch,
      selectedSessionRef,
      chatsOwnerRef,
      chatsRef,
      chatsBySessionRef,
      listForcedRef,
      walkAsksRef,
      listLoadedAtRef,
    ],
  );

  const handleSubscribed = useCallback((event: { sessionId: string }) => {
    noteSessionFeedSubscribed(sessionFeedRef.current, event.sessionId);
  }, []);

  // The events object must be referentially stable: useWebSocket re-registers its socket handler
  // on every identity change, so an inline literal would tear down and re-attach per render.
  const wsEvents = useMemo(
    () => ({
      onSessionStatus: handleSessionStatus,
      onSubscribed: handleSubscribed,
      onServerError: handleServerError,
      onMessage: handleIncomingMessage,
      onMessageAck: handleIncomingMessageAck,
      onMessageReaction: handleIncomingMessageReaction,
      onMessageRevoked: handleIncomingMessageRevoked,
      onMessageEdited: handleIncomingMessageEdited,
      onStatusReceived: handleStatusReceived,
      onChatUpdate: handleChatUpdate,
    }),
    [
      handleSessionStatus,
      handleSubscribed,
      handleServerError,
      handleIncomingMessage,
      handleIncomingMessageAck,
      handleIncomingMessageReaction,
      handleIncomingMessageRevoked,
      handleIncomingMessageEdited,
      handleStatusReceived,
      handleChatUpdate,
    ],
  );
  const { isConnected, connectionFailed, reconnect, subscribe, unsubscribe, rejoins } = useWebSocket(wsEvents);

  // A session-scoped key may not join '*': fall back to one subscription per listed session.
  useEffect(() => {
    if (sessionFeedError && noteSessionFeedError(sessionFeedRef.current, sessionFeedError)) {
      subscribeSessionFeed(
        { subscribe },
        sessionFeedRef.current,
        listedSessionsRef.current.map(session => session.id),
      );
    }
  }, [sessionFeedError, subscribe, listedSessionsRef]);

  // Join the feed on connect and for every listed session. A reconnect lands on a fresh socket, and a
  // session switch leaves every room of the session left behind, its feed room included, so both make the
  // listed sessions subscribable again.
  useEffect(() => {
    if (!isConnected) {
      resetSessionFeedSubscriptions(sessionFeedRef.current);
      tooManyNotedRef.current = false;
      chatUpdatedAtRef.current.clear();
      return;
    }
    subscribeSessionFeed({ subscribe }, sessionFeedRef.current, listedSessionIds ? listedSessionIds.split(',') : []);
  }, [isConnected, subscribe, listedSessionIds, selectedSessionId]);

  // A transient WebSocket gap means message.received/ack/revoke/status events were missed. On a
  // reconnect (isConnected false->true after a prior connect), refresh what the gap left stale; the
  // threads are refreshed by the subscribe effect below, which runs on every connect. A failed feed
  // counts as a gap even if it never connected, so the banner's retry refreshes too. The transition
  // logic is unit-tested in utils/reconnectState. A subscribe the gateway joined only on a retry missed
  // its room's events the same way, with no reconnect, so it refreshes the same, the open thread too.
  const reconnectHadConnected = useRef(false);
  const reconnectWasDisconnected = useRef(false);
  const rejoinsSeen = useRef(0);
  const activeChatId = activeChat?.id;
  useEffect(() => {
    const decision = nextReconnectState({
      isConnected,
      hadConnected: reconnectHadConnected.current,
      wasDisconnected: reconnectWasDisconnected.current,
      connectionFailed,
    });
    reconnectHadConnected.current = decision.hadConnected;
    reconnectWasDisconnected.current = decision.wasDisconnected;
    const rejoined = rejoins !== rejoinsSeen.current;
    rejoinsSeen.current = rejoins;
    if (rejoined && selectedSessionId) void readThreadsAgain(queryClient, ['messages', selectedSessionId]);
    if (decision.invalidate || rejoined) {
      // Statuses are live now (status.received): a story posted during the socket gap would
      // otherwise stay invisible until a focus refetch.
      queryClient.invalidateQueries({ queryKey: ['contact-statuses', selectedSessionId] });
      // So is a session.status frame: a session that connected or dropped during the gap is read from the list.
      void relistSessions();
      // The sidebar list is local state, so previews, unread counts and chats started during the gap
      // only show after a refetch. Background mode keeps the current list on screen meanwhile.
      // The open chat's gap messages are read on screen, so once the refetch has applied this session's
      // list and the chat is still open, mark it read and zero its row, since the snapshot still counts
      // them (the same rule a live frame and opening a chat follow). An applied list also means the engine
      // answers again: after a backend restart it may still be starting, and a read sent then fails. When
      // another reload is already out, this call is answered by the trailing one, which starts after the
      // gap. A refetch that failed, or a session switch, sends nothing; a chat the user left keeps its
      // count.
      const readChatId = canMarkRead ? activeChatId : undefined;
      void reloadChatsInBackground(selectedSessionId).then(applied => {
        if (!applied || !readChatId || activeChatIdRef.current !== readChatId) return;
        markChatRead(readChatId);
        markRowRead(readChatId);
      });
    }
  }, [
    isConnected,
    connectionFailed,
    rejoins,
    selectedSessionId,
    queryClient,
    reloadChatsInBackground,
    activeChatId,
    activeChatIdRef,
    canMarkRead,
    markChatRead,
    markRowRead,
    relistSessions,
  ]);

  // The threads cache at staleTime: Infinity, and this session's events were not delivered while
  // another session was selected or the page was away. Mark them stale on a mount or a session switch
  // so the open one refetches and the others do when opened, with or without a live feed.
  useEffect(() => {
    if (selectedSessionId) void readThreadsAgain(queryClient, ['messages', selectedSessionId]);
  }, [selectedSessionId, queryClient]);

  useEffect(() => {
    if (selectedSessionId && isConnected) {
      const sessionFeed = sessionFeedRef.current;
      subscribe(selectedSessionId, SESSION_EVENTS);
      // Events sent while the socket was down were not delivered: after a reconnect, a cached thread
      // may miss some. Mark them stale the same way.
      void readThreadsAgain(queryClient, ['messages', selectedSessionId]);
      return () => {
        // A session that stays on for alerts keeps the rooms they use (the effect below joins them again, which changes
        // nothing): leaving all of them would miss what it receives until that join is checked and done.
        if (keepsAlertRoomsRef.current(selectedSessionId)) {
          unsubscribe(
            selectedSessionId,
            SESSION_EVENTS.filter(event => !ALERT_EVENTS.includes(event)),
          );
          return;
        }
        unsubscribe(selectedSessionId);
        // Leaving the session's rooms leaves its feed room too, so the feed effect joins it again.
        sessionFeed.subscribedIds.delete(selectedSessionId);
      };
    }
  }, [selectedSessionId, isConnected, subscribe, unsubscribe, queryClient]);

  // A session with alerts on that is not on screen is joined for its new and deleted messages. Only a change joins or
  // leaves a room, so a switch or a bell press does not churn the others. Unsubscribing the session just left (above)
  // is followed by this join when that session stays on. Only the alert rooms are left when the alerts go off, so the
  // status feed a key following each session on its own holds is never dropped.
  useEffect(() => {
    const joined = alertRoomsRef.current;
    if (!isConnected) {
      joined.clear();
      return;
    }
    const listed = listedSessionIds ? listedSessionIds.split(',') : [];
    const wanted = new Set(listed.filter(id => id !== selectedSessionId && isAlertEnabled(id)));
    for (const id of joined) {
      if (wanted.has(id)) continue;
      joined.delete(id);
      // A reload not started yet would only be dropped.
      alertListReloadsRef.current.get(id)?.cancel();
      // The session now on screen keeps its rooms, joined in full by the effect above.
      if (id === selectedSessionId) continue;
      chatsBySessionRef.current.delete(id);
      // Only the alert rooms: the session's status feed, which a key following each session on its own holds, stays.
      unsubscribe(id, ALERT_EVENTS);
    }
    for (const id of wanted) {
      if (joined.has(id)) continue;
      joined.add(id);
      subscribe(id, ALERT_EVENTS);
      // The list just on screen is that session's own; one kept from an earlier visit may be stale, so it is loaded.
      if (id !== chatsOwnerRef.current || !chatsBySessionRef.current.has(id)) void reloadAlertList(id);
    }
  }, [
    isConnected,
    selectedSessionId,
    listedSessionIds,
    isAlertEnabled,
    messageAlerts.enabledKey,
    subscribe,
    unsubscribe,
    reloadAlertList,
    alertRoomsRef,
    chatsBySessionRef,
    chatsOwnerRef,
  ]);

  return {
    connectionFailed,
    reconnect,
    messageAlerts,
    chatUpdatedAtRef,
    chatUpdateArrivedRef,
  };
}
