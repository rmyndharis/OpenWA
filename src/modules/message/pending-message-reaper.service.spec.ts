import { DataSource, Repository } from 'typeorm';
import { Message, MessageDirection, MessageStatus } from './entities/message.entity';
import {
  PendingMessageReaperService,
  PendingMessageReaperOptions,
  resolvePendingMessageReaperOptions,
} from './pending-message-reaper.service';
import { HookManager } from '../../core/hooks';
import { Session } from '../session/entities/session.entity';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { SHUTDOWN_MAINTENANCE_WAIT_MS } from '../../common/services/shutdown-budget';
import * as offThreadReads from '../../database/off-thread-reads';

const OPTS: PendingMessageReaperOptions = { intervalMs: 600_000, graceMs: 3_600_000, batchSize: 50 };

const hoursAgo = (h: number): Date => new Date(Date.now() - h * 3_600_000);
const minutesAgo = (m: number): Date => new Date(Date.now() - m * 60_000);

describe('PendingMessageReaperService.sweep', () => {
  let ds: DataSource;
  let messages: Repository<Message>;
  let execute: jest.Mock;
  let service: PendingMessageReaperService;
  let seq: number;

  beforeEach(async () => {
    seq = 0;
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Message],
      synchronize: true,
    });
    await ds.initialize();
    messages = ds.getRepository(Message);
    execute = jest.fn().mockResolvedValue(undefined);
    service = new PendingMessageReaperService(messages, { execute } as unknown as HookManager);
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    if (ds.isInitialized) await ds.destroy();
  });

  // queryBuilder insert (not repo.save) so createdAt is set explicitly and the test controls the
  // grace window rather than the @CreateDateColumn "now" default.
  const insertMessage = async (over: Record<string, unknown> = {}): Promise<string> => {
    const n = ++seq;
    await messages
      .createQueryBuilder()
      .insert()
      .values({
        id: `msg-${n}`,
        sessionId: 'sess-1',
        chatId: '628123@c.us',
        from: 'me',
        to: '628123@c.us',
        body: `hello ${n}`,
        type: 'text',
        direction: MessageDirection.OUTGOING,
        status: MessageStatus.PENDING,
        createdAt: hoursAgo(2),
        ...over,
      })
      .execute();
    return `msg-${n}`;
  };
  const stored = (id: string) => messages.findOneByOrFail({ id });
  const persistedCalls = () =>
    execute.mock.calls.filter(([event]) => event === 'message:persisted') as Array<
      [string, { sessionId: string; message: Message }, { sessionId: string; source: string }]
    >;

  it('fails a stale outgoing PENDING row, marks it reapedAt, and emits message:persisted', async () => {
    const id = await insertMessage();

    const stats = await service.sweep(OPTS);

    expect(stats).toEqual({ scanned: 1, reaped: 1, failed: 0 });
    const row = await stored(id);
    expect(row.status).toBe(MessageStatus.FAILED);
    expect(typeof (row.metadata as { reapedAt?: string }).reapedAt).toBe('string');

    expect(persistedCalls()).toHaveLength(1);
    const [event, payload, context] = persistedCalls()[0];
    expect(event).toBe('message:persisted');
    expect(payload.sessionId).toBe('sess-1');
    expect(payload.message.id).toBe(id);
    expect(payload.message.status).toBe(MessageStatus.FAILED);
    expect((payload.message.metadata as { reapedAt?: string }).reapedAt).toBeDefined();
    expect(context).toEqual({ sessionId: 'sess-1', source: 'PendingMessageReaperService' });
  });

  it('does not touch an outgoing PENDING row younger than the grace window', async () => {
    const id = await insertMessage({ createdAt: minutesAgo(10) });

    const stats = await service.sweep(OPTS);

    expect(stats).toEqual({ scanned: 0, reaped: 0, failed: 0 });
    expect((await stored(id)).status).toBe(MessageStatus.PENDING);
    expect(execute).not.toHaveBeenCalled();
  });

  it('never touches outgoing rows that already reached a post-pending state', async () => {
    const sent = await insertMessage({ status: MessageStatus.SENT });
    const failed = await insertMessage({ status: MessageStatus.FAILED });

    const stats = await service.sweep(OPTS);

    expect(stats).toEqual({ scanned: 0, reaped: 0, failed: 0 });
    expect((await stored(sent)).status).toBe(MessageStatus.SENT);
    expect((await stored(failed)).status).toBe(MessageStatus.FAILED);
    expect(execute).not.toHaveBeenCalled();
  });

  it('never touches incoming rows, even a stale PENDING one', async () => {
    const id = await insertMessage({ direction: MessageDirection.INCOMING });

    const stats = await service.sweep(OPTS);

    expect(stats).toEqual({ scanned: 0, reaped: 0, failed: 0 });
    expect((await stored(id)).status).toBe(MessageStatus.PENDING);
    expect(execute).not.toHaveBeenCalled();
  });

  it('bounds the sweep to the batch size, oldest first, and drains the rest on the next pass', async () => {
    const ids: string[] = [];
    for (const age of [5, 4, 3, 2, 1.5]) ids.push(await insertMessage({ createdAt: hoursAgo(age) }));
    const tight = { ...OPTS, batchSize: 3 };

    const first = await service.sweep(tight);

    expect(first).toEqual({ scanned: 3, reaped: 3, failed: 0 });
    for (const id of ids.slice(0, 3)) expect((await stored(id)).status).toBe(MessageStatus.FAILED);
    for (const id of ids.slice(3)) expect((await stored(id)).status).toBe(MessageStatus.PENDING);
    expect(persistedCalls()).toHaveLength(3);

    const second = await service.sweep(tight);
    expect(second).toEqual({ scanned: 2, reaped: 2, failed: 0 });
    for (const id of ids) expect((await stored(id)).status).toBe(MessageStatus.FAILED);
  });

  it('drops the outbound media payload on reap but keeps mimetype/filename and other metadata', async () => {
    const id = await insertMessage({
      type: 'image',
      metadata: { media: { mimetype: 'image/jpeg', filename: 'a.jpg', data: 'aGVsbG8=' }, quotedMessage: { id: 'q1' } },
    });

    await service.sweep(OPTS);

    const metadata = (await stored(id)).metadata as {
      media: { mimetype?: string; filename?: string; data?: string };
      quotedMessage: { id: string };
      reapedAt: string;
    };
    expect(metadata.media.data).toBeUndefined();
    expect(metadata.media.mimetype).toBe('image/jpeg');
    expect(metadata.media.filename).toBe('a.jpg');
    expect(metadata.quotedMessage).toEqual({ id: 'q1' });
    expect(metadata.reapedAt).toBeDefined();
    // The emitted snapshot carries the same slimmed metadata.
    const [, payload] = persistedCalls()[0];
    expect((payload.message.metadata as { media: { data?: string } }).media.data).toBeUndefined();
  });

  it('keeps the batch alive when one row fails to persist', async () => {
    const first = await insertMessage();
    const second = await insertMessage();
    const updateSpy = jest.spyOn(messages, 'update').mockRejectedValueOnce(new Error('db hiccup'));

    const stats = await service.sweep(OPTS);

    expect(stats).toEqual({ scanned: 2, reaped: 1, failed: 1 });
    expect((await stored(first)).status).toBe(MessageStatus.PENDING);
    expect((await stored(second)).status).toBe(MessageStatus.FAILED);
    expect(persistedCalls()).toHaveLength(1);
    updateSpy.mockRestore();
  });

  it('does not overwrite a row whose send resolved between the sweep read and the reap write', async () => {
    const id = await insertMessage();
    const realUpdate = messages.update.bind(messages);
    // The live send path persists its own SENT + waMessageId outcome just before the reap write
    // lands; the guarded UPDATE must then match nothing instead of clobbering it back to FAILED.
    jest.spyOn(messages, 'update').mockImplementationOnce(async (criteria, partial) => {
      await realUpdate({ id }, { status: MessageStatus.SENT, waMessageId: 'wamid.race' });
      return realUpdate(criteria, partial);
    });

    const stats = await service.sweep(OPTS);

    expect(stats).toEqual({ scanned: 1, reaped: 0, failed: 0 });
    const row = await stored(id);
    expect(row.status).toBe(MessageStatus.SENT);
    expect(row.waMessageId).toBe('wamid.race');
    expect(persistedCalls()).toHaveLength(0);
  });

  // Plugins unregister their hooks and the DataSource closes right after this module is torn down,
  // so a reap landing later would leave a provider's copy PENDING for good.
  it('stops a running pass on destroy and finishes the row in hand before destroy resolves', async () => {
    const ids: string[] = [];
    for (const age of [4, 3, 2]) ids.push(await insertMessage({ createdAt: hoursAgo(age) }));
    const realUpdate = messages.update.bind(messages);
    let reaping!: () => void;
    const started = new Promise<void>(resolve => (reaping = resolve));
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const updateSpy = jest.spyOn(messages, 'update').mockImplementationOnce(async (criteria, partial) => {
      reaping();
      await held;
      return realUpdate(criteria, partial);
    });

    const sweep = service.sweep(OPTS);
    await started;
    const destroyed = service.onModuleDestroy();
    release();
    await destroyed;
    const writesAtDestroy = updateSpy.mock.calls.length;
    const emissionsAtDestroy = persistedCalls().length;
    const stats = await sweep;

    expect(stats).toEqual({ scanned: 1, reaped: 1, failed: 0 });
    expect(writesAtDestroy).toBe(1);
    expect(emissionsAtDestroy).toBe(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(persistedCalls()).toHaveLength(1);
    expect((await stored(ids[0])).status).toBe(MessageStatus.FAILED);
    for (const id of ids.slice(1)) expect((await stored(id)).status).toBe(MessageStatus.PENDING);
    // A stopped reaper starts no further pass.
    expect(await service.sweep(OPTS)).toEqual({ scanned: 0, reaped: 0, failed: 0 });
  });

  // The read ahead runs on a reader thread for as long as the rows take: a stop meanwhile must not be followed by the
  // read of those rows on the main thread, inside the shutdown that waits for the pass.
  it('reads no rows once a stop lands while they are read ahead', async () => {
    const id = await insertMessage({ createdAt: hoursAgo(4) });
    let destroyed: Promise<void> | undefined;
    jest.spyOn(offThreadReads, 'warmFind').mockImplementationOnce(async () => {
      destroyed = service.onModuleDestroy();
      await new Promise(resolve => setImmediate(resolve));
    });
    const find = jest.spyOn(messages, 'find');

    expect(await service.sweep(OPTS)).toEqual({ scanned: 0, reaped: 0, failed: 0 });
    await destroyed;

    expect(find).not.toHaveBeenCalled();
    expect((await stored(id)).status).toBe(MessageStatus.PENDING);
  });

  it('skips pending rows for sessions leased by a live peer node without starving claimable sessions behind them', async () => {
    const peerIds: string[] = [];
    for (const age of [6, 5.5, 5, 4.5]) {
      peerIds.push(await insertMessage({ sessionId: 'sess-peer', createdAt: hoursAgo(age) }));
    }
    const owned1 = await insertMessage({ sessionId: 'sess-owned', createdAt: hoursAgo(3) });
    const owned2 = await insertMessage({ sessionId: 'sess-owned', createdAt: hoursAgo(2) });
    const ownership = {
      heldByOtherNodes: jest.fn().mockResolvedValue(['sess-peer']),
    };
    const reconcileEchoTwins = jest.fn().mockResolvedValue(0);
    const ownedReaper = new PendingMessageReaperService(
      messages,
      { execute } as unknown as HookManager,
      { hasPendingSentWrite: () => false, reconcileEchoTwins } as never,
      ownership as never,
    );

    const stats = await ownedReaper.sweep({ ...OPTS, batchSize: 2 });

    expect(stats).toEqual({ scanned: 2, reaped: 2, failed: 0 });
    expect(ownership.heldByOtherNodes).toHaveBeenCalledWith();
    expect(reconcileEchoTwins).toHaveBeenCalledWith(expect.any(Date), 2, expect.any(Function), ['sess-peer']);
    expect((await stored(owned1)).status).toBe(MessageStatus.FAILED);
    expect((await stored(owned2)).status).toBe(MessageStatus.FAILED);
    for (const peerId of peerIds) {
      expect((await stored(peerId)).status).toBe(MessageStatus.PENDING);
    }
  });

  it('refreshes peer leases before reconciling echo twins so a mid-sweep peer claim is excluded', async () => {
    await insertMessage({ sessionId: 'sess-owned', createdAt: hoursAgo(4) });
    const ownership = {
      heldByOtherNodes: jest
        .fn()
        .mockResolvedValueOnce(['sess-peer-a'])
        .mockResolvedValueOnce(['sess-peer-a', 'sess-claimed-mid-sweep']),
    };
    const reconcileEchoTwins = jest.fn().mockResolvedValue(0);
    const ownedReaper = new PendingMessageReaperService(
      messages,
      { execute } as unknown as HookManager,
      { hasPendingSentWrite: () => false, pendingSentWriteIds: () => [], reconcileEchoTwins } as never,
      ownership as never,
    );

    const stats = await ownedReaper.sweep(OPTS);

    expect(stats).toEqual({ scanned: 1, reaped: 1, failed: 0 });
    expect(ownership.heldByOtherNodes).toHaveBeenCalledTimes(2);
    expect(reconcileEchoTwins).toHaveBeenCalledWith(expect.any(Date), OPTS.batchSize, expect.any(Function), [
      'sess-peer-a',
      'sess-claimed-mid-sweep',
    ]);
  });

  it('excludes locally parked SENT writes in SQL so they do not starve reapable rows behind them', async () => {
    const parked1 = await insertMessage({ sessionId: 'sess-1', createdAt: hoursAgo(6) });
    const parked2 = await insertMessage({ sessionId: 'sess-1', createdAt: hoursAgo(5) });
    const stuck1 = await insertMessage({ sessionId: 'sess-1', createdAt: hoursAgo(4) });
    const stuck2 = await insertMessage({ sessionId: 'sess-1', createdAt: hoursAgo(3) });
    const parkedSet = new Set([parked1, parked2]);
    const reaperWithSender = new PendingMessageReaperService(
      messages,
      { execute } as unknown as HookManager,
      {
        hasPendingSentWrite: (id: string) => parkedSet.has(id),
        pendingSentWriteIds: () => [...parkedSet],
        reconcileEchoTwins: jest.fn().mockResolvedValue(0),
      } as never,
    );

    const stats = await reaperWithSender.sweep({ ...OPTS, batchSize: 2 });

    expect(stats).toEqual({ scanned: 2, reaped: 2, failed: 0 });
    expect((await stored(parked1)).status).toBe(MessageStatus.PENDING);
    expect((await stored(parked2)).status).toBe(MessageStatus.PENDING);
    expect((await stored(stuck1)).status).toBe(MessageStatus.FAILED);
    expect((await stored(stuck2)).status).toBe(MessageStatus.FAILED);
  });

  it('stops before warming or querying messages when destroyed while checking peer leases', async () => {
    const id = await insertMessage({ sessionId: 'sess-owned', createdAt: hoursAgo(4) });
    let destroyed: Promise<void> | undefined;
    const ownedReaper = new PendingMessageReaperService(messages, { execute } as unknown as HookManager, undefined, {
      heldByOtherNodes: jest.fn(async () => {
        destroyed = ownedReaper.onModuleDestroy();
        await new Promise(resolve => setImmediate(resolve));
        return [];
      }),
    } as never);
    const warmSpy = jest.spyOn(offThreadReads, 'warmFind');
    warmSpy.mockClear();
    const findSpy = jest.spyOn(messages, 'find');
    try {
      expect(await ownedReaper.sweep(OPTS)).toEqual({ scanned: 0, reaped: 0, failed: 0 });
      await destroyed;

      expect(warmSpy).not.toHaveBeenCalled();
      expect(findSpy).not.toHaveBeenCalled();
      expect((await stored(id)).status).toBe(MessageStatus.PENDING);
    } finally {
      warmSpy.mockRestore();
      findSpy.mockRestore();
    }
  });

  it('reaps own, unowned, lapsed-peer, and orphaned sessions while excluding live peer leases via SessionOwnershipService', async () => {
    const clusterDs = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message],
      synchronize: true,
    });
    await clusterDs.initialize();
    try {
      const sessions = clusterDs.getRepository(Session);
      const clusterMessages = clusterDs.getRepository(Message);
      const now = Date.now();
      await sessions.insert([
        { id: 'sess-live-peer', name: 'peer', nodeId: 'node-b', leaseExpiresAt: new Date(now + 60_000) },
        { id: 'sess-lapsed-peer', name: 'lapsed', nodeId: 'node-b', leaseExpiresAt: new Date(now - 60_000) },
        { id: 'sess-own', name: 'own', nodeId: 'node-a', leaseExpiresAt: new Date(now + 60_000) },
        { id: 'sess-unowned', name: 'unowned', nodeId: null, leaseExpiresAt: null },
      ]);
      const insertClusterRow = async (id: string, sessionId: string, ageHours: number) => {
        await clusterMessages
          .createQueryBuilder()
          .insert()
          .values({
            id,
            sessionId,
            chatId: '628123@c.us',
            from: 'me',
            to: '628123@c.us',
            body: id,
            type: 'text',
            direction: MessageDirection.OUTGOING,
            status: MessageStatus.PENDING,
            createdAt: hoursAgo(ageHours),
          })
          .execute();
      };
      // Live peer holds three older rows (exceeding batchSize=2) ahead of the claimable rows.
      await insertClusterRow('peer-1', 'sess-live-peer', 8);
      await insertClusterRow('peer-2', 'sess-live-peer', 7);
      await insertClusterRow('peer-3', 'sess-live-peer', 6);
      await insertClusterRow('lapsed-1', 'sess-lapsed-peer', 5);
      await insertClusterRow('own-1', 'sess-own', 4);
      await insertClusterRow('unowned-1', 'sess-unowned', 3);
      await insertClusterRow('orphan-1', 'sess-deleted', 2);

      const ownership = new SessionOwnershipService(sessions, {
        get: (key: string) => (key === 'session.nodeId' ? 'node-a' : undefined),
      } as never);
      const clusterReaper = new PendingMessageReaperService(
        clusterMessages,
        { execute } as unknown as HookManager,
        undefined,
        ownership,
      );

      expect(await clusterReaper.sweep({ ...OPTS, batchSize: 2 })).toEqual({ scanned: 2, reaped: 2, failed: 0 });
      expect(await clusterReaper.sweep({ ...OPTS, batchSize: 2 })).toEqual({ scanned: 2, reaped: 2, failed: 0 });
      await clusterReaper.onModuleDestroy();

      for (const peerId of ['peer-1', 'peer-2', 'peer-3']) {
        expect((await clusterMessages.findOneByOrFail({ id: peerId })).status).toBe(MessageStatus.PENDING);
      }
      for (const claimableId of ['lapsed-1', 'own-1', 'unowned-1', 'orphan-1']) {
        expect((await clusterMessages.findOneByOrFail({ id: claimableId })).status).toBe(MessageStatus.FAILED);
      }
    } finally {
      await clusterDs.destroy();
    }
  });
});

describe('resolvePendingMessageReaperOptions', () => {
  it('defaults to a 10-minute interval, 1-hour grace, and a batch of 50', () => {
    expect(resolvePendingMessageReaperOptions({})).toEqual({
      intervalMs: 600_000,
      graceMs: 3_600_000,
      batchSize: 50,
    });
  });

  it('reads interval, grace, and batch size from the environment', () => {
    expect(
      resolvePendingMessageReaperOptions({
        MESSAGE_REAPER_INTERVAL_MS: '300000',
        MESSAGE_REAPER_GRACE_MS: '120000',
        MESSAGE_REAPER_BATCH_SIZE: '7',
      }),
    ).toEqual({ intervalMs: 300_000, graceMs: 120_000, batchSize: 7 });
  });

  it('falls back to defaults on non-numeric or out-of-range values', () => {
    expect(
      resolvePendingMessageReaperOptions({
        MESSAGE_REAPER_INTERVAL_MS: 'abc',
        MESSAGE_REAPER_GRACE_MS: '-5',
        MESSAGE_REAPER_BATCH_SIZE: '0',
      }),
    ).toEqual({ intervalMs: 600_000, graceMs: 3_600_000, batchSize: 50 });
  });

  it('treats blank values as unset, not as 0 (which would disable the reaper)', () => {
    expect(
      resolvePendingMessageReaperOptions({
        MESSAGE_REAPER_INTERVAL_MS: '',
        MESSAGE_REAPER_GRACE_MS: '   ',
      }),
    ).toEqual({ intervalMs: 600_000, graceMs: 3_600_000, batchSize: 50 });
  });

  it('clamps oversized MESSAGE_REAPER_GRACE_MS to 36500 days', () => {
    expect(
      resolvePendingMessageReaperOptions({
        MESSAGE_REAPER_GRACE_MS: String(36500 * 86_400_000 + 1000),
      }).graceMs,
    ).toBe(36500 * 86_400_000);
  });
});

describe('PendingMessageReaperService.onModuleInit (scheduling)', () => {
  const ENV_KEYS = ['MESSAGE_REAPER_INTERVAL_MS', 'MESSAGE_REAPER_GRACE_MS', 'MESSAGE_REAPER_BATCH_SIZE'] as const;
  const originals = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      originals.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originals.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    originals.clear();
  });

  const makeService = () =>
    new PendingMessageReaperService(
      { find: jest.fn() } as unknown as Repository<Message>,
      { execute: jest.fn() } as unknown as HookManager,
    );

  it('does not schedule a timer when MESSAGE_REAPER_INTERVAL_MS=0', () => {
    process.env.MESSAGE_REAPER_INTERVAL_MS = '0';
    const svc = makeService();

    jest.useFakeTimers();
    try {
      const sweepSpy = jest.spyOn(svc, 'sweep');
      svc.onModuleInit();
      jest.advanceTimersByTime(10 * 600_000);
      expect(sweepSpy).not.toHaveBeenCalled();
      void svc.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('sweeps on the configured interval and stops after onModuleDestroy', () => {
    process.env.MESSAGE_REAPER_INTERVAL_MS = '60000';
    const svc = makeService();

    jest.useFakeTimers();
    try {
      const sweepSpy = jest.spyOn(svc, 'sweep').mockResolvedValue({ scanned: 0, reaped: 0, failed: 0 });
      svc.onModuleInit();
      jest.advanceTimersByTime(60_000);
      expect(sweepSpy).toHaveBeenCalledTimes(1);
      void svc.onModuleDestroy();
      sweepSpy.mockClear();
      jest.advanceTimersByTime(60_000);
      expect(sweepSpy).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('PendingMessageReaperService PG DB clock', () => {
  it('uses PostgreSQL database clock when sweep is called without an explicit now', async () => {
    const dbNow = new Date('2030-01-01T12:00:00.000Z');
    const query = jest.fn().mockResolvedValue([{ now: dbNow }]);
    const find = jest.fn().mockResolvedValue([]);
    const repo = {
      find,
      manager: { connection: { options: { type: 'postgres' } }, query },
    } as unknown as Repository<Message>;
    const svc = new PendingMessageReaperService(repo, { execute: jest.fn() } as unknown as HookManager);

    await svc.sweep({ intervalMs: 600_000, graceMs: 60_000, batchSize: 10 });

    expect(query).toHaveBeenCalledWith(expect.stringContaining('AS now'));
    const firstCall = (find.mock.calls as Array<[{ where: { createdAt: { _value: Date } } }]>)[0];
    const findArg = firstCall?.[0];
    expect(findArg.where.createdAt._value.toISOString()).toBe(new Date(dbNow.getTime() - 60_000).toISOString());
  });

  it('normalizes naive PostgreSQL timestamp strings as UTC rather than host local time', async () => {
    const query = jest.fn().mockResolvedValue([{ now: '2030-01-01 12:00:00.250' }]);
    const find = jest.fn().mockResolvedValue([]);
    const repo = {
      find,
      manager: { connection: { options: { type: 'postgres' } }, query },
    } as unknown as Repository<Message>;
    const svc = new PendingMessageReaperService(repo, { execute: jest.fn() } as unknown as HookManager);

    await svc.sweep({ intervalMs: 600_000, graceMs: 60_000, batchSize: 10 });

    const firstCall = (find.mock.calls as Array<[{ where: { createdAt: { _value: Date } } }]>)[0];
    expect(firstCall?.[0].where.createdAt._value.toISOString()).toBe('2030-01-01T11:59:00.250Z');
  });

  it('bounds onModuleDestroy wait to SHUTDOWN_MAINTENANCE_WAIT_MS when a sweep hangs', async () => {
    const find = jest.fn(() => new Promise<Message[]>(() => undefined));
    const repo = {
      find,
      manager: { connection: { options: { type: 'better-sqlite3', database: ':memory:' } } },
    } as unknown as Repository<Message>;
    const svc = new PendingMessageReaperService(repo, { execute: jest.fn() } as unknown as HookManager);

    void svc.sweep({ intervalMs: 600_000, graceMs: 60_000, batchSize: 10 }, new Date());
    await new Promise(resolve => setImmediate(resolve));
    expect(find).toHaveBeenCalledTimes(1);

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      let destroyed = false;
      const destroyP = svc.onModuleDestroy().then(() => {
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
