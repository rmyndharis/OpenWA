import { DataSource, type QueryRunner } from 'typeorm';
import { DropUnreportedLidMappings1793400000000 } from '../1793400000000-DropUnreportedLidMappings';

describe('DropUnreportedLidMappings1793400000000 migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = await new DataSource({ type: 'better-sqlite3', database: ':memory:' }).initialize();
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('deletes the pairs only looked up since the affected versions, and keeps the reported and the older ones', async () => {
    await ds.query(
      `CREATE TABLE "lid_mappings" ("lid" varchar PRIMARY KEY, "phone" varchar, "sessionId" varchar, "updatedAt" datetime NOT NULL, "isReported" boolean NOT NULL DEFAULT 0)`,
    );
    await ds.query(`INSERT INTO "lid_mappings" VALUES
      ('reported', '628111', 's1', '2026-12-20 01:02:03.000', 1),
      ('looked-up', '628222', 's1', '2026-12-20 01:02:03.000', 0),
      ('no-number', NULL, 's1', '2026-12-20 01:02:03.000', 0),
      ('older', '628333', 's1', '2026-12-07 23:59:59.000', 0)`);
    const runner = ds.createQueryRunner();

    await new DropUnreportedLidMappings1793400000000().up(runner);

    const rows = await ds.query<Array<{ lid: string }>>(`SELECT "lid" FROM "lid_mappings" ORDER BY "lid"`);
    expect(rows.map(row => row.lid)).toEqual(['no-number', 'older', 'reported']);
    await runner.release();
  });

  it('does nothing without the table', async () => {
    const query = jest.fn();
    const runner = { hasTable: () => Promise.resolve(false), query } as unknown as QueryRunner;

    await new DropUnreportedLidMappings1793400000000().up(runner);

    expect(query).not.toHaveBeenCalled();
  });
});
