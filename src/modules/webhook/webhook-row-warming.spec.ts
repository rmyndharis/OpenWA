import type { DataSource } from 'typeorm';
import { MessageDirection, type MessageEngineRef } from '../message/entities/message.entity';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Webhook } from './entities/webhook.entity';
import { WebhookDeliveryFailure } from './entities/webhook-delivery-failure.entity';
import { WebhookOutboxEvent } from './entities/webhook-outbox-event.entity';
import { WebhookDeliveryService } from './webhook-delivery.service';
import { messageDeliveryKeys, WebhookOutboxService } from './webhook-outbox.service';
import { WebhookRedriveService } from './webhook-redrive.service';
import { mainThreadStatements, openWalDataSource } from '../../../test/helpers/main-thread-statements';

// A delivery keeps the event it carries, inline media included, ahead of the columns that tell its state, and a failed
// one keeps a copy of it. Hours old, such a row is read from the disk by a delivery's check of its row, the sweep of
// stranded deliveries, a change of its message and an operator's redrive, on the event loop: a reader thread reads the
// rows first.
describe('a webhook delivery row is read on a reader thread before the main thread reads it', () => {
  const MESSAGE = 'm1';
  const payload = { messageId: MESSAGE, body: 'hi', media: { data: 'QUFB'.repeat(200_000) } };
  const config = {
    get: (key: string, fallback?: unknown) => (key === 'webhook.failurePayloadRetentionHours' ? 24 : fallback),
  };
  let ds: DataSource;
  let close: () => Promise<void>;
  let outbox: WebhookOutboxService;
  let delivery: WebhookDeliveryService;
  let sessionId: string;
  let webhook: Webhook;
  let key: string;

  beforeEach(async () => {
    ({ dataSource: ds, close } = await openWalDataSource([
      Session,
      Webhook,
      WebhookOutboxEvent,
      WebhookDeliveryFailure,
    ]));
    const sessions = ds.getRepository(Session);
    sessionId = (await sessions.save(sessions.create({ name: 'warm', status: SessionStatus.READY, config: {} }))).id;
    const webhooks = ds.getRepository(Webhook);
    webhook = await webhooks.save(
      webhooks.create({
        sessionId,
        url: 'https://receiver.example/hook',
        events: ['message.received'],
        secret: null,
        headers: {},
        filters: null,
        active: true,
        retryCount: 1,
      }),
    );
    key = messageDeliveryKeys(sessionId, MESSAGE).keyFor(webhook.id);
    const row = { webhookId: webhook.id, sessionId, event: 'message.received', idempotencyKey: key, payload };
    await ds.getRepository(WebhookOutboxEvent).insert({
      ...row,
      deliveryId: 'd1',
      state: 'pending',
      createdAt: new Date(Date.UTC(2026, 0, 1)),
    });
    await ds.getRepository(WebhookDeliveryFailure).insert({
      ...row,
      url: webhook.url,
      deliveryId: 'd0',
      attempts: 1,
      lastError: 'refused',
    });
    outbox = new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent));
    delivery = new WebhookDeliveryService(
      ds.getRepository(Webhook),
      ds.getRepository(WebhookDeliveryFailure),
      config as never,
      {} as never,
      outbox,
    );
  });

  afterEach(async () => {
    await delivery.onModuleDestroy();
    jest.restoreAllMocks();
    await close();
  });

  it.each([
    ["a delivery's check of its row", () => outbox.currentMessagePayload(webhook.id, key, 'message.received')],
    ['the sweep of stranded deliveries', () => outbox.findStale(new Date(), 10)],
  ])('for %s', async (_what: string, work: () => Promise<unknown>) => {
    const { timeline } = await mainThreadStatements(ds, work);

    const at = timeline.findIndex(event => !event.op && event.sql.includes('AS "WebhookOutboxEvent_payload"'));
    expect(at).toBeGreaterThan(0);
    expect(timeline[at - 1]).toMatchObject({ op: 'drain' });
    expect(timeline[at - 1].sql).toContain('"warm_payload"');
  });

  it.each([
    [
      'a change of its message, of the open deliveries and the copies failed ones keep',
      ['AS "o_payload"', 'AS "f_payload"'],
      () => delivery.changeMessageCopies(sessionId, MESSAGE, { kind: 'redact' }),
    ],
    [
      "an operator's redrive of a failed delivery",
      ['AS "failure_payload"'],
      () =>
        new WebhookRedriveService(
          ds.getRepository(Webhook),
          ds.getRepository(WebhookDeliveryFailure),
          { redeliver: () => Promise.resolve('delivered') } as never,
          config as never,
        ).redrive({}),
    ],
  ])('for %s', async (_what: string, reads: string[], work: () => Promise<unknown>) => {
    const { timeline } = await mainThreadStatements(ds, work);

    for (const read of reads) {
      const at = timeline.flatMap((event, index) => (!event.op && event.sql.includes(read) ? [index] : []));
      expect({ read, found: at.length > 0 }).toEqual({ read, found: true });
      for (const index of at) expect(timeline[index - 1]).toEqual({ op: 'drain', sql: timeline[index].sql });
    }
  });

  // Every open delivery of the session is read through its index; the state is stored after the payload, so testing it
  // first would read the payload of every other message's open delivery, on every change of this one.
  it.each([
    ['delivery', '"o"."event" IN (?, ?)'],
    ['edit', '"o"."event" IN (?)'],
  ])('tests the key of an open %s before its state when a change of a message looks for them', async (_row, events) => {
    const { statements } = await mainThreadStatements(ds, () =>
      outbox.changeOpenForMessage(sessionId, MESSAGE, { kind: 'redact' }),
    );
    const sql = statements.find(statement => statement.includes(events));
    expect(sql).toBeDefined();
    const columns = await ds.query<Array<{ name: string }>>(`PRAGMA table_info("webhook_outbox_events")`);
    const [{ rootpage }] = await ds.query<Array<{ rootpage: number }>>(
      `SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'webhook_outbox_events'`,
    );
    const ops = await ds.query<Array<{ opcode: string; p1: number; p2: number; p4: unknown }>>(
      `EXPLAIN ${sql}`,
      sql!.match(/\?/g)!.map(() => null),
    );
    const table = ops.find(op => op.opcode === 'OpenRead' && op.p2 === rootpage)!.p1;

    const keyTest = ops.findIndex(op => op.opcode === 'Function' && String(op.p4).startsWith('like'));
    const stateRead = ops.findIndex(
      op => op.opcode === 'Column' && op.p1 === table && op.p2 === columns.findIndex(c => c.name === 'state'),
    );
    expect(keyTest).toBeGreaterThan(-1);
    expect(stateRead).toBeGreaterThan(keyTest);
  });

  it('looks up the engine reports of the copies failed deliveries keep by their keys, without reading every row', async () => {
    const { statements } = await mainThreadStatements(ds, () =>
      outbox.engineRefsFor([{ webhookId: webhook.id, idempotencyKey: key }]),
    );
    const sql = statements.find(statement => statement.includes('"engineRef"'));
    expect(sql).toBeDefined();

    const plan = await ds.query<Array<{ detail: string }>>(
      `EXPLAIN QUERY PLAN ${sql}`,
      sql!.match(/\?/g)!.map(() => null),
    );

    expect(plan.map(step => step.detail).join(' | ')).toMatch(
      /^SEARCH .* USING INDEX UQ_webhook_outbox_events_webhook_key/,
    );
  });

  // SQLite refuses a condition nested deeper than 1000 terms, and a message edited often enough, with a few webhooks,
  // keeps that many failed copies.
  it('looks up the engine reports of more failed copies than one condition can name', async () => {
    const keys = Array.from({ length: 1200 }, (_, index) => ({ webhookId: webhook.id, idempotencyKey: `k${index}` }));
    const engineRef: MessageEngineRef = { chatId: '628111@c.us', direction: MessageDirection.INCOMING };
    for (const index of [0, 1150]) {
      await ds.getRepository(WebhookOutboxEvent).insert({
        webhookId: webhook.id,
        sessionId,
        event: 'message.edited',
        idempotencyKey: `k${index}`,
        payload: { messageId: MESSAGE },
        deliveryId: `d-k${index}`,
        state: 'failed',
        engineRef,
      });
    }

    const refs = await outbox.engineRefsFor(keys);

    expect([...refs.keys()]).toEqual([`${webhook.id}\u0000k0`, `${webhook.id}\u0000k1150`]);
    expect(refs.get(`${webhook.id}\u0000k1150`)).toEqual(engineRef);
  });
});
