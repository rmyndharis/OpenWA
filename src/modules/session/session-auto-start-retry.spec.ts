import { DataSource, Repository } from 'typeorm';
import { SessionEngineLifecycle } from './session-engine-lifecycle.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionOwnershipService } from './session-ownership.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { SessionService } from './session.service';
import { Session, SessionStatus } from './entities/session.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { AUTH_FAILURE_REASON } from '../../engine/terminal-engine-failure';
import { EngineStatus, type EngineEventCallbacks } from '../../engine/interfaces/whatsapp-engine.interface';

const NO_NETWORK = 'net::ERR_NAME_NOT_RESOLVED at https://web.whatsapp.com/';

type Launch = (callbacks: EngineEventCallbacks) => Promise<void>;

const up: Launch = () => Promise.resolve();
const hangs: Launch = () => new Promise<void>(() => undefined);
/** A failed launch as WhatsAppWebJsAdapter reports it: the state, the reason, then the rejection. */
const fails =
  (reason: string): Launch =>
  callbacks => {
    callbacks.onStateChanged?.(EngineStatus.FAILED);
    callbacks.onError?.(reason);
    return Promise.reject(new Error(reason));
  };

/**
 * A gateway process booting with auto-start on, wired from the real services over the shared database.
 * `launches` says how each engine launch goes; the ones past its end come up.
 */
function boot(db: DataSource, launches: Launch[]) {
  const sessions = db.getRepository(Session);
  const settings: Record<string, unknown> = {
    'session.nodeId': 'node-a',
    'session.leaseTtlMs': 60_000_000,
    features: { autoStartSessions: true },
  };
  const config = { get: (key: string, fallback?: unknown) => settings[key] ?? fallback };
  const ownership = new SessionOwnershipService(sessions, config as never);
  const registry = new EngineRegistry();
  const factory: Record<'create' | 'purgeSessionData' | 'hasAuthCredentials', jest.Mock> = {
    create: jest.fn(() => {
      const launch = launches[factory.create.mock.calls.length - 1] ?? up;
      return {
        initialize: jest.fn(launch),
        getStatus: () => EngineStatus.INITIALIZING,
        destroy: jest.fn().mockResolvedValue(undefined),
        forceDestroy: jest.fn().mockResolvedValue(undefined),
        disconnect: jest.fn().mockResolvedValue(undefined),
      };
    }),
    purgeSessionData: jest.fn().mockResolvedValue(undefined),
    hasAuthCredentials: jest.fn().mockReturnValue(true),
  };
  const errors = new SessionErrorStore();
  const restrictions = new SessionRestrictionStore();
  const presence = { clear: jest.fn(), getOwnIntent: jest.fn() };
  const events = { emitSessionStatus: jest.fn(), emitSessionDisconnected: jest.fn() };
  const hooks = { execute: jest.fn().mockResolvedValue({ continue: true }) };
  const lifecycle = new SessionEngineLifecycle(
    sessions,
    db,
    factory as never,
    registry,
    { clear: jest.fn() } as never,
    {
      drainInboundCommits: jest.fn().mockResolvedValue(true),
      settleParkedChanges: jest.fn().mockResolvedValue(undefined),
    } as never,
    errors,
    restrictions,
    presence as never,
    events as never,
    { dispatch: jest.fn().mockResolvedValue(undefined) } as never,
    hooks as never,
    {} as never,
    config as never,
    undefined,
    undefined,
    ownership,
  );
  const service = new SessionService(
    sessions,
    {} as never,
    db,
    registry,
    { clear: jest.fn(), start: jest.fn(), stop: jest.fn() } as never,
    errors,
    restrictions,
    presence as never,
    hooks as never,
    lifecycle,
    {} as never,
    config as never,
    ownership,
  );
  service.onApplicationBootstrap();
  const run = (service as unknown as { autoStartRun: Promise<void> }).autoStartRun;
  return { service, registry, factory, run };
}

/**
 * A host that powers up before its network does launches the engine into a page that cannot load. Boot
 * auto-start runs once, so without a retry the session stays down until someone starts it by hand.
 */
describe('a boot auto-start whose engine launch fails', () => {
  let db: DataSource;
  let sessions: Repository<Session>;
  let service: SessionService | undefined;

  beforeEach(async () => {
    // No jitter: the attempts fire 1 s, 2 s, 4 s... after the failure before them.
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'Date'] });
    db = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session],
      synchronize: true,
    }).initialize();
    sessions = db.getRepository(Session);
  });

  afterEach(async () => {
    await service?.onModuleDestroy();
    service = undefined;
    await db.destroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  async function linked(config: Record<string, unknown> = {}): Promise<string> {
    const row = await sessions.save(
      sessions.create({
        name: 'linked',
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        config: { reconnectBaseDelay: 1000, ...config },
      }),
    );
    return row.id;
  }

  it('is retried on the reconnect backoff until the network is there', async () => {
    const id = await linked();
    const node = boot(db, [fails(NO_NETWORK), fails(NO_NETWORK)]);
    service = node.service;
    await node.run;

    expect(node.factory.create).toHaveBeenCalledTimes(1);
    expect(await node.service.findOne(id)).toMatchObject({
      status: SessionStatus.INITIALIZING,
      lastError: NO_NETWORK,
      nodeId: 'node-a',
    });

    await jest.advanceTimersByTimeAsync(1_000);
    expect(node.factory.create).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(node.factory.create).toHaveBeenCalledTimes(3);
    expect(node.registry.has(id)).toBe(true);
    expect((await node.service.findOne(id)).lastError).toBeUndefined();

    // The third launch came up, so nothing is left armed.
    await jest.advanceTimersByTimeAsync(600_000);
    expect(node.factory.create).toHaveBeenCalledTimes(3);
  });

  it('is retried after a launch that hung until the init deadline', async () => {
    const id = await linked();
    const node = boot(db, [hangs]);
    service = node.service;
    await jest.advanceTimersByTimeAsync(600_000);
    await node.run;

    expect(node.factory.create).toHaveBeenCalledTimes(2);
    expect(node.registry.has(id)).toBe(true);
  });

  it('stays down when an operator stops it during the backoff', async () => {
    const id = await linked();
    const node = boot(db, [fails(NO_NETWORK)]);
    service = node.service;
    await node.run;

    await node.service.stop(id);
    await jest.advanceTimersByTimeAsync(600_000);

    expect(node.factory.create).toHaveBeenCalledTimes(1);
    expect(await node.service.findOne(id)).toMatchObject({
      status: SessionStatus.DISCONNECTED,
      desiredState: 'stopped',
      nodeId: null,
    });
  });

  it('is left to the next boot when the gateway shuts down during the backoff', async () => {
    const id = await linked();
    const node = boot(db, [fails(NO_NETWORK)]);
    await node.run;

    await node.service.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(600_000);
    expect(node.factory.create).toHaveBeenCalledTimes(1);

    const next = boot(db, []);
    service = next.service;
    await next.service.onModuleInit();
    next.service.onApplicationBootstrap();
    await (next.service as unknown as { autoStartRun: Promise<void> }).autoStartRun;
    expect(next.registry.has(id)).toBe(true);
  });

  it('is not retried when only the operator can fix the failure', async () => {
    const id = await linked();
    const reason = `${AUTH_FAILURE_REASON}: re-scan the QR code`;
    const node = boot(db, [fails(reason)]);
    service = node.service;
    await node.run;
    await jest.advanceTimersByTimeAsync(600_000);

    expect(node.factory.create).toHaveBeenCalledTimes(1);
    expect(await node.service.findOne(id)).toMatchObject({
      status: SessionStatus.FAILED,
      lastError: reason,
      nodeId: null,
    });
  });

  it.each([
    [0, 1],
    [2, 3],
  ])('ends failed once maxReconnectAttempts %i is spent', async (maxReconnectAttempts, launches) => {
    const id = await linked({ maxReconnectAttempts });
    const node = boot(db, [fails(NO_NETWORK), fails(NO_NETWORK), fails(NO_NETWORK)]);
    service = node.service;
    await node.run;
    await jest.advanceTimersByTimeAsync(600_000);

    expect(node.factory.create).toHaveBeenCalledTimes(launches);
    const row = await node.service.findOne(id);
    expect(row.status).toBe(SessionStatus.FAILED);
    expect(row.lastError).toContain(NO_NETWORK);
  });

  it('leaves a failed POST /start to the operator who sent it', async () => {
    const id = await linked();
    await sessions.update(id, { desiredState: 'stopped' });
    const node = boot(db, [fails(NO_NETWORK)]);
    service = node.service;
    await node.run;
    expect(node.factory.create).not.toHaveBeenCalled();

    await expect(node.service.start(id, { explicit: true })).rejects.toThrow(NO_NETWORK);
    await jest.advanceTimersByTimeAsync(600_000);

    expect(node.factory.create).toHaveBeenCalledTimes(1);
    expect((await node.service.findOne(id)).status).toBe(SessionStatus.FAILED);
  });
});
