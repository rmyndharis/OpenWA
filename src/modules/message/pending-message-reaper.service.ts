import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindManyOptions, In, LessThan, Not, QueryDeepPartialEntity, Repository } from 'typeorm';
import { warmFind } from '../../database/off-thread-reads';
import { Message, MessageDirection, MessageStatus } from './entities/message.entity';
import { HookManager } from '../../core/hooks';
import { createLogger } from '../../common/services/logger.service';
import { SHUTDOWN_MAINTENANCE_WAIT_MS } from '../../common/services/shutdown-budget';
import {
  MAX_RETENTION_MS,
  MAX_TIMER_MS,
  resolveNonNegativeIntEnv,
  resolvePositiveIntEnv,
} from '../../config/configuration';
import { PG_NOW_UTC } from '../../database/postgres-utc';
import { MessageSendService } from './message-send.service';
import { SessionOwnershipService } from '../session/session-ownership.service';

/**
 * How old the row of an API send kept beside the echo row that took its id must be before a sweep finishes its merge:
 * the send merges it itself, and is given that long.
 */
export const ECHO_TWIN_GRACE_MS = 60_000;

export interface PendingMessageReaperOptions {
  // Sweep cadence. 0 disables the reaper (mirrors INGRESS_RECONCILE_INTERVAL_MS). A blank value
  // falls back to the default; boot validation refuses a negative or unparseable one, so a mis-set
  // variable can never silently turn the reaper off.
  intervalMs: number;
  // An outgoing PENDING row only becomes reap-eligible once it is older than this — the live send
  // path gets the whole window to persist its own SENT/FAILED outcome first.
  graceMs: number;
  batchSize: number;
}

export function resolvePendingMessageReaperOptions(env: NodeJS.ProcessEnv = process.env): PendingMessageReaperOptions {
  return {
    intervalMs: resolveNonNegativeIntEnv(env.MESSAGE_REAPER_INTERVAL_MS, 10 * 60_000, MAX_TIMER_MS),
    graceMs: Math.min(resolveNonNegativeIntEnv(env.MESSAGE_REAPER_GRACE_MS, 60 * 60_000), MAX_RETENTION_MS),
    batchSize: resolvePositiveIntEnv(env.MESSAGE_REAPER_BATCH_SIZE, 50),
  };
}

export interface PendingMessageReaperStats {
  scanned: number;
  reaped: number;
  // Rows whose bookkeeping write failed; they stay PENDING and are retried next sweep.
  failed: number;
}

/**
 * Closes the crash window of the outbound persist-before-send flow. Every sender saves the row
 * PENDING before handing it to the engine and transitions it to SENT/FAILED right after; a process
 * crash between those two writes strands the row PENDING forever — it sits in the messages table,
 * and in any search provider's index fed by `message:persisted`, as a message that never resolves.
 *
 * The reaper sweeps small batches of stale outgoing PENDING rows (older than the grace window),
 * marks them FAILED with a `reapedAt` metadata marker (distinguishable from a genuine send failure
 * without a new column), and re-emits `message:persisted` for each — the same emission MessageService
 * performs for every persisted outbound state — so a provider's copy reconciles to the terminal
 * state instead of staying stuck at the initial PENDING write.
 *
 * Same timer lifecycle as IngressReconcilerService: a raw unref'd setInterval started on module init
 * (first sweep after one interval) and cleared on destroy. Destroy also stops a pass in flight and
 * waits for it. Young PENDING rows (a send still in flight) and non-outgoing rows are never touched.
 */
@Injectable()
export class PendingMessageReaperService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('PendingMessageReaperService');
  private timer?: ReturnType<typeof setInterval>;
  // The pass in flight, settled when it ends; doubles as the overlap guard.
  private inFlight?: Promise<void>;
  private stopping = false;

  constructor(
    @InjectRepository(Message, 'data') private readonly messages: Repository<Message>,
    private readonly hookManager: HookManager,
    // Optional so standalone constructions keep working; absent, a sent row kept beside its echo row stays as it is.
    @Optional() private readonly sender?: MessageSendService,
    // Optional so standalone unit tests keep working; when present, skip sessions leased by a live peer node.
    @Optional() private readonly ownership?: SessionOwnershipService,
  ) {}

  onModuleInit(): void {
    const opts = resolvePendingMessageReaperOptions();
    if (opts.intervalMs <= 0) {
      this.logger.log('Pending message reaper disabled (MESSAGE_REAPER_INTERVAL_MS=0)');
      return;
    }
    this.timer = setInterval(() => {
      this.sweep(opts).catch(err =>
        this.logger.error('Pending message reaper sweep failed', err instanceof Error ? err.stack : String(err)),
      );
    }, opts.intervalMs);
    this.timer.unref?.();
  }

  /**
   * Clearing the interval only stops the NEXT pass. A pass already running would go on writing
   * FAILED rows while plugins unregister their hooks and the DataSource closes, so its re-emitted
   * `message:persisted` reaches no handler and the provider's copy stays PENDING for good (the
   * reaper never revisits a FAILED row). Stop it at the next row and wait for the row in hand.
   */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    if (!this.inFlight) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.inFlight.catch(() => undefined),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, SHUTDOWN_MAINTENANCE_WAIT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One bounded pass over the stale outgoing-PENDING backlog. Overlap-guarded: a slow sweep never
   * stacks a second pass on top of itself. Each reap write is guarded on the row still being
   * PENDING, so a send that resolves between the find and the write keeps its own outcome.
   */
  private get isPostgres(): boolean {
    return this.messages.manager?.connection?.options?.type === 'postgres';
  }

  private async getDbNow(): Promise<Date> {
    if (!this.isPostgres) return new Date();
    if (typeof this.ownership?.getDbNow === 'function') {
      return this.ownership.getDbNow();
    }
    try {
      const rows = await this.messages.manager.query<Array<{ now?: unknown }>>(`SELECT ${PG_NOW_UTC} AS now`);
      const raw = rows[0]?.now;
      if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw;
      if (typeof raw === 'string') {
        const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)
          ? `${raw.replace(' ', 'T')}Z`
          : raw;
        const parsed = new Date(normalized);
        if (!Number.isNaN(parsed.getTime())) return parsed;
      } else if (typeof raw === 'number') {
        const parsed = new Date(raw);
        if (!Number.isNaN(parsed.getTime())) return parsed;
      }
    } catch {
      // Fall back to process clock when query is unavailable on a mock repository.
    }
    return new Date();
  }

  async sweep(opts: PendingMessageReaperOptions, now?: Date): Promise<PendingMessageReaperStats> {
    const stats: PendingMessageReaperStats = { scanned: 0, reaped: 0, failed: 0 };
    if (this.inFlight || this.stopping) return stats;
    let settle!: () => void;
    this.inFlight = new Promise(resolve => (settle = resolve));
    try {
      const effectiveNow = now ?? (await this.getDbNow());
      if (this.stopping) return stats;
      // Exclude sessions leased by a live peer and locally parked SENT writes in SQL so neither can
      // fill the batchSize slice and starve reapable rows behind them.
      const heldElsewhere = this.ownership ? [...new Set(await this.ownership.heldByOtherNodes())] : [];
      if (this.stopping) return stats;
      const keptRowIds = this.sender?.pendingSentWriteIds?.() ?? [];
      const cutoff = new Date(effectiveNow.getTime() - opts.graceMs);
      const stuck: FindManyOptions<Message> = {
        where: {
          direction: MessageDirection.OUTGOING,
          status: MessageStatus.PENDING,
          createdAt: LessThan(cutoff),
          ...(heldElsewhere.length > 0 ? { sessionId: Not(In(heldElsewhere)) } : {}),
          ...(keptRowIds.length > 0 ? { id: Not(In(keptRowIds)) } : {}),
        },
        order: { createdAt: 'ASC' },
        take: opts.batchSize,
      };
      // A stuck send keeps its media: read ahead, as is the rewrite of it below.
      await warmFind(this.messages, stuck);
      if (this.stopping) return stats;
      const rows = await this.messages.find(stuck);
      for (const row of rows) {
        if (this.stopping) break;
        // Its SENT write is kept to run once the database answers: the send went out, and the row holds its media.
        if (this.sender?.hasPendingSentWrite(row.id)) continue;
        stats.scanned++;
        try {
          if (await this.reapRow(row, effectiveNow)) {
            stats.reaped++;
          }
        } catch (err) {
          // A bookkeeping failure (repo update) must not abort the batch; the row stays PENDING and
          // is retried next sweep.
          this.logger.error(
            'Reaping a stuck pending message failed',
            err instanceof Error ? err.message : String(err),
            { messageId: row.id, sessionId: row.sessionId, action: 'pending_message_reap_failed' },
          );
          stats.failed++;
        }
      }
      if (stats.reaped > 0) {
        this.logger.log(`Reaped ${stats.reaped} outbound message(s) stuck PENDING past the grace window`, {
          action: 'pending_messages_reaped',
        });
      }
      await this.reconcileEchoTwins(effectiveNow, opts.batchSize);
      return stats;
    } finally {
      this.inFlight = undefined;
      settle();
    }
  }

  /**
   * Finish the API sends whose row the own-send echo's row took the message id from and whose merge onto it was left
   * (see Message.echoOf), so the message is in its thread once, with its media. A failure is logged; the next sweep
   * tries again.
   */
  private async reconcileEchoTwins(now: Date, batchSize: number): Promise<void> {
    if (!this.sender || this.stopping) return;
    try {
      // Refresh peer leases right before the echo-twin pass so a session claimed by a peer while
      // the PENDING reap batch ran is not reconciled concurrently here.
      const heldElsewhere = this.ownership ? [...new Set(await this.ownership.heldByOtherNodes())] : [];
      if (this.stopping) return;
      const settled = await this.sender.reconcileEchoTwins(
        new Date(now.getTime() - ECHO_TWIN_GRACE_MS),
        batchSize,
        () => this.stopping,
        heldElsewhere,
      );
      if (settled > 0) {
        this.logger.log(`Merged ${settled} sent message row(s) onto the row their own-send echo stored`, {
          action: 'echo_twins_reconciled',
        });
      }
    } catch (err) {
      this.logger.error(
        'Merging sent message rows onto their echo rows failed',
        err instanceof Error ? err.message : String(err),
        {
          action: 'echo_twins_reconcile_failed',
        },
      );
    }
  }

  private async reapRow(row: Message, now: Date): Promise<boolean> {
    // A reaped row is terminal: it is never retried and its media is never rendered, so drop the
    // base64 payload exactly as MessageService.saveFailedMessage does for a genuine send failure —
    // keeping a multi-MB payload in a terminal row only bloats the messages table. The reapedAt
    // marker tells the reaper's FAILED apart from a real send failure.
    const media = (row.metadata as { media?: { data?: unknown } } | undefined)?.media;
    if (media) {
      delete media.data;
    }
    row.metadata = { ...(row.metadata ?? {}), reapedAt: now.toISOString() };
    row.status = MessageStatus.FAILED;
    // The guard lives IN the UPDATE: a send that resolved between this sweep's find() and this
    // write has already persisted its own SENT + waMessageId, and a blind save would clobber that
    // terminal outcome back to FAILED/null. Zero affected rows = the live path won the race —
    // leave the row alone and skip the emission below.
    const reaped = await this.messages.update({ id: row.id, status: MessageStatus.PENDING }, {
      status: row.status,
      metadata: row.metadata,
    } as QueryDeepPartialEntity<Message>);
    if (!reaped.affected) {
      return false;
    }
    // Reconcile provider copies of the earlier PENDING emission: fire-and-forget with a shallow
    // snapshot, the exact shape of MessageService.emitPersisted — a plugin handler must never
    // break the sweep.
    void this.hookManager
      .execute(
        'message:persisted',
        { sessionId: row.sessionId, message: { ...row } },
        { sessionId: row.sessionId, source: 'PendingMessageReaperService' },
      )
      .catch(() => undefined);
    return true;
  }
}
