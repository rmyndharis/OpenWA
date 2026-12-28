import { useState, useCallback, useRef, useMemo, useLayoutEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { MessageSquare, Copy } from 'lucide-react';
import { applyChatListFilter, filterChats, type ChatListFilter } from '../utils/chatFilters';
import type { Chat, Channel } from '../services/api';
import { isRenderableMessage, type ChatMessageView } from '../utils/chatMessages';
import { copyToClipboard } from '../utils/clipboard';
import { beingSent } from '../utils/messagePages';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useToastActions } from '../hooks/useToast';
import { useDeniedPermissions, useRole } from '../hooks/useRole';
import {
  useChatMessages,
  useHistoryPending,
  loadMoreOfThread,
  messagesQueryKey,
  moveThreadCache,
  refreshFailed,
} from '../hooks/useChatMessages';
import { useChatScrollPosition } from '../hooks/useChatScrollPosition';
import { useChatsSessionList, readKey } from '../hooks/useChatsSessionList';
import { useChatsTabData } from '../hooks/useChatsTabData';
import { useChatMarkRead } from '../hooks/useChatMarkRead';
import { useChatDraftsAndMedia } from '../hooks/useChatDraftsAndMedia';
import { useChatsRealtimeSync } from '../hooks/useChatsRealtimeSync';
import { useChatMessageActions } from '../hooks/useChatMessageActions';
import { useChatSearchJump } from '../hooks/useChatSearchJump';
import { useChatRowActions } from '../hooks/useChatRowActions';
import { useChatRoomFocus } from '../hooks/useChatRoomFocus';
import { GlobalSearch } from '../components/GlobalSearch';
import ChatSidebar from '../components/chats/ChatSidebar';
import NewChatPanel from '../components/chats/NewChatPanel';
import ChatThread from '../components/chats/ChatThread';
import ChatComposer from '../components/chats/ChatComposer';
import { ChatRoomHeader } from '../components/chats/ChatRoomHeader';
import { ContactInfoPanel } from '../components/chats/ContactInfoPanel';
import { ChannelRoomPane, StatusRoomPane } from '../components/chats/ChannelAndStatusPanes';
import { ChatsStatusGate } from '../components/chats/ChatsStatusGate';
import { ChatModals } from '../components/chats/ChatModals';
import './Chats.css';

// Shared empty thread list so memoized ChatThread keeps a stable messages prop during loading/error states.
const EMPTY_MESSAGES: ChatMessageView[] = [];

export function Chats() {
  const { t } = useTranslation();
  useDocumentTitle(t('nav.chats'));
  const { error: showErrorToast, success: showSuccessToast } = useToastActions();
  const { canWrite, engineType } = useRole();
  const deniedPermissions = useDeniedPermissions();
  const canMarkRead = canWrite && !deniedPermissions.includes('chats:manage');
  const canReadContacts = !deniedPermissions.includes('contacts:read');
  const canReadChannels = !deniedPermissions.includes('channels:read');
  const canReadStatus = !deniedPermissions.includes('status:read');
  const canSendStatus = canWrite && !deniedPermissions.includes('status:send');
  const canSearch = canWrite && !deniedPermissions.includes('search:read');
  const alertsAvailable = !deniedPermissions.includes('events:read') && !deniedPermissions.includes('messages:read');

  // Navigation, tabs, sidebar filter, and panel visibility
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [chatFilter, setChatFilter] = useState<ChatListFilter>('all');
  const [showNewChat, setShowNewChat] = useState<boolean>(false);
  const [roomSearchOpen, setRoomSearchOpen] = useState(false);
  const [showArchived, setShowArchived] = useState<boolean>(false);
  const [composeOpen, setComposeOpen] = useState<boolean>(false);

  // Selected chat, channel, or status group
  const [activeChat, setActiveChat] = useState<Chat | null>(null);
  const [activeChannel, setActiveChannel] = useState<Channel | null>(null);
  const [activeStatusContactId, setActiveStatusContactId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'chats' | 'channels' | 'status'>('chats');
  const canReadContactsRef = useRef(canReadContacts);
  const canReadStatusRef = useRef(canReadStatus);
  const activeTabRef = useRef(activeTab);
  useLayoutEffect(() => {
    canReadContactsRef.current = canReadContacts;
    canReadStatusRef.current = canReadStatus;
    activeTabRef.current = activeTab;
  }, [canReadContacts, canReadStatus, activeTab]);
  const switchTab = useCallback((tab: 'chats' | 'channels' | 'status') => {
    setActiveTab(tab);
    setActiveChat(null);
    setActiveChannel(null);
    setActiveStatusContactId(null);
  }, []);

  // 1. Sessions list, chats list, and shared refs synced in layout phase
  const sessionList = useChatsSessionList({ activeChat, setActiveChat, canReadContacts });
  const { selectedSessionId, setSelectedSessionId, sessions, chats, setChats, loadingChats, chatsFailure } =
    sessionList;

  // Contact panel state belongs to the open room and clears on room or session switch during render.
  const [contactInfoFor, setContactInfoFor] = useState<string>('');
  const openRoomKey = activeChat ? readKey(selectedSessionId, activeChat.id) : '';
  if (contactInfoFor !== '' && contactInfoFor !== openRoomKey) setContactInfoFor('');
  const showContactInfo = contactInfoFor !== '' && contactInfoFor === openRoomKey;
  const contactInfoLabel = activeChat?.isGroup ? t('chats.group.info') : t('chats.contactInfo');

  // Close session-scoped views immediately during render when switching sessions.
  const [openViewsSession, setOpenViewsSession] = useState<string>(selectedSessionId);
  if (openViewsSession !== selectedSessionId) {
    setOpenViewsSession(selectedSessionId);
    setActiveChat(null);
    setActiveChannel(null);
    setActiveStatusContactId(null);
    setComposeOpen(false);
    setShowNewChat(false);
    setRoomSearchOpen(false);
    setShowArchived(false);
  }

  // Clear channel, status, search, or contact-backed views immediately during render when their permission is revoked.
  if (!canReadChannels) {
    if (activeChannel !== null) setActiveChannel(null);
    if (activeTab === 'channels') setActiveTab('chats');
  }
  if (!canReadStatus) {
    if (activeStatusContactId !== null) setActiveStatusContactId(null);
    if (activeTab === 'status' && !canSendStatus) setActiveTab('chats');
  }
  if (!canReadContacts && chatFilter === 'unknown') {
    setChatFilter('all');
  }
  if (!canSendStatus && composeOpen) {
    setComposeOpen(false);
  }
  if (!canSearch && roomSearchOpen) {
    setRoomSearchOpen(false);
  }

  // Leaving a conversation closes its in-chat search.
  const [roomSearchChatId, setRoomSearchChatId] = useState<string | null>(null);
  const currentActiveChatId = activeChat?.id ?? null;
  if (roomSearchChatId !== currentActiveChatId) {
    setRoomSearchChatId(currentActiveChatId);
    if (roomSearchOpen) setRoomSearchOpen(false);
  }

  // 2. Channels/Status queries, profile pictures, and header phone/name resolution
  const tabData = useChatsTabData({
    selectedSessionId,
    listedSession: sessionList.listedSession,
    chats,
    activeTab,
    activeChat,
    activeChannel,
    activeStatusContactId,
    searchQuery,
    engineType,
    deniedPermissions,
  });
  const { activePhoneText, named, activeChatTitle, activeStatusGroup } = tabData;
  const activeChatTitleText =
    activeChat && !named && activePhoneText ? <bdi dir="ltr">{activePhoneText}</bdi> : activeChatTitle;

  // 3. Message history query
  const threadQuery = useChatMessages(selectedSessionId, activeChat?.id ?? null, engineType !== 'baileys');
  const historyPending = useHistoryPending(selectedSessionId, activeChat?.id ?? null);
  const messages = threadQuery.data ?? EMPTY_MESSAGES;

  // 4. Drafts, staged attachments, reply target, and media lightbox (runs before scroll restore)
  const draftsAndMedia = useChatDraftsAndMedia({ selectedSessionId, activeChat, messages });

  // 5. Per-chat scroll-position memory + auto-scroll heuristic.
  // MUST be invoked BEFORE useChatSearchJump so search-hit scrolling runs AFTER scroll-position restoration.
  const hasRenderableMessages = useMemo(() => messages.some(isRenderableMessage), [messages]);
  const {
    containerRef: messagesContainerRef,
    onMessageAppended,
    onMediaLoad,
    measureMedia,
    onOlderMessagesRequested,
    showRow,
    keepPlaceAs,
  } = useChatScrollPosition(
    activeChat ? `${selectedSessionId}:${activeChat.id}` : null,
    hasRenderableMessages,
    threadQuery.isFetching || historyPending || messages.some(beingSent),
  );

  const {
    isRefetchError: threadRefreshError,
    isFetchNextPageError: olderPageError,
    refetch: refetchMessages,
    fetchNextPage,
  } = threadQuery;
  const queryClient = useQueryClient();
  const handleLoadOlderMessages = useCallback(() => {
    const query = {
      isRefetchError: threadRefreshError,
      isFetchNextPageError: olderPageError,
      refetch: refetchMessages,
      fetchNextPage,
    };
    if (!refreshFailed(query)) onOlderMessagesRequested();
    void loadMoreOfThread(queryClient, messagesQueryKey(selectedSessionId, activeChat?.id ?? ''), query);
  }, [
    threadRefreshError,
    olderPageError,
    refetchMessages,
    fetchNextPage,
    onOlderMessagesRequested,
    queryClient,
    selectedSessionId,
    activeChat?.id,
  ]);

  // 6. Mark-as-read coalescing and visibility/unseen-thread handling
  const markRead = useChatMarkRead({
    sessionList,
    activeChat,
    canMarkRead,
    engineType,
    messages,
    loadingMessages: threadQuery.isLoading,
    messagesError: threadQuery.isError,
  });

  // The open chat goes on under the lid WhatsApp keeps it by, as it is on screen: with its messages and the place in
  // them, its draft, its panel and its search. A send still out ends first, in the thread it was made in.
  const [movedChat, setMovedChat] = useState<{ from: string; to: string } | null>(null);
  const { moveThread, composerHandleRef } = draftsAndMedia;
  const { selectedSessionRef, activeChatIdRef } = sessionList;
  const handleChatMoved = useCallback(
    async (sessionId: string, chatId: string, lid: string, arrived: ChatMessageView) => {
      await composerHandleRef.current?.sendUnderWay();
      if (selectedSessionRef.current !== sessionId || activeChatIdRef.current !== chatId) return;
      moveThreadCache(queryClient, sessionId, chatId, lid, engineType !== 'baileys', arrived);
      keepPlaceAs(`${sessionId}:${lid}`);
      moveThread(chatId, lid);
      setMovedChat({ from: chatId, to: lid });
      setActiveChat(open => open && { ...open, id: lid });
      setContactInfoFor(open => open && readKey(sessionId, lid));
      setRoomSearchChatId(lid);
    },
    [queryClient, engineType, composerHandleRef, keepPlaceAs, moveThread, selectedSessionRef, activeChatIdRef],
  );

  // 7. WebSocket realtime sync, message alerts, and reconnect recovery
  const openAlertRef = useRef<(sessionId: string, chatId: string, messageId: string) => void>(() => undefined);
  const realtime = useChatsRealtimeSync({
    sessionList,
    activeChat,
    canMarkRead,
    canReadContacts,
    alertsAvailable,
    markChatRead: markRead.markChatRead,
    onMessageAppended,
    onChatMoved: handleChatMoved,
    openAlertRef,
  });

  // 8. Message-level actions (react, delete, interactive button click)
  const {
    handleReactMessage,
    handleDeleteMessage,
    handleClickButton,
    handleStoreMedia,
    mediaFetchOf,
    noteMediaFetch,
    buttonPromptState,
  } = useChatMessageActions({
    selectedSessionId,
    activeChatId: activeChat?.id,
    selectedSessionPhone: sessionList.selectedSessionPhone,
  });

  // 9. Global search hit jumping + in-chat search scrolling (MUST come AFTER useChatScrollPosition)
  const { handleSearchHit, scrollToRow, handleRoomJumpToDate } = useChatSearchJump({
    sessionList,
    activeChat,
    setActiveChat,
    setActiveTab,
    setActiveChannel,
    setActiveStatusContactId,
    switchTab,
    openAlertRef,
    messages,
    loadingMessages: threadQuery.isLoading,
    hasMoreMessages: threadQuery.hasNextPage,
    messagesContainerRef,
    showRow,
  });

  // 10. Chat row actions, address book & blocklist queries, cross-tab sync, and action dialogs
  const rowActionState = useChatRowActions({
    sessionList,
    activeChat,
    setActiveChat,
    setActiveTab,
    setContactInfoFor,
    canWrite,
    canReadContacts,
    chatFilter,
    resolvedPhoneData: tabData.resolvedPhoneData,
    markRead,
    chatUpdatedAtRef: realtime.chatUpdatedAtRef,
    chatUpdateArrivedRef: realtime.chatUpdateArrivedRef,
  });

  // Sidebar filtering for Chats tab
  const searching = searchQuery.trim() !== '';
  const searchedChats = filterChats(chats, searchQuery);
  const archivedCount = filterChats(chats, '').filter(c => c.archived).length;
  const shownChats = applyChatListFilter(
    searching ? searchedChats : searchedChats.filter(c => c.archived === showArchived),
    chatFilter,
    rowActionState.savedContactKeys,
    rowActionState.resolvedPhoneOf,
  );
  const filteredChats = showArchived
    ? shownChats
    : [...shownChats.filter(c => c.pinned), ...shownChats.filter(c => !c.pinned)];

  // 11. Focus restoration, composer focus, Escape handling, and media play capture
  const revealChatRowRef = useRef<((chatId: string) => boolean) | null>(null);
  const {
    chatPageRef,
    contactToggleRef,
    closeContactInfo,
    pagePressRef,
    requestComposerFocus,
    handleSelectChat,
    startReply,
  } = useChatRoomFocus({
    selectedSessionId,
    activeChat,
    activeChatIdRef: sessionList.activeChatIdRef,
    activeChannel,
    activeStatusContactId,
    activeStatusGroup,
    showNewChat,
    roomSearchOpen,
    showContactInfo,
    setActiveChat,
    setActiveChannel,
    setActiveStatusContactId,
    setRoomSearchOpen,
    setContactInfoFor,
    setShowNewChat,
    setReplyingTo: draftsAndMedia.setReplyingTo,
    revealChatRowRef,
  });

  const handleOpenNewChat = (chat: Chat, sessionId: string) => {
    if (sessionId !== sessionList.selectedSessionRef.current) return;
    const listed = sessionList.chatsOwnerRef.current === sessionId;
    const existing = listed ? sessionList.chatsRef.current.find(c => c.id === chat.id) : undefined;
    if (listed && !existing) setChats(prev => (prev.some(c => c.id === chat.id) ? prev : [chat, ...prev]));
    setActiveTab('chats');
    setActiveChannel(null);
    setActiveStatusContactId(null);
    setActiveChat(existing ?? chat);
    requestComposerFocus();
    setShowNewChat(false);
    setChatFilter('all');
    setSearchQuery('');
  };

  const handleCopyChatId = async () => {
    if (!activeChat) return;
    if (await copyToClipboard(activeChat.id)) showSuccessToast(t('chats.chatIdCopied'));
    else showErrorToast(t('common.copyFailed'));
  };

  return (
    <div
      className="chats-page"
      ref={chatPageRef}
      onPointerDownCapture={e => {
        pagePressRef.current = e.pointerType;
      }}
      onKeyDownCapture={() => {
        pagePressRef.current = '';
      }}
    >
      <h1 className="visually-hidden">{t('nav.chats')}</h1>

      <ChatsStatusGate
        connectionFailed={realtime.connectionFailed}
        onReconnect={realtime.reconnect}
        chatsFailure={chatsFailure}
        loadingChats={loadingChats}
        onRetryChats={() => void sessionList.loadChats(selectedSessionId)}
        loadingSessions={sessionList.loadingSessions}
        sessionsFailure={sessionList.sessionsFailure}
        onRetrySessions={() => void sessionList.loadSessions()}
        hasSessions={sessions.length > 0}
      >
        <div
          className={`chats-layout ${activeChat || activeChannel || activeStatusGroup ? 'has-active-chat' : ''} ${
            activeChat && showContactInfo ? 'has-contact-info' : ''
          }`}
        >
          <ChatSidebar
            sessions={sessions}
            pickerSessions={sessionList.listedSessions}
            selectedSessionId={selectedSessionId}
            onSelectSession={setSelectedSessionId}
            activeTab={activeTab}
            onSwitchTab={switchTab}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            onComposeStatus={() => {
              if (canSendStatus) setComposeOpen(true);
            }}
            formatChatTime={draftsAndMedia.formatChatTime}
            messageSearch={
              canSearch ? <GlobalSearch currentSessionId={selectedSessionId} onHit={handleSearchHit} /> : null
            }
            messageAlerts={
              alertsAvailable
                ? { enabled: realtime.messageAlerts.enabled, onToggle: realtime.messageAlerts.toggle }
                : undefined
            }
            onNewChat={canWrite ? () => setShowNewChat(true) : undefined}
            revealChatRowRef={revealChatRowRef}
            newChatPanel={
              canWrite && showNewChat ? (
                <NewChatPanel
                  sessionId={selectedSessionId}
                  onOpenChat={handleOpenNewChat}
                  findListedChat={sessionList.findListedChat}
                  onClose={() => setShowNewChat(false)}
                />
              ) : null
            }
            chatsTab={{
              loading:
                loadingChats ||
                (chatFilter === 'unknown' &&
                  Boolean(selectedSessionId) &&
                  rowActionState.contactsQuery.isPending &&
                  !rowActionState.contactsFailed),
              filterError:
                canReadContacts && rowActionState.contactsFailed
                  ? {
                      retrying: rowActionState.contactsQuery.isFetching,
                      onRetry: () => {
                        if (canReadContactsRef.current) void rowActionState.contactsQuery.refetch();
                      },
                    }
                  : undefined,
              chats: filteredChats,
              filter: chatFilter,
              onFilterChange: setChatFilter,
              rowActions: rowActionState.rowActions,
              archive: { count: archivedCount, showing: showArchived, onToggle: () => setShowArchived(v => !v) },
              activeChatId: activeChat?.id,
              pictures: tabData.listPics.data,
              drafts: draftsAndMedia.sessionDrafts,
              onSelectChat: handleSelectChat,
            }}
            channelsTab={{
              engineLoading: engineType === null,
              supported: tabData.channelsSupported,
              query: tabData.channelsQuery,
              channels: tabData.filteredChannels,
              activeChannelId: activeChannel?.id,
              onSelectChannel: setActiveChannel,
            }}
            statusTab={{
              loading: tabData.statusesQuery.isLoading,
              // Told by all that was read: `groups` holds only what the search leaves of it.
              error: tabData.statusesQuery.isError && !tabData.statusesQuery.data?.length,
              stale: tabData.statusesQuery.isError && !!tabData.statusesQuery.data?.length,
              groups: tabData.groupedStatuses,
              activeContactId: activeStatusContactId,
              onSelectContact: setActiveStatusContactId,
            }}
          />

          <div className="chats-room">
            {activeChat ? (
              <div className="room-container">
                <h2 className="visually-hidden">{activeChatTitle}</h2>
                <ChatRoomHeader
                  sessionId={selectedSessionId}
                  activeChat={activeChat}
                  currentChat={chats.find(c => c.id === activeChat.id) ?? activeChat}
                  title={activeChatTitleText}
                  phoneSubtitle={
                    activePhoneText && named ? (
                      <span className="room-contact-phone" title={activePhoneText}>
                        <bdi dir="ltr">{activePhoneText}</bdi>
                      </span>
                    ) : null
                  }
                  pictureUrl={tabData.activePp.data}
                  onAvatarError={() => {
                    if (canReadContactsRef.current) void tabData.activePp.refetch();
                  }}
                  contactInfoLabel={contactInfoLabel}
                  showContactInfo={showContactInfo}
                  onToggleContactInfo={() => setContactInfoFor(showContactInfo ? '' : openRoomKey)}
                  contactToggleRef={contactToggleRef}
                  canSearch={canSearch}
                  roomSearchOpen={roomSearchOpen}
                  onRoomSearchOpenChange={setRoomSearchOpen}
                  onSearchHit={hit => scrollToRow(row => row.dataset.waMessageId === hit.waMessageId)}
                  onJumpToDate={handleRoomJumpToDate}
                  rowActions={rowActionState.rowActions}
                  onCopyChatId={() => void handleCopyChatId()}
                  onCloseChat={() => setActiveChat(null)}
                />

                <ChatThread
                  sessionId={selectedSessionId}
                  activeChat={activeChat}
                  messages={messages}
                  loadingMessages={threadQuery.isLoading}
                  messagesError={threadQuery.isError}
                  messagesContainerRef={messagesContainerRef}
                  hasMoreMessages={Boolean(threadQuery.hasNextPage)}
                  loadingOlderMessages={threadQuery.isFetchingNextPage}
                  refreshFailed={refreshFailed({
                    isRefetchError: threadRefreshError,
                    isFetchNextPageError: olderPageError,
                  })}
                  refreshing={threadQuery.isFetching}
                  onLoadOlderMessages={handleLoadOlderMessages}
                  onMediaLoad={onMediaLoad}
                  measureMedia={measureMedia}
                  onOpenImage={draftsAndMedia.handleOpenImage}
                  onReply={startReply}
                  onReact={handleReactMessage}
                  onDelete={handleDeleteMessage}
                  onClickButton={handleClickButton}
                  onStoreMedia={handleStoreMedia}
                  mediaFetchOf={mediaFetchOf}
                  onMediaFetch={noteMediaFetch}
                  buttonPromptState={buttonPromptState}
                />

                <ChatComposer
                  selectedSessionId={selectedSessionId}
                  activeChat={activeChat}
                  roomId={movedChat?.to === activeChat.id ? movedChat.from : activeChat.id}
                  replyingTo={draftsAndMedia.replyingTo}
                  setReplyingTo={draftsAndMedia.setReplyingTo}
                  onMessageAppended={onMessageAppended}
                  onSent={sessionList.promoteSentChat}
                  onSendConfirmed={draftsAndMedia.handleSendConfirmed}
                  onSendFailed={draftsAndMedia.restoreRefusedDraft}
                  initialDraft={draftsAndMedia.chatDrafts[openRoomKey] ?? ''}
                  draftsRef={draftsAndMedia.draftsRef}
                  retryKeysRef={draftsAndMedia.retryKeysRef}
                  insertedDrafts={draftsAndMedia.insertedDrafts}
                  setInsertedDrafts={draftsAndMedia.setInsertedDrafts}
                  composerHandleRef={draftsAndMedia.composerHandleRef}
                  attachment={draftsAndMedia.attachment}
                  setAttachment={draftsAndMedia.setAttachment}
                  previewUrl={draftsAndMedia.previewUrl}
                  setPreviewUrl={draftsAndMedia.setPreviewUrl}
                />
              </div>
            ) : activeChannel ? (
              <ChannelRoomPane
                key={activeChannel.id}
                channel={activeChannel}
                messages={tabData.visibleChannelMessages}
                isLoading={tabData.channelMessages.isLoading}
                error={tabData.channelMessages.error}
                formatChatTime={draftsAndMedia.formatChatTime}
                onClose={() => setActiveChannel(null)}
              />
            ) : activeStatusGroup ? (
              <StatusRoomPane
                key={activeStatusGroup.contact.id}
                group={activeStatusGroup}
                sessionId={selectedSessionId}
                formatChatTime={draftsAndMedia.formatChatTime}
                onClose={() => setActiveStatusContactId(null)}
              />
            ) : (
              <div className="chats-room-placeholder">
                <MessageSquare size={80} className="placeholder-icon" />
                <h2>{t('chats.placeholderTitle')}</h2>
                <p>{t('chats.placeholderDesc')}</p>
              </div>
            )}
          </div>

          {activeChat && showContactInfo && (
            <ContactInfoPanel
              chat={activeChat}
              title={activeChatTitleText}
              label={contactInfoLabel}
              named={Boolean(named)}
              phoneText={activePhoneText}
              pictureUrl={tabData.activePp.data}
              onAvatarError={() => {
                if (canReadContactsRef.current) void tabData.activePp.refetch();
              }}
              onClose={closeContactInfo}
              chatIdDetail={
                <dd className="mono">
                  <bdi dir="ltr" title={activeChat.id}>
                    {activeChat.id}
                  </bdi>
                  <button
                    type="button"
                    className="icon-btn small"
                    onClick={() => void handleCopyChatId()}
                    title={t('chats.copyChatId')}
                    aria-label={t('chats.copyChatId')}
                  >
                    <Copy size={14} />
                  </button>
                </dd>
              }
            />
          )}
        </div>
      </ChatsStatusGate>

      <ChatModals
        selectedSessionId={selectedSessionId}
        sessions={sessions}
        lightbox={{
          items: draftsAndMedia.imageMedia,
          index: draftsAndMedia.lightboxIndex,
          onClose: draftsAndMedia.handleCloseLightbox,
          onNavigate: draftsAndMedia.handleNavigateLightbox,
        }}
        dialogs={rowActionState}
        composeOpen={composeOpen}
        onCloseCompose={() => setComposeOpen(false)}
        onStatusPosted={() => {
          if (canReadStatusRef.current && activeTabRef.current === 'status') void tabData.statusesQuery.refetch();
        }}
      />
    </div>
  );
}
