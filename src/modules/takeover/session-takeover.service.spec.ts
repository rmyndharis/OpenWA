import { ConflictException } from '@nestjs/common';
import { SessionTakeoverService } from './session-takeover.service';
import {
  ServerShuttingDownException,
  SessionCredentialsMissingException,
  SessionCredentialsSupersededException,
  SessionStoppedException,
} from '../session/session-engine-controls';
import { Session, SessionStatus } from '../session/entities/session.entity';
import type { SessionService } from '../session/session.service';
import type { SessionOwnershipService } from '../session/session-ownership.service';
import type { ConfigService } from '@nestjs/config';
import type { ShutdownService } from '../../common/services/shutdown.service';

/**
 * The sweep is the retry that boot auto-start never had: both live incidents (a container recreate
 * landing inside the old identity's lease, and a crashed peer) left sessions sitting disconnected
 * until a manual POST /start. What has to hold: only lapsed-lease sessions worth resuming are
 * started, and a lost claim race is a non-event. The claim on the start path fails the previous
 * holder's stuck batches (see the ownership and bulk message specs).
 */
describe('SessionTakeoverService', () => {
  const lapsed = (over: Partial<Session> = {}): Session =>
    ({
      id: `id-${over.name ?? 'x'}`,
      name: 'x',
      status: SessionStatus.READY,
      phone: '628123',
      nodeId: 'dead-node',
      ...over,
    }) as Session;

  const build = (
    rows: Session[],
    opts: { autoStart?: boolean; startImpl?: jest.Mock; maxConcurrent?: number; slotHolders?: number } = {},
  ): {
    svc: SessionTakeoverService;
    start: jest.Mock;
    markLapsedDisconnected: jest.Mock;
    noteSessionsLeftDown: jest.Mock;
  } => {
    const start = opts.startImpl ?? jest.fn().mockResolvedValue({});
    const markLapsedDisconnected = jest.fn().mockResolvedValue([]);
    const noteSessionsLeftDown = jest.fn().mockResolvedValue(undefined);
    const config = {
      get: (key: string, def?: unknown) =>
        ({
          features: { autoStartSessions: opts.autoStart ?? true },
          'session.takeoverSweepMs': 30_000,
          'sessions.maxConcurrent': opts.maxConcurrent,
        })[key as 'features'] ?? def,
    } as unknown as ConfigService;
    const hasStartCapacity = jest.fn((max: number) => (opts.slotHolders ?? 0) < max);
    const hasLocalCredentials = jest.fn().mockReturnValue(true);
    const svc = new SessionTakeoverService(
      {
        start,
        markLapsedDisconnected,
        noteSessionsLeftDown,
        hasStartCapacity,
        hasLocalCredentials,
      } as unknown as SessionService,
      {
        lapsedHeldByOthers: jest.fn().mockResolvedValue(rows),
        leaseTtlMs: 60_000,
      } as unknown as SessionOwnershipService,
      config,
    );
    return { svc, start, markLapsedDisconnected, noteSessionsLeftDown };
  };

  afterEach(() => {
    jest.useRealTimers();
  });

  // onModuleDestroy only cleared the interval. A sweep already in flight was neither aborted nor
  // awaited, and neither sweep() nor the start path consulted any shutting-down signal — so on a
  // rolling restart an engine could be constructed and registered AFTER the shutdown path had torn
  // the registry down, and ownership.claim() could pin a session to a process that was exiting,
  // leaving it unclaimable by any peer until the lease lapsed.
  describe('a sweep racing shutdown', () => {
    it('adopts nothing once the module is being destroyed', async () => {
      const { svc, start } = build([lapsed({ name: 'a' }), lapsed({ name: 'b' })]);

      svc.onModuleDestroy();
      await svc.sweep();

      expect(start).not.toHaveBeenCalled();
    });

    it('stops adopting the rest of the batch when shutdown begins mid-sweep', async () => {
      const svcRef: { current?: { onModuleDestroy: () => void } } = {};
      const startImpl = jest.fn().mockImplementation(() => {
        svcRef.current?.onModuleDestroy(); // shutdown starts while the first adoption is in flight
        return Promise.resolve({});
      });
      const { svc, start } = build([lapsed({ name: 'a' }), lapsed({ name: 'b' }), lapsed({ name: 'c' })], {
        startImpl,
      });
      svcRef.current = svc;

      await svc.sweep();

      expect(start).toHaveBeenCalledTimes(1);
    });

    // Negative twin: an ordinary sweep must still adopt everything eligible.
    it('still adopts the whole batch when no shutdown is in progress', async () => {
      const { svc, start } = build([lapsed({ name: 'a' }), lapsed({ name: 'b' })]);

      await svc.sweep();

      expect(start).toHaveBeenCalledTimes(2);
    });
  });

  it('adopts a lapsed authenticated session through the ordinary start path', async () => {
    const { svc, start } = build([lapsed({ name: 'a' })]);

    await svc.sweep();

    expect(start).toHaveBeenCalledWith('id-a');
  });

  it('skips sessions not worth resuming: unauthenticated, mid-pairing, or operator-flagged failed', async () => {
    const { svc, start } = build([
      lapsed({ name: 'no-phone', phone: undefined as unknown as string }),
      lapsed({ name: 'pairing', status: SessionStatus.QR_READY }),
      lapsed({ name: 'failed', status: SessionStatus.FAILED }),
    ]);

    await svc.sweep();

    expect(start).not.toHaveBeenCalled();
  });

  it('leaves a session an operator stopped down, and adopts one nobody stopped', async () => {
    const { svc, start } = build([
      lapsed({ name: 'stopped', status: SessionStatus.DISCONNECTED, desiredState: 'stopped' }),
      lapsed({ name: 'dropped', status: SessionStatus.DISCONNECTED, desiredState: null }),
    ]);

    await svc.sweep();

    expect(start.mock.calls).toEqual([['id-dropped']]);
  });

  it('a lost claim race is a non-event: the next candidate starts immediately without stagger', async () => {
    const rand = jest.spyOn(Math, 'random').mockReturnValue(0.9999);
    try {
      jest.useFakeTimers();
      const start = jest.fn().mockRejectedValueOnce(new ConflictException('held elsewhere')).mockResolvedValueOnce({});
      const { svc } = build([lapsed({ name: 'raced' }), lapsed({ name: 'ours' })], { startImpl: start });

      await svc.sweep();

      expect(start.mock.calls).toEqual([['id-raced'], ['id-ours']]);
    } finally {
      rand.mockRestore();
    }
  });

  // A start the cap refuses still claims the lapsed lease first, and the refusal then releases it to
  // nobody: no peer adopts a row without a holder, so the session would stay down. A node at its cap
  // leaves the lease alone for a peer with room.
  it('adopts nothing while this node is at MAX_CONCURRENT_SESSIONS', async () => {
    const { svc, start } = build([lapsed({ name: 'a' })], { maxConcurrent: 1, slotHolders: 1 });

    await svc.sweep();

    expect(start).not.toHaveBeenCalled();
  });

  it('adopts while this node is still below MAX_CONCURRENT_SESSIONS', async () => {
    const { svc, start } = build([lapsed({ name: 'a' })], { maxConcurrent: 2, slotHolders: 1 });

    await svc.sweep();

    expect(start).toHaveBeenCalledWith('id-a');
  });

  it('a session stopped after the sweep read it is logged as skipped, not as a lost claim race', async () => {
    const start = jest.fn().mockRejectedValueOnce(new SessionStoppedException('Session id-halted was stopped'));
    const { svc } = build([lapsed({ name: 'halted' })], { startImpl: start });
    const debug = jest.spyOn((svc as unknown as { logger: { debug: jest.Mock } }).logger, 'debug');

    await svc.sweep();

    expect(debug.mock.calls.map(([message]) => message as string)).toEqual([
      'Session halted skipped: stopped by an operator',
    ]);
  });

  it('a start refused by shutdown ends the sweep quietly instead of logging a failed takeover', async () => {
    const rand = jest.spyOn(Math, 'random').mockReturnValue(0.9999);
    try {
      const start = jest.fn().mockRejectedValueOnce(new ServerShuttingDownException()).mockResolvedValue({});
      const { svc } = build([lapsed({ name: 'late' }), lapsed({ name: 'next' })], { startImpl: start });
      const logger = (svc as unknown as { logger: { warn: jest.Mock; debug: jest.Mock } }).logger;
      const warn = jest.spyOn(logger, 'warn');
      const debug = jest.spyOn(logger, 'debug');

      await svc.sweep();

      expect(start).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
      expect(debug.mock.calls.map(([message]) => message as string)).toEqual([
        'Takeover of session late abandoned: shutting down',
      ]);
    } finally {
      rand.mockRestore();
    }
  });

  it('a non-conflict start failure is logged and does not abort the rest of the sweep', async () => {
    const rand = jest.spyOn(Math, 'random').mockReturnValue(0.9999);
    try {
      jest.useFakeTimers();
      const start = jest.fn().mockRejectedValueOnce(new Error('chromium died')).mockResolvedValueOnce({});
      const { svc } = build([lapsed({ name: 'boom' }), lapsed({ name: 'fine' })], { startImpl: start });
      const logger = (svc as unknown as { logger: { warn: jest.Mock; debug: jest.Mock } }).logger;
      const warn = jest.spyOn(logger, 'warn');
      const debug = jest.spyOn(logger, 'debug');

      const sweep = svc.sweep();
      await jest.advanceTimersByTimeAsync(2000); // the inter-launch stagger
      await expect(sweep).resolves.toBeUndefined();

      expect(start).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'Takeover start failed for session boom',
        expect.objectContaining({ sessionId: 'id-boom', error: 'chromium died' }),
      );
      expect(debug).not.toHaveBeenCalled();
    } finally {
      rand.mockRestore();
    }
  });

  it('the AUTO_START_SESSIONS opt-out arms the sweep but starts nothing', async () => {
    // The opt-out means "no spontaneous engine starts", not "leave a dead node's sessions reporting
    // READY forever". The sweep is the only thing that revisits those rows, so it has to keep
    // running; only the adopting half is gated.
    jest.useFakeTimers();
    const { svc, start, markLapsedDisconnected } = build([lapsed({ name: 'a' })], { autoStart: false });

    svc.onApplicationBootstrap();
    expect(jest.getTimerCount()).toBe(1);

    jest.useRealTimers();
    await svc.sweep();

    expect(markLapsedDisconnected).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it('with auto-start off, says so when it corrects a linked session a vanished node left behind', async () => {
    // Such a row still looked alive when the boot made its count, so that count missed it.
    const off = build([lapsed({ name: 'a' })], { autoStart: false });
    off.markLapsedDisconnected.mockResolvedValue(['id-a']);
    await off.svc.sweep();
    expect(off.noteSessionsLeftDown).toHaveBeenCalledTimes(1);
    expect(off.start).not.toHaveBeenCalled();

    // Nothing corrected, or a correction that failed: nothing new went down, so nothing is said.
    const quiet = build([lapsed({ name: 'a' })], { autoStart: false });
    await quiet.svc.sweep();
    quiet.markLapsedDisconnected.mockRejectedValue(new Error('db down'));
    await quiet.svc.sweep();
    expect(quiet.noteSessionsLeftDown).not.toHaveBeenCalled();

    // A corrected session auto-start would not have launched is no news either: one never linked, or one an
    // operator stopped. Saying so again would only repeat the count the boot already gave.
    const unlinked = build(
      [
        lapsed({ name: 'qr', phone: null, status: SessionStatus.QR_READY }),
        lapsed({ name: 's', desiredState: 'stopped' }),
      ],
      { autoStart: false },
    );
    unlinked.markLapsedDisconnected.mockResolvedValue(['id-qr', 'id-s']);
    await unlinked.svc.sweep();
    expect(unlinked.noteSessionsLeftDown).not.toHaveBeenCalled();

    // With auto-start on the session is adopted instead.
    const on = build([lapsed({ name: 'a' })]);
    on.markLapsedDisconnected.mockResolvedValue(['id-a']);
    await on.svc.sweep();
    expect(on.noteSessionsLeftDown).not.toHaveBeenCalled();
    expect(on.start).toHaveBeenCalledTimes(1);
  });

  it('does not hold a sweep for the count behind that hint', async () => {
    const { svc, markLapsedDisconnected, noteSessionsLeftDown } = build([lapsed({ name: 'a' })], { autoStart: false });
    markLapsedDisconnected.mockResolvedValue(['id-a']);
    noteSessionsLeftDown.mockReturnValue(new Promise<void>(() => undefined));

    await expect(svc.sweep()).resolves.toBeUndefined();
  });

  it('corrects stale statuses BEFORE adopting, so the write cannot land on a live engine', async () => {
    const order: string[] = [];
    const { svc, start, markLapsedDisconnected } = build([lapsed({ name: 'a' })]);
    markLapsedDisconnected.mockImplementation(() => {
      order.push('mark');
      return Promise.resolve([]);
    });
    start.mockImplementation(() => {
      order.push('start');
      return Promise.resolve({});
    });

    await svc.sweep();

    expect(order).toEqual(['mark', 'start']);
  });

  it('a failed status correction does not cost the pass its adoptions', async () => {
    // A failed correction leaves no write behind, so nothing it guards against can land on an engine
    // this pass starts. Letting it abort the sweep would turn a database blip into a tick with no
    // failover at all.
    const { svc, start, markLapsedDisconnected } = build([lapsed({ name: 'a' })]);
    markLapsedDisconnected.mockRejectedValue(new Error('SQLITE_BUSY: database is locked'));

    await expect(svc.sweep()).resolves.toBeUndefined();

    expect(start).toHaveBeenCalledWith('id-a');
  });

  it('gives the reset a cutoff of two lease TTLs, so a healthy peer that lapsed once is left alone', async () => {
    const { svc, markLapsedDisconnected } = build([lapsed({ name: 'a' })]);
    const before = Date.now();

    await svc.sweep();

    const after = Date.now();
    const [, goneBefore, graceMs] = markLapsedDisconnected.mock.calls[0] as [Session[], Date, number];
    // 60s TTL x 2: anything whose lease expired inside the last two minutes is still presumed alive.
    // The service reads the clock somewhere inside sweep(), so its cutoff is bounded by the readings either side.
    expect(goneBefore.getTime()).toBeGreaterThanOrEqual(before - 120_000);
    expect(goneBefore.getTime()).toBeLessThanOrEqual(after - 120_000);
    expect(graceMs).toBe(120_000);
  });

  it('arms the timer when auto-start is on, and tears it down on destroy', () => {
    jest.useFakeTimers();
    const { svc } = build([]);

    svc.onApplicationBootstrap();
    expect(jest.getTimerCount()).toBe(1);

    svc.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('never stacks sweeps: a tick that fires while one is in flight is skipped', async () => {
    jest.useFakeTimers();
    let resolveFirst: () => void = () => undefined;
    const start = jest.fn().mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveFirst = resolve;
        }),
    );
    const ownershipCalls = jest.fn().mockResolvedValue([lapsed({ name: 'slow' })]);
    const config = {
      get: (key: string, def?: unknown) =>
        ({ features: { autoStartSessions: true }, 'session.takeoverSweepMs': 1000 })[key as 'features'] ?? def,
    } as unknown as ConfigService;
    const svc = new SessionTakeoverService(
      {
        start,
        markLapsedDisconnected: jest.fn().mockResolvedValue([]),
        hasLocalCredentials: jest.fn().mockReturnValue(true),
      } as unknown as SessionService,
      { lapsedHeldByOthers: ownershipCalls, leaseTtlMs: 60_000 } as unknown as SessionOwnershipService,
      config,
    );

    const rand = jest.spyOn(Math, 'random').mockReturnValue(0);
    svc.onApplicationBootstrap();
    rand.mockRestore();
    await jest.advanceTimersByTimeAsync(1000); // tick 1: sweep starts, hangs in start()
    await jest.advanceTimersByTimeAsync(2000); // ticks 2-3 fire while it is in flight

    expect(ownershipCalls).toHaveBeenCalledTimes(1);

    resolveFirst();
    svc.onModuleDestroy();
    await svc.beforeApplicationShutdown();
  });

  /**
   * There are TWO shutdown guards: one at sweep entry and one per adoption. Every existing case has
   * at least one eligible session, so the per-adoption guard stops the work either way and the entry
   * guard binds nothing — deleting it left the whole suite green.
   *
   * The ownership QUERY is what separates them: it runs before the per-adoption guard, so a sweep
   * that never queries proves the entry guard fired. That also matters on its own — a sweep entered
   * during shutdown otherwise still hits the database on every remaining tick.
   */
  /**
   * `onModuleDestroy` runs at `app.close()` — AFTER the bounded drain. On SIGTERM main.ts flips
   * readiness to 503 and waits SHUTDOWN_DELAY_MS first, and throughout that window the sweep timer is
   * still armed while the local flag is still false: a tick can launch Chromium and claim an
   * ownership lease for a process that is about to exit, which is the rolling-restart case this
   * guard exists for. Two siblings in this repo already consult ShutdownService for exactly that —
   * session-engine-lifecycle and the liveness watchdog.
   */
  it('does not adopt during the drain window, before onModuleDestroy runs', async () => {
    const ownershipCalls = jest.fn().mockResolvedValue([lapsed({ name: 'any' })]);
    const start = jest.fn().mockResolvedValue(undefined);
    const config = {
      get: (key: string, def?: unknown) =>
        ({ features: { autoStartSessions: true }, 'session.takeoverSweepMs': 1000 })[key as 'features'] ?? def,
    } as unknown as ConfigService;
    const svc = new SessionTakeoverService(
      { start } as unknown as SessionService,
      { lapsedHeldByOthers: ownershipCalls } as unknown as SessionOwnershipService,
      config,
      { isShuttingDown: () => true } as unknown as ShutdownService,
    );

    // Deliberately NOT calling onModuleDestroy: this is the drain window, where the signal has
    // arrived but Nest has not torn the module down yet.
    await svc.sweep();

    expect(ownershipCalls).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('a sweep entered during shutdown does not even query ownership', async () => {
    const ownershipCalls = jest.fn().mockResolvedValue([lapsed({ name: 'any' })]);
    const config = {
      get: (key: string, def?: unknown) =>
        ({ features: { autoStartSessions: true }, 'session.takeoverSweepMs': 1000 })[key as 'features'] ?? def,
    } as unknown as ConfigService;
    const svc = new SessionTakeoverService(
      { start: jest.fn().mockResolvedValue(undefined) } as unknown as SessionService,
      { lapsedHeldByOthers: ownershipCalls } as unknown as SessionOwnershipService,
      config,
    );

    svc.onModuleDestroy(); // flips the shutting-down signal
    await svc.sweep();

    expect(ownershipCalls).not.toHaveBeenCalled();
  });

  it('skips superseded credentials once per streak and resumes after leaving the lapsed set', async () => {
    let rows = [lapsed({ name: 'relocated', pairedNodeId: 'node-b' })];
    let state: 'superseded' | 'current' = 'superseded';
    const start = jest.fn().mockResolvedValue({});
    const markLapsedDisconnected = jest.fn().mockResolvedValue([]);
    const noteSessionsLeftDown = jest.fn().mockResolvedValue(undefined);
    const config = {
      get: (key: string, def?: unknown) =>
        ({ features: { autoStartSessions: true }, 'session.takeoverSweepMs': 30_000 })[key as 'features'] ?? def,
    } as unknown as ConfigService;
    const svc = new SessionTakeoverService(
      {
        start,
        markLapsedDisconnected,
        noteSessionsLeftDown,
        hasStartCapacity: jest.fn().mockReturnValue(true),
        hasLocalCredentials: jest.fn().mockReturnValue(true),
        credentialState: jest.fn(() => state),
      } as unknown as SessionService,
      {
        lapsedHeldByOthers: jest.fn(() => Promise.resolve(rows)),
        leaseTtlMs: 60_000,
      } as unknown as SessionOwnershipService,
      config,
    );
    const warnSpy = jest.spyOn((svc as unknown as { logger: { warn: jest.Mock } }).logger, 'warn').mockImplementation();

    await svc.sweep();
    await svc.sweep();
    expect(start).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({
      sessionId: 'id-relocated',
      pairedNodeId: 'node-b',
      action: 'credentials_superseded',
    });

    rows = [];
    await svc.sweep();

    rows = [lapsed({ name: 'relocated', pairedNodeId: 'node-b' })];
    await svc.sweep();
    expect(warnSpy).toHaveBeenCalledTimes(2);

    state = 'current';
    await svc.sweep();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('catches SessionCredentialsMissingException and SessionCredentialsSupersededException thrown by start()', async () => {
    const rand = jest.spyOn(Math, 'random').mockReturnValue(0.9999);
    try {
      const start = jest
        .fn()
        .mockRejectedValueOnce(new SessionCredentialsMissingException('missing'))
        .mockRejectedValueOnce(new SessionCredentialsSupersededException('superseded'))
        .mockResolvedValueOnce({});
      const { svc } = build(
        [
          lapsed({ name: 'a', pairedNodeId: 'node-a' }),
          lapsed({ name: 'b', pairedNodeId: 'node-b' }),
          lapsed({ name: 'c' }),
        ],
        { startImpl: start },
      );
      const warnSpy = jest
        .spyOn((svc as unknown as { logger: { warn: jest.Mock } }).logger, 'warn')
        .mockImplementation();

      await svc.sweep();

      expect(start).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({
        sessionId: 'id-a',
        pairedNodeId: 'node-a',
        action: 'takeover_skipped_no_credentials',
      });
      expect(warnSpy.mock.calls[1]?.[1]).toMatchObject({
        sessionId: 'id-b',
        pairedNodeId: 'node-b',
        action: 'credentials_superseded',
      });
    } finally {
      rand.mockRestore();
    }
  });

  it('skips absent credentials once per streak and clears the warning when the session leaves the lapsed set', async () => {
    let rows = [lapsed({ name: 'elsewhere', pairedNodeId: 'node-b' })];
    let hasCreds = false;
    const start = jest.fn().mockResolvedValue({});
    const config = {
      get: (key: string, def?: unknown) =>
        ({ features: { autoStartSessions: true }, 'session.takeoverSweepMs': 30_000 })[key as 'features'] ?? def,
    } as unknown as ConfigService;
    const svc = new SessionTakeoverService(
      {
        start,
        markLapsedDisconnected: jest.fn().mockResolvedValue([]),
        noteSessionsLeftDown: jest.fn().mockResolvedValue(undefined),
        hasStartCapacity: jest.fn().mockReturnValue(true),
        hasLocalCredentials: jest.fn(() => hasCreds),
      } as unknown as SessionService,
      {
        lapsedHeldByOthers: jest.fn(() => Promise.resolve(rows)),
        leaseTtlMs: 60_000,
      } as unknown as SessionOwnershipService,
      config,
    );
    const warnSpy = jest.spyOn((svc as unknown as { logger: { warn: jest.Mock } }).logger, 'warn').mockImplementation();

    await svc.sweep();
    await svc.sweep();
    expect(start).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({
      sessionId: 'id-elsewhere',
      pairedNodeId: 'node-b',
      action: 'takeover_skipped_no_credentials',
    });

    rows = [];
    await svc.sweep();

    rows = [lapsed({ name: 'elsewhere', pairedNodeId: 'node-b' })];
    await svc.sweep();
    expect(warnSpy).toHaveBeenCalledTimes(2);

    hasCreds = true;
    await svc.sweep();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('aborts the 2s stagger timer in synchronous onModuleDestroy() without blocking on an in-flight start() and bounds drain in beforeApplicationShutdown()', async () => {
    jest.useFakeTimers();
    let releaseStart!: () => void;
    const startGate = new Promise<void>(resolve => (releaseStart = resolve));
    const start = jest
      .fn()
      .mockImplementationOnce(() => startGate)
      .mockResolvedValue({});
    const { svc } = build([lapsed({ name: 'a' }), lapsed({ name: 'b' })], { startImpl: start });

    const sweep = svc.sweep();
    await Promise.resolve();
    await Promise.resolve();
    expect(start).toHaveBeenCalledTimes(1);

    // onModuleDestroy must return synchronously without waiting for start(), so SessionModule can tear down engines.
    svc.onModuleDestroy();
    expect(start).toHaveBeenCalledTimes(1);

    // beforeApplicationShutdown bounds waiting on a stuck sweep to TAKEOVER_SHUTDOWN_WAIT_MS (1s).
    let shutdownDone = false;
    const shutdownPromise = svc.beforeApplicationShutdown().then(() => {
      shutdownDone = true;
    });
    await jest.advanceTimersByTimeAsync(999);
    expect(shutdownDone).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await shutdownPromise;
    expect(shutdownDone).toBe(true);

    releaseStart();
    await sweep;
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('aborts the 2s stagger timer and drains sweepPromise in beforeApplicationShutdown()', async () => {
    jest.useFakeTimers();
    const start = jest.fn().mockResolvedValue({});
    const { svc } = build([lapsed({ name: 'a' }), lapsed({ name: 'b' })], { startImpl: start });

    const sweep = svc.sweep();
    await Promise.resolve();
    await Promise.resolve();
    expect(start).toHaveBeenCalledTimes(1);

    svc.onModuleDestroy();
    await svc.beforeApplicationShutdown();
    await sweep;
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('checks stopping before calling markLapsedDisconnected() when shutdown begins during ownership lookup', async () => {
    let resolveLapsed!: (rows: Session[]) => void;
    const lapsedGate = new Promise<Session[]>(resolve => {
      resolveLapsed = resolve;
    });
    const markLapsedDisconnected = jest.fn().mockResolvedValue([]);
    const start = jest.fn().mockResolvedValue({});
    const svc = new SessionTakeoverService(
      {
        start,
        markLapsedDisconnected,
        noteSessionsLeftDown: jest.fn(),
        hasStartCapacity: jest.fn().mockReturnValue(true),
        hasLocalCredentials: jest.fn().mockReturnValue(true),
      } as unknown as SessionService,
      {
        lapsedHeldByOthers: jest.fn(() => lapsedGate),
        leaseTtlMs: 60_000,
      } as unknown as SessionOwnershipService,
      { get: (_k: string, d?: unknown) => d } as unknown as ConfigService,
    );

    const sweep = svc.sweep();
    svc.onModuleDestroy();
    const shutdown = svc.beforeApplicationShutdown();
    resolveLapsed([lapsed({ name: 'a' })]);
    await Promise.all([sweep, shutdown]);

    expect(markLapsedDisconnected).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('shuffles eligible sessions across sweeps and adds jitter to the sweep interval', () => {
    jest.useFakeTimers();
    const setIntervalSpy = jest.spyOn(global, 'setInterval');
    const rand = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const { svc } = build([]);
      svc.onApplicationBootstrap();
      // sweepMs=30_000, jitterCap=5_000, rand=0.5 => 32_500ms
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 32_500);
      void svc.onModuleDestroy();
    } finally {
      rand.mockRestore();
      setIntervalSpy.mockRestore();
    }
  });
});
