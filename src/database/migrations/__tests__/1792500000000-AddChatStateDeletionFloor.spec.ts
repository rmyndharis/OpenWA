import { DataSource } from 'typeorm';
import { AddChatStates1786400000000 } from '../1786400000000-AddChatStates';
import { AddChatStateDeletedAt1791700000000 } from '../1791700000000-AddChatStateDeletedAt';
import { AddChatStateDeletionFloor1792500000000 } from '../1792500000000-AddChatStateDeletionFloor';

describe('AddChatStateDeletionFloor migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:' });
    await ds.initialize();
  });

  afterEach(async () => {
    await ds.destroy();
  });

  async function withChatStates() {
    const runner = ds.createQueryRunner();
    await new AddChatStates1786400000000().up(runner);
    await new AddChatStateDeletedAt1791700000000().up(runner);
    return runner;
  }

  it('adds the column, keeps existing rows as null, and is idempotent', async () => {
    const runner = await withChatStates();
    await runner.query(`INSERT INTO "chat_states" ("sessionId", "chatId", "pinned") VALUES ('s1', '628@g.us', 1)`);
    const migration = new AddChatStateDeletionFloor1792500000000();

    await migration.up(runner);
    await migration.up(runner);

    expect(await runner.query(`SELECT "deletionFloor", "pinned" FROM "chat_states"`)).toEqual([
      { deletionFloor: null, pinned: 1 },
    ]);
    await runner.release();
  });

  it('drops the column with the rows that held nothing else, and keeps every row that holds a state or a deletion', async () => {
    const runner = await withChatStates();
    const migration = new AddChatStateDeletionFloor1792500000000();
    await migration.up(runner);
    const floor = 1790000000000;
    const insert = (chatId: string, columns: string, values: string) =>
      runner.query(
        `INSERT INTO "chat_states" ("sessionId", "chatId", "deletionFloor", ${columns}) VALUES ('s1', '${chatId}', ${floor}, ${values})`,
      );
    await insert('floor-only@s.whatsapp.net', '"archived"', '0');
    await insert('pinned@s.whatsapp.net', '"pinned"', '1');
    await insert('archived@s.whatsapp.net', '"archived"', '1');
    await insert('muted@s.whatsapp.net', '"muteEndTime"', '1790000099000');
    await runner.query(
      `INSERT INTO "chat_states" ("sessionId", "chatId", "deletedAt") VALUES ('s1', 'deleted@s.whatsapp.net', ${floor})`,
    );
    // A row an archive restored with both dates keeps the one that hides a chat.
    await runner.query(
      `INSERT INTO "chat_states" ("sessionId", "chatId", "deletedAt", "deletionFloor") ` +
        `VALUES ('s1', 'both@s.whatsapp.net', ${floor + 1}, ${floor})`,
    );

    await migration.down(runner);

    expect(await runner.hasColumn('chat_states', 'deletionFloor')).toBe(false);
    expect(await runner.query(`SELECT "chatId" FROM "chat_states" ORDER BY "chatId"`)).toEqual([
      { chatId: 'archived@s.whatsapp.net' },
      { chatId: 'both@s.whatsapp.net' },
      { chatId: 'deleted@s.whatsapp.net' },
      { chatId: 'muted@s.whatsapp.net' },
      { chatId: 'pinned@s.whatsapp.net' },
    ]);
    await runner.release();
  });

  it('is a no-op without the table', async () => {
    const runner = ds.createQueryRunner();
    await expect(new AddChatStateDeletionFloor1792500000000().up(runner)).resolves.toBeUndefined();
    await expect(new AddChatStateDeletionFloor1792500000000().down(runner)).resolves.toBeUndefined();
    await runner.release();
  });
});
