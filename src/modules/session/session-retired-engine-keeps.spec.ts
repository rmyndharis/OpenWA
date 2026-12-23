import { DataSource } from 'typeorm';
import { SessionEngineLifecycle, type ReconnectState } from './session-engine-lifecycle.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionOwnershipService } from './session-ownership.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { MessageProjector } from './message-projector.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { Session, SessionStatus } from './entities/session.entity';
import { AutomationRule } from '../automation/entities/automation-rule.entity';
import { ConversationMapping } from '../integration/entities/conversation-mapping.entity';
import { PacingChatSpelling } from '../message/entities/pacing-chat-spelling.entity';
import { Message } from '../message/entities/message.entity';
import { MessageBatch } from '../message/entities/message-batch.entity';
import { SendIdempotencyKey } from '../message/entities/send-idempotency-key.entity';
import { Webhook } from '../webhook/entities/webhook.entity';
import { WebhookOutboxEvent } from '../webhook/entities/webhook-outbox-event.entity';
import { WebhookDeliveryFailure } from '../webhook/entities/webhook-delivery-failure.entity';
import { IntegrationDeliveryFailure } from '../integration/entities/integration-delivery-failure.entity';
import { Template } from '../template/entities/template.entity';
import { BaileysStoredMessage } from '../../engine';
import { ChatState } from '../../engine/adapters/baileys-chat-state.entity';
import { StatusUpdate } from '../status-store/entities/status-update.entity';
import { EngineStatus, type EngineEventCallbacks } from '../../engine/interfaces/whatsapp-engine.interface';
import { waitUntil } from '../../../test/helpers/wait-until';

const ID = '77777777-7777-4777-8777-777777777777';
const BOUND = '628444';
const STRANGER = '628999';

const anyFn = (): unknown =>
  new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

const fakeEngine = () => ({
  initialize: jest.fn().mockResolvedValue(undefined),
  disconnect: jest.fn().mockResolvedValue(undefined),
  destroy: jest.fn().mockResolvedValue(undefined),
  forceDestroy: jest.fn().mockResolvedValue(undefined),
  logout: jest.fn().mockResolvedValue(undefined),
  getStatus: jest.fn(() => EngineStatus.READY),
  getPhoneNumber: jest.fn(() => BOUND),
  redeliverInbound: jest.fn().mockResolvedValue(true),
  restoreStoredCopy: jest.fn().mockResolvedValue(true),
  restoreStoredChange: jest.fn().mockResolvedValue(true),
});
type FakeEngine = ReturnType<typeof fakeEngine>;

/**
 * A Baileys engine hands on a store write the database refused (a message's copy, a delete of that copy, a vote whose
 * poll it could not read) for the session to land once the database answers, and it can do so after the session
 * retired it: the write was out when the teardown came. A stop, a force-kill, a shutdown, a terminal close and a
 * reconnect that replaced it leave the account linked, so what it hands on waits for the session's next engine on this
 * node; a refused rebind, a logout, a delete, an unlink and a claim lost to a peer keep nothing. The real lifecycle,
 * wiring, registry, projector and ownership run over SQLite; the engines are fakes whose callbacks the case calls.
 */
describe('a store write a Baileys engine hands on once the session retired it', () => {
  let dataSource: DataSource;
  let current: { projector: MessageProjector } | undefined;

  beforeEach(async () => {
    dataSource = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [
        Session,
        AutomationRule,
        ConversationMapping,
        PacingChatSpelling,
        Message,
        MessageBatch,
        SendIdempotencyKey,
        Webhook,
        WebhookOutboxEvent,
        WebhookDeliveryFailure,
        IntegrationDeliveryFailure,
        Template,
        BaileysStoredMessage,
        ChatState,
        StatusUpdate,
      ],
      synchronize: true,
    }).initialize();
  });

  afterEach(async () => {
    // What a case left kept is not retried on the queue's own timer once the database is gone.
    current?.projector.forgetSession(ID);
    current = undefined;
    await dataSource.destroy();
  });

  async function fixture(config: Session['config'] = {}) {
    const sessions = dataSource.getRepository(Session);
    await sessions.save(
      sessions.create({
        id: ID,
        name: 'retired-engine-keeps',
        phone: BOUND,
        status: SessionStatus.DISCONNECTED,
        config,
      }),
    );
    const registry = new EngineRegistry();
    const settings = { get: (key: string) => ({ 'session.nodeId': 'node-a', 'session.leaseTtlMs': 60_000 })[key] };
    const ownership = new SessionOwnershipService(sessions, settings as never);
    const projector = new MessageProjector(
      dataSource.getRepository(Message),
      sessions,
      registry,
      anyFn() as never,
      anyFn() as never,
      anyFn() as never,
      anyFn() as never,
      anyFn() as never,
      undefined,
      undefined,
      undefined,
      undefined,
      ownership,
    );
    current = { projector };
    const engines: FakeEngine[] = [];
    const factory = {
      create: jest.fn(() => {
        const engine = fakeEngine();
        engines.push(engine);
        return engine;
      }),
      purgeSessionData: jest.fn().mockResolvedValue(undefined),
      hasAuthCredentials: jest.fn().mockReturnValue(true),
    };
    const lifecycle = new SessionEngineLifecycle(
      sessions,
      dataSource,
      factory as never,
      registry,
      { clear: jest.fn(), start: jest.fn(), stop: jest.fn() } as never,
      projector,
      new SessionErrorStore(),
      new SessionRestrictionStore(),
      { clear: jest.fn(), getOwnIntent: jest.fn(), setOwnIntent: jest.fn() } as never,
      anyFn() as never,
      anyFn() as never,
      anyFn() as never,
      anyFn() as never,
      undefined,
      undefined,
      undefined,
      ownership,
    );
    // As SessionService wires it: a claim a peer took tears this node's engine down.
    ownership.onLeaseLoss(async ids => {
      await lifecycle.stopOrphanEngines(ids);
    });
    const callbacksOf = (engine: FakeEngine): EngineEventCallbacks =>
      (engine.initialize.mock.calls as [EngineEventCallbacks][])[0][0];
    const statusIs = async (status: SessionStatus): Promise<void> =>
      waitUntil(async () => (await sessions.findOneBy({ id: ID }))?.status === status, 2_000);
    return {
      sessions,
      registry,
      ownership,
      projector,
      lifecycle,
      factory,
      engines,
      callbacksOf,
      statusIs,
      /** A start as SessionService runs one: the claim first. */
      start: async (): Promise<FakeEngine> => {
        await ownership.claim(ID);
        await lifecycle.start(ID, { explicit: true });
        return engines[engines.length - 1];
      },
      /** A peer takes the row; this node's next renewal finds the claim gone. */
      loseClaim: async (): Promise<void> => {
        await sessions.update(ID, { nodeId: 'node-b' });
        await ownership.renew();
      },
      reconnect: (): Promise<void> =>
        (
          lifecycle as unknown as {
            executeReconnect(id: string, session: Session, state: ReconnectState): Promise<void>;
            reconnectStates: Map<string, ReconnectState>;
          }
        ).executeReconnect(
          ID,
          { id: ID, name: 'retired-engine-keeps', phone: BOUND, config: {} } as Session,
          (lifecycle as unknown as { reconnectStates: Map<string, ReconnectState> }).reconnectStates.get(ID)!,
        ),
      /** The refused copy of M1, a refused delete of it, and a vote whose poll could not be read, handed on. */
      handOn: (engine: FakeEngine): void => {
        const callbacks = callbacksOf(engine);
        callbacks.onStoredCopyRefused?.({ messageId: 'M1', raw: 'copy of M1' });
        callbacks.onStoredChangeRefused?.({ messageId: 'M1', changeId: 'REV-1', raw: 'delete of M1', kind: 'blank' });
        callbacks.onInboundUnreadable?.({ messageId: 'VOTE-1', raw: 'vote on POLL1', targetId: 'POLL1' });
      },
      /** What the projector's queue keeps of the session's engine writes. */
      kept: (): string[] =>
        [...projector.recoveryQueue().records('receive')]
          .filter(record => record.sessionId === ID)
          .map(record => {
            const { kind, messageId } = record as unknown as { kind: string; messageId: string };
            return `${kind} ${messageId}`;
          }),
      /** What reached each engine of the session, by engine, once the database answers. */
      landed: async (): Promise<string[][]> => {
        await projector.retryParkedChanges();
        await projector.retryParkedChanges();
        return engines.map(engine =>
          [engine.restoreStoredCopy, engine.restoreStoredChange, engine.redeliverInbound].flatMap(method =>
            (method.mock.calls as unknown[][]).map(([raw]) => raw as string),
          ),
        );
      },
    };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  // Each with the session's config at start.
  const keeping: Array<[string, (f: Fixture, engine: FakeEngine) => Promise<void>, Session['config']]> = [
    // SessionService.stop hands the claim back once the lifecycle took the engine down.
    [
      'a stop, whose claim is handed back',
      async f => {
        await f.lifecycle.stop(ID);
        await f.ownership.release(ID);
      },
      {},
    ],
    [
      'a force-kill, whose claim is handed back',
      async f => {
        await f.lifecycle.forceKill(ID);
        await f.ownership.release(ID);
      },
      {},
    ],
    // WhatsApp gave the connection to another instance; the claim stays this node's.
    [
      'a terminal close',
      async (f, engine) => {
        f.callbacksOf(engine).onError?.('Connection replaced: another instance took over');
        await f.statusIs(SessionStatus.FAILED);
      },
      {},
    ],
    ['a reconnect that replaced it', f => f.reconnect(), {}],
    // The watchdog found it dead and the session reconnects no more: it fails, its account still linked.
    [
      'a reconnect that has no attempt left',
      async (f, engine) => {
        await f.lifecycle.handleEngineDisconnected(ID, engine as never, 'The engine stopped answering');
        await f.statusIs(SessionStatus.FAILED);
      },
      { maxReconnectAttempts: 0 },
    ],
  ];

  it.each(keeping)('keeps it after %s, for the next engine of the session only', async (_l, retire, config) => {
    const f = await fixture(config);
    const first = await f.start();
    await retire(f, first);
    expect(f.registry.isLive(ID, first as never)).toBe(false);

    f.handOn(first);

    expect(f.kept()).toEqual(['copy M1', 'blank REV-1', 'message VOTE-1']);
    // Nothing lands through the retired engine, which this node no longer runs.
    if (!f.registry.has(ID)) {
      expect(await f.landed()).toEqual([[]]);
      await f.start();
    }
    expect(await f.landed()).toEqual([[], ['copy of M1', 'delete of M1', 'vote on POLL1']]);
    expect(f.kept()).toEqual([]);
  });

  // A redelivery a teardown cut before what it carries went out answers false (see BaileysEvents.redeliverInbound).
  it('keeps a handed-back message its engine answered false for, for the next engine to land once', async () => {
    const f = await fixture();
    const first = await f.start();
    first.redeliverInbound.mockResolvedValue(false);
    f.callbacksOf(first).onInboundUnreadable?.({ messageId: 'VOTE-1', raw: 'vote on POLL1', targetId: 'POLL1' });

    await f.landed();
    expect(first.redeliverInbound).toHaveBeenCalledWith('vote on POLL1');
    expect(f.kept()).toEqual(['message VOTE-1']);
    await f.lifecycle.stop(ID);
    await f.ownership.release(ID);
    const next = await f.start();
    await f.landed();

    expect(next.redeliverInbound.mock.calls).toEqual([['vote on POLL1']]);
    expect(f.kept()).toEqual([]);
  });

  // As the Baileys adapter does, an engine's unlink clears its account's stores and fires onStoredAccountCleared, the
  // session then dropping what it kept for that account; a link the session refused is let go of without it. The
  // engines keep nothing handed back meanwhile (no redeliverInbound), so no pass of the queue lands it first.
  const unlinkingEngine = (f: Fixture): FakeEngine => {
    const engine = fakeEngine();
    delete (engine as Partial<FakeEngine>).redeliverInbound;
    engine.logout.mockImplementation((options?: { refusedLink?: boolean }) => {
      if (!options?.refusedLink) f.callbacksOf(engine).onStoredAccountCleared?.();
      return Promise.resolve();
    });
    f.factory.create.mockImplementationOnce(() => {
      f.engines.push(engine);
      return engine;
    });
    return engine;
  };

  it("keeps what the session kept for its bound account when it refuses another number's link", async () => {
    const f = await fixture();
    unlinkingEngine(f);
    const first = await f.start();
    f.callbacksOf(first).onStoredCopyRefused?.({ messageId: 'M1', raw: 'copy of M1' });
    await f.lifecycle.stop(ID);
    await f.ownership.release(ID);
    unlinkingEngine(f);
    const second = await f.start();

    f.callbacksOf(second).onReady?.(STRANGER, 'Someone else');
    await f.statusIs(SessionStatus.FAILED);

    expect(f.kept()).toEqual(['copy M1']);
    expect(second.logout.mock.calls).toEqual([[{ refusedLink: true }]]);
  });

  it('drops what the session kept for the account its logout unlinks', async () => {
    const f = await fixture();
    unlinkingEngine(f);
    const first = await f.start();
    f.callbacksOf(first).onStoredCopyRefused?.({ messageId: 'M1', raw: 'copy of M1' });

    await f.lifecycle.logout(ID);

    expect(first.logout.mock.calls).toEqual([[]]);
    expect(f.kept()).toEqual([]);
  });

  it('hands what an engine keeps after a shutdown to the projector', async () => {
    const f = await fixture();
    const first = await f.start();
    const keepStoredCopy = jest.spyOn(f.projector, 'keepStoredCopy');
    const keepStoredChange = jest.spyOn(f.projector, 'keepStoredChange');
    const keepUnreadInbound = jest.spyOn(f.projector, 'keepUnreadInbound');
    await f.lifecycle.shutdown();

    f.handOn(first);

    // Its pass ran already: the queue writes these to the journal for the next start (recovery-queue.spec).
    expect(keepStoredCopy.mock.calls).toEqual([[ID, { messageId: 'M1', raw: 'copy of M1' }]]);
    expect(keepStoredChange.mock.calls).toEqual([
      [ID, { messageId: 'M1', changeId: 'REV-1', raw: 'delete of M1', kind: 'blank' }],
    ]);
    expect(keepUnreadInbound.mock.calls).toEqual([
      [ID, { messageId: 'VOTE-1', raw: 'vote on POLL1', targetId: 'POLL1' }],
    ]);
  });

  const dropping: Array<[string, (f: Fixture, engine: FakeEngine) => Promise<void>]> = [
    [
      'a refused rebind',
      async (f, engine) => {
        f.callbacksOf(engine).onReady?.(STRANGER, 'Someone else');
        await f.statusIs(SessionStatus.FAILED);
      },
    ],
    [
      'a logout',
      async f => {
        await f.lifecycle.logout(ID);
        await f.ownership.release(ID);
      },
    ],
    ['a delete', f => f.lifecycle.delete(ID)],
    [
      'a stop, then a delete',
      async f => {
        await f.lifecycle.stop(ID);
        await f.ownership.release(ID);
        // SessionService.delete claims the session before it removes it.
        await f.ownership.claim(ID);
        await f.lifecycle.delete(ID);
      },
    ],
    ['a claim lost to a peer', f => f.loseClaim()],
    // This node no longer held the session when the engine failed, so it retired the engine for no session of its own.
    [
      'a terminal close once the claim was handed back',
      async (f, engine) => {
        await f.ownership.release(ID);
        f.callbacksOf(engine).onError?.('Connection replaced: another instance took over');
      },
    ],
    [
      'a terminal close, then a claim lost to a peer',
      async (f, engine) => {
        f.callbacksOf(engine).onError?.('Connection replaced: another instance took over');
        await f.statusIs(SessionStatus.FAILED);
        await f.loseClaim();
      },
    ],
    // A 401 whose credential removal failed: the engine cleared the account's stores, then failed.
    [
      'an unlink the engine cleared the stores for before it failed',
      async (f, engine) => {
        const callbacks = f.callbacksOf(engine);
        callbacks.onStoredAccountCleared?.();
        callbacks.onError?.('Logout cleanup failed: EACCES');
        await f.statusIs(SessionStatus.FAILED);
      },
    ],
    [
      'a stop, then an unlink by the next engine',
      async f => {
        await f.lifecycle.stop(ID);
        await f.ownership.release(ID);
        const next = await f.start();
        f.callbacksOf(next).onStoredAccountCleared?.();
      },
    ],
  ];

  it.each(dropping)('keeps nothing after %s', async (_l, retire) => {
    const f = await fixture();
    const first = await f.start();
    await retire(f, first);
    expect(f.registry.isLive(ID, first as never)).toBe(false);

    f.handOn(first);

    expect(f.kept()).toEqual([]);
  });

  it('ignores onInboundUnreadable once this node has lost its lease', async () => {
    const f = await fixture();
    const first = await f.start();
    await f.loseClaim();

    f.callbacksOf(first).onInboundUnreadable?.({ messageId: 'MSG-LEASE', raw: 'raw', targetId: 'MSG-LEASE' });

    expect(f.kept()).toEqual([]);
  });

  it('keeps a late cut after a failed API logout through retireKeeping, for the next engine', async () => {
    const f = await fixture();
    const first = await f.start();
    first.logout.mockRejectedValueOnce(new Error('unlink timed out'));

    await expect(f.lifecycle.logout(ID)).rejects.toThrow(/logout operation is incomplete/);
    expect(f.registry.isLive(ID, first as never)).toBe(false);

    f.handOn(first);
    expect(f.kept()).toEqual(['copy M1', 'blank REV-1', 'message VOTE-1']);

    await f.start();
    expect(await f.landed()).toEqual([[], ['copy of M1', 'delete of M1', 'vote on POLL1']]);
    expect(f.kept()).toEqual([]);
  });
});
