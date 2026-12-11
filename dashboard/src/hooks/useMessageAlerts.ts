import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useToastActions } from './useToast';
import {
  MESSAGE_ALERTS_KEY,
  alertTag,
  attendedLockName,
  canPlayAlertTone,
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
  // Messages deleted for everyone, so one deleted before its alert went out never goes out.
  const withdrawn = useRef(new Set<string>());
  const shown = useRef(new Map<string, Notification>());
  // The newest message announced in each chat, by notification tag, whichever tab shows it: an older one's notification
  // was replaced by it, and Chromium knows a notification by its tag, so closing the older one would close it.
  const newestByTag = useRef(new Map<string, string>());
  const onOpenRef = useRef<typeof onOpen | null>(onOpen);
  // An alert still waiting (for a chat list, a lock or a claim) when the page is left is dropped.
  const mounted = useRef(true);
  useLayoutEffect(() => {
    stateRef.current = state;
    sessionIdRef.current = sessionId;
    onOpenRef.current = onOpen;
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onOpenRef.current = null;
    };
  }, []);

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

  // A browser lets a page play sound only once it has been used (Safari only from a press itself), so a page with
  // alerts on that no press here turned on (kept from an earlier visit, or turned on in another tab) starts its audio
  // from the first press or key. pointerup, not pointerdown: a touch counts as a use only once it ends.
  const anyOn = state.size > 0;
  useEffect(() => {
    if (!anyOn) return;
    const prime = () => primeAlertTone();
    const options = { capture: true, passive: true };
    window.addEventListener('pointerup', prime, options);
    window.addEventListener('keydown', prime, options);
    return () => {
      window.removeEventListener('pointerup', prime, options);
      window.removeEventListener('keydown', prime, options);
    };
  }, [anyOn]);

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
    // A message whose id could not be read has no key to tell a repeat or another tab's copy by, so it is not held to one.
    const key = messageId ? messageKey(messageSessionId, messageId) : '';
    const stillDue = () => mounted.current && stateRef.current.has(messageSessionId) && !withdrawn.current.has(key);
    if (!stillDue()) return;
    if (key) {
      if (seen.current.has(key)) return;
      seen.current.add(key);
      if (seen.current.size > SEEN_MAX) seen.current.delete(seen.current.values().next().value as string);
    }
    const tag = alertTag(messageSessionId, chatId);
    void (async () => {
      if (await isLockHeld(attendedLockName(messageSessionId, chatId))) return;
      newestByTag.current.delete(tag);
      newestByTag.current.set(tag, key);
      if (newestByTag.current.size > SEEN_MAX) {
        newestByTag.current.delete(newestByTag.current.keys().next().value as string);
      }
      const notify = !key || (await claimAlert(`openwa-message-alert:${key}`));
      if (!stillDue()) return;
      // The tone is claimed on its own, among the tabs that can play it: the tab that shows the notification may be one
      // the browser keeps silent. Checking can take a moment, which the notification does not wait for.
      void (async () => {
        if ((await canPlayAlertTone()) && (!key || (await claimAlert(`openwa-message-tone:${key}`))) && stillDue()) {
          playAlertTone();
        }
      })();
      if (!notify || !stillDue() || notificationSupport() !== 'granted') return;
      try {
        // renotify: a later message of the chat replaces this notification and is announced again, where the browser
        // supports it (Chromium); elsewhere it is replaced in place.
        const options: NotificationOptions & { renotify?: boolean } = {
          body,
          tag,
          dir: 'auto',
          renotify: true,
        };
        const notice = new window.Notification(title, options);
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
      withdrawn.current.add(key);
      if (withdrawn.current.size > SEEN_MAX) {
        withdrawn.current.delete(withdrawn.current.values().next().value as string);
      }
      const notice = shown.current.get(key);
      if (notice && newestByTag.current.get(notice.tag) === key) notice.close();
      shown.current.delete(key);
    }
  }, []);

  return { enabled, enabledKey, isEnabled, toggle, alert, withdraw };
}
