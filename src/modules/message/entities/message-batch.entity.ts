import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, Unique, Index } from 'typeorm';
import { DateTransformer } from '../../../common/transformers/date.transformer';
import { jsonColumnType, dateColumnType } from '../../../common/utils/column-types';

export enum BatchStatus {
  PENDING = 'pending',
  PROCESSING = 'processing',
  PAUSED = 'paused',
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
  FAILED = 'failed',
}

/** The statuses of a finished batch: nothing runs for it any more. */
export const TERMINAL_BATCH_STATUSES = [BatchStatus.COMPLETED, BatchStatus.CANCELLED, BatchStatus.FAILED];

export enum BatchMessageStatus {
  PENDING = 'pending',
  SENT = 'sent',
  FAILED = 'failed',
  CANCELLED = 'cancelled',
}

export interface BatchMessageError {
  code: string;
  message: string;
  /** With `SEND_PACING_LIMITED`: the rule that refused the send. */
  reason?: string;
  /** With `SEND_PACING_LIMITED`: seconds until the session accepts sends again, from the refusal on. */
  retryAfterSeconds?: number;
  /** With `SEND_FAILED`: the message may have gone out all the same. Left out otherwise. */
  outcomeUnknown?: true;
}

export interface BatchMessageResult {
  chatId: string;
  status: BatchMessageStatus;
  messageId?: string;
  error?: BatchMessageError;
  sentAt?: Date;
}

export interface BatchProgress {
  total: number;
  sent: number;
  failed: number;
  pending: number;
  cancelled: number;
  blocked?: number;
}

@Entity('message_batches')
// Uniqueness is scoped to the session, not global: one session can't deny a batch id to another.
// Migration 1781800000000 carries the same constraint on existing databases.
@Unique('UQ_message_batches_session_id_batch_id', ['sessionId', 'batchId'])
@Index('IDX_message_batches_status_created_at', ['status', 'createdAt'])
@Index('IDX_message_batches_session_id_status', ['sessionId', 'status'])
export class MessageBatch {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'batch_id' })
  batchId!: string;

  @Column({ name: 'session_id' })
  sessionId!: string;

  @Column({ name: 'account_identity', type: 'varchar', nullable: true })
  accountIdentity: string | null;

  @Column({ name: 'cooldown_until', type: dateColumnType(), nullable: true, transformer: DateTransformer })
  cooldownUntil: Date | null;
  @Column({ name: 'pause_reason', type: 'text', nullable: true })
  pauseReason: string | null;

  @Column({ type: 'varchar', default: BatchStatus.PENDING })
  status!: BatchStatus;

  @Column({ type: jsonColumnType() })
  messages!: Array<{
    chatId: string;
    /** The chat id as the caller wrote it, when the send files it under another. */
    writtenAs?: string;
    type: string;
    content: Record<string, unknown>;
    variables?: Record<string, string>;
  }>;

  @Column({ type: jsonColumnType(), nullable: true })
  options!: {
    delayBetweenMessages: number;
    randomizeDelay: boolean;
    stopOnError: boolean;
  };

  @Column({ type: jsonColumnType(), nullable: true })
  progress!: BatchProgress;

  @Column({ type: jsonColumnType(), nullable: true })
  results!: BatchMessageResult[];

  @Column({ name: 'current_index', default: 0 })
  currentIndex!: number;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;

  @Column({ name: 'started_at', type: dateColumnType(), nullable: true, transformer: DateTransformer })
  startedAt!: Date | null;

  @Column({ name: 'completed_at', type: dateColumnType(), nullable: true, transformer: DateTransformer })
  completedAt!: Date | null;
}
