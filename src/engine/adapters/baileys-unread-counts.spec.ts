import { randomUUID } from 'crypto';
import type { Chat, WAMessage } from '@whiskeysockets/baileys';
import { DataSource, IsNull, Not, type Repository } from 'typeorm';
import type { LidMappingStore } from '../identity/lid-mapping-store.service';
import { ChatState } from './baileys-chat-state.entity';
import {
  ChatStateStoreService,
  UNREAD_WRITE_DELAY_MS,
  type KeptChatStateWrite,
} from './baileys-chat-state-store.service';
import { BaileysSessionStore } from './baileys-session-store';
import type { StoredChatPreview } from './baileys-stored-chat-previews.service';

/**
 * What a Baileys chat holds unread outlives the process that counted it: the real chat state store over a real table,
 * and a second session store over the same rows for the restart. SQLite in memory; on PostgreSQL (DATABASE_TYPE=postgres,
 * the test-postgres job) a schema of its own, where TypeORM writes other statements for the same calls.
 */
const SID = 'sess-1';
const PHONE = '628111@s.whatsapp.net';
const LID = '484848@lid';
const GROUP = '120363000000000001@g.us';
const AT = 1_790_000_000;

describe('the unread counts of Baileys chats, kept in the chat states', () => {
  let db: DataSource;
  let repo: Repository<ChatState>;

  beforeEach(async () => {
    db = new DataSource(
      process.env.DATABASE_TYPE === 'postgres'
        ? {
            type: 'postgres',
            host: process.env.DATABASE_HOST || 'localhost',
            port: Number(process.env.DATABASE_PORT || 5432),
            username: process.env.DATABASE_USERNAME || 'openwa',
            password: process.env.DATABASE_PASSWORD || 'openwa',
            database: process.env.DATABASE_NAME || 'openwa',
            schema: `unread_counts_${randomUUID().replace(/-/g, '')}`,
            entities: [ChatState],
            synchronize: false,
          }
        : { type: 'better-sqlite3', database: ':memory:', entities: [ChatState], synchronize: true },
    );
    await db.initialize();
    if (db.options.type === 'postgres') {
      await db.query(`CREATE SCHEMA "${db.options.schema}"`);
      await db.synchronize();
    }
    repo = db.getRepository(ChatState);
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (db.options.type === 'postgres') await db.query(`DROP SCHEMA "${db.options.schema}" CASCADE`);
    await db.destroy();
  });

  /** The persisted pair of PHONE and LID, which a new process reads the twins from. */
  const paired = {
    resolveLid: (jid: string) => (jid === LID ? '628111' : null),
    getCached: (lid: string) => (lid === '484848' ? '628111' : undefined),
    lidsForPhone: (phone: string) => (phone === '628111' ? ['484848'] : []),
    remember: () => Promise.resolve(),
    reload: () => Promise.resolve(),
  } as unknown as LidMappingStore;

  /** An engine as a start builds it, over the rows the table holds: a new process unless given the store of this one. */
  const start = async (previews: StoredChatPreview[] = [], states = new ChatStateStoreService(repo)) => {
    await states.refreshSession(SID);
    const store = new BaileysSessionStore(paired, SID, states);
    store.seedStoredPreviews(previews);
    store.seedUnread(await states.unreadCounts(SID));
    return { states, store };
  };
  const message = (chat: string, id: string, at = AT): WAMessage => ({
    key: { remoteJid: chat, fromMe: false, id },
    messageTimestamp: at,
    message: { conversation: id },
  });
  const counted = (chat: string, id: string, at = AT): Partial<Chat> => ({
    id: chat,
    unreadCount: 1,
    conversationTimestamp: at,
    messages: [{ message: message(chat, id, at) }],
  });
  const receive = (store: BaileysSessionStore, chat: string, ...ids: string[]): void => {
    for (const id of ids) {
      store.upsertChats([counted(chat, id)]);
      store.placeInbound([{ message: message(chat, id), counts: true, isRead: false }], false);
      store.recordMessage(message(chat, id), 'text');
    }
  };
  const preview = (chatId: string, id: string, timestamp = AT, fromMe = false): StoredChatPreview => ({
    chatId,
    id,
    fromMe,
    timestamp,
    body: id,
    type: 'text',
  });
  /** The count each chat is listed with, by its id. */
  const listed = (store: BaileysSessionStore): Record<string, number> =>
    Object.fromEntries(store.listChats().map(chat => [chat.id, chat.unreadCount]));
  const row = (chatId: string) => repo.findOneBy({ sessionId: SID, chatId });
  const tick = async (turns = 1): Promise<void> => {
    for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve));
  };
  /** The next write of counts stays out until it is answered, and is made then, or refused. */
  const holdUpdate = () => {
    const update = repo.update.bind(repo);
    let answer!: () => void;
    let refuse!: (error: Error) => void;
    const answered = new Promise<void>((resolve, reject) => ([answer, refuse] = [resolve, reject]));
    jest.spyOn(repo, 'update').mockImplementationOnce(async (...args) => {
      await answered;
      return update(...args);
    });
    return { answer, refuse };
  };
  const unavailable = (): Error => Object.assign(new Error('Connection terminated'), { code: 'ECONNREFUSED' });

  it('lists a chat after a restart with the count it had, and counts, reads and lowers on from there', async () => {
    const { states, store } = await start();
    receive(store, GROUP, 'M1', 'M2', 'M3');
    await states.flushUnread(SID);

    const { states: after, store: restarted } = await start([preview(GROUP, 'M3')]);
    expect(listed(restarted)).toEqual({ [GROUP]: 3 });
    receive(restarted, GROUP, 'M4');
    expect(listed(restarted)).toEqual({ [GROUP]: 4 });
    // The phone read M1 while the gateway was down.
    restarted.readElsewhere(GROUP, [{ id: 'M1' }]);
    expect(listed(restarted)).toEqual({ [GROUP]: 3 });
    await after.flushUnread(SID);

    const again = await start([preview(GROUP, 'M4')]);
    expect(listed(again.store)).toEqual({ [GROUP]: 3 });
    again.store.clearUnread(GROUP);
    await again.states.flushUnread(SID);
    expect(listed((await start([preview(GROUP, 'M4')])).store)).toEqual({ [GROUP]: 0 });
  });

  it('lists a chat with a count and no stored message, as one with a persisted state', async () => {
    const { states, store } = await start();
    receive(store, GROUP, 'M1');
    await states.flushUnread(SID);
    expect(listed((await start()).store)).toEqual({ [GROUP]: 1 });
  });

  it('does not count the newest stored message again when it is delivered again after the restart', async () => {
    const { states, store } = await start();
    receive(store, GROUP, 'M1', 'M2');
    await states.flushUnread(SID);
    const { store: restarted } = await start([preview(GROUP, 'M2')]);
    receive(restarted, GROUP, 'M2');
    expect(listed(restarted)).toEqual({ [GROUP]: 2 });
  });

  it('reads a chat whose newest stored message the phone read while the gateway was down', async () => {
    const { states, store } = await start();
    receive(store, GROUP, 'M1', 'M2', 'M3');
    await states.flushUnread(SID);
    const { store: restarted } = await start([preview(GROUP, 'M3')]);
    restarted.readElsewhere(GROUP, [{ id: 'M3' }]);
    expect(listed(restarted)).toEqual({ [GROUP]: 0 });
  });

  it('tells the newest message a chat received from the stored one until another arrives, unless the account sent it', async () => {
    const { store } = await start([
      preview(GROUP, 'M3'),
      preview('628111@c.us', 'M1', AT),
      preview(LID, 'M2', AT + 1),
      preview('628222@c.us', 'SENT', AT, true),
    ]);
    expect(store.newestInboundId(GROUP)).toBe('M3');
    expect(store.newestInboundId('628111@c.us')).toBe('M2');
    expect(store.newestInboundId('628222@c.us')).toBeUndefined();
    receive(store, GROUP, 'M4');
    expect(store.newestInboundId(GROUP)).toBe('M4');
  });

  it('lists the last flush alone of the statuses, which are viewed one by one and expire unread, and keeps none', async () => {
    const statuses = 'status@broadcast';
    const { states, store } = await start();
    const flushed = (unreadCount: number) => store.upsertChats([{ id: statuses, unreadCount }]);
    for (const count of [1, 2, 1]) flushed(count);
    expect(listed(store)).toEqual({ [statuses]: 1 });
    // As after a read here, and after a history chunk that names them.
    store.clearUnread(statuses);
    expect(listed(store)).toEqual({ [statuses]: 0 });
    flushed(2);
    expect(listed(store)).toEqual({ [statuses]: 2 });
    store.upsertChats([{ id: statuses, unreadCount: 5, conversationTimestamp: AT }], true);
    flushed(3);
    expect(listed(store)).toEqual({ [statuses]: 3 });
    await states.flushUnread(SID);
    expect([await repo.count(), listed((await start()).store)]).toEqual([0, {}]);
  });

  describe('of a mark set by hand', () => {
    it('keeps it, with the messages counted on top of it, for the read that undoes it', async () => {
      const { states, store } = await start();
      store.upsertChats([{ id: PHONE, unreadCount: -1 }]);
      store.upsertChats([{ id: GROUP, unreadCount: -1 }]);
      receive(store, GROUP, 'M1', 'M2');
      await states.flushUnread(SID);
      expect([(await row(PHONE))?.unreadCount, (await row(GROUP))?.unreadCount]).toEqual([-1, -4]);

      const { states: after, store: restarted } = await start();
      expect(listed(restarted)).toEqual({ '628111@c.us': -1, [GROUP]: 2 });
      expect([restarted.isMarkedUnread(PHONE), restarted.isMarkedUnread(GROUP)]).toEqual([true, true]);
      // The read covers the messages, then its write undoes the marks.
      for (const chat of [PHONE, GROUP]) {
        restarted.clearUnread(chat);
        expect(restarted.isMarkedUnread(chat)).toBe(true);
        restarted.clearUnread(chat, true);
      }
      await after.flushUnread(SID);
      expect(await repo.count()).toBe(0);
    });

    it('keeps the count of a message that came while the read undid it', async () => {
      const { states, store } = await start();
      store.upsertChats([{ id: GROUP, unreadCount: -1 }]);
      store.recordMessage(message(GROUP, 'M1'), 'text');
      store.upsertChats([{ id: GROUP, unreadCount: 0 }]);
      store.keepUnread(GROUP);
      await states.flushUnread(SID);
      expect(listed((await start()).store)).toEqual({ [GROUP]: 1 });
    });

    it.each([
      ['undone', 0],
      ['cancelled', undefined],
    ])('drops one %s on the phone', async (_what, unreadCount) => {
      const { states, store } = await start();
      store.upsertChats([{ id: PHONE, unreadCount: -1 }]);
      await states.flushUnread(SID);
      const { states: after, store: restarted } = await start();
      restarted.upsertChats([{ id: PHONE, unreadCount }]);
      expect(restarted.isMarkedUnread(PHONE)).toBe(false);
      await after.flushUnread(SID);
      expect(await row(PHONE)).toBeNull();
    });
  });

  it('forgets a mark the phone took back in a flush whose count a read took away', async () => {
    const { states, store } = await start();
    store.upsertChats([{ id: PHONE, unreadCount: -1 }]);
    await states.flushUnread(SID);
    expect(await row(PHONE)).toMatchObject({ unreadCount: -1 });
    const stamp = { [Symbol.for('openwa.sync-action.unreadCount')]: { at: AT * 1000, value: 0 } };
    store.upsertChats([{ id: PHONE, conversationTimestamp: AT, ...stamp }]);
    await states.flushUnread(SID);
    expect(await row(PHONE)).toBeNull();
  });

  describe('of a person known under a phone and a lid', () => {
    const PREVIEWS = [preview('628111@c.us', 'SENT', AT + 50, true), preview(LID, 'M2')];
    /** Messages counted under the lid, beside a pin the chat states hold under the phone. */
    const counting = async () => {
      const engine = await start();
      engine.store.upsertChats([{ id: LID, pinned: 1 }]);
      receive(engine.store, LID, 'M1', 'M2');
      await engine.states.flushUnread(SID);
      return engine;
    };

    it('keeps the count on the spelling its messages come under, and the state on the other', async () => {
      await counting();
      expect(await row(PHONE)).toMatchObject({ pinned: true, unreadCount: null });
      expect(await row(LID)).toMatchObject({ pinned: false, unreadCount: 2 });

      const { store } = await start(PREVIEWS);
      expect(store.listChats().map(({ id, unreadCount, pinned }) => ({ id, unreadCount, pinned }))).toEqual([
        { id: LID, unreadCount: 2, pinned: true },
        { id: '628111@c.us', unreadCount: 0, pinned: true },
      ]);
      receive(store, LID, 'M3');
      expect(listed(store)).toEqual({ [LID]: 3, '628111@c.us': 0 });
    });

    it('is read under either spelling', async () => {
      await counting();
      const { states, store } = await start(PREVIEWS);
      store.clearUnread('628111@c.us');
      expect(listed(store)).toEqual({ [LID]: 0, '628111@c.us': 0 });
      await states.flushUnread(SID);
      expect(await row(LID)).toBeNull();
    });

    it('keys a write to the chat as the engine before the restart did', async () => {
      const { store: before } = await counting();
      const { store } = await start(PREVIEWS);
      expect([store.chatJid(LID), store.chatJid('628111@c.us')]).toEqual([
        before.chatJid(LID),
        before.chatJid('628111@c.us'),
      ]);
    });

    it('keeps the count when the state of its row is folded onto the other spelling', async () => {
      await repo.insert({
        sessionId: SID,
        chatId: LID,
        muteEndTime: -1,
        observed: 'muteEndTime',
        updatedAt: new Date(),
      });
      const { states, store } = await start();
      receive(store, LID, 'M1', 'M2');
      await states.flushUnread(SID);
      expect(await row(LID)).toMatchObject({ muteEndTime: -1, unreadCount: 2 });

      store.upsertChats([{ id: LID, pinned: 1 }]);
      await states.flushUnread(SID);

      expect(await row(PHONE)).toMatchObject({ muteEndTime: -1, pinned: true });
      expect(await row(LID)).toMatchObject({ muteEndTime: null, unreadCount: 2 });
    });
  });

  describe('of a deleted chat', () => {
    it.each([
      ['a group', GROUP],
      ['a person counted under the lid', LID],
    ])('keeps nothing of %s, whether or not the next message re-creates it', async (_what, chat) => {
      const { states, store } = await start();
      receive(store, chat, 'M1', 'M2');
      await states.flushUnread(SID);

      store.removeChats([chat]);
      // Written with the deletion: nothing here waits for the counts, or asks for them.
      const unread = () => repo.countBy({ unreadCount: Not(IsNull()) });
      for (let i = 0; i < 200 && (await unread()); i++) await tick();
      expect(await unread()).toBe(0);
      await states.flushUnread(SID);

      const { states: after, store: restarted } = await start([preview(chat, 'M2')]);
      expect(listed(restarted)).toEqual({});
      const later = Math.floor(Date.now() / 1000) + 60;
      restarted.upsertChats([counted(chat, 'M3', later)]);
      restarted.recordMessage(message(chat, 'M3', later), 'text');
      expect(listed(restarted)).toEqual({ [chat]: 1 });
      await after.flushUnread(SID);
      expect(listed((await start([preview(chat, 'M3', later)])).store)).toEqual({ [chat]: 1 });
    });
  });

  describe('of an unlinked account', () => {
    it('goes with it, noted or written', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      await states.flushUnread(SID);
      receive(store, PHONE, 'M2');

      await states.clearSession(SID);
      await states.flushUnread(SID);

      expect(await repo.count()).toBe(0);
      expect(await states.unreadCounts(SID)).toEqual([]);
    });

    it('takes none of a message its engine still counts afterwards', async () => {
      const states = new ChatStateStoreService(repo);
      let clears = 0;
      const store = new BaileysSessionStore(paired, SID, states, undefined, undefined, () => clears);
      receive(store, GROUP, 'M1');
      await states.flushUnread(SID);
      expect(await repo.count()).toBe(1);

      clears++;
      await states.clearSession(SID);
      receive(store, GROUP, 'M2');
      await states.flushUnread(SID);

      expect(await repo.count()).toBe(0);
    });

    it('is not noted again by a write the database refuses once the account is gone', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      const { refuse } = holdUpdate();
      const flushed = states.flushUnread(SID);
      await tick();
      const cleared = states.clearSession(SID);
      refuse(unavailable());
      await Promise.all([flushed, cleared]);
      await states.flushUnread(SID);
      expect(await repo.count()).toBe(0);
    });

    it('goes with a session that is deleted, also what the database refused', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      states.forgetSession(SID);
      await states.flushUnread(SID);
      expect(await repo.count()).toBe(0);
    });

    it('is dropped by a new link though it is being written', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      const { answer } = holdUpdate();
      void states.flushUnread(SID);
      await tick();
      const forgotten = states.forgetUnread(SID);
      answer();
      await forgotten;
      expect(await repo.count()).toBe(0);
    });

    it('is dropped by a new link, and leaves the states that link reads as before', async () => {
      const { states, store } = await start();
      receive(store, PHONE, 'M1');
      receive(store, GROUP, 'M2');
      await states.remember(SID, GROUP, { pinned: true });
      await states.flushUnread(SID);
      receive(store, PHONE, 'M3');

      await states.forgetUnread(SID);
      await states.flushUnread(SID);

      expect(await repo.find()).toMatchObject([{ chatId: GROUP, pinned: true, unreadCount: null }]);
    });

    // The database refused the clear of the unlink, which stays kept, and the session was linked again meanwhile.
    it('reaches the next account by no row its kept clear has still to delete', async () => {
      const old = await start();
      receive(old.store, GROUP, 'M1', 'M2');
      await old.states.remember(SID, GROUP, { archived: true });
      receive(old.store, PHONE, 'M3');
      await old.states.flushUnread(SID);
      const unlinkedAt = new Date(Date.now() + 1000);
      const { states } = old;
      states.hideUpTo(SID, unlinkedAt);

      expect(await states.unreadCounts(SID)).toEqual([]);
      const { store } = await start([], states);
      jest.spyOn(Date, 'now').mockReturnValue(unlinkedAt.getTime() + 5000);
      await states.remember(SID, GROUP, { pinned: true });
      receive(store, PHONE, 'N1');
      await states.flushUnread(SID);
      // Its own count waits for the clear, which would take a row dated before the unlink with it.
      expect(await row(GROUP)).toMatchObject({ pinned: true, archived: false, unreadCount: null });
      await states.clearSession(SID, unlinkedAt);
      await states.flushUnread(SID);

      expect((await repo.find({ order: { chatId: 'ASC' } })).map(r => [r.chatId, r.unreadCount])).toEqual([
        [GROUP, null],
        [PHONE, 1],
      ]);
    });
  });

  describe('of a write', () => {
    const updates = () => jest.spyOn(repo, 'update');

    it('comes once for many messages of a chat, a few seconds after the first, however many follow', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      const { states, store } = await start();
      const update = updates();
      for (let i = 0; i < 50; i++) {
        receive(store, GROUP, `M${i}`);
        await jest.advanceTimersByTimeAsync(UNREAD_WRITE_DELAY_MS / 100);
      }
      expect(update).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(UNREAD_WRITE_DELAY_MS / 2);
      await tick(20);
      expect(update).toHaveBeenCalledTimes(1);
      await states.flushUnread(SID);
      expect(update).toHaveBeenCalledTimes(1);
      expect((await row(GROUP))?.unreadCount).toBe(50);
    });

    it('names many chats of one count in one statement', async () => {
      const { states } = await start();
      const update = updates();
      for (let i = 0; i < 1200; i++) states.rememberUnread(SID, `${i}@g.us`, i < 1000 ? 1 : 2);
      await states.flushUnread(SID);
      expect(update).toHaveBeenCalledTimes(3);
      expect([await repo.countBy({ unreadCount: 1 }), await repo.countBy({ unreadCount: 2 })]).toEqual([1000, 200]);
    });

    it('that is refused holds no message up, and is made again with what was counted since', async () => {
      const { states, store } = await start();
      const kept: KeptChatStateWrite[] = [];
      states.onRefusedWrite(write => kept.push(write));
      receive(store, GROUP, 'M1');
      receive(store, PHONE, 'M2');
      const { refuse } = holdUpdate();

      const flushed = states.flushUnread(SID);
      await tick();
      receive(store, GROUP, 'M3');
      expect(listed(store)).toEqual({ [GROUP]: 2, '628111@c.us': 1 });
      refuse(unavailable());
      await flushed;
      expect(await repo.count()).toBe(0);
      // Never to the queue of refused writes, which holds the messages received while the database is away.
      expect(kept).toEqual([]);

      await states.flushUnread(SID);
      expect(listed((await start()).store)).toEqual({ [GROUP]: 2, '628111@c.us': 1 });
    });

    it('that is refused is tried again on its own', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      const { store } = await start();
      const update = updates().mockRejectedValueOnce(unavailable());
      receive(store, GROUP, 'M1');
      await jest.advanceTimersByTimeAsync(UNREAD_WRITE_DELAY_MS);
      await tick(20);
      expect(update).toHaveBeenCalledTimes(1);

      // Not with the next batch: on SQLite a refusal can hold the event loop for the whole busy timeout.
      await jest.advanceTimersByTimeAsync(3 * UNREAD_WRITE_DELAY_MS);
      await tick(20);
      expect(update).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(3 * UNREAD_WRITE_DELAY_MS);
      for (let i = 0; i < 100 && !(await row(GROUP)); i++) await tick();
      expect(await row(GROUP)).toMatchObject({ unreadCount: 1 });
    });

    it('that comes due once a shutdown closed the database is not made', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      const { store } = await start();
      const update = updates();
      receive(store, GROUP, 'M1');
      await db.destroy();
      await jest.advanceTimersByTimeAsync(10 * UNREAD_WRITE_DELAY_MS);
      await tick(20);
      expect(update).not.toHaveBeenCalled();
      await db.initialize();
    });

    it('that is refused reaches the next engine of the process all the same', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1', 'M2');
      updates().mockRejectedValue(unavailable());
      await states.flushUnread(SID);
      expect(listed((await start([], states)).store)).toEqual({ [GROUP]: 2 });
    });

    it('a stop could not make is never made: the session can be on another node by then', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1', 'M2');
      const update = updates().mockRejectedValueOnce(unavailable());
      await states.flushUnread(SID, true);
      expect(update).toHaveBeenCalledTimes(1);

      const elsewhere = await start();
      receive(elsewhere.store, GROUP, 'M3');
      await elsewhere.states.flushUnread(SID);
      await states.flushUnread(SID);
      expect((await row(GROUP))?.unreadCount).toBe(1);
    });

    it('is not made for a session another node holds, over what that node counted', async () => {
      // This node stood still, or lost the database, and another took the session over meanwhile.
      const { states, store } = await start();
      receive(store, GROUP, 'M1', 'M2');
      const elsewhere = await start();
      receive(elsewhere.store, GROUP, 'M3');
      await elsewhere.states.flushUnread(SID);
      let held = true;
      states.askHeldElsewhere(sessionId => Promise.resolve(held && sessionId === SID));

      await states.flushUnread(SID);
      expect((await row(GROUP))?.unreadCount).toBe(1);
      // Nor once that node let go of it.
      held = false;
      await states.flushUnread(SID);
      expect((await row(GROUP))?.unreadCount).toBe(1);
    });

    it('that cannot learn which node holds the session is refused, and made again', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      states.askHeldElsewhere(jest.fn().mockRejectedValueOnce(unavailable()).mockResolvedValue(false));
      await states.flushUnread(SID);
      expect(await row(GROUP)).toBeNull();
      await states.flushUnread(SID);
      expect((await row(GROUP))?.unreadCount).toBe(1);
    });

    it('is not made for a read that ends after the session stopped', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      await states.flushUnread(SID, true);
      store.closeUnread();
      store.clearUnread(GROUP);
      await states.flushUnread(SID);
      expect(await row(GROUP)).toMatchObject({ unreadCount: 1 });
    });

    it('that was out when the session stopped is not made again either', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      const { refuse } = holdUpdate();
      const out = states.flushUnread(SID);
      await tick();
      const stopped = states.flushUnread(SID, true);
      refuse(unavailable());
      await Promise.all([out, stopped]);

      await states.flushUnread(SID);
      expect(updates()).toHaveBeenCalledTimes(1);
      // The next engine here notes its own.
      receive((await start([], states)).store, GROUP, 'M2');
      await states.flushUnread(SID);
      expect((await row(GROUP))?.unreadCount).toBe(1);
    });

    it('that is refused gives way to a later one of the same chat', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      receive(store, PHONE, 'P1');
      const { refuse } = holdUpdate();
      const first = states.flushUnread(SID);
      await tick();
      receive(store, GROUP, 'M2');
      const second = states.flushUnread(SID);
      refuse(unavailable());
      await Promise.all([first, second]);
      await states.flushUnread(SID);
      expect([(await row(GROUP))?.unreadCount, (await row(PHONE))?.unreadCount]).toEqual([2, 1]);
    });

    it('takes what was counted when it was queued: a message after a deletion queued behind it is not lost', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      const { answer } = holdUpdate();
      const first = states.flushUnread(SID); // out, and holds the chat
      await tick();
      receive(store, GROUP, 'M2');
      const second = states.flushUnread(SID); // queued behind it
      const dropped = states.forget(SID, [GROUP]); // and the deletion behind that
      receive(store, GROUP, 'M3');
      answer();
      await Promise.all([first, second, dropped]);
      await states.flushUnread(SID);
      expect((await row(GROUP))?.unreadCount).toBe(3);
    });

    it('is waited for by a stop and by a start that come while it is out', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      const { answer } = holdUpdate();
      void states.flushUnread(SID);
      let stopped = false;
      const stop = states.flushUnread(SID).then(() => (stopped = true));
      const read = states.unreadCounts(SID);
      await tick();
      expect(stopped).toBe(false);
      answer();
      await stop;
      expect(await row(GROUP)).toMatchObject({ unreadCount: 1 });
      expect(await read).toEqual([{ chatId: GROUP, unreadCount: 1 }]);
    });
  });

  describe('beside the state of a chat', () => {
    it('leaves the date of the row, and a row it made to a state write refused before it', async () => {
      const { states, store } = await start();
      const kept: KeptChatStateWrite[] = [];
      states.onRefusedWrite(write => kept.push(write));
      await states.remember(SID, PHONE, { archived: true });
      const dated = (await row(PHONE))!.updatedAt;
      jest.spyOn(repo, 'upsert').mockRejectedValueOnce(unavailable());
      await states.remember(SID, GROUP, { pinned: true });
      expect(kept).toHaveLength(1);

      receive(store, PHONE, 'M1');
      receive(store, GROUP, 'M2');
      await states.flushUnread(SID);
      expect((await row(PHONE))!.updatedAt).toEqual(dated);
      await states.replayWrite(JSON.parse(JSON.stringify(kept[0])) as KeptChatStateWrite);

      expect(await row(GROUP)).toMatchObject({ pinned: true, unreadCount: 1 });
      expect(await row(PHONE)).toMatchObject({ archived: true, unreadCount: 1 });
    });

    it('is no state by itself: it fills no cache, and an unarchive every message brings writes nothing', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      receive(store, PHONE, 'M2');
      await states.flushUnread(SID);
      await states.remember(SID, PHONE, { pinned: true });

      for (const load of [() => states.reload(), () => states.refreshSession(SID)]) {
        await load();
        expect(states.chatIds(SID)).toEqual([PHONE]);
      }
      const upsert = jest.spyOn(repo, 'upsert');
      const cold = new ChatStateStoreService(repo);
      for (const states of [cold, cold]) await states.remember(SID, GROUP, { archived: false }, false);
      expect(upsert).not.toHaveBeenCalled();
      expect(cold.get(SID, GROUP)).toBeUndefined();
    });

    it('leaves a session whole in the cache, whose lists then query nothing, however many chats are unread', async () => {
      const { states } = await start();
      for (let i = 0; i < 5; i++) states.rememberUnread(SID, `${i}@g.us`, 1);
      await states.remember(SID, PHONE, { pinned: true });
      await states.flushUnread(SID);
      process.env.BAILEYS_CHAT_STATE_CACHE_MAX = '3';
      try {
        for (const load of ['reload', 'refreshSession'] as const) {
          const cold = new ChatStateStoreService(repo);
          await cold[load](SID);
          const lookup = jest.spyOn(repo, 'findOne');
          expect(cold.get(SID, '0@g.us')).toBeUndefined();
          expect(lookup).not.toHaveBeenCalled();
        }
      } finally {
        delete process.env.BAILEYS_CHAT_STATE_CACHE_MAX;
      }
    });

    it('stays when a state is written blind onto a row that held it alone, and so does the state', async () => {
      const { states, store } = await start();
      receive(store, GROUP, 'M1');
      await states.flushUnread(SID);
      const cold = new ChatStateStoreService(repo);
      jest.spyOn(repo, 'findOne').mockRejectedValueOnce(unavailable());
      await cold.remember(SID, GROUP, { pinned: true });

      const { store: restarted } = await start();
      expect(restarted.listChats()).toMatchObject([{ id: GROUP, pinned: true, unreadCount: 1 }]);
    });

    it('takes its row with it at zero, but for one that holds a state', async () => {
      const { states, store } = await start();
      await states.remember(SID, PHONE, { archived: true });
      receive(store, PHONE, 'M1');
      receive(store, GROUP, 'M2');
      await states.flushUnread(SID);
      store.clearUnread(PHONE);
      store.clearUnread(GROUP);
      await states.flushUnread(SID);
      expect(await repo.find()).toMatchObject([{ chatId: PHONE, archived: true, unreadCount: null }]);
    });
  });

  it('writes the read of a chat whose count the start could not read', async () => {
    const before = await start();
    receive(before.store, GROUP, 'M1', 'M2');
    await before.states.flushUnread(SID);
    const states = new ChatStateStoreService(repo);
    const unseeded = new BaileysSessionStore(paired, SID, states);
    unseeded.clearUnread(GROUP);
    await states.flushUnread(SID);
    expect(await states.unreadCounts(SID)).toEqual([]);
  });

  it('keeps the counts of the chats with the newest messages when the cap holds fewer than were unread', async () => {
    const { states } = await start();
    for (const chat of ['1@g.us', '2@g.us', '3@g.us']) states.rememberUnread(SID, chat, 1);
    await states.flushUnread(SID);
    process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES = '2';
    try {
      const { store } = await start([preview('1@g.us', 'A', AT + 5), preview('3@g.us', 'B', AT)]);
      expect(listed(store)).toEqual({ '1@g.us': 1, '3@g.us': 1 });
    } finally {
      delete process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES;
    }
  });
});
