import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useToastActions } from './useToast';
import {
  MESSAGE_ALERTS_KEY,
  alertTag,
  claimAlert,
  isMessageAlertsEnabled,
  messageAlertsEnabledKey,
  nextMessageAlertsState,
  notificationSupport,
  persistMessageAlertsState,
  playAlertTone,
  primeAlertTone,
  readMessageAlertsState,
  type MessageAlertsState,
} from '../utils/messageAlerts';

/** One message to announce, already judged by `shouldAlert`. */
export interface MessageAlert {
  sessionId: string;
  messageId: string;
  chatId: string;
  title: string;
  body: string;
}

export interface MessageAlerts {
  /** Whether alerts are on for the session the page is showing. */
  enabled: boolean;
  /** A stable key of every session that is on, so the page can follow a change. */
  enabledKey: string;
  /** The header button's press: turns alerts on or off for the session the page is showing (and asks for notification permission when turning on). */
  toggle: () => void;
  /** Plays the tone and shows the notification, once per message, when that message's session is on. */
  alert: (message: MessageAlert) => void;
}

// How many announced messages are remembered, so that a frame delivered twice alerts once.
const SEEN_MAX = 500;

/**
 * New-message alerts for the Chats page, per session. `sessionId` is the session on screen; `sessionIds` are the
 * sessions the page can see, used when a previous global on flag is written into a list. `onOpen` opens a chat from
 * its notification's click; it is not called once the page is gone, so a click then only brings the window forward.
 */
export function useMessageAlerts(
  sessionId: string,
  onOpen: (sessionId: string, chatId: string) => void,
  sessionIds: string = '',
): MessageAlerts {
  const { t } = useTranslation();
  const { info, warning } = useToastActions();
  const [state, setState] = useState<MessageAlertsState>(readMessageAlertsState);
  const stateRef = useRef(state);
  const sessionIdRef = useRef(sessionId);
  const sessionIdsRef = useRef(sessionIds);
  const seen = useRef(new Set<string>());
  const onOpenRef = useRef<typeof onOpen | null>(onOpen);
  useLayoutEffect(() => {
    stateRef.current = state;
    sessionIdRef.current = sessionId;
    sessionIdsRef.current = sessionIds;
    onOpenRef.current = onOpen;
  });
  useEffect(
    () => () => {
      onOpenRef.current = null;
    },
    [],
  );

  // Turned on or off in another tab of this browser: this one follows.
  useEffect(() => {
    const follow = (e: StorageEvent) => {
      if (e.key === MESSAGE_ALERTS_KEY || e.key === null) setState(readMessageAlertsState());
    };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, []);

  const enabled = isMessageAlertsEnabled(sessionId, state);
  const enabledKey = messageAlertsEnabledKey(state);

  // Permission is asked for only here, from the press: a browser refuses, or holds against the site, a request the
  // person did not start. A page over plain http on a LAN or VPN address, a browser that cannot show notifications,
  // or a site they are blocked for, keeps the tone (Web Audio needs no secure context), and the press says why
  // nothing will be shown, once. Over plain http nothing is asked for: the browser would only refuse.
  const toggle = useCallback(() => {
    const currentId = sessionIdRef.current;
    if (!currentId) return;
    const nextOn = !isMessageAlertsEnabled(currentId, stateRef.current);
    const next = nextMessageAlertsState(
      stateRef.current,
      currentId,
      nextOn,
      sessionIdsRef.current ? sessionIdsRef.current.split(',') : [],
    );
    stateRef.current = next;
    setState(next);
    persistMessageAlertsState(next);
    if (!nextOn) return;
    primeAlertTone();
    const support = notificationSupport();
    if (support === 'insecure') {
      info(t('chats.alerts.insecure'));
      return;
    }
    if (support === 'unsupported') {
      info(t('chats.alerts.unsupported'));
      return;
    }
    if (support === 'denied') {
      warning(t('chats.alerts.blocked'));
      return;
    }
    if (support === 'granted') return;
    window.Notification.requestPermission().then(
      permission => {
        if (permission === 'denied') warning(t('chats.alerts.blocked'));
      },
      () => undefined,
    );
  }, [info, warning, t]);

  const alert = useCallback(({ sessionId: messageSessionId, messageId, chatId, title, body }: MessageAlert) => {
    if (!isMessageAlertsEnabled(messageSessionId, stateRef.current)) return;
    const key = `${messageSessionId}\u0000${messageId}`;
    if (seen.current.has(key)) return;
    seen.current.add(key);
    if (seen.current.size > SEEN_MAX) seen.current.delete(seen.current.values().next().value as string);
    void claimAlert(`openwa-message-alert:${key}`).then(claimed => {
      if (!claimed || !isMessageAlertsEnabled(messageSessionId, stateRef.current)) return;
      playAlertTone();
      if (notificationSupport() !== 'granted') return;
      try {
        const notice = new window.Notification(title, { body, tag: alertTag(messageSessionId, chatId), dir: 'auto' });
        notice.onclick = () => {
          window.focus();
          notice.close();
          onOpenRef.current?.(messageSessionId, chatId);
        };
      } catch {
        // Chrome on Android shows notifications only through a service worker, which the dashboard has not.
      }
    });
  }, []);

  return { enabled, enabledKey, toggle, alert };
}
