import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThan, LessThanOrEqual, MoreThan, Not, Repository } from 'typeorm';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';
import { ChatState } from './baileys-chat-state.entity';
import { createLogger } from '../../common/services/logger.service';
import { resolveNonNegativeIntEnv } from '../../config/configuration';
import { KeyedMutationQueue } from '../../common/utils/keyed-mutation-queue';

export type ChatStateField = 'muteEndTime' | 'archived' | 'pinned' | 'deletedAt' | 'deletionFloor';
const FIELDS: ChatStateField[] = ['muteEndTime', 'archived', 'pinned', 'deletedAt', 'deletionFloor'];

/**
 * Durable chat app-state Baileys cannot re-deliver on reconnect. `muteEndTime` is canonical epoch ms.
 * `deletedAt` is the epoch ms the chat's deletion is dated by (the newest message it covered, or a later send it
 * named), null (or absent) when the chat is not deleted. `deletionFloor` is the
 * epoch ms of a deletion a message has since re-created the chat of, the floor of the chat's messages, or, beside an
 * equal `deletedAt`, of one a state action re-created it from without a message.
 * `updatedAt` (epoch ms) is when the row last changed, when known; it is read, never written by a patch.
 * `observed` lists the fields the row has seen a value for, the others holding their default; undefined
 * on a row written before the list was kept, which counts its set fields as seen. Like `updatedAt`, a
 * patch never sets it.
 */
export type ChatStateValue = {
  muteEndTime: number | null;
  archived: boolean;
  pinned: boolean;
  deletedAt?: number | null;
  deletionFloor?: number | null;
  updatedAt?: number;
  observed?: ChatStateField[];
};

/** What a chat holds unread, as {@link ChatState.unreadCount} keeps it, under the spelling it is counted under. */
export interface UnreadCount {
  chatId: string;
  unreadCount: number;
}

/**
 * Narrow read/write port over the persisted `chat_states` table. The Baileys session store depends on
 * this (a sync read on the chat-list hot path plus write-through), on the interface not the concrete
 * service, so the store stays unit-testable with a fake (mirrors {@link LidMappingStore}).
 */
export interface ChatStateStore {
  /** Sync read from the in-memory mirror; undefined = no persisted state for this chat (defaults apply). */
  get(sessionId: string, chatId: string): ChatStateValue | undefined;
  /** The chat ids the in-memory mirror holds a state for in one session (bounded by the cache cap). */
  chatIds(sessionId: string): string[];
  /**
   * Write-through, last-write-wins: merge the patch into the stored state and persist. With `create`
   * false, a patch that only restates defaults writes nothing for a chat with no row (an update that
   * merely carries the field, like the unarchive every message brings, must not add a row per chat).
   */
  remember(sessionId: string, chatId: string, patch: Partial<ChatStateValue>, create?: boolean): Promise<void>;
  /**
   * Like {@link remember}, but first folds the rows filed under `twins` (other spellings of the chat)
   * onto `chatId`: all the rows, read from the table and merged by {@link mergeTwinStates}, are the
   * merge base, and the twin rows are deleted once the result is written. `create` applies as in
   * {@link remember} when no twin row is found. Writes of the twins wait for it, so none can land between
   * the read of a twin row and its delete.
   */
  fold(
    sessionId: string,
    chatId: string,
    twins: string[],
    patch: Partial<ChatStateValue>,
    create?: boolean,
  ): Promise<void>;
  /** (Re)load the in-memory mirror from the table (boot, and after a full-replace restore). */
  reload(): Promise<void>;
  /** Forget every chat state of one session (an unlink: the next account to link it starts clean). */
  clearSession(sessionId: string, before?: Date): Promise<void>;
  hideUpTo?(sessionId: string, upTo: Date): void;
  /**
   * Forget the named chats of one session (a deleted chat a later message re-creates starts clean: its rows go, and
   * one row then holds the floor its deletion leaves).
   */
  forget(sessionId: string, chatIds: string[]): Promise<void>;
  /** Re-read one session's rows from the table (a start: another node may have written them since). */
  refreshSession(sessionId: string): Promise<void>;
  /**
   * What the chats of a session hold unread, for a start. No part of {@link get}: the running engine counts, and hands
   * each change to {@link rememberUnread}. Rejects when the table cannot be read.
   */
  unreadCounts?(sessionId: string): Promise<UnreadCount[]>;
  /** Note what a chat holds unread, 0 for nothing: the last note of each chat is written, a few seconds later. */
  rememberUnread?(sessionId: string, chatId: string, unreadCount: number): void;
  /**
   * Write what is noted of a session now and wait for its writes under way. Never rejects. What the table refuses the
   * `last` time (a stop, a handover) is dropped: written later, it could land on the counts of the node that took over.
   */
  flushUnread?(sessionId: string, last?: boolean): Promise<void>;
  /** Drop the counts of a session, noted and written (a new link, whose history sync tells its own). */
  forgetUnread?(sessionId: string): Promise<void>;
}

const DEFAULT_STATE: ChatStateValue = {
  muteEndTime: null,
  archived: false,
  pinned: false,
  deletedAt: null,
  deletionFloor: null,
};

/** The field's value, an absent `deletedAt` or `deletionFloor` (a row from before it was kept) read as null. */
const valueOf = (v: Partial<ChatStateValue>, field: ChatStateField) => v[field] ?? DEFAULT_STATE[field];

/** A chat state write the database could not take, as data, to replay once it answers (see onRefusedWrite). */
export interface KeptChatStateWrite {
  sessionId: string;
  chatId: string;
  /** The columns it set. */
  columns: Record<string, unknown>;
  /** Whether it creates the row where none is, and the observed list such a row starts with when it carries none. */
  create: boolean;
  observed?: string;
  /** Its stamp, in ms: replayed over a row stamped before it only. */
  at: number;
}

function fromRow(row: ChatState): ChatStateValue {
  return {
    muteEndTime: row.muteEndTime,
    archived: row.archived,
    pinned: row.pinned,
    deletedAt: row.deletedAt ?? null,
    deletionFloor: row.deletionFloor ?? null,
    updatedAt: row.updatedAt?.getTime(),
    observed: row.observed == null ? undefined : (row.observed.split(',').filter(Boolean) as ChatStateField[]),
  };
}

/**
 * Whether a row saw a value for the field. A row written before `observed` was kept saw its set fields
 * only: such a row was created by the first patch that set something, so a default there almost always
 * means the field never reached it. Reading every field of it as seen let a legacy row holding only a
 * mute outweigh an older legacy pin. The first patch written onto a legacy row after it has been read
 * records its observed list (a blind write, made when the row could not be read, does not), so the
 * cost is limited to a clear made before the column existed or written blind: it loses to an older
 * set value on a twin row.
 */
const saw = (v: ChatStateValue, field: ChatStateField): boolean =>
  v.observed ? v.observed.includes(field) : valueOf(v, field) !== DEFAULT_STATE[field];

/**
 * One chat's rows under several spellings, merged field by field: each field comes from the newest row
 * that observed it (see {@link saw}), else from the newest row. A row created by a lone pin carries a
 * default mute it never saw, so taking the newest row whole would drop a mute kept on the other;
 * favouring any set value instead would bring back a pin the newer row explicitly cleared. The result
 * observed what any of the rows did.
 */
export function mergeTwinStates(rows: ChatStateValue[]): ChatStateValue | undefined {
  if (!rows.length) return undefined;
  const sorted = [...rows].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const out: ChatStateValue = { ...sorted[0] };
  for (const field of FIELDS) {
    const from = sorted.find(r => saw(r, field));
    if (from) Object.assign(out, { [field]: from[field] });
  }
  out.observed = FIELDS.filter(f => sorted.some(r => saw(r, f)));
  return out;
}

type SessionWrites = {
  pending: Set<Promise<void>>;
  seq: number;
  generation: number;
  /** The unread counts each write not finished took, and how often the session was stopped ({@link flushUnread}). */
  unread: Set<ReadonlyMap<string, number>>;
  stops: number;
};

const SEP = '\u0000'; // a null byte never appears in a session name or JID, so the join cannot collide

/** The `updatedAt` of a row that holds an unread count alone: every write of a state dates its row, and none has. */
const NO_STATE = new Date(0);

/**
 * How long a changed unread count waits to be written with the others, which is what a crash can lose: a busy session
 * costs a few statements each time, not one per message. A refused write waits longer for its next try, as one on
 * SQLite can hold the event loop for the whole busy timeout.
 */
export const UNREAD_WRITE_DELAY_MS = 5_000;
const UNREAD_RETRY_DELAY_MS = 30_000;
/** How many chats one statement of that write names. */
const UNREAD_WRITE_CHATS = 500;

// One global LRU across all sessions, default 5000, matching the other engine maps. A
// many-session deployment with large chat lists should raise BAILEYS_CHAT_STATE_CACHE_MAX; an evicted
// row stays persisted and both paths read-through on a miss (the read warms lazily, the write merges
// the patch onto the persisted row), so eviction costs a re-read, never data loss. The first read of an
// evicted row still answers undefined, so the chat list shows that chat's live record once; the first
// eviction is logged for that reason.
export const CHAT_STATE_CACHE_DEFAULT = 5000;

/**
 * Backs the Baileys `muted`/`archived`/`pinned` chat fields with the persisted {@link ChatState} table.
 * The read is synchronous (the chat list cannot await a query), so the table is loaded into an in-memory
 * map on boot and kept warm by write-through. Live `chats.update` mutations update it (an unmute arrives
 * as `muteEndTime: null` and correctly clears); a fresh process rehydrates from the table, which is why
 * a chat muted before a restart still reads muted afterwards. What a chat holds unread is kept in the same
 * table and not in the map: an engine reads it once, at its start, and notes each change here
 * ({@link rememberUnread}).
 */
@Injectable()
export class ChatStateStoreService implements ChatStateStore, OnModuleInit {
  private readonly logger = createLogger('ChatStateStore');
  private readonly states = new Map<string, ChatStateValue>();
  /** Repository fallbacks in flight, one per key, so a hot miss path can't stack duplicate queries. */
  private readonly pendingLookups = new Set<string>();
  /**
   * Keys the table has no row for, so a chat never muted, archived or pinned (most of them) is not
   * queried again on every chat-list read. Kept apart from `states` so it never evicts a real row;
   * bounded by the same cap, and a key leaves it the moment a state is indexed for it. Only consulted
   * for a session that is not in {@link completeSessions}.
   */
  private readonly absent = new Set<string>();
  /**
   * Sessions whose every persisted row is in `states`, so a miss there means "no row" without a query.
   * Proving absence key by key instead cost one query per never-muted chat per start, and once the
   * chats across sessions outgrew the cap the FIFO `absent` set cycled and every chat list queried
   * once per chat. A session joins after an untruncated load no write overlapped, and leaves when one
   * of its rows is evicted or a write could not be indexed; every other write indexes before it
   * persists, so the mark stays true.
   */
  private readonly completeSessions = new Set<string>();
  /** Bumped by every write that indexes or persists, so a load can tell a write overlapped its read. */
  private writeSeq = 0;
  /**
   * Per session: its writes queued or running, a count bumped like {@link writeSeq} by its own writes
   * only, so a refresh is not held up by another session's traffic, and the generation the live
   * unlink's {@link clearSession} bumps, so a write queued before it cannot re-create a row after it.
   */
  private readonly sessionWrites = new Map<string, SessionWrites>();
  private warnedEviction = false;
  private readonly maxEntries: number;
  /**
   * One write chain per chat, so each remember() merges onto the state the previous one left. A fold
   * holds the chains of its twins as well (see {@link enqueue}).
   */
  private readonly writes = new KeyedMutationQueue();
  /**
   * A load (reload, refreshSession, a read-through) reads the table while writes go on, so its rows can
   * be older than a change made after the read began. `inFlight` counts a chat's writes and forgets
   * queued or running. Each one, as it settles, and every unlink of a session takes the next `touchSeq`
   * and is recorded in `touched` under the chat's key (the session's prefix, for an unlink). A load
   * notes `touchSeq` before it reads and, when the answer comes, skips any row {@link changedSince}
   * flags. `touched` is bounded by the cache cap: when full it is dropped and `touchedFloor` makes every
   * load begun before then distrust all of its rows, which only costs those chats another read.
   */
  private readonly inFlight = new Map<string, number>();
  private touchSeq = 0;
  private touchedFloor = 0;
  private readonly touched = new Map<string, number>();
  /** The `updatedAt` of the last write, so the next one never shares it (see {@link stamp}). */
  private lastStamp = 0;
  /** The unread counts noted and not written yet, by session and chat. */
  private readonly unread = new Map<string, Map<string, number>>();
  private unreadTimer?: NodeJS.Timeout;
  private unreadRefused = false;

  constructor(
    @InjectRepository(ChatState, 'data')
    private readonly repo: Repository<ChatState>,
  ) {
    this.maxEntries = resolveNonNegativeIntEnv(process.env.BAILEYS_CHAT_STATE_CACHE_MAX, CHAT_STATE_CACHE_DEFAULT);
  }

  async onModuleInit(): Promise<void> {
    await this.reload();
  }

  async reload(): Promise<void> {
    const seq = this.writeSeq;
    const idle = this.writes.size === 0;
    const since = this.touchSeq;
    // Dropped before the read, as refreshSession does: a restore may have replaced the table, so if
    // the read fails, every chat not cached must read through rather than trust a stale mark.
    this.completeSessions.clear();
    this.absent.clear();
    try {
      const rows = await this.repo.find({
        where: { updatedAt: MoreThan(NO_STATE) },
        order: { updatedAt: 'DESC' },
        take: this.maxEntries > 0 ? this.maxEntries : undefined,
      });
      this.states.clear();
      this.absent.clear();
      this.completeSessions.clear();
      // Oldest first, so the newest row ends at the most-recent end of the LRU rather than the first
      // one evicted (the query is DESC only so `take` keeps the newest rows).
      let skipped = false;
      for (const row of [...rows].reverse()) {
        const k = this.key(row.sessionId, row.chatId);
        if (!this.visible(row)) continue;
        if (this.changedSince(k, since)) skipped = true;
        else this.index(k, fromRow(row));
      }
      if (this.loadWasWhole(rows.length, idle && this.writeSeq === seq && this.writes.size === 0 && !skipped)) {
        for (const row of rows) this.completeSessions.add(row.sessionId);
      }
      this.logger.log(
        `Loaded ${rows.length} chat states into cache${this.maxEntries ? ` (cap ${this.maxEntries})` : ''}`,
      );
      for (const [sessionId, writes] of this.sessionWrites) {
        if (writes.pending.size === 0) this.sessionWrites.delete(sessionId);
      }
    } catch (err) {
      this.logger.warn(`Could not preload chat states: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  get(sessionId: string, chatId: string): ChatStateValue | undefined {
    const k = this.key(sessionId, chatId);
    if (this.states.has(k)) {
      const value = this.states.get(k)!;
      this.states.delete(k); // LRU touch: re-insert at the most-recent end
      this.states.set(k, value);
      return value;
    }
    if (!this.completeSessions.has(sessionId) && !this.absent.has(k)) this.warmFromTable(k, sessionId, chatId);
    return undefined;
  }

  chatIds(sessionId: string): string[] {
    const prefix = `${sessionId}${SEP}`;
    return [...this.states.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
  }

  /**
   * Serialized per chat: the caller does not await, so two patches for an uncached chat would otherwise
   * both merge onto the same pre-change row and the later full-row write would drop the earlier patch.
   */
  remember(sessionId: string, chatId: string, patch: Partial<ChatStateValue>, create = true): Promise<void> {
    const k = this.key(sessionId, chatId);
    const generation = this.writesOf(sessionId).generation;
    return this.enqueue(sessionId, [k], async () => {
      await this.applyPatch(k, sessionId, chatId, patch, generation, create);
    });
  }

  fold(
    sessionId: string,
    chatId: string,
    twins: string[],
    patch: Partial<ChatStateValue>,
    create = true,
  ): Promise<void> {
    const k = this.key(sessionId, chatId);
    const generation = this.writesOf(sessionId).generation;
    const keys = [...new Set([k, ...twins.map(twin => this.key(sessionId, twin))])];
    return this.enqueue(sessionId, keys, () => this.applyFold(k, sessionId, chatId, twins, patch, generation, create));
  }

  /**
   * Queues work on the write chain of each key and counts it under the session until it settles. The
   * work starts once it is first in line on all of them and holds them until it ends. Every chain is
   * joined in this one synchronous step, so they all order their work alike and two works sharing
   * chains can never each wait for the other; the work itself must not queue on a chain it holds.
   */
  private enqueue(sessionId: string, keys: string[], work: () => Promise<void>): Promise<void> {
    const { pending } = this.writesOf(sessionId);
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const turns = keys.map(k => {
      this.inFlight.set(k, (this.inFlight.get(k) ?? 0) + 1);
      return new Promise<void>(turn =>
        this.writes.enqueue(k, () => {
          turn();
          return held;
        }),
      );
    });
    // Settled inside the chains, before the work counts as done, so a load never sees the chat idle
    // without also seeing the change.
    const done = Promise.all(turns).then(() =>
      work().finally(() => {
        for (const k of keys) this.settled(k);
        release();
      }),
    );
    pending.add(done);
    const settle = () => pending.delete(done);
    done.then(settle, settle);
    return done;
  }

  /**
   * The `updatedAt` of a write: the clock, or one millisecond past the previous write when the clock has
   * not moved past it. Twin rows rank by it and a tie goes to the phone row, so a write of a twin made in
   * the same millisecond as one of the phone row would rank older however late it came. A burst of
   * writes runs it ahead of the clock by its writes beyond one per millisecond, until the clock catches up.
   * A lead of more than a minute is no burst (5000 writes at once lead by about 4 s) but the clock set
   * back, and the stamp follows the clock again: kept, it would date every later write up to that far
   * ahead, past a twin row a restarted process or another node writes in the meantime.
   */
  private stamp(): Date {
    const now = Date.now();
    this.lastStamp = this.lastStamp - now > 60_000 ? now : Math.max(now, this.lastStamp + 1);
    return new Date(this.lastStamp);
  }

  private writesOf(sessionId: string): SessionWrites {
    let writes = this.sessionWrites.get(sessionId);
    if (!writes) {
      writes = { pending: new Set(), seq: 0, generation: 0, unread: new Set(), stops: 0 };
      this.sessionWrites.set(sessionId, writes);
    }
    return writes;
  }

  /** True once {@link clearSession} ran after the write was queued: it must neither index nor persist. */
  private cleared(sessionId: string, generation: number): boolean {
    return this.sessionWrites.get(sessionId)?.generation !== generation;
  }

  private bumpWriteSeq(sessionId: string): void {
    this.writeSeq++;
    this.writesOf(sessionId).seq++;
  }

  /** One write or forget of the chat is over: it no longer counts as in flight, and the chat has changed. */
  private settled(k: string): void {
    const left = (this.inFlight.get(k) ?? 1) - 1;
    if (left > 0) this.inFlight.set(k, left);
    else this.inFlight.delete(k);
    this.touch(k);
  }

  /** Records a change to the chat `key`, or to a whole session when it is the session's prefix. */
  private touch(key: string): void {
    const cap = this.maxEntries || CHAT_STATE_CACHE_DEFAULT;
    if (this.touched.size >= cap) {
      this.touched.clear();
      this.touchedFloor = this.touchSeq;
    }
    this.touched.set(key, ++this.touchSeq);
  }

  /**
   * Whether the row a load read for chat `k` may be older than the chat's state: a write or forget of
   * it is under way, or it, or its session, changed after the load began at `since`.
   */
  private changedSince(k: string, since: number): boolean {
    if (this.inFlight.has(k)) return true;
    const last = (key: string): number => this.touched.get(key) ?? this.touchedFloor;
    return last(k) > since || last(k.slice(0, k.indexOf(SEP) + 1)) > since;
  }

  /**
   * The rows merge by {@link mergeTwinStates}, and each row is read from the table when the cache does
   * not hold it: a key the cache lacks may still have a newer row on disk, so a cached twin alone must
   * not win. When a read fails the merge cannot be told, so only the patch is applied and the twins stay;
   * they stay too when the merged row could not be written, or they would be its only copy on disk.
   */
  private async applyFold(
    k: string,
    sessionId: string,
    chatId: string,
    twins: string[],
    patch: Partial<ChatStateValue>,
    generation: number,
    create: boolean,
  ): Promise<void> {
    const rows: ChatStateValue[] = [];
    const found: string[] = [];
    try {
      const own = await this.peek(k, sessionId, chatId);
      if (own) rows.push(own);
      for (const twin of twins) {
        const v = await this.peek(this.key(sessionId, twin), sessionId, twin);
        if (!v) continue;
        found.push(twin);
        rows.push(v);
      }
    } catch {
      await this.applyPatch(k, sessionId, chatId, patch, generation, create);
      return;
    }
    if (!found.length) {
      await this.applyPatch(k, sessionId, chatId, patch, generation, create);
      return;
    }
    // Only the fields some row observed are carried, so the folded row still tells them from defaults.
    const merged = mergeTwinStates(rows)!;
    const base = Object.fromEntries(FIELDS.filter(f => saw(merged, f)).map(f => [f, merged[f]]));
    if (await this.applyPatch(k, sessionId, chatId, { ...base, ...patch }, generation)) {
      if (this.cleared(sessionId, generation)) return;
      // Deleted here, not through forget(), which would queue behind this fold on the chains it holds.
      await Promise.all(
        found.map(twin => {
          const tk = this.key(sessionId, twin);
          this.states.delete(tk);
          this.markAbsent(tk);
          return this.drop(sessionId, twin, generation);
        }),
      );
    }
  }

  /**
   * The row as the table holds it: the cache when it has the key or knows it absent, else a query. The
   * fold holds the chain of every key it reads, so no write or forget of the chat lands between the read
   * and its answer, and a miss is recorded like a listing's, or every fold of a lid-addressed chat would
   * query its twin again.
   */
  private async peek(k: string, sessionId: string, chatId: string): Promise<ChatStateValue | undefined> {
    const cached = this.states.get(k);
    if (cached || this.completeSessions.has(sessionId) || this.absent.has(k)) return cached;
    const found = await this.repo.findOne({ where: { sessionId, chatId } });
    const row = found && this.visible(found) ? found : null;
    if (!row && !this.states.has(k)) this.markAbsent(k);
    return row ? fromRow(row) : undefined;
  }

  /** True once the table holds the result: written, or already equal to it. */
  private async applyPatch(
    k: string,
    sessionId: string,
    chatId: string,
    patch: Partial<ChatStateValue>,
    generation: number,
    create = true,
  ): Promise<boolean> {
    if (this.cleared(sessionId, generation)) return false;
    // The merge base must be the CURRENT state, not DEFAULT_STATE, or a partial `chats.update` (Baileys
    // emits single-field patches, e.g. `{ pinned }` alone) would reset the columns it omits. On a cache
    // miss the persisted row is that base: the read path warms lazily, but the write path upserts every
    // column, so it has to read-through first or a lone pin update on an evicted muted chat wipes its
    // mute. A row absent from the table resolves to DEFAULT_STATE, which is the correct base for a chat
    // whose state has never been persisted. A read that FAILS is not an absent row: with no base to
    // merge onto, only the patched columns are written (see persistBlind) and the cache stays cold, so
    // the next read warms from the table instead of from a guess.
    let existing = this.states.get(k);
    if (!existing) {
      // A patch that may not create a row and only restates defaults has nothing to write for a chat
      // with no row; the table and the absent set answer that without a query where they can.
      const restatesDefaults =
        !create && FIELDS.every(f => !Object.hasOwn(patch, f) || valueOf(patch, f) === DEFAULT_STATE[f]);
      if (restatesDefaults && (this.completeSessions.has(sessionId) || this.absent.has(k))) return true;
      let row: ChatState | null;
      try {
        row = await this.repo.findOne({ where: { sessionId, chatId } });
        if (row && !this.visible(row)) row = null;
      } catch {
        if (this.cleared(sessionId, generation)) return false;
        // Persisted but not indexed, so the session's cache no longer holds all of its rows.
        this.bumpWriteSeq(sessionId);
        this.completeSessions.delete(sessionId);
        const ok = await this.persistBlind(sessionId, chatId, patch, !restatesDefaults, generation);
        this.absent.delete(k);
        return ok;
      }
      if (this.cleared(sessionId, generation)) return false;
      if (!row && restatesDefaults) {
        this.markAbsent(k);
        return true;
      }
      existing = row ? fromRow(row) : { ...DEFAULT_STATE, observed: [] };
    }
    // Every patched field is recorded as observed, on a new row and on a legacy one alike, so a lone
    // unpin still writes: it has to outweigh an older pin on a twin row of the chat.
    const existingRow = existing;
    const observed = FIELDS.filter(f => saw(existingRow, f) || Object.hasOwn(patch, f));
    const next: ChatStateValue = { ...existing, ...patch, updatedAt: existing.updatedAt, observed };
    if (
      FIELDS.every(f => valueOf(existingRow, f) === valueOf(next, f) && saw(existingRow, f) === observed.includes(f))
    ) {
      this.index(k, next); // warm the cache even on a no-op so the next read is a hit
      return true; // nothing changed against the current state; skip the write that would just churn updatedAt
    }
    const at = this.stamp();
    next.updatedAt = at.getTime();
    this.bumpWriteSeq(sessionId);
    this.index(k, next);
    const persisted = await this.persist(sessionId, chatId, next, at, generation);
    if (!persisted) {
      // The value was never stored, so a later patch equal to it must not be read as a no-op, nor a fold
      // delete its twins on the strength of it: the next write reads the table again.
      this.states.delete(k);
      this.completeSessions.delete(sessionId);
    }
    return persisted;
  }

  private async persist(
    sessionId: string,
    chatId: string,
    values: Partial<ChatStateValue>,
    at: Date,
    generation: number,
  ): Promise<boolean> {
    const columns: Record<string, unknown> = { ...values, observed: values.observed?.join(',') };
    delete columns.updatedAt;
    // The row can be one an unlinked account left, whose count must not pass to the next one with it.
    if (this.clearedUpTo.has(sessionId)) columns.unreadCount = null;
    try {
      await this.repo.upsert({ sessionId, chatId, ...columns, updatedAt: at }, ['sessionId', 'chatId']);
      return true;
    } catch (err) {
      if (isDatabaseUnavailable(err) && !this.cleared(sessionId, generation)) {
        this.refusedWrite?.({ sessionId, chatId, columns, create: true, at: at.getTime() });
      }
      this.logger.warn(
        `Failed to persist chat state for ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Writes the patched columns when the row could not be read. A new row records what the patch
   * carried, like any new row, or its unset columns would read as observed defaults; an existing row
   * keeps its own observed list. `create` false only updates a row that exists.
   */
  private async persistBlind(
    sessionId: string,
    chatId: string,
    patch: Partial<ChatStateValue>,
    create: boolean,
    generation: number,
  ): Promise<boolean> {
    const carried = FIELDS.filter(f => Object.hasOwn(patch, f));
    const columns = Object.fromEntries(carried.map(f => [f, patch[f]]));
    const updatedAt = this.stamp();
    const observed = carried.join(',');
    try {
      if (create) {
        await this.repo
          .createQueryBuilder()
          .insert()
          .values({ sessionId, chatId, ...columns, observed, updatedAt })
          .orIgnore()
          .execute();
      }
      await this.repo.update({ sessionId, chatId }, { ...columns, updatedAt });
      return true;
    } catch (err) {
      if (isDatabaseUnavailable(err) && !this.cleared(sessionId, generation)) {
        this.refusedWrite?.({ sessionId, chatId, columns, create, observed, at: updatedAt.getTime() });
      }
      this.logger.warn(
        `Failed to persist chat state for ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Fences the session's writes first: one queued before the unlink skips its write, and the delete
   * waits for any already writing, so none can land after it and hand the old account's chat to the
   * next one. The clear of an unlinked account kept for later (`before`) fences nothing: the writes it
   * meets are the next account's.
   */
  async clearSession(sessionId: string, before?: Date): Promise<void> {
    // An unlink (`before`) hides the rows it deletes until the delete lands, which a database that refused it runs
    // again later: rows the next account writes meanwhile stay, and it is handed none of the old ones.
    if (before) this.hideUpTo(sessionId, before);
    const writes = this.writesOf(sessionId);
    if (!before) {
      writes.generation++;
      this.unread.delete(sessionId);
    }
    await Promise.allSettled([...writes.pending]);
    // Whole once every row went: then the empty cache still holds all of them, and a miss needs no query.
    let whole = false;
    try {
      await this.repo.delete(before ? { sessionId, updatedAt: LessThanOrEqual(before) } : { sessionId });
      whole = !before;
      // Compared by time: the clear kept for later hands over a Date of its own.
      if (!before || this.clearedUpTo.get(sessionId)?.getTime() === before.getTime()) {
        this.clearedUpTo.delete(sessionId);
      }
      if (this.sessionWrites.get(sessionId) === writes && writes.pending.size === 0) {
        this.sessionWrites.delete(sessionId);
      }
    } finally {
      // Evicted after the delete, so a read-through that raced it cannot leave a deleted row cached; and when the
      // delete fails, so the old account's states are not served from the cache either.
      const prefix = `${sessionId}${SEP}`;
      for (const k of [...this.states.keys()]) {
        if (k.startsWith(prefix)) this.states.delete(k);
      }
      // Else the rows the next account wrote since are left, or every row when the delete failed: read from the table.
      if (!whole) this.completeSessions.delete(sessionId);
      // And noted, for a load whose read ran before the delete and is answered after these entries go.
      this.touch(prefix);
    }
  }

  /**
   * Drop what this process keeps in memory for a session whose row is gone, rows included (a committed delete, or an
   * import that replaced the table without it): that all its rows are cached, the hide of an unlink kept for later, and
   * its write count while no write is under way. The rows cached stay until the cap evicts them. Never for a session
   * that still exists.
   */
  forgetSession(sessionId: string): void {
    this.completeSessions.delete(sessionId);
    this.clearedUpTo.delete(sessionId);
    this.unread.delete(sessionId);
    if (this.sessionWrites.get(sessionId)?.pending.size === 0) this.sessionWrites.delete(sessionId);
  }

  /** Read a session's rows written up to `upTo` as absent, until clearSession deletes them (an unlink kept for later). */
  hideUpTo(sessionId: string, upTo: Date): void {
    for (const hides of [this.clearedUpTo, ...this.watchedHides]) {
      const hidden = hides.get(sessionId);
      if (!hidden || hidden < upTo) hides.set(sessionId, upTo);
    }
  }

  /**
   * Where a write the database could not take is handed, as data, to be kept and replayed (see replayWrite). Not one an
   * unlink fenced while it was written: the session dropped what it kept for that account before the unlink's clear.
   */
  onRefusedWrite(listener: (write: KeptChatStateWrite) => void): void {
    this.refusedWrite = listener;
  }

  private refusedWrite?: (write: KeptChatStateWrite) => void;

  /**
   * A write the database refused, replayed once it answers: over a row stamped before it only, so a newer live write
   * stands, and as a new row where none is (when the write may create one). A write the unlinked account made, hidden
   * until its clear lands or fenced by a session clear, is not replayed. Serialized per chat with live writes, folds,
   * and forgets. Throws while the database still fails.
   */
  replayWrite(write: KeptChatStateWrite): Promise<void> {
    const { sessionId, chatId, columns, create, at } = write;
    const initialHidden = this.clearedUpTo.get(sessionId);
    if (initialHidden && at <= initialHidden.getTime()) return Promise.resolve();
    const k = this.key(sessionId, chatId);
    const generation = this.writesOf(sessionId).generation;
    return this.enqueue(sessionId, [k], async () => {
      if (this.cleared(sessionId, generation)) return;
      const hidden = this.clearedUpTo.get(sessionId);
      if (hidden && at <= hidden.getTime()) return;
      const updatedAt = new Date(at);
      let touchedDb = false;
      try {
        touchedDb = true;
        if (create) {
          await this.repo
            .createQueryBuilder()
            .insert()
            .values({
              sessionId,
              chatId,
              ...(write.observed !== undefined ? { observed: write.observed } : {}),
              ...columns,
              updatedAt,
            })
            .orIgnore()
            .execute();
        }
        await this.repo.update({ sessionId, chatId, updatedAt: LessThan(updatedAt) }, { ...columns, updatedAt });
      } finally {
        if (touchedDb) {
          // What the cache holds of the chat may be what the write replaced: drop any cached value or absence mark
          // and fence overlapping reads so the next read warms the replayed row from the table.
          this.bumpWriteSeq(sessionId);
          this.states.delete(k);
          this.absent.delete(k);
          this.completeSessions.delete(sessionId);
          this.touch(k);
        }
      }
    });
  }

  /**
   * Whether a row read raw from the table (a backup) is one an unlinked account left, by every clear kept from this
   * call until the returned function is called. A backup watches while its snapshot is taken: a clear kept before, or
   * kept and run meanwhile, or landing during the download, which deletes from the live table only, does not let
   * through the rows the snapshot holds. A row's stamp is read as the ORM reads it for an entity, so it compares as
   * the reads of this store do.
   */
  watchRawRowHider(): () => (row: { sessionId?: unknown; updatedAt?: unknown }) => boolean {
    const kept = new Map(this.clearedUpTo);
    this.watchedHides.add(kept);
    return () => {
      this.watchedHides.delete(kept);
      return row => {
        const hidden = typeof row.sessionId === 'string' ? kept.get(row.sessionId) : undefined;
        if (!hidden) return false;
        const column = this.repo.metadata.findColumnWithPropertyName('updatedAt');
        const stamp: unknown = column
          ? this.repo.manager.connection.driver.prepareHydratedValue(row.updatedAt, column)
          : row.updatedAt;
        return new Date(stamp as string | number | Date).getTime() <= hidden.getTime();
      };
    };
  }

  // Up to when an unlinked account's rows read as absent, by session, until clearSession deletes them.
  private readonly clearedUpTo = new Map<string, Date>();
  /** The clears each running watch of watchRawRowHider has seen. */
  private readonly watchedHides = new Set<Map<string, Date>>();

  /** Whether a row read holds a state of the account linked now: not an unlinked one's, nor an unread count alone. */
  private visible(row: ChatState): boolean {
    const hidden = this.clearedUpTo.get(row.sessionId) ?? NO_STATE;
    return !row.updatedAt || new Date(row.updatedAt).getTime() > hidden.getTime();
  }

  /**
   * Queued behind each chat's pending writes, so a patch still in flight cannot re-create the row. The
   * cache drops the chat at once and knows it absent, so a listing in the meantime neither shows it nor
   * warms it back from the table; the drop repeats after the delete for a patch queued ahead of it.
   */
  async forget(sessionId: string, chatIds: string[]): Promise<void> {
    const generation = this.writesOf(sessionId).generation;
    await Promise.all(
      chatIds.map(chatId => {
        const k = this.key(sessionId, chatId);
        this.states.delete(k);
        this.markAbsent(k);
        return this.enqueue(sessionId, [k], () => this.drop(sessionId, chatId, generation));
      }),
    );
  }

  /** Deletes the chat's row; run with the chat's write chain held. */
  private async drop(sessionId: string, chatId: string, generation: number): Promise<void> {
    if (this.cleared(sessionId, generation)) return;
    const k = this.key(sessionId, chatId);
    try {
      await this.repo.delete({ sessionId, chatId });
      if (this.cleared(sessionId, generation)) return;
      this.markAbsent(k);
    } catch (err) {
      this.logger.warn(
        `Failed to forget chat state for ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (this.cleared(sessionId, generation)) return;
    this.states.delete(k);
  }

  /**
   * Replaces the session's cached rows, the ones known absent included, with what the table holds now,
   * so the first chat list after a start already reads it; a row changed or deleted while another node
   * held the session would otherwise stay cached. Awaited before the socket opens: dropping the entries
   * and warming them lazily instead would serve that first list from the live record, which carries no
   * mute, archive or pin after a reconnect. A failed read keeps the cached rows, which are no worse
   * than before, and only makes the absent ones read through again.
   */
  async refreshSession(sessionId: string): Promise<void> {
    const prefix = `${sessionId}${SEP}`;
    const writes = this.writesOf(sessionId);
    const seq = writes.seq;
    const idle = writes.pending.size === 0;
    const since = this.touchSeq;
    this.completeSessions.delete(sessionId);
    let rows: ChatState[] | undefined;
    try {
      rows = await this.repo.find({
        where: { sessionId, updatedAt: MoreThan(NO_STATE) },
        order: { updatedAt: 'DESC' },
        take: this.maxEntries > 0 ? this.maxEntries : undefined,
      });
    } catch (err) {
      this.logger.warn(
        `Could not refresh chat states for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    for (const k of [...this.absent]) {
      if (k.startsWith(prefix)) this.absent.delete(k);
    }
    if (!rows) return;
    // Dropped again here, as reload does: a refresh begun later may have marked the session complete
    // while this read was out, and dropping the entries below leaves the cache short of its rows.
    this.completeSessions.delete(sessionId);
    for (const k of [...this.states.keys()]) {
      if (k.startsWith(prefix)) this.states.delete(k);
    }
    let skipped = false;
    for (const row of [...rows].reverse()) {
      // Oldest first, as in reload.
      const k = this.key(sessionId, row.chatId);
      if (!this.visible(row)) continue;
      if (this.changedSince(k, since)) skipped = true;
      else this.index(k, fromRow(row));
    }
    // Marked after the loop: indexing these rows can evict other sessions' keys, never this one's.
    // Only this session's writes can leave its keys out of the load, so another session's do not count.
    if (
      this.loadWasWhole(
        rows.length,
        idle &&
          this.sessionWrites.get(sessionId) === writes &&
          writes.seq === seq &&
          writes.pending.size === 0 &&
          !skipped,
      )
    ) {
      this.completeSessions.add(sessionId);
    }
  }

  async unreadCounts(sessionId: string): Promise<UnreadCount[]> {
    // What an earlier engine left noted goes first. What the table refuses again stays noted, newer than its row.
    await this.flushUnread(sessionId);
    const rows = this.clearedUpTo.has(sessionId)
      ? []
      : await this.repo.find({
          select: { chatId: true, unreadCount: true },
          where: { sessionId, unreadCount: Not(IsNull()) },
        });
    const counts = new Map(rows.map(row => [row.chatId, row.unreadCount]));
    for (const [chatId, count] of this.unread.get(sessionId) ?? []) counts.set(chatId, count);
    return [...counts].flatMap(([chatId, unreadCount]) => (unreadCount ? [{ chatId, unreadCount }] : []));
  }

  /**
   * How a write of unread counts learns that this node holds the session no more, and that another counts, or counted: a
   * node that stood still or lost the database for a while still has counts to write when it comes back, before it knows
   * of the loss.
   */
  askClaimGone(ask: (sessionId: string) => Promise<boolean>): void {
    this.claimGone = ask;
  }

  private claimGone?: (sessionId: string) => Promise<boolean>;

  rememberUnread(sessionId: string, chatId: string, unreadCount: number): void {
    const noted = this.unread.get(sessionId) ?? new Map<string, number>();
    this.unread.set(sessionId, noted.set(chatId, unreadCount));
    this.scheduleUnread(UNREAD_WRITE_DELAY_MS);
  }

  /** One timer at a time, started by the first change it waits for, so no session can put the write off. */
  private scheduleUnread(delayMs: number): void {
    this.unreadTimer ??= setTimeout(() => {
      // A shutdown closes the database once every session wrote its last counts: nothing can take one noted since.
      if (!this.repo.manager.connection.isInitialized) return void (this.unreadTimer = undefined);
      void Promise.all([...this.unread.keys()].map(sessionId => this.flushUnread(sessionId))).then(() => {
        this.unreadTimer = undefined;
        if (this.unread.size) this.scheduleUnread(this.unreadRefused ? UNREAD_RETRY_DELAY_MS : UNREAD_WRITE_DELAY_MS);
      });
    }, delayMs);
    this.unreadTimer.unref();
  }

  async flushUnread(sessionId: string, last = false): Promise<void> {
    const writes = this.writesOf(sessionId);
    if (last) writes.stops++;
    const noted = this.unread.get(sessionId);
    const held = this.clearedUpTo.has(sessionId);
    if (noted && (last || !held)) this.unread.delete(sessionId);
    if (noted && !held) {
      // Taken now, for the chats' write chains: a count noted from here on belongs after what is queued on its chat by
      // then, as after the deletion a new message re-creates it from.
      const { generation, stops } = writes;
      const keys = [...noted.keys()].map(chatId => this.key(sessionId, chatId));
      writes.unread.add(noted);
      void this.enqueue(sessionId, keys, () =>
        this.writeUnread(sessionId, noted, generation, last ? undefined : stops).finally(() =>
          writes.unread.delete(noted),
        ),
      );
    }
    await Promise.allSettled([...writes.pending]);
  }

  /**
   * Writes the counts taken. What the table refuses is noted again, but for a chat a later write took, under anything
   * noted since, and goes with the next write: never to the recovery queue, whose place the messages received meanwhile
   * need. Not once the session stopped, whose other `stops` this write saw: another node may count by then. Held back
   * while the rows of an unlinked account wait to be cleared, which would take the next account's counts with them.
   */
  private async writeUnread(
    sessionId: string,
    counts: ReadonlyMap<string, number>,
    generation: number,
    stops: number | undefined,
  ): Promise<void> {
    if (this.cleared(sessionId, generation)) return;
    const writes = this.writesOf(sessionId);
    const noteAgain = (): boolean => {
      if (writes.stops !== stops) return false;
      const later = [...writes.unread].filter(other => other !== counts);
      const left = [...counts].filter(([chatId]) => !later.some(other => other.has(chatId)));
      if (left.length) this.unread.set(sessionId, new Map([...left, ...(this.unread.get(sessionId) ?? [])]));
      return true;
    };
    if (this.clearedUpTo.has(sessionId)) return void noteAgain();
    try {
      if (await this.claimGone?.(sessionId)) return;
      await this.persistUnread(sessionId, counts);
      this.unreadRefused = false;
    } catch (err) {
      if (this.cleared(sessionId, generation)) return;
      this.unreadRefused = true;
      const lost = noteAgain() ? '' : ', which are lost with the stop';
      this.logger.warn(
        `Failed to persist unread counts of ${counts.size} chats${lost}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  /**
   * The count alone is written, and the row's date left as it is: it ranks the rows of a person's two spellings, and
   * tells a kept write of the state from a newer one. A chat with no row gets one that holds nothing else, which goes
   * with its count.
   */
  private async persistUnread(sessionId: string, counts: ReadonlyMap<string, number>): Promise<void> {
    const chatsOf = new Map<number, string[]>();
    for (const [chatId, count] of counts) {
      const chats = chatsOf.get(count);
      if (chats) chats.push(chatId);
      else chatsOf.set(count, [chatId]);
    }
    for (const [count, all] of chatsOf) {
      for (let i = 0; i < all.length; i += UNREAD_WRITE_CHATS) {
        const chatIds = all.slice(i, i + UNREAD_WRITE_CHATS);
        const chats = { sessionId, chatId: In(chatIds) };
        const { affected } = await this.repo.update(chats, {
          unreadCount: count || null,
          updatedAt: () => '"updatedAt"',
        });
        if (!count) await this.repo.delete({ ...chats, updatedAt: NO_STATE });
        else if (affected !== chatIds.length) {
          await this.repo
            .createQueryBuilder()
            .insert()
            .values(chatIds.map(chatId => ({ sessionId, chatId, unreadCount: count, updatedAt: NO_STATE })))
            .orIgnore()
            .updateEntity(false)
            .execute();
        }
      }
    }
  }

  async forgetUnread(sessionId: string): Promise<void> {
    this.unread.delete(sessionId);
    await Promise.allSettled([...this.writesOf(sessionId).pending]);
    await this.repo.update(
      { sessionId, unreadCount: Not(IsNull()) },
      { unreadCount: null, updatedAt: () => '"updatedAt"' },
    );
    await this.repo.delete({ sessionId, updatedAt: NO_STATE });
  }

  /**
   * True when a load holds every row it asked for and no write was in flight from the start of its read
   * to the end, and it set none of its rows aside as older than a change (`quiet`). A write in flight
   * during the read may be missing from `rows` while its key was just dropped from the cache, even one
   * that finished before the read did, and a row set aside is not cached, so the session cannot be
   * vouched for; skipping the mark only keeps the read-through path.
   */
  private loadWasWhole(count: number, quiet: boolean): boolean {
    return quiet && (this.maxEntries === 0 || count < this.maxEntries);
  }

  /** Warm a cache miss from the table. This lookup still returns undefined (the read cannot await); the next hits. */
  private warmFromTable(k: string, sessionId: string, chatId: string): void {
    if (this.pendingLookups.has(k)) return;
    this.pendingLookups.add(k);
    const since = this.touchSeq;
    void this.repo
      .findOne({ where: { sessionId, chatId } })
      .then(row => {
        // An answer older than a change to the chat is dropped, not cached and not read as "no row": the
        // next read asks again.
        if (this.states.has(k) || this.changedSince(k, since)) return;
        if (row && this.visible(row)) this.index(k, fromRow(row));
        else this.markAbsent(k);
      })
      .catch(() => undefined)
      .finally(() => this.pendingLookups.delete(k));
  }

  /**
   * Record that the table holds no row for this chat, bounded oldest-recorded first.
   *
   * Skipped when the cache cap is disabled (0): that mode leaves real state rows unbounded, while
   * absence marks grow on arbitrary chat ids queried against incomplete sessions and would otherwise
   * accumulate without bound.
   */
  private markAbsent(k: string): void {
    if (!this.maxEntries) return;
    this.absent.add(k);
    if (this.absent.size > this.maxEntries) {
      this.absent.delete(this.absent.values().next().value!);
    }
  }

  private index(k: string, value: ChatStateValue): void {
    this.absent.delete(k);
    this.states.delete(k); // re-insert so the entry moves to the most-recent end even on update
    this.states.set(k, value);
    this.evictIfOverCap();
  }

  private evictIfOverCap(): void {
    if (!this.maxEntries) return; // unbounded
    while (this.states.size > this.maxEntries) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      this.states.delete(oldest);
      this.completeSessions.delete(oldest.slice(0, oldest.indexOf(SEP)));
      if (!this.warnedEviction) {
        this.warnedEviction = true;
        this.logger.warn(
          `Chat state cache is full (${this.maxEntries}); raise BAILEYS_CHAT_STATE_CACHE_MAX so pin, mute and archive stay cached`,
        );
      }
    }
  }

  private key(sessionId: string, chatId: string): string {
    return `${sessionId}${SEP}${chatId}`;
  }
}
