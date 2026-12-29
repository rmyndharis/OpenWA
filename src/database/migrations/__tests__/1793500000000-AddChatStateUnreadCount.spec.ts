import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { ChatState } from '../../../engine/adapters/baileys-chat-state.entity';
import { ChatStateStoreService } from '../../../engine/adapters/baileys-chat-state-store.service';
import { AddChatStates1786400000000 } from '../1786400000000-AddChatStates';
import { AddChatStateObserved1786650000000 } from '../1786650000000-AddChatStateObserved';
import { AddChatStateDeletedAt1791700000000 } from '../1791700000000-AddChatStateDeletedAt';
import { AddChatStateDeletionFloor1792500000000 } from '../1792500000000-AddChatStateDeletionFloor';
import { AddChatStateUnreadCount1793500000000 } from '../1793500000000-AddChatStateUnreadCount';

/** On SQLite, and on PostgreSQL in a schema of its own when DATABASE_TYPE=postgres. */
describe('AddChatStateUnreadCount migration', () => {
  const pg = process.env.DATABASE_TYPE === 'postgres';
  const server = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || '127.0.0.1',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'openwa',
    password: process.env.DATABASE_PASSWORD || 'openwa',
    database: process.env.DATABASE_NAME || 'openwa',
  };
  const migration = new AddChatStateUnreadCount1793500000000();
  let ds: DataSource;
  let admin: DataSource | undefined;
  let schema: string;

  beforeEach(async () => {
    schema = `unread_count_${randomUUID().replace(/-/g, '')}`;
    admin = pg ? await new DataSource(server).initialize() : undefined;
    if (admin) await admin.query(`CREATE SCHEMA "${schema}"`);
    ds = await new DataSource(
      pg
        ? { ...server, schema, extra: { options: `-c search_path=${schema},public` }, entities: [ChatState] }
        : { type: 'better-sqlite3', database: ':memory:', entities: [ChatState] },
    ).initialize();
  });

  afterEach(async () => {
    await ds.destroy();
    if (admin) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.destroy();
    }
  });

  async function withChatStates() {
    const runner = ds.createQueryRunner();
    await new AddChatStates1786400000000().up(runner);
    await new AddChatStateObserved1786650000000().up(runner);
    await new AddChatStateDeletedAt1791700000000().up(runner);
    await new AddChatStateDeletionFloor1792500000000().up(runner);
    return runner;
  }

  it('adds the column, keeps existing rows as null, and is idempotent', async () => {
    const runner = await withChatStates();
    await runner.query(`INSERT INTO "chat_states" ("sessionId", "chatId", "pinned") VALUES ('s1', '628@g.us', true)`);

    await migration.up(runner);
    await migration.up(runner);

    expect(await ds.getRepository(ChatState).find()).toMatchObject([{ unreadCount: null, pinned: true }]);
    await runner.release();
  });

  it('drops the column with the rows that held nothing else, and keeps every row a state was written to', async () => {
    const runner = await withChatStates();
    await migration.up(runner);
    const states = new ChatStateStoreService(ds.getRepository(ChatState));
    await states.remember('s1', 'pinned@g.us', { pinned: true });
    await states.remember('s1', 'unpinned@g.us', { pinned: false });
    await states.remember('s1', 'floor@g.us', { deletionFloor: 1790000000000 });
    for (const chat of ['count@g.us', 'mark@g.us', 'pinned@g.us', 'unpinned@g.us', 'floor@g.us']) {
      states.rememberUnread('s1', chat, chat === 'mark@g.us' ? -1 : 3);
    }
    await states.flushUnread('s1');
    expect(await ds.getRepository(ChatState).count()).toBe(5);

    await migration.down(runner);
    await migration.down(runner);

    expect(await runner.hasColumn('chat_states', 'unreadCount')).toBe(false);
    expect(await runner.query(`SELECT "chatId" FROM "chat_states" ORDER BY "chatId"`)).toEqual([
      { chatId: 'floor@g.us' },
      { chatId: 'pinned@g.us' },
      { chatId: 'unpinned@g.us' },
    ]);
    await runner.release();
  });

  it('is a no-op without the table', async () => {
    const runner = ds.createQueryRunner();
    await expect(migration.up(runner)).resolves.toBeUndefined();
    await expect(migration.down(runner)).resolves.toBeUndefined();
    await runner.release();
  });
});
