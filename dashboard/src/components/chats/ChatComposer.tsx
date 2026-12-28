import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Loader2, Plus, Search, Send, Smile, X, Zap } from 'lucide-react';
import { messageApi, type Chat, type MessageType } from '../../services/api';
import { type ChatMessageView } from '../../utils/chatMessages';
import { chatTitle } from '../../utils/formatPhone';
import {
  buildMediaSendPayload,
  buildOptimisticMetadata,
  isUncertainSendOutcome,
  mintIdempotencyKey,
  quotedIdOf,
  shouldRetainRetryKey,
} from '../../utils/composerSend';
import { messagesQueryKey, useChatMessagesActions, upsertCachedMessage } from '../../hooks/useChatMessages';
import { useTemplatesQuery } from '../../hooks/queries';
import { useDeniedPermissions, useRole } from '../../hooks/useRole';
import { useToast } from '../../hooks/useToast';
import type { ScrollDirection } from '../../utils/scrollDecision';
import { MEDIA_UPLOAD_MAX_BYTES } from '../../utils/mediaUpload';
import { BULK_CAPTION_MAX_LENGTH, captionLength } from '../../utils/bulkMedia';
import { isComposingKey } from '../../utils/composition';
import {
  filterTemplatesBySlash,
  firstPlaceholder,
  placeholderTokens,
  isSlashDraft,
  normalizeTemplateName,
  renderTemplateText,
  slashDraftFilter,
  type SlashTemplate,
} from '../../utils/templateSlash';

// The gateway's bound on the text of a send and of a reply, MESSAGE_TEXT_MAX_LENGTH in
// src/modules/message/dto/send-message.dto.ts. A caption is bounded at BULK_CAPTION_MAX_LENGTH, as SendMediaMessageDto
// bounds it.
const MESSAGE_TEXT_MAX_LENGTH = 4096;

// Rows the `/name` picker lists; past it, a line says that more templates match.
const SLASH_ROWS = 8;

// A template's text as the field holds it: a textarea reads every line break as a line feed.
const insertedText = (template: SlashTemplate): string => renderTemplateText(template).replace(/\r\n?/g, '\n');

// The message field is as tall as its draft (a template joins header, body and footer with blank lines) and stops
// at the CSS max-height, where it scrolls. To be measured it is one line high for a moment. The pill around it keeps
// its height meanwhile: a composer that shrank with the field would lend its room to the thread above, and a thread
// at its bottom is clamped off it by that layout, on every key typed in a draft of several lines.
function fitToDraft(field: HTMLTextAreaElement): void {
  const pill = field.parentElement;
  if (pill) pill.style.minHeight = `${pill.offsetHeight}px`;
  field.style.height = 'auto';
  const next = field.scrollHeight;
  if (next > 0) field.style.height = `${next}px`;
  if (pill) pill.style.minHeight = '';
}

// Map an attachment MIME type to the neutral MessageType for the optimistic outgoing bubble, so the
// placeholder matches what the backend will persist (e.g. a PDF is `document`, not `application`).
const messageTypeFromMime = (mimetype: string): MessageType => {
  if (mimetype.startsWith('image/')) return 'image';
  if (mimetype.startsWith('video/')) return 'video';
  if (mimetype.startsWith('audio/')) return 'audio';
  return 'document';
};

/** A picked-but-unsent file, staged until send, removal, or a move to another chat. */
export interface StagedAttachment {
  file: File;
  base64: string;
  mimetype: string;
  filename: string;
  /** Given back by a send that failed: resending it unchanged reuses that send's Idempotency-Key. */
  retry?: PendingRetryKey;
  /** True when restored by a failed send; any text edit drops the attachment so new text goes alone. */
  givenBack?: true;
}

/** Retry key retained for a restored draft so resending unchanged text deduplicates at the gateway. */
export interface PendingRetryKey {
  text: string;
  quotedMessageId?: string;
  key: string;
}

/** Imperative handle for restoring a refused send's text without lifting live keystroke state to the page. */
export interface ChatComposerHandle {
  restoreDraftIfEmpty: (threadKey: string, text: string, idempotencyKey?: string, quotedMessageId?: string) => boolean;
  /** Ends with the send that is out in the open chat; undefined when there is none. */
  sendUnderWay: () => Promise<void> | undefined;
}

interface ChatComposerProps {
  selectedSessionId: string;
  activeChat: Chat;
  /** What the open chat was opened as: it stays when the chat goes on under another id. */
  roomId?: string;
  replyingTo: ChatMessageView | null;
  setReplyingTo: Dispatch<SetStateAction<ChatMessageView | null>>;
  onMessageAppended: (direction: ScrollDirection) => void;
  /** Moves the chat to the top of the sidebar, if `sessionId` is still the session on screen. */
  onSent: (sessionId: string, chatId: string, snippet: string, sentAt: number) => void;
  /** A send was confirmed: the placeholder `tempId` is now the thread row keyed `key` (its waMessageId ?? id). */
  onSendConfirmed?: (tempId: string, key: string) => void;
  /** A send was refused: `text` is what it took from the field of the thread (`sessionId`, `chatId`) it was typed in. */
  onSendFailed?: (
    sessionId: string,
    chatId: string,
    text: string,
    idempotencyKey?: string,
    quotedMessageId?: string,
  ) => void;
  /** Optional controlled input pair (used in unit tests). When omitted, drafts live locally backed by `draftsRef`. */
  messageInput?: string;
  setMessageInput?: Dispatch<SetStateAction<string>>;
  /** Parked draft text for the active thread on render, avoiding a 1-commit flash or render-time ref read on chat switch. */
  initialDraft?: string;
  /** Shared per-thread draft map owned by the page so drafts survive room close/reopen without re-rendering the page on keystrokes. */
  draftsRef?: RefObject<Map<string, string>>;
  /** Shared per-thread retry key map so restored drafts keep their Idempotency-Key across room switches. */
  retryKeysRef?: RefObject<Map<string, PendingRetryKey>>;
  /**
   * The draft a template left in the field of each thread, trimmed. Owned by the page like the drafts, so that one with
   * its placeholders still in it is held also when its chat is opened again.
   */
  insertedDrafts?: Record<string, string>;
  setInsertedDrafts?: Dispatch<SetStateAction<Record<string, string>>>;
  /** Imperative handle allowing the page to restore a refused send's text when the active field is empty. */
  composerHandleRef?: RefObject<ChatComposerHandle | null>;
  attachment: StagedAttachment | null;
  setAttachment: Dispatch<SetStateAction<StagedAttachment | null>>;
  previewUrl: string | null;
  setPreviewUrl: Dispatch<SetStateAction<string | null>>;
}

// The composer half of the chat room: attachment preview, emoji panel, reply banner, and the input
// bar with the whole optimistic-send flow. `replyingTo` is shared with the thread (its reply action
// sets it), and the staged attachment lives in the page so it survives closing the room. Live
// keystroke draft state stays local (mirrored into `draftsRef`) so typing does not re-render the
// page or thread.
function ChatComposer({
  selectedSessionId,
  activeChat,
  roomId = activeChat.id,
  replyingTo,
  setReplyingTo,
  onMessageAppended,
  onSent,
  onSendConfirmed,
  onSendFailed,
  messageInput: controlledInput,
  setMessageInput: controlledSetInput,
  initialDraft,
  draftsRef,
  retryKeysRef,
  insertedDrafts,
  setInsertedDrafts,
  composerHandleRef,
  attachment,
  setAttachment,
  previewUrl,
  setPreviewUrl,
}: ChatComposerProps) {
  const { t } = useTranslation();
  const { canWrite } = useRole();
  const { error: showErrorToast, warning: showWarningToast } = useToast();
  const { appendMessage, updateMessage } = useChatMessagesActions();
  const queryClient = useQueryClient();
  const localRetryKeysRef = useRef(new Map<string, PendingRetryKey>());
  const activeRetryKeysRef = retryKeysRef ?? localRetryKeysRef;
  const [localInsertedDrafts, setLocalInsertedDrafts] = useState<Record<string, string>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // Monotonic token invalidating an in-flight attachment FileReader: picking a second file (or
  // removing the attachment) before `onload` fires must win over the late-arriving bytes;
  // otherwise the slower read overwrites the newer pick. Same pattern as composeImageReadSeq.
  const attachmentReadSeq = useRef(0);

  const [sendingByThread, setSendingByThread] = useState<Record<string, number>>({});
  const sendingThreadsRef = useRef(new Map<string, Promise<void>>());
  const activeThreadKey = selectedSessionId && activeChat?.id ? `${selectedSessionId}\u0000${activeChat.id}` : '';
  const sending = Boolean(activeThreadKey && (sendingByThread[activeThreadKey] ?? 0) > 0);

  const controlled = controlledInput !== undefined && controlledSetInput !== undefined;
  const [draftState, setDraftState] = useState<{ threadKey: string; text: string }>(() => ({
    threadKey: activeThreadKey,
    text: controlled ? '' : (initialDraft ?? ''),
  }));

  // Render-time thread-switch sync keeps ChatComposer mounted (preserving sendingByThread across
  // chat switches) while swapping the visible draft before DOM commit so the new room never paints
  // with the previous chat's text.
  let localInput = draftState.text;
  if (!controlled && draftState.threadKey !== activeThreadKey) {
    localInput = initialDraft ?? '';
    setDraftState({ threadKey: activeThreadKey, text: localInput });
  }

  const messageInput = controlled ? controlledInput : localInput;

  const activeThreadKeyRef = useRef(activeThreadKey);
  const currentInputRef = useRef(messageInput);
  useLayoutEffect(() => {
    activeThreadKeyRef.current = activeThreadKey;
    currentInputRef.current = messageInput;
  }, [activeThreadKey, messageInput]);
  useEffect(
    () => () => {
      activeThreadKeyRef.current = '';
    },
    [],
  );

  // Fallback sync from `draftsRef` when switching threads without an explicit `initialDraft` prop.
  useLayoutEffect(() => {
    if (controlled || !draftsRef) return;
    const stored = draftsRef.current.get(activeThreadKey) ?? '';
    if (stored === currentInputRef.current) return;
    currentInputRef.current = stored;
    setDraftState({ threadKey: activeThreadKey, text: stored });
  }, [activeThreadKey, controlled, draftsRef]);

  const writeDraft = useCallback(
    (threadKey: string, text: string) => {
      if (!draftsRef || !threadKey) return;
      if (text === '') draftsRef.current.delete(threadKey);
      else draftsRef.current.set(threadKey, text);
    },
    [draftsRef],
  );

  const handleRemoveAttachment = useCallback(() => {
    attachmentReadSeq.current += 1; // an in-flight read must not resurrect the removed attachment
    setAttachment(null);
    setPreviewUrl(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [setAttachment, setPreviewUrl]);

  const setMessageInput = useCallback<Dispatch<SetStateAction<string>>>(
    value => {
      const threadKey = activeThreadKeyRef.current;
      // Editing or clearing a draft invalidates any saved retry Idempotency-Key for that thread.
      if (threadKey) activeRetryKeysRef.current.delete(threadKey);
      // A file given back after a failed send belongs to the text it was sent with: an edit lets the new text go alone.
      if (attachment?.givenBack) handleRemoveAttachment();
      if (controlled) {
        controlledSetInput(value);
        return;
      }
      const next = typeof value === 'function' ? value(currentInputRef.current) : value;
      currentInputRef.current = next;
      writeDraft(threadKey, next);
      setDraftState(prev => (prev.threadKey === threadKey && prev.text === next ? prev : { threadKey, text: next }));
    },
    [activeRetryKeysRef, attachment, controlled, controlledSetInput, handleRemoveAttachment, writeDraft],
  );

  useImperativeHandle(
    composerHandleRef,
    () => ({
      restoreDraftIfEmpty(threadKey: string, text: string, idempotencyKey?: string, quotedMessageId?: string): boolean {
        if (activeThreadKeyRef.current !== threadKey) return false;
        if (currentInputRef.current !== '') return false;
        currentInputRef.current = text;
        if (idempotencyKey) {
          activeRetryKeysRef.current.set(threadKey, { text, quotedMessageId, key: idempotencyKey });
        }
        if (controlled) {
          controlledSetInput(text);
        } else {
          writeDraft(threadKey, text);
          setDraftState({ threadKey, text });
        }
        return true;
      },
      sendUnderWay: () => sendingThreadsRef.current.get(activeThreadKeyRef.current),
    }),
    [activeRetryKeysRef, controlled, controlledSetInput, writeDraft],
  );
  // "[Image]" for a non-text message; an unexpected type still reads as itself rather than a raw key.
  // An `unknown` one quotes as "[Message]" on purpose: here it is a message, not a type category
  // (the chart and the webhook filter name it through messageTypeLabelKey instead).
  const typeLabel = (type: string) => `[${t(`chats.messageType.${type}`, { defaultValue: type })}]`;
  // Audio carries no caption on either engine, so text typed next to it is never sent with it.
  const attachmentIsAudio = attachment?.mimetype.startsWith('audio/') ?? false;
  // The text a send carries is held to the gateway's bound, counted as it counts (an astral character is one), before
  // the send instead of by a refusal.
  const textLength = captionLength(messageInput.trim());
  const textMax = attachment ? BULK_CAPTION_MAX_LENGTH : MESSAGE_TEXT_MAX_LENGTH;
  const textTooLong = !attachmentIsAudio && textLength > textMax;

  const [showEmojiPicker, setShowEmojiPicker] = useState<boolean>(false);
  const [showCannedReplies, setShowCannedReplies] = useState<boolean>(false);
  const [cannedReplySearch, setCannedReplySearch] = useState<string>('');
  // Highlight in the `/name` template picker (ArrowUp/Down). Reset whenever the draft changes.
  const [slashHighlight, setSlashHighlight] = useState(0);
  // The draft the picker is closed for: the one Escape or its close button dismissed it on, or the text an insert
  // left in the field. The draft itself rather than a flag, so that a template whose text is one slash word
  // (`/start`) does not open the picker again and can be sent; any other draft opens it. A refused send gives the draft
  // back as it went out: closed, if it had been.
  const [slashClosedFor, setSlashClosedFor] = useState<string | null>(null);
  // Where the first placeholder of the template just inserted is, to be selected once the field holds the text, and where
  // that template ends. The placeholder is that end too where it has none.
  const [unfilled, setUnfilled] = useState<{ start: number; end: number; after: number } | null>(null);
  // The picker belongs to the field: its keys are handled there, so it is offered only while the field has focus.
  const [fieldFocused, setFieldFocused] = useState(false);
  const slashListId = useId();
  const tempSeqRef = useRef(0);

  // Session templates power `/hola`-style shortcuts in the composer (Templates page is the editor). A key blocked from
  // templates:read has none to offer: it is sent no read and gets no picker, so a `/word` goes out as typed.
  const templatesDenied = useDeniedPermissions().includes('templates:read');
  const canUseTemplates = canWrite && !templatesDenied;
  const cannedRepliesOpen = showCannedReplies && canUseTemplates;
  const templatesQuery = useTemplatesQuery(selectedSessionId, canUseTemplates && !!selectedSessionId);
  const templates = useMemo(() => templatesQuery.data ?? [], [templatesQuery.data]);
  const templatesLoading = templatesQuery.isLoading && templates.length === 0;
  const templatesFailed = templatesQuery.isError && templates.length === 0;
  // A slash draft the picker was not closed for. Send acts on it wherever focus is, as a press on the Send button
  // takes focus from the field first; the picker itself is drawn only while the field has focus.
  const slashActive = canUseTemplates && !attachment && isSlashDraft(messageInput) && messageInput !== slashClosedFor;
  const slashOpen = slashActive && fieldFocused;
  const slashFound = useMemo(
    () =>
      slashActive && !templatesLoading && !templatesFailed
        ? filterTemplatesBySlash(templates, slashDraftFilter(messageInput), SLASH_ROWS + 1)
        : [],
    [slashActive, templatesLoading, templatesFailed, templates, messageInput],
  );
  const slashMatches = slashFound.slice(0, SLASH_ROWS);
  const slashIndex = slashMatches.length === 0 ? -1 : Math.min(slashHighlight, slashMatches.length - 1);
  // The list is offered: only then is the field a combobox, as a textarea takes no role but its own otherwise.
  const slashListed = slashOpen && slashMatches.length > 0;
  const slashOptionId = (index: number) => `${slashListId}-opt-${index}`;
  useEffect(() => {
    setSlashHighlight(0);
    // The picker was closed for one draft: any other drops that, so the same word typed again later is offered.
    setSlashClosedFor(closed => (closed === messageInput ? closed : null));
  }, [messageInput]);
  // Both lists offer the same templates: the one the button opened makes way for the one a `/word` opens.
  useEffect(() => {
    if (slashOpen) setShowCannedReplies(false);
  }, [slashOpen]);
  // The session's templates as the field holds them, and every placeholder they write.
  const templateTexts = useMemo(() => templates.map(insertedText), [templates]);
  const templateTokens = useMemo(() => new Set(templateTexts.flatMap(placeholderTokens)), [templateTexts]);
  // The templates the button lists: those whose name or text holds what its search field does.
  const cannedReplies = useMemo(() => {
    const wanted = cannedReplySearch.trim().toLowerCase();
    return templates.filter((template, i) => `${template.name}\n${templateTexts[i]}`.toLowerCase().includes(wanted));
  }, [templates, templateTexts, cannedReplySearch]);
  // A template's placeholder is still in the text that would go out, and the composer says so. Audio carries no
  // text. Read from the draft, not remembered from the insert, so the draft of a room closed and opened again, or
  // of a chat come back to, is treated the same.
  const placeholderLeft = useMemo(
    () => !attachmentIsAudio && placeholderTokens(messageInput).some(token => templateTokens.has(token)),
    [attachmentIsAudio, templateTokens, messageInput],
  );
  // A template exactly as it was inserted is not sent: the Enter that follows an insert is a slip, not a decision.
  // Once the operator has edited it the text is theirs to send, with the notice still up while a placeholder is.
  // Compared as the send reads the draft, trimmed: whitespace around the template edits nothing of what goes out.
  // One that went into a typed draft is held too, until that draft is edited.
  const asInserted = (insertedDrafts ?? localInsertedDrafts)[activeThreadKey] === messageInput.trim();
  const templateUnfilled = placeholderLeft && (asInserted || templateTexts.includes(messageInput.trim()));

  // Escape dismisses the panel a button opened, the emoji picker or the canned replies, instead of closing the
  // conversation behind it.
  //
  // On `document`, and in the capture phase, because neither alternative works: the panel is a div
  // with no tabIndex, so an onKeyDown on it fires only when focus is already inside, and after the
  // toggle button is clicked focus is on the button, outside. Capture also puts this ahead of the
  // page's own Escape handler whatever order the two listeners were registered in, so the
  // preventDefault below is what the page reads, and the room stays open without the panel having
  // to advertise a role it does not implement.
  //
  // It still yields to a surface layered ABOVE it. The panel can stay open while the media viewer
  // or a menu is opened over it, and taking the key there would dismiss the panel underneath
  // instead of the thing the operator is looking at. Same test the page's own handler uses, so the
  // three agree on who owns Escape.
  useEffect(() => {
    if (!showEmojiPicker && !cannedRepliesOpen) return;
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isComposingKey(event) || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      event.preventDefault();
      setShowEmojiPicker(false);
      setShowCannedReplies(false);
      // A key pressed inside the panel: what has the focus leaves with it, and the focus goes to the field.
      if (document.activeElement?.closest('.chats-emoji-picker, .slash-template-picker')) textInputRef.current?.focus();
    };
    document.addEventListener('keydown', dismissOnEscape, true);
    return () => document.removeEventListener('keydown', dismissOnEscape, true);
  }, [showEmojiPicker, cannedRepliesOpen]);

  // References
  const textInputRef = useRef<HTMLTextAreaElement | null>(null);
  // How a button of the composer was last pressed: the pointerdown's pointerType ('touch' for a tap), '' after a key.
  const pressRef = useRef('');
  const press = {
    onPointerDown: (e: ReactPointerEvent) => {
      pressRef.current = e.pointerType;
    },
    onKeyDown: () => {
      pressRef.current = '';
    },
  };
  // A button that closes with the focus on it hands the focus to the field, so that what is typed next goes there. Not
  // after a tap: a focused field raises a phone's keyboard.
  const focusField = () => {
    if (pressRef.current !== 'touch') textInputRef.current?.focus();
  };

  // Leaving this conversation — switching to another chat, or unmounting when the room closes —
  // invalidates an in-flight read, so its late `onload` drops the bytes instead of staging them
  // against whichever chat is open by then. The attachment state itself lives in the page.
  useEffect(() => {
    setShowEmojiPicker(false);
    setShowCannedReplies(false);
    return () => {
      attachmentReadSeq.current += 1;
    };
  }, [selectedSessionId, roomId]);

  useLayoutEffect(() => {
    if (textInputRef.current) fitToDraft(textInputRef.current);
  }, [messageInput]);

  // The same draft wraps onto more or fewer lines when the field changes width (the window, the contact panel).
  useEffect(() => {
    const field = textInputRef.current;
    if (!field || typeof ResizeObserver === 'undefined') return undefined;
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === width) return;
      width = field.clientWidth;
      fitToDraft(field);
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, []);

  // A room reopened or switched onto a kept draft puts its caret at the end of the text; typing continues after it.
  // Setting the selection moves no focus. Somebody typing keeps their own, as their chat can go on under another id.
  useLayoutEffect(() => {
    const field = textInputRef.current;
    if (field !== document.activeElement) field?.setSelectionRange(field.value.length, field.value.length);
  }, [activeThreadKey]);

  // Typing replaces the first placeholder of the template that was just inserted. The field takes the focus from the
  // template that was pressed, not after a tap (see focusField), and before the placeholder is selected: a browser
  // scrolls a long draft to the caret of a field that takes focus, but not to a selection.
  useLayoutEffect(() => {
    const field = textInputRef.current;
    if (!unfilled || !field) return;
    field.setSelectionRange(unfilled.end, unfilled.end);
    if (pressRef.current !== 'touch') field.focus();
    field.setSelectionRange(unfilled.start, unfilled.end);
  }, [unfilled]);

  // Popular emojis
  const popularEmojis = [
    '😀',
    '😂',
    '👍',
    '❤️',
    '🔥',
    '👏',
    '🙏',
    '🎉',
    '💡',
    '🤔',
    '😅',
    '😍',
    '😊',
    '😭',
    '😎',
    '😜',
    '🚀',
    '✨',
  ];

  // 5. Handle file selection & base64 conversion
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-picking the same file after a rejection or removal
    if (!file) return;

    // Reject before base64-encoding: an oversized pick would inflate ~1.33x into the backend body
    // cap, and the 413 only applies after the whole body is uploaded — surface the toast now.
    if (file.size > MEDIA_UPLOAD_MAX_BYTES) {
      showErrorToast(t('chats.errors.fileTooLarge'));
      return;
    }

    // The pick replaces any staged file now, so a send while it is read cannot send the one it replaced.
    // Not handleRemoveAttachment: bumping the read sequence would discard this read too.
    setAttachment(null);
    if (file.type.startsWith('image/')) {
      setPreviewUrl(URL.createObjectURL(file));
    } else {
      setPreviewUrl(null);
    }

    const myRead = ++attachmentReadSeq.current;
    const reader = new FileReader();
    reader.onload = event => {
      // A newer pick, a removal, or an unmount since the read started supersedes these bytes.
      if (attachmentReadSeq.current !== myRead) return;
      const dataUrl = event.target?.result as string;
      const base64Data = dataUrl.split(',')[1];
      // A file the browser has no MIME mapping for has type '', which the gateway refuses for base64;
      // the generic type sends it as a document, the gateway's own default.
      setAttachment({
        file,
        base64: base64Data,
        mimetype: file.type || 'application/octet-stream',
        filename: file.name,
      });
    };
    reader.onerror = () => {
      if (attachmentReadSeq.current !== myRead) return;
      setPreviewUrl(null);
      showErrorToast(t('common.errorGeneric'));
    };
    reader.readAsDataURL(file);
  };

  const triggerFileSelect = () => {
    fileInputRef.current?.click();
  };

  const handleEmojiClick = (emoji: string) => {
    setMessageInput(prev => prev + emoji);
    setShowEmojiPicker(false);
    focusField();
  };

  // A template takes the place of a draft that is a `/word`, and goes in at the caret of any other. A placeholder that
  // is still selected from the insert before is no choice of the operator's: the next template goes in after that one.
  const insertSlashTemplate = (template: SlashTemplate) => {
    const field = textInputRef.current;
    if (!field) return;
    const text = insertedText(template);
    let [from, to] = isSlashDraft(messageInput) ? [0, messageInput.length] : [field.selectionStart, field.selectionEnd];
    if (asInserted && unfilled && from === unfilled.start && to === unfilled.end) from = to = unfilled.after;
    const draft = messageInput.slice(0, from) + text + messageInput.slice(to);
    setMessageInput(draft);
    setSlashClosedFor(draft);
    (setInsertedDrafts ?? setLocalInsertedDrafts)(drafts => ({ ...drafts, [activeThreadKey]: draft.trim() }));
    // The placeholder is selected by its offset in the text as the field holds it.
    const { start, end } = firstPlaceholder(text) ?? { start: text.length, end: text.length };
    setUnfilled({ start: from + start, end: from + end, after: from + text.length });
  };

  // 7. Handle sending a message / media
  const handleSend = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!selectedSessionId || !activeChat) return;

    // Ahead of the in-flight guard: a slash draft is resolved while an earlier message is still on its way.
    if (slashActive) {
      // Until the list has loaded nobody knows whether the draft names a template, so it is neither sent nor
      // resolved. The field takes focus, where the picker says so, when the Send button was what was pressed.
      if (templatesLoading) {
        textInputRef.current?.focus();
        return;
      }
      // The highlighted row is the template, including after ArrowDown moved off a name that also matches the
      // draft. Insert it; the operator sends with the next Enter or the Send button. A draft the picker does
      // not resolve (`/start`, or a list that failed to load) is sent as typed.
      if (slashIndex >= 0) {
        insertSlashTemplate(slashMatches[slashIndex]);
        textInputRef.current?.focus();
        return;
      }
    }

    const threadKey = activeThreadKey;
    if (sending || sendingThreadsRef.current.has(threadKey) || textTooLong || templateUnfilled) return;

    const textToSend = messageInput.trim();
    if (!textToSend && !attachment) return;
    // The text the picker was closed for, if it goes out in this send: a refusal gives it back as it was.
    const closedAtSend = slashClosedFor === messageInput;

    // With focus in the composer form, the field takes it before the Send button disables (it does once the text is
    // cleared): the browser drops focus from a disabled control to the page, and the next message would be typed
    // nowhere. Skipped when focus is outside the form, or when the Send button was last pressed by a tap: a tap focuses
    // the button in Chromium, and a focused field raises a phone's keyboard.
    const field = textInputRef.current;
    if (pressRef.current !== 'touch' && field?.form?.contains(document.activeElement)) field.focus();

    // Text that cannot travel with an audio file stays in the input to be sent as its own message.
    const currentAttachment = attachment;
    const currentReplyingTo = replyingTo;
    const currentQuotedId = quotedIdOf(currentReplyingTo);
    const savedRetry = currentAttachment ? currentAttachment.retry : activeRetryKeysRef.current.get(threadKey);
    const idempotencyKey =
      savedRetry && savedRetry.text === messageInput && savedRetry.quotedMessageId === currentQuotedId
        ? savedRetry.key
        : mintIdempotencyKey();
    activeRetryKeysRef.current.delete(threadKey);

    const tempId = `temp_${Date.now()}_${++tempSeqRef.current}`;
    let clearedSeq: number | undefined;
    let settled!: () => void;
    sendingThreadsRef.current.set(threadKey, new Promise(resolve => (settled = resolve)));
    try {
      if (!attachmentIsAudio) setMessageInput('');
      setSendingByThread(prev => ({ ...prev, [threadKey]: (prev[threadKey] ?? 0) + 1 }));

      // Mirrors the body the gateway stores: image and video keep only the caption, and a document its caption
      // or else its filename. Audio stores none; its filename stands in here because the thread hides a body
      // equal to it.
      const tempMessage: ChatMessageView = {
        id: tempId,
        chatId: activeChat.id,
        from: 'me',
        to: activeChat.id,
        body: !currentAttachment
          ? textToSend
          : currentAttachment.mimetype.startsWith('image/') || currentAttachment.mimetype.startsWith('video/')
            ? textToSend
            : currentAttachment.mimetype.startsWith('audio/')
              ? currentAttachment.filename
              : textToSend || currentAttachment.filename,
        type: currentAttachment ? messageTypeFromMime(currentAttachment.mimetype) : 'text',
        direction: 'outgoing',
        status: 'pending',
        createdAt: new Date().toISOString(),
        metadata: buildOptimisticMetadata(currentAttachment, currentReplyingTo, typeLabel),
      };

      appendMessage(selectedSessionId, activeChat.id, tempMessage);
      onMessageAppended('outgoing');

      // Clear only a file that is being sent: a pick still being read stages once it lands, so it is not
      // silently dropped by text sent in the meantime.
      if (currentAttachment) {
        handleRemoveAttachment();
        clearedSeq = attachmentReadSeq.current;
      }
      setReplyingTo(null);

      let result;

      if (currentAttachment) {
        let mediaType: 'image' | 'video' | 'audio' | 'document' = 'document';
        const mime = currentAttachment.mimetype;
        if (mime.startsWith('image/')) mediaType = 'image';
        else if (mime.startsWith('video/')) mediaType = 'video';
        else if (mime.startsWith('audio/')) mediaType = 'audio';

        // A reply that carries an attachment takes this branch, so the quote has to travel with the
        // media — the `else if` below never sees it.
        result = await messageApi.sendMedia(
          selectedSessionId,
          activeChat.id,
          mediaType,
          buildMediaSendPayload(currentAttachment, mediaType !== 'audio' ? textToSend : undefined, currentReplyingTo),
          idempotencyKey,
        );
      } else if (currentReplyingTo) {
        result = await messageApi.reply(
          selectedSessionId,
          {
            chatId: activeChat.id,
            quotedMessageId: currentQuotedId!,
            text: textToSend,
          },
          idempotencyKey,
        );
      } else {
        result = await messageApi.sendText(selectedSessionId, activeChat.id, textToSend, idempotencyKey);
      }

      activeRetryKeysRef.current.delete(threadKey);

      // Race guard: the realtime `message.sent` echo can arrive before this response and already
      // append the message by its real WA id (the dedup at receive time misses because the
      // optimistic placeholder still carries the temp id). If so, fold the placeholder INTO the
      // echo's row via mergeOrAppend instead of just dropping it — the echo may carry no media
      // payload (a Baileys API send echoes only a marker), so dropping the placeholder would erase
      // the attachment's base64 and leave a bare "📎 Media" bubble until the next refetch.
      //
      // An engine that cannot read the sent id back answers '', which as a key would fold every such
      // send into one bubble. The row keeps a unique local id instead, without the temp_ prefix: the
      // gateway did store it, so it counts toward the next page's offset like any other DB row.
      const sendKey = messagesQueryKey(selectedSessionId, activeChat.id);
      const reconciled: ChatMessageView = {
        ...tempMessage,
        id: result.messageId || tempId.replace(/^temp_/, 'sent_'),
        waMessageId: result.messageId || undefined,
        // The row sorts and is labelled by this; merged into an echo that came first, it would otherwise fall back to
        // the browser clock in createdAt, which stays the placeholder's (the media viewer finds the row by it).
        timestamp: result.timestamp,
        status: 'sent',
      };
      upsertCachedMessage(queryClient, sendKey, reconciled, { dropId: tempId });
      onSendConfirmed?.(tempId, reconciled.waMessageId ?? reconciled.id);

      // Update sidebar chat list (move active chat to the top with the new snippet)
      // Named by the type the bubble uses, not the MIME major type: a PDF is a document, not "application".
      const snippet = currentAttachment ? typeLabel(messageTypeFromMime(currentAttachment.mimetype)) : textToSend;
      const sentAt = Math.floor(Date.now() / 1000);
      onSent(selectedSessionId, activeChat.id, snippet, sentAt);
    } catch (err) {
      const uncertain = isUncertainSendOutcome(err);
      if (uncertain) {
        showWarningToast(t('chats.errors.sendUncertainTitle'), t('chats.errors.sendUncertain'));
      } else {
        showErrorToast(t('chats.errors.send'), err instanceof Error ? err.message : undefined);
      }
      // An unsettled outcome stays pending: the message may have gone out.
      if (!uncertain) updateMessage(selectedSessionId, activeChat.id, tempId, { status: 'failed' });
      // The file goes back to the slot it was sent from, unless a pick, a removal or a move to another chat came since.
      // Same thread, field as the send left it: text typed during the upload must not become this file's caption.
      if (
        currentAttachment &&
        attachmentReadSeq.current === clearedSeq &&
        activeThreadKeyRef.current === threadKey &&
        currentInputRef.current === (attachmentIsAudio ? messageInput : '')
      ) {
        setAttachment({
          ...currentAttachment,
          givenBack: uncertain ? true : undefined,
          retry: shouldRetainRetryKey(err)
            ? {
                text: !attachmentIsAudio && !textToSend ? '' : messageInput,
                quotedMessageId: currentQuotedId,
                key: idempotencyKey,
              }
            : undefined,
        });
        if (currentAttachment.mimetype.startsWith('image/')) setPreviewUrl(URL.createObjectURL(currentAttachment.file));
        if (currentReplyingTo) setReplyingTo(prev => prev ?? currentReplyingTo);
      }
      // The field was emptied as Send was pressed (text next to audio was left in it).
      if (textToSend && !attachmentIsAudio) {
        const sameEmptyThread = activeThreadKeyRef.current === threadKey && currentInputRef.current === '';
        if (closedAtSend && sameEmptyThread) {
          setSlashClosedFor(messageInput);
        }
        if (currentReplyingTo && !currentAttachment && sameEmptyThread) {
          setReplyingTo(prev => prev ?? currentReplyingTo);
        }
        const retryKey = currentAttachment || !shouldRetainRetryKey(err) ? undefined : idempotencyKey;
        if (retryKey && !composerHandleRef && onSendFailed && sameEmptyThread) {
          activeRetryKeysRef.current.set(threadKey, {
            text: messageInput,
            quotedMessageId: currentQuotedId,
            key: retryKey,
          });
        }
        onSendFailed?.(selectedSessionId, activeChat.id, messageInput, retryKey, currentQuotedId);
      }
    } finally {
      sendingThreadsRef.current.delete(threadKey);
      settled();
      setSendingByThread(prev => {
        const nextCount = (prev[threadKey] ?? 0) - 1;
        if (nextCount > 0) return { ...prev, [threadKey]: nextCount };
        const next = { ...prev };
        delete next[threadKey];
        return next;
      });
    }
  };

  // Enter sends. Shift+Enter breaks the line. While the template picker is open, Escape only dismisses it.
  // Arrow keys move the highlight; Tab does not select, so it can leave the field. A key something else took (the
  // Escape that closed the emoji panel) is left alone.
  const handleComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingKey(event.nativeEvent) || event.defaultPrevented) return;
    if (slashOpen && event.key === 'Escape') {
      event.preventDefault();
      setSlashClosedFor(messageInput);
      return;
    }
    if (slashListed && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = (slashIndex + step + slashMatches.length) % slashMatches.length;
      setSlashHighlight(next);
      // The list is taller than its box: the row the keys moved to is brought into it.
      document.getElementById(slashOptionId(next))?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      // A key held down repeats: its first press may have inserted a template, which the repeat would send.
      if (!event.repeat) void handleSend();
    }
  };

  const slashStatus = templatesLoading
    ? t('chats.slash.loading')
    : templatesFailed
      ? t('chats.slash.loadError')
      : slashMatches.length === 0
        ? t('chats.slash.empty')
        : '';
  const cannedStatus = templatesLoading
    ? t('common.loading')
    : templatesFailed
      ? t('chats.slash.loadError')
      : templates.length === 0
        ? t('templates.empty.title')
        : cannedReplies.length === 0
          ? t('chats.slash.empty')
          : '';

  return (
    <>
      {/* Composer extras: the attachment, emoji and reply panels stack above the input bar. */}
      {attachment && (
        <div className="composer-banner attachment-preview-banner">
          {previewUrl ? (
            <img src={previewUrl} alt={attachment.filename} className="preview-thumbnail" />
          ) : (
            <div className="preview-file-icon">📎</div>
          )}
          <div className="preview-file-info">
            <span className="preview-filename">{attachment.filename}</span>
            <span className="preview-filesize">({(attachment.file.size / 1024).toFixed(1)} KB)</span>
          </div>
          <button
            className="btn-banner-close btn-remove-attachment"
            {...press}
            onClick={() => {
              handleRemoveAttachment();
              focusField();
            }}
            aria-label={t('messageTester.removeFile')}
          >
            <X size={18} />
          </button>
        </div>
      )}

      {showEmojiPicker && (
        // No role="menu" here: these are plain buttons with no menuitem roles, no roving focus and
        // no arrow-key navigation, so claiming the role would promise a keyboard contract the panel
        // does not keep. Escape is handled on document instead, see the effect above.
        <div className="composer-banner chats-emoji-picker">
          <div className="emoji-grid">
            {popularEmojis.map(emoji => (
              <button
                key={emoji}
                type="button"
                className="emoji-btn"
                {...press}
                onClick={() => handleEmojiClick(emoji)}
              >
                {emoji}
              </button>
            ))}
          </div>
        </div>
      )}

      {replyingTo && (
        <div className="composer-banner replying-preview-banner">
          <div className="replying-preview-content">
            <div className="replying-to-title">
              {t('chats.replyingTo', {
                name: replyingTo.direction === 'outgoing' ? t('chats.you') : chatTitle(activeChat),
              })}
            </div>
            <div className="replying-to-body">
              {replyingTo.type !== 'text' ? typeLabel(replyingTo.type) : replyingTo.body}
            </div>
          </div>
          <button
            className="btn-banner-close btn-close-reply"
            {...press}
            onClick={() => {
              setReplyingTo(null);
              focusField();
            }}
            aria-label={t('common.close')}
          >
            <X size={18} />
          </button>
        </div>
      )}

      {cannedRepliesOpen && (
        <div className="composer-banner slash-template-picker" role="group" aria-label={t('chats.slash.title')}>
          <div className="slash-template-head">
            <div className="chat-search-input">
              <Search size={18} />
              <input
                type="text"
                placeholder={t('common.search')}
                aria-label={t('common.search')}
                value={cannedReplySearch}
                onChange={e => setCannedReplySearch(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn-banner-close"
              {...press}
              onClick={() => {
                setShowCannedReplies(false);
                focusField();
              }}
              aria-label={t('chats.slash.close')}
            >
              <X size={18} />
            </button>
          </div>
          <span className={cannedStatus ? 'slash-template-empty' : undefined} role="status">
            {cannedStatus}
          </span>
          <div className="slash-template-list">
            {cannedReplies.map(template => (
              <button
                key={template.id}
                type="button"
                className="slash-template-item"
                {...press}
                onClick={() => {
                  insertSlashTemplate(template);
                  setShowCannedReplies(false);
                }}
              >
                <span className="slash-template-name">{template.name}</span>
                <span className="slash-template-preview">{renderTemplateText(template)}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* `/name` shortcuts: the highlighted template is inserted, then sent like any other message. A press in the
          panel leaves focus in the field, which the panel closes without. */}
      {slashOpen && (
        <div className="composer-banner slash-template-picker" onMouseDown={event => event.preventDefault()}>
          <div className="slash-template-head">
            {slashListed && (
              <span className="slash-template-hint" id={`${slashListId}-hint`}>
                {t('chats.slash.hint')}
              </span>
            )}
            <span className={slashStatus ? 'slash-template-empty' : undefined} role="status">
              {slashStatus}
            </span>
            <button
              type="button"
              className="btn-banner-close btn-close-slash"
              onClick={() => setSlashClosedFor(messageInput)}
              aria-label={t('chats.slash.close')}
            >
              <X size={18} />
            </button>
          </div>
          {slashListed && (
            <div className="slash-template-list" id={slashListId} role="listbox" aria-label={t('chats.slash.title')}>
              {slashMatches.map((template, index) => (
                <div
                  key={template.id}
                  id={slashOptionId(index)}
                  role="option"
                  aria-selected={index === slashIndex}
                  className={`slash-template-item${index === slashIndex ? ' active' : ''}`}
                  // Not on entering the row: a list the arrow keys scroll puts another row under a pointer at rest.
                  onMouseMove={() => setSlashHighlight(index)}
                  onMouseDown={event => {
                    if (event.button === 0) insertSlashTemplate(template);
                  }}
                >
                  <span className="slash-template-name">/{normalizeTemplateName(template.name)}</span>
                  <span className="slash-template-preview">{renderTemplateText(template)}</span>
                </div>
              ))}
            </div>
          )}
          {slashFound.length > SLASH_ROWS && <div className="slash-template-more">{t('chats.slash.more')}</div>}
        </div>
      )}

      {/* Message input bar */}
      <footer className="room-input-footer">
        <form onSubmit={handleSend} className="input-form">
          <input type="file" ref={fileInputRef} onChange={handleFileChange} style={{ display: 'none' }} />

          <button
            type="button"
            onClick={triggerFileSelect}
            disabled={!canWrite || sending}
            className="btn-input-accessory"
            title={t('chats.attachTitle')}
            aria-label={t('chats.attachTitle')}
          >
            <Plus size={24} />
          </button>

          {/* The text field and the toggles of the two panels share one pill, as in WhatsApp. */}
          <div className="message-input-pill">
            <textarea
              rows={1}
              role={slashListed ? 'combobox' : undefined}
              aria-expanded={slashListed ? true : undefined}
              aria-controls={slashListed ? slashListId : undefined}
              aria-activedescendant={slashListed ? slashOptionId(slashIndex) : undefined}
              aria-autocomplete={slashListed ? 'list' : undefined}
              aria-describedby={slashListed ? `${slashListId}-hint` : undefined}
              placeholder={
                canWrite
                  ? attachment && !attachmentIsAudio
                    ? t('chats.captionPlaceholder')
                    : !attachment && templates.length > 0
                      ? t('chats.slash.placeholder')
                      : t('chats.messagePlaceholder')
                  : t('chats.noPermission')
              }
              value={messageInput}
              onChange={e => setMessageInput(e.target.value)}
              onKeyDown={handleComposerKeyDown}
              onFocus={() => setFieldFocused(true)}
              onBlur={() => setFieldFocused(false)}
              // Never disabled by a send: it holds focus through it, and handleSend refuses a second send meanwhile.
              disabled={!canWrite}
              ref={textInputRef}
              className="message-text-input"
              autoComplete="off"
            />
            {canUseTemplates && (
              <button
                type="button"
                onClick={() => {
                  setShowEmojiPicker(false);
                  setCannedReplySearch('');
                  setShowCannedReplies(!showCannedReplies);
                }}
                disabled={sending}
                className={`btn-input-accessory inside btn-canned-replies ${showCannedReplies ? 'active' : ''}`}
                title={t('chats.slash.title')}
                aria-label={t('chats.slash.title')}
                aria-expanded={showCannedReplies}
              >
                <Zap size={20} />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setShowCannedReplies(false);
                setShowEmojiPicker(!showEmojiPicker);
              }}
              disabled={!canWrite || sending}
              className={`btn-input-accessory inside ${showEmojiPicker ? 'active' : ''}`}
              title={t('chats.emojiTitle')}
              aria-label={t('chats.emojiTitle')}
              aria-expanded={showEmojiPicker}
            >
              <Smile size={22} />
            </button>
          </div>

          <button
            type="submit"
            disabled={!canWrite || (!messageInput.trim() && !attachment) || sending || textTooLong || templateUnfilled}
            {...press}
            className="btn-send-message"
            aria-label={t('chats.send')}
            title={t('chats.send')}
          >
            {sending ? <Loader2 className="animate-spin" size={22} /> : <Send size={20} strokeWidth={2.25} />}
          </button>
        </form>
        {/* Kept mounted, unstyled while empty: a live region inserted with its text is often not announced. */}
        <span className={textTooLong || placeholderLeft ? 'input-hint' : undefined} role="status">
          {textTooLong
            ? t('common.fieldTooLong', { max: textMax, count: textLength })
            : placeholderLeft
              ? t('chats.slash.needsVars')
              : ''}
        </span>
      </footer>
    </>
  );
}

export default ChatComposer;
