jest.mock('dns/promises', () => ({
  lookup: jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));

jest.mock('undici', () => {
  const actual = jest.requireActual<typeof import('undici')>('undici');
  return { __esModule: true, ...actual, fetch: jest.fn() };
});

// A retry backoff (the one wait that passes a signal) ends at once unless a test holds it; jest's fake timers do not
// cover node:timers/promises. Every other wait keeps its real timer.
jest.mock('node:timers/promises', () => {
  const actual = jest.requireActual<typeof import('node:timers/promises')>('node:timers/promises');
  return {
    ...actual,
    setTimeout: jest.fn((ms?: number, value?: unknown, options?: { signal?: AbortSignal }) =>
      options?.signal ? Promise.resolve(value) : actual.setTimeout(ms, value, options),
    ),
  };
});

import { setTimeout as sleep } from 'node:timers/promises';
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { BetterSqlite3QueryRunner } from 'typeorm/driver/better-sqlite3/BetterSqlite3QueryRunner';
import { ConfigService } from '@nestjs/config';
import { fetch as undiciFetch } from 'undici';
import { Session, SessionStatus } from './entities/session.entity';
import { Message, MessageDirection } from '../message/entities/message.entity';
import { Webhook } from '../webhook/entities/webhook.entity';
import { WebhookOutboxEvent } from '../webhook/entities/webhook-outbox-event.entity';
import { WebhookDeliveryFailure } from '../webhook/entities/webhook-delivery-failure.entity';
import { WebhookOutboxService } from '../webhook/webhook-outbox.service';
import { WebhookDeliveryService } from '../webhook/webhook-delivery.service';
import { WebhookService } from '../webhook/webhook.service';
import { WebhookReconcilerService } from '../webhook/webhook-reconciler.service';
import { WebhookRedriveService } from '../webhook/webhook-redrive.service';
import { MessageProjector } from './message-projector.service';
import type { MutationSource } from './message-mutation-guard';
import { type LidRowVetoes, LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { LidMapping } from '../../engine/identity/lid-mapping.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { HookManager } from '../../core/hooks';
import { EventsGateway } from '../events/events.gateway';
import { StatusStoreService } from '../status-store/status-store.service';
import { SessionLidResolver } from './session-lid-resolver.service';
import { LoggerService } from '../../common/services/logger.service';
import { waitUntil } from '../../../test/helpers/wait-until';
import type { IncomingMessage, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';

const CHAT = '628111@c.us';
const OTHER_CHAT = '628999@c.us';
const LID = '999555@lid';
// The lid WhatsApp moved the chat to; it is not reported as a pair with the phone number.
const MOVED_TO = '777444@lid';
const GROUP = '120363000000000001@g.us';
const MEMBER = '628333@c.us';
const MEMBER_LID = '999666@lid';

/**
 * A revoke, a delete through the API or an edit of a stored message reaches every copy of the message the gateway
 * still holds for a webhook: a pending or queued outbox row, and the event data a failed delivery keeps for a redrive.
 */
describe('Changes to a stored message and the copies its deliveries hold (SQLite)', () => {
  const mockFetch = undiciFetch as jest.Mock;
  let ds: DataSource;
  let outbox: WebhookOutboxService;
  let delivery: WebhookDeliveryService;
  let webhookService: WebhookService;
  let reconciler: WebhookReconcilerService;
  let redrive: WebhookRedriveService;
  let projector: MessageProjector;
  let sessionId: string;
  let webhook: Webhook;
  let retentionHours: number;
  let engine: IWhatsAppEngine;
  let hookManager: HookManager;
  // The reported rows the lid store refuses.
  let vetoes: LidRowVetoes;
  // A lid store over the table, which the stub below answers with when a test sets one.
  let lidStore: LidMappingStoreService | undefined;

  beforeEach(async () => {
    vetoes = { unreported: [], revoking: [], held: [] };
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));
    retentionHours = 24;

    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message, Webhook, WebhookOutboxEvent, WebhookDeliveryFailure, LidMapping],
      synchronize: true,
    }).initialize();
    sessionId = (
      await ds
        .getRepository(Session)
        .save(ds.getRepository(Session).create({ name: 'changes', status: SessionStatus.READY, config: {} }))
    ).id;

    const configService = {
      get: <T>(key: string, defaultValue?: T): T => {
        const values: Record<string, unknown> = {
          'queue.enabled': false,
          'webhook.dispatchConcurrency': 8,
          'webhook.dispatchMaxQueued': 100,
          'webhook.timeout': 5000,
          'webhook.retryDelay': 50,
          'webhook.shutdownDrainMs': 1000,
          'webhook.failurePayloadRetentionHours': retentionHours,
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
    webhookService = new WebhookService(
      ds.getRepository(Webhook),
      ds.getRepository(WebhookDeliveryFailure),
      ds.getRepository(Session),
      configService,
      delivery,
    );
    reconciler = new WebhookReconcilerService(ds.getRepository(Webhook), outbox, delivery, configService);
    redrive = new WebhookRedriveService(
      ds.getRepository(Webhook),
      ds.getRepository(WebhookDeliveryFailure),
      delivery,
      configService,
    );
    const engines = new EngineRegistry();
    engine = {} as IWhatsAppEngine;
    engines.set(sessionId, engine);
    projector = new MessageProjector(
      ds.getRepository(Message),
      ds.getRepository(Session),
      engines,
      {
        emitMessage: jest.fn(),
        emitMessageSent: jest.fn(),
        emitMessageRevoked: jest.fn(),
        emitMessageReaction: jest.fn(),
        emitMessageAck: jest.fn(),
        emitMessageEdited: jest.fn(),
      } as unknown as EventsGateway,
      webhookService,
      hookManager,
      {} as unknown as StatusStoreService,
      { resolveSenderPhone: jest.fn().mockResolvedValue(null) } as unknown as SessionLidResolver,
      configService,
      undefined,
      undefined,
      // Reported pairings: the chat's phone with LID, and a group member's phone with MEMBER_LID.
      {
        findPhoneForLid: (jid: string) =>
          lidStore?.findPhoneForLid(jid) ??
          Promise.resolve(jid === LID ? '628111' : jid === MEMBER_LID ? '628333' : null),
        findLidsForPhone: (phone: string) =>
          lidStore?.findLidsForPhone(phone) ??
          Promise.resolve(phone === '628111' ? ['999555'] : phone === '628333' ? ['999666'] : []),
        rowVetoes: () => lidStore?.rowVetoes() ?? vetoes,
      } as unknown as LidMappingStoreService,
    );
    webhook = await ds.getRepository(Webhook).save(
      ds.getRepository(Webhook).create({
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
  });

  afterEach(async () => {
    await redrive.onModuleDestroy();
    await delivery.onModuleDestroy();
    await reconciler.onModuleDestroy();
    await outbox.onModuleDestroy();
    await ds.destroy();
    jest.restoreAllMocks();
  });

  const keyOf = (id: string): string => `msg_${sessionId}_${id}_${webhook.id}`;
  const payloadOf = (id: string, chatId = CHAT): Record<string, unknown> => ({
    id,
    chatId,
    from: chatId,
    to: '628222@c.us',
    fromMe: false,
    type: 'text',
    body: 'first text',
    timestamp: 1_700_000_000,
  });

  const storeRow = (id: string, chatId = CHAT): Promise<unknown> =>
    ds.getRepository(Message).insert({
      sessionId,
      waMessageId: id,
      chatId,
      from: chatId,
      to: '628222@c.us',
      body: 'first text',
      type: 'text',
      direction: MessageDirection.INCOMING,
      timestamp: 1_700_000_000,
    });

  const openDelivery = async (id: string, state: 'pending' | 'queued', chatId = CHAT): Promise<void> => {
    await outbox.open({
      webhookId: webhook.id,
      sessionId,
      event: 'message.received',
      idempotencyKey: keyOf(id),
      deliveryId: `delivery-${id}`,
      payload: payloadOf(id, chatId),
    });
    if (state === 'queued') await outbox.markQueued(webhook.id, keyOf(id), `delivery-${id}`);
  };

  /** A delivery that spent its retries: its terminal failure row keeps the event data for a redrive. */
  const keepFailedCopy = (id: string, chatId = CHAT): Promise<unknown> =>
    ds.getRepository(WebhookDeliveryFailure).insert({
      webhookId: webhook.id,
      sessionId,
      event: 'message.received',
      url: webhook.url,
      idempotencyKey: keyOf(id),
      deliveryId: `delivery-${id}`,
      attempts: 1,
      lastError: 'HTTP 500: down',
      payload: payloadOf(id, chatId),
    } as never);

  const delivered = (id: string): Promise<WebhookOutboxEvent | null> =>
    ds.getRepository(WebhookOutboxEvent).findOne({ where: { idempotencyKey: keyOf(id) } });

  const keptCopy = async (id: string): Promise<Record<string, unknown> | null> =>
    (
      await ds
        .getRepository(WebhookDeliveryFailure)
        .createQueryBuilder('f')
        .addSelect('f.payload')
        .where('f.idempotencyKey = :key', { key: keyOf(id) })
        .getOneOrFail()
    ).payload;

  const sweep = (): ReturnType<WebhookReconcilerService['sweep']> =>
    reconciler.sweep({ intervalMs: 60_000, graceMs: 0, batchSize: 50, maxAttempts: 5 }, new Date(Date.now() + 1000));

  const postedBodies = (): unknown[] =>
    mockFetch.mock.calls.map(([, init]) => (JSON.parse((init as { body: string }).body) as { data: unknown }).data);

  const bodies = (): unknown[] => postedBodies().map(data => (data as { body?: unknown }).body);
  /** The next signalled wait (a backoff, or a held delivery's) lasts until `release`; `reached` once it begins. */
  const holdNextWait = (): { reached: Promise<void>; release: () => void } => {
    let begun!: () => void;
    const reached = new Promise<void>(r => (begun = r));
    let release: (() => void) | undefined;
    (sleep as unknown as jest.Mock).mockImplementationOnce(() => {
      begun();
      return new Promise<void>(r => (release = r));
    });
    return { reached, release: () => release?.() };
  };

  const engineRevoke = (id: string): Promise<void> =>
    projector.recordRevoke(sessionId, id, { kind: 'revoke', chatId: CHAT, fromMe: false }, true);
  const apiDelete = (id: string): Promise<void> =>
    projector.recordRevoke(sessionId, id, { kind: 'revoke', chatId: CHAT });

  describe('the message.edited deliveries of a message', () => {
    // An edit event of `id`: its own occurrence, keyed edit_<session>_<id><occurrence>, naming the message in messageId.
    const editKey = (id: string, occurrence: string): string => `edit_${sessionId}_${id}_${occurrence}_${webhook.id}`;
    const editPayload = (id: string, body: string, chatId = CHAT): Record<string, unknown> => ({
      messageId: id,
      chatId,
      from: chatId,
      to: '628222@c.us',
      fromMe: false,
      body,
      type: 'text',
      timestamp: 1_700_000_001,
    });
    const openEdit = async (id: string, occurrence: string, body: string, chatId = CHAT): Promise<void> => {
      await ds.getRepository(Webhook).update(webhook.id, { events: ['message.received', 'message.edited'] });
      await outbox.open({
        webhookId: webhook.id,
        sessionId,
        event: 'message.edited',
        idempotencyKey: editKey(id, occurrence),
        deliveryId: `delivery-edit-${occurrence}`,
        payload: editPayload(id, body, chatId),
      });
      await ds.getRepository(WebhookDeliveryFailure).insert({
        webhookId: webhook.id,
        sessionId,
        event: 'message.edited',
        url: webhook.url,
        idempotencyKey: editKey(id, occurrence),
        deliveryId: `delivery-edit-${occurrence}`,
        attempts: 1,
        lastError: 'HTTP 500: down',
        payload: editPayload(id, body, chatId),
      } as never);
    };
    const editCopies = async (occurrence: string, id: string): Promise<unknown[]> => {
      const key = editKey(id, occurrence);
      const row = await ds.getRepository(WebhookOutboxEvent).findOneOrFail({ where: { idempotencyKey: key } });
      const kept = await ds
        .getRepository(WebhookDeliveryFailure)
        .createQueryBuilder('f')
        .addSelect('f.payload')
        .where('f.idempotencyKey = :key', { key })
        .getOneOrFail();
      return [row.state, (row.payload as { body?: string } | null)?.body ?? null, kept.payload?.body ?? null];
    };

    it.each([
      ['an engine revoke', (id: string) => engineRevoke(id)],
      ['a delete through the API', (id: string) => apiDelete(id)],
    ] as const)('are withdrawn, the open row and the copy a failed delivery keeps, by %s', async (_label, revoke) => {
      await storeRow('E-1');
      await openEdit('E-1', 'o1', 'secret edit');

      await revoke('E-1');

      expect(await editCopies('o1', 'E-1')).toEqual(['dispatched', null, null]);
      await sweep();
      await redrive.redrive({ sessionId });
      expect(postedBodies()).toEqual([]);
    });

    // The message was announced under the id that names the phone number, an edit made since the chat moved under the
    // one that names the lid.
    const idIn = (chat: string): string => `false_${chat}_3EB0`;
    const deleteMoved = (): Promise<void> =>
      projector.recordRevoke(sessionId, idIn(MOVED_TO), { kind: 'revoke', chatId: MOVED_TO, callerChatId: CHAT });
    const revokeMoved = (): void =>
      projector.handleMessageRevoked(sessionId, engine, {
        id: `false_${MOVED_TO}_REVOKE`,
        revokedId: idIn(MOVED_TO),
        chatId: MOVED_TO,
        from: CHAT,
        to: '628222@c.us',
        type: 'revoked',
        body: '',
        timestamp: 1_700_000_002,
      });

    it.each([
      ['a revoke that names the lid', true, revokeMoved],
      ['a delete through the API that names it', true, deleteMoved],
      ['such a delete of a message that is not stored', false, deleteMoved],
    ] as const)(
      'are withdrawn, and those of the message from before its chat moved, by %s',
      async (_l, stored, revoke) => {
        if (stored) await storeRow(idIn(CHAT));
        await openDelivery(idIn(CHAT), 'pending');
        await keepFailedCopy(idIn(CHAT));
        await openEdit(idIn(MOVED_TO), 'o6', 'secret edit', MOVED_TO);
        const textsHeld = async (): Promise<unknown[]> => {
          const [, ...ofEdit] = await editCopies('o6', idIn(MOVED_TO));
          const ofMessage = [(await delivered(idIn(CHAT)))?.payload, await keptCopy(idIn(CHAT))];
          return [...ofEdit, ...ofMessage.map(payload => payload?.body)].filter(Boolean);
        };
        expect(await textsHeld()).toEqual(['secret edit', 'secret edit', 'first text', 'first text']);

        await revoke();
        await waitUntil(async () => !(await textsHeld()).length, 5_000);

        expect(await textsHeld()).toEqual([]);
      },
    );

    it("leave the edits of another chat's message, and of a message whose id only starts with it, alone", async () => {
      await storeRow('E_2');
      await openEdit('E_2', 'o2', 'kept edit', OTHER_CHAT);
      await openEdit('EX2', 'o3', 'kept edit');
      await openEdit('E_20', 'o4', 'kept edit');

      await engineRevoke('E_2');

      expect(await editCopies('o2', 'E_2')).toEqual(['pending', 'kept edit', 'kept edit']);
      expect(await editCopies('o3', 'EX2')).toEqual(['pending', 'kept edit', 'kept edit']);
      expect(await editCopies('o4', 'E_20')).toEqual(['pending', 'kept edit', 'kept edit']);
    });

    it('still go out on a redrive of the failure their retries left, while the message stands', async () => {
      await storeRow('E-4');
      await ds.getRepository(Webhook).update(webhook.id, { events: ['message.edited'], retryCount: 1 });
      mockFetch.mockResolvedValueOnce(new Response('down', { status: 500 }));
      await webhookService.dispatch(sessionId, 'message.edited', editPayload('E-4', 'kept edit'));
      const failed = await ds
        .getRepository(WebhookDeliveryFailure)
        .createQueryBuilder('f')
        .addSelect('f.payload')
        .where('f.event = :event', { event: 'message.edited' })
        .getOneOrFail();
      expect(failed.payload).toMatchObject({ messageId: 'E-4', body: 'kept edit' });
      expect((await ds.getRepository(WebhookOutboxEvent).findOneByOrFail({ event: 'message.edited' })).state).toBe(
        'failed',
      );

      await redrive.redrive({ sessionId });

      expect(postedBodies()).toEqual([
        expect.objectContaining({ messageId: 'E-4', body: 'kept edit' }),
        expect.objectContaining({ messageId: 'E-4', body: 'kept edit' }),
      ]);
    });

    it('keep the text of their own edit when the message is edited again', async () => {
      await storeRow('E-3');
      await openEdit('E-3', 'o5', 'first fix');

      await projector.recordOutboundMessageEdit(sessionId, 'E-3', 'second fix', {
        kind: 'edit',
        chatId: CHAT,
        fromMe: false,
      });

      expect(await editCopies('o5', 'E-3')).toEqual(['pending', 'first fix', 'first fix']);
    });
  });

  describe('a delivery already handed to the queue', () => {
    it('is closed when the engine revokes the message, and the sweep replays nothing', async () => {
      await storeRow('M-1');
      await openDelivery('M-1', 'queued');

      await engineRevoke('M-1');

      expect(await delivered('M-1')).toMatchObject({ state: 'dispatched', payload: null });
      await sweep();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('keeps its queue ownership and carries the placeholder after a delete through the API', async () => {
      await storeRow('M-2');
      await openDelivery('M-2', 'queued');

      await apiDelete('M-2');

      const row = await delivered('M-2');
      expect(row?.state).toBe('queued');
      expect(row?.payload).toMatchObject({ id: 'M-2', body: '', type: 'revoked' });
      // No queue is wired here, so the sweep reads the job as lost and replays the row as the change left it.
      await sweep();
      expect(postedBodies()).toEqual([expect.objectContaining({ body: '', type: 'revoked' })]);
    });
  });

  // WhatsApp moved the chat of a person to a lid, and the row and its delivery keep the id that names the number.
  describe('a message whose id names another chat than its row', () => {
    const SELF = '628222@c.us';
    const idIn = (chat: string): string => `true_${chat}_3EB0`;
    const storeSent = async (chat: string): Promise<void> => {
      await storeRow(idIn(chat), chat);
      await openDelivery(idIn(chat), 'pending', chat);
    };
    const rowIn = (chat: string): Promise<Message | null> =>
      ds.getRepository(Message).findOneBy({ sessionId, waMessageId: idIn(chat) });
    const revokeOnPhone = async (to: string): Promise<void> => {
      const id = idIn(LID);
      projector.handleMessageRevoked(sessionId, engine, {
        id,
        revokedId: id,
        chatId: LID,
        from: SELF,
        to,
        type: 'revoked',
        body: '',
        timestamp: 1_700_000_001,
      });
      for (let turn = 0; turn < 60; turn++) await new Promise(resolve => setImmediate(resolve));
    };

    it('takes its delivery back when it is revoked on the phone', async () => {
      await storeSent(CHAT);

      await revokeOnPhone(CHAT);

      expect(await rowIn(CHAT)).toMatchObject({ type: 'revoked', body: '' });
      expect(await delivered(idIn(CHAT))).toMatchObject({ state: 'dispatched', payload: null });
      await sweep();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    // The copies of a message sent to a broadcast list have one key, and the number on file for the lid can be wrong.
    it('is left alone, its delivery too, by a revoke that names no number', async () => {
      await storeSent(CHAT);

      await revokeOnPhone(LID);

      expect(await rowIn(CHAT)).toMatchObject({ type: 'text', body: 'first text' });
      expect(await delivered(idIn(CHAT))).toMatchObject({ state: 'pending', payload: { body: 'first text' } });
    });

    it.each([
      ['the number the engine found it by', CHAT, OTHER_CHAT, CHAT],
      ['the number its caller named', CHAT, OTHER_CHAT, OTHER_CHAT],
      ['the number its caller wrote another way', MOVED_TO, '628111@s.whatsapp.net', CHAT],
    ])('is deleted through the API when it is stored under %s', async (_what, chatId, callerChatId, stored) => {
      await storeSent(stored);

      await projector.recordRevoke(sessionId, idIn(MOVED_TO), { kind: 'revoke', chatId, callerChatId });

      expect(await rowIn(stored)).toMatchObject({ type: 'revoked', body: '' });
      expect((await delivered(idIn(stored)))?.payload).toMatchObject({ body: '', type: 'revoked' });
    });
  });

  describe('the event data a failed delivery keeps for a redrive', () => {
    // A redrive starts from the kept copy: the outbox row of its delivery was closed when the failure was recorded,
    // which says nothing of a change, and the copy, kept current by every change, stays for the next redrive.
    it('stays on the row when a redrive of it fails again', async () => {
      await storeRow('M-18');
      await openDelivery('M-18', 'pending');
      await outbox.close(webhook.id, keyOf('M-18'), 'dispatched', 'message.received');
      await keepFailedCopy('M-18');
      mockFetch.mockResolvedValue(new Response('down', { status: 500 }));

      expect((await redrive.redrive({ sessionId })).failed).toBe(1);

      expect(await keptCopy('M-18')).toMatchObject({ id: 'M-18', body: 'first text' });
    });

    it('is dropped when the engine revokes the message, so a redrive sends nothing', async () => {
      await storeRow('M-3');
      await keepFailedCopy('M-3');

      await engineRevoke('M-3');

      expect(await keptCopy('M-3')).toBeNull();
      expect((await redrive.redrive({ sessionId })).redriven).toBe(0);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('becomes the placeholder after a delete through the API, which a redrive sends', async () => {
      await storeRow('M-4');
      await keepFailedCopy('M-4');

      await apiDelete('M-4');

      expect(await keptCopy('M-4')).toMatchObject({ id: 'M-4', body: '', type: 'revoked' });
      expect((await redrive.redrive({ sessionId })).redriven).toBe(1);
      expect(postedBodies()).toEqual([expect.objectContaining({ body: '', type: 'revoked' })]);
    });
  });

  it("leaves the queued delivery and the kept copy of another chat's message under the same id alone", async () => {
    await openDelivery('M-5', 'queued', OTHER_CHAT);
    await keepFailedCopy('M-5', OTHER_CHAT);

    await engineRevoke('M-5');
    await apiDelete('M-5');

    expect(await delivered('M-5')).toMatchObject({ state: 'queued', payload: { body: 'first text' } });
    expect(await keptCopy('M-5')).toMatchObject({ body: 'first text' });
  });

  describe('an edit of a stored message', () => {
    const engineEdit = (id: string, chatId = CHAT): void =>
      projector.applyMessageEditQueued(sessionId, {
        messageId: id,
        chatId,
        body: 'edited text',
        fromMe: false,
      } as never);
    const restEdit = (id: string): Promise<void> =>
      projector.recordOutboundMessageEdit(sessionId, id, 'edited text', { kind: 'edit', chatId: CHAT, fromMe: false });
    const bodyOf = async (id: string): Promise<string | null | undefined> =>
      (await ds.getRepository(Message).findOneBy({ sessionId, waMessageId: id }))?.body;
    const until = async (done: () => Promise<boolean>): Promise<void> => {
      for (let turn = 0; turn < 200 && !(await done()); turn++) await new Promise(resolve => setImmediate(resolve));
    };

    it('rewrites its pending delivery, which the sweep then delivers edited', async () => {
      await storeRow('M-7');
      await openDelivery('M-7', 'pending');

      engineEdit('M-7');
      await until(async () => (await delivered('M-7'))?.payload?.body === 'edited text');

      expect(await bodyOf('M-7')).toBe('edited text');
      expect((await delivered('M-7'))?.payload).toMatchObject({ body: 'edited text', edited: true });
      await sweep();
      expect(postedBodies()).toEqual([expect.objectContaining({ body: 'edited text', edited: true })]);
    });

    it('rewrites the deliveries of a message announced before its chat moved, on an edit that names the lid', async () => {
      const before = `false_${CHAT}_3EB1`;
      await storeRow(before);
      await openDelivery(before, 'pending');
      await keepFailedCopy(before);

      projector.applyMessageEditQueued(sessionId, {
        messageId: `false_${MOVED_TO}_3EB1`,
        chatId: MOVED_TO,
        from: CHAT,
        to: '628222@c.us',
        body: 'edited text',
        fromMe: false,
      } as never);
      await waitUntil(async () => (await keptCopy(before))?.body === 'edited text', 5_000);

      expect((await delivered(before))?.payload).toMatchObject({ body: 'edited text', edited: true });
      expect(await keptCopy(before)).toMatchObject({ body: 'edited text', edited: true });
    });

    it('rewrites a delivery handed to the queue and the copy a failed delivery keeps, on an edit through the API', async () => {
      await storeRow('M-8');
      await openDelivery('M-8', 'queued');
      await keepFailedCopy('M-8');

      await restEdit('M-8');

      expect(await delivered('M-8')).toMatchObject({ state: 'queued', payload: { body: 'edited text', edited: true } });
      expect(await keptCopy('M-8')).toMatchObject({ body: 'edited text', edited: true });
      await redrive.redrive({ sessionId });
      expect(postedBodies()).toEqual([expect.objectContaining({ body: 'edited text' })]);
    });

    describe("whose webhook's filters the edited text no longer passes", () => {
      beforeEach(async () => {
        await ds.getRepository(Webhook).update(webhook.id, {
          filters: { conditions: [{ field: 'body', operator: 'contains', value: 'first' }] },
        });
      });

      it.each([
        ['from the engine', (id: string) => (engineEdit(id), until(async () => (await bodyOf(id)) === 'edited text'))],
        ['through the API', restEdit],
      ] as const)(
        'closes its pending delivery and drops the copy a failed delivery keeps, on an edit %s',
        async (_label, edit) => {
          await storeRow('M-21');
          await openDelivery('M-21', 'pending');
          await keepFailedCopy('M-21');

          await edit('M-21');
          await until(async () => (await delivered('M-21'))?.state === 'dispatched');

          expect(await delivered('M-21')).toMatchObject({ state: 'dispatched', payload: null });
          expect(await keptCopy('M-21')).toBeNull();
          await sweep();
          await redrive.redrive({ sessionId });
          expect(postedBodies()).toEqual([]);
        },
      );

      it('closes a delivery handed to the queue', async () => {
        await storeRow('M-22');
        await openDelivery('M-22', 'queued');

        await restEdit('M-22');

        expect(await delivered('M-22')).toMatchObject({ state: 'dispatched', payload: null });
      });

      it('still rewrites the copies of a webhook whose filters the edited text passes', async () => {
        await ds.getRepository(Webhook).update(webhook.id, {
          filters: { conditions: [{ field: 'body', operator: 'contains', value: 'text' }] },
        });
        await storeRow('M-23');
        await openDelivery('M-23', 'pending');

        await restEdit('M-23');

        expect(await delivered('M-23')).toMatchObject({ state: 'pending', payload: { body: 'edited text' } });
      });
    });

    it('rewrites the delivery of a message a handler filed under another chat, which carries the filed chat', async () => {
      await storeRow('M-9', OTHER_CHAT);
      await ds
        .getRepository(Message)
        .update(
          { sessionId, waMessageId: 'M-9' },
          { engineRef: { chatId: CHAT, direction: MessageDirection.INCOMING, author: null } },
        );
      await openDelivery('M-9', 'pending', OTHER_CHAT);

      await restEdit('M-9');

      expect(await bodyOf('M-9')).toBe('edited text');
      expect((await delivered('M-9'))?.payload).toMatchObject({ chatId: OTHER_CHAT, body: 'edited text' });
    });

    it("leaves a delivery carrying another chat's message under the same id as it was", async () => {
      await storeRow('M-10');
      await openDelivery('M-10', 'pending', OTHER_CHAT);

      await restEdit('M-10');

      expect(await bodyOf('M-10')).toBe('edited text');
      expect((await delivered('M-10'))?.payload).toMatchObject({ body: 'first text' });
    });

    it('leaves the delivery alone when the edit repeats the stored text', async () => {
      await storeRow('M-11');
      await openDelivery('M-11', 'pending');

      await projector.recordOutboundMessageEdit(sessionId, 'M-11', 'first text', {
        kind: 'edit',
        chatId: CHAT,
        fromMe: false,
      });

      expect((await delivered('M-11'))?.payload).not.toHaveProperty('edited');
    });
  });

  describe('a change that reaches a message while its delivery waits to retry', () => {
    const changes = {
      'an engine revoke': engineRevoke,
      'a delete through the API': apiDelete,
      'an edit': (id: string) =>
        projector.recordOutboundMessageEdit(sessionId, id, 'edited text', {
          kind: 'edit',
          chatId: CHAT,
          fromMe: false,
        }),
    } as const;
    const expectations = {
      'an engine revoke': { retries: [], failureRows: 0, redriven: [] },
      'a delete through the API': { retries: ['', ''], failureRows: 1, redriven: [''] },
      'an edit': { retries: ['edited text', 'edited text'], failureRows: 1, redriven: ['edited text'] },
    } as const;

    it.each(Object.keys(changes) as Array<keyof typeof changes>)(
      'sends the later attempts and the redrive as %s left it',
      async change => {
        await ds.getRepository(Webhook).update(webhook.id, { retryCount: 3 });
        await storeRow('M-12');
        mockFetch.mockResolvedValue(new Response('down', { status: 500 }));
        let endBackoff: (() => void) | undefined;
        (sleep as unknown as jest.Mock).mockImplementationOnce(() => new Promise<void>(r => (endBackoff = r)));

        const dispatched = webhookService.dispatch(sessionId, 'message.received', payloadOf('M-12'));
        for (let turn = 0; turn < 200 && !endBackoff; turn++) await new Promise(r => setImmediate(r));
        await changes[change]('M-12');
        endBackoff!();
        await dispatched;

        const bodies = (): unknown[] => postedBodies().map(data => (data as { body: string }).body);
        expect(bodies()).toEqual(['first text', ...expectations[change].retries]);
        expect(await ds.getRepository(WebhookDeliveryFailure).count()).toBe(expectations[change].failureRows);

        mockFetch.mockReset();
        mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));
        await redrive.redrive({ sessionId });
        expect(bodies()).toEqual(expectations[change].redriven);
      },
    );
  });

  // An own send in a chat with disappearing messages is not stored while STORE_EPHEMERAL_MESSAGES=false, and its
  // message.sent delivery is still made: the edit has no row to write, and only the copies to carry.
  describe('an edit of an own send the gateway does not store', () => {
    const ephemeralSend = {
      id: 'M-16',
      chatId: CHAT,
      from: '628222@c.us',
      to: CHAT,
      fromMe: true,
      type: 'text',
      body: 'first text',
      timestamp: 1_700_000_000,
      ephemeralDuration: 86_400,
    };
    const edits = {
      'from the engine': () =>
        projector.applyMessageEditQueued(sessionId, {
          messageId: 'M-16',
          chatId: CHAT,
          body: 'edited text',
          fromMe: true,
        } as never),
      'through the API': () =>
        projector.recordOutboundMessageEdit(sessionId, 'M-16', 'edited text', {
          kind: 'edit',
          chatId: CHAT,
          fromMe: true,
        }),
    } as const;
    const bodies = (): unknown[] => postedBodies().map(data => (data as { body: string }).body);
    const settle = async (until: () => boolean): Promise<void> => {
      for (let turn = 0; turn < 200 && !until(); turn++) await new Promise(r => setImmediate(r));
    };
    let previous: string | undefined;

    beforeEach(async () => {
      previous = process.env.STORE_EPHEMERAL_MESSAGES;
      process.env.STORE_EPHEMERAL_MESSAGES = 'false';
      await ds.getRepository(Webhook).update(webhook.id, { events: ['message.sent'], retryCount: 2 });
      mockFetch.mockResolvedValue(new Response('down', { status: 500 }));
    });
    afterEach(() => {
      if (previous === undefined) delete process.env.STORE_EPHEMERAL_MESSAGES;
      else process.env.STORE_EPHEMERAL_MESSAGES = previous;
    });

    it.each(Object.keys(edits) as Array<keyof typeof edits>)(
      'reaches the retry of its delivery when it comes %s',
      async edit => {
        let endBackoff: (() => void) | undefined;
        (sleep as unknown as jest.Mock).mockImplementationOnce(() => new Promise<void>(r => (endBackoff = r)));

        projector.handleOwnSendEcho(sessionId, engine, ephemeralSend as never);
        await settle(() => endBackoff !== undefined);
        await edits[edit]();
        await settle(() => false);
        endBackoff!();
        await settle(() => mockFetch.mock.calls.length >= 2);
        await settle(() => false);

        expect(await ds.getRepository(Message).count()).toBe(0);
        expect(bodies()).toEqual(['first text', 'edited text']);
      },
    );

    it('reaches the copy its failed delivery keeps, which a redrive then sends', async () => {
      await ds.getRepository(Webhook).update(webhook.id, { retryCount: 1 });

      projector.handleOwnSendEcho(sessionId, engine, ephemeralSend as never);
      await settle(() => false);
      await settle(() => false);
      expect(await ds.getRepository(WebhookDeliveryFailure).count()).toBe(1);
      await edits['through the API']();

      mockFetch.mockReset();
      mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));
      await redrive.redrive({ sessionId });
      expect(bodies()).toEqual(['edited text']);
    });

    describe('that a message:sent handler filed under another chat', () => {
      const FILED = '628444@c.us';
      beforeEach(() => {
        hookManager.register('mover', 'message:sent', (ctx: { data: unknown }) =>
          Promise.resolve({
            continue: true,
            data: { ...(ctx.data as Record<string, unknown>), chatId: FILED, to: FILED },
          }),
        );
      });
      const outboxRow = (): Promise<WebhookOutboxEvent | null> =>
        ds.getRepository(WebhookOutboxEvent).findOne({ where: { sessionId } });

      it.each(Object.keys(edits) as Array<keyof typeof edits>)(
        'reaches the retry of its delivery when it comes %s, naming the chat the engine sent it in',
        async edit => {
          let endBackoff: (() => void) | undefined;
          (sleep as unknown as jest.Mock).mockImplementationOnce(() => new Promise<void>(r => (endBackoff = r)));

          projector.handleOwnSendEcho(sessionId, engine, ephemeralSend as never);
          await settle(() => endBackoff !== undefined);
          await edits[edit]();
          await settle(() => false);
          endBackoff!();
          await settle(() => mockFetch.mock.calls.length >= 2);
          await settle(() => false);

          expect(await ds.getRepository(Message).count()).toBe(0);
          expect(postedBodies()).toEqual([
            expect.objectContaining({ chatId: FILED, body: 'first text' }),
            expect.objectContaining({ chatId: FILED, body: 'edited text' }),
          ]);
        },
      );

      it('is withdrawn by a revoke from the phone, from its pending delivery and the copy its failed delivery keeps', async () => {
        await ds.getRepository(Webhook).update(webhook.id, { retryCount: 1 });
        projector.handleOwnSendEcho(sessionId, engine, ephemeralSend as never);
        await settle(() => false);
        await settle(() => false);
        expect(await ds.getRepository(WebhookDeliveryFailure).count()).toBe(1);

        await projector.recordRevoke(sessionId, 'M-16', { kind: 'revoke', chatId: CHAT, fromMe: true }, true);

        mockFetch.mockReset();
        mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));
        await redrive.redrive({ sessionId });
        expect(bodies()).toEqual([]);
      });

      it('leaves its copies alone for a change naming the chat the handler chose', async () => {
        let endBackoff: (() => void) | undefined;
        (sleep as unknown as jest.Mock).mockImplementationOnce(() => new Promise<void>(r => (endBackoff = r)));
        projector.handleOwnSendEcho(sessionId, engine, ephemeralSend as never);
        await settle(() => endBackoff !== undefined);

        await projector.recordOutboundMessageEdit(sessionId, 'M-16', 'edited text', {
          kind: 'edit',
          chatId: FILED,
          fromMe: true,
        });

        expect((await outboxRow())?.payload).toMatchObject({ chatId: FILED, body: 'first text' });
        endBackoff!();
        await settle(() => mockFetch.mock.calls.length >= 2);
      });
    });

    it("leaves the copies of another chat's message under the id alone", async () => {
      await openDelivery('M-17', 'pending', OTHER_CHAT);

      await projector.recordOutboundMessageEdit(sessionId, 'M-17', 'edited text', {
        kind: 'edit',
        chatId: CHAT,
        fromMe: false,
      });

      expect((await delivered('M-17'))?.payload).toMatchObject({ body: 'first text' });
    });
  });

  describe('a revoke the database stops answering after, once the row is cleared', () => {
    // Every statement fails from the moment the revoke's UPDATE of the message lands until the test lifts it.
    let down = false;
    beforeEach(() => {
      down = false;
      // eslint-disable-next-line @typescript-eslint/unbound-method -- applied below with the runner as `this`
      const realQuery = BetterSqlite3QueryRunner.prototype.query;
      jest.spyOn(BetterSqlite3QueryRunner.prototype, 'query').mockImplementation(function (
        this: BetterSqlite3QueryRunner,
        ...args: Parameters<BetterSqlite3QueryRunner['query']>
      ) {
        if (down) return Promise.reject(Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }));
        const result = realQuery.apply(this, args);
        if (/^\s*UPDATE\s+"messages"/i.test(String(args[0]))) down = true;
        return result;
      } as never);
    });

    it.each([
      ['engine revoke', engineRevoke, { state: 'dispatched', payload: null }],
      ['delete through the API', apiDelete, { state: 'pending', payload: { body: '', type: 'revoked' } }],
    ] as const)('has withdrawn the pending delivery first (%s)', async (_label, change, expected) => {
      await storeRow('M-6');
      await openDelivery('M-6', 'pending');

      await change('M-6');
      down = false;

      expect(await ds.getRepository(Message).findOneByOrFail({ waMessageId: 'M-6' })).toMatchObject({
        type: 'revoked',
      });
      expect(await delivered('M-6')).toMatchObject(expected);
      await sweep();
      expect(postedBodies()).not.toContainEqual(expect.objectContaining({ body: 'first text' }));
    });
  });

  // A change kept while the database refuses its write holds the message's deliveries on this node: one made meanwhile
  // waits from its first attempt, and is withdrawn once the change lands.
  describe('a delivery made while a change of its message is kept', () => {
    let refuse: { insert: boolean; update: boolean; outbox: boolean };
    // Every delivery started, each settling once its last attempt is over, and what waits for one of an event to start.
    let deliveries: Array<Promise<unknown>>;
    let waiting: Array<{ event: string; started: (delivery: { settled: Promise<unknown> }) => void }>;
    beforeEach(() => {
      refuse = { insert: false, update: false, outbox: false };
      deliveries = [];
      waiting = [];
      // eslint-disable-next-line @typescript-eslint/unbound-method -- applied below with the runner as `this`
      const realQuery = BetterSqlite3QueryRunner.prototype.query;
      jest.spyOn(BetterSqlite3QueryRunner.prototype, 'query').mockImplementation(function (
        this: BetterSqlite3QueryRunner,
        ...args: Parameters<BetterSqlite3QueryRunner['query']>
      ) {
        const sql = String(args[0]);
        if (
          (refuse.insert && /^\s*INSERT INTO "messages"/i.test(sql)) ||
          (refuse.update && /^\s*UPDATE "messages"/i.test(sql)) ||
          (refuse.outbox && /^\s*INSERT INTO "webhook_outbox_events"/i.test(sql))
        ) {
          return Promise.reject(Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }));
        }
        return realQuery.apply(this, args);
      } as never);
      for (const name of ['dispatch', 'dispatchPreparedDeliveries'] as const) {
        const real = webhookService[name].bind(webhookService) as (...args: unknown[]) => Promise<unknown>;
        jest.spyOn(webhookService, name).mockImplementation(((...args: unknown[]) => {
          const settled = real(...args);
          deliveries.push(settled);
          const event = name === 'dispatch' ? args[1] : (args[0] as Array<{ event: string }>)[0]?.event;
          for (const waiter of waiting.filter(w => w.event === event)) waiter.started({ settled });
          waiting = waiting.filter(w => w.event !== event);
          return settled;
        }) as never);
      }
    });
    /** The next delivery of `event` to start. */
    const nextDelivery = (event: string): Promise<{ settled: Promise<unknown> }> =>
      new Promise(started => waiting.push({ event, started }));

    it('withdraws an edit event made while a delete through the API is kept, sending none of it', async () => {
      await ds.getRepository(Webhook).update(webhook.id, { events: ['message.received', 'message.edited'] });
      await storeRow('E-1');
      refuse.update = true;
      await apiDelete('E-1');
      refuse.update = false;
      const hold = holdNextWait();
      const edit = nextDelivery('message.edited');

      // The sender edits the message, which was deleted for this account only: its row still holds the text.
      projector.applyMessageEditQueued(sessionId, {
        messageId: 'E-1',
        chatId: CHAT,
        body: 'edited secret',
        fromMe: false,
      } as never);
      // Held, it waits before its first attempt; else it goes out and settles.
      await Promise.race([hold.reached, (await edit).settled]);
      expect(bodies()).toEqual([]);
      await projector.retryParkedChanges();
      hold.release();
      await Promise.all(deliveries);

      expect(await ds.getRepository(Message).findOneByOrFail({ waMessageId: 'E-1' })).toMatchObject({
        type: 'revoked',
      });
      expect(bodies()).not.toContain('edited secret');
    });

    it('withdraws the delivery of a message fired again while its revoke is kept, sending it no more', async () => {
      // The message arrives while neither its row nor its outbox row can be written; its one attempt fails at the
      // receiver, and leaves no outbox row under its key.
      mockFetch.mockResolvedValueOnce(new Response('down', { status: 500 }));
      refuse.insert = true;
      refuse.outbox = true;
      await projector.handleInboundMessage(sessionId, engine, payloadOf('M-1') as unknown as IncomingMessage)?.settled;
      await Promise.all(deliveries);
      refuse.outbox = false;
      // The sender deletes it for everyone: its row is kept, so the revoke is kept too.
      await engineRevoke('M-1');
      refuse.insert = false;
      const hold = holdNextWait();
      const refired = nextDelivery('message.received');

      // The engine delivers the message again, and the database takes its row this time.
      void projector.handleInboundMessage(sessionId, engine, payloadOf('M-1') as unknown as IncomingMessage);
      await Promise.race([hold.reached, (await refired).settled]);
      expect(bodies()).toEqual(['first text']);
      await projector.retryParkedChanges();
      hold.release();
      await Promise.all(deliveries);

      expect(await ds.getRepository(Message).findOneByOrFail({ waMessageId: 'M-1' })).toMatchObject({
        type: 'revoked',
      });
      expect(bodies()).toEqual(['first text']);
    });
  });

  // message.sent leaves through the deliveries its row was committed with, and an ack through a dispatch of its own:
  // what a receiver sees is the order of the two requests.
  it('posts the ack of an own message that came while its hooks ran after its message.sent', async () => {
    await ds.getRepository(Webhook).update(webhook.id, { events: ['message.sent', 'message.ack'] });
    let endHooks: (() => void) | undefined;
    hookManager.register('slow', 'message:sent', async (ctx: { data: unknown }) => {
      await new Promise<void>(r => (endHooks = r));
      return { continue: true, data: ctx.data };
    });
    const posted = (): Array<{ event: string; timestamp: string }> =>
      mockFetch.mock.calls.map(
        ([, init]) => JSON.parse((init as { body: string }).body) as { event: string; timestamp: string },
      );
    const settle = async (until: () => boolean): Promise<void> => {
      for (let turn = 0; turn < 200 && !until(); turn++) await new Promise(r => setImmediate(r));
    };

    projector.handleOwnSendEcho(sessionId, engine, {
      id: 'M-40',
      chatId: CHAT,
      from: '628222@c.us',
      to: CHAT,
      fromMe: true,
      type: 'text',
      body: 'first text',
      timestamp: 1_700_000_000,
    } as never);
    await settle(() => endHooks !== undefined);
    projector.handleMessageAck(sessionId, engine, 'M-40', 'delivered', CHAT);
    await settle(() => false);
    expect(posted()).toEqual([]);

    endHooks!();
    await settle(() => mockFetch.mock.calls.length >= 2);
    await settle(() => false);
    expect(posted().map(body => body.event)).toEqual(['message.sent', 'message.ack']);
    expect(posted()[1].timestamp >= posted()[0].timestamp).toBe(true);
    expect(await ds.getRepository(Message).findOneByOrFail({ waMessageId: 'M-40' })).toMatchObject({
      status: 'delivered',
    });
    // The ack found no row when it came, and its one later try would outlive this database.
    projector.onModuleDestroy();
  });

  // The commit of a message a hook sent runs inside that hook, where the ack's own hook would count as re-entrant.
  it('runs the message:ack hook of a message a message:ack hook sent, for an ack that waited for it', async () => {
    const acked: string[] = [];
    let endAck: (() => void) | undefined;
    let endSent: (() => void) | undefined;
    hookManager.register('sender', 'message:ack', async (ctx: { data: unknown }) => {
      const { messageId } = ctx.data as { messageId: string };
      acked.push(messageId);
      if (messageId === 'M-41') {
        projector.handleOwnSendEcho(sessionId, engine, {
          id: 'M-42',
          chatId: CHAT,
          from: '628222@c.us',
          to: CHAT,
          fromMe: true,
          type: 'text',
          body: 'sent by the hook',
          timestamp: 1_700_000_000,
        } as never);
        await new Promise<void>(r => (endAck = r));
      }
      return { continue: true };
    });
    hookManager.register('slow', 'message:sent', async (ctx: { data: unknown }) => {
      await new Promise<void>(r => (endSent = r));
      return { continue: true, data: ctx.data };
    });
    const settle = async (until: () => boolean): Promise<void> => {
      for (let turn = 0; turn < 200 && !until(); turn++) await new Promise(r => setImmediate(r));
    };

    projector.handleMessageAck(sessionId, engine, 'M-41', 'delivered');
    await settle(() => endSent !== undefined);
    projector.handleMessageAck(sessionId, engine, 'M-42', 'delivered');
    await settle(() => false);
    expect(acked).toEqual(['M-41']);

    endSent!();
    await settle(() => acked.length > 1);
    expect(acked).toEqual(['M-41', 'M-42']);
    endAck!();
    // Neither ack found a row when it came, and the later try of each would outlive this database.
    projector.onModuleDestroy();
  });

  // Note-to-Self: a message the account sends itself is announced as message.received and message.sent, under one key.
  describe('the two deliveries of a Note-to-Self message whose outbox rows could not be written', () => {
    beforeEach(() => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- applied below with the runner as `this`
      const realQuery = BetterSqlite3QueryRunner.prototype.query;
      jest.spyOn(BetterSqlite3QueryRunner.prototype, 'query').mockImplementation(function (
        this: BetterSqlite3QueryRunner,
        ...args: Parameters<BetterSqlite3QueryRunner['query']>
      ) {
        if (/^\s*INSERT INTO "webhook_outbox_events"/i.test(String(args[0]))) {
          return Promise.reject(Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }));
        }
        return realQuery.apply(this, args);
      } as never);
    });

    it('each keep a copy of their own, which a revoke withdraws: neither retry sends the text', async () => {
      await ds
        .getRepository(Webhook)
        .update(webhook.id, { events: ['message.received', 'message.sent'], retryCount: 2 });
      // Both first attempts fail at the receiver, and each waits to retry.
      mockFetch
        .mockResolvedValueOnce(new Response('down', { status: 500 }))
        .mockResolvedValueOnce(new Response('down', { status: 500 }));
      const backoffs = [holdNextWait(), holdNextWait()];
      const note = { id: 'N-1', chatId: CHAT, from: CHAT, to: CHAT, fromMe: true, type: 'text', body: 'note' };
      const deliveries = [
        webhookService.dispatch(sessionId, 'message.received', note),
        webhookService.dispatch(sessionId, 'message.sent', note),
      ];
      await Promise.all(backoffs.map(backoff => backoff.reached));
      expect(bodies()).toEqual(['note', 'note']);

      // The account deletes it for everyone.
      await projector.recordRevoke(sessionId, 'N-1', { kind: 'revoke', chatId: CHAT, fromMe: true }, true);
      for (const backoff of backoffs) backoff.release();
      await Promise.all(deliveries);

      expect(bodies()).toEqual(['note', 'note']);
    });

    it('keep the copy of message.sent once message.received lands, so a revoke still withdraws it', async () => {
      await ds
        .getRepository(Webhook)
        .update(webhook.id, { events: ['message.received', 'message.sent'], retryCount: 2 });
      // message.received is answered at once; the first attempt of message.sent fails, and it waits to retry.
      let sentRefused = false;
      mockFetch.mockImplementation((_url: unknown, init: { body: string }) => {
        const refuse = (JSON.parse(init.body) as { event: string }).event === 'message.sent' && !sentRefused;
        sentRefused ||= refuse;
        return Promise.resolve(new Response(refuse ? 'down' : 'ok', { status: refuse ? 500 : 200 }));
      });
      const backoff = holdNextWait();
      const note = { id: 'N-2', chatId: CHAT, from: CHAT, to: CHAT, fromMe: true, type: 'text', body: 'note' };
      const received = webhookService.dispatch(sessionId, 'message.received', note);
      const sent = webhookService.dispatch(sessionId, 'message.sent', note);
      await Promise.all([received, backoff.reached]);
      expect(bodies()).toEqual(['note', 'note']);

      await projector.recordRevoke(sessionId, 'N-2', { kind: 'revoke', chatId: CHAT, fromMe: true }, true);
      backoff.release();
      await sent;

      expect(bodies()).toEqual(['note', 'note']);
    });
  });

  // A change reads the row under the id to judge it, then writes. A row stored under the id after the last such read is
  // another chat's or the message's own: only the second may take the change.
  describe('a row stored under the id after the read that judged a change found none', () => {
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 50; turn++) await new Promise(r => setImmediate(r));
    };
    const changes = {
      'an engine revoke': (id: string) => engineRevoke(id),
      'a delete through the API': (id: string) => apiDelete(id),
      'an edit from the engine': async (id: string) => {
        projector.applyMessageEditQueued(sessionId, {
          messageId: id,
          chatId: CHAT,
          body: 'edited text',
          fromMe: false,
        } as never);
        await settle();
      },
      'an edit through the API': (id: string) =>
        projector.recordOutboundMessageEdit(sessionId, id, 'edited text', {
          kind: 'edit',
          chatId: CHAT,
          fromMe: false,
        }),
      'a reaction': async (id: string) => {
        projector.applyReactionQueued(sessionId, {
          messageId: id,
          chatId: CHAT,
          senderId: CHAT,
          reaction: 'x',
        });
        await settle();
      },
    } as const;
    const unchanged = { type: 'text', body: 'first text', metadata: null };
    const changed = {
      'an engine revoke': { type: 'revoked', body: '' },
      'a delete through the API': { type: 'revoked', body: '' },
      'an edit from the engine': { body: 'edited text', metadata: { edited: true } },
      'an edit through the API': { body: 'edited text', metadata: { edited: true } },
      'a reaction': { metadata: { reactions: { [CHAT]: 'x' } } },
    } as const;
    /** Store `chatId`'s message under the id right after the last read that judges the change (a revoke reads twice). */
    const storedAfterTheJudgingRead = (id: string, chatId: string, reads: number): void => {
      const repository = ds.getRepository(Message);
      const findOne = repository.findOne.bind(repository);
      let judged = 0;
      jest.spyOn(repository, 'findOne').mockImplementation(async options => {
        const row = await findOne(options);
        const select = (options as { select?: Record<string, unknown> }).select;
        if (select?.engineRef && ++judged === reads) await storeRow(id, chatId);
        return row;
      });
    };
    const readsOf = (change: string): number => (change.includes('revoke') || change.includes('delete') ? 2 : 1);
    const rowOf = (id: string): Promise<Message> =>
      ds.getRepository(Message).findOneByOrFail({ sessionId, waMessageId: id });

    it.each(Object.keys(changes) as Array<keyof typeof changes>)(
      "never lands on another chat's message (%s)",
      async change => {
        storedAfterTheJudgingRead('M-13', OTHER_CHAT, readsOf(change));

        await changes[change]('M-13');

        expect(await rowOf('M-13')).toMatchObject({ chatId: OTHER_CHAT, ...unchanged });
      },
    );

    it.each(Object.keys(changes) as Array<keyof typeof changes>)(
      "still lands on the message's own row (%s)",
      async change => {
        storedAfterTheJudgingRead('M-19', CHAT, readsOf(change));

        await changes[change]('M-19');

        expect(await rowOf('M-19')).toMatchObject({ chatId: CHAT, ...changed[change] });
      },
    );

    it.each([
      ['a deletion', 2, { type: 'revoked', body: '' }],
      ['an edit', 1, { body: 'edited text' }],
    ] as const)('lands on a channel post whoever made it (%s)', async (change, reads, expected) => {
      const channel = '120363000000000002@newsletter';
      storedAfterTheJudgingRead('M-21', channel, reads);

      if (change === 'a deletion') {
        await projector.recordRevoke(sessionId, 'M-21', { kind: 'revoke', chatId: channel, fromMe: true }, true);
      } else {
        projector.applyMessageEditQueued(sessionId, {
          messageId: 'M-21',
          chatId: channel,
          body: 'edited text',
          fromMe: true,
        } as never);
        await settle();
      }

      expect(await rowOf('M-21')).toMatchObject({ direction: MessageDirection.INCOMING, ...expected });
    });

    // An API send stores its row before the engine sends and gives it the message id after: a change of the send that
    // arrives in between finds no row, and the row it then names is the send's own.
    it.each([
      [
        'a revoke from the phone',
        () => projector.recordRevoke(sessionId, 'M-20', { kind: 'revoke', chatId: CHAT, fromMe: true }, true),
        { type: 'revoked', body: '' },
      ],
      [
        'an edit through the API',
        () =>
          projector.recordOutboundMessageEdit(sessionId, 'M-20', 'edited text', {
            kind: 'edit',
            chatId: CHAT,
            fromMe: true,
          }),
        { body: 'edited text' },
      ],
    ] as const)(
      'lands on an API send whose id the send path stores after the read (%s)',
      async (_label, change, expected) => {
        const repository = ds.getRepository(Message);
        const { identifiers } = await repository.insert({
          sessionId,
          waMessageId: null as unknown as string,
          chatId: CHAT,
          from: '628222@c.us',
          to: CHAT,
          body: 'first text',
          type: 'text',
          direction: MessageDirection.OUTGOING,
          timestamp: 1_700_000_000,
        });
        const findOne = repository.findOne.bind(repository);
        jest.spyOn(repository, 'findOne').mockImplementationOnce(async options => {
          const row = await findOne(options);
          await repository.update({ id: identifiers[0].id as string }, { waMessageId: 'M-20' });
          return row;
        });

        await change();

        expect(await rowOf('M-20')).toMatchObject({ direction: MessageDirection.OUTGOING, ...expected });
      },
    );

    describe('stored under another spelling of the chat or author the change names', () => {
      /** Store a message under `id` right after the last read that judges the change. */
      const storedAs = (
        id: string,
        row: Partial<Pick<Message, 'chatId' | 'from' | 'to' | 'direction' | 'author'>>,
        reads: number,
      ): void => {
        const repository = ds.getRepository(Message);
        const findOne = repository.findOne.bind(repository);
        let judged = 0;
        jest.spyOn(repository, 'findOne').mockImplementation(async options => {
          const found = await findOne(options);
          const select = (options as { select?: Record<string, unknown> }).select;
          if (select?.engineRef && ++judged === reads) {
            await repository.insert({
              sessionId,
              waMessageId: id,
              chatId: CHAT,
              from: CHAT,
              to: '628222@c.us',
              body: 'first text',
              type: 'text',
              direction: MessageDirection.INCOMING,
              timestamp: 1_700_000_000,
              ...row,
            });
          }
          return found;
        });
      };
      const revoke = (id: string, source: Omit<MutationSource, 'kind'>) =>
        projector.recordRevoke(sessionId, id, { kind: 'revoke', ...source }, true);
      const edit = async (id: string, message: Record<string, unknown>): Promise<void> => {
        projector.applyMessageEditQueued(sessionId, { messageId: id, body: 'edited text', ...message } as never);
        await settle();
      };
      const react = async (id: string, chatId: string, senderId: string): Promise<void> => {
        projector.applyReactionQueued(sessionId, { messageId: id, chatId, senderId, reaction: 'x' });
        await settle();
      };
      const own = { direction: MessageDirection.OUTGOING, from: '628222@c.us', to: CHAT };
      const member = { chatId: GROUP, from: GROUP, author: MEMBER };

      it.each([
        ['a revoke from the phone', 'S-1', own, () => revoke('S-1', { chatId: LID, fromMe: true }), 2],
        ['an engine edit', 'S-2', own, () => edit('S-2', { chatId: LID, fromMe: true }), 1],
        ['a reaction', 'S-3', own, () => react('S-3', LID, LID), 1],
        [
          'an engine revoke',
          'S-4',
          { chatId: LID, from: LID },
          () => revoke('S-4', { chatId: CHAT, fromMe: false }),
          2,
        ],
        [
          'an edit naming the phone',
          'S-5',
          { chatId: LID, from: LID },
          () => edit('S-5', { chatId: CHAT, fromMe: false }),
          1,
        ],
        ['a reaction naming the phone', 'S-6', { chatId: LID, from: LID }, () => react('S-6', CHAT, CHAT), 1],
        [
          'a revoke naming @c.us',
          'S-7',
          { chatId: '628111@s.whatsapp.net', from: '628111@s.whatsapp.net' },
          () => revoke('S-7', { chatId: CHAT, fromMe: false }),
          2,
        ],
        [
          'an edit naming @c.us',
          'S-8',
          { chatId: '628111@s.whatsapp.net', from: '628111@s.whatsapp.net' },
          () => edit('S-8', { chatId: CHAT, fromMe: false }),
          1,
        ],
        [
          'a group edit whose author is named by lid',
          'S-9',
          member,
          () => edit('S-9', { chatId: GROUP, fromMe: false, author: MEMBER_LID }),
          1,
        ],
        [
          'a member revoke whose author is named by lid',
          'S-10',
          member,
          () => revoke('S-10', { chatId: GROUP, fromMe: false, author: MEMBER_LID, admin: false }),
          2,
        ],
      ] as const)(
        'lands on the message stored under its other spelling (%s)',
        async (label, id, row, change, reads) => {
          storedAs(id, row, reads);

          await change();

          const stored = await rowOf(id);
          if (label.includes('revoke')) expect(stored).toMatchObject({ type: 'revoked', body: '' });
          else if (label.includes('edit')) expect(stored).toMatchObject({ body: 'edited text' });
          else expect(stored.metadata).toMatchObject({ reactions: { [label.includes('phone') ? CHAT : LID]: 'x' } });
        },
      );

      describe('whose author the row stores as a lid while a member revoke names a phone', () => {
        beforeEach(async () => {
          // As the lid store holds them: the pairings the stub reports, and a lid looked up with no answer.
          await ds.getRepository(LidMapping).insert([
            { lid: '999555', phone: '628111', isReported: true },
            { lid: '999666', phone: '628333', isReported: true },
            { lid: '999888', phone: null, isReported: false },
          ]);
        });

        it.each(['111999@lid', '999888@lid', '111999@hosted.lid'])(
          'lands on the row whose author %s has no reported phone',
          async author => {
            storedAs('S-13', { ...member, author }, 2);

            await revoke('S-13', { chatId: GROUP, fromMe: false, author: MEMBER, admin: false });

            expect(await rowOf('S-13')).toMatchObject({ type: 'revoked', body: '' });
          },
        );

        it.each([
          ['marked unreported with a write of its own not stored', { unreported: ['999666'], revoking: [], held: [] }],
          ['revoked by a display lookup being written', { unreported: [], revoking: ['999666'], held: [] }],
          ['held against another phone not stored', { unreported: [], revoking: [], held: [['999666', '628444']] }],
          ['held against no phone', { unreported: [], revoking: [], held: [['999666', null]] }],
        ] as const)("lands on the row whose author's lid the lid store refuses, %s", async (_label, refused) => {
          vetoes = {
            unreported: [...refused.unreported],
            revoking: [...refused.revoking],
            held: refused.held.map(([lid, phone]) => [lid, phone]),
          };
          storedAs('S-15', { ...member, author: MEMBER_LID }, 2);

          await revoke('S-15', { chatId: GROUP, fromMe: false, author: '628444@c.us', admin: false });

          expect(await rowOf('S-15')).toMatchObject({ type: 'revoked', body: '' });
        });

        it("leaves the row whose author's lid the lid store holds against the phone it is reported for", async () => {
          vetoes = { unreported: ['999888'], revoking: ['999888'], held: [['999666', '628333']] };
          storedAs('S-16', { ...member, author: MEMBER_LID }, 2);

          await revoke('S-16', { chatId: GROUP, fromMe: false, author: '628444@c.us', admin: false });

          expect(await rowOf('S-16')).toMatchObject({ author: MEMBER_LID, ...unchanged });
        });

        it("leaves the row whose author's lid is reported for another phone", async () => {
          storedAs('S-14', { ...member, author: MEMBER_LID }, 2);

          await revoke('S-14', { chatId: GROUP, fromMe: false, author: '628444@c.us', admin: false });

          expect(await rowOf('S-14')).toMatchObject({ author: MEMBER_LID, ...unchanged });
        });

        describe('judged again once the conditioned write cleared no row', () => {
          const marks = (): Map<string, Set<string>> =>
            (projector as unknown as { markedEdited: Map<string, Set<string>> }).markedEdited;

          it.each([
            ['finds no row', undefined],
            ['finds a row the revoke is foreign to', { ...member, author: MEMBER_LID }],
          ] as const)('forgets the edited mark of the message when it %s', async (_label, row) => {
            marks().set(sessionId, new Set(['S-20']));
            if (row) storedAs('S-20', row, 2);

            await revoke('S-20', { chatId: GROUP, fromMe: false, author: '628444@c.us', admin: false });

            expect(marks().get(sessionId)?.has('S-20')).toBe(false);
            if (row) expect(await rowOf('S-20')).toMatchObject({ author: MEMBER_LID, ...unchanged });
          });

          it('keeps the revoke to try again when that read fails, and clears the row once it answers', async () => {
            // The row lands after the conditioned write, as the read that would judge it fails.
            const repository = ds.getRepository(Message);
            const findOne = repository.findOne.bind(repository);
            let judged = 0;
            jest.spyOn(repository, 'findOne').mockImplementation(async options => {
              const select = (options as { select?: Record<string, unknown> }).select;
              if (select?.engineRef && ++judged === 3) {
                await repository.insert({
                  sessionId,
                  waMessageId: 'S-21',
                  chatId: GROUP,
                  from: GROUP,
                  to: '628222@c.us',
                  author: MEMBER,
                  body: 'first text',
                  type: 'text',
                  direction: MessageDirection.INCOMING,
                  timestamp: 1_700_000_000,
                });
                throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
              }
              return findOne(options);
            });

            await revoke('S-21', { chatId: GROUP, fromMe: false, author: MEMBER, admin: false });
            expect(await rowOf('S-21')).toMatchObject({ type: 'text', body: 'first text' });

            await projector.retryParkedChanges();

            expect(await rowOf('S-21')).toMatchObject({ type: 'revoked', body: '' });
          });
        });

        describe('as a lid store judges it that forgot failed writes past its bound', () => {
          const prevMax = process.env.LID_MAPPING_CACHE_MAX;
          beforeEach(async () => {
            process.env.LID_MAPPING_CACHE_MAX = '1';
            lidStore = new LidMappingStoreService(ds.getRepository(LidMapping));
            await lidStore.reload();
          });
          afterEach(() => {
            lidStore?.onModuleDestroy();
            lidStore = undefined;
            if (prevMax === undefined) delete process.env.LID_MAPPING_CACHE_MAX;
            else process.env.LID_MAPPING_CACHE_MAX = prevMax;
          });

          /** Every report of these lids fails, as in a sync while the database is down; past the first, a mark goes. */
          const failReports = async (...reports: Array<[string, string]>): Promise<void> => {
            const upsert = jest
              .spyOn(ds.getRepository(LidMapping), 'upsert')
              .mockRejectedValue(new Error('connection lost'));
            for (const [lid, phone] of reports) await expect(lidStore!.remember(lid, phone)).resolves.toBe(false);
            upsert.mockRestore();
          };

          it('lands on the row whose lid answers no phone once the mark of its failed write went', async () => {
            await failReports(['999666', '628444'], ['999777', '628777']);
            expect(await lidStore!.findPhoneForLid(MEMBER_LID)).toBeNull();
            storedAs('S-17', { ...member, author: MEMBER_LID }, 2);

            await revoke('S-17', { chatId: GROUP, fromMe: false, author: '628444@c.us', admin: false });

            expect(await rowOf('S-17')).toMatchObject({ type: 'revoked', body: '' });
          });

          it("leaves the row whose lid is reported for another phone while another lid's mark went", async () => {
            await failReports(['999701', '628701'], ['999702', '628702']);
            expect(await lidStore!.findPhoneForLid(MEMBER_LID)).toBe('628333');
            storedAs('S-18', { ...member, author: MEMBER_LID }, 2);

            await revoke('S-18', { chatId: GROUP, fromMe: false, author: '628444@c.us', admin: false });

            expect(await rowOf('S-18')).toMatchObject({ author: MEMBER_LID, ...unchanged });
          });

          it('lands on the row whose lid has an unreported pairing to another phone, which vouches for none', async () => {
            await ds.getRepository(LidMapping).insert({ lid: '999601', phone: '628601', isReported: false });
            await lidStore!.reload();
            await failReports(['999701', '628701'], ['999702', '628702']);
            expect(await lidStore!.findPhoneForLid('999601@lid')).toBeNull();
            storedAs('S-19', { ...member, author: '999601@lid' }, 2);

            await revoke('S-19', { chatId: GROUP, fromMe: false, author: '628444@c.us', admin: false });

            expect(await rowOf('S-19')).toMatchObject({ type: 'revoked', body: '' });
          });
        });
      });

      it('lands a member revoke naming its author by a lid with no reported phone on the row that stores a phone', async () => {
        storedAs('S-12', member, 2);

        await revoke('S-12', { chatId: GROUP, fromMe: false, author: '111222@lid', admin: false });

        expect(await rowOf('S-12')).toMatchObject({ type: 'revoked', body: '' });
      });

      it.each([
        ['a group edit', () => edit('S-11', { chatId: GROUP, fromMe: false, author: MEMBER_LID })],
        ['a member revoke', () => revoke('S-11', { chatId: GROUP, fromMe: false, author: MEMBER_LID, admin: false })],
      ] as const)("leaves another member's message alone (%s)", async (label, change) => {
        storedAs('S-11', { ...member, author: '628444@c.us' }, label.includes('revoke') ? 2 : 1);

        await change();

        expect(await rowOf('S-11')).toMatchObject({ author: '628444@c.us', ...unchanged });
      });
    });
  });
});
