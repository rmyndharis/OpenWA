jest.mock('dns/promises', () => ({
  lookup: jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));

jest.mock('undici', () => {
  const actual = jest.requireActual<typeof import('undici')>('undici');
  return { __esModule: true, ...actual, fetch: jest.fn() };
});

import 'reflect-metadata';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { BetterSqlite3QueryRunner } from 'typeorm/driver/better-sqlite3/BetterSqlite3QueryRunner';
import { ConfigService } from '@nestjs/config';
import { fetch as undiciFetch } from 'undici';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Message, MessageDirection } from '../message/entities/message.entity';
import { Webhook } from './entities/webhook.entity';
import { WebhookOutboxEvent } from './entities/webhook-outbox-event.entity';
import { WebhookDeliveryFailure } from './entities/webhook-delivery-failure.entity';
import { WebhookOutboxService } from './webhook-outbox.service';
import { WebhookDeliveryService } from './webhook-delivery.service';
import { WebhookService } from './webhook.service';
import { WebhookReconcilerService } from './webhook-reconciler.service';
import { MessageProjector } from '../session/message-projector.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { HookManager } from '../../core/hooks';
import { EventsGateway } from '../events/events.gateway';
import { StatusStoreService } from '../status-store/status-store.service';
import { SessionLidResolver } from '../session/session-lid-resolver.service';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { LoggerService } from '../../common/services/logger.service';
import { stopRecovery } from '../../../test/helpers/recovery-queue';
import { waitUntil } from '../../../test/helpers/wait-until';
import { RecoveryJournal } from '../../common/utils/recovery-journal';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { BaileysStoredMessage } from '../../engine/adapters/baileys-stored-message.entity';
import { BaileysMessageStoreService } from '../../engine/adapters/baileys-message-store.service';
import { ChatState } from '../../engine/adapters/baileys-chat-state.entity';
import { ChatStateStoreService } from '../../engine/adapters/baileys-chat-state-store.service';

const CHAT = '628111@c.us';

/** What the database refused, kept in the journal across a restart or a crash of the process (SQLite). */
describe('What the database refused, across a restart', () => {
  const mockFetch = undiciFetch as jest.Mock;
  let dir: string;
  let ds: DataSource;
  let sessionId: string;
  let webhook: Webhook;
  // 'on': every statement fails; 'writes': the database reads but refuses every write.
  let outage: 'off' | 'on' | 'writes';
  let node: Awaited<ReturnType<typeof boot>>;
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
        'webhook.mediaInlineMaxBytes': 1024,
      };
      return (key in values ? values[key] : defaultValue) as T;
    },
  } as unknown as ConfigService;

  /**
   * One process: its services over the shared database, with the journal it opens at start. `engine` says whether the
   * session's engine runs yet; `plugins` stands in for the plugin restore at start, done once it settles.
   */
  const boot = ({
    engine = true,
    plugins,
    queue,
    ownership,
  }: {
    engine?: boolean;
    plugins?: Promise<void>;
    queue?: Record<string, unknown>;
    ownership?: SessionOwnershipService;
  } = {}) => {
    const journal = new RecoveryJournal(join(dir, 'recovery-journal.jsonl'));
    const hookManager = new HookManager();
    const outbox = new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent), journal);
    const queueOn = {
      get: <T>(key: string, defaultValue?: T): T =>
        (key === 'queue.enabled'
          ? true
          : (configService as unknown as { get: (key: string, defaultValue?: unknown) => unknown }).get(
              key,
              defaultValue,
            )) as T,
    } as unknown as ConfigService;
    const delivery = new WebhookDeliveryService(
      ds.getRepository(Webhook),
      ds.getRepository(WebhookDeliveryFailure),
      queue ? queueOn : configService,
      hookManager,
      outbox,
      undefined,
      queue as never,
      journal,
      plugins && ({ whenRestored: () => plugins } as unknown as PluginLoaderService),
    );
    const webhookService = new WebhookService(
      ds.getRepository(Webhook),
      ds.getRepository(WebhookDeliveryFailure),
      ds.getRepository(Session),
      configService,
      delivery,
    );
    const reconciler = new WebhookReconcilerService(ds.getRepository(Webhook), outbox, delivery, configService);
    const engines = new EngineRegistry();
    if (engine) engines.set(sessionId, {} as IWhatsAppEngine);
    // The engine stores of this process, shared services that know nothing of the last one.
    const messageStore = new BaileysMessageStoreService(ds.getRepository(BaileysStoredMessage));
    const chatStates = new ChatStateStoreService(ds.getRepository(ChatState));
    const projector = new MessageProjector(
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
      undefined,
      ownership,
      messageStore,
      chatStates,
    );
    delivery.onApplicationBootstrap();
    return {
      journal,
      hookManager,
      outbox,
      delivery,
      webhookService,
      reconciler,
      projector,
      engines,
      messageStore,
      chatStates,
    };
  };
  /** What `message:persisted` handlers of a process are handed, as type and body. */
  const persistedOn = (hookManager: HookManager): Array<[string, string]> => {
    const seen: Array<[string, string]> = [];
    hookManager.register('spec', 'message:persisted', ctx => {
      const { message } = ctx.data as { message: Message };
      seen.push([message.type, message.body ?? '']);
      return Promise.resolve({ continue: true });
    });
    return seen;
  };

  /** The process dies while the database is away: no pass of its own runs again, and the journal is all that is left. */
  const crash = (): Promise<void> => {
    outage = 'on';
    stopRecovery(node.delivery.recoveryQueue());
    node.journal.close();
    // Nothing of the dead process reaches the file the next one opens.
    node.journal.put = () => false;
    node.journal.del = () => undefined;
    return Promise.resolve();
  };

  /** The process stops on its own, shutdown passes included, while the database is still away. */
  const shutdown = async (): Promise<void> => {
    outage = 'on';
    await node.projector.settleParkedChanges(0);
    await node.delivery.onModuleDestroy();
    node.journal.close();
  };

  const settle = async (turns = 60): Promise<void> => {
    for (let turn = 0; turn < turns; turn++) await new Promise(resolve => setImmediate(resolve));
  };
  /** The database answers again: what was kept runs now rather than on its timer. */
  const recover = async (): Promise<void> => {
    outage = 'off';
    await node.projector.retryParkedChanges();
    await settle();
  };
  const posted = (): Array<{ event: string; key: string; data: Record<string, unknown> }> =>
    mockFetch.mock.calls.map(([, init]) => {
      const { body, headers } = init as { body: string; headers: Record<string, string> };
      const parsed = JSON.parse(body) as { event: string; data: Record<string, unknown> };
      return { event: parsed.event, key: headers['X-OpenWA-Idempotency-Key'], data: parsed.data };
    });
  const received = (id = 'J-1') => ({
    id,
    chatId: CHAT,
    from: CHAT,
    to: '628222@c.us',
    fromMe: false,
    type: 'text',
    body: 'first text',
    timestamp: 1_700_000_000,
  });
  const storeRow = (id = 'J-1') =>
    ds.getRepository(Message).insert({
      sessionId,
      waMessageId: id,
      chatId: CHAT,
      from: CHAT,
      to: '628222@c.us',
      body: 'first text',
      type: 'text',
      direction: MessageDirection.INCOMING,
      timestamp: 1_700_000_000,
    });
  const revoke = (id = 'J-1') =>
    node.projector.recordRevoke(sessionId, id, { kind: 'revoke', chatId: CHAT, fromMe: false }, true);
  const rowOf = (id = 'J-1') => ds.getRepository(Message).findOneByOrFail({ sessionId, waMessageId: id });
  const actions = (): unknown[] =>
    [
      ...((LoggerService.prototype.warn as jest.Mock).mock.calls as unknown[][]),
      ...((LoggerService.prototype.error as jest.Mock).mock.calls as unknown[][]),
    ].map(call => (call.at(-1) as { action?: string } | undefined)?.action);

  beforeEach(async () => {
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));
    outage = 'off';
    dir = mkdtempSync(join(tmpdir(), 'recovery-journal-restart-'));
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [
        Session,
        Message,
        Webhook,
        WebhookOutboxEvent,
        WebhookDeliveryFailure,
        BaileysStoredMessage,
        ChatState,
      ],
      synchronize: true,
    }).initialize();
    sessionId = (
      await ds
        .getRepository(Session)
        .save(ds.getRepository(Session).create({ name: 'journal', status: SessionStatus.READY, config: {} }))
    ).id;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- applied below with the runner as `this`
    const realQuery = BetterSqlite3QueryRunner.prototype.query;
    jest.spyOn(BetterSqlite3QueryRunner.prototype, 'query').mockImplementation(function (
      this: BetterSqlite3QueryRunner,
      ...args: Parameters<BetterSqlite3QueryRunner['query']>
    ) {
      const write = !/^\s*SELECT/i.test(String(args[0]));
      if (outage === 'on' || (outage === 'writes' && write)) {
        return Promise.reject(Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }));
      }
      return realQuery.apply(this, args);
    } as never);
    webhook = await ds.getRepository(Webhook).save(
      ds.getRepository(Webhook).create({
        sessionId,
        url: 'https://receiver.example/hook',
        events: ['*'],
        secret: null,
        headers: {},
        filters: null,
        active: true,
        retryCount: 1,
      }),
    );
    node = boot();
  });

  afterEach(async () => {
    outage = 'off';
    await node.delivery.onModuleDestroy();
    await node.reconciler.onModuleDestroy();
    await node.outbox.onModuleDestroy();
    node.journal.close();
    await ds.destroy();
    stopRecovery(node.delivery.recoveryQueue());
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['a crash', () => crash()],
    ['a shutdown', () => shutdown()],
  ] as const)('dispatches an event kept before %s once the database answers, under the same key', async (_l, stop) => {
    outage = 'on';
    await node.webhookService.dispatch(sessionId, 'message.received', received());
    expect(mockFetch).not.toHaveBeenCalled();

    await stop();
    node = boot();
    await recover();

    expect(posted().map(({ event, key, data }) => [event, key, data.body])).toEqual([
      ['message.received', `msg_${sessionId}_J-1_${webhook.id}`, 'first text'],
    ]);
    expect(actions()).toContain('recovery_journal_restored');
  });

  it('withdraws an announcement kept before a crash by a revoke kept with it, before it goes out', async () => {
    await storeRow();
    outage = 'on';
    await revoke();
    await node.webhookService.dispatch(sessionId, 'message.received', received());

    await crash();
    node = boot();
    await recover();

    expect(posted()).toEqual([]);
    expect(await rowOf()).toMatchObject({ type: 'revoked', body: '' });
  });

  it("keeps none of a session's state events across a restart", async () => {
    outage = 'on';
    await node.webhookService.dispatch(sessionId, 'session.status', { sessionId, status: 'ready' });
    await node.webhookService.dispatch(sessionId, 'group.join', { sessionId, groupId: '1203@g.us' });
    expect(readFileSync(join(dir, 'recovery-journal.jsonl'), 'utf8')).not.toContain('session.status');

    await crash();
    node = boot();
    await recover();

    expect(posted().map(post => post.event)).toEqual(['group.join']);
  });

  it('skips a torn last line, and restores what comes before it', async () => {
    outage = 'on';
    await node.webhookService.dispatch(sessionId, 'message.received', received());
    await crash();
    appendFileSync(join(dir, 'recovery-journal.jsonl'), '{"l":"change","k":"torn","v":{"s"');

    node = boot();
    await recover();

    expect(posted().map(post => post.event)).toEqual(['message.received']);
    expect(actions()).toContain('recovery_journal_line_skipped');
  });

  it('holds a delivery the sweep would replay until a revoke kept before the restart lands', async () => {
    await storeRow();
    await node.outbox.open({
      webhookId: webhook.id,
      sessionId,
      event: 'message.received',
      idempotencyKey: `msg_${sessionId}_J-1_${webhook.id}`,
      deliveryId: 'delivery-J-1',
      payload: received(),
    });
    outage = 'writes';
    await revoke();

    await crash();
    node = boot();
    outage = 'writes';
    await node.reconciler.sweep(
      { intervalMs: 60_000, graceMs: 0, batchSize: 50, maxAttempts: 5 },
      new Date(Date.now() + 1000),
    );
    await settle();
    expect(posted()).toEqual([]);

    await recover();
    await node.reconciler.sweep(
      { intervalMs: 60_000, graceMs: 0, batchSize: 50, maxAttempts: 5 },
      new Date(Date.now() + 1000),
    );
    await settle();

    expect(posted()).toEqual([]);
    expect(await rowOf()).toMatchObject({ type: 'revoked', body: '' });
  });

  it('writes an edit kept before a restart, and gives up one older than the content age cap', async () => {
    await storeRow('J-1');
    await storeRow('J-2');
    outage = 'on';
    const edit = (id: string) =>
      node.projector.recordOutboundMessageEdit(sessionId, id, 'edited text', {
        kind: 'edit',
        chatId: CHAT,
        fromMe: false,
      });
    await edit('J-1');
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now - 61 * 60 * 1000);
    await edit('J-2');
    jest.spyOn(Date, 'now').mockReturnValue(now);

    await crash();
    node = boot();
    await recover();

    expect(await rowOf('J-1')).toMatchObject({ body: 'edited text' });
    expect(await rowOf('J-2')).toMatchObject({ body: 'first text' });
  });

  it("restores a message's records whose claims disagree each on its own, and holds its edit events again", async () => {
    await storeRow();
    outage = 'on';
    const edit = (chatId: string, body: string) =>
      node.projector.recordOutboundMessageEdit(sessionId, 'J-1', body, { kind: 'edit', chatId, fromMe: false });
    await edit(CHAT, 'edited text');
    await edit('628999@c.us', 'edited elsewhere');
    await revoke();
    const editEvent = { sessionId, event: 'message.edited', data: { messageId: 'J-1' } };

    await crash();
    node = boot();

    // The revoke took the place of the edit it agrees with; the edit of another chat is kept beside it.
    const changes = readFileSync(join(dir, 'recovery-journal.jsonl'), 'utf8')
      .split('\n')
      .filter(line => line.includes('"l":"change"'))
      .map(line => (JSON.parse(line) as { v: Record<string, { chatId?: string; judge?: { chatId: string } }> }).v);
    expect(changes.map(change => change.edit?.judge?.chatId ?? (change.revoke && 'revoke'))).toEqual([
      '628999@c.us',
      'revoke',
    ]);
    expect(node.outbox.isMessageHeld(`edit_${sessionId}_J-1_o1_${webhook.id}`, webhook.id, editEvent)).toBe(true);
    await recover();
    expect(await rowOf()).toMatchObject({ type: 'revoked', body: '' });
    expect(node.outbox.isMessageHeld(`edit_${sessionId}_J-1_o1_${webhook.id}`, webhook.id, editEvent)).toBe(false);
  });

  it("announces a revoke kept before a crash once it lands, though the session's engine is not running yet", async () => {
    await storeRow();
    outage = 'on';
    await revoke();

    await crash();
    node = boot({ engine: false });
    const persisted = persistedOn(node.hookManager);
    await recover();

    expect(await rowOf()).toMatchObject({ type: 'revoked', body: '' });
    expect(persisted).toEqual([['revoked', '']]);
  });

  it('announces nothing of a change kept for a session removed since', async () => {
    await storeRow();
    outage = 'on';
    await revoke();
    await crash();
    outage = 'off';
    await ds.getRepository(Message).delete({ sessionId });

    node = boot({ engine: false });
    const persisted = persistedOn(node.hookManager);
    await recover();

    expect(persisted).toEqual([]);
  });

  it('tries nothing it restored before the plugins are back, so their handlers hear it', async () => {
    await storeRow();
    outage = 'on';
    await revoke();
    await node.webhookService.dispatch(sessionId, 'group.join', { sessionId, groupId: '1203@g.us' });
    await crash();
    let restored!: () => void;

    node = boot({ engine: false, plugins: new Promise<void>(resolve => (restored = resolve)) });
    const persisted = persistedOn(node.hookManager);
    await recover();
    expect(await rowOf()).toMatchObject({ type: 'text', body: 'first text' });
    expect(posted()).toEqual([]);

    restored();
    await settle();
    await recover();
    expect(await rowOf()).toMatchObject({ type: 'revoked', body: '' });
    expect(persisted).toEqual([['revoked', '']]);
    expect(posted().map(post => post.event)).toEqual(['group.join']);
  });

  it('holds, from the start, the queued job of a message whose change the journal restored', async () => {
    const leases: Array<[string, unknown]> = [];
    const released: string[] = [];
    const job = { data: {}, getState: () => Promise.resolve('delayed'), updateData: () => Promise.resolve() };
    const queue = {
      toKey: (type: string) => `bull:webhook:${type}`,
      waitUntilReady: () => Promise.resolve(),
      getJob: () => Promise.resolve(job),
      getBackend: () => ({
        client: Promise.resolve({
          set: (key: string, _value: string, options: unknown) => (leases.push([key, options]), Promise.resolve('OK')),
          del: (key: string) => (released.push(key), Promise.resolve(1)),
        }),
      }),
    };
    await storeRow();
    // What the last process left: a revoke the database refused, and the copy of a queued delivery of the message.
    node.journal.close();
    appendFileSync(
      join(dir, 'recovery-journal.jsonl'),
      [
        {
          l: 'change',
          k: `${sessionId}:J-1#1`,
          v: {
            s: sessionId,
            m: 'J-1',
            t: Date.now(),
            revoke: { source: { kind: 'revoke', chatId: CHAT, fromMe: false }, announced: true, notify: true },
          },
        },
        {
          l: 'copy',
          k: `${webhook.id}\u0000msg_${sessionId}_J-1_${webhook.id}`,
          v: { s: sessionId, e: 'message.received', d: received(), r: null, q: 'd1' },
        },
      ]
        .map(line => `${JSON.stringify(line)}\n`)
        .join(''),
    );
    outage = 'on';

    node = boot({ queue });
    await settle();

    expect(leases).toEqual([['bull:webhook:held:d1', { PX: 60_000 }]]);
    expect(released).toEqual([]);
    await recover();
    expect(released).toEqual(['bull:webhook:held:d1']);
  });

  it('stores a message received before a crash, its row refused, once, with its announcement sent once', async () => {
    outage = 'on';
    void node.projector.handleInboundMessage(sessionId, node.engines.get(sessionId)!, received() as never);
    await settle(200);
    expect(readFileSync(join(dir, 'recovery-journal.jsonl'), 'utf8')).toContain('"l":"receive"');

    await crash();
    node = boot();
    const persisted = persistedOn(node.hookManager);
    await recover();
    await recover();

    const rows = await ds.getRepository(Message).find({ where: { sessionId } });
    expect(rows.map(row => [row.waMessageId, row.body])).toEqual([['J-1', 'first text']]);
    expect(posted().filter(post => post.event === 'message.received')).toHaveLength(1);
    expect(persisted).toEqual([['text', 'first text']]);
  });

  it('hands a message kept for an unreadable target before a crash back to its engine, once, when the engine runs', async () => {
    outage = 'on';
    node.projector.keepUnreadInbound(sessionId, { messageId: 'ENV-A', raw: '{"key":{"id":"ENV-A"}}', targetId: 'J-1' });
    await settle();
    expect(readFileSync(join(dir, 'recovery-journal.jsonl'), 'utf8')).toContain('ENV-A');

    await crash();
    node = boot({ engine: false });
    // A later change of the message is kept behind it from the start, before anything is handed back.
    expect(node.projector.isChangeKept(sessionId, 'J-1')).toBe(true);
    await recover();
    const redeliverInbound = jest.fn().mockResolvedValue(true);
    node.engines.set(sessionId, { redeliverInbound } as unknown as IWhatsAppEngine);
    await recover();
    await recover();

    expect(redeliverInbound.mock.calls).toEqual([['{"key":{"id":"ENV-A"}}']]);
    expect(node.projector.isChangeKept(sessionId, 'J-1')).toBe(false);
    expect(readFileSync(join(dir, 'recovery-journal.jsonl'), 'utf8')).not.toContain('ENV-A');
  });

  it('writes a copy the store refused before a crash once the engine runs, blank when its message was revoked', async () => {
    await storeRow();
    outage = 'on';
    const keptFrom = Date.now();
    node.projector.keepStoredCopy(sessionId, { messageId: 'J-1', raw: '{"key":{"id":"J-1"}}' });
    const keptTo = Date.now();
    await revoke();
    await settle();

    await crash();
    node = boot({ engine: false });
    expect(node.projector.isStoredCopyKept(sessionId, 'J-1')).toBe(true);
    await recover();
    const restoreStoredCopy = jest.fn().mockResolvedValue(true);
    node.engines.set(sessionId, { redeliverInbound: jest.fn(), restoreStoredCopy } as unknown as IWhatsAppEngine);
    await recover();
    await recover();

    // With the time it was kept, which the journal kept through the crash.
    expect(restoreStoredCopy.mock.calls).toEqual([['{"key":{"id":"J-1"}}', true, expect.any(Number)]]);
    const [[, , keptAt]] = restoreStoredCopy.mock.calls as Array<[string, boolean, number]>;
    expect(keptAt >= keptFrom && keptAt <= keptTo).toBe(true);
    expect(node.projector.isStoredCopyKept(sessionId, 'J-1')).toBe(false);
  });

  it('writes a copy the store refused as it was revised since, after a crash, with the time it was kept', async () => {
    outage = 'on';
    const keptFrom = Date.now();
    node.projector.keepStoredCopy(sessionId, { messageId: 'J-1', raw: '{"key":{"id":"J-1"}}' });
    const keptTo = Date.now();
    await new Promise(resolve => setTimeout(resolve, 5));
    const revise = jest.fn((raw: string) => raw.replace('"J-1"}', '"J-1","server_id":"7001"}'));
    node.projector.reviseStoredCopy(sessionId, 'J-1', revise);
    await settle();

    await crash();
    node = boot({ engine: false });
    expect(node.projector.isStoredCopyKept(sessionId, 'J-1')).toBe(true);
    await recover();
    const restoreStoredCopy = jest.fn().mockResolvedValue(true);
    node.engines.set(sessionId, { redeliverInbound: jest.fn(), restoreStoredCopy } as unknown as IWhatsAppEngine);
    await recover();
    await recover();

    expect(restoreStoredCopy.mock.calls).toEqual([
      ['{"key":{"id":"J-1","server_id":"7001"}}', false, expect.any(Number)],
    ]);
    const [[, , keptAt]] = restoreStoredCopy.mock.calls as Array<[string, boolean, number]>;
    expect(keptAt >= keptFrom && keptAt <= keptTo).toBe(true);
    expect(revise).toHaveBeenCalledTimes(1);
  });

  it('revises no copy that is not kept: none is brought back for a message whose copy landed', async () => {
    const revise = jest.fn((raw: string) => `${raw} revised`);
    node.projector.reviseStoredCopy(sessionId, 'J-1', revise);
    expect(revise).not.toHaveBeenCalled();
    expect(node.projector.isStoredCopyKept(sessionId, 'J-1')).toBe(false);

    outage = 'on';
    node.projector.keepStoredCopy(sessionId, { messageId: 'J-1', raw: 'copy' });
    const restoreStoredCopy = jest.fn().mockResolvedValue(true);
    node.engines.set(sessionId, { redeliverInbound: jest.fn(), restoreStoredCopy } as unknown as IWhatsAppEngine);
    outage = 'off';
    await recover();
    await recover();
    expect(node.projector.isStoredCopyKept(sessionId, 'J-1')).toBe(false);

    node.projector.reviseStoredCopy(sessionId, 'J-1', revise);
    expect(revise).not.toHaveBeenCalled();
    expect(node.projector.isStoredCopyKept(sessionId, 'J-1')).toBe(false);
  });

  it('keeps the place of a copy it revises: a change of its message is still applied after it, after a crash', async () => {
    outage = 'on';
    node.projector.keepStoredCopy(sessionId, { messageId: 'J-1', raw: '{"key":{"id":"J-1"}}' });
    node.projector.keepStoredChange(sessionId, { messageId: 'J-1', changeId: 'RV-1', raw: 'blank', kind: 'blank' });
    node.projector.keepStoredCopy(sessionId, { messageId: 'J-2', raw: '{"key":{"id":"J-2"}}' });
    node.projector.reviseStoredCopy(sessionId, 'J-1', raw => raw.replace('"J-1"}', '"J-1","server_id":"7001"}'));
    await settle();

    await crash();
    node = boot({ engine: false });
    await recover();
    const order: string[] = [];
    node.engines.set(sessionId, {
      redeliverInbound: jest.fn(),
      restoreStoredCopy: jest.fn((raw: string) => Promise.resolve(order.push(`copy ${raw}`) > 0)),
      restoreStoredChange: jest.fn((raw: string) => Promise.resolve(order.push(`change ${raw}`) > 0)),
    } as unknown as IWhatsAppEngine);
    await recover();
    await recover();
    await recover();

    expect(order).toEqual([
      'copy {"key":{"id":"J-1","server_id":"7001"}}',
      'change blank',
      'copy {"key":{"id":"J-2"}}',
    ]);
  });

  it('goes on with the tries of a copy it revises: the third failed pass gives it up', async () => {
    node.projector.keepStoredCopy(sessionId, { messageId: 'J-1', raw: '{"key":{"id":"J-1"}}' });
    const restoreStoredCopy = jest.fn().mockRejectedValue(new Error('the copy cannot be written'));
    node.engines.set(sessionId, { redeliverInbound: jest.fn(), restoreStoredCopy } as unknown as IWhatsAppEngine);
    await recover();
    await recover();
    expect(restoreStoredCopy).toHaveBeenCalledTimes(2);

    node.projector.reviseStoredCopy(sessionId, 'J-1', raw => raw.replace('"J-1"}', '"J-1","server_id":"7001"}'));
    expect(node.projector.isStoredCopyKept(sessionId, 'J-1')).toBe(true);
    await recover();

    expect(restoreStoredCopy).toHaveBeenCalledTimes(3);
    expect(node.projector.isStoredCopyKept(sessionId, 'J-1')).toBe(false);
  });

  it('applies a delete of a stored copy the store refused before a crash, after the copy it waits for', async () => {
    outage = 'on';
    node.projector.keepStoredCopy(sessionId, { messageId: 'J-1', raw: 'copy' });
    node.projector.keepStoredChange(sessionId, { messageId: 'J-1', changeId: 'RV-1', raw: 'blank', kind: 'blank' });
    await settle();

    await crash();
    node = boot({ engine: false });
    expect(node.projector.isChangeKept(sessionId, 'J-1')).toBe(true);
    await recover();
    const calls: string[] = [];
    node.engines.set(sessionId, {
      redeliverInbound: jest.fn(),
      restoreStoredCopy: jest.fn((raw: string) => Promise.resolve(calls.push(`copy ${raw}`) > 0)),
      restoreStoredChange: jest.fn((raw: string) => Promise.resolve(calls.push(`change ${raw}`) > 0)),
    } as unknown as IWhatsAppEngine);
    await recover();
    await recover();

    expect(calls).toEqual(['copy copy', 'change blank']);
  });

  it('hands back the server id of a channel post the store refused before a crash, once its engine runs again', async () => {
    outage = 'on';
    node.projector.keepStoredChange(sessionId, {
      messageId: 'J-1',
      changeId: 'server-id',
      raw: '{"messageId":"J-1","change":{"kind":"server-id","serverId":"7001"}}',
      kind: 'server-id',
    });
    await settle();

    await crash();
    node = boot({ engine: false });
    expect(node.projector.isChangeKept(sessionId, 'J-1')).toBe(true);
    await recover();
    const redeliverInbound = jest.fn();
    const calls: string[] = [];
    node.engines.set(sessionId, {
      redeliverInbound,
      restoreStoredChange: jest.fn((raw: string) => Promise.resolve(calls.push(raw) > 0)),
    } as unknown as IWhatsAppEngine);
    await recover();
    await recover();

    expect(calls).toEqual(['{"messageId":"J-1","change":{"kind":"server-id","serverId":"7001"}}']);
    expect(redeliverInbound).not.toHaveBeenCalled();
    expect(node.projector.isChangeKept(sessionId, 'J-1')).toBe(false);
  });

  it('keeps the server id of a channel post beside a change whose own message id reads server-id', async () => {
    outage = 'on';
    node.projector.keepStoredChange(sessionId, {
      messageId: 'J-1',
      changeId: 'server-id',
      raw: 'the server id',
      kind: 'server-id',
    });
    node.projector.keepStoredChange(sessionId, {
      messageId: 'J-1',
      changeId: 'server-id',
      raw: 'the delete',
      kind: 'remove',
    });
    await settle();

    await crash();
    node = boot({ engine: false });
    await recover();
    const calls: string[] = [];
    node.engines.set(sessionId, {
      redeliverInbound: jest.fn(),
      restoreStoredChange: jest.fn((raw: string) => Promise.resolve(calls.push(raw) > 0)),
    } as unknown as IWhatsAppEngine);
    await recover();
    await recover();

    expect(calls).toEqual(['the server id', 'the delete']);
  });

  it('hides an unlinked account from the start after a crash, and clears it once the database answers, no engine run', async () => {
    const unlinkedAt = new Date('2026-11-28T00:00:00.000Z');
    await ds.getRepository(BaileysStoredMessage).insert({
      sessionId,
      waMessageId: 'OLD-1',
      serializedMessage: JSON.stringify({ key: { id: 'OLD-1' } }),
      createdAt: new Date(unlinkedAt.getTime() - 60_000),
    });
    await ds.getRepository(ChatState).insert({
      sessionId,
      chatId: CHAT,
      pinned: true,
      updatedAt: new Date(unlinkedAt.getTime() - 60_000),
    });
    outage = 'on';
    node.projector.keepStoredWipe(sessionId, { raw: JSON.stringify({ before: unlinkedAt.toISOString() }) });
    await settle();

    await crash();
    // The database reads again but refuses writes: the clear cannot land, the old rows must not be read meanwhile.
    outage = 'writes';
    node = boot({ engine: false });
    await node.chatStates.refreshSession(sessionId);
    expect(await node.messageStore.getMessage(sessionId, 'OLD-1')).toBeNull();
    expect(node.chatStates.get(sessionId, CHAT)).toBeUndefined();

    await recover();

    expect(await ds.getRepository(BaileysStoredMessage).count({ where: { sessionId } })).toBe(0);
    expect(await ds.getRepository(ChatState).count({ where: { sessionId } })).toBe(0);
  });

  it('writes a chat state refused before a crash once the database answers', async () => {
    outage = 'on';
    await node.chatStates.remember(sessionId, CHAT, { pinned: true });
    await settle();

    await crash();
    node = boot({ engine: false });
    await recover();

    expect(await ds.getRepository(ChatState).findOneBy({ sessionId, chatId: CHAT })).toMatchObject({ pinned: true });
  });

  it('writes no unread count of a session it lost, before it knows of that and after, whoever holds it by then', async () => {
    const ownership = new SessionOwnershipService(ds.getRepository(Session));
    await crash();
    outage = 'off';
    node = boot({ ownership });
    const written = async (unreadCount: number, last?: boolean) => {
      node.chatStates.rememberUnread(sessionId, CHAT, unreadCount);
      await node.chatStates.flushUnread(sessionId, last);
      return (await ds.getRepository(ChatState).findOneBy({ sessionId, chatId: CHAT }))?.unreadCount;
    };
    expect(await ownership.claim(sessionId)).toBe(true);
    expect(await written(2)).toBe(2);

    // Taken over, by a node that runs or that is gone too, and let go of again.
    for (const [nodeId, leaseMs] of [
      ['another-node', 60_000] as const,
      ['another-node', -60_000] as const,
      [null, 0] as const,
    ]) {
      const row = { nodeId, leaseExpiresAt: new Date(Date.now() + leaseMs) };
      await ds.getRepository(Session).update(sessionId, row);
      expect([ownership.owns(sessionId), await written(3)]).toEqual([true, 2]);
    }
    await ownership.renew();
    expect([ownership.owns(sessionId), await written(4, true)]).toEqual([false, 2]);
    expect(await ownership.claim(sessionId)).toBe(true);
    expect(await written(1)).toBe(1);
  });

  it('stores history messages refused before a crash once the database answers', async () => {
    outage = 'on';
    await node.projector.persistHistoryMessages(sessionId, node.engines.get(sessionId)!, [
      { ...received('H-1'), body: 'old text' } as never,
    ]);
    await settle();

    await crash();
    node = boot({ engine: false });
    await recover();

    expect((await ds.getRepository(Message).find({ where: { sessionId } })).map(row => row.waMessageId)).toEqual([
      'H-1',
    ]);
  });

  it('holds an edit of a history message refused before a crash until its row is stored', async () => {
    outage = 'on';
    await node.projector.persistHistoryMessages(sessionId, node.engines.get(sessionId)!, [
      { ...received('H-1'), body: 'old text' } as never,
    ]);
    await settle();
    await crash();
    node = boot({ engine: false });
    // No pass of its own stores the batch before the edit is judged: the database answers, and only recover() runs one.
    clearTimeout((node.delivery.recoveryQueue() as unknown as { timer?: ReturnType<typeof setTimeout> }).timer);
    outage = 'off';

    node.projector.applyMessageEditQueued(sessionId, {
      messageId: 'H-1',
      chatId: CHAT,
      body: 'edited text',
      fromMe: false,
    } as never);
    await waitUntil(() => posted().some(post => post.event === 'message.edited'));
    await recover();

    expect(await rowOf('H-1')).toMatchObject({ body: 'edited text' });
  });

  it('lets go of what it cannot read back as a record, and of copies whose queued job will never run here', async () => {
    node.journal.close();
    appendFileSync(
      join(dir, 'recovery-journal.jsonl'),
      [
        { l: 'change', k: `${sessionId}:J-1#1`, v: { s: sessionId, m: 'J-1', t: Date.now() } },
        { l: 'change', k: 'bad', v: null },
        { l: 'dispatch', k: `${sessionId}#1`, v: { s: sessionId, e: 'session.status', d: {}, o: 'o', t: 1 } },
        { l: 'dispatch', k: `${sessionId}#2`, v: { s: sessionId, e: 'message.received', d: null, o: 'o', t: 1 } },
        { l: 'copy', k: 'bad', v: { s: sessionId } },
        {
          l: 'copy',
          k: `${webhook.id}\u0000msg_${sessionId}_J-1_${webhook.id}`,
          v: { s: sessionId, e: 'message.received', d: received(), r: null, q: 'job-1' },
        },
      ]
        .map(line => `${JSON.stringify(line)}\n`)
        .join(''),
    );

    node = boot();
    await recover();

    expect(posted()).toEqual([]);
    expect(
      node.outbox.unwrittenCopy(webhook.id, `msg_${sessionId}_J-1_${webhook.id}`, 'message.received'),
    ).toBeUndefined();
    expect(actions()).toContain('recovery_journal_orphan');
    expect(readFileSync(join(dir, 'recovery-journal.jsonl'), 'utf8')).toBe('');
  });

  it('keeps nothing in the journal once what was kept settled', async () => {
    outage = 'on';
    await node.webhookService.dispatch(sessionId, 'message.received', received());
    await recover();

    expect(readFileSync(join(dir, 'recovery-journal.jsonl'), 'utf8')).toBe('');
  });

  it('journals a teardown-kept message across a shutdown and crash with its account and seven-day bound', async () => {
    outage = 'on';
    const now = Date.now();
    const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(now - 2 * 60 * 60 * 1000);
    try {
      node.projector.keepUnreadInbound(sessionId, {
        messageId: 'TD-JOURNAL-1',
        raw: '{"key":{"id":"TD-JOURNAL-1"}}',
        targetId: 'TD-JOURNAL-1',
        account: '6281111',
        teardown: true,
      });
    } finally {
      dateSpy.mockRestore();
    }
    await settle();

    // Even after shutdown pass, parking another message keeps it in the journal.
    await shutdown();
    node.projector.keepUnreadInbound(sessionId, {
      messageId: 'TD-AFTER-SHUTDOWN',
      raw: '{"key":{"id":"TD-AFTER-SHUTDOWN"}}',
      targetId: 'TD-AFTER-SHUTDOWN',
      account: '6281111',
      teardown: true,
    });
    await settle();
    expect(readFileSync(join(dir, 'recovery-journal.jsonl'), 'utf8')).toContain('TD-JOURNAL-1');
    expect(readFileSync(join(dir, 'recovery-journal.jsonl'), 'utf8')).toContain('TD-AFTER-SHUTDOWN');

    // Boot under another number -> held, not handed back and not lost at two hours.
    node = boot({ engine: false });
    const redeliverOther = jest.fn().mockResolvedValue(true);
    node.engines.set(sessionId, {
      redeliverInbound: redeliverOther,
      getPhoneNumber: () => '6289999',
    } as unknown as IWhatsAppEngine);
    await recover();
    expect(redeliverOther).not.toHaveBeenCalled();

    // Same account -> both delivered.
    const redeliverSame = jest.fn().mockResolvedValue(true);
    node.engines.set(sessionId, {
      redeliverInbound: redeliverSame,
      getPhoneNumber: () => '6281111:1@s.whatsapp.net',
    } as unknown as IWhatsAppEngine);
    await recover();
    await recover();
    expect(redeliverSame.mock.calls).toEqual([
      ['{"key":{"id":"TD-JOURNAL-1"}}'],
      ['{"key":{"id":"TD-AFTER-SHUTDOWN"}}'],
    ]);
  });
});
