import { mkdtempSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DataSource } from 'typeorm';
import { checkpointOffThread } from './sqlite-checkpoint';

describe('checkpointOffThread', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'owa-checkpoint-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects when there is no database file to checkpoint', async () => {
    await expect(checkpointOffThread(join(dir, 'missing.sqlite'))).rejects.toThrow();
  });

  it('says whether the whole log was copied back, or a reader still needs a part of it', async () => {
    const database = join(dir, 'openwa.sqlite');
    const ds = await new DataSource({ type: 'better-sqlite3', database, enableWAL: true }).initialize();
    const handle = (ds.driver as unknown as { databaseConnection: object }).databaseConnection;
    const reader = new (handle.constructor as new (path: string) => { exec(sql: string): void; close(): void })(
      database,
    );
    try {
      await ds.query('CREATE TABLE items (data BLOB)');
      await ds.query('INSERT INTO items VALUES (zeroblob(1000000))');
      expect(statSync(database).size).toBeLessThan(1_000_000);
      expect(await checkpointOffThread(database)).toBe(true);
      expect(statSync(database).size).toBeGreaterThan(1_000_000);

      reader.exec('BEGIN; SELECT COUNT(*) FROM items');
      await ds.query('INSERT INTO items VALUES (zeroblob(1000000))');
      expect(await checkpointOffThread(database)).toBe(false);
      expect(statSync(database).size).toBeLessThan(2_000_000);

      reader.exec('COMMIT');
      expect(await checkpointOffThread(database)).toBe(true);
    } finally {
      reader.close();
      await ds.destroy();
    }
  });

  it('has nothing left to copy outside WAL mode', async () => {
    const database = join(dir, 'openwa.sqlite');
    const ds = await new DataSource({ type: 'better-sqlite3', database }).initialize();
    try {
      await ds.query('CREATE TABLE items (id INTEGER PRIMARY KEY)');
      expect(await checkpointOffThread(database)).toBe(true);
    } finally {
      await ds.destroy();
    }
  });
});
