jest.mock('dns/promises', () => ({
  lookup: jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));

jest.mock('undici', () => {
  const actual = jest.requireActual<typeof import('undici')>('undici');
  return { __esModule: true, ...actual, fetch: jest.fn() };
});

import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { BetterSqlite3QueryRunner } from 'typeorm/driver/better-sqlite3/BetterSqlite3QueryRunner';
import { ConfigService } from '@nestjs/config';
import { fetch as undiciFetch } from 'undici';
import { Session, SessionStatus } from './entities/session.entity';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { Webhook } from '../webhook/entities/webhook.entity';
import { WebhookOutboxEvent } from '../webhook/entities/webhook-outbox-event.entity';
import { WebhookDeliveryFailure } from '../webhook/entities/webhook-delivery-failure.entity';
import { WebhookOutboxService } from '../webhook/webhook-outbox.service';
import { WebhookDeliveryService } from '../webhook/webhook-delivery.service';
import { WebhookService } from '../webhook/webhook.service';
import { WebhookReconcilerService } from '../webhook/webhook-reconciler.service';
import type { ParkedChange } from './message-change-park';
import { MessageProjector, PARKED_CHANGE_MAX_AGE_MS, PARKED_VARIANTS_MAX } from './message-projector.service';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { RECOVERY_MAX_BYTES, RECOVERY_MAX_RECORD_FAILURES, RecoveryQueue } from '../../common/utils/recovery-queue';
import { SessionOwnershipService } from './session-ownership.service';
import * as sharedConnection from '../../common/utils/shared-connection';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { HookManager } from '../../core/hooks';
import { EventsGateway } from '../events/events.gateway';
import { StatusStoreService } from '../status-store/status-store.service';
import { SessionLidResolver } from './session-lid-resolver.service';
import { LoggerService } from '../../common/services/logger.service';
import { waitUntil } from '../../../test/helpers/wait-until';
import type { IncomingMessage, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';

const CHAT = '628111@c.us';
const REFUSED = 'REFUSED text';
const LID = '999555@lid';
const OTHER_CHAT = '628999@c.us';

/**
 * A change the database refuses (its write fails, or the read that judges it does) is kept and written once the database
 * answers, judged then as it would have been: never written to a row nobody could read, never dropped for that.
 */
describe('Changes the database refused, kept until it answers (SQLite)', () => {
  const mockFetch = undiciFetch as jest.Mock;
  let ds: DataSource;
  let outbox: WebhookOutboxService;
  let delivery: WebhookDeliveryService;
  let reconciler: WebhookReconcilerService;
  let hookManager: HookManager;
  let engines: EngineRegistry;
  let engine: IWhatsAppEngine;
  let projector: MessageProjector;
  let sessionId: string;
  let webhookId: string;
  let owns: boolean;
  // 'on': every statement fails; 'reads': only the reads that judge a change against the row fail.
  // 'refuse': the database answers, but refuses a write of a message row that carries REFUSED, as for a bad value.
  let outage: 'off' | 'on' | 'reads' | 'refuse';
  // With 'refuse', a write of the row with this key is refused too.
  let refusedRow: string;
  const ioerr = (): Error => Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
  // eslint-disable-next-line @typescript-eslint/unbound-method -- a jest spy, read for its calls
  const lost = (): jest.Mock => LoggerService.prototype.error as jest.Mock;

  beforeEach(async () => {
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));
    outage = 'off';
    refusedRow = '\u0000';
    owns = true;

    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message, Webhook, WebhookOutboxEvent, WebhookDeliveryFailure],
      synchronize: true,
    }).initialize();
    sessionId = (
      await ds
        .getRepository(Session)
        .save(ds.getRepository(Session).create({ name: 'parked', status: SessionStatus.READY, config: {} }))
    ).id;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- applied below with the runner as `this`
    const realQuery = BetterSqlite3QueryRunner.prototype.query;
    jest.spyOn(BetterSqlite3QueryRunner.prototype, 'query').mockImplementation(function (
      this: BetterSqlite3QueryRunner,
      ...args: Parameters<BetterSqlite3QueryRunner['query']>
    ) {
      const sql = String(args[0]);
      const judging = /^\s*SELECT/i.test(sql) && sql.includes('"messages"') && sql.includes('"engineRef"');
      if (outage === 'on' || (outage === 'reads' && judging)) return Promise.reject(ioerr());
      const refused = JSON.stringify(args[1]);
      if (
        outage === 'refuse' &&
        /^\s*UPDATE "messages"/i.test(sql) &&
        (refused.includes(REFUSED) || refused.includes(refusedRow))
      ) {
        return Promise.reject(Object.assign(new Error('CHECK constraint failed'), { code: 'SQLITE_CONSTRAINT_CHECK' }));
      }
      return realQuery.apply(this, args);
    } as never);

    const configService = {
      get: <T>(key: string, defaultValue?: T): T => {
        const values: Record<string, unknown> = {
          'queue.enabled': false,
          'webhook.dispatchConcurrency': 8,
          'webhook.dispatchMaxQueued': 100,
          'webhook.timeout': 5000,
          'webhook.retryDelay': 50,
          'webhook.shutdownDrainMs': 1000,
          'webhook.failurePayloadRetentionHours': 0,
          'webhook.maxPayloadBytes': 1024 * 1024,
          'webhook.mediaInlineMaxBytes': 1024 * 1024,
        };
        return (key in values ? values[key] : defaultValue) as T;
      },
    } as unknown as ConfigService;
    hookManager = new HookManager();
    outbox = new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent));
    delivery = new WebhookDeliveryService(
      ds.getRepository(Webhook),
      ds.getRepository(WebhookDeliveryFailure),
      configService,
      hookManager,
      outbox,
    );
    const webhookService = new WebhookService(
      ds.getRepository(Webhook),
      ds.getRepository(WebhookDeliveryFailure),
      ds.getRepository(Session),
      configService,
      delivery,
    );
    reconciler = new WebhookReconcilerService(ds.getRepository(Webhook), outbox, delivery, configService);
    engines = new EngineRegistry();
    engine = {} as IWhatsAppEngine;
    engines.set(sessionId, engine);
    projector = new MessageProjector(
      ds.getRepository(Message),
      ds.getRepository(Session),
      engines,
      new Proxy({}, { get: () => jest.fn() }) as unknown as EventsGateway,
      webhookService,
      hookManager,
      {} as unknown as StatusStoreService,
      { resolveSenderPhone: jest.fn().mockResolvedValue(null) } as unknown as SessionLidResolver,
      configService,
      undefined,
      undefined,
      // The chat's phone is reported with LID.
      {
        findPhoneForLid: (jid: string) => Promise.resolve(jid === LID ? '628111' : null),
        findLidsForPhone: (phone: string) => Promise.resolve(phone === '628111' ? ['999555'] : []),
      } as unknown as LidMappingStoreService,
      { owns: () => owns } as unknown as SessionOwnershipService,
    );
    webhookId = (
      await ds.getRepository(Webhook).save(
        ds.getRepository(Webhook).create({
          sessionId,
          url: 'https://receiver.example/hook',
          events: ['message.received', 'message.sent'],
          secret: null,
          headers: {},
          filters: null,
          active: true,
          retryCount: 1,
        }),
      )
    ).id;
  });

  afterEach(async () => {
    // What a test leaves kept would be retried on its timer during a later test, against that test's clock and spies.
    projector.forgetSession(sessionId);
    outage = 'off';
    await delivery.onModuleDestroy();
    await reconciler.onModuleDestroy();
    await outbox.onModuleDestroy();
    await ds.destroy();
    jest.restoreAllMocks();
  });

  const settle = async (turns = 60): Promise<void> => {
    for (let turn = 0; turn < turns; turn++) await new Promise(resolve => setImmediate(resolve));
  };
  /** The database is back: the kept changes run now rather than on their timer. */
  const recover = async (): Promise<void> => {
    outage = 'off';
    await projector.retryParkedChanges();
    await settle();
  };
  const rowOf = (id: string): Promise<Message | null> =>
    ds.getRepository(Message).findOneBy({ sessionId, waMessageId: id });
  const outboxOf = async (id: string): Promise<Array<{ state: string | null; body?: unknown }>> =>
    (await ds.getRepository(WebhookOutboxEvent).find({ where: { sessionId } }))
      .filter(r => r.idempotencyKey.includes(`_${id}_`))
      .map(r => ({ state: r.state, body: (r.payload as { body?: unknown } | null)?.body }));
  const sweptBodies = async (): Promise<unknown[]> => {
    await reconciler.sweep(
      { intervalMs: 60_000, graceMs: 0, batchSize: 50, maxAttempts: 5 },
      new Date(Date.now() + 1000),
    );
    await settle();
    return mockFetch.mock.calls.map(
      ([, init]) => (JSON.parse((init as { body: string }).body) as { data: { body?: string } }).data.body,
    );
  };

  const changesLost = (): unknown[] =>
    lost()
      .mock.calls.map(([, , meta]) => meta as { action?: string } | undefined)
      .filter(meta => meta?.action === 'message_change_lost');
  /** How many times a change of the message was kept: each one is kept, with its age taken, as this is logged. */
  const keptTimes = (id: string): number =>
    (LoggerService.prototype.warn as jest.Mock).mock.calls.filter(
      ([, meta]) =>
        (meta as { action?: string; messageId?: string } | undefined)?.action === 'message_change_parked' &&
        (meta as { messageId?: string }).messageId === id,
    ).length;
  const keptFor = (id: string): boolean => keptTimes(id) > 0;
  const heldOnThisNode = (id: string): boolean =>
    delivery.isMessageHeld(`msg_${sessionId}_${id}_${webhookId}`, webhookId);
  const storeRow = async (id: string, chatId = CHAT, fromMe = false): Promise<void> => {
    await ds.getRepository(Message).insert({
      sessionId,
      waMessageId: id,
      chatId,
      from: fromMe ? '628222@c.us' : chatId,
      to: fromMe ? chatId : '628222@c.us',
      body: 'first text',
      type: 'text',
      direction: fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
      timestamp: 1_700_000_000,
    });
    await outbox.open({
      webhookId,
      sessionId,
      event: fromMe ? 'message.sent' : 'message.received',
      idempotencyKey: `msg_${sessionId}_${id}_${webhookId}`,
      deliveryId: `delivery-${id}`,
      payload: { id, chatId, fromMe, type: 'text', body: 'first text' },
    });
  };
  const message = (id: string, fromMe = false): IncomingMessage =>
    ({
      id,
      chatId: CHAT,
      from: fromMe ? '628222@c.us' : CHAT,
      to: fromMe ? CHAT : '628222@c.us',
      body: 'first text',
      type: 'text',
      timestamp: 1_700_000_000,
      fromMe,
    }) as IncomingMessage;
  const hand = (msg: IncomingMessage): void => {
    if (msg.fromMe) projector.handleOwnSendEcho(sessionId, engine, msg);
    else void projector.handleInboundMessage(sessionId, engine, msg);
  };

  const changes = {
    'an engine revoke': (id: string, fromMe = false) =>
      projector.handleMessageRevoked(
        sessionId,
        engine,
        { id, revokedId: id, chatId: CHAT, timestamp: 1_700_000_001 } as never,
        { fromMe },
      ),
    'a delete through the API': (id: string) =>
      void projector.recordRevoke(sessionId, id, { kind: 'revoke', chatId: CHAT }),
    'an edit': (id: string, fromMe = false) =>
      projector.applyMessageEditQueued(sessionId, {
        messageId: id,
        chatId: CHAT,
        body: 'edited text',
        fromMe,
      } as never),
  } as const;
  type Change = keyof typeof changes;
  const changed: Record<Change, { row: Record<string, unknown>; outbox: Record<string, unknown> }> = {
    'an engine revoke': { row: { type: 'revoked', body: '' }, outbox: { state: 'dispatched', body: undefined } },
    'a delete through the API': { row: { type: 'revoked', body: '' }, outbox: { state: 'pending', body: '' } },
    'an edit': { row: { body: 'edited text' }, outbox: { state: 'pending', body: 'edited text' } },
  };
  const each = Object.keys(changes) as Change[];
  /** What a kept announcement of the message carries once the change reached it: nothing once taken back. */
  const announcedAs: Record<Change, unknown[]> = {
    'an engine revoke': [],
    'a delete through the API': [''],
    'an edit': ['edited text'],
  };

  describe.each([
    ['an inbound message', false],
    ['an own-send echo', true],
  ] as const)('%s', (_label, fromMe) => {
    // The change reaches the message as its insert waits for the shared connection, before the commit.
    const justBeforeTheCommit = (change: () => void): void => {
      const realWait = sharedConnection.awaitNoOpenTransaction;
      let waits = 0;
      jest.spyOn(sharedConnection, 'awaitNoOpenTransaction').mockImplementation(async dataSource => {
        // Only this test's database: work an earlier test left running waits on its own.
        if (dataSource === ds && ++waits === 2) {
          change();
          await settle(5);
        }
        return realWait(dataSource);
      });
    };
    /** The commit lands, then the database goes away and the transaction reports `failure`. */
    const outageAfterTheCommit = (failure: () => Error): void => {
      const realTransaction = ds.transaction.bind(ds);
      jest.spyOn(ds, 'transaction').mockImplementationOnce(async (...args: Parameters<typeof ds.transaction>) => {
        await realTransaction(...args);
        outage = 'on';
        throw failure();
      });
    };

    it.each(each)('writes %s held for it once the database answers again after its commit landed', async change => {
      const msg = message(`L-${fromMe}`, fromMe);
      justBeforeTheCommit(() => changes[change](msg.id, fromMe));
      outageAfterTheCommit(ioerr);

      hand(msg);
      await settle();
      outage = 'off';
      expect(await rowOf(msg.id)).toMatchObject({ body: 'first text' });
      await recover();

      expect(await rowOf(msg.id)).toMatchObject(changed[change].row);
      // Its announcement, kept while the database was away, went out as the change left it.
      expect(await outboxOf(msg.id)).toEqual([expect.objectContaining({ state: 'dispatched' })]);
      expect(await sweptBodies()).toEqual(announcedAs[change]);
    });

    it.each(each)('writes %s held for it whose write failed after a commit that reported success', async change => {
      const msg = message(`Y-${fromMe}`, fromMe);
      justBeforeTheCommit(() => changes[change](msg.id, fromMe));
      const realTransaction = ds.transaction.bind(ds);
      jest.spyOn(ds, 'transaction').mockImplementationOnce(async (...args: Parameters<typeof ds.transaction>) => {
        const result = await realTransaction(...args);
        outage = 'on';
        return result;
      });

      hand(msg);
      await settle();
      await recover();

      expect(await rowOf(msg.id)).toMatchObject(changed[change].row);
    });

    it.each(
      each.flatMap((change): Array<[string, Change, 'insert' | 'findOneBy']> => [
        [`${change} left it before a retry had stored it`, change, 'insert'],
        [`${change} left it while a retry read it again`, change, 'findOneBy'],
      ]),
    )('hands a plugin the row as %s', async (_when, change, step) => {
      const handedOver: string[] = [];
      hookManager.register('test', 'message:persisted', ctx => {
        handedOver.push((ctx.data as { message: Message }).message.body);
        return Promise.resolve({ continue: true });
      });
      const msg = message(`R-${fromMe}`, fromMe);
      outage = 'on';
      hand(msg);
      await settle();
      const rows = ds.getRepository(Message);
      const run = rows[step].bind(rows) as (row: unknown) => Promise<never>;
      jest.spyOn(rows, step).mockImplementationOnce(async (row: unknown) => {
        const answer = await run(row);
        changes[change](msg.id, fromMe);
        await settle();
        return answer;
      });
      await recover();

      expect(await rowOf(msg.id)).toMatchObject(changed[change].row);
      expect(handedOver.at(-1)).toBe(changed[change].row.body);
    });

    it('hands a plugin the row that the last pass at shutdown stores before that pass ends', async () => {
      const handedOver: string[] = [];
      hookManager.register('test', 'message:persisted', ctx => {
        handedOver.push((ctx.data as { message: Message }).message.waMessageId);
        return Promise.resolve({ continue: true });
      });
      outage = 'on';
      hand(message(`L-${fromMe}`, fromMe));
      await settle();
      outage = 'off';
      await projector.settleParkedChanges(1_000);

      expect(handedOver).toEqual([`L-${fromMe}`]);
    });

    it('hands a plugin nothing of a row that was removed before its turn came', async () => {
      const handedOver: unknown[] = [];
      hookManager.register('test', 'message:persisted', ctx => {
        handedOver.push(ctx.data);
        return Promise.resolve({ continue: true });
      });
      outage = 'on';
      hand(message(`G-${fromMe}`, fromMe));
      await settle();
      const rows = ds.getRepository(Message);
      const insert = rows.insert.bind(rows);
      jest.spyOn(rows, 'insert').mockImplementationOnce(async row => {
        const answer = await insert(row);
        await rows.delete({ waMessageId: `G-${fromMe}` });
        return answer;
      });
      await recover();

      expect(handedOver).toEqual([]);
    });

    // The number on file for the lid can be another contact's, whose copy of a list message has the same key.
    it('closes no delivery of the copy of another contact for a deletion on the phone held for it', async () => {
      const elsewhere = `${fromMe}_${CHAT}_3EB0`;
      await storeRow(elsewhere, CHAT, fromMe);
      const msg = { ...message(`${fromMe}_${LID}_3EB0`, fromMe), chatId: LID, [fromMe ? 'to' : 'from']: LID };
      const notice = { id: 'NOTICE', revokedId: msg.id, chatId: LID, from: '628222@c.us', to: LID } as never;
      justBeforeTheCommit(() => projector.handleMessageRevoked(sessionId, engine, notice));
      hand(msg);
      await settle();

      expect(await rowOf(msg.id)).toMatchObject({ type: 'revoked', body: '' });
      expect(await rowOf(elsewhere)).toMatchObject({ type: 'text', body: 'first text' });
      expect(await outboxOf(elsewhere)).toEqual([{ state: 'pending', body: 'first text' }]);
    });

    describe.each([
      ['the lid alone, not to the copy of another contact', LID, false],
      ['the number too, to the row from before the chat moved as well', CHAT, true],
    ])('that is stored while a change names %s', (_what, named, reaches) => {
      const elsewhere = `${fromMe}_${CHAT}_3EB0`;
      const id = `${fromMe}_${LID}_3EB0`;
      const [from, to] = fromMe ? ['628222@c.us', named] : [named, '628222@c.us'];
      const storeWith = async (change: () => unknown): Promise<void> => {
        await storeRow(elsewhere, CHAT, fromMe);
        justBeforeTheCommit(() => void change());
        hand({ ...message(id, fromMe), chatId: LID, [fromMe ? 'to' : 'from']: LID });
        await settle();
      };
      const edit = (): void =>
        projector.applyMessageEditQueued(sessionId, {
          messageId: id,
          chatId: LID,
          from,
          to,
          body: 'edited text',
          fromMe,
        } as never);

      it.each<[string, () => unknown, string]>([
        ['an edit', edit, 'edited text'],
        [
          'an edit that looked for the row right before it landed',
          () => {
            const repository = ds.getRepository(Message);
            const read = repository.findOne.bind(repository);
            jest.spyOn(repository, 'findOne').mockImplementationOnce(async options => {
              const row = await read(options);
              while (projector.inFlightInbound(sessionId, id)) await settle(1);
              return row;
            });
            edit();
          },
          'edited text',
        ],
        [
          'a delete through the API',
          () => projector.recordRevoke(sessionId, id, { kind: 'revoke', chatId: LID, callerChatId: named }),
          '',
        ],
      ])('takes %s', async (_change, change, body) => {
        await storeWith(change);

        const there = reaches ? body : 'first text';
        expect(await rowOf(id)).toMatchObject({ body });
        expect(await rowOf(elsewhere)).toMatchObject({ body: there });
        expect(await outboxOf(elsewhere)).toEqual([{ state: 'pending', body: there }]);
      });
    });
  });

  describe('a change of a stored message', () => {
    it.each(each)('writes %s that reached it while the database was away, once it answers', async change => {
      await storeRow('P-1');
      outage = 'on';

      changes[change]('P-1');
      await settle();
      await recover();

      expect(await rowOf('P-1')).toMatchObject(changed[change].row);
      expect(await outboxOf('P-1')).toEqual([expect.objectContaining(changed[change].outbox)]);
      expect(await sweptBodies()).not.toContain('first text');
    });

    it.each(each)("never writes %s to another chat's row it could not read, then or once it can", async change => {
      await storeRow('DF-1', OTHER_CHAT);
      outage = 'reads';

      changes[change]('DF-1');
      await settle();
      expect(await rowOf('DF-1')).toMatchObject({ chatId: OTHER_CHAT, type: 'text', body: 'first text' });
      await recover();

      expect(await rowOf('DF-1')).toMatchObject({ chatId: OTHER_CHAT, type: 'text', body: 'first text' });
    });

    it.each<[Change, string, Record<string, unknown>]>([
      ['an edit', 'the newer text', { type: 'text', body: 'edited text' }],
      ['a delete through the API', 'no text', { type: 'revoked', body: '' }],
    ])('leaves %s, landing while an edit kept before reaches the deliveries, %s there', async (change, _what, left) => {
      await storeRow('O-3');
      outage = 'on';
      projector.applyMessageEditQueued(sessionId, {
        messageId: 'O-3',
        chatId: CHAT,
        body: 'first fix',
        fromMe: false,
      } as never);
      await settle();
      outage = 'off';
      // The change comes between the read of a delivery and its write.
      const rows = ds.getRepository(WebhookOutboxEvent);
      const update = rows.update.bind(rows);
      jest.spyOn(rows, 'update').mockImplementationOnce(async (...args) => {
        changes[change]('O-3');
        await settle();
        return update(...args);
      });
      await recover();

      expect(await rowOf('O-3')).toMatchObject(left);
      const [delivery] = await rows.find({ where: { sessionId } });
      expect(delivery.payload).toMatchObject(left);
    });

    it('lets a newer edit that lands replace a kept one, and keeps a later revoke over a kept edit', async () => {
      await storeRow('O-1');
      await storeRow('O-2');
      outage = 'on';
      projector.applyMessageEditQueued(sessionId, {
        messageId: 'O-1',
        chatId: CHAT,
        body: 'first fix',
        fromMe: false,
      } as never);
      projector.applyMessageEditQueued(sessionId, {
        messageId: 'O-2',
        chatId: CHAT,
        body: 'first fix',
        fromMe: false,
      } as never);
      await settle();
      outage = 'off';
      projector.applyMessageEditQueued(sessionId, {
        messageId: 'O-1',
        chatId: CHAT,
        body: 'second fix',
        fromMe: false,
      } as never);
      changes['an engine revoke']('O-2');
      await settle();
      await recover();

      expect(await rowOf('O-1')).toMatchObject({ body: 'second fix' });
      expect(await rowOf('O-2')).toMatchObject({ type: 'revoked', body: '' });
    });

    it('keeps a revoke over an edit that comes after it, and a change of another chat neither applies nor cancels it', async () => {
      await storeRow('O-3');
      outage = 'on';
      changes['an engine revoke']('O-3');
      await settle();
      changes['an edit']('O-3');
      projector.applyMessageEditQueued(sessionId, {
        messageId: 'O-3',
        chatId: OTHER_CHAT,
        body: 'forged',
        fromMe: false,
      } as never);
      await settle();
      await recover();

      expect(await rowOf('O-3')).toMatchObject({ type: 'revoked', body: '' });
    });

    it('writes a kept revoke and drops a kept edit once this node no longer owns the session', async () => {
      await storeRow('T-1');
      await storeRow('T-2');
      outage = 'on';
      changes['an engine revoke']('T-1');
      changes['an edit']('T-2');
      await settle();
      owns = false;
      await recover();

      expect(await rowOf('T-1')).toMatchObject({ type: 'revoked' });
      expect(await rowOf('T-2')).toMatchObject({ body: 'first text' });
      expect(lost()).toHaveBeenCalledWith(
        expect.any(String),
        undefined,
        expect.objectContaining({ messageId: 'T-2', reason: 'ownership', action: 'message_change_lost' }),
      );
    });

    it('writes a kept change after its engine retired, and hands nothing to message:persisted', async () => {
      const persisted: unknown[] = [];
      hookManager.register('test', 'message:persisted', ctx => {
        persisted.push(ctx.data);
        return Promise.resolve({ continue: true });
      });
      await storeRow('R-1');
      outage = 'on';
      changes['a delete through the API']('R-1');
      await settle();
      engines.delete(sessionId);
      await recover();

      expect(await rowOf('R-1')).toMatchObject({ type: 'revoked' });
      expect(persisted).toEqual([]);
    });

    it('keeps the sweep off the deliveries of a message whose change is kept, and lets it replay the others', async () => {
      await storeRow('H-1');
      await storeRow('H-2');
      outage = 'on';
      changes['an edit']('H-1');
      await settle();
      // The database answers again before the kept change's next try.
      outage = 'off';

      expect(await sweptBodies()).toEqual(['first text']);
      expect(await outboxOf('H-1')).toEqual([expect.objectContaining({ state: 'pending', body: 'first text' })]);
      await recover();
      mockFetch.mockClear();

      expect(await sweptBodies()).toEqual(['edited text']);
    });

    it('holds no delivery of a message whose kept change leaves its copies as they are (a reaction)', async () => {
      await storeRow('RH-1');
      outage = 'on';
      projector.applyReactionQueued(sessionId, { messageId: 'RH-1', chatId: CHAT, senderId: CHAT, reaction: 'x' });
      await settle();
      expect(keptFor('RH-1')).toBe(true);
      outage = 'off';

      expect(heldOnThisNode('RH-1')).toBe(false);
      expect(await sweptBodies()).toEqual(['first text']);
    });

    it('lets the deliveries go once the kept change that touches them is written, though a reaction stays kept', async () => {
      await storeRow('RH-2');
      outage = 'on';
      changes['an edit']('RH-2');
      projector.applyReactionQueued(sessionId, { messageId: 'RH-2', chatId: CHAT, senderId: CHAT, reaction: 'x' });
      await settle();
      expect(heldOnThisNode('RH-2')).toBe(true);
      outage = 'off';
      // The reaction's write is refused once more: the record stays, with the reaction alone.
      const repository = ds.getRepository(Message);
      const update = repository.update.bind(repository);
      jest
        .spyOn(repository, 'update')
        .mockImplementation((where, patch) =>
          (patch as { metadata?: { reactions?: unknown } }).metadata?.reactions
            ? Promise.reject(ioerr())
            : update(where, patch),
        );
      await projector.retryParkedChanges();
      await settle();

      expect(await rowOf('RH-2')).toMatchObject({ body: 'edited text' });
      expect(heldOnThisNode('RH-2')).toBe(false);
    });

    // The budget is shared with the announcements the database refused: each edit keeps its message.edited event too,
    // kept once its webhook lookup failed, after every change was kept.
    // Sixty-five megabytes of bodies, stored, kept and measured: it takes as long as the machine is busy.
    it('gives up on the oldest kept records once their shared byte budget is spent, and logs each as lost', async () => {
      const body = 'x'.repeat(1024 * 1024);
      const count = Math.ceil(RECOVERY_MAX_BYTES / body.length) + 1;
      const ids = Array.from({ length: count }, (_, i) => `BB-${i}`);
      for (const id of ids) await storeRow(id);
      outage = 'on';
      for (const id of ids) {
        projector.applyMessageEditQueued(sessionId, { messageId: id, chatId: CHAT, body, fromMe: false } as never);
      }
      await settle(count * 4);
      await recover();

      const losses = lost()
        .mock.calls.map(([, , meta]) => meta as { reason?: string; messageId?: string; event?: string } | undefined)
        .filter(meta => meta?.reason === 'bytes');
      const lostIds = losses.filter(meta => meta?.messageId).map(meta => meta!.messageId);
      expect(lostIds.length).toBeGreaterThan(0);
      expect(lostIds).toEqual(ids.slice(0, lostIds.length));
      expect(losses.slice(lostIds.length).map(meta => meta?.event)).toEqual(
        losses.slice(lostIds.length).map(() => 'message.edited'),
      );
      expect(await rowOf(ids[0])).toMatchObject({ body: 'first text' });
    }, 30_000);

    it('gives up after three tries on a change the database refuses, without holding back the others', async () => {
      await storeRow('N-1');
      await storeRow('N-2');
      outage = 'on';
      changes['an edit']('N-2');
      await settle();
      outage = 'refuse';
      projector.applyMessageEditQueued(sessionId, {
        messageId: 'N-1',
        chatId: CHAT,
        body: REFUSED,
        fromMe: false,
      } as never);
      await settle();
      const pass = async (): Promise<void> => {
        await projector.retryParkedChanges();
        await settle();
      };
      const lostN1 = (): boolean =>
        lost().mock.calls.some(([, , meta]) => (meta as { messageId?: string } | undefined)?.messageId === 'N-1');

      await pass();
      expect(await rowOf('N-2')).toMatchObject({ body: 'edited text' });
      await pass();
      expect(lostN1()).toBe(false);
      await pass();

      expect(lost()).toHaveBeenCalledWith(
        expect.any(String),
        undefined,
        expect.objectContaining({ messageId: 'N-1', reason: 'failures', action: 'message_change_lost' }),
      );
      expect(await rowOf('N-1')).toMatchObject({ body: 'first text' });
    });

    it('keeps a revoke past the age cap of kept content, and gives up on an edit kept as long', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'], now: Date.now() });
      try {
        await storeRow('A-1');
        await storeRow('A-2');
        outage = 'on';
        changes['an engine revoke']('A-1');
        changes['an edit']('A-2');
        // Both kept before the clock moves, however long that takes on this runner.
        await waitUntil(() => keptTimes('A-1') === 1 && keptTimes('A-2') === 1);
        jest.setSystemTime(Date.now() + PARKED_CHANGE_MAX_AGE_MS + 1);
        await recover();

        expect(await rowOf('A-1')).toMatchObject({ type: 'revoked', body: '' });
        expect(await rowOf('A-2')).toMatchObject({ body: 'first text' });
        expect(lost()).toHaveBeenCalledWith(
          expect.any(String),
          undefined,
          expect.objectContaining({ messageId: 'A-2', reason: 'age', action: 'message_change_lost' }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    describe('a revoke kept beside content', () => {
      const later = async (ms: number, run: () => Promise<void>): Promise<void> => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'], now: Date.now() });
        try {
          await run();
          jest.setSystemTime(Date.now() + ms);
          await recover();
        } finally {
          jest.useRealTimers();
        }
      };

      it('outlives the content age cap when it follows an edit of the message', async () => {
        await storeRow('A-3');
        await later(PARKED_CHANGE_MAX_AGE_MS + 1, async () => {
          outage = 'on';
          changes['an edit']('A-3');
          await waitUntil(() => keptTimes('A-3') === 1);
          changes['an engine revoke']('A-3');
          await waitUntil(() => keptTimes('A-3') === 2);
        });

        expect(await rowOf('A-3')).toMatchObject({ type: 'revoked', body: '' });
        const swept = await sweptBodies();
        expect(swept).not.toContain('first text');
        expect(swept).not.toContain('edited text');
      });

      it("holds the message's edit events while it is kept after an edit it superseded", async () => {
        await storeRow('A-6');
        outage = 'on';
        changes['an edit']('A-6');
        await settle();
        const hold = jest.spyOn(delivery, 'holdMessage');
        changes['an engine revoke']('A-6');
        await settle();

        // Never let go while the revoke is parked, though the edit it superseded leaves before the revoke is listed.
        const held = hold.mock.calls.filter(([, id]) => id === 'A-6').map(([, , as]) => as);
        expect(held.length).toBeGreaterThan(0);
        expect(new Set(held)).toEqual(new Set(['revoke']));
        const editEvent = { sessionId, event: 'message.edited', data: { messageId: 'A-6' } };
        expect(outbox.isMessageHeld(`edit_${sessionId}_A-6_o1_${webhookId}`, webhookId, editEvent)).toBe(true);
        await recover();
        expect(outbox.isMessageHeld(`edit_${sessionId}_A-6_o1_${webhookId}`, webhookId, editEvent)).toBe(false);
      });

      it('outlives the content age cap beside an edit of another chat, which alone is lost', async () => {
        await storeRow('A-4');
        await later(PARKED_CHANGE_MAX_AGE_MS + 1, async () => {
          outage = 'on';
          projector.applyMessageEditQueued(sessionId, {
            messageId: 'A-4',
            chatId: OTHER_CHAT,
            body: 'forged',
            fromMe: false,
          } as never);
          await waitUntil(() => keptTimes('A-4') === 1);
          changes['an engine revoke']('A-4');
          await waitUntil(() => keptTimes('A-4') === 2);
        });

        expect(await rowOf('A-4')).toMatchObject({ type: 'revoked', body: '' });
        expect(changesLost()).toEqual([expect.objectContaining({ messageId: 'A-4', slots: ['edit'], reason: 'age' })]);
      });

      it('outlives the byte budget when it follows an edit of the message', async () => {
        await storeRow('A-5');
        outage = 'on';
        projector.applyMessageEditQueued(sessionId, {
          messageId: 'A-5',
          chatId: CHAT,
          body: 'x'.repeat(1024 * 1024),
          fromMe: false,
        } as never);
        await settle();
        changes['an engine revoke']('A-5');
        await settle();
        const big = 'y'.repeat(1024 * 1024);
        for (let i = 0; i < 66; i++) {
          await (
            projector as unknown as { webhookService: { dispatch: (...a: unknown[]) => Promise<void> } }
          ).webhookService.dispatch(sessionId, 'group.update', { sessionId, i, big });
        }

        await recover();

        expect(await rowOf('A-5')).toMatchObject({ type: 'revoked', body: '' });
        expect(changesLost().filter(meta => (meta as { messageId?: string }).messageId === 'A-5')).toEqual([]);
      });
    });

    it("closes the delivery of a kept edit whose text its webhook's filters no longer take", async () => {
      await ds.getRepository(Webhook).update(webhookId, {
        filters: { conditions: [{ field: 'body', operator: 'contains', value: 'first' }] },
      });
      await storeRow('W-1');
      outage = 'on';
      changes['an edit']('W-1');
      await settle();
      await recover();

      expect(await rowOf('W-1')).toMatchObject({ body: 'edited text' });
      expect(await outboxOf('W-1')).toEqual([{ state: 'dispatched', body: undefined }]);
      expect(await sweptBodies()).toEqual([]);
    });

    describe('changes of one message whose claims disagree', () => {
      const GROUP = '120363000000000001@g.us';
      const AUTHOR = '628111@c.us';
      const MEMBER = '628777@c.us';
      const memberRevoke = (id: string, participant: string): void =>
        projector.handleMessageRevoked(
          sessionId,
          engine,
          { id, revokedId: id, chatId: GROUP, timestamp: 1_700_000_001 } as never,
          { fromMe: false, participant, admin: false },
        );
      const storeGroupRow = async (id: string): Promise<string> => {
        const { identifiers } = await ds.getRepository(Message).insert({
          sessionId,
          waMessageId: id,
          chatId: GROUP,
          author: AUTHOR,
          from: GROUP,
          to: '628222@c.us',
          body: 'first text',
          type: 'text',
          direction: MessageDirection.INCOMING,
          timestamp: 1_700_000_000,
        });
        await outbox.open({
          webhookId,
          sessionId,
          event: 'message.received',
          idempotencyKey: `msg_${sessionId}_${id}_${webhookId}`,
          deliveryId: `delivery-${id}`,
          payload: { id, chatId: GROUP, fromMe: false, author: AUTHOR, type: 'text', body: 'first text' },
        });
        return identifiers[0].id as string;
      };

      it.each([
        ['alone', [AUTHOR]],
        ["kept after another member's revoke of it", [MEMBER, AUTHOR]],
        ["kept before another member's revoke of it", [AUTHOR, MEMBER]],
      ])("lands the author's revoke %s, and the sweep delivers nothing of the message", async (_label, order) => {
        await storeGroupRow('G-1');
        outage = 'on';
        for (const participant of order) {
          memberRevoke('G-1', participant);
          await settle();
        }
        await recover();

        expect(await rowOf('G-1')).toMatchObject({ type: 'revoked', body: '' });
        expect(await sweptBodies()).not.toContain('first text');
        expect(changesLost()).toEqual([]);
      });

      it("keeps the message's deliveries held while one of its kept changes still waits", async () => {
        refusedRow = await storeGroupRow('G-2');
        outage = 'on';
        memberRevoke('G-2', AUTHOR);
        await settle();
        memberRevoke('G-2', MEMBER);
        await settle();
        // The author's revoke is refused once more; the member's is judged foreign and let go.
        outage = 'refuse';
        await projector.retryParkedChanges();
        await settle();

        expect(await rowOf('G-2')).toMatchObject({ type: 'text' });
        expect(heldOnThisNode('G-2')).toBe(true);
      });

      it.each([
        ['kept as well', true],
        ['written while the older one is kept', false],
      ])('lands a newer edit claimed by the lid paired with the phone of a kept one, %s', async (_label, kept) => {
        await storeRow('E-1');
        outage = 'on';
        projector.applyMessageEditQueued(sessionId, {
          messageId: 'E-1',
          chatId: CHAT,
          body: 'first fix',
          fromMe: false,
        } as never);
        await settle();
        if (!kept) outage = 'off';
        projector.applyMessageEditQueued(sessionId, {
          messageId: 'E-1',
          chatId: LID,
          body: 'second fix',
          fromMe: false,
        } as never);
        await settle();
        await recover();

        expect(await rowOf('E-1')).toMatchObject({ body: 'second fix' });
      });

      it('gives up on the oldest of too many kept changes of one kind whose claims disagree, and logs it as lost', async () => {
        await storeGroupRow('G-3');
        outage = 'on';
        const members = Array.from({ length: PARKED_VARIANTS_MAX + 1 }, (_, i) => `62877700${i}@c.us`);
        for (const participant of members) {
          memberRevoke('G-3', participant);
          await settle();
        }

        expect(changesLost()).toHaveLength(1);
        expect(lost()).toHaveBeenCalledWith(
          expect.any(String),
          undefined,
          expect.objectContaining({
            messageId: 'G-3',
            slots: ['revoke'],
            reason: 'conflict',
            action: 'message_change_lost',
          }),
        );
      });

      it('evicts only the overflowing sender reaction on conflicting chat claims while preserving another sender in the same record', async () => {
        await storeRow('R-BOUND');
        outage = 'on';

        // Seed alice's first conflicting claim and bob's valid claim so both live in the first ParkedChange record.
        projector.applyReactionQueued(sessionId, {
          messageId: 'R-BOUND',
          chatId: '6280001@c.us',
          senderId: 'alice',
          reaction: '1',
        });
        await settle();
        projector.applyReactionQueued(sessionId, {
          messageId: 'R-BOUND',
          chatId: CHAT,
          senderId: 'bob',
          reaction: 'b',
        });
        await settle();

        // Fill remaining variant slots for alice with conflicting foreign chat claims, then overflow with a 5th claim.
        const aliceClaims = [
          { chatId: '6280002@c.us', reaction: '2' },
          { chatId: '6280003@c.us', reaction: '3' },
          { chatId: '6280004@c.us', reaction: '4' },
          { chatId: CHAT, reaction: '5' },
        ];
        expect(aliceClaims.length + 1).toBe(PARKED_VARIANTS_MAX + 1);
        for (const claim of aliceClaims) {
          projector.applyReactionQueued(sessionId, {
            messageId: 'R-BOUND',
            chatId: claim.chatId,
            senderId: 'alice',
            reaction: claim.reaction,
          });
          await settle();
        }

        expect(changesLost()).toHaveLength(1);
        expect(lost()).toHaveBeenCalledWith(
          expect.any(String),
          undefined,
          expect.objectContaining({
            messageId: 'R-BOUND',
            slots: ['reactions'],
            reason: 'conflict',
            action: 'message_change_lost',
          }),
        );

        await recover();

        const row = await rowOf('R-BOUND');
        expect((row?.metadata as { reactions?: Record<string, string> } | undefined)?.reactions).toEqual({
          bob: 'b',
          alice: '5',
        });
      });
    });

    it('drops what a removed session kept', async () => {
      await storeRow('F-1');
      outage = 'on';
      changes['an edit']('F-1');
      await settle();
      expect(heldOnThisNode('F-1')).toBe(true);
      projector.forgetSession(sessionId);
      await recover();

      expect(await rowOf('F-1')).toMatchObject({ body: 'first text' });
      expect(heldOnThisNode('F-1')).toBe(false);
    });

    it('stores in its pass at shutdown a received message whose row was kept', async () => {
      outage = 'on';
      hand(message('S-3'));
      await settle(200);
      outage = 'off';

      await projector.settleParkedChanges(1000);

      expect(await rowOf('S-3')).toMatchObject({ body: 'first text' });
    });

    // Tried on through the teardown, it would count the database closing under it against itself, and so be given up
    // and taken out of the journal that keeps it for the next start.
    it('ends the tries of a kept chat removal with its pass at shutdown', async () => {
      const queue = projector.recoveryQueue();
      const retry = jest.fn().mockRejectedValue(new Error('Driver not Connected'));
      const given = jest.fn();
      queue.park(`${sessionId}:purge:${CHAT}`, {
        lane: 'purge',
        sessionId,
        since: Date.now(),
        bytes: () => 1,
        ageCapped: () => false,
        retry,
        lost: given,
      });

      await projector.settleParkedChanges(1000);
      for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

      expect(retry).toHaveBeenCalledTimes(1);
      expect(given).toHaveBeenCalledWith('shutdown');
    });

    it('makes one pass at shutdown, and logs as lost what the database still refuses', async () => {
      await storeRow('S-1');
      await storeRow('S-2');
      outage = 'on';
      changes['an edit']('S-1');
      await settle();
      outage = 'off';
      await projector.settleParkedChanges(1000);
      expect(await rowOf('S-1')).toMatchObject({ body: 'edited text' });

      outage = 'on';
      changes['an edit']('S-2');
      await settle();
      await projector.settleParkedChanges(1000);
      expect(lost()).toHaveBeenCalledWith(
        expect.any(String),
        undefined,
        expect.objectContaining({ messageId: 'S-2', reason: 'shutdown', action: 'message_change_lost' }),
      );
      expect(heldOnThisNode('S-2')).toBe(false);
    });
  });

  describe('a revoke of a message whose row is kept to be written', () => {
    // whatsapp-web.js reports a revoke with no actor (handleMessageRevoked passes no source); Baileys names one.
    it.each([
      ['with no actor', undefined],
      ['with an actor', { kind: 'revoke', chatId: CHAT, fromMe: false }],
    ] as const)('waits for the row, and clears it once it is stored (%s)', async (_label, source) => {
      outage = 'on';
      await projector.handleInboundMessage(sessionId, engine, message('W-1'))?.settled;
      outage = 'off';
      expect(await rowOf('W-1')).toBeNull();

      await projector.recordRevoke(sessionId, 'W-1', source, true);
      expect(keptFor('W-1')).toBe(true);
      await recover();

      expect(await rowOf('W-1')).toMatchObject({ type: 'revoked', body: '' });
    });

    // A row PostgreSQL aborts on a deadlock is tried again at the next pass, which goes on past it: tried meanwhile, the
    // revoke would count the row it waits for against itself, and be given up before the row lands with its text.
    it.each([
      ['with no actor', undefined],
      ['with an actor', { kind: 'revoke', chatId: CHAT, fromMe: false }],
    ] as const)('waits for a row whose insert PostgreSQL aborts on deadlocks (%s)', async (_label, source) => {
      outage = 'on';
      await projector.handleInboundMessage(sessionId, engine, message('W-1'))?.settled;
      outage = 'off';
      await projector.recordRevoke(sessionId, 'W-1', source, true);
      expect(keptFor('W-1')).toBe(true);
      const insert = jest.spyOn(ds.getRepository(Message), 'insert');
      for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) {
        insert.mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' }));
        await recover();
      }
      await recover();

      expect(changesLost()).toEqual([]);
      expect(await rowOf('W-1')).toMatchObject({ type: 'revoked', body: '' });
    });
  });

  // The row is stored under the id that names the phone number. WhatsApp moved the chat to a lid since, which the id
  // names now, and no pairing of the two is reported.
  it.each<[string, Partial<Message>, (id: string, moved: string) => unknown]>([
    [
      'an ack',
      { status: MessageStatus.READ },
      (id, moved) => projector.handleMessageAck(sessionId, engine, id, 'read', moved, CHAT),
    ],
    [
      'an edit',
      { body: 'edited text' },
      (id, moved) =>
        projector.applyMessageEditQueued(sessionId, {
          messageId: id,
          chatId: moved,
          from: '628222@c.us',
          to: CHAT,
          body: 'edited text',
          fromMe: true,
        } as never),
    ],
    [
      'a revoke',
      { type: 'revoked', body: '' },
      (id, moved) =>
        projector.handleMessageRevoked(sessionId, engine, {
          id: 'R-1',
          revokedId: id,
          chatId: moved,
          from: '628222@c.us',
          to: CHAT,
          type: 'revoked',
          body: '',
          timestamp: 1_700_000_002,
        }),
    ],
    [
      'a delete through the API',
      { type: 'revoked', body: '' },
      (id, moved) => projector.recordRevoke(sessionId, id, { kind: 'revoke', chatId: moved, callerChatId: CHAT }),
    ],
  ])('writes %s kept for a message stored before its chat moved to the lid', async (_what, written, change) => {
    const before = `true_${CHAT}_3EB0`;
    await storeRow(before, CHAT, true);
    outage = 'on';
    void change('true_777444@lid_3EB0', '777444@lid');
    await settle();
    outage = 'off';
    expect(await rowOf(before)).not.toMatchObject(written);

    await recover();

    expect(await rowOf(before)).toMatchObject(written);
  });

  // WhatsApp moved the chat to a lid since: the id of the message names it, while its row keeps the id it was stored
  // under.
  describe.each([
    ['reported with its number', LID],
    ['named with its number by the change alone', '777444@lid'],
  ])('the changes of a message that goes by two ids, the lid %s', (_pair, lid) => {
    const older = `true_${CHAT}_3EB0`;
    const newer = `true_${lid}_3EB0`;
    let handedOver: string[];

    beforeEach(() => {
      handedOver = [];
      hookManager.register('test', 'message:persisted', ctx => {
        const { waMessageId, type, body } = (ctx.data as { message: Message }).message;
        handedOver.push(`${waMessageId === older ? 'older' : 'newer'}: ${type === 'revoked' ? 'deleted' : body}`);
        return Promise.resolve({ continue: true });
      });
    });

    const editOnPhone = (body: string): void =>
      projector.applyMessageEditQueued(sessionId, {
        messageId: newer,
        chatId: lid,
        from: '628222@c.us',
        to: CHAT,
        body,
        fromMe: true,
      } as never);
    // As MessageService records a change through the API: under the id its caller named, then under the engine's.
    const editThroughApi = async (named: string, body: string): Promise<void> => {
      const source = { kind: 'edit', chatId: lid, callerChatId: CHAT, fromMe: true } as const;
      await projector.recordOutboundMessageEdit(sessionId, named, body, source);
      if (named !== newer) await projector.recordOutboundMessageEdit(sessionId, newer, body, source);
    };
    const deleteThroughApi = async (named: string): Promise<void> => {
      const source = { kind: 'revoke', chatId: lid, callerChatId: CHAT } as const;
      await projector.recordRevoke(sessionId, named, source);
      if (named !== newer) await projector.recordRevoke(sessionId, newer, source);
    };
    const storeUnder = (id: string): Promise<void> => storeRow(id, id === older ? CHAT : lid, true);

    it.each([
      ['older', 'once the database answers', older, false],
      ['older', 'while it is still out', older, true],
      ['newer', 'once the database answers', newer, false],
      ['newer', 'while it is still out', newer, true],
    ])(
      'keeps the text of the latest edit, the row under the %s id and the edit made %s',
      async (_row, _when, stored, stillOut) => {
        await storeUnder(stored);
        outage = 'on';
        await editThroughApi(older, 'first edit');
        if (!stillOut) outage = 'off';
        editOnPhone('second edit');
        await settle();
        await recover();

        expect(await rowOf(stored)).toMatchObject({ body: 'second edit' });
        expect(await outboxOf(stored)).toEqual([{ state: 'pending', body: 'second edit' }]);
        expect(handedOver).toEqual([`${stored === older ? 'older' : 'newer'}: second edit`]);
      },
    );

    // A transaction PostgreSQL aborts on a deadlock is tried again at the next pass, after what is kept behind it.
    it('keeps the text of the latest edit when the one kept before it is aborted on a deadlock', async () => {
      await storeUnder(older);
      outage = 'on';
      await editThroughApi(older, 'first edit');
      editOnPhone('second edit');
      await settle();
      jest
        .spyOn(ds.getRepository(Message), 'update')
        .mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' }));
      await recover();
      await recover();

      expect(await rowOf(older)).toMatchObject({ body: 'second edit' });
      expect(await outboxOf(older)).toEqual([{ state: 'pending', body: 'second edit' }]);
    });

    it('has an edit wait for the write of the one kept before it', async () => {
      await storeUnder(older);
      outage = 'on';
      await projector.recordOutboundMessageEdit(sessionId, older, 'first edit', {
        kind: 'edit',
        chatId: lid,
        callerChatId: CHAT,
        fromMe: true,
      });
      outage = 'off';
      const rows = ds.getRepository(Message);
      const update = rows.update.bind(rows);
      let goOn!: () => void;
      const held = new Promise<void>(resolve => (goOn = resolve));
      jest.spyOn(rows, 'update').mockImplementationOnce(async (...args) => {
        await held;
        return update(...args);
      });
      const pass = projector.retryParkedChanges();
      await settle();
      editOnPhone('second edit');
      await settle();
      goOn();
      await pass;
      await settle();

      expect(await rowOf(older)).toMatchObject({ body: 'second edit' });
      expect(await outboxOf(older)).toEqual([{ state: 'pending', body: 'second edit' }]);
    });

    it('writes the latest edit to each row of a message stored under both ids', async () => {
      await storeUnder(older);
      await storeUnder(newer);
      outage = 'on';
      const source = { kind: 'edit', chatId: lid, callerChatId: CHAT, fromMe: true } as const;
      await projector.recordOutboundMessageEdit(sessionId, older, 'edited text', source);
      outage = 'off';
      await projector.recordOutboundMessageEdit(sessionId, newer, 'edited text', source);
      await recover();

      expect(await rowOf(older)).toMatchObject({ body: 'edited text' });
      expect(await rowOf(newer)).toMatchObject({ body: 'edited text' });
      expect(handedOver.sort()).toEqual(['newer: edited text', 'older: edited text']);
    });

    it('waits for the row under its own id when that cannot be read, and leaves the older one as it was', async () => {
      await storeUnder(older);
      await storeUnder(newer);
      jest.spyOn(ds.getRepository(Message), 'findOne').mockRejectedValueOnce(ioerr());
      editOnPhone('edited text');
      await settle();
      await recover();

      expect(await rowOf(newer)).toMatchObject({ body: 'edited text' });
      expect(await rowOf(older)).toMatchObject({ body: 'first text' });
    });

    it('clears no row of a revoke that was announced before this node lost the session', async () => {
      await storeUnder(older);
      const revoked = { id: newer, revokedId: newer, chatId: lid, from: '628222@c.us', to: CHAT };
      projector.handleMessageRevoked(sessionId, engine, { ...revoked, type: 'revoked', body: '', timestamp: 1 });
      owns = false;
      await settle();

      expect(await rowOf(older)).toMatchObject({ type: 'text', body: 'first text' });
      expect(await outboxOf(older)).toEqual([{ state: 'pending', body: 'first text' }]);
    });

    it('lets go of what is kept under the older id once a delete through the API by the newer one landed', async () => {
      await storeUnder(older);
      outage = 'on';
      await projector.recordOutboundMessageEdit(sessionId, older, 'edited text', {
        kind: 'edit',
        chatId: lid,
        callerChatId: CHAT,
        fromMe: true,
      });
      projector.applyReactionQueued(sessionId, { messageId: older, chatId: lid, senderId: lid, reaction: 'liked' });
      await settle();
      expect(heldOnThisNode(older)).toBe(true);
      outage = 'off';
      await deleteThroughApi(newer);

      expect([...projector.recoveryQueue().records('change')]).toEqual([]);
      expect(heldOnThisNode(older)).toBe(false);
      expect(await rowOf(older)).toMatchObject({ type: 'revoked', body: '' });
      expect(handedOver).toEqual(['older: deleted']);
    });

    it.each<[string, () => unknown, unknown[]]>([
      ['an edit made on the phone', () => editOnPhone('edited text'), ['edited text']],
      ['an edit through the API', () => editThroughApi(newer, 'edited text'), ['edited text']],
      ['a delete through the API', () => deleteThroughApi(newer), ['']],
    ])('holds the delivery stored under the older id while %s is kept', async (_what, change, sent) => {
      await storeUnder(older);
      outage = 'on';
      void change();
      await settle();
      outage = 'off';

      expect(heldOnThisNode(older)).toBe(true);
      expect(await sweptBodies()).toEqual([]);
      await recover();
      expect(heldOnThisNode(older)).toBe(false);
      expect(await sweptBodies()).toEqual(sent);
    });

    it('leaves the new text in the delivery stored under the older id when the row refuses the edit', async () => {
      await storeUnder(older);
      outage = 'refuse';
      editOnPhone(REFUSED);
      await settle();
      for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await projector.retryParkedChanges();
      await settle();

      expect(changesLost()).toHaveLength(1);
      expect(await rowOf(older)).toMatchObject({ body: 'first text' });
      expect(await outboxOf(older)).toEqual([{ state: 'pending', body: REFUSED }]);
    });

    it.each<[string, () => unknown, string]>([
      ['an edit made on the phone', () => editOnPhone('edited text'), 'edited text'],
      ['an edit through the API', () => editThroughApi(newer, 'edited text'), 'edited text'],
      ['a delete through the API', () => deleteThroughApi(newer), ''],
    ])('changes the delivery under either id when the message is not stored: %s', async (_what, change, body) => {
      await storeUnder(older);
      await storeUnder(newer);
      await ds.getRepository(Message).clear();
      void change();
      await settle();

      for (const id of [older, newer]) expect(await outboxOf(id)).toEqual([{ state: 'pending', body }]);
    });

    it.each<[string, () => unknown, string]>([
      ['an edit made on the phone', () => editOnPhone('edited text'), 'edited text'],
      ['an edit through the API', () => editThroughApi(newer, 'edited text'), 'edited text'],
      ['a delete through the API', () => deleteThroughApi(newer), ''],
    ])(
      'changes the delivery under the older id at once when its row cannot be read: %s',
      async (_what, change, body) => {
        await storeUnder(older);
        outage = 'reads';
        void change();
        await settle();

        expect(await rowOf(older)).toMatchObject({ body: 'first text' });
        expect(await outboxOf(older)).toEqual([{ state: 'pending', body }]);
      },
    );

    it.each<[string, string, () => unknown, string, typeof outage]>(
      (
        [
          ['lands', 'off'],
          ['is kept first', 'on'],
        ] as const
      ).flatMap(([how, atFirst]): Array<[string, string, () => unknown, string, typeof outage]> => [
        ['an edit made on the phone', how, () => editOnPhone('edited text'), 'edited text', atFirst],
        ['an edit through the API', how, () => editThroughApi(newer, 'edited text'), 'edited text', atFirst],
        ['a delete through the API', how, () => deleteThroughApi(newer), '', atFirst],
      ]),
    )(
      'leaves the row and the delivery under the older id when %s %s and there is a row under each',
      async (_what, _how, change, body, atFirst) => {
        await storeUnder(older);
        await storeUnder(newer);
        outage = atFirst;
        void change();
        await settle();
        await recover();

        expect(await rowOf(newer)).toMatchObject({ body });
        expect(await outboxOf(newer)).toEqual([{ state: 'pending', body }]);
        expect(await rowOf(older)).toMatchObject({ body: 'first text' });
        expect(await outboxOf(older)).toEqual([{ state: 'pending', body: 'first text' }]);
      },
    );

    it('withdraws the edit event under the newer id with the delivery of a row under the older one', async () => {
      await storeUnder(older);
      await outbox.open({
        webhookId,
        sessionId,
        event: 'message.edited',
        idempotencyKey: `edit_${sessionId}_${newer}_1_${webhookId}`,
        deliveryId: 'delivery-edit',
        payload: { messageId: newer, chatId: lid, fromMe: true, body: 'edited text' },
      });
      await deleteThroughApi(newer);

      expect(await outboxOf(newer)).toEqual([{ state: 'dispatched', body: undefined }]);
      expect(await outboxOf(older)).toEqual([{ state: 'pending', body: '' }]);
    });

    describe('an edit kept under the older id, and a newer one that names only the lid', () => {
      const editOlder = (body: string): Promise<void> => {
        const source = { kind: 'edit', chatId: lid, callerChatId: CHAT, fromMe: true } as const;
        return projector.recordOutboundMessageEdit(sessionId, older, body, source);
      };
      const editNewer = (body: string): Promise<void> => {
        const source = { kind: 'edit', chatId: lid, callerChatId: lid, fromMe: true } as const;
        return projector.recordOutboundMessageEdit(sessionId, newer, body, source);
      };

      it('writes the newer text to the row', async () => {
        await storeUnder(newer);
        outage = 'on';
        await editOlder('first edit');
        outage = 'off';
        await editNewer('second edit');
        await recover();

        expect(await rowOf(newer)).toMatchObject({ body: 'second edit' });
        expect(handedOver).toEqual(['newer: second edit']);
      });

      it('writes the newer text to the row under each id, also once the older one was written there', async () => {
        await storeUnder(older);
        await storeUnder(newer);
        // The text of the first is written, then the database goes away before the row is marked.
        const rows = ds.getRepository(Message);
        const update = rows.update.bind(rows);
        jest.spyOn(rows, 'update').mockImplementationOnce(async (...args) => {
          const written = await update(...args);
          jest.spyOn(rows, 'update').mockRejectedValueOnce(ioerr());
          return written;
        });
        await editOlder('first edit');
        expect(await rowOf(older)).toMatchObject({ body: 'first edit', metadata: null });
        await editNewer('second edit');
        await recover();

        for (const id of [older, newer]) {
          expect(await rowOf(id)).toMatchObject({ body: 'second edit', metadata: { edited: true } });
          expect(await outboxOf(id)).toEqual([{ state: 'pending', body: 'second edit' }]);
        }
      });

      it('leaves the newer text in the delivery under each id when the rows refuse both', async () => {
        await storeUnder(older);
        await storeUnder(newer);
        outage = 'refuse';
        await editOlder(REFUSED);
        await projector.retryParkedChanges();
        expect(await outboxOf(older)).toEqual([{ state: 'pending', body: REFUSED }]);
        await editNewer(`${REFUSED}, again`);
        await projector.retryParkedChanges();

        for (const id of [older, newer]) {
          expect(await outboxOf(id)).toEqual([{ state: 'pending', body: `${REFUSED}, again` }]);
        }
      });
    });

    it.each([
      ['under the older id', [older], ['older: deleted']],
      ['under the newer id', [newer], ['newer: deleted']],
      ['under each id', [older, newer], ['older: deleted', 'newer: deleted']],
    ])(
      'hands a row %s to message:persisted once for one delete through the API',
      async (_where, stored, announcements) => {
        for (const id of stored) await storeUnder(id);
        await deleteThroughApi(older);
        await settle();

        for (const id of stored) expect(await rowOf(id)).toMatchObject({ type: 'revoked', body: '' });
        expect(handedOver).toEqual(announcements);

        // Another delete hands it over again, for an index that missed the first.
        await deleteThroughApi(older);
        await settle();
        expect(handedOver).toEqual([...announcements, ...announcements]);
      },
    );

    // The delete is recorded under the id its caller named, then under the engine's.
    it.each([
      ['both records of it', 'on', 'on', false],
      ['both records of it before a restart', 'on', 'on', true],
      ['the first record alone', 'on', 'off', false],
      ['the second record alone', 'off', 'on', false],
      ['the second record alone before a restart', 'off', 'on', true],
    ] as const)(
      'hands the row to message:persisted once for one delete when the database refused %s',
      async (_what, atFirst, atSecond, restarted) => {
        await storeUnder(older);
        const source = { kind: 'revoke', chatId: lid, callerChatId: CHAT } as const;
        outage = atFirst;
        await projector.recordRevoke(sessionId, older, source);
        outage = atSecond;
        await projector.recordRevoke(sessionId, newer, source);
        // The journal gives each record a claim of its own back.
        for (const { slots } of projector.recoveryQueue().records('change') as Iterable<ParkedChange>) {
          if (restarted) Object.assign(slots, structuredClone(slots));
        }
        await recover();

        expect([...projector.recoveryQueue().records('change')]).toEqual([]);
        expect(await rowOf(older)).toMatchObject({ type: 'revoked', body: '' });
        expect(handedOver).toEqual(['older: deleted']);
      },
    );
  });

  describe('a change that names a message by the lid alone', () => {
    const older = `true_${CHAT}_3EB0`;
    const newer = `true_${LID}_3EB0`;
    const editOnPhone = (messageId: string, chatId: string, body: string): void =>
      projector.applyMessageEditQueued(sessionId, {
        messageId,
        chatId,
        from: '628222@c.us',
        to: chatId,
        body,
        fromMe: true,
      } as never);
    const byLid = { chatId: LID, callerChatId: LID } as const;
    const editByLid: Array<[string, () => unknown]> = [
      ['an edit made on the phone', () => editOnPhone(newer, LID, 'second edit')],
      [
        'an edit through the API',
        () =>
          projector.recordOutboundMessageEdit(sessionId, newer, 'second edit', {
            kind: 'edit',
            ...byLid,
            fromMe: true,
          }),
      ],
    ];

    const deleteByLid = (): Promise<void> => projector.recordRevoke(sessionId, newer, { kind: 'revoke', ...byLid });

    it.each<[string, string, string, string, () => unknown]>(
      editByLid.flatMap(([what, change]): Array<[string, string, string, string, () => unknown]> => [
        ['before its chat moved', what, older, CHAT, change],
        ['since', what, newer, LID, change],
      ]),
    )('takes the place of an edit kept %s: %s', async (_when, _what, id, chatId, change) => {
      await storeRow(older, CHAT, true);
      outage = 'on';
      editOnPhone(id, chatId, 'first edit');
      await settle();
      outage = 'off';
      void change();
      await settle();

      expect([...projector.recoveryQueue().records('change')]).toEqual([]);
      expect(await rowOf(older)).toMatchObject({ body: 'second edit' });
    });

    const landings = (
      [
        ['lands', 'off'],
        ['is kept first', 'on'],
        ['cannot read its row at first', 'reads'],
      ] as const
    ).flatMap(([how, atFirst]) =>
      [
        ...editByLid.map(([what, change]) => ({ what, change, body: 'second edit' })),
        { what: 'a delete through the API', change: deleteByLid, body: '' },
      ].map(({ what, change, body }): [string, string, () => unknown, string, typeof outage] => [
        what,
        how,
        change,
        body,
        atFirst,
      ]),
    );

    it.each(landings)(
      'reaches the row and the delivery from before the chat moved when %s %s',
      async (_what, _how, change, body, atFirst) => {
        await storeRow(older, CHAT, true);
        outage = atFirst;
        void change();
        await settle();
        await recover();

        expect(await rowOf(older)).toMatchObject({ body });
        expect(await outboxOf(older)).toEqual([{ state: 'pending', body }]);
      },
    );

    // A gateway that stopped between the two would send the deleted text once it is back.
    it('empties the delivery from before the chat moved ahead of the row that could not be read at first', async () => {
      await storeRow(older, CHAT, true);
      outage = 'reads';
      await deleteByLid();
      const rows = ds.getRepository(Message);
      const update = rows.update.bind(rows);
      const deliveries: unknown[] = [];
      jest.spyOn(rows, 'update').mockImplementation(async (...args) => {
        deliveries.push(...(await outboxOf(older)));
        return update(...args);
      });
      await recover();

      expect(await rowOf(older)).toMatchObject({ type: 'revoked', body: '' });
      expect(deliveries[0]).toEqual({ state: 'pending', body: '' });
    });

    // An account linked twice has the message under one id in both sessions.
    it('reaches the row from before the chat moved while another session stores the message', async () => {
      await storeRow(older, CHAT, true);
      let goOn!: () => void;
      hookManager.register('test', 'message:sent', async () => {
        await new Promise<void>(resolve => (goOn = resolve));
        return { continue: true };
      });
      engines.set('other', engine);
      projector.handleOwnSendEcho('other', engine, { ...message(newer, true), chatId: LID, to: LID });
      await settle();
      editOnPhone(newer, LID, 'second edit');
      await settle();

      expect(await rowOf(older)).toMatchObject({ body: 'second edit' });
      goOn();
      await settle();
    });

    it.each(landings)(
      'changes the delivery under either id when %s %s and the message is not stored',
      async (_what, _how, change, body, atFirst) => {
        await storeRow(older, CHAT, true);
        await storeRow(newer, LID, true);
        await ds.getRepository(Message).clear();
        outage = atFirst;
        void change();
        await settle();
        await recover();

        for (const id of [older, newer]) expect(await outboxOf(id)).toEqual([{ state: 'pending', body }]);
      },
    );

    // The number on file for a lid can be another contact's, whose copy of a list message has the same key.
    it.each(landings)(
      'leaves the row and the delivery of the copy of another contact as they are when %s %s',
      async (_what, _how, change, body, atFirst) => {
        await storeRow(older, CHAT, true);
        await storeRow(newer, LID, true);
        outage = atFirst;
        void change();
        await settle();
        await recover();

        expect(await rowOf(newer)).toMatchObject({ body });
        expect(await outboxOf(newer)).toEqual([{ state: 'pending', body }]);
        expect(await rowOf(older)).toMatchObject({ type: 'text', body: 'first text' });
        expect(await outboxOf(older)).toEqual([{ state: 'pending', body: 'first text' }]);
      },
    );

    describe.each<[string, () => unknown, Record<string, unknown>]>([
      ['edit', () => editOnPhone(older, CHAT, 'edited there'), { type: 'text', body: 'edited there' }],
      [
        'delete through the API',
        () => projector.recordRevoke(sessionId, older, { kind: 'revoke', chatId: CHAT }),
        { type: 'revoked', body: '' },
      ],
    ])('leaves the %s kept for the copy of another contact', (_kept, changeThere, thereAfter) => {
      it.each<[string, string, () => unknown, Record<string, unknown>, boolean]>(
        [false, true].flatMap(stillOut =>
          [
            ...editByLid.map(([what, change]) => ({ what, change, after: { type: 'text', body: 'second edit' } })),
            {
              what: 'a delete through the API',
              change: deleteByLid,
              after: { type: 'revoked', body: '' },
            },
            {
              what: 'a deletion for everyone',
              change: () =>
                projector.handleMessageRevoked(sessionId, engine, {
                  id: 'NOTICE',
                  revokedId: newer,
                  chatId: LID,
                  from: '628222@c.us',
                  to: LID,
                } as never),
              after: { type: 'revoked', body: '' },
            },
          ].map(({ what, change, after }): [string, string, () => unknown, Record<string, unknown>, boolean] => [
            what,
            stillOut ? 'is kept too' : 'lands',
            change,
            after,
            stillOut,
          ]),
        ),
      )('when %s %s', async (_what, _how, change, after, stillOut) => {
        await storeRow(older, CHAT, true);
        await storeRow(newer, LID, true);
        outage = 'on';
        void changeThere();
        await settle();
        if (!stillOut) outage = 'off';
        void change();
        await settle();
        await recover();

        expect(await rowOf(newer)).toMatchObject(after);
        expect(await rowOf(older)).toMatchObject(thereAfter);
      });
    });
  });

  // The copies of a list message share the key of their ids, each in the chat of its recipient.
  it('keeps the changes of every copy of a list message apart, however many there are', async () => {
    const recipients = Array.from({ length: PARKED_VARIANTS_MAX + 2 }, (_, i) => `62811100${i}@c.us`);
    const idIn = (chatId: string): string => `true_${chatId}_3EB0`;
    for (const chatId of recipients) await storeRow(idIn(chatId), chatId, true);
    const rejournaled = jest.spyOn(RecoveryQueue.prototype, 'remeasure');
    outage = 'on';
    for (const chatId of recipients) {
      const messageId = idIn(chatId);
      projector.applyMessageEditQueued(sessionId, { messageId, chatId, body: `for ${chatId}`, fromMe: true } as never);
      projector.applyReactionQueued(sessionId, { messageId, chatId, senderId: chatId, reaction: 'liked' });
      await settle();
    }
    // What is kept for one copy is not written to the journal again for a change of another.
    expect(rejournaled).not.toHaveBeenCalled();
    await recover();

    for (const chatId of recipients) {
      expect(await rowOf(idIn(chatId))).toMatchObject({
        body: `for ${chatId}`,
        metadata: { reactions: { [chatId]: 'liked' } },
      });
    }
  });

  // The chat of a reaction is read from the key of the reaction, so it can be the lid beside the older id.
  it.each([
    ['the older id', CHAT, [CHAT]],
    ['each id', LID, [CHAT, LID]],
  ])('keeps the latest reaction to a message stored under %s', async (_where, firstChat, stored) => {
    const idIn = (chatId: string): string => `true_${chatId}_3EB0`;
    for (const chatId of stored) await storeRow(idIn(chatId), chatId, true);
    const react = (messageId: string, chatId: string, reaction: string): void =>
      projector.applyReactionQueued(sessionId, { messageId, chatId, senderId: '628222@c.us', reaction });
    outage = 'on';
    react(idIn(CHAT), firstChat, 'first');
    await settle();
    outage = 'off';
    react(idIn(LID), LID, 'second');
    await settle();
    // The row it was written to is owed nothing more.
    expect([...projector.recoveryQueue().records('change')]).toHaveLength(stored.length - 1);
    await recover();

    for (const chatId of stored) {
      expect((await rowOf(idIn(chatId)))?.metadata).toEqual({ reactions: { '628222@c.us': 'second' } });
    }
  });

  describe('an ack the database refused', () => {
    // The change records the queue keeps for a message, under its key and the index of its claim.
    const keptChangesOf = (id: string) =>
      [...projector.recoveryQueue().records('change')].filter(record =>
        ((record as { key?: string }).key ?? '').startsWith(`${sessionId}:${id}#`),
      );
    const statusOf = async (id: string): Promise<string | undefined> => (await rowOf(id))?.status;

    it.each([
      ['naming no chat', undefined],
      ['naming its chat', CHAT],
    ] as const)('is kept and advances the row once the database answers (%s)', async (_l, chatId) => {
      await storeRow('K-1', CHAT, true);
      outage = 'on';
      projector.handleMessageAck(sessionId, engine, 'K-1', 'read', chatId);
      await settle();
      outage = 'off';

      await recover();

      expect(await statusOf('K-1')).toBe('read');
    });

    it('is let go, advancing nothing, when it names a message the account received', async () => {
      await storeRow('K-7');
      outage = 'on';
      projector.handleMessageAck(sessionId, engine, 'K-7', 'read', CHAT);
      await settle();
      expect(keptChangesOf('K-7')).toHaveLength(1);
      outage = 'off';

      await recover();

      expect(await statusOf('K-7')).toBe('sent');
      expect(keptChangesOf('K-7')).toEqual([]);
    });

    it('lets go on the first pass once the database answers of an ack whose message has no row, holding nothing', async () => {
      outage = 'on';
      projector.handleMessageAck(sessionId, engine, 'K-3', 'read', CHAT);
      await settle();
      expect(keptChangesOf('K-3')).toHaveLength(1);
      outage = 'off';

      await recover();

      expect(keptChangesOf('K-3')).toEqual([]);
    });

    it.each([
      ['its write', 'update', undefined],
      ['the read that judges it', 'findOne', CHAT],
    ] as const)('keeps nothing of an ack when %s fails for a reason of its own', async (_l, method, chatId) => {
      await storeRow('K-6', CHAT, true);
      jest
        .spyOn(ds.getRepository(Message), method)
        .mockRejectedValueOnce(
          Object.assign(new Error('CHECK constraint failed'), { code: 'SQLITE_CONSTRAINT_CHECK' }),
        );
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        projector.handleMessageAck(sessionId, engine, 'K-6', 'read', chatId);
        await settle();
        // The retry a moment later, which a row read as absent gets, runs before the test ends.
        await jest.advanceTimersByTimeAsync(1000);
        await settle();
      } finally {
        jest.useRealTimers();
      }

      // Never kept, rather than kept and settled by a pass meanwhile.
      expect(keptFor('K-6')).toBe(false);
    });

    it('sends its receipt once, at once, though its status is kept', async () => {
      await storeRow('K-4', CHAT, true);
      const dispatch = jest.spyOn(WebhookService.prototype, 'dispatch');
      const acks = (): number => dispatch.mock.calls.filter(([, event]) => event === 'message.ack').length;
      outage = 'on';
      projector.handleMessageAck(sessionId, engine, 'K-4', 'read', CHAT);
      await settle();
      expect(acks()).toBe(1);
      outage = 'off';

      await recover();
      await recover();

      expect(acks()).toBe(1);
    });

    it('is kept, as a change of its message whose lane it never fills ahead of a revoke, an ack alone', async () => {
      outage = 'on';
      projector.handleMessageAck(sessionId, engine, 'K-5', 'read');
      await settle();

      expect(keptChangesOf('K-5').map(record => record.expendable?.())).toEqual([true]);
    });

    it('is kept when its retry, a moment after a first try that found no row, meets the database away', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        projector.handleMessageAck(sessionId, engine, 'K-2', 'read');
        await settle();
        await storeRow('K-2', CHAT, true);
        outage = 'on';
        await jest.advanceTimersByTimeAsync(1000);
        await settle();
        outage = 'off';

        await recover();

        expect(await statusOf('K-2')).toBe('read');
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('retries a kept change on its own timer, backing off while the database stays away', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      await storeRow('B-1');
      outage = 'on';
      changes['an edit']('B-1');
      await settle();
      await jest.advanceTimersByTimeAsync(1000);
      await settle();
      outage = 'off';
      await jest.advanceTimersByTimeAsync(2000);
      await settle();

      expect(await rowOf('B-1')).toMatchObject({ body: 'edited text' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('serializes concurrent parkChange calls for revoke and acks into separate records with ageCapped false on revoke', async () => {
    const recoveryPark = (
      projector as unknown as {
        recoveryPark: {
          parkChange: (
            sessionId: string,
            waMessageId: string,
            slots: Record<string, unknown>,
            error: unknown,
          ) => Promise<void>;
        };
      }
    ).recoveryPark;

    // Exercise both arrival orders concurrently on distinct message ids.
    await Promise.all([
      recoveryPark.parkChange(
        sessionId,
        'CONC-RA',
        { revoke: { source: { kind: 'revoke', chatId: LID, fromMe: false }, announced: true, notify: true } },
        ioerr(),
      ),
      recoveryPark.parkChange(
        sessionId,
        'CONC-RA',
        { acks: { judge: { kind: 'reaction', chatId: '' }, acks: new Map([['', 'read']]) } },
        ioerr(),
      ),
    ]);

    await Promise.all([
      recoveryPark.parkChange(
        sessionId,
        'CONC-AR',
        { acks: { judge: { kind: 'reaction', chatId: '' }, acks: new Map([['', 'read']]) } },
        ioerr(),
      ),
      recoveryPark.parkChange(
        sessionId,
        'CONC-AR',
        { revoke: { source: { kind: 'revoke', chatId: LID, fromMe: false }, announced: true, notify: true } },
        ioerr(),
      ),
    ]);

    for (const msgId of ['CONC-RA', 'CONC-AR']) {
      const records = [...projector.recoveryQueue().records('change')].filter(record =>
        ((record as { key?: string }).key ?? '').startsWith(`${sessionId}:${msgId}#`),
      ) as unknown as Array<{
        slots: { revoke?: unknown; acks?: unknown };
        ageCapped(): boolean;
        expendable(): boolean;
      }>;

      expect(records).toHaveLength(2);
      const revokeRecords = records.filter(r => r.slots.revoke !== undefined);
      const ackRecords = records.filter(r => r.slots.acks !== undefined);
      expect(revokeRecords).toHaveLength(1);
      expect(ackRecords).toHaveLength(1);
      expect(revokeRecords[0]).not.toBe(ackRecords[0]);
      expect(revokeRecords[0].slots.acks).toBeUndefined();
      expect(revokeRecords[0].ageCapped()).toBe(false);
      expect(ackRecords[0].slots.revoke).toBeUndefined();
      expect(ackRecords[0].expendable()).toBe(true);
    }
  });

  it('allocates a fresh parked record when releaseParked fires while keepChange awaits claimsAgree for an edit', async () => {
    await storeRow('RACE-EDIT');
    const recoveryPark = (
      projector as unknown as {
        recoveryPark: {
          parkedFor: Map<string, Array<{ key: string; slots: { edit?: { body?: string }; revoke?: unknown } }>>;
          claimsAgree(kept: unknown, by: unknown): Promise<boolean>;
          parkChange(
            sessionId: string,
            waMessageId: string,
            slots: Record<string, unknown>,
            error: unknown,
          ): Promise<void>;
          settleParked(sessionId: string, waMessageId: string, landed: Record<string, unknown>): Promise<void>;
        };
      }
    ).recoveryPark;
    const holdSpy = jest.spyOn(WebhookService.prototype, 'holdMessage');

    // Park initial edit record r0.
    await recoveryPark.parkChange(
      sessionId,
      'RACE-EDIT',
      { edit: { body: 'first edit', judge: { kind: 'edit', chatId: CHAT } } },
      ioerr(),
    );
    const key = `${sessionId}:RACE-EDIT`;
    const [r0] = recoveryPark.parkedFor.get(key) ?? [];
    expect(r0).toBeDefined();

    let entered!: () => void;
    const claimsEntered = new Promise<void>(resolve => (entered = resolve));
    let finishClaims!: (agrees: boolean) => void;
    const claimsGate = new Promise<boolean>(resolve => (finishClaims = resolve));
    jest.spyOn(recoveryPark, 'claimsAgree').mockImplementationOnce(() => {
      entered();
      return claimsGate;
    });

    // Start parking a newer edit that checks claimsAgree against r0.
    const secondPark = recoveryPark.parkChange(
      sessionId,
      'RACE-EDIT',
      { edit: { body: 'second edit', judge: { kind: 'edit', chatId: LID } } },
      ioerr(),
    );
    await claimsEntered;

    // Release r0 from the recovery queue while claimsAgree is suspended.
    projector.recoveryQueue().settle('change', r0.key);
    expect(recoveryPark.parkedFor.get(key)).toBeUndefined();

    // Resume claimsAgree(true) and finish keepChange.
    finishClaims(true);
    await secondPark;

    const liveRecords = recoveryPark.parkedFor.get(key) ?? [];
    expect(liveRecords).toHaveLength(1);
    const [r1] = liveRecords;
    expect(r1).not.toBe(r0);
    expect(r1.key).not.toBe(r0.key);
    expect(r1.slots.edit?.body).toBe('second edit');
    expect(projector.recoveryQueue().get('change', r1.key)).toBe(r1);
    expect(projector.recoveryQueue().get('change', r0.key)).toBeUndefined();

    // Webhook hold stays active for the freshly parked edit.
    const holdCalls = holdSpy.mock.calls.filter(([sid, mid]) => sid === sessionId && mid === 'RACE-EDIT');
    expect(holdCalls.at(-1)?.[2]).toBe('copies');

    // Subsequent settleParked sees r1, supersedes it cleanly, and drops the hold.
    await recoveryPark.settleParked(sessionId, 'RACE-EDIT', {
      edit: { body: 'landed edit', judge: { kind: 'edit', chatId: CHAT } },
    });
    expect(recoveryPark.parkedFor.get(key)).toBeUndefined();
    expect(projector.recoveryQueue().get('change', r1.key)).toBeUndefined();
    const callsAfterSettle = holdSpy.mock.calls.filter(([sid, mid]) => sid === sessionId && mid === 'RACE-EDIT');
    expect(callsAfterSettle.at(-1)?.[2]).toBe(false);
  });

  it('allocates a fresh parked record and preserves revoke hold when releaseParked fires while keepChange awaits claimsAgree for a revoke', async () => {
    await storeRow('RACE-REVOKE');
    const recoveryPark = (
      projector as unknown as {
        recoveryPark: {
          parkedFor: Map<string, Array<{ key: string; slots: { revoke?: { announced?: boolean } } }>>;
          claimsAgree(kept: unknown, by: unknown): Promise<boolean>;
          parkChange(
            sessionId: string,
            waMessageId: string,
            slots: Record<string, unknown>,
            error: unknown,
          ): Promise<void>;
        };
      }
    ).recoveryPark;
    const holdSpy = jest.spyOn(WebhookService.prototype, 'holdMessage');

    await recoveryPark.parkChange(
      sessionId,
      'RACE-REVOKE',
      { revoke: { source: { kind: 'revoke', chatId: CHAT, fromMe: false }, announced: false, notify: true } },
      ioerr(),
    );
    const key = `${sessionId}:RACE-REVOKE`;
    const [r0] = recoveryPark.parkedFor.get(key) ?? [];
    expect(r0).toBeDefined();

    let entered!: () => void;
    const claimsEntered = new Promise<void>(resolve => (entered = resolve));
    let finishClaims!: (agrees: boolean) => void;
    const claimsGate = new Promise<boolean>(resolve => (finishClaims = resolve));
    jest.spyOn(recoveryPark, 'claimsAgree').mockImplementationOnce(() => {
      entered();
      return claimsGate;
    });

    const secondPark = recoveryPark.parkChange(
      sessionId,
      'RACE-REVOKE',
      { revoke: { source: { kind: 'revoke', chatId: LID, fromMe: false }, announced: true, notify: true } },
      ioerr(),
    );
    await claimsEntered;

    projector.recoveryQueue().settle('change', r0.key);
    expect(recoveryPark.parkedFor.get(key)).toBeUndefined();

    finishClaims(true);
    await secondPark;

    const liveRecords = recoveryPark.parkedFor.get(key) ?? [];
    expect(liveRecords).toHaveLength(1);
    const [r1] = liveRecords;
    expect(r1).not.toBe(r0);
    expect(r1.slots.revoke?.announced).toBe(true);
    expect(projector.recoveryQueue().get('change', r1.key)).toBe(r1);
    const holdCalls = holdSpy.mock.calls.filter(([sid, mid]) => sid === sessionId && mid === 'RACE-REVOKE');
    expect(holdCalls.at(-1)?.[2]).toBe('revoke');

    await recover();
    expect(await rowOf('RACE-REVOKE')).toMatchObject({ type: 'revoked', body: '' });
  });
});
