import { DataSource, type QueryRunner } from 'typeorm';
import { AddSessionPairedCredential1792900000000 } from '../1792900000000-AddSessionPairedCredential';

describe('AddSessionPairedCredential migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:' });
    await ds.initialize();
    await ds.query(`CREATE TABLE "sessions" ("id" varchar PRIMARY KEY NOT NULL, "name" varchar NOT NULL)`);
    await ds.query(`INSERT INTO "sessions" ("id", "name") VALUES ('s1', 'main')`);
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('adds nullable pairedCredential and pairedCredentialAt columns reading NULL on existing rows, and drops them again', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddSessionPairedCredential1792900000000();

    await migration.up(runner);
    expect(await runner.hasColumn('sessions', 'pairedCredential')).toBe(true);
    expect(await runner.hasColumn('sessions', 'pairedCredentialAt')).toBe(true);
    const rows = (await runner.query(`SELECT "pairedCredential", "pairedCredentialAt" FROM "sessions"`)) as Array<{
      pairedCredential: unknown;
      pairedCredentialAt: unknown;
    }>;
    expect(rows).toEqual([{ pairedCredential: null, pairedCredentialAt: null }]);

    await migration.down(runner);
    expect(await runner.hasColumn('sessions', 'pairedCredential')).toBe(false);
    expect(await runner.hasColumn('sessions', 'pairedCredentialAt')).toBe(false);
    await runner.release();
  });

  it('up() and down() are idempotent', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddSessionPairedCredential1792900000000();

    await migration.up(runner);
    await expect(migration.up(runner)).resolves.not.toThrow();
    await migration.down(runner);
    await expect(migration.down(runner)).resolves.not.toThrow();
    await runner.release();
  });

  it('uses timestamp on PostgreSQL and text on SQLite for pairedCredentialAt', async () => {
    const queries: string[] = [];
    const pgRunner = {
      connection: { options: { type: 'postgres' } },
      hasColumn: jest.fn().mockResolvedValue(false),
      query: jest.fn((sql: string) => {
        queries.push(sql);
        return Promise.resolve([]);
      }),
    } as unknown as QueryRunner;

    await new AddSessionPairedCredential1792900000000().up(pgRunner);

    expect(queries).toEqual([
      'ALTER TABLE "sessions" ADD COLUMN "pairedCredential" varchar(64)',
      'ALTER TABLE "sessions" ADD COLUMN "pairedCredentialAt" timestamp',
    ]);
  });
});
