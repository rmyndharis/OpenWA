import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { InfraStatusController } from './infra-status.controller';
import { holdSharedConnection } from '../../common/utils/shared-connection';

// A SQLite restore holds every statement on the shared data connection until it ends, which takes minutes. The status
// probe reads no table, as the readiness probe does, so it answers while the restore writes on its own connection.
describe('GET /api/infra/status while a restore holds the data connection', () => {
  let data: DataSource;

  beforeEach(async () => {
    data = await new DataSource({ type: 'better-sqlite3', database: ':memory:' }).initialize();
  });

  afterEach(async () => {
    await data.destroy();
  });

  it('reports the database connected, and the statements the restore holds stay held', async () => {
    // engine.type=baileys skips the wa-web-version registry fetch (no network in unit tests).
    const config = { get: (k: string, def?: unknown) => (k === 'engine.type' ? 'baileys' : def) };
    const controller = new InfraStatusController(
      config as never,
      { isInitialized: true, query: jest.fn().mockResolvedValue([{ '1': 1 }]) } as never,
      data,
      { create: jest.fn() } as never,
      { isDockerAvailable: () => false, getRunningBuiltinServices: jest.fn() } as never,
      { isAvailable: jest.fn().mockResolvedValue(false), refreshS3Availability: jest.fn() } as never,
      { refreshS3Availability: jest.fn() } as never,
      undefined as never,
    );
    const hold = (await holdSharedConnection(data))!;
    let held = true;
    const statement = data.query('SELECT 2').then(() => (held = false));

    const status = await controller.getStatus();

    expect(status.database.connected).toBe(true);
    expect(held).toBe(true);
    hold.release();
    await statement;
  });
});
