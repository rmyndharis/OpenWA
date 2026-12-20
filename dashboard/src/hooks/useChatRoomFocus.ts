import { useState, useEffect, useCallback, useRef, useLayoutEffect } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { Chat, Channel, ContactStatusGroup } from '../services/api';
import type { ChatMessageView } from '../utils/chatMessages';
import { isComposingKey } from '../utils/composition';
import { pauseOtherMedia } from '../utils/mediaPlayback';

interface UseChatRoomFocusParams {
  selectedSessionId: string;
  activeChat: Chat | null;
  activeChatIdRef: RefObject<string | undefined>;
  activeChannel: Channel | null;
  activeStatusContactId: string | null;
  activeStatusGroup: ContactStatusGroup | null;
  showNewChat: boolean;
  roomSearchOpen: boolean;
  showContactInfo: boolean;
  setActiveChat: Dispatch<SetStateAction<Chat | null>>;
  setActiveChannel: Dispatch<SetStateAction<Channel | null>>;
  setActiveStatusContactId: Dispatch<SetStateAction<string | null>>;
  setRoomSearchOpen: Dispatch<SetStateAction<boolean>>;
  setContactInfoFor: Dispatch<SetStateAction<string>>;
  setShowNewChat: Dispatch<SetStateAction<boolean>>;
  setReplyingTo: Dispatch<SetStateAction<ChatMessageView | null>>;
  revealChatRowRef?: RefObject<((chatId: string) => boolean) | null>;
}

export function useChatRoomFocus({
  selectedSessionId,
  activeChat,
  activeChatIdRef,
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
  setReplyingTo,
  revealChatRowRef,
}: UseChatRoomFocusParams) {
  const chatPageRef = useRef<HTMLDivElement>(null);
  const contactToggleRef = useRef<HTMLButtonElement | null>(null);

  // Closing the panel unmounts its close button, so focus goes back to the button that toggles it.
  const closeContactInfo = useCallback(() => {
    setContactInfoFor('');
    // The in-chat search takes the header's place, toggle included: its field is then the room's nearest control.
    (contactToggleRef.current ?? chatPageRef.current?.querySelector<HTMLElement>('.room-search-fields input'))?.focus();
  }, [setContactInfoFor]);
  // Stop previous media when playing any audio or video in the chats page.
  useEffect(() => {
    const handlePlayCapture = (e: Event) => {
      if (e.target instanceof HTMLMediaElement) {
        pauseOtherMedia(e.target);
      }
    };
    document.addEventListener('play', handlePlayCapture, true);
    return () => document.removeEventListener('play', handlePlayCapture, true);
  }, []);

  // A chat opened to write in it takes focus in its message field, so typing can start at once: a click on its row
  // with a mouse or a pen, or a pick in the New chat panel, which closes and would leave focus on the page. Bumped
  // when the chat is chosen, so that the focus is made once the room has rendered: a room opened from the placeholder
  // has no field until then. Never after a tap, where a focused field raises a phone's keyboard over the thread that
  // was just opened. A read-only key keeps its focus as well, its field being disabled. A reply started from a
  // message's menu is the same: the menu goes with the pointer, and the focus its button held with it.
  const [composerFocusSeq, setComposerFocusSeq] = useState(0);
  // How the page was last pressed: the pointerdown's pointerType ('touch' for a tap), '' after a key.
  const pagePressRef = useRef('');
  useLayoutEffect(() => {
    if (composerFocusSeq === 0 || pagePressRef.current === 'touch') return;
    chatPageRef.current
      ?.querySelector<HTMLTextAreaElement>('.message-text-input:not(:disabled)')
      ?.focus({ preventScroll: true });
  }, [composerFocusSeq, chatPageRef]);

  const requestComposerFocus = useCallback(() => {
    setComposerFocusSeq(n => n + 1);
  }, []);

  // A key on a row keeps focus on it, and so does a click on the row of the chat already open, where nothing opens.
  const handleSelectChat = useCallback(
    (chat: Chat, byPointer?: boolean) => {
      if (byPointer && chat.id !== activeChatIdRef.current) setComposerFocusSeq(n => n + 1);
      setActiveChat(chat);
    },
    [activeChatIdRef, setActiveChat],
  );

  // The answer to a message is typed next, so the field takes the focus when the reply starts, again if that message is
  // already the one being answered.
  const startReply = useCallback(
    (message: ChatMessageView) => {
      setReplyingTo(message);
      setComposerFocusSeq(n => n + 1);
    },
    [setReplyingTo],
  );

  // Return focus to the originating sidebar row or New chat button when a room or panel closes.
  const previousViewRef = useRef<{ id: string | null; newChat: boolean; sessionId: string } | null>(null);
  const viewId = activeChat?.id ?? activeChannel?.id ?? activeStatusGroup?.contact.id ?? null;
  useLayoutEffect(() => {
    const previous = previousViewRef.current;
    previousViewRef.current = { id: viewId, newChat: showNewChat, sessionId: selectedSessionId };
    if (!previous || previous.sessionId !== selectedSessionId || showNewChat) return;
    const closed = previous.newChat ? previous.id === viewId : previous.id !== null && viewId === null;
    if (!closed) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const sidebar = chatPageRef.current?.querySelector('.chats-sidebar');
    const target = previous.newChat
      ? sidebar?.querySelector<HTMLElement>('[data-new-chat]')
      : Array.from(sidebar?.querySelectorAll<HTMLElement>('[data-chat-id]') ?? []).find(
          row => row.dataset.chatId === previous.id,
        );
    if (!target) {
      if (!previous.newChat && previous.id !== null && revealChatRowRef?.current?.(previous.id)) {
        return;
      }
      sidebar?.querySelector<HTMLInputElement>('.chat-search-input input')?.focus({ preventScroll: true });
      return;
    }
    const list = target.closest('.chats-list');
    const rowRect = target.getBoundingClientRect();
    const listRect = list?.getBoundingClientRect();
    const visible = !listRect || (rowRect.top >= listRect.top && rowRect.bottom <= listRect.bottom);
    // Focusing a row that is off screen scrolls it to the middle of the list, so align it to the nearest edge first.
    if (!visible) target.scrollIntoView({ block: 'nearest' });
    target.focus({ preventScroll: visible });
  }, [viewId, showNewChat, selectedSessionId, chatPageRef, revealChatRowRef]);

  // Escape closes the open view and returns to the list. Anything that owns the key already keeps
  // it: a modal (Modal renders role="dialog" only while open) is skipped here, and so is the media
  // viewer, whose library renders its own role="dialog" portal and closes itself on Escape. A
  // handler that called preventDefault (the sidebar language list does), or a composition still
  // being committed by an IME, is left alone for the same reason.
  useEffect(() => {
    const closeOpenViewOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event)) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      if (activeStatusContactId !== null) setActiveStatusContactId(null);
      else if (activeChannel) setActiveChannel(null);
      // The in-chat search is the last thing opened in the room, so it goes first. Its own handler takes the key
      // only while focus is inside the bar.
      else if (activeChat && roomSearchOpen) setRoomSearchOpen(false);
      else if (activeChat && showContactInfo) {
        setContactInfoFor('');
        contactToggleRef.current?.focus();
      } else if (activeChat) setActiveChat(null);
      else if (showNewChat) setShowNewChat(false);
      else return;
      event.preventDefault();
    };
    document.addEventListener('keydown', closeOpenViewOnEscape);
    return () => document.removeEventListener('keydown', closeOpenViewOnEscape);
  }, [
    activeStatusContactId,
    activeChannel,
    activeChat,
    roomSearchOpen,
    showContactInfo,
    showNewChat,
    contactToggleRef,
    setActiveStatusContactId,
    setActiveChannel,
    setRoomSearchOpen,
    setContactInfoFor,
    setActiveChat,
    setShowNewChat,
  ]);

  return {
    chatPageRef,
    contactToggleRef,
    closeContactInfo,
    pagePressRef,
    requestComposerFocus,
    handleSelectChat,
    startReply,
  };
}
