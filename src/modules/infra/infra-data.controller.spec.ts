import { DataSource, IsNull, QueryFailedError } from 'typeorm';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { InfraDataController } from './infra-data.controller';
import {
  InfraDataService,
  restoreSessionOwnership,
  toSqliteDatetime,
  type InfraExportDataResult,
} from './infra-data.service';
import { readExport } from '../../../test/helpers/read-export';
import { EXPORT_TABLES } from './export-tables';
import * as exportSnapshot from './export-snapshot';
import type { ExportSnapshot } from './export-snapshot';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Webhook } from '../webhook/entities/webhook.entity';
import {
  Message,
  MessageDirection,
  MessageStatus,
  REQUESTED_ROW,
  isRequestedRow,
} from '../message/entities/message.entity';
import { MessageBatch, BatchStatus } from '../message/entities/message-batch.entity';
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
import { WebhookOutboxService } from '../webhook/webhook-outbox.service';
import { IntegrationDeliveryFailure } from '../integration/entities/integration-delivery-failure.entity';
import { StatusUpdate } from '../status-store/entities/status-update.entity';
import { SendIdempotencyKey } from '../message/entities/send-idempotency-key.entity';
import { AutomationRule } from '../automation/entities/automation-rule.entity';
import { PacingChatSpelling } from '../message/entities/pacing-chat-spelling.entity';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { ScopeBindingService } from '../integration/scope-binding.service';
import { PluginInstanceService } from '../integration/plugin-instance.service';
import { IntegrationInstanceController } from '../integration/integration-instance.controller';
import { ApiKey } from '../auth/entities/api-key.entity';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { BadRequestException } from '@nestjs/common';

const openSnapshot = exportSnapshot.openExportSnapshot;

/** The statements exports read from now on, whichever thread reads them. */
const watchExportReads = () => {
  const statements: string[] = [];
  const spy = jest.spyOn(exportSnapshot, 'openExportSnapshot').mockImplementation(async (...args) => {
    const snapshot = await openSnapshot(...args);
    return {
      ...snapshot,
      query: async <T = unknown[]>(sql: string, params?: unknown[]) => {
        statements.push(sql);
        return snapshot.query<T>(sql, params);
      },
      scan: async (sql: string, rows: number) => {
        statements.push(sql);
        return snapshot.scan(sql, rows);
      },
    };
  });
  return { statements: () => statements, restore: () => spy.mockRestore() };
};

/**
 * Has the next export read through `query` instead of a database: a scan is one call, handed on in
 * batches. The placeholder style follows the dialect named.
 */
const exportThrough = (query: jest.Mock, type = 'better-sqlite3'): void => {
  const snapshot: ExportSnapshot = {
    at: new Date(),
    failedStatementAborts: false,
    placeholder: position => (type === 'postgres' ? `$${position}` : '?'),
    query: <T>(sql: string, params?: unknown[]) => query(sql, params) as Promise<T>,
    scan: async (sql: string, rows: number) => {
      const all = (await query(sql)) as unknown[];
      return (async function* () {
        for (let from = 0; from < all.length; from += rows) yield await Promise.resolve(all.slice(from, from + rows));
      })();
    },
    close: () => Promise.resolve(),
  };
  jest.spyOn(exportSnapshot, 'openExportSnapshot').mockResolvedValue(snapshot);
};

describe('InfraDataController.importData round-trips export-data (no silent message/batch loss)', () => {
  let ds: DataSource;
  let controller: InfraDataController;
  // exportData only reads dataDatabase.type off the config; everything else is unused here.
  const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'sqlite' : def) };

  // The full data-connection entity set: exportData validates its table registry against the
  // DataSource's entity metadata before reading anything, so a partial entity list would fail the
  // export as registry drift rather than exercise the round-trip.
  const newController = (ownership?: unknown) =>
    new InfraDataController(
      new InfraDataService(cfg as never, ds, undefined, undefined, undefined, ownership as never),
    );

  beforeEach(async () => {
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
    controller = newController();
  });

  afterEach(async () => {
    jest.useRealTimers();
    await ds.destroy();
  });

  const seedSession = (id: string) =>
    ds.getRepository(Session).save(
      ds.getRepository(Session).create({
        id,
        name: `session-${id}`,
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

  it('keeps the session ownership lease across a replace, and never takes it from the payload', async () => {
    await seedSession('s1');
    // Seeded far in the past ON PURPOSE, so the claim is unambiguously LAPSED whatever day the suite
    // runs: a lapsed claim must survive verbatim, because shifting it would resurrect a dead node's
    // hold on the session. (The previous fixture used a same-day stamp, so whether this exercised the
    // lapsed or the live path depended on the wall clock.) The live path is covered below.
    const claimedAt = new Date('2020-01-01T10:00:00.000Z');
    const leaseExpiresAt = new Date('2020-01-01T10:05:00.000Z');
    // A live claim held by THIS node, exactly as SessionOwnershipService would have written it.
    await ds
      .getRepository(Session)
      .update({ id: 's1' }, { nodeId: 'node-a', claimedAt, leaseExpiresAt, nodeUrl: 'http://10.0.0.5:2785' });

    // export-data does SELECT *, so the dump genuinely carries the ownership columns. Rewriting them
    // to a FOREIGN node proves the restore ignores the payload: taking them from the backup would
    // install another host's claim with a still-future lease and 409 every start until it lapsed.
    const dump = await controller.exportData().then(readExport);
    for (const row of dump.tables.sessions as unknown as Record<string, unknown>[]) {
      row.nodeId = 'node-from-another-host';
      row.nodeUrl = 'http://198.51.100.9:2785';
      row.leaseExpiresAt = new Date('2099-01-01T00:00:00.000Z').toISOString();
    }

    const res = await controller.importData({ tables: dump.tables });
    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);

    const restored = await ds.getRepository(Session).findOneByOrFail({ id: 's1' });
    expect(restored.nodeId).toBe('node-a');
    expect(restored.nodeUrl).toBe('http://10.0.0.5:2785');
    expect(new Date(restored.claimedAt as unknown as string).toISOString()).toBe(claimedAt.toISOString());
    expect(new Date(restored.leaseExpiresAt as unknown as string).toISOString()).toBe(leaseExpiresAt.toISOString());
  });

  it('scrubs node ownership and paired-node affinity on export and preserves destination pairedNodeId/pairedNodeUrl on in-place restore', async () => {
    await seedSession('live-paired');
    await seedSession('stopped-paired');
    await seedSession('unpaired');

    const leaseExpiresAt = new Date(Date.now() + 60_000);
    const credAt = new Date('2026-08-06T10:00:00.000Z');
    await ds.getRepository(Session).update(
      { id: 'live-paired' },
      {
        nodeId: 'pod-a',
        claimedAt: new Date(),
        leaseExpiresAt,
        nodeUrl: 'http://10.0.0.5:2785',
        pairedNodeId: 'pod-a',
        pairedNodeUrl: 'http://10.0.0.5:2785',
        pairedCredential: 'a'.repeat(64),
        pairedCredentialAt: credAt,
      },
    );
    await ds.getRepository(Session).update(
      { id: 'stopped-paired' },
      {
        nodeId: null,
        claimedAt: null,
        leaseExpiresAt: null,
        nodeUrl: null,
        pairedNodeId: 'pod-b',
        pairedNodeUrl: 'http://10.0.0.6:2785',
        pairedCredential: 'b'.repeat(64),
        pairedCredentialAt: credAt,
      },
    );

    const dump = await controller.exportData().then(readExport);
    for (const exported of dump.tables.sessions as unknown as Record<string, unknown>[]) {
      expect(exported).not.toHaveProperty('nodeId');
      expect(exported).not.toHaveProperty('claimedAt');
      expect(exported).not.toHaveProperty('leaseExpiresAt');
      expect(exported).not.toHaveProperty('nodeUrl');
      expect(exported).not.toHaveProperty('pairedNodeId');
      expect(exported).not.toHaveProperty('pairedNodeUrl');
      expect(exported).not.toHaveProperty('pairedCredential');
      expect(exported).not.toHaveProperty('pairedCredentialAt');
    }

    // Inject foreign cluster affinity into the archive payload to prove import ignores it.
    for (const row of dump.tables.sessions as unknown as Record<string, unknown>[]) {
      row.pairedNodeId = 'foreign-cluster-pod';
      row.pairedNodeUrl = 'http://198.51.100.77:2785';
      row.pairedCredential = 'c'.repeat(64);
      row.pairedCredentialAt = '2026-08-06T09:00:00.000Z';
    }

    const res = await controller.importData({ tables: dump.tables });
    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);

    const liveRestored = await ds.getRepository(Session).findOneByOrFail({ id: 'live-paired' });
    expect(liveRestored.nodeId).toBe('pod-a');
    expect(liveRestored.pairedNodeId).toBe('pod-a');
    expect(liveRestored.pairedNodeUrl).toBe('http://10.0.0.5:2785');
    expect(liveRestored.pairedCredential).toBe('a'.repeat(64));
    expect(liveRestored.pairedCredentialAt?.getTime()).toBe(credAt.getTime());

    const stoppedRestored = await ds.getRepository(Session).findOneByOrFail({ id: 'stopped-paired' });
    expect(stoppedRestored.nodeId).toBeNull();
    expect(stoppedRestored.pairedNodeId).toBe('pod-b');
    expect(stoppedRestored.pairedNodeUrl).toBe('http://10.0.0.6:2785');
    expect(stoppedRestored.pairedCredential).toBe('b'.repeat(64));
    expect(stoppedRestored.pairedCredentialAt?.getTime()).toBe(credAt.getTime());

    const unpairedRestored = await ds.getRepository(Session).findOneByOrFail({ id: 'unpaired' });
    expect(unpairedRestored.pairedNodeId).toBeNull();
    expect(unpairedRestored.pairedNodeUrl).toBeNull();
    expect(unpairedRestored.pairedCredential).toBeNull();
    expect(unpairedRestored.pairedCredentialAt).toBeNull();
  });

  it('keeps a stopped session stopped across an export and import', async () => {
    await seedSession('s1');
    await seedSession('s2');
    await ds.getRepository(Session).update({ id: 's1' }, { desiredState: 'stopped' });

    const dump = await controller.exportData().then(readExport);
    const res = await controller.importData({ tables: dump.tables });
    expect(res.warnings).toEqual([]);

    expect((await ds.getRepository(Session).findOneByOrFail({ id: 's1' })).desiredState).toBe('stopped');
    expect((await ds.getRepository(Session).findOneByOrFail({ id: 's2' })).desiredState).toBeNull();
  });

  it('drops the send idempotency claims of a session the restore removes and keeps those of one it restores', async () => {
    await seedSession('s1');
    await seedSession('s2');
    const claims = ds.getRepository(SendIdempotencyKey);
    for (const sessionId of ['s1', 's2']) {
      await claims.save(
        claims.create({
          sessionId,
          idempotencyKey: 'order-42',
          route: 'send-text',
          requestHash: 'h',
          state: 'completed',
          responseBody: { messageId: `sent-by-${sessionId}` },
          expiresAt: new Date(Date.now() + 3_600_000),
        }),
      );
    }
    const both = await controller.exportData().then(readExport);
    const onlyS2 = {
      tables: {
        ...both.tables,
        sessions: (both.tables.sessions as unknown as Array<{ id: string }>).filter(row => row.id === 's2'),
      },
    };

    expect(await controller.importData(onlyS2 as never)).toMatchObject({ imported: true });
    expect((await claims.find()).map(claim => claim.sessionId)).toEqual(['s2']);

    // A later restore that brings s1 back must not answer a retried send with the old stored response.
    expect(await controller.importData({ tables: both.tables })).toMatchObject({ imported: true });
    expect(await claims.findOneBy({ sessionId: 's1' })).toBeNull();
    expect(await claims.findOneBy({ sessionId: 's2' })).not.toBeNull();
  });

  it('carries LIVE claims forward by their remaining time, including a peer node’s', async () => {
    await seedSession('s1');
    await seedSession('s2');
    const dump = await controller.exportData().then(readExport);

    // Only the clock is faked, and it moves only where this test moves it: the import still takes real
    // turns of the event loop, and the margins below are exact whatever the runner's speed.
    const readAt = Date.parse('2026-01-01T00:00:00.000Z');
    jest.useFakeTimers({
      now: readAt,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    // Seeded AFTER the export on purpose: the sessions importer writes 13 columns and none of them is
    // ownership, so the dump cannot carry these values.
    const remainingMs = 1_000;
    await ds.getRepository(Session).update(
      { id: 's1' },
      {
        nodeId: 'node-a',
        claimedAt: new Date(readAt),
        leaseExpiresAt: new Date(readAt + remainingMs),
        nodeUrl: 'http://10.0.0.5:2785',
      },
    );
    // A claim this node does NOT own. The import reads every row with a nodeId, so without the carry
    // it commits a live peer's lease as expired — and `lapsedHeldByOthers` excludes only `nodeId =
    // me`, so the importing node's own takeover sweep is what would then adopt a session whose engine
    // never stopped on the peer.
    await ds.getRepository(Session).update(
      { id: 's2' },
      {
        nodeId: 'node-b',
        claimedAt: new Date(readAt),
        leaseExpiresAt: new Date(readAt + remainingMs * 2),
        nodeUrl: 'http://10.0.0.9:2785',
      },
    );

    // Hold the transaction open past the original expiry, the way a large restore does. Re-binding
    // the stamp verbatim would then commit a lease this request already knows has expired: nodeId
    // still names the live owner, so the row reads as an adoptable orphan to a peer's takeover sweep
    // — a lapse manufactured by the restore, on a claim it observed live moments earlier.
    const realCreate = ds.createQueryRunner.bind(ds);
    let stalled = false;
    jest.spyOn(ds, 'createQueryRunner').mockImplementation(() => {
      const runner = realCreate();
      const realQuery = runner.query.bind(runner) as (...args: unknown[]) => Promise<unknown>;
      runner.query = (async (...args: unknown[]): Promise<unknown> => {
        if (!stalled && typeof args[0] === 'string' && args[0].startsWith('DELETE FROM sessions')) {
          stalled = true;
          // The transaction outlives the remaining time: the clock passes the original expiry here.
          jest.setSystemTime(readAt + remainingMs + 500);
        }
        return realQuery(...args);
      }) as typeof runner.query;
      return runner;
    });

    const res = await controller.importData({ tables: dump.tables });
    jest.restoreAllMocks();
    expect(res.imported).toBe(true);
    expect(stalled).toBe(true);

    const own = await ds.getRepository(Session).findOneByOrFail({ id: 's1' });
    const peer = await ds.getRepository(Session).findOneByOrFail({ id: 's2' });
    const ownLease = new Date(own.leaseExpiresAt as unknown as string).getTime();
    const peerLease = new Date(peer.leaseExpiresAt as unknown as string).getTime();

    expect(own.nodeId).toBe('node-a');
    expect(peer.nodeId).toBe('node-b');
    // Both still in the future: they were live when read, so they must be live when written back.
    expect(ownLease).toBeGreaterThan(Date.now());
    expect(peerLease).toBeGreaterThan(Date.now());
    // Carried, not renewed: each keeps its OWN remaining time rather than being reset to a full TTL,
    // so the restore extends nobody's hold and the two do not collapse onto the same deadline.
    expect(ownLease).toBeLessThanOrEqual(Date.now() + remainingMs);
    expect(peerLease).toBeGreaterThan(ownLease);
  });

  it('holds the ownership loss-detection token for the whole transaction, and releases it', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);

    const events: string[] = [];
    let held = 0;
    const ownership = {
      suspendLossDetection: () => {
        held++;
        events.push('suspend');
        return () => {
          held--;
          events.push('release');
        };
      },
      claimableWhere: () => [],
      heldByOtherNodes: () => Promise.resolve([]),
    };
    // Observe from inside the transaction: the token must already be held by the time rows move.
    const realCreate = ds.createQueryRunner.bind(ds);
    jest.spyOn(ds, 'createQueryRunner').mockImplementation((...args: Parameters<typeof realCreate>) => {
      const runner = realCreate(...args);
      const realQuery = runner.query.bind(runner);
      runner.query = ((...callArgs: Parameters<typeof realQuery>) => {
        if (/DELETE FROM sessions/.test(callArgs[0])) events.push(`delete(held=${held})`);
        return realQuery(...callArgs);
      }) as typeof runner.query;
      return runner;
    });

    const withOwnership = newController(ownership);
    const res = await withOwnership.importData({ tables: dump.tables });
    jest.restoreAllMocks();

    expect(res.imported).toBe(true);
    expect(events).toEqual(['suspend', 'delete(held=1)', 'release']);
    expect(held).toBe(0);
  });

  it('refuses outright when another transaction already holds the connection, before deleting anything', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);

    // better-sqlite3 hands out a SINGLETON runner, so an import started while a session create or
    // delete holds a transaction becomes a SAVEPOINT inside it: its commit issues RELEASE SAVEPOINT,
    // not COMMIT. The result is genuinely indeterminate — the enclosing transaction may commit (the
    // replace lands) or roll back (it vanishes) — so detecting it afterwards cannot produce a
    // truthful answer, and by then every row is already deleted. Refuse before touching anything.
    const outer = ds.createQueryRunner();
    await outer.connect();
    await outer.startTransaction();

    const refusal = await controller.importData({ tables: dump.tables }).catch((e: unknown) => e);
    expect((refusal as ConflictException).getStatus()).toBe(409);
    // The dashboard decides whether to offer the destructive stop-orphans retry by matching this
    // code positively, so which code this refusal carries is a cross-tier contract, not a detail.
    expect((refusal as ConflictException).getResponse()).toMatchObject({ code: 'IMPORT_NESTED_TRANSACTION' });
    // Asserted alongside the code because `message` is the field the dashboard renders when it
    // withholds the retry — dropping it degrades the operator's toast to a bare "HTTP 409".
    expect((refusal as ConflictException).message).toContain('Another database transaction');

    // The decisive assertion: nothing was destroyed on the way to the refusal.
    const survived = await ds.getRepository(Session).findOneBy({ id: 's1' });
    expect(survived).not.toBeNull();

    await outer.rollbackTransaction();
    await outer.release();
  });

  it('runs normally once no other transaction holds the connection', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);

    const outer = ds.createQueryRunner();
    await outer.connect();
    await outer.startTransaction();
    await outer.rollbackTransaction();
    await outer.release();

    await expect(controller.importData({ tables: dump.tables })).resolves.toMatchObject({ imported: true });
  });

  it('refuses a second concurrent import instead of letting two share one transaction', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);

    // Why this matters on the default dialect: BetterSqlite3Driver.createQueryRunner() returns a
    // SINGLETON runner, so two overlapping imports share one transaction. The second startTransaction
    // nests as SAVEPOINT, its commit issues RELEASE SAVEPOINT rather than COMMIT, and a rollback at
    // depth 1 issues a full ROLLBACK — discarding a restore the other call already reported as
    // imported:true.
    //
    // No gating needed to make this deterministic: the first call runs synchronously up to its first
    // await, so the guard must be set before any await for the second call to see it. That ordering
    // is the property under test as much as the 409 is.
    const first = controller.importData({ tables: dump.tables });
    const second = controller.importData({ tables: dump.tables });

    const refusal = await second.catch((e: unknown) => e);
    expect((refusal as ConflictException).getStatus()).toBe(409);
    expect((refusal as ConflictException).getResponse()).toMatchObject({ code: 'IMPORT_ALREADY_RUNNING' });
    expect((refusal as ConflictException).message).toContain('already running');
    await expect(first).resolves.toMatchObject({ imported: true });
  });

  it('accepts an import again once the previous one has finished', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);

    await expect(controller.importData({ tables: dump.tables })).resolves.toMatchObject({ imported: true });
    await expect(controller.importData({ tables: dump.tables })).resolves.toMatchObject({ imported: true });
  });

  // On better-sqlite3 an export's reads share the import's connection, so they would see its
  // uncommitted, possibly rolled-back tables and archive a state that is neither the old nor the new DB.
  it('refuses an export while an import is running', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);

    const importing = controller.importData({ tables: dump.tables });
    const refusal = await controller.exportData().catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(ConflictException);
    expect((refusal as ConflictException).getResponse()).toMatchObject({ code: 'IMPORT_ALREADY_RUNNING' });
    await expect(importing).resolves.toMatchObject({ imported: true });
    await expect(controller.exportData().then(readExport)).resolves.toMatchObject({ counts: { sessions: 1 } });
  });

  it('refuses an import while an export is running', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);

    const exporting = controller.exportData().then(readExport);
    const refusal = await controller.importData({ tables: dump.tables }).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(ConflictException);
    expect((refusal as ConflictException).getResponse()).toMatchObject({ code: 'EXPORT_IN_PROGRESS' });
    await expect(exporting).resolves.toMatchObject({ counts: { sessions: 1 } });
    await expect(controller.importData({ tables: dump.tables })).resolves.toMatchObject({ imported: true });
  });

  it('leaves out child rows of a session created after the sessions table was read', async () => {
    await seedSession('s1');
    await ds
      .getRepository(Template)
      .save(ds.getRepository(Template).create({ id: 't1', sessionId: 's1', name: 'greet', body: 'Hi' }));
    // The export reads each table separately, so a session paired mid-export is missing from the
    // archive while a child row written for it before its table is read is not.
    const query = ds.query.bind(ds);
    jest.spyOn(ds, 'query').mockImplementation(async (...args: Parameters<DataSource['query']>) => {
      const rows: unknown = await query(...args);
      if (args[0] === 'SELECT * FROM sessions') {
        await seedSession('s2');
        await ds
          .getRepository(Template)
          .save(ds.getRepository(Template).create({ id: 't2', sessionId: 's2', name: 'late', body: 'Hi' }));
      }
      return rows;
    });

    const dump = await controller.exportData().then(readExport);
    jest.restoreAllMocks();

    expect(dump.counts).toMatchObject({ sessions: 1, templates: 1 });
    expect((dump.tables.templates as Array<{ id: string }>).map(t => t.id)).toEqual(['t1']);
    await expect(controller.importData({ tables: dump.tables })).resolves.toMatchObject({ imported: true });
  });

  it('releases the loss-detection token even when the transaction never opens', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);

    let held = 0;
    const ownership = {
      suspendLossDetection: () => {
        held++;
        return () => {
          held--;
        };
      },
      heldByOtherNodes: () => Promise.resolve([]),
      claimableWhere: () => [],
    };
    // Stubbed rather than provoked: TypeORM nests a second startTransaction as SAVEPOINT, so no
    // dialect here rejects it today. What is pinned is the STRUCTURE — the pre-body span sits
    // outside the release, so any future throw there would strand the token, and a stranded token
    // disables loss detection for the lifetime of the process, silently.
    const realCreate = ds.createQueryRunner.bind(ds);
    jest.spyOn(ds, 'createQueryRunner').mockImplementation((...args: Parameters<typeof realCreate>) => {
      const runner = realCreate(...args);
      runner.startTransaction = () => Promise.reject(new Error('cannot start a transaction within a transaction'));
      return runner;
    });

    const withOwnership = newController(ownership);
    await expect(withOwnership.importData({ tables: dump.tables })).rejects.toThrow('within a transaction');
    jest.restoreAllMocks();

    expect(held).toBe(0);
  });

  it('releases the loss-detection token even when the query runner cannot be created', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);

    let held = 0;
    const ownership = {
      suspendLossDetection: () => {
        held++;
        return () => {
          held--;
        };
      },
      heldByOtherNodes: () => Promise.resolve([]),
      claimableWhere: () => [],
    };
    jest.spyOn(ds, 'createQueryRunner').mockImplementation(() => {
      throw new Error('no connection available');
    });

    const withOwnership = newController(ownership);
    await expect(withOwnership.importData({ tables: dump.tables })).rejects.toThrow('no connection available');
    jest.restoreAllMocks();

    expect(held).toBe(0);
  });

  describe('gives the query runner back when the transaction never opens', () => {
    const watchRunners = (prepare: (runner: ReturnType<DataSource['createQueryRunner']>) => void) => {
      const releases: jest.SpyInstance[] = [];
      const realCreate = ds.createQueryRunner.bind(ds);
      jest.spyOn(ds, 'createQueryRunner').mockImplementation((...args: Parameters<typeof realCreate>) => {
        const runner = realCreate(...args);
        prepare(runner);
        releases.push(jest.spyOn(runner, 'release'));
        return runner;
      });
      return releases;
    };

    it('when BEGIN fails', async () => {
      await seedSession('s1');
      const dump = await controller.exportData().then(readExport);
      const releases = watchRunners(runner => {
        runner.startTransaction = () => Promise.reject(new Error('BEGIN failed'));
      });

      await expect(controller.importData({ tables: dump.tables })).rejects.toThrow('BEGIN failed');

      expect(releases).toHaveLength(1);
      expect(releases[0]).toHaveBeenCalledTimes(1);
      jest.restoreAllMocks();
    });

    it('when another transaction already holds the connection', async () => {
      await seedSession('s1');
      const dump = await controller.exportData().then(readExport);
      const releases = watchRunners(runner => {
        Object.defineProperty(runner, 'isTransactionActive', { value: true });
      });

      await expect(controller.importData({ tables: dump.tables })).rejects.toMatchObject({
        response: { code: 'IMPORT_NESTED_TRANSACTION' },
      });

      expect(releases).toHaveLength(1);
      expect(releases[0]).toHaveBeenCalledTimes(1);
      jest.restoreAllMocks();
    });

    it('and still reports the failure of BEGIN when giving the runner back fails too', async () => {
      await seedSession('s1');
      const dump = await controller.exportData().then(readExport);
      watchRunners(runner => {
        runner.startTransaction = () => Promise.reject(new Error('BEGIN failed'));
        runner.release = () => Promise.reject(new Error('release failed'));
      });

      await expect(controller.importData({ tables: dump.tables })).rejects.toThrow('BEGIN failed');
      jest.restoreAllMocks();
    });
  });

  it('does not suspend loss detection on a dialect where each query runner has its own connection', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);

    let suspends = 0;
    const ownership = {
      suspendLossDetection: () => {
        suspends++;
        return () => {};
      },
      heldByOtherNodes: () => Promise.resolve([]),
      claimableWhere: () => [],
    };
    // Postgres hands every runner a dedicated pooled client, so the heartbeat cannot see the
    // import's uncommitted DELETE. Suspending there would disable genuine loss detection in exactly
    // the multi-node deployment that depends on it.
    // Only the pre-transaction suspend decision is under test. Flipping the type also switches off
    // the SQLite `$N`→`?` rewrite, so the import itself is expected to fail — that failure is not
    // what this asserts, and the .catch() below is deliberate rather than defensive.
    const realOptions = ds.options;
    Object.defineProperty(ds, 'options', { value: { ...realOptions, type: 'postgres' }, configurable: true });

    const withOwnership = newController(ownership);
    await withOwnership.importData({ tables: dump.tables }).catch(() => undefined);
    Object.defineProperty(ds, 'options', { value: realOptions, configurable: true });

    expect(suspends).toBe(0);
  });

  it('rolls the whole import back when ownership cannot be re-applied, instead of reporting success', async () => {
    await seedSession('s1');
    await ds.getRepository(Session).update({ id: 's1' }, { nodeId: 'node-a', nodeUrl: 'http://10.0.0.5:2785' });
    const dump = await controller.exportData().then(readExport);

    // Fail only the ownership UPDATE, leaving every other statement alone. On PostgreSQL a failed
    // statement aborts the transaction, so a caller that degraded this to a notice and committed
    // anyway would have the COMMIT execute as a ROLLBACK and still answer imported:true.
    const realCreate = ds.createQueryRunner.bind(ds);
    jest.spyOn(ds, 'createQueryRunner').mockImplementation((...args: Parameters<typeof realCreate>) => {
      const runner = realCreate(...args);
      const realQuery = runner.query.bind(runner);
      // Pass EVERY argument through: TypeORM's query builder calls query(sql, params,
      // useStructuredResult) and silently misreads a raw array when the third is dropped.
      runner.query = ((...callArgs: Parameters<typeof realQuery>) =>
        /UPDATE sessions SET "nodeId"/.test(callArgs[0])
          ? Promise.reject(new Error('ownership write failed'))
          : realQuery(...callArgs)) as typeof runner.query;
      return runner;
    });

    const res = await controller.importData({ tables: dump.tables });
    jest.restoreAllMocks();

    expect(res.imported).toBe(false);
    expect(res.warnings.join(' ')).toContain('session ownership');
    // The rollback must have restored the pre-import row, ownership and all.
    const stored = await ds.getRepository(Session).findOneByOrFail({ id: 's1' });
    expect(stored.nodeId).toBe('node-a');
  });

  it('answers imported:false with the real row error when PostgreSQL aborts the transaction', async () => {
    await seedSession('s1');
    await seedSession('s2');
    const dump = await controller.exportData().then(readExport);

    // PostgreSQL semantics on the SQLite harness: the first sessions INSERT fails, and from then on
    // every statement except ROLLBACK fails with 25P02, as it would on an aborted PG transaction.
    // The type flip is what the service keys its PostgreSQL handling on.
    const realOptions = ds.options;
    Object.defineProperty(ds, 'options', { value: { ...realOptions, type: 'postgres' }, configurable: true });
    // better-sqlite3 hands out one runner per DataSource, so the patch is undone on that instance.
    const runner = ds.createQueryRunner();
    const realQuery = runner.query.bind(runner);
    const sessionSettings: string[] = [];
    const locks: string[] = [];
    jest.spyOn(ds, 'createQueryRunner').mockImplementation(() => {
      let aborted = false;
      runner.query = ((...callArgs: Parameters<typeof realQuery>) => {
        const sql = callArgs[0];
        // PostgreSQL accepts the transaction-local settings the import opens with, its advisory lock and its table
        // locks; SQLite has neither SET nor LOCK.
        if (/^SET LOCAL /.test(sql)) {
          sessionSettings.push(sql);
          return Promise.resolve([]);
        }
        if (/^LOCK TABLE |^SELECT pg_advisory_xact_lock/.test(sql)) {
          locks.push(sql);
          return Promise.resolve([]);
        }
        // No session is being deleted.
        if (/^SELECT id FROM (?:"[^"]+"\.)?"?sessions"? WHERE "desiredState"/.test(sql)) return Promise.resolve([]);
        if (aborted && sql !== 'ROLLBACK') {
          return Promise.reject(
            new Error('current transaction is aborted, commands ignored until end of transaction block'),
          );
        }
        if (/INSERT INTO sessions/.test(sql)) {
          aborted = true;
          return Promise.reject(new Error('duplicate key value violates unique constraint "PK_sessions"'));
        }
        return realQuery(...callArgs);
      }) as typeof runner.query;
      return runner;
    });

    let res: Awaited<ReturnType<typeof controller.importData>>;
    try {
      res = await controller.importData({ tables: dump.tables });
    } finally {
      jest.restoreAllMocks();
      runner.query = realQuery;
      Object.defineProperty(ds, 'options', { value: realOptions, configurable: true });
    }

    expect(res.imported).toBe(false);
    expect(res.warnings).toEqual([
      'Failed to import session s1: duplicate key value violates unique constraint "PK_sessions"',
    ]);
    expect((await ds.getRepository(Session).find()).map(s => s.id).sort()).toEqual(['s1', 's2']);
    // The clears scale with the live tables, so the runtime statement timeout is lifted for this
    // transaction (a lock wait keeps its bound).
    expect(sessionSettings).toEqual(['SET LOCAL statement_timeout = 0', 'SET LOCAL lock_timeout = 30000']);
    // An instance written between the import's read of the rows and its delete would be dropped unread, and a session
    // delete, or a write of any of the other tables meanwhile, could deadlock the restore.
    expect(locks).toEqual([
      'SELECT pg_advisory_xact_lock($1, hashtext($2))',
      'LOCK TABLE pacing_chat_spellings IN SHARE ROW EXCLUSIVE MODE',
      'LOCK TABLE templates IN SHARE ROW EXCLUSIVE MODE',
      'LOCK TABLE baileys_stored_messages IN SHARE ROW EXCLUSIVE MODE',
      'LOCK TABLE lid_mappings IN SHARE ROW EXCLUSIVE MODE',
      'LOCK TABLE chat_states IN SHARE ROW EXCLUSIVE MODE',
      'LOCK TABLE plugin_instances IN SHARE ROW EXCLUSIVE MODE',
      'LOCK TABLE conversation_mappings IN EXCLUSIVE MODE',
      'LOCK TABLE sessions IN SHARE ROW EXCLUSIVE MODE',
    ]);
  });

  it('leaves a session that had no claim unclaimed rather than inventing one', async () => {
    await seedSession('s1');

    const dump = await controller.exportData().then(readExport);
    const res = await controller.importData({ tables: dump.tables });
    expect(res.imported).toBe(true);

    const restored = await ds.getRepository(Session).findOneByOrFail({ id: 's1' });
    expect(restored.nodeId).toBeNull();
    expect(restored.leaseExpiresAt).toBeNull();
  });

  it('restores messages and message_batches faithfully — not silently to zero', async () => {
    await seedSession('s1');
    await ds.getRepository(Message).save(
      ds.getRepository(Message).create({
        id: 'm1',
        sessionId: 's1',
        waMessageId: 'WA1',
        chatId: 'c1@s.whatsapp.net',
        chatName: 'Support Chat',
        from: 'a@s.whatsapp.net',
        to: 'b@s.whatsapp.net',
        body: 'hello',
        type: 'text',
        direction: MessageDirection.INCOMING,
        timestamp: 1700000000,
        metadata: { ack: 2 },
        status: MessageStatus.DELIVERED,
      }),
    );
    await ds.getRepository(MessageBatch).save(
      ds.getRepository(MessageBatch).create({
        id: 'b1',
        batchId: 'BATCH1',
        sessionId: 's1',
        status: BatchStatus.COMPLETED,
        messages: [{ chatId: 'c1', type: 'text', content: {} }],
        options: null as never,
        progress: null as never,
        results: null as never,
        currentIndex: 0,
        startedAt: null,
        completedAt: null,
      }),
    );

    const dump = await controller.exportData().then(readExport);
    expect(dump.counts.messages).toBe(1);
    expect(dump.counts.messageBatches).toBe(1);

    const res = await controller.importData({ tables: dump.tables });

    // The whole point of the bug: a valid backup must restore with no warnings and imported:true.
    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    expect(res.counts.messages).toBe(1);
    expect(res.counts.messageBatches).toBe(1);

    // ...and the rows must actually be present after the DELETE+reinsert, with fields intact.
    expect(await ds.getRepository(Message).count()).toBe(1);
    expect(await ds.getRepository(MessageBatch).count()).toBe(1);
    const m = await ds.getRepository(Message).findOneByOrFail({ id: 'm1' });
    expect(m.body).toBe('hello');
    expect(m.waMessageId).toBe('WA1');
    expect(m.chatName).toBe('Support Chat');
    expect(m.from).toBe('a@s.whatsapp.net');
    expect(m.to).toBe('b@s.whatsapp.net');
    expect(m.metadata).toEqual({ ack: 2 });
    const b = await ds.getRepository(MessageBatch).findOneByOrFail({ id: 'b1' });
    expect(b.batchId).toBe('BATCH1');
    expect(b.status).toBe(BatchStatus.COMPLETED);
  });

  // The export is unbounded while the import rides the 25mb body limit, so inline base64 can produce
  // a backup this gateway cannot restore. What bounds it is an aggregate budget, not a blanket strip:
  // a small photo costs nothing and is the ONLY copy when the chat-media archive is off (the default),
  // so dropping it would trade a 413 for silent data loss.
  const withBudget = async (bytes: number, run: () => Promise<void>): Promise<void> => {
    const prev = process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES;
    process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES = String(bytes);
    try {
      await run();
    } finally {
      if (prev === undefined) delete process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES;
      else process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES = prev;
    }
  };

  const exportedMeta = (dump: InfraExportDataResult, id: string): Record<string, unknown> => {
    const row = dump.tables.messages.find(r => r.id === id);
    return (typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : row?.metadata) as Record<string, unknown>;
  };

  it('keeps inline media that fits the export budget — it is the only copy when the archive is off', async () => {
    const base64 = Buffer.from('a small photo, three orders of magnitude under any limit').toString('base64');
    await seedSession('s1');
    await ds.getRepository(Message).save(
      ds.getRepository(Message).create({
        id: 'm-small',
        sessionId: 's1',
        waMessageId: 'WA-SMALL',
        chatId: 'c1@s.whatsapp.net',
        from: 'a@s.whatsapp.net',
        to: 'b@s.whatsapp.net',
        body: null as never,
        type: 'image',
        direction: MessageDirection.INCOMING,
        timestamp: 1700000000,
        metadata: { media: { mimetype: 'image/jpeg', data: base64 }, ack: 2 },
        status: MessageStatus.DELIVERED,
      }),
    );

    await withBudget(1_000_000, async () => {
      const meta = exportedMeta(await controller.exportData().then(readExport), 'm-small');
      expect(meta.media).toEqual({ mimetype: 'image/jpeg', data: base64 });
    });
  });

  it('never strips a URL-referenced payload — `data` holds either base64 OR a URL', async () => {
    // message.service.ts persists `data: base64 || dto.url!`, and the URL form is the only one the
    // Swagger examples offer. A URL is a pointer, not bytes: stripping it destroys the reference and
    // reports a sizeBytes that is Buffer.byteLength of URL text read as base64 — the size of nothing.
    const url = 'https://cdn.example.com/promo.png';
    await seedSession('s1');
    await ds.getRepository(Message).save(
      ds.getRepository(Message).create({
        id: 'm-url',
        sessionId: 's1',
        waMessageId: 'WA-URL',
        chatId: 'c1@s.whatsapp.net',
        from: 'a@s.whatsapp.net',
        to: 'b@s.whatsapp.net',
        body: null as never,
        type: 'image',
        direction: MessageDirection.OUTGOING,
        timestamp: 1700000000,
        metadata: { media: { mimetype: 'image/png', filename: 'promo.png', data: url } },
        status: MessageStatus.SENT,
      }),
    );

    // Budget of zero: everything strippable WOULD be stripped, so surviving proves the URL guard.
    await withBudget(0, async () => {
      const meta = exportedMeta(await controller.exportData().then(readExport), 'm-url');
      expect(meta.media).toEqual({ mimetype: 'image/png', filename: 'promo.png', data: url });
    });
  });

  it('never strips a URL whose scheme is uppercase — both engines fetch it, so it is a pointer too', async () => {
    // `@IsUrl()` accepts it and both adapters match the scheme case-insensitively (wwebjs-messaging.ts
    // `isHttpUrl`, baileys-messaging.ts `resolveMediaBuffer`), so this URL sends successfully and the
    // row is its only record. Classifying it as bytes destroys that reference for good.
    const url = 'HTTPS://cdn.example.com/PROMO.png';
    await seedSession('s1');
    await ds.getRepository(Message).save(
      ds.getRepository(Message).create({
        id: 'm-url-upper',
        sessionId: 's1',
        waMessageId: 'WA-URL-UPPER',
        chatId: 'c1@s.whatsapp.net',
        from: 'a@s.whatsapp.net',
        to: 'b@s.whatsapp.net',
        body: null as never,
        type: 'image',
        direction: MessageDirection.OUTGOING,
        timestamp: 1700000000,
        metadata: { media: { mimetype: 'image/png', filename: 'promo.png', data: url } },
        status: MessageStatus.SENT,
      }),
    );

    await withBudget(0, async () => {
      const meta = exportedMeta(await controller.exportData().then(readExport), 'm-url-upper');
      expect(meta.media).toEqual({ mimetype: 'image/png', filename: 'promo.png', data: url });
    });
  });

  it('spends the export budget on the newest media first', async () => {
    // `SELECT *` has no ORDER BY, so the rows arrive in rowid order on SQLite — oldest first, the
    // exact inverse of what a backup wants. Both photos fit alone; only one fits the budget.
    const olderPhoto = Buffer.from('o'.repeat(600)).toString('base64');
    const newerPhoto = Buffer.from('n'.repeat(600)).toString('base64');
    await seedSession('s1');
    const seedPhoto = async (id: string, timestamp: number, data: string): Promise<void> => {
      await ds.getRepository(Message).save(
        ds.getRepository(Message).create({
          id,
          sessionId: 's1',
          waMessageId: `WA-${id}`,
          chatId: 'c1@s.whatsapp.net',
          from: 'a@s.whatsapp.net',
          to: 'b@s.whatsapp.net',
          body: null as never,
          type: 'image',
          direction: MessageDirection.INCOMING,
          timestamp,
          metadata: { media: { mimetype: 'image/jpeg', data } },
          status: MessageStatus.DELIVERED,
        }),
      );
    };
    // Inserted oldest-first, which is also how SQLite hands them back.
    await seedPhoto('m-older', 1700000000, olderPhoto);
    await seedPhoto('m-newer', 1800000000, newerPhoto);

    await withBudget(Buffer.byteLength(newerPhoto, 'utf8'), async () => {
      const dump = await controller.exportData().then(readExport);
      expect(exportedMeta(dump, 'm-newer').media).toEqual({ mimetype: 'image/jpeg', data: newerPhoto });
      expect(exportedMeta(dump, 'm-older').media).toMatchObject({ omitted: true });
    });
  });

  it('does not 500 the export when a metadata column holds the JSON text `null`', async () => {
    // The import accepts a hand-edited archive verbatim (table-importers.ts), so this row is
    // reachable — and `JSON.parse('null')` returns null, whose `.media` read throws.
    await seedSession('s1');
    await ds.query(
      `INSERT INTO messages (id, "sessionId", "waMessageId", "chatId", "from", "to", body, type, direction, timestamp, metadata, status, "createdAt")
       VALUES ('m-null', 's1', 'WA-NULL', 'c1@s.whatsapp.net', 'a@x', 'b@x', 'hi', 'text', 'incoming', 1700000000, 'null', 'delivered', '2026-01-01T00:00:00.000Z')`,
    );

    await withBudget(0, async () => {
      const dump = await controller.exportData().then(readExport);
      expect(dump.tables.messages.find(r => r.id === 'm-null')?.metadata).toBe('null');
    });
  });

  it('drops inline media past the export budget, leaving the omitted marker and the rest intact', async () => {
    // The marker shape is the engine's own (capInboundMedia), so a restored row is indistinguishable
    // from one whose media was skipped on the way in: the schema survives, only the pixels go.
    const base64 = Buffer.from('not really a jpeg, but bytes all the same').toString('base64');
    await seedSession('s1');
    await ds.getRepository(Message).save(
      ds.getRepository(Message).create({
        id: 'm-media',
        sessionId: 's1',
        waMessageId: 'WA-MEDIA',
        chatId: 'c1@s.whatsapp.net',
        from: 'a@s.whatsapp.net',
        to: 'b@s.whatsapp.net',
        body: null as never,
        type: 'image',
        direction: MessageDirection.INCOMING,
        timestamp: 1700000000,
        metadata: { media: { mimetype: 'image/jpeg', filename: 'holiday.jpg', data: base64 }, ack: 2 },
        status: MessageStatus.DELIVERED,
      }),
    );

    let dump!: InfraExportDataResult;
    await withBudget(0, async () => {
      dump = await controller.exportData().then(readExport);
    });
    const exported = dump.tables.messages.find(r => r.id === 'm-media');
    const meta = exportedMeta(dump, 'm-media') as { media: Record<string, unknown>; ack: number };

    expect(meta.media).not.toHaveProperty('data');
    expect(meta.media).toEqual({
      mimetype: 'image/jpeg',
      filename: 'holiday.jpg',
      omitted: true,
      sizeBytes: Buffer.byteLength(base64, 'base64'),
    });
    // Everything else on the row, and everything else in metadata, is untouched.
    expect(meta.ack).toBe(2);
    expect(exported?.type).toBe('image');
    expect(exported?.waMessageId).toBe('WA-MEDIA');

    // The count is what tells a truncated backup from a complete one: the marker alone is
    // indistinguishable from media that was never downloaded in the first place.
    expect(dump.omittedInlineMedia).toEqual({ messages: 1, messageBatches: 0 });

    // And the backup still restores.
    const res = await controller.importData({ tables: dump.tables });
    expect(res.imported).toBe(true);
    const restored = await ds.getRepository(Message).findOneByOrFail({ id: 'm-media' });
    expect(restored.metadata).toEqual({
      media: {
        mimetype: 'image/jpeg',
        filename: 'holiday.jpg',
        omitted: true,
        sizeBytes: Buffer.byteLength(base64, 'base64'),
      },
      ack: 2,
    });
  });

  it('drops base64 from a bulk batch past the budget but keeps its URL and descriptive fields', async () => {
    // message_batches carries the whole outbound list, base64 included, for the WHOLE duration of a
    // run — stripBatchMediaPayloads only fires on the four terminal transitions. So the export has to
    // bound it too, or the 413 the messages strip was written for simply arrives by another route.
    await seedSession('s1');
    await ds.getRepository(MessageBatch).save(
      ds.getRepository(MessageBatch).create({
        id: 'b-media',
        batchId: 'BATCH-MEDIA',
        sessionId: 's1',
        status: BatchStatus.PROCESSING,
        messages: [
          {
            chatId: 'c1',
            type: 'image',
            content: { image: { base64: 'QUJDREVG', mimetype: 'image/png', caption: 'hi' } },
          },
          {
            chatId: 'c2',
            type: 'image',
            content: { image: { url: 'https://cdn.example.com/x.png', mimetype: 'image/png' } },
          },
        ] as never,
        options: null as never,
        progress: null as never,
        results: null as never,
        currentIndex: 0,
        startedAt: null,
        completedAt: null,
      }),
    );

    await withBudget(0, async () => {
      const dump = await controller.exportData().then(readExport);
      const row = dump.tables.messageBatches.find(r => r.id === 'b-media');
      const msgs = (typeof row?.messages === 'string' ? JSON.parse(row.messages) : row?.messages) as Array<{
        content: { image: Record<string, unknown> };
      }>;
      expect(msgs[0].content.image).not.toHaveProperty('base64');
      expect(msgs[0].content.image).toMatchObject({ mimetype: 'image/png', caption: 'hi' });
      expect(msgs[1].content.image).toEqual({ url: 'https://cdn.example.com/x.png', mimetype: 'image/png' });
      // Attributed to the batches arm, not lumped in with messages — an operator restoring this needs
      // to know WHICH history came back without its media.
      expect(dump.omittedInlineMedia).toEqual({ messages: 0, messageBatches: 1 });
    });
  });

  it('spends the export budget on the newest bulk batch first', async () => {
    // Same defect the `messages` pass was fixed for: `SELECT *` has no ORDER BY, so on SQLite the
    // batches arrive oldest-first and an exhausted budget keeps the stalest run's payloads.
    const olderPayload = Buffer.from('o'.repeat(600)).toString('base64');
    const newerPayload = Buffer.from('n'.repeat(600)).toString('base64');
    await seedSession('s1');
    const seedBatch = async (id: string, createdAt: string, base64: string): Promise<void> => {
      await ds.getRepository(MessageBatch).save(
        ds.getRepository(MessageBatch).create({
          id,
          batchId: `BATCH-${id}`,
          sessionId: 's1',
          status: BatchStatus.PROCESSING,
          messages: [{ chatId: 'c1', type: 'image', content: { image: { base64, mimetype: 'image/png' } } }] as never,
          options: null as never,
          progress: null as never,
          results: null as never,
          currentIndex: 0,
          startedAt: null,
          completedAt: null,
        }),
      );
      // `created_at` is a @CreateDateColumn, so it cannot be seeded through the entity.
      await ds.query(`UPDATE message_batches SET created_at = ? WHERE id = ?`, [createdAt, id]);
    };
    // Inserted oldest-first, which is also how SQLite hands them back.
    await seedBatch('b-older', '2026-01-01T00:00:00.000Z', olderPayload);
    await seedBatch('b-newer', '2026-06-01T00:00:00.000Z', newerPayload);

    const batchImage = (dump: InfraExportDataResult, id: string): Record<string, unknown> => {
      const row = dump.tables.messageBatches.find(r => r.id === id);
      const msgs = (typeof row?.messages === 'string' ? JSON.parse(row.messages) : row?.messages) as Array<{
        content: { image: Record<string, unknown> };
      }>;
      return msgs[0].content.image;
    };

    await withBudget(Buffer.byteLength(newerPayload, 'utf8'), async () => {
      const dump = await controller.exportData().then(readExport);
      expect(batchImage(dump, 'b-newer')).toEqual({ base64: newerPayload, mimetype: 'image/png' });
      expect(batchImage(dump, 'b-older')).not.toHaveProperty('base64');
    });
  });

  it('reads the media tables in chunks yet exports what a whole-table read did', async () => {
    // Mixed sizes, tied timestamps, recency keys that are not finite (text in a bigint column, a
    // created_at no parser accepts), URL pointers, rows without media, one payload bigger than a
    // whole chunk, and ids that do not follow insertion order: everything the newest-first order and
    // the first-fit spending of the budget depend on.
    await seedSession('s1');
    const photo = (bytes: number): string => Buffer.alloc(bytes, 7).toString('base64');
    await ds.transaction(async manager => {
      for (let i = 0; i < 450; i++) {
        const timestamp = i % 37 === 0 ? null : i % 41 === 0 ? 'not-a-number' : 1_700_000_000 + (i % 50);
        const data =
          i === 200
            ? photo(1_200_000)
            : i % 61 === 0
              ? 'https://cdn.example.com/p.png'
              : photo(((i * 7919) % 6000) + 1);
        const metadata = i % 53 === 0 ? null : JSON.stringify({ media: { mimetype: 'image/jpeg', data } });
        await manager.query(
          `INSERT INTO messages (id, "sessionId", "waMessageId", "chatId", "from", "to", type, direction, timestamp, metadata, status, "createdAt")
           VALUES (?, 's1', ?, 'c1', 'a', 'b', 'image', 'incoming', ?, ?, 'delivered', '2026-01-01T00:00:00.000Z')`,
          [`m-${(i * 7) % 450}`, `WA-${i}`, timestamp, metadata],
        );
      }
      for (let i = 0; i < 12; i++) {
        const createdAt = i % 5 === 0 ? 'garbage' : `2026-0${1 + (i % 3)}-01 00:00:00`;
        const messages = JSON.stringify([
          { chatId: 'c1', type: 'image', content: { image: { base64: photo(500 + i * 700), mimetype: 'image/png' } } },
        ]);
        await manager.query(
          `INSERT INTO message_batches (id, batch_id, session_id, status, messages, current_index, created_at, updated_at)
           VALUES (?, ?, 's1', 'processing', ?, 0, ?, ?)`,
          [`b-${(i * 5) % 12}`, `BATCH-${i}`, messages, createdAt, createdAt],
        );
      }
    });

    // The export as it was: each media table read whole, then the shared budget spent over a
    // newest-first copy with a non-finite key read as 0, messages before batches.
    const wholeTableExport = async (budgetBytes: number) => {
      let spent = 0;
      const tables: Record<string, unknown[]> = {};
      const omitted = { messages: 0, messageBatches: 0 };
      for (const entry of EXPORT_TABLES) {
        const media = entry.inlineMedia;
        if (!media) continue;
        const rows = await ds.query<never[]>(`SELECT * FROM ${entry.table}`);
        entry.afterRead?.(rows);
        const key = (row: never): number => {
          const value = media.newestFirst(row);
          return Number.isFinite(value) ? value : 0;
        };
        for (const row of [...rows].sort((a, b) => key(b) - key(a))) {
          media.strip(row, bytes => {
            if (spent + bytes > budgetBytes) {
              omitted[media.bucket] += 1;
              return true;
            }
            spent += bytes;
            return false;
          });
        }
        tables[entry.key] = rows;
      }
      return { tables, omitted };
    };

    const omittedByBudget: unknown[] = [];
    for (const budget of [0, 150_000, 1_700_000, 1_760_000, 10_000_000]) {
      await withBudget(budget, async () => {
        const expected = await wholeTableExport(budget);
        const watched = watchExportReads();
        const dump = await controller.exportData().then(readExport);
        const reads = watched.statements();
        watched.restore();

        expect(dump.tables.messages).toEqual(expected.tables.messages);
        expect(dump.tables.messageBatches).toEqual(expected.tables.messageBatches);
        expect(dump.omittedInlineMedia).toEqual(expected.omitted);
        expect(dump.counts).toMatchObject({ messages: 450, messageBatches: 12 });
        expect(dump.skippedTables).toEqual([]);
        expect(reads).not.toContain('SELECT * FROM messages');
        expect(reads).not.toContain('SELECT * FROM message_batches');
        expect(reads.filter(sql => sql.startsWith('SELECT * FROM messages WHERE id IN')).length).toBeGreaterThan(2);
        omittedByBudget.push(expected.omitted);
      });
    }
    // The budgets above make both tables keep some payloads and drop others, not just all or nothing.
    expect(omittedByBudget).toEqual([
      { messages: 434, messageBatches: 12 },
      { messages: 392, messageBatches: 12 },
      { messages: 7, messageBatches: 12 },
      { messages: 1, messageBatches: 5 },
      { messages: 0, messageBatches: 0 },
    ]);
  });

  it('redacts plugin instance secrets by default and restores safely with regenerated secrets disabled', async () => {
    await seedSession('s1');
    await ds.getRepository(PluginInstance).save(
      ds.getRepository(PluginInstance).create({
        id: 'chatwoot:acct1',
        pluginId: 'chatwoot',
        instanceId: 'acct1',
        sessionScope: 's1',
        secret: 'hmac-secret',
        verifyToken: 'verify-tok',
        config: {
          baseUrl: 'https://x',
          apiToken: 'top-secret-token',
          nested: { publicKey: 'pub', clientSecret: 'nested-secret' },
        },
        enabled: true,
      }),
    );
    await ds.getRepository(PluginInstance).save(
      ds.getRepository(PluginInstance).create({
        id: 'unloaded-plugin:acct2',
        pluginId: 'unloaded-plugin',
        instanceId: 'acct2',
        sessionScope: 's1',
        secret: 'other-secret',
        verifyToken: 'other-vt',
        config: { unknownKey: 'maybe-secret' },
        enabled: true,
      }),
    );
    await ds.getRepository(IntegrationDeliveryFailure).save(
      ds.getRepository(IntegrationDeliveryFailure).create({
        direction: 'outbound',
        pluginId: 'chatwoot',
        instanceId: 'acct1',
        sessionId: 's1',
        deliveryId: 'd1',
        attempts: 3,
        lastError: 'boom',
        payload: { foo: 'bar' },
        redriven: false,
      }),
    );

    const loader = {
      getPlugin: (id: string) =>
        id === 'chatwoot'
          ? {
              manifest: {
                id: 'chatwoot',
                configSchema: {
                  type: 'object',
                  properties: {
                    baseUrl: { type: 'string' },
                    apiToken: { type: 'string', secret: true },
                    nested: {
                      type: 'object',
                      properties: {
                        publicKey: { type: 'string' },
                        clientSecret: { type: 'string', secret: true },
                      },
                    },
                  },
                },
              },
            }
          : undefined,
    };
    const moduleRef = {
      get: jest.fn((token: unknown) => (token === PluginLoaderService ? loader : undefined)),
    };
    const scopedController = new InfraDataController(
      new InfraDataService(cfg as never, ds, undefined, undefined, undefined, undefined, undefined, moduleRef as never),
    );

    const dump = await scopedController.exportData().then(readExport);
    expect(dump.counts.pluginInstances).toBe(2);
    expect(dump.counts.integrationDeliveryFailures).toBe(1);

    const exportedChatwoot = dump.tables.pluginInstances.find(r => r.id === 'chatwoot:acct1')!;
    expect('secret' in exportedChatwoot).toBe(false);
    expect('verifyToken' in exportedChatwoot).toBe(false);
    const parsedConfig: unknown =
      typeof exportedChatwoot.config === 'string' ? JSON.parse(exportedChatwoot.config) : exportedChatwoot.config;
    expect(parsedConfig).toEqual({ baseUrl: 'https://x', nested: { publicKey: 'pub' } });
    expect(JSON.stringify(exportedChatwoot)).not.toContain('***');
    expect(JSON.stringify(exportedChatwoot)).not.toContain('hmac-secret');
    expect(JSON.stringify(exportedChatwoot)).not.toContain('top-secret-token');
    expect(JSON.stringify(exportedChatwoot)).not.toContain('nested-secret');

    const exportedUnloaded = dump.tables.pluginInstances.find(r => r.id === 'unloaded-plugin:acct2')!;
    expect('secret' in exportedUnloaded).toBe(false);
    expect('verifyToken' in exportedUnloaded).toBe(false);
    expect('config' in exportedUnloaded).toBe(false);

    const res = await scopedController.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    expect(res.counts.pluginInstances).toBe(2);
    expect(res.counts.integrationDeliveryFailures).toBe(1);
    expect(res.notices.some(n => n.includes('chatwoot:acct1') && n.includes('unloaded-plugin:acct2'))).toBe(true);

    const pi1 = await ds.getRepository(PluginInstance).findOneByOrFail({ id: 'chatwoot:acct1' });
    expect(pi1.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(pi1.secret).not.toBe('hmac-secret');
    expect(pi1.secret).not.toBe('***');
    expect(pi1.verifyToken).toBeNull();
    expect(pi1.enabled).toBe(false);
    expect(pi1.config).toEqual({ baseUrl: 'https://x', nested: { publicKey: 'pub' } });

    const pi2 = await ds.getRepository(PluginInstance).findOneByOrFail({ id: 'unloaded-plugin:acct2' });
    expect(pi2.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(pi2.verifyToken).toBeNull();
    expect(pi2.enabled).toBe(false);
    expect(pi2.config).toBeNull();

    const dlf = await ds.getRepository(IntegrationDeliveryFailure).findOneByOrFail({ deliveryId: 'd1' });
    expect(dlf.lastError).toBe('boom');
    expect(dlf.payload).toEqual({ foo: 'bar' });
  });

  it('round-trips plugin instance secrets when includePluginSecrets=true opt-in is passed', async () => {
    await seedSession('s1');
    await ds.getRepository(PluginInstance).save(
      ds.getRepository(PluginInstance).create({
        id: 'chatwoot:acct1',
        pluginId: 'chatwoot',
        instanceId: 'acct1',
        sessionScope: 's1',
        secret: 'hmac-secret',
        verifyToken: 'verify-tok',
        config: { baseUrl: 'https://x', apiToken: 'top-secret-token' },
        enabled: true,
      }),
    );

    const dump = await controller.exportData('true').then(readExport);
    expect(dump.counts.pluginInstances).toBe(1);
    expect(dump.tables.pluginInstances[0].secret).toBe('hmac-secret');
    expect(dump.tables.pluginInstances[0].verifyToken).toBe('verify-tok');

    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    expect(res.notices.some(n => n.includes('plugin instance'))).toBe(false);

    const pi = await ds.getRepository(PluginInstance).findOneByOrFail({ id: 'chatwoot:acct1' });
    expect(pi.secret).toBe('hmac-secret');
    expect(pi.verifyToken).toBe('verify-tok');
    expect(pi.enabled).toBe(true);
    expect(pi.config).toEqual({ baseUrl: 'https://x', apiToken: 'top-secret-token' });
  });

  it.each(['1', 'yes', '', 'TRUE', 'false ', ['true', 'false'] as unknown as string])(
    'rejects malformed includePluginSecrets=%j with 400 BadRequestException',
    async badValue => {
      await expect(controller.exportData(badValue)).rejects.toThrow(BadRequestException);
    },
  );

  it('keeps plugin instance secrets redacted when includePluginSecrets=false and fails closed on empty schema or malformed secret-item array', async () => {
    await seedSession('s1');
    await ds.getRepository(PluginInstance).save(
      ds.getRepository(PluginInstance).create({
        id: 'chatwoot:acct-arr',
        pluginId: 'chatwoot',
        instanceId: 'acct-arr',
        sessionScope: 's1',
        secret: 'hmac-secret',
        verifyToken: 'verify-tok',
        config: {
          baseUrl: 'https://x',
          // Malformed non-array stored under an array-of-secrets schema field must still be deleted.
          secretTokens: 'not-an-array-but-secret',
        },
        enabled: true,
      }),
    );
    await ds.getRepository(PluginInstance).save(
      ds.getRepository(PluginInstance).create({
        id: 'empty-schema:acct-empty',
        pluginId: 'empty-schema',
        instanceId: 'acct-empty',
        sessionScope: 's1',
        secret: 'other-secret',
        verifyToken: 'other-vt',
        config: { opaqueToken: 'must-not-leak' },
        enabled: true,
      }),
    );

    const loader = {
      getPlugin: (id: string) => {
        if (id === 'chatwoot') {
          return {
            manifest: {
              id: 'chatwoot',
              configSchema: {
                type: 'object',
                properties: {
                  baseUrl: { type: 'string' },
                  secretTokens: { type: 'array', items: { type: 'string', secret: true } },
                },
              },
            },
          };
        }
        if (id === 'empty-schema') {
          return {
            manifest: {
              id: 'empty-schema',
              configSchema: { type: 'object', properties: {} },
            },
          };
        }
        return undefined;
      },
    };
    const moduleRef = {
      get: jest.fn((token: unknown) => (token === PluginLoaderService ? loader : undefined)),
    };
    const scopedController = new InfraDataController(
      new InfraDataService(cfg as never, ds, undefined, undefined, undefined, undefined, undefined, moduleRef as never),
    );

    const dump = await scopedController.exportData('false').then(readExport);
    const chatwoot = dump.tables.pluginInstances.find(r => r.id === 'chatwoot:acct-arr')!;
    expect('secret' in chatwoot).toBe(false);
    expect('verifyToken' in chatwoot).toBe(false);
    const parsedConfig: unknown = typeof chatwoot.config === 'string' ? JSON.parse(chatwoot.config) : chatwoot.config;
    expect(parsedConfig).toEqual({ baseUrl: 'https://x' });

    const emptySchema = dump.tables.pluginInstances.find(r => r.id === 'empty-schema:acct-empty')!;
    expect('secret' in emptySchema).toBe(false);
    expect('verifyToken' in emptySchema).toBe(false);
    expect('config' in emptySchema).toBe(false);
  });

  // conversation_mappings' map() was never invoked by any prior test — a param transcription slip
  // (e.g. swapping pluginId/instanceId) would leave the whole suite green. Every mapped column gets
  // a distinct value so a swap of any two adjacent params is guaranteed to flip an assertion.
  it('round-trips conversation mappings (handover state survives a restore)', async () => {
    await seedSession('s1');
    const cmRepo = ds.getRepository(ConversationMapping);
    await cmRepo.save(
      cmRepo.create({
        sessionId: 's1',
        chatId: '628111@s.whatsapp.net',
        pluginId: 'chatwoot',
        instanceId: 'acct1',
        providerConversationId: 'conv-42',
        handoverState: 'human',
        metadata: { agent: 'alice' },
      }),
    );

    const dump = await controller.exportData().then(readExport);
    expect(dump.counts.conversationMappings).toBe(1);

    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    expect(res.counts.conversationMappings).toBe(1);

    const restored = await cmRepo.findOneByOrFail({ chatId: '628111@s.whatsapp.net' });
    expect(restored.sessionId).toBe('s1');
    expect(restored.chatId).toBe('628111@s.whatsapp.net');
    expect(restored.pluginId).toBe('chatwoot');
    expect(restored.instanceId).toBe('acct1');
    expect(restored.providerConversationId).toBe('conv-42');
    expect(restored.handoverState).toBe('human');
    expect(restored.metadata).toEqual({ agent: 'alice' });
  });

  // webhook_delivery_failures' map() was never invoked by any prior test either — same risk as
  // conversation_mappings above. Every mapped column gets a distinct value for the same reason.
  it('round-trips webhook delivery failures (webhook DLQ survives a restore)', async () => {
    await seedSession('s1');
    const wdfRepo = ds.getRepository(WebhookDeliveryFailure);
    await wdfRepo.save(
      wdfRepo.create({
        webhookId: 'w1',
        sessionId: 's1',
        event: 'message',
        url: 'https://example.com/hook',
        idempotencyKey: 'idem-1',
        deliveryId: 'dlv-7',
        attempts: 5,
        lastStatusCode: 502,
        lastError: 'Bad Gateway',
      }),
    );

    const dump = await controller.exportData().then(readExport);
    expect(dump.counts.webhookDeliveryFailures).toBe(1);

    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    expect(res.counts.webhookDeliveryFailures).toBe(1);

    const restored = await wdfRepo.findOneByOrFail({ deliveryId: 'dlv-7' });
    expect(restored.webhookId).toBe('w1');
    expect(restored.sessionId).toBe('s1');
    expect(restored.event).toBe('message');
    expect(restored.url).toBe('https://example.com/hook');
    expect(restored.idempotencyKey).toBe('idem-1');
    expect(restored.deliveryId).toBe('dlv-7');
    expect(restored.attempts).toBe(5);
    expect(restored.lastStatusCode).toBe(502);
    expect(restored.lastError).toBe('Bad Gateway');
  });

  it('round-trips the ingress dispatch-lifecycle columns so a restored pending event still replays', async () => {
    await seedSession('s1');
    const ingressRepo = ds.getRepository(IngressEvent);
    // A pending event (still carrying its payload, awaiting reconciler replay) and a retired one
    // (dispatch outcome recorded, payload slimmed to NULL).
    await ingressRepo.save(
      ingressRepo.create({
        id: 'ie-pending',
        instanceId: 'acct1',
        pluginId: 'chatwoot',
        providerDeliveryId: 'dlv-1',
        route: 'chatwoot/acct1',
        payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
        payloadHash: 'abc123',
        sessionId: 's1',
        dispatchState: 'pending',
        dispatchAttempts: 2,
        lastDispatchAt: new Date('2026-01-02T03:04:05.000Z'),
      }),
    );
    await ingressRepo.save(
      ingressRepo.create({
        id: 'ie-retired',
        instanceId: 'acct1',
        pluginId: 'chatwoot',
        providerDeliveryId: 'dlv-2',
        route: 'chatwoot/acct1',
        payload: null,
        payloadHash: 'def456',
        sessionId: 's1',
        dispatchState: 'dispatched',
        dispatchAttempts: 1,
        lastDispatchAt: new Date('2026-01-02T03:04:05.000Z'),
      }),
    );

    const dump = await controller.exportData().then(readExport);
    expect(dump.counts.ingressEvents).toBe(2);

    await ingressRepo.clear();
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    expect(res.counts.ingressEvents).toBe(2);

    // A restored 'pending' row that lost its dispatchState would read as NULL ("not watched"): the
    // reconciler would never replay it while the dedup key still blocked the provider's retry.
    const pending = await ingressRepo.findOneByOrFail({ id: 'ie-pending' });
    expect(pending.dispatchState).toBe('pending');
    expect(pending.dispatchAttempts).toBe(2);
    expect(pending.lastDispatchAt).toEqual(new Date('2026-01-02T03:04:05.000Z'));
    expect(pending.payloadHash).toBe('abc123');
    expect(pending.payload).toEqual({ headers: {}, query: {}, body: '{}', rawBody: '{}' });
    // These columns were never pinned before — the map() param order is the whole point of the
    // descriptor, and each value here is distinct so a swap of any two adjacent params fails.
    expect(pending.instanceId).toBe('acct1');
    expect(pending.pluginId).toBe('chatwoot');
    expect(pending.providerDeliveryId).toBe('dlv-1');
    expect(pending.route).toBe('chatwoot/acct1');
    expect(pending.sessionId).toBe('s1');

    const retired = await ingressRepo.findOneByOrFail({ id: 'ie-retired' });
    expect(retired.dispatchState).toBe('dispatched');
    expect(retired.payloadHash).toBe('def456');
    expect(retired.providerDeliveryId).toBe('dlv-2');
    // A retired payload must stay NULL — re-materializing it as '{}' would make the slimmed dedup
    // row read as a pending event with an empty body.
    expect(retired.payload).toBeNull();
  });

  it('imports a pre-lifecycle backup (no dispatch columns) as not-watched legacy rows', async () => {
    await seedSession('s1');
    const res = await controller.importData({
      tables: {
        ingressEvents: [
          {
            id: 'ie-legacy',
            instanceId: 'acct1',
            pluginId: 'chatwoot',
            providerDeliveryId: 'dlv-9',
            route: 'chatwoot/acct1',
            payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
            sessionId: 's1',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ] as never,
      },
    });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    // Columns absent from an older backup import as NULL/0 — the same "not watched" reading legacy
    // rows have by design (the reconciler never sweeps them, so an upgrade can't mass-replay history).
    const legacy = await ds.getRepository(IngressEvent).findOneByOrFail({ id: 'ie-legacy' });
    expect(legacy.dispatchState).toBeNull();
    expect(legacy.dispatchAttempts).toBe(0);
    expect(legacy.lastDispatchAt).toBeNull();
    expect(legacy.payloadHash).toBeNull();
  });

  it('rolls back and reports imported:false when a row fails — existing data is preserved', async () => {
    // Pre-existing data that must survive a failed import.
    await seedSession('s1');
    await ds.getRepository(Message).save(
      ds.getRepository(Message).create({
        id: 'm1',
        sessionId: 's1',
        waMessageId: 'WA1',
        chatId: 'c1',
        from: 'a',
        to: 'b',
        body: 'keep me',
        type: 'text',
        direction: MessageDirection.INCOMING,
        status: MessageStatus.DELIVERED,
      }),
    );

    // A backup whose message row is malformed (missing the non-null from/to) must fail the whole import.
    const res = await controller.importData({
      tables: {
        sessions: [{ id: 's2', name: 'imported', status: 'ready' }] as never,
        messages: [
          { id: 'mX', sessionId: 's2', chatId: 'c', type: 'text', direction: 'incoming', status: 'sent' },
        ] as never,
      },
    });

    expect(res.imported).toBe(false);
    expect(res.warnings.length).toBeGreaterThan(0);

    // The destructive DELETE must have been rolled back — original data intact, nothing from the bad import.
    expect(await ds.getRepository(Message).count()).toBe(1);
    expect((await ds.getRepository(Message).findOneByOrFail({ id: 'm1' })).body).toBe('keep me');
    expect(await ds.getRepository(Session).findOneBy({ id: 's2' })).toBeNull();
  });

  it('refuses an empty/garbage backup — does not wipe existing data (#488)', async () => {
    await seedSession('s1');
    await ds.getRepository(Message).save(
      ds.getRepository(Message).create({
        id: 'm1',
        sessionId: 's1',
        chatId: 'c1',
        from: 'a',
        to: 'b',
        body: 'keep me',
        type: 'text',
        direction: MessageDirection.INCOMING,
        status: MessageStatus.DELIVERED,
      }),
    );

    // A wrong/empty file (no rows to restore) must NOT commit the all-rows DELETE and report success.
    const res = await controller.importData({ tables: {} });

    expect(res.imported).toBe(false);
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(await ds.getRepository(Session).count()).toBe(1);
    expect(await ds.getRepository(Message).count()).toBe(1);
  });

  it('refuses a backup whose template names of one session differ only by NUL, before any teardown', async () => {
    await seedSession('s1');

    // The restore drops NUL from a template name and (sessionId, name) is unique: importing both rows
    // would fail the second insert and roll everything back, so the pre-flight refuses the backup.
    const res = await controller.importData({
      tables: {
        sessions: [
          {
            id: 's1',
            name: 'restored',
            status: 'ready',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ] as never,
        templates: [
          {
            id: 't1',
            sessionId: 's1',
            name: 'promo',
            body: 'a',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 't2',
            sessionId: 's1',
            name: 'promo\u0000',
            body: 'b',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ] as never,
      },
    });

    expect(res.imported).toBe(false);
    expect(res.warnings).toEqual([
      'Skipped template t2: name "promo" without NUL characters collides with template t1 of session s1',
    ]);
    expect(await ds.getRepository(Session).count()).toBe(1);
    expect(await ds.getRepository(Template).count()).toBe(0);
  });

  it('propagates a genuine clear-table failure (lock/IO) instead of committing a merged restore', async () => {
    // Pre-existing data that must survive if a clear step fails.
    await seedSession('s1');
    await ds.getRepository(Message).save(
      ds.getRepository(Message).create({
        id: 'm1',
        sessionId: 's1',
        chatId: 'c1',
        from: 'a',
        to: 'b',
        body: 'keep me',
        type: 'text',
        direction: MessageDirection.INCOMING,
        status: MessageStatus.DELIVERED,
      }),
    );

    expect(await ds.getRepository(Message).count()).toBe(1); // sanity: seeded

    // Make ONLY `DELETE FROM messages` fail with a genuine (non-missing-table) error. Previously a
    // blind `.catch(() => {})` swallowed this and let a disjoint-id backup COMMIT a merged (not
    // replaced) restore on SQLite; scoping the swallow to missing-table means the failure must now
    // SURFACE (reaching the existing rollback-and-rethrow catch). A Proxy over the runner the
    // controller creates intercepts just that one statement — no spy on `query`, so TypeORM's own
    // internal `this.query` transaction control (BEGIN/ROLLBACK) is untouched.
    const lockErr = new QueryFailedError(
      'DELETE FROM messages',
      [],
      Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' }),
    );
    let rolledBack = false;
    const origCreate = ds.createQueryRunner.bind(ds);
    jest.spyOn(ds, 'createQueryRunner').mockImplementation(() => {
      const real = origCreate();
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'query') {
            return (sql: string, params?: unknown[]) =>
              sql === 'DELETE FROM messages'
                ? Promise.reject(lockErr)
                : (target.query as (q: string, p?: unknown[]) => Promise<unknown>).call(target, sql, params);
          }
          if (prop === 'rollbackTransaction') {
            return async () => {
              rolledBack = true;
              return target.rollbackTransaction.call(target);
            };
          }
          const val = (target as unknown as Record<string, unknown>)[prop as string];
          return typeof val === 'function' ? (val as (...a: unknown[]) => unknown).bind(target) : val;
        },
      });
    });

    // One row, so the archive is not refused as empty before the transaction opens.
    await expect(controller.importData({ tables: { messages: [{ id: 'm2' }] } as never })).rejects.toThrow(
      /database is locked/,
    );
    expect(rolledBack).toBe(true);

    jest.restoreAllMocks();
  });
});

describe('InfraDataController.import/export preserves every data-DB table', () => {
  let ds: DataSource;
  let controller: InfraDataController;
  const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'sqlite' : def) };
  const newController = () => new InfraDataController(new InfraDataService(cfg as never, ds));

  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      // The full data-connection entity set, matching app.module.ts: exportData validates its table
      // registry against the DataSource's entity metadata, so a subset would read as registry drift.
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
      ],
      synchronize: true,
    });
    await ds.initialize();
    controller = newController();
  });

  afterEach(async () => {
    await ds.destroy();
  });

  const seedSession = (id: string) =>
    ds.getRepository(Session).save(
      ds.getRepository(Session).create({
        id,
        name: `session-${id}`,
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

  // lid_mappings is the persisted lid->phone cache; it is NOT a FK to sessions, so the sessions DELETE
  // never touches it — but export omitted it, so a backup→restore into a fresh DB dropped it entirely.
  it('restores lid_mappings instead of dropping them on a backup→restore', async () => {
    await seedSession('s1');
    const lidRepo = ds.getRepository(LidMapping);
    await lidRepo.save(lidRepo.create({ lid: '111', phone: '628111', sessionId: 's1', isReported: true }));
    await lidRepo.save(lidRepo.create({ lid: '222', phone: null, sessionId: 's1' })); // negative cache

    const dump = await controller.exportData().then(readExport);
    expect((dump.tables as unknown as { lidMappings?: unknown[] }).lidMappings).toHaveLength(2);

    // Simulate restoring into a fresh data DB (the documented backend-migration flow).
    await lidRepo.clear();
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    expect(await lidRepo.count()).toBe(2);
    expect((await lidRepo.findOneByOrFail({ lid: '111' })).phone).toBe('628111');
    expect((await lidRepo.findOneByOrFail({ lid: '222' })).phone).toBeNull();
    expect((await lidRepo.findOneByOrFail({ lid: '111' })).isReported).toBe(true);
    expect((await lidRepo.findOneByOrFail({ lid: '222' })).isReported).toBe(false);

    const mappings = (dump.tables as unknown as { lidMappings: { isReported?: boolean | number }[] }).lidMappings;
    for (const mapping of mappings)
      Object.assign(mapping, { isReported: undefined, updatedAt: '2026-10-01 00:00:00.000' });
    const legacy = await controller.importData({ tables: dump.tables });
    expect(legacy.warnings).toEqual([]);
    expect((await lidRepo.findOneByOrFail({ lid: '111' })).isReported).toBe(false);
  });

  // The mark of a deleted chat outlives a restart because the stored messages it guards do, and a
  // restore brings both back.
  it('restores the deletion mark and floor of a chat state, and reads an archive taken without them as none', async () => {
    await seedSession('s1');
    const repo = ds.getRepository(ChatState);
    await repo.save([
      repo.create({ sessionId: 's1', chatId: '628111@s.whatsapp.net', deletedAt: 1790000000000 }),
      repo.create({ sessionId: 's1', chatId: '628222@s.whatsapp.net', deletionFloor: 1790000000500 }),
      repo.create({ sessionId: 's1', chatId: '120363@g.us', pinned: true }),
    ]);

    const dump = await controller.exportData().then(readExport);
    await repo.clear();
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(await repo.findOneByOrFail({ chatId: '628111@s.whatsapp.net' })).toMatchObject({ deletedAt: 1790000000000 });
    expect(await repo.findOneByOrFail({ chatId: '628222@s.whatsapp.net' })).toMatchObject({
      deletedAt: null,
      deletionFloor: 1790000000500,
    });
    expect(await repo.findOneByOrFail({ chatId: '120363@g.us' })).toMatchObject({
      pinned: true,
      deletedAt: null,
      deletionFloor: null,
    });

    const states = (
      dump.tables as unknown as { chatStates: { deletedAt?: number | null; deletionFloor?: number | null }[] }
    ).chatStates;
    for (const state of states) {
      delete state.deletedAt;
      delete state.deletionFloor;
    }
    await repo.clear();
    const legacy = await controller.importData({ tables: dump.tables });
    expect(legacy.warnings).toEqual([]);
    expect(await repo.findOneByOrFail({ chatId: '628111@s.whatsapp.net' })).toMatchObject({
      deletedAt: null,
      deletionFloor: null,
    });
    expect((await repo.findOneByOrFail({ chatId: '628222@s.whatsapp.net' })).deletionFloor).toBeNull();
  });

  // A row that holds a count alone is told from one with a state by its date, which each database writes its own way.
  it('restores what a chat holds unread, on its own and beside a state, and an archive taken without it as nothing', async () => {
    await seedSession('s1');
    const repo = ds.getRepository(ChatState);
    const states = new ChatStateStoreService(repo);
    states.rememberUnread('s1', '628111@s.whatsapp.net', 4);
    states.rememberUnread('s1', '120363@g.us', -3);
    await states.remember('s1', '120363@g.us', { pinned: true });
    await states.flushUnread('s1');
    const read = async () => {
      const restored = new ChatStateStoreService(repo);
      await restored.refreshSession('s1');
      const counts = await restored.unreadCounts('s1');
      return [restored.chatIds('s1'), Object.fromEntries(counts.map(c => [c.chatId, c.unreadCount]))];
    };
    const kept = [['120363@g.us'], { '628111@s.whatsapp.net': 4, '120363@g.us': -3 }];

    const dump = await controller.exportData().then(readExport);
    const rows = (dump.tables as unknown as { chatStates: { unreadCount?: number | null; updatedAt: string }[] })
      .chatStates;
    // As a PostgreSQL export dates it.
    for (const row of rows) if (row.unreadCount === 4) row.updatedAt = new Date(0).toISOString();
    await expect(controller.importData({ tables: dump.tables })).resolves.toMatchObject({ warnings: [] });
    expect(await read()).toEqual(kept);

    for (const row of rows) delete row.unreadCount;
    await expect(controller.importData({ tables: dump.tables })).resolves.toMatchObject({ warnings: [] });
    expect(await read()).toEqual([['120363@g.us'], {}]);
  });

  // Restoring ONTO the instance that produced the archive is the rollback flow, and it is the one the
  // outbox broke. The table carries no FK to sessions, so the sessions DELETE never reached it, and
  // UNIQUE(webhookId, idempotencyKey) then collided on every row until the all-or-nothing gate rolled
  // the entire import back. Every other table's test clears first, which is why nothing caught it;
  // this one deliberately does not.
  it('restores webhook_outbox_events onto an instance that already holds them', async () => {
    await seedSession('s1');
    const outboxRepo = ds.getRepository(WebhookOutboxEvent);
    await outboxRepo.save(
      outboxRepo.create({
        webhookId: 'wh-1',
        sessionId: 's1',
        event: 'message.received',
        idempotencyKey: 'key-1',
        deliveryId: 'del-1',
        payload: { from: '628111@c.us' },
        state: 'pending',
        attempts: 0,
      }),
    );

    const dump = await controller.exportData().then(readExport);
    expect((dump.tables as unknown as { webhookOutboxEvents?: unknown[] }).webhookOutboxEvents).toHaveLength(1);

    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    expect(await outboxRepo.count()).toBe(1);
    expect((await outboxRepo.findOneByOrFail({ idempotencyKey: 'key-1' })).state).toBe('pending');
  });

  it('restores legacy terminal failures using a deterministic keeper without losing independent records', async () => {
    await seedSession('s1');
    const dump = await controller.exportData().then(readExport);
    const base = {
      webhookId: 'wh-1',
      sessionId: 's1',
      event: 'message.received',
      url: 'https://receiver.example',
      idempotencyKey: 'key-1',
      deliveryId: null,
      attempts: 3,
      lastStatusCode: 503,
      lastError: 'HTTP 503',
      createdAt: '2026-10-05T00:00:00.000Z',
    };
    dump.tables.webhookDeliveryFailures = [
      { ...base, id: 'a', attempts: 8 },
      { ...base, id: 'b', payload: '{"body":"retained"}' },
      { ...base, id: 'c', attempts: 0 },
      { ...base, id: 'd', idempotencyKey: null },
      { ...base, id: 'e', idempotencyKey: null },
      { ...base, id: 'f', idempotencyKey: 'key-2', attempts: 5 },
      { ...base, id: 'g', idempotencyKey: 'key-2', attempts: 5 },
    ];
    const result = await controller.importData({ tables: dump.tables });
    expect(result.imported).toBe(true);
    expect(result.warnings).toEqual([]);
    const repository = ds.getRepository(WebhookDeliveryFailure);
    expect((await repository.find({ order: { id: 'ASC' } })).map(row => row.id)).toEqual(['b', 'c', 'd', 'e', 'g']);
    expect(result.counts.webhookDeliveryFailures).toBe(5);
    expect(await repository.createQueryBuilder('failure').addSelect('failure.payload').getMany()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'b', payload: null })]),
    );
  });

  it.each(['primary-key', 'missing-url'] as const)(
    'preserves restore rollback for a %s error in terminal failures',
    async problem => {
      await seedSession('s1');
      const dump = await controller.exportData().then(readExport);
      const base = {
        id: 'same-id',
        webhookId: 'wh-1',
        sessionId: 's1',
        event: 'message.received',
        url: 'https://receiver.example',
        deliveryId: null,
        attempts: 3,
        lastStatusCode: 503,
        lastError: 'HTTP 503',
        createdAt: '2026-10-05T00:00:00.000Z',
      };
      dump.tables.webhookDeliveryFailures =
        problem === 'primary-key'
          ? [
              { ...base, idempotencyKey: 'key-1' },
              { ...base, idempotencyKey: 'key-2' },
            ]
          : [
              { ...base, id: 'a', idempotencyKey: 'key-1', attempts: 1, url: null as unknown as string },
              { ...base, id: 'b', idempotencyKey: 'key-1' },
            ];
      const result = await controller.importData({ tables: dump.tables });
      expect(result.imported).toBe(false);
      expect(result.warnings.join(' ')).toMatch(/UNIQUE constraint failed|NOT NULL constraint failed/);
      expect(await ds.getRepository(Session).count()).toBe(1);
    },
  );

  it('projects failure audit columns before reading retained payloads and supports the pre-payload schema', async () => {
    await seedSession('s1');
    const repository = ds.getRepository(WebhookDeliveryFailure);
    await repository.save({
      webhookId: 'wh-1',
      sessionId: 's1',
      event: 'message.received',
      url: 'https://receiver.example',
      idempotencyKey: 'key-1',
      attempts: 3,
      lastError: 'HTTP 503',
      payload: { body: 'x'.repeat(2 * 1024 * 1024) },
    });
    const watched = watchExportReads();
    const dump = await controller.exportData().then(readExport);
    expect(dump.tables.webhookDeliveryFailures).toHaveLength(1);
    expect(dump.tables.webhookDeliveryFailures[0]).not.toHaveProperty('payload');
    const reads = watched.statements().filter(sql => /^SELECT .*FROM webhook_delivery_failures$/i.test(sql));
    watched.restore();
    expect(reads).toHaveLength(1);
    expect(reads[0]).not.toMatch(/\*|payload/);
    await ds.query('ALTER TABLE webhook_delivery_failures DROP COLUMN payload');
    expect((await controller.exportData().then(readExport)).tables.webhookDeliveryFailures).toEqual(
      dump.tables.webhookDeliveryFailures,
    );
  });

  // A PostgreSQL export serializes CreateDateColumn/UpdateDateColumn values as ISO `...T...Z`, while
  // TypeORM writes and compares them on SQLite as `YYYY-MM-DD HH:MM:SS.SSS`. Stored verbatim, a
  // restored pending row never matched `createdAt < cutoff` on its own calendar day, so the replay
  // sweep skipped the whole restored backlog until the next UTC day.
  it('stores PostgreSQL-archived datetime columns in the SQLite form so same-day comparisons match', async () => {
    const res = await controller.importData({
      tables: {
        sessions: [
          {
            id: 's1',
            name: 'session-s1',
            status: 'disconnected',
            phone: null,
            pushName: null,
            config: {},
            proxyUrl: null,
            proxyType: null,
            connectedAt: '2026-09-14T01:00:00.000Z',
            lastActiveAt: null,
            createdAt: '2026-09-14T01:00:00.000Z',
            // Already in the SQLite form (a SQLite-made archive): carries no zone and stays untouched.
            updatedAt: '2026-09-14 02:00:00.000',
          },
        ],
        messageBatches: [
          {
            id: 'b1',
            batch_id: 'batch-1',
            session_id: 's1',
            status: 'pending',
            messages: [],
            options: null,
            progress: null,
            results: null,
            current_index: 0,
            created_at: '2026-09-14T03:00:00.000Z',
            updated_at: '2026-09-14T03:30:00.000+07:00',
            started_at: null,
            completed_at: null,
          },
        ],
        webhookOutboxEvents: [
          {
            id: 'o1',
            webhookId: 'wh-1',
            sessionId: 's1',
            event: 'message.received',
            idempotencyKey: 'key-1',
            deliveryId: 'del-1',
            payload: JSON.stringify({ from: '628111@c.us' }),
            state: 'pending',
            attempts: 1,
            lastAttemptAt: '2026-09-14T03:05:00.000Z',
            createdAt: '2026-09-14T03:00:00.000Z',
          },
        ],
      },
    });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);

    const [outbox] = await ds.query<unknown[]>('SELECT "createdAt", "lastAttemptAt" FROM webhook_outbox_events');
    expect(outbox).toEqual({ createdAt: '2026-09-14 03:00:00.000', lastAttemptAt: '2026-09-14T03:05:00.000Z' });
    const stale = await new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent)).findStale(
      new Date('2026-09-14T10:00:00.000Z'),
      10,
    );
    expect(stale.map(row => row.idempotencyKey)).toEqual(['key-1']);

    const [session] = await ds.query<unknown[]>('SELECT "connectedAt", "createdAt", "updatedAt" FROM sessions');
    expect(session).toEqual({
      connectedAt: '2026-09-14T01:00:00.000Z',
      createdAt: '2026-09-14 01:00:00.000',
      updatedAt: '2026-09-14 02:00:00.000',
    });
    const [batch] = await ds.query<unknown[]>('SELECT created_at, updated_at FROM message_batches');
    expect(batch).toEqual({ created_at: '2026-09-14 03:00:00.000', updated_at: '2026-09-13 20:30:00.000' });
  });

  // A zoneless value must never be parsed: `new Date()` reads it as host-local time and shifts it. The
  // millisecond-less forms change text when reformatted even on a UTC host, so this holds in any TZ.
  it('leaves datetime values without a zone untouched', () => {
    expect(toSqliteDatetime('2026-09-14 02:00:00')).toBe('2026-09-14 02:00:00');
    expect(toSqliteDatetime('2026-09-14T02:00:00')).toBe('2026-09-14T02:00:00');
    expect(toSqliteDatetime('2026-09-14T02:00:00Z')).toBe('2026-09-14 02:00:00.000');
  });

  // The messages import column list must carry every later-added column; `author` (the group
  // sender identity) was the one that drifted — a restored backup silently lost all attribution.
  it('restores the group-sender author column on a backup→restore', async () => {
    await seedSession('s1');
    const msgRepo = ds.getRepository(Message);
    await msgRepo.save(
      msgRepo.create({
        sessionId: 's1',
        waMessageId: 'WA-A1',
        chatId: '120363@g.us',
        chatName: 'Alice',
        author: '628111@c.us',
        from: '120363@g.us',
        to: 'me@c.us',
        body: 'hello',
        type: 'text',
        direction: MessageDirection.INCOMING,
        status: MessageStatus.DELIVERED,
        timestamp: 1700000000,
      }),
    );

    const dump = await controller.exportData().then(readExport);
    await msgRepo.clear();
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    const restored = await msgRepo.findOneByOrFail({ waMessageId: 'WA-A1' });
    expect(restored.author).toBe('628111@c.us');
  });

  // Same drift, next column along. These two matter more than most: the archived media FILES ride
  // along in the storage export, so restoring rows without their pointers leaves every file
  // referenced by nothing — and the chat-media orphan sweep deletes exactly that after its grace
  // window. The loss would surface hours after a restore that reported success.
  it('restores the chat-media archive pointers on a backup→restore', async () => {
    await seedSession('s1');
    const msgRepo = ds.getRepository(Message);
    await msgRepo.save(
      msgRepo.create({
        sessionId: 's1',
        waMessageId: 'WA-M1',
        chatId: '628111@c.us',
        from: '628111@c.us',
        to: 'me@c.us',
        body: '',
        type: 'image',
        direction: MessageDirection.INCOMING,
        status: MessageStatus.DELIVERED,
        timestamp: 1700000000,
        mediaPath: 'chat-media/s1/1f0c8f4e-0000-4000-8000-000000000000.png',
        mediaMimetype: 'image/png',
      }),
    );

    const dump = await controller.exportData().then(readExport);
    await msgRepo.clear();
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    const restored = await msgRepo.findOneByOrFail({ waMessageId: 'WA-M1' });
    expect(restored.mediaPath).toBe('chat-media/s1/1f0c8f4e-0000-4000-8000-000000000000.png');
    expect(restored.mediaMimetype).toBe('image/png');
  });

  // A message a hook filed under another chat is judged by the chat the engine reported, kept in a column no default
  // read returns: a restore without it would judge the row by the chat the hook chose again.
  it("restores the engine's chat of a message a hook moved on a backup→restore", async () => {
    await seedSession('s1');
    const msgRepo = ds.getRepository(Message);
    const engineRef = { chatId: '628111@c.us', direction: MessageDirection.INCOMING, author: null };
    await msgRepo.insert([
      {
        sessionId: 's1',
        waMessageId: 'WA-MOVED',
        chatId: '628999@c.us',
        from: '628111@c.us',
        to: 'me@c.us',
        engineRef,
      },
      { sessionId: 's1', waMessageId: 'WA-KEPT', chatId: '628111@c.us', from: '628111@c.us', to: 'me@c.us' },
    ]);

    const dump = await controller.exportData().then(readExport);
    const exported = (dump.tables.messages as Array<{ waMessageId: string; engineRef: unknown }>).map(row => [
      row.waMessageId,
      row.engineRef,
    ]);
    expect(exported).toEqual(expect.arrayContaining([['WA-KEPT', null]]));
    await msgRepo.clear();
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    const restored = (await msgRepo.find({
      select: { waMessageId: true, engineRef: true },
      order: { waMessageId: 'ASC' },
    })) as Array<Pick<Message, 'waMessageId' | 'engineRef'>>;
    expect(restored).toEqual([
      { waMessageId: 'WA-KEPT', engineRef: null },
      { waMessageId: 'WA-MOVED', engineRef },
    ]);
  });

  // The live delivery of a message whose file was asked for first is still to be written onto the row of that request.
  it('restores the note on a row that was written for a request on a backup→restore', async () => {
    await seedSession('s1');
    const msgRepo = ds.getRepository(Message);
    const ends = { sessionId: 's1', chatId: '628111@c.us', from: '628111@c.us', to: 'me@c.us' };
    await msgRepo.insert([
      { ...ends, waMessageId: 'WA-ASKED', engineRef: () => REQUESTED_ROW },
      { ...ends, waMessageId: 'WA-KEPT' },
    ]);

    const dump = await controller.exportData().then(readExport);
    await msgRepo.clear();
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(await msgRepo.count()).toBe(2);
    expect(await msgRepo.findBy({ engineRef: isRequestedRow() })).toMatchObject([{ waMessageId: 'WA-ASKED' }]);
  });

  // An API send's row still to be merged onto the echo row that took its id names that id in a column no default read
  // returns: a restore without it would leave the message in its thread twice for good.
  it('restores the echo row an API send is still to be merged onto on a backup→restore', async () => {
    await seedSession('s1');
    const msgRepo = ds.getRepository(Message);
    await msgRepo.insert([
      { sessionId: 's1', waMessageId: 'WA-SENT', chatId: '628111@c.us', from: 'me@c.us', to: '628111@c.us' },
      { sessionId: 's1', chatId: '628111@c.us', from: 'me@c.us', to: '628111@c.us', echoOf: 'WA-SENT' },
    ]);

    const dump = await controller.exportData().then(readExport);
    await msgRepo.clear();
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    const restored = (await msgRepo.find({
      select: { waMessageId: true, echoOf: true },
      order: { echoOf: 'ASC' },
    })) as Array<Pick<Message, 'waMessageId' | 'echoOf'>>;
    expect(restored).toEqual([
      { waMessageId: 'WA-SENT', echoOf: null },
      { waMessageId: null, echoOf: 'WA-SENT' },
    ]);
  });

  // The outbox row of a send a hook moved, never stored, is how a change of it still reaches its copies.
  it("restores the engine's chat of a delivery whose message a hook moved on a backup→restore", async () => {
    await seedSession('s1');
    const outboxRepo = ds.getRepository(WebhookOutboxEvent);
    const engineRef = { chatId: '628111@c.us', direction: MessageDirection.OUTGOING, author: null };
    await outboxRepo.insert([
      {
        webhookId: 'wh-1',
        sessionId: 's1',
        event: 'message.sent',
        idempotencyKey: 'msg_s1_WA-MOVED_wh-1',
        deliveryId: 'd-1',
        payload: { id: 'WA-MOVED', chatId: '628999@c.us', fromMe: true },
        state: 'pending',
        engineRef,
      },
      {
        webhookId: 'wh-1',
        sessionId: 's1',
        event: 'message.sent',
        idempotencyKey: 'msg_s1_WA-KEPT_wh-1',
        deliveryId: 'd-2',
        payload: { id: 'WA-KEPT', chatId: '628111@c.us', fromMe: true },
        state: 'pending',
      },
    ]);

    const dump = await controller.exportData().then(readExport);
    await outboxRepo.clear();
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    const restored = await outboxRepo.find({
      select: { deliveryId: true, engineRef: true },
      order: { deliveryId: 'ASC' },
    });
    expect(restored).toEqual([
      { deliveryId: 'd-1', engineRef },
      { deliveryId: 'd-2', engineRef: null },
    ]);
  });

  // DELETE FROM sessions cascades to templates + baileys_stored_messages (both FK ON DELETE CASCADE),
  // so an import that never re-inserts them permanently wipes both on the documented backup flow.
  it('restores templates and baileys_stored_messages instead of cascade-wiping them', async () => {
    await seedSession('s1');
    await ds
      .getRepository(Template)
      .save(ds.getRepository(Template).create({ id: 't1', sessionId: 's1', name: 'greet', body: 'Hi {{name}}' }));
    await ds.getRepository(BaileysStoredMessage).save(
      ds.getRepository(BaileysStoredMessage).create({
        id: 'bsm1',
        sessionId: 's1',
        waMessageId: 'WA1',
        serializedMessage: '{"k":"v"}',
      }),
    );

    const dump = await controller.exportData().then(readExport);
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    expect(await ds.getRepository(Template).count()).toBe(1);
    expect(await ds.getRepository(BaileysStoredMessage).count()).toBe(1);
    expect((await ds.getRepository(Template).findOneByOrFail({ id: 't1' })).body).toBe('Hi {{name}}');
    expect((await ds.getRepository(BaileysStoredMessage).findOneByOrFail({ id: 'bsm1' })).serializedMessage).toBe(
      '{"k":"v"}',
    );
  });

  // The webhooks INSERT omitted the `filters` column, so a filtered webhook came back firing on
  // every event after a restore (over-delivery / PII fan-out).
  it('preserves webhook filters across a round-trip', async () => {
    await seedSession('s1');
    await ds.getRepository(Webhook).save(
      ds.getRepository(Webhook).create({
        id: 'w1',
        sessionId: 's1',
        url: 'https://example.com/hook',
        events: ['message'],
        secret: null,
        headers: {},
        active: true,
        retryCount: 3,
        filters: { conditions: [{ field: 'sender', operator: 'is', value: ['123@c.us'] }] },
      }),
    );

    const dump = await controller.exportData().then(readExport);
    const res = await controller.importData({ tables: dump.tables });

    expect(res.imported).toBe(true);
    expect((await ds.getRepository(Webhook).findOneByOrFail({ id: 'w1' })).filters).toEqual({
      conditions: [{ field: 'sender', operator: 'is', value: ['123@c.us'] }],
    });
    // The active flag (exported as integer 1 from SQLite) must round-trip as a real boolean.
    expect((await ds.getRepository(Webhook).findOneByOrFail({ id: 'w1' })).active).toBe(true);
  });

  it('omits webhook credentials (secret, headers) from the export but keeps the row restorable', async () => {
    await seedSession('s1');
    await ds.getRepository(Webhook).save(
      ds.getRepository(Webhook).create({
        id: 'w1',
        sessionId: 's1',
        url: 'https://example.com/hook',
        events: ['message'],
        secret: 'hmac-secret',
        headers: { Authorization: 'Bearer receiver-token' },
        active: true,
        retryCount: 3,
      }),
    );

    const dump = await controller.exportData().then(readExport);
    expect(dump.tables.webhooks).toHaveLength(1);
    const exported = dump.tables.webhooks[0] as unknown as Record<string, unknown>;
    expect(exported).not.toHaveProperty('secret');
    expect(exported).not.toHaveProperty('headers');
    expect(exported.url).toBe('https://example.com/hook');

    // The redacted archive still restores: the webhook comes back unsigned, with no custom headers.
    const res = await controller.importData({ tables: dump.tables });
    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    const restored = await ds.getRepository(Webhook).findOneByOrFail({ id: 'w1' });
    expect(restored.secret).toBeNull();
    expect(restored.headers).toEqual({});
  });
});

describe('InfraDataController audit trail — import emits only on a committed restore', () => {
  let ds: DataSource;
  const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'sqlite' : def) };
  const build = (audit: { logInfo: jest.Mock }): InfraDataController =>
    new InfraDataController(new InfraDataService(cfg as never, ds, audit as never));

  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      // The full data-connection entity set: exportData validates its table registry against the
      // DataSource's entity metadata, so a subset would read as registry drift.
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
      ],
      synchronize: true,
    });
    await ds.initialize();
  });

  afterEach(async () => {
    await ds.destroy();
  });

  const seedSession = (id: string) =>
    ds.getRepository(Session).save(
      ds.getRepository(Session).create({
        id,
        name: `session-${id}`,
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

  it('emits INFRA_DATA_EXPORTED then INFRA_DATA_IMPORTED across a successful round-trip', async () => {
    await seedSession('s1');
    const audit = { logInfo: jest.fn().mockResolvedValue(null) };
    const controller = build(audit);
    const dump = await controller.exportData().then(readExport);
    const res = await controller.importData({ tables: dump.tables });
    expect(res.imported).toBe(true);
    const actions = (audit.logInfo.mock.calls as Array<[AuditAction, unknown]>).map(c => c[0]);
    expect(actions).toContain(AuditAction.INFRA_DATA_EXPORTED);
    expect(actions).toContain(AuditAction.INFRA_DATA_IMPORTED);
  });

  it('records each orphan session it stops, even when the restore is then rolled back', async () => {
    await seedSession('s1');
    const audit = { logInfo: jest.fn().mockResolvedValue(null) };
    const sessionService = {
      getActiveSessionIds: () => ['ghost'],
      stopOrphanEngines: jest.fn().mockResolvedValue({ stopped: ['ghost'], notRunning: [], failed: [] }),
    };
    const controller = new InfraDataController(
      new InfraDataService(cfg as never, ds, audit as never, sessionService as never),
    );
    const dump = await controller.exportData().then(readExport);
    // A repeated primary key fails its insert inside the transaction, which rolls the restore back.
    dump.tables.sessions = [dump.tables.sessions[0], dump.tables.sessions[0]];

    const res = await controller.importData({ tables: dump.tables, stopOrphans: true });

    expect(res.imported).toBe(false);
    const calls = audit.logInfo.mock.calls as Array<[AuditAction, { sessionId?: string; metadata?: unknown }]>;
    expect(calls.filter(([action]) => action === AuditAction.INFRA_DATA_IMPORTED)).toEqual([]);
    expect(calls.filter(([action]) => action === AuditAction.SESSION_STOPPED)).toEqual([
      [AuditAction.SESSION_STOPPED, { sessionId: 'ghost', metadata: { via: 'infra_import_data' } }],
    ]);
  });

  it('does NOT emit INFRA_DATA_IMPORTED when an empty backup is refused (no data changed)', async () => {
    await seedSession('s1');
    const audit = { logInfo: jest.fn().mockResolvedValue(null) };
    const res = await build(audit).importData({ tables: {} });
    expect(res.imported).toBe(false);
    const actions = (audit.logInfo.mock.calls as Array<[AuditAction, unknown]>).map(c => c[0]);
    expect(actions).not.toContain(AuditAction.INFRA_DATA_IMPORTED);
  });
});

describe('InfraDataController.exportData optional-table strictness', () => {
  const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'sqlite' : def) };
  // exportData validates its table registry against the DataSource's entity metadata before reading;
  // the fake stands in for a fully-migrated connection so the registry check passes, and the export
  // reads through `query`, so the tests below pin the QUERY-time strictness instead.
  const build = (query: jest.Mock, type = 'better-sqlite3') => {
    exportThrough(query, type);
    return new InfraDataController(
      new InfraDataService(
        cfg as never,
        { options: { type }, entityMetadatas: EXPORT_TABLES.map(entry => ({ tableName: entry.table })) } as never,
      ),
    );
  };
  afterEach(() => jest.restoreAllMocks());
  // Any read of the messages table, whichever of the export's statements it is.
  const readsMessages = (sql: string): boolean => / FROM messages\b/.test(sql);

  type Row = Record<string, unknown>;
  const mediaData = (row: Row): string | undefined =>
    typeof row.metadata === 'string'
      ? (JSON.parse(row.metadata) as { media?: { data?: string } } | null)?.media?.data
      : undefined;

  /**
   * A messages table answering each statement the way a database would: the two key reads (with and
   * without the recency column), a full-row read by id (in table order, not the order the ids were
   * asked in) and a bare `SELECT *`. Every read hands out fresh copies, and `heldBeforeRead` records
   * the payload bytes still carried by rows handed out earlier at each full-row read. Every other
   * table reads empty.
   */
  const messagesTable = (rows: Row[]) => {
    const handedOut: Row[] = [];
    const heldBeforeRead: number[] = [];
    const handOut = (subset: Row[]): Row[] => {
      heldBeforeRead.push(handedOut.reduce((sum, row) => sum + Buffer.byteLength(mediaData(row) ?? ''), 0));
      const copies = subset.map(row => ({ ...row }));
      handedOut.push(...copies);
      return copies;
    };
    const query = jest.fn((sql: string, params: unknown[] = []) => {
      if (!readsMessages(sql)) return Promise.resolve([]);
      const keys = rows.map(row => ({
        id: row.id,
        timestamp: row.timestamp,
        payloadBytes: typeof row.metadata === 'string' ? Buffer.byteLength(row.metadata) : null,
      }));
      if (sql.endsWith(' OCTET_LENGTH("metadata") AS "payloadBytes" FROM messages')) return Promise.resolve(keys);
      if (sql.startsWith('SELECT * FROM messages WHERE id IN (')) {
        return Promise.resolve(handOut(rows.filter(row => params.includes(row.id))));
      }
      if (sql === 'SELECT * FROM messages') return Promise.resolve(handOut(rows));
      return Promise.reject(new Error(`unexpected read: ${sql}`));
    });
    return Object.assign(query, { heldBeforeRead });
  };
  const chunkReads = (query: jest.Mock): Array<[string, unknown[]]> =>
    (query.mock.calls as Array<[string, unknown[]?]>)
      .filter(([sql]) => sql.startsWith('SELECT * FROM messages'))
      .map(([sql, params]) => [sql, params ?? []]);
  const photoRow = (id: string, timestamp: unknown, data: string | null): Row => ({
    id,
    sessionId: 's1',
    waMessageId: `WA-${id}`,
    chatId: 'c1',
    chatName: null,
    author: null,
    from: 'a',
    to: 'b',
    body: null,
    type: data === null ? 'text' : 'image',
    direction: 'incoming',
    timestamp,
    metadata: data === null ? null : JSON.stringify({ media: { mimetype: 'image/jpeg', data } }),
    status: 'delivered',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const withExportBudget = async <T>(bytes: number, run: () => Promise<T>): Promise<T> => {
    const prev = process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES;
    process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES = String(bytes);
    try {
      return await run();
    } finally {
      if (prev === undefined) delete process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES;
      else process.env.EXPORT_INLINE_MEDIA_BUDGET_BYTES = prev;
    }
  };

  it('rethrows a non-missing-table error (lock/IO/timeout) instead of reporting a partial export as complete', async () => {
    // A lock on ONE optional table must fail the whole export: silently exporting without that table
    // produces a backup the import then treats as authoritative, DELETing the table's existing rows.
    const query = jest.fn((sql: string) =>
      readsMessages(sql) ? Promise.reject(new Error('SQLITE_BUSY: database is locked')) : Promise.resolve([]),
    );
    await expect(build(query).exportData()).rejects.toThrow(/database is locked/);
  });

  it('tolerates a genuinely absent optional table — and marks it in skippedTables', async () => {
    const missing = Object.assign(new Error('no such table: messages'), { name: 'SqliteError' });
    const query = jest.fn((sql: string) => (readsMessages(sql) ? Promise.reject(missing) : Promise.resolve([])));
    const dump = await build(query).exportData().then(readExport);
    expect(dump.counts.messages).toBe(0);
    expect(dump.tables.messages).toEqual([]);
    expect(dump.skippedTables).toContain('messages');
    // Every other table still exported (all empty here, none skipped).
    expect(dump.skippedTables).toEqual(['messages']);
    // The first key read found the table missing; nothing read it again.
    expect(query.mock.calls.filter(([sql]) => readsMessages(sql))).toHaveLength(1);
  });

  it('strips the Postgres generated body_ts tsvector from exported message rows', async () => {
    // Postgres' STORED generated FTS column rides along in `SELECT *`; it is an index artifact, not
    // payload, and must not be serialized into a (dialect-neutral) backup.
    const messageRow = {
      id: 'm1',
      sessionId: 's1',
      waMessageId: 'WA1',
      chatId: 'c1',
      chatName: null,
      author: null,
      from: 'a',
      to: 'b',
      body: 'hello',
      type: 'text',
      direction: 'incoming',
      timestamp: 1700000000,
      metadata: null,
      status: 'delivered',
      createdAt: '2026-01-01T00:00:00.000Z',
      body_ts: "'hello'",
    };
    const dump = await build(messagesTable([messageRow]))
      .exportData()
      .then(readExport);
    expect(dump.tables.messages).toHaveLength(1);
    expect(dump.tables.messages[0]).not.toHaveProperty('body_ts');
    expect(dump.tables.messages[0].body).toBe('hello');
  });

  it('reads messages in bounded chunks and holds no more than the budget of payload between them', async () => {
    // 450 photos of 40 KB of base64 each, 18 MB in all, of which a 100 KB budget keeps the newest two.
    // A bare `SELECT *` put every one of them on the heap before the budget dropped any.
    const rows = Array.from({ length: 450 }, (_, i) =>
      photoRow(`m${i}`, 1_700_000_000 + i, Buffer.alloc(30_000, i).toString('base64')),
    );
    const query = messagesTable(rows);

    const dump = await withExportBudget(100_000, () => build(query).exportData().then(readExport));

    const reads = chunkReads(query);
    expect(reads.map(([sql]) => sql)).not.toContain('SELECT * FROM messages');
    expect(reads.length).toBeGreaterThan(1);
    for (const [, ids] of reads) {
      const bytes = rows.filter(row => ids.includes(row.id)).reduce((sum, row) => sum + String(row.metadata).length, 0);
      expect(ids.length).toBeLessThanOrEqual(200);
      if (ids.length > 1) expect(bytes).toBeLessThanOrEqual(1024 * 1024);
    }
    for (const held of query.heldBeforeRead) expect(held).toBeLessThanOrEqual(100_000);

    // Same rows in table order, the same two newest payloads kept, every other one counted.
    expect(dump.tables.messages.map(row => row.id)).toEqual(rows.map(row => row.id));
    const kept = dump.tables.messages.filter(row => mediaData(row as never) !== undefined).map(row => row.id);
    expect(kept).toEqual(['m448', 'm449']);
    expect(dump.omittedInlineMedia).toEqual({ messages: 448, messageBatches: 0 });
    expect(dump.counts.messages).toBe(450);
  });

  it.each([
    ['better-sqlite3', '?'],
    ['postgres', '$'],
  ])('binds the chunk ids in the %s placeholder style, at most 200 per read', async (type, style) => {
    // No media at all, so only the row cap splits the reads, and no row is read to spend the budget on.
    const rows = Array.from({ length: 201 }, (_, i) => photoRow(`m${i}`, 1_700_000_000 + i, null));
    const query = messagesTable(rows);

    const dump = await build(query, type).exportData().then(readExport);

    const placeholders = (n: number): string =>
      Array.from({ length: n }, (_, i) => (style === '$' ? `$${i + 1}` : '?')).join(', ');
    const ids = rows.map(row => row.id);
    expect(chunkReads(query)).toEqual([
      [`SELECT * FROM messages WHERE id IN (${placeholders(200)})`, ids.slice(0, 200)],
      [`SELECT * FROM messages WHERE id IN (${placeholders(1)})`, ids.slice(200)],
    ]);
    expect(dump.counts.messages).toBe(201);
  });

  it('spends the budget newest-first, then reads again in table order only the rows that kept no payload', async () => {
    const rows = [
      photoRow('m0', 1_700_000_000, 'QUJD'),
      photoRow('m1', 1_700_000_001, null),
      photoRow('m2', 1_700_000_002, 'QUJDREVG'),
    ];
    const query = messagesTable(rows);

    // Room for the newer photo alone.
    const dump = await withExportBudget(8, () => build(query).exportData().then(readExport));

    expect(chunkReads(query).map(([, ids]) => ids)).toEqual([
      ['m2', 'm0'],
      ['m0', 'm1'],
    ]);
    expect(dump.tables.messages.map(row => [row.id, mediaData(row as never)])).toEqual([
      ['m0', undefined],
      ['m1', undefined],
      ['m2', 'QUJDREVG'],
    ]);
    expect(dump.omittedInlineMedia).toEqual({ messages: 1, messageBatches: 0 });
  });

  it('short-circuits planning when budget is 0 while still keeping 0-byte payloads in streaming reads', async () => {
    const rows = [photoRow('m0', 1_700_000_000, ''), photoRow('m1', 1_700_000_001, 'QUJD')];
    const query = messagesTable(rows);

    const dump = await withExportBudget(0, () => build(query).exportData().then(readExport));

    // Planning skips reading chunks when budget is 0; only the streaming read reads the rows.
    expect(chunkReads(query).map(([, ids]) => ids)).toEqual([['m0', 'm1']]);
    expect(dump.tables.messages.map(row => mediaData(row as never))).toEqual(['', undefined]);
    expect(dump.omittedInlineMedia).toEqual({ messages: 1, messageBatches: 0 });
  });

  it('keeps a payload of no bytes when budget has headroom, without holding its row', async () => {
    const rows = [photoRow('m0', 1_700_000_000, ''), photoRow('m1', 1_700_000_001, 'QUJD')];
    const query = messagesTable(rows);

    const dump = await withExportBudget(1, () => build(query).exportData().then(readExport));

    // Both rows are read twice: neither kept a payload the budget had to pay for.
    expect(chunkReads(query).map(([, ids]) => ids)).toEqual([
      ['m1', 'm0'],
      ['m0', 'm1'],
    ]);
    expect(dump.tables.messages.map(row => mediaData(row as never))).toEqual(['', undefined]);
    expect(dump.omittedInlineMedia).toEqual({ messages: 1, messageBatches: 0 });
  });

  it('fails the export when the media table disappears between its key read and a chunk read', async () => {
    // Only the key read may report the table as skipped. Past it, a missing table means rows were
    // already read, and exporting them as "skipped" or as a partial table would both be wrong.
    const missing = Object.assign(new Error('no such table: messages'), { name: 'SqliteError' });
    const table = messagesTable([photoRow('m1', 1_700_000_000, 'QUJD')]);
    const query = jest.fn((sql: string, params?: unknown[]) =>
      sql.startsWith('SELECT * FROM messages') ? Promise.reject(missing) : table(sql, params),
    );

    await expect(build(query).exportData()).rejects.toThrow(/no such table: messages/);
  });

  it('leaves out a row deleted between the key read and its chunk read', async () => {
    const table = messagesTable([photoRow('m1', 1_700_000_000, null), photoRow('m2', 1_700_000_001, null)]);
    const query = jest.fn((sql: string, params: unknown[] = []) =>
      table(sql, sql.includes(' WHERE id IN (') ? params.filter(id => id !== 'm1') : params),
    );

    const dump = await build(query).exportData().then(readExport);

    expect(dump.tables.messages.map(row => row.id)).toEqual(['m2']);
    expect(dump.counts.messages).toBe(1);
  });
});

describe('InfraDataController.importData status_updates + runtime reconciliation', () => {
  let ds: DataSource;
  const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'sqlite' : def) };

  // Positional service constructor: (config, dataDs, auditService?, sessionService?, lidMappingStore?,
  // ownership?, chatStateStore?). The @Optional args trail the required ones; auditService and
  // ownership are unused in these tests, so their slots stay undefined.
  const build = (opts: { sessionService?: unknown; lidMappingStore?: unknown; chatStateStore?: unknown } = {}) =>
    new InfraDataController(
      new InfraDataService(
        cfg as never,
        ds,
        undefined,
        opts.sessionService as never,
        opts.lidMappingStore as never,
        undefined,
        opts.chatStateStore as never,
      ),
    );

  beforeEach(async () => {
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
      ],
      synchronize: true,
    });
    await ds.initialize();
  });

  afterEach(async () => {
    await ds.destroy();
  });

  const seedSession = (id: string) =>
    ds.getRepository(Session).save(
      ds.getRepository(Session).create({
        id,
        name: `session-${id}`,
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

  // automation_rules FKs sessions ON DELETE CASCADE, so the import's `DELETE FROM sessions` takes
  // every rule with it — on SQLite too, where better-sqlite3 enforces foreign keys. Without export +
  // re-insert the documented backup/restore silently destroyed every autoreply rule.
  it('restores an active session status as disconnected: the backup describes the source host engines', async () => {
    await seedSession('s1');
    const repo = ds.getRepository(Session);
    const dump = await build().exportData().then(readExport);
    // seedSession writes READY; the export carries it. With no ownership service (single-node
    // default), every row is claimable, so the import must normalize it.
    expect(dump.tables.sessions?.[0]?.status).toBe(SessionStatus.READY);

    const res = await build().importData({ tables: dump.tables });

    expect(res.imported).toBe(true);
    await expect(repo.findOneByOrFail({ id: 's1' })).resolves.toMatchObject({ status: SessionStatus.DISCONNECTED });
    expect(res.notices?.some(n => n.includes('restored as disconnected'))).toBe(true);
  });

  it('keeps the backup status of a session held by a PEER (its live engine backs the row)', async () => {
    await seedSession('held');
    const repo = ds.getRepository(Session);
    // A peer's unexpired claim: not claimable by this node, so the normalization must skip it.
    // The import re-applies the preserved claim after the inserts (restoreSessionOwnership), which
    // is what keeps the row excluded when the normalization runs.
    await repo.update({ id: 'held' }, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
    const dump = await build().exportData().then(readExport);

    const ownership = {
      nodeId: 'node-a',
      heldByOtherNodes: () => Promise.resolve(['held']),
      suspendLossDetection: () => () => undefined,
      claimableWhere: () => [{ nodeId: IsNull() }, { nodeId: 'node-a' }],
    };
    const res = await new InfraDataController(
      new InfraDataService(cfg as never, ds, undefined, undefined, undefined, ownership as never),
    ).importData({ tables: dump.tables });

    expect(res.imported).toBe(true);
    await expect(repo.findOneByOrFail({ id: 'held' })).resolves.toMatchObject({ status: SessionStatus.READY });
  });

  // Archives taken before 0.23.5 key chat_states by session name; the re-key migration has already
  // run on the target, so the import has to apply it to the restored rows itself.
  const chatStateRow = (sessionId: string, updatedAt: unknown) => ({
    sessionId,
    chatId: 'c@s.whatsapp.net',
    muteEndTime: null,
    archived: false,
    pinned: true,
    updatedAt,
  });
  const storedChatStates = () =>
    ds.query<Array<{ sessionId: string; chatId: string }>>(
      'SELECT "sessionId", "chatId" FROM chat_states ORDER BY "sessionId"',
    );

  it('re-keys a chat state row restored from a name-keyed archive onto its session id', async () => {
    const id = '8f5b1d9e-0c4a-4e21-9d6b-2a7c3f0e1b44';
    await seedSession(id);
    const dump = await build().exportData().then(readExport);
    const session = dump.tables.sessions[0];

    const res = await build().importData({
      tables: { ...dump.tables, chatStates: [chatStateRow(session.name, session.updatedAt)] as never },
    });

    expect(res.imported).toBe(true);
    expect(await storedChatStates()).toEqual([{ sessionId: id, chatId: 'c@s.whatsapp.net' }]);
  });

  it('leaves a chat state row already keyed by a session id alone, even when another session is named that id', async () => {
    // Session 'a' is named 'session-a', which is also the id of the second session. The row belongs
    // to the second session and must not be moved onto 'a'.
    await seedSession('a');
    await seedSession('session-a');
    const dump = await build().exportData().then(readExport);
    const updatedAt = dump.tables.sessions[0].updatedAt;

    const res = await build().importData({
      tables: { ...dump.tables, chatStates: [chatStateRow('session-a', updatedAt)] as never },
    });

    expect(res.imported).toBe(true);
    expect(await storedChatStates()).toEqual([{ sessionId: 'session-a', chatId: 'c@s.whatsapp.net' }]);
  });

  // The revoked-content and lid-mapping scrubs have already run on the target too, so rows restored
  // from an archive taken before them are cleaned by the import itself.
  it('clears restored revoked messages and drops restored lid mappings that name no number or were only looked up', async () => {
    await seedSession('s1');
    const dump = await build().exportData().then(readExport);
    const at = dump.tables.sessions[0].updatedAt;
    const message = (id: string, chatId: string, type: string) => ({
      id,
      sessionId: 's1',
      waMessageId: `W-${id}`,
      chatId,
      chatName: null,
      author: null,
      from: chatId,
      to: 'me@c.us',
      body: 'hello',
      type,
      direction: MessageDirection.INCOMING,
      timestamp: 1,
      metadata: { quote: { body: 'quoted' }, reactions: [{ emoji: 'x' }] },
      status: MessageStatus.DELIVERED,
      createdAt: at,
      mediaPath: `media/s1/${id}.jpg`,
      mediaMimetype: 'image/jpeg',
    });
    const lid = (id: string, phone: string, isReported = true) => ({
      lid: id,
      phone,
      sessionId: 's1',
      updatedAt: at,
      isReported,
    });

    const res = await build().importData({
      tables: {
        ...dump.tables,
        messages: [message('revoked', 'c@c.us', 'revoked'), message('kept', '120363@broadcast', 'image')],
        lidMappings: [lid('1', 'status'), lid('2', '120363'), lid('3', '628123'), lid('4', '628444', false)],
      },
    });

    expect(res.imported).toBe(true);
    expect(await ds.query('SELECT id, body, metadata, "mediaPath", "mediaMimetype" FROM messages ORDER BY id')).toEqual(
      [
        {
          id: 'kept',
          body: 'hello',
          metadata: JSON.stringify({ quote: { body: 'quoted' }, reactions: [{ emoji: 'x' }] }),
          mediaPath: 'media/s1/kept.jpg',
          mediaMimetype: 'image/jpeg',
        },
        { id: 'revoked', body: '', metadata: null, mediaPath: null, mediaMimetype: null },
      ],
    );
    expect(await ds.query('SELECT lid, phone FROM lid_mappings')).toEqual([{ lid: '3', phone: '628123' }]);
  });

  // Boot no longer converts the raw whatsapp-web.js tokens on a migration-managed database, so an archive taken
  // before the neutral vocabulary has to be converted by the import that restores it.
  it('converts the raw message types of a restored archive and leaves the neutral ones alone', async () => {
    await seedSession('s1');
    const dump = await build().exportData().then(readExport);
    const at = dump.tables.sessions[0].updatedAt;
    const message = (id: string, type: string) => ({
      id,
      sessionId: 's1',
      waMessageId: `W-${id}`,
      chatId: 'c@c.us',
      chatName: null,
      author: null,
      from: 'c@c.us',
      to: 'me@c.us',
      body: 'hello',
      type,
      direction: MessageDirection.INCOMING,
      timestamp: 1,
      metadata: null,
      status: MessageStatus.DELIVERED,
      createdAt: at,
      mediaPath: null,
      mediaMimetype: null,
    });
    const types = ['chat', 'ptt', 'vcard', 'multi_vcard', 'image', 'call_log', 'text'];

    const res = await build().importData({
      tables: { ...dump.tables, messages: types.map((type, i) => message(`m${i}`, type)) },
    });

    expect(res.imported).toBe(true);
    const stored = await ds.query<Array<{ id: string; type: string }>>('SELECT id, type FROM messages ORDER BY id');
    expect(stored.map(row => row.type)).toEqual(['text', 'voice', 'contact', 'contact', 'image', 'call_log', 'text']);
  });

  it('exports and restores automation_rules, which the session wipe would otherwise cascade away', async () => {
    await seedSession('s1');
    const ruleRepo = ds.getRepository(AutomationRule);
    await ruleRepo.save(
      ruleRepo.create({
        id: 'rule-1',
        sessionId: 's1',
        name: 'office hours',
        enabled: true,
        conditions: { conditions: [{ field: 'body', operator: 'contains', value: 'hello' }] },
        replyText: 'We are closed',
        cooldownSeconds: 120,
      }),
    );

    const controller = build();
    const dump = await controller.exportData().then(readExport);
    expect(dump.counts.automationRules).toBe(1);
    expect(dump.skippedTables).toEqual([]);

    const res = await controller.importData({ tables: dump.tables });

    expect(res.imported).toBe(true);
    expect(res.counts.automationRules).toBe(1);
    const restored = await ruleRepo.findOneByOrFail({ id: 'rule-1' });
    expect(restored.replyText).toBe('We are closed');
    expect(restored.cooldownSeconds).toBe(120);
    expect(restored.enabled).toBe(true);
    expect(restored.conditions).toEqual({ conditions: [{ field: 'body', operator: 'contains', value: 'hello' }] });
  });

  it('exports and restores the pacing chat spellings, which the session wipe would otherwise cascade away', async () => {
    await seedSession('s1');
    const spellings = ds.getRepository(PacingChatSpelling);
    await spellings.insert({ sessionId: 's1', written: '5511987654321@c.us', filed: '551187654321@c.us' });

    const controller = build();
    const dump = await controller.exportData().then(readExport);
    expect(dump.counts.pacingChatSpellings).toBe(1);

    const res = await controller.importData({ tables: dump.tables });

    expect(res.imported).toBe(true);
    expect(res.counts.pacingChatSpellings).toBe(1);
    await expect(spellings.findBy({ sessionId: 's1' })).resolves.toEqual([
      expect.objectContaining({ written: '5511987654321@c.us', filed: '551187654321@c.us' }),
    ]);
  });

  it('exports and restores status_updates (the table the docs promise is covered)', async () => {
    await seedSession('s1');
    const statusRepo = ds.getRepository(StatusUpdate);
    await statusRepo.save(
      statusRepo.create({
        id: 'su1',
        sessionId: 's1',
        contactJid: '628111@c.us',
        contactName: 'Alice',
        contactPushName: 'alice',
        waStatusId: 'false_status@broadcast_ABC',
        type: 'text',
        caption: 'on vacation',
        mediaOmitted: true,
        omitReason: 'over_cap',
        backgroundColor: '#FF0000',
        font: 2,
        postedAt: 1750000000000,
        expiresAt: 1750086400000,
      }),
    );

    const controller = build();
    const dump = await controller.exportData().then(readExport);
    expect(dump.counts.statusUpdates).toBe(1);
    expect(dump.skippedTables).toEqual([]);

    await statusRepo.clear();
    const res = await controller.importData({ tables: dump.tables });

    expect(res.warnings).toEqual([]);
    expect(res.imported).toBe(true);
    expect(res.counts.statusUpdates).toBe(1);
    const restored = await statusRepo.findOneByOrFail({ id: 'su1' });
    expect(restored.waStatusId).toBe('false_status@broadcast_ABC');
    expect(restored.caption).toBe('on vacation');
    expect(restored.mediaOmitted).toBe(true); // boolean survives the 0/1 round-trip
    expect(restored.omitReason).toBe('over_cap');
    expect(restored.font).toBe(2);
    expect(restored.postedAt).toBe(1750000000000);
    expect(restored.expiresAt).toBe(1750086400000);
    // These columns were never pinned before — the map() param order is the whole point of the
    // descriptor, and each value here is distinct so a swap of any two adjacent params fails.
    expect(restored.sessionId).toBe('s1');
    expect(restored.contactJid).toBe('628111@c.us');
    expect(restored.contactName).toBe('Alice');
    expect(restored.contactPushName).toBe('alice');
    expect(restored.type).toBe('text');
    expect(restored.backgroundColor).toBe('#FF0000');
  });

  it('tolerates body_ts on imported message rows (backup made before the strip)', async () => {
    await seedSession('s1');
    const res = await build().importData({
      tables: {
        sessions: [
          {
            id: 's1',
            name: 'session-s1',
            status: 'ready',
            config: '{}',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ] as never,
        messages: [
          {
            id: 'm1',
            sessionId: 's1',
            waMessageId: 'WA1',
            chatId: 'c1',
            from: 'a',
            to: 'b',
            body: 'hello',
            type: 'text',
            direction: 'incoming',
            status: 'delivered',
            createdAt: '2026-01-01T00:00:00.000Z',
            body_ts: "'hello'", // legacy Postgres export artifact — must be ignored, not fail
          },
        ] as never,
      },
    });
    expect(res.imported).toBe(true);
    expect(res.warnings).toEqual([]);
    expect((await ds.getRepository(Message).findOneByOrFail({ id: 'm1' })).body).toBe('hello');
  });

  it('reloads the in-memory lid mappings and chat states after a committed restore', async () => {
    await seedSession('s1');
    const lidMappingStore = { reload: jest.fn().mockResolvedValue(undefined) };
    const chatStateStore = {
      reload: jest.fn().mockResolvedValue(undefined),
      watchRawRowHider: () => () => () => false,
    };
    const controller = build({ lidMappingStore, chatStateStore });
    const dump = await controller.exportData().then(readExport);
    const res = await controller.importData({ tables: dump.tables });
    expect(res.imported).toBe(true);
    expect(lidMappingStore.reload).toHaveBeenCalledTimes(1);
    expect(chatStateStore.reload).toHaveBeenCalledTimes(1);
  });

  it('does NOT reload lid mappings or chat states when the import is refused (nothing committed)', async () => {
    await seedSession('s1');
    const lidMappingStore = { reload: jest.fn().mockResolvedValue(undefined) };
    const chatStateStore = { reload: jest.fn().mockResolvedValue(undefined) };
    const res = await build({ lidMappingStore, chatStateStore }).importData({ tables: {} });
    expect(res.imported).toBe(false);
    expect(lidMappingStore.reload).not.toHaveBeenCalled();
    expect(chatStateStore.reload).not.toHaveBeenCalled();
  });

  it('409s when a live engine would be orphaned by the replace — unless force=true', async () => {
    await seedSession('s1');
    const controller = build({ sessionService: { getActiveSessionIds: () => ['ghost'] } });
    const dump = await controller.exportData().then(readExport); // backup contains only s1, not the running 'ghost'

    // Without force: 409 Conflict, and the destructive replace never started.
    const err = await controller.importData({ tables: dump.tables }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getStatus()).toBe(409);
    expect((err as ConflictException).message).toContain('ghost');
    // This is the ONLY refusal on this route whose documented retry (stopOrphans=true) is a real
    // decision the operator can act on, and it is the only one the dashboard may offer a destructive
    // retry for. It carries its own code so that identification is positive: an unrecognised code and
    // a 409 that never reached this method both fail closed instead of opening the confirm.
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'IMPORT_WOULD_ORPHAN_ENGINES' });
    expect(await ds.getRepository(Session).count()).toBe(1); // nothing deleted

    // With force: the restore proceeds and the response tells the operator a restart is required
    // to stop the orphaned engine.
    const res = await controller.importData({ tables: dump.tables, force: true });
    expect(res.imported).toBe(true);
    expect(res.restartRequired).toBe(true);
    expect(res.orphanedEngines).toEqual(['ghost']);
  });

  it('reports restartRequired:false when no live engine is orphaned', async () => {
    await seedSession('s1');
    const controller = build({ sessionService: { getActiveSessionIds: () => ['s1'] } });
    const dump = await controller.exportData().then(readExport);
    const res = await controller.importData({ tables: dump.tables });
    expect(res.imported).toBe(true);
    expect(res.restartRequired).toBe(false);
    expect(res.orphanedEngines).toEqual([]);
  });

  it('stopOrphans=true stops the orphan engines inside the request and keeps restartRequired:false', async () => {
    await seedSession('s1');
    const stopOrphanEngines = jest.fn().mockResolvedValue({ stopped: ['ghost'], notRunning: [], failed: [] });
    const controller = build({
      sessionService: { getActiveSessionIds: () => ['ghost'], stopOrphanEngines },
    });
    const dump = await controller.exportData().then(readExport); // backup contains only s1, not 'ghost'

    const res = await controller.importData({ tables: dump.tables, stopOrphans: true });

    // The orphan engines were stopped (called once with exactly the orphan ids) and the import
    // proceeded without requiring a restart — the whole point of stopOrphans vs force.
    expect(stopOrphanEngines).toHaveBeenCalledWith(['ghost']);
    expect(stopOrphanEngines).toHaveBeenCalledTimes(1);
    expect(res.imported).toBe(true);
    expect(res.restartRequired).toBe(false);
    expect(res.stoppedOrphanEngines).toEqual(['ghost']);
    expect(res.failedOrphanEngines).toEqual([]);
    expect(res.orphanedEngines).toEqual(['ghost']);
  });

  it('names the orphan engines it stopped when the restore is then refused for an open transaction', async () => {
    await seedSession('s1');
    const outer = ds.createQueryRunner();
    // Another transaction holds the connection by the time the engines are stopped.
    const stopOrphanEngines = jest.fn(async () => {
      await outer.connect();
      await outer.startTransaction();
      // One engine stopped, and one session waiting to relaunch, whose relaunch the stop cancelled.
      return { stopped: ['ghost'], notRunning: ['waiting'], failed: [] };
    });
    const controller = build({
      sessionService: { getActiveSessionIds: () => ['ghost', 'waiting'], stopOrphanEngines },
    });
    const dump = await controller.exportData().then(readExport);

    try {
      await expect(controller.importData({ tables: dump.tables, stopOrphans: true })).rejects.toMatchObject({
        response: {
          code: 'IMPORT_NESTED_TRANSACTION',
          message: expect.stringContaining('stay stopped: ghost') as string,
          stoppedOrphanEngines: ['ghost'],
          failedOrphanEngines: [],
          notices: [expect.stringContaining('waiting; they will not start') as string],
        },
      });
    } finally {
      await outer.rollbackTransaction();
      await outer.release();
    }
  });

  it('refuses an archive with no rows before stopOrphans tears down any engine', async () => {
    // With no sessions in the archive every running engine looks orphaned, and the teardown cannot be
    // undone, yet a backup without rows is always refused. Nothing may be stopped for it.
    await seedSession('s1');
    const stopOrphanEngines = jest.fn().mockResolvedValue({ stopped: ['s1'], notRunning: [], failed: [] });
    const controller = build({ sessionService: { getActiveSessionIds: () => ['s1'], stopOrphanEngines } });

    const res = await controller.importData({ tables: { sessions: [], messages: [] }, stopOrphans: true });

    expect(res.imported).toBe(false);
    expect(res.warnings).toEqual([
      'Backup contained no rows to restore; refused to replace existing data. Check the file.',
    ]);
    expect(stopOrphanEngines).not.toHaveBeenCalled();
    expect(res.stoppedOrphanEngines).toEqual([]);
    expect(await ds.getRepository(Session).count()).toBe(1);
  });

  it('refuses an archive holding a row the import would skip before stopOrphans tears down any engine', async () => {
    // A skipped row always rolls the restore back, and the teardown cannot be undone with it.
    await seedSession('s1');
    const stopOrphanEngines = jest.fn().mockResolvedValue({ stopped: ['ghost'], notRunning: [], failed: [] });
    const controller = build({
      sessionService: { getActiveSessionIds: () => ['ghost'], stopOrphanEngines },
    });
    const dump = await controller.exportData().then(readExport);
    const filters = { conditions: [{ field: 'type', operator: 'is', value: ['text'], negate: true }] };

    const res = await controller.importData({
      tables: {
        ...dump.tables,
        webhooks: [{ id: 'wh1', sessionId: 's1', url: 'https://example.com/hook', events: [], filters }] as never,
      },
      stopOrphans: true,
    });

    expect(res.imported).toBe(false);
    expect(res.warnings).toEqual([expect.stringContaining('Skipped webhook wh1')]);
    expect(stopOrphanEngines).not.toHaveBeenCalled();
    expect(res.stoppedOrphanEngines).toEqual([]);
    expect(res.orphanedEngines).toEqual([]);
    expect(await ds.getRepository(Session).count()).toBe(1);
  });

  // Committed, such a row made every entity read of it throw: GET /sessions answered 500 for every session, and the
  // webhook lookup of each event read the session's webhooks as none.
  it.each([
    ['a session config', 'Skipped session s1: config is not valid JSON'],
    ['webhook headers', 'Skipped webhook wh1: headers is not valid JSON'],
  ])('refuses an archive whose %s does not parse, replacing nothing', async (_case, warning) => {
    await seedSession('s1');
    await ds.getRepository(Webhook).save({ id: 'wh0', sessionId: 's1', url: 'https://example.com/kept' });
    const dump = await build().exportData().then(readExport);
    const [session] = dump.tables.sessions as unknown as Record<string, unknown>[];
    const webhook = { id: 'wh1', sessionId: 's1', url: 'https://example.com/hook', events: ['message.received'] };
    const tables = warning.includes('session')
      ? { ...dump.tables, sessions: [{ ...session, config: '{"maxReconnectAttempts": 3' }] }
      : { ...dump.tables, webhooks: [{ ...webhook, headers: '{"Authorization": "Bearer x"' }] };

    const res = await build().importData({ tables: tables as never });

    expect(res.imported).toBe(false);
    expect(res.warnings).toEqual([warning]);
    expect(await ds.getRepository(Session).find()).toHaveLength(1);
    expect((await ds.getRepository(Webhook).find()).map(w => w.id)).toEqual(['wh0']);
  });

  it('still reports the engines it already stopped when the import rolls back', async () => {
    // The pre-flight teardown runs BEFORE the transaction opens and cannot be rolled back with it.
    // An operator reading imported:false plus empty orphan arrays would conclude nothing happened,
    // while their sessions are actually down.
    await seedSession('s1');
    const stopOrphanEngines = jest.fn().mockResolvedValue({ stopped: ['ghost'], notRunning: [], failed: [] });
    const controller = build({
      sessionService: { getActiveSessionIds: () => ['ghost'], stopOrphanEngines },
    });
    const dump = await controller.exportData().then(readExport);

    // A message row missing the non-null from/to fails mid-import and forces the all-or-nothing rollback.
    const res = await controller.importData({
      tables: {
        ...dump.tables,
        messages: [
          { id: 'mX', sessionId: 's1', chatId: 'c', type: 'text', direction: 'incoming', status: 'sent' },
        ] as never,
      },
      stopOrphans: true,
    });

    expect(res.imported).toBe(false); // the DB really did roll back
    expect(stopOrphanEngines).toHaveBeenCalledWith(['ghost']); // ...but the teardown really did happen
    expect(res.stoppedOrphanEngines).toEqual(['ghost']);
    expect(res.orphanedEngines).toEqual(['ghost']);
    expect(res.restartRequired).toBe(false); // sessions survive the rollback; restart them via the API
  });

  it('calls releaseStoppedOrphans on rollback and never masks the rollback result if cleanup fails', async () => {
    await seedSession('s1');
    const stopOrphanEngines = jest.fn().mockResolvedValue({ stopped: ['ghost'], notRunning: [], failed: ['stuck'] });
    const releaseStoppedOrphans = jest.fn().mockRejectedValue(new Error('transient release failure'));
    const controller = build({
      sessionService: { getActiveSessionIds: () => ['ghost', 'stuck'], stopOrphanEngines, releaseStoppedOrphans },
    });
    const dump = await controller.exportData().then(readExport);

    const res = await controller.importData({
      tables: {
        ...dump.tables,
        messages: [
          { id: 'mX', sessionId: 's1', chatId: 'c', type: 'text', direction: 'incoming', status: 'sent' },
        ] as never,
      },
      stopOrphans: true,
    });

    expect(res.imported).toBe(false);
    expect(res.stoppedOrphanEngines).toEqual(['ghost']);
    expect(res.failedOrphanEngines).toEqual(['stuck']);
    expect(res.restartRequired).toBe(true);
    expect(releaseStoppedOrphans).toHaveBeenCalledWith(['ghost', 'stuck']);
  });

  it('flags restartRequired on a rolled-back import whose orphan teardown failed', async () => {
    // The failed teardown is the one irreversible thing a rollback cannot undo: the Chromium/socket
    // may still be alive, so this must stay true even though no data changed.
    await seedSession('s1');
    const stopOrphanEngines = jest.fn().mockResolvedValue({ stopped: [], notRunning: [], failed: ['ghost'] });
    const controller = build({
      sessionService: { getActiveSessionIds: () => ['ghost'], stopOrphanEngines },
    });
    const dump = await controller.exportData().then(readExport);

    const res = await controller.importData({
      tables: {
        ...dump.tables,
        messages: [
          { id: 'mX', sessionId: 's1', chatId: 'c', type: 'text', direction: 'incoming', status: 'sent' },
        ] as never,
      },
      stopOrphans: true,
    });

    expect(res.imported).toBe(false);
    expect(res.restartRequired).toBe(true);
    expect(res.failedOrphanEngines).toEqual(['ghost']);
  });

  it('stopOrphans=true surfaces a teardown failure as restartRequired:true + a warning (Map reconciled regardless)', async () => {
    await seedSession('s1');
    const stopOrphanEngines = jest.fn().mockResolvedValue({ stopped: ['g1'], notRunning: [], failed: ['g2'] });
    const controller = build({
      sessionService: { getActiveSessionIds: () => ['g1', 'g2'], stopOrphanEngines },
    });
    const dump = await controller.exportData().then(readExport);

    const res = await controller.importData({ tables: dump.tables, stopOrphans: true });

    expect(res.imported).toBe(true);
    expect(res.restartRequired).toBe(true);
    expect(res.failedOrphanEngines).toEqual(['g2']);
    expect(res.stoppedOrphanEngines).toEqual(['g1']);
    expect(res.notices.some(w => w.includes('g2') && w.includes('restart'))).toBe(true);
  });

  it('stopOrphans=true reports notRunning orphans (still initializing) as a warning', async () => {
    await seedSession('s1');
    const stopOrphanEngines = jest.fn().mockResolvedValue({ stopped: ['g1'], notRunning: ['g-init'], failed: [] });
    const controller = build({
      sessionService: { getActiveSessionIds: () => ['g1', 'g-init'], stopOrphanEngines },
    });
    const dump = await controller.exportData().then(readExport);

    const res = await controller.importData({ tables: dump.tables, stopOrphans: true });

    expect(res.imported).toBe(true);
    expect(res.restartRequired).toBe(false);
    expect(res.notices.some(w => w.includes('g-init') && w.includes('initializing'))).toBe(true);
  });

  it('stopOrphans=true is a no-op when there is no sessionService wired', async () => {
    // Some stripped-down module shapes may not import SessionModule; the controller must not throw
    // when stopOrphans is requested but the service is unavailable — it falls back to refuse/force.
    await seedSession('s1');
    const controller = build({}); // no sessionService
    const dump = await controller.exportData().then(readExport);

    // Without sessionService there are no active ids to detect, so no orphan, no 409 — the import
    // proceeds normally. (This matches the @Optional() wiring; the gate only engages when the
    // service is present.)
    const res = await controller.importData({ tables: dump.tables, stopOrphans: true });
    expect(res.imported).toBe(true);
    expect(res.stoppedOrphanEngines).toEqual([]);
  });
});

// The infra module's sensitive ADMIN operations (credential config write, restart/Docker
// orchestration, full-DB + storage export/import) must leave an audit trail — each emits an AuditAction.
describe('InfraDataController audit trail (light-dependency handlers)', () => {
  const makeAudit = (): { logInfo: jest.Mock } => ({ logInfo: jest.fn().mockResolvedValue(null) });

  // Positional service constructor: (config, dataDs, auditService?, sessionService?, lidMappingStore?).
  // auditService is the first trailing @Optional arg. The dataDs override needs entityMetadatas so
  // exportData's registry check sees a fully-migrated connection.
  const build = (
    audit: { logInfo: jest.Mock },
    overrides: Partial<{
      config: unknown;
      dataDs: unknown;
    }> = {},
  ): InfraDataController =>
    new InfraDataController(
      new InfraDataService((overrides.config ?? {}) as never, (overrides.dataDs ?? {}) as never, audit as never),
    );

  afterEach(() => jest.restoreAllMocks());

  it('exportData emits INFRA_DATA_EXPORTED with per-table counts', async () => {
    const audit = makeAudit();
    const controller = build(audit, {
      config: { get: (k: string, d?: unknown) => (k === 'dataDatabase.type' ? 'sqlite' : d) },
      dataDs: { entityMetadatas: EXPORT_TABLES.map(entry => ({ tableName: entry.table })) },
    });
    exportThrough(jest.fn().mockResolvedValue([]));
    await controller.exportData().then(readExport);
    const calls = audit.logInfo.mock.calls as Array<
      [AuditAction, { metadata: { counts: { sessions: number }; includePluginSecrets: boolean } }]
    >;
    expect(calls[0][0]).toBe(AuditAction.INFRA_DATA_EXPORTED);
    expect(calls[0][1].metadata.counts.sessions).toBe(0);
    expect(calls[0][1].metadata.includePluginSecrets).toBe(false);

    await controller.exportData('true').then(readExport);
    expect(calls[1][0]).toBe(AuditAction.INFRA_DATA_EXPORTED);
    expect(calls[1][1].metadata.includePluginSecrets).toBe(true);
  });
});

describe('restoreSessionOwnership', () => {
  const claim = { id: 's1', nodeId: 'node-a', claimedAt: 'c', leaseExpiresAt: 'l', nodeUrl: 'u' };

  it('propagates a failure instead of swallowing it, so the caller can roll the import back', async () => {
    // Swallowing it would be worse than the bug: on PostgreSQL a failed statement aborts the
    // transaction, so the COMMIT that followed would execute as a ROLLBACK and the endpoint would
    // report a fully discarded import as a success.
    await expect(
      restoreSessionOwnership([claim], () => Promise.reject(new Error('db went away')), new Date()),
    ).rejects.toThrow('db went away');
  });

  it('does nothing when there is no ownership to carry', async () => {
    const calls: unknown[][] = [];
    const insert = (_sql: string, params: unknown[]): Promise<unknown> => {
      calls.push(params);
      return Promise.resolve();
    };

    await restoreSessionOwnership(null, insert, new Date());
    await restoreSessionOwnership([], insert, new Date());

    expect(calls).toEqual([]);
  });

  it('binds the values it read, never values from the payload', async () => {
    const bound: unknown[][] = [];
    const statements: string[] = [];
    const insert = (sql: string, params: unknown[]): Promise<unknown> => {
      statements.push(sql);
      bound.push(params);
      return Promise.resolve();
    };

    await restoreSessionOwnership([claim], insert, new Date());

    // 'l' is not a parseable deadline, so it is written back untouched: a value this function cannot
    // interpret is not one it may rewrite.
    expect(bound).toEqual([['node-a', 'c', 'l', 'u', 's1']]);
    expect(statements[0]).toContain('UPDATE sessions SET "nodeId"');
    expect(statements[0]).toContain('"claimedAt"');
    expect(statements[0]).toContain('"leaseExpiresAt"');
    expect(statements[0]).toContain('"nodeUrl"');
  });

  // The lease is a DEADLINE, and the transaction re-applying it can outlive what the deadline has
  // left. These three cases pin which way each kind of claim moves.
  const bindLease = async (leaseExpiresAt: unknown, readAt: Date, now: Date): Promise<unknown> => {
    const bound: unknown[][] = [];
    await restoreSessionOwnership(
      [{ id: 's1', nodeId: 'node-a', claimedAt: 'c', leaseExpiresAt, nodeUrl: 'u' }],
      (_sql, params) => {
        bound.push(params);
        return Promise.resolve();
      },
      readAt,
      now,
    );
    return bound[0][2];
  };

  it('carries a live claim by its remaining time, so a long import cannot expire it', async () => {
    const readAt = new Date('2026-08-06T10:00:00.000Z');
    const commitAt = new Date('2026-08-06T10:02:00.000Z'); // a two-minute restore
    // 30s left when read → 30s left when written, not an expiry two minutes in the past.
    expect(await bindLease('2026-08-06T10:00:30.000Z', readAt, commitAt)).toBe('2026-08-06T10:02:30.000Z');
  });

  it('leaves an already-lapsed claim exactly where it was, so a dead node stays dead', async () => {
    const readAt = new Date('2026-08-06T10:00:00.000Z');
    const commitAt = new Date('2026-08-06T10:02:00.000Z');
    // Shifting this one would resurrect a crashed peer's hold on the session.
    expect(await bindLease('2026-08-06T09:59:00.000Z', readAt, commitAt)).toBe('2026-08-06T09:59:00.000Z');
  });

  it('refuses to carry text that is not the UTC form the writers emit', async () => {
    const readAt = new Date('2026-08-06T10:00:00.000Z');
    const commitAt = new Date('2026-08-06T10:02:00.000Z');
    // `DateTransformer.to` and `leaseParam` both emit toISOString(), so a space-separated stamp can
    // only come from somewhere that does not know this contract — e.g. a future migration DEFAULT of
    // datetime('now'), the shape other columns in this repo already use. new Date() would read it as
    // LOCAL time, and carrying it would write the host's UTC offset back into the column for good.
    //
    // Two days ahead, not seconds: parsed as local time this lands within ±14h of that instant, so it
    // stays in the FUTURE under every timezone and would therefore be carried if the guard were gone.
    // A near stamp would fall through to the already-lapsed branch on a positive-offset host and pass
    // for the wrong reason — which is exactly what it did before this comment existed.
    expect(await bindLease('2026-08-08 10:00:00', readAt, commitAt)).toBe('2026-08-08 10:00:00');
  });

  it('never carries a lease to an earlier instant than the one it read', async () => {
    // A backward clock step between the read and the write-back. Without the clamp the carry would
    // land before the original deadline — re-creating the expired-on-commit state it exists to avoid.
    const readAt = new Date('2026-08-06T10:00:00.000Z');
    const steppedBack = new Date('2026-08-06T09:58:00.000Z');
    expect(await bindLease('2026-08-06T10:00:30.000Z', readAt, steppedBack)).toBe('2026-08-06T10:00:30.000Z');
  });

  it('falls back to the original value when the carry would overflow the Date range', async () => {
    // A throw here would reach the caller's catch, which records a warning — and every claim after
    // this row in the loop would silently never be re-applied.
    const readAt = new Date('2026-08-06T10:00:00.000Z');
    const commitAt = new Date('2026-08-06T10:02:00.000Z');
    const nearMax = '+275760-09-13T00:00:00.000Z'; // the maximum representable Date
    await expect(bindLease(nearMax, readAt, commitAt)).resolves.toBe(nearMax);
  });

  it('preserves the stored shape — Date in, Date out (Postgres); text in, text out (SQLite)', async () => {
    const readAt = new Date('2026-08-06T10:00:00.000Z');
    const commitAt = new Date('2026-08-06T10:02:00.000Z');
    const asDate = await bindLease(new Date('2026-08-06T10:00:30.000Z'), readAt, commitAt);
    expect(asDate).toBeInstanceOf(Date);
    expect((asDate as Date).toISOString()).toBe('2026-08-06T10:02:30.000Z');
    expect(typeof (await bindLease('2026-08-06T10:00:30.000Z', readAt, commitAt))).toBe('string');
    expect(await bindLease(null, readAt, commitAt)).toBeNull();
  });

  it('restores pairedNodeId and pairedNodeUrl alongside ownership when present', async () => {
    const bound: unknown[][] = [];
    const statements: string[] = [];
    const insert = (sql: string, params: unknown[]): Promise<unknown> => {
      statements.push(sql);
      bound.push(params);
      return Promise.resolve();
    };

    await restoreSessionOwnership(
      [
        {
          id: 's1',
          nodeId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          nodeUrl: null,
          pairedNodeId: 'pod-a',
          pairedNodeUrl: 'http://10.0.0.5:2785',
          pairedCredential: 'a'.repeat(64),
          pairedCredentialAt: '2026-08-06T10:00:00.000Z',
        },
      ],
      insert,
      new Date(),
    );

    expect(statements[0]).toContain('"pairedNodeId" = $5');
    expect(statements[0]).toContain('"pairedNodeUrl" = $6');
    expect(statements[0]).toContain('"pairedCredential" = $7');
    expect(statements[0]).toContain('"pairedCredentialAt" = $8');
    expect(bound).toEqual([
      [null, null, null, null, 'pod-a', 'http://10.0.0.5:2785', 'a'.repeat(64), '2026-08-06T10:00:00.000Z', 's1'],
    ]);
  });
});

/**
 * `data.tables.sessions` was dereferenced with `.map()` before anything checked it was an array, so a
 * hand-edited or truncated archive whose table value is a string (or an array of nulls) produced a
 * TypeError — a 500 that tells the operator the server broke, when what actually happened is that
 * their file is malformed. It fires before the transaction opens, so nothing was written; only the
 * answer was wrong.
 */
describe('InfraDataController.importData rejects a malformed table value', () => {
  const controller = () =>
    new InfraDataController(new InfraDataService({ get: () => undefined } as never, {} as never));

  it.each([
    ['a string', 'not-an-array'],
    ['a number', 7],
    ['an object', { id: 'x' }],
  ])('answers 400 when tables.sessions is %s', async (_label, value) => {
    await expect(controller().importData({ tables: { sessions: value } } as never)).rejects.toThrow(
      BadRequestException,
    );
  });

  // Array.isArray alone let `[null]` through, and the RED comment above claimed this case was
  // covered when it was not — the row then died on its first property read, the same 500 with a
  // longer fuse.
  it.each([
    ['a null row', [null]],
    ['a string row', ['nope']],
    ['a nested array', [[]]],
  ])('answers 400 for %s rather than dying on the first property read', async (_label, rows) => {
    await expect(controller().importData({ tables: { sessions: rows } } as never)).rejects.toThrow(BadRequestException);
  });

  it('names the offending table so the operator can fix the file', async () => {
    await expect(controller().importData({ tables: { messages: 'nope' } } as never)).rejects.toThrow(/messages/);
  });

  // Negative twin. It guards OVER-rejection, not deletion: a "must not reject" assertion can never
  // fail when the guard is removed — that is what the four cases above are for. What it does catch is
  // the guard hardening into refusing shapes the endpoint supports: an absent table (a partial
  // archive) and an empty one (a table that legitimately has no rows).
  it.each([
    ['omits a table', { sessions: [{ id: 's1', name: 's1' }] }],
    ['carries an empty table', { sessions: [{ id: 's1', name: 's1' }], messages: [] }],
  ])('does not reject an archive that %s', async (_label, tables) => {
    await expect(controller().importData({ tables } as never)).rejects.not.toThrow(/must be an array/);
  });
});

// Plugin runtime bindings (activeSessions, per-session config) are projected from plugin_instances
// rows and kept in the plugin registry, and the boot pass only adds. A restore that drops an instance
// must retire its binding, or the plugin keeps firing on that session with the dropped config.
describe('InfraDataController.importData re-syncs plugin instance bindings', () => {
  let ds: DataSource;
  const cfg = { get: (key: string, def?: unknown) => (key === 'dataDatabase.type' ? 'sqlite' : def) };

  beforeEach(async () => {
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
      ],
      synchronize: true,
    });
    await ds.initialize();
  });

  afterEach(async () => {
    await ds.destroy();
  });

  const seed = async () => {
    const sessions = ds.getRepository(Session);
    for (const id of ['sess-1', 'sess-2']) {
      await sessions.save(
        sessions.create({ id, name: `session-${id}`, status: SessionStatus.DISCONNECTED, config: {} }),
      );
    }
    const instances = ds.getRepository(PluginInstance);
    for (const [instanceId, sessionScope, token] of [
      ['kept', 'sess-2', 'token-kept'],
      ['dropped', 'sess-1', 'token-dropped'],
    ]) {
      await instances.save(
        instances.create({
          id: `chatwoot:${instanceId}`,
          pluginId: 'chatwoot',
          instanceId,
          sessionScope,
          secret: 's',
          verifyToken: 'v',
          config: { token },
          enabled: true,
        }),
      );
    }
  };

  /** A loader whose runtime state the resync really mutates, as the plugin registry would hold it. */
  const statefulLoader = () => {
    const plugin = {
      manifest: { id: 'chatwoot' },
      activeSessions: ['sess-1', 'sess-2'],
      sessionConfig: { 'sess-1': { token: 'token-dropped' }, 'sess-2': { token: 'token-kept' } } as Record<
        string,
        unknown
      >,
    };
    const loader = {
      getPlugin: (id: string) => (id === 'chatwoot' ? plugin : undefined),
      getAllPlugins: () => [plugin],
      setPluginSessionConfig: (_id: string, scope: string, config: unknown) => {
        plugin.sessionConfig = { ...plugin.sessionConfig, [scope]: config };
      },
      setPluginSessions: (_id: string, sessions: string[]) => {
        plugin.activeSessions = sessions;
      },
      updatePluginConfig: jest.fn(),
    };
    return { plugin, loader };
  };

  const serviceWith = (moduleRef: unknown) =>
    new InfraDataService(cfg as never, ds, undefined, undefined, undefined, undefined, undefined, moduleRef as never);

  it('retires the binding of an instance the backup does not contain (opt-in plaintext export)', async () => {
    await seed();
    const dump = await new InfraDataController(serviceWith(undefined)).exportData('true').then(readExport);
    const tables = {
      ...dump.tables,
      pluginInstances: dump.tables.pluginInstances?.filter(row => row.instanceId !== 'dropped'),
    };
    const { plugin, loader } = statefulLoader();
    const instances = new PluginInstanceService(ds.getRepository(PluginInstance));
    const scopeBinding = new ScopeBindingService(
      instances,
      loader as unknown as PluginLoaderService,
      { logInfo: jest.fn(), logWarn: jest.fn() } as never,
      ds.getRepository(Session),
    );
    const moduleRef = {
      get: jest.fn((token: unknown) => (token === PluginInstanceService ? instances : scopeBinding)),
    };

    const res = await new InfraDataController(serviceWith(moduleRef)).importData({ tables });

    expect(res.imported).toBe(true);
    expect(res.restartRequired).toBe(false);
    expect(moduleRef.get).toHaveBeenCalledWith(ScopeBindingService, { strict: false });
    expect(plugin.activeSessions).toEqual(['sess-2']);
    expect(plugin.sessionConfig).toEqual({ 'sess-1': {}, 'sess-2': { token: 'token-kept' } });
  });

  it('retires all bindings when importing a default-redacted export (kept instance restored disabled)', async () => {
    await seed();
    const dump = await new InfraDataController(serviceWith(undefined)).exportData().then(readExport);
    const tables = {
      ...dump.tables,
      pluginInstances: dump.tables.pluginInstances?.filter(row => row.instanceId !== 'dropped'),
    };
    const { plugin, loader } = statefulLoader();
    const scopeBinding = new ScopeBindingService(
      new PluginInstanceService(ds.getRepository(PluginInstance)),
      loader as unknown as PluginLoaderService,
      { logInfo: jest.fn(), logWarn: jest.fn() } as never,
      ds.getRepository(Session),
    );
    const moduleRef = {
      get: jest.fn((token: unknown) => (token === ScopeBindingService ? scopeBinding : undefined)),
    };

    const res = await new InfraDataController(serviceWith(moduleRef)).importData({ tables });

    expect(res.imported).toBe(true);
    expect(res.restartRequired).toBe(false);
    expect(res.notices.some(n => n.includes('chatwoot:kept'))).toBe(true);
    expect(plugin.activeSessions).toEqual([]);
    expect(plugin.sessionConfig).toEqual({ 'sess-1': {}, 'sess-2': {} });
  });

  it('commits the import and reports a failed resync as a notice with restartRequired', async () => {
    await seed();
    const dump = await new InfraDataController(serviceWith(undefined)).exportData().then(readExport);
    const resyncAfterImport = jest.fn().mockRejectedValue(new Error('registry write failed'));
    const moduleRef = {
      get: (token: unknown) =>
        token === ScopeBindingService
          ? { holdChanges: () => Promise.resolve(() => undefined), resyncAfterImport }
          : undefined,
    };

    const res = await new InfraDataController(serviceWith(moduleRef)).importData({ tables: dump.tables });

    expect(res.imported).toBe(true);
    expect(res.restartRequired).toBe(true);
    expect(res.notices.some(n => n.includes('registry write failed'))).toBe(true);
    // The snapshot handed over is the pre-import state, read before the table was cleared.
    expect(resyncAfterImport).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ pluginId: 'chatwoot', sessionScope: 'sess-1', enabled: true }),
        expect.objectContaining({ pluginId: 'chatwoot', sessionScope: 'sess-2', enabled: true }),
      ]),
    );
  });

  it('names a plugin whose bindings the rebind could not reach in a notice with restartRequired', async () => {
    await seed();
    const dump = await new InfraDataController(serviceWith(undefined)).exportData().then(readExport);
    const resyncAfterImport = jest.fn().mockResolvedValue(['chatwoot']);
    const moduleRef = {
      get: (token: unknown) =>
        token === ScopeBindingService
          ? { holdChanges: () => Promise.resolve(() => undefined), resyncAfterImport }
          : undefined,
    };

    const res = await new InfraDataController(serviceWith(moduleRef)).importData({ tables: dump.tables });

    expect(res.imported).toBe(true);
    expect(res.restartRequired).toBe(true);
    expect(res.notices.filter(n => n.includes('chatwoot') && n.includes('not loaded'))).toHaveLength(1);
  });

  // A change checks the calling key's sessions against the instance row it reads, then writes the row by its id. One
  // that straddles the restore writes the row the import put in that id's place, in a session it never checked.
  describe('and an instance change at the same time', () => {
    const scopedKey = { allowedSessions: ['sess-1'] } as unknown as ApiKey;

    const setup = async () => {
      await seed();
      const repo = ds.getRepository(PluginInstance);
      // The backup holds `dropped` in sess-2 under a secret and config of its own; the live row is in sess-1.
      const archived = { apiKey: 'archived-key', label: 'archived' };
      await repo.update({ id: 'chatwoot:dropped' }, { sessionScope: 'sess-2', secret: 'archived', config: archived });
      const dump = await new InfraDataController(serviceWith(undefined)).exportData('true').then(readExport);
      const live = { apiKey: 'live-key', label: 'live' };
      await repo.update({ id: 'chatwoot:dropped' }, { sessionScope: 'sess-1', secret: 'live', config: live });
      const { loader } = statefulLoader();
      const instances = new PluginInstanceService(repo);
      const audit = { logInfo: jest.fn(), logWarn: jest.fn() } as never;
      const plugins = loader as unknown as PluginLoaderService;
      const scopeBinding = new ScopeBindingService(instances, plugins, audit, ds.getRepository(Session));
      const provided = new Map<unknown, unknown>([
        [ScopeBindingService, scopeBinding],
        [PluginInstanceService, instances],
      ]);
      const moduleRef = { get: (token: unknown) => provided.get(token) };
      const dropped = () => repo.findOneByOrFail({ id: 'chatwoot:dropped' });
      return {
        tables: dump.tables,
        repo,
        instances,
        moduleRef,
        integration: new IntegrationInstanceController(instances, plugins, audit, scopeBinding),
        service: serviceWith(moduleRef),
        secret: async () => (await dropped()).secret,
        config: async () => (await dropped()).config,
      };
    };
    // A base host redirect strips the secrets of the instances that inherit the host: it reads each row and writes it
    // back by id, so across the restore it wrote the config it read over the row the import put in that id's place.
    const redirect = (instances: PluginInstanceService) =>
      instances.sanitizeForBaseRedirect(
        'chatwoot',
        { baseUrl: 'https://a.example' },
        { baseUrl: 'https://b.example' },
        {
          net: { allowConfigHosts: ['baseUrl'] },
          configSchema: {
            type: 'object',
            properties: {
              baseUrl: { type: 'string' },
              apiKey: { type: 'string', secret: true },
              label: { type: 'string' },
            },
          },
        },
      );

    it('finishes a change already past its check before the import replaces the rows', async () => {
      const { tables, instances, integration, service, secret } = await setup();
      let imported = false;
      const regenerate = instances.regenerateSecret.bind(instances);
      jest.spyOn(instances, 'regenerateSecret').mockImplementation(async (pluginId, instanceId) => {
        // Past the key's session check: the write waits for the import to end, unless the import waits for it.
        for (let turn = 0; turn < 200 && !imported; turn++) await new Promise(resolve => setImmediate(resolve));
        return regenerate(pluginId, instanceId);
      });

      const change = integration.regenerate('chatwoot', 'dropped', scopedKey);
      const restore = service.importData({ tables }).finally(() => (imported = true));

      expect((await change).sessionScope).toBe('sess-1');
      expect((await restore).imported).toBe(true);
      expect(await secret()).toBe('archived');
    });

    it('holds a change sent while the import runs until it has ended, and judges the change by the restored row', async () => {
      const { tables, integration, service, secret } = await setup();

      const restore = service.importData({ tables });
      const change = integration.regenerate('chatwoot', 'dropped', scopedKey);

      await expect(change).rejects.toBeInstanceOf(NotFoundException);
      expect((await restore).imported).toBe(true);
      expect(await secret()).toBe('archived');
    });

    it('finishes a redirect strip already under way before the import replaces the rows', async () => {
      const { tables, repo, instances, service, config } = await setup();
      let imported = false;
      const update = repo.update.bind(repo);
      jest.spyOn(repo, 'update').mockImplementationOnce(async (criteria, partial) => {
        // Past its read: the write waits for the import to end, unless the import waits for it.
        for (let turn = 0; turn < 200 && !imported; turn++) await new Promise(resolve => setImmediate(resolve));
        return update(criteria, partial);
      });

      const strip = redirect(instances);
      const restore = service.importData({ tables }).finally(() => (imported = true));

      await strip;
      expect((await restore).imported).toBe(true);
      expect(await config()).toEqual({ apiKey: 'archived-key', label: 'archived' });
    });

    it('holds a redirect strip sent while the restore runs, then strips the restored rows', async () => {
      const { tables, instances, service, config } = await setup();
      const hold = instances.holdSanitization.bind(instances);
      let strip: Promise<void> | undefined;
      jest.spyOn(instances, 'holdSanitization').mockImplementation(async () => {
        const release = await hold();
        strip = redirect(instances);
        return release;
      });

      expect((await service.importData({ tables })).imported).toBe(true);
      await strip;
      expect(await config()).toEqual({ label: 'archived' });
    });

    // The strips are held from the start of the import, so one sent before the restore begins, as while the import
    // stops orphan engines, also waits for it and strips the restored rows.
    it('holds a redirect strip sent before the restore begins, then strips the restored rows', async () => {
      const { tables, instances, moduleRef, config } = await setup();
      let strip: Promise<void> | undefined;
      const ownership = {
        heldByOtherNodes: async () => {
          strip = redirect(instances);
          // Turns of the event loop in which a strip the import does not hold finishes on the live rows.
          for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
          return [];
        },
        suspendLossDetection: () => () => undefined,
        claimableWhere: () => undefined,
      };
      const service = new InfraDataService(
        cfg as never,
        ds,
        undefined,
        undefined,
        undefined,
        ownership as never,
        undefined,
        moduleRef as never,
      );

      expect((await service.importData({ tables })).imported).toBe(true);
      await strip;
      expect(await config()).toEqual({ label: 'archived' });
    });

    it('lets changes through again once an import has failed', async () => {
      const { integration, service } = await setup();

      await expect(service.importData({ tables: { sessions: 'not-an-array' } } as never)).rejects.toThrow(
        BadRequestException,
      );

      expect((await integration.regenerate('chatwoot', 'dropped', scopedKey)).sessionScope).toBe('sess-1');
    });
  });
});

describe('InfraDataService.exportData PostgreSQL snapshot isolation', () => {
  it('wraps PostgreSQL export queries in one READ ONLY REPEATABLE READ transaction with statement_timeout = 0', async () => {
    const runnerQueries: string[] = [];
    const runner = {
      connect: jest.fn().mockResolvedValue(undefined),
      startTransaction: jest.fn().mockResolvedValue(undefined),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      rollbackTransaction: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      query: jest.fn((sql: string) => {
        runnerQueries.push(sql);
        return Promise.resolve([]);
      }),
      isTransactionActive: true,
    };
    const entityMetadatas = EXPORT_TABLES.map(e => ({ tableName: e.table }));
    const pgDs = {
      options: { type: 'postgres' },
      entityMetadatas,
      createQueryRunner: jest.fn().mockReturnValue(runner),
      query: jest.fn().mockResolvedValue([]),
    };
    const svc = new InfraDataService(
      { get: (k: string, d?: unknown) => (k === 'dataDatabase.type' ? 'postgres' : d) } as never,
      pgDs as never,
    );

    await readExport(svc.exportData());

    expect(pgDs.createQueryRunner).toHaveBeenCalledTimes(1);
    expect(runner.startTransaction).toHaveBeenCalledWith('REPEATABLE READ');
    expect(runnerQueries[0]).toMatch(/SET TRANSACTION READ ONLY/i);
    expect(runnerQueries[1]).toMatch(/SET LOCAL statement_timeout = 0/i);
    expect(runner.commitTransaction).toHaveBeenCalledTimes(1);
    expect(runner.release).toHaveBeenCalledTimes(1);
    expect(pgDs.query).not.toHaveBeenCalled();
  });

  it('schema-qualifies raw PostgreSQL queries in exportData() under a custom schema', async () => {
    const runnerQueries: string[] = [];
    const runner = {
      connect: jest.fn().mockResolvedValue(undefined),
      startTransaction: jest.fn().mockResolvedValue(undefined),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      rollbackTransaction: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      query: jest.fn((sql: string) => {
        runnerQueries.push(sql);
        return Promise.resolve([]);
      }),
      isTransactionActive: true,
    };
    const entityMetadatas = EXPORT_TABLES.map(e => ({ tableName: e.table }));
    const pgDs = {
      options: { type: 'postgres', schema: 'tenant_data' },
      entityMetadatas,
      createQueryRunner: jest.fn().mockReturnValue(runner),
      query: jest.fn().mockResolvedValue([]),
    };
    const svc = new InfraDataService(
      { get: (k: string, d?: unknown) => (k === 'dataDatabase.type' ? 'postgres' : d) } as never,
      pgDs as never,
    );

    await readExport(svc.exportData());

    expect(runnerQueries.some(q => q.includes('"tenant_data"."sessions"'))).toBe(true);
    expect(runnerQueries.some(q => q.includes('"tenant_data"."messages"'))).toBe(true);
  });

  it('schema-qualifies the sessionsBeingDeleted pre-flight query during importData() on a custom PostgreSQL schema', async () => {
    const queries: string[] = [];
    const pgDs = {
      options: { type: 'postgres', schema: 'tenant_data' },
      query: jest.fn((sql: string) => {
        queries.push(sql);
        if (sql.includes('"desiredState"')) return Promise.resolve([{ id: 's-deleting' }]);
        return Promise.resolve([]);
      }),
    };
    const svc = new InfraDataService(
      { get: (k: string, d?: unknown) => (k === 'dataDatabase.type' ? 'postgres' : d) } as never,
      pgDs as never,
    );

    await expect(
      svc.importData({ tables: { sessions: [{ id: 's1', name: 's1', status: 'disconnected' } as never] } }),
    ).rejects.toThrow(/being deleted/);
    expect(queries.some(q => q.includes('SELECT id FROM "tenant_data"."sessions" WHERE "desiredState"'))).toBe(true);
  });

  it('preserves the root error when rollbackTransaction and release throw after a PostgreSQL replace failure', async () => {
    const runner = {
      isTransactionActive: false,
      connect: jest.fn().mockResolvedValue(undefined),
      startTransaction: jest.fn(() => {
        runner.isTransactionActive = true;
        return Promise.resolve();
      }),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      rollbackTransaction: jest.fn().mockRejectedValue(new Error('client not queryable during rollback')),
      release: jest.fn().mockRejectedValue(new Error('client release failed')),
      hasTable: jest.fn().mockResolvedValue(false),
      hasColumn: jest.fn().mockResolvedValue(false),
      query: jest.fn((sql: string) => {
        if (sql.includes('DELETE FROM')) return Promise.reject(new Error('connection terminated unexpectedly'));
        return Promise.resolve([]);
      }),
    };
    const pgDs = {
      options: { type: 'postgres' },
      query: jest.fn().mockResolvedValue([]),
      createQueryRunner: jest.fn(() => runner),
    };
    const svc = new InfraDataService(
      { get: (k: string, d?: unknown) => (k === 'dataDatabase.type' ? 'postgres' : d) } as never,
      pgDs as never,
    );

    await expect(
      svc.importData({
        tables: {
          sessions: [{ id: 's1', name: 's1', status: 'disconnected', config: '{}' } as never],
        },
      }),
    ).rejects.toThrow('connection terminated unexpectedly');
    expect(runner.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('stops and forgets a session created and started between the pre-transaction read and DELETE FROM sessions', async () => {
    const stopped: string[][] = [];
    const forgotten: string[] = [];
    const activeIds = new Set<string>();
    const runner = {
      isTransactionActive: false,
      connect: jest.fn().mockResolvedValue(undefined),
      startTransaction: jest.fn(() => {
        runner.isTransactionActive = true;
        return Promise.resolve();
      }),
      commitTransaction: jest.fn(() => {
        runner.isTransactionActive = false;
        return Promise.resolve();
      }),
      rollbackTransaction: jest.fn(() => {
        runner.isTransactionActive = false;
        return Promise.resolve();
      }),
      release: jest.fn().mockResolvedValue(undefined),
      hasTable: jest.fn().mockResolvedValue(false),
      hasColumn: jest.fn().mockResolvedValue(false),
      manager: {
        getRepository: jest.fn(() => ({ update: jest.fn().mockResolvedValue({ affected: 0 }) })),
      },
      query: jest.fn((sql: string) => {
        // Simulates s-late created and started after the pre-tx SELECT id FROM sessions ran.
        if (sql === 'SELECT "id" FROM sessions') {
          activeIds.add('s-late');
          return Promise.resolve([{ id: 's-late' }]);
        }
        return Promise.resolve([]);
      }),
    };
    const pgDs = {
      options: { type: 'postgres' },
      query: jest.fn().mockResolvedValue([]),
      createQueryRunner: jest.fn(() => runner),
    };
    const sessionService = {
      getActiveSessionIds: jest.fn(() => [...activeIds]),
      stopOrphanEngines: jest.fn((ids: string[]) => {
        stopped.push(ids);
        for (const id of ids) activeIds.delete(id);
        return Promise.resolve({ stopped: ids, notRunning: [], failed: [] });
      }),
      forgetSession: jest.fn((id: string) => forgotten.push(id)),
      forgetRestoredRows: jest.fn(),
    };
    const svc = new InfraDataService(
      { get: (k: string, d?: unknown) => (k === 'dataDatabase.type' ? 'postgres' : d) } as never,
      pgDs as never,
      undefined,
      sessionService as never,
    );

    const res = await svc.importData({
      tables: {
        sessions: [{ id: 's-restored', name: 's-restored', status: 'disconnected', config: '{}' } as never],
      },
    });
    expect(res.imported).toBe(true);
    expect(stopped).toEqual([['s-late']]);
    expect(forgotten).toContain('s-late');
  });
});
