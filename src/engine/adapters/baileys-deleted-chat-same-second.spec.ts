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

const DEFAULT_CHAT_STATE = { muteEndTime: null, archived: false, pinned: false, deletedAt: null, deletionFloor: null };

/**
 * In-memory ChatStateStore. With `foldDelayMs` a fold lands after the caller returns, as the real store's
 * does on its write chain, and a forget queues behind it on the same chain.
 */
class FakeChatStateStore implements ChatStateStore {
  readonly rows = new Map<string, ChatStateValue>();
  private chain: Promise<void> = Promise.resolve();
  /** Resolves once every write under way has landed, however long a loaded machine takes over the delays. */
  async landed(): Promise<void> {
    for (let last: Promise<void> | undefined; last !== this.chain; await last) last = this.chain;
  }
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
  /** As the real store: a patch that may not create a row and only restates defaults writes nothing where none is. */
  private write(s: string, c: string, patch: Partial<ChatStateValue>, create = true): void {
    const held = this.rows.get(this.key(s, c));
    const restatesDefaults = (Object.keys(DEFAULT_CHAT_STATE) as (keyof typeof DEFAULT_CHAT_STATE)[]).every(
      f => !Object.hasOwn(patch, f) || (patch[f] ?? DEFAULT_CHAT_STATE[f]) === DEFAULT_CHAT_STATE[f],
    );
    if (!held && !create && restatesDefaults) return;
    const existing = held ?? {
      muteEndTime: null,
      archived: false,
      pinned: false,
      observed: [],
    };
    const observed = [...new Set([...(existing.observed ?? []), ...(Object.keys(patch) as ChatStateField[])])];
    this.rows.set(this.key(s, c), { ...existing, ...patch, observed, updatedAt: ++this.clock });
  }
  remember(s: string, c: string, patch: Partial<ChatStateValue>, create = true): Promise<void> {
    // A write that follows lands behind the fold and the forget still to land, as the real store's does on its chain.
    if (!this.foldDelayMs) {
      this.write(s, c, patch, create);
      return Promise.resolve();
    }
    this.chain = this.chain.then(() => this.write(s, c, patch, create));
    return this.chain;
  }
  /** What each chat holds unread, for {@link BaileysSessionStore.seedUnread} of a restart. */
  readonly unread = new Map<string, number>();
  rememberUnread(_s: string, chatId: string, unreadCount: number): void {
    this.unread.set(chatId, unreadCount);
  }
  reload(): Promise<void> {
    return Promise.resolve();
  }
  clearSession(): Promise<void> {
    return Promise.resolve();
  }
  fold(s: string, c: string, twins: string[], patch: Partial<ChatStateValue>, create = true): Promise<void> {
    const apply = (): Promise<void> => {
      const found = twins.filter(t => this.rows.has(this.key(s, t)));
      const merged = mergeTwinStates([c, ...found].flatMap(t => this.get(s, t) ?? []));
      for (const t of found) this.rows.delete(this.key(s, t));
      // As the real store: a fold that finds a twin writes the merged row, one that finds none is a plain patch.
      this.write(s, c, { ...(merged ?? {}), ...patch }, found.length ? true : create);
      return Promise.resolve();
    };
    if (!this.foldDelayMs) return apply();
    this.chain = this.chain.then(() => new Promise<void>(resolve => setTimeout(resolve, this.foldDelayMs))).then(apply);
    return this.chain;
  }
  forget(s: string, chatIds: string[]): Promise<void> {
    const drop = (): void => {
      for (const c of chatIds) this.rows.delete(this.key(s, c));
    };
    // The real store drops its cached entry at once, and a write that follows lands after its table row is dropped; with
    // a fold still to land, the row goes behind it.
    if (!this.foldDelayMs) {
      drop();
      return Promise.resolve();
    }
    this.chain = this.chain.then(drop);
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
    const fake = new FakeChatStateStore(foldDelayMs);
    const store = new BaileysSessionStore(undefined, SID, fake);
    store.upsertChats([{ id: PHONE, conversationTimestamp: 1_799_990_000 }]);
    const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
    store.removeChats([PHONE]);
    return { store, now, fake };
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
    // The date stays as the floor of the chat's messages, held under the second of the message that re-created it.
    expect(store.chatDeletedAt(PHONE)).toBe(Math.floor((DELETED_AT_MS + 500) / 1000) * 1000 - 1);
  });

  it.each([
    ['of its own second, in the session that saw the deletion', false, 500],
    ['of its own second, after a restart', true, 500],
    ['of a later second, in the session that saw the deletion', false, 2000],
    ['of a later second, after a restart', true, 2000],
  ])(
    'applies no update of the second before the deletion, and one of its own second, once a message %s re-created the chat',
    async (_label, restart, after) => {
      const { store, now, fake } = deletedChat();
      now.mockReturnValue(DELETED_AT_MS + after);
      store.recordMessage(message('3EB0SENTAFTERTHEDELETE', DELETED_AT_MS + after), 'text');
      await settle();
      const second = Math.floor(DELETED_AT_MS / 1000);
      const pinnedOf = (of: BaileysSessionStore) => of.listChats().map(chat => chat.pinned);
      let chat = store;
      if (restart) {
        chat = new BaileysSessionStore(undefined, SID, fake);
        chat.recordMessage(message('3EB0SENTNEXTSECOND', DELETED_AT_MS + after + 2000), 'text');
        await settle();
      }

      chat.upsertChats([{ id: PHONE, conversationTimestamp: second - 1, pinned: 1 }]);
      await settle();
      expect(pinnedOf(chat)).toEqual([false]);

      chat.upsertChats([{ id: PHONE, conversationTimestamp: second, pinned: 1 }]);
      await settle();
      expect(pinnedOf(chat)).toEqual([true]);
    },
  );

  it.each([
    ['in the session that saw the deletion', false],
    ['after a restart', true],
  ])(
    'applies an update dated before the deletion to the other lid of a phone two lids hold, once a message re-created the chat, %s',
    async (_label, restart) => {
      const lids = [
        { lid: '111111111111111@lid', pn: PHONE },
        { lid: '222222222222222@lid', pn: PHONE },
      ];
      const fake = new FakeChatStateStore();
      const store = new BaileysSessionStore(undefined, SID, fake);
      store.addLidMappings(lids);
      store.upsertChats([{ id: PHONE, conversationTimestamp: 1_799_990_000 }]);
      const now = jest.spyOn(Date, 'now').mockReturnValue(DELETED_AT_MS);
      store.removeChats([PHONE]);
      now.mockReturnValue(DELETED_AT_MS + 500);
      store.recordMessage(message('3EB0SENTAFTERTHEDELETE', DELETED_AT_MS + 500), 'text');
      await settle();
      let chat = store;
      if (restart) {
        chat = new BaileysSessionStore(undefined, SID, fake);
        chat.addLidMappings(lids);
        chat.recordMessage(message('3EB0SENTNEXTSECOND', DELETED_AT_MS + 2000), 'text');
        await settle();
      }

      chat.upsertChats([{ id: lids[1].lid, conversationTimestamp: Math.floor(DELETED_AT_MS / 1000) - 5, pinned: 1 }]);
      await settle();

      expect(chat.listChats().find(listed => listed.id === lids[1].lid)?.pinned).toBe(true);
    },
  );

  // A message from the next second clears the mark by timestamp alone, but one recorded before the mark
  // reached the store used to leave it behind once it landed.
  it('clears a mark that lands after a message from the next second re-created the chat', async () => {
    const { store, now } = deletedChat(5);

    now.mockReturnValue(DELETED_AT_MS + 1500);
    store.recordMessage(message('3EB0NEXTSECOND', DELETED_AT_MS + 1500), 'text');
    await settle();

    expect(store.listChats().map(chat => chat.id)).toEqual(['628111@c.us']);
    expect(store.chatDeletedAt(PHONE)).toBe(DELETED_AT_MS);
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

  it('counts the slow message beside the one that came after it, and notes both for a restart', () => {
    const noted = jest.spyOn(FakeChatStateStore.prototype, 'rememberUnread');
    expect(unreadCount(slowImageThen(nextMessage))).toBe(2);
    expect(noted).toHaveBeenLastCalledWith(SID, PEER, 2);
  });

  it('keeps an unread mark set before the slow record lands', () => {
    const store = slowImageThen((s, now) => {
      nextMessage(s, now);
      s.upsertChats([{ id: PEER, unreadCount: -1 }]);
    });

    expect(unreadCount(store)).toBe(-1);
  });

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

    expect(store.chatDeletedAt(PHONE)).toBe(DELETED_AT_MS);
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

    // Both spellings keep the date as the floor of the chat's messages, on the one row under its state key.
    expect(store.chatDeletedAt(PHONE)).toBe(DELETED_AT_MS);
    expect(store.chatDeletedAt(LID)).toBe(DELETED_AT_MS);
    expect([...chatState.rows.values()].map(row => [row.deletedAt ?? null, row.deletionFloor])).toEqual([
      [null, DELETED_AT_MS],
    ]);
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

      expect(store.chatDeletedAt(LID)).toBe(DELETED_AT_MS);
      expect(store.chatDeletedAt('628111@c.us')).toBe(DELETED_AT_MS);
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
  // The records are dated around this moment: a setting time later than now is taken as now.
  beforeEach(() => void jest.spyOn(Date, 'now').mockReturnValue(1_800_000_001_000));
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
  /** The gateway starts a write at `at`: the library dates the echo of the write by that clock, as the write is made. */
  const writes = (
    store: BaileysSessionStore,
    at: number,
    jid: string,
    field: Parameters<BaileysSessionStore['noteOwnChatWrite']>[1],
  ): void => {
    jest.spyOn(Date, 'now').mockReturnValueOnce(at);
    store.noteOwnChatWrite(jid, field);
  };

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
      // One of that second the deletion did not name was sent after it: observed later, it is newer. The date stays as
      // the floor of the chat's messages, held under the second of the message that re-created it.
      store.recordMessage(message(PHONE, '3EB0SENTAFTER', COVERED_SEC), 'text');
      await settle();
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000 - 1);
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
      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 1) * 1000 - 1);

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

      const merged = emptySession();
      merged.noteSyncAction(deletion(false));
      // A message's own fields merged onto the action's: the update holds a field no action made.
      merged.upsertChats([{ ...datedBy({ id: PHONE, muteEndTime: -1 }, MUTED_AT), unreadCount: 1 }]);
      await settle();
      expect(merged.chatDeletedAt(PHONE)).toBeNull();
    });

    it.each<[string, (store: BaileysSessionStore) => void]>([
      ['a timer change, which tells no time', s => s.upsertChats([{ id: PHONE, ephemeralExpiration: 86_400 }])],
      ['a pin, of which the filter leaves nothing', s => s.weighDeletion(PHONE)],
    ])('applies it for an update of %s', async (_what, happen) => {
      const store = emptySession();
      store.noteSyncAction(deletion(false));
      happen(store);
      await settle();
      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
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

    // An older state noted under the lid, before its phone was mapped, is one the chat carried: the deletion is applied,
    // not kept. A state made after the deletion, which a later flush brings, still belongs to the chat as it was
    // re-created since, as it does when the deletion is the one kept.
    describe('a deletion applied for a state of the chat that an older action made', () => {
      const applied = async () => {
        const store = stranger();
        store.noteSyncAction({ type: 'mute', id: LID, at: OLD_AT - 1000 });
        store.addLidMappings([{ lid: LID, pn: PHONE }]);
        store.noteSyncAction(deletion(false, PHONE, OLD_AT));
        store.removeChats([PHONE]);
        await settle();
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
        return store;
      };

      it('lists the chat for a state an action made after it, which a later flush brings', async () => {
        const store = await applied();

        store.noteSyncAction({ type: 'archive', id: PHONE, at: OLD_AT + 1000 });
        store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT + 1000)]);
        await settle();

        // Listed by the state, which holds no message since: the date of the deletion stays the floor of its messages.
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        expect(fake.get(SID, PHONE)).toMatchObject({ archived: true, deletedAt: COVERED_SEC * 1000 });
      });

      it('lists the chat once, for each state of that flush made after it', async () => {
        const store = await applied();

        store.upsertChats([datedBy({ id: PHONE, archived: true, pinned: PINNED }, OLD_AT + 1000)]);
        await settle();

        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      });

      it('lists it once still when a message from before the deletion comes under its other spelling', async () => {
        const store = await applied();
        store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT + 1000)]);
        await settle();
        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);

        store.recordMessage(message(LID, '3EB0BEFOREDELETION', COVERED_SEC - 100, false), 'text');
        await settle();

        expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
      });

      it('lists the chat of another holder of the phone, whose message from before the deletion the session holds', async () => {
        const OTHER_LID = '777444@lid';
        const store = await applied();
        store.addLidMappings([{ lid: OTHER_LID, pn: PHONE }]);
        store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT + 1000)]);

        store.seedStoredPreviews([
          {
            chatId: OTHER_LID,
            id: '3EB0OTHERHOLDER',
            fromMe: false,
            timestamp: COVERED_SEC - 100,
            body: 'other holder',
            type: 'text',
          },
        ]);
        await settle();

        expect(store.listChats().map(chat => chat.id)).toContain(OTHER_LID);
      });

      it('lists the chat under the other spelling when a message stored from after the deletion comes with it', async () => {
        const store = await applied();
        store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT + 1000)]);

        store.seedStoredPreviews([
          {
            chatId: LID,
            id: '3EB0AFTERDELETION',
            fromMe: false,
            timestamp: COVERED_SEC + 50,
            body: 'after',
            type: 'text',
          },
        ]);
        await settle();

        expect(store.listChats().map(chat => [chat.id, chat.lastMessage])).toEqual([[LID, 'after']]);
      });

      it.each([
        ['before it', OLD_AT - 500],
        ['at the very time of it', OLD_AT],
      ])('still hides the chat for a state an action made %s', async (_when, at) => {
        const store = await applied();

        store.upsertChats([datedBy({ id: PHONE, archived: true }, at)]);
        await settle();

        expect(store.listChats()).toEqual([]);
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      });

      // The chat is deleted as of the later of its deletions, as a state made between them was made on a chat the later
      // one deleted again; one dated on arrival has no time an action can be told against.
      it.each([
        ['the later one second', [PHONE, LID]],
        ['the later one first', [LID, PHONE]],
      ])(
        'is told against the later of two deletions of the chat, one under each spelling, with %s',
        async (_order, ids) => {
          const store = stranger();
          store.noteSyncAction({ type: 'mute', id: LID, at: OLD_AT - 1000 });
          store.addLidMappings([{ lid: LID, pn: PHONE }]);
          store.noteSyncAction(deletion(false, PHONE, OLD_AT));
          store.noteSyncAction(deletion(false, LID, OLD_AT + 500));
          store.removeChats(ids);
          await settle();
          expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);

          store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT + 200)]);
          await settle();
          expect(store.listChats()).toEqual([]);

          store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT + 1000)]);
          await settle();
          expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        },
      );

      it('is told against no time when one of the deletions of the chat was dated on arrival', async () => {
        const store = stranger();
        store.noteSyncAction({ type: 'mute', id: LID, at: OLD_AT - 1000 });
        store.addLidMappings([{ lid: LID, pn: PHONE }]);
        store.noteSyncAction(deletion(false, PHONE, OLD_AT));
        store.removeChats([PHONE, LID]);
        await settle();
        expect(store.chatDeletedAt(PHONE)).not.toBeNull();

        store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT + 1000)]);
        await settle();

        expect(store.listChats()).toEqual([]);
        expect(store.chatDeletedAt(PHONE)).not.toBeNull();
      });

      it('lists the chat for the state an action made, and drops a field of the same update that no action set', async () => {
        const store = await applied();
        const mixed = datedBy({ id: PHONE, archived: true }, OLD_AT + 1000);
        mixed.pinned = PINNED;
        store.upsertChats([mixed]);
        await settle();

        // The pin is no state the account set after the deletion: the archive is, and lists the chat.
        expect(store.listChats()).toMatchObject([{ id: LISTED, archived: true, pinned: false }]);
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
        expect(fake.get(SID, PHONE)).toMatchObject({ archived: true, pinned: false });
      });

      it('still hides the chat when no field of the update was set by an action made after the deletion', async () => {
        const store = await applied();
        const mixed = datedBy({ id: PHONE, archived: true }, OLD_AT - 500);
        mixed.pinned = PINNED;
        store.upsertChats([mixed]);
        await settle();

        expect(store.listChats()).toEqual([]);
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      });

      it('still hides the chat for the echo of a write of the gateway, which keeps no deleted chat alive', async () => {
        const store = await applied();

        writes(store, OLD_AT + 1000, PHONE, 'archived');
        store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT + 1000)]);
        await settle();

        expect(store.listChats()).toEqual([]);
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      });

      // The arrival is this machine's clock, which no action of the account is told against, whenever it was made.
      it.each([
        ['before it', OLD_AT + 1000],
        ['after it', ARRIVED_MS + 60_000],
      ])(
        'dates a deletion the library reported by its id alone by its arrival, which no action can follow: a state made %s',
        async (_when, at) => {
          const store = stranger();
          store.upsertChats([{ id: PHONE, conversationTimestamp: COVERED_SEC - 50 }]);
          store.removeChats([PHONE]);

          store.upsertChats([datedBy({ id: PHONE, archived: true }, at)]);
          await settle();

          expect(store.listChats()).toEqual([]);
          expect(store.chatDeletedAt(PHONE)).toBe(ARRIVED_MS);
        },
      );

      // What the deletion reset does not come back with the state that re-created the chat: an action made before the deletion
      // was made on a chat that no longer exists, whatever flush brings it.
      it('drops a state an older action made from the update a newer one re-creates the chat by', async () => {
        const store = await applied();

        store.upsertChats([
          {
            ...datedBy({ id: PHONE, archived: true }, OLD_AT - 500),
            ...datedBy({ id: PHONE, pinned: PINNED }, OLD_AT + 1000),
          },
        ]);
        await settle();

        expect(store.listChats()).toMatchObject([{ id: LISTED, archived: false, pinned: true }]);
        expect(fake.get(SID, PHONE)).toMatchObject({ archived: false, pinned: true });
      });

      it('drops a state an older action made that comes after the update which re-created the chat', async () => {
        const store = await applied();

        store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT + 1000)]);
        store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT - 500)]);
        await settle();

        expect(store.listChats()).toMatchObject([{ id: LISTED, archived: false, pinned: true }]);
        expect(fake.get(SID, PHONE)).toMatchObject({ archived: false, pinned: true });
      });

      it('lists no chat for a state an older action made, as the only state to come after the chat was re-created', async () => {
        const store = await applied();
        store.recordMessage(message(PHONE, '3EB0AFTER', COVERED_SEC + 100, false), 'text');
        await settle();
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);

        store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT - 500)]);
        await settle();

        expect(store.listChats()).toMatchObject([{ id: LISTED, archived: false }]);
      });

      it('drops it on the way the kept deletion is applied as well', async () => {
        const store = listedChat();
        store.noteSyncAction(deletion(false, PHONE, OLD_AT));

        store.upsertChats([
          {
            ...datedBy({ id: PHONE, muteEndTime: -1 }, OLD_AT - 500),
            ...datedBy({ id: PHONE, pinned: PINNED }, OLD_AT + 1000),
          },
        ]);
        await settle();

        expect(store.listChats()).toMatchObject([{ id: LISTED, muted: false, pinned: true }]);
        expect(store.chatDeletedAt(PHONE)).toBeNull();
      });

      it('lists the chat, and keeps its state, when the state comes while the write of the mark is still on its way', async () => {
        fake = new FakeChatStateStore(5);
        const store = new BaileysSessionStore(undefined, SID, fake, event => events.push(event));
        store.setLinkedAt(LINKED_AT_MS);
        store.noteSyncAction({ type: 'mute', id: LID, at: OLD_AT - 1000 });
        store.addLidMappings([{ lid: LID, pn: PHONE }]);
        store.noteSyncAction(deletion(false, PHONE, OLD_AT));
        store.removeChats([PHONE]);
        expect(fake.get(SID, PHONE)).toBeUndefined();

        store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT + 1000)]);
        await fake.landed();
        await settle();

        // The state lands after the mark's own write, which is still on its way, and keeps what the mark wrote.
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
        expect(store.listChats()).toMatchObject([{ id: LISTED, archived: true }]);
        expect(fake.get(SID, PHONE)).toMatchObject({ archived: true, deletedAt: COVERED_SEC * 1000 });
      });

      it('lists the chat for a state made after it that a message merged a count into, and drops the count', async () => {
        const store = await applied();
        const merged = datedBy({ id: PHONE, pinned: PINNED }, OLD_AT + 1000);
        merged.unreadCount = 2;
        store.upsertChats([merged]);
        await settle();

        // A count no action set proves no chat, and a message the deletion covered is not the chat's: the pin lists it.
        expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: true, unreadCount: 0 }]);
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      });

      // Deletions of one chat are dated by the latest of them, whichever one is applied last: an older one applied over
      // the standing deletion must not date the chat back.
      describe('an older deletion of the chat, applied after a later one', () => {
        const older = () => ({
          ...deletion(false, LID, OLD_AT),
          messageRange: { lastMessageTimestamp: COVERED_SEC - 3000 },
        });
        const laterThenOlder = async () => {
          const store = stranger();
          store.noteSyncAction({ type: 'mute', id: LID, at: OLD_AT - 1000 });
          store.addLidMappings([{ lid: LID, pn: PHONE }]);
          store.noteSyncAction(deletion(false, PHONE, OLD_AT + 500));
          store.removeChats([PHONE]);
          await settle();
          store.noteSyncAction(older());
          store.removeChats([LID]);
          await settle();
          return store;
        };

        it('leaves the date of the chat, and the row, those of the later deletion', async () => {
          const store = await laterThenOlder();

          expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
          expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: COVERED_SEC * 1000 });
        });

        it('keeps a message stamped between the two deletions the deleted chat', async () => {
          const store = await laterThenOlder();
          store.recordMessage(message(PHONE, '3EB0BETWEEN', COVERED_SEC - 1000, false), 'text');
          await settle();

          expect(store.listChats()).toEqual([]);
          expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
        });

        it('keeps a state made between the two deletions told against the later one', async () => {
          const store = await laterThenOlder();
          store.upsertChats([datedBy({ id: PHONE, archived: true }, OLD_AT + 200)]);
          await settle();

          expect(store.listChats()).toEqual([]);
        });

        it('leaves a message observed since the later deletion newer than it, in its own second', async () => {
          const store = stranger();
          store.addLidMappings([{ lid: LID, pn: PHONE }]);
          store.upsertChats([{ id: PHONE, conversationTimestamp: COVERED_SEC - 50 }]);
          // Made within the second of the newest message it covered: a message of that second observed later is newer.
          store.noteSyncAction({ ...deletion(false, PHONE, COVERED_SEC * 1000 + 400) });
          store.removeChats([PHONE]);
          const order = store.nextMessageOrder();
          store.noteSyncAction({ ...older(), at: COVERED_SEC * 1000 + 100 });
          store.removeChats([LID]);

          store.recordMessage(message(PHONE, '3EB0SAMESECOND', COVERED_SEC, false), 'text', order);
          await settle();

          expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000 - 1);
          expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
        });
      });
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
      const theirs = message(PHONE, '3EB0THEIRS', COVERED_SEC + 100, false);
      store.upsertChats([{ id: PHONE, unreadCount: 1, messages: [{ message: theirs }] }]);
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: OLD_AT - 1000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, OLD_AT - 1000)]);
      expect(store.chatDeletedAt(PHONE)).toBeNull();

      store.recordMessage(theirs, 'text');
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
      // The mute was set before the deletion was made, which reset it on the phone.
      expect(fake.get(SID, PHONE)).toMatchObject({ muteEndTime: null });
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

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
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

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000 - 1);
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('does not apply the deletion again for the next update of the chat', async () => {
      const store = emptySession();
      flush(store);
      store.recordMessage(message(PHONE, '3EB0SENTAFTER', COVERED_SEC + 30), 'text');
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, MUTED_AT)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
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
      writes(store, LINKED_AT_MS - 5_000, PHONE, 'muteEndTime');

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
    // An echo comes however late the patches ahead of it in its collection let it.
    const LATE_MS = 400_000;
    const muteAndArchive = () => datedBy({ id: PHONE, muteEndTime: -1, archived: true }, SKEWED_AT);

    it('is reported as a change for a chat the gateway just wrote, and is the account state for any other', async () => {
      const own = listedChat();
      own.setLinkedAt(LINKED_AT_MS);
      writes(own, SKEWED_AT, PHONE, 'muteEndTime');
      writes(own, SKEWED_AT, PHONE, 'archived');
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
      writes(other, SKEWED_AT, PHONE, 'archived');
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
        writes(store, SKEWED_AT, keyed, 'archived');
        store.upsertChats([datedBy({ id: echoed, archived: true }, SKEWED_AT)]);
        await settle();
        expect(events.map(event => event.archived)).toEqual([true]);
      },
    );

    it.each([
      ['soon', 1_000],
      ['late, by the time the write gave it', LATE_MS],
    ])('is reported as a change when the echo comes %s', async (_when, later) => {
      const store = listedChat();
      store.setLinkedAt(LINKED_AT_MS);
      writes(store, SKEWED_AT, PHONE, 'archived');
      jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS + later);
      store.upsertChats([datedBy({ id: PHONE, archived: true }, SKEWED_AT)]);
      await settle();
      expect(events).toEqual([{ chatId: LISTED, muted: false, archived: true }]);
    });

    // The write's own resync brings the account's pending actions of the field in, so an action made before the write
    // started is still the account's, however soon it comes.
    it.each([
      ['soon', 1_000],
      ['late', LATE_MS],
    ])('is the account state when an action made before the write comes %s', async (_when, later) => {
      const store = listedChat();
      store.setLinkedAt(LINKED_AT_MS);
      writes(store, SKEWED_AT, PHONE, 'archived');
      jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS + later);
      store.upsertChats([datedBy({ id: PHONE, archived: true }, SKEWED_AT - 1)]);
      await settle();
      expect(events).toEqual([]);
    });

    it.each([
      ['a second after the write started', 1_000, [{ chatId: LISTED, muted: false, archived: true }]],
      ['more than a second after it', 1_001, []],
    ])('takes an action dated %s for the echo that comes late only on the first', async (_when, after, reported) => {
      const store = listedChat();
      store.setLinkedAt(LINKED_AT_MS);
      writes(store, SKEWED_AT, PHONE, 'archived');
      jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS + LATE_MS);
      store.upsertChats([datedBy({ id: PHONE, archived: true }, SKEWED_AT + after)]);
      await settle();
      expect(events).toEqual(reported);
    });

    it('takes the echo of the first of two writes of one field for its own when the second was noted before it came', async () => {
      const store = listedChat();
      store.setLinkedAt(LINKED_AT_MS);
      writes(store, SKEWED_AT, PHONE, 'archived');
      writes(store, SKEWED_AT + 300, PHONE, 'archived');
      jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS);
      store.upsertChats([datedBy({ id: PHONE, archived: true }, SKEWED_AT)]);
      await settle();
      expect(events).toEqual([{ chatId: LISTED, muted: false, archived: true }]);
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
        writes(store, SKEWED_AT, PHONE, written);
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
      writes(store, SKEWED_AT, PHONE, 'archived');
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

        if (written) writes(store, SKEWED_AT, PHONE, 'deletion');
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
      writes(store, SKEWED_AT, PHONE, 'deletion');
      store.noteSyncAction(deletion(false, PHONE, SKEWED_AT));
      store.removeChats([PHONE]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });
  });

  // The gateway writes a state of a chat while its deletion, made on the phone, is still on its way. The echo of that write
  // is dated by this machine's clock, after the deletion, and is no change the account made to a chat that was deleted.
  describe('the echo of a write of the gateway, which keeps no deleted chat alive', () => {
    const ECHO_AT = DELETED_AT_MS + 1_000;
    // An echo comes however late the patches ahead of it in its collection let it.
    const LATE_MS = 400_000;
    const deleted = () => {
      const store = listedChat();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.removeChats([PHONE]);
      return store;
    };

    it('applies a deletion the event buffer dropped for an update made of that echo alone', async () => {
      const store = listedChat();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      writes(store, ECHO_AT, PHONE, 'muteEndTime');
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, ECHO_AT)]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    it('does not apply it for the same update when the account made the change', async () => {
      const store = listedChat();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, ECHO_AT)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats()).toMatchObject([{ id: LISTED, muted: true }]);
    });

    it.each([
      ['mute', 'muteEndTime'],
      ['archive', 'archived'],
      ['pin_v1', 'pinned'],
      ['markChatAsRead', 'unreadCount'],
      ['clearChat', 'clear'],
      ['star', 'star'],
      ['deleteMessageForMe', 'deleteForMe'],
    ] as const)('applies a deletion made before the echo of a write of %s, which came first', async (type, field) => {
      const arrive = async (written: boolean) => {
        const store = listedChat();
        if (written) writes(store, ECHO_AT, PHONE, field);
        store.noteSyncAction({ type, id: PHONE, at: ECHO_AT });
        store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
        store.removeChats([PHONE]);
        await settle();
        return store;
      };

      // The control: the same action made by the account, after the deletion, left the chat as it was.
      const account = await arrive(false);
      expect(account.listChats().map(chat => chat.id)).toEqual([LISTED]);
      expect(account.chatDeletedAt(PHONE)).toBeNull();

      const own = await arrive(true);
      expect(own.listChats()).toEqual([]);
      expect(own.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    it('keeps a chat deleted for a read mark the gateway wrote, which sets the count alone', async () => {
      const store = deleted();
      writes(store, ECHO_AT, PHONE, 'unreadCount');
      store.upsertChats([datedBy({ id: PHONE, unreadCount: -1 }, ECHO_AT)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(store.listChats()).toEqual([]);
    });

    it.each([
      ['a phone the write was keyed to, the echo under its lid', PHONE, LID],
      ['a lid the write was keyed to, the echo under its phone', LID, PHONE],
    ])('takes the action of the other spelling of the chat for the echo: %s', async (_case, keyedTo, echoOf) => {
      const arrive = async (written: boolean) => {
        const store = listedChat();
        store.addLidMappings([{ lid: LID, pn: PHONE }]);
        if (written) writes(store, ECHO_AT, keyedTo, 'muteEndTime');
        store.noteSyncAction({ type: 'mute', id: echoOf, at: ECHO_AT });
        store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
        store.removeChats([PHONE]);
        await settle();
        return store;
      };

      // The control: the same action, made by the account, lists the chat.
      expect((await arrive(false)).chatDeletedAt(PHONE)).toBeNull();
      expect((await arrive(true)).chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    it('does not take the action of another chat for the echo of a write', async () => {
      const store = listedChat();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      writes(store, ECHO_AT, '628444@s.whatsapp.net', 'muteEndTime');
      writes(store, ECHO_AT, '999444@lid', 'muteEndTime');
      store.noteSyncAction({ type: 'mute', id: PHONE, at: ECHO_AT });
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.removeChats([PHONE]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
    });

    it('walks no more of the lid mappings for an action or an update once the gateway has written a chat', () => {
      const walks = (written: boolean): number => {
        const store = emptySession();
        store.addLidMappings(
          Array.from({ length: 200 }, (_, i) => ({
            lid: `${900000 + i}@lid`,
            pn: `${62810000000 + i}@s.whatsapp.net`,
          })),
        );
        if (written) store.noteOwnChatWrite('62810000007@s.whatsapp.net', 'muteEndTime');
        const walk = jest.spyOn((store as unknown as { lidToPn: { entries: () => unknown } }).lidToPn, 'entries');
        const ids = Array.from({ length: 200 }, (_, i) => `${62820000000 + i}@s.whatsapp.net`);
        for (const [i, id] of ids.entries()) store.noteSyncAction({ type: 'mute', id, at: ECHO_AT + i });
        store.upsertChats(ids.map((id, i) => datedBy({ id, muteEndTime: -1 }, ECHO_AT + i)));
        return walk.mock.calls.length;
      };

      expect(walks(true)).toBe(walks(false));
    });

    it('keeps a chat deleted for the echo that comes late, by the stamp the write gave it', async () => {
      const store = deleted();
      store.noteOwnChatWrite(PHONE, 'muteEndTime');
      jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS + LATE_MS);
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, ARRIVED_MS)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(store.listChats()).toEqual([]);
    });

    it('lists the chat for a state the account made after the write, whenever it comes', async () => {
      const store = deleted();
      store.noteOwnChatWrite(PHONE, 'muteEndTime');
      jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS + LATE_MS);
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, ARRIVED_MS + 60_000)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(store.listChats().map(chat => chat.id)).toEqual([LISTED]);
    });

    it('judges an update that holds the echo and a state of the account by that state alone', async () => {
      const store = deleted();
      writes(store, ECHO_AT, PHONE, 'archived');
      store.upsertChats([
        {
          ...datedBy({ id: PHONE, archived: true }, ECHO_AT),
          ...datedBy({ id: PHONE, pinned: PINNED }, ECHO_AT + 1_000),
        },
      ]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(store.listChats()).toMatchObject([{ id: LISTED, archived: true, pinned: true }]);
    });

    it('keeps a chat deleted for the echo of a write that a later write of the same field was made well after', async () => {
      const store = deleted();
      writes(store, ECHO_AT, PHONE, 'muteEndTime');
      // A retry of a mute that was reported unconfirmed: the first patch was held up, and its echo comes now.
      writes(store, ECHO_AT + 200_000, PHONE, 'muteEndTime');
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, ECHO_AT)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(store.listChats()).toEqual([]);
    });

    it('lists the chat for an action of the account dated between the writes of the gateway, however late it comes', async () => {
      const arrive = async (at: number, now: number) => {
        const store = deleted();
        for (const later of [0, 100_000, 200_000]) writes(store, ECHO_AT + later, PHONE, 'pinned');
        jest.spyOn(Date, 'now').mockReturnValue(now);
        store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, at)]);
        await settle();
        return store;
      };

      // Dated by the phone's clock 50 s from every write of the gateway: the account pinned the chat.
      for (const now of [ECHO_AT + 210_000, ARRIVED_MS + LATE_MS]) {
        const account = await arrive(ECHO_AT + 150_000, now);
        expect(account.listChats().map(chat => chat.id)).toEqual([LISTED]);
      }
      // The control: dated as the middle write is, it is the echo of that write.
      const echo = await arrive(ECHO_AT + 100_000, ARRIVED_MS + LATE_MS);
      expect(echo.listChats()).toEqual([]);
      expect(echo.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    it('awaits the echoes of the latest writes of a field only, so a run of writes keeps no unbounded list', () => {
      const starts = Array.from({ length: 12 }, (_, i) => ECHO_AT + i * 10_000);
      const own = (at: number) => {
        const probe = listedChat();
        for (const start of starts) writes(probe, start, PHONE, 'muteEndTime');
        probe.noteSyncAction({ type: 'mute', id: PHONE, at });
        probe.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
        probe.removeChats([PHONE]);
        return probe.chatDeletedAt(PHONE) !== null;
      };

      // The latest writes are told apart from the account's actions, the earliest are no longer kept.
      expect(own(starts[11])).toBe(true);
      expect(own(starts[5])).toBe(true);
      expect(own(starts[0])).toBe(false);
    });

    it('takes the action of a lid for the echo of a write keyed to the phone only while the phone holds that lid alone', async () => {
      const OTHER_LID = '888444@lid';
      const arrive = async (twin: boolean) => {
        const store = listedChat();
        store.addLidMappings([{ lid: LID, pn: PHONE }, ...(twin ? [{ lid: OTHER_LID, pn: PHONE }] : [])]);
        writes(store, ECHO_AT, PHONE, 'muteEndTime');
        store.noteSyncAction({ type: 'mute', id: LID, at: ECHO_AT });
        store.noteSyncAction(deletion(false, LID, DELETED_AT_MS));
        store.removeChats([LID]);
        await settle();
        return store;
      };

      expect((await arrive(false)).chatDeletedAt(LID)).toBe(COVERED_SEC * 1000);
      // Two lids hold the phone, as a number the carrier reassigned does: the write may have been of the other's chat.
      expect((await arrive(true)).chatDeletedAt(LID)).toBeNull();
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

  // The app state keys a deletion by its chat and by whether the media went with it, so the account can hold two of one
  // chat, and a sync replays them in no order of their own.
  describe('two deletions of one chat in the app state', () => {
    const EARLIER_AT = DELETED_AT_MS - 20_000;
    const earlier = (initial: boolean) => ({
      ...deletion(initial, PHONE, EARLIER_AT),
      messageRange: { lastMessageTimestamp: COVERED_SEC - 3000, messages: [{ key: { id: '3EB0EARLIERNAMED' } }] },
    });
    const later = (initial: boolean) => ({ ...deletion(initial, PHONE, EARLIER_AT + 10_000) });

    it.each([
      ['the earlier first', false, false],
      ['the later first', false, true],
      ['the earlier first, in the sync after a link', true, false],
      ['the later first, in the sync after a link', true, true],
    ])('dates the chat by the later one, noted %s', async (_order, initial, laterFirst) => {
      const store = listedChat();
      // A change of the chat after the earlier deletion, which the later one is made after.
      store.noteSyncAction({ type: 'archive', id: PHONE, at: EARLIER_AT + 5_000 });
      const actions = [earlier(initial), later(initial)];
      for (const action of laterFirst ? actions.reverse() : actions) store.noteSyncAction(action);
      if (initial) store.settleSyncedDeletions();
      else store.removeChats([PHONE]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    it('covers the messages both of them named, whichever was noted last', async () => {
      const OWN = '3EB0EARLIERNAMED';
      for (const laterFirst of [false, true]) {
        const store = listedChat();
        store.recordMessage(message(PHONE, OWN, COVERED_SEC + 2), 'text');
        const actions = [earlier(false), later(false)];
        for (const action of laterFirst ? actions.reverse() : actions) store.noteSyncAction(action);
        store.removeChats([PHONE]);
        await settle();

        // The send the earlier deletion named was stamped by this session's clock after the later one's bound.
        expect(store.listChats()).toEqual([]);
        expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 2) * 1000);
      }
    });
  });

  // The event buffer merges the updates of one chat with an Object.assign: a field a later update replaced keeps the
  // stamp of the action that set it before, which holds the value that action set.
  describe('a field a message set, under the stamp of an earlier action', () => {
    const OLD_AT = LINKED_AT_MS - 60_000;
    const applied = async () => {
      const store = emptySession();
      store.setLinkedAt(LINKED_AT_MS);
      store.noteSyncAction({ type: 'mute', id: LID, at: OLD_AT - 1000 });
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.noteSyncAction(deletion(false, PHONE, OLD_AT));
      store.removeChats([PHONE]);
      await settle();
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      return store;
    };

    it('keeps the unread count of the message that re-created the chat, merged into a read made before the deletion', async () => {
      const store = await applied();
      const msg = message(PHONE, '3EB0NEWTHEIRS', COVERED_SEC + 100, false);
      store.upsertChats([
        {
          ...datedBy({ id: PHONE, unreadCount: 0 }, OLD_AT - 500),
          unreadCount: 1,
          conversationTimestamp: COVERED_SEC + 100,
          messages: [{ message: msg }],
        },
      ]);
      store.recordMessage(msg, 'text');
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(store.listChats()).toMatchObject([{ id: LISTED, unreadCount: 1 }]);
    });

    it('keeps the unread count of a chat a history chunk brings, merged into a read made before the deletion', async () => {
      const store = emptySession();
      store.seedStoredPreviews([{ chatId: PHONE, id: '3EB0OLDSTORED', fromMe: true, timestamp: COVERED_SEC - 50 }]);
      store.setLinkedAt(LINKED_AT_MS);
      store.noteSyncAction({ type: 'markChatAsRead', id: PHONE, at: OLD_AT - 500, initial: true });
      store.noteSyncAction(deletion(true, PHONE, OLD_AT));
      store.settleSyncedDeletions();
      await settle();
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);

      store.upsertChats(
        [
          {
            ...datedBy({ id: PHONE, unreadCount: 0 }, OLD_AT - 500),
            unreadCount: 3,
            conversationTimestamp: COVERED_SEC + 100,
          },
        ],
        true,
      );
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, unreadCount: 3 }]);
    });

    it('applies no dropped deletion for an update whose count a message set, whatever the stamp of the read it holds', async () => {
      const store = listedChat();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      const merged = { ...datedBy({ id: PHONE, unreadCount: 0 }, DELETED_AT_MS - 5000), unreadCount: 1 };
      const theirs = message(PHONE, '3EB0AFTERDELETION', COVERED_SEC + 100, false);
      store.upsertChats([{ ...merged, messages: [{ message: theirs }] }]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats()).toMatchObject([{ id: LISTED, unreadCount: 1 }]);
    });
  });

  // One flush holds the deletion the event buffer drops for the update after it, and that update also carries a message
  // newer than the deletion, which re-creates the chat: the states an action made before the deletion were reset by it.
  describe('a deletion the event buffer dropped for an update that a message re-creates the chat by', () => {
    it('drops a pin made before the deletion from that update', async () => {
      const store = listedChat();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS - 5000 });
      const msg = message(PHONE, '3EB0NEWTHEIRS', COVERED_SEC + 100, false);
      store.upsertChats([
        {
          ...datedBy({ id: PHONE, pinned: PINNED }, DELETED_AT_MS - 5000),
          conversationTimestamp: COVERED_SEC + 100,
          unreadCount: 1,
          messages: [{ message: msg }],
        },
      ]);
      store.recordMessage(msg, 'text');
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: false }]);
    });

    it('keeps a pin made after the deletion in that update', async () => {
      const store = listedChat();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS + 5000 });
      const msg = message(PHONE, '3EB0NEWTHEIRS', COVERED_SEC + 100, false);
      store.upsertChats([
        {
          ...datedBy({ id: PHONE, pinned: PINNED }, DELETED_AT_MS + 5000),
          conversationTimestamp: COVERED_SEC + 100,
          unreadCount: 1,
          messages: [{ message: msg }],
        },
      ]);
      store.recordMessage(msg, 'text');
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: true }]);
    });
  });

  // A deletion can reach the store after the message that re-created the chat: the gateway was offline for it, or the event
  // buffer dropped it for the update that followed. What it covered is gone from the phone all the same, and the other
  // spelling of the contact, which holds nothing since, is left out as it is when the deletion comes first.
  describe('a deletion the session learns of after a message re-created the chat', () => {
    const STALE = message(LID, '3EB0BEFOREDELETION', COVERED_SEC - 100, false);
    const NEWER = message(PHONE, '3EB0AFTERDELETION', COVERED_SEC + 100, false);
    const GROUP = '120363000000000001@g.us';
    const heldTwins = () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(STALE, 'text');
      store.recordMessage(NEWER, 'text');
      return store;
    };
    const idsOf = (store: BaileysSessionStore) => store.listChats().map(chat => chat.id);
    const SENT = '3EB0SENTTHENDELETED';
    const naming = (...ids: string[]) => ({
      ...deletion(false),
      messageRange: { lastMessageTimestamp: COVERED_SEC, messages: ids.map(id => ({ key: { id } })) },
    });
    const preview = (chatId: string, id: string, atSec: number, fromMe = false) => ({
      chatId,
      id,
      fromMe,
      timestamp: atSec,
      body: id,
      type: 'text' as const,
    });
    const afterRestart = (...previews: ReturnType<typeof preview>[]) => {
      const restarted = new BaileysSessionStore(undefined, SID, fake);
      restarted.addLidMappings([{ lid: LID, pn: PHONE }]);
      restarted.seedStoredPreviews(previews);
      return idsOf(restarted);
    };

    it('leaves out what the other spelling holds from before the range it covered, also after a restart', async () => {
      const store = heldTwins();
      expect(idsOf(store).sort()).toEqual([LID, LISTED].sort());

      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();

      expect(idsOf(store)).toEqual([LISTED]);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: COVERED_SEC * 1000 });
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      const restarted = new BaileysSessionStore(undefined, SID, fake);
      restarted.addLidMappings([{ lid: LID, pn: PHONE }]);
      restarted.seedStoredPreviews([
        {
          chatId: LID,
          id: '3EB0BEFOREDELETION',
          fromMe: false,
          timestamp: COVERED_SEC - 100,
          body: 'stale',
          type: 'text',
        },
        {
          chatId: PHONE,
          id: '3EB0AFTERDELETION',
          fromMe: false,
          timestamp: COVERED_SEC + 100,
          body: 'newer',
          type: 'text',
        },
      ]);
      expect(idsOf(restarted)).toEqual([LISTED]);
    });

    it('leaves out a record of the other spelling that carries a time from before the range', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.upsertChats([{ id: LID, conversationTimestamp: COVERED_SEC - 100 }]);
      store.recordMessage(NEWER, 'text');
      expect(idsOf(store).sort()).toEqual([LID, LISTED].sort());

      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();

      expect(idsOf(store)).toEqual([LISTED]);
    });

    it('does the same for a deletion the event buffer dropped for the update of the message', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(STALE, 'text');
      store.noteSyncAction(deletion(false));
      store.upsertChats([
        { id: PHONE, conversationTimestamp: COVERED_SEC + 100, unreadCount: 1, messages: [{ message: NEWER }] },
      ]);
      store.recordMessage(NEWER, 'text');
      await settle();

      expect(idsOf(store)).toEqual([LISTED]);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: COVERED_SEC * 1000 });
    });

    it('applies the deletion for an update of the chat that is no newer than the range it covered', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(STALE, 'text');
      store.noteSyncAction(deletion(false));
      store.upsertChats([{ id: PHONE, conversationTimestamp: COVERED_SEC, unreadCount: 1 }]);
      await settle();

      expect(idsOf(store)).toEqual([]);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: COVERED_SEC * 1000, deletionFloor: null });
    });

    it.each([
      [
        'a message of the chat',
        () => {
          const store = emptySession();
          store.addLidMappings([{ lid: LID, pn: PHONE }]);
          store.recordMessage(NEWER, 'text');
          store.noteSyncAction(deletion(false));
          store.removeChats([PHONE]);
          return store;
        },
      ],
      [
        'an update of the chat that follows the deletion the event buffer dropped',
        () => {
          const store = listedChat();
          store.addLidMappings([{ lid: LID, pn: PHONE }]);
          store.noteSyncAction(deletion(false));
          store.upsertChats([{ id: PHONE, conversationTimestamp: COVERED_SEC + 100, unreadCount: 1 }]);
          return store;
        },
      ],
    ])('keeps no floor when no other spelling holds anything from before the range, for %s', async (_label, run) => {
      const store = run();
      await settle();

      expect(idsOf(store)).toEqual([LISTED]);
      expect(fake.get(SID, PHONE)).toBeUndefined();
    });

    it('keeps no floor for a deletion made before the device was linked', async () => {
      const store = heldTwins();
      store.setLinkedAt(LINKED_AT_MS);
      store.noteSyncAction(deletion(false, PHONE, LINKED_AT_MS - 60_000));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toBeUndefined();
    });

    it('keeps no floor for a chat that has no other spelling', async () => {
      const store = emptySession();
      store.recordMessage(message(GROUP, '3EB0INGROUP', COVERED_SEC + 100), 'text');
      store.noteSyncAction(deletion(false, GROUP));
      store.removeChats([GROUP]);
      await settle();

      expect(fake.chatIds(SID)).toEqual([]);
    });

    it('keeps no floor when a state an action made since is what the deletion did not cover', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(STALE, 'text');
      store.noteSyncAction(deletion(false));
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS + 1000 });
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toBeUndefined();
    });

    it('lifts the mark an earlier deletion of the chat left, which the listing reads before the row', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      store.recordMessage(message(PHONE, '3EB0AFTERFIRST', COVERED_SEC + 10), 'text');
      store.recordMessage(message(LID, '3EB0THEIRS', COVERED_SEC + 20, false), 'text');
      store.noteSyncAction({
        ...deletion(false, PHONE, DELETED_AT_MS + 60_000),
        messageRange: { lastMessageTimestamp: COVERED_SEC + 30 },
      });
      store.recordMessage(message(PHONE, '3EB0AFTERSECOND', COVERED_SEC + 100), 'text');
      store.removeChats([PHONE]);
      await settle();

      expect(idsOf(store)).toEqual([LISTED]);
      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 30) * 1000);
      store.upsertChats([{ id: LID, conversationTimestamp: COVERED_SEC + 25, pinned: 1 }]);
      await settle();
      expect(store.listChats().map(chat => chat.pinned)).toEqual([false]);
    });

    it("treats a message at the end of the range as the deleted chat's", async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(message(LID, '3EB0ATTHEEND', COVERED_SEC, false), 'text');
      store.recordMessage(NEWER, 'text');
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();

      expect(idsOf(store)).toEqual([LISTED]);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: COVERED_SEC * 1000 });
    });

    it('keeps the floor when the session holds both spellings only as the previews a restart seeded', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.seedStoredPreviews([
        preview(LID, '3EB0BEFOREDELETION', COVERED_SEC - 100),
        preview(PHONE, '3EB0AFTERDELETION', COVERED_SEC + 100),
      ]);
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: COVERED_SEC * 1000 });
      expect(idsOf(store)).toEqual([LISTED]);
    });

    it('keeps the time of a send the deletion named, which is later than the end of its range', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(message(LID, SENT, COVERED_SEC + 50), 'text');
      store.recordMessage(NEWER, 'text');
      expect(idsOf(store).sort()).toEqual([LID, LISTED].sort());

      store.noteSyncAction(naming(SENT));
      store.removeChats([PHONE]);
      await settle();

      expect(idsOf(store)).toEqual([LISTED]);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: (COVERED_SEC + 50) * 1000 });
      expect(
        afterRestart(
          preview(LID, SENT, COVERED_SEC + 50, true),
          preview(PHONE, '3EB0AFTERDELETION', COVERED_SEC + 100),
        ),
      ).toEqual([LISTED]);
    });

    it('keeps the time of a send the deletion named when the record of its chat carries that time', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(message(LID, SENT, COVERED_SEC + 50), 'text');
      store.upsertChats([{ id: LID, conversationTimestamp: COVERED_SEC + 50 }]);
      store.recordMessage(NEWER, 'text');
      store.noteSyncAction(naming(SENT));
      store.removeChats([PHONE]);
      await settle();

      expect(idsOf(store)).toEqual([LISTED]);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: (COVERED_SEC + 50) * 1000 });
    });

    it('keeps no floor when the record of the other spelling is newer than the send the deletion named', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(message(LID, SENT, COVERED_SEC + 50), 'text');
      store.upsertChats([{ id: LID, conversationTimestamp: COVERED_SEC + 80 }]);
      store.recordMessage(NEWER, 'text');
      store.noteSyncAction(naming(SENT));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toBeUndefined();
    });

    it('keeps no floor when a later update left the record holding the message of an earlier one', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.upsertChats([
        {
          id: LID,
          conversationTimestamp: COVERED_SEC + 50,
          messages: [{ message: message(LID, SENT, COVERED_SEC + 50) }],
        },
      ]);
      store.upsertChats([{ id: LID, conversationTimestamp: COVERED_SEC + 80 }]);
      store.recordMessage(NEWER, 'text');
      store.noteSyncAction(naming(SENT));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toBeUndefined();
    });

    it('keeps the time of a send the deletion named that only the record of its chat carries', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.upsertChats([
        {
          id: LID,
          conversationTimestamp: COVERED_SEC + 50,
          messages: [{ message: message(LID, SENT, COVERED_SEC + 50) }],
        },
      ]);
      store.recordMessage(NEWER, 'text');
      store.noteSyncAction(naming(SENT));
      store.removeChats([PHONE]);
      await settle();

      expect(idsOf(store)).toEqual([LISTED]);
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: (COVERED_SEC + 50) * 1000 });
    });

    it('holds the floor below the first message of the chat since that the session holds, not the newest', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(message(LID, SENT, COVERED_SEC + 200), 'text');
      store.recordMessage(message(PHONE, '3EB0THEIRS', COVERED_SEC + 100, false), 'text');
      store.recordMessage(message(PHONE, '3EB0MINE', COVERED_SEC + 300), 'text');
      store.noteSyncAction(naming(SENT));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: (COVERED_SEC + 100) * 1000 - 1 });
    });

    it('lists the other spelling while a send the deletion named is dated after the first message since', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(message(LID, SENT, COVERED_SEC + 200), 'text');
      store.recordMessage(message(PHONE, '3EB0THEIRS', COVERED_SEC + 100, false), 'text');
      store.recordMessage(message(PHONE, '3EB0MINE', COVERED_SEC + 300), 'text');
      store.noteSyncAction(naming(SENT));
      store.removeChats([PHONE]);
      await settle();

      expect(idsOf(store).sort()).toEqual([LID, LISTED].sort());
    });

    it('holds the floor at the end of the range when the spelling that holds the message since holds one at that end too', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.seedStoredPreviews([
        preview(LID, '3EB0BEFOREDELETION', COVERED_SEC - 100),
        preview(PHONE, '3EB0ATTHEEND', COVERED_SEC),
      ]);
      store.recordMessage(NEWER, 'text');
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: COVERED_SEC * 1000 });
    });

    it.each([
      ['no later than the message of the chat since', 50, (COVERED_SEC + 50) * 1000],
      ['later than the message of the chat since', 150, (COVERED_SEC + 100) * 1000 - 1],
    ])(
      'holds the floor below that message, for a deletion the event buffer dropped and a send it named %s',
      async (_label, after, floor) => {
        const store = emptySession();
        store.addLidMappings([{ lid: LID, pn: PHONE }]);
        store.recordMessage(message(LID, SENT, COVERED_SEC + after), 'text');
        store.noteSyncAction(naming(SENT));
        store.upsertChats([
          { id: PHONE, conversationTimestamp: COVERED_SEC + 100, unreadCount: 1, messages: [{ message: NEWER }] },
        ]);
        store.recordMessage(NEWER, 'text');
        await settle();

        expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: floor });
      },
    );

    it('holds the floor below the message of the chat since, whatever a send the deletion named is dated', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.recordMessage(message(LID, SENT, COVERED_SEC + 150), 'text');
      store.recordMessage(NEWER, 'text');
      store.noteSyncAction(naming(SENT));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: (COVERED_SEC + 100) * 1000 - 1 });
    });

    it('keeps no floor when the other spelling holds a message from after the range beneath a send the deletion named', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.seedStoredPreviews([
        preview(LID, '3EB0THEIRS', COVERED_SEC + 20),
        preview(LID, SENT, COVERED_SEC + 50, true),
        preview(PHONE, '3EB0AFTERDELETION', COVERED_SEC + 100),
      ]);
      store.noteSyncAction(naming(SENT));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toBeUndefined();
    });

    it('keeps no floor for a chat that stands deleted, whose write has not reached the row yet', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();
      await fake.forget(SID, [PHONE]);
      store.recordMessage(message(LID, '3EB0OLD', COVERED_SEC - 200, false), 'text');
      store.recordMessage(message(PHONE, '3EB0MID', COVERED_SEC - 10, false), 'text');

      store.removeChats([PHONE], () => ({ bound: (COVERED_SEC - 100) * 1000, at: DELETED_AT_MS, ordered: false }));
      await settle();

      expect(fake.get(SID, PHONE)).toBeUndefined();
    });

    it('never lowers the floor an earlier deletion left, which the mark holds while its write is queued', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      store.recordMessage(message(PHONE, '3EB0AFTERFIRST', COVERED_SEC + 10, false), 'text');
      await settle();
      await fake.forget(SID, [PHONE]);
      store.recordMessage(message(LID, '3EB0OLD', COVERED_SEC - 300, false), 'text');
      store.recordMessage(message(PHONE, '3EB0AFTERSECOND', COVERED_SEC + 20, false), 'text');

      store.removeChats([PHONE], () => ({ bound: (COVERED_SEC - 100) * 1000, at: DELETED_AT_MS, ordered: false }));
      await settle();

      expect(fake.get(SID, PHONE)).toBeUndefined();
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    it("reads a floor the other spelling holds as the chat's own", async () => {
      const store = heldTwins();
      await fake.remember(SID, LID, { deletionFloor: (COVERED_SEC + 80) * 1000 });
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();

      expect(fake.get(SID, PHONE)).toBeUndefined();
    });

    it('lifts the mark to the time of a send the late deletion named', async () => {
      const store = emptySession();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      store.recordMessage(message(PHONE, '3EB0AFTERFIRST', COVERED_SEC + 10), 'text');
      store.recordMessage(message(LID, SENT, COVERED_SEC + 20), 'text');
      store.recordMessage(message(PHONE, '3EB0AFTERSECOND', COVERED_SEC + 100, false), 'text');
      store.noteSyncAction({
        ...deletion(false, PHONE, DELETED_AT_MS + 60_000),
        messageRange: { lastMessageTimestamp: COVERED_SEC + 5, messages: [{ key: { id: SENT } }] },
      });
      store.removeChats([PHONE]);
      await settle();

      expect(idsOf(store)).toEqual([LISTED]);
      expect(store.chatDeletedAt(PHONE)).toBe((COVERED_SEC + 20) * 1000);
      store.upsertChats([{ id: LID, conversationTimestamp: COVERED_SEC + 15, pinned: 1 }]);
      await settle();
      expect(store.listChats().map(chat => chat.pinned)).toEqual([false]);
    });

    it('leaves a later floor as it is, and the date of a deletion the row holds', async () => {
      const store = heldTwins();
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      store.noteSyncAction({ ...deletion(false), messageRange: { lastMessageTimestamp: COVERED_SEC - 50 } });
      store.removeChats([PHONE]);
      await settle();
      expect(fake.get(SID, PHONE)).toMatchObject({ deletionFloor: COVERED_SEC * 1000 });

      await fake.remember(SID, PHONE, { deletedAt: COVERED_SEC * 1000 + 5, deletionFloor: null });
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();
      expect(fake.get(SID, PHONE)).toMatchObject({ deletedAt: COVERED_SEC * 1000 + 5, deletionFloor: null });
    });
  });

  // A message of the deletion's own second waits for its record, which may be newer, and its update is applied then:
  // over a record a state or a newer message made since, it must still leave out what the deletion reset.
  // What the chat held from before the deletion was made is gone from the chat the phone shows, though a message that
  // re-created it came first and leaves it listed.
  // The table read that pairs a deleted chat's lid with its phone is awaited: the lid can be mapped meanwhile, and the
  // writes of the chat then go to its phone, which the table names as the other spelling to forget.
  describe('a chat written while the table that pairs its spellings is read', () => {
    let answer: (phone: string | null) => void = () => undefined;
    const lidStore: LidMappingStore = {
      getCached: () => undefined,
      resolveLid: () => null,
      lidsForPhone: () => [],
      findPhoneForLid: () => new Promise<string | null>(resolve => (answer = resolve)),
      findLidsForPhone: () => Promise.resolve([]),
      remember: () => Promise.resolve(true),
    };
    const deletedUnpaired = () => {
      fake = new FakeChatStateStore();
      const store = new BaileysSessionStore(lidStore, SID, fake, event => events.push(event));
      store.recordMessage(message(LID, '3EB0TESTMESSAGE0001', COVERED_SEC - 10, false), 'text');
      store.noteSyncAction(deletion(false, LID, DELETED_AT_MS));
      store.removeChats([LID]);
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      return store;
    };

    it('keeps the state an action made after the deletion and the floor a message left', async () => {
      const store = deletedUnpaired();
      store.noteSyncAction({ type: 'pin_v1', id: LID, at: DELETED_AT_MS + 1000 });
      store.upsertChats([datedBy({ id: LID, pinned: PINNED }, DELETED_AT_MS + 1000)]);
      store.recordMessage(message(LID, '3EB0TESTMESSAGE0002', COVERED_SEC + 300, false), 'text');
      answer('628333');
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ pinned: true, deletionFloor: COVERED_SEC * 1000 });
      expect(store.listChats()).toMatchObject([{ id: LID, pinned: true }]);
    });

    it('keeps the deletion a state an action made after it re-created the chat with', async () => {
      const store = deletedUnpaired();
      store.noteSyncAction({ type: 'pin_v1', id: LID, at: DELETED_AT_MS + 1000 });
      store.upsertChats([datedBy({ id: LID, pinned: PINNED }, DELETED_AT_MS + 1000)]);
      answer('628333');
      await settle();

      expect(fake.get(SID, PHONE)).toMatchObject({ pinned: true, deletedAt: COVERED_SEC * 1000 });
    });

    it('keeps the chat deleted when nothing was written meanwhile, over what the phone held before', async () => {
      const store = deletedUnpaired();
      // What the chat held under its phone before the deletion, which only the table paired with its lid then.
      await fake.remember(SID, PHONE, { archived: true });
      fake.rows.get(`${SID}\u0000${PHONE}`)!.updatedAt = 1;
      answer('628333');
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(mergeTwinStates([PHONE, LID].flatMap(k => fake.get(SID, k) ?? []))).toMatchObject({
        archived: false,
        deletedAt: COVERED_SEC * 1000,
      });
      const restarted = new BaileysSessionStore(undefined, SID, fake);
      restarted.addLidMappings([{ lid: LID, pn: PHONE }]);
      restarted.seedStoredPreviews([
        { chatId: LID, id: '3EB0TESTMESSAGE0001', fromMe: false, timestamp: COVERED_SEC - 10 },
      ]);
      expect(restarted.listChats()).toEqual([]);
    });
  });

  describe('a state set before a deletion the session learns of after a message re-created the chat', () => {
    const NEWER = COVERED_SEC + 300;
    const NEW_ID = '3EB0TESTMESSAGE0002';
    const stated = async (pinAt = DELETED_AT_MS - 40_000) => {
      const store = listedChat();
      store.recordMessage(message(PHONE, '3EB0TESTMESSAGE0001', COVERED_SEC - 10, false), 'text');
      store.noteSyncAction({ type: 'archive', id: PHONE, at: DELETED_AT_MS - 50_000 });
      store.upsertChats([datedBy({ id: PHONE, archived: true }, DELETED_AT_MS - 50_000)]);
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: pinAt });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, pinAt)]);
      store.noteSyncAction({ type: 'mute', id: PHONE, at: DELETED_AT_MS - 30_000 });
      store.upsertChats([datedBy({ id: PHONE, muteEndTime: -1 }, DELETED_AT_MS - 30_000)]);
      await settle();
      events.length = 0;
      return store;
    };
    const newer = (store: BaileysSessionStore) => {
      store.recordMessage(message(PHONE, NEW_ID, NEWER, false), 'text');
      store.upsertChats([{ id: PHONE, conversationTimestamp: NEWER, unreadCount: 1 }]);
    };

    it('resets it when the deletion comes as its own event', async () => {
      const store = await stated();
      newer(store);
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats()).toMatchObject([
        { id: LISTED, archived: false, pinned: false, muted: false, lastMessage: NEW_ID },
      ]);
      expect(fake.get(SID, PHONE)).toMatchObject({ archived: false, pinned: false, muteEndTime: null });
      expect(events).toEqual([{ chatId: LISTED, muted: false, archived: false }]);
    });

    it('resets it when the event buffer dropped the deletion for the update of that message', async () => {
      const store = await stated();
      store.noteSyncAction(deletion(false));
      store.upsertChats([
        {
          id: PHONE,
          conversationTimestamp: NEWER,
          unreadCount: 1,
          messages: [{ message: message(PHONE, NEW_ID, NEWER, false) }],
        },
      ]);
      store.recordMessage(message(PHONE, NEW_ID, NEWER, false), 'text');
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, archived: false, pinned: false, muted: false }]);
      expect(fake.get(SID, PHONE)).toMatchObject({ archived: false, pinned: false, muteEndTime: null });
    });

    it('resets it when a state set after the deletion was made is what re-created the chat', async () => {
      const store = await stated(DELETED_AT_MS + 1_000);
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats()).toMatchObject([{ id: LISTED, archived: false, pinned: true, muted: false }]);
    });

    it("resets it quietly for a deletion that is the account's state, which changes nothing a client was told", async () => {
      const store = listedChat();
      store.setLinkedAt(LINKED_AT_MS);
      store.recordMessage(message(PHONE, '3EB0TESTMESSAGE0001', COVERED_SEC - 10, false), 'text');
      store.upsertChats([datedBy({ id: PHONE, archived: true }, LINKED_AT_MS - 100_000)]);
      await settle();
      newer(store);
      store.noteSyncAction(deletion(true));
      store.settleSyncedDeletions();
      await settle();

      expect(events).toEqual([]);
      expect(store.listChats()).toMatchObject([{ id: LISTED, archived: false, lastMessage: NEW_ID }]);
      expect(fake.get(SID, PHONE)).toMatchObject({ archived: false });
    });

    it('keeps a state set after the deletion was made', async () => {
      const store = await stated(DELETED_AT_MS + 1_000);
      newer(store);
      store.noteSyncAction(deletion(false));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, archived: false, pinned: true, muted: false }]);
    });
  });

  describe('the update of a message of the second of a deletion, held and applied over a record', () => {
    const MADE = COVERED_SEC * 1000 + 400;
    const held = async () => {
      const store = listedChat();
      store.noteSyncAction({ ...deletion(false, PHONE, MADE) });
      store.removeChats([PHONE]);
      await settle();
      const msg = message(PHONE, '3EB0SAMESECOND', COVERED_SEC, false);
      const order = store.nextMessageOrder();
      store.upsertChats([
        {
          ...datedBy({ id: PHONE, pinned: PINNED }, MADE - 1000),
          conversationTimestamp: COVERED_SEC,
          unreadCount: 1,
          messages: [{ message: msg }],
        },
      ]);
      return { store, msg, order };
    };

    it('drops a pin made before the deletion when a state the account made after it re-created the chat in between', async () => {
      const { store, msg, order } = await held();
      store.upsertChats([datedBy({ id: PHONE, archived: true }, MADE + 1000)]);
      store.recordMessage(msg, 'text', order);
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: false, archived: true }]);
    });

    it('drops it when a newer message re-created the chat in between', async () => {
      const { store, msg, order } = await held();
      const newer = message(PHONE, '3EB0NEWER', COVERED_SEC + 5, false);
      store.upsertChats([
        { id: PHONE, conversationTimestamp: COVERED_SEC + 5, unreadCount: 1, messages: [{ message: newer }] },
      ]);
      store.recordMessage(newer, 'text');
      store.recordMessage(msg, 'text', order);
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: false }]);
    });

    it('drops it when no record stands in between', async () => {
      const { store, msg, order } = await held();
      store.recordMessage(msg, 'text', order);
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: false }]);
    });
  });

  // A reset is what the deletion leaves, so a mute, archive, pin or read an action reset after the deletion, which the
  // phone may write with it, proves no chat: only a state that is set does.
  describe('a reset an action made after the deletion', () => {
    it.each([
      ['an unpin', 'pin_v1', { pinned: null }],
      ['an unmute', 'mute', { muteEndTime: null }],
      ['an unarchive', 'archive', { archived: false }],
      ['a read', 'markChatAsRead', { unreadCount: 0 }],
    ] as const)('keeps a chat deleted for %s in a later flush', async (_label, type, fields) => {
      const store = listedChat();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.removeChats([PHONE]);
      await settle();
      store.noteSyncAction({ type, id: PHONE, at: DELETED_AT_MS + 5, reset: true });
      store.upsertChats([datedBy({ id: PHONE, ...fields }, DELETED_AT_MS + 5)]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(store.listChats()).toEqual([]);
      expect(fake.get(SID, PHONE)?.deletedAt).toBe(COVERED_SEC * 1000);
    });

    it('keeps the chat deleted after a restart that seeds its stored message', async () => {
      const store = listedChat();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.removeChats([PHONE]);
      await settle();
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS + 5, reset: true });
      store.upsertChats([datedBy({ id: PHONE, pinned: null }, DELETED_AT_MS + 5)]);
      await settle();

      const restarted = new BaileysSessionStore(undefined, SID, fake, event => events.push(event));
      restarted.seedStoredPreviews([
        { chatId: PHONE, id: '3EB0OLDSTORED', fromMe: false, timestamp: COVERED_SEC - 50 },
      ]);
      expect(restarted.listChats()).toEqual([]);
    });

    // The deletion reaches the store in three other orders than after the reset's own flush, and in none of them does the
    // reset make the chat one the deletion did not cover.
    it.each([
      ['an unpin', 'pin_v1', { pinned: null }],
      ['an unmute', 'mute', { muteEndTime: null }],
      ['an unarchive', 'archive', { archived: false }],
      ['a read', 'markChatAsRead', { unreadCount: 0 }],
    ] as const)(
      'applies a deletion the event buffer dropped for an update made of %s alone',
      async (_label, type, fields) => {
        const store = listedChat();
        store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
        store.noteSyncAction({ type, id: PHONE, at: DELETED_AT_MS + 5, reset: true });
        store.upsertChats([datedBy({ id: PHONE, ...fields }, DELETED_AT_MS + 5)]);
        await settle();

        expect(store.listChats()).toEqual([]);
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      },
    );

    it('applies a deletion that comes after the reset was noted', async () => {
      const store = listedChat();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS + 5, reset: true });
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    it('applies the deletion of the sync after a link, which the reset comes with', async () => {
      const store = listedChat();
      store.noteSyncAction(deletion(true, PHONE, DELETED_AT_MS));
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS + 5, initial: true, reset: true });
      store.settleSyncedDeletions();
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
    });

    it.each([
      ['dropped by the event buffer', false],
      ['reported after the state', true],
    ])('does not apply a deletion %s for a state set after it was made', async (_when, reported) => {
      const store = listedChat();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS + 5, reset: false });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, DELETED_AT_MS + 5)]);
      if (reported) store.removeChats([PHONE]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: true }]);
    });
  });

  // A state set after the deletion was made on a chat that existed, so the chat is listed again. It holds no message
  // since: what the deletion covered stays out of it, in the listing and in the writes keyed to its last message, and
  // the date the deletion carries stays on its row, which a restart reads.
  describe('a chat a state an action made after its deletion re-created', () => {
    const recreated = async () => {
      const store = listedChat();
      store.recordMessage(message(PHONE, '3EB0OLD', COVERED_SEC - 10, false), 'text');
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.removeChats([PHONE]);
      await settle();
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS + 1000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, DELETED_AT_MS + 1000)]);
      await settle();
      return store;
    };

    it('is listed with its state and without the messages the deletion covered', async () => {
      const store = await recreated();
      // Delivered late: sent before the deletion, it is the deleted chat's.
      store.recordMessage(message(PHONE, '3EB0LATE', COVERED_SEC - 5, false), 'text');
      await settle();

      // Dated by the action that re-created it, as it holds no message to be dated by.
      expect(store.listChats()).toMatchObject([
        { id: LISTED, pinned: true, timestamp: Math.floor((DELETED_AT_MS + 1000) / 1000) },
      ]);
      expect(store.listChats()[0].lastMessage).toBeUndefined();
    });

    it('keeps the date of the deletion as the floor of its messages', async () => {
      const store = await recreated();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ pinned: true, deletedAt: COVERED_SEC * 1000 });
    });

    // The row holds the state beside the date, which only an action made after the deletion leaves there.
    describe('after a restart', () => {
      const OLD_ROW = { chatId: PHONE, id: '3EB0OLDSTORED', fromMe: false, timestamp: COVERED_SEC - 50 };
      const restart = (rows = [OLD_ROW], lids: { lid: string; pn: string }[] = []) => {
        const restarted = new BaileysSessionStore(undefined, SID, fake, event => events.push(event));
        restarted.addLidMappings(lids);
        restarted.seedStoredPreviews(rows);
        restarted.seedUnread([...fake.unread].flatMap(([chatId, n]) => (n ? [{ chatId, unreadCount: n }] : [])));
        return restarted;
      };

      it('stays listed with its state and without the stored message the deletion covered', async () => {
        await recreated();
        // The time of the action is not kept: the time the row was last written stands for it.
        const writtenAt = Math.floor((fake.get(SID, PHONE)?.updatedAt ?? 0) / 1000);

        expect(writtenAt).toBeGreaterThan(0);
        expect(restart().listChats()).toMatchObject([
          { id: LISTED, pinned: true, lastMessage: undefined, timestamp: writtenAt },
        ]);
      });

      it('lists once though both spellings hold a stored message the deletion covered', async () => {
        await recreated();
        const restarted = restart(
          [OLD_ROW, { chatId: LID, id: '3EB0OLDSTOREDLID', fromMe: false, timestamp: COVERED_SEC - 40 }],
          [{ lid: LID, pn: PHONE }],
        );

        expect(restarted.listChats()).toHaveLength(1);
        expect(restarted.listChats()[0]).toMatchObject({ pinned: true, lastMessage: undefined });
      });

      it('applies the states that follow, resets included', async () => {
        await recreated();
        const restarted = restart();
        restarted.upsertChats([datedBy({ id: PHONE, archived: true }, DELETED_AT_MS + 3000)]);
        restarted.upsertChats([datedBy({ id: PHONE, pinned: null }, DELETED_AT_MS + 4000)]);
        await settle();

        expect(restarted.listChats()).toMatchObject([{ id: LISTED, pinned: false, archived: true }]);
      });

      it.each([
        ['before the restart', false],
        ['after it', true],
      ])('stays listed once the state that re-created it is reset %s', async (_when, afterRestart) => {
        const store = await recreated();
        const unpin = datedBy({ id: PHONE, pinned: null }, DELETED_AT_MS + 2000);
        store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS + 2000 });
        if (!afterRestart) store.upsertChats([unpin]);
        await settle();
        const restarted = restart();
        if (afterRestart) restarted.upsertChats([unpin]);
        await settle();

        expect(restarted.listChats()).toMatchObject([{ id: LISTED, pinned: false }]);
        restarted.upsertChats([datedBy({ id: PHONE, pinned: PINNED + 5 }, DELETED_AT_MS + 5000)]);
        await settle();
        expect(restarted.listChats()).toMatchObject([{ id: LISTED, pinned: true }]);
      });

      it('stays listed marked unread when an unread mark alone re-created it', async () => {
        const store = listedChat();
        store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
        store.removeChats([PHONE]);
        await settle();
        store.upsertChats([datedBy({ id: PHONE, unreadCount: -1 }, DELETED_AT_MS + 1000)]);
        await settle();

        const restarted = restart();
        expect(restarted.listChats()).toMatchObject([{ id: LISTED, unreadCount: -1, lastMessage: undefined }]);
        // A read on the phone leaves the chat listed: it stays the one the mark re-created.
        restarted.upsertChats([datedBy({ id: PHONE, unreadCount: 0 }, DELETED_AT_MS + 2000)]);
        expect(restarted.listChats()).toMatchObject([{ id: LISTED, unreadCount: 0 }]);
      });

      it('stays hidden when a state reaches the deletion row without an action re-creating the chat', async () => {
        // As a state written onto a deletion row the cache no longer held.
        fake = new FakeChatStateStore();
        await fake.remember(SID, PHONE, { deletedAt: COVERED_SEC * 1000, pinned: true });

        expect(restart().listChats()).toEqual([]);
      });

      it('still refuses an update of a message the deletion covered', async () => {
        await recreated();
        const restarted = restart();
        const old = message(PHONE, '3EB0OLD2', COVERED_SEC - 5, false);
        restarted.upsertChats([
          { id: PHONE, conversationTimestamp: COVERED_SEC - 5, unreadCount: 4, messages: [{ message: old }] },
        ]);
        await settle();

        expect(restarted.listChats()).toMatchObject([{ id: LISTED, unreadCount: 0, pinned: true }]);
        expect(restarted.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      });
    });

    it('applies the states that follow, resets included', async () => {
      const store = await recreated();
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS + 2000 });
      store.upsertChats([datedBy({ id: PHONE, pinned: null }, DELETED_AT_MS + 2000)]);
      store.upsertChats([datedBy({ id: PHONE, archived: true }, DELETED_AT_MS + 3000)]);
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: false, archived: true }]);
      expect(fake.get(SID, PHONE)).toMatchObject({ pinned: false, archived: true });
    });

    it('still drops a state an older action made, replayed after it', async () => {
      const store = await recreated();
      store.upsertChats([datedBy({ id: PHONE, archived: true }, DELETED_AT_MS - 5000)]);
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: true, archived: false }]);
    });

    it('still refuses an update of a message the deletion covered', async () => {
      const store = await recreated();
      const old = message(PHONE, '3EB0OLD2', COVERED_SEC - 5, false);
      store.upsertChats([
        { id: PHONE, conversationTimestamp: COVERED_SEC - 5, unreadCount: 4, messages: [{ message: old }] },
      ]);
      await settle();

      expect(store.listChats()).toMatchObject([{ id: LISTED, unreadCount: 0 }]);
    });

    it('is listed with a message newer than the deletion, which keeps its state and leaves the date as a floor', async () => {
      const store = await recreated();
      store.recordMessage(message(PHONE, '3EB0NEW', COVERED_SEC + 100, false), 'text');
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: true, lastMessage: '3EB0NEW' }]);
      expect(fake.get(SID, PHONE)).toMatchObject({ pinned: true, deletedAt: null, deletionFloor: COVERED_SEC * 1000 });
    });

    it('is hidden by a later deletion of it, which dates it anew', async () => {
      const store = await recreated();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS + 5000));
      store.removeChats([PHONE]);
      await settle();

      expect(store.listChats()).toEqual([]);
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({
        pinned: false,
        deletedAt: COVERED_SEC * 1000,
        deletionFloor: null,
      });
    });

    // The row of the chat holds its state beside the date until a message re-creates the chat, which moves the date to
    // the floor column, and a restart in between loses the mark in memory, which the row then stands for.
    describe('with a message after a restart', () => {
      const restartedWithNewMessage = async (store: BaileysSessionStore) => {
        expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
        const restarted = new BaileysSessionStore(undefined, SID, fake, event => events.push(event));
        restarted.seedStoredPreviews([
          { chatId: PHONE, id: '3EB0OLDSTORED', fromMe: false, timestamp: COVERED_SEC - 50 },
        ]);
        restarted.recordMessage(message(PHONE, '3EB0NEW', COVERED_SEC + 100, false), 'text');
        await settle();
        return restarted;
      };

      it('keeps the state the chat was re-created by, and the date as a floor', async () => {
        const restarted = await restartedWithNewMessage(await recreated());

        expect(restarted.listChats()).toMatchObject([{ id: LISTED, pinned: true, lastMessage: '3EB0NEW' }]);
        expect(fake.get(SID, PHONE)).toMatchObject({
          pinned: true,
          deletedAt: null,
          deletionFloor: COVERED_SEC * 1000,
        });
      });

      it('folds the rows a chat holds under both its spellings onto its state key, with its state and the floor', async () => {
        const lidStore: LidMappingStore = {
          getCached: () => undefined,
          resolveLid: () => null,
          lidsForPhone: phone => (phone === '628333' ? ['777333'] : []),
          remember: () => Promise.resolve(true),
        };
        fake = new FakeChatStateStore();
        const marked: ChatStateField[] = ['muteEndTime', 'archived', 'pinned', 'deletedAt', 'deletionFloor'];
        const deletedAt = COVERED_SEC * 1000;
        fake.rows.set(`${SID}\u0000${PHONE}`, {
          ...{ muteEndTime: null, archived: false, pinned: true, deletedAt, deletionFloor: deletedAt },
          observed: marked,
          updatedAt: 2,
        });
        fake.rows.set(`${SID}\u0000${LID}`, {
          ...{ muteEndTime: null, archived: false, pinned: false, deletedAt, deletionFloor: deletedAt },
          observed: marked,
          updatedAt: 1,
        });
        const restarted = new BaileysSessionStore(lidStore, SID, fake, event => events.push(event));

        restarted.recordMessage(message(PHONE, '3EB0NEW', COVERED_SEC + 100, false), 'text');
        await settle();

        expect([...fake.rows.keys()]).toEqual([`${SID}\u0000${PHONE}`]);
        expect(fake.get(SID, PHONE)).toMatchObject({ pinned: true, deletedAt: null, deletionFloor: deletedAt });
      });

      it('keeps the date of a deleted chat that holds no state, as a floor', async () => {
        const store = listedChat();
        store.recordMessage(message(PHONE, '3EB0OLD', COVERED_SEC - 10, false), 'text');
        store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
        store.removeChats([PHONE]);
        await settle();
        const restarted = await restartedWithNewMessage(store);

        expect(restarted.listChats()).toMatchObject([{ id: LISTED, pinned: false, lastMessage: '3EB0NEW' }]);
        expect(fake.get(SID, PHONE)).toMatchObject({ pinned: false, deletionFloor: COVERED_SEC * 1000 });
        expect(fake.get(SID, PHONE)?.deletedAt ?? null).toBeNull();
      });
    });
  });

  describe('a state an action made after a deletion, which came in one update with fields of a message', () => {
    const PIN_AT = DELETED_AT_MS + 1000;
    const deletedChat = async () => {
      const store = listedChat();
      store.recordMessage(message(PHONE, '3EB0OLD', COVERED_SEC - 10, false), 'text');
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      store.removeChats([PHONE]);
      await settle();
      return store;
    };
    // The event buffer merges the updates of one chat: the pin and a late message the deletion covered arrive as one.
    const lateMessage = (): Partial<Chat> => ({
      conversationTimestamp: COVERED_SEC - 5,
      unreadCount: 1,
      messages: [{ message: message(PHONE, '3EB0OLD2', COVERED_SEC - 5, false) }],
    });

    it('lists the chat by the state, without the message the deletion covered', async () => {
      const store = await deletedChat();
      store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: PIN_AT });
      store.upsertChats([Object.assign(datedBy({ id: PHONE, pinned: PINNED }, PIN_AT), lateMessage())]);
      await settle();

      expect(store.listChats()).toMatchObject([
        { id: LISTED, pinned: true, unreadCount: 0, timestamp: Math.floor(PIN_AT / 1000) },
      ]);
      expect(store.listChats()[0].lastMessage).toBeUndefined();
      expect(store.chatDeletedAt(PHONE)).toBe(COVERED_SEC * 1000);
      expect(fake.get(SID, PHONE)).toMatchObject({ pinned: true });
    });

    it('lists no chat for that update without the state', async () => {
      const store = await deletedChat();
      store.upsertChats([{ id: PHONE, ...lateMessage() }]);
      await settle();

      expect(store.listChats()).toEqual([]);
    });
  });

  describe('a mark as unread an action made after a deletion', () => {
    it('lists the chat, as a mute does, where a read does not', async () => {
      const arrive = async (reset: boolean, unreadCount: number) => {
        const store = listedChat();
        store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
        store.removeChats([PHONE]);
        await settle();
        store.noteSyncAction({ type: 'markChatAsRead', id: PHONE, at: DELETED_AT_MS + 1000, reset });
        store.upsertChats([datedBy({ id: PHONE, unreadCount }, DELETED_AT_MS + 1000)]);
        await settle();
        return store;
      };

      expect((await arrive(false, -1)).listChats().map(chat => chat.id)).toEqual([LISTED]);
      expect((await arrive(true, 0)).listChats()).toEqual([]);
    });
  });

  // The event buffer takes an update that follows a chat's deletion in one flush for its re-creation, and drops the
  // deletion; one that comes before it is the state of a chat the deletion has not reached. Either way the chat stays as
  // it was: the state is applied and the deletion is not, which a later deletion event of the chat applies.
  describe('a state an action made after a deletion that comes in its flush, or before it', () => {
    it.each([
      ['in the flush of the deletion', true],
      ['in a flush before it', false],
    ])('leaves the chat listed with that state when it comes %s', async (_when, sameFlush) => {
      const store = listedChat();
      const pin = () => {
        store.noteSyncAction({ type: 'pin_v1', id: PHONE, at: DELETED_AT_MS + 1000 });
        store.upsertChats([datedBy({ id: PHONE, pinned: PINNED }, DELETED_AT_MS + 1000)]);
      };
      if (!sameFlush) pin();
      store.noteSyncAction(deletion(false, PHONE, DELETED_AT_MS));
      if (sameFlush) pin();
      store.removeChats([PHONE]);
      await settle();

      expect(store.chatDeletedAt(PHONE)).toBeNull();
      expect(store.listChats()).toMatchObject([{ id: LISTED, pinned: true, lastMessage: undefined }]);
    });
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

/**
 * A reassigned number: the old holder's lid and the new holder's lid both map to one phone. The two chats are two
 * chats, so a deletion of one, and the message that re-creates the other, leave the other as it is, before and after a
 * restart.
 */
describe('Baileys chat deletions of a phone two lids hold', () => {
  const SID = 'sess-1';
  const PHONE = '15550100001@s.whatsapp.net';
  const LA = '39900313300001@lid';
  const LB = '39900313300002@lid';
  const BOTH = [
    { lid: LA, pn: PHONE },
    { lid: LB, pn: PHONE },
  ];
  // The newest message the deletion covered (seconds), when it was made, and when the gateway hears of it.
  const COVERED_SEC = 1_800_000_100;
  const MADE_MS = 1_800_000_200_000;
  const ARRIVED_MS = 1_800_000_900_000;
  const settle = (): Promise<unknown> => new Promise(resolve => setTimeout(resolve, 30));
  const message = (chatId: string, id: string, atSec: number): WAMessage => ({
    key: { remoteJid: chatId, fromMe: false, id },
    messageTimestamp: atSec,
    message: { conversation: id },
  });
  const deletion = (id: string) => ({
    type: 'deleteChat',
    id,
    at: MADE_MS,
    messageRange: { lastMessageTimestamp: COVERED_SEC },
    initial: false,
  });
  const stored = (chatId: string, id: string, timestamp: number) => ({
    chatId,
    id,
    fromMe: false,
    timestamp,
    body: id,
    type: 'text' as const,
  });
  const A_OLD = stored(LA, '3EB0TESTMESSAGEA001', COVERED_SEC - 10);
  const B_OLD = stored(LB, '3EB0TESTMESSAGEB001', COVERED_SEC - 20);
  const B_NEW = stored(LB, '3EB0TESTMESSAGEB002', COVERED_SEC + 300);
  const record = (store: BaileysSessionStore, row: ReturnType<typeof stored>) =>
    store.recordMessage(message(row.chatId, row.id, row.timestamp), 'text');
  const ids = (store: BaileysSessionStore) => store.listChats().map(chat => chat.id);

  let fake: FakeChatStateStore;
  beforeEach(() => {
    fake = new FakeChatStateStore();
    jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS);
  });
  afterEach(() => jest.restoreAllMocks());

  const session = (mappings = BOTH, lidStore?: LidMappingStore) => {
    const store = new BaileysSessionStore(lidStore, SID, fake);
    store.addLidMappings(mappings);
    return store;
  };
  const deleteLa = async (store: BaileysSessionStore) => {
    store.noteSyncAction(deletion(LA));
    store.removeChats([LA]);
    await settle();
  };
  const restarted = (rows: ReturnType<typeof stored>[], mappings = BOTH) => {
    const store = session(mappings);
    store.seedStoredPreviews(rows);
    return store;
  };

  it.each([
    ['in the session that saw the deletion', false],
    ['after a restart', true],
  ])("leaves the other holder's chat listed when one holder's chat is deleted, %s", async (_label, restart) => {
    const first = session();
    record(first, A_OLD);
    record(first, B_OLD);
    await deleteLa(first);
    const store = restart ? restarted([A_OLD, B_OLD]) : first;

    expect(ids(store)).toEqual([LB]);
    expect(store.chatDeletedAt(LB)).toBeNull();
    expect(store.chatDeletedAt(LA)).toBe(COVERED_SEC * 1000);
  });

  it.each([
    ['in the session that saw the deletion', false],
    ['after a restart', true],
  ])("keeps one holder's chat deleted when a message re-creates the other's, %s", async (_label, restart) => {
    const first = session();
    record(first, A_OLD);
    record(first, B_OLD);
    await deleteLa(first);
    record(first, B_NEW);
    await settle();
    const store = restart ? restarted([A_OLD, B_NEW]) : first;

    expect(ids(store)).toEqual([LB]);
    expect(store.chatDeletedAt(LA)).toBe(COVERED_SEC * 1000);
    expect(store.listChats()[0]).toMatchObject({ lastMessage: B_NEW.id });
  });

  it("keeps the other holder's archive when one holder's chat is deleted", async () => {
    const store = session();
    record(store, A_OLD);
    record(store, B_OLD);
    store.upsertChats([{ id: LB, archived: true }]);
    await settle();
    await deleteLa(store);

    expect(store.listChats()).toMatchObject([{ id: LB, archived: true }]);
    expect(restarted([A_OLD, B_OLD]).listChats()).toMatchObject([{ id: LB, archived: true }]);
  });

  it("keeps a state stored under the phone when only the table pairs it with the other holder's lid", async () => {
    // A row the phone holds from before it was known to have a second lid, which both holders read.
    await fake.remember(SID, PHONE, { archived: true });
    const lidStore: LidMappingStore = {
      getCached: lid => (lid === '39900313300001' || lid === '39900313300002' ? '15550100001' : undefined),
      resolveLid: jid => (jid === LA || jid === LB ? '15550100001' : null),
      lidsForPhone: phone => (phone === '15550100001' ? ['39900313300001', '39900313300002'] : []),
      findPhoneForLid: jid => Promise.resolve(jid === LA || jid === LB ? '15550100001' : null),
      findLidsForPhone: phone => Promise.resolve(phone === '15550100001' ? ['39900313300001', '39900313300002'] : []),
      remember: () => Promise.resolve(true),
    };
    const store = session([{ lid: LA, pn: PHONE }], lidStore);
    record(store, A_OLD);
    record(store, B_OLD);
    await deleteLa(store);

    expect(store.listChats()).toMatchObject([{ id: LB, archived: true }]);
    expect(fake.get(SID, PHONE)).toMatchObject({ archived: true });
  });

  // The deletion is stored under the phone while one lid holds it; the second holder reads that row too.
  it.each([
    ['in the session that saw the deletion', false],
    ['after a restart', true],
  ])(
    'lists both holders once one re-creates a chat deleted before the second was known, %s',
    async (_label, restart) => {
      const A_NEW = stored(LA, '3EB0TESTMESSAGEA003', COVERED_SEC + 300);
      const first = session([{ lid: LA, pn: PHONE }]);
      record(first, A_OLD);
      record(first, B_OLD);
      await deleteLa(first);
      first.addLidMappings([{ lid: LB, pn: PHONE }]);
      record(first, A_NEW);
      await settle();
      const store = restart ? restarted([A_NEW, B_OLD]) : first;

      expect(ids(store).sort()).toEqual([LA, LB].sort());
      expect(store.chatDeletedAt(LB)).toBeNull();
      store.upsertChats([{ id: LB, archived: true }]);
      await settle();
      expect(store.listChats().find(chat => chat.id === LB)?.archived).toBe(true);
    },
  );

  describe("the floor of one holder's chat a message re-created", () => {
    const A_NEW = stored(LA, '3EB0TESTMESSAGEA002', COVERED_SEC + 300);
    const older = (id: string) => ({ id, conversationTimestamp: COVERED_SEC - 5000, pinned: 1 });
    const pinnedOf = (store: BaileysSessionStore, id: string) => store.listChats().find(chat => chat.id === id)?.pinned;
    const recreated = async (restart: boolean) => {
      const first = session();
      record(first, A_OLD);
      record(first, B_OLD);
      await deleteLa(first);
      record(first, A_NEW);
      await settle();
      return restart ? restarted([A_NEW, B_OLD]) : first;
    };

    it.each([
      ['in the session that saw the deletion', false],
      ['after a restart', true],
    ])('refuses an update of that chat from before the deletion, %s', async (_label, restart) => {
      const store = await recreated(restart);

      store.upsertChats([older(LA)]);
      await settle();

      expect(pinnedOf(store, LA)).toBe(false);
      expect(store.chatDeletedAt(LA)).toBe(COVERED_SEC * 1000);
    });

    it.each([
      ['in the session that saw the deletion', false],
      ['after a restart', true],
    ])("applies the other holder's update of the same time, %s", async (_label, restart) => {
      const store = await recreated(restart);

      store.upsertChats([older(LB)]);
      await settle();

      expect(pinnedOf(store, LB)).toBe(true);
      expect(store.chatDeletedAt(LB)).toBeNull();
    });
  });

  it('tells the phone of no one holder once the cap has evicted its second lid', () => {
    process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES = '2';
    try {
      const store = session();
      store.upsertChats([{ id: PHONE, ephemeralExpiration: 86_400 }]);
      // A phone two lids hold names no one chat, so a send to it alone carries no timer.
      expect(store.getEphemeralExpiration(PHONE)).toBeUndefined();
      store.addLidMappings([
        { lid: '39900313300003@lid', pn: '15550100002@s.whatsapp.net' },
        { lid: '39900313300004@lid', pn: '15550100002@s.whatsapp.net' },
      ]);

      expect(store.getEphemeralExpiration(PHONE)).toBe(86_400);
    } finally {
      delete process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES;
    }
  });

  it('keeps a deletion recorded under the phone before its second lid was known, once it is learned, after a restart', async () => {
    const first = session([{ lid: LA, pn: PHONE }]);
    record(first, A_OLD);
    await deleteLa(first);
    first.addLidMappings([{ lid: LB, pn: PHONE }]);
    record(first, B_OLD);
    await settle();

    const store = restarted([A_OLD]);
    expect(ids(store)).toEqual([]);
    expect(store.chatDeletedAt(LA)).toBe(COVERED_SEC * 1000);

    // The other holder reads that row too, until a message re-creates its chat, which keeps no floor from a deletion
    // that may be the other's, and leaves the row to the chat it hides.
    record(store, B_NEW);
    await settle();
    expect(ids(store)).toEqual([LB]);
    expect(store.chatDeletedAt(LB)).toBeNull();
    expect(store.chatDeletedAt(LA)).toBe(COVERED_SEC * 1000);
    expect(ids(restarted([A_OLD, B_NEW]))).toEqual([LB]);
  });
});
