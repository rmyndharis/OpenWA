import { DataSource } from 'typeorm';
import type { ConfigService } from '@nestjs/config';
import { Session, SessionStatus } from './entities/session.entity';
import { Message } from '../message/entities/message.entity';
import { SessionOwnershipService } from './session-ownership.service';
import { SessionEngineLifecycle } from './session-engine-lifecycle.service';
import { SessionService } from './session.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineStatus } from '../../engine/interfaces/whatsapp-engine.interface';

const SID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('SessionService claim release across rows.landKept await', () => {
  let ds: DataSource;
  let cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(async () => {
    cleanups = [];
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message],
      synchronize: true,
    }).initialize();
  });

  afterEach(async () => {
    for (const cleanup of cleanups) await cleanup();
    await ds.destroy();
  });

  function buildFixture(opts: { initImpl?: () => Promise<void> } = {}) {
    const sessions = ds.getRepository(Session);
    const messages = ds.getRepository(Message);
    const config = {
      get: jest.fn((key: string, def?: unknown) => {
        const map: Record<string, unknown> = {
          'session.nodeId': 'pod-a',
          'session.nodeUrl': 'http://pod-a:2785',
          'session.leaseTtlMs': 60_000,
          'session.leaseHeartbeatMs': 20_000,
        };
        return key in map ? map[key] : def;
      }),
    } as unknown as ConfigService;

    const ownership = new SessionOwnershipService(sessions, config);
    const registry = new EngineRegistry();
    let initCount = 0;
    const factory = {
      create: jest.fn(() => {
        const engine = {
          initialize: jest.fn(() => {
            initCount += 1;
            return opts.initImpl ? opts.initImpl() : Promise.resolve();
          }),
          disconnect: jest.fn().mockResolvedValue(undefined),
          destroy: jest.fn().mockResolvedValue(undefined),
          forceDestroy: jest.fn().mockResolvedValue(undefined),
          logout: jest.fn().mockResolvedValue(undefined),
          getStatus: jest.fn(() => EngineStatus.READY),
          getPhoneNumber: jest.fn(() => '628111'),
        };
        return engine;
      }),
      purgeSessionData: jest.fn().mockResolvedValue(undefined),
      hasAuthCredentials: jest.fn().mockReturnValue(true),
    };
    const watchdog = { start: jest.fn(), stop: jest.fn(), clear: jest.fn() };
    const presence = { clear: jest.fn(), getOwnIntent: jest.fn() };
    const eventsGateway = {
      emitSessionStatus: jest.fn(),
      emitSessionDisconnected: jest.fn(),
      emitSessionAuthenticated: jest.fn(),
      emitQRCode: jest.fn(),
    };
    const webhooks = { dispatch: jest.fn().mockResolvedValue(undefined) };
    const hooks = { execute: jest.fn().mockResolvedValue({ continue: true }) };
    const lifecycle = new SessionEngineLifecycle(
      sessions,
      ds,
      factory as never,
      registry,
      watchdog as never,
      { holdsInbound: false, forgetSession: jest.fn(), settleParkedChanges: jest.fn() } as never,
      new SessionErrorStore(),
      new SessionRestrictionStore(),
      presence as never,
      eventsGateway as never,
      webhooks as never,
      hooks as never,
      {} as never,
      config,
      undefined,
      undefined,
      ownership,
    );
    const service = new SessionService(
      sessions,
      messages,
      ds,
      registry,
      watchdog as never,
      new SessionErrorStore(),
      new SessionRestrictionStore(),
      presence as never,
      hooks as never,
      lifecycle,
      {
        findPhoneForLid: jest.fn().mockResolvedValue(null),
        findLidsForPhone: jest.fn().mockResolvedValue([]),
      } as never,
      config,
      ownership,
    );
    cleanups.push(async () => {
      ownership.stopHeartbeat();
      await lifecycle.shutdown();
    });
    return { sessions, ownership, registry, lifecycle, service, getInitCount: () => initCount };
  }

  it('keeps a competing start claim alive when start() completes while stop() awaits rows.landKept', async () => {
    const f = buildFixture();
    await f.sessions.save(
      f.sessions.create({
        id: SID,
        name: 'race-stop-start',
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
      }),
    );
    await f.service.start(SID, { explicit: true });
    expect(f.ownership.owns(SID)).toBe(true);

    let landEntered!: () => void;
    let finishLand!: (ok: boolean) => void;
    const entered = new Promise<void>(resolve => (landEntered = resolve));
    const landSpy = jest.spyOn(f.lifecycle.rows, 'landKept').mockImplementationOnce(() => {
      landEntered();
      return new Promise<boolean>(resolve => (finishLand = resolve));
    });

    const stopping = f.service.stop(SID);
    await entered;

    // A competing start arrives and completes while stop()'s release awaits rows.landKept.
    await f.service.start(SID, { explicit: true });
    expect(f.registry.has(SID)).toBe(true);
    expect(f.ownership.owns(SID)).toBe(true);

    finishLand(true);
    await stopping;
    landSpy.mockRestore();

    // The competing start's engine is running, so both in-memory ownership and DB nodeId must remain intact.
    expect(f.registry.has(SID)).toBe(true);
    expect(f.ownership.owns(SID)).toBe(true);
    const row = await f.sessions.findOneByOrFail({ id: SID });
    expect(row.nodeId).toBe('pod-a');
    expect(row.leaseExpiresAt).not.toBeNull();
  });

  it('keeps a competing start claim alive when start() completes while a failing start awaits rows.landKept', async () => {
    let call = 0;
    const f = buildFixture({
      initImpl: () => {
        call += 1;
        if (call === 1) return Promise.reject(new Error('non-retryable init boom'));
        return Promise.resolve();
      },
    });
    await f.sessions.save(
      f.sessions.create({
        id: SID,
        name: 'race-fail-start',
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
      }),
    );

    let landEntered!: () => void;
    let finishLand!: (ok: boolean) => void;
    const entered = new Promise<void>(resolve => (landEntered = resolve));
    const landSpy = jest.spyOn(f.lifecycle.rows, 'landKept').mockImplementationOnce(() => {
      landEntered();
      return new Promise<boolean>(resolve => (finishLand = resolve));
    });

    const firstStart = f.service.start(SID, { explicit: true }).catch((err: unknown) => err);
    await entered;

    // Second start launches while the first start is awaiting rows.landKept during failure cleanup.
    await f.service.start(SID, { explicit: true });
    expect(f.registry.has(SID)).toBe(true);
    expect(f.ownership.owns(SID)).toBe(true);

    finishLand(true);
    expect(await firstStart).toBeInstanceOf(Error);
    landSpy.mockRestore();

    expect(f.registry.has(SID)).toBe(true);
    expect(f.ownership.owns(SID)).toBe(true);
    const row = await f.sessions.findOneByOrFail({ id: SID });
    expect(row.nodeId).toBe('pod-a');
    expect(row.status).not.toBe(SessionStatus.DISCONNECTED);
  });

  it('still clears a lapsed foreign claim on stop() when no competing start arrived during rows.landKept', async () => {
    const f = buildFixture();
    await f.sessions.save(
      f.sessions.create({
        id: SID,
        name: 'lapsed-foreign',
        status: SessionStatus.READY,
        phone: '628111',
        nodeId: 'dead-pod',
        claimedAt: new Date(Date.now() - 120_000),
        leaseExpiresAt: new Date(Date.now() - 60_000),
      }),
    );
    expect(f.ownership.owns(SID)).toBe(false);

    await f.service.stop(SID);

    const row = await f.sessions.findOneByOrFail({ id: SID });
    expect(row.nodeId).toBeNull();
    expect(row.leaseExpiresAt).toBeNull();
    expect(row.desiredState).toBe('stopped');
  });
});
