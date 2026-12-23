import {
  SessionLivenessWatchdog,
  SESSION_WATCHDOG_INTERVAL_MS,
  SESSION_WATCHDOG_MAX_FAILURES,
  SESSION_WATCHDOG_PROBE_TIMEOUT_MS,
  SESSION_WATCHDOG_SLOW_PROBE_MS,
} from './session-liveness-watchdog.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineStatus, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import type { ShutdownService } from '../../common/services/shutdown.service';
import { LoggerService } from '../../common/services/logger.service';

type FakeEngine = {
  getStatus: jest.Mock;
  probeLiveness?: jest.Mock;
};

const engineOf = (status: EngineStatus, probe?: jest.Mock): FakeEngine => ({
  getStatus: jest.fn().mockReturnValue(status),
  ...(probe ? { probeLiveness: probe } : {}),
});

describe('SessionLivenessWatchdog', () => {
  let engines: EngineRegistry;
  let onDead: jest.Mock;
  let watchdog: SessionLivenessWatchdog;

  const failuresOf = (w: SessionLivenessWatchdog): Map<string, number> =>
    (w as unknown as { failures: Map<string, number> }).failures;

  beforeEach(() => {
    engines = new EngineRegistry();
    onDead = jest.fn().mockResolvedValue(undefined);
    watchdog = new SessionLivenessWatchdog(engines);
  });

  afterEach(() => {
    watchdog.stop();
  });

  describe('probe eligibility', () => {
    it('treats a READY engine that answers as alive', async () => {
      const probe = jest.fn().mockResolvedValue(true);
      const engine = engineOf(EngineStatus.READY, probe);
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      watchdog.start(onDead);

      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);

      expect(probe).toHaveBeenCalled();
      expect(onDead).not.toHaveBeenCalled();
    });

    it('skips a non-READY engine entirely (owned by the QR/reconnect flows)', async () => {
      const probe = jest.fn().mockResolvedValue(false);
      const engine = engineOf(EngineStatus.INITIALIZING, probe);
      engines.set('s1', engine as unknown as IWhatsAppEngine);

      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);

      expect(probe).not.toHaveBeenCalled();
    });

    it('clears failures accrued in a previous READY stretch when the status leaves READY', async () => {
      const engine = engineOf(EngineStatus.READY, jest.fn().mockResolvedValue(false));
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
      expect(failuresOf(watchdog).get('s1')).toBe(1);

      engine.getStatus.mockReturnValue(EngineStatus.DISCONNECTED);
      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);

      expect(failuresOf(watchdog).has('s1')).toBe(false);
    });

    it('skips an engine without probeLiveness (relies on engine events alone)', async () => {
      const engine = engineOf(EngineStatus.READY);
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      watchdog.start(onDead);

      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);

      expect(onDead).not.toHaveBeenCalled();
      expect(failuresOf(watchdog).has('s1')).toBe(false);
    });
  });

  describe('failure threshold', () => {
    it(`treats the session as dead after ${SESSION_WATCHDOG_MAX_FAILURES} consecutive failures`, async () => {
      const engine = engineOf(EngineStatus.READY, jest.fn().mockResolvedValue(false));
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      watchdog.start(onDead);

      for (let i = 0; i < SESSION_WATCHDOG_MAX_FAILURES; i++) {
        await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
      }

      expect(onDead).toHaveBeenCalledTimes(1);
      expect(onDead).toHaveBeenCalledWith('s1', engine, 'liveness probe failed (watchdog)');
    });

    it('does not act on a single failure', async () => {
      const engine = engineOf(EngineStatus.READY, jest.fn().mockResolvedValue(false));
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      watchdog.start(onDead);

      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);

      expect(onDead).not.toHaveBeenCalled();
      expect(failuresOf(watchdog).get('s1')).toBe(1);
    });

    it('resets the streak on a successful probe, so failures must be CONSECUTIVE', async () => {
      const probe = jest.fn().mockResolvedValue(false);
      const engine = engineOf(EngineStatus.READY, probe);
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      watchdog.start(onDead);

      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
      probe.mockResolvedValue(true);
      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
      probe.mockResolvedValue(false);
      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);

      expect(onDead).not.toHaveBeenCalled();
    });

    it('counts a probe that rejects as a failure', async () => {
      const engine = engineOf(EngineStatus.READY, jest.fn().mockRejectedValue(new Error('socket gone')));
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      watchdog.start(onDead);

      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);

      expect(failuresOf(watchdog).get('s1')).toBe(1);
    });

    it('counts a hung probe as a failure once the deadline passes', async () => {
      jest.useFakeTimers();
      try {
        // A wedged connection can hang the probe itself; without the race the tick would stall.
        const engine = engineOf(EngineStatus.READY, jest.fn().mockReturnValue(new Promise<boolean>(() => {})));
        engines.set('s1', engine as unknown as IWhatsAppEngine);
        watchdog.start(onDead);

        const pending = watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_PROBE_TIMEOUT_MS);
        await pending;

        expect(failuresOf(watchdog).get('s1')).toBe(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('slow answers', () => {
    /** Probe an engine that answers alive after `ms`, and return the slow-answer warnings it left. */
    const slowWarningsAfter = async (ms: number): Promise<unknown[]> => {
      jest.useFakeTimers();
      const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const probe = jest.fn(() => new Promise<boolean>(resolve => setTimeout(() => resolve(true), ms)));
        const engine = engineOf(EngineStatus.READY, probe);
        engines.set('s1', engine as unknown as IWhatsAppEngine);

        const pending = watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
        await jest.advanceTimersByTimeAsync(ms);
        await pending;

        return warn.mock.calls
          .map(([, meta]) => meta as { action?: string } | undefined)
          .filter(meta => meta?.action === 'watchdog_probe_slow');
      } finally {
        warn.mockRestore();
        jest.useRealTimers();
      }
    };

    it('logs a live answer that took the slow threshold, with the time taken', async () => {
      expect(await slowWarningsAfter(SESSION_WATCHDOG_SLOW_PROBE_MS)).toEqual([
        { sessionId: 's1', durationMs: SESSION_WATCHDOG_SLOW_PROBE_MS, action: 'watchdog_probe_slow' },
      ]);
    });

    it('stays silent for a live answer just under the threshold', async () => {
      expect(await slowWarningsAfter(SESSION_WATCHDOG_SLOW_PROBE_MS - 1)).toEqual([]);
    });
  });

  // A synchronous database read, a long collection or a suspended host holds the whole process: a probe taken then
  // times out whatever the page does, and two of them once disconnected a healthy session.
  describe('a probe the gateway itself was held up during', () => {
    /** Run `body` with fake timers and the warnings it left, by their action. */
    const withWarnings = async (body: () => Promise<void>): Promise<string[]> => {
      jest.useFakeTimers();
      const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
      try {
        await body();
        return warn.mock.calls.map(([, meta]) => String((meta as { action?: string } | undefined)?.action));
      } finally {
        watchdog.stop();
        warn.mockRestore();
        jest.useRealTimers();
      }
    };

    /** An engine one failure short of dead, answering `false` after holding the process for `ms`. */
    const heldFailure = (ms: number): FakeEngine => {
      const engine = engineOf(
        EngineStatus.READY,
        jest.fn(() => {
          // The clock moves on and no timer runs, as when the event loop is held.
          jest.setSystemTime(Date.now() + ms);
          return Promise.resolve(false);
        }),
      );
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      watchdog.start(onDead);
      failuresOf(watchdog).set('s1', SESSION_WATCHDOG_MAX_FAILURES - 1);
      return engine;
    };

    it('does not count a failed probe', async () => {
      const actions = await withWarnings(async () => {
        const engine = heldFailure(5_000 + 500);
        await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
        expect(failuresOf(watchdog).get('s1')).toBe(SESSION_WATCHDOG_MAX_FAILURES - 1);
      });

      expect(onDead).not.toHaveBeenCalled();
      expect(actions).toEqual(['watchdog_probe_inconclusive']);
    });

    it('counts a failed probe the process was only briefly held during', async () => {
      await withWarnings(async () => {
        const engine = heldFailure(4_000);
        await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
      });

      expect(onDead).toHaveBeenCalledTimes(1);
    });

    it('does not count a hung probe whose deadline passed while the process was held', async () => {
      const actions = await withWarnings(async () => {
        const engine = engineOf(EngineStatus.READY, jest.fn().mockReturnValue(new Promise<boolean>(() => {})));
        engines.set('s1', engine as unknown as IWhatsAppEngine);
        watchdog.start(onDead);
        failuresOf(watchdog).set('s1', SESSION_WATCHDOG_MAX_FAILURES - 1);

        const pending = watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
        jest.setSystemTime(Date.now() + 30_000);
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_PROBE_TIMEOUT_MS);
        await pending;
        expect(jest.getTimerCount()).toBe(1);
      });

      expect(onDead).not.toHaveBeenCalled();
      expect(actions).toEqual(['watchdog_probe_inconclusive']);
    });
  });

  describe('ACTION_REQUIRED is observe-only', () => {
    it('probes the engine but never acts on a failure (the status is operator-owned)', async () => {
      const probe = jest.fn().mockResolvedValue(false);
      const engine = engineOf(EngineStatus.ACTION_REQUIRED, probe);
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      watchdog.start(onDead);

      for (let i = 0; i < SESSION_WATCHDOG_MAX_FAILURES + 3; i++) {
        await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
      }

      expect(probe).toHaveBeenCalled();
      // Acting here would silently drop the very status asking for attention.
      expect(onDead).not.toHaveBeenCalled();
      expect(failuresOf(watchdog).get('s1')).toBeGreaterThan(SESSION_WATCHDOG_MAX_FAILURES);
    });

    it('clears the observe-only count when the probe answers again', async () => {
      const probe = jest.fn().mockResolvedValue(false);
      const engine = engineOf(EngineStatus.ACTION_REQUIRED, probe);
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      watchdog.start(onDead);

      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
      probe.mockResolvedValue(true);
      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);

      expect(failuresOf(watchdog).has('s1')).toBe(false);
    });
  });

  describe('stale results', () => {
    it.each([EngineStatus.ACTION_REQUIRED, EngineStatus.DISCONNECTED])(
      'drops a pending READY result when status changes to %s',
      async status => {
        let settle: (alive: boolean) => void = () => undefined;
        const probe = jest
          .fn()
          .mockResolvedValueOnce(false)
          .mockImplementationOnce(
            () =>
              new Promise<boolean>(resolve => {
                settle = resolve;
              }),
          );
        const engine = engineOf(EngineStatus.READY, probe);
        engines.set('s1', engine as unknown as IWhatsAppEngine);
        watchdog.start(onDead);
        await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
        const pending = watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
        engine.getStatus.mockReturnValue(status);
        settle(false);
        await pending;

        expect(onDead).not.toHaveBeenCalled();
        expect(failuresOf(watchdog).has('s1')).toBe(false);
        engine.getStatus.mockReturnValue(EngineStatus.READY);
        probe.mockResolvedValue(false);
        await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
        expect(onDead).not.toHaveBeenCalled();
        expect(failuresOf(watchdog).get('s1')).toBe(1);
      },
    );

    it('drops a timed-out READY probe after operator action becomes necessary', async () => {
      jest.useFakeTimers();
      try {
        const probe = jest
          .fn()
          .mockResolvedValueOnce(false)
          .mockImplementationOnce(() => new Promise<boolean>(() => undefined));
        const engine = engineOf(EngineStatus.READY, probe);
        engines.set('s1', engine as unknown as IWhatsAppEngine);
        watchdog.start(onDead);
        await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
        const pending = watchdog.probe('s1', engine as unknown as IWhatsAppEngine);
        engine.getStatus.mockReturnValue(EngineStatus.ACTION_REQUIRED);
        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_PROBE_TIMEOUT_MS);
        await pending;
        expect(onDead).not.toHaveBeenCalled();
        expect(failuresOf(watchdog).has('s1')).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });

    it('ignores a probe result for an engine superseded while it was in flight', async () => {
      const engine = engineOf(EngineStatus.READY, jest.fn().mockResolvedValue(false));
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      watchdog.start(onDead);
      failuresOf(watchdog).set('s1', SESSION_WATCHDOG_MAX_FAILURES - 1);

      // A stop()/restart replaces the engine before the probe settles.
      engines.set('s1', engineOf(EngineStatus.READY) as unknown as IWhatsAppEngine);
      await watchdog.probe('s1', engine as unknown as IWhatsAppEngine);

      expect(onDead).not.toHaveBeenCalled();
    });
  });

  describe('lifecycle', () => {
    it('probes every live engine on each tick', async () => {
      jest.useFakeTimers();
      try {
        const a = engineOf(EngineStatus.READY, jest.fn().mockResolvedValue(true));
        const b = engineOf(EngineStatus.READY, jest.fn().mockResolvedValue(true));
        engines.set('a', a as unknown as IWhatsAppEngine);
        engines.set('b', b as unknown as IWhatsAppEngine);
        watchdog.start(onDead);

        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS);

        expect(a.probeLiveness).toHaveBeenCalled();
        expect(b.probeLiveness).toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('is idempotent: a second start does not add a second interval', () => {
      jest.useFakeTimers();
      try {
        watchdog.start(onDead);
        watchdog.start(onDead);

        expect(jest.getTimerCount()).toBe(1);
      } finally {
        watchdog.stop();
        jest.useRealTimers();
      }
    });

    it('stop() clears the interval and the accrued failures, and is safe to call twice', () => {
      jest.useFakeTimers();
      try {
        watchdog.start(onDead);
        failuresOf(watchdog).set('s1', 1);

        watchdog.stop();
        watchdog.stop();

        expect(jest.getTimerCount()).toBe(0);
        expect(failuresOf(watchdog).size).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('skips the whole tick while shutting down (a reconnect would race teardown)', async () => {
      jest.useFakeTimers();
      const shutdown = { isShuttingDown: () => true } as unknown as ShutdownService;
      const draining = new SessionLivenessWatchdog(engines, shutdown);
      try {
        const engine = engineOf(EngineStatus.READY, jest.fn().mockResolvedValue(false));
        engines.set('s1', engine as unknown as IWhatsAppEngine);
        draining.start(onDead);

        await jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS);

        expect(engine.probeLiveness).not.toHaveBeenCalled();
      } finally {
        draining.stop();
        jest.useRealTimers();
      }
    });

    it('clear() forgets one session without disturbing another', () => {
      failuresOf(watchdog).set('s1', 1);
      failuresOf(watchdog).set('s2', 1);

      watchdog.clear('s1');

      expect(failuresOf(watchdog).has('s1')).toBe(false);
      expect(failuresOf(watchdog).get('s2')).toBe(1);
    });

    it('a failing probe never throws into the timer', async () => {
      jest.useFakeTimers();
      try {
        const engine = engineOf(EngineStatus.READY, jest.fn().mockResolvedValue(false));
        engines.set('s1', engine as unknown as IWhatsAppEngine);
        watchdog.start(() => Promise.reject(new Error('disconnect handler blew up')));

        await expect(
          jest.advanceTimersByTimeAsync(SESSION_WATCHDOG_INTERVAL_MS * (SESSION_WATCHDOG_MAX_FAILURES + 1)),
        ).resolves.not.toThrow();
      } finally {
        jest.useRealTimers();
      }
    });

    it('re-checks isShuttingDown after probeLiveness awaits and skips DISCONNECTED on shutdown', async () => {
      let shuttingDown = false;
      const shutdownService = { isShuttingDown: () => shuttingDown } as unknown as ShutdownService;
      const wd = new SessionLivenessWatchdog(engines, shutdownService);
      const deadCb = jest.fn().mockResolvedValue(undefined);
      wd.start(deadCb);

      let resolveProbe!: (alive: boolean) => void;
      const engine = engineOf(
        EngineStatus.READY,
        jest.fn(() => new Promise<boolean>(res => (resolveProbe = res))),
      );
      engines.set('s1', engine as unknown as IWhatsAppEngine);
      failuresOf(wd).set('s1', SESSION_WATCHDOG_MAX_FAILURES - 1);

      const probing = wd.probe('s1', engine as unknown as IWhatsAppEngine);
      await Promise.resolve();
      shuttingDown = true;
      resolveProbe(false);
      await probing;

      expect(deadCb).not.toHaveBeenCalled();
    });
  });
});
