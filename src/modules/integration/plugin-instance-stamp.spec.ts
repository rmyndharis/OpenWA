import { randomUUID } from 'node:crypto';
import { DataSource, DataSourceOptions, Repository } from 'typeorm';
import { PluginInstance } from './entities/plugin-instance.entity';
import { PluginInstanceService } from './plugin-instance.service';
import { postgresUtcExtra } from '../../database/postgres-utc';

const pg = process.env.DATABASE_TYPE === 'postgres';

/**
 * The undo of an instance change tells the row it wrote from another write by the row's write stamp. PostgreSQL stamps
 * a write with the start of its transaction, which comes before the instance lock, so two gateways writing the same
 * fields one after the other could leave the same stamp; update() moves the stamp past the one the row holds instead.
 * Real database (SQLite, and PostgreSQL when DATABASE_TYPE=postgres).
 */
describe('the write stamp an instance undo tells writes apart by', () => {
  let ds: DataSource;
  let repo: Repository<PluginInstance>;
  let service: PluginInstanceService;
  let schema: string;

  beforeEach(async () => {
    if (pg) {
      schema = `instance_stamp_${randomUUID().replace(/-/g, '')}`;
      const options: DataSourceOptions = {
        type: 'postgres',
        host: process.env.DATABASE_HOST || 'localhost',
        port: Number(process.env.DATABASE_PORT || 5432),
        username: process.env.DATABASE_USERNAME || 'openwa',
        password: process.env.DATABASE_PASSWORD || 'openwa',
        database: process.env.DATABASE_NAME || 'openwa',
        schema,
        entities: [PluginInstance],
        // The service locks the table by its bare name, which has to resolve to this schema, as it does in the gateway.
        extra: postgresUtcExtra(undefined, { searchPath: `${schema},public` }),
      };
      const setup = await new DataSource(options).initialize();
      await setup.query(`CREATE SCHEMA "${schema}"`);
      await setup.synchronize();
      await setup.destroy();
      ds = await new DataSource(options).initialize();
    } else {
      ds = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [PluginInstance],
        synchronize: true,
      }).initialize();
    }
    repo = ds.getRepository(PluginInstance);
    service = new PluginInstanceService(repo);
  });

  afterEach(async () => {
    if (pg) await ds.query(`DROP SCHEMA "${schema}" CASCADE`);
    await ds.destroy();
  });

  it('stamps an update past the stamp the row holds, even one ahead of the clock', async () => {
    await service.create('chatwoot', 'ahead', { sessionScope: 'a', config: { apiKey: 'KEY' } });
    const ahead = new Date(Date.now() + 10_000);
    await repo.update({ id: 'chatwoot:ahead' }, { updatedAt: ahead });

    const written = await service.update('chatwoot', 'ahead', { config: { apiKey: 'OTHER' } });

    expect(Number(written?.updatedAt)).toBe(ahead.getTime() + 1);
  });

  // The stamps a create and an update leave read back as they were written, so an undo knows its own row.
  it('undoes an update, then the create before it, while no other write has stamped the row', async () => {
    const created = await service.create('chatwoot', 'own', { sessionScope: 'a', config: { apiKey: 'KEY' } });
    let locked: PluginInstance | undefined;
    const written = await service.update(
      'chatwoot',
      'own',
      { config: { apiKey: 'OTHER' } },
      undefined,
      undefined,
      undefined,
      row => {
        locked = row;
      },
    );

    await expect(service.restore(locked!, written!)).resolves.toBe(true);
    expect((await service.resolve('chatwoot', 'own'))?.config).toStrictEqual({ apiKey: 'KEY' });
    // The row is back with the stamp the create left, so the create's own undo still knows it.
    await expect(service.discard(created)).resolves.toBe(true);
    expect(await service.resolve('chatwoot', 'own')).toBeNull();
  });

  // A strip changes a config an update can write back, so it moves the stamp forward as an update does.
  it('stamps a secret strip past the stamp the row holds', async () => {
    const manifest = {
      net: { allowConfigHosts: ['baseUrl'] },
      configSchema: {
        type: 'object' as const,
        properties: { baseUrl: { type: 'string' as const }, apiKey: { type: 'string' as const, secret: true } },
      },
    };
    await service.create('chatwoot', 'strip', { sessionScope: 'a', config: { apiKey: 'KEY' } });
    const ahead = new Date(Date.now() + 10_000);
    await repo.update({ id: 'chatwoot:strip' }, { updatedAt: ahead });

    await service.sanitizeForBaseRedirect(
      'chatwoot',
      { baseUrl: 'https://old.example' },
      { baseUrl: 'https://new.example' },
      manifest,
    );

    const stripped = await repo.findOneByOrFail({ id: 'chatwoot:strip' });
    expect(stripped.config).toStrictEqual({});
    expect(Number(stripped.updatedAt)).toBe(ahead.getTime() + 1);
  });

  // The same update sent again, as through another gateway: its write stands, and this one's undo does not take it back.
  it('writes nothing back over the same update made again', async () => {
    await service.create('chatwoot', 'retry', { sessionScope: 'a', config: { apiKey: 'KEY' } });
    let locked: PluginInstance | undefined;
    const patch = { config: { apiKey: 'OTHER' } };
    const written = await service.update('chatwoot', 'retry', patch, undefined, undefined, undefined, row => {
      locked = row;
    });
    await service.update('chatwoot', 'retry', patch);

    await expect(service.restore(locked!, written!)).resolves.toBe(false);
    expect((await service.resolve('chatwoot', 'retry'))?.config).toStrictEqual({ apiKey: 'OTHER' });
  });

  // An update of a row just created, with the fields it was created with, is another write: the create's undo keeps it.
  it('discards nothing written again with the fields it was created with', async () => {
    const created = await service.create('chatwoot', 'same', { sessionScope: 'a', config: { apiKey: 'KEY' } });
    await service.update('chatwoot', 'same', { config: { apiKey: 'KEY' } });

    await expect(service.discard(created)).resolves.toBe(false);
    expect(await service.resolve('chatwoot', 'same')).not.toBeNull();
  });

  // A data import can store a stamp that reads as no time at all, or as the last one a Date holds (SQLite hands a
  // number cell back as it is): an update stamps the clock's time over it.
  it.each<string | number>(pg ? ['infinity'] : ['not a date', 8.64e15])(
    'stamps the time of the clock over a stamp nothing comes after (%s)',
    async odd => {
      await service.create('chatwoot', 'odd', { sessionScope: 'a', config: { apiKey: 'KEY' } });
      await ds.query(
        pg
          ? `UPDATE "${schema}"."plugin_instances" SET "updatedAt" = $1 WHERE "id" = $2`
          : 'UPDATE "plugin_instances" SET "updatedAt" = ? WHERE "id" = ?',
        [odd, 'chatwoot:odd'],
      );
      const before = Date.now();

      const written = await service.update('chatwoot', 'odd', { config: { apiKey: 'OTHER' } });

      expect(Number(written?.updatedAt)).toBeGreaterThanOrEqual(before);
      expect(Number(written?.updatedAt)).toBeLessThanOrEqual(Date.now());
    },
  );
});
