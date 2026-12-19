import { DataSource } from 'typeorm';
import { AddPacingChatSpellings1792400000000 } from '../1792400000000-AddPacingChatSpellings';

describe('AddPacingChatSpellings migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:' });
    await ds.initialize();
    await ds.query(`CREATE TABLE "sessions" ("id" varchar PRIMARY KEY NOT NULL)`);
    await ds.query(`INSERT INTO "sessions" ("id") VALUES ('s1')`);
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('creates and drops the table', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddPacingChatSpellings1792400000000();

    await migration.up(runner);
    expect(await runner.hasTable('pacing_chat_spellings')).toBe(true);

    await migration.down(runner);
    expect(await runner.hasTable('pacing_chat_spellings')).toBe(false);

    await runner.release();
  });

  it('up() is idempotent when the table already exists (hasTable guard)', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddPacingChatSpellings1792400000000();

    await migration.up(runner);
    await expect(migration.up(runner)).resolves.not.toThrow();

    await runner.release();
  });

  it('keys a pairing by session and written id, and drops it with its session', async () => {
    const runner = ds.createQueryRunner();
    await new AddPacingChatSpellings1792400000000().up(runner);
    const insert = `INSERT INTO "pacing_chat_spellings" ("sessionId", "written", "filed") VALUES ('s1', '5511987654321@c.us', '551187654321@c.us')`;

    await runner.query(insert);
    await expect(runner.query(insert)).rejects.toThrow(/UNIQUE|constraint/i);
    await runner.query(`DELETE FROM "sessions" WHERE "id" = 's1'`);

    await expect(runner.query(`SELECT * FROM "pacing_chat_spellings"`)).resolves.toEqual([]);
    await runner.release();
  });
});
