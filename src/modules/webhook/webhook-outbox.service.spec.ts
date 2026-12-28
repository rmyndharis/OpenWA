import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource, In } from 'typeorm';
import { RecoveryJournal } from '../../common/utils/recovery-journal';
import {
  DAILY_OUTBOX_PRUNE_JITTER_MS,
  editedMessagePayload,
  type MessageCopyChange,
  redactedMessagePayload,
  WebhookOutboxService,
} from './webhook-outbox.service';
import { WebhookOutboxEvent } from './entities/webhook-outbox-event.entity';
import { WebhookDeliveryFailure } from './entities/webhook-delivery-failure.entity';
import { LoggerService } from '../../common/services/logger.service';
import * as offThreadReads from '../../database/off-thread-reads';
import { MessageDirection } from '../message/entities/message.entity';

const DAY_MS = 24 * 60 * 60 * 1000;

const base = {
  webhookId: 'wh-1',
  sessionId: 'sess-1',
  event: 'message.received',
  idempotencyKey: 'key_wh-1',
  deliveryId: 'del-1',
  payload: { from: '628123456789@c.us' },
};

describe('WebhookOutboxService', () => {
  let repo: { insert: jest.Mock; update: jest.Mock; find: jest.Mock };
  let service: WebhookOutboxService;

  beforeEach(() => {
    repo = {
      insert: jest.fn().mockResolvedValue(undefined),
      update: jest.fn().mockResolvedValue(undefined),
      find: jest.fn().mockResolvedValue([]),
    };
    service = new WebhookOutboxService(repo as never);
  });

  it('records the delivery as pending, carrying the payload a replay needs', async () => {
    await service.open(base);

    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({ ...base, state: 'pending', attempts: 0 }));
  });

  it('treats a duplicate as the replay it is, keeping the existing row', async () => {
    const conflict = Object.assign(new Error('UNIQUE constraint failed'), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
    repo.insert.mockRejectedValue(conflict);

    // A conflict on (webhookId, idempotencyKey) means this delivery is already recorded. Throwing
    // would surface as an unhandled rejection on a fire-and-forget path.
    await expect(service.open(base)).resolves.toBeUndefined();
  });

  it('never lets a repository failure reach a fire-and-forget caller', async () => {
    repo.insert.mockRejectedValue(new Error('disk full'));
    await expect(service.open(base)).resolves.toBeUndefined();

    repo.update.mockRejectedValue(new Error('disk full'));
    await expect(service.close('wh-1', 'key_wh-1', 'dispatched', 'message.received')).resolves.toBeUndefined();
    // countAttempt propagates DB errors so WebhookReconcilerService fails closed, preserves its
    // cursor, and triggers post-outage recovery grace instead of silently skipping rows.
    await expect(service.countAttempt('row-1', 0)).rejects.toThrow('disk full');
  });

  it('retires the payload when recording an outcome, so a settled row stops carrying a message body', async () => {
    await service.close('wh-1', 'key_wh-1', 'dispatched', 'message.received');

    expect(repo.update).toHaveBeenCalledWith(
      { webhookId: 'wh-1', idempotencyKey: 'key_wh-1', event: 'message.received' },
      expect.objectContaining({ state: 'dispatched', payload: null }),
    );
  });

  it('keeps payload when marking queued and excludes already settled rows', async () => {
    await service.markQueued('wh-1', 'key_wh-1', 'job-1', 'message.received');
    expect(repo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        webhookId: 'wh-1',
        idempotencyKey: 'key_wh-1',
        event: 'message.received',
        state: In(['pending', 'queued']),
      }),
      expect.objectContaining({ state: 'queued', deliveryId: 'job-1' }),
    );
    expect((repo.update.mock.calls as unknown[][])[0][1]).not.toHaveProperty('payload');
  });

  it('reverts a matching queued delivery back to pending without reopening settled rows', async () => {
    await service.markPending('wh-1', 'key_wh-1', 'job-1', 'message.received');
    expect(repo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        webhookId: 'wh-1',
        idempotencyKey: 'key_wh-1',
        event: 'message.received',
        state: 'queued',
        deliveryId: 'job-1',
      }),
      { state: 'pending' },
    );

    repo.update.mockRejectedValueOnce(new Error('disk full'));
    await expect(service.markPending('wh-1', 'key_wh-1', 'job-1', 'message.received')).resolves.toBeUndefined();
  });

  it('returns only rows that still carry a payload: a retired row is not replayable', async () => {
    const row = (over: Partial<WebhookOutboxEvent>): WebhookOutboxEvent => ({
      id: 'r',
      ...base,
      attempts: 0,
      state: 'pending',
      lastAttemptAt: null,
      createdAt: new Date(),
      ...over,
    });
    repo.find.mockResolvedValue([row({ id: 'keep' }), row({ id: 'retired', payload: null })]);

    const stale = await service.findStale(new Date(), 50);

    expect(stale.map(r => r.id)).toEqual(['keep']);
  });

  // As when the pass that reads the page is stopped while a reader thread reads the page ahead.
  it('reads no stranded rows once its caller stopped during their read ahead', async () => {
    let stopped = false;
    const warm = jest.spyOn(offThreadReads, 'warmFind').mockImplementation(() => {
      stopped = true;
      return Promise.resolve();
    });
    try {
      await expect(service.findStale(new Date(), 50, undefined, undefined, () => stopped)).resolves.toEqual([]);
      expect(warm).toHaveBeenCalledTimes(1);
      expect(repo.find).not.toHaveBeenCalled();
    } finally {
      warm.mockRestore();
    }
  });

  it('counts an attempt by incrementing the stored number, not by recomputing it', async () => {
    repo.update.mockResolvedValue({ affected: 1 });

    await expect(service.countAttempt('row-1', 2)).resolves.toBe(true);

    expect(repo.update).toHaveBeenCalledWith(
      { id: 'row-1', state: In(['pending', 'queued']), attempts: 2 },
      expect.objectContaining({ attempts: 3 }),
    );
  });

  it('reports a row that is no longer pending, so a stale copy is not replayed', async () => {
    repo.update.mockResolvedValue({ affected: 0 });

    await expect(service.countAttempt('row-1', 2)).resolves.toBe(false);
  });

  it('filters out rows whose lastAttemptAt is still within the cooldown window in findStale()', async () => {
    const ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [WebhookOutboxEvent],
      synchronize: true,
    }).initialize();
    try {
      const outboxRepo = ds.getRepository(WebhookOutboxEvent);
      const outbox = new WebhookOutboxService(outboxRepo);
      const oldCreatedAt = '2026-01-01 00:00:00';
      const insertRow = (id: string, key: string, lastAttemptAt: string | null): Promise<unknown> =>
        ds.query(
          `INSERT INTO webhook_outbox_events (id, webhookId, sessionId, event, idempotencyKey, deliveryId, payload, state, attempts, lastAttemptAt, createdAt)
           VALUES (?, 'wh-1', 'sess-1', 'message.received', ?, ?, '{"from":"a"}', 'pending', 1, ?, ?)`,
          [id, key, `dlv-${key}`, lastAttemptAt, oldCreatedAt],
        );

      await insertRow('00000000-0000-4000-8000-000000000001', 'never-attempted', null);
      await insertRow('00000000-0000-4000-8000-000000000002', 'cooled-down', '2026-01-10T00:00:00.000Z');
      await insertRow('00000000-0000-4000-8000-000000000003', 'in-cooldown', '2026-01-20T00:05:00.000Z');
      await insertRow('00000000-0000-4000-8000-000000000004', 'just-after-boundary', '2026-01-20T00:00:00.001Z');
      await insertRow('00000000-0000-4000-8000-000000000005', 'at-boundary', '2026-01-20T00:00:00.000Z');

      const cutoff = new Date('2026-01-20T00:00:00.000Z');
      const stale = await outbox.findStale(cutoff, 20);
      expect(stale.map(r => r.idempotencyKey)).toEqual(['never-attempted', 'cooled-down', 'at-boundary']);
    } finally {
      await ds.destroy();
    }
  });
});

describe('WebhookOutboxService retention', () => {
  let repo: { find: jest.Mock; delete: jest.Mock; manager: unknown; createQueryBuilder: () => unknown };
  let service: WebhookOutboxService;

  beforeEach(() => {
    repo = {
      find: jest.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }, { id: 'c' }]),
      delete: jest.fn().mockResolvedValue({ affected: 3 }),
      // The dialect the batched prune asks for, and the size read that cuts its statements by payload bytes.
      manager: { connection: { options: { type: 'better-sqlite3' } } },
      createQueryBuilder: () => {
        const sizes = { select: () => sizes, addSelect: () => sizes, whereInIds: () => sizes, getRawMany: () => [] };
        return sizes;
      },
    };
    service = new WebhookOutboxService(repo as never);
  });

  it('prunes settled and legacy null-state rows in two indexed passes, never one that can still be replayed', async () => {
    repo.find.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]).mockResolvedValueOnce([{ id: 'c' }]);
    repo.delete.mockResolvedValueOnce({ affected: 2 }).mockResolvedValueOnce({ affected: 1 });

    const removed = await service.pruneSettled(7);

    expect(removed).toBe(3);
    expect(repo.find).toHaveBeenCalledTimes(2);
    const [pass1Call, pass2Call] = repo.find.mock.calls as unknown as [
      [{ where: { state: { type: string; value?: unknown }; createdAt: { type: string } } }],
      [{ where: { state: { type: string }; createdAt: { type: string } } }],
    ];
    expect(pass1Call[0].where.state.type).toBe('in');
    expect(pass1Call[0].where.state.value).toEqual(['dispatched', 'delivered', 'failed']);
    expect(pass1Call[0].where.createdAt.type).toBe('lessThan');
    expect(pass2Call[0].where.state.type).toBe('isNull');
    expect(pass2Call[0].where.createdAt.type).toBe('lessThan');
    expect(repo.delete).toHaveBeenNthCalledWith(1, ['a', 'b']);
    expect(repo.delete).toHaveBeenNthCalledWith(2, ['c']);
  });

  it('prunes legacy null-state rows older than cutoff in SQLite while preserving pending, queued, and recent rows', async () => {
    const ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [WebhookOutboxEvent],
      synchronize: true,
    }).initialize();
    try {
      const insertRow = (id: string, key: string, state: string | null, daysOld: number): Promise<unknown> =>
        ds.query(
          `INSERT INTO webhook_outbox_events (id, webhookId, sessionId, event, idempotencyKey, deliveryId, payload, state, attempts, createdAt)
           VALUES (?, 'wh-1', 'sess-1', 'message.received', ?, ?, NULL, ?, 0, datetime('now', ?))`,
          [id, key, `dlv-${key}`, state, `-${daysOld} days`],
        );

      await insertRow('00000000-0000-4000-8000-000000000001', 'old-null', null, 14);
      await insertRow('00000000-0000-4000-8000-000000000002', 'old-dispatched', 'dispatched', 14);
      await insertRow('00000000-0000-4000-8000-000000000003', 'old-failed', 'failed', 14);
      await insertRow('00000000-0000-4000-8000-000000000008', 'old-delivered', 'delivered', 14);
      await insertRow('00000000-0000-4000-8000-000000000004', 'old-pending', 'pending', 14);
      await insertRow('00000000-0000-4000-8000-000000000005', 'old-queued', 'queued', 14);
      await insertRow('00000000-0000-4000-8000-000000000006', 'recent-null', null, 1);
      await insertRow('00000000-0000-4000-8000-000000000007', 'recent-dispatched', 'dispatched', 1);
      await insertRow('00000000-0000-4000-8000-000000000009', 'recent-delivered', 'delivered', 1);

      const sqliteService = new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent));
      expect(await sqliteService.pruneSettled(7)).toBe(4);

      const survivors = (await ds.getRepository(WebhookOutboxEvent).find()).map(r => r.idempotencyKey).sort();
      expect(survivors).toEqual(['old-pending', 'old-queued', 'recent-delivered', 'recent-dispatched', 'recent-null']);
    } finally {
      await ds.destroy();
    }
  });

  it('keeps the settled row of a message a handler filed elsewhere while a failed delivery keeps a copy of it', async () => {
    const ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [WebhookOutboxEvent, WebhookDeliveryFailure],
      synchronize: true,
    }).initialize();
    try {
      const engineRef = JSON.stringify({ chatId: '628111@c.us', direction: 'outgoing', author: null });
      const insertRow = (id: string, key: string, moved: boolean): Promise<unknown> =>
        ds.query(
          `INSERT INTO webhook_outbox_events (id, webhookId, sessionId, event, idempotencyKey, deliveryId, payload, state, attempts, createdAt, engineRef)
           VALUES (?, 'wh-1', 'sess-1', 'message.sent', ?, ?, NULL, 'failed', 1, datetime('now', '-14 days'), ?)`,
          [id, key, `dlv-${key}`, moved ? engineRef : null],
        );
      await insertRow('00000000-0000-4000-8000-000000000001', 'moved-kept', true);
      await insertRow('00000000-0000-4000-8000-000000000002', 'moved-gone', true);
      await insertRow('00000000-0000-4000-8000-000000000003', 'plain-kept', false);
      const failures = ds.getRepository(WebhookDeliveryFailure);
      for (const [key, payload] of [
        ['moved-kept', { id: 'M', body: 'first text' }],
        ['moved-gone', null],
        ['plain-kept', { id: 'P', body: 'first text' }],
      ] as const) {
        await failures.insert({
          webhookId: 'wh-1',
          sessionId: 'sess-1',
          event: 'message.sent',
          url: 'https://receiver.example/hook',
          idempotencyKey: key,
          deliveryId: `dlv-${key}`,
          attempts: 1,
          lastError: 'receiver down',
          payload,
        });
      }

      expect(await new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent)).pruneSettled(7)).toBe(2);

      expect((await ds.getRepository(WebhookOutboxEvent).find()).map(r => r.idempotencyKey)).toEqual(['moved-kept']);
    } finally {
      await ds.destroy();
    }
  });

  it('awaits an in-flight prune pass during onModuleDestroy', async () => {
    let releaseFind!: () => void;
    repo.find.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseFind = () => resolve([{ id: 'a' }]);
        }),
    );

    const pruning = service.pruneSettled(7);
    await new Promise(resolve => setImmediate(resolve));

    let destroyed = false;
    const destroyP = Promise.resolve(service.onModuleDestroy()).then(() => {
      destroyed = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(destroyed).toBe(false);

    releaseFind();
    await destroyP;
    await pruning;
    expect(destroyed).toBe(true);
    // Stopped before issuing delete on the batch returned after shutdown began.
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('bounds onModuleDestroy when a prune query hangs', async () => {
    jest.useFakeTimers();
    try {
      repo.find.mockImplementationOnce(() => new Promise(() => undefined));

      void service.pruneSettled(7);
      // The read is out, and hangs, before the shutdown begins.
      await jest.advanceTimersByTimeAsync(0);
      expect(repo.find).toHaveBeenCalledTimes(1);
      let destroyed = false;
      const destroyP = service.onModuleDestroy().then(() => {
        destroyed = true;
      });

      await jest.advanceTimersByTimeAsync(999);
      expect(destroyed).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(destroyed).toBe(true);
      await destroyP;
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  /**
   * One pass deletes at most 100,000 rows. An installation that settles more than that a day never
   * caught up while the next pass waited a whole day, and the table grew without bound.
   */
  it('runs again a minute later while a pass keeps hitting its cap, then waits a day', async () => {
    const rand = jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.useFakeTimers();
    try {
      const prune = jest
        .spyOn(service, 'pruneSettled')
        .mockResolvedValueOnce(100_000)
        .mockResolvedValueOnce(100_000)
        .mockResolvedValue(42);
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
      rand.mockRestore();
      await service.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('drops a pending follow-up pass on destroy', async () => {
    jest.useFakeTimers();
    try {
      const prune = jest.spyOn(service, 'pruneSettled').mockResolvedValue(100_000);

      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(0);
      await service.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(60_000);

      expect(prune).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not follow a failed pass with another one before the next day', async () => {
    const rand = jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.useFakeTimers();
    try {
      const prune = jest
        .spyOn(service, 'pruneSettled')
        .mockResolvedValueOnce(100_000)
        .mockRejectedValue(new Error('database is locked'));
      const error = jest.spyOn(service['logger'], 'error');

      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(prune).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(DAY_MS - 60_001);
      expect(prune).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(prune).toHaveBeenCalledTimes(3);
    } finally {
      rand.mockRestore();
      await service.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('adds randomized jitter to the daily outbox prune interval across replicas', async () => {
    const rand = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const setIntervalSpy = jest.spyOn(global, 'setInterval');
    try {
      service.onModuleInit();
      expect(setIntervalSpy).toHaveBeenCalledWith(
        expect.any(Function),
        DAY_MS + Math.floor(0.5 * DAILY_OUTBOX_PRUNE_JITTER_MS),
      );
      await service.onModuleDestroy();
    } finally {
      setIntervalSpy.mockRestore();
      rand.mockRestore();
    }
  });

  it('does not start a second pass while one is running', async () => {
    let releaseFind!: () => void;
    repo.find.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseFind = () => resolve([]);
        }),
    );

    const first = service.pruneSettled(7);
    await expect(service.pruneSettled(7)).resolves.toBe(0);
    expect(repo.find).toHaveBeenCalledTimes(1);

    releaseFind();
    await first;
  });

  it('refuses a retention window that would let the table grow without bound and rejects malformed values', async () => {
    const prev = process.env.WEBHOOK_OUTBOX_RETENTION_DAYS;
    const pruneSpy = jest.spyOn(service, 'pruneSettled');
    try {
      for (const raw of ['0', '-5', '7d', '1e2', '0x10', '9007199254740992', '   ']) {
        pruneSpy.mockClear();
        process.env.WEBHOOK_OUTBOX_RETENTION_DAYS = raw;
        service.onModuleInit();
        await new Promise(resolve => setImmediate(resolve));
        expect(pruneSpy).toHaveBeenCalledWith(7);
        await service.onModuleDestroy();
      }
      pruneSpy.mockClear();
      process.env.WEBHOOK_OUTBOX_RETENTION_DAYS = '200000000';
      service.onModuleInit();
      await new Promise(resolve => setImmediate(resolve));
      expect(pruneSpy).toHaveBeenCalledWith(36500);
      await service.onModuleDestroy();
    } finally {
      pruneSpy.mockRestore();
      await service.onModuleDestroy();
      if (prev === undefined) delete process.env.WEBHOOK_OUTBOX_RETENTION_DAYS;
      else process.env.WEBHOOK_OUTBOX_RETENTION_DAYS = prev;
    }
  });
});

describe('WebhookOutboxService.openBatch dialect paths', () => {
  it('uses ON CONFLICT DO NOTHING RETURNING on drivers supporting INSERT RETURNING and filters duplicates', async () => {
    const qb = {
      insert: jest.fn().mockReturnThis(),
      into: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      orIgnore: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      updateEntity: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({
        raw: [{ webhookId: 'wh-1', idempotencyKey: 'k1_wh-1' }],
      }),
    };
    const manager = {
      connection: { driver: { isReturningSqlSupported: (kind: string) => kind === 'insert' } },
      getRepository: jest.fn().mockReturnValue({ createQueryBuilder: () => qb }),
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };
    const service = new WebhookOutboxService({} as never);

    const rows = [
      { ...base, webhookId: 'wh-1', idempotencyKey: 'k1_wh-1', deliveryId: 'd1' },
      { ...base, webhookId: 'wh-1', idempotencyKey: 'k1_wh-1', deliveryId: 'd1-dup' },
      { ...base, webhookId: 'wh-2', idempotencyKey: 'k1_wh-2', deliveryId: 'd2' },
    ];
    const inserted = await service.openBatch(rows, manager as never);

    expect(qb.orIgnore).toHaveBeenCalledTimes(1);
    expect(qb.returning).toHaveBeenCalledWith(['webhookId', 'idempotencyKey']);
    expect(qb.updateEntity).toHaveBeenCalledWith(false);
    expect(inserted).toEqual([rows[0]]);
  });

  it('swallows non-conflict errors when called standalone without a transaction manager', async () => {
    const qb = {
      insert: jest.fn().mockReturnThis(),
      into: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      orIgnore: jest.fn().mockReturnThis(),
      updateEntity: jest.fn().mockReturnThis(),
      execute: jest.fn().mockRejectedValue(new Error('disk full')),
    };
    const service = new WebhookOutboxService({
      createQueryBuilder: () => qb,
      manager: { connection: { driver: { isReturningSqlSupported: () => false } } },
    } as never);

    await expect(service.openBatch([base])).resolves.toBeNull();
  });
});

describe('WebhookOutboxService copies of deliveries with no outbox row written', () => {
  const MiB = 1024 * 1024;
  const row = (i: number, payload: Record<string, unknown> = {}) => ({
    webhookId: 'w',
    sessionId: 's',
    event: 'message.received',
    idempotencyKey: `msg_s_${i}_w`,
    deliveryId: `d${i}`,
    payload: { id: String(i), chatId: '628111@c.us', fromMe: false, author: '628222@c.us', body: 'hi', ...payload },
  });
  const losses = (error: jest.SpyInstance) =>
    error.mock.calls
      .map(([, , meta]) => meta as { action?: string; reason?: string; idempotencyKey?: string })
      .filter(meta => meta?.action === 'webhook_copy_lost');
  let service: WebhookOutboxService;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    // No outbox row was written for any of these deliveries.
    service = new WebhookOutboxService({ findOne: () => Promise.resolve(null) } as never);
    warn = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => warn.mockRestore());

  it('hold at most 64 MiB of content, letting the oldest go first, each a logged loss', () => {
    const rows = Array.from({ length: 200 }, (_, i) => row(i, { media: { data: 'x'.repeat(MiB) + i } }));
    service.holdUnwritten(rows);

    const held = rows.filter(r => service.unwrittenCopy(r.webhookId, r.idempotencyKey, r.event));
    const bytes = held.reduce(
      (sum, r) => sum + JSON.stringify(service.unwrittenCopy('w', r.idempotencyKey, r.event)).length,
      0,
    );
    expect(bytes).toBeLessThanOrEqual(64 * MiB);
    expect(held.at(-1)).toBe(rows.at(-1));
    expect(held[0]).not.toBe(rows[0]);
    const shed = rows.length - held.length;
    expect(losses(warn)).toHaveLength(shed);
    expect(losses(warn)[0]).toMatchObject({ reason: 'bytes', idempotencyKey: 'msg_s_0_w' });
  });

  it('let the content of the oldest go past 10,000, keeping what names its message, each a logged loss', async () => {
    service.holdUnwritten(Array.from({ length: 10_001 }, (_, i) => row(i)));

    expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeUndefined();
    expect(service.unwrittenCopy('w', 'msg_s_1_w', 'message.received')).toMatchObject({ body: 'hi' });
    expect(losses(warn)).toEqual([expect.objectContaining({ reason: 'count', idempotencyKey: 'msg_s_0_w' })]);
    // A revoke still reaches it.
    await service.changeUnwrittenForMessage('s', '0', { kind: 'close' });
    await expect(service.currentMessagePayload('w', 'msg_s_0_w', 'message.received')).resolves.toBeNull();
  });

  it('drop a copy with no content past 16 MiB of them to a mark, oldest first, each a logged loss', async () => {
    // What names each message is 1 MiB here, so a copy that let its content go still holds about that much.
    service.holdUnwritten(Array.from({ length: 90 }, (_, i) => row(i, { chatId: `${'x'.repeat(MiB)}${i}` })));

    const reasons = losses(warn).map(({ reason, idempotencyKey }) => [reason, idempotencyKey]);
    expect(reasons.filter(([reason]) => reason === 'dropped')[0]).toEqual(['dropped', 'msg_s_0_w']);
    const shed = reasons.filter(([reason]) => reason === 'bytes').length;
    const dropped = reasons.filter(([reason]) => reason === 'dropped').length;
    expect(shed - dropped).toBeLessThanOrEqual(16);
    expect(shed - dropped).toBeGreaterThanOrEqual(15);
    // A dropped copy keeps only a mark of its message: its delivery is stopped with its own data for the failure row,
    // and with none once a revoke came after.
    await expect(service.currentMessagePayload('w', 'msg_s_0_w', 'message.received')).resolves.toBe('lost');
    expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeUndefined();
    await service.changeUnwrittenForMessage('s', '0', { kind: 'close' });
    await expect(service.currentMessagePayload('w', 'msg_s_0_w', 'message.received')).resolves.toBe('lost');
    expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeNull();
    // The mark holds no bytes of the bound: the copies that let their content go still fill it.
    service.holdUnwritten([row(200, { chatId: `${'x'.repeat(MiB)}200` })]);
    const after = losses(warn).map(({ reason, idempotencyKey }) => [reason, idempotencyKey]);
    expect(after.filter(([reason]) => reason === 'dropped')).toHaveLength(dropped + 1);
    // The newest copy that let its content go is still reached.
    const newestShed = reasons.filter(([reason]) => reason === 'bytes').at(-1)![1]!;
    await service.changeUnwrittenForMessage('s', newestShed.split('_')[2], { kind: 'close' });
    await expect(service.currentMessagePayload('w', newestShed, 'message.received')).resolves.toBeNull();
  });

  it('hold at least 30,000 copies of typical messages once their content was let go', () => {
    const SESSION = '11111111-2222-4333-8444-555555555555';
    const WEBHOOK = '66666666-7777-4888-8999-000000000000';
    service.holdUnwritten(
      Array.from({ length: 40_000 }, (_, i) => ({
        webhookId: WEBHOOK,
        sessionId: SESSION,
        event: 'message.received',
        idempotencyKey: `msg_${SESSION}_false_120363000000000001@g.us_3EB0C431C26A${i}_123456789012345@lid_${WEBHOOK}`,
        deliveryId: `d${i}`,
        payload: {
          id: `false_120363000000000001@g.us_3EB0C431C26A${i}_123456789012345@lid`,
          chatId: '120363000000000001@g.us',
          fromMe: false,
          author: '123456789012345@lid',
          sender: '123456789012345@lid',
          body: 'hi',
        },
        engineRef: {
          chatId: '120363000000000001@g.us',
          direction: MessageDirection.INCOMING,
          author: '123456789012345@lid',
        },
      })),
    );

    expect(losses(warn).filter(({ reason }) => reason === 'dropped')).toEqual([]);
  });

  describe('a copy a change landed on', () => {
    // Later copies whose identity alone is 1 MiB: they pass the content bound, then the ceiling of copies without it.
    const pressure = (): void =>
      service.holdUnwritten(Array.from({ length: 90 }, (_, i) => row(i + 1, { author: `${'a'.repeat(MiB)}${i}` })));
    const changed = async (change: MessageCopyChange): Promise<void> => {
      service.holdUnwritten([row(0, { body: 'secret' })]);
      await service.changeUnwrittenForMessage('s', '0', change);
    };

    it('stays withdrawn past every bound, once a revoke reached it', async () => {
      await changed({ kind: 'close' });
      pressure();
      service.holdUnwritten(Array.from({ length: 10_001 }, (_, i) => row(i + 100)));

      expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeNull();
      await expect(service.currentMessagePayload('w', 'msg_s_0_w', 'message.received')).resolves.toBeNull();
    });

    it.each([
      ['a delete through the API', { kind: 'redact' }, { type: 'revoked', body: '' }],
      ['an edit', { kind: 'rewrite', body: 'edited text' }, { body: 'edited text' }],
    ] as const)('keeps what %s left while copies no change reached can go first', async (_label, change, kept) => {
      await changed(change);
      pressure();
      service.holdUnwritten(Array.from({ length: 10_001 }, (_, i) => row(i + 100)));

      expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toMatchObject(kept);
      expect(losses(warn).filter(({ idempotencyKey }) => idempotencyKey === 'msg_s_0_w')).toEqual([]);
    });

    // Copies whose edits each add 1 MiB: past the byte bound with no copy left that no change landed on.
    const rewrittenPast64MiB = async (): Promise<void> => {
      for (let i = 1; i <= 70; i++) {
        service.holdUnwritten([row(i)]);
        await service.changeUnwrittenForMessage('s', String(i), { kind: 'rewrite', body: 'x'.repeat(MiB) });
      }
    };

    it('withdraws a redacted copy, never sending what it held, once only changed copies are left to bound', async () => {
      await changed({ kind: 'redact' });
      await rewrittenPast64MiB();

      expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeNull();
      await expect(service.currentMessagePayload('w', 'msg_s_0_w', 'message.received')).resolves.toBeNull();
      expect(losses(warn).filter(({ idempotencyKey }) => idempotencyKey === 'msg_s_0_w')).toEqual([
        expect.objectContaining({ reason: 'bytes' }),
      ]);
    });

    it('logs the lost rewrite of a rewritten copy it lets go, once only changed copies are left to bound', async () => {
      await changed({ kind: 'rewrite', body: 'edited text' });
      await rewrittenPast64MiB();

      expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeUndefined();
      expect(losses(warn).filter(({ idempotencyKey }) => idempotencyKey === 'msg_s_0_w')).toEqual([
        expect.objectContaining({ reason: 'rewrite' }),
      ]);
      // What names the message is kept: a revoke still reaches it.
      await service.changeUnwrittenForMessage('s', '0', { kind: 'close' });
      expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeNull();
    });
  });

  describe('once the byte bound let the content go', () => {
    const shed = () => {
      service.holdUnwritten([row(0, { body: 'secret' })]);
      service.holdUnwritten(Array.from({ length: 65 }, (_, i) => row(i + 1, { media: { data: 'x'.repeat(MiB) } })));
      expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeUndefined();
    };

    it('send what the delivery holds when no change reaches it', async () => {
      shed();

      await expect(service.currentMessagePayload('w', 'msg_s_0_w', 'message.received')).resolves.toBeUndefined();
    });

    it.each([
      ['a revoke', { kind: 'close' }],
      ['a delete through the API', { kind: 'redact' }],
    ] as const)('withdraw the delivery once %s reaches it, by what still names the message', async (_label, change) => {
      shed();
      const judged: unknown[] = [];

      await service.changeUnwrittenForMessage('s', '0', change, payload => {
        judged.push(payload);
        return Promise.resolve(true);
      });

      expect(judged).toEqual([{ id: '0', chatId: '628111@c.us', fromMe: false, author: '628222@c.us' }]);
      await expect(service.currentMessagePayload('w', 'msg_s_0_w', 'message.received')).resolves.toBeNull();
      expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeNull();
    });

    it('log the lost rewrite of an edit that reaches it, and leave the delivery as it is', async () => {
      shed();

      await service.changeUnwrittenForMessage('s', '0', { kind: 'rewrite', body: 'edited' });

      expect(losses(warn).at(-1)).toMatchObject({ reason: 'rewrite', idempotencyKey: 'msg_s_0_w' });
      await expect(service.currentMessagePayload('w', 'msg_s_0_w', 'message.received')).resolves.toBeUndefined();
    });
  });
});

describe('WebhookOutboxService copies of queued deliveries, across a restart', () => {
  const MiB = 1024 * 1024;
  let dir: string;
  let journal: RecoveryJournal;
  let service: WebhookOutboxService;
  const repo = { findOne: () => Promise.resolve(null) } as never;
  const row = (i: number, payload: Record<string, unknown> = {}) => ({
    webhookId: 'w',
    sessionId: 's',
    event: 'message.received',
    idempotencyKey: `msg_s_${i}_w`,
    deliveryId: `d${i}`,
    payload: { id: String(i), chatId: '628111@c.us', fromMe: false, type: 'text', body: 'secret', ...payload },
  });
  const queued = (...rows: Array<ReturnType<typeof row>>): void => {
    service.holdUnwritten(rows);
    for (const r of rows) service.queuedUnwritten(r.webhookId, r.idempotencyKey, r.deliveryId, r.event);
  };
  const restart = (): void => {
    journal.close();
    journal = new RecoveryJournal(journal.path);
    service = new WebhookOutboxService(repo, journal);
  };

  beforeEach(() => {
    jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    dir = mkdtempSync(join(tmpdir(), 'outbox-journal-'));
    journal = new RecoveryJournal(join(dir, 'journal.jsonl'));
    service = new WebhookOutboxService(repo, journal);
  });

  afterEach(() => {
    journal.close();
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('journals a copy only once its delivery is queued, with what a change left of it by then', async () => {
    service.holdUnwritten([row(0), row(1)]);
    await service.changeUnwrittenForMessage('s', '0', { kind: 'redact' });
    service.queuedUnwritten('w', 'msg_s_0_w', 'd0', 'message.received');
    service.queuedUnwritten('w', 'never held', 'd9', 'message.received');

    restart();

    expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toMatchObject({ type: 'revoked', body: '' });
    expect(service.unwrittenCopy('w', 'msg_s_1_w', 'message.received')).toBeUndefined();
    expect(service.queuedCopies()).toEqual([
      {
        webhookId: 'w',
        idempotencyKey: 'msg_s_0_w',
        event: 'message.received',
        deliveryId: 'd0',
        change: expect.objectContaining({ type: 'revoked', body: '' }) as unknown,
      },
    ]);
  });

  it.each([
    ['withdrawn by a revoke', { kind: 'close' }, null],
    [
      'rewritten by an edit',
      { kind: 'rewrite', body: 'edited text' },
      expect.objectContaining({ body: 'edited text' }),
    ],
  ] as const)('restores a copy %s as the change left it', async (_label, change, kept) => {
    queued(row(0));
    await service.changeUnwrittenForMessage('s', '0', change);

    restart();

    expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toEqual(kept);
  });

  it('restores a copy whose content was let go as such, which a revoke still withdraws', async () => {
    queued(row(0));
    queued(...Array.from({ length: 65 }, (_, i) => row(i + 1, { media: { data: 'x'.repeat(MiB) } })));
    expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeUndefined();

    restart();

    expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeUndefined();
    await service.changeUnwrittenForMessage('s', '0', { kind: 'close' });
    expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeNull();
  });

  it('restores a copy a bound dropped as a mark, which a revoke after it keeps off the failure row', async () => {
    queued(row(0));
    // Newer copies whose identity alone is 1 MiB: past the content bound, then past the bound of copies with none.
    queued(...Array.from({ length: 90 }, (_, i) => row(i + 1, { chatId: `${'x'.repeat(MiB)}${i}` })));
    expect(await service.currentMessagePayload('w', 'msg_s_0_w', 'message.received')).toBe('lost');

    restart();

    expect(await service.currentMessagePayload('w', 'msg_s_0_w', 'message.received')).toBe('lost');
    expect(service.queuedCopies()[0]).toEqual({
      webhookId: 'w',
      idempotencyKey: 'msg_s_0_w',
      event: 'message.received',
      deliveryId: 'd0',
      lost: 'kept',
    });
    await service.changeUnwrittenForMessage('s', '0', { kind: 'close' });

    restart();

    expect(service.unwrittenCopy('w', 'msg_s_0_w', 'message.received')).toBeNull();
    expect(service.queuedCopies()[0]).toMatchObject({ deliveryId: 'd0', lost: 'taken' });
  });

  it('finds the jobs of the copies it restored by their message, a withdrawn one included', async () => {
    queued(row(0), row(1));
    await service.changeUnwrittenForMessage('s', '0', { kind: 'close' });

    restart();

    expect(service.queuedCopiesOf('s', '0')).toEqual([['d0', false]]);
    expect(service.queuedCopiesOf('s', '1')).toEqual([['d1', false]]);
  });

  it('forgets a copy with its delivery, and lets go of one it cannot read back', () => {
    queued(row(0), row(1));
    service.forgetUnwritten('w', 'msg_s_1_w', 'message.received');
    journal.close();
    appendFileSync(journal.path, `${JSON.stringify({ l: 'copy', k: 'w\u0000bad', v: { s: 's' } })}\n`);

    restart();

    expect(service.queuedCopies().map(copy => copy.idempotencyKey)).toEqual(['msg_s_0_w']);
    service.forgetUnwritten('w', 'msg_s_0_w', 'message.received');
    expect(readFileSync(journal.path, 'utf8')).toBe('');
  });
});

describe('WebhookOutboxService copies of queued deliveries, by message', () => {
  let service: WebhookOutboxService;
  let changed: jest.Mock;
  const row = (i: number, event = 'message.received') => ({
    webhookId: 'w',
    sessionId: 's',
    event,
    idempotencyKey: `${event === 'message.edited' ? 'edit' : 'msg'}_s_${i}_w`,
    deliveryId: `d${i}`,
    payload:
      event === 'message.edited'
        ? { messageId: 'M', chatId: '628111@c.us', fromMe: false, body: `edit ${i}` }
        : { id: 'M', chatId: '628111@c.us', fromMe: false, type: 'text', body: 'secret' },
  });

  beforeEach(() => {
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    service = new WebhookOutboxService({ findOne: () => Promise.resolve(null) } as never);
    changed = jest.fn();
    service.onQueuedCopyChanged(changed);
  });

  afterEach(() => jest.restoreAllMocks());

  it('finds the jobs of a message, an edit event apart, a withdrawn copy included, and forgets one let go', async () => {
    service.holdUnwritten([row(0), row(1, 'message.edited'), row(2)]);
    service.queuedUnwritten('w', 'msg_s_0_w', 'd0', 'message.received');
    service.queuedUnwritten('w', 'edit_s_1_w', 'd1', 'message.edited');
    await service.changeUnwrittenForMessage('s', 'M', { kind: 'close' });

    expect(service.queuedCopiesOf('s', 'M')).toEqual([
      ['d0', false],
      ['d1', true],
    ]);
    service.forgetUnwritten('w', 'msg_s_0_w', 'message.received');
    expect(service.queuedCopiesOf('s', 'M')).toEqual([['d1', true]]);
    expect(service.queuedCopiesOf('s', 'other')).toEqual([]);
  });

  it('tells a change that reached a copy before its job was queued, once it is queued, and answers its message', async () => {
    service.holdUnwritten([row(0), row(2)]);
    await service.changeUnwrittenForMessage('s', 'M', { kind: 'redact' });
    expect(changed).not.toHaveBeenCalled();

    expect(service.queuedUnwritten('w', 'msg_s_0_w', 'd0', 'message.received')).toEqual({
      sessionId: 's',
      messageId: 'M',
    });
    expect(service.queuedUnwritten('w', 'nothing kept', 'd9', 'message.received')).toBeUndefined();

    expect(changed).toHaveBeenCalledWith('d0', expect.objectContaining({ type: 'revoked', body: '' }));
    expect(service.queuedCopies()).toEqual([
      expect.objectContaining({ deliveryId: 'd0', change: expect.objectContaining({ body: '' }) as unknown }),
    ]);
  });

  describe('once a bound dropped the copy', () => {
    // Newer copies whose identity alone is 1 MiB: past the content bound, then past the bound of copies with none.
    const pressure = (): void =>
      service.holdUnwritten(
        Array.from({ length: 90 }, (_, i) => ({
          ...row(i + 10),
          idempotencyKey: `msg_other_${i}_w`,
          payload: { id: `P-${i}`, author: `${'a'.repeat(1024 * 1024)}${i}` },
        })),
      );

    it('tells the job it was dropped, then that a change of its message came after; an edit event takes no edit', async () => {
      service.holdUnwritten([row(0), row(1, 'message.edited')]);
      service.queuedUnwritten('w', 'msg_s_0_w', 'd0', 'message.received');
      service.queuedUnwritten('w', 'edit_s_1_w', 'd1', 'message.edited');
      pressure();

      expect(changed.mock.calls).toEqual([
        ['d0', null, 'kept'],
        ['d1', null, 'kept'],
      ]);
      await service.changeUnwrittenForMessage('s', 'M', { kind: 'rewrite', body: 'edited' });
      await service.changeUnwrittenForMessage('s', 'other', { kind: 'close' });
      expect(changed.mock.calls.slice(2)).toEqual([['d0', null, 'taken']]);
      await service.changeUnwrittenForMessage('s', 'M', { kind: 'close' });
      expect(changed.mock.calls.slice(3)).toEqual([['d1', null, 'taken']]);
    });

    it('tells a job queued after the drop that it was dropped', () => {
      service.holdUnwritten([row(0)]);
      pressure();

      service.queuedUnwritten('w', 'msg_s_0_w', 'd0', 'message.received');

      expect(changed).toHaveBeenCalledWith('d0', null, 'kept');
    });

    it('lets the mark go with its delivery, unless a queued job still reads it', () => {
      service.holdUnwritten([row(0), row(2)]);
      service.queuedUnwritten('w', 'msg_s_2_w', 'd2', 'message.received');
      pressure();

      service.forgetUnqueued('w', 'msg_s_0_w', 'message.received');
      service.forgetUnqueued('w', 'msg_s_2_w', 'message.received');

      expect(service.hasUnwritten('w', 'msg_s_0_w', 'message.received')).toBe(false);
      expect(service.hasUnwritten('w', 'msg_s_2_w', 'message.received')).toBe(true);
    });
  });

  it('tells the change a later change makes, and what a held message holds', async () => {
    service.holdUnwritten([row(0)]);
    service.queuedUnwritten('w', 'msg_s_0_w', 'd0', 'message.received');
    expect(service.queuedCopies()).toEqual([expect.not.objectContaining({ change: expect.anything() as unknown })]);

    await service.changeUnwrittenForMessage('s', 'M', { kind: 'close' });
    service.holdMessage('s', 'M', 'revoke');

    expect(changed).toHaveBeenCalledWith('d0', null);
    expect(service.messageHold('s', 'M')).toBe('revoke');
    expect(service.messageHold('s', 'other')).toBeUndefined();
    expect(service.queuedCopies()).toEqual([expect.objectContaining({ deliveryId: 'd0', change: null })]);
  });
});

describe('WebhookOutboxService deliveries of a message that goes by two ids', () => {
  // WhatsApp moved the chat of the message from the phone number to the lid, and its id names the chat.
  const older = 'true_628111@c.us_3EB0';
  const newer = 'true_999555@lid_3EB0';
  const key = (id: string): string => `msg_s_${id}_w`;
  const editOf = (messageId: string) => ({ sessionId: 's', event: 'message.edited', data: { messageId } });
  let service: WebhookOutboxService;

  beforeEach(() => {
    service = new WebhookOutboxService({ findOne: () => Promise.resolve(null) } as never);
  });

  it.each([
    ['older', older, newer],
    ['newer', newer, older],
  ])('holds those under either id for a change kept under the %s one, until it is let go', (_which, kept, other) => {
    service.holdMessage('s', kept, 'copies');
    for (const id of [older, newer]) {
      expect(service.isMessageHeld(key(id), 'w')).toBe(true);
      expect(service.messageHold('s', id)).toBe('copies');
      expect(service.isMessageHeld(`edit_s_${id}_1_w`, 'w', editOf(id))).toBe(false);
    }

    service.holdMessage('s', kept, 'revoke');
    for (const id of [older, newer]) expect(service.isMessageHeld(`edit_s_${id}_1_w`, 'w', editOf(id))).toBe(true);

    service.holdMessage('s', other, false);
    for (const id of [older, newer]) expect(service.isMessageHeld(key(id), 'w')).toBe(false);
  });

  it('holds no delivery of another message, another direction or another session', () => {
    service.holdMessage('s', older, 'revoke');

    for (const other of ['true_999555@lid_3EB1', 'false_999555@lid_3EB0', 'true_120363@g.us_3EB0', '3EB0']) {
      expect(service.isMessageHeld(key(other), 'w')).toBe(false);
    }
    expect(service.isMessageHeld(`msg_t_${newer}_w`, 'w')).toBe(false);
  });

  it('finds its queued jobs by either id', () => {
    const data = { id: older, chatId: '628111@c.us', fromMe: true, type: 'text', body: 'hi' };
    service.holdUnwritten([
      {
        webhookId: 'w',
        sessionId: 's',
        event: 'message.sent',
        idempotencyKey: key(older),
        deliveryId: 'd',
        payload: data,
      },
    ]);
    service.queuedUnwritten('w', key(older), 'd', 'message.sent');

    for (const id of [older, newer]) expect(service.queuedCopiesOf('s', id)).toEqual([['d', false]]);
    service.forgetUnwritten('w', key(older), 'message.sent');
    for (const id of [older, newer]) expect(service.queuedCopiesOf('s', id)).toEqual([]);
  });
});

it('drops ordinary image eligibility from edited and redacted pending deliveries', () => {
  const image = { type: 'image', body: 'before', ordinaryImageEligible: true };
  expect(editedMessagePayload(image, 'after')).toEqual({ type: 'image', body: 'after', edited: true });
  expect(redactedMessagePayload(image)).toEqual({ type: 'revoked', body: '' });
  expect(image.ordinaryImageEligible).toBe(true);
});

describe('redactedMessagePayload', () => {
  it('drops the ad attribution and the AI flag with the content of a message deleted through the API', () => {
    const redacted = redactedMessagePayload({
      id: 'M',
      chatId: '628111@c.us',
      type: 'text',
      body: "Hi, I'd like more information",
      adReferral: { sourceType: 'ad', sourceId: '120000000000000001', ctwaClid: 'ExampleClickId' },
      isAiGenerated: true,
    });

    expect(redacted).toEqual({ id: 'M', chatId: '628111@c.us', type: 'revoked', body: '' });
  });
});

describe('WebhookOutboxService Note-to-Self event isolation (SQLite)', () => {
  let ds: DataSource;
  let outbox: WebhookOutboxService;

  beforeEach(async () => {
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [WebhookOutboxEvent],
      synchronize: true,
    }).initialize();
    outbox = new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent));
  });

  afterEach(async () => {
    await outbox.onModuleDestroy();
    await ds.destroy();
  });

  it('scopes markQueued, markPending, updatePendingPayload, and close by event so message.sent never mutates message.received', async () => {
    const key = 'msg_sess-1_NOTE-1_wh-1';
    const recvRow = {
      webhookId: 'wh-1',
      sessionId: 'sess-1',
      event: 'message.received',
      idempotencyKey: key,
      deliveryId: 'del-recv',
      payload: { id: 'NOTE-1', body: 'hello self', fromMe: true },
    };
    const sentRow = {
      ...recvRow,
      event: 'message.sent',
      deliveryId: 'del-sent',
    };

    expect(await outbox.openBatch([recvRow])).toEqual([recvRow]);
    expect(await outbox.openBatch([sentRow])).toEqual([]);

    // message.sent marking queued, reverting pending, updating payload, or closing must leave message.received untouched.
    await outbox.markQueued('wh-1', key, 'del-sent', 'message.sent');
    let stored = await ds.getRepository(WebhookOutboxEvent).findOneByOrFail({ webhookId: 'wh-1', idempotencyKey: key });
    expect(stored.state).toBe('pending');
    expect(stored.deliveryId).toBe('del-recv');

    await outbox.markQueued('wh-1', key, 'del-recv', 'message.received');
    await outbox.markPending('wh-1', key, 'del-recv', 'message.sent');
    stored = await ds.getRepository(WebhookOutboxEvent).findOneByOrFail({ webhookId: 'wh-1', idempotencyKey: key });
    expect(stored.state).toBe('queued');

    expect(await outbox.updatePendingPayload('wh-1', key, { id: 'NOTE-1', body: 'wrong' }, 'message.sent')).toBe(false);
    await outbox.close('wh-1', key, 'dispatched', 'message.sent');
    stored = await ds.getRepository(WebhookOutboxEvent).findOneByOrFail({ webhookId: 'wh-1', idempotencyKey: key });
    expect(stored.state).toBe('queued');
    expect(stored.payload).toMatchObject({ body: 'hello self' });

    // Closing with the owning event retires the DB row.
    await outbox.close('wh-1', key, 'dispatched', 'message.received');
    stored = await ds.getRepository(WebhookOutboxEvent).findOneByOrFail({ webhookId: 'wh-1', idempotencyKey: key });
    expect(stored.state).toBe('dispatched');
    expect(stored.payload).toBeNull();
  });

  it('findCrossEventConflicts returns only message-delivery rows owned in DB by a different event', async () => {
    const key1 = 'msg_sess-1_NOTE-2_wh-1';
    const key2 = 'msg_sess-1_DUP-1_wh-1';
    const qrKey = 'qr_sess-1_wh-1';
    await outbox.openBatch([
      {
        webhookId: 'wh-1',
        sessionId: 'sess-1',
        event: 'message.received',
        idempotencyKey: key1,
        deliveryId: 'd1',
        payload: { id: 'NOTE-2', body: 'hi' },
      },
      {
        webhookId: 'wh-1',
        sessionId: 'sess-1',
        event: 'message.received',
        idempotencyKey: key2,
        deliveryId: 'd2',
        payload: { id: 'DUP-1', body: 'hi' },
      },
      {
        webhookId: 'wh-1',
        sessionId: 'sess-1',
        event: 'session.qr',
        idempotencyKey: qrKey,
        deliveryId: 'd3',
        payload: { qr: 'abc' },
      },
    ]);

    const sentConflict = {
      webhookId: 'wh-1',
      sessionId: 'sess-1',
      event: 'message.sent',
      idempotencyKey: key1,
      deliveryId: 'd1-sent',
      payload: { id: 'NOTE-2', body: 'hi' },
    };
    const sameEventDup = {
      webhookId: 'wh-1',
      sessionId: 'sess-1',
      event: 'message.received',
      idempotencyKey: key2,
      deliveryId: 'd2-dup',
      payload: { id: 'DUP-1', body: 'hi' },
    };
    const nonMessageEvent = {
      webhookId: 'wh-1',
      sessionId: 'sess-1',
      event: 'session.status',
      idempotencyKey: qrKey,
      deliveryId: 'd3-other',
      payload: { status: 'ready' },
    };

    const conflicts = await outbox.findCrossEventConflicts([sentConflict, sameEventDup, nonMessageEvent]);
    expect(conflicts).toEqual([sentConflict]);
  });

  it('guards changeUnwrittenForMessage against concurrent close, redact, and boundShed across async predicates and filters', async () => {
    const key1 = 'msg_sess-1_m-race-1_wh-1';
    const key2 = 'msg_sess-1_m-race-2_wh-1';
    const key3 = 'msg_sess-1_m-race-3_wh-1';
    outbox.holdUnwritten([
      {
        webhookId: 'wh-1',
        sessionId: 'sess-1',
        event: 'message.received',
        idempotencyKey: key1,
        deliveryId: 'del-1',
        payload: { id: 'm-race-1', body: 'orig 1' },
      },
      {
        webhookId: 'wh-1',
        sessionId: 'sess-1',
        event: 'message.received',
        idempotencyKey: key2,
        deliveryId: 'del-2',
        payload: { id: 'm-race-2', body: 'orig 2' },
      },
      {
        webhookId: 'wh-1',
        sessionId: 'sess-1',
        event: 'message.received',
        idempotencyKey: key3,
        deliveryId: 'del-3',
        payload: { id: 'm-race-3', body: 'orig 3' },
      },
    ]);

    // Case 1: copy is dropped to lost='kept' while shouldApply awaits -> no TypeError and transitions to 'taken'.
    const lostEvents: Array<[string, Record<string, unknown> | null, 'kept' | 'taken' | undefined]> = [];
    outbox.onQueuedCopyChanged((deliveryId, data, lost) => lostEvents.push([deliveryId, data, lost]));
    outbox.queuedUnwritten('wh-1', key1, 'del-1', 'message.received');
    await outbox.changeUnwrittenForMessage('sess-1', 'm-race-1', { kind: 'rewrite', body: 'edited 1' }, () => {
      const internal = outbox as unknown as { unwritten: Map<string, { lost?: string; data: unknown }> };
      const entry = internal.unwritten.get(`wh-1\0${key1}\0message.received`)!;
      entry.lost = 'kept';
      entry.data = null;
      return Promise.resolve(true);
    });
    expect(outbox.unwrittenCopy('wh-1', key1, 'message.received')).toBeNull();
    expect(lostEvents).toContainEqual(['del-1', null, 'taken']);

    // Case 2: concurrent close withdraws copy while passes awaits -> rewrite must not resurrect it.
    await outbox.changeUnwrittenForMessage(
      'sess-1',
      'm-race-2',
      { kind: 'rewrite', body: 'edited 2' },
      undefined,
      async () => {
        await outbox.changeUnwrittenForMessage('sess-1', 'm-race-2', { kind: 'close' });
        return true;
      },
    );
    expect(outbox.unwrittenCopy('wh-1', key2, 'message.received')).toBeNull();

    // Case 3: concurrent redact replaces copy with deleted placeholder while passes awaits -> rewrite must not un-redact it.
    await outbox.changeUnwrittenForMessage(
      'sess-1',
      'm-race-3',
      { kind: 'rewrite', body: 'edited 3' },
      undefined,
      async () => {
        await outbox.changeUnwrittenForMessage('sess-1', 'm-race-3', { kind: 'redact' });
        return true;
      },
    );
    expect(outbox.unwrittenCopy('wh-1', key3, 'message.received')).toMatchObject({
      id: 'm-race-3',
      type: 'revoked',
      body: '',
    });
  });
});
