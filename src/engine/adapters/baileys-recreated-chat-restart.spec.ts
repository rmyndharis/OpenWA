import type { Chat, WAMessage } from '@whiskeysockets/baileys';
import { DataSource, type Repository } from 'typeorm';
import { ChatState } from './baileys-chat-state.entity';
import { ChatStateStoreService } from './baileys-chat-state-store.service';
import { BaileysSessionStore } from './baileys-session-store';

/**
 * A chat re-created after its deletion must still be listed after a restart. These run on the real chat state store
 * over SQLite: its writes queue per chat and its reads come from a capped cache, which a store that writes at once
 * would not show.
 */
describe('a re-created chat after a restart, on the stored chat states', () => {
  const SID = 'sess-1';
  const PHONE = '15550100001@s.whatsapp.net';
  const LA = '39900313300001@lid';
  const LB = '39900313300002@lid';
  const BOTH = [
    { lid: LA, pn: PHONE },
    { lid: LB, pn: PHONE },
  ];
  const COVERED_SEC = 1_800_000_100;
  const MADE_MS = 1_800_000_200_000;
  const ARRIVED_MS = 1_800_000_900_000;
  const settle = (): Promise<unknown> => new Promise(resolve => setTimeout(resolve, 30));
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
  const A_NEW = stored(LA, '3EB0TESTMESSAGEA003', COVERED_SEC + 300);
  const record = (store: BaileysSessionStore, row: ReturnType<typeof stored>) => {
    const message: WAMessage = {
      key: { remoteJid: row.chatId, fromMe: false, id: row.id },
      messageTimestamp: row.timestamp,
      message: { conversation: row.id },
    };
    store.recordMessage(message, 'text');
  };
  const deleteChat = (store: BaileysSessionStore, id: string) => {
    store.noteSyncAction({
      type: 'deleteChat',
      id,
      at: MADE_MS,
      messageRange: { lastMessageTimestamp: COVERED_SEC },
      initial: false,
    });
    store.removeChats([id]);
  };
  const datedBy = (update: Partial<Chat>, at: number): Partial<Chat> => {
    const dated: Record<string | symbol, unknown> = { ...update };
    for (const field of Object.keys(update)) {
      if (field !== 'id') dated[Symbol.for(`openwa.sync-action.${field}`)] = { at, value: dated[field] };
    }
    return dated;
  };

  let db: DataSource;
  let repo: Repository<ChatState>;
  beforeEach(async () => {
    jest.spyOn(Date, 'now').mockReturnValue(ARRIVED_MS);
    db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [ChatState], synchronize: true });
    await db.initialize();
    repo = db.getRepository(ChatState);
  });
  afterEach(async () => {
    delete process.env.BAILEYS_CHAT_STATE_CACHE_MAX;
    jest.restoreAllMocks();
    await db.destroy();
  });

  const open = async (mappings: { lid: string; pn: string }[]) => {
    const states = new ChatStateStoreService(repo);
    await states.reload();
    const store = new BaileysSessionStore(undefined, SID, states);
    store.addLidMappings(mappings);
    return { states, store };
  };
  const restart = async (rows: ReturnType<typeof stored>[], mappings = BOTH) => {
    delete process.env.BAILEYS_CHAT_STATE_CACHE_MAX;
    const { store } = await open(mappings);
    store.seedStoredPreviews(rows);
    return store;
  };
  const ids = (store: BaileysSessionStore) => store.listChats().map(chat => chat.id);

  it.each([
    ['once the deletion row is written', 'written'],
    ['before the deletion row is written', 'queued'],
    ['once the cache has dropped the deletion row', 'dropped'],
  ])('lists the other holder of a reassigned number when the first re-creates its chat %s', async (_label, when) => {
    if (when === 'dropped') process.env.BAILEYS_CHAT_STATE_CACHE_MAX = '2';
    const { states, store } = await open([{ lid: LA, pn: PHONE }]);
    record(store, A_OLD);
    record(store, B_OLD);
    deleteChat(store, LA);
    if (when !== 'queued') await settle();
    if (when === 'dropped') {
      for (const group of ['1@g.us', '2@g.us', '3@g.us']) await states.remember(SID, group, { pinned: true });
    }
    store.addLidMappings([{ lid: LB, pn: PHONE }]);
    record(store, A_NEW);
    await settle();

    const after = await restart([A_NEW, B_OLD]);
    expect(
      ids(after)
        .filter(id => id.endsWith('@lid'))
        .sort(),
    ).toEqual([LA, LB].sort());
    expect(after.chatDeletedAt(LB)).toBeNull();
  });

  it('keeps a chat a state re-created before its deletion row was written, its lid paired in between', async () => {
    const { store } = await open([]);
    record(store, A_OLD);
    deleteChat(store, LA);
    store.addLidMappings([{ lid: LA, pn: PHONE }]);
    store.upsertChats([datedBy({ id: LA, pinned: 1_800_000_300 }, MADE_MS + 1000)]);
    await settle();
    store.upsertChats([datedBy({ id: LA, pinned: null }, MADE_MS + 2000)]);
    await settle();

    const after = await restart([A_OLD], [{ lid: LA, pn: PHONE }]);
    expect(after.listChats()).toHaveLength(1);
  });

  it("keeps a holder's chat a state re-created when the phone's row is written afterwards", async () => {
    const { store } = await open([{ lid: LA, pn: PHONE }]);
    record(store, A_OLD);
    record(store, B_OLD);
    deleteChat(store, LA);
    await settle();
    store.addLidMappings([{ lid: LB, pn: PHONE }]);
    store.upsertChats([datedBy({ id: LA, pinned: 1_800_000_300 }, MADE_MS + 1000)]);
    await settle();
    store.upsertChats([datedBy({ id: PHONE, archived: true }, MADE_MS + 3000)]);
    await settle();

    expect(ids(await restart([A_OLD, B_OLD]))).toContain(LA);
  });
});
