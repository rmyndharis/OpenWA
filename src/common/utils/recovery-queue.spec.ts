import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecoveryJournal } from './recovery-journal';
import { LoggerService } from '../services/logger.service';
import { KeptHistory } from '../../modules/session/received-row';
import { ReaderUnavailableError } from '../../database/sqlite-reader';
import type { IncomingMessage } from '../../engine/interfaces/whatsapp-engine.interface';
import {
  RECOVERY_MAX_RECORD_FAILURES,
  RecoveryQueue,
  isDatabaseUnavailable,
  type RecoveryCodec,
  type RecoveryLane,
  type RecoveryLoss,
  type RecoveryRecord,
  type RecoveryQueueOptions,
} from './recovery-queue';

const down = (): Error => Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
const cancel = (): Error => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
const deadlock = (): Error => Object.assign(new Error('deadlock detected'), { code: '40P01' });

/** A try the test ends when it chooses. */
interface Ending {
  promise: Promise<boolean>;
  resolve(landed: boolean): void;
  reject(error: Error): void;
}
const ending = (): Ending => {
  const end = {} as Ending;
  end.promise = new Promise<boolean>((resolve, reject) => Object.assign(end, { resolve, reject }));
  return end;
};

describe('RecoveryQueue', () => {
  let now: number;
  let log: string[];
  const options = (over: Partial<RecoveryQueueOptions> = {}): RecoveryQueueOptions => ({
    maxBytes: 1000,
    maxRecords: { session: 10, send: 10, receive: 10, history: 10, change: 3, purge: 10, dispatch: 10, spelling: 10 },
    maxAgeMs: {
      session: 60_000,
      send: 60_000,
      receive: 60_000,
      history: 60_000,
      change: 60_000,
      purge: 60_000,
      dispatch: 60_000,
      spelling: 60_000,
    },
    baseDelayMs: 1000,
    capDelayMs: 8000,
    now: () => now,
    ...over,
  });
  const record = (
    name: string,
    lane: RecoveryLane = 'change',
    over: Partial<{
      bytes: number;
      ageCapped: boolean;
      maxAgeMs: number;
      retry: () => Promise<boolean>;
      prepare: () => Promise<void>;
      expendable: boolean;
      pinned: boolean;
      waiting: () => boolean;
    }> = {},
  ): RecoveryRecord & { lostAs?: RecoveryLoss } => {
    const r: RecoveryRecord & { lostAs?: RecoveryLoss } = {
      lane,
      sessionId: name.startsWith('other') ? 's2' : 's1',
      since: now++,
      bytes: () => over.bytes ?? 1,
      ageCapped: () => over.ageCapped ?? true,
      ...(over.maxAgeMs !== undefined ? { maxAgeMs: () => over.maxAgeMs } : {}),
      retry: over.retry ?? (() => (log.push(`retry ${name}`), Promise.resolve(true))),
      ...(over.prepare ? { prepare: over.prepare } : {}),
      ...(over.expendable !== undefined ? { expendable: () => over.expendable! } : {}),
      ...(over.pinned !== undefined ? { pinned: () => over.pinned! } : {}),
      ...(over.waiting ? { waiting: over.waiting } : {}),
      lost: reason => {
        r.lostAs = reason;
        log.push(`lost ${name} ${reason}`);
      },
    };
    return r;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    now = 1_000_000;
    log = [];
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('runs every outbox step before any retry, lanes in order and oldest first', async () => {
    const queue = new RecoveryQueue(options());
    const prepare = (name: string) => () => (log.push(`prepare ${name}`), Promise.resolve());
    queue.park('d', record('d', 'dispatch'));
    queue.park('a', record('a', 'change', { prepare: prepare('a') }));
    queue.park('b', record('b', 'change', { prepare: prepare('b') }));
    queue.park('s', record('s', 'send'));

    await queue.flush();

    expect(log).toEqual(['prepare a', 'prepare b', 'retry s', 'retry a', 'retry b', 'retry d']);
    expect(queue.size).toBe(0);
  });

  it('starts a pass after the first delay on its own timer', async () => {
    const queue = new RecoveryQueue(options());
    queue.park('a', record('a'));

    await jest.advanceTimersByTimeAsync(999);
    expect(log).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(log).toEqual(['retry a']);
  });

  it('backs off while the database fails, ends each pass at the record it refuses, and drains every record once it answers', async () => {
    const queue = new RecoveryQueue(options());
    let available = false;
    const flaky = (name: string) => () => {
      log.push(`retry ${name}`);
      return available ? Promise.resolve(true) : Promise.reject(down());
    };
    queue.park('a', record('a', 'change', { retry: flaky('a') }));
    queue.park('b', record('b', 'change', { retry: flaky('b') }));

    await jest.advanceTimersByTimeAsync(1000);
    expect(log).toEqual(['retry a']);
    // Doubled each failed pass: 2 s, 4 s, then the 8 s cap.
    await jest.advanceTimersByTimeAsync(2000);
    await jest.advanceTimersByTimeAsync(4000);
    await jest.advanceTimersByTimeAsync(8000);
    expect(log).toEqual(['retry a', 'retry a', 'retry a', 'retry a']);
    available = true;
    await jest.advanceTimersByTimeAsync(8000);

    expect(log).toEqual(['retry a', 'retry a', 'retry a', 'retry a', 'retry a', 'retry b']);
    expect(queue.size).toBe(0);
  });

  it('goes on past a record that waits while the database fails, so one waiting first holds nothing back', async () => {
    const queue = new RecoveryQueue(options());
    let available = false;
    let waiting = true;
    const flaky = (name: string) => () => {
      log.push(`retry ${name}`);
      return available ? Promise.resolve(true) : Promise.reject(down());
    };
    // A copy that waits for its row, say: it settles nothing and asks the database nothing.
    const first = () => (log.push('retry first'), Promise.resolve(!waiting));
    queue.park('first', record('first', 'receive', { retry: first }));
    queue.park('a', record('a', 'change', { retry: flaky('a') }));
    queue.park('b', record('b', 'change', { retry: flaky('b') }));

    await queue.flush();
    expect(log).toEqual(['retry first', 'retry a']);
    // While failing, the pass still ends at the first record the database refuses.
    log.length = 0;
    await queue.flush();
    expect(log).toEqual(['retry first', 'retry a']);
    available = true;
    log.length = 0;
    await queue.flush();

    expect(log).toEqual(['retry first', 'retry a', 'retry first', 'retry b']);
    expect(queue.size).toBe(1);
    waiting = false;
    await queue.flush();
    expect(queue.size).toBe(0);
  });

  it('lands a change kept in a later lane past the copy that waits for it while failing, then the copy, in one pass', async () => {
    const queue = new RecoveryQueue(options());
    let available = false;
    const answer = (): Promise<boolean> => (available ? Promise.resolve(true) : Promise.reject(down()));
    // The copy of a message waits while a change of the message is kept, as the projector's copy step does.
    const copy = () => (log.push('retry copy'), queue.get('change', 'm1') ? Promise.resolve(false) : answer());
    queue.park('copy', record('copy', 'receive', { retry: copy }));
    queue.park('m1', record('m1', 'change', { retry: () => (log.push('retry m1'), answer()) }));

    await jest.advanceTimersByTimeAsync(1000);
    expect(log).toEqual(['retry copy', 'retry m1']);
    available = true;
    log.length = 0;
    await jest.advanceTimersByTimeAsync(2000);

    expect(log).toEqual(['retry copy', 'retry m1', 'retry copy']);
    expect(queue.size).toBe(0);
  });

  it('ends a pass while failing at the first database failure, though a record behind it would settle', async () => {
    const queue = new RecoveryQueue(options());
    let available = false;
    queue.park(
      'down',
      record('down', 'receive', {
        retry: () => (log.push('retry down'), available ? Promise.resolve(true) : Promise.reject(down())),
      }),
    );
    queue.park('ready', record('ready', 'change'));

    await jest.advanceTimersByTimeAsync(1000);
    await jest.advanceTimersByTimeAsync(2000);
    await jest.advanceTimersByTimeAsync(4000);
    expect(log).toEqual(['retry down', 'retry down', 'retry down']);
    available = true;
    await jest.advanceTimersByTimeAsync(8000);

    expect(log).toEqual(['retry down', 'retry down', 'retry down', 'retry down', 'retry ready']);
  });

  it.each([
    ['the database answering', true, ['retry copy', 'retry row'], ['retry copy']],
    [
      'after a pass the database refused',
      false,
      ['retry copy', 'retry row'],
      ['retry copy', 'retry row', 'retry copy'],
    ],
  ])(
    'writes a record that waits for one kept behind it in its lane once that one lands, %s',
    async (_label, answering, first, next) => {
      const queue = new RecoveryQueue(options());
      let available = answering;
      // A copy kept before its row waits for the row, which sits behind it in the same lane.
      queue.park(
        'copy',
        record('copy', 'receive', {
          retry: () => (log.push('retry copy'), Promise.resolve(!queue.get('receive', 'row'))),
        }),
      );
      queue.park(
        'row',
        record('row', 'receive', {
          retry: () => (log.push('retry row'), available ? Promise.resolve(true) : Promise.reject(down())),
        }),
      );

      await jest.advanceTimersByTimeAsync(1000);
      expect(log).toEqual(first);
      available = true;
      log.length = 0;
      // The next pass comes after the first delay, or twice it after a refused one.
      await jest.advanceTimersByTimeAsync(answering ? 1000 : 2000);

      expect(log).toEqual(next);
      expect(queue.size).toBe(0);
    },
  );

  it('counts an error of its own against one record, which is given up on after three, and settles the others', async () => {
    const queue = new RecoveryQueue(options());
    const refused = record('refused', 'change', { retry: () => Promise.reject(new Error('invalid byte sequence')) });
    queue.park('refused', refused);
    queue.park('b', record('b'));

    await queue.flush();
    expect(log).toEqual(['retry b']);
    for (let pass = 1; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

    expect(refused.lostAs).toBe('failures');
    expect(queue.size).toBe(0);
  });

  it('counts the outbox step and the try of one pass that fail alike once', async () => {
    const queue = new RecoveryQueue(options());
    const own = (): Promise<never> => Promise.reject(new Error('invalid byte sequence'));
    const change = record('change', 'change', { prepare: own, retry: own });
    queue.park('change', change);
    for (let pass = 1; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();
    expect(change.lostAs).toBeUndefined();
    await queue.flush();

    expect(change.lostAs).toBe('failures');
  });

  // A pass the timer starts beside a shutdown pass still under way says nothing of the records the other one tries.
  it('counts a record once in its pass while another pass runs beside it', async () => {
    const queue = new RecoveryQueue(options());
    const own = (): Promise<never> => Promise.reject(new Error('invalid byte sequence'));
    let hold = false;
    let release: (() => void) | undefined;
    const change = record('change', 'change', {
      prepare: own,
      retry: () =>
        hold
          ? new Promise<boolean>((_, reject) => (release = () => reject(new Error('invalid byte sequence'))))
          : own(),
    });
    queue.park('change', change);
    await queue.flush();
    hold = true;
    const drained = queue.drain(5_000, ['change']);
    for (let turn = 0; turn < 100 && !release; turn++) await Promise.resolve();
    expect(release).toBeDefined();
    await queue.flush();
    release!();
    await drained;

    expect(change.lostAs).toBe('shutdown');
  });

  // A shutdown pass of the dispatch lane runs the outbox steps of every lane still kept, and a timer pass can run beside
  // it: each counts a record they both step once, in whatever order their steps fail.
  it('counts a record once in each of two passes that step it, whatever order their steps fail in', async () => {
    const queue = new RecoveryQueue(options());
    const own = (): Error => new Error('invalid byte sequence');
    const held: Array<() => void> = [];
    const hold = <T>(): Promise<T> => new Promise<T>((_, reject) => held.push(() => reject(own())));
    let prepares = 0;
    const change = record('change', 'change', {
      prepare: () => (++prepares === 1 ? hold<void>() : Promise.reject(own())),
      retry: () => hold<boolean>(),
    });
    queue.park('change', change);
    queue.park('dispatch', record('dispatch', 'dispatch'));
    const drained = queue.drain(60_000, ['dispatch']);
    for (let turn = 0; turn < 100 && held.length < 1; turn++) await Promise.resolve();
    const flushed = queue.flush();
    for (let turn = 0; turn < 100 && held.length < 2; turn++) await Promise.resolve();
    expect(held).toHaveLength(2);
    held[0]();
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    held[1]();
    await flushed;
    await drained;

    expect(change.lostAs).toBeUndefined();
  });

  // Kept again under its key, a write goes on with the tries of the one it replaces, and with the pass that counted them;
  // kept afresh, with none of them.
  it.each([
    ['again', false],
    ['afresh', true],
  ])(
    'counts a write kept %s under its key in the pass that counted the one it replaces as its tries say',
    async (_, afresh) => {
      const queue = new RecoveryQueue(options());
      const own = (): Promise<never> => Promise.reject(new Error('invalid byte sequence'));
      let refused = true;
      queue.park('status', record('first', 'session', { retry: () => (refused ? Promise.reject(down()) : own()) }));
      await queue.flush();
      refused = false;
      const later = record('later', 'session', { retry: own });
      queue.park(
        'swap',
        record('swap', 'send', { retry: () => (queue.park('status', later, afresh), Promise.resolve(true)) }),
      );
      await queue.flush();
      await queue.flush();
      expect(later.lostAs).toBeUndefined();
      await queue.flush();

      expect(later.lostAs).toBe('failures');
    },
  );

  // Its outbox step and the try that runs it again fail alike: the first pass after an outage, which runs both after a
  // try, or its outbox step, at its turn, says no more of the record than any other.
  it.each([
    ['tried at its turn', false],
    ['put off for its row', true],
  ])('counts a record %s once in a pass, however many of its steps fail', async (_, putOff) => {
    const queue = new RecoveryQueue(options());
    let refused = true;
    queue.park(
      'chat',
      record('chat', 'purge', {
        retry: () => (refused ? Promise.reject(down()) : (log.push('retry chat'), Promise.resolve(true))),
      }),
    );
    await queue.flush();
    let rowKept = putOff;
    if (putOff) {
      let aborted = true;
      const land = (): Promise<boolean> => ((rowKept = false), Promise.resolve(true));
      queue.park(
        'row',
        record('row', 'receive', { retry: () => (aborted ? ((aborted = false), Promise.reject(deadlock())) : land()) }),
      );
    }
    let failing = true;
    const own = (): Promise<never> => Promise.reject(new Error('invalid byte sequence'));
    const change = record('change', 'change', {
      prepare: () => (failing ? own() : Promise.resolve()),
      retry: () => (failing ? own() : (log.push('retry change'), Promise.resolve(true))),
      waiting: () => rowKept,
    });
    queue.park('change', change);
    refused = false;
    await queue.flush();
    failing = false;
    await queue.flush();

    expect(change.lostAs).toBeUndefined();
    expect(log).toEqual(['retry chat', 'retry change']);
  });

  // PostgreSQL ends a wait for a lock, as for one a data import holds, at its statement timeout: the record is not at
  // fault, as it is not when SQLite's busy timeout ends the same wait.
  it('keeps a record whose retries PostgreSQL cancels on its time limit, and lands it once the database answers', async () => {
    const queue = new RecoveryQueue(options());
    let canceled = true;
    const held = record('held', 'change', {
      retry: () =>
        canceled
          ? Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }))
          : (log.push('retry held'), Promise.resolve(true)),
    });
    queue.park('held', held);

    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES + 1; pass++) await queue.flush();
    expect(held.lostAs).toBeUndefined();
    expect(queue.size).toBe(1);

    canceled = false;
    await queue.flush();
    expect(log).toEqual(['retry held']);
    expect(queue.size).toBe(0);
  });

  // A change waits for the row it changes, and a session's events go out in order: neither may land before a record
  // kept ahead of it whose write PostgreSQL cancels.
  it('holds the records kept behind one PostgreSQL cancels, so none lands before it', async () => {
    const queue = new RecoveryQueue(options());
    let canceled = true;
    const row = record('row', 'receive', {
      retry: () => (canceled ? Promise.reject(cancel()) : (log.push('retry row'), Promise.resolve(true))),
    });
    queue.park('row', row);
    queue.park(
      'revoke',
      record('revoke', 'change', { prepare: () => (log.push('prepare revoke'), Promise.resolve()) }),
    );
    queue.park('event', record('event', 'dispatch'));

    await queue.flush();
    await queue.flush();
    expect(log).toEqual(['prepare revoke']);
    expect(queue.size).toBe(3);

    canceled = false;
    log.length = 0;
    await queue.flush();
    expect(log).toEqual(['retry row', 'prepare revoke', 'retry revoke', 'retry event']);
    expect(queue.size).toBe(0);
  });

  // A statement slow on its own is canceled however long the records behind it wait. The clock runs from the first
  // canceled try, not from when the record was kept: one kept through a long outage is not given up at its first cancel.
  it('gives up on a record PostgreSQL keeps canceling for longer than its lane keeps one, holding the rest meanwhile', async () => {
    const queue = new RecoveryQueue(options());
    const held = record('held', 'session', { ageCapped: false, retry: () => Promise.reject(cancel()) });
    now += 10 * 60_000;
    queue.park('held', held);
    queue.park('next', record('next', 'receive', { ageCapped: false }));

    for (let pass = 0; pass <= RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();
    now += 60_000;
    await queue.flush();
    expect(held.lostAs).toBeUndefined();

    now += 1;
    for (let pass = 1; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();
    expect(held.lostAs).toBeUndefined();
    await queue.flush();
    expect(held.lostAs).toBe('failures');
    expect(log).toEqual(['lost held failures']);

    await queue.flush();
    expect(log).toEqual(['lost held failures', 'retry next']);
    expect(queue.size).toBe(0);
  });

  // A chat purge that ran to its end runs again once the rows of its session still kept are stored.
  it.each<[string, () => Promise<boolean>]>([
    ['the database refused', () => Promise.reject(down())],
    ['failed for a reason of its own', () => Promise.reject(new Error('invalid byte sequence'))],
    ['the database answered, with part of the record left for later', () => Promise.resolve(false)],
  ])('times the cancels of a record anew after a try that %s', async (_, between) => {
    const queue = new RecoveryQueue(options());
    let next: () => Promise<boolean> = () => Promise.reject(cancel());
    const held = record('held', 'session', { ageCapped: false, retry: () => next() });
    queue.park('held', held);

    await queue.flush();
    now += 2 * 60_000;
    next = between;
    await queue.flush();
    next = () => Promise.reject(cancel());
    for (let pass = 0; pass <= RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

    expect(held.lostAs).toBeUndefined();
    expect(queue.size).toBe(1);
  });

  // Counted afresh, a purge that fails for a reason of its own between runs that leave it kept would never be given up.
  it('goes on counting the failures of a record over a try that leaves it kept', async () => {
    const queue = new RecoveryQueue(options());
    const own = (): Promise<boolean> => Promise.reject(new Error('invalid byte sequence'));
    let next = own;
    const failing = record('failing', 'purge', { ageCapped: false, retry: () => next() });
    queue.park('failing', failing);

    for (let pass = 1; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();
    next = () => Promise.resolve(false);
    await queue.flush();
    next = own;
    await queue.flush();

    expect(log).toEqual(['lost failing failures']);
  });

  it('gives up on a record whose outbox step PostgreSQL keeps canceling for longer than its lane keeps one', async () => {
    const queue = new RecoveryQueue(options());
    const held = record('held', 'change', { ageCapped: false, prepare: () => Promise.reject(cancel()) });
    queue.park('held', held);

    await queue.flush();
    now += 60_001;
    // While failing, a pass tries the retries until one lands, then runs every outbox step: a session record lands first.
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) {
      queue.park(`ahead ${pass}`, record(`ahead ${pass}`, 'session'));
      await queue.flush();
    }

    expect(held.lostAs).toBe('failures');
    expect(log).toEqual(['retry ahead 0', 'retry ahead 1', 'retry ahead 2', 'lost held failures']);
  });

  // A kept session row write waits while a live write of its column is under way: a pass goes on past it, untried.
  it('goes on timing the cancels of a record over a pass that puts it off', async () => {
    const queue = new RecoveryQueue(options());
    let waiting = false;
    const held = record('held', 'session', {
      ageCapped: false,
      retry: () => Promise.reject(cancel()),
      waiting: () => waiting,
    });
    queue.park('held', held);
    queue.park('next', record('next', 'receive'));

    await queue.flush();
    waiting = true;
    await queue.flush();
    expect(log).toEqual(['retry next']);
    waiting = false;
    now += 60_001;
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

    expect(held.lostAs).toBe('failures');
  });

  // A change put off for its row runs no try, whose first step was its outbox step: while failing, no full pass runs one,
  // and a record refused behind it ends the pass.
  it.each([
    ['nothing behind it', false],
    ['a record refused behind it', true],
  ])('runs at its turn the outbox step of a record put off while failing, with %s', async (_, behind) => {
    const queue = new RecoveryQueue(options());
    let refused = true;
    queue.park('row', record('row', 'receive', { retry: () => Promise.reject(refused ? down() : deadlock()) }));
    queue.park(
      'change',
      record('change', 'change', {
        prepare: () => (log.push('outbox change'), Promise.resolve()),
        waiting: () => true,
      }),
    );
    if (behind) {
      queue.park('chat', record('chat', 'purge', { retry: () => (log.push('retry chat'), Promise.reject(down())) }));
    }
    await queue.flush();
    log.length = 0;
    refused = false;
    await queue.flush();

    expect(log).toEqual(behind ? ['outbox change', 'retry chat'] : ['outbox change']);
  });

  // Aborted so the transaction it ran against could go on, it says nothing of the record nor of the database.
  it('tries a write the database aborted on a deadlock again, counting nothing and holding nothing behind it', async () => {
    const queue = new RecoveryQueue(options());
    let aborted = RECOVERY_MAX_RECORD_FAILURES;
    const first = record('first', 'change', {
      retry: () => (aborted-- > 0 ? Promise.reject(deadlock()) : (log.push('retry first'), Promise.resolve(true))),
    });
    queue.park('first', first);
    queue.park('next', record('next'));

    await queue.flush();
    expect(log).toEqual(['retry next']);
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

    expect(log).toEqual(['retry next', 'retry first']);
    expect(queue.size).toBe(0);
  });

  it('gives up a write with no age limit aborted on every try once its lane keeps a record no longer', async () => {
    const queue = new RecoveryQueue(options());
    const aborted = record('aborted', 'purge', { ageCapped: false, retry: () => Promise.reject(deadlock()) });
    queue.park('chat', aborted);
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();
    expect(aborted.lostAs).toBeUndefined();
    now += 60_001;
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

    expect(aborted.lostAs).toBe('failures');
  });

  // Not an outage: the cancels of the others before it say as much of the database after it as they did.
  it('goes on timing the cancels of a write through a deadlock of another', async () => {
    const queue = new RecoveryQueue(options());
    queue.park('aborted', record('aborted', 'session', { ageCapped: false, retry: () => Promise.reject(deadlock()) }));
    const canceled = record('canceled', 'session', { ageCapped: false, retry: () => Promise.reject(cancel()) });
    queue.park('canceled', canceled);
    await queue.flush();
    now += 60_001;
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

    expect(canceled.lostAs).toBe('failures');
  });

  // A session row write the database refuses is kept again under its key, over the one kept before.
  it('goes on timing the cancels of a write kept again under its key', async () => {
    const queue = new RecoveryQueue(options());
    const canceled = { ageCapped: false, retry: () => Promise.reject(cancel()) };
    queue.park('status', record('first', 'session', canceled));
    await queue.flush();
    now += 30_000;
    const later = record('later', 'session', canceled);
    queue.park('status', later);
    now += 30_001;
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

    expect(later.lostAs).toBe('failures');
  });

  // Counted afresh, a write the database refuses more often than it is tried would never be given up.
  it.each<[string, () => Error, number]>([
    ['canceled for longer than its lane keeps one', cancel, 1],
    ['failed for a reason of its own', () => new Error('invalid byte sequence'), 0],
  ])('goes on counting the tries of a write kept again under its key, %s', async (_, error, before) => {
    const queue = new RecoveryQueue(options());
    const failing = { ageCapped: false, retry: () => Promise.reject(error()) };
    queue.park('status', record('first', 'session', failing));
    for (let pass = 0; pass < before; pass++) await queue.flush();
    now += 60_001;
    for (let pass = 1; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();
    queue.park('status', record('later', 'session', failing));
    await queue.flush();

    expect(log).toEqual(['lost later failures']);
  });

  // As a chat purge kept again after it ran: the tries of the one it replaces say nothing of the database now.
  it.each<[string, () => Error, number]>([
    ['canceled for longer than its lane keeps one', cancel, 1],
    ['failed for a reason of its own', () => new Error('invalid byte sequence'), 0],
  ])('counts the tries of a record kept afresh in place of another anew, %s', async (_, error, before) => {
    const queue = new RecoveryQueue(options());
    const failing = { ageCapped: false, retry: () => Promise.reject(error()) };
    queue.park('chat', record('first', 'purge', failing));
    for (let pass = 0; pass < before; pass++) await queue.flush();
    now += 60_001;
    for (let pass = 1; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();
    queue.park('chat', record('later', 'purge', failing), true);
    await queue.flush();

    expect(log).toEqual([]);
    expect(queue.size).toBe(1);
  });

  // A try under way when its record left the queue (its session removed, or it settled or was kept again under its key)
  // leaves nothing of it behind, so the record, kept again later, starts afresh.
  it.each([
    ['canceled', cancel, RECOVERY_MAX_RECORD_FAILURES],
    ['failed for a reason of its own', () => new Error('invalid byte sequence'), RECOVERY_MAX_RECORD_FAILURES - 1],
  ])('keeps nothing of a record that left the queue while its try was under way and %s', async (_, error, tries) => {
    const queue = new RecoveryQueue(options());
    let fail!: (failure: Error) => void;
    let retry = (): Promise<boolean> => new Promise<boolean>((_, reject) => (fail = reject));
    const gone = record('gone', 'change', { ageCapped: false, retry: () => retry() });
    queue.park('gone', gone);
    const pass = queue.flush();
    await Promise.resolve();
    queue.forget('s1');
    fail(error());
    await pass;

    now += 60_001;
    retry = () => Promise.reject(error());
    queue.park('gone', gone);
    for (let attempt = 0; attempt < tries; attempt++) await queue.flush();

    expect(gone.lostAs).toBeUndefined();
    expect(queue.size).toBe(1);
  });

  // A data import holds what it restores for as long as it runs: a try it cancels says nothing of its record.
  it('holds a record PostgreSQL cancels while a restore runs, however long the restore lasts', async () => {
    let restoring = false;
    const queue = new RecoveryQueue(options({ restoreRunning: () => Promise.resolve(restoring) }));
    const held = record('held', 'session', { ageCapped: false, retry: () => Promise.reject(cancel()) });
    queue.park('held', held);
    queue.park('next', record('next', 'receive', { ageCapped: false }));

    await queue.flush();
    restoring = true;
    now += 3 * 60_000;
    for (let pass = 0; pass <= RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();
    expect(held.lostAs).toBeUndefined();

    // Once the restore is over, the cancels are timed from the next one.
    restoring = false;
    await queue.flush();
    now += 60_000;
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();
    expect(held.lostAs).toBeUndefined();
    now += 1;
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();
    expect(log).toEqual(['lost held failures']);
  });

  it('holds a canceled record when it cannot tell whether a restore runs', async () => {
    const queue = new RecoveryQueue(options({ restoreRunning: () => Promise.reject(down()) }));
    const held = record('held', 'session', { ageCapped: false, retry: () => Promise.reject(cancel()) });
    queue.park('held', held);

    await queue.flush();
    now += 3 * 60_000;
    for (let pass = 0; pass <= RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

    expect(held.lostAs).toBeUndefined();
    expect(queue.size).toBe(1);
  });

  // A pass that ends where the database cannot answer, or where a restore may hold it, tries nothing behind: an outage
  // or an import between two cancels of a record says nothing of how long PostgreSQL has been canceling its tries.
  it.each<[string, (state: { cut: boolean }) => Partial<RecoveryQueueOptions>, () => Error]>([
    ['refuses one ahead of it', () => ({}), down],
    [
      'cancels one ahead of it while a restore runs',
      state => ({ restoreRunning: () => Promise.resolve(state.cut) }),
      cancel,
    ],
    [
      'cancels one ahead of it with no telling whether a restore runs',
      state => ({ restoreRunning: () => (state.cut ? Promise.reject(down()) : Promise.resolve(false)) }),
      cancel,
    ],
  ])('times anew the cancels of a record while the database %s', async (_, over, failure) => {
    const state = { cut: false };
    const queue = new RecoveryQueue(options(over(state)));
    const behind = record('behind', 'purge', { ageCapped: false, retry: () => Promise.reject(cancel()) });
    queue.park('behind', behind);
    await queue.flush();

    let ahead = (): Promise<boolean> => Promise.reject(failure());
    queue.park('ahead', record('ahead', 'session', { ageCapped: false, retry: () => ahead() }));
    state.cut = true;
    for (let minute = 0; minute < 3; minute++) {
      now += 60_000;
      await queue.flush();
    }
    state.cut = false;
    ahead = () => Promise.resolve(true);
    for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await queue.flush();

    expect(behind.lostAs).toBeUndefined();
    expect(queue.size).toBe(1);
  });

  // What has an age limit is given up at that age whatever holds it, as through an outage, while what has none is held.
  it('gives up a record with an age limit kept behind one PostgreSQL cancels at that age', async () => {
    const queue = new RecoveryQueue(options());
    const held = record('held', 'session', { ageCapped: false, retry: () => Promise.reject(cancel()) });
    queue.park('held', held);
    queue.park('content', record('content', 'receive'));

    await queue.flush();
    now += 60_001;
    await queue.flush();

    expect(log).toEqual(['lost content age']);
    expect(held.lostAs).toBeUndefined();
  });

  it('keeps a record whose retry is not finished for the next pass', async () => {
    const queue = new RecoveryQueue(options());
    let finished = false;
    queue.park('a', record('a', 'change', { retry: () => Promise.resolve(finished) }));

    await queue.flush();
    expect(queue.size).toBe(1);
    finished = true;
    await jest.advanceTimersByTimeAsync(1000);
    expect(queue.size).toBe(0);
  });

  it('gives up on the oldest of a full lane', () => {
    const queue = new RecoveryQueue(options());
    const first = record('first');
    queue.park('first', first);
    for (const name of ['b', 'c', 'd']) queue.park(name, record(name));

    expect(first.lostAs).toBe('count');
    expect(queue.size).toBe(3);
  });

  it('gives up on the oldest records, whatever their lane, once the shared byte budget is spent', () => {
    const queue = new RecoveryQueue(options());
    const old = record('old', 'dispatch', { bytes: 600 });
    queue.park('old', old);
    queue.park('new', record('new', 'change', { bytes: 600 }));

    expect(old.lostAs).toBe('bytes');
    expect(queue.get('change', 'new')).toBeDefined();
  });

  it('gives up at once a record larger than the whole byte budget, in any lane, and keeps every older record', () => {
    for (const lane of ['send', 'change', 'dispatch'] as const) {
      log = [];
      const queue = new RecoveryQueue(options({ maxBytes: 1000 }));
      for (const name of ['a', 'b']) queue.park(name, record(name, 'dispatch', { bytes: 400 }));
      queue.park('huge', record('huge', lane, { bytes: 1001 }));

      expect(log).toEqual(['lost huge bytes']);
      expect(queue.size).toBe(2);
      expect(queue.get(lane, 'huge')).toBeUndefined();
      // What it would have counted is not counted: a record that fits still fits.
      queue.park('c', record('c', 'send', { bytes: 200 }));
      expect(log).toEqual(['lost huge bytes']);
    }
  });

  it('gives up at once a record kept again under its key that grew past the whole byte budget', () => {
    const queue = new RecoveryQueue(options({ maxBytes: 1000 }));
    let size = 300;
    queue.park('b', record('b', 'dispatch', { bytes: 400 }));
    const growing = record('growing', 'change');
    growing.bytes = () => size;
    queue.park('growing', growing);
    size = 1200;
    queue.park('growing', growing);

    expect(log).toEqual(['lost growing bytes']);
    expect(queue.get('change', 'growing')).toBeUndefined();
    expect(queue.size).toBe(1);
    queue.park('c', record('c', 'send', { bytes: 600 }));
    expect(log).toEqual(['lost growing bytes']);
  });

  it('keeps the place of a record kept again under its key, and gives up on the first kept when its lane is full', () => {
    const queue = new RecoveryQueue(options());
    const [a, b, c] = ['a', 'b', 'c'].map(name => record(name));
    queue.park('a', a);
    queue.park('b', b);
    queue.park('c', c);
    queue.park('a', a);
    queue.park('d', record('d'));
    queue.park('e', record('e'));

    expect(log).toEqual(['lost a count', 'lost b count']);
    expect(queue.get('change', 'c')).toBe(c);
  });

  it('gives up the oldest expendable record first once a lane is full, keeping an older one that is not', () => {
    const queue = new RecoveryQueue(options());
    queue.park('revoke', record('revoke', 'change', { ageCapped: false }));
    queue.park('ack-1', record('ack-1', 'change', { expendable: true }));
    queue.park('ack-2', record('ack-2', 'change', { expendable: true }));
    queue.park('ack-3', record('ack-3', 'change', { expendable: true }));
    queue.park('edit', record('edit', 'change'));

    expect(log).toEqual(['lost ack-1 count', 'lost ack-2 count']);
    expect(queue.get('change', 'revoke')).toBeDefined();
  });

  it('never gives up a pinned record for count, however full its lane', () => {
    const queue = new RecoveryQueue(options());
    queue.park('clear', record('clear', 'change', { ageCapped: false, pinned: true }));
    for (const name of ['a', 'b', 'c', 'd']) queue.park(name, record(name, 'change'));

    expect(log).toEqual(['lost a count', 'lost b count']);
    expect(queue.get('change', 'clear')).toBeDefined();
  });

  it('gives up expendable records first once the byte budget is spent, an older record that is not staying', () => {
    const queue = new RecoveryQueue(options());
    queue.park('row', record('row', 'receive', { bytes: 400 }));
    queue.park('status-1', record('status-1', 'receive', { bytes: 400, expendable: true }));
    queue.park('status-2', record('status-2', 'receive', { bytes: 400, expendable: true }));

    expect(log).toEqual(['lost status-1 bytes']);
    expect(queue.get('receive', 'row')).toBeDefined();
  });

  it('never gives up a pinned record for bytes, though the age cap applies to it', () => {
    const queue = new RecoveryQueue(options());
    queue.park('clear', record('clear', 'receive', { bytes: 700, pinned: true }));
    queue.park('row', record('row', 'receive', { bytes: 400 }));

    expect(log).toEqual(['lost row bytes']);
    expect(queue.get('receive', 'clear')).toBeDefined();
  });

  it('gives up a history batch before the older records of other lanes once the byte budget is spent', () => {
    const queue = new RecoveryQueue(options());
    const released: Array<[string, RecoveryLoss | undefined]> = [];
    const batch = new KeptHistory(
      'history',
      's1',
      [{ id: 'H-1', chatId: '628111@c.us', body: 'x'.repeat(500) } as unknown as IncomingMessage],
      now++,
      { store: () => Promise.resolve(true), released: (kept, reason) => released.push([kept.key, reason]) },
    );
    queue.park('row', record('row', 'receive', { bytes: 300 }));
    queue.park('history', batch);
    queue.park('dispatch', record('dispatch', 'dispatch', { bytes: 300 }));

    expect(released).toEqual([['history', 'bytes']]);
    expect(log).toEqual([]);
    expect(queue.get('receive', 'row')).toBeDefined();
  });

  it('counts a record against the byte budget as it was last measured', async () => {
    const queue = new RecoveryQueue(options());
    let size = 600;
    const shrinking = record('shrinking', 'change', { bytes: 0, retry: () => ((size = 100), Promise.resolve(false)) });
    shrinking.bytes = () => size;
    queue.park('shrinking', shrinking);
    // A try that wrote part of it leaves it smaller.
    await queue.flush();
    queue.park('b', record('b', 'dispatch', { bytes: 600 }));
    expect(log).toEqual([]);

    // Grown again (another change kept in it), and measured again.
    size = 500;
    queue.remeasure('change', 'shrinking');

    expect(log).toEqual(['lost shrinking bytes']);
    expect(queue.size).toBe(1);
    queue.park('c', record('c', 'send', { bytes: 300 }));
    expect(log).toEqual(['lost shrinking bytes']);
  });

  it('never gives up a record the age cap does not apply to for bytes, and gives up the oldest of the others', () => {
    const queue = new RecoveryQueue(options({ maxBytes: 1000 }));
    const revoke = record('revoke', 'change', { bytes: 200, ageCapped: false });
    queue.park('revoke', revoke);
    for (const name of ['a', 'b', 'c']) queue.park(name, record(name, 'dispatch', { bytes: 400 }));

    expect(log).toEqual(['lost a bytes']);
    expect(queue.get('change', 'revoke')).toBe(revoke);
  });

  it('gives up a record for bytes once the age cap applies to it again, as it was last measured', () => {
    const queue = new RecoveryQueue(options({ maxBytes: 1000 }));
    let capped = false;
    const changing = record('changing', 'change', { bytes: 300 });
    changing.ageCapped = () => capped;
    queue.park('changing', changing);
    queue.park('a', record('a', 'dispatch', { bytes: 400 }));
    // An edit kept with the revoke: what the record holds is content again.
    capped = true;
    queue.remeasure('change', 'changing');
    queue.park('b', record('b', 'dispatch', { bytes: 400 }));

    expect(log).toEqual(['lost a bytes']);
  });

  it('gives up on a record past its age cap, and keeps one the cap does not apply to', async () => {
    const queue = new RecoveryQueue(options());
    const aged = record('aged', 'change', { retry: () => Promise.resolve(false) });
    const revoke = record('revoke', 'change', { ageCapped: false, retry: () => Promise.resolve(false) });
    queue.park('aged', aged);
    queue.park('revoke', revoke);
    now += 60_001;

    await queue.flush();

    expect(aged.lostAs).toBe('age');
    expect(revoke.lostAs).toBeUndefined();
    expect(queue.get('change', 'revoke')).toBe(revoke);
  });

  it("drops a removed session's records without counting them lost, and a settled one", () => {
    const queue = new RecoveryQueue(options());
    const other = record('other');
    queue.park('a', record('a'));
    queue.park('other', other);
    queue.park('b', record('b'));

    queue.forget('s1');
    expect(queue.size).toBe(1);
    queue.settle('change', 'other');

    expect(queue.size).toBe(0);
    expect(log).toEqual([]);
  });

  it('settles under a key the record named, not one kept in its place since', () => {
    const queue = new RecoveryQueue(options());
    const older = record('older', 'change');
    const newer = record('newer', 'change');
    queue.park('k', older);
    queue.park('k', newer);

    queue.settle('change', 'k', older);
    expect(queue.get('change', 'k')).toBe(newer);
    queue.settle('change', 'k', newer);
    expect(queue.get('change', 'k')).toBeUndefined();
  });

  it('makes one bounded pass at shutdown, logs what is left as lost, and keeps nothing after it', async () => {
    const queue = new RecoveryQueue(options());
    const kept = record('kept', 'change', { retry: () => Promise.reject(down()) });
    queue.park('a', record('a'));
    queue.park('kept', kept);

    await queue.drain(1000);
    const late = record('late');
    queue.park('late', late);

    expect(log).toEqual(['retry a', 'lost kept shutdown', 'lost late shutdown']);
    expect(queue.size).toBe(0);
  });

  it("drains only the lanes it is given, after every lane's outbox steps, and keeps the others going", async () => {
    const queue = new RecoveryQueue(options());
    const prepare = (name: string) => () => (log.push(`prepare ${name}`), Promise.resolve());
    queue.park(
      'c',
      record('c', 'change', { prepare: prepare('c'), retry: () => (log.push('retry c'), Promise.resolve(false)) }),
    );
    queue.park('d', record('d', 'dispatch', { retry: () => Promise.reject(down()) }));

    await queue.drain(1000, ['dispatch']);
    queue.park('late', record('late', 'dispatch'));

    expect(log).toEqual(['prepare c', 'lost d shutdown', 'lost late shutdown']);
    expect(queue.get('change', 'c')).toBeDefined();
    log.length = 0;
    // The database failed the dispatch: the next pass comes after twice the first delay, and tries the change.
    await jest.advanceTimersByTimeAsync(2000);
    expect(log).toEqual(['retry c']);
  });

  it('gives up on the first kept, across lanes, of records kept in the same millisecond', () => {
    const queue = new RecoveryQueue(options());
    const at = now;
    const first = record('first', 'dispatch', { bytes: 400 });
    const second = record('second', 'change', { bytes: 400 });
    Object.assign(first, { since: at });
    Object.assign(second, { since: at });
    queue.park('first', first);
    queue.park('second', second);
    queue.park('third', record('third', 'send', { bytes: 400 }));

    expect(log).toEqual(['lost first bytes']);
  });

  // A try the budget cut short may still land: its record is given up, and its loss logged only once it ends without.
  it.each([
    ['answers that it did not land', (end: Ending) => end.resolve(false)],
    ['fails', (end: Ending) => end.reject(down())],
  ])(
    'ends the shutdown pass at its budget, and logs the loss of a record whose try then %s',
    async (_label, finish) => {
      const queue = new RecoveryQueue(options());
      const end = ending();
      const hung = record('hung', 'change', { retry: () => end.promise });
      queue.park('hung', hung);

      const drained = queue.drain(1000);
      await jest.advanceTimersByTimeAsync(1000);
      await drained;
      expect(queue.size).toBe(0);
      expect(hung.lostAs).toBeUndefined();

      finish(end);
      await jest.advanceTimersByTimeAsync(0);
      expect(hung.lostAs).toBe('shutdown');
    },
  );

  it('logs nothing lost for a record whose try lands after the shutdown pass ended', async () => {
    const queue = new RecoveryQueue(options());
    const end = ending();
    const dropped = jest.fn();
    const late = Object.assign(record('late', 'change', { retry: () => end.promise }), { dropped });
    queue.park('late', late);
    const once = jest.spyOn(process, 'once');
    const removed = jest.spyOn(process, 'removeListener');

    const drained = queue.drain(1000);
    await jest.advanceTimersByTimeAsync(1000);
    await drained;
    end.resolve(true);
    await jest.advanceTimersByTimeAsync(0);

    expect(late.lostAs).toBeUndefined();
    expect(dropped).toHaveBeenCalledTimes(1);
    // Nothing is left to judge at the exit.
    const [, atExit] = once.mock.calls.find(([event]) => event === 'exit')!;
    expect(removed).toHaveBeenCalledWith('exit', atExit);
  });

  // As on a database that answers nothing until the force-exit: whether the write landed is never known.
  it('logs as lost at the exit a record whose try has not ended by then', async () => {
    const queue = new RecoveryQueue(options());
    const hung = record('hung', 'change', { retry: () => new Promise<boolean>(() => undefined) });
    queue.park('hung', hung);
    const once = jest.spyOn(process, 'once').mockImplementation(() => process);

    const drained = queue.drain(1000);
    await jest.advanceTimersByTimeAsync(1000);
    await drained;
    expect(hung.lostAs).toBeUndefined();

    const [, atExit] = once.mock.calls.find(([event]) => event === 'exit')!;
    (atExit as () => void)();
    expect(hung.lostAs).toBe('shutdown');
  });

  // The projector's lanes and the webhook dispatches share one queue and get a shutdown pass each: on a database that
  // answers nothing, both passes can leave a try under way, and the end of one must not take the exit from the other.
  it('logs as lost at the exit the record whose try is still open, of two shutdown passes', async () => {
    const queue = new RecoveryQueue(options());
    const first = ending();
    const change = record('change', 'change', { retry: () => first.promise });
    const dispatch = record('dispatch', 'dispatch', { retry: () => new Promise<boolean>(() => undefined) });
    queue.park('change', change);
    queue.park('dispatch', dispatch);
    const once = jest.spyOn(process, 'once').mockImplementation(() => process);
    const removed = jest.spyOn(process, 'removeListener');

    for (const lane of ['change', 'dispatch'] as const) {
      const drained = queue.drain(1000, [lane]);
      await jest.advanceTimersByTimeAsync(1000);
      await drained;
    }
    first.resolve(false);
    await jest.advanceTimersByTimeAsync(0);
    expect(change.lostAs).toBe('shutdown');
    expect(dispatch.lostAs).toBeUndefined();

    const exits = once.mock.calls.filter(([event]) => event === 'exit');
    expect(exits).toHaveLength(1);
    const atExit = exits[0][1] as () => void;
    expect(removed).not.toHaveBeenCalledWith('exit', atExit);
    atExit();
    expect(dispatch.lostAs).toBe('shutdown');
  });

  // An owner may keep a later change in the record a pass is trying, as the projector merges one into a kept change:
  // given up meanwhile and kept again, it is the queue's again, and the end of the old try judges it no more.
  it.each([
    ['answers that it did not land', (end: Ending) => end.resolve(false)],
    ['fails', (end: Ending) => end.reject(down())],
  ])('keeps a record kept again while its given-up try runs, when that try then %s', async (_label, finish) => {
    const queue = new RecoveryQueue(options());
    const end = ending();
    const dropped = jest.fn();
    const tried = Object.assign(record('tried', 'change', { retry: () => end.promise }), { dropped });
    queue.park('tried', tried);
    const pass = queue.flush();
    await jest.advanceTimersByTimeAsync(0);

    for (const name of ['a', 'b', 'c']) queue.park(name, record(name, 'change'));
    expect(queue.get('change', 'tried')).toBeUndefined();
    queue.park('tried', tried);

    finish(end);
    await pass;
    await jest.advanceTimersByTimeAsync(0);
    expect(tried.lostAs).toBeUndefined();
    expect(dropped).not.toHaveBeenCalled();
    expect(queue.get('change', 'tried')).toBe(tried);
  });

  it('logs a record kept again after the shutdown pass gave it up mid-try as lost once', async () => {
    const queue = new RecoveryQueue(options());
    const end = ending();
    const hung = record('hung', 'change', { retry: () => end.promise });
    queue.park('hung', hung);
    const drained = queue.drain(1000);
    await jest.advanceTimersByTimeAsync(1000);
    await drained;

    queue.park('hung', hung);
    end.resolve(false);
    await jest.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['lost hung shutdown']);
  });

  // An owner that lands what it keeps before it lets go of a claim tries it outside a pass (SessionRows.landKept).
  it.each([
    ['lands', true, undefined, 1],
    ['does not land', false, 'count', 0],
  ] as const)(
    'judges a record given up while its owner tries it outside a pass once that try %s',
    async (_label, landed, lostAs, droppedCalls) => {
      const queue = new RecoveryQueue(options());
      const end = ending();
      const dropped = jest.fn();
      const tried = Object.assign(record('tried', 'change', { retry: () => end.promise }), { dropped });
      queue.park('tried', tried);
      const attempt = queue.attempt(tried);

      for (const name of ['a', 'b', 'c']) queue.park(name, record(name, 'change'));
      expect(queue.get('change', 'tried')).toBeUndefined();
      expect(tried.lostAs).toBeUndefined();

      end.resolve(landed);
      await expect(attempt).resolves.toBe(landed);
      await jest.advanceTimersByTimeAsync(0);
      expect(tried.lostAs).toBe(lostAs);
      expect(dropped).toHaveBeenCalledTimes(droppedCalls);
    },
  );

  it('lets a try asked for while one of the record is under way take that try, so it is written once', async () => {
    const queue = new RecoveryQueue(options());
    const end = ending();
    let tries = 0;
    const kept = record('kept', 'change', { retry: () => (tries++, end.promise) });
    queue.park('kept', kept);
    const pass = queue.flush();
    await jest.advanceTimersByTimeAsync(0);

    const asked = queue.attempt(kept);
    end.resolve(true);
    await expect(asked).resolves.toBe(true);
    await pass;
    expect(tries).toBe(1);
    expect(queue.get('change', 'kept')).toBeUndefined();
  });

  it('logs a record given up again during the same try for the later reason', async () => {
    const queue = new RecoveryQueue(options());
    const end = ending();
    const tried = record('tried', 'change', { bytes: 100, retry: () => end.promise });
    queue.park('tried', tried);
    const pass = queue.flush();
    await jest.advanceTimersByTimeAsync(0);

    // Given up for the count cap, kept again, then given up for the byte budget, all during one try.
    for (const name of ['a', 'b', 'c']) queue.park(name, record(name, 'change'));
    queue.park('tried', tried);
    queue.park('big', record('big', 'change', { bytes: 950 }));
    expect(queue.get('change', 'tried')).toBeUndefined();

    end.resolve(false);
    await pass;
    await jest.advanceTimersByTimeAsync(0);
    expect(tried.lostAs).toBe('bytes');
  });

  // The oldest is tried first and given up first: a record kept meanwhile can push out the one being tried.
  it.each([
    ['lands', (end: Ending) => end.resolve(true), undefined, 1],
    ['fails', (end: Ending) => end.reject(down()), 'bytes', 0],
  ] as const)(
    'gives up for the byte budget a record whose try is under way, and judges it once that try %s',
    async (_label, finish, lostAs, droppedCalls) => {
      const queue = new RecoveryQueue(options());
      const end = ending();
      const dropped = jest.fn();
      const tried = Object.assign(record('tried', 'change', { bytes: 600, retry: () => end.promise }), { dropped });
      queue.park('tried', tried);
      const pass = queue.flush();
      await jest.advanceTimersByTimeAsync(0);

      queue.park('newer', record('newer', 'change', { bytes: 600 }));
      expect(queue.get('change', 'tried')).toBeUndefined();
      expect(tried.lostAs).toBeUndefined();

      finish(end);
      await pass;
      await jest.advanceTimersByTimeAsync(0);
      expect(tried.lostAs).toBe(lostAs);
      expect(dropped).toHaveBeenCalledTimes(droppedCalls);
    },
  );

  it.each([
    ['a dropped connection', down(), true],
    ['SQLite busy', Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }), true],
    ['a disk I/O error', Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_WRITE' }), true],
    ['a full disk', { driverError: { code: 'SQLITE_FULL' } }, true],
    // The code decides: none of these carries a message the connection test would match.
    ['a read-only PostgreSQL', { driverError: { code: '25006' } }, true],
    ['a full PostgreSQL disk', { driverError: { code: '53100' } }, true],
    ['PostgreSQL out of memory', { driverError: { code: '53200' } }, true],
    ['a PostgreSQL I/O error', { driverError: { code: '58030' } }, true],
    ...['08000', '08001', '08003', '08004', '08006'].map((code): [string, unknown, boolean] => [
      `a PostgreSQL connection exception ${code}`,
      { driverError: { code } },
      true,
    ]),
    ['a PostgreSQL protocol violation', { driverError: { code: '08P01' } }, false],
    // As SQLite's busy timeout ends a wait for a lock: one a data import holds, say.
    ['a PostgreSQL statement canceled on its time limit', { driverError: { code: '57014' } }, true],
    ['a PostgreSQL transaction aborted on a deadlock', { driverError: { code: '40P01' } }, true],
    ['a refused value', Object.assign(new Error('invalid byte sequence'), { code: '22021' }), false],
    ['a SQLite reader thread a shutdown closed', new ReaderUnavailableError('closed'), true],
    ['nothing', null, false],
  ])('reads %s as the database being away: %s', (_label, error, expected) => {
    expect(isDatabaseUnavailable(error)).toBe(expected);
  });

  it('keeps a record with a per-record maxAgeMs past the lane bound, evicting it past its own bound and within the byte budget', async () => {
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const queue = new RecoveryQueue(options({ maxBytes: 1000 }));
    const kept = record('kept', 'receive', { bytes: 800, maxAgeMs: sevenDaysMs, retry: () => Promise.resolve(false) });
    const kept2 = record('kept2', 'receive', {
      bytes: 800,
      maxAgeMs: sevenDaysMs,
      retry: () => Promise.resolve(false),
    });
    const oversized = record('oversized', 'receive', {
      bytes: 5000,
      maxAgeMs: sevenDaysMs,
      retry: () => Promise.resolve(false),
    });
    const dispatch = record('webhookEvent', 'dispatch', { bytes: 500, retry: () => Promise.resolve(false) });

    queue.park('kept', kept);
    queue.park('kept2', kept2);
    queue.park('oversized', oversized);
    queue.park('webhookEvent', dispatch);

    expect(oversized.lostAs).toBe('bytes');
    expect(kept.lostAs).toBe('bytes');
    expect(kept2.lostAs).toBe('bytes');
    expect(dispatch.lostAs).toBeUndefined();

    // A record with maxAgeMs survives past the lane's 60s age bound and is evicted past its own 7-day bound.
    const longKept = record('longKept', 'receive', {
      bytes: 100,
      maxAgeMs: sevenDaysMs,
      retry: () => Promise.resolve(false),
    });
    queue.park('longKept', longKept);
    now += 2 * 60 * 60 * 1000;
    await queue.flush();
    expect(longKept.lostAs).toBeUndefined();
    expect(dispatch.lostAs).toBe('age');

    now += sevenDaysMs;
    await queue.flush();
    expect(longKept.lostAs).toBe('age');
  });
});

describe('RecoveryQueue with a journal', () => {
  let dir: string;
  let journal: RecoveryJournal;
  let log: string[];
  let now: number;
  const options = (over: Partial<RecoveryQueueOptions> = {}): RecoveryQueueOptions => ({
    maxBytes: 1000,
    maxRecords: { session: 10, send: 10, receive: 10, history: 10, change: 3, purge: 10, dispatch: 10, spelling: 10 },
    maxAgeMs: {
      session: 60_000,
      send: 60_000,
      receive: 60_000,
      history: 60_000,
      change: 60_000,
      purge: 60_000,
      dispatch: 60_000,
      spelling: 60_000,
    },
    baseDelayMs: 1000,
    capDelayMs: 8000,
    now: () => now,
    journal,
    ...over,
  });
  type Kept = RecoveryRecord & { name: string; held: string; lostAs?: RecoveryLoss };
  const kept = (name: string, lane: RecoveryLane = 'change', over: Partial<Kept> = {}): Kept => {
    const r: Kept = {
      name,
      held: name,
      lane,
      sessionId: 's1',
      since: now++,
      bytes: () => 1,
      ageCapped: () => true,
      retry: () => (log.push(`retry ${name}`), Promise.resolve(true)),
      lost: reason => {
        r.lostAs = reason;
        log.push(`lost ${name} ${reason}`);
      },
      ...over,
    };
    return r;
  };
  // Records held as `name` plus what they hold; one named `local…` is never journaled.
  const codec = (lane: RecoveryLane): RecoveryCodec => ({
    encode: record => {
      const r = record as Kept;
      return r.name.startsWith('local') ? undefined : { name: r.name, held: r.held, since: r.since };
    },
    decode: (_key, value) => {
      const v = value as { name: string; held: string; since: number };
      return v.name === 'refused' ? undefined : kept(v.name, lane, { held: v.held, since: v.since });
    },
  });
  const journaled = (): unknown[] =>
    readFileSync(journal.path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as unknown);
  /** The process stops without its shutdown pass: what the file holds is all the next one finds. */
  const restart = (): RecoveryJournal => {
    journal.close();
    return (journal = new RecoveryJournal(journal.path));
  };

  beforeEach(() => {
    jest.useFakeTimers();
    dir = mkdtempSync(join(tmpdir(), 'recovery-queue-journal-'));
    journal = new RecoveryJournal(join(dir, 'journal.jsonl'));
    log = [];
    now = 1_000_000;
    jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    journal.close();
    jest.useRealTimers();
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  // A newer pairing of a chat spelling goes on with the tries of the one kept for its id; past the shutdown pass of its
  // lane, what that pass left is the next start's.
  it('keeps a record in place of the one kept under its key, and none in a lane whose shutdown pass ran', async () => {
    const queue = new RecoveryQueue(options());
    queue.register('spelling', codec('spelling'));
    const refused = { retry: () => Promise.reject(down()) };
    expect(queue.replace('k', kept('none', 'spelling'))).toBe(false);
    expect(queue.size).toBe(0);
    queue.park('k', kept('first', 'spelling', refused));
    const second = kept('second', 'spelling', refused);
    expect(queue.replace('k', second)).toBe(true);
    expect(queue.get('spelling', 'k')).toBe(second);

    await queue.drain(0, ['spelling']);
    expect(queue.replace('k', kept('third', 'spelling'))).toBe(false);
    expect(queue.get('spelling', 'k')).toBe(second);
  });

  it('journals each record kept and what it holds as it changes, and forgets it once it settles', async () => {
    const queue = new RecoveryQueue(options());
    queue.register('change', codec('change'));
    const a = kept('a', 'change', { retry: () => Promise.resolve(false) });
    queue.park('a', a);
    a.held = 'a edited';
    queue.remeasure('change', 'a');
    queue.park('local', kept('local'));

    expect(journaled()).toEqual([
      { l: 'change', k: 'a', v: { name: 'a', held: 'a', since: 1_000_000 } },
      { l: 'change', k: 'a', v: { name: 'a', held: 'a edited', since: 1_000_000 } },
    ]);
    a.held = 'a written in part';
    await queue.flush();
    expect(restart().take('change')).toEqual([['a', { name: 'a', held: 'a written in part', since: 1_000_000 }]]);
  });

  it('journals no record larger than the whole byte budget, and forgets one that grew past it', () => {
    const queue = new RecoveryQueue(options({ maxBytes: 1000 }));
    queue.register('change', codec('change'));
    let size = 1;
    const growing = kept('growing', 'change', { bytes: () => size });
    queue.park('growing', growing);
    queue.park('huge', kept('huge', 'change', { bytes: () => 1001 }));
    size = 1001;
    queue.park('growing', growing);

    expect(log).toEqual(['lost huge bytes', 'lost growing bytes']);
    expect(restart().take('change')).toEqual([]);
  });

  it('restores what the last process kept, as it was, under every bound, before any pass', async () => {
    // Kept while the database was away, which it still is when the process stops.
    const first = new RecoveryQueue(options());
    first.register('change', codec('change'));
    first.register('dispatch', codec('dispatch'));
    const away = { retry: () => Promise.reject(down()) };
    for (const name of ['a', 'b', 'refused']) first.park(name, kept(name, 'change', away));
    first.park('d', kept('d', 'dispatch', away));
    restart();

    const queue = new RecoveryQueue(
      options({
        maxRecords: {
          session: 10,
          send: 10,
          receive: 10,
          history: 10,
          change: 1,
          purge: 10,
          dispatch: 10,
          spelling: 10,
        },
      }),
    );
    queue.register('dispatch', codec('dispatch'));
    await queue.flush();
    await jest.advanceTimersByTimeAsync(5000);
    expect(log).toEqual([]);

    queue.register('change', codec('change'));
    // The lane's count cap gives up the oldest; the entry its owner refused is let go.
    expect(log).toEqual(['lost a count']);
    expect((queue.get('change', 'b') as Kept).since).toBe(1_000_001);
    // Nothing restored is tried before the application is up.
    await queue.flush();
    await jest.advanceTimersByTimeAsync(5000);
    expect(log).toEqual(['lost a count']);
    queue.ready();
    await queue.flush();

    expect(log).toEqual(['lost a count', 'retry b', 'retry d']);
    expect(existsSync(journal.path) && readFileSync(journal.path, 'utf8')).toBe('');
  });

  it('gives up, once the application started, what the journal kept in a lane no owner took', async () => {
    const first = new RecoveryQueue(options());
    first.register('send', codec('send'));
    first.register('change', codec('change'));
    first.park('s', kept('s', 'send', { retry: () => Promise.reject(down()) }));
    first.park('c', kept('c', 'change', { retry: () => Promise.reject(down()) }));
    restart();

    const queue = new RecoveryQueue(options());
    queue.register('change', codec('change'));
    queue.ready();
    await queue.flush();

    expect(log).toEqual(['retry c']);
    expect(readFileSync(journal.path, 'utf8')).toBe('');
  });

  it.each([
    ['its lane is full', (queue: RecoveryQueue) => ['x', 'y', 'z'].forEach(name => queue.park(name, kept(name)))],
    [
      'it kept failing',
      async (queue: RecoveryQueue) => {
        for (let i = 0; i < RECOVERY_MAX_RECORD_FAILURES; i++) await queue.flush();
      },
    ],
    ['its session was removed', (queue: RecoveryQueue) => queue.forget('s1')],
    [
      'it is past its age',
      async (queue: RecoveryQueue) => {
        now += 120_000;
        await queue.flush();
      },
    ],
  ] as const)('forgets a record once %s', async (_label, cause) => {
    const queue = new RecoveryQueue(options());
    queue.register('change', codec('change'));
    queue.park('a', kept('a', 'change', { retry: () => Promise.reject(new Error('refused')) }));

    await cause(queue);

    expect(
      restart()
        .take('change')
        .map(([key]) => key),
    ).not.toContain('a');
  });

  it('keeps for the next start what the shutdown pass leaves, and what is kept after it', async () => {
    const queue = new RecoveryQueue(options());
    queue.register('change', codec('change'));
    queue.park('a', kept('a', 'change', { retry: () => Promise.reject(down()) }));
    queue.park('local', kept('local', 'change', { retry: () => Promise.reject(down()) }));

    await queue.drain(1000);
    queue.park('late', kept('late'));

    expect(log).toEqual(['lost local shutdown']);
    expect(
      restart()
        .take('change')
        .map(([key]) => key),
    ).toEqual(['a', 'late']);
  });

  /** Runs `rewrite` with a growing count until the journal file is written again with only what is kept. */
  const compactedBy = (rewrite: (i: number) => void): void => {
    let size = statSync(journal.path).size;
    for (let i = 0; i < 100; i++) {
      rewrite(i);
      const now = statSync(journal.path).size;
      if (now < size) return;
      size = now;
    }
    throw new Error('the journal file was never written again');
  };
  /** 60 kB that differ for each `i`. */
  const large = (i: number): string => String(i).padStart(6, '0').repeat(10_000);

  it('keeps what the shutdown pass left for the next start through a later compaction of the file', async () => {
    const queue = new RecoveryQueue(options());
    queue.register('change', codec('change'));
    queue.register('dispatch', codec('dispatch'));
    queue.park('a', kept('a', 'change', { retry: () => Promise.reject(down()) }));
    await queue.drain(1000, ['change']);
    // Teardown goes on: an event of a lane still running is kept and rewritten until the file is written again.
    const event = kept('event', 'dispatch', { retry: () => Promise.reject(down()) });
    queue.park('event', event);
    compactedBy(i => {
      event.held = large(i);
      queue.remeasure('dispatch', 'event');
    });

    expect(
      restart()
        .take('change')
        .map(([key]) => key),
    ).toEqual(['a']);
  });

  it('keeps what is kept in a lane after its shutdown pass through a compaction, one its own write starts included', async () => {
    const queue = new RecoveryQueue(options());
    queue.register('change', codec('change'));
    await queue.drain(1000, ['change']);
    queue.park('late', kept('late'));
    // More of the lane is kept after its pass, each write appending to the file, until one of them compacts it.
    const churn = kept('churn');
    let last = '';
    compactedBy(i => {
      churn.held = last = large(i);
      queue.park('churn', churn);
    });

    const restored = new Map(restart().take('change'));
    expect([...restored.keys()]).toEqual(['late', 'churn']);
    expect((restored.get('churn') as { held: string }).held).toBe(last);
  });

  it('tries nothing a shutdown pass left, nor gives it up for a bound or the age cap of the lanes still running', async () => {
    const queue = new RecoveryQueue(options({ maxBytes: 3 }));
    queue.register('change', codec('change'));
    queue.register('dispatch', codec('dispatch'));
    const a = kept('a', 'change', { retry: () => (log.push('retry a'), Promise.reject(down())) });
    queue.park('a', a);
    await queue.drain(1000, ['change']);
    // More of the lane is kept after its pass than its count cap allows.
    for (const name of ['b', 'c', 'd']) queue.park(name, kept(name));
    // Events kept during teardown fill the byte budget the lanes share: none is given up for what the pass left.
    for (const name of ['e1', 'e2', 'e3']) {
      queue.park(name, kept(name, 'dispatch', { retry: () => Promise.resolve(false) }));
    }
    await queue.flush();
    // What the pass left changes, and is measured again, with its lane over the count cap and the budget spent.
    a.held = 'a changed';
    queue.remeasure('change', 'a');
    // A second shutdown pass of the lane tries nothing again.
    await queue.drain(1000, ['change']);
    expect(log).toEqual(['retry a']);
    // Long past the age cap, a pass gives up the events, and keeps what the shutdown pass left.
    now += 120_000;
    await queue.flush();

    expect(log).toEqual(['retry a', 'lost e1 age', 'lost e2 age', 'lost e3 age']);
    expect(['a', 'b', 'c', 'd'].map(key => journal.has('change', key))).toEqual([true, true, true, true]);
    expect(new Map(restart().take('change')).get('a')).toEqual({ name: 'a', held: 'a changed', since: a.since });
  });

  // A pass under way when the budget of the shutdown pass ends goes on, and the shutdown pass waits behind it: what either
  // tried after the budget would count the database closing under it against what the journal keeps for the next start.
  it('tries nothing of a lane once its shutdown pass is over, in a pass still under way included', async () => {
    const queue = new RecoveryQueue(options());
    queue.register('session', codec('session'));
    queue.register('change', codec('change'));
    let release!: () => void;
    let first = true;
    const hung = (): Promise<boolean> =>
      first
        ? ((first = false), new Promise<boolean>(resolve => (release = () => resolve(false))))
        : Promise.resolve(false);
    queue.park('hung', kept('hung', 'session', { retry: hung }));
    const closed = (): Promise<never> => Promise.reject(new Error('Driver not Connected'));
    const change = kept('change', 'change', { prepare: closed, retry: closed });
    queue.park('change', change);

    const running = queue.flush();
    const drained = queue.drain(20, ['session', 'change']);
    await jest.advanceTimersByTimeAsync(20);
    await drained;
    release();
    await running;
    for (let turn = 0; turn < 100; turn++) await Promise.resolve();

    expect(change.lostAs).toBeUndefined();
    expect(journal.has('change', 'change')).toBe(true);
  });

  it('loses what is kept after the shutdown pass when the journal cannot take it', async () => {
    const queue = new RecoveryQueue(options());
    queue.register('change', codec('change'));
    await queue.drain(1000);

    queue.park('local', kept('local'));

    expect(log).toEqual(['lost local shutdown']);
  });

  it('caps the shutdown drain timer at MAX_TIMER_MS so a huge budget does not overflow to 1 ms', async () => {
    const queue = new RecoveryQueue(options());
    let release!: () => void;
    const pending = new Promise<boolean>(resolve => (release = () => resolve(true)));
    queue.park(
      'dispatch-1',
      kept('dispatch-1', 'dispatch', {
        retry: () => pending,
      }),
    );

    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    try {
      const drained = queue.drain(2_147_483_648, ['dispatch']);
      await Promise.resolve();
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2_147_483_647);

      // Must still wait past 1 ms (timer did not overflow).
      await jest.advanceTimersByTimeAsync(100);
      expect(queue.isDrained('dispatch')).toBe(false);

      release();
      await drained;
      expect(queue.isDrained('dispatch')).toBe(true);
      expect(log).toEqual([]);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});
