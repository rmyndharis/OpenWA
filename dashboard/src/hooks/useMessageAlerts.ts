import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useToastActions } from './useToast';
import {
  MESSAGE_ALERTS_KEY,
  alertTag,
  attendedLockName,
  claimAlert,
  holdLock,
  isLockHeld,
  messageAlertsEnabledKey,
  nextMessageAlertsState,
  notificationSupport,
  persistMessageAlertsState,
  playAlertTone,
  primeAlertTone,
  readMessageAlertsState,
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
  /** Whether alerts are on for a session, as the bell last set it. */
  isEnabled: (sessionId: string) => boolean;
  /** The header button's press: turns alerts on or off for the session the page is showing (and asks for notification permission when turning on). */
  toggle: () => void;
  /** Plays the tone and shows the notification, once per message, when that message's session is on. */
  alert: (message: MessageAlert) => void;
  /** Closes the notification of a message deleted for everyone; `messageIds` are the ids its deletion names. */
  withdraw: (sessionId: string, messageIds: readonly (string | undefined)[]) => void;
}

// How many announced messages are remembered, so that a frame delivered twice alerts once.
const SEEN_MAX = 500;
// How many shown notifications are kept, so that a message deleted soon after can take its notification back.
const SHOWN_MAX = 50;

const messageKey = (sessionId: string, messageId: string) => `${sessionId}\u0000${messageId}`;

/**
 * New-message alerts for the Chats page, per session. `sessionId` is the session on screen and `openChatId` the chat
 * open in it. `onOpen` opens a chat from its notification's click; it is not called once the page is gone, so a click
 * then only brings the window forward.
 */
export function useMessageAlerts(
  sessionId: string,
  openChatId: string | undefined,
  onOpen: (sessionId: string, chatId: string, messageId: string) => void,
): MessageAlerts {
  const { t } = useTranslation();
  const { info, warning } = useToastActions();
  const [state, setState] = useState<Set<string>>(readMessageAlertsState);
  const stateRef = useRef(state);
  const sessionIdRef = useRef(sessionId);
  const seen = useRef(new Set<string>());
  const shown = useRef(new Map<string, Notification>());
  const onOpenRef = useRef<typeof onOpen | null>(onOpen);
  useLayoutEffect(() => {
    stateRef.current = state;
    sessionIdRef.current = sessionId;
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
      if (e.key === MESSAGE_ALERTS_KEY || e.key === null) {
        const next = readMessageAlertsState();
        stateRef.current = next;
        setState(next);
      }
    };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, []);

  // While the open chat is on screen with the focus, this tab holds it as a lock, so another tab of this browser
  // does not alert for a message being read here.
  useEffect(() => {
    if (!sessionId || !openChatId) return;
    const name = attendedLockName(sessionId, openChatId);
    let release: (() => void) | null = null;
    const follow = (e?: Event) => {
      const attended = e?.type !== 'blur' && document.visibilityState === 'visible' && document.hasFocus();
      if (attended && !release) release = holdLock(name);
      else if (!attended && release) {
        release();
        release = null;
      }
    };
    follow();
    window.addEventListener('focus', follow);
    window.addEventListener('blur', follow);
    document.addEventListener('visibilitychange', follow);
    return () => {
      window.removeEventListener('focus', follow);
      window.removeEventListener('blur', follow);
      document.removeEventListener('visibilitychange', follow);
      release?.();
    };
  }, [sessionId, openChatId]);

  const isEnabled = useCallback((id: string) => stateRef.current.has(id), []);
  const enabled = state.has(sessionId);
  const enabledKey = messageAlertsEnabledKey(state);

  // Permission is asked for only here, from the press: a browser refuses, or holds against the site, a request the
  // person did not start. A page over plain http on a LAN or VPN address, a browser that cannot show notifications,
  // or a site they are blocked for, keeps the tone (Web Audio needs no secure context), and the press says why
  // nothing will be shown, once. Over plain http nothing is asked for: the browser would only refuse.
  const toggle = useCallback(() => {
    const currentId = sessionIdRef.current;
    if (!currentId) return;
    const nextOn = !stateRef.current.has(currentId);
    const next = nextMessageAlertsState(stateRef.current, currentId, nextOn);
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
    if (!stateRef.current.has(messageSessionId)) return;
    // A message whose id could not be read has no key to tell a repeat or another tab's copy by, so it is not held to one.
    const key = messageId ? messageKey(messageSessionId, messageId) : '';
    if (key) {
      if (seen.current.has(key)) return;
      seen.current.add(key);
      if (seen.current.size > SEEN_MAX) seen.current.delete(seen.current.values().next().value as string);
    }
    void (async () => {
      if (await isLockHeld(attendedLockName(messageSessionId, chatId))) return;
      if (key && !(await claimAlert(`openwa-message-alert:${key}`))) return;
      if (!stateRef.current.has(messageSessionId)) return;
      playAlertTone();
      if (notificationSupport() !== 'granted') return;
      try {
        const notice = new window.Notification(title, { body, tag: alertTag(messageSessionId, chatId), dir: 'auto' });
        notice.onclick = () => {
          window.focus();
          notice.close();
          onOpenRef.current?.(messageSessionId, chatId, messageId);
        };
        if (key) {
          shown.current.set(key, notice);
          if (shown.current.size > SHOWN_MAX) shown.current.delete(shown.current.keys().next().value as string);
        }
      } catch {
        // Chrome on Android shows notifications only through a service worker, which the dashboard has not.
      }
    })();
  }, []);

  const withdraw = useCallback((messageSessionId: string, messageIds: readonly (string | undefined)[]) => {
    for (const id of messageIds) {
      if (!id) continue;
      const key = messageKey(messageSessionId, id);
      shown.current.get(key)?.close();
      shown.current.delete(key);
    }
  }, []);

  return { enabled, enabledKey, isEnabled, toggle, alert, withdraw };
}
