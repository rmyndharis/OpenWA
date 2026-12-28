import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { messageApi, sessionApi } from '../services/api';
import { applyOwnReaction, patchMatchingMessage, toggleOwnReaction, type ChatMessageView } from '../utils/chatMessages';
import { isUncertainSendOutcome, mintIdempotencyKey, shouldRetainRetryKey } from '../utils/composerSend';
import { useToastActions } from './useToast';
import { messagesQueryKey, updateCachedMessages } from './useChatMessages';

const MAX_BUTTON_RETRY_KEYS = 200;
const MAX_TRACKED_BUTTON_PROMPTS = 500;

export interface ButtonPromptState {
  loadingId?: string;
  done?: boolean;
  selectedId?: string;
}

const EMPTY_BUTTON_PROMPTS: Record<string, ButtonPromptState> = {};

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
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
        updateCachedMessages(queryClient, key, old => {
          const patched = patchMatchingMessage(old, msgId, patchReaction);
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

  // The cached thread is not read again while it is open or soon after, so its row says that the file is there.
  const handleStoreMedia = useCallback(
    async (messageId: string) => {
      const chatId = activeChatId ?? '';
      const media = await sessionApi.storeMessageMedia(selectedSessionId, chatId, messageId);
      updateCachedMessages(queryClient, messagesQueryKey(selectedSessionId, chatId), list =>
        patchMatchingMessage(list, messageId, m =>
          m.metadata?.media?.omitted
            ? { ...m, metadata: { ...m.metadata, media: { ...media, omitted: true, stored: true } } }
            : m,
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
    buttonPromptState,
    getButtonPromptState,
  };
}
