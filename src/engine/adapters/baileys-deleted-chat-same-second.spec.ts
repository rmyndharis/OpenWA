import type { Chat, WAMessage } from '@whiskeysockets/baileys';
import { BaileysSessionStore } from './baileys-session-store';
import {
  mergeTwinStates,
  type ChatStateField,
  type ChatStateStore,
  type ChatStateValue,
} from './baileys-chat-state-store.service';
import type { LidMappingStore } from '../identity/lid-mapping-store.service';
import type { ChatUpdateEvent } from '../interfaces/whatsapp-engine.interface';

/**
 * In-memory ChatStateStore. With `foldDelayMs` a fold lands after the caller returns, as the real store's
 * does on its write chain, and a forget queues behind it on the same chain.
 */
class FakeChatStateStore implements ChatStateStore {
  readonly rows = new Map<string, ChatStateValue>();
  private chain: Promise<void> = Promise.resolve();
  private clock = 1_000_000;
  constructor(private readonly foldDelayMs = 0) {}
  private key(s: string, c: string): string {
    return `${s}\u0000${c}`;
  }
  get(s: string, c: string): ChatStateValue | undefined {
    return this.rows.get(this.key(s, c));
  }
  chatIds(s: string): string[] {
    return [...this.rows.keys()].filter(k => k.startsWith(`${s}\u0000`)).map(k => k.slice(s.length + 1));
  }
  remember(s: string, c: string, patch: Partial<ChatStateValue>): Promise<void> {
    const existing = this.rows.get(this.key(s, c)) ?? {
      muteEndTime: null,
      archived: false,
      pinned: false,
      observed: [],
    };
    const observed = [...new Set([...(existing.observed ?? []), ...(Object.keys(patch) as ChatStateField[])])];
    this.rows.set(this.key(s, c), { ...existing, ...patch, observed, updatedAt: ++this.clock });
    return Promise.resolve();
  }
  reload(): Promise<void> {
    return Promise.resolve();
  }
  clearSession(): Promise<void> {
    return Promise.resolve();
  }
  fold(s: string, c: string, twins: string[], patch: Partial<ChatStateValue>): Promise<void> {
    const apply = (): Promise<void> => {
      const found = twins.filter(t => this.rows.has(this.key(s, t)));
      const merged = mergeTwinStates([c, ...found].flatMap(t => this.get(s, t) ?? []));
      for (const t of found) this.rows.delete(this.key(s, t));
      return this.remember(s, c, { ...(merged ?? {}), ...patch });
    };
    if (!this.foldDelayMs) return apply();
    this.chain = this.chain.then(() => new Promise<void>(resolve => setTimeout(resolve, this.foldDelayMs))).then(apply);
    return this.chain;
  }
  forget(s: string, chatIds: string[]): Promise<void> {
    this.chain = this.chain.then(() => {
      for (const c of chatIds) this.rows.delete(this.key(s, c));
    });
    return this.chain;
  }
  refreshSession(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * A chat deleted through the API (chats.delete, replayed by Baileys from its own patch) and then written to
 * again. The deletion is dated in milliseconds by the gateway's clock; a message carries whole seconds, so a
 * message from the deletion's own second is told apart by the order this session observed the two in.
 */
describe('Baileys chat deleted and then sent to within the same second', () => {
  const SID = 'sess-1';
  const PHONE = '628111@s.whatsapp.net';
  const DELETED_AT_MS = 1_800_000_000_400;
  const settle = (): Promise<unknown> => new Promise(resolve => setTimeout(resolve, 30));
  const message = (id: string, atMs: number, fromMe = true): WAMessage => ({
    key: { remoteJid: PHONE, fromMe, id },
    messageTimestamp: Math.floor(atMs / 1000),
    message: { conversation: id },
  });

  function deletedChat(foldDelayMs = 0) {
    const store = new BaileysSessionStore(undefined, SID, new FakeChatStateStore(foldDelayMs));
    store.upsertChats([{ id: PHONE, conversationTimestamp: 1_799_990_000 }]);
    const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PHONE]);
    return { store, now };
  }

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['the mark has been written', 0],
    ['the mark is still on its way to the store', 5],
  ])('lists the chat a message sent half a second after the deletion re-created, when %s', async (_label, delay) => {
    const { store, now } = deletedChat(delay);
    if (!delay) {
      await settle();
      expect(store.listChats()).toEqual([]);
    }

    now.mockReturnValue(DELETED_AT_MS + 500);
    store.recordMessage(message('3EB0SENTAFTERTHEDELETE', DELETED_AT_MS + 500), 'text');
    await settle();

    expect(store.listChats().map(chat => chat.id)).toEqual(['628111@c.us']);
    expect(store.chatDeletedAt(PHONE)).toBeNull();
  });

  // A message from the next second clears the mark by timestamp alone, but one recorded before the mark
  // reached the store used to leave it behind once it landed.
  it('clears a mark that lands after a message from the next second re-created the chat', async () => {
    const { store, now } = deletedChat(5);

    now.mockReturnValue(DELETED_AT_MS + 1500);
    store.recordMessage(message('3EB0NEXTSECOND', DELETED_AT_MS + 1500), 'text');
    await settle();

    expect(store.listChats().map(chat => chat.id)).toEqual(['628111@c.us']);
    expect(store.chatDeletedAt(PHONE)).toBeNull();
  });

  it('keeps the chat deleted for a message of the same second that arrived before the deletion', async () => {
    const store = new BaileysSessionStore(undefined, SID, new FakeChatStateStore());
    store.upsertChats([{ id: PHONE, conversationTimestamp: 1_799_990_000 }]);
    // Its place in the order is taken on arrival, before the media download that can delay its record.
    const arrived = store.nextMessageOrder();
    jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PHONE]);

    store.recordMessage(message('3EB0BEFORETHEDELETE', DELETED_AT_MS - 200, false), 'text', arrived);
    await settle();

    expect(store.listChats()).toEqual([]);
    expect(store.chatDeletedAt(PHONE)).toBe(DELETED_AT_MS);
  });

  it.each([
    ['a history message of the same second', DELETED_AT_MS - 100, 0],
    ['a message from an earlier second delivered late', DELETED_AT_MS - 5_000, undefined],
  ])('keeps the chat deleted for %s', async (_label, atMs, order) => {
    const { store } = deletedChat();

    store.recordMessage(message('3EB0OLDER', atMs, false), 'text', order);
    await settle();

    expect(store.listChats()).toEqual([]);
    expect(store.chatDeletedAt(PHONE)).toBe(DELETED_AT_MS);
  });
});

/**
 * WhatsApp follows each message received with an update of its chat: the message's time, one more unread, and
 * the message itself. The adapter applies that update at once, while the message is still on its way to its
 * record, so in the deletion's own second the update arrives before anything shows the message is newer.
 */
describe('Baileys chat re-created by a message received in its deletion second', () => {
  const SID = 'sess-1';
  const PEER = '628111@s.whatsapp.net';
  const DELETED_AT_MS = 1_800_000_000_400;
  const received = (id: string, atMs: number): WAMessage => ({
    key: { remoteJid: PEER, fromMe: false, id },
    messageTimestamp: Math.floor(atMs / 1000),
    message: { conversation: id },
  });
  const chatUpdate = (msg: WAMessage): Partial<Chat> => ({
    id: PEER,
    conversationTimestamp: Number(msg.messageTimestamp),
    unreadCount: 1,
    messages: [{ message: msg }],
  });
  const unreadCount = (store: BaileysSessionStore): number | undefined =>
    store.listChats().find(chat => chat.id === '628111@c.us')?.unreadCount;

  function readChat() {
    const store = new BaileysSessionStore(undefined, SID, new FakeChatStateStore());
    store.upsertChats([{ id: PEER, conversationTimestamp: 1_799_990_000, unreadCount: 0 }]);
    return store;
  }

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['the next second, its chat update first', 1_000, true],
    ['the same second, its chat update first', 300, true],
    ['the same second, its record first', 300, false],
  ])('keeps the unread count of a message received in %s', (_label, afterMs, updateFirst) => {
    const store = readChat();
    const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PEER]);
    now.mockReturnValue(DELETED_AT_MS + afterMs);
    const msg = received('3EB0RECEIVEDAFTER', DELETED_AT_MS + afterMs);
    // Its place in the order is taken on arrival, before the reads that delay its record.
    const order = store.nextMessageOrder();

    if (updateFirst) store.upsertChats([chatUpdate(msg)]);
    store.recordMessage(msg, 'text', order);
    if (!updateFirst) store.upsertChats([chatUpdate(msg)]);

    expect(unreadCount(store)).toBe(1);
  });

  it('applies no update of a message received before the deletion, also once a later message re-creates the chat', () => {
    const store = readChat();
    const early = received('3EB0RECEIVEDBEFORE', DELETED_AT_MS - 200);
    const earlyOrder = store.nextMessageOrder();
    const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PEER]);

    // Its chat update and its record land after the deletion, as when a media download delays them.
    store.upsertChats([chatUpdate(early)]);
    expect(store.listChats()).toEqual([]);
    now.mockReturnValue(DELETED_AT_MS + 300);
    store.recordMessage(
      { key: { remoteJid: PEER, fromMe: true, id: '3EB0SENTAFTER' }, messageTimestamp: 1_800_000_000 },
      'text',
    );
    store.recordMessage(early, 'text', earlyOrder);

    expect(unreadCount(store)).toBe(0);
  });

  // An image in the deletion's second: its record waits on the download while newer updates of the chat land.
  function slowImageThen(later: (store: BaileysSessionStore, now: jest.SpyInstance<number, []>) => void) {
    const store = readChat();
    const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PEER]);
    now.mockReturnValue(DELETED_AT_MS + 300);
    const image = received('3EB0SLOWIMAGE', DELETED_AT_MS + 300);
    const imageOrder = store.nextMessageOrder();
    store.upsertChats([chatUpdate(image)]);
    later(store, now);
    store.recordMessage(image, 'image', imageOrder);
    return store;
  }
  const nextMessage = (store: BaileysSessionStore, now: jest.SpyInstance<number, []>): void => {
    now.mockReturnValue(DELETED_AT_MS + 2_000);
    const text = received('3EB0FASTTEXT', DELETED_AT_MS + 2_000);
    const order = store.nextMessageOrder();
    store.upsertChats([chatUpdate(text)]);
    store.recordMessage(text, 'text', order);
  };
  const chatRecord = (store: BaileysSessionStore): Partial<Chat> | undefined =>
    (store as unknown as { chats: Map<string, Partial<Chat>> }).chats.get(PEER);

  it('keeps a read made on the phone before the slow record lands', () => {
    const store = slowImageThen((s, now) => {
      nextMessage(s, now);
      s.upsertChats([{ id: PEER, unreadCount: 0 }]);
    });

    expect(unreadCount(store)).toBe(0);
  });

  it('keeps the chat time of a newer message recorded before the slow one', () => {
    const store = slowImageThen(nextMessage);

    expect(Number(chatRecord(store)?.conversationTimestamp)).toBe(Math.floor((DELETED_AT_MS + 2_000) / 1000));
  });

  it('keeps the unread count of the slow message under an own send that carries none', () => {
    const store = slowImageThen((s, now) => {
      now.mockReturnValue(DELETED_AT_MS + 500);
      const sent: WAMessage = {
        key: { remoteJid: PEER, fromMe: true, id: '3EB0SENTAFTER' },
        messageTimestamp: 1_800_000_000,
        message: { conversation: 'sent' },
      };
      s.recordMessage(sent, 'text');
      s.upsertChats([{ id: PEER, conversationTimestamp: 1_800_000_000, messages: [{ message: sent }] }]);
    });

    expect(unreadCount(store)).toBe(1);
  });

  it('adds no unread count from a message of the conversation the operator deleted again', () => {
    const store = slowImageThen((s, now) => {
      nextMessage(s, now);
      now.mockReturnValue(DELETED_AT_MS + 5_000);
      s.removeChats([PEER]);
      // Written to again through the API: an own send, whose chat update carries no count.
      now.mockReturnValue(DELETED_AT_MS + 7_000);
      const sent: WAMessage = {
        key: { remoteJid: PEER, fromMe: true, id: '3EB0SENTAGAIN' },
        messageTimestamp: 1_800_000_007,
        message: { conversation: 'sent' },
      };
      s.upsertChats([{ id: PEER, conversationTimestamp: 1_800_000_007, messages: [{ message: sent }] }]);
      s.recordMessage(sent, 'text');
    });

    expect(unreadCount(store)).toBe(0);
  });
});

/**
 * Baileys merges the deletions of one buffered window, such as several chats deleted at once on the phone or
 * a catch-up after a reconnect, into one chats.delete event. A message re-creates only its own chat of it.
 */
describe('Baileys chats deleted together by one chats.delete event', () => {
  const SID = 'sess-1';
  const PHONE = '628111@s.whatsapp.net';
  const LID = '484848@lid';
  const OTHER = '628222@s.whatsapp.net';
  const DELETED_AT_MS = 1_800_000_000_400;
  const LATER_MS = DELETED_AT_MS + 10_000;
  const settle = (): Promise<unknown> => new Promise(resolve => setTimeout(resolve, 30));
  const message = (jid: string, id: string, atMs: number): WAMessage => ({
    key: { remoteJid: jid, fromMe: false, id },
    messageTimestamp: Math.floor(atMs / 1000),
    message: { conversation: id },
  });

  function deletedTogether(ids: string[], lidStore?: LidMappingStore) {
    const chatState = new FakeChatStateStore();
    const store = new BaileysSessionStore(lidStore, SID, chatState);
    store.upsertChats(ids.map(id => ({ id, conversationTimestamp: 1_799_990_000 })));
    jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats(ids);
    return { store, chatState };
  }

  afterEach(() => jest.restoreAllMocks());

  it('keeps the other chat deleted when a message re-creates one, also after a restart', async () => {
    const { store, chatState } = deletedTogether([PHONE, OTHER]);
    await settle();

    store.recordMessage(message(PHONE, '3EB0REPLY', LATER_MS), 'text');
    // A state update from before the deletion, without a message, does not list the other chat again.
    store.upsertChats([{ id: OTHER, conversationTimestamp: 1_799_990_000 }]);
    await settle();

    expect(store.chatDeletedAt(PHONE)).toBeNull();
    expect(store.listChats().map(chat => chat.id)).toEqual(['628111@c.us']);
    expect(store.chatDeletedAt(OTHER)).toBe(DELETED_AT_MS);
    expect(chatState.get(SID, OTHER)?.deletedAt).toBe(DELETED_AT_MS);
    expect(new BaileysSessionStore(undefined, SID, chatState).chatDeletedAt(OTHER)).toBe(DELETED_AT_MS);
  });

  // The lid table can list the lid under the phone before the lid itself resolves, so the event names the
  // chat under two state keys whose spellings meet.
  it.each([
    ['the phone first', [PHONE, LID]],
    ['the lid first', [LID, PHONE]],
  ])('re-creates a chat named by both its lid and its phone under both, with %s', async (_label, ids) => {
    const lidStore: LidMappingStore = {
      getCached: () => undefined,
      resolveLid: () => null,
      lidsForPhone: phone => (phone === '628111' ? ['484848'] : []),
      remember: () => Promise.resolve(true),
    };
    const { store, chatState } = deletedTogether(ids, lidStore);
    await settle();
    expect(store.chatDeletedAt(LID)).toBe(DELETED_AT_MS);

    store.recordMessage(message(PHONE, '3EB0REPLY', LATER_MS), 'text');
    await settle();

    expect(store.chatDeletedAt(PHONE)).toBeNull();
    expect(store.chatDeletedAt(LID)).toBeNull();
    expect(chatState.rows.size).toBe(0);
  });

  it('dates a chat named by both its lid and its phone by the send held under one of them, under both', async () => {
    const lidStore: LidMappingStore = {
      getCached: () => undefined,
      resolveLid: () => null,
      lidsForPhone: phone => (phone === '628111' ? ['484848'] : []),
      remember: () => Promise.resolve(true),
    };
    const OWN = '3EB0OWNSEND';
    const covered = 1_799_990_000;
    const chatState = new FakeChatStateStore();
    const store = new BaileysSessionStore(lidStore, SID, chatState);
    store.upsertChats([PHONE, LID].map(id => ({ id, conversationTimestamp: covered - 50 })));
    // The session stamped its own send later than the phone dated the deletion that names it.
    store.recordMessage(
      {
        key: { remoteJid: PHONE, fromMe: true, id: OWN },
        messageTimestamp: covered + 2,
        message: { conversation: OWN },
      },
      'text',
    );
    for (const id of [PHONE, LID]) {
      store.noteSyncAction({
        type: 'deleteChat',
        id,
        at: DELETED_AT_MS,
        messageRange: { lastMessageTimestamp: covered, ...(id === PHONE ? { messages: [{ key: { id: OWN } }] } : {}) },
        initial: false,
      });
    }
    jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PHONE, LID]);
    await settle();

    for (const id of [PHONE, LID]) expect(store.chatDeletedAt(id)).toBe((covered + 2) * 1000);
    expect(chatState.get(SID, PHONE)?.deletedAt).toBe((covered + 2) * 1000);
    expect(chatState.get(SID, LID)?.deletedAt).toBe((covered + 2) * 1000);
  });

  it.each([
    ['its lid', LID],
    ['its phone', PHONE],
  ])(
    're-creates only the chat whose lid mapping arrived after the event, from a message under %s',
    async (_label, jid) => {
      const { store, chatState } = deletedTogether([LID, PHONE, OTHER]);
      await settle();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);

      store.recordMessage(message(jid, '3EB0REPLY', LATER_MS), 'text');
      store.upsertChats([{ id: OTHER, conversationTimestamp: 1_799_990_000 }]);
      await settle();

      expect(store.chatDeletedAt(LID)).toBeNull();
      expect(store.chatDeletedAt('628111@c.us')).toBeNull();
      expect(store.listChats().map(chat => chat.id)).not.toContain('628222@c.us');
      expect(store.chatDeletedAt(OTHER)).toBe(DELETED_AT_MS);
      expect(chatState.get(SID, OTHER)?.deletedAt).toBe(DELETED_AT_MS);
    },
  );
});

/**
 * A disappearing-messages timer turned off while a chat is marked deleted. Baileys reports the change as a
 * chats.update with ephemeralExpiration null and no conversationTimestamp (Utils/process-message.js: a
 * protocol message is not a real message), and the adapter routes the protocol message itself to
 * processMessageChange, never to recordMessage, so nothing clears the mark first.
 */
describe('Baileys disappearing timer changed around a chat deletion', () => {
  const SID = 'sess-1';
  const PEER = '628111@s.whatsapp.net';
  const DELETED_AT_MS = 1_800_000_000_400;
  const DAY = 86_400;
  const received = (id: string, atMs: number): WAMessage => ({
    key: { remoteJid: PEER, fromMe: false, id },
    messageTimestamp: Math.floor(atMs / 1000),
    message: { conversation: id },
  });
  const chatUpdate = (msg: WAMessage): Partial<Chat> => ({
    id: PEER,
    conversationTimestamp: Number(msg.messageTimestamp),
    unreadCount: 1,
    messages: [{ message: msg }],
  });
  function timedChat() {
    const store = new BaileysSessionStore(undefined, SID, new FakeChatStateStore());
    store.upsertChats([
      {
        id: PEER,
        conversationTimestamp: 1_799_990_000,
        ephemeralExpiration: DAY,
        ephemeralSettingTimestamp: 1_799_000_000,
      },
    ]);
    expect(store.getEphemeralExpiration(PEER)).toBe(DAY);
    return store;
  }
  afterEach(() => jest.restoreAllMocks());

  it('a timer turned off while the chat is deleted is not used by the next send', () => {
    const store = timedChat();
    const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PEER]);
    now.mockReturnValue(DELETED_AT_MS + 60_000);
    store.upsertChats([{ id: PEER, ephemeralSettingTimestamp: 1_800_000_060, ephemeralExpiration: null }]);

    expect(store.getEphemeralExpiration(PEER)).toBeUndefined();
    // The change lists nothing and writes no chat state: the chat stays deleted.
    expect(store.listChats()).toEqual([]);
    expect(store.chatDeletedAt(PEER)).toBe(DELETED_AT_MS);
  });

  it('a timer turned on while the chat is deleted is used by the next send, and the chat stays unlisted', () => {
    const store = new BaileysSessionStore(undefined, SID, new FakeChatStateStore());
    store.upsertChats([{ id: PEER, conversationTimestamp: 1_799_990_000 }]);
    const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PEER]);
    now.mockReturnValue(DELETED_AT_MS + 60_000);
    store.upsertChats([{ id: PEER, ephemeralSettingTimestamp: 1_800_000_060, ephemeralExpiration: DAY }]);

    expect(store.getEphemeralExpiration(PEER)).toBe(DAY);
    expect(store.listChats()).toEqual([]);
  });

  it('a timer turned off while the chat is deleted is not used after a newer message re-creates the chat', () => {
    const store = timedChat();
    const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PEER]);
    now.mockReturnValue(DELETED_AT_MS + 60_000);
    store.upsertChats([{ id: PEER, ephemeralSettingTimestamp: 1_800_000_060, ephemeralExpiration: null }]);
    now.mockReturnValue(DELETED_AT_MS + 120_000);
    const text = received('3EB0AFTEROFF', DELETED_AT_MS + 120_000);
    const order = store.nextMessageOrder();
    store.upsertChats([chatUpdate(text)]);
    store.recordMessage(text, 'text', order);

    expect(store.listChats().map(c => c.id)).toEqual(['628111@c.us']);
    expect(store.getEphemeralExpiration(PEER)).toBeUndefined();
  });

  it('a timer turned off in a held update applied beneath a newer write is not used by the next send', () => {
    const store = timedChat();
    const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PEER]);
    now.mockReturnValue(DELETED_AT_MS + 300);
    const image = received('3EB0SLOWIMAGE', DELETED_AT_MS + 300);
    const imageOrder = store.nextMessageOrder();
    // The buffered flush merged the EPHEMERAL_SETTING update into the image's chat update (concatChats).
    store.upsertChats([{ ...chatUpdate(image), ephemeralExpiration: null, ephemeralSettingTimestamp: 1_800_000_000 }]);
    now.mockReturnValue(DELETED_AT_MS + 2_000);
    const text = received('3EB0FASTTEXT', DELETED_AT_MS + 2_000);
    const textOrder = store.nextMessageOrder();
    store.upsertChats([chatUpdate(text)]);
    store.recordMessage(text, 'text', textOrder);
    store.recordMessage(image, 'image', imageOrder);

    expect(store.listChats().map(c => c.id)).toEqual(['628111@c.us']);
    expect(store.getEphemeralExpiration(PEER)).toBeUndefined();
  });

  it('control: the same timer-off update on a chat that was never deleted clears the timer', () => {
    const store = timedChat();
    store.upsertChats([{ id: PEER, ephemeralSettingTimestamp: 1_800_000_060, ephemeralExpiration: null }]);

    expect(store.getEphemeralExpiration(PEER)).toBeUndefined();
  });

  // A history record snapshotted while the timer was still on, delivered after it was turned off.
  const staleRecord = (): Partial<Chat> => ({
    id: PEER,
    conversationTimestamp: 1_799_999_950,
    ephemeralExpiration: DAY,
    ephemeralSettingTimestamp: 1_799_000_000,
  });
  function turnedOff() {
    const store = timedChat();
    store.upsertChats([{ id: PEER, ephemeralSettingTimestamp: 1_799_999_000, ephemeralExpiration: null }]);
    expect(store.getEphemeralExpiration(PEER)).toBeUndefined();
    return store;
  }

  it('a record setting an older timer than the one applied does not bring it back once the chat is deleted', () => {
    const store = turnedOff();
    const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PEER]);
    now.mockReturnValue(DELETED_AT_MS + 60_000);
    store.upsertChats([staleRecord()]);

    expect(store.getEphemeralExpiration(PEER)).toBeUndefined();
  });

  it('a record setting an older timer than the one applied does not bring it back on a listed chat', () => {
    const store = turnedOff();
    const record = staleRecord();
    store.upsertChats([record]);

    expect(store.getEphemeralExpiration(PEER)).toBeUndefined();
    expect(store.listChats()[0]).toMatchObject({ timestamp: 1_799_999_950 });
    // The library's payload is left as it came.
    expect(record).toMatchObject({ ephemeralExpiration: DAY, ephemeralSettingTimestamp: 1_799_000_000 });
  });

  it('a record that names no setting time still applies its timer, as nothing tells its age', () => {
    const store = turnedOff();
    store.upsertChats([{ id: PEER, ephemeralExpiration: DAY }]);

    expect(store.getEphemeralExpiration(PEER)).toBe(DAY);
  });

  it('a timer change set in the same second as the one applied is taken, as it arrived later', () => {
    const store = timedChat();
    store.upsertChats([{ id: PEER, ephemeralSettingTimestamp: 1_799_000_000, ephemeralExpiration: null }]);

    expect(store.getEphemeralExpiration(PEER)).toBeUndefined();
  });

  it('an older record under the chat lid is dropped, and a newer one applied, for a lid mapped to its phone', () => {
    const LID = '111111111111111@lid';
    const store = timedChat();
    store.addLidMappings([{ lid: LID, pn: PEER }]);
    store.upsertChats([{ id: LID, ephemeralSettingTimestamp: 1_798_000_000, ephemeralExpiration: null }]);
    expect(store.getEphemeralExpiration(PEER)).toBe(DAY);

    store.upsertChats([{ id: LID, ephemeralSettingTimestamp: 1_799_500_000, ephemeralExpiration: null }]);
    expect(store.getEphemeralExpiration(PEER)).toBeUndefined();
    expect(store.getEphemeralExpiration(LID)).toBeUndefined();
  });

  // A recycled number: the old holder's lid and the new holder's lid both map to the phone.
  describe('two lids the cache maps to one phone', () => {
    const WEEK = 604_800;
    const OLD = '111111111111111@lid';
    const NEW = '222222222222222@lid';
    function recycled() {
      const store = new BaileysSessionStore(undefined, SID, new FakeChatStateStore());
      store.addLidMappings([
        { lid: OLD, pn: PEER },
        { lid: NEW, pn: PEER },
      ]);
      return store;
    }

    it("takes each chat's own timer change, though the other set its timer later", () => {
      const store = recycled();
      store.upsertChats([{ id: OLD, ephemeralExpiration: DAY, ephemeralSettingTimestamp: 1_800_000_100 }]);
      // The new holder's change, made earlier than the other chat's and delivered after it.
      store.upsertChats([{ id: NEW, ephemeralExpiration: WEEK, ephemeralSettingTimestamp: 1_800_000_050 }]);

      expect(store.getEphemeralExpiration(NEW)).toBe(WEEK);
      expect(store.getEphemeralExpiration(OLD)).toBe(DAY);
    });

    it("does not read one holder's timer for the other", () => {
      const store = recycled();
      store.upsertChats([{ id: OLD, ephemeralExpiration: DAY, ephemeralSettingTimestamp: 1_800_000_100 }]);

      expect(store.getEphemeralExpiration(NEW)).toBeUndefined();
    });

    it('gives a send to the phone alone no timer once the phone gains a second lid', () => {
      const store = new BaileysSessionStore(undefined, SID, new FakeChatStateStore());
      store.addLidMappings([{ lid: OLD, pn: PEER }]);
      // While the phone maps to one lid, the old holder's change is cached under the phone too.
      store.upsertChats([{ id: OLD, ephemeralExpiration: DAY, ephemeralSettingTimestamp: 1_800_000_100 }]);
      expect(store.getEphemeralExpiration(PEER)).toBe(DAY);
      store.addLidMappings([{ lid: NEW, pn: PEER }]);
      store.upsertChats([{ id: NEW, ephemeralExpiration: WEEK, ephemeralSettingTimestamp: 1_800_000_500 }]);

      expect(store.getEphemeralExpiration(PEER)).toBeUndefined();
      expect(store.getEphemeralExpiration('628111@c.us')).toBeUndefined();
      expect(store.getEphemeralExpiration(OLD)).toBe(DAY);
      expect(store.getEphemeralExpiration(NEW)).toBe(WEEK);
    });
  });
});

/**
 * Deletions and chat changes as WhatsApp's app state dates them (scripts/patch-baileys-sync-actions.js): a deletion
 * names the newest message it covered and when it was made, and each field of a chat update an action brings carries
 * the action's time and the value it set, under a registered symbol of its own.
 */
describe('Baileys chat deletions and changes the app state dates', () => {
  const SID = 'sess-1';
  const PHONE = '628333@s.whatsapp.net';
  const LID = '777333@lid';
  const LISTED = '628333@c.us';
  const LINKED_AT_MS = 1_800_000_000_000;
  // The pin of a chat is the time it was made (epoch seconds).
  const PINNED = 1_700_000_000;
  // The newest message the deletion covered (seconds), when the deletion was made, and when the gateway hears of it.
  const COVERED_SEC = 1_800_000_100;
  const DELETED_AT_MS = 1_800_000_200_000;
  const ARRIVED_MS = 1_800_000_900_000;
  const settle = (): Promise<unknown> => new Promise(resolve => setTimeout(resolve, 30));
  const message = (chatId: string, id: string, atSec: number, fromMe = true): WAMessage => ({
    key: { remoteJid: chatId, fromMe, id },
    messageTimestamp: atSec,
    message: { conversation: id },
  });
  const deletion = (initial: boolean, id = PHONE, at = DELETED_AT_MS) => ({
    type: 'deleteChat',
    id,
    at,
    messageRange: { lastMessageTimestamp: COVERED_SEC },
    initial,
  });
  const datedBy = (update: Partial<Chat>, at: number): Partial<Chat> => {
    const dated: Record<string | symbol, unknown> = { ...update };
    for (const field of Object.keys(update)) {
      if (field !== 'id') dated[Symbol.for(`openwa.sync-action.${field}`)] = { at, value: dated[field] };
    }
    return dated;
  };

  let events: ChatUpdateEvent[];
  let fake: FakeChatStateStore;
  beforeEach(() => {
    events = [];
    jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS);
  });
  afterEach(() => jest.restoreAllMocks());

  /** A session holding the chat, with a persisted state of its own. */
  const listedChat = () => {
    fake = new FakeChatStateStore();
    const store = new BaileysSessionStore(undefined, SID, fake, event => events.push(event));
    store.upsertChats([{ id: PHONE, conversationTimestamp: COVERED_SEC - 50 }]);
    return store;
  };

  /** A session that holds nothing of the chat, as one linked after the account deleted it. */
  const emptySession = () => {
    fake = new FakeChatStateStore();
    return new BaileysSessionStore(undefined, SID, fake, event => events.push(event));
  };
  /** A first-sync update as the event buffer releases it: carrying the library's condition, dated by its action. */
  const firstSync = (update: Partial<Chat>, at: number): Partial<Chat> =>
    Object.assign(datedBy(update, at), { conditional: () => true });

  it('dates a reported deletion by the newest message it covered, so a later message delivered after it re-creates the chat', async () => {
    const store = listedChat();
    store.noteSyncAction(deletion(false));
    store.removeChats([PHONE]);
    expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);

    store.recordMessage(message(PHONE, '3EB0COVERED', COVERED_SEC - 10, false), 'text');
    await settle();
    expect(store.listChats()).toEqual([]);
    store.recordMessage(message(PHONE, '3EB0SENTAFTER', COVERED_SEC + 30), 'text');
    await settle();
    expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);

    // The control: a deletion the library reports by its id alone is dated on arrival, and that message is older.
    const undated = listedChat();
    undated.removeChats([PHONE]);
    undated.recordMessage(message(PHONE, '3EB0SENTAFTER', COVERED_SEC + 30), 'text');
    await settle();
    expect(undated.chatDeletedAt(PHONE)).toBe(ARRIVED_MS);
    expect(undated.listChats()).toEqual([]);
  });

  describe('the messages a deletion covered, recorded after it', () => {
    const COVERED_ID = '3EB0COVERED';
    const covering = (at: number, ids?: string[]) => ({
      ...deletion(false, PHONE, at),
      messageRange: {
        lastMessageTimestamp: COVERED_SEC,
        ...(ids ? { messages: ids.map(id => ({ key: { id } })) } : {}),
      },
    });
    const deleted = (action: ReturnType<typeof covering>) => {
      const store = listedChat();
      store.noteSyncAction(action);
      store.removeChats([PHONE]);
      return store;
    };

    it('keeps the chat deleted for the newest covered message when the deletion came a second or more after it', async () => {
      const store = deleted(covering(DELETED_AT_MS));
      store.recordMessage(message(PHONE, COVERED_ID, COVERED_SEC, false), 'text');
      store.recordMessage(message(PHONE, '3EB0ANOTHERCOVERED', COVERED_SEC - 3, false), 'text');
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      // A message of the next second is newer than the deletion.
      store.recordMessage(message(PHONE, '3EB0NEXT', COVERED_SEC + 1, false), 'text');
      await settle();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('keeps the chat deleted for a covered message also when the deletion was made in its own second', async () => {
      const store = deleted(covering(COVERED_SEC * 1000 + 400, [COVERED_ID]));
      store.recordMessage(message(PHONE, COVERED_ID, COVERED_SEC, false), 'text');
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      // One of that second the deletion did not name was sent after it: observed later, it is newer.
      store.recordMessage(message(PHONE, '3EB0SENTAFTER', COVERED_SEC), 'text');
      await settle();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
      expect(store.chatDeletedAt(PHONE)).toBeNull();
    });

    it("takes a message of the deletion's own second observed later as newer when the deletion names none", async () => {
      const store = deleted(covering(COVERED_SEC * 1000 + 400));
      store.recordMessage(message(PHONE, '3EB0SENTAFTER', COVERED_SEC), 'text');
      await settle();

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('keeps a chat deleted whose newest message the session stamped later than the phone, and refuses its redelivery', async () => {
      const OWN = '3EB0OWNSEND';
      const store = listedChat();
      store.recordMessage(message(PHONE, OWN, COVERED_SEC + 2), 'text');
      store.noteSyncAction(covering(DELETED_AT_MS, [OWN]));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 2) * 1000);
      store.recordMessage(message(PHONE, OWN, COVERED_SEC + 2), 'text');
      store.upsertChats([
        {
          id: PHONE,
          conversationTimestamp: COVERED_SEC + 2,
          messages: [{ message: message(PHONE, OWN, COVERED_SEC + 2) }],
        },
      ]);
      await settle();
      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 2) * 1000);
    });

    it('keeps the date of a send the session stamped later when the same deletion is applied again', async () => {
      const OWN = '3EB0OWNSEND';
      const store = listedChat();
      store.recordMessage(message(PHONE, OWN, COVERED_SEC + 2), 'text');
      const apply = () => {
        store.noteSyncAction(covering(DELETED_AT_MS, [OWN]));
        store.removeChats([PHONE]);
      };
      apply();
      apply();
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 2) * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (COVERED_SEC + 2) * 1000 });
    });

    it('dates a later deletion of a chat that a message re-created by its own time, not by the send of the one before', async () => {
      const OWN = '3EB0OWNSEND';
      const store = listedChat();
      // Stamped far ahead of the phone's date, as a gateway clock far ahead of it would.
      store.recordMessage(message(PHONE, OWN, COVERED_SEC + 500), 'text');
      store.noteSyncAction(covering(DELETED_AT_MS, [OWN]));
      store.removeChats([PHONE]);
      store.recordMessage(message(PHONE, '3EB0THEIRS', COVERED_SEC + 1, false), 'text');
      await settle();
      expect(store.chatDeletedAt(PHONE)).toBeNull();

      store.noteSyncAction({
        ...deletion(false, PHONE, DELETED_AT_MS + 120_000),
        messageRange: { lastMessageTimestamp: COVERED_SEC + 100 },
      });
      store.removeChats([PHONE]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 100) * 1000);
    });

    it('still leaves a chat that holds a message the deletion did not name and the phone could not have covered', async () => {
      const store = listedChat();
      store.recordMessage(message(PHONE, '3EB0NEWER', COVERED_SEC + 2, false), 'text');
      store.noteSyncAction(covering(DELETED_AT_MS, ['3EB0OTHER']));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
      expect(store.chatDeletedAt(PHONE)).toBeNull();
    });

    it('still leaves a chat whose newer message from a contact a covered send, stamped later, hides from the preview', async () => {
      const OWN = '3EB0OWNSEND';
      const store = listedChat();
      store.recordMessage(message(PHONE, '3EB0THEIRS', COVERED_SEC + 1, false), 'text');
      store.recordMessage(message(PHONE, OWN, COVERED_SEC + 2), 'text');
      store.noteSyncAction(covering(COVERED_SEC * 1000 + 200, [OWN]));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
      expect(store.chatDeletedAt(PHONE)).toBeNull();
    });

    it('persists a time that covers the newest message the session stamped later than the phone, for a restart to go by', async () => {
      const OWN = '3EB0OWNSEND';
      const store = listedChat();
      store.recordMessage(message(PHONE, OWN, COVERED_SEC + 2), 'text');
      store.noteSyncAction(covering(DELETED_AT_MS, [OWN]));
      store.removeChats([PHONE]);
      await settle();

      // The row and this process say alike: a message of the chat stamped up to that send is the deleted chat's.
      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 2) * 1000);
      expect(fake.get(SID, PHONE)?.deletedAt).toBe((COVERED_SEC + 2) * 1000);
      const restarted = new BaileysSessionStore(undefined, SID, fake);
      restarted.seedStoredPreviews([{ chatId: PHONE, id: OWN, fromMe: true, timestamp: COVERED_SEC + 2 }]);
      expect(restarted.listChats()).toEqual([]);
      restarted.recordMessage(message(PHONE, OWN, COVERED_SEC + 2), 'text');
      await settle();
      expect(restarted.listChats()).toEqual([]);
      expect(restarted.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 2) * 1000);
    });

    it('persists that time also for a send held only as a stored preview, as after a restart', async () => {
      const OWN = '3EB0OWNSEND';
      const store = listedChat();
      store.seedStoredPreviews([{ chatId: PHONE, id: OWN, fromMe: true, timestamp: COVERED_SEC + 2 }]);
      store.noteSyncAction(covering(DELETED_AT_MS, [OWN]));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)?.deletedAt).toBe((COVERED_SEC + 2) * 1000);
      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 2) * 1000);
    });

    it('persists that time also for a send held under the other spelling of the chat', async () => {
      const OWN = '3EB0OWNSEND';
      const store = listedChat();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(message(LID, OWN, COVERED_SEC + 2), 'text');
      store.noteSyncAction(covering(DELETED_AT_MS, [OWN]));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)?.deletedAt).toBe((COVERED_SEC + 2) * 1000);
      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 2) * 1000);
    });

    it('persists the time of the deletion when no message it named is held', async () => {
      const store = listedChat();
      store.noteSyncAction(covering(DELETED_AT_MS, ['3EB0NOTHELD']));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)?.deletedAt).toBe(COVERED_SEC * 1000);
    });
  });

  describe('a deleted chat the account still carries a mute, archive or pin of', () => {
    const MUTED_AT = DELETED_AT_MS - 5000;
    const mute = (initial: boolean) => ({ type: 'mute', id: PHONE, at: MUTED_AT, initial });

    it('applies the deletion of the sync after a link, so the state its resync releases later lists no chat', async () => {
      const store = emptySession();
      store.noteSyncAction(mute(true));
      store.noteSyncAction(deletion(true));
      store.settleSyncedDeletions();
      // The buffer releases the first-sync state once the history completes, after the resync ended.
      store.upsertChats([firstSync({ id: PHONE, muteEndTime: -1 }, MUTED_AT)]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ muteEndTime: null, deletedAt: COVERED_SEC * 1000 });
      expect(events).toEqual([]);
    });

    it('leaves it listed when the mute was made after the deletion', async () => {
      const store = emptySession();
      store.noteSyncAction({ ...mute(true), at: DELETED_AT_MS + 1000 });
      store.noteSyncAction(deletion(true));
      store.settleSyncedDeletions();
      store.upsertChats([firstSync({ id: PHONE, muteEndTime: -1 }, DELETED_AT_MS + 1000)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('applies a deletion the event buffer dropped for the update of an older action, which arrives in a later sync', async () => {
      const store = emptySession();
      store.noteSyncAction(deletion(false));
      store.noteSyncAction(mute(false));
      // The buffer takes an update after a deletion in one flush for a re-creation, and emits the update alone.
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, MUTED_AT)]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(events).toEqual([]);
    });

    it('does not apply it for an update a message made, or one an action made after the deletion', async () => {
      const store = emptySession();
      store.noteSyncAction(deletion(false));
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, DELETED_AT_MS + 1000)]);
      store.upsertChats([{ id: '628444@s.whatsapp.net', conversationTimestamp: COVERED_SEC + 10 }]);
      await settle();
      expect(store.chatDeletedAt(PHONE)).toBeNull();

      const bare = emptySession();
      bare.noteSyncAction(deletion(false));
      bare.upsertChats([{ id: PHONE }]);
      expect(bare.chatDeletedAt(PHONE)).toBeNull();

      const merged = emptySession();
      merged.noteSyncAction(deletion(false));
      // A message's own fields merged onto the action's: the update holds a field no action made.
      merged.upsertChats([{ ...datedBy({ id: PHONE, muteEndTime: -1 }, MUTED_AT), unreadCount: 1 }]);
      await settle();
      expect(merged.chatDeletedAt(PHONE)).toBeNull();
    });
  });

  describe('a deletion the session saw of a chat it holds nothing of', () => {
    const OLD_AT = LINKED_AT_MS - 60_000;
    const stranger = () => {
      const store = emptySession();
      store.setLinkedAt(LINKED_AT_MS);
      return store;
    };

    it('leaves no row for one made before the link, as the sync after a link leaves none', async () => {
      const store = stranger();
      store.noteSyncAction(deletion(false, PHONE, OLD_AT));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toBeUndefined();
      expect(store.chatDeletedAt(PHONE)).toBeNull();
    });

    it('marks one made after the link, as a message it covered may still come', async () => {
      const store = stranger();
      store.noteSyncAction(deletion(false, PHONE, LINKED_AT_MS + 1000));
      store.removeChats([PHONE]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: COVERED_SEC * 1000 });
    });

    it('marks one made before the link of a chat the session holds, or that the sync brought a state of', async () => {
      const held = stranger();
      held.upsertChats([{ id: PHONE, conversationTimestamp: COVERED_SEC - 50 }]);
      held.noteSyncAction(deletion(false, PHONE, OLD_AT));
      held.removeChats([PHONE]);
      await settle();
      expect(held.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);

      const carried = stranger();
      carried.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT - 1000 });
      carried.noteSyncAction(deletion(false, PHONE, OLD_AT));
      carried.removeChats([PHONE]);
      await settle();
      expect(carried.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    // A collection synced late replays an account's actions one collection at a time, so the deletion of a chat can come
    // in one flush and a pin, mute or archive an older action made of it in a later one.
    it.each([
      ['the same spelling', PHONE, PHONE],
      ['the other spelling', LID, PHONE],
      ['the other spelling, the lid second', PHONE, LID],
    ])('hides the chat for a state of it a later flush brings, under %s', async (_label, deletedAs, stateOf) => {
      const store = stranger();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.noteSyncAction(deletion(false, deletedAs, OLD_AT));
      store.removeChats([deletedAs]);
      store.noteSyncAction({ type: 'pin_v1', id: stateOf, at: OLD_AT - 1000 });
      store.upsertChats([datedBy({ id: stateOf, pinned: PINNED }, OLD_AT - 1000)]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ pinned: false, deletedAt: COVERED_SEC * 1000 });
      expect(events).toEqual([]);
    });

    it('lists the chat for a state an action made after the deletion, as it was made on a chat that existed', async () => {
      const store = stranger();
      store.noteSyncAction(deletion(false, PHONE, OLD_AT));
      store.removeChats([PHONE]);
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT + 1000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT + 1000)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('forgets a deletion it kept once a later one of the chat was applied, which an older state cannot date back', async () => {
      const store = stranger();
      const older = { ...deletion(false, PHONE, OLD_AT), messageRange: { lastMessageTimestamp: COVERED_SEC - 3000 } };
      // Kept, not applied: the chat was deleted before the link and the session holds nothing of it.
      store.noteSyncAction(older);
      store.removeChats([PHONE]);
      // The chat is deleted again after the link.
      store.noteSyncAction(deletion(false, PHONE, LINKED_AT_MS + 1000));
      store.removeChats([PHONE]);
      await settle();
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);

      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT - 1000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT - 1000)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: COVERED_SEC * 1000 });
    });

    // The collection a reconnect resyncs is the one whose key was missing: the deletion's own collection is saved at its
    // version and is not replayed, so the deletion is only known from before.
    it('keeps the deletions it kept across the end of a socket of the same link', async () => {
      const store = stranger();
      store.noteSyncAction(deletion(false, PHONE, OLD_AT));
      store.removeChats([PHONE]);
      store.endSyncActions(false);
      store.setLinkedAt(LINKED_AT_MS);
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT - 1000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT - 1000)]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    it('forgets them once the device is linked again, whose account state they are not', async () => {
      const store = stranger();
      store.noteSyncAction(deletion(false, PHONE, OLD_AT));
      store.removeChats([PHONE]);
      store.endSyncActions(false);
      store.setLinkedAt(LINKED_AT_MS + 600_000);
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT - 1000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT - 1000)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
    });

    it('keeps a deletion of the sync after a link of a chat it holds nothing of, for a state a later collection brings', async () => {
      const store = stranger();
      store.noteSyncAction(deletion(true, PHONE, OLD_AT));
      store.settleSyncedDeletions();
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT - 1000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT - 1000)]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ pinned: false, deletedAt: COVERED_SEC * 1000 });
      expect(events).toEqual([]);
    });

    it('goes by the newest deletion it kept under the spellings of one chat', async () => {
      const store = stranger();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.noteSyncAction(deletion(false, PHONE, OLD_AT - 20_000));
      store.removeChats([PHONE]);
      store.noteSyncAction(deletion(false, LID, OLD_AT));
      store.removeChats([LID]);
      // Made between the two: the later deletion came after it, and covered it.
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT - 10_000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT - 10_000)]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    it('applies a kept deletion for a state stamped as late as the deletion, and not for a state stamped after it', async () => {
      const equal = stranger();
      equal.noteSyncAction(deletion(false, PHONE, OLD_AT));
      equal.removeChats([PHONE]);
      equal.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT });
      equal.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT)]);
      await settle();
      expect(equal.listChats()).toEqual([]);
      expect(equal.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);

      // One field an older action set and one a newer: the newer one is a change made after the deletion, whichever
      // the update's stamps alone say (only the older action was noted).
      const mixed = stranger();
      mixed.noteSyncAction(deletion(false, PHONE, OLD_AT));
      mixed.removeChats([PHONE]);
      mixed.noteSyncAction({ type: 'mute', id: PHONE, at: OLD_AT - 1000 });
      mixed.upsertChats([
        {
          ...datedBy({ id: PHONE, muteEndTime: -1 }, OLD_AT - 1000),
          ...datedBy({ id: PHONE, pinned: PINNED }, OLD_AT + 1000),
        },
      ]);
      await settle();
      expect(mixed.chatDeletedAt(PHONE)).toBeNull();
      expect(mixed.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('leaves a chat a history chunk listed after the deletion, newer than it, when an older state comes', async () => {
      const store = stranger();
      store.noteSyncAction(deletion(false, PHONE, OLD_AT));
      store.removeChats([PHONE]);
      store.upsertChats([{ id: PHONE, conversationTimestamp: COVERED_SEC + 100 }], true);
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT - 1000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT - 1000)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('leaves a chat a live update re-created, whose message is still on its way, when an older state comes', async () => {
      const store = stranger();
      store.noteSyncAction(deletion(false, PHONE, OLD_AT));
      store.removeChats([PHONE]);
      store.upsertChats([{ id: PHONE, unreadCount: 1 }]);
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT - 1000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT - 1000)]);
      expect(store.chatDeletedAt(PHONE)).toBeNull();

      store.recordMessage(message(PHONE, '3EB0THEIRS', COVERED_SEC + 100, false), 'text');
      await settle();
      expect(store.listChats()).toMatchObject([{ id: LISTED, unreadCount: 1 }]);
    });
  });

  // The buffer drops a chat's deletion for an update of the very same id that follows it in a flush, and keeps it for an
  // update of another spelling of the chat: then the deletion arrives as well, and applies once, with its own date.
  describe('a deletion and an older update of the other spelling of one chat, in one flush', () => {
    const MUTED_AT = DELETED_AT_MS - 5000;
    const twinned = () => {
      const store = listedChat();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.noteSyncAction(deletion(false, LID, DELETED_AT_MS));
      // The update comes first in the flush, then the deletion the buffer kept.
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, MUTED_AT)]);
      return store;
    };

    it('dates the deletion by the message it covered, as the event of the deletion itself does', async () => {
      const store = twinned();
      store.removeChats([LID]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ muteEndTime: null, deletedAt: COVERED_SEC * 1000 });
    });

    it('leaves a chat that holds a newer message listed, through the event of the deletion too', async () => {
      const store = listedChat();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(message(PHONE, '3EB0NEWER', COVERED_SEC + 30, false), 'text');
      store.noteSyncAction(deletion(false, LID, DELETED_AT_MS));
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, MUTED_AT)]);
      store.removeChats([LID]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
      expect(fake.get(SID, PHONE)).toMatchObject({ muteEndTime: -1 });
    });
  });

  // The buffer releases a first-sync update ahead of its window's events and takes no deletion out of the window for it: the
  // update can apply the deletion before the deletion's own event comes, which must date itself the same way.
  describe('a first-sync update released ahead of the event of a deletion it follows', () => {
    const MUTED_AT = DELETED_AT_MS - 5000;
    const flush = (store: BaileysSessionStore) => {
      store.noteSyncAction({ type: 'mute', id: PHONE, at: MUTED_AT, initial: true });
      store.noteSyncAction(deletion(false));
      store.upsertChats([firstSync({ id: PHONE, muteEndTime: -1 }, MUTED_AT)]);
      store.removeChats([PHONE]);
    };

    it('dates the deletion by the message it covered, so a later message re-creates the chat', async () => {
      const store = emptySession();
      flush(store);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);

      store.recordMessage(message(PHONE, '3EB0SENTAFTER', COVERED_SEC + 30), 'text');
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('leaves a chat that holds a newer message listed through the event of the deletion', async () => {
      const store = listedChat();
      store.recordMessage(message(PHONE, '3EB0NEWER', COVERED_SEC + 30, false), 'text');
      flush(store);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('does not apply it again for a later update once a message of its own second re-created the chat', async () => {
      const store = emptySession();
      const earlier = COVERED_SEC * 1000 - 5000;
      // Made within the second of the newest message it covered: a message of that second observed later is newer.
      store.noteSyncAction({ ...deletion(false), at: COVERED_SEC * 1000 + 400 });
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, earlier)]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);

      store.recordMessage(message(PHONE, '3EB0SAMESECOND', COVERED_SEC, false), 'text');
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, earlier)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('does not apply the deletion again for the next update of the chat', async () => {
      const store = emptySession();
      flush(store);
      store.recordMessage(message(PHONE, '3EB0SENTAFTER', COVERED_SEC + 30), 'text');
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, MUTED_AT)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('keeps the later date a send the session stamped gave the deletion, through the event of the deletion', async () => {
      const OWN = '3EB0OWNSEND';
      const store = listedChat();
      store.recordMessage(message(PHONE, OWN, COVERED_SEC + 2), 'text');
      store.noteSyncAction({ type: 'mute', id: PHONE, at: MUTED_AT, initial: true });
      store.noteSyncAction({
        ...deletion(false),
        messageRange: { lastMessageTimestamp: COVERED_SEC, messages: [{ key: { id: OWN } }] },
      });
      store.upsertChats([firstSync({ id: PHONE, muteEndTime: -1 }, MUTED_AT)]);
      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 2) * 1000);

      // The event no longer finds the send it named: the update dropped it with the chat.
      store.removeChats([PHONE]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 2) * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: (COVERED_SEC + 2) * 1000 });
    });
  });

  // The mapping of a lid to its phone can arrive in the middle of a sync, after an action of the chat was noted under the
  // lid and before the deletion is weighed against it.
  describe('an action noted under a lid before its phone was mapped', () => {
    const OLD_AT = LINKED_AT_MS - 60_000;

    it('counts as a state of the chat the deletion of the sync after a link hides', async () => {
      const store = emptySession();
      store.setLinkedAt(LINKED_AT_MS);
      store.noteSyncAction({ type: 'mute', id: LID, at: OLD_AT - 1000, initial: true });
      store.noteSyncAction(deletion(true, LID, OLD_AT));
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.settleSyncedDeletions();
      store.upsertChats([firstSync({ id: LID, muteEndTime: -1 }, OLD_AT - 1000)]);
      await settle();

      expect(store.listChats()).toEqual([]);
    });

    it('counts as a change of the chat after the deletion, which the deletion did not cover', async () => {
      const store = listedChat();
      store.noteSyncAction({ type: 'pin_v1', id: LID, at: DELETED_AT_MS + 1000 });
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });
  });

  it('uses a reported date once: the next deletion of the chat with none is dated on arrival', () => {
    const store = listedChat();
    store.noteSyncAction(deletion(false));
    store.removeChats([PHONE]);
    store.recordMessage(message(PHONE, '3EB0BACK', COVERED_SEC + 30), 'text');

    store.removeChats([PHONE]);

    expect(store.chatDeletedAt(PHONE)).toBe(ARRIVED_MS);
  });

  it('applies the deletions of the sync after a link once its resync ends, and reports no state they clear', async () => {
    const store = listedChat();
    store.upsertChats([{ id: PHONE, muteEndTime: -1, archived: true }]);
    await settle();
    events.length = 0;

    store.noteSyncAction(deletion(true));
    expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    store.settleSyncedDeletions();
    await settle();

    expect(store.listChats()).toEqual([]);
    expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    expect(events).toEqual([]);
    expect(fake.get(SID, PHONE)).toMatchObject({ muteEndTime: null, archived: false });
    // Nothing is left to settle.
    store.settleSyncedDeletions();
    expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
  });

  it.each([
    ['a message newer than the deletion covered', PHONE],
    ['that message under its phone while the deletion names its lid', LID],
  ])('leaves a chat that holds %s', async (_label, deleted) => {
    for (const initial of [true, false]) {
      const store = listedChat();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(message(PHONE, '3EB0NEWER', COVERED_SEC + 60, false), 'text');
      store.noteSyncAction(deletion(initial, deleted));
      if (initial) store.settleSyncedDeletions();
      else store.removeChats([deleted]);
      await settle();

      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
      expect(store.chatDeletedAt(PHONE)).toBeNull();
    }
  });

  it('leaves a chat changed after the deletion was made, a change its resync brought later included', async () => {
    for (const initial of [true, false]) {
      const store = listedChat();
      // A deletion syncs in regular_high, ahead of an archive made after it, which syncs in regular_low.
      store.noteSyncAction(deletion(initial));
      store.noteSyncAction({ type: 'archive', id: PHONE, at: DELETED_AT_MS + 1000 });
      if (initial) store.settleSyncedDeletions();
      else store.removeChats([PHONE]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
    }
    // A change made before the deletion leaves it to apply.
    const store = listedChat();
    store.noteSyncAction({ type: 'archive', id: PHONE, at: DELETED_AT_MS - 1000 });
    store.noteSyncAction(deletion(true));
    store.settleSyncedDeletions();
    expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
  });

  it('takes a mute or archive an action made before the link brought as the account state, never as a change', async () => {
    const store = listedChat();
    store.setLinkedAt(LINKED_AT_MS);

    store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1, archived: true }, LINKED_AT_MS - 60_000)]);
    await settle();
    expect(events).toEqual([]);
    expect(store.listChats()).toEqual([expect.objectContaining({ id: LISTED, muted: true, archived: true })]);

    // One made after the link is a change, as is one the library does not date.
    store.upsertChats([datedBy({ id: PHONE, archived: false }, LINKED_AT_MS + 60_000)]);
    store.upsertChats([{ id: PHONE, muteEndTime: null }]);
    await settle();
    expect(events).toEqual([
      { chatId: LISTED, muted: true, muteExpiration: 0, archived: false },
      { chatId: LISTED, muted: false, archived: false },
    ]);
  });

  it('reports a change the event buffer merged into an update an action made before the link brought', async () => {
    const store = listedChat();
    store.setLinkedAt(LINKED_AT_MS);
    store.upsertChats([{ id: PHONE, archived: true }]);
    await settle();
    events.length = 0;

    // The account's archive, synced late, with the unarchive of a message in the same flush merged onto it, as the
    // buffer merges them: the archive's record stays on a field that no longer holds its value.
    store.upsertChats([
      Object.assign(datedBy({ id: PHONE, archived: true }, LINKED_AT_MS - 60_000), {
        archived: false,
        readOnly: false,
        conversationTimestamp: COVERED_SEC + 60,
      }),
    ]);
    await settle();

    expect(events).toEqual([{ chatId: LISTED, muted: false, archived: false }]);
  });

  it('counts as the change only the fields of a merged update that no action made before the link set', async () => {
    const store = listedChat();
    store.setLinkedAt(LINKED_AT_MS);

    // An archive made after the link, with the account's mute merged in after it.
    store.upsertChats([
      Object.assign(
        datedBy({ id: PHONE, archived: true }, LINKED_AT_MS + 60_000),
        datedBy({ id: PHONE, muteEndTime: -1 }, LINKED_AT_MS - 60_000),
      ),
    ]);
    await settle();
    expect(events).toEqual([{ chatId: LISTED, muted: true, muteExpiration: 0, archived: true }]);

    // The account's mute with a pin made after the link, which is never reported: nothing a client is told of.
    events.length = 0;
    const pinned = listedChat();
    pinned.setLinkedAt(LINKED_AT_MS);
    pinned.upsertChats([
      Object.assign(
        datedBy({ id: PHONE, muteEndTime: -1 }, LINKED_AT_MS - 60_000),
        datedBy({ id: PHONE, pinned: LINKED_AT_MS + 60_000 }, LINKED_AT_MS + 60_000),
      ),
    ]);
    await settle();
    expect(events).toEqual([]);
    expect(pinned.listChats()).toEqual([expect.objectContaining({ id: LISTED, muted: true, pinned: true })]);
  });

  describe('a change the event buffer merged into the chat of a history chunk', () => {
    const chunkWith = (change: Partial<Chat>, at: number): Partial<Chat> =>
      Object.assign({ id: PHONE, conversationTimestamp: COVERED_SEC, unreadCount: 2 }, datedBy(change, at));
    const afterChunk = async () => {
      const store = listedChat();
      store.setLinkedAt(LINKED_AT_MS);
      // An earlier chunk told the chat's state at the link.
      store.upsertChats([{ id: PHONE, muteEndTime: 0, archived: false }], true);
      await settle();
      events.length = 0;
      return store;
    };

    it('is reported and kept when an action made it after the link, though the chunk had told the field', async () => {
      const store = await afterChunk();

      store.upsertChats([chunkWith({ muteEndTime: -1 }, LINKED_AT_MS + 60_000)], true);
      await settle();

      expect(events).toEqual([{ chatId: LISTED, muted: true, muteExpiration: 0, archived: false }]);
      expect(fake.get(SID, PHONE)).toMatchObject({ muteEndTime: -1 });
    });

    it('is reported and kept as the echo of a write of the gateway, though the phone dates the link after it', async () => {
      const store = await afterChunk();
      store.noteOwnChatWrite(PHONE, 'muteEndTime');

      store.upsertChats([chunkWith({ muteEndTime: -1 }, LINKED_AT_MS - 5_000)], true);
      await settle();

      expect(events).toEqual([{ chatId: LISTED, muted: true, muteExpiration: 0, archived: false }]);
      expect(fake.get(SID, PHONE)).toMatchObject({ muteEndTime: -1 });
    });

    it('is no change of an action once another update changed the field it set', async () => {
      const store = await afterChunk();

      store.upsertChats(
        [Object.assign(chunkWith({ muteEndTime: -1 }, LINKED_AT_MS + 60_000), { muteEndTime: 1_900_000_000_000 })],
        true,
      );
      await settle();

      expect(events).toEqual([]);
      expect(fake.get(SID, PHONE)).toMatchObject({ muteEndTime: null });
    });

    it('is the state of the link, and no change, when an action made it before', async () => {
      const store = await afterChunk();

      store.upsertChats([chunkWith({ muteEndTime: -1 }, LINKED_AT_MS - 60_000)], true);
      await settle();

      expect(events).toEqual([]);
      expect(fake.get(SID, PHONE)).toMatchObject({ muteEndTime: null });
    });

    it.each([
      [
        'archive',
        { archived: true },
        { muteEndTime: -1 },
        { chatId: LISTED, muted: true, muteExpiration: 0, archived: true },
      ],
      [
        'mute',
        { muteEndTime: -1 },
        { archived: true },
        { chatId: LISTED, muted: true, muteExpiration: 0, archived: true },
      ],
    ])(
      'tells the whole state of the chat when the %s is the change and the chunk tells the other field',
      async (_label, change, told, reported) => {
        const store = listedChat();
        store.setLinkedAt(LINKED_AT_MS);

        store.upsertChats([Object.assign(chunkWith(change, LINKED_AT_MS + 60_000), told)], true);
        await settle();

        expect(events).toEqual([reported]);
        expect(fake.get(SID, PHONE)).toMatchObject({ muteEndTime: -1, archived: true });
      },
    );
  });

  describe('a chat the listing holds by its stored message only', () => {
    const OWN_LID = '484848@lid';
    /** The session after a restart: no chat records, the newest stored message of the chat listed under its lid. */
    const restarted = async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: OWN_LID, pn: PHONE }]);
      // The chat's state was persisted before, under its phone, which is the state key of a lid that resolves.
      await fake.remember(SID, PHONE, { archived: true });
      store.seedStoredPreviews([{ chatId: OWN_LID, id: '3EB0STORED', fromMe: false, timestamp: COVERED_SEC }]);
      return store;
    };

    it('takes a change under the id it is listed by, with no second row for its phone', async () => {
      const store = await restarted();

      store.upsertChats([{ id: OWN_LID, archived: false }]);
      await settle();

      expect(store.listChats().map(chat => chat.id)).toEqual([OWN_LID]);
      expect(events).toEqual([{ chatId: OWN_LID, muted: false, archived: false }]);
    });

    it('reports its deletion by the id it is listed by', async () => {
      const store = await restarted();
      store.setLinkedAt(LINKED_AT_MS);

      store.removeChats([OWN_LID]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(events).toEqual([{ chatId: OWN_LID, muted: false, archived: false }]);
    });
  });

  it('reports a change whatever its date while the link time is unknown', async () => {
    const store = listedChat();

    store.upsertChats([datedBy({ id: PHONE, archived: true }, LINKED_AT_MS - 60_000)]);
    await settle();

    expect(events).toEqual([{ chatId: LISTED, muted: false, archived: true }]);
  });

  it('reports no state a deletion made before the link clears, and does for one made after', async () => {
    for (const [at, reported] of [
      [LINKED_AT_MS - 1000, []],
      [LINKED_AT_MS + 1000, [{ chatId: LISTED, muted: false, archived: false }]],
    ] as const) {
      events = [];
      const store = listedChat();
      store.setLinkedAt(LINKED_AT_MS);
      store.upsertChats([{ id: PHONE, archived: true }]);
      await settle();
      events.length = 0;

      store.noteSyncAction(deletion(false, PHONE, at));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(events).toEqual(reported);
    }
  });

  describe('the echo of a chat write of its own, dated by this machine against the link time of the phone', () => {
    // As the echo of a write made just after the link is where the phone's clock is ahead of this machine's.
    const SKEWED_AT = LINKED_AT_MS - 5_000;
    const OTHER = '628444@s.whatsapp.net';
    const WINDOW_MS = 130_000;
    const muteAndArchive = () => datedBy({ id: PHONE, muteEndTime: -1, archived: true }, SKEWED_AT);

    it('is reported as a change for a chat the gateway just wrote, and is the account state for any other', async () => {
      const own = listedChat();
      own.setLinkedAt(LINKED_AT_MS);
      own.noteOwnChatWrite(PHONE, 'muteEndTime');
      own.noteOwnChatWrite(PHONE, 'archived');
      own.upsertChats([muteAndArchive()]);
      await settle();
      expect(events).toEqual([{ chatId: LISTED, muted: true, muteExpiration: 0, archived: true }]);

      events.length = 0;
      const account = listedChat();
      account.setLinkedAt(LINKED_AT_MS);
      account.upsertChats([muteAndArchive()]);
      await settle();
      expect(events).toEqual([]);

      const other = listedChat();
      other.upsertChats([{ id: OTHER, conversationTimestamp: COVERED_SEC - 50 }]);
      other.setLinkedAt(LINKED_AT_MS);
      other.noteOwnChatWrite(PHONE, 'archived');
      other.upsertChats([datedBy({ id: OTHER, archived: true }, SKEWED_AT)]);
      await settle();
      expect(events).toEqual([]);
    });

    it.each([
      ['its lid', LID, PHONE],
      ['its phone', PHONE, LID],
    ])(
      'is awaited under the other spelling of the chat than %s, which the write was keyed to',
      async (_, keyed, echoed) => {
        const store = listedChat();
        store.addLidMappings([{ lid: LID, pn: PHONE }]);
        store.setLinkedAt(LINKED_AT_MS);
        store.noteOwnChatWrite(keyed, 'archived');
        store.upsertChats([datedBy({ id: echoed, archived: true }, SKEWED_AT)]);
        await settle();
        expect(events.map(event => event.archived)).toEqual([true]);
      },
    );

    it.each([
      ['inside the window of the write', WINDOW_MS - 1_000, [{ chatId: LISTED, muted: false, archived: true }]],
      ['after it', WINDOW_MS + 1_000, []],
    ])('is a change only %s', async (_when, later, reported) => {
      const store = listedChat();
      store.setLinkedAt(LINKED_AT_MS);
      store.noteOwnChatWrite(PHONE, 'archived');
      jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS + later);
      store.upsertChats([datedBy({ id: PHONE, archived: true }, SKEWED_AT)]);
      await settle();
      expect(events).toEqual(reported);
    });

    it.each([
      ['a mute', 'archived', { muteEndTime: -1 }],
      ['an archive', 'muteEndTime', { archived: true }],
      ['a mute', 'pinned', { muteEndTime: -1 }],
    ] as const)(
      'leaves %s an older action made as the account state when the write was of %s',
      async (_, written, older) => {
        const store = listedChat();
        store.setLinkedAt(LINKED_AT_MS);
        store.noteOwnChatWrite(PHONE, written);
        store.upsertChats([datedBy({ id: PHONE, ...older }, SKEWED_AT)]);
        await settle();
        expect(events).toEqual([]);
      },
    );

    it('applies a deletion an older action made as the account state when the gateway wrote an archive of the chat', async () => {
      const store = listedChat();
      store.setLinkedAt(LINKED_AT_MS);
      store.upsertChats([{ id: PHONE, archived: true }]);
      await settle();
      events.length = 0;

      // The gateway archived the chat, which opens no window for a deletion: one an older action made is the account's
      // state, quietly applied.
      store.noteOwnChatWrite(PHONE, 'archived');
      store.noteSyncAction(deletion(false, PHONE, SKEWED_AT));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(events).toEqual([]);
    });

    it('hides a chat the gateway deleted as a deletion made now, and reports the state it clears', async () => {
      for (const [written, reported] of [
        [true, [{ chatId: LISTED, muted: false, archived: false }]],
        [false, []],
      ] as const) {
        events = [];
        const store = listedChat();
        store.setLinkedAt(LINKED_AT_MS);
        store.upsertChats([{ id: PHONE, archived: true }]);
        await settle();
        events.length = 0;

        if (written) store.noteOwnChatWrite(PHONE, 'deletion');
        store.noteSyncAction(deletion(false, PHONE, SKEWED_AT));
        store.removeChats([PHONE]);
        await settle();

        expect(store.listChats()).toEqual([]);
        expect(events).toEqual(reported);
      }
    });

    it('marks a deletion the gateway wrote of a chat it holds nothing of, as a message it covered may still come', async () => {
      const store = emptySession();
      store.setLinkedAt(LINKED_AT_MS);
      store.noteOwnChatWrite(PHONE, 'deletion');
      store.noteSyncAction(deletion(false, PHONE, SKEWED_AT));
      store.removeChats([PHONE]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });
  });

  it('dates a deletion by the newer of the last message and the last system message it covered', () => {
    const store = listedChat();
    store.noteSyncAction({
      ...deletion(false),
      messageRange: { lastMessageTimestamp: COVERED_SEC - 20, lastSystemMessageTimestamp: COVERED_SEC },
    });
    store.removeChats([PHONE]);

    expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
  });

  it('settles no deletion of a chat the session holds nothing of: no row, no event', async () => {
    const UNKNOWN = '628999@s.whatsapp.net';
    const store = listedChat();
    store.noteSyncAction(deletion(true, UNKNOWN));
    store.noteSyncAction(deletion(true, '628998@s.whatsapp.net'));
    store.noteSyncAction(deletion(true));
    store.settleSyncedDeletions();
    await settle();

    expect(fake.get(SID, UNKNOWN)).toBeUndefined();
    expect(fake.get(SID, '628998@s.whatsapp.net')).toBeUndefined();
    expect(store.chatDeletedAt(UNKNOWN)).toBeNull();
    expect(events).toEqual([]);
    // The chat it holds, in the same sync, is deleted.
    expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
  });

  it('when the socket ends, settles the deletions of a sync after a link and drops the dates its buffer held', () => {
    const store = listedChat();
    store.noteSyncAction(deletion(true));
    store.noteSyncAction(deletion(false, LID));
    store.endSyncActions(true);

    expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    // A later chats.delete of the lid comes with no date of its own.
    store.removeChats([LID]);
    expect(store.chatDeletedAt(LID)).toBe(ARRIVED_MS);

    // A refused link's: nothing of its account is applied, then or later.
    const refused = listedChat();
    refused.noteSyncAction(deletion(true));
    refused.endSyncActions(false);
    refused.settleSyncedDeletions();
    expect(refused.chatDeletedAt(PHONE)).toBeNull();
    expect(refused.listChats().map(chat => chat.id)).toEqual([LISTED]);
  });

  it('ignores an action without a chat, a type or any date', () => {
    const store = listedChat();
    store.noteSyncAction({ type: 'deleteChat' });
    store.noteSyncAction({
      type: 'deleteChat',
      at: DELETED_AT_MS,
      messageRange: { lastMessageTimestamp: COVERED_SEC },
    });
    store.noteSyncAction({ ...deletion(true), id: undefined });
    store.noteSyncAction({ id: PHONE });
    store.noteSyncAction({ type: 'deleteChat', id: PHONE, at: 0, messageRange: null, initial: true });
    store.noteSyncAction({ type: 'mute', id: PHONE, at: 0 });
    store.settleSyncedDeletions();

    expect(store.chatDeletedAt(PHONE)).toBeNull();
    expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
  });
});
