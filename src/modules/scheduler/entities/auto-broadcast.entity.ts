import {
  Entity,
  Column,
  Index,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { Session } from '../../session/entities/session.entity';
import { dateColumnType, jsonColumnType } from '../../../common/utils/column-types';
import { DateTransformer } from '../../../common/transformers/date.transformer';

export type AutoBroadcastScope = 'ALL' | 'SPECIFIC';
export type AutoBroadcastMediaType = 'text' | 'image' | 'video' | 'document';

@Entity('auto_broadcasts')
export class AutoBroadcast {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index('IDX_auto_broadcasts_sessionId')
  @Column({ type: 'varchar' })
  sessionId!: string;

  @ManyToOne(() => Session, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'sessionId' })
  session!: Session;

  @Column({ type: 'varchar', length: 120 })
  name!: string;

  @Column({ type: 'boolean', default: true })
  isActive!: boolean;

  @Column({ type: 'int', default: 60 })
  intervalMinutes!: number;

  @Column({ type: 'varchar', length: 16, default: 'ALL' })
  scope!: AutoBroadcastScope;

  @Column({ type: jsonColumnType(), nullable: true })
  targetGroupIds!: string[] | null;

  @Column({ type: 'varchar', length: 16, default: 'text' })
  mediaType!: AutoBroadcastMediaType;

  @Column({ type: 'text', default: '' })
  content!: string;

  @Column({ type: 'text', nullable: true })
  mediaUrl!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  filename!: string | null;

  @Column({ type: 'int', default: 3000 })
  delayMinMs!: number;

  @Column({ type: 'int', default: 6000 })
  delayMaxMs!: number;

  @Column({ type: dateColumnType(), nullable: true, transformer: DateTransformer })
  lastSentAt!: Date | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  lastStatus!: string | null;

  @Column({ type: 'text', nullable: true })
  lastError!: string | null;

  @Column({ type: 'int', default: 0 })
  runCount!: number;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
