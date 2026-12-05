import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { NulFreeTransformer } from '../../../common/transformers/nul-free.transformer';
import { Session } from '../../session/entities/session.entity';

/**
 * Two chat ids the send-pacing cold-reachout rule reads as one contact of a session: `written` is a number WhatsApp
 * resolved to `filed`, or an id an earlier version filed sends under, which a send now files as `filed`. A row is
 * stored once a send shows the pairing (see SendPacingService), so history under either id still counts after a
 * restart. It goes with its session.
 */
@Entity('pacing_chat_spellings')
@Index('IDX_pacing_chat_spellings_filed', ['sessionId', 'filed'])
export class PacingChatSpelling {
  @PrimaryColumn({ type: 'varchar' })
  sessionId!: string;

  @ManyToOne(() => Session, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'sessionId', foreignKeyConstraintName: 'FK_pacing_chat_spellings_sessionId' })
  session?: Session;

  @PrimaryColumn({ type: 'varchar', transformer: NulFreeTransformer })
  written!: string;

  @Column({ type: 'varchar', transformer: NulFreeTransformer })
  filed!: string;

  @CreateDateColumn()
  createdAt!: Date;
}
