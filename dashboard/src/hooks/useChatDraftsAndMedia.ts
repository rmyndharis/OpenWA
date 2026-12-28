import { useState, useEffect, useCallback, useRef, useMemo, useLayoutEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { Chat } from '../services/api';
import { getMediaSrc, type ChatMessageView } from '../utils/chatMessages';
import type { ChatComposerHandle, PendingRetryKey, StagedAttachment } from '../components/chats/ChatComposer';
import type { LightboxItem } from '../components/chats/MediaLightbox';
import { readKey } from './useChatsSessionList';

/** `drafts` with `text` as the draft of the thread `key`, or with none for it when the text is empty. */
function withDraft(drafts: Record<string, string>, key: string, text: string): Record<string, string> {
  if ((drafts[key] ?? '') === text) return drafts;
  const next = { ...drafts };
  if (text === '') delete next[key];
  else next[key] = text;
  return next;
}

// The image the media viewer shows: its key in the thread, and when its row was made (see `lightbox` below).
type ViewedImage = { key: string; createdAt: string };
const viewedImage = (m: ChatMessageView): ViewedImage => ({ key: m.waMessageId ?? m.id, createdAt: m.createdAt });

interface UseChatDraftsAndMediaParams {
  selectedSessionId: string;
  activeChat: Chat | null;
  messages: ChatMessageView[];
}

export function useChatDraftsAndMedia({ selectedSessionId, activeChat, messages }: UseChatDraftsAndMediaParams) {
  const { t } = useTranslation();

  // The list time follows WhatsApp's ladder: the clock for today, "Yesterday",
  // the weekday within the last week, else a short date.
  const formatChatTime = useCallback(
    (timestamp?: number) => {
      if (!timestamp) return '';
      const date = new Date(timestamp * 1000);
      const today = new Date();
      if (date.toDateString() === today.toDateString()) {
        return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      }
      const yesterday = new Date(today);
      yesterday.setDate(yesterday.getDate() - 1);
      if (date.toDateString() === yesterday.toDateString()) {
        return t('chats.yesterday');
      }
      const weekAgo = new Date(today);
      weekAgo.setHours(0, 0, 0, 0);
      weekAgo.setDate(weekAgo.getDate() - 6);
      if (date >= weekAgo) {
        return date.toLocaleDateString([], { weekday: 'long' });
      }
      return date.toLocaleDateString([], {
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        ...(date.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
      });
    },
    [t],
  );
  // The media viewer holds the message it shows by the key the thread merges by (waMessageId ?? id, kept when a refetch
  // swaps a live row for its stored one), never by list position: the image list is rebuilt from the live thread. An
  // image still being sent is held under its placeholder's temp_ id, and ChatComposer reports the real key once the
  // send is confirmed (an echo of the send can restamp the row's createdAt before the page draws it). A viewer
  // opened on the placeholder after that report finds the confirmed row by the placeholder's createdAt, which the
  // composer spreads into it.
  const [lightbox, setLightbox] = useState<ViewedImage | null>(null);

  const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(null);
  // The staged attachment lives here so it survives closing and reopening the room: ChatComposer unmounts when the room
  // closes, which would silently discard a picked file. It is dropped when a DIFFERENT chat is opened (see the effect
  // below): a file that follows the user into another conversation can be sent to the wrong recipient.
  const [attachment, setAttachment] = useState<StagedAttachment | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  // Revoke the object URL created for an image-attachment preview once it is replaced or cleared.
  // The cleanup runs with the previous value on every change, so this single effect covers all
  // paths (new file, remove, send, chat switch); otherwise each preview leaks a blob held for the
  // lifetime of the document. It lives here, not in ChatComposer: revoking on the composer's
  // unmount would hand a reopened room a dead blob URL for an attachment that is still staged.
  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  // Drop a staged attachment and a staged reply when the user moves to a DIFFERENT chat. Closing the
  // room (`activeChat` -> null) deliberately keeps them, so close/reopen is a lossless round trip; only
  // an actual change of conversation clears. A reply carried across would quote the previous chat's
  // message, text and sender included, into the new one. The composer invalidates its in-flight
  // FileReader on the same transition, so a late read cannot re-stage the file against the new chat.
  const lastRoomIdRef = useRef<string | null>(null);
  useEffect(() => {
    const current = activeChat?.id ?? null;
    if (current === null) return;
    const previous = lastRoomIdRef.current;
    lastRoomIdRef.current = current;
    if (previous === null || previous === current) return;
    setAttachment(null);
    setPreviewUrl(null);
    setReplyingTo(null);
  }, [activeChat]);

  // A staged attachment or reply belongs to a chat in the session being left, so it is dropped here
  // rather than carried across: the close/reopen round trip that preserves it is scoped to a
  // single session. Clearing previewUrl runs the revoke effect's cleanup; the composer
  // unmounts with the closed room and invalidates its own in-flight FileReader.
  useEffect(() => {
    setAttachment(null);
    setPreviewUrl(null);
    setReplyingTo(null);
    lastRoomIdRef.current = null;
  }, [selectedSessionId]);

  // Each thread, by session and chat, keeps the text typed into it. Opening another one, in this session or another,
  // puts the composer's text away under the thread it was typed in and brings back the one of the thread opened;
  // closing the room and reopening it changes nothing. A layout effect, so the next room is never drawn with the text of
  // the last one.
  //
  // `chatDrafts` is what the chat list shows of it: the text each thread would open with, under the same session and
  // chat key. Keyed so, a draft is never drawn on the row another session has for the same chat id, and it is still on
  // its own row when its session is selected again; the list is handed the selected session's entries alone. An entry
  // is written when the composer's thread stops being the one open (the room closes, or shows another thread) and when
  // a refused send gives a thread its text back. The entry of the thread that is open is left as it was: its row shows
  // the last message, as WhatsApp does, and every way out of the room writes the entry again, so typing costs no state
  // update.
  const draftsRef = useRef(new Map<string, string>());
  const retryKeysRef = useRef(new Map<string, PendingRetryKey>());
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);
  const draftKeyRef = useRef<string | null>(null);
  // Where a thread went on under another id (see moveThread), until it is opened again under the first.
  const movedKeysRef = useRef(new Map<string, string>());
  const [chatDrafts, setChatDrafts] = useState<Record<string, string>>({});
  // By the same key, what a template left in the field of a thread (see ChatComposer).
  const [insertedDrafts, setInsertedDrafts] = useState<Record<string, string>>({});
  const openChatId = activeChat?.id;
  useLayoutEffect(() => {
    const previous = draftKeyRef.current;
    if (openChatId === undefined) {
      // A closed room keeps the field's text for the thread last open, whichever session is selected by now.
      if (previous !== null) {
        const prevText = draftsRef.current.get(previous) ?? '';
        setChatDrafts(drafts => withDraft(drafts, previous, prevText));
      }
      return;
    }
    const key = readKey(selectedSessionId, openChatId);
    if (previous === key) return;
    draftKeyRef.current = key;
    movedKeysRef.current.delete(key);
    if (previous !== null) {
      const prevText = draftsRef.current.get(previous) ?? '';
      setChatDrafts(drafts => withDraft(drafts, previous, prevText));
    }
  }, [selectedSessionId, openChatId]);

  // The selected session's drafts, by chat id, as the list reads them.
  const sessionDrafts = useMemo(() => {
    const prefix = readKey(selectedSessionId, '');
    const drafts: Record<string, string> = {};
    for (const [key, text] of Object.entries(chatDrafts)) {
      if (key.startsWith(prefix)) drafts[key.slice(prefix.length)] = text;
    }
    return drafts;
  }, [chatDrafts, selectedSessionId]);

  // The open chat goes on under another id of the same contact: what was typed and staged in it goes along, and so does
  // the text of a send still out.
  const moveThread = useCallback(
    (from: string, to: string) => {
      const left = readKey(selectedSessionId, from);
      const key = readKey(selectedSessionId, to);
      movedKeysRef.current.set(left, key);
      lastRoomIdRef.current = to;
      const text = draftsRef.current.get(left);
      if (!text) return;
      const retry = retryKeysRef.current.get(left);
      draftsRef.current.delete(left);
      draftsRef.current.set(key, text);
      if (retry) retryKeysRef.current.set(key, retry);
      setInsertedDrafts(inserted => (left in inserted ? { ...inserted, [key]: inserted[left] } : inserted));
    },
    [selectedSessionId],
  );

  // A refused send gives back the text it took from the field, as the draft of its thread, unless something was typed
  // there since: its failed bubble lasts only until the thread is read again, and then the text was nowhere.
  const restoreRefusedDraft = useCallback(
    (sessionId: string, chatId: string, text: string, idempotencyKey?: string, quotedMessageId?: string) => {
      const sentFrom = readKey(sessionId, chatId);
      const key = movedKeysRef.current.get(sentFrom) ?? sentFrom;
      if (composerHandleRef.current?.restoreDraftIfEmpty(key, text, idempotencyKey, quotedMessageId)) return;
      if (!draftsRef.current.get(key)) {
        draftsRef.current.set(key, text);
        if (idempotencyKey) {
          retryKeysRef.current.set(key, { text, quotedMessageId, key: idempotencyKey });
        }
        setChatDrafts(drafts => withDraft(drafts, key, text));
      }
    },
    [],
  );

  // Image and sticker media items for the lightbox, in render order (an archived sticker opens in its own viewer
  // too, see ArchivedMediaPreview). `getMediaSrc` reconstructs a usable src
  // from either a base64 payload or a URL: the ChatMessageView shape stores both in `data`.
  const imageMessages = useMemo(
    () =>
      messages.filter(
        m =>
          !m.metadata?.hdCopyOf &&
          (m.type === 'image' || m.type === 'sticker') &&
          Boolean(getMediaSrc(m.metadata?.media)),
      ),
    [messages],
  );
  const imageMedia = useMemo<LightboxItem[]>(
    () =>
      imageMessages.map(m => ({
        id: m.id,
        url: getMediaSrc(m.metadata?.media),
        alt: m.body || m.metadata?.media?.filename || '',
        filename: m.metadata?.media?.filename,
        senderName: undefined,
        timestamp: formatChatTime(m.timestamp || Math.floor(new Date(m.createdAt).getTime() / 1000)),
      })),
    [imageMessages, formatChatTime],
  );
  const lightboxIndex =
    lightbox === null
      ? -1
      : imageMessages.findIndex(
          m =>
            (m.waMessageId ?? m.id) === lightbox.key ||
            (lightbox.key.startsWith('temp_') && m.direction === 'outgoing' && m.createdAt === lightbox.createdAt),
        );
  // An image that left the thread (deleted for everyone, its payload dropped) closes the viewer for good: a key kept
  // would open it again by itself once the image came back. A confirmed send moves the viewer to the row's real key.
  useEffect(() => {
    if (lightbox === null) return;
    const shown = lightboxIndex < 0 ? null : viewedImage(imageMessages[lightboxIndex]);
    if (shown?.key !== lightbox.key) setLightbox(shown);
  }, [lightbox, lightboxIndex, imageMessages]);

  const handleOpenImage = useCallback(
    (messageId: string) => {
      const opened = imageMessages.find(m => m.id === messageId);
      if (opened) setLightbox(viewedImage(opened));
    },
    [imageMessages],
  );
  const handleSendConfirmed = useCallback((tempId: string, key: string) => {
    setLightbox(v => (v?.key === tempId ? { ...v, key } : v));
  }, []);
  const handleNavigateLightbox = useCallback(
    (i: number) => {
      const shown = imageMessages[i];
      if (shown) setLightbox(viewedImage(shown));
    },
    [imageMessages],
  );
  const handleCloseLightbox = useCallback(() => setLightbox(null), []);

  return {
    replyingTo,
    setReplyingTo,
    attachment,
    setAttachment,
    previewUrl,
    setPreviewUrl,
    draftsRef,
    retryKeysRef,
    insertedDrafts,
    setInsertedDrafts,
    composerHandleRef,
    chatDrafts,
    sessionDrafts,
    moveThread,
    restoreRefusedDraft,
    imageMedia,
    lightboxIndex,
    handleOpenImage,
    handleSendConfirmed,
    handleNavigateLightbox,
    handleCloseLightbox,
    formatChatTime,
  };
}
