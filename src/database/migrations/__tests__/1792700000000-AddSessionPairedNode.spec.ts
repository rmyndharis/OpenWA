import { DataSource } from 'typeorm';
import { AddSessionPairedNode1792700000000 } from '../1792700000000-AddSessionPairedNode';

describe('AddSessionPairedNode migration', () => {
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

  it('adds nullable pairedNodeId and pairedNodeUrl columns reading NULL on existing rows, and drops them again', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddSessionPairedNode1792700000000();

    await migration.up(runner);
    expect(await runner.hasColumn('sessions', 'pairedNodeId')).toBe(true);
    expect(await runner.hasColumn('sessions', 'pairedNodeUrl')).toBe(true);
    const rows = (await runner.query(`SELECT "pairedNodeId", "pairedNodeUrl" FROM "sessions"`)) as Array<{
      pairedNodeId: unknown;
      pairedNodeUrl: unknown;
    }>;
    expect(rows).toEqual([{ pairedNodeId: null, pairedNodeUrl: null }]);

    await migration.down(runner);
    expect(await runner.hasColumn('sessions', 'pairedNodeId')).toBe(false);
    expect(await runner.hasColumn('sessions', 'pairedNodeUrl')).toBe(false);
    await runner.release();
  });

  it('up() and down() are idempotent', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddSessionPairedNode1792700000000();

    await migration.up(runner);
    await expect(migration.up(runner)).resolves.not.toThrow();
    await migration.down(runner);
    await expect(migration.down(runner)).resolves.not.toThrow();
    await runner.release();
  });
});
