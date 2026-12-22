import { randomBytes, randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { DataSource, IsNull, Repository } from 'typeorm';
import { Session } from '../session/entities/session.entity';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { Webhook } from './entities/webhook.entity';
import { WebhookDeliveryFailure } from './entities/webhook-delivery-failure.entity';
import { WebhookOutboxEvent } from './entities/webhook-outbox-event.entity';
import { WebhookOutboxService } from './webhook-outbox.service';
import { WebhookRedriveService } from './webhook-redrive.service';
import { WebhookService } from './webhook.service';
import { recordWebhookDeliveryFailure } from './utils/record-delivery-failure';
import { DeduplicateTerminalWebhookFailures1787200000000 } from '../../database/migrations/1787200000000-DeduplicateTerminalWebhookFailures';
import { ChatMediaArchiveService } from '../chat-media/chat-media-archive.service';
import type { StorageService } from '../../common/storage/storage.service';
import { mergeSentMetadata, updateMessageMetadata } from '../message/message-metadata';
import { PRUNE_BATCH_SIZE, PRUNE_READ_AHEAD_POSTGRES, pruneInBatches } from '../../common/utils/batched-prune';
import { isCanceledStatement, isDatabaseError, isDeadlock, isTransientDbError } from '../../common/utils/db-errors';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';

const describePostgres = process.env.DATABASE_TYPE === 'postgres' ? describe : describe.skip;

describePostgres('webhook and media recovery on PostgreSQL', () => {
  let admin: DataSource;
  let ds: DataSource;
  let second: DataSource;
  let failures: Repository<WebhookDeliveryFailure>;
  let webhooks: Repository<Webhook>;
  let sessionId: string;
  const schema = `recovery_${process.pid}_${randomBytes(4).toString('hex')}`;
  const logger = { error: jest.fn() };
  const config = new ConfigService({ webhook: { failurePayloadRetentionHours: 24 } });
  const input = {
    sessionId: '',
    webhookId: '',
    event: 'message.received',
    url: 'https://receiver.example',
    idempotencyKey: 'key',
    attempts: 3,
    lastError: 'HTTP 503: unavailable',
  };

  beforeAll(async () => {
    const options = {
      type: 'postgres' as const,
      host: process.env.DATABASE_HOST || 'localhost',
      port: Number(process.env.DATABASE_PORT || 5432),
      username: process.env.DATABASE_USERNAME || 'openwa',
      password: process.env.DATABASE_PASSWORD || 'openwa',
      database: process.env.DATABASE_NAME || 'openwa',
    };
    admin = await new DataSource(options).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = {
      ...options,
      schema,
      extra: { options: `-c search_path=${schema},public` },
      entities: [Session, Webhook, WebhookDeliveryFailure, WebhookOutboxEvent, Message],
    };
    ds = await new DataSource({ ...scoped, synchronize: true }).initialize();
    second = await new DataSource(scoped).initialize();
    failures = ds.getRepository(WebhookDeliveryFailure);
    webhooks = ds.getRepository(Webhook);
    sessionId = (await ds.getRepository(Session).save({ name: schema })).id;
    input.sessionId = sessionId;
  });
  beforeEach(async () => {
    await failures.clear();
    await ds.getRepository(WebhookOutboxEvent).clear();
    await webhooks.clear();
    const webhook = await webhooks.save({ sessionId, url: input.url, events: ['message.received'], active: true });
    input.webhookId = webhook.id;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    if (second?.isInitialized) await second.destroy();
    if (ds?.isInitialized) await ds.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.destroy();
    }
  });

  it('filters subscriptions before a batch and advances past failed deliveries', async () => {
    await failures.save({
      ...input,
      webhookId: 'removed',
      idempotencyKey: 'skipped',
      payload: {},
      createdAt: new Date(Date.now() - 3000),
    });
    await failures.save({
      ...input,
      idempotencyKey: 'bad',
      payload: { body: 'bad' },
      createdAt: new Date(Date.now() - 2000),
    });
    await failures.save({
      ...input,
      idempotencyKey: 'healthy',
      payload: { body: 'healthy' },
      createdAt: new Date(Date.now() - 1000),
    });
    await failures.save({ ...input, event: 'message.ack', idempotencyKey: 'unsubscribed', payload: {} });
    await failures.save({
      ...input,
      idempotencyKey: 'expired',
      payload: {},
      createdAt: new Date(Date.now() - 25 * 3600000),
    });
    const delivery = {
      redeliver: jest.fn(async (_webhook: Webhook, _session: string, _event: string, key: string) => {
        if (key === 'bad') {
          await recordWebhookDeliveryFailure(failures, logger, { ...input, idempotencyKey: key, attempts: 1 });
          return 'failed';
        }
        await failures.delete({ idempotencyKey: key });
        return 'delivered';
      }),
    };
    const service = new WebhookRedriveService(webhooks, failures, delivery as never, config);
    expect(await service.redrive({ limit: 1 }, [sessionId])).toMatchObject({ failed: 1, remaining: 2 });
    expect(await service.redrive({ limit: 1 }, [sessionId])).toMatchObject({ delivered: 1, remaining: 1 });
    expect(delivery.redeliver.mock.calls.map(call => call[3])).toEqual(['bad', 'healthy']);
    const unsubscribed = await failures.findOneByOrFail({ idempotencyKey: 'unsubscribed' });
    await webhooks.update({ id: input.webhookId }, { events: ['*'] });
    expect(await service.redrive({ ids: [unsubscribed.id] })).toMatchObject({ delivered: 1, remaining: 0 });
    const disabled = new WebhookRedriveService(
      webhooks,
      failures,
      delivery as never,
      new ConfigService({ webhook: { failurePayloadRetentionHours: 0 } }),
    );
    expect(await disabled.redrive({})).toMatchObject({ redriven: 0, remaining: 0 });

    expect(await service.redrive({ sessionId: 'outside' }, [sessionId])).toMatchObject({ redriven: 0 });
  });

  it('walks past held rows across pages on PostgreSQL', async () => {
    const held = new Set<string>();
    const heldRows = [];
    const base = Date.now() - 10_000;
    for (let i = 0; i < 3; i++) {
      const key = `msg_${sessionId}_held-${i}_${input.webhookId}`;
      held.add(key);
      heldRows.push(
        await failures.save({
          ...input,
          attempts: 1,
          idempotencyKey: key,
          payload: { id: `held-${i}` },
          createdAt: new Date(base + i * 1000),
        }),
      );
    }
    const unheldKeys: string[] = [];
    for (let i = 0; i < 2; i++) {
      const key = `msg_${sessionId}_unheld-${i}_${input.webhookId}`;
      unheldKeys.push(key);
      await failures.save({
        ...input,
        attempts: 1,
        idempotencyKey: key,
        payload: { id: `unheld-${i}` },
        createdAt: new Date(base + (3 + i) * 1000),
      });
    }
    const delivery = {
      isMessageHeld: jest.fn((key: string) => held.has(key)),
      redeliver: jest.fn(async (_webhook: Webhook, _session: string, _event: string, key: string) => {
        await failures.delete({ idempotencyKey: key });
        return 'delivered';
      }),
    };
    const service = new WebhookRedriveService(webhooks, failures, delivery as never, config);

    expect(await service.redrive({ limit: 2 }, [sessionId])).toMatchObject({
      delivered: 2,
      skipped: 3,
      remaining: 0,
    });
    expect(delivery.redeliver.mock.calls.map(call => call[3])).toEqual(unheldKeys);
    for (const row of heldRows) {
      expect((await failures.findOneByOrFail({ id: row.id })).attempts).toBe(1);
    }
    expect(await service.redrive({ limit: 2 }, [sessionId])).toMatchObject({
      redriven: 0,
      skipped: 3,
      remaining: 0,
    });
  });

  // The replay skips an opt-in event for a webhook that only subscribes to '*' without spending an
  // attempt, so a row selected for one would sit at the head of every batch for good.
  it('leaves an opt-in event out of the batch of a webhook that only subscribes to *', async () => {
    await webhooks.update({ id: input.webhookId }, { events: ['*'] });
    await failures.save({
      ...input,
      event: 'message.receipt',
      idempotencyKey: 'receipt',
      payload: {},
      createdAt: new Date(Date.now() - 2000),
    });
    await failures.save({
      ...input,
      idempotencyKey: 'ordinary',
      payload: { body: 'ok' },
      createdAt: new Date(Date.now() - 1000),
    });
    const delivery = {
      redeliver: jest.fn(async (_webhook: Webhook, _session: string, _event: string, key: string) => {
        await failures.delete({ idempotencyKey: key });
        return 'delivered';
      }),
    };
    const service = new WebhookRedriveService(webhooks, failures, delivery as never, config);

    expect(await service.redrive({ limit: 1 }, [sessionId])).toMatchObject({ delivered: 1, remaining: 0 });
    expect(delivery.redeliver.mock.calls.map(call => call[3])).toEqual(['ordinary']);

    await webhooks.update({ id: input.webhookId }, { events: ['message.receipt'] });
    expect(await service.redrive({ limit: 1 }, [sessionId])).toMatchObject({ delivered: 1, remaining: 0 });
    expect(delivery.redeliver.mock.calls.map(call => call[3])).toEqual(['ordinary', 'receipt']);
  });

  it('ignores malformed, non-RFC-whitespace, non-array, empty, and null webhook events during redrive even with standard_conforming_strings off', async () => {
    const rawPayloads: Array<string | null> = [
      '{not-json',
      '{"a":1}',
      '[123]',
      '\x0b[]',
      '\x0c["message.received"]',
      '\u00a0["message.received"]',
      '[]',
      null,
    ];
    await ds.query('ALTER TABLE webhooks ALTER COLUMN events DROP NOT NULL');
    try {
      for (const [index, raw] of rawPayloads.entries()) {
        const badWebhook = await webhooks.save({
          sessionId,
          url: input.url,
          events: ['message.received'],
          active: true,
        });
        await ds.query('UPDATE webhooks SET events = $1 WHERE id = $2', [raw, badWebhook.id]);
        await failures.save({
          ...input,
          webhookId: badWebhook.id,
          idempotencyKey: `bad-events-${index}`,
          payload: { index },
        });
      }

      const spacedWebhook = await webhooks.save({
        sessionId,
        url: input.url,
        events: ['message.received'],
        active: true,
      });
      await ds.query('UPDATE webhooks SET events = $1 WHERE id = $2', [
        ' \t\r\n[ "message.received" ]\r\n',
        spacedWebhook.id,
      ]);

      await failures.save({ ...input, idempotencyKey: 'healthy-default', payload: { ok: 1 } });
      await failures.save({
        ...input,
        webhookId: spacedWebhook.id,
        idempotencyKey: 'healthy-rfc-ws',
        payload: { ok: 2 },
      });

      const delivery = {
        redeliver: jest.fn(async (_webhook: Webhook, _session: string, _event: string, key: string) => {
          await failures.delete({ idempotencyKey: key });
          return 'delivered';
        }),
      };
      const service = new WebhookRedriveService(webhooks, failures, delivery as never, config);
      expect(await service.redrive({}, [sessionId])).toMatchObject({ delivered: 2, skipped: 0, remaining: 0 });
      expect(delivery.redeliver.mock.calls.map(call => call[3]).sort()).toEqual(['healthy-default', 'healthy-rfc-ws']);

      await failures.save({ ...input, idempotencyKey: 'healthy-scs-off', payload: { ok: 3 } });
      await ds.transaction(async manager => {
        await manager.query('SET LOCAL standard_conforming_strings = off');
        const txFailures = manager.getRepository(WebhookDeliveryFailure);
        const txDelivery = {
          redeliver: jest.fn(async (_webhook: Webhook, _session: string, _event: string, key: string) => {
            await txFailures.delete({ idempotencyKey: key });
            return 'delivered';
          }),
        };
        const txService = new WebhookRedriveService(
          manager.getRepository(Webhook),
          txFailures,
          txDelivery as never,
          config,
        );
        expect(await txService.redrive({}, [sessionId])).toMatchObject({ delivered: 1, skipped: 0, remaining: 0 });
        expect(txDelivery.redeliver.mock.calls.map(call => call[3])).toEqual(['healthy-scs-off']);
      });
    } finally {
      await ds.query('DELETE FROM webhooks WHERE events IS NULL');
      await ds.query('ALTER TABLE webhooks ALTER COLUMN events SET NOT NULL');
    }
  });

  it('lists a row of a deleted webhook or another session as not replayable, a disabled one as replayable', async () => {
    const listing = new WebhookService(webhooks, failures, {} as never, config, {} as never);
    const save = () => webhooks.save({ sessionId, url: input.url, events: ['message.received'] });
    const [disabled, deleted] = [await save(), await save()];
    await webhooks.update({ id: disabled.id }, { active: false });
    const add = (webhookId: string, idempotencyKey: string, rowSession = sessionId) =>
      failures.save(
        failures.create({ ...input, webhookId, idempotencyKey, sessionId: rowSession, payload: { id: 1 } }),
      );
    const rows = {
      kept: await add(input.webhookId, 'kept'),
      disabled: await add(disabled.id, 'disabled'),
      deleted: await add(deleted.id, 'deleted'),
      foreign: await add(input.webhookId, 'foreign', randomUUID()),
    };
    await webhooks.delete({ id: deleted.id });

    const flags = new Map((await listing.listDeliveryFailures({}, null)).map(r => [r.id, r.replayable]));

    expect(flags.get(rows.kept.id)).toBe(true);
    expect(flags.get(rows.disabled.id)).toBe(true);
    expect(flags.get(rows.deleted.id)).toBe(false);
    expect(flags.get(rows.foreign.id)).toBe(false);
  });

  it('converges two connections on one terminal identity', async () => {
    const result = await Promise.all([
      recordWebhookDeliveryFailure(failures, logger, input),
      recordWebhookDeliveryFailure(second.getRepository(WebhookDeliveryFailure), logger, { ...input, attempts: 1 }),
    ]);
    expect(result.sort()).toEqual([false, true]);
    expect(await failures.count()).toBe(1);
    expect((await failures.findOneByOrFail({ idempotencyKey: 'key' })).attempts).toBe(4);
  });

  it('upgrades duplicate terminal records while preserving replay data', async () => {
    await ds.query(`DROP INDEX "${schema}"."UQ_webhook_delivery_failures_terminal"`);
    await failures.save({ ...input, payload: { body: 'retained' } });
    await failures.save({ ...input, attempts: 5 });
    const migration = new DeduplicateTerminalWebhookFailures1787200000000();
    await migration.up(ds.createQueryRunner());
    expect(await failures.count()).toBe(1);
    const row = await failures.findOneOrFail({ where: { idempotencyKey: 'key' }, select: { id: true, payload: true } });
    expect(row.payload).toEqual({ body: 'retained' });
    await expect(failures.save({ ...input })).rejects.toThrow();
  });

  it('advances outbox pages without rounding PostgreSQL timestamp precision', async () => {
    const repository = ds.getRepository(WebhookOutboxEvent);
    const outbox = new WebhookOutboxService(repository);
    for (let i = 1; i <= 3; i++) {
      const row = await repository.save({
        webhookId: input.webhookId,
        sessionId,
        event: input.event,
        idempotencyKey: `precision-${i}`,
        deliveryId: `job-${i}`,
        payload: { body: 'retained' },
        state: 'queued',
        attempts: 0,
      });
      await ds.query('UPDATE webhook_outbox_events SET "createdAt" = $1 WHERE id = $2', [
        `2026-01-01 00:00:00.000${i}00`,
        row.id,
      ]);
    }
    let cursor: string | undefined;
    for (let i = 1; i <= 3; i++) {
      const rows = await outbox.findStale(new Date(), 1, cursor);
      expect(rows.map(row => row.idempotencyKey)).toEqual([`precision-${i}`]);
      cursor = rows[0].id;
    }
    expect(await outbox.findStale(new Date(), 1, cursor)).toEqual([]);
  });

  it('retains queued outbox data and never reopens a settled row', async () => {
    const repository = ds.getRepository(WebhookOutboxEvent);
    const outbox = new WebhookOutboxService(repository);
    await outbox.open({ ...input, payload: { body: 'retained' }, deliveryId: 'job' });
    await outbox.markQueued(input.webhookId, 'key', 'job');
    await repository.update({ idempotencyKey: 'key' }, { createdAt: new Date(0) });
    expect(await outbox.pruneSettled(1)).toBe(0);
    expect(await outbox.findStale(new Date(), 1)).toEqual([
      expect.objectContaining({ state: 'queued', payload: { body: 'retained' } }),
    ]);
    await outbox.close(input.webhookId, 'key', 'dispatched', input.event);
    await outbox.markQueued(input.webhookId, 'key', 'late');
    expect(await repository.findOneByOrFail({ idempotencyKey: 'key' })).toMatchObject({
      state: 'dispatched',
      payload: null,
    });
  });

  it('publishes verified media atomically and preserves concurrent metadata', async () => {
    const repository = ds.getRepository(Message);
    const bytes = Buffer.from('verified media');
    const storage = {
      putFile: jest.fn().mockResolvedValue(undefined),
      getFile: jest.fn().mockResolvedValue(bytes),
      deleteFile: jest.fn().mockResolvedValue(undefined),
    };
    const archive = new ChatMediaArchiveService(
      repository,
      storage as unknown as StorageService,
      new ConfigService({ chatMedia: { archiveEnabled: true, inlineMode: 'archive' } }),
    );
    const metadata = { media: { mimetype: 'image/png', data: bytes.toString('base64') } };
    const base = {
      sessionId,
      chatId: 'test@c.us',
      from: 'test@c.us',
      to: 'self@c.us',
      body: '',
      type: 'image',
      direction: MessageDirection.INCOMING,
      status: MessageStatus.SENT,
      timestamp: 1,
      metadata,
    };
    const first = await repository.save({ ...base, waMessageId: 'success' });
    expect(await archive.archive(first)).not.toBeNull();
    expect((await repository.findOneByOrFail({ id: first.id })).metadata?.media).toMatchObject({
      archived: true,
      omitted: true,
    });
    await updateMessageMetadata(repository, { id: first.id }, current =>
      mergeSentMetadata(current, { ...metadata, quotedMessage: { id: 'quoted' } }),
    );
    const archived = (await repository.findOneByOrFail({ id: first.id })).metadata;
    expect(archived.media).toMatchObject({ archived: true, omitted: true });
    expect(archived.quotedMessage).toEqual({ id: 'quoted' });
    const update = repository.update.bind(repository);
    jest.spyOn(repository, 'update').mockImplementationOnce(async (where, patch) => {
      await update({ id: first.id }, { metadata: { ...archived, reactions: { a: 'first' } } });
      return update(where, patch);
    });
    await updateMessageMetadata(repository, { id: first.id }, current => ({
      ...current,
      reactions: { ...(current.reactions as Record<string, string>), b: 'second' },
    }));
    expect((await repository.findOneByOrFail({ id: first.id })).metadata).toMatchObject({
      media: { archived: true, omitted: true },
      reactions: { a: 'first', b: 'second' },
    });
    const raced = await repository.save({ ...base, waMessageId: 'race' });
    const find = repository.findOne.bind(repository);
    const findOnce = jest.spyOn(repository, 'findOne').mockImplementationOnce(async options => {
      const snapshot = await find(options);
      await repository.update({ id: raced.id }, { metadata: { ...metadata, reactions: ['kept'] } });
      return snapshot;
    });
    const archivedRaceKey = await archive.archive(raced);
    findOnce.mockRestore();
    expect(archivedRaceKey).toMatch(/^chat-media\//);
    expect(await repository.findOneByOrFail({ id: raced.id })).toMatchObject({
      mediaPath: archivedRaceKey,
      metadata: {
        media: { mimetype: 'image/png', omitted: true, sizeBytes: bytes.length, archived: true },
        reactions: ['kept'],
      },
    });

    const exhausted = await repository.save({ ...base, waMessageId: 'race-exhausted' });
    let step = 0;
    const findAll = jest.spyOn(repository, 'findOne').mockImplementation(async options => {
      const snapshot = await find(options);
      step += 1;
      await repository.update({ id: exhausted.id }, { metadata: { ...metadata, reactions: [`kept-${step}`] } });
      return snapshot;
    });
    expect(await archive.archive(exhausted)).toBeNull();
    findAll.mockRestore();
    expect(await repository.findOneByOrFail({ id: exhausted.id })).toMatchObject({
      mediaPath: null,
      metadata: { ...metadata, reactions: [`kept-${step}`] },
    });
  });
  // A retention backlog is removed in statements of one batch, fed by a read that looks ahead: a read after every
  // statement goes back over the entries of rows already deleted that a vacuum has not removed yet.
  describe('retention prunes of a backlog', () => {
    const seedOutbox = (count: number, state: string, prefix: string): Promise<unknown> =>
      ds.query(
        `INSERT INTO webhook_outbox_events (id, "webhookId", "sessionId", event, "idempotencyKey", "deliveryId", payload, state, attempts, "createdAt")
         SELECT gen_random_uuid(), 'wh-1', 'sess-1', 'message.ack', '${prefix}-' || i, 'dlv-${prefix}-' || i, NULL, '${state}', 0, now() - interval '30 days'
         FROM generate_series(1, $1) AS i`,
        [count],
      );
    const seedFailures = (count: number, prefix: string, age: string): Promise<unknown> =>
      ds.query(
        `INSERT INTO webhook_delivery_failures (id, "webhookId", "sessionId", event, url, "idempotencyKey", "deliveryId", attempts, "lastStatusCode", "lastError", payload, "createdAt")
         SELECT gen_random_uuid(), 'wh-1', 'sess-1', 'message.received', 'https://receiver.example/hook', '${prefix}-' || i, 'dlv-${prefix}-' || i, 3, 503, 'HTTP 503: unavailable', '{"event":"message.received"}'::jsonb, now() - interval '${age}'
         FROM generate_series(1, $1) AS i`,
        [count],
      );
    const sizes = (spy: jest.SpyInstance): number[] =>
      (spy.mock.calls as unknown[][]).map(([ids]) => (ids as string[]).length);

    it('removes settled outbox rows with one read per twenty statements, and keeps the rows a replay needs', async () => {
      const outbox = ds.getRepository(WebhookOutboxEvent);
      const backlog = PRUNE_BATCH_SIZE * PRUNE_READ_AHEAD_POSTGRES + 700;
      await seedOutbox(backlog, 'dispatched', 'old');
      await seedOutbox(3, 'pending', 'held');
      await seedOutbox(2, 'queued', 'queued');
      const find = jest.spyOn(outbox, 'find');
      const remove = jest.spyOn(Repository.prototype, 'delete');

      await expect(new WebhookOutboxService(outbox).pruneSettled(7)).resolves.toBe(backlog);

      expect(find.mock.calls.map(([options]) => options?.take)).toEqual([
        PRUNE_BATCH_SIZE * PRUNE_READ_AHEAD_POSTGRES,
        PRUNE_BATCH_SIZE * PRUNE_READ_AHEAD_POSTGRES,
      ]);
      expect(sizes(remove)).toHaveLength(Math.ceil(backlog / PRUNE_BATCH_SIZE));
      expect(Math.max(...sizes(remove))).toBe(PRUNE_BATCH_SIZE);
      expect(await outbox.count()).toBe(5);
    });

    it('keeps a settled row of a message a handler filed elsewhere while a failed delivery keeps a copy of it', async () => {
      const outbox = ds.getRepository(WebhookOutboxEvent);
      await ds.query(
        `INSERT INTO webhook_outbox_events (id, "webhookId", "sessionId", event, "idempotencyKey", "deliveryId", payload, state, attempts, "createdAt", "engineRef")
         SELECT gen_random_uuid(), 'wh-1', 'sess-1', 'message.sent', k, 'dlv-' || k, NULL, 'failed', 1, now() - interval '30 days', r
         FROM (VALUES ('moved-kept', '{"chatId":"628111@c.us","direction":"outgoing","author":null}'),
                      ('moved-gone', '{"chatId":"628111@c.us","direction":"outgoing","author":null}'),
                      ('plain-kept', NULL)) AS v(k, r)`,
      );
      await seedFailures(1, 'moved-kept-x', '1 day');
      await ds.query(`UPDATE webhook_delivery_failures SET "idempotencyKey" = 'moved-kept'`);
      await ds.query(
        `INSERT INTO webhook_delivery_failures (id, "webhookId", "sessionId", event, url, "idempotencyKey", "deliveryId", attempts, "lastStatusCode", "lastError", payload, "createdAt")
         VALUES (gen_random_uuid(), 'wh-1', 'sess-1', 'message.sent', 'https://receiver.example/hook', 'plain-kept', 'dlv-plain', 3, 503, 'HTTP 503', '{"id":"P"}'::jsonb, now())`,
      );

      await expect(new WebhookOutboxService(outbox).pruneSettled(7)).resolves.toBe(2);

      expect((await outbox.find()).map(row => row.idempotencyKey)).toEqual(['moved-kept']);
    });

    it('clears the payloads of a backlog of failure rows, then expires the rows, in bounded statements', async () => {
      const backlog = 2 * PRUNE_BATCH_SIZE + 300;
      await seedFailures(backlog, 'old', '200 days');
      await seedFailures(4, 'recent', '1 minute');
      const service = new WebhookService(null as never, failures, null as never, null as never, null as never);
      const update = jest.spyOn(Repository.prototype, 'update');
      const remove = jest.spyOn(Repository.prototype, 'delete');

      await expect(service.pruneDeliveryFailurePayloads(72)).resolves.toBe(backlog);

      expect(sizes(update)).toEqual([PRUNE_BATCH_SIZE, PRUNE_BATCH_SIZE, 300]);
      expect(await failures.count()).toBe(backlog + 4);
      const held = await ds.query<Array<{ held: string }>>(
        `SELECT count(*) AS held FROM webhook_delivery_failures WHERE payload IS NOT NULL`,
      );
      expect(Number(held[0].held)).toBe(4);

      await expect(service.pruneDeliveryFailures(90)).resolves.toBe(backlog);

      expect(sizes(remove)).toEqual([PRUNE_BATCH_SIZE, PRUNE_BATCH_SIZE, 300]);
      expect(await failures.count()).toBe(4);
    });

    it('reads an OR of conditions in the order it is given, up to its cap', async () => {
      await seedOutbox(5, 'failed', 'failed');
      await ds.query(
        `UPDATE webhook_outbox_events SET state = NULL WHERE "idempotencyKey" IN ('failed-1', 'failed-2')`,
      );
      await seedOutbox(3, 'pending', 'held');
      const outbox = ds.getRepository(WebhookOutboxEvent);

      const removed = await pruneInBatches({
        repository: outbox,
        where: [{ state: 'failed' }, { state: IsNull() }],
        order: { idempotencyKey: 'ASC' },
        maxRows: 3,
      });

      expect(removed).toBe(3);
      const left = (await outbox.find({ order: { idempotencyKey: 'ASC' } })).map(row => row.idempotencyKey);
      expect(left).toEqual(['failed-4', 'failed-5', 'held-1', 'held-2', 'held-3']);
    });
  });

  // A request answers its 503 for these, and the recovery queue keeps the write it was making: read here from the errors
  // PostgreSQL and its driver raise, through TypeORM, not from their codes alone.
  describe('a statement PostgreSQL aborted or canceled', () => {
    const settled = (work: Promise<unknown>): Promise<unknown> =>
      work.then(
        () => undefined,
        (error: unknown) => error,
      );
    const lock = 'UPDATE webhooks SET url = url WHERE id = $1';

    it('reads a transaction aborted on a deadlock as one worth another try', async () => {
      const other = await webhooks.save({ sessionId, url: input.url, events: ['message.received'], active: true });
      const [one, two] = [ds.createQueryRunner(), second.createQueryRunner()];
      await Promise.all([one.connect(), two.connect()]);
      await Promise.all([one.startTransaction(), two.startTransaction()]);
      const waits: Array<Promise<unknown>> = [];
      try {
        await one.query(lock, [input.webhookId]);
        await two.query(lock, [other.id]);
        waits.push(settled(one.query(lock, [other.id])), settled(two.query(lock, [input.webhookId])));
        // One of the two is aborted, which lets its locks go: the other then goes through.
        const errors = (await Promise.all(waits)).filter(outcome => outcome !== undefined);

        expect(errors).toHaveLength(1);
        const [error] = errors;
        expect(isDeadlock(error)).toBe(true);
        expect(isCanceledStatement(error)).toBe(false);
        expect(isTransientDbError(error)).toBe(true);
        expect(isDatabaseError(error)).toBe(true);
        expect(isDatabaseUnavailable(error)).toBe(true);
      } finally {
        await Promise.all([one.rollbackTransaction(), two.rollbackTransaction()]);
        await Promise.all(waits);
        await Promise.all([one.release(), two.release()]);
      }
    }, 15000);

    it('reads a statement canceled past its time limit, while it waited for a lock, as one that changed nothing', async () => {
      const [holder, waiter] = [ds.createQueryRunner(), second.createQueryRunner()];
      await Promise.all([holder.connect(), waiter.connect()]);
      await Promise.all([holder.startTransaction(), waiter.startTransaction()]);
      try {
        await holder.query(lock, [input.webhookId]);
        await waiter.query(`SET LOCAL statement_timeout = '200ms'`);
        const error = await settled(waiter.query(lock, [input.webhookId]));

        expect(isCanceledStatement(error)).toBe(true);
        expect(isDeadlock(error)).toBe(false);
        expect(isDatabaseError(error)).toBe(true);
        expect(isDatabaseUnavailable(error)).toBe(true);
      } finally {
        await Promise.all([holder.rollbackTransaction(), waiter.rollbackTransaction()]);
        await Promise.all([holder.release(), waiter.release()]);
      }
    });
  });
});
