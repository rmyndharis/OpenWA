import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { messageApi } from '../services/api';
import { applyOwnReaction, patchMatchingMessage, toggleOwnReaction, type ChatMessageView } from '../utils/chatMessages';
import { isUncertainSendOutcome, mintIdempotencyKey, shouldRetainRetryKey } from '../utils/composerSend';
import { useToastActions } from './useToast';
import { messagesQueryKey, updateCachedMessages } from './useChatMessages';

const MAX_BUTTON_RETRY_KEYS = 200;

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
  const selectedSessionIdRef = useRef(selectedSessionId);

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
      }
    },
    [selectedSessionId, activeChatId, showErrorToast, showWarningToast, t],
  );

  return {
    handleReactMessage,
    handleDeleteMessage,
    handleClickButton,
  };
}
