import { writeBesideRestore } from '../../database/postgres-restore-lock';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThanOrEqual, Repository } from 'typeorm';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { WAMessage } from '@whiskeysockets/baileys';
import { BaileysStoredMessage } from './baileys-stored-message.entity';
import { BaileysMessageStore } from '../types/baileys.types';
import { createLogger } from '../../common/services/logger.service';
import { KeyedMutationQueue } from '../../common/utils/keyed-mutation-queue';
import { positiveIntFromEnv } from '../../common/utils/env-int';

/**
 * True when a write failed because the parent `sessions` row is absent (a foreign-key violation),
 * as opposed to any other persistence error. Covers SQLite (`SQLITE_CONSTRAINT[_FOREIGNKEY]`) and
 * Postgres (`23503`). TypeORM wraps the driver error in a QueryFailedError, so check both the
 * wrapper and `driverError`.
 */
function isMissingParentSessionError(err: unknown): boolean {
  const e = err as { code?: string; driverError?: { code?: string }; message?: string };
  const code = e?.driverError?.code ?? e?.code;
  if (code === '23503') {
    return true; // Postgres foreign_key_violation
  }
  const message = e?.message ?? '';
  if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) {
    return code === 'SQLITE_CONSTRAINT_FOREIGNKEY' || /FOREIGN KEY/i.test(message);
  }
  return /FOREIGN KEY constraint failed/i.test(message);
}

@Injectable()
export class BaileysMessageStoreService implements BaileysMessageStore {
  private readonly logger = createLogger('BaileysMessageStore');
  /** Sessions already warned about a missing parent row — keeps the orphan log to once per session. */
  private readonly orphanWarnedSessions = new Set<string>();
  /**
   * The most sessions the set above holds. The parent row is gone before the first warning, so no delete of it comes
   * after to clear an entry: the oldest leave past this, and one of them warns once more should its orphan write again.
   */
  private static readonly ORPHAN_WARNED_LIMIT = 1000;
  /**
   * Writes still in flight, by `${sessionId}:${waMessageId}`. A message is announced while its write
   * is still running, and whoever hears about it may look it up at once (a quoted reply, a reaction,
   * a read receipt). A read of an id held here waits for that write instead of reporting the message
   * missing. An entry lives exactly as long as its write, so the map only ever holds writes in flight.
   * A later write of the same id replaces the entry: it is queued behind every earlier one, so waiting
   * for it covers them too.
   */
  private readonly pendingWrites = new Map<string, Promise<void>>();
  /** Amortizes enforceLimit() checks under sustained write throughput (counts writes since last trim per session). */
  private static readonly ENFORCE_INTERVAL_WRITES = 100;
  private readonly writesSinceTrim = new Map<string, number>();
  /** One write chain per stored message, so a put and a later update of the same id land in call order. */
  private readonly writes = new KeyedMutationQueue();

  /** Lazily loaded @whiskeysockets/baileys module (ESM-only; loaded on first use, not at boot). */
  private baileysLib?: typeof BaileysLib;

  private async loadLib(): Promise<typeof BaileysLib> {
    return (this.baileysLib ??= await import('@whiskeysockets/baileys'));
  }

  constructor(
    @InjectRepository(BaileysStoredMessage, 'data')
    private readonly repo: Repository<BaileysStoredMessage>,
  ) {}

  /** Store a message; `createdAt` dates a copy written back later as when it was first written (now by default). */
  put(sessionId: string, msg: WAMessage, createdAt = new Date()): Promise<void> {
    const waMessageId = msg.key?.id;
    if (!waMessageId) {
      return Promise.resolve();
    }
    return this.track(sessionId, waMessageId, () => this.write(sessionId, waMessageId, msg, createdAt));
  }

  /**
   * Rewrite a stored message in place: `change` receives the stored copy and returns its replacement,
   * or null to leave the row as it is. An id the store does not hold stays absent, since there is no
   * original to change. Queued behind any put() of the same id already called, so a change that
   * arrives while the original's write is still in flight lands on top of it rather than under it.
   * createdAt is left alone: an edit or a delete is not a new message, and must not reset its age.
   */
  update(sessionId: string, messageId: string, change: (stored: WAMessage) => WAMessage | null): Promise<void> {
    if (!messageId) {
      return Promise.resolve();
    }
    return this.track(sessionId, messageId, async () => {
      // Read the row itself: this runs on the id's write chain, after every earlier write of the id, so
      // waiting on pendingWrites here would wait on this very write.
      const stored = await this.readStored(sessionId, messageId);
      const next = stored && change(stored);
      if (!next) {
        return;
      }
      const { BufferJSON } = await this.loadLib();
      await this.repo.update(
        { sessionId, waMessageId: messageId },
        { serializedMessage: JSON.stringify(next, BufferJSON.replacer) },
      );
    });
  }

  /**
   * Delete a stored message while `shouldRemove` accepts the copy held when the delete runs: a copy
   * written or rewritten since the caller looked is judged as it is now. An id the store does not hold
   * stays absent. Queued behind any put() or update() of the same id already called.
   */
  remove(sessionId: string, messageId: string, shouldRemove: (stored: WAMessage) => boolean): Promise<void> {
    if (!messageId) {
      return Promise.resolve();
    }
    return this.track(sessionId, messageId, async () => {
      const stored = await this.readStored(sessionId, messageId);
      if (stored && shouldRemove(stored)) {
        await this.repo.delete({ sessionId, waMessageId: messageId });
      }
    });
  }

  /**
   * Queue `work` on the id's write chain and register it as the id's in-flight write before returning,
   * so a read issued any time after put() or update() is called waits for it. `work` is called inside a
   * promise chain, so one that throws before returning its promise still settles the write.
   */
  private track(sessionId: string, messageId: string, work: () => Promise<void>): Promise<void> {
    const key = `${sessionId}:${messageId}`;
    const write = new Promise<void>((resolve, reject) =>
      this.writes.enqueue(key, () => Promise.resolve().then(work).then(resolve, reject)),
    );
    this.pendingWrites.set(key, write);
    // A later write of the same id replaced the entry and owns it now.
    const release = (): void => {
      if (this.pendingWrites.get(key) === write) this.pendingWrites.delete(key);
    };
    write.then(release, release);
    return write;
  }

  private async write(sessionId: string, waMessageId: string, msg: WAMessage, createdAt: Date): Promise<void> {
    const { BufferJSON } = await this.loadLib();
    const serializedMessage = JSON.stringify(msg, BufferJSON.replacer);
    // Idempotent: the same message arrives from the send return AND the messages.upsert echo.
    // createdAt is set explicitly so the stored value carries millisecond precision — matching the
    // :createdAt bound param used in enforceLimit(). Without this, SQLite's datetime('now') stores
    // second-precision (e.g. '…:11') while the JS Date bound serializes as '…:11.000', and SQLite
    // string-compares '…:11' < '…:11.000' = TRUE, causing every same-second row to be over-evicted
    // and the store to be wiped to ~0.
    try {
      await this.repo.upsert({ sessionId, waMessageId, serializedMessage, createdAt }, ['sessionId', 'waMessageId']);
    } catch (err) {
      if (isMissingParentSessionError(err)) {
        // Orphaned adapter: the sessions row was deleted/recreated (reconnect churn) while this
        // adapter kept emitting messages.upsert. There is no valid parent to store under, so drop
        // the write instead of throwing the FK error on every message (#319). Warn once per session
        // so the orphan stays visible without per-message log noise.
        if (!this.orphanWarnedSessions.has(sessionId)) {
          this.orphanWarnedSessions.add(sessionId);
          if (this.orphanWarnedSessions.size > BaileysMessageStoreService.ORPHAN_WARNED_LIMIT) {
            const [oldest] = this.orphanWarnedSessions;
            this.orphanWarnedSessions.delete(oldest);
          }
          this.logger.warn(
            `No parent session row for "${sessionId}" — skipping Baileys message store (orphaned/recreated session). ` +
              `reply/forward/react/delete-by-id will be unavailable for messages received under this id.`,
          );
        }
        return;
      }
      throw err; // a genuine persistence failure — let the adapter's catch surface it
    }
    const limit = positiveIntFromEnv('BAILEYS_MESSAGE_STORE_LIMIT', 5000);
    const prevWrites = this.writesSinceTrim.get(sessionId);
    const interval = Math.min(BaileysMessageStoreService.ENFORCE_INTERVAL_WRITES, Math.max(1, Math.floor(limit / 2)));
    const nextWrites = (prevWrites ?? 0) + 1;
    if (prevWrites === undefined || nextWrites >= interval) {
      this.writesSinceTrim.set(sessionId, 0);
      await this.enforceLimit(sessionId, limit);
    } else {
      this.writesSinceTrim.set(sessionId, nextWrites);
    }
  }

  async getMessage(sessionId: string, messageId: string): Promise<WAMessage | null> {
    // Baileys retry/poll paths can hand over a key with no id; treat that as not-found rather than
    // letting an undefined criterion reach the ORM (TypeORM 1.x throws; 0.3 matched an arbitrary row).
    if (!messageId) return null;
    await this.settled(sessionId, messageId);
    return this.readStored(sessionId, messageId);
  }

  private async readStored(sessionId: string, messageId: string): Promise<WAMessage | null> {
    const row = await this.repo.findOne({ where: { sessionId, waMessageId: messageId } });
    if (!row || !this.visible(row)) {
      return null;
    }
    const { BufferJSON } = await this.loadLib();
    return JSON.parse(row.serializedMessage, BufferJSON.reviver) as WAMessage;
  }

  async getMessages(sessionId: string, messageIds: string[]): Promise<WAMessage[]> {
    // One query for the whole batch: the read-receipt path resolves up to a hundred ids at a time,
    // and a findOne apiece would be a hundred sequential round trips for a single request.
    const ids = messageIds.filter(Boolean);
    if (ids.length === 0) {
      return [];
    }
    await Promise.all(ids.map(id => this.settled(sessionId, id)));
    const rows = (await this.repo.find({ where: { sessionId, waMessageId: In(ids) } })).filter(row =>
      this.visible(row),
    );
    if (rows.length === 0) {
      return [];
    }
    const { BufferJSON } = await this.loadLib();
    return rows.map(row => JSON.parse(row.serializedMessage, BufferJSON.reviver) as WAMessage);
  }

  /** Wait out an in-flight write of this id. A failed write is the writer's to report; the read goes ahead. */
  private async settled(sessionId: string, messageId: string): Promise<void> {
    await this.pendingWrites.get(`${sessionId}:${messageId}`)?.catch(() => undefined);
  }

  /**
   * Delete a session's rows, or (`before`, an unlink) those written up to that time: the rows of the next account to
   * link the session stay when the delete runs again later, once a database that refused it answers. Until it lands,
   * those rows read as absent, so the next account is handed none of them.
   */
  async clearSession(sessionId: string, before?: Date): Promise<void> {
    if (before) this.hideUpTo(sessionId, before);
    // A write already in flight would recreate its row after the delete. Its failure is the writer's to report.
    const prefix = `${sessionId}:`;
    await Promise.all(
      [...this.pendingWrites]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, write]) => write.catch(() => undefined)),
    );
    this.writesSinceTrim.delete(sessionId);
    await writeBesideRestore(this.repo, target =>
      target.delete(before ? { sessionId, createdAt: LessThanOrEqual(before) } : { sessionId }),
    );
    // Compared by time: the clear kept for later hands over a Date of its own.
    if (!before || this.clearedUpTo.get(sessionId)?.getTime() === before.getTime()) this.clearedUpTo.delete(sessionId);
  }

  /**
   * Drop what this process keeps in memory for a session whose row is gone, rows included (a committed delete, or an
   * import that replaced the table without it): its trim count, and the hide of an unlink kept for later. Never for a
   * session that still exists.
   */
  forgetSession(sessionId: string): void {
    this.writesSinceTrim.delete(sessionId);
    this.clearedUpTo.delete(sessionId);
  }

  /** Read a session's rows written up to `upTo` as absent, until clearSession deletes them (an unlink kept for later). */
  hideUpTo(sessionId: string, upTo: Date): void {
    for (const hides of [this.clearedUpTo, ...this.watchedHides]) {
      const hidden = hides.get(sessionId);
      if (!hidden || hidden < upTo) hides.set(sessionId, upTo);
    }
  }

  /**
   * Whether a row read raw from the table (a backup) is one an unlinked account left, by every clear kept from this
   * call until the returned function is called. A backup watches while its snapshot is taken: a clear kept before, or
   * kept and run meanwhile, or landing during the download, which deletes from the live table only, does not let
   * through the rows the snapshot holds. A row's stamp is read as the ORM reads it for an entity, so it compares as
   * the reads of this store do.
   */
  watchRawRowHider(): () => (row: { sessionId?: unknown; createdAt?: unknown }) => boolean {
    const kept = new Map(this.clearedUpTo);
    this.watchedHides.add(kept);
    return () => {
      this.watchedHides.delete(kept);
      return row => {
        const hidden = typeof row.sessionId === 'string' ? kept.get(row.sessionId) : undefined;
        if (!hidden) return false;
        const column = this.repo.metadata.findColumnWithPropertyName('createdAt');
        const stamp: unknown = column
          ? this.repo.manager.connection.driver.prepareHydratedValue(row.createdAt, column)
          : row.createdAt;
        return new Date(stamp as string | number | Date).getTime() <= hidden.getTime();
      };
    };
  }

  // Up to when an unlinked account's rows read as absent, by session, until clearSession deletes them.
  private readonly clearedUpTo = new Map<string, Date>();
  /** The clears each running watch of watchRawRowHider has seen. */
  private readonly watchedHides = new Set<Map<string, Date>>();

  private visible(row: BaileysStoredMessage): boolean {
    const hidden = this.clearedUpTo.get(row.sessionId);
    return !hidden || new Date(row.createdAt).getTime() > hidden.getTime();
  }

  /** Per-session row cap: keep the newest N, delete the rest. Deterministic via (createdAt, id). */
  private async enforceLimit(
    sessionId: string,
    limit = positiveIntFromEnv('BAILEYS_MESSAGE_STORE_LIMIT', 5000),
  ): Promise<void> {
    const cutoff = await this.repo.find({
      where: { sessionId },
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: limit,
      take: 1,
      select: { id: true, createdAt: true },
    });
    if (cutoff.length === 0) {
      return; // under the cap — nothing to evict
    }
    const { id, createdAt } = cutoff[0];
    await writeBesideRestore(this.repo, target =>
      target
        .createQueryBuilder()
        .delete()
        .where('"sessionId" = :sessionId', { sessionId })
        // Row-value form, not `createdAt < c OR (createdAt = c AND id <= i)`: same rows, but the OR keeps
        // the planner from bounding the range, so it walked every row of the session on each write.
        .andWhere('("createdAt", "id") <= (:createdAt, :id)', { createdAt, id })
        .execute(),
    );
  }
}
