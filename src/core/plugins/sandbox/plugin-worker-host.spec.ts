import { MessageChannel } from 'worker_threads';
import {
  PluginWorkerHost,
  SANDBOX_MAX_QUEUED_HOOK_BYTES,
  SANDBOX_MAX_QUEUED_HOOKS,
  SANDBOX_PACED_HOOK_LANES,
  computeSendArgsDigest,
  pacedHookLane,
} from './plugin-worker-host';
import {
  PluginWorkerChannel,
  HostToWorkerMessage,
  WorkerToHostMessage,
  SANDBOX_MAX_INFLIGHT_CAPS,
  SANDBOX_MAX_PENDING_CAPS,
} from './protocol';
import { WorkerCapabilityClient } from './worker-capability';
import { WorkerHookRegistry } from './worker-hooks';
import { WebhookRegistry } from './worker-webhooks';
import { HookManager } from '../../hooks/hook-manager.service';
import { HookEvent } from '../../hooks/hook.interfaces';
import type { SearchResults } from '../../../modules/search/search.types';
import { leastCpuMsAsync } from '../../../../test/helpers/cpu-time';

/** In-memory channel double: records what the host posts, lets the test push worker replies back. */
class FakeChannel implements PluginWorkerChannel {
  sent: HostToWorkerMessage[] = [];
  terminated = false;
  private onMsg?: (m: WorkerToHostMessage) => void;
  private onExitCb?: (code: number) => void;

  postMessage(message: HostToWorkerMessage): void {
    this.sent.push(message);
  }
  onMessage(handler: (message: WorkerToHostMessage) => void): void {
    this.onMsg = handler;
  }
  onExit(handler: (code: number) => void): void {
    this.onExitCb = handler;
  }
  terminate(): Promise<void> {
    this.terminated = true;
    return Promise.resolve();
  }

  // test triggers
  reply(message: WorkerToHostMessage): void {
    this.onMsg?.(message);
  }
  crash(code = 1): void {
    this.onExitCb?.(code);
  }
  last(): HostToWorkerMessage {
    return this.sent[this.sent.length - 1];
  }
}

const lastLifecycle = (ch: FakeChannel) => ch.last() as Extract<HostToWorkerMessage, { kind: 'lifecycle' }>;

describe('PluginWorkerHost', () => {
  it('drops a malformed worker message instead of throwing out of the channel listener', async () => {
    // Plugin code can post to parentPort directly; a throw here would be an uncaught exception in the host.
    const ch = new FakeChannel();
    const onLog = jest.fn(() => {
      throw new TypeError('logger[level] is not a function');
    });
    const host = new PluginWorkerHost(ch, undefined, undefined, undefined, onLog);
    const p = host.load('/p/index.js');

    expect(() => ch.reply(null as unknown as WorkerToHostMessage)).not.toThrow();
    expect(() => ch.reply({ kind: 'log', level: 'log', message: 'x' })).not.toThrow();
    expect(onLog).toHaveBeenCalledTimes(1);

    // The host keeps serving the worker afterwards.
    ch.reply({ kind: 'ready' });
    await expect(p).resolves.toBeUndefined();
  });

  it('posts a load message and resolves load() when the worker reports ready', async () => {
    const ch = new FakeChannel();
    const host = new PluginWorkerHost(ch);

    const p = host.load('/plugins/demo/index.js');
    expect(ch.last()).toEqual({ kind: 'load', mainPath: '/plugins/demo/index.js' });

    ch.reply({ kind: 'ready' });
    await expect(p).resolves.toBeUndefined();
  });

  it('rejects load() when the worker errors before becoming ready', async () => {
    const ch = new FakeChannel();
    const host = new PluginWorkerHost(ch);

    const p = host.load('/plugins/broken/index.js');
    ch.reply({ kind: 'error', error: 'Cannot find module' });

    await expect(p).rejects.toThrow('Cannot find module');
  });

  it('runLifecycle() sends a correlated id and resolves on a matching ok result', async () => {
    const ch = new FakeChannel();
    const host = new PluginWorkerHost(ch);
    void host.load('/p/index.js');
    ch.reply({ kind: 'ready' });

    const p = host.runLifecycle('onEnable');
    const msg = lastLifecycle(ch);
    expect(msg.kind).toBe('lifecycle');
    expect(msg.method).toBe('onEnable');

    ch.reply({ kind: 'lifecycle-result', id: msg.id, ok: true });
    await expect(p).resolves.toBeUndefined();
  });

  it('runLifecycle() rejects on an error result, surfacing the worker error message', async () => {
    const ch = new FakeChannel();
    const host = new PluginWorkerHost(ch);
    void host.load('/p/index.js');
    ch.reply({ kind: 'ready' });

    const p = host.runLifecycle('onEnable');
    ch.reply({ kind: 'lifecycle-result', id: lastLifecycle(ch).id, ok: false, error: 'onEnable threw' });

    await expect(p).rejects.toThrow('onEnable threw');
  });

  it('correlates concurrent lifecycle calls by id (no cross-resolution)', async () => {
    const ch = new FakeChannel();
    const host = new PluginWorkerHost(ch);
    void host.load('/p/index.js');
    ch.reply({ kind: 'ready' });

    const enable = host.runLifecycle('onEnable');
    const enableId = lastLifecycle(ch).id;
    const disable = host.runLifecycle('onDisable');
    const disableId = lastLifecycle(ch).id;
    expect(disableId).not.toBe(enableId);

    // Resolve the second call first; the first must stay pending.
    ch.reply({ kind: 'lifecycle-result', id: disableId, ok: true });
    await expect(disable).resolves.toBeUndefined();
    ch.reply({ kind: 'lifecycle-result', id: enableId, ok: true });
    await expect(enable).resolves.toBeUndefined();
  });

  it('rejects all pending calls when the worker exits unexpectedly', async () => {
    const ch = new FakeChannel();
    const host = new PluginWorkerHost(ch);
    void host.load('/p/index.js');
    ch.reply({ kind: 'ready' });

    const p = host.runLifecycle('onEnable');
    ch.crash(1);

    await expect(p).rejects.toThrow(/exit/i);
  });

  // A worker that dies from an exception after it enabled reports the real reason as an error message
  // just before it exits: with no load() waiting, the exit used to be all the host kept.
  describe('the error a worker reports before it exits', () => {
    const hostWithExit = (ch: FakeChannel, onExit: jest.Mock): PluginWorkerHost =>
      new PluginWorkerHost(ch, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onExit);

    it('is named by the rejection of a call the exit drains and by the exit callback', async () => {
      const ch = new FakeChannel();
      const onExit = jest.fn();
      const host = hostWithExit(ch, onExit);
      void host.load('/p/index.js');
      ch.reply({ kind: 'ready' });
      const p = host.runLifecycle('onEnable');

      ch.reply({ kind: 'error', error: 'boom: relay answered 500' });
      ch.crash(1);

      await expect(p).rejects.toThrow('plugin worker exited unexpectedly (code 1): boom: relay answered 500');
      expect(onExit).toHaveBeenCalledWith(1, false, 'boom: relay answered 500');
    });

    it('is cut to one bounded line, since the plugin chose it', () => {
      const ch = new FakeChannel();
      const onExit = jest.fn();
      hostWithExit(ch, onExit);

      ch.reply({ kind: 'error', error: `first\nsecond ${'x'.repeat(2000)}` });
      ch.crash(1);

      const reason = (onExit.mock.calls[0] as [number, boolean, string])[2];
      expect(reason.startsWith('first second x')).toBe(true);
      expect(reason.length).toBeLessThanOrEqual(500);
    });

    it('leaves the message and the callback as they were when the worker reported nothing', async () => {
      const ch = new FakeChannel();
      const onExit = jest.fn();
      const host = hostWithExit(ch, onExit);
      void host.load('/p/index.js');
      ch.reply({ kind: 'ready' });
      const p = host.runLifecycle('onEnable');

      ch.crash(1);

      await expect(p).rejects.toThrow(/^plugin worker exited unexpectedly \(code 1\)$/);
      expect(onExit).toHaveBeenCalledWith(1, false, undefined);
    });
  });

  it('terminate() terminates the underlying channel', async () => {
    const ch = new FakeChannel();
    const host = new PluginWorkerHost(ch);

    await host.terminate();
    expect(ch.terminated).toBe(true);
  });

  describe('capability requests from the worker', () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it('dispatches a cap request and posts the result back', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ messageId: 'wamid' });
      new PluginWorkerHost(ch, dispatcher);

      ch.reply({ kind: 'cap', id: 5, verb: 'messages.sendText', args: ['s1', 'c1', 'hi'] });
      await flush();

      expect(dispatcher).toHaveBeenCalledWith(
        'messages.sendText',
        ['s1', 'c1', 'hi'],
        undefined,
        expect.any(AbortSignal),
      );
      expect(ch.sent).toContainEqual({ kind: 'cap-result', id: 5, ok: true, result: { messageId: 'wamid' } });
    });

    it('posts an error cap-result when the dispatcher rejects (e.g. permission denied)', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockRejectedValue(new Error('missing permission'));
      new PluginWorkerHost(ch, dispatcher);

      ch.reply({ kind: 'cap', id: 7, verb: 'messages.sendText', args: [] });
      await flush();

      expect(ch.sent).toContainEqual({ kind: 'cap-result', id: 7, ok: false, error: 'missing permission' });
    });

    it('fails a cap request when no dispatcher is configured', async () => {
      const ch = new FakeChannel();
      new PluginWorkerHost(ch);

      ch.reply({ kind: 'cap', id: 9, verb: 'messages.sendText', args: [] });
      await flush();

      expect(ch.sent.find(m => m.kind === 'cap-result')).toMatchObject({ id: 9, ok: false });
    });

    it('rejects a cap request over the in-flight limit and recovers after the in-flight one settles', async () => {
      const ch = new FakeChannel();
      let resolveFirst: (v: unknown) => void = () => undefined;
      const dispatcher = jest
        .fn()
        .mockImplementationOnce(() => new Promise(r => (resolveFirst = r))) // first cap hangs, holding the slot
        .mockResolvedValue({ ok: true });
      // maxInFlightCaps = 1 (7th positional arg)
      new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, undefined, 1);

      ch.reply({ kind: 'cap', id: 1, verb: 'messages.sendText', args: [] }); // takes the only slot
      await flush();
      ch.reply({ kind: 'cap', id: 2, verb: 'messages.sendText', args: [] }); // over the limit
      await flush();

      expect(dispatcher).toHaveBeenCalledTimes(1); // the over-limit cap is rejected before dispatch
      const rejected = ch.sent.find(m => m.kind === 'cap-result' && m.id === 2) as
        { ok: boolean; error?: string } | undefined;
      expect(rejected?.ok).toBe(false);
      expect(rejected?.error).toMatch(/too many concurrent/);

      resolveFirst({ ok: true }); // free the slot
      await flush();
      ch.reply({ kind: 'cap', id: 3, verb: 'messages.sendText', args: [] });
      await flush();

      expect(dispatcher).toHaveBeenCalledTimes(2); // slot released → a fresh cap dispatches
      const ok3 = ch.sent.find(m => m.kind === 'cap-result' && m.id === 3) as { ok: boolean } | undefined;
      expect(ok3?.ok).toBe(true);
    });
  });

  describe('capability call host timeout', () => {
    // Microtask-only flush: these tests run under fake timers, where setImmediate is faked too.
    const microFlush = async (): Promise<void> => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };

    it('times out a hung call: errors the worker, frees the slot, and warns (once) on late settle', async () => {
      jest.useFakeTimers();
      try {
        const ch = new FakeChannel();
        let settleHung: (v: unknown) => void = () => undefined;
        const dispatcher = jest
          .fn()
          .mockImplementationOnce(() => new Promise(r => (settleHung = r))) // hangs past the timeout
          .mockResolvedValue({ ok: true });
        const onLog = jest.fn();
        // maxInFlightCaps = 1 (7th arg) so the freed slot is observable; capTimeoutMs = 100 (10th arg).
        new PluginWorkerHost(ch, dispatcher, undefined, undefined, onLog, undefined, 1, undefined, undefined, 100);

        ch.reply({ kind: 'cap', id: 1, verb: 'engine.getContacts', args: [] });
        await microFlush();
        expect(dispatcher).toHaveBeenCalledTimes(1);

        jest.advanceTimersByTime(100);
        await microFlush();

        // The worker sees a timeout error for the hung call.
        const timedOut = ch.sent.find(m => m.kind === 'cap-result' && m.id === 1) as
          { ok: boolean; error?: string } | undefined;
        expect(timedOut?.ok).toBe(false);
        expect(timedOut?.error).toMatch(/timed out after 100ms/);

        // The slot is freed: a fresh call dispatches immediately and resolves normally.
        ch.reply({ kind: 'cap', id: 2, verb: 'engine.getContacts', args: [] });
        await microFlush();
        expect(dispatcher).toHaveBeenCalledTimes(2);
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 2)).toMatchObject({ ok: true });

        // The hung work eventually settles: no second cap-result for id 1, only a WARN via onLog.
        settleHung({ late: true });
        await microFlush();
        expect(ch.sent.filter(m => m.kind === 'cap-result' && m.id === 1)).toHaveLength(1);
        expect(onLog).toHaveBeenCalledTimes(1);
        expect(onLog).toHaveBeenCalledWith(
          'warn',
          expect.stringMatching(/late result was discarded/),
          expect.objectContaining({ action: 'sandbox_cap_late_settle', verb: 'engine.getContacts' }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('gives a send verb a wider budget: a send outrunning the base budget still reports success', async () => {
      jest.useFakeTimers();
      try {
        const ch = new FakeChannel();
        // A send that runs longer than the base budget but inside the send budget must NOT be
        // reported as failed to the worker (the send would still land → a retry would duplicate it).
        let settleSend: (v: unknown) => void = () => undefined;
        const dispatcher = jest.fn().mockImplementation(() => new Promise(r => (settleSend = r)));
        const onLog = jest.fn();
        // capTimeoutMs = 100 (10th arg) → send budget 400.
        new PluginWorkerHost(
          ch,
          dispatcher,
          undefined,
          undefined,
          onLog,
          undefined,
          undefined,
          undefined,
          undefined,
          100,
        );

        ch.reply({ kind: 'cap', id: 1, verb: 'conversation.send', args: [{ type: 'image' }] });
        await microFlush();
        jest.advanceTimersByTime(100); // a lookup would be timed out here
        await microFlush();
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toBeUndefined();

        settleSend({ messageId: 'wamid' }); // lands at ~100ms, inside the send budget
        await microFlush();
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({
          ok: true,
          result: { messageId: 'wamid' },
        });
        jest.advanceTimersByTime(1000); // the timer was cleared — no late timeout, no warn
        await microFlush();
        expect(onLog).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('still bounds a wedged send — it times out at the send budget and frees the slot', async () => {
      jest.useFakeTimers();
      try {
        const ch = new FakeChannel();
        const dispatcher = jest.fn().mockImplementation(() => new Promise(() => undefined)); // never settles
        const onLog = jest.fn();
        // maxInFlightCaps = 1 (7th arg) so the freed slot is observable; capTimeoutMs = 100 → send budget 400.
        new PluginWorkerHost(ch, dispatcher, undefined, undefined, onLog, undefined, 1, undefined, undefined, 100);

        ch.reply({ kind: 'cap', id: 1, verb: 'messages.sendText', args: ['s1', 'c1', 'hi'] });
        await microFlush();
        jest.advanceTimersByTime(399);
        await microFlush();
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toBeUndefined();

        jest.advanceTimersByTime(1); // 400: the send budget elapses
        await microFlush();
        const timedOut = ch.sent.find(m => m.kind === 'cap-result' && m.id === 1) as
          { ok: boolean; error?: string } | undefined;
        expect(timedOut?.ok).toBe(false);
        expect(timedOut?.error).toMatch(/timed out after 400ms/);

        ch.reply({ kind: 'cap', id: 2, verb: 'engine.getContacts', args: [] });
        await microFlush();
        expect(dispatcher).toHaveBeenCalledTimes(2); // slot freed at the send timeout
      } finally {
        jest.useRealTimers();
      }
    });

    it('warns (not crashes) when the hung work fails after the timeout', async () => {
      jest.useFakeTimers();
      try {
        const ch = new FakeChannel();
        let failHung: (e: unknown) => void = () => undefined;
        const dispatcher = jest.fn().mockImplementationOnce(() => new Promise((_, rej) => (failHung = rej)));
        const onLog = jest.fn();
        new PluginWorkerHost(
          ch,
          dispatcher,
          undefined,
          undefined,
          onLog,
          undefined,
          undefined,
          undefined,
          undefined,
          100,
        );

        ch.reply({ kind: 'cap', id: 1, verb: 'engine.getContacts', args: [] });
        await microFlush();
        jest.advanceTimersByTime(100);
        await microFlush();
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({ ok: false });

        failHung(new Error('engine blew up'));
        await microFlush();
        expect(onLog).toHaveBeenCalledWith(
          'warn',
          expect.stringMatching(/failed after the 100ms host timeout: engine blew up/),
          expect.objectContaining({ action: 'sandbox_cap_late_settle' }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('leaves a call that settles within the budget untouched (no timeout, no warn)', async () => {
      jest.useFakeTimers();
      try {
        const ch = new FakeChannel();
        const dispatcher = jest.fn().mockResolvedValue({ messageId: 'wamid' });
        const onLog = jest.fn();
        new PluginWorkerHost(
          ch,
          dispatcher,
          undefined,
          undefined,
          onLog,
          undefined,
          undefined,
          undefined,
          undefined,
          1000,
        );

        ch.reply({ kind: 'cap', id: 1, verb: 'messages.sendText', args: [] });
        await microFlush();
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({
          ok: true,
          result: { messageId: 'wamid' },
        });

        jest.advanceTimersByTime(5000); // budget long past — the timer must have been cleared
        await microFlush();
        expect(ch.sent.filter(m => m.kind === 'cap-result' && m.id === 1)).toHaveLength(1);
        expect(onLog).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('hook bridge', () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it('calls onHookSubscribe when the worker subscribes to an event', async () => {
      const ch = new FakeChannel();
      const onHookSubscribe = jest.fn();
      new PluginWorkerHost(ch, undefined, onHookSubscribe);

      ch.reply({ kind: 'hook-subscribe', event: 'message:received', priority: 50 });
      await flush();

      expect(onHookSubscribe).toHaveBeenCalledWith('message:received', 50);
    });

    it('dispatchHook posts a hook and resolves on the matching hook-result', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.dispatchHook({
        event: 'message:received',
        data: { body: 'hi' },
        source: 'Engine',
        timeoutMs: 1000,
      });
      const sent = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;
      expect(sent).toMatchObject({ kind: 'hook', event: 'message:received', data: { body: 'hi' }, source: 'Engine' });

      ch.reply({ kind: 'hook-result', id: sent.id, continue: false, data: { body: 'modified' } });
      await expect(pending).resolves.toEqual({ continue: false, data: { body: 'modified' } });
    });

    it('dispatchHook resolves continue:true on timeout so the chain is not stalled', async () => {
      jest.useFakeTimers();
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const onTimeout = jest.fn();

      const pending = host.dispatchHook({
        event: 'message:received',
        data: {},
        source: 'Engine',
        timeoutMs: 100,
        onTimeout,
      });
      jest.advanceTimersByTime(100);

      await expect(pending).resolves.toEqual({ continue: true, error: 'hook timed out after 100ms' });
      expect(onTimeout).toHaveBeenCalled();
      jest.useRealTimers();
    });

    it('dispatchHook surfaces a worker-reported handler error on the resolved result', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.dispatchHook({ event: 'message:received', data: {}, source: 'Engine', timeoutMs: 1000 });
      const sent = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;

      ch.reply({ kind: 'hook-result', id: sent.id, continue: true, error: 'handler blew up' });
      await expect(pending).resolves.toEqual({ continue: true, error: 'handler blew up' });
    });

    it('dispatchHook forwards failClosed:true on the IPC hook message when requested', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.dispatchHook({
        event: 'message:sending',
        data: {},
        source: 'MessageService',
        timeoutMs: 1000,
        failClosed: true,
      });
      const sent = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;
      expect(sent.failClosed).toBe(true);
      ch.reply({ kind: 'hook-result', id: sent.id, continue: true });
      await expect(pending).resolves.toEqual({ continue: true });
    });

    it.each([undefined, null, 'yes', 1])(
      'dispatchHook surfaces a malformed-result error when hook-result.continue is non-boolean (%p)',
      async badContinue => {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);

        const pending = host.dispatchHook({ event: 'message:sending', data: {}, source: 'Engine', timeoutMs: 1000 });
        const sent = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;

        ch.reply({
          kind: 'hook-result',
          id: sent.id,
          continue: badContinue as unknown as boolean,
        });
        await expect(pending).resolves.toEqual({
          continue: true,
          error: 'malformed hook-result: continue must be a boolean',
        });
      },
    );

    it('dispatchHook normalizes an empty error string on hook-result to a non-empty fallback message', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.dispatchHook({ event: 'message:sending', data: {}, source: 'Engine', timeoutMs: 1000 });
      const sent = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;

      ch.reply({ kind: 'hook-result', id: sent.id, continue: true, error: '' });
      await expect(pending).resolves.toEqual({ continue: true, error: 'sandbox hook failed' });
    });

    it('drains an in-flight hook immediately on worker exit with an error reason', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      // A long timeout: only the worker-exit drain (not the timer) can settle this promptly.
      const pending = host.dispatchHook({ event: 'message:received', data: {}, source: 'Engine', timeoutMs: 5000 });
      ch.crash(1);

      await expect(pending).resolves.toEqual({ continue: true, error: 'plugin worker exited during hook dispatch' });
    });
  });

  // A cleared chat or a backlog stored at reconnect fires these by the hundred, and nobody awaits them.
  describe('paced hook events (message:persisted, message:deleted)', () => {
    // Several cases fill a plugin's queue with 10,000 dispatches: real work, which a loaded runner can stretch past
    // Jest's default 5 s although nothing in them waits on a clock.
    jest.setTimeout(60_000);
    type HookMessage = Extract<HostToWorkerMessage, { kind: 'hook' }>;
    const SESSION = 's1';
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    /** The next hook message the host posts. */
    const nextHook = (ch: FakeChannel): Promise<HookMessage> =>
      new Promise(resolve => {
        const post = ch.postMessage.bind(ch);
        ch.postMessage = message => {
          post(message);
          if (message.kind !== 'hook') return;
          ch.postMessage = post;
          resolve(message);
        };
      });
    const hooks = (ch: FakeChannel): HookMessage[] => ch.sent.filter((m): m is HookMessage => m.kind === 'hook');
    /** A payload naming the stored row `id`, as every emitter of the two events hands one over. */
    const row = (id: string, fields: Record<string, unknown> = {}) => ({
      sessionId: SESSION,
      message: { id, ...fields },
    });
    const rowOf = (message: HookMessage): string => (message.data as { message: { id: string } }).message.id;
    const mediaOf = (message: HookMessage): unknown =>
      (message.data as { message: { metadata?: { media?: { data?: unknown } } } }).message.metadata?.media?.data;
    const MIB = 1024 * 1024;
    /** A stored row carrying its media inline, as message:persisted hands one over. */
    const mediaRow = (id: string, data: string) => row(id, { metadata: { media: { mimetype: 'image/jpeg', data } } });
    const paced = (host: PluginWorkerHost, event: string, data: unknown, timeoutMs = 60_000) =>
      host.dispatchHook({ event, data, sessionId: SESSION, source: 'SessionService', timeoutMs });
    /**
     * A deletion whose emitter waits for room (the chat purge), of the clear numbered `burstId`, and the call reporting
     * it joined the waiting ones.
     */
    const purge = (host: PluginWorkerHost, data: unknown, timeoutMs = 60_000, burstId = 1) => {
      let joined!: () => void;
      const queued = new Promise<void>(resolve => (joined = resolve));
      const onQueued = jest.fn(() => joined());
      const result = host.dispatchHook({
        event: 'message:deleted',
        data,
        sessionId: SESSION,
        source: 'SessionService',
        timeoutMs,
        waitForRoom: true,
        onQueued,
        burstId,
      });
      return { result, onQueued, queued };
    };
    /** `perLane` row ids for each of the SANDBOX_PACED_HOOK_LANES places, in their order. */
    const idsPerLane = (perLane: number): string[] => {
      const byLane: string[][] = Array.from({ length: SANDBOX_PACED_HOOK_LANES }, () => []);
      for (let i = 0; byLane.some(ids => ids.length < perLane); i++) {
        const ids = byLane[pacedHookLane(SESSION, row(`row-${i}`))];
        if (ids.length < perLane) ids.push(`row-${i}`);
      }
      return byLane.flat();
    };
    /**
     * Every place busy with an unanswered deletion, and as many more waiting behind them as one plugin may have: of a
     * purge, which waits for room (one clear), or of an emitter that does not.
     */
    const fillWithDeletions = async (host: PluginWorkerHost, fromPurge = false) => {
      const fire = (id: string) => (fromPurge ? purge(host, row(id)).result : paced(host, 'message:deleted', row(id)));
      const inFlight = idsPerLane(1).map(fire);
      await flush();
      const waiting = Array.from({ length: SANDBOX_MAX_QUEUED_HOOKS }, (_, i) => fire(`waiting-${i}`));
      return [...inFlight, ...waiting];
    };
    /**
     * Watches the hook messages the host posts: the most it left unanswered at once, a wait for the n-th, and the
     * worker's answer to one (to each as it is posted, once `answerAll` was called).
     */
    const watch = (ch: FakeChannel) => {
      const posted: HookMessage[] = [];
      const answered = new Set<number>();
      const waits: Array<{ n: number; resolve: () => void }> = [];
      let most = 0;
      let answerAll = false;
      const answer = (message: HookMessage): void => {
        if (answered.has(message.id)) return;
        answered.add(message.id);
        ch.reply({ kind: 'hook-result', id: message.id, continue: true });
      };
      const post = ch.postMessage.bind(ch);
      ch.postMessage = message => {
        post(message);
        if (message.kind !== 'hook') return;
        posted.push(message);
        most = Math.max(most, posted.length - answered.size);
        for (const wait of waits.filter(w => posted.length >= w.n)) {
          waits.splice(waits.indexOf(wait), 1);
          wait.resolve();
        }
        // Safe from inside postMessage: the host records the dispatch before it posts it.
        if (answerAll) answer(message);
      };
      return {
        posted,
        most: () => most,
        posts: (n: number): Promise<void> =>
          posted.length >= n ? Promise.resolve() : new Promise(resolve => waits.push({ n, resolve })),
        answer,
        answerAll: (): void => {
          answerAll = true;
          for (const message of [...posted]) answer(message);
        },
      };
    };

    it('sends a row to the same place every time, and a payload that names no row to the first', () => {
      const place = pacedHookLane(SESSION, row('row-1'));
      expect(pacedHookLane(SESSION, row('row-1'))).toBe(place);
      expect(Number.isInteger(place) && place >= 0 && place < SANDBOX_PACED_HOOK_LANES).toBe(true);
      expect(pacedHookLane(undefined, row('row-1'))).toBe(pacedHookLane('', row('row-1')));
      for (const data of [undefined, null, 'text', { n: 1 }, { message: null }, { message: { id: 7 } }]) {
        expect(pacedHookLane(SESSION, data)).toBe(0);
      }
    });

    it(`never has more than ${SANDBOX_PACED_HOOK_LANES} in flight, and runs rows of different hashes side by side`, async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const ids = idsPerLane(3);
      const dispatches = ids.map(id => paced(host, 'message:persisted', row(id)));
      await flush();

      // The first row of each place is out, and none of the rows behind them.
      const places = sent.posted.map(message => pacedHookLane(SESSION, message.data)).sort((a, b) => a - b);
      expect(places).toEqual([...Array(SANDBOX_PACED_HOOK_LANES).keys()]);
      for (let i = 0; i < ids.length; i++) {
        await sent.posts(i + 1);
        sent.answer(sent.posted[i]);
      }
      await expect(Promise.all(dispatches)).resolves.toEqual(ids.map(() => ({ continue: true })));
      expect(sent.posted).toHaveLength(ids.length);
      expect(sent.most()).toBe(SANDBOX_PACED_HOOK_LANES);
    });

    it('holds a second event of a row until the first settled, while another row goes on', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const [a, b] = idsPerLane(1);
      const stored = paced(host, 'message:persisted', row(a));
      const removed = paced(host, 'message:deleted', row(a));
      const other = paced(host, 'message:persisted', row(b));
      const otherRemoved = paced(host, 'message:deleted', row(b));
      await flush();

      expect(sent.posted.map(message => [message.event, rowOf(message)])).toEqual([
        ['message:persisted', a],
        ['message:persisted', b],
      ]);
      sent.answer(sent.posted[1]);
      await expect(other).resolves.toEqual({ continue: true });
      await sent.posts(3);
      expect(sent.posted[2]).toMatchObject({ event: 'message:deleted', data: { message: { id: b } } });
      await flush();
      // The other row went on twice; this one's deletion still waits for its first event.
      expect(sent.posted).toHaveLength(3);
      sent.answer(sent.posted[0]);
      await sent.posts(4);
      expect(sent.posted[3]).toMatchObject({ event: 'message:deleted', data: { message: { id: a } } });
      sent.answer(sent.posted[2]);
      sent.answer(sent.posted[3]);
      await expect(Promise.all([stored, removed, otherRemoved])).resolves.toEqual([
        { continue: true },
        { continue: true },
        { continue: true },
      ]);
    });

    it('posts a payload as it was when fired, though its emitter changes the object while it waits', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      // A media send's PENDING row, handed over as a shallow copy: its metadata is still the entity's own object.
      const media: { mimetype: string; data?: string } = { mimetype: 'image/png', data: 'iVBORw0KGgo=' };
      const createdAt = new Date(1_700_000_000_000);
      const thumbnail = Buffer.from('thumbnail');
      const fired = row('row-1', { status: 'PENDING', createdAt, thumbnail, metadata: { media } });
      // What posting it then would have carried to the worker (a Buffer arrives as a Uint8Array).
      const asFired = structuredClone(fired);
      const before = paced(host, 'message:persisted', row('row-1'));
      const pending = paced(host, 'message:persisted', fired);
      // The send then fails, and the FAILED row drops the bytes from that same object.
      delete media.data;
      createdAt.setTime(0);
      thumbnail.fill(0);
      await sent.posts(1);
      sent.answer(sent.posted[0]);
      await sent.posts(2);
      sent.answer(sent.posted[1]);
      await Promise.all([before, pending]);

      expect(structuredClone(sent.posted[1].data)).toEqual(asFired);
    });

    // A session-scoped plugin with a config of its own for the session gets one built afresh for each dispatch.
    const withConfig = (host: PluginWorkerHost, event: string, data: unknown, config: Record<string, unknown>) =>
      host.dispatchHook({ event, data, sessionId: SESSION, source: 'SessionService', config, timeoutMs: 60_000 });

    it('posts the config a paced event was fired with, though its object changes while it waits', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const before = paced(host, 'message:persisted', row('row-1'));
      const config = { endpoint: 'https://index.example', token: 'first' };
      const waiting = withConfig(host, 'message:deleted', row('row-1'), config);
      config.token = 'second';
      await sent.posts(1);
      sent.answer(sent.posted[0]);
      await sent.posts(2);
      sent.answer(sent.posted[1]);
      await Promise.all([before, waiting]);

      expect(sent.posted[1].config).toEqual({ endpoint: 'https://index.example', token: 'first' });
    });

    it('counts the config of a waiting paced event against the byte budget with its payload', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const busy = idsPerLane(1).map(id => paced(host, 'message:persisted', row(id)));
      await flush();
      // Small rows, each with a config of 20 MiB: three fit in the 64 MiB, the fourth does not.
      const config = { note: 'A'.repeat(20 * MIB) };
      const removed = [1, 2, 3, 4].map(n => withConfig(host, 'message:deleted', row(`twin-${n}`), config));
      sent.answerAll();
      const results = await Promise.all([...busy, ...removed]);

      expect(results.slice(SANDBOX_PACED_HOOK_LANES)).toEqual([
        { continue: true },
        { continue: true },
        { continue: true },
        {
          continue: true,
          error: `hook dispatch refused: queued notifications past ${SANDBOX_MAX_QUEUED_HOOK_BYTES} bytes`,
        },
      ]);
    });

    it('refuses a message:persisted that would take the waiting bytes past the budget, while the earlier ones wait', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const busy = idsPerLane(1).map(id => paced(host, 'message:persisted', row(id)));
      await flush();
      // Rows with 20 MiB of inline media each: three fit in the 64 MiB budget, the fourth and the fifth do not.
      const media = 'A'.repeat(20 * MIB);
      const stored = [1, 2, 3, 4, 5].map(n => paced(host, 'message:persisted', mediaRow(`media-${n}`, media)));
      sent.answerAll();
      const results = await Promise.all([...busy, ...stored]);

      const refused = {
        continue: true,
        error: `hook dispatch refused: queued notifications past ${SANDBOX_MAX_QUEUED_HOOK_BYTES} bytes`,
      };
      expect(results.slice(SANDBOX_PACED_HOOK_LANES)).toEqual([
        { continue: true },
        { continue: true },
        { continue: true },
        refused,
        refused,
      ]);
      const posted = sent.posted.filter(message => rowOf(message).startsWith('media-'));
      expect(posted.map(rowOf).sort()).toEqual(['media-1', 'media-2', 'media-3']);
      expect(posted.every(message => mediaOf(message) === media)).toBe(true);
      // Gone out, they no longer count: the next one is taken.
      await expect(paced(host, 'message:persisted', mediaRow('media-6', media))).resolves.toEqual({ continue: true });
    });

    it('queues and posts whole a single message:persisted larger than the budget when none waits', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const busy = paced(host, 'message:persisted', row('row-1'));
      await flush();
      const media = 'A'.repeat(SANDBOX_MAX_QUEUED_HOOK_BYTES + MIB);
      const large = paced(host, 'message:persisted', mediaRow('row-1', media));
      sent.answerAll();

      await expect(Promise.all([busy, large])).resolves.toEqual([{ continue: true }, { continue: true }]);
      expect(sent.posted).toHaveLength(2);
      expect(mediaOf(sent.posted[1]) === media).toBe(true);
    });

    // An echo merge's deletion carries the whole dropped row, media included. These carry a Buffer, which keeps the
    // test's copies off the heap; the host counts serialized bytes whatever they hold.
    const blobOf = (message: HookMessage): number =>
      (message.data as { message: { blob: Uint8Array } }).message.blob.length;

    it('refuses a message:deleted that would take the waiting bytes past the budget, while the earlier ones wait', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const busy = idsPerLane(1).map(id => paced(host, 'message:persisted', row(id)));
      await flush();
      // 20 MiB each: three fit in the 64 MiB, the fourth and the fifth do not.
      const blob = Buffer.alloc(20 * MIB);
      const removed = [1, 2, 3, 4, 5].map(n => paced(host, 'message:deleted', row(`twin-${n}`, { blob })));
      sent.answerAll();
      const results = await Promise.all([...busy, ...removed]);

      const refused = {
        continue: true,
        error: `hook dispatch refused: queued notifications past ${SANDBOX_MAX_QUEUED_HOOK_BYTES} bytes`,
      };
      expect(results.slice(SANDBOX_PACED_HOOK_LANES)).toEqual([
        { continue: true },
        { continue: true },
        { continue: true },
        refused,
        refused,
      ]);
      const posted = sent.posted.filter(message => rowOf(message).startsWith('twin-'));
      expect(posted.map(rowOf).sort()).toEqual(['twin-1', 'twin-2', 'twin-3']);
      expect(posted.every(message => blobOf(message) === blob.length)).toBe(true);
      // Gone out, they no longer count: the next one is taken.
      await expect(paced(host, 'message:deleted', row('twin-6', { blob }))).resolves.toEqual({ continue: true });
    });

    it('queues and posts whole a single message:deleted larger than the budget when none waits', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const busy = paced(host, 'message:persisted', row('row-1'));
      await flush();
      const blob = Buffer.alloc(SANDBOX_MAX_QUEUED_HOOK_BYTES + MIB);
      const large = paced(host, 'message:deleted', row('row-1', { blob }));
      sent.answerAll();

      await expect(Promise.all([busy, large])).resolves.toEqual([{ continue: true }, { continue: true }]);
      expect(sent.posted).toHaveLength(2);
      expect(blobOf(sent.posted[1])).toBe(blob.length);
    });

    it('counts the waiting bytes of message:deleted and message:persisted apart, so neither refuses the other', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const busy = idsPerLane(1).map(id => paced(host, 'message:persisted', row(id)));
      await flush();
      // 60 MiB of deletions and 60 MiB of stored rows waiting: past the budget, were they one total.
      const blob = Buffer.alloc(20 * MIB);
      const removed = Array.from({ length: 3 }, (_, i) => paced(host, 'message:deleted', row(`twin-${i}`, { blob })));
      const stored = Array.from({ length: 3 }, (_, i) =>
        paced(host, 'message:persisted', row(`stored-${i}`, { blob })),
      );
      const oneMoreStored = paced(host, 'message:persisted', row('stored-more'));
      const oneMoreRemoved = paced(host, 'message:deleted', row('twin-more'));
      sent.answerAll();

      const all = [...busy, ...removed, ...stored, oneMoreStored, oneMoreRemoved];
      await expect(Promise.all(all)).resolves.toEqual(all.map(() => ({ continue: true })));
      expect(sent.posted).toHaveLength(all.length);
    });

    it('waits for room for a message:deleted past the byte budget whose emitter asks to, and queues it once bytes go out', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const ids = idsPerLane(1);
      const busy = ids.map(id => paced(host, 'message:persisted', row(id)));
      await flush();
      // 60 MiB of a purge's deletions wait behind the first three rows: one more of 20 MiB would take them past the
      // budget.
      const blob = Buffer.alloc(20 * MIB);
      const removed = ids.slice(0, 3).map(id => purge(host, row(id, { blob })).result);
      const purged = purge(host, row('purged', { blob }));
      await flush();
      expect(purged.onQueued).not.toHaveBeenCalled();

      // The first row is answered: the deletion behind it has its turn, and its 20 MiB go out.
      sent.answer(sent.posted[0]);
      await sent.posts(SANDBOX_PACED_HOOK_LANES + 1);
      expect(rowOf(sent.posted[SANDBOX_PACED_HOOK_LANES])).toBe(ids[0]);
      expect(purged.onQueued).toHaveBeenCalledTimes(1);
      sent.answerAll();
      const all = [...busy, ...removed, purged.result];
      await expect(Promise.all(all)).resolves.toEqual(all.map(() => ({ continue: true })));
      expect(blobOf(sent.posted.find(message => rowOf(message) === 'purged')!)).toBe(blob.length);
    });

    it('refuses at once a payload that cannot be copied, as posting it would', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      await expect(paced(host, 'message:persisted', row('row-1', { toJSON: () => 'row' }), 1000)).rejects.toThrow(
        /could not be cloned/,
      );
      const unreadable = new Error('payload getter failed');
      const payload = {
        ...row('row-2'),
        get extra(): never {
          throw unreadable;
        },
      };
      await expect(paced(host, 'message:persisted', payload, 1000)).rejects.toBe(unreadable);
      await flush();
      expect(hooks(ch)).toHaveLength(0);
    });

    it('lets the next event of a row go when posting one throws', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const post = ch.postMessage.bind(ch);
      let refuse = true;
      ch.postMessage = message => {
        if (refuse && message.kind === 'hook') {
          refuse = false;
          throw new Error('channel closed');
        }
        post(message);
      };
      const failed = paced(host, 'message:persisted', row('row-1'));
      const next = paced(host, 'message:deleted', row('row-1'));

      await expect(failed).rejects.toThrow('channel closed');
      await flush();
      const [sentNext] = hooks(ch);
      expect(sentNext).toMatchObject({ event: 'message:deleted', data: { message: { id: 'row-1' } } });
      ch.reply({ kind: 'hook-result', id: sentNext.id, continue: true });
      await expect(next).resolves.toEqual({ continue: true });
    });

    it('runs those that name no row in the order they came, each once the one before settled, and other events at once', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const first = nextHook(ch);
      const stored = paced(host, 'message:persisted', { n: 1 }, 1000);
      const removed = paced(host, 'message:deleted', { n: 2 }, 1000);
      const sentFirst = await first;
      const other = host.dispatchHook({ event: 'message:received', data: {}, source: 'Engine', timeoutMs: 1000 });

      expect(hooks(ch).map(m => m.event)).toEqual(['message:persisted', 'message:received']);
      const second = nextHook(ch);
      ch.reply({ kind: 'hook-result', id: sentFirst.id, continue: true });
      const sentSecond = await second;
      expect(sentSecond).toMatchObject({ event: 'message:deleted', data: { n: 2 } });
      ch.reply({ kind: 'hook-result', id: sentSecond.id, continue: true });
      ch.reply({ kind: 'hook-result', id: hooks(ch)[1].id, continue: true });
      await expect(Promise.all([stored, removed, other])).resolves.toEqual([
        { continue: true },
        { continue: true },
        { continue: true },
      ]);
    });

    it('holds the next event of a row while the first, past its budget, still runs, and lets it go on the late answer', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        const wedged = paced(host, 'message:persisted', row('row-1'), 100);
        const next = paced(host, 'message:deleted', row('row-1'), 100);
        await flush();
        jest.advanceTimersByTime(100);

        // The caller is answered at the budget; the row's turn is not over while its handler runs.
        await expect(wedged).resolves.toEqual({ continue: true, error: 'hook timed out after 100ms' });
        await flush();
        expect(sent.posted).toHaveLength(1);
        sent.answer(sent.posted[0]);
        await sent.posts(2);
        expect(sent.posted[1]).toMatchObject({ event: 'message:deleted', data: { message: { id: 'row-1' } } });
        sent.answer(sent.posted[1]);
        await expect(next).resolves.toEqual({ continue: true });
      } finally {
        jest.useRealTimers();
      }
    });

    it('lets the next event of a row go at the ceiling when a handler past its budget never answers', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        // capTimeoutMs = 100 (10th argument): the longest one capability call may wait is 4 x 100 ms.
        const host = new PluginWorkerHost(
          ch,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          100,
        );
        const sent = watch(ch);
        const wedged = paced(host, 'message:persisted', row('row-1'), 50);
        const next = paced(host, 'message:deleted', row('row-1'), 50);
        await flush();
        jest.advanceTimersByTime(399);

        await expect(wedged).resolves.toEqual({ continue: true, error: 'hook timed out after 50ms' });
        await flush();
        expect(sent.posted).toHaveLength(1);
        jest.advanceTimersByTime(1);
        await sent.posts(2);
        expect(sent.posted[1]).toMatchObject({ event: 'message:deleted', data: { message: { id: 'row-1' } } });
        sent.answer(sent.posted[1]);
        await expect(next).resolves.toEqual({ continue: true });
      } finally {
        jest.useRealTimers();
      }
    });

    it.each(['exits', 'is terminated'] as const)(
      'lets the next event of a row go at once when the worker %s while a handler past its budget still runs',
      async how => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
        try {
          const ch = new FakeChannel();
          const host = new PluginWorkerHost(ch);
          const sent = watch(ch);
          const wedged = paced(host, 'message:persisted', row('row-1'), 100);
          const next = paced(host, 'message:deleted', row('row-1'), 100);
          await flush();
          jest.advanceTimersByTime(100);
          await expect(wedged).resolves.toEqual({ continue: true, error: 'hook timed out after 100ms' });
          await flush();
          expect(sent.posted).toHaveLength(1);

          if (how === 'exits') ch.crash(1);
          else await host.terminate();
          await expect(next).resolves.toEqual({ continue: true, error: 'plugin worker is no longer running' });
          expect(sent.posted).toHaveLength(1);
        } finally {
          jest.useRealTimers();
        }
      },
    );

    it('lets the next event of a row go once the late claim of the first is given back', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        const wedged = paced(host, 'message:persisted', row('row-1'), 100);
        const next = paced(host, 'message:deleted', row('row-1'), 100);
        await flush();
        jest.advanceTimersByTime(100);
        await expect(wedged).resolves.toEqual({ continue: true, error: 'hook timed out after 100ms' });

        // 32 dispatches of another event time out unanswered too, pushing the row's late claim past the bound.
        const others = Array.from({ length: 32 }, () =>
          host.dispatchHook({ event: 'message:received', data: {}, source: 'Engine', timeoutMs: 100 }),
        );
        await flush();
        expect(sent.posted.filter(message => message.event === 'message:deleted')).toHaveLength(0);
        jest.advanceTimersByTime(100);
        await Promise.all(others);

        await sent.posts(34);
        expect(sent.posted[33]).toMatchObject({ event: 'message:deleted', data: { message: { id: 'row-1' } } });
        sent.answer(sent.posted[33]);
        await expect(next).resolves.toEqual({ continue: true });
      } finally {
        jest.useRealTimers();
      }
    });

    it(`keeps the calls of handlers past their budget within the host's ${SANDBOX_MAX_INFLIGHT_CAPS}, refusing none`, async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        // An outside index that stops answering: every call waits until it recovers.
        const stalled: Array<() => void> = [];
        let recovered = false;
        const dispatcher = jest.fn((): Promise<unknown> =>
          recovered ? Promise.resolve(null) : new Promise(resolve => stalled.push(() => resolve(null))),
        );
        const host = new PluginWorkerHost(
          ch,
          dispatcher,
          undefined,
          undefined,
          undefined,
          undefined,
          SANDBOX_MAX_INFLIGHT_CAPS,
        );
        // The worker: each handler makes one capability call and returns once it is answered.
        const posted: HookMessage[] = [];
        const refused: string[] = [];
        const handlerOf = new Map<number, number>();
        const post = ch.postMessage.bind(ch);
        ch.postMessage = message => {
          post(message);
          if (message.kind === 'hook') {
            posted.push(message);
            const call = posted.length;
            handlerOf.set(call, message.id);
            const request: WorkerToHostMessage = {
              kind: 'cap',
              id: call,
              verb: 'storage.set',
              args: [rowOf(message)],
              dispatchId: message.dispatchId,
            };
            void Promise.resolve().then(() => ch.reply(request));
          } else if (message.kind === 'cap-result') {
            if (!message.ok) refused.push(message.error);
            ch.reply({ kind: 'hook-result', id: handlerOf.get(message.id)!, continue: true });
          }
        };
        const ids = idsPerLane(3);
        const dispatches = ids.map(id => paced(host, 'message:persisted', row(id), 100));
        await flush();
        expect(dispatcher).toHaveBeenCalledTimes(SANDBOX_PACED_HOOK_LANES);

        // Two budgets go by with the index silent.
        jest.advanceTimersByTime(100);
        await flush();
        jest.advanceTimersByTime(100);
        await flush();
        expect(refused).toEqual([]);
        expect(posted).toHaveLength(SANDBOX_PACED_HOOK_LANES);

        // It answers again: each handler returns, and the rows behind them go on.
        recovered = true;
        stalled.splice(0).forEach(answer => answer());
        const results = await Promise.all(dispatches);
        expect(refused).toEqual([]);
        expect(posted).toHaveLength(ids.length);
        expect(results.filter(result => result.error !== undefined)).toEqual(
          Array(SANDBOX_PACED_HOOK_LANES).fill({ continue: true, error: 'hook timed out after 100ms' }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('posts none of those still waiting once the worker was terminated', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const first = nextHook(ch);
      const dispatches = [1, 2, 3].map(n => paced(host, 'message:persisted', { n }));
      const sentFirst = await first;

      await host.terminate();
      // The one in flight is answered as the worker stops; the others' turn comes after it.
      ch.reply({ kind: 'hook-result', id: sentFirst.id, continue: true });

      await expect(Promise.all(dispatches)).resolves.toEqual([
        { continue: true },
        { continue: true, error: 'plugin worker is no longer running' },
        { continue: true, error: 'plugin worker is no longer running' },
      ]);
      expect(hooks(ch)).toHaveLength(1);
    });

    it(`refuses a message:persisted past the ${SANDBOX_MAX_QUEUED_HOOKS} waiting for their turn, whatever rows they name`, async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const inFlight = idsPerLane(1).map(id => paced(host, 'message:persisted', row(id)));
      await flush();
      const waiting = Array.from({ length: SANDBOX_MAX_QUEUED_HOOKS }, (_, i) =>
        paced(host, 'message:persisted', row(`waiting-${i}`)),
      );

      await expect(paced(host, 'message:persisted', row('one-more'))).resolves.toEqual({
        continue: true,
        error: `hook dispatch refused: too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS})`,
      });
      await host.terminate();
      sent.answerAll();
      await Promise.all([...inFlight, ...waiting]);
      expect(sent.posted).toHaveLength(SANDBOX_PACED_HOOK_LANES);
    });

    it(`refuses a message:deleted past the ${SANDBOX_MAX_QUEUED_HOOKS} waiting, counted apart from message:persisted`, async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const removed = await fillWithDeletions(host);

      const oneMore = paced(host, 'message:deleted', row('one-more'));
      await expect(Promise.race([oneMore, flush().then(() => 'still waiting')])).resolves.toEqual({
        continue: true,
        error: `hook dispatch refused: too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS})`,
      });
      // The deletions waiting take no room from message:persisted.
      const stored = paced(host, 'message:persisted', row('stored'));
      sent.answerAll();
      await expect(Promise.all([...removed, stored])).resolves.toEqual(
        [...removed, stored].map(() => ({ continue: true })),
      );
      expect(sent.posted).toHaveLength(removed.length + 1);
    });

    it('keeps their room for the deletions that do not wait while a purge waits for room, counting it apart', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      // Every place busy, and the bound of deletions that do not wait (an echo merge's) waiting behind them.
      const removed = await fillWithDeletions(host);
      // A purge hands its rows over one at a time, each once the one before joined the waiting ones or was refused.
      const purged: Array<Promise<unknown>> = [];
      const chain = (async () => {
        for (let i = 0; i < 40; i++) {
          const next = purge(host, row(`purged-${i}`));
          purged.push(next.result);
          await Promise.race([next.queued, next.result]);
        }
      })();
      await flush();
      // The plugin finishes one handler at a time, one slot of room each time, and an echo merge's deletion follows.
      const echoes: Array<Promise<unknown>> = [];
      let accepted = 0;
      for (let i = 0; i < 20; i++) {
        sent.answer(sent.posted[i]);
        await flush();
        const echo = paced(host, 'message:deleted', row(`twin-${i}`), 5_000);
        echoes.push(echo);
        if ((await Promise.race([echo, flush().then(() => 'waiting')])) === 'waiting') accepted++;
      }

      expect(accepted).toBe(20);
      await host.terminate();
      sent.answerAll();
      await chain;
      await Promise.all([...removed, ...purged, ...echoes]);
    });

    it(`waits for room for a message:deleted past the ${SANDBOX_MAX_QUEUED_HOOKS} waiting whose emitter asks to, and queues it once one has its turn`, async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const sent = watch(ch);
      const removed = await fillWithDeletions(host, true);
      const purged = purge(host, row('purged'));
      await flush();
      expect(purged.onQueued).not.toHaveBeenCalled();

      // One in flight is answered: the next of its place has its turn, which makes room for one.
      sent.answer(sent.posted[0]);
      await sent.posts(SANDBOX_PACED_HOOK_LANES + 1);
      expect(purged.onQueued).toHaveBeenCalledTimes(1);
      sent.answerAll();
      const all = [...removed, purged.result];
      await expect(Promise.all(all)).resolves.toEqual(all.map(() => ({ continue: true })));
      expect(sent.posted.filter(message => rowOf(message) === 'purged')).toHaveLength(1);
    });

    it('refuses a message:deleted whose emitter waits for room when none comes within its budget', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        const removed = await fillWithDeletions(host, true);
        const purged = purge(host, row('purged'), 5000);
        let settled = false;
        void purged.result.then(() => (settled = true));
        jest.advanceTimersByTime(4999);
        await flush();
        expect(settled).toBe(false);

        jest.advanceTimersByTime(1);
        await flush();
        expect(settled).toBe(true);
        await expect(purged.result).resolves.toEqual({
          continue: true,
          error: `hook dispatch refused: too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS}) after waiting 5000ms`,
        });
        expect(purged.onQueued).not.toHaveBeenCalled();
        // Room made later does not let it in.
        sent.answerAll();
        await Promise.all(removed);
        expect(sent.posted).toHaveLength(removed.length);
      } finally {
        jest.useRealTimers();
      }
    });

    it('refuses at once a deletion waiting for room into a plugin that returned nothing for its budget, until it returns', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        const removed = await fillWithDeletions(host, true);
        const stillWaiting = (result: Promise<unknown>) => Promise.race([result, flush().then(() => 'waiting')]);
        // The first waits its whole budget for room, which none of the waiting ones makes.
        const first = purge(host, row('purged-1'), 5000);
        jest.advanceTimersByTime(5000);
        await expect(first.result).resolves.toEqual({
          continue: true,
          error: `hook dispatch refused: too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS}) after waiting 5000ms`,
        });

        // Nothing has moved for a whole budget: the next is refused at once.
        const second = purge(host, row('purged-2'), 5000);
        await expect(stillWaiting(second.result)).resolves.toEqual({
          continue: true,
          error: `hook dispatch refused: too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS}) and the plugin returned nothing in 5000ms`,
        });
        // One takes its turn: the room goes to the next row, and the one after waits again for the next turn.
        sent.answer(sent.posted[0]);
        await sent.posts(SANDBOX_PACED_HOOK_LANES + 1);
        const third = purge(host, row('purged-3'), 5000);
        expect(third.onQueued).toHaveBeenCalledTimes(1);
        const fourth = purge(host, row('purged-4'), 5000);
        await expect(stillWaiting(fourth.result)).resolves.toBe('waiting');
        sent.answer(sent.posted[1]);
        await sent.posts(SANDBOX_PACED_HOOK_LANES + 2);
        expect(fourth.onQueued).toHaveBeenCalledTimes(1);

        await host.terminate();
        sent.answerAll();
        await Promise.all([...removed, third.result, fourth.result]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps a deletion waiting for room past its budget while the plugin returns results of other events, until room comes', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        // Seven stored rows in each place, one in flight and six behind it: a backlog the plugin works through.
        const stored = idsPerLane(7).map(id => paced(host, 'message:persisted', row(id)));
        await flush();
        // A purge fills its waiting deletions behind them, and its next row waits for room.
        const purged = Array.from(
          { length: SANDBOX_MAX_QUEUED_HOOKS },
          (_, i) => purge(host, row(`purged-${i}`)).result,
        );
        const next = purge(host, row('purged-next'), 5000);
        // Each second the plugin finishes the row in flight in each place, and the next stored row takes its turn.
        let answered = 0;
        const aSecond = async (): Promise<void> => {
          jest.advanceTimersByTime(1000);
          const open = sent.posted.slice(answered);
          answered = sent.posted.length;
          open.forEach(message => sent.answer(message));
          await flush();
        };
        for (let s = 0; s < 6; s++) await aSecond();
        // Six seconds on, past its budget, it still waits: the plugin kept returning results, of stored rows only.
        await expect(Promise.race([next.result, flush().then(() => 'waiting')])).resolves.toBe('waiting');
        expect(next.onQueued).not.toHaveBeenCalled();

        // The last stored row of each place is finished: the deletions behind take their turns, and room comes.
        await aSecond();
        expect(next.onQueued).toHaveBeenCalledTimes(1);

        await host.terminate();
        sent.answerAll();
        await Promise.all([...stored, ...purged, next.result]);
      } finally {
        jest.useRealTimers();
      }
    });

    it("lets a clear in another session move nothing of a session's 5 s", async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        const removed = await fillWithDeletions(host, true);
        const stillWaiting = (result: Promise<unknown>) => Promise.race([result, flush().then(() => 'waiting')]);
        const afterWaiting = {
          continue: true,
          error: `hook dispatch refused: too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS}) after waiting 5000ms`,
        };
        // A deletion of this session's clear waits; 3 s on, another session's clear starts, its first deletion waiting
        // (numbered like this one: a number tells the clears of one session apart).
        const mine = purge(host, row('mine'), 5000);
        jest.advanceTimersByTime(3000);
        const theirs = host.dispatchHook({
          event: 'message:deleted',
          data: { sessionId: 's2', message: { id: 'theirs' } },
          sessionId: 's2',
          source: 'SessionService',
          timeoutMs: 5000,
          waitForRoom: true,
          burstId: 1,
        });

        // Each is refused 5 s after its own clear began, the first not held for the other's.
        jest.advanceTimersByTime(2000);
        await expect(stillWaiting(mine.result)).resolves.toEqual(afterWaiting);
        await expect(stillWaiting(theirs)).resolves.toBe('waiting');
        jest.advanceTimersByTime(3000);
        await expect(stillWaiting(theirs)).resolves.toEqual(afterWaiting);

        await host.terminate();
        sent.answerAll();
        await Promise.all(removed);
      } finally {
        jest.useRealTimers();
      }
    });

    it('gives a plugin loaded mid-clear its 5 s from the first deletion of the clear that reaches it', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        const stillWaiting = (result: Promise<unknown>) => Promise.race([result, flush().then(() => 'waiting')]);
        // Loaded mid-clear (enabled or restarted): the clear's earlier deletions went to the plugin's previous host,
        // these are the first of it this one receives, and nothing has come back yet.
        const all = idsPerLane(1).map(id => purge(host, row(id)).result);
        await flush();
        for (let i = 0; i < SANDBOX_MAX_QUEUED_HOOKS; i++) all.push(purge(host, row(`waiting-${i}`)).result);

        const next = purge(host, row('next'), 5000);
        await expect(stillWaiting(next.result)).resolves.toBe('waiting');

        await host.terminate();
        sent.answerAll();
        await Promise.all([...all, next.result]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('gives a plugin that went idle in the middle of a clear its 5 s again when the rest of it comes', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        const stillWaiting = (result: Promise<unknown>) => Promise.race([result, flush().then(() => 'waiting')]);
        // The clear's first row reaches the plugin and is answered: nothing of it is running or waiting then.
        const first = purge(host, row('first')).result;
        await sent.posts(1);
        sent.answer(sent.posted[0]);
        await first;
        // The purge pauses (its database stalled between two batches), then the rest of the same clear comes at once.
        jest.advanceTimersByTime(20_000);
        const all = idsPerLane(1).map(id => purge(host, row(id)).result);
        await flush();
        for (let i = 0; i < SANDBOX_MAX_QUEUED_HOOKS; i++) all.push(purge(host, row(`waiting-${i}`)).result);

        const next = purge(host, row('next'), 5000);
        await expect(stillWaiting(next.result)).resolves.toBe('waiting');

        await host.terminate();
        sent.answerAll();
        await Promise.all([...all, next.result]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps the starts of the 4096 clears that began last', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        // Each session numbers its own clears: the first of each is 1 here.
        const deletion = (sessionId: string, id: string, burstId: number, timeoutMs = 60_000) =>
          host.dispatchHook({
            event: 'message:deleted',
            data: { sessionId, message: { id } },
            sessionId,
            source: 'SessionService',
            timeoutMs,
            waitForRoom: true,
            burstId,
          });
        const stillWaiting = (result: Promise<unknown>) => Promise.race([result, flush().then(() => 'waiting')]);
        // Every place busy with a clear of session-0; 5 s on, a clear of each of 4095 more sessions: 4096 clears.
        const all = idsPerLane(1).map(id => deletion('session-0', id, 1));
        await flush();
        jest.advanceTimersByTime(5000);
        for (let s = 1; s <= 4095; s++) all.push(deletion(`session-${s}`, `first-${s}`, 1));
        // A second clear of session-0 and one more session's: the two oldest go, session-0's first and session-1's.
        all.push(deletion('session-0', 'again', 2));
        all.push(deletion('session-4096', 'first-4096', 1));
        while (all.length - SANDBOX_PACED_HOOK_LANES < SANDBOX_MAX_QUEUED_HOOKS) {
          all.push(deletion('session-4096', `more-${all.length}`, 1));
        }

        // 5 s on, a clear whose start was kept finds it a whole budget old and is refused at once; the clear dropped
        // keeps no start, so its next deletion is the first of it to reach the plugin again, and waits.
        jest.advanceTimersByTime(5000);
        const atOnce = {
          continue: true,
          error: `hook dispatch refused: too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS}) and the plugin returned nothing in 5000ms`,
        };
        await expect(stillWaiting(deletion('session-0', 'kept', 2, 5000))).resolves.toEqual(atOnce);
        await expect(stillWaiting(deletion('session-2', 'oldest kept', 1, 5000))).resolves.toEqual(atOnce);
        await expect(stillWaiting(deletion('session-1', 'dropped', 1, 5000))).resolves.toBe('waiting');

        await host.terminate();
        sent.answerAll();
        await Promise.all(all);
      } finally {
        jest.useRealTimers();
      }
    });

    it('gives a new clear its own budget from its first deletion, though the plugin returned nothing for longer', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        const removed = await fillWithDeletions(host, true);
        const stillWaiting = (result: Promise<unknown>) => Promise.race([result, flush().then(() => 'waiting')]);
        // Ten seconds with nothing returned: a deletion of the same clear is refused at once.
        jest.advanceTimersByTime(10_000);
        const later = purge(host, row('later'), 5000);
        await expect(stillWaiting(later.result)).resolves.toEqual({
          continue: true,
          error: `hook dispatch refused: too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS}) and the plugin returned nothing in 5000ms`,
        });

        // The first deletion of a new clear waits its 5 s for a result, whatever already waits, and only then goes.
        const opening = purge(host, row('opening'), 5000, 2);
        await expect(stillWaiting(opening.result)).resolves.toBe('waiting');
        jest.advanceTimersByTime(5000);
        await expect(opening.result).resolves.toEqual({
          continue: true,
          error: `hook dispatch refused: too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS}) after waiting 5000ms`,
        });

        await host.terminate();
        sent.answerAll();
        await Promise.all(removed);
      } finally {
        jest.useRealTimers();
      }
    });

    it('reads no turn that a given-back late claim starts as the plugin moving', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        // Deletions of one row, so all in one place: the first in flight and never answered, the rest at the bound.
        const first = purge(host, row('row-1'), 1000);
        await flush();
        const waiting = Array.from({ length: SANDBOX_MAX_QUEUED_HOOKS }, () => purge(host, row('row-1')).result);
        // Its budget runs out, then 32 hooks nobody paces time out after it: its late claim is given back, which ends
        // its turn while its handler still runs, and the next deletion of the row takes its turn.
        jest.advanceTimersByTime(1000);
        const received = Array.from({ length: 32 }, () =>
          host.dispatchHook({ event: 'message:received', data: {}, source: 'Engine', timeoutMs: 1000 }),
        );
        await flush();
        jest.advanceTimersByTime(1000);
        await flush();
        expect(sent.posted.filter(message => message.event === 'message:deleted')).toHaveLength(2);
        const filler = purge(host, row('filler'));
        expect(filler.onQueued).toHaveBeenCalledTimes(1);

        // Five seconds since its work began, and nothing came back: the next deletion is refused at once.
        jest.advanceTimersByTime(3000);
        const next = purge(host, row('purged-next'), 5000);
        await expect(Promise.race([next.result, flush().then(() => 'waiting')])).resolves.toEqual({
          continue: true,
          error: `hook dispatch refused: too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS}) and the plugin returned nothing in 5000ms`,
        });

        await host.terminate();
        sent.answerAll();
        await Promise.all([first.result, ...waiting, ...received, filler.result]);
      } finally {
        jest.useRealTimers();
      }
    });

    it.each(['exits', 'is terminated'] as const)(
      'lets a message:deleted waiting for room go at once when the worker %s',
      async how => {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const sent = watch(ch);
        const removed = await fillWithDeletions(host, true);
        const purged = purge(host, row('purged'));
        await flush();
        expect(purged.onQueued).not.toHaveBeenCalled();

        if (how === 'exits') ch.crash(1);
        else await host.terminate();

        await expect(purged.result).resolves.toEqual({ continue: true, error: 'plugin worker is no longer running' });
        expect(purged.onQueued).toHaveBeenCalledTimes(1);
        // The ones in flight are answered as the worker stops (a terminated one's channel says nothing more).
        sent.answerAll();
        await Promise.all(removed);
        expect(hooks(ch)).toHaveLength(SANDBOX_PACED_HOOK_LANES);
      },
    );
  });

  describe('logger + static context', () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it('load() forwards the static context (pluginId, config) to the worker', () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      void host.load('/p/index.js', { pluginId: 'p', config: { a: 1 } });

      expect(ch.last()).toMatchObject({
        kind: 'load',
        mainPath: '/p/index.js',
        context: { pluginId: 'p', config: { a: 1 } },
      });
    });

    it('load() omits context when none is supplied', () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      void host.load('/p/index.js');

      expect(ch.last()).toEqual({ kind: 'load', mainPath: '/p/index.js' });
    });

    it('routes a worker log message to onLog', async () => {
      const ch = new FakeChannel();
      const onLog = jest.fn();
      new PluginWorkerHost(ch, undefined, undefined, undefined, onLog);

      ch.reply({ kind: 'log', level: 'warn', message: 'heads up', meta: { x: 1 } });
      await flush();

      expect(onLog).toHaveBeenCalledWith('warn', 'heads up', { x: 1 });
    });
  });

  describe('config change + health check', () => {
    it('sendConfigChange posts a config-change message to the worker', () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      host.sendConfigChange({ apiKey: 'rotated' });

      expect(ch.last()).toEqual({ kind: 'config-change', config: { apiKey: 'rotated' } });
    });

    it('healthCheck round-trips and resolves on the worker result', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.healthCheck(1000);
      const sent = ch.last() as Extract<HostToWorkerMessage, { kind: 'health-check' }>;
      expect(sent.kind).toBe('health-check');

      ch.reply({ kind: 'health-result', id: sent.id, healthy: false, message: 'missing credentials' });
      await expect(pending).resolves.toEqual({ healthy: false, message: 'missing credentials' });
    });

    // Plugin code decides what its healthCheck returns, and a string or a missing field must not read as healthy.
    it.each([['false'], [undefined], [1]])('resolves unhealthy for a healthy value of %p', async healthy => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.healthCheck(1000);
      const sent = ch.last() as Extract<HostToWorkerMessage, { kind: 'health-check' }>;
      ch.reply({ kind: 'health-result', id: sent.id, healthy: healthy as unknown as boolean });

      await expect(pending).resolves.toEqual({ healthy: false, message: undefined });
    });

    it('healthCheck resolves unhealthy on timeout so a wedged plugin never hangs the endpoint', async () => {
      jest.useFakeTimers();
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.healthCheck(100);
      jest.advanceTimersByTime(100);

      const result = await pending;
      expect(result.healthy).toBe(false);
      expect(result.message).toMatch(/timed out/i);
      jest.useRealTimers();
    });

    it('healthCheck resolves unhealthy when the worker has exited', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      ch.crash(1);

      await expect(host.healthCheck(1000)).resolves.toMatchObject({ healthy: false });
    });
  });

  describe('search bridge', () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it('calls onSearchProviderRegister when the worker declares itself a search provider', async () => {
      const ch = new FakeChannel();
      const onSearchProviderRegister = jest.fn();
      // 8th positional arg (after maxInFlightCaps) is onSearchProviderRegister.
      new PluginWorkerHost(
        ch,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        onSearchProviderRegister,
      );

      ch.reply({ kind: 'search-provider-register' });
      await flush();

      expect(onSearchProviderRegister).toHaveBeenCalledTimes(1);
    });

    it('dispatchSearch posts a search and resolves ok:true on the matching search-result', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.dispatchSearch({ query: { q: 'hello' }, timeoutMs: 1000 });
      const sent = ch.sent.find(m => m.kind === 'search') as Extract<HostToWorkerMessage, { kind: 'search' }>;
      expect(sent).toMatchObject({ kind: 'search', query: { q: 'hello' } });

      ch.reply({
        kind: 'search-result',
        id: sent.id,
        ok: true,
        results: { hits: [], total: 0, tookMs: 1, provider: 'plugin:p' },
      });
      await expect(pending).resolves.toMatchObject({ ok: true, results: { provider: 'plugin:p' } });
    });

    it('dispatchSearch resolves ok:false with the error on a failed search-result', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.dispatchSearch({ query: { q: 'x' }, timeoutMs: 1000 });
      const sent = ch.sent.find(m => m.kind === 'search') as Extract<HostToWorkerMessage, { kind: 'search' }>;

      ch.reply({ kind: 'search-result', id: sent.id, ok: false, error: 'backend down' });
      await expect(pending).resolves.toEqual({ ok: false, error: 'backend down' });
    });

    it('dispatchSearch resolves ok:false on timeout so /search is not hung', async () => {
      jest.useFakeTimers();
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);

        const pending = host.dispatchSearch({ query: { q: 'x' }, timeoutMs: 100 });
        jest.advanceTimersByTime(100);

        await expect(pending).resolves.toMatchObject({ ok: false, error: /timed out/i });
      } finally {
        jest.useRealTimers();
      }
    });

    it('drains an in-flight search to ok:false on worker exit (no stall for the full timeout)', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.dispatchSearch({ query: { q: 'x' }, timeoutMs: 5000 });
      ch.crash(1);

      await expect(pending).resolves.toMatchObject({ ok: false, error: /exit/i });
    });
  });

  describe('lifecycle timeouts', () => {
    it('rejects load() when the worker never reports ready within the timeout', async () => {
      jest.useFakeTimers();
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.load('/p/index.js', undefined, 100);
      jest.advanceTimersByTime(100);

      await expect(pending).rejects.toThrow(/timed out/i);
      jest.useRealTimers();
    });

    it('clears the load timer when ready arrives in time (no late rejection)', async () => {
      jest.useFakeTimers();
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.load('/p/index.js', undefined, 100);
      ch.reply({ kind: 'ready' });
      await expect(pending).resolves.toBeUndefined();

      jest.advanceTimersByTime(1000); // timer must have been cleared; advancing has no effect
      jest.useRealTimers();
    });

    it('rejects runLifecycle() when no result arrives within the timeout', async () => {
      jest.useFakeTimers();
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      void host.load('/p/index.js');
      ch.reply({ kind: 'ready' });

      const pending = host.runLifecycle('onEnable', 100);
      jest.advanceTimersByTime(100);

      await expect(pending).rejects.toThrow(/timed out/i);
      jest.useRealTimers();
    });

    it('clears the lifecycle timer when the result arrives in time', async () => {
      jest.useFakeTimers();
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      void host.load('/p/index.js');
      ch.reply({ kind: 'ready' });

      const pending = host.runLifecycle('onEnable', 100);
      ch.reply({ kind: 'lifecycle-result', id: lastLifecycle(ch).id, ok: true });
      await expect(pending).resolves.toBeUndefined();

      jest.advanceTimersByTime(1000); // no late rejection
      jest.useRealTimers();
    });
  });

  describe('hook re-entrancy across the worker IPC boundary (amplification guard)', () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it('a worker capability that re-fires the in-flight hook event is not re-dispatched into the worker', async () => {
      const hm = new HookManager();
      const ch = new FakeChannel();
      const EVENT = 'message:sending' as HookEvent;

      // A worker capability call (messages.sendText) that re-fires message:sending on the host — the
      // exact amplification loop: without the guard the re-fire dispatches into the worker again, which
      // sends again, unboundedly.
      const capDispatcher = async (verb: string): Promise<unknown> => {
        if (verb === 'messages.sendText') {
          await hm.execute(EVENT, { reentrant: true }, { source: 'cap' });
        }
        return { messageId: 'wamid' };
      };

      const host = new PluginWorkerHost(ch, capDispatcher, undefined, undefined, undefined, (events, run) =>
        hm.runInFlight(events as HookEvent[], run),
      );

      // The host-side shim the loader registers: dispatch the event into the worker, await its result.
      hm.register('plg', EVENT, async ctx => {
        const r = await host.dispatchHook({
          event: 'message:sending',
          data: ctx.data,
          source: ctx.source,
          timeoutMs: 5000,
        });
        return { continue: r.continue, data: r.data };
      });

      // Fire the event: the shim posts exactly ONE 'hook' message into the worker.
      const exec = hm.execute(EVENT, { n: 1 }, { source: 'test' });
      await flush();
      const firstHooks = ch.sent.filter(m => m.kind === 'hook');
      expect(firstHooks).toHaveLength(1);
      const hookId = firstHooks[0].id;
      expect(firstHooks[0].inFlight).toEqual(['message:sending']);

      // The worker, mid-handler, issues a capability that re-fires message:sending on the host. A call
      // made inside a hook handler echoes that dispatch's id and chain (WorkerCapabilityClient does this).
      ch.reply({
        kind: 'cap',
        id: 99,
        verb: 'messages.sendText',
        args: ['s1', 'c1', 'hi'],
        dispatchId: firstHooks[0].dispatchId,
        inFlight: firstHooks[0].inFlight,
      });
      await flush();
      await flush();

      // The guard must short-circuit the re-fire: still exactly ONE dispatch into the worker.
      expect(ch.sent.filter(m => m.kind === 'hook')).toHaveLength(1);

      // The worker completes the original hook; the chain resolves normally.
      ch.reply({ kind: 'hook-result', id: hookId, continue: true });
      await expect(exec).resolves.toEqual({ continue: true, data: { n: 1 } });
    });
  });

  describe('hook re-entrancy guard is scoped to the causal chain, not the worker', () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    const SENDING = 'message:sending' as HookEvent;

    // A worker with a message:sending dispatch still pending, plus an in-process moderation hook that
    // vetoes every send. The cap dispatcher reports what the veto chain decided for its send.
    const setup = (pendingEvent = 'message:sending') => {
      const hm = new HookManager();
      const ch = new FakeChannel();
      hm.register('moderation', SENDING, () => Promise.resolve({ continue: false }));
      const capDispatcher = async (): Promise<unknown> => (await hm.execute(SENDING, {}, { source: 'cap' })).continue;
      const host = new PluginWorkerHost(ch, capDispatcher, undefined, undefined, undefined, (events, run) =>
        hm.runInFlight(events as HookEvent[], run),
      );
      void host.dispatchHook({ event: pendingEvent, data: {}, source: 'test', timeoutMs: 60_000 });
      const hook = ch.sent.find((m): m is Extract<HostToWorkerMessage, { kind: 'hook' }> => m.kind === 'hook')!;
      const result = async (id: number): Promise<unknown> => {
        await flush();
        await flush();
        const reply = ch.sent.find(m => m.kind === 'cap-result' && m.id === id);
        return reply && reply.kind === 'cap-result' && reply.ok ? reply.result : reply;
      };
      return { ch, result, dispatchId: hook.dispatchId };
    };

    it('a capability call outside any hook handler still runs every message:sending veto', async () => {
      const { ch, result } = setup();
      // e.g. an ingress handler sending while the worker's own message:sending hook is pending.
      ch.reply({ kind: 'cap', id: 1, verb: 'messages.sendText', args: [] });
      await expect(result(1)).resolves.toBe(false); // vetoed, not short-circuited to continue:true
      ch.crash(); // drains the pending dispatch and its timer
    });

    it('a capability call carrying the pending dispatch id is still short-circuited', async () => {
      const { ch, result, dispatchId } = setup();
      ch.reply({ kind: 'cap', id: 2, verb: 'messages.sendText', args: [], dispatchId, inFlight: ['message:sending'] });
      await expect(result(2)).resolves.toBe(true);
      ch.crash(); // drains the pending dispatch and its timer
    });

    it('ignores a claimed event the host never dispatched to this worker', async () => {
      // Only message:sent is pending; the worker claims message:sending, the chain the send would skip.
      const { ch, result, dispatchId } = setup('message:sent');
      ch.reply({ kind: 'cap', id: 3, verb: 'messages.sendText', args: [], dispatchId, inFlight: ['message:sending'] });
      await expect(result(3)).resolves.toBe(false);
      ch.crash(); // drains the pending dispatch and its timer
    });

    it('forwards the host ancestor chain on the hook message and honours it on the way back', async () => {
      const hm = new HookManager();
      const ch = new FakeChannel();
      hm.register('moderation', SENDING, () => Promise.resolve({ continue: false }));
      const capDispatcher = async (): Promise<unknown> => (await hm.execute(SENDING, {}, { source: 'cap' })).continue;
      const host = new PluginWorkerHost(ch, capDispatcher, undefined, undefined, undefined, (events, run) =>
        hm.runInFlight(events as HookEvent[], run),
      );
      void host.dispatchHook({
        event: 'message:sent',
        data: {},
        source: 'test',
        inFlight: ['message:sending', 'message:sent'],
        timeoutMs: 60_000,
      });
      const hook = ch.sent.find((m): m is Extract<HostToWorkerMessage, { kind: 'hook' }> => m.kind === 'hook')!;
      expect(hook.inFlight).toEqual(['message:sending', 'message:sent']);
      ch.reply({
        kind: 'cap',
        id: 4,
        verb: 'messages.sendText',
        args: [],
        dispatchId: hook.dispatchId,
        inFlight: ['message:sending'],
      });
      await flush();
      await flush();
      expect(ch.sent).toContainEqual({ kind: 'cap-result', id: 4, ok: true, result: true });
      ch.crash(); // drains the pending dispatch and its timer
    });

    // A handler slower than the host's hook timeout keeps running in the worker, and what it sends from
    // there names the dispatch that timed out. Honouring that claim only until the timeout let the send
    // run outside the guard, fire message:sending again and dispatch the same slow handler once more.
    describe('a handler that outlives the host timeout', () => {
      const fakeTimers = (): void => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      };
      const guardedResult = async (
        ch: FakeChannel,
        id: number,
        inFlight: string[],
        dispatchId?: string,
      ): Promise<unknown> => {
        ch.reply({
          kind: 'cap',
          id,
          verb: 'messages.sendText',
          args: [],
          inFlight,
          ...(dispatchId === undefined ? {} : { dispatchId }),
        });
        await flush();
        await flush();
        const reply = ch.sent.find(m => m.kind === 'cap-result' && m.id === id);
        return reply && reply.kind === 'cap-result' && reply.ok ? reply.result : reply;
      };
      const build = () => {
        const hm = new HookManager();
        const ch = new FakeChannel();
        hm.register('moderation', SENDING, () => Promise.resolve({ continue: false }));
        const capDispatcher = jest.fn(
          async (): Promise<unknown> => (await hm.execute(SENDING, {}, { source: 'cap' })).continue,
        );
        const host = new PluginWorkerHost(ch, capDispatcher, undefined, undefined, undefined, (events, run) =>
          hm.runInFlight(events as HookEvent[], run),
        );
        const dispatch = (event: string) => host.dispatchHook({ event, data: {}, source: 'test', timeoutMs: 5000 });
        return { ch, dispatch, host, capDispatcher };
      };

      afterEach(() => jest.useRealTimers());

      it('keeps guarding its capability calls after the timeout, until the worker answers', async () => {
        fakeTimers();
        const { ch, dispatch } = build();
        const timedOut = dispatch('message:sending');
        const hook = ch.sent.find((m): m is Extract<HostToWorkerMessage, { kind: 'hook' }> => m.kind === 'hook')!;
        await jest.advanceTimersByTimeAsync(5000);
        await expect(timedOut).resolves.toEqual({ continue: true, error: 'hook timed out after 5000ms' });

        // The late send still short-circuits (true), rather than running the veto chain (false).
        await expect(guardedResult(ch, 1, ['message:sending'], hook.dispatchId)).resolves.toBe(true);

        // The handler finally returns: the claim is given back, so the expired dispatchId is refused
        // and an unguarded call runs the veto chain (false).
        ch.reply({ kind: 'hook-result', id: hook.id, continue: true });
        await expect(guardedResult(ch, 2, ['message:sending'], hook.dispatchId)).resolves.toMatchObject({
          kind: 'cap-result',
          id: 2,
          ok: false,
        });
        await expect(guardedResult(ch, 3, ['message:sending'])).resolves.toBe(false);
        ch.crash();
      });

      it('gives the claim back when the worker exits', async () => {
        fakeTimers();
        const { ch, dispatch, host, capDispatcher } = build();
        const timedOut = dispatch('message:sending');
        const hook = ch.sent.find((m): m is Extract<HostToWorkerMessage, { kind: 'hook' }> => m.kind === 'hook')!;
        await jest.advanceTimersByTimeAsync(5000);
        await timedOut;
        await expect(guardedResult(ch, 1, ['message:sending'], hook.dispatchId)).resolves.toBe(true);
        expect(capDispatcher).toHaveBeenCalledTimes(1);

        ch.crash();

        // Exit drains all in-flight dispatches and ignores any further caps from the dead worker.
        const internals = host as unknown as {
          inFlightDispatches: Map<string, unknown>;
          lateHookClaims: Map<number, unknown>;
        };
        expect(internals.inFlightDispatches.size).toBe(0);
        expect(internals.lateHookClaims.size).toBe(0);
        await expect(guardedResult(ch, 2, ['message:sending'], hook.dispatchId)).resolves.toBeUndefined();
        expect(capDispatcher).toHaveBeenCalledTimes(1);
      });

      it('holds a bounded number of late claims, giving the oldest back first', async () => {
        fakeTimers();
        const { ch, dispatch, host } = build();
        const first = dispatch('message:sending');
        const firstHook = ch.sent.find((m): m is Extract<HostToWorkerMessage, { kind: 'hook' }> => m.kind === 'hook')!;
        await jest.advanceTimersByTimeAsync(5000);
        await first;
        await expect(guardedResult(ch, 1, ['message:sending'], firstHook.dispatchId)).resolves.toBe(true);

        // 32 more timed-out dispatches of another event push the first one past the bound.
        for (let i = 0; i < 32; i++) {
          const next = dispatch('message:sent');
          await jest.advanceTimersByTimeAsync(5000);
          await next;
        }

        await expect(guardedResult(ch, 2, ['message:sending'], firstHook.dispatchId)).resolves.toMatchObject({
          kind: 'cap-result',
          id: 2,
          ok: false,
        });
        await expect(guardedResult(ch, 3, ['message:sending'])).resolves.toBe(false);
        // The waiter of a dispatch whose claim was given back goes with it: an answer that late is ignored,
        // and one entry per timed-out dispatch would otherwise pile up for as long as the worker lives.
        expect((host as unknown as { hookPending: Map<number, unknown> }).hookPending.size).toBe(32);
        ch.crash();
      });
    });
  });

  describe('post-crash dead-check (fail-fast, no stall)', () => {
    it('dispatchHook resolves immediately with an error reason when the worker is already dead', async () => {
      jest.useFakeTimers();
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        ch.crash(1); // worker dead — handleExit sets this.dead
        // Without the dead-check this awaits the full timeoutMs (the setTimeout never fires under fake
        // timers → the test hangs). With it, resolves synchronously.
        const result = await host.dispatchHook({
          event: 'message:sending',
          data: {},
          source: 'test',
          timeoutMs: 5000,
        });
        expect(result).toEqual({ continue: true, error: 'plugin worker is no longer running' });
      } finally {
        jest.useRealTimers();
      }
    });

    it('dispatchWebhook resolves {ok:false,status:502} immediately when the worker is already dead', async () => {
      jest.useFakeTimers();
      try {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        ch.crash(1);
        const result = await host.dispatchWebhook({
          instanceId: 'i',
          route: 'r',
          method: 'POST',
          headers: {},
          query: {},
          body: '',
          rawBody: '',
          verified: true,
          deliveryId: 'd',
          timeoutMs: 5000,
        });
        expect(result).toEqual({ ok: false, status: 502 });
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('liveness probe after a dispatch timeout', () => {
    const PROBE_MS = 1000;
    const pings = (ch: FakeChannel) =>
      ch.sent.filter((m): m is Extract<HostToWorkerMessage, { kind: 'ping' }> => m.kind === 'ping');
    const probingHost = (ch: FakeChannel, onUnresponsive: () => void) =>
      new PluginWorkerHost(
        ch,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        PROBE_MS,
        onUnresponsive,
      );
    const hook = (host: PluginWorkerHost) =>
      host.dispatchHook({ event: 'message:received', data: {}, source: 'Engine', timeoutMs: 500 });
    const webhook = (host: PluginWorkerHost) =>
      host.dispatchWebhook({
        instanceId: 'i',
        route: 'r',
        method: 'POST',
        headers: {},
        query: {},
        body: '',
        rawBody: '',
        verified: true,
        deliveryId: 'd',
        timeoutMs: 500,
      });

    // The verdict is given one loop turn after the window closes (see armProbe); a fake setImmediate
    // queued while timers are advancing runs on the next timer step.
    const verdict = () => jest.advanceTimersToNextTimer();

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('posts one ping on a hook timeout, and none while that probe is still in flight', async () => {
      const ch = new FakeChannel();
      const host = probingHost(ch, jest.fn());
      const first = hook(host);
      const second = hook(host);
      jest.advanceTimersByTime(500);
      await Promise.all([first, second]);
      expect(pings(ch)).toHaveLength(1);
    });

    it('a pong clears the probe: a slow async handler is not reported', async () => {
      const ch = new FakeChannel();
      const onUnresponsive = jest.fn();
      const host = probingHost(ch, onUnresponsive);
      const pending = hook(host);
      jest.advanceTimersByTime(500);
      await pending;
      ch.reply({ kind: 'pong', id: pings(ch)[0].id });
      jest.advanceTimersByTime(PROBE_MS * 3);
      expect(onUnresponsive).not.toHaveBeenCalled();

      // The next timeout probes again rather than being suppressed by the answered one.
      const next = hook(host);
      jest.advanceTimersByTime(500);
      await next;
      expect(pings(ch)).toHaveLength(2);
    });

    it('reports a worker that never answers the probe, exactly once', async () => {
      const ch = new FakeChannel();
      const onUnresponsive = jest.fn();
      const host = probingHost(ch, onUnresponsive);
      const pending = hook(host);
      jest.advanceTimersByTime(500);
      await pending;
      jest.advanceTimersByTime(PROBE_MS);
      verdict();
      expect(onUnresponsive).toHaveBeenCalledTimes(1);

      const again = hook(host);
      jest.advanceTimersByTime(500 + PROBE_MS * 2);
      await again;
      expect(onUnresponsive).toHaveBeenCalledTimes(1);
    });

    it('a worker still answering a backlog is not reported while its pong waits behind it', async () => {
      const ch = new FakeChannel();
      const onUnresponsive = jest.fn();
      const host = probingHost(ch, onUnresponsive);
      const pending = hook(host);
      jest.advanceTimersByTime(500);
      await pending;
      const hookId = (ch.sent.find(m => m.kind === 'hook') as { id: number }).id;

      // Late results keep arriving, each inside the window: the event loop is turning.
      for (let i = 0; i < 3; i++) {
        jest.advanceTimersByTime(PROBE_MS - 100);
        ch.reply({ kind: 'hook-result', id: hookId, continue: true });
      }
      expect(onUnresponsive).not.toHaveBeenCalled();

      // A full window with no answer at all is still reported.
      jest.advanceTimersByTime(PROBE_MS);
      verdict();
      expect(onUnresponsive).toHaveBeenCalledTimes(1);
    });

    it('log lines do not count as progress: a synchronous loop can emit them', async () => {
      const ch = new FakeChannel();
      const onUnresponsive = jest.fn();
      const host = probingHost(ch, onUnresponsive);
      const pending = hook(host);
      jest.advanceTimersByTime(500);
      await pending;
      jest.advanceTimersByTime(PROBE_MS - 100);
      ch.reply({ kind: 'log', level: 'log', message: 'still spinning' });
      jest.advanceTimersByTime(100);
      verdict();
      expect(onUnresponsive).toHaveBeenCalledTimes(1);
    });

    it('webhook and search timeouts probe too', async () => {
      for (const dispatch of [
        webhook,
        (host: PluginWorkerHost) => host.dispatchSearch({ query: { q: 'x' }, timeoutMs: 500 }),
      ]) {
        const ch = new FakeChannel();
        const onUnresponsive = jest.fn();
        const host = probingHost(ch, onUnresponsive);
        const pending = dispatch(host);
        jest.advanceTimersByTime(500);
        await pending;
        expect(pings(ch)).toHaveLength(1);
        jest.advanceTimersByTime(PROBE_MS);
        verdict();
        expect(onUnresponsive).toHaveBeenCalledTimes(1);
      }
    });

    it('does not probe when no liveness budget is configured', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const pending = hook(host);
      jest.advanceTimersByTime(500);
      await pending;
      expect(pings(ch)).toHaveLength(0);
    });

    // Real timers and a real MessagePort: the race lives in the event loop's phase order. After a host
    // stall the timers phase runs before the poll phase that delivers the port message, so a pong the
    // worker sent in time was read only after the probe timer had already fired.
    it('reads a pong that was queued while the host was stalled before giving its verdict', async () => {
      jest.useRealTimers();
      const SHORT_PROBE_MS = 50;
      const { port1, port2 } = new MessageChannel();
      const ch = new FakeChannel();
      ch.postMessage = (message: HostToWorkerMessage): void => {
        ch.sent.push(message);
        if (message.kind !== 'ping') return;
        setImmediate(() => {
          port2.postMessage({ kind: 'pong', id: message.id });
          const until = Date.now() + SHORT_PROBE_MS * 2;
          while (Date.now() < until); // the host's own loop is blocked past the probe window
        });
      };
      port1.on('message', (message: WorkerToHostMessage) => ch.reply(message));
      const onUnresponsive = jest.fn();
      const host = new PluginWorkerHost(
        ch,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        SHORT_PROBE_MS,
        onUnresponsive,
      );
      try {
        await host.dispatchHook({ event: 'message:received', data: {}, source: 'Engine', timeoutMs: 10 });
        await new Promise(resolve => setTimeout(resolve, SHORT_PROBE_MS * 4));

        expect(pings(ch)).toHaveLength(1);
        expect(onUnresponsive).not.toHaveBeenCalled();
      } finally {
        port1.close();
      }
    });

    it('a worker exit cancels a probe in flight', async () => {
      const ch = new FakeChannel();
      const onUnresponsive = jest.fn();
      const host = probingHost(ch, onUnresponsive);
      const pending = hook(host);
      jest.advanceTimersByTime(500);
      await pending;
      ch.crash(1);
      jest.advanceTimersByTime(PROBE_MS * 2);
      expect(onUnresponsive).not.toHaveBeenCalled();
    });
  });
});

// The text a worker reports is whatever its code posts. The router keeps only a string, capped in length, and a
// fixed marker for anything else, before the value is used to build an Error, a log line or a health note.
describe('the text a worker reports in a result', () => {
  const MARKER = '[non-string worker value]';
  const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  // Each level holds the level below twice: written out by String() it is 2 ** levels pieces.
  const diamond = (levels: number): unknown => {
    let value: unknown = [];
    for (let level = 0; level < levels; level++) value = [value, value];
    return structuredClone(value);
  };
  const withTextOf = (calls: { count: number }): unknown => ({
    toString: (): string => {
      calls.count++;
      return 'password=value-text';
    },
  });
  const webhook = () => ({
    instanceId: 'i',
    route: 'r',
    method: 'POST',
    headers: {},
    query: {},
    body: '{}',
    rawBody: '{}',
    verified: true,
    deliveryId: 'd1',
    timeoutMs: 1000,
  });
  const sentOf = <K extends HostToWorkerMessage['kind']>(ch: FakeChannel, kind: K): { id: number } =>
    ch.sent.find(message => message.kind === kind) as unknown as { id: number };

  // One scenario per kind: it posts the worker's reply carrying `value` as the text and returns what the host settled.
  const scenarios: Array<[string, (ch: FakeChannel, value: unknown) => Promise<string | undefined>]> = [
    [
      "an 'error' before ready",
      async (ch, value) => {
        const host = new PluginWorkerHost(ch);
        const loading = host.load('/p/index.js');
        ch.reply({ kind: 'error', error: value as string });
        return loading.then(
          () => undefined,
          (error: Error) => error.message,
        );
      },
    ],
    [
      'a failed lifecycle-result',
      async (ch, value) => {
        const host = new PluginWorkerHost(ch);
        void host.load('/p/index.js');
        ch.reply({ kind: 'ready' });
        const running = host.runLifecycle('onEnable');
        ch.reply({ kind: 'lifecycle-result', id: lastLifecycle(ch).id, ok: false, error: value as string });
        return running.then(
          () => undefined,
          (error: Error) => error.message,
        );
      },
    ],
    [
      'a hook-result with an error',
      async (ch, value) => {
        const host = new PluginWorkerHost(ch);
        const dispatched = host.dispatchHook({
          event: 'message:received',
          data: {},
          source: 'Engine',
          timeoutMs: 1000,
        });
        ch.reply({ kind: 'hook-result', id: sentOf(ch, 'hook').id, continue: true, error: value as string });
        return (await dispatched).error;
      },
    ],
    [
      'a webhook-result with an error',
      async (ch, value) => {
        const host = new PluginWorkerHost(ch);
        const dispatched = host.dispatchWebhook(webhook());
        ch.reply({ kind: 'webhook-result', id: sentOf(ch, 'webhook').id, status: 500, error: value as string });
        return (await dispatched).error;
      },
    ],
    [
      'a failed search-result',
      async (ch, value) => {
        const host = new PluginWorkerHost(ch);
        const dispatched = host.dispatchSearch({ query: { q: 'x' }, timeoutMs: 1000 });
        ch.reply({ kind: 'search-result', id: sentOf(ch, 'search').id, ok: false, error: value as string });
        const result = await dispatched;
        return result.ok ? undefined : result.error;
      },
    ],
    [
      'a health-result with a message',
      async (ch, value) => {
        const host = new PluginWorkerHost(ch);
        const checked = host.healthCheck(1000);
        ch.reply({ kind: 'health-result', id: sentOf(ch, 'health-check').id, healthy: true, message: value as string });
        return (await checked).message;
      },
    ],
  ];

  it.each(scenarios)('keeps a fixed marker for a nested array shared at every level in %s', async (_name, run) => {
    let text: string | undefined;
    const cpuMs = await leastCpuMsAsync(async () => {
      text = await run(new FakeChannel(), diamond(22));
    });

    expect(cpuMs).toBeLessThan(500);
    expect(text).toBe(MARKER);
  });

  it.each(scenarios)('does not ask an object for its own text in %s', async (_name, run) => {
    const calls = { count: 0 };

    const text = await run(new FakeChannel(), withTextOf(calls));

    expect(text).toBe(MARKER);
    expect(calls.count).toBe(0);
  });

  it.each(scenarios)('keeps a string of 8192 characters and cuts a longer one in %s', async (_name, run) => {
    const kept = await run(new FakeChannel(), 'x'.repeat(8192));
    const cut = await run(new FakeChannel(), 'x'.repeat(100_000));
    const short = await run(new FakeChannel(), 'short text');

    expect(kept).toBe('x'.repeat(8192));
    expect(cut).toBe(`${'x'.repeat(8192)}…[truncated]`);
    expect(short).toBe('short text');
  });

  it('still resolves a webhook-result without an error as ok, with a null error read as none', async () => {
    const ch = new FakeChannel();
    const host = new PluginWorkerHost(ch);
    const dispatched = host.dispatchWebhook(webhook());

    ch.reply({ kind: 'webhook-result', id: sentOf(ch, 'webhook').id, status: 200, error: null as unknown as string });

    await expect(dispatched).resolves.toMatchObject({ ok: true, status: 200, error: undefined });
  });

  it('keeps a worker error that is not text out of the exit message too', () => {
    const ch = new FakeChannel();
    const onExit = jest.fn();
    new PluginWorkerHost(ch, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onExit);

    ch.reply({ kind: 'error', error: diamond(22) as string });
    ch.crash(1);

    expect(onExit).toHaveBeenCalledWith(1, false, MARKER);
  });

  it('answers a capability request whose verb is not text with an error, without building text from it', async () => {
    const ch = new FakeChannel();
    const dispatcher = jest.fn();
    const calls = { count: 0 };
    new PluginWorkerHost(ch, dispatcher);

    ch.reply({ kind: 'cap', id: 7, verb: withTextOf(calls) as string, args: [] });
    await tick();

    expect(ch.last()).toEqual({ kind: 'cap-result', id: 7, ok: false, error: MARKER });
    expect(dispatcher).not.toHaveBeenCalled();
    expect(calls.count).toBe(0);
  });
});

describe('host-authoritative dispatch context propagation for capability calls', () => {
  const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  it('propagates hook sessionId via host-generated dispatchId and fails closed on expired dispatchId after hook-result', async () => {
    const ch = new FakeChannel();
    const dispatcher = jest.fn().mockResolvedValue({ ok: true });
    const host = new PluginWorkerHost(ch, dispatcher);

    const pending = host.dispatchHook({
      event: 'message:received',
      data: {},
      sessionId: 'sess-1',
      source: 'Engine',
      timeoutMs: 5000,
    });
    const sent = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;
    expect(typeof sent.dispatchId).toBe('string');
    expect(sent.dispatchId).not.toBe('');

    ch.reply({
      kind: 'cap',
      id: 1,
      verb: 'net.fetch',
      args: ['https://s1.example/a'],
      dispatchId: sent.dispatchId,
    });
    await flush();
    expect(dispatcher).toHaveBeenNthCalledWith(
      1,
      'net.fetch',
      ['https://s1.example/a'],
      { sessionId: 'sess-1' },
      expect.any(AbortSignal),
    );

    // Reply finishes the dispatch: reusing the expired dispatchId must fail closed without invoking dispatcher.
    ch.reply({ kind: 'hook-result', id: sent.id, continue: true });
    await pending;

    ch.reply({
      kind: 'cap',
      id: 2,
      verb: 'net.fetch',
      args: ['https://s1.example/b'],
      dispatchId: sent.dispatchId,
    });
    await flush();
    expect(dispatcher).toHaveBeenCalledTimes(1);
    expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 2)).toMatchObject({
      kind: 'cap-result',
      id: 2,
      ok: false,
      error: expect.stringMatching(/dispatch context/i) as string,
    });
  });

  it('propagates webhook sessionId and instanceId via host-generated dispatchId and fails closed after reply', async () => {
    const ch = new FakeChannel();
    const dispatcher = jest.fn().mockResolvedValue({ ok: true });
    const host = new PluginWorkerHost(ch, dispatcher);

    const pending = host.dispatchWebhook({
      instanceId: 'inst-A',
      route: 'events',
      method: 'POST',
      headers: {},
      query: {},
      body: '{}',
      rawBody: '{}',
      verified: true,
      deliveryId: 'd1',
      sessionId: 'sess-1',
      timeoutMs: 5000,
    });
    const sent = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
    expect(typeof sent.dispatchId).toBe('string');

    ch.reply({
      kind: 'cap',
      id: 10,
      verb: 'net.fetch',
      args: ['https://inst-a.example/x'],
      dispatchId: sent.dispatchId,
    });
    await flush();
    expect(dispatcher).toHaveBeenNthCalledWith(
      1,
      'net.fetch',
      ['https://inst-a.example/x'],
      {
        sessionId: 'sess-1',
        instanceId: 'inst-A',
      },
      expect.any(AbortSignal),
    );

    ch.reply({ kind: 'webhook-result', id: sent.id, status: 200 });
    await pending;

    ch.reply({
      kind: 'cap',
      id: 11,
      verb: 'net.fetch',
      args: ['https://inst-a.example/y'],
      dispatchId: sent.dispatchId,
    });
    await flush();
    expect(dispatcher).toHaveBeenCalledTimes(1);
    expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 11)).toMatchObject({
      kind: 'cap-result',
      id: 11,
      ok: false,
    });
  });

  it('fails closed on forged dispatchIds, retains late hook dispatchId until reply, and clears on termination', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ ok: true });
      const host = new PluginWorkerHost(ch, dispatcher);

      const hook = host.dispatchHook({
        event: 'message:received',
        data: {},
        sessionId: 'sess-1',
        source: 'Engine',
        timeoutMs: 200,
      });
      const hookSent = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;

      // Forged dispatchId must fail closed without invoking dispatcher.
      ch.reply({
        kind: 'cap',
        id: 1,
        verb: 'net.fetch',
        args: ['https://forged.example'],
        dispatchId: 'sess-2',
        sessionId: 'sess-2',
        instanceId: 'inst-2',
      } as unknown as WorkerToHostMessage);
      await flush();
      expect(dispatcher).not.toHaveBeenCalled();
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({
        kind: 'cap-result',
        id: 1,
        ok: false,
      });

      // Hook timeout retains dispatchId under late claim so a slow handler stays scoped to sess-1.
      await jest.advanceTimersByTimeAsync(200);
      await hook;
      ch.reply({
        kind: 'cap',
        id: 2,
        verb: 'net.fetch',
        args: ['https://late-hook.example'],
        dispatchId: hookSent.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenNthCalledWith(
        1,
        'net.fetch',
        ['https://late-hook.example'],
        {
          sessionId: 'sess-1',
        },
        expect.any(AbortSignal),
      );

      // Late hook-result releases the dispatchId; subsequent reuse fails closed.
      ch.reply({ kind: 'hook-result', id: hookSent.id, continue: true });
      ch.reply({
        kind: 'cap',
        id: 3,
        verb: 'net.fetch',
        args: ['https://after-late-reply.example'],
        dispatchId: hookSent.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(1);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 3)).toMatchObject({
        kind: 'cap-result',
        id: 3,
        ok: false,
      });

      // Termination clears in-flight webhook dispatchIds too.
      void host.dispatchWebhook({
        instanceId: 'inst-B',
        route: 'events',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'd2',
        sessionId: 'sess-2',
        timeoutMs: 5000,
      });
      const webhookSent = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
      expect(typeof webhookSent.dispatchId).toBe('string');

      await host.terminate();
      expect((host as unknown as { inFlightDispatches: Map<string, unknown> }).inFlightDispatches.size).toBe(0);
      ch.reply({
        kind: 'cap',
        id: 4,
        verb: 'net.fetch',
        args: ['https://after-terminate.example'],
        dispatchId: webhookSent.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(1);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 4)).toBeUndefined();
      ch.crash();
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears inFlightDispatches on unexpected worker crash without prior terminate()', async () => {
    const ch = new FakeChannel();
    const dispatcher = jest.fn().mockResolvedValue({ ok: true });
    const host = new PluginWorkerHost(ch, dispatcher);

    const hook = host.dispatchHook({
      event: 'message:received',
      data: {},
      sessionId: 'sess-1',
      source: 'Engine',
      timeoutMs: 5000,
    });
    const hookSent = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;

    ch.crash(1);
    await hook;
    expect((host as unknown as { inFlightDispatches: Map<string, unknown> }).inFlightDispatches.size).toBe(0);

    ch.reply({
      kind: 'cap',
      id: 1,
      verb: 'net.fetch',
      args: ['https://after-crash.example'],
      dispatchId: hookSent.dispatchId,
    });
    await flush();
    expect(dispatcher).not.toHaveBeenCalled();
    expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toBeUndefined();
  });

  it('cleans up inFlightDispatches, pending maps, and timers when postMessage throws', async () => {
    const ch = new FakeChannel();
    ch.postMessage = () => {
      throw new Error('DataCloneError: uncloneable value');
    };
    const host = new PluginWorkerHost(ch);

    await expect(
      host.dispatchHook({
        event: 'message:received',
        data: {},
        sessionId: 'sess-1',
        source: 'Engine',
        timeoutMs: 5000,
      }),
    ).rejects.toThrow('DataCloneError');

    await expect(
      host.dispatchWebhook({
        instanceId: 'inst-A',
        route: 'events',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'd1',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      }),
    ).rejects.toThrow('DataCloneError');

    const internals = host as unknown as {
      inFlightDispatches: Map<string, unknown>;
      hookPending: Map<number, unknown>;
      webhookPending: Map<number, unknown>;
    };
    expect(internals.inFlightDispatches.size).toBe(0);
    expect(internals.hookPending.size).toBe(0);
    expect(internals.webhookPending.size).toBe(0);
  });

  it('refuses a held net.fetch that outlives its dispatch instead of posting it without dispatchId', async () => {
    const sent: WorkerToHostMessage[] = [];
    const client = new WorkerCapabilityClient(m => sent.push(m));
    const hooks = new WorkerHookRegistry(m => sent.push(m));

    for (let i = 0; i < SANDBOX_MAX_PENDING_CAPS; i++) {
      void client.call('storage.get', [i]);
    }
    let heldFetch!: Promise<unknown>;
    hooks.register('message:received', () => {
      heldFetch = client.call('net.fetch', ['https://s1.example/held']);
      heldFetch.catch(() => undefined);
      return { continue: true };
    });

    await hooks.handleHook({
      kind: 'hook',
      id: 1,
      dispatchId: 'disp-1',
      event: 'message:received',
      data: {},
      source: 'Engine',
    });

    // Free a slot after the dispatch has already returned.
    const firstCap = sent[0] as Extract<WorkerToHostMessage, { kind: 'cap' }>;
    client.handleResult({ kind: 'cap-result', id: firstCap.id, ok: true, result: null });

    await expect(heldFetch).rejects.toThrow(/net\.fetch/);
    const postedFetches = sent.filter(m => m.kind === 'cap' && m.verb === 'net.fetch');
    expect(postedFetches).toEqual([]);
  });

  it('wires worker hook and webhook handlers through WorkerCapabilityClient with automatic dispatchId echo', async () => {
    const seenContexts: Array<{ verb: string; url: unknown; ctx?: { sessionId?: string; instanceId?: string } }> = [];
    const dispatcher = jest.fn(
      (verb: string, args: unknown[], dispatchContext?: { sessionId?: string; instanceId?: string }) => {
        seenContexts.push({ verb, url: args[0], ctx: dispatchContext });
        return Promise.resolve({ ok: true });
      },
    );

    // Loopback channel connecting real PluginWorkerHost to real WorkerHookRegistry, WebhookRegistry,
    // and WorkerCapabilityClient without spawning a thread.
    let hostListener: ((m: WorkerToHostMessage) => void) | undefined;
    const workerSend = (m: WorkerToHostMessage): void => {
      setImmediate(() => hostListener?.(m));
    };
    const capClient = new WorkerCapabilityClient(workerSend);
    const hookReg = new WorkerHookRegistry(workerSend);
    const webhookReg = new WebhookRegistry(workerSend);

    const channel: PluginWorkerChannel = {
      postMessage: (msg: HostToWorkerMessage) => {
        if (msg.kind === 'cap-result') capClient.handleResult(msg);
        else if (msg.kind === 'hook') void hookReg.handleHook(msg);
        else if (msg.kind === 'webhook') void webhookReg.handleWebhook(msg);
      },
      onMessage: cb => {
        hostListener = cb;
      },
      onExit: () => undefined,
      terminate: () => Promise.resolve(),
    };

    const host = new PluginWorkerHost(channel, dispatcher);

    let deferredHookFetch!: () => Promise<unknown>;
    hookReg.register('message:received', async () => {
      await capClient.call('net.fetch', ['https://hook-s1.example/a']);
      deferredHookFetch = () => capClient.call('net.fetch', ['https://deferred.example/b']);
      return { continue: true };
    });

    // Even when webhook message carries no `config`, dispatchId must still flow through hookConfigStore.
    webhookReg.register('events', async () => {
      await capClient.call('net.fetch', ['https://webhook-inst.example/c']);
      return { status: 200 };
    });

    await host.dispatchHook({
      event: 'message:received',
      data: {},
      sessionId: 'sess-1',
      source: 'Engine',
      timeoutMs: 5000,
    });
    await deferredHookFetch();
    await host.dispatchWebhook({
      instanceId: 'inst-A',
      route: 'events',
      method: 'POST',
      headers: {},
      query: {},
      body: '{}',
      rawBody: '{}',
      verified: true,
      deliveryId: 'd1',
      sessionId: 'sess-2',
      timeoutMs: 5000,
    });

    expect(seenContexts).toEqual([
      { verb: 'net.fetch', url: 'https://hook-s1.example/a', ctx: { sessionId: 'sess-1' } },
      { verb: 'net.fetch', url: 'https://deferred.example/b', ctx: undefined },
      { verb: 'net.fetch', url: 'https://webhook-inst.example/c', ctx: { sessionId: 'sess-2', instanceId: 'inst-A' } },
    ]);
  });
});

describe('capability cancellation, unsettled zombie cap, idle liveness, and originHook guard', () => {
  const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  const microFlush = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const pings = (ch: FakeChannel) =>
    ch.sent.filter((m): m is Extract<HostToWorkerMessage, { kind: 'ping' }> => m.kind === 'ping');

  it('aborts the AbortSignal passed to capDispatcher on capTimeoutMs timeout', async () => {
    jest.useFakeTimers();
    try {
      const ch = new FakeChannel();
      let capturedSignal: AbortSignal | undefined;
      const dispatcher = jest.fn(
        (_verb: string, _args: unknown[], _ctx?: unknown, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            capturedSignal = signal;
            signal?.addEventListener('abort', () => reject(new Error('aborted by host')));
          }),
      );
      new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, undefined, 2, undefined, undefined, 100);

      ch.reply({ kind: 'cap', id: 1, verb: 'net.fetch', args: ['https://example.com'] });
      await microFlush();
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal?.aborted).toBe(false);

      jest.advanceTimersByTime(100);
      await microFlush();
      expect(capturedSignal?.aborted).toBe(true);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/timed out after 100ms/) as string,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('aborts in-flight capability AbortSignals on terminate() and worker exit', async () => {
    const ch1 = new FakeChannel();
    let sig1: AbortSignal | undefined;
    const d1 = jest.fn((_v: string, _a: unknown[], _c?: unknown, signal?: AbortSignal) => {
      sig1 = signal;
      return new Promise(() => undefined);
    });
    const host1 = new PluginWorkerHost(ch1, d1);
    ch1.reply({ kind: 'cap', id: 1, verb: 'net.fetch', args: ['https://example.com'] });
    await flush();
    expect(sig1?.aborted).toBe(false);
    await host1.terminate();
    expect(sig1?.aborted).toBe(true);

    const ch2 = new FakeChannel();
    let sig2: AbortSignal | undefined;
    const d2 = jest.fn((_v: string, _a: unknown[], _c?: unknown, signal?: AbortSignal) => {
      sig2 = signal;
      return new Promise(() => undefined);
    });
    new PluginWorkerHost(ch2, d2);
    ch2.reply({ kind: 'cap', id: 2, verb: 'net.fetch', args: ['https://example.com'] });
    await flush();
    expect(sig2?.aborted).toBe(false);
    ch2.crash(1);
    expect(sig2?.aborted).toBe(true);
  });

  it('bounds repeated hung non-cancellable caps and recovers once zombies settle', async () => {
    jest.useFakeTimers();
    try {
      const ch = new FakeChannel();
      const settlers: Array<(v: unknown) => void> = [];
      const dispatcher = jest.fn(() => new Promise(resolve => settlers.push(resolve)));
      // maxInFlightCaps = 2, capTimeoutMs = 100 -> ceiling for active + unsettled = 4.
      new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, undefined, 2, undefined, undefined, 100);

      // Accumulate 4 hung non-cancellable timed-out calls across 2 rounds.
      ch.reply({ kind: 'cap', id: 1, verb: 'engine.getContacts', args: [] });
      ch.reply({ kind: 'cap', id: 2, verb: 'engine.getContacts', args: [] });
      await microFlush();
      jest.advanceTimersByTime(100);
      await microFlush();

      ch.reply({ kind: 'cap', id: 3, verb: 'engine.getContacts', args: [] });
      ch.reply({ kind: 'cap', id: 4, verb: 'engine.getContacts', args: [] });
      await microFlush();
      jest.advanceTimersByTime(100);
      await microFlush();
      expect(dispatcher).toHaveBeenCalledTimes(4);

      // 5th call hits the unsettled zombie ceiling and is rejected without invoking dispatcher.
      ch.reply({ kind: 'cap', id: 5, verb: 'engine.getContacts', args: [] });
      await microFlush();
      expect(dispatcher).toHaveBeenCalledTimes(4);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 5)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/timed-out|unsettled|too many/i) as string,
      });

      // Settling one zombie frees room for a new capability call.
      settlers[0]({ late: true });
      await microFlush();
      ch.reply({ kind: 'cap', id: 6, verb: 'engine.getContacts', args: [] });
      await microFlush();
      expect(dispatcher).toHaveBeenCalledTimes(5);
    } finally {
      jest.useRealTimers();
    }
  });

  it('invokes probeLiveness() when healthCheck() times out', async () => {
    jest.useFakeTimers();
    try {
      const ch = new FakeChannel();
      const onUnresponsive = jest.fn();
      const host = new PluginWorkerHost(
        ch,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        1000,
        onUnresponsive,
      );

      const pending = host.healthCheck(250);
      jest.advanceTimersByTime(250);
      await expect(pending).resolves.toEqual({ healthy: false, message: 'health check timed out' });
      expect(pings(ch)).toHaveLength(1);

      jest.advanceTimersByTime(1000);
      jest.advanceTimersToNextTimer();
      expect(onUnresponsive).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('probes an idle worker periodically when livenessIntervalMs is set and clears the timer on terminate', async () => {
    jest.useFakeTimers();
    try {
      const ch = new FakeChannel();
      const onUnresponsive = jest.fn();
      const host = new PluginWorkerHost(
        ch,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        500,
        onUnresponsive,
        2000,
      );

      // No periodic ping before load resolves ready.
      jest.advanceTimersByTime(5000);
      expect(pings(ch)).toHaveLength(0);

      const loading = host.load('/fake/plugin.js');
      ch.reply({ kind: 'ready' });
      await loading;

      // Worker activity resets idle timer; ping fires once idle >= livenessIntervalMs.
      jest.advanceTimersByTime(1999);
      expect(pings(ch)).toHaveLength(0);

      jest.advanceTimersByTime(1);
      expect(pings(ch)).toHaveLength(1);

      // Answering pong keeps the worker healthy and resets activity.
      ch.reply({ kind: 'pong', id: pings(ch)[0].id });
      jest.advanceTimersByTime(1500);
      expect(onUnresponsive).not.toHaveBeenCalled();

      // Next idle window triggers another probe; unanswered triggers onUnresponsive.
      jest.advanceTimersByTime(500);
      expect(pings(ch)).toHaveLength(2);
      jest.advanceTimersByTime(500);
      jest.advanceTimersToNextTimer();
      expect(onUnresponsive).toHaveBeenCalledTimes(1);

      await host.terminate();
      jest.advanceTimersByTime(10_000);
      expect(pings(ch)).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a forged originHook when no matching hook dispatch is in flight', async () => {
    const ch = new FakeChannel();
    const hm = new HookManager();
    const seenInFlight: boolean[] = [];
    const dispatcher = jest.fn(() => {
      seenInFlight.push(hm.isEventInFlight('message:sent'));
      return Promise.resolve({ ok: true });
    });
    const host = new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, (events, run) =>
      hm.runInFlight(events as HookEvent[], run),
    );

    // Case 1: no active dispatch at all -> forged originHook ignored.
    ch.reply({
      kind: 'cap',
      id: 1,
      verb: 'messages.sendText',
      args: ['s1', 'c1', 'hi'],
      originHook: 'message:sent',
    });
    await flush();

    // Case 2: active message:received dispatch -> forging originHook: 'message:sent' ignored.
    const recv = host.dispatchHook({
      event: 'message:received',
      data: {},
      sessionId: 's1',
      source: 'Engine',
      timeoutMs: 5000,
    });
    const recvMsg = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;
    ch.reply({
      kind: 'cap',
      id: 2,
      verb: 'messages.sendText',
      args: ['s1', 'c1', 'hi'],
      dispatchId: recvMsg.dispatchId,
      originHook: 'message:sent',
    });
    await flush();
    ch.reply({ kind: 'hook-result', id: recvMsg.id, continue: true });
    await recv;

    // Case 3: active message:sent dispatch -> matching originHook accepted.
    const sentHook = host.dispatchHook({
      event: 'message:sent',
      data: {},
      sessionId: 's1',
      source: 'Engine',
      timeoutMs: 5000,
    });
    const sentMsg = ch.sent
      .filter((m): m is Extract<HostToWorkerMessage, { kind: 'hook' }> => m.kind === 'hook')
      .at(-1)!;
    ch.reply({
      kind: 'cap',
      id: 3,
      verb: 'messages.sendText',
      args: ['s1', 'c1', 'hi'],
      dispatchId: sentMsg.dispatchId,
      originHook: 'message:sent',
    });
    await flush();
    ch.reply({ kind: 'hook-result', id: sentMsg.id, continue: true });
    await sentHook;

    expect(seenInFlight).toEqual([false, false, true]);
  });

  it('enforces host-recorded hook guard even when the worker omits originHook and inFlight', async () => {
    const ch = new FakeChannel();
    const hm = new HookManager();
    const seenInFlight: boolean[] = [];
    const dispatcher = jest.fn(() => {
      seenInFlight.push(hm.isEventInFlight('message:sent'));
      return Promise.resolve({ ok: true });
    });
    const host = new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, (events, run) =>
      hm.runInFlight(events as HookEvent[], run),
    );

    const sentHook = host.dispatchHook({
      event: 'message:sent',
      data: {},
      sessionId: 's1',
      source: 'Engine',
      timeoutMs: 5000,
    });
    const sentMsg = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;

    // Worker sends a cap referencing the active message:sent dispatchId while omitting both
    // originHook and inFlight; the host must still guard using its recorded dispatch chain.
    ch.reply({
      kind: 'cap',
      id: 1,
      verb: 'messages.sendText',
      args: ['s1', 'c1', 'hi'],
      dispatchId: sentMsg.dispatchId,
    });
    await flush();

    ch.reply({ kind: 'hook-result', id: sentMsg.id, continue: true });
    await sentHook;

    expect(seenInFlight).toEqual([true]);
  });

  it('blocks cross-dispatch inFlight spoofing when message:sent and message:received are concurrently active', async () => {
    const ch = new FakeChannel();
    const hm = new HookManager();
    const observed: Array<{ received: boolean; sent: boolean }> = [];
    const dispatcher = jest.fn(() => {
      observed.push({
        received: hm.isEventInFlight('message:received'),
        sent: hm.isEventInFlight('message:sent'),
      });
      return Promise.resolve({ ok: true });
    });
    const host = new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, (events, run) =>
      hm.runInFlight(events as HookEvent[], run),
    );

    const sentHook = host.dispatchHook({
      event: 'message:sent',
      data: {},
      sessionId: 's1',
      source: 'Engine',
      timeoutMs: 5000,
    });
    const recvHook = host.dispatchHook({
      event: 'message:received',
      data: {},
      sessionId: 's1',
      source: 'Engine',
      timeoutMs: 5000,
    });
    const webhook = host.dispatchWebhook({
      instanceId: 'inst-1',
      route: '/hook',
      method: 'POST',
      headers: {},
      query: {},
      body: '{}',
      rawBody: '{}',
      verified: true,
      deliveryId: 'd-1',
      sessionId: 's1',
      timeoutMs: 5000,
    });

    const hookMsgs = ch.sent.filter((m): m is Extract<HostToWorkerMessage, { kind: 'hook' }> => m.kind === 'hook');
    const sentMsg = hookMsgs.find(m => m.event === 'message:sent')!;
    const recvMsg = hookMsgs.find(m => m.event === 'message:received')!;
    const webhookMsg = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;

    // A cap from message:received attempts to spoof inFlight: ['message:sent'] while a
    // message:sent dispatch is active on the same worker.
    ch.reply({
      kind: 'cap',
      id: 1,
      verb: 'messages.sendText',
      args: ['s1', 'c1', 'reply'],
      dispatchId: recvMsg.dispatchId,
      inFlight: ['message:received', 'message:sent'],
      originHook: 'message:sent',
    });
    // A cap from an ingress webhook attempts to spoof inFlight: ['message:sent'].
    ch.reply({
      kind: 'cap',
      id: 2,
      verb: 'messages.sendText',
      args: ['s1', 'c1', 'ingress'],
      dispatchId: webhookMsg.dispatchId,
      inFlight: ['message:sent'],
      originHook: 'message:sent',
    });
    await flush();

    ch.reply({ kind: 'hook-result', id: recvMsg.id, continue: true });
    ch.reply({ kind: 'hook-result', id: sentMsg.id, continue: true });
    ch.reply({ kind: 'webhook-result', id: webhookMsg.id, status: 200 });
    await Promise.all([sentHook, recvHook, webhook]);

    expect(observed).toEqual([
      { received: true, sent: false },
      { received: false, sent: false },
    ]);
  });

  it('clears pending withCapTimeout timers on terminate() and worker exit with no late cap-result or warnings', async () => {
    jest.useFakeTimers();
    try {
      for (const mode of ['terminate', 'exit'] as const) {
        const ch = new FakeChannel();
        const signals: AbortSignal[] = [];
        const onLog = jest.fn();
        const dispatcher = jest.fn((_verb: string, _args: unknown[], _ctx?: unknown, signal?: AbortSignal) => {
          if (signal) signals.push(signal);
          // Never settles even after signal aborts (models an un-cancellable capability call).
          return new Promise(() => undefined);
        });
        const host = new PluginWorkerHost(
          ch,
          dispatcher,
          undefined,
          undefined,
          onLog,
          undefined,
          4,
          undefined,
          undefined,
          1_000,
        );

        ch.reply({ kind: 'cap', id: 1, verb: 'messages.sendText', args: ['s1', 'c1', 'hi'] });
        await microFlush();
        expect(signals).toHaveLength(1);
        expect(signals[0].aborted).toBe(false);
        expect(jest.getTimerCount()).toBeGreaterThan(0);

        if (mode === 'terminate') {
          await host.terminate();
        } else {
          ch.crash(1);
        }
        await microFlush();

        expect(signals[0].aborted).toBe(true);
        expect(jest.getTimerCount()).toBe(0);

        jest.advanceTimersByTime(10_000);
        await microFlush();

        expect(ch.sent.filter(m => m.kind === 'cap-result')).toHaveLength(0);
        expect(onLog).not.toHaveBeenCalled();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores worker-claimed inFlight when dispatchId is omitted even while matching hooks are active', async () => {
    const ch = new FakeChannel();
    const hm = new HookManager();
    const observed: Array<{ sending: boolean; sent: boolean }> = [];
    const dispatcher = jest.fn(() => {
      observed.push({
        sending: hm.isEventInFlight('message:sending'),
        sent: hm.isEventInFlight('message:sent'),
      });
      return Promise.resolve({ ok: true });
    });
    const host = new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, (events, run) =>
      hm.runInFlight(events as HookEvent[], run),
    );

    const sendingHook = host.dispatchHook({
      event: 'message:sending',
      data: {},
      sessionId: 's1',
      source: 'MessageService',
      timeoutMs: 5000,
    });
    const sentHook = host.dispatchHook({
      event: 'message:sent',
      data: {},
      sessionId: 's1',
      source: 'Engine',
      timeoutMs: 5000,
    });
    const hookMsgs = ch.sent.filter((m): m is Extract<HostToWorkerMessage, { kind: 'hook' }> => m.kind === 'hook');

    // Worker omits dispatchId and attempts to spoof inFlight: ['message:sent', 'message:sending']
    // while both hooks are concurrently active on the worker.
    ch.reply({
      kind: 'cap',
      id: 1,
      verb: 'messages.sendText',
      args: ['s1', 'c1', 'spoof'],
      inFlight: ['message:sent', 'message:sending'],
      originHook: 'message:sent',
    });
    await flush();

    for (const msg of hookMsgs) {
      ch.reply({ kind: 'hook-result', id: msg.id, continue: true });
    }
    await Promise.all([sendingHook, sentHook]);

    expect(observed).toEqual([{ sending: false, sent: false }]);
  });

  it('ignores capability calls arriving while channel.terminate() is pending', async () => {
    const ch = new FakeChannel();
    let finishTerminate!: () => void;
    ch.terminate = () =>
      new Promise<void>(resolve => {
        finishTerminate = resolve;
      });
    const dispatcher = jest.fn().mockResolvedValue({ ok: true });
    const host = new PluginWorkerHost(ch, dispatcher);

    const terminating = host.terminate();

    // A late cap arrives from the worker before channel.terminate() finishes.
    ch.reply({
      kind: 'cap',
      id: 1,
      verb: 'messages.sendText',
      args: ['s1', 'c1', 'late'],
    });
    await flush();

    expect(dispatcher).not.toHaveBeenCalled();
    expect(ch.sent.filter(m => m.kind === 'cap-result')).toHaveLength(0);

    finishTerminate();
    await terminating;
  });

  describe('webhook capability deadline alignment, abort on timeout, and retry idempotency', () => {
    it('aborts an in-flight conversation.send cap when dispatchWebhook hits its timeout before capTimeoutMs * 4', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        let capturedSignal: AbortSignal | undefined;
        const dispatcher = jest.fn(
          (_verb: string, _args: unknown[], _ctx?: unknown, signal?: AbortSignal) =>
            new Promise((_resolve, reject) => {
              capturedSignal = signal;
              signal?.addEventListener('abort', () => reject(new Error('aborted by webhook timeout')));
            }),
        );
        // capTimeoutMs=30000 -> SEND_CAP_VERBS would otherwise allow 120000ms while webhook timeoutMs=5000.
        const host = new PluginWorkerHost(
          ch,
          dispatcher,
          undefined,
          undefined,
          undefined,
          undefined,
          4,
          undefined,
          undefined,
          30000,
        );

        const pending = host.dispatchWebhook({
          instanceId: 'inst-1',
          route: 'chatwoot',
          method: 'POST',
          headers: {},
          query: {},
          body: '{}',
          rawBody: '{}',
          verified: true,
          deliveryId: 'del-abort-1',
          sessionId: 'sess-1',
          timeoutMs: 5000,
        });
        const sent = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;

        ch.reply({
          kind: 'cap',
          id: 1,
          verb: 'conversation.send',
          args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'hello' }],
          dispatchId: sent.dispatchId,
        });
        await microFlush();
        expect(capturedSignal?.aborted).toBe(false);

        jest.advanceTimersByTime(5000);
        await microFlush();

        await expect(pending).resolves.toMatchObject({ ok: false, status: 504 });
        expect(capturedSignal?.aborted).toBe(true);
        // The worker is alive and its handler still awaits the call, so the call is answered as timed out.
        expect(ch.sent.filter(m => m.kind === 'cap-result')).toEqual([
          { kind: 'cap-result', id: 1, ok: false, error: 'webhook dispatch timed out after 5000ms' },
        ]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('holds a call cut off by the webhook deadline against the unsettled bound until its host work settles', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const settlers: Array<(v: unknown) => void> = [];
        // Work that ignores its AbortSignal, like a verb that cannot be cancelled.
        const dispatcher = jest.fn(() => new Promise(resolve => settlers.push(resolve)));
        const onLog = jest.fn();
        // maxInFlightCaps = 1 (7th arg) -> ceiling for active + unsettled = 2.
        const host = new PluginWorkerHost(ch, dispatcher, undefined, undefined, onLog, undefined, 1);
        const overrun = async (capId: number): Promise<void> => {
          const pending = host.dispatchWebhook({
            instanceId: 'inst-1',
            route: 'chatwoot',
            method: 'POST',
            headers: {},
            query: {},
            body: '{}',
            rawBody: '{}',
            verified: true,
            deliveryId: `del-overrun-${capId}`,
            sessionId: 'sess-1',
            timeoutMs: 5000,
          });
          const sent = ch.last() as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
          ch.reply({
            kind: 'cap',
            id: capId,
            verb: 'engine.getContacts',
            args: ['sess-1'],
            dispatchId: sent.dispatchId,
          });
          await microFlush();
          jest.advanceTimersByTime(5000);
          await expect(pending).resolves.toMatchObject({ ok: false, status: 504 });
        };

        await overrun(1);
        await overrun(2);
        expect(dispatcher).toHaveBeenCalledTimes(2);
        expect(ch.sent.filter(m => m.kind === 'cap-result')).toMatchObject([
          { id: 1, ok: false },
          { id: 2, ok: false },
        ]);

        // Both calls were answered, but their work is still running: a third is refused at the ceiling.
        ch.reply({ kind: 'cap', id: 3, verb: 'engine.getContacts', args: ['sess-1'] });
        await microFlush();
        expect(dispatcher).toHaveBeenCalledTimes(2);
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 3)).toMatchObject({
          ok: false,
          error: expect.stringMatching(/too many unsettled timed-out/) as string,
        });

        // The first one settles late: warned once, and its place is free again.
        settlers[0]({ late: true });
        await microFlush();
        expect(onLog).toHaveBeenCalledTimes(1);
        expect(onLog).toHaveBeenCalledWith(
          'warn',
          expect.stringMatching(/late result was discarded/),
          expect.objectContaining({ action: 'sandbox_cap_late_settle', verb: 'engine.getContacts' }),
        );
        ch.reply({ kind: 'cap', id: 4, verb: 'engine.getContacts', args: ['sess-1'] });
        await microFlush();
        expect(dispatcher).toHaveBeenCalledTimes(3);
      } finally {
        jest.useRealTimers();
      }
    });

    it('posts no cap-result for a call of a webhook dispatch once the worker is torn down, also past the deadline', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        for (const mode of ['terminate', 'exit'] as const) {
          const ch = new FakeChannel();
          const signals: AbortSignal[] = [];
          const onLog = jest.fn();
          const dispatcher = jest.fn((_verb: string, _args: unknown[], _ctx?: unknown, signal?: AbortSignal) => {
            if (signal) signals.push(signal);
            return new Promise(() => undefined);
          });
          const host = new PluginWorkerHost(ch, dispatcher, undefined, undefined, onLog);

          const pending = host.dispatchWebhook({
            instanceId: 'inst-1',
            route: 'chatwoot',
            method: 'POST',
            headers: {},
            query: {},
            body: '{}',
            rawBody: '{}',
            verified: true,
            deliveryId: `del-teardown-${mode}`,
            sessionId: 'sess-1',
            timeoutMs: 5000,
          });
          const sent = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
          ch.reply({
            kind: 'cap',
            id: 1,
            verb: 'engine.getContacts',
            args: ['sess-1'],
            dispatchId: sent.dispatchId,
          });
          await microFlush();
          expect(signals).toHaveLength(1);

          if (mode === 'terminate') {
            await host.terminate();
          } else {
            ch.crash(1);
          }
          expect(signals[0].aborted).toBe(true);

          // The dispatch deadline passes after the teardown: the worker is gone, so nothing is posted to it.
          jest.advanceTimersByTime(5000);
          await microFlush();
          await expect(pending).resolves.toMatchObject({ ok: false });
          expect(ch.sent.filter(m => m.kind === 'cap-result')).toEqual([]);
          expect(onLog).not.toHaveBeenCalled();
        }
      } finally {
        jest.useRealTimers();
      }
    });

    it('caps conversation.send timeout to remaining webhook dispatch deadline rather than 120s', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        let capturedSignal: AbortSignal | undefined;
        const dispatcher = jest.fn(
          (_verb: string, _args: unknown[], _ctx?: unknown, signal?: AbortSignal) =>
            new Promise((_resolve, reject) => {
              capturedSignal = signal;
              signal?.addEventListener('abort', () => reject(new Error('aborted on remaining deadline')));
            }),
        );
        const host = new PluginWorkerHost(
          ch,
          dispatcher,
          undefined,
          undefined,
          undefined,
          undefined,
          4,
          undefined,
          undefined,
          30000,
        );

        const pending = host.dispatchWebhook({
          instanceId: 'inst-1',
          route: 'chatwoot',
          method: 'POST',
          headers: {},
          query: {},
          body: '{}',
          rawBody: '{}',
          verified: true,
          deliveryId: 'del-rem-1',
          sessionId: 'sess-1',
          timeoutMs: 5000,
        });
        const sent = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;

        jest.advanceTimersByTime(3000);
        ch.reply({
          kind: 'cap',
          id: 1,
          verb: 'conversation.send',
          args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'late cap' }],
          dispatchId: sent.dispatchId,
        });
        await microFlush();
        expect(capturedSignal?.aborted).toBe(false);

        jest.advanceTimersByTime(2000);
        await microFlush();

        await expect(pending).resolves.toMatchObject({ ok: false, status: 504 });
        expect(capturedSignal?.aborted).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    describe('which timeout a call cut off by the webhook deadline reports', () => {
      const webhook = (host: PluginWorkerHost, onTimeout: () => void) =>
        host.dispatchWebhook({
          instanceId: 'inst-1',
          route: 'chatwoot',
          method: 'POST',
          headers: {},
          query: {},
          body: '{}',
          rawBody: '{}',
          verified: true,
          deliveryId: 'del-race-1',
          sessionId: 'sess-1',
          timeoutMs: 5000,
          onTimeout,
        });
      const hangingUntilAborted = () =>
        jest.fn(
          (_verb: string, _args: unknown[], _ctx?: unknown, signal?: AbortSignal) =>
            new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')))),
        );
      const capResults = (ch: FakeChannel) => ch.sent.filter(m => m.kind === 'cap-result');
      const hostWith = (ch: FakeChannel, capTimeoutMs: number) =>
        new PluginWorkerHost(
          ch,
          hangingUntilAborted(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          capTimeoutMs,
        );

      it('is the dispatch timeout, for the plugin and the delivery, when the call timer runs first', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
        let monoNow = performance.now();
        const perfSpy = jest.spyOn(performance, 'now').mockImplementation(() => monoNow);
        try {
          const ch = new FakeChannel();
          const onTimeout = jest.fn();
          const host = hostWith(ch, 30000);
          const pending = webhook(host, onTimeout);
          const sent = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;

          // Monotonic elapsed time runs ahead of the dispatch timer (timer granularity or event-loop delay),
          // so the timer the call gets for the dispatch's remaining budget comes due before the dispatch timer.
          monoNow += 2000;
          ch.reply({
            kind: 'cap',
            id: 1,
            verb: 'conversation.send',
            args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'hello' }],
            dispatchId: sent.dispatchId,
          });
          await microFlush();
          monoNow += 3000;
          jest.advanceTimersByTime(3000);
          await microFlush();
          // The handler rethrows what the call it awaited rejected with, and so fails the delivery.
          const answered = capResults(ch)[0];
          const thrown = answered?.ok === false ? answered.error : 'not answered';
          ch.reply({ kind: 'webhook-result', id: sent.id, status: 500, error: thrown });

          await expect(pending).resolves.toEqual({ ok: false, status: 504 });
          expect(capResults(ch)).toEqual([
            { kind: 'cap-result', id: 1, ok: false, error: 'webhook dispatch timed out after 5000ms' },
          ]);
          expect(onTimeout).toHaveBeenCalledTimes(1);

          // The dispatch timer, when it comes due, finds the dispatch already ended.
          monoNow += 2000;
          jest.advanceTimersByTime(2000);
          await microFlush();
          expect(onTimeout).toHaveBeenCalledTimes(1);
          expect(capResults(ch)).toHaveLength(1);
        } finally {
          perfSpy.mockRestore();
          jest.useRealTimers();
        }
      });

      it('is the dispatch timeout for a call still running after its handler returned', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
        try {
          const ch = new FakeChannel();
          const onTimeout = jest.fn();
          const host = hostWith(ch, 30000);
          const pending = webhook(host, onTimeout);
          const sent = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
          ch.reply({ kind: 'cap', id: 1, verb: 'engine.getContacts', args: ['sess-1'], dispatchId: sent.dispatchId });
          await microFlush();
          ch.reply({ kind: 'webhook-result', id: sent.id, status: 200 });
          await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });

          jest.advanceTimersByTime(5000);
          await microFlush();

          expect(capResults(ch)).toEqual([
            { kind: 'cap-result', id: 1, ok: false, error: 'webhook dispatch timed out after 5000ms' },
          ]);
          expect(onTimeout).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      });

      it("is the call's own timeout when its own budget is the shorter one, and the dispatch runs on", async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
        try {
          const ch = new FakeChannel();
          const onTimeout = jest.fn();
          const host = hostWith(ch, 100);
          const pending = webhook(host, onTimeout);
          const sent = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
          ch.reply({ kind: 'cap', id: 1, verb: 'engine.getContacts', args: ['sess-1'], dispatchId: sent.dispatchId });
          await microFlush();

          jest.advanceTimersByTime(100);
          await microFlush();
          expect(capResults(ch)).toEqual([
            { kind: 'cap-result', id: 1, ok: false, error: "capability 'engine.getContacts' timed out after 100ms" },
          ]);

          ch.reply({ kind: 'webhook-result', id: sent.id, status: 200 });
          await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
          expect(onTimeout).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      });
    });

    it('deduplicates outbound send caps across webhook retry boundaries using a deterministic per-dispatch key', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ messageId: 'wamid-once' });
      const host = new PluginWorkerHost(ch, dispatcher);

      const baseOpts = {
        instanceId: 'inst-1',
        route: 'chatwoot',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-retry-1',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      };

      // Attempt 1 executes the outbound send, then returns 500 so BullMQ retries the delivery.
      const attempt1 = host.dispatchWebhook(baseOpts);
      const msg1 = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
      ch.reply({
        kind: 'cap',
        id: 1,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'hello' }],
        dispatchId: msg1.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(1);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-once' },
      });
      ch.reply({ kind: 'webhook-result', id: msg1.id, status: 500, error: 'transient downstream' });
      await expect(attempt1).resolves.toMatchObject({ ok: false, status: 500 });

      // Attempt 2 replays the same deliveryId: ordinal #0 send must reuse the prior outcome, while ordinal #1 runs fresh.
      const attempt2 = host.dispatchWebhook(baseOpts);
      const msg2 = ch.sent.filter(
        (m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook',
      )[1];
      ch.reply({
        kind: 'cap',
        id: 2,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'hello' }],
        dispatchId: msg2.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(1);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 2)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-once' },
      });

      ch.reply({
        kind: 'cap',
        id: 3,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'second msg' }],
        dispatchId: msg2.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(2);
      ch.reply({ kind: 'webhook-result', id: msg2.id, status: 200 });
      await expect(attempt2).resolves.toMatchObject({ ok: true, status: 200 });
    });

    it('honors caller-supplied idempotencyKey and does not poison retries after a rejected send', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest
        .fn()
        .mockRejectedValueOnce(new Error('engine offline'))
        .mockResolvedValueOnce({ messageId: 'wamid-k1' })
        .mockResolvedValueOnce({ messageId: 'wamid-k2' });
      const host = new PluginWorkerHost(ch, dispatcher);

      const opts = {
        instanceId: 'inst-1',
        route: 'chatwoot',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-retry-2',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      };

      const attempt1 = host.dispatchWebhook(opts);
      const msg1 = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
      ch.reply({
        kind: 'cap',
        id: 1,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'hi' }],
        dispatchId: msg1.dispatchId,
      });
      await flush();
      ch.reply({ kind: 'webhook-result', id: msg1.id, status: 500, error: 'send failed' });
      await expect(attempt1).resolves.toMatchObject({ ok: false, status: 500 });

      // Failed send did not poison the retry; explicit distinct idempotencyKey also runs independently.
      const attempt2 = host.dispatchWebhook(opts);
      const msg2 = ch.sent.filter(
        (m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook',
      )[1];
      ch.reply({
        kind: 'cap',
        id: 2,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'hi', idempotencyKey: 'custom-1' }],
        dispatchId: msg2.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 3,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'hi', idempotencyKey: 'custom-2' }],
        dispatchId: msg2.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(3);
      ch.reply({ kind: 'webhook-result', id: msg2.id, status: 200 });
      await expect(attempt2).resolves.toMatchObject({ ok: true, status: 200 });
    });

    it('isolates distinct dedupKey values sharing a provider deliveryId (dedupBodyMismatchAsNew) while deduplicating retries', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest
        .fn()
        .mockResolvedValueOnce({ messageId: 'wamid-body-1' })
        .mockResolvedValueOnce({ messageId: 'wamid-body-2' });
      const host = new PluginWorkerHost(ch, dispatcher);

      const common = {
        instanceId: 'inst-1',
        route: 'chatwoot',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'provider-shared',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      };

      const d1 = host.dispatchWebhook({ ...common, dedupKey: 'provider-shared:hash-a' });
      const w1 = ch.sent.filter((m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook')[0];
      ch.reply({
        kind: 'cap',
        id: 1,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'first body' }],
        dispatchId: w1.dispatchId,
      });
      await flush();
      ch.reply({ kind: 'webhook-result', id: w1.id, status: 500, error: 'transient failure' });
      await expect(d1).resolves.toMatchObject({ ok: false, status: 500 });

      // Retry of hash-a must deduplicate, while distinct body hash-b with the same deliveryId runs fresh.
      const d1Retry = host.dispatchWebhook({ ...common, dedupKey: 'provider-shared:hash-a' });
      const w1Retry = ch.sent.filter(
        (m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook',
      )[1];
      ch.reply({
        kind: 'cap',
        id: 2,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'first body' }],
        dispatchId: w1Retry.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(1);
      ch.reply({ kind: 'webhook-result', id: w1Retry.id, status: 200 });
      await expect(d1Retry).resolves.toMatchObject({ ok: true, status: 200 });

      const d2 = host.dispatchWebhook({ ...common, dedupKey: 'provider-shared:hash-b' });
      const w2 = ch.sent.filter((m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook')[2];
      ch.reply({
        kind: 'cap',
        id: 3,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'second body' }],
        dispatchId: w2.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(2);
      ch.reply({ kind: 'webhook-result', id: w2.id, status: 200 });
      await expect(d2).resolves.toMatchObject({ ok: true, status: 200 });
    });

    it('matches parallel sends by payload hash even when retry delivery reorders them', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockImplementation((_verb: string, args: unknown[]) => {
        const text = (args[0] as { text?: string })?.text;
        return Promise.resolve({ messageId: `wamid-${text}` });
      });
      const host = new PluginWorkerHost(ch, dispatcher);

      const opts = {
        instanceId: 'inst-1',
        route: 'chatwoot',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-parallel-order',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      };

      // Attempt 1 sends alpha then beta, then fails the webhook so BullMQ retries.
      const attempt1 = host.dispatchWebhook(opts);
      const w1 = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
      ch.reply({
        kind: 'cap',
        id: 1,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'alpha' }],
        dispatchId: w1.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 2,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'beta' }],
        dispatchId: w1.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(2);
      ch.reply({ kind: 'webhook-result', id: w1.id, status: 500, error: 'transient' });
      await expect(attempt1).resolves.toMatchObject({ ok: false, status: 500 });

      // Attempt 2 sends beta before alpha: each must resolve to its own prior outcome without re-sending.
      const attempt2 = host.dispatchWebhook(opts);
      const w2 = ch.sent.filter((m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook')[1];
      ch.reply({
        kind: 'cap',
        id: 3,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'beta' }],
        dispatchId: w2.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 4,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'alpha' }],
        dispatchId: w2.dispatchId,
      });
      // A second identical alpha within the same attempt gets ordinal #1 and sends fresh.
      ch.reply({
        kind: 'cap',
        id: 5,
        verb: 'conversation.send',
        args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'alpha' }],
        dispatchId: w2.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(3);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 3)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-beta' },
      });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 4)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-alpha' },
      });
      ch.reply({ kind: 'webhook-result', id: w2.id, status: 200 });
      await expect(attempt2).resolves.toMatchObject({ ok: true, status: 200 });
    });

    it('deduplicates outbound send caps across retries when plain object keys are reordered while preserving special types and handling cycles', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ messageId: 'wamid-reordered' });
      const host = new PluginWorkerHost(ch, dispatcher);

      const opts = {
        instanceId: 'inst-1',
        route: 'chatwoot',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-key-order',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      };

      const sentAt = new Date('2026-01-01T00:00:00.000Z');
      const payload1 = {
        sessionId: 'sess-1',
        chatId: '123@c.us',
        type: 'text',
        text: 'hello',
        meta: { b: 2, a: 1, stamp: sentAt, bytes: Buffer.from([1, 2, 3]), seq: 42n },
      };
      const payload2 = {
        meta: { seq: 42n, bytes: Buffer.from([1, 2, 3]), stamp: new Date(sentAt.getTime()), a: 1, b: 2 },
        text: 'hello',
        type: 'text',
        chatId: '123@c.us',
        sessionId: 'sess-1',
      };

      const attempt1 = host.dispatchWebhook(opts);
      const w1 = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
      ch.reply({ kind: 'cap', id: 1, verb: 'conversation.send', args: [payload1], dispatchId: w1.dispatchId });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(1);
      ch.reply({ kind: 'webhook-result', id: w1.id, status: 500, error: 'transient' });
      await expect(attempt1).resolves.toMatchObject({ ok: false, status: 500 });

      const attempt2 = host.dispatchWebhook(opts);
      const w2 = ch.sent.filter((m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook')[1];
      ch.reply({ kind: 'cap', id: 2, verb: 'conversation.send', args: [payload2], dispatchId: w2.dispatchId });
      // Also verify cyclic payloads do not crash digest normalization.
      const cyclic: Record<string, unknown> = { sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'cycle' };
      cyclic.self = cyclic;
      ch.reply({ kind: 'cap', id: 3, verb: 'conversation.send', args: [cyclic], dispatchId: w2.dispatchId });
      await flush();

      expect(dispatcher).toHaveBeenCalledTimes(2);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 2)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-reordered' },
      });
      ch.reply({ kind: 'webhook-result', id: w2.id, status: 200 });
      await expect(attempt2).resolves.toMatchObject({ ok: true, status: 200 });
    });
  });

  describe('postMessage error cleanup', () => {
    it('clears pending entries and timers when postMessage throws across control calls', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const onUnresponsive = jest.fn();
        ch.postMessage = () => {
          throw new Error('port closed');
        };
        const host = new PluginWorkerHost(
          ch,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          5000,
          100,
          onUnresponsive,
        );

        await expect(host.load('plugin.js', undefined, 500)).rejects.toThrow('port closed');
        await expect(host.runLifecycle('onEnable', 500)).rejects.toThrow('port closed');
        await expect(
          host.dispatchSearch({ query: { q: 'hello', limit: 5, offset: 0 }, timeoutMs: 500 }),
        ).resolves.toEqual({ ok: false, error: 'port closed' });
        await expect(host.healthCheck(500)).resolves.toEqual({ healthy: false, message: 'port closed' });
        expect(() => host.sendConfigChange({ a: 1 })).not.toThrow();

        // Trigger probeLiveness path directly via internal hook and confirm no leaked timer fires.
        (host as unknown as { probeLiveness: () => void }).probeLiveness();
        jest.advanceTimersByTime(10_000);
        expect(onUnresponsive).not.toHaveBeenCalled();

        const internal = host as unknown as {
          pending: Map<unknown, unknown>;
          searchPending: Map<unknown, unknown>;
          healthPending: Map<unknown, unknown>;
          readyWaiters: unknown[];
          probe: unknown;
        };
        expect(internal.pending.size).toBe(0);
        expect(internal.searchPending.size).toBe(0);
        expect(internal.healthPending.size).toBe(0);
        expect(internal.readyWaiters).toHaveLength(0);
        expect(internal.probe).toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    });

    it('falls back to error cap-result when cap-result payload cannot be cloned by postMessage', async () => {
      const ch = new FakeChannel();
      const origPost = ch.postMessage.bind(ch);
      ch.postMessage = (msg: HostToWorkerMessage) => {
        if (msg.kind === 'cap-result' && msg.ok && typeof msg.result === 'function') {
          throw new Error('result could not be cloned');
        }
        origPost(msg);
      };
      const dispatcher = jest.fn().mockResolvedValue(() => 'uncloneable');
      new PluginWorkerHost(ch, dispatcher);

      ch.reply({ kind: 'cap', id: 42, verb: 'storage.get', args: ['k'] });
      await new Promise(resolve => setImmediate(resolve));

      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 42)).toEqual({
        kind: 'cap-result',
        id: 42,
        ok: false,
        error: 'result could not be cloned',
      });
    });

    it('swallows postMessage errors on early-return cap rejections with zero unhandled rejection', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const ch = new FakeChannel();
        ch.postMessage = () => {
          throw new Error('port closed');
        };
        const hostNoDispatcher = new PluginWorkerHost(ch, undefined, undefined, undefined, undefined, undefined, 1);

        // Non-string verb early return
        ch.reply({ kind: 'cap', id: 1, verb: 123 as unknown as string, args: [] });
        // Missing capDispatcher early return
        ch.reply({ kind: 'cap', id: 2, verb: 'storage.get', args: ['k'] });

        const ch2 = new FakeChannel();
        ch2.postMessage = () => {
          throw new Error('port closed');
        };
        const hanging = jest.fn(() => new Promise(() => undefined));
        const hostLimited = new PluginWorkerHost(ch2, hanging, undefined, undefined, undefined, undefined, 1);
        // Occupy the single in-flight cap slot so the next call hits maxInFlightCaps early return.
        ch2.reply({ kind: 'cap', id: 10, verb: 'storage.get', args: ['k'] });
        ch2.reply({ kind: 'cap', id: 11, verb: 'storage.get', args: ['k'] });
        // Unknown dispatchId early return (after freeing or on a separate host without limit)
        const ch3 = new FakeChannel();
        ch3.postMessage = () => {
          throw new Error('port closed');
        };
        const hostCtx = new PluginWorkerHost(ch3, jest.fn().mockResolvedValue(null));
        ch3.reply({ kind: 'cap', id: 20, verb: 'storage.get', args: ['k'], dispatchId: 'expired-id' });
        ch3.reply({ kind: 'cap', id: 21, verb: 'net.fetch', args: ['https://a.example'], netScopeId: 'forged' });

        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
        expect(unhandled).toEqual([]);
        await hostNoDispatcher.terminate();
        await hostLimited.terminate();
        await hostCtx.terminate();
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });

  describe('floated hook netScopeId and pre-result dispatchId clearing', () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it('lets floated hook work call storage.get then net.fetch after hook-result with host-resolved sessionId', async () => {
      const seen: Array<{ verb: string; ctx?: { sessionId?: string; instanceId?: string } }> = [];
      const dispatcher = jest.fn(
        (verb: string, _args: unknown[], dispatchContext?: { sessionId?: string; instanceId?: string }) => {
          seen.push({ verb, ctx: dispatchContext });
          return Promise.resolve({ ok: true });
        },
      );
      let hostListener: ((m: WorkerToHostMessage) => void) | undefined;
      const workerSend = (m: WorkerToHostMessage): void => {
        setImmediate(() => hostListener?.(m));
      };
      const capClient = new WorkerCapabilityClient(workerSend);
      const hookReg = new WorkerHookRegistry(workerSend);
      const channel: PluginWorkerChannel = {
        postMessage: (msg: HostToWorkerMessage) => {
          if (msg.kind === 'cap-result') capClient.handleResult(msg);
          else if (msg.kind === 'hook') void hookReg.handleHook(msg);
        },
        onMessage: cb => {
          hostListener = cb;
        },
        onExit: () => undefined,
        terminate: () => Promise.resolve(),
      };

      const host = new PluginWorkerHost(channel, dispatcher);
      let bgWork!: Promise<unknown>;
      hookReg.register('message:received', () => {
        bgWork = (async () => {
          await Promise.resolve();
          await capClient.call('storage.get', ['seen:1']);
          return capClient.call('net.fetch', ['https://s1.example/api']);
        })();
        return { continue: true };
      });

      await host.dispatchHook({
        event: 'message:received',
        data: {},
        sessionId: 'sess-1',
        source: 'Engine',
        timeoutMs: 5000,
      });
      await expect(bgWork).resolves.toEqual({ ok: true });
      expect(seen).toEqual([
        { verb: 'storage.get', ctx: undefined },
        { verb: 'net.fetch', ctx: { sessionId: 'sess-1' } },
      ]);
    });

    it('rejects a forged or unknown netScopeId, omits netScopeId for wildcard hooks and webhooks, and clears webhook dispatchId before result', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ ok: true });
      const host = new PluginWorkerHost(ch, dispatcher);

      ch.reply({
        kind: 'cap',
        id: 1,
        verb: 'net.fetch',
        args: ['https://evil.example'],
        netScopeId: 'forged-token',
      });
      await flush();
      expect(dispatcher).not.toHaveBeenCalled();
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({
        ok: false,
        error: 'capability call rejected: unknown or expired net scope context',
      });

      const wild = host.dispatchHook({
        event: 'message:received',
        data: {},
        sessionId: '*',
        source: 'Engine',
        timeoutMs: 5000,
      });
      const wildMsg = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;
      expect(wildMsg.netScopeId).toBeUndefined();
      ch.reply({ kind: 'hook-result', id: wildMsg.id, continue: true });
      await wild;

      const sent: WorkerToHostMessage[] = [];
      const capClient = new WorkerCapabilityClient(m => sent.push(m));
      const webhookReg = new WebhookRegistry(m => sent.push(m));
      webhookReg.register('events', () => {
        void Promise.resolve().then(() => capClient.call('net.fetch', ['https://s1.example']));
        return { status: 200 };
      });
      await webhookReg.handleWebhook({
        kind: 'webhook',
        id: 10,
        dispatchId: 'wh-disp-10',
        instanceId: 'inst-1',
        route: 'events',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'd-10',
        sessionId: 'sess-1',
      });
      await Promise.resolve();
      await Promise.resolve();
      const whCap = sent.find(m => m.kind === 'cap') as Extract<WorkerToHostMessage, { kind: 'cap' }>;
      expect(whCap).toBeDefined();
      expect(whCap.dispatchId).toBeUndefined();
      expect(whCap.netScopeId).toBeUndefined();
    });

    it('preserves own __proto__ properties in send dedup digests instead of hashing them as empty objects', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValueOnce({ id: 'm-1' }).mockResolvedValueOnce({ id: 'm-2' });
      const host = new PluginWorkerHost(ch, dispatcher);

      const reqBase = {
        instanceId: 'inst-1',
        route: 'events',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'd-proto',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      };

      const d1 = host.dispatchWebhook(reqBase);
      const m1 = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
      ch.reply({
        kind: 'cap',
        id: 1,
        verb: 'messages.sendText',
        args: ['sess-1', 'c@c.us', JSON.parse('{"__proto__":{"a":1}}')],
        dispatchId: m1.dispatchId,
      });
      await flush();
      ch.reply({ kind: 'webhook-result', id: m1.id, status: 200 });
      await d1;

      const d2 = host.dispatchWebhook(reqBase);
      const webhooks = ch.sent.filter(
        (m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook',
      );
      const m2 = webhooks[1];
      ch.reply({
        kind: 'cap',
        id: 2,
        verb: 'messages.sendText',
        args: ['sess-1', 'c@c.us', {}],
        dispatchId: m2.dispatchId,
      });
      await flush();
      ch.reply({ kind: 'webhook-result', id: m2.id, status: 200 });
      await d2;

      // Distinct payloads (own __proto__ vs empty object) must not collide in webhook send deduplication.
      expect(dispatcher).toHaveBeenCalledTimes(2);
    });

    it('coalesces duplicate webhook sends while an earlier attempt is still in flight even past the dedup TTL', async () => {
      const ch = new FakeChannel();
      let resolveFirst!: (val: unknown) => void;
      const dispatcher = jest.fn(
        () =>
          new Promise(resolve => {
            resolveFirst = resolve;
          }),
      );
      const host = new PluginWorkerHost(ch, dispatcher);

      let fakeNow = 1_700_000_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      try {
        const d1 = host.dispatchWebhook({
          instanceId: 'inst-1',
          route: 'chatwoot',
          method: 'POST',
          headers: {},
          query: {},
          body: '{}',
          rawBody: '{}',
          verified: true,
          deliveryId: 'del-slow-ttl',
          sessionId: 'sess-1',
          timeoutMs: 30_000,
        });
        const w1 = ch.sent.filter(
          (m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook',
        )[0];

        ch.reply({
          kind: 'cap',
          id: 1,
          verb: 'conversation.send',
          args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'slow', idempotencyKey: 'slow-k' }],
          dispatchId: w1.dispatchId,
        });
        await flush();
        expect(dispatcher).toHaveBeenCalledTimes(1);

        // Advance wall clock past the 15-minute dedup TTL while the first send is still pending.
        // A wall-clock jump must not eat into the monotonic dispatch deadline even under a 50ms delay.
        fakeNow += 16 * 60 * 1000;

        // A real retry dispatch with the same deliveryId arrives after the wall-clock TTL elapsed
        // while w1's original send is still in flight; both w2 and w1 must coalesce onto the same send.
        const d2 = host.dispatchWebhook({
          instanceId: 'inst-1',
          route: 'chatwoot',
          method: 'POST',
          headers: {},
          query: {},
          body: '{}',
          rawBody: '{}',
          verified: true,
          deliveryId: 'del-slow-ttl',
          sessionId: 'sess-1',
          timeoutMs: 30_000,
        });
        const w2 = ch.sent.filter(
          (m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook',
        )[1];
        expect(w2.dispatchId).not.toBe(w1.dispatchId);

        ch.reply({
          kind: 'cap',
          id: 2,
          verb: 'conversation.send',
          args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'slow', idempotencyKey: 'slow-k' }],
          dispatchId: w2.dispatchId,
        });
        ch.reply({
          kind: 'cap',
          id: 3,
          verb: 'conversation.send',
          args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'slow', idempotencyKey: 'slow-k' }],
          dispatchId: w1.dispatchId,
        });
        await new Promise(resolve => setTimeout(resolve, 50));
        await flush();
        expect(dispatcher).toHaveBeenCalledTimes(1);

        resolveFirst({ messageId: 'wamid-slow-once' });
        await flush();

        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({
          ok: true,
          result: { messageId: 'wamid-slow-once' },
        });
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 2)).toMatchObject({
          ok: true,
          result: { messageId: 'wamid-slow-once' },
        });
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 3)).toMatchObject({
          ok: true,
          result: { messageId: 'wamid-slow-once' },
        });

        ch.reply({ kind: 'webhook-result', id: w1.id, status: 200 });
        ch.reply({ kind: 'webhook-result', id: w2.id, status: 200 });
        await expect(d1).resolves.toMatchObject({ ok: true, status: 200 });
        await expect(d2).resolves.toMatchObject({ ok: true, status: 200 });
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('coalesces concurrent waiters onto a single fresh retry after an in-flight send rejects without fan-out', async () => {
      const ch = new FakeChannel();
      const pending: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
      const dispatcher = jest.fn(
        () =>
          new Promise((resolve, reject) => {
            pending.push({ resolve, reject });
          }),
      );
      const host = new PluginWorkerHost(ch, dispatcher);

      const d1 = host.dispatchWebhook({
        instanceId: 'inst-1',
        route: 'chatwoot',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-fanout',
        sessionId: 'sess-1',
        timeoutMs: 10_000,
      });
      const w1 = ch.sent.filter((m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook')[0];

      // Launch Attempt 0 plus 3 concurrent waiters sharing the same idempotencyKey.
      for (const id of [1, 2, 3, 4]) {
        ch.reply({
          kind: 'cap',
          id,
          verb: 'conversation.send',
          args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'hi', idempotencyKey: 'shared-k' }],
          dispatchId: w1.dispatchId,
        });
      }
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(1);

      // Attempt 0 fails: Waiter 1 must start ONE shared retry and Waiters 2 & 3 must coalesce onto it.
      pending[0].reject(new Error('transient-0'));
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(2);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({
        ok: false,
        error: 'transient-0',
      });

      pending[1].resolve({ messageId: 'wamid-retry-once' });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(2);
      for (const id of [2, 3, 4]) {
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === id)).toMatchObject({
          ok: true,
          result: { messageId: 'wamid-retry-once' },
        });
      }

      // If the shared retry ALSO fails, waiters must all reject instead of cascading into 3 serial retries.
      for (const id of [10, 11, 12, 13]) {
        ch.reply({
          kind: 'cap',
          id,
          verb: 'conversation.send',
          args: [{ sessionId: 'sess-1', chatId: '123@c.us', type: 'text', text: 'hi', idempotencyKey: 'shared-fail' }],
          dispatchId: w1.dispatchId,
        });
      }
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(3);

      pending[2].reject(new Error('fail-0'));
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(4);

      pending[3].reject(new Error('fail-1'));
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(4);
      for (const id of [11, 12, 13]) {
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === id)).toMatchObject({
          ok: false,
          error: 'fail-1',
        });
      }

      ch.reply({ kind: 'webhook-result', id: w1.id, status: 200 });
      await expect(d1).resolves.toMatchObject({ ok: true, status: 200 });
    });
  });

  describe('bounded host-side storage capability queue', () => {
    it('queues storage.* calls up to maxInFlightCaps * 2, drains FIFO, and rejects calls past the ceiling', async () => {
      const ch = new FakeChannel();
      const order: string[] = [];
      const resolvers: Array<(v: unknown) => void> = [];
      const dispatcher = jest.fn((verb: string, args: unknown[]) => {
        order.push(`${verb}:${String(args[0])}`);
        return new Promise(resolve => {
          resolvers.push(resolve);
        });
      });
      // maxInFlightCaps = 2 => total admitted ceiling (active + queued) = 4.
      new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, undefined, 2);

      ch.reply({ kind: 'cap', id: 1, verb: 'storage.set', args: ['k1', 1] });
      ch.reply({ kind: 'cap', id: 2, verb: 'storage.get', args: ['k2'] });
      ch.reply({ kind: 'cap', id: 3, verb: 'storage.delete', args: ['k3'] });
      ch.reply({ kind: 'cap', id: 4, verb: 'storage.list', args: ['k4'] });
      // 5th storage call exceeds maxInFlightCaps * 2 (4) and must reject immediately.
      ch.reply({ kind: 'cap', id: 5, verb: 'storage.get', args: ['k5'] });
      // Non-storage call while at maxInFlightCaps must still reject immediately at limit 2.
      ch.reply({ kind: 'cap', id: 6, verb: 'messages.sendText', args: ['s', 'c', 'hi'] });
      await flush();

      expect(order).toEqual(['storage.set:k1', 'storage.get:k2']);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 5)).toMatchObject({
        ok: false,
        error: 'capability call rejected: too many concurrent capability calls (limit 2)',
      });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 6)).toMatchObject({
        ok: false,
        error: 'capability call rejected: too many concurrent capability calls (limit 2)',
      });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 3)).toBeUndefined();
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 4)).toBeUndefined();

      // Completing call 1 drains queued call 3 (FIFO).
      resolvers[0]('r1');
      await flush();
      expect(order).toEqual(['storage.set:k1', 'storage.get:k2', 'storage.delete:k3']);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({ ok: true, result: 'r1' });

      // Completing call 2 drains queued call 4 (FIFO).
      resolvers[1]('r2');
      await flush();
      expect(order).toEqual(['storage.set:k1', 'storage.get:k2', 'storage.delete:k3', 'storage.list:k4']);

      resolvers[2]('r3');
      resolvers[3]('r4');
      await flush();
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 3)).toMatchObject({ ok: true, result: 'r3' });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 4)).toMatchObject({ ok: true, result: 'r4' });
    });

    it('rejects a queued-tier storage call with an invalid dispatchId immediately on arrival', async () => {
      const ch = new FakeChannel();
      const resolvers: Array<(v: unknown) => void> = [];
      const dispatcher = jest.fn(() => new Promise(resolve => resolvers.push(resolve)));
      new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, undefined, 1);

      ch.reply({ kind: 'cap', id: 1, verb: 'storage.get', args: ['k1'] });
      ch.reply({ kind: 'cap', id: 2, verb: 'storage.get', args: ['k2'], dispatchId: 'unknown-dispatch' });
      await flush();

      expect(dispatcher).toHaveBeenCalledTimes(1);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 2)).toMatchObject({
        ok: false,
        error: 'capability call rejected: unknown or expired dispatch context',
      });

      resolvers[0]('r1');
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(1);
    });

    it('drops queued storage calls without dispatching or posting when terminated or on worker exit', async () => {
      // Case 1: terminate()
      const ch1 = new FakeChannel();
      const resolvers1: Array<(v: unknown) => void> = [];
      const dispatcher1 = jest.fn(() => new Promise(resolve => resolvers1.push(resolve)));
      const host1 = new PluginWorkerHost(ch1, dispatcher1, undefined, undefined, undefined, undefined, 1);

      ch1.reply({ kind: 'cap', id: 1, verb: 'storage.set', args: ['k1', 1] });
      ch1.reply({ kind: 'cap', id: 2, verb: 'storage.set', args: ['k2', 2] });
      await flush();
      expect(dispatcher1).toHaveBeenCalledTimes(1);

      const sentBeforeTerminate = ch1.sent.length;
      await host1.terminate();
      resolvers1[0]('late');
      await flush();

      expect(dispatcher1).toHaveBeenCalledTimes(1);
      expect(ch1.sent.length).toBe(sentBeforeTerminate);

      // Case 2: unexpected worker exit
      const ch2 = new FakeChannel();
      const resolvers2: Array<(v: unknown) => void> = [];
      const dispatcher2 = jest.fn(() => new Promise(resolve => resolvers2.push(resolve)));
      new PluginWorkerHost(ch2, dispatcher2, undefined, undefined, undefined, undefined, 1);

      ch2.reply({ kind: 'cap', id: 1, verb: 'storage.set', args: ['k1', 1] });
      ch2.reply({ kind: 'cap', id: 2, verb: 'storage.set', args: ['k2', 2] });
      await flush();
      expect(dispatcher2).toHaveBeenCalledTimes(1);

      const sentBeforeExit = ch2.sent.length;
      ch2.crash(1);
      resolvers2[0]('late');
      await flush();

      expect(dispatcher2).toHaveBeenCalledTimes(1);
      expect(ch2.sent.length).toBe(sentBeforeExit);
    });

    it('evicts queued storage.set calls when their owning webhook dispatch times out and never dispatches them', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const ch = new FakeChannel();
        const resolvers: Array<(v: unknown) => void> = [];
        const dispatcher = jest.fn(() => new Promise(resolve => resolvers.push(resolve)));
        const host = new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, undefined, 1);

        // Occupy the single active slot with an unrelated storage call.
        ch.reply({ kind: 'cap', id: 1, verb: 'storage.get', args: ['blocker'] });
        await flush();
        expect(dispatcher).toHaveBeenCalledTimes(1);

        // Start a webhook dispatch and queue a storage.set belonging to it behind the blocker.
        const webhookPending = host.dispatchWebhook({
          instanceId: 'inst-1',
          route: 'events',
          method: 'POST',
          headers: {},
          query: {},
          body: '{}',
          rawBody: '{}',
          verified: true,
          deliveryId: 'del-queued-timeout',
          sessionId: 'sess-1',
          timeoutMs: 500,
        });
        const webhookMsg = ch.last() as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
        ch.reply({
          kind: 'cap',
          id: 2,
          verb: 'storage.set',
          args: ['stale', { written: true }],
          dispatchId: webhookMsg.dispatchId,
        });
        await flush();
        expect(dispatcher).toHaveBeenCalledTimes(1);

        // Webhook times out while call 2 is still queued: call 2 is evicted and answered with timeout.
        jest.advanceTimersByTime(500);
        await expect(webhookPending).resolves.toMatchObject({ ok: false, status: 504 });
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 2)).toMatchObject({
          ok: false,
          error: 'webhook dispatch timed out after 500ms',
        });

        // Freeing the blocker slot must never dispatch the stale webhook write.
        resolvers[0]('unblocked');
        await flush();
        expect(dispatcher).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('skips and fails a queued webhook storage call whose deadline has elapsed during drain', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      let monoNow = performance.now();
      const perfSpy = jest.spyOn(performance, 'now').mockImplementation(() => monoNow);
      try {
        const ch = new FakeChannel();
        const resolvers: Array<(v: unknown) => void> = [];
        const dispatcher = jest.fn(() => new Promise(resolve => resolvers.push(resolve)));
        const host = new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, undefined, 1);

        ch.reply({ kind: 'cap', id: 1, verb: 'storage.get', args: ['blocker'] });
        await flush();

        const webhookPending = host.dispatchWebhook({
          instanceId: 'inst-1',
          route: 'events',
          method: 'POST',
          headers: {},
          query: {},
          body: '{}',
          rawBody: '{}',
          verified: true,
          deliveryId: 'del-drain-deadline',
          sessionId: 'sess-1',
          timeoutMs: 500,
        });
        const webhookMsg = ch.last() as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
        ch.reply({
          kind: 'cap',
          id: 2,
          verb: 'storage.set',
          args: ['stale', { written: true }],
          dispatchId: webhookMsg.dispatchId,
        });
        await flush();

        // Advance monotonic clock past the webhook deadline before the timer callback fires, then free slot 1.
        monoNow += 600;
        resolvers[0]('unblocked');
        await flush();

        expect(dispatcher).toHaveBeenCalledTimes(1);
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 2)).toMatchObject({
          ok: false,
          error: expect.stringMatching(/webhook dispatch timed out/) as string,
        });
        await expect(webhookPending).resolves.toMatchObject({ ok: false, status: 504 });
      } finally {
        perfSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('does not produce an unhandled rejection when postMessage throws on cap error reply or drain', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const ch = new FakeChannel();
        const dispatcher = jest.fn().mockRejectedValueOnce(new Error('storage failure'));
        new PluginWorkerHost(ch, dispatcher, undefined, undefined, undefined, undefined, 1);

        jest.spyOn(ch, 'postMessage').mockImplementation(() => {
          throw new Error('channel closing');
        });

        ch.reply({ kind: 'cap', id: 1, verb: 'storage.set', args: ['k', 1] });
        await flush();
        await new Promise(resolve => setImmediate(resolve));

        expect(dispatcher).toHaveBeenCalledTimes(1);
        expect(unhandled).toEqual([]);

        // Also cover drainQueuedStorageCaps() failing an expired queued webhook cap on a throwing channel.
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
        let monoNow = performance.now();
        const perfSpy = jest.spyOn(performance, 'now').mockImplementation(() => monoNow);
        try {
          const ch2 = new FakeChannel();
          const resolvers2: Array<(v: unknown) => void> = [];
          const dispatcher2 = jest.fn(() => new Promise(resolve => resolvers2.push(resolve)));
          const host2 = new PluginWorkerHost(ch2, dispatcher2, undefined, undefined, undefined, undefined, 1);

          ch2.reply({ kind: 'cap', id: 10, verb: 'storage.get', args: ['blocker'] });
          await flush();
          const wh2 = host2.dispatchWebhook({
            instanceId: 'inst-1',
            route: 'events',
            method: 'POST',
            headers: {},
            query: {},
            body: '{}',
            rawBody: '{}',
            verified: true,
            deliveryId: 'del-closing-channel',
            sessionId: 'sess-1',
            timeoutMs: 500,
          });
          const wh2Msg = ch2.last() as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
          ch2.reply({ kind: 'cap', id: 11, verb: 'storage.set', args: ['k2', 2], dispatchId: wh2Msg.dispatchId });
          await flush();

          jest.spyOn(ch2, 'postMessage').mockImplementation(() => {
            throw new Error('channel closing');
          });
          monoNow += 600;
          resolvers2[0]('unblocked');
          await flush();
          await expect(wh2).resolves.toMatchObject({ ok: false, status: 504 });
          await new Promise(resolve => setImmediate(resolve));
          expect(dispatcher2).toHaveBeenCalledTimes(1);
          expect(unhandled).toEqual([]);
        } finally {
          perfSpy.mockRestore();
          jest.useRealTimers();
        }
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });

  describe('structured-clone DAG and capability authorization guards', () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    const buildBinaryDag = (levels: number, leaf: unknown = { x: 'a' }): Record<string, unknown> => {
      let node: unknown = leaf;
      for (let i = 0; i < levels; i++) {
        node = { a: node, b: node };
      }
      return node as Record<string, unknown>;
    };

    it('aborts webhook send dedup digesting on a 30-level binary DAG quickly without hanging', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ messageId: 'should-not-run' });
      const host = new PluginWorkerHost(ch, dispatcher);

      const pending = host.dispatchWebhook({
        instanceId: 'inst-1',
        route: 'events',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-dag-30',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      });
      const whMsg = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;

      const dag30 = buildBinaryDag(30);
      const start = performance.now();
      ch.reply({
        kind: 'cap',
        id: 1,
        verb: 'conversation.send',
        args: [dag30],
        dispatchId: whMsg.dispatchId,
      });
      await flush();
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(dispatcher).not.toHaveBeenCalled();
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 1)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/capability arguments rejected|digest limit/i) as string,
      });

      ch.reply({ kind: 'webhook-result', id: whMsg.id, status: 200 });
      await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
    });

    it('aborts webhook send dedup digesting on a 20-level binary DAG via visited-node budget', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ messageId: 'should-not-run' });
      const host = new PluginWorkerHost(ch, dispatcher);

      const pending = host.dispatchWebhook({
        instanceId: 'inst-1',
        route: 'events',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-dag-20',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      });
      const whMsg = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;

      const dag20 = buildBinaryDag(20);
      const start = performance.now();
      ch.reply({
        kind: 'cap',
        id: 2,
        verb: 'messages.sendText',
        args: ['sess-1', '123@c.us', dag20],
        dispatchId: whMsg.dispatchId,
      });
      await flush();
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(dispatcher).not.toHaveBeenCalled();
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 2)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/expanded node count|visited node count|expanded size/i) as string,
      });

      ch.reply({ kind: 'webhook-result', id: whMsg.id, status: 200 });
      await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
    });

    it('rejects unauthorized send capability calls before running webhook send dedup digesting', async () => {
      const ch = new FakeChannel();
      const baseDispatcher = jest.fn().mockResolvedValue({ messageId: 'should-not-run' });
      const assertAuthorized = jest.fn((verb: string) => {
        if (verb === 'messages.sendText' || verb === 'conversation.send') {
          const perm = verb === 'conversation.send' ? 'conversation:send' : 'messages:send';
          throw new Error(`Plugin demo is missing the '${perm}' permission required for this capability.`);
        }
      });
      const dispatcher = Object.assign(baseDispatcher, { assertAuthorized });
      const host = new PluginWorkerHost(ch, dispatcher);

      const pending = host.dispatchWebhook({
        instanceId: 'inst-1',
        route: 'events',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-unauth-dag',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      });
      const whMsg = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;

      const poisonArg = Object.defineProperty({}, 'trap', {
        enumerable: true,
        get() {
          throw new Error('normalizeForDigest should not inspect args for unauthorized verb');
        },
      });
      const dag30 = buildBinaryDag(30, poisonArg);

      ch.reply({
        kind: 'cap',
        id: 10,
        verb: 'conversation.send',
        args: [dag30],
        dispatchId: whMsg.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 11,
        verb: 'messages.sendText',
        args: ['sess-1', '123@c.us', dag30],
        dispatchId: whMsg.dispatchId,
      });
      await flush();

      expect(assertAuthorized).toHaveBeenCalledTimes(2);
      expect(baseDispatcher).not.toHaveBeenCalled();
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 10)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/missing the 'conversation:send' permission/) as string,
      });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 11)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/missing the 'messages:send' permission/) as string,
      });

      ch.reply({ kind: 'webhook-result', id: whMsg.id, status: 200 });
      await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
    });

    it.each([
      ['30-level DAG (depth/node ceiling)', 30],
      ['20-level DAG (node/byte ceiling under depth limit)', 20],
    ])('rejects a %s on hook-result quickly without adopting data', async (_label, levels) => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.dispatchHook({
        event: 'webhook:before',
        data: { payload: { ok: true } },
        sessionId: 'sess-1',
        source: 'WebhookService',
        timeoutMs: 5000,
      });
      const sent = ch.sent.find(m => m.kind === 'hook') as Extract<HostToWorkerMessage, { kind: 'hook' }>;

      const dag = buildBinaryDag(levels);
      const start = performance.now();
      ch.reply({
        kind: 'hook-result',
        id: sent.id,
        continue: true,
        data: { payload: dag },
      });
      const result = await pending;
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(result.continue).toBe(true);
      expect(result.data).toBeUndefined();
      expect(result.error).toMatch(/hook-result payload rejected/i);
    });

    it.each([
      ['30-level DAG (depth/node ceiling)', 30],
      ['20-level DAG (node/byte ceiling under depth limit)', 20],
    ])('rejects a %s on search-result quickly with ok:false', async (_label, levels) => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);

      const pending = host.dispatchSearch({ query: { q: 'hello' }, timeoutMs: 5000 });
      const sent = ch.sent.find(m => m.kind === 'search') as Extract<HostToWorkerMessage, { kind: 'search' }>;

      const dag = buildBinaryDag(levels);
      const start = performance.now();
      ch.reply({
        kind: 'search-result',
        id: sent.id,
        ok: true,
        results: {
          hits: [],
          total: 0,
          tookMs: 1,
          provider: 'plugin:p',
          extra: dag,
        } as unknown as SearchResults,
      });
      const result = await pending;
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(result).toEqual({
        ok: false,
        error: expect.stringMatching(/search-result payload rejected/i) as string,
      });
    });

    it('aborts webhook send dedup digesting at the tighter 10k node digest limit on a 14-level DAG', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ messageId: 'should-not-run' });
      const host = new PluginWorkerHost(ch, dispatcher);

      const pending = host.dispatchWebhook({
        instanceId: 'inst-1',
        route: 'events',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-dag-14',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      });
      const whMsg = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;

      // 14-level binary DAG has 32,767 nodes: under the 50k cap-arg bound, above the 10k digest bound.
      const dag14 = buildBinaryDag(14, 'x');
      const start = performance.now();
      ch.reply({
        kind: 'cap',
        id: 21,
        verb: 'conversation.send',
        args: [dag14],
        dispatchId: whMsg.dispatchId,
      });
      await flush();
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(dispatcher).not.toHaveBeenCalled();
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 21)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/digest limit.*visited node count/i) as string,
      });

      ch.reply({ kind: 'webhook-result', id: whMsg.id, status: 200 });
      await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
    });

    it('bounds non-enumerable Error.cause and boxed or primitive BigInt payloads during webhook send digesting', async () => {
      const bigError = new Error('e', { cause: Buffer.alloc(2 * 1024 * 1024) });
      const boxedBig = Object(1n << 8_000_000n) as unknown;
      const singleBoxedOverLimit = Object(1n << 16_000_000n) as unknown;
      const primitiveOverLimit = 1n << 16_000_000n;

      // Direct digest budget enforcement against an explicit 1 MiB ceiling.
      const directStart = performance.now();
      for (const payload of [[bigError], [boxedBig, boxedBig], [singleBoxedOverLimit], [primitiveOverLimit]]) {
        expect(() => computeSendArgsDigest(payload, 1024 * 1024)).toThrow(/digest limit.*expanded size/i);
      }
      expect(performance.now() - directStart).toBeLessThan(2000);

      // End-to-end host enforcement against verb-aligned budgets (4 MiB for messages.sendText and BigInt ceiling).
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ messageId: 'ok' });
      const host = new PluginWorkerHost(ch, dispatcher);

      const pending = host.dispatchWebhook({
        instanceId: 'inst-1',
        route: 'events',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-error-bigint-digest',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      });
      const whMsg = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;

      const overTextError = new Error('e', { cause: Buffer.alloc(5 * 1024 * 1024) });
      const boxed3MiB = Object(1n << 24_000_000n) as unknown;
      const overBigIntBoxed = Object(1n << 36_000_000n) as unknown;
      const overBigIntPrimitive = 1n << 36_000_000n;

      const start = performance.now();
      ch.reply({
        kind: 'cap',
        id: 30,
        verb: 'messages.sendText',
        args: [overTextError],
        dispatchId: whMsg.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 31,
        verb: 'messages.sendText',
        args: [boxed3MiB, boxed3MiB],
        dispatchId: whMsg.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 32,
        verb: 'conversation.send',
        args: [overBigIntBoxed],
        dispatchId: whMsg.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 33,
        verb: 'conversation.send',
        args: [overBigIntPrimitive],
        dispatchId: whMsg.dispatchId,
      });
      await flush();
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(dispatcher).not.toHaveBeenCalled();
      for (const id of [30, 31, 32, 33]) {
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === id)).toMatchObject({
          ok: false,
          error: expect.stringMatching(/(?:capability arguments rejected|digest limit).*expanded size/i) as string,
        });
      }

      // Cyclic Error.cause does not recurse infinitely and still allows dispatch.
      const cyclicErr = new Error('loop');
      (cyclicErr as { cause?: unknown }).cause = cyclicErr;
      ch.reply({
        kind: 'cap',
        id: 34,
        verb: 'conversation.send',
        args: [cyclicErr],
        dispatchId: whMsg.dispatchId,
      });
      await flush();
      expect(dispatcher).toHaveBeenCalledTimes(1);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 34)).toMatchObject({ ok: true });

      ch.reply({ kind: 'webhook-result', id: whMsg.id, status: 200 });
      await expect(pending).resolves.toMatchObject({ ok: true, status: 200 });
    });

    it('streams digests for >1 MiB webhook-dispatched conversation.send and messages.sendText/reply payloads and deduplicates retries', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest
        .fn()
        .mockResolvedValueOnce({ messageId: 'wamid-media-big' })
        .mockResolvedValueOnce({ messageId: 'wamid-text-big' })
        .mockResolvedValueOnce({ messageId: 'wamid-reply-big' });
      const host = new PluginWorkerHost(ch, dispatcher);

      const opts = {
        instanceId: 'inst-1',
        route: 'chatwoot',
        method: 'POST',
        headers: {},
        query: {},
        body: '{}',
        rawBody: '{}',
        verified: true,
        deliveryId: 'del-large-send',
        sessionId: 'sess-1',
        timeoutMs: 5000,
      };

      const bigMediaBuf = Buffer.alloc(2.5 * 1024 * 1024, 0x42);
      const bigMediaDataUri = `data:image/jpeg;base64,${'A'.repeat(2 * 1024 * 1024)}`;
      const bigText = 'T'.repeat(1.5 * 1024 * 1024);

      const attempt1 = host.dispatchWebhook(opts);
      const w1 = ch.sent.find(m => m.kind === 'webhook') as Extract<HostToWorkerMessage, { kind: 'webhook' }>;
      ch.reply({
        kind: 'cap',
        id: 40,
        verb: 'conversation.send',
        args: [
          {
            sessionId: 'sess-1',
            chatId: '123@c.us',
            type: 'image',
            mediaUrl: bigMediaDataUri,
            attachment: bigMediaBuf,
          },
        ],
        dispatchId: w1.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 41,
        verb: 'messages.sendText',
        args: ['sess-1', '123@c.us', bigText],
        dispatchId: w1.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 42,
        verb: 'messages.reply',
        args: ['sess-1', '123@c.us', 'orig-1', bigText],
        dispatchId: w1.dispatchId,
      });
      await flush();

      expect(dispatcher).toHaveBeenCalledTimes(3);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 40)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-media-big' },
      });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 41)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-text-big' },
      });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 42)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-reply-big' },
      });
      ch.reply({ kind: 'webhook-result', id: w1.id, status: 500, error: 'retry' });
      await attempt1;

      // Retry with reordered object keys and fresh copies of the >1 MiB buffers/strings must deduplicate.
      const attempt2 = host.dispatchWebhook(opts);
      const w2 = ch.sent.filter((m): m is Extract<HostToWorkerMessage, { kind: 'webhook' }> => m.kind === 'webhook')[1];
      ch.reply({
        kind: 'cap',
        id: 43,
        verb: 'conversation.send',
        args: [
          {
            attachment: Buffer.alloc(2.5 * 1024 * 1024, 0x42),
            mediaUrl: `data:image/jpeg;base64,${'A'.repeat(2 * 1024 * 1024)}`,
            type: 'image',
            chatId: '123@c.us',
            sessionId: 'sess-1',
          },
        ],
        dispatchId: w2.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 44,
        verb: 'messages.sendText',
        args: ['sess-1', '123@c.us', 'T'.repeat(1.5 * 1024 * 1024)],
        dispatchId: w2.dispatchId,
      });
      ch.reply({
        kind: 'cap',
        id: 45,
        verb: 'messages.reply',
        args: ['sess-1', '123@c.us', 'orig-1', 'T'.repeat(1.5 * 1024 * 1024)],
        dispatchId: w2.dispatchId,
      });
      await flush();

      expect(dispatcher).toHaveBeenCalledTimes(3);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 43)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-media-big' },
      });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 44)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-text-big' },
      });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 45)).toMatchObject({
        ok: true,
        result: { messageId: 'wamid-reply-big' },
      });
      ch.reply({ kind: 'webhook-result', id: w2.id, status: 200 });
      await expect(attempt2).resolves.toMatchObject({ ok: true, status: 200 });

      // Digest distinguishes Buffer vs Uint8Array and respects pool slices identically.
      const pool = Buffer.alloc(16, 0xaa);
      pool.set([1, 2, 3], 2);
      pool.set([1, 2, 3], 10);
      expect(computeSendArgsDigest([pool.subarray(2, 5)])).toBe(computeSendArgsDigest([pool.subarray(10, 13)]));
      expect(computeSendArgsDigest([Buffer.from([1, 2, 3])])).not.toBe(
        computeSendArgsDigest([new Uint8Array([1, 2, 3])]),
      );
    });

    it('bounds non-index own keys on Arrays and backing ArrayBuffers of small TypedArray/DataView slices', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ ok: true });
      const host = new PluginWorkerHost(ch, dispatcher);

      // Array with a >4 MiB string attached as a non-index property (arr.length === 0).
      const arrayWithLargeProp: unknown[] = [];
      (arrayWithLargeProp as unknown as Record<string, unknown>).hidden = 'X'.repeat(5 * 1024 * 1024);

      // Array with a 20-level binary DAG attached as a non-index property.
      const arrayWithDagProp: unknown[] = [];
      (arrayWithDagProp as unknown as Record<string, unknown>).bomb = buildBinaryDag(20);

      // Array with a non-index numeric-looking key ("4294967295" is >= 2^32 - 1, not an array index).
      const arrayWithLargeNumericProp: unknown[] = [];
      (arrayWithLargeNumericProp as unknown as Record<string, unknown>)['4294967295'] = 'Y'.repeat(5 * 1024 * 1024);

      // 1-byte Uint8Array and 1-byte DataView slicing a 64 MiB backing ArrayBuffer.
      const hugeBacking = new ArrayBuffer(64 * 1024 * 1024);
      const tinyUint8Slice = new Uint8Array(hugeBacking, 0, 1);
      const tinyDataViewSlice = new DataView(hugeBacking, 0, 1);

      // 1-byte view over a 64 MiB SharedArrayBuffer.
      const hugeShared = new SharedArrayBuffer(64 * 1024 * 1024);
      const tinySharedSlice = new Uint8Array(hugeShared, 0, 1);

      const start = performance.now();
      ch.reply({ kind: 'cap', id: 50, verb: 'messages.sendText', args: [arrayWithLargeProp] });
      ch.reply({ kind: 'cap', id: 51, verb: 'messages.sendText', args: [arrayWithDagProp] });
      ch.reply({ kind: 'cap', id: 52, verb: 'messages.sendText', args: [arrayWithLargeNumericProp] });
      ch.reply({ kind: 'cap', id: 53, verb: 'messages.sendText', args: [tinyUint8Slice] });
      ch.reply({ kind: 'cap', id: 54, verb: 'messages.sendText', args: [tinyDataViewSlice] });
      ch.reply({ kind: 'cap', id: 55, verb: 'messages.sendText', args: [tinySharedSlice] });
      await flush();
      expect(performance.now() - start).toBeLessThan(2000);

      expect(dispatcher).not.toHaveBeenCalled();
      for (const id of [50, 51, 52, 53, 54, 55]) {
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === id)).toMatchObject({
          ok: false,
          error: expect.stringMatching(/capability arguments rejected/i) as string,
        });
      }

      // Also enforce on hook-result payloads.
      const hookPending = host.dispatchHook({
        event: 'message:sending',
        data: { body: 'hi' },
        sessionId: 'sess-1',
        source: 'MessageService',
        timeoutMs: 5000,
        failClosed: true,
      });
      const hookMsg = ch.last() as Extract<HostToWorkerMessage, { kind: 'hook' }>;
      ch.reply({ kind: 'hook-result', id: hookMsg.id, continue: true, data: { view: tinyDataViewSlice } });
      const hookRes = await hookPending;
      expect(hookRes.data).toBeUndefined();
      expect(hookRes.error).toMatch(/hook-result payload rejected/i);

      // Many small views sharing one 8 KiB backing slab are NOT double-counted and still pass.
      const sharedSlab = Buffer.allocUnsafe(8192);
      const manySmallViews = Array.from({ length: 1000 }, (_, i) => sharedSlab.subarray(i % 4096, (i % 4096) + 4));
      ch.reply({ kind: 'cap', id: 56, verb: 'messages.sendText', args: [manySmallViews] });
      // Cyclic extra key on an Array does not infinite-loop.
      const cyclicArr: unknown[] = [1];
      (cyclicArr as unknown as Record<string, unknown>).self = cyclicArr;
      ch.reply({ kind: 'cap', id: 57, verb: 'messages.sendText', args: [cyclicArr] });
      await flush();

      expect(dispatcher).toHaveBeenCalledTimes(2);
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 56)).toMatchObject({ ok: true });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 57)).toMatchObject({ ok: true });
    });

    it.each([false, true])(
      'preserves unmodified >4 MiB base64 media hooks without copying data back (failClosed=%s)',
      async failClosed => {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const reg = new WorkerHookRegistry(msg => ch.reply(msg));
        reg.register('message:received', () => ({ continue: true }));

        const origPost = ch.postMessage.bind(ch);
        ch.postMessage = message => {
          origPost(message);
          if (message.kind === 'hook') {
            void reg.handleHook(message);
          }
        };

        const mediaPayload = {
          id: 'msg-media-1',
          chatId: '628@c.us',
          body: 'photo',
          media: { mimetype: 'image/jpeg', data: 'B'.repeat(6 * 1024 * 1024) },
        };
        const result = await host.dispatchHook({
          event: 'message:received',
          data: mediaPayload,
          sessionId: 'sess-1',
          source: 'Engine',
          timeoutMs: 5000,
          failClosed,
        });

        expect(result).toEqual({ continue: true });
        expect(result.error).toBeUndefined();
      },
    );

    it.each([false, true])(
      'accepts legitimately modified >4 MiB base64 media hook-results while still rejecting DAG bombs (failClosed=%s)',
      async failClosed => {
        const ch = new FakeChannel();
        const host = new PluginWorkerHost(ch);
        const mediaPayload = {
          id: 'msg-media-2',
          chatId: '628@c.us',
          body: 'original caption',
          media: { mimetype: 'image/jpeg', data: 'C'.repeat(6 * 1024 * 1024) },
        };

        const modifiedPending = host.dispatchHook({
          event: 'message:sending',
          data: mediaPayload,
          sessionId: 'sess-1',
          source: 'MessageService',
          timeoutMs: 5000,
          failClosed,
        });
        const sentModified = ch.last() as Extract<HostToWorkerMessage, { kind: 'hook' }>;
        const rewritten = { ...mediaPayload, body: 'redacted caption' };
        ch.reply({ kind: 'hook-result', id: sentModified.id, continue: true, data: rewritten });
        const modifiedRes = await modifiedPending;
        expect(modifiedRes.error).toBeUndefined();
        expect(modifiedRes.continue).toBe(true);
        expect((modifiedRes.data as { body: string }).body).toBe('redacted caption');

        // A 20-level DAG bomb returned on the same >4 MiB hook is still rejected immediately by maxNodes.
        const dagPending = host.dispatchHook({
          event: 'message:sending',
          data: mediaPayload,
          sessionId: 'sess-1',
          source: 'MessageService',
          timeoutMs: 5000,
          failClosed,
        });
        const sentDag = ch.last() as Extract<HostToWorkerMessage, { kind: 'hook' }>;
        const start = performance.now();
        ch.reply({ kind: 'hook-result', id: sentDag.id, continue: true, data: buildBinaryDag(20) });
        const dagRes = await dagPending;
        expect(performance.now() - start).toBeLessThan(2000);
        expect(dagRes.data).toBeUndefined();
        expect(dagRes.error).toMatch(/hook-result payload rejected/i);
      },
    );

    it('rejects structured-clone DAG bombs on cap IPC requests across net.fetch, conversation.send, storage.list, and storage.set', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ ok: true });
      new PluginWorkerHost(ch, dispatcher);

      const buildArrayDag = (levels: number): unknown[] => {
        let node: unknown[] = ['x'];
        for (let i = 0; i < levels; i++) node = [node, node];
        return node;
      };
      const undefinedObj: Record<string, unknown> = {};
      for (let i = 0; i < 1000; i++) undefinedObj[`k${i}`] = undefined;
      const undefinedDag = new Array(55_000).fill(undefinedObj);

      const cases: Array<{ id: number; verb: string; args: unknown[] }> = [
        { id: 101, verb: 'net.fetch', args: ['https://api.example.com', { body: buildArrayDag(25) }] },
        {
          id: 102,
          verb: 'conversation.send',
          args: [{ sessionId: 's1', chatId: 'c@c.us', idempotencyKey: 'k1', text: buildArrayDag(25) }],
        },
        { id: 103, verb: 'storage.list', args: [buildArrayDag(25)] },
        { id: 104, verb: 'storage.set', args: ['bomb', undefinedDag] },
      ];

      const start = performance.now();
      for (const c of cases) {
        ch.reply({ kind: 'cap', id: c.id, verb: c.verb, args: c.args });
      }
      ch.reply({ kind: 'cap', id: 105, verb: 'storage.list', args: buildBinaryDag(25) as unknown as unknown[] });
      await flush();
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(dispatcher).not.toHaveBeenCalled();
      for (const c of cases) {
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === c.id)).toMatchObject({
          ok: false,
          error: expect.stringMatching(/capability arguments rejected/i) as string,
        });
      }
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 105)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/arguments must be an array/i) as string,
      });
    });

    it('still permits legitimate >4 MiB media and storage payloads on net.fetch, conversation.send, and storage.set', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ ok: true });
      new PluginWorkerHost(ch, dispatcher);

      const largeBinary = new Uint8Array(6 * 1024 * 1024);
      const largeDataUri = `data:image/jpeg;base64,${'A'.repeat(6 * 1024 * 1024)}`;
      const largeStorageStr = 'S'.repeat(6 * 1024 * 1024);

      ch.reply({
        kind: 'cap',
        id: 201,
        verb: 'net.fetch',
        args: ['https://api.example.com/upload', { body: largeBinary }],
      });
      ch.reply({
        kind: 'cap',
        id: 202,
        verb: 'conversation.send',
        args: [{ sessionId: 's1', chatId: 'c@c.us', type: 'image', mediaUrl: largeDataUri }],
      });
      ch.reply({ kind: 'cap', id: 203, verb: 'storage.set', args: ['big-value', largeStorageStr] });
      await flush();

      expect(dispatcher).toHaveBeenCalledTimes(3);
      for (const id of [201, 202, 203]) {
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === id)).toMatchObject({ ok: true });
      }
    });

    it('permits storage.set arguments above 50,000 and up to 100,000 expanded nodes while keeping depth 32 and rejecting 100,001', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ ok: true });
      new PluginWorkerHost(ch, dispatcher);

      const fullBuffer = {
        target: 'f'.repeat(64),
        rows: Array.from({ length: 5000 }, (_, i) => [
          '2026-12-16T02:12:41.000Z',
          'session-1',
          'message:received',
          'in',
          `62812${i}@c.us`,
          `62812${i}@c.us`,
          '6281200000000@c.us',
          'Sender Name',
          'false',
          'text',
          'hello',
          `3EB0${i}ABCDEF0123456789`,
          '',
          '',
        ]),
        savedAt: 1_797_000_000_000,
      };
      // 10,000 compact rows of 8 cells each: 6 + 10,000 * 9 = 90,006 expanded nodes (> 50,000 and <= 100,000).
      const compactTenThousandRows = {
        target: 'f'.repeat(64),
        rows: Array.from({ length: 10_000 }, (_, i) => [
          '2026-12-16T02:12:41.000Z',
          'session-1',
          'in',
          `62812${i}@c.us`,
          'text',
          'hello',
          `3EB0${i}`,
          '',
        ]),
        savedAt: 1_797_000_000_000,
      };
      // args array (1) + key (1) + value array (1) + 99,997 elements = 100,000 nodes.
      const exact100k = Array.from({ length: 99_997 }, (_, i) => i);
      const over100k = Array.from({ length: 99_998 }, (_, i) => i);

      let depth31: unknown = 1;
      for (let i = 0; i < 31; i++) depth31 = { c: depth31 };
      const depth32: unknown = { c: depth31 };

      ch.reply({ kind: 'cap', id: 301, verb: 'storage.set', args: ['buffer', fullBuffer] });
      ch.reply({ kind: 'cap', id: 302, verb: 'storage.set', args: ['buffer:compact', compactTenThousandRows] });
      ch.reply({ kind: 'cap', id: 303, verb: 'storage.set', args: ['exact-100k', exact100k] });
      ch.reply({ kind: 'cap', id: 304, verb: 'storage.set', args: ['depth-31', depth31] });
      ch.reply({ kind: 'cap', id: 305, verb: 'storage.set', args: ['over-100k', over100k] });
      ch.reply({ kind: 'cap', id: 306, verb: 'storage.set', args: ['depth-32', depth32] });
      await flush();

      expect(dispatcher).toHaveBeenCalledTimes(4);
      for (const id of [301, 302, 303, 304]) {
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === id)).toMatchObject({ ok: true });
      }
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 305)).toMatchObject({
        ok: false,
        error: 'capability arguments rejected: expanded node count exceeds 100000',
      });
      expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === 306)).toMatchObject({
        ok: false,
        error: 'capability arguments rejected: nesting depth exceeds 32',
      });
    });

    it('keeps the 50,000 expanded-node argument budget for non-storage.set capability verbs', async () => {
      const ch = new FakeChannel();
      const dispatcher = jest.fn().mockResolvedValue({ ok: true });
      new PluginWorkerHost(ch, dispatcher);

      ch.reply({
        kind: 'cap',
        id: 401,
        verb: 'net.fetch',
        args: ['https://api.example.com', { items: Array.from({ length: 49_997 }, (_, i) => i) }],
      });
      ch.reply({
        kind: 'cap',
        id: 402,
        verb: 'conversation.send',
        args: [{ sessionId: 's1', chatId: 'c@c.us', items: Array.from({ length: 49_998 }, (_, i) => i) }],
      });
      ch.reply({
        kind: 'cap',
        id: 403,
        verb: 'storage.list',
        args: [Array.from({ length: 49_999 }, (_, i) => i)],
      });
      await flush();

      expect(dispatcher).not.toHaveBeenCalled();
      for (const id of [401, 402, 403]) {
        expect(ch.sent.find(m => m.kind === 'cap-result' && m.id === id)).toMatchObject({
          ok: false,
          error: 'capability arguments rejected: expanded node count exceeds 50000',
        });
      }
    });

    it('sanitizes nested array DAGs in hook-subscribe.event and webhook-subscribe.route before invoking callbacks', () => {
      const ch = new FakeChannel();
      const onHookSubscribe = jest.fn();
      const onWebhookSubscribe = jest.fn();
      new PluginWorkerHost(ch, undefined, onHookSubscribe, onWebhookSubscribe);

      let dag: unknown[] = ['x'];
      for (let i = 0; i < 30; i++) dag = [dag, dag];

      const start = performance.now();
      ch.reply({
        kind: 'hook-subscribe',
        event: dag as unknown as string,
        priority: dag as unknown as number,
      });
      ch.reply({
        kind: 'webhook-subscribe',
        route: dag as unknown as string,
      });
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(2000);
      expect(onHookSubscribe).toHaveBeenCalledWith('[non-string worker value]', undefined);
      expect(onWebhookSubscribe).toHaveBeenCalledWith('[non-string worker value]');
    });

    it('fails fast on webhook, search, healthCheck, load, runLifecycle, and sendConfigChange once terminate() starts', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      // terminate() sets terminated=true immediately; FakeChannel does not emit exit automatically,
      // reproducing the async teardown window before worker exit arrives.
      await host.terminate();

      const beforeSent = ch.sent.length;
      await expect(
        host.dispatchWebhook({
          instanceId: 'inst-1',
          route: '/hook',
          method: 'POST',
          headers: {},
          query: {},
          body: '{}',
          rawBody: '{}',
          verified: true,
          deliveryId: 'd1',
          timeoutMs: 5000,
        }),
      ).resolves.toEqual({ ok: false, status: 502 });
      await expect(host.dispatchSearch({ query: { q: 'hi' }, timeoutMs: 5000 })).resolves.toEqual({
        ok: false,
        error: 'plugin worker is no longer running',
      });
      await expect(host.healthCheck(5000)).resolves.toEqual({
        healthy: false,
        message: 'plugin worker is no longer running',
      });
      await expect(host.load('/plugin/index.js', undefined, 5000)).rejects.toThrow(/no longer running/);
      await expect(host.runLifecycle('onEnable', 5000)).rejects.toThrow(/no longer running/);
      host.sendConfigChange({ a: 1 });

      const onQueued = jest.fn();
      await expect(
        host.dispatchHook({
          event: 'message:persisted',
          data: { chatId: '1@c.us', body: 'late' },
          sessionId: 's1',
          source: 'test',
          timeoutMs: 5000,
          onQueued,
        }),
      ).resolves.toEqual({ continue: true, error: 'plugin worker is no longer running' });
      expect(onQueued).not.toHaveBeenCalled();

      expect(ch.sent.length).toBe(beforeSent);
    });

    it('drains parked paced roomWaiters immediately on terminate() and worker exit with zero leaked timers', async () => {
      for (const teardown of ['terminate', 'exit'] as const) {
        jest.useFakeTimers();
        try {
          const ch = new FakeChannel();
          const host = new PluginWorkerHost(ch);
          // First dispatch occupies the lane turn; next SANDBOX_MAX_QUEUED_HOOKS fill the waitForRoom tally.
          const first = host.dispatchHook({
            event: 'message:deleted',
            data: { chatId: '1@c.us', id: '0' },
            sessionId: 's1',
            source: 'test',
            timeoutMs: 60_000,
            waitForRoom: true,
            burstId: 1,
          });
          await Promise.resolve();
          const queued: Array<Promise<{ continue: boolean; error?: string }>> = [];
          for (let i = 0; i < SANDBOX_MAX_QUEUED_HOOKS; i++) {
            queued.push(
              host.dispatchHook({
                event: 'message:deleted',
                data: { chatId: '1@c.us', id: `q-${i}` },
                sessionId: 's1',
                source: 'test',
                timeoutMs: 60_000,
                waitForRoom: true,
                burstId: 1,
              }),
            );
          }
          const waiterQueued = jest.fn();
          const waiter = host.dispatchHook({
            event: 'message:deleted',
            data: { chatId: '1@c.us', id: 'waiter' },
            sessionId: 's1',
            source: 'test',
            timeoutMs: 60_000,
            waitForRoom: true,
            burstId: 1,
            onQueued: waiterQueued,
          });
          expect(waiterQueued).not.toHaveBeenCalled();

          if (teardown === 'terminate') {
            await host.terminate();
            // Emit exit after terminate so the first in-flight hook settles too.
            ch.crash(0);
          } else {
            ch.crash(1);
          }

          await expect(waiter).resolves.toEqual({ continue: true, error: 'plugin worker is no longer running' });
          expect(waiterQueued).toHaveBeenCalledTimes(1);
          expect(jest.getTimerCount()).toBe(0);

          await first;
          await Promise.all(queued);
        } finally {
          jest.useRealTimers();
        }
      }
    });

    it('skips deserialize and dispatchHookNow on queued paced hooks drained after terminate or crash', async () => {
      const ch = new FakeChannel();
      const host = new PluginWorkerHost(ch);
      const dispatchSpy = jest.spyOn(
        host as unknown as { dispatchHookNow: (...args: unknown[]) => unknown },
        'dispatchHookNow',
      );
      const first = host.dispatchHook({
        event: 'message:deleted',
        data: { chatId: '1@c.us', id: 'first' },
        sessionId: 's1',
        source: 'test',
        timeoutMs: 60_000,
        burstId: 1,
      });
      await Promise.resolve();
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      const queued = host.dispatchHook({
        event: 'message:deleted',
        data: { chatId: '1@c.us', id: 'queued-after-death' },
        sessionId: 's1',
        source: 'test',
        timeoutMs: 60_000,
        burstId: 1,
      });

      await host.terminate();
      ch.crash(0);

      await expect(queued).resolves.toEqual({ continue: true, error: 'plugin worker is no longer running' });
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      await first;
    });
  });
});
