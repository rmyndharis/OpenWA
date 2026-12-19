import { IsNull, type FindOptionsWhere, type Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { ACTIVE_STATUSES, Session, SessionStatus } from './entities/session.entity';
import {
  isDatabaseUnavailable,
  type RecoveryLoss,
  type RecoveryQueue,
  type RecoveryRecord,
} from '../../common/utils/recovery-queue';
import { type createLogger } from '../../common/services/logger.service';
import { sharedConnectionHeld } from '../../common/utils/shared-connection';
import type { SessionOwnershipService } from './session-ownership.service';
import { clampCodePoints, SESSION_PUSH_NAME_MAX_LENGTH } from './push-name.util';

/** The session-row columns whose refused writes are kept, one kept write per session and column. */
export type SessionRowField = 'status' | 'phone' | 'desiredState';
const FIELDS: readonly unknown[] = ['status', 'phone', 'desiredState'];

/**
 * A write of one column of a session row: each move sets the column to its second value where the row still holds
 * its first (null matches NULL), so a row a later write reached keeps that write. `blind` marks a write that set the
 * column whatever it held, guarded on the value this process knew it held. `with` are the columns written alongside
 * it, `owners` the node the row must name (null: none) as the write was fenced (absent: any).
 */
export interface SessionRowWrite {
  field: SessionRowField;
  moves: Array<[string | null, string | null]>;
  blind?: boolean;
  with?: {
    connectedAt?: string;
    lastActiveAt?: string;
    pushName?: string;
    pairedNodeId?: string | null;
    pairedNodeUrl?: string | null;
    pairedCredential?: string | null;
    pairedCredentialAt?: string | null;
  };
  owners?: Array<string | null>;
}

/** The record of a stop (a stop, a force-kill): a row a running delete holds keeps both. */
export const STOP_MOVES: SessionRowWrite['moves'] = [
  [null, 'stopped'],
  ['deleting', 'deleting-stopped'],
];

const LOSS: Record<SessionRowField, { message: string; action: string }> = {
  status: {
    message: 'A kept status write of a session was given up; the row keeps the status before it',
    action: 'session_status_write_lost',
  },
  phone: {
    message: "A kept write of a session's phone binding was given up; the row keeps the binding before it",
    action: 'session_phone_write_lost',
  },
  desiredState: {
    message: 'A kept stop record of a session was given up; the row keeps the record before it',
    action: 'session_stop_write_lost',
  },
};

const keyOf = (sessionId: string, field: SessionRowField): string => `${sessionId}:${field}`;

/** Longest one live write of a column holds up the next one of that column, as the phone writes do. */
export const LIVE_WRITE_WAIT_MS = 5_000;

/** The value a write leaves of `value`: its move's, or the value itself when no move starts there. */
const after = (moves: SessionRowWrite['moves'], value: string | null): string | null => {
  const move = moves.find(([from]) => from === value);
  return move ? move[1] : value;
};

/** `older`, then `newer`, as one write: a blind newer write sets whatever the older one left, a conditional one moves it. */
function compose(older: SessionRowWrite, newer: SessionRowWrite): SessionRowWrite {
  const froms = [...new Set([...older.moves, ...newer.moves].map(([from]) => from))];
  const moves = froms.map((from): [string | null, string | null] => [
    from,
    newer.blind ? newer.moves[0][1] : after(newer.moves, after(older.moves, from)),
  ]);
  return { ...newer, moves, with: older.with || newer.with ? { ...older.with, ...newer.with } : undefined };
}

/** A session row write the database refused, kept until it answers (see SessionRows). */
export class KeptRowWrite implements RecoveryRecord {
  readonly lane = 'session' as const;
  /** Taken back from the journal after a restart: it lands at boot, and announces nothing a dead process saw. */
  restored = false;
  private readonly size: number;

  constructor(
    readonly key: string,
    readonly sessionId: string,
    readonly write: SessionRowWrite,
    readonly since: number,
    private readonly rows: SessionRows,
    /** Whether the claim of this node the write was fenced on still stands (absent: none was, or restored). */
    readonly claim?: () => boolean,
  ) {
    this.size = JSON.stringify(write).length;
  }

  bytes(): number {
    return this.size;
  }

  /** A write that lands only where no later one reached the row is right whatever its age, and there is one per column. */
  ageCapped(): boolean {
    return false;
  }

  waiting(): boolean {
    return this.rows.waiting(this);
  }

  retry(): Promise<boolean> {
    return this.rows.apply(this);
  }

  lost(reason: RecoveryLoss): void {
    this.rows.released(this, reason);
  }

  dropped(): void {
    this.rows.released(this);
  }
}

/** A kept session row write as the journal keeps it. */
interface JournaledRowWrite {
  s: string;
  t: number;
  f: SessionRowField;
  m: SessionRowWrite['moves'];
  b?: boolean;
  w?: SessionRowWrite['with'];
  n?: SessionRowWrite['owners'];
}

export interface SessionRowsDeps {
  repository: Repository<Session>;
  queue?: RecoveryQueue;
  ownership?: Pick<SessionOwnershipService, 'nodeId' | 'captureClaim'> &
    Partial<Pick<SessionOwnershipService, 'hasLostLease'>>;
  logger: ReturnType<typeof createLogger>;
  /** A status a write kept by this process landed: announced as a live write announces it. */
  announce(sessionId: string, status: SessionStatus): void;
}

/**
 * The session row writes the database refused (a status, the number a READY links or an unlink or a logout clears,
 * an operator's stop record), kept in the recovery queue's `session` lane and its journal until it answers. One is
 * kept per session and column, a newer refused write composed over the older. A kept write lands only where no later
 * write reached the row: its moves name the values it replaces, and a write fenced on this node's claim lands only
 * while that very claim stands and the row names this node. Another node writes the row only once it holds a claim
 * of its own, so its writes are never under ours, and this node lands what it keeps of a session before it hands the
 * claim back (keeping the claim, to lapse with its lease, while something could not land). A blind write is guarded
 * on the value this process last wrote or read for the column, and is not kept while it knows none. What the last
 * process kept lands at boot, before the reset and auto-start read the rows. The live writes of a column go out one at
 * a time, in the order they were issued (see begin()): on a pool of connections, two in flight can land either way.
 */
export class SessionRows {
  // Per session, what this process last wrote to or read from the row, and how many of its writes landed: a read
  // counts only when none landed while it ran.
  private readonly known = new Map<string, { status?: SessionStatus; phone?: string | null; writes: number }>();
  // The keys of the writes kept per session that have not landed, journaled ones a shutdown pass left included.
  private readonly pending = new Map<string, Set<string>>();
  // By key, the live writes of a column in flight and the try of its kept write in flight. The two never overlap: a
  // live write can land well before its answer comes back, and a kept write tried meanwhile would land over it.
  private readonly writing = new Map<string, number>();
  private readonly trying = new Map<string, Promise<void>>();
  // By key, how many live writes of the column are still open (begun, and neither ended nor past the limit), and the
  // settling of the last one begun: two in flight at once can land in either order on a pool of connections.
  private readonly open = new Map<string, number>();
  private readonly lastBegun = new Map<string, Promise<void>>();

  constructor(private readonly deps: SessionRowsDeps) {
    deps.queue?.register('session', {
      // Another record of the lane (a takeover's reap) is not journaled: the boot reaper runs at the next start.
      encode: record => {
        if (!(record instanceof KeptRowWrite)) return undefined;
        const { sessionId: s, since: t, write } = record;
        return { s, t, f: write.field, m: write.moves, b: write.blind, w: write.with, n: write.owners };
      },
      decode: (key, value) => this.restore(key, value),
    });
  }

  /** The fence of a write under this node's claim, optionally also allowing unowned rows. */
  owners(allowUnowned = false): Array<string | null> | undefined {
    const node = this.deps.ownership?.nodeId;
    return node === undefined ? undefined : allowUnowned ? [node, null] : [node];
  }

  /**
   * A live write of `field` is about to go out: no kept write of the column is tried until `end()`, and the caller
   * first waits for `wait`, the live writes of the column issued before it and a try of its kept write under way, so
   * the writes of a column land in the order they were issued. What is kept (kept()) is read after that wait.
   */
  begin(sessionId: string, field: SessionRowField): { wait?: Promise<void>; end(): void } {
    const key = keyOf(sessionId, field);
    this.writing.set(key, (this.writing.get(key) ?? 0) + 1);
    const before = this.open.get(key) ? this.lastBegun.get(key) : undefined;
    const trying = this.trying.get(key);
    this.open.set(key, (this.open.get(key) ?? 0) + 1);
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    let opened = true;
    // Lets the next live write of the column go; at the latest LIVE_WRITE_WAIT_MS after this one could go out, the
    // order then being best effort.
    const close = (): void => {
      if (!opened) return;
      opened = false;
      release();
      const left = (this.open.get(key) ?? 1) - 1;
      if (left > 0) this.open.set(key, left);
      else {
        this.open.delete(key);
        this.lastBegun.delete(key);
      }
    };
    const settled = (before ?? Promise.resolve()).then(() => {
      const timer = setTimeout(close, LIVE_WRITE_WAIT_MS);
      timer.unref();
      return released.then(() => clearTimeout(timer));
    });
    this.lastBegun.set(key, settled);
    let ended = false;
    return {
      wait: before && trying ? Promise.all([before, trying]).then(() => undefined) : (before ?? trying),
      end: () => {
        if (ended) return;
        ended = true;
        close();
        const left = (this.writing.get(key) ?? 1) - 1;
        if (left > 0) this.writing.set(key, left);
        else this.writing.delete(key);
      },
    };
  }

  /** The write of `field` kept now: a live write issued now settles it once it lands. */
  kept(sessionId: string, field: SessionRowField): KeptRowWrite | undefined {
    return this.deps.queue?.get('session', keyOf(sessionId, field)) as KeptRowWrite | undefined;
  }

  /**
   * A live write of `field` reached the row, which holds `value` now: the write that was kept of the column when it
   * was issued (`superseded`) is settled. One kept since is newer, and stays.
   */
  landed(sessionId: string, field: SessionRowField, value: string | null, superseded: KeptRowWrite | undefined): void {
    if (field !== 'desiredState') this.remember(sessionId, field, value);
    if (superseded && this.kept(sessionId, field) === superseded) this.deps.queue?.settle('session', superseded.key);
  }

  /**
   * A conditional live write matched nothing, as the row still holds what a write kept of its column replaces: it goes
   * with that kept write, composed over it, so the two land as they were issued.
   */
  follow(sessionId: string, write: SessionRowWrite): void {
    const kept = this.kept(sessionId, write.field);
    if (!kept) return;
    this.deps.queue?.park(
      kept.key,
      new KeptRowWrite(kept.key, sessionId, compose(kept.write, write), kept.since, this, kept.claim),
    );
  }

  /** Before a read of the row: what it returns counts only if no write of this process lands meanwhile. */
  mark(sessionId: string): number {
    return this.known.get(sessionId)?.writes ?? 0;
  }

  /** A read of the row returned what a later blind write replaces, unless a write landed since `mark`. */
  saw(sessionId: string, row: Pick<Session, 'status' | 'phone'>, mark: number): void {
    if (this.mark(sessionId) === mark)
      this.known.set(sessionId, { status: row.status, phone: row.phone, writes: mark });
  }

  /**
   * Keep a write the database refused because it cannot answer (any other error keeps nothing), composed over what
   * is kept of the column already. Returns whether it is kept.
   */
  keep(sessionId: string, write: SessionRowWrite, error: unknown): boolean {
    const queue = this.deps.queue;
    if (!queue || !isDatabaseUnavailable(error)) return false;
    // A write fenced on this node is kept under the claim it was written in, and not at all once that claim is gone,
    // unless it also allows unowned rows and the claim did not end via involuntary lease loss, in which case it is
    // narrowed to unowned rows only.
    const node = this.deps.ownership?.nodeId;
    let effectiveWrite = write;
    let claim =
      node !== undefined && write.owners?.includes(node) ? this.deps.ownership!.captureClaim(sessionId) : undefined;
    if (claim && !claim()) {
      if (!write.owners?.includes(null) || this.deps.ownership?.hasLostLease?.(sessionId)) return false;
      effectiveWrite = { ...write, owners: [null] };
      claim = undefined;
    }
    const key = keyOf(sessionId, effectiveWrite.field);
    const kept = queue.get('session', key) as KeptRowWrite | undefined;
    // One kept under a claim that ended since is moot, unless it allows unowned rows after a voluntary release and the new write runs unowned.
    const prior =
      kept && (!kept.claim || kept.claim())
        ? kept.write
        : !claim &&
            kept?.claim &&
            !kept.claim() &&
            kept.write.owners?.includes(null) &&
            !this.deps.ownership?.hasLostLease?.(sessionId)
          ? { ...kept.write, owners: [null] }
          : undefined;
    this.deps.logger.warn('Keeping a session row write the database refused, to write it once it answers', {
      sessionId,
      field: effectiveWrite.field,
      error: error instanceof Error ? error.message : String(error),
      action: 'session_row_write_kept',
    });
    const composed = prior ? compose(prior, effectiveWrite) : effectiveWrite;
    queue.park(key, new KeptRowWrite(key, sessionId, composed, Date.now(), this, claim));
    this.note(sessionId, key);
    return true;
  }

  /** Keep a write that set `field` to `value` whatever the row held, guarded on what this process knows it held. */
  keepSet(
    sessionId: string,
    field: 'status' | 'phone',
    value: string | null,
    error: unknown,
    rest: Pick<SessionRowWrite, 'with' | 'owners'> = {},
  ): boolean {
    const held = this.known.get(sessionId)?.[field];
    return held !== undefined && this.keep(sessionId, { field, moves: [[held, value]], blind: true, ...rest }, error);
  }

  /** Whether a stop of the session is kept and not on the row yet: a start other than an operator's yields to it. */
  keptStop(sessionId: string): boolean {
    return (
      this.kept(sessionId, 'desiredState')?.write.moves.some(([from, to]) => from === null && to !== null) === true
    );
  }

  /**
   * A delete begins on a row an earlier delete left marked, whose clear the database refused: the record is the new
   * delete's to clear now, as one it wrote, and the kept clear goes. Landing in the middle of that delete, it would
   * leave the row unmarked while the delete runs.
   */
  takeClear(sessionId: string): boolean {
    const kept = this.kept(sessionId, 'desiredState');
    if (!kept || after(kept.write.moves, 'deleting') !== null) return false;
    this.deps.queue?.settle('session', kept.key);
    return true;
  }

  /** The push name was written since a binding was kept: the binding no longer writes the older one it carries. */
  pushNameWritten(sessionId: string): void {
    const kept = this.kept(sessionId, 'phone');
    if (kept?.write.with?.pushName === undefined) return;
    const rest = { ...kept.write.with };
    delete rest.pushName;
    const nextWith = Object.keys(rest).length > 0 ? rest : undefined;
    this.deps.queue?.park(
      kept.key,
      new KeptRowWrite(kept.key, sessionId, { ...kept.write, with: nextWith }, kept.since, this, kept.claim),
    );
  }

  /**
   * Paired-node affinity was written (or superseded by a relink start) since `superseded` was kept:
   * strip `pairedNodeId`, `pairedNodeUrl`, `pairedCredential`, and `pairedCredentialAt` from
   * `superseded` when it is still the kept phone write, settling the record only if no phone
   * transition or remaining `with` columns are left.
   */
  pairedNodeWritten(sessionId: string, superseded: KeptRowWrite | undefined): void {
    if (!superseded || this.kept(sessionId, 'phone') !== superseded) return;
    const withCols = superseded.write.with;
    if (
      withCols?.pairedNodeId === undefined &&
      withCols?.pairedNodeUrl === undefined &&
      withCols?.pairedCredential === undefined &&
      withCols?.pairedCredentialAt === undefined
    ) {
      return;
    }
    const rest = { ...withCols };
    delete rest.pairedNodeId;
    delete rest.pairedNodeUrl;
    delete rest.pairedCredential;
    delete rest.pairedCredentialAt;
    const nextWith = Object.keys(rest).length > 0 ? rest : undefined;
    if (!nextWith && superseded.write.moves.every(([from, to]) => from === to)) {
      this.deps.queue?.settle('session', superseded.key, superseded);
      return;
    }
    this.deps.queue?.park(
      superseded.key,
      new KeptRowWrite(
        superseded.key,
        sessionId,
        { ...superseded.write, with: nextWith },
        superseded.since,
        this,
        superseded.claim,
      ),
    );
  }

  /**
   * Keep a paired-node affinity write for a session whose row is known to hold a non-null phone,
   * skipping when an active kept phone write already moves that phone to `null` (such as a terminal
   * unlink or logout).
   */
  keepPairedAffinity(
    sessionId: string,
    affinity: {
      pairedNodeId: string | null;
      pairedNodeUrl: string | null;
      pairedCredential?: string | null;
      pairedCredentialAt?: string | null;
    },
    error: unknown,
    rest: Pick<SessionRowWrite, 'owners'> = {},
  ): boolean {
    const held = this.known.get(sessionId)?.phone;
    if (typeof held !== 'string') return false;
    const kept = this.kept(sessionId, 'phone');
    if (kept && this.resolveOwners(kept) !== null && after(kept.write.moves, held) === null) {
      return false;
    }
    return this.keep(
      sessionId,
      {
        field: 'phone',
        moves: [[held, held]],
        with: affinity,
        ...rest,
      },
      error,
    );
  }

  /** Drop what this process knew of a deleted session's row. */
  forget(sessionId: string): void {
    this.known.delete(sessionId);
  }

  /**
   * A data import replaced the session's row: what this process kept for the row it replaced goes. What it knew of the
   * row stays the guard of a blind write refused from now on: newer than the import, that write lands where the restored
   * row holds the value it knew, and nowhere else.
   */
  restored(sessionId: string): void {
    const queue = this.deps.queue;
    for (const record of [...(queue?.records('session') ?? [])] as Array<RecoveryRecord & { key: string }>) {
      if (record.sessionId === sessionId) queue!.settle('session', record.key);
    }
  }

  /**
   * Land what is kept of a session now, before this node hands its claim back: the writes kept under that claim land
   * only while it stands. Answers whether nothing is left; while something is, as a write put off (see waiting), the
   * claim is not handed back. Throws while the database refuses a write, as a try does.
   */
  async landKept(sessionId: string): Promise<boolean> {
    const queue = this.deps.queue;
    if (!queue) return true;
    const kept = (): Array<RecoveryRecord & { key: string }> =>
      [...queue.records('session')].filter(record => record.sessionId === sessionId) as Array<
        RecoveryRecord & { key: string }
      >;
    // Settled as the record tried: a newer write kept under its key meanwhile has yet to land.
    for (const record of kept()) if (await queue.attempt(record)) queue.settle('session', record.key, record);
    return kept().length === 0;
  }

  /** The sessions with a write kept that has not landed, one a shutdown pass left in the journal included. */
  keptSessions(): string[] {
    return [...this.pending.keys()];
  }

  /** What the journal restored lands now, before the boot reset and auto-start read the rows; a refused one waits. */
  async landRestored(): Promise<void> {
    const queue = this.deps.queue;
    if (!queue) return;
    for (const record of [...queue.records('session')] as KeptRowWrite[]) {
      try {
        if (await queue.attempt(record)) queue.settle('session', record.key, record);
      } catch (error) {
        if (isDatabaseUnavailable(error)) return;
      }
    }
  }

  /**
   * The owner fence for `record` right now, or `null` when its claim ended and the record must be discarded.
   * While a captured claim still stands, keep only the node owner(s) (excluding `null`), so a peer takeover
   * followed by release cannot be clobbered before the heartbeat notices lease loss. Once the claim ended
   * voluntarily (not via lease loss), narrow an allowUnowned write to `[null]`.
   */
  private resolveOwners(record: KeptRowWrite): Array<string | null> | undefined | null {
    if (!record.claim) return record.write.owners;
    if (record.claim()) {
      const owners = record.write.owners;
      if (!owners?.includes(null)) return owners;
      const nonNull = owners.filter((owner): owner is string => owner !== null);
      return nonNull.length > 0 ? nonNull : owners;
    }
    if (record.write.owners?.includes(null) && !this.deps.ownership?.hasLostLease?.(record.sessionId)) {
      return [null];
    }
    return null;
  }

  /** Whether a try of a kept write would ask the database nothing now: not one whose claim ended and is discarded. */
  waiting(record: KeptRowWrite): boolean {
    if (this.resolveOwners(record) === null) return false;
    // A restore holds the connection: issued now, the write would land on the row it puts back (see restored()). A
    // live write of the column in flight: it may have landed already. Once the shutdown pass of the lane is over, what
    // it left is the next start's to land.
    return (
      sharedConnectionHeld() !== undefined ||
      this.writing.has(record.key) ||
      this.deps.queue?.isDrained('session') === true
    );
  }

  /** One try of a kept write: true once it landed or a later write made it moot, and throws while the database refuses it. */
  async apply(record: KeptRowWrite): Promise<boolean> {
    const owners = this.resolveOwners(record);
    // The claim it was written under ended and the write cannot narrow to unowned rows.
    if (owners === null) return true;
    if (this.waiting(record)) return false;
    const trying = this.land(record, owners);
    const settled = trying.then(
      () => undefined,
      () => undefined,
    );
    this.trying.set(record.key, settled);
    try {
      return await trying;
    } finally {
      if (this.trying.get(record.key) === settled) this.trying.delete(record.key);
    }
  }

  private async land(record: KeptRowWrite, effectiveOwners: Array<string | null> | undefined): Promise<boolean> {
    const { sessionId, write } = record;
    const owners: FindOptionsWhere<Session>[] = effectiveOwners?.map(nodeId => ({ nodeId: nodeId ?? IsNull() })) ?? [
      {},
    ];
    const { connectedAt, lastActiveAt, pushName, pairedNodeId, pairedNodeUrl, pairedCredential, pairedCredentialAt } =
      write.with ?? {};
    const columns: QueryDeepPartialEntity<Session> = {
      ...(connectedAt !== undefined && { connectedAt: new Date(connectedAt) }),
      ...(lastActiveAt !== undefined && { lastActiveAt: new Date(lastActiveAt) }),
      ...(pushName !== undefined && { pushName: clampCodePoints(pushName, SESSION_PUSH_NAME_MAX_LENGTH) }),
      ...(pairedNodeId !== undefined && { pairedNodeId }),
      ...(pairedNodeUrl !== undefined && { pairedNodeUrl }),
      ...(pairedCredential !== undefined && { pairedCredential }),
      ...(pairedCredentialAt !== undefined && {
        pairedCredentialAt: pairedCredentialAt === null ? null : new Date(pairedCredentialAt),
      }),
    };
    for (const [from, to] of write.moves) {
      const { affected } = await this.deps.repository.update(
        owners.map(owner => ({ ...owner, id: sessionId, [write.field]: from ?? IsNull() })),
        { ...columns, [write.field]: to },
      );
      if (!affected) continue;
      if (write.field !== 'desiredState') this.remember(sessionId, write.field, to);
      if (write.field === 'status' && !record.restored) this.deps.announce(sessionId, to as SessionStatus);
      return true;
    }
    return true;
  }

  /** The record left the queue: landed, made moot or forgotten, or given up on (`reason`), which is logged. */
  released(record: KeptRowWrite, reason?: RecoveryLoss): void {
    const keys = this.pending.get(record.sessionId);
    keys?.delete(record.key);
    if (keys?.size === 0) this.pending.delete(record.sessionId);
    if (!reason) return;
    const { message, action } = LOSS[record.write.field];
    this.deps.logger.error(message, undefined, { sessionId: record.sessionId, reason, action });
  }

  private note(sessionId: string, key: string): void {
    const keys = this.pending.get(sessionId) ?? new Set<string>();
    keys.add(key);
    this.pending.set(sessionId, keys);
  }

  private remember(sessionId: string, field: 'status' | 'phone', value: string | null): void {
    const known = this.known.get(sessionId) ?? { writes: 0 };
    this.known.set(sessionId, { ...known, [field]: value, writes: known.writes + 1 });
  }

  private restore(key: string, value: unknown): KeptRowWrite | undefined {
    const v = value as Partial<JournaledRowWrite> | null;
    const moves = Array.isArray(v?.m) && v.m.every(move => Array.isArray(move) && move.length === 2) ? v.m : undefined;
    if (!v || typeof v.s !== 'string' || typeof v.t !== 'number' || !FIELDS.includes(v.f) || !moves) return undefined;
    // A status the last process kept that says its engine runs is what the boot reset makes of it.
    const landing =
      v.f === 'status'
        ? moves.map(([from, to]): [string | null, string | null] => [
            from,
            ACTIVE_STATUSES.includes(to as SessionStatus) ? SessionStatus.DISCONNECTED : to,
          ])
        : moves;
    const write: SessionRowWrite = { field: v.f!, moves: landing, blind: v.b, with: v.w, owners: v.n };
    const record = new KeptRowWrite(key, v.s, write, v.t, this);
    record.restored = true;
    this.note(v.s, key);
    return record;
  }
}
