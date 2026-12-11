import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Chat } from '../services/api';
import {
  ALERT_MAX_AGE_MS,
  MESSAGE_ALERTS_KEY,
  alertContent,
  alertTag,
  attendedLockName,
  canPlayAlertTone,
  chatFlagsChange,
  claimAlert,
  holdLock,
  isChatMuted,
  isLockHeld,
  notificationSupport,
  messageAlertsEnabledKey,
  nextMessageAlertsState,
  persistMessageAlertsState,
  playAlertTone,
  primeAlertTone,
  readChatFlagsChange,
  readMessageAlertsState,
  resetAlertTone,
  shouldAlert,
  waitAtMost,
  type AlertMessage,
} from './messageAlerts.ts';

const NOW = Date.UTC(2026, 10, 30, 12);

const chat = (patch: Partial<Chat> = {}): Chat => ({
  id: '15550001111@c.us',
  name: 'Alice',
  isGroup: false,
  kind: 'individual',
  unreadCount: 0,
  timestamp: NOW / 1000,
  archived: false,
  pinned: false,
  muted: false,
  ...patch,
});

const message = (patch: Partial<AlertMessage> = {}): AlertMessage => ({
  id: 'wamid.1',
  chatId: '15550001111@c.us',
  body: 'hello',
  type: 'text',
  timestamp: NOW / 1000 - 2,
  fromMe: false,
  ...patch,
});

const idle = { attended: false, now: NOW };
const label = (type: string) => `[${type}]`;

test('a new incoming message is announced', () => {
  assert.equal(shouldAlert(message(), { ...idle, chat: chat() }), true);
  // A chat the list does not hold yet is announced too: it has no mute to respect.
  assert.equal(shouldAlert(message(), idle), true);
});

test('what the account sent, from the page, the phone or the API, is not announced', () => {
  assert.equal(shouldAlert(message({ fromMe: true }), idle), false);
});

test('a deleted message, a status and a channel post are not announced', () => {
  assert.equal(shouldAlert(message({ type: 'revoked' }), idle), false);
  assert.equal(shouldAlert(message({ kind: 'status' }), idle), false);
  assert.equal(shouldAlert(message({ chatId: 'status@broadcast' }), idle), false);
  assert.equal(shouldAlert(message({ kind: 'channel', chatId: '1@newsletter' }), idle), false);
});

test('a call entry and an archived chat are not announced', () => {
  // whatsapp-web.js reports a missed call as a message of type call, and Baileys does not, so neither rings.
  assert.equal(shouldAlert(message({ type: 'call', body: '' }), idle), false);
  assert.equal(shouldAlert(message(), { ...idle, chat: chat({ archived: true }) }), false);
});

test('a message delivered late, as in a catch-up after a gap, is not announced', () => {
  const sent = (NOW - ALERT_MAX_AGE_MS) / 1000;
  assert.equal(shouldAlert(message({ timestamp: sent }), idle), true);
  assert.equal(shouldAlert(message({ timestamp: sent - 1 }), idle), false);
  assert.equal(shouldAlert(message({ timestamp: Number.NaN }), idle), false);
});

test('a muted chat is not announced until its mute ends', () => {
  // The list reports a mute without an end as expiry 0, and whatsapp-web.js may leave it out.
  assert.equal(shouldAlert(message(), { ...idle, chat: chat({ muted: true, muteExpiration: 0 }) }), false);
  assert.equal(shouldAlert(message(), { ...idle, chat: chat({ muted: true }) }), false);
  assert.equal(shouldAlert(message(), { ...idle, chat: chat({ muted: true, muteExpiration: NOW + 1 }) }), false);
  assert.equal(shouldAlert(message(), { ...idle, chat: chat({ muted: true, muteExpiration: NOW }) }), true);
  assert.equal(isChatMuted({ muted: false, muteExpiration: NOW + 1 }, NOW), false);
});

test('the chat on screen is announced only while the page is not being looked at', () => {
  const open = { chat: chat(), openChatId: chat().id, now: NOW };
  assert.equal(shouldAlert(message(), { ...open, attended: true }), false);
  assert.equal(shouldAlert(message(), { ...open, attended: false }), true);
  // Another chat is announced while the page has the focus.
  assert.equal(shouldAlert(message({ chatId: '15550002222@c.us' }), { ...open, attended: true }), true);
});

test('the notification is titled as the list titles the chat and shows the text', () => {
  assert.deepEqual(alertContent(message(), chat(), label), { title: 'Alice', body: 'hello' });
  // A chat the list does not hold yet: the sender's push name, else the number.
  assert.equal(alertContent(message({ contact: { pushName: 'Al' } }), undefined, label).title, 'Al');
  assert.equal(alertContent(message(), undefined, label).title, '\u2066+1 555 000 1111\u2069');
});

test('a message without text shows its kind, never its body', () => {
  // A location's body is a base64 thumbnail and a contact's the vCard.
  assert.equal(alertContent(message({ type: 'location', body: '/9j/4AAQ' }), chat(), label).body, '[location]');
  assert.equal(alertContent(message({ type: 'image', body: '' }), chat(), label).body, '[image]');
  assert.equal(alertContent(message({ body: '   ' }), chat(), label).body, '[unknown]');
});

test('a long text is cut', () => {
  const long = 'x'.repeat(300);
  const body = alertContent(message({ body: long }), chat(), label).body;
  assert.equal(body.length, 120);
  assert.ok(body.endsWith('…'));
});

test('a text is counted and cut by what it shows, so an emoji at the cut stays whole', () => {
  const cut = (text: string) => alertContent(message({ body: text }), chat(), label).body;
  // A flag is two code points, four UTF-16 units; a family is five code points joined into one.
  assert.equal(cut(`${'x'.repeat(118)}🇮🇩${'y'.repeat(10)}`), `${'x'.repeat(118)}🇮🇩…`);
  assert.equal(cut(`${'x'.repeat(118)}👨‍👩‍👧${'y'.repeat(10)}`), `${'x'.repeat(118)}👨‍👩‍👧…`);
  // A hundred and twenty characters on screen are not cut, however many UTF-16 units they take.
  const fits = `${'x'.repeat(110)}${'😀'.repeat(10)}`;
  assert.equal(cut(fits), fits);
});

test('a group post names its sender, isolated so a right-to-left name keeps its place', () => {
  const group = chat({ id: '1203630@g.us', name: 'Team', isGroup: true, kind: 'group' });
  const post = message({ chatId: group.id, contact: { pushName: 'דנה' } });
  assert.deepEqual(alertContent(post, group, label), { title: 'Team', body: '\u2068דנה\u2069: hello' });
  // A group the list does not hold yet is not titled by its sender.
  assert.notEqual(alertContent({ ...post, kind: 'group' }, undefined, label).title, 'דנה');
  assert.equal(alertContent({ ...post, contact: undefined }, group, label).body, 'hello');
});

test('only mute and archive are told to other tabs, and only well-formed changes are taken from them', () => {
  assert.equal(chatFlagsChange('s', 'c', { pinned: true, unreadCount: 0 }), null);
  assert.deepEqual(chatFlagsChange('s', 'c', { archived: true, pinned: true }), {
    sessionId: 's',
    chatId: 'c',
    patch: { archived: true },
  });
  // An unmute clears the expiry, and says so.
  const unmute = chatFlagsChange('s', 'c', { muted: false, muteExpiration: undefined });
  assert.ok(unmute && 'muteExpiration' in unmute.patch);
  assert.deepEqual(readChatFlagsChange(structuredClone(unmute)), unmute);
  assert.deepEqual(readChatFlagsChange({ sessionId: 's', chatId: 'c', patch: { muted: true, muteExpiration: 0 } }), {
    sessionId: 's',
    chatId: 'c',
    patch: { muted: true, muteExpiration: 0 },
  });
  for (const junk of [null, 'x', {}, { sessionId: 's', chatId: 1, patch: {} }, { sessionId: 's', chatId: 'c' }]) {
    assert.equal(readChatFlagsChange(junk), null);
  }
  assert.equal(readChatFlagsChange({ sessionId: 's', chatId: 'c', patch: { muted: 'yes', pinned: true } }), null);
});

test('notifications of one chat share a tag, and other sessions or chats do not', () => {
  assert.equal(alertTag('s1', 'a@c.us'), alertTag('s1', 'a@c.us'));
  assert.notEqual(alertTag('s1', 'a@c.us'), alertTag('s2', 'a@c.us'));
  assert.notEqual(alertTag('s1', 'a@c.us'), alertTag('s1', 'b@c.us'));
});

/** Installs `value` as a global for one test, as a browser would have it. */
function install(key: string, value: unknown): void {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

test('the choice is kept per session in this browser', () => {
  const store = new Map<string, string>();
  install('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  const read = () => [...readMessageAlertsState()].sort();
  assert.deepEqual(read(), []);
  persistMessageAlertsState(nextMessageAlertsState(readMessageAlertsState(), 's1', true));
  assert.equal(store.get(MESSAGE_ALERTS_KEY), '["s1"]');
  persistMessageAlertsState(nextMessageAlertsState(readMessageAlertsState(), 's2', true));
  assert.deepEqual(read(), ['s1', 's2']);
  persistMessageAlertsState(nextMessageAlertsState(readMessageAlertsState(), 's1', false));
  assert.equal(store.get(MESSAGE_ALERTS_KEY), '["s2"]');
  persistMessageAlertsState(nextMessageAlertsState(readMessageAlertsState(), 's2', false));
  assert.equal(store.has(MESSAGE_ALERTS_KEY), false);

  // An empty id is never on, and the state it is given is not changed.
  const state = new Set(['s1']);
  assert.deepEqual([...nextMessageAlertsState(state, '', true)], ['s1']);
  nextMessageAlertsState(state, 's2', true);
  assert.deepEqual([...state], ['s1']);
  assert.equal(messageAlertsEnabledKey(new Set(['b', 'a'])), messageAlertsEnabledKey(new Set(['a', 'b'])));

  // Anything but a list of session ids reads as none on.
  for (const raw of ['on', 'true', '[1, "s1"]', '["s1", ""]', '{"s1":true}', '[']) {
    store.set(MESSAGE_ALERTS_KEY, raw);
    assert.deepEqual(read(), [], raw);
  }

  // Storage the browser refuses counts as off and is not written.
  install('localStorage', {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
  });
  assert.deepEqual(read(), []);
  assert.doesNotThrow(() => persistMessageAlertsState(new Set(['s1'])));
});

test('a wait for a chat list ends at its limit with nothing, and with the list when it lands first', async () => {
  assert.deepEqual(await waitAtMost(Promise.resolve(['row']), 1_000), ['row']);
  assert.equal(await waitAtMost(new Promise<string[]>(() => undefined), 5), undefined);
});

/** The Web Locks API as one browser has it, shared by the tabs of the test: request in both modes, and query. */
function fakeLocks() {
  const held: Array<{ name: string; mode: string }> = [];
  return {
    held,
    locks: {
      request: (name: string, options: { mode?: string }, callback: (lock: object) => Promise<void>) => {
        const lock = { name, mode: options.mode ?? 'exclusive' };
        held.push(lock);
        return callback(lock).finally(() => held.splice(held.indexOf(lock), 1));
      },
      query: () => Promise.resolve({ held: held.slice(), pending: [] }),
    },
  };
}

test('a chat shown with the focus is held as a shared lock that other tabs can see, until it is released', async () => {
  const { held, locks } = fakeLocks();
  install('navigator', { locks });
  const name = attendedLockName('s1', 'a@c.us');
  assert.notEqual(name, attendedLockName('s2', 'a@c.us'));
  const release = holdLock(name);
  await settle();
  assert.deepEqual(held, [{ name, mode: 'shared' }]);
  assert.equal(await isLockHeld(name), true);
  assert.equal(await isLockHeld(attendedLockName('s1', 'b@c.us')), false);
  release();
  await settle();
  assert.deepEqual(held, []);
  assert.equal(await isLockHeld(name), false);

  // A release made before the browser grants the lock lets it go as soon as it is granted.
  const late = fakeLocks();
  let grant: () => void = () => undefined;
  install('navigator', {
    locks: {
      ...late.locks,
      request: (n: string, o: { mode?: string }, callback: (lock: object) => Promise<void>) =>
        new Promise<void>(resolve => {
          grant = () => resolve(late.locks.request(n, o, callback));
        }),
    },
  });
  holdLock(name)();
  grant();
  await settle();
  assert.deepEqual(late.held, []);

  // Without the API, or where it refuses, nothing is held and nothing reads as held.
  install('navigator', {});
  assert.doesNotThrow(() => holdLock(name)());
  assert.equal(await isLockHeld(name), false);
  install('navigator', {
    locks: {
      request: () => Promise.reject(new Error('SecurityError')),
      query: () => Promise.reject(new Error('SecurityError')),
    },
  });
  assert.doesNotThrow(() => holdLock(name)());
  assert.equal(await isLockHeld(name), false);
});

test('notifications are told apart: plain http on a LAN address, no API, and the permission the site holds', () => {
  const Notice = { permission: 'default' as NotificationPermission };
  // Over plain http on another host than localhost the browser withholds the API or denies it without asking, so the
  // page must not report it missing or blocked, nor ask for it.
  install('window', { isSecureContext: false, Notification: function Notification() {} });
  assert.equal(notificationSupport(), 'insecure');
  install('window', { isSecureContext: false });
  assert.equal(notificationSupport(), 'insecure');
  install('window', { isSecureContext: true });
  assert.equal(notificationSupport(), 'unsupported');
  for (const permission of ['default', 'granted', 'denied'] as const) {
    Notice.permission = permission;
    install('window', { isSecureContext: true, Notification: Object.assign(function Notification() {}, Notice) });
    assert.equal(notificationSupport(), permission);
  }
  // A browser that does not report the context (an older one) is judged by the API alone.
  install('window', { Notification: Object.assign(function Notification() {}, { permission: 'granted' }) });
  assert.equal(notificationSupport(), 'granted');
});

test('only the first tab to claim a message alerts for it, and every tab does without Web Locks', async () => {
  // An ifAvailable request, as the Web Locks API answers it: null while another holder keeps the name.
  const held = new Set<string>();
  install('navigator', {
    locks: {
      request: async (name: string, _options: unknown, callback: (lock: object | null) => unknown) => {
        if (held.has(name)) return callback(null);
        held.add(name);
        try {
          return await callback({ name });
        } finally {
          held.delete(name);
        }
      },
    },
  });
  const first = claimAlert('m1', 50);
  assert.equal(await claimAlert('m1', 50), false);
  assert.equal(await first, true);
  assert.equal(await claimAlert('m2', 50), true);
  install('navigator', {
    locks: { request: () => Promise.reject(new Error('SecurityError')) },
  });
  assert.equal(await claimAlert('m3'), true);
  install('navigator', {});
  assert.equal(await claimAlert('m1'), true);
});

test('a claim outlasts a tab in the background whose timers are stretched to a minute', async t => {
  const held = new Set<string>();
  install('navigator', {
    locks: {
      request: async (name: string, _options: unknown, callback: (lock: object | null) => unknown) => {
        if (held.has(name)) return callback(null);
        held.add(name);
        try {
          return await callback({ name });
        } finally {
          held.delete(name);
        }
      },
    },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(await claimAlert('m1'), true);
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await claimAlert('m1'), false, 'another tab judging a minute later alerted again');
  t.mock.timers.tick(31_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await claimAlert('m1'), true, 'the claim was never let go');
});

/** A Web Audio context that records the notes it is asked to play. */
class FakeAudioContext {
  static made = 0;
  static notes: number[] = [];
  static failResume = false;
  // Safari starts audio only from a press itself: asked outside one, the context stays suspended.
  static stuckResume = false;
  state: 'running' | 'suspended' = 'suspended';
  currentTime = 0;
  destination = {};
  constructor() {
    FakeAudioContext.made += 1;
  }
  resume(): Promise<void> {
    if (FakeAudioContext.failResume) return Promise.reject(new Error('NotAllowedError'));
    if (FakeAudioContext.stuckResume) return new Promise(() => undefined);
    this.state = 'running';
    return Promise.resolve();
  }
  createGain() {
    return {
      connect: () => undefined,
      gain: { setValueAtTime: () => undefined, exponentialRampToValueAtTime: () => undefined },
    };
  }
  createOscillator() {
    const note = { type: '', frequency: { value: 0 }, connect: () => undefined, stop: () => undefined };
    return { ...note, start: () => FakeAudioContext.notes.push(note.frequency.value) };
  }
}

beforeEach(() => {
  resetAlertTone();
  FakeAudioContext.made = 0;
  FakeAudioContext.notes = [];
  FakeAudioContext.failResume = false;
  FakeAudioContext.stuckResume = false;
});

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test('the tone is two notes made with Web Audio, once for messages that arrive together', async () => {
  install('window', { AudioContext: FakeAudioContext });
  primeAlertTone();
  await settle();
  playAlertTone(Date.now());
  assert.equal(FakeAudioContext.notes.length, 2);
  playAlertTone(Date.now());
  assert.equal(FakeAudioContext.notes.length, 2, 'a second message in the same moment rang again');
  assert.equal(FakeAudioContext.made, 1);
});

test('a tab can ring once its audio runs or starts when asked; one never used, or whose audio will not start, does not', async () => {
  install('window', { AudioContext: FakeAudioContext });
  install('navigator', { userActivation: { hasBeenActive: false } });
  assert.equal(await canPlayAlertTone(), false, 'a tab nobody has touched claimed the tone it cannot play');
  // Used before, but the browser starts audio only from a press itself, or refuses it.
  install('navigator', { userActivation: { hasBeenActive: true } });
  FakeAudioContext.stuckResume = true;
  assert.equal(await canPlayAlertTone(), false, 'a tab whose audio stayed suspended claimed the tone');
  FakeAudioContext.stuckResume = false;
  FakeAudioContext.failResume = true;
  assert.equal(await canPlayAlertTone(), false, 'a tab whose audio was refused claimed the tone');
  FakeAudioContext.failResume = false;
  assert.equal(await canPlayAlertTone(), true);
  // A browser that does not say whether the page was used: the tab asks.
  resetAlertTone();
  install('navigator', {});
  assert.equal(await canPlayAlertTone(), true);
  // Audio started by a press, even in a browser that forgets the press, plays.
  resetAlertTone();
  install('navigator', { userActivation: { hasBeenActive: false } });
  primeAlertTone();
  await settle();
  assert.equal(await canPlayAlertTone(), true);
  // No Web Audio at all: nothing to ring with.
  resetAlertTone();
  install('window', {});
  install('navigator', {});
  assert.equal(await canPlayAlertTone(), false, 'a tab with no audio claimed the tone');
});

test('the tone is silent where the browser lets no sound play, and never rings late', async () => {
  install('window', { AudioContext: FakeAudioContext });
  FakeAudioContext.failResume = true;
  playAlertTone(Date.now());
  await settle();
  assert.equal(FakeAudioContext.notes.length, 0);
  // A context the browser lets resume only after the message is long gone does not ring for it.
  resetAlertTone();
  FakeAudioContext.failResume = false;
  playAlertTone(Date.now() - 5_000);
  await settle();
  assert.equal(FakeAudioContext.notes.length, 0);
  // No Web Audio at all.
  resetAlertTone();
  install('window', {});
  assert.doesNotThrow(() => playAlertTone(Date.now()));
  assert.doesNotThrow(() => primeAlertTone());
  install('window', {
    AudioContext: function Refused() {
      throw new Error('NotSupportedError');
    },
  });
  assert.doesNotThrow(() => playAlertTone(Date.now()));
});

test('a change told to other tabs keeps when it was asked for', () => {
  const change = chatFlagsChange('s', 'c', { archived: true }, 1_786_000_000_000);
  assert.equal(change?.since, 1_786_000_000_000);
  assert.deepEqual(readChatFlagsChange(structuredClone(change)), change);
  assert.equal(
    readChatFlagsChange({ sessionId: 's', chatId: 'c', patch: { archived: true }, since: 'x' })?.since,
    undefined,
  );
});
