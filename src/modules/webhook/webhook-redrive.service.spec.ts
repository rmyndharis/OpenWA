import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { DataSource, Repository, SelectQueryBuilder } from 'typeorm';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Webhook } from './entities/webhook.entity';
import { WebhookDeliveryFailure } from './entities/webhook-delivery-failure.entity';
import { WebhookDeliveryService } from './webhook-delivery.service';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  MAX_CONCURRENT_WEBHOOK_REDRIVES,
  MAX_QUEUED_WEBHOOK_REDRIVES,
  MAX_WEBHOOK_REDRIVE_LIMIT,
  WebhookRedriveService,
} from './webhook-redrive.service';
import { MAX_TIMER_MS } from '../../common/services/shutdown-budget';
import * as offThreadReads from '../../database/off-thread-reads';
import { recordWebhookDeliveryFailure } from './utils/record-delivery-failure';
import { WebhooksListController } from './webhooks-list.controller';
import { WebhookService } from './webhook.service';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import type { ApiKey } from '../auth/entities/api-key.entity';

describe('WebhookRedriveService', () => {
  let ds: DataSource;
  let failures: Repository<WebhookDeliveryFailure>;
  let webhooks: Repository<Webhook>;
  let primary: Webhook;
  let otherSession: Webhook;
  let retentionHours: number;
  let drainMs: number;
  let delivery: {
    redeliver: jest.MockedFunction<WebhookDeliveryService['redeliver']>;
    isMessageHeld: jest.MockedFunction<WebhookDeliveryService['isMessageHeld']>;
  };
  let service: WebhookRedriveService;

  const addFailure = (overrides: Partial<WebhookDeliveryFailure> = {}): Promise<WebhookDeliveryFailure> =>
    failures.save(
      failures.create({
        webhookId: primary.id,
        sessionId: primary.sessionId,
        event: 'message.received',
        url: primary.url,
        idempotencyKey: randomUUID(),
        deliveryId: randomUUID(),
        attempts: 3,
        lastStatusCode: 503,
        lastError: 'HTTP 503: receiver unavailable',
        payload: { id: 'msg-1', body: 'hi' },
        createdAt: new Date(Date.now() - 60_000),
        ...overrides,
      }),
    );

  beforeEach(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Webhook, WebhookDeliveryFailure],
      synchronize: true,
    });
    await ds.initialize();
    failures = ds.getRepository(WebhookDeliveryFailure);
    webhooks = ds.getRepository(Webhook);
    for (const id of ['sess-1', 'sess-2']) {
      await ds.getRepository(Session).save({ id, name: id, status: SessionStatus.READY, config: {} });
    }
    [primary, otherSession] = await webhooks.save(
      ['sess-1', 'sess-2'].map(sessionId =>
        webhooks.create({
          sessionId,
          url: `https://${sessionId}.example/h`,
          events: ['message.received'],
          active: true,
          retryCount: 3,
        }),
      ),
    );
    retentionHours = 24;
    drainMs = 5000;
    delivery = {
      isMessageHeld: jest.fn<
        ReturnType<WebhookDeliveryService['isMessageHeld']>,
        Parameters<WebhookDeliveryService['isMessageHeld']>
      >(() => false),
      redeliver: jest.fn<
        ReturnType<WebhookDeliveryService['redeliver']>,
        Parameters<WebhookDeliveryService['redeliver']>
      >(async (webhook, sessionId, event, key, data) => {
        // A preflight refusal (a body over the payload cap after the hooks): reported as failed, with
        // nothing recorded, so the row keeps the attempt count it had.
        if (data.refuse === true) return 'failed';
        if (data.fail === true) {
          const recorded = await recordWebhookDeliveryFailure(
            failures,
            { error: jest.fn() },
            {
              webhookId: webhook.id,
              sessionId,
              event,
              idempotencyKey: key,
              url: webhook.url,
              attempts: 1,
              lastStatusCode: 503,
              lastError: 'HTTP 503: receiver unavailable',
              payload: data,
            },
          );
          return recorded === null ? 'unrecorded' : 'failed';
        }
        await failures.delete({ webhookId: webhook.id, idempotencyKey: key });
        return 'delivered';
      }),
    };
    service = new WebhookRedriveService(
      webhooks,
      failures,
      delivery as unknown as WebhookDeliveryService,
      {
        get: (key: string) => (key === 'webhook.shutdownDrainMs' ? drainMs : retentionHours),
      } as unknown as ConfigService,
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await ds.destroy();
  });

  it('replays the stored payload and key with one attempt, and removes the delivered row', async () => {
    const row = await addFailure();

    expect(await service.redrive({})).toEqual({
      redriven: 1,
      delivered: 1,
      enqueued: 0,
      failed: 0,
      skipped: 0,
      remaining: 0,
    });
    expect(delivery.redeliver).toHaveBeenCalledWith(
      expect.objectContaining({ id: primary.id }),
      row.sessionId,
      row.event,
      row.idempotencyKey,
      row.payload,
      { singleAttempt: true, fromKeptCopy: true },
    );
    expect(await failures.count()).toBe(0);
    expect(await service.redrive({})).toMatchObject({ delivered: 0, remaining: 0 });
  });

  it('counts a replay the delivery path refused before sending, so that row does not head every batch', async () => {
    const refused = await addFailure({ attempts: 1, payload: { id: 'big', refuse: true } });
    const other = await addFailure({ attempts: 1, createdAt: new Date(Date.now() - 30_000) });

    expect(await service.redrive({ limit: 1 })).toMatchObject({ failed: 1, remaining: 2 });
    // The recorder raised nothing for a refusal, so the redrive counts the attempt itself, once.
    expect((await failures.findOneByOrFail({ id: refused.id })).attempts).toBe(2);

    await service.redrive({ limit: 1 });
    expect(delivery.redeliver.mock.calls.map(call => call[3])).toEqual([refused.idempotencyKey, other.idempotencyKey]);
  });

  it('raises the attempts of a replay the recorder already counted by one, not two', async () => {
    const row = await addFailure({ attempts: 3, payload: { id: 'm', fail: true } });
    await service.redrive({});
    expect((await failures.findOneByOrFail({ id: row.id })).attempts).toBe(4);
  });

  it('moves a cancelled replay behind other rows without discarding its retained payload', async () => {
    const cancelled = await addFailure({ attempts: 1, payload: { id: 'cancelled' } });
    const next = await addFailure({ attempts: 1, createdAt: new Date(Date.now() - 30_000) });
    const deliver = delivery.redeliver.getMockImplementation()!;
    delivery.redeliver.mockImplementation((...args) =>
      args[3] === cancelled.idempotencyKey ? Promise.resolve('cancelled') : deliver(...args),
    );

    expect(await service.redrive({ limit: 1 })).toMatchObject({ skipped: 1, failed: 0, remaining: 2 });
    expect(await service.redrive({ limit: 1 })).toMatchObject({ delivered: 1, skipped: 0, remaining: 1 });
    expect(delivery.redeliver.mock.calls.map(call => call[3])).toEqual([cancelled.idempotencyKey, next.idempotencyKey]);
    const retained = await failures
      .createQueryBuilder('failure')
      .addSelect('failure.payload')
      .where('failure.id = :id', { id: cancelled.id })
      .getOneOrFail();
    expect(retained).toMatchObject({
      attempts: 2,
      payload: cancelled.payload,
      idempotencyKey: cancelled.idempotencyKey,
    });
  });

  it('reads each retained payload only as its replay starts, never the whole batch at once', async () => {
    for (let i = 0; i < 6; i++) await addFailure({ payload: { id: `m${i}`, body: 'x'.repeat(200) } });
    const statements: string[] = [];
    jest.spyOn(ds.logger, 'logQuery').mockImplementation(query => void statements.push(query));

    await service.redrive({});

    // A batch holds up to 500 rows but runs four replays at a time; loading the bodies with the batch
    // held every one of them in memory for the whole call.
    const selectList = (statement: string) => /^SELECT\s+(.*?)\s+FROM\s/is.exec(statement)?.[1] ?? '';
    const payloadReads = statements.filter(
      statement => /webhook_delivery_failures/i.test(statement) && /payload/i.test(selectList(statement)),
    );
    expect(payloadReads).toHaveLength(6);
    expect(delivery.redeliver).toHaveBeenCalledTimes(6);
  });

  it('skips a row that lost its copy between the batch and its replay, without sending an empty event', async () => {
    const rows: WebhookDeliveryFailure[] = [];
    for (let i = 0; i < 5; i++) {
      rows.push(await addFailure({ createdAt: new Date(Date.now() - 120_000 + i * 1000), payload: { id: `m${i}` } }));
    }
    // Four replays run at once, so the fifth row's body is read only after one of them ends. Remove it from
    // inside the first replay, the way a second node or the payload retention sweep would.
    delivery.redeliver.mockImplementationOnce(async (webhook, _sessionId, _event, key) => {
      await failures.delete({ id: rows[4].id });
      await failures.delete({ webhookId: webhook.id, idempotencyKey: key });
      return 'delivered';
    });

    expect(await service.redrive({})).toEqual({
      redriven: 4,
      delivered: 4,
      enqueued: 0,
      failed: 0,
      skipped: 1,
      remaining: 0,
    });
    expect(delivery.redeliver).toHaveBeenCalledTimes(4);
    expect(delivery.redeliver.mock.calls.map(call => call[3])).not.toContain(rows[4].idempotencyKey);
  });

  it('skips a row whose message is held without delivering or bumping attempts', async () => {
    const heldKey = `msg_${primary.sessionId}_m-held_${primary.id}`;
    const heldRow = await addFailure({
      idempotencyKey: heldKey,
      attempts: 3,
      payload: { id: 'm-held', body: 'secret' },
    });
    const normalRow = await addFailure({ payload: { id: 'm-ok', body: 'ok' } });
    delivery.isMessageHeld.mockImplementation(key => key === heldKey);

    const res = await service.redrive({});

    expect(res).toEqual({
      redriven: 1,
      delivered: 1,
      enqueued: 0,
      failed: 0,
      skipped: 1,
      remaining: 0,
    });
    expect(delivery.isMessageHeld).toHaveBeenCalledWith(heldKey, primary.id, {
      sessionId: primary.sessionId,
      event: 'message.received',
      data: { id: 'm-held', body: 'secret' },
    });
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(delivery.redeliver.mock.calls[0][3]).toBe(normalRow.idempotencyKey);
    expect((await failures.findOneByOrFail({ id: heldRow.id })).attempts).toBe(3);
  });

  it('walks past multiple held rows to redrive unheld rows behind them and lets drain loops terminate cleanly', async () => {
    const baseTime = Date.now() - 120_000;
    const heldKeys = new Set<string>();
    const heldIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const key = `msg_${primary.sessionId}_m-held-${i}_${primary.id}`;
      heldKeys.add(key);
      const row = await addFailure({
        idempotencyKey: key,
        attempts: 1,
        createdAt: new Date(baseTime + i * 1000),
        payload: { id: `m-held-${i}`, body: 'held' },
      });
      heldIds.push(row.id);
    }
    const unheldRows = [];
    for (let i = 0; i < 3; i++) {
      unheldRows.push(
        await addFailure({
          attempts: 1,
          createdAt: new Date(baseTime + (5 + i) * 1000),
          payload: { id: `m-ok-${i}`, body: 'ok' },
        }),
      );
    }
    delivery.isMessageHeld.mockImplementation(key => heldKeys.has(key));

    // Drain loop with limit: 2 must deliver all 3 unheld rows behind the 5 held rows and stop at remaining: 0.
    let iterations = 0;
    let remaining = 1;
    let totalDelivered = 0;
    while (remaining > 0 && iterations < 5) {
      iterations++;
      const res = await service.redrive({ limit: 2 });
      totalDelivered += res.delivered;
      remaining = res.remaining;
    }

    expect(iterations).toBe(2);
    expect(remaining).toBe(0);
    expect(totalDelivered).toBe(3);
    expect(delivery.redeliver.mock.calls.map(call => call[3])).toEqual(unheldRows.map(r => r.idempotencyKey));
    for (const id of heldIds) {
      expect((await failures.findOneByOrFail({ id })).attempts).toBe(1);
    }
  });

  it('breaks ties on (attempts, createdAt, id) across held and unheld rows and handles a held row deleted mid-call', async () => {
    const sameTime = new Date(Date.now() - 90_000);
    const held1Key = `msg_${primary.sessionId}_tie-1_${primary.id}`;
    const held2Key = `msg_${primary.sessionId}_tie-2_${primary.id}`;
    const held1 = await addFailure({
      id: '00000000-0000-4000-8000-000000000001',
      idempotencyKey: held1Key,
      attempts: 2,
      createdAt: sameTime,
      payload: { id: 'tie-1' },
    });
    const held2 = await addFailure({
      id: '00000000-0000-4000-8000-000000000002',
      idempotencyKey: held2Key,
      attempts: 2,
      createdAt: sameTime,
      payload: { id: 'tie-2' },
    });
    const unheld = await addFailure({
      id: '00000000-0000-4000-8000-000000000003',
      attempts: 2,
      createdAt: sameTime,
      payload: { id: 'tie-3' },
    });
    delivery.isMessageHeld.mockImplementation(key => {
      if (key === held1Key) {
        // Delete the held row concurrently right after it is skipped.
        void failures.delete({ id: held1.id });
        return true;
      }
      return key === held2Key;
    });

    const res = await service.redrive({ limit: 1 });

    expect(res).toEqual({
      redriven: 1,
      delivered: 1,
      enqueued: 0,
      failed: 0,
      skipped: 2,
      remaining: 0,
    });
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(delivery.redeliver.mock.calls[0][3]).toBe(unheld.idempotencyKey);
    expect((await failures.findOneByOrFail({ id: held2.id })).attempts).toBe(2);
  });

  it('finds same-second rows stored with SQLite default datetime format after the held row is deleted', async () => {
    const heldId = '00000000-0000-4000-8000-000000000011';
    const unheldId = '00000000-0000-4000-8000-000000000012';
    const heldKey = `msg_${primary.sessionId}_sqlite-sec-1_${primary.id}`;
    const unheldKey = `msg_${primary.sessionId}_sqlite-sec-2_${primary.id}`;
    // Insert without createdAt so SQLite applies DEFAULT (datetime('now')) (19-char UTC text).
    await ds.query(
      `INSERT INTO webhook_delivery_failures ` +
        `(id, webhookId, sessionId, event, url, idempotencyKey, deliveryId, attempts, lastStatusCode, lastError, payload) ` +
        `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        heldId,
        primary.id,
        primary.sessionId,
        'message.received',
        primary.url,
        heldKey,
        randomUUID(),
        1,
        503,
        'HTTP 503: receiver unavailable',
        JSON.stringify({ id: 'sqlite-sec-1' }),
      ],
    );
    const [{ createdAt: rawCreatedAt }] = await ds.query<Array<{ createdAt: string }>>(
      `SELECT createdAt FROM webhook_delivery_failures WHERE id = ?`,
      [heldId],
    );
    expect(rawCreatedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    await ds.query(
      `INSERT INTO webhook_delivery_failures ` +
        `(id, webhookId, sessionId, event, url, idempotencyKey, deliveryId, attempts, lastStatusCode, lastError, payload, createdAt) ` +
        `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        unheldId,
        primary.id,
        primary.sessionId,
        'message.received',
        primary.url,
        unheldKey,
        randomUUID(),
        1,
        503,
        'HTTP 503: receiver unavailable',
        JSON.stringify({ id: 'sqlite-sec-2' }),
        rawCreatedAt,
      ],
    );
    delivery.isMessageHeld.mockImplementation(key => key === heldKey);
    let page = 0;
    const origCreateQb = failures.createQueryBuilder.bind(failures);
    jest.spyOn(failures, 'createQueryBuilder').mockImplementation((...args) => {
      const qb = origCreateQb(...args);
      const origClone = qb.clone.bind(qb);
      jest.spyOn(qb, 'clone').mockImplementation(() => {
        const cloned = origClone();
        const origGetRaw = cloned.getRawAndEntities.bind(cloned);
        jest.spyOn(cloned, 'getRawAndEntities').mockImplementation(async () => {
          page++;
          if (page === 2) {
            await failures.delete({ id: heldId });
          }
          return origGetRaw();
        });
        return cloned;
      });
      return qb;
    });

    const res = await service.redrive({ limit: 1 });

    expect(page).toBe(2);
    expect(delivery.isMessageHeld).toHaveBeenCalledWith(heldKey, primary.id, expect.any(Object));
    expect(res).toEqual({
      redriven: 1,
      delivered: 1,
      enqueued: 0,
      failed: 0,
      skipped: 1,
      remaining: 0,
    });
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(delivery.redeliver.mock.calls[0][3]).toBe(unheldKey);
  });

  it('does not skip remaining attempts=1 rows when a held row has its attempts bumped concurrently', async () => {
    const baseTime = Date.now() - 90_000;
    const held1Key = `msg_${primary.sessionId}_bump-1_${primary.id}`;
    const held2Key = `msg_${primary.sessionId}_bump-2_${primary.id}`;
    await addFailure({
      id: '00000000-0000-4000-8000-000000000021',
      idempotencyKey: held1Key,
      attempts: 1,
      createdAt: new Date(baseTime),
      payload: { id: 'bump-1' },
    });
    const held2 = await addFailure({
      id: '00000000-0000-4000-8000-000000000022',
      idempotencyKey: held2Key,
      attempts: 1,
      createdAt: new Date(baseTime + 1000),
      payload: { id: 'bump-2' },
    });
    const unheld1 = await addFailure({
      id: '00000000-0000-4000-8000-000000000023',
      attempts: 1,
      createdAt: new Date(baseTime + 2000),
      payload: { id: 'bump-3' },
    });
    const unheld2 = await addFailure({
      id: '00000000-0000-4000-8000-000000000024',
      attempts: 1,
      createdAt: new Date(baseTime + 3000),
      payload: { id: 'bump-4' },
    });
    delivery.isMessageHeld.mockImplementation(key => key === held1Key || key === held2Key);
    let page = 0;
    const origCreateQb = failures.createQueryBuilder.bind(failures);
    jest.spyOn(failures, 'createQueryBuilder').mockImplementation((...args) => {
      const qb = origCreateQb(...args);
      const origClone = qb.clone.bind(qb);
      jest.spyOn(qb, 'clone').mockImplementation(() => {
        const cloned = origClone();
        const origGetRaw = cloned.getRawAndEntities.bind(cloned);
        jest.spyOn(cloned, 'getRawAndEntities').mockImplementation(async () => {
          page++;
          if (page === 2) {
            await failures.update({ id: held2.id }, { attempts: 2 });
          }
          return origGetRaw();
        });
        return cloned;
      });
      return qb;
    });

    const res = await service.redrive({ limit: 2 });

    expect(page).toBe(2);
    expect(delivery.isMessageHeld).toHaveBeenCalledWith(held2Key, primary.id, expect.any(Object));
    expect(res).toEqual({
      redriven: 2,
      delivered: 2,
      enqueued: 0,
      failed: 0,
      skipped: 2,
      remaining: 0,
    });
    expect(delivery.redeliver.mock.calls.map(call => call[3])).toEqual([
      unheld1.idempotencyKey,
      unheld2.idempotencyKey,
    ]);
    expect((await failures.findOneByOrFail({ id: held2.id })).attempts).toBe(2);
  });

  it('replays a failed row once per call when a held row forces a second page', async () => {
    const t = Date.now() - 60_000;
    const heldKey = `msg_${primary.sessionId}_m-held-page_${primary.id}`;
    await addFailure({
      idempotencyKey: heldKey,
      attempts: 1,
      createdAt: new Date(t),
      payload: { id: 'm-held-page' },
    });
    const failed = await addFailure({
      attempts: 1,
      createdAt: new Date(t + 1000),
      payload: { id: 'm-failed-page', fail: true },
    });
    delivery.isMessageHeld.mockImplementation(key => key === heldKey);

    const res = await service.redrive({ limit: 2 });

    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(delivery.redeliver.mock.calls[0][3]).toBe(failed.idempotencyKey);
    expect(res).toMatchObject({ failed: 1, skipped: 1, remaining: 1 });
  });

  it('pages past held rows when earlier rows fast-fail without skipping valid rows or looping', async () => {
    const baseTime = Date.now() - 120_000;
    const heldKeys = new Set<string>();
    const heldIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const key = `msg_${primary.sessionId}_fast-held-${i}_${primary.id}`;
      heldKeys.add(key);
      const row = await addFailure({
        idempotencyKey: key,
        attempts: 1,
        createdAt: new Date(baseTime + i * 1000),
        payload: { id: `fast-held-${i}`, body: 'held' },
      });
      heldIds.push(row.id);
    }
    const refused = await addFailure({
      attempts: 1,
      createdAt: new Date(baseTime + 3_000),
      payload: { id: 'fast-refused', refuse: true },
    });
    const failed = await addFailure({
      attempts: 1,
      createdAt: new Date(baseTime + 4_000),
      payload: { id: 'fast-failed', fail: true },
    });
    const validRows = [
      await addFailure({
        attempts: 1,
        createdAt: new Date(baseTime + 5_000),
        payload: { id: 'valid-1', body: 'ok-1' },
      }),
      await addFailure({
        attempts: 1,
        createdAt: new Date(baseTime + 6_000),
        payload: { id: 'valid-2', body: 'ok-2' },
      }),
    ];
    delivery.isMessageHeld.mockImplementation(key => heldKeys.has(key));

    let pageSelects = 0;
    const origCreateQb = failures.createQueryBuilder.bind(failures);
    const qbSpy = jest.spyOn(failures, 'createQueryBuilder').mockImplementation((...args) => {
      const qb = origCreateQb(...args);
      const origClone = qb.clone.bind(qb);
      jest.spyOn(qb, 'clone').mockImplementation(() => {
        const cloned = origClone();
        const origGetMany = cloned.getMany.bind(cloned);
        jest.spyOn(cloned, 'getMany').mockImplementation(async () => {
          pageSelects++;
          if (pageSelects > 6) {
            void service.onModuleDestroy();
            throw new Error(`Redrive paged ${pageSelects} times without terminating`);
          }
          return origGetMany();
        });
        return cloned;
      });
      return qb;
    });

    try {
      // First batch (limit: 2): skips all 3 held rows and processes the 2 fast-failing rows across bounded pages.
      const first = await service.redrive({ limit: 2 });
      expect(first).toEqual({
        redriven: 0,
        delivered: 0,
        enqueued: 0,
        failed: 2,
        skipped: 3,
        remaining: 4,
      });
      expect((await failures.findOneByOrFail({ id: refused.id })).attempts).toBe(2);
      expect((await failures.findOneByOrFail({ id: failed.id })).attempts).toBe(2);

      // Second batch (limit: 2): skips the 3 held rows again and delivers both valid rows behind them.
      const second = await service.redrive({ limit: 2 });
      expect(second).toEqual({
        redriven: 2,
        delivered: 2,
        enqueued: 0,
        failed: 0,
        skipped: 3,
        remaining: 2,
      });
      expect(delivery.redeliver.mock.calls.map(call => call[3])).toEqual([
        refused.idempotencyKey,
        failed.idempotencyKey,
        validRows[0].idempotencyKey,
        validRows[1].idempotencyKey,
      ]);
      for (const id of heldIds) {
        expect((await failures.findOneByOrFail({ id })).attempts).toBe(1);
      }
      expect(pageSelects).toBe(6);
    } finally {
      qbSpy.mockRestore();
    }
  }, 2000);

  it('selects eligible subscriptions before the batch limit, past more than 100 old unavailable rows', async () => {
    const disabled = await webhooks.save(webhooks.create({ ...primary, id: randomUUID(), active: false }));
    const unsubscribed = await webhooks.save(
      webhooks.create({ ...primary, id: randomUUID(), events: ['message.ack'] }),
    );
    const unavailable = [
      { webhookId: randomUUID() },
      { webhookId: disabled.id },
      { webhookId: unsubscribed.id },
      { webhookId: otherSession.id, sessionId: primary.sessionId },
    ];
    for (let i = 0; i < 104; i++) {
      await addFailure({ ...unavailable[i % unavailable.length], createdAt: new Date(Date.now() - 120_000) });
    }
    const healthy = await addFailure();

    expect(await service.redrive({})).toMatchObject({ delivered: 1, skipped: 0, remaining: 0 });
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(delivery.redeliver.mock.calls[0][3]).toBe(healthy.idempotencyKey);
    expect(await failures.count()).toBe(104);
  });

  it('moves a failed batch behind never-replayed rows', async () => {
    for (let i = 0; i < 100; i++) {
      await addFailure({ payload: { fail: true }, createdAt: new Date(Date.now() - 120_000) });
    }
    await addFailure({ payload: { healthy: 1 } });
    await addFailure({ payload: { healthy: 2 } });
    expect(await service.redrive({})).toMatchObject({ failed: 100, delivered: 0, remaining: 102 });
    expect(await service.redrive({ limit: 2 })).toMatchObject({ failed: 0, delivered: 2, remaining: 100 });
    expect(await failures.countBy({ attempts: 4 })).toBe(100);
  });

  it('requires a terminal keyed payload within the current retention window', async () => {
    await addFailure({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
    await addFailure({ attempts: 0 });
    await addFailure({ payload: null });
    await addFailure({ idempotencyKey: null as never });
    const fresh = await addFailure();

    expect(await service.redrive({})).toMatchObject({ delivered: 1, remaining: 0 });
    expect(delivery.redeliver.mock.calls[0][3]).toBe(fresh.idempotencyKey);
    expect(await failures.count()).toBe(4);
  });

  it('returns no replayable rows when retention is off, even before payload cleanup', async () => {
    await addFailure();
    retentionHours = 0;

    expect(await service.redrive({})).toMatchObject({ redriven: 0, remaining: 0 });
    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(await failures.count()).toBe(1);
  });

  it('narrows both delivery and remaining to the same ids, webhook and allowed sessions', async () => {
    const chosen = await addFailure();
    await addFailure();
    const outside = await addFailure({ webhookId: otherSession.id, sessionId: otherSession.sessionId });

    expect(
      await service.redrive({ ids: [chosen.id, outside.id], webhookId: primary.id }, [primary.sessionId]),
    ).toMatchObject({ delivered: 1, remaining: 0 });
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(delivery.redeliver.mock.calls[0][3]).toBe(chosen.idempotencyKey);
    expect(await failures.count()).toBe(2);
    expect(await service.redrive({ sessionId: otherSession.sessionId }, [primary.sessionId])).toMatchObject({
      redriven: 0,
      remaining: 0,
    });
    expect(await service.redrive({ webhookId: otherSession.id }, [primary.sessionId])).toMatchObject({
      redriven: 0,
      remaining: 0,
    });
    expect(await service.redrive({ ids: [] })).toMatchObject({ redriven: 0, remaining: 0 });
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(await service.redrive({ sessionId: otherSession.sessionId }, null)).toMatchObject({
      delivered: 1,
      remaining: 0,
    });
  });

  it('allows wildcard subscriptions to replay another event', async () => {
    await webhooks.update(primary.id, { events: ['*'] });
    await addFailure({ event: 'session.disconnected' });

    expect(await service.redrive({})).toMatchObject({ delivered: 1, remaining: 0 });
    expect(delivery.redeliver.mock.calls[0][2]).toBe('session.disconnected');
  });

  it('keeps opt-in events out of a wildcard subscription, so they cannot pin the head of a batch', async () => {
    // message.receipt must be named; '*' no longer covers it. Rows left over from a time the webhook did
    // name it would otherwise be selected, skipped without a counter change, and selected again forever.
    await webhooks.update(primary.id, { events: ['*'] });
    for (let i = 0; i < 3; i++) {
      await addFailure({ event: 'message.receipt', createdAt: new Date(Date.now() - 120_000) });
    }
    const wanted = await addFailure({ event: 'message.received' });

    expect(await service.redrive({ limit: 2 })).toMatchObject({ delivered: 1, skipped: 0, remaining: 0 });
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(delivery.redeliver.mock.calls[0][3]).toBe(wanted.idempotencyKey);
  });

  it('replays an opt-in event once the webhook names it', async () => {
    await webhooks.update(primary.id, { events: ['*', 'message.receipt'] });
    await addFailure({ event: 'message.receipt' });

    expect(await service.redrive({})).toMatchObject({ delivered: 1, remaining: 0 });
    expect(delivery.redeliver.mock.calls[0][2]).toBe('message.receipt');
  });

  it('matches exact event members and ignores non-array subscriptions', async () => {
    await webhooks.update(primary.id, { events: ['message.received.extra'] });
    await addFailure();
    const malformed = await webhooks.save(
      webhooks.create({ ...primary, id: randomUUID(), events: { event: 'message.received' } as never }),
    );
    await addFailure({ webhookId: malformed.id });

    expect(await service.redrive({})).toMatchObject({ redriven: 0, remaining: 0 });
    expect(delivery.redeliver).not.toHaveBeenCalled();
    const exact = await addFailure({ event: 'message.received.extra' });
    expect(await service.redrive({})).toMatchObject({ delivered: 1, remaining: 0 });
    expect(delivery.redeliver.mock.calls[0][3]).toBe(exact.idempotencyKey);
  });

  it('ignores a webhook row whose events column holds invalid JSON instead of failing redrive', async () => {
    const corrupt = await webhooks.save(
      webhooks.create({ ...primary, id: randomUUID(), events: ['message.received'] }),
    );
    await ds.query('UPDATE webhooks SET events = ? WHERE id = ?', ['{not-json', corrupt.id]);
    await addFailure({ webhookId: corrupt.id });
    const healthy = await addFailure();

    expect(await service.redrive({})).toMatchObject({ delivered: 1, skipped: 0, remaining: 0 });
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(delivery.redeliver.mock.calls[0][3]).toBe(healthy.idempotencyKey);
  });

  it('guards PostgreSQL subscription expansion with a bound PG 12-18 RFC 8259 JSON string-array regex', async () => {
    const andWhereCalls: Array<{ sql: string; params?: Record<string, unknown> }> = [];
    const qb: Record<string, jest.Mock> = {
      innerJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn((sql: string, params?: Record<string, unknown>) => {
        andWhereCalls.push({ sql, params });
        return qb;
      }),
      clone: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
      getCount: jest.fn().mockResolvedValue(0),
    };
    const pgFailures = {
      manager: { connection: { options: { type: 'postgres' } } },
      createQueryBuilder: jest.fn(() => qb),
    } as unknown as Repository<WebhookDeliveryFailure>;
    const pgService = new WebhookRedriveService(
      webhooks,
      pgFailures,
      delivery as unknown as WebhookDeliveryService,
      {
        get: (key: string) => (key === 'webhook.shutdownDrainMs' ? drainMs : retentionHours),
      } as unknown as ConfigService,
    );

    await pgService.redrive({});

    const expectedGuard = "CASE WHEN webhook.events ~ :eventsPattern THEN webhook.events::json ELSE '[]'::json END";
    const subCall = andWhereCalls.find(({ sql }) => sql.includes(expectedGuard));
    expect(subCall).toBeDefined();
    expect(andWhereCalls.some(({ sql }) => sql.includes('IS JSON ARRAY'))).toBe(false);
    expect(andWhereCalls.some(({ sql }) => sql.includes('json_typeof(webhook.events::json)'))).toBe(false);

    const pattern = subCall?.params?.eventsPattern;
    expect(pattern).toBe(
      String.raw`^[ \t\r\n]*\[([ \t\r\n]*"[^"\\[:cntrl:]]*"([ \t\r\n]*,[ \t\r\n]*"[^"\\[:cntrl:]]*")*)?[ \t\r\n]*\][ \t\r\n]*$`,
    );
    const re = new RegExp(String(pattern).replace(/\[:cntrl:\]/g, '\\x00-\\x1f\\x7f'));
    expect(re.test('[]')).toBe(true);
    expect(re.test('["message.received","*"]')).toBe(true);
    expect(re.test(' \t\r\n[ "message.received" , "*" ]\r\n')).toBe(true);
    expect(re.test('{not-json')).toBe(false);
    expect(re.test('{"a":1}')).toBe(false);
    expect(re.test('[123]')).toBe(false);
    expect(re.test('\x0b[]')).toBe(false);
    expect(re.test('\x0c["message.received"]')).toBe(false);
    expect(re.test('\u00a0["message.received"]')).toBe(false);
    expect(re.test('["bad\\escape"]')).toBe(false);
    expect(re.test('["bad\nctrl"]')).toBe(false);
  });

  it('supports unrestricted redrive with more than 1000 active webhooks', async () => {
    const ids = Array.from({ length: 1001 }, () => randomUUID());
    await webhooks
      .createQueryBuilder()
      .insert()
      .values(ids.map(id => ({ id, sessionId: primary.sessionId, url: primary.url, events: ['message.received'] })))
      .updateEntity(false)
      .execute();
    const row = await addFailure({ webhookId: ids.at(-1) });

    expect(await service.redrive({})).toMatchObject({ delivered: 1, remaining: 0 });
    expect(delivery.redeliver.mock.calls[0][3]).toBe(row.idempotencyKey);
  });

  it('orders equal-attempt rows by creation time and id', async () => {
    const older = new Date(Date.now() - 120_000);
    const first = await addFailure({
      id: '00000000-0000-4000-8000-000000000001',
      createdAt: older,
      payload: { fail: true },
    });
    const second = await addFailure({
      id: '00000000-0000-4000-8000-000000000002',
      createdAt: older,
      payload: { fail: true },
    });
    await addFailure();

    expect(await service.redrive({ limit: 2 })).toMatchObject({ failed: 2, remaining: 3 });
    expect(delivery.redeliver.mock.calls.map(call => call[3])).toEqual([first.idempotencyKey, second.idempotencyKey]);
  });

  it('clamps an internal request to the maximum batch', async () => {
    for (let i = 0; i <= MAX_WEBHOOK_REDRIVE_LIMIT; i++) await addFailure({ payload: { fail: true } });

    expect(await service.redrive({ limit: 10_000 })).toMatchObject({
      failed: MAX_WEBHOOK_REDRIVE_LIMIT,
      remaining: MAX_WEBHOOK_REDRIVE_LIMIT + 1,
    });
    expect(delivery.redeliver).toHaveBeenCalledTimes(MAX_WEBHOOK_REDRIVE_LIMIT);
  });

  it('counts legacy enqueued and cancelled outcomes, and increments a rejected replay', async () => {
    await addFailure();
    await addFailure();
    await addFailure();
    delivery.redeliver
      .mockResolvedValueOnce('enqueued')
      .mockResolvedValueOnce('cancelled')
      .mockRejectedValueOnce(new Error('receiver failed'));

    expect(await service.redrive({})).toMatchObject({ redriven: 1, enqueued: 1, failed: 1, skipped: 1, remaining: 3 });
    expect(await failures.countBy({ attempts: 4 })).toBe(2);
  });

  it('continues the batch when recording a failed replay fails', async () => {
    await addFailure({ payload: { fail: true }, createdAt: new Date(Date.now() - 120_000) });
    await addFailure();
    jest.spyOn(failures, 'update').mockRejectedValueOnce(new Error('database unavailable'));
    jest.spyOn(failures, 'increment').mockRejectedValueOnce(new Error('database unavailable'));

    expect(await service.redrive({})).toMatchObject({ failed: 1, delivered: 1, remaining: 1 });
  });

  it('serializes overlapping calls and keeps the chain usable after a failed batch', async () => {
    await addFailure();
    jest.spyOn(failures, 'createQueryBuilder').mockImplementationOnce(() => {
      throw new Error('database unavailable');
    });
    await expect(service.redrive({})).rejects.toThrow('database unavailable');
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const deliver = delivery.redeliver.getMockImplementation()!;
    delivery.redeliver.mockImplementationOnce(async (...args) => {
      await gate;
      return deliver(...args);
    });

    const first = service.redrive({});
    const second = service.redrive({});
    await new Promise(resolve => setImmediate(resolve));
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toMatchObject({ delivered: 1, remaining: 0 });
    expect(await second).toMatchObject({ delivered: 0, remaining: 0 });
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
  });

  it('bounds parallel direct replays to four', async () => {
    for (let i = 0; i < 10; i++) await addFailure();
    const deliver = delivery.redeliver.getMockImplementation()!;
    let active = 0;
    let peak = 0;
    delivery.redeliver.mockImplementation(async (...args) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setImmediate(resolve));
      const outcome = await deliver(...args);
      active--;
      return outcome;
    });

    expect(await service.redrive({})).toMatchObject({ delivered: 10, remaining: 0 });
    expect(peak).toBe(4);
  });

  it('stops a batch at shutdown and waits for the replays in hand', async () => {
    for (let i = 0; i < 6; i++) await addFailure();
    const deliver = delivery.redeliver.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let inHand!: () => void;
    const fourInHand = new Promise<void>(resolve => (inHand = resolve));
    delivery.redeliver.mockImplementation(async (...args) => {
      if (delivery.redeliver.mock.calls.length === 4) inHand();
      await gate;
      return deliver(...args);
    });

    const batch = service.redrive({});
    await fourInHand;
    // The batch has read its rows; a call queued behind it must read none.
    const select = jest.spyOn(SelectQueryBuilder.prototype, 'getRawAndEntities');
    const queued = service.redrive({});
    let destroyed = false;
    const destroy = service.onModuleDestroy().then(() => (destroyed = true));
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    expect(destroyed).toBe(false);

    release();
    await destroy;
    expect(await batch).toMatchObject({ delivered: 4, remaining: 2 });
    expect(await queued).toMatchObject({ delivered: 0, remaining: 2 });
    expect(select).not.toHaveBeenCalled();
    expect(delivery.redeliver).toHaveBeenCalledTimes(4);
  });

  // As when shutdown begins while a reader thread reads a row's payload ahead of its read: the row is left as one the
  // batch had not reached yet, neither read nor sent nor counted.
  it('reads and sends no row once shutdown began during the read ahead of its payload', async () => {
    await addFailure();
    await addFailure();
    let destroyed: Promise<void> | undefined;
    const warm = jest.spyOn(offThreadReads, 'warmQuery').mockImplementation(() => {
      destroyed ??= service.onModuleDestroy();
      return Promise.resolve();
    });
    const read = jest.spyOn(SelectQueryBuilder.prototype, 'getOne');

    const result = await service.redrive({});
    await destroyed;

    expect(warm).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(result).toMatchObject({ delivered: 0, enqueued: 0, skipped: 0, failed: 0, remaining: 2 });
  });

  // A redrive sends real events, and can then fail on a later database read: its controller audits what went out.
  it('has its controller audit what a batch sent before it failed, with the error, and still fail', async () => {
    await addFailure();
    const locked = new Error('SQLITE_BUSY: database is locked');
    // The count of what is left, read once the replays are done, is refused.
    jest.spyOn(SelectQueryBuilder.prototype, 'getCount').mockRejectedValueOnce(locked);
    const audit = { logInfo: jest.fn() };
    const controller = new WebhooksListController({} as WebhookService, service, audit as unknown as AuditService);
    const apiKey = { allowedSessions: null } as unknown as ApiKey;

    await expect(controller.redriveDeliveryFailures({}, apiKey)).rejects.toBe(locked);

    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(audit.logInfo).toHaveBeenCalledTimes(1);
    expect(audit.logInfo).toHaveBeenCalledWith(AuditAction.WEBHOOK_DELIVERIES_REDRIVEN, {
      apiKey,
      sessionId: undefined,
      metadata: {
        webhookId: undefined,
        ids: undefined,
        redriven: 1,
        failed: 0,
        skipped: 0,
        error: 'SQLITE_BUSY: database is locked',
      },
    });
  });

  describe('shutdown wait bound', () => {
    const holdReplay = async (): Promise<() => void> => {
      await addFailure();
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      const deliver = delivery.redeliver.getMockImplementation()!;
      delivery.redeliver.mockImplementation(async (...args) => {
        await gate;
        return deliver(...args);
      });
      void service.redrive({});
      await new Promise(resolve => setImmediate(resolve));
      expect(delivery.redeliver).toHaveBeenCalledTimes(1);
      return release;
    };

    it('stops waiting for a replay that never settles after WEBHOOK_SHUTDOWN_DRAIN_MS and logs it', async () => {
      drainMs = 30;
      const release = await holdReplay();
      const warn = jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);
      const startedAt = Date.now();

      await service.onModuleDestroy();

      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(25);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('redrive still running'),
        expect.objectContaining({ action: 'webhook_redrive_shutdown_timeout', waitMs: 30 }),
      );
      release();
    });

    it('caps the wait at the largest timer delay when the drain exceeds it', async () => {
      drainMs = 2 ** 31 + 1000;
      const release = await holdReplay();
      const warn = jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);
      const setTimeoutSpy = jest.spyOn(global, 'setTimeout');

      const destroy = service.onModuleDestroy();
      release();
      await destroy;

      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_MS, false);
      expect(warn).not.toHaveBeenCalled();
    });

    it('returns without waiting when the drain is 0', async () => {
      drainMs = 0;
      const release = await holdReplay();
      const warn = jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);

      await service.onModuleDestroy();

      expect(warn).toHaveBeenCalledTimes(1);
      release();
    });

    it('resolves as soon as the replay settles and logs nothing', async () => {
      drainMs = 60_000;
      const release = await holdReplay();
      const warn = jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);

      const destroy = service.onModuleDestroy();
      release();
      await destroy;

      expect(warn).not.toHaveBeenCalled();
    });

    it('waits for all concurrent in-flight session batches during destroy', async () => {
      await addFailure({ sessionId: primary.sessionId, webhookId: primary.id });
      await addFailure({ sessionId: otherSession.sessionId, webhookId: otherSession.id });
      const deliver = delivery.redeliver.getMockImplementation()!;
      const releases = new Map<string, () => void>();
      const gates = new Map<string, Promise<void>>();
      for (const sid of [primary.sessionId, otherSession.sessionId]) {
        gates.set(sid, new Promise<void>(resolve => releases.set(sid, resolve)));
      }
      delivery.redeliver.mockImplementation(async (webhook, sessionId, ...rest) => {
        await gates.get(sessionId);
        return deliver(webhook, sessionId, ...rest);
      });

      const p1 = service.redrive({ sessionId: primary.sessionId }, [primary.sessionId]);
      const p2 = service.redrive({ sessionId: otherSession.sessionId }, [otherSession.sessionId]);
      await new Promise(resolve => setImmediate(resolve));
      expect(delivery.redeliver).toHaveBeenCalledTimes(2);

      let destroyed = false;
      const destroy = service.onModuleDestroy().then(() => {
        destroyed = true;
      });
      releases.get(primary.sessionId)!();
      await p1;
      for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
      expect(destroyed).toBe(false);

      releases.get(otherSession.sessionId)!();
      await destroy;
      expect(destroyed).toBe(true);
      await p2;
    });
  });

  describe('per-session locking, unscoped barriers, and saturation caps', () => {
    it('runs disjoint session scopes concurrently while serializing overlapping sessions', async () => {
      await addFailure({ sessionId: primary.sessionId, webhookId: primary.id });
      await addFailure({ sessionId: otherSession.sessionId, webhookId: otherSession.id });
      const deliver = delivery.redeliver.getMockImplementation()!;
      const order: string[] = [];
      let release1!: () => void;
      let release2!: () => void;
      const gate1 = new Promise<void>(r => (release1 = r));
      const gate2 = new Promise<void>(r => (release2 = r));
      delivery.redeliver.mockImplementation(async (webhook, sessionId, ...rest) => {
        order.push(`start:${sessionId}`);
        if (sessionId === primary.sessionId && order.filter(x => x === `start:${primary.sessionId}`).length === 1) {
          await gate1;
        } else if (sessionId === otherSession.sessionId) {
          await gate2;
        }
        const out = await deliver(webhook, sessionId, ...rest);
        order.push(`end:${sessionId}`);
        return out;
      });

      const r1 = service.redrive({ sessionId: primary.sessionId }, [primary.sessionId]);
      const r2 = service.redrive({ sessionId: otherSession.sessionId }, [otherSession.sessionId]);
      await new Promise(resolve => setImmediate(resolve));
      // Both disjoint sessions entered redeliver concurrently.
      expect(order).toEqual([`start:${primary.sessionId}`, `start:${otherSession.sessionId}`]);

      // Overlapping multi-session scope waits on both active sessions without deadlocking.
      const rOverlap = service.redrive({}, [otherSession.sessionId, primary.sessionId]);
      await new Promise(resolve => setImmediate(resolve));
      expect(delivery.redeliver).toHaveBeenCalledTimes(2);

      release1();
      release2();
      await Promise.all([r1, r2, rOverlap]);
    });

    it('treats an unscoped call as an exclusive barrier across all sessions', async () => {
      await addFailure({ sessionId: primary.sessionId, webhookId: primary.id });
      await addFailure({ sessionId: otherSession.sessionId, webhookId: otherSession.id });
      const deliver = delivery.redeliver.getMockImplementation()!;
      const events: string[] = [];
      let releaseScoped!: () => void;
      const scopedGate = new Promise<void>(r => (releaseScoped = r));
      delivery.redeliver.mockImplementation(async (webhook, sessionId, ...rest) => {
        events.push(`deliver:${sessionId}`);
        if (events.length === 1) await scopedGate;
        return deliver(webhook, sessionId, ...rest);
      });

      const scoped = service.redrive({ sessionId: primary.sessionId }, [primary.sessionId]);
      await new Promise(resolve => setImmediate(resolve));
      expect(events).toEqual([`deliver:${primary.sessionId}`]);

      let barrierEntered = false;
      const origQb = failures.createQueryBuilder.bind(failures);
      jest.spyOn(failures, 'createQueryBuilder').mockImplementation((...args) => {
        barrierEntered = true;
        return origQb(...args);
      });

      const barrier = service.redrive({});
      const afterBarrier = service.redrive({ sessionId: otherSession.sessionId }, [otherSession.sessionId]);
      await new Promise(resolve => setImmediate(resolve));
      expect(barrierEntered).toBe(false);

      releaseScoped();
      const [rScoped, rBarrier, rAfter] = await Promise.all([scoped, barrier, afterBarrier]);
      expect(rScoped).toMatchObject({ delivered: 1 });
      expect(rBarrier).toMatchObject({ delivered: 1 });
      expect(rAfter).toMatchObject({ delivered: 0, remaining: 0 });
    });

    it('rejects excess queued requests with 503 ServiceUnavailableException when saturated', async () => {
      for (let i = 0; i < MAX_CONCURRENT_WEBHOOK_REDRIVES; i++) {
        const sid = `sat-${i}`;
        await ds.getRepository(Session).save({ id: sid, name: sid, status: SessionStatus.READY, config: {} });
        const wh = await webhooks.save(
          webhooks.create({
            sessionId: sid,
            url: `https://${sid}.example/h`,
            events: ['message.received'],
            active: true,
            retryCount: 3,
          }),
        );
        await addFailure({ sessionId: sid, webhookId: wh.id });
      }
      const deliver = delivery.redeliver.getMockImplementation()!;
      let releaseAll!: () => void;
      const gate = new Promise<void>(r => (releaseAll = r));
      delivery.redeliver.mockImplementation(async (...args) => {
        await gate;
        return deliver(...args);
      });

      const active = Array.from({ length: MAX_CONCURRENT_WEBHOOK_REDRIVES }, (_, i) =>
        service.redrive({ sessionId: `sat-${i}` }, [`sat-${i}`]),
      );
      await new Promise(resolve => setImmediate(resolve));
      expect(delivery.redeliver).toHaveBeenCalledTimes(MAX_CONCURRENT_WEBHOOK_REDRIVES);

      const queued = Array.from({ length: MAX_QUEUED_WEBHOOK_REDRIVES }, () =>
        service.redrive({ sessionId: 'sat-0' }, ['sat-0']),
      );
      await expect(service.redrive({ sessionId: 'sat-0' }, ['sat-0'])).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );

      releaseAll();
      await Promise.all([...active, ...queued]);
      await expect(service.redrive({ sessionId: 'sat-0' }, ['sat-0'])).resolves.toMatchObject({
        delivered: 0,
        remaining: 0,
      });
    });
  });
});
