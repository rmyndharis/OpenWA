/* istanbul ignore file: PG-gated, only runs under DATABASE_TYPE=postgres (test-postgres CI job);
   skipped in the default test job, so its lines would be unread and skew the global coverage gate. */
import 'reflect-metadata';
import { AsyncResource } from 'async_hooks';
import { randomBytes, randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { DataSource, LessThan, type EntityTarget, type ObjectLiteral } from 'typeorm';
import { InfraDataController } from './infra-data.controller';
import { InfraDataService, type InfraExportDataResult } from './infra-data.service';
import { readExport } from '../../../test/helpers/read-export';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Webhook } from '../webhook/entities/webhook.entity';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { persistHistoryMessages } from '../session/message-history-projector';
import { pruneInBatches } from '../../common/utils/batched-prune';
import { HeldWriteError } from '../../common/utils/recovery-queue';
import { MessageBatch } from '../message/entities/message-batch.entity';
import { MessageBatchResult } from '../message/entities/message-batch-result.entity';
import { Template } from '../template/entities/template.entity';
import { BaileysStoredMessage } from '../../engine/adapters/baileys-stored-message.entity';
import { LidMapping } from '../../engine/identity/lid-mapping.entity';
import { ChatState } from '../../engine/adapters/baileys-chat-state.entity';
import { ChatStateStoreService } from '../../engine/adapters/baileys-chat-state-store.service';
import { PluginInstance } from '../integration/entities/plugin-instance.entity';
import { ConversationMapping } from '../integration/entities/conversation-mapping.entity';
import { IngressEvent } from '../integration/entities/ingress-event.entity';
import { WebhookDeliveryFailure } from '../webhook/entities/webhook-delivery-failure.entity';
import { WebhookOutboxEvent } from '../webhook/entities/webhook-outbox-event.entity';
import { IntegrationDeliveryFailure } from '../integration/entities/integration-delivery-failure.entity';
import { StatusUpdate } from '../status-store/entities/status-update.entity';
import { SendIdempotencyKey } from '../message/entities/send-idempotency-key.entity';
import { AutomationRule } from '../automation/entities/automation-rule.entity';
import { PacingChatSpelling } from '../message/entities/pacing-chat-spelling.entity';
import { postgresUtcExtra } from '../../database/postgres-utc';
import { holdRestoreLock, isRestoreRunning, shareRestoreLock } from '../../database/postgres-restore-lock';
import { captureSessionWrites } from '../../common/utils/session-write-scope';
import { ScopeBindingService } from '../integration/scope-binding.service';
import { PluginInstanceService } from '../integration/plugin-instance.service';
import { IntegrationInstanceController } from '../integration/integration-instance.controller';
import type { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import type { ApiKey } from '../auth/entities/api-key.entity';

/**
 * The replace-all import trims send_idempotency_keys with a statement that compares the claim's
 * varchar sessionId with sessions.id, a uuid on PostgreSQL. The comparison only holds because the
 * statement casts, and the cast is invisible on SQLite, where both are text: without it every import
 * on PostgreSQL answers imported:false with a warning about idempotency claims.
 */
const describePostgres = process.env.DATABASE_TYPE === 'postgres' ? describe : describe.skip;

// Each test exports and restores on a real PostgreSQL, which takes as long as the machine is busy.
jest.setTimeout(30_000);

describePostgres('InfraDataController.importData (postgres)', () => {
  const schema = `infra_import_${process.pid}_${randomBytes(4).toString('hex')}`;
  let admin: DataSource;
  /** How many statements wait for a lock now. */
  const lockWaits = async (): Promise<number> =>
    (await admin.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'`)).length;
  const messageRow = (waMessageId: string) => ({
    sessionId: 's',
    waMessageId,
    chatId: 'c',
    from: 'c',
    to: 'me',
    body: '',
    direction: MessageDirection.INCOMING,
  });
  let ds: DataSource;
  let controller: InfraDataController;

  beforeAll(async () => {
    const options = {
      type: 'postgres' as const,
      host: process.env.DATABASE_HOST || 'localhost',
      port: Number(process.env.DATABASE_PORT || 5432),
      username: process.env.DATABASE_USERNAME || 'openwa',
      password: process.env.DATABASE_PASSWORD || 'openwa',
      database: process.env.DATABASE_NAME || 'openwa',
    };
    admin = await new DataSource(options).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    ds = await new DataSource({
      ...options,
      schema,
      extra: { ...postgresUtcExtra(), options: `-c search_path=${schema},public` },
      // The full data-connection entity set: exportData validates its table registry against it.
      entities: [
        Session,
        Webhook,
        Message,
        MessageBatch,
        MessageBatchResult,
        Template,
        BaileysStoredMessage,
        LidMapping,
        ChatState,
        PluginInstance,
        ConversationMapping,
        IngressEvent,
        WebhookDeliveryFailure,
        WebhookOutboxEvent,
        IntegrationDeliveryFailure,
        StatusUpdate,
        AutomationRule,
        PacingChatSpelling,
        SendIdempotencyKey,
      ],
      synchronize: true,
    }).initialize();
    const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
    controller = new InfraDataController(new InfraDataService(cfg as never, ds, undefined, undefined, undefined));
  });

  afterAll(async () => {
    await ds?.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.destroy();
    }
  });

  it('drops the claims of a session the restore removes and keeps those of one it restores', async () => {
    const sessions = ds.getRepository(Session);
    const claims = ds.getRepository(SendIdempotencyKey);
    const [kept, removed] = [randomUUID(), randomUUID()];
    for (const id of [kept, removed]) {
      await sessions.save(
        sessions.create({
          id,
          name: `session-${id.slice(0, 8)}`,
          status: SessionStatus.READY,
          phone: null,
          pushName: null,
          config: {},
          proxyUrl: null,
          proxyType: null,
          connectedAt: null,
          lastActiveAt: null,
        }),
      );
      await claims.save(
        claims.create({
          sessionId: id,
          idempotencyKey: 'order-42',
          route: 'send-text',
          requestHash: 'h',
          state: 'completed',
          responseBody: { messageId: `sent-by-${id}` },
          expiresAt: new Date(Date.now() + 3_600_000),
        }),
      );
    }
    const dump = await controller.exportData().then(readExport);
    const onlyKept = {
      tables: {
        ...dump.tables,
        sessions: (dump.tables.sessions as unknown as Array<{ id: string }>).filter(row => row.id === kept),
      },
    };

    const result = await controller.importData(onlyKept as never);

    expect(result).toMatchObject({ imported: true });
    expect(result.warnings).toEqual([]);
    expect((await claims.find()).map(claim => claim.sessionId)).toEqual([kept]);
  });

  it('preserves reported mapping origin and restores legacy mappings as display data', async () => {
    const mappings = ds.getRepository(LidMapping);
    const updatedAt = new Date('2026-10-01T00:00:00Z');
    await mappings.insert([
      { lid: '111', phone: '628111', sessionId: null, isReported: true, updatedAt },
      { lid: '222', phone: '628222', sessionId: null, isReported: false, updatedAt },
      // Looked up while Baileys could answer with an unchecked pair: a restore does not bring it back.
      { lid: '333', phone: '628333', sessionId: null, isReported: false, updatedAt: new Date('2026-12-20T00:00:00Z') },
    ]);
    const dump = await controller.exportData().then(readExport);
    await expect(controller.importData(dump)).resolves.toMatchObject({ imported: true, warnings: [] });
    expect(await mappings.findOneBy({ lid: '111' })).toMatchObject({ isReported: true });
    expect(await mappings.findOneBy({ lid: '222' })).toMatchObject({ isReported: false });
    expect(await mappings.findOneBy({ lid: '333' })).toBeNull();
    const rows = (dump.tables as unknown as { lidMappings: { isReported?: boolean | number }[] }).lidMappings;
    for (const row of rows) delete row.isReported;
    await expect(controller.importData(dump)).resolves.toMatchObject({ imported: true, warnings: [] });
    expect(await mappings.findOneBy({ lid: '111' })).toMatchObject({ phone: '628111', isReported: false });
  });

  // A bigint column the export reads back as a string.
  it('restores the deletion mark and floor of a chat state', async () => {
    const states = ds.getRepository(ChatState);
    await states.insert([
      { sessionId: 's1', chatId: '628111@s.whatsapp.net', deletedAt: 1790000000000 },
      { sessionId: 's1', chatId: '628222@s.whatsapp.net', deletionFloor: 1790000000500 },
    ]);
    const dump = await controller.exportData().then(readExport);
    await expect(controller.importData(dump)).resolves.toMatchObject({ imported: true, warnings: [] });
    expect(await states.findOneBy({ chatId: '628111@s.whatsapp.net' })).toMatchObject({ deletedAt: 1790000000000 });
    expect(await states.findOneBy({ chatId: '628222@s.whatsapp.net' })).toMatchObject({
      deletedAt: null,
      deletionFloor: 1790000000500,
    });
  });

  it('restores what a chat holds unread, on its own and beside a state', async () => {
    const repo = ds.getRepository(ChatState);
    const states = new ChatStateStoreService(repo);
    states.rememberUnread('counts', '628111@s.whatsapp.net', 4);
    states.rememberUnread('counts', '120363@g.us', -3);
    await states.remember('counts', '120363@g.us', { pinned: true });
    await states.flushUnread('counts');
    const dump = await controller.exportData().then(readExport);
    await expect(controller.importData(dump)).resolves.toMatchObject({ imported: true, warnings: [] });

    const restored = new ChatStateStoreService(repo);
    await restored.refreshSession('counts');
    expect(restored.chatIds('counts')).toEqual(['120363@g.us']);
    expect((await restored.unreadCounts('counts')).sort((a, b) => a.unreadCount - b.unreadCount)).toEqual([
      { chatId: '120363@g.us', unreadCount: -3 },
      { chatId: '628111@s.whatsapp.net', unreadCount: 4 },
    ]);
  });

  // The runtime pool cancels a statement that outlives statement_timeout (30 s by default), and the
  // clears of a replace-all import scale with the live tables, not with the archive. A slow trigger on
  // messages stands in for a table that has grown large: with the pool's timeout lowered below it, the
  // import only completes when it lifts the timeout for its own transaction.
  it('completes a restore whose clears outlast the runtime statement timeout', async () => {
    const dump = await controller.exportData().then(readExport);
    const strict = await new DataSource({
      type: 'postgres',
      host: process.env.DATABASE_HOST || 'localhost',
      port: Number(process.env.DATABASE_PORT || 5432),
      username: process.env.DATABASE_USERNAME || 'openwa',
      password: process.env.DATABASE_PASSWORD || 'openwa',
      database: process.env.DATABASE_NAME || 'openwa',
      schema,
      extra: { ...postgresUtcExtra(), options: `-c search_path=${schema},public`, statement_timeout: 250 },
      entities: ds.options.entities,
      synchronize: false,
    }).initialize();
    try {
      const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
      const strictController = new InfraDataController(
        new InfraDataService(cfg as never, strict, undefined, undefined, undefined),
      );
      await admin.query(
        `CREATE FUNCTION "${schema}".slow_messages_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.6); RETURN NULL; END $$`,
      );
      await admin.query(
        `CREATE TRIGGER slow_messages_delete BEFORE DELETE ON "${schema}".messages FOR EACH STATEMENT EXECUTE FUNCTION "${schema}".slow_messages_delete()`,
      );
      // Guard the guard: the lowered timeout does cancel the slow clear outside the import's transaction.
      await expect(strict.query('DELETE FROM messages')).rejects.toThrow(/statement timeout/);

      await expect(strictController.importData(dump)).resolves.toMatchObject({ imported: true });
    } finally {
      try {
        await admin.query(`DROP TRIGGER IF EXISTS slow_messages_delete ON "${schema}".messages`);
        await admin.query(`DROP FUNCTION IF EXISTS "${schema}".slow_messages_delete()`);
      } finally {
        await strict.destroy();
      }
    }
  });

  // Before its transaction opens, the import waits for the writes still in flight for the sessions it
  // removes. A write that has yet to get a client from the pool needs the one the import would hold, so on a
  // pool of one the import must not take it until the wait is over.
  it.each([0, 10_000])(
    'waits out a write of a session it removes on a pool of one client (connection timeout %i ms)',
    async connectionTimeoutMillis => {
      const sessions = ds.getRepository(Session);
      const removed = randomUUID();
      await sessions.save(
        sessions.create({
          id: removed,
          name: `removed-${removed.slice(0, 8)}`,
          status: SessionStatus.READY,
          config: {},
        }),
      );
      const dump = await controller.exportData().then(readExport);
      const withoutRemoved = {
        tables: {
          ...dump.tables,
          sessions: (dump.tables.sessions as unknown as Array<{ id: string }>).filter(row => row.id !== removed),
        },
      };
      const applicationName = `${schema}_pool_of_one`;
      const single = await new DataSource({
        type: 'postgres',
        host: process.env.DATABASE_HOST || 'localhost',
        port: Number(process.env.DATABASE_PORT || 5432),
        username: process.env.DATABASE_USERNAME || 'openwa',
        password: process.env.DATABASE_PASSWORD || 'openwa',
        database: process.env.DATABASE_NAME || 'openwa',
        schema,
        extra: {
          ...postgresUtcExtra(),
          options: `-c search_path=${schema},public`,
          max: 1,
          connectionTimeoutMillis,
          application_name: applicationName,
        },
        entities: ds.options.entities,
        synchronize: false,
      }).initialize();
      let letGo: (() => void) | undefined;
      let scope: ReturnType<typeof captureSessionWrites> | undefined;
      let writing: Promise<void> | undefined;
      let importing: Promise<{ imported: boolean }> | undefined;
      let outcome: unknown;
      try {
        const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
        const service = new InfraDataService(cfg as never, single, undefined, undefined, undefined);
        // The write is let go once the import reads the sessions it removes, so it asks the pool for its client
        // after the import has begun.
        let reading!: () => void;
        const read = new Promise<void>(resolve => (reading = resolve));
        const go = new Promise<void>(resolve => (letGo = resolve));
        const realCreate = single.createQueryRunner.bind(single);
        jest.spyOn(single, 'createQueryRunner').mockImplementation((...args: Parameters<typeof realCreate>) => {
          const runner = realCreate(...args);
          const query = runner.query.bind(runner);
          runner.query = ((...queryArgs: Parameters<typeof query>) => {
            if (/^SELECT id FROM (?:"[^"]+"\.)?"?sessions"?/.test(queryArgs[0])) reading();
            return query(...queryArgs);
          }) as typeof runner.query;
          return runner;
        });
        scope = captureSessionWrites(single, removed);
        writing = scope.write(async () => {
          await go;
          await single
            .getRepository(Message)
            .insert({ sessionId: removed, chatId: '10000000001@c.us', from: 'me', to: '10000000001@c.us', body: 'm' });
        });

        importing = service.importData(withoutRemoved as never);
        await read;
        letGo?.();
        outcome = await Promise.race([
          importing.then(result => result.imported),
          new Promise(resolve => setTimeout(() => resolve('still waiting after 8 s'), 8_000)),
        ]);
        expect(outcome).toBe(true);
        await expect(writing).resolves.toBeUndefined();
        expect(await sessions.countBy({ id: removed })).toBe(0);
        expect(await ds.getRepository(Message).countBy({ sessionId: removed })).toBe(0);
      } finally {
        jest.restoreAllMocks();
        letGo?.();
        scope?.close();
        try {
          // Only when the import is stuck or aborted mid-run: cut its connection so the pool can close.
          if (outcome !== true) {
            await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [
              applicationName,
            ]);
          }
          const pending: Promise<unknown>[] = [];
          if (importing) pending.push(importing);
          if (writing) pending.push(writing);
          await Promise.allSettled(pending);
        } finally {
          await single.destroy();
        }
      }
    },
    30_000,
  );

  it('exports tables larger than one read through cursors, as they were when the export started', async () => {
    const sessions = ds.getRepository(Session);
    const sessionId = randomUUID();
    await sessions.save(
      sessions.create({
        id: sessionId,
        name: `session-${sessionId.slice(0, 8)}`,
        status: SessionStatus.DISCONNECTED,
        phone: null,
        pushName: null,
        config: {},
        proxyUrl: null,
        proxyType: null,
        connectedAt: null,
        lastActiveAt: null,
      }),
    );
    const messages = ds.getRepository(Message);
    const ids = Array.from({ length: 1300 }, () => randomUUID());
    for (let from = 0; from < ids.length; from += 500) {
      await messages.insert(
        ids.slice(from, from + 500).map((id, i) =>
          messages.create({
            id,
            sessionId,
            waMessageId: `WA-${id}`,
            chatId: 'c1@s.whatsapp.net',
            from: 'a@s.whatsapp.net',
            to: 'b@s.whatsapp.net',
            body: 'x'.repeat(200),
            type: 'text',
            direction: MessageDirection.INCOMING,
            timestamp: 1_700_000_000 + from + i,
            // Every other row carries a payload, which the budget below drops.
            metadata: ((from + i) % 2 ? { media: { mimetype: 'image/jpeg', data: 'QUJD' } } : null) as never,
            status: MessageStatus.DELIVERED,
          }),
        ) as never[],
      );
    }
    const mappings = ds.getRepository(LidMapping);
    const lids = Array.from({ length: 1300 }, (_, i) => `${sessionId.slice(0, 8)}${i}`);
    for (let from = 0; from < lids.length; from += 500) {
      await mappings.insert(lids.slice(from, from + 500).map(lid => mappings.create({ lid, phone: null, sessionId })));
    }
    const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
    const previous = process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES;
    process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES = '0';
    let document: string;
    try {
      const pieces = new InfraDataService(cfg as never, ds).exportData();
      const first = await pieces.next();
      // Committed while the snapshot is held and most of the table is still unread.
      await messages.delete({ sessionId });
      document = String(first.value);
      for await (const piece of pieces) document += piece;
    } finally {
      if (previous === undefined) delete process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES;
      else process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES = previous;
    }

    const dump = JSON.parse(document) as InfraExportDataResult;
    const exported = dump.tables.messages.filter(row => row.sessionId === sessionId);
    expect(exported.map(row => row.id)).toEqual(ids);
    expect(
      exported.filter(row => typeof row.metadata === 'string' && row.metadata.includes('"omitted":true')),
    ).toHaveLength(650);
    expect(dump.tables.lidMappings.filter(row => row.sessionId === sessionId).map(row => row.lid)).toEqual(lids);
    expect(dump.counts.messages).toBe(dump.tables.messages.length);
    expect(await messages.count({ where: { sessionId } })).toBe(0);
  });

  // The resync retires the bindings of the instance rows the restore deleted, as the import read them before its
  // delete. A row another request writes between that read and the delete must be read too, or outlive the restore.
  it('hands the resync every instance row the restore deletes, one written while the import runs included', async () => {
    const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
    let handed: Array<{ instanceId?: string }> = [];
    const moduleRef = {
      get: (token: unknown) =>
        token === ScopeBindingService
          ? {
              holdChanges: () => Promise.resolve(() => undefined),
              resyncAfterImport: (previous: typeof handed) => Promise.resolve(((handed = previous), [])),
            }
          : undefined,
    };
    const service = new InfraDataService(
      cfg as never,
      ds,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      moduleRef as never,
    );
    const dump = await new InfraDataController(service).exportData().then(readExport);
    const writer = await new DataSource({ ...ds.options, synchronize: false }).initialize();
    const createQueryRunner = ds.createQueryRunner.bind(ds);
    let write: Promise<unknown> | undefined;
    let written = false;
    const spy = jest.spyOn(ds, 'createQueryRunner').mockImplementation(mode => {
      const runner = createQueryRunner(mode);
      const query = runner.query.bind(runner) as (sql: string, ...rest: unknown[]) => Promise<unknown>;
      runner.query = (async (sql: string, ...rest: unknown[]) => {
        const result = await query(sql, ...rest);
        if (!write && sql.startsWith('SELECT "pluginId", "instanceId", "sessionScope"')) {
          write = writer
            .query(
              `INSERT INTO plugin_instances (id, "pluginId", "instanceId", "sessionScope", secret, enabled)
               VALUES ('chatwoot-adapter:late', 'chatwoot-adapter', 'late', 'sess-late', 's', true)`,
            )
            .finally(() => (written = true));
          // Until the row is written, or its insert waits on a lock the import holds.
          for (;;) {
            if (written) break;
            const [{ waiting }] = await admin.query<Array<{ waiting: number }>>(
              `SELECT count(*)::int AS waiting FROM pg_stat_activity
               WHERE wait_event_type = 'Lock' AND query LIKE 'INSERT INTO plugin_instances%'`,
            );
            if (waiting > 0) break;
          }
        }
        return result;
      }) as typeof runner.query;
      return runner;
    });

    try {
      const result = await new InfraDataController(service).importData(dump);
      await write;

      expect(result).toMatchObject({ imported: true });
      const left = (await ds.getRepository(PluginInstance).find()).map(row => row.instanceId);
      expect([...handed.map(row => row.instanceId), ...left]).toContain('late');
    } finally {
      spy.mockRestore();
      await writer.destroy();
    }
  });

  // Deployments may share one database, each in a schema of its own: a restore must hold off its own deletes only.
  it('holds off the session deletes of its own schema, not of another', async () => {
    await ds.transaction(async restoring => {
      await holdRestoreLock((sql, parameters) => restoring.query(sql, parameters), ds.options);
      await ds.transaction(async deleting => {
        const query = (sql: string, parameters: unknown[]): Promise<unknown> => deleting.query(sql, parameters);
        await expect(shareRestoreLock(query, ds.options)).resolves.toBe(false);
        await expect(shareRestoreLock(query, { ...ds.options, schema: 'another' } as typeof ds.options)).resolves.toBe(
          true,
        );
      });
    });
  });

  // A write PostgreSQL canceled is held while a restore runs (RecoveryQueue): the queue asks, and holds nothing after.
  it('tells a queue whether a restore holds the lock, holding nothing once it answers', async () => {
    await expect(isRestoreRunning(ds)).resolves.toBe(false);
    await ds.transaction(async restoring => {
      await holdRestoreLock((sql, parameters) => restoring.query(sql, parameters), ds.options);
      await expect(isRestoreRunning(ds)).resolves.toBe(true);
    });

    await expect(isRestoreRunning(ds)).resolves.toBe(false);
    // From another connection: a session never waits for a lock it holds itself.
    await admin.transaction(async restoring => {
      await restoring.query('SET LOCAL lock_timeout = 200');
      await holdRestoreLock((sql, parameters) => restoring.query(sql, parameters), ds.options);
    });
  });

  // A delete transaction that keeps its share past the restore's lock wait makes the restore give way, not fail.
  it('answers 409 when a session delete holds the database past the lock wait', async () => {
    await ds.getRepository(Session).save({ name: `held-${Date.now()}`, config: {} });
    const cfg = {
      get: (key: string, def?: unknown) =>
        key === 'dataDatabase.type' ? 'postgres' : key === 'dataDatabase.statementTimeoutMs' ? 300 : def,
    };
    const restore = new InfraDataService(cfg as never, ds, undefined, undefined, undefined);
    const dump = await readExport(restore.exportData());

    await ds.transaction(async deleting => {
      const query = (sql: string, parameters: unknown[]): Promise<unknown> => deleting.query(sql, parameters);
      await expect(shareRestoreLock(query, ds.options)).resolves.toBe(true);
      await expect(restore.importData({ tables: dump.tables })).rejects.toMatchObject({
        response: { code: 'IMPORT_SESSION_DELETE_RUNNING' },
      });
    });
  });

  // A send running during the restore stores a pairing. It must wait for the restore without the restore coming to wait
  // for it: through its row, once the restore has cleared a pairing it changes, or through its foreign key check, once
  // the restore has deleted the sessions and still has the archive's pairings to write.
  it.each([
    [
      'a pairing the archive holds, once the sessions are deleted',
      /^DELETE FROM (?:"[^"]+"\.)?"?sessions"?$/,
      undefined,
    ],
    [
      'a changed pairing, once the pairings are cleared',
      /^DELETE FROM (?:"[^"]+"\.)?"?pacing_chat_spellings"?$/,
      '15550000003@c.us',
    ],
  ])(
    'restores while a send stores %s',
    async (_case, after, changed) => {
      const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
      const service = new InfraDataService(cfg as never, ds, undefined, undefined, undefined);
      const id = randomUUID();
      await ds
        .getRepository(Session)
        .save({ id, name: `spelling-${id.slice(0, 8)}`, status: SessionStatus.DISCONNECTED, config: {} });
      const pairing = { sessionId: id, written: '15550000001@c.us', filed: '15550000002@c.us' };
      const spellings = ds.getRepository(PacingChatSpelling);
      await spellings.insert(pairing);
      const dump = await new InfraDataController(service).exportData().then(readExport);
      // Without a change the live database does not hold the pairing yet.
      if (!changed) await spellings.delete({ sessionId: id });
      const sent = changed ? { ...pairing, filed: changed } : pairing;

      const sender = await new DataSource({ ...ds.options, synchronize: false }).initialize();
      const createQueryRunner = ds.createQueryRunner.bind(ds);
      let write: Promise<unknown> | undefined;
      const spy = jest.spyOn(ds, 'createQueryRunner').mockImplementation(mode => {
        const runner = createQueryRunner(mode);
        const query = runner.query.bind(runner) as (sql: string, ...rest: unknown[]) => Promise<unknown>;
        runner.query = (async (sql: string, ...rest: unknown[]) => {
          const result = await query(sql, ...rest);
          if (!write && after.test(sql)) {
            write = sender.getRepository(PacingChatSpelling).upsert(sent, ['sessionId', 'written']);
            let ended = false;
            const end = (): void => void (ended = true);
            write.then(end, end);
            // Until the write waits on a lock the import holds, then past the deadlock timeout, as a larger restore is.
            for (;;) {
              if (ended) break;
              const [{ waiting }] = await admin.query<Array<{ waiting: number }>>(
                `SELECT count(*)::int AS waiting FROM pg_stat_activity
               WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO%pacing_chat_spellings%'`,
              );
              if (waiting > 0) break;
            }
            await new Promise(resolve => setTimeout(resolve, 1500));
          }
          return result;
        }) as typeof runner.query;
        return runner;
      });

      try {
        const result = await new InfraDataController(service).importData(dump);

        expect(result).toMatchObject({ imported: true });
        await write;
        expect(await spellings.findBy({ sessionId: id })).toMatchObject([sent]);
      } finally {
        spy.mockRestore();
        await write?.catch(() => undefined);
        await sender.destroy();
      }
    },
    30000,
  );

  it('restores while a handover writes two mappings of a chat', async () => {
    const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
    const service = new InfraDataService(cfg as never, ds, undefined, undefined, undefined);
    const mappings = ds.getRepository(ConversationMapping);
    const [first, second] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    // The later id first on the page, which is the order the restore clears them in.
    for (const id of [second, first]) {
      const names = { sessionId: 's', chatId: id, pluginId: 'desk', instanceId: 'inbox', providerConversationId: id };
      await mappings.insert({ id, ...names });
    }
    const dump = await new InfraDataController(service).exportData().then(readExport);
    let restore: Promise<{ imported: boolean }> | undefined;
    await ds.transaction(async manager => {
      const lock = (id: string) =>
        manager.findOneOrFail(ConversationMapping, { where: { id }, lock: { mode: 'pessimistic_write' } });
      await lock(first);
      restore = new InfraDataController(service).importData(dump);
      restore.catch(() => undefined);
      const waiting = `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%conversation_mappings%'`;
      while (!(await admin.query<unknown[]>(waiting)).length) await new Promise(resolve => setTimeout(resolve, 10));
      await lock(second);
    });
    await expect(restore).resolves.toMatchObject({ imported: true });
    expect(await mappings.countBy({ sessionId: 's' })).toBe(2);
  }, 30000);

  // A write of a row the archive holds and the live table does not: committed once the table is cleared, the restore's
  // own insert of it would fail, and waiting at the session the restore deleted, it would hold the key the restore needs.
  describe.each([
    [
      'a stored message',
      BaileysStoredMessage,
      ['sessionId', 'waMessageId'],
      (sessionId: string) => ({ sessionId, waMessageId: 'M', serializedMessage: '{}' }),
    ],
    [
      'a template',
      Template,
      ['sessionId', 'name'],
      (sessionId: string) => ({ sessionId, name: 'greeting', body: 'hello' }),
    ],
    [
      'a lid mapping',
      LidMapping,
      ['lid'],
      (sessionId: string) => ({ lid: '111', phone: '628111', sessionId, isReported: true }),
    ],
    ['a chat state', ChatState, ['sessionId', 'chatId'], (sessionId: string) => ({ sessionId, chatId: 'c@c.us' })],
  ] as Array<[string, EntityTarget<ObjectLiteral>, string[], (id: string) => ObjectLiteral]>)(
    'while a session writes %s',
    (_name, entity, keys, rowOf) => {
      it.each(['its table', 'sessions'])('restores once %s is cleared', async cleared => {
        const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
        const service = new InfraDataService(cfg as never, ds, undefined, undefined, undefined);
        const id = randomUUID();
        await ds
          .getRepository(Session)
          .save({ id, name: `write-${id.slice(0, 8)}`, status: SessionStatus.DISCONNECTED, config: {} });
        const rows = ds.getRepository(entity);
        await rows.deleteAll();
        await rows.insert(rowOf(id));
        const dump = await new InfraDataController(service).exportData().then(readExport);
        await rows.deleteAll();

        const table = rows.metadata.tableName;
        const after = new RegExp(`^DELETE FROM (?:"[^"]+"\\.)?"?${cleared === 'sessions' ? cleared : table}"?$`);
        const sender = await new DataSource({ ...ds.options, synchronize: false }).initialize();
        const createQueryRunner = ds.createQueryRunner.bind(ds);
        let write: Promise<unknown> | undefined;
        const spy = jest.spyOn(ds, 'createQueryRunner').mockImplementation(mode => {
          const runner = createQueryRunner(mode);
          const query = runner.query.bind(runner) as (sql: string, ...rest: unknown[]) => Promise<unknown>;
          runner.query = (async (sql: string, ...rest: unknown[]) => {
            const result = await query(sql, ...rest);
            if (!write && after.test(sql)) {
              let ended = false;
              const end = (): void => void (ended = true);
              write = sender.getRepository(entity).upsert(rowOf(id), keys);
              write.then(end, end);
              while (!ended && (await lockWaits()) === 0) await new Promise(resolve => setTimeout(resolve, 10));
            }
            return result;
          }) as typeof runner.query;
          return runner;
        });
        try {
          await expect(new InfraDataController(service).importData(dump)).resolves.toMatchObject({ imported: true });
          await write;
          expect(await rows.count()).toBe(1);
        } finally {
          spy.mockRestore();
          await write?.catch(() => undefined);
          await sender.destroy();
        }
      });
    },
  );

  // PostgreSQL can read a few rows named by id in the order of their ids, as in a large table or on a server with a low
  // random_page_cost; a restore reads the table from its first page, and is held here between the two rows.
  describe('beside a write of two rows far apart', () => {
    const [low, middle, high] = ['0', '7', 'f'].map(digit => `${digit.repeat(8)}-0000-4000-8000-000000000000`);
    const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
    let service: InfraDataService;
    let byId: DataSource;

    beforeEach(async () => {
      service = new InfraDataService(cfg as never, ds, undefined, undefined, undefined);
      const extra = { options: '-c enable_seqscan=off -c enable_bitmapscan=off' };
      byId = await new DataSource({ ...ds.options, synchronize: false, extra }).initialize();
    });

    afterEach(() => byId.destroy());

    /** Restore `dump`, held at the middle row until `write` ended or waits. */
    const restoreHeld = async <R>(
      entity: EntityTarget<ObjectLiteral>,
      dump: InfraExportDataResult,
      write: () => Promise<R>,
    ): Promise<R> => {
      let restore: Promise<unknown> | undefined;
      let written: Promise<R> | undefined;
      await ds.transaction(async manager => {
        await manager.findOneOrFail(entity, { where: { id: middle }, lock: { mode: 'pessimistic_write' } });
        restore = new InfraDataController(service).importData(dump);
        restore.catch(() => undefined);
        while ((await lockWaits()) < 1) await new Promise(resolve => setTimeout(resolve, 10));
        let ended = false;
        const end = (): void => void (ended = true);
        written = write();
        written.then(end, end);
        while (!ended && (await lockWaits()) < 2) await new Promise(resolve => setTimeout(resolve, 10));
      });
      await expect(restore).resolves.toMatchObject({ imported: true });
      return written!;
    };

    it('restores while a prune deletes two messages, which it leaves to its next run', async () => {
      await ds.getRepository(Message).deleteAll();
      for (const [id, createdAt] of [
        [high, '2020-01-01'],
        [middle, '2030-01-01'],
        [low, '2020-01-01'],
      ]) {
        await ds.getRepository(Message).insert({ ...messageRow(id), id, createdAt: new Date(createdAt) });
      }
      const dump = await new InfraDataController(service).exportData().then(readExport);
      const prune = () =>
        pruneInBatches({
          repository: byId.getRepository(Message),
          where: { createdAt: LessThan(new Date('2021-01-01')) },
        });

      expect(await restoreHeld(Message, dump, prune)).toBe(0);
      expect(await prune()).toBe(2);
    });

    it('restores while the claims of two sessions are renewed', async () => {
      const sessions = ds.getRepository(Session);
      for (const id of [high, middle, low]) {
        await sessions.insert({ id, name: `claim-${id.slice(0, 8)}`, status: SessionStatus.DISCONNECTED, config: {} });
      }
      const dump = await new InfraDataController(service).exportData().then(readExport);
      const renew = () =>
        byId
          .createQueryBuilder()
          .update(Session)
          .set({ leaseExpiresAt: new Date() })
          .where('id IN (:...ids)', { ids: [low, high] })
          .execute();

      expect(await restoreHeld(Session, dump, renew)).toMatchObject({ affected: 2 });
    });
  });

  // The sync inserts many rows in an order of its own: beside the restore, each could wait at a row the other wrote.
  it('restores while a history sync brings messages the archive holds, which it keeps for later', async () => {
    const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
    const service = new InfraDataService(cfg as never, ds, undefined, undefined, undefined);
    const messages = ds.getRepository(Message);
    await messages.deleteAll();
    for (const id of ['A', 'B', 'C']) await messages.insert(messageRow(id));
    const dump = await new InfraDataController(service).exportData().then(readExport);
    await messages.deleteAll();
    const history = ['C', 'A'].map(id => ({ id, chatId: 'c', from: 'c', to: 'me', body: '', type: 'text' }));
    const logger = { log: () => undefined, warn: () => undefined, debug: () => undefined };
    const sync = () =>
      persistHistoryMessages(messages, undefined, 's', history as never, logger as never, () => true).catch(
        (error: unknown) => error,
      );

    let restore: Promise<unknown> | undefined;
    let synced: Promise<unknown> | undefined;
    const runner = ds.createQueryRunner();
    await runner.startTransaction();
    try {
      // Holds the restore after the first of its messages.
      await runner.manager.insert(Message, messageRow('B'));
      restore = new InfraDataController(service).importData(dump);
      restore.catch(() => undefined);
      while ((await lockWaits()) < 1) await new Promise(resolve => setTimeout(resolve, 10));
      let ended = false;
      synced = sync().then(result => ((ended = true), result));
      while (!ended && (await lockWaits()) < 2) await new Promise(resolve => setTimeout(resolve, 10));
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
    await expect(restore).resolves.toMatchObject({ imported: true });
    expect(await synced).toBeInstanceOf(HeldWriteError);
    await sync();
    expect((await messages.find()).map(message => message.waMessageId).sort()).toEqual(['A', 'B', 'C']);
  });

  // The import holds the instance changes this gateway serves until it has ended. Another gateway on the same database
  // has holds of its own, so each change it serves has to wait for the restore at the instance table, and read the rows
  // it writes once it has the table.
  describe('instance changes during the import', () => {
    const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'postgres' : def) };
    const [own, archived]: string[] = [randomUUID(), randomUUID()];
    const scopedKey = { allowedSessions: [own] } as unknown as ApiKey;
    const manifest = {
      net: { allowConfigHosts: ['baseUrl'] },
      configSchema: {
        type: 'object' as const,
        properties: {
          baseUrl: { type: 'string' as const },
          apiKey: { type: 'string' as const, secret: true },
          label: { type: 'string' as const },
        },
      },
    };
    let peer: DataSource;

    beforeAll(async () => {
      peer = await new DataSource({ ...ds.options, synchronize: false }).initialize();
    });
    afterAll(async () => {
      await peer?.destroy();
    });
    afterEach(() => jest.restoreAllMocks());

    const gateway = (source: DataSource) => {
      const plugin = { manifest: { id: 'chatwoot' }, activeSessions: [own, archived], sessionConfig: {} };
      const loader = {
        getPlugin: (id: string) => (id === 'chatwoot' ? plugin : undefined),
        getAllPlugins: () => [plugin],
        setPluginSessionConfig: () => undefined,
        setPluginSessions: (_id: string, sessions: string[]) => void (plugin.activeSessions = sessions),
        updatePluginConfig: jest.fn(),
      } as unknown as PluginLoaderService;
      const audit = { logInfo: jest.fn(), logWarn: jest.fn() } as never;
      const instances = new PluginInstanceService(source.getRepository(PluginInstance));
      const scopeBinding = new ScopeBindingService(instances, loader, audit, source.getRepository(Session));
      const provided = new Map<unknown, unknown>([
        [ScopeBindingService, scopeBinding],
        [PluginInstanceService, instances],
      ]);
      const moduleRef = { get: (token: unknown) => provided.get(token) };
      return {
        instances,
        integration: new IntegrationInstanceController(instances, loader, audit, scopeBinding),
        service: new InfraDataService(
          cfg as never,
          source,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          moduleRef as never,
        ),
      };
    };

    // The backup holds `dropped` in the archived session under a secret and config of its own; the live row is in the
    // session the restricted key owns.
    const seed = async (service: InfraDataService) => {
      await ds.query('DELETE FROM conversation_mappings');
      await ds.query('DELETE FROM plugin_instances');
      for (const id of [own, archived]) {
        await ds
          .getRepository(Session)
          .save({ id, name: `gateway-${id.slice(0, 8)}`, status: SessionStatus.DISCONNECTED, config: {} });
      }
      const rows = ds.getRepository(PluginInstance);
      await rows.insert({
        id: 'chatwoot:dropped',
        pluginId: 'chatwoot',
        instanceId: 'dropped',
        sessionScope: archived,
        secret: 'archived',
        verifyToken: 'v',
        config: { apiKey: 'archived-key', label: 'archived' },
        enabled: true,
      });
      const dump = await new InfraDataController(service).exportData('true').then(readExport);
      await rows.update(
        { id: 'chatwoot:dropped' },
        { sessionScope: own, secret: 'live', config: { apiKey: 'live-key', label: 'live' } },
      );
      return dump.tables;
    };
    const dropped = () => ds.getRepository(PluginInstance).findOneByOrFail({ id: 'chatwoot:dropped' });
    const redirect = (instances: PluginInstanceService) =>
      instances.sanitizeForBaseRedirect(
        'chatwoot',
        { baseUrl: 'https://a.example' },
        { baseUrl: 'https://b.example' },
        manifest,
      );

    const waitsForInstanceTable = async (): Promise<boolean> => {
      const [{ waiting }] = await admin.query<Array<{ waiting: number }>>(
        `SELECT count(*)::int AS waiting FROM pg_locks l
         JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE NOT l.granted AND c.relname = 'plugin_instances' AND n.nspname = $1`,
        [schema],
      );
      return waiting > 0;
    };

    /**
     * Once a transaction on `source` has locked the instance table, start `action` outside the caller's async context,
     * and keep that transaction where it is until a statement waits for the table or the action has ended.
     */
    const onTableLock = <T>(source: DataSource, action: () => Promise<T>): (() => Promise<T> | undefined) => {
      const start = AsyncResource.bind(action);
      const createQueryRunner = source.createQueryRunner.bind(source);
      let started: Promise<T> | undefined;
      jest.spyOn(source, 'createQueryRunner').mockImplementation(mode => {
        const runner = createQueryRunner(mode);
        const query = runner.query.bind(runner) as (sql: string, ...rest: unknown[]) => Promise<unknown>;
        runner.query = (async (sql: string, ...rest: unknown[]) => {
          const result = await query(sql, ...rest);
          if (!started && /^LOCK TABLE (?:"[^"]+"\.)?"?plugin_instances"?\b/.test(sql)) {
            const run = start();
            started = run;
            let ended = false;
            const end = (): void => void (ended = true);
            run.then(end, end);
            while (!ended && !(await waitsForInstanceTable())) await new Promise(resolve => setTimeout(resolve, 10));
          }
          return result;
        }) as typeof runner.query;
        return runner;
      });
      return () => started;
    };

    describe('served by this gateway', () => {
      it('holds a secret regeneration until the import has ended, and judges it by the restored row', async () => {
        const here = gateway(ds);
        const tables = await seed(here.service);

        const restore = here.service.importData({ tables });
        const change = here.integration.regenerate('chatwoot', 'dropped', scopedKey);

        await expect(change).rejects.toBeInstanceOf(NotFoundException);
        expect((await restore).imported).toBe(true);
        expect(await dropped()).toMatchObject({ sessionScope: archived, secret: 'archived' });
      });

      it('holds a host redirect strip sent during the restore, then strips the restored rows', async () => {
        const here = gateway(ds);
        const tables = await seed(here.service);
        const hold = here.instances.holdSanitization.bind(here.instances);
        let strip: Promise<void> | undefined;
        jest.spyOn(here.instances, 'holdSanitization').mockImplementation(async () => {
          const release = await hold();
          strip = redirect(here.instances);
          return release;
        });

        expect((await here.service.importData({ tables })).imported).toBe(true);
        await strip;
        expect((await dropped()).config).toEqual({ label: 'archived' });
      });
    });

    describe('served by another gateway on the same database', () => {
      it('refuses a secret regeneration the restore moved out of the key sessions', async () => {
        const [here, there] = [gateway(ds), gateway(peer)];
        const tables = await seed(here.service);
        const change = onTableLock(ds, () => there.integration.regenerate('chatwoot', 'dropped', scopedKey));

        expect((await here.service.importData({ tables })).imported).toBe(true);
        await expect(change()).rejects.toBeInstanceOf(NotFoundException);
        expect(await dropped()).toMatchObject({ sessionScope: archived, secret: 'archived' });
      });

      it('refuses an update the restore moved out of the key sessions', async () => {
        const [here, there] = [gateway(ds), gateway(peer)];
        const tables = await seed(here.service);
        const change = onTableLock(ds, () =>
          there.integration.patch('chatwoot', 'dropped', { enabled: false }, scopedKey),
        );

        expect((await here.service.importData({ tables })).imported).toBe(true);
        await expect(change()).rejects.toBeInstanceOf(NotFoundException);
        expect(await dropped()).toMatchObject({ sessionScope: archived, enabled: true });
      });

      it('refuses a delete the restore moved out of the key sessions', async () => {
        const [here, there] = [gateway(ds), gateway(peer)];
        const tables = await seed(here.service);
        const change = onTableLock(ds, () => there.integration.remove('chatwoot', 'dropped', scopedKey));

        expect((await here.service.importData({ tables })).imported).toBe(true);
        await expect(change()).rejects.toBeInstanceOf(NotFoundException);
        expect(await dropped()).toMatchObject({ sessionScope: archived, secret: 'archived' });
      });

      it('lets a delete that locked the table first end before the restore, which then puts the row back', async () => {
        const [here, there] = [gateway(ds), gateway(peer)];
        const tables = await seed(here.service);
        const restore = onTableLock(peer, () => here.service.importData({ tables }));

        await expect(there.integration.remove('chatwoot', 'dropped', scopedKey)).resolves.toBeUndefined();
        const started = restore();
        expect(started).toBeDefined();
        expect((await started)?.imported).toBe(true);
        expect(await dropped()).toMatchObject({ sessionScope: archived, secret: 'archived' });
      });

      it('strips the restored rows for a host redirect it applies during the restore', async () => {
        const [here, there] = [gateway(ds), gateway(peer)];
        const tables = await seed(here.service);
        const strip = onTableLock(ds, () => redirect(there.instances));

        expect((await here.service.importData({ tables })).imported).toBe(true);
        await strip();
        expect((await dropped()).config).toEqual({ label: 'archived' });
      });
    });
  });
});
