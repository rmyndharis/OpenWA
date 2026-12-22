import { Module, ServiceUnavailableException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { FOREIGN_TRANSACTION_WAIT_MS } from '../../common/utils/shared-connection';
import { PluginInstance } from './entities/plugin-instance.entity';
import { ConversationMapping } from './entities/conversation-mapping.entity';
import { ConversationMappingService } from './conversation-mapping.service';
import { PluginInstanceService, InstanceExistsError } from './plugin-instance.service';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { AddIntegrationFabric1781900000000 } from '../../database/migrations/1781900000000-AddIntegrationFabric';
import type { PluginConfigSchema } from '../../core/plugins/plugin.interfaces';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { SessionOwnershipService } from '../session/session-ownership.service';

describe('PluginInstanceService', () => {
  let ds: DataSource;
  let service: PluginInstanceService;
  beforeEach(async () => {
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [PluginInstance], migrations: [] });
    await ds.initialize();
    const runner = ds.createQueryRunner();
    await new AddIntegrationFabric1781900000000().up(runner);
    await runner.release();
    service = new PluginInstanceService(ds.getRepository(PluginInstance));
  });
  afterEach(async () => {
    if (ds.isInitialized) await ds.destroy();
  });

  it('creates a 64-hex-char secret and stores a composite id', async () => {
    const inst = await service.create('chatwoot', 'acct1', { sessionScope: 'sess-1' });
    expect(inst.id).toBe('chatwoot:acct1');
    expect(inst.secret).toMatch(/^[0-9a-f]{64}$/);
  });

  it('masks the secret on the operator-facing view', async () => {
    const inst = await service.create('chatwoot', 'acct1', {});
    expect(service.maskedView(inst).secret).toBe('***');
  });

  it('masks secret:true config fields (apiToken) on masked reads', () => {
    const schema = {
      type: 'object',
      properties: { apiToken: { type: 'string', secret: true }, accountId: { type: 'number' } },
    } as PluginConfigSchema;
    const inst = {
      id: 'p:i',
      secret: 'x',
      config: { apiToken: 'live-token', accountId: 3 },
    } as unknown as PluginInstance;
    const masked = service.maskedView(inst, schema);
    const config = masked.config as Record<string, unknown>;
    expect(masked.secret).toBe('***');
    expect(config.apiToken).toBe('***');
    expect(config.accountId).toBe(3);
  });

  it('masks the ENTIRE config when the schema is unavailable, e.g. the plugin is unloaded (fail-closed)', () => {
    const inst = {
      id: 'p:i',
      secret: 'x',
      config: { apiToken: 'live-token', accountId: 3 },
    } as unknown as PluginInstance;
    const config = service.maskedView(inst, undefined).config as Record<string, unknown>;
    expect(config.apiToken).toBe('***');
    expect(config.accountId).toBe('***');
  });

  it('resolves an existing instance and returns null for an unknown one', async () => {
    await service.create('chatwoot', 'acct1', {});
    expect((await service.resolve('chatwoot', 'acct1'))?.id).toBe('chatwoot:acct1');
    expect(await service.resolve('chatwoot', 'nope')).toBeNull();
  });

  it('accepts a valid operator secret, rejects short/empty, else auto-generates', async () => {
    const ok = await service.create('chatwoot-adapter', 'a1', { secret: 'cw-secret-16chars!' });
    expect(ok.secret).toBe('cw-secret-16chars!');
    await expect(service.create('chatwoot-adapter', 'a2', { secret: '   ' })).rejects.toThrow(/secret/i);
    await expect(service.create('chatwoot-adapter', 'a3', { secret: 'short' })).rejects.toThrow(/16/);
    const gen = await service.create('chatwoot-adapter', 'a4', {});
    expect(gen.secret).toMatch(/^[0-9a-f]{64}$/);
  });

  // A GET challenge route answers 403 while verifyToken is null, and no update path can set it later.
  it('keeps a supplied verifyToken, else auto-generates one on create', async () => {
    expect((await service.create('meta', 'a1', { verifyToken: 'hub-token' })).verifyToken).toBe('hub-token');
    expect((await service.create('meta', 'a2', {})).verifyToken).toMatch(/^[0-9a-f]{32}$/);
  });

  it('masks a NESTED secret:true config field on masked reads (recursive redaction)', () => {
    const schema = {
      type: 'object',
      properties: {
        provider: {
          type: 'object',
          properties: { apiToken: { type: 'string', secret: true }, region: { type: 'string' } },
        },
      },
    } as PluginConfigSchema;
    const inst = {
      id: 'p:i',
      secret: 'x',
      config: { provider: { apiToken: 'live-token', region: 'us' } },
    } as unknown as PluginInstance;
    const config = service.maskedView(inst, schema).config as { provider: Record<string, unknown> };
    expect(config.provider.apiToken).toBe('***');
    expect(config.provider.region).toBe('us');
  });

  it('update restores a masked (sentinel) secret to the stored value instead of persisting "***"', async () => {
    const schema = {
      type: 'object',
      properties: { apiToken: { type: 'string', secret: true }, accountId: { type: 'number' } },
    } as PluginConfigSchema;
    await service.create('chatwoot', 'acct1', { config: { apiToken: 'real-token', accountId: 1 } });

    // Dashboard round-trips the masked config back with an edited non-secret field.
    const updated = await service.update('chatwoot', 'acct1', { config: { apiToken: '***', accountId: 2 } }, schema);

    expect(updated?.config).toEqual({ apiToken: 'real-token', accountId: 2 });
  });

  it('update withholds the stored secret from a PATCH that points the host key at another origin', async () => {
    const schema = {
      type: 'object',
      properties: { baseUrl: { type: 'string' }, apiToken: { type: 'string', secret: true } },
    } as PluginConfigSchema;
    const net = { allowConfigHosts: ['baseUrl'] };
    await service.create('chatwoot', 'acct1', {
      config: { baseUrl: 'https://tenant.example', apiToken: 'real-token' },
    });

    const same = await service.update(
      'chatwoot',
      'acct1',
      { config: { baseUrl: 'https://tenant.example/x', apiToken: '***' } },
      schema,
      { net },
    );
    expect(same?.config).toEqual({ baseUrl: 'https://tenant.example/x', apiToken: 'real-token' });

    const moved = await service.update(
      'chatwoot',
      'acct1',
      { config: { baseUrl: 'https://attacker.example', apiToken: '***' } },
      schema,
      { net },
    );
    expect(moved?.config).toEqual({ baseUrl: 'https://attacker.example' });
  });

  it('update judges a row that names no host against the host beneath it', async () => {
    const schema = {
      type: 'object',
      properties: { baseUrl: { type: 'string' }, apiToken: { type: 'string', secret: true } },
    } as PluginConfigSchema;
    const layer = { net: { allowConfigHosts: ['baseUrl'] }, beneath: { baseUrl: 'https://base.example' } };
    await service.create('chatwoot', 'acct1', { config: { apiToken: 'real-token' } });

    const same = await service.update(
      'chatwoot',
      'acct1',
      { config: { baseUrl: 'https://base.example/', apiToken: '***' } },
      schema,
      layer,
    );
    expect(same?.config).toEqual({ baseUrl: 'https://base.example/', apiToken: 'real-token' });
  });

  // UpdateInstanceDto lets a null config through validation, and a null config clears the row.
  it('update still clears the config for a null config on a plugin with host keys', async () => {
    const schema = { type: 'object', properties: { baseUrl: { type: 'string' } } } as PluginConfigSchema;
    await service.create('chatwoot', 'acct1', { config: { baseUrl: 'https://tenant.example' } });

    const cleared = await service.update('chatwoot', 'acct1', { config: null as never }, schema, {
      net: { allowConfigHosts: ['baseUrl'] },
    });
    expect(cleared?.config).toEqual({});
  });
});

describe('PluginInstanceService provisioning', () => {
  let ds: DataSource;
  let service: PluginInstanceService;
  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [PluginInstance, ConversationMapping],
      migrations: [],
    });
    await ds.initialize();
    const runner = ds.createQueryRunner();
    await new AddIntegrationFabric1781900000000().up(runner);
    await runner.release();
    service = new PluginInstanceService(ds.getRepository(PluginInstance));
  });
  afterEach(async () => {
    if (ds.isInitialized) await ds.destroy();
  });

  it('create mints a new instance and rejects a duplicate with InstanceExistsError', async () => {
    const inst = await service.create('chatwoot', 'acct1', { sessionScope: 'sess-1' });
    expect(inst.id).toBe('chatwoot:acct1');
    expect(inst.secret).toMatch(/^[0-9a-f]{64}$/);
    await expect(service.create('chatwoot', 'acct1', {})).rejects.toBeInstanceOf(InstanceExistsError);
  });

  it('list returns all instances for a plugin', async () => {
    await service.create('chatwoot', 'acct1', {});
    await service.create('chatwoot', 'acct2', {});
    await service.create('other', 'x', {});
    const list = await service.list('chatwoot');
    expect(list.map(i => i.instanceId).sort()).toEqual(['acct1', 'acct2']);
  });

  it('regenerateSecret replaces the secret with a new value', async () => {
    const created = await service.create('chatwoot', 'acct1', {});
    const rotated = await service.regenerateSecret('chatwoot', 'acct1');
    expect(rotated?.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(rotated?.secret).not.toBe(created.secret);
  });

  it('releases the takeover a deleted instance held, so other plugins are no longer silenced on that chat', async () => {
    const mappings = ds.getRepository(ConversationMapping);
    const mapping = (pluginId: string, instanceId: string, chatId: string, handoverState: 'human' | 'closed') =>
      mappings.save(
        mappings.create({
          sessionId: 'sess-1',
          chatId,
          pluginId,
          instanceId,
          providerConversationId: `${instanceId}-${chatId}`,
          handoverState,
        }),
      );
    await mapping('chatwoot', 'acct1', '1@c.us', 'human');
    await mapping('chatwoot', 'acct1', '2@c.us', 'closed');
    await mapping('chatwoot', 'acct2', '3@c.us', 'human');
    const lookup = new ConversationMappingService(mappings);
    expect(await lookup.findHandoverForChat('sess-1', '1@c.us')).toMatchObject({ handoverState: 'human' });

    await service.create('chatwoot', 'acct1', {});
    await service.remove('chatwoot', 'acct1');

    expect(await lookup.findHandoverForChat('sess-1', '1@c.us')).toBeNull();
    expect(await lookup.findHandoverForChat('sess-1', '2@c.us')).toBeNull();
    // The rows stay, so the same instance provisioned again keeps its provider conversations; another
    // instance's takeover is untouched.
    expect((await mappings.findOneByOrFail({ chatId: '1@c.us' })).providerConversationId).toBe('acct1-1@c.us');
    expect(await lookup.findHandoverForChat('sess-1', '3@c.us')).toMatchObject({ handoverState: 'human' });
  });

  // An adapter may key its rows by session rather than by instance, as chatwoot-adapter does, so no instance delete
  // reaches them, and ctx.handover only reaches a session the plugin runs on: once an activation change takes the
  // plugin off a session that no instance binds any more, nothing is left to hand them back.
  it('releases the takeovers on the sessions an activation change left that no instance binds', async () => {
    const mappings = ds.getRepository(ConversationMapping);
    const held = (pluginId: string, sessionId: string, chatId: string, instanceId = sessionId) =>
      mappings.save(
        mappings.create({
          sessionId,
          chatId,
          pluginId,
          instanceId,
          providerConversationId: `${sessionId}-${chatId}`,
          handoverState: 'human',
        }),
      );
    await held('chatwoot', 'sess-1', '1@c.us');
    await held('chatwoot', 'sess-2', '2@c.us');
    await held('chatwoot', 'sess-3', '3@c.us');
    await held('chatwoot', 'sess-4', '6@c.us');
    await held('other', 'sess-2', '4@c.us');
    // An instance binds sess-3, disabled so the plugin is off it, and keys a row of its own on sess-4, which it left.
    await service.create('chatwoot', 'acct9', { sessionScope: 'sess-3' });
    await service.update('chatwoot', 'acct9', { enabled: false });
    await held('chatwoot', 'sess-4', '7@c.us', 'acct9');
    const state = async (chatId: string) => (await mappings.findOneByOrFail({ chatId })).handoverState;

    // Still on every session, or nothing left: nothing to release.
    await service.releaseLeftTakeovers('chatwoot', ['sess-1', 'sess-2'], ['*']);
    await service.releaseLeftTakeovers('chatwoot', ['sess-1', 'sess-2'], ['sess-1', 'sess-2']);
    await service.releaseLeftTakeovers('chatwoot', undefined, undefined);
    expect(await state('2@c.us')).toBe('human');

    // A session the change left is released; one still served, or one it did not leave, is not.
    await service.releaseLeftTakeovers('chatwoot', ['sess-1', 'sess-2'], ['sess-1']);
    expect(await state('2@c.us')).toBe('bot');
    expect(await state('1@c.us')).toBe('human');
    expect(await state('6@c.us')).toBe('human');
    // Another plugin's takeover is not this plugin's to release.
    expect(await state('4@c.us')).toBe('human');

    // A session a remaining instance binds keeps its takeovers, the instance disabled or not.
    await service.releaseLeftTakeovers('chatwoot', ['sess-1', 'sess-3'], ['sess-1']);
    expect(await state('3@c.us')).toBe('human');

    // An instance bound to every session serves them all.
    await service.create('chatwoot', 'wide', {});
    await service.update('chatwoot', 'wide', { enabled: false });
    await service.releaseLeftTakeovers('chatwoot', ['*'], ['sess-1']);
    expect(await state('6@c.us')).toBe('human');
    await service.remove('chatwoot', 'wide');

    // Leaving every session (none recorded reads as all) reaches each one nothing serves, a row an instance keys
    // there included.
    await service.releaseLeftTakeovers('chatwoot', undefined, ['sess-1']);
    expect(await state('6@c.us')).toBe('bot');
    expect(await state('7@c.us')).toBe('bot');
    expect(await state('1@c.us')).toBe('human');
    expect(await state('3@c.us')).toBe('human');
  });

  it('starts the retention window of the mappings an instance or an activation change leaves behind', async () => {
    const mappings = ds.getRepository(ConversationMapping);
    const old = new Date('2025-01-01T00:00:00Z');
    const linked = async (chatId: string, sessionId: string, instanceId: string) => {
      await mappings.insert({
        sessionId,
        chatId,
        pluginId: 'chatwoot',
        instanceId,
        providerConversationId: chatId,
        handoverState: 'bot',
      });
      await mappings.update({ chatId }, { updatedAt: old });
    };
    const aged = async (chatId: string) =>
      (await mappings.findOneByOrFail({ chatId })).updatedAt < new Date('2026-01-01');
    await linked('1@c.us', 'sess-1', 'acct1');
    await linked('2@c.us', 'sess-1', 'acct2');
    await linked('3@c.us', 'sess-2', 'sess-2');
    await linked('4@c.us', 'sess-3', 'sess-3');
    await service.create('chatwoot', 'acct1', { sessionScope: 'sess-1' });

    await service.remove('chatwoot', 'acct1');
    expect([await aged('1@c.us'), await aged('2@c.us')]).toEqual([false, true]);

    // The boot pass repeats at every start, so it names no earlier activation and restarts no window.
    await service.releaseLeftTakeovers('chatwoot', undefined, ['sess-1']);
    expect([await aged('3@c.us'), await aged('4@c.us')]).toEqual([true, true]);

    await service.releaseLeftTakeovers('chatwoot', ['sess-1', 'sess-2'], ['sess-1']);
    expect([await aged('3@c.us'), await aged('4@c.us')]).toEqual([false, true]);
  });

  it('takes an activation change across many sessions', async () => {
    const count = 2000;
    let reads = 0;
    const counted = (sessions: string[]) =>
      new Proxy(sessions, {
        get: (target, key, receiver) => {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
    const sessions = Array.from({ length: count }, (_, index) => `sess-${index}`);

    await service.releaseLeftTakeovers('chatwoot', counted(sessions), counted(sessions.slice(1)));

    expect(reads).toBeLessThan(count * 10);
  });

  it('update patches enabled/scope/config in one write; remove deletes', async () => {
    await service.create('chatwoot', 'acct1', { sessionScope: 'a' });
    const repo = ds.getRepository(PluginInstance);
    const write = jest.spyOn(repo, 'update');
    const save = jest.spyOn(repo, 'save');
    const patched = await service.update('chatwoot', 'acct1', { enabled: false, sessionScope: 'b', config: { k: 1 } });
    expect(write).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    expect(patched?.enabled).toBe(false);
    expect(patched?.sessionScope).toBe('b');
    expect(patched?.config).toEqual({ k: 1 });
    expect((await service.resolve('chatwoot', 'acct1'))?.enabled).toBe(false);
    expect(await service.remove('chatwoot', 'acct1')).toMatchObject({ id: 'chatwoot:acct1' });
    expect(await service.resolve('chatwoot', 'acct1')).toBeNull();
    expect(await service.remove('chatwoot', 'acct1')).toBeNull();
  });

  // An instance change whose binding the database could not serve is undone: the row goes back as the route read it.
  describe('an instance change undone', () => {
    const read = async () => (await service.resolve('chatwoot', 'back'))!;

    it('writes an updated row back while it holds what the update wrote, and a deleted one while its id is free', async () => {
      const created = await service.create('chatwoot', 'back', { sessionScope: 'a', config: { apiKey: 'KEY' } });
      const before = await read();
      const kept = { enabled: true, sessionScope: 'a', config: { apiKey: 'KEY' }, secret: created.secret };

      const written = (await service.update('chatwoot', 'back', { enabled: false, config: { apiKey: 'OTHER' } }))!;
      await expect(service.restore(before, written)).resolves.toBe(true);
      expect(await read()).toMatchObject(kept);

      await service.remove('chatwoot', 'back');
      await expect(service.restore(before)).resolves.toBe(true);
      expect(await read()).toMatchObject(kept);
    });

    it('leaves a row another change wrote since, and one created again under the id', async () => {
      await service.create('chatwoot', 'back', { sessionScope: 'a', config: { apiKey: 'KEY' } });
      const before = await read();
      const written = (await service.update('chatwoot', 'back', { config: { apiKey: 'OTHER' } }))!;
      await service.update('chatwoot', 'back', { config: { apiKey: 'THIRD' } });

      await expect(service.restore(before, written)).resolves.toBe(false);
      expect((await read()).config).toStrictEqual({ apiKey: 'THIRD' });

      await service.remove('chatwoot', 'back');
      await service.create('chatwoot', 'back', { sessionScope: 'b', config: { apiKey: 'NEW' } });
      await expect(service.restore(before)).resolves.toBe(false);
      expect(await read()).toMatchObject({ sessionScope: 'b', config: { apiKey: 'NEW' } });
    });

    it('hands the row it read under its lock to an update caller, and restores nothing a guard refuses', async () => {
      await service.create('chatwoot', 'back', { sessionScope: 'a', config: { apiKey: 'KEY' } });
      let locked: PluginInstance | undefined;
      const written = (await service.update(
        'chatwoot',
        'back',
        { config: { apiKey: 'OTHER' } },
        undefined,
        undefined,
        undefined,
        row => (locked = row),
      ))!;
      expect(locked?.config).toStrictEqual({ apiKey: 'KEY' });

      // Asked in restore's own turn, as after a host of the plugin moved.
      await expect(service.restore(locked!, written, () => false)).resolves.toBe(false);
      expect((await read()).config).toStrictEqual({ apiKey: 'OTHER' });

      // The row read under the lock saves as it was.
      await expect(service.restore(locked!, written)).resolves.toBe(true);
      expect(await read()).toMatchObject({ config: { apiKey: 'KEY' }, sessionScope: 'a', enabled: true });
    });

    // A strip queued ahead of the write back runs first: the guard sees the host it moved to.
    it('asks the guard only once a strip queued ahead of the write back has run', async () => {
      const manifest = {
        net: { allowConfigHosts: ['baseUrl'] },
        configSchema: {
          type: 'object' as const,
          properties: { baseUrl: { type: 'string' as const }, apiKey: { type: 'string' as const, secret: true } },
        },
      };
      await service.create('chatwoot', 'back', { sessionScope: 'a', config: { apiKey: 'KEY' } });
      const before = await read();
      await service.remove('chatwoot', 'back');
      const repo = ds.getRepository(PluginInstance);
      const find = repo.find.bind(repo);
      let release!: () => void;
      let stripRead = false;
      jest.spyOn(repo, 'find').mockImplementationOnce(async options => {
        await new Promise<void>(resolve => (release = resolve));
        const rows = await find(options);
        stripRead = true;
        return rows;
      });
      const strip = service.sanitizeForBaseRedirect(
        'chatwoot',
        { baseUrl: 'https://old.example' },
        { baseUrl: 'https://new.example' },
        manifest,
      );
      let seen: boolean | undefined;
      const restoring = service.restore(before, undefined, () => ((seen = stripRead), true));
      for (let turn = 0; turn < 20 && !release; turn++) await new Promise(resolve => setImmediate(resolve));
      expect(seen).toBeUndefined();

      release();
      await strip;
      await expect(restoring).resolves.toBe(true);
      expect(seen).toBe(true);
    });

    // A create undone takes back its row only: a takeover filed under the id, as a plugin keying rows by session files
    // one, is the session's and stays.
    it('discards a created row and nothing else', async () => {
      const created = await service.create('chatwoot', 'sess-1', {
        sessionScope: 'sess-1',
        config: { apiKey: 'KEY', nested: { list: [1, 2.5, 'x'], none: null } },
      });
      const mappings = ds.getRepository(ConversationMapping);
      await mappings.save(
        mappings.create({
          sessionId: 'sess-1',
          chatId: '1@c.us',
          pluginId: 'chatwoot',
          instanceId: 'sess-1',
          providerConversationId: 'c1',
          handoverState: 'human',
        }),
      );

      await expect(service.discard(created)).resolves.toBe(true);

      expect(await service.resolve('chatwoot', 'sess-1')).toBeNull();
      // One another gateway deleted first is gone all the same.
      await expect(service.discard(created)).resolves.toBe(true);
      expect((await mappings.findOneByOrFail({ chatId: '1@c.us' })).handoverState).toBe('human');
    });

    // Another gateway deleted the row and created the id again, or changed it: that write is not the create's to undo.
    it('discards nothing that another write put in place of the created row', async () => {
      const created = await service.create('chatwoot', 'again', { sessionScope: 'a', config: { apiKey: 'KEY' } });
      await service.remove('chatwoot', 'again');
      await service.create('chatwoot', 'again', { sessionScope: 'a', config: { apiKey: 'KEY' } });

      await expect(service.discard(created)).resolves.toBe(false);
      expect(await service.resolve('chatwoot', 'again')).not.toBeNull();

      const replaced = (await service.resolve('chatwoot', 'again'))!;
      await service.update('chatwoot', 'again', { config: { apiKey: 'OTHER' } });
      await expect(service.discard(replaced)).resolves.toBe(false);
      expect((await service.resolve('chatwoot', 'again'))?.config).toStrictEqual({ apiKey: 'OTHER' });
    });

    // A body that supplies its secret and token can create the same row again: only its write stamp tells it apart.
    it('discards nothing created again with the same fields', async () => {
      const body = { sessionScope: 'a', secret: 'client-secret-0123456789', verifyToken: 'token', config: { k: 1 } };
      const repo = ds.getRepository(PluginInstance);
      // SQLite stamps a write to the second: one a second later stands for another gateway's.
      const later = (row: PluginInstance) =>
        repo.update({ id: row.id }, { updatedAt: new Date(row.updatedAt.getTime() + 1000) });
      const created = await service.create('chatwoot', 'same', body);
      await service.remove('chatwoot', 'same');
      await later(await service.create('chatwoot', 'same', body));

      await expect(service.discard(created)).resolves.toBe(false);
      expect(await service.resolve('chatwoot', 'same')).not.toBeNull();
    });

    // A data import can store a stamp no Date reads: the row reads as another write, not as an error.
    it('answers false, not an error, for a row stamped with what no Date reads', async () => {
      await service.create('chatwoot', 'odd-stamp', { sessionScope: 'a', config: { apiKey: 'KEY' } });
      let locked: PluginInstance | undefined;
      const written = (await service.update(
        'chatwoot',
        'odd-stamp',
        { config: { apiKey: 'OTHER' } },
        undefined,
        undefined,
        undefined,
        row => (locked = row),
      ))!;
      await ds.query(`UPDATE "plugin_instances" SET "updatedAt" = 12345 WHERE "id" = ?`, [written.id]);

      await expect(service.restore(locked!, written)).resolves.toBe(false);
    });

    // The JSON column keeps no -0 and stores Infinity as null: the row still reads as the one the create wrote.
    it('discards a created row whose config the database stores in another form', async () => {
      const created = await service.create('chatwoot', 'odd', {
        sessionScope: 'a',
        config: { zero: -0, huge: Number.POSITIVE_INFINITY },
      });

      await expect(service.discard(created)).resolves.toBe(true);
      expect(await service.resolve('chatwoot', 'odd')).toBeNull();
    });
  });

  // One row's write takes no transaction of its own (only a write of several rows does), so it answers no 503 here.
  it('updates an instance beside a transaction that stays open without waiting for it', async () => {
    await service.create('chatwoot', 'beside', { sessionScope: 'a' });
    const other = ds.createQueryRunner();
    await other.connect();
    await other.startTransaction();
    const start = Date.now();
    let calls = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => start + FOREIGN_TRANSACTION_WAIT_MS * calls++);

    try {
      await expect(service.update('chatwoot', 'beside', { enabled: false })).resolves.toMatchObject({ enabled: false });
    } finally {
      clock.mockRestore();
    }
    await other.commitTransaction();
    await other.release();
  });

  // On SQLite every caller shares one connection. A transaction begun in the same turn of the event loop as the
  // remove's would nest in it or hold it, so either could fail on the other's state or undo the other's writes.
  describe('a remove beside another transaction begun in the same turn', () => {
    const settle = (result: Promise<unknown>) => result.catch((error: unknown) => String(error));
    const after = <T>(steps: number, start: () => Promise<T>) =>
      (async () => {
        for (let i = 0; i < steps; i += 1) await Promise.resolve();
        return start();
      })();
    async function provision(instanceId: string) {
      await service.create('chatwoot', instanceId, {});
      const mappings = ds.getRepository(ConversationMapping);
      await mappings.save(
        mappings.create({
          sessionId: 'sess-1',
          chatId: `${instanceId}@c.us`,
          pluginId: 'chatwoot',
          instanceId,
          providerConversationId: instanceId,
          handoverState: 'human',
        }),
      );
    }
    const left = async (instanceId: string) => ({
      rows: await ds.getRepository(PluginInstance).countBy({ instanceId }),
      handover: (await ds.getRepository(ConversationMapping).findOneByOrFail({ instanceId })).handoverState,
    });
    const gone = { rows: 0, handover: 'bot' };

    // A write that fails on the primary key and rolls its transaction back.
    const failing = () =>
      ds.transaction(manager => manager.query('INSERT INTO plugin_instances SELECT * FROM plugin_instances'));

    it.each(['before', 'after'])('removes the instance when a transaction that fails begins %s it', async order => {
      for (let steps = 0; steps <= 40; steps += 1) {
        const instanceId = `acct-${steps}`;
        await provision(instanceId);
        const remove = () => service.remove('chatwoot', instanceId).then(Boolean);
        const [removed] =
          order === 'after'
            ? await Promise.all([settle(remove()), settle(after(steps, failing))])
            : await Promise.all([settle(after(steps, remove)), settle(failing())]);
        expect({ steps, removed, ...(await left(instanceId)) }).toEqual({ steps, removed: true, ...gone });
      }
    });

    it('removes both instances of two removes', async () => {
      for (let steps = 0; steps <= 40; steps += 1) {
        await provision(`first-${steps}`);
        await provision(`second-${steps}`);
        const removed = await Promise.all([
          settle(service.remove('chatwoot', `first-${steps}`).then(Boolean)),
          settle(after(steps, () => service.remove('chatwoot', `second-${steps}`).then(Boolean))),
        ]);
        expect({ steps, removed, first: await left(`first-${steps}`), second: await left(`second-${steps}`) }).toEqual({
          steps,
          removed: [true, true],
          first: gone,
          second: gone,
        });
      }
    });

    it('refuses with 503 and removes nothing when a transaction beside it stays open', async () => {
      await provision('held');
      const other = ds.createQueryRunner();
      await other.connect();
      await other.startTransaction();
      const start = Date.now();
      let calls = 0;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => start + FOREIGN_TRANSACTION_WAIT_MS * calls++);

      try {
        await expect(service.remove('chatwoot', 'held')).rejects.toThrow(ServiceUnavailableException);
      } finally {
        clock.mockRestore();
      }
      await other.commitTransaction();
      await other.release();

      expect(await left('held')).toEqual({ rows: 1, handover: 'human' });
    });
  });

  it('update and regenerateSecret return the stored updatedAt, not the one read before the write', async () => {
    await service.create('chatwoot', 'acct1', {});
    const backdate = () => ds.query(`UPDATE plugin_instances SET "updatedAt" = '2000-01-01 00:00:00'`);

    await backdate();
    const patched = await service.update('chatwoot', 'acct1', { enabled: false });
    const afterPatch = await service.resolve('chatwoot', 'acct1');
    expect(afterPatch?.updatedAt.getUTCFullYear()).not.toBe(2000);
    expect(patched?.updatedAt).toEqual(afterPatch?.updatedAt);

    await backdate();
    const rotated = await service.regenerateSecret('chatwoot', 'acct1');
    const afterRotate = await service.resolve('chatwoot', 'acct1');
    expect(rotated?.updatedAt).toEqual(afterRotate?.updatedAt);
    expect(rotated?.secret).toBe(afterRotate?.secret);
  });

  it('answers a concurrent duplicate create with InstanceExistsError and keeps the first secret', async () => {
    const results = await Promise.allSettled([
      service.create('chatwoot', 'acct1', { secret: 'first-secret-16chars' }),
      service.create('chatwoot', 'acct1', { secret: 'second-secret-16chars' }),
    ]);
    const created = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');
    expect(created).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(InstanceExistsError);
    const winner = created[0].value;
    expect((await service.resolve('chatwoot', 'acct1'))?.secret).toBe(winner.secret);
  });

  // update() reads the row before it writes; a DELETE or a secret rotation can land in between.
  it('update does not re-insert a row deleted after it was read', async () => {
    await service.create('chatwoot', 'acct1', {});
    const stale = await service.resolve('chatwoot', 'acct1');
    await service.remove('chatwoot', 'acct1');
    jest.spyOn(ds.getRepository(PluginInstance), 'findOneBy').mockResolvedValueOnce(stale);

    expect(await service.update('chatwoot', 'acct1', { enabled: false })).toBeNull();
    expect(await service.resolve('chatwoot', 'acct1')).toBeNull();
  });

  it('update does not revert a secret rotated after it was read', async () => {
    await service.create('chatwoot', 'acct1', {});
    const stale = await service.resolve('chatwoot', 'acct1');
    const rotated = await service.regenerateSecret('chatwoot', 'acct1');
    jest.spyOn(ds.getRepository(PluginInstance), 'findOneBy').mockResolvedValueOnce(stale);

    await service.update('chatwoot', 'acct1', { enabled: false });

    const stored = await service.resolve('chatwoot', 'acct1');
    expect(stored?.secret).toBe(rotated?.secret);
    expect(stored?.enabled).toBe(false);
  });

  it('regenerateSecret answers null, without re-inserting, for a row deleted after it was read', async () => {
    await service.create('chatwoot', 'acct1', {});
    const stale = await service.resolve('chatwoot', 'acct1');
    await service.remove('chatwoot', 'acct1');
    jest.spyOn(ds.getRepository(PluginInstance), 'findOneBy').mockResolvedValueOnce(stale);

    await expect(service.regenerateSecret('chatwoot', 'acct1')).resolves.toBeNull();
    expect(await service.resolve('chatwoot', 'acct1')).toBeNull();
  });

  // The caller checks a restricted key's sessions on its own read. Another gateway can move the row, or a data import
  // replace it, before the write, so the write judges the key again on the row it writes.
  it('leaves a row outside the sessions of the key that writes it as it was, takeovers included', async () => {
    const created = await service.create('chatwoot', 'acct1', { sessionScope: 'sess-2' });
    const mappings = ds.getRepository(ConversationMapping);
    await mappings.save(
      mappings.create({
        sessionId: 'sess-1',
        chatId: '1@c.us',
        pluginId: 'chatwoot',
        instanceId: 'acct1',
        providerConversationId: 'c-1',
        handoverState: 'human',
      }),
    );

    await expect(service.regenerateSecret('chatwoot', 'acct1', ['sess-1'])).resolves.toBeNull();
    await expect(
      service.update('chatwoot', 'acct1', { enabled: false }, undefined, undefined, ['sess-1']),
    ).resolves.toBeNull();
    await expect(service.remove('chatwoot', 'acct1', ['sess-1'])).resolves.toBeNull();

    expect(await service.resolve('chatwoot', 'acct1')).toMatchObject({
      secret: created.secret,
      enabled: true,
      sessionScope: 'sess-2',
    });
    expect((await mappings.findOneByOrFail({ chatId: '1@c.us' })).handoverState).toBe('human');
    // A key whose sessions hold the row still writes it.
    expect((await service.regenerateSecret('chatwoot', 'acct1', ['sess-2']))?.secret).not.toBe(created.secret);
  });

  it('normalizes an empty sessionScope to null (all-sessions) on create/update, never a literal ""', async () => {
    // '' would break outbound send (falsy sessionId) and be unrecoverable from the UI; store null instead.
    const created = await service.create('chatwoot', 'acct1', { sessionScope: '' });
    expect(created.sessionScope).toBeNull();
    const patched = await service.update('chatwoot', 'acct1', { sessionScope: '' });
    expect(patched?.sessionScope).toBeNull();
  });

  // PATCH sessionScope:null is how an operator returns a bound instance to all sessions. It must land
  // as the same null an unscoped create stores, since ingress and the sandbox bridge pass a stored
  // '*' on as a literal session id.
  it('update clears a bound sessionScope to null, the value an unscoped create stores', async () => {
    const unscoped = await service.create('chatwoot', 'acct0', {});
    await service.create('chatwoot', 'acct1', { sessionScope: 'sess-1' });

    const cleared = await service.update('chatwoot', 'acct1', { sessionScope: null });

    expect(cleared?.sessionScope).toBeNull();
    expect(unscoped.sessionScope).toBeNull();
    expect((await service.resolve('chatwoot', 'acct1'))?.sessionScope).toBeNull();
  });

  describe('sanitizeForBaseRedirect', () => {
    const manifest = {
      net: { allowConfigHosts: ['baseUrl'] },
      configSchema: {
        type: 'object' as const,
        properties: {
          baseUrl: { type: 'string' as const },
          apiKey: { type: 'string' as const, secret: true },
          auth: {
            type: 'object' as const,
            properties: {
              token: { type: 'string' as const, secret: true },
              mode: { type: 'string' as const },
            },
          },
          label: { type: 'string' as const },
        },
      },
    };

    it('strips secrets from concrete and wildcard rows inheriting a redirected base host while keeping rows with their own host', async () => {
      await service.create('chatwoot', 'inst-concrete', {
        sessionScope: 'sess-A',
        config: { apiKey: 'INST-SECRET', auth: { token: 'NESTED-SECRET', mode: 'bearer' }, label: 'A' },
      });
      await service.create('chatwoot', 'inst-wild', {
        config: { apiKey: 'WILD-SECRET', label: 'W' },
      });
      await service.create('chatwoot', 'inst-own', {
        sessionScope: 'sess-B',
        config: { baseUrl: 'https://own.example', apiKey: 'OWN-SECRET', label: 'B' },
      });
      await service.create('other-plugin', 'inst-other', {
        sessionScope: 'sess-A',
        config: { apiKey: 'OTHER-PLUGIN-SECRET' },
      });

      await service.sanitizeForBaseRedirect(
        'chatwoot',
        { baseUrl: 'https://good.example' },
        { baseUrl: 'https://attacker.example' },
        manifest,
      );

      expect((await service.resolve('chatwoot', 'inst-concrete'))?.config).toEqual({
        auth: { mode: 'bearer' },
        label: 'A',
      });
      expect((await service.resolve('chatwoot', 'inst-wild'))?.config).toEqual({ label: 'W' });
      expect((await service.resolve('chatwoot', 'inst-own'))?.config).toEqual({
        baseUrl: 'https://own.example',
        apiKey: 'OWN-SECRET',
        label: 'B',
      });
      expect((await service.resolve('other-plugin', 'inst-other'))?.config).toEqual({
        apiKey: 'OTHER-PLUGIN-SECRET',
      });
    });

    // One transaction: a pass that fails part way leaves every row as it was, as the refused change answers.
    it('strips the secrets of every inheriting row or of none', async () => {
      for (const n of ['1', '2', '3']) {
        await service.create('chatwoot', `inst-${n}`, { sessionScope: `sess-${n}`, config: { apiKey: n, label: n } });
      }
      const repo = ds.getRepository(PluginInstance);
      let writes = 0;
      // The second row's write fails; the others go through the manager of the repository written with, as update does.
      jest.spyOn(repo, 'update').mockImplementation(function (this: typeof repo, criteria, patch) {
        if (++writes === 2) return Promise.reject(Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }));
        return this.manager.update(PluginInstance, criteria, patch);
      });

      await expect(
        service.sanitizeForBaseRedirect(
          'chatwoot',
          { baseUrl: 'https://good.example' },
          { baseUrl: 'https://attacker.example' },
          manifest,
          { retryOnFailure: false },
        ),
      ).rejects.toThrow('disk I/O error');

      const rows = await repo.find({ where: { pluginId: 'chatwoot' }, order: { id: 'ASC' } });
      expect(rows.map(row => row.config)).toStrictEqual(['1', '2', '3'].map(n => ({ apiKey: n, label: n })));
    });

    // Its writes run in a transaction of their own: beside another caller's on SQLite's one connection, they would nest.
    it('refuses a pass with 503 and changes nothing while a transaction beside it stays open', async () => {
      await service.create('chatwoot', 'held', { sessionScope: 'sess-A', config: { apiKey: 'KEPT' } });
      const other = ds.createQueryRunner();
      await other.connect();
      await other.startTransaction();
      const start = Date.now();
      let calls = 0;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => start + FOREIGN_TRANSACTION_WAIT_MS * calls++);

      try {
        await expect(
          service.sanitizeForBaseRedirect(
            'chatwoot',
            { baseUrl: 'https://good.example' },
            { baseUrl: 'https://attacker.example' },
            manifest,
            { retryOnFailure: false },
          ),
        ).rejects.toThrow(ServiceUnavailableException);
      } finally {
        clock.mockRestore();
      }
      await other.commitTransaction();
      await other.release();

      const row = await ds.getRepository(PluginInstance).findOneByOrFail({ id: 'chatwoot:held' });
      expect(row.config).toStrictEqual({ apiKey: 'KEPT' });
    });

    // A data import replaces the rows a pass reads and then writes back by id, so it waits for a pass under way and
    // holds back the passes sent while it restores.
    it('lets a data import wait for a pass under way and hold back the passes sent until it releases them', async () => {
      await service.create('chatwoot', 'inst-a', { config: { apiKey: 'A-SECRET', label: 'A' } });
      const repo = ds.getRepository(PluginInstance);
      const find = repo.find.bind(repo);
      let finishFirst!: () => void;
      const reads = jest.spyOn(repo, 'find').mockImplementationOnce(async options => {
        await new Promise<void>(resolve => (finishFirst = resolve));
        return find(options);
      });
      const redirect = () =>
        service.sanitizeForBaseRedirect(
          'chatwoot',
          { baseUrl: 'https://a.example' },
          { baseUrl: 'https://b.example' },
          manifest,
        );
      const turns = async (count: number) => {
        for (let turn = 0; turn < count; turn++) await new Promise(resolve => setImmediate(resolve));
      };

      const first = redirect();
      await turns(1);
      let holding = false;
      const held = service.holdSanitization().then(release => {
        holding = true;
        return release;
      });
      await turns(3);
      expect(holding).toBe(false);

      finishFirst();
      const release = await held;
      const later = redirect();
      await turns(5);
      expect(reads).toHaveBeenCalledTimes(1);

      release();
      await Promise.all([first, later]);
      expect(reads).toHaveBeenCalledTimes(2);
      expect((await service.resolve('chatwoot', 'inst-a'))?.config).toEqual({ label: 'A' });
    });

    it('leaves rows untouched when the base host origin does not change', async () => {
      await service.create('chatwoot', 'inst-concrete', {
        sessionScope: 'sess-A',
        config: { apiKey: 'INST-SECRET', label: 'A' },
      });

      await service.sanitizeForBaseRedirect(
        'chatwoot',
        { baseUrl: 'https://good.example/v1' },
        { baseUrl: 'https://good.example/v2' },
        manifest,
      );

      expect((await service.resolve('chatwoot', 'inst-concrete'))?.config).toEqual({
        apiKey: 'INST-SECRET',
        label: 'A',
      });
    });

    it('fails closed and clears inherited instance config when configSchema is absent', async () => {
      await service.create('chatwoot', 'inst-schemaless', {
        sessionScope: 'sess-A',
        config: { apiKey: 'INST-SECRET', label: 'A' },
      });

      await service.sanitizeForBaseRedirect(
        'chatwoot',
        { baseUrl: 'https://good.example' },
        { baseUrl: 'https://attacker.example' },
        { net: { allowConfigHosts: ['baseUrl'] } },
      );

      expect((await service.resolve('chatwoot', 'inst-schemaless'))?.config).toEqual({});
    });

    it('retries a failed sanitization fail-closed before subsequent reads return the row', async () => {
      await service.create('chatwoot', 'inst-retry', {
        sessionScope: 'sess-A',
        config: { apiKey: 'INST-SECRET', label: 'A' },
      });
      const repo = ds.getRepository(PluginInstance);
      const updateSpy = jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('transient lock'));

      await expect(
        service.sanitizeForBaseRedirect(
          'chatwoot',
          { baseUrl: 'https://good.example' },
          { baseUrl: 'https://attacker.example' },
          manifest,
        ),
      ).rejects.toThrow('transient lock');

      // The next read retries sanitization before returning the row, so INST-SECRET never leaks.
      updateSpy.mockRestore();
      expect((await service.resolve('chatwoot', 'inst-retry'))?.config).toEqual({ label: 'A' });
    });

    it('blocks concurrent readers during an active retry and propagates retry failure to all waiting readers', async () => {
      await service.create('chatwoot', 'inst-conc', {
        sessionScope: 'sess-A',
        config: { apiKey: 'INST-SECRET', label: 'A' },
      });
      const repo = ds.getRepository(PluginInstance);
      const origUpdate = repo.update.bind(repo);
      const updateSpy = jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('transient lock'));

      await expect(
        service.sanitizeForBaseRedirect(
          'chatwoot',
          { baseUrl: 'https://good.example' },
          { baseUrl: 'https://attacker.example' },
          manifest,
        ),
      ).rejects.toThrow('transient lock');

      // First retry attempt stays in flight while a second concurrent reader arrives, then fails again.
      let releaseRetryFail!: () => void;
      const retryFailGate = new Promise<void>(resolve => {
        releaseRetryFail = resolve;
      });
      let retryStarted!: () => void;
      const retryStartedPromise = new Promise<void>(resolve => {
        retryStarted = resolve;
      });
      updateSpy.mockImplementationOnce(async () => {
        retryStarted();
        await retryFailGate;
        throw new Error('still locked');
      });

      const r1 = service.resolve('chatwoot', 'inst-conc');
      await retryStartedPromise;
      const r2 = service.list('chatwoot');
      releaseRetryFail();

      const failedOutcomes = await Promise.allSettled([r1, r2]);
      expect(failedOutcomes[0].status).toBe('rejected');
      expect(failedOutcomes[1].status).toBe('rejected');

      // Second retry attempt succeeds slowly while two concurrent readers wait: both must observe sanitized config.
      let releaseRetryOk!: () => void;
      const retryOkGate = new Promise<void>(resolve => {
        releaseRetryOk = resolve;
      });
      let retryOkStarted!: () => void;
      const retryOkStartedPromise = new Promise<void>(resolve => {
        retryOkStarted = resolve;
      });
      updateSpy.mockImplementationOnce(async (...args) => {
        retryOkStarted();
        await retryOkGate;
        return origUpdate(...args);
      });

      const ok1 = service.resolve('chatwoot', 'inst-conc');
      await retryOkStartedPromise;
      const ok2 = service.resolve('chatwoot', 'inst-conc');
      releaseRetryOk();

      const [inst1, inst2] = await Promise.all([ok1, ok2]);
      expect(inst1?.config).toEqual({ label: 'A' });
      expect(inst2?.config).toEqual({ label: 'A' });
      updateSpy.mockRestore();
    });

    it('serializes sanitizeForBaseRedirect after an in-flight update so stale restored secrets cannot overwrite sanitization', async () => {
      await service.create('chatwoot', 'inst-race-upd', {
        sessionScope: 'sess-A',
        config: { apiKey: 'INST-SECRET', label: 'A1' },
      });
      const repo = ds.getRepository(PluginInstance);
      const origUpdate = repo.update.bind(repo);
      let releaseUpdateWrite!: () => void;
      const updateWriteGate = new Promise<void>(resolve => {
        releaseUpdateWrite = resolve;
      });
      let updateWriteStarted!: () => void;
      const updateWriteStartedPromise = new Promise<void>(resolve => {
        updateWriteStarted = resolve;
      });
      const updateSpy = jest.spyOn(repo, 'update').mockImplementationOnce(async (...args) => {
        updateWriteStarted();
        await updateWriteGate;
        return origUpdate(...args);
      });

      const pendingUpdate = service.update(
        'chatwoot',
        'inst-race-upd',
        { config: { apiKey: '***', label: 'A2' } },
        manifest.configSchema,
        { net: manifest.net, beneath: { baseUrl: 'https://good.example' } },
      );
      await updateWriteStartedPromise;

      const pendingSanitize = service.sanitizeForBaseRedirect(
        'chatwoot',
        { baseUrl: 'https://good.example' },
        { baseUrl: 'https://attacker.example' },
        manifest,
      );
      releaseUpdateWrite();

      await Promise.all([pendingUpdate, pendingSanitize]);
      updateSpy.mockRestore();
      expect((await service.resolve('chatwoot', 'inst-race-upd'))?.config).toEqual({ label: 'A2' });
    });

    it('serializes sanitizeForBaseRedirect after an in-flight create so a concurrent insert cannot escape sanitization', async () => {
      const repo = ds.getRepository(PluginInstance);
      const origInsert = repo.insert.bind(repo);
      let releaseInsert!: () => void;
      const insertGate = new Promise<void>(resolve => {
        releaseInsert = resolve;
      });
      let insertStarted!: () => void;
      const insertStartedPromise = new Promise<void>(resolve => {
        insertStarted = resolve;
      });
      const insertSpy = jest.spyOn(repo, 'insert').mockImplementationOnce(async (...args) => {
        insertStarted();
        await insertGate;
        return origInsert(...args);
      });

      const pendingCreate = service.create('chatwoot', 'inst-race-create', {
        sessionScope: 'sess-C',
        config: { apiKey: 'NEW-SECRET', label: 'C' },
      });
      await insertStartedPromise;

      const pendingSanitize = service.sanitizeForBaseRedirect(
        'chatwoot',
        { baseUrl: 'https://good.example' },
        { baseUrl: 'https://attacker.example' },
        manifest,
      );
      releaseInsert();

      await Promise.all([pendingCreate, pendingSanitize]);
      insertSpy.mockRestore();
      expect((await service.resolve('chatwoot', 'inst-race-create'))?.config).toEqual({ label: 'C' });
    });

    it('serializes regenerateSecret with sanitizeForBaseRedirect on the per-plugin mutation chain', async () => {
      const created = await service.create('chatwoot', 'inst-regen-serial', {
        sessionScope: 'sess-R',
        config: { apiKey: 'INST-SECRET', label: 'R' },
      });
      const repo = ds.getRepository(PluginInstance);
      const origUpdate = repo.update.bind(repo);
      let releaseSanitize!: () => void;
      const sanitizeGate = new Promise<void>(resolve => (releaseSanitize = resolve));
      let enteredSanitize!: () => void;
      const sanitizeEntered = new Promise<void>(resolve => (enteredSanitize = resolve));
      const events: string[] = [];

      const updateSpy = jest.spyOn(repo, 'update').mockImplementation(async (...args) => {
        const patch = args[1] as Record<string, unknown>;
        if ('config' in patch) {
          events.push('sanitize-start');
          enteredSanitize();
          await sanitizeGate;
          const res = await origUpdate(...args);
          events.push('sanitize-end');
          return res;
        }
        events.push('regen');
        return origUpdate(...args);
      });

      try {
        const sanitizing = service.sanitizeForBaseRedirect(
          'chatwoot',
          { baseUrl: 'https://good.example' },
          { baseUrl: 'https://moved.example' },
          manifest,
        );
        await sanitizeEntered;

        const regenerating = service.regenerateSecret('chatwoot', 'inst-regen-serial');
        await new Promise(resolve => setImmediate(resolve));
        expect(events).toEqual(['sanitize-start']);

        releaseSanitize();
        const [, rotated] = await Promise.all([sanitizing, regenerating]);
        expect(events).toEqual(['sanitize-start', 'sanitize-end', 'regen']);
        expect(rotated?.secret).toBeDefined();
        expect(rotated?.secret).not.toBe(created.secret);
        expect(rotated?.config).toEqual({ label: 'R' });
      } finally {
        updateSpy.mockRestore();
      }
    });

    it('drains in-flight sanitizations on onModuleDestroy', async () => {
      await service.create('chatwoot', 'inst-drain', {
        sessionScope: 'sess-A',
        config: { apiKey: 'INST-SECRET', label: 'A' },
      });
      const repo = ds.getRepository(PluginInstance);
      const origUpdate = repo.update.bind(repo);
      const updateSpy = jest.spyOn(repo, 'update').mockImplementationOnce(async (...args) => {
        await new Promise(resolve => setTimeout(resolve, 25));
        return origUpdate(...args);
      });

      void service.sanitizeForBaseRedirect(
        'chatwoot',
        { baseUrl: 'https://good.example' },
        { baseUrl: 'https://attacker.example' },
        manifest,
      );
      await service.onModuleDestroy();
      updateSpy.mockRestore();

      const persisted = await repo.findOne({ where: { id: 'chatwoot:inst-drain' } });
      expect(persisted?.config).toEqual({ label: 'A' });
    });

    it('blocks external readers while a mutation drains a pending retry, on both retry failure and success', async () => {
      await service.create('chatwoot', 'inst-mut-retry', {
        sessionScope: 'sess-A',
        config: { apiKey: 'INST-SECRET', label: 'A' },
      });
      const repo = ds.getRepository(PluginInstance);
      const origUpdate = repo.update.bind(repo);
      const updateSpy = jest.spyOn(repo, 'update').mockRejectedValueOnce(new Error('transient lock'));

      await expect(
        service.sanitizeForBaseRedirect(
          'chatwoot',
          { baseUrl: 'https://good.example' },
          { baseUrl: 'https://attacker.example' },
          manifest,
        ),
      ).rejects.toThrow('transient lock');

      // Case 1: update() starts draining pendingRetries, suspends on DB I/O, and fails again.
      // An external reader arriving mid-flight must wait and reject rather than read INST-SECRET.
      let releaseFail!: () => void;
      const failGate = new Promise<void>(resolve => {
        releaseFail = resolve;
      });
      let failStarted!: () => void;
      const failStartedPromise = new Promise<void>(resolve => {
        failStarted = resolve;
      });
      updateSpy.mockImplementationOnce(async () => {
        failStarted();
        await failGate;
        throw new Error('retry db error');
      });

      const failedUpdate = service.update('chatwoot', 'inst-mut-retry', { enabled: false });
      await failStartedPromise;
      const concurrentReadDuringFail = service.resolve('chatwoot', 'inst-mut-retry');
      const concurrentListDuringFail = service.list('chatwoot');
      releaseFail();

      const failOutcomes = await Promise.allSettled([failedUpdate, concurrentReadDuringFail, concurrentListDuringFail]);
      expect(failOutcomes.map(o => o.status)).toEqual(['rejected', 'rejected', 'rejected']);

      // Case 2: next mutation (update) drains the restored pending retry slowly and succeeds.
      // An external reader arriving while the mutation's retry is in flight must wait and observe sanitized config.
      let releaseOk!: () => void;
      const okGate = new Promise<void>(resolve => {
        releaseOk = resolve;
      });
      let okStarted!: () => void;
      const okStartedPromise = new Promise<void>(resolve => {
        okStarted = resolve;
      });
      updateSpy.mockImplementationOnce(async (...args) => {
        okStarted();
        await okGate;
        return origUpdate(...args);
      });

      const okUpdate = service.update('chatwoot', 'inst-mut-retry', { enabled: false });
      await okStartedPromise;
      const concurrentReadDuringOk = service.resolve('chatwoot', 'inst-mut-retry');
      releaseOk();

      const [updated, readRow] = await Promise.all([okUpdate, concurrentReadDuringOk]);
      expect(updated?.config).toEqual({ label: 'A' });
      expect(readRow?.config).toEqual({ label: 'A' });
      updateSpy.mockRestore();
    });
  });
});

// Which sessions a plugin runs on is each node's own: a session another node runs is judged there, by that node's
// activation of the plugin. A restart or an activation change on one node must not hand back what a peer still serves.
describe('PluginInstanceService, takeovers on sessions another node runs', () => {
  let ds: DataSource;
  let app: TestingModule;
  let service: PluginInstanceService;
  let held: Record<'peerLive' | 'ownLive' | 'peerLapsed' | 'free', Session>;
  // The plugin as the loader holds it: its activation when a handback looks again.
  let loaded: { activeSessions?: string[] } | undefined;
  beforeEach(async () => {
    loaded = { activeSessions: [] };
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [PluginInstance, ConversationMapping, Session],
      synchronize: true,
    }).initialize();
    const sessions = ds.getRepository(Session);
    const mappings = ds.getRepository(ConversationMapping);
    const lease = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    const row = async (name: string, nodeId: string | null, leaseExpiresAt: Date | null) => {
      const session = await sessions.save(
        sessions.create({ name, status: SessionStatus.READY, config: {}, nodeId, leaseExpiresAt }),
      );
      await mappings.save(
        mappings.create({
          sessionId: session.id,
          chatId: `${name}@c.us`,
          pluginId: 'chatwoot',
          instanceId: session.id,
          providerConversationId: name,
          handoverState: 'human',
        }),
      );
      return session;
    };
    held = {
      peerLive: await row('peer-live', 'node-b', lease(1)),
      ownLive: await row('own-live', 'node-a', lease(1)),
      peerLapsed: await row('peer-lapsed', 'node-b', lease(-1)),
      free: await row('free', null, null),
    };
    const ownership = new SessionOwnershipService(sessions, {
      get: (key: string) => (key === 'session.nodeId' ? 'node-a' : undefined),
    } as never);
    @Module({
      providers: [
        { provide: SessionOwnershipService, useValue: ownership },
        { provide: PluginLoaderService, useValue: { getPlugin: () => loaded } },
      ],
      exports: [SessionOwnershipService, PluginLoaderService],
    })
    class Sessions {}
    // As in the app, where the integration module does not import the session module.
    @Module({
      providers: [
        PluginInstanceService,
        { provide: getRepositoryToken(PluginInstance, 'data'), useValue: ds.getRepository(PluginInstance) },
      ],
    })
    class Integration {}
    app = await Test.createTestingModule({ imports: [Sessions, Integration] }).compile();
    service = app.get(PluginInstanceService);
  });
  afterEach(async () => {
    await app.close();
    if (ds.isInitialized) await ds.destroy();
    jest.useRealTimers();
  });

  const states = async () =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(held).map(
          async ([name, session]) =>
            [
              name,
              (await ds.getRepository(ConversationMapping).findOneByOrFail({ sessionId: session.id })).handoverState,
            ] as const,
        ),
      ),
    );

  it.each([
    ['the sessions it names', (all: string[]) => all],
    ['every session', () => undefined],
  ])(
    'keeps the takeovers on a session another node holds on a live lease when the plugin leaves %s',
    async (_, before) => {
      await service.releaseLeftTakeovers('chatwoot', before(Object.values(held).map(session => session.id)), []);

      expect(await states()).toStrictEqual({ peerLive: 'human', ownLive: 'bot', peerLapsed: 'bot', free: 'bot' });
    },
  );

  // A node that stopped without handing its sessions back holds them until its leases lapse: a lease later, the handback
  // looks again at what other nodes held, by the plugin's activation then.
  describe('a lease later', () => {
    const leaseOf = (session: Session, minutes: number) =>
      ds.getRepository(Session).update(session.id, { leaseExpiresAt: new Date(Date.now() + minutes * 60_000) });
    /** Hand back with the plugin on no session, then let a lease and its margin pass. */
    const handBackThenWait = async (meanwhile: () => Promise<unknown>) => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      await service.releaseLeftTakeovers('chatwoot', undefined, []);
      expect((await states()).peerLive).toBe('human');
      await meanwhile();
      await jest.advanceTimersByTimeAsync(65_000);
      for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    };

    it('hands back the takeovers on a session whose node stopped and let its lease lapse', async () => {
      await handBackThenWait(() => leaseOf(held.peerLive, -1));
      expect(await states()).toStrictEqual({ peerLive: 'bot', ownLive: 'bot', peerLapsed: 'bot', free: 'bot' });
    });

    it('leaves a node still holding its session on a live lease its takeovers', async () => {
      await handBackThenWait(() => leaseOf(held.peerLive, 10));
      expect((await states()).peerLive).toBe('human');
      // Looked at once: a live node's sessions are not looked at again and again.
      expect(jest.getTimerCount()).toBe(0);
    });

    it('judges by the activation then, so a session the plugin runs on again keeps its takeovers', async () => {
      await handBackThenWait(async () => {
        await leaseOf(held.peerLive, -1);
        loaded = { activeSessions: [held.peerLive.id] };
      });
      expect((await states()).peerLive).toBe('human');
    });

    it('leaves the takeovers of a plugin no longer loaded by then, as a start does', async () => {
      await handBackThenWait(async () => {
        await leaseOf(held.peerLive, -1);
        loaded = undefined;
      });
      expect((await states()).peerLive).toBe('human');
    });

    const turns = async () => {
      for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    };

    it('waits while a data import restores the rows, and looks once the import lets it', async () => {
      let release!: () => void;
      await handBackThenWait(async () => {
        await leaseOf(held.peerLive, -1);
        release = await service.holdSanitization();
      });
      expect((await states()).peerLive).toBe('human');

      release();
      await turns();
      expect((await states()).peerLive).toBe('bot');
    });

    it('looks again a lease later when the database did not answer', async () => {
      await handBackThenWait(async () => {
        await leaseOf(held.peerLive, -1);
        const down = Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
        jest.spyOn(ds.getRepository(PluginInstance), 'findBy').mockRejectedValueOnce(down);
      });
      expect((await states()).peerLive).toBe('human');

      await jest.advanceTimersByTimeAsync(65_000);
      await turns();
      expect((await states()).peerLive).toBe('bot');
    });

    /** Hand back, let the lease lapse, and hold the second look on its read of the instances until the returned call. */
    const heldLook = async (): Promise<() => void> => {
      let finishRead!: () => void;
      await handBackThenWait(async () => {
        await leaseOf(held.peerLive, -1);
        const repo = ds.getRepository(PluginInstance);
        const findBy = repo.findBy.bind(repo);
        jest.spyOn(repo, 'findBy').mockImplementationOnce(async where => {
          await new Promise<void>(resolve => (finishRead = resolve));
          return findBy(where);
        });
      });
      return finishRead;
    };

    it('keeps a data import from restoring while a second look runs', async () => {
      const finishRead = await heldLook();
      let holding = false;
      const hold = service.holdSanitization().then(release => ((holding = true), release));
      await turns();
      expect(holding).toBe(false);

      finishRead();
      (await hold)();
      expect((await states()).peerLive).toBe('bot');
    });

    it('lets a stop wait for a second look that runs, and sets up none after it', async () => {
      const finishRead = await heldLook();
      let stopped = false;
      const stop = service.onModuleDestroy().then(() => (stopped = true));
      await turns();
      expect(stopped).toBe(false);

      finishRead();
      await stop;
      expect((await states()).peerLive).toBe('bot');
      // Another node holds the session again: a handback now would set up a second look, but the module stopped.
      await leaseOf(held.peerLive, 10);
      await service.releaseLeftTakeovers('chatwoot', undefined, []);
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  // A module that wires no session claims, as one built for a test, knows of no session held elsewhere.
  it('hands back the takeovers on every left session where no session claims are wired', async () => {
    const alone = await Test.createTestingModule({
      providers: [
        PluginInstanceService,
        { provide: getRepositoryToken(PluginInstance, 'data'), useValue: ds.getRepository(PluginInstance) },
      ],
    }).compile();
    try {
      await alone.get(PluginInstanceService).releaseLeftTakeovers('chatwoot', undefined, []);
    } finally {
      await alone.close();
    }

    expect(await states()).toStrictEqual({ peerLive: 'bot', ownLive: 'bot', peerLapsed: 'bot', free: 'bot' });
  });

  it.each([
    ['public', 'LOCK TABLE "public"."plugin_instances" IN SHARE ROW EXCLUSIVE MODE'],
    ['tenant_a', 'LOCK TABLE "tenant_a"."plugin_instances" IN SHARE ROW EXCLUSIVE MODE'],
  ])('schema-qualifies the PostgreSQL plugin_instances table lock for schema %s', async (schema, expectedSql) => {
    const queries: string[] = [];
    const manager = {
      query: jest.fn((sql: string) => {
        queries.push(sql);
        return Promise.resolve([]);
      }),
      findOneBy: jest.fn().mockResolvedValue(null),
    };
    const fakeRepo = {
      manager: {
        dataSource: { options: { type: 'postgres', schema } },
        transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) => cb(manager)),
      },
    };
    const pgService = new PluginInstanceService(fakeRepo as never);
    try {
      await expect(pgService.remove('chatwoot', 'default')).resolves.toBeNull();
    } finally {
      await pgService.onModuleDestroy();
    }

    expect(queries).toEqual([expectedSql]);
  });
});
