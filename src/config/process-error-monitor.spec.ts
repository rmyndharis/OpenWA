import { EventEmitter } from 'node:events';
import {
  ignoreLostOutput,
  registerUncaughtExceptionMonitor,
  registerUnhandledRejectionHandler,
} from './process-error-monitor';
import { getUnhandledRejections } from '../common/metrics/process-error-metrics';

const EVENT = 'uncaughtExceptionMonitor';

describe('registerUncaughtExceptionMonitor', () => {
  const added: Array<(...args: unknown[]) => void> = [];

  const register = (logger: { error: (m: string, d?: string) => void }): ((e: unknown, o: string) => void) => {
    const before = process.listeners(EVENT);
    registerUncaughtExceptionMonitor(logger);
    const fresh = process.listeners(EVENT).filter(l => !before.includes(l)) as Array<(...a: unknown[]) => void>;
    added.push(...fresh);
    return fresh[fresh.length - 1];
  };

  afterEach(() => {
    added.splice(0).forEach(l => process.removeListener(EVENT, l));
  });

  it('registers exactly one uncaughtExceptionMonitor listener', () => {
    const before = process.listenerCount(EVENT);
    register({ error: () => {} });
    expect(process.listenerCount(EVENT)).toBe(before + 1);
  });

  it('routes the fatal error through the structured logger (stack included, origin named)', () => {
    const calls: Array<[string, string | undefined]> = [];
    const handler = register({ error: (m, d) => calls.push([m, d]) });
    handler(new Error('boom'), 'uncaughtException');
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatch(/Uncaught exception \(uncaughtException\)/);
    expect(calls[0][1]).toContain('boom'); // err.stack
  });

  it('never throws even if the logger throws — the original fatal must not be masked', () => {
    const handler = register({
      error: () => {
        throw new Error('logger is down');
      },
    });
    expect(() => handler(new Error('original fatal'), 'uncaughtException')).not.toThrow();
  });

  it('stringifies a non-Error thrown value without throwing', () => {
    const calls: Array<[string, string | undefined]> = [];
    const handler = register({ error: (m, d) => calls.push([m, d]) });
    expect(() => handler('a bare string', 'uncaughtException')).not.toThrow();
    expect(calls[0][1]).toContain('a bare string');
  });

  it('logs a null-prototype thrown object cleanly without throwing', () => {
    const calls: Array<[string, string | undefined]> = [];
    const handler = register({ error: (m, d) => calls.push([m, d]) });
    expect(() => handler(Object.create(null), 'uncaughtException')).not.toThrow();
    expect(calls[0][1]).toBe('[object Object]');
  });
});

describe('registerUnhandledRejectionHandler', () => {
  const EVENT = 'unhandledRejection';
  const added: Array<(...args: unknown[]) => void> = [];

  type ErrorCall = [string, string | undefined];
  type WarnCall = [string, Record<string, unknown> | undefined];
  const register = (): { handler: (r: unknown) => void; errors: ErrorCall[]; warns: WarnCall[] } => {
    const errors: ErrorCall[] = [];
    const warns: WarnCall[] = [];
    const before = process.listeners(EVENT);
    registerUnhandledRejectionHandler({
      error: (m, d) => errors.push([m, d]),
      warn: (m, c) => warns.push([m, c]),
    });
    const fresh = process.listeners(EVENT).filter(l => !before.includes(l)) as Array<(...a: unknown[]) => void>;
    added.push(...fresh);
    return { handler: fresh[fresh.length - 1], errors, warns };
  };

  afterEach(() => {
    added.splice(0).forEach(l => process.removeListener(EVENT, l));
  });

  it('logs an ordinary rejection as an error carrying its stack', () => {
    const { handler, errors, warns } = register();
    handler(new Error('something genuinely broke'));
    expect(warns).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0][1]).toContain('something genuinely broke');
  });

  // #982: whatsapp-web.js re-runs inject() from an async 'framenavigated' listener it never awaits, so
  // when the lifecycle closes that browser the pending page evaluate rejects with nowhere to be caught.
  // It is expected and self-healing, and logging it as an error with a raw Puppeteer stack reads like a
  // crash. The actionable variant of this message (#708, a stale browser profile) is thrown from inside
  // initialize() and caught by the adapter, so it never reaches this handler.
  it('downgrades the Puppeteer page-context rejection to a warning that explains it', () => {
    const { handler, errors, warns } = register();
    handler(new Error('Execution context was destroyed'));
    expect(errors).toHaveLength(0);
    expect(warns).toHaveLength(1);
    expect(warns[0][0]).toMatch(/navigation or engine teardown/i);
    // Nothing is hidden, only the severity drops — and the stack goes in the CONTEXT object. Passed
    // positionally it would type-check and then replace the logger name for the whole line, which is
    // where a reader looks for the scope, not for a Puppeteer stack.
    expect(typeof warns[0][1]).toBe('object');
    expect(String(warns[0][1]?.reason)).toContain('Execution context was destroyed');
  });

  // The SAME #982 listener produces a second shape. When the navigation lands on a page whose
  // WhatsApp Web bundle has not defined its module registry yet — which is what a build change does
  // to a warm profile — the pending evaluate throws on `window.require` instead of dying with the
  // context. Observed live: two of these at the first boot after the pinned WA Web build moved, then
  // the session reached READY on its own with no lastError, and a restart on the same build produced
  // none. Same cause, same benign outcome, so it must not read like a crash either.
  it('treats the window.require variant of the same framenavigated race as the same benign class', () => {
    const { handler, errors, warns } = register();
    handler(new TypeError('window.require is not a function'));
    expect(errors).toHaveLength(0);
    expect(warns).toHaveLength(1);
    expect(warns[0][0]).toMatch(/navigation or engine teardown/i);
    expect(String(warns[0][1]?.reason)).toContain('window.require is not a function');
  });

  // The downgrade is scoped to that one call, not to `window.require` anywhere: a rejection naming a
  // DIFFERENT missing global is not this race and must stay an error.
  it('still errors on an unrelated missing-global rejection', () => {
    const { handler, errors, warns } = register();
    handler(new TypeError('window.somethingElse is not a function'));
    expect(warns).toHaveLength(0);
    expect(errors).toHaveLength(1);
  });

  it('counts each rejection under its classification', () => {
    const { handler } = register();
    const before = getUnhandledRejections();
    handler(new Error('something genuinely broke'));
    handler(new Error('Execution context was destroyed'));
    handler('a bare string');

    expect(getUnhandledRejections()).toEqual({
      other: before.other + 2,
      page_context_lost: before.page_context_lost + 1,
    });
  });

  it('stringifies a non-Error rejection without throwing', () => {
    const { handler, errors } = register();
    expect(() => handler('a bare string')).not.toThrow();
    expect(errors[0][1]).toContain('a bare string');
  });

  // String() throws on a null-prototype object; a throw inside this listener would become an uncaught
  // exception and take the process down, which is exactly what the handler exists to prevent.
  it('logs a rejection value that String() cannot convert instead of throwing', () => {
    const { handler, errors } = register();
    expect(() => handler(Object.create(null))).not.toThrow();
    expect(errors).toEqual([['Unhandled promise rejection', '[object Object]']]);
  });

  it('swallows a logger throw inside unhandledRejection handler without masking', () => {
    const before = process.listeners(EVENT);
    registerUnhandledRejectionHandler({
      error: () => {
        throw new Error('logger failure');
      },
      warn: () => {
        throw new Error('warn failure');
      },
    });
    const fresh = process.listeners(EVENT).filter(l => !before.includes(l)) as Array<(...a: unknown[]) => void>;
    added.push(...fresh);
    const handler = fresh[fresh.length - 1];
    expect(() => handler(new Error('boom'))).not.toThrow();
    expect(() => handler(new Error('Execution context was destroyed'))).not.toThrow();
  });

  it('still increments unhandled rejection metrics and logs safely when an Error getter throws', () => {
    const { handler, errors } = register();
    const poisoned = new Error('boom');
    Object.defineProperty(poisoned, 'message', {
      get() {
        throw new Error('poisoned message getter');
      },
    });
    Object.defineProperty(poisoned, 'stack', {
      get() {
        throw new Error('poisoned stack getter');
      },
    });
    const before = getUnhandledRejections();
    expect(() => handler(poisoned)).not.toThrow();
    expect(getUnhandledRejections().other).toBe(before.other + 1);
    expect(errors).toHaveLength(1);
  });
});

describe('ignoreLostOutput', () => {
  const failedWrite = (code?: string): Error => Object.assign(new Error(`write ${code}`), code ? { code } : {});

  it.each(['EIO', 'EPIPE'])('drops a %s from a stream whose far end is gone', code => {
    const stream = new EventEmitter();
    ignoreLostOutput([stream]);

    expect(() => stream.emit('error', failedWrite(code))).not.toThrow();
  });

  it.each([failedWrite('ENOSPC'), failedWrite()])('still throws any other stream error: %s', error => {
    const stream = new EventEmitter();
    ignoreLostOutput([stream]);

    expect(() => stream.emit('error', error)).toThrow(error);
  });

  // Node pipes the output of each plugin worker into stdout and stderr, with an 'error' listener per worker, and
  // warns of a memory leak when another one passes the limit.
  it('lifts the listener limit, which ten plugin workers reach', () => {
    const stream = new EventEmitter();
    ignoreLostOutput([stream]);

    expect(stream.getMaxListeners()).toBe(0); // no limit
  });

  it('covers stdout and stderr by default', () => {
    const streams = [process.stdout, process.stderr];
    const before = streams.map(stream => stream.listeners('error'));
    const limits = streams.map(stream => stream.getMaxListeners());
    try {
      ignoreLostOutput();

      streams.forEach((stream, index) => expect(stream.listenerCount('error')).toBe(before[index].length + 1));
    } finally {
      streams.forEach((stream, index) => {
        stream.setMaxListeners(limits[index]);
        for (const listener of stream.listeners('error')) {
          if (!before[index].includes(listener)) stream.removeListener('error', listener as (err: Error) => void);
        }
      });
    }
  });
});
