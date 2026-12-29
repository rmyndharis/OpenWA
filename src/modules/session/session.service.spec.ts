import { onSessionQuietHoursChanged } from '../../common/utils/quiet-hours';
import { SessionErrorStore } from './session-error-store.service';
import { LoggerService } from '../../common/services/logger.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { PresenceStore } from './presence-store.service';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken, getDataSourceToken } from '@nestjs/typeorm';
import { Repository, DataSource, In, IsNull, LessThanOrEqual, Not, Or, QueryFailedError } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import {
  NotFoundException,
  ConflictException,
  BadRequestException,
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { ConfigService } from '@nestjs/config';
import { SessionService, AUTOSTART_SHUTDOWN_WAIT_MS, AUTOSTART_THROTTLE_MS } from './session.service';
import { SessionOwnershipService } from './session-ownership.service';
import { ShutdownService } from '../../common/services/shutdown.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import {
  SESSION_DELETE_BATCH_MIN_SQLITE,
  SESSION_DELETE_BATCH_SIZE_POSTGRES,
  SESSION_DELETE_BATCH_SIZE_SQLITE,
  SESSION_DELETE_BATCH_TARGET_MS_SQLITE,
  SESSION_DELETE_PAUSE_MS_SQLITE,
  SESSION_DELETE_READ_AHEAD_POSTGRES,
  nextSqliteDeleteBatchSize,
  ServerShuttingDownException,
  SessionStoppedException,
} from './session-engine-controls';
import { decideReconnect, STABLE_READY_MS } from './reconnect-policy';
import { LIVE_WRITE_WAIT_MS } from './session-row-park';
import { ACK_RECONCILE_DELAY_MS } from './message-projector.service';
import {
  QR_AUDIT_READERS_PER_CODE,
  SessionEngineLifecycle,
  type ReconnectState,
} from './session-engine-lifecycle.service';
import { getRequestActor, runWithRequestId, setRequestActor } from '../../common/services/request-context';
import {
  ACCOUNT_REJECTED_REASON,
  AUTH_FAILURE_REASON,
  CONNECTION_REPLACED_REASON,
  LOGOUT_CLEANUP_FAILED_REASON,
  STALE_PROFILE_ADVICE,
  isKnownTerminalEngineFailure,
} from '../../engine/terminal-engine-failure';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionResponseDto } from './dto';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { MessageBatch } from '../message/entities/message-batch.entity';
import { Webhook } from '../webhook/entities/webhook.entity';
import { Template } from '../template/entities/template.entity';
import { AutomationRule } from '../automation/entities/automation-rule.entity';
import { PacingChatSpelling } from '../message/entities/pacing-chat-spelling.entity';
import { BaileysStoredMessage } from '../../engine/adapters/baileys-stored-message.entity';
import { ChatState } from '../../engine/adapters/baileys-chat-state.entity';
import { StatusUpdate } from '../status-store/entities/status-update.entity';
import { WebhookOutboxEvent } from '../webhook/entities/webhook-outbox-event.entity';
import { WebhookDeliveryFailure } from '../webhook/entities/webhook-delivery-failure.entity';
import { IntegrationDeliveryFailure } from '../integration/entities/integration-delivery-failure.entity';
import { SendIdempotencyKey } from '../message/entities/send-idempotency-key.entity';
import { ConversationMapping } from '../integration/entities/conversation-mapping.entity';
import { IngressEvent } from '../integration/entities/ingress-event.entity';
import { LidMapping } from '../../engine/identity/lid-mapping.entity';
import { EngineFactory } from '../../engine/engine.factory';
import { EngineRegistry } from '../../engine/engine-registry.service';
import type { KeyedMutationQueue } from '../../common/utils/keyed-mutation-queue';
import { SessionLidResolver } from './session-lid-resolver.service';
import {
  SessionLivenessWatchdog,
  SESSION_WATCHDOG_INTERVAL_MS,
  SESSION_WATCHDOG_MAX_FAILURES,
  SESSION_WATCHDOG_PROBE_TIMEOUT_MS,
} from './session-liveness-watchdog.service';
import { MessageProjector } from './message-projector.service';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { EventsGateway } from '../events/events.gateway';
import { WebhookService } from '../webhook/webhook.service';
import {
  RECOVERY_MAX_AGE_MS,
  RECOVERY_MAX_RECORD_FAILURES,
  RecoveryQueue,
  recoveryQueueOptions,
  type RecoveryRecord,
} from '../../common/utils/recovery-queue';
import { RecoveryJournal } from '../../common/utils/recovery-journal';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeptHistory, ReceivedRow } from './received-row';
import { KeptChatPurge, journalChatPurge, restoredChatPurge, type ChatPurgeSteps } from './chat-purge-record';
import { HookManager } from '../../core/hooks';
import { StatusStoreService } from '../status-store/status-store.service';
import { captureSessionWrites } from '../../common/utils/session-write-scope';
import {
  IncomingMessage,
  EngineEventCallbacks,
  EngineStatus,
  GroupEvent,
  IncomingCallEvent,
  InboundTicket,
  StoredChatMessageLookup,
} from '../../engine/interfaces/whatsapp-engine.interface';
import { BaileysSessionStore } from '../../engine/adapters/baileys-session-store';
import {
  getSessionReconnectAttemptsTotal,
  getSessionReconnectLoopAlertsTotal,
} from '../../common/metrics/session-reconnect-metrics';
import { AuditService } from '../audit/audit.service';
import { SessionController } from './session.controller';
import { ChatScopeService } from '../auth/chat-scope.service';
import type { ApiKey } from '../auth/entities/api-key.entity';
import { stopRecovery } from '../../../test/helpers/recovery-queue';

/** The (action, context) pair of one audit call, typed so assertions do not fall back to `any`. */
const auditCall = (mock: jest.Mock, index = 0): [string, { sessionId?: string; metadata?: Record<string, unknown> }] =>
  mock.mock.calls[index] as [string, { sessionId?: string; metadata?: Record<string, unknown> }];

function createMockSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-uuid-1',
    name: 'test-session',
    status: SessionStatus.CREATED,
    phone: null,
    pushName: null,
    config: {},
    proxyUrl: null,
    proxyType: null,
    connectedAt: null,
    lastActiveAt: null,
    nodeId: null,
    claimedAt: null,
    leaseExpiresAt: null,
    desiredState: null,
    pairedNodeId: null,
    pairedNodeUrl: null,
    pairedCredential: null,
    pairedCredentialAt: null,
    nodeUrl: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

/** A query builder whose chain methods return itself and whose raw read finds nothing unless told otherwise. */
function chainableQuery(): Record<string, jest.Mock> {
  const query: Record<string, jest.Mock> = {
    getRawMany: jest.fn().mockResolvedValue([]),
    execute: jest.fn().mockResolvedValue({ affected: 1 }),
  };
  for (const name of ['select', 'addSelect', 'where', 'andWhere', 'orderBy', 'addOrderBy', 'limit', 'update', 'set']) {
    query[name] = jest.fn().mockReturnValue(query);
  }
  return query;
}

/** The number the mock engine is linked to; the stored-message lookups keep only the rows that name it. */
const OWN_PHONE = '628444';

describe('SessionService', () => {
  let service: SessionService;
  // The engine-lifecycle verbs/state moved out of SessionService (god-object split); the white-box
  // pokes below target the lifecycle owner directly, the public-API tests stay on `service`.
  let lifecycle: SessionEngineLifecycle;
  /** The real registry the service writes to, read directly for the live-engine proxy snapshot. */
  let registry: EngineRegistry;
  let shutdown: ShutdownService;
  let repository: jest.Mocked<Partial<Repository<Session>>>;
  let messageRepository: jest.Mocked<Partial<Repository<Message>>>;
  let outboxRepository: { target: typeof WebhookOutboxEvent; find: jest.Mock; delete: jest.Mock };
  let failureRepository: { target: typeof WebhookDeliveryFailure; find: jest.Mock; delete: jest.Mock };
  let dataSource: jest.Mocked<Partial<DataSource>>;
  let engineFactory: jest.Mocked<Partial<EngineFactory>>;
  let eventsGateway: jest.Mocked<Partial<EventsGateway>>;
  let webhookService: jest.Mocked<Partial<WebhookService>>;
  let recovery: RecoveryQueue;
  let hookManager: jest.Mocked<Partial<HookManager>>;
  let configService: jest.Mocked<Partial<ConfigService>>;
  let lidMappingStore: jest.Mocked<Partial<LidMappingStoreService>>;
  let statusStore: jest.Mocked<Partial<StatusStoreService>>;
  let auditService: { logWarn: jest.Mock; logInfo: jest.Mock };
  let mockEngine: Record<string, jest.Mock>;

  beforeEach(async () => {
    delete process.env.STATUS_SEED_ON_READY;
    repository = {
      count: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      remove: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      exists: jest.fn().mockResolvedValue(false),
    };

    messageRepository = {
      target: Message,
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn().mockImplementation(chainableQuery),
      // `create()` in TypeORM just builds the entity instance; it does NOT populate @PrimaryGeneratedColumn
      // or @CreateDateColumn. Mirror that: return the input as-is (no id/createdAt) so tests see the same
      // shape the production code does before the `insert()` generated-maps merge.
      create: jest.fn().mockImplementation((data: Partial<Message>) => ({ ...data }) as Message),
      save: jest.fn().mockResolvedValue(undefined),
      // `insert()` returns an InsertResult; `identifiers[0]` carries the PK on both SQLite + Postgres.
      // `generatedMaps[0]` carries createdAt (Postgres yes; SQLite historically no — left absent here to
      // match the local SQLite default DB).
      insert: jest.fn().mockResolvedValue({
        identifiers: [{ id: 'gen-uuid-1' }],
        generatedMaps: [],
        raw: undefined,
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn().mockResolvedValue({ affected: 0 }),
    };

    outboxRepository = {
      target: WebhookOutboxEvent,
      find: jest.fn().mockResolvedValue([]),
      delete: jest.fn().mockResolvedValue({ affected: 0 }),
    };
    failureRepository = {
      target: WebhookDeliveryFailure,
      find: jest.fn().mockResolvedValue([]),
      delete: jest.fn().mockResolvedValue({ affected: 0 }),
    };

    dataSource = {
      options: { type: 'better-sqlite3' } as DataSource['options'],
      // PostgreSQL's share of the advisory lock a database restore holds, which no restore holds here.
      query: jest.fn().mockResolvedValue([{ shared: true }]),
      // Session delete removes the messages, the outbox records and the delivery failures in batches through the
      // data source's own repositories.
      getRepository: jest
        .fn()
        .mockImplementation((entity: unknown) =>
          entity === Session
            ? repository
            : entity === WebhookOutboxEvent
              ? outboxRepository
              : entity === WebhookDeliveryFailure
                ? failureRepository
                : messageRepository,
        ),
      transaction: jest.fn().mockImplementation(async (cb: (manager: unknown) => Promise<unknown>) => {
        const manager = {
          query: jest.fn().mockResolvedValue([{ shared: true }]),
          getRepository: dataSource.getRepository,
          createQueryBuilder: jest.fn().mockImplementation(chainableQuery),
          save: jest.fn().mockImplementation((entity: unknown) => Promise.resolve(entity)),
          // As TypeORM does: a removed entity comes back with its primary key cleared.
          remove: jest.fn().mockImplementation((entity: { id?: string }) => {
            entity.id = undefined;
            return Promise.resolve(entity);
          }),
          delete: jest.fn().mockResolvedValue({ affected: 0 }),
          update: jest.fn().mockResolvedValue({ affected: 0 }),
        };
        return cb(manager);
      }),
    };

    mockEngine = {
      initialize: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn().mockResolvedValue(undefined),
      forceDestroy: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn().mockResolvedValue(undefined),
      logout: jest.fn().mockResolvedValue(undefined),
      getQRCode: jest.fn().mockReturnValue(null),
      getGroups: jest.fn().mockResolvedValue([]),
      getChats: jest.fn().mockResolvedValue([]),
      sendSeen: jest.fn().mockResolvedValue(true),
      markUnread: jest.fn().mockResolvedValue(true),
      deleteChat: jest.fn().mockResolvedValue(true),
      clearChatMessages: jest.fn().mockResolvedValue(true),
      sendChatState: jest.fn().mockResolvedValue(undefined),
      setOnlinePresence: jest.fn().mockResolvedValue(undefined),
      resolveContactPhone: jest.fn().mockResolvedValue('628111222333'),
      rejectCall: jest.fn().mockResolvedValue(undefined),
      getContactStatuses: jest.fn().mockResolvedValue([]),
      getChatHistory: jest.fn().mockResolvedValue([]),
      getContactById: jest.fn().mockResolvedValue(null),
      getPhoneNumber: jest.fn().mockReturnValue(OWN_PHONE),
    };

    engineFactory = {
      create: jest.fn().mockReturnValue(mockEngine),
      purgeSessionData: jest.fn().mockResolvedValue(undefined),
      hasAuthCredentials: jest.fn().mockReturnValue(true),
    };

    eventsGateway = {
      emitSessionStatus: jest.fn(),
      emitSessionAuthenticated: jest.fn(),
      emitSessionDisconnected: jest.fn(),
      emitSessionRestriction: jest.fn(),
      emitPresenceUpdate: jest.fn(),
      emitCallAccepted: jest.fn(),
      emitCallRejected: jest.fn(),
      emitCallMissed: jest.fn(),
      emitMessage: jest.fn(),
      emitMessageSent: jest.fn(),
      emitMessageAck: jest.fn(),
      emitMessageReceipt: jest.fn(),
      emitMessageRevoked: jest.fn(),
      emitMessageReaction: jest.fn(),
      emitMessageEdited: jest.fn(),
      emitGroupJoin: jest.fn(),
      emitGroupJoinRequest: jest.fn(),
      emitGroupLeave: jest.fn(),
      emitGroupUpdate: jest.fn(),
      emitCallReceived: jest.fn(),
      emitStatusReceived: jest.fn(),
      emitQRCode: jest.fn(),
    };

    recovery = new RecoveryQueue(recoveryQueueOptions(false, 0));
    webhookService = {
      dispatch: jest.fn().mockResolvedValue(undefined),
      // The queue a database that cannot answer leaves its work in, shared as the app shares it.
      recoveryQueue: jest.fn(() => recovery),
    };

    auditService = { logWarn: jest.fn().mockResolvedValue(null), logInfo: jest.fn().mockResolvedValue(null) };

    hookManager = {
      // With no handlers registered the real HookManager hands the payload back unchanged.
      execute: jest.fn().mockImplementation((_e: string, data: unknown) => Promise.resolve({ continue: true, data })),
    };

    configService = {
      get: jest.fn().mockImplementation(<T>(_key: string, def?: T): T => def as T),
    };

    lidMappingStore = {
      remember: jest.fn().mockResolvedValue(undefined),
      getCached: jest.fn().mockReturnValue(undefined),
      lidsForPhone: jest.fn().mockReturnValue([]),
      findPhoneForLid: jest.fn().mockResolvedValue(null),
      findLidsForPhone: jest.fn().mockResolvedValue([]),
      onSecondLid: jest.fn(),
    };

    statusStore = {
      captureWrites: jest.fn().mockImplementation((id: string) => captureSessionWrites(dataSource, id)),
      // Default: nothing freshly inserted (callers only dispatch status.received on created=true).
      ingest: jest.fn().mockResolvedValue({ row: {}, created: false }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SessionService,
        SessionEngineLifecycle,
        SessionErrorStore,
        SessionRestrictionStore,
        PresenceStore,
        { provide: AuditService, useValue: auditService },
        {
          provide: getRepositoryToken(Session, 'data'),
          useValue: repository,
        },
        {
          provide: getRepositoryToken(Message, 'data'),
          useValue: messageRepository,
        },
        {
          provide: getDataSourceToken('data'),
          useValue: dataSource,
        },
        { provide: EngineFactory, useValue: engineFactory },
        // Real EngineRegistry, not a mock: it is the live-engine source of truth this service reads
        // and writes on every lifecycle path, and the identity semantics (isLive/deleteIfLive) are
        // exactly what the stale-callback tests below exercise. Its own unit tests cover it directly.
        EngineRegistry,
        SessionLidResolver,
        SessionLivenessWatchdog,
        MessageProjector,
        { provide: EventsGateway, useValue: eventsGateway },
        { provide: WebhookService, useValue: webhookService },
        { provide: HookManager, useValue: hookManager },
        { provide: ConfigService, useValue: configService },
        { provide: LidMappingStoreService, useValue: lidMappingStore },
        { provide: StatusStoreService, useValue: statusStore },
        ShutdownService,
      ],
    }).compile();

    service = module.get<SessionService>(SessionService);
    lifecycle = module.get<SessionEngineLifecycle>(SessionEngineLifecycle);
    registry = module.get<EngineRegistry>(EngineRegistry);
    shutdown = module.get(ShutdownService);
  });

  afterEach(() => stopRecovery(recovery));

  // ── shutdown ──────────────────────────────────────────────────────

  describe('onModuleDestroy', () => {
    it('destroys every engine even if one destroy() throws, and clears the map', async () => {
      const good = { destroy: jest.fn().mockResolvedValue(undefined) };
      const bad = { destroy: jest.fn().mockRejectedValue(new Error('stuck chromium')) };
      const engines = (service as unknown as { engines: Map<string, unknown> }).engines;
      engines.set('s-good', good);
      engines.set('s-bad', bad);

      await expect(service.onModuleDestroy()).resolves.toBeUndefined();

      expect(good.destroy).toHaveBeenCalledTimes(1);
      expect(bad.destroy).toHaveBeenCalledTimes(1);
      expect(engines.size).toBe(0);
    });
  });

  // ── delete/stop teardown resilience ───────────────────────────────
  describe('teardown resilience', () => {
    const enginesOf = () => (service as unknown as { engines: Map<string, unknown> }).engines;
    const stoppingOf = () => (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;

    it('delete() completes when engine.forceDestroy() rejects — map reconciled, row removed, stop-mark cleared', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      const engine = { forceDestroy: jest.fn().mockRejectedValue(new Error('stuck chromium')) };
      enginesOf().set('sess-uuid-1', engine);

      await expect(service.delete('sess-uuid-1')).resolves.toBeUndefined();

      expect(engine.forceDestroy).toHaveBeenCalledTimes(1);
      expect(enginesOf().has('sess-uuid-1')).toBe(false); // Map reconciled despite the failure
      expect(stoppingOf().has('sess-uuid-1')).toBe(false); // stop-mark cleared (no wedge)
      expect(hookManager.execute).toHaveBeenCalledWith('session:deleted', expect.anything(), expect.anything());
      expect(dataSource.transaction).toHaveBeenCalled(); // DB removal still ran
    });

    it('delete() purges the on-disk auth dirs, keyed by the session id, so no credentials outlive the row', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ id: 'sess-uuid-1', name: 'test-session' }),
      );
      enginesOf().set('sess-uuid-1', { forceDestroy: jest.fn().mockResolvedValue(undefined) });

      await service.delete('sess-uuid-1');

      // The name goes with it: a legacy name-keyed directory the boot migration could not rename is
      // still a complete WhatsApp login, and delete is the only path that can take it.
      expect(engineFactory.purgeSessionData).toHaveBeenCalledWith('sess-uuid-1', 'test-session');
    });

    it('delete() delegates the both-engines purge exactly once, after the DB rows are removed', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ id: 'sess-uuid-1', name: 'test-session' }),
      );

      await expect(service.delete('sess-uuid-1')).resolves.toBeUndefined();

      // The factory owns the per-engine best-effort isolation (covered in engine.factory.spec);
      // the service hands it the session ID once, only after the DB removal has committed.
      expect(dataSource.transaction).toHaveBeenCalled();
      expect(engineFactory.purgeSessionData).toHaveBeenCalledTimes(1);
      expect(engineFactory.purgeSessionData).toHaveBeenCalledWith('sess-uuid-1', 'test-session');
      const txOrder = (dataSource.transaction as jest.Mock).mock.invocationCallOrder[0];
      const purgeOrder = (engineFactory.purgeSessionData as jest.Mock).mock.invocationCallOrder[0];
      expect(txOrder).toBeLessThan(purgeOrder);
    });

    it('delete() purges even when no engine is loaded (a stopped session has none)', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ id: 'sess-uuid-1', name: 'test-session' }),
      );
      // No engine in the map — the common delete case.

      await service.delete('sess-uuid-1');

      expect(engineFactory.purgeSessionData).toHaveBeenCalledWith('sess-uuid-1', 'test-session');
    });

    // Name-keyed directories predate 0.23.5, and a session may well be named after a tenant UUID: its
    // shape says nothing about whose login the directory holds. Only a live session id does.
    it('delete() purges the legacy dirs of a UUID-shaped name that is no session id', async () => {
      const uuidName = '0f9e8d7c-6b5a-4938-8271-605f4e3d2c1b';
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: 'sess-uuid-1', name: uuidName }));

      await service.delete('sess-uuid-1');

      expect(repository.exists).toHaveBeenCalledWith({ where: { id: uuidName } });
      expect(engineFactory.purgeSessionData).toHaveBeenCalledWith('sess-uuid-1', uuidName);
    });

    // The name rule lets a session be named after another session's id, whatever that id looks like
    // (an import accepts any safe key). The dirs that name points at are then the other session's
    // live credentials, so the name is kept out of the purge.
    it.each(['better-sqlite3', 'postgres'] as const)(
      "delete() preserves another imported session's id-keyed directories on %s",
      async dialect => {
        Object.assign(dataSource, { options: { type: dialect } });
        (repository.findOne as jest.Mock).mockResolvedValue(
          createMockSession({ id: 'sess-uuid-1', name: 'imported-bob' }),
        );
        (repository.exists as jest.Mock).mockResolvedValue(true);
        await service.delete('sess-uuid-1');
        expect(repository.exists).toHaveBeenCalled();
        expect((engineFactory.purgeSessionData as jest.Mock).mock.calls).toEqual([['sess-uuid-1', undefined]]);
      },
    );

    it.each([false, true])('executes the text ID lookup before legacy cleanup (collision: %s)', async collision => {
      // The portable cast runs through the real TypeORM parser and SQLite driver.
      const sql = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [Session],
        synchronize: true,
      });
      await sql.initialize();
      try {
        const sessions = sql.getRepository(Session);
        if (collision) await sessions.save({ id: 'imported-bob', name: 'other-session' });
        Object.assign(dataSource, { options: { type: 'postgres' } });
        (repository.findOne as jest.Mock).mockResolvedValue(
          createMockSession({ id: 'sess-uuid-1', name: 'imported-bob' }),
        );
        (repository.exists as jest.Mock).mockImplementation((options: Parameters<typeof sessions.exists>[0]) =>
          sessions.exists(options),
        );
        await service.delete('sess-uuid-1');
        await expect((repository.exists as jest.Mock).mock.results[0].value).resolves.toBe(collision);
        expect((engineFactory.purgeSessionData as jest.Mock).mock.calls).toEqual([
          ['sess-uuid-1', collision ? undefined : 'imported-bob'],
        ]);
      } finally {
        await sql.destroy();
      }
    });

    it("delete() keeps the name out of the purge when it is another session's id", async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ id: 'sess-uuid-1', name: 'imported-bob' }),
      );
      (repository.exists as jest.Mock).mockResolvedValue(true);

      await service.delete('sess-uuid-1');

      expect(repository.exists).toHaveBeenCalledWith({ where: { id: 'imported-bob' } });
      expect(engineFactory.purgeSessionData).toHaveBeenCalledTimes(1);
      expect((engineFactory.purgeSessionData as jest.Mock).mock.calls[0]).toEqual(['sess-uuid-1', undefined]);
    });

    it('delete() still purges the id-keyed dirs, and resolves, when the name lookup fails', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ id: 'sess-uuid-1', name: 'test-session' }),
      );
      (repository.exists as jest.Mock).mockRejectedValue(new Error('db gone'));

      await expect(service.delete('sess-uuid-1')).resolves.toBeUndefined();

      expect((engineFactory.purgeSessionData as jest.Mock).mock.calls[0]).toEqual(['sess-uuid-1', undefined]);
    });

    it('stop() escalates to forceDestroy when engine.disconnect() rejects — stop completes with a warning', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const engine = {
        disconnect: jest.fn().mockRejectedValue(new Error('stuck socket')),
        forceDestroy: jest.fn().mockResolvedValue(undefined),
      };
      enginesOf().set('sess-uuid-1', engine);
      const warn = jest.spyOn((lifecycle as unknown as { logger: { warn: (...a: unknown[]) => void } }).logger, 'warn');

      await expect(service.stop('sess-uuid-1')).resolves.toBeDefined();

      expect(engine.disconnect).toHaveBeenCalledTimes(1);
      expect(engine.forceDestroy).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('escalating to force-destroy'),
        expect.objectContaining({ sessionId: 'sess-uuid-1' }),
      );
      expect(enginesOf().has('sess-uuid-1')).toBe(false);
      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.DISCONNECTED });
      warn.mockRestore();
    });

    it('stop() surfaces a retryable 502 when the graceful disconnect AND the force-destroy both fail', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const engine = {
        disconnect: jest.fn().mockRejectedValue(new Error('stuck socket')),
        forceDestroy: jest.fn().mockRejectedValue(new Error('SIGKILL refused')),
      };
      enginesOf().set('sess-uuid-1', engine);

      const thrown = await service.stop('sess-uuid-1').catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(BadGatewayException);
      const response = (thrown as BadGatewayException).getResponse() as { code?: string; message?: string };
      expect(response.code).toBe('SESSION_STOP_INCOMPLETE');
      expect(engine.disconnect).toHaveBeenCalledTimes(1);
      expect(engine.forceDestroy).toHaveBeenCalledTimes(1);
      // The engine leaves the map regardless — it must not hold a concurrency slot — but the stop is
      // reported as incomplete rather than claimed clean for a process that may still be running.
      expect(enginesOf().has('sess-uuid-1')).toBe(false);
      // Local state is still settled, mirroring logout()'s incomplete path.
      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.DISCONNECTED });
    });

    it('delete() still surfaces a real DB-removal failure (engine teardown is best-effort, DB is not)', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (dataSource.transaction as jest.Mock).mockRejectedValueOnce(new Error('db down'));
      enginesOf().set('sess-uuid-1', { forceDestroy: jest.fn().mockResolvedValue(undefined) });

      await expect(service.delete('sess-uuid-1')).rejects.toThrow('db down');
      expect(stoppingOf().has('sess-uuid-1')).toBe(false); // mark still cleared on failure
    });

    it('logout() calls the engine logout (not disconnect), reconciles the map, and marks the session stopping', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const engine = {
        logout: jest.fn().mockResolvedValue(undefined),
        disconnect: jest.fn().mockResolvedValue(undefined),
      };
      enginesOf().set('sess-uuid-1', engine);

      const result = await service.logout('sess-uuid-1');

      // The distinction that matters: disconnect() leaves the device linked on the
      // phone, logout() asks WhatsApp to remove it.
      expect(engine.logout).toHaveBeenCalledTimes(1);
      expect(engine.disconnect).not.toHaveBeenCalled();
      expect(enginesOf().has('sess-uuid-1')).toBe(false); // map reconciled
      // Stop-mark stays set, like stop()/forceKill(): it blocks an in-flight reconnect
      // from resurrecting a session we just unlinked; a later start() clears it.
      expect(stoppingOf().has('sess-uuid-1')).toBe(true);
      // A completed engine-backed unlink wipes the stored credentials on both engines, so the
      // session can never reach READY without a fresh QR — clearing phone takes it out of the boot
      // auto-start query (phone IS NOT NULL) instead of resurrecting it into a QR it can never pass.
      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { phone: null });
      // The returned row reflects the cleared phone.
      expect(result).toBeDefined();
      expect(result.phone).toBeNull();
    });

    // `phone` is the flag that keeps an unlinked session out of the boot auto-start query. It must not
    // depend on the status write that follows the unlink: a failure there reports the logout as failed
    // (the unlink is done either way) but must not leave the session to be resurrected into a QR.
    it('logout() clears phone before the DISCONNECTED write, so a failed status write cannot leave the flag behind', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockImplementation((_id: string, patch: Record<string, unknown>) =>
        'status' in patch ? Promise.reject(new Error('db down')) : Promise.resolve({ affected: 1 }),
      );
      enginesOf().set('sess-uuid-1', { logout: jest.fn().mockResolvedValue(undefined) });

      await expect(service.logout('sess-uuid-1')).rejects.toThrow('db down');

      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { phone: null });
    });

    it('logout() rejects with 502 + stable code SESSION_LOGOUT_INCOMPLETE when the unlink is incomplete — but still tears down locally AND clears phone', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const engine = { logout: jest.fn().mockRejectedValue(new Error('socket already gone')) };
      enginesOf().set('sess-uuid-1', engine);

      // An incomplete engine-backed attempt must surface as a retryable 502 carrying a stable
      // machine code so the dashboard can branch on origin without guessing from the message. The
      // local teardown still completes, and phone is cleared AFTER the attempt (before the throw) so
      // the boot auto-start does not resurrect the session into an uncertain credential state.
      const thrown = await service.logout('sess-uuid-1').catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(BadGatewayException);
      // Nest serializes the object response body into `response`; the stable code lives there.
      const response = (thrown as BadGatewayException).getResponse() as { code?: string; message?: string };
      expect(response.code).toBe('SESSION_LOGOUT_INCOMPLETE');
      expect(response.message).toMatch(/operation.*incomplete/i);
      // The message must not pin the cause to "WhatsApp did not confirm" alone — the operation could
      // be incomplete for several reasons (no identity/no send/no ack/timeout/cleanup failure).
      expect(response.message).not.toMatch(/^WhatsApp did not confirm/);

      expect(engine.logout).toHaveBeenCalledTimes(1);
      expect(enginesOf().has('sess-uuid-1')).toBe(false); // map reconciled
      expect(repository.update).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({ status: SessionStatus.DISCONNECTED }),
      );
      // phone IS cleared after the engine-backed attempt even on the incomplete path: the local
      // credentials were torn down, so re-entering boot auto-start would only resurrect a session
      // that can no longer reach READY.
      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { phone: null });
    });

    // A session with no linked device has nothing to remove: its engine refuses the logout as not ready, and
    // that refusal answers instead of the 502, whose advice to start the session and retry would only repeat.
    it('logout() answers the 409 of a session with no linked device, after the same local teardown', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const refusal = new EngineNotReadyError(
        'This session has no linked WhatsApp device, so there is nothing to unlink.',
      );
      const engine = { logout: jest.fn().mockRejectedValue(refusal) };
      enginesOf().set('sess-uuid-1', engine);

      const thrown = await service.logout('sess-uuid-1').catch((e: unknown) => e);

      expect(thrown).toBe(refusal);
      expect(enginesOf().has('sess-uuid-1')).toBe(false);
      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { phone: null });
      expect(repository.update).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({ status: SessionStatus.DISCONNECTED }),
      );
    });

    it('logout() rejects with 400 when no engine is loaded (session already stopped) and does NOT clear phone', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      enginesOf().delete('sess-uuid-1');

      // With no engine there is nothing to send the unlink through — reporting success would record
      // a SESSION_LOGGED_OUT audit row for an unlink that never happened. A 400 (no engine) does NOT
      // change the row: phone stays exactly as it was.
      await expect(service.logout('sess-uuid-1')).rejects.toBeInstanceOf(BadRequestException);
      // The rejection happens before any teardown side effects: no stop-mark left behind.
      expect(stoppingOf().has('sess-uuid-1')).toBe(false);
      expect(repository.update).not.toHaveBeenCalledWith('sess-uuid-1', { phone: null });
    });

    const pendingTeardownsOf = () =>
      (lifecycle as unknown as { pendingTeardowns: Map<string, Promise<void>> }).pendingTeardowns;

    it('start() waits for a logout teardown that lost its deadline race before creating the engine', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // A logout whose engine promise hangs past the 10s deadline loses the race but keeps
      // running — and it ends in an fs.rm of the profile that start() is about to re-create.
      let releaseLogout!: () => void;
      const wedgedLogout = new Promise<void>(res => {
        releaseLogout = res;
      });
      const engine = { logout: jest.fn().mockReturnValue(wedgedLogout) };
      enginesOf().set('sess-uuid-1', engine);

      jest.useFakeTimers();
      try {
        const logoutCall = service.logout('sess-uuid-1');
        await jest.advanceTimersByTimeAsync(10_000); // deadline fires; the race is lost
        // The deadline loss means the unlink is unconfirmed, so logout() rejects 502 — but the
        // local teardown already ran and the losing promise is still tracked in pendingTeardowns
        // (it settles only when releaseLogout() fires below). The fence is keyed by the session
        // NAME — the on-disk auth-dir key — not the UUID.
        await expect(logoutCall).rejects.toBeInstanceOf(BadGatewayException);
        expect(pendingTeardownsOf().has('test-session')).toBe(true); // still running past the race

        const startCall = service.start('sess-uuid-1');
        await jest.advanceTimersByTimeAsync(1_000); // inside the bounded wait
        expect(engineFactory.create).not.toHaveBeenCalled(); // fresh profile not written yet

        releaseLogout(); // the stale rm now lands BEFORE any fresh credentials exist
        await startCall;
        expect(engineFactory.create).toHaveBeenCalledTimes(1);
        expect(pendingTeardownsOf().has('test-session')).toBe(false); // self-removed on settlement
      } finally {
        jest.useRealTimers();
      }
    });

    // delete() purges the same on-disk dirs a losing logout teardown is still about to remove. Racing
    // them lets the purge run against a directory the stale rm then re-enters, so delete waits too.
    it('delete() waits for a logout teardown that lost its deadline race before purging', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ id: 'sess-uuid-1', name: 'test-session' }),
      );
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      let releaseLogout!: () => void;
      const wedgedLogout = new Promise<void>(res => {
        releaseLogout = res;
      });
      enginesOf().set('sess-uuid-1', { logout: jest.fn().mockReturnValue(wedgedLogout) });

      jest.useFakeTimers();
      try {
        const logoutCall = service.logout('sess-uuid-1');
        await jest.advanceTimersByTimeAsync(10_000);
        await expect(logoutCall).rejects.toBeInstanceOf(BadGatewayException);
        expect(pendingTeardownsOf().has('test-session')).toBe(true);

        const deleteCall = service.delete('sess-uuid-1');
        await jest.advanceTimersByTimeAsync(1_000); // inside the bounded wait
        expect(engineFactory.purgeSessionData).not.toHaveBeenCalled();

        releaseLogout();
        await deleteCall;
        expect(engineFactory.purgeSessionData).toHaveBeenCalledWith('sess-uuid-1', 'test-session');
        expect(pendingTeardownsOf().has('test-session')).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });

    it('start() fails CLOSED with 409 (SESSION_NAME_TEARDOWN_PENDING) when the teardown stays wedged past the bounded wait', async () => {
      // The fence is fail-closed: a teardown that never settles could still land its rm on credentials
      // a (re)created session under the same name would write, so start() must refuse rather than
      // proceed and let the stale rm race the fresh profile.
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const engine = { logout: jest.fn().mockReturnValue(new Promise<void>(() => undefined)) };
      enginesOf().set('sess-uuid-1', engine);

      jest.useFakeTimers();
      try {
        const logoutCall = service.logout('sess-uuid-1');
        await jest.advanceTimersByTimeAsync(10_000);
        await expect(logoutCall).rejects.toBeInstanceOf(BadGatewayException);

        const startCall = service.start('sess-uuid-1');
        startCall.catch(() => undefined); // mark rejection handled across the timer advance below
        await jest.advanceTimersByTimeAsync(10_000); // bounded wait exhausted → fail CLOSED
        const thrown = await startCall.catch((e: unknown) => e);
        expect(thrown).toBeInstanceOf(ConflictException);
        expect((thrown as ConflictException).getResponse()).toMatchObject({
          code: 'SESSION_NAME_TEARDOWN_PENDING',
        });
        // No engine created, and the fence is NOT dropped.
        expect(engineFactory.create).not.toHaveBeenCalled();
        expect(pendingTeardownsOf().has('test-session')).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it('forceKill() force-destroys the engine, reconciles the map, and marks the session stopping', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const engine = { forceDestroy: jest.fn().mockResolvedValue(undefined) };
      enginesOf().set('sess-uuid-1', engine);

      const result = await service.forceKill('sess-uuid-1');

      expect(engine.forceDestroy).toHaveBeenCalledTimes(1);
      expect(enginesOf().has('sess-uuid-1')).toBe(false); // map reconciled
      // Stop-mark stays set (like stop()): it blocks an in-flight reconnect from resurrecting the
      // session we just killed; a later start() clears it.
      expect(stoppingOf().has('sess-uuid-1')).toBe(true);
      expect(result).toBeDefined();
    });

    it('forceKill() surfaces a 502 when forceDestroy() fails, after settling local state', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const engine = { forceDestroy: jest.fn().mockRejectedValue(new Error('still wedged')) };
      enginesOf().set('sess-uuid-1', engine);

      const thrown = await service.forceKill('sess-uuid-1').catch((e: unknown) => e);

      // Not reported as a clean kill (the controller audits only a resolved one): the process may live.
      expect(thrown).toBeInstanceOf(BadGatewayException);
      expect(((thrown as BadGatewayException).getResponse() as { code?: string }).code).toBe(
        'SESSION_FORCE_KILL_INCOMPLETE',
      );
      expect(enginesOf().has('sess-uuid-1')).toBe(false); // map reconciled despite the failure
      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.DISCONNECTED });
    });

    it('forceKill() throws NotFoundException for an unknown session and keeps no stop request', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(null);
      await expect(service.forceKill('nope')).rejects.toThrow(NotFoundException);
      // An id that only ever answers 404 must not leave an entry behind.
      expect((service as unknown as { stopRequests: Map<string, number> }).stopRequests.has('nope')).toBe(false);
    });

    it('forceKill() rejects with BadRequestException when the session has no live engine', async () => {
      // No engine registered: there is nothing to SIGKILL. Resolving would let the controller write
      // a SESSION_FORCE_KILLED audit row for a kill that never happened — mirror logout()'s
      // not-started refusal instead.
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());

      await expect(service.forceKill('sess-uuid-1')).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ── stopOrphanEngines (infra import path) ─────────────────────────
  describe('stopOrphanEngines', () => {
    const enginesOf = () => (service as unknown as { engines: Map<string, unknown> }).engines;
    const stoppingOf = () => (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;

    it('stops each running orphan engine, reconciles the map, and reports stopped', async () => {
      const g1 = { destroy: jest.fn().mockResolvedValue(undefined) };
      const g2 = { destroy: jest.fn().mockResolvedValue(undefined) };
      enginesOf().set('g1', g1);
      enginesOf().set('g2', g2);

      const result = await service.stopOrphanEngines(['g1', 'g2']);

      expect(g1.destroy).toHaveBeenCalledTimes(1);
      expect(g2.destroy).toHaveBeenCalledTimes(1);
      expect(enginesOf().has('g1')).toBe(false);
      expect(enginesOf().has('g2')).toBe(false);
      expect(result.stopped.sort()).toEqual(['g1', 'g2']);
      expect(result.notRunning).toEqual([]);
      expect(result.failed).toEqual([]);
      // The stop mark blocks a late reconnect from resurrecting either id mid-teardown.
      expect(stoppingOf().has('g1')).toBe(true);
      expect(stoppingOf().has('g2')).toBe(true);
    });

    it('reports an id without a live engine as notRunning (still initializing — start() self-aborts via the mark)', async () => {
      const g1 = { destroy: jest.fn().mockResolvedValue(undefined) };
      enginesOf().set('g1', g1);
      // 'g-init' is in the requested list but has no Map entry.

      const result = await service.stopOrphanEngines(['g1', 'g-init']);

      expect(result.stopped).toEqual(['g1']);
      expect(result.notRunning).toEqual(['g-init']);
      expect(result.failed).toEqual([]);
      expect(stoppingOf().has('g-init')).toBe(true); // still marked so start() aborts
    });

    it('surfaces a failing destroy() in the failed bucket while still reconciling both engines from the map', async () => {
      // destroyEngineSafely delegates to teardownEngineSafely, which isolates + time-bounds failures and
      // never throws — a stuck destroy() therefore cannot stall the batch or poison other orphans. The
      // engine is removed from the Map regardless of teardown outcome (it stops holding a slot), but a
      // teardown that threw/timed out must land in `failed` (its Chromium/socket may still be alive),
      // not be misreported as cleanly stopped — the infra import turns `failed` into restartRequired.
      const good = { destroy: jest.fn().mockResolvedValue(undefined) };
      const bad = {
        destroy: jest.fn().mockRejectedValue(new Error('stuck chromium')),
        forceDestroy: jest.fn().mockRejectedValue(new Error('kill failed')),
      };
      enginesOf().set('good', good);
      enginesOf().set('bad', bad);

      const result = await service.stopOrphanEngines(['good', 'bad']);

      expect(good.destroy).toHaveBeenCalledTimes(1);
      expect(bad.destroy).toHaveBeenCalledTimes(1);
      expect(bad.forceDestroy).toHaveBeenCalledTimes(1); // escalated before being reported failed
      // Map reconciled for both regardless of teardown outcome — neither holds a concurrency slot.
      expect(enginesOf().has('good')).toBe(false);
      expect(enginesOf().has('bad')).toBe(false);
      expect(result.stopped).toEqual(['good']);
      expect(result.failed).toEqual(['bad']);
      expect(result.notRunning).toEqual([]);
    });

    it('escalates a failing destroy() to forceDestroy() and reports the orphan stopped when the kill succeeds', async () => {
      const g1 = {
        destroy: jest.fn().mockRejectedValue(new Error('stuck chromium')),
        forceDestroy: jest.fn().mockResolvedValue(undefined),
      };
      enginesOf().set('g1', g1);

      const result = await service.stopOrphanEngines(['g1']);

      expect(g1.forceDestroy).toHaveBeenCalledTimes(1);
      expect(g1.destroy.mock.invocationCallOrder[0]).toBeLessThan(g1.forceDestroy.mock.invocationCallOrder[0]);
      expect(result.stopped).toEqual(['g1']);
      expect(result.failed).toEqual([]);
      expect(enginesOf().has('g1')).toBe(false);
    });

    it('escalates a hung destroy() after its deadline and reports failed only when the kill hangs too', async () => {
      jest.useFakeTimers();
      try {
        const g1 = {
          destroy: jest.fn(() => new Promise<void>(() => undefined)),
          forceDestroy: jest.fn(() => new Promise<void>(() => undefined)),
        };
        enginesOf().set('g1', g1);

        const pending = service.stopOrphanEngines(['g1']);
        await jest.advanceTimersByTimeAsync(10_000);
        expect(g1.forceDestroy).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(10_000);
        const result = await pending;

        expect(result.failed).toEqual(['g1']);
        expect(enginesOf().has('g1')).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });

    it('logs the ids a lease-loss teardown could not stop, and stays quiet when it stops them', async () => {
      let onLost!: (ids: string[]) => Promise<void>;
      const ownership = {
        onLeaseLoss: jest.fn((fn: (ids: string[]) => Promise<void>) => (onLost = fn)),
        setEngineLiveness: jest.fn(),
        startHeartbeat: jest.fn(),
      };
      Object.assign(service as unknown as Record<string, unknown>, { ownership });
      const watchdog = (service as unknown as { watchdog: { start: () => void } }).watchdog;
      jest.spyOn(watchdog, 'start').mockImplementation(() => undefined);
      (configService.get as jest.Mock).mockImplementation(
        <T>(key: string, def?: T): T => (key === 'features' ? { autoStartSessions: false } : def) as T,
      );
      const logger = (service as unknown as { logger: { error: (...a: unknown[]) => void } }).logger;
      const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
      service.onApplicationBootstrap();

      enginesOf().set('ok', { destroy: jest.fn().mockResolvedValue(undefined) });
      await onLost(['ok']);
      expect(error).not.toHaveBeenCalled();

      enginesOf().set('g1', {
        destroy: jest.fn().mockRejectedValue(new Error('stuck')),
        forceDestroy: jest.fn().mockRejectedValue(new Error('kill failed')),
      });
      error.mockClear();
      await onLost(['g1']);
      const leaseLoss = error.mock.calls.find(
        c => (c[2] as { action?: string } | undefined)?.action === 'lease_loss_teardown_failed',
      );
      expect(leaseLoss?.[2]).toEqual({ sessionIds: ['g1'], action: 'lease_loss_teardown_failed' });
    });

    it('is a bounded no-op for an empty id list', async () => {
      const result = await service.stopOrphanEngines([]);
      expect(result).toEqual({ stopped: [], notRunning: [], failed: [] });
    });

    it('cancels an in-flight reconnect for each orphan before teardown', async () => {
      const engine = { destroy: jest.fn().mockResolvedValue(undefined) };
      enginesOf().set('g1', engine);
      const reconnectStates = (
        lifecycle as unknown as {
          reconnectStates: Map<string, unknown>;
        }
      ).reconnectStates;
      reconnectStates.set('g1', { timer: null }); // exercise the cancelReconnect path

      await service.stopOrphanEngines(['g1']);

      expect(reconnectStates.has('g1')).toBe(false);
    });
  });

  // ── create ────────────────────────────────────────────────────────

  describe('create', () => {
    it('should create a new session with CREATED status', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(null); // no duplicate
      (repository.create as jest.Mock).mockReturnValue(session);
      (repository.save as jest.Mock).mockResolvedValue(session);

      const result = await service.create({ name: 'test-session' });

      expect(result.name).toBe('test-session');
      expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ status: SessionStatus.CREATED }));
      expect(hookManager.execute).toHaveBeenCalledWith(
        'session:created',
        expect.objectContaining({ id: session.id, name: 'test-session', status: SessionStatus.CREATED }),
        expect.objectContaining({ sessionId: session.id }),
      );
    });

    it.each(['minGapMs', 'maxPerHour'])('tells the pacing governor the %s a session is created with', async key => {
      const changed: unknown[] = [];
      const off = onSessionQuietHoursChanged((id, config) => changed.push([id, config]));
      try {
        const session = createMockSession({ config: { [key]: 3000 } });
        (repository.findOne as jest.Mock).mockResolvedValue(null);
        (repository.create as jest.Mock).mockReturnValue(session);
        (repository.save as jest.Mock).mockResolvedValue(session);

        await service.create({ name: 'test-session', config: { [key]: 3000 } });

        expect(changed).toEqual([[session.id, { [key]: 3000 }]]);
      } finally {
        off();
      }
    });

    it('hands session:created plugins the API shape, never the proxy credentials or config', async () => {
      const session = createMockSession({
        proxyUrl: 'http://alice:s3cret@proxy.corp:8080',
        proxyType: 'http',
        config: { webhookSecret: 'hush' },
      });
      (repository.findOne as jest.Mock).mockResolvedValue(null);
      (repository.create as jest.Mock).mockReturnValue(session);
      (repository.save as jest.Mock).mockResolvedValue(session);

      const result = await service.create({ name: 'test-session', proxyUrl: 'http://alice:s3cret@proxy.corp:8080' });

      const calls = (hookManager.execute as jest.Mock).mock.calls as [string, unknown][];
      const payload = calls.find(([event]) => event === 'session:created')?.[1];
      expect(payload).toEqual(SessionResponseDto.fromEntity(session, false));
      expect(JSON.stringify(payload)).not.toMatch(/s3cret|hush|proxy/);
      // The caller still gets the saved entity (the controller maps it for the response).
      expect(result).toBe(session);
    });

    it('should throw ConflictException if session name already exists', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());

      await expect(service.create({ name: 'test-session' })).rejects.toThrow(ConflictException);
    });

    it('maps a name UNIQUE-violation on insert to 409 when two concurrent creates race past the pre-check', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(null); // pre-check passes (TOCTOU window)
      (repository.create as jest.Mock).mockReturnValue(createMockSession());
      const uniqueErr = Object.assign(new Error('duplicate key value'), { driverError: { code: '23505' } });
      (dataSource.transaction as jest.Mock).mockRejectedValueOnce(uniqueErr);

      await expect(service.create({ name: 'test-session' })).rejects.toThrow(ConflictException);
    });
  });

  // ── findAll / findOne ─────────────────────────────────────────────

  describe('findAll', () => {
    it('should return all sessions ordered by createdAt DESC', async () => {
      const sessions = [createMockSession(), createMockSession({ id: 'sess-2' })];
      (repository.find as jest.Mock).mockResolvedValue(sessions);

      const result = await service.findAll();

      expect(result).toHaveLength(2);
      expect(repository.find).toHaveBeenCalledWith({ order: { createdAt: 'DESC', id: 'DESC' }, take: 1000, skip: 0 });
    });

    it('scopes results to a session-restricted key', async () => {
      (repository.find as jest.Mock).mockResolvedValue([]);

      await service.findAll(['sess-1', 'sess-2']);

      expect(repository.find).toHaveBeenCalledWith({
        where: { id: In(['sess-1', 'sess-2']) },
        order: { createdAt: 'DESC', id: 'DESC' },
        take: 1000,
        skip: 0,
      });
    });

    it('returns all sessions for an unrestricted key (null/empty allowlist)', async () => {
      (repository.find as jest.Mock).mockResolvedValue([]);

      await service.findAll(null);
      await service.findAll([]);

      expect(repository.find).toHaveBeenCalledTimes(2);
      expect(repository.find).toHaveBeenNthCalledWith(1, {
        order: { createdAt: 'DESC', id: 'DESC' },
        take: 1000,
        skip: 0,
      });
      expect(repository.find).toHaveBeenNthCalledWith(2, {
        order: { createdAt: 'DESC', id: 'DESC' },
        take: 1000,
        skip: 0,
      });
    });

    it('applies bounded pagination to the database query', async () => {
      (repository.find as jest.Mock).mockResolvedValue([]);

      await service.findAll(['sess-1'], { limit: 5000, offset: -5 });

      expect(repository.find).toHaveBeenCalledWith({
        where: { id: In(['sess-1']) },
        order: { createdAt: 'DESC', id: 'DESC' },
        take: 1000,
        skip: 0,
      });
    });

    it('filters by exact name for an unrestricted key', async () => {
      (repository.find as jest.Mock).mockResolvedValue([]);

      await service.findAll(null, { name: 'My-Bot' });

      expect(repository.find).toHaveBeenCalledWith({
        where: { name: 'My-Bot' },
        order: { createdAt: 'DESC', id: 'DESC' },
        take: 1000,
        skip: 0,
      });
    });

    it('ANDs the name filter with the key allowlist in one where clause', async () => {
      (repository.find as jest.Mock).mockResolvedValue([]);

      await service.findAll(['sess-1'], { name: 'other-bot', limit: 10, offset: 5 });

      expect(repository.find).toHaveBeenCalledWith({
        where: { id: In(['sess-1']), name: 'other-bot' },
        order: { createdAt: 'DESC', id: 'DESC' },
        take: 10,
        skip: 5,
      });
    });

    it('never passes an empty or non-string name to the query', async () => {
      (repository.find as jest.Mock).mockResolvedValue([]);

      await service.findAll(null, { name: '' });
      await service.findAll(['sess-1'], { name: ['a', 'b'] as unknown as string });

      expect(repository.find).toHaveBeenNthCalledWith(1, {
        order: { createdAt: 'DESC', id: 'DESC' },
        take: 1000,
        skip: 0,
      });
      expect(repository.find).toHaveBeenNthCalledWith(2, {
        where: { id: In(['sess-1']) },
        order: { createdAt: 'DESC', id: 'DESC' },
        take: 1000,
        skip: 0,
      });
    });
  });

  describe('findOne', () => {
    it('should return session by id', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);

      const result = await service.findOne('sess-uuid-1');
      expect(result.id).toBe('sess-uuid-1');
    });

    it('should throw NotFoundException if session not found', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(null);

      await expect(service.findOne('nonexistent')).rejects.toThrow(NotFoundException);
    });
  });

  // ── start (concurrency) ───────────────────────────────────────────
  describe('start concurrency', () => {
    it('rejects a concurrent second start for the same id, creating only one engine (no orphan)', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);

      // Two near-simultaneous start() calls for the SAME id. The has()->set() window spans an
      // awaited hook, so without a synchronous reservation both would create an engine and the
      // second set() would orphan the first's Chromium/lock dir.
      const results = await Promise.allSettled([service.start('sess-uuid-1'), service.start('sess-uuid-1')]);

      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter(r => r.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(BadRequestException);
      // The decisive assertion: exactly ONE engine was ever created — no orphaned second engine.
      expect(engineFactory.create).toHaveBeenCalledTimes(1);
    });

    it('registers an in-flight start before the findOne await so the import pre-flight sees it', async () => {
      // The infra import pre-flight (getActiveSessionIds) must not miss a start that is still inside
      // its initial findOne round-trip: an import with stopOrphans could otherwise DELETE the session
      // row while an engine for it is being created, orphaning that engine until process restart.
      let releaseFindOne: (session: unknown) => void = () => undefined;
      (repository.findOne as jest.Mock)
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              releaseFindOne = resolve;
            }),
        )
        .mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);

      const started = service.start('sess-uuid-1');
      // findOne has not resolved, so no engine exists yet — but the reservation must already be visible.
      expect(service.getActiveSessionIds()).toContain('sess-uuid-1');

      releaseFindOne(createMockSession());
      await started;
      // The reservation is cleared once start() settles; the registered engine keeps the id active.
      const initializing = (lifecycle as unknown as { initializingSessions: Set<string> }).initializingSessions;
      expect(initializing.has('sess-uuid-1')).toBe(false);
      expect(service.getActiveSessionIds()).toContain('sess-uuid-1');
    });

    it('counts a session waiting to relaunch after a failed reconnect as active for the import pre-flight', () => {
      // Its engine was evicted, but its timer re-registers one, so an import must see it as an orphan.
      const reconnectStates = (lifecycle as unknown as { reconnectStates: Map<string, ReconnectState> })
        .reconnectStates;
      reconnectStates.set('relaunching', { timer: null, attempts: 1, maxAttempts: 5, baseDelay: 1000 });

      expect(service.getActiveSessionIds()).toContain('relaunching');
    });

    it('shows a start in its retry pause to the import pre-flight, and a stopOrphans import cancels it', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      mockEngine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));

      const outcome = service.start('sess-uuid-1').catch((error: unknown) => error);
      for (let i = 0; i < 200 && mockEngine.initialize.mock.calls.length === 0; i++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      for (let i = 0; i < 200 && lifecycle.isEngineActive('sess-uuid-1'); i++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(false);

      expect(service.getActiveSessionIds()).toContain('sess-uuid-1');
      await service.stopOrphanEngines(['sess-uuid-1']);

      expect(await outcome).toBeInstanceOf(SessionStoppedException);
      expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(false);
    });

    it('evicts and tears down the engine when engine.initialize() fails (no orphan wedging the session)', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      mockEngine.initialize.mockRejectedValueOnce(new Error('chromium launch failed'));

      await expect(service.start('sess-uuid-1')).rejects.toThrow('chromium launch failed');

      const engines = (service as unknown as { engines: Map<string, unknown> }).engines;
      expect(engines.has('sess-uuid-1')).toBe(false); // not left orphaned → session can be started again
      // forceDestroy(), not destroy(): initialize() failing usually means the browser/CDP
      // connection is already broken, so only a direct SIGKILL (forceDestroy) reliably reaps the
      // OS-level Chromium process — a graceful destroy() has nothing live to talk to and can only
      // time out, leaving the process orphaned (the actual bug this test now guards against).
      expect(mockEngine.forceDestroy).toHaveBeenCalled();
      expect(mockEngine.destroy).not.toHaveBeenCalled();
    });

    it('maps a whatsapp-web.js auth timeout (bare string) to HTTP 504, not a bare 500 (#733)', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      // whatsapp-web.js throws the PRIMITIVE STRING 'auth timeout' (not an Error) when its inject poll
      // for WA Web's login bootstrap times out — e.g. a dead/unreachable proxy (the proxy.example.com
      // placeholder) blocks the WebSocket so no QR is ever delivered. This must surface as a diagnostic
      // 504, not escape as a meaningless bare 500.
      mockEngine.initialize.mockRejectedValueOnce('auth timeout');

      let caught: unknown;
      try {
        await service.start('sess-uuid-1');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpException);
      expect((caught as HttpException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
    });

    it('retries a transient launch failure once and keeps the claim held', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      // First launch dies on a dead page (EngineTransportError - infrastructure, not the session);
      // the single retry goes through, so the session survives what used to need a process restart.
      mockEngine.initialize
        .mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'))
        .mockResolvedValueOnce(undefined);

      await expect(service.start('sess-uuid-1')).resolves.toBeDefined();

      expect(mockEngine.initialize).toHaveBeenCalledTimes(2);
    });

    /**
     * The shape better-sqlite3 actually throws under write contention: the token lives on `code`,
     * and the message reads `database is locked`. TypeORM copies the driver's own properties onto
     * QueryFailedError and rewrites the message to `SqliteError: database is locked`, so the token
     * appears in neither message. A classifier matching `SQLITE_BUSY` as text cannot fire on either.
     */
    const sqliteBusy = (): QueryFailedError => {
      const driverError = Object.assign(new Error('database is locked'), {
        name: 'SqliteError',
        code: 'SQLITE_BUSY',
      });
      return new QueryFailedError('UPDATE sessions SET status = ?', [], driverError);
    };

    it('retries a locked-database launch failure, which no message text reveals', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      const busy = sqliteBusy();
      // The premise of reading `code`: the token is absent from every message on this error.
      expect(busy.message).not.toContain('SQLITE_BUSY');
      expect(busy.driverError.message).not.toContain('SQLITE_BUSY');
      expect((busy as unknown as { code: string }).code).toBe('SQLITE_BUSY');

      mockEngine.initialize.mockRejectedValueOnce(busy).mockResolvedValueOnce(undefined);

      await expect(service.start('sess-uuid-1')).resolves.toBeDefined();
      expect(mockEngine.initialize).toHaveBeenCalledTimes(2);
    });

    it('does NOT retry a malformed query, which carries a different driver code', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      const driverError = Object.assign(new Error('no such column: nope'), {
        name: 'SqliteError',
        code: 'SQLITE_ERROR',
      });
      mockEngine.initialize.mockRejectedValue(new QueryFailedError('SELECT nope', [], driverError));

      await expect(service.start('sess-uuid-1')).rejects.toBeInstanceOf(QueryFailedError);
      expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
    });

    // Canceled on DATABASE_STATEMENT_TIMEOUT_MS, the statement already held the start that long.
    it('does NOT retry a launch whose statement PostgreSQL canceled on its timeout', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      const driverError = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      mockEngine.initialize.mockRejectedValue(new QueryFailedError('UPDATE sessions SET status = $1', [], driverError));

      await expect(service.start('sess-uuid-1')).rejects.toBeInstanceOf(QueryFailedError);
      expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
    });

    // A database host that does not resolve is transient once the data connection marks its error; an engine's is not.
    it("does NOT retry an engine's DNS failure, whose code a database host can raise too", async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      const dns = Object.assign(new Error('getaddrinfo ENOTFOUND web.whatsapp.com'), {
        code: 'ENOTFOUND',
        syscall: 'getaddrinfo',
      });
      mockEngine.initialize.mockRejectedValue(dns);

      await expect(service.start('sess-uuid-1')).rejects.toBe(dns);
      expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
    });

    it('gives up after the single retry and surfaces the failure (no unbounded loop)', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      mockEngine.initialize.mockRejectedValue(new EngineTransportError('Protocol error: Target closed'));

      await expect(service.start('sess-uuid-1')).rejects.toBeInstanceOf(EngineTransportError);
      expect(mockEngine.initialize).toHaveBeenCalledTimes(2);
    });

    it('does NOT retry a 504 auth timeout: the account/proxy answer propagates immediately', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      mockEngine.initialize.mockRejectedValue(new GatewayTimeoutException('auth timeout'));

      // The lifecycle re-wraps the timeout into its own 504 HttpException; the pinned behavior is
      // the status and that the launch was NOT retried.
      const caught = await service.start('sess-uuid-1').catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(HttpException);
      expect((caught as HttpException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
      expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
    });

    it('allows a fresh start after the previous one completed (reservation is cleared)', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);

      await service.start('sess-uuid-1');
      // Engine is now in the map, so a second start is 'already started' (not wedged at 'starting').
      await expect(service.start('sess-uuid-1')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects starting a new session when MAX_CONCURRENT_SESSIONS is reached', async () => {
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | number => {
        if (key === 'sessions.maxConcurrent') return 1;
        return def as T;
      });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: 'sess-2' }));
      const engines = (service as unknown as { engines: Map<string, unknown> }).engines;
      engines.set('sess-1', mockEngine);

      await expect(service.start('sess-2')).rejects.toThrow(/Maximum concurrent sessions reached/);
      expect(engineFactory.create).not.toHaveBeenCalled();
    });

    it('does not double-count a still-initializing session against MAX_CONCURRENT_SESSIONS', async () => {
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | number => {
        if (key === 'sessions.maxConcurrent') return 2;
        return def as T;
      });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: 'sess-2' }));
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);

      const internals = lifecycle as unknown as {
        engines: Map<string, unknown>;
        initializingSessions: Set<string>;
      };
      // 'sess-1' is mid-initialize: present in BOTH sets (the real overlap window). Deduplicated active
      // count is 1, below the cap of 2 — so starting 'sess-2' must be allowed. The old summed-size
      // logic counted it as 2 (engines.size + initializingSessions.size) and would wrongly reject.
      internals.engines.set('sess-1', mockEngine);
      internals.initializingSessions.add('sess-1');

      await expect(service.start('sess-2')).resolves.toBeDefined();
      expect(engineFactory.create).toHaveBeenCalled();

      internals.engines.clear();
      internals.initializingSessions.clear();
    });
  });

  // ── delete ────────────────────────────────────────────────────────

  describe('delete', () => {
    it('should stop engine and remove session from DB', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.remove as jest.Mock).mockResolvedValue(session);

      await service.delete('sess-uuid-1');

      expect(hookManager.execute).toHaveBeenCalledWith(
        'session:deleted',
        expect.objectContaining({ id: 'sess-uuid-1', name: 'test-session' }),
        expect.any(Object),
      );
    });

    it('should destroy running engine before deleting', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.save as jest.Mock).mockImplementation(s => Promise.resolve(s));
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (repository.remove as jest.Mock).mockResolvedValue(session);

      // Start the session first to create an engine
      await service.start('sess-uuid-1');

      // Now delete
      await service.delete('sess-uuid-1');

      // delete() reaps permanently, so it force-destroys (SIGKILL) rather than a graceful destroy().
      expect(mockEngine.forceDestroy).toHaveBeenCalled();
    });

    it('removes the rest of the child rows and the session explicitly in one transaction after the traffic batches (SQLite cascade is off)', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);

      const managerDelete = jest.fn().mockResolvedValue({ affected: 0 });
      const managerRemove = jest.fn().mockResolvedValue(undefined);
      (dataSource.transaction as jest.Mock).mockImplementationOnce(async (cb: (m: unknown) => Promise<unknown>) =>
        cb({ save: jest.fn(), remove: managerRemove, delete: managerDelete, update: jest.fn() }),
      );

      await service.delete('sess-uuid-1');

      // messages/message_batches have no FK; webhooks/templates/baileys_stored_messages declare an
      // ON DELETE CASCADE FK, but SQLite runs with foreign_keys OFF so it never fires — delete() must
      // clear ALL of them explicitly or a session delete orphans them (webhooks retain the secret).
      expect(managerDelete).toHaveBeenCalledWith(Message, { sessionId: 'sess-uuid-1' });
      expect(managerDelete).toHaveBeenCalledWith(MessageBatch, { sessionId: 'sess-uuid-1' });
      expect(managerDelete).toHaveBeenCalledWith(Webhook, { sessionId: 'sess-uuid-1' });
      expect(managerDelete).toHaveBeenCalledWith(Template, { sessionId: 'sess-uuid-1' });
      expect(managerDelete).toHaveBeenCalledWith(AutomationRule, { sessionId: 'sess-uuid-1' });
      expect(managerDelete).toHaveBeenCalledWith(PacingChatSpelling, { sessionId: 'sess-uuid-1' });
      expect(managerDelete).toHaveBeenCalledWith(BaileysStoredMessage, { sessionId: 'sess-uuid-1' });
      // chat_states and status_updates carry a plain sessionId with no FK at all.
      expect(managerDelete).toHaveBeenCalledWith(ChatState, { sessionId: 'sess-uuid-1' });
      expect(managerDelete).toHaveBeenCalledWith(StatusUpdate, { sessionId: 'sess-uuid-1' });
      // Delivery records keyed on the session: outbox rows, lost-delivery records, dead-letter payloads.
      expect(managerDelete).toHaveBeenCalledWith(WebhookOutboxEvent, { sessionId: 'sess-uuid-1' });
      expect(managerDelete).toHaveBeenCalledWith(WebhookDeliveryFailure, { sessionId: 'sess-uuid-1' });
      expect(managerDelete).toHaveBeenCalledWith(IntegrationDeliveryFailure, { sessionId: 'sess-uuid-1' });
      // Send idempotency claims hold the stored response of a send for 24 h: a session re-created under
      // the same id must not replay one of the deleted session's.
      expect(managerDelete).toHaveBeenCalledWith(SendIdempotencyKey, { sessionId: 'sess-uuid-1' });
      // Kept on purpose: a re-paired session is rebound to its conversations, ingress rows are the
      // instance-keyed dedup record, and LID mappings are a global cache.
      const deleted = managerDelete.mock.calls.map(([entity]) => entity as unknown);
      expect(deleted).not.toContain(ConversationMapping);
      expect(deleted).not.toContain(IngressEvent);
      expect(deleted).not.toContain(LidMapping);
      // Children before the parent.
      const removeOrder = managerRemove.mock.invocationCallOrder[0];
      for (const order of managerDelete.mock.invocationCallOrder) expect(order).toBeLessThan(removeOrder);
      expect(managerRemove).toHaveBeenCalledWith(session);
    });

    describe('messages', () => {
      // A SQLite batch is sized by the clock: the first has the floor's size, and the next scales by how long the
      // last one took. This clock reads the target later on every call, so each batch looks exactly on target and
      // the size holds at the floor; the sizing tests below set the step themselves.
      const BATCH = SESSION_DELETE_BATCH_MIN_SQLITE;
      let clockStep = SESSION_DELETE_BATCH_TARGET_MS_SQLITE;
      let clock: jest.SpyInstance;
      beforeEach(() => {
        let now = 0;
        clockStep = SESSION_DELETE_BATCH_TARGET_MS_SQLITE;
        clock = jest.spyOn(performance, 'now').mockImplementation(() => (now += clockStep));
      });
      afterEach(() => {
        clock.mockRestore();
      });
      const ids = (from: number, count: number): Array<{ id: string }> =>
        Array.from({ length: count }, (_, i) => ({ id: `m${from + i}` }));
      // The messages are read through the query builder: first the pages of rows that have a timestamp, in
      // (timestamp, id) order, then the pages of rows that have none. Each page the script holds is one read.
      const stamped = (from: number, count: number): Array<{ id: string; timestamp: string }> =>
        Array.from({ length: count }, (_, i) => ({ id: `m${from + i}`, timestamp: String(1700000000 + from + i) }));
      const messageQuery = (...pages: Array<Array<{ id: string; timestamp?: string }>>) => {
        const query = chainableQuery();
        for (const page of pages) query.getRawMany.mockResolvedValueOnce(page);
        (messageRepository.createQueryBuilder as jest.Mock).mockReturnValue(query);
        return query;
      };

      /** The page sizes the loop asked for, in order. */
      const takes = (query: Record<string, jest.Mock>): number[] =>
        (query.limit.mock.calls as Array<[number]>).map(([take]) => take);

      it('are removed in batches ahead of the transaction, not by one statement', async () => {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        const query = messageQuery(stamped(0, BATCH), stamped(BATCH, BATCH), stamped(2 * BATCH, 20));

        await service.delete('sess-uuid-1');

        // Three pages of rows with a timestamp, then one read that finds no row without one.
        expect(query.getRawMany).toHaveBeenCalledTimes(4);
        expect(query.limit).toHaveBeenCalledTimes(4);
        for (const [take] of query.limit.mock.calls) expect(take).toBe(BATCH);
        expect(query.where).toHaveBeenNthCalledWith(1, expect.stringContaining('message.sessionId = :sessionId'), {
          sessionId: 'sess-uuid-1',
        });
        // Each page starts after the last row of the one before it, not from the head of the session again.
        // In the order of the cursor: without it the database may hand the rows out in any order and the cursor
        // would skip some.
        expect(query.orderBy).toHaveBeenCalledTimes(4);
        expect(query.addOrderBy).toHaveBeenCalledTimes(4);
        for (const [column, direction] of query.orderBy.mock.calls)
          expect([column, direction]).toEqual(['message.timestamp', 'ASC']);
        for (const [column, direction] of query.addOrderBy.mock.calls)
          expect([column, direction]).toEqual(['message.id', 'ASC']);
        const after = '(message.timestamp, message.id) > (:timestamp, :id)';
        expect(query.andWhere).toHaveBeenCalledTimes(2);
        expect(query.andWhere).toHaveBeenNthCalledWith(1, after, {
          timestamp: 1700000000 + BATCH - 1,
          id: `m${BATCH - 1}`,
        });
        expect(query.andWhere).toHaveBeenNthCalledWith(2, after, {
          timestamp: 1700000000 + 2 * BATCH - 1,
          id: `m${2 * BATCH - 1}`,
        });
        const del = messageRepository.delete as jest.Mock;
        expect(del).toHaveBeenCalledTimes(3);
        // By primary key alone: the ids were read for this session a statement earlier, and a sessionId
        // condition next to an id list makes the database walk the session's remaining rows on every batch.
        expect(del).toHaveBeenNthCalledWith(1, { id: In(ids(0, BATCH).map(row => row.id)) });
        expect(del).toHaveBeenNthCalledWith(3, { id: In(ids(2 * BATCH, 20).map(row => row.id)) });
        // Every batch is out before the transaction that removes the rest and the session row.
        const transaction = dataSource.transaction as jest.Mock;
        expect(del.mock.invocationCallOrder[2]).toBeLessThan(transaction.mock.invocationCallOrder.at(-1)!);
      });

      it('without a timestamp follow the ones with, paged by id', async () => {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        const query = messageQuery(stamped(0, 5), ids(100, BATCH), ids(100 + BATCH, 4));

        await service.delete('sess-uuid-1');

        const del = messageRepository.delete as jest.Mock;
        expect(del).toHaveBeenCalledTimes(3);
        expect(del).toHaveBeenNthCalledWith(1, { id: In(stamped(0, 5).map(row => row.id)) });
        expect(del).toHaveBeenNthCalledWith(2, { id: In(ids(100, BATCH).map(row => row.id)) });
        expect(del).toHaveBeenNthCalledWith(3, { id: In(ids(100 + BATCH, 4).map(row => row.id)) });
        // The short page of the first kind of row ends its pass; the second pass pages after its last id.
        expect(query.where).toHaveBeenNthCalledWith(2, expect.stringContaining('message.timestamp IS NULL'), {
          sessionId: 'sess-uuid-1',
        });
        expect(query.andWhere).toHaveBeenCalledTimes(1);
        expect(query.andWhere).toHaveBeenCalledWith('message.id > :lastId', { lastId: `m${100 + BATCH - 1}` });
      });

      // PostgreSQL's statement time follows the bytes of the rows (inline media payloads), so it keeps a fixed
      // smaller batch whatever the clock says; SQLite starts at the floor and scales to the target. The values are
      // pinned here on purpose.
      it('keeps PostgreSQL batches at a fixed size however long a batch takes', async () => {
        (dataSource as { options: unknown }).options = { type: 'postgres' };
        clockStep = 10 * SESSION_DELETE_BATCH_TARGET_MS_SQLITE;
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        const size = SESSION_DELETE_BATCH_SIZE_POSTGRES;
        const query = messageQuery(stamped(0, size), stamped(size, size), stamped(2 * size, 3));
        outboxRepository.find.mockResolvedValueOnce(ids(0, size + 3));

        await service.delete('sess-uuid-1');

        expect(SESSION_DELETE_BATCH_SIZE_POSTGRES).toBe(500);
        expect(takes(query)).toEqual([size, size, size, size]);
        expect(
          (outboxRepository.delete.mock.calls as Array<[{ id: { value: string[] } }]>).map(
            ([criteria]) => criteria.id.value.length,
          ),
        ).toEqual([size, 3]);
        expect(failureRepository.find).toHaveBeenCalledWith({
          select: { id: true },
          where: { sessionId: 'sess-uuid-1' },
          take: size * SESSION_DELETE_READ_AHEAD_POSTGRES,
        });
      });

      // The outbox records and the delivery failures have no index that orders a session's rows, so a read after
      // every batch goes back over the session's whole range. On PostgreSQL one read feeds several batches; SQLite
      // reads one batch at a time.
      it.each([
        ['outbox records', () => outboxRepository],
        ['delivery failures', () => failureRepository],
      ])('reads the %s ahead on PostgreSQL, one read for several batches', async (_name, pick) => {
        (dataSource as { options: unknown }).options = { type: 'postgres' };
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        const size = SESSION_DELETE_BATCH_SIZE_POSTGRES;
        const window = size * SESSION_DELETE_READ_AHEAD_POSTGRES;
        const table = pick();
        // A stand-in for the table: a read returns the first rows that are left, a delete takes its ids out.
        const left = new Set(ids(0, window + 2 * size + 7).map(row => row.id));
        table.find.mockImplementation(({ take }: { take: number }) =>
          Promise.resolve([...left].slice(0, take).map(id => ({ id }))),
        );
        table.delete.mockImplementation(({ id }: { id: { value: string[] } }) => {
          for (const gone of id.value) left.delete(gone);
          return Promise.resolve({ affected: id.value.length });
        });
        let leftBeforeTransaction = -1;
        const transact = (dataSource.transaction as jest.Mock).getMockImplementation() as (
          cb: unknown,
        ) => Promise<unknown>;
        (dataSource.transaction as jest.Mock).mockImplementation((cb: unknown) => {
          if (left.size > 0) return transact(cb);
          leftBeforeTransaction = left.size;
          return Promise.reject(new Error('closing transaction not under test'));
        });

        await expect(service.delete('sess-uuid-1')).rejects.toThrow('closing transaction not under test');

        expect(SESSION_DELETE_READ_AHEAD_POSTGRES).toBe(20);
        // Two reads of a full window, the second finds the rest; every batch is still out before the transaction.
        expect(table.find.mock.calls.map(([options]) => (options as { take: number }).take)).toEqual([window, window]);
        const batches = (table.delete.mock.calls as Array<[{ id: { value: string[] } }]>).map(
          ([criteria]) => criteria.id.value.length,
        );
        expect(batches).toEqual([...Array<number>(SESSION_DELETE_READ_AHEAD_POSTGRES + 2).fill(size), 7]);
        expect(leftBeforeTransaction).toBe(0);
      });

      it('reads the outbox records one batch at a time on SQLite', async () => {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        outboxRepository.find.mockResolvedValueOnce(ids(0, BATCH)).mockResolvedValueOnce(ids(BATCH, 3));

        await service.delete('sess-uuid-1');

        expect(outboxRepository.find.mock.calls.map(([options]) => (options as { take: number }).take)).toEqual([
          BATCH,
          BATCH,
        ]);
      });

      it.each([
        ['scales to the target time', 1000, 300, 500],
        ['grows by at most a factor of two', 300, 20, 600],
        ['never passes the ceiling', 1500, 20, 2000],
        ['never drops below the floor', 300, 5000, 250],
        ['reads a zero duration as one millisecond', 250, 0, 500],
      ])('sizes the next SQLite batch: %s', (_name: string, rows: number, tookMs: number, expected: number) => {
        expect(nextSqliteDeleteBatchSize(rows, tookMs)).toBe(expected);
      });

      // SQLite runs a batch on the event loop, so between batches it pauses long enough for a request that needs
      // several turns to finish; PostgreSQL's driver gives the loop its turns and only yields.
      it.each([
        ['better-sqlite3', SESSION_DELETE_BATCH_MIN_SQLITE, 2],
        ['postgres', SESSION_DELETE_BATCH_SIZE_POSTGRES, 0],
      ])('pauses between the batches on %s', async (type: string, size: number, pauses: number) => {
        (dataSource as { options: unknown }).options = { type };
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        messageQuery(stamped(0, size), stamped(size, size), stamped(2 * size, 3));
        const timers = jest.spyOn(global, 'setTimeout');

        try {
          await service.delete('sess-uuid-1');

          expect(SESSION_DELETE_PAUSE_MS_SQLITE).toBe(5);
          expect(timers.mock.calls.filter(([, ms]) => ms === SESSION_DELETE_PAUSE_MS_SQLITE)).toHaveLength(pauses);
        } finally {
          timers.mockRestore();
        }
      });

      it('starts a SQLite delete at the floor and grows to the ceiling while batches are fast', async () => {
        clockStep = 1;
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        const query = messageQuery(
          stamped(0, 250),
          stamped(250, 500),
          stamped(750, 1000),
          stamped(1750, 2000),
          stamped(3750, 2000),
          stamped(5750, 10),
        );

        await service.delete('sess-uuid-1');

        expect(SESSION_DELETE_BATCH_MIN_SQLITE).toBe(250);
        expect(SESSION_DELETE_BATCH_SIZE_SQLITE).toBe(2000);
        // Six pages with a timestamp, then the read for the rows without one, which keep the size the loop reached.
        expect(takes(query)).toEqual([250, 500, 1000, 2000, 2000, 2000, 2000]);
        expect(outboxRepository.find).toHaveBeenCalledWith({
          select: { id: true },
          where: { sessionId: 'sess-uuid-1' },
          take: 2000,
        });
      });

      it('shrinks a SQLite batch when the last one ran long, down to the floor', async () => {
        clockStep = 4 * SESSION_DELETE_BATCH_TARGET_MS_SQLITE;
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        const query = messageQuery(stamped(0, 250), stamped(250, 250), stamped(500, 250), stamped(750, 9));

        await service.delete('sess-uuid-1');

        // 250 rows in four times the target would be 62 rows: held at the floor.
        expect(takes(query)).toEqual([250, 250, 250, 250, 250]);
      });

      it.each([
        ['a session with a partial last batch', 2 * BATCH + 7, 4, 3],
        ['a session that fills its last batch exactly', 2 * BATCH, 4, 2],
        ['a session that fits in one batch', 12, 2, 1],
        ['a session without messages', 0, 2, 0],
      ])(
        'need a bounded number of statements for %s',
        async (_name: string, total: number, expectedReads: number, expectedDeletes: number) => {
          (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
          const query = messageQuery();
          // A stand-in for the table: every read returns the next page of what is left. The last read of a
          // pass that fills its final page exactly finds nothing, and the pass of rows without a timestamp
          // costs one read more.
          let left = total;
          query.getRawMany.mockImplementation(() => {
            const take = takes(query)[takes(query).length - 1];
            const page = stamped(total - left, Math.min(left, take));
            left -= page.length;
            return Promise.resolve(page);
          });

          await service.delete('sess-uuid-1');

          expect(query.getRawMany).toHaveBeenCalledTimes(expectedReads);
          const del = messageRepository.delete as jest.Mock;
          expect(del).toHaveBeenCalledTimes(expectedDeletes);
          let removed = 0;
          for (const [criteria] of del.mock.calls as Array<[{ id: { value: string[] } }]>) {
            expect(Object.keys(criteria)).toEqual(['id']);
            expect(criteria.id.value.length).toBeLessThanOrEqual(BATCH);
            removed += criteria.id.value.length;
          }
          expect(removed).toBe(total);
        },
      );

      it('and the webhook outbox records are removed in batches the same way', async () => {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        outboxRepository.find.mockResolvedValueOnce(ids(0, BATCH)).mockResolvedValueOnce(ids(BATCH, 3));

        await service.delete('sess-uuid-1');

        expect(outboxRepository.find).toHaveBeenCalledWith({
          select: { id: true },
          where: { sessionId: 'sess-uuid-1' },
          take: BATCH,
        });
        expect(outboxRepository.delete).toHaveBeenCalledTimes(2);
        expect(outboxRepository.delete).toHaveBeenNthCalledWith(1, { id: In(ids(0, BATCH).map(row => row.id)) });
        expect(outboxRepository.delete).toHaveBeenNthCalledWith(2, { id: In(ids(BATCH, 3).map(row => row.id)) });
        const transaction = dataSource.transaction as jest.Mock;
        expect(outboxRepository.delete.mock.invocationCallOrder[1]).toBeLessThan(
          transaction.mock.invocationCallOrder.at(-1)!,
        );
      });

      it('and the webhook delivery failures are removed in batches the same way', async () => {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        failureRepository.find.mockResolvedValueOnce(ids(0, BATCH)).mockResolvedValueOnce(ids(BATCH, 3));

        await service.delete('sess-uuid-1');

        expect(failureRepository.find).toHaveBeenCalledWith({
          select: { id: true },
          where: { sessionId: 'sess-uuid-1' },
          take: BATCH,
        });
        expect(failureRepository.delete).toHaveBeenCalledTimes(2);
        expect(failureRepository.delete).toHaveBeenNthCalledWith(1, { id: In(ids(0, BATCH).map(row => row.id)) });
        expect(failureRepository.delete).toHaveBeenNthCalledWith(2, { id: In(ids(BATCH, 3).map(row => row.id)) });
        const transaction = dataSource.transaction as jest.Mock;
        expect(failureRepository.delete.mock.invocationCallOrder[1]).toBeLessThan(
          transaction.mock.invocationCallOrder.at(-1)!,
        );
      });

      it('give up the delete when a batch fails, leaving the session row for a retry to finish', async () => {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        messageQuery(stamped(0, BATCH));
        (messageRepository.delete as jest.Mock).mockRejectedValueOnce(new Error('canceling statement'));

        await expect(service.delete('sess-uuid-1')).rejects.toThrow('canceling statement');

        expect(engineFactory.purgeSessionData).not.toHaveBeenCalled();
        expect(repository.remove).not.toHaveBeenCalled();
      });
    });
  });

  // ── start ─────────────────────────────────────────────────────────

  describe('start', () => {
    it('should create engine and set status to INITIALIZING', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');

      expect(engineFactory.create).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'sess-uuid-1', dbSessionId: 'sess-uuid-1' }),
      );
      expect(mockEngine.initialize).toHaveBeenCalled();
      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', {
        status: SessionStatus.INITIALIZING,
      });
    });

    // Anything the gateway fetches on a running session's behalf has to leave through the proxy that
    // session actually started with, which the row alone cannot answer: PATCH /proxy edits the row
    // without restarting the engine (#1626).
    it('records the proxy the engine was created with alongside the engine', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ proxyUrl: 'socks5://p.invalid:1080' }));
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');

      expect(registry.proxyUrl('sess-uuid-1')).toBe('socks5://p.invalid:1080');
    });

    it('should throw BadRequestException if session already started', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');

      await expect(service.start('sess-uuid-1')).rejects.toThrow(BadRequestException);
    });

    it('should execute session:starting hook before initializing engine', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');

      expect(hookManager.execute).toHaveBeenCalledWith(
        'session:starting',
        expect.objectContaining({ sessionId: 'sess-uuid-1' }),
        expect.any(Object),
      );
    });

    it('persists INITIALIZING before engine.initialize() runs (no post-init clobber) — #219', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      let initializingPersistedBeforeInit = false;
      mockEngine.initialize.mockImplementation(() => {
        initializingPersistedBeforeInit = (repository.update as jest.Mock).mock.calls.some(
          (call: unknown[]) => (call[1] as { status?: SessionStatus })?.status === SessionStatus.INITIALIZING,
        );
        return Promise.resolve();
      });

      await service.start('sess-uuid-1');

      // The engine drives status forward via callbacks during initialize(); writing
      // INITIALIZING afterwards would clobber that progress, so it must be set before.
      expect(initializingPersistedBeforeInit).toBe(true);
      const initializingWrites = (repository.update as jest.Mock).mock.calls.filter(
        (call: unknown[]) => (call[1] as { status?: SessionStatus })?.status === SessionStatus.INITIALIZING,
      );
      expect(initializingWrites).toHaveLength(1);
    });
  });

  // ── ownership claim lifecycle (multi-node) ────────────────────────

  describe('ownership release', () => {
    type OwnershipStub = {
      nodeId: string;
      claim: jest.Mock;
      release: jest.Mock;
      owns: jest.Mock;
      captureClaim: jest.Mock;
      isHeldByOtherNode: jest.Mock;
      stopExpiredForeignClaim: jest.Mock;
    };

    // The trailing @Optional constructor dep the DI module deliberately omits; poked onto the
    // instance like the other white-box seams in this file.
    const withOwnership = (claimResult = true): OwnershipStub => {
      const ownership: OwnershipStub = {
        nodeId: 'node-a',
        claim: jest.fn().mockResolvedValue(claimResult),
        release: jest.fn().mockResolvedValue(undefined),
        owns: jest.fn().mockReturnValue(claimResult),
        captureClaim: jest.fn(() => () => true),
        // No live peer holds it unless a test says so — the single-node answer.
        isHeldByOtherNode: jest.fn().mockResolvedValue(false),
        stopExpiredForeignClaim: jest.fn().mockResolvedValue(false),
      };
      Object.assign(service as unknown as Record<string, unknown>, { ownership });
      return ownership;
    };

    /** A row whose desiredState follows the service's own writes, so a stop's keep-down is visible. */
    const trackDesiredState = (): (() => string | null) => {
      let desired: string | null = null;
      (repository.findOne as jest.Mock).mockImplementation(() =>
        Promise.resolve(createMockSession({ desiredState: desired as Session['desiredState'] })),
      );
      (repository.update as jest.Mock).mockImplementation((_where: unknown, patch: Record<string, unknown>) => {
        if ('desiredState' in patch) desired = patch.desiredState as string | null;
        return Promise.resolve({ affected: 1 });
      });
      return () => desired;
    };

    // The stop finished, released its claim and answered 200 while the start still waited on its
    // claim; the start then launched the engine on the released claim and cleared the stop record.
    it('start() refuses with 409 when a stop() lands while its claim is pending', async () => {
      const ownership = withOwnership();
      const desired = trackDesiredState();
      let finishClaim: () => void = () => undefined;
      ownership.claim.mockImplementationOnce(
        () => new Promise<boolean>(resolve => (finishClaim = () => resolve(true))),
      );

      const starting = service.start('sess-uuid-1', { explicit: true });
      const outcome = starting.catch((error: unknown) => error);
      await service.stop('sess-uuid-1');
      const releasesBefore = ownership.release.mock.calls.length;
      finishClaim();

      expect(await outcome).toBeInstanceOf(SessionStoppedException);
      expect(mockEngine.initialize).not.toHaveBeenCalled();
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(false);
      expect(desired()).toBe('stopped');
      expect(ownership.release.mock.calls.length).toBeGreaterThan(releasesBefore);
    });

    // A claim that could not be written launched nothing, so the start answers the retryable 503 a delete
    // answers for the same failure, not a 500.
    it('start() answers 503 and launches nothing when its claim cannot be written', async () => {
      const ownership = withOwnership();
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      ownership.claim.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));

      await expect(service.start('sess-uuid-1', { explicit: true })).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );

      expect(mockEngine.initialize).not.toHaveBeenCalled();
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(false);
    });

    it('start() answers 503 when the re-claim of its one retry cannot be written', async () => {
      const ownership = withOwnership();
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (engineFactory.create as jest.Mock).mockClear().mockReturnValue(mockEngine);
      mockEngine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));
      ownership.claim
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));

      await expect(service.start('sess-uuid-1')).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(false);
    });

    // The same race with a force-kill: the start sent while the engine still ran launched a new one
    // once its claim resolved and cleared the stop record the kill had just written.
    it.each([false, true])('retires a pending start after logout (incomplete: %s)', async incomplete => {
      const ownership = withOwnership();
      const desired = trackDesiredState();
      registry.set('sess-uuid-1', mockEngine as never);
      if (incomplete) mockEngine.logout.mockRejectedValueOnce(new Error('unlink unavailable'));
      let finishClaim: () => void = () => undefined;
      ownership.claim.mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            finishClaim = () => resolve(true);
          }),
      );
      const outcome = service.start('sess-uuid-1', { explicit: true }).catch((error: unknown) => error);
      if (incomplete) await expect(service.logout('sess-uuid-1')).rejects.toBeInstanceOf(BadGatewayException);
      else await service.logout('sess-uuid-1');
      finishClaim();

      expect(await outcome).toBeInstanceOf(SessionStoppedException);
      expect(engineFactory.create).not.toHaveBeenCalled();
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(false);
      expect(desired()).toBeNull();
      await service.start('sess-uuid-1', { explicit: true });
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(true);
    });

    it('keeps a pending start eligible when logout has no engine', async () => {
      const ownership = withOwnership();
      trackDesiredState();
      let finishClaim: () => void = () => undefined;
      ownership.claim.mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            finishClaim = () => resolve(true);
          }),
      );
      const starting = service.start('sess-uuid-1', { explicit: true });
      await expect(service.logout('sess-uuid-1')).rejects.toBeInstanceOf(BadRequestException);
      finishClaim();
      await starting;
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(true);
    });

    it('start() refuses with 409 when a forceKill() lands while its claim is pending', async () => {
      const ownership = withOwnership();
      const desired = trackDesiredState();
      (service as unknown as { engines: Map<string, unknown> }).engines.set('sess-uuid-1', {
        forceDestroy: jest.fn().mockResolvedValue(undefined),
      });
      let finishClaim: () => void = () => undefined;
      ownership.claim.mockImplementationOnce(
        () => new Promise<boolean>(resolve => (finishClaim = () => resolve(true))),
      );

      const starting = service.start('sess-uuid-1', { explicit: true });
      const outcome = starting.catch((error: unknown) => error);
      await service.forceKill('sess-uuid-1');
      finishClaim();

      expect(await outcome).toBeInstanceOf(SessionStoppedException);
      expect(mockEngine.initialize).not.toHaveBeenCalled();
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(false);
      expect(desired()).toBe('stopped');
    });

    // A refused force-kill took nothing down, so a start waiting on its claim must still launch.
    it('start() still launches after a forceKill() refused with 400 while its claim is pending', async () => {
      const ownership = withOwnership();
      trackDesiredState();
      let finishClaim: () => void = () => undefined;
      ownership.claim.mockImplementationOnce(
        () => new Promise<boolean>(resolve => (finishClaim = () => resolve(true))),
      );

      const starting = service.start('sess-uuid-1', { explicit: true });
      await expect(service.forceKill('sess-uuid-1')).rejects.toThrow(BadRequestException);
      finishClaim();
      await starting;

      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(true);
    });

    // The claim resolves while the force-kill is still reading the row, and the start's own read is
    // held so no engine appears meanwhile: a kill that ends in a 400 (no engine) or in a failed read
    // took nothing down, so the start must still launch.
    type SettleRead = (resolveRead: (row: Session) => void, failRead: (error: Error) => void) => void;
    it.each<[string, SettleRead]>([
      ['refused with 400', resolveRead => resolveRead(createMockSession())],
      ['whose row read fails', (_resolveRead, failRead) => failRead(new Error('connection terminated'))],
    ])('start() still launches when a forceKill() %s overlaps its claim', async (_label, settleRead) => {
      const ownership = withOwnership();
      const desired = trackDesiredState();
      let finishClaim: () => void = () => undefined;
      ownership.claim.mockImplementationOnce(
        () => new Promise<boolean>(resolve => (finishClaim = () => resolve(true))),
      );
      const starting = service.start('sess-uuid-1', { explicit: true });
      await new Promise(resolve => setImmediate(resolve));

      let resolveKillRead: (row: Session) => void = () => undefined;
      let failKillRead: (error: Error) => void = () => undefined;
      let resolveStartRead: (row: Session) => void = () => undefined;
      (repository.findOne as jest.Mock)
        .mockImplementationOnce(
          () =>
            new Promise<Session>((resolve, reject) => {
              resolveKillRead = resolve;
              failKillRead = reject;
            }),
        )
        .mockImplementationOnce(() => new Promise<Session>(resolve => (resolveStartRead = resolve)));
      const killing = service.forceKill('sess-uuid-1').catch((error: unknown) => error);
      finishClaim();
      await new Promise(resolve => setImmediate(resolve));
      settleRead(resolveKillRead, failKillRead);
      await killing;
      resolveStartRead(createMockSession());
      await starting;

      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(true);
      expect(desired()).not.toBe('stopped');
    });

    // An engine registered while the force-kill read the row is still killed, and still counted.
    it('start() refuses with 409 when a forceKill() finds an engine only after its row read', async () => {
      const ownership = withOwnership();
      trackDesiredState();
      let finishClaim: () => void = () => undefined;
      ownership.claim.mockImplementationOnce(
        () => new Promise<boolean>(resolve => (finishClaim = () => resolve(true))),
      );
      const starting = service.start('sess-uuid-1', { explicit: true });
      const outcome = starting.catch((error: unknown) => error);
      await new Promise(resolve => setImmediate(resolve));

      let resolveKillRead: (row: Session) => void = () => undefined;
      (repository.findOne as jest.Mock).mockImplementationOnce(
        () => new Promise<Session>(resolve => (resolveKillRead = resolve)),
      );
      const killing = service.forceKill('sess-uuid-1');
      (service as unknown as { engines: Map<string, unknown> }).engines.set('sess-uuid-1', {
        forceDestroy: jest.fn().mockResolvedValue(undefined),
      });
      resolveKillRead(createMockSession());
      await killing;
      finishClaim();

      expect(await outcome).toBeInstanceOf(SessionStoppedException);
      expect(mockEngine.initialize).not.toHaveBeenCalled();
    });

    // The teardown finished while a start sent after it still waited on its claim, and handed back
    // the claim that start had just taken: the start then ran its engine on a row no node held.
    it.each([
      ['stop', true],
      ['stop', false],
      ['logout', true],
      ['logout', false],
      ['forceKill', true],
      ['forceKill', false],
    ] as const)('%s() leaves the claim to a start still claiming it (teardown completes: %s)', async (verb, clean) => {
      const ownership = withOwnership();
      trackDesiredState();
      const teardown = () => (clean ? Promise.resolve() : Promise.reject(new Error('engine wedged')));
      (service as unknown as { engines: Map<string, unknown> }).engines.set('sess-uuid-1', {
        disconnect: jest.fn(teardown),
        logout: jest.fn(teardown),
        forceDestroy: jest.fn(teardown),
      });
      let finishClaim: () => void = () => undefined;
      ownership.claim.mockImplementationOnce(
        () => new Promise<boolean>(resolve => (finishClaim = () => resolve(true))),
      );

      const tearingDown = service[verb]('sess-uuid-1').catch((error: unknown) => error);
      const starting = service.start('sess-uuid-1', { explicit: true });
      const teardownOutcome = await tearingDown;
      finishClaim();
      await starting;

      if (!clean) expect(teardownOutcome).toBeInstanceOf(BadGatewayException);
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(true);
      expect(ownership.release).not.toHaveBeenCalled();
    });

    // A duplicate start of the same id (a double click, a client retry) must hold the claim as well:
    // the first start returning early must not leave the second one's claim to the teardown.
    it('stop() leaves the claim to a duplicate start still claiming it after the first start failed', async () => {
      const ownership = withOwnership();
      trackDesiredState();
      (service as unknown as { engines: Map<string, unknown> }).engines.set('sess-uuid-1', {
        disconnect: jest.fn().mockResolvedValue(undefined),
      });
      let finishFirstClaim: () => void = () => undefined;
      let finishSecondClaim: () => void = () => undefined;
      // The first start is refused because a peer holds the session (the stop's own check found none before it).
      ownership.isHeldByOtherNode.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      ownership.claim
        .mockImplementationOnce(() => new Promise<boolean>(resolve => (finishFirstClaim = () => resolve(false))))
        .mockImplementationOnce(() => new Promise<boolean>(resolve => (finishSecondClaim = () => resolve(true))));

      const stopping = service.stop('sess-uuid-1');
      const first = service.start('sess-uuid-1', { explicit: true }).catch((error: unknown) => error);
      const second = service.start('sess-uuid-1', { explicit: true });
      finishFirstClaim();
      expect(await first).toBeInstanceOf(ConflictException);
      await stopping;
      finishSecondClaim();
      await second;

      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(true);
      expect(ownership.release).not.toHaveBeenCalled();
    });

    it('start() does not retry a transient failure when a stop() lands while the re-claim is pending', async () => {
      const ownership = withOwnership();
      const desired = trackDesiredState();
      (engineFactory.create as jest.Mock).mockReturnValue(mockEngine);
      mockEngine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));
      let finishClaim: () => void = () => undefined;
      let reclaimed: () => void = () => undefined;
      const reclaim = new Promise<void>(resolve => (reclaimed = resolve));
      ownership.claim.mockResolvedValueOnce(true).mockImplementationOnce(() => {
        reclaimed();
        return new Promise<boolean>(resolve => (finishClaim = () => resolve(true)));
      });

      const outcome = service.start('sess-uuid-1', { explicit: true }).catch((error: unknown) => error);
      await reclaim;
      await service.stop('sess-uuid-1');
      finishClaim();

      expect(await outcome).toBeInstanceOf(SessionStoppedException);
      expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(false);
      expect(desired()).toBe('stopped');
    });

    // Two overlapping starts of one session: the first fails before launching while the second has already
    // written its claim, and handing the claim back then left the second's engine on a row no node held.
    it('start() leaves the claim to a second start in flight when the first one fails', async () => {
      const ownership = withOwnership();
      let finishFirstClaim: () => void = () => undefined;
      ownership.claim
        .mockImplementationOnce(() => new Promise<boolean>(resolve => (finishFirstClaim = () => resolve(true))))
        .mockResolvedValue(true);
      let launchSecond: () => void = () => undefined;
      // The second start's claim resolves at once, so it reaches the engine launch before the first.
      jest
        .spyOn(lifecycle, 'start')
        .mockImplementationOnce(
          () => new Promise<Session>(resolve => (launchSecond = () => resolve(createMockSession()))),
        )
        .mockRejectedValueOnce(new BadRequestException('refused'));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);

      const first = service.start('sess-uuid-1').catch((error: unknown) => error);
      const second = service.start('sess-uuid-1');
      await new Promise(resolve => setImmediate(resolve));
      finishFirstClaim();
      expect(await first).toBeInstanceOf(BadRequestException);

      expect(ownership.release).not.toHaveBeenCalled();
      launchSecond();
      await second;
      // Nothing runs here once the last start is out, so the claim is handed back then, once.
      expect(ownership.release).toHaveBeenCalledTimes(1);
    });

    it('start() keeps its own outcome when the claim the last start owes cannot be handed back', async () => {
      const ownership = withOwnership();
      ownership.release.mockRejectedValue(new Error('database unreachable'));
      let finishFirstClaim: () => void = () => undefined;
      ownership.claim
        .mockImplementationOnce(() => new Promise<boolean>(resolve => (finishFirstClaim = () => resolve(true))))
        .mockResolvedValue(true);
      let launchSecond: () => void = () => undefined;
      jest
        .spyOn(lifecycle, 'start')
        .mockImplementationOnce(
          () => new Promise<Session>(resolve => (launchSecond = () => resolve(createMockSession()))),
        )
        .mockRejectedValueOnce(new BadRequestException('refused'));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);

      const first = service.start('sess-uuid-1').catch((error: unknown) => error);
      const second = service.start('sess-uuid-1');
      await new Promise(resolve => setImmediate(resolve));
      finishFirstClaim();
      await first;
      launchSecond();

      await expect(second).resolves.toBeDefined();
    });

    it('start() hands the claim back once when two overlapping starts both fail', async () => {
      const ownership = withOwnership();
      jest.spyOn(lifecycle, 'start').mockRejectedValue(new BadRequestException('refused'));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);

      const outcomes = await Promise.all([
        service.start('sess-uuid-1').catch((error: unknown) => error),
        service.start('sess-uuid-1').catch((error: unknown) => error),
      ]);

      expect(outcomes.every(outcome => outcome instanceof BadRequestException)).toBe(true);
      expect(ownership.release).toHaveBeenCalledTimes(1);
    });

    it('start() releases the claim when the launch fails and nothing stays alive here', async () => {
      const ownership = withOwnership();
      jest.spyOn(lifecycle, 'start').mockRejectedValue(new Error('engine init failed'));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);

      await expect(service.start('sess-uuid-1')).rejects.toThrow('engine init failed');

      expect(ownership.claim).toHaveBeenCalledWith('sess-uuid-1');
      expect(ownership.release).toHaveBeenCalledWith('sess-uuid-1');
    });

    // The engine's own cap check runs after the claim, and its refusal releases the claim to no node:
    // a row nobody holds is never adopted by a peer, so the session stayed down until a reboot.
    it('start() at MAX_CONCURRENT_SESSIONS refuses before claiming, leaving the lease for a peer', async () => {
      const ownership = withOwnership();
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | number =>
        key === 'sessions.maxConcurrent' ? 1 : (def as T),
      );
      jest.spyOn(lifecycle, 'startSlotHolders').mockReturnValue(new Set(['other']));
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      const engineStart = jest.spyOn(lifecycle, 'start');

      await expect(service.start('sess-uuid-1')).rejects.toThrow('Maximum concurrent sessions reached (1)');

      expect(ownership.claim).not.toHaveBeenCalled();
      expect(ownership.release).not.toHaveBeenCalled();
      expect(engineStart).not.toHaveBeenCalled();
    });

    // Both starts passed the cap check while neither had reached the engine yet, so the second
    // claimed its lapsed lease, met the engine's own cap refusal, and released the lease to no node.
    it('start() racing another start for the last slot refuses before claiming', async () => {
      const ownership = withOwnership();
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | number =>
        key === 'sessions.maxConcurrent' ? 2 : (def as T),
      );
      jest.spyOn(lifecycle, 'startSlotHolders').mockImplementation(() => new Set(['other']));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      let finishClaim = (): void => undefined;
      ownership.claim.mockImplementationOnce(
        () => new Promise<boolean>(resolve => (finishClaim = () => resolve(true))),
      );
      // The first start reaches the engine first and takes the slot there.
      jest
        .spyOn(lifecycle, 'start')
        .mockImplementation(id =>
          id === 'first'
            ? Promise.resolve(createMockSession())
            : Promise.reject(new BadRequestException('Maximum concurrent sessions reached (2)')),
        );

      const first = service.start('first');
      await expect(service.start('second')).rejects.toThrow('Maximum concurrent sessions reached (2)');
      expect(ownership.claim).not.toHaveBeenCalledWith('second');
      expect(ownership.release).not.toHaveBeenCalledWith('second');

      finishClaim();
      await first;
    });

    it('start() refused as a duplicate keeps the slot the first start of that id holds', async () => {
      const ownership = withOwnership();
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | number =>
        key === 'sessions.maxConcurrent' ? 2 : (def as T),
      );
      jest.spyOn(lifecycle, 'startSlotHolders').mockImplementation(() => new Set(['other']));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      let finishClaim = (): void => undefined;
      ownership.claim.mockImplementationOnce(
        () => new Promise<boolean>(resolve => (finishClaim = () => resolve(true))),
      );
      jest
        .spyOn(lifecycle, 'start')
        .mockRejectedValueOnce(new BadRequestException('Session is already starting'))
        .mockResolvedValue(createMockSession());

      const first = service.start('first');
      await expect(service.start('first')).rejects.toThrow('Session is already starting');
      await expect(service.start('second')).rejects.toThrow('Maximum concurrent sessions reached (2)');
      expect(ownership.claim).not.toHaveBeenCalledWith('second');

      finishClaim();
      await first;
    });

    // Boot auto-start and the takeover sweep stop at the first false answer, so a start whose claim
    // then fails must not read as a used slot while that claim is awaited.
    it('hasStartCapacity() does not count a start whose claim is still awaited', async () => {
      const ownership = withOwnership();
      // The claim is refused because a peer holds the session.
      ownership.isHeldByOtherNode.mockResolvedValue(true);
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | number =>
        key === 'sessions.maxConcurrent' ? 2 : (def as T),
      );
      jest.spyOn(lifecycle, 'startSlotHolders').mockImplementation(() => new Set(['other']));
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      let finishClaim = (): void => undefined;
      ownership.claim.mockImplementationOnce(
        () => new Promise<boolean>(resolve => (finishClaim = () => resolve(false))),
      );

      const first = service.start('first');
      expect(service.hasStartCapacity(2)).toBe(true);

      finishClaim();
      await expect(first).rejects.toThrow(ConflictException);
    });

    it('start() at MAX_CONCURRENT_SESSIONS still answers 404 for an unknown id', async () => {
      withOwnership();
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | number =>
        key === 'sessions.maxConcurrent' ? 1 : (def as T),
      );
      jest.spyOn(lifecycle, 'startSlotHolders').mockReturnValue(new Set(['other']));
      (repository.findOne as jest.Mock).mockResolvedValue(null);

      await expect(service.start('missing')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('start() at MAX_CONCURRENT_SESSIONS still answers 409 for a session a live peer holds', async () => {
      const ownership = withOwnership();
      ownership.isHeldByOtherNode.mockResolvedValue(true);
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | number =>
        key === 'sessions.maxConcurrent' ? 1 : (def as T),
      );
      jest.spyOn(lifecycle, 'startSlotHolders').mockReturnValue(new Set(['other']));
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());

      await expect(service.start('sess-uuid-1')).rejects.toBeInstanceOf(ConflictException);
      expect(ownership.claim).not.toHaveBeenCalled();
      expect(ownership.release).not.toHaveBeenCalled();
    });

    it('start() does not count its own running engine against the cap', async () => {
      const ownership = withOwnership();
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | number =>
        key === 'sessions.maxConcurrent' ? 1 : (def as T),
      );
      jest.spyOn(lifecycle, 'startSlotHolders').mockReturnValue(new Set(['sess-uuid-1']));
      jest.spyOn(lifecycle, 'start').mockRejectedValue(new BadRequestException('Session is already started'));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(true);

      await expect(service.start('sess-uuid-1')).rejects.toThrow('Session is already started');
      expect(ownership.claim).toHaveBeenCalledWith('sess-uuid-1');
    });

    it('start() keeps the claim when the refusal means the engine genuinely runs here', async () => {
      const ownership = withOwnership();
      jest.spyOn(lifecycle, 'start').mockRejectedValue(new BadRequestException('Session is already started'));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(true);

      await expect(service.start('sess-uuid-1')).rejects.toThrow(BadRequestException);

      // Releasing here would invite a peer to open a second connection to the account.
      expect(ownership.release).not.toHaveBeenCalled();
    });

    // start() is fenced by the claim, and logout/force-kill need a local engine — but stop() and
    // delete() need neither, so a request landing on a non-owner (routine when ownership is
    // configured and request routing is not) wrote DISCONNECTED over a peer's live session, or
    // deleted its row and credentials, while the peer's engine kept running.
    it.each([
      ['stop', (s: SessionService) => s.stop('sess-uuid-1'), 'stop' as const],
      ['delete', (s: SessionService) => s.delete('sess-uuid-1'), 'delete' as const],
    ])('%s() refuses a session a LIVE peer holds, without touching the lifecycle', async (_verb, call, method) => {
      const ownership = withOwnership();
      Object.assign(ownership, { isHeldByOtherNode: jest.fn().mockResolvedValue(true) });
      const lifecycleSpy = jest.spyOn(lifecycle, method).mockResolvedValue(createMockSession());

      await expect(call(service)).rejects.toBeInstanceOf(ConflictException);

      expect(lifecycleSpy).not.toHaveBeenCalled();
      expect(ownership.release).not.toHaveBeenCalled();
    });

    it.each([
      ['stop', (s: SessionService) => s.stop('sess-uuid-1'), 'stop' as const],
      ['delete', (s: SessionService) => s.delete('sess-uuid-1'), 'delete' as const],
    ])(
      '%s() proceeds when the foreign claim has LAPSED — taking over is what the rule allows',
      async (_v, call, method) => {
        const ownership = withOwnership();
        Object.assign(ownership, { isHeldByOtherNode: jest.fn().mockResolvedValue(false) });
        const lifecycleSpy = jest.spyOn(lifecycle, method).mockResolvedValue(createMockSession());
        jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);

        await call(service);

        expect(lifecycleSpy).toHaveBeenCalledWith('sess-uuid-1', expect.any(Object));
      },
    );

    it('start() answers 404, not 409, when the claim matched nothing because the session does not exist', async () => {
      withOwnership(false);
      (repository.findOne as jest.Mock).mockResolvedValue(null);

      await expect(service.start('missing-uuid')).rejects.toThrow(NotFoundException);
    });

    it('start() answers 409 when a live peer really holds the session', async () => {
      const ownership = withOwnership(false);
      ownership.isHeldByOtherNode.mockResolvedValue(true);
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());

      await expect(service.start('sess-uuid-1')).rejects.toThrow('running on another node');
      // The row says a peer holds it, so the claim is not asked again.
      expect(ownership.claim).toHaveBeenCalledTimes(1);
    });

    // A claim answers false for a miss of this node's own too (one a later claim of this node superseded), so the answer
    // is not read as a peer without the row saying so: with no other node holding it the claim is asked again.
    it('start() asks the claim again when no other node holds the session, and goes on once it is granted', async () => {
      const ownership = withOwnership();
      ownership.claim.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      jest.spyOn(lifecycle, 'start').mockResolvedValue(createMockSession());
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(true);

      await expect(service.start('sess-uuid-1')).resolves.toBeDefined();

      expect(ownership.claim).toHaveBeenCalledTimes(2);
      expect(ownership.isHeldByOtherNode).toHaveBeenCalledTimes(1);
    });

    it('start() answers 409 when the claim asked again is refused too', async () => {
      const ownership = withOwnership(false);
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      const launch = jest.spyOn(lifecycle, 'start');

      await expect(service.start('sess-uuid-1')).rejects.toThrow(ConflictException);

      expect(ownership.claim).toHaveBeenCalledTimes(2);
      expect(launch).not.toHaveBeenCalled();
    });

    it('start() answers the retryable 503 when the check for a peer cannot be made', async () => {
      const ownership = withOwnership(false);
      ownership.isHeldByOtherNode.mockRejectedValue(new Error('Connection terminated unexpectedly'));
      const launch = jest.spyOn(lifecycle, 'start');

      await expect(service.start('sess-uuid-1')).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(launch).not.toHaveBeenCalled();
    });

    it('delete() answers 409 without asking the claim again when a live peer took the session after its check', async () => {
      const ownership = withOwnership(false);
      ownership.isHeldByOtherNode.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      const removal = jest.spyOn(lifecycle, 'delete');

      await expect(service.delete('sess-uuid-1')).rejects.toThrow('running on another node');

      expect(ownership.claim).toHaveBeenCalledTimes(1);
      expect(removal).not.toHaveBeenCalled();
    });

    it('delete() answers 409 when the claim asked again is refused too, and removes nothing', async () => {
      const ownership = withOwnership(false);
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      const removal = jest.spyOn(lifecycle, 'delete');

      await expect(service.delete('sess-uuid-1')).rejects.toThrow(ConflictException);

      expect(ownership.claim).toHaveBeenCalledTimes(2);
      expect(removal).not.toHaveBeenCalled();
    });

    it('logout() hands the claim back once the engine is torn down', async () => {
      const ownership = withOwnership();
      jest.spyOn(lifecycle, 'logout').mockResolvedValue(createMockSession());

      await service.logout('sess-uuid-1');

      expect(ownership.release).toHaveBeenCalledWith('sess-uuid-1');
    });

    it('logout() releases on the 502-incomplete path too — the engine is down either way', async () => {
      const ownership = withOwnership();
      // The 502 comes once the engine was found and torn down, as in SessionEngineControls.logout.
      jest.spyOn(lifecycle, 'logout').mockImplementation((_id, hooks) => {
        hooks?.onEngineFound?.();
        return Promise.reject(new BadGatewayException('incomplete'));
      });
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);

      await expect(service.logout('sess-uuid-1')).rejects.toThrow(BadGatewayException);

      expect(ownership.release).toHaveBeenCalledWith('sess-uuid-1');
    });

    // The incomplete stop evicted the engine and wrote DISCONNECTED. A claim left to lapse still names
    // this node, and a peer's takeover sweep adopts exactly such a row: it would restart the session
    // the operator just stopped. A released claim is not adopted.
    it('stop() releases on the 502 SESSION_STOP_INCOMPLETE path when nothing stays alive here', async () => {
      const ownership = withOwnership();
      jest.spyOn(lifecycle, 'stop').mockRejectedValue(new BadGatewayException({ code: 'SESSION_STOP_INCOMPLETE' }));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);

      await expect(service.stop('sess-uuid-1')).rejects.toThrow(BadGatewayException);

      expect(ownership.release).toHaveBeenCalledWith('sess-uuid-1');
    });

    it('stop() keeps the claim on the 502 path when a concurrent start still holds the session here', async () => {
      const ownership = withOwnership();
      jest.spyOn(lifecycle, 'stop').mockRejectedValue(new BadGatewayException({ code: 'SESSION_STOP_INCOMPLETE' }));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(true);

      await expect(service.stop('sess-uuid-1')).rejects.toThrow(BadGatewayException);

      expect(ownership.release).not.toHaveBeenCalled();
    });

    it('stop() keeps the claim when it fails for any other reason', async () => {
      const ownership = withOwnership();
      jest.spyOn(lifecycle, 'stop').mockRejectedValue(new NotFoundException('Session not found'));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);

      await expect(service.stop('sess-uuid-1')).rejects.toThrow(NotFoundException);

      expect(ownership.release).not.toHaveBeenCalled();
    });

    // The row is already gone when the claim is released, so a failed release has nothing to lapse on and
    // must not turn a committed delete into a 500 (the retry answers 404 and no audit row is written).
    it('delete() keeps its outcome when the claim cannot be handed back', async () => {
      const ownership = withOwnership();
      ownership.release.mockRejectedValue(new Error('database unreachable'));
      jest.spyOn(lifecycle, 'delete').mockResolvedValue(undefined);

      await expect(service.delete('sess-uuid-1')).resolves.toBeUndefined();

      expect(ownership.release).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.any(Function),
        expect.objectContaining({
          inUse: expect.any(Function) as unknown,
          settle: expect.any(Function) as unknown,
        }),
      );
    });

    // A delete refused before its teardown (a credential teardown still pending for the name) leaves the
    // engine running here, and the claim it took is the one that engine's heartbeat renews.
    it('delete() keeps the claim it took when it is refused while the engine still runs here', async () => {
      const ownership = withOwnership();
      jest.spyOn(lifecycle, 'delete').mockRejectedValue(new ConflictException('teardown pending'));
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(true);

      await expect(service.delete('sess-uuid-1')).rejects.toThrow(ConflictException);

      expect(ownership.claim).toHaveBeenCalledWith('sess-uuid-1', expect.any(Function));
      expect(ownership.release).toHaveBeenCalledTimes(1);
      const [, ownsClaim, checks] = ownership.release.mock.calls[0] as [
        string,
        () => boolean,
        { inUse: () => boolean },
      ];
      expect(typeof ownsClaim).toBe('function');
      expect(checks.inUse()).toBe(true);
    });

    it('forceKill() hands the claim back after the kill', async () => {
      const ownership = withOwnership();
      jest.spyOn(lifecycle, 'forceKill').mockResolvedValue(createMockSession());

      await service.forceKill('sess-uuid-1');

      expect(ownership.release).toHaveBeenCalledWith('sess-uuid-1');
    });

    // A stop() that lands while a start() is mid-launch must NOT hand the claim back: the start
    // holds it, and its engine is about to register. Releasing here left a live engine on an
    // unclaimed row — no heartbeat renewed it, and any peer would start the account a second time.
    it.each([
      ['stop', (s: SessionService) => s.stop('sess-uuid-1')],
      ['logout', (s: SessionService) => s.logout('sess-uuid-1')],
      ['forceKill', (s: SessionService) => s.forceKill('sess-uuid-1')],
    ])('%s() keeps the claim when a concurrent start still holds the session here', async (verb, call) => {
      const ownership = withOwnership();
      jest.spyOn(lifecycle, verb as 'stop' | 'logout' | 'forceKill').mockResolvedValue(createMockSession());
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(true);

      await call(service);

      expect(ownership.release).not.toHaveBeenCalled();
    });

    // The pre-initialize retirement race needs the stop-mark set SYNCHRONOUSLY at entry — before
    // the ownership fence's awaited query, and before the lifecycle's own first await — or an
    // in-flight start() can reach engine.initialize() on the engine being retired. Prove the mark
    // lands synchronously even when the fence is a promise that never settles.
    it.each([
      ['stop', (s: SessionService) => s.stop('sess-uuid-1')],
      ['delete', (s: SessionService) => s.delete('sess-uuid-1')],
    ])('%s() sets the stop mark synchronously, before the awaited ownership fence', (_verb, call) => {
      const ownership = withOwnership();
      // A fence that never resolves: if the mark depended on it, it would never be set.
      ownership.isHeldByOtherNode.mockReturnValue(new Promise<boolean>(() => undefined));
      const stopping = (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;
      expect(stopping.has('sess-uuid-1')).toBe(false);

      void call(service); // do NOT await — the fence never settles

      // Synchronously, on the same tick, the mark must already be set.
      expect(stopping.has('sess-uuid-1')).toBe(true);
    });

    // The mark is deliberately set before the existence check, so a request for an id that has no
    // row sets one too. Nothing can reclaim it: start() and delete() clear the mark only after
    // their own requireSession, both of which 404 first, and a session id is DB-generated so the
    // id is never re-supplied. Left alone the Set grows one entry per 404 for the life of the
    // process.
    it.each([
      ['stop', (s: SessionService) => s.stop('sess-uuid-1')],
      ['delete', (s: SessionService) => s.delete('sess-uuid-1')],
    ])('%s() against an id with no session row leaves no stop mark behind', async (_verb, call) => {
      (repository.findOne as jest.Mock).mockResolvedValue(null);
      const stopping = (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;

      await expect(call(service)).rejects.toThrow(NotFoundException);

      expect(stopping.has('sess-uuid-1')).toBe(false);
    });

    // The counterpart, and the reason the reclamation is narrowed to 404 and a failed read:
    // a refusal against a session that DOES exist must still leave its mark, which is the
    // documented "harmless, cleared by the next start()" behaviour the mark relies on.
    it.each([
      ['stop', (s: SessionService) => s.stop('sess-uuid-1')],
      ['delete', (s: SessionService) => s.delete('sess-uuid-1')],
    ])('%s() refused by the ownership fence keeps its stop mark', async (_verb, call) => {
      const ownership = withOwnership();
      ownership.isHeldByOtherNode.mockResolvedValue(true);
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      const stopping = (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;

      await expect(call(service)).rejects.toThrow(ConflictException);

      expect(stopping.has('sess-uuid-1')).toBe(true);
      stopping.delete('sess-uuid-1');
    });

    // The per-id request count is set on the same tick as the mark and has the same reclamation
    // problem: its only reader is the transient start retry, which has nothing to guard once the
    // request is refused, so a caller hammering ids that 404 or belong to a peer would otherwise
    // grow the Map one entry per id for the life of the process.
    it.each([
      [
        'stop',
        'no session row',
        (s: SessionService) => s.stop('sess-uuid-1'),
        () => (repository.findOne as jest.Mock).mockResolvedValue(null),
      ],
      [
        'delete',
        'no session row',
        (s: SessionService) => s.delete('sess-uuid-1'),
        () => (repository.findOne as jest.Mock).mockResolvedValue(null),
      ],
      [
        'stop',
        'a 409 from the ownership fence',
        (s: SessionService) => s.stop('sess-uuid-1'),
        () => withOwnership().isHeldByOtherNode.mockResolvedValue(true),
      ],
      [
        'delete',
        'a 409 from the ownership fence',
        (s: SessionService) => s.delete('sess-uuid-1'),
        () => withOwnership().isHeldByOtherNode.mockResolvedValue(true),
      ],
      [
        'stop',
        'a failed ownership query',
        (s: SessionService) => s.stop('sess-uuid-1'),
        () => withOwnership().isHeldByOtherNode.mockRejectedValue(new Error('Connection terminated unexpectedly')),
      ],
      [
        'delete',
        'a failed ownership query',
        (s: SessionService) => s.delete('sess-uuid-1'),
        () => withOwnership().isHeldByOtherNode.mockRejectedValue(new Error('Connection terminated unexpectedly')),
      ],
    ])('%s() refused by %s counts no stop request', async (_verb, _refusal, call, arrange) => {
      arrange();
      const counts = (service as unknown as { stopRequests: Map<string, number> }).stopRequests;

      await expect(call(service)).rejects.toThrow();

      expect([...counts]).toEqual([]);
      (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions.delete('sess-uuid-1');
    });

    // A failed read decided nothing. A mark left on a running session made its next disconnect skip
    // the reconnect while the dead engine stayed registered, so start() answered "already started".
    it.each([
      ['stop', (s: SessionService) => s.stop('sess-uuid-1')],
      ['delete', (s: SessionService) => s.delete('sess-uuid-1')],
    ])('%s() failing on its session read leaves a running session able to reconnect', async (_verb, call) => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const callbacks = (mockEngine.initialize.mock.calls as [EngineEventCallbacks][])[0][0];
      const internals = lifecycle as unknown as {
        stoppingSessions: Set<string>;
        reconnectStates: Map<string, ReconnectState>;
        executeReconnect: (id: string, session: Session, state: ReconnectState) => Promise<void>;
      };

      (repository.findOne as jest.Mock).mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
      await expect(call(service)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(internals.stoppingSessions.has('sess-uuid-1')).toBe(false);
      // Nothing was taken down, so no stop is recorded for the next boot and no request stays counted.
      expect((repository.update as jest.Mock).mock.calls).not.toContainEqual([
        'sess-uuid-1',
        { desiredState: 'stopped' },
      ]);
      expect((service as unknown as { stopRequests: Map<string, number> }).stopRequests.has('sess-uuid-1')).toBe(false);

      callbacks.onDisconnected?.('socket closed');
      await new Promise(resolve => setImmediate(resolve));
      const state = internals.reconnectStates.get('sess-uuid-1')!;
      expect(state.timer).not.toBeNull();
      clearTimeout(state.timer!);
      await internals.executeReconnect('sess-uuid-1', createMockSession(), state);

      expect(mockEngine.initialize).toHaveBeenCalledTimes(2);
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(true);
    });

    it.each([
      ['stop', (s: SessionService) => s.stop('sess-uuid-1')],
      ['delete', (s: SessionService) => s.delete('sess-uuid-1')],
    ])('%s() whose ownership query fails leaves no stop mark', async (_verb, call) => {
      const ownership = withOwnership();
      ownership.isHeldByOtherNode.mockRejectedValue(new Error('Connection terminated unexpectedly'));
      const stopping = (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;

      await expect(call(service)).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(stopping.has('sess-uuid-1')).toBe(false);
    });

    // The claim predicates are SQL, so these run the real ownership service on a real database.
    describe('against a real database', () => {
      let db: DataSource;
      let sessions: Repository<Session>;
      let ownership: SessionOwnershipService;

      const seed = (overrides: Partial<Session> = {}): Promise<Session> =>
        sessions.save(sessions.create({ name: 'owned', status: SessionStatus.READY, config: {}, ...overrides }));
      const nodeIdOf = async (id: string): Promise<string | null> => (await sessions.findOneByOrFail({ id })).nodeId;
      const until = async (condition: () => boolean): Promise<void> => {
        for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setImmediate(resolve));
        expect(condition()).toBe(true);
      };
      /** The next stop's fence reads the session free; a live peer holds it when the stop then asks again. */
      const peerClaimsBeforeTheRecordWrite = (): void => {
        jest.spyOn(ownership, 'isHeldByOtherNode').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      };

      beforeAll(async () => {
        db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Session], synchronize: true });
        await db.initialize();
        sessions = db.getRepository(Session);
      });

      afterAll(async () => {
        await db.destroy();
      });

      beforeEach(() => {
        ownership = new SessionOwnershipService(sessions, {
          get: (key: string) => ({ 'session.nodeId': 'node-a', 'session.leaseTtlMs': 60_000 })[key],
        } as unknown as ConfigService);
        Object.assign(service as unknown as Record<string, unknown>, { ownership });
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      });

      afterEach(async () => {
        await sessions.clear();
      });

      // The stop could not release while the start still held the session; nothing else would, so
      // the row kept naming this node until a peer adopted the session the operator stopped.
      it('start() retired by a concurrent stop() hands the claim back', async () => {
        const row = await seed();
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id }));
        let resolveInit: () => void = () => undefined;
        mockEngine.initialize.mockImplementationOnce(() => new Promise<void>(resolve => (resolveInit = resolve)));

        const starting = service.start(row.id);
        await until(() => mockEngine.initialize.mock.calls.length === 1);
        await service.stop(row.id);
        expect(await nodeIdOf(row.id)).toBe('node-a');

        resolveInit();
        await starting;

        expect(lifecycle.isEngineActive(row.id)).toBe(false);
        expect(await nodeIdOf(row.id)).toBeNull();
      });

      it('start() that succeeds keeps its claim', async () => {
        const row = await seed();
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id }));

        await service.start(row.id);

        expect(await nodeIdOf(row.id)).toBe('node-a');
      });

      // The failed first attempt stays in its 2s retry delay while the stop lands.
      it('start() does not retry a transient failure once a stop() landed during the delay', async () => {
        const row = await seed();
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id }));
        mockEngine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));

        const starting = service.start(row.id);
        const outcome = starting.catch((error: unknown) => error);
        await until(() => mockEngine.initialize.mock.calls.length === 1 && !lifecycle.isEngineActive(row.id));
        await service.stop(row.id);

        expect(await outcome).toBeInstanceOf(SessionStoppedException);
        expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
        expect(lifecycle.isEngineActive(row.id)).toBe(false);
        expect(await nodeIdOf(row.id)).toBeNull();
      });

      // The retry would re-claim the row after shutdown released it and launch an engine nothing tears down.
      it('start() does not retry a transient failure once shutdown ran during the delay', async () => {
        const row = await seed();
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id }));
        mockEngine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));
        const claim = jest.spyOn(ownership, 'claim');

        const outcome = service.start(row.id).catch((error: unknown) => error);
        await until(() => mockEngine.initialize.mock.calls.length === 1 && !lifecycle.isEngineActive(row.id));
        await service.onModuleDestroy();

        expect(await outcome).toMatchObject({ status: 503 });
        expect(claim).toHaveBeenCalledTimes(1);
        expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
        expect(lifecycle.isEngineActive(row.id)).toBe(false);
        expect(await nodeIdOf(row.id)).toBeNull();
      });

      // The first attempt's FAILED is skipped by the boot reset, auto-start and the takeover sweep,
      // and shutdown refuses the retry that would have overwritten it.
      describe('a transient failure whose retry shutdown refuses leaves the session for the next boot', () => {
        const statusOf = async (id: string): Promise<SessionStatus> => (await sessions.findOneByOrFail({ id })).status;
        const untilFailed = async (id: string): Promise<void> => {
          for (let i = 0; i < 200 && (await statusOf(id)) !== SessionStatus.FAILED; i++) {
            await new Promise(resolve => setImmediate(resolve));
          }
          expect(await statusOf(id)).toBe(SessionStatus.FAILED);
        };
        const arrange = async (): Promise<Session> => {
          const row = await seed({ status: SessionStatus.DISCONNECTED, phone: '123' });
          (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id }));
          (repository.update as jest.Mock).mockImplementation((...args: Parameters<Repository<Session>['update']>) =>
            sessions.update(...args),
          );
          mockEngine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));
          return row;
        };
        const originalFlag = process.env.AUTO_START_SESSIONS;

        afterEach(() => {
          if (originalFlag === undefined) delete process.env.AUTO_START_SESSIONS;
          else process.env.AUTO_START_SESSIONS = originalFlag;
        });

        it('for an explicit start refused during the delay', async () => {
          const row = await arrange();

          const outcome = service.start(row.id, { explicit: true }).catch((error: unknown) => error);
          await untilFailed(row.id);
          await service.onModuleDestroy();

          expect(await outcome).toBeInstanceOf(ServerShuttingDownException);
          expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
          expect(await statusOf(row.id)).toBe(SessionStatus.DISCONNECTED);
          expect(await nodeIdOf(row.id)).toBeNull();
        });

        // Its failure goes to the reconnect backoff, which writes no FAILED; the boot reset takes INITIALIZING.
        it('for a boot auto-start waiting on its reconnect', async () => {
          const row = await arrange();
          process.env.AUTO_START_SESSIONS = 'true';
          (repository.find as jest.Mock).mockResolvedValue([createMockSession({ id: row.id })]);

          service.onApplicationBootstrap();
          await (service as unknown as { autoStartRun: Promise<void> }).autoStartRun;
          expect(lifecycle.isEngineActive(row.id)).toBe(true);
          await service.onModuleDestroy();

          expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
          expect(await statusOf(row.id)).toBe(SessionStatus.INITIALIZING);
          expect(await nodeIdOf(row.id)).toBeNull();
        });

        it('for a retry whose re-claim was pending when shutdown began', async () => {
          const row = await arrange();
          const claimNow = ownership.claim.bind(ownership);
          let releaseClaim: () => void = () => undefined;
          const reclaiming = new Promise<void>(reached => {
            jest
              .spyOn(ownership, 'claim')
              .mockImplementationOnce(claimNow)
              .mockImplementationOnce(id => {
                reached();
                return new Promise<boolean>(resolve => (releaseClaim = () => resolve(claimNow(id))));
              });
          });

          const startingHooks = (): number =>
            (hookManager.execute as jest.Mock).mock.calls.filter(([event]) => event === 'session:starting').length;

          const outcome = service.start(row.id, { explicit: true }).catch((error: unknown) => error);
          await reclaiming;
          expect(await statusOf(row.id)).toBe(SessionStatus.FAILED);
          expect(startingHooks()).toBe(1);
          await service.onModuleDestroy();
          releaseClaim();

          expect(await outcome).toBeInstanceOf(ServerShuttingDownException);
          expect(startingHooks()).toBe(1);
          expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
          expect(await statusOf(row.id)).toBe(SessionStatus.DISCONNECTED);
          expect(await nodeIdOf(row.id)).toBeNull();
        });

        it('for a start whose FAILED write was pending when shutdown began', async () => {
          const row = await arrange();
          let reachedFailed: () => void = () => undefined;
          const failedHeld = new Promise<void>(resolve => (reachedFailed = resolve));
          let releaseFailed: () => void = () => undefined;
          const gate = new Promise<void>(resolve => (releaseFailed = resolve));
          (repository.update as jest.Mock).mockImplementation(
            async (...args: Parameters<Repository<Session>['update']>) => {
              if ((args[1] as { status?: SessionStatus }).status === SessionStatus.FAILED) {
                reachedFailed();
                await gate;
              }
              return sessions.update(...args);
            },
          );

          const outcome = service.start(row.id, { explicit: true }).catch((error: unknown) => error);
          await failedHeld;
          const shutdown = service.onModuleDestroy();
          releaseFailed();
          await shutdown;

          expect(await outcome).toBeInstanceOf(ServerShuttingDownException);
          expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
          expect(await statusOf(row.id)).toBe(SessionStatus.DISCONNECTED);
        });

        it('but not on a row a peer adopted since, whose FAILED is its own', async () => {
          const row = await arrange();

          const outcome = service.start(row.id, { explicit: true }).catch((error: unknown) => error);
          await untilFailed(row.id);
          await sessions.update(row.id, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
          await service.onModuleDestroy();

          expect(await outcome).toBeInstanceOf(ServerShuttingDownException);
          expect(await statusOf(row.id)).toBe(SessionStatus.FAILED);
          expect(await nodeIdOf(row.id)).toBe('node-b');
        });
      });

      it('start() after shutdown released the claims does not claim the row again', async () => {
        const row = await seed({ status: SessionStatus.DISCONNECTED });
        const claim = jest.spyOn(ownership, 'claim');
        await service.onModuleDestroy();

        await expect(service.start(row.id)).rejects.toMatchObject({ status: 503 });
        expect(claim).not.toHaveBeenCalled();
        expect(await nodeIdOf(row.id)).toBeNull();
      });

      // The claim resolves after shutdown released this node's rows; the start must not clear the stop or run the hook.
      it('start() still waiting on its claim when shutdown begins neither clears a stop nor runs the hook', async () => {
        const row = await seed({ status: SessionStatus.DISCONNECTED, desiredState: 'stopped' });
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id, desiredState: 'stopped' }));
        const claimNow = ownership.claim.bind(ownership);
        let releaseClaim: () => void = () => undefined;
        const claim = jest
          .spyOn(ownership, 'claim')
          .mockImplementationOnce(id => new Promise<boolean>(resolve => (releaseClaim = () => resolve(claimNow(id)))));

        const outcome = service.start(row.id, { explicit: true }).catch((error: unknown) => error);
        await until(() => claim.mock.calls.length === 1);
        await service.onModuleDestroy();
        releaseClaim();

        expect(await outcome).toMatchObject({ status: 503 });
        expect(hookManager.execute).not.toHaveBeenCalled();
        expect((repository.update as jest.Mock).mock.calls).not.toContainEqual([
          { id: row.id, desiredState: 'stopped' },
          { desiredState: null },
        ]);
        expect(engineFactory.create).not.toHaveBeenCalled();
        expect(await nodeIdOf(row.id)).toBeNull();
      });

      // The drain flag is set SHUTDOWN_DELAY_MS before onModuleDestroy closes the lifecycle, so for that
      // window the lifecycle's own closed guards are inert and start()'s check is the only thing that
      // stops a launch the exiting process would have to tear down again.
      it('start() still waiting on its claim when the drain begins neither clears a stop nor runs the hook', async () => {
        const row = await seed({ status: SessionStatus.DISCONNECTED, desiredState: 'stopped' });
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id, desiredState: 'stopped' }));
        const claimNow = ownership.claim.bind(ownership);
        let releaseClaim: () => void = () => undefined;
        const claim = jest
          .spyOn(ownership, 'claim')
          .mockImplementationOnce(id => new Promise<boolean>(resolve => (releaseClaim = () => resolve(claimNow(id)))));

        const outcome = service.start(row.id, { explicit: true }).catch((error: unknown) => error);
        await until(() => claim.mock.calls.length === 1);
        shutdown.markShuttingDown();
        releaseClaim();

        expect(await outcome).toBeInstanceOf(ServerShuttingDownException);
        expect(hookManager.execute).not.toHaveBeenCalled();
        expect((repository.update as jest.Mock).mock.calls).not.toContainEqual([
          { id: row.id, desiredState: 'stopped' },
          { desiredState: null },
        ]);
        expect(engineFactory.create).not.toHaveBeenCalled();
        expect(mockEngine.initialize).not.toHaveBeenCalled();
      });

      it('a transient retry whose re-claim was pending when the drain begins launches nothing', async () => {
        const row = await seed({ status: SessionStatus.DISCONNECTED, phone: '123' });
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id }));
        (repository.update as jest.Mock).mockImplementation((...args: Parameters<Repository<Session>['update']>) =>
          sessions.update(...args),
        );
        mockEngine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));
        const claimNow = ownership.claim.bind(ownership);
        let releaseClaim: () => void = () => undefined;
        const reclaiming = new Promise<void>(reached => {
          jest
            .spyOn(ownership, 'claim')
            .mockImplementationOnce(claimNow)
            .mockImplementationOnce(id => {
              reached();
              return new Promise<boolean>(resolve => (releaseClaim = () => resolve(claimNow(id))));
            });
        });
        const startingHooks = (): number =>
          (hookManager.execute as jest.Mock).mock.calls.filter(([event]) => event === 'session:starting').length;

        const outcome = service.start(row.id, { explicit: true }).catch((error: unknown) => error);
        await reclaiming;
        expect(startingHooks()).toBe(1);
        shutdown.markShuttingDown();
        releaseClaim();

        expect(await outcome).toBeInstanceOf(ServerShuttingDownException);
        expect(startingHooks()).toBe(1);
        expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
        expect(lifecycle.isEngineActive(row.id)).toBe(false);
      });

      // The earlier stop's mark is still set when the row read fails, before start() clears it.
      it('start() still retries a transient failure when only an earlier stop() left its mark', async () => {
        const row = await seed();
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id }));
        await service.stop(row.id);
        (repository.findOne as jest.Mock).mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));

        await service.start(row.id);

        expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
        expect(await nodeIdOf(row.id)).toBe('node-a');
      });

      // A stop whose ownership query failed took nothing down, so the retry still has a session to
      // bring back. Counting that refusal skipped the retry and left the session DISCONNECTED with
      // its claim released, waiting for an operator.
      it.each([
        [
          'whose ownership query fails',
          () =>
            jest
              .spyOn(ownership, 'isHeldByOtherNode')
              .mockRejectedValueOnce(new Error('Connection terminated unexpectedly')),
          ServiceUnavailableException,
        ],
        [
          'refused for a live peer',
          () => jest.spyOn(ownership, 'isHeldByOtherNode').mockResolvedValueOnce(true),
          ConflictException,
        ],
        [
          'that cannot record itself',
          () => (repository.update as jest.Mock).mockRejectedValueOnce(new Error('db down')),
          'db down',
        ],
        [
          'refused when its record is written',
          () => {
            peerClaimsBeforeTheRecordWrite();
            (repository.update as jest.Mock).mockImplementation((_where: unknown, patch: Partial<Session>) =>
              Promise.resolve({ affected: patch.desiredState ? 0 : 1 }),
            );
          },
          ConflictException,
        ],
      ])(
        'start() still retries a transient failure when a stop %s landed during the delay',
        async (_case, arrange, refusal) => {
          const row = await seed();
          (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id }));
          mockEngine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));

          const starting = service.start(row.id);
          await until(() => mockEngine.initialize.mock.calls.length === 1 && !lifecycle.isEngineActive(row.id));
          arrange();
          await expect(service.stop(row.id)).rejects.toThrow(refusal);

          await starting;

          expect(mockEngine.initialize).toHaveBeenCalledTimes(2);
          expect(lifecycle.isEngineActive(row.id)).toBe(true);
          expect(await nodeIdOf(row.id)).toBe('node-a');
        },
      );

      // A refused stop withdraws only its own request: one that DID take the engine down still stands
      // when a later request is refused, so the retry it must cancel stays cancelled. Clearing every
      // request instead would relaunch the session the first stop took down and re-claim its row.
      it.each(['ownership read', 'record write'])(
        'start() does not retry when an effective stop is followed by one refused at the %s',
        async refusal => {
          const row = await seed();
          (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id }));
          mockEngine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));

          const starting = service.start(row.id);
          const outcome = starting.catch((error: unknown) => error);
          await until(() => mockEngine.initialize.mock.calls.length === 1 && !lifecycle.isEngineActive(row.id));
          await service.stop(row.id);
          if (refusal === 'ownership read') jest.spyOn(ownership, 'isHeldByOtherNode').mockResolvedValueOnce(true);
          else {
            peerClaimsBeforeTheRecordWrite();
            (repository.update as jest.Mock).mockImplementation((_where: unknown, patch: Partial<Session>) =>
              Promise.resolve({ affected: patch.desiredState ? 0 : 1 }),
            );
          }
          await expect(service.stop(row.id)).rejects.toThrow(ConflictException);

          expect(await outcome).toBeInstanceOf(SessionStoppedException);
          expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
          expect(lifecycle.isEngineActive(row.id)).toBe(false);
        },
      );

      // A 400 changes nothing, and release() also clears a lapsed foreign claim: that took a crashed
      // node's session out of the lapsed-claim sweep for good.
      it.each([
        ['logout', (s: SessionService, id: string) => s.logout(id)],
        ['forceKill', (s: SessionService, id: string) => s.forceKill(id)],
      ])('%s() refused as not started keeps a lapsed foreign claim', async (_verb, call) => {
        const row = await seed({ nodeId: 'dead-node', leaseExpiresAt: new Date(Date.now() - 60_000) });
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ id: row.id }));

        await expect(call(service, row.id)).rejects.toThrow(BadRequestException);

        expect(await nodeIdOf(row.id)).toBe('dead-node');
      });

      // A failed read of the row took nothing down either.
      it.each([
        ['logout', (s: SessionService, id: string) => s.logout(id)],
        ['forceKill', (s: SessionService, id: string) => s.forceKill(id)],
      ])('%s() whose row read fails keeps a lapsed foreign claim', async (_verb, call) => {
        const row = await seed({ nodeId: 'dead-node', leaseExpiresAt: new Date(Date.now() - 60_000) });
        (repository.findOne as jest.Mock).mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));

        await expect(call(service, row.id)).rejects.toBeInstanceOf(ServiceUnavailableException);

        expect(await nodeIdOf(row.id)).toBe('dead-node');
      });
    });
  });

  describe('isEngineActive', () => {
    it('is live for a registered engine, an in-flight start, or a pending reconnect — dead otherwise', () => {
      const intern = lifecycle as unknown as {
        engines: { set: (id: string, e: unknown) => void; delete: (id: string) => void };
        initializingSessions: Set<string>;
        reconnectStates: Map<string, unknown>;
      };
      expect(lifecycle.isEngineActive('x')).toBe(false);

      intern.engines.set('x', {});
      expect(lifecycle.isEngineActive('x')).toBe(true);
      intern.engines.delete('x');

      intern.initializingSessions.add('x');
      expect(lifecycle.isEngineActive('x')).toBe(true);
      intern.initializingSessions.delete('x');

      // An attempt counted but not yet armed (decideReconnect increments before setTimeout).
      intern.reconnectStates.set('x', { attempts: 1, timer: null });
      expect(lifecycle.isEngineActive('x')).toBe(true);

      // A streak whose last event was READY: kept for the stability window, but nothing is pending.
      intern.reconnectStates.set('x', { attempts: 3, timer: null, readyAt: Date.now() });
      expect(lifecycle.isEngineActive('x')).toBe(false);

      // An armed timer on a fresh streak.
      intern.reconnectStates.set('x', { attempts: 0, timer: setTimeout(() => undefined, 60_000) });
      expect(lifecycle.isEngineActive('x')).toBe(true);
      clearTimeout((intern.reconnectStates.get('x') as { timer: NodeJS.Timeout }).timer);

      // The dormant entry start() arms up front: a start that then FAILED leaves nothing that will
      // ever register an engine, so counting it as liveness pinned the claim to this node forever.
      intern.reconnectStates.set('x', { attempts: 0, timer: null });
      expect(lifecycle.isEngineActive('x')).toBe(false);

      intern.reconnectStates.delete('x');
      expect(lifecycle.isEngineActive('x')).toBe(false);
    });

    it('a session waiting out a relaunch holds a start slot; a dormant reconnect entry does not', () => {
      const intern = lifecycle as unknown as { reconnectStates: Map<string, unknown> };
      const timer = setTimeout(() => undefined, 60_000);
      try {
        intern.reconnectStates.set('waiting', { attempts: 1, timer });
        intern.reconnectStates.set('dormant', { attempts: 0, timer: null });

        expect([...lifecycle.startSlotHolders()]).toEqual(['waiting']);
      } finally {
        clearTimeout(timer);
        intern.reconnectStates.clear();
      }
    });

    // The takeover sweep asks this before adopting a lapsed session: counting engines alone let it
    // call start() at the cap, and the refused start released the claimed lease to no node.
    it('hasStartCapacity counts a pending relaunch with no engine against the cap', () => {
      const intern = lifecycle as unknown as {
        engines: { set: (id: string, e: unknown) => void; delete: (id: string) => void };
        reconnectStates: Map<string, unknown>;
      };
      const timer = setTimeout(() => undefined, 60_000);
      try {
        intern.engines.set('running', {});
        intern.reconnectStates.set('waiting', { attempts: 1, timer });

        expect(service.hasStartCapacity(2)).toBe(false);
        expect(service.hasStartCapacity(3)).toBe(true);
      } finally {
        clearTimeout(timer);
        intern.engines.delete('running');
        intern.reconnectStates.clear();
      }
    });

    it('a failed start leaves no reconnect state behind', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      mockEngine.initialize.mockRejectedValue(new Error('engine init failed'));

      await expect(service.start('sess-uuid-1')).rejects.toThrow('engine init failed');

      const intern = lifecycle as unknown as { reconnectStates: Map<string, unknown> };
      expect(intern.reconnectStates.has('sess-uuid-1')).toBe(false);
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(false);
    });
  });

  // ── engine onError / lastError surfacing (#219) ───────────────────

  describe('terminal-failure engine eviction', () => {
    interface I {
      initializeEngine: (id: string, s: Session) => Promise<void>;
      executeReconnect: (id: string, s: Session, st: unknown) => Promise<void>;
      engines: Map<string, unknown>;
    }
    const intern = () => lifecycle as unknown as I;
    const flush = () => new Promise(resolve => setImmediate(resolve));

    it('onError evicts the failed engine and force-destroys it, so the slot frees and a restart is not blocked', async () => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await intern().initializeEngine('sess-uuid-1', createMockSession());
      expect(intern().engines.get('sess-uuid-1')).toBe(mockEngine);

      const callbacks = (mockEngine.initialize.mock.calls[0] as [EngineEventCallbacks])[0];
      callbacks.onError?.('net::ERR_INVALID_AUTH_CREDENTIALS');
      await flush();

      expect(intern().engines.has('sess-uuid-1')).toBe(false);
      expect(mockEngine.forceDestroy).toHaveBeenCalledTimes(1);
    });

    it.each(['an engine error', 'the last reconnect attempt spent'])(
      'stores a message the engine handed over before evicting it after %s, and a start waits for that',
      async cause => {
        const i = lifecycle as unknown as I & {
          messages: { turns: { trackCommit: (id: string, commit: Promise<unknown>) => void } };
          reconnectStates: Map<string, unknown>;
          scheduleReconnect: (id: string, session: Session) => void;
          wiringHost: { keepsRetired: (id: string, engine: unknown) => boolean };
        };
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        await i.initializeEngine('sess-uuid-1', createMockSession());
        const callbacks = (mockEngine.initialize.mock.calls[0] as [EngineEventCallbacks])[0];
        let stored!: () => void;
        i.messages.turns.trackCommit('sess-uuid-1', new Promise<void>(resolve => (stored = resolve)));

        if (cause === 'an engine error') {
          callbacks.onError?.('Connection replaced by another client');
        } else {
          i.reconnectStates.set('sess-uuid-1', { attempts: 2, timer: null, maxAttempts: 2, baseDelay: 5000 });
          i.scheduleReconnect('sess-uuid-1', createMockSession());
        }
        // What the failed engine reports from here on changes nothing: a disconnect must not reconnect it.
        callbacks.onDisconnected?.('late');
        const start = service.start('sess-uuid-1');
        await flush();

        expect(i.engines.get('sess-uuid-1')).toBe(mockEngine);
        expect(mockEngine.forceDestroy).not.toHaveBeenCalled();
        expect(i.reconnectStates.has('sess-uuid-1')).toBe(false);
        expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
        // A store write the database refuses meanwhile is still kept for the session.
        expect(i.wiringHost.keepsRetired('sess-uuid-1', mockEngine)).toBe(true);

        stored();
        await start;
        expect(mockEngine.forceDestroy).toHaveBeenCalledTimes(1);
        expect(mockEngine.initialize).toHaveBeenCalledTimes(2);
      },
    );

    describe('while a message the failed engine handed over is still being stored', () => {
      let stored: () => void;
      const handOver = () =>
        (
          lifecycle as unknown as {
            messages: { turns: { trackCommit: (id: string, commit: Promise<unknown>) => void } };
          }
        ).messages.turns.trackCommit('sess-uuid-1', new Promise<void>(resolve => (stored = resolve)));
      const statuses = () =>
        (repository.update as jest.Mock).mock.calls.flatMap(([, change]: [unknown, { status?: SessionStatus }]) =>
          change.status ? [change.status] : [],
        );

      it('a disconnect already being handled does not overwrite FAILED', async () => {
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        await intern().initializeEngine('sess-uuid-1', createMockSession());
        const callbacks = (mockEngine.initialize.mock.calls[0] as [EngineEventCallbacks])[0];
        handOver();

        callbacks.onDisconnected?.('NAVIGATION');
        callbacks.onError?.('auth timeout');
        await flush();
        await flush();
        stored();
        await flush();

        expect(statuses().at(-1)).toBe(SessionStatus.FAILED);
        expect(intern().engines.has('sess-uuid-1')).toBe(false);
      });

      it('a start that rejects after it keeps the reason the engine gave', async () => {
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        handOver();
        mockEngine.initialize.mockImplementationOnce((callbacks: EngineEventCallbacks) => {
          callbacks.onError?.('Chromium could not start. Raise the memory limit.');
          return Promise.reject(new Error('Chromium could not start.'));
        });

        await expect(service.start('sess-uuid-1')).rejects.toThrow('Chromium could not start.');

        const errors = (service as unknown as { sessionErrors: Map<string, string> }).sessionErrors;
        expect(errors.get('sess-uuid-1')).toBe('Chromium could not start. Raise the memory limit.');
        stored();
        await flush();
        expect(intern().engines.has('sess-uuid-1')).toBe(false);
        expect(mockEngine.forceDestroy).toHaveBeenCalledTimes(1);
      });
    });

    it('executeReconnect evicts and force-destroys the half-initialized engine when re-init fails (no orphan on reconnect-exhaustion)', async () => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      // initializeEngine registers the engine, then engine.initialize() rejects — the half-built engine
      // must not be left in the map for the next start() to trip over as "already started".
      mockEngine.initialize.mockRejectedValueOnce(new Error('chromium launch failed'));
      // Suppress the real reconnect timer scheduled by the catch block.
      jest
        .spyOn(lifecycle as unknown as { scheduleReconnect: () => void }, 'scheduleReconnect')
        .mockImplementation(() => undefined);
      const state = { attempts: 1, timer: null, maxAttempts: 5, baseDelay: 5000 };
      // The attempt's own state, as scheduleReconnect leaves it: a replaced state is not this attempt's to evict.
      (lifecycle as unknown as { reconnectStates: Map<string, unknown> }).reconnectStates.set('sess-uuid-1', state);

      await intern().executeReconnect('sess-uuid-1', createMockSession(), state);
      await flush();

      expect(intern().engines.has('sess-uuid-1')).toBe(false);
      expect(mockEngine.forceDestroy).toHaveBeenCalled();
    });

    it('executeReconnect escalates a timed-out destroy() to forceDestroy() before relaunching (a wedged Chromium must not survive into the relaunch)', async () => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      // Register the old engine the way a live session would have.
      await intern().initializeEngine('sess-uuid-1', createMockSession());
      const initCallsBeforeReconnect = mockEngine.initialize.mock.calls.length;
      // The wedge: graceful destroy() never settles, so the teardown race can only time out.
      mockEngine.destroy.mockReturnValue(new Promise<void>(() => undefined));

      jest.useFakeTimers();
      try {
        const state = { attempts: 1, timer: null, maxAttempts: 5, baseDelay: 5000 };
        (lifecycle as unknown as { reconnectStates: Map<string, unknown> }).reconnectStates.set('sess-uuid-1', state);
        const run = intern().executeReconnect('sess-uuid-1', createMockSession(), state);
        await jest.advanceTimersByTimeAsync(10_000); // the graceful-destroy teardown race is lost
        await run;

        // The wedged browser must be reaped before a replacement launches against the same profile
        // dir — the invariant start()'s catch and the init-timeout path already enforce.
        expect(mockEngine.forceDestroy).toHaveBeenCalledTimes(1);
        expect(mockEngine.initialize.mock.calls.length).toBe(initCallsBeforeReconnect + 1); // relaunch happened
        const killOrder = mockEngine.forceDestroy.mock.invocationCallOrder[0];
        const relaunchOrder = mockEngine.initialize.mock.invocationCallOrder[initCallsBeforeReconnect];
        expect(killOrder).toBeLessThan(relaunchOrder);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // ── initializeEngine init-timeout race (#667 follow-up) ───────────
  describe('initializeEngine init-timeout race', () => {
    type Intern = {
      engines: Map<string, unknown>;
      sessionErrors: Map<string, string>;
    };
    const intern = () => service as unknown as Intern;

    it('a REAL engine.initialize() rejection still becomes FAILED with the reason recorded (the timeout-scoped catch must NOT downgrade it to DISCONNECTED)', async () => {
      // Regression guard for #600/#631 diagnosability: a real init failure (e.g. Chromium can't launch)
      // must stay FAILED+reason. The catch inside initializeEngine handles ONLY the timeout case and
      // rethrows everything else untouched, so start()'s catch still owns the FAILED+reason path.
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      mockEngine.initialize.mockRejectedValueOnce(new Error('chromium launch failed'));

      await expect(service.start('sess-uuid-1')).rejects.toThrow('chromium launch failed');

      expect(intern().engines.has('sess-uuid-1')).toBe(false); // evicted, not left wedged
      expect(mockEngine.forceDestroy).toHaveBeenCalled();
      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.FAILED });
      expect(intern().sessionErrors.get('sess-uuid-1')).toBe('chromium launch failed');
    });

    it('a wedged engine.initialize() (never settles) is force-destroyed, evicted, marked DISCONNECTED, and rethrows after 60s', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      // The hang: initialize() neither resolves nor rejects.
      mockEngine.initialize.mockReturnValue(new Promise<void>(() => undefined));

      jest.useFakeTimers();
      // A start()-path timeout must NOT auto-schedule a reconnect (reconnect is executeReconnect's
      // domain; a manual start that times out leaves the session DISCONNECTED for the operator).
      const scheduleReconnect = jest.spyOn(
        lifecycle as unknown as { scheduleReconnect: (...a: unknown[]) => void },
        'scheduleReconnect',
      );
      try {
        const pending = service.start('sess-uuid-1');
        // Attach the handler synchronously so the timeout rejection is never briefly unhandled
        // during the fake-timer tick (which would otherwise fail the test for the wrong reason).
        let caught: unknown;
        const settled = pending.catch((e: unknown) => {
          caught = e;
        });
        // Advance past the 60s init deadline (the async variant flushes microtasks so the
        // teardown + status writes settle within the same advance).
        await jest.advanceTimersByTimeAsync(60_000);
        await settled;

        // The outer init-hang deadline now maps to a diagnostic 504 (like the auth-timeout) instead of
        // escaping as a bare 500 (#733 follow-up). Cleanup (force-destroy + evict + DISCONNECTED) still
        // runs inside initializeEngine before the mapped error is thrown — asserted below.
        expect(caught).toBeInstanceOf(HttpException);
        expect((caught as HttpException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
        const body = (caught as HttpException).getResponse() as string;
        expect(body).toMatch(/timed out after 60000ms/i);
        // This deadline cannot tell an unreachable WhatsApp Web or session proxy from a stalled browser:
        // whatsapp-web.js navigates with { waitUntil: 'load', timeout: 0 } and only starts its auth poll
        // after the page has loaded, so a navigation that hangs fires this timeout, not the auth one. The
        // diagnostic must name every cause and rule out none, or it points the operator away from the
        // network. It must also blame the ENGINE, not the browser: the deadline is engine-agnostic, and a
        // hung navigation means the browser started fine.
        expect(body).toMatch(/the engine did not finish starting/i);
        expect(body).not.toMatch(/browser did not finish starting/i);
        expect(body).toMatch(/WhatsApp Web, the network or the session proxy may be unreachable/i);
        expect(body).toMatch(/may have stalled during startup/i);
        expect(body).not.toMatch(/not a network/i);
        expect(mockEngine.forceDestroy).toHaveBeenCalled(); // wedged browser reaped
        expect(intern().engines.has('sess-uuid-1')).toBe(false); // slot freed for retry
        expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.DISCONNECTED });
        expect(eventsGateway.emitSessionStatus).toHaveBeenLastCalledWith('sess-uuid-1', SessionStatus.DISCONNECTED);
        expect(scheduleReconnect).not.toHaveBeenCalled(); // no auto-reconnect from a start() timeout
      } finally {
        jest.useRealTimers();
      }
    });

    it('extends the init deadline past 60s when WWEBJS_AUTH_TIMEOUT_MS is raised, so a legitimate slow auth wait is not cut short', async () => {
      // #353 slow-boot escape hatch: operators raise the auth wait because WA-Web's inject poll
      // legitimately takes longer on WSL2/low-resource containers. The init race must extend with
      // it, not SIGKILL the init at the 60s floor mid-auth.
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      mockEngine.initialize.mockReturnValue(new Promise<void>(() => undefined));
      process.env.WWEBJS_AUTH_TIMEOUT_MS = '120000'; // → derived deadline max(60s, 120s+30s) = 150s

      jest.useFakeTimers();
      try {
        const pending = service.start('sess-uuid-1');
        let caught: unknown;
        const settled = pending.catch((e: unknown) => {
          caught = e;
        });

        // At 60s the old hardcoded deadline would have fired and killed a healthy slow init; the
        // derived one must still be waiting.
        await jest.advanceTimersByTimeAsync(60_000);
        expect(caught).toBeUndefined();
        expect(mockEngine.forceDestroy).not.toHaveBeenCalled(); // NOT cut short mid-auth

        // Past the derived 150s deadline the race finally fires.
        await jest.advanceTimersByTimeAsync(90_000); // 60s + 90s = 150s
        await settled;
        expect(caught).toBeInstanceOf(HttpException);
        expect((caught as HttpException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
        expect((caught as HttpException).getResponse() as string).toMatch(/timed out after 150000ms/i);
      } finally {
        jest.useRealTimers();
        delete process.env.WWEBJS_AUTH_TIMEOUT_MS;
      }
    });

    it('registers the engine synchronously, before initializeEngine first awaits (start() captures it there)', () => {
      (repository.update as jest.Mock).mockReturnValue(new Promise(() => undefined));
      const init = (
        lifecycle as unknown as { initializeEngine: (id: string, s: Session) => Promise<void> }
      ).initializeEngine('sess-uuid-1', createMockSession());
      init.catch(() => undefined);
      expect(registry.get('sess-uuid-1')).toBe(mockEngine);
    });

    it('a stale init deadline leaves a replacement engine registered, alive, and its status and error untouched', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      mockEngine.initialize.mockReturnValue(new Promise<void>(() => undefined));
      const replacement = { forceDestroy: jest.fn().mockResolvedValue(undefined) };
      const reconnectStates = (lifecycle as unknown as { reconnectStates: Map<string, unknown> }).reconnectStates;

      jest.useFakeTimers();
      try {
        let caught: unknown;
        const settled = service.start('sess-uuid-1').catch((e: unknown) => {
          caught = e;
        });
        await jest.advanceTimersByTimeAsync(1_000);
        // A stop() + start() (or a reconnect) registered a new engine while this init hangs.
        registry.set('sess-uuid-1', replacement as never);
        (repository.update as jest.Mock).mockClear();

        await jest.advanceTimersByTimeAsync(60_000);
        await settled;

        expect((caught as HttpException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
        expect(registry.get('sess-uuid-1')).toBe(replacement);
        expect(replacement.forceDestroy).not.toHaveBeenCalled();
        expect(mockEngine.forceDestroy).toHaveBeenCalled(); // the stale engine is still reaped
        expect(repository.update).not.toHaveBeenCalled(); // no DISCONNECTED, no FAILED over the replacement
        expect(intern().sessionErrors.get('sess-uuid-1')).toBeUndefined();
        expect(reconnectStates.has('sess-uuid-1')).toBe(true); // the replacement keeps its reconnect state
      } finally {
        jest.useRealTimers();
      }
    });

    it('preserves a replacement READY status while the old timeout teardown settles', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      mockEngine.initialize.mockReturnValue(new Promise<void>(() => undefined));
      let finishDestroy: () => void = () => undefined;
      mockEngine.forceDestroy.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finishDestroy = resolve;
          }),
      );
      const replacement = {
        ...mockEngine,
        initialize: jest.fn().mockImplementation((callbacks: EngineEventCallbacks) => {
          callbacks.onReady?.('628123', 'Alice');
          callbacks.onStateChanged?.(EngineStatus.READY);
          return Promise.resolve();
        }),
        forceDestroy: jest.fn().mockResolvedValue(undefined),
      };
      jest.useFakeTimers();
      try {
        const pending = (
          lifecycle as unknown as {
            initializeEngine: (id: string, session: Session) => Promise<void>;
          }
        )
          .initializeEngine('sess-uuid-1', createMockSession())
          .catch((error: unknown) => error);
        await jest.advanceTimersByTimeAsync(60_000);
        expect(mockEngine.forceDestroy).toHaveBeenCalled();
        expect(registry.has('sess-uuid-1')).toBe(false);
        (engineFactory.create as jest.Mock).mockReturnValueOnce(replacement);
        await service.start('sess-uuid-1', { explicit: true });
        (repository.update as jest.Mock).mockClear();
        (eventsGateway.emitSessionStatus as jest.Mock).mockClear();
        finishDestroy();
        const error = await pending;
        expect((error as HttpException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
        expect(registry.get('sess-uuid-1')).toBe(replacement);
        expect(repository.update).not.toHaveBeenCalled();
        expect(eventsGateway.emitSessionStatus).not.toHaveBeenCalled();
      } finally {
        finishDestroy();
        jest.useRealTimers();
      }
    });

    it('propagates a failed timeout status write without announcing disconnection', async () => {
      const failure = new Error('status write unavailable');
      (repository.update as jest.Mock).mockImplementation((_where: unknown, patch: Partial<Session>) =>
        patch.status === SessionStatus.DISCONNECTED ? Promise.reject(failure) : Promise.resolve({ affected: 1 }),
      );
      mockEngine.initialize.mockReturnValue(new Promise<void>(() => undefined));
      jest.useFakeTimers();
      try {
        const pending = (
          lifecycle as unknown as {
            initializeEngine: (id: string, session: Session) => Promise<void>;
          }
        )
          .initializeEngine('sess-uuid-1', createMockSession())
          .catch((error: unknown) => error);
        await jest.advanceTimersByTimeAsync(60_000);
        expect(await pending).toBe(failure);
        expect(registry.has('sess-uuid-1')).toBe(false);
        expect(eventsGateway.emitSessionStatus).not.toHaveBeenCalledWith('sess-uuid-1', SessionStatus.DISCONNECTED);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not announce an old timeout after its status write response outlives a replacement', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      mockEngine.initialize.mockReturnValue(new Promise<void>(() => undefined));
      let finishStatus: () => void = () => undefined;
      let storedStatus = SessionStatus.CREATED;
      (repository.update as jest.Mock).mockImplementation((_where: unknown, patch: Partial<Session>) => {
        if (patch.status) storedStatus = patch.status;
        if (patch.status === SessionStatus.DISCONNECTED) {
          return new Promise(resolve => {
            finishStatus = () => resolve({ affected: 1 });
          });
        }
        return Promise.resolve({ affected: 1 });
      });
      const replacement = {
        ...mockEngine,
        initialize: jest.fn().mockImplementation((callbacks: EngineEventCallbacks) => {
          callbacks.onReady?.('628123', 'Alice');
          callbacks.onStateChanged?.(EngineStatus.READY);
          return Promise.resolve();
        }),
        forceDestroy: jest.fn().mockResolvedValue(undefined),
      };
      jest.useFakeTimers();
      try {
        const pending = (
          lifecycle as unknown as {
            initializeEngine: (id: string, session: Session) => Promise<void>;
          }
        )
          .initializeEngine('sess-uuid-1', createMockSession())
          .catch((error: unknown) => error);
        await jest.advanceTimersByTimeAsync(60_000);
        expect(storedStatus).toBe(SessionStatus.DISCONNECTED);
        (engineFactory.create as jest.Mock).mockReturnValueOnce(replacement);
        // The replacement's status writes go out once the old one has held them up for the limit.
        const started = service.start('sess-uuid-1', { explicit: true });
        await jest.advanceTimersByTimeAsync(LIVE_WRITE_WAIT_MS);
        await started;
        expect(storedStatus).toBe(SessionStatus.READY);
        finishStatus();
        const error = await pending;
        expect((error as HttpException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
        expect(registry.get('sess-uuid-1')).toBe(replacement);
        expect(storedStatus).toBe(SessionStatus.READY);
        expect(eventsGateway.emitSessionStatus).toHaveBeenLastCalledWith('sess-uuid-1', SessionStatus.READY);
      } finally {
        finishStatus();
        jest.useRealTimers();
      }
    });

    it("start()'s catch leaves a replacement engine alone when its own engine was superseded mid-init", async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      let reject!: (e: Error) => void;
      mockEngine.initialize.mockReturnValue(new Promise<void>((_, r) => (reject = r)));
      const replacement = { forceDestroy: jest.fn().mockResolvedValue(undefined) };
      const reconnectStates = (lifecycle as unknown as { reconnectStates: Map<string, unknown> }).reconnectStates;

      const pending = service.start('sess-uuid-1');
      await new Promise(resolve => setImmediate(resolve));
      expect(mockEngine.initialize).toHaveBeenCalled();
      // A mid-init disconnect scheduled a reconnect, which registered its own engine.
      registry.set('sess-uuid-1', replacement as never);
      reject(new Error('Target closed'));
      await expect(pending).rejects.toThrow('Target closed');

      expect(registry.get('sess-uuid-1')).toBe(replacement);
      expect(replacement.forceDestroy).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.FAILED });
      expect(reconnectStates.has('sess-uuid-1')).toBe(true);
    });
  });

  describe('scheduleReconnect (max attempts)', () => {
    it('reports "auto-reconnect disabled" (not "failed after 0 attempts") when maxAttempts is 0', async () => {
      const i = lifecycle as unknown as {
        reconnectStates: Map<string, { attempts: number; timer: null; maxAttempts: number; baseDelay: number }>;
        sessionErrors: Map<string, string>;
        scheduleReconnect: (id: string, session: Session) => void;
      };
      i.reconnectStates.set('sess-uuid-1', { attempts: 0, timer: null, maxAttempts: 0, baseDelay: 5000 });
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      i.scheduleReconnect('sess-uuid-1', createMockSession());
      await new Promise(resolve => setImmediate(resolve));

      // maxAttempts:0 means auto-reconnect is OFF, not that 0 attempts were tried and failed.
      expect(i.sessionErrors.get('sess-uuid-1')).toMatch(/auto-reconnect is disabled/i);
    });

    it('evicts the dead engine when the max-attempts budget is exhausted (no leaked slot, restart works)', async () => {
      // A terminal FAILED session must not hold an engine entry — otherwise isActive() stays true,
      // the concurrency cap leaks a slot, and a later start() rejects the session as "already started".
      // This mirrors onError's terminal path, which evicts for exactly that reason.
      const i = lifecycle as unknown as {
        reconnectStates: Map<string, { attempts: number; timer: null; maxAttempts: number; baseDelay: number }>;
        sessionErrors: Map<string, string>;
        engines: Map<string, { forceDestroy: jest.Mock }>;
        scheduleReconnect: (id: string, session: Session) => void;
      };
      const deadEngine = { forceDestroy: jest.fn().mockResolvedValue(undefined) };
      i.engines.set('sess-uuid-1', deadEngine);
      i.reconnectStates.set('sess-uuid-1', { attempts: 2, timer: null, maxAttempts: 2, baseDelay: 5000 });
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      expect(service.isActive('sess-uuid-1')).toBe(true);

      i.scheduleReconnect('sess-uuid-1', createMockSession());
      await new Promise(resolve => setImmediate(resolve));

      // The dead engine is evicted and force-destroyed; the session no longer counts as active.
      expect(service.isActive('sess-uuid-1')).toBe(false);
      expect(deadEngine.forceDestroy).toHaveBeenCalledTimes(1);
      expect(i.sessionErrors.get('sess-uuid-1')).toMatch(/reconnection failed after 2 attempts/i);
    });

    it('drops the reconnect state on exhaustion so the session no longer reads engine-active', async () => {
      // A stale entry would keep isEngineActive() true, and the ownership heartbeat would renew
      // the claim on a session with no engine — pinning a FAILED session to this node forever.
      const i = lifecycle as unknown as {
        reconnectStates: Map<string, { attempts: number; timer: null; maxAttempts: number; baseDelay: number }>;
        scheduleReconnect: (id: string, session: Session) => void;
      };
      i.reconnectStates.set('sess-uuid-1', { attempts: 2, timer: null, maxAttempts: 2, baseDelay: 5000 });
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      i.scheduleReconnect('sess-uuid-1', createMockSession());
      await new Promise(resolve => setImmediate(resolve));

      expect(i.reconnectStates.has('sess-uuid-1')).toBe(false);
      expect(lifecycle.isEngineActive('sess-uuid-1')).toBe(false);
    });

    it('does not throw when the engine was already evicted (executeReconnect-catch path)', () => {
      // executeReconnect evicts the half-built engine before scheduling a reconnect, so by the time
      // the maxAttempts branch runs there the engine is gone. The eviction guard must handle that.
      const i = lifecycle as unknown as {
        reconnectStates: Map<string, { attempts: number; timer: null; maxAttempts: number; baseDelay: number }>;
        sessionErrors: Map<string, string>;
        engines: Map<string, unknown>;
        scheduleReconnect: (id: string, session: Session) => void;
      };
      i.reconnectStates.set('sess-uuid-1', { attempts: 0, timer: null, maxAttempts: 0, baseDelay: 5000 });
      expect(i.engines.has('sess-uuid-1')).toBe(false);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      expect(() => i.scheduleReconnect('sess-uuid-1', createMockSession())).not.toThrow();
    });
  });

  describe('scheduleReconnect (reconnect policy)', () => {
    type PolicyInternals = {
      reconnectStates: Map<
        string,
        {
          attempts: number;
          timer: NodeJS.Timeout | null;
          maxAttempts: number;
          baseDelay: number;
        }
      >;
      engines: { set: (id: string, engine: unknown) => void };
      sessionErrors: Map<string, string>;
      scheduleReconnect: (id: string, session: Session) => void;
      executeReconnect: (...args: unknown[]) => Promise<void>;
      handleEngineReady: (id: string, engine: unknown, phone: string, pushName: string) => void;
    };
    const internals = (): PolicyInternals => lifecycle as unknown as PolicyInternals;

    it('keeps scheduling past the old 5-attempt budget by default (unlimited), the backoff parking at the 5-minute cap', () => {
      jest.useFakeTimers();
      try {
        const i = internals();
        // What start() seeds when session.config sets no maxReconnectAttempts.
        const state = { attempts: 0, timer: null, maxAttempts: Number.POSITIVE_INFINITY, baseDelay: 5000 };
        i.reconnectStates.set('sess-uuid-1', state);
        const exec = jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);

        // Twelve consecutive failed attempts (each timer fires, and its failure schedules the next):
        // the pre-fix default (5) would have wedged FAILED at the 6th; with the unlimited default
        // every one schedules another attempt.
        for (let k = 0; k < 12; k++) {
          jest.runOnlyPendingTimers();
          i.scheduleReconnect('sess-uuid-1', createMockSession());
        }

        expect(state.attempts).toBe(12);
        expect(i.sessionErrors.get('sess-uuid-1')).toBeUndefined(); // never terminally FAILED
        expect(jest.getTimerCount()).toBe(1); // still exactly one pending timer

        // The 12th schedule computed its delay with attempts=11: 5000*2^11 ≈ 10.24M ms, clamped to
        // the 5-minute cap; the timer fires exactly at the cap, not earlier.
        exec.mockClear();
        jest.advanceTimersByTime(299_999);
        expect(exec).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(exec).toHaveBeenCalledTimes(1);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('keeps the account number out of the ready line message, in its metadata only', () => {
      const i = internals();
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const engine = { getStatus: jest.fn().mockReturnValue(EngineStatus.READY) };
      i.engines.set('sess-uuid-1', engine);
      const logger = (lifecycle as unknown as { logger: { log: () => void } }).logger;
      const log = jest.spyOn(logger, 'log');

      try {
        i.handleEngineReady('sess-uuid-1', engine, '628123', 'Tester');

        expect(log).toHaveBeenCalledWith('Session ready', expect.objectContaining({ phone: '628123' }));
      } finally {
        log.mockRestore();
      }
    });

    it('resets the attempt budget only after a stable READY, never because time passed between attempts', () => {
      jest.useFakeTimers();
      try {
        const i = internals();
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        const state = { attempts: 0, timer: null, maxAttempts: 7, baseDelay: 5000 };
        i.reconnectStates.set('sess-uuid-1', state);
        const exec = jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);
        // Each failed attempt lands after its whole delay (at most the 5-minute cap) plus a 2 s connect.
        const failedAttempt = (): void => {
          i.scheduleReconnect('sess-uuid-1', createMockSession());
          jest.advanceTimersByTime(302_000);
        };

        for (let k = 0; k < 6; k++) failedAttempt();
        expect(state.attempts).toBe(6);

        // A READY that held for the stability window is the only reset, so the next drop restarts
        // at the base delay (~5s).
        const engine = {
          getStatus: jest.fn().mockReturnValue(EngineStatus.READY),
          forceDestroy: jest.fn().mockResolvedValue(undefined),
        };
        i.engines.set('sess-uuid-1', engine);
        i.handleEngineReady('sess-uuid-1', engine, '628123', 'Tester');
        expect(state.attempts).toBe(6);
        jest.advanceTimersByTime(STABLE_READY_MS);
        i.scheduleReconnect('sess-uuid-1', createMockSession());
        expect(state.attempts).toBe(1);
        const callsBefore = exec.mock.calls.length;
        jest.advanceTimersByTime(4_999);
        expect(exec.mock.calls.length).toBe(callsBefore);
        jest.advanceTimersByTime(1_001);
        expect(exec.mock.calls.length).toBe(callsBefore + 1);

        // Six more slow failures spend the explicit budget of 7; the next drop is terminal.
        jest.advanceTimersByTime(302_000);
        for (let k = 0; k < 6; k++) failedAttempt();
        expect(state.attempts).toBe(7);
        expect(i.sessionErrors.get('sess-uuid-1')).toBeUndefined();
        i.scheduleReconnect('sess-uuid-1', createMockSession());
        expect(i.sessionErrors.get('sess-uuid-1')).toMatch(/Reconnection failed after 7 attempts/);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('ends the streak on a READY that held the stability window, even if another READY follows it', () => {
      // Baileys fires READY on every internal socket reopen with no gateway-level drop in between, so
      // a later READY must not restart the window and carry a long-finished streak forward.
      jest.useFakeTimers();
      try {
        const i = internals();
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        const state = { attempts: 0, timer: null, maxAttempts: 7, baseDelay: 5000 };
        i.reconnectStates.set('sess-uuid-1', state);
        jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);
        const engine = {
          getStatus: jest.fn().mockReturnValue(EngineStatus.READY),
          forceDestroy: jest.fn().mockResolvedValue(undefined),
        };
        i.engines.set('sess-uuid-1', engine);

        i.scheduleReconnect('sess-uuid-1', createMockSession());
        expect(state.attempts).toBe(1);
        i.handleEngineReady('sess-uuid-1', engine, '628123', 'Tester');
        jest.advanceTimersByTime(STABLE_READY_MS);
        i.handleEngineReady('sess-uuid-1', engine, '628123', 'Tester');
        jest.advanceTimersByTime(60_000);
        i.scheduleReconnect('sess-uuid-1', createMockSession());
        expect(state.attempts).toBe(1);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('measures a READY stretch to where the engine left READY, not to the next READY', async () => {
      // Baileys handles a transient close inside the engine: it reports INITIALIZING and retries, and
      // never reports a drop to the gateway. Those minutes spent reconnecting are not READY time.
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      let callbacks: EngineEventCallbacks = {};
      mockEngine.initialize.mockImplementationOnce((cb: EngineEventCallbacks) => {
        callbacks = cb;
        return Promise.resolve();
      });
      await service.start('sess-uuid-1');
      jest.useFakeTimers();
      try {
        const i = internals();
        jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);
        const state = i.reconnectStates.get('sess-uuid-1')!;
        state.attempts = 3;

        // READY for 10s, then six minutes of in-engine reconnecting, then READY again.
        i.handleEngineReady('sess-uuid-1', mockEngine, '628123', 'Tester');
        jest.advanceTimersByTime(10_000);
        callbacks.onStateChanged?.(EngineStatus.INITIALIZING);
        jest.advanceTimersByTime(6 * 60_000);
        i.handleEngineReady('sess-uuid-1', mockEngine, '628123', 'Tester');
        expect(state.attempts).toBe(3);

        // Same shape, but the READY held the window before the engine left it: the streak ends.
        jest.advanceTimersByTime(STABLE_READY_MS);
        callbacks.onStateChanged?.(EngineStatus.INITIALIZING);
        jest.advanceTimersByTime(60_000);
        i.handleEngineReady('sess-uuid-1', mockEngine, '628123', 'Tester');
        expect(state.attempts).toBe(0);

        // A gateway drop after an in-engine one measures the same way.
        state.attempts = 3;
        jest.advanceTimersByTime(10_000);
        callbacks.onStateChanged?.(EngineStatus.INITIALIZING);
        jest.advanceTimersByTime(6 * 60_000);
        i.scheduleReconnect('sess-uuid-1', createMockSession());
        expect(state.attempts).toBe(4);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('keeps the streak when a second READY follows one that did not hold the stability window', () => {
      jest.useFakeTimers();
      try {
        const i = internals();
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        const state = { attempts: 0, timer: null, maxAttempts: 7, baseDelay: 5000 };
        i.reconnectStates.set('sess-uuid-1', state);
        jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);
        const engine = {
          getStatus: jest.fn().mockReturnValue(EngineStatus.READY),
          forceDestroy: jest.fn().mockResolvedValue(undefined),
        };
        i.engines.set('sess-uuid-1', engine);

        i.scheduleReconnect('sess-uuid-1', createMockSession());
        i.handleEngineReady('sess-uuid-1', engine, '628123', 'Tester');
        jest.advanceTimersByTime(STABLE_READY_MS - 1);
        i.handleEngineReady('sess-uuid-1', engine, '628123', 'Tester');
        jest.advanceTimersByTime(60_000);
        i.scheduleReconnect('sess-uuid-1', createMockSession());
        expect(state.attempts).toBe(2);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('does not postpone an armed reconnect when the same episode reports another disconnect', () => {
      // The liveness watchdog re-probes a wedged engine that still reports READY and calls onDead
      // again ~120s later. With a 150s base delay, re-arming on every report would push the attempt
      // back each time and it would never run.
      jest.useFakeTimers();
      try {
        const i = internals();
        const state = { attempts: 0, timer: null, maxAttempts: Number.POSITIVE_INFINITY, baseDelay: 150_000 };
        i.reconnectStates.set('sess-uuid-1', state);
        const exec = jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);

        i.scheduleReconnect('sess-uuid-1', createMockSession());
        jest.advanceTimersByTime(120_000);
        i.scheduleReconnect('sess-uuid-1', createMockSession());
        expect(state.attempts).toBe(1); // the repeat consumed no attempt

        jest.advanceTimersByTime(31_000); // past 150s + <1s jitter from the FIRST schedule
        expect(exec).toHaveBeenCalledTimes(1);
        expect(state.timer).toBeNull(); // spent, so the attempt's own failure can schedule the next one
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('still wedges FAILED once an EXPLICIT cap is exhausted', () => {
      jest.useFakeTimers();
      try {
        const i = internals();
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        const state = { attempts: 2, timer: null, maxAttempts: 3, baseDelay: 5000 };
        i.reconnectStates.set('sess-uuid-1', state);
        jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);

        i.scheduleReconnect('sess-uuid-1', createMockSession()); // attempt 3/3 still schedules
        expect(state.attempts).toBe(3);
        expect(i.sessionErrors.get('sess-uuid-1')).toBeUndefined();

        jest.runOnlyPendingTimers(); // attempt 3 runs and fails
        i.scheduleReconnect('sess-uuid-1', createMockSession()); // budget exhausted → terminal FAILED
        expect(state.attempts).toBe(3); // no further attempt consumed
        expect(i.sessionErrors.get('sess-uuid-1')).toMatch(/Reconnection failed after 3 attempts/);
        expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.FAILED });
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });
  });

  describe('scheduleReconnect (reconnect-loop observability)', () => {
    type LoopInternals = {
      reconnectStates: Map<
        string,
        {
          attempts: number;
          timer: NodeJS.Timeout | null;
          maxAttempts: number;
          baseDelay: number;
        }
      >;
      engines: { set: (id: string, engine: unknown) => void };
      scheduleReconnect: (id: string, session: Session) => void;
      executeReconnect: (...args: unknown[]) => Promise<void>;
      handleEngineReady: (id: string, engine: unknown, phone: string, pushName: string) => void;
    };
    const internals = (): LoopInternals => lifecycle as unknown as LoopInternals;
    // One failed attempt: the pending timer (if any) fires, and that attempt's failure schedules the next.
    const failedAttempt = (i: LoopInternals): void => {
      jest.runOnlyPendingTimers();
      i.scheduleReconnect('sess-uuid-1', createMockSession());
    };
    const loopDispatches = (): unknown[][] =>
      ((webhookService.dispatch as jest.Mock).mock.calls as unknown[][]).filter(c => c[1] === 'session.reconnect_loop');

    it('counts every scheduled attempt but emits no loop alert on attempts 1..4', () => {
      jest.useFakeTimers();
      try {
        const i = internals();
        const state = { attempts: 0, timer: null, maxAttempts: Number.POSITIVE_INFINITY, baseDelay: 5000 };
        i.reconnectStates.set('sess-uuid-1', state);
        jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);

        const attemptsBefore = getSessionReconnectAttemptsTotal();
        const alertsBefore = getSessionReconnectLoopAlertsTotal();

        for (let k = 0; k < 4; k++) failedAttempt(i);

        expect(state.attempts).toBe(4);
        // One counter tick per scheduled attempt.
        expect(getSessionReconnectAttemptsTotal()).toBe(attemptsBefore + 4);
        // ...but the loop alert only arms at attempt 5 — no dispatch, no alert tick before that.
        expect(loopDispatches()).toHaveLength(0);
        expect(getSessionReconnectLoopAlertsTotal()).toBe(alertsBefore);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('alerts on attempts 5 and 10 with the loop payload (one signal per 5 consecutive attempts)', () => {
      jest.useFakeTimers();
      try {
        const i = internals();
        const state = { attempts: 0, timer: null, maxAttempts: Number.POSITIVE_INFINITY, baseDelay: 5000 };
        i.reconnectStates.set('sess-uuid-1', state);
        jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);

        const attemptsBefore = getSessionReconnectAttemptsTotal();
        const alertsBefore = getSessionReconnectLoopAlertsTotal();

        for (let k = 0; k < 10; k++) failedAttempt(i);

        expect(getSessionReconnectAttemptsTotal()).toBe(attemptsBefore + 10);
        expect(getSessionReconnectLoopAlertsTotal()).toBe(alertsBefore + 2);

        const calls = loopDispatches();
        expect(calls).toHaveLength(2);
        // Attempt 5: the delay was computed with attempts=4 → 5000*2^4 = 80s (+ <1s jitter).
        expect(calls[0][0]).toBe('sess-uuid-1');
        expect(calls[0][2]).toMatchObject({ sessionId: 'sess-uuid-1', attempts: 5 });
        expect((calls[0][2] as { nextDelayMs: number }).nextDelayMs).toBeGreaterThanOrEqual(80_000);
        expect((calls[0][2] as { nextDelayMs: number }).nextDelayMs).toBeLessThan(81_000);
        // Attempt 10: computed with attempts=9 → 5000*2^9 = 2560s, clamped to the 5-minute cap.
        expect(calls[1][2]).toMatchObject({ sessionId: 'sess-uuid-1', attempts: 10, nextDelayMs: 300_000 });
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('re-arms the alert after a stable READY: the next alert waits 5 fresh attempts', () => {
      jest.useFakeTimers();
      try {
        const i = internals();
        // Four attempts already consumed, then the session held READY long enough to reset the budget.
        const state = { attempts: 4, timer: null, maxAttempts: Number.POSITIVE_INFINITY, baseDelay: 5000 };
        i.reconnectStates.set('sess-uuid-1', state);
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        const engine = { getStatus: jest.fn().mockReturnValue(EngineStatus.READY) };
        i.engines.set('sess-uuid-1', engine);
        jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);

        const alertsBefore = getSessionReconnectLoopAlertsTotal();

        i.handleEngineReady('sess-uuid-1', engine, '628123', 'Tester');
        jest.advanceTimersByTime(STABLE_READY_MS);
        // The first drop consumes the READY; the three re-init failures after it must not reset again.
        for (let k = 0; k < 4; k++) failedAttempt(i);
        // Without the reset the very first of these would have been attempt 5 and alerted; instead the
        // streak restarted at 0, so 4 fresh schedules reach only attempt 4 — still no alert.
        expect(state.attempts).toBe(4);
        expect(loopDispatches()).toHaveLength(0);
        expect(getSessionReconnectLoopAlertsTotal()).toBe(alertsBefore);

        failedAttempt(i); // fresh attempt 5 → alert again
        expect(state.attempts).toBe(5);
        const calls = loopDispatches();
        expect(calls).toHaveLength(1);
        expect(calls[0][2]).toMatchObject({ sessionId: 'sess-uuid-1', attempts: 5 });
        expect(getSessionReconnectLoopAlertsTotal()).toBe(alertsBefore + 1);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('keeps the streak across a READY that drops within the stability window, so a flap still alerts', () => {
      jest.useFakeTimers();
      try {
        const i = internals();
        const state = { attempts: 0, timer: null, maxAttempts: Number.POSITIVE_INFINITY, baseDelay: 5000 };
        i.reconnectStates.set('sess-uuid-1', state);
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        const engine = { getStatus: jest.fn().mockReturnValue(EngineStatus.READY) };
        i.engines.set('sess-uuid-1', engine);
        jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);
        const alertsBefore = getSessionReconnectLoopAlertsTotal();

        // Each cycle: the pending attempt fires, the new engine reaches READY, and it drops again before
        // the window ends (the first one just short of it).
        const holds = [STABLE_READY_MS - 1, 2_000, 2_000, 2_000];
        i.scheduleReconnect('sess-uuid-1', createMockSession());
        for (const hold of holds) {
          jest.runOnlyPendingTimers();
          i.handleEngineReady('sess-uuid-1', engine, '628123', 'Tester');
          jest.advanceTimersByTime(hold);
          i.scheduleReconnect('sess-uuid-1', createMockSession());
        }

        expect(state.attempts).toBe(5);
        const calls = loopDispatches();
        expect(calls).toHaveLength(1);
        // Attempt 5 backs off at 5000 * 2^4 (plus under 1s of jitter), not at the base delay.
        const payload = calls[0][2] as { attempts: number; nextDelayMs: number };
        expect(payload.attempts).toBe(5);
        expect(payload.nextDelayMs).toBeGreaterThanOrEqual(80_000);
        expect(payload.nextDelayMs).toBeLessThan(81_000);
        expect(getSessionReconnectLoopAlertsTotal()).toBe(alertsBefore + 1);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    // A wedged engine the watchdog reported can recover on its own (Baileys reconnects its socket
    // internally) before the gateway's backoff elapses. The timer armed for it must not then tear
    // down the engine that just came back.
    it('disarms a pending reconnect when the same engine reaches READY, keeping the reconnect state', () => {
      jest.useFakeTimers();
      try {
        const i = internals();
        const state = { attempts: 0, timer: null, maxAttempts: Number.POSITIVE_INFINITY, baseDelay: 150000 };
        i.reconnectStates.set('sess-uuid-1', state);
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        const engine = { getStatus: jest.fn().mockReturnValue(EngineStatus.READY) };
        i.engines.set('sess-uuid-1', engine);
        const reconnect = jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);

        i.scheduleReconnect('sess-uuid-1', createMockSession());
        i.handleEngineReady('sess-uuid-1', engine, '628123', 'Tester');
        jest.advanceTimersByTime(151000);

        expect(reconnect).not.toHaveBeenCalled();
        expect(state.timer).toBeNull();
        expect(i.reconnectStates.get('sess-uuid-1')).toBe(state);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });
  });

  describe('start() stale reconnect timer', () => {
    it('cancels a pending reconnect timer before recreating the engine', async () => {
      const i = lifecycle as unknown as {
        reconnectStates: Map<
          string,
          { attempts: number; timer: NodeJS.Timeout | null; maxAttempts: number; baseDelay: number }
        >;
        cancelReconnect: (id: string) => void;
      };
      // Spy clearTimeout directly so the assertion pins that the stale HANDLE was actually cleared —
      // not merely that cancelReconnect was reached (which would hold even if it forgot clearTimeout).
      const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');
      const staleFired = jest.fn();
      // Seed a pending reconnect timer exactly as a failed executeReconnect leaves behind.
      // tsc resolves setTimeout to the DOM overload (number) in the spec context; force the field type.
      const staleTimer = setTimeout(staleFired, 30000) as unknown as NodeJS.Timeout;
      i.reconnectStates.set('sess-uuid-1', { attempts: 1, timer: staleTimer, maxAttempts: 5, baseDelay: 5000 });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());

      await service.start('sess-uuid-1');

      // start() must cancel the stale timer so it can't later destroy/replace the engine start() just
      // created (or orphan a Chromium process), then install a fresh reconnect state.
      expect(staleFired).not.toHaveBeenCalled();
      expect(clearTimeoutSpy).toHaveBeenCalledWith(staleTimer);
      const after = i.reconnectStates.get('sess-uuid-1');
      expect(after?.timer).toBeNull();
      expect(after?.attempts).toBe(0);
      clearTimeout(staleTimer);
      clearTimeoutSpy.mockRestore();
    });
  });

  describe('reconnect/stop race', () => {
    interface Internals {
      executeReconnect: (id: string, session: Session, state: unknown) => Promise<void>;
      stoppingSessions: Set<string>;
      engines: Map<string, unknown>;
      reconnectStates: Map<string, unknown>;
    }
    const internals = (): Internals => lifecycle as unknown as Internals;
    let reconnectState: { attempts: number; timer: null; maxAttempts: number; baseDelay: number };

    beforeEach(() => {
      // Registered as scheduleReconnect leaves it just before its timer fires executeReconnect.
      reconnectState = { attempts: 1, timer: null, maxAttempts: 5, baseDelay: 5000 };
      internals().reconnectStates.set('sess-uuid-1', reconnectState);
    });

    it('does not create an engine when the session was already stopped (early guard)', async () => {
      const i = internals();
      i.stoppingSessions.add('sess-uuid-1');

      await i.executeReconnect('sess-uuid-1', createMockSession(), reconnectState);

      expect(i.engines.has('sess-uuid-1')).toBe(false);
      expect(engineFactory.create).not.toHaveBeenCalled();
    });

    it('tears down an engine created when a stop lands during init (post-init guard)', async () => {
      const i = internals();
      // Simulate a concurrent stop() during engine init: initialize() flips the teardown flag.
      // The row itself survives a stop(), so the retirement must NOT purge the auth dirs.
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      mockEngine.initialize.mockImplementation(() => {
        i.stoppingSessions.add('sess-uuid-1');
        return Promise.resolve();
      });

      await i.executeReconnect('sess-uuid-1', createMockSession(), reconnectState);

      expect(mockEngine.destroy).toHaveBeenCalled();
      expect(i.engines.has('sess-uuid-1')).toBe(false);
      expect(engineFactory.purgeSessionData).not.toHaveBeenCalled();
    });

    it('tears down an engine created when a delete lands during init (session row gone, mark cleared)', async () => {
      const i = internals();
      // The delete↔reconnect race: delete() clears its teardown mark in finally (ms) AND removes the
      // session row, both well before a slow engine.initialize() (Chromium launch) resolves. Unlike
      // stop(), delete() does not leave the mark set, so the mark alone can't catch it — the post-init
      // guard must re-check that the session still exists before keeping the engine it just created.
      mockEngine.initialize.mockImplementation(() => {
        i.stoppingSessions.delete('sess-uuid-1');
        (repository.findOne as jest.Mock).mockResolvedValue(null);
        return Promise.resolve();
      });

      await i.executeReconnect('sess-uuid-1', createMockSession(), reconnectState);

      expect(mockEngine.destroy).toHaveBeenCalled();
      expect(i.engines.has('sess-uuid-1')).toBe(false);
      // delete() purged BEFORE this re-init re-created the auth dir — the guard purges a second time.
      expect(engineFactory.purgeSessionData).toHaveBeenCalledWith('sess-uuid-1');
    });

    it('still re-initializes when the old engine destroy() hangs (time-bounded teardown)', async () => {
      jest.useFakeTimers();
      try {
        const i = internals();
        // A wedged Chromium: destroy() never resolves — the exact condition that triggers a reconnect.
        // The timed-out destroy escalates to a SIGKILL before the relaunch, so the stuck engine needs
        // the forceDestroy the real interface guarantees.
        const stuck = {
          destroy: jest.fn(() => new Promise<void>(() => undefined)),
          forceDestroy: jest.fn().mockResolvedValue(undefined),
        };
        i.engines.set('sess-uuid-1', stuck);

        const done = i.executeReconnect('sess-uuid-1', createMockSession(), reconnectState);
        await jest.advanceTimersByTimeAsync(10_000); // teardown timeout elapses

        // The hang no longer blocks reconnection: re-init proceeded instead of wedging forever.
        expect(stuck.destroy).toHaveBeenCalledTimes(1);
        expect(engineFactory.create).toHaveBeenCalled();
        await done;
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps a freshly-reconnected healthy engine when the post-init retirement check errors (transient DB)', async () => {
      const i = internals();
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      // Re-init succeeds and registers a live engine; the retirement DB read then fails transiently.
      // It must NOT be misread as a reconnect failure that reaps the healthy engine we just recovered.
      jest
        .spyOn(lifecycle as unknown as { isSessionRetired: () => Promise<boolean> }, 'isSessionRetired')
        .mockRejectedValue(new Error('transient db blip'));

      await i.executeReconnect('sess-uuid-1', createMockSession(), reconnectState);

      expect(mockEngine.forceDestroy).not.toHaveBeenCalled();
      expect(mockEngine.destroy).not.toHaveBeenCalled();
      expect(i.engines.has('sess-uuid-1')).toBe(true);
    });

    it('escalates to forceDestroy() when an engine retired during re-init fails its graceful destroy()', async () => {
      const i = internals();
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      jest
        .spyOn(lifecycle as unknown as { isSessionRetired: () => Promise<boolean> }, 'isSessionRetired')
        .mockResolvedValue(true);
      mockEngine.destroy.mockRejectedValueOnce(new Error('stuck chromium'));

      await i.executeReconnect('sess-uuid-1', createMockSession(), reconnectState);

      expect(mockEngine.forceDestroy).toHaveBeenCalledTimes(1);
      expect(i.engines.has('sess-uuid-1')).toBe(false);
    });

    it('does not replace the engine a stop and start registered while it tore down the old engine', async () => {
      const i = internals();
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      let releaseDestroy: () => void = () => undefined;
      const old = {
        destroy: jest.fn(() => new Promise<void>(resolve => (releaseDestroy = resolve))),
        forceDestroy: jest.fn().mockResolvedValue(undefined),
        disconnect: jest.fn().mockResolvedValue(undefined),
      };
      const started = { ...mockEngine, destroy: jest.fn(), forceDestroy: jest.fn() };
      const replacement = { ...mockEngine };
      (engineFactory.create as jest.Mock).mockReturnValueOnce(started).mockReturnValueOnce(replacement);
      i.engines.set('sess-uuid-1', old);
      const reconnect = i.executeReconnect('sess-uuid-1', createMockSession(), reconnectState);
      await new Promise(resolve => setImmediate(resolve));
      await service.stop('sess-uuid-1');
      await service.start('sess-uuid-1', { explicit: true });
      releaseDestroy();
      await reconnect;

      expect(engineFactory.create).toHaveBeenCalledTimes(1);
      expect(i.engines.get('sess-uuid-1')).toBe(started);
      expect(started.destroy).not.toHaveBeenCalled();
      expect(started.forceDestroy).not.toHaveBeenCalled();
    });

    it('does not stack reconnect timers when scheduled twice back-to-back', () => {
      jest.useFakeTimers();
      try {
        const i = lifecycle as unknown as {
          reconnectStates: Map<
            string,
            { attempts: number; timer: NodeJS.Timeout | null; maxAttempts: number; baseDelay: number }
          >;
          scheduleReconnect: (id: string, s: Session) => void;
        };
        i.reconnectStates.set('sess-uuid-1', { attempts: 0, timer: null, maxAttempts: 5, baseDelay: 5000 });

        // Two disconnect events in a row each schedule a reconnect. The second must leave the first
        // timer as the only one pending; otherwise both fire and double-init the engine.
        i.scheduleReconnect('sess-uuid-1', createMockSession());
        i.scheduleReconnect('sess-uuid-1', createMockSession());

        expect(jest.getTimerCount()).toBe(1);
        expect(i.reconnectStates.get('sess-uuid-1')?.attempts).toBe(1);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });
  });

  describe('reconnect re-init failure', () => {
    const ID = 'sess-uuid-1';
    interface Internals {
      executeReconnect: (id: string, session: Session, state: ReconnectState) => Promise<void>;
      reconnectStates: Map<string, ReconnectState>;
      stoppingSessions: Set<string>;
      engines: EngineRegistry;
      sessionErrors: SessionErrorStore;
    }
    const internals = (): Internals => lifecycle as unknown as Internals;
    const flush = () => new Promise(resolve => setImmediate(resolve));

    // Registered exactly as scheduleReconnect leaves it just before its timer fires executeReconnect.
    const armState = (overrides: Partial<ReconnectState> = {}): ReconnectState => {
      const state: ReconnectState = { attempts: 1, timer: null, maxAttempts: 5, baseDelay: 5000, ...overrides };
      internals().reconnectStates.set(ID, state);
      return state;
    };

    // The adapter shape on a failed initialize(): FAILED, then onError, then the rejection.
    const reportFailure = (cb: EngineEventCallbacks, reason: string): void => {
      cb.onStateChanged?.(EngineStatus.FAILED);
      cb.onError?.(reason);
    };
    const failingInit = (reason: string) => (cb: EngineEventCallbacks) => {
      reportFailure(cb, reason);
      return Promise.reject(new Error(reason));
    };
    // An initialize() the test settles by hand, to land a stop/delete/start inside the init window.
    const deferredInit = () => {
      let callbacks: EngineEventCallbacks = {};
      let reject: (err: Error) => void = () => undefined;
      mockEngine.initialize.mockImplementationOnce((cb: EngineEventCallbacks) => {
        callbacks = cb;
        return new Promise<void>((_, rej) => (reject = rej));
      });
      return {
        fail: (reason: string) => {
          reportFailure(callbacks, reason);
          reject(new Error(reason));
        },
      };
    };

    const failedWrites = () =>
      (repository.update as jest.Mock).mock.calls.filter(
        ([, patch]) => (patch as { status?: SessionStatus }).status === SessionStatus.FAILED,
      ).length;
    const errorHooks = () =>
      (hookManager.execute as jest.Mock).mock.calls.filter(([n]) => n === 'session:error').length;

    beforeEach(() => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (repository.remove as jest.Mock).mockResolvedValue(createMockSession());
    });

    afterEach(() => {
      for (const state of internals().reconnectStates.values()) if (state.timer) clearTimeout(state.timer);
    });

    it('does not reap a replacement registered while its init ran, nor arm an attempt over it', async () => {
      // A disconnect of this attempt's engine mid-init re-arms the same state, and the next attempt
      // registers a replacement before this init rejects. That replacement owns the episode now.
      const i = internals();
      const init = deferredInit();
      const state = armState();
      const replacement = { ...mockEngine, forceDestroy: jest.fn().mockResolvedValue(undefined) };

      const run = i.executeReconnect(ID, createMockSession(), state);
      await flush();
      i.engines.set(ID, replacement as never);
      init.fail('net::ERR_CONNECTION_RESET');
      await run;
      await flush();

      expect(i.engines.get(ID)).toBe(replacement);
      expect(replacement.forceDestroy).not.toHaveBeenCalled();
      expect(state.timer).toBeNull();
    });

    it('retries a network rejection: same state re-armed, no FAILED, no session:error, engine evicted once', async () => {
      const i = internals();
      mockEngine.initialize.mockImplementationOnce(failingInit('net::ERR_NAME_NOT_RESOLVED'));
      const state = armState();

      await i.executeReconnect(ID, createMockSession(), state);
      await flush();

      expect(i.reconnectStates.get(ID)).toBe(state);
      expect(state.timer).not.toBeNull();
      expect(state.attempts).toBe(2);
      expect(failedWrites()).toBe(0);
      expect(errorHooks()).toBe(0);
      expect(mockEngine.forceDestroy).toHaveBeenCalledTimes(1);
      expect(i.engines.has(ID)).toBe(false);
      expect(i.sessionErrors.get(ID)).toBe('net::ERR_NAME_NOT_RESOLVED');

      // The next attempt succeeds. READY records when it happened; the streak itself resets only if
      // the session then holds READY for the stability window before its next drop.
      clearTimeout(state.timer!);
      let callbacks: EngineEventCallbacks = {};
      mockEngine.initialize.mockImplementationOnce((cb: EngineEventCallbacks) => {
        callbacks = cb;
        return Promise.resolve();
      });
      await i.executeReconnect(ID, createMockSession(), state);
      callbacks.onReady?.('628123', 'Tester');

      expect(i.engines.get(ID)).toBe(mockEngine);
      expect(state.attempts).toBe(2);
      expect(state.readyAt).toEqual(expect.any(Number));
      expect(failedWrites()).toBe(0);

      // Init has settled, so a later failure on the READY session is applied, not parked.
      callbacks.onStateChanged?.(EngineStatus.FAILED);
      callbacks.onError?.(`${ACCOUNT_REJECTED_REASON}: blocked`);
      await flush();

      expect(failedWrites()).toBeGreaterThanOrEqual(1);
      expect(errorHooks()).toBe(1);
      expect(i.engines.has(ID)).toBe(false);
    });

    it('arms nothing when a delete completes while the attempt is in flight', async () => {
      const i = internals();
      const init = deferredInit();
      const state = armState();

      const run = i.executeReconnect(ID, createMockSession(), state);
      await flush();
      await service.delete(ID);
      init.fail('net::ERR_CONNECTION_RESET');
      await run;
      await flush();

      expect(i.reconnectStates.has(ID)).toBe(false);
      expect(state.timer).toBeNull();
      expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
      expect(failedWrites()).toBe(0);
    });

    it('leaves a delete-then-start replacement untouched when the old attempt then fails', async () => {
      const i = internals();
      const init = deferredInit();
      const replacement = {
        ...mockEngine,
        initialize: jest.fn().mockResolvedValue(undefined),
        forceDestroy: jest.fn(),
      };
      const state = armState();

      const run = i.executeReconnect(ID, createMockSession(), state);
      await flush();
      await service.delete(ID);
      (engineFactory.create as jest.Mock).mockReturnValueOnce(replacement);
      await service.start(ID);
      const fresh = i.reconnectStates.get(ID);
      init.fail('net::ERR_CONNECTION_RESET');
      await run;
      await flush();

      expect(i.engines.get(ID)).toBe(replacement);
      expect(replacement.forceDestroy).not.toHaveBeenCalled();
      expect(fresh).toBeDefined();
      expect(i.reconnectStates.get(ID)).toBe(fresh);
      expect(fresh!.timer).toBeNull();
      expect(failedWrites()).toBe(0);
    });

    it('ends a stop during the attempt with no FAILED, no hook, no timer and no engine', async () => {
      const i = internals();
      const init = deferredInit();
      const state = armState();

      const run = i.executeReconnect(ID, createMockSession(), state);
      await flush();
      await service.stop(ID);
      init.fail('net::ERR_CONNECTION_RESET');
      await run;
      await flush();

      expect(failedWrites()).toBe(0);
      expect(errorHooks()).toBe(0);
      expect(i.reconnectStates.has(ID)).toBe(false);
      expect(state.timer).toBeNull();
      expect(i.engines.has(ID)).toBe(false);
    });

    it('evicts and does not re-arm when a stop mark lands while the state is still current', async () => {
      const i = internals();
      mockEngine.initialize.mockImplementationOnce((cb: EngineEventCallbacks) => {
        i.stoppingSessions.add(ID);
        return failingInit('net::ERR_CONNECTION_RESET')(cb);
      });
      const state = armState();

      await i.executeReconnect(ID, createMockSession(), state);
      await flush();

      expect(i.engines.has(ID)).toBe(false);
      expect(mockEngine.forceDestroy).toHaveBeenCalledTimes(1);
      expect(i.reconnectStates.has(ID)).toBe(false);
      expect(state.timer).toBeNull();
      expect(failedWrites()).toBe(0);
      expect(errorHooks()).toBe(0);
    });

    it('keeps a stale-profile rejection terminal: FAILED once, session:error once, no timer', async () => {
      const i = internals();
      const reason = `Execution context was destroyed. ${STALE_PROFILE_ADVICE}`;
      mockEngine.initialize.mockImplementationOnce((cb: EngineEventCallbacks) => {
        reportFailure(cb, reason);
        return Promise.reject(new Error('Execution context was destroyed.'));
      });
      const state = armState();

      await i.executeReconnect(ID, createMockSession(), state);
      await flush();

      expect(failedWrites()).toBe(1);
      expect(errorHooks()).toBe(1);
      expect(i.reconnectStates.has(ID)).toBe(false);
      expect(state.timer).toBeNull();
      expect(i.engines.has(ID)).toBe(false);
      expect(i.sessionErrors.get(ID)).toBe(reason);
    });

    it('keeps an auth failure rejection terminal: FAILED once, session:error once, no timer', async () => {
      const i = internals();
      mockEngine.initialize.mockImplementationOnce(failingInit(`${AUTH_FAILURE_REASON}: bad credentials`));
      const state = armState();

      await i.executeReconnect(ID, createMockSession(), state);
      await flush();

      expect(failedWrites()).toBe(1);
      expect(errorHooks()).toBe(1);
      expect(i.reconnectStates.has(ID)).toBe(false);
      expect(state.timer).toBeNull();
      expect(i.engines.has(ID)).toBe(false);
    });

    it.each([
      [`${AUTH_FAILURE_REASON}: bad credentials`, true],
      [`${CONNECTION_REPLACED_REASON}. Stop the other instance.`, true],
      [`${ACCOUNT_REJECTED_REASON}: blocked`, true],
      [`${LOGOUT_CLEANUP_FAILED_REASON}: EACCES`, true],
      [`Execution context was destroyed. ${STALE_PROFILE_ADVICE}`, true],
      ['net::ERR_NAME_NOT_RESOLVED', false],
    ])('classifies %s as terminal: %s', (reason, terminal) => {
      expect(isKnownTerminalEngineFailure(reason)).toBe(terminal);
    });

    it('applies an auth failure reported while init resolves: FAILED once, session:error once', async () => {
      const i = internals();
      mockEngine.initialize.mockImplementationOnce((cb: EngineEventCallbacks) => {
        reportFailure(cb, 'Authentication failed: bad credentials');
        return Promise.resolve();
      });
      const state = armState();

      await i.executeReconnect(ID, createMockSession(), state);
      await flush();

      expect(failedWrites()).toBe(1);
      expect(errorHooks()).toBe(1);
      expect(i.reconnectStates.has(ID)).toBe(false);
      expect(i.engines.has(ID)).toBe(false);
      expect(mockEngine.forceDestroy).toHaveBeenCalledTimes(1);
    });

    it('fires FAILED once and session:error once when a retryable failure exhausts the budget', async () => {
      const i = internals();
      mockEngine.initialize.mockImplementationOnce(failingInit('net::ERR_NAME_NOT_RESOLVED'));
      const state = armState({ attempts: 5, maxAttempts: 5 });

      await i.executeReconnect(ID, createMockSession(), state);
      await flush();

      expect(failedWrites()).toBe(1);
      expect(errorHooks()).toBe(1);
      expect(i.reconnectStates.has(ID)).toBe(false);
      expect(i.engines.has(ID)).toBe(false);
      // The budget message alone says nothing about why the attempts failed; the last one's reason
      // stays on lastError and in the hook payload.
      const exhausted = decideReconnect({ attempts: 5, maxAttempts: 5, baseDelay: 0 }) as { reason: string };
      expect(i.sessionErrors.get(ID)).toBe(`${exhausted.reason} Last error: net::ERR_NAME_NOT_RESOLVED`);
      const hook = (hookManager.execute as jest.Mock).mock.calls.find(([n]) => n === 'session:error') as unknown[];
      expect(hook[1]).toEqual({ reason: i.sessionErrors.get(ID) });
    });

    it('does not nest the engine-internal reconnect banner inside the exhausted reason', () => {
      const i = internals();
      const state = armState({ attempts: 5, maxAttempts: 5 });
      i.sessionErrors.set(ID, 'Reconnecting after a dropped connection (attempt 5, down for 40s).');

      (lifecycle as unknown as { scheduleReconnect: (id: string, s: Session) => void }).scheduleReconnect(
        ID,
        createMockSession(),
      );

      expect(i.reconnectStates.has(ID)).toBe(false);
      expect(state.timer).toBeNull();
      const exhausted = decideReconnect({ attempts: 5, maxAttempts: 5, baseDelay: 0 }) as { reason: string };
      expect(i.sessionErrors.get(ID)).toBe(exhausted.reason);
    });

    // The success path has its own replacement check: a parked failure of the OLD attempt must not
    // run against the state a delete + start put in its place while that init was still running.
    it.each([
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ])('rechecks cancelled reconnect auth (row survives: %s, init rejects: %s)', async (survives, rejects) => {
      const i = internals();
      let finishInit: () => void = () => undefined;
      mockEngine.initialize.mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            finishInit = () => (rejects ? reject(new Error('late initialization failure')) : resolve());
          }),
      );
      const state = armState();
      const running = i.executeReconnect(ID, createMockSession(), state);
      await flush();
      if (survives) await service.stop(ID);
      else await service.delete(ID);
      (repository.findOne as jest.Mock).mockResolvedValue(survives ? createMockSession() : null);
      (engineFactory.purgeSessionData as jest.Mock).mockClear();
      finishInit();
      await running;
      if (survives) expect(engineFactory.purgeSessionData).not.toHaveBeenCalled();
      else expect(engineFactory.purgeSessionData).toHaveBeenCalledWith(ID);
    });

    it('drops a parked failure when a delete-then-start replaced the state before init resolved', async () => {
      const i = internals();
      let callbacks: EngineEventCallbacks = {};
      let resolveInit: () => void = () => undefined;
      mockEngine.initialize.mockImplementationOnce((cb: EngineEventCallbacks) => {
        callbacks = cb;
        return new Promise<void>(res => (resolveInit = res));
      });
      const replacement = {
        ...mockEngine,
        initialize: jest.fn().mockResolvedValue(undefined),
        forceDestroy: jest.fn(),
      };
      const state = armState();

      const run = i.executeReconnect(ID, createMockSession(), state);
      await flush();
      reportFailure(callbacks, 'net::ERR_CONNECTION_RESET');
      expect(state.parkedFailure).toBeDefined();
      await service.delete(ID);
      (engineFactory.create as jest.Mock).mockReturnValueOnce(replacement);
      await service.start(ID);
      const fresh = i.reconnectStates.get(ID);
      (hookManager.execute as jest.Mock).mockClear();
      (repository.update as jest.Mock).mockClear();
      resolveInit();
      await run;
      await flush();

      expect(fresh).toBeDefined();
      expect(i.reconnectStates.get(ID)).toBe(fresh);
      expect(i.engines.get(ID)).toBe(replacement);
      expect(replacement.forceDestroy).not.toHaveBeenCalled();
      expect(failedWrites()).toBe(0);
      expect(errorHooks()).toBe(0);
    });

    // A retryable report arriving after a terminal one in the same init must not turn the terminal
    // failure into a retry, which would loop on credentials that can never work.
    it('keeps an earlier terminal report parked when a retryable one follows in the same init', async () => {
      const i = internals();
      mockEngine.initialize.mockImplementationOnce((cb: EngineEventCallbacks) => {
        cb.onError?.(`${AUTH_FAILURE_REASON}: bad credentials`);
        cb.onError?.('net::ERR_CONNECTION_RESET');
        return Promise.reject(new Error('net::ERR_CONNECTION_RESET'));
      });
      const state = armState();

      await i.executeReconnect(ID, createMockSession(), state);
      await flush();

      expect(failedWrites()).toBe(1);
      expect(errorHooks()).toBe(1);
      expect(hookManager.execute).toHaveBeenCalledWith(
        'session:error',
        { reason: `${AUTH_FAILURE_REASON}: bad credentials` },
        expect.anything(),
      );
      expect(state.timer).toBeNull();
      expect(i.reconnectStates.has(ID)).toBe(false);
    });

    // Only a bare FAILED was parked, so the rejection message is the one place the terminal cause
    // shows up.
    it('stays terminal when only a bare FAILED was parked and the rejection names a terminal cause', async () => {
      const i = internals();
      mockEngine.initialize.mockImplementationOnce((cb: EngineEventCallbacks) => {
        cb.onStateChanged?.(EngineStatus.FAILED);
        return Promise.reject(new Error(`${AUTH_FAILURE_REASON}: bad credentials`));
      });
      const state = armState();

      await i.executeReconnect(ID, createMockSession(), state);
      await flush();

      expect(failedWrites()).toBe(1);
      expect(state.timer).toBeNull();
      expect(state.attempts).toBe(1);
    });

    it('keeps an init failure on the start() path terminal as before', async () => {
      mockEngine.initialize.mockImplementationOnce(failingInit('net::ERR_NAME_NOT_RESOLVED'));

      await expect(service.start(ID)).rejects.toThrow('net::ERR_NAME_NOT_RESOLVED');
      await flush();

      expect(failedWrites()).toBeGreaterThanOrEqual(1);
      expect(errorHooks()).toBe(1);
      expect(internals().reconnectStates.has(ID)).toBe(false);
    });

    it('drops the spent state when the entry guard finds a stop mark', async () => {
      const i = internals();
      const state = armState({ timer: setTimeout(() => undefined, 60_000) });
      clearTimeout(state.timer!);
      i.stoppingSessions.add(ID);

      await i.executeReconnect(ID, createMockSession(), state);

      expect(i.reconnectStates.has(ID)).toBe(false);
      expect(lifecycle.isEngineActive(ID)).toBe(false);
      expect(engineFactory.create).not.toHaveBeenCalled();
    });
  });

  describe('scheduleReconnect during shutdown', () => {
    type ReconnectInternals = {
      reconnectStates: Map<
        string,
        { attempts: number; timer: NodeJS.Timeout | null; maxAttempts: number; baseDelay: number }
      >;
      scheduleReconnect: (id: string, s: Session) => void;
      executeReconnect: (...args: unknown[]) => Promise<void>;
      shutdownService?: { isShuttingDown: () => boolean };
    };

    it('does not spawn a fresh engine while the process is draining', () => {
      jest.useFakeTimers();
      try {
        const i = lifecycle as unknown as ReconnectInternals;
        i.reconnectStates.set('sess-uuid-1', { attempts: 0, timer: null, maxAttempts: 5, baseDelay: 5000 });
        // Drain in progress: a disconnect during the shutdown window must NOT schedule a reconnect that
        // would launch a fresh Chromium racing onModuleDestroy's teardown.
        i.shutdownService = { isShuttingDown: () => true };
        const exec = jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);

        i.scheduleReconnect('sess-uuid-1', createMockSession());
        jest.advanceTimersByTime(120000);

        expect(exec).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
        expect(i.reconnectStates.get('sess-uuid-1')!.attempts).toBe(0); // no attempt consumed
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('schedules a reconnect normally when not shutting down', () => {
      jest.useFakeTimers();
      try {
        const i = lifecycle as unknown as ReconnectInternals;
        i.reconnectStates.set('sess-uuid-2', { attempts: 0, timer: null, maxAttempts: 5, baseDelay: 5000 });
        i.shutdownService = { isShuttingDown: () => false };
        const exec = jest.spyOn(i, 'executeReconnect').mockResolvedValue(undefined);

        i.scheduleReconnect('sess-uuid-2', createMockSession());
        expect(i.reconnectStates.get('sess-uuid-2')!.attempts).toBe(1); // an attempt was scheduled
        jest.advanceTimersByTime(120000);
        expect(exec).toHaveBeenCalled();
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });
  });

  describe('liveness watchdog', () => {
    type WatchdogInternals = {
      engines: Map<string, unknown>;
      reconnectStates: Map<
        string,
        { attempts: number; timer: NodeJS.Timeout | null; maxAttempts: number; baseDelay: number }
      >;
      // The probe cadence and failure counting now live in SessionLivenessWatchdog; these tests
      // still drive them end-to-end through SessionService, so they reach the collaborator's state
      // rather than the service's own.
      watchdog: { failures: Map<string, number>; timer: NodeJS.Timeout | null };
      scheduleReconnect: (id: string, session: Session) => void;
    };
    const internals = (): WatchdogInternals => lifecycle as unknown as WatchdogInternals;
    const livenessFailures = (): Map<string, number> => internals().watchdog.failures;

    // Auto-start is OFF in these tests — the watchdog must start regardless.
    const originalFlag = process.env.AUTO_START_SESSIONS;
    beforeEach(() => {
      delete process.env.AUTO_START_SESSIONS;
    });
    afterEach(() => {
      if (originalFlag === undefined) delete process.env.AUTO_START_SESSIONS;
      else process.env.AUTO_START_SESSIONS = originalFlag;
    });

    const seedReadySession = (engine: unknown): void => {
      internals().engines.set('sess-uuid-1', engine);
      internals().reconnectStates.set('sess-uuid-1', {
        attempts: 0,
        timer: null,
        maxAttempts: Number.POSITIVE_INFINITY,
        baseDelay: 5000,
      });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
    };

    it('treats a READY engine failing the probe twice in a row as a disconnect (webhook + WS + DISCONNECTED + reconnect)', async () => {
      jest.useFakeTimers();
      try {
        const engine = {
          getStatus: jest.fn().mockReturnValue(EngineStatus.READY),
          probeLiveness: jest.fn().mockResolvedValue(false),
        };
        seedReadySession(engine);
        const scheduleSpy = jest.spyOn(internals(), 'scheduleReconnect');

        service.onApplicationBootstrap();

        // Tick 1: the first failure stays below the 2-consecutive-failures threshold — nothing happens.
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS);
        expect(scheduleSpy).not.toHaveBeenCalled();
        expect(repository.update).not.toHaveBeenCalledWith('sess-uuid-1', {
          status: SessionStatus.DISCONNECTED,
        });

        // Tick 2: the second CONSECUTIVE failure routes through the exact engine-disconnect path.
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS);
        expect(scheduleSpy).toHaveBeenCalledWith('sess-uuid-1', expect.objectContaining({ id: 'sess-uuid-1' }));
        expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.DISCONNECTED });
        expect(webhookService.dispatch).toHaveBeenCalledWith(
          'sess-uuid-1',
          'session.disconnected',
          expect.objectContaining({ reason: 'liveness probe failed (watchdog)' }),
        );
        expect(eventsGateway.emitSessionDisconnected).toHaveBeenCalledWith('sess-uuid-1', {
          reason: 'liveness probe failed (watchdog)',
        });
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('resets the failure counter after a successful probe (no disconnect from non-consecutive failures)', async () => {
      jest.useFakeTimers();
      try {
        const engine = {
          getStatus: jest.fn().mockReturnValue(EngineStatus.READY),
          // fail → succeed → fail: never two IN A ROW, so the session must survive all three ticks.
          probeLiveness: jest
            .fn()
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce(false),
        };
        seedReadySession(engine);
        const scheduleSpy = jest.spyOn(internals(), 'scheduleReconnect');

        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS * 3);

        expect(engine.probeLiveness).toHaveBeenCalledTimes(3);
        expect(scheduleSpy).not.toHaveBeenCalled();
        expect(webhookService.dispatch).not.toHaveBeenCalledWith(
          'sess-uuid-1',
          'session.disconnected',
          expect.anything(),
        );
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('skips engines that are not READY and engines that do not implement probeLiveness', async () => {
      jest.useFakeTimers();
      try {
        const notReady = {
          getStatus: jest.fn().mockReturnValue(EngineStatus.INITIALIZING),
          probeLiveness: jest.fn().mockResolvedValue(false),
        };
        // READY but no probe method: the watchdog must feature-detect and leave it to engine events.
        const noProbe = { getStatus: jest.fn().mockReturnValue(EngineStatus.READY) };
        internals().engines.set('sess-not-ready', notReady);
        internals().engines.set('sess-no-probe', noProbe);

        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS * 2);

        expect(notReady.probeLiveness).not.toHaveBeenCalled();
        expect(webhookService.dispatch).not.toHaveBeenCalledWith(
          expect.anything(),
          'session.disconnected',
          expect.anything(),
        );
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    // ACTION_REQUIRED is probed for observability, but the result must never drive the lifecycle: the
    // status says a human has to act, and reconnecting the session would silently clear it.
    it('probes an ACTION_REQUIRED engine but never acts on a failure', async () => {
      jest.useFakeTimers();
      try {
        const engine = {
          getStatus: jest.fn().mockReturnValue(EngineStatus.ACTION_REQUIRED),
          probeLiveness: jest.fn().mockResolvedValue(false),
        };
        seedReadySession(engine);
        const scheduleSpy = jest.spyOn(internals(), 'scheduleReconnect');

        service.onApplicationBootstrap();
        // Well past the 2-failure threshold that would disconnect a READY session.
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS * 4);

        // Probed — that is the point; the page dying while the operator is away is now visible.
        expect(engine.probeLiveness).toHaveBeenCalled();
        // …but nothing was acted on.
        expect(scheduleSpy).not.toHaveBeenCalled();
        expect(webhookService.dispatch).not.toHaveBeenCalledWith(
          expect.anything(),
          'session.disconnected',
          expect.anything(),
        );
        expect(repository.update).not.toHaveBeenCalledWith(
          'sess-uuid-1',
          expect.objectContaining({ status: SessionStatus.DISCONNECTED }),
        );
        // The count keeps rising so a later recovery can be distinguished from "never failed".
        expect(livenessFailures().get('sess-uuid-1')).toBeGreaterThan(SESSION_WATCHDOG_MAX_FAILURES);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    // A session can sit in ACTION_REQUIRED until someone gets to it. At one tick per minute an
    // unbounded warning would bury every other log line.
    it('warns once per unresponsive stretch while ACTION_REQUIRED, not once per tick', async () => {
      jest.useFakeTimers();
      try {
        const engine = {
          getStatus: jest.fn().mockReturnValue(EngineStatus.ACTION_REQUIRED),
          probeLiveness: jest.fn().mockResolvedValue(false),
        };
        seedReadySession(engine);
        // The observe-only warning is emitted by the watchdog collaborator, which carries its own
        // logger; the behaviour under test (one warning per stretch) is unchanged.
        const warnSpy = jest.spyOn(
          (internals().watchdog as unknown as { logger: { warn: (...a: unknown[]) => void } }).logger,
          'warn',
        );

        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS * 5);

        const observeWarnings = warnSpy.mock.calls.filter(
          ([, ctx]) => (ctx as { action?: string } | undefined)?.action === 'watchdog_probe_failed_observe_only',
        );
        expect(observeWarnings).toHaveLength(1);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('counts a hung probe (timeout) as a failure and clears it on the next successful probe', async () => {
      jest.useFakeTimers();
      try {
        const engine = {
          getStatus: jest.fn().mockReturnValue(EngineStatus.READY),
          probeLiveness: jest
            .fn()
            .mockImplementationOnce(() => new Promise<boolean>(() => undefined)) // hangs → probe timeout
            .mockResolvedValueOnce(true),
        };
        seedReadySession(engine);

        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS); // tick 1: probe hangs
        expect(livenessFailures().get('sess-uuid-1')).toBeUndefined(); // not counted yet
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_PROBE_TIMEOUT_MS); // 15s → timeout failure
        expect(livenessFailures().get('sess-uuid-1')).toBe(1);

        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS); // tick 2: success
        expect(livenessFailures().get('sess-uuid-1')).toBeUndefined(); // counter reset
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    it('clears the watchdog timer in onModuleDestroy (idempotent, no open handle)', async () => {
      jest.useFakeTimers();
      try {
        service.onApplicationBootstrap();
        expect(internals().watchdog.timer).not.toBeNull();
        expect(jest.getTimerCount()).toBe(1); // the interval itself

        await service.onModuleDestroy();
        expect(internals().watchdog.timer).toBeNull();
        expect(jest.getTimerCount()).toBe(0);

        await expect(service.onModuleDestroy()).resolves.toBeUndefined(); // safe to call twice
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });
  });

  describe('engine onError', () => {
    type EngineCallbacks = { onError?: (reason: string) => void; onReady?: (phone: string, name: string) => void };

    const startAndCapture = async (): Promise<EngineCallbacks> => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      let captured: EngineCallbacks = {};
      mockEngine.initialize.mockImplementation((cb: EngineCallbacks) => {
        captured = cb;
        return Promise.resolve();
      });
      await service.start('sess-uuid-1');
      return captured;
    };

    it('marks the session FAILED and runs the session:error hook on a terminal engine error', async () => {
      const callbacks = await startAndCapture();

      callbacks.onError?.('Failed to launch the browser process: spawn ENOENT');

      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.FAILED });
      expect(hookManager.execute).toHaveBeenCalledWith(
        'session:error',
        expect.objectContaining({ reason: 'Failed to launch the browser process: spawn ENOENT' }),
        expect.objectContaining({ sessionId: 'sess-uuid-1' }),
      );
    });

    it('surfaces the failure reason via lastError when the session is FAILED', async () => {
      const callbacks = await startAndCapture();
      callbacks.onError?.('chromium missing');

      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.FAILED }));
      const result = await service.findOne('sess-uuid-1');

      expect(result.lastError).toBe('chromium missing');
    });

    it('clears the stored failure reason when the session is deleted (no in-memory leak)', async () => {
      const callbacks = await startAndCapture();
      callbacks.onError?.('chromium missing');

      const sessionErrors = (service as unknown as { sessionErrors: Map<string, string> }).sessionErrors;
      expect(sessionErrors.get('sess-uuid-1')).toBeDefined(); // precondition: the FAILED reason is recorded

      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.FAILED }));
      await service.delete('sess-uuid-1');

      // Without cleanup, the entry would linger forever keyed by a deleted UUID (unbounded growth).
      expect(sessionErrors.get('sess-uuid-1')).toBeUndefined();
    });

    it('does not surface lastError once the session has recovered', async () => {
      const callbacks = await startAndCapture();
      callbacks.onError?.('transient failure');
      // Engine later becomes ready, which clears the stored reason.
      callbacks.onReady?.('628123', 'Tester');

      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.READY }));
      const result = await service.findOne('sess-uuid-1');

      expect(result.lastError).toBeUndefined();
    });

    it('cancels a pending reconnect timer when the engine then errors terminally', async () => {
      const callbacks = await startAndCapture();
      jest.useFakeTimers();
      try {
        const i = lifecycle as unknown as { scheduleReconnect: (id: string, s: Session) => void };
        // A prior onDisconnected scheduled a reconnect…
        i.scheduleReconnect('sess-uuid-1', createMockSession());
        expect(jest.getTimerCount()).toBe(1);

        // …then a terminal failure arrives. It must cancel the pending reconnect so the timer
        // can't resurrect a session the operator has to manually restart.
        callbacks.onError?.('fatal browser crash');
        // onError also evicts the engine; teardownEngineSafely schedules a transient timeout that is
        // cleared once forceDestroy settles. Flush microtasks so only the reconnect-cancellation (the
        // property under test) remains — the resurrection timer must be gone.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });
  });

  // ── engine ACTION_REQUIRED wiring (#982) ──────────────────────────

  describe('engine ACTION_REQUIRED', () => {
    const startAndCapture = async (): Promise<EngineEventCallbacks> => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const calls = mockEngine.initialize.mock.calls as [EngineEventCallbacks][];
      return calls[0][0];
    };

    it('maps EngineStatus.ACTION_REQUIRED to SessionStatus.ACTION_REQUIRED via onStateChanged', async () => {
      const callbacks = await startAndCapture();
      (repository.update as jest.Mock).mockClear();

      callbacks.onStateChanged?.(EngineStatus.ACTION_REQUIRED);

      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.ACTION_REQUIRED });
    });

    it('records the onActionRequired reason and runs the session:error hook', async () => {
      const callbacks = await startAndCapture();

      callbacks.onActionRequired?.('onboarding modal needs a manual dismissal');

      const sessionErrors = (service as unknown as { sessionErrors: Map<string, string> }).sessionErrors;
      expect(sessionErrors.get('sess-uuid-1')).toBe('onboarding modal needs a manual dismissal');
      expect(hookManager.execute).toHaveBeenCalledWith(
        'session:error',
        expect.objectContaining({ reason: 'onboarding modal needs a manual dismissal' }),
        expect.objectContaining({ sessionId: 'sess-uuid-1' }),
      );
    });

    it('surfaces the reason via lastError while the session is ACTION_REQUIRED', async () => {
      const callbacks = await startAndCapture();
      callbacks.onActionRequired?.('onboarding modal needs a manual dismissal');

      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.ACTION_REQUIRED }));
      const result = await service.findOne('sess-uuid-1');

      expect(result.lastError).toBe('onboarding modal needs a manual dismissal');
    });
  });

  // A row whose owning node never came back: the boot reset cannot touch it (it is fenced to what
  // this node may claim, and a foreign claim on an unexpired lease is not claimable), so without this
  // it reports READY for an engine no process runs.
  describe('markLapsedDisconnected', () => {
    const GONE_BEFORE = new Date('2026-01-01T00:00:00.000Z');
    const stranded = (over: Partial<Session> = {}): Session =>
      ({
        id: 'stranded-1',
        name: 'stranded',
        status: SessionStatus.READY,
        nodeId: 'dead-node',
        leaseExpiresAt: new Date('2025-12-31T23:00:00.000Z'),
        ...over,
      }) as Session;

    beforeEach(() => {
      (repository.update as jest.Mock).mockClear();
      (webhookService.dispatch as jest.Mock).mockClear();
    });

    it('writes under the predicate it read on, never by id alone', async () => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      const marked = await service.markLapsedDisconnected([stranded()], GONE_BEFORE);

      expect(marked).toEqual(['stranded-1']);
      const [where, patch] = (repository.update as jest.Mock).mock.calls[0] as [
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      // A claim rewrites nodeId, so a row a peer took between the read and this write matches nothing.
      expect(where).toMatchObject({ id: 'stranded-1', nodeId: 'dead-node', status: SessionStatus.READY });
      expect(where.leaseExpiresAt).toBeDefined();
      expect(patch).toEqual({ status: SessionStatus.DISCONNECTED });
    });

    it('announces the correction so the dashboard and webhooks see it', async () => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.markLapsedDisconnected([stranded()], GONE_BEFORE);

      expect(webhookService.dispatch).toHaveBeenCalledWith('stranded-1', 'session.status', {
        sessionId: 'stranded-1',
        status: SessionStatus.DISCONNECTED,
      });
    });

    it('stays silent when the row was claimed between the read and the write', async () => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 0 });

      const marked = await service.markLapsedDisconnected([stranded()], GONE_BEFORE);

      expect(marked).toEqual([]);
      expect(webhookService.dispatch).not.toHaveBeenCalledWith('stranded-1', 'session.status', expect.anything());
    });

    it('leaves a holder that lapsed only recently alone: a live peer re-extends its lease', async () => {
      const recent = stranded({ leaseExpiresAt: new Date('2026-01-01T00:00:30.000Z') });

      const marked = await service.markLapsedDisconnected([recent], GONE_BEFORE);

      expect(marked).toEqual([]);
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('leaves FAILED and DISCONNECTED rows alone: one needs a human, the other is already right', async () => {
      const rows = [
        stranded({ id: 'f', status: SessionStatus.FAILED }),
        stranded({ id: 'd', status: SessionStatus.DISCONNECTED }),
      ];

      const marked = await service.markLapsedDisconnected(rows, GONE_BEFORE);

      expect(marked).toEqual([]);
      expect(repository.update).not.toHaveBeenCalled();
    });

    // A correction must never change what the takeover sweep adopts. It adopts every other corrected
    // status anyway, and never adopts a row without a phone, so a QR_READY row is corrected only while
    // it has none: the sweep does adopt a DISCONNECTED row with a phone, and rewriting one of those
    // would launch an engine that only renders a QR nobody asked for.
    it('corrects every running status the takeover sweep adopts, and QR_READY only without a phone', async () => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const rows = [
        ...[
          SessionStatus.READY,
          SessionStatus.INITIALIZING,
          SessionStatus.AUTHENTICATING,
          SessionStatus.ACTION_REQUIRED,
        ].map(status => stranded({ id: status, status, phone: '628123' })),
        stranded({ id: 'qr-unlinked', status: SessionStatus.QR_READY, phone: null }),
        stranded({ id: 'qr-linked', status: SessionStatus.QR_READY, phone: '628123' }),
      ];

      const marked = await service.markLapsedDisconnected(rows, GONE_BEFORE);

      expect(marked).toEqual([
        SessionStatus.READY,
        SessionStatus.INITIALIZING,
        SessionStatus.AUTHENTICATING,
        SessionStatus.ACTION_REQUIRED,
        'qr-unlinked',
      ]);
    });

    it('a failed write on one row does not stop the rows after it', async () => {
      (repository.update as jest.Mock)
        .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))
        .mockResolvedValueOnce({ affected: 1 });

      const marked = await service.markLapsedDisconnected(
        [stranded({ id: 'boom' }), stranded({ id: 'fine' })],
        GONE_BEFORE,
      );

      expect(marked).toEqual(['fine']);
    });

    // This process never hosts the engine, so its de-dup map never sees the READY another node
    // announced in between, and still holds the DISCONNECTED from its own first correction.
    it('announces a second correction of the same session after another node ran it in between', async () => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.markLapsedDisconnected([stranded({ nodeId: 'node-c' })], GONE_BEFORE);
      // node-d claims the row, reaches READY and vanishes too; none of that happens on this process.
      await service.markLapsedDisconnected([stranded({ nodeId: 'node-d' })], GONE_BEFORE);

      const disconnected = { sessionId: 'stranded-1', status: SessionStatus.DISCONNECTED };
      expect(webhookService.dispatch).toHaveBeenCalledTimes(2);
      expect(webhookService.dispatch).toHaveBeenNthCalledWith(2, 'stranded-1', 'session.status', disconnected);
      expect(eventsGateway.emitSessionStatus).toHaveBeenCalledTimes(2);
    });

    // The mocks above show what the predicate asks for; whether it filters is SQL. A snapshot read
    // before a renewal lands is the race the predicate exists for: the write has to refuse a row whose
    // lease moved on, even though the snapshot still says that lease is long gone.
    describe('against a real database', () => {
      const TTL_MS = 60_000;
      let db: DataSource;
      let sessions: Repository<Session>;

      beforeAll(async () => {
        db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Session], synchronize: true });
        await db.initialize();
        sessions = db.getRepository(Session);
      });

      afterAll(async () => {
        await db.destroy();
      });

      beforeEach(() => {
        (repository.update as jest.Mock).mockImplementation((...args: Parameters<Repository<Session>['update']>) =>
          sessions.update(...args),
        );
      });

      afterEach(async () => {
        await sessions.clear();
      });

      it('writes only a row whose lease is still more than two TTLs past expiry when the write lands', async () => {
        const now = Date.now();
        const seed = (name: string): Promise<Session> =>
          sessions.save(
            sessions.create({
              name,
              status: SessionStatus.READY,
              config: {},
              nodeId: 'dead-node',
              leaseExpiresAt: new Date(now - 3 * TTL_MS),
            }),
          );
        const renewed = await seed('renewed');
        const lapsedOnce = await seed('lapsed-once');
        const gone = await seed('gone');
        const snapshot = await sessions.find();

        // Between the read and the write, one holder renews and another has lapsed only once since.
        await sessions.update({ id: renewed.id }, { leaseExpiresAt: new Date(now + TTL_MS) });
        await sessions.update({ id: lapsedOnce.id }, { leaseExpiresAt: new Date(now - TTL_MS) });

        const marked = await service.markLapsedDisconnected(snapshot, new Date(now - 2 * TTL_MS));

        expect(marked).toEqual([gone.id]);
        const statusOf = async (id: string): Promise<SessionStatus> => (await sessions.findOneByOrFail({ id })).status;
        expect(await statusOf(renewed.id)).toBe(SessionStatus.READY);
        expect(await statusOf(lapsedOnce.id)).toBe(SessionStatus.READY);
        expect(await statusOf(gone.id)).toBe(SessionStatus.DISCONNECTED);
      });

      // The phone is read in the same snapshot, so it can be stale by the time the write lands: a
      // pairing that completes in between must not be rewritten into a DISCONNECTED row with a phone,
      // which is exactly what the sweep adopts.
      it('writes a QR_READY row only while it still has no phone when the write lands', async () => {
        const now = Date.now();
        const seed = (name: string, status: SessionStatus, phone: string | null): Promise<Session> =>
          sessions.save(
            sessions.create({
              name,
              status,
              phone,
              config: {},
              nodeId: 'dead-node',
              leaseExpiresAt: new Date(now - 3 * TTL_MS),
            }),
          );
        const pairing = await seed('pairing', SessionStatus.QR_READY, null);
        const pairedMeanwhile = await seed('paired-meanwhile', SessionStatus.QR_READY, null);
        const relinking = await seed('relinking', SessionStatus.QR_READY, '628123');
        const linked = await seed('linked', SessionStatus.READY, '628456');
        const snapshot = await sessions.find();

        await sessions.update({ id: pairedMeanwhile.id }, { phone: '628789' });

        const marked = await service.markLapsedDisconnected(snapshot, new Date(now - 2 * TTL_MS));

        expect([...marked].sort()).toEqual([pairing.id, linked.id].sort());
        const statusOf = async (id: string): Promise<SessionStatus> => (await sessions.findOneByOrFail({ id })).status;
        expect(await statusOf(pairing.id)).toBe(SessionStatus.DISCONNECTED);
        expect(await statusOf(pairedMeanwhile.id)).toBe(SessionStatus.QR_READY);
        expect(await statusOf(relinking.id)).toBe(SessionStatus.QR_READY);
        expect(await statusOf(linked.id)).toBe(SessionStatus.DISCONNECTED);
      });
    });
  });

  // An engine that retries a dropped connection ON ITS OWN never reaches the service-level reconnect
  // loop, so before this wiring a Baileys session could sit at INITIALIZING for hours with no
  // webhook, no lastError and a flat reconnect counter. #1546 was reported with an empty logs box for
  // exactly that reason.
  describe('engine-internal reconnect reporting', () => {
    const startAndCapture = async (): Promise<EngineEventCallbacks> => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const calls = mockEngine.initialize.mock.calls as [EngineEventCallbacks][];
      return calls[0][0];
    };

    const loopDispatches = (): unknown[][] =>
      ((webhookService.dispatch as jest.Mock).mock.calls as unknown[][]).filter(c => c[1] === 'session.reconnect_loop');

    it('stays quiet below the alert threshold: a blip is not an outage', async () => {
      const callbacks = await startAndCapture();
      (webhookService.dispatch as jest.Mock).mockClear();

      for (let attempt = 1; attempt <= 4; attempt++) callbacks.onReconnecting?.(attempt, 1_000);

      expect(loopDispatches()).toHaveLength(0);
      const sessionErrors = (service as unknown as { sessionErrors: Map<string, string> }).sessionErrors;
      expect(sessionErrors.get('sess-uuid-1')).toBeUndefined();
    });

    it('alerts on every fifth attempt, with the attempt number and the next delay', async () => {
      const callbacks = await startAndCapture();
      (webhookService.dispatch as jest.Mock).mockClear();

      for (let attempt = 1; attempt <= 10; attempt++) callbacks.onReconnecting?.(attempt, 60_000);

      const dispatches = loopDispatches();
      expect(dispatches).toHaveLength(2);
      expect(dispatches[0][2]).toEqual({ sessionId: 'sess-uuid-1', attempts: 5, nextDelayMs: 60_000 });
      expect(dispatches[1][2]).toEqual({ sessionId: 'sess-uuid-1', attempts: 10, nextDelayMs: 60_000 });
    });

    it('records the loop on lastError, so GET /sessions/:id says why it is stuck at initializing', async () => {
      const callbacks = await startAndCapture();

      for (let attempt = 1; attempt <= 5; attempt++) callbacks.onReconnecting?.(attempt, 60_000);

      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.INITIALIZING }));
      const result = await service.findOne('sess-uuid-1');

      expect(result.lastError).toMatch(/^Reconnecting after a dropped connection \(attempt 5, down for /);
    });

    // The attempt count says a session is stuck, not where. The engine reports how far the connection that
    // closed last had got, and the sentence naming it is what an operator without the logs gets to read.
    it.each([
      ['connecting', 'The last connection closed before it reached WhatsApp.'],
      ['registration', 'The last connection closed while the session waited to be linked.'],
      ['linked', 'The last connection closed right after the link was accepted.'],
      ['login_unconfirmed', 'The last connection closed before WhatsApp confirmed the login.'],
      ['login_confirmed', 'The last connection closed after WhatsApp confirmed the login, before the session opened.'],
      ['open', 'The last connection had opened before it closed.'],
    ] as const)('adds where the last connection closed to lastError: %s', async (stage, sentence) => {
      const callbacks = await startAndCapture();
      const sessionErrors = (service as unknown as { sessionErrors: SessionErrorStore }).sessionErrors;
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      try {
        for (let attempt = 1; attempt <= 5; attempt++) {
          callbacks.onReconnecting?.(attempt, 60_000, { stage, statusCode: 428, aliveMs: 30_000 });
        }
      } finally {
        now.mockRestore();
      }

      expect(sessionErrors.get('sess-uuid-1')).toBe(
        `Reconnecting after a dropped connection (attempt 5, down for 0s). ${sentence}`,
      );
    });

    it('names the stage and the close code on the loop warning, and neither when the engine gave none', async () => {
      const callbacks = await startAndCapture();
      const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
      const loopWarnings = (): Array<Record<string, unknown>> =>
        (warn.mock.calls as Array<[string, Record<string, unknown> | undefined]>)
          .filter(call => call[1]?.action === 'reconnect_loop')
          .map(call => call[1] as Record<string, unknown>);
      try {
        for (let attempt = 1; attempt <= 5; attempt++) {
          callbacks.onReconnecting?.(attempt, 60_000, { stage: 'login_unconfirmed', statusCode: 428, aliveMs: 30_000 });
        }
        for (let attempt = 6; attempt <= 10; attempt++) callbacks.onReconnecting?.(attempt, 60_000);

        const [withContext, without] = loopWarnings();
        expect(withContext).toMatchObject({ attempts: 5, stage: 'login_unconfirmed', statusCode: 428 });
        expect(without).toMatchObject({ attempts: 10 });
        expect(without).not.toHaveProperty('stage');
        expect(without).not.toHaveProperty('statusCode');
      } finally {
        warn.mockRestore();
      }
    });

    it('keeps lastError current on every attempt past the fifth, while the alert stays on its cadence', async () => {
      const callbacks = await startAndCapture();
      (webhookService.dispatch as jest.Mock).mockClear();
      const sessionErrors = (service as unknown as { sessionErrors: SessionErrorStore }).sessionErrors;
      const start = Date.now();
      const now = jest.spyOn(Date, 'now');
      try {
        for (let attempt = 1; attempt <= 9; attempt++) {
          now.mockReturnValue(start + (attempt - 1) * 60_000); // one minute between attempts
          callbacks.onReconnecting?.(attempt, 60_000);
          if (attempt >= 6) {
            expect(sessionErrors.get('sess-uuid-1')).toBe(
              `Reconnecting after a dropped connection (attempt ${attempt}, down for ${attempt - 1}m).`,
            );
          }
        }
      } finally {
        now.mockRestore();
      }

      expect(loopDispatches()).toHaveLength(1);
    });

    // A QR is WhatsApp answering, so the outage is over. Left in place, the old text would come back
    // at every INITIALIZING gap between QR windows of a session that is only waiting to be paired.
    it('clears the reconnect lastError once a QR arrives', async () => {
      const callbacks = await startAndCapture();

      for (let attempt = 1; attempt <= 5; attempt++) callbacks.onReconnecting?.(attempt, 60_000);
      callbacks.onQRCode?.('qr-data');

      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.INITIALIZING }));
      const result = await service.findOne('sess-uuid-1');

      expect(result.lastError).toBeUndefined();
    });

    it('a QR leaves any other lastError alone', async () => {
      const callbacks = await startAndCapture();
      const sessionErrors = (service as unknown as { sessionErrors: SessionErrorStore }).sessionErrors;

      callbacks.onActionRequired?.('Dismiss the onboarding dialog on the phone');
      callbacks.onQRCode?.('qr-data');

      expect(sessionErrors.get('sess-uuid-1')).toBe('Dismiss the onboarding dialog on the phone');
    });

    it('never fires onDisconnected: the session is still linked and the engine owns the retry', async () => {
      const callbacks = await startAndCapture();
      (repository.update as jest.Mock).mockClear();

      for (let attempt = 1; attempt <= 5; attempt++) callbacks.onReconnecting?.(attempt, 60_000);

      const statusWrites = ((repository.update as jest.Mock).mock.calls as unknown[][]).filter(
        c => (c[1] as { status?: SessionStatus }).status === SessionStatus.DISCONNECTED,
      );
      expect(statusWrites).toHaveLength(0);
    });

    // A replaced engine whose own backoff is still running must not report on the replacement.
    it('ignores reports from an engine that is no longer the live one', async () => {
      const callbacks = await startAndCapture();
      (webhookService.dispatch as jest.Mock).mockClear();
      const engines = (service as unknown as { engines: EngineRegistry }).engines;
      engines.set('sess-uuid-1', { ...mockEngine } as never);
      const attemptsBefore = getSessionReconnectAttemptsTotal();

      for (let attempt = 1; attempt <= 5; attempt++) callbacks.onReconnecting?.(attempt, 60_000);

      const sessionErrors = (service as unknown as { sessionErrors: SessionErrorStore }).sessionErrors;
      expect(sessionErrors.get('sess-uuid-1')).toBeUndefined();
      expect(loopDispatches()).toHaveLength(0);
      expect(getSessionReconnectAttemptsTotal()).toBe(attemptsBefore);
    });

    // The counters are module-global, so the assertions are deltas.
    it('counts every attempt and one loop alert per fifth attempt', async () => {
      const callbacks = await startAndCapture();
      const attemptsBefore = getSessionReconnectAttemptsTotal();
      const alertsBefore = getSessionReconnectLoopAlertsTotal();

      for (let attempt = 1; attempt <= 5; attempt++) callbacks.onReconnecting?.(attempt, 60_000);

      expect(getSessionReconnectAttemptsTotal() - attemptsBefore).toBe(5);
      expect(getSessionReconnectLoopAlertsTotal() - alertsBefore).toBe(1);
    });

    // One engine can live through several episodes; each one's downtime starts at its own attempt 1.
    it('measures the downtime of the current episode, not since an earlier one', async () => {
      const callbacks = await startAndCapture();
      const sessionErrors = (service as unknown as { sessionErrors: SessionErrorStore }).sessionErrors;
      const start = Date.now();
      const now = jest.spyOn(Date, 'now');
      try {
        for (let attempt = 1; attempt <= 5; attempt++) {
          now.mockReturnValue(start + (attempt - 1) * 60_000);
          callbacks.onReconnecting?.(attempt, 60_000);
        }
        const secondEpisode = start + 60 * 60_000;
        for (let attempt = 1; attempt <= 5; attempt++) {
          now.mockReturnValue(secondEpisode + (attempt - 1) * 20_000);
          callbacks.onReconnecting?.(attempt, 20_000);
        }
      } finally {
        now.mockRestore();
      }

      expect(sessionErrors.get('sess-uuid-1')).toBe(
        'Reconnecting after a dropped connection (attempt 5, down for 80s).',
      );
    });

    // Baileys keeps its attempt counter across a READY that lasted under five minutes, so the next
    // drop can arrive as attempt 5. The time the session spent READY is not downtime.
    it('measures the downtime from the first drop after the last READY when the attempt count carries across it', async () => {
      const callbacks = await startAndCapture();
      const sessionErrors = (service as unknown as { sessionErrors: SessionErrorStore }).sessionErrors;
      const start = Date.now();
      const now = jest.spyOn(Date, 'now');
      try {
        for (let attempt = 1; attempt <= 4; attempt++) {
          now.mockReturnValue(start + (attempt - 1) * 5_000);
          callbacks.onReconnecting?.(attempt, 8_000);
        }
        now.mockReturnValue(start + 20_000);
        callbacks.onReady?.('628123', 'Tester');
        now.mockReturnValue(start + 4 * 60_000);
        callbacks.onReconnecting?.(5, 16_000);
        now.mockReturnValue(start + 4 * 60_000 + 16_000);
        callbacks.onReconnecting?.(6, 32_000);
      } finally {
        now.mockRestore();
      }

      expect(sessionErrors.get('sess-uuid-1')).toBe(
        'Reconnecting after a dropped connection (attempt 6, down for 16s).',
      );
    });
  });

  // A restriction is WhatsApp judging the account, not a fault on our side, so it has its own
  // channel: a webhook, a field on the session, and a gauge — never a status change. Both engines
  // repeat themselves (whatsapp-web.js on every reconnect attempt, the Baileys probe on every
  // connect), so the dedupe is the load-bearing part of this wiring.
  describe('engine account restriction', () => {
    const timelock = { kind: 'reachout_timelock' as const, code: 'BIZ_QUALITY' };

    const startAndCapture = async (): Promise<EngineEventCallbacks> => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const calls = mockEngine.initialize.mock.calls as [EngineEventCallbacks][];
      return calls[0][0];
    };

    // The store that serves this to the API is in memory, so the audit row is the only durable
    // record of when the account was restricted — which is exactly the question asked afterwards.
    it('writes a durable audit record when a restriction is detected, and when it ends', async () => {
      const callbacks = await startAndCapture();

      callbacks.onAccountRestriction?.(timelock);
      const [restrictedAction, restrictedContext] = auditCall(auditService.logWarn);
      expect(restrictedAction).toBe('session_restricted');
      expect(restrictedContext.sessionId).toBe('sess-uuid-1');
      expect(restrictedContext.metadata).toMatchObject({ kind: 'reachout_timelock', code: 'BIZ_QUALITY' });

      callbacks.onAccountRestriction?.(null);
      const [liftedAction, liftedContext] = auditCall(auditService.logInfo);
      expect(liftedAction).toBe('session_restriction_lifted');
      expect(liftedContext.sessionId).toBe('sess-uuid-1');
      expect(liftedContext.metadata).toMatchObject({ kind: 'reachout_timelock' });
    });

    // Repeat reports are the normal case on both engines, and an audit row per reconnect attempt
    // would bury the one that matters.
    it('does not re-audit an unchanged restriction', async () => {
      const callbacks = await startAndCapture();
      callbacks.onAccountRestriction?.(timelock);
      auditService.logWarn.mockClear();

      callbacks.onAccountRestriction?.(timelock);
      callbacks.onAccountRestriction?.(timelock);

      expect(auditService.logWarn).not.toHaveBeenCalled();
    });

    it('announces a newly-detected restriction to webhook subscribers', async () => {
      const callbacks = await startAndCapture();
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onAccountRestriction?.({ ...timelock, expiresAt: Date.UTC(2026, 7, 4, 9) });

      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'session.restriction', {
        sessionId: 'sess-uuid-1',
        active: true,
        kind: 'reachout_timelock',
        code: 'BIZ_QUALITY',
        expiresAt: '2026-08-04T09:00:00.000Z',
      });
    });

    it('stays silent when the same restriction is reported again', async () => {
      const callbacks = await startAndCapture();
      callbacks.onAccountRestriction?.(timelock);
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onAccountRestriction?.(timelock);
      callbacks.onAccountRestriction?.(timelock);

      expect(webhookService.dispatch).not.toHaveBeenCalled();
    });

    // A restriction can arrive with no status transition at all (the Baileys reachout timelock
    // rides a connect probe), so without a live push the dashboard badge only appeared on reload.
    it('pushes the restriction and its lift to socket subscribers', async () => {
      const callbacks = await startAndCapture();

      callbacks.onAccountRestriction?.({ ...timelock, expiresAt: Date.UTC(2026, 7, 4, 9) });
      expect(eventsGateway.emitSessionRestriction).toHaveBeenCalledWith('sess-uuid-1', {
        active: true,
        kind: 'reachout_timelock',
        code: 'BIZ_QUALITY',
        expiresAt: '2026-08-04T09:00:00.000Z',
      });

      callbacks.onAccountRestriction?.(null);
      expect(eventsGateway.emitSessionRestriction).toHaveBeenCalledWith('sess-uuid-1', {
        active: false,
        kind: 'reachout_timelock',
        code: 'BIZ_QUALITY',
        expiresAt: null,
      });
    });

    it('announces again when the cause changes', async () => {
      const callbacks = await startAndCapture();
      callbacks.onAccountRestriction?.(timelock);
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onAccountRestriction?.({ ...timelock, code: 'WEB_COMPANION_ONLY' });

      expect(webhookService.dispatch).toHaveBeenCalledWith(
        'sess-uuid-1',
        'session.restriction',
        expect.objectContaining({ active: true, code: 'WEB_COMPANION_ONLY' }),
      );
    });

    it('announces a lift, carrying the cause that ended', async () => {
      const callbacks = await startAndCapture();
      callbacks.onAccountRestriction?.(timelock);
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onAccountRestriction?.(null);

      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'session.restriction', {
        sessionId: 'sess-uuid-1',
        active: false,
        kind: 'reachout_timelock',
        code: 'BIZ_QUALITY',
        expiresAt: null,
      });
    });

    // The Baileys probe reports "no restriction" on every single connect. Announcing a lift for a
    // session that was never restricted would make the event meaningless.
    it('stays silent when nothing was in force to lift', async () => {
      const callbacks = await startAndCapture();
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onAccountRestriction?.(null);

      expect(webhookService.dispatch).not.toHaveBeenCalled();
    });

    it('surfaces the restriction on the session read model', async () => {
      // A future expiry: one that has already passed reads as no restriction at all.
      const expiresAt = Date.now() + 60_000;
      const callbacks = await startAndCapture();
      callbacks.onAccountRestriction?.({ ...timelock, expiresAt });

      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.READY }));
      const result = await service.findOne('sess-uuid-1');

      expect(result.restriction).toEqual({ ...timelock, expiresAt });
    });

    // whatsapp-web.js never reports a block being lifted — it only stops refusing. Reaching READY is
    // the proof, since a connection-level block is exactly what prevents it.
    it('treats reaching READY as proof a connection-level block has ended', async () => {
      const callbacks = await startAndCapture();
      callbacks.onAccountRestriction?.({ kind: 'tos_block', code: 'TOS_BLOCK' });
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onReady?.('628123', 'Tester');

      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'session.restriction', {
        sessionId: 'sess-uuid-1',
        active: false,
        kind: 'tos_block',
        code: 'TOS_BLOCK',
        expiresAt: null,
      });
    });

    // …but a timelock leaves the account connected, so READY proves nothing about it. Clearing it
    // here would drop a restriction that is still in force and still blocking new conversations.
    it('keeps a reachout timelock across a READY, which does not disprove it', async () => {
      const callbacks = await startAndCapture();
      callbacks.onAccountRestriction?.(timelock);
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onReady?.('628123', 'Tester');

      expect(webhookService.dispatch).not.toHaveBeenCalledWith(
        'sess-uuid-1',
        'session.restriction',
        expect.objectContaining({ active: false }),
      );
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.READY }));
      expect((await service.findOne('sess-uuid-1')).restriction).toEqual(timelock);
    });

    // WhatsApp asking for a passkey reaches the session while it still shows its QR, and no status change
    // comes with it: the restriction is the only channel that tells the API, the dashboard and a webhook
    // consumer. The engine reports it once per socket, so the dedupe keeps every later scan quiet.
    describe('a passkey requirement while linking', () => {
      const passkey = { kind: 'passkey_required' as const, code: 'passkey_prologue_request' };

      it('is announced once, served on the session while it waits at its QR, and not announced again', async () => {
        const callbacks = await startAndCapture();
        (webhookService.dispatch as jest.Mock).mockClear();

        callbacks.onAccountRestriction?.(passkey);
        callbacks.onAccountRestriction?.(passkey);

        const restrictionDispatches = ((webhookService.dispatch as jest.Mock).mock.calls as unknown[][]).filter(
          c => c[1] === 'session.restriction',
        );
        expect(restrictionDispatches).toEqual([
          [
            'sess-uuid-1',
            'session.restriction',
            {
              sessionId: 'sess-uuid-1',
              active: true,
              kind: 'passkey_required',
              code: 'passkey_prologue_request',
              expiresAt: null,
            },
          ],
        ]);
        expect(eventsGateway.emitSessionRestriction).toHaveBeenCalledTimes(1);
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.QR_READY }));
        expect((await service.findOne('sess-uuid-1')).restriction).toEqual(passkey);
      });

      it('is lifted, with the same webhook a lifted block gets, when a link finally completes', async () => {
        const callbacks = await startAndCapture();
        callbacks.onAccountRestriction?.(passkey);
        (webhookService.dispatch as jest.Mock).mockClear();

        callbacks.onReady?.('628123', 'Tester');

        expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'session.restriction', {
          sessionId: 'sess-uuid-1',
          active: false,
          kind: 'passkey_required',
          code: 'passkey_prologue_request',
          expiresAt: null,
        });
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.READY }));
        expect((await service.findOne('sess-uuid-1')).restriction).toBeNull();
      });

      it('moves no status: the session keeps showing the QR it is waiting on', async () => {
        const callbacks = await startAndCapture();
        (repository.update as jest.Mock).mockClear();

        callbacks.onAccountRestriction?.(passkey);

        expect(repository.update).not.toHaveBeenCalled();
      });
    });

    // Detection must not move the session's status: a timelocked account is still connected and
    // still serving every existing chat, and a status change would take the session out of service.
    it('does not touch the session status', async () => {
      const callbacks = await startAndCapture();
      (repository.update as jest.Mock).mockClear();

      callbacks.onAccountRestriction?.(timelock);

      expect(repository.update).not.toHaveBeenCalled();
    });
  });

  // Presence is the noisiest thing WhatsApp reports — an update per transition, repeated freely — so
  // the suppression is what keeps it from drowning every other event a consumer subscribes to.
  describe('engine presence updates', () => {
    const presence = (state: 'composing' | 'paused') => ({
      chatId: 'c@c.us',
      participants: [{ id: 'c@c.us', state }],
    });

    const startAndCapture = async (): Promise<EngineEventCallbacks> => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const calls = mockEngine.initialize.mock.calls as [EngineEventCallbacks][];
      return calls[0][0];
    };

    it('publishes a change to both the socket and webhook subscribers', async () => {
      const callbacks = await startAndCapture();
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onPresenceUpdate?.(presence('composing'));

      const payload = { sessionId: 'sess-uuid-1', ...presence('composing') };
      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'presence.update', payload);
      expect(eventsGateway.emitPresenceUpdate).toHaveBeenCalledWith('sess-uuid-1', payload);
    });

    it('publishes nothing when the reported state has not changed', async () => {
      const callbacks = await startAndCapture();
      callbacks.onPresenceUpdate?.(presence('composing'));
      (webhookService.dispatch as jest.Mock).mockClear();
      (eventsGateway.emitPresenceUpdate as jest.Mock).mockClear();

      callbacks.onPresenceUpdate?.(presence('composing'));
      callbacks.onPresenceUpdate?.(presence('composing'));

      expect(webhookService.dispatch).not.toHaveBeenCalled();
      expect(eventsGateway.emitPresenceUpdate).not.toHaveBeenCalled();
    });

    it('publishes again once the state actually changes', async () => {
      const callbacks = await startAndCapture();
      callbacks.onPresenceUpdate?.(presence('composing'));
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onPresenceUpdate?.(presence('paused'));

      expect(webhookService.dispatch).toHaveBeenCalledWith(
        'sess-uuid-1',
        'presence.update',
        expect.objectContaining({ participants: [{ id: 'c@c.us', state: 'paused' }] }),
      );
    });

    it('serves the last report back through the read model', async () => {
      const callbacks = await startAndCapture();
      callbacks.onPresenceUpdate?.(presence('composing'));

      await expect(service.getPresence('sess-uuid-1', 'c@c.us')).resolves.toMatchObject({
        chatId: 'c@c.us',
        participants: [{ id: 'c@c.us', state: 'composing' }],
      });
    });

    // Baileys subscribes a phone through the contact's lid once it knows one, and WhatsApp then reports
    // presence from that lid, so the report is stored under the lid and not under the id subscribed.
    describe('a read in another form of the reported chat', () => {
      const PHONE = '628111222333';
      const LID = '123456789012345';
      const report = (chatId: string) => ({ chatId, participants: [{ id: chatId, state: 'composing' as const }] });

      beforeEach(() => {
        (lidMappingStore.findLidsForPhone as jest.Mock).mockImplementation((phone: string) =>
          Promise.resolve(phone === PHONE ? [LID] : []),
        );
        (lidMappingStore.findPhoneForLid as jest.Mock).mockImplementation((lid: string) =>
          Promise.resolve(lid.startsWith(LID) ? PHONE : null),
        );
      });

      it('serves a report stored under the lid paired with the phone it is read by', async () => {
        const callbacks = await startAndCapture();
        callbacks.onPresenceUpdate?.(report(`${LID}@lid`));

        await expect(service.getPresence('sess-uuid-1', `${PHONE}@c.us`)).resolves.toMatchObject(report(`${LID}@lid`));
      });

      it('serves a report stored under the phone to a read by its lid', async () => {
        const callbacks = await startAndCapture();
        callbacks.onPresenceUpdate?.(report(`${PHONE}@c.us`));

        await expect(service.getPresence('sess-uuid-1', `${LID}@lid`)).resolves.toMatchObject(report(`${PHONE}@c.us`));
      });

      // The subscribe route accepts every spelling of an id, while reports are stored under the neutral one.
      it.each([`${PHONE}@s.whatsapp.net`, `${PHONE}:12@c.us`, `${PHONE}@C.US`])(
        'serves a read spelled %s',
        async id => {
          const callbacks = await startAndCapture();
          callbacks.onPresenceUpdate?.(report(`${PHONE}@c.us`));

          await expect(service.getPresence('sess-uuid-1', id)).resolves.toMatchObject(report(`${PHONE}@c.us`));
        },
      );

      it('serves the newest report when the phone and its lid both have one', async () => {
        const callbacks = await startAndCapture();
        callbacks.onPresenceUpdate?.(report(`${PHONE}@c.us`));
        await new Promise(resolve => setTimeout(resolve, 5));
        callbacks.onPresenceUpdate?.(report(`${LID}@lid`));

        await expect(service.getPresence('sess-uuid-1', `${PHONE}@c.us`)).resolves.toMatchObject({
          chatId: `${LID}@lid`,
        });
      });

      it('serves nothing for a lid that is not paired with the phone read', async () => {
        const callbacks = await startAndCapture();
        callbacks.onPresenceUpdate?.(report('999999999999999@lid'));

        await expect(service.getPresence('sess-uuid-1', `${PHONE}@c.us`)).resolves.toBeNull();
      });
    });

    // Subscribed but quiet is a normal state, not a missing resource.
    it('reports null for a chat nothing was reported for', async () => {
      await startAndCapture();

      await expect(service.getPresence('sess-uuid-1', 'silent@c.us')).resolves.toBeNull();
    });

    // Presence belongs to the connection: once no engine is registered, the last report is not current.
    it('reports null once the session is stopped', async () => {
      const callbacks = await startAndCapture();
      callbacks.onPresenceUpdate?.(presence('composing'));

      await service.stop('sess-uuid-1');

      await expect(service.getPresence('sess-uuid-1', 'c@c.us')).resolves.toBeNull();
    });

    it('reports null once a terminal engine failure evicted the engine', async () => {
      const callbacks = await startAndCapture();
      callbacks.onPresenceUpdate?.(presence('composing'));

      callbacks.onError?.(`${AUTH_FAILURE_REASON}: bad credentials`);

      await expect(service.getPresence('sess-uuid-1', 'c@c.us')).resolves.toBeNull();
    });
  });

  // Three events rather than one carrying an outcome field, so a consumer that only cares about
  // missed calls can subscribe to exactly that.
  describe('engine call outcomes', () => {
    const outcomeEvent = (outcome: 'accepted' | 'rejected' | 'missed') => ({
      callId: 'CALL-1',
      from: '628111@c.us',
      outcome,
      isVideo: false,
      isGroup: false,
      timestamp: 1700000000,
    });

    const startAndCapture = async (): Promise<EngineEventCallbacks> => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const calls = mockEngine.initialize.mock.calls as [EngineEventCallbacks][];
      return calls[0][0];
    };

    it.each([
      ['accepted', 'call.accepted', 'emitCallAccepted'],
      ['rejected', 'call.rejected', 'emitCallRejected'],
      ['missed', 'call.missed', 'emitCallMissed'],
    ])('publishes %s on its own event name', async (outcome, eventName, emitter) => {
      const callbacks = await startAndCapture();
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onCallOutcome?.(outcomeEvent(outcome as 'accepted'));

      const payload = { sessionId: 'sess-uuid-1', ...outcomeEvent(outcome as 'accepted') };
      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', eventName, payload);
      expect(eventsGateway[emitter as 'emitCallAccepted']).toHaveBeenCalledWith('sess-uuid-1', payload);
    });

    // An outcome must never be published as a fresh ring — that is the bug the adapter split guards,
    // and this pins the host half of it.
    it('never publishes an outcome as call.received', async () => {
      const callbacks = await startAndCapture();
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onCallOutcome?.(outcomeEvent('rejected'));

      expect(webhookService.dispatch).not.toHaveBeenCalledWith('sess-uuid-1', 'call.received', expect.anything());
    });
  });

  // ── engine-identity guard: stale-callback isolation ───────────────
  // A callback can fire after its engine was torn down (post-stop) or after a newer engine
  // replaced it for the same id (post-restart / reconnect). Such a stale callback must not
  // mutate the session that now belongs to a different (or no) engine.
  describe('stale engine callback isolation', () => {
    const enginesOf = () => (service as unknown as { engines: Map<string, unknown> }).engines;

    const startAndCapture = async (): Promise<EngineEventCallbacks> => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const calls = mockEngine.initialize.mock.calls as [EngineEventCallbacks][];
      return calls[0][0];
    };

    it('lets the live engine drive status (guard is a no-op for the active engine)', async () => {
      const callbacks = await startAndCapture();
      (repository.update as jest.Mock).mockClear();

      callbacks.onReady?.('628123', 'Tester');

      expect(repository.update).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({ status: SessionStatus.READY }),
      );
    });

    it('bridges session.authenticated to the socket when the live engine becomes ready', async () => {
      const callbacks = await startAndCapture();
      (eventsGateway.emitSessionAuthenticated as jest.Mock).mockClear();

      callbacks.onReady?.('628123', 'Tester');

      expect(eventsGateway.emitSessionAuthenticated).toHaveBeenCalledWith('sess-uuid-1', {
        phone: '628123',
        pushName: 'Tester',
      });
    });

    it('bridges session.disconnected (with reason) to the socket from the live engine', async () => {
      const callbacks = await startAndCapture();
      // The live onDisconnected handler schedules a reconnect timer after emitting; neutralize
      // it so the test leaves no pending timer (same pattern as the reconnect specs).
      jest
        .spyOn(lifecycle as unknown as { scheduleReconnect: (id: string, s: unknown) => void }, 'scheduleReconnect')
        .mockImplementation(() => {});
      (eventsGateway.emitSessionDisconnected as jest.Mock).mockClear();

      // handleEngineDisconnected re-reads the session row BEFORE publishing disconnect side effects
      // (so it can fence on engine identity across the await), so the emit lands only after the
      // findOne resolves — flush it.
      callbacks.onDisconnected?.('socket closed');
      await new Promise(resolve => setImmediate(resolve));

      expect(eventsGateway.emitSessionDisconnected).toHaveBeenCalledWith('sess-uuid-1', { reason: 'socket closed' });
    });

    // #1107: the reason reaches the log, the webhook, the socket and the plugin hook, and stops
    // there — the only DB write on this path is the status. So an operator reading the session
    // afterwards cannot tell a WhatsApp unlink from a network drop: both are `disconnected` with a
    // null `lastError`. An unlink is rare, is not reconnect noise, and has no other durable record,
    // which is the same test that already earns SESSION_RESTRICTED its audit row.
    const disconnectAndFlush = async (callbacks: EngineEventCallbacks, reason: string): Promise<void> => {
      callbacks.onDisconnected?.(reason);
      // The handler re-reads the session row before publishing, so the audit lands after the findOne.
      await new Promise(resolve => setImmediate(resolve));
    };

    // 'logged out' is the Baileys spelling: baileys-lifecycle reports a WhatsApp-originated
    // loggedOut (401) close through this same callback with that exact string, and it is the ONLY
    // reason that adapter ever passes here. Without it the audit row would exist for whatsapp-web.js
    // sessions and silently not for Baileys ones — the engine asymmetry this test exists to prevent.
    it.each(['LOGOUT', 'UNPAIRED', 'UNPAIRED_IDLE', 'logged out'])(
      'writes a durable audit record for a terminal unlink (%s)',
      async reason => {
        const callbacks = await startAndCapture();
        jest
          .spyOn(lifecycle as unknown as { scheduleReconnect: (id: string, s: unknown) => void }, 'scheduleReconnect')
          .mockImplementation(() => {});
        auditService.logWarn.mockClear();

        await disconnectAndFlush(callbacks, reason);

        // Assert the call before destructuring it: an absent call would otherwise surface as an
        // unreadable TypeError on the array pattern rather than as the missing audit row.
        expect(auditService.logWarn).toHaveBeenCalledTimes(1);
        const [action, context] = auditCall(auditService.logWarn);
        expect(action).toBe('session_disconnected');
        expect(context.sessionId).toBe('sess-uuid-1');
        expect(context.metadata).toMatchObject({ reason });
      },
    );

    // The reason this action was left unemitted until now: a flapping connection retries forever,
    // and a row per attempt would bury the one that matters. Filtering to the unlinks keeps that
    // objection answered — a storm is TIMEOUT/NAVIGATION, never LOGOUT.
    it.each(['TIMEOUT', 'NAVIGATION', 'socket closed'])('does not audit a transient drop (%s)', async reason => {
      const callbacks = await startAndCapture();
      jest
        .spyOn(lifecycle as unknown as { scheduleReconnect: (id: string, s: unknown) => void }, 'scheduleReconnect')
        .mockImplementation(() => {});
      auditService.logWarn.mockClear();

      await disconnectAndFlush(callbacks, reason);

      expect(auditService.logWarn).not.toHaveBeenCalled();
    });

    // A terminal unlink leaves credentials that can never reach READY again, so the row must leave
    // the boot auto-start query and the takeover sweep (both key on a non-null phone), exactly as
    // logout() already ensures. The in-process reconnect still shows one QR, and starts from the row
    // as the clear left it: the phone is the account binding, and the unlink ended it.
    it.each(['LOGOUT', 'UNPAIRED', 'UNPAIRED_IDLE', 'logged out'])(
      'clears phone on a terminal unlink (%s), for the row and for the reconnect it schedules',
      async reason => {
        const callbacks = await startAndCapture();
        const reconnectSpy = jest
          .spyOn(lifecycle as unknown as { scheduleReconnect: (id: string, s: unknown) => void }, 'scheduleReconnect')
          .mockImplementation(() => {});
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ phone: '628123' }));
        (repository.update as jest.Mock).mockClear();

        await disconnectAndFlush(callbacks, reason);

        expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { phone: null });
        const [, passedSession] = reconnectSpy.mock.calls[0] as [string, Session];
        expect(passedSession.phone).toBeNull();
      },
    );

    it.each(['TIMEOUT', 'NAVIGATION', 'socket closed'])(
      'does not clear phone on a transient drop (%s)',
      async reason => {
        const callbacks = await startAndCapture();
        jest
          .spyOn(lifecycle as unknown as { scheduleReconnect: (id: string, s: unknown) => void }, 'scheduleReconnect')
          .mockImplementation(() => {});
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ phone: '628123' }));
        (repository.update as jest.Mock).mockClear();

        await disconnectAndFlush(callbacks, reason);

        expect(repository.update).not.toHaveBeenCalledWith('sess-uuid-1', { phone: null });
      },
    );

    // The phone write is ownership-fenced: unlike the DISCONNECTED status, a wrongly nulled phone
    // does not self-heal until the owner's next READY, so a node whose lease lapsed must not write
    // it onto a row a peer now runs (the owner receives the same terminal reason and clears it).
    it('does not clear phone for a terminal unlink when this node no longer owns the session', async () => {
      const callbacks = await startAndCapture();
      jest
        .spyOn(lifecycle as unknown as { scheduleReconnect: (id: string, s: unknown) => void }, 'scheduleReconnect')
        .mockImplementation(() => {});
      Object.assign(lifecycle as unknown as Record<string, unknown>, { ownership: { owns: () => false } });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ phone: '628123' }));
      (repository.update as jest.Mock).mockClear();
      try {
        await disconnectAndFlush(callbacks, 'LOGOUT');
        expect(repository.update).not.toHaveBeenCalledWith('sess-uuid-1', { phone: null });
      } finally {
        Object.assign(lifecycle as unknown as Record<string, unknown>, { ownership: undefined });
      }
    });

    // A terminal unlink needs neither the row nor a live engine, so an engine superseded while the handler is
    // parked on its session reload still has its unlink audited, once, at the post-await fence, and the binding
    // cleared. Every effect that belongs to the live engine stays behind that fence: no DISCONNECTED write, no
    // reconnect.
    it('audits an unlink from an engine superseded during the async session reload without its live effects', async () => {
      const callbacks = await startAndCapture();
      const scheduleReconnect = jest
        .spyOn(lifecycle as unknown as { scheduleReconnect: (id: string, s: unknown) => void }, 'scheduleReconnect')
        .mockImplementation(() => {});
      let resolveReload!: (value: Session | null) => void;
      (repository.findOne as jest.Mock).mockImplementation(
        () =>
          new Promise<Session | null>(resolve => {
            resolveReload = resolve;
          }),
      );
      auditService.logWarn.mockClear();

      // Still the live owner here, so the handler proceeds past its entry fence and parks.
      const handled = Promise.resolve(callbacks.onDisconnected?.('LOGOUT'));
      enginesOf().set('sess-uuid-1', { marker: 'engine-B' });
      await Promise.resolve();
      await Promise.resolve();
      resolveReload(createMockSession({ status: SessionStatus.READY }));
      await handled;

      expect(auditService.logWarn).toHaveBeenCalledTimes(1);
      expect(auditService.logWarn).toHaveBeenCalledWith(AuditAction.SESSION_DISCONNECTED, expect.anything());
      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', { phone: null });
      expect(repository.update).not.toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.DISCONNECTED });
      expect(scheduleReconnect).not.toHaveBeenCalled();
    });

    it('ignores onReady from an engine that was torn down (post-stop window)', async () => {
      const callbacks = await startAndCapture();
      enginesOf().delete('sess-uuid-1'); // stop()/forceKill() removes the engine from the live map
      (repository.update as jest.Mock).mockClear();

      callbacks.onReady?.('628123', 'Tester');

      expect(repository.update).not.toHaveBeenCalled();
    });

    it('ignores onDisconnected from a superseded engine after restart (stale generation)', async () => {
      const callbacks = await startAndCapture(); // engine A captured
      enginesOf().set('sess-uuid-1', { marker: 'engine-B' }); // a newer engine now owns the id
      (repository.update as jest.Mock).mockClear();
      (webhookService.dispatch as jest.Mock).mockClear();
      (repository.findOne as jest.Mock).mockClear();

      callbacks.onDisconnected?.('socket closed');
      // Every side effect follows the handler's awaited reload; let it run before asserting.
      await new Promise(resolve => setImmediate(resolve));

      // Only the entry fences stop the reload itself; the post-reload fence is covered below.
      expect(repository.findOne).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalled();
    });

    it('does not schedule reconnect when the disconnecting engine is superseded during the async session reload', async () => {
      jest.useFakeTimers();
      try {
        const callbacks = await startAndCapture(); // engine A (mockEngine) registered + captured
        // The replacement engine the map will be swapped to while A's handler is awaiting its
        // session reload — its teardown must NEVER be triggered by A's stale reconnect timer.
        const engineB = { destroy: jest.fn(), forceDestroy: jest.fn() };

        // Control the handler's findOne so the supersession happens mid-await (the race window the
        // original code left open: side effects fired before the DB read, and the reconnect was
        // scheduled with no re-check that A was still the live owner).
        let resolveReload!: (value: Session | null) => void;
        const reloadRow = createMockSession({ status: SessionStatus.READY });
        (repository.findOne as jest.Mock).mockImplementation(
          () =>
            new Promise<Session | null>(resolve => {
              resolveReload = resolve;
            }),
        );

        const scheduleSpy = jest
          .spyOn(lifecycle as unknown as { scheduleReconnect: (id: string, s: unknown) => void }, 'scheduleReconnect')
          .mockImplementation(() => undefined);

        (eventsGateway.emitSessionDisconnected as jest.Mock).mockClear();
        (webhookService.dispatch as jest.Mock).mockClear();
        (repository.update as jest.Mock).mockClear();
        (hookManager.execute as jest.Mock).mockClear();

        // A (mockEngine) is still the live owner when the disconnect lands — the handler proceeds past entry.
        const handled = Promise.resolve(callbacks.onDisconnected?.('socket closed'));
        // While the handler awaits its findOne, the id is reassigned to engine B (a stop→start or
        // reconnect that replaced the engine mid-flight). A is now stale.
        enginesOf().set('sess-uuid-1', engineB);
        // Let the handler advance to (and park on) the findOne await before resolving it.
        await Promise.resolve();
        await Promise.resolve();
        resolveReload(reloadRow);
        await handled;

        // A stale owner must publish no side effects and must not change the persisted status.
        expect(eventsGateway.emitSessionDisconnected).not.toHaveBeenCalled();
        expect(webhookService.dispatch).not.toHaveBeenCalledWith(
          'sess-uuid-1',
          'session.disconnected',
          expect.anything(),
        );
        expect(repository.update).not.toHaveBeenCalledWith('sess-uuid-1', { status: SessionStatus.DISCONNECTED });
        expect(hookManager.execute).not.toHaveBeenCalledWith(
          'session:disconnected',
          expect.anything(),
          expect.anything(),
        );

        // And it must not schedule a reconnect (whose timer would later destroy the replacement engine B).
        expect(scheduleSpy).not.toHaveBeenCalled();

        // Advance the reconnect backoff window — engine B must survive untouched.
        await jest.advanceTimersByTimeAsync(60_000);
        expect(engineB.destroy).not.toHaveBeenCalled();
        expect(engineB.forceDestroy).not.toHaveBeenCalled();
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });

    // better-sqlite3 writes within the arrival's own task, so nothing is held there and the engines
    // run exactly as before; PostgreSQL inserts asynchronously and gets the arrival tickets.
    it('offers admitInbound to the engine on PostgreSQL only', async () => {
      const sqlite = await startAndCapture();
      expect(sqlite).not.toHaveProperty('admitInbound');
      await service.stop('sess-uuid-1');

      (messageRepository as unknown as { manager: unknown }).manager = {
        connection: { options: { type: 'postgres' } },
      };
      mockEngine.initialize.mockClear();
      const postgres = await startAndCapture();
      const ticket = postgres.admitInbound?.({ id: 'wa-1', chatId: 'peer@c.us', needsRoom: false, status: false });
      expect(typeof ticket?.reserve).toBe('function');
      ticket?.drop();
    });

    it('ignores onMessage from a superseded engine (no persist, no webhook)', async () => {
      const callbacks = await startAndCapture();
      enginesOf().set('sess-uuid-1', { marker: 'engine-B' });
      (messageRepository.insert as jest.Mock).mockClear();
      (webhookService.dispatch as jest.Mock).mockClear();

      callbacks.onMessage?.({
        id: 'wa-1',
        from: 'peer@c.us',
        to: 'me@c.us',
        chatId: 'peer@c.us',
        body: 'hi',
        type: 'text',
        timestamp: 1,
        fromMe: false,
        isGroup: false,
        kind: 'individual',
      });
      await new Promise(resolve => setImmediate(resolve));

      expect(messageRepository.insert).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalled();
    });

    // What an engine the session no longer owns reports must not reach the socket, the webhook or the stored
    // status: it would read as the delivery state of whatever engine the session has now, or of none.
    describe.each([
      ['superseded by a newer engine', () => Promise.resolve(enginesOf().set('sess-uuid-1', { marker: 'B' }))],
      ['retired by a stop', () => service.stop('sess-uuid-1')],
    ])('after its engine was %s', (_how, retire) => {
      it('ignores onMessageAck (no ack write, no socket event, no webhook, no hook)', async () => {
        const callbacks = await startAndCapture();
        await retire();
        (messageRepository.update as jest.Mock).mockClear();
        (eventsGateway.emitMessageAck as jest.Mock).mockClear();
        (webhookService.dispatch as jest.Mock).mockClear();
        (hookManager.execute as jest.Mock).mockClear();

        callbacks.onMessageAck?.('wa-out-1', 'delivered');
        await new Promise(resolve => setImmediate(resolve));

        expect(messageRepository.update).not.toHaveBeenCalled();
        expect(eventsGateway.emitMessageAck).not.toHaveBeenCalled();
        expect(webhookService.dispatch).not.toHaveBeenCalled();
        expect(hookManager.execute).not.toHaveBeenCalled();
      });

      it('ignores onMessageReceipt (no socket event, no webhook)', async () => {
        const callbacks = await startAndCapture();
        await retire();
        (eventsGateway.emitMessageReceipt as jest.Mock).mockClear();
        (webhookService.dispatch as jest.Mock).mockClear();

        callbacks.onMessageReceipt?.({
          messageId: 'wa-out-1',
          chatId: '120363000000000001@g.us',
          participant: '628222@c.us',
          status: 'read',
          timestamp: 1700000000,
        });
        await new Promise(resolve => setImmediate(resolve));

        expect(eventsGateway.emitMessageReceipt).not.toHaveBeenCalled();
        expect(webhookService.dispatch).not.toHaveBeenCalled();
      });
    });
  });

  // ── stuck-auth recovery budget (hoisted to session lifecycle) ─────
  // The budget for ONE automatic credential-reset per reconnect episode used to live on the adapter
  // instance, so every automatic reconnect (which builds a fresh adapter) reset it and the loop wiped
  // LocalAuth forever. It now lives on the session as a one-shot claim, so a second generation that
  // never reached READY cannot clear credentials again.
  describe('stuck-auth recovery budget (cross-generation claim)', () => {
    type Intern = {
      engines: Map<string, unknown>;
      stuckAuthRecoveryUsed: Set<string>;
      initializeEngine: (id: string, s: Session) => Promise<void>;
    };
    const intern = () => lifecycle as unknown as Intern;
    const flush = () => new Promise(resolve => setImmediate(resolve));

    // Build a fresh mock engine so each generation is a DISTINCT object (the lifecycle keys liveness
    // on identity). Returns the engine plus a getter for the callbacks handed to initialize().
    const freshEngine = (): Record<string, jest.Mock> & {
      callbacks: () => EngineEventCallbacks;
    } => {
      const calls: EngineEventCallbacks[] = [];
      const engine: Record<string, jest.Mock> = {
        initialize: jest.fn().mockImplementation((cb: EngineEventCallbacks) => {
          calls.push(cb);
          return Promise.resolve();
        }),
        destroy: jest.fn().mockResolvedValue(undefined),
        forceDestroy: jest.fn().mockResolvedValue(undefined),
        disconnect: jest.fn().mockResolvedValue(undefined),
        logout: jest.fn().mockResolvedValue(undefined),
        getQRCode: jest.fn().mockReturnValue(null),
      };
      return Object.assign(engine, { callbacks: () => calls[calls.length - 1] });
    };

    // Drive initializeEngine directly (the same private method start()/executeReconnect call) so the
    // test controls generation boundaries precisely without timers/reconnect backoff.
    const initGeneration = async (engine: ReturnType<typeof freshEngine>): Promise<EngineEventCallbacks> => {
      (engineFactory.create as jest.Mock).mockReturnValueOnce(engine);
      await intern().initializeEngine('sess-uuid-1', createMockSession());
      await flush();
      return engine.callbacks();
    };

    beforeEach(() => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
    });

    it('grants the first claim within a generation', async () => {
      const callbacks = await initGeneration(freshEngine());
      expect(callbacks.claimStuckAuthRecovery?.()).toBe(true);
    });

    it('denies a second claim within the SAME generation (one-shot per episode)', async () => {
      const callbacks = await initGeneration(freshEngine());
      expect(callbacks.claimStuckAuthRecovery?.()).toBe(true);
      expect(callbacks.claimStuckAuthRecovery?.()).toBe(false);
    });

    it('denies a claim from a NEW generation that replaced the old one without reaching READY (no fresh budget per reconnect)', async () => {
      const engineA = freshEngine();
      const callbacksA = await initGeneration(engineA);
      expect(callbacksA.claimStuckAuthRecovery?.()).toBe(true); // generation A spent the budget

      // Automatic reconnect: old engine torn down, fresh engine B takes the slot. B is NOT READY and no
      // manual start() happened — the episode is still the same recovery attempt.
      const engineB = freshEngine();
      intern().engines.delete('sess-uuid-1');
      const callbacksB = await initGeneration(engineB);

      expect(callbacksB.claimStuckAuthRecovery?.()).toBe(false);
    });

    it('denies a stale claim from a superseded engine after replacement', async () => {
      const engineA = freshEngine();
      const callbacksA = await initGeneration(engineA);
      const engineB = freshEngine();
      intern().engines.delete('sess-uuid-1');
      await initGeneration(engineB); // B is now the live owner

      // A is stale (not the live engine) — its claim must be denied regardless of the budget.
      expect(callbacksA.claimStuckAuthRecovery?.()).toBe(false);
    });

    it('re-arms the budget after the recovering generation reaches READY (recovery proved successful)', async () => {
      const engineA = freshEngine();
      const callbacksA = await initGeneration(engineA);
      expect(callbacksA.claimStuckAuthRecovery?.()).toBe(true);

      // The recovering generation reaches READY — onReady clears the budget, so a later generation
      // may claim again.
      callbacksA.onReady?.('628123', 'Tester');
      await flush();

      const engineB = freshEngine();
      intern().engines.delete('sess-uuid-1');
      const callbacksB = await initGeneration(engineB);
      expect(callbacksB.claimStuckAuthRecovery?.()).toBe(true);
    });

    it('an accepted top-level start() re-arms the budget after a terminal failure', async () => {
      // Generation A spends the budget, then fails terminally (onError). The session is left without a
      // live engine. A later ACCEPTED start() (the operator re-scans) must re-arm the budget.
      const engineA = freshEngine();
      const callbacksA = await initGeneration(engineA);
      expect(callbacksA.claimStuckAuthRecovery?.()).toBe(true);
      callbacksA.onError?.('WhatsApp Web could not reach readiness after re-pairing.');
      await flush();
      expect(intern().engines.has('sess-uuid-1')).toBe(false);

      // Accepted top-level start(): a fresh engine is created and initialized.
      const engineB = freshEngine();
      (engineFactory.create as jest.Mock).mockReturnValueOnce(engineB);
      await service.start('sess-uuid-1');
      await flush();

      expect(engineB.callbacks().claimStuckAuthRecovery?.()).toBe(true);
    });

    it('does NOT re-arm on a rejected duplicate start() (session already started)', async () => {
      // Spend the budget via initializeEngine, then a duplicate start() must reject WITHOUT re-arming.
      const callbacksA = await initGeneration(freshEngine());
      expect(callbacksA.claimStuckAuthRecovery?.()).toBe(true);

      await expect(service.start('sess-uuid-1')).rejects.toThrow(BadRequestException);
      // The budget is still spent — a fresh generation via initializeEngine is still denied.
      const engineB = freshEngine();
      intern().engines.delete('sess-uuid-1');
      const callbacksB = await initGeneration(engineB);
      expect(callbacksB.claimStuckAuthRecovery?.()).toBe(false);
    });

    it('does NOT re-arm on a start() rejected by the concurrent-sessions cap', async () => {
      // Spend the budget first.
      const callbacksA = await initGeneration(freshEngine());
      expect(callbacksA.claimStuckAuthRecovery?.()).toBe(true);
      intern().engines.delete('sess-uuid-1'); // clear so the cap check is what rejects, not "already started"

      // Two OTHER sessions fill the cap (max=2). The session under test must be rejected by the cap.
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T => {
        if (key === 'sessions.maxConcurrent') return 2 as unknown as T;
        return def as T;
      });
      intern().engines.set('other-1', {});
      intern().engines.set('other-2', {});

      await expect(service.start('sess-uuid-1')).rejects.toThrow(/Maximum concurrent sessions reached/);

      // Budget untouched: a fresh generation is still denied.
      const engineB = freshEngine();
      intern().engines.delete('other-1');
      intern().engines.delete('other-2');
      const callbacksB = await initGeneration(engineB);
      expect(callbacksB.claimStuckAuthRecovery?.()).toBe(false);
    });

    it('clears the budget only on a COMMITTED delete (a failed/409 delete keeps it)', async () => {
      const callbacksA = await initGeneration(freshEngine());
      expect(callbacksA.claimStuckAuthRecovery?.()).toBe(true);
      intern().engines.delete('sess-uuid-1');

      // Simulate a delete that FAILS inside the transaction (parent row not removed → parentDeleted=false).
      (dataSource.transaction as jest.Mock).mockImplementationOnce(async (cb: (m: unknown) => Promise<unknown>) => {
        await cb({
          save: jest.fn(),
          remove: jest.fn().mockRejectedValue(new Error('db write failed')),
          delete: jest.fn().mockResolvedValue({ affected: 0 }),
          update: jest.fn().mockResolvedValue({ affected: 0 }),
        });
      });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());

      await expect(service.delete('sess-uuid-1')).rejects.toThrow();

      // A failed delete must NOT clear the budget — the session still exists.
      const engineB = freshEngine();
      const callbacksB = await initGeneration(engineB);
      expect(callbacksB.claimStuckAuthRecovery?.()).toBe(false);

      // Now a COMMITTED delete clears the budget: a later start() may claim again.
      intern().engines.delete('sess-uuid-1');
      (dataSource.transaction as jest.Mock).mockImplementationOnce(async (cb: (m: unknown) => Promise<unknown>) => {
        await cb({
          save: jest.fn(),
          remove: jest.fn().mockResolvedValue(undefined),
          delete: jest.fn().mockResolvedValue({ affected: 0 }),
          update: jest.fn().mockResolvedValue({ affected: 0 }),
        });
      });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      await service.delete('sess-uuid-1');

      const engineC = freshEngine();
      (engineFactory.create as jest.Mock).mockReturnValueOnce(engineC);
      await service.start('sess-uuid-1');
      await flush();
      expect(engineC.callbacks().claimStuckAuthRecovery?.()).toBe(true);
    });
  });

  // ── engine message-event webhook dispatch ─────────────────────────

  describe('engine message-event webhook dispatch', () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    async function startAndCaptureCallbacks(): Promise<EngineEventCallbacks> {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const calls = mockEngine.initialize.mock.calls as [EngineEventCallbacks][];
      return calls[0][0];
    }

    function dispatchedEvents(event: string): unknown[][] {
      const calls = (webhookService.dispatch as jest.Mock).mock.calls as unknown[][];
      return calls.filter(call => call[1] === event);
    }

    const makeMessage = (overrides: Partial<IncomingMessage> = {}): IncomingMessage => ({
      id: 'wa-msg-1',
      from: 'peer@c.us',
      to: 'me@c.us',
      chatId: 'peer@c.us',
      body: 'hello',
      type: 'text',
      timestamp: 1706868000,
      fromMe: false,
      isGroup: false,
      kind: 'individual',
      ...overrides,
    });

    // A plugin returning `continue: false` means "stop the handler chain" — the plugins after it do not
    // run. It must NOT also delete the message from the operator's records. Honouring it here used to
    // skip the insert, the webhook and the websocket emit, so an auto-reply plugin doing the ordinary
    // thing (keeping other bots off a message it answered) silently erased the customer's message from
    // history, leaving bot replies answering nothing. Both branches had no coverage at all.
    it('still persists and dispatches an inbound message when a plugin stops the hook chain', async () => {
      (hookManager.execute as jest.Mock).mockImplementation((event: string, data: unknown) =>
        Promise.resolve({ continue: event !== 'message:received', data }),
      );
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessage?.(makeMessage({ id: 'wa-swallowed-in' }));
      await flush();

      expect(messageRepository.insert).toHaveBeenCalled();
      expect(dispatchedEvents('message.received')).toHaveLength(1);
      expect(eventsGateway.emitMessage).toHaveBeenCalled();
    });

    it('still persists and dispatches an outgoing message when a plugin stops the hook chain', async () => {
      (hookManager.execute as jest.Mock).mockImplementation((event: string, data: unknown) =>
        Promise.resolve({ continue: event !== 'message:sent', data }),
      );
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageCreate!(makeMessage({ id: 'wa-swallowed-out', from: 'me@c.us', fromMe: true }));
      await flush();

      expect(messageRepository.insert).toHaveBeenCalled();
      expect(dispatchedEvents('message.sent')).toHaveLength(1);
    });

    // The transform half of the contract must survive: a plugin that rewrites the payload and stops the
    // chain still has its edit persisted, rather than the original being written back.
    it('persists the plugin-modified payload even when that plugin stops the chain', async () => {
      (hookManager.execute as jest.Mock).mockImplementation((event: string, data: unknown) =>
        event === 'message:received'
          ? Promise.resolve({ continue: false, data: { ...(data as object), body: 'rewritten by plugin' } })
          : Promise.resolve({ continue: true, data }),
      );
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessage?.(makeMessage({ id: 'wa-rewritten', body: 'original' }));
      await flush();

      expect(messageRepository.create).toHaveBeenCalledWith(expect.objectContaining({ body: 'rewritten by plugin' }));
    });

    it('dispatches message.sent exactly once for an outgoing (message_create) event', async () => {
      const callbacks = await startAndCaptureCallbacks();
      expect(typeof callbacks.onMessageCreate).toBe('function');

      callbacks.onMessageCreate!(makeMessage({ id: 'wa-out-1', from: 'me@c.us', to: 'peer@c.us', fromMe: true }));
      await flush();

      const sent = dispatchedEvents('message.sent');
      expect(sent).toHaveLength(1);
      expect(sent[0][0]).toBe('sess-uuid-1');
    });

    it('persists an outgoing (message_create) self-message so phone-composed sends reach local history', async () => {
      // message_create is the ONLY event a phone-composed send produces; persist it best-effort. The
      // UNIQUE(sessionId, waMessageId) index dedups against the REST send path, which persists
      // API-originated sends itself (see the unique-race test below).
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockClear();

      callbacks.onMessageCreate!(makeMessage({ id: 'wa-out-2', from: 'me@c.us', to: 'peer@c.us', fromMe: true }));
      await flush();

      expect(dispatchedEvents('message.sent')).toHaveLength(1); // webhook/WS contract unchanged
      expect(messageRepository.insert).toHaveBeenCalledTimes(1);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const row = (messageRepository.create as jest.Mock).mock.calls[0][0] as Partial<Message>;
      expect(row).toMatchObject({
        sessionId: 'sess-uuid-1',
        waMessageId: 'wa-out-2',
        direction: MessageDirection.OUTGOING,
        status: MessageStatus.SENT,
      });
      // A winning insert also feeds plugin providers (search etc.) like any other persisted message.
      const persistedCalls = (hookManager.execute as jest.Mock).mock.calls.filter(
        ([ev]: unknown[]) => ev === 'message:persisted',
      );
      expect(persistedCalls).toHaveLength(1);
    });

    it('still dispatches (but does not double-persist) when the REST send path won the dedup race', async () => {
      // API-originated sends fire message_create too; the REST path persists them. A UNIQUE violation
      // here is the dedup oracle working — not an error: skip the insert + message:persisted quietly,
      // but the webhook/WS dispatch MUST still happen (today's contract).
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockRejectedValueOnce(
        new Error('UNIQUE constraint failed: messages.sessionId, messages.waMessageId'),
      );

      callbacks.onMessageCreate!(makeMessage({ id: 'wa-out-dup', from: 'me@c.us', to: 'peer@c.us', fromMe: true }));
      await flush();

      expect(dispatchedEvents('message.sent')).toHaveLength(1);
      const persistedCalls = (hookManager.execute as jest.Mock).mock.calls.filter(
        ([ev]: unknown[]) => ev === 'message:persisted',
      );
      expect(persistedCalls).toHaveLength(0);
    });

    it('fails open on a transient insert error: message.sent still dispatches', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));

      callbacks.onMessageCreate!(makeMessage({ id: 'wa-out-busy', from: 'me@c.us', to: 'peer@c.us', fromMe: true }));
      await flush();

      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'message.sent', expect.anything());
    });

    it('gates persist (but NOT dispatch) on STORE_EPHEMERAL_MESSAGES=false for ephemeral echoes', async () => {
      // Unlike onMessage (which skips persist AND dispatch for ephemeral), the own-send path's dispatch
      // is today's contract and stays; only storage honors the opt-out.
      process.env.STORE_EPHEMERAL_MESSAGES = 'false';
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockClear();

      callbacks.onMessageCreate!(
        makeMessage({ id: 'wa-out-eph', from: 'me@c.us', to: 'peer@c.us', fromMe: true, ephemeralDuration: 86400 }),
      );
      await flush();

      expect(messageRepository.insert).not.toHaveBeenCalled();
      expect(dispatchedEvents('message.sent')).toHaveLength(1);
      delete process.env.STORE_EPHEMERAL_MESSAGES;
    });

    it('synthesizes the omitted media marker for a media echo carrying no media field', async () => {
      // An echo can reach persistence with no media field at all — the sync buildIncomingMessageBase
      // attaches none and the enrichment around it is best-effort. Without the marker the dashboard
      // renders an empty bubble and the by-type stats filter would skip the row.
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.create as jest.Mock).mockClear();

      callbacks.onMessageCreate!(
        makeMessage({ id: 'wa-out-img', from: 'me@c.us', to: 'peer@c.us', fromMe: true, type: 'image', body: '' }),
      );
      await flush();

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const row = (messageRepository.create as jest.Mock).mock.calls[0][0] as Partial<Message>;
      expect(row.metadata).toEqual({ media: { mimetype: '', omitted: true } });
    });

    it('passes a Baileys-style omitted marker through unchanged', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.create as jest.Mock).mockClear();
      const marker = { mimetype: 'image/png', omitted: true, sizeBytes: 1234 };

      callbacks.onMessageCreate!(
        makeMessage({
          id: 'wa-out-img2',
          from: 'me@c.us',
          to: 'peer@c.us',
          fromMe: true,
          type: 'image',
          body: '',
          media: marker,
        }),
      );
      await flush();

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const row = (messageRepository.create as jest.Mock).mock.calls[0][0] as Partial<Message>;
      expect(row.metadata).toEqual({ media: marker });
    });

    it('persists the group participant as author (the stable sender id attribution keys on)', async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessage!(
        makeMessage({
          id: 'wa-grp-1',
          from: '120363@g.us',
          to: 'me@c.us',
          chatId: '120363@g.us',
          fromMe: false,
          isGroup: true,
          kind: 'group',
          author: '628111@c.us',
          contact: { id: '628111@c.us', pushName: 'Alice' },
        }),
      );
      await flush();

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const row = (messageRepository.create as jest.Mock).mock.calls[0][0] as Partial<Message>;
      expect(row.author).toBe('628111@c.us');
      expect(row.from).toBe('120363@g.us');
      expect(row.chatName).toBe('Alice');
    });

    it('scopes the ack status UPDATE by sessionId, not just waMessageId', async () => {
      const callbacks = await startAndCaptureCallbacks();
      expect(typeof callbacks.onMessageAck).toBe('function');

      callbacks.onMessageAck!('wa-msg-1', 'delivered');
      await flush();

      expect(messageRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'sess-uuid-1', waMessageId: 'wa-msg-1' }),
        expect.objectContaining({ status: MessageStatus.DELIVERED }),
      );
    });

    it('advances the row stored under the chat an ack says its message was in before', async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageAck!('true_111222333@lid_KEY', 'read', '111222333@lid', '628111@c.us');
      await flush();

      expect(messageRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({ waMessageId: In(['true_111222333@lid_KEY', 'true_628111@c.us_KEY']) }),
        expect.objectContaining({ status: MessageStatus.READ }),
      );
    });

    it('does not dispatch message.sent for an incoming message_create event (fromMe=false)', async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageCreate!(makeMessage({ fromMe: false }));
      await flush();

      expect(dispatchedEvents('message.sent')).toHaveLength(0);
    });

    it('does not dispatch message.sent for a status/story broadcast (isStatusBroadcast flag)', async () => {
      const callbacks = await startAndCaptureCallbacks();

      // The adapter flags status broadcasts; session.service branches on the neutral flag, not the
      // engine-specific `status@broadcast` pseudo-JID.
      callbacks.onMessageCreate!(
        makeMessage({
          id: 'wa-status',
          from: 'me@c.us',
          to: 'status@broadcast',
          fromMe: true,
          isStatusBroadcast: true,
        }),
      );
      await flush();

      expect(dispatchedEvents('message.sent')).toHaveLength(0);
    });

    it('emits the realtime WS event for an outgoing message as message.sent, not message.received', async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageCreate!(makeMessage({ id: 'wa-out-2', from: 'me@c.us', to: 'peer@c.us', fromMe: true }));
      await flush();

      expect(eventsGateway.emitMessageSent as jest.Mock).toHaveBeenCalledWith('sess-uuid-1', expect.anything());
      expect(eventsGateway.emitMessage as jest.Mock).not.toHaveBeenCalled();
    });

    it('dispatches message.ack but never message.sent on a message_ack event', async () => {
      const callbacks = await startAndCaptureCallbacks();
      expect(typeof callbacks.onMessageAck).toBe('function');

      callbacks.onMessageAck!('wa-out-1', 'read');
      await flush();

      expect(dispatchedEvents('message.ack')).toHaveLength(1);
      expect(dispatchedEvents('message.sent')).toHaveLength(0);
    });

    it('emits an identical message.ack payload over the socket and the webhook (parity)', async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageAck!('wa-out-1', 'read');
      await flush();

      const ackCalls = (eventsGateway.emitMessageAck as jest.Mock).mock.calls as unknown[][];
      const socketPayload = ackCalls[0][1] as Record<string, unknown>;
      const webhookPayload = dispatchedEvents('message.ack')[0][2] as Record<string, unknown>;

      // A socket client coded against the webhook/doc ack shape must see the same fields.
      expect(socketPayload).toEqual(webhookPayload);
      expect(socketPayload).toMatchObject({ id: 'wa-out-1', messageId: 'wa-out-1', status: 'read' });
      expect(socketPayload.ack).toBeDefined();
    });

    it('forwards a per-recipient receipt as message.receipt, identically over the socket and the webhook', async () => {
      const callbacks = await startAndCaptureCallbacks();
      expect(typeof callbacks.onMessageReceipt).toBe('function');

      callbacks.onMessageReceipt!({
        messageId: 'wa-out-1',
        chatId: '120363000000000001@g.us',
        participant: '628222@c.us',
        status: 'read',
        timestamp: 1700000000,
      });
      await flush();

      const receiptCalls = (eventsGateway.emitMessageReceipt as jest.Mock).mock.calls as unknown[][];
      const socketPayload = receiptCalls[0][1] as Record<string, unknown>;
      const webhookPayload = dispatchedEvents('message.receipt')[0][2] as Record<string, unknown>;
      expect(socketPayload).toEqual(webhookPayload);
      expect(socketPayload).toEqual({
        id: 'wa-out-1',
        messageId: 'wa-out-1',
        chatId: '120363000000000001@g.us',
        participant: '628222@c.us',
        status: 'read',
        timestamp: 1700000000,
      });
      // A receipt is not the message's own tick: it never advances the stored status or fires message.ack.
      expect(dispatchedEvents('message.ack')).toHaveLength(0);
    });

    // A webhook chatId condition matches an ack or failure only when the payload names the chat.
    it('carries the chat an engine update names on the ack and failure events', async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageAck!('wa-out-1', 'failed', '120363000@g.us');
      await flush();

      expect(eventsGateway.emitMessageAck).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({ messageId: 'wa-out-1', chatId: '120363000@g.us' }),
      );
      expect(dispatchedEvents('message.ack')[0][2]).toMatchObject({ chatId: '120363000@g.us' });
      expect(dispatchedEvents('message.failed')[0][2]).toMatchObject({ chatId: '120363000@g.us' });
    });

    // On PostgreSQL the engine hands each emit the ticket it was admitted with. Without it the
    // message takes the ticketless path: the chat order gate and the media memory bound stop applying.
    describe('hands the admission ticket of an emit to the projector', () => {
      const ticket: InboundTicket = {
        reserve: () => true,
        holdUntil: () => undefined,
        drop: () => undefined,
        revoked: false,
      };

      it('for an inbound message', async () => {
        const callbacks = await startAndCaptureCallbacks();
        const projector = (lifecycle as unknown as { messages: MessageProjector }).messages;
        const handle = jest.spyOn(projector, 'handleInboundMessage').mockImplementation(() => undefined);
        const inbound = makeMessage({ fromMe: false });

        callbacks.onMessage!(inbound, ticket);

        expect(handle).toHaveBeenCalledWith('sess-uuid-1', mockEngine, inbound, ticket);
      });

      it('for an own-send echo', async () => {
        const callbacks = await startAndCaptureCallbacks();
        const projector = (lifecycle as unknown as { messages: MessageProjector }).messages;
        const handle = jest.spyOn(projector, 'handleOwnSendEcho').mockImplementation(() => undefined);
        const echo = makeMessage({ fromMe: true });

        callbacks.onMessageCreate!(echo, ticket);

        expect(handle).toHaveBeenCalledWith('sess-uuid-1', mockEngine, echo, ticket);
      });
    });

    // The Baileys history capture clears the previews of messages already revoked in the database
    // from what this returns.
    it('hands the revocations the projector stored for a history batch back to the engine', async () => {
      const callbacks = await startAndCaptureCallbacks();
      const projector = (lifecycle as unknown as { messages: MessageProjector }).messages;
      const revoked = [makeMessage({ id: 'h1', type: 'revoked', body: '' })];
      jest.spyOn(projector, 'persistHistoryMessages').mockResolvedValue(revoked);

      expect(await callbacks.onHistoryMessages!([makeMessage({ id: 'h1' })])).toBe(revoked);
    });

    it("reflects delivery on the stored message: 'delivered' updates status to DELIVERED (#220)", async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageAck!('wa-out-1', 'delivered');
      await flush();

      expect(messageRepository.update as jest.Mock).toHaveBeenCalledWith(
        expect.objectContaining({ waMessageId: 'wa-out-1' }),
        { status: MessageStatus.DELIVERED },
      );
    });

    it("marks the stored message FAILED and dispatches message.failed on a 'failed' status (#220)", async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageAck!('wa-out-1', 'failed');
      await flush();

      expect(messageRepository.update as jest.Mock).toHaveBeenCalledWith(
        expect.objectContaining({ waMessageId: 'wa-out-1' }),
        { status: MessageStatus.FAILED },
      );
      expect(dispatchedEvents('message.failed')).toHaveLength(1);
    });

    it('emits the message:ack hook for every ack so plugins (e.g. a delivery logger) can react', async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageAck!('wa-out-1', 'delivered');
      await flush();

      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:ack',
        expect.objectContaining({ messageId: 'wa-out-1', status: 'delivered' }),
        expect.objectContaining({ source: 'Engine' }),
      );
    });

    it("surfaces delivery failures via message:ack with status 'failed' (not the send-time message:failed hook)", async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageAck!('wa-out-1', 'failed');
      await flush();

      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:ack',
        expect.objectContaining({ messageId: 'wa-out-1', status: 'failed' }),
        expect.objectContaining({ source: 'Engine' }),
      );
      // message:failed stays reserved for send-time failures (a distinct {error,input} payload).
      expect(hookManager.execute).not.toHaveBeenCalledWith('message:failed', expect.anything(), expect.anything());
    });

    it("does not upgrade the stored status (or emit message.failed) for a 'sent' status", async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageAck!('wa-out-1', 'sent');
      await flush();

      expect(messageRepository.update as jest.Mock).not.toHaveBeenCalled();
      expect(dispatchedEvents('message.failed')).toHaveLength(0);
    });

    it('retries the ack update once after a delay when the row is not yet matchable (ack before commit)', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.update as jest.Mock)
        .mockClear()
        .mockResolvedValueOnce({ affected: 0 }) // send's 2nd save (waMessageId) not committed yet
        .mockResolvedValueOnce({ affected: 1 }); // retry now matches the row

      jest.useFakeTimers();
      try {
        callbacks.onMessageAck!('wa-out-1', 'delivered');
        await jest.advanceTimersByTimeAsync(0); // flush the first update's microtasks
        expect(messageRepository.update as jest.Mock).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(ACK_RECONCILE_DELAY_MS);
        expect(messageRepository.update as jest.Mock).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not schedule a retry when the first ack update advances a row', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.update as jest.Mock).mockClear().mockResolvedValue({ affected: 1 });

      jest.useFakeTimers();
      try {
        callbacks.onMessageAck!('wa-out-1', 'delivered');
        await jest.advanceTimersByTimeAsync(ACK_RECONCILE_DELAY_MS);
        expect(messageRepository.update as jest.Mock).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('handles a rejected ack update without an unhandled rejection', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.update as jest.Mock).mockClear().mockRejectedValue(new Error('data DB down'));

      // Must not throw synchronously; the .catch keeps the rejection from escaping to the global backstop
      // (a missing .catch here would surface as an unhandled rejection and fail the suite).
      callbacks.onMessageAck!('wa-out-1', 'delivered');
      await flush();
      await flush();

      expect(messageRepository.update as jest.Mock).toHaveBeenCalled();
    });

    it('serializes concurrent reactions on the same message so neither sender is clobbered', async () => {
      const callbacks = await startAndCaptureCallbacks();

      // Simulate a real DB: each findOne returns a FRESH snapshot of the persisted row, and the scoped
      // update writes the new metadata back. Without per-message serialization the two handlers read the
      // same empty snapshot and the second write clobbers the first sender's reaction.
      type Row = { metadata?: Record<string, unknown> };
      const clone = (r: Row): Row => JSON.parse(JSON.stringify(r)) as Row;
      let stored: Row = { metadata: {} };
      (messageRepository.findOne as jest.Mock).mockImplementation(() =>
        Promise.resolve({ chatId: 'c', ...clone(stored) }),
      );
      (messageRepository.update as jest.Mock).mockImplementation((_c: unknown, patch: Row) => {
        stored = clone({ ...stored, ...patch });
        return Promise.resolve({ affected: 1 });
      });

      callbacks.onMessageReaction!({ messageId: 'wa-1', chatId: 'c', senderId: 'alice', reaction: '👍' });
      callbacks.onMessageReaction!({ messageId: 'wa-1', chatId: 'c', senderId: 'bob', reaction: '🎉' });

      for (let i = 0; i < 5; i++) await flush();

      expect(stored.metadata?.reactions).toEqual({ alice: '👍', bob: '🎉' });
    });

    it('drops a reaction with no message id instead of letting it match an arbitrary row', async () => {
      const callbacks = await startAndCaptureCallbacks();
      // An engine that can't resolve the reacted message's id passes `''` (the no-id sentinel). It must
      // never reach findOne: TypeORM drops an empty/undefined condition from the where-clause, so the
      // lookup would match some other message and emit ITS reactions under this event.
      (messageRepository.findOne as jest.Mock).mockClear();
      (messageRepository.update as jest.Mock).mockClear();

      callbacks.onMessageReaction!({ messageId: '', chatId: 'c', senderId: 'alice', reaction: '👍' });
      for (let i = 0; i < 3; i++) await flush();

      expect(messageRepository.findOne).not.toHaveBeenCalled();
      expect(messageRepository.update).not.toHaveBeenCalled();
    });

    it('persists a reaction via a scoped metadata update, never a full-row save (protects ack status)', async () => {
      const callbacks = await startAndCaptureCallbacks();
      // The row was already advanced to DELIVERED by a concurrent ack. A full-row save(msg) would
      // re-persist the stale status read at findOne time and clobber it; the write must be scoped to
      // the metadata column only, keyed by (sessionId, waMessageId).
      (messageRepository.findOne as jest.Mock).mockResolvedValue({ chatId: 'c', status: 'delivered', metadata: {} });
      (messageRepository.save as jest.Mock).mockClear();
      (messageRepository.update as jest.Mock).mockClear().mockResolvedValue({ affected: 1 });

      callbacks.onMessageReaction!({ messageId: 'wa-1', chatId: 'c', senderId: 'alice', reaction: '👍' });
      for (let i = 0; i < 3; i++) await flush();

      expect(messageRepository.save).not.toHaveBeenCalled();
      expect(messageRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'sess-uuid-1', waMessageId: 'wa-1' }),
        { metadata: { reactions: { alice: '👍' } } },
      );
    });

    it('removes a sender reaction on a cleared reaction event (delete branch)', async () => {
      const callbacks = await startAndCaptureCallbacks();
      type Row = { metadata?: Record<string, unknown> };
      const clone = (r: Row): Row => JSON.parse(JSON.stringify(r)) as Row;
      let stored: Row = { metadata: { reactions: { alice: '👍', bob: '🎉' } } };
      (messageRepository.findOne as jest.Mock).mockImplementation(() =>
        Promise.resolve({ chatId: 'c', ...clone(stored) }),
      );
      (messageRepository.update as jest.Mock).mockImplementation((_c: unknown, patch: Row) => {
        stored = clone({ ...stored, ...patch });
        return Promise.resolve({ affected: 1 });
      });

      callbacks.onMessageReaction!({ messageId: 'wa-1', chatId: 'c', senderId: 'alice', reaction: '' });

      for (let i = 0; i < 3; i++) await flush();

      expect(stored.metadata?.reactions).toEqual({ bob: '🎉' }); // alice removed, bob preserved
    });

    it('a failed reaction write does not block a later reaction on the same message', async () => {
      const callbacks = await startAndCaptureCallbacks();
      type Row = { metadata?: Record<string, unknown> };
      const clone = (r: Row): Row => JSON.parse(JSON.stringify(r)) as Row;
      let stored: Row = { metadata: {} };
      (messageRepository.findOne as jest.Mock).mockImplementation(() =>
        Promise.resolve({ chatId: 'c', ...clone(stored) }),
      );
      (messageRepository.update as jest.Mock)
        .mockRejectedValueOnce(new Error('write blip')) // alice's write fails
        .mockImplementation((_c: unknown, patch: Row) => {
          stored = clone({ ...stored, ...patch });
          return Promise.resolve({ affected: 1 });
        });

      callbacks.onMessageReaction!({ messageId: 'wa-1', chatId: 'c', senderId: 'alice', reaction: '👍' });
      callbacks.onMessageReaction!({ messageId: 'wa-1', chatId: 'c', senderId: 'bob', reaction: '🎉' });

      for (let i = 0; i < 5; i++) await flush();

      expect(stored.metadata?.reactions).toEqual({ bob: '🎉' }); // bob applied despite alice's failure
    });

    it('cleans up the per-message serialization entry after the chain drains (no leak)', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.findOne as jest.Mock).mockResolvedValue({ chatId: 'c', metadata: {} });
      (messageRepository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      callbacks.onMessageReaction!({ messageId: 'wa-1', chatId: 'c', senderId: 'alice', reaction: '👍' });

      for (let i = 0; i < 3; i++) await flush();

      // The queue lives on the projector now; reach the instance SessionService delegates to so
      // this still asserts the real chain drained rather than an object that no longer exists.
      const chains = (lifecycle as unknown as { messages: { messageMutations: KeyedMutationQueue } }).messages
        .messageMutations;
      expect(chains.size).toBe(0);
    });

    it('dispatches message.reaction to the webhook with the post-apply reactions snapshot', async () => {
      const callbacks = await startAndCaptureCallbacks();
      type Row = { metadata?: Record<string, unknown> };
      const clone = (r: Row): Row => JSON.parse(JSON.stringify(r)) as Row;
      let stored: Row = { metadata: {} };
      (messageRepository.findOne as jest.Mock).mockImplementation(() =>
        Promise.resolve({ chatId: 'c', ...clone(stored) }),
      );
      (messageRepository.update as jest.Mock).mockImplementation((_c: unknown, patch: Row) => {
        stored = clone({ ...stored, ...patch });
        return Promise.resolve({ affected: 1 });
      });

      callbacks.onMessageReaction!({ messageId: 'wa-1', chatId: 'c', senderId: 'alice', reaction: '👍' });
      for (let i = 0; i < 3; i++) await flush();

      const dispatched = dispatchedEvents('message.reaction');
      expect(dispatched).toHaveLength(1);
      // Webhook payload mirrors the WS payload: the event plus the post-apply reactions snapshot.
      expect(dispatched[0][2]).toMatchObject({
        messageId: 'wa-1',
        chatId: 'c',
        senderId: 'alice',
        reaction: '👍',
        reactions: { alice: '👍' },
      });
    });

    it('dispatches message.received (not message.sent) on an incoming message event', async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessage!(makeMessage({ fromMe: false }));
      await flush();

      expect(dispatchedEvents('message.received')).toHaveLength(1);
      expect(dispatchedEvents('message.sent')).toHaveLength(0);
    });

    it('does not dispatch message.received for a status/story broadcast via onMessage (isStatusBroadcast)', async () => {
      const callbacks = await startAndCaptureCallbacks();

      // Engine delivers a status@broadcast inbound — engine-neutral guard must drop it.
      callbacks.onMessage!(
        makeMessage({
          from: 'status@broadcast',
          to: 'me@c.us',
          chatId: 'status@broadcast',
          fromMe: false,
          isStatusBroadcast: true,
        }),
      );
      await flush();

      expect(dispatchedEvents('message.received')).toHaveLength(0);
    });

    it('ingests an inbound status broadcast into the status store instead of dropping it', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockClear();

      callbacks.onMessage!(
        makeMessage({
          id: 'st1',
          from: 'status@broadcast',
          to: 'me@c.us',
          chatId: 'status@broadcast',
          fromMe: false,
          isStatusBroadcast: true,
          author: '628111@c.us',
          kind: 'status',
        }),
      );
      await flush();

      expect(statusStore.ingest).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({ waStatusId: 'st1', contactJid: '628111@c.us' }),
      );
      // Statuses never fall through to the messages table or the message.received webhook.
      expect(messageRepository.insert).not.toHaveBeenCalled();
      expect(dispatchedEvents('message.received')).toHaveLength(0);
    });

    it('dispatches status.received with the ingested row once ingest resolves with created=true', async () => {
      const callbacks = await startAndCaptureCallbacks();
      const postedAt = Date.now();
      (statusStore.ingest as jest.Mock).mockResolvedValueOnce({
        created: true,
        row: {
          waStatusId: 'st1',
          contactJid: '628111@c.us',
          contactName: 'Alice',
          type: 'text',
          caption: 'hi',
          mediaOmitted: false,
          postedAt,
          expiresAt: postedAt + 86400000,
        },
      });

      callbacks.onMessage!(
        makeMessage({
          id: 'st1',
          from: 'status@broadcast',
          to: 'me@c.us',
          chatId: 'status@broadcast',
          fromMe: false,
          isStatusBroadcast: true,
          author: '628111@c.us',
          kind: 'status',
        }),
      );
      await flush();

      expect(webhookService.dispatch).toHaveBeenCalledWith(
        'sess-uuid-1',
        'status.received',
        expect.objectContaining({
          statusId: 'st1',
          contact: { id: '628111@c.us', name: 'Alice' },
          type: 'text',
          caption: 'hi',
          hasMedia: false,
          mediaOmitted: false,
          postedAt,
          expiresAt: postedAt + 86400000,
        }),
      );
      // …and the same payload goes over the websocket so the dashboard refreshes live.
      expect(eventsGateway.emitStatusReceived).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({ statusId: 'st1', contact: { id: '628111@c.us', name: 'Alice' } }),
      );
    });

    it('does not dispatch when the session is deleted mid-ingest', async () => {
      // ingest() awaits (findOne + media write + save); a delete() completing in that window must
      // stop the continuation before it webhooks/emits for a retired session — mirroring the
      // message.received re-check above.
      const callbacks = await startAndCaptureCallbacks();
      const engines = (service as unknown as { engines: Map<string, unknown> }).engines;
      (statusStore.ingest as jest.Mock).mockImplementationOnce(() => {
        engines.delete('sess-uuid-1');
        return Promise.resolve({ created: true, row: { waStatusId: 'st1', contactJid: '628111@c.us' } });
      });

      callbacks.onMessage!(
        makeMessage({
          id: 'st1',
          from: 'status@broadcast',
          to: 'me@c.us',
          chatId: 'status@broadcast',
          fromMe: false,
          isStatusBroadcast: true,
          author: '628111@c.us',
          kind: 'status',
        }),
      );
      await flush();

      expect(dispatchedEvents('status.received')).toHaveLength(0);
      expect(eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
    });

    it('does not dispatch status.received for a duplicate delivery (ingest resolves created=false)', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (statusStore.ingest as jest.Mock).mockResolvedValueOnce({
        created: false,
        row: { waStatusId: 'st1', contactJid: '628111@c.us' },
      });

      callbacks.onMessage!(
        makeMessage({
          id: 'st1',
          from: 'status@broadcast',
          to: 'me@c.us',
          chatId: 'status@broadcast',
          fromMe: false,
          isStatusBroadcast: true,
          author: '628111@c.us',
          kind: 'status',
        }),
      );
      await flush();

      expect(dispatchedEvents('status.received')).toHaveLength(0);
      expect(eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
    });

    it('skips persist and dispatch for ephemeral messages when STORE_EPHEMERAL_MESSAGES=false', async () => {
      process.env.STORE_EPHEMERAL_MESSAGES = 'false';
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockClear();

      callbacks.onMessage!(makeMessage({ id: 'wa-eph-1', ephemeralDuration: 86400 }));
      await flush();

      expect(messageRepository.insert).not.toHaveBeenCalled();
      expect(dispatchedEvents('message.received')).toHaveLength(0);
      delete process.env.STORE_EPHEMERAL_MESSAGES;
    });

    it('still persists ephemeral messages when STORE_EPHEMERAL_MESSAGES is unset (default)', async () => {
      delete process.env.STORE_EPHEMERAL_MESSAGES;
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockClear();

      callbacks.onMessage!(makeMessage({ id: 'wa-eph-2', ephemeralDuration: 86400 }));
      await flush();

      expect(messageRepository.insert).toHaveBeenCalled();
      expect(dispatchedEvents('message.received')).toHaveLength(1);
    });

    it('emits message:persisted with a non-empty message.id on inbound (insert generated PK merged)', async () => {
      // Asymmetry guard: the inbound path uses `insert()` (the dedup oracle), which — unlike `save()` —
      // does NOT merge @PrimaryGeneratedColumn/@CreateDateColumn back onto the entity. Without the
      // identifiers/generatedMaps merge, `dbMessage.id` is undefined here, while the outbound path
      // (MessageService.saveOutgoingMessage) emits a real id via `save()`. A plugin subscribing to
      // `message:persisted` would see id=undefined on inbound but a real id on outbound. This pins the
      // inbound payload to carry the DB-generated id, mirroring the outbound emit test.
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessage!(makeMessage({ id: 'wa-in-1', fromMe: false }));
      await flush();

      const persistedCalls = (hookManager.execute as jest.Mock).mock.calls.filter(
        ([ev]: unknown[]) => ev === 'message:persisted',
      ) as unknown[][];
      expect(persistedCalls).toHaveLength(1);
      const payload = persistedCalls[0][1] as { sessionId: string; message: { id?: string } };
      expect(payload.sessionId).toBe('sess-uuid-1');
      expect(payload.message.id).toBeTruthy(); // the DB-generated id, not undefined
      expect(payload.message.id).toBe('gen-uuid-1'); // merged from InsertResult.identifiers[0]
      expect(persistedCalls[0][2]).toMatchObject({ sessionId: 'sess-uuid-1', source: 'SessionService' });
    });

    it('does not emit message:persisted on a duplicate re-fire (loses the dedup insert race)', async () => {
      // The emit lives AFTER the dedup gate. A re-fire that hits the UNIQUE(sessionId, waMessageId)
      // constraint must not emit message:persisted — no row was durably stored on this attempt.
      const callbacks = await startAndCaptureCallbacks();
      // Emulate the SQLite UNIQUE-violation phrasing that `isUniqueViolation` matches via regex.
      (messageRepository.insert as jest.Mock).mockRejectedValueOnce(
        new Error('UNIQUE constraint failed: messages.sessionId, messages.waMessageId'),
      );

      callbacks.onMessage!(makeMessage({ id: 'wa-dup-1', fromMe: false }));
      await flush();

      const persistedCalls = (hookManager.execute as jest.Mock).mock.calls.filter(
        ([ev]: unknown[]) => ev === 'message:persisted',
      );
      expect(persistedCalls).toHaveLength(0);
    });

    it('does not emit message:persisted when insert throws a transient (non-unique) error', async () => {
      // Fail-open on transient DB errors (SQLITE_BUSY, lock-timeout, connection drop) is correct for
      // webhook/WS dispatch — a real inbound message must never be dropped. But the row was never
      // stored and dbMessage.id is undefined, so the message:persisted hook must NOT fire (it would
      // hand plugins an id-less payload for a row that isn't in the DB). The hook is gated on a
      // `persisted` flag set only after the generated-maps merge succeeds. Webhook/WS still dispatch.
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));

      callbacks.onMessage!(makeMessage({ id: 'wa-busy-1', fromMe: false }));
      await flush();

      const persistedCalls = (hookManager.execute as jest.Mock).mock.calls.filter(
        ([ev]: unknown[]) => ev === 'message:persisted',
      );
      expect(persistedCalls).toHaveLength(0);
      // Fail-open: webhook still dispatched so the inbound message is not silently dropped. The point
      // is that dispatch fired at all on a transient DB error; only the message:persisted hook is
      // gated on `persisted`.
      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'message.received', expect.anything());
    });

    it('does not persist (no orphan row) when the session is deleted mid hook chain', async () => {
      // onMessage gates on isLiveEngine synchronously at entry, then awaits the message:received hook
      // chain before inserting. If delete() completes during that await (the engine leaves the live
      // map), a late continuation must NOT insert: the messages row has no FK, so an orphan persisted
      // here is exactly what the session-delete cleanup is meant to prevent.
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockClear();
      (webhookService.dispatch as jest.Mock).mockClear();
      const engines = (service as unknown as { engines: Map<string, unknown> }).engines;

      // Tear the session out of the live map while message:received is still awaiting.
      (hookManager.execute as jest.Mock).mockImplementationOnce((_event: string, data: unknown) => {
        engines.delete('sess-uuid-1');
        return Promise.resolve({ continue: true, data });
      });

      callbacks.onMessage!(makeMessage({ id: 'wa-orphan-1', fromMe: false }));
      await flush();

      expect(messageRepository.insert).not.toHaveBeenCalled();
      expect(dispatchedEvents('message.received')).toHaveLength(0);
    });

    it('does not process an own-send status echo (type=append) — no dispatch, no WS emit, no DB write', async () => {
      // Regression guard for the WhatsApp Status feature: posting a status produces an own-send echo
      // that Baileys delivers as `messages.upsert` with `type: 'append'` (NOT 'notify'). The adapter's
      // handleMessagesUpsert recognises the echo by the id the status post recorded and skips it before
      // processInboundMessage, so it never reaches the engine callbacks. This test pins the
      // engine-neutral last-chance guard, `isStatusBroadcast` on both onMessageCreate and
      // onMessage, so a future change can't silently
      // leak a status echo to websockets, webhooks, or the message table. Asserts the full no-side-effect
      // contract (webhook dispatch + WS emit + DB insert) for completeness, even though the existing
      // isStatusBroadcast tests above already cover the dispatch-only slice.
      const callbacks = await startAndCaptureCallbacks();
      (webhookService.dispatch as jest.Mock).mockClear();
      (eventsGateway.emitMessage as jest.Mock).mockClear();
      (eventsGateway.emitMessageSent as jest.Mock).mockClear();
      (messageRepository.insert as jest.Mock).mockClear();

      const statusEcho = makeMessage({
        id: 'wa-status-echo',
        from: 'me@c.us',
        to: 'status@broadcast',
        chatId: 'status@broadcast',
        fromMe: true,
        isStatusBroadcast: true,
      });

      // An own-send echo could in principle surface via either callback path; assert neither dispatches.
      callbacks.onMessageCreate!(statusEcho);
      callbacks.onMessage!(statusEcho);
      await flush();

      expect(webhookService.dispatch).not.toHaveBeenCalled();
      expect(eventsGateway.emitMessage).not.toHaveBeenCalled();
      expect(eventsGateway.emitMessageSent).not.toHaveBeenCalled();
      expect(messageRepository.insert).not.toHaveBeenCalled();
    });

    it('attaches senderPhone inline for an @lid sender when RESOLVE_LID_TO_PHONE is on (#263)', async () => {
      process.env.RESOLVE_LID_TO_PHONE = 'true';
      try {
        mockEngine.resolveContactPhone.mockResolvedValue('628111222333');
        const callbacks = await startAndCaptureCallbacks();

        callbacks.onMessage!(makeMessage({ from: '111@lid', chatId: '111@lid', isLidSender: true }));
        await flush();

        const received = dispatchedEvents('message.received');
        expect(received).toHaveLength(1);
        expect((received[0][2] as IncomingMessage).senderPhone).toBe('628111222333');
        expect(mockEngine.resolveContactPhone).toHaveBeenCalledWith('111@lid');
        // #583 R3 Phase 2: the resolved inbound @lid -> phone is persisted so the read-path can bridge
        // this contact's @lid and @c.us rows even if the operator never sent to them.
        expect(lidMappingStore.remember).toHaveBeenCalledWith('111', '628111222333', expect.any(String));
      } finally {
        delete process.env.RESOLVE_LID_TO_PHONE;
      }
    });

    it('resolves senderPhone from a canonicalized @c.us author for a resolved-lid sender (#263)', async () => {
      // After JID canonicalization a resolved lid reaches the service as <phone>@c.us while isLidSender
      // stays true. Wire resolveContactPhone to the real store so the @c.us branch is genuinely exercised:
      // if resolvePhone regressed to null for @c.us, senderPhone would be null here.
      process.env.RESOLVE_LID_TO_PHONE = 'true';
      try {
        const store = new BaileysSessionStore();
        store.addLidMappings([{ lid: '111@lid', pn: '628111222333@s.whatsapp.net' }]);
        mockEngine.resolveContactPhone.mockImplementation((id: string) => Promise.resolve(store.resolvePhone(id)));
        const callbacks = await startAndCaptureCallbacks();

        // Group lid author resolved to <phone>@c.us by the engine boundary.
        callbacks.onMessage!(
          makeMessage({ from: 'g@g.us', chatId: 'g@g.us', author: '628111222333@c.us', isLidSender: true }),
        );
        await flush();

        const received = dispatchedEvents('message.received');
        expect(received).toHaveLength(1);
        expect((received[0][2] as IncomingMessage).senderPhone).toBe('628111222333');
        expect(mockEngine.resolveContactPhone).toHaveBeenCalledWith('628111222333@c.us');
      } finally {
        delete process.env.RESOLVE_LID_TO_PHONE;
      }
    });

    it('does not resolve senderPhone when RESOLVE_LID_TO_PHONE is unset (default off)', async () => {
      delete process.env.RESOLVE_LID_TO_PHONE;
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessage!(makeMessage({ from: '111@lid', chatId: '111@lid', isLidSender: true }));
      await flush();

      const received = dispatchedEvents('message.received');
      expect(received).toHaveLength(1);
      expect((received[0][2] as IncomingMessage).senderPhone).toBeUndefined();
      expect(mockEngine.resolveContactPhone).not.toHaveBeenCalled();
    });

    it('does not resolve for a normal (non-lid) sender even when the flag is on', async () => {
      process.env.RESOLVE_LID_TO_PHONE = 'true';
      try {
        const callbacks = await startAndCaptureCallbacks();

        callbacks.onMessage!(makeMessage({ from: 'peer@c.us', chatId: 'peer@c.us' })); // no isLidSender
        await flush();

        expect(mockEngine.resolveContactPhone).not.toHaveBeenCalled();
      } finally {
        delete process.env.RESOLVE_LID_TO_PHONE;
      }
    });

    it('caches @lid resolution so the same sender is queried only once (#263)', async () => {
      process.env.RESOLVE_LID_TO_PHONE = 'true';
      try {
        mockEngine.resolveContactPhone.mockResolvedValue('628111222333');
        const callbacks = await startAndCaptureCallbacks();

        callbacks.onMessage!(makeMessage({ id: 'm1', from: '111@lid', chatId: '111@lid', isLidSender: true }));
        await flush();
        callbacks.onMessage!(makeMessage({ id: 'm2', from: '111@lid', chatId: '111@lid', isLidSender: true }));
        await flush();

        expect(mockEngine.resolveContactPhone).toHaveBeenCalledTimes(1);
      } finally {
        delete process.env.RESOLVE_LID_TO_PHONE;
      }
    });

    it('dispatches the message.revoked webhook and WS event on a revoke (#152)', async () => {
      const callbacks = await startAndCaptureCallbacks();
      expect(typeof callbacks.onMessageRevoked).toBe('function');

      callbacks.onMessageRevoked!({
        id: 'wa-rev-1',
        chatId: 'peer@c.us',
        from: 'peer@c.us',
        to: 'me@c.us',
        type: 'revoked',
        body: '',
        timestamp: 1706868000,
      });
      await flush();

      expect(dispatchedEvents('message.revoked')).toHaveLength(1);
      expect(eventsGateway.emitMessageRevoked as jest.Mock).toHaveBeenCalledWith('sess-uuid-1', expect.anything());
    });

    it('flags the DB row by revokedId (the original), not the revocation notification id', async () => {
      const callbacks = await startAndCaptureCallbacks();

      // wwebjs shape: `id` is the revocation notification, `revokedId` the original message.
      callbacks.onMessageRevoked!({
        id: 'REVOKE_NOTIF',
        revokedId: 'ORIGINAL_MSG',
        chatId: 'peer@c.us',
        from: 'peer@c.us',
        to: 'me@c.us',
        type: 'revoked',
        body: '',
        timestamp: 1706868000,
      });
      await flush();

      expect(messageRepository.update as jest.Mock).toHaveBeenCalledWith(
        { sessionId: 'sess-uuid-1', waMessageId: 'ORIGINAL_MSG' },
        { body: '', type: 'revoked', metadata: null, mediaPath: null, mediaMimetype: null },
      );

      // The DB flag is an internal side effect; the delivered payload is the public contract
      // this fix exists for. Webhook and WS consumers must receive `revokedId` (the original),
      // not just the revocation-notification `id`, so they can reconcile the deleted message.
      expect(dispatchedEvents('message.revoked')[0][2]).toEqual(
        expect.objectContaining({ id: 'REVOKE_NOTIF', revokedId: 'ORIGINAL_MSG' }),
      );
      expect(eventsGateway.emitMessageRevoked as jest.Mock).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({ id: 'REVOKE_NOTIF', revokedId: 'ORIGINAL_MSG' }),
      );
    });

    it('falls back to `id` for the DB flag when revokedId is absent (Baileys shape)', async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onMessageRevoked!({
        id: 'ORIGINAL_MSG',
        chatId: 'peer@c.us',
        from: 'peer@c.us',
        to: 'me@c.us',
        type: 'revoked',
        body: '',
        timestamp: 1706868000,
      });
      await flush();

      expect(messageRepository.update as jest.Mock).toHaveBeenCalledWith(
        { sessionId: 'sess-uuid-1', waMessageId: 'ORIGINAL_MSG' },
        { body: '', type: 'revoked', metadata: null, mediaPath: null, mediaMimetype: null },
      );
    });

    // ── session lifecycle events ──────────────────────────────────────

    it('dispatches session.qr with the QR payload when the engine emits a QR code', async () => {
      const callbacks = await startAndCaptureCallbacks();
      expect(typeof callbacks.onQRCode).toBe('function');

      callbacks.onQRCode!('qr-data-abc');
      await flush();

      const qr = dispatchedEvents('session.qr');
      expect(qr).toHaveLength(1);
      expect(qr[0][0]).toBe('sess-uuid-1');
      expect(qr[0][2]).toMatchObject({ sessionId: 'sess-uuid-1', qr: 'qr-data-abc' });
    });

    // An unlink that happened while the engine was down leaves no LOGOUT, no auth failure and no
    // audit row: the engine just boots into the QR screen. The warning is the only trace of it.
    const relinkWarnings = (warn: jest.SpyInstance): unknown[][] =>
      (warn.mock.calls as unknown[][]).filter(
        ([, ctx]) => (ctx as { action?: string } | undefined)?.action === 'relink_required',
      );

    it('warns once (relink_required) when a previously linked session comes back asking for a QR', async () => {
      const warn = jest.spyOn((lifecycle as unknown as { logger: { warn: (...a: unknown[]) => void } }).logger, 'warn');
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ phone: '628123' }));
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const callbacks = (mockEngine.initialize.mock.calls as [EngineEventCallbacks][])[0][0];

      callbacks.onQRCode!('qr-1');
      callbacks.onQRCode!('qr-2'); // periodic refresh: not a second warning
      await flush();

      const warned = relinkWarnings(warn);
      expect(warned).toHaveLength(1);
      expect(warned[0][1]).toMatchObject({ sessionId: 'sess-uuid-1', action: 'relink_required' });
    });

    it('does not warn about relinking when the session had never been linked', async () => {
      const warn = jest.spyOn((lifecycle as unknown as { logger: { warn: (...a: unknown[]) => void } }).logger, 'warn');
      const callbacks = await startAndCaptureCallbacks(); // fixture row has phone: null

      callbacks.onQRCode!('qr-1');
      await flush();

      expect(relinkWarnings(warn)).toHaveLength(0);
    });

    it('dispatches session.authenticated with phone/pushName when the engine reports ready', async () => {
      const callbacks = await startAndCaptureCallbacks();
      expect(typeof callbacks.onReady).toBe('function');

      callbacks.onReady!('628123', 'Alice');
      await flush();

      const auth = dispatchedEvents('session.authenticated');
      expect(auth).toHaveLength(1);
      expect(auth[0][0]).toBe('sess-uuid-1');
      expect(auth[0][2]).toMatchObject({ sessionId: 'sess-uuid-1', phone: '628123', pushName: 'Alice' });
    });

    it('re-applies a successful own-presence preference once when the connection opens', async () => {
      const callbacks = await startAndCaptureCallbacks();
      await service.setOnlinePresence('sess-uuid-1', false);
      mockEngine.setOnlinePresence.mockClear();

      callbacks.onReady!('628123', 'Alice');
      await flush();

      expect(mockEngine.setOnlinePresence).toHaveBeenCalledTimes(1);
      expect(mockEngine.setOnlinePresence).toHaveBeenCalledWith(false);
    });

    it('re-applies on every later open of the same engine, and keeps the preference after a failed re-apply', async () => {
      const callbacks = await startAndCaptureCallbacks();
      await service.setOnlinePresence('sess-uuid-1', false);
      mockEngine.setOnlinePresence.mockClear();

      // A transient reconnect keeps the engine and fires onReady again; the first re-apply fails.
      mockEngine.setOnlinePresence.mockRejectedValueOnce(new Error('socket closed'));
      callbacks.onReady!('628123', 'Alice');
      await flush();
      callbacks.onReady!('628123', 'Alice');
      await flush();

      expect(mockEngine.setOnlinePresence).toHaveBeenCalledTimes(2);
      expect(mockEngine.setOnlinePresence).toHaveBeenNthCalledWith(2, false);
    });

    it('drops the own-presence preference and chat presence when the engine is replaced', async () => {
      const first = await startAndCaptureCallbacks();
      await service.setOnlinePresence('sess-uuid-1', false);
      first.onPresenceUpdate!({ chatId: 'c@c.us', participants: [{ id: 'c@c.us', state: 'composing' }] });
      expect(await service.getPresence('sess-uuid-1', 'c@c.us')).not.toBeNull();

      await service.stop('sess-uuid-1');
      await service.start('sess-uuid-1');
      const calls = mockEngine.initialize.mock.calls as [EngineEventCallbacks][];
      expect(calls).toHaveLength(2);
      mockEngine.setOnlinePresence.mockClear();

      // The replacement engine's first open must not re-publish the previous engine's choice.
      calls[1][0].onReady!('628123', 'Alice');
      await flush();

      expect(mockEngine.setOnlinePresence).not.toHaveBeenCalled();
      expect(await service.getPresence('sess-uuid-1', 'c@c.us')).toBeNull();
    });

    it('does not replay a presence publish that settles after its engine was replaced', async () => {
      await startAndCaptureCallbacks();
      let finishPublish: () => void = () => undefined;
      mockEngine.setOnlinePresence.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finishPublish = resolve;
          }),
      );
      const publishing = service.setOnlinePresence('sess-uuid-1', false);
      await flush();
      await service.stop('sess-uuid-1');
      const replacement = {
        ...mockEngine,
        initialize: jest.fn().mockResolvedValue(undefined),
        setOnlinePresence: jest.fn().mockResolvedValue(undefined),
      };
      (engineFactory.create as jest.Mock).mockReturnValue(replacement);
      await service.start('sess-uuid-1', { explicit: true });
      await service.setOnlinePresence('sess-uuid-1', true);
      finishPublish();
      await publishing;
      replacement.setOnlinePresence.mockClear();
      const callbacks = (replacement.initialize.mock.calls as [EngineEventCallbacks][])[0][0];
      callbacks.onReady!('628123', 'Alice');
      await flush();
      expect(replacement.setOnlinePresence).toHaveBeenCalledTimes(1);
      expect(replacement.setOnlinePresence).toHaveBeenCalledWith(true);
    });

    it('does not publish own presence on ready when the caller never set one', async () => {
      const callbacks = await startAndCaptureCallbacks();
      mockEngine.setOnlinePresence.mockClear();

      callbacks.onReady!('628123', 'Alice');
      await flush();

      expect(mockEngine.setOnlinePresence).not.toHaveBeenCalled();
    });

    it('does not fetch status history on ready by default', async () => {
      const callbacks = await startAndCaptureCallbacks();

      callbacks.onReady!('628123', 'Alice');
      await flush();

      expect(mockEngine.getChatHistory).not.toHaveBeenCalled();
      expect(statusStore.ingest).not.toHaveBeenCalled();
    });

    it('seeds the status store from the status-broadcast chat history when the engine reports ready', async () => {
      process.env.STATUS_SEED_ON_READY = 'true';
      const callbacks = await startAndCaptureCallbacks();
      const nowSec = Math.floor(Date.now() / 1000);
      mockEngine.getChatHistory.mockResolvedValue([
        makeMessage({
          id: 'st-a',
          from: 'status@broadcast',
          chatId: 'status@broadcast',
          isStatusBroadcast: true,
          author: '628111@c.us',
          kind: 'status',
          type: 'text',
          body: 'hi',
          timestamp: nowSec,
          contact: { id: '628111@c.us', name: 'Alice', pushName: 'Ali' },
        }),
        makeMessage({
          id: 'st-b',
          from: 'status@broadcast',
          chatId: 'status@broadcast',
          isStatusBroadcast: true,
          author: '628222@c.us',
          kind: 'status',
          type: 'image',
          body: '',
          timestamp: nowSec + 1,
        }),
        // Poster resolves to the shared pseudo-JID → buildIncomingStatus returns null → never ingested.
        makeMessage({
          id: 'st-self',
          from: 'status@broadcast',
          chatId: 'status@broadcast',
          isStatusBroadcast: true,
          author: 'status@broadcast',
          kind: 'status',
          type: 'text',
          timestamp: nowSec + 2,
        }),
      ]);
      // st-b's message carries no cached contact name; the seed resolves it via getContactById.
      mockEngine.getContactById.mockImplementation((jid: string) =>
        Promise.resolve(
          jid === '628222@c.us'
            ? {
                id: '628222@c.us',
                name: 'Bob',
                pushName: 'Bobby',
                number: '628222',
                isMyContact: true,
                isBlocked: false,
              }
            : null,
        ),
      );

      callbacks.onReady!('628123', 'Alice');
      await flush();

      // Reads the status-broadcast chat's own messages (with media), not the near-empty-at-ready
      // getBroadcasts collection. Downloads are pre-gated at the store's 10 MB cap, not the looser
      // global MEDIA_DOWNLOAD_MAX_BYTES — anything bigger would be discarded as over_cap on ingest.
      expect(mockEngine.getChatHistory).toHaveBeenCalledWith('status@broadcast', 50, true, 10 * 1024 * 1024);
      expect(mockEngine.getContactStatuses).not.toHaveBeenCalled();
      // Two usable statuses ingested; the pseudo-JID poster is filtered out.
      expect(statusStore.ingest).toHaveBeenCalledTimes(2);
      expect(statusStore.ingest).toHaveBeenNthCalledWith(
        1,
        'sess-uuid-1',
        expect.objectContaining({
          waStatusId: 'st-a',
          contactJid: '628111@c.us',
          contactName: 'Alice',
          contactPushName: 'Ali',
          type: 'text',
          caption: 'hi',
          postedAt: nowSec * 1000,
        }),
        expect.any(Object),
      );
      // st-b had no cached name, so the seed backfilled it from getContactById.
      expect(statusStore.ingest).toHaveBeenNthCalledWith(
        2,
        'sess-uuid-1',
        expect.objectContaining({
          waStatusId: 'st-b',
          contactJid: '628222@c.us',
          type: 'image',
          contactName: 'Bob',
          contactPushName: 'Bobby',
        }),
        expect.any(Object),
      );
      // The lookup runs only for the poster that lacked a name; st-a already had one.
      expect(mockEngine.getContactById).toHaveBeenCalledWith('628222@c.us');
      expect(mockEngine.getContactById).not.toHaveBeenCalledWith('628111@c.us');
    });

    it('seeds status media downloaded with the history so it renders like a live post', async () => {
      process.env.STATUS_SEED_ON_READY = 'true';
      const callbacks = await startAndCaptureCallbacks();
      const media = { mimetype: 'image/png', data: 'QUJD' };
      mockEngine.getChatHistory.mockResolvedValue([
        makeMessage({
          id: 'st-c',
          from: 'status@broadcast',
          chatId: 'status@broadcast',
          isStatusBroadcast: true,
          author: '628333@c.us',
          kind: 'status',
          type: 'image',
          body: '',
          timestamp: Math.floor(Date.now() / 1000),
          media,
        }),
      ]);

      callbacks.onReady!('628123', 'Alice');
      await flush();

      expect(statusStore.ingest).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({ waStatusId: 'st-c', media }),
        expect.any(Object),
      );
    });

    it('skips the account’s own (fromMe) statuses and statuses older than 24h when seeding', async () => {
      process.env.STATUS_SEED_ON_READY = 'true';
      const callbacks = await startAndCaptureCallbacks();
      const nowSec = Math.floor(Date.now() / 1000);
      mockEngine.getChatHistory.mockResolvedValue([
        // Own active status echoed in the broadcast chat — mirrors the live path's fromMe drop.
        makeMessage({
          id: 'st-own',
          from: 'me@c.us',
          chatId: 'status@broadcast',
          isStatusBroadcast: true,
          fromMe: true,
          kind: 'status',
          type: 'text',
          timestamp: nowSec,
        }),
        // 25 hours old — past the 24h TTL, gone from WhatsApp clients already.
        makeMessage({
          id: 'st-old',
          from: 'status@broadcast',
          chatId: 'status@broadcast',
          isStatusBroadcast: true,
          author: '628111@c.us',
          kind: 'status',
          type: 'text',
          timestamp: nowSec - 25 * 60 * 60,
        }),
      ]);

      callbacks.onReady!('628123', 'Alice');
      await flush();

      expect(statusStore.ingest).not.toHaveBeenCalled();
    });

    it('keeps seeding the remaining statuses when one item’s ingest fails', async () => {
      process.env.STATUS_SEED_ON_READY = 'true';
      const callbacks = await startAndCaptureCallbacks();
      const nowSec = Math.floor(Date.now() / 1000);
      const seedItem = (id: string, author: string) =>
        makeMessage({
          id,
          from: 'status@broadcast',
          chatId: 'status@broadcast',
          isStatusBroadcast: true,
          author,
          kind: 'status',
          type: 'text',
          timestamp: nowSec,
        });
      mockEngine.getChatHistory.mockResolvedValue([
        seedItem('st-fail', '628111@c.us'),
        seedItem('st-ok', '628222@c.us'),
      ]);
      (statusStore.ingest as jest.Mock)
        .mockRejectedValueOnce(new Error('database is locked'))
        .mockResolvedValueOnce({ row: {}, created: true });

      callbacks.onReady!('628123', 'Alice');
      await flush();

      expect(statusStore.ingest).toHaveBeenCalledTimes(2);
      expect(statusStore.ingest).toHaveBeenNthCalledWith(
        2,
        'sess-uuid-1',
        expect.objectContaining({ waStatusId: 'st-ok' }),
        expect.any(Object),
      );
    });

    it('swallows a status-history failure on ready (e.g. Baileys has no status chat) without throwing', async () => {
      process.env.STATUS_SEED_ON_READY = 'true';
      const callbacks = await startAndCaptureCallbacks();
      mockEngine.getChatHistory.mockRejectedValue(new Error('not supported'));

      expect(() => callbacks.onReady!('628123', 'Alice')).not.toThrow();
      await flush();

      expect(statusStore.ingest).not.toHaveBeenCalled();
    });

    it('dispatches session.disconnected with the reason when the engine disconnects', async () => {
      const callbacks = await startAndCaptureCallbacks();
      expect(typeof callbacks.onDisconnected).toBe('function');
      // Isolate the dispatch from the reconnect scheduler, which would otherwise leave a live timer.
      jest
        .spyOn(lifecycle as unknown as { scheduleReconnect: (id: string, s: unknown) => void }, 'scheduleReconnect')
        .mockImplementation(() => undefined);

      callbacks.onDisconnected!('logged out');
      await flush();

      const disc = dispatchedEvents('session.disconnected');
      expect(disc).toHaveLength(1);
      expect(disc[0][0]).toBe('sess-uuid-1');
      expect(disc[0][2]).toMatchObject({ sessionId: 'sess-uuid-1', reason: 'logged out' });
    });

    it('dispatches session.status on a session status transition', async () => {
      await startAndCaptureCallbacks();
      await flush();

      // start() transitions the session to INITIALIZING via updateStatus().
      const status = dispatchedEvents('session.status');
      expect(status.length).toBeGreaterThanOrEqual(1);
      expect(status[0][0]).toBe('sess-uuid-1');
      expect(status[0][2]).toMatchObject({ sessionId: 'sess-uuid-1', status: SessionStatus.INITIALIZING });
    });

    it('does not double-dispatch session.status when onStateChanged and a dedicated callback report the same status', async () => {
      const callbacks = await startAndCaptureCallbacks();
      // wwebjs signals a QR transition via BOTH onStateChanged(QR_READY) and onQRCode → updateStatus(QR_READY) twice.
      callbacks.onStateChanged!(EngineStatus.QR_READY);
      callbacks.onQRCode!('qr-data-abc');
      await flush();

      const qrStatus = dispatchedEvents('session.status').filter(
        c => (c[2] as { status?: string }).status === SessionStatus.QR_READY,
      );
      expect(qrStatus).toHaveLength(1);
    });

    it('does not double-EMIT session.status over WS when the same status is reported twice', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (eventsGateway.emitSessionStatus as jest.Mock).mockClear();
      callbacks.onStateChanged!(EngineStatus.QR_READY);
      callbacks.onQRCode!('qr-data-abc'); // same QR_READY transition, second signal
      await flush();

      const qrEmits = ((eventsGateway.emitSessionStatus as jest.Mock).mock.calls as unknown[][]).filter(
        c => c[1] === SessionStatus.QR_READY,
      );
      expect(qrEmits).toHaveLength(1);
    });

    it('persists and dispatches message.received only once when the engine re-fires the same message', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockReset();
      (webhookService.dispatch as jest.Mock).mockClear();
      (messageRepository.insert as jest.Mock)
        // first delivery: new row
        .mockResolvedValueOnce({ identifiers: [{ id: 'gen-uuid-1' }], generatedMaps: [], raw: undefined })
        .mockRejectedValueOnce({
          driverError: { code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'UNIQUE constraint failed' },
        }); // re-fire

      const msg: IncomingMessage = {
        id: 'wa-1',
        from: 'peer@c.us',
        to: 'me@c.us',
        chatId: 'peer@c.us',
        body: 'hi',
        type: 'text',
        timestamp: 1,
        fromMe: false,
        isGroup: false,
        kind: 'individual',
      };
      callbacks.onMessage?.(msg);
      await flush();
      callbacks.onMessage?.(msg); // re-fired engine event
      await flush();

      expect(messageRepository.insert).toHaveBeenCalledTimes(2);
      expect(
        ((webhookService.dispatch as jest.Mock).mock.calls as unknown[][]).filter(c => c[1] === 'message.received'),
      ).toHaveLength(1);
      expect(
        ((hookManager.execute as jest.Mock).mock.calls as unknown[][]).filter(c => c[0] === 'message:persisted'),
      ).toHaveLength(1);
    });

    it('still dispatches message.received when the insert fails with a non-constraint error (fail-open)', async () => {
      const callbacks = await startAndCaptureCallbacks();
      (messageRepository.insert as jest.Mock).mockReset();
      (webhookService.dispatch as jest.Mock).mockClear();
      (messageRepository.insert as jest.Mock).mockRejectedValueOnce(new Error('db down'));

      callbacks.onMessage?.({
        id: 'wa-2',
        from: 'peer@c.us',
        to: 'me@c.us',
        chatId: 'peer@c.us',
        body: 'hi',
        type: 'text',
        timestamp: 1,
        fromMe: false,
        isGroup: false,
        kind: 'individual',
      });
      await flush();

      expect(
        ((webhookService.dispatch as jest.Mock).mock.calls as unknown[][]).filter(c => c[1] === 'message.received'),
      ).toHaveLength(1);
    });

    // ── persistHistoryMessages collision tolerance ───────────────────
    describe('persistHistoryMessages collision tolerance', () => {
      it('uses an insert-or-ignore bulk insert so a colliding history row cannot abort the batch', async () => {
        const callbacks = await startAndCaptureCallbacks();
        const execute = jest.fn().mockResolvedValue({ identifiers: [] });
        const qb = {
          insert: jest.fn().mockReturnThis(),
          values: jest.fn().mockReturnThis(),
          orIgnore: jest.fn().mockReturnThis(),
          execute,
        };
        (messageRepository.createQueryBuilder as jest.Mock) = jest.fn().mockReturnValue(qb);
        (messageRepository.find as jest.Mock).mockResolvedValue([]); // nothing pre-seen
        (messageRepository.create as jest.Mock).mockImplementation((data: Record<string, unknown>) => ({ ...data }));
        (messageRepository.save as jest.Mock).mockClear();

        await callbacks.onHistoryMessages?.([
          {
            id: 'h1',
            from: 'peer@c.us',
            to: 'me@c.us',
            chatId: 'peer@c.us',
            body: 'old',
            type: 'text',
            timestamp: 1,
            fromMe: false,
            isGroup: false,
            kind: 'individual',
          },
        ]);
        await flush();

        expect(qb.orIgnore).toHaveBeenCalled();
        expect(execute).toHaveBeenCalled();
        expect(messageRepository.save).not.toHaveBeenCalled(); // no longer the throwing path
      });

      it('stops a history backfill whose engine retired mid-batch, so a session delete leaves no orphan rows', async () => {
        const callbacks = await startAndCaptureCallbacks();
        const execute = jest.fn().mockResolvedValue({ identifiers: [] });
        const qb = {
          insert: jest.fn().mockReturnThis(),
          values: jest.fn().mockReturnThis(),
          orIgnore: jest.fn().mockReturnThis(),
          execute,
        };
        (messageRepository.createQueryBuilder as jest.Mock) = jest.fn().mockReturnValue(qb);
        (messageRepository.create as jest.Mock).mockImplementation((data: Record<string, unknown>) => ({ ...data }));
        // delete() tears the engine down while the de-dup query is in flight.
        (messageRepository.find as jest.Mock).mockImplementation(() => {
          registry.delete('sess-uuid-1');
          return Promise.resolve([]);
        });

        await callbacks.onHistoryMessages?.([
          {
            id: 'h1',
            from: 'peer@c.us',
            to: 'me@c.us',
            chatId: 'peer@c.us',
            body: 'old',
            type: 'text',
            timestamp: 1,
            fromMe: false,
            isGroup: false,
            kind: 'individual',
          },
        ]);
        await flush();

        expect(messageRepository.find).toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
      });

      it('persists author only for inbound history rows, never for the account’s own (fromMe) posts', async () => {
        // The Baileys history sync includes the account's own group messages (with author = self);
        // those must land with author NULL to keep the column's "null on outgoing" contract.
        const callbacks = await startAndCaptureCallbacks();
        const qb = {
          insert: jest.fn().mockReturnThis(),
          values: jest.fn().mockReturnThis(),
          orIgnore: jest.fn().mockReturnThis(),
          execute: jest.fn().mockResolvedValue({ identifiers: [] }),
        };
        (messageRepository.createQueryBuilder as jest.Mock) = jest.fn().mockReturnValue(qb);
        (messageRepository.create as jest.Mock).mockImplementation((data: Record<string, unknown>) => ({ ...data }));
        (messageRepository.find as jest.Mock).mockResolvedValue([]); // nothing pre-seen

        const histMsg = (over: Partial<IncomingMessage>): IncomingMessage => ({
          id: 'h-x',
          from: '120363@g.us',
          to: 'me@c.us',
          chatId: '120363@g.us',
          body: 'g',
          type: 'text',
          timestamp: 1,
          fromMe: false,
          isGroup: true,
          kind: 'group',
          ...over,
        });
        await callbacks.onHistoryMessages?.([
          histMsg({ id: 'h-in', fromMe: false, author: '628111@c.us' }),
          histMsg({ id: 'h-out', fromMe: true, author: '628999@c.us' }),
        ]);
        await flush();

        expect(qb.execute).toHaveBeenCalled();
        const rows = (qb.values.mock.calls as unknown[][])[0][0] as Array<Record<string, unknown>>;
        const byId = new Map(rows.map(r => [r.waMessageId as string, r]));
        expect(byId.get('h-in')?.author).toBe('628111@c.us');
        expect(byId.get('h-out')?.author).toBeUndefined();
      });

      it('synthesizes the omitted media marker for media-free history rows (no empty bubbles)', async () => {
        // History sync maps messages media-free (footprint). A media row persisted WITHOUT the marker
        // renders as an empty bubble in the dashboard (the DB copy wins the merge over the engine
        // placeholder) and is skipped by the by-type stats filter.
        const callbacks = await startAndCaptureCallbacks();
        const execute = jest.fn().mockResolvedValue({ identifiers: [] });
        const qb = {
          insert: jest.fn().mockReturnThis(),
          values: jest.fn().mockReturnThis(),
          orIgnore: jest.fn().mockReturnThis(),
          execute,
        };
        (messageRepository.createQueryBuilder as jest.Mock) = jest.fn().mockReturnValue(qb);
        (messageRepository.find as jest.Mock).mockResolvedValue([]); // nothing pre-seen
        (messageRepository.create as jest.Mock).mockImplementation((data: Record<string, unknown>) => ({ ...data }));

        await callbacks.onHistoryMessages?.([
          {
            id: 'h-img',
            from: 'me@c.us',
            to: 'peer@c.us',
            chatId: 'peer@c.us',
            body: '',
            type: 'image',
            timestamp: 1,
            fromMe: true,
            isGroup: false,
            kind: 'individual',
          },
        ]);
        await flush();

        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        const rows = qb.values.mock.calls[0][0] as Array<Record<string, unknown>>;
        expect(rows[0].metadata).toEqual({ media: { mimetype: '', omitted: true } });
      });
    });

    // ── persistHistoryMessages STORE_EPHEMERAL_MESSAGES guard ────────
    describe('persistHistoryMessages ephemeral guard', () => {
      const setupBulkQb = () => {
        const execute = jest.fn().mockResolvedValue({ identifiers: [] });
        const qb = {
          insert: jest.fn().mockReturnThis(),
          values: jest.fn().mockReturnThis(),
          orIgnore: jest.fn().mockReturnThis(),
          execute,
        };
        (messageRepository.createQueryBuilder as jest.Mock) = jest.fn().mockReturnValue(qb);
        (messageRepository.find as jest.Mock).mockResolvedValue([]);
        (messageRepository.create as jest.Mock).mockImplementation((data: Record<string, unknown>) => ({ ...data }));
        return { qb, execute };
      };

      it('skips a disappearing history message when STORE_EPHEMERAL_MESSAGES=false', async () => {
        process.env.STORE_EPHEMERAL_MESSAGES = 'false';
        const callbacks = await startAndCaptureCallbacks();
        const { qb, execute } = setupBulkQb();

        await callbacks.onHistoryMessages?.([
          {
            id: 'h-eph',
            from: 'peer@c.us',
            to: 'me@c.us',
            chatId: 'peer@c.us',
            body: 'vanishing',
            type: 'text',
            timestamp: 1,
            fromMe: false,
            isGroup: false,
            kind: 'individual',
            ephemeralDuration: 86400,
          },
        ]);
        await flush();

        // The guard dropped the only message before de-dup, so the bulk insert was never reached.
        expect(qb.values).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        delete process.env.STORE_EPHEMERAL_MESSAGES;
      });

      it('still persists a disappearing history message when STORE_EPHEMERAL_MESSAGES is unset (default)', async () => {
        delete process.env.STORE_EPHEMERAL_MESSAGES;
        const callbacks = await startAndCaptureCallbacks();
        const { qb } = setupBulkQb();

        await callbacks.onHistoryMessages?.([
          {
            id: 'h-eph-default',
            from: 'peer@c.us',
            to: 'me@c.us',
            chatId: 'peer@c.us',
            body: 'vanishing',
            type: 'text',
            timestamp: 1,
            fromMe: false,
            isGroup: false,
            kind: 'individual',
            ephemeralDuration: 86400,
          },
        ]);
        await flush();

        expect(qb.values).toHaveBeenCalledTimes(1);
        const calls = qb.values.mock.calls as unknown[][];
        const insertedRows = calls[0][0] as { waMessageId: string }[];
        expect(insertedRows).toHaveLength(1);
        expect(insertedRows[0].waMessageId).toBe('h-eph-default');
      });

      it('persists a non-disappearing history message even with STORE_EPHEMERAL_MESSAGES=false', async () => {
        process.env.STORE_EPHEMERAL_MESSAGES = 'false';
        const callbacks = await startAndCaptureCallbacks();
        const { qb } = setupBulkQb();

        await callbacks.onHistoryMessages?.([
          {
            id: 'h-normal',
            from: 'peer@c.us',
            to: 'me@c.us',
            chatId: 'peer@c.us',
            body: 'stays',
            type: 'text',
            timestamp: 1,
            fromMe: false,
            isGroup: false,
            kind: 'individual',
            // no ephemeralDuration — a regular chat message must never be dropped.
          },
        ]);
        await flush();

        expect(qb.values).toHaveBeenCalledTimes(1);
        const calls = qb.values.mock.calls as unknown[][];
        const insertedRows = calls[0][0] as { waMessageId: string }[];
        expect(insertedRows).toHaveLength(1);
        expect(insertedRows[0].waMessageId).toBe('h-normal');
        delete process.env.STORE_EPHEMERAL_MESSAGES;
      });
    });
  });

  // ── stop / logout / forceKill ─────────────────────────────────────

  // Named for all three: the disconnect-announcement cases below cover logout and forceKill as
  // well, since the three share one teardown guard, and reporting them under 'stop' alone hid
  // which verb a failure belonged to.
  describe('stop (and the teardown its siblings share)', () => {
    it('should disconnect engine and set status to DISCONNECTED', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // Start first
      await service.start('sess-uuid-1');

      // Stop
      await service.stop('sess-uuid-1');

      expect(mockEngine.disconnect).toHaveBeenCalled();
      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', {
        status: SessionStatus.DISCONNECTED,
      });
    });

    // whatsapp-web.js reports DISCONNECTED synchronously on entry to its teardown and only then
    // awaits browser.close(), so the engine is still registered when the callback fires. Announcing
    // there tells every consumer the session is down while GET /sessions still answers
    // engineLoaded: true, and the write after the eviction is dropped as a duplicate, so the
    // corrected view is never announced at all.
    it('announces the stop only after the engine is evicted', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      const callbacks = (mockEngine.initialize.mock.calls as [EngineEventCallbacks][])[0][0];

      const engineStillRegistered: boolean[] = [];
      (eventsGateway.emitSessionStatus as jest.Mock).mockImplementation((id: string) => {
        engineStillRegistered.push(registry.has(id));
      });
      mockEngine.disconnect.mockImplementation(async () => {
        callbacks.onStateChanged?.(EngineStatus.DISCONNECTED);
        await Promise.resolve(); // the real teardown awaits browser.close() after reporting
      });

      await service.stop('sess-uuid-1');

      const emits = (eventsGateway.emitSessionStatus as jest.Mock).mock.calls as [string, SessionStatus][];
      const disconnectedEmits = emits.filter(c => c[1] === SessionStatus.DISCONNECTED);
      expect(disconnectedEmits).toHaveLength(1);
      expect(engineStillRegistered).toEqual([false]);
    });

    // logout() and forceKill() carry the same guard as stop(), and only stop() was covered: either
    // could have lost it and the suite would have stayed green.
    it.each([
      ['logout', (svc: SessionService) => svc.logout('sess-uuid-1'), 'logout' as const],
      ['forceKill', (svc: SessionService) => svc.forceKill('sess-uuid-1'), 'forceDestroy' as const],
    ])('announces a %s only after the engine is evicted', async (_label, run, engineMethod) => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      const callbacks = (mockEngine.initialize.mock.calls as [EngineEventCallbacks][])[0][0];

      const engineStillRegistered: boolean[] = [];
      (eventsGateway.emitSessionStatus as jest.Mock).mockImplementation((id: string) => {
        engineStillRegistered.push(registry.has(id));
      });
      mockEngine[engineMethod].mockImplementation(async () => {
        callbacks.onStateChanged?.(EngineStatus.DISCONNECTED);
        await Promise.resolve(); // the real teardown reports before the browser is closed
      });

      await run(service);

      const emits = (eventsGateway.emitSessionStatus as jest.Mock).mock.calls as [string, SessionStatus][];
      expect(emits.filter(c => c[1] === SessionStatus.DISCONNECTED)).toHaveLength(1);
      expect(engineStillRegistered).toEqual([false]);
    });

    // The suppression is keyed to the engine instance being torn down, so a mark left behind by a
    // stop that never ran cannot mute a later disconnect the session really had.
    it('still announces a disconnect after a stop that failed to find the session', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const callbacks = (mockEngine.initialize.mock.calls as [EngineEventCallbacks][])[0][0];

      (repository.findOne as jest.Mock).mockResolvedValueOnce(null);
      await expect(service.stop('sess-uuid-1')).rejects.toThrow(NotFoundException);

      (eventsGateway.emitSessionStatus as jest.Mock).mockClear();
      callbacks.onStateChanged?.(EngineStatus.DISCONNECTED);
      await new Promise(resolve => setImmediate(resolve));

      expect(eventsGateway.emitSessionStatus).toHaveBeenCalledWith('sess-uuid-1', SessionStatus.DISCONNECTED);
    });
  });

  // ── getQRCode ─────────────────────────────────────────────────────

  describe('getQRCode', () => {
    it('should throw BadRequestException if engine not started', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);

      await expect(service.getQRCode('sess-uuid-1')).rejects.toThrow(BadRequestException);
    });

    it('should return QR code from engine', async () => {
      const session = createMockSession({ status: SessionStatus.QR_READY });
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      mockEngine.getQRCode.mockReturnValue('data:image/png;base64,iVBOR...');

      const result = await service.getQRCode('sess-uuid-1');

      expect(result.qrCode).toBe('data:image/png;base64,iVBOR...');
    });

    it('should throw if session is READY (already authenticated)', async () => {
      const session = createMockSession({ status: SessionStatus.READY });
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      mockEngine.getQRCode.mockReturnValue(null);

      await expect(service.getQRCode('sess-uuid-1')).rejects.toThrow('already authenticated');
    });

    describe('SESSION_QR_GENERATED audit rows', () => {
      let callbacks: EngineEventCallbacks;
      let controller: SessionController;
      // The reader each row is written for: the key and address the request context holds when it is written.
      let rows: Array<{ apiKeyId?: string; ipAddress?: string }>;
      // QR rows still to fail: AuditService.log answers null when its insert fails.
      let failingRows: number;
      const read = () => controller.getQRCode('sess-uuid-1');
      const readAs = (apiKeyId: string, ipAddress: string) =>
        runWithRequestId(`req-${apiKeyId}-${ipAddress}`, () => {
          setRequestActor({ apiKeyId, ipAddress });
          return read();
        });

      beforeEach(async () => {
        rows = [];
        failingRows = 0;
        auditService.logInfo.mockImplementation((action: AuditAction) => {
          if (action !== AuditAction.SESSION_QR_GENERATED) return Promise.resolve(null);
          if (failingRows > 0) {
            failingRows--;
            return Promise.resolve(null);
          }
          const { apiKeyId, ipAddress } = getRequestActor() ?? {};
          rows.push({ apiKeyId, ipAddress });
          return Promise.resolve({ action, apiKeyId, ipAddress });
        });
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ status: SessionStatus.QR_READY }));
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        mockEngine.initialize.mockImplementation((cb: EngineEventCallbacks) => {
          callbacks = cb;
          return Promise.resolve();
        });
        await service.start('sess-uuid-1');
        controller = new SessionController(service, auditService as unknown as AuditService, new ChatScopeService());
      });

      const A = { apiKeyId: 'key-a', ipAddress: '10.0.0.1' };
      const B = { apiKeyId: 'key-b', ipAddress: '10.0.0.1' };
      const A_ELSEWHERE = { apiKeyId: 'key-a', ipAddress: '2001:db8::7' };
      const readBy = (reader: { apiKeyId: string; ipAddress: string }) => readAs(reader.apiKeyId, reader.ipAddress);

      // The dashboard polls GET /qr every few seconds while its pairing dialog is open, so a row per read
      // filled the audit log with copies of one code. One reader gets a row for each code it is handed.
      it('are written once per code for a reader polling it', async () => {
        mockEngine.getQRCode.mockReturnValue('qr-first');
        await readBy(A);
        await readBy(A);
        await readBy(A);
        mockEngine.getQRCode.mockReturnValue('qr-second');
        await readBy(A);
        await readBy(A);

        expect(rows).toEqual([A, A]);
      });

      // Whoever reads a pairing code can link a phone to the session, so every reader of a code is named.
      it('are written for a second key reading the same code', async () => {
        mockEngine.getQRCode.mockReturnValue('qr-first');
        await readBy(A);
        await readBy(B);
        await readBy(A);
        await readBy(B);

        expect(rows).toEqual([A, B]);
      });

      it('are written for the same key reading the same code from a second address', async () => {
        mockEngine.getQRCode.mockReturnValue('qr-first');
        await readBy(A);
        await readBy(A_ELSEWHERE);
        await readBy(A);
        await readBy(A_ELSEWHERE);

        expect(rows).toEqual([A, A_ELSEWHERE]);
      });

      it('are written again for every reader of a new code', async () => {
        mockEngine.getQRCode.mockReturnValue('qr-first');
        await readBy(A);
        await readBy(B);
        mockEngine.getQRCode.mockReturnValue('qr-second');
        await readBy(B);
        await readBy(A);
        await readBy(B);

        expect(rows).toEqual([A, B, B, A]);
      });

      it('are written on the next read when the row for a reader could not be written', async () => {
        mockEngine.getQRCode.mockReturnValue('qr-first');
        failingRows = 1;
        await readBy(A);
        await readBy(A);
        await readBy(A);

        expect(failingRows).toBe(0);
        expect(rows).toEqual([A]);
      });

      it('are written on every read by a reader past the ones remembered for a code', async () => {
        const readers = Array.from({ length: QR_AUDIT_READERS_PER_CODE }, (_unused, i) => ({
          apiKeyId: `key-${i}`,
          ipAddress: '10.0.0.1',
        }));
        const extra = { apiKeyId: 'key-extra', ipAddress: '10.0.0.1' };
        mockEngine.getQRCode.mockReturnValue('qr-first');
        for (const reader of readers) await readBy(reader);
        for (const reader of readers) await readBy(reader);
        await readBy(extra);
        await readBy(extra);

        expect(rows).toEqual([...readers, extra, extra]);
      });

      it.each([
        ['authenticates', () => callbacks.onReady?.('628123', 'Tester')],
        ['stops', async () => void (await service.stop('sess-uuid-1'))],
        ['is deleted', () => service.delete('sess-uuid-1')],
      ])('forget the code last recorded once the session %s', async (_event, end) => {
        mockEngine.getQRCode.mockReturnValue('qr-first');
        await read();
        await end();
        if (!lifecycle.isEngineActive('sess-uuid-1')) await service.start('sess-uuid-1');

        await read();

        expect(rows).toHaveLength(2);
      });

      it('keep nothing for a read that finishes after its engine retired', async () => {
        await service.stop('sess-uuid-1');

        expect(service.claimQrAudit('sess-uuid-1', 'qr-late', 'reader')).toBe(true);
        expect(service.claimQrAudit('sess-uuid-1', 'qr-late', 'reader')).toBe(true);
      });
    });
  });

  // ── getStats ──────────────────────────────────────────────────────

  describe('getStats', () => {
    const makeStatsQb = (rows: Array<{ status: string; count: string }>) => ({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rows),
    });

    it('should return correct session statistics and omit memoryUsage unless explicitly opted in', async () => {
      (repository.createQueryBuilder as jest.Mock) = jest.fn().mockReturnValue(
        makeStatsQb([
          { status: SessionStatus.READY, count: '2' },
          { status: SessionStatus.DISCONNECTED, count: '1' },
        ]),
      );

      const defaultStats = await service.getStats();

      expect(defaultStats.total).toBe(3);
      expect(defaultStats.ready).toBe(2);
      expect(defaultStats.disconnected).toBe(1);
      expect(defaultStats.byStatus[SessionStatus.READY]).toBe(2);
      expect(defaultStats.memoryUsage).toBeUndefined();
      expect('memoryUsage' in defaultStats).toBe(false);

      const adminStats = await service.getStats(null, { includeMemoryUsage: true });
      expect(adminStats.memoryUsage).toEqual({
        heapUsed: expect.any(Number) as number,
        heapTotal: expect.any(Number) as number,
        rss: expect.any(Number) as number,
      });
    });

    it('counts every session via a grouped COUNT, not the bounded findAll (no undercount past the cap)', async () => {
      const findSpy = repository.find as jest.Mock;
      findSpy.mockClear();
      (repository.createQueryBuilder as jest.Mock) = jest
        .fn()
        .mockReturnValue(makeStatsQb([{ status: SessionStatus.READY, count: '1500' }]));

      const stats = await service.getStats();

      // 1500 > DEFAULT_LIST_LIMIT (1000): the old findAll-based path would have capped total at 1000.
      expect(stats.total).toBe(1500);
      expect(stats.ready).toBe(1500);
      expect(findSpy).not.toHaveBeenCalled();
    });

    it('scopes the stats to a restricted key (active counts only in-scope engines)', async () => {
      const qb = makeStatsQb([{ status: SessionStatus.READY, count: '1' }]);
      (repository.createQueryBuilder as jest.Mock) = jest.fn().mockReturnValue(qb);
      const engines = (service as unknown as { engines: Map<string, unknown> }).engines;
      engines.set('sess-A', {});
      engines.set('sess-B', {}); // global engine the scoped key must NOT see counted

      const stats = await service.getStats(['sess-A']);

      expect(qb.where).toHaveBeenCalledWith('session.id IN (:...scope)', { scope: ['sess-A'] });
      expect(stats.total).toBe(1);
      expect(stats.active).toBe(1); // not 2 (global engines.size)
      engines.clear();
    });
  });

  // ── getChats ──────────────────────────────────────────────────────

  describe('getChats', () => {
    it('should delegate to engine.getChats for a started session', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');

      const chats = [{ id: '123@c.us', name: 'Alice', isGroup: false, unreadCount: 2, timestamp: 1700000000 }];
      mockEngine.getChats.mockResolvedValue(chats);

      const result = await service.getChats('sess-uuid-1');

      expect(mockEngine.getChats).toHaveBeenCalled();
      expect(result).toEqual(chats);
    });

    it('caps an unbounded chat list at the default limit (1000), most-recent first', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');

      const chats = Array.from({ length: 1500 }, (_, i) => ({
        id: `${i}@c.us`,
        name: `c${i}`,
        isGroup: false,
        unreadCount: 0,
        timestamp: i,
      }));
      mockEngine.getChats.mockResolvedValue(chats);

      const result = await service.getChats('sess-uuid-1');
      expect(result).toHaveLength(1000);
      expect(result[0].timestamp).toBe(1499); // sorted timestamp DESC before capping
      expect(result[999].timestamp).toBe(500);
    });

    it('applies limit/offset to the chat list', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');

      const chats = Array.from({ length: 50 }, (_, i) => ({
        id: `${i}@c.us`,
        name: `c${i}`,
        isGroup: false,
        unreadCount: 0,
        timestamp: i,
      }));
      mockEngine.getChats.mockResolvedValue(chats);

      const result = await service.getChats('sess-uuid-1', { limit: 5, offset: 0 });
      expect(result).toHaveLength(5);
      expect(result[0].timestamp).toBe(49); // most-recent first
    });

    it('should throw BadRequestException when session is not started', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);

      await expect(service.getChats('sess-uuid-1')).rejects.toThrow(BadRequestException);
    });

    describe('one engine read per walk', () => {
      const chatsOf = (prefix: string, count: number) =>
        Array.from({ length: count }, (_, i) => ({
          id: `${prefix}${i}@c.us`,
          name: `c${i}`,
          isGroup: false,
          unreadCount: 0,
          timestamp: i,
        }));
      const walk = async (sessionId = 'sess-uuid-1') => {
        const ids: string[] = [];
        for (let offset = 0; ; offset += 1000) {
          const page = await service.getChats(sessionId, { limit: 1000, offset });
          ids.push(...page.map(c => c.id));
          if (page.length < 1000) return ids;
        }
      };

      beforeEach(async () => {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        await service.start('sess-uuid-1');
        mockEngine.getChats.mockResolvedValue(chatsOf('62', 5000));
      });

      it('reads the engine once for every page of one walk', async () => {
        expect(new Set(await walk()).size).toBe(5000);
        expect(mockEngine.getChats).toHaveBeenCalledTimes(1);
      });

      it('reads afresh for the first page of every walk', async () => {
        await walk();
        await walk();
        expect(mockEngine.getChats).toHaveBeenCalledTimes(2);
      });

      it('reads the group list afresh after a chat is deleted, which can take a group off it', async () => {
        await service.listGroups('sess-uuid-1', 0);
        await service.deleteChat('sess-uuid-1', '120363000000000001@g.us');
        await service.listGroups('sess-uuid-1', 1000);
        expect(mockEngine.getGroups).toHaveBeenCalledTimes(2);
      });

      it('reads the group list once for the pages of one walk, and afresh for the next walk', async () => {
        await service.listGroups('sess-uuid-1', 0);
        await service.listGroups('sess-uuid-1', 1000);
        await service.listGroups('sess-uuid-1', 0);
        expect(mockEngine.getGroups).toHaveBeenCalledTimes(2);
      });

      it('reads afresh for a later page once the listing has outlived its few seconds', async () => {
        const now = Date.now();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
        try {
          await service.getChats('sess-uuid-1', { offset: 0 });
          clock.mockReturnValue(now + 60_000);
          await service.getChats('sess-uuid-1', { offset: 1000 });
        } finally {
          clock.mockRestore();
        }
        expect(mockEngine.getChats).toHaveBeenCalledTimes(2);
      });

      it("never serves one session's listing to another session", async () => {
        const other = { getChats: jest.fn().mockResolvedValue(chatsOf('63', 1500)) };
        registry.set('sess-uuid-2', other as never);
        await service.getChats('sess-uuid-1', { offset: 0 });
        const page = await service.getChats('sess-uuid-2', { offset: 1000 });
        expect(other.getChats).toHaveBeenCalledTimes(1);
        expect(page).toHaveLength(500);
        expect(page.every(c => c.id.startsWith('63'))).toBe(true);
      });

      it('reads afresh from an engine that replaced the one the listing came from', async () => {
        await service.getChats('sess-uuid-1', { offset: 0 });
        // The same engine object registered again stands in for any replacement: identity alone
        // would not tell it apart, so only the retire notification can drop the listing.
        registry.delete('sess-uuid-1');
        registry.set('sess-uuid-1', mockEngine as never);
        await service.getChats('sess-uuid-1', { offset: 1000 });
        expect(mockEngine.getChats).toHaveBeenCalledTimes(2);
      });

      it('answers 400 for a stopped session instead of its last listing', async () => {
        await service.getChats('sess-uuid-1', { offset: 0 });
        registry.delete('sess-uuid-1');
        await expect(service.getChats('sess-uuid-1', { offset: 1000 })).rejects.toThrow(BadRequestException);
      });

      it.each([
        ['sendSeen', (s: SessionService) => s.sendSeen('sess-uuid-1', '1@c.us')],
        ['markUnread', (s: SessionService) => s.markUnread('sess-uuid-1', '1@c.us')],
        ['clearChatMessages', (s: SessionService) => s.clearChatMessages('sess-uuid-1', '1@c.us')],
        ['archiveChat', (s: SessionService) => s.archiveChat('sess-uuid-1', '1@c.us', true)],
        ['muteChat', (s: SessionService) => s.muteChat('sess-uuid-1', '1@c.us', null)],
        ['pinChat', (s: SessionService) => s.pinChat('sess-uuid-1', '1@c.us', true)],
        ['deleteChat', (s: SessionService) => s.deleteChat('sess-uuid-1', '1@c.us')],
      ])('a %s call makes the next page read afresh, even when it fails', async (method, write) => {
        mockEngine.archiveChat = jest.fn().mockResolvedValue(true);
        mockEngine.muteChat = jest.fn().mockResolvedValue(undefined);
        mockEngine.pinChat = jest.fn().mockResolvedValue(true);
        await service.getChats('sess-uuid-1', { offset: 0 });
        await write(service);
        await service.getChats('sess-uuid-1', { offset: 1000 });
        expect(mockEngine.getChats).toHaveBeenCalledTimes(2);

        // A timed-out write may still have been applied, so a failure drops the listing too.
        mockEngine[method] = jest.fn().mockRejectedValue(new Error('timed out'));
        await expect(write(service)).rejects.toThrow('timed out');
        await service.getChats('sess-uuid-1', { offset: 2000 });
        expect(mockEngine.getChats).toHaveBeenCalledTimes(3);
      });

      it('filters every page for a chat-restricted key after an unrestricted walk read the listing', async () => {
        const controller = new SessionController(
          service,
          { logInfo: jest.fn() } as unknown as AuditService,
          new ChatScopeService(),
        );
        const allowed = ['623@c.us', '622500@c.us', '624999@c.us'];
        const restricted = { allowedChats: allowed } as ApiKey;
        expect(await controller.getChats('sess-uuid-1', { allowedChats: null } as ApiKey, '1000', '0')).toHaveLength(
          1000,
        );
        const seen: string[] = [];
        for (let offset = 0; offset < 4; offset++) {
          const page = await controller.getChats('sess-uuid-1', restricted, '1', String(offset));
          expect(page.every(c => allowed.includes(c.id))).toBe(true);
          seen.push(...page.map(c => c.id));
        }
        expect(seen.sort()).toEqual([...allowed].sort());
        expect(mockEngine.getChats).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('start() concurrent stop/delete guard', () => {
    it('tears down the just-initialized engine if a stop/delete lands during start() (no resurrection to READY)', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // Simulate a concurrent stop()/delete() landing WHILE engine.initialize() is in flight.
      mockEngine.initialize.mockImplementationOnce(() => {
        (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions.add('sess-uuid-1');
        return Promise.resolve();
      });

      await service.start('sess-uuid-1');

      // The engine registered during init must be torn down + removed, not left READY.
      expect(mockEngine.destroy).toHaveBeenCalled();
      expect(service.getEngine('sess-uuid-1')).toBeUndefined();
      // A stop() retirement must NOT purge: the row (and its credentials) is meant to survive.
      expect(engineFactory.purgeSessionData).not.toHaveBeenCalled();
    });

    // The engine is registered and running by then. Reporting the start as failed would buy a retry that
    // answers "already started", with no SESSION_STARTED audit row for a start that worked.
    it('keeps a start that worked when the database fails the reads that follow its init', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      mockEngine.initialize.mockImplementationOnce(() => {
        (repository.findOne as jest.Mock).mockRejectedValue(new Error('SQLITE_BUSY: database is locked'));
        return Promise.resolve();
      });

      const started = await service.start('sess-uuid-1');

      expect(started.id).toBe('sess-uuid-1');
      expect(service.getEngine('sess-uuid-1')).toBeDefined();
      expect(mockEngine.destroy).not.toHaveBeenCalled();
      expect(mockEngine.forceDestroy).not.toHaveBeenCalled();
    });

    // A failed retirement read assumes the session is still there, so the read that follows has the last word:
    // a row found gone then leaves the engine this start registered with no session to serve.
    it('tears the engine down when the retirement read failed and the row turns out to be gone', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      mockEngine.initialize.mockImplementationOnce(() => {
        (repository.findOne as jest.Mock)
          .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))
          .mockResolvedValue(null);
        return Promise.resolve();
      });

      await expect(service.start('sess-uuid-1')).rejects.toThrow(NotFoundException);

      expect(mockEngine.destroy).toHaveBeenCalled();
      expect(service.getEngine('sess-uuid-1')).toBeUndefined();
      expect(engineFactory.purgeSessionData).toHaveBeenCalledWith('sess-uuid-1');
    });

    it('escalates to forceDestroy() when the retired engine fails its graceful destroy()', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      mockEngine.destroy.mockRejectedValueOnce(new Error('stuck chromium'));
      mockEngine.initialize.mockImplementationOnce(() => {
        (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions.add('sess-uuid-1');
        return Promise.resolve();
      });

      await service.start('sess-uuid-1');

      expect(mockEngine.forceDestroy).toHaveBeenCalledTimes(1);
      expect(service.getEngine('sess-uuid-1')).toBeUndefined();
    });

    it('tears down the just-initialized engine if the session is deleted during start() (row gone, mark cleared)', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // Unlike a stop(), a concurrent delete() clears its teardown mark in finally AND removes the
      // session row before this init resolves — the mark alone can't catch it, so the post-init guard
      // must re-check existence. start() then surfaces the now-missing session as NotFound.
      mockEngine.initialize.mockImplementationOnce(() => {
        (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions.delete('sess-uuid-1');
        (repository.findOne as jest.Mock).mockResolvedValue(null);
        return Promise.resolve();
      });

      await expect(service.start('sess-uuid-1')).rejects.toThrow(NotFoundException);

      expect(mockEngine.destroy).toHaveBeenCalled();
      expect(service.getEngine('sess-uuid-1')).toBeUndefined();
    });

    it('re-purges the auth dirs when a start completes after its row was deleted (init re-created them)', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // delete() runs its purge BEFORE this start's init resolves; the init re-creates the auth dir
      // (both engines mkdir at init), so the retirement guard must purge a second time — keyed by
      // the session id, same as delete()'s purge — or the race leaves credentials behind.
      mockEngine.initialize.mockImplementationOnce(() => {
        (repository.findOne as jest.Mock).mockResolvedValue(null);
        return Promise.resolve();
      });

      await expect(service.start('sess-uuid-1')).rejects.toThrow(NotFoundException);

      expect(mockEngine.destroy).toHaveBeenCalled();
      expect(engineFactory.purgeSessionData).toHaveBeenCalledWith('sess-uuid-1');
    });

    it('emits no QR/status event for the retired engine once the post-init guard has run', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      mockEngine.initialize.mockImplementationOnce(() => {
        (repository.findOne as jest.Mock).mockResolvedValue(null);
        return Promise.resolve();
      });

      await expect(service.start('sess-uuid-1')).rejects.toThrow(NotFoundException);

      // The guard evicted the engine from the live map, so a late engine callback must no-op.
      const callbacks = (mockEngine.initialize.mock.calls as [EngineEventCallbacks][])[0][0];
      callbacks.onQRCode?.('qr-after-retire');
      expect(eventsGateway.emitQRCode).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalledWith('sess-uuid-1', 'session.qr', expect.anything());
    });

    it('re-purges the deleted id even when the same NAME was re-created mid-race (different dirs)', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // delete(old id) + create(same name) land during init. The dirs are keyed by id, so the new row
      // owns its OWN directories: skipping the purge here (as the name-keyed guard used to) would
      // strand the deleted session's credentials on the volume for good.
      mockEngine.initialize.mockImplementationOnce(() => {
        (repository.findOne as jest.Mock).mockImplementation(({ where }: { where: { id?: string; name?: string } }) => {
          if (where.name === 'test-session') return Promise.resolve(createMockSession({ id: 'sess-uuid-2' }));
          return Promise.resolve(null);
        });
        return Promise.resolve();
      });

      await expect(service.start('sess-uuid-1')).rejects.toThrow(NotFoundException);

      expect(mockEngine.destroy).toHaveBeenCalled();
      expect(engineFactory.purgeSessionData).toHaveBeenCalledWith('sess-uuid-1');
      expect(engineFactory.purgeSessionData).not.toHaveBeenCalledWith('sess-uuid-2');
    });

    it('keeps the DISCONNECTED a stop wrote while start() awaited session:starting', async () => {
      // The stop finds no engine yet, so nothing fences its write: an engine registered after it
      // would overwrite the row with INITIALIZING and then retire, leaving a stopped session that
      // reads as starting, with no engine, until the next boot.
      const row = createMockSession({ status: SessionStatus.DISCONNECTED });
      (repository.findOne as jest.Mock).mockImplementation(() => Promise.resolve({ ...row }));
      (repository.update as jest.Mock).mockImplementation((_where: unknown, patch: Partial<Session>) => {
        Object.assign(row, patch);
        return Promise.resolve({ affected: 1 });
      });
      (hookManager.execute as jest.Mock).mockImplementation(async (event: string) => {
        if (event === 'session:starting') await service.stop('sess-uuid-1');
        return { continue: true, data: {} };
      });

      await service.start('sess-uuid-1');

      expect(row).toMatchObject({ status: SessionStatus.DISCONNECTED, desiredState: 'stopped' });
      expect(engineFactory.create).not.toHaveBeenCalled();
      expect(service.getEngine('sess-uuid-1')).toBeUndefined();
    });

    it('does not purge anything on a normal start (session row present throughout)', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');

      expect(service.getEngine('sess-uuid-1')).toBeDefined();
      expect(engineFactory.purgeSessionData).not.toHaveBeenCalled();
    });
  });

  // ── sendSeen (markChatRead) ───────────────────────────────────────

  describe('sendSeen', () => {
    it('should delegate to engine.sendSeen with the chatId', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      mockEngine.sendSeen.mockResolvedValue(true);

      const result = await service.sendSeen('sess-uuid-1', '123@c.us');

      // Second argument is the optional messageIds, absent here — the engine falls back to the
      // newest message it still holds, else to the stored lookup it is handed. The third, the senders
      // of a group's named messages, is absent too.
      expect(mockEngine.sendSeen).toHaveBeenCalledWith('123@c.us', undefined, undefined, expect.any(Function));
      expect(result).toBe(true);
    });

    it('should forward caller-supplied message IDs to the engine', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      mockEngine.sendSeen.mockResolvedValue(true);

      await service.sendSeen('sess-uuid-1', '123@c.us', ['M1', 'M2']);

      // A one to one receipt needs no sender, so the rows are not read.
      expect(mockEngine.sendSeen).toHaveBeenCalledWith('123@c.us', ['M1', 'M2'], undefined, expect.any(Function));
      expect(messageRepository.find).not.toHaveBeenCalled();
    });

    describe('in a group', () => {
      const GROUP = '120363000000000001@g.us';
      const start = async (): Promise<void> => {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        await service.start('sess-uuid-1');
        mockEngine.sendSeen.mockResolvedValue(true);
      };

      it('hands the engine who posted each named message, from the rows the gateway stored', async () => {
        await start();
        (messageRepository.find as jest.Mock).mockResolvedValue([
          { waMessageId: 'M1', author: '628111@c.us' },
          { waMessageId: 'M2', author: '9988@lid' },
          { waMessageId: 'M3', author: null },
        ]);

        await service.sendSeen('sess-uuid-1', GROUP, ['M1', 'M2', 'M3']);

        expect(messageRepository.find).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              sessionId: 'sess-uuid-1',
              chatId: GROUP,
              direction: MessageDirection.INCOMING,
            }) as unknown,
          }),
        );
        const [, , authors] = mockEngine.sendSeen.mock.calls[0] as [string, string[], ReadonlyMap<string, string>];
        expect([...authors]).toEqual([
          ['M1', '628111@c.us'],
          ['M2', '9988@lid'],
        ]);
      });

      it('reads the rows of a group written in upper case, filed in lower case', async () => {
        await start();
        (messageRepository.find as jest.Mock).mockResolvedValue([]);

        await service.sendSeen('sess-uuid-1', '120363000000000001@G.US', ['M1']);

        expect(messageRepository.find).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ chatId: GROUP }) as unknown }),
        );
      });

      it('reads no rows when it names no message', async () => {
        await start();

        await service.sendSeen('sess-uuid-1', GROUP);

        expect(messageRepository.find).not.toHaveBeenCalled();
        expect(mockEngine.sendSeen).toHaveBeenCalledWith(GROUP, undefined, undefined, expect.any(Function));
      });

      it('still reads the chat when the rows cannot be read', async () => {
        await start();
        (messageRepository.find as jest.Mock).mockRejectedValue(new Error('database is locked'));

        await expect(service.sendSeen('sess-uuid-1', GROUP, ['M1'])).resolves.toBe(true);

        expect(mockEngine.sendSeen).toHaveBeenCalledWith(GROUP, ['M1'], undefined, expect.any(Function));
      });
    });

    it('should throw BadRequestException when session is not started', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);

      await expect(service.sendSeen('sess-uuid-1', '123@c.us')).rejects.toThrow(BadRequestException);
    });
  });

  // ── markUnread (markChatUnread) ───────────────────────────────────

  describe('markUnread', () => {
    it('should delegate to engine.markUnread with the chatId', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      mockEngine.markUnread.mockResolvedValue(true);

      const result = await service.markUnread('sess-uuid-1', '123@c.us');

      expect(mockEngine.markUnread).toHaveBeenCalledWith('123@c.us', expect.any(Function));
      expect(result).toBe(true);
    });

    it('should throw BadRequestException when session is not started', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);

      await expect(service.markUnread('sess-uuid-1', '123@c.us')).rejects.toThrow(BadRequestException);
    });
  });

  // ── onQRCode WebSocket emit ───────────────────────────────────────

  describe('onQRCode', () => {
    it('emits the QR over the WebSocket so subscribed clients get it without polling', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const callbacks = (mockEngine.initialize.mock.calls as [EngineEventCallbacks][])[0][0];

      callbacks.onQRCode?.('qr-data-123');

      expect(eventsGateway.emitQRCode).toHaveBeenCalledWith('sess-uuid-1', 'qr-data-123');
    });
  });

  // ── deleteChat ────────────────────────────────────────────────────

  describe('deleteChat', () => {
    it('should delegate to engine.deleteChat with the chatId', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      mockEngine.deleteChat.mockResolvedValue(true);

      const result = await service.deleteChat('sess-uuid-1', '1234567890-123@g.us');

      expect(mockEngine.deleteChat).toHaveBeenCalledWith('1234567890-123@g.us', expect.any(Function));
      expect(result).toBe(true);
    });

    it('should throw BadRequestException when session is not started', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);

      await expect(service.deleteChat('sess-uuid-1', '1234567890-123@g.us')).rejects.toThrow(BadRequestException);
    });
  });

  // ── stored copies of a cleared or deleted chat ────────────────────

  describe('clearChatMessages / deleteChat: stored message removal', () => {
    const rows = (n: number, from = 0) =>
      Array.from({ length: n }, (_, i) => ({
        id: `row-${from + i}`,
        waMessageId: `wa-${from + i}`,
        chatId: '123@c.us',
        sessionId: 'sess-uuid-1',
      }));
    const deletedHooks = (): unknown[][] =>
      ((hookManager.execute as jest.Mock).mock.calls as unknown[][]).filter(([e]) => e === 'message:deleted');
    const deletedIds = (): string[] =>
      deletedHooks().map(([, data]) => (data as { message: { id: string } }).message.id);
    /** Per session, the chain that still fires the message:deleted of the rows its purges removed. */
    const emissions = (): Map<string, Promise<void>> =>
      (service as unknown as { purgeEmissions: Map<string, Promise<void>> }).purgeEmissions;
    const emitted = (): Promise<unknown> => Promise.all([...emissions().values()]);
    /** Holds every message:deleted fired: `fired(n)` waits until n were, `release(i)` lets the i-th settle. */
    const holdDeleted = () => {
      const held: Array<() => void> = [];
      const waits: Array<{ n: number; resolve: () => void }> = [];
      (hookManager.execute as jest.Mock).mockImplementation((event: string, data: unknown) =>
        event !== 'message:deleted'
          ? Promise.resolve({ continue: true, data })
          : new Promise(resolve => {
              held.push(() => resolve({ continue: true, data }));
              for (const wait of waits.filter(w => held.length >= w.n)) {
                waits.splice(waits.indexOf(wait), 1);
                wait.resolve();
              }
            }),
      );
      return {
        fired: (n: number): Promise<void> =>
          held.length >= n ? Promise.resolve() : new Promise(resolve => waits.push({ n, resolve })),
        release: (i: number): void => held[i](),
      };
    };

    beforeEach(async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      messageRepository.delete = jest.fn().mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      (hookManager.execute as jest.Mock).mockClear();
    });

    // better-sqlite3 resolves each await as a microtask: a purge that never waits holds the process from its first
    // batch to its last.
    it('gives up the event loop between the batches of a large chat', async () => {
      (messageRepository.find as jest.Mock)
        .mockResolvedValueOnce(rows(500))
        .mockResolvedValueOnce(rows(500, 500))
        .mockResolvedValueOnce(rows(1, 1000));
      const turnedSince: boolean[] = [];
      let turned = false;
      messageRepository.delete = jest.fn(() => {
        turnedSince.push(turned);
        turned = false;
        // Whichever phase this statement runs in, a task of the next turn flips the flag: an immediate, or, when the
        // statement runs in a check phase and the host is too busy to reach the next one before the purge's pause is
        // due, a timer due before that pause. An immediate alone made the test depend on the speed of the host.
        setImmediate(() => (turned = true));
        setTimeout(() => (turned = true), 0);
        return Promise.resolve({ affected: 500, raw: [] });
      });

      await service.clearChatMessages('sess-uuid-1', '123@c.us');

      expect(turnedSince.slice(1)).toEqual([true, true]);
      await emitted();
    });

    it('removes rows with large payloads in several statements, and emits message:deleted for every one', async () => {
      (messageRepository.find as jest.Mock).mockResolvedValueOnce(rows(3));
      const sizes = chainableQuery();
      sizes.whereInIds = jest.fn().mockReturnValue(sizes);
      sizes.getRawMany.mockResolvedValueOnce([
        { id: 'row-0', bytes: 3 * 1024 * 1024 },
        { id: 'row-1', bytes: 3 * 1024 * 1024 },
        { id: 'row-2', bytes: 1 },
      ]);
      (messageRepository.createQueryBuilder as jest.Mock).mockReturnValue(sizes);
      Object.assign(messageRepository, { manager: { connection: { options: { type: 'better-sqlite3' } } } });

      await service.clearChatMessages('sess-uuid-1', '123@c.us');
      await emitted();

      expect((messageRepository.delete as jest.Mock).mock.calls).toEqual([
        [{ id: In(['row-0']) }],
        [{ id: In(['row-1', 'row-2']) }],
      ]);
      expect(deletedIds()).toEqual(['row-0', 'row-1', 'row-2']);
    });

    it.each([
      ['clearChatMessages', (id: string, chat: string) => service.clearChatMessages(id, chat)],
      ['deleteChat', (id: string, chat: string) => service.deleteChat(id, chat)],
    ] as const)('%s removes the rows of every id form of the chat and emits message:deleted', async (_, run) => {
      (lidMappingStore.findLidsForPhone as jest.Mock).mockResolvedValue(['999']);
      (messageRepository.find as jest.Mock).mockResolvedValueOnce(rows(2));

      await expect(run('sess-uuid-1', '123@c.us')).resolves.toBe(true);

      const [[{ where }]] = (messageRepository.find as jest.Mock).mock.calls as [[{ where: Record<string, unknown> }]];
      expect(where).toEqual({
        sessionId: 'sess-uuid-1',
        chatId: In(['123@c.us', '123@s.whatsapp.net', '999@lid']),
        createdAt: LessThanOrEqual(expect.any(Date)),
      });
      expect(messageRepository.delete).toHaveBeenCalledWith({ id: In(['row-0', 'row-1']) });
      await emitted();
      expect(deletedHooks()).toEqual([
        ['message:deleted', { sessionId: 'sess-uuid-1', message: rows(1)[0] }, expect.anything()],
        ['message:deleted', { sessionId: 'sess-uuid-1', message: rows(1, 1)[0] }, expect.anything()],
      ]);
    });

    it('a group chat removes only its literal id', async () => {
      await service.clearChatMessages('sess-uuid-1', '1234567890-123@g.us');

      const [[{ where }]] = (messageRepository.find as jest.Mock).mock.calls as [[{ where: Record<string, unknown> }]];
      expect(where).toMatchObject({ sessionId: 'sess-uuid-1', chatId: In(['1234567890-123@g.us']) });
      expect(lidMappingStore.findLidsForPhone).not.toHaveBeenCalled();
    });

    // A busy chat keeps storing messages while the batches run. Those arrived after the clear and
    // still exist on WhatsApp, so every batch is bounded by a cutoff taken before the engine call.
    it.each([
      ['clearChatMessages', 'clearChatMessages', (id: string, chat: string) => service.clearChatMessages(id, chat)],
      ['deleteChat', 'deleteChat', (id: string, chat: string) => service.deleteChat(id, chat)],
    ] as const)('%s keeps messages stored after the engine call', async (_, method, run) => {
      let engineCalledAt = 0;
      mockEngine[method].mockImplementationOnce(async () => {
        engineCalledAt = Date.now();
        await new Promise(resolve => setTimeout(resolve, 5));
        return true;
      });
      (messageRepository.find as jest.Mock).mockResolvedValueOnce(rows(500)).mockResolvedValueOnce(rows(3, 500));

      await run('sess-uuid-1', '123@c.us');

      const calls = (messageRepository.find as jest.Mock).mock.calls as [{ where: { createdAt: unknown } }][];
      expect(calls).toHaveLength(2);
      const bounds = calls.map(([{ where }]) => where.createdAt as { value: Date });
      for (const bound of bounds) {
        expect(bound).toEqual(LessThanOrEqual(expect.any(Date)));
        expect(bound.value.getTime()).toBeLessThanOrEqual(engineCalledAt);
      }
      expect(bounds[1].value).toBe(bounds[0].value);
    });

    // SQLite stores createdAt as whole seconds and compares it as text against the bound parameter,
    // so a millisecond cutoff would also match a row stored later in the cutoff's own second.
    describe('against a real database', () => {
      let db: DataSource;
      let messages: Repository<Message>;

      beforeAll(async () => {
        db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Message], synchronize: true });
        await db.initialize();
        messages = db.getRepository(Message);
      });

      afterAll(async () => {
        await db.destroy();
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      it("keeps a row stored in the cutoff's own second and removes the ones before it", async () => {
        const seed = async (waMessageId: string, createdAt: string): Promise<void> => {
          await messages.insert({ sessionId: 'sess-uuid-1', chatId: '123@c.us', from: 'a', to: 'b', waMessageId });
          await messages.update({ waMessageId }, { createdAt: () => `'${createdAt}'` });
        };
        await seed('before', '2026-09-29 13:39:00');
        Object.assign(service as unknown as Record<string, unknown>, { messageRepository: messages });
        // Only the clock is frozen, so the cutoff lands mid-second; the driver still needs real timers.
        jest.useFakeTimers({
          now: Date.parse('2026-09-29T13:39:01.500Z'),
          doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
        });
        mockEngine.clearChatMessages.mockImplementationOnce(async () => {
          await seed('after', '2026-09-29 13:39:01');
          return true;
        });

        await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);

        expect((await messages.find()).map(row => row.waMessageId)).toEqual(['after']);
      });

      describe('with rows of its session the database refused before the clear, kept to be inserted', () => {
        const at = (time: string): number => Date.parse(`2026-09-29T${time}.000Z`);
        const store = (waMessageId: string, createdAt: number): Promise<unknown> =>
          messages.insert({
            sessionId: 'sess-uuid-1',
            chatId: '123@c.us',
            from: 'a',
            to: 'b',
            waMessageId,
            createdAt: new Date(createdAt),
          });
        const released = (): undefined => undefined;
        /** A received message's row, kept with the time it arrived, as the projector keeps one. */
        const received = (id: string, since: number): RecoveryRecord => {
          const kept = new ReceivedRow(`sess-uuid-1:${id}`, 'sess-uuid-1', { waMessageId: id }, 'incoming', since, {
            store: row => store(id, row.since).then(() => true),
            released,
          });
          recovery.park(kept.key, kept);
          return kept;
        };
        const kinds: Array<[string, () => void]> = [
          ['received message', () => received('kept', at('13:38:00'))],
          [
            'history batch',
            () => {
              const synced = { id: 'kept', chatId: '123@c.us', timestamp: at('13:30:00') / 1000 } as IncomingMessage;
              const batch = new KeptHistory('sess-uuid-1:history:1', 'sess-uuid-1', [synced], at('13:38:00'), {
                store: () => store('kept', synced.timestamp * 1000).then(() => true),
                released,
              });
              recovery.park(batch.key, batch);
            },
          ],
          [
            'bulk item, whose first insert fails for a reason of its own,',
            () => {
              let refused = true;
              recovery.park('sess-uuid-1:kept', {
                lane: 'send',
                sessionId: 'sess-uuid-1',
                since: at('13:38:00'),
                bytes: () => 1,
                ageCapped: () => true,
                insertsMessages: () => true,
                retry: () => {
                  if (!refused) return store('kept', at('13:38:00')).then(() => true);
                  refused = false;
                  return Promise.reject(new Error('CHECK constraint failed'));
                },
                lost: released,
              });
            },
          ],
        ];

        it.each(kinds)(
          'runs again once the kept %s is stored, sparing a message stored after the clear',
          async (_kind, keep) => {
            await messages.clear();
            Object.assign(service as unknown as Record<string, unknown>, { messageRepository: messages });
            jest.useFakeTimers({
              now: at('13:39:01') + 500,
              doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
            });
            keep();

            // The database answers the clear's own removal, which finds the kept row not stored yet.
            await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
            expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeDefined();
            await store('after', at('13:39:30'));
            jest.setSystemTime(at('13:41:00'));
            for (let pass = 0; pass < 3 && recovery.get('purge', 'sess-uuid-1:purge:123@c.us'); pass++) {
              await recovery.flush();
            }

            expect((await messages.find()).map(row => row.waMessageId)).toEqual(['after']);
            expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeUndefined();
          },
        );

        // Timed from before a removal the database ran, its next canceled tries would give the removal up at once.
        it('times anew the cancels of the removal kept again after a clear the database ran', async () => {
          await messages.clear();
          Object.assign(service as unknown as Record<string, unknown>, { messageRepository: messages });
          jest.useFakeTimers({
            now: at('13:39:01') + 500,
            doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
          });
          // Rows of the session still to be inserted, none of them landing meanwhile.
          recovery.park('sess-uuid-1:kept', {
            lane: 'send',
            sessionId: 'sess-uuid-1',
            since: at('13:38:00'),
            bytes: () => 1,
            ageCapped: () => false,
            insertsMessages: () => true,
            retry: () => Promise.resolve(false),
            lost: released,
          });
          const canceled = (): Error => Object.assign(new Error('canceling statement'), { code: '57014' });
          const find = jest.spyOn(messages, 'find');

          await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
          find.mockRejectedValueOnce(canceled());
          await recovery.flush();
          jest.setSystemTime(at('13:39:01') + RECOVERY_MAX_AGE_MS + 60_000);
          await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
          for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) {
            find.mockRejectedValueOnce(canceled());
            await recovery.flush();
          }

          expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeDefined();
        });

        it('runs up to the later of two clears that end out of order', async () => {
          await messages.clear();
          Object.assign(service as unknown as Record<string, unknown>, { messageRepository: messages });
          jest.useFakeTimers({
            now: at('13:39:01') + 500,
            doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
          });
          // A row of the session refused before both clears, stored once it lands.
          let lands = false;
          recovery.park('sess-uuid-1:kept', {
            lane: 'send',
            sessionId: 'sess-uuid-1',
            since: at('13:39:20'),
            bytes: () => 1,
            ageCapped: () => false,
            insertsMessages: () => true,
            retry: () => (lands ? store('kept', at('13:39:20')).then(() => true) : Promise.resolve(false)),
            lost: released,
          });
          let reached!: () => void;
          let finish!: () => void;
          const engineCalled = new Promise<void>(resolve => (reached = resolve));
          mockEngine.clearChatMessages.mockImplementationOnce(() => {
            reached();
            return new Promise<boolean>(resolve => (finish = () => resolve(true)));
          });

          // The first clear waits on WhatsApp while a second, taken later, ends first.
          const first = service.clearChatMessages('sess-uuid-1', '123@c.us');
          await engineCalled;
          jest.setSystemTime(at('13:39:40') + 500);
          await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
          finish();
          await expect(first).resolves.toBe(true);
          await store('after', at('13:39:50'));
          lands = true;
          await recovery.flush();

          expect((await messages.find()).map(row => row.waMessageId)).toEqual(['after']);
          expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeUndefined();
        });

        // Counted afresh, a removal failing for a reason of its own would restart its tries at each earlier clear.
        it('goes on counting the failed tries of a removal kept beyond a clear the database ran', async () => {
          await messages.clear();
          Object.assign(service as unknown as Record<string, unknown>, { messageRepository: messages });
          jest.useFakeTimers({
            now: at('13:39:01') + 500,
            doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
          });
          // Rows of the session still to be inserted, none of them landing meanwhile.
          recovery.park('sess-uuid-1:kept', {
            lane: 'send',
            sessionId: 'sess-uuid-1',
            since: at('13:38:00'),
            bytes: () => 1,
            ageCapped: () => false,
            insertsMessages: () => true,
            retry: () => Promise.resolve(false),
            lost: released,
          });
          const find = jest.spyOn(messages, 'find');
          let reached!: () => void;
          let finish!: () => void;
          const engineCalled = new Promise<void>(resolve => (reached = resolve));
          mockEngine.clearChatMessages.mockImplementationOnce(() => {
            reached();
            return new Promise<boolean>(resolve => (finish = () => resolve(true)));
          });

          // The first clear waits on WhatsApp while a second, taken later, ends first and is refused.
          const first = service.clearChatMessages('sess-uuid-1', '123@c.us');
          await engineCalled;
          jest.setSystemTime(at('13:39:40') + 500);
          find.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
          await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
          for (let pass = 1; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) {
            find.mockRejectedValueOnce(new Error('invalid byte sequence'));
            await recovery.flush();
          }
          // The first ends, and the database runs its removal, up to its own earlier cutoff only.
          finish();
          await expect(first).resolves.toBe(true);
          find.mockRejectedValueOnce(new Error('invalid byte sequence'));
          await recovery.flush();

          expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeUndefined();
        });
      });

      it('runs a removal kept while the database was away up to the clear, sparing a message stored since', async () => {
        await messages.clear();
        const seed = async (waMessageId: string, createdAt: string): Promise<void> => {
          await messages.insert({ sessionId: 'sess-uuid-1', chatId: '123@c.us', from: 'a', to: 'b', waMessageId });
          await messages.update({ waMessageId }, { createdAt: () => `'${createdAt}'` });
        };
        await seed('before', '2026-09-29 13:39:00');
        Object.assign(service as unknown as Record<string, unknown>, { messageRepository: messages });
        jest.useFakeTimers({
          now: Date.parse('2026-09-29T13:39:01.500Z'),
          doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
        });
        jest
          .spyOn(messages, 'find')
          .mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
        await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
        expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeDefined();

        // The database answers a while later, after another message of the chat was stored.
        await seed('later', '2026-09-29 13:40:00');
        jest.setSystemTime(Date.parse('2026-09-29T13:41:00.000Z'));
        await recovery.flush();

        expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeUndefined();
        expect((await messages.find()).map(row => row.waMessageId)).toEqual(['later']);
      });

      it('runs up to the later of two clears the database refused that end out of order', async () => {
        await messages.clear();
        const seed = async (waMessageId: string, createdAt: string): Promise<void> => {
          await messages.insert({ sessionId: 'sess-uuid-1', chatId: '123@c.us', from: 'a', to: 'b', waMessageId });
          await messages.update({ waMessageId }, { createdAt: () => `'${createdAt}'` });
        };
        await seed('between', '2026-09-29 13:39:20');
        await seed('later', '2026-09-29 13:39:50');
        Object.assign(service as unknown as Record<string, unknown>, { messageRepository: messages });
        jest.useFakeTimers({
          now: Date.parse('2026-09-29T13:39:01.500Z'),
          doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
        });
        const refused = (): Error => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        const find = jest.spyOn(messages, 'find');
        let reached!: () => void;
        let finish!: () => void;
        const engineCalled = new Promise<void>(resolve => (reached = resolve));
        mockEngine.clearChatMessages.mockImplementationOnce(() => {
          reached();
          return new Promise<boolean>(resolve => (finish = () => resolve(true)));
        });

        // The first clear waits on WhatsApp while a second, taken later, ends first.
        const first = service.clearChatMessages('sess-uuid-1', '123@c.us');
        await engineCalled;
        jest.setSystemTime(Date.parse('2026-09-29T13:39:40.500Z'));
        find.mockRejectedValueOnce(refused());
        await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
        find.mockRejectedValueOnce(refused());
        finish();
        await expect(first).resolves.toBe(true);
        await recovery.flush();

        expect((await messages.find()).map(row => row.waMessageId)).toEqual(['later']);
        expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeUndefined();
      });

      // Aborted so the transaction it ran against could go on: PostgreSQL's documentation says to try it again.
      it('keeps the removal of a cleared chat aborted on a deadlock, to run it again', async () => {
        await messages.clear();
        Object.assign(service as unknown as Record<string, unknown>, { messageRepository: messages });
        jest
          .spyOn(messages, 'find')
          .mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' }));

        await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);

        expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeDefined();
      });

      // Counted afresh at each clear the database refuses, a removal failing for a reason of its own would stay for good.
      it('goes on counting the failed tries of a removal the database refused again', async () => {
        await messages.clear();
        Object.assign(service as unknown as Record<string, unknown>, { messageRepository: messages });
        const refused = (): Error => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        const find = jest.spyOn(messages, 'find');

        find.mockRejectedValueOnce(refused());
        await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
        for (let pass = 1; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) {
          find.mockRejectedValueOnce(new Error('invalid byte sequence'));
          await recovery.flush();
        }
        find.mockRejectedValueOnce(refused());
        await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
        find.mockRejectedValueOnce(new Error('invalid byte sequence'));
        await recovery.flush();

        expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeUndefined();
      });
    });

    it('removes in batches until a short one', async () => {
      (messageRepository.find as jest.Mock).mockResolvedValueOnce(rows(500)).mockResolvedValueOnce(rows(3, 500));

      await service.deleteChat('sess-uuid-1', '123@c.us');

      expect(messageRepository.find).toHaveBeenCalledTimes(2);
      expect(messageRepository.delete).toHaveBeenCalledTimes(2);
      await emitted();
      expect(deletedHooks()).toHaveLength(503);
      // One clear, whatever its batches: every deletion carries the same number.
      const numbers = new Set(deletedHooks().map(([, , options]) => (options as { burstId?: number }).burstId));
      expect([...numbers]).toEqual([expect.any(Number)]);
    });

    it('answers before the message:deleted of the removed rows settle, and fires them one at a time in order', async () => {
      const deleted = holdDeleted();
      (messageRepository.find as jest.Mock).mockResolvedValueOnce(rows(3));

      await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
      await deleted.fired(1);
      // The next one waits until the plugins took this one.
      expect(deletedHooks()).toHaveLength(1);
      const chain = emissions().get('sess-uuid-1');
      deleted.release(0);
      await deleted.fired(2);
      expect(deletedHooks()).toHaveLength(2);
      deleted.release(1);
      await deleted.fired(3);
      deleted.release(2);
      await chain;

      // Each deletion carries the number of its clear, so each plugin gets its budget anew from the first to reach it.
      const burstId = (deletedHooks()[0][2] as { burstId?: number }).burstId;
      expect(burstId).toEqual(expect.any(Number));
      expect(deletedHooks()).toEqual(
        rows(3).map(message => [
          'message:deleted',
          { sessionId: 'sess-uuid-1', message },
          { sessionId: 'sess-uuid-1', source: 'SessionService', waitForRoom: true, burstId },
        ]),
      );
      // Drained, the chain is gone.
      expect(emissions().has('sess-uuid-1')).toBe(false);
    });

    it('fires the rows of a purge that comes while another of the session still fires after them', async () => {
      const deleted = holdDeleted();
      (messageRepository.find as jest.Mock)
        .mockResolvedValueOnce(rows(1, 0))
        .mockResolvedValueOnce(rows(1, 1))
        .mockResolvedValueOnce(rows(1, 2));
      await service.clearChatMessages('sess-uuid-1', '123@c.us');
      await deleted.fired(1);
      await service.deleteChat('sess-uuid-1', '123@c.us');
      deleted.release(0);
      await deleted.fired(2);

      // The first purge's part of the chain is over; a third purge still waits behind the second.
      await service.clearChatMessages('sess-uuid-1', '123@c.us');
      await new Promise(resolve => setImmediate(resolve));
      expect(deletedIds()).toEqual(['row-0', 'row-1']);
      deleted.release(1);
      await deleted.fired(3);
      deleted.release(2);
      await emitted();

      expect(deletedIds()).toEqual(['row-0', 'row-1', 'row-2']);
      expect(emissions().has('sess-uuid-1')).toBe(false);
      // Three purges, three clears: each with a number of its own.
      const numbers = deletedHooks().map(([, , options]) => (options as { burstId?: number }).burstId);
      expect(numbers).toEqual([expect.any(Number), expect.any(Number), expect.any(Number)]);
      expect(new Set(numbers).size).toBe(3);
    });

    it('fires the rows of a removal kept until the database answered the same way, after its replay returns', async () => {
      const deleted = holdDeleted();
      (messageRepository.find as jest.Mock)
        .mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
        .mockResolvedValueOnce(rows(2));
      await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
      expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeDefined();

      await recovery.flush();
      await deleted.fired(1);
      expect(deletedHooks()).toHaveLength(1);
      const chain = emissions().get('sess-uuid-1');
      deleted.release(0);
      await deleted.fired(2);
      deleted.release(1);
      await chain;

      expect(deletedIds()).toEqual(['row-0', 'row-1']);
      expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeUndefined();
      expect(emissions().has('sess-uuid-1')).toBe(false);
    });

    it('keeps the stored rows when the engine declines or fails', async () => {
      mockEngine.clearChatMessages.mockResolvedValueOnce(false);
      await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(false);

      mockEngine.deleteChat.mockRejectedValueOnce(new Error('timed out'));
      await expect(service.deleteChat('sess-uuid-1', '123@c.us')).rejects.toThrow('timed out');

      expect(messageRepository.find).not.toHaveBeenCalled();
      expect(messageRepository.delete).not.toHaveBeenCalled();
      expect(deletedHooks()).toHaveLength(0);
    });

    // #1891: the engine can key a write to the stored newest message, and still decline or fail.
    it.each([
      ['clearChatMessages', 'declines', (id: string, chat: string) => service.clearChatMessages(id, chat)],
      ['deleteChat', 'fails', (id: string, chat: string) => service.deleteChat(id, chat)],
    ] as const)(
      '%s keeps the stored rows when the engine read the stored message and then %s',
      async (method, outcome, run) => {
        (messageRepository.findOne as jest.Mock).mockResolvedValueOnce({
          waMessageId: 'S1',
          chatId: '123@c.us',
          direction: MessageDirection.INCOMING,
          timestamp: 1690000000,
        });
        mockEngine[method].mockImplementationOnce(async (_chat: string, stored?: StoredChatMessageLookup) => {
          await stored?.();
          if (outcome === 'fails') throw new Error('timed out');
          return false;
        });

        const call = run('sess-uuid-1', '123@c.us');
        if (outcome === 'fails') await expect(call).rejects.toThrow('timed out');
        else await expect(call).resolves.toBe(false);

        expect(messageRepository.findOne).toHaveBeenCalled();
        expect(messageRepository.find).not.toHaveBeenCalled();
        expect(messageRepository.delete).not.toHaveBeenCalled();
        expect(deletedHooks()).toHaveLength(0);
      },
    );

    it('a removal the database could not take is kept and runs once it answers, the call succeeding', async () => {
      (messageRepository.find as jest.Mock)
        .mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
        .mockResolvedValue([]);

      await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);
      expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeDefined();
      await recovery.flush();

      expect(messageRepository.find).toHaveBeenCalledTimes(2);
      expect(recovery.get('purge', 'sess-uuid-1:purge:123@c.us')).toBeUndefined();
    });

    it('a kept removal that keeps failing for a reason of its own is given up with a loss logged', async () => {
      (messageRepository.find as jest.Mock)
        .mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
        .mockRejectedValue(new Error('no such column'));
      const logError = jest.spyOn((service as unknown as { logger: { error: jest.Mock } }).logger, 'error');
      await service.clearChatMessages('sess-uuid-1', '123@c.us');

      for (let i = 0; i < 3; i++) await recovery.flush();

      expect(logError).toHaveBeenCalledWith(
        expect.any(String),
        undefined,
        expect.objectContaining({ action: 'chat_purge_lost', reason: 'failures', chatId: '123@c.us' }),
      );
    });

    it('a kept removal survives a restart in the journal, its cutoff with it', () => {
      const record = new KeptChatPurge('k', 'sess-uuid-1', '123@c.us', 1_700_000_000_000, 5, {} as ChatPurgeSteps);

      expect(restoredChatPurge(JSON.parse(JSON.stringify(journalChatPurge(record))))).toEqual({
        sessionId: 'sess-uuid-1',
        chatId: '123@c.us',
        cutoff: 1_700_000_000_000,
        since: 5,
      });
      expect(record.ageCapped()).toBe(false);
    });

    it('a failed removal after the engine succeeded is logged and the call still succeeds', async () => {
      (messageRepository.find as jest.Mock).mockRejectedValueOnce(new Error('db down'));
      const logError = jest.spyOn((service as unknown as { logger: { error: jest.Mock } }).logger, 'error');

      await expect(service.clearChatMessages('sess-uuid-1', '123@c.us')).resolves.toBe(true);

      expect(logError).toHaveBeenCalledWith(
        expect.any(String),
        'db down',
        expect.objectContaining({ action: 'chat_local_purge_failed' }),
      );
    });

    describe('kept in the recovery journal until handed to the plugins', () => {
      let dir: string;
      let path: string;

      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'purge-journal-'));
        path = join(dir, 'recovery-journal.jsonl');
      });

      afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      /** The batches the file keeps for the next start, the last line of each key winning as when it loads. */
      const kept = (): unknown[] => {
        const batches = new Map<string, unknown>();
        for (const line of (existsSync(path) ? readFileSync(path, 'utf8') : '').split('\n').filter(Boolean)) {
          const { l, k, v } = JSON.parse(line) as { l: string; k: string; v?: unknown };
          if (l !== 'deletion') continue;
          if (v === undefined) batches.delete(k);
          else batches.set(k, v);
        }
        return [...batches.values()];
      };

      /** A session service over the mocks above, as the app builds it: with the journal, a drain flag and the loader. */
      const boot = (
        journal: RecoveryJournal,
        { draining = () => false, restored }: { draining?: () => boolean; restored?: Promise<void> } = {},
      ): SessionService =>
        new SessionService(
          repository as never,
          messageRepository as never,
          dataSource as never,
          registry,
          { start: jest.fn(), stop: jest.fn() } as never,
          new SessionErrorStore(),
          new SessionRestrictionStore(),
          {} as never,
          hookManager as never,
          lifecycle,
          lidMappingStore as never,
          configService as never,
          undefined,
          { isShuttingDown: draining } as never,
          webhookService as never,
          journal,
          (restored ? { whenRestored: () => restored } : undefined) as never,
        );
      const chainsOf = (owner: SessionService): Promise<unknown> =>
        Promise.all([...(owner as unknown as { purgeEmissions: Map<string, Promise<void>> }).purgeEmissions.values()]);
      const answerAtOnce = (): void => {
        (hookManager.execute as jest.Mock).mockImplementation((_e: string, data: unknown) =>
          Promise.resolve({ continue: true, data }),
        );
      };

      it('keeps each batch from its delete until every row of it is handed over, through a compaction', async () => {
        const journal = new RecoveryJournal(path);
        const owner = boot(journal);
        const deleted = holdDeleted();
        (messageRepository.find as jest.Mock).mockResolvedValueOnce(rows(500)).mockResolvedValueOnce(rows(1, 500));

        await owner.deleteChat('sess-uuid-1', '123@c.us');

        // Both batches are kept once their rows are gone, each with the four columns of its rows and its session.
        const batches = [
          { s: 'sess-uuid-1', r: rows(500) },
          { s: 'sess-uuid-1', r: rows(1, 500) },
        ];
        expect(kept()).toEqual(batches);
        // Once the file grew well past what is kept it is written again with only that: the batches still are.
        journal.put('copy', 'large', 'x'.repeat(2 * 1024 * 1024));
        journal.del('copy', 'large');
        journal.put('copy', 'small', 1);
        expect(readFileSync(path, 'utf8')).not.toContain('large');
        expect(kept()).toEqual(batches);

        for (let i = 0; i < 500; i++) {
          await deleted.fired(i + 1);
          deleted.release(i);
        }
        await deleted.fired(501);
        // The first batch is handed over whole and leaves; the second, its row held, stays.
        expect(kept()).toEqual([batches[1]]);
        deleted.release(500);
        await chainsOf(owner);

        expect(kept()).toEqual([]);
        expect(readFileSync(path, 'utf8')).toBe('');
        journal.close();
      });

      it('holds a removal kept again in the journal through its write, as the process may stop at it', async () => {
        const journal = new RecoveryJournal(path);
        recovery = new RecoveryQueue({ ...recoveryQueueOptions(false, 0), journal });
        const owner = boot(journal);
        // Rows of the session still to be inserted, none of them landing meanwhile.
        recovery.park('sess-uuid-1:kept', {
          lane: 'send',
          sessionId: 'sess-uuid-1',
          since: Date.now(),
          bytes: () => 1,
          ageCapped: () => false,
          insertsMessages: () => true,
          retry: () => Promise.resolve(false),
          lost: () => undefined,
        });
        /** The removals the file keeps for the next start, the last line of each key winning as when it loads. */
        const purges = (): string[] => {
          const keys = new Set<string>();
          for (const line of readFileSync(path, 'utf8').split('\n').filter(Boolean)) {
            const { l, k, v } = JSON.parse(line) as { l: string; k: string; v?: unknown };
            if (l !== 'purge') continue;
            if (v === undefined) keys.delete(k);
            else keys.add(k);
          }
          return [...keys];
        };
        await owner.clearChatMessages('sess-uuid-1', '123@c.us');
        expect(purges()).toEqual(['sess-uuid-1:purge:123@c.us']);

        // The process stops as the removal of the next clear is written.
        const put = journal.put.bind(journal);
        jest.spyOn(journal, 'put').mockImplementation((lane, key, value) => {
          if (lane === 'purge') throw new Error('stopped');
          return put(lane, key, value);
        });
        await owner.clearChatMessages('sess-uuid-1', '123@c.us');

        expect(purges()).toEqual(['sess-uuid-1:purge:123@c.us']);
        journal.close();
      });

      it('leaves what a stop cuts short to the next start, which hands it over whole once the plugins are back', async () => {
        let draining = false;
        const journal = new RecoveryJournal(path);
        const first = boot(journal, { draining: () => draining });
        const deleted = holdDeleted();
        (messageRepository.find as jest.Mock).mockResolvedValueOnce(rows(3));
        await first.clearChatMessages('sess-uuid-1', '123@c.us');
        await deleted.fired(1);
        deleted.release(0);
        await deleted.fired(2);
        const clear = (deletedHooks()[0][2] as { burstId: number }).burstId;

        // The stop begins with the second row in flight; from then on the plugins answer at once, as once torn down.
        draining = true;
        answerAtOnce();
        deleted.release(1);
        await chainsOf(first);
        expect(deletedIds()).toEqual(['row-0', 'row-1']);
        expect(kept()).toEqual([{ s: 'sess-uuid-1', r: rows(3) }]);
        journal.close();

        // The next start, over the same file, with the session deleted meanwhile.
        (hookManager.execute as jest.Mock).mockClear();
        (repository.findOne as jest.Mock).mockResolvedValue(null);
        let restore!: () => void;
        const second = boot(new RecoveryJournal(path), { restored: new Promise<void>(resolve => (restore = resolve)) });
        const replayed = holdDeleted();
        second.onApplicationBootstrap();
        await new Promise(resolve => setImmediate(resolve));
        // Nothing reaches the plugins before the boot restore brought them back.
        expect(deletedHooks()).toEqual([]);

        restore();
        for (let i = 0; i < 3; i++) {
          await replayed.fired(i + 1);
          expect(kept()).toHaveLength(1);
          replayed.release(i);
        }
        await chainsOf(second);

        // The whole batch, the row handed over before the stop included, under a clear number of its own, each told
        // when a sandboxed plugin is done with it.
        const burstId = (deletedHooks()[0][2] as { burstId: number }).burstId;
        expect(burstId).toEqual(expect.any(Number));
        expect(burstId).not.toBe(clear);
        expect(deletedHooks()).toEqual(
          rows(3).map(message => [
            'message:deleted',
            { sessionId: 'sess-uuid-1', message },
            {
              sessionId: 'sess-uuid-1',
              source: 'SessionService',
              waitForRoom: true,
              burstId,
              onDispatch: expect.any(Function) as unknown,
            },
          ]),
        );
        expect(readFileSync(path, 'utf8')).toBe('');
      });

      it('hands the kept batches over in the order each session kept them, and lets go of an entry holding none', async () => {
        const row = (id: string, sessionId: string) => ({ id, waMessageId: `wa-${id}`, chatId: '123@c.us', sessionId });
        const entries: Array<[string, unknown]> = [
          ['one', { s: 'sess-a', r: [row('a0', 'sess-a'), row('a1', 'sess-a')] }],
          ['no rows', { s: 'sess-a' }],
          ['two', { s: 'sess-b', r: [row('b0', 'sess-b')] }],
          ['three', { s: 'sess-a', r: [row('a2', 'sess-a')] }],
          ['no row id', { s: 'sess-b', r: [{ waMessageId: 'wa-b1' }] }],
        ];
        writeFileSync(path, entries.map(([k, v]) => `${JSON.stringify({ l: 'deletion', k, v })}\n`).join(''));
        let restore!: () => void;
        const owner = boot(new RecoveryJournal(path), { restored: new Promise<void>(resolve => (restore = resolve)) });
        const replayed = holdDeleted();
        owner.onApplicationBootstrap();
        restore();
        for (let i = 0; i < 4; i++) {
          await replayed.fired(i + 1);
          replayed.release(i);
        }
        await chainsOf(owner);

        const of = (sessionId: string): string[] =>
          deletedHooks()
            .filter(([, data]) => (data as { sessionId: string }).sessionId === sessionId)
            .map(([, data]) => (data as { message: { id: string } }).message.id);
        expect(of('sess-a')).toEqual(['a0', 'a1', 'a2']);
        expect(of('sess-b')).toEqual(['b0']);
        expect(deletedHooks()).toHaveLength(4);
        expect(readFileSync(path, 'utf8')).toBe('');
      });

      it('says at a stop how many batches it leaves in the journal for the next start', async () => {
        const journal = new RecoveryJournal(path);
        const owner = boot(journal);
        holdDeleted();
        (messageRepository.find as jest.Mock).mockResolvedValueOnce(rows(500)).mockResolvedValueOnce(rows(1, 500));
        await owner.deleteChat('sess-uuid-1', '123@c.us');
        const warn = jest.spyOn(LoggerService.prototype, 'warn');

        await owner.onModuleDestroy();

        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("cleared chats' deletions not yet handed to plugins"),
          expect.objectContaining({ action: 'recovery_journal_kept', records: 2 }),
        );
        expect(kept()).toHaveLength(2);
        warn.mockRestore();
        journal.close();
      });

      it('hands every deletion over from memory when the journal cannot be written, a stop included', async () => {
        // A directory where the file should be: nothing can be written there, as on a full or read-only volume.
        mkdirSync(path);
        const journal = new RecoveryJournal(path);
        const put = jest.spyOn(journal, 'put');
        const owner = boot(journal, { draining: () => true });
        (messageRepository.find as jest.Mock).mockResolvedValueOnce(rows(500)).mockResolvedValueOnce(rows(3, 500));

        await owner.deleteChat('sess-uuid-1', '123@c.us');
        await chainsOf(owner);

        expect(put.mock.results.map(result => result.value as unknown)).toEqual([false, false]);
        expect(deletedIds()).toEqual(rows(503).map(row => row.id));
      });
    });
  });

  // ── the stored newest message a chat write falls back to (#1891) ──

  describe('stored last message lookup', () => {
    /** The spellings of the engine's number a stored row can name its own side by. */
    const ownIds = [`${OWN_PHONE}@c.us`, `${OWN_PHONE}@s.whatsapp.net`, OWN_PHONE];

    beforeEach(async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
    });

    /** The lookup the service handed the engine for `run`, called once. */
    const lookupOf = async (
      method: 'markUnread' | 'clearChatMessages' | 'deleteChat' | 'sendSeen',
      run: () => Promise<unknown>,
      whoever?: boolean,
    ): Promise<unknown> => {
      mockEngine[method].mockResolvedValueOnce(false);
      await run();
      const calls = mockEngine[method].mock.calls as unknown[][];
      const lookup = calls[calls.length - 1].find(arg => typeof arg === 'function') as StoredChatMessageLookup;
      return lookup(whoever);
    };
    const whereOf = (): unknown =>
      ((messageRepository.findOne as jest.Mock).mock.calls as [{ where: unknown }][])[0][0].where;

    it("reads a 1:1 chat's newest stored message under every id form of it", async () => {
      (lidMappingStore.findLidsForPhone as jest.Mock).mockResolvedValue(['999']);
      (messageRepository.findOne as jest.Mock).mockResolvedValueOnce({
        waMessageId: 'S1',
        chatId: '123@c.us',
        direction: MessageDirection.OUTGOING,
        author: null,
        timestamp: 1690000000,
      });

      // The chat's lid comes from the table-backed lookup, which the engine's cache can lack.
      await expect(lookupOf('markUnread', () => service.markUnread('sess-uuid-1', '123@c.us'))).resolves.toEqual({
        id: 'S1',
        fromMe: true,
        timestamp: 1690000000,
        lid: '999@lid',
      });
      const base = {
        sessionId: 'sess-uuid-1',
        chatId: In(['123@c.us', '123@s.whatsapp.net', '999@lid']),
        waMessageId: Not(IsNull()),
        timestamp: Not(IsNull()),
      };
      expect(whereOf()).toEqual([
        { ...base, direction: MessageDirection.INCOMING, to: In(ownIds) },
        { ...base, direction: MessageDirection.OUTGOING, from: In(ownIds) },
      ]);
      expect(messageRepository.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ order: { timestamp: 'DESC', createdAt: 'DESC' } }),
      );
    });

    it('in a group, takes an own message or a received one with its sender, and its lid from the table', async () => {
      (lidMappingStore.findLidsForPhone as jest.Mock).mockImplementation((phone: string) =>
        Promise.resolve(phone === '628222' ? ['555'] : []),
      );
      (messageRepository.findOne as jest.Mock).mockResolvedValueOnce({
        waMessageId: 'G1',
        chatId: '1234567890-123@g.us',
        direction: MessageDirection.INCOMING,
        author: '628222@c.us',
        timestamp: 1690000001,
      });

      await expect(
        lookupOf('clearChatMessages', () => service.clearChatMessages('sess-uuid-1', '1234567890-123@g.us')),
      ).resolves.toEqual({
        id: 'G1',
        fromMe: false,
        author: '628222@c.us',
        authorLid: '555@lid',
        timestamp: 1690000001,
      });
      expect(lidMappingStore.findLidsForPhone).toHaveBeenCalledWith('628222');
      const base = {
        sessionId: 'sess-uuid-1',
        chatId: In(['1234567890-123@g.us']),
        waMessageId: Not(IsNull()),
        timestamp: Not(IsNull()),
      };
      expect(whereOf()).toEqual([
        { ...base, direction: MessageDirection.INCOMING, to: In(ownIds), author: Not(IsNull()) },
        { ...base, direction: MessageDirection.OUTGOING, from: In(ownIds) },
      ]);
    });

    it('takes the lid the row is filed under when the table maps the phone to two, and no row filed under the phone', async () => {
      (lidMappingStore.findLidsForPhone as jest.Mock).mockResolvedValue(['998', '999']);
      const row = (chatId: string) => ({
        waMessageId: 'S1',
        chatId,
        direction: MessageDirection.INCOMING,
        author: null,
        timestamp: 1690000000,
      });
      (messageRepository.findOne as jest.Mock).mockResolvedValueOnce(row('999@lid'));
      await expect(lookupOf('markUnread', () => service.markUnread('sess-uuid-1', '123@c.us'))).resolves.toEqual({
        id: 'S1',
        fromMe: false,
        timestamp: 1690000000,
        lid: '999@lid',
      });

      // Filed under the phone, the row names neither lid, and either would be a guess: no write is keyed to it.
      (messageRepository.findOne as jest.Mock).mockResolvedValueOnce(row('123@c.us'));
      await expect(lookupOf('markUnread', () => service.markUnread('sess-uuid-1', '123@c.us'))).resolves.toBeNull();
    });

    it('takes no group message whose sender the table maps to two lids, and keeps the cache to a sender with none', async () => {
      (lidMappingStore.findLidsForPhone as jest.Mock).mockImplementation((phone: string) =>
        Promise.resolve(phone === '628222' ? ['554', '555'] : []),
      );
      const row = (author: string) => ({
        waMessageId: 'G1',
        chatId: '1234567890-123@g.us',
        direction: MessageDirection.INCOMING,
        author,
        timestamp: 1690000001,
      });
      (messageRepository.findOne as jest.Mock).mockResolvedValueOnce(row('628222@c.us'));
      await expect(
        lookupOf('clearChatMessages', () => service.clearChatMessages('sess-uuid-1', '1234567890-123@g.us')),
      ).resolves.toBeNull();

      // A sender the table maps to no lid keeps its row: the engine falls back to the lid it knows, if any.
      (messageRepository.findOne as jest.Mock).mockResolvedValueOnce(row('628333@c.us'));
      await expect(
        lookupOf('clearChatMessages', () => service.clearChatMessages('sess-uuid-1', '1234567890-123@g.us')),
      ).resolves.toEqual({ id: 'G1', fromMe: false, author: '628333@c.us', timestamp: 1690000001 });
    });

    it('for a read receipt, takes only a received message', async () => {
      await expect(lookupOf('sendSeen', () => service.sendSeen('sess-uuid-1', '123@c.us'))).resolves.toBeNull();
      expect(whereOf()).toEqual([expect.objectContaining({ direction: MessageDirection.INCOMING, to: In(ownIds) })]);
    });

    it('for the unread mark a read undoes, takes the newest message whoever sent it', async () => {
      await lookupOf('sendSeen', () => service.sendSeen('sess-uuid-1', '123@c.us'), true);
      expect(whereOf()).toEqual([
        expect.objectContaining({ direction: MessageDirection.INCOMING, to: In(ownIds) }),
        expect.objectContaining({ direction: MessageDirection.OUTGOING, from: In(ownIds) }),
      ]);
    });

    // The query itself, on a real database: the id-form `In`, the group sender rule and the ordering.
    describe('against a real database', () => {
      let db: DataSource;
      let messages: Repository<Message>;

      beforeAll(async () => {
        db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Message], synchronize: true });
        await db.initialize();
        messages = db.getRepository(Message);
        const row = (
          chatId: string,
          waMessageId: string | null,
          direction: MessageDirection,
          timestamp: number,
          author?: string,
        ) => {
          const sent = direction === MessageDirection.OUTGOING;
          return {
            sessionId: 'sess-uuid-1',
            chatId,
            waMessageId,
            direction,
            timestamp,
            author,
            from: sent ? `${OWN_PHONE}@c.us` : chatId,
            to: sent ? chatId : `${OWN_PHONE}@c.us`,
          };
        };
        await messages.insert([
          row('123@c.us', 'OUT', MessageDirection.OUTGOING, 100),
          row('999@lid', 'IN', MessageDirection.INCOMING, 200),
          row('123@c.us', null, MessageDirection.INCOMING, 300),
          row('777@c.us', 'OTHER', MessageDirection.INCOMING, 400),
          row('1-2@g.us', 'G-ANON', MessageDirection.INCOMING, 500),
          row('1-2@g.us', 'G-OWN', MessageDirection.OUTGOING, 300),
          row('1-2@g.us', 'G-IN', MessageDirection.INCOMING, 250, '628222@c.us'),
          row('456@c.us', 'TWO-OLD', MessageDirection.OUTGOING, 100),
          row('462@lid', 'TWO-NEW', MessageDirection.INCOMING, 200),
          row('461@lid', 'TWO-OLDER', MessageDirection.INCOMING, 50),
          row('782@lid', 'PHONE-OLD', MessageDirection.INCOMING, 100),
          row('789@c.us', 'PHONE-NEW', MessageDirection.OUTGOING, 200),
          row('3-4@g.us', 'AMBIGUOUS-OWN', MessageDirection.OUTGOING, 100),
          row('3-4@g.us', 'AMBIGUOUS-IN', MessageDirection.INCOMING, 200, '628333@c.us'),
        ] as QueryDeepPartialEntity<Message>[]);
      });

      afterAll(async () => {
        await db.destroy();
      });

      beforeEach(() => {
        Object.assign(service as unknown as Record<string, unknown>, { messageRepository: messages });
        const lids: Record<string, string[]> = {
          123: ['999'],
          456: ['461', '462'],
          789: ['781', '782'],
          628333: ['5551', '5552'],
        };
        (lidMappingStore.findLidsForPhone as jest.Mock).mockImplementation((phone: string) =>
          Promise.resolve(lids[phone] ?? []),
        );
      });

      it("finds a 1:1 chat's newest message under its lid twin and skips rows without an id", async () => {
        await expect(lookupOf('markUnread', () => service.markUnread('sess-uuid-1', '123@c.us'))).resolves.toEqual({
          id: 'IN',
          fromMe: false,
          timestamp: 200,
          lid: '999@lid',
        });
      });

      it('takes the lid the newest row is filed under when the phone maps to two', async () => {
        await expect(lookupOf('markUnread', () => service.markUnread('sess-uuid-1', '456@c.us'))).resolves.toEqual({
          id: 'TWO-NEW',
          fromMe: false,
          timestamp: 200,
          lid: '462@lid',
        });
      });

      it('takes no message filed under a phone the table maps to two lids, nor one from a sender it maps to two', async () => {
        await expect(lookupOf('markUnread', () => service.markUnread('sess-uuid-1', '789@c.us'))).resolves.toBeNull();
        await expect(
          lookupOf('clearChatMessages', () => service.clearChatMessages('sess-uuid-1', '3-4@g.us')),
        ).resolves.toBeNull();
        await expect(lookupOf('sendSeen', () => service.sendSeen('sess-uuid-1', '3-4@g.us'))).resolves.toBeNull();
      });

      it('in a group, skips a received message without its sender, and a receipt takes only a received one', async () => {
        await expect(
          lookupOf('clearChatMessages', () => service.clearChatMessages('sess-uuid-1', '1-2@g.us')),
        ).resolves.toMatchObject({ id: 'G-OWN', fromMe: true, timestamp: 300 });
        await expect(lookupOf('sendSeen', () => service.sendSeen('sess-uuid-1', '1-2@g.us'))).resolves.toMatchObject({
          id: 'G-IN',
          fromMe: false,
          author: '628222@c.us',
          timestamp: 250,
        });
      });
    });

    it('is not read until the engine asks for it', async () => {
      mockEngine.deleteChat.mockResolvedValueOnce(false);
      await service.deleteChat('sess-uuid-1', '123@c.us');
      expect(messageRepository.findOne).not.toHaveBeenCalled();
    });
  });

  // ── sendChatState (typing/recording/paused) ───────────────────────

  describe('sendChatState', () => {
    it('should delegate to engine.sendChatState with the chatId and state', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');

      await service.sendChatState('sess-uuid-1', '123@c.us', 'typing');

      expect(mockEngine.sendChatState).toHaveBeenCalledWith('123@c.us', 'typing');
    });

    it('does not publish global presence when a chat indicator is cleared', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      await service.setOnlinePresence('sess-uuid-1', true);
      mockEngine.setOnlinePresence.mockClear();

      await service.sendChatState('sess-uuid-1', '123@c.us', 'paused');

      expect(mockEngine.sendChatState).toHaveBeenCalledWith('123@c.us', 'paused');
      expect(mockEngine.setOnlinePresence).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when session is not started', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);

      await expect(service.sendChatState('sess-uuid-1', '123@c.us', 'typing')).rejects.toThrow(BadRequestException);
    });
  });

  // ── setOnlinePresence (own global presence) ───────────────────────

  describe('setOnlinePresence', () => {
    it('delegates the availability flag to the engine', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');

      await service.setOnlinePresence('sess-uuid-1', false);

      expect(mockEngine.setOnlinePresence).toHaveBeenCalledWith(false);
    });

    it('throws BadRequestException when the session is not started', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);

      await expect(service.setOnlinePresence('sess-uuid-1', true)).rejects.toThrow(BadRequestException);
    });

    it('does not remember a preference the engine refused to publish', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      mockEngine.setOnlinePresence.mockRejectedValueOnce(new Error('no name'));

      await expect(service.setOnlinePresence('sess-uuid-1', true)).rejects.toThrow('no name');

      mockEngine.setOnlinePresence.mockClear();
      const callbacks = (mockEngine.initialize.mock.calls as [EngineEventCallbacks][])[0][0];
      callbacks.onReady!('628123', 'Alice');
      await new Promise(resolve => setImmediate(resolve));

      expect(mockEngine.setOnlinePresence).not.toHaveBeenCalled();
    });
  });

  // ── onMessageRevoked (no localized string) ────────────────────────

  describe('onMessageRevoked callback', () => {
    it('persists an empty body with type "revoked" and emits no localized string', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (messageRepository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');

      // Grab the callbacks object passed to engine.initialize.
      const initializeCall = mockEngine.initialize.mock.calls[0] as unknown[];
      const callbacks = initializeCall[0] as {
        onMessageRevoked: (m: { id: string; type: string; body: string }) => void;
      };

      const revoked = {
        id: 'WA_MSG_1',
        chatId: '123@c.us',
        from: '123@c.us',
        to: 'me@c.us',
        type: 'revoked' as const,
        body: '' as const,
        timestamp: 1700000000,
      };

      callbacks.onMessageRevoked(revoked);
      // Allow the queued revoke on the message's mutation chain to run.
      await new Promise(resolve => setImmediate(resolve));

      // The stored update must carry an EMPTY body and the 'revoked' type — no display string.
      expect(messageRepository.update).toHaveBeenCalledWith(
        { sessionId: 'sess-uuid-1', waMessageId: 'WA_MSG_1' },
        { body: '', type: 'revoked', metadata: null, mediaPath: null, mediaMimetype: null },
      );

      // The structured payload emitted to clients must not contain any localized text.
      expect(eventsGateway.emitMessageRevoked).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({
          id: 'WA_MSG_1',
          type: 'revoked',
          body: '',
        }),
      );
      const revokedCall = (eventsGateway.emitMessageRevoked as jest.Mock).mock.calls[0] as unknown[];
      const emittedPayload = revokedCall[1] as { body: string };
      expect(emittedPayload.body).toBe('');
    });
  });

  // ── onMessageEdited ───────────────────────────────────────────────

  describe('onMessageEdited callback', () => {
    const startAndCaptureEditCallback = async (): Promise<NonNullable<EngineEventCallbacks['onMessageEdited']>> => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const initializeCall = mockEngine.initialize.mock.calls[0] as unknown[];
      const callbacks = initializeCall[0] as EngineEventCallbacks;
      return callbacks.onMessageEdited!;
    };

    const edited = (body = 'New edited text') => ({
      messageId: 'WA_MSG_EDIT_1',
      chatId: '123@c.us',
      body,
      senderId: '123@c.us',
      from: '123@c.us',
      to: '456@c.us',
      fromMe: false,
      isGroup: false,
      type: 'text' as const,
      hasMedia: false,
      timestamp: 1700000005,
    });

    it('persists the body before emitting the WebSocket and webhook event', async () => {
      let releaseUpdate!: () => void;
      (messageRepository.update as jest.Mock).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseUpdate = () => resolve({ affected: 1 });
          }),
      );
      const onMessageEdited = await startAndCaptureEditCallback();

      onMessageEdited(edited());
      await new Promise(resolve => setImmediate(resolve));

      // No row is read back here, so the edit lands only on the row it claims: its chat (in each dialect) and side,
      // with no engine ref, or with the ref of an API send delivered to another chat than its caller addressed.
      expect(messageRepository.update).toHaveBeenCalledWith(
        {
          sessionId: 'sess-uuid-1',
          waMessageId: 'WA_MSG_EDIT_1',
          chatId: expect.objectContaining({
            _type: 'raw',
            _objectLiteralParameters: { claimedChats: ['123@c.us', '123@s.whatsapp.net', '123@hosted'] },
          }) as unknown,
          direction: 'incoming',
          type: Not('revoked'),
          body: Or(Not('New edited text'), IsNull()),
        },
        { body: 'New edited text' },
      );
      expect(eventsGateway.emitMessageEdited).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalledWith('sess-uuid-1', 'message.edited', expect.anything());

      releaseUpdate();
      await new Promise(resolve => setImmediate(resolve));

      expect(webhookService.dispatch).toHaveBeenCalledWith(
        'sess-uuid-1',
        'message.edited',
        expect.objectContaining({
          messageId: 'WA_MSG_EDIT_1',
          body: 'New edited text',
        }),
      );

      expect(eventsGateway.emitMessageEdited).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({
          messageId: 'WA_MSG_EDIT_1',
          body: 'New edited text',
        }),
      );
    });

    it('serializes rapid edits so the latest body cannot be overwritten by an older slow update', async () => {
      const releases: Array<() => void> = [];
      (messageRepository.update as jest.Mock).mockImplementation(
        () =>
          new Promise(resolve => {
            releases.push(() => resolve({ affected: 1 }));
          }),
      );
      const onMessageEdited = await startAndCaptureEditCallback();

      onMessageEdited(edited('first edit'));
      onMessageEdited(edited('second edit'));
      await new Promise(resolve => setImmediate(resolve));

      expect(messageRepository.update).toHaveBeenCalledTimes(1);
      expect(eventsGateway.emitMessageEdited).not.toHaveBeenCalled();

      releases[0]();
      await new Promise(resolve => setImmediate(resolve));
      expect(messageRepository.update).toHaveBeenCalledTimes(2);
      expect(eventsGateway.emitMessageEdited).toHaveBeenCalledTimes(1);

      releases[1]();
      await new Promise(resolve => setImmediate(resolve));
      const payloads = (eventsGateway.emitMessageEdited as jest.Mock).mock.calls.map(
        call => (call as [string, { body: string }])[1].body,
      );
      expect(payloads).toEqual(['first edit', 'second edit']);
    });

    it('drops an edit with no target id before any persistence or notification', async () => {
      const onMessageEdited = await startAndCaptureEditCallback();

      onMessageEdited({ ...edited(), messageId: '' });
      await new Promise(resolve => setImmediate(resolve));

      expect(messageRepository.update).not.toHaveBeenCalled();
      expect(eventsGateway.emitMessageEdited).not.toHaveBeenCalled();
      expect(webhookService.dispatch).not.toHaveBeenCalledWith('sess-uuid-1', 'message.edited', expect.anything());
    });

    it('still reports a real edit occurrence when the best-effort database update fails', async () => {
      (messageRepository.update as jest.Mock).mockRejectedValueOnce(new Error('database unavailable'));
      const onMessageEdited = await startAndCaptureEditCallback();

      onMessageEdited(edited());
      await new Promise(resolve => setImmediate(resolve));

      expect(eventsGateway.emitMessageEdited).toHaveBeenCalledTimes(1);
      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'message.edited', edited());
    });
  });

  // ── recordOutboundMessageEdit (REST outbound edit -> the same mutation queue) ──

  describe('recordOutboundMessageEdit', () => {
    const startAndCaptureEditCallback = async (): Promise<NonNullable<EngineEventCallbacks['onMessageEdited']>> => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const initializeCall = mockEngine.initialize.mock.calls[0] as unknown[];
      const callbacks = initializeCall[0] as EngineEventCallbacks;
      return callbacks.onMessageEdited!;
    };

    const inboundEdit = {
      messageId: 'WA_MSG_EDIT_1',
      chatId: '123@c.us',
      body: 'inbound edit',
      senderId: '123@c.us',
      from: '123@c.us',
      to: '456@c.us',
      fromMe: false,
      isGroup: false,
      type: 'text' as const,
      hasMedia: false,
      timestamp: 1700000005,
    };

    it('serializes the outbound write with a queued inbound edit on the same message', async () => {
      const releases: Array<() => void> = [];
      (messageRepository.update as jest.Mock).mockImplementation(
        () =>
          new Promise(resolve => {
            releases.push(() => resolve({ affected: 1 }));
          }),
      );
      const onMessageEdited = await startAndCaptureEditCallback();

      // The inbound edit lands first; the REST outbound edit for the same message must queue BEHIND
      // it instead of racing the row directly (latest-write-wins across both directions).
      onMessageEdited(inboundEdit);
      const outbound = (lifecycle as unknown as { messages: MessageProjector }).messages.recordOutboundMessageEdit(
        'sess-uuid-1',
        'WA_MSG_EDIT_1',
        'outbound edit',
      );
      await new Promise(resolve => setImmediate(resolve));

      expect(messageRepository.update).toHaveBeenCalledTimes(1); // only the inbound write started

      releases[0]();
      await new Promise(resolve => setImmediate(resolve)); // chain advances to the queued outbound write

      expect(messageRepository.update).toHaveBeenCalledTimes(2);

      releases[1]();
      await outbound; // resolves once its own queued write has run

      const bodies = (messageRepository.update as jest.Mock).mock.calls.map(
        call => (call as [unknown, { body: string }])[1].body,
      );
      expect(bodies).toEqual(['inbound edit', 'outbound edit']);
    });

    it('is best-effort: a missing row / failed write does not reject the request', async () => {
      (messageRepository.update as jest.Mock).mockRejectedValueOnce(new Error('db down'));

      await expect(
        (lifecycle as unknown as { messages: MessageProjector }).messages.recordOutboundMessageEdit(
          'sess-uuid-1',
          'GONE',
          'x',
        ),
      ).resolves.toBeUndefined();
    });
  });

  // ── onGroupEvent ──────────────────────────────────────────────────

  describe('onGroupEvent callback', () => {
    const startAndCaptureGroupCallback = async (): Promise<NonNullable<EngineEventCallbacks['onGroupEvent']>> => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const initializeCall = mockEngine.initialize.mock.calls[0] as unknown[];
      const callbacks = initializeCall[0] as EngineEventCallbacks;
      return callbacks.onGroupEvent!;
    };

    const groupEvent = (over: Partial<GroupEvent> = {}): GroupEvent => ({
      kind: 'join',
      groupId: '120363@g.us',
      actorId: '628444@c.us',
      participantIds: ['628111@c.us'],
      timestamp: 1700000900,
      ...over,
    });

    it('dispatches a join as group.join to BOTH the webhook stream and the socket room', async () => {
      const onGroupEvent = await startAndCaptureGroupCallback();

      onGroupEvent(groupEvent());

      const payload = {
        groupId: '120363@g.us',
        participantIds: ['628111@c.us'],
        timestamp: 1700000900,
        actorId: '628444@c.us',
      };
      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'group.join', payload);
      expect(eventsGateway.emitGroupJoin).toHaveBeenCalledWith('sess-uuid-1', payload);
      expect(eventsGateway.emitGroupLeave).not.toHaveBeenCalled();
      expect(eventsGateway.emitGroupUpdate).not.toHaveBeenCalled();
    });

    it('dispatches a join request as group.join_request — the join-approval queue grew', async () => {
      const onGroupEvent = await startAndCaptureGroupCallback();

      onGroupEvent(groupEvent({ kind: 'join_request' }));

      const payload = {
        groupId: '120363@g.us',
        participantIds: ['628111@c.us'],
        timestamp: 1700000900,
        actorId: '628444@c.us',
      };
      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'group.join_request', payload);
      expect(eventsGateway.emitGroupJoinRequest).toHaveBeenCalledWith('sess-uuid-1', payload);
      // A request to join is NOT a join: the two names must never cross.
      expect(eventsGateway.emitGroupJoin).not.toHaveBeenCalled();
    });

    it('dispatches a leave as group.leave', async () => {
      const onGroupEvent = await startAndCaptureGroupCallback();

      onGroupEvent(groupEvent({ kind: 'leave' }));

      expect(webhookService.dispatch).toHaveBeenCalledWith(
        'sess-uuid-1',
        'group.leave',
        expect.objectContaining({ groupId: '120363@g.us', participantIds: ['628111@c.us'] }),
      );
      expect(eventsGateway.emitGroupLeave).toHaveBeenCalledTimes(1);
      expect(eventsGateway.emitGroupJoin).not.toHaveBeenCalled();
    });

    it('dispatches an update as group.update, carrying the changes delta', async () => {
      const onGroupEvent = await startAndCaptureGroupCallback();

      onGroupEvent(
        groupEvent({ kind: 'update', participantIds: [], changes: { subject: 'New name', announce: true } }),
      );

      expect(webhookService.dispatch).toHaveBeenCalledWith(
        'sess-uuid-1',
        'group.update',
        expect.objectContaining({
          groupId: '120363@g.us',
          participantIds: [],
          changes: { subject: 'New name', announce: true },
          timestamp: 1700000900,
        }),
      );
      expect(eventsGateway.emitGroupUpdate).toHaveBeenCalledWith(
        'sess-uuid-1',
        expect.objectContaining({ changes: { subject: 'New name', announce: true } }),
      );
      expect(eventsGateway.emitGroupJoin).not.toHaveBeenCalled();
    });

    it('omits the actorId/changes keys entirely when the engine did not report them', async () => {
      const onGroupEvent = await startAndCaptureGroupCallback();

      onGroupEvent({ kind: 'join', groupId: '120363@g.us', participantIds: [], timestamp: 1700000901 });

      const dispatchCalls = (webhookService.dispatch as jest.Mock).mock.calls as Array<
        [string, string, Record<string, unknown>]
      >;
      const dispatched = dispatchCalls.find(call => call[1] === 'group.join')?.[2];
      expect(dispatched).toEqual({ groupId: '120363@g.us', participantIds: [], timestamp: 1700000901 });
      // Absent, not explicit-undefined: consumers diffing on key presence see no actor/delta at all.
      expect(Object.keys(dispatched ?? {})).toEqual(['groupId', 'participantIds', 'timestamp']);
    });

    it('drops the event when it arrives from a stale (superseded) engine', async () => {
      const onGroupEvent = await startAndCaptureGroupCallback();
      // A newer engine now owns the id (restart/reconnect window): the captured callback is stale.
      const engines = (service as unknown as { engines: Map<string, unknown> }).engines;
      engines.set('sess-uuid-1', { marker: 'engine-B' });
      (webhookService.dispatch as jest.Mock).mockClear();

      onGroupEvent(groupEvent());

      expect(webhookService.dispatch).not.toHaveBeenCalled();
      expect(eventsGateway.emitGroupJoin).not.toHaveBeenCalled();
      expect(eventsGateway.emitGroupLeave).not.toHaveBeenCalled();
      expect(eventsGateway.emitGroupUpdate).not.toHaveBeenCalled();
    });
  });

  // ── onCall ────────────────────────────────────────────────────────

  describe('onCall callback', () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    const startAndCaptureCallCallback = async (
      config: Record<string, unknown> = {},
    ): Promise<NonNullable<EngineEventCallbacks['onCall']>> => {
      const session = createMockSession({ config });
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      const initializeCall = mockEngine.initialize.mock.calls[0] as unknown[];
      const callbacks = initializeCall[0] as EngineEventCallbacks;
      return callbacks.onCall!;
    };

    const callEvent = (over: Partial<IncomingCallEvent> = {}): IncomingCallEvent => ({
      callId: 'CALL1',
      from: '628111@c.us',
      isVideo: false,
      isGroup: false,
      timestamp: 1700000900,
      ...over,
    });

    it('dispatches call.received to BOTH the webhook stream and the socket room', async () => {
      const onCall = await startAndCaptureCallCallback();

      onCall(callEvent());

      const payload = {
        callId: 'CALL1',
        from: '628111@c.us',
        isVideo: false,
        isGroup: false,
        timestamp: 1700000900,
      };
      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'call.received', payload);
      expect(eventsGateway.emitCallReceived).toHaveBeenCalledWith('sess-uuid-1', payload);
    });

    it('auto-rejects via the engine when config.autoRejectCalls is strictly true', async () => {
      const onCall = await startAndCaptureCallCallback({ autoRejectCalls: true });

      onCall(callEvent());
      await flush();

      expect(mockEngine.rejectCall).toHaveBeenCalledWith('CALL1');
      // The event is still emitted — auto-reject never suppresses dispatch.
      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'call.received', expect.anything());
    });

    it.each([{ autoRejectCalls: 'yes' }, { autoRejectCalls: 1 }, {}])(
      'does NOT auto-reject for a truthy non-boolean or absent flag: %o',
      async config => {
        const onCall = await startAndCaptureCallCallback(config);

        onCall(callEvent());
        await flush();

        expect(mockEngine.rejectCall).not.toHaveBeenCalled();
        // Dispatch is unaffected by the flag either way.
        expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'call.received', expect.anything());
      },
    );

    it('still dispatches the event when the auto-reject itself fails', async () => {
      const onCall = await startAndCaptureCallCallback({ autoRejectCalls: true });
      mockEngine.rejectCall.mockRejectedValue(new Error('call already ended'));

      onCall(callEvent());
      await flush(); // must not produce an unhandled rejection

      expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'call.received', expect.anything());
      expect(eventsGateway.emitCallReceived).toHaveBeenCalledTimes(1);
    });

    // whatsapp-web.js refuses rejectCall because a rejection it sent did not stop the call ringing.
    // The log must say the auto-reject failed, never that the call was rejected.
    it('an engine that refuses rejectCall logs the failed auto-reject warn, not Auto-rejected, and still dispatches call.received', async () => {
      const onCall = await startAndCaptureCallCallback({ autoRejectCalls: true });
      mockEngine.rejectCall.mockRejectedValue(new EngineNotSupportedError('rejectCall'));
      const logger = (lifecycle as unknown as { logger: { log: () => void; warn: () => void } }).logger;
      const log = jest.spyOn(logger, 'log');
      const warn = jest.spyOn(logger, 'warn');

      try {
        onCall(callEvent());
        await flush();

        expect(warn).toHaveBeenCalledWith(
          'Failed to auto-reject incoming call',
          expect.objectContaining({ sessionId: 'sess-uuid-1', callId: 'CALL1', action: 'call_auto_reject_failed' }),
        );
        expect(log).not.toHaveBeenCalledWith('Auto-rejected incoming call', expect.anything());
        expect(webhookService.dispatch).toHaveBeenCalledWith('sess-uuid-1', 'call.received', expect.anything());
        expect(eventsGateway.emitCallReceived).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
        warn.mockRestore();
      }
    });

    // The caller is a third party; callId already ties the log line to the call.received event.
    it("logs the incoming call without the caller's number", async () => {
      const onCall = await startAndCaptureCallCallback();
      const logger = (lifecycle as unknown as { logger: { log: () => void } }).logger;
      const log = jest.spyOn(logger, 'log');

      try {
        onCall(callEvent({ from: '628111@c.us' }));

        expect(log).toHaveBeenCalledWith('Incoming call', expect.objectContaining({ callId: 'CALL1' }));
        expect(JSON.stringify(log.mock.calls)).not.toContain('628111');
      } finally {
        log.mockRestore();
      }
    });

    it('drops the event when it arrives from a stale (superseded) engine', async () => {
      const onCall = await startAndCaptureCallCallback({ autoRejectCalls: true });
      // A newer engine now owns the id (restart/reconnect window): the captured callback is stale.
      const engines = (service as unknown as { engines: Map<string, unknown> }).engines;
      engines.set('sess-uuid-1', { marker: 'engine-B' });
      (webhookService.dispatch as jest.Mock).mockClear();

      onCall(callEvent());
      await flush();

      expect(webhookService.dispatch).not.toHaveBeenCalled();
      expect(eventsGateway.emitCallReceived).not.toHaveBeenCalled();
      expect(mockEngine.rejectCall).not.toHaveBeenCalled();
    });
  });

  // ── isActive ──────────────────────────────────────────────────────

  describe('isActive', () => {
    it('should return false for inactive session', () => {
      expect(service.isActive('nonexistent')).toBe(false);
    });

    it('should return true for active session', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');

      expect(service.isActive('sess-uuid-1')).toBe(true);
    });
  });

  // A list or stats read is answered by whichever node the load balancer picked, while the lifecycle
  // routes are forwarded to the owner: a session a live peer runs is loaded as far as a client can act.
  describe('engineLoaded', () => {
    const withOwnership = (): void => {
      const ownership = new SessionOwnershipService(
        {} as Repository<Session>,
        {
          get: (key: string) => ({ 'session.nodeId': 'node-a' })[key],
        } as unknown as ConfigService,
      );
      Object.assign(service as unknown as Record<string, unknown>, { ownership });
    };
    // Evaluated per test: a lease computed at collection time can lapse before a slow run reaches it.
    const live = (): Date => new Date(Date.now() + 60_000);

    it('is true for a session a peer node holds on a live lease, with no engine here', () => {
      withOwnership();
      const row = createMockSession({ nodeId: 'node-b', leaseExpiresAt: live() });
      expect(service.isActive(row.id)).toBe(false);
      expect(service.engineLoaded(row)).toBe(true);
    });

    it('is false for a lapsed peer claim, and for this node’s own claim without an engine', () => {
      withOwnership();
      expect(service.engineLoaded(createMockSession({ nodeId: 'node-b', leaseExpiresAt: new Date(0) }))).toBe(false);
      expect(service.engineLoaded(createMockSession({ nodeId: 'node-a', leaseExpiresAt: live() }))).toBe(false);
    });

    it('is true for this process’s own engine', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      await service.start('sess-uuid-1');
      expect(service.engineLoaded(createMockSession())).toBe(true);
    });
  });

  // ── onModuleInit ──────────────────────────────────────────────────

  describe('onModuleInit', () => {
    it('should reset active sessions to DISCONNECTED on startup', async () => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 3 });

      await service.onModuleInit();

      // The `where` is now a list of OR clauses (one per way a session can be claimable), which for
      // a process with no ownership service is the single unrestricted clause it always was.
      expect(repository.update).toHaveBeenCalledWith(
        [expect.objectContaining({ status: expect.anything() as string })],
        { status: SessionStatus.DISCONNECTED },
      );
    });

    it('treats ACTION_REQUIRED as an active status that gets reset on startup', async () => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.onModuleInit();

      // The reset targets the active-status set via In(...) — ACTION_REQUIRED must be a member, or a
      // session waiting on operator action would survive a restart looking resumable while the engine
      // that could observe the action is gone.
      const calls = (repository.update as jest.Mock).mock.calls as Array<[Array<{ status: { value: unknown } }>]>;
      const where = calls[0][0][0];
      expect(where.status.value).toEqual(expect.arrayContaining([SessionStatus.ACTION_REQUIRED]));
    });

    it('refreshes pairedNodeUrl on startup when routed and logs without failing if the update throws, and skips secret warning when configured', async () => {
      const routedUpdate = jest.fn().mockResolvedValueOnce({ affected: 1 }).mockRejectedValueOnce(new Error('db down'));
      const routedRepo = { update: routedUpdate } as unknown as Repository<Session>;
      const ownership = {
        nodeId: 'node-a',
        nodeUrl: 'http://node-a:2785',
        claimableWhere: () => [{ nodeId: 'node-a' }],
      } as unknown as SessionOwnershipService;
      const secretConfig = {
        get: jest.fn((key: string, def?: unknown) =>
          key === 'session.proxySecret' ? 'secret-must-be-at-least-16-chars' : def,
        ),
      } as unknown as ConfigService;

      const routedService = new SessionService(
        routedRepo,
        messageRepository as Repository<Message>,
        dataSource as DataSource,
        registry,
        {} as SessionLivenessWatchdog,
        new SessionErrorStore(),
        new SessionRestrictionStore(),
        {} as PresenceStore,
        hookManager as HookManager,
        lifecycle,
        lidMappingStore as LidMappingStoreService,
        secretConfig,
        ownership,
      );
      const warn = jest
        .spyOn((routedService as unknown as { logger: { warn: jest.Mock } }).logger, 'warn')
        .mockImplementation(() => undefined);

      await expect(routedService.onModuleInit()).resolves.toBeUndefined();

      expect(routedUpdate).toHaveBeenNthCalledWith(
        2,
        { pairedNodeId: 'node-a', pairedNodeUrl: Or(IsNull(), Not('http://node-a:2785/')) },
        { pairedNodeUrl: 'http://node-a:2785/' },
      );
      expect(warn).toHaveBeenCalledWith(
        'Failed to refresh paired node URL at startup',
        expect.objectContaining({ action: 'session_paired_url_refresh_failed', nodeId: 'node-a' }),
      );
      expect(warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'session_proxy_secret_missing' }),
      );
    });

    it('warns at startup when NODE_URL is configured without SESSION_PROXY_SECRET', async () => {
      const routedUpdate = jest.fn().mockResolvedValue({ affected: 0 });
      const routedRepo = { update: routedUpdate } as unknown as Repository<Session>;
      const ownership = {
        nodeId: 'node-a',
        nodeUrl: 'http://node-a:2785',
        claimableWhere: () => [{ nodeId: 'node-a' }],
      } as unknown as SessionOwnershipService;
      const missingSecretConfig = {
        get: jest.fn((key: string, def?: unknown) => (key === 'session.proxySecret' ? '' : def)),
      } as unknown as ConfigService;

      const routedService = new SessionService(
        routedRepo,
        messageRepository as Repository<Message>,
        dataSource as DataSource,
        registry,
        {} as SessionLivenessWatchdog,
        new SessionErrorStore(),
        new SessionRestrictionStore(),
        {} as PresenceStore,
        hookManager as HookManager,
        lifecycle,
        lidMappingStore as LidMappingStoreService,
        missingSecretConfig,
        ownership,
      );
      const warn = jest
        .spyOn((routedService as unknown as { logger: { warn: jest.Mock } }).logger, 'warn')
        .mockImplementation(() => undefined);

      await routedService.onModuleInit();

      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/SESSION_PROXY_SECRET.*node that runs or paired a session.*caller credentials/i),
        expect.objectContaining({ action: 'session_proxy_secret_missing', nodeId: 'node-a' }),
      );
    });
  });

  // ── onModuleDestroy ───────────────────────────────────────────────

  describe('onModuleDestroy', () => {
    it('should destroy all running engines on shutdown', async () => {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.start('sess-uuid-1');
      await service.onModuleDestroy();

      expect(mockEngine.destroy).toHaveBeenCalled();
      expect(service.isActive('sess-uuid-1')).toBe(false);
    });

    it('refuses a start still on its way to the engine when shutdown tears the engines down', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      let releaseHook: () => void = () => undefined;
      const hookHeld = new Promise<void>(resolve => {
        (hookManager.execute as jest.Mock).mockImplementationOnce(
          (_e: string, data: unknown) =>
            new Promise(done => {
              releaseHook = () => done({ continue: true, data });
              resolve();
            }),
        );
      });

      const start = service.start('sess-uuid-1');
      await hookHeld;
      await service.onModuleDestroy();
      releaseHook();

      await expect(start).rejects.toMatchObject({ status: 503 });
      expect(engineFactory.create).not.toHaveBeenCalled();
      expect(service.isActive('sess-uuid-1')).toBe(false);
    });

    it('refuses a start that arrives after shutdown before it clears a stop or runs the hook', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ desiredState: 'stopped' }));
      await service.onModuleDestroy();

      await expect(service.start('sess-uuid-1', { explicit: true })).rejects.toMatchObject({ status: 503 });
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect((repository.update as jest.Mock).mock.calls).not.toContainEqual([
        { id: 'sess-uuid-1', desiredState: 'stopped' },
        { desiredState: null },
      ]);
      expect(engineFactory.create).not.toHaveBeenCalled();
    });

    // The drain (readiness 503) starts SHUTDOWN_DELAY_MS before onModuleDestroy, which would tear down
    // an engine launched in between.
    it('refuses a start from the start of the shutdown drain, before teardown', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ desiredState: 'stopped' }));
      shutdown.markShuttingDown();

      await expect(service.start('sess-uuid-1', { explicit: true })).rejects.toBeInstanceOf(
        ServerShuttingDownException,
      );
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect(repository.update as jest.Mock).not.toHaveBeenCalled();
      expect(engineFactory.create).not.toHaveBeenCalled();
    });

    it('does not initialize an engine whose first status write settles while shutdown destroys it', async () => {
      const flush = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
      };
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      let releaseWrite: () => void = () => undefined;
      (repository.update as jest.Mock).mockImplementation((_id: unknown, patch: { status?: SessionStatus }) =>
        patch?.status === SessionStatus.INITIALIZING
          ? new Promise(resolve => (releaseWrite = () => resolve({ affected: 1 })))
          : Promise.resolve({ affected: 1 }),
      );
      let releaseDestroy: () => void = () => undefined;
      mockEngine.destroy.mockImplementationOnce(() => new Promise<void>(resolve => (releaseDestroy = resolve)));

      const start = service.start('sess-uuid-1').catch((error: unknown) => error);
      await flush();
      expect(engineFactory.create).toHaveBeenCalledTimes(1);
      const shutdown = service.onModuleDestroy();
      await flush();
      expect(mockEngine.destroy).toHaveBeenCalledTimes(1);
      releaseWrite();
      await flush();
      releaseDestroy();
      await shutdown;

      expect(await start).toBeInstanceOf(ServerShuttingDownException);
      expect(mockEngine.initialize).not.toHaveBeenCalled();
      expect(service.isActive('sess-uuid-1')).toBe(false);
      // Left INITIALIZING for the next boot's reset, never FAILED.
      expect((repository.update as jest.Mock).mock.calls).not.toContainEqual([
        expect.anything(),
        expect.objectContaining({ status: SessionStatus.FAILED }),
      ]);
    });

    it('answers 503 for a start whose engine finished initializing as shutdown began', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      let releaseInit: () => void = () => undefined;
      const initHeld = new Promise<void>(resolve => {
        mockEngine.initialize.mockImplementationOnce(
          () =>
            new Promise<void>(done => {
              releaseInit = done;
              resolve();
            }),
        );
      });
      // The init settles inside shutdown's destroy, as an adapter does when teardown cuts it short.
      mockEngine.destroy.mockImplementationOnce(() => {
        releaseInit();
        return Promise.resolve();
      });

      const start = service.start('sess-uuid-1').catch((error: unknown) => error);
      await initHeld;
      await service.onModuleDestroy();

      expect(await start).toBeInstanceOf(ServerShuttingDownException);
      expect(mockEngine.forceDestroy).not.toHaveBeenCalled();
    });

    it('refuses a start that shutdown overtakes during its reads before it clears a stop or runs the hook', async () => {
      const stopped = createMockSession({ desiredState: 'stopped' });
      let releaseRead: () => void = () => undefined;
      const readHeld = new Promise<void>(resolve => {
        (repository.findOne as jest.Mock).mockImplementationOnce(
          () =>
            new Promise(done => {
              releaseRead = () => done(stopped);
              resolve();
            }),
        );
      });
      (repository.findOne as jest.Mock).mockResolvedValue(stopped);

      const start = service.start('sess-uuid-1', { explicit: true }).catch((error: unknown) => error);
      await readHeld;
      await service.onModuleDestroy();
      releaseRead();

      expect(await start).toBeInstanceOf(ServerShuttingDownException);
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect((repository.update as jest.Mock).mock.calls).not.toContainEqual([
        { id: 'sess-uuid-1', desiredState: 'stopped' },
        { desiredState: null },
      ]);
      expect(engineFactory.create).not.toHaveBeenCalled();
    });

    it('does not run the hook for a start that shutdown overtakes while it clears a stop', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ desiredState: 'stopped' }));
      let releaseClear: () => void = () => undefined;
      const clearHeld = new Promise<void>(resolve => {
        (repository.update as jest.Mock).mockImplementationOnce(
          () =>
            new Promise(done => {
              releaseClear = () => done({ affected: 1 });
              resolve();
            }),
        );
      });

      const start = service.start('sess-uuid-1', { explicit: true }).catch((error: unknown) => error);
      await clearHeld;
      await service.onModuleDestroy();
      releaseClear();

      expect(await start).toBeInstanceOf(ServerShuttingDownException);
      expect(repository.update).toHaveBeenCalledWith(
        { id: 'sess-uuid-1', desiredState: 'stopped' },
        { desiredState: null },
      );
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect(engineFactory.create).not.toHaveBeenCalled();
    });

    it('answers a start as the stop that landed during its reads even when shutdown began too', async () => {
      (repository.findOne as jest.Mock).mockResolvedValueOnce(createMockSession());
      let releaseRead: () => void = () => undefined;
      const readHeld = new Promise<void>(resolve => {
        (repository.findOne as jest.Mock).mockImplementationOnce(
          () =>
            new Promise(done => {
              releaseRead = () => done(createMockSession({ desiredState: 'stopped' }));
              resolve();
            }),
        );
      });

      const start = service.start('sess-uuid-1', { explicit: true }).catch((error: unknown) => error);
      await readHeld;
      await service.onModuleDestroy();
      releaseRead();

      expect(await start).toBeInstanceOf(SessionStoppedException);
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect((repository.update as jest.Mock).mock.calls).not.toContainEqual([
        { id: 'sess-uuid-1', desiredState: 'stopped' },
        { desiredState: null },
      ]);
    });

    it('answers a start as a stop marked during its last read, not 503, when shutdown began too', async () => {
      const marks = (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;
      (repository.findOne as jest.Mock).mockResolvedValueOnce(createMockSession());
      let releaseRead: () => void = () => undefined;
      const readHeld = new Promise<void>(resolve => {
        (repository.findOne as jest.Mock).mockImplementationOnce(
          () =>
            new Promise(done => {
              releaseRead = () => done(createMockSession());
              resolve();
            }),
        );
      });

      const start = service.start('sess-uuid-1').catch((error: unknown) => error);
      await readHeld;
      // The stop has set its mark but not yet written the row.
      marks.add('sess-uuid-1');
      await service.onModuleDestroy();
      releaseRead();

      expect(await start).toBeInstanceOf(SessionStoppedException);
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect(engineFactory.create).not.toHaveBeenCalled();
    });

    it('answers a start as a stop marked while it clears a stop, not 503, when shutdown began too', async () => {
      const marks = (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ desiredState: 'stopped' }));
      let releaseClear: () => void = () => undefined;
      const clearHeld = new Promise<void>(resolve => {
        (repository.update as jest.Mock).mockImplementationOnce(
          () =>
            new Promise(done => {
              releaseClear = () => done({ affected: 1 });
              resolve();
            }),
        );
      });

      const start = service.start('sess-uuid-1', { explicit: true }).catch((error: unknown) => error);
      await clearHeld;
      marks.add('sess-uuid-1');
      await service.onModuleDestroy();
      releaseClear();

      expect(await start).toBeInstanceOf(SessionStoppedException);
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect(engineFactory.create).not.toHaveBeenCalled();
    });

    it('answers a start retired by a stop during init as the stop, not 503, when shutdown began too', async () => {
      const marks = (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      let releaseInit: () => void = () => undefined;
      const initHeld = new Promise<void>(resolve => {
        mockEngine.initialize.mockImplementationOnce(
          () =>
            new Promise<void>(done => {
              marks.add('sess-uuid-1');
              releaseInit = done;
              resolve();
            }),
        );
      });
      mockEngine.destroy.mockImplementationOnce(() => {
        releaseInit();
        return Promise.resolve();
      });

      const start = service.start('sess-uuid-1').catch((error: unknown) => error);
      await initHeld;
      await service.onModuleDestroy();

      expect(await start).toMatchObject({ id: 'sess-uuid-1' });
    });

    it('answers a start retired by a stop during its hook as the stop, not 503, when shutdown began too', async () => {
      const marks = (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      let shutdown: Promise<void> = Promise.resolve();
      (hookManager.execute as jest.Mock).mockImplementationOnce((_e: string, data: unknown) => {
        marks.add('sess-uuid-1');
        shutdown = service.onModuleDestroy();
        return Promise.resolve({ continue: true, data });
      });

      const start = service.start('sess-uuid-1').catch((error: unknown) => error);
      const outcome = await start;
      await shutdown;

      expect(outcome).toMatchObject({ id: 'sess-uuid-1' });
      expect(engineFactory.create).not.toHaveBeenCalled();
    });

    it('keeps the adapter error of a start a stop retired during a failed init, not 503, when shutdown began too', async () => {
      const marks = (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      let rejectInit: (error: Error) => void = () => undefined;
      const initHeld = new Promise<void>(resolve => {
        mockEngine.initialize.mockImplementationOnce(
          () =>
            new Promise<void>((_done, reject) => {
              marks.add('sess-uuid-1');
              rejectInit = reject;
              resolve();
            }),
        );
      });
      mockEngine.destroy.mockImplementationOnce(() => {
        rejectInit(new Error('Target closed'));
        return Promise.resolve();
      });

      const start = service.start('sess-uuid-1').catch((error: unknown) => error);
      await initHeld;
      await service.onModuleDestroy();

      const outcome = await start;
      expect(outcome).not.toBeInstanceOf(ServerShuttingDownException);
      expect(outcome).toMatchObject({ message: 'Target closed' });
    });

    it('does not initialize a reconnect engine whose first status write settles while shutdown destroys it', async () => {
      const flush = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
      };
      let releaseWrite: () => void = () => undefined;
      (repository.update as jest.Mock).mockImplementation((_id: unknown, patch: { status?: SessionStatus }) =>
        patch?.status === SessionStatus.INITIALIZING
          ? new Promise(resolve => (releaseWrite = () => resolve({ affected: 1 })))
          : Promise.resolve({ affected: 1 }),
      );
      let releaseDestroy: () => void = () => undefined;
      mockEngine.destroy.mockImplementationOnce(() => new Promise<void>(resolve => (releaseDestroy = resolve)));
      const internals = lifecycle as unknown as {
        reconnectStates: Map<string, ReconnectState>;
        executeReconnect: (id: string, session: Session, state: ReconnectState) => Promise<void>;
      };
      const state: ReconnectState = { attempts: 1, timer: null, maxAttempts: 5, baseDelay: 5000 };
      internals.reconnectStates.set('sess-uuid-1', state);

      const reconnect = internals.executeReconnect('sess-uuid-1', createMockSession(), state);
      await flush();
      expect(engineFactory.create).toHaveBeenCalledTimes(1);
      const shutdown = service.onModuleDestroy();
      await flush();
      expect(mockEngine.destroy).toHaveBeenCalledTimes(1);
      releaseWrite();
      await flush();
      releaseDestroy();
      await shutdown;
      await reconnect;

      expect(mockEngine.initialize).not.toHaveBeenCalled();
      expect(service.isActive('sess-uuid-1')).toBe(false);
    });

    // FAILED is left out of the boot reset and auto-start, so the session would stay down after a routine restart.
    it('does not mark a session FAILED when shutdown destroys its engine mid-initialize', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      let rejectInit: (error: Error) => void = () => undefined;
      mockEngine.initialize.mockImplementationOnce(
        () => new Promise<void>((_resolve, reject) => (rejectInit = reject)),
      );
      mockEngine.destroy.mockImplementationOnce(() => {
        rejectInit(new Error('Target closed'));
        return Promise.resolve();
      });
      const updateStatus = jest.spyOn(lifecycle, 'updateStatus');

      const start = service.start('sess-uuid-1').catch((error: unknown) => error);
      for (let i = 0; i < 50 && mockEngine.initialize.mock.calls.length === 0; i++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
      await service.onModuleDestroy();

      // Answered as the shutdown it is, not as the adapter fault its destroy caused.
      expect(await start).toBeInstanceOf(ServerShuttingDownException);
      expect(updateStatus).not.toHaveBeenCalledWith('sess-uuid-1', SessionStatus.FAILED);
      expect(service.isActive('sess-uuid-1')).toBe(false);
    });
  });

  // ── operator stop intent ──────────────────────────────────────────
  describe('operator stop intent (desiredState)', () => {
    const STOPPED = { desiredState: 'stopped' };
    const updates = (): unknown[][] => (repository.update as jest.Mock).mock.calls as unknown[][];
    const withOwnership = (over: Record<string, jest.Mock> = {}) => {
      const ownership = {
        nodeId: 'node-a',
        claim: jest.fn().mockResolvedValue(true),
        release: jest.fn().mockResolvedValue(undefined),
        owns: jest.fn().mockReturnValue(true),
        captureClaim: jest.fn(() => () => true),
        isHeldByOtherNode: jest.fn().mockResolvedValue(false),
        stopExpiredForeignClaim: jest.fn().mockResolvedValue(false),
        ...over,
      };
      Object.assign(service as unknown as Record<string, unknown>, { ownership });
      return ownership;
    };

    beforeEach(() => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      jest.spyOn(lifecycle, 'isEngineActive').mockReturnValue(false);
    });

    it('stop() records the stop before tearing down', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      await service.start('sess-uuid-1');

      await service.stop('sess-uuid-1');

      const at = updates().findIndex(([, patch]) => (patch as { desiredState?: unknown }).desiredState === 'stopped');
      expect(at).toBeGreaterThanOrEqual(0);
      expect((repository.update as jest.Mock).mock.invocationCallOrder[at]).toBeLessThan(
        mockEngine.disconnect.mock.invocationCallOrder[0],
      );
    });

    it('stop() keeps the record on the 502 SESSION_STOP_INCOMPLETE path', async () => {
      jest.spyOn(lifecycle, 'stop').mockImplementation(async (_id, hooks) => {
        await hooks?.afterRead?.();
        throw new BadGatewayException({ code: 'SESSION_STOP_INCOMPLETE' });
      });

      await expect(service.stop('sess-uuid-1')).rejects.toBeInstanceOf(BadGatewayException);

      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', STOPPED);
    });

    it('stop() refused because a live peer holds the session records nothing', async () => {
      withOwnership({ isHeldByOtherNode: jest.fn().mockResolvedValue(true) });

      await expect(service.stop('sess-uuid-1')).rejects.toBeInstanceOf(ConflictException);

      expect(updates()).not.toContainEqual(['sess-uuid-1', STOPPED]);
    });

    it('stop() whose record write fails takes nothing down and leaves no stop mark behind', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      await service.start('sess-uuid-1');
      (repository.update as jest.Mock).mockRejectedValueOnce(new Error('db down'));

      await expect(service.stop('sess-uuid-1')).rejects.toThrow('db down');

      expect(mockEngine.disconnect).not.toHaveBeenCalled();
      expect(mockEngine.forceDestroy).not.toHaveBeenCalled();
      expect((lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions.has('sess-uuid-1')).toBe(
        false,
      );
      expect((service as unknown as { stopRequests: Map<string, number> }).stopRequests.has('sess-uuid-1')).toBe(false);
    });

    it('forceKill() records the stop before the teardown; a "not started" refusal does not', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      await expect(service.forceKill('sess-uuid-1')).rejects.toBeInstanceOf(BadRequestException);
      expect(updates()).not.toContainEqual(['sess-uuid-1', STOPPED]);

      await service.start('sess-uuid-1');
      await service.forceKill('sess-uuid-1');

      const at = updates().findIndex(([, patch]) => (patch as { desiredState?: unknown }).desiredState === 'stopped');
      expect(at).toBeGreaterThanOrEqual(0);
      expect((repository.update as jest.Mock).mock.invocationCallOrder[at]).toBeLessThan(
        mockEngine.forceDestroy.mock.invocationCallOrder[0],
      );
    });

    it('forceKill() still kills, resolves and hands the claim back when the record write fails', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());
      await service.start('sess-uuid-1');
      const ownership = withOwnership();
      (repository.update as jest.Mock).mockImplementation((_id: unknown, patch: { desiredState?: unknown }) =>
        patch.desiredState === 'stopped' ? Promise.reject(new Error('db busy')) : Promise.resolve({ affected: 1 }),
      );
      const logError = jest.spyOn((lifecycle as unknown as { logger: { error: jest.Mock } }).logger, 'error');

      await expect(service.forceKill('sess-uuid-1')).resolves.toBeDefined();

      expect(mockEngine.forceDestroy).toHaveBeenCalled();
      expect(ownership.release).toHaveBeenCalledWith('sess-uuid-1');
      expect(logError).toHaveBeenCalledWith(
        expect.any(String),
        'db busy',
        expect.objectContaining({ action: 'force_kill_keep_down_failed' }),
      );
    });

    it('only an explicit start clears the record, after a successful claim and before the launch', async () => {
      const ownership = withOwnership();
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ desiredState: 'stopped' }));
      const clear = JSON.stringify([{ id: 'sess-uuid-1', desiredState: 'stopped' }, { desiredState: null }]);
      const clearAt = () => updates().findIndex(call => JSON.stringify(call) === clear);

      await expect(service.start('sess-uuid-1')).rejects.toBeInstanceOf(SessionStoppedException);
      expect(clearAt()).toBe(-1);

      await service.start('sess-uuid-1', { explicit: true });
      const cleared = (repository.update as jest.Mock).mock.invocationCallOrder[clearAt()];
      expect(ownership.claim.mock.invocationCallOrder[1]).toBeLessThan(cleared);
      expect(cleared).toBeLessThan((engineFactory.create as jest.Mock).mock.invocationCallOrder[0]);
    });

    // Auto-start and takeover read their candidate rows once and launch them seconds apart, so a
    // stop can land between that read and this row's turn.
    it('a non-explicit start refuses a row stopped after the caller read it, and hands the claim back', async () => {
      const ownership = withOwnership();
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ desiredState: 'stopped' }));

      await expect(service.start('sess-uuid-1')).rejects.toBeInstanceOf(SessionStoppedException);

      expect(engineFactory.create).not.toHaveBeenCalled();
      expect(ownership.release).toHaveBeenCalledWith('sess-uuid-1');
    });

    it('an explicit start refused by a live peer clears nothing', async () => {
      withOwnership({ claim: jest.fn().mockResolvedValue(false) });
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());

      await expect(service.start('sess-uuid-1', { explicit: true })).rejects.toBeInstanceOf(ConflictException);

      expect(repository.update).not.toHaveBeenCalled();
    });

    it('boot auto-start only selects rows nobody stopped', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([]);
      try {
        withOwnership({ claimableWhere: jest.fn().mockReturnValue([{ nodeId: IsNull() }, { nodeId: 'node-a' }]) });
        Object.assign((service as unknown as { ownership: object }).ownership, {
          onLeaseLoss: jest.fn(),
          setEngineLiveness: jest.fn(),
          startHeartbeat: jest.fn(),
          stopHeartbeat: jest.fn(),
          releaseAll: jest.fn().mockResolvedValue(undefined),
        });
        service.onApplicationBootstrap();
        await (service as unknown as { autoStartRun: Promise<void> }).autoStartRun;

        const [[{ where }]] = (repository.find as jest.Mock).mock.calls as [[{ where: Record<string, unknown>[] }]];
        expect(where).toHaveLength(2);
        for (const clause of where) {
          expect(clause).toMatchObject({
            phone: Not(IsNull()),
            status: SessionStatus.DISCONNECTED,
            desiredState: IsNull(),
          });
        }
      } finally {
        delete process.env.AUTO_START_SESSIONS;
        await service.onModuleDestroy();
      }
    });

    describe('against a real database', () => {
      let db: DataSource;
      let sessions: Repository<Session>;

      beforeAll(async () => {
        db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Session], synchronize: true });
        await db.initialize();
        sessions = db.getRepository(Session);
      });

      afterAll(async () => {
        await db.destroy();
      });

      it('a stopped session is not auto-started on the next boot until an explicit start', async () => {
        const linked = { status: SessionStatus.DISCONNECTED, phone: '628111', config: {} };
        const stopped = await sessions.save(sessions.create({ name: 'stopped', ...linked }));
        const crashed = await sessions.save(sessions.create({ name: 'crashed', ...linked }));
        (repository.find as jest.Mock).mockImplementation((opts: Parameters<Repository<Session>['find']>[0]) =>
          sessions.find(opts),
        );
        (repository.update as jest.Mock).mockImplementation((...args: Parameters<Repository<Session>['update']>) =>
          sessions.update(...args),
        );
        jest.spyOn(lifecycle, 'stop').mockImplementation(async (_id, hooks) => {
          await hooks?.afterRead?.();
          return createMockSession();
        });
        const engineStart = jest.spyOn(lifecycle, 'start').mockResolvedValue(createMockSession());

        await service.stop(stopped.id);

        process.env.AUTO_START_SESSIONS = 'true';
        const startSpy = jest.spyOn(service, 'start');
        try {
          service.onApplicationBootstrap();
          await (service as unknown as { autoStartRun: Promise<void> }).autoStartRun;
          expect(startSpy.mock.calls.map(([id]) => id)).toEqual([crashed.id]);

          engineStart.mockRestore();
          (repository.findOne as jest.Mock).mockImplementation((opts: Parameters<Repository<Session>['findOne']>[0]) =>
            sessions.findOne(opts),
          );
          await service.start(stopped.id, { explicit: true });
          expect((await sessions.findOneByOrFail({ id: stopped.id })).desiredState).toBeNull();
        } finally {
          delete process.env.AUTO_START_SESSIONS;
          await service.onModuleDestroy();
        }
      });

      // A refusal (another start holds the reservation, the credential-teardown fence) means the
      // start did not happen, so the operator's stop must survive it. A launch that fails midway
      // still counts as the start the operator asked for.
      it('an explicit start refused before launching keeps the stop; one that failed launching clears it', async () => {
        const stopped = await sessions.save(
          sessions.create({
            name: 'refused',
            status: SessionStatus.DISCONNECTED,
            phone: '628222',
            config: {},
            desiredState: 'stopped',
          }),
        );
        (repository.findOne as jest.Mock).mockImplementation((opts: Parameters<Repository<Session>['findOne']>[0]) =>
          sessions.findOne(opts),
        );
        (repository.update as jest.Mock).mockImplementation((...args: Parameters<Repository<Session>['update']>) =>
          sessions.update(...args),
        );
        const desired = async () => (await sessions.findOneByOrFail({ id: stopped.id })).desiredState;

        const reserved = (lifecycle as unknown as { initializingSessions: Set<string> }).initializingSessions;
        reserved.add(stopped.id);
        await expect(service.start(stopped.id, { explicit: true })).rejects.toThrow('Session is already starting');
        reserved.delete(stopped.id);
        expect(await desired()).toBe('stopped');

        const fences = (lifecycle as unknown as { fences: { awaitPendingTeardown(name: string): Promise<void> } })
          .fences;
        const fenced = new ConflictException('Session credentials are still being removed; retry shortly');
        jest.spyOn(fences, 'awaitPendingTeardown').mockRejectedValueOnce(fenced);
        await expect(service.start(stopped.id, { explicit: true })).rejects.toBe(fenced);
        expect(await desired()).toBe('stopped');

        mockEngine.initialize.mockRejectedValueOnce(new GatewayTimeoutException('authentication timed out'));
        await expect(service.start(stopped.id, { explicit: true })).rejects.toBeInstanceOf(GatewayTimeoutException);
        expect(await desired()).toBeNull();
      });

      // A stop keeps the engine registered until its teardown ends, so a start sent meanwhile is
      // refused as "already started" by the engine that is going down, not by one it launched.
      it('an explicit start refused while a stop tears the engine down keeps the stop', async () => {
        const running = await sessions.save(
          sessions.create({ name: 'stopping', status: SessionStatus.DISCONNECTED, phone: '628333', config: {} }),
        );
        (repository.findOne as jest.Mock).mockImplementation((opts: Parameters<Repository<Session>['findOne']>[0]) =>
          sessions.findOne(opts),
        );
        (repository.update as jest.Mock).mockImplementation((...args: Parameters<Repository<Session>['update']>) =>
          sessions.update(...args),
        );
        await service.start(running.id);
        let refused: unknown;
        mockEngine.disconnect.mockImplementationOnce(async () => {
          refused = await service.start(running.id, { explicit: true }).catch((error: unknown) => error);
        });

        await service.stop(running.id);

        expect(refused).toBeInstanceOf(BadRequestException);
        expect((refused as Error).message).toBe('Session is already started');
        expect((await sessions.findOneByOrFail({ id: running.id })).desiredState).toBe('stopped');
      });

      // A stop that finishes while a start waits at the credential-teardown fence finds no engine to
      // take down, and the start drops its mark once past the fence. The start must yield to it.
      it('a start yields to a stop that finished while it waited at the teardown fence', async () => {
        const idle = await sessions.save(
          sessions.create({ name: 'fenced', status: SessionStatus.DISCONNECTED, phone: '628666', config: {} }),
        );
        (repository.findOne as jest.Mock).mockImplementation((opts: Parameters<Repository<Session>['findOne']>[0]) =>
          sessions.findOne(opts),
        );
        (repository.update as jest.Mock).mockImplementation((...args: Parameters<Repository<Session>['update']>) =>
          sessions.update(...args),
        );
        const fences = (lifecycle as unknown as { fences: { awaitPendingTeardown(name: string): Promise<void> } })
          .fences;
        const stopping = (lifecycle as unknown as { stoppingSessions: Set<string> }).stoppingSessions;

        for (const explicit of [false, true]) {
          await sessions.update(idle.id, { desiredState: null });
          let waiting!: () => void;
          let settle!: () => void;
          const atFence = new Promise<void>(resolve => (waiting = resolve));
          jest.spyOn(fences, 'awaitPendingTeardown').mockImplementationOnce(() => {
            waiting();
            return new Promise<void>(resolve => (settle = resolve));
          });

          const start = service.start(idle.id, { explicit });
          await atFence;
          await service.stop(idle.id);
          settle();

          await expect(start).rejects.toBeInstanceOf(SessionStoppedException);
          expect(engineFactory.create).not.toHaveBeenCalled();
          expect(stopping.has(idle.id)).toBe(true);
          expect((await sessions.findOneByOrFail({ id: idle.id })).desiredState).toBe('stopped');
        }
      });

      // The stop's own write is a no-op on a row already marked stopped, so the start's clear that
      // lands after it erased the stop, and the next boot relaunched a session left down by a stop.
      it('a stop that finishes just before an explicit start clears the record keeps the session down', async () => {
        const stopped = await sessions.save(
          sessions.create({
            name: 'cleared-late',
            status: SessionStatus.DISCONNECTED,
            phone: '628777',
            config: {},
            desiredState: 'stopped',
          }),
        );
        (repository.findOne as jest.Mock).mockImplementation((opts: Parameters<Repository<Session>['findOne']>[0]) =>
          sessions.findOne(opts),
        );
        let stopResult: Promise<unknown> | undefined;
        (repository.update as jest.Mock).mockImplementation(
          async (...args: Parameters<Repository<Session>['update']>) => {
            const patch = args[1] as { desiredState?: unknown };
            if (!stopResult && patch.desiredState === null) {
              stopResult = service.stop(stopped.id);
              await stopResult;
            }
            return sessions.update(...args);
          },
        );

        await service.start(stopped.id, { explicit: true });

        await expect(stopResult).resolves.toBeDefined();
        expect(lifecycle.isEngineActive(stopped.id)).toBe(false);
        expect((await sessions.findOneByOrFail({ id: stopped.id })).desiredState).toBe('stopped');
      });

      // The start that holds the reservation already cleared the stop; the refused one must not
      // bring it back over the session that start is launching.
      it('an explicit start refused by another explicit start leaves the stop cleared', async () => {
        const stopped = await sessions.save(
          sessions.create({
            name: 'racing',
            status: SessionStatus.DISCONNECTED,
            phone: '628555',
            config: {},
            desiredState: 'stopped',
          }),
        );
        (repository.findOne as jest.Mock).mockImplementation((opts: Parameters<Repository<Session>['findOne']>[0]) =>
          sessions.findOne(opts),
        );
        (repository.update as jest.Mock).mockImplementation((...args: Parameters<Repository<Session>['update']>) =>
          sessions.update(...args),
        );
        const desired = async () => (await sessions.findOneByOrFail({ id: stopped.id })).desiredState;
        let reached!: () => void;
        let finish!: () => void;
        const launching = new Promise<void>(resolve => (reached = resolve));
        mockEngine.initialize.mockImplementationOnce(() => {
          reached();
          return new Promise<void>(resolve => (finish = resolve));
        });

        const first = service.start(stopped.id, { explicit: true });
        await launching;
        expect(await desired()).toBeNull();

        await expect(service.start(stopped.id, { explicit: true })).rejects.toThrow('Session is already starting');
        expect(await desired()).toBeNull();

        finish();
        await first;
        expect(await desired()).toBeNull();
      });

      // The kill records its stop before the teardown, so a POST /start that lands after the eviction
      // (here, while the kill writes DISCONNECTED) clears it and the new engine stays marked to run.
      it('a force-kill leaves an explicit start sent after the eviction marked to run', async () => {
        const running = await sessions.save(
          sessions.create({ name: 'killed', status: SessionStatus.DISCONNECTED, phone: '628444', config: {} }),
        );
        (repository.findOne as jest.Mock).mockImplementation((opts: Parameters<Repository<Session>['findOne']>[0]) =>
          sessions.findOne(opts),
        );
        (repository.update as jest.Mock).mockImplementation((...args: Parameters<Repository<Session>['update']>) =>
          sessions.update(...args),
        );
        const desired = async () => (await sessions.findOneByOrFail({ id: running.id })).desiredState;
        await service.start(running.id);
        const updateStatus = jest.spyOn(
          lifecycle as unknown as { updateStatus(id: string, status: SessionStatus): Promise<void> },
          'updateStatus',
        );
        updateStatus.mockImplementationOnce(async id => {
          await service.start(id, { explicit: true });
        });

        await service.forceKill(running.id);
        expect(engineFactory.create).toHaveBeenCalledTimes(2);
        expect(await desired()).toBeNull();

        // A kill with nothing launched after it records the stop.
        await service.forceKill(running.id);
        expect(await desired()).toBe('stopped');
      });
    });
  });

  // ── onApplicationBootstrap (auto-start) ───────────────────────────
  describe('onApplicationBootstrap', () => {
    // The launch loop is detached from the hook so the HTTP listener binds without waiting for
    // it; every assertion about what it did has to await the run, or it reads a loop that has
    // not started yet and passes for the wrong reason.
    const autoStartRun = (): Promise<void> => (service as unknown as { autoStartRun: Promise<void> }).autoStartRun;
    // The count behind the AUTO_START_SESSIONS hint is not kept on that run: a shutdown has nothing to
    // wait for there. It settles within a few microtasks of a mocked count.
    const hintSettled = async (): Promise<void> => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };

    const originalFlag = process.env.AUTO_START_SESSIONS;
    // A sleep a case holds on node:timers/promises, the module object every test in the worker shares. It
    // is released and restored here, so a case that fails or times out cannot leave it behind.
    let heldSleep: { wake: () => void; spy: { mockRestore: () => void } } | undefined;

    afterEach(async () => {
      heldSleep?.wake();
      heldSleep?.spy.mockRestore();
      heldSleep = undefined;
      if (originalFlag === undefined) delete process.env.AUTO_START_SESSIONS;
      else process.env.AUTO_START_SESSIONS = originalFlag;
      // Bootstrap always starts the (unref'd) liveness watchdog interval now — clear it so no
      // timer outlives the test.
      await service.onModuleDestroy();
    });

    it('does nothing when AUTO_START_SESSIONS is not enabled', async () => {
      delete process.env.AUTO_START_SESSIONS;
      const startSpy = jest.spyOn(service, 'start').mockResolvedValue(undefined as never);

      service.onApplicationBootstrap();
      await autoStartRun();

      expect(repository.find).not.toHaveBeenCalled();
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('names AUTO_START_SESSIONS when it is off and linked sessions stay down', async () => {
      delete process.env.AUTO_START_SESSIONS;
      (repository.count as jest.Mock).mockResolvedValue(2);
      const logger = (service as unknown as { logger: { log: (...a: unknown[]) => void } }).logger;
      const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);

      service.onApplicationBootstrap();
      await hintSettled();

      expect(log).toHaveBeenCalledWith(expect.stringContaining('AUTO_START_SESSIONS is off'), {
        action: 'auto_start_disabled',
        count: 2,
      });
      expect(log.mock.calls[0][0]).toContain('POST /api/sessions/{sessionId}/start');
      expect(repository.find).not.toHaveBeenCalled();
    });

    it('says nothing about AUTO_START_SESSIONS when no linked session is left down', async () => {
      delete process.env.AUTO_START_SESSIONS;
      (repository.count as jest.Mock).mockResolvedValue(0);
      const logger = (service as unknown as { logger: { log: (...a: unknown[]) => void } }).logger;
      const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);

      service.onApplicationBootstrap();
      await hintSettled();

      expect(log).not.toHaveBeenCalled();
    });

    it('counts the sessions auto-start would launch, with the same predicate', async () => {
      const ownership = {
        claimableWhere: jest.fn().mockReturnValue([{ nodeId: IsNull() }, { nodeId: 'node-a' }]),
        onLeaseLoss: jest.fn(),
        setEngineLiveness: jest.fn(),
        startHeartbeat: jest.fn(),
        stopHeartbeat: jest.fn(),
        releaseAll: jest.fn().mockResolvedValue(undefined),
      };
      Object.assign(service as unknown as Record<string, unknown>, { ownership });
      (repository.count as jest.Mock).mockResolvedValue(0);
      (repository.find as jest.Mock).mockResolvedValue([]);

      delete process.env.AUTO_START_SESSIONS;
      service.onApplicationBootstrap();
      await hintSettled();
      process.env.AUTO_START_SESSIONS = 'true';
      service.onApplicationBootstrap();
      await autoStartRun();

      const [[{ where: counted }]] = (repository.count as jest.Mock).mock.calls as [[{ where: unknown }]];
      const [[{ where: launched }]] = (repository.find as jest.Mock).mock.calls as [[{ where: unknown }]];
      expect(counted).toEqual(launched);
      expect(counted).toEqual([
        { nodeId: IsNull(), phone: Not(IsNull()), status: SessionStatus.DISCONNECTED, desiredState: IsNull() },
        { nodeId: 'node-a', phone: Not(IsNull()), status: SessionStatus.DISCONNECTED, desiredState: IsNull() },
      ]);
    });

    it('does not make a shutdown wait for the count behind the hint, and says nothing once it has begun', async () => {
      delete process.env.AUTO_START_SESSIONS;
      let answer!: (count: number) => void;
      (repository.count as jest.Mock).mockReturnValue(new Promise<number>(resolve => (answer = resolve)));
      const logger = (service as unknown as { logger: { log: () => void; warn: () => void } }).logger;
      const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

      service.onApplicationBootstrap();
      // Resolves while the count is still out: nothing is launching, so there is nothing to wait for.
      await service.onModuleDestroy();
      answer(3);
      await hintSettled();

      expect(warn).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    });

    it('does not even count once the gateway is shutting down', async () => {
      delete process.env.AUTO_START_SESSIONS;
      (repository.count as jest.Mock).mockResolvedValue(2);

      await service.onModuleDestroy();
      await service.noteSessionsLeftDown();

      expect(repository.count).not.toHaveBeenCalled();
    });

    it('logs no warning for a count that the shutdown cut short', async () => {
      delete process.env.AUTO_START_SESSIONS;
      let fail!: (error: Error) => void;
      (repository.count as jest.Mock).mockReturnValue(new Promise<number>((_, reject) => (fail = reject)));
      const logger = (service as unknown as { logger: { warn: () => void } }).logger;
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

      service.onApplicationBootstrap();
      await service.onModuleDestroy();
      fail(new Error('The database connection is not open'));
      await hintSettled();

      expect(warn).not.toHaveBeenCalled();
    });

    it('keeps booting when the count behind the AUTO_START_SESSIONS hint fails', async () => {
      delete process.env.AUTO_START_SESSIONS;
      (repository.count as jest.Mock).mockRejectedValue(new Error('db down'));
      const logger = (service as unknown as { logger: { warn: (...a: unknown[]) => void } }).logger;
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

      service.onApplicationBootstrap();
      await hintSettled();

      expect(warn).toHaveBeenCalledWith('Could not count the sessions auto-start would have started', {
        action: 'auto_start_disabled_scan_failed',
        error: 'db down',
      });
    });

    it('starts no engine when there are no previously-authenticated sessions', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([]);
      const startSpy = jest.spyOn(service, 'start').mockResolvedValue(undefined as never);

      service.onApplicationBootstrap();
      await autoStartRun();

      expect(startSpy).not.toHaveBeenCalled();
    });

    it('auto-starts every previously-authenticated session', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ]);
      const startSpy = jest.spyOn(service, 'start').mockResolvedValue(undefined as never);

      jest.useFakeTimers();
      try {
        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(AUTOSTART_THROTTLE_MS); // the inter-launch throttle
        await autoStartRun();

        expect(startSpy).toHaveBeenCalledTimes(2);
        expect(startSpy).toHaveBeenCalledWith('a', { reconnectOnFailure: true });
        expect(startSpy).toHaveBeenCalledWith('b', { reconnectOnFailure: true });
      } finally {
        jest.useRealTimers();
      }
    });

    it('waits the full throttle between two auto-started launches', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ]);
      const startSpy = jest.spyOn(service, 'start').mockResolvedValue(undefined as never);
      // The run sleeps through node:timers/promises, which fake timers do not reach, so its first sleep is held
      // on the module object the service reads it from; any later one is the real sleep.
      const timersPromises = jest.requireActual<{ setTimeout: (ms: number) => Promise<void> }>('node:timers/promises');
      let wake: () => void = () => undefined;
      const sleep = jest
        .spyOn(timersPromises, 'setTimeout')
        .mockImplementationOnce(() => new Promise<void>(resolve => (wake = resolve)));
      heldSleep = { wake: () => wake(), spy: sleep };
      const until = async (condition: () => boolean): Promise<void> => {
        const deadline = Date.now() + 4_000;
        while (!condition()) {
          if (Date.now() > deadline) throw new Error('condition not reached');
          await new Promise(resolve => setImmediate(resolve));
        }
      };

      service.onApplicationBootstrap();
      await until(() => sleep.mock.calls.length === 1);
      expect(sleep).toHaveBeenCalledWith(AUTOSTART_THROTTLE_MS);
      expect(startSpy).toHaveBeenCalledTimes(1);

      wake();
      await autoStartRun();
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect(startSpy).toHaveBeenLastCalledWith('b', { reconnectOnFailure: true });
    });

    it('keeps starting the remaining sessions when one fails', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ]);
      const startSpy = jest
        .spyOn(service, 'start')
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce(undefined as never);

      jest.useFakeTimers();
      try {
        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(AUTOSTART_THROTTLE_MS); // the inter-launch throttle
        await autoStartRun();

        expect(startSpy).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    // Each start past the cap is refused anyway; launching on would only log one failure per row.
    it('stops at MAX_CONCURRENT_SESSIONS and leaves the remaining sessions alone', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | number =>
        key === 'sessions.maxConcurrent' ? 1 : (def as T),
      );
      (repository.find as jest.Mock).mockResolvedValue([
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ]);
      const slots = jest.spyOn(lifecycle, 'startSlotHolders').mockReturnValue(new Set());
      const startSpy = jest.spyOn(service, 'start').mockImplementation((id: string) => {
        slots.mockReturnValue(new Set([id]));
        return Promise.resolve(undefined as never);
      });
      const logger = (service as unknown as { logger: { error: jest.Mock } }).logger;
      const logError = jest.spyOn(logger, 'error');

      jest.useFakeTimers();
      try {
        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(AUTOSTART_THROTTLE_MS);
        await autoStartRun();

        expect(startSpy).toHaveBeenCalledTimes(1);
        expect(startSpy).toHaveBeenCalledWith('a', { reconnectOnFailure: true });
        expect(logError).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('reports a session stopped after the scan as skipped, not as a failed start', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([{ id: 'a', name: 'A' }]);
      jest.spyOn(service, 'start').mockRejectedValueOnce(new SessionStoppedException('Session a was stopped'));
      const logger = (service as unknown as { logger: { log: jest.Mock; error: jest.Mock } }).logger;
      const logError = jest.spyOn(logger, 'error');
      const logInfo = jest.spyOn(logger, 'log');

      service.onApplicationBootstrap();
      await autoStartRun();

      expect(logError).not.toHaveBeenCalled();
      expect(logInfo).toHaveBeenCalledWith(
        'Auto-start skipped for session A: stopped by an operator',
        expect.objectContaining({ action: 'auto_start_skipped' }),
      );
    });

    it('reports a launch refused by shutdown as abandoned, not as a failed start', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([{ id: 'a', name: 'A' }]);
      jest.spyOn(service, 'start').mockImplementationOnce(() => {
        (service as unknown as { shuttingDown: boolean }).shuttingDown = true;
        return Promise.reject(new ServerShuttingDownException());
      });
      const logger = (service as unknown as { logger: { log: jest.Mock; error: jest.Mock } }).logger;
      const logError = jest.spyOn(logger, 'error');
      const logInfo = jest.spyOn(logger, 'log');

      service.onApplicationBootstrap();
      await autoStartRun();

      expect(logError).not.toHaveBeenCalled();
      expect(logInfo).toHaveBeenCalledWith(
        'Auto-start abandoned for session A: shutting down',
        expect.objectContaining({ action: 'auto_start_aborted' }),
      );
    });

    // onModuleDestroy awaits this loop, so the inter-launch throttle would only delay the exit.
    it('ends the run without the inter-launch throttle once a launch is refused by shutdown', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ]);
      const startSpy = jest.spyOn(service, 'start').mockImplementationOnce(() => {
        (service as unknown as { shuttingDown: boolean }).shuttingDown = true;
        return Promise.reject(new ServerShuttingDownException());
      });

      jest.useFakeTimers();
      try {
        service.onApplicationBootstrap();
        let ended = false;
        void autoStartRun().then(() => (ended = true));
        await jest.advanceTimersByTimeAsync(AUTOSTART_THROTTLE_MS - 1);

        expect(ended).toBe(true);
        expect(startSpy).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    // EngineTransportError is a 503 too; a real launch failure stays an error even during shutdown.
    it('reports a transport failure that coincides with shutdown as a failed start', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([{ id: 'a', name: 'A' }]);
      jest.spyOn(service, 'start').mockImplementationOnce(() => {
        (service as unknown as { shuttingDown: boolean }).shuttingDown = true;
        return Promise.reject(new EngineTransportError('Protocol error: Target closed'));
      });
      const logger = (service as unknown as { logger: { error: jest.Mock } }).logger;
      const logError = jest.spyOn(logger, 'error');

      service.onApplicationBootstrap();
      await autoStartRun();

      expect(logError).toHaveBeenCalledWith(
        'Auto-start failed for session: A',
        'Protocol error: Target closed',
        expect.objectContaining({ action: 'auto_start_failed' }),
      );
    });

    // Nest binds the HTTP listener only after every bootstrap hook settles, and a launch is a
    // Chromium start bounded by resolveEngineInitTimeoutMs (>= 60s) with a 2s throttle between
    // sessions. Awaiting the loop here kept the port CLOSED for that whole time, so every probe in
    // the window was a connection refusal, and the chart's startupProbe budget
    // (charts/openwa/templates/statefulset.yaml) is a fixed number of seconds.
    it('returns without waiting for a launch that has not finished', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([{ id: 'a', name: 'A' }]);
      let releaseLaunch: () => void = () => undefined;
      jest
        .spyOn(service, 'start')
        .mockImplementation(() => new Promise<never>(resolve => (releaseLaunch = () => resolve(undefined as never))));

      const settled = await Promise.race([
        Promise.resolve(service.onApplicationBootstrap()).then(() => 'returned' as const),
        new Promise<'still waiting'>(resolve => setTimeout(() => resolve('still waiting'), 250)),
      ]);

      expect(settled).toBe('returned');
      releaseLaunch();
      await autoStartRun();
    });

    it('stops launching the rest once a shutdown lands mid-run', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
        { id: 'c', name: 'C' },
      ]);
      const startSpy = jest.spyOn(service, 'start').mockImplementation(() => {
        (service as unknown as { shuttingDown: boolean }).shuttingDown = true;
        return Promise.resolve(undefined as never);
      });

      jest.useFakeTimers();
      try {
        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(AUTOSTART_THROTTLE_MS); // the inter-launch throttle
        await autoStartRun();

        expect(startSpy).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('stops launching the rest once the shutdown drain begins mid-run', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ]);
      const startSpy = jest.spyOn(service, 'start').mockImplementation(() => {
        shutdown.markShuttingDown();
        return Promise.resolve(undefined as never);
      });

      jest.useFakeTimers();
      try {
        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(AUTOSTART_THROTTLE_MS); // the inter-launch throttle
        await autoStartRun();

        expect(startSpy).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    // The other half of detaching it: a SIGTERM during boot must not leave a browser being launched
    // behind, so the teardown waits for the one in flight rather than racing it.
    it('waits for a launch already in flight before completing shutdown', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([{ id: 'a', name: 'A' }]);
      let releaseLaunch: () => void = () => undefined;
      let launchStarted: () => void = () => undefined;
      const launching = new Promise<void>(resolve => (launchStarted = resolve));
      jest.spyOn(service, 'start').mockImplementation(() => {
        launchStarted();
        return new Promise<never>(resolve => (releaseLaunch = () => resolve(undefined as never)));
      });
      service.onApplicationBootstrap();
      // Not a tick count: wait until the launch is genuinely in flight. Shut down any earlier and
      // the loop's own guard stops it before the first start, which is a different behaviour.
      await launching;

      const destroy = service.onModuleDestroy();
      const blocked = await Promise.race([
        destroy.then(() => 'completed' as const),
        new Promise<'blocked'>(resolve => setTimeout(() => resolve('blocked'), 250)),
      ]);

      expect(blocked).toBe('blocked');
      releaseLaunch();
      await destroy;
    });

    /** An ownership stub for the auto-start run and shutdown; records what releaseAll was told to keep. */
    const withAutoStartOwnership = () => {
      const ownership = {
        kept: [] as string[],
        claimableWhere: jest.fn().mockReturnValue([{}]),
        claim: jest.fn().mockResolvedValue(true),
        release: jest.fn().mockResolvedValue(undefined),
        owns: jest.fn().mockReturnValue(true),
        captureClaim: jest.fn(() => () => true),
        isHeldByOtherNode: jest.fn().mockResolvedValue(false),
        stopExpiredForeignClaim: jest.fn().mockResolvedValue(false),
        onLeaseLoss: jest.fn(),
        setEngineLiveness: jest.fn(),
        startHeartbeat: jest.fn(),
        stopHeartbeat: jest.fn(),
        releaseAll: jest.fn((keep: Iterable<string> = []) => {
          ownership.kept = [...keep];
          return Promise.resolve();
        }),
      };
      Object.assign(service as unknown as Record<string, unknown>, { ownership });
      return ownership;
    };

    // A rejection here would make Nest skip every destroy hook after SessionModule's (webhook drain,
    // queue worker close, usage flush, plugin onDisable), and the claims lapse with their lease anyway.
    it('shuts down even when releasing the session claims fails', async () => {
      const ownership = withAutoStartOwnership();
      ownership.releaseAll.mockRejectedValueOnce(new Error('database is locked'));
      const warn = jest.spyOn((service as unknown as { logger: { warn: jest.Mock } }).logger, 'warn');

      await expect(service.onModuleDestroy()).resolves.toBeUndefined();

      expect(ownership.releaseAll).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not release the session claims'),
        expect.objectContaining({ action: 'session_claim_release_failed', error: 'database is locked' }),
      );
    });

    // An init stalled on an unreachable WhatsApp Web settles only at its deadline (>= 60s), past
    // the kill deadline; the destroy is what ends it, so it cannot wait behind the run.
    it('destroys the engine of a launch in flight instead of waiting for its init to settle', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      const session = createMockSession();
      (repository.find as jest.Mock).mockResolvedValue([session]);
      (repository.findOne as jest.Mock).mockResolvedValue(session);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const ownership = withAutoStartOwnership();
      let resolveInit: () => void = () => undefined;
      mockEngine.initialize.mockImplementationOnce(() => new Promise<void>(resolve => (resolveInit = resolve)));
      // As the whatsapp-web.js adapter does: a teardown landing mid-init settles initialize() quietly.
      mockEngine.destroy.mockImplementationOnce(() => {
        resolveInit();
        return Promise.resolve();
      });
      const logInfo = jest.spyOn((service as unknown as { logger: { log: jest.Mock } }).logger, 'log');
      const flush = async (until: () => boolean): Promise<void> => {
        for (let i = 0; i < 50 && !until(); i++) await new Promise(resolve => setImmediate(resolve));
      };

      service.onApplicationBootstrap();
      await flush(() => mockEngine.initialize.mock.calls.length > 0);
      expect(mockEngine.initialize).toHaveBeenCalledTimes(1);
      const shutdown = service.onModuleDestroy();
      await flush(() => mockEngine.destroy.mock.calls.length > 0);
      const destroyedWhileLaunching = mockEngine.destroy.mock.calls.length;
      // Stands in for the init deadline, so the shutdown completes either way.
      resolveInit();
      await shutdown;

      expect(destroyedWhileLaunching).toBe(1);
      expect(service.isActive(session.id)).toBe(false);
      // The run handed its claim back before the shutdown went on to releaseAll.
      expect(ownership.release).toHaveBeenCalledWith(session.id);
      expect(ownership.release.mock.invocationCallOrder[0]).toBeLessThan(
        ownership.releaseAll.mock.invocationCallOrder[0],
      );
      expect(ownership.kept).toEqual([]);
      expect(logInfo).toHaveBeenCalledWith(
        `Auto-start abandoned for session ${session.name}: shutting down`,
        expect.objectContaining({ action: 'auto_start_aborted' }),
      );
      expect(logInfo).not.toHaveBeenCalledWith(`Auto-started session: ${session.name}`, expect.anything());
    });

    it('logs a launch whose engine shutdown destroyed during its last row read as abandoned', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      const session = createMockSession();
      (repository.find as jest.Mock).mockResolvedValue([session]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      withAutoStartOwnership();
      let releaseRead: () => void = () => undefined;
      let readHeld = false;
      let readsAfterInit = 0;
      // After initialize() the start reads the row twice: the retired check, then the row it answers
      // with. The second is held, past every shutdown check of the start.
      (repository.findOne as jest.Mock).mockImplementation(() => {
        if (mockEngine.initialize.mock.calls.length === 0 || ++readsAfterInit < 2) return Promise.resolve(session);
        readHeld = true;
        return new Promise(resolve => (releaseRead = () => resolve(session)));
      });
      const logInfo = jest.spyOn((service as unknown as { logger: { log: jest.Mock } }).logger, 'log');
      const flush = async (until: () => boolean): Promise<void> => {
        for (let i = 0; i < 50 && !until(); i++) await new Promise(resolve => setImmediate(resolve));
      };

      service.onApplicationBootstrap();
      await flush(() => readHeld);
      expect(readHeld).toBe(true);
      const shutdown = service.onModuleDestroy();
      await flush(() => mockEngine.destroy.mock.calls.length > 0);
      expect(mockEngine.destroy).toHaveBeenCalledTimes(1);
      releaseRead();
      await shutdown;

      expect(service.isActive(session.id)).toBe(false);
      expect(logInfo).toHaveBeenCalledWith(
        `Auto-start abandoned for session ${session.name}: shutting down`,
        expect.objectContaining({ action: 'auto_start_aborted' }),
      );
      expect(logInfo).not.toHaveBeenCalledWith(`Auto-started session: ${session.name}`, expect.anything());
    });

    // A whatsapp-web.js launch still starting Chromium has no browser for the destroy to close, so
    // its init runs until whatsapp-web.js settles it, at worst to the init deadline (>= 60s);
    // shutdown must not wait that out, and must not hand away the claim that browser may still use.
    it('stops waiting for a launch the engine teardown did not end, keeping its claim', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([{ id: 'a', name: 'A' }]);
      const ownership = withAutoStartOwnership();
      let releaseLaunch: () => void = () => undefined;
      let launchStarted: () => void = () => undefined;
      const launching = new Promise<void>(resolve => (launchStarted = resolve));
      // The real start() wraps this, so the launch holds its start reservation as a real one would.
      jest
        .spyOn(service as unknown as { claimAndStart: () => Promise<unknown> }, 'claimAndStart')
        .mockImplementation(() => {
          launchStarted();
          return new Promise<never>(resolve => (releaseLaunch = () => resolve(undefined as never)));
        });

      jest.useFakeTimers();
      try {
        service.onApplicationBootstrap();
        await launching;
        let completed = false;
        const destroy = service.onModuleDestroy().then(() => (completed = true));
        await jest.advanceTimersByTimeAsync(AUTOSTART_SHUTDOWN_WAIT_MS - 1);
        expect(completed).toBe(false);
        await jest.advanceTimersByTimeAsync(1);

        expect(completed).toBe(true);
        await destroy;
        expect(ownership.releaseAll).toHaveBeenCalledTimes(1);
        expect(ownership.kept).toEqual(['a']);
      } finally {
        jest.useRealTimers();
        releaseLaunch();
        await autoStartRun();
      }
    });

    it('ends the run without the inter-launch throttle when a launch fails during shutdown', async () => {
      process.env.AUTO_START_SESSIONS = 'true';
      (repository.find as jest.Mock).mockResolvedValue([
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ]);
      const startSpy = jest.spyOn(service, 'start').mockImplementationOnce(() => {
        (service as unknown as { shuttingDown: boolean }).shuttingDown = true;
        return Promise.reject(new Error('Target closed'));
      });

      jest.useFakeTimers();
      try {
        service.onApplicationBootstrap();
        let ended = false;
        void autoStartRun().then(() => (ended = true));
        await jest.advanceTimersByTimeAsync(AUTOSTART_THROTTLE_MS - 1);

        expect(ended).toBe(true);
        expect(startSpy).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // ── pre-initialize retirement race (lifecycle control during the INITIALIZING DB write) ──
  describe('pre-initialize retirement race', () => {
    type Internals = {
      engines: Map<string, unknown>;
      stoppingSessions: Set<string>;
      initializingSessions: Set<string>;
      reconnectStates: Map<string, unknown>;
      sessionErrors: Map<string, string>;
      pendingInitialStatuses: Map<string, { engine: unknown; promise: Promise<void> }>;
    };
    const intern = () => lifecycle as unknown as Internals;

    /** Polls `check` until it stops throwing, with a bounded number of event-loop flushes. */
    async function waitFor(check: () => void, ticks = 200): Promise<void> {
      for (let i = 0; i < ticks; i++) {
        try {
          check();
          return;
        } catch {
          await new Promise(r => setImmediate(r));
        }
      }
      check();
    }

    /**
     * Drives service.start() until the engine is registered in the map but engine.initialize() has
     * NOT yet been called — i.e. start() is parked inside the deferred `updateStatus(INITIALIZING)`
     * DB write. Yields the handle that settles the deferred write plus a `settleOrder` log that
     * records every persisted mutation' SETTLEMENT (not invocation) so a test can prove the
     * INITIALIZING write settled BEFORE the control action's final write.
     */
    async function startUntilPreInit(): Promise<{
      resolveInit: () => void;
      settleOrder: string[];
      recordTxn: (mark: string) => void;
      startPromise: Promise<unknown>;
    }> {
      const session = createMockSession();
      (repository.findOne as jest.Mock).mockResolvedValue(session);

      const settleOrder: string[] = [];
      let resolveInit: () => void = () => undefined;
      const initWrite = new Promise<void>(resolve => {
        resolveInit = resolve;
      });

      (repository.update as jest.Mock).mockImplementation((id: unknown, payload: { status?: SessionStatus }) => {
        if (id === 'sess-uuid-1' && payload?.status === SessionStatus.INITIALIZING) {
          return initWrite.then(() => {
            settleOrder.push('INITIALIZING');
            return { affected: 1 };
          });
        }
        // All other writes settle immediately and record their settlement order relative to the
        // deferred INITIALIZING write (settlement order, not invocation order, is what persists last).
        return Promise.resolve({ affected: 1 }).then(res => {
          settleOrder.push(payload?.status ?? 'OTHER');
          return res;
        });
      });

      // Wrap the shared transaction mock so a test can record the delete transaction's commit point
      // into the same settlement-order log (delete's "final mutation" is the row removal, not a
      // status write, so it has no SessionStatus value to key on). The shared transaction mock is
      // re-installed per test by beforeEach, so this override need not be restored.
      const recordTxn = (mark: string): void => {
        (dataSource.transaction as jest.Mock).mockImplementation(async (cb: (m: unknown) => Promise<unknown>) => {
          const manager = {
            save: jest.fn().mockImplementation((entity: unknown) => Promise.resolve(entity)),
            remove: jest.fn().mockResolvedValue(undefined),
            delete: jest.fn().mockResolvedValue({ affected: 0 }),
            update: jest.fn().mockResolvedValue({ affected: 0 }),
          };
          const res = await cb(manager);
          settleOrder.push(mark);
          return res;
        });
      };

      // Clear any prior calls so the assertions below only see this start()'s lifecycle.
      mockEngine.initialize.mockClear();

      const startPromise = service.start('sess-uuid-1');
      // Wait until the engine is registered (engines.set happens before the INITIALIZING write).
      await waitFor(() => expect(intern().engines.has('sess-uuid-1')).toBe(true));
      // The engine is in the map but initialize() must not have fired yet (it's gated behind the
      // deferred INITIALIZING write).
      expect(mockEngine.initialize).not.toHaveBeenCalled();

      return { resolveInit, settleOrder, recordTxn, startPromise };
    }

    const expectNoInitializeAfterRetire = (): void => {
      expect(mockEngine.initialize).not.toHaveBeenCalled();
    };

    it.each([
      { action: 'stop' as const },
      { action: 'logout' as const },
      { action: 'delete' as const },
      { action: 'forceKill' as const },
    ])(
      'pre-initialize: $action during the INITIALIZING write retires the engine without calling initialize',
      async ({ action }) => {
        const { resolveInit, settleOrder, recordTxn, startPromise } = await startUntilPreInit();
        const oldEngine = intern().engines.get('sess-uuid-1');

        // For delete, record its row-removal transaction commit into the settlement-order log so the
        // ordering assertion below is meaningful (delete's final mutation is the transaction).
        if (action === 'delete') recordTxn('DELETE_TXN');

        // Kick off the control action while start() is parked behind the deferred INITIALIZING write.
        // In the fixed service this awaits the captured engine's pending initial-status promise
        // (blocked until resolveInit); in the buggy service it completes immediately. Either way it
        // must retire the engine without initialize(). logout may reject if the mock unlink fails.
        const control = ((): Promise<unknown> => {
          switch (action) {
            case 'stop':
              return service.stop('sess-uuid-1');
            case 'logout':
              return service.logout('sess-uuid-1').catch(() => undefined);
            case 'delete':
              return service.delete('sess-uuid-1');
            case 'forceKill':
              return service.forceKill('sess-uuid-1');
          }
        })();

        // Settle the delayed INITIALIZING write so any control action parked on the pending-status
        // await can proceed, then let both control and start() finish. start() may reject (e.g. a
        // post-init guard) — the control action owns the persisted outcome, so swallow that here.
        resolveInit();
        await control;
        await startPromise.catch(() => undefined);
        await waitFor(() => expect(intern().initializingSessions.has('sess-uuid-1')).toBe(false));

        // The adapter was NEVER initialized — no fresh socket on a retired engine.
        expectNoInitializeAfterRetire();

        // The engine is retired: not in the map.
        expect(intern().engines.get('sess-uuid-1')).not.toBe(oldEngine);
        expect(intern().engines.has('sess-uuid-1')).toBe(false);

        // Prove exact persisted ordering: the deferred INITIALIZING write settled BEFORE the control
        // action's final persisted mutation (DISCONNECTED for stop/logout/forceKill, the row-removal
        // transaction for delete). This is settlement order, not just the call set — the control
        // action must remain the final persisted owner.
        const initIdx = settleOrder.indexOf('INITIALIZING');
        expect(initIdx).toBeGreaterThanOrEqual(0);
        const finalMark = action === 'delete' ? 'DELETE_TXN' : SessionStatus.DISCONNECTED;
        const finalIdx = settleOrder.lastIndexOf(finalMark);
        expect(finalIdx).toBeGreaterThanOrEqual(0);
        expect(initIdx).toBeLessThan(finalIdx);

        // A retired start must leave no INITIALIZING persisted (the ordering assertion above), no
        // reconnect timer, no error entry, and no concurrency slot. stop()/forceKill() intentionally
        // leave the stop mark set (a later start() clears it), so that is not asserted here; delete()
        // clears it in its finally.
        expect(intern().initializingSessions.has('sess-uuid-1')).toBe(false);
        expect(intern().reconnectStates.has('sess-uuid-1')).toBe(false);
        expect(intern().sessionErrors.get('sess-uuid-1')).toBeUndefined();
      },
    );

    it('pre-initialize: a swapped map record must not be initialized by the original pending-write path (identity fence)', async () => {
      // The pending initial-status entry is keyed by id but carries the EXACT engine it belongs to.
      // If the map record is replaced before the deferred INITIALIZING write settles, settling that
      // write must NOT initialize the original (now-superseded) engine, and must NOT delete/await a
      // pending entry belonging to a different engine. Guards a naive id-only implementation.
      const { resolveInit, startPromise } = await startUntilPreInit();
      const original = intern().engines.get('sess-uuid-1');

      // Simulate a replacement swapping the live map record out from under the original engine.
      const replacement = { ...mockEngine, initialize: jest.fn().mockResolvedValue(undefined) };
      intern().engines.set('sess-uuid-1', replacement);

      resolveInit();
      await startPromise.catch(() => undefined);
      await waitFor(() => expect(intern().initializingSessions.has('sess-uuid-1')).toBe(false));

      // The original engine is no longer the live one, so its initialize() must NOT fire from the
      // original start()'s post-write path (object-identity fence via isLiveEngine).
      expect((original as { initialize: jest.Mock }).initialize).not.toHaveBeenCalled();
      // The injected replacement was never driven by THIS start()'s deferred-write path either.
      expect(replacement.initialize).not.toHaveBeenCalled();
    });
  });

  describe('session config', () => {
    const writtenConfig = (): Record<string, unknown> => {
      const calls = (repository.update as jest.Mock).mock.calls as unknown[][];
      return (calls[0][1] as { config: Record<string, unknown> }).config;
    };

    beforeEach(() => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      // updateConfig reads the raw column text; serve it from whatever row findOne is mocked to hold.
      const raw = {
        select: () => raw,
        where: () => raw,
        getRawOne: async () => {
          const row = (await (repository.findOne as jest.Mock)()) as Session | null;
          return row ? { config: JSON.stringify(row.config) } : undefined;
        },
      };
      repository.createQueryBuilder = jest.fn().mockReturnValue(raw);
    });

    it('reports the documented defaults for a session that has never been configured', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ config: {} }));

      // maxReconnectAttempts is unlimited by default, which no in-range number can express — it has
      // to serialise as null, not as the cap.
      await expect(service.getConfig('sess-uuid-1')).resolves.toEqual({
        autoRejectCalls: false,
        maxReconnectAttempts: null,
        reconnectBaseDelay: 5000,
        linkPreview: null,
        quietHours: null,
        minGapMs: null,
        maxPerHour: null,
      });
    });

    it('merges into the opaque column, leaving keys it does not own untouched', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ config: { autoRejectCalls: false, somethingOperatorPutHere: 'keep me' } }),
      );

      await service.updateConfig('sess-uuid-1', { autoRejectCalls: true });

      expect(writtenConfig()).toEqual({ autoRejectCalls: true, somethingOperatorPutHere: 'keep me' });
    });

    it('deletes a key on an explicit null, which is the only route back to unlimited reconnects', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ config: { maxReconnectAttempts: 5, autoRejectCalls: true } }),
      );

      const result = await service.updateConfig('sess-uuid-1', { maxReconnectAttempts: null });

      // Deleted outright rather than written as null, so the stored row reads as the default it restores
      // and never depends on how a reader interprets a stored null.
      expect(writtenConfig()).not.toHaveProperty('maxReconnectAttempts');
      expect(writtenConfig()).toEqual({ autoRejectCalls: true });
      expect(result.maxReconnectAttempts).toBeNull();
    });

    it('leaves a key alone when the request simply omits it', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ config: { maxReconnectAttempts: 5, reconnectBaseDelay: 9000 } }),
      );

      await service.updateConfig('sess-uuid-1', { autoRejectCalls: true });

      expect(writtenConfig()).toEqual({ maxReconnectAttempts: 5, reconnectBaseDelay: 9000, autoRejectCalls: true });
    });

    it('stores a linkPreview default and clears it on an explicit null', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ config: { autoRejectCalls: true } }));

      const set = await service.updateConfig('sess-uuid-1', { linkPreview: false });

      expect(writtenConfig()).toEqual({ autoRejectCalls: true, linkPreview: false });
      expect(set.linkPreview).toBe(false);

      (repository.update as jest.Mock).mockClear();
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ config: { autoRejectCalls: true, linkPreview: false } }),
      );
      const cleared = await service.updateConfig('sess-uuid-1', { linkPreview: null });

      expect(writtenConfig()).toEqual({ autoRejectCalls: true });
      expect(cleared.linkPreview).toBeNull();
    });

    it('stores quiet hours, tells the pacing governor, and clears them on an explicit null', async () => {
      const changed: unknown[] = [];
      const off = onSessionQuietHoursChanged((id, config) =>
        changed.push([id, (config as { quietHours?: unknown }).quietHours]),
      );
      try {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ config: { autoRejectCalls: true } }));

        const set = await service.updateConfig('sess-uuid-1', {
          quietHours: { start: 22, end: 7, timeZone: 'Asia/Riyadh' },
        });

        expect(writtenConfig()).toEqual({
          autoRejectCalls: true,
          quietHours: { start: 22, end: 7, timeZone: 'Asia/Riyadh' },
        });
        expect(set.quietHours).toEqual({ start: 22, end: 7, timeZone: 'Asia/Riyadh' });
        expect(changed).toEqual([['sess-uuid-1', { start: 22, end: 7, timeZone: 'Asia/Riyadh' }]]);

        (repository.update as jest.Mock).mockClear();
        const disabled = await service.updateConfig('sess-uuid-1', { quietHours: false });
        expect(writtenConfig()).toEqual({ autoRejectCalls: true, quietHours: false });
        expect(disabled.quietHours).toBe(false);

        (repository.update as jest.Mock).mockClear();
        const cleared = await service.updateConfig('sess-uuid-1', { quietHours: null });
        expect(writtenConfig()).toEqual({ autoRejectCalls: true });
        expect(cleared.quietHours).toBeNull();

        // A write that never mentions quiet hours leaves the governor's copy alone.
        await service.updateConfig('sess-uuid-1', { autoRejectCalls: false });
        expect(changed).toHaveLength(3);
      } finally {
        off();
      }
    });

    it.each(['minGapMs', 'maxPerHour'] as const)(
      'stores %s, tells the pacing governor, and clears it on an explicit null',
      async key => {
        const changed: unknown[] = [];
        const off = onSessionQuietHoursChanged((id, config) =>
          changed.push([id, (config as Record<string, unknown>)[key]]),
        );
        try {
          (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ config: { linkPreview: false } }));
          for (const [value, stored] of [
            [3000, { linkPreview: false, [key]: 3000 }],
            [0, { linkPreview: false, [key]: 0 }],
            [null, { linkPreview: false }],
          ] as const) {
            (repository.update as jest.Mock).mockClear();
            const answer = await service.updateConfig('sess-uuid-1', { [key]: value });
            expect(writtenConfig()).toEqual(stored);
            expect(answer[key]).toBe(value);
          }
          expect(changed).toEqual([
            ['sess-uuid-1', 3000],
            ['sess-uuid-1', 0],
            ['sess-uuid-1', undefined],
          ]);
        } finally {
          off();
        }
      },
    );

    it.each(['minGapMs', 'maxPerHour'])('reports a stored %s as the governor reads it', async key => {
      for (const [stored, reported] of [
        [false, 0],
        ['3000', null],
        [3_600_001, null],
        [1.5, null],
      ]) {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ config: { [key]: stored } }));
        await expect(service.getConfig('sess-uuid-1')).resolves.toMatchObject({ [key]: reported });
      }
    });

    it('reports stored quiet hours it would not honour as null, as the governor reads them', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ config: { quietHours: { start: 5, end: 5 } } }),
      );

      await expect(service.getConfig('sess-uuid-1')).resolves.toMatchObject({ quietHours: null });
    });

    it('does not read a truthy non-boolean as opted in, matching maybeAutoRejectCall', async () => {
      // The column is opaque, so a legacy row can hold anything. maybeAutoRejectCall gates on
      // `=== true`; reporting 'yes' as enabled here would tell an operator calls are being rejected
      // when the engine will never reject one.
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession({ config: { autoRejectCalls: 'yes' } }));

      await expect(service.getConfig('sess-uuid-1')).resolves.toMatchObject({ autoRejectCalls: false });
    });

    it('reports an out-of-range legacy value as the engine will actually apply it', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ config: { maxReconnectAttempts: 999, reconnectBaseDelay: 1 } }),
      );

      // Written before this endpoint existed, so it never passed the DTO bounds. The clamp is still
      // the authority at use time, and this must agree with it rather than echo the stored value.
      await expect(service.getConfig('sess-uuid-1')).resolves.toEqual({
        autoRejectCalls: false,
        maxReconnectAttempts: 20,
        reconnectBaseDelay: 1000,
        linkPreview: null,
        quietHours: null,
        minGapMs: null,
        maxPerHour: null,
      });
    });

    // A row created before the create body validated config, or carried in by a data import, can hold a
    // fractional delay. The response field is an integer to every client that decodes it.
    it('reports a fractional legacy reconnectBaseDelay as an integer on GET', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ config: { reconnectBaseDelay: 2500.5 } }),
      );

      const result = await service.getConfig('sess-uuid-1');

      expect(result.reconnectBaseDelay).toBe(2500);
    });

    it('reports a fractional legacy reconnectBaseDelay as an integer after a PATCH of another key', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ config: { reconnectBaseDelay: 2500.5 } }),
      );

      const result = await service.updateConfig('sess-uuid-1', { autoRejectCalls: true });

      // The stored value is the operator's and stays as it is; only the reported one is resolved.
      expect(writtenConfig()).toEqual({ reconnectBaseDelay: 2500.5, autoRejectCalls: true });
      expect(result.reconnectBaseDelay).toBe(2500);
    });
  });

  describe('session proxy', () => {
    beforeEach(() => {
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
    });

    it('reports disabled when no proxy is configured', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());

      await expect(service.getProxy('sess-uuid-1')).resolves.toEqual({
        enabled: false,
        proxyType: null,
        proxyHost: null,
        hasCredentials: false,
      });
    });

    it('masks credentials and returns host:port only', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({
          proxyUrl: 'http://user:pass@proxy.internal:8080',
          proxyType: 'http',
        }),
      );

      await expect(service.getProxy('sess-uuid-1')).resolves.toEqual({
        enabled: true,
        proxyType: 'http',
        proxyHost: 'proxy.internal:8080',
        hasCredentials: true,
      });
    });

    it('persists a new proxy URL without writing proxyType', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());

      const result = await service.updateProxy('sess-uuid-1', {
        proxyUrl: 'http://proxy.internal:8080',
      });

      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', {
        proxyUrl: 'http://proxy.internal:8080',
        proxyType: null,
      });
      expect(result).toEqual({
        enabled: true,
        proxyType: 'http',
        proxyHost: 'proxy.internal:8080',
        hasCredentials: false,
      });
    });

    it('derives socks5 from the URL scheme after update', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(createMockSession());

      const result = await service.updateProxy('sess-uuid-1', {
        proxyUrl: 'socks5://proxy.internal:1080',
      });

      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', {
        proxyUrl: 'socks5://proxy.internal:1080',
        proxyType: null,
      });
      expect(result.proxyType).toBe('socks5');
    });

    it('clears both columns when proxyUrl is null', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockSession({ proxyUrl: 'http://proxy.internal:8080', proxyType: 'http' }),
      );

      const result = await service.updateProxy('sess-uuid-1', { proxyUrl: null });

      expect(repository.update).toHaveBeenCalledWith('sess-uuid-1', {
        proxyUrl: null,
        proxyType: null,
      });
      expect(result.enabled).toBe(false);
    });
  });
});
