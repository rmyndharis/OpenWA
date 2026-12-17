import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BulkMessageService } from './bulk-message.service';
import { MessageBatch, BatchStatus, BatchMessageStatus } from './entities/message-batch.entity';
import { Message, MessageStatus } from './entities/message.entity';
import { Session } from '../session/entities/session.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { MessageService } from './message.service';
import { SendPacingService } from './send-pacing.service';
import { HookManager } from '../../core/hooks';
import { EventsGateway } from '../events/events.gateway';

/**
 * Durable send queue: resume-after-restart, transient retry, and claim anti-duplication,
 * exercised against stateful in-memory repositories that honour the same conditional
 * UPDATE semantics as TypeORM (criteria objects/arrays, FindOperators).
 */

type Row = Record<string, unknown>;

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && '_type' in (expected as Row)) {
    const op = expected as { _type: string; _value?: unknown };
    if (op._type === 'isNull') return actual == null;
    if (op._type === 'not') return actual !== op._value;
    if (op._type === 'lessThan') return actual instanceof Date && op._value instanceof Date && actual < op._value;
    if (op._type === 'lessThanOrEqual')
      return actual instanceof Date && op._value instanceof Date && actual <= op._value;
    if (op._type === 'in') return Array.isArray(op._value) && op._value.includes(actual);
    return false;
  }
  return actual === expected;
}

function matchesCriteria(row: Row, criteria: Row | Row[]): boolean {
  const list = Array.isArray(criteria) ? criteria : [criteria];
  return list.some(c => Object.entries(c).every(([k, v]) => matchesValue(row[k], v)));
}

class FakeRepo<T extends Row> {
  rows: T[] = [];
  find = jest.fn((opts?: { where?: Row | Row[] }) =>
    Promise.resolve(this.rows.filter(r => !opts?.where || matchesCriteria(r, opts.where))),
  );
  findOne = jest.fn((opts: { where: Row | Row[] }) =>
    Promise.resolve(this.rows.find(r => matchesCriteria(r, opts.where)) ?? null),
  );
  save = jest.fn((entity: T) => {
    const idx = this.rows.findIndex(r => r.id === entity.id);
    if (idx >= 0) this.rows[idx] = entity;
    else this.rows.push(entity);
    return Promise.resolve(entity);
  });
  update = jest.fn((criteria: Row | Row[], partial: Row) => {
    let affected = 0;
    for (const row of this.rows) {
      if (matchesCriteria(row, criteria)) {
        Object.assign(row, partial);
        affected++;
      }
    }
    return Promise.resolve({ affected });
  });
  create = jest.fn((entity: Partial<T>) => entity as T);
}

describe('BulkMessageService durable queue', () => {
  let service: BulkMessageService;
  let batchRepo: FakeRepo<MessageBatch & Row>;
  let messageRepo: FakeRepo<Message & Row>;
  let sessionRepo: FakeRepo<Session & Row>;
  let engine: { sendTextMessage: jest.Mock };
  let engines: EngineRegistry;
  const prevRetryBase = process.env.BULK_RETRY_BASE_MS;

  const makeBatch = (overrides: Partial<MessageBatch> = {}): MessageBatch => ({
    id: 'b1',
    batchId: 'bx',
    sessionId: 's1',
    status: BatchStatus.PENDING,
    currentIndex: 0,
    messages: [0, 1, 2].map(i => ({ chatId: `c${i}@c.us`, type: 'text', content: { text: 'hi' } })),
    options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
    progress: { total: 3, sent: 0, failed: 0, pending: 3, cancelled: 0, attempts: 0 },
    results: [],
    startedAt: null,
    scheduleAt: null,
    scheduleWindowMinutes: null,
    completedAt: null,
    failureReason: null,
    claimToken: null,
    claimedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });

  const makeRow = (batchIndex: number, overrides: Partial<Message> = {}): Message =>
    ({
      id: `row-${batchIndex}`,
      sessionId: 's1',
      chatId: `c${batchIndex}@c.us`,
      from: 'me',
      to: `c${batchIndex}@c.us`,
      body: 'hi',
      type: 'text',
      direction: 'outgoing',
      status: MessageStatus.PENDING,
      batchId: 'b1',
      batchIndex,
      sendAttempts: 0,
      createdAt: new Date(),
      ...overrides,
    }) as Message;

  const processBatch = (): Promise<void> =>
    (service as unknown as { processBatch: (id: string) => Promise<void> }).processBatch('b1');

  beforeAll(() => {
    process.env.BULK_RETRY_BASE_MS = '0';
  });
  afterAll(() => {
    if (prevRetryBase === undefined) delete process.env.BULK_RETRY_BASE_MS;
    else process.env.BULK_RETRY_BASE_MS = prevRetryBase;
  });

  beforeEach(async () => {
    batchRepo = new FakeRepo();
    messageRepo = new FakeRepo();
    sessionRepo = new FakeRepo();
    sessionRepo.rows.push({ id: 's1' } as Session & Row);
    engine = { sendTextMessage: jest.fn().mockResolvedValue({ id: 'wa-new', timestamp: 222 }) };
    engines = new EngineRegistry();
    engines.set('s1', engine as unknown as IWhatsAppEngine);

    const messageService = {
      saveOutgoingMessage: jest.fn((sessionId: string, data: Row) => {
        const row = makeRow((data.batchIndex as number) ?? 0, {
          id: `row-new-${String(data.batchIndex)}`,
          sessionId,
          chatId: data.chatId as string,
        });
        messageRepo.rows.push(row as Message & Row);
        return Promise.resolve(row);
      }),
      persistSentState: jest.fn((row: Message, result: { id: string; timestamp: number }) => {
        row.status = MessageStatus.SENT;
        row.waMessageId = result.id;
        row.timestamp = result.timestamp;
        row.sentAt = new Date();
        return Promise.resolve({ messageId: result.id, timestamp: result.timestamp });
      }),
      saveFailedMessage: jest.fn((row: Message, failure?: { code: string; message: string }) => {
        row.status = MessageStatus.FAILED;
        if (failure) {
          row.errorCode = failure.code;
          row.lastError = failure.message;
        }
        return Promise.resolve(undefined);
      }),
      emitTypingPresence: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BulkMessageService,
        { provide: getRepositoryToken(MessageBatch, 'data'), useValue: batchRepo },
        { provide: getRepositoryToken(Message, 'data'), useValue: messageRepo },
        { provide: getRepositoryToken(Session, 'data'), useValue: sessionRepo },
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
              .mockImplementation((_e: string, data: unknown) => Promise.resolve({ continue: true, data })),
          },
        },
        { provide: EventsGateway, useValue: { emitMessagePersisted: jest.fn() } },
      ],
    }).compile();
    service = module.get<BulkMessageService>(BulkMessageService);
    // Lantai anti-ban 10 detik: jangan tidur sungguhan di test.
    jest.spyOn(service as never, 'sleep').mockResolvedValue(undefined as never);
  });

  it('resume skips recipients already recorded as sent and sends only the remainder', async () => {
    const batch = makeBatch({
      status: BatchStatus.PENDING,
      currentIndex: 1,
      progress: { total: 3, sent: 1, failed: 0, pending: 2, cancelled: 0, attempts: 1 },
      results: [{ chatId: 'c0@c.us', status: BatchMessageStatus.SENT, messageId: 'wa0', attempts: 1 }],
    });
    batchRepo.rows.push(batch as MessageBatch & Row);
    messageRepo.rows.push(
      makeRow(0, { status: MessageStatus.SENT, waMessageId: 'wa0', sendAttempts: 1 }) as Message & Row,
    );
    messageRepo.rows.push(makeRow(1) as Message & Row);
    messageRepo.rows.push(makeRow(2) as Message & Row);

    await processBatch();

    const calledChats = (engine.sendTextMessage.mock.calls as Array<[string]>).map(c => c[0]);
    expect(calledChats).toEqual(['c1@c.us', 'c2@c.us']); // c0 never re-sent
    expect(batch.status).toBe(BatchStatus.COMPLETED);
    expect(batch.progress).toMatchObject({ sent: 3, failed: 0, pending: 0 });
    expect(batch.results[0].messageId).toBe('wa0');
  });

  it('resume retries a stored transient failure with attempts left', async () => {
    const batch = makeBatch({
      progress: { total: 3, sent: 0, failed: 1, pending: 2, cancelled: 0, attempts: 1 },
      results: [
        {
          chatId: 'c0@c.us',
          status: BatchMessageStatus.FAILED,
          error: { code: 'ENGINE_TIMEOUT', message: 'send timed out' },
          attempts: 1,
        },
      ],
    });
    batchRepo.rows.push(batch as MessageBatch & Row);
    messageRepo.rows.push(
      makeRow(0, {
        status: MessageStatus.FAILED,
        errorCode: 'ENGINE_TIMEOUT',
        lastError: 'send timed out',
        sendAttempts: 1,
      }) as Message & Row,
    );

    await processBatch();

    expect((engine.sendTextMessage.mock.calls as Array<[string]>).map(c => c[0])).toEqual([
      'c0@c.us',
      'c1@c.us',
      'c2@c.us',
    ]);
    expect(batch.results[0].status).toBe(BatchMessageStatus.SENT);
    expect(batch.results[0].attempts).toBe(2);
    expect(batch.status).toBe(BatchStatus.COMPLETED);
  });

  it('retries transient engine failures with backoff, then succeeds (attempts persisted)', async () => {
    batchRepo.rows.push(makeBatch() as MessageBatch & Row);
    engine.sendTextMessage
      .mockRejectedValueOnce(new Error('send timed out after 30000ms'))
      .mockRejectedValueOnce(new Error('Connection closed'))
      .mockResolvedValue({ id: 'wa-ok', timestamp: 333 });

    await processBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(5); // c0 x3 attempts, c1, c2
    const batch = batchRepo.rows[0];
    expect(batch.results[0]).toMatchObject({ status: BatchMessageStatus.SENT, attempts: 3, messageId: 'wa-ok' });
    expect(batch.progress.attempts).toBe(5);
    const row0 = messageRepo.rows.find(r => r.batchIndex === 0);
    expect(row0?.sendAttempts).toBe(3);
    expect(row0?.status).toBe(MessageStatus.SENT);
    expect(row0?.sendDurationMs).toEqual(expect.any(Number));
  });

  it('permanent failures are final after one attempt with the reason recorded', async () => {
    batchRepo.rows.push(makeBatch() as MessageBatch & Row);
    engine.sendTextMessage.mockRejectedValueOnce(new Error('Number is not registered on WhatsApp'));

    await processBatch();

    expect(engine.sendTextMessage).toHaveBeenCalledTimes(3); // c0 once (no retry), c1, c2
    const batch = batchRepo.rows[0];
    expect(batch.results[0]).toMatchObject({
      status: BatchMessageStatus.FAILED,
      attempts: 1,
      error: { code: 'NOT_REGISTERED' },
    });
    const row0 = messageRepo.rows.find(r => r.batchIndex === 0);
    expect(row0?.errorCode).toBe('NOT_REGISTERED');
    expect(row0?.lastError).toContain('not registered');
  });

  it('a fresh per-recipient claim by another driver defers the batch without sending', async () => {
    batchRepo.rows.push(makeBatch() as MessageBatch & Row);
    messageRepo.rows.push(makeRow(0, { claimedAt: new Date() }) as Message & Row);

    await processBatch();

    expect(engine.sendTextMessage).not.toHaveBeenCalled();
    const batch = batchRepo.rows[0];
    expect(batch.status).toBe(BatchStatus.PENDING); // parked for a later resume scan
    expect(batch.claimToken).toBeNull();
  });

  it('bootstrap fails (with recorded reason) a batch whose session was deleted', async () => {
    sessionRepo.rows = [];
    const batch = makeBatch({ status: BatchStatus.PROCESSING });
    batchRepo.rows.push(batch as MessageBatch & Row);

    await service.onApplicationBootstrap();

    expect(batch.status).toBe(BatchStatus.FAILED);
    expect(batch.failureReason).toContain('no longer exists');
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
  });

  it('resumePendingBatches queues a parked batch once its engine exists', async () => {
    batchRepo.rows.push(makeBatch() as MessageBatch & Row);

    const queued = await service.resumePendingBatches();
    expect(queued).toBe(1);

    // The queued job runs on the session queue's promise chain; let it drain.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(engine.sendTextMessage).toHaveBeenCalledTimes(3);
    expect(batchRepo.rows[0].status).toBe(BatchStatus.COMPLETED);
  });
});
