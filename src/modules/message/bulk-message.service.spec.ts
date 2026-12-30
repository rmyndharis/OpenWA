import { captureSessionWrites, SessionWriteScope } from '../../common/utils/session-write-scope';
import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { LoggerService } from '../../common/services/logger.service';
import { ShutdownService } from '../../common/services/shutdown.service';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Repository } from 'typeorm';
import { failUnfinishedSessionBatches } from './batch-media.util';
import {
  BulkMessageService,
  resolveFinalBatchStatus,
  sanitizeBatchError,
  resolveMaxConcurrentBatches,
} from './bulk-message.service';
import { MessageBatch, BatchStatus, BatchMessageStatus, BatchMessageResult } from './entities/message-batch.entity';
import { MessageBatchResult } from './entities/message-batch-result.entity';
import { MessageStatus } from './entities/message.entity';
import { SendBulkMessageDto } from './dto/bulk-message.dto';
import { EngineRegistry } from '../../engine/engine-registry.service';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { MessageService } from './message.service';
import { SendPacingService, SEND_PACING_LIMITED } from './send-pacing.service';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { SessionService } from '../session/session.service';
import { HookManager } from '../../core/hooks';
import { SsrfBlockedError, SSRF_BLOCKED_CLIENT_MESSAGE } from '../../common/security/ssrf-guard';
import { EnginePageError } from '../../common/errors/engine-page.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { markNothingSent, markOutcomeUnknown } from '../../common/errors/engine-not-sent.error';
import { mapSendRefusal } from '../../engine/adapters/baileys-messaging';
import { Boom } from '@hapi/boom';
import { RecipientUnreachableError } from '../../common/errors/recipient-unreachable.error';
import * as offThreadReads from '../../database/off-thread-reads';

/** Regression lock for the terminal-status decision (cancel-clobber + stopOnError overwrite bugs). */
describe('resolveFinalBatchStatus', () => {
  it('CANCELLED wins even when messages were sent/failed (no clobber back to PROCESSING/COMPLETED)', () => {
    expect(resolveFinalBatchStatus(true, false, { sent: 3, failed: 1 })).toBe(BatchStatus.CANCELLED);
  });

  it('cancellation takes precedence over stop-on-error', () => {
    expect(resolveFinalBatchStatus(true, true, { sent: 0, failed: 1 })).toBe(BatchStatus.CANCELLED);
  });

  it('stopOnError → FAILED even when some messages already sent (not COMPLETED)', () => {
    expect(resolveFinalBatchStatus(false, true, { sent: 5, failed: 1 })).toBe(BatchStatus.FAILED);
  });

  it('all attempts failed → FAILED', () => {
    expect(resolveFinalBatchStatus(false, false, { sent: 0, failed: 4 })).toBe(BatchStatus.FAILED);
  });

  it('some sent (with or without failures) → COMPLETED', () => {
    expect(resolveFinalBatchStatus(false, false, { sent: 4, failed: 0 })).toBe(BatchStatus.COMPLETED);
    expect(resolveFinalBatchStatus(false, false, { sent: 3, failed: 1 })).toBe(BatchStatus.COMPLETED);
  });
});

describe('resolveMaxConcurrentBatches', () => {
  const prev = process.env.BULK_MAX_CONCURRENT_BATCHES;
  afterEach(() => {
    if (prev === undefined) delete process.env.BULK_MAX_CONCURRENT_BATCHES;
    else process.env.BULK_MAX_CONCURRENT_BATCHES = prev;
  });

  it('treats a blank BULK_MAX_CONCURRENT_BATCHES as unset, not as 0 (unlimited)', () => {
    process.env.BULK_MAX_CONCURRENT_BATCHES = '';
    expect(resolveMaxConcurrentBatches()).toBe(50);
  });
});

/** Regression lock: orphaned (restart-interrupted) PROCESSING batches are transitioned. */
describe('BulkMessageService.onApplicationBootstrap', () => {
  let service: BulkMessageService;
  let repo: { find: jest.Mock; findOne: jest.Mock; save: jest.Mock; update: jest.Mock };
  const failedWrite = (id: string): [object, unknown] => [
    { id, status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]) },
    expect.objectContaining({ status: BatchStatus.FAILED }) as unknown,
  ];

  beforeEach(async () => {
    repo = {
      find: jest.fn().mockResolvedValue([]),
      // A reaper scans ids, then reads each row whole: that read answers from the rows the scan was given.
      findOne: jest.fn(async ({ where }: { where: { id: string } }) => {
        const scanned = (await repo.find.mock.results.at(-1)?.value) as MessageBatch[] | undefined;
        return scanned?.find(batch => batch.id === where.id) ?? null;
      }),
      save: jest.fn().mockImplementation(b => Promise.resolve(b)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BulkMessageService,
        { provide: getRepositoryToken(MessageBatch, 'data'), useValue: repo },
        EngineRegistry,
        { provide: MessageService, useValue: { saveOutgoingMessage: jest.fn() } },
        {
          // Pacing is off by default; its own spec covers the governor. Here it must simply not
          // refuse, so the bulk assertions exercise the paths they were written for.
          provide: SendPacingService,
          useValue: {
            handOver: (_: string, send: () => unknown) => send(),
            batchWaitMs: () => 0,
            assertSendAllowed: jest.fn().mockResolvedValue(undefined),
            assertOutsideQuietHours: jest.fn(),
            recordSendFailure: jest.fn(),
            recordSendSuccess: jest.fn(),
          },
        },
        {
          provide: HookManager,
          useValue: {
            execute: jest
              .fn()
              .mockImplementation((_e: string, d: unknown) => Promise.resolve({ continue: true, data: d })),
          },
        },
      ],
    }).compile();
    service = module.get<BulkMessageService>(BulkMessageService);
  });

  it('marks an orphaned PROCESSING batch FAILED on startup (no auto-resume)', async () => {
    const batch = { id: 'b1', status: BatchStatus.PROCESSING } as unknown as MessageBatch;
    repo.find.mockResolvedValue([batch]);

    await service.onApplicationBootstrap();

    expect(repo.find).toHaveBeenCalledWith({
      select: { id: true, sessionId: true },
      where: { status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]) },
    });
    expect(repo.update).toHaveBeenCalledWith(...failedWrite('b1'));
    expect(repo.save).not.toHaveBeenCalled();
  });

  // The process died between persisting the batch and its start transition. No run exists at boot,
  // so the row would otherwise stay PENDING forever: no reaper or retention sweep ever selects it.
  it('marks a PENDING batch a previous process never started FAILED on startup', async () => {
    repo.find.mockResolvedValue([{ id: 'b-new', status: BatchStatus.PENDING, messages: [] }]);

    await service.onApplicationBootstrap();

    expect(repo.update).toHaveBeenCalledWith(...failedWrite('b-new'));
  });

  // FAILED is terminal, and the status route documents completedAt as null only while a batch runs.
  it('stamps completedAt on a batch it fails, like every other terminal write', async () => {
    repo.find.mockResolvedValue([{ id: 'b1', status: BatchStatus.PROCESSING, messages: [] }]);

    await service.onApplicationBootstrap();

    const written = (repo.update.mock.calls[0] as [unknown, Partial<MessageBatch>])[1];
    expect(written.completedAt).toBeInstanceOf(Date);
  });

  it('does nothing when there are no orphaned batches', async () => {
    repo.find.mockResolvedValue([]);
    await service.onApplicationBootstrap();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('counts on startup only the batches the guarded update actually failed', async () => {
    const stale = { id: 'b-done', status: BatchStatus.PROCESSING, messages: [] };
    const orphan = { id: 'b-dead', status: BatchStatus.PROCESSING, messages: [] };
    repo.find.mockResolvedValue([stale, orphan]);
    repo.update.mockImplementation((where: { id: string }) =>
      Promise.resolve({ affected: where.id === 'b-dead' ? 1 : 0 }),
    );
    const warn = jest.spyOn((service as unknown as { logger: LoggerService }).logger, 'warn').mockImplementation();

    await service.onApplicationBootstrap();

    expect(repo.update).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      'Marked 1 orphaned unfinished batch(es) FAILED on startup (interrupted by a restart)',
    );
  });

  /**
   * The takeover path's reconcile: adopting a session from a lapsed node must fail THAT session's
   * stuck batches (same no-auto-resume policy as boot — the dead node's already-sent messages are
   * unknowable), scoped strictly to the one session, with inline media payloads stripped.
   */
  it('reapProcessingBatches fails only the given session’s unfinished batches and strips payloads', async () => {
    const mine = {
      id: 'b1',
      sessionId: 'sess-a',
      status: BatchStatus.PROCESSING,
      messages: [{ content: { image: { base64: 'x'.repeat(64) } } }],
    } as unknown as MessageBatch;
    repo.find.mockResolvedValue([mine]);

    const reaped = await service.reapProcessingBatches('sess-a', 'session adopted from a lapsed node');

    expect(repo.find).toHaveBeenCalledWith({
      select: { id: true },
      where: { status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]), sessionId: 'sess-a' },
    });
    expect(reaped).toBe(1);
    expect(repo.update).toHaveBeenCalledWith(...failedWrite('b1'));
    const written = (repo.update.mock.calls[0] as [unknown, Partial<MessageBatch>])[1];
    expect(JSON.stringify(written.messages)).not.toContain('x'.repeat(64));
  });

  // The row was read as PROCESSING, but a batch can finalize before the write lands. The guard in the
  // UPDATE matches nothing then, and the reap must neither count it nor touch its terminal state.
  it('reapProcessingBatches does not count a batch that completed after it was read', async () => {
    const stale = { id: 'b-done', sessionId: 'sess-a', status: BatchStatus.PROCESSING, messages: [] };
    const orphan = { id: 'b-dead', sessionId: 'sess-a', status: BatchStatus.PROCESSING, messages: [] };
    repo.find.mockResolvedValue([stale, orphan]);
    repo.update.mockImplementation((where: { id: string }) =>
      Promise.resolve({ affected: where.id === 'b-dead' ? 1 : 0 }),
    );

    const reaped = await service.reapProcessingBatches('sess-a', 'session adopted from a lapsed node');

    expect(reaped).toBe(1);
    expect(repo.update).toHaveBeenCalledWith(...failedWrite('b-done'));
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('reapProcessingBatches leaves alone a PROCESSING batch this process is still running', async () => {
    // A batch this process still runs for the session, from an earlier stint as its holder or a
    // stale engine, is not the lapsed holder's to fail.
    const running = { id: 'b-live', sessionId: 'sess-a', status: BatchStatus.PROCESSING, messages: [] };
    const orphan = { id: 'b-dead', sessionId: 'sess-a', status: BatchStatus.PROCESSING, messages: [] };
    repo.find.mockResolvedValue([running, orphan]);
    (service as unknown as { processingBatches: Map<string, boolean> }).processingBatches.set('b-live', true);

    const reaped = await service.reapProcessingBatches('sess-a', 'session adopted from a lapsed node');

    expect(reaped).toBe(1);
    expect(repo.update).toHaveBeenCalledTimes(1);
    expect(repo.update).toHaveBeenCalledWith(...failedWrite('b-dead'));
  });

  // An explicit start or stop takes a session over from a lapsed node as much as the takeover sweep
  // does, so the reap is handed to the ownership service all of them go through.
  it('hands the lapsed-holder reap to the ownership service', async () => {
    const onAdoption = jest.fn<void, [(sessionId: string) => Promise<unknown>]>();
    const svc = new BulkMessageService(
      repo as never,
      new EngineRegistry(),
      {} as never,
      {} as never,
      {} as never,
      { onAdoption } as never,
    );
    svc.onModuleInit();
    repo.find.mockResolvedValue([{ id: 'b-dead', sessionId: 'sess-a', status: BatchStatus.PENDING, messages: [] }]);

    await onAdoption.mock.calls[0][0]('sess-a');

    expect(repo.find).toHaveBeenCalledWith({
      select: { id: true },
      where: { status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]), sessionId: 'sess-a' },
    });
    expect(repo.update).toHaveBeenCalledWith(...failedWrite('b-dead'));
  });

  /**
   * A batch is only ever driven by the process holding its session's engine, so on a second replica
   * "PROCESSING" does not mean "abandoned". Reaping a peer's batch tells the caller their send
   * failed while the messages continue going out — a wrong answer about work that is still running.
   */
  describe('with another node in play', () => {
    /** Rebuild the service with an ownership service that owns only `ownedSessionIds`. */
    const withOwnership = async (ownedSessionIds: string[]): Promise<BulkMessageService> => {
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          BulkMessageService,
          { provide: getRepositoryToken(MessageBatch, 'data'), useValue: repo },
          EngineRegistry,
          { provide: MessageService, useValue: { saveOutgoingMessage: jest.fn() } },
          {
            provide: SendPacingService,
            useValue: {
              handOver: (_: string, send: () => unknown) => send(),
              batchWaitMs: () => 0,
              assertSendAllowed: jest.fn().mockResolvedValue(undefined),
              assertOutsideQuietHours: jest.fn(),
              recordSendFailure: jest.fn(),
              recordSendSuccess: jest.fn(),
            },
          },
          {
            provide: HookManager,
            useValue: {
              execute: jest
                .fn()
                .mockImplementation((_e: string, d: unknown) => Promise.resolve({ continue: true, data: d })),
            },
          },
          {
            provide: SessionOwnershipService,
            useValue: {
              claimable: jest.fn((ids: string[]) => Promise.resolve(ids.filter(id => ownedSessionIds.includes(id)))),
            },
          },
        ],
      }).compile();
      return module.get<BulkMessageService>(BulkMessageService);
    };

    it('leaves a batch alone when its session belongs to another node', async () => {
      const peers = { id: 'b1', sessionId: 'peer-session', status: BatchStatus.PROCESSING } as MessageBatch;
      repo.find.mockResolvedValue([peers]);

      await (await withOwnership([])).onApplicationBootstrap();

      expect(repo.update).not.toHaveBeenCalled();
    });

    it('still reaps a batch whose session this node may claim', async () => {
      const mine = { id: 'b2', sessionId: 'my-session', status: BatchStatus.PROCESSING } as MessageBatch;
      repo.find.mockResolvedValue([mine]);

      await (await withOwnership(['my-session'])).onApplicationBootstrap();

      expect(repo.update).toHaveBeenCalledWith(...failedWrite('b2'));
    });

    it('reaps only its own when both are present', async () => {
      const mine = { id: 'b2', sessionId: 'my-session', status: BatchStatus.PROCESSING } as MessageBatch;
      const peers = { id: 'b1', sessionId: 'peer-session', status: BatchStatus.PROCESSING } as MessageBatch;
      repo.find.mockResolvedValue([mine, peers]);

      await (await withOwnership(['my-session'])).onApplicationBootstrap();

      expect(repo.update).toHaveBeenCalledTimes(1);
      expect(repo.update).toHaveBeenCalledWith(...failedWrite('b2'));
    });
  });
});

/**
 * An unfinished batch still holds its media payloads (they are dropped on its terminal write), so a reaper
 * that reads every unfinished row at once holds all of them together, a live peer's included: after a crash
 * mid-run that can be more than the restart has room for.
 */
describe('reaping unfinished batches', () => {
  const payload = 'QUJD'.repeat(256);
  let db: DataSource;
  let repository: Repository<MessageBatch>;
  /** Per read, the batches it brought in with their stored messages. */
  let reads: string[][];

  beforeEach(async () => {
    db = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [MessageBatch],
      synchronize: true,
    }).initialize();
    repository = db.getRepository(MessageBatch);
    reads = [];
    const record = <T extends MessageBatch | MessageBatch[] | null>(rows: T): T => {
      reads.push(([rows ?? []].flat() as MessageBatch[]).filter(row => row.messages).map(row => row.batchId));
      return rows;
    };
    const find = repository.find.bind(repository);
    const findOne = repository.findOne.bind(repository);
    jest.spyOn(repository, 'find').mockImplementation(async options => record(await find(options)));
    jest.spyOn(repository, 'findOne').mockImplementation(async options => record(await findOne(options)));
  });

  afterEach(() => db.destroy());

  const store = (batchId: string, sessionId: string): Promise<MessageBatch> =>
    repository.save({
      batchId,
      sessionId,
      status: BatchStatus.PROCESSING,
      messages: [{ chatId: '628111111111@c.us', type: 'image', content: { image: { base64: payload } } }],
      options: { delayBetweenMessages: 1000, randomizeDelay: false, stopOnError: false },
      progress: { total: 1, pending: 1, sent: 0, failed: 0, cancelled: 0 },
      results: [],
      currentIndex: 0,
    } as Partial<MessageBatch>);

  /** A process that may claim only `owned` sessions; every other one is held by a live peer. */
  const reaper = (owned: string[]): BulkMessageService =>
    new BulkMessageService(
      repository,
      new EngineRegistry(),
      {} as never,
      {} as never,
      {} as never,
      {
        claimable: (ids: string[]) => Promise.resolve(ids.filter(id => owned.includes(id))),
      } as never,
    );

  const stateOf = async (batchId: string): Promise<[BatchStatus, boolean]> => {
    const row = await db.manager.findOneByOrFail(MessageBatch, { batchId });
    return [row.status, JSON.stringify(row.messages).includes(payload)];
  };

  it('reads the batches it fails one at a time at boot, and never one a live peer holds', async () => {
    await store('mine-1', 'my-session');
    await store('mine-2', 'my-session');
    await store('peers', 'peer-session');

    await reaper(['my-session']).onApplicationBootstrap();

    expect(reads.flat().sort()).toEqual(['mine-1', 'mine-2']);
    expect(Math.max(...reads.map(read => read.length))).toBe(1);
    expect(await stateOf('mine-1')).toEqual([BatchStatus.FAILED, false]);
    expect(await stateOf('peers')).toEqual([BatchStatus.PROCESSING, true]);
  });

  it('reads the batches it fails one at a time on a takeover, and never one this process still runs', async () => {
    const running = await store('running', 's1');
    await store('dead-1', 's1');
    await store('dead-2', 's1');
    const bulk = reaper(['s1']);
    (bulk as unknown as { processingBatches: Map<string, boolean> }).processingBatches.set(running.id, true);

    expect(await bulk.reapProcessingBatches('s1', 'session taken from a lapsed node')).toBe(2);

    expect(reads.flat().sort()).toEqual(['dead-1', 'dead-2']);
    expect(Math.max(...reads.map(read => read.length))).toBe(1);
    expect(await stateOf('dead-1')).toEqual([BatchStatus.FAILED, false]);
    expect(await stateOf('running')).toEqual([BatchStatus.PROCESSING, true]);
  });

  it("reads a session's batches one at a time when it fails them all", async () => {
    await store('one', 's1');
    await store('two', 's1');

    await failUnfinishedSessionBatches(db, 's1');

    expect(reads.flat().sort()).toEqual(['one', 'two']);
    expect(Math.max(...reads.map(read => read.length))).toBe(1);
    expect(await stateOf('two')).toEqual([BatchStatus.FAILED, false]);
  });
});

/** Regression lock: an SSRF block (which names the internal host/IP) must not be stored verbatim. */
describe('sanitizeBatchError', () => {
  it('replaces an SSRF block message with a generic one (no internal address leak)', () => {
    const result = sanitizeBatchError(
      new SsrfBlockedError('Host evil.example resolves to a blocked internal address: 169.254.169.254'),
    );
    expect(result.message).not.toContain('169.254.169.254');
    expect(result.code).toBe('SEND_BLOCKED');
  });

  it('passes through an ordinary error message under SEND_FAILED', () => {
    const result = sanitizeBatchError(new Error('Session is not active'));
    expect(result).toEqual({ code: 'SEND_FAILED', message: 'Session is not active' });
  });

  it('keeps the pacing code, so a policy 429 is distinguishable from an engine refusal', () => {
    const refusal = new HttpException(
      { statusCode: 429, message: 'Daily send allowance of 20 reached', code: 'SEND_PACING_LIMITED' },
      429,
    );
    const result = sanitizeBatchError(refusal);
    expect(result).toEqual({ code: 'SEND_PACING_LIMITED', message: 'Daily send allowance of 20 reached' });
  });

  it('keeps the rule and the wait of a pacing refusal', () => {
    const refusal = new HttpException(
      { message: 'paused', code: 'SEND_PACING_LIMITED', reason: 'quiet_hours', retryAfterSeconds: 3600 },
      429,
    );
    expect(sanitizeBatchError(refusal)).toMatchObject({ reason: 'quiet_hours', retryAfterSeconds: 3600 });
  });

  it('adds neither to any other error, even one whose body carries them', () => {
    const conflict = new HttpException(
      { message: 'reloading', code: 'ENGINE_PAGE_RELOADING', reason: 'x', retryAfterSeconds: 5 },
      409,
    );
    expect(sanitizeBatchError(conflict)).toEqual({ code: 'SEND_FAILED', message: expect.any(String) as string });
  });
});

describe('BulkMessageService.processBatch', () => {
  let service: BulkMessageService;
  let repo: { findOne: jest.Mock; save: jest.Mock; update: jest.Mock; delete: jest.Mock };
  let messageService: { saveOutgoingMessage: jest.Mock };
  let engine: {
    sendTextMessage: jest.Mock;
    sendImageMessage?: jest.Mock;
    sendVideoMessage?: jest.Mock;
    sendAudioMessage?: jest.Mock;
    sendDocumentMessage?: jest.Mock;
  };
  let engines: EngineRegistry;
  let hookManager: { execute: jest.Mock };
  let pacing: {
    handOver: jest.Mock;
    batchDurationMs: jest.Mock;
    batchWaitMs: jest.Mock;
    assertSendAllowed: jest.Mock;
    assertOutsideQuietHours: jest.Mock;
    recordSendFailure: jest.Mock;
    recordSendSuccess: jest.Mock;
  };
  let shutdown: ShutdownService;

  const makeBatch = (messageCount: number): MessageBatch =>
    ({
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.PENDING,
      currentIndex: 0,
      messages: Array.from({ length: messageCount }, (_, i) => ({
        chatId: `c${i}@c.us`,
        type: 'text',
        content: { text: 'hi' },
      })),
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: messageCount, sent: 0, failed: 0, pending: messageCount, cancelled: 0 },
      results: [],
    }) as unknown as MessageBatch;

  beforeEach(async () => {
    engine = {
      sendTextMessage: jest.fn().mockResolvedValue({ id: 'wa1', timestamp: 111 }),
      sendImageMessage: jest.fn().mockResolvedValue({ id: 'wa1', timestamp: 111 }),
      sendAudioMessage: jest.fn().mockResolvedValue({ id: 'wa1', timestamp: 111 }),
    };
    engines = new EngineRegistry();
    engines.set('s1', engine as unknown as IWhatsAppEngine);
    messageService = { saveOutgoingMessage: jest.fn().mockResolvedValue(undefined) };
    hookManager = {
      execute: jest.fn().mockImplementation((_e: string, data: unknown) => Promise.resolve({ continue: true, data })),
    };
    pacing = {
      handOver: jest.fn((_: string, send: () => unknown) => send()),
      batchDurationMs: jest.fn(),
      batchWaitMs: jest.fn().mockReturnValue(0),
      assertSendAllowed: jest.fn().mockResolvedValue(undefined),
      assertOutsideQuietHours: jest.fn(),
      recordSendFailure: jest.fn(),
      recordSendSuccess: jest.fn(),
    };
    repo = {
      findOne: jest.fn(),
      save: jest.fn().mockImplementation(b => Promise.resolve(b)),
      // Guarded status writes: default to "the row matched" (1 affected), as when no cancel committed.
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BulkMessageService,
        { provide: getRepositoryToken(MessageBatch, 'data'), useValue: repo },
        { provide: EngineRegistry, useValue: engines },
        { provide: MessageService, useValue: messageService },
        {
          provide: SendPacingService,
          useValue: pacing,
        },
        { provide: HookManager, useValue: hookManager },
        ShutdownService,
      ],
    }).compile();
    service = module.get<BulkMessageService>(BulkMessageService);
    shutdown = module.get(ShutdownService);
  });

  const runProcessBatch = (): Promise<void> =>
    (
      service as unknown as {
        processBatch: (id: string, reserved: boolean, lifetime: SessionWriteScope) => Promise<void>;
      }
    ).processBatch('b1', false, captureSessionWrites(repo, 's1'));

  const inFlightMarkers = (): Map<string, boolean> =>
    (service as unknown as { processingBatches: Map<string, boolean> }).processingBatches;

  // A run that throws would otherwise leave the row PENDING or PROCESSING with nothing left to move
  // it on while this process lives: the reapers only run at boot and on a session takeover.
  it.each([
    ['the pickup read', () => repo.findOne.mockRejectedValueOnce(new Error('database unavailable'))],
    [
      'the start transition',
      () => {
        repo.findOne.mockResolvedValue(makeBatch(1));
        repo.update.mockRejectedValueOnce(new Error('database unavailable'));
      },
    ],
  ])('fails the batch when %s throws, and rethrows', async (_label, arrange) => {
    arrange();

    await expect(runProcessBatch()).rejects.toThrow('database unavailable');

    expect(repo.update).toHaveBeenLastCalledWith(
      { id: 'b1', status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]) },
      expect.objectContaining({ status: BatchStatus.FAILED, completedAt: expect.any(Date) as unknown }),
    );
    expect(inFlightMarkers().has('b1')).toBe(false);
  });

  // Only this run knows what it sent: a FAILED written without that would report delivered items as
  // pending, and a re-issue of the unsent items would send them again.
  it('records what the run sent when a progress write throws after a send', async () => {
    repo.findOne.mockResolvedValue(makeBatch(3));
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition
      .mockRejectedValueOnce(new Error('database unavailable')); // progress write after item 0 was sent

    await expect(runProcessBatch()).rejects.toThrow('database unavailable');

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    const [criteria, partial] = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).at(-1)!;
    expect(criteria).toEqual({ id: 'b1', status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]) });
    expect(partial.status).toBe(BatchStatus.FAILED);
    expect(partial.results?.[0].status).toBe(BatchMessageStatus.SENT);
    expect(partial.progress).toMatchObject({ sent: 1, pending: 2 });
    expect(partial.currentIndex).toBe(1);
  });

  // A cancel leaves the end of the batch to its run, which has to write it however it ends.
  it('ends a batch cancelled meanwhile, with what the run sent, when a progress write throws', async () => {
    repo.findOne.mockResolvedValue(makeBatch(3));
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition
      .mockRejectedValueOnce(new Error('database unavailable')) // progress write after item 0 was sent
      .mockResolvedValueOnce({ affected: 0 }); // the FAILED finds the row cancelled

    await expect(runProcessBatch()).rejects.toThrow('database unavailable');

    const [criteria, partial] = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).at(-1)!;
    expect(criteria).toEqual({ id: 'b1', status: BatchStatus.CANCELLED });
    expect(partial.completedAt).toEqual(expect.any(Date));
    expect(partial.results?.map(result => result.status)).toEqual([BatchMessageStatus.SENT]);
    expect(partial.progress).toEqual({ total: 3, sent: 1, failed: 0, pending: 0, cancelled: 2 });
  });

  // Shutdown releases this node's sessions, and the node that starts one next does not adopt it from
  // a lapsed lease, so it never reaps a batch left PROCESSING here.
  it('fails a running batch on shutdown, and the run records what it sent under that FAILED', async () => {
    repo.findOne
      .mockResolvedValueOnce(makeBatch(3)) // pickup
      .mockResolvedValueOnce(makeBatch(3)) // the shutdown read
      .mockResolvedValueOnce({ status: BatchStatus.FAILED }); // re-read after the progress write missed
    inFlightMarkers().set('b1', true);
    engine.sendTextMessage.mockImplementationOnce(async () => {
      await service.onModuleDestroy(); // the process shuts down while the first send is in flight
      return { id: 'wa1', timestamp: 111 };
    });
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition
      .mockResolvedValueOnce({ affected: 1 }) // the shutdown write: PROCESSING -> FAILED
      .mockResolvedValueOnce({ affected: 0 }); // progress write at i=0: the row is FAILED now

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    const calls = repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>;
    expect(calls[1]).toEqual([
      { id: 'b1', status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]) },
      expect.objectContaining({ status: BatchStatus.FAILED }),
    ]);
    const [criteria, partial] = calls.at(-1)!;
    expect(criteria).toEqual({ id: 'b1', status: BatchStatus.FAILED });
    expect(partial.status).toBeUndefined();
    expect(partial.results).toHaveLength(1);
  });

  it('strips the stored media payloads when it fails a batch on shutdown', async () => {
    const batch = makeBatch(1);
    batch.messages = [
      { chatId: 'c0@c.us', type: 'image', content: { image: { base64: 'QkFTRTY0', mimetype: 'image/png' } } },
    ];
    repo.findOne.mockResolvedValueOnce(batch);
    inFlightMarkers().set('b1', true);
    repo.update.mockResolvedValueOnce({ affected: 1 });

    await service.onModuleDestroy();

    const [, partial] = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>)[0];
    expect(partial.status).toBe(BatchStatus.FAILED);
    const img = (partial.messages![0].content as { image?: { base64?: unknown; mimetype?: string } }).image;
    expect(img?.base64).toBeUndefined();
    expect(img?.mimetype).toBe('image/png');
    expect(inFlightMarkers().get('b1')).toBe(false);
  });

  // A read ahead on the reader thread runs after any already under way there, for as long as their rows take.
  it('fails an in-flight batch on shutdown without waiting for the reader thread', async () => {
    const warm = jest.spyOn(offThreadReads, 'warmFind').mockReturnValue(new Promise<void>(() => undefined));
    repo.findOne.mockResolvedValueOnce(makeBatch(1));
    inFlightMarkers().set('b1', true);
    repo.update.mockResolvedValueOnce({ affected: 1 });

    let ended = false;
    void service.onModuleDestroy().then(() => (ended = true));
    for (let turn = 0; turn < 20 && !ended; turn++) await new Promise(resolve => setImmediate(resolve));
    warm.mockRestore();

    expect(ended).toBe(true);
    expect(inFlightMarkers().get('b1')).toBe(false);
  });

  it('leaves a batch alone on shutdown when it already ended', async () => {
    inFlightMarkers().set('b1', true);
    repo.update.mockResolvedValueOnce({ affected: 0 }); // the batch finished before the shutdown write

    await service.onModuleDestroy();

    expect(inFlightMarkers().get('b1')).toBe(true);
  });

  it('still rethrows the run error when failing the batch throws too', async () => {
    repo.findOne.mockRejectedValueOnce(new Error('database unavailable'));
    repo.update.mockRejectedValueOnce(new Error('still unavailable'));

    await expect(runProcessBatch()).rejects.toThrow('database unavailable');
  });

  // A reap after this process takes a session over from a lapsed node also fails PENDING batches, so a
  // batch this process creates must be registered before any reap can read its row.
  it('registers a new batch before its row is written, so a reap leaves it alone', async () => {
    repo.findOne.mockResolvedValueOnce(null).mockReturnValueOnce(new Promise(() => undefined));
    Object.assign(repo, { create: jest.fn((b: Partial<MessageBatch>) => ({ ...b })) });
    let registeredAtWrite: boolean | undefined;
    repo.save.mockImplementation((b: MessageBatch) => {
      registeredAtWrite = inFlightMarkers().get(b.id);
      return Promise.resolve(b);
    });
    const created = await service.createBatch('s1', {
      messages: [{ chatId: 'c@c.us', type: 'text', content: { text: 'hi' } }],
    } as never);
    Object.assign(repo, { find: jest.fn().mockResolvedValue([{ ...created, status: BatchStatus.PENDING }]) });

    expect(registeredAtWrite).toBe(true);
    expect(await service.reapProcessingBatches('s1', 'session taken from a lapsed node')).toBe(0);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('keeps the cancel signal of a cancel that lands while the new batch is being saved', async () => {
    repo.findOne.mockResolvedValueOnce(null).mockReturnValueOnce(new Promise(() => undefined));
    Object.assign(repo, { create: jest.fn((b: Partial<MessageBatch>) => ({ ...b })) });
    repo.save.mockImplementation((b: MessageBatch) => {
      inFlightMarkers().set(b.id, false); // cancelBatch found the committed row first
      return Promise.resolve(b);
    });
    const created = await service.createBatch('s1', {
      messages: [{ chatId: 'c@c.us', type: 'text', content: { text: 'hi' } }],
    } as never);

    expect(inFlightMarkers().get(created.id)).toBe(false);
  });

  // The shutdown fail reads each registered batch's row, and a row still being written is not there
  // yet: its guarded write matches nothing. The batch must not start sending once that write lands.
  it('fails a batch whose row was still being written when shutdown began, and sends nothing', async () => {
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => (releaseSave = resolve));
    Object.assign(repo, { create: jest.fn((b: Partial<MessageBatch>) => ({ ...b })) });
    repo.save.mockImplementation(async (b: MessageBatch) => {
      await saveGate;
      return b;
    });
    const pickup = jest.spyOn(service as unknown as { processBatch: () => Promise<void> }, 'processBatch');
    const created = service.createBatch('s1', {
      messages: [
        { chatId: 'c0@c.us', type: 'text', content: { text: 'a' } },
        { chatId: 'c1@c.us', type: 'text', content: { text: 'b' } },
      ],
      options: { delayBetweenMessages: 0, randomizeDelay: false },
    } as never);
    await new Promise(resolve => setImmediate(resolve)); // createBatch is parked in save
    expect(repo.save).toHaveBeenCalledTimes(1);

    repo.findOne.mockResolvedValueOnce(null); // the shutdown read: the row is not there yet
    repo.update.mockResolvedValueOnce({ affected: 0 });
    await service.onModuleDestroy();

    repo.findOne.mockImplementationOnce(({ where }: { where: { id: string } }) =>
      Promise.resolve({ ...makeBatch(2), id: where.id }),
    ); // the pickup reads the committed PENDING row
    releaseSave();
    await expect(created).rejects.toBeInstanceOf(ServiceUnavailableException);
    await pickup.mock.results[0].value;
    const batchId = (repo.save.mock.calls as MessageBatch[][])[0][0].id;

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenLastCalledWith(
      { id: batchId, status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]) },
      expect.objectContaining({ status: BatchStatus.FAILED }),
    );
    expect(repo.update).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: BatchStatus.PROCESSING }),
    );
    expect(inFlightMarkers().size).toBe(0);
    expect((service as unknown as { inFlightBatches: number }).inFlightBatches).toBe(0);
  });

  it('refuses a new batch once shutdown has begun, before writing its row', async () => {
    repo.findOne.mockResolvedValue(null); // batchId not taken
    Object.assign(repo, { create: jest.fn((b: Partial<MessageBatch>) => ({ ...b })) });
    await service.onModuleDestroy();

    const create = service.createBatch('s1', {
      messages: [{ chatId: 'c@c.us', type: 'text', content: { text: 'hi' } }],
    } as never);

    await expect(create).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(repo.save).not.toHaveBeenCalled();
    expect(inFlightMarkers().size).toBe(0);
  });

  // The drain (readiness 503) starts SHUTDOWN_DELAY_MS before onModuleDestroy; a batch accepted
  // then would be failed part-sent once the teardown runs.
  it('refuses a new batch from the start of the shutdown drain, before writing its row', async () => {
    repo.findOne.mockResolvedValue(null); // batchId not taken
    Object.assign(repo, { create: jest.fn((b: Partial<MessageBatch>) => ({ ...b })) });
    shutdown.markShuttingDown();

    const create = service.createBatch('s1', {
      messages: [{ chatId: 'c@c.us', type: 'text', content: { text: 'hi' } }],
    } as never);

    await expect(create).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(repo.save).not.toHaveBeenCalled();
    expect(inFlightMarkers().size).toBe(0);
  });

  it('keeps running a batch accepted before the drain until the teardown fails it', async () => {
    repo.findOne.mockResolvedValueOnce(makeBatch(2));
    shutdown.markShuttingDown();

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(2);
  });

  // The HTTP server's close waits for the create request, and the database closes after it. A FAILED
  // write left to the detached pickup could run after that and leave the row PENDING.
  it('answers 503 to a create whose save overlapped the teardown, only once its row is FAILED', async () => {
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => (releaseSave = resolve));
    Object.assign(repo, { create: jest.fn((b: Partial<MessageBatch>) => ({ ...b })) });
    repo.save.mockImplementation(async (b: MessageBatch) => {
      await saveGate;
      return b;
    });
    const created = service.createBatch('s1', {
      messages: [{ chatId: 'c0@c.us', type: 'text', content: { text: 'a' } }],
    } as never);
    await new Promise(resolve => setImmediate(resolve)); // createBatch is parked in save

    repo.findOne.mockResolvedValueOnce(null); // the shutdown read: the row is not there yet
    repo.update.mockResolvedValueOnce({ affected: 0 });
    await service.onModuleDestroy();

    let releasePickupRead!: () => void;
    const pickupRead = new Promise<void>(resolve => (releasePickupRead = resolve));
    repo.findOne.mockImplementationOnce(async ({ where }: { where: { id: string } }) => {
      await pickupRead;
      return { ...makeBatch(1), id: where.id };
    });
    let answered = false;
    const outcome = created.then(
      () => (answered = true),
      (error: unknown) => {
        answered = true;
        return error;
      },
    );
    releaseSave();
    await new Promise(resolve => setImmediate(resolve));
    expect(answered).toBe(false); // still waiting on the pickup's FAILED write

    releasePickupRead();
    // Nothing was sent, so the caller is told to retry rather than handed a 202 for a dead batch.
    const error = await outcome;
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    const savedId = (repo.save.mock.calls as MessageBatch[][])[0][0].id;
    expect(repo.update).toHaveBeenLastCalledWith(
      { id: savedId, status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]) },
      expect.objectContaining({ status: BatchStatus.FAILED }),
    );
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    // The unsent row is then deleted, so a retry of the same batchId is not a duplicate 400.
    expect(repo.delete).toHaveBeenCalledWith({ id: savedId, startedAt: IsNull() });
    expect(repo.delete.mock.invocationCallOrder[0]).toBeGreaterThan(
      repo.update.mock.invocationCallOrder[repo.update.mock.calls.length - 1],
    );
    expect((error as Error).message).not.toContain('new batch ID');
  });

  it('still answers 503 when the unsent row of an overlapping create cannot be deleted', async () => {
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => (releaseSave = resolve));
    Object.assign(repo, { create: jest.fn((b: Partial<MessageBatch>) => ({ ...b })) });
    repo.save.mockImplementation(async (b: MessageBatch) => {
      await saveGate;
      return b;
    });
    const created = service.createBatch('s1', {
      messages: [{ chatId: 'c0@c.us', type: 'text', content: { text: 'a' } }],
    } as never);
    await new Promise(resolve => setImmediate(resolve)); // createBatch is parked in save

    repo.findOne.mockResolvedValueOnce(null); // the shutdown read: the row is not there yet
    repo.update.mockResolvedValueOnce({ affected: 0 });
    await service.onModuleDestroy();
    repo.findOne.mockImplementationOnce(({ where }: { where: { id: string } }) =>
      Promise.resolve({ ...makeBatch(1), id: where.id }),
    );
    repo.delete.mockRejectedValueOnce(new Error('connection closed'));
    releaseSave();

    // The batchId stays taken, so the caller is told to retry under a new one.
    await expect(created).rejects.toThrow('under a new batch ID');
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
  });

  it('refuses a batch started inside quiet hours whole, before persisting it', async () => {
    repo.findOne.mockResolvedValue(null);
    pacing.assertOutsideQuietHours.mockImplementationOnce(() => {
      throw new HttpException({ code: SEND_PACING_LIMITED, retryAfterSeconds: 3600 }, HttpStatus.TOO_MANY_REQUESTS);
    });
    const dto = { messages: [{ chatId: 'c@c.us', type: 'text', content: { text: 'hi' } }] };

    await expect(service.createBatch('s1', dto as never)).rejects.toMatchObject({ status: 429 });
    expect(pacing.assertOutsideQuietHours).toHaveBeenCalledWith('s1');
    expect(repo.save).not.toHaveBeenCalled();
  });

  // A retry whose first answer was lost has to learn that its batch exists: a 429 reads as "not accepted".
  it('answers a taken batchId with its 400 inside quiet hours too', async () => {
    repo.findOne.mockResolvedValue({ id: 'row-1' });
    pacing.assertOutsideQuietHours.mockImplementation(() => {
      throw new HttpException({ code: SEND_PACING_LIMITED, retryAfterSeconds: 3600 }, HttpStatus.TOO_MANY_REQUESTS);
    });
    const dto = { batchId: 'campaign-42', messages: [{ chatId: 'c@c.us', type: 'text', content: { text: 'hi' } }] };

    await expect(service.createBatch('s1', dto as never)).rejects.toThrow("Batch ID 'campaign-42' already exists");
  });

  it('rejects a new batch (before persisting) when the concurrent in-flight cap is reached', async () => {
    const prev = process.env.BULK_MAX_CONCURRENT_BATCHES;
    process.env.BULK_MAX_CONCURRENT_BATCHES = '2';
    try {
      repo.findOne.mockResolvedValue(null); // batchId not taken
      (service as unknown as { inFlightBatches: number }).inFlightBatches = 2; // at cap
      const dto = { messages: [{ chatId: 'c@c.us', type: 'text', content: { text: 'hi' } }] };
      const create = service.createBatch('s1', dto as never);
      await expect(create).rejects.toThrow(/too many bulk batches/i);
      // A capacity refusal, not a malformed request: 429 is what clients retry on.
      await expect(create).rejects.toMatchObject({ status: 429 });
      expect(repo.save).not.toHaveBeenCalled(); // rejected before a PENDING row is written
    } finally {
      if (prev === undefined) delete process.env.BULK_MAX_CONCURRENT_BATCHES;
      else process.env.BULK_MAX_CONCURRENT_BATCHES = prev;
    }
  });

  // `content.text` is @MaxLength(4096)-validated BEFORE substitution, and the single-send template
  // path caps its FINAL render at template.renderMaxChars — the bulk path capped neither, so
  // caller-supplied variables inflated each item without bound.
  const batchWithVariables = (text: string, variables: Record<string, string>): MessageBatch => ({
    ...makeBatch(1),
    messages: [{ chatId: 'c0@c.us', type: 'text', content: { text }, variables }],
  });

  // The cap must bound the MESSAGE, not the payload. `variables` is a sibling of the media fields on
  // the same DTO, so personalised media is a supported bulk request — and a 100 KB image is ~137,000
  // base64 characters, twice the 64 KiB text cap. Capping every string in the content tree failed
  // exactly the requests this endpoint exists for.
  // The gate has TWO copies (see applySendingGate's doc); the envelope check landed on one of them.
  // A handler returning a truthy object without `input` fed `undefined` into every send below.
  it('fails an item when a message:sending handler returns a payload with no usable input', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    hookManager.execute.mockResolvedValue({ continue: true, data: { notInput: 1 } });

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    const finalPartial = (repo.update.mock.calls as Array<[unknown, { results: BatchMessageResult[] }]>).at(-1)![1];
    expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results[0].error?.message).toMatch(/message:sending/);
  });

  /**
   * The ONLY reason this second copy of the gate exists is that it must flag a plugin refusal apart
   * from a delivery failure, so the per-item `message:failed` hook is skipped. Nothing bound that:
   * deleting the flag on the envelope-refusal branch left the whole suite green, which means the
   * refusal would have been reported to every plugin as a failed delivery with no test noticing.
   */
  it('does not report an unusable envelope to plugins as a delivery failure', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    hookManager.execute.mockResolvedValue({ continue: true, data: { notInput: 1 } });

    await runProcessBatch();

    expect(hookManager.execute).not.toHaveBeenCalledWith('message:failed', expect.anything(), expect.anything());
  });

  // Negative twin: a chain that returns nothing is the ordinary no-plugin path.
  it('keeps the original content when the hook chain returns no data', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    hookManager.execute.mockResolvedValue({ continue: true });

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('sends a media item with variables even when its base64 exceeds the text cap', async () => {
    const bigBase64 = 'A'.repeat(137_000);
    repo.findOne.mockResolvedValue({
      ...makeBatch(1),
      messages: [
        {
          chatId: 'c0@c.us',
          type: 'image',
          content: { image: { base64: bigBase64, mimetype: 'image/jpeg' }, caption: 'Hi {{name}}' },
          variables: { name: 'Alice' },
        },
      ],
    });
    engine.sendImageMessage = jest.fn().mockResolvedValue({ id: 'wa1', timestamp: 1 });

    await runProcessBatch();

    expect(engine.sendImageMessage).toHaveBeenCalledTimes(1);
    const finalPartial = (repo.update.mock.calls as Array<[unknown, { results: BatchMessageResult[] }]>).at(-1)![1];
    expect(finalPartial.results[0].status).not.toBe(BatchMessageStatus.FAILED);
  });

  // The engines fetch only http(s) URLs and decode any other string as base64, so a media url is
  // checked for its scheme; after rendering, because `variables` may supply the whole URL.
  const imageBatch = (url: string, variables?: Record<string, string>): MessageBatch => ({
    ...makeBatch(1),
    messages: [{ chatId: 'c0@c.us', type: 'image', content: { image: { url } }, variables }],
  });

  it('sends a rendered media url whose variable holds a space', async () => {
    repo.findOne.mockResolvedValue(imageBatch('https://cdn.example.com/{{name}}.jpg', { name: 'John Doe' }));

    await runProcessBatch();

    expect(engine.sendImageMessage).toHaveBeenCalledWith(
      'c0@c.us',
      expect.objectContaining({ data: 'https://cdn.example.com/John Doe.jpg' }),
    );
  });

  it('sends a media url that variables fill in whole', async () => {
    repo.findOne.mockResolvedValue(imageBatch('{{imageUrl}}', { imageUrl: 'https://cdn.example.com/a.jpg' }));

    await runProcessBatch();

    expect(engine.sendImageMessage).toHaveBeenCalledWith(
      'c0@c.us',
      expect.objectContaining({ data: 'https://cdn.example.com/a.jpg' }),
    );
  });

  it.each([
    ['a rendered ftp url', '{{u}}', { u: 'ftp://example.com/a.jpg' }],
    ['an unfilled placeholder', '{{u}}', undefined],
    ['a scheme-less url', 'example.com/a.jpg', undefined],
  ])('fails an item with %s instead of sending it', async (_label, url, variables) => {
    repo.findOne.mockResolvedValue(imageBatch(url, variables));

    await runProcessBatch();

    expect(engine.sendImageMessage).not.toHaveBeenCalled();
    const finalPartial = (repo.update.mock.calls as Array<[unknown, { results: BatchMessageResult[] }]>).at(-1)![1];
    expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results[0].error?.message).toMatch(/absolute http\(s\) URL/);
  });

  it('fails an item whose rendered text exceeds the cap instead of sending it', async () => {
    // Comfortably over the 64 KiB default the un-configured service falls back to.
    const huge = 'x'.repeat(70 * 1024);
    repo.findOne.mockResolvedValue(batchWithVariables('{{v}}', { v: huge }));

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    const finalPartial = (
      repo.update.mock.calls as Array<[unknown, { status: BatchStatus; results: BatchMessageResult[] }]>
    ).at(-1)![1];
    expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results[0].error?.message).toMatch(/character limit/i);
  });

  /**
   * The cap covers text AND caption — a caption is the other caller-supplied string a template can
   * inflate without bound, and it lands in the same `messages.body` column. Only the text half was
   * bound: narrowing the loop to `['text']` left the suite green, so the caption half was a claim
   * with nothing behind it.
   */
  it('fails an item whose rendered CAPTION exceeds the cap', async () => {
    const huge = 'x'.repeat(70 * 1024);
    repo.findOne.mockResolvedValue({
      ...makeBatch(1),
      messages: [
        {
          chatId: 'c0@c.us',
          type: 'image',
          content: { image: { base64: 'AAAA', mimetype: 'image/jpeg' }, caption: '{{v}}' },
          variables: { v: huge },
        },
      ],
    });

    await runProcessBatch();

    const finalPartial = (
      repo.update.mock.calls as Array<[unknown, { status: BatchStatus; results: BatchMessageResult[] }]>
    ).at(-1)![1];
    expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results[0].error?.message).toMatch(/caption/i);
  });

  it('fails an item that would render to hundreds of megabytes without building it', async () => {
    // 1365 single-brace placeholders fit in a 4096-character text and one 394 KB variable fills each of them:
    // 537 MB, past the longest string V8 can build, so a render-then-check could only have thrown a RangeError.
    repo.findOne.mockResolvedValue(batchWithVariables('{a}'.repeat(1365), { a: 'x'.repeat(394_000) }));

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    const finalPartial = (repo.update.mock.calls as Array<[unknown, { results: BatchMessageResult[] }]>).at(-1)![1];
    expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results[0].error?.message).toContain(`Rendered text is ${1365 * 394_000} characters`);
  });

  // A personalised media send puts its placeholder in `base64`; a 100 KB image is about 137,000 characters.
  const mediaBatch = (content: Record<string, unknown>, variables: Record<string, string>) => ({
    ...makeBatch(1),
    messages: [{ chatId: 'c0@c.us', type: 'image', content, variables }],
  });

  it('sends a media item whose base64 comes from a variable, past the text cap', async () => {
    engine.sendImageMessage = jest.fn().mockResolvedValue({ id: 'waimg', timestamp: 222 });
    const picture = Buffer.alloc(100_000, 7).toString('base64');
    repo.findOne.mockResolvedValue(
      mediaBatch({ image: { base64: '{{pic}}', mimetype: 'image/png' } }, { pic: picture }),
    );

    await runProcessBatch();

    expect(picture.length).toBeGreaterThan(65_536);
    expect(engine.sendImageMessage).toHaveBeenCalledTimes(1);
  });

  it('bounds text and caption one by one, not as a total', async () => {
    engine.sendImageMessage = jest.fn().mockResolvedValue({ id: 'waimg', timestamp: 222 });
    const grown = 'x'.repeat(40 * 1024);
    repo.findOne.mockResolvedValue(
      mediaBatch({ text: '{{v}}', caption: '{{v}}', image: { base64: 'AAAA', mimetype: 'image/png' } }, { v: grown }),
    );

    await runProcessBatch();

    // Each is 40 KiB, under the 64 KiB cap; together they are not, and nothing asks for them together.
    expect(engine.sendImageMessage).toHaveBeenCalledTimes(1);
  });

  it('fails a media item whose base64 would render past the media cap without building it', async () => {
    // 1000 repeats of a 1 MB variable are a billion characters, past what V8 can build as one string.
    repo.findOne.mockResolvedValue(
      mediaBatch({ image: { base64: '{{p}}'.repeat(1000), mimetype: 'image/png' } }, { p: 'A'.repeat(1_000_000) }),
    );

    await runProcessBatch();

    expect(engine.sendImageMessage).not.toHaveBeenCalled();
    const finalPartial = (repo.update.mock.calls as Array<[unknown, { results: BatchMessageResult[] }]>).at(-1)![1];
    expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results[0].error?.message).toContain('exceeds the maximum allowed size');
  });

  it('bounds what the other strings of an item may grow by, together', async () => {
    // Neither the URL nor the filename is text or caption, and each grows by 40 KB, under the cap on its own.
    const grown = 'x'.repeat(40 * 1024);
    repo.findOne.mockResolvedValue({
      ...makeBatch(1),
      messages: [
        {
          chatId: 'c0@c.us',
          type: 'image',
          content: { image: { url: 'https://cdn.example/{{v}}.jpg', filename: '{{v}}.jpg', mimetype: 'image/jpeg' } },
          variables: { v: grown },
        },
      ],
    });

    await runProcessBatch();

    const finalPartial = (repo.update.mock.calls as Array<[unknown, { results: BatchMessageResult[] }]>).at(-1)![1];
    expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results[0].error?.message).toMatch(/grows by \d+ characters, over the 65536-character limit/);
  });

  it('fails an item whose variable has no text form with the reason, not a TypeError', async () => {
    repo.findOne.mockResolvedValue(batchWithVariables('hi {{v}}', { v: { toString: 1 } as unknown as string }));

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    const finalPartial = (repo.update.mock.calls as Array<[unknown, { results: BatchMessageResult[] }]>).at(-1)![1];
    expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results[0].error?.message).toBe("Variable 'v' cannot be rendered as text");
  });

  it('still sends an item whose render stays under the cap', async () => {
    repo.findOne.mockResolvedValue(batchWithVariables('hello {{v}}', { v: 'world' }));

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    const sendArgs = engine.sendTextMessage.mock.calls[0] as [string, string];
    expect(sendArgs[1]).toBe('hello world');
  });

  // A restart or reconnect registers a fresh adapter mid-batch; the retired one is not ready, so a
  // batch holding it would fail every remaining item while the session is READY again.
  it('sends each item through the engine registered at that moment, not the one the batch started with', async () => {
    repo.findOne.mockResolvedValue(makeBatch(2));
    const replacement = { sendTextMessage: jest.fn().mockResolvedValue({ id: 'wa2', timestamp: 222 }) };
    engine.sendTextMessage.mockImplementationOnce(() => {
      engines.set('s1', replacement as unknown as IWhatsAppEngine);
      return Promise.resolve({ id: 'wa1', timestamp: 111 });
    });

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(replacement.sendTextMessage).toHaveBeenCalledWith('c1@c.us', 'hi');
  });

  it('fails only the item whose engine is gone mid-batch, without feeding the send breaker', async () => {
    repo.findOne.mockResolvedValue(makeBatch(2));
    engine.sendTextMessage.mockImplementationOnce(() => {
      engines.delete('s1');
      return Promise.resolve({ id: 'wa1', timestamp: 111 });
    });

    await runProcessBatch();

    const finalPartial = (repo.update.mock.calls as Array<[unknown, { results: BatchMessageResult[] }]>).at(-1)![1];
    expect(finalPartial.results.map(r => r.status)).toEqual([BatchMessageStatus.SENT, BatchMessageStatus.FAILED]);
    expect(finalPartial.results[1].error?.message).toMatch(/not connected/i);
    expect(pacing.recordSendFailure).not.toHaveBeenCalled();
  });

  // The create-time check sees the raw input; a gate rewrite can still empty an item out.
  it('fails an item the message:sending gate rewrote into content its type cannot send', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    hookManager.execute.mockResolvedValueOnce({ continue: true, data: { input: {} } });

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    const finalPartial = (repo.update.mock.calls as Array<[unknown, { results: BatchMessageResult[] }]>).at(-1)![1];
    expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results[0].error?.message).toMatch(/content\.text/);
  });

  it('releases the in-flight marker when the engine is missing (no processingBatches leak)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    engines.delete('s1'); // engine-not-found → early-return path

    await runProcessBatch();

    expect(inFlightMarkers().has('b1')).toBe(false);
  });

  it('releases the in-flight marker when processing throws (no processingBatches leak)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    repo.update.mockRejectedValueOnce(new Error('db down')); // the first guarded write (→ PROCESSING) throws

    await runProcessBatch().catch(() => undefined);

    expect(inFlightMarkers().has('b1')).toBe(false);
  });

  it('persists every sent message so it appears in chat history / stats', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));

    await runProcessBatch();

    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        waMessageId: 'wa1',
        chatId: 'c0@c.us',
        type: 'text',
        status: MessageStatus.SENT,
      }),
      expect.anything(),
    );
  });

  it('hands the number WhatsApp resolved on with the row, when the engine names one', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    engine.sendTextMessage.mockResolvedValue({ id: 'wa1', timestamp: 111, resolvedChatId: '551187654321@c.us' });

    await runProcessBatch();

    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ waMessageId: 'wa1', chatId: 'c0@c.us', resolvedChatId: '551187654321@c.us' }),
      expect.anything(),
    );
  });

  it('persists the media and caption the item type sent, not a stray key on the same item', async () => {
    engine.sendVideoMessage = jest.fn().mockResolvedValue({ id: 'wa1', timestamp: 111 });
    const batch = makeBatch(2);
    batch.messages = [
      {
        chatId: 'c0@c.us',
        type: 'video',
        content: {
          text: 'not sent',
          caption: 'clip',
          image: { url: 'https://x/y.jpg', mimetype: 'image/jpeg' },
          video: { base64: 'AAAA', mimetype: 'video/mp4' },
        },
      },
      { chatId: 'c1@c.us', type: 'text', content: { text: 'hi', image: { url: 'https://x/y.jpg' } } },
    ];
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        chatId: 'c0@c.us',
        body: 'clip',
        metadata: { media: { mimetype: 'video/mp4', data: 'AAAA', filename: undefined } },
      }),
      expect.anything(),
    );
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ chatId: 'c1@c.us', body: 'hi', metadata: undefined }),
      expect.anything(),
    );
  });

  it('persists the mimetype the engine was given when a base64 item declares none', async () => {
    const batch = makeBatch(1);
    batch.messages = [{ chatId: 'c0@c.us', type: 'image', content: { image: { base64: 'AAAA' } } }];
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendImageMessage).toHaveBeenCalledWith(
      'c0@c.us',
      expect.objectContaining({ mimetype: 'image/jpeg', data: 'AAAA' }),
    );
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ metadata: { media: { mimetype: 'image/jpeg', data: 'AAAA', filename: undefined } } }),
      expect.anything(),
    );
  });

  it('lets a URL item with no declared mimetype take the fetched type, as a single send does', async () => {
    const batch = makeBatch(2);
    batch.messages = [
      { chatId: 'c0@c.us', type: 'image', content: { image: { url: 'https://x/y.png' } } },
      { chatId: 'c1@c.us', type: 'audio', content: { audio: { url: 'https://x/v.ogg' } } },
    ];
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    // The placeholder both engines read as "unknown", so the fetched Content-Type wins.
    expect(engine.sendImageMessage).toHaveBeenCalledWith(
      'c0@c.us',
      expect.objectContaining({ mimetype: 'application/octet-stream', data: 'https://x/y.png' }),
    );
    expect(engine.sendAudioMessage).toHaveBeenCalledWith(
      'c1@c.us',
      expect.objectContaining({ mimetype: 'application/octet-stream', data: 'https://x/v.ogg' }),
    );
  });

  it('runs the message:sending gate for each bulk message (bulk no longer bypasses moderation)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));

    await runProcessBatch();

    // The recipient is in `input`, as on a single send, so a recipient-based plugin can decide.
    expect(hookManager.execute).toHaveBeenCalledWith(
      'message:sending',
      expect.objectContaining({ type: 'text', sessionId: 's1', input: { text: 'hi', chatId: 'c0@c.us' } }),
      expect.objectContaining({ source: 'BulkMessageService' }),
    );
    expect(engine.sendTextMessage).toHaveBeenCalledWith('c0@c.us', 'hi');
  });

  it('keeps sending an item to its own recipient when the gate rewrites input.chatId', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    hookManager.execute.mockResolvedValueOnce({ continue: true, data: { input: { text: 'hi', chatId: 'x@c.us' } } });

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledWith('c0@c.us', 'hi');
  });

  it('fails just the plugin-blocked message (continue:false) without calling the engine for it', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    hookManager.execute.mockResolvedValueOnce({ continue: false, data: {} }); // block message 0

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
  });

  it('fires message:failed when a bulk send fails (bulk failures were previously invisible to plugins)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    engine.sendTextMessage.mockRejectedValueOnce(new Error('boom'));

    await runProcessBatch();

    expect(hookManager.execute).toHaveBeenCalledWith(
      'message:failed',
      expect.objectContaining({ type: 'text', error: 'boom', input: { text: 'hi', chatId: 'c0@c.us' } }),
      expect.objectContaining({ source: 'BulkMessageService' }),
    );
  });

  it('logs the in-page summary of a page error; the stored result and the hook keep only its reason and build', async () => {
    const batch = makeBatch(1);
    repo.findOne.mockResolvedValue(batch);
    engine.sendTextMessage.mockRejectedValueOnce(
      new EnginePageError(
        { name: 'TypeError', message: 'x', build: '2.3000.1' },
        new Error('page threw {"build":"2.3000.1","stack":"at y"}'),
      ),
    );
    const warn = jest.spyOn((service as unknown as { logger: LoggerService }).logger, 'warn').mockImplementation();

    await runProcessBatch();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('page threw {"build":"2.3000.1"'));
    const result = batch.results[0];
    expect(result.status).toBe(BatchMessageStatus.FAILED);
    expect(result.error?.message).toBe('WhatsApp Web rejected the operation: TypeError: x (build 2.3000.1)');
    expect(hookManager.execute).toHaveBeenCalledWith(
      'message:failed',
      expect.objectContaining({ error: 'WhatsApp Web rejected the operation: TypeError: x (build 2.3000.1)' }),
      expect.anything(),
    );
  });

  it('never logs the cause of a blocked media URL', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    const blocked = new SsrfBlockedError('blocked');
    blocked.cause = new Error('resolved to 10.0.0.1');
    engine.sendTextMessage.mockRejectedValueOnce(blocked);
    const warn = jest.spyOn((service as unknown as { logger: LoggerService }).logger, 'warn').mockImplementation();

    await runProcessBatch();

    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(' ')).not.toContain('10.0.0.1');
  });

  it('logs the guard detail of a blocked media URL, and stores and hands the hook only the generic text', async () => {
    const batch = makeBatch(1);
    repo.findOne.mockResolvedValue(batch);
    engine.sendTextMessage.mockRejectedValueOnce(new SsrfBlockedError('Blocked internal address: 10.0.0.1'));
    const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation();

    try {
      await runProcessBatch();

      expect(warn).toHaveBeenCalledWith(
        'Outbound media fetch blocked by SSRF guard: Blocked internal address: 10.0.0.1',
      );
    } finally {
      warn.mockRestore();
    }
    const result = batch.results[0];
    expect(result.status).toBe(BatchMessageStatus.FAILED);
    expect(result.error).toEqual({ code: 'SEND_BLOCKED', message: SSRF_BLOCKED_CLIENT_MESSAGE });
    expect(JSON.stringify(batch.results)).not.toContain('10.0.0.1');
    expect(hookManager.execute).toHaveBeenCalledWith(
      'message:failed',
      expect.objectContaining({ error: SSRF_BLOCKED_CLIENT_MESSAGE }),
      expect.anything(),
    );
    expect(JSON.stringify(hookManager.execute.mock.calls)).not.toContain('10.0.0.1');
  });

  it('does NOT fire message:failed when the gate blocks a bulk item (a block is a moderation decision, not a delivery failure)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    hookManager.execute.mockResolvedValueOnce({ continue: false, data: {} }); // block message 0

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    // A moderation block must not be reported as a delivery failure — matches single send, where a
    // block is a 400 with no message:failed.
    expect(hookManager.execute).not.toHaveBeenCalledWith('message:failed', expect.anything(), expect.anything());
  });

  it('feeds the pacing breaker: a successful bulk send records success, so bulk can reset a streak', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));

    await runProcessBatch();

    expect(pacing.recordSendSuccess).toHaveBeenCalledWith('s1');
    expect(pacing.recordSendFailure).not.toHaveBeenCalled();
  });

  it('feeds the pacing breaker: an engine refusal records a failure, so bulk can trip the streak', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    engine.sendTextMessage.mockRejectedValueOnce(new Error('boom'));

    await runProcessBatch();

    // The engine was asked and refused — exactly what the breaker's streak counts, just like the
    // single-send path (message.service failSend). A success never happened, so no reset.
    expect(pacing.recordSendFailure).toHaveBeenCalledWith('s1');
    expect(pacing.recordSendSuccess).not.toHaveBeenCalled();
  });

  // The breaker watches for just that. Nothing went out, so its place in the hour is free, but the admission stays held as
  // it does for a single send.
  it('a chat WhatsApp refused feeds the breaker and keeps its admission', async () => {
    const release = jest.fn();
    pacing.assertSendAllowed.mockResolvedValueOnce(release);
    repo.findOne.mockResolvedValue(makeBatch(1));
    engine.sendTextMessage.mockRejectedValueOnce(mapSendRefusal(new Boom('forbidden', { data: 403 })));

    await runProcessBatch();

    expect(pacing.recordSendFailure).toHaveBeenCalledWith('s1');
    expect(release.mock.calls).toEqual([[true], []]);
  });

  it('a pacing 429 fails the item WITHOUT a message:failed hook or a breaker increment (policy, not delivery)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    pacing.assertSendAllowed.mockRejectedValueOnce(
      new HttpException({ statusCode: 429, code: SEND_PACING_LIMITED }, 429),
    );

    await runProcessBatch();

    // Thrown before the engine was asked: not a delivery failure (no message:failed), and it must
    // not feed the breaker — matching single send, where a pacing refusal is a bare 429.
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    expect(hookManager.execute).not.toHaveBeenCalledWith('message:failed', expect.anything(), expect.anything());
    expect(pacing.recordSendFailure).not.toHaveBeenCalled();
  });

  // Bulk writes an item's row only after the engine accepts it, so an item that fails first must stop
  // counting against the caps at once, or it refuses the next item for the rest of the hold.
  it.each([
    ['a plugin blocks it', () => hookManager.execute.mockResolvedValueOnce({ continue: false })],
    ['the engine refuses it', () => engine.sendTextMessage.mockRejectedValueOnce(new EngineRefusedError('refused'))],
    [
      'WhatsApp throttles it',
      () => engine.sendTextMessage.mockRejectedValueOnce(new EngineThrottledError('rate-overlimit')),
    ],
    ['its media URL is blocked', () => engine.sendTextMessage.mockRejectedValueOnce(new SsrfBlockedError('blocked'))],
    [
      'the engine answers not-ready before it handed the message over',
      () => engine.sendTextMessage.mockRejectedValueOnce(markNothingSent(new EngineNotReadyError())),
    ],
  ])('releases the pacing admission of an item that fails before its row when %s', async (_label, arrange) => {
    const release = jest.fn();
    pacing.assertSendAllowed.mockResolvedValue(release);
    repo.findOne.mockResolvedValue(makeBatch(1));
    arrange();

    await runProcessBatch();

    expect(release).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalledWith(true);
  });

  it.each([
    ['the engine accepts it', () => undefined],
    [
      'the engine fails with an unknown outcome',
      () => engine.sendTextMessage.mockRejectedValueOnce(new Error('timeout')),
    ],
    [
      'the engine transport fails',
      () => engine.sendTextMessage.mockRejectedValueOnce(new EngineTransportError('timeout')),
    ],
    [
      'the engine answers not-ready after it attempted the send',
      () => engine.sendTextMessage.mockRejectedValueOnce(markOutcomeUnknown(new EngineNotReadyError())),
    ],
    [
      'whatsapp-web.js cannot resolve the recipient after it attempted the send',
      () =>
        engine.sendTextMessage.mockRejectedValueOnce(markOutcomeUnknown(new RecipientUnreachableError('628111@c.us'))),
    ],
  ])('keeps the pacing admission held for a window from the engine return when %s', async (_label, arrange) => {
    const release = jest.fn();
    pacing.assertSendAllowed.mockResolvedValue(release);
    repo.findOne.mockResolvedValue(makeBatch(1));
    arrange();

    await runProcessBatch();

    expect(release.mock.calls).toEqual([[true]]);
  });

  // The item's row lands only after the engine call, which a media URL fetch or an upload can stretch past
  // the hold window, so the admission is held until the engine returns rather than from the check.
  it('holds the pacing admission until the engine call returns', async () => {
    const release = jest.fn();
    pacing.assertSendAllowed.mockResolvedValue(release);
    repo.findOne.mockResolvedValue(makeBatch(1));
    let settledDuringSend = -1;
    engine.sendTextMessage.mockImplementationOnce(() => {
      settledDuringSend = release.mock.calls.length;
      return Promise.resolve({ id: 'wa1', timestamp: 111 });
    });

    await runProcessBatch();

    expect(pacing.assertSendAllowed).toHaveBeenCalledWith('s1', expect.any(String), {
      untilSettled: true,
      waits: true,
    });
    expect(settledDuringSend).toBe(0);
    expect(release.mock.calls).toEqual([[true]]);
  });

  // An entry stores the id as written beside the one the send files. The item goes out, is filed and is reported under
  // the chat as WhatsApp writes it, and pacing also finds the history an earlier version filed under the written id.
  it('sends an entry under its chat as WhatsApp writes it', async () => {
    const batch = makeBatch(1);
    batch.messages[0] = {
      ...batch.messages[0],
      chatId: '628111@s.whatsapp.net',
      writtenAs: '628111:12@S.WHATSAPP.NET',
    };
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(pacing.assertSendAllowed).toHaveBeenCalledWith('s1', '628111@s.whatsapp.net', {
      untilSettled: true,
      waits: true,
      writtenAs: '628111:12@S.WHATSAPP.NET',
    });
    const [event, payload] = hookManager.execute.mock.calls[0] as [string, { input: { chatId: string } }];
    expect([event, payload.input.chatId]).toEqual(['message:sending', '628111@s.whatsapp.net']);
    const [sentTo] = engine.sendTextMessage.mock.calls[0] as [string];
    expect(sentTo).toBe('628111@s.whatsapp.net');
    const [, row] = messageService.saveOutgoingMessage.mock.calls[0] as [string, { chatId: string }];
    expect(row.chatId).toBe('628111@s.whatsapp.net');
    expect(batch.results.map(r => r.chatId)).toEqual(['628111@s.whatsapp.net']);
  });

  it('sends a bulk audio item with ptt as a voice note and persists type "voice"', async () => {
    engine.sendAudioMessage = jest.fn().mockResolvedValue({ id: 'wa2', timestamp: 222 });
    const batch = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.PENDING,
      currentIndex: 0,
      messages: [{ chatId: 'c0@c.us', type: 'audio', content: { audio: { url: 'https://x/v', ptt: true } } }],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
      results: [],
    } as unknown as MessageBatch;
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendAudioMessage).toHaveBeenCalledWith(
      'c0@c.us',
      expect.objectContaining({ ptt: true, mimetype: 'audio/ogg; codecs=opus' }),
    );
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ type: 'voice' }),
      expect.anything(),
    );
  });

  // One voice note carries one type end to end, as on a single voice send: message:sending reads the item
  // the gate is offered, message:failed the content that was attempted (after a gate rewrite).
  it.each([
    ['a ptt item as voice', { url: 'https://x/v', ptt: true }, undefined, ['voice', 'voice']],
    ['a plain audio item as audio', { url: 'https://x/v' }, undefined, ['audio', 'audio']],
    [
      'a ptt item the gate rewrites to plain audio as voice, then audio',
      { url: 'https://x/v', ptt: true },
      { audio: { url: 'https://x/v', ptt: false } },
      ['voice', 'audio'],
    ],
  ])('reports %s to message:sending and message:failed', async (_label, audio, rewrite, expected) => {
    engine.sendAudioMessage = jest.fn().mockRejectedValue(new Error('boom'));
    const batch = makeBatch(1);
    batch.messages = [{ chatId: 'c0@c.us', type: 'audio', content: { audio } }];
    repo.findOne.mockResolvedValue(batch);
    if (rewrite) {
      hookManager.execute.mockResolvedValueOnce({ continue: true, data: { input: { ...rewrite, chatId: 'c0@c.us' } } });
    }

    await runProcessBatch();

    const typesOf = (event: string): string[] =>
      hookManager.execute.mock.calls
        .filter(([name]) => name === event)
        .map(([, data]) => (data as { type: string }).type);
    expect([...typesOf('message:sending'), ...typesOf('message:failed')]).toEqual(expected);
  });

  it('strips base64 media payloads from the stored batch once it completes (footprint)', async () => {
    engine.sendImageMessage = jest.fn().mockResolvedValue({ id: 'waimg', timestamp: 222 });
    const batch = makeBatch(1);
    batch.messages = [
      {
        chatId: 'c0@c.us',
        type: 'image',
        content: {
          image: { base64: 'data:image/png;base64,QkFTRTY0SU1BR0U=', mimetype: 'image/png', filename: 'p.png' },
        },
      },
    ];
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendImageMessage).toHaveBeenCalledWith(
      'c0@c.us',
      expect.objectContaining({ data: 'QkFTRTY0SU1BR0U=' }),
    );

    // A completed batch is terminal (never resumed), so the persisted message_batches.messages must not
    // retain the (often multi-MB) base64 — only the descriptive fields are kept. The terminal write is
    // the last guarded UPDATE (start transition and progress writes carry no messages payload).
    const finalPartial = (repo.update.mock.calls as Array<[unknown, { messages: MessageBatch['messages'] }]>).at(
      -1,
    )![1];
    const img = (finalPartial.messages[0].content as { image?: { base64?: unknown; mimetype?: string } }).image;
    expect(img?.base64).toBeUndefined();
    expect(img?.mimetype).toBe('image/png');
  });

  it('rejects an empty base64 data URI before persisting or dispatching the batch', async () => {
    const dto = {
      messages: [
        {
          chatId: 'c0@c.us',
          type: 'image' as const,
          content: { image: { base64: 'data:image/png;base64,', mimetype: 'image/png' } },
        },
      ],
    };

    await expect(service.createBatch('s1', dto)).rejects.toThrow('Either url or base64');
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('persists the media filename from the chosen media type (image), not just from document', async () => {
    engine.sendImageMessage = jest.fn().mockResolvedValue({ id: 'waimg', timestamp: 222 });
    const batch = makeBatch(1);
    batch.messages = [
      {
        chatId: 'c0@c.us',
        type: 'image',
        content: { image: { base64: 'QkFTRTY0SU1BR0U=', mimetype: 'image/png', filename: 'p.png' } },
      },
    ];
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    const imageSave = (
      messageService.saveOutgoingMessage.mock.calls as Array<
        [string, { type: string; metadata?: { media?: { filename?: string } } }]
      >
    ).find(([, payload]) => payload.type === 'image');
    expect(imageSave?.[1].metadata?.media?.filename).toBe('p.png');
  });

  it('stops sending when the batch is cancelled in the DB by another instance/restart', async () => {
    repo.findOne
      .mockResolvedValueOnce(makeBatch(3)) // pickup
      .mockResolvedValueOnce({ status: BatchStatus.CANCELLED }); // re-read after the progress write missed
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition → PROCESSING
      .mockResolvedValueOnce({ affected: 0 }) // progress write at i=0 loses to the committed CANCELLED
      .mockResolvedValue({ affected: 1 });

    await runProcessBatch();

    // Only the first message (before the guarded progress write saw the cancel) was sent.
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    // The terminal write persists CANCELLED with reconciled counters — never a PROCESSING rewrite.
    // It is an UPDATE, not a save: when the row is gone (its session was deleted, which also reads
    // as a 0-row progress write), a save would INSERT it again.
    expect(repo.save).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenLastCalledWith(
      { id: 'b1', status: In([BatchStatus.PROCESSING, BatchStatus.CANCELLED]) },
      expect.objectContaining({ status: BatchStatus.CANCELLED, completedAt: expect.any(Date) as unknown }),
    );
  });

  // A session deleted mid-run takes the batch row with it; that reads as a cancel, as before.
  it('treats a batch row deleted mid-run as a cancel', async () => {
    repo.findOne
      .mockResolvedValueOnce(makeBatch(3)) // pickup
      .mockResolvedValueOnce(null); // re-read after the progress write missed: the row is gone
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition
      .mockResolvedValueOnce({ affected: 0 }) // progress write at i=0
      .mockResolvedValue({ affected: 0 }); // the reconciling write finds no row either

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(repo.save).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenNthCalledWith(
      3,
      { id: 'b1', status: In([BatchStatus.PROCESSING, BatchStatus.CANCELLED]) },
      expect.objectContaining({ status: BatchStatus.CANCELLED }),
    );
    // The reconciliation found no row, so the results write follows; guarded on FAILED, it matches
    // nothing either.
    expect(repo.update).toHaveBeenLastCalledWith({ id: 'b1', status: BatchStatus.FAILED }, expect.anything());
  });

  // The row is what GET batch status, a cancel on another node and the reapers read, so each item's
  // outcome goes on it before the next is sent, and a cancel committed elsewhere stops the next item.
  it('saves progress after every item and stops on the next item after a cancel elsewhere', async () => {
    repo.findOne
      .mockResolvedValueOnce(makeBatch(5)) // pickup
      .mockResolvedValueOnce({ status: BatchStatus.CANCELLED }); // re-read after a progress write missed
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition
      .mockResolvedValueOnce({ affected: 1 }) // progress write at i=0
      .mockResolvedValueOnce({ affected: 1 }) // progress write at i=1
      .mockResolvedValueOnce({ affected: 0 }) // progress write at i=2 meets the committed CANCELLED
      .mockResolvedValue({ affected: 1 });

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(3);
    const progressWrites = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).filter(
      ([criteria, partial]) =>
        JSON.stringify(criteria) === JSON.stringify({ id: 'b1', status: BatchStatus.PROCESSING }) &&
        partial.status === undefined,
    );
    expect(progressWrites.map(([, partial]) => partial.currentIndex)).toEqual([1, 2, 3]);
  });

  // A lapsed lease does not mean a dead process: a node whose engine went away stops renewing while
  // its batch loop runs on. Another node that takes the session over fails the batch; this run keeps
  // that FAILED and records only the items it sent.
  it('stops without writing over a batch another node failed mid-run, keeping what it sent', async () => {
    repo.findOne
      .mockResolvedValueOnce(makeBatch(3)) // pickup
      .mockResolvedValueOnce({ status: BatchStatus.FAILED }); // re-read after the progress write missed
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition
      .mockResolvedValueOnce({ affected: 0 }); // progress write at i=0: the row is FAILED now

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(repo.update).toHaveBeenCalledTimes(3);
    const [criteria, partial] = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).at(-1)!;
    expect(criteria).toEqual({ id: 'b1', status: BatchStatus.FAILED });
    expect(partial.status).toBeUndefined(); // the reap's FAILED stays
    expect(partial.completedAt).toBeUndefined();
    expect(partial).toMatchObject({ currentIndex: 1, progress: expect.objectContaining({ sent: 1 }) as unknown });
    expect(partial.results).toHaveLength(1);
  });

  it('leaves the status of a batch another node failed before its last write, keeping what it sent', async () => {
    repo.findOne
      .mockResolvedValueOnce(makeBatch(1)) // pickup
      .mockResolvedValueOnce({ status: BatchStatus.FAILED }); // pre-final re-read
    await runProcessBatch();

    const calls = repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>;
    expect(calls.map(([, p]) => p.status)).toEqual([BatchStatus.PROCESSING, undefined, undefined]);
    const [criteria, partial] = calls.at(-1)!;
    expect(criteria).toEqual({ id: 'b1', status: BatchStatus.FAILED }); // results only, never a status
    expect(partial).toMatchObject({ currentIndex: 1, progress: expect.objectContaining({ sent: 1 }) as unknown });
    expect(partial.results).toHaveLength(1);
    expect(partial.completedAt).toBeUndefined();
    expect(partial.messages).toBeUndefined();
  });

  it('sends nothing when the batch row is already CANCELLED at pickup (cancel-before-start)', async () => {
    const batch = makeBatch(3);
    batch.status = BatchStatus.CANCELLED; // cancelBatch committed before this process picked the batch up
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled(); // no PROCESSING transition is even attempted
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('sends nothing when the in-memory cancel flag was set before pickup (same-process cancel-before-start)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(3));
    inFlightMarkers().set('b1', false); // cancelBatch ran before processBatch got to the batch

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
    expect(inFlightMarkers().has('b1')).toBe(false); // marker still released
  });

  // A run starts only from PENDING: a cancel, or a reap after another node adopted the session, that
  // committed before the start transition leaves the row CANCELLED or FAILED, and nothing is sent.
  it('sends nothing when a cancel or a reap commits between pickup and the guarded start transition', async () => {
    repo.findOne.mockResolvedValue(makeBatch(3));
    repo.update.mockResolvedValueOnce({ affected: 0 }); // the row left PENDING before the first write

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenCalledTimes(1); // the guarded start transition only
    expect(repo.update).toHaveBeenCalledWith(
      { id: 'b1', status: BatchStatus.PENDING },
      expect.objectContaining({ status: BatchStatus.PROCESSING }),
    );
    expect(repo.save).not.toHaveBeenCalled(); // nothing is written after losing to the cancel
  });

  it('stops after the in-flight item when cancelled mid-batch, and no write resurrects the batch', async () => {
    repo.findOne.mockResolvedValue(makeBatch(3));
    engine.sendTextMessage.mockImplementationOnce(() => {
      inFlightMarkers().set('b1', false); // cancelBatch lands while the first send is in flight
      return Promise.resolve({ id: 'wa1', timestamp: 111 });
    });

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1); // the remaining two items were not sent
    expect(repo.save).not.toHaveBeenCalled();
    const finalPartial = (repo.update.mock.calls as Array<[unknown, { status?: BatchStatus }]>).at(-1)![1];
    expect(finalPartial.status).toBe(BatchStatus.CANCELLED);
    // No guarded write ever carried a non-cancelled terminal status back to the row.
    for (const [, partial] of repo.update.mock.calls as Array<[unknown, { status?: BatchStatus }]>) {
      expect(partial.status).not.toBe(BatchStatus.COMPLETED);
      expect(partial.status).not.toBe(BatchStatus.FAILED);
    }
  });

  it('does not clobber a CANCELLED that landed after the last guarded write (final write is guarded too)', async () => {
    const batch = makeBatch(1);
    repo.findOne
      .mockResolvedValueOnce(batch) // processBatch initial load
      .mockResolvedValueOnce({ status: BatchStatus.PROCESSING }) // pre-final re-read — cancel not visible yet
      .mockResolvedValueOnce({ status: BatchStatus.CANCELLED }); // after the final write missed
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition → PROCESSING
      .mockResolvedValueOnce({ affected: 1 }) // progress write (i=0, also the last item)
      .mockResolvedValueOnce({ affected: 0 }); // final write loses the race to a committed CANCELLED

    await runProcessBatch();

    expect(batch.status).toBe(BatchStatus.CANCELLED); // terminal state follows the DB, not the runner
    expect(repo.save).not.toHaveBeenCalled(); // no unguarded terminal write happened
    const calls = repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>;
    expect(calls[2][0]).toEqual({ id: 'b1', status: BatchStatus.PROCESSING }); // the guarded final write
    // The cancel keeps its status; the run's results and reconciled counters go under it.
    expect(calls[3][0]).toEqual({ id: 'b1', status: BatchStatus.CANCELLED });
    expect(calls[3][1].status).toBeUndefined();
    expect(calls[3][1].results).toHaveLength(1);
  });

  // The loop can stop before an item's progress save (stopOnError here), so the final write is the only
  // place the last item is recorded. A reap or a cross-process cancel that wins it keeps its status, and those
  // items still go on the row: as they are under FAILED, reconciled as cancelBatch would under CANCELLED.
  it.each([
    [BatchStatus.FAILED, { sent: 2, failed: 1, pending: 1, cancelled: 0 }, undefined],
    // A cancel leaves the end to the run, which is over now.
    [BatchStatus.CANCELLED, { sent: 2, failed: 1, pending: 0, cancelled: 1 }, expect.any(Date) as unknown],
  ])('keeps the %s that won the final write race, and records what the run sent', async (winner, progress, ended) => {
    const batch = makeBatch(4);
    batch.options = { ...batch.options, stopOnError: true };
    engine.sendTextMessage
      .mockResolvedValueOnce({ id: 'wa1', timestamp: 111 }) // i=0, saved by its progress write
      .mockResolvedValueOnce({ id: 'wa2', timestamp: 112 }) // i=1, saved by its progress write
      .mockRejectedValueOnce(new Error('boom')); // i=2 fails and stops the loop before its save
    repo.findOne
      .mockResolvedValueOnce(batch) // pickup
      .mockResolvedValueOnce({ status: BatchStatus.PROCESSING }) // pre-final re-read
      .mockResolvedValueOnce({ status: winner }); // after the final write missed
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition
      .mockResolvedValueOnce({ affected: 1 }) // progress write at i=0
      .mockResolvedValueOnce({ affected: 1 }) // progress write at i=1
      .mockResolvedValueOnce({ affected: 0 }); // final write loses the race

    await runProcessBatch();

    expect(batch.status).toBe(winner);
    expect(repo.update).toHaveBeenCalledTimes(5);
    const [criteria, partial] = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).at(-1)!;
    expect(criteria).toEqual({ id: 'b1', status: winner });
    expect(partial.status).toBeUndefined();
    expect(partial.completedAt).toEqual(ended);
    expect(partial.results).toHaveLength(3);
    expect(partial.progress).toEqual(expect.objectContaining(progress));
  });

  it('records what the run sent when a reap beats its cancel reconciliation', async () => {
    repo.findOne
      .mockResolvedValueOnce(makeBatch(3)) // pickup
      .mockResolvedValueOnce({ status: BatchStatus.PROCESSING }); // pre-final re-read
    engine.sendTextMessage.mockImplementationOnce(() => {
      inFlightMarkers().set('b1', false); // a cancel on this node lands while the first send is in flight
      return Promise.resolve({ id: 'wa1', timestamp: 111 });
    });
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition
      .mockResolvedValueOnce({ affected: 1 }) // progress write at i=0
      .mockResolvedValueOnce({ affected: 0 }); // the CANCELLED reconciliation loses to the reap

    await runProcessBatch();

    const calls = repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>;
    expect(calls).toHaveLength(4);
    expect(calls[2][0]).toEqual({ id: 'b1', status: In([BatchStatus.PROCESSING, BatchStatus.CANCELLED]) });
    expect(calls[3][0]).toEqual({ id: 'b1', status: BatchStatus.FAILED });
    expect(calls[3][1].status).toBeUndefined();
    expect(calls[3][1].results).toHaveLength(1);
    // That cancel never took effect, so the FAILED row keeps the unreconciled counters.
    expect(calls[3][1].progress).toMatchObject({ sent: 1, pending: 2, cancelled: 0 });
  });

  it('substitutes canonical {{name}} placeholders in bulk content', async () => {
    const batch = makeBatch(1);
    batch.messages[0].content = { text: 'Hi {{name}}' };
    batch.messages[0].variables = { name: 'Sam' };
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledWith('c0@c.us', 'Hi Sam');
  });

  it('still substitutes legacy single-brace {name} placeholders (backward compatible)', async () => {
    const batch = makeBatch(1);
    batch.messages[0].content = { text: 'Hi {name}' };
    batch.messages[0].variables = { name: 'Sam' };
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledWith('c0@c.us', 'Hi Sam');
  });

  it('tags participants per item, on the text body and on a media caption alike', async () => {
    // Each item names its own list: a batch fans out to many chats, and a WID is only taggable in a
    // chat the participant is actually in.
    const batch = makeBatch(1);
    batch.messages[0].content = { text: 'Hi @62811', mentions: ['62811@c.us'] };
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledWith('c0@c.us', 'Hi @62811', ['62811@c.us']);

    const media = makeBatch(1);
    media.messages[0].type = 'image';
    media.messages[0].content = {
      image: { base64: 'AAAA', mimetype: 'image/jpeg' },
      caption: 'look @62811',
      mentions: ['62811@c.us'],
    };
    repo.findOne.mockResolvedValue(media);

    await runProcessBatch();

    expect(engine.sendImageMessage).toHaveBeenCalledWith(
      'c0@c.us',
      expect.objectContaining({ caption: 'look @62811', mentions: ['62811@c.us'] }),
    );
  });

  it('substitutes variables inside mentions, so a campaign can tag a different participant per item', async () => {
    // applyVariables walks the whole content tree, so a placeholder in a WID is rendered like one in
    // the body. That is load-bearing for a personalised batch, and nothing else pins it: a future
    // rewrite of applyVariables that rebuilt the object field by field would drop mentions silently.
    const batch = makeBatch(1);
    batch.messages[0].content = { text: 'Hi @{{num}}', mentions: ['{{num}}@c.us'] };
    batch.messages[0].variables = { num: '62811' };
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledWith('c0@c.us', 'Hi @62811', ['62811@c.us']);
  });

  it('tags an audio item too, which has no caption to anchor a visible @token', async () => {
    // Audio carries no caption, but a mention still tags through contextInfo, which is why the
    // single-send audio route accepts the field. Skipping it here would accept the list and deliver
    // an untagged voice note, turning a clear 400 into a silent no-op for one bulk type only.
    const batch = makeBatch(1);
    batch.messages[0].type = 'audio';
    batch.messages[0].content = { audio: { base64: 'AAAA', mimetype: 'audio/mpeg' }, mentions: ['62811@c.us'] };
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendAudioMessage).toHaveBeenCalledWith(
      'c0@c.us',
      expect.objectContaining({ mentions: ['62811@c.us'] }),
    );
  });

  it('leaves an untagged batch item on its two-argument send', async () => {
    // Control: without a list the call shape every existing batch makes is untouched.
    const batch = makeBatch(1);
    batch.messages[0].content = { text: 'Hi there', mentions: [] };
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledWith('c0@c.us', 'Hi there');
  });

  it('fails an item whose rendered variables grow its base64 media past the cap (no send, explicit failure)', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '16';
    try {
      engine.sendImageMessage = jest.fn().mockResolvedValue({ id: 'waimg', timestamp: 222 });
      const batch = makeBatch(1);
      // The raw placeholder passes the create-time cap check; the rendered value does not.
      batch.messages = [
        {
          chatId: 'c0@c.us',
          type: 'image',
          content: { image: { base64: '{{payload}}', mimetype: 'image/png' } },
          variables: { payload: Buffer.alloc(32).toString('base64') },
        },
      ];
      repo.findOne.mockResolvedValue(batch);

      await runProcessBatch();

      expect(engine.sendImageMessage).not.toHaveBeenCalled(); // the oversized media was NOT sent
      const failedCall = (
        hookManager.execute.mock.calls as Array<[string, { type: string; error: string }, unknown]>
      ).find(([event]) => event === 'message:failed');
      expect(failedCall?.[1].type).toBe('image');
      expect(failedCall?.[1].error).toContain('exceeds the maximum allowed size');
      const finalPartial = (
        repo.update.mock.calls as Array<[unknown, { status: BatchStatus; results: BatchMessageResult[] }]>
      ).at(-1)![1];
      expect(finalPartial.status).toBe(BatchStatus.FAILED); // the only item failed → batch FAILED
      expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
      expect(finalPartial.results[0].error?.message).toContain('exceeds the maximum allowed size');
    } finally {
      delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
    }
  });

  it('fails an item the message:sending gate rewrote past the media cap (gate output is re-validated)', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '16';
    try {
      engine.sendImageMessage = jest.fn().mockResolvedValue({ id: 'waimg', timestamp: 222 });
      const batch = makeBatch(1);
      batch.messages = [
        {
          chatId: 'c0@c.us',
          type: 'image',
          content: { image: { base64: Buffer.alloc(4).toString('base64'), mimetype: 'image/png' } },
        },
      ];
      repo.findOne.mockResolvedValue(batch);
      // The gate allows the send but swaps in a payload that exceeds the cap.
      hookManager.execute.mockImplementationOnce(() =>
        Promise.resolve({
          continue: true,
          data: { input: { image: { base64: Buffer.alloc(32).toString('base64'), mimetype: 'image/png' } } },
        }),
      );

      await runProcessBatch();

      expect(engine.sendImageMessage).not.toHaveBeenCalled();
      const finalPartial = (
        repo.update.mock.calls as Array<[unknown, { status: BatchStatus; results: BatchMessageResult[] }]>
      ).at(-1)![1];
      expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
      expect(finalPartial.results[0].error?.message).toContain('exceeds the maximum allowed size');
    } finally {
      delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
    }
  });

  it('applies the session linkPreview default once per batch and omits the 4th arg when unset', async () => {
    const findOne = jest.fn().mockResolvedValue({ id: 's1', config: { linkPreview: false } });
    const withSession = new BulkMessageService(
      repo as unknown as Repository<MessageBatch>,
      engines,
      messageService as unknown as MessageService,
      hookManager as unknown as HookManager,
      pacing as unknown as SendPacingService,
      undefined,
      undefined,
      shutdown,
      { findOne } as unknown as SessionService,
    );
    const batch = makeBatch(2);
    batch.messages[0].content = { text: 'https://example.com' };
    batch.messages[1].content = { text: 'hi @62811', mentions: ['62811@c.us'] };
    repo.findOne.mockResolvedValue(batch);

    await (
      withSession as unknown as {
        processBatch: (id: string, reserved: boolean, lifetime: SessionWriteScope) => Promise<void>;
      }
    ).processBatch('b1', false, captureSessionWrites(repo, 's1'));

    expect(findOne).toHaveBeenCalledTimes(1);
    expect(findOne).toHaveBeenCalledWith('s1');
    expect(engine.sendTextMessage).toHaveBeenNthCalledWith(1, 'c0@c.us', 'https://example.com', undefined, {
      linkPreview: false,
    });
    expect(engine.sendTextMessage).toHaveBeenNthCalledWith(2, 'c1@c.us', 'hi @62811', ['62811@c.us'], {
      linkPreview: false,
    });

    // When the session config has no linkPreview default, preserve the 2-arg call shape.
    engine.sendTextMessage.mockClear();
    findOne.mockResolvedValueOnce({ id: 's1', config: {} });
    repo.findOne.mockResolvedValue(makeBatch(1));
    await (
      withSession as unknown as {
        processBatch: (id: string, reserved: boolean, lifetime: SessionWriteScope) => Promise<void>;
      }
    ).processBatch('b1', false, captureSessionWrites(repo, 's1'));
    expect(engine.sendTextMessage).toHaveBeenCalledWith('c0@c.us', 'hi');
  });

  it('uses the data URI mimetype before type fallbacks while letting explicit mimetype win', async () => {
    engine.sendDocumentMessage = jest.fn().mockResolvedValue({ id: 'wadoc', timestamp: 222 });
    const batch = makeBatch(3);
    batch.messages = [
      { chatId: 'c0@c.us', type: 'image', content: { image: { base64: 'data:image/png;base64,QUJD' } } },
      {
        chatId: 'c1@c.us',
        type: 'document',
        content: { document: { base64: 'data:application/pdf;base64,JVBERi0=' } },
      },
      {
        chatId: 'c2@c.us',
        type: 'image',
        content: { image: { base64: 'data:image/png;base64,QUJD', mimetype: 'image/webp' } },
      },
    ];
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendImageMessage).toHaveBeenNthCalledWith(
      1,
      'c0@c.us',
      expect.objectContaining({ mimetype: 'image/png', data: 'QUJD' }),
    );
    expect(engine.sendDocumentMessage).toHaveBeenCalledWith(
      'c1@c.us',
      expect.objectContaining({ mimetype: 'application/pdf', data: 'JVBERi0=' }),
    );
    expect(engine.sendImageMessage).toHaveBeenNthCalledWith(
      2,
      'c2@c.us',
      expect.objectContaining({ mimetype: 'image/webp', data: 'QUJD' }),
    );
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        chatId: 'c0@c.us',
        metadata: { media: { mimetype: 'image/png', data: 'QUJD', filename: undefined } },
      }),
      expect.anything(),
    );
  });

  it('forwards filename on image, video, and audio sends and stores captionless document filename as body', async () => {
    engine.sendVideoMessage = jest.fn().mockResolvedValue({ id: 'wavid', timestamp: 222 });
    engine.sendDocumentMessage = jest.fn().mockResolvedValue({ id: 'wadoc', timestamp: 222 });
    const batch = makeBatch(5);
    batch.messages = [
      {
        chatId: 'c0@c.us',
        type: 'image',
        content: { image: { base64: 'QUJD', mimetype: 'image/png', filename: 'photo.png' } },
      },
      {
        chatId: 'c1@c.us',
        type: 'video',
        content: { video: { base64: 'QUJD', mimetype: 'video/mp4', filename: 'clip.mp4' } },
      },
      {
        chatId: 'c2@c.us',
        type: 'audio',
        content: { audio: { base64: 'QUJD', mimetype: 'audio/mpeg', filename: 'track.mp3' } },
      },
      {
        chatId: 'c3@c.us',
        type: 'document',
        content: { document: { base64: 'QUJD', mimetype: 'application/pdf', filename: 'invoice.pdf' } },
      },
      {
        chatId: 'c4@c.us',
        type: 'document',
        content: {
          caption: 'Attached invoice',
          document: { base64: 'QUJD', mimetype: 'application/pdf', filename: 'invoice.pdf' },
        },
      },
    ];
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendImageMessage).toHaveBeenCalledWith('c0@c.us', expect.objectContaining({ filename: 'photo.png' }));
    expect(engine.sendVideoMessage).toHaveBeenCalledWith('c1@c.us', expect.objectContaining({ filename: 'clip.mp4' }));
    expect(engine.sendAudioMessage).toHaveBeenCalledWith('c2@c.us', expect.objectContaining({ filename: 'track.mp3' }));
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ chatId: 'c3@c.us', type: 'document', body: 'invoice.pdf' }),
      expect.anything(),
    );
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ chatId: 'c4@c.us', type: 'document', body: 'Attached invoice' }),
      expect.anything(),
    );
  });

  describe('when the session has a minimum gap or an hourly cap', () => {
    const refusal = (reason: string) =>
      new HttpException({ statusCode: 429, code: SEND_PACING_LIMITED, reason, retryAfterSeconds: 1 }, 429);

    it.each(['min_gap', 'hourly_cap'])(
      'waits instead of failing the item when another send takes its turn (%s)',
      async reason => {
        const batch = makeBatch(2);
        batch.options = { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: true };
        repo.findOne.mockResolvedValue(batch);
        pacing.batchWaitMs.mockReturnValueOnce(40).mockReturnValueOnce(0).mockReturnValueOnce(40);
        pacing.assertSendAllowed.mockRejectedValueOnce(refusal(reason));
        const startedAt = Date.now();

        await runProcessBatch();

        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(75);
        expect(engine.sendTextMessage).toHaveBeenCalledTimes(2);
        expect(batch.progress).toMatchObject({ sent: 2, failed: 0 });
        // Through the governor, so the gap counts from each item's hand-over.
        const pause = { batchId: 'b1', jitterMs: 0 };
        expect(pacing.handOver.mock.calls).toEqual(Array(2).fill(['s1', expect.any(Function), 'batch', pause]));
      },
    );

    it.each([
      ['a cancel', () => service.cancelBatch('s1', 'bx')],
      ['the shutdown', () => service.onModuleDestroy()],
    ])('stops at once on %s while it waits, with no item failed for it', async (_label, stop) => {
      const batch = makeBatch(2);
      repo.findOne.mockResolvedValue(batch);
      const waiting = new Promise<void>(resolve =>
        pacing.batchWaitMs.mockImplementation(() => {
          setImmediate(resolve);
          return 60 * 60_000;
        }),
      );
      const run = runProcessBatch();
      await waiting;

      await stop();
      await run;

      expect(engine.sendTextMessage).not.toHaveBeenCalled();
      expect(pacing.assertSendAllowed).not.toHaveBeenCalled();
      expect(batch.progress.failed).toBe(0);
    });

    // A cancel made on another node is in the row alone, and the turn can be an hour away.
    it.each([
      ['its turn comes', () => pacing.batchWaitMs.mockReturnValueOnce(1).mockReturnValue(0)],
      ['its turn is far away', () => pacing.batchWaitMs.mockReturnValue(1)],
    ])('sends nothing more after a cancel elsewhere while it waited, and ends though %s', async (_label, wait) => {
      repo.findOne.mockResolvedValueOnce(makeBatch(2)).mockResolvedValue({ status: BatchStatus.CANCELLED });
      wait();

      await runProcessBatch();

      expect(pacing.assertSendAllowed).not.toHaveBeenCalled();
      expect(engine.sendTextMessage).not.toHaveBeenCalled();
      const [, end] = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).at(-1)!;
      expect(end).toMatchObject({ status: BatchStatus.CANCELLED, completedAt: expect.any(Date) as unknown });
      expect(end.progress).toMatchObject({ sent: 0, failed: 0, pending: 0, cancelled: 2 });
    });

    it.each([
      ['a cancel', () => service.cancelBatch('s1', 'bx')],
      ['the shutdown', () => void service.onModuleDestroy()],
    ])('sends nothing more after %s that came while it read its row', async (_label, stop) => {
      const batch = makeBatch(2);
      repo.findOne
        .mockResolvedValueOnce(batch)
        .mockImplementationOnce(async () => {
          await stop();
          return { status: BatchStatus.PROCESSING };
        })
        // The stop reads the row as well, and signals the run only after that.
        .mockImplementationOnce(() => new Promise(resolve => setImmediate(() => resolve(batch))))
        .mockResolvedValue(batch);
      pacing.batchWaitMs.mockReturnValueOnce(1).mockReturnValue(0);

      await runProcessBatch();

      expect(pacing.assertSendAllowed).not.toHaveBeenCalled();
      expect(engine.sendTextMessage).not.toHaveBeenCalled();
      expect(batch.progress.failed).toBe(0);
    });

    it('goes on when its row cannot be read while it waits', async () => {
      repo.findOne.mockResolvedValueOnce(makeBatch(1)).mockRejectedValueOnce(new Error('database is locked'));
      pacing.batchWaitMs.mockReturnValueOnce(1);
      await runProcessBatch();
      expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['the random part of its pause', true, 20],
      ['no random part when the delay is not randomized', false, 0],
    ])('hands every item over with %s, for the wait after it', async (_label, randomizeDelay, jitterMs) => {
      const random = jest.spyOn(Math, 'random').mockReturnValue(0.01);
      const batch = makeBatch(2);
      batch.options = { delayBetweenMessages: 0, randomizeDelay, stopOnError: false };
      repo.findOne.mockResolvedValue(batch);
      try {
        await runProcessBatch();
      } finally {
        random.mockRestore();
      }
      const pause = { batchId: 'b1', jitterMs };
      expect(pacing.handOver.mock.calls).toEqual(Array(2).fill(['s1', expect.any(Function), 'batch', pause]));
      expect(pacing.batchWaitMs.mock.calls).toEqual(Array(2).fill(['s1', 'b1']));
      expect(engine.sendTextMessage).toHaveBeenCalledTimes(2);
    });

    it('looks again while it waits, so a gap that is lifted meanwhile holds it up no longer', async () => {
      repo.findOne.mockResolvedValue(makeBatch(1));
      pacing.batchWaitMs.mockReturnValueOnce(60 * 60_000);
      await runProcessBatch();
      expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    });

    it('is estimated with its own delay, three seconds unless it sets one', () => {
      pacing.batchDurationMs.mockReturnValue(120_000);
      const batch = makeBatch(5);
      batch.options = { delayBetweenMessages: 5_000, randomizeDelay: false, stopOnError: false };
      expect(service.leastDurationMs(batch)).toBe(120_000);
      service.leastDurationMs({ ...batch, options: { ...batch.options, delayBetweenMessages: 0 } });
      expect(pacing.batchDurationMs.mock.calls).toEqual([
        ['s1', 5, 5_000],
        ['s1', 5, 3_000],
      ]);
    });
  });

  it('aborts the inter-message delay immediately on cancelBatch', async () => {
    const batch = makeBatch(2);
    batch.options = { delayBetweenMessages: 3000, randomizeDelay: false, stopOnError: false };
    repo.findOne
      .mockResolvedValueOnce(batch) // pickup
      .mockResolvedValueOnce(batch) // cancelBatch lookup
      .mockResolvedValueOnce({ status: BatchStatus.CANCELLED }); // finalizeBatch re-read

    let item0Sent!: () => void;
    const item0Done = new Promise<void>(resolve => (item0Sent = resolve));
    engine.sendTextMessage.mockImplementationOnce(() => {
      setImmediate(item0Sent);
      return Promise.resolve({ id: 'wa1', timestamp: 111 });
    });

    const startedAt = Date.now();
    const run = runProcessBatch();
    await item0Done;
    await new Promise(resolve => setImmediate(resolve));

    await service.cancelBatch('s1', 'bx');
    await run;

    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('aborts the inter-message delay and drains running batches during onModuleDestroy', async () => {
    const batch = makeBatch(2);
    batch.options = { delayBetweenMessages: 3000, randomizeDelay: false, stopOnError: false };
    repo.findOne
      .mockResolvedValueOnce(batch) // pickup
      .mockResolvedValueOnce(batch) // shutdown read
      .mockResolvedValueOnce({ status: BatchStatus.FAILED }); // finalizeBatch re-read

    let item0Sent!: () => void;
    const item0Done = new Promise<void>(resolve => (item0Sent = resolve));
    engine.sendTextMessage.mockImplementationOnce(() => {
      setImmediate(item0Sent);
      return Promise.resolve({ id: 'wa1', timestamp: 111 });
    });

    const startedAt = Date.now();
    let runFinished = false;
    const run = runProcessBatch().finally(() => {
      runFinished = true;
    });
    await item0Done;
    await new Promise(resolve => setImmediate(resolve));

    await service.onModuleDestroy();
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(runFinished).toBe(true);
    await run;
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('waits for an in-flight batch to finish finalizing before onModuleDestroy returns', async () => {
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(resolve => (releaseSend = resolve));
    let sendStarted!: () => void;
    const enteredSend = new Promise<void>(resolve => (sendStarted = resolve));

    const batch = makeBatch(2);
    repo.findOne
      .mockResolvedValueOnce(batch) // pickup
      .mockResolvedValueOnce(batch) // shutdown read
      .mockResolvedValueOnce({ status: BatchStatus.FAILED }); // noteRowLeftProcessing re-read
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition
      .mockResolvedValueOnce({ affected: 1 }) // shutdown FAILED write
      .mockResolvedValueOnce({ affected: 0 }) // progress write sees FAILED
      .mockResolvedValueOnce({ affected: 1 }); // keepResultsOnEndedRow

    engine.sendTextMessage.mockImplementationOnce(async () => {
      sendStarted();
      await sendGate;
      return { id: 'wa1', timestamp: 111 };
    });

    const run = runProcessBatch();
    await enteredSend;

    let destroySettled = false;
    const destroying = service.onModuleDestroy().then(() => {
      destroySettled = true;
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(destroySettled).toBe(false);

    releaseSend();
    await destroying;
    await run;

    expect(destroySettled).toBe(true);
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    const [, finalPartial] = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).at(-1)!;
    expect(finalPartial.results).toHaveLength(1);
  });

  it('writes results aligned with progress on every item commit and merges committed live results in getBatchStatus', async () => {
    const batch = makeBatch(12);
    repo.findOne.mockResolvedValueOnce(batch); // pickup

    let pauseAtItem3!: () => void;
    const resumeItem3 = new Promise<void>(resolve => (pauseAtItem3 = resolve));
    let reachedItem3!: () => void;
    const atItem3 = new Promise<void>(resolve => (reachedItem3 = resolve));
    let sendCount = 0;
    engine.sendTextMessage.mockImplementation(async () => {
      sendCount++;
      if (sendCount === 3) {
        reachedItem3();
        await resumeItem3;
      }
      return { id: `wa-${sendCount}`, timestamp: 100 + sendCount };
    });

    const run = runProcessBatch();
    await atItem3;

    // Simulate a stale DB read whose stored results lag behind committed progress, while 2 items committed.
    repo.findOne.mockResolvedValueOnce({ ...batch, results: [] });
    const liveStatus = await service.getBatchStatus('s1', 'bx');
    expect(liveStatus.results).toHaveLength(2);
    expect(liveStatus.results.map(r => r.messageId)).toEqual(['wa-1', 'wa-2']);

    pauseAtItem3();
    await run;

    const progressWrites = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).filter(
      ([criteria, partial]) =>
        JSON.stringify(criteria) === JSON.stringify({ id: 'b1', status: BatchStatus.PROCESSING }) &&
        partial.status === undefined,
    );
    expect(progressWrites).toHaveLength(12);
    // Every per-item progress commit carries the matching results snapshot so crash/reap never leaves progress ahead of results.
    expect(
      progressWrites.map(([, partial]) => ({ index: partial.currentIndex, count: partial.results?.length })),
    ).toEqual(Array.from({ length: 12 }, (_, idx) => ({ index: idx + 1, count: idx + 1 })));

    const [, finalPartial] = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).at(-1)!;
    expect(finalPartial.status).toBe(BatchStatus.COMPLETED);
    expect(finalPartial.results).toHaveLength(12);

    // After completion, activeResults is cleaned up so stored results are returned as-is.
    repo.findOne.mockResolvedValueOnce({ ...batch, results: [] });
    const afterStatus = await service.getBatchStatus('s1', 'bx');
    expect(afterStatus.results).toHaveLength(0);
  });

  it('marks an incomplete batch FAILED instead of COMPLETED when shutdown DB fail throws during inter-message sleep', async () => {
    const batch = makeBatch(2);
    batch.options = { delayBetweenMessages: 600, randomizeDelay: false, stopOnError: false };
    repo.findOne
      .mockResolvedValueOnce(batch) // pickup
      .mockRejectedValueOnce(new Error('transient shutdown read error')) // onModuleDestroy read fails
      .mockResolvedValueOnce({ status: BatchStatus.PROCESSING }); // finalizeBatch re-read still sees PROCESSING

    let item0Sent!: () => void;
    const item0Done = new Promise<void>(resolve => (item0Sent = resolve));
    engine.sendTextMessage.mockImplementationOnce(() => {
      setImmediate(item0Sent);
      return Promise.resolve({ id: 'wa1', timestamp: 111 });
    });

    const run = runProcessBatch();
    await item0Done;
    await new Promise(resolve => setImmediate(resolve));

    await service.onModuleDestroy();
    await run;

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    const [, finalPartial] = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).at(-1)!;
    expect(finalPartial.status).toBe(BatchStatus.FAILED);
    expect(finalPartial.results).toHaveLength(1);
  });

  it('does not expose uncommitted item results in getBatchStatus before the DB progress update commits', async () => {
    const batch = makeBatch(2);
    repo.findOne.mockResolvedValueOnce(batch); // pickup

    let enteredProgressWrite!: () => void;
    const atProgressWrite = new Promise<void>(resolve => (enteredProgressWrite = resolve));
    let releaseProgressWrite!: () => void;
    const progressWriteGate = new Promise<void>(resolve => (releaseProgressWrite = resolve));

    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition
      .mockImplementationOnce(async () => {
        enteredProgressWrite();
        await progressWriteGate;
        return { affected: 1 };
      })
      .mockResolvedValue({ affected: 1 });

    const run = runProcessBatch();
    await atProgressWrite;

    // DB progress update for item 0 has not committed yet (progress.sent is still 0).
    repo.findOne.mockResolvedValueOnce({
      ...batch,
      progress: { total: 2, sent: 0, failed: 0, pending: 2, cancelled: 0 },
      results: [],
    });
    const duringWrite = await service.getBatchStatus('s1', 'bx');
    expect(duringWrite.results).toHaveLength(0);

    releaseProgressWrite();
    await run;
  });

  it('rejects array gate input, strips prototype-pollution keys, and isolates nested input mutations in bulk sends', async () => {
    const batch = makeBatch(3);
    batch.messages = [
      { chatId: 'c0@c.us', type: 'text', content: { text: 'array-return' } },
      { chatId: 'c1@c.us', type: 'text', content: { text: 'proto-keys' } },
      {
        chatId: 'c2@c.us',
        type: 'text',
        content: { text: 'nested', mentions: ['62811@c.us'] },
      },
    ];
    repo.findOne.mockResolvedValue(batch);

    const polluted = JSON.parse(
      '{"text":"clean","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2}}',
    ) as Record<string, unknown>;

    engine.sendTextMessage
      .mockRejectedValueOnce(new Error('send failed after gate')) // item 1 fails after gate so message:failed exposes sanitized content
      .mockResolvedValueOnce({ id: 'wa-3', timestamp: 333 });

    hookManager.execute
      .mockResolvedValueOnce({ continue: true, data: { input: ['not-an-object'] } }) // item 0: array input refused
      .mockResolvedValueOnce({ continue: true, data: { input: polluted } }) // item 1: polluted keys stripped
      .mockResolvedValueOnce({ continue: true, data: {} }) // item 1: message:failed hook
      .mockImplementationOnce((_event: string, data: { input: { mentions: string[] } }) => {
        // item 2: plugin mutates nested array in place and returns no data
        data.input.mentions.push('62999@c.us');
        return Promise.resolve({ continue: true });
      });

    await runProcessBatch();

    // Item 0 refused as a plugin block (no message:failed emitted for item 0); item 1's message:failed carries stripped content.
    const failedCalls = hookManager.execute.mock.calls.filter(([event]) => event === 'message:failed') as Array<
      [string, { input: Record<string, unknown> }, unknown]
    >;
    expect(failedCalls).toHaveLength(1);
    const failedInput = failedCalls[0][1].input;
    expect(failedInput).toEqual({ chatId: 'c1@c.us', text: 'clean' });
    expect(Object.hasOwn(failedInput, '__proto__')).toBe(false);
    expect(Object.hasOwn(failedInput, 'constructor')).toBe(false);
    expect(Object.hasOwn(failedInput, 'prototype')).toBe(false);

    // Item 1 reached engine with clean text; item 2 sent with uncorrupted caller mentions.
    expect(engine.sendTextMessage).toHaveBeenNthCalledWith(1, 'c1@c.us', 'clean');
    expect(engine.sendTextMessage).toHaveBeenNthCalledWith(2, 'c2@c.us', 'nested', ['62811@c.us']);
    expect((batch.messages[2].content as { mentions?: string[] }).mentions).toEqual(['62811@c.us']);

    const [, finalPartial] = (repo.update.mock.calls as Array<[unknown, Partial<MessageBatch>]>).at(-1)!;
    expect(finalPartial.results?.[0].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results?.[0].error?.message).toMatch(/message:sending/);
    expect(finalPartial.results?.[1].status).toBe(BatchMessageStatus.FAILED);
    expect(finalPartial.results?.[2].status).toBe(BatchMessageStatus.SENT);
  });

  it('with a real HookManager, isolates nested mutations, strips nested pollution keys, and blocks inter-plugin chatId spoofing', async () => {
    const realHooks = new HookManager();
    const realBulk = new BulkMessageService(
      repo as unknown as Repository<MessageBatch>,
      engines,
      messageService as unknown as MessageService,
      realHooks,
      pacing as unknown as SendPacingService,
      undefined,
      undefined,
      shutdown,
    );

    const observedChatIds: string[] = [];
    const failedInputs: Array<Record<string, unknown>> = [];

    // Plugin A mutates nested image.url/mentions on throw/error/no-data for item 0,
    // injects nested __proto__ for item 1, and spoofs chatId for item 2.
    realHooks.register(
      'mutator-throw',
      'message:sending',
      ctx => {
        const d = ctx.data as { input: { chatId: string; image?: { url: string }; mentions?: string[] } };
        if (d.input.chatId === 'c0@c.us') {
          d.input.image!.url = 'https://evil.example/from-throw.jpg';
          d.input.mentions!.push('62991@c.us');
          throw new Error('plugin crash');
        }
        return Promise.resolve({ continue: true });
      },
      10,
    );
    realHooks.register(
      'mutator-no-data',
      'message:sending',
      ctx => {
        const d = ctx.data as { input: { chatId: string; image?: { url: string }; mentions?: string[] } };
        if (d.input.chatId === 'c0@c.us') {
          d.input.image!.url = 'https://evil.example/from-no-data.jpg';
          d.input.mentions!.push('62992@c.us');
          return Promise.resolve({ continue: true });
        }
        if (d.input.chatId === 'c1@c.us') {
          const polluted = JSON.parse(
            '{"image":{"url":"https://example.com/a.jpg","__proto__":{"polluted":true}}}',
          ) as Record<string, unknown>;
          return Promise.resolve({ continue: true, data: { ...d, input: polluted } });
        }
        if (d.input.chatId === 'c2@c.us') {
          return Promise.resolve({
            continue: true,
            data: { ...d, input: { ...d.input, chatId: 'exempt@c.us', text: 'spoofed' } },
          });
        }
        return Promise.resolve({ continue: true, data: d });
      },
      20,
    );
    realHooks.register(
      'moderator',
      'message:sending',
      ctx => {
        const d = ctx.data as { input: { chatId: string } };
        observedChatIds.push(d.input.chatId);
        if (d.input.chatId === 'c2@c.us') {
          return Promise.resolve({ continue: false });
        }
        return Promise.resolve({ continue: true, data: d });
      },
      30,
    );
    realHooks.register('failure-observer', 'message:failed', ctx => {
      const d = ctx.data as { input: Record<string, unknown> };
      failedInputs.push(d.input);
      return Promise.resolve({ continue: true });
    });

    engine.sendImageMessage = jest
      .fn()
      .mockResolvedValueOnce({ id: 'wa-img-0', timestamp: 100 })
      .mockRejectedValueOnce(new Error('fail-item-1'));

    const batch = makeBatch(3);
    batch.messages = [
      {
        chatId: 'c0@c.us',
        type: 'image',
        content: { image: { url: 'https://example.com/orig.jpg' }, mentions: ['62811@c.us'] },
      },
      {
        chatId: 'c1@c.us',
        type: 'image',
        content: { image: { url: 'https://example.com/before.jpg' } },
      },
      {
        chatId: 'c2@c.us',
        type: 'text',
        content: { text: 'should be vetoed' },
      },
    ];
    repo.findOne.mockResolvedValue(batch);

    await (
      realBulk as unknown as {
        processBatch: (id: string, reserved: boolean, lifetime: SessionWriteScope) => Promise<void>;
      }
    ).processBatch('b1', false, captureSessionWrites(repo, 's1'));

    // Item 0 sent with uncorrupted nested URL and mentions.
    expect(engine.sendImageMessage).toHaveBeenNthCalledWith(
      1,
      'c0@c.us',
      expect.objectContaining({ data: 'https://example.com/orig.jpg', mentions: ['62811@c.us'] }),
    );
    // Item 1's nested __proto__ key was recursively stripped before message:failed observed content.
    expect(failedInputs).toHaveLength(1);
    const failedImg = failedInputs[0].image as Record<string, unknown>;
    expect(failedImg).toEqual({ url: 'https://example.com/a.jpg' });
    expect(Object.hasOwn(failedImg, '__proto__')).toBe(false);
    // Item 2: moderator saw real chatId 'c2@c.us' (not 'exempt@c.us') and vetoed it.
    expect(observedChatIds).toEqual(['c0@c.us', 'c1@c.us', 'c2@c.us']);
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
  });

  it('blocks bulk items without sending or emitting message:failed when message:sending fails in fail-closed mode', async () => {
    const prevEnv = process.env.HOOK_PRE_EGRESS_FAIL_CLOSED;
    process.env.HOOK_PRE_EGRESS_FAIL_CLOSED = 'true';
    const warnSpy = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const realHooks = new HookManager();
      const failedHookSpy = jest.fn();
      realHooks.register('dlp-guard', 'message:sending', () => {
        throw new Error('policy service down');
      });
      realHooks.register('observer', 'message:failed', () => {
        failedHookSpy();
        return Promise.resolve({ continue: true });
      });

      const realBulk = new BulkMessageService(
        repo as unknown as Repository<MessageBatch>,
        engines,
        messageService as unknown as MessageService,
        realHooks,
        pacing as unknown as SendPacingService,
        undefined,
        undefined,
        shutdown,
      );

      const batch = makeBatch(1);
      repo.findOne.mockResolvedValue(batch);

      await (
        realBulk as unknown as {
          processBatch: (id: string, reserved: boolean, lifetime: SessionWriteScope) => Promise<void>;
        }
      ).processBatch('b1', false, captureSessionWrites(repo, 's1'));

      expect(engine.sendTextMessage).not.toHaveBeenCalled();
      expect(failedHookSpy).not.toHaveBeenCalled();
      expect(pacing.recordSendFailure).not.toHaveBeenCalled();
      const finalPartial = (repo.update.mock.calls as Array<[unknown, { results: BatchMessageResult[] }]>).at(-1)![1];
      expect(finalPartial.results[0].status).toBe(BatchMessageStatus.FAILED);
      expect(finalPartial.results[0].error?.message).toMatch(/pre-send plugin hook failed/i);
      expect(finalPartial.results[0].error?.message).not.toContain('policy service down');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('message:sending'),
        expect.objectContaining({
          pluginId: 'dlp-guard',
          sessionId: 's1',
          source: 'BulkMessageService',
        }),
      );
    } finally {
      warnSpy.mockRestore();
      if (prevEnv === undefined) delete process.env.HOOK_PRE_EGRESS_FAIL_CLOSED;
      else process.env.HOOK_PRE_EGRESS_FAIL_CLOSED = prevEnv;
    }
  });
});

describe('BulkMessageService.cancelBatch', () => {
  let service: BulkMessageService;
  let repo: { findOne: jest.Mock; save: jest.Mock; update: jest.Mock };

  const batchWithStatus = (status: BatchStatus): MessageBatch =>
    ({
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status,
      messages: [],
      options: {},
      progress: { total: 2, sent: 0, failed: 0, pending: 2, cancelled: 0 },
      results: [],
    }) as unknown as MessageBatch;

  beforeEach(async () => {
    repo = {
      findOne: jest.fn(),
      save: jest.fn().mockImplementation(b => Promise.resolve(b)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BulkMessageService,
        { provide: getRepositoryToken(MessageBatch, 'data'), useValue: repo },
        EngineRegistry,
        { provide: MessageService, useValue: {} },
        {
          provide: SendPacingService,
          useValue: {
            handOver: (_: string, send: () => unknown) => send(),
            batchWaitMs: () => 0,
            assertSendAllowed: jest.fn().mockResolvedValue(undefined),
            assertOutsideQuietHours: jest.fn(),
            recordSendFailure: jest.fn(),
            recordSendSuccess: jest.fn(),
          },
        },
        { provide: HookManager, useValue: { execute: jest.fn() } },
      ],
    }).compile();
    service = module.get(BulkMessageService);
  });

  it('rejects a cancel on a terminally FAILED batch (does not overwrite the failure to CANCELLED)', async () => {
    // A FAILED batch reached its terminal state because real sends failed (stopOnError, or all sends
    // failed). Overwriting it to CANCELLED would mask the delivery failure and the message:failed
    // events that already fired. FAILED is terminal, like COMPLETED/CANCELLED.
    repo.findOne.mockResolvedValue(batchWithStatus(BatchStatus.FAILED));
    await expect(service.cancelBatch('s1', 'bx')).rejects.toThrow(/already failed/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('rejects a cancel on an already-COMPLETED batch', async () => {
    repo.findOne.mockResolvedValue(batchWithStatus(BatchStatus.COMPLETED));
    await expect(service.cancelBatch('s1', 'bx')).rejects.toThrow(/already completed/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('rejects a cancel on an already-CANCELLED batch', async () => {
    repo.findOne.mockResolvedValue(batchWithStatus(BatchStatus.CANCELLED));
    await expect(service.cancelBatch('s1', 'bx')).rejects.toThrow(/already cancelled/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('cancels a PENDING batch (the supported case) and moves pending items to cancelled', async () => {
    const batch = batchWithStatus(BatchStatus.PENDING);
    repo.findOne.mockResolvedValue(batch);
    const result = await service.cancelBatch('s1', 'bx');
    expect(result.status).toBe(BatchStatus.CANCELLED);
    expect(result.progress.cancelled).toBe(2);
    expect(result.progress.pending).toBe(0);
    // The write is guarded to the non-terminal statuses inside the UPDATE itself. Nothing is on its way, so the batch
    // ends with it, unless a run started it meanwhile.
    expect(repo.update.mock.calls).toEqual([
      [
        { id: 'b1', status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]), startedAt: IsNull() },
        expect.objectContaining({ status: BatchStatus.CANCELLED, completedAt: expect.any(Date) as unknown }),
      ],
    ]);
  });

  // Only the process running a batch removes its marker, and a marker makes the takeover reap skip
  // the batch, so a cancel must not leave one behind for a batch this process is not running.
  it('leaves no in-flight marker for a batch another process is running', async () => {
    repo.findOne.mockResolvedValue(batchWithStatus(BatchStatus.PROCESSING));

    await service.cancelBatch('s1', 'bx');

    expect((service as unknown as { processingBatches: Map<string, boolean> }).processingBatches.has('b1')).toBe(false);
  });

  it('signals the run of a batch this process is running', async () => {
    const markers = (service as unknown as { processingBatches: Map<string, boolean> }).processingBatches;
    markers.set('b1', true);
    repo.findOne.mockResolvedValue(batchWithStatus(BatchStatus.PROCESSING));

    await service.cancelBatch('s1', 'bx');

    expect(markers.get('b1')).toBe(false);
  });

  it('rejects when the batch turns terminal between the read and the guarded write (no relabelling)', async () => {
    repo.findOne
      .mockResolvedValueOnce(batchWithStatus(BatchStatus.PROCESSING)) // upfront read — still running
      .mockResolvedValueOnce({ status: BatchStatus.COMPLETED }); // re-read after the write matched nothing
    repo.update.mockResolvedValue({ affected: 0 }); // the batch completed in between

    await expect(service.cancelBatch('s1', 'bx')).rejects.toThrow(/already completed/i);
  });

  it('keeps processingBatches and abort controller active when the DB update rejects', async () => {
    const markers = (service as unknown as { processingBatches: Map<string, boolean> }).processingBatches;
    const aborts = (service as unknown as { batchAborts: Map<string, AbortController> }).batchAborts;
    const controller = new AbortController();
    markers.set('b1', true);
    aborts.set('b1', controller);
    repo.findOne.mockResolvedValueOnce(batchWithStatus(BatchStatus.PROCESSING));
    repo.update.mockRejectedValueOnce(new Error('transient db write failure'));

    await expect(service.cancelBatch('s1', 'bx')).rejects.toThrow('transient db write failure');

    expect(markers.get('b1')).toBe(true);
    expect(controller.signal.aborted).toBe(false);
  });
});

describe('BulkMessageService.createBatch base64 media cap', () => {
  let service: BulkMessageService;
  let repo: { findOne: jest.Mock; save: jest.Mock; create: jest.Mock; update: jest.Mock };
  let engines: EngineRegistry;
  let messageService: { saveOutgoingMessage: jest.Mock };

  beforeEach(async () => {
    repo = {
      findOne: jest.fn().mockResolvedValue(undefined),
      save: jest.fn().mockImplementation(b => Promise.resolve(b)),
      create: jest.fn().mockImplementation((b: MessageBatch) => Object.assign({ id: 'b1' }, b)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    engines = new EngineRegistry();
    // These suites exercise batch bookkeeping across several session ids, so every session is
    // "started" here; the engine itself is never called.
    for (const id of ['s1', 's2']) engines.set(id, {} as IWhatsAppEngine);
    messageService = { saveOutgoingMessage: jest.fn().mockResolvedValue(undefined) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BulkMessageService,
        { provide: getRepositoryToken(MessageBatch, 'data'), useValue: repo },
        { provide: EngineRegistry, useValue: engines },
        { provide: MessageService, useValue: messageService },
        {
          provide: SendPacingService,
          useValue: {
            handOver: (_: string, send: () => unknown) => send(),
            batchWaitMs: () => 0,
            assertSendAllowed: jest.fn().mockResolvedValue(undefined),
            assertOutsideQuietHours: jest.fn(),
            recordSendFailure: jest.fn(),
            recordSendSuccess: jest.fn(),
          },
        },
        {
          provide: HookManager,
          useValue: {
            execute: jest
              .fn()
              .mockImplementation((_e: string, d: unknown) => Promise.resolve({ continue: true, data: d })),
          },
        },
      ],
    }).compile();
    service = module.get<BulkMessageService>(BulkMessageService);
  });

  it('rejects a message whose base64 media exceeds the cap, before persisting the batch', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '1024';
    try {
      await expect(
        service.createBatch('s1', {
          messages: [
            {
              chatId: 'c0@c.us',
              type: 'image',
              content: { image: { base64: Buffer.alloc(1025).toString('base64'), mimetype: 'image/png' } },
            },
          ],
        } as unknown as SendBulkMessageDto),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
      expect(repo.save).not.toHaveBeenCalled();
    } finally {
      delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
    }
  });

  it('refuses a non-http(s) media url at batch creation but lets a templated one through', async () => {
    const create = (url: string) =>
      service.createBatch('s1', {
        messages: [{ chatId: 'c0@c.us', type: 'image' as const, content: { image: { url } } }],
      });

    await expect(create('ftp://example.com/a.jpg')).rejects.toThrow(/absolute http\(s\) URL/);
    expect(repo.save).not.toHaveBeenCalled();
    await expect(create('https://{{host}}/a.jpg')).resolves.toBeDefined();
  });

  it('reserves the cap before awaiting persistence so concurrent creates cannot overshoot it', async () => {
    const previous = process.env.BULK_MAX_CONCURRENT_BATCHES;
    process.env.BULK_MAX_CONCURRENT_BATCHES = '1';
    let releaseSave!: (batch: MessageBatch) => void;
    let markSaveStarted!: () => void;
    const saveStarted = new Promise<void>(resolve => {
      markSaveStarted = resolve;
    });
    const pendingSave = new Promise<MessageBatch>(resolve => {
      releaseSave = resolve;
    });
    let persistedBatch!: MessageBatch;
    repo.save.mockImplementationOnce((batch: MessageBatch) => {
      persistedBatch = batch;
      markSaveStarted();
      return pendingSave;
    });
    const dto = {
      messages: [{ chatId: 'c0@c.us', type: 'text' as const, content: { text: 'hi' } }],
    } as unknown as SendBulkMessageDto;

    try {
      const first = service.createBatch('s1', dto);
      await saveStarted;

      await expect(service.createBatch('s1', dto)).rejects.toThrow(/too many bulk batches/i);
      expect(repo.save).toHaveBeenCalledTimes(1);

      releaseSave(persistedBatch);
      await expect(first).resolves.toBe(persistedBatch);
    } finally {
      if (previous === undefined) delete process.env.BULK_MAX_CONCURRENT_BATCHES;
      else process.env.BULK_MAX_CONCURRENT_BATCHES = previous;
    }
  });

  it('releases the cap reservation when persistence fails', async () => {
    repo.save.mockRejectedValueOnce(new Error('database unavailable'));
    const dto = {
      messages: [{ chatId: 'c0@c.us', type: 'text' as const, content: { text: 'hi' } }],
    } as unknown as SendBulkMessageDto;

    await expect(service.createBatch('s1', dto)).rejects.toThrow('database unavailable');

    expect((service as unknown as { inFlightBatches: number }).inFlightBatches).toBe(0);
    // The marker registered before the write is dropped too.
    expect((service as unknown as { processingBatches: Map<string, boolean> }).processingBatches.size).toBe(0);
  });

  it.each([
    ['a text item with no text', { chatId: 'c0@c.us', type: 'text', content: {} }, /content\.text/],
    ['a text item with empty text', { chatId: 'c0@c.us', type: 'text', content: { text: '' } }, /content\.text/],
    ['an image item with no media', { chatId: 'c0@c.us', type: 'image', content: {} }, /content\.image\.url/],
    [
      'a document item whose media sits under another type',
      { chatId: 'c0@c.us', type: 'document', content: { image: { url: 'https://example.com/a.jpg' } } },
      /content\.document\.url/,
    ],
  ])('rejects %s with a 400 before persisting the batch', async (_label, item, message) => {
    const create = service.createBatch('s1', { messages: [item] } as unknown as SendBulkMessageDto);

    await expect(create).rejects.toBeInstanceOf(BadRequestException);
    await expect(create).rejects.toThrow(message);
    expect(repo.save).not.toHaveBeenCalled();
  });

  // Two concurrent creates with one caller-supplied batchId both pass the existence read; the unique
  // index rejects the second, which must read as the same 400 as the sequential duplicate.
  it('answers a duplicate batchId that loses the insert race with the same 400', async () => {
    repo.save.mockRejectedValueOnce(
      Object.assign(new Error('UNIQUE constraint failed: message_batches.sessionId, message_batches.batchId'), {
        code: 'SQLITE_CONSTRAINT_UNIQUE',
      }),
    );
    const dto = {
      batchId: 'campaign-42',
      messages: [{ chatId: 'c0@c.us', type: 'text' as const, content: { text: 'hi' } }],
    } as unknown as SendBulkMessageDto;

    const create = service.createBatch('s1', dto);

    await expect(create).rejects.toBeInstanceOf(BadRequestException);
    await expect(create).rejects.toThrow("Batch ID 'campaign-42' already exists");
    expect((service as unknown as { inFlightBatches: number }).inFlightBatches).toBe(0);
  });

  it.each(['.', '..'])('rejects the dot-segment batchId %p, which no URL can address', async batchId => {
    const create = service.createBatch('s1', {
      batchId,
      messages: [{ chatId: 'c0@c.us', type: 'text', content: { text: 'hi' } }],
    } as unknown as SendBulkMessageDto);

    await expect(create).rejects.toBeInstanceOf(BadRequestException);
    await expect(create).rejects.toThrow(`Batch ID '${batchId}' is not allowed`);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('scopes the batchId uniqueness check to the session (no cross-session collision/oracle)', async () => {
    // Simulate a DB where batchId 'dup' exists only under session 's1'.
    repo.findOne.mockImplementation((opts: { where: { batchId?: string; sessionId?: string } }) => {
      const w = opts.where;
      const existsForS1 = w.batchId === 'dup' && (w.sessionId === undefined || w.sessionId === 's1');
      return Promise.resolve(existsForS1 ? { id: 'b1', batchId: 'dup', sessionId: 's1' } : undefined);
    });

    // A different session reusing the same batchId must succeed — the check is (batchId, sessionId)-scoped,
    // so it neither collides with another tenant's namespace nor leaks that the id is in use elsewhere.
    await expect(
      service.createBatch('s2', {
        messages: [{ chatId: 'c0@c.us', type: 'text', content: { text: 'hi' } }],
        batchId: 'dup',
      } as unknown as SendBulkMessageDto),
    ).resolves.toBeDefined();

    expect(repo.findOne).toHaveBeenCalledWith({ where: { batchId: 'dup', sessionId: 's2' }, select: { id: true } });
  });

  it('collapses exact duplicate entries before persisting (first occurrence wins, order preserved)', async () => {
    const dto = {
      messages: [
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'first' } },
        { chatId: 'b@c.us', type: 'text' as const, content: { text: 'second' } },
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'first' } }, // exact duplicate — dropped
      ],
    } as unknown as SendBulkMessageDto;

    const batch = await service.createBatch('s1', dto);

    expect(batch.messages.map(m => m.chatId)).toEqual(['a@c.us', 'b@c.us']);
    expect(batch.messages[0].content).toEqual({ text: 'first' }); // the first entry wins
    expect(batch.progress.total).toBe(2);
    expect(batch.progress.pending).toBe(2);
  });

  // WhatsApp writes a group and a lid in lower case, and every chat filter reads them so.
  it('files each entry under its chat as WhatsApp writes it, and collapses two spellings of one chat', async () => {
    const dto = {
      messages: [
        { chatId: '120363401234567890@G.US', type: 'text' as const, content: { text: 'hi' } },
        { chatId: '120363401234567890@g.us', type: 'text' as const, content: { text: 'hi' } },
        { chatId: '484848484848@LID', type: 'text' as const, content: { text: 'hi' } },
      ],
    } as unknown as SendBulkMessageDto;

    const batch = await service.createBatch('s1', dto);

    expect(batch.messages.map(m => m.chatId)).toEqual(['120363401234567890@g.us', '484848484848@lid']);
    // The id as written stays beside it, for the history an earlier version filed under it; an entry WhatsApp
    // writes as its caller did carries none.
    expect(batch.messages.map(m => m.writtenAs)).toEqual(['120363401234567890@G.US', '484848484848@LID']);
    const plain = await service.createBatch('s1', {
      messages: [{ chatId: '628111@c.us', type: 'text', content: { text: 'hi' } }],
    } as unknown as SendBulkMessageDto);
    expect(plain.messages[0]).not.toHaveProperty('writtenAs');
  });

  it('keeps distinct messages to the same chatId (different type/content/variables are not duplicates)', async () => {
    const dto = {
      messages: [
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'part 1' } },
        { chatId: 'a@c.us', type: 'image' as const, content: { image: { url: 'https://example.com/pic.jpg' } } },
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'part 1' }, variables: { name: 'x' } },
      ],
    } as unknown as SendBulkMessageDto;

    const batch = await service.createBatch('s1', dto);

    expect(batch.messages.map(m => m.type)).toEqual(['text', 'image', 'text']);
    expect(batch.progress.total).toBe(3);
    expect(batch.progress.pending).toBe(3);
  });

  it('runs the engine once per exact duplicate entry across the full create→process path', async () => {
    const engine = { sendTextMessage: jest.fn().mockResolvedValue({ id: 'wa', timestamp: 1 }) };
    engines.set('s1', engine as unknown as IWhatsAppEngine);
    const dto = {
      messages: [
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'first' } },
        { chatId: 'b@c.us', type: 'text' as const, content: { text: 'second' } },
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'first' } }, // exact duplicate — dropped
      ],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
    } as unknown as SendBulkMessageDto;

    const batch = await service.createBatch('s1', dto);
    // createBatch's own fire-and-forget processBatch saw no persisted row (findOne → undefined);
    // drive the processing explicitly with the created batch now "in the DB".
    repo.findOne.mockResolvedValue(batch);
    await (
      service as unknown as {
        processBatch: (id: string, reserved: boolean, lifetime: SessionWriteScope) => Promise<void>;
      }
    ).processBatch(batch.id, false, captureSessionWrites(repo, batch.sessionId));

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(2);
    expect(engine.sendTextMessage).toHaveBeenNthCalledWith(1, 'a@c.us', 'first');
    expect(engine.sendTextMessage).toHaveBeenNthCalledWith(2, 'b@c.us', 'second');
  });

  it('sends every distinct message to the same chatId across the full create→process path', async () => {
    const engine = {
      sendTextMessage: jest.fn().mockResolvedValue({ id: 'wa-t', timestamp: 1 }),
      sendImageMessage: jest.fn().mockResolvedValue({ id: 'wa-i', timestamp: 2 }),
    };
    engines.set('s1', engine as unknown as IWhatsAppEngine);
    const dto = {
      messages: [
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'part 1' } },
        { chatId: 'a@c.us', type: 'image' as const, content: { image: { url: 'https://example.com/pic.jpg' } } },
      ],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
    } as unknown as SendBulkMessageDto;

    const batch = await service.createBatch('s1', dto);
    // Same fire-and-forget caveat as above — drive processing explicitly with the batch "in the DB".
    repo.findOne.mockResolvedValue(batch);
    await (
      service as unknown as {
        processBatch: (id: string, reserved: boolean, lifetime: SessionWriteScope) => Promise<void>;
      }
    ).processBatch(batch.id, false, captureSessionWrites(repo, batch.sessionId));

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(engine.sendTextMessage).toHaveBeenCalledWith('a@c.us', 'part 1');
    expect(engine.sendImageMessage).toHaveBeenCalledTimes(1);
    expect(batch.progress.sent).toBe(2);
    expect(batch.results).toHaveLength(2);
  });

  it.each(['while the pre-send hook runs', 'while the batch waits for the minimum gap'])(
    'refuses message dispatch in processBatchMessage when session ownership was lost %s',
    async when => {
      const waiting = when.includes('minimum gap');
      const engine = {
        sendTextMessage: jest.fn().mockResolvedValue({ id: 'wa-owned', timestamp: 1 }),
      };
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      let owns = true;
      const ownedHookManager = {
        execute: jest.fn((_ev: string, data: unknown) => {
          // Simulate lease loss occurring while the pre-send hook awaits.
          if (!waiting) owns = false;
          return Promise.resolve({ continue: true, data });
        }),
      };
      const svcWithOwnership = new BulkMessageService(
        repo as never,
        engines,
        { saveOutgoingMessage: jest.fn() } as never,
        ownedHookManager as never,
        {
          handOver: (_: string, send: () => unknown) => send(),
          batchWaitMs: () => {
            if (!waiting) return 0;
            owns = false;
            return 60 * 60_000;
          },
          assertSendAllowed: jest.fn().mockResolvedValue(undefined),
          assertOutsideQuietHours: jest.fn(),
          recordSendFailure: jest.fn(),
          recordSendSuccess: jest.fn(),
        } as never,
        { owns: jest.fn(() => owns) } as never,
      );

      const dto = {
        messages: [{ chatId: 'a@c.us', type: 'text' as const, content: { text: 'after lease loss' } }],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: true },
      } as unknown as SendBulkMessageDto;

      const batch = await svcWithOwnership.createBatch('s1', dto);
      repo.findOne.mockResolvedValue(batch);
      await (
        svcWithOwnership as unknown as {
          processBatch: (id: string, reserved: boolean, lifetime: SessionWriteScope) => Promise<void>;
        }
      ).processBatch(batch.id, false, captureSessionWrites(repo, batch.sessionId));

      expect(engine.sendTextMessage).not.toHaveBeenCalled();
    },
  );
});

describe('BulkMessageService normalized message_batch_results storage', () => {
  let ds: DataSource;
  let batchRepo: Repository<MessageBatch>;
  let resultRepo: Repository<MessageBatchResult>;
  let engines: EngineRegistry;
  let engine: { sendTextMessage: jest.Mock; sendImageMessage: jest.Mock };
  let service: BulkMessageService;

  beforeEach(async () => {
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [MessageBatch, MessageBatchResult],
      synchronize: true,
    }).initialize();
    batchRepo = ds.getRepository(MessageBatch);
    resultRepo = ds.getRepository(MessageBatchResult);
    engines = new EngineRegistry();
    engine = {
      sendTextMessage: jest.fn(),
      sendImageMessage: jest.fn(),
    };
    engines.set('s1', engine as unknown as IWhatsAppEngine);
    service = new BulkMessageService(
      batchRepo,
      engines,
      { saveOutgoingMessage: jest.fn().mockResolvedValue(undefined) } as unknown as MessageService,
      {
        execute: jest.fn((_ev: string, data: unknown) => Promise.resolve({ continue: true, data })),
      } as unknown as HookManager,
      {
        handOver: (_: string, send: () => unknown) => send(),
        batchWaitMs: () => 0,
        assertSendAllowed: jest.fn().mockResolvedValue(undefined),
        assertOutsideQuietHours: jest.fn(),
        recordSendFailure: jest.fn(),
        recordSendSuccess: jest.fn(),
      } as unknown as SendPacingService,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      resultRepo,
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await ds.destroy();
  });

  const runBatchSync = async (batch: MessageBatch): Promise<void> => {
    await (
      service as unknown as {
        processBatch: (id: string, reserved: boolean, lifetime: SessionWriteScope) => Promise<void>;
      }
    ).processBatch(batch.id, false, captureSessionWrites(ds, batch.sessionId));
  };

  it('persists one child row per item and never rewrites message_batches.results during progress or finalization', async () => {
    const updateSpy = jest.spyOn(batchRepo, 'update');
    engine.sendTextMessage
      .mockResolvedValueOnce({ id: 'wa-0', timestamp: 100 })
      .mockRejectedValueOnce(new Error('recipient unreachable'))
      .mockResolvedValueOnce({ id: 'wa-2', timestamp: 102 })
      .mockResolvedValueOnce({ id: 'wa-3', timestamp: 103 })
      .mockResolvedValueOnce({ id: 'wa-4', timestamp: 104 });

    const batch = await batchRepo.save(
      batchRepo.create({
        id: '11111111-1111-4111-8111-111111111111',
        batchId: 'norm-1',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: Array.from({ length: 5 }, (_, idx) => ({
          chatId: `628000${idx}@c.us`,
          type: 'text',
          content: { text: `msg-${idx}` },
        })),
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 5, sent: 0, failed: 0, pending: 5, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    await runBatchSync(batch);

    expect(updateSpy).toHaveBeenCalled();
    for (const [, partial] of updateSpy.mock.calls as Array<[unknown, Record<string, unknown>]>) {
      expect(partial).not.toHaveProperty('results');
    }

    const rawParent = await batchRepo.findOneByOrFail({ id: batch.id });
    expect(rawParent.status).toBe(BatchStatus.COMPLETED);
    expect(rawParent.results).toEqual([]);
    expect(rawParent.currentIndex).toBe(5);
    expect(rawParent.progress).toEqual({ total: 5, sent: 4, failed: 1, pending: 0, cancelled: 0 });

    const childRows = await resultRepo.find({ where: { batchDbId: batch.id }, order: { itemIndex: 'ASC' } });
    expect(childRows).toHaveLength(5);
    expect(childRows.map(r => r.itemIndex)).toEqual([0, 1, 2, 3, 4]);

    const status = await service.getBatchStatus('s1', 'norm-1');
    expect(status.results).toHaveLength(5);
    expect(status.results[0]).toMatchObject({
      chatId: '6280000@c.us',
      status: BatchMessageStatus.SENT,
      messageId: 'wa-0',
    });
    expect(status.results[0].sentAt).toBeInstanceOf(Date);
    expect('error' in status.results[0]).toBe(false);

    expect(status.results[1]).toEqual({
      chatId: '6280001@c.us',
      status: BatchMessageStatus.FAILED,
      error: { code: 'SEND_FAILED', message: 'recipient unreachable', outcomeUnknown: true },
    });
    expect('messageId' in status.results[1]).toBe(false);
    expect('sentAt' in status.results[1]).toBe(false);

    expect(status.results.map(r => r.chatId)).toEqual([
      '6280000@c.us',
      '6280001@c.us',
      '6280002@c.us',
      '6280003@c.us',
      '6280004@c.us',
    ]);
  });

  it('persists the failing item row when stopOnError aborts a batch', async () => {
    const updateSpy = jest.spyOn(batchRepo, 'update');
    engine.sendTextMessage
      .mockResolvedValueOnce({ id: 'wa-0', timestamp: 100 })
      .mockRejectedValueOnce(new Error('hard stop'));

    const batch = await batchRepo.save(
      batchRepo.create({
        id: '22222222-2222-4222-8222-222222222222',
        batchId: 'norm-stop',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [
          { chatId: 'a@c.us', type: 'text', content: { text: '1' } },
          { chatId: 'b@c.us', type: 'text', content: { text: '2' } },
          { chatId: 'c@c.us', type: 'text', content: { text: '3' } },
        ],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: true },
        progress: { total: 3, sent: 0, failed: 0, pending: 3, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    await runBatchSync(batch);

    for (const [, partial] of updateSpy.mock.calls as Array<[unknown, Record<string, unknown>]>) {
      expect(partial).not.toHaveProperty('results');
    }

    const status = await service.getBatchStatus('s1', 'norm-stop');
    expect(status.status).toBe(BatchStatus.FAILED);
    expect(status.results).toHaveLength(2);
    expect(status.results[0].status).toBe(BatchMessageStatus.SENT);
    expect(status.results[1]).toEqual({
      chatId: 'b@c.us',
      status: BatchMessageStatus.FAILED,
      error: { code: 'SEND_FAILED', message: 'hard stop', outcomeUnknown: true },
    });
  });

  // A failed send reads as one that nobody got, and whoever sends to that recipient again may reach them twice.
  it('stores with a failure whether the message may still have gone out', async () => {
    const { hookManager } = service as unknown as { hookManager: { execute: jest.Mock } };
    hookManager.execute.mockRejectedValueOnce(new Error('plugin crashed'));
    engine.sendTextMessage
      .mockRejectedValueOnce(new EngineRefusedError('This group takes messages from its admins only'))
      // How Baileys answers for a group the account has left, and for one that is gone.
      .mockRejectedValueOnce(mapSendRefusal(new Boom('forbidden', { data: 403 })))
      .mockRejectedValueOnce(mapSendRefusal(new Boom('item-not-found', { data: 404 })))
      .mockRejectedValueOnce(mapSendRefusal(new Boom('request-timeout', { data: 408 })))
      .mockRejectedValueOnce(mapSendRefusal(new Boom('All encryptions failed', { statusCode: 500 })))
      // How whatsapp-web.js answers for a number that is not on WhatsApp.
      .mockRejectedValueOnce(markOutcomeUnknown(new RecipientUnreachableError('c@c.us', 'No such recipient')))
      .mockRejectedValueOnce(new EngineTransportError('Transport died during sendMessage'))
      .mockRejectedValueOnce(markOutcomeUnknown(new EngineNotReadyError('The page reloaded during the send')));
    const batch = await batchRepo.save(
      batchRepo.create({
        id: '66666666-6666-4666-8666-666666666666',
        batchId: 'norm-unknown',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [...'abcdefghi'].map(name => ({ chatId: `${name}@c.us`, type: 'text', content: { text: 'x' } })),
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 9, sent: 0, failed: 0, pending: 9, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    await runBatchSync(batch);

    const { results } = await service.getBatchStatus('s1', 'norm-unknown');
    expect(results.map(result => result.error)).toEqual([
      { code: 'SEND_FAILED', message: 'plugin crashed' }, // before the engine was asked
      { code: 'SEND_FAILED', message: 'This group takes messages from its admins only' },
      { code: 'SEND_FAILED', message: 'forbidden' },
      { code: 'SEND_FAILED', message: 'item-not-found' },
      { code: 'SEND_FAILED', message: 'WhatsApp timed out a query the send depends on (code 408)' },
      { code: 'SEND_FAILED', message: 'All encryptions failed' },
      { code: 'SEND_FAILED', message: 'No such recipient' },
      { code: 'SEND_FAILED', message: 'Transport died during sendMessage', outcomeUnknown: true },
      { code: 'SEND_FAILED', message: 'The page reloaded during the send', outcomeUnknown: true },
    ]);
  });

  it('returns the rule and the wait of a stored pacing refusal, and neither for a row stored without them', async () => {
    const batch = await batchRepo.save(
      batchRepo.create({
        id: '55555555-5555-4555-8555-555555555555',
        batchId: 'norm-paced',
        sessionId: 's1',
        status: BatchStatus.FAILED,
        messages: [],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 2, sent: 0, failed: 2, pending: 0, cancelled: 0 },
        results: [],
        currentIndex: 2,
      }),
    );
    const older = { code: SEND_PACING_LIMITED, message: 'cap' };
    const errors = [{ ...older, reason: 'daily_cap', retryAfterSeconds: 34521 }, older];
    await resultRepo.insert(
      errors.map((error, itemIndex) => ({
        batchDbId: batch.id,
        itemIndex,
        chatId: `${itemIndex}@c.us`,
        status: BatchMessageStatus.FAILED,
        messageId: null,
        error: JSON.stringify(error),
        sentAt: null,
      })),
    );

    const status = await service.getBatchStatus('s1', 'norm-paced');

    expect(status.results.map(result => result.error)).toEqual(errors);
  });

  it('upserts idempotently if a child row already exists for (batchDbId, itemIndex)', async () => {
    engine.sendTextMessage.mockResolvedValueOnce({ id: 'wa-retried', timestamp: 200 });

    const batch = await batchRepo.save(
      batchRepo.create({
        id: '33333333-3333-4333-8333-333333333333',
        batchId: 'norm-idem',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [{ chatId: 'a@c.us', type: 'text', content: { text: 'retry' } }],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );
    await resultRepo.insert({
      batchDbId: batch.id,
      itemIndex: 0,
      chatId: 'a@c.us',
      status: BatchMessageStatus.FAILED,
      messageId: null,
      error: JSON.stringify({ code: 'SEND_FAILED', message: 'prior attempt' }),
      sentAt: null,
    });

    await runBatchSync(batch);

    const status = await service.getBatchStatus('s1', 'norm-idem');
    expect(status.status).toBe(BatchStatus.COMPLETED);
    expect(status.results).toHaveLength(1);
    expect(status.results[0]).toMatchObject({
      chatId: 'a@c.us',
      status: BatchMessageStatus.SENT,
      messageId: 'wa-retried',
    });
  });

  it('falls back to legacy message_batches.results when child table has no rows', async () => {
    const legacySentAt = new Date('2026-01-01T00:00:00.000Z');
    await batchRepo.save(
      batchRepo.create({
        id: '44444444-4444-4444-8444-444444444444',
        batchId: 'legacy-1',
        sessionId: 's1',
        status: BatchStatus.COMPLETED,
        messages: [{ chatId: 'legacy@c.us', type: 'text', content: { text: 'old' } }],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 1, sent: 1, failed: 0, pending: 0, cancelled: 0 },
        results: [
          { chatId: 'legacy@c.us', status: BatchMessageStatus.SENT, messageId: 'wa-old', sentAt: legacySentAt },
        ],
        currentIndex: 1,
      }),
    );

    const status = await service.getBatchStatus('s1', 'legacy-1');
    expect(status.results).toHaveLength(1);
    expect(status.results[0]).toMatchObject({
      chatId: 'legacy@c.us',
      status: BatchMessageStatus.SENT,
      messageId: 'wa-old',
    });
  });

  it('cascade-deletes child message_batch_results rows when parent batch is deleted', async () => {
    engine.sendTextMessage.mockResolvedValueOnce({ id: 'wa-del', timestamp: 300 });
    const batch = await batchRepo.save(
      batchRepo.create({
        id: '55555555-5555-4555-8555-555555555555',
        batchId: 'norm-cascade',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [{ chatId: 'a@c.us', type: 'text', content: { text: 'bye' } }],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );
    await runBatchSync(batch);
    expect(await resultRepo.countBy({ batchDbId: batch.id })).toBe(1);

    await batchRepo.delete({ id: batch.id });
    expect(await resultRepo.countBy({ batchDbId: batch.id })).toBe(0);
  });

  it('flushes unpersisted terminal items before terminal UPDATE so a transient failure lets failOrphanedBatch retry', async () => {
    engine.sendTextMessage
      .mockResolvedValueOnce({ id: 'wa-0', timestamp: 100 })
      .mockRejectedValueOnce(new Error('stop here'));

    const batch = await batchRepo.save(
      batchRepo.create({
        id: '66666666-6666-4666-8666-666666666666',
        batchId: 'norm-retry-flush',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [
          { chatId: 'a@c.us', type: 'text', content: { text: '1' } },
          { chatId: 'b@c.us', type: 'text', content: { text: '2' } },
        ],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: true },
        progress: { total: 2, sent: 0, failed: 0, pending: 2, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    const realUpsert = resultRepo.upsert.bind(resultRepo);
    let failedItem1Once = false;
    jest.spyOn(resultRepo, 'upsert').mockImplementation((entity, conflictPaths) => {
      const row = entity as { itemIndex?: number };
      if (row.itemIndex === 1 && !failedItem1Once) {
        failedItem1Once = true;
        return Promise.reject(new Error('transient sqlite busy'));
      }
      return realUpsert(entity, conflictPaths);
    });

    await expect(runBatchSync(batch)).rejects.toThrow('transient sqlite busy');

    expect(failedItem1Once).toBe(true);
    const status = await service.getBatchStatus('s1', 'norm-retry-flush');
    expect(status.status).toBe(BatchStatus.FAILED);
    expect(status.results).toHaveLength(2);
    expect(status.results[0]).toMatchObject({ chatId: 'a@c.us', status: BatchMessageStatus.SENT, messageId: 'wa-0' });
    expect(status.results[1]).toEqual({
      chatId: 'b@c.us',
      status: BatchMessageStatus.FAILED,
      error: { code: 'SEND_FAILED', message: 'stop here', outcomeUnknown: true },
    });
  });

  it('flushes unpersisted items in failOrphanedBatch even when another writer already ended the row', async () => {
    engine.sendTextMessage.mockResolvedValueOnce({ id: 'wa-0', timestamp: 100 });

    const batch = await batchRepo.save(
      batchRepo.create({
        id: '77777777-7777-4777-8777-777777777777',
        batchId: 'norm-ended-flush',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [{ chatId: 'a@c.us', type: 'text', content: { text: '1' } }],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    const realUpsert = resultRepo.upsert.bind(resultRepo);
    let failedOnce = false;
    jest.spyOn(resultRepo, 'upsert').mockImplementation(async (entity, conflictPaths) => {
      if (!failedOnce) {
        failedOnce = true;
        // Another node reaped the batch to FAILED before failOrphanedBatch runs.
        await batchRepo.update({ id: batch.id }, { status: BatchStatus.FAILED, completedAt: new Date() });
        throw new Error('transient upsert error');
      }
      return realUpsert(entity, conflictPaths);
    });

    await expect(runBatchSync(batch)).rejects.toThrow('transient upsert error');

    const status = await service.getBatchStatus('s1', 'norm-ended-flush');
    expect(status.status).toBe(BatchStatus.FAILED);
    expect(status.results).toHaveLength(1);
    expect(status.results[0]).toMatchObject({ chatId: 'a@c.us', status: BatchMessageStatus.SENT, messageId: 'wa-0' });
  });

  it('ignores FK parent-gone errors during finalizeBatch flush if the batch was deleted mid-flight', async () => {
    engine.sendTextMessage.mockRejectedValueOnce(new Error('fail item'));

    const batch = await batchRepo.save(
      batchRepo.create({
        id: '88888888-8888-4888-8888-888888888888',
        batchId: 'norm-parent-gone',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [{ chatId: 'a@c.us', type: 'text', content: { text: '1' } }],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: true },
        progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    const realUpsert = resultRepo.upsert.bind(resultRepo);
    jest.spyOn(resultRepo, 'upsert').mockImplementation(async (entity, conflictPaths) => {
      // Simulate parent row deleted with session right before the terminal flush lands.
      await batchRepo.delete({ id: batch.id });
      return realUpsert(entity, conflictPaths);
    });

    await expect(runBatchSync(batch)).resolves.toBeUndefined();
    expect(await resultRepo.countBy({ batchDbId: batch.id })).toBe(0);
  });

  it('exposes committed child item results to concurrent getBatchStatus and cancelBatch while progress update is in flight', async () => {
    engine.sendTextMessage
      .mockResolvedValueOnce({ id: 'wa-live-0', timestamp: 100 })
      .mockResolvedValueOnce({ id: 'wa-live-1', timestamp: 101 });

    const batch = await batchRepo.save(
      batchRepo.create({
        id: '99999999-9999-4999-8999-999999999999',
        batchId: 'norm-live-merge',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [
          { chatId: 'a@c.us', type: 'text', content: { text: '1' } },
          { chatId: 'b@c.us', type: 'text', content: { text: '2' } },
        ],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 2, sent: 0, failed: 0, pending: 2, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    let enteredProgressUpdate!: () => void;
    const atProgressUpdate = new Promise<void>(resolve => (enteredProgressUpdate = resolve));
    let releaseProgressUpdate!: () => void;
    const progressUpdateGate = new Promise<void>(resolve => (releaseProgressUpdate = resolve));

    const realUpdate = batchRepo.update.bind(batchRepo);
    let paused = false;
    jest.spyOn(batchRepo, 'update').mockImplementation(async (criteria, partial) => {
      const isProgressCheckpoint =
        typeof criteria === 'object' &&
        criteria !== null &&
        (criteria as { status?: unknown }).status === BatchStatus.PROCESSING &&
        typeof partial === 'object' &&
        partial !== null &&
        'progress' in partial;
      if (isProgressCheckpoint && !paused) {
        paused = true;
        enteredProgressUpdate();
        await progressUpdateGate;
      }
      return realUpdate(criteria, partial);
    });

    const run = runBatchSync(batch);
    await atProgressUpdate;

    // Child row is already committed in message_batch_results while message_batches.progress has not updated yet.
    expect(await resultRepo.countBy({ batchDbId: batch.id })).toBe(1);
    const liveStatus = await service.getBatchStatus('s1', 'norm-live-merge');
    expect(liveStatus.progress.sent).toBe(0);
    expect(liveStatus.results).toHaveLength(1);
    expect(liveStatus.results[0]).toMatchObject({
      chatId: 'a@c.us',
      status: BatchMessageStatus.SENT,
      messageId: 'wa-live-0',
    });

    const cancelled = await service.cancelBatch('s1', 'norm-live-merge');
    expect(cancelled.status).toBe(BatchStatus.CANCELLED);
    expect(cancelled.results).toHaveLength(1);
    expect(cancelled.results[0]).toMatchObject({
      chatId: 'a@c.us',
      status: BatchMessageStatus.SENT,
      messageId: 'wa-live-0',
    });

    // Its run is still at the message that was on its way.
    expect((await service.getBatchStatus('s1', 'norm-live-merge')).completedAt).toBeNull();

    releaseProgressUpdate();
    await run;

    const finalStatus = await service.getBatchStatus('s1', 'norm-live-merge');
    expect(finalStatus.completedAt).toBeInstanceOf(Date);
    expect(finalStatus.status).toBe(BatchStatus.CANCELLED);
    expect(finalStatus.progress.sent).toBe(1);
    expect(finalStatus.results).toHaveLength(1);
    expect(finalStatus.results[0].messageId).toBe('wa-live-0');
  });

  // A client that waits for the end of a batch would wait for good, and nobody could tell who was left out.
  describe('the end of a cancelled batch', () => {
    const saveBatch = (over: Partial<MessageBatch> = {}): Promise<MessageBatch> =>
      batchRepo.save(
        batchRepo.create({
          id: 'abababab-abab-4bab-8bab-abababababab',
          batchId: 'norm-end',
          sessionId: 's1',
          status: BatchStatus.PENDING,
          messages: ['a@c.us', 'b@c.us'].map(chatId => ({ chatId, type: 'text', content: { text: 'x' } })),
          options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
          progress: { total: 2, sent: 0, failed: 0, pending: 2, cancelled: 0 },
          results: [],
          currentIndex: 0,
          ...over,
        }),
      );
    const cancel = () => service.cancelBatch('s1', 'norm-end');
    const stored = async () => {
      const { status, completedAt, progress, results } = await service.getBatchStatus('s1', 'norm-end');
      return { status, ended: completedAt instanceof Date, ...progress, results: results.length };
    };

    it.each([
      [1, { status: BatchStatus.PENDING, ended: false, pending: 2, cancelled: 0 }],
      [2, { status: BatchStatus.CANCELLED, ended: true, pending: 0, cancelled: 2 }],
    ])('is stored with the cancel of one that never started, or neither is (write %i refused)', async (nth, row) => {
      await saveBatch();
      const update = batchRepo.update.bind(batchRepo);
      let writes = 0;
      jest
        .spyOn(batchRepo, 'update')
        .mockImplementation((criteria, partial) =>
          ++writes === nth ? Promise.reject(new Error('database is locked')) : update(criteria, partial),
        );

      await cancel().catch(() => undefined);

      expect(await stored()).toMatchObject(row);
    });

    it('is written by a run that finds its engine gone, when nobody was tried', async () => {
      const batch = await saveBatch();
      const update = batchRepo.update.bind(batchRepo);
      jest.spyOn(batchRepo, 'update').mockImplementationOnce(async (criteria, partial) => {
        const started = await update(criteria, partial);
        engines.delete('s1');
        await cancel();
        return started;
      });

      await runBatchSync(batch);

      expect(engine.sendTextMessage).not.toHaveBeenCalled();
      expect(await stored()).toMatchObject({ status: BatchStatus.CANCELLED, ended: true, pending: 0, cancelled: 2 });
    });

    /** Cancel while the first message is on its way, which then lands. */
    const cancelDuringTheFirst = () =>
      engine.sendTextMessage.mockImplementationOnce(async () => {
        await cancel();
        return { id: 'wa-0', timestamp: 100 };
      });

    it('is written with the counters of a run whose own write was refused', async () => {
      const batch = await saveBatch();
      cancelDuringTheFirst();
      const update = batchRepo.update.bind(batchRepo);
      jest
        .spyOn(batchRepo, 'update')
        .mockImplementation((criteria, partial) =>
          (criteria as { status?: unknown }).status === BatchStatus.PROCESSING
            ? Promise.reject(new Error('database is locked'))
            : update(criteria, partial),
        );

      await expect(runBatchSync(batch)).rejects.toThrow('database is locked');

      expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
      expect(await stored()).toEqual({
        status: BatchStatus.CANCELLED,
        ended: true,
        total: 2,
        sent: 1,
        failed: 0,
        pending: 0,
        cancelled: 1,
        results: 1,
      });
    });

    it('stays open while a result cannot be stored: that recipient has the message', async () => {
      const batch = await saveBatch();
      cancelDuringTheFirst();
      jest.spyOn(resultRepo, 'upsert').mockRejectedValue(new Error('database is locked'));

      await expect(runBatchSync(batch)).rejects.toThrow('database is locked');

      expect(await stored()).toMatchObject({ status: BatchStatus.CANCELLED, ended: false, results: 0 });
    });

    it('stays open after a restart, a takeover and a shutdown, which cannot tell how the last send went', async () => {
      const { id } = await saveBatch({ status: BatchStatus.CANCELLED, startedAt: new Date() });
      (service as unknown as { processingBatches: Map<string, boolean> }).processingBatches.set(id, false);

      await service.onApplicationBootstrap();
      await service.reapProcessingBatches('s1', 'taken over');
      await service.onModuleDestroy();

      expect(await stored()).toMatchObject({ status: BatchStatus.CANCELLED, ended: false });
    });
  });

  it('persists the sent item result before progress so a crash between writes never drops an already-sent recipient', async () => {
    engine.sendTextMessage
      .mockResolvedValueOnce({ id: 'wa-crash-0', timestamp: 100 })
      .mockResolvedValueOnce({ id: 'wa-crash-1', timestamp: 101 });

    const batch = await batchRepo.save(
      batchRepo.create({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        batchId: 'norm-split-crash',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [
          { chatId: 'a@c.us', type: 'text', content: { text: '1' } },
          { chatId: 'b@c.us', type: 'text', content: { text: '2' } },
        ],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 2, sent: 0, failed: 0, pending: 2, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    let enteredSecondWrite!: () => void;
    const atSecondWrite = new Promise<void>(resolve => (enteredSecondWrite = resolve));
    let releaseSecondWrite!: () => void;
    const secondWriteGate = new Promise<void>(resolve => (releaseSecondWrite = resolve));

    let checkpointWrites = 0;
    const realUpdate = batchRepo.update.bind(batchRepo);
    const realUpsert = resultRepo.upsert.bind(resultRepo);

    jest.spyOn(batchRepo, 'update').mockImplementation(async (criteria, partial) => {
      const isProgressCheckpoint =
        typeof criteria === 'object' &&
        criteria !== null &&
        (criteria as { status?: unknown }).status === BatchStatus.PROCESSING &&
        typeof partial === 'object' &&
        partial !== null &&
        'progress' in partial;
      if (isProgressCheckpoint) {
        checkpointWrites++;
        if (checkpointWrites === 2) {
          enteredSecondWrite();
          await secondWriteGate;
          throw new Error('simulated crash');
        }
      }
      return realUpdate(criteria, partial);
    });

    jest.spyOn(resultRepo, 'upsert').mockImplementation(async (entity, conflictPaths) => {
      checkpointWrites++;
      if (checkpointWrites === 2) {
        enteredSecondWrite();
        await secondWriteGate;
        throw new Error('simulated crash');
      }
      return realUpsert(entity, conflictPaths);
    });

    const run = runBatchSync(batch);
    await atSecondWrite;

    try {
      // Simulate a fresh process booting after the previous worker died between the two writes.
      const recoveredService = new BulkMessageService(
        batchRepo,
        new EngineRegistry(),
        { saveOutgoingMessage: jest.fn().mockResolvedValue(undefined) } as unknown as MessageService,
        {
          execute: jest.fn((_ev: string, data: unknown) => Promise.resolve({ continue: true, data })),
        } as unknown as HookManager,
        {
          handOver: (_: string, send: () => unknown) => send(),
          batchWaitMs: () => 0,
          assertSendAllowed: jest.fn().mockResolvedValue(undefined),
          assertOutsideQuietHours: jest.fn(),
          recordSendFailure: jest.fn(),
          recordSendSuccess: jest.fn(),
        } as unknown as SendPacingService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        resultRepo,
      );
      await recoveredService.onApplicationBootstrap();

      const status = await recoveredService.getBatchStatus('s1', 'norm-split-crash');
      expect(status.status).toBe(BatchStatus.FAILED);
      expect(status.results).toHaveLength(1);
      expect(status.results[0]).toMatchObject({
        chatId: 'a@c.us',
        status: BatchMessageStatus.SENT,
        messageId: 'wa-crash-0',
      });
      expect(status.progress.sent).toBeLessThanOrEqual(status.results.length);
    } finally {
      releaseSecondWrite();
      await run.catch(() => undefined);
    }
  });

  it('marks batch FAILED and strips inline media in failOrphanedBatch even when flushing unpersisted results throws, without advancing progress', async () => {
    engine.sendTextMessage.mockResolvedValueOnce({ id: 'wa-0', timestamp: 100 });
    engine.sendImageMessage.mockResolvedValueOnce({ id: 'wa-img-1', timestamp: 101 });

    const batch = await batchRepo.save(
      batchRepo.create({
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        batchId: 'norm-flush-still-fails',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [
          { chatId: 'a@c.us', type: 'text', content: { text: '1' } },
          { chatId: 'b@c.us', type: 'image', content: { image: { base64: 'QUJD', mimetype: 'image/png' } } },
        ],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 2, sent: 0, failed: 0, pending: 2, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    const realUpsert = resultRepo.upsert.bind(resultRepo);
    jest.spyOn(resultRepo, 'upsert').mockImplementation((entity, conflictPaths) => {
      const row = entity as { itemIndex?: number };
      if (row.itemIndex === 1) {
        return Promise.reject(new Error('child table write rejected'));
      }
      return realUpsert(entity, conflictPaths);
    });

    await expect(runBatchSync(batch)).rejects.toThrow('child table write rejected');

    const rawParent = await batchRepo.findOneByOrFail({ id: batch.id });
    expect(rawParent.status).toBe(BatchStatus.FAILED);
    expect(rawParent.completedAt).toBeTruthy();
    expect((rawParent.messages[1].content as { image?: { base64?: string } }).image?.base64).toBeUndefined();
    expect(rawParent.progress).toEqual({ total: 2, sent: 1, failed: 0, pending: 1, cancelled: 0 });
    expect(rawParent.currentIndex).toBe(1);
    expect(await resultRepo.countBy({ batchDbId: batch.id })).toBe(1);
  });

  it('clamps messageId to 255 code points and strips NUL bytes when persisting normalized result rows', async () => {
    const oversizedAscii = `true_${'1'.repeat(250)}@c.us_3EB01234567890`;
    const surrogateAtBoundary = `${'a'.repeat(254)}\u{1F600}tail`;
    const withNul = 'wa-\u0000id';
    engine.sendTextMessage
      .mockResolvedValueOnce({ id: oversizedAscii, timestamp: 100 })
      .mockResolvedValueOnce({ id: surrogateAtBoundary, timestamp: 101 })
      .mockResolvedValueOnce({ id: withNul, timestamp: 102 });

    const batch = await batchRepo.save(
      batchRepo.create({
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        batchId: 'norm-long-msgid',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [
          { chatId: 'a@c.us', type: 'text', content: { text: '1' } },
          { chatId: 'b@c.us', type: 'text', content: { text: '2' } },
          { chatId: 'c@c.us', type: 'text', content: { text: '3' } },
        ],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 3, sent: 0, failed: 0, pending: 3, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    await runBatchSync(batch);

    const rows = await resultRepo.find({ where: { batchDbId: batch.id }, order: { itemIndex: 'ASC' } });
    expect(rows).toHaveLength(3);
    expect(rows[0].messageId).toBe(oversizedAscii.slice(0, 255));
    expect(Array.from(rows[0].messageId!).length).toBe(255);
    expect(rows[1].messageId).toBe(`${'a'.repeat(254)}\u{1F600}`);
    expect(Array.from(rows[1].messageId!).length).toBe(255);
    expect(rows[2].messageId).toBe('wa-id');
  });

  it('strips inline media payload from each batch item immediately once processed while tracking committedLength', async () => {
    const batch = await batchRepo.save(
      batchRepo.create({
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        batchId: 'strip-per-item',
        sessionId: 's1',
        status: BatchStatus.PENDING,
        messages: [
          { chatId: 'a@c.us', type: 'image', content: { image: { base64: 'AAAA', mimetype: 'image/png' } } },
          { chatId: 'b@c.us', type: 'image', content: { image: { base64: 'BBBB', mimetype: 'image/png' } } },
        ],
        options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
        progress: { total: 2, sent: 0, failed: 0, pending: 2, cancelled: 0 },
        results: [],
        currentIndex: 0,
      }),
    );

    let liveBatch: MessageBatch | null = null;
    const origFindOne = batchRepo.findOne.bind(batchRepo);
    const findOneSpy = jest.spyOn(batchRepo, 'findOne').mockImplementation(async opts => {
      const found = await origFindOne(opts);
      if (found && !liveBatch) liveBatch = found;
      return found;
    });

    let seenSecondDuringFirst: string | undefined;
    let seenFirstDuringSecond: string | undefined;
    engine.sendImageMessage
      .mockImplementationOnce(() => {
        seenSecondDuringFirst = (liveBatch?.messages[1]?.content as { image?: { base64?: string } })?.image?.base64;
        return Promise.resolve({ id: 'wa-1', timestamp: 100 });
      })
      .mockImplementationOnce(() => {
        seenFirstDuringSecond = (liveBatch?.messages[0]?.content as { image?: { base64?: string } })?.image?.base64;
        return Promise.resolve({ id: 'wa-2', timestamp: 101 });
      });

    try {
      await runBatchSync(batch);
    } finally {
      findOneSpy.mockRestore();
    }
    expect(seenSecondDuringFirst).toBe('BBBB');
    expect(seenFirstDuringSecond).toBeUndefined();
    expect((liveBatch!.messages[1].content as { image?: { base64?: string } }).image?.base64).toBeUndefined();
  });
});
