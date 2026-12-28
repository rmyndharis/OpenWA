import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { sessionApi, contactApi, type Chat } from '../services/api';
import {
  addressbookContactId,
  findBlockedContactId,
  isSavedChatContact,
  savedContactKeySet,
  type ChatListFilter,
} from '../utils/chatFilters';
import { isUncertainSendOutcome } from '../utils/composerSend';
import { chatTitle } from '../utils/formatPhone';
import { CHAT_FLAGS_CHANNEL, chatFlagsChange, readChatFlagsChange } from '../utils/messageAlerts';
import type { ChatRowActions } from '../components/chats/chatActionItems';
import type { MuteDuration } from '../components/chats/ChatDialogs';
import { useToastActions } from './useToast';
import { useDeniedPermissions } from './useRole';
import { clearThread, messagesQueryKey } from './useChatMessages';
import { resolvedPhoneQuery } from './useResolvedPhone';
import { readKey, type ChatsSessionList } from './useChatsSessionList';
import type { ChatMarkReadState } from './useChatMarkRead';

const MUTE_FOREVER = Date.UTC(2100, 0, 1);

export type ConfirmActionKind = 'leave' | 'clear' | 'delete' | 'block';

export interface ConfirmAction {
  kind: ConfirmActionKind;
  chat: Chat;
}

interface UseChatRowActionsParams {
  sessionList: ChatsSessionList;
  activeChat: Chat | null;
  setActiveChat: Dispatch<SetStateAction<Chat | null>>;
  setActiveTab: Dispatch<SetStateAction<'chats' | 'channels' | 'status'>>;
  setContactInfoFor: Dispatch<SetStateAction<string>>;
  canWrite: boolean;
  canReadContacts: boolean;
  chatFilter: ChatListFilter;
  resolvedPhoneData: string | null | undefined;
  markRead: ChatMarkReadState;
  chatUpdatedAtRef: RefObject<Map<string, number>>;
  chatUpdateArrivedRef: RefObject<Map<string, number>>;
}

export function useChatRowActions({
  sessionList,
  activeChat,
  setActiveChat,
  setActiveTab,
  setContactInfoFor,
  canWrite,
  canReadContacts,
  chatFilter,
  resolvedPhoneData,
  markRead,
  chatUpdatedAtRef,
  chatUpdateArrivedRef,
}: UseChatRowActionsParams) {
  const { markReadCoalescer, readsInFlight, keptUnread } = markRead;
  const {
    selectedSessionId,
    selectedSessionRef,
    activeChatIdRef,
    chats,
    chatsFailure,
    setChats,
    chatsRequestRef,
    deletedRowsRef,
    loadChats,
    applyChatPatch,
  } = sessionList;
  const { t } = useTranslation();
  const { error: showErrorToast, success: showSuccessToast } = useToastActions();
  const canReadGroups = !useDeniedPermissions().includes('groups:read');
  const queryClient = useQueryClient();

  // The group whose info dialog is open, from its row's menu or from the open room's.
  const [groupDialogChat, setGroupDialogChat] = useState<Chat | null>(null);
  // A destructive row action awaiting confirmation, and the one whose request is out. A dialog is busy only
  // while its own request is: the answer of a dialog dismissed meanwhile (Escape, the overlay) neither
  // disables nor closes the next one, so these are compared by identity, never cleared unconditionally.
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [confirmRunning, setConfirmRunning] = useState<ConfirmAction | null>(null);
  const confirmRunningRef = useRef<ConfirmAction | null>(null);
  const confirmBusy = confirmAction !== null && confirmRunning === confirmAction;
  // The chats whose mute or contact dialog is open, and the chat whose mute or contact request is out.
  const [muteDialogChat, setMuteDialogChat] = useState<Chat | null>(null);
  const [contactDialogChat, setContactDialogChat] = useState<Chat | null>(null);
  const [dialogRunning, setDialogRunning] = useState<Chat | null>(null);
  const dialogRunningRef = useRef<Chat | null>(null);
  // The session a menu has opened on, which is when its entries need that session's address book (see contactsQuery).
  // Keyed by session, and cleared while rendering the switch: an effect would land a render after the new session is
  // selected, when its address book has already been asked for.
  const [menuOpenedFor, setMenuOpenedFor] = useState<string>('');
  if (menuOpenedFor !== '' && menuOpenedFor !== selectedSessionId) setMenuOpenedFor('');

  const [groupDialogSession, setGroupDialogSession] = useState<string>(selectedSessionId);
  if (groupDialogSession !== selectedSessionId) {
    setGroupDialogSession(selectedSessionId);
    setGroupDialogChat(null);
  } else if (!canReadGroups && groupDialogChat !== null) {
    setGroupDialogChat(null);
  }

  // A delete or a leave whose answer was lost. Once the list no longer has its chat it did go through, and the dialog
  // and the open room of that chat close as they do on an answer. Only while the dialog is open: without it the reader
  // may be typing in the room. A list that failed to load is empty and says nothing.
  const [unanswered, setUnanswered] = useState<ConfirmAction | null>(null);
  useEffect(() => {
    if (!confirmAction || confirmAction !== unanswered) return;
    if (chatsFailure !== null || chats.some(c => c.id === confirmAction.chat.id)) return;
    setConfirmAction(null);
    setActiveChat(open => (open?.id === confirmAction.chat.id ? null : open));
  }, [chats, chatsFailure, confirmAction, unanswered, setActiveChat]);

  useEffect(() => {
    setConfirmAction(null);
    setMuteDialogChat(null);
    setContactDialogChat(null);
  }, [selectedSessionId]);

  // Whether a 1:1 chat's contact is saved comes from the address book (`isMyContact`), not from its
  // display name: Baileys names an unsaved contact by its bare push name too. Undefined until it loads.
  // Reading it walks every contact, and the engine answers each page from all of them, so it is read only when
  // something needs it: the Unknown filter, or a chat menu (its Save or Rename entry, and the dialog behind it).
  // A key blocked from contacts:read is not offered the Unknown filter (see ChatSidebar), and its menus read nothing.
  const contactsQuery = useQuery({
    queryKey: ['contacts', selectedSessionId],
    queryFn: () => contactApi.list(selectedSessionId),
    enabled:
      canReadContacts &&
      Boolean(selectedSessionId) &&
      (menuOpenedFor === selectedSessionId || chatFilter === 'unknown'),
    staleTime: 5 * 60 * 1000,
    // contactApi.list already retried a throttled page; another attempt would walk every page again.
    retry: false,
    // Coming back to the tab does not walk it again, except after a read that failed.
    refetchOnWindowFocus: query => query.state.status === 'error',
  });
  const savedContactKeys = useMemo(() => savedContactKeySet(contactsQuery.data), [contactsQuery.data]);
  // A read that failed with nothing earlier to go by. The retry's own read is pending again, so the failure is
  // told by the query's error count rather than its status, which keeps the Retry button on screen throughout.
  const contactsFailed =
    chatFilter === 'unknown' && contactsQuery.data === undefined && contactsQuery.errorUpdateCount > 0;

  // Every action is bound to the session it started in. Two sessions can list the same chat id (a group
  // both accounts are in), and a request that answers after a switch changed only the session it went to:
  // its result must not land on the list or the open chat of the session now selected.
  const stillOn = (sessionId: string) => sessionId === selectedSessionRef.current;

  const renameChat = useCallback(
    (sessionId: string, chatId: string, name: string) => applyChatPatch(sessionId, chatId, { name }),
    [applyChatPatch],
  );

  // Several chat routes answer HTTP 200 with `{ success: false }` when the engine declined to act (WhatsApp
  // keeps at most three chats pinned; Baileys cannot clear or delete a chat it knows no last message of),
  // which is a failure here: nothing changed, so nothing local changes either.
  const expectSuccess = (result: { success: boolean }) => {
    if (!result.success) throw new Error(t('chats.rowActions.declined'));
  };
  // A change without a clear answer can have been made all the same, so the list, and what else shows it, is read again.
  const failWith = (key: string, sessionId: string, also?: QueryKey) => (err: unknown) => {
    showErrorToast(t(key), err instanceof Error ? err.message : undefined);
    if (!isUncertainSendOutcome(err)) return;
    if (stillOn(sessionId)) void loadChats(sessionId, { background: true });
    if (also) void queryClient.invalidateQueries({ queryKey: also });
  };

  // A change to a chat reaches the rows on screen when its session is selected, else the list kept for that session's
  // alerts: a mute or archive that answers after a switch must still silence the chat.
  // Mute and archive decide the alerts of every tab of this browser, so a change made here is told to the others, and
  // one made in another reaches this tab's lists.
  const chatFlagsRef = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (typeof BroadcastChannel !== 'function') return;
    let channel: BroadcastChannel;
    try {
      channel = new BroadcastChannel(CHAT_FLAGS_CHANNEL);
    } catch {
      return;
    }
    channel.onmessage = event => {
      const change = readChatFlagsChange(event.data);
      if (!change) return;
      // Another tab's answer asked for before a change of the chat arrived here is older than that change.
      const arrived = chatUpdateArrivedRef.current.get(readKey(change.sessionId, change.chatId)) ?? 0;
      if (change.since !== undefined && arrived > change.since) return;
      applyChatPatch(change.sessionId, change.chatId, change.patch);
    };
    chatFlagsRef.current = channel;
    return () => {
      chatFlagsRef.current = null;
      channel.close();
    };
  }, [applyChatPatch, chatUpdateArrivedRef]);

  const patchChat = (sessionId: string, chatId: string, patch: Partial<Chat>, since?: number) => {
    applyChatPatch(sessionId, chatId, patch);
    const change = chatFlagsChange(sessionId, chatId, patch, since);
    if (change) chatFlagsRef.current?.postMessage(change);
  };
  // A chat.update for the chat that lands while a mute or archive asked for here is out is newer than its answer, or is
  // that change's own report, so the answer then changes nothing, here or in the other tabs. The answer carries no time
  // of its own to order it by.
  const unchangedSince = (sessionId: string, chatId: string) => {
    const key = readKey(sessionId, chatId);
    const at = chatUpdatedAtRef.current.get(key);
    return () => chatUpdatedAtRef.current.get(key) === at;
  };

  const handleMarkUnread = async (chat: Chat) => {
    const sessionId = selectedSessionId;
    const key = readKey(sessionId, chat.id);
    keptUnread.add(key);
    markReadCoalescer.drop(chat.id);
    try {
      await readsInFlight.get(key);
      expectSuccess(await sessionApi.markChatUnread(sessionId, chat.id));
      if (!stillOn(sessionId)) return;
      // A negative count is how the list shows a chat marked unread (a badge with no number).
      patchChat(sessionId, chat.id, { unreadCount: -1 });
      if (activeChatIdRef.current === chat.id) setActiveChat(null);
    } catch (err) {
      keptUnread.delete(key);
      failWith('chats.rowActions.markUnreadFailed', sessionId)(err);
    }
  };

  // The blocklist decides whether a 1:1 chat offers Block or Unblock. Only a key that can act on it, and may read
  // contacts, reads it.
  const blockedQuery = useQuery({
    queryKey: ['contacts-blocked', selectedSessionId],
    queryFn: () => contactApi.listBlocked(selectedSessionId),
    enabled: Boolean(selectedSessionId) && canWrite && canReadContacts,
    staleTime: 60_000,
    retry: false,
  });
  const resolvedPhoneOf = (chat: Chat): string | null | undefined => {
    const cached = selectedSessionId
      ? queryClient.getQueryData<unknown>(resolvedPhoneQuery(selectedSessionId, chat.id).queryKey)
      : undefined;
    if (typeof cached === 'string') return cached;
    if (chat.id === activeChat?.id && typeof resolvedPhoneData === 'string') return resolvedPhoneData;
    return undefined;
  };

  const blockedIdOf = (chat: Chat) => findBlockedContactId(chat, blockedQuery.data, resolvedPhoneOf(chat));
  const isBlocked = (chat: Chat) => blockedIdOf(chat) !== null;

  // The address book is keyed by phone number, so a contact can be saved only under a phone-based id: the
  // chat's own when it has one, else its mapped chat.phone, else any cached number the engine
  // resolved for its @lid. The digits of a @lid are no phone number and are never used as one.
  const addressbookIdOf = (chat: Chat): string | null => addressbookContactId(chat, resolvedPhoneOf(chat));

  const handleTogglePin = (chat: Chat) => {
    const sessionId = selectedSessionId;
    return sessionApi
      .pinChat(sessionId, chat.id, !chat.pinned)
      .then(expectSuccess)
      .then(() => patchChat(sessionId, chat.id, { pinned: !chat.pinned }))
      .catch(failWith(chat.pinned ? 'chats.rowActions.unpinFailed' : 'chats.rowActions.pinFailed', sessionId));
  };

  const handleToggleArchive = (chat: Chat) => {
    const sessionId = selectedSessionId;
    const askedAt = Date.now();
    const unchanged = unchangedSince(sessionId, chat.id);
    return sessionApi
      .archiveChat(sessionId, chat.id, !chat.archived)
      .then(expectSuccess)
      .then(() => {
        showSuccessToast(t(chat.archived ? 'chats.rowActions.unarchived' : 'chats.rowActions.archived'));
        if (unchanged()) patchChat(sessionId, chat.id, { archived: !chat.archived }, askedAt);
      })
      .catch(failWith('chats.rowActions.archiveFailed', sessionId));
  };

  const handleMute = async (chat: Chat, duration: MuteDuration | null) => {
    if (dialogRunningRef.current === chat) return;
    const sessionId = selectedSessionId;
    const until =
      duration === null
        ? null
        : duration === 'always'
          ? MUTE_FOREVER
          : Date.now() + (duration === '8h' ? 8 * 3_600_000 : 7 * 86_400_000);
    const askedAt = Date.now();
    const unchanged = unchangedSince(sessionId, chat.id);
    dialogRunningRef.current = chat;
    setDialogRunning(chat);
    try {
      expectSuccess(await sessionApi.muteChat(sessionId, chat.id, until));
      // The list reports an indefinite mute as expiry 0.
      if (unchanged()) {
        const patch = {
          muted: until !== null,
          muteExpiration: until === null ? undefined : duration === 'always' ? 0 : until,
        };
        patchChat(sessionId, chat.id, patch, askedAt);
      }
      setMuteDialogChat(open => (open === chat ? null : open));
    } catch (err) {
      failWith('chats.rowActions.muteFailed', sessionId)(err);
    } finally {
      if (dialogRunningRef.current === chat) dialogRunningRef.current = null;
      setDialogRunning(running => (running === chat ? null : running));
    }
  };

  const handleSaveContact = async (chat: Chat, firstName: string, lastName: string) => {
    if (dialogRunningRef.current === chat) return;
    const sessionId = selectedSessionId;
    const contactId = addressbookIdOf(chat);
    if (!contactId) return;
    dialogRunningRef.current = chat;
    setDialogRunning(chat);
    try {
      expectSuccess(await contactApi.upsert(sessionId, contactId, firstName, lastName || undefined));
      showSuccessToast(t('chats.rowActions.contactSaved'));
      void queryClient.invalidateQueries({ queryKey: ['contacts', sessionId] });
      renameChat(sessionId, chat.id, [firstName, lastName].filter(Boolean).join(' '));
      setContactDialogChat(open => (open === chat ? null : open));
    } catch (err) {
      failWith('chats.rowActions.contactSaveFailed', sessionId, ['contacts', sessionId])(err);
    } finally {
      if (dialogRunningRef.current === chat) dialogRunningRef.current = null;
      setDialogRunning(running => (running === chat ? null : running));
    }
  };

  const handleUnblock = (chat: Chat) => {
    const sessionId = selectedSessionId;
    return contactApi
      .unblock(sessionId, blockedIdOf(chat) ?? chat.id)
      .then(expectSuccess)
      .then(() => {
        showSuccessToast(t('chats.rowActions.unblocked', { name: chatTitle(chat) }));
        return queryClient.invalidateQueries({ queryKey: ['contacts-blocked', sessionId] });
      })
      .catch(failWith('chats.rowActions.blockFailed', sessionId, ['contacts-blocked', sessionId]));
  };

  const isSavedContact = (chat: Chat) => isSavedChatContact(chat, savedContactKeys, resolvedPhoneOf(chat));

  const rowActions: ChatRowActions = {
    // Only what a key that can write offers reads the address book (Save or Rename); a read-only menu has no such entry.
    onMenuOpen: canWrite ? () => setMenuOpenedFor(selectedSessionId) : undefined,
    onGroupInfo: canReadGroups ? setGroupDialogChat : undefined,
    onContactInfo: chat => {
      setActiveTab('chats');
      setActiveChat(chat);
      setContactInfoFor(readKey(selectedSessionId, chat.id));
    },
    onSaveContact: canWrite ? setContactDialogChat : undefined,
    canSaveContact: chat => addressbookIdOf(chat) !== null,
    isSavedContact,
    onTogglePin: canWrite ? chat => void handleTogglePin(chat) : undefined,
    onMute: canWrite ? chat => (chat.muted ? void handleMute(chat, null) : setMuteDialogChat(chat)) : undefined,
    onToggleArchive: canWrite ? chat => void handleToggleArchive(chat) : undefined,
    onMarkUnread: canWrite ? chat => void handleMarkUnread(chat) : undefined,
    onLeaveGroup: canWrite ? chat => setConfirmAction({ kind: 'leave', chat }) : undefined,
    onToggleBlock: canWrite
      ? chat => (isBlocked(chat) ? void handleUnblock(chat) : setConfirmAction({ kind: 'block', chat }))
      : undefined,
    onClear: canWrite ? chat => setConfirmAction({ kind: 'clear', chat }) : undefined,
    onDelete: canWrite ? chat => setConfirmAction({ kind: 'delete', chat }) : undefined,
    isBlocked,
  };

  // Leaving a group, clearing a chat and deleting one all run from the confirmation dialog. On success the
  // dialog closes; on a failure, a declined one included, it stays open, so the action can be tried again.
  // A switch closes the dialog, and a request that answers after it changes nothing on the new session.
  const runConfirmedAction = async () => {
    if (!confirmAction || confirmRunningRef.current === confirmAction) return;
    const started = confirmAction;
    const { kind, chat } = started;
    const sessionId = selectedSessionId;
    const name = chatTitle(chat);
    confirmRunningRef.current = started;
    setConfirmRunning(started);
    try {
      if (kind === 'leave') {
        expectSuccess(await sessionApi.leaveGroup(sessionId, chat.id));
        showSuccessToast(t('chats.group.left', { name }));
        if (stillOn(sessionId)) void loadChats(sessionId, { background: true });
      } else if (kind === 'block') {
        expectSuccess(await contactApi.block(sessionId, chat.id));
        showSuccessToast(t('chats.rowActions.blocked', { name }));
        await queryClient.invalidateQueries({ queryKey: ['contacts-blocked', sessionId] });
      } else if (kind === 'clear') {
        expectSuccess(await sessionApi.clearChatMessages(sessionId, chat.id));
        showSuccessToast(t('chats.rowActions.cleared', { name }));
        // The row draws a placeholder from the type of the message it last held (a contact), so the type goes too.
        patchChat(sessionId, chat.id, {
          lastMessage: '',
          lastMessageType: undefined,
          lastMessageFromMe: undefined,
          unreadCount: 0,
        });
        // The thread cache holds the messages just deleted; the next open reads the empty chat.
        await clearThread(queryClient, messagesQueryKey(sessionId, chat.id));
      } else {
        expectSuccess(await sessionApi.deleteChat(sessionId, chat.id));
        showSuccessToast(t('chats.rowActions.deleted', { name }));
        if (stillOn(sessionId)) {
          deletedRowsRef.current.set(chat.id, chatsRequestRef.current);
          setChats(prev => prev.filter(c => c.id !== chat.id));
        }
        queryClient.removeQueries({ queryKey: messagesQueryKey(sessionId, chat.id) });
      }
      if (!stillOn(sessionId)) return;
      if ((kind === 'leave' || kind === 'delete') && activeChatIdRef.current === chat.id) setActiveChat(null);
      setConfirmAction(open => (open === started ? null : open));
    } catch (err) {
      const failed =
        kind === 'leave'
          ? 'chats.group.leaveFailed'
          : kind === 'block'
            ? 'chats.rowActions.blockFailed'
            : kind === 'clear'
              ? 'chats.rowActions.clearFailed'
              : 'chats.rowActions.deleteFailed';
      const also = kind === 'block' ? ['contacts-blocked', sessionId] : messagesQueryKey(sessionId, chat.id);
      failWith(failed, sessionId, also)(err);
      // A list that lacked the chat before cannot show that it went.
      const wasListed = chats.some(c => c.id === chat.id);
      if ((kind === 'leave' || kind === 'delete') && wasListed && isUncertainSendOutcome(err)) setUnanswered(started);
    } finally {
      if (confirmRunningRef.current === started) confirmRunningRef.current = null;
      setConfirmRunning(running => (running === started ? null : running));
    }
  };

  const dismissConfirmAction = () => {
    if (confirmBusy || (confirmAction !== null && confirmRunningRef.current === confirmAction)) return;
    setConfirmAction(null);
  };

  const dismissMuteDialog = () => {
    if (muteDialogChat !== null && (dialogRunning === muteDialogChat || dialogRunningRef.current === muteDialogChat)) {
      return;
    }
    setMuteDialogChat(null);
  };

  const dismissContactDialog = () => {
    if (
      contactDialogChat !== null &&
      (dialogRunning === contactDialogChat || dialogRunningRef.current === contactDialogChat)
    ) {
      return;
    }
    setContactDialogChat(null);
  };

  return {
    contactsQuery,
    savedContactKeys,
    contactsFailed,
    resolvedPhoneOf,
    rowActions,
    renameChat,
    groupDialogChat,
    setGroupDialogChat,
    confirmAction,
    setConfirmAction,
    dismissConfirmAction,
    confirmBusy,
    runConfirmedAction,
    muteDialogChat,
    setMuteDialogChat,
    dismissMuteDialog,
    handleMute,
    contactDialogChat,
    setContactDialogChat,
    dismissContactDialog,
    handleSaveContact,
    isSavedContact,
    dialogRunning,
  };
}

export type ChatRowActionsState = ReturnType<typeof useChatRowActions>;
