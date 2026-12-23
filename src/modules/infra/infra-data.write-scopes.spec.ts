import { ConfigService } from '@nestjs/config';
import { DataSource, QueryRunner } from 'typeorm';
import { InfraDataService } from './infra-data.service';
import { readExport } from '../../../test/helpers/read-export';
import type { MigrationTables } from './migration-tables.types';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Webhook } from '../webhook/entities/webhook.entity';
import { Message } from '../message/entities/message.entity';
import { BatchStatus, MessageBatch } from '../message/entities/message-batch.entity';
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
import { EngineRegistry } from '../../engine/engine-registry.service';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { HookManager } from '../../core/hooks';
import { MessageSendService } from '../message/message-send.service';
import { BulkMessageService } from '../message/bulk-message.service';
import { SendPacingService } from '../message/send-pacing.service';
import type { MessageService } from '../message/message.service';
import type { SessionService } from '../session/session.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { captureSessionWrites } from '../../common/utils/session-write-scope';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(res => (resolve = res));
  return { promise, resolve };
};

type ImportOptions = { force?: boolean; stopOrphans?: boolean };

// The replace removes every session the archive does not hold, rows and all, in one transaction. A send or
// batch row still being written for such a session must not land after it, as it must not after a delete,
// and an import that does not commit keeps those sessions, so it must not leave their batches unfinished.
describe('import-data and the writes of the sessions it removes', () => {
  let ds: DataSource;
  let engines: EngineRegistry;
  let hooks: HookManager;
  let sender: MessageSendService;
  let bulk: BulkMessageService;
  // An archive that holds only s2, so the replace removes s1.
  let onlyS2: Partial<MigrationTables>;
  const engine = { sendTextMessage: jest.fn(), sendImageMessage: jest.fn(), sendChatState: jest.fn() };
  const sessionService = {
    getActiveSessionIds: () => ['s1', 's2'].filter(id => engines.has(id)),
    stopOrphanEngines: (ids: string[]) => {
      for (const id of ids) engines.delete(id);
      return Promise.resolve({ stopped: ids, notRunning: [], failed: [] });
    },
    forgetSession: jest.fn(),
  };
  const cfg = { get: (key: string, fallback?: unknown) => (key === 'dataDatabase.type' ? 'sqlite' : fallback) };
  const newService = (ownership?: object) =>
    new InfraDataService(cfg as never, ds, undefined, sessionService as never, undefined, ownership as never);
  const importNow = (options: ImportOptions, tables: Partial<MigrationTables> = onlyS2, ownership?: object) =>
    newService(ownership).importData({ tables, ...options });
  // A message row without its non-null columns: the restore cannot insert it and rolls everything back.
  const withBadRow = (): Partial<MigrationTables> => ({
    ...onlyS2,
    messages: [
      { id: 'mX', sessionId: 's2', chatId: 'c', type: 'text', direction: 'incoming', status: 'sent' } as never,
    ],
  });
  const current = (id: string) => {
    const scope = captureSessionWrites(ds, id);
    try {
      scope.assertCurrent();
      return true;
    } catch {
      return false;
    } finally {
      scope.close();
    }
  };
  const batchRow = (id: string) => ds.getRepository(MessageBatch).findOneByOrFail({ id });
  // Every runner this test sees: better-sqlite3 hands out one per DataSource, so prepare it once.
  const onRunner = (prepare: (runner: QueryRunner) => void) => {
    const prepared = new WeakSet<object>();
    const realCreate = ds.createQueryRunner.bind(ds);
    jest.spyOn(ds, 'createQueryRunner').mockImplementation((...args: Parameters<typeof realCreate>) => {
      const runner = realCreate(...args);
      if (!prepared.has(runner)) {
        prepared.add(runner);
        prepare(runner);
      }
      return runner;
    });
  };

  // A bulk batch for s1 whose first item waits in its message:sending hook until released. Its second item
  // carries a media payload, so a terminal write shows whether it stripped it.
  const parkBatch = async () => {
    const entered = deferred();
    const finish = deferred();
    hooks.register('moderation', 'message:sending', async () => {
      entered.resolve();
      await finish.promise;
      return { continue: true };
    });
    const pickup = jest.spyOn(bulk as unknown as { processBatch(): Promise<void> }, 'processBatch');
    const batch = await bulk.createBatch('s1', {
      messages: [
        { chatId: 'a@c.us', type: 'text', content: { text: 'x' } },
        { chatId: 'b@c.us', type: 'image', content: { image: { base64: 'MEDIA-PAYLOAD', mimetype: 'image/png' } } },
      ],
      options: { delayBetweenMessages: 0, randomizeDelay: false },
    } as never);
    await entered.promise;
    const run = pickup.mock.results[0].value as Promise<void>;
    return {
      id: batch.id,
      finish: async () => {
        finish.resolve();
        await run.catch(() => undefined);
      },
    };
  };

  beforeEach(async () => {
    sessionService.forgetSession.mockClear();
    process.env.SIMULATE_TYPING = 'false';
    engine.sendTextMessage.mockReset().mockResolvedValue({ id: 'sent-1', timestamp: 1 });
    engine.sendImageMessage.mockReset().mockResolvedValue({ id: 'sent-2', timestamp: 1 });
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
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
    });
    await ds.initialize();
    const sessions = ds.getRepository(Session);
    for (const id of ['s1', 's2']) {
      await sessions.save(sessions.create({ id, name: `session-${id}`, status: SessionStatus.READY, config: {} }));
    }
    engines = new EngineRegistry();
    engines.set('s1', engine as unknown as IWhatsAppEngine);
    hooks = new HookManager();
    const messages = ds.getRepository(Message);
    const config = new ConfigService({});
    const pacing = new SendPacingService(messages, sessions, config);
    sender = new MessageSendService(
      messages,
      { findOne: (id: string) => sessions.findOneByOrFail({ id }) } as unknown as SessionService,
      engines,
      hooks,
      {} as never,
      pacing,
      config,
    );
    bulk = new BulkMessageService(
      ds.getRepository(MessageBatch),
      engines,
      sender as unknown as MessageService,
      hooks,
      pacing,
    );
    const dump = await readExport(newService().exportData());
    onlyS2 = { ...dump.tables, sessions: dump.tables.sessions?.filter(row => row.id === 's2') };
  });

  afterEach(async () => {
    delete process.env.SIMULATE_TYPING;
    jest.restoreAllMocks();
    await ds.destroy();
  });

  // A restriction with no expiry kept for a removed session would hold the restricted-sessions gauge up for good.
  it.each([
    ['a running session it stops', true],
    ['a stopped session', false],
  ])('forgets what this process keeps for %s once the removal commits', async (_case, running) => {
    if (!running) engines.delete('s1');

    const res = await importNow({ stopOrphans: running });

    expect(res.imported).toBe(true);
    expect(sessionService.forgetSession.mock.calls).toEqual([['s1']]);
  });

  it('forgets nothing for an import that does not commit', async () => {
    const res = await importNow({ stopOrphans: true }, withBadRow());

    expect(res.imported).toBe(false);
    expect(sessionService.forgetSession).not.toHaveBeenCalled();
  });

  it('waits for a message insert in flight before replacing the session that owns it', async () => {
    const entered = deferred();
    const finish = deferred();
    const messages = ds.getRepository(Message);
    const save = messages.save.bind(messages);
    jest.spyOn(messages, 'save').mockImplementationOnce(async message => {
      entered.resolve();
      await finish.promise;
      return save(message);
    });
    const sending = sender.sendText('s1', { chatId: 'first@c.us', text: 'hello' }).catch((error: unknown) => error);
    await entered.promise;
    let imported = false;
    const importing = importNow({ stopOrphans: true }).then(result => {
      imported = true;
      return result;
    });
    await new Promise<void>(setImmediate);
    const importedBeforeInsert = imported;
    finish.resolve();

    expect(await importing).toMatchObject({ imported: true });
    expect(importedBeforeInsert).toBe(false);
    expect(await sending).toMatchObject({ status: 404 });
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    expect(await ds.getRepository(Message).count({ where: { sessionId: 's1' } })).toBe(0);
  });

  it('keeps the writes of a session the archive holds open throughout', async () => {
    const kept = captureSessionWrites(ds, 's2');

    await expect(importNow({ stopOrphans: true })).resolves.toMatchObject({ imported: true });

    expect(() => kept.assertCurrent()).not.toThrow();
    kept.close();
  });

  it('writes again for a removed session id once the import has committed', async () => {
    await expect(importNow({ stopOrphans: true })).resolves.toMatchObject({ imported: true });

    expect(current('s1')).toBe(true);
  });

  it('restores the batches of a removed session that the archive carries as archived', async () => {
    const batches = ds.getRepository(MessageBatch);
    await batches.save({
      batchId: 'archived',
      sessionId: 's1',
      status: BatchStatus.PENDING,
      messages: [{ chatId: 'a@c.us', type: 'text', content: { text: 'x' } }],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
      results: [],
    });
    const dump = await readExport(newService().exportData());

    await expect(
      importNow({ stopOrphans: true }, { ...dump.tables, sessions: dump.tables.sessions?.filter(r => r.id === 's2') }),
    ).resolves.toMatchObject({ imported: true });

    expect(await batches.findOneByOrFail({ batchId: 'archived' })).toMatchObject({ status: BatchStatus.PENDING });
  });

  // The removed sessions survive an import that does not commit, but a run that captured their writes before
  // the import closed them stays stopped. Their engines are gone, so the batch could not send anyway.
  describe.each<[string, () => Promise<unknown>]>([
    ['a row the restore cannot insert', () => importNow({ stopOrphans: true }, withBadRow())],
    [
      'an archive that restores no rows',
      () => {
        let opened = false;
        onRunner(runner => {
          const begin = runner.startTransaction.bind(runner);
          runner.startTransaction = (...args) => {
            opened = true;
            return begin(...args);
          };
        });
        // The pre-flight refuses an empty archive before it closes anything; this one empties once BEGIN ran.
        const tables = new Proxy(onlyS2, {
          get: (target, key): unknown => (opened ? undefined : target[key as keyof MigrationTables]),
        });
        return importNow({ stopOrphans: true }, tables);
      },
    ],
    [
      'a statement that fails',
      () => {
        onRunner(runner => {
          const query = runner.query.bind(runner);
          runner.query = ((...args: Parameters<typeof query>) =>
            args[0] === 'DELETE FROM webhooks'
              ? Promise.reject(new Error('disk I/O error'))
              : query(...args)) as typeof runner.query;
        });
        return importNow({ stopOrphans: true });
      },
    ],
    [
      'a transaction that cannot open',
      () => {
        onRunner(runner => {
          runner.startTransaction = () => Promise.reject(new Error('BEGIN failed'));
        });
        return importNow({ stopOrphans: true });
      },
    ],
    [
      'another transaction opened while the writes drained',
      () => {
        onRunner(runner => {
          let opened = false;
          const query = runner.query.bind(runner);
          runner.query = (async (...args: Parameters<typeof query>) => {
            const rows: unknown = await query(...args);
            if (!opened && /^SELECT id FROM sessions/.test(args[0])) {
              opened = true;
              // Someone else's transaction on the one connection, rolled back once the import has refused.
              await runner.startTransaction();
              setTimeout(() => void runner.rollbackTransaction(), 20);
            }
            return rows;
          }) as typeof runner.query;
        });
        return importNow({ stopOrphans: true });
      },
    ],
  ])('an import that ends without committing: %s', (_exit, run) => {
    it('fails the unfinished batch of the session it meant to remove and reopens its writes', async () => {
      const batch = await parkBatch();

      const outcome = await run().catch((error: unknown) => error);
      await batch.finish();

      expect(outcome).not.toMatchObject({ imported: true });
      const row = await batchRow(batch.id);
      expect(row.status).toBe(BatchStatus.FAILED);
      expect(JSON.stringify(row.messages)).not.toContain('MEDIA-PAYLOAD');
      expect(engine.sendTextMessage).not.toHaveBeenCalled();
      expect(await ds.getRepository(Message).count({ where: { sessionId: 's1' } })).toBe(0);
      expect(await ds.getRepository(Session).count()).toBe(2);
      expect(current('s1')).toBe(true);
    });
  });

  // On SQLite a transaction someone else opens while the import drains is open on the import's connection
  // too. Failing the batch inside it would tie the fail to that transaction's outcome.
  it.each([['rolls back'], ['commits']])(
    'fails the batch of an import refused for a transaction opened while it drained, which then %s',
    async outcome => {
      const entered = deferred();
      const finish = deferred();
      const messages = ds.getRepository(Message);
      const save = messages.save.bind(messages);
      jest.spyOn(messages, 'save').mockImplementationOnce(async message => {
        entered.resolve();
        await finish.promise;
        return save(message);
      });
      const sending = sender.sendText('s1', { chatId: 'first@c.us', text: 'hello' }).catch((error: unknown) => error);
      await entered.promise;
      const batch = await parkBatch();
      const importing = importNow({ stopOrphans: true }).catch((error: unknown) => error);
      await new Promise<void>(setImmediate);
      const outer = ds.createQueryRunner();
      await outer.connect();
      await outer.startTransaction();
      finish.resolve();
      // The drained write has landed and the import has refused by the time a timer runs.
      await new Promise(resolve => setTimeout(resolve, 20));
      await (outcome === 'commits' ? outer.commitTransaction() : outer.rollbackTransaction());

      expect(await importing).toMatchObject({ response: { code: 'IMPORT_NESTED_TRANSACTION' } });
      await batch.finish();
      await sending;
      const row = await batchRow(batch.id);
      expect(row.status).toBe(BatchStatus.FAILED);
      expect(JSON.stringify(row.messages)).not.toContain('MEDIA-PAYLOAD');
      expect(engine.sendTextMessage).not.toHaveBeenCalled();
      expect(await ds.getRepository(Session).count()).toBe(2);
      expect(current('s1')).toBe(true);
    },
  );

  describe.each<[string, () => Promise<unknown>]>([
    ['would orphan a running engine', () => importNow({})],
    [
      'finds another transaction holding the connection',
      async () => {
        const outer = ds.createQueryRunner();
        await outer.connect();
        await outer.startTransaction();
        try {
          return await importNow({ stopOrphans: true });
        } finally {
          await outer.rollbackTransaction();
        }
      },
    ],
  ])('an import refused before it starts because it %s', (_reason, run) => {
    it('leaves the writes of every session alone', async () => {
      const before = captureSessionWrites(ds, 's1');

      await expect(run()).rejects.toMatchObject({ status: 409 });

      expect(() => before.assertCurrent()).not.toThrow();
      before.close();
    });
  });

  it('leaves a removed session whose engine force keeps running writable, and its batch running', async () => {
    const batch = await parkBatch();

    const result = await importNow({ force: true }, withBadRow());
    await batch.finish();

    expect(result.imported).toBe(false);
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    expect((await batchRow(batch.id)).status).toBe(BatchStatus.COMPLETED);
  });

  it('leaves the writes and batches of a removed session another node holds alone', async () => {
    engines.delete('s1');
    const batches = ds.getRepository(MessageBatch);
    const running = await batches.save({
      batchId: 'elsewhere',
      sessionId: 's1',
      status: BatchStatus.PROCESSING,
      messages: [{ chatId: 'a@c.us', type: 'text', content: { text: 'x' } }],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
      results: [],
    });
    const before = captureSessionWrites(ds, 's1');
    const ownership = {
      heldByOtherNodes: () => Promise.resolve(['s1']),
      claimableWhere: () => [{}],
      suspendLossDetection: () => () => undefined,
    };

    await expect(importNow({}, withBadRow(), ownership)).resolves.toMatchObject({ imported: false });

    expect((await batchRow(running.id)).status).toBe(BatchStatus.PROCESSING);
    expect(() => before.assertCurrent()).not.toThrow();
    before.close();
  });

  describe('engines started while the import runs', () => {
    const setupHarness = () => {
      const calls: string[] = [];
      const pendingReconnect = new Set<string>();
      const marks = new Set<string>();
      let registerAfterPreflight: string[] = [];
      let reconnectAfterPreflight: string[] = [];
      let afterTeardown: string[] = [];
      let stopOutcome = (ids: string[]) => {
        for (const id of ids) {
          engines.delete(id);
          pendingReconnect.delete(id);
          marks.add(id);
        }
        return { stopped: ids, notRunning: [] as string[], failed: [] as string[] };
      };
      const runtimeSessionService = {
        getActiveSessionIds: () => ['s1', 's2', 's3'].filter(id => engines.has(id) || pendingReconnect.has(id)),
        stopOrphanEngines: jest.fn((ids: string[]) => {
          calls.push(`stop:${ids.join(',')}`);
          return Promise.resolve(stopOutcome(ids));
        }),
        forgetSession: jest.fn((id: string) => {
          marks.delete(id);
          calls.push(`forget:${id}:engineRegistered=${engines.has(id)}`);
        }),
      };
      const audit = {
        logInfo: jest.fn((action: AuditAction) => {
          if (action === AuditAction.SESSION_STOPPED) {
            for (const id of afterTeardown.splice(0)) engines.set(id, engine as unknown as IWhatsAppEngine);
          }
          return Promise.resolve();
        }),
      };
      const ownership = {
        heldByOtherNodes: () => {
          for (const id of registerAfterPreflight.splice(0)) engines.set(id, engine as unknown as IWhatsAppEngine);
          for (const id of reconnectAfterPreflight.splice(0)) pendingReconnect.add(id);
          return Promise.resolve([]);
        },
        claimableWhere: () => [{}],
        suspendLossDetection: () => () => undefined,
      };
      const runImport = (
        options: ImportOptions,
        tables: Partial<MigrationTables> = onlyS2,
        chatStates?: ChatStateStoreService,
      ) =>
        new InfraDataService(
          cfg as never,
          ds,
          audit as never,
          runtimeSessionService as never,
          undefined,
          ownership as never,
          chatStates,
        ).importData({ tables, ...options });
      return {
        calls,
        pendingReconnect,
        marks,
        runtimeSessionService,
        audit,
        setRegisterAfterPreflight: (ids: string[]) => {
          registerAfterPreflight = [...ids];
        },
        setReconnectAfterPreflight: (ids: string[]) => {
          reconnectAfterPreflight = [...ids];
        },
        setAfterTeardown: (ids: string[]) => {
          afterTeardown = [...ids];
        },
        setStopOutcome: (fn: typeof stopOutcome) => {
          stopOutcome = fn;
        },
        runImport,
      };
    };

    it('stops an engine started during a default-flag import for a session the archive removes, before forgetting it', async () => {
      engines.delete('s1');
      const h = setupHarness();
      h.setRegisterAfterPreflight(['s1']);

      const res = await h.runImport({});

      expect(res.imported).toBe(true);
      expect(await ds.getRepository(Session).findOneBy({ id: 's1' })).toBeNull();
      expect(engines.has('s1')).toBe(false);
      expect(res.orphanedEngines).toEqual(['s1']);
      expect(res.stoppedOrphanEngines).toEqual(['s1']);
      expect(res.failedOrphanEngines).toEqual([]);
      expect(res.restartRequired).toBe(false);
      expect(h.calls).toEqual(['stop:s1', 'forget:s1:engineRegistered=false']);
      expect(h.audit.logInfo).toHaveBeenCalledWith(AuditAction.SESSION_STOPPED, {
        sessionId: 's1',
        metadata: { via: 'infra_import_data' },
      });
    });

    it('stops an orphan engine that started again after stopOrphans teardown settled', async () => {
      const h = setupHarness();
      h.setAfterTeardown(['s1']);

      const res = await h.runImport({ stopOrphans: true });

      expect(res.imported).toBe(true);
      expect(await ds.getRepository(Session).findOneBy({ id: 's1' })).toBeNull();
      expect(engines.has('s1')).toBe(false);
      expect(res.orphanedEngines).toEqual(['s1']);
      expect(res.stoppedOrphanEngines).toEqual(['s1']);
      expect(res.failedOrphanEngines).toEqual([]);
      expect(res.restartRequired).toBe(false);
      expect(h.calls).toEqual(['stop:s1', 'stop:s1', 'forget:s1:engineRegistered=false']);
      expect(h.audit.logInfo.mock.calls.filter(([action]) => action === AuditAction.SESSION_STOPPED)).toEqual([
        [AuditAction.SESSION_STOPPED, { sessionId: 's1', metadata: { via: 'infra_import_data' } }],
        [AuditAction.SESSION_STOPPED, { sessionId: 's1', metadata: { via: 'infra_import_data' } }],
      ]);
    });

    it('keeps an engine the pre-flight saw when force=true is passed', async () => {
      const h = setupHarness();

      const res = await h.runImport({ force: true });

      expect(res.imported).toBe(true);
      expect(engines.has('s1')).toBe(true);
      expect(res.restartRequired).toBe(true);
      expect(res.orphanedEngines).toEqual(['s1']);
      expect(res.stoppedOrphanEngines).toEqual([]);
      expect(h.runtimeSessionService.stopOrphanEngines).not.toHaveBeenCalled();
    });

    it('stops nothing started during a restore that rolls back and keeps the session row', async () => {
      engines.delete('s1');
      const h = setupHarness();
      h.setRegisterAfterPreflight(['s1']);

      const res = await h.runImport({}, withBadRow());

      expect(res.imported).toBe(false);
      expect(await ds.getRepository(Session).findOneBy({ id: 's1' })).not.toBeNull();
      expect(engines.has('s1')).toBe(true);
      expect(h.runtimeSessionService.stopOrphanEngines).not.toHaveBeenCalled();
      expect(h.runtimeSessionService.forgetSession).not.toHaveBeenCalled();
    });

    it('keeps an engine started during the restore for a session the archive holds', async () => {
      engines.delete('s1');
      const h = setupHarness();
      h.setRegisterAfterPreflight(['s2']);

      const res = await h.runImport({});

      expect(res.imported).toBe(true);
      expect(engines.has('s2')).toBe(true);
      expect(res.orphanedEngines).toEqual([]);
      expect(h.runtimeSessionService.stopOrphanEngines).not.toHaveBeenCalled();
    });

    it('stops and forgets a session created and started after the retired snapshot when the restore deletes its row', async () => {
      engines.delete('s1');
      const h = setupHarness();
      onRunner(runner => {
        let injected = false;
        const query = runner.query.bind(runner);
        runner.query = (async (...args: Parameters<typeof query>) => {
          const rows: unknown = await query(...args);
          if (!injected && /^SELECT id FROM sessions/.test(args[0])) {
            injected = true;
            await ds
              .getRepository(Session)
              .save(
                ds
                  .getRepository(Session)
                  .create({ id: 's3', name: 'session-s3', status: SessionStatus.READY, config: {} }),
              );
            engines.set('s3', engine as unknown as IWhatsAppEngine);
          }
          return rows;
        }) as typeof runner.query;
      });

      const res = await h.runImport({});

      expect(res.imported).toBe(true);
      expect(await ds.getRepository(Session).findOneBy({ id: 's3' })).toBeNull();
      expect(engines.has('s3')).toBe(false);
      expect(res.orphanedEngines).toEqual(['s3']);
      expect(res.stoppedOrphanEngines).toEqual(['s3']);
      expect(h.calls).toEqual(['stop:s3', 'forget:s1:engineRegistered=false', 'forget:s3:engineRegistered=false']);
    });

    it('removes a message a session created during the restore was still storing, its webhook row included', async () => {
      engines.delete('s1');
      const h = setupHarness();
      const store = deferred();
      let storing: Promise<unknown> | undefined;
      onRunner(runner => {
        const query = runner.query.bind(runner);
        runner.query = (async (...args: Parameters<typeof query>) => {
          const rows: unknown = await query(...args);
          if (!storing && /^SELECT id FROM sessions/.test(args[0])) {
            await ds.getRepository(Session).insert({ id: 's3', name: 'session-s3', status: SessionStatus.READY });
            storing = captureSessionWrites(ds, 's3').write(async () => {
              await store.promise;
              await ds
                .getRepository(Message)
                .insert({ sessionId: 's3', chatId: '1@c.us', from: 'me', to: '1@c.us', body: 'late' });
              await ds.getRepository(WebhookOutboxEvent).insert({
                sessionId: 's3',
                webhookId: 'w3',
                event: 'message.received',
                idempotencyKey: 'late',
                deliveryId: 'late',
              });
            });
          }
          if (/DELETE FROM sessions/.test(args[0])) setTimeout(store.resolve, 50);
          return rows;
        }) as typeof runner.query;
      });

      const res = await h.runImport({});
      await storing;

      expect(res.imported).toBe(true);
      expect(await ds.getRepository(Session).findOneBy({ id: 's3' })).toBeNull();
      expect(await ds.getRepository(Message).countBy({ sessionId: 's3' })).toBe(0);
      expect(await ds.getRepository(WebhookOutboxEvent).countBy({ sessionId: 's3' })).toBe(0);
    });

    it('removes a chat state a removed session was still writing when the restore replaced the table', async () => {
      const store = new ChatStateStoreService(ds.getRepository(ChatState));
      const h = setupHarness();
      h.runtimeSessionService.forgetSession.mockImplementation(id => {
        // Its row is gone, and a write its engine had queued reaches the table now.
        void store.remember(id, '1@c.us', { pinned: true }).catch(() => undefined);
      });

      const res = await h.runImport({ stopOrphans: true }, onlyS2, store);

      expect(h.runtimeSessionService.forgetSession).toHaveBeenCalledWith('s1');
      expect(res.imported).toBe(true);
      expect(await ds.getRepository(ChatState).countBy({ sessionId: 's1' })).toBe(0);
    });

    it('leaves a session created and started after commit alone so its claim stays owned', async () => {
      engines.delete('s1');
      const h = setupHarness();
      onRunner(runner => {
        let injected = false;
        const commit = runner.commitTransaction.bind(runner);
        runner.commitTransaction = async () => {
          await commit();
          if (!injected) {
            injected = true;
            await ds
              .getRepository(Session)
              .save(
                ds
                  .getRepository(Session)
                  .create({ id: 's3', name: 'session-s3', status: SessionStatus.READY, config: {} }),
              );
            engines.set('s3', engine as unknown as IWhatsAppEngine);
          }
        };
      });

      const res = await h.runImport({});

      expect(res.imported).toBe(true);
      expect(await ds.getRepository(Session).findOneBy({ id: 's3' })).not.toBeNull();
      expect(engines.has('s3')).toBe(true);
      expect(h.runtimeSessionService.stopOrphanEngines).not.toHaveBeenCalled();
      expect(h.runtimeSessionService.forgetSession).toHaveBeenCalledWith('s1');
      expect(h.runtimeSessionService.forgetSession).not.toHaveBeenCalledWith('s3');
    });

    it('cancels a pending reconnect started after pre-flight and clears its stop mark on forget', async () => {
      engines.delete('s1');
      const h = setupHarness();
      h.setReconnectAfterPreflight(['s1']);

      const res = await h.runImport({});

      expect(res.imported).toBe(true);
      expect(h.pendingReconnect.has('s1')).toBe(false);
      expect(h.marks.has('s1')).toBe(false);
      expect(res.stoppedOrphanEngines).toEqual(['s1']);
      expect(h.calls).toEqual(['stop:s1', 'forget:s1:engineRegistered=false']);
    });

    it('surfaces a failed late-engine teardown as restartRequired with a notice', async () => {
      engines.delete('s1');
      const h = setupHarness();
      h.setRegisterAfterPreflight(['s1']);
      h.setStopOutcome(ids => {
        for (const id of ids) engines.delete(id);
        return { stopped: [], notRunning: [], failed: ids };
      });

      const res = await h.runImport({});

      expect(res.imported).toBe(true);
      expect(res.orphanedEngines).toEqual(['s1']);
      expect(res.stoppedOrphanEngines).toEqual([]);
      expect(res.failedOrphanEngines).toEqual(['s1']);
      expect(res.restartRequired).toBe(true);
      expect(res.notices.some(n => n.includes('Teardown failed for 1 orphan engine(s): s1'))).toBe(true);
      expect(h.audit.logInfo).not.toHaveBeenCalledWith(AuditAction.SESSION_STOPPED, expect.anything());
    });

    it('records a late initializing or pending session in orphanedEngines without a pre-flight notRunning notice', async () => {
      engines.delete('s1');
      const h = setupHarness();
      h.setRegisterAfterPreflight(['s1']);
      h.setStopOutcome(ids => {
        for (const id of ids) engines.delete(id);
        return { stopped: [], notRunning: ids, failed: [] };
      });

      const res = await h.runImport({});

      expect(res.imported).toBe(true);
      expect(res.orphanedEngines).toEqual(['s1']);
      expect(res.stoppedOrphanEngines).toEqual([]);
      expect(res.failedOrphanEngines).toEqual([]);
      expect(res.restartRequired).toBe(false);
      expect(res.notices.some(n => n.includes('had no live engine yet'))).toBe(false);
    });
  });
});
