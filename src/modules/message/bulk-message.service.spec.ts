import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In, Not } from 'typeorm';
import {
  BulkMessageService,
  resolveFinalBatchStatus,
  sanitizeBatchError,
  resolveMaxConcurrentBatches,
} from './bulk-message.service';
import { MessageBatch, BatchStatus, BatchMessageStatus, BatchMessageResult } from './entities/message-batch.entity';
import { SendBulkMessageDto } from './dto/bulk-message.dto';
import { EngineRegistry } from '../../engine/engine-registry.service';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { MessageService } from './message.service';
import { SendPacingService, SEND_PACING_LIMITED } from './send-pacing.service';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { HookManager } from '../../core/hooks';
import { EventsGateway } from '../events/events.gateway';
import { SsrfBlockedError } from '../../common/security/ssrf-guard';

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
  let repo: { find: jest.Mock; save: jest.Mock; update: jest.Mock };

  beforeEach(async () => {
    repo = {
      find: jest.fn().mockResolvedValue([]),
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
            assertSendAllowed: jest.fn().mockResolvedValue(undefined),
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
        { provide: EventsGateway, useValue: { emitMessagePersisted: jest.fn() } },
      ],
    }).compile();
    service = module.get<BulkMessageService>(BulkMessageService);
  });

  it('resumes an orphaned PROCESSING batch on startup: flips it back to PENDING for the durable queue', async () => {
    const batch = {
      id: 'b1',
      batchId: 'batch_1',
      sessionId: 's1',
      status: BatchStatus.PROCESSING,
      messages: [],
      progress: { total: 0, sent: 0, failed: 0, pending: 0, cancelled: 0 },
      currentIndex: 0,
    } as unknown as MessageBatch;
    repo.find.mockResolvedValue([batch]);

    await service.onApplicationBootstrap();

    expect(repo.find).toHaveBeenCalledWith({
      where: [{ status: BatchStatus.PROCESSING }, { status: BatchStatus.PENDING }],
      order: { createdAt: 'ASC' },
    });
    // No engine is registered in this module, so the batch parks as PENDING (the
    // scheduler resume scan drives it once the engine exists) — never FAILED.
    expect(repo.update).toHaveBeenCalledWith(
      { id: 'b1', status: BatchStatus.PROCESSING },
      { status: BatchStatus.PENDING, claimToken: null, claimedAt: null },
    );
    expect(batch.status).toBe(BatchStatus.PENDING);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('does nothing when there are no orphaned batches', async () => {
    repo.find.mockResolvedValue([]);
    await service.onApplicationBootstrap();
    expect(repo.save).not.toHaveBeenCalled();
  });

  /**
   * The takeover path's reconcile: adopting a session from a lapsed node resumes THAT
   * session's stuck batches through the durable queue (already-sent recipients are
   * skipped from their persisted results/rows), scoped strictly to the one session.
   * Media payloads are KEPT — a resumed batch still needs them to send.
   */
  it('reapProcessingBatches resumes only the given session’s PROCESSING batches', async () => {
    const mine = {
      id: 'b1',
      sessionId: 'sess-a',
      status: BatchStatus.PROCESSING,
      messages: [{ content: { image: { base64: 'x'.repeat(64) } } }],
    } as unknown as MessageBatch;
    repo.find.mockResolvedValue([mine]);

    const reaped = await service.reapProcessingBatches('sess-a', 'session adopted from a lapsed node');

    expect(repo.find).toHaveBeenCalledWith({ where: { status: BatchStatus.PROCESSING, sessionId: 'sess-a' } });
    expect(reaped).toBe(1);
    expect(mine.status).toBe(BatchStatus.PENDING);
    expect(repo.save).not.toHaveBeenCalled();
    expect(JSON.stringify(mine.messages)).toContain('x'.repeat(64));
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
              assertSendAllowed: jest.fn().mockResolvedValue(undefined),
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
          { provide: EventsGateway, useValue: { emitMessagePersisted: jest.fn() } },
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

      expect(peers.status).toBe(BatchStatus.PROCESSING);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('still resumes a batch whose session this node may claim', async () => {
      const mine = { id: 'b2', sessionId: 'my-session', status: BatchStatus.PROCESSING } as MessageBatch;
      repo.find.mockResolvedValue([mine]);

      await (await withOwnership(['my-session'])).onApplicationBootstrap();

      expect(mine.status).toBe(BatchStatus.PENDING);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('resumes only its own when both are present', async () => {
      const mine = { id: 'b2', sessionId: 'my-session', status: BatchStatus.PROCESSING } as MessageBatch;
      const peers = { id: 'b1', sessionId: 'peer-session', status: BatchStatus.PROCESSING } as MessageBatch;
      repo.find.mockResolvedValue([mine, peers]);

      await (await withOwnership(['my-session'])).onApplicationBootstrap();

      expect(mine.status).toBe(BatchStatus.PENDING);
      expect(peers.status).toBe(BatchStatus.PROCESSING);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('keeps owned PENDING batches queued for resume (died while queued), leaves peer PENDING alone', async () => {
      const mine = {
        id: 'b3',
        sessionId: 'my-session',
        status: BatchStatus.PENDING,
        messages: [],
      } as unknown as MessageBatch;
      const peers = {
        id: 'b4',
        sessionId: 'peer-session',
        status: BatchStatus.PENDING,
        messages: [],
      } as unknown as MessageBatch;
      repo.find.mockResolvedValue([mine, peers]);

      await (await withOwnership(['my-session'])).onApplicationBootstrap();

      // Owned PENDING stays PENDING (parked until its engine exists, then the resume
      // scan drives it); the peer's batch is untouched either way.
      expect(mine.status).toBe(BatchStatus.PENDING);
      expect(peers.status).toBe(BatchStatus.PENDING);
      expect(repo.save).not.toHaveBeenCalled();
    });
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

  it('passes through an ordinary error message, classified under its stable code', () => {
    expect(sanitizeBatchError(new Error('something odd'))).toEqual({
      code: 'SEND_FAILED',
      message: 'something odd',
    });
    // A session that is not active is a connection-class (transient) failure now.
    expect(sanitizeBatchError(new Error('Session is not active'))).toEqual({
      code: 'CONNECTION_LOST',
      message: 'Session is not active',
    });
  });

  it('keeps the pacing code, so a policy 429 is distinguishable from an engine refusal', () => {
    const refusal = new HttpException(
      { statusCode: 429, message: 'Daily send allowance of 20 reached', code: 'SEND_PACING_LIMITED' },
      429,
    );
    const result = sanitizeBatchError(refusal);
    expect(result).toEqual({ code: 'SEND_PACING_LIMITED', message: 'Daily send allowance of 20 reached' });
  });
});

describe('BulkMessageService.processBatch', () => {
  let service: BulkMessageService;
  let repo: { findOne: jest.Mock; save: jest.Mock; update: jest.Mock };
  let messageService: {
    saveOutgoingMessage: jest.Mock;
    persistSentState: jest.Mock;
    saveFailedMessage: jest.Mock;
    emitTypingPresence: jest.Mock;
  };
  let engine: {
    sendTextMessage: jest.Mock;
    sendImageMessage?: jest.Mock;
    sendVideoMessage?: jest.Mock;
    sendAudioMessage?: jest.Mock;
  };
  let engines: EngineRegistry;
  let hookManager: { execute: jest.Mock };
  let pacing: { assertSendAllowed: jest.Mock; recordSendFailure: jest.Mock; recordSendSuccess: jest.Mock };
  let events: { emitMessagePersisted: jest.Mock };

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
    engine = { sendTextMessage: jest.fn().mockResolvedValue({ id: 'wa1', timestamp: 111 }) };
    engines = new EngineRegistry();
    engines.set('s1', engine as unknown as IWhatsAppEngine);
    messageService = {
      // saveOutgoingMessage returns the stored pending row the send path later transitions.
      saveOutgoingMessage: jest.fn().mockResolvedValue({
        id: 'pending-row',
        sessionId: 's1',
        chatId: 'c0@c.us',
        type: 'text',
        status: 'pending',
      }),
      persistSentState: jest.fn().mockResolvedValue({ messageId: 'wa1', timestamp: 111 }),
      saveFailedMessage: jest.fn().mockResolvedValue(undefined),
      emitTypingPresence: jest.fn().mockResolvedValue(undefined),
    };
    hookManager = {
      execute: jest.fn().mockImplementation((_e: string, data: unknown) => Promise.resolve({ continue: true, data })),
    };
    pacing = {
      assertSendAllowed: jest.fn().mockResolvedValue(undefined),
      recordSendFailure: jest.fn(),
      recordSendSuccess: jest.fn(),
    };
    events = { emitMessagePersisted: jest.fn() };
    repo = {
      findOne: jest.fn(),
      save: jest.fn().mockImplementation(b => Promise.resolve(b)),
      // Guarded status writes: default to "the row matched" (1 affected), as when no cancel committed.
      update: jest.fn().mockResolvedValue({ affected: 1 }),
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
        { provide: EventsGateway, useValue: events },
      ],
    }).compile();
    service = module.get<BulkMessageService>(BulkMessageService);
    // Lantai anti-ban 10 detik: jangan tidur sungguhan di test.
    jest.spyOn(service as never, 'sleep').mockResolvedValue(undefined as never);
  });

  const runProcessBatch = (): Promise<void> =>
    (service as unknown as { processBatch: (id: string) => Promise<void> }).processBatch('b1');

  const inFlightMarkers = (): Map<string, boolean> =>
    (service as unknown as { processingBatches: Map<string, boolean> }).processingBatches;

  it('rejects a new batch (before persisting) when the concurrent in-flight cap is reached', async () => {
    const prev = process.env.BULK_MAX_CONCURRENT_BATCHES;
    process.env.BULK_MAX_CONCURRENT_BATCHES = '2';
    try {
      repo.findOne.mockResolvedValue(null); // batchId not taken
      (service as unknown as { inFlightBatches: number }).inFlightBatches = 2; // at cap
      const dto = { messages: [{ chatId: 'c@c.us', type: 'text', content: { text: 'hi' } }] };
      await expect(service.createBatch('s1', dto as never)).rejects.toThrow(/too many bulk batches/i);
      expect(repo.save).not.toHaveBeenCalled(); // rejected before a PENDING row is written
    } finally {
      if (prev === undefined) delete process.env.BULK_MAX_CONCURRENT_BATCHES;
      else process.env.BULK_MAX_CONCURRENT_BATCHES = prev;
    }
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

  it('persists every sent message as PENDING, then transitions it to SENT (chat history / stats)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));

    await runProcessBatch();

    // Persisted BEFORE the engine call as PENDING (no status override → saveOutgoingMessage defaults).
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ chatId: 'c0@c.us', type: 'text', body: 'hi' }),
    );
    // The post-send transition reuses the single-send funnel with the stored row + engine result.
    expect(messageService.persistSentState).toHaveBeenCalledWith(expect.objectContaining({ id: 'pending-row' }), {
      id: 'wa1',
      timestamp: 111,
    });
    expect(messageService.saveFailedMessage).not.toHaveBeenCalled();
  });

  it('persists the ENTIRE batch as PENDING up front, before any send (100 items show as 100 pending rows)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(3));

    await runProcessBatch();

    // All three rows are stored before the first engine call; the pre-pass runs before the send loop.
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledTimes(3);
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(3);
    // Each stored row is pushed over the socket so the dashboard refreshes live as the batch lands.
    expect(events.emitMessagePersisted).toHaveBeenCalledTimes(3);
    // And each row transitions SENT after its own send completes.
    expect(messageService.persistSentState).toHaveBeenCalledTimes(3);
  });

  it('runs the message:sending gate for each bulk message (bulk no longer bypasses moderation)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));

    await runProcessBatch();

    expect(hookManager.execute).toHaveBeenCalledWith(
      'message:sending',
      expect.objectContaining({ type: 'text', sessionId: 's1' }),
      expect.objectContaining({ source: 'BulkMessageService' }),
    );
    expect(engine.sendTextMessage).toHaveBeenCalledWith('c0@c.us', 'hi');
  });

  it('fails just the plugin-blocked message (row FAILED, engine never called for it)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    hookManager.execute.mockResolvedValueOnce({ continue: false, data: {} }); // block message 0

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    // The pre-persisted pending row lands FAILED so history shows the block decided against it.
    expect(messageService.saveFailedMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'pending-row' }),
      expect.objectContaining({ code: 'SEND_FAILED' }),
    );
  });

  it('fires message:failed when a bulk send fails (bulk failures were previously invisible to plugins)', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    engine.sendTextMessage.mockRejectedValueOnce(new Error('boom'));

    await runProcessBatch();

    expect(hookManager.execute).toHaveBeenCalledWith(
      'message:failed',
      expect.objectContaining({ type: 'text', error: 'boom' }),
      expect.objectContaining({ source: 'BulkMessageService' }),
    );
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

  it('lands an engine-refused item on FAILED via the pending row, so history shows the outcome', async () => {
    repo.findOne.mockResolvedValue(makeBatch(1));
    engine.sendTextMessage.mockRejectedValueOnce(new Error('boom'));

    await runProcessBatch();

    // The PENDING row persisted before the send is the one marked FAILED (single-send funnel).
    expect(messageService.saveFailedMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'pending-row' }),
      expect.objectContaining({ code: 'SEND_FAILED' }),
    );
    expect(messageService.persistSentState).not.toHaveBeenCalled();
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
    // ...but the pre-persisted row still lands FAILED, so history shows the policy refusal happened.
    expect(messageService.saveFailedMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'pending-row' }),
      expect.objectContaining({ code: 'SEND_PACING_LIMITED' }),
    );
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
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith('s1', expect.objectContaining({ type: 'voice' }));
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
    // the last guarded UPDATE (start transition and cadence writes carry no messages payload).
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
    const batch = makeBatch(3);
    // Pickup reads the batch; the post-checkpoint re-read sees the committed CANCELLED.
    repo.findOne.mockResolvedValueOnce(batch).mockResolvedValue({ status: BatchStatus.CANCELLED });
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // driver claim → PROCESSING
      .mockResolvedValueOnce({ affected: 0 }) // per-recipient checkpoint at i=0 loses to the committed CANCELLED
      .mockResolvedValue({ affected: 1 });

    await runProcessBatch();

    // Only the first message (before the guarded cadence write saw the cancel) was sent.
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    // The two messages the loop never reached leave behind their pending rows — landed on FAILED so
    // history shows them as never-attempted instead of stuck pending.
    expect(messageService.saveFailedMessage).toHaveBeenCalledTimes(2);
    // The terminal write persists CANCELLED with reconciled counters — never a PROCESSING rewrite.
    const savedBatch = (repo.save.mock.calls as [MessageBatch][]).at(-1)![0];
    expect(savedBatch.status).toBe(BatchStatus.CANCELLED);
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

  it('sends nothing when a cancel commits between pickup and the guarded start transition', async () => {
    repo.findOne.mockResolvedValue(makeBatch(3));
    repo.update.mockResolvedValueOnce({ affected: 0 }); // CANCELLED won the race to the first write

    await runProcessBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenCalledTimes(1); // the guarded driver claim only
    expect(repo.update).toHaveBeenCalledWith(
      expect.arrayContaining([{ id: 'b1', status: BatchStatus.PENDING }]),
      expect.objectContaining({ status: BatchStatus.PROCESSING }),
    );
    const claimPartial = (repo.update.mock.calls as Array<[unknown, { claimToken?: unknown }]>)[0][1];
    expect(typeof claimPartial.claimToken).toBe('string');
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
    // Their pending rows are landed on FAILED (never-attempted → not stuck as pending forever).
    expect(messageService.saveFailedMessage).toHaveBeenCalledTimes(2);
    const savedBatch = (repo.save.mock.calls as [MessageBatch][]).at(-1)![0];
    expect(savedBatch.status).toBe(BatchStatus.CANCELLED);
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
      .mockResolvedValueOnce({ status: BatchStatus.PROCESSING }); // pre-final re-read — cancel not visible yet
    repo.update
      .mockResolvedValueOnce({ affected: 1 }) // start transition → PROCESSING
      .mockResolvedValueOnce({ affected: 1 }) // cadence write (i=0, also the last item)
      .mockResolvedValueOnce({ affected: 0 }); // final write loses the race to a committed CANCELLED

    await runProcessBatch();

    expect(batch.status).toBe(BatchStatus.CANCELLED); // terminal state follows the DB, not the runner
    expect(repo.save).not.toHaveBeenCalled(); // no unguarded terminal write happened
    const finalCriteria = (repo.update.mock.calls as Array<[unknown, unknown]>).at(-1)![0];
    expect(finalCriteria).toEqual({ id: 'b1', status: Not(BatchStatus.CANCELLED) });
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
            assertSendAllowed: jest.fn().mockResolvedValue(undefined),
            recordSendFailure: jest.fn(),
            recordSendSuccess: jest.fn(),
          },
        },
        { provide: HookManager, useValue: { execute: jest.fn() } },
        { provide: EventsGateway, useValue: { emitMessagePersisted: jest.fn() } },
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
    // The write is guarded to the non-terminal statuses inside the UPDATE itself.
    expect(repo.update).toHaveBeenCalledWith(
      { id: 'b1', status: In([BatchStatus.PENDING, BatchStatus.PROCESSING, BatchStatus.SCHEDULED]) },
      expect.objectContaining({ status: BatchStatus.CANCELLED }),
    );
  });

  it('rejects when the batch turns terminal between the read and the guarded write (no relabelling)', async () => {
    repo.findOne
      .mockResolvedValueOnce(batchWithStatus(BatchStatus.PROCESSING)) // upfront read — still running
      .mockResolvedValueOnce({ status: BatchStatus.COMPLETED }); // re-read after the write matched nothing
    repo.update.mockResolvedValueOnce({ affected: 0 }); // the batch completed in between

    await expect(service.cancelBatch('s1', 'bx')).rejects.toThrow(/already completed/i);
  });
});

describe('BulkMessageService.createBatch base64 media cap', () => {
  let service: BulkMessageService;
  let repo: { findOne: jest.Mock; save: jest.Mock; create: jest.Mock; update: jest.Mock };
  let engines: EngineRegistry;
  let messageService: { saveOutgoingMessage: jest.Mock; emitTypingPresence: jest.Mock };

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
    messageService = {
      saveOutgoingMessage: jest.fn().mockResolvedValue(undefined),
      emitTypingPresence: jest.fn().mockResolvedValue(undefined),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BulkMessageService,
        { provide: getRepositoryToken(MessageBatch, 'data'), useValue: repo },
        { provide: EngineRegistry, useValue: engines },
        { provide: MessageService, useValue: messageService },
        {
          provide: SendPacingService,
          useValue: {
            assertSendAllowed: jest.fn().mockResolvedValue(undefined),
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
        { provide: EventsGateway, useValue: { emitMessagePersisted: jest.fn() } },
      ],
    }).compile();
    service = module.get<BulkMessageService>(BulkMessageService);
    // Lantai anti-ban 10 detik: jangan tidur sungguhan di test.
    jest.spyOn(service as never, 'sleep').mockResolvedValue(undefined as never);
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
      messages: [{ chatId: 'c0@c.us', type: 'text' as const, content: { text: { body: 'hi' } } }],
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
      messages: [{ chatId: 'c0@c.us', type: 'text' as const, content: { text: { body: 'hi' } } }],
    } as unknown as SendBulkMessageDto;

    await expect(service.createBatch('s1', dto)).rejects.toThrow('database unavailable');

    expect((service as unknown as { inFlightBatches: number }).inFlightBatches).toBe(0);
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
        messages: [{ chatId: 'c0@c.us', type: 'text', content: { text: { body: 'hi' } } }],
        batchId: 'dup',
      } as unknown as SendBulkMessageDto),
    ).resolves.toBeDefined();

    expect(repo.findOne).toHaveBeenCalledWith({ where: { batchId: 'dup', sessionId: 's2' } });
  });

  it('keeps exact duplicate entries (one row = one send, order preserved)', async () => {
    const dto = {
      messages: [
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'first' } },
        { chatId: 'b@c.us', type: 'text' as const, content: { text: 'second' } },
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'first' } }, // exact repeat — still its own send
      ],
    } as unknown as SendBulkMessageDto;

    const batch = await service.createBatch('s1', dto);

    expect(batch.messages.map(m => m.chatId)).toEqual(['a@c.us', 'b@c.us', 'a@c.us']);
    expect(batch.progress.total).toBe(3);
    expect(batch.progress.pending).toBe(3);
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

  it('runs the engine for every entry, exact repeats included, across the full create→process path', async () => {
    const engine = { sendTextMessage: jest.fn().mockResolvedValue({ id: 'wa', timestamp: 1 }) };
    engines.set('s1', engine as unknown as IWhatsAppEngine);
    const dto = {
      messages: [
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'first' } },
        { chatId: 'b@c.us', type: 'text' as const, content: { text: 'second' } },
        { chatId: 'a@c.us', type: 'text' as const, content: { text: 'first' } }, // exact repeat — sent again
      ],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
    } as unknown as SendBulkMessageDto;

    const batch = await service.createBatch('s1', dto);
    // createBatch's own fire-and-forget processBatch saw no persisted row (findOne → undefined);
    // drive the processing explicitly with the created batch now "in the DB".
    repo.findOne.mockResolvedValue(batch);
    await (service as unknown as { processBatch: (id: string) => Promise<void> }).processBatch(batch.id);

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(3);
    expect(engine.sendTextMessage).toHaveBeenNthCalledWith(1, 'a@c.us', 'first');
    expect(engine.sendTextMessage).toHaveBeenNthCalledWith(2, 'b@c.us', 'second');
    expect(engine.sendTextMessage).toHaveBeenNthCalledWith(3, 'a@c.us', 'first');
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
    await (service as unknown as { processBatch: (id: string) => Promise<void> }).processBatch(batch.id);

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(engine.sendTextMessage).toHaveBeenCalledWith('a@c.us', 'part 1');
    expect(engine.sendImageMessage).toHaveBeenCalledTimes(1);
    expect(batch.progress.sent).toBe(2);
    expect(batch.results).toHaveLength(2);
  });
});

describe('BulkMessageService scheduled sends (Fonnte parity)', () => {
  let service: BulkMessageService;
  let repo: { findOne: jest.Mock; find: jest.Mock; save: jest.Mock; create: jest.Mock; update: jest.Mock };
  let engines: EngineRegistry;
  let engine: {
    sendTextMessage: jest.Mock;
    sendPollMessage: jest.Mock;
    sendDocumentMessage: jest.Mock;
  };
  let messageService: {
    saveOutgoingMessage: jest.Mock;
    persistSentState: jest.Mock;
    saveFailedMessage: jest.Mock;
    emitTypingPresence: jest.Mock;
  };

  const textDto = (options?: Record<string, unknown>): SendBulkMessageDto =>
    ({
      messages: [{ chatId: 'c0@c.us', type: 'text', content: { text: 'hi' } }],
      options,
    }) as unknown as SendBulkMessageDto;

  beforeEach(async () => {
    repo = {
      findOne: jest.fn().mockResolvedValue(undefined),
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockImplementation(b => Promise.resolve(b)),
      create: jest.fn().mockImplementation((b: MessageBatch) => Object.assign({ id: 'b1' }, b)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    engine = {
      sendTextMessage: jest.fn().mockResolvedValue({ id: 'wa1', timestamp: 111 }),
      sendPollMessage: jest.fn().mockResolvedValue({ id: 'wa-poll', timestamp: 112 }),
      sendDocumentMessage: jest.fn().mockResolvedValue({ id: 'wa-doc', timestamp: 113 }),
    };
    engines = new EngineRegistry();
    engines.set('s1', engine as unknown as IWhatsAppEngine);
    messageService = {
      saveOutgoingMessage: jest.fn().mockResolvedValue({ id: 'pending-row', sessionId: 's1' }),
      persistSentState: jest.fn().mockResolvedValue({ messageId: 'wa1', timestamp: 111 }),
      saveFailedMessage: jest.fn().mockResolvedValue(undefined),
      emitTypingPresence: jest.fn().mockResolvedValue(undefined),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BulkMessageService,
        { provide: getRepositoryToken(MessageBatch, 'data'), useValue: repo },
        { provide: EngineRegistry, useValue: engines },
        { provide: MessageService, useValue: messageService },
        {
          provide: SendPacingService,
          useValue: {
            assertSendAllowed: jest.fn().mockResolvedValue(undefined),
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
        { provide: EventsGateway, useValue: { emitMessagePersisted: jest.fn() } },
      ],
    }).compile();
    service = module.get<BulkMessageService>(BulkMessageService);
    // Lantai anti-ban 10 detik: jangan tidur sungguhan di test.
    jest.spyOn(service as never, 'sleep').mockResolvedValue(undefined as never);
  });

  const runProcessBatch = (id = 'b1'): Promise<void> =>
    (service as unknown as { processBatch: (batchId: string) => Promise<void> }).processBatch(id);

  it('a future scheduleAt parks the batch as SCHEDULED and sends nothing yet', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const batch = await service.createBatch('s1', textDto({ scheduleAt: future, scheduleWindowMinutes: 30 }));

    expect(batch.status).toBe(BatchStatus.SCHEDULED);
    expect(batch.scheduleAt?.toISOString()).toBe(future);
    expect(batch.scheduleWindowMinutes).toBe(30);
    expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ status: BatchStatus.SCHEDULED }));
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
  });

  it('a scheduled batch is accepted even when the session engine is not started', async () => {
    engines.delete('s1');
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const batch = await service.createBatch('s1', textDto({ scheduleAt: future }));
    expect(batch.status).toBe(BatchStatus.SCHEDULED);
  });

  it('a past scheduleAt keeps the immediate behaviour (engine required)', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const batch = await service.createBatch('s1', textDto({ scheduleAt: past }));
    expect(batch.status).toBe(BatchStatus.PENDING);
    expect(batch.scheduleAt).toBeNull();
  });

  it('an unparseable scheduleAt is a 400, never silently "now"', async () => {
    await expect(service.createBatch('s1', textDto({ scheduleAt: 'tomorrow-ish' }))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('reschedule moves a scheduled batch and rejects other statuses with 409', async () => {
    const scheduled = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.SCHEDULED,
      scheduleAt: new Date(Date.now() + 60_000),
    } as unknown as MessageBatch;
    repo.findOne.mockResolvedValue(scheduled);
    const next = new Date(Date.now() + 7_200_000).toISOString();

    const moved = await service.rescheduleBatch('s1', 'bx', next);
    expect(moved.scheduleAt?.toISOString()).toBe(next);
    expect(repo.update).toHaveBeenCalledWith(
      { id: 'b1', status: BatchStatus.SCHEDULED },
      { scheduleAt: new Date(next) },
    );

    scheduled.status = BatchStatus.PROCESSING;
    await expect(service.rescheduleBatch('s1', 'bx', next)).rejects.toBeInstanceOf(ConflictException);
  });

  it('reschedule of an unknown batch is a 404', async () => {
    repo.findOne.mockResolvedValue(undefined);
    await expect(service.rescheduleBatch('s1', 'nope', new Date().toISOString())).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('cancelling a scheduled batch lands CANCELLED so the scheduler can never start it', async () => {
    const scheduled = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.SCHEDULED,
      messages: [{ chatId: 'c0@c.us', type: 'text', content: { text: 'hi' } }],
      progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
    } as unknown as MessageBatch;
    repo.findOne.mockResolvedValue(scheduled);

    const cancelled = await service.cancelBatch('s1', 'bx');

    expect(cancelled.status).toBe(BatchStatus.CANCELLED);
    expect(repo.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: In([BatchStatus.PENDING, BatchStatus.PROCESSING, BatchStatus.SCHEDULED]) }),
      expect.anything(),
    );
  });

  it('startDueScheduledBatches claims a due batch and processes it', async () => {
    const due = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.SCHEDULED,
      scheduleAt: new Date(Date.now() - 1000),
      scheduleWindowMinutes: 0,
      currentIndex: 0,
      messages: [{ chatId: 'c0@c.us', type: 'text', content: { text: 'hi' } }],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
      results: [],
    } as unknown as MessageBatch;
    repo.find.mockResolvedValue([due]);
    repo.findOne.mockResolvedValue(due);

    const started = await service.startDueScheduledBatches(new Date());

    expect(started).toBe(1);
    expect(repo.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'b1', status: BatchStatus.SCHEDULED }), {
      status: BatchStatus.PENDING,
    });
    // Processing runs through the session queue (fire-and-forget); wait for the send to land.
    for (let i = 0; i < 100 && engine.sendTextMessage.mock.calls.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('startDueScheduledBatches skips a batch whose claim lost the race (cancelled/rescheduled)', async () => {
    const due = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.SCHEDULED,
      scheduleAt: new Date(Date.now() - 1000),
    } as unknown as MessageBatch;
    repo.find.mockResolvedValue([due]);
    repo.update.mockResolvedValue({ affected: 0 }); // a cancel/reschedule committed first

    const started = await service.startDueScheduledBatches(new Date());

    expect(started).toBe(0);
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
  });

  it('listBatches filters by status and clamps the limit', async () => {
    repo.find.mockResolvedValue([]);
    await service.listBatches('s1', { status: BatchStatus.SCHEDULED, limit: 9999, offset: -3 });
    expect(repo.find).toHaveBeenCalledWith({
      where: { sessionId: 's1', status: BatchStatus.SCHEDULED },
      order: { createdAt: 'DESC' },
      take: 200,
      skip: 0,
    });
  });

  it('sends a poll item via sendPollMessage with variables substituted', async () => {
    const batch = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.PENDING,
      currentIndex: 0,
      messages: [
        {
          chatId: 'c0@c.us',
          type: 'poll',
          content: { poll: { name: 'Pilih untuk {name}', choices: ['Ya {var1}', 'Tidak'], multipleSelect: true } },
          variables: { name: 'Budi', var1: 'sekarang' },
        },
      ],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
      results: [],
    } as unknown as MessageBatch;
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendPollMessage).toHaveBeenCalledWith('c0@c.us', {
      name: 'Pilih untuk Budi',
      options: ['Ya sekarang', 'Tidak'],
      allowMultipleAnswers: true,
    });
    expect(batch.progress.sent).toBe(1);
    // History row carries the poll question, like the single-send poll path.
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ type: 'poll', body: '📊 Pilih untuk Budi' }),
    );
  });

  it('sends a buttons item via sendButtonsMessage with variables substituted in body/footer/labels', async () => {
    const batch = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.PENDING,
      currentIndex: 0,
      messages: [
        {
          chatId: 'c0@c.us',
          type: 'buttons',
          content: {
            buttons: {
              body: 'Halo {{name}}, paket {{var1}} siap. Lanjut?',
              footer: '— {{var2}}',
              buttons: [
                { id: 'yes', text: 'Ya {{name}}' },
                { id: 'no', text: 'Tidak' },
              ],
            },
          },
          variables: { name: 'Budi', var1: 'A', var2: 'Tim' },
        },
      ],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
      results: [],
    } as unknown as MessageBatch;
    repo.findOne.mockResolvedValue(batch);
    (engine as unknown as { sendButtonsMessage: jest.Mock }).sendButtonsMessage = jest
      .fn()
      .mockResolvedValue({ id: 'wa-b', timestamp: 1 });

    await runProcessBatch();

    expect((engine as unknown as { sendButtonsMessage: jest.Mock }).sendButtonsMessage).toHaveBeenCalledWith(
      'c0@c.us',
      {
        body: 'Halo Budi, paket A siap. Lanjut?',
        footer: '— Tim',
        buttons: [
          { id: 'yes', text: 'Ya Budi' },
          { id: 'no', text: 'Tidak' },
        ],
      },
    );
    expect(batch.progress.sent).toBe(1);
    expect(messageService.saveOutgoingMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ type: 'buttons', body: 'Halo Budi, paket A siap. Lanjut?' }),
    );
  });

  it('renders a PDF document item in memory (ImakePDF) with variables substituted', async () => {
    const batch = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.PENDING,
      currentIndex: 0,
      messages: [
        {
          chatId: 'c0@c.us',
          type: 'document',
          content: { pdf: { text: 'Invoice untuk {name}: Rp{var1}' } },
          variables: { name: 'Budi', var1: '150000' },
        },
      ],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
      results: [],
    } as unknown as MessageBatch;
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(engine.sendDocumentMessage).toHaveBeenCalledTimes(1);
    const sent = (engine.sendDocumentMessage.mock.calls as unknown as Array<[string, unknown]>)[0][1] as {
      mimetype: string;
      data: string;
      filename: string;
    };
    expect(sent.mimetype).toBe('application/pdf');
    expect(sent.filename).toBe('document.pdf');
    expect(Buffer.from(sent.data, 'base64').subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(batch.progress.sent).toBe(1);
  });

  it('typing is ALWAYS on: emits presence before sends even when stored simulateTyping is false, never for polls', async () => {
    const batch = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.PENDING,
      currentIndex: 0,
      messages: [
        { chatId: 'c0@c.us', type: 'text', content: { text: 'x'.repeat(40) } },
        { chatId: 'c1@c.us', type: 'poll', content: { poll: { name: 'Q?', choices: ['a', 'b'] } } },
        { chatId: 'c2@c.us', type: 'image', content: { image: { url: 'https://example.com/a.jpg' }, caption: 'cap' } },
        { chatId: 'c3@c.us', type: 'image', content: { image: { url: 'https://example.com/b.jpg' } } },
      ],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false, simulateTyping: false },
      progress: { total: 4, sent: 0, failed: 0, pending: 4, cancelled: 0 },
      results: [],
    } as unknown as MessageBatch;
    repo.findOne.mockResolvedValue(batch);
    (engine as unknown as { sendImageMessage: jest.Mock }).sendImageMessage = jest
      .fn()
      .mockResolvedValue({ id: 'wa-i', timestamp: 1 });

    await runProcessBatch();

    // Text (40 chars → 1200 ms), the captioned image (3 chars → 500 ms floor) and the
    // caption-less image (500 ms floor) all type despite simulateTyping:false; the poll does not.
    expect(messageService.emitTypingPresence).toHaveBeenCalledTimes(3);
    expect(messageService.emitTypingPresence).toHaveBeenNthCalledWith(1, engine, 'c0@c.us', 1200);
    expect(messageService.emitTypingPresence).toHaveBeenNthCalledWith(2, engine, 'c2@c.us', 500);
    expect(messageService.emitTypingPresence).toHaveBeenNthCalledWith(3, engine, 'c3@c.us', 500);
  });

  it('split window spreads sends across the window on top of normal pacing', async () => {
    const sentAt: number[] = [];
    engine.sendTextMessage.mockImplementation(() => {
      sentAt.push(Date.now());
      return Promise.resolve({ id: 'wa1', timestamp: 111 });
    });
    const batch = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: BatchStatus.PENDING,
      currentIndex: 0,
      // 0.003 minutes = 180 ms window over 3 items → due offsets 0/60/120 ms.
      scheduleWindowMinutes: 0.003,
      messages: [0, 1, 2].map(i => ({ chatId: `c${i}@c.us`, type: 'text', content: { text: 'hi' } })),
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: 3, sent: 0, failed: 0, pending: 3, cancelled: 0 },
      results: [],
    } as unknown as MessageBatch;
    repo.findOne.mockResolvedValue(batch);

    await runProcessBatch();

    expect(sentAt).toHaveLength(3);
    // Sleep di-stub: jeda yang diminta = lantai anti-ban 10 detik + ~60 ms ekstra split.
    const sleeps = (service as unknown as { sleep: jest.Mock }).sleep.mock.calls.map(c => c[0] as number);
    expect(sleeps).toHaveLength(2);
    for (const ms of sleeps) {
      expect(ms).toBeGreaterThanOrEqual(10_000);
      expect(ms).toBeLessThan(10_200);
    }
  });
});
