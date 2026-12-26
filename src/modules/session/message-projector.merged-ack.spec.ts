import { randomUUID } from 'crypto';
import { DataSource, type Repository } from 'typeorm';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { BaileysEvents, type BaileysEventsHost } from '../../engine/adapters/baileys-events';
import { createLogger } from '../../common/services/logger.service';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { EngineRegistry } from '../../engine/engine-registry.service';
import type { IncomingMessage, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { Session } from './entities/session.entity';
import { ACK_RECONCILE_DELAY_MS, MessageProjector } from './message-projector.service';
import type { EventsGateway } from '../events/events.gateway';
import type { WebhookService } from '../webhook/webhook.service';
import type { HookManager } from '../../core/hooks';
import type { StatusStoreService } from '../status-store/status-store.service';
import type { SessionLidResolver } from './session-lid-resolver.service';

// The waits below are deadlines, not counts of turns, and a PostgreSQL round trip on a busy runner can take seconds.
jest.setTimeout(60_000);

/**
 * Baileys' event buffer merges a 1:1 ack that lands within about 100 ms of a message's own upsert into that
 * upsert, as `status` (and `messageTimestamp`), and raises no messages.update for it. This runs the adapter's
 * upsert handler against the real projector and a real database (SQLite here, the postgres:16 service when
 * DATABASE_TYPE=postgres) to show that the stored status advances for the two kinds of message that can carry
 * one: the echo of an API send, and a message the phone typed while the gateway was down.
 */

const SESSION = 's1';
const CHAT = '6281111111111@s.whatsapp.net';
const SELF = '6280000000000@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';
const MEMBER = '111111111111111@lid';

type Pending = { promise: Promise<void>; release: () => void };
const gate = (): Pending => {
  let release!: () => void;
  const promise = new Promise<void>(resolve => (release = resolve));
  return { promise, release };
};
const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
};
/** Polls until `read` answers `expected` or the deadline passes; a PostgreSQL write takes real time to land. */
const eventually = async <T>(read: () => Promise<T>, expected: T): Promise<T> => {
  let last = await read();
  for (const start = Date.now(); last !== expected && Date.now() - start < 30_000;) {
    await pause(20);
    last = await read();
  }
  return last;
};

// Only what processing a plain text message reads from the library.
const libStub = {
  normalizeMessageContent: (content: unknown) => content,
  extractMessageContent: (content: unknown) => content,
  getContentType: (content: Record<string, unknown> | undefined) =>
    Object.keys(content ?? {}).find(k => k === 'conversation' || k.endsWith('Message')),
} as unknown as Awaited<ReturnType<BaileysEventsHost['loadLib']>>;

describe('an ack merged into a message upsert reaches the stored row', () => {
  let db: DataSource;
  let repo: Repository<Message>;
  let projector: MessageProjector;
  let events: BaileysEvents;
  let ownSends: Set<string>;
  let hookGate: Promise<void> | undefined;
  let storedReadGate: Promise<void> | undefined;
  let retries: Array<ReturnType<typeof setTimeout>>;
  let dispatch: jest.Mock;
  const engine = { tag: 'merged-ack' } as unknown as IWhatsAppEngine;

  beforeEach(async () => {
    // The projector retries an ack that found no row once, after ACK_RECONCILE_DELAY_MS. Kept so a test that
    // has ended cannot fire it into the database the next test has replaced.
    retries = [];
    const realSetTimeout = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation((fn: () => void, ms?: number) => {
      const timer = realSetTimeout(fn, ms);
      if (ms === ACK_RECONCILE_DELAY_MS) retries.push(timer);
      return timer;
    });
    db = new DataSource(
      process.env.DATABASE_TYPE === 'postgres'
        ? {
            type: 'postgres',
            host: process.env.DATABASE_HOST || 'localhost',
            port: Number(process.env.DATABASE_PORT || 5432),
            username: process.env.DATABASE_USERNAME || 'openwa',
            password: process.env.DATABASE_PASSWORD || 'openwa',
            database: process.env.DATABASE_NAME || 'openwa',
            schema: `merged_ack_${randomUUID().replace(/-/g, '')}`,
            entities: [Session, Message],
            synchronize: false,
          }
        : { type: 'better-sqlite3', database: ':memory:', entities: [Session, Message], synchronize: true },
    );
    await db.initialize();
    if (db.options.type === 'postgres') {
      await db.query(`CREATE SCHEMA "${db.options.schema}"`);
      await db.synchronize();
    }
    repo = db.getRepository(Message);
    hookGate = undefined;
    storedReadGate = undefined;
    ownSends = new Set();
    dispatch = jest.fn().mockResolvedValue(undefined);

    const engines = new EngineRegistry();
    engines.set(SESSION, engine);
    projector = new MessageProjector(
      repo,
      { update: jest.fn().mockResolvedValue({ affected: 1 }) } as unknown as Repository<Session>,
      engines,
      {
        emitMessage: jest.fn(),
        emitMessageSent: jest.fn(),
        emitMessageAck: jest.fn(),
      } as unknown as EventsGateway,
      { dispatch } as unknown as WebhookService,
      {
        // A slow hook chain holds the commit of a message, as a plugin on message:sent can.
        execute: jest.fn(async (_event: string, data: unknown) => {
          await hookGate;
          return { continue: true, data };
        }),
      } as unknown as HookManager,
      { ingest: jest.fn() } as unknown as StatusStoreService,
      { resolveSenderPhone: jest.fn().mockResolvedValue(null) } as unknown as SessionLidResolver,
    );

    const noop = (): void => undefined;
    const host: BaileysEventsHost = {
      getSocket: () => ({ updateMediaMessage: jest.fn() }) as unknown as WASocket,
      getSocketOrNull: () => null,
      logger: createLogger('MergedAckSpec'),
      loadLib: () => Promise.resolve(libStub),
      getFetchDispatcher: () => undefined,
      toNeutralJid: (jid: string) => jid,
      normalizedSelfJid: () => SELF,
      inboundLimiter: new ConcurrencyLimiter(2),
      recordKeyLidMappings: noop,
      recordMessage: noop,
      recordMessageEdit: noop,
      consumeOwnSend: id => (id ? ownSends.delete(id) : false),
      getStoredMessage: async () => {
        await storedReadGate;
        return null;
      },
      putStoredMessage: () => undefined,
      updateStoredMessage: () => undefined,
      removeStoredMessage: () => undefined,
      getOnMessage: () => (message, ticket) => projector.handleInboundMessage(SESSION, engine, message, ticket),
      getOnMessageCreate: () => (message, ticket) => projector.handleOwnSendEcho(SESSION, engine, message, ticket),
      getOnMessageRevoked: () => undefined,
      getOnMessageEdited: () => undefined,
      getOnMessageReaction: () => undefined,
      getOnMessageAck: () => (id, status, chatId) => projector.handleMessageAck(SESSION, engine, id, status, chatId),
      getOnMessageReceipt: () => undefined,
      getOnGroupEvent: () => undefined,
      getOnEventResponse: () => undefined,
      getOnPollVote: () => undefined,
      findContact: () => null,
      getOnCall: () => undefined,
      getOnPresenceUpdate: () => undefined,
      getOnCallOutcome: () => undefined,
      readGroupRoster: () => Promise.resolve([[MEMBER]]),
      // As the session wiring installs it: PostgreSQL only.
      getAdmitInbound: () => (projector.holdsInbound ? a => projector.admitInbound(SESSION, engine, a) : undefined),
    };
    events = new BaileysEvents(host);
  });

  afterEach(async () => {
    retries.forEach(timer => clearTimeout(timer));
    jest.restoreAllMocks();
    if (db.options.type === 'postgres') await db.query(`DROP SCHEMA IF EXISTS "${String(db.options.schema)}" CASCADE`);
    await db.destroy();
  });

  /** As the event buffer leaves an upsert after an ack was merged into it (Object.assign of the update). */
  const mergedUpsert = (id: string, fromMe: boolean, status: number): { messages: WAMessage[]; type: string } => ({
    type: 'append',
    messages: [
      {
        key: { id, remoteJid: CHAT, fromMe },
        message: { conversation: 'hi' },
        // The ack's own time replaces the message's.
        messageTimestamp: 1_700_000_100,
        status,
      },
    ],
  });

  const statusOf = async (id: string): Promise<MessageStatus | undefined> =>
    (await repo.findOne({ where: { sessionId: SESSION, waMessageId: id } }))?.status;

  /** The events dispatched to webhooks, in order. */
  const dispatched = (): string[] => (dispatch.mock.calls as Array<[string, string]>).map(c => c[1]);

  /** A message's own event and its acks, in the order they were dispatched to webhooks. */
  const sentAndAcks = (): string[] =>
    (dispatch.mock.calls as Array<[string, string, { status?: string }]>)
      .filter(c => c[1] === 'message.sent' || c[1] === 'message.ack')
      .map(c => (c[1] === 'message.ack' ? `ack ${String(c[2].status)}` : 'sent'));
  /** Polls until that many of them went out; a PostgreSQL write takes real time to land. */
  const announced = async (count: number): Promise<string[]> => {
    await eventually(() => Promise.resolve(sentAndAcks().length >= count), true);
    return sentAndAcks();
  };

  /** The row the REST send leaves once the engine accepted the message. */
  const sentRow = (id: string): Promise<Message> =>
    repo.save(
      repo.create({
        sessionId: SESSION,
        waMessageId: id,
        chatId: CHAT,
        from: 'me',
        to: CHAT,
        body: 'hi',
        type: 'text',
        direction: MessageDirection.OUTGOING,
        timestamp: 1_700_000_000,
        status: MessageStatus.SENT,
      }),
    );

  /** The neutral message the adapter hands the projector for its own send. */
  const echoOf = (id: string): IncomingMessage => ({
    id,
    chatId: CHAT,
    from: SELF,
    to: CHAT,
    body: 'hi',
    type: 'text',
    timestamp: 1_700_000_000,
    fromMe: true,
    isGroup: false,
    kind: 'individual',
  });

  it.each([
    [3, MessageStatus.DELIVERED],
    [4, MessageStatus.READ],
  ])('advances the row of an API send when status %i is merged into its echo', async (status, expected) => {
    await sentRow('API1');
    ownSends.add('API1');

    events.handleMessagesUpsert(mergedUpsert('API1', true, status));
    await settle();

    expect(await eventually(() => statusOf('API1'), expected)).toBe(expected);
  });

  it('advances an API send whose echo row is still waiting behind a slow hook when the ack arrives', async () => {
    const slow = gate();
    hookGate = slow.promise;
    ownSends.add('API2');
    // What emitOwnSendEcho hands the projector right after the send; its row is not written yet.
    projector.handleOwnSendEcho(SESSION, engine, echoOf('API2'));

    events.handleMessagesUpsert(mergedUpsert('API2', true, 3));
    await settle();
    expect(await statusOf('API2')).toBeUndefined();

    slow.release();
    await settle();

    expect(await eventually(() => statusOf('API2'), MessageStatus.DELIVERED)).toBe(MessageStatus.DELIVERED);
  });

  it('marks an API send failed when the server rejection is merged into its echo', async () => {
    await sentRow('API3');
    ownSends.add('API3');

    events.handleMessagesUpsert(mergedUpsert('API3', true, 0));
    await settle();

    expect(await eventually(() => statusOf('API3'), MessageStatus.FAILED)).toBe(MessageStatus.FAILED);
  });

  it('creates a message the phone typed offline and advances it, however long its processing takes', async () => {
    // Longer than the one retry the projector gives an ack that found no row.
    const slow = gate();
    storedReadGate = slow.promise;

    events.handleMessagesUpsert(mergedUpsert('PHONE1', true, 4));
    await pause(ACK_RECONCILE_DELAY_MS + 150);
    slow.release();
    await settle();

    expect(await eventually(() => statusOf('PHONE1'), MessageStatus.READ)).toBe(MessageStatus.READ);
  });

  it('creates a message the phone typed offline and advances it when its hook chain is slow', async () => {
    const slow = gate();
    hookGate = slow.promise;

    events.handleMessagesUpsert(mergedUpsert('PHONE2', true, 3));
    await pause(ACK_RECONCILE_DELAY_MS + 150);
    expect(await statusOf('PHONE2')).toBeUndefined();
    slow.release();
    await settle();

    expect(await eventually(() => statusOf('PHONE2'), MessageStatus.DELIVERED)).toBe(MessageStatus.DELIVERED);
  });

  // The ack of a message the phone sent can come on its own while the message is still being processed (its media
  // is fetched), for longer than the one retry the projector gives an ack that found no row.
  it.each([
    [3, MessageStatus.DELIVERED],
    [4, MessageStatus.READ],
  ])('advances a message the phone typed when status %i comes while it is processed', async (status, expected) => {
    const slow = gate();
    storedReadGate = slow.promise;

    events.handleMessagesUpsert(mergedUpsert('PHONE4', true, 2));
    await settle();
    events.handleMessagesUpdate([{ key: { id: 'PHONE4', remoteJid: CHAT, fromMe: true }, update: { status } }]);
    await pause(ACK_RECONCILE_DELAY_MS + 150);
    expect(await statusOf('PHONE4')).toBeUndefined();
    // Not told ahead of the message, which no one has heard of yet.
    expect(sentAndAcks()).toEqual([]);
    slow.release();
    await settle();

    expect(await eventually(() => statusOf('PHONE4'), expected)).toBe(expected);
    expect(await announced(2)).toEqual(['sent', `ack ${expected}`]);
  });

  // Baileys raises no ack for a group message: it is told from the members' receipts, which can come as early.
  it('advances a group message the phone typed when its members received it while it is processed', async () => {
    const slow = gate();
    storedReadGate = slow.promise;
    const key = { id: 'GROUP1', remoteJid: GROUP, fromMe: true };

    events.handleMessagesUpsert({
      type: 'append',
      messages: [{ key, message: { conversation: 'hi' }, messageTimestamp: 1_700_000_100, status: 2 }],
    });
    await settle();
    events.handleMessageReceiptUpdate([{ key, receipt: { userJid: MEMBER, receiptTimestamp: 1_700_000_101 } }]);
    await pause(ACK_RECONCILE_DELAY_MS + 150);
    expect(await statusOf('GROUP1')).toBeUndefined();
    expect(sentAndAcks()).toEqual([]);
    slow.release();
    await settle();

    expect(await eventually(() => statusOf('GROUP1'), MessageStatus.DELIVERED)).toBe(MessageStatus.DELIVERED);
    expect(await announced(2)).toEqual(['sent', 'ack delivered']);
  });

  // The buffer that merges a one-to-one ack into the upsert merges the members' receipts into it too.
  it('advances a group message the phone typed when the receipts of its members came merged into it', async () => {
    const slow = gate();
    storedReadGate = slow.promise;
    const key = { id: 'GROUP2', remoteJid: GROUP, fromMe: true };

    events.handleMessagesUpsert({
      type: 'append',
      messages: [
        {
          key,
          message: { conversation: 'hi' },
          messageTimestamp: 1_700_000_100,
          status: 2,
          userReceipt: [{ userJid: MEMBER, receiptTimestamp: 1_700_000_101 }],
        },
      ],
    });
    await pause(ACK_RECONCILE_DELAY_MS + 150);
    expect(await statusOf('GROUP2')).toBeUndefined();
    expect(sentAndAcks()).toEqual([]);
    slow.release();
    await settle();

    expect(await eventually(() => statusOf('GROUP2'), MessageStatus.DELIVERED)).toBe(MessageStatus.DELIVERED);
    expect(await announced(2)).toEqual(['sent', 'ack delivered']);
  });

  // Control: an ack that comes once the message was handed on finds it.
  it('advances a message the phone typed when its ack comes after it was processed', async () => {
    events.handleMessagesUpsert(mergedUpsert('PHONE5', true, 2));
    await settle();
    expect(await eventually(() => statusOf('PHONE5'), MessageStatus.SENT)).toBe(MessageStatus.SENT);
    events.handleMessagesUpdate([{ key: { id: 'PHONE5', remoteJid: CHAT, fromMe: true }, update: { status: 3 } }]);
    await settle();

    expect(await eventually(() => statusOf('PHONE5'), MessageStatus.DELIVERED)).toBe(MessageStatus.DELIVERED);
    expect(await announced(2)).toEqual(['sent', 'ack delivered']);
  });

  // Baileys keys a receipt that names no recipient as one of an own message, whoever sent the message it names.
  it.each([
    ['a message received from a contact', CHAT, true],
    ['a channel post', '120363000000000001@newsletter', true],
    ['a channel post that has no stored row', '120363000000000001@newsletter', false],
  ])('neither advances nor announces %s when a receipt names it', async (_what, chat, stored) => {
    if (stored) {
      await repo.save(
        repo.create({
          sessionId: SESSION,
          waMessageId: 'IN1',
          chatId: chat,
          from: chat,
          to: SELF,
          body: 'hi',
          type: 'text',
          direction: MessageDirection.INCOMING,
          timestamp: 1_700_000_000,
          status: MessageStatus.SENT,
        }),
      );
    }
    events.handleMessagesUpdate([{ key: { id: 'IN1', remoteJid: chat, fromMe: true }, update: { status: 4 } }]);
    await pause(ACK_RECONCILE_DELAY_MS + 150);

    expect(await statusOf('IN1')).toBe(stored ? MessageStatus.SENT : undefined);
    expect(dispatched()).toEqual([]);
  });

  it('neither advances nor announces a received message when a receipt names it while its hooks run', async () => {
    const slow = gate();
    hookGate = slow.promise;
    events.handleMessagesUpsert({ ...mergedUpsert('IN2', false, 2), type: 'notify' });
    await settle();
    events.handleMessagesUpdate([{ key: { id: 'IN2', remoteJid: CHAT, fromMe: true }, update: { status: 4 } }]);
    await settle();
    slow.release();

    expect(await eventually(() => statusOf('IN2').then(Boolean), true)).toBe(true);
    await pause(ACK_RECONCILE_DELAY_MS + 150);
    expect(await statusOf('IN2')).toBe(MessageStatus.SENT);
    expect(dispatched()).toEqual(['message.received']);
  });

  it('leaves a message the phone typed at sent when it carries no ack', async () => {
    events.handleMessagesUpsert(mergedUpsert('PHONE3', true, 2));
    await settle();

    expect(await eventually(() => statusOf('PHONE3'), MessageStatus.SENT)).toBe(MessageStatus.SENT);
  });
});
