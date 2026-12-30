// Boots over two SQLite files as OpenWA 0.43.0 or older left them, with SQLITE_COMPACT_ON_START=true: the setting has to
// reach both connections, before their migrations run.
process.env.NODE_ENV = 'test';
process.env.DATABASE_TYPE = 'sqlite';
process.env.QUEUE_ENABLED = 'false';
process.env.REDIS_ENABLED = 'false';
process.env.AUTO_START_SESSIONS = 'false';
process.env.RATE_LIMIT_SHORT_LIMIT = '100000';
process.env.RATE_LIMIT_MEDIUM_LIMIT = '100000';
process.env.RATE_LIMIT_LONG_LIMIT = '100000';
process.env.DATABASE_SYNCHRONIZE = 'false';
process.env.MAIN_DATABASE_SYNCHRONIZE = 'false';
process.env.SQLITE_COMPACT_ON_START = 'true';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
const dir = mkdtempSync(join(tmpdir(), 'openwa-e2e-compact-'));
const dataDb = join(dir, 'openwa.sqlite');
const mainDb = join(dir, 'main.sqlite');
const keyFile = join(dir, 'key');
process.env.DATABASE_NAME = dataDb;
process.env.MAIN_DATABASE_NAME = mainDb;
process.env.BOOTSTRAP_KEY_FILE = keyFile;

import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { applyGlobalValidation } from '../src/config/app-validation';

const MIB = 1024 * 1024;

describe('SQLITE_COMPACT_ON_START=true over the files of an older release (e2e)', () => {
  let app: INestApplication<App>;

  const open = (database: string): Promise<DataSource> =>
    new DataSource({ type: 'better-sqlite3', database, enableWAL: true }).initialize();

  beforeAll(async () => {
    for (const file of [dataDb, mainDb]) {
      const older = await open(file);
      await older.query('CREATE TABLE deleted_since (data BLOB)');
      await older.query(`INSERT INTO deleted_since VALUES (zeroblob(${8 * MIB}))`);
      await older.query('DELETE FROM deleted_since');
      await older.destroy();
      expect(statSync(file).size).toBeGreaterThan(8 * MIB);
    }
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    applyGlobalValidation(app as never);
    await app.init();
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['data', dataDb],
    ['main', mainDb],
  ])('compacts the %s database, which gives its free space back by itself from then on', async (_name, file) => {
    expect(statSync(file).size).toBeLessThan(4 * MIB);
    const ds = await open(file);
    try {
      expect(await ds.query('PRAGMA auto_vacuum')).toEqual([{ auto_vacuum: 2 }]);
      expect(await ds.query('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    } finally {
      await ds.destroy();
    }
  });

  it('comes up ready, and the status names the size of the data database', async () => {
    await request(app.getHttpServer()).get('/api/health/ready').expect(200);
    const res = await request(app.getHttpServer())
      .get('/api/infra/status')
      .set('X-API-Key', readFileSync(keyFile, 'utf8').trim())
      .expect(200);
    const { database } = res.body as { database: { sizeBytes: number } };
    expect(database.sizeBytes).toBeGreaterThanOrEqual(statSync(dataDb).size);
    expect(database).not.toHaveProperty('reclaimableBytes');
  });
});
