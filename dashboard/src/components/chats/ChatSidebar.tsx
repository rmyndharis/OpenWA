import {
  memo,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type UIEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  Archive,
  ArrowLeft,
  Bell,
  BellOff,
  Pin,
  CircleDashed,
  Loader2,
  Megaphone,
  MessageSquarePlus,
  Plus,
  Search,
  TextSearch,
  X,
} from 'lucide-react';
import type { UseQueryResult } from '@tanstack/react-query';
import type { Channel, Chat, ContactStatusGroup, Session } from '../../services/api';
import { useDeniedPermissions, useRole } from '../../hooks/useRole';
import { CHAT_LIST_FILTERS, type ChatListFilter } from '../../utils/chatFilters';
import { chatTitle, savedChatName } from '../../utils/formatPhone';
import { onTabListKeyDown } from '../../utils/tabKeys';
import { contactSnippet, isVCardBody } from '../../utils/vcard';
import ChatAvatar from './ChatAvatar';
import SessionPicker from './SessionPicker';
import ChatRowMenu from './ChatRowMenu';
import type { ChatRowActions } from './chatActionItems';

export type ChatsTab = 'chats' | 'channels' | 'status';

// Uniform-row windowing kicks in above 40 rows so small lists render directly without scroll-container math.
const CHAT_LIST_VIRTUALIZE_THRESHOLD = 40;
const CHAT_ROW_HEIGHT_PX = 72;
const CHAT_LIST_OVERSCAN = 6;

interface ChatSidebarProps {
  /** The ready sessions the page can open. */
  sessions: Session[];
  /** Every session the gateway lists, for the switcher to show with its state; defaults to `sessions`. */
  pickerSessions?: Session[];
  selectedSessionId: string;
  onSelectSession: (sessionId: string) => void;
  activeTab: ChatsTab;
  onSwitchTab: (tab: ChatsTab) => void;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  onComposeStatus: () => void;
  formatChatTime: (timestamp?: number) => string;
  /** The full-text message search, or null when this key may not search. Shown behind a header toggle. */
  messageSearch?: ReactNode;
  /** New-message alerts (a tone and a browser notification), turned on and off from the header. */
  messageAlerts?: { enabled: boolean; onToggle: () => void };
  /** Opens the new-chat panel; absent for a key that cannot write. */
  onNewChat?: () => void;
  /** The new-chat panel, rendered in place of the lists while it is open. */
  newChatPanel?: ReactNode;
  /** Imperative hook letting the page reveal and focus a virtualized chat row when a room closes. */
  revealChatRowRef?: RefObject<((chatId: string) => boolean) | null>;
  chatsTab: {
    loading: boolean;
    /** Set when the filter in use cannot be decided because the address book could not be read. */
    filterError?: { retrying: boolean; onRetry: () => void };
    chats: Chat[];
    filter: ChatListFilter;
    onFilterChange: (filter: ChatListFilter) => void;
    activeChatId?: string;
    pictures?: Record<string, string | null>;
    /** Parked composer text by chat id (current session). Shown on rows that are not open. */
    drafts?: Record<string, string>;
    /** `byPointer` says the row was clicked with a mouse, a pen or a finger, where a key leaves it unset. */
    onSelectChat: (chat: Chat, byPointer?: boolean) => void;
    /** The actions behind the chevron on a group or 1:1 row. */
    rowActions?: ChatRowActions;
    /** The archive: how many chats it holds, whether the list shows it, and the switch between the two. */
    archive?: { count: number; showing: boolean; onToggle: () => void };
  };
  channelsTab: {
    engineLoading: boolean;
    supported: boolean;
    query: UseQueryResult<Channel[], Error>;
    channels: Channel[];
    activeChannelId?: string;
    onSelectChannel: (channel: Channel) => void;
  };
  statusTab: {
    loading: boolean;
    /** Set when no statuses could be read. */
    error: boolean;
    /** Set when the statuses on screen could not be read again. */
    stale?: boolean;
    groups: ContactStatusGroup[];
    activeContactId: string | null;
    onSelectContact: (contactId: string) => void;
  };
}

interface ChatListRowProps {
  chat: Chat;
  active: boolean;
  pictureUrl?: string | null;
  formatChatTime: (timestamp?: number) => string;
  /** The day the list was drawn on (Date.toDateString), which decides Today and Yesterday in the time. */
  today: string;
  /** Unsent composer text parked for this chat. The row of the open chat does not show it. */
  draft?: string;
  onSelectChat: (chat: Chat, byPointer?: boolean) => void;
  rowActions?: ChatRowActions;
  menuOpen: boolean;
  onMenuOpenChange: (chatId: string, open: boolean) => void;
}

// One row of the chat list, with its menu for a group or a 1:1 chat. Drawn again only when what it shows changes, so
// a keystroke in the composer or a message for another chat leaves every other row alone, however long the list.
// The page's row actions are new functions on each of its renders, and a closed menu runs none of them (it asks for
// what it needs once open, see ChatRowMenu), so their identity counts only for the row whose menu is open, which then
// follows the page: a contact the address book now holds turns Save into Rename.
const ChatListRow = memo(
  function ChatListRow({
    chat,
    active,
    pictureUrl,
    formatChatTime,
    draft,
    onSelectChat,
    rowActions,
    menuOpen,
    onMenuOpenChange,
  }: ChatListRowProps) {
    const { t } = useTranslation();
    const onOpenChange = useCallback((open: boolean) => onMenuOpenChange(chat.id, open), [onMenuOpenChange, chat.id]);
    // Contact shares store the raw vCard in lastMessage; show name/phone (or a label) instead.
    const lastSnippet =
      chat.lastMessageType === 'contact' || isVCardBody(chat.lastMessage)
        ? contactSnippet(chat.lastMessage, `👤 ${t('chats.media.contact')}`)
        : chat.lastMessage || '';
    // Text that is only whitespace is nothing to send, so it is no draft to show either.
    const showDraft = Boolean(draft?.trim()) && !active;
    const snippetTitle = showDraft ? draft : lastSnippet;
    const card = (
      <div
        role="button"
        tabIndex={0}
        data-chat-id={chat.id}
        aria-current={active ? 'true' : undefined}
        className={`chat-item-card ${active ? 'active' : ''} ${chat.unreadCount !== 0 ? 'unread' : ''}`}
        // A double click's second press would move focus from the message field back to the row, and its click opens
        // nothing, so nothing would return it: that press is refused.
        onMouseDown={e => {
          if (e.detail > 1) e.preventDefault();
        }}
        // A click made with a pointer has a count. One with no press behind it (assistive technology, a script) has
        // none and, like Enter and Space below, leaves focus on the row.
        onClick={e => onSelectChat(chat, e.detail > 0)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectChat(chat);
          }
        }}
      >
        <ChatAvatar chatId={chat.id} pictureUrl={pictureUrl} kind={chat.kind} />

        <div className="chat-item-info">
          <div className="chat-item-top">
            {/* The tooltip adds what the text does not say: the id of a chat with no name of its own. */}
            <span className="chat-item-name" title={savedChatName(chat) ? chatTitle(chat) : chat.id}>
              {chatTitle(chat)}
            </span>
            {chat.kind !== 'individual' && chat.kind !== 'unknown' && (
              <span className={`chat-kind-badge kind-${chat.kind}`}>{t(`chats.kind.${chat.kind}`)}</span>
            )}
            {/* Ternary, not `&&`: a chat with no messages carries timestamp 0, and React
                renders the number 0 as text — so `0 && <span/>` painted a literal "0"
                where the time belongs, on every such row. */}
            {chat.timestamp ? <span className="chat-item-time">{formatChatTime(chat.timestamp)}</span> : null}
          </div>
          <div className="chat-item-bottom">
            {/* An empty snippet with a timestamp is a message with no text (a voice note, a sticker,
                an uncaptioned photo), not an empty chat. A parked draft replaces the last-message
                preview until the room is open again. Its label stands beside the snippet, not in it:
                inside, the label's first letter would set the direction of the whole line, and a draft
                written the other way round would lose its start to the ellipsis. */}
            {showDraft && <span className="chat-item-draft-label">{t('chats.draftLabel')}</span>}
            <span className="chat-item-snippet" title={snippetTitle || undefined}>
              {showDraft
                ? draft
                : lastSnippet || (!chat.timestamp && <span className="no-message">{t('chats.noMessageYet')}</span>)}
            </span>
            {(chat.muted || chat.pinned) && (
              <span className="chat-item-flags">
                {chat.muted && <BellOff size={15} role="img" aria-label={t('chats.rowActions.mutedLabel')} />}
                {chat.pinned && <Pin size={15} role="img" aria-label={t('chats.rowActions.pinnedLabel')} />}
              </span>
            )}
            {/* A negative count is a chat marked unread (Baileys reports -1): a badge with no number. Each badge is an
                image, as the flags beside it are: a label on a bare span is dropped by most screen readers. */}
            {chat.unreadCount < 0 ? (
              <span
                className="chat-unread-badge"
                role="img"
                title={t('chats.markedUnread')}
                aria-label={t('chats.markedUnread')}
              />
            ) : chat.unreadCount > 0 ? (
              <span
                className="chat-unread-badge"
                role="img"
                title={t('chats.unreadBadge', { count: chat.unreadCount })}
                aria-label={t('chats.unreadBadge', { count: chat.unreadCount })}
              >
                {chat.unreadCount > 99 ? '99+' : chat.unreadCount}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    );
    if (!rowActions || (chat.kind !== 'group' && chat.kind !== 'individual')) return card;
    return (
      <div className="chat-item-wrap has-menu">
        {card}
        <ChatRowMenu chat={chat} actions={rowActions} open={menuOpen} onOpenChange={onOpenChange} />
      </div>
    );
  },
  (a, b) =>
    a.chat === b.chat &&
    a.active === b.active &&
    a.pictureUrl === b.pictureUrl &&
    a.formatChatTime === b.formatChatTime &&
    a.today === b.today &&
    a.draft === b.draft &&
    a.onSelectChat === b.onSelectChat &&
    a.menuOpen === b.menuOpen &&
    a.onMenuOpenChange === b.onMenuOpenChange &&
    (b.menuOpen ? a.rowActions === b.rowActions : !a.rowActions === !b.rowActions),
);

// LEFT SIDEBAR: session switcher, header actions, Chats/Channels/Status tab bar, search, quick filters,
// and the per-tab lists. The page owns all queries/state; this component renders them and reports
// interactions up.
function ChatSidebar({
  sessions,
  pickerSessions,
  selectedSessionId,
  onSelectSession,
  activeTab,
  onSwitchTab,
  searchQuery,
  onSearchQueryChange,
  onComposeStatus,
  formatChatTime,
  messageSearch,
  messageAlerts,
  onNewChat,
  newChatPanel,
  revealChatRowRef,
  chatsTab,
  channelsTab,
  statusTab,
}: ChatSidebarProps) {
  const { t } = useTranslation();
  // Posting a status needs an operator key; a read-only key would only reach a 403.
  const { canWrite, scoped } = useRole();
  // A tab whose list the key may not read (channels:read, status:read) is not offered unless the key may still post
  // statuses (status:send on Status), nor is the Unknown filter, which the address book decides (contacts:read).
  const deniedPermissions = useDeniedPermissions();
  const tabs = (['chats', 'channels', 'status'] as const).filter(
    tab =>
      tab === 'chats' ||
      !deniedPermissions.includes(`${tab}:read`) ||
      (tab === 'status' && canWrite && !deniedPermissions.includes('status:send')),
  );
  const filters = deniedPermissions.includes('contacts:read')
    ? CHAT_LIST_FILTERS.filter(filter => filter !== 'unknown')
    : CHAT_LIST_FILTERS;
  const [showMessageSearch, setShowMessageSearch] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const chatsListRef = useRef<HTMLDivElement | null>(null);
  const [scrollWindow, setScrollWindow] = useState<{ scrollTop: number; viewportHeight: number }>({
    scrollTop: 0,
    viewportHeight: 0,
  });
  const [rowHeight, setRowHeight] = useState<number>(CHAT_ROW_HEIGHT_PX);
  const showChatsList = !newChatPanel && activeTab === 'chats';
  const scrollResetKey = `${showChatsList ? 1 : 0}:${selectedSessionId}:${searchQuery}:${chatsTab.filter}:${chatsTab.archive?.showing ? 1 : 0}`;
  const [prevScrollResetKey, setPrevScrollResetKey] = useState(scrollResetKey);
  if (prevScrollResetKey !== scrollResetKey) {
    setPrevScrollResetKey(scrollResetKey);
    if (scrollWindow.scrollTop !== 0) {
      setScrollWindow(prev => (prev.scrollTop === 0 ? prev : { ...prev, scrollTop: 0 }));
    }
  }
  const totalChats = chatsTab.chats.length;
  const hasChatRows = showChatsList && !chatsTab.loading && !chatsTab.filterError && totalChats > 0;
  const pendingFocusChatIdRef = useRef<string | null>(null);
  const [pendingFocusSeq, setPendingFocusSeq] = useState(0);

  useLayoutEffect(() => {
    const el = chatsListRef.current;
    if (el && el.scrollTop !== 0) el.scrollTop = 0;
  }, [scrollResetKey]);

  useLayoutEffect(() => {
    const el = chatsListRef.current;
    if (!el || !showChatsList) return;
    const syncLayout = () => {
      const nextHeight = el.clientHeight;
      // Preserving the last positive viewport height across display:none collapse (such as opening
      // a chat on narrow screens) avoids de-virtualizing and mounting the entire list off-screen.
      if (nextHeight <= 0) return;
      const nextTop = el.scrollTop;
      setScrollWindow(prev =>
        prev.viewportHeight === nextHeight && prev.scrollTop === nextTop
          ? prev
          : { scrollTop: nextTop, viewportHeight: nextHeight },
      );
      const firstRow = el.querySelector<HTMLElement>('.chat-item-wrap, .chat-item-card');
      const measured = firstRow ? Math.round(firstRow.getBoundingClientRect().height) : 0;
      if (measured > 0) {
        setRowHeight(prev => (prev === measured ? prev : measured));
      }
    };
    syncLayout();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncLayout);
    observer.observe(el);
    return () => observer.disconnect();
  }, [showChatsList, hasChatRows]);

  useImperativeHandle(
    revealChatRowRef,
    () => (chatId: string) => {
      if (!showChatsList || chatsTab.loading || chatsTab.filterError) return false;
      const index = chatsTab.chats.findIndex(chat => chat.id === chatId);
      if (index === -1) return false;
      const el = chatsListRef.current;
      const viewport = el && el.clientHeight > 0 ? el.clientHeight : scrollWindow.viewportHeight;
      if (viewport <= 0) return false;
      const maxScrollTop = Math.max(0, totalChats * rowHeight - viewport);
      const rowTop = index * rowHeight;
      const rowBottom = rowTop + rowHeight;
      const currentTop = el && el.clientHeight > 0 ? el.scrollTop : scrollWindow.scrollTop;
      let nextTop = currentTop;
      if (rowTop < currentTop) nextTop = rowTop;
      else if (rowBottom > currentTop + viewport) nextTop = rowBottom - viewport;
      nextTop = Math.min(Math.max(0, nextTop), maxScrollTop);
      if (el) el.scrollTop = nextTop;
      setScrollWindow(prev =>
        prev.scrollTop === nextTop && prev.viewportHeight === viewport
          ? prev
          : { scrollTop: nextTop, viewportHeight: viewport },
      );
      pendingFocusChatIdRef.current = chatId;
      setPendingFocusSeq(seq => seq + 1);
      return true;
    },
    [
      showChatsList,
      chatsTab.loading,
      chatsTab.filterError,
      chatsTab.chats,
      totalChats,
      rowHeight,
      scrollWindow.viewportHeight,
      scrollWindow.scrollTop,
    ],
  );

  useLayoutEffect(() => {
    const chatId = pendingFocusChatIdRef.current;
    if (!chatId) return;
    pendingFocusChatIdRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const el = chatsListRef.current;
    const target = Array.from(el?.querySelectorAll<HTMLElement>('[data-chat-id]') ?? []).find(
      row => row.dataset.chatId === chatId,
    );
    if (target) {
      const listRect = el?.getBoundingClientRect();
      const rowRect = target.getBoundingClientRect();
      const visible = !listRect || (rowRect.top >= listRect.top && rowRect.bottom <= listRect.bottom);
      if (!visible) target.scrollIntoView({ block: 'nearest' });
      target.focus({ preventScroll: visible });
    } else {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, [pendingFocusSeq]);

  const onChatsListScroll = useCallback((e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const nextTop = el.scrollTop;
    const nextHeight = el.clientHeight;
    setScrollWindow(prev => {
      const viewportHeight = nextHeight > 0 ? nextHeight : prev.viewportHeight;
      return prev.scrollTop === nextTop && prev.viewportHeight === viewportHeight
        ? prev
        : { scrollTop: nextTop, viewportHeight };
    });
  }, []);

  const virtualized =
    !chatsTab.loading &&
    !chatsTab.filterError &&
    totalChats > CHAT_LIST_VIRTUALIZE_THRESHOLD &&
    scrollWindow.viewportHeight > 0;
  let visibleChats = chatsTab.chats;
  let topSpacerHeight = 0;
  let bottomSpacerHeight = 0;
  if (virtualized) {
    const viewport = scrollWindow.viewportHeight;
    const maxScrollTop = Math.max(0, totalChats * rowHeight - viewport);
    const clampedTop = Math.min(Math.max(0, scrollWindow.scrollTop), maxScrollTop);
    const firstVisible = Math.floor(clampedTop / rowHeight);
    const visibleCount = Math.ceil(viewport / rowHeight);
    const startIndex = Math.max(0, firstVisible - CHAT_LIST_OVERSCAN);
    const endIndex = Math.min(totalChats, firstVisible + visibleCount + CHAT_LIST_OVERSCAN);
    visibleChats = chatsTab.chats.slice(startIndex, endIndex);
    topSpacerHeight = startIndex * rowHeight;
    bottomSpacerHeight = Math.max(0, (totalChats - endIndex) * rowHeight);
  }

  // The one row whose menu is open (opening another closes it), drawn again as the page's actions change.
  const [menuChatId, setMenuChatId] = useState<string | null>(null);
  const onMenuOpenChange = useCallback(
    (chatId: string, open: boolean) => setMenuChatId(current => (open ? chatId : current === chatId ? null : current)),
    [],
  );
  // Clear an open row menu when its chat leaves the rendered window so scrolling back does not reopen it.
  if (menuChatId !== null && !visibleChats.some(chat => chat.id === menuChatId)) {
    setMenuChatId(null);
  }
  // Read on every render of the list, so the rows' Today and Yesterday move on with the first render of a new day.
  const today = new Date().toDateString();
  const channelsStale = Boolean(channelsTab.query.error && channelsTab.query.data?.length);
  const staleReason =
    (activeTab === 'channels' && channelsStale && t('dashboard.loadError')) ||
    (activeTab === 'status' && statusTab.stale && t('chats.status.loadError'));

  if (newChatPanel) {
    return <aside className="chats-sidebar">{newChatPanel}</aside>;
  }

  return (
    <aside className="chats-sidebar">
      <header className="sidebar-header">
        <SessionPicker
          sessions={pickerSessions ?? sessions}
          selectedSessionId={selectedSessionId}
          onSelectSession={onSelectSession}
          // A session-scoped key cannot create a session (the Sessions page hides its form), so it gets no
          // link to pair another number.
          canAddSession={canWrite && !scoped}
        />

        <div className="sidebar-header-actions">
          {messageSearch && (
            <button
              type="button"
              className={`icon-btn ${showMessageSearch ? 'active' : ''}`}
              onClick={() => setShowMessageSearch(open => !open)}
              title={t('chats.searchMessages')}
              aria-label={t('chats.searchMessages')}
              aria-pressed={showMessageSearch}
            >
              <TextSearch size={22} />
            </button>
          )}
          {messageAlerts && (
            <button
              type="button"
              className={`icon-btn ${messageAlerts.enabled ? 'active' : ''}`}
              onClick={messageAlerts.onToggle}
              title={t('chats.alerts.toggle')}
              aria-label={t('chats.alerts.toggle')}
              aria-pressed={messageAlerts.enabled}
            >
              {messageAlerts.enabled ? <Bell size={22} /> : <BellOff size={22} />}
            </button>
          )}
          {onNewChat && (
            <button
              type="button"
              className="icon-btn"
              data-new-chat
              onClick={onNewChat}
              title={t('chats.newChat.title')}
              aria-label={t('chats.newChat.title')}
            >
              <MessageSquarePlus size={22} />
            </button>
          )}
        </div>
      </header>

      {/* Full-text search over the stored messages of every session, collapsed by default. */}
      {messageSearch && showMessageSearch && <div className="sidebar-message-search">{messageSearch}</div>}

      <div className="sidebar-header-box">
        {/* Chats / Channels / Status tabs */}
        <div className="chats-tabs" role="tablist" onKeyDown={onTabListKeyDown}>
          {tabs.map(tab => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={activeTab === tab}
              tabIndex={activeTab === tab ? 0 : -1}
              className={`chats-tab ${activeTab === tab ? 'active' : ''}`}
              onClick={() => onSwitchTab(tab)}
            >
              {t(`chats.tab.${tab}`)}
            </button>
          ))}
        </div>

        {/* Search bar */}
        <div className="chat-search-input">
          <Search size={18} />
          <input
            ref={searchRef}
            type="text"
            placeholder={t('chats.searchPlaceholder')}
            value={searchQuery}
            onChange={e => onSearchQueryChange(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="search-clear"
              onClick={() => {
                onSearchQueryChange('');
                // The button leaves the page with the text, and focus would go with it.
                searchRef.current?.focus();
              }}
              aria-label={t('chats.clearSearch')}
              title={t('chats.clearSearch')}
            >
              <X size={16} />
            </button>
          )}
        </div>

        {/* Compose a new status - only meaningful on the Status tab when status:send is allowed. */}
        {activeTab === 'status' && canWrite && !deniedPermissions.includes('status:send') && (
          <button type="button" className="btn-primary status-compose-trigger" onClick={onComposeStatus}>
            <Plus size={16} />
            {t('chats.status.compose')}
          </button>
        )}
      </div>

      {/* Quick filters over the chat list. Toggle buttons, not tabs: the tab bar above already is one. */}
      {activeTab === 'chats' && (
        <div className="chat-filters" role="group" aria-label={t('chats.filters.label')}>
          {filters.map(filter => (
            <button
              key={filter}
              type="button"
              aria-pressed={chatsTab.filter === filter}
              className={`chat-filter-pill ${chatsTab.filter === filter ? 'active' : ''}`}
              onClick={() => chatsTab.onFilterChange(filter)}
            >
              {t(`chats.filters.${filter}`)}
            </button>
          ))}
        </div>
      )}

      {/* Chat list */}
      {activeTab === 'chats' && (
        <div className="chats-list" ref={chatsListRef} onScroll={onChatsListScroll}>
          {/* The archive's entry heads the list, and its view says where it is and leads back. */}
          {!chatsTab.loading && chatsTab.archive && (chatsTab.archive.showing || chatsTab.archive.count > 0) && (
            <button type="button" className="chat-archive-entry" onClick={chatsTab.archive.onToggle}>
              {chatsTab.archive.showing ? <ArrowLeft size={20} /> : <Archive size={20} />}
              <span>
                {chatsTab.archive.showing ? t('chats.rowActions.archivedTitle') : t('chats.rowActions.archivedEntry')}
              </span>
              {!chatsTab.archive.showing && <span className="chat-archive-count">{chatsTab.archive.count}</span>}
            </button>
          )}
          {chatsTab.loading ? (
            <div className="chats-list-loading">
              <Loader2 className="animate-spin" size={24} />
              <span>{t('chats.loadingChats')}</span>
            </div>
          ) : chatsTab.filterError ? (
            <div className="chats-list-empty">
              <AlertCircle size={24} className="text-warn" />
              <span>{t('chats.newChat.contactsError')}</span>
              {/* aria-disabled, not disabled, so the keyboard stays on the button while the read runs; Chats.css dims it. */}
              <button
                type="button"
                className="btn-secondary"
                aria-disabled={chatsTab.filterError.retrying}
                aria-busy={chatsTab.filterError.retrying}
                onClick={() => {
                  if (!chatsTab.filterError?.retrying) chatsTab.filterError?.onRetry();
                }}
              >
                {chatsTab.filterError.retrying && <Loader2 className="animate-spin" size={16} />}
                {t('common.retry')}
              </button>
            </div>
          ) : chatsTab.chats.length === 0 ? (
            <div className="chats-list-empty">
              <span>
                {chatsTab.archive?.showing
                  ? t('chats.rowActions.archiveEmpty')
                  : chatsTab.filter === 'all'
                    ? t('chats.empty')
                    : t('chats.noFilterResults')}
              </span>
            </div>
          ) : (
            <>
              {topSpacerHeight > 0 && (
                <div
                  className="chats-list-spacer-top"
                  aria-hidden="true"
                  style={{ height: `${topSpacerHeight}px`, flexShrink: 0 }}
                />
              )}
              {visibleChats.map(chat => (
                <ChatListRow
                  key={chat.id}
                  chat={chat}
                  active={chatsTab.activeChatId === chat.id}
                  pictureUrl={chatsTab.pictures?.[chat.id]}
                  formatChatTime={formatChatTime}
                  today={today}
                  draft={chatsTab.drafts?.[chat.id]}
                  onSelectChat={chatsTab.onSelectChat}
                  rowActions={chatsTab.rowActions}
                  menuOpen={menuChatId === chat.id}
                  onMenuOpenChange={onMenuOpenChange}
                />
              ))}
              {bottomSpacerHeight > 0 && (
                <div
                  className="chats-list-spacer-bottom"
                  aria-hidden="true"
                  style={{ height: `${bottomSpacerHeight}px`, flexShrink: 0 }}
                />
              )}
            </>
          )}
        </div>
      )}

      {/* A failed refetch keeps the channels or statuses on screen, which can be out of date. */}
      {staleReason && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">{staleReason}</span>
        </div>
      )}

      {/* Channels list — wwjs-only (newsletter/channel API isn't implemented on Baileys, which
          throws 501 for both listing and reading). channelsQuery is gated off entirely on that
          engine, so the branch order below never depends on a request having actually run. */}
      {activeTab === 'channels' && (
        <div className="chats-list">
          {channelsTab.engineLoading ? (
            <div className="chats-list-loading">
              <Loader2 className="animate-spin" size={24} />
            </div>
          ) : !channelsTab.supported ? (
            <div className="chats-list-empty">
              <span>{t('chats.channels.notSupported')}</span>
            </div>
          ) : channelsTab.query.isLoading ? (
            <div className="chats-list-loading">
              <Loader2 className="animate-spin" size={24} />
            </div>
          ) : channelsTab.query.error && !channelsTab.query.data?.length ? (
            <div className="chats-list-empty">
              <AlertCircle size={24} className="text-warn" />
              <span>{t('chats.channels.notReady')}</span>
            </div>
          ) : (channelsTab.query.data?.length ?? 0) === 0 ? (
            <div className="chats-list-empty">
              <span>{t('chats.channels.empty')}</span>
            </div>
          ) : channelsTab.channels.length === 0 ? (
            // Subscribed, but the search matches none of them.
            <div className="chats-list-empty">
              <span>{t('chats.empty')}</span>
            </div>
          ) : (
            channelsTab.channels.map(ch => (
              <div
                key={ch.id}
                role="button"
                tabIndex={0}
                data-chat-id={ch.id}
                aria-current={channelsTab.activeChannelId === ch.id ? 'true' : undefined}
                className={`chat-item-card ${channelsTab.activeChannelId === ch.id ? 'active' : ''}`}
                onClick={() => channelsTab.onSelectChannel(ch)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    channelsTab.onSelectChannel(ch);
                  }
                }}
              >
                <div className="chat-avatar avatar-md">
                  <Megaphone size={22} strokeWidth={1.75} />
                </div>
                <div className="chat-item-info">
                  <div className="chat-item-top">
                    <span className="chat-item-name">{ch.name}</span>
                  </div>
                  {ch.subscriberCount != null && (
                    <div className="chat-item-bottom">
                      <span className="chat-item-snippet">
                        {t('chats.channels.subscribers', { count: ch.subscriberCount })}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Status list — per-contact status groups read from the 24h store. Not engine-gated:
          both engines now have status content. */}
      {activeTab === 'status' && (
        <div className="chats-list">
          {deniedPermissions.includes('status:read') ? (
            <div className="chats-list-empty">
              <span>{t('chats.status.readBlocked')}</span>
            </div>
          ) : statusTab.loading ? (
            <div className="chats-list-loading">
              <Loader2 className="animate-spin" size={24} />
            </div>
          ) : statusTab.error ? (
            <div className="chats-list-empty">
              <AlertCircle size={24} className="text-warn" />
              <span>{t('chats.status.loadError')}</span>
            </div>
          ) : statusTab.groups.length === 0 ? (
            <div className="chats-list-empty">
              {/* A search that matches none says nothing about the statuses there are. */}
              <span>{t(searchQuery ? 'chats.empty' : 'chats.status.empty')}</span>
            </div>
          ) : (
            statusTab.groups.map(group => (
              <div
                key={group.contact.id}
                role="button"
                tabIndex={0}
                data-chat-id={group.contact.id}
                aria-current={statusTab.activeContactId === group.contact.id ? 'true' : undefined}
                className={`chat-item-card ${statusTab.activeContactId === group.contact.id ? 'active' : ''}`}
                onClick={() => statusTab.onSelectContact(group.contact.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    statusTab.onSelectContact(group.contact.id);
                  }
                }}
              >
                <div className="chat-avatar avatar-md">
                  <CircleDashed size={22} strokeWidth={1.75} />
                </div>
                <div className="chat-item-info">
                  <div className="chat-item-top">
                    <span className="chat-item-name">
                      {group.contact.name ?? group.contact.pushName ?? group.contact.id}
                    </span>
                    <span className="chat-item-time">
                      {formatChatTime(Math.floor(new Date(group.latest).getTime() / 1000))}
                    </span>
                  </div>
                  <div className="chat-item-bottom">
                    <span className="chat-item-snippet">
                      {t('chats.status.itemCount', { count: group.items.length })}
                    </span>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </aside>
  );
}

export default ChatSidebar;
