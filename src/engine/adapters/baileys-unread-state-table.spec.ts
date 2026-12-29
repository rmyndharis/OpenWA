import type { Chat, WAMessage } from '@whiskeysockets/baileys';
import { DataSource, type Repository } from 'typeorm';
import { ChatState } from './baileys-chat-state.entity';
import { ChatStateStoreService } from './baileys-chat-state-store.service';
import { BaileysSessionStore } from './baileys-session-store';

/**
 * What every writer of a chat record's unread count (`u`) and its remembered mark (`mc`, markCovered) leaves it in, from
 * every state a record reaches through the events Baileys raises, driven through the real store. A record that holds a mark
 * set by hand has a negative count; a count that replaces it keeps the mark in `mc`. Nothing here depends on the replay of
 * the session's own mark-read write: it is the table of a store that awaits none, and the note below must leave it as it is.
 */
const PHONE = '628111@s.whatsapp.net';
const LID = '484848@lid';

type Cell = string;
type Record_ = { unreadCount?: number | null; markCovered?: boolean } | undefined;
const recordOf = (store: BaileysSessionStore, id = PHONE): Record_ =>
  (store as unknown as { chats: { get(id: string): Record_ } }).chats.get(id);
const cellOf = (store: BaileysSessionStore, id = PHONE): Cell => {
  const record = recordOf(store, id);
  return record ? `u=${String(record.unreadCount)} mc=${record.markCovered === true ? 'T' : 'F'}` : 'none';
};
const upsert = (store: BaileysSessionStore, update: Partial<Chat>, id = PHONE): void =>
  store.upsertChats([{ id, ...update }]);

const AT = 1_700_000_000;
type Flush = { chat?: string; at?: number; told?: number; read?: string[]; empty?: string[]; first?: boolean };
/**
 * The messages of one flush as Baileys hands them over: the chat update with its own count of them (`told`), then the
 * messages, or those `first`. Of a message `read` in the same flush it leaves the status, and one that could not be
 * decrypted, or can be opened on the phone alone, comes `empty`.
 */
const deliver = (store: BaileysSessionStore, ids: string[], flush: Flush = {}): void => {
  const { chat = PHONE, at = 0, told = ids.length, read = [], empty = [], first = false } = flush;
  const messages = ids.map((id): WAMessage => ({
    key: { remoteJid: chat, fromMe: false, id },
    messageTimestamp: AT + at,
  }));
  const last = messages.findLast(message => !empty.includes(message.key.id!));
  const update = { id: chat, conversationTimestamp: AT + at, messages: [{ message: last }] };
  const tell = (): void => store.upsertChats([{ ...update, ...(told ? { unreadCount: told } : {}) }]);
  if (!first) tell();
  store.placeInbound(
    messages.map(message => {
      const id = message.key.id!;
      return { message, counts: !empty.includes(id), isRead: read.includes(id) };
    }),
    false,
  );
  if (first) tell();
  for (const message of messages) if (!empty.includes(message.key.id!)) store.recordMessage(message, 'text');
};

/** `count` messages that come in one flush. */
let serial = 0;
const receive = (store: BaileysSessionStore, count: number, flush: Flush = {}): void =>
  deliver(
    store,
    Array.from({ length: count }, () => `N${++serial}`),
    flush,
  );

/** The states a record reaches through real events. */
const STATES: Record<string, (store: BaileysSessionStore) => void> = {
  none: () => undefined,
  'u=0': store => upsert(store, { unreadCount: 0 }),
  'u=1': store => receive(store, 1),
  'u=3': store => receive(store, 3),
  'u=-1': store => upsert(store, { unreadCount: -1 }),
  'u=1 mc=T (mark, then a message)': store => {
    upsert(store, { unreadCount: -1 });
    receive(store, 1);
  },
  'u=2 mc=T (mark, then two messages in one flush)': store => {
    upsert(store, { unreadCount: -1 });
    receive(store, 2);
  },
  'u=2 mc=T (mark, message, message)': store => {
    upsert(store, { unreadCount: -1 });
    receive(store, 1);
    receive(store, 1);
  },
  'no count (a mute only)': store => upsert(store, { muteEndTime: 0 }),
};

/** What can happen to the record next, in the order of the table below. */
const EVENTS: Array<[string, (store: BaileysSessionStore) => void]> = [
  ['message +1', store => receive(store, 1)],
  ['flush of 2', store => receive(store, 2)],
  ['read synced (0)', store => upsert(store, { unreadCount: 0 })],
  ['mark synced (-1)', store => upsert(store, { unreadCount: -1 })],
  ['initial-sync read (null)', store => upsert(store, { unreadCount: null })],
  ['cancelled mark (own undefined)', store => upsert(store, { unreadCount: undefined })],
  ['update without a count (pin)', store => upsert(store, { pinned: 5 })],
  ['clearUnread(false)', store => store.clearUnread(PHONE, false)],
  ['clearUnread(true)', store => store.clearUnread(PHONE, true)],
  ['keepUnread', store => store.keepUnread(PHONE)],
];

/** The cell each event leaves a record in, per starting state. */
const TABLE: Record<string, Cell[]> = {
  none: [
    'u=1 mc=F',
    'u=2 mc=F',
    'u=0 mc=F',
    'u=-1 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=undefined mc=F',
    'none',
    'none',
    'none',
  ],
  'u=0': [
    'u=1 mc=F',
    'u=2 mc=F',
    'u=0 mc=F',
    'u=-1 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=1 mc=F',
  ],
  'u=1': [
    'u=2 mc=F',
    'u=3 mc=F',
    'u=0 mc=F',
    'u=-1 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=1 mc=F',
    'u=0 mc=F',
    'u=1 mc=F',
    'u=1 mc=F',
  ],
  'u=3': [
    'u=4 mc=F',
    'u=5 mc=F',
    'u=0 mc=F',
    'u=-1 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=3 mc=F',
    'u=0 mc=F',
    'u=3 mc=F',
    'u=3 mc=F',
  ],
  'u=-1': [
    'u=1 mc=T',
    'u=2 mc=T',
    'u=0 mc=F',
    'u=-1 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=-1 mc=F',
    'u=-1 mc=F',
    'u=0 mc=F',
    'u=-1 mc=F',
  ],
  'u=1 mc=T (mark, then a message)': [
    'u=2 mc=T',
    'u=3 mc=T',
    'u=0 mc=F',
    'u=-1 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=1 mc=T',
    'u=-1 mc=F',
    'u=1 mc=F',
    'u=1 mc=T',
  ],
  'u=2 mc=T (mark, then two messages in one flush)': [
    'u=3 mc=T',
    'u=4 mc=T',
    'u=0 mc=F',
    'u=-1 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=2 mc=T',
    'u=-1 mc=F',
    'u=2 mc=F',
    'u=2 mc=T',
  ],
  'u=2 mc=T (mark, message, message)': [
    'u=3 mc=T',
    'u=4 mc=T',
    'u=0 mc=F',
    'u=-1 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=2 mc=T',
    'u=-1 mc=F',
    'u=2 mc=F',
    'u=2 mc=T',
  ],
  'no count (a mute only)': [
    'u=1 mc=F',
    'u=2 mc=F',
    'u=0 mc=F',
    'u=-1 mc=F',
    'u=0 mc=F',
    'u=0 mc=F',
    'u=undefined mc=F',
    'u=undefined mc=F',
    'u=undefined mc=F',
    'u=1 mc=F',
  ],
};

describe('the unread count and mark of one record', () => {
  it('names the events the table lists', () => {
    expect(EVENTS.map(([name]) => name)).toEqual([
      'message +1',
      'flush of 2',
      'read synced (0)',
      'mark synced (-1)',
      'initial-sync read (null)',
      'cancelled mark (own undefined)',
      'update without a count (pin)',
      'clearUnread(false)',
      'clearUnread(true)',
      'keepUnread',
    ]);
    expect(Object.keys(TABLE)).toEqual(Object.keys(STATES));
  });

  describe.each(Object.keys(STATES))('from %s', state => {
    it.each(EVENTS.map(([name], index) => [name, index] as const))('after %s', (_event, index) => {
      const store = new BaileysSessionStore();
      STATES[state](store);
      EVENTS[index][1](store);
      expect(cellOf(store)).toBe(TABLE[state][index]);
    });

    it('is forgotten when the chat is deleted', () => {
      const store = new BaileysSessionStore();
      STATES[state](store);
      store.removeChats([PHONE]);
      expect(cellOf(store)).toBe('none');
    });
  });
});

/**
 * A restart between the state and the event, on a table both engines share, leaves what a client sees of the chat as the
 * event alone would: the count it lists, and whether a read has a mark to undo.
 */
describe('the unread count and mark of one record after a restart', () => {
  const SID = 'sess-1';
  let db: DataSource;
  let repo: Repository<ChatState>;
  beforeEach(async () => {
    db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [ChatState], synchronize: true });
    await db.initialize();
    repo = db.getRepository(ChatState);
  });
  afterEach(() => db.destroy());

  const engine = async () => {
    const states = new ChatStateStoreService(repo);
    await states.refreshSession(SID);
    const store = new BaileysSessionStore(undefined, SID, states);
    store.seedUnread(await states.unreadCounts(SID));
    return { states, store };
  };
  const shown = (store: BaileysSessionStore) => ({
    unreadCount: store.listChats()[0]?.unreadCount ?? 0,
    marked: store.isMarkedUnread(PHONE),
  });

  // keepUnread is no first event: it follows a message that came during a read, whose update brought the chat a record.
  const FIRST = EVENTS.filter(([name]) => name !== 'keepUnread');

  describe.each(Object.keys(STATES))('from %s', state => {
    it.each(FIRST)('and %s', async (_name, happen) => {
      const before = await engine();
      STATES[state](before.store);
      await before.states.flushUnread(SID);
      const after = await engine();
      happen(after.store);

      happen(before.store);
      expect(shown(after.store)).toEqual(shown(before.store));

      // And once more, from what the event left in the table, with the messages a mark was set over.
      await after.states.flushUnread(SID);
      const again = (await engine()).store;
      expect(shown(again)).toEqual(shown(before.store));
      for (const store of [again, before.store]) store.clearUnread(PHONE, true);
      expect(shown(again)).toEqual(shown(before.store));
    });
  });
});

const readThere = (store: BaileysSessionStore, id: string, chat = PHONE): void => store.readElsewhere(chat, [{ id }]);

describe('the messages a chat has to read', () => {
  it.each([
    ['as many as there are', 3],
    // One taken off for each of two receipts of a message read before.
    ['fewer', 1],
    ['none', 0],
    // A pin, or a message delivered again on another socket.
    ['more', 5],
  ])('are counted as they come where Baileys tells of %s', (_what, told) => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1']);
    deliver(store, ['M2', 'M3', 'M4'], { told });
    expect(cellOf(store)).toBe('u=4 mc=F');
  });

  it('are counted once where they come ahead of the chat update that tells of them', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1'], { first: true });
    expect(cellOf(store)).toBe('u=1 mc=F');
    deliver(store, ['M2', 'M3'], { first: true });
    expect(cellOf(store)).toBe('u=3 mc=F');
  });

  it('wait for the record of their chat, which a later flush brings', () => {
    const store = new BaileysSessionStore();
    const early: WAMessage = { key: { remoteJid: PHONE, fromMe: false, id: 'M1' }, messageTimestamp: AT };
    store.placeInbound([{ message: early, counts: true, isRead: false }], false);
    expect(cellOf(store)).toBe('none');
    deliver(store, ['M2', 'M3'], { told: 3 });
    expect(cellOf(store)).toBe('u=3 mc=F');
  });

  it('are counted once however often they are delivered, read or not', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1', 'M2', 'M3']);
    deliver(store, ['M1', 'M3', 'M4'], { told: 3 });
    deliver(store, ['M4'], { told: 0 });
    expect(cellOf(store)).toBe('u=4 mc=F');
    store.clearUnread(PHONE);
    deliver(store, ['M2', 'M4'], { told: 2 });
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('leave out one that came without its content until it comes with it, unless it was read by then', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1', 'E1', 'E2', 'E3'], { told: 1, empty: ['E1', 'E2', 'E3'], read: ['E3'] });
    readThere(store, 'E2');
    expect(cellOf(store)).toBe('u=1 mc=F');
    deliver(store, ['E1'], { told: 0 });
    expect(cellOf(store)).toBe('u=2 mc=F');
    deliver(store, ['N1'], { at: 1 });
    // The receipt says that the chat was read up to it, and N1 came after that.
    deliver(store, ['E2']);
    expect(cellOf(store)).toBe('u=1 mc=F');
    deliver(store, ['E3'], { at: 2 });
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('count one the phone hands over once, and list its chat', () => {
    const store = new BaileysSessionStore();
    const handOver = (id: string): void => {
      const message: WAMessage = { key: { remoteJid: PHONE, fromMe: false, id }, messageTimestamp: AT };
      store.placeInbound([{ message, counts: true, isRead: false }], true);
    };
    // One sent to a broadcast list is in the chat of its sender.
    const sent = { remoteJid: '123456@broadcast', participant: '628222@s.whatsapp.net', fromMe: false, id: 'LIST' };
    store.placeInbound([{ message: { key: sent, messageTimestamp: AT }, counts: true, isRead: false }], true);
    expect(store.listChats().map(chat => [chat.id, chat.unreadCount])).toEqual([['628222@c.us', 1]]);
    store.removeChats(['628222@s.whatsapp.net']);
    handOver('AD');
    expect(cellOf(store)).toBe('u=1 mc=F');
    expect(store.listChats()).toEqual([expect.objectContaining({ unreadCount: 1, timestamp: AT })]);
    deliver(store, ['M1']);
    handOver('M1');
    deliver(store, ['AD']);
    expect(cellOf(store)).toBe('u=2 mc=F');
  });

  it('leave out those the account sent, and one with a stub type that a chat update names', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1']);
    const own: WAMessage = { key: { remoteJid: PHONE, fromMe: true, id: 'O1' }, messageTimestamp: AT + 1 };
    store.placeInbound([{ message: own, counts: true, isRead: false }], false);
    const stub: WAMessage = { key: { remoteJid: PHONE, fromMe: false, id: 'S1' }, messageStubType: 2 };
    for (const message of [own, stub]) upsert(store, { unreadCount: 1, messages: [{ message }] });
    expect(cellOf(store)).toBe('u=1 mc=F');
  });

  it('stay counted once the session knows too many to hold their ids', () => {
    process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES = '2';
    try {
      const store = new BaileysSessionStore();
      ['M1', 'M2', 'M3', 'M4'].forEach((id, at) => deliver(store, [id], { at }));
      expect(cellOf(store)).toBe('u=4 mc=F');
      readThere(store, 'M3');
      expect(cellOf(store)).toBe('u=1 mc=F');

      const late = new BaileysSessionStore();
      for (const [id, at] of [
        ['M1', 10],
        ['M2', 20],
        ['L1', 5],
        ['L2', 6],
      ] as const)
        deliver(late, [id], { at });
      readThere(late, 'L2');
      expect(cellOf(late)).toBe('u=2 mc=F');
      for (const [id, at] of [
        ['L3', 7],
        ['L4', 8],
        ['L5', 9],
      ] as const)
        deliver(late, [id], { at });
      readThere(late, 'L5');
      expect(cellOf(late)).toBe('u=3 mc=F');

      // What the last start left has no date of its own to give to those let go since.
      const started = new BaileysSessionStore();
      started.seedUnread([{ chatId: PHONE, unreadCount: 1 }]);
      started.clearUnread(PHONE);
      ['M1', 'M2', 'M3', 'M4'].forEach((id, at) => deliver(started, [id], { at }));
      readThere(started, 'M4');
      expect(cellOf(started)).toBe('u=0 mc=F');
    } finally {
      delete process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES;
    }
  });
});

describe('the count of a chat whose place in memory other chats took', () => {
  // Its record still tells how many there were, and nothing which they are.
  const crowded = (count: (store: BaileysSessionStore) => void, held = 'u=3 mc=F'): BaileysSessionStore => {
    process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES = '2';
    try {
      const store = new BaileysSessionStore();
      count(store);
      for (const id of ['1@g.us', '2@g.us']) {
        store.upsertChats([{ id, unreadCount: 0 }], true);
        upsert(store, { pinned: 1 });
      }
      expect(cellOf(store)).toBe(held);
      return store;
    } finally {
      delete process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES;
    }
  };

  it('holds until the newest message it received is read', () => {
    const store = crowded(each => {
      deliver(each, ['M1', 'M2'], { at: 1 });
      deliver(each, ['M3'], { at: 2 });
    });
    readThere(store, 'M2');
    expect(cellOf(store)).not.toBe('u=0 mc=F');
    readThere(store, 'M3');
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('holds the mark set by hand over it, or beneath it', () => {
    const over = crowded(each => {
      deliver(each, ['M1']);
      upsert(each, { unreadCount: -1 });
    }, 'u=-1 mc=F');
    deliver(over, ['M2'], { at: 1 });
    expect(cellOf(over)).toBe('u=1 mc=T');
    const beneath = crowded(each => {
      upsert(each, { unreadCount: -1 });
      deliver(each, ['M1']);
    }, 'u=1 mc=T');
    beneath.clearUnread(PHONE);
    expect(cellOf(beneath)).toBe('u=-1 mc=F');
  });

  it('holds for an older message where the session recorded none', () => {
    const store = crowded(each => {
      for (const id of ['M1', 'M2', 'M3']) {
        const message: WAMessage = { key: { remoteJid: PHONE, fromMe: false, id }, messageTimestamp: AT };
        upsert(each, { unreadCount: 1, messages: [{ message }] });
      }
    });
    deliver(store, ['L1'], { at: -5 });
    readThere(store, 'L1');
    expect(cellOf(store)).toBe('u=3 mc=F');
  });
});

describe('the messages a history chunk counts', () => {
  const chunk = (store: BaileysSessionStore, unreadCount: number, at?: number, id = PHONE): void =>
    store.upsertChats([{ id, unreadCount, ...(at === undefined ? {} : { conversationTimestamp: AT + at }) }], true);

  it('are those up to its newest, beside the ones that came since', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1'], { at: 5 });
    chunk(store, 2, 0);
    expect(cellOf(store)).toBe('u=3 mc=F');
    // The same chunk again, as after a reconnect.
    chunk(store, 2, 0);
    expect(cellOf(store)).toBe('u=3 mc=F');
    // One that the phone made when it had read them.
    chunk(store, 0, 4);
    expect(cellOf(store)).toBe('u=1 mc=F');
    chunk(store, 0, 5);
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('are the newest of those the session knows, and others before them', () => {
    const store = new BaileysSessionStore();
    ['M1', 'M2', 'M3', 'M4'].forEach((id, at) => deliver(store, [id], { at }));
    chunk(store, 6, 3);
    expect(cellOf(store)).toBe('u=6 mc=F');
    readThere(store, 'M1');
    expect(cellOf(store)).toBe('u=3 mc=F');
  });

  it('are the last ones where the phone had read more', () => {
    const store = new BaileysSessionStore();
    ['M1', 'M2', 'M3', 'M4'].forEach((id, at) => deliver(store, [id], { at }));
    chunk(store, 2, 3);
    expect(cellOf(store)).toBe('u=2 mc=F');
    readThere(store, 'M3');
    expect(cellOf(store)).toBe('u=1 mc=F');
  });

  it('are counted once where they are delivered as well', () => {
    const store = new BaileysSessionStore();
    chunk(store, 4, 3);
    deliver(store, ['M3', 'M4', 'M5'], { at: 3 });
    expect(cellOf(store)).toBe('u=4 mc=F');
    deliver(store, ['M6'], { at: 4 });
    expect(cellOf(store)).toBe('u=5 mc=F');
    readThere(store, 'M5');
    expect(cellOf(store)).toBe('u=1 mc=F');
  });

  it('say nothing of a mark set by hand, which the app state alone takes back', () => {
    const stamp = { [Symbol.for('openwa.sync-action.unreadCount')]: { at: (AT + 5) * 1000, value: -1 } };
    const store = new BaileysSessionStore();
    upsert(store, { ...stamp, unreadCount: -1 });
    // It stands for the chat in the listing until a message comes that is newer.
    chunk(store, 2, 0);
    expect(cellOf(store)).toBe('u=-1 mc=F');
    deliver(store, ['M1'], { at: 6 });
    expect(cellOf(store)).toBe('u=3 mc=T');
    chunk(store, 0, 6);
    expect(cellOf(store)).toBe('u=-1 mc=F');
    // One that was merged with a newer message counts it.
    chunk(store, 1, 7);
    expect(cellOf(store)).toBe('u=1 mc=T');
  });

  // A restart in the middle of a sync: the messages that came by themselves are known by their number alone.
  it.each([
    ['made before the messages of the last start says that nothing is unread', 0, 2],
    ['counts messages from before them, or the same again', 1, 2],
    ['counts more', 4, 4],
  ])('leave the higher count where a chunk %s', (_what, count, left) => {
    const store = new BaileysSessionStore();
    store.seedStoredPreviews([
      { chatId: '628111@c.us', id: 'OLD', fromMe: false, timestamp: AT + 9, body: '', type: 'text' },
    ]);
    store.seedUnread([{ chatId: PHONE, unreadCount: 2 }]);
    chunk(store, count, 0);
    expect(cellOf(store)).toBe(`u=${left} mc=F`);
    // One older than the chunk is none of those from before the start.
    deliver(store, ['U1'], { at: -1 });
    readThere(store, 'U1');
    expect(cellOf(store)).toBe(`u=${left} mc=F`);
    deliver(store, ['M1'], { at: 10 });
    readThere(store, 'OLD');
    expect(cellOf(store)).toBe('u=1 mc=F');
  });

  it('are none where the account deleted or cleared the chat since the chunk was made', () => {
    const range = { lastMessageTimestamp: AT + 1 };
    for (const type of ['deleteChat', 'clearChat']) {
      const store = new BaileysSessionStore();
      deliver(store, ['M1']);
      store.noteSyncAction({ type, id: PHONE, at: (AT + 5) * 1000, messageRange: range });
      deliver(store, ['M2'], { at: 9 });
      expect(cellOf(store)).toBe('u=1 mc=F');
      chunk(store, 1, 0);
      expect(cellOf(store)).toBe('u=1 mc=F');
      chunk(store, 3, 9);
      expect(cellOf(store)).toBe('u=3 mc=F');
    }
  });

  it('are none of those known by themselves where a chunk that tells no time counts none', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1']);
    chunk(store, 0);
    expect(cellOf(store)).toBe('u=1 mc=F');
  });

  it('are all those known where it does not tell its time', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1']);
    chunk(store, 5);
    expect(cellOf(store)).toBe('u=5 mc=F');
    deliver(store, ['M2'], { at: 1 });
    expect(cellOf(store)).toBe('u=6 mc=F');
  });
});

describe('a chat read up to a message', () => {
  const READERS: Array<[string, (store: BaileysSessionStore, id: string, chat?: string) => void]> = [
    ['the session', (store, id, chat = PHONE) => store.readUpTo(chat, [id])],
    ['another device of the account', readThere],
  ];
  const twins = (): BaileysSessionStore => {
    const store = new BaileysSessionStore();
    store.addLidMappings([{ lid: LID, pn: PHONE }]);
    return store;
  };
  const cells = (store: BaileysSessionStore): Cell[] => [cellOf(store, LID), cellOf(store)];

  describe.each(READERS)('by %s', (_who, read) => {
    it('holds what came after it, whatever is read again', () => {
      const store = new BaileysSessionStore();
      deliver(store, ['M1', 'M2', 'M3', 'M4', 'M5']);
      read(store, 'M2');
      expect(cellOf(store)).toBe('u=3 mc=F');
      for (const id of ['M2', 'M1']) read(store, id);
      expect(cellOf(store)).toBe('u=3 mc=F');
      read(store, 'M5');
      expect(cellOf(store)).toBe('u=0 mc=F');
      deliver(store, ['M6', 'M7']);
      for (const id of ['M5', 'M3', 'M1']) read(store, id);
      expect(cellOf(store)).toBe('u=2 mc=F');
      read(store, 'M6');
      expect(cellOf(store)).toBe('u=1 mc=F');
    });

    it('holds a newer one that came before it, as where it could be decrypted only on its second delivery', () => {
      const store = new BaileysSessionStore();
      deliver(store, ['M2', 'M3'], { at: 5 });
      deliver(store, ['M1'], { at: 1 });
      expect(cellOf(store)).toBe('u=3 mc=F');
      read(store, 'M1');
      expect(cellOf(store)).toBe('u=2 mc=F');
    });

    it('holds nothing before the newest message recorded, though that one is none to read', () => {
      const store = new BaileysSessionStore();
      deliver(store, ['M1']);
      deliver(store, ['X1'], { told: 0, at: 1, empty: ['X1'] });
      store.recordMessage({ key: { remoteJid: PHONE, fromMe: false, id: 'X1' }, messageTimestamp: AT + 1 }, 'text');
      read(store, 'X1');
      expect(cellOf(store)).toBe('u=0 mc=F');
    });

    it.each([
      ['a read of the whole chat', (store: BaileysSessionStore) => store.clearUnread(PHONE)],
      ['the undo of a mark', (store: BaileysSessionStore) => upsert(store, { unreadCount: 0 })],
      ['its deletion', (store: BaileysSessionStore) => store.removeChats([PHONE])],
    ])('holds what came after %s when an older message is read', (_what, happen) => {
      const store = new BaileysSessionStore();
      deliver(store, ['M1', 'M2', 'M3']);
      happen(store);
      deliver(store, ['M4', 'M5'], { at: 5 });
      for (const id of ['M1', 'M3']) read(store, id);
      expect(cellOf(store)).toBe('u=2 mc=F');
    });

    it('is no chat of another message', () => {
      const store = new BaileysSessionStore();
      deliver(store, ['M1', 'M2']);
      deliver(store, ['X1', 'X2'], { chat: '1@g.us', at: 5 });
      read(store, 'X1');
      expect(cellOf(store)).toBe('u=2 mc=F');
    });

    describe('with messages from before the start', () => {
      const started = (): BaileysSessionStore => {
        const store = new BaileysSessionStore();
        const newest = {
          chatId: '628111@c.us',
          id: 'OLD',
          fromMe: false,
          timestamp: AT,
          body: '',
          type: 'text',
        } as const;
        store.seedStoredPreviews([newest]);
        store.seedUnread([{ chatId: PHONE, unreadCount: 3 }]);
        return store;
      };

      it('holds what came since for the newest stored message, and for any later one', () => {
        const [stored, later] = [started(), started()];
        for (const store of [stored, later]) deliver(store, ['M1', 'M2'], { at: 1 });
        expect(cellOf(stored)).toBe('u=5 mc=F');
        read(stored, 'OLD');
        expect(cellOf(stored)).toBe('u=2 mc=F');
        read(later, 'M1');
        expect(cellOf(later)).toBe('u=1 mc=F');
      });

      it('holds them for one older than the newest stored message, though it came since', () => {
        const store = started();
        deliver(store, ['M0'], { at: -5 });
        read(store, 'M0');
        expect(cellOf(store)).toBe('u=3 mc=F');
      });

      it('holds them for one from before the start where none of theirs is stored, and not for one sent since', () => {
        const store = new BaileysSessionStore();
        store.seedUnread([{ chatId: PHONE, unreadCount: 2 }]);
        const now = Math.floor(Date.now() / 1000) - AT;
        deliver(store, ['M0'], { at: now - 60 });
        read(store, 'M0');
        expect(cellOf(store)).toBe('u=2 mc=F');
        deliver(store, ['M1'], { at: now + 1 });
        read(store, 'M1');
        expect(cellOf(store)).toBe('u=0 mc=F');
      });
    });

    it('leaves nothing from before the start under either spelling for the newest stored message', () => {
      const store = twins();
      store.seedStoredPreviews([{ chatId: LID, id: 'OLD', fromMe: false, timestamp: AT, body: '', type: 'text' }]);
      store.seedUnread([PHONE, LID].map(chatId => ({ chatId, unreadCount: 2 })));
      read(store, 'OLD', LID);
      expect(cells(store)).toEqual(['u=0 mc=F', 'u=0 mc=F']);
    });

    it('is one chat under both spellings of it', () => {
      const store = twins();
      deliver(store, ['L1', 'L2'], { chat: LID });
      deliver(store, ['P1', 'P2'], { at: 1 });
      read(store, 'L1');
      expect(cells(store)).toEqual(['u=1 mc=F', 'u=2 mc=F']);
      read(store, 'P1', LID);
      expect(cells(store)).toEqual(['u=0 mc=F', 'u=1 mc=F']);
    });

    it('tells the messages of one second by the order they came in, also under two spellings', () => {
      const [first, second] = [twins(), twins()];
      for (const store of [first, second]) {
        deliver(store, ['P1']);
        deliver(store, ['L1'], { chat: LID });
      }
      read(first, 'P1');
      read(second, 'L1');
      expect([cells(first), cells(second)]).toEqual([
        ['u=1 mc=F', 'u=0 mc=F'],
        ['u=0 mc=F', 'u=0 mc=F'],
      ]);
    });
  });

  // How many of the messages from before the start are unread is known, and not which.
  it('takes one off for each older message another device names, once, and none for one the session names', () => {
    const store = new BaileysSessionStore();
    store.seedUnread([{ chatId: PHONE, unreadCount: 3 }]);
    store.readUpTo(PHONE, ['O1', 'O2']);
    expect(cellOf(store)).toBe('u=3 mc=F');
    readThere(store, 'O1');
    store.readElsewhere(PHONE, [{ id: 'O1' }, { id: 'O2' }]);
    expect(cellOf(store)).toBe('u=1 mc=F');
    // A voice note played there was read before, in a receipt of its own.
    store.readElsewhere(PHONE, [{ id: 'V1', isPlayed: true }]);
    expect(cellOf(store)).toBe('u=1 mc=F');

    // Off one spelling of the chat, and a mark beneath them goes with the last.
    const two = twins();
    two.seedUnread([PHONE, LID].map(chatId => ({ chatId, unreadCount: -4 })));
    two.readElsewhere(PHONE, [{ id: 'O1' }, { id: 'O2' }, { id: 'O3' }]);
    expect(cells(two).sort()).toEqual(['u=0 mc=F', 'u=1 mc=T']);
    // One set over them stays.
    const over = new BaileysSessionStore();
    over.seedUnread([{ chatId: PHONE, unreadCount: -5 }]);
    over.readElsewhere(PHONE, [{ id: 'O1' }, { id: 'O2' }]);
    expect(cellOf(over)).toBe('u=-1 mc=F');
  });

  it('keeps the messages beneath a mark set by hand over them, for the next message and for the undo of the mark', () => {
    const [store, undone] = [new BaileysSessionStore(), new BaileysSessionStore()];
    for (const marked of [store, undone]) {
      deliver(marked, ['M1', 'M2', 'M3']);
      upsert(marked, { unreadCount: -1 });
      readThere(marked, 'M1');
      expect(cellOf(marked)).toBe('u=-1 mc=F');
    }
    deliver(store, ['M4'], { at: 1 });
    expect(cellOf(store)).toBe('u=3 mc=T');
    undone.clearUnread(PHONE, true);
    expect(cellOf(undone)).toBe('u=2 mc=F');
  });

  it('remembers a mark that comes in one update with a message, and one that comes with its undo', () => {
    const merged = (value: number): BaileysSessionStore => {
      const store = new BaileysSessionStore();
      deliver(store, ['M1']);
      const message: WAMessage = { key: { remoteJid: PHONE, fromMe: false, id: 'M2' }, messageTimestamp: AT + 9 };
      const stamp = { [Symbol.for('openwa.sync-action.unreadCount')]: { at: (AT + 5) * 1000, value } };
      upsert(store, { ...stamp, unreadCount: 1, conversationTimestamp: AT + 9, messages: [{ message }] });
      store.placeInbound([{ message, counts: true, isRead: false }], false);
      return store;
    };
    expect(cellOf(merged(-1))).toBe('u=2 mc=T');
    // M1 was read when the mark was undone, M2 came after that.
    expect(cellOf(merged(0))).toBe('u=1 mc=F');
  });

  it('keeps a mark set by hand beneath the messages, which goes with the last of them where another device read it', () => {
    const marked = (): BaileysSessionStore => {
      const store = new BaileysSessionStore();
      upsert(store, { unreadCount: -1 });
      readThere(store, 'M0');
      expect(cellOf(store)).toBe('u=-1 mc=F');
      deliver(store, ['M1', 'M2']);
      return store;
    };
    const [here, there] = [marked(), marked()];
    here.readUpTo(PHONE, ['M1']);
    readThere(there, 'M1');
    expect([cellOf(here), cellOf(there)]).toEqual(['u=1 mc=T', 'u=1 mc=T']);
    here.readUpTo(PHONE, ['M2']);
    readThere(there, 'M2');
    expect([cellOf(here), cellOf(there)]).toEqual(['u=-1 mc=F', 'u=0 mc=F']);
  });

  it('is one chat for the undo of a mark, whichever spelling the app state names', () => {
    const store = twins();
    upsert(store, { unreadCount: -1 });
    deliver(store, ['L1'], { chat: LID });
    const stamp = { [Symbol.for('openwa.sync-action.unreadCount')]: { at: (AT + 5) * 1000, value: 0 } };
    upsert(store, { ...stamp, unreadCount: 0 }, LID);
    expect(cells(store)).toEqual(['u=0 mc=F', 'u=0 mc=F']);
  });

  it('keeps a mark set by hand over a message that comes after it, but was sent before', () => {
    const stamp = { [Symbol.for('openwa.sync-action.unreadCount')]: { at: (AT + 5) * 1000, value: -1 } };
    const [store, read] = [new BaileysSessionStore(), new BaileysSessionStore()];
    for (const marked of [store, read]) upsert(marked, { ...stamp, unreadCount: -1 });
    deliver(store, ['U1'], { at: 1 });
    // Read on the phone before it was marked, and before it could be decrypted here.
    readThere(read, 'U1');
    deliver(read, ['U1'], { at: 1 });
    expect([cellOf(store), cellOf(read)]).toEqual(['u=-1 mc=F', 'u=-1 mc=F']);
    for (const marked of [store, read]) deliver(marked, ['M1'], { at: 6 });
    expect([cellOf(store), cellOf(read)]).toEqual(['u=2 mc=T', 'u=1 mc=T']);
    for (const marked of [store, read]) readThere(marked, 'M1');
    expect([cellOf(store), cellOf(read)]).toEqual(['u=0 mc=F', 'u=0 mc=F']);
  });

  it('sets a mark of this gateway by what the chat holds, however far ahead its clock is', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1']);
    const echo = (): void => {
      const stamp = { [Symbol.for('openwa.sync-action.unreadCount')]: { at: Date.now(), value: -1 } };
      upsert(store, { ...stamp, unreadCount: -1 });
    };
    store.noteOwnChatWrite(PHONE, 'unreadCount');
    echo();
    expect(cellOf(store)).toBe('u=-1 mc=F');
    deliver(store, ['M2'], { at: 1 });
    expect(cellOf(store)).toBe('u=2 mc=T');
    // Its echo can come again, or after a message.
    echo();
    expect(cellOf(store)).toBe('u=2 mc=T');
    // And a deletion made before it can be told after it, with the next message.
    const range = { lastMessageTimestamp: AT + 1 };
    store.noteSyncAction({ type: 'deleteChat', id: PHONE, at: Date.now() - 60_000, messageRange: range });
    deliver(store, ['M3'], { at: 2 });
    expect(cellOf(store)).toBe('u=1 mc=T');

    // Over a chat that was read, too, for a message sent before that comes late.
    const read = new BaileysSessionStore();
    deliver(read, ['M1'], { at: 5 });
    read.clearUnread(PHONE);
    upsert(read, { unreadCount: -1 });
    deliver(read, ['U1'], { at: 1 });
    expect(cellOf(read)).toBe('u=-1 mc=F');
  });

  it('holds what came after the account cleared it on another device', () => {
    const cleared = (at: number | 'here', initial?: boolean): Cell => {
      const store = new BaileysSessionStore();
      ['M1', 'M2'].forEach((id, i) => deliver(store, [id], { at: i * 5 }));
      // A clear made here is noted first, and dated by the library after that.
      if (at === 'here') store.noteOwnChatWrite(PHONE, 'clear');
      store.noteSyncAction({ type: 'clearChat', id: PHONE, at: at === 'here' ? Date.now() : at, initial });
      return cellOf(store);
    };
    expect(cleared((AT + 4) * 1000)).toBe('u=1 mc=F');
    // In its own second it is not known which came first.
    expect(cleared((AT + 5) * 1000 + 900)).toBe('u=1 mc=F');
    expect(cleared((AT + 6) * 1000)).toBe('u=0 mc=F');
    // Before the device was linked, which the history told, or here, where the route reads what it cleared.
    expect(cleared((AT + 6) * 1000, true)).toBe('u=2 mc=F');
    expect(cleared('here')).toBe('u=2 mc=F');
  });

  it('holds what came after a message read in the flush it came in', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1']);
    deliver(store, ['M2', 'M3', 'M4'], { told: 1, read: ['M2', 'M3'] });
    expect(cellOf(store)).toBe('u=1 mc=F');
    deliver(store, ['M5'], { told: 0, read: ['M5'] });
    expect(cellOf(store)).toBe('u=0 mc=F');
    // Another device read it, and with it took back the mark set before it came.
    upsert(store, { unreadCount: -1 });
    deliver(store, ['M6'], { told: 0, read: ['M6'] });
    expect(cellOf(store)).toBe('u=0 mc=F');
  });
});

/** An app-state sync can come after the messages that came after what it tells: those are not read by it, nor under it. */
describe('the unread count of messages newer than a mark or its undo that is told after them', () => {
  const AT = 1_700_000_000;
  const told = (unreadCount: number, at: number): Partial<Chat> => ({
    unreadCount,
    [Symbol.for('openwa.sync-action.unreadCount')]: { at: (AT + at) * 1000, value: unreadCount },
  });

  it.each([
    ['the undo of a mark made before them', told(0, 5), 'u=3 mc=F'],
    ['a mark made before them', told(-1, 5), 'u=3 mc=T'],
    ['the undo of a mark made in their second', told(0, 10), 'u=3 mc=F'],
    ['the undo of a mark made after them', told(0, 15), 'u=0 mc=F'],
    ['a mark made after them', told(-1, 15), 'u=-1 mc=F'],
  ])('after %s', (_what, action, left) => {
    const store = new BaileysSessionStore();
    upsert(store, { unreadCount: -1 });
    receive(store, 3, { at: 10 });
    const restarted = new BaileysSessionStore();
    restarted.seedStoredPreviews([
      { chatId: '628111@c.us', id: 'OLD', fromMe: false, timestamp: AT + 10, body: '', type: 'text' },
    ]);
    restarted.seedUnread([{ chatId: PHONE, unreadCount: -6 }]);
    for (const each of [store, restarted]) upsert(each, action);
    expect([cellOf(store), cellOf(restarted)]).toEqual([left, left]);
  });
});

/**
 * Baileys replays the session's own mark-read write as a chat update with a count of zero. When its event buffer holds the
 * replay, the zero reaches the store after the read has returned, and the session notes that it is due (`expectReadEcho`).
 * That zero must not wipe a count raised after the read reset the counts, which the write's range stops short of. Any
 * other update leaves the table above as it is.
 */
describe('the unread count and mark of one record while the replay of a mark-read write is awaited', () => {
  const awaiting = (state: string): BaileysSessionStore => {
    const store = new BaileysSessionStore();
    STATES[state](store);
    store.expectReadEcho(PHONE);
    return store;
  };

  /** The cell the zero of the replay leaves each state in. */
  const AFTER_THE_REPLAY: Record<string, Cell> = {
    none: 'u=0 mc=F',
    'u=0': 'u=0 mc=F',
    'u=1': 'u=1 mc=F',
    'u=3': 'u=3 mc=F',
    'u=-1': 'u=0 mc=F',
    'u=1 mc=T (mark, then a message)': 'u=1 mc=T',
    'u=2 mc=T (mark, then two messages in one flush)': 'u=2 mc=T',
    'u=2 mc=T (mark, message, message)': 'u=2 mc=T',
    'no count (a mute only)': 'u=0 mc=F',
  };

  describe.each(Object.keys(STATES))('from %s', state => {
    it('keeps a count above zero when the zero arrives, and applies the zero to any other record', () => {
      const store = awaiting(state);
      upsert(store, { unreadCount: 0 });
      expect(cellOf(store)).toBe(AFTER_THE_REPLAY[state]);
    });

    it('applies a zero that comes after it, as the replay is not awaited twice', () => {
      const store = awaiting(state);
      upsert(store, { unreadCount: 0 });
      upsert(store, { unreadCount: 0 });
      expect(cellOf(store)).toBe('u=0 mc=F');
    });

    it('takes a count above zero as the replay, adds it, and applies a zero that comes after', () => {
      const store = awaiting(state);
      receive(store, 1);
      expect(cellOf(store)).toBe(TABLE[state][0]);
      upsert(store, { unreadCount: 0 });
      expect(cellOf(store)).toBe('u=0 mc=F');
    });

    it('is not asked about a write that was never confirmed', () => {
      const store = new BaileysSessionStore();
      STATES[state](store);
      upsert(store, { unreadCount: 0 });
      expect(cellOf(store)).toBe('u=0 mc=F');
    });
  });

  it.each([
    ['a mark cancelled on the phone', { unreadCount: undefined }, 'u=0 mc=F'],
    ['a read synced as the first of an initial sync', { unreadCount: null }, 'u=0 mc=F'],
    ['a mark set on the phone', { unreadCount: -1 }, 'u=-1 mc=F'],
  ] as Array<[string, Partial<Chat>, Cell]>)('ends the wait with %s, and applies it', (_what, update, cell) => {
    const store = awaiting('u=3');
    upsert(store, update);
    expect(cellOf(store)).toBe(cell);
    receive(store, 2);
    upsert(store, { unreadCount: 0 });
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('keeps a message that came in the second the write was made in', () => {
    const store = awaiting('u=1');
    const stamp = { [Symbol.for('openwa.sync-action.unreadCount')]: { at: AT * 1000 + 900, value: 0 } };
    upsert(store, { ...stamp, unreadCount: 0 });
    expect(cellOf(store)).toBe('u=1 mc=F');
  });

  it('keeps every message that came since the read, however late the write that undid the mark was made', () => {
    const store = new BaileysSessionStore();
    upsert(store, { unreadCount: -1 });
    store.clearUnread(PHONE);
    receive(store, 2, { at: Math.floor(Date.now() / 1000) - AT - 5 });
    store.noteOwnChatWrite(PHONE, 'unreadCount');
    const stamp = { [Symbol.for('openwa.sync-action.unreadCount')]: { at: Date.now(), value: 0 } };
    upsert(store, { ...stamp, unreadCount: 0 });
    expect(cellOf(store)).toBe('u=2 mc=F');
  });

  it('keeps waiting through an update that carries no count', () => {
    const store = awaiting('u=3');
    upsert(store, { pinned: 5 });
    upsert(store, { unreadCount: 0 });
    expect(cellOf(store)).toBe('u=3 mc=F');
  });

  it('still applies the other fields of the update that carries the zero', () => {
    const store = awaiting('u=3');
    upsert(store, { unreadCount: 0, pinned: 5, muteEndTime: -1 });
    expect(recordOf(store)).toMatchObject({ unreadCount: 3, pinned: 5, muteEndTime: -1 });
  });

  it('waits for the chat the write was keyed to, and for no other', () => {
    const store = new BaileysSessionStore();
    receive(store, 2);
    store.expectReadEcho('628222@s.whatsapp.net');
    upsert(store, { unreadCount: 0 });
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('is not met by the zero of a twin record of the chat, which is no replay of this write', () => {
    const store = new BaileysSessionStore();
    store.addLidMappings([{ lid: LID, pn: PHONE }]);
    receive(store, 2);
    receive(store, 1, { chat: LID });
    store.expectReadEcho(PHONE);
    upsert(store, { unreadCount: 0 }, LID);
    expect(cellOf(store, LID)).toBe('u=0 mc=F');
    expect(cellOf(store)).toBe('u=2 mc=F');
    upsert(store, { unreadCount: 0 });
    expect(cellOf(store)).toBe('u=2 mc=F');
  });

  // A count synced under the other spelling of a chat that has a record under one only goes to that record, by the
  // same rules as one synced under its own: it names no time and no message, so it is no chat of its own.
  describe('a count synced under the other spelling of the chat', () => {
    const twinStore = (): BaileysSessionStore => {
      const store = new BaileysSessionStore();
      store.addLidMappings([{ lid: LID, pn: PHONE }]);
      return store;
    };

    it('reads the chat', () => {
      const store = twinStore();
      receive(store, 3);
      upsert(store, { unreadCount: 0 }, LID);
      expect([cellOf(store), cellOf(store, LID)]).toEqual(['u=0 mc=F', 'none']);
    });

    it('is taken for the replay of a write keyed to its own spelling', () => {
      const store = twinStore();
      receive(store, 2);
      store.expectReadEcho(LID);
      upsert(store, { unreadCount: 0 }, LID);
      expect([cellOf(store), cellOf(store, LID)]).toEqual(['u=2 mc=F', 'none']);
    });
  });

  it('forgets what it awaits when the socket that held the replay is replaced', () => {
    const store = awaiting('u=3');
    store.dropReadEchoes();
    upsert(store, { unreadCount: 0 });
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  describe('for as long as Baileys can hold the replay', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it.each([
      [34_999, 'u=3 mc=F'],
      [35_001, 'u=0 mc=F'],
    ])('after %i ms, a zero leaves the record at %s', (elapsed, cell) => {
      const store = awaiting('u=3');
      jest.advanceTimersByTime(elapsed);
      upsert(store, { unreadCount: 0 });
      expect(cellOf(store)).toBe(cell);
    });

    it('lets a later write note the chat again', () => {
      const store = awaiting('u=3');
      jest.advanceTimersByTime(40_000);
      store.expectReadEcho(PHONE);
      upsert(store, { unreadCount: 0 });
      expect(cellOf(store)).toBe('u=3 mc=F');
    });
  });
});
