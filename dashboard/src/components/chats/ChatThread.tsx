import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactElement,
  type SyntheticEvent,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  Check,
  CheckCheck,
  ChevronDown,
  Clock,
  CornerUpLeft,
  Download,
  FileText,
  Loader2,
  MessageSquare,
  Smile,
  Trash2,
  User,
} from 'lucide-react';
import { useRole } from '../../hooks/useRole';
import type { ButtonPromptState, MediaFetchState, MediaRefusal } from '../../hooks/useChatMessageActions';
import { sessionApi, type Chat, type StoreMessageMediaResponse } from '../../services/api';
import {
  buildMentionNameMap,
  getMediaSrc,
  inlineMediaToBlob,
  isIdOf,
  isPictureBody,
  isRenderableMessage,
  resolveMentions,
  senderKey,
  timestampOf,
  type ChatMessageView,
  type MessageMedia,
} from '../../utils/chatMessages';
import { contactCards, contactSnippet, isVCardBody } from '../../utils/vcard';
import { formatFileSize } from '../../utils/bulkMedia';
import { shouldFetchOlderMessages } from '../../utils/scrollDecision';
import { keepsSameKey } from '../../utils/authLifecycle';
import { retryThrottled } from '../../utils/fetchAllPages';
import { scheduleObjectUrlRevoke } from '../../utils/objectUrl';
import ArchivedMediaPreview, { type ArchivedMediaKind } from './ArchivedMediaPreview';
import MediaSaveLink from './MediaSaveLink';
import MessageBody from './MessageBody';

// Stable per-sender colour for group message labels, like WhatsApp gives each participant a colour.
// Hashed from the sender's name so the same person keeps the same colour across a session. The colours
// are the chat palette's --chat-sender-1 to -8 (Chats.css), which each theme sets to clear 4.5:1 on its
// incoming bubble: no one hex does that on both the light and the dark bubble.
const SENDER_COLORS = 8;
const senderColor = (name: string): string => {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
  return `var(--chat-sender-${(Math.abs(hash) % SENDER_COLORS) + 1})`;
};

const sameDay = (a: number, b: number): boolean =>
  new Date(a * 1000).toDateString() === new Date(b * 1000).toDateString();

// Delivered and read share a glyph and differ in colour only; the span around it spells the status out.
const STATUS_ICONS: Record<NonNullable<ChatMessageView['status']>, ReactElement> = {
  pending: <Clock size={14} />,
  sent: <Check size={16} />,
  delivered: <CheckCheck size={16} />,
  read: <CheckCheck size={16} />,
  failed: <AlertCircle size={14} />,
};

function mediaRefusalOf(error: unknown): MediaRefusal {
  const { status, code, setting, message } = error as {
    status?: number;
    code?: string;
    setting?: string;
    message?: string;
  };
  // The key may not have the file, the message has none, or the gateway is older than the route that fetches it.
  if (status === 403 || code === 'NO_MEDIA' || message?.startsWith('Cannot POST ')) return { reason: 'unavailable' };
  if (status === 404) return { reason: code === 'MEDIA_GONE' ? 'gone' : 'unknown' };
  if (status === 413) return { reason: 'tooLarge' };
  if (status === 422) return { reason: 'setting', setting };
  return { reason: 'later' };
}

interface ChatThreadProps {
  /** Needed to fetch a message's media on demand; null before a session is chosen. */
  sessionId: string | null;
  activeChat: Chat;
  messages: ChatMessageView[];
  loadingMessages: boolean;
  messagesError: boolean;
  messagesContainerRef: RefObject<HTMLDivElement | null>;
  /** Whether an older page of this chat's history exists. */
  hasMoreMessages: boolean;
  loadingOlderMessages: boolean;
  /** Whether the failure shown is that of a refresh of a thread that has pages: the strip retries it when pressed. */
  refreshFailed?: boolean;
  /** Whether a request for the thread is running, which a pressed retry of a refresh is. */
  refreshing?: boolean;
  onLoadOlderMessages: () => void;
  onMediaLoad: (event?: { currentTarget: Element | null }) => void;
  /** Seeds each media element's pre-decode height; see useChatScrollPosition.measureMedia. */
  measureMedia: (el: Element | null) => void;
  onOpenImage: (messageId: string) => void;
  onReply: (message: ChatMessageView) => void;
  onReact: (message: ChatMessageView, emoji: string) => void;
  onDelete: (message: ChatMessageView) => void;
  /** Tap a choice on an inbound business button/list prompt (Baileys click-button). */
  onClickButton: (message: ChatMessageView, button: { id: string; text: string }) => Promise<void>;
  /** Has the gateway fetch a file it does not hold from WhatsApp. Rejects with the gateway's refusal. */
  onStoreMedia?: (messageId: string) => Promise<StoreMessageMediaResponse>;
  /** What the presses on a message's left out file came to, owned by useChatMessageActions as the prompt states are. */
  mediaFetchOf?: (messageId: string) => MediaFetchState | undefined;
  onMediaFetch?: (messageId: string, status?: MediaFetchState['status'], found?: boolean) => void;
  /** Lifted per-message prompt states for the active (sessionId, activeChat.id), owned by useChatMessageActions. */
  buttonPromptState?: Record<string, ButtonPromptState>;
}

/**
 * How long after the pointer last went down or came up a focus that is not :focus-visible, or a click, still counts as
 * the pointer's. A click focuses its target in the same task as its pointerdown, and the lightbox's close button
 * gives focus back to the bubble that opened it as it goes away, on the release of the press however long it
 * was held; one long after the pointer's last event is a script's or an assistive technology's.
 */
const POINTER_FOCUS_WINDOW_MS = 1000;
const MAX_TRACKED_BUTTON_PROMPTS = 500;

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

// The messages area of the active chat room: the bubble list (media, quotes, reactions, hover
// actions) plus the floating scroll-to-bottom button. The page owns the message query and the
// scroll-position hook (its containerRef is handed down); reply/react/delete/lightbox intents go
// back up as callbacks.
/** The WhatsApp id of the message a bubble belongs to, which outlives the key React gives its element. */
const waIdOf = (element: HTMLElement): string | null =>
  element.closest('[data-wa-message-id]')?.getAttribute('data-wa-message-id') ?? null;

function ChatThread({
  sessionId,
  activeChat,
  messages,
  loadingMessages,
  messagesError,
  messagesContainerRef,
  hasMoreMessages,
  loadingOlderMessages,
  refreshFailed = false,
  refreshing = false,
  onLoadOlderMessages,
  onMediaLoad,
  measureMedia,
  onOpenImage,
  onReply,
  onReact,
  onDelete,
  onClickButton,
  onStoreMedia,
  mediaFetchOf,
  onMediaFetch,
  buttonPromptState,
}: ChatThreadProps) {
  const { t } = useTranslation();
  // Reply, react, delete and prompt taps all need an operator key, like the composer; a viewer
  // would only reach a 403.
  const { canWrite } = useRole();
  const visibleMessages = useMemo(() => messages.filter(isRenderableMessage), [messages]);

  // The message actions sit behind hover, so a keyboard user reaches them through the bubble that carries
  // them: the bubbles are one tab stop (the focused message, else the newest), the arrow keys move between
  // them, and the actions show while focus is inside a bubble, unless a pointer brought it (Chats.css).
  // Links, previews and buttons inside a message stay stops of their own.
  const hasActions = useCallback(
    (message: ChatMessageView) => canWrite && message.type !== 'revoked' && Boolean(message.waMessageId),
    [canWrite],
  );
  const [focusedMessageId, setFocusedMessageId] = useState<string | null>(null);
  const tabStopId = useMemo(() => {
    if (focusedMessageId && visibleMessages.some(m => m.id === focusedMessageId && hasActions(m))) {
      return focusedMessageId;
    }
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      if (hasActions(visibleMessages[i])) return visibleMessages[i].id;
    }
    return null;
  }, [visibleMessages, focusedMessageId, hasActions]);
  const onBubbleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Only the bubble itself: a key pressed on an action button, the reaction popover or a link keeps
    // its own meaning.
    if (event.target !== event.currentTarget) return;
    const stops = Array.from(
      messagesContainerRef.current?.querySelectorAll<HTMLElement>('[data-roving-message]') ?? [],
    );
    const at = stops.indexOf(event.currentTarget);
    const target =
      event.key === 'ArrowUp'
        ? stops[at - 1]
        : event.key === 'ArrowDown'
          ? stops[at + 1]
          : event.key === 'Home'
            ? stops[0]
            : event.key === 'End'
              ? stops[stops.length - 1]
              : undefined;
    // No stop to move to, or the bubble that already holds focus (Home on the first message, End on the last):
    // the key is the browser's, which scrolls the thread, as ArrowUp and ArrowDown past the ends do. Taking it
    // would leave a reader on the first message no way to ask for an older page with Home.
    if (!target || target === event.currentTarget) return;
    event.preventDefault();
    target.focus();
  };

  // The message control that holds keyboard focus, with its bubble and the stops on either side of it.
  // When that control is the one that goes away (a deleted message's actions unmount, or its bubble loses
  // its tab stop) focus falls to the page, and the next Tab would land in the composer: it moves to the stop
  // that took the place of the bubble instead. React delivers no blur for an element it removes, so the
  // element is checked after the commit, and only once: a later change of the list never moves focus, and
  // the position of a reader who scrolled away is never touched (preventScroll). Focus a pointer brought
  // in is not recorded, so a mouse click on Delete moves nothing. The place is found from the bubble in the
  // document, not from an index taken at focus time, which an older page landing since would have moved. The
  // page itself losing focus (the delete confirmation, another window) ends nothing: see deactivatedRef.
  const keyboardFocusRef = useRef<{
    element: HTMLElement;
    bubble: HTMLElement;
    wa: string | null;
    neighbors: Array<{ element: HTMLElement; wa: string | null }>;
  } | null>(null);
  // The element that lost focus because the page did: another window took over, or a native dialog (the
  // delete confirmation) opened. It stays the active element and is given focus back with the page, with no
  // relatedTarget, and with :focus-visible only if the focus was a key's: a click's is not, however long the
  // dialog stayed open. So the round trip neither drops what is held above nor re-classifies the focus that
  // comes back. The blur arrives after confirm() has returned, so the handler that opened the dialog cannot put
  // the place back itself.
  const deactivatedRef = useRef<EventTarget | null>(null);
  // When the pointer last went down or came up anywhere in the page (performance.now()); see
  // POINTER_FOCUS_WINDOW_MS. Not only in the thread: the press that closes the lightbox is outside it, and the
  // focus it gives back is one. The release counts as well as the press: a click acts on release, so a press
  // that was held for longer than the window would otherwise be over before its own focus arrived.
  const pointerAtRef = useRef<number>(Number.NEGATIVE_INFINITY);
  // What the pointer last went down on, for the actions menu.
  const pressedRef = useRef<EventTarget | null>(null);
  useEffect(() => {
    const notePointer = (event: PointerEvent) => {
      pointerAtRef.current = performance.now();
      if (event.type === 'pointerdown') pressedRef.current = event.target;
    };
    const types = ['pointerdown', 'pointerup'] as const;
    for (const type of types) document.addEventListener(type, notePointer, true);
    return () => {
      for (const type of types) document.removeEventListener(type, notePointer, true);
    };
  }, []);
  useEffect(() => {
    const held = keyboardFocusRef.current;
    if (!held) return;
    const stopOf = (element: HTMLElement) => element.isConnected && element.closest('[data-roving-message]') !== null;
    const stillStop = stopOf(held.element);
    // Lost: focus fell to the page, or it still sits on an element that has just stopped being a stop,
    // which Firefox and WebKit only clear a frame later, in a focusout that would reset what is held here.
    const active = document.activeElement;
    if (active !== document.body && !(active === held.element && !stillStop)) return;
    keyboardFocusRef.current = null;
    if (stillStop) return;
    const { bubble } = held;
    const stops = Array.from(
      messagesContainerRef.current?.querySelectorAll<HTMLElement>('[data-roving-message]') ?? [],
    );
    // A bubble that left the document may be the same message under a new key (a refetch replaces the
    // live copy of a message with its stored row): the WhatsApp id on its wrapper says so. A row stored before
    // WhatsApp moved the chat has the other form of that id.
    const byWa = (wa: string | null) => (wa ? stops.find(stop => isIdOf(wa)(waIdOf(stop) ?? '')) : undefined);
    // The control alone may have gone (a link an edit removed, a media control swapped for its marker): the
    // message it belonged to is still a stop, and keeps the focus.
    const target =
      bubble.isConnected && bubble.hasAttribute('data-roving-message')
        ? bubble
        : bubble.isConnected
          ? (stops.find(stop => bubble.compareDocumentPosition(stop) & bubble.DOCUMENT_POSITION_FOLLOWING) ??
            [...stops]
              .reverse()
              .find(stop => bubble.compareDocumentPosition(stop) & bubble.DOCUMENT_POSITION_PRECEDING))
          : (byWa(held.wa) ??
            held.neighbors
              .map(near =>
                near.element.isConnected && near.element.hasAttribute('data-roving-message')
                  ? near.element
                  : byWa(near.wa),
              )
              .find(Boolean));
    target?.focus({ preventScroll: true });
    // mediaFetchOf: a picture that a press found takes the place of its button, and no message changes with it.
  }, [visibleMessages, hasActions, messagesContainerRef, mediaFetchOf]);

  // "@<digits>" in a message body only ever means something once resolved against a participant
  // this thread has already seen post (see buildMentionNameMap) — recomputed only when the message
  // list itself changes, not per-render.
  const mentionNames = useMemo(() => buildMentionNameMap(messages), [messages]);

  // Media the message list did not inline. The route serves the bytes as an attachment
  // (Content-Disposition), and the list only carries payloads up to
  // MESSAGE_LIST_INLINE_MEDIA_BUDGET_BYTES — past that a row arrives as `{ omitted: true }`. Without
  // this fetch the placeholder is terminal: this thread requests the largest page size and caches it
  // with staleTime Infinity, so an older attachment in a media-heavy chat has no other route to it.
  // Keyed by message id, not one shared slot: a viewer can click a second placeholder before the
  // first resolves, and each download owns its own lifecycle. Sharing one slot let the second click
  // overwrite the first, after which whichever settled first cleared the other's state — re-enabling
  // a button whose fetch was still open, and landing a failure marker on the wrong bubble.
  // The page keeps the state (mediaFetchOf), so it outlives the thread when the chat is closed.
  // In-flight / completed taps on inbound prompt buttons. Keyed by waMessageId so a second click on
  // another choice of the same prompt is blocked while one request is open, and after success the
  // row reads as answered (WhatsApp treats a prompt as single-choice once answered).
  //
  // Client-side and per-visit only: this is reset when the active chat changes, and a reload starts
  // it empty, so an answered prompt becomes clickable again. Nothing below this component refuses a
  // second answer, and WhatsApp accepts it as another reply to the same prompt, so the flag is a
  // courtesy against a double click rather than a guarantee; making it durable means persisting the
  // answered state with the message, not widening this state.
  const [buttonClick, setButtonClick] = useState<Record<string, ButtonPromptState>>({});
  const inFlightButtonPromptsRef = useRef<Map<string, { token: symbol; buttonId: string }>>(new Map());
  const settledButtonPromptsRef = useRef<Map<string, string>>(new Map());
  const buttonScopeRef = useRef(`${sessionId}\u0000${activeChat?.id ?? ''}`);
  const activeButtonClick = buttonPromptState ?? buttonClick;

  const storeMedia = canWrite ? onStoreMedia : undefined;
  // What the last press read, for the preview that takes the button's place: it is read once, not twice.
  const [lastRead, setLastRead] = useState<{ chatId: string; messageId: string; blob: Blob } | null>(null);
  const downloadMedia = useCallback(
    async (message: ChatMessageView, previews: boolean) => {
      const messageId = message.waMessageId;
      if (!sessionId || !messageId) return;
      onMediaFetch?.(messageId, 'loading');
      let objectUrl: string | null = null;
      let handedOff = false;
      let stored = false;
      const sameKey = keepsSameKey();
      // A 429 and the 503 of a full S3 download pool are refusals to try again, as the archived previews do.
      const readFile = () =>
        retryThrottled(
          () => {
            if (!sameKey()) throw new DOMException('Aborted', 'AbortError');
            return sessionApi.getMessageMediaBlob(sessionId, activeChat.id, messageId);
          },
          1000,
          [429, 503],
        );
      try {
        let filename = message.metadata?.media?.filename;
        const blob = await readFile().catch(async (error: { status?: number }) => {
          // Only a 404 says that the gateway has no file.
          if (error.status !== 404 || !storeMedia || !sameKey()) throw error;
          filename = (await storeMedia(messageId)).filename || filename;
          stored = true;
          // The preview that takes the place of the button reads the file itself.
          return previews ? null : readFile();
        });
        if (!sameKey()) return;
        if (previews) {
          setLastRead(blob && { chatId: activeChat.id, messageId, blob });
        } else if (blob) {
          objectUrl = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = objectUrl;
          // The stored filename when there is one; the message id is a unique fallback that keeps two
          // downloads from the same thread apart. A dot in it would pass for a file ending (see MediaSaveLink).
          link.download = filename || messageId.replaceAll('.', '_');
          link.click();
          handedOff = true;
          scheduleObjectUrlRevoke(objectUrl);
        }
        onMediaFetch?.(messageId, undefined, previews);
      } catch (error) {
        if (!sameKey()) return;
        // Say so on the bubble rather than failing mutely. A stored file that could not be read is no refusal.
        const refusal: MediaRefusal = stored ? { reason: 'later' } : mediaRefusalOf(error);
        onMediaFetch?.(messageId, storeMedia ? refusal : 'unavailable');
      } finally {
        if (objectUrl && !handedOff) URL.revokeObjectURL(objectUrl);
      }
    },
    [sessionId, activeChat.id, storeMedia, onMediaFetch],
  );

  const downloadInlineDocument = useCallback((media: MessageMedia, fallbackName: string) => {
    const blob = inlineMediaToBlob(media);
    if (!blob) return;
    let objectUrl: string | null = null;
    let handedOff = false;
    try {
      objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = media.filename || fallbackName;
      link.click();
      handedOff = true;
      scheduleObjectUrlRevoke(objectUrl);
    } finally {
      if (objectUrl && !handedOff) URL.revokeObjectURL(objectUrl);
    }
  }, []);

  const hasLiftedButtonState = buttonPromptState !== undefined;
  const handleClickButton = useCallback(
    async (message: ChatMessageView, button: { id: string; text: string }) => {
      if (hasLiftedButtonState) {
        try {
          await onClickButton(message, button);
        } catch {
          // Parent already toasts; in-flight lock is cleared by useChatMessageActions.
        }
        return;
      }
      const key = message.waMessageId || message.id;
      if (!key) return;
      const scope = `${sessionId}\u0000${activeChat.id}`;
      const scopedKey = `${scope}\u0000${key}`;
      if (inFlightButtonPromptsRef.current.has(scopedKey) || settledButtonPromptsRef.current.has(scopedKey)) {
        return;
      }
      const token = Symbol('button-click');
      setBoundedEntry(
        inFlightButtonPromptsRef.current,
        scopedKey,
        { token, buttonId: button.id },
        MAX_TRACKED_BUTTON_PROMPTS,
      );
      setButtonClick(prev => ({ ...prev, [key]: { loadingId: button.id } }));
      try {
        await onClickButton(message, button);
        if (inFlightButtonPromptsRef.current.get(scopedKey)?.token === token) {
          setBoundedEntry(settledButtonPromptsRef.current, scopedKey, button.id, MAX_TRACKED_BUTTON_PROMPTS);
          if (buttonScopeRef.current === scope) {
            setButtonClick(prev => ({ ...prev, [key]: { done: true, selectedId: button.id } }));
          }
        }
      } catch {
        // Parent already toasts; clear the in-flight state so the user can retry.
        if (inFlightButtonPromptsRef.current.get(scopedKey)?.token === token && buttonScopeRef.current === scope) {
          setButtonClick(prev => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }
      } finally {
        if (inFlightButtonPromptsRef.current.get(scopedKey)?.token === token) {
          inFlightButtonPromptsRef.current.delete(scopedKey);
        }
      }
    },
    [sessionId, activeChat.id, onClickButton, hasLiftedButtonState],
  );

  // Scroll-to-bottom button visibility. The main scroll-position memory is owned by
  // useChatScrollPosition, which doesn't expose its pin state (intentionally — that would re-render
  // the whole room on every scroll). This small listener tracks only the boolean "user is far from
  // the bottom" so we can float the jump button.
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  // The failed older page is retried by scrolling up, which a reader at scrollTop 0 cannot do: a wheel turn,
  // PageUp or Home there moves nothing and raises no scroll event. When the failure appears with the reader
  // at 0 the thread is moved down by one pixel, so the next move up is a scroll. The write raises a scroll
  // event of its own, which is not the reader asking again: its position is kept here for the listener below
  // to skip. Once per failure, and never when the reader is anywhere else.
  const olderFailed = !loadingMessages && !loadingOlderMessages && messagesError && visibleMessages.length > 0;
  const nudgedTopRef = useRef<number | null>(null);
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!olderFailed || !hasMoreMessages || !el || el.scrollTop > 0) return;
    el.scrollTop = 1;
    nudgedTopRef.current = el.scrollTop > 0 ? el.scrollTop : null;
  }, [olderFailed, hasMoreMessages, messagesContainerRef]);
  const olderScrollRef = useRef({ hasMoreMessages, loadingOlderMessages, onLoadOlderMessages });
  useEffect(() => {
    olderScrollRef.current = { hasMoreMessages, loadingOlderMessages, onLoadOlderMessages };
  });
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el) return undefined;
    const onScroll = () => {
      // 120px gap = a couple of message bubbles before counting as "scrolled up".
      setShowJumpToBottom(el.scrollHeight - el.scrollTop - el.clientHeight > 120);
      const nudged = nudgedTopRef.current;
      if (nudged !== null) {
        nudgedTopRef.current = null;
        if (el.scrollTop === nudged) return;
      }
      const {
        hasMoreMessages: hasMore,
        loadingOlderMessages: isFetching,
        onLoadOlderMessages: loadOlder,
      } = olderScrollRef.current;
      const geometry = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
      if (
        shouldFetchOlderMessages({
          isUserScroll: true,
          geometry,
          hasMore,
          isFetching,
        })
      ) {
        loadOlder();
      }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [messagesContainerRef]);

  // Sync the jump button when the active chat changes, finishes loading, or changes length
  // (e.g. saved scroll restore landed above the bottom without firing a user scroll event).
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el || loadingMessages) {
      setShowJumpToBottom(false);
      return;
    }
    setShowJumpToBottom(el.scrollHeight - el.scrollTop - el.clientHeight > 120);
  }, [activeChat?.id, loadingMessages, visibleMessages.length, messagesContainerRef]);

  // The reaction popover is centred on its icon and opens above it. The icon of a short bubble is a few pixels
  // from the pane's side edge, and a message at the top of the pane has no room above it, so the emoji
  // nearest an edge would be clipped and out of the pointer's reach. When it opens it is measured against
  // the pane: shifted back inside by the amount it runs over sideways, and opened below the icon when it
  // would lie above the pane (see Chats.css).
  const fitReactionPopover = useCallback(
    (event: SyntheticEvent<HTMLDivElement>) => {
      const popover = event.currentTarget.querySelector<HTMLElement>('.reaction-quick-popover');
      const pane = messagesContainerRef.current;
      if (!popover || !pane) return;
      popover.style.removeProperty('--popover-shift');
      popover.removeAttribute('data-below');
      const at = popover.getBoundingClientRect();
      const edge = pane.getBoundingClientRect();
      const shift = at.left < edge.left ? edge.left - at.left : at.right > edge.right ? edge.right - at.right : 0;
      if (shift !== 0) popover.style.setProperty('--popover-shift', `${Math.round(shift)}px`);
      if (at.top < edge.top) popover.setAttribute('data-below', '');
    },
    [messagesContainerRef],
  );

  const handleJumpToBottom = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    // Instant, not smooth: an older page that lands during the animation writes the scroll position and
    // cancels it, which left the reader thousands of pixels above the bottom. The landing keeps an instant
    // jump in place (useChatScrollPosition).
    el.scrollTo({ top: el.scrollHeight });
  }, [messagesContainerRef]);

  // Hydrate the local fallback prompt-answer map whenever the active chat or session changes
  // (used only when ChatThread is rendered standalone without lifted buttonPromptState).
  useLayoutEffect(() => {
    if (hasLiftedButtonState) return;
    const scope = `${sessionId}\u0000${activeChat?.id ?? ''}`;
    buttonScopeRef.current = scope;
    const prefix = `${scope}\u0000`;
    const next: Record<string, ButtonPromptState> = {};
    for (const [scopedKey, selectedId] of settledButtonPromptsRef.current) {
      if (scopedKey.startsWith(prefix)) {
        next[scopedKey.slice(prefix.length)] = { done: true, selectedId };
      }
    }
    for (const [scopedKey, entry] of inFlightButtonPromptsRef.current) {
      if (scopedKey.startsWith(prefix)) {
        next[scopedKey.slice(prefix.length)] = { loadingId: entry.buttonId };
      }
    }
    setButtonClick(next);
  }, [sessionId, activeChat?.id, hasLiftedButtonState]);

  useEffect(
    () => () => {
      buttonScopeRef.current = '';
    },
    [],
  );

  // Helper formats. Times and dates follow the browser's locale, as on the other pages.
  const formatTime = (timestamp?: number) => {
    if (!timestamp) return '';
    return new Date(timestamp * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  // The pill above the first message of each day: Today, Yesterday, else a short date (with the year
  // once it is not this year's).
  const formatDayLabel = (timestamp: number) => {
    const date = new Date(timestamp * 1000);
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    if (date.toDateString() === new Date().toDateString()) return t('chats.today');
    if (date.toDateString() === yesterday.toDateString()) return t('chats.yesterday');
    return date.toLocaleDateString([], {
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}),
    });
  };

  return (
    <div
      className="room-messages"
      ref={messagesContainerRef}
      // The actions show while focus is inside a bubble, but not for focus a pointer brought: a click also
      // focuses the bubble, and its menu would stay drawn over the message after the pointer left. The marker
      // is read by Chats.css. It follows the focus itself as well as the pointer and the keys: a key pressed
      // outside the thread is never seen here, and a click on a native audio or video control sends the
      // page no pointer event at all, though it focuses the element. A focus that is not :focus-visible
      // is the pointer's only when the pointer went down or came up just before it or the element is a media
      // control: one that a script or an assistive technology moves later is not, and its actions are shown.
      onPointerDown={event => event.currentTarget.setAttribute('data-pointer', '')}
      onKeyDown={event => event.currentTarget.removeAttribute('data-pointer')}
      onFocus={event => {
        const target = event.target;
        // The page gave focus back to the element it took it from: pointer mode and the held place stand as
        // they were left.
        const resumed = deactivatedRef.current === target;
        deactivatedRef.current = null;
        if (resumed) return;
        const bubble = target.closest<HTMLElement>('[data-roving-message]');
        const pointer =
          !target.matches(':focus-visible') &&
          (target.matches('audio, video') || performance.now() - pointerAtRef.current < POINTER_FOCUS_WINDOW_MS);
        if (pointer) event.currentTarget.setAttribute('data-pointer', '');
        else event.currentTarget.removeAttribute('data-pointer');
        if (pointer || !bubble) {
          keyboardFocusRef.current = null;
          return;
        }
        const stops = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-roving-message]'));
        const at = stops.indexOf(bubble);
        const neighbors = [stops[at + 1], stops[at - 1]]
          .filter((stop): stop is HTMLElement => Boolean(stop))
          .map(stop => ({ element: stop, wa: waIdOf(stop) }));
        keyboardFocusRef.current = { element: target, bubble, wa: waIdOf(bubble), neighbors };
      }}
      onBlur={event => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        // The page lost focus, not the element: it is still the document's active element, and what it held
        // is still true. A focus that went somewhere (a click on a blank area, Tab out of the thread, a script's
        // blur) has cleared the active element by the time the blur is delivered, in every engine. This does
        // not ask document.hasFocus(): Chrome delivers the blur of a confirm() after it returned with
        // hasFocus() false, Firefox with it true.
        const pageLostFocus = event.relatedTarget === null && document.activeElement === event.target;
        deactivatedRef.current = pageLostFocus ? event.target : null;
        if (!pageLostFocus) keyboardFocusRef.current = null;
      }}
    >
      {/* Older-page spinner, or the failure in its place. It takes no room in the thread (Chats.css):
          a row in flow would push the oldest bubble down when the page is requested and back up when it
          lands. Shown whenever there IS a thread to sit above, including a failed older-page fetch with
          messages already loaded, which must not fall through to the full-screen error below: that would
          replace the loaded thread with a placeholder, collapsing the scroll container so the failed
          page can never be retried by scrolling. */}
      {!loadingMessages &&
        (loadingOlderMessages || (messagesError && visibleMessages.length > 0)) &&
        // A refresh that failed is not retried by scrolling up (a thread with no older page has no such trigger, and
        // one too short to scroll cannot raise it), so its strip is the retry.
        (refreshFailed && !loadingOlderMessages ? (
          <button
            type="button"
            className="messages-loading-older failed retry"
            disabled={refreshing}
            aria-busy={refreshing}
            onClick={onLoadOlderMessages}
          >
            {refreshing ? <Loader2 className="animate-spin" size={18} /> : <AlertCircle size={18} />}
            <span className="older-failure-full">{t('chats.refreshMessagesError')}</span>
            <span className="older-failure-hint">{t('chats.refreshMessagesRetryHint')}</span>
          </button>
        ) : (
          <div className={loadingOlderMessages ? 'messages-loading-older' : 'messages-loading-older failed'}>
            {loadingOlderMessages ? (
              <>
                <Loader2 className="animate-spin" size={18} />
                <span>{t('chats.loadingOlderMessages')}</span>
              </>
            ) : (
              <>
                <AlertCircle size={18} />
                {/* The whole sentence, or only the retry instruction when the thread is too narrow to fit
                    the whole one in two lines: Chats.css shows one of them, and hides the other from
                    assistive technology as well. */}
                <span className="older-failure-full">{t('chats.loadOlderMessagesError')}</span>
                <span className="older-failure-hint">{t('chats.loadOlderMessagesRetryHint')}</span>
              </>
            )}
          </div>
        ))}
      {loadingMessages ? (
        <div className="messages-loading">
          <Loader2 className="animate-spin" size={32} />
          <span>{t('chats.loadingMessages')}</span>
        </div>
      ) : messagesError && visibleMessages.length === 0 ? (
        <div className="messages-empty">
          <MessageSquare size={32} />
          <span>{t('chats.loadMessagesError')}</span>
        </div>
      ) : visibleMessages.length === 0 ? (
        <div className="messages-empty">
          <MessageSquare size={32} />
          <span>{t('chats.noMessagesInChat')}</span>
        </div>
      ) : (
        visibleMessages.map((msg, index) => {
          const isMe = msg.direction === 'outgoing';
          const ts = timestampOf(msg);
          const formattedTime = formatTime(ts);

          // Label who posted, WhatsApp-style: only in groups, only on incoming messages,
          // and only on the first of a consecutive run from the same sender (so a burst
          // from one person isn't repeated on every bubble).
          const prev = visibleMessages[index - 1];
          // A day pill heads the first message of each day. The first bubble of a run from one side
          // carries the tail and the wider gap, like WhatsApp; a new day starts a new run.
          const startsNewDay = !prev || !sameDay(timestampOf(prev), ts);
          const startsRun = startsNewDay || prev.direction !== msg.direction;
          const showSender = Boolean(
            activeChat?.isGroup &&
            !isMe &&
            msg.chatName &&
            // Key the run on the stable sender id (participant JID), not the display
            // name — two participants who share a pushName must still start a new run.
            (!prev || prev.direction === 'outgoing' || senderKey(prev) !== senderKey(msg)),
          );

          const mediaInfo = msg.metadata?.media;
          const isMediaMessage = msg.type !== 'text' || Boolean(mediaInfo);
          // A picture is no text: a location's is its map, any other a preview an earlier version stored.
          const pictureBody = msg.type !== 'text' && isPictureBody(msg.body);
          const mapPicture = msg.type === 'location' && pictureBody;
          const text = pictureBody ? '' : msg.body || (msg.type === 'poll' && msg.metadata?.poll?.name);

          const renderMedia = () => {
            if (msg.type === 'revoked') return null;
            // location/call have no downloadable media payload — render them before the
            // mediaInfo gate. The raw body (a base64 thumbnail / empty token) is suppressed below.
            if (msg.type === 'location') {
              return (
                <div className="message-location">
                  {mapPicture && (
                    <img
                      ref={measureMedia}
                      src={`data:image/jpeg;base64,${msg.body}`}
                      alt=""
                      onLoad={onMediaLoad}
                      className="chat-location-media"
                    />
                  )}
                  <span className="message-media-omitted">📍 {t('chats.media.location')}</span>
                </div>
              );
            }
            if (msg.type === 'call') {
              const call = msg.metadata?.call;
              const callKey = call?.video
                ? call.missed
                  ? 'callVideoMissed'
                  : 'callVideo'
                : call?.missed
                  ? 'callMissed'
                  : 'call';
              return (
                <div className="message-media-omitted">
                  {`${call?.video ? '📹' : '📞'} ${t(`chats.media.${callKey}`)}`}
                </div>
              );
            }
            if (msg.type === 'contact') {
              // The body is the raw vCard, or `📇 <name>` for a contact the gateway sent; paint a card either way.
              const cards = contactCards(msg.body);
              const label = t('chats.media.contact');
              return (
                <div className="message-contact" role="group" aria-label={label}>
                  {(cards.length > 0 ? cards : [{ name: '', phone: '', waid: '' }]).map((card, index) => (
                    <div
                      key={`${card.waid || card.phone || card.name || 'contact'}:${index}`}
                      className="message-contact-card"
                    >
                      <span className="message-contact-avatar" aria-hidden="true">
                        <User size={22} />
                      </span>
                      <span className="message-contact-fields">
                        <span className="message-contact-name" title={card.name || label}>
                          {card.name || label}
                        </span>
                        {card.phone ? (
                          <span className="message-contact-phone">
                            <bdi dir="ltr">{card.phone}</bdi>
                          </span>
                        ) : null}
                      </span>
                    </div>
                  ))}
                </div>
              );
            }
            if (!mediaInfo) return null;
            const isPdf =
              mediaInfo.mimetype === 'application/pdf' ||
              Boolean(mediaInfo.filename && /\.pdf$/i.test(mediaInfo.filename));
            // The bytes of a document the list left out are fetched when its card is pressed.
            const pressed = mediaInfo.omitted && msg.waMessageId ? mediaFetchOf?.(msg.waMessageId) : undefined;
            const fetchState = pressed?.status;
            const refusal = typeof fetchState === 'object' ? fetchState : undefined;
            const failure =
              fetchState === 'unavailable' || refusal?.reason === 'unavailable'
                ? t('chats.status.mediaUnavailable')
                : refusal && t(`chats.media.refused.${refusal.reason}`, { setting: refusal.setting });
            // Asking again would get the same answer, so the bubble offers no second try.
            const isFinal = refusal !== undefined && refusal.reason !== 'later';
            const isInert = fetchState === 'loading' || isFinal;
            // What a document is called and how large it is; a click on the card downloads it. The card stays whole
            // while it fetches and after a fetch that found nothing: a spinner takes the place of the download mark,
            // the failure the place of the size.
            const documentName =
              mediaInfo.filename || (isFinal ? t('chats.messageType.document') : t('chats.downloadDocument'));
            const documentMeta = [mediaInfo.sizeBytes ? formatFileSize(mediaInfo.sizeBytes) : '', isPdf ? 'PDF' : '']
              .filter(Boolean)
              .join(' \u2022 ');
            // Read out as a word: the spinner alone would leave a busy button without a name.
            const busyMark = (size: number) => (
              <>
                <Loader2 size={size} className="animate-spin" />
                <span className="visually-hidden">{t('common.loading')}</span>
              </>
            );
            const documentCard = (
              <span className="chat-document-card-content">
                <span className={`chat-document-icon-box ${isPdf ? 'pdf' : ''}`}>
                  {isPdf ? (
                    <span className="chat-document-pdf-badge">
                      <FileText size={18} />
                      <span className="chat-document-pdf-tag" aria-hidden="true">
                        PDF
                      </span>
                    </span>
                  ) : (
                    <FileText size={18} />
                  )}
                </span>
                <span className="chat-document-info">
                  <span className="chat-document-title" title={documentName}>
                    {documentName}
                  </span>
                  {failure ? (
                    <span className="chat-document-meta">{failure}</span>
                  ) : (
                    documentMeta && <span className="chat-document-meta">{documentMeta}</span>
                  )}
                </span>
                <span className="chat-document-action">
                  {fetchState === 'loading' ? busyMark(16) : !isFinal && <Download size={16} />}
                </span>
              </span>
            );
            if (mediaInfo.omitted) {
              const previewKind: ArchivedMediaKind | null =
                msg.type === 'image' || msg.type === 'sticker'
                  ? 'image'
                  : msg.type === 'video'
                    ? 'video'
                    : msg.type === 'audio' || msg.type === 'voice'
                      ? 'audio'
                      : null;
              // Not a plain label: the bytes exist behind the per-message media route, or WhatsApp may still have
              // them, so this is the only handle the viewer has on them.
              const downloadButton = (
                <button
                  type="button"
                  className={`message-media-omitted ${msg.type === 'document' ? 'chat-document-card' : ''}`}
                  onClick={event => {
                    if (isInert) return;
                    // The file opens in this place. Partly above the edge of the thread it would count as above the
                    // reader, who is held through all that grows there, and end out of sight.
                    if (previewKind) event.currentTarget.scrollIntoView({ block: 'nearest' });
                    void downloadMedia(msg, previewKind !== null);
                  }}
                  disabled={!sessionId || !msg.waMessageId}
                  // Not disabled, so the keyboard stays on the button. A fetch from WhatsApp can take a minute: a
                  // screen reader hears how it ended.
                  aria-disabled={isInert}
                  aria-busy={fetchState === 'loading'}
                  aria-live="polite"
                >
                  {msg.type === 'document' ? (
                    documentCard
                  ) : fetchState === 'loading' ? (
                    busyMark(14)
                  ) : (
                    <>📎 {failure ?? t('chats.media.omitted')}</>
                  )}
                </button>
              );
              // `archived` marks a copy MESSAGE_INLINE_MEDIA=archive moved off the row once the archive
              // store held it: the bubble rendered inline before, so it previews inline still, fetched
              // lazily from the same route. Documents keep the button (there is nothing to preview),
              // and so does a plain over-budget marker, see ArchivedMediaPreview for why. So does a marker
              // with no `mediaPath`: retention deleted the archived copy, and the fetch would only 404. What a press
              // found previews as well.
              const waMessageId = msg.waMessageId;
              const found = pressed?.found ?? 0;
              if (((mediaInfo.archived && msg.mediaPath) || found > 0) && previewKind && sessionId && waMessageId) {
                return (
                  <ArchivedMediaPreview
                    // A preview that got no file leaves the button, and starts anew once a press has found it.
                    key={`${sessionId}:${activeChat.id}:${waMessageId}:${found}`}
                    kind={previewKind}
                    load={async signal =>
                      lastRead?.chatId === activeChat.id && lastRead.messageId === waMessageId
                        ? lastRead.blob
                        : sessionApi.getMessageMediaBlob(sessionId, activeChat.id, waMessageId, signal)
                    }
                    alt={mediaInfo.filename || t('chats.media.image')}
                    filename={mediaInfo.filename}
                    id={msg.id}
                    scrollRootRef={messagesContainerRef}
                    fallback={downloadButton}
                    measureMedia={measureMedia}
                    onMediaLoad={onMediaLoad}
                  />
                );
              }
              return downloadButton;
            }
            const mediaSrc = getMediaSrc(mediaInfo);
            if (!mediaSrc) return null;

            switch (msg.type) {
              case 'image':
              case 'sticker':
                // A control of its own, as an archived preview is (ArchivedMediaPreview): the bubble's keys only move
                // between messages, so without this the viewer opens for a pointer alone.
                return (
                  <div className="message-media-image">
                    <img
                      src={mediaSrc}
                      alt={mediaInfo.filename || t('chats.media.image')}
                      className="chat-image-media"
                      ref={measureMedia}
                      onLoad={onMediaLoad}
                      role="button"
                      aria-haspopup="dialog"
                      tabIndex={0}
                      onClick={() => onOpenImage(msg.id)}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onOpenImage(msg.id);
                        }
                      }}
                    />
                  </div>
                );
              case 'video':
                return (
                  <div className="message-media-video">
                    <video
                      ref={measureMedia}
                      src={mediaSrc}
                      controls
                      className="chat-video-media"
                      onLoadedData={onMediaLoad}
                    />
                    <MediaSaveLink url={mediaSrc} filename={mediaInfo.filename} fallbackName={`video-${msg.id}`} />
                  </div>
                );
              case 'audio':
              case 'voice':
                return (
                  <div className="message-media-audio">
                    <audio src={mediaSrc} controls className="chat-audio-media" />
                    <MediaSaveLink url={mediaSrc} filename={mediaInfo.filename} fallbackName={`audio-${msg.id}`} />
                  </div>
                );
              case 'document':
              default:
                if (/^https?:\/\//i.test(mediaSrc)) {
                  return (
                    <div className="message-media-document">
                      {/* A document sent by URL links off-site, where browsers ignore `download`, so a plain
                          click would navigate the dashboard away; open it in a new tab instead. */}
                      <a
                        href={mediaSrc}
                        download={mediaInfo.filename || 'document'}
                        className="chat-document-media chat-document-card"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {documentCard}
                      </a>
                    </div>
                  );
                }
                return (
                  <div className="message-media-document">
                    <button
                      type="button"
                      className="chat-document-media chat-document-card"
                      onClick={() => downloadInlineDocument(mediaInfo, 'document')}
                    >
                      {documentCard}
                    </button>
                  </div>
                );
            }
          };
          const media = renderMedia();
          // With nothing else to show, a bubble says what the message was, as a reply to it does.
          const displayBody =
            text ||
            (media || (!isMe && msg.metadata?.buttons?.length)
              ? undefined
              : `[${t(`chats.messageType.${msg.type}`, { defaultValue: msg.type })}]`);

          const reactions = msg.metadata?.reactions || {};
          const hasReactions = Object.keys(reactions).length > 0;
          const isRevoked = msg.type === 'revoked';
          const isEdited = !isRevoked && Boolean(msg.metadata?.edited);
          const isMasked = msg.type === 'masked';

          return (
            <Fragment key={msg.id}>
              {/* A sibling of the bubbles, not an anchor: the scroll hook holds the reader by messages only. */}
              {startsNewDay && (
                <div className="day-separator">
                  <span>{formatDayLabel(ts)}</span>
                </div>
              )}
              <div
                className={`message-bubble-wrapper ${isMe ? 'outgoing' : 'incoming'}${startsRun ? ' run-start' : ''}${
                  hasReactions ? ' has-reactions' : ''
                }`}
                data-wa-message-id={msg.waMessageId}
                data-scroll-anchor={msg.id}
              >
                <div
                  className="message-bubble-container"
                  data-fetched={mediaFetchOf?.(msg.waMessageId ?? '')?.found ? '' : undefined}
                  {...(hasActions(msg)
                    ? {
                        'data-roving-message': '',
                        tabIndex: tabStopId === msg.id ? 0 : -1,
                        // Only focus on the bubble itself: a link or a button inside it is a stop of its own and
                        // must not turn the bubble into the thread's tab stop as well.
                        onFocus: (event: FocusEvent<HTMLDivElement>) => {
                          if (event.target === event.currentTarget) setFocusedMessageId(msg.id);
                        },
                        onKeyDown: onBubbleKeyDown,
                      }
                    : {})}
                >
                  <div
                    className={`message-bubble ${isMe ? 'outgoing' : 'incoming'}${msg.status ? ` ${msg.status}` : ''} ${
                      isMediaMessage ? 'media-type' : ''
                    } ${isRevoked ? 'revoked-type' : ''}`}
                  >
                    {/* Group sender label (WhatsApp-style: coloured name atop the bubble) */}
                    {/* Group sender label (WhatsApp-style: coloured name atop the bubble).
                      Colour keys on the stable sender id, so same-named participants
                      still get distinct colours; the label shows the human name. */}
                    {showSender && (
                      <div className="message-sender" style={{ color: senderColor(senderKey(msg)!) }}>
                        {msg.chatName}
                      </div>
                    )}

                    {/* Quoted message display */}
                    {msg.metadata?.quotedMessage && (
                      <div className="message-quote-box">
                        <MessageBody
                          text={resolveMentions(
                            isVCardBody(msg.metadata.quotedMessage.body)
                              ? contactSnippet(msg.metadata.quotedMessage.body, t('chats.media.contact'))
                              : msg.metadata.quotedMessage.body || `[${t('chats.messageType.unknown')}]`,
                            mentionNames,
                          )}
                          className="quote-body"
                        />
                      </div>
                    )}

                    {media}

                    {/* Text flows inline and ends in an invisible spacer as wide as the time and ticks, so the
                      meta tucks into the last line when it fits and wraps below it only when it does not. */}
                    <div className="message-content">
                      {isRevoked ? (
                        <div className="message-text">{t('chats.messageDeleted')}</div>
                      ) : isMasked ? (
                        <div className="message-text message-masked">{t('chats.messageMasked')}</div>
                      ) : (
                        displayBody &&
                        (!media || displayBody !== mediaInfo?.filename) &&
                        // The gateway stores a location it sent as this pin and its name.
                        !(isMe && msg.type === 'location' && displayBody.startsWith('📍')) &&
                        msg.type !== 'call' &&
                        msg.type !== 'contact' && (
                          <MessageBody text={resolveMentions(displayBody, mentionNames)} className="message-text" />
                        )
                      )}

                      {!isRevoked && msg.type === 'poll' && (msg.metadata?.poll?.options?.length ?? 0) > 0 && (
                        <ul className="message-text message-poll-options" aria-label={t('messageTester.pollOptions')}>
                          {msg.metadata!.poll!.options.map((option, index) => (
                            <li key={index}>
                              <bdi>{option}</bdi>
                            </li>
                          ))}
                        </ul>
                      )}

                      {/* Inbound business prompt choices; a tap calls POST .../messages/click-button. */}
                      {!isMe && !isRevoked && !isMasked && (msg.metadata?.buttons?.length ?? 0) > 0 && (
                        <div className="message-prompt-buttons" role="group" aria-label={t('chats.promptButtons')}>
                          {msg.metadata!.buttons!.map((btn, idx) => {
                            const clickKey = msg.waMessageId || msg.id;
                            const state = activeButtonClick[clickKey];
                            const loading = state?.loadingId === btn.id;
                            const disabled = Boolean(state?.loadingId || state?.done);
                            return (
                              <button
                                key={`${idx}:${btn.id}`}
                                type="button"
                                className={`message-prompt-button${state?.selectedId === btn.id ? ' selected' : ''}${state?.done ? ' answered' : ''}`}
                                disabled={disabled || !canWrite}
                                onClick={() => void handleClickButton(msg, btn)}
                              >
                                {loading ? <Loader2 size={14} className="animate-spin" /> : btn.text}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {/* Holds the room the time (and an edited label, whose width the language decides) takes
                          at the end of the last line, so the text never runs under them. */}
                      <span className={`meta-spacer${isMe && msg.status ? ' with-status' : ''}`} aria-hidden="true">
                        {isEdited && <span className="meta-spacer-edited">{t('chats.edited')}</span>}
                      </span>
                      <span className="message-meta">
                        {isEdited && <span className="message-edited">{t('chats.edited')}</span>}
                        <span className="message-time">{formattedTime}</span>
                        {/* delivered and read render the SAME glyph and differ only in colour, which
                          carries the meaning nowhere a screen reader or a colour-blind reader can
                          reach it. The status is spelled out for both. */}
                        {isMe && msg.status && (
                          <span
                            className={`message-status-icon ${msg.status}`}
                            role="img"
                            aria-label={t(`chats.messageStatus.${msg.status}`)}
                            title={t(`chats.messageStatus.${msg.status}`)}
                          >
                            {STATUS_ICONS[msg.status]}
                          </span>
                        )}
                      </span>
                    </div>

                    {/* Reactions display */}
                    {hasReactions && (
                      <div className="message-reactions-badge">
                        {Object.values(reactions)
                          .slice(0, 3)
                          .map((emoji, idx) => (
                            <span key={idx} className="reaction-emoji-span">
                              {emoji}
                            </span>
                          ))}
                        {Object.keys(reactions).length > 1 && (
                          <span className="reactions-count-span">{Object.keys(reactions).length}</span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Message actions menu (hover, or focus inside the bubble). Every action addresses the message by its WhatsApp
                    id, so an optimistic bubble still on its local temp_ id (pending, or failed for
                    good) offers none: the gateway could never resolve it. */}
                  {canWrite && !isRevoked && Boolean(msg.waMessageId) && (
                    <div
                      className="message-actions-menu"
                      // A tap opens the menu under the finger, and its click lands on what is there by then: Delete,
                      // where the ticks were. A pointer's click counts only when its press began in the menu. A key's
                      // has detail 0, and a screen reader's in Firefox detail 1 with no pointer just before it.
                      onClickCapture={event => {
                        const pressed = pressedRef.current as Node | null;
                        const byPointer =
                          event.detail > 0 && performance.now() - pointerAtRef.current < POINTER_FOCUS_WINDOW_MS;
                        if (byPointer && !event.currentTarget.contains(pressed)) event.stopPropagation();
                      }}
                    >
                      <button
                        type="button"
                        className="action-btn"
                        onClick={() => onReply(msg)}
                        title={t('chats.actions.reply')}
                      >
                        <CornerUpLeft size={14} />
                      </button>

                      <div
                        className="reaction-trigger-wrapper"
                        onMouseEnter={fitReactionPopover}
                        onFocus={fitReactionPopover}
                        onMouseDown={event => event.currentTarget.setAttribute('data-open', '')}
                        onMouseLeave={event => event.currentTarget.removeAttribute('data-open')}
                      >
                        <button type="button" className="action-btn reaction-btn" title={t('chats.actions.react')}>
                          <Smile size={14} />
                        </button>
                        <div className="reaction-quick-popover">
                          {['👍', '❤️', '😂', '😮', '😢', '🙏'].map(emoji => (
                            <button key={emoji} type="button" onClick={() => onReact(msg, emoji)}>
                              {emoji}
                            </button>
                          ))}
                        </div>
                      </div>

                      {isMe && msg.status !== 'pending' && (
                        <button
                          type="button"
                          className="action-btn delete-btn"
                          onClick={() => onDelete(msg)}
                          title={t('chats.actions.delete')}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </Fragment>
          );
        })
      )}
      {/* Floating scroll-to-bottom button. The LAST child, so that `position: sticky; bottom` holds it at
          the bottom of the visible pane while the thread scrolls under it: absolutely positioned inside
          the scroller it moved with the content and was off screen whenever it was shown. Hidden while
          loading (no height to measure yet) and when the user is already at/near the bottom. */}
      {showJumpToBottom && !loadingMessages && (
        <button
          type="button"
          className="scroll-to-bottom-btn"
          onClick={handleJumpToBottom}
          aria-label={t('chats.scrollToBottom')}
          title={t('chats.scrollToBottom')}
        >
          <ChevronDown size={22} />
        </button>
      )}
    </div>
  );
}

export default memo(ChatThread);
