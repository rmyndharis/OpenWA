import { useState, useEffect, useRef, useLayoutEffect, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, CircleEllipsis, Copy, PanelRight, Search, X } from 'lucide-react';
import type { Chat } from '../../services/api';
import { isComposingKey } from '../../utils/composition';
import { RoomSearch, type DayJump } from './RoomSearch';
import ChatAvatar from './ChatAvatar';
import { ChatActions } from './ChatRowMenu';
import type { ChatRowActions } from './chatActionItems';

interface ChatRoomHeaderProps {
  sessionId: string;
  activeChat: Chat;
  currentChat: Chat;
  title: ReactNode;
  phoneSubtitle: ReactNode;
  pictureUrl: string | null | undefined;
  onAvatarError: () => void;
  contactInfoLabel: string;
  showContactInfo: boolean;
  onToggleContactInfo: () => void;
  contactToggleRef: RefObject<HTMLButtonElement | null>;
  canSearch: boolean;
  roomSearchOpen: boolean;
  onRoomSearchOpenChange: (open: boolean) => void;
  onSearchHit: (hit: { waMessageId: string }) => boolean;
  onJumpToDate: (bounds: { dateFrom: number; dateTo: number }) => DayJump;
  rowActions: ChatRowActions;
  onCopyChatId: () => void;
  onCloseChat: () => void;
}

export function ChatRoomHeader({
  sessionId,
  activeChat,
  currentChat,
  title,
  phoneSubtitle,
  pictureUrl,
  onAvatarError,
  contactInfoLabel,
  showContactInfo,
  onToggleContactInfo,
  contactToggleRef,
  canSearch,
  roomSearchOpen,
  onRoomSearchOpenChange,
  onSearchHit,
  onJumpToDate,
  rowActions,
  onCopyChatId,
  onCloseChat,
}: ChatRoomHeaderProps) {
  const { t } = useTranslation();
  const [roomMenuOpen, setRoomMenuOpen] = useState<boolean>(false);
  const roomSearchButtonRef = useRef<HTMLButtonElement | null>(null);
  const roomMenuRef = useRef<HTMLDivElement | null>(null);
  const roomMenuTriggerRef = useRef<HTMLButtonElement | null>(null);

  const showingRoomSearch = canSearch && roomSearchOpen;
  // Closing the search unmounts the field that held focus, and the button that opened it is drawn again only then.
  // Focus goes back to that button once it is there, unless something else on the page holds it: the composer the
  // key was pressed in, the row of the chat opened instead, a dialog.
  const roomSearchWasOpen = useRef(false);
  useLayoutEffect(() => {
    const closed = roomSearchWasOpen.current && !showingRoomSearch;
    roomSearchWasOpen.current = showingRoomSearch;
    if (!closed) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    roomSearchButtonRef.current?.focus();
  }, [showingRoomSearch]);

  // Closes the room menu from inside it, leaving focus on its button instead of the entry that unmounts.
  const closeRoomMenu = () => {
    setRoomMenuOpen(false);
    roomMenuTriggerRef.current?.focus();
  };

  // The overflow menu closes on a press outside it, on Escape, and with the chat it belongs to. Escape
  // is taken in the capture phase and marked handled, like the emoji picker's, so the page's own
  // handler leaves the room open.
  useEffect(() => {
    setRoomMenuOpen(false);
  }, [activeChat.id]);

  useEffect(() => {
    if (!roomMenuOpen) return;
    const closeOnOutsidePress = (event: MouseEvent) => {
      if (!roomMenuRef.current?.contains(event.target as Node)) setRoomMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isComposingKey(event) || event.defaultPrevented) return;
      event.preventDefault();
      closeRoomMenu();
    };
    document.addEventListener('mousedown', closeOnOutsidePress);
    document.addEventListener('keydown', closeOnEscape, true);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsidePress);
      document.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [roomMenuOpen]);

  return (
    <header className={`room-header${showingRoomSearch ? ' room-header-searching' : ''}`}>
      {showingRoomSearch ? (
        <RoomSearch
          sessionId={sessionId}
          chatId={activeChat.id}
          onClose={() => onRoomSearchOpenChange(false)}
          onHit={onSearchHit}
          onJumpToDate={onJumpToDate}
        />
      ) : (
        <>
          <button className="room-back" onClick={onCloseChat} aria-label={t('common.back')}>
            <ArrowLeft size={20} />
          </button>
          {/* The contact itself opens the info panel, as in WhatsApp. */}
          <button
            type="button"
            className="room-contact"
            onClick={onToggleContactInfo}
            title={contactInfoLabel}
            aria-expanded={showContactInfo}
          >
            <ChatAvatar
              chatId={activeChat.id}
              pictureUrl={pictureUrl}
              kind={activeChat.kind}
              size="sm"
              // Signed CDN URLs rotate every few hours; refetch the slice on a stale load.
              onImageError={onAvatarError}
            />
            <span className="room-contact-info">
              <span className="room-contact-name">{title}</span>
              {phoneSubtitle}
            </span>
          </button>

          <div className="room-header-actions">
            {/* GET /search needs the operator role and search:read, so a key without them is not
                offered it, as with the sidebar's message search. */}
            {canSearch && (
              <button
                ref={roomSearchButtonRef}
                type="button"
                className="icon-btn"
                onClick={() => {
                  setRoomMenuOpen(false);
                  onRoomSearchOpenChange(true);
                }}
                title={t('chats.roomSearch.open')}
                aria-label={t('chats.roomSearch.open')}
              >
                <Search size={22} />
              </button>
            )}
            <div className="room-menu" ref={roomMenuRef}>
              <button
                ref={roomMenuTriggerRef}
                type="button"
                className={`icon-btn room-menu-trigger ${roomMenuOpen ? 'active' : ''}`}
                onClick={() => {
                  if (activeChat.kind === 'individual') rowActions.onMenuOpen?.();
                  setRoomMenuOpen(open => !open);
                }}
                title={t('chats.moreActions')}
                aria-label={t('chats.moreActions')}
                aria-expanded={roomMenuOpen}
              >
                <CircleEllipsis size={22} />
              </button>
              {/* A disclosure of plain buttons, not role="menu": it keeps no roving focus or arrow
                  keys, and the role would promise them. */}
              {roomMenuOpen && (
                <div className="room-menu-popover">
                  {/* The row's actions, then what only an open room needs. The chat comes from the list,
                      which opening it, a reload and the page's own actions keep current, not from the
                      snapshot taken when its row was clicked. */}
                  <ChatActions chat={currentChat} actions={rowActions} onPicked={closeRoomMenu} />
                  <hr />
                  <button
                    type="button"
                    onClick={() => {
                      closeRoomMenu();
                      onCopyChatId();
                    }}
                  >
                    <Copy size={16} />
                    {t('chats.copyChatId')}
                  </button>
                  <button type="button" onClick={onCloseChat}>
                    <X size={16} />
                    {t('chats.closeChat')}
                  </button>
                </div>
              )}
            </div>
            <button
              ref={contactToggleRef}
              type="button"
              className={`icon-btn ${showContactInfo ? 'active' : ''}`}
              onClick={onToggleContactInfo}
              title={contactInfoLabel}
              aria-label={contactInfoLabel}
              aria-pressed={showContactInfo}
            >
              <PanelRight size={22} />
            </button>
          </div>
        </>
      )}
    </header>
  );
}
