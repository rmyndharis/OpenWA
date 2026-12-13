import type { Client } from 'whatsapp-web.js';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import type { createLogger } from '../../common/services/logger.service';
import type { WhatsAppWebJsConfig } from './whatsapp-web-js.adapter';
import {
  WwebjsOnboardingWatcher,
  collectDialogDiagnostics,
  probeOnboardingModal,
  type WwebjsOnboardingWatcherHost,
} from './wwebjs-onboarding';

describe('WwebjsOnboardingWatcher teardown mid-probe', () => {
  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function makeHarness(evaluate: jest.Mock) {
    let status = EngineStatus.READY;
    let tearingDown = false;
    let disconnectReported = false;
    const onActionRequired = jest.fn();
    const log = jest.fn();
    const warn = jest.fn();
    const logger = {
      log,
      warn,
      error: jest.fn(),
      debug: jest.fn(),
    } as unknown as ReturnType<typeof createLogger>;
    const client = { pupPage: { evaluate } } as unknown as Client;
    const host: WwebjsOnboardingWatcherHost = {
      logger,
      config: { sessionId: 'sess-onboard' } as WhatsAppWebJsConfig,
      getClient: () => client,
      getStatus: () => status,
      setStatus: next => {
        status = next;
      },
      isTearingDown: () => tearingDown,
      isDisconnectReported: () => disconnectReported,
      getCallbacks: () => ({ onActionRequired }),
    };
    const watcher = new WwebjsOnboardingWatcher(host);
    return {
      watcher,
      log,
      warn,
      onActionRequired,
      getStatus: () => status,
      setStatus: (next: EngineStatus) => {
        status = next;
      },
      setTearingDown: (next: boolean) => {
        tearingDown = next;
      },
      setDisconnectReported: (next: boolean) => {
        disconnectReported = next;
      },
    };
  }

  it('cancels the active probe timer and skips collectDialogDiagnostics when cleared mid-probe', async () => {
    let resolveProbe!: (value: { modalPresent: boolean; dismissed: boolean }) => void;
    const evaluate = jest.fn((fn: unknown) => {
      if (fn === probeOnboardingModal) {
        return new Promise<{ modalPresent: boolean; dismissed: boolean }>(resolve => {
          resolveProbe = resolve;
        });
      }
      return Promise.resolve([{ heading: 'Unexpected', buttons: ['OK'] }]);
    });

    const { watcher, warn } = makeHarness(evaluate);
    watcher.startOnboardingWatcher();

    // First tick fires at 5s, arming the next watcher tick timer AND the active probe timeout timer.
    jest.advanceTimersByTime(5_000);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledWith(probeOnboardingModal, expect.any(Object));
    expect(jest.getTimerCount()).toBe(2);

    // Teardown mid-probe must cancel both the loop timer and the active runBounded probe timer.
    watcher.clearOnboardingWatcher();
    expect(jest.getTimerCount()).toBe(0);

    // Even if the in-flight page.evaluate settles afterwards, diagnostics must never run.
    resolveProbe({ modalPresent: false, dismissed: false });
    await flushMicrotasks();

    expect(evaluate.mock.calls.filter((call: unknown[]) => call[0] === collectDialogDiagnostics)).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('skips collectDialogDiagnostics and dismissed accounting if teardown or disconnect starts before probe resolves', async () => {
    let resolveProbe!: (value: { modalPresent: boolean; dismissed: boolean }) => void;
    const evaluate = jest.fn((fn: unknown) => {
      if (fn === probeOnboardingModal) {
        return new Promise<{ modalPresent: boolean; dismissed: boolean }>(resolve => {
          resolveProbe = resolve;
        });
      }
      return Promise.resolve([{ heading: 'Dialog', buttons: ['Continue'] }]);
    });

    const h1 = makeHarness(evaluate);
    h1.watcher.startOnboardingWatcher();
    jest.advanceTimersByTime(5_000);
    h1.setTearingDown(true);
    resolveProbe({ modalPresent: false, dismissed: false });
    await flushMicrotasks();
    expect(evaluate.mock.calls.filter((call: unknown[]) => call[0] === collectDialogDiagnostics)).toHaveLength(0);
    h1.watcher.clearOnboardingWatcher();

    evaluate.mockClear();
    const h2 = makeHarness(evaluate);
    (h2.watcher as unknown as { onboardingClickRun: number }).onboardingClickRun = 5;
    h2.watcher.startOnboardingWatcher();
    jest.advanceTimersByTime(5_000);
    h2.setDisconnectReported(true);
    resolveProbe({ modalPresent: true, dismissed: true });
    await flushMicrotasks();
    expect(h2.log).not.toHaveBeenCalled();
    expect(h2.onActionRequired).not.toHaveBeenCalled();
    expect(h2.getStatus()).toBe(EngineStatus.READY);
    h2.watcher.clearOnboardingWatcher();
  });

  it('cancels the diagnostics timer and suppresses warning when cleared mid-collectDialogDiagnostics', async () => {
    let resolveDiagnostics!: (value: Array<{ heading: string | null; buttons: string[] }>) => void;
    const evaluate = jest.fn((fn: unknown) => {
      if (fn === probeOnboardingModal) {
        return Promise.resolve({ modalPresent: false, dismissed: false });
      }
      return new Promise<Array<{ heading: string | null; buttons: string[] }>>(resolve => {
        resolveDiagnostics = resolve;
      });
    });

    const { watcher, warn } = makeHarness(evaluate);
    watcher.startOnboardingWatcher();

    jest.advanceTimersByTime(5_000);
    await flushMicrotasks();

    expect(evaluate.mock.calls.filter((call: unknown[]) => call[0] === collectDialogDiagnostics)).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(2);

    watcher.clearOnboardingWatcher();
    expect(jest.getTimerCount()).toBe(0);

    resolveDiagnostics([{ heading: 'Other language', buttons: ['Continuar'] }]);
    await flushMicrotasks();

    expect(warn).not.toHaveBeenCalled();
  });
});
