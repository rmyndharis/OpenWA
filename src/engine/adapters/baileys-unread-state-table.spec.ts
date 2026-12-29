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

describe('the unread count of messages that come one at a time', () => {
  const message = (id: string, unreadCount = 1): Partial<Chat> => ({
    unreadCount,
    messages: [{ message: { key: { remoteJid: PHONE, fromMe: false, id } } }],
  });

  it('adds up, and starts again from a read', () => {
    const store = new BaileysSessionStore();
    for (const id of ['M1', 'M2', 'M3']) upsert(store, message(id));
    expect(cellOf(store)).toBe('u=3 mc=F');
    upsert(store, { unreadCount: 0 });
    upsert(store, message('M4'));
    expect(cellOf(store)).toBe('u=1 mc=F');
  });

  it('is not raised by the last message delivered again, read or not', () => {
    const store = new BaileysSessionStore();
    upsert(store, message('M1'));
    upsert(store, message('M2'));
    upsert(store, message('M2'));
    expect(cellOf(store)).toBe('u=2 mc=F');
    store.clearUnread(PHONE);
    upsert(store, message('M2'));
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  // One that could not be read is told without a count, and one scheduled before the link comes in the history sealed.
  it('is raised by a message the chat was told of before, but not as one to read', () => {
    const store = new BaileysSessionStore();
    upsert(store, { messages: message('M1').messages });
    upsert(store, message('M1'));
    expect(cellOf(store)).toBe('u=1 mc=F');
    store.upsertChats([{ id: LID, messages: message('S1').messages }], true);
    upsert(store, message('S1'), LID);
    expect(cellOf(store, LID)).toBe('u=1 mc=F');
  });

  it('stays that of the last flush in the chat of statuses, which are viewed one by one and expire unread', () => {
    const store = new BaileysSessionStore();
    for (const count of [1, 2, 1]) upsert(store, { unreadCount: count }, 'status@broadcast');
    expect(cellOf(store, 'status@broadcast')).toBe('u=1 mc=F');
  });

  it('is that of the history chunk where one tells it', () => {
    const store = new BaileysSessionStore();
    upsert(store, message('M1'));
    store.upsertChats([{ id: PHONE, ...message('M1', 5) }], true);
    expect(cellOf(store)).toBe('u=5 mc=F');
    upsert(store, message('M2'));
    expect(cellOf(store)).toBe('u=6 mc=F');
  });
});

describe('the unread count of a chat read on another device of the account', () => {
  const AT = 1_700_000_000;
  const receive = (store: BaileysSessionStore, id: string, at: number, chat = PHONE): void => {
    const message: WAMessage = { key: { remoteJid: chat, fromMe: false, id }, messageTimestamp: AT + at };
    upsert(store, { unreadCount: 1, conversationTimestamp: AT + at, messages: [{ message }] }, chat);
    store.noteInbound(id, true);
    store.recordMessage(message, 'text');
  };
  const holding = (...ids: string[]): BaileysSessionStore => {
    const store = new BaileysSessionStore();
    ids.forEach((id, at) => receive(store, id, at));
    return store;
  };

  it('goes down by each message read, and to zero for the newest', () => {
    const store = holding('M1', 'M2', 'M3', 'M4');
    store.readElsewhere(PHONE, 'M1', () => []);
    expect(cellOf(store)).toBe('u=3 mc=F');
    store.readElsewhere(PHONE, 'M4', () => []);
    expect(cellOf(store)).toBe('u=0 mc=F');
    store.readElsewhere(PHONE, 'M2', () => []);
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('keeps a message that is still being processed, and lowers for one of those read already', () => {
    const store = holding('M1');
    upsert(store, { unreadCount: 1, conversationTimestamp: AT + 1 }); // M2, counted and not recorded yet
    const inFlight = [{ chatJid: PHONE, id: 'M2', timestamp: AT + 1, order: 2 }];
    store.readElsewhere(PHONE, 'M1', () => inFlight);
    expect(cellOf(store)).toBe('u=1 mc=F');
    store.readElsewhere(PHONE, 'M2', () => inFlight);
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('reads the chat with the newest of those still being processed, played or read', () => {
    for (const played of [false, true]) {
      const store = holding('M1');
      upsert(store, { unreadCount: 2, conversationTimestamp: AT + 2 }); // M2 and M3
      const inFlight = [3, 2].map(n => ({ chatJid: PHONE, id: `M${n}`, timestamp: AT + n - 1, order: n }));
      store.readElsewhere(PHONE, 'M2', () => inFlight, played);
      expect(cellOf(store)).toBe(played ? 'u=3 mc=F' : 'u=2 mc=F');
      store.readElsewhere(PHONE, 'M3', () => inFlight, played);
      expect(cellOf(store)).toBe('u=0 mc=F');
    }
  });

  it('goes down for a voice note played there only where it is the newest: it was read there before', () => {
    const store = holding('V1', 'V2');
    store.readElsewhere(PHONE, 'V1', () => [], true);
    expect(cellOf(store)).toBe('u=2 mc=F');
    store.readElsewhere(PHONE, 'V2', () => [], true);
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('takes the mark beneath the count with the last message read, and leaves a mark alone', () => {
    const store = new BaileysSessionStore();
    upsert(store, { unreadCount: -1 });
    store.readElsewhere(PHONE, 'M0', () => []);
    expect(cellOf(store)).toBe('u=-1 mc=F');
    receive(store, 'M1', 0);
    receive(store, 'M2', 1);
    store.readElsewhere(PHONE, 'M1', () => []);
    expect(cellOf(store)).toBe('u=1 mc=T');
    store.readElsewhere(PHONE, 'M2', () => []);
    expect(cellOf(store)).toBe('u=0 mc=F');
  });

  it('is found under the other spelling of the chat, on the record that holds it', () => {
    const store = new BaileysSessionStore();
    store.addLidMappings([{ lid: LID, pn: PHONE }]);
    upsert(store, { unreadCount: 0 });
    receive(store, 'M1', 0, LID);
    receive(store, 'M2', 1, LID);
    store.readElsewhere(PHONE, 'M1', () => []);
    expect([cellOf(store), cellOf(store, LID)]).toEqual(['u=0 mc=F', 'u=1 mc=F']);
    store.readElsewhere(PHONE, 'M2', () => []);
    expect([cellOf(store), cellOf(store, LID)]).toEqual(['u=0 mc=F', 'u=0 mc=F']);
  });

  it('goes down on one record alone for one message of a chat counted under both spellings', () => {
    const store = new BaileysSessionStore();
    store.addLidMappings([{ lid: LID, pn: PHONE }]);
    receive(store, 'M1', 0);
    receive(store, 'M2', 1, LID);
    store.readElsewhere(LID, 'M1', () => []);
    expect([cellOf(store), cellOf(store, LID)].sort()).toEqual(['u=0 mc=F', 'u=1 mc=F']);
    store.readElsewhere(LID, 'M2', () => []);
    expect([cellOf(store), cellOf(store, LID)]).toEqual(['u=0 mc=F', 'u=0 mc=F']);
  });
});

describe('the unread count of a chat the session read a part of', () => {
  const AT = 1_700_000_000;
  const messages = (store: BaileysSessionStore, count: number, at: number, chat = PHONE): void =>
    upsert(store, { unreadCount: count, conversationTimestamp: AT + at }, chat);
  /** Messages the chat receives, as the events hand them over: counted by Baileys, noted, and recorded in their place. */
  const arrive = (store: BaileysSessionStore, ...ids: string[]): void => {
    messages(store, ids.length, 0);
    for (const id of ids) {
      store.noteInbound(id, true);
      store.recordMessage({ key: { remoteJid: PHONE, id, fromMe: false }, messageTimestamp: AT }, 'text');
    }
  };

  it('goes down by the messages read, and keeps one for the newest, with the mark beneath it', () => {
    const store = new BaileysSessionStore();
    upsert(store, { unreadCount: -1 });
    arrive(store, 'M1', 'M2', 'M3', 'M4', 'M5');
    store.readNamed(PHONE, ['M1', 'M2', 'M3']);
    expect(cellOf(store)).toBe('u=2 mc=T');
    store.readNamed(PHONE, ['M4', 'M5']);
    expect(cellOf(store)).toBe('u=1 mc=T');
  });

  it('goes down on the older of two spellings first', () => {
    const store = new BaileysSessionStore();
    store.addLidMappings([{ lid: LID, pn: PHONE }]);
    messages(store, 2, 0);
    messages(store, 2, 1, LID);
    store.readNamed(PHONE, ['A', 'B', 'C']);
    expect([cellOf(store), cellOf(store, LID)]).toEqual(['u=0 mc=F', 'u=1 mc=F']);
  });

  it('covers the messages recorded, not those still being processed', () => {
    const store = new BaileysSessionStore();
    messages(store, 4, 3);
    const inFlight = [{ chatJid: PHONE, id: 'M4', timestamp: AT + 3, order: 4 }];
    expect(store.unreadRecorded(PHONE, inFlight).count).toBe(3);
    expect(store.unreadRecorded(PHONE, []).count).toBe(4);
  });

  it('takes a message off once, whoever names it again', () => {
    const store = new BaileysSessionStore();
    arrive(store, 'M1', 'M2', 'M3', 'M4', 'M5');
    store.readNamed(PHONE, ['M1', 'M2']);
    store.readNamed(PHONE, ['M1', 'M2']);
    store.readElsewhere(PHONE, 'M2', () => []);
    expect(cellOf(store)).toBe('u=3 mc=F');
    store.readElsewhere(PHONE, 'M3', () => []);
    store.readNamed(PHONE, ['M3']);
    expect(cellOf(store)).toBe('u=2 mc=F');
  });

  it.each([
    ['the session', (store: BaileysSessionStore) => store.clearUnread(PHONE)],
    ['another device', (store: BaileysSessionStore) => store.readElsewhere(PHONE, 'M3', () => [])],
    ['the undo of a mark', (store: BaileysSessionStore) => upsert(store, { unreadCount: 0 })],
  ])('leaves what came after a read of the whole chat by %s to a read that names what came before it', (_who, read) => {
    const store = new BaileysSessionStore();
    arrive(store, 'M1', 'M2', 'M3');
    read(store);
    arrive(store, 'M4', 'M5', 'M6');
    // Neither what this process saw before the read, nor what came before this process.
    store.readNamed(PHONE, ['M1', 'M2', 'M3', 'M0']);
    for (const id of ['M1', 'M2', 'M00']) store.readElsewhere(PHONE, id, () => []);
    expect(cellOf(store)).toBe('u=3 mc=F');
    store.readElsewhere(PHONE, 'M4', () => []);
    expect(cellOf(store)).toBe('u=2 mc=F');
  });

  it('takes what a read of the whole chat covered off once, also when it is sent twice', () => {
    const store = new BaileysSessionStore();
    arrive(store, 'M1', 'M2', 'M3');
    const covered = store.unreadRecorded(PHONE, []);
    arrive(store, 'M4', 'M5');
    store.readCovered(PHONE, covered);
    store.readCovered(PHONE, covered);
    store.readNamed(PHONE, ['M1']);
    expect(cellOf(store)).toBe('u=2 mc=F');
  });

  it('has nothing to take off for what a chat received that is no message to read, or read by then', () => {
    const store = new BaileysSessionStore();
    arrive(store, 'M1', 'M2', 'M3');
    expect(store.noteInbound('REACTION', false)).toBe(true);
    expect(store.noteInbound('REACTION', true)).toBe(false);
    store.readNamed(PHONE, ['REACTION']);
    expect(cellOf(store)).toBe('u=3 mc=F');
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
