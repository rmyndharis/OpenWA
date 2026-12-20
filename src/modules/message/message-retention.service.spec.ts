import 'reflect-metadata';
import { DataSource, Repository } from 'typeorm';
import { Message, MessageDirection } from './entities/message.entity';
import { BatchStatus, MessageBatch } from './entities/message-batch.entity';
import {
  DAILY_MESSAGE_RETENTION_JITTER_MS,
  MessageRetentionService,
  resolveMessageRetentionCutoff,
  resolveMessageRetentionDays,
} from './message-retention.service';
import { AddMessagesFts1782400000000 } from '../../database/migrations/1782400000000-AddMessagesFts';
import { SHUTDOWN_MAINTENANCE_WAIT_MS } from '../../common/services/shutdown-budget';

describe('resolveMessageRetentionDays', () => {
  it.each([
    [undefined, 0],
    ['', 0],
    ['0', 0],
    ['-5', 0],
    ['30d', 0],
    ['abc', 0],
    ['30', 30],
    ['36500', 36500],
    ['36501', 0],
    ['9999999', 0],
  ])('reads %p as %p', (raw, expected) => {
    expect(resolveMessageRetentionDays({ MESSAGE_RETENTION_DAYS: raw })).toBe(expected);
  });

  it('has no cutoff while retention is off', () => {
    expect(resolveMessageRetentionCutoff(new Date(), {})).toBeUndefined();
    expect(resolveMessageRetentionCutoff(new Date('2026-03-31T00:00:00Z'), { MESSAGE_RETENTION_DAYS: '30' })).toEqual(
      new Date('2026-03-01T00:00:00Z'),
    );
  });
});

describe('MessageRetentionService against a real database', () => {
  const NOW = new Date('2026-06-30T12:00:00.000Z');
  const DAY_MS = 86_400_000;

  let ds: DataSource;
  let messages: Repository<Message>;
  let batches: Repository<MessageBatch>;
  let service: MessageRetentionService;
  let prev: string | undefined;

  const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * DAY_MS);

  const addMessages = async (count: number, at: Date, body = 'hello'): Promise<void> => {
    const rows = Array.from({ length: count }, () => ({
      sessionId: 's1',
      chatId: 'peer@c.us',
      from: 'peer@c.us',
      to: 'me@c.us',
      body,
      direction: MessageDirection.INCOMING,
      createdAt: at,
    }));
    for (let i = 0; i < rows.length; i += 200) {
      await messages.insert(rows.slice(i, i + 200));
    }
  };

  const addBatch = (batchId: string, status: BatchStatus, at: Date): Promise<unknown> =>
    batches.insert({ batchId, sessionId: 's1', status, messages: [], createdAt: at });

  beforeEach(async () => {
    prev = process.env.MESSAGE_RETENTION_DAYS;
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Message, MessageBatch],
      synchronize: true,
    });
    await ds.initialize();
    messages = ds.getRepository(Message);
    batches = ds.getRepository(MessageBatch);
    service = new MessageRetentionService(messages, batches);
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    jest.restoreAllMocks();
    if (prev === undefined) delete process.env.MESSAGE_RETENTION_DAYS;
    else process.env.MESSAGE_RETENTION_DAYS = prev;
    await ds.destroy();
  });

  it('deletes nothing and starts no timer while retention is off', async () => {
    delete process.env.MESSAGE_RETENTION_DAYS;
    await addMessages(3, daysAgo(400));
    const interval = jest.spyOn(global, 'setInterval');

    service.onModuleInit();

    expect(interval).not.toHaveBeenCalled();
    expect(await service.prune(NOW)).toEqual({ messages: 0, batches: 0 });
    expect(await messages.count()).toBe(3);
  });

  /**
   * A cutoff tens of thousands of years back is bound on SQLite as a truncated 4-digit year that
   * sorts after today, so an operator asking to keep everything had every row deleted instead.
   */
  it('deletes nothing for a window beyond the supported maximum', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '9999999';
    await addMessages(2, NOW);
    await addBatch('done-now', BatchStatus.COMPLETED, NOW);

    expect(await service.prune(NOW)).toEqual({ messages: 0, batches: 0 });
    expect(await messages.count()).toBe(2);
    expect(await batches.count()).toBe(1);
  });

  it('deletes messages older than the window and keeps newer ones', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    await addMessages(4, daysAgo(31));
    await addMessages(2, daysAgo(29));

    expect(await service.prune(NOW)).toEqual({ messages: 4, batches: 0 });

    expect(await messages.count()).toBe(2);
  });

  it('drains a backlog larger than one delete statement in a single run', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    await addMessages(1203, daysAgo(60));
    const del = jest.spyOn(messages, 'delete');

    expect((await service.prune(NOW)).messages).toBe(1203);

    expect(await messages.count()).toBe(0);
    expect(del).toHaveBeenCalledTimes(3); // 500 + 500 + 203
  });

  // SQLite resolves every statement of a pass within the same turn and the awaits between them are microtasks, so a
  // run that does not give the event loop up holds the process, requests and sockets included, from its first
  // statement to its last (7.4 s for 100,000 expired messages with the full-text trigger).
  it('gives up the event loop between statements, so a timer fires between any two of them', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    await addMessages(1203, daysAgo(60));
    const log: Array<'statement' | 'tick'> = [];
    const remove = messages.delete.bind(messages) as (ids: string[]) => Promise<unknown>;
    jest.spyOn(messages, 'delete').mockImplementation(((ids: string[]) => {
      log.push('statement');
      return remove(ids);
    }) as never);
    const timer = setInterval(() => log.push('tick'), 1);

    try {
      await service.prune(NOW);
    } finally {
      clearInterval(timer);
    }

    const statements = log.flatMap((entry, index) => (entry === 'statement' ? [index] : []));
    expect(statements).toHaveLength(3);
    for (let i = 1; i < statements.length; i++) {
      expect(log.slice(statements[i - 1], statements[i])).toContain('tick');
    }
  });

  it('ends a run between statements once the service is destroyed', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    await addMessages(1203, daysAgo(60));
    const remove = messages.delete.bind(messages) as (ids: string[]) => Promise<unknown>;
    jest.spyOn(messages, 'delete').mockImplementationOnce(((ids: string[]) => {
      void service.onModuleDestroy();
      return remove(ids);
    }) as never);

    expect((await service.prune(NOW)).messages).toBe(500);

    expect(await messages.count()).toBe(703);
  });

  it('prunes finished batches past the window but never a pending or processing one', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    await addBatch('done-old', BatchStatus.COMPLETED, daysAgo(40));
    await addBatch('cancelled-old', BatchStatus.CANCELLED, daysAgo(40));
    await addBatch('failed-old', BatchStatus.FAILED, daysAgo(40));
    await addBatch('done-new', BatchStatus.COMPLETED, daysAgo(10));
    await addBatch('pending-old', BatchStatus.PENDING, daysAgo(40));
    await addBatch('processing-old', BatchStatus.PROCESSING, daysAgo(40));

    expect((await service.prune(NOW)).batches).toBe(3);

    const left = (await batches.find()).map(b => b.batchId).sort();
    expect(left).toEqual(['done-new', 'pending-old', 'processing-old']);
  });

  // SQLite has one writer: a single DELETE over a large backlog of finished batches held it, and inbound
  // message persistence waited behind it, for as long as that statement ran.
  it('deletes a backlog of finished batches in short statements, like messages', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    const rows = Array.from({ length: 501 }, (_, i) => ({
      batchId: `done-${i}`,
      sessionId: 's1',
      status: BatchStatus.COMPLETED,
      messages: [],
      createdAt: daysAgo(40),
    }));
    for (let i = 0; i < rows.length; i += 200) await batches.insert(rows.slice(i, i + 200));
    await addBatch('done-new', BatchStatus.COMPLETED, daysAgo(10));
    const del = jest.spyOn(batches, 'delete');

    expect((await service.prune(NOW)).batches).toBe(501);

    expect((await batches.find()).map(b => b.batchId)).toEqual(['done-new']);
    expect(del).toHaveBeenCalledTimes(2); // 500 + 1
  });

  it('runs again a minute later when finished batches hit the cap of a run', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    jest.useFakeTimers();
    try {
      const prune = jest
        .spyOn(service, 'prune')
        .mockResolvedValueOnce({ messages: 0, batches: 100_000 })
        .mockResolvedValue({ messages: 0, batches: 7 });

      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(60_000);

      expect(prune).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('removes pruned bodies from the built-in full-text index', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    await new AddMessagesFts1782400000000().up(ds.createQueryRunner());
    await addMessages(1, daysAgo(40), 'ancient walrus');
    await addMessages(1, daysAgo(1), 'recent walrus');

    await service.prune(NOW);

    const hits = await ds.query<{ body: string }[]>(
      `SELECT m."body" FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH 'walrus'`,
    );
    expect(hits.map(h => h.body)).toEqual(['recent walrus']);
  });

  it('runs at startup, then daily on an unref-ed timer that destroy clears', () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const prune = jest.spyOn(service, 'prune').mockResolvedValue({ messages: 0, batches: 0 });
    const unref = jest.fn();
    const interval = jest
      .spyOn(global, 'setInterval')
      .mockReturnValue({ unref } as unknown as ReturnType<typeof setInterval>);
    const clear = jest.spyOn(global, 'clearInterval');

    service.onModuleInit();

    expect(prune).toHaveBeenCalledTimes(1);
    expect(interval).toHaveBeenCalledWith(expect.any(Function), DAY_MS);
    expect(unref).toHaveBeenCalled();
    void service.onModuleDestroy();
    expect(clear).toHaveBeenCalled();
  });

  /**
   * One run deletes at most 100,000 rows. A deployment that takes in more than that a day, or a first
   * enable against a large backlog, never caught up while the next run waited a whole day.
   */
  it('runs again a minute later while a run keeps hitting its cap, then waits a day', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.useFakeTimers();
    try {
      const prune = jest
        .spyOn(service, 'prune')
        .mockResolvedValueOnce({ messages: 100_000, batches: 0 })
        .mockResolvedValueOnce({ messages: 100_000, batches: 0 })
        .mockResolvedValue({ messages: 42, batches: 0 });
      const warn = jest.spyOn(service['logger'], 'warn');

      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(prune).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(prune).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(DAY_MS - 120_001);
      expect(prune).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(1);
      expect(prune).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops a pending follow-up run on destroy', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    jest.useFakeTimers();
    try {
      const prune = jest.spyOn(service, 'prune').mockResolvedValue({ messages: 100_000, batches: 0 });

      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(0);
      await service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(60_000);

      expect(prune).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not start a second pass while one is running', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    await addMessages(2, daysAgo(40));

    const [first, second] = await Promise.all([service.prune(NOW), service.prune(NOW)]);

    expect(first.messages + second.messages).toBe(2);
    expect(Math.min(first.messages, second.messages)).toBe(0);
  });

  it('awaits an in-flight prune during onModuleDestroy and refuses prune calls after destroy', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    await addMessages(1203, daysAgo(60));
    const remove = messages.delete.bind(messages) as (ids: string[]) => Promise<unknown>;
    let releaseBatch!: () => void;
    const batchGate = new Promise<void>(resolve => (releaseBatch = resolve));
    let enteredBatch!: () => void;
    const onBatch = new Promise<void>(resolve => (enteredBatch = resolve));

    jest.spyOn(messages, 'delete').mockImplementationOnce((async (ids: string[]) => {
      enteredBatch();
      await batchGate;
      return remove(ids);
    }) as never);

    const pruneP = service.prune(NOW);
    await onBatch;

    let destroyed = false;
    const destroyP = Promise.resolve(service.onModuleDestroy()).then(() => {
      destroyed = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(destroyed).toBe(false);

    releaseBatch();
    await destroyP;
    expect(destroyed).toBe(true);
    expect((await pruneP).messages).toBe(500);
    expect(await messages.count()).toBe(703);

    // After destroy, new prune() calls must be a no-op.
    const findSpy = jest.spyOn(messages, 'find');
    expect(await service.prune(NOW)).toEqual({ messages: 0, batches: 0 });
    expect(findSpy).not.toHaveBeenCalled();
  });

  it('adds randomized jitter to the daily retention interval across replicas', () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    jest.spyOn(service, 'prune').mockResolvedValue({ messages: 0, batches: 0 });
    jest.spyOn(Math, 'random').mockReturnValue(0.25);
    const interval = jest
      .spyOn(global, 'setInterval')
      .mockReturnValue({ unref: jest.fn() } as unknown as ReturnType<typeof setInterval>);

    service.onModuleInit();

    expect(interval).toHaveBeenCalledWith(
      expect.any(Function),
      DAY_MS + Math.floor(0.25 * DAILY_MESSAGE_RETENTION_JITTER_MS),
    );
  });

  it('bounds onModuleDestroy wait to SHUTDOWN_MAINTENANCE_WAIT_MS when a prune hangs', async () => {
    process.env.MESSAGE_RETENTION_DAYS = '30';
    const hangingFind = jest.fn(() => new Promise<Message[]>(() => undefined));
    const fakeRepo = {
      find: hangingFind,
      manager: { connection: { options: { type: 'better-sqlite3', database: ':memory:' } } },
    };
    const hangingSvc = new MessageRetentionService(fakeRepo as never, fakeRepo as never);

    void hangingSvc.prune(NOW);
    await new Promise(resolve => setImmediate(resolve));
    expect(hangingFind).toHaveBeenCalledTimes(1);

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      let destroyed = false;
      const destroyP = hangingSvc.onModuleDestroy().then(() => {
        destroyed = true;
      });
      await jest.advanceTimersByTimeAsync(SHUTDOWN_MAINTENANCE_WAIT_MS - 1);
      expect(destroyed).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await destroyP;
      expect(destroyed).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
