import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { NulFreeTransformer } from '../../../common/transformers/nul-free.transformer';
import { BatchMessageStatus, MessageBatch } from './message-batch.entity';

/**
 * Per-item outcome row for a bulk message batch, normalized out of `message_batches.results`
 * so each processed item is an O(1) insert/upsert instead of rewriting the entire JSON array.
 *
 * All columns use camelCase (matching every data-DB table except `message_batches`).
 * Composite primary key `(batchDbId, itemIndex)` gives natural ordering and idempotent retries.
 */
@Entity('message_batch_results')
export class MessageBatchResult {
  // varchar without length so TypeORM's Postgres synchronize path (which derives uuid from
  // MessageBatch.id) and the migration chain (varchar) both validate without error.
  @PrimaryColumn({ type: 'varchar' })
  batchDbId!: string;

  @ManyToOne(() => MessageBatch, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'batchDbId', foreignKeyConstraintName: 'FK_message_batch_results_batchDbId' })
  batch?: MessageBatch;

  @PrimaryColumn({ type: 'integer' })
  itemIndex!: number;

  @Column({ type: 'varchar', length: 255 })
  chatId!: string;

  @Column({ type: 'varchar', length: 20 })
  status!: BatchMessageStatus;

  @Column({ type: 'varchar', length: 255, nullable: true })
  messageId!: string | null;

  @Column({ type: 'text', nullable: true, transformer: NulFreeTransformer })
  error!: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  sentAt!: string | null;
}
