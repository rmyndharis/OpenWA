import { DataSource } from 'typeorm';
import { AddMessageStatus1770108659848 } from '../1770108659848-AddMessageStatus';

describe('AddMessageStatus baseline migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:' });
    await ds.initialize();
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('creates the full baseline schema on an empty DB (fresh deploy)', async () => {
    const runner = ds.createQueryRunner();
    await new AddMessageStatus1770108659848().up(runner);

    expect(await runner.hasTable('sessions')).toBe(true);
    expect(await runner.hasTable('webhooks')).toBe(true);
    expect(await runner.hasTable('messages')).toBe(true);
    expect(await runner.hasTable('message_batches')).toBe(true);

    // api_keys / audit_logs belong to the separate 'main' (auth/audit) connection. The data
    // baseline must NOT create them here — they were dead, unused tables on the data DB.
    expect(await runner.hasTable('api_keys')).toBe(false);
    expect(await runner.hasTable('audit_logs')).toBe(false);

    await runner.release();
  });

  it('is a no-op when sessions already exists (synchronize-created DB adopting migrations)', async () => {
    const runner = ds.createQueryRunner();
    // Simulate a synchronize-created DB: the schema is already present, but the
    // migrations tracking table is empty, so TypeORM tries to run this baseline.
    await runner.query(`CREATE TABLE "sessions" ("id" varchar PRIMARY KEY NOT NULL)`);

    // Must NOT throw "table sessions already exists" — the baseline should detect the
    // existing schema and skip (TypeORM still records it as applied).
    await expect(new AddMessageStatus1770108659848().up(runner)).resolves.toBeUndefined();

    await runner.release();
  });

  it('down() on SQLite drops tables and indexes safely even when some objects were already dropped', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddMessageStatus1770108659848();
    await migration.up(runner);

    // Drop an index and a table beforehand (e.g. an index already removed by a later migration).
    await runner.query(`DROP INDEX "IDX_066163c46cda7e8187f96bc87a"`);
    await runner.query(`DROP TABLE "message_batches"`);

    await expect(migration.down(runner)).resolves.toBeUndefined();
    expect(await runner.hasTable('sessions')).toBe(false);
    expect(await runner.hasTable('webhooks')).toBe(false);
    expect(await runner.hasTable('messages')).toBe(false);
    expect(await runner.hasTable('message_batches')).toBe(false);

    // Repeating down() on an already-dropped schema remains a safe no-op.
    await expect(migration.down(runner)).resolves.toBeUndefined();

    await runner.release();
  });
});
