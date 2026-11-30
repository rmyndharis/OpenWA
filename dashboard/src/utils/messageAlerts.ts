/**
 * Alerts for new incoming messages on the Chats page: a short tone and a browser notification. They are off until
 * the person using the dashboard turns them on for a session, with the bell in the chat list's header, and the
 * choice is kept per session in this browser, as the theme is.
 *
 * What is announced is decided here, apart from the page, so that the rules can be tested: an incoming message that
 * arrived just now, in a chat that is not muted, and not in the chat on screen while the page has the focus. What the
 * notification says is decided here too: the chat's name as the list titles it, and the text, or the kind of message
 * for one without text.
 */
import type { Chat, ChatKind } from '../services/api';
import { chatTitle } from './formatPhone.ts';

export const MESSAGE_ALERTS_KEY = 'openwa_message_alerts';

/**
 * How alerts are stored in this browser: `all` is the previous global flag (`on`), meaning every session is on
 * until a session is written; otherwise only the ids in `ids` are on. Missing, unreadable or unexpected storage
 * counts as none on.
 */
export type MessageAlertsState = { kind: 'all' } | { kind: 'ids'; ids: Set<string> };

function emptyAlertsState(): MessageAlertsState {
  return { kind: 'ids', ids: new Set() };
}

/** Reads the stored choice. A value of `on` is the previous global flag and is treated as every session on. */
export function readMessageAlertsState(): MessageAlertsState {
  try {
    const raw = localStorage.getItem(MESSAGE_ALERTS_KEY);
    if (raw === 'on') return { kind: 'all' };
    if (!raw) return emptyAlertsState();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some(id => typeof id !== 'string' || id === '')) return emptyAlertsState();
    return { kind: 'ids', ids: new Set(parsed) };
  } catch {
    return emptyAlertsState();
  }
}

/** Whether alerts are on for `sessionId` in this browser. An empty id is never on. */
export function isMessageAlertsEnabled(
  sessionId: string,
  state: MessageAlertsState = readMessageAlertsState(),
): boolean {
  return sessionId !== '' && (state.kind === 'all' || state.ids.has(sessionId));
}

/**
 * The choice after turning `sessionId` on or off. `sessionIds` are the sessions the page can see: when the stored
 * value is still the previous global `on`, they become the ones that stay on, so a line turned off does not leave
 * the others on only in memory. A session not in that list at the moment of the write is then off. An empty id
 * leaves the choice as it was.
 */
export function nextMessageAlertsState(
  state: MessageAlertsState,
  sessionId: string,
  on: boolean,
  sessionIds: readonly string[] = [],
): MessageAlertsState {
  if (!sessionId) return state;
  const ids = new Set(state.kind === 'all' ? sessionIds.filter(id => id !== '') : state.ids);
  if (state.kind === 'all' && !ids.has(sessionId)) ids.add(sessionId);
  if (on) ids.add(sessionId);
  else ids.delete(sessionId);
  return { kind: 'ids', ids };
}

/** A stable key of which sessions are on, so a page effect can follow a change. */
export function messageAlertsEnabledKey(state: MessageAlertsState): string {
  return state.kind === 'all' ? '*' : [...state.ids].sort().join('\u0000');
}

export function persistMessageAlertsState(state: MessageAlertsState): void {
  try {
    if (state.kind === 'all') localStorage.setItem(MESSAGE_ALERTS_KEY, 'on');
    else if (state.ids.size === 0) localStorage.removeItem(MESSAGE_ALERTS_KEY);
    else localStorage.setItem(MESSAGE_ALERTS_KEY, JSON.stringify([...state.ids]));
  } catch {
    // Storage may be unavailable or full; the choice then lasts as long as the page.
  }
}

export function writeMessageAlerts(sessionId: string, on: boolean, sessionIds: readonly string[] = []): void {
  persistMessageAlertsState(nextMessageAlertsState(readMessageAlertsState(), sessionId, on, sessionIds));
}

// A message older than this when it arrives was delivered late, as when a session catches up after a gap, and is not
// announced: the list and the unread counts show it, and a catch-up of many messages would otherwise ring for each.
export const ALERT_MAX_AGE_MS = 5 * 60_000;

/** The fields of a live `message.received` / `message.sent` frame the alert reads. */
export interface AlertMessage {
  id: string;
  chatId: string;
  body?: string;
  type: string;
  /** Epoch seconds, as WhatsApp dated the message. */
  timestamp: number;
  fromMe?: boolean;
  kind?: ChatKind;
  /** The sender of a group post, and the push name of a 1:1 sender. */
  contact?: { name?: string; pushName?: string };
}

/** Whether a chat is muted at `now`: a mute with no end (expiry 0 or none) or one that ends later. */
export function isChatMuted(chat: Pick<Chat, 'muted' | 'muteExpiration'>, now: number): boolean {
  return chat.muted && (!chat.muteExpiration || chat.muteExpiration > now);
}

/**
 * Whether an arriving message is announced. Not one the account sent (from this page, the phone or the API), a
 * deleted one, a status or channel post, one older than ALERT_MAX_AGE_MS, one in a muted chat (`chat` is the chat's
 * row in the list, when the list has one), or one in the chat on screen while the page is visible and has the focus.
 */
export function shouldAlert(
  msg: AlertMessage,
  { chat, openChatId, attended, now }: { chat?: Chat; openChatId?: string; attended: boolean; now: number },
): boolean {
  if (msg.fromMe || msg.type === 'revoked') return false;
  if (msg.kind === 'status' || msg.kind === 'channel' || msg.chatId === 'status@broadcast') return false;
  if (!Number.isFinite(msg.timestamp) || now - msg.timestamp * 1000 > ALERT_MAX_AGE_MS) return false;
  if (chat && isChatMuted(chat, now)) return false;
  return !(attended && openChatId === msg.chatId);
}

// Longest text a notification shows of a message; the operating system cuts it shorter still.
const PREVIEW_MAX = 120;

/**
 * The title and text of the notification: the chat as the list titles it (the sender's push name for a chat the list
 * does not hold yet), and the message's text, or `typeLabel(type)` for a message without text (media, a location, a
 * contact card). A group post is prefixed with its sender, isolated so that a name written right to left does not
 * reorder the text after it.
 */
export function alertContent(
  msg: AlertMessage,
  chat: Chat | undefined,
  typeLabel: (type: string) => string,
): { title: string; body: string } {
  const group = chat ? chat.isGroup || chat.kind === 'group' : msg.kind === 'group' || msg.chatId.endsWith('@g.us');
  const sender = msg.contact?.pushName?.trim() || msg.contact?.name?.trim() || '';
  const title = chat ? chatTitle(chat) : (!group && sender) || chatTitle({ id: msg.chatId });
  const text = msg.type === 'text' ? (msg.body ?? '').trim() : '';
  const preview = text
    ? text.length > PREVIEW_MAX
      ? `${text.slice(0, PREVIEW_MAX - 1).trimEnd()}…`
      : text
    : typeLabel(msg.type === 'text' ? 'unknown' : msg.type);
  return { title, body: group && sender ? `\u2068${sender}\u2069: ${preview}` : preview };
}

/**
 * What the browser lets the page do with notifications: `insecure` on a page served over plain http on another host
 * than localhost (a LAN or VPN address), where browsers withhold the Notification API or deny it without asking;
 * `unsupported` where there is no Notification API at all; otherwise the permission the site holds.
 */
export function notificationSupport(): 'insecure' | 'unsupported' | NotificationPermission {
  if (typeof window === 'undefined') return 'unsupported';
  if (window.isSecureContext === false) return 'insecure';
  if (typeof window.Notification !== 'function') return 'unsupported';
  return window.Notification.permission;
}

/** The notification tag: a second alert for the chat replaces the first instead of piling up beside it. */
export const alertTag = (sessionId: string, chatId: string): string => `openwa:${sessionId}:${chatId}`;

// How long a tab keeps a message's alert claimed: the other tabs' copies of the frame come within this.
const CLAIM_HOLD_MS = 10_000;

/**
 * Claims the alert of one message for this tab: every open dashboard tab receives the frame, and only the first to
 * claim it alerts. Through the Web Locks API, which a page served over plain http on another host than localhost
 * does not have; every tab then alerts on its own, and the notification tag still folds theirs into one.
 */
export function claimAlert(name: string, holdMs: number = CLAIM_HOLD_MS): Promise<boolean> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return Promise.resolve(true);
  return new Promise(resolve => {
    locks
      .request(name, { ifAvailable: true }, lock => {
        resolve(lock !== null);
        return lock ? new Promise<void>(release => setTimeout(release, holdMs)) : undefined;
      })
      .catch(() => resolve(true));
  });
}

let audio: AudioContext | null = null;
let lastToneAt = 0;
// Messages that arrive together ring once.
const TONE_GAP_MS = 1_500;

function audioContext(): AudioContext | null {
  if (audio) return audio;
  const Context = typeof window === 'undefined' ? undefined : window.AudioContext;
  if (typeof Context !== 'function') return null;
  try {
    audio = new Context();
  } catch {
    return null;
  }
  return audio;
}

/**
 * Lets the tone play: called from the press that turns alerts on. A browser keeps audio silent until the page has
 * been interacted with, and a context started from a press is allowed to play.
 */
export function primeAlertTone(): void {
  void audioContext()
    ?.resume()
    .catch(() => undefined);
}

/**
 * Plays two short notes, made with Web Audio rather than loaded, so the page fetches nothing for them. Silent when the
 * browser does not let the page play sound yet (no press since it loaded): a context the browser lets resume later
 * would otherwise ring for a message long gone.
 */
export function playAlertTone(now: number = Date.now()): void {
  if (now - lastToneAt < TONE_GAP_MS) return;
  const context = audioContext();
  if (!context) return;
  lastToneAt = now;
  const ring = () => {
    if (Date.now() - now > 1_000) return;
    try {
      const gain = context.createGain();
      gain.connect(context.destination);
      const start = context.currentTime;
      [880, 1320].forEach((frequency, i) => {
        const at = start + i * 0.14;
        const note = context.createOscillator();
        note.type = 'sine';
        note.frequency.value = frequency;
        note.connect(gain);
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.12, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.12);
        note.start(at);
        note.stop(at + 0.13);
      });
    } catch {
      // No sound is better than a broken page.
    }
  };
  if (context.state === 'running') ring();
  else context.resume().then(ring, () => undefined);
}

/** Forgets the audio context and the last tone, for tests. */
export function resetAlertTone(): void {
  audio = null;
  lastToneAt = 0;
}
