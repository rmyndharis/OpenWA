import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { messageApi, sessionApi } from '../services/api';
import {
  applyOwnReaction,
  byRowOf,
  patchMatchingMessage,
  toggleOwnReaction,
  type ChatMessageView,
} from '../utils/chatMessages';
import { isUncertainSendOutcome, mintIdempotencyKey, shouldRetainRetryKey } from '../utils/composerSend';
import { useToastActions } from './useToast';
import { flattenMessagePages, messagesQueryKey, updateCachedMessages, type MessagesData } from './useChatMessages';

const MAX_BUTTON_RETRY_KEYS = 200;
const MAX_TRACKED_BUTTON_PROMPTS = 500;
const MAX_TRACKED_MEDIA_FETCHES = 500;

export interface ButtonPromptState {
  loadingId?: string;
  done?: boolean;
  selectedId?: string;
}

const EMPTY_BUTTON_PROMPTS: Record<string, ButtonPromptState> = {};

/** Why the gateway could not fetch a file from WhatsApp. Asking again can only change `later`. */
export interface MediaRefusal {
  reason: 'gone' | 'tooLarge' | 'setting' | 'unknown' | 'unavailable' | 'later';
  /** The gateway setting that refuses the file. */
  setting?: string;
}

/** What the presses on the button of a file the message list left out came to. */
export interface MediaFetchState {
  /** The press under way, or why it got no file. `unavailable` is all a read-only key learns. */
  status?: 'loading' | 'unavailable' | MediaRefusal;
  /** How often a press found a file its bubble can show. */
  found: number;
}

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * What the presses on left out files came to. Kept by session and chat outside the thread, so that closing a chat
 * forgets neither a fetch that is running nor a refusal, and a picture that a press brought still shows when the chat
 * is opened again or its messages are read anew.
 */
export function useMediaFetches(sessionId: string, chatId: string | undefined) {
  const [fetches, setFetches] = useState<ReadonlyMap<string, MediaFetchState>>(() => new Map());
  const scope = `${sessionId}\u0000${chatId}\u0000`;
  const mediaFetchOf = useCallback((messageId: string) => fetches.get(scope + messageId), [fetches, scope]);
  const noteMediaFetch = useCallback(
    (messageId: string, status?: MediaFetchState['status'], found = false) =>
      setFetches(before => {
        const key = scope + messageId;
        const after = new Map(before);
        const times = (before.get(key)?.found ?? 0) + (found ? 1 : 0);
        setBoundedEntry(after, key, { status, found: times }, MAX_TRACKED_MEDIA_FETCHES);
        return after;
      }),
    [scope],
  );
  return { mediaFetchOf, noteMediaFetch };
}

interface UseChatMessageActionsParams {
  selectedSessionId: string;
  activeChatId: string | undefined;
  selectedSessionPhone: string | null;
}

export function useChatMessageActions({
  selectedSessionId,
  activeChatId,
  selectedSessionPhone,
}: UseChatMessageActionsParams) {
  const { t } = useTranslation();
  const { error: showErrorToast, warning: showWarningToast } = useToastActions();
  const queryClient = useQueryClient();
  const buttonRetryKeysRef = useRef(new Map<string, string>());
  const inFlightButtonPromptsRef = useRef<Map<string, { token: symbol; buttonId: string }>>(new Map());
  const settledButtonPromptsRef = useRef<Map<string, string>>(new Map());
  const [scopedButtonPrompts, setScopedButtonPrompts] = useState<
    ReadonlyMap<string, Record<string, ButtonPromptState>>
  >(() => new Map());
  const selectedSessionIdRef = useRef(selectedSessionId);
  const mountedRef = useRef(true);

  const syncScopedPrompts = useCallback(() => {
    if (!mountedRef.current) return;
    const byScope = new Map<string, Record<string, ButtonPromptState>>();
    const put = (scopedKey: string, state: ButtonPromptState) => {
      const lastSep = scopedKey.lastIndexOf('\u0000');
      if (lastSep <= 0) return;
      const scope = scopedKey.slice(0, lastSep);
      const msgKey = scopedKey.slice(lastSep + 1);
      let bucket = byScope.get(scope);
      if (!bucket) {
        bucket = {};
        byScope.set(scope, bucket);
      }
      bucket[msgKey] = state;
    };
    for (const [scopedKey, selectedId] of settledButtonPromptsRef.current) {
      put(scopedKey, { done: true, selectedId });
    }
    for (const [scopedKey, entry] of inFlightButtonPromptsRef.current) {
      put(scopedKey, { loadingId: entry.buttonId });
    }
    setScopedButtonPrompts(byScope);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
    buttonRetryKeysRef.current.clear();
  }, [selectedSessionId]);

  const handleReactMessage = useCallback(
    async (msg: ChatMessageView, emoji: string) => {
      if (!selectedSessionId || !activeChatId) return;
      const sessionId = selectedSessionId;
      const chatId = activeChatId;
      const sessionPhone = selectedSessionPhone;

      const msgId = msg.waMessageId || msg.id;
      const emojiToSend = toggleOwnReaction(msg.metadata?.reactions, emoji, sessionPhone);

      try {
        await messageApi.react(sessionId, {
          chatId,
          messageId: msgId,
          emoji: emojiToSend,
        });

        // Deep-merge metadata.reactions so existing media / quotedMessage on metadata survive.
        const key = messagesQueryKey(sessionId, chatId);
        const patchReaction = (m: ChatMessageView): ChatMessageView =>
          m.type === 'revoked'
            ? m
            : {
                ...m,
                metadata: {
                  ...(m.metadata || {}),
                  reactions: applyOwnReaction(m.metadata?.reactions, emojiToSend, sessionPhone),
                },
              };
        const cached = queryClient.getQueryData<MessagesData>(key);
        const isReactedTo = byRowOf(cached ? flattenMessagePages(cached) : [], msgId);
        updateCachedMessages(queryClient, key, old => {
          const patched = patchMatchingMessage(old, isReactedTo, patchReaction);
          return patched === old && msg.id !== msgId ? patchMatchingMessage(old, msg.id, patchReaction) : patched;
        });
      } catch (err) {
        showErrorToast(t('chats.errors.react'), err instanceof Error ? err.message : undefined);
      }
    },
    [selectedSessionId, activeChatId, selectedSessionPhone, queryClient, showErrorToast, t],
  );

  const handleDeleteMessage = useCallback(
    async (msg: ChatMessageView) => {
      if (!selectedSessionId || !activeChatId) return;
      const sessionId = selectedSessionId;
      const chatId = activeChatId;
      const msgId = msg.waMessageId || msg.id;

      if (!window.confirm(t('chats.deleteConfirm'))) return;

      try {
        await messageApi.delete(sessionId, {
          chatId,
          messageId: msgId,
          forEveryone: true,
        });

        const key = messagesQueryKey(sessionId, chatId);
        const patchRevoked = (m: ChatMessageView): ChatMessageView =>
          m.type === 'revoked' && m.body === '' && m.metadata === undefined
            ? m
            : { ...m, body: '', type: 'revoked', metadata: undefined };
        updateCachedMessages(queryClient, key, old => {
          const patched = patchMatchingMessage(old, msgId, patchRevoked);
          return patched === old && msg.id !== msgId ? patchMatchingMessage(old, msg.id, patchRevoked) : patched;
        });
      } catch (err) {
        showErrorToast(t('chats.errors.delete'), err instanceof Error ? err.message : undefined);
      }
    },
    [selectedSessionId, activeChatId, queryClient, showErrorToast, t],
  );

  const handleClickButton = useCallback(
    async (msg: ChatMessageView, button: { id: string; text: string }) => {
      if (!selectedSessionId || !activeChatId) return;
      const sessionId = selectedSessionId;
      const chatId = activeChatId;
      const msgId = msg.waMessageId || msg.id;
      if (!msgId) return;
      const scopedKey = `${sessionId}\u0000${chatId}\u0000${msgId}`;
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
      syncScopedPrompts();

      const retryScope = `${sessionId}\u0000${chatId}\u0000${msgId}\u0000${button.id}`;
      const idempotencyKey = buttonRetryKeysRef.current.get(retryScope) ?? mintIdempotencyKey();
      buttonRetryKeysRef.current.delete(retryScope);
      try {
        await messageApi.clickButton(
          sessionId,
          {
            chatId,
            messageId: msgId,
            buttonId: button.id,
            text: button.text,
          },
          idempotencyKey,
        );
        if (inFlightButtonPromptsRef.current.get(scopedKey)?.token === token) {
          setBoundedEntry(settledButtonPromptsRef.current, scopedKey, button.id, MAX_TRACKED_BUTTON_PROMPTS);
        }
      } catch (err) {
        if (shouldRetainRetryKey(err) && selectedSessionIdRef.current === sessionId) {
          const retryKeys = buttonRetryKeysRef.current;
          if (retryKeys.has(retryScope)) retryKeys.delete(retryScope);
          retryKeys.set(retryScope, idempotencyKey);
          while (retryKeys.size > MAX_BUTTON_RETRY_KEYS) {
            const oldest = retryKeys.keys().next().value;
            if (oldest === undefined) break;
            retryKeys.delete(oldest);
          }
        }
        if (isUncertainSendOutcome(err)) {
          showWarningToast(t('chats.errors.sendUncertainTitle'), t('chats.errors.sendUncertain'));
        } else {
          showErrorToast(t('chats.errors.clickButton'), err instanceof Error ? err.message : undefined);
        }
        throw err;
      } finally {
        if (inFlightButtonPromptsRef.current.get(scopedKey)?.token === token) {
          inFlightButtonPromptsRef.current.delete(scopedKey);
          syncScopedPrompts();
        }
      }
    },
    [selectedSessionId, activeChatId, showErrorToast, showWarningToast, syncScopedPrompts, t],
  );

  const { mediaFetchOf, noteMediaFetch } = useMediaFetches(selectedSessionId, activeChatId);

  // A row known from the chat history alone has neither the name nor the size of its file, which this answers.
  const handleStoreMedia = useCallback(
    async (messageId: string) => {
      const chatId = activeChatId ?? '';
      const media = await sessionApi.storeMessageMedia(selectedSessionId, chatId, messageId);
      updateCachedMessages(queryClient, messagesQueryKey(selectedSessionId, chatId), list =>
        patchMatchingMessage(list, messageId, m =>
          m.metadata?.media?.data ? m : { ...m, metadata: { ...m.metadata, media: { ...media, omitted: true } } },
        ),
      );
      return media;
    },
    [selectedSessionId, activeChatId, queryClient],
  );

  const activeScope = selectedSessionId && activeChatId ? `${selectedSessionId}\u0000${activeChatId}` : '';
  const buttonPromptState = (activeScope ? scopedButtonPrompts.get(activeScope) : undefined) ?? EMPTY_BUTTON_PROMPTS;

  const getButtonPromptState = useCallback(
    (msgKey: string): ButtonPromptState | undefined => buttonPromptState[msgKey],
    [buttonPromptState],
  );

  return {
    handleReactMessage,
    handleDeleteMessage,
    handleClickButton,
    handleStoreMedia,
    mediaFetchOf,
    noteMediaFetch,
    buttonPromptState,
    getButtonPromptState,
  };
}
