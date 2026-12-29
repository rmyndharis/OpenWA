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

/** The states a record reaches through real events. */
const STATES: Record<string, (store: BaileysSessionStore) => void> = {
  none: () => undefined,
  'u=0': store => upsert(store, { unreadCount: 0 }),
  'u=1': store => upsert(store, { unreadCount: 1 }),
  'u=3': store => upsert(store, { unreadCount: 3 }),
  'u=-1': store => upsert(store, { unreadCount: -1 }),
  'u=1 mc=T (mark, then a message)': store => {
    upsert(store, { unreadCount: -1 });
    upsert(store, { unreadCount: 1 });
  },
  'u=2 mc=T (mark, then two messages in one flush)': store => {
    upsert(store, { unreadCount: -1 });
    upsert(store, { unreadCount: 2 });
  },
  'u=2 mc=T (mark, message, message)': store => {
    upsert(store, { unreadCount: -1 });
    upsert(store, { unreadCount: 1 });
    upsert(store, { unreadCount: 1 });
  },
  'no count (a mute only)': store => upsert(store, { muteEndTime: 0 }),
};

/** What can happen to the record next, in the order of the table below. */
const EVENTS: Array<[string, (store: BaileysSessionStore) => void]> = [
  ['message +1', store => upsert(store, { unreadCount: 1 })],
  ['flush of 2', store => upsert(store, { unreadCount: 2 })],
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
    'u=null mc=F',
    'u=undefined mc=F',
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
    'u=null mc=F',
    'u=undefined mc=F',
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
    'u=null mc=F',
    'u=undefined mc=F',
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
    'u=null mc=F',
    'u=undefined mc=F',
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
    'u=null mc=F',
    'u=undefined mc=F',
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
    'u=null mc=F',
    'u=undefined mc=F',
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
    'u=null mc=F',
    'u=undefined mc=F',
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
    'u=null mc=F',
    'u=undefined mc=F',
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
    'u=null mc=F',
    'u=undefined mc=F',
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

      // And once more, from what the event left in the table.
      await after.states.flushUnread(SID);
      expect(shown((await engine()).store)).toEqual(shown(before.store));
    });
  });
});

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
  const update = { id: chat, conversationTimestamp: AT + at, messages: [{ message: messages.at(-1) }] };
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

  it('are counted where some came before the chat had a record, and its update tells of them with later ones', () => {
    const store = new BaileysSessionStore();
    const early: WAMessage = { key: { remoteJid: PHONE, fromMe: false, id: 'M1' }, messageTimestamp: AT };
    store.placeInbound([{ message: early, counts: true, isRead: false }], false);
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
    deliver(store, ['M1', 'E1', 'E2'], { told: 1, empty: ['E1', 'E2'] });
    store.readElsewhere(PHONE, 'E2');
    expect(cellOf(store)).toBe('u=1 mc=F');
    deliver(store, ['E1']);
    expect(cellOf(store)).toBe('u=2 mc=F');
    // The receipt says that the chat was read up to it.
    deliver(store, ['E2']);
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('count one the phone hands over once, and list its chat', () => {
    const store = new BaileysSessionStore();
    const handOver = (id: string): void => {
      const message: WAMessage = { key: { remoteJid: PHONE, fromMe: false, id }, messageTimestamp: AT };
      store.placeInbound([{ message, counts: true, isRead: false }], true);
    };
    handOver('AD');
    expect(cellOf(store)).toBe('u=1 mc=F');
    expect(store.listChats()).toEqual([expect.objectContaining({ unreadCount: 1, timestamp: AT })]);
    deliver(store, ['M1']);
    handOver('M1');
    deliver(store, ['AD']);
    expect(cellOf(store)).toBe('u=2 mc=F');
  });

  it('leave out those the account sent', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1']);
    const own: WAMessage = { key: { remoteJid: PHONE, fromMe: true, id: 'O1' }, messageTimestamp: AT + 1 };
    store.placeInbound([{ message: own, counts: true, isRead: false }], false);
    expect(cellOf(store)).toBe('u=1 mc=F');
  });

  // One scheduled before the link comes in the history sealed.
  it('count one the history told of, but not as one to read', () => {
    const store = new BaileysSessionStore();
    const sealed = { key: { remoteJid: PHONE, fromMe: false, id: 'S1' } };
    const message = { ...sealed, message: { conditionalRevealMessage: {} } } as WAMessage;
    store.upsertChats([{ id: PHONE, unreadCount: 2, messages: [{ message }] }], true);
    deliver(store, ['S1']);
    expect(cellOf(store)).toBe('u=3 mc=F');
  });

  it('are counted once where the history chunk that tells of them comes with them, or just before', () => {
    const store = new BaileysSessionStore();
    const [m3, m4] = ['M3', 'M4'].map((id): WAMessage => ({ key: { remoteJid: PHONE, fromMe: false, id } }));
    store.upsertChats([{ id: PHONE, unreadCount: 4, messages: [{ message: m4 }] }], true);
    store.placeInbound(
      [m3, m4].map(message => ({ message, counts: true, isRead: false })),
      false,
    );
    expect(cellOf(store)).toBe('u=4 mc=F');
    store.readElsewhere(PHONE, 'M3');
    expect(cellOf(store)).toBe('u=1 mc=F');

    // The newest of a chunk can be delivered as well, and is told of again then.
    store.upsertChats([{ id: LID, unreadCount: 2, messages: [{ message: { key: { ...m4.key, id: 'L2' } } }] }], true);
    deliver(store, ['L2'], { chat: LID });
    expect(cellOf(store, LID)).toBe('u=2 mc=F');
  });

  it('are those of the last flush in the chat of statuses, which are viewed one by one and expire unread', () => {
    const store = new BaileysSessionStore();
    for (const count of [1, 2, 1]) upsert(store, { unreadCount: count }, 'status@broadcast');
    expect(cellOf(store, 'status@broadcast')).toBe('u=1 mc=F');
  });

  it('are those a history chunk tells of, and the ones that come after it', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1']);
    store.upsertChats([{ id: PHONE, unreadCount: 5 }], true);
    expect(cellOf(store)).toBe('u=5 mc=F');
    deliver(store, ['M2']);
    expect(cellOf(store)).toBe('u=6 mc=F');
    store.readElsewhere(PHONE, 'M1');
    expect(cellOf(store)).toBe('u=1 mc=F');
  });

  it('are the newest of those a history chunk counts, where they came before it', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1', 'M2', 'M3', 'M4']);
    store.upsertChats([{ id: PHONE, unreadCount: 6 }], true);
    store.readElsewhere(PHONE, 'M1');
    expect(cellOf(store)).toBe('u=3 mc=F');
    // The account's phone had read more when it made the chunk.
    store.upsertChats([{ id: PHONE, unreadCount: 2 }], true);
    store.readElsewhere(PHONE, 'M3');
    expect(cellOf(store)).toBe('u=1 mc=F');
  });
});

describe('a chat read up to a message', () => {
  const READERS: Array<[string, (store: BaileysSessionStore, id: string, chat?: string) => void]> = [
    ['the session', (store, id, chat = PHONE) => store.readUpTo(chat, [id])],
    ['another device of the account', (store, id, chat = PHONE) => store.readElsewhere(chat, id)],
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

    it.each([
      ['a read of the whole chat', (store: BaileysSessionStore) => store.clearUnread(PHONE)],
      ['the undo of a mark', (store: BaileysSessionStore) => upsert(store, { unreadCount: 0 })],
      ['a mark set by hand', (store: BaileysSessionStore) => upsert(store, { unreadCount: -1 })],
      ['its deletion', (store: BaileysSessionStore) => store.removeChats([PHONE])],
    ])('holds what came after %s when an older message is read', (_what, happen) => {
      const store = new BaileysSessionStore();
      deliver(store, ['M1', 'M2', 'M3']);
      happen(store);
      deliver(store, ['M4', 'M5'], { at: 5 });
      for (const id of ['M1', 'M3']) read(store, id);
      expect(cellOf(store)).toMatch(/^u=2 /);
    });

    it('is no chat of another message', () => {
      const store = new BaileysSessionStore();
      deliver(store, ['M1', 'M2']);
      deliver(store, ['X1', 'X2'], { chat: '1@g.us' });
      read(store, 'X1');
      expect(cellOf(store)).toBe('u=2 mc=F');
    });

    it('holds what came since the start for the newest stored message', () => {
      const store = new BaileysSessionStore();
      store.seedStoredPreviews([
        { chatId: '628111@c.us', id: 'OLD', fromMe: false, timestamp: AT, body: '', type: 'text' },
      ]);
      store.seedUnread([{ chatId: PHONE, unreadCount: 3 }]);
      deliver(store, ['M1', 'M2'], { at: 1 });
      expect(cellOf(store)).toBe('u=5 mc=F');
      read(store, 'OLD');
      expect(cellOf(store)).toBe('u=2 mc=F');
    });

    it('counts under the spelling each message came under', () => {
      const store = twins();
      deliver(store, ['L1', 'L2'], { chat: LID });
      deliver(store, ['P1', 'P2'], { at: 1 });
      read(store, 'L1');
      read(store, 'P1', LID);
      expect(cells(store)).toEqual(['u=1 mc=F', 'u=1 mc=F']);
      // The newest message of the chat reads it whole.
      read(store, 'P2', LID);
      expect(cells(store)).toEqual(['u=0 mc=F', 'u=0 mc=F']);
    });

    it('leaves a message of the same second under the other spelling, as it may have come later', () => {
      const store = twins();
      deliver(store, ['P1']);
      deliver(store, ['L1'], { chat: LID });
      read(store, 'P1');
      expect(cells(store)).toEqual(['u=1 mc=F', 'u=0 mc=F']);
    });
  });

  // How many of the messages from before the start are unread is known, and not which.
  it('takes one off for each older message another device names, once, and none for one the session names', () => {
    const store = new BaileysSessionStore();
    store.seedUnread([{ chatId: PHONE, unreadCount: 3 }]);
    store.readUpTo(PHONE, ['O1', 'O2']);
    expect(cellOf(store)).toBe('u=3 mc=F');
    for (const id of ['O1', 'O2', 'O1']) store.readElsewhere(PHONE, id);
    expect(cellOf(store)).toBe('u=1 mc=F');
    // A voice note played there was read before, in a receipt of its own.
    store.readElsewhere(PHONE, 'V1', true);
    expect(cellOf(store)).toBe('u=1 mc=F');
  });

  it('keeps a mark set by hand beneath the messages, which goes with the last of them where another device read it', () => {
    const marked = (): BaileysSessionStore => {
      const store = new BaileysSessionStore();
      upsert(store, { unreadCount: -1 });
      store.readElsewhere(PHONE, 'M0');
      expect(cellOf(store)).toBe('u=-1 mc=F');
      deliver(store, ['M1', 'M2']);
      return store;
    };
    const [here, there] = [marked(), marked()];
    here.readUpTo(PHONE, ['M1']);
    there.readElsewhere(PHONE, 'M1');
    expect([cellOf(here), cellOf(there)]).toEqual(['u=1 mc=T', 'u=1 mc=T']);
    here.readUpTo(PHONE, ['M2']);
    there.readElsewhere(PHONE, 'M2');
    expect([cellOf(here), cellOf(there)]).toEqual(['u=-1 mc=F', 'u=0 mc=F']);
  });

  it('holds what came after a message read in the flush it came in', () => {
    const store = new BaileysSessionStore();
    deliver(store, ['M1']);
    deliver(store, ['M2', 'M3', 'M4'], { told: 1, read: ['M2', 'M3'] });
    expect(cellOf(store)).toBe('u=1 mc=F');
    deliver(store, ['M5'], { told: 0, read: ['M5'] });
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('is unread again from there on after the replay of its own write wiped the count of what came since', () => {
    const wiped = (read?: string[]): Cell => {
      const store = new BaileysSessionStore();
      deliver(store, ['M1', 'M2']);
      store.clearUnread(PHONE);
      deliver(store, ['M3', 'M4'], { at: 1 });
      upsert(store, { unreadCount: 0 });
      store.keepUnread(PHONE, read);
      store.keepUnread(PHONE, read);
      return cellOf(store);
    };
    expect(wiped(['M1', 'M2'])).toBe('u=2 mc=F');
    // Where the places of the messages read are not known, one is known to have come.
    expect([wiped(['O1']), wiped()]).toEqual(['u=1 mc=F', 'u=1 mc=F']);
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
    ['the undo of a mark made after them', told(0, 15), 'u=0 mc=F'],
    ['a mark made after them', told(-1, 15), 'u=-1 mc=F'],
  ])('after %s', (_what, action, left) => {
    const store = new BaileysSessionStore();
    upsert(store, { unreadCount: -1 });
    upsert(store, { unreadCount: 3, conversationTimestamp: AT + 10 });
    upsert(store, action);
    expect(cellOf(store)).toBe(left);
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
      upsert(store, { unreadCount: 1 });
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
    ['a mark cancelled on the phone', { unreadCount: undefined }, 'u=undefined mc=F'],
    ['a read synced as the first of an initial sync', { unreadCount: null }, 'u=null mc=F'],
    ['a mark set on the phone', { unreadCount: -1 }, 'u=-1 mc=F'],
  ] as Array<[string, Partial<Chat>, Cell]>)('ends the wait with %s, and applies it', (_what, update, cell) => {
    const store = awaiting('u=3');
    upsert(store, update);
    expect(cellOf(store)).toBe(cell);
    upsert(store, { unreadCount: 2 });
    upsert(store, { unreadCount: 0 });
    expect(cellOf(store)).toBe('u=0 mc=F');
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
    upsert(store, { unreadCount: 2 });
    store.expectReadEcho('628222@s.whatsapp.net');
    upsert(store, { unreadCount: 0 });
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('is not met by the zero of a twin record of the chat, which is no replay of this write', () => {
    const store = new BaileysSessionStore();
    store.addLidMappings([{ lid: LID, pn: PHONE }]);
    upsert(store, { unreadCount: 2 });
    upsert(store, { unreadCount: 1, conversationTimestamp: 1_700_000_000 }, LID);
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
      upsert(store, { unreadCount: 3 });
      upsert(store, { unreadCount: 0 }, LID);
      expect([cellOf(store), cellOf(store, LID)]).toEqual(['u=0 mc=F', 'none']);
    });

    it('keeps the mark set by hand that a count replaces', () => {
      const store = twinStore();
      upsert(store, { unreadCount: -1 });
      upsert(store, { unreadCount: 1 }, LID);
      expect([cellOf(store), cellOf(store, LID)]).toEqual(['u=1 mc=T', 'none']);
    });

    it('is taken for the replay of a write keyed to its own spelling', () => {
      const store = twinStore();
      upsert(store, { unreadCount: 2 });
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
