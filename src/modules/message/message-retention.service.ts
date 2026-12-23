import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import { Message } from './entities/message.entity';
import { MessageBatch, TERMINAL_BATCH_STATUSES } from './entities/message-batch.entity';
import { createLogger } from '../../common/services/logger.service';
import { SHUTDOWN_MAINTENANCE_WAIT_MS } from '../../common/services/shutdown-budget';
import { PRUNE_BATCH_SIZE, pruneInBatches } from '../../common/utils/batched-prune';
import { MAX_RETENTION_DAYS, resolveNonNegativeIntEnv } from '../../config/configuration';

const DAY_MS = 24 * 60 * 60 * 1000;
export const DAILY_MESSAGE_RETENTION_JITTER_MS = 60 * 60 * 1000;

/**
 * Rows removed per run and table: 200 statements of PRUNE_BATCH_SIZE rows. The statements are short and give up
 * the event loop between them (see pruneInBatches): SQLite has one writer, and each message row also fires the
 * full-text index trigger, so a long delete would stall message ingest behind it.
 */
const MAX_ROWS_PER_RUN = 200 * PRUNE_BATCH_SIZE;

/**
 * Delay before the next run when one stopped at its cap. Without it a deployment that stores more
 * than one run's worth of messages a day, or a first enable against a large backlog, never catches up.
 */
const CAPPED_RUN_FOLLOW_UP_MS = 60_000;

/**
 * The longest window, about a century. A cutoff far enough back is bound on SQLite as a truncated
 * 4-digit year that sorts after today and matches every row, so a larger value must not reach a query.
 * env.validation.ts rejects it at boot.
 */
export const MAX_MESSAGE_RETENTION_DAYS = MAX_RETENTION_DAYS;

/**
 * MESSAGE_RETENTION_DAYS: stored messages (and finished bulk batches) older than this many days are
 * deleted. 0, unset, negative, not an integer or above MAX_MESSAGE_RETENTION_DAYS keeps everything,
 * which is the default.
 */
export function resolveMessageRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const days = resolveNonNegativeIntEnv(env.MESSAGE_RETENTION_DAYS, 0);
  return days > MAX_MESSAGE_RETENTION_DAYS ? 0 : days;
}

/** The instant before which retention deletes messages, or undefined while retention is off. */
export function resolveMessageRetentionCutoff(
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Date | undefined {
  const days = resolveMessageRetentionDays(env);
  return days > 0 ? new Date(now.getTime() - days * DAY_MS) : undefined;
}

/**
 * Opt-in age limit for the `messages` table and finished `message_batches` rows. Runs once at startup
 * and then daily on an unref'd timer, like the audit-log prune.
 *
 * Deleting a row needs no other cleanup: the SQLite full-text index follows through its delete
 * trigger, the PostgreSQL one is part of the row, and the chat-media orphan sweep removes archived
 * files whose row is gone. Search plugins are NOT told: no `message:deleted` fires per pruned row,
 * the same as on session delete, so an external index keeps its copies.
 */
@Injectable()
export class MessageRetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('MessageRetentionService');
  private timer?: ReturnType<typeof setInterval>;
  private followUp?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private inFlight?: Promise<void>;

  constructor(
    @InjectRepository(Message, 'data') private readonly messages: Repository<Message>,
    @InjectRepository(MessageBatch, 'data') private readonly batches: Repository<MessageBatch>,
  ) {}

  onModuleInit(): void {
    const days = resolveMessageRetentionDays();
    if (days <= 0) {
      this.logger.log('Message retention disabled (MESSAGE_RETENTION_DAYS unset or <= 0)');
      return;
    }
    const run = (): void => {
      this.prune()
        .then(({ messages, batches }) => {
          if (messages > 0 || batches > 0) {
            this.logger.log(
              `Pruned ${messages} message(s) and ${batches} finished batch(es) older than ${days} day(s)`,
              { action: 'messages_pruned', messages, batches },
            );
          }
          if ((messages >= MAX_ROWS_PER_RUN || batches >= MAX_ROWS_PER_RUN) && !this.stopped) {
            this.logger.warn('Message retention hit its per-run cap; expired rows remain, running again shortly', {
              action: 'messages_prune_capped',
            });
            clearTimeout(this.followUp);
            this.followUp = setTimeout(run, CAPPED_RUN_FOLLOW_UP_MS);
            this.followUp.unref?.();
          }
        })
        .catch(err =>
          this.logger.error('Message retention prune failed', err instanceof Error ? err.stack : String(err)),
        );
    };
    run();
    const jitterMs = Math.floor(Math.random() * DAILY_MESSAGE_RETENTION_JITTER_MS);
    this.timer = setInterval(run, DAY_MS + jitterMs);
    this.timer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    clearTimeout(this.followUp);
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

  /** One bounded pass. Overlap-guarded, and a no-op while retention is off or stopped. */
  async prune(now: Date = new Date()): Promise<{ messages: number; batches: number }> {
    if (this.stopped || this.inFlight) return { messages: 0, batches: 0 };
    const cutoff = resolveMessageRetentionCutoff(now);
    if (!cutoff) return { messages: 0, batches: 0 };
    let settle!: () => void;
    this.inFlight = new Promise<void>(resolve => (settle = resolve));
    try {
      const messages = await pruneInBatches({
        repository: this.messages,
        where: { createdAt: LessThan(cutoff) },
        order: { createdAt: 'ASC' },
        payload: 'metadata',
        maxRows: MAX_ROWS_PER_RUN,
        stopped: () => this.stopped,
      });
      // Finished batches go in the same short statements: one DELETE over a backlog held the writer as long.
      const batches = await pruneInBatches({
        repository: this.batches,
        where: { status: In(TERMINAL_BATCH_STATUSES), createdAt: LessThan(cutoff) },
        payload: 'messages',
        maxRows: MAX_ROWS_PER_RUN,
        stopped: () => this.stopped,
      });
      return { messages, batches };
    } finally {
      this.inFlight = undefined;
      settle();
    }
  }
}
