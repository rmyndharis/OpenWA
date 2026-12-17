import { ReaderUnavailableError } from '../../database/sqlite-reader';
import { MAX_TIMER_MS } from '../services/shutdown-budget';
import { isCanceledStatement, isDeadlock, isTransientDbError } from './db-errors';
import type { RecoveryJournal } from './recovery-journal';

/**
 * Work the database refused, kept in memory until it answers again, in the order it is retried: a session row's
 * status, phone binding or stop record first (they decide whether the session may run, which auto-start and a
 * takeover read, and nothing else waits on them), then a send's own row, then a received message's row and an engine
 * message whose stored target could not be read, then the rows of history messages (each must exist or be read
 * before changes are judged against it), then message changes, then the purges of cleared chats, then webhook
 * dispatches, and last the chat spellings of send pacing, which no other record waits for.
 */
export type RecoveryLane = 'session' | 'send' | 'receive' | 'history' | 'change' | 'purge' | 'dispatch' | 'spelling';
const LANES: RecoveryLane[] = ['session', 'send', 'receive', 'history', 'change', 'purge', 'dispatch', 'spelling'];

/** The key a send's SENT write is kept under in the `send` lane, by the message id it writes. */
export const sendRerunKey = (sessionId: string, waMessageId: string): string => `${sessionId}:${waMessageId}`;

/** The key a received message's row is kept under in the `receive` lane, by its message id. */
export const receivedRowKey = (sessionId: string, waMessageId: string): string => `${sessionId}:${waMessageId}`;

/** Why a record was given up on: its lane is full, it is too old, the byte budget is spent, it kept failing, or the process stopped. */
export type RecoveryLoss = 'count' | 'age' | 'bytes' | 'failures' | 'shutdown';

export interface RecoveryRecord {
  readonly lane: RecoveryLane;
  readonly sessionId: string;
  /** When the record was first kept, in ms; the oldest go first when a bound is reached. */
  readonly since: number;
  /** The serialized size of what the record holds, counted against the byte budget every lane shares. Cheap: kept, not computed. */
  bytes(): number;
  /** Whether the lane's age cap applies; a record holding only a revoke is kept until the count cap. */
  ageCapped(): boolean;
  /** Per-record age bound in ms; when absent, the lane's `maxAgeMs` applies. */
  maxAgeMs?(): number | undefined;
  /**
   * Whether it goes first once its lane is full or the byte budget is spent (a status ack, a received status with its
   * media), ahead of older records that matter more.
   */
  expendable?(): boolean;
  /** Never given up for count or bytes (one per session at most, the clear of an unlinked account), only for failures. */
  pinned?(): boolean;
  /** A step that must run for every record before any record's retry (the outbox steps of message changes). */
  prepare?(): Promise<void>;
  /**
   * Whether its retry inserts rows of `messages` (a received row, a history batch, a bulk item): a chat purge that ran
   * while it was kept runs again once it is stored (see SessionService.purgeStoredChat).
   */
  insertsMessages?(): boolean;
  /**
   * Whether a try now would ask the database nothing, as one waiting for a live write of the same column, or nothing it
   * could take yet, as a change of a message whose row is kept to be written: a pass goes on past it untried, and its
   * cancels are timed on, where a try that resolves false times them anew. A record kept with no age limit that puts a
   * try off on PostgreSQL says so here: put off between its cancels otherwise, it would never be given up. Its outbox
   * step (`prepare`) still runs, while failing at its turn too.
   */
  waiting?(): boolean;
  /**
   * One more try: resolves true once nothing is left of the record, and throws when the database fails, never resolving
   * false for a statement it refused (a pass while failing goes on past a record that does not settle).
   */
  retry(): Promise<boolean>;
  /** The record was given up on: it logs what is lost. */
  lost(reason: RecoveryLoss): void;
  /** The record left the queue with nothing lost: settled, or forgotten with its session. */
  dropped?(): void;
}

/** How a lane's records are kept in the journal across a restart, by the lane's owner. */
export interface RecoveryCodec {
  /** What the journal keeps of a record; undefined for one that must not outlive the process. */
  encode(record: RecoveryRecord): unknown;
  /** The record a journaled entry restores, with its owner's own bookkeeping; undefined to let it go. */
  decode(key: string, value: unknown): RecoveryRecord | undefined;
}

export interface RecoveryQueueOptions {
  /** Shared by every lane, on the serialized data the records hold. */
  maxBytes: number;
  maxRecords: Record<RecoveryLane, number>;
  maxAgeMs: Record<RecoveryLane, number>;
  /** First retry delay, and the longest while the database keeps failing. */
  baseDelayMs: number;
  capDelayMs: number;
  now?: () => number;
  /** Where what is kept outlives the process (see RecoveryJournal); without it, a restart loses it. */
  journal?: RecoveryJournal;
  /** Whether a restore of the database runs now (PostgreSQL), whose locks a canceled try may have waited for. */
  restoreRunning?: () => Promise<boolean>;
}

/**
 * A record that failed this many times for a reason of its own (not the database being away) is given up on. A pass
 * counts it once, however many of its steps fail: its outbox step and the try that runs it again fail alike.
 */
export const RECOVERY_MAX_RECORD_FAILURES = 3;

/** 64 MiB, the byte budget every lane shares. */
export const RECOVERY_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Records a lane keeps: a message's changes and a send's rerun one each, a dispatch one per webhook event, a session
 * one per field it writes (status, phone, stop record). A message received on Baileys takes two in its lane, its row
 * and the copy the engine reads its changes with.
 */
export const RECOVERY_MAX_RECORDS: Readonly<Record<RecoveryLane, number>> = {
  session: 3000,
  send: 1000,
  receive: 2000,
  // Batches of history messages, a lane of their own: one history sync must not push received rows or copies out.
  history: 100,
  change: 1000,
  // One per cleared chat, the later replacing the earlier.
  purge: 1000,
  dispatch: 10_000,
  // One per written chat id, the later pairing replacing the earlier.
  spelling: 1000,
};

/** How long a record with content is kept (a revoke alone is kept until its lane is full). */
export const RECOVERY_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * The queue of one process, every lane sharing it so a pass runs them in order. A record waits before its next try
 * while the database keeps failing: SQLite is one node, and every try against a lock can hold the event loop for its
 * busy timeout, so it backs off to 30 s; on PostgreSQL the wait plus a pass must stay under the sweep's grace
 * (`graceMs`), so a peer's sweep, held for one grace after the database comes back, does not replay what this node is
 * about to withdraw.
 */
export function recoveryQueueOptions(postgres: boolean, graceMs: number): RecoveryQueueOptions {
  const cap = postgres ? Math.max(1000, Math.min(5000, graceMs / 4)) : 30_000;
  return {
    maxBytes: RECOVERY_MAX_BYTES,
    maxRecords: { ...RECOVERY_MAX_RECORDS },
    maxAgeMs: {
      session: RECOVERY_MAX_AGE_MS,
      send: RECOVERY_MAX_AGE_MS,
      receive: RECOVERY_MAX_AGE_MS,
      history: RECOVERY_MAX_AGE_MS,
      change: RECOVERY_MAX_AGE_MS,
      purge: RECOVERY_MAX_AGE_MS,
      dispatch: RECOVERY_MAX_AGE_MS,
      spelling: RECOVERY_MAX_AGE_MS,
    },
    baseDelayMs: Math.min(1000, cap),
    capDelayMs: cap,
  };
}

/**
 * SQLite codes that say the database file cannot be used now (an I/O error, a full or read-only disk, a file that
 * cannot be opened), not that a statement is wrong: like a dropped connection, they say nothing of the record.
 */
const SQLITE_UNAVAILABLE = /^SQLITE_(IOERR|FULL|CANTOPEN|READONLY)/;

/**
 * PostgreSQL SQLSTATEs that say the server cannot write or be reached now (a read-only transaction, as a demoted
 * primary answers after a failover; a full disk; no memory; an I/O error; a connection exception), not that a statement
 * is wrong: like a dropped connection, they say nothing of the record. A protocol violation (08P01) is not among them.
 */
const POSTGRES_UNAVAILABLE = /^(25006|53100|53200|58030|08000|08001|08003|08004|08006)$/;

/**
 * A write a lock holds past the short wait its record gives it, as a restore of the database holds the chat spellings:
 * it says nothing of the record, and the pass ends there as it would for a database that cannot answer.
 */
export class HeldWriteError extends Error {}

/**
 * Whether an error says the database cannot answer now, so the rest of the pass would fail the same way. A read whose
 * SQLite reader thread a shutdown closed is one: the process is stopping. So is a statement PostgreSQL canceled on its
 * time limit, as one that waited for a lock a data import holds, a wait SQLite ends with SQLITE_BUSY, and a transaction
 * it aborted on a deadlock, worth another try, though a pass of the queue goes on past it.
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  if (
    error instanceof HeldWriteError ||
    error instanceof ReaderUnavailableError ||
    isTransientDbError(error) ||
    isCanceledStatement(error)
  ) {
    return true;
  }
  const e = error as { code?: unknown; driverError?: { code?: unknown } } | null;
  const code = e?.driverError?.code ?? e?.code;
  return typeof code === 'string' && (SQLITE_UNAVAILABLE.test(code) || POSTGRES_UNAVAILABLE.test(code));
}

/**
 * Retries what the database refused, one unref'd timer while anything is kept. A pass runs every record's
 * `prepare` first, then every `retry`, lanes in order and records oldest first. An error that says the database
 * cannot answer ends the pass, and the next waits twice as long, up to the cap; while failing, a pass tries the
 * records in order until one settles, which resets the wait and lets the pass drain the rest, and the first refusal
 * still ends it. A record that does not settle (one that waits for another) does not end it, so a record waiting first
 * cannot hold back the one it waits for. Any other error counts against its record alone, once a pass, which is
 * given up on after {@link RECOVERY_MAX_RECORD_FAILURES}, so one record the database will never take cannot hold
 * back the others. A statement PostgreSQL canceled on its time limit ends the pass too. One canceled while no
 * restore of the database runs counts as well once the record's tries have been canceled so for longer than its
 * lane keeps a record, so one canceled on every try holds the others no longer, while one a restore holds waits for
 * it however long it runs. A transaction PostgreSQL aborted on a deadlock ends nothing: the next pass tries it
 * again, timed as a canceled one is.
 */
export class RecoveryQueue {
  // Per lane, in the order the records were first kept: one kept again under its key keeps its place, so the first is
  // always the oldest, and a bound gives it up without sorting.
  private readonly lanes: Record<RecoveryLane, Map<string, RecoveryRecord>> = {
    session: new Map(),
    send: new Map(),
    receive: new Map(),
    history: new Map(),
    change: new Map(),
    purge: new Map(),
    dispatch: new Map(),
    spelling: new Map(),
  };
  // The records the byte budget may give up, with their keys, across lanes in the order they became so (kept, or held
  // content again): the first is the one it gives up. One the age cap does not apply to (a revoke) is never among them.
  private readonly evictable = new Map<RecoveryRecord, string>();
  // What each record counted against the byte budget when it was last measured, and their sum.
  private readonly sizes = new Map<RecoveryRecord, number>();
  private bytes = 0;
  private readonly failures = new Map<RecoveryRecord, number>();
  // The numbers of the passes that counted each record against RECOVERY_MAX_RECORD_FAILURES, no more than that many:
  // none counts it twice, though a pass the timer starts runs beside a shutdown pass still under way.
  private readonly countedIn = new WeakMap<RecoveryRecord, Set<number>>();
  private passes = 0;
  // Since when each record's tries have been canceled by PostgreSQL with no restore running, or aborted on a deadlock.
  // A try that fails for a reason of its own, or resolves without settling the record, starts its clock again; a pass
  // that ends where the database cannot answer, or where a restore runs or may run, starts every clock again, as the
  // records behind were not tried meanwhile. A pass that puts the record off (see RecoveryRecord.waiting) does not, nor
  // an outbox step that went through, which a full pass runs before any retry is canceled.
  private readonly canceledSince = new Map<RecoveryRecord, number>();
  // The try of each record under way: one given up meanwhile is judged by how it ends (see giveUp).
  private readonly trying = new Map<RecoveryRecord, Promise<boolean>>();
  // Those given up whose try has not ended yet, with what they were given up for.
  private readonly unjudged = new Map<RecoveryRecord, RecoveryLoss>();
  // Run as the process exits: whether those landed is never known, and they are logged lost.
  private readonly judgeAtExit = (): void => {
    for (const [record, reason] of this.unjudged) record.lost(reason);
    this.unjudged.clear();
  };
  private readonly now: () => number;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private failing = false;
  private delayMs: number;
  // Lanes whose shutdown pass ran: nothing in them is tried again in this process. What the journal holds of them stays
  // in them for the next start, read as kept and written again by a compaction, but counted against no bound.
  private readonly stopped = new Set<RecoveryLane>();
  // Of those, the lanes whose shutdown pass is over (it ended, or its budget did): see isDrained.
  private readonly drained = new Set<RecoveryLane>();
  private readonly codecs: Partial<Record<RecoveryLane, RecoveryCodec>> = {};
  // Lanes the journal restores records to whose owner has not registered yet: no pass runs until none is left, so the
  // outbox steps of restored changes come before any restored dispatch goes out.
  private readonly waiting = new Set<RecoveryLane>();
  // Set while records the journal restored wait for the application to be up (ready): the hooks they reach are
  // registered by then.
  private held = false;

  constructor(private readonly options: RecoveryQueueOptions) {
    this.now = options.now ?? (() => Date.now());
    this.delayMs = options.baseDelayMs;
    for (const lane of options.journal?.waiting() ?? [])
      if (LANES.includes(lane as RecoveryLane)) this.waiting.add(lane as RecoveryLane);
    this.held = this.waiting.size > 0;
  }

  /**
   * The owner of a lane registers how its records are journaled, and takes back what the last process left in it.
   * Restored records are kept as they were (their age included), under every bound, before the first pass.
   */
  register(lane: RecoveryLane, codec: RecoveryCodec): void {
    this.codecs[lane] = codec;
    const journal = this.options.journal;
    if (!journal) return;
    journal.snapshot(lane, () => this.journaled(lane));
    for (const [key, value] of journal.take(lane)) {
      const record = codec.decode(key, value);
      if (!record) {
        journal.del(lane, key);
        continue;
      }
      this.lanes[lane].set(key, record);
      this.measure(key, record);
    }
    this.bound(lane);
    this.waiting.delete(lane);
    this.schedule();
  }

  /**
   * Once the application is up, its plugins included: what the journal restored is tried from now on, and a lane no
   * owner registered for gives up what the journal restored to it.
   */
  ready(): void {
    this.held = false;
    const journal = this.options.journal;
    for (const lane of this.waiting) {
      const entries = journal?.take(lane) ?? [];
      for (const [key] of entries) journal?.del(lane, key);
      if (entries.length) journal?.noteUnclaimed(lane, entries.length);
    }
    this.waiting.clear();
    this.schedule();
  }

  get size(): number {
    return LANES.reduce((size, lane) => size + this.lanes[lane].size, 0);
  }

  /** The records of a lane, the oldest first. */
  records(lane: RecoveryLane): IterableIterator<RecoveryRecord> {
    return this.lanes[lane].values();
  }

  get(lane: RecoveryLane, key: string): RecoveryRecord | undefined {
    return this.lanes[lane].get(key);
  }

  /**
   * Keep a record (one already kept under the key keeps its place), then hold every bound. One larger than the whole
   * byte budget is given up at once, and nothing older is given up for it: no eviction would make it fit. One kept in
   * place of another goes on with its tries, unless `afresh`, as one whose own work the database just ran.
   */
  park(key: string, record: RecoveryRecord, afresh = false): void {
    // One given up while a try of it runs, kept again meanwhile: how that try ends decides it no more (see giveUp).
    this.unjudge(record);
    if (record.ageCapped() && record.bytes() > this.options.maxBytes) {
      this.drop(key, record);
      record.lost('bytes');
      return;
    }
    if (this.stopped.has(record.lane)) {
      // After the shutdown pass: kept for the next start when the journal takes it, else lost. In the lane before the
      // write, so a compaction the write starts keeps it.
      const lane = this.lanes[record.lane];
      lane.set(key, record);
      if (this.journal(key, record)) this.options.journal!.noteKept(1);
      else {
        lane.delete(key);
        record.lost('shutdown');
      }
      return;
    }
    const lane = this.lanes[record.lane];
    const was = lane.get(key);
    if (was && was !== record) {
      // One kept again under its key, as each refused write of a session's column is, goes on with the tries of the one
      // it replaces: since when they have been canceled, what they counted against it, and the passes that did.
      const since = this.canceledSince.get(was);
      const failures = this.failures.get(was);
      const counted = this.countedIn.get(was);
      this.forgetSize(was);
      if (since !== undefined && !afresh) this.canceledSince.set(record, since);
      if (failures !== undefined && !afresh) this.failures.set(record, failures);
      if (counted !== undefined && !afresh) this.countedIn.set(record, new Set(counted));
    }
    lane.set(key, record);
    this.measure(key, record);
    this.journal(key, record);
    this.bound(record.lane);
    this.schedule();
  }

  /**
   * Keep a record in place of the one kept under its key, going on with its tries (see park). False when none is kept,
   * or the shutdown pass of its lane ran: the caller settles what is kept then.
   */
  replace(key: string, record: RecoveryRecord): boolean {
    if (this.stopped.has(record.lane) || !this.lanes[record.lane].has(key)) return false;
    this.park(key, record);
    return true;
  }

  /** Count a kept record against the byte budget again, once what it holds changed. */
  remeasure(lane: RecoveryLane, key: string): void {
    const record = this.lanes[lane].get(key);
    if (!record) return;
    this.measure(key, record);
    this.journal(key, record);
    this.bound(lane);
  }

  /**
   * The record needs nothing more, settled by a later change: the one kept under `key`, or `record` while it still is
   * (one a newer record replaced under the key stays kept).
   */
  settle(lane: RecoveryLane, key: string, record = this.lanes[lane].get(key)): void {
    if (record) this.release(key, record);
  }

  /**
   * One try of a kept record made outside a pass, as by an owner that lands what it keeps before it lets go of a claim.
   * A give-up that comes while it runs is decided by how it ends, as for a pass's try (see giveUp).
   */
  async attempt(record: RecoveryRecord): Promise<boolean> {
    // One try of a record at a time: one asked for while a try is under way takes that try's answer, so the record is
    // written once and a give-up is judged by the one try that wrote it.
    const under = this.trying.get(record);
    if (under) return under;
    const trying = record.retry();
    this.trying.set(record, trying);
    try {
      return await trying;
    } finally {
      this.trying.delete(record);
    }
  }

  /** Drop a removed session's records: nothing they hold can apply any more. */
  forget(sessionId: string): void {
    for (const [key, record] of this.entries()) if (record.sessionId === sessionId) this.release(key, record);
  }

  /**
   * One pass at shutdown over `lanes`, bounded by `budgetMs` (the outbox steps of every lane run first, as in any pass),
   * then whatever is left in them that the journal does not hold is given up (see giveUp). Nothing in them is tried after
   * it: what the journal holds stays kept for the next start, as does what is kept in them afterwards (see park), each
   * read by get() and records() and written again by a compaction, and counted against no bound. The other lanes go on
   * until their own pass.
   */
  async drain(budgetMs: number, lanes: readonly RecoveryLane[] = LANES): Promise<void> {
    // A lane whose pass ran already is not tried again.
    const fresh = lanes.filter(lane => !this.stopped.has(lane));
    for (const lane of fresh) this.stopped.add(lane);
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.entries(fresh).length) {
      const waitMs = Number.isFinite(budgetMs)
        ? Math.min(Math.max(0, Math.floor(budgetMs)), MAX_TIMER_MS)
        : budgetMs === Number.POSITIVE_INFINITY
          ? MAX_TIMER_MS
          : 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        (this.running ?? Promise.resolve()).then(() => this.pass(true, fresh)),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    for (const lane of fresh) this.drained.add(lane);
    let kept = 0;
    for (const [key, record] of this.entries(fresh)) {
      if (this.options.journal?.has(record.lane, key) === true) {
        this.forgetSize(record);
        kept++;
      } else {
        this.giveUp(key, record, 'shutdown');
      }
    }
    this.options.journal?.noteKept(kept);
    this.schedule();
  }

  /**
   * Whether the lane's shutdown pass is over: what it left is the next start's, and an owner that lands its records
   * itself (SessionRows.landKept) tries none of them again in this process. False while that pass runs.
   */
  isDrained(lane: RecoveryLane): boolean {
    return this.drained.has(lane);
  }

  /** Run a pass now (tests, and the recovery of a database that answers again). */
  async flush(): Promise<void> {
    if (this.held || this.waiting.size) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    // A pass already under way may have started before the database answered: this one runs after it.
    while (this.running) await this.running;
    // Once the pass is over, a record kept meanwhile or one that still waits gets the next.
    this.running = this.pass(false, this.live()).finally(() => {
      this.running = undefined;
      this.schedule();
    });
    await this.running;
  }

  /** Every record of `lanes`, lanes in order and the oldest first. */
  private entries(lanes: readonly RecoveryLane[] = LANES): Array<[string, RecoveryRecord]> {
    return LANES.filter(lane => lanes.includes(lane)).flatMap(lane => [...this.lanes[lane]]);
  }

  /** The lanes a pass still tries. */
  private live(): RecoveryLane[] {
    return LANES.filter(lane => !this.stopped.has(lane));
  }

  private kept(key: string, record: RecoveryRecord): boolean {
    return this.lanes[record.lane].get(key) === record;
  }

  private schedule(): void {
    if (this.held || this.waiting.size || this.timer || this.running || this.entries(this.live()).length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.delayMs);
    this.timer.unref?.();
  }

  private async pass(final: boolean, lanes: readonly RecoveryLane[] = this.live()): Promise<void> {
    const pass = ++this.passes;
    this.evictAged();
    try {
      if (this.failing && !final) {
        // One that does not settle asked the database nothing it refused (a refusal throws): it waits for another
        // record, its row say, which may come later in the queue, so the next is tried.
        let settled = false;
        for (const entry of this.entries(lanes)) {
          if (!this.kept(...entry)) continue;
          // One put off runs at its turn only its outbox step, which a kept change's try ran first.
          if (entry[1].waiting?.()) await this.step(entry, false, pass);
          else if (await this.step(entry, true, pass)) {
            settled = true;
            break;
          }
        }
        if (!settled) return;
        this.recovered();
      }
      // The outbox steps of every lane still kept go first, also in a pass that tries only some lanes.
      const prepared = [...new Set([...lanes, ...this.live()])];
      for (const entry of this.entries(prepared)) {
        if (entry[1].prepare && this.kept(...entry)) await this.step(entry, false, pass);
      }
      for (const entry of this.entries(lanes)) if (this.kept(...entry)) await this.step(entry, true, pass);
      this.recovered();
    } catch {
      // Only a database failure leaves step(): the rest of the pass would fail the same way.
      this.failing = true;
      this.delayMs = Math.min(this.delayMs * 2, this.options.capDelayMs);
    }
  }

  /**
   * Run one step of a record; true when it settled. Rethrows a database failure, counting one PostgreSQL has canceled
   * for too long; times a deadlock as a cancel and goes on; counts any other.
   */
  private async step([key, record]: [string, RecoveryRecord], retry: boolean, pass: number): Promise<boolean> {
    // What a lane's shutdown pass left is the next start's: a pass still under way after its budget tries none of it.
    if (this.drained.has(record.lane)) return false;
    try {
      if (!retry) {
        await record.prepare?.();
        return false;
      }
      if (record.waiting?.()) return false;
      if (await this.attempt(record)) {
        this.release(key, record);
        return true;
      }
      if (this.kept(key, record)) {
        // What is left waits for another record, as a chat purge that ran waits for the rows of its session still kept,
        // or for a later pass, as a kept inbound message for its session's engine: its cancels are timed anew.
        this.canceledSince.delete(record);
        this.measure(key, record);
        this.journal(key, record);
      }
      return false;
    } catch (error) {
      // Aborted so the one it ran against could go on, it says nothing of the record nor of the database: the rest of
      // the pass goes on. Aborted on every try, it is given up as one canceled on every try is.
      if (isDeadlock(error)) {
        this.outlast(key, record, pass);
        return false;
      }
      if (isCanceledStatement(error)) {
        // A wait for a lock a restore of the database holds ends with the restore: the pass ends, as for a refusal, so
        // nothing kept behind the record lands first, and nothing counts while a restore runs or may (the probe cannot
        // tell). Canceled with no restore running, as a statement too slow on its own is on every try, it would hold
        // the rest for good: once its tries have been canceled so for longer than its lane keeps a record, each counts.
        const restoring = await this.options.restoreRunning?.().catch(() => true);
        if (restoring) this.canceledSince.clear();
        else this.outlast(key, record, pass);
        throw error;
      }
      if (isDatabaseUnavailable(error)) {
        this.canceledSince.clear();
        throw error;
      }
      this.canceledSince.delete(record);
      this.fail(key, record, pass);
      return false;
    }
  }

  /** Time a try canceled or aborted from the first such try: once that is longer ago than its lane keeps one, it counts. */
  private outlast(key: string, record: RecoveryRecord, pass: number): void {
    if (!this.kept(key, record)) return;
    const since = this.canceledSince.get(record) ?? this.now();
    this.canceledSince.set(record, since);
    if (this.now() - since > this.options.maxAgeMs[record.lane]) this.fail(key, record, pass);
  }

  /** Count a failed try against its record, once a pass, given up on after {@link RECOVERY_MAX_RECORD_FAILURES}. */
  private fail(key: string, record: RecoveryRecord, pass: number): void {
    // One that left the queue while it was tried is counted no more: nothing would clear its count.
    const counted = this.countedIn.get(record) ?? new Set<number>();
    if (!this.kept(key, record) || counted.has(pass)) return;
    this.countedIn.set(record, counted.add(pass));
    const failures = (this.failures.get(record) ?? 0) + 1;
    this.failures.set(record, failures);
    if (failures >= RECOVERY_MAX_RECORD_FAILURES) {
      this.drop(key, record);
      record.lost('failures');
    }
  }

  private recovered(): void {
    this.failing = false;
    this.delayMs = this.options.baseDelayMs;
  }

  private measure(key: string, record: RecoveryRecord): void {
    // What a stopped lane keeps is for the next start: it must not push out what the lanes still running keep.
    if (this.stopped.has(record.lane)) return;
    const size = record.bytes();
    this.bytes += size - (this.sizes.get(record) ?? 0);
    this.sizes.set(record, size);
    if (!record.ageCapped()) this.evictable.delete(record);
    else if (!this.evictable.has(record)) this.evictable.set(record, key);
  }

  private forgetSize(record: RecoveryRecord): void {
    this.bytes -= this.sizes.get(record) ?? 0;
    this.sizes.delete(record);
    this.evictable.delete(record);
    this.failures.delete(record);
    this.canceledSince.delete(record);
  }

  /** Keep what a record holds now in the journal; true once the journal holds it. */
  private journal(key: string, record: RecoveryRecord): boolean {
    const journal = this.options.journal;
    const codec = this.codecs[record.lane];
    if (!journal || !codec) return false;
    const value = codec.encode(record);
    if (value !== undefined) return journal.put(record.lane, key, value);
    journal.del(record.lane, key);
    return false;
  }

  /** The journal entries of a lane's records, for the journal to be written again with only them. */
  private *journaled(lane: RecoveryLane): Iterable<[string, unknown]> {
    const codec = this.codecs[lane];
    for (const [key, record] of this.lanes[lane]) {
      const value = codec?.encode(record);
      if (value !== undefined) yield [key, value];
    }
  }

  /** Take a record out of the queue, and out of the journal unless it must outlive the process (`unjournal`). */
  private drop(key: string, record: RecoveryRecord, unjournal = true): void {
    if (!this.kept(key, record)) return;
    this.lanes[record.lane].delete(key);
    this.forgetSize(record);
    if (unjournal) this.options.journal?.del(record.lane, key);
  }

  /**
   * Take a record out of the queue, given up for `reason`. One whose try is still under way may land yet: its loss is
   * logged once that try ends without landing it, and one that lands leaves with nothing lost. One whose try has not
   * ended when the process exits, as at the force-exit, is logged lost then. One its owner keeps again before that try
   * ends, as a later change merged into it, is a kept record again and nothing of the kind.
   */
  private giveUp(key: string, record: RecoveryRecord, reason: RecoveryLoss): void {
    this.drop(key, record);
    const trying = this.trying.get(record);
    if (!trying) {
      record.lost(reason);
      return;
    }
    if (this.unjudged.size === 0) process.once('exit', this.judgeAtExit);
    this.unjudged.set(record, reason);
    // Given up again after it was kept again, it is judged once, for the last reason.
    const judge = (landed: boolean): void => {
      const given = this.unjudged.get(record);
      if (given === undefined) return;
      this.unjudge(record);
      if (landed) record.dropped?.();
      else record.lost(given);
    };
    void trying.then(judge, () => judge(false));
  }

  /** Leave a record given up mid-try to no judgement any more. */
  private unjudge(record: RecoveryRecord): void {
    if (this.unjudged.delete(record) && this.unjudged.size === 0) process.removeListener('exit', this.judgeAtExit);
  }

  /** Remove a record with nothing lost. */
  private release(key: string, record: RecoveryRecord): void {
    if (!this.kept(key, record)) return;
    this.drop(key, record);
    record.dropped?.();
  }

  /**
   * Hold the lane's count cap and the shared byte budget, giving up on the oldest first: the first of a lane, and the
   * first of the records the budget may give up.
   */
  private bound(lane: RecoveryLane): void {
    const inLane = this.lanes[lane];
    while (!this.stopped.has(lane) && inLane.size > this.options.maxRecords[lane]) {
      const entries = [...inLane.entries()].filter(([, kept]) => kept.pinned?.() !== true);
      const entry = entries.find(([, kept]) => kept.expendable?.() === true) ?? entries[0];
      if (!entry) break;
      this.giveUp(...entry, 'count');
    }
    while (this.bytes > this.options.maxBytes && this.evictable.size > 0) {
      const evictable = [...this.evictable.entries()].filter(([kept]) => kept.pinned?.() !== true);
      const [record, key] = evictable.find(([kept]) => kept.expendable?.() === true) ?? evictable[0] ?? [];
      if (!record || key === undefined) break;
      this.giveUp(key, record, 'bytes');
    }
  }

  private evictAged(): void {
    const now = this.now();
    for (const [key, record] of this.entries(this.live())) {
      if (record.ageCapped() && now - record.since > (record.maxAgeMs?.() ?? this.options.maxAgeMs[record.lane])) {
        this.giveUp(key, record, 'age');
      }
    }
  }
}
