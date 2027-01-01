import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity('sending_risk_states')
export class SendingRiskState {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ unique: true }) accountIdentity: string;
  @Column({ type: 'datetime', nullable: true }) warmupStartedAt: Date | null;
  @Column({ default: 1 }) warmupDay: number;
  @Column({ default: false }) graduated: boolean;
  @Column({ default: 0 }) dailySentCount: number;
  @Column({ default: 0 }) hourlyNewContactCount: number;
  @Column({ default: 0 }) dailyNewContactCount: number;
  @Column({ type: 'datetime', nullable: true }) hourlyWindowStartedAt: Date | null;
  @Column({ type: 'datetime', nullable: true }) dailyWindowStartedAt: Date | null;
  @Column({ type: 'datetime', nullable: true }) lastSendAt: Date | null;
  @Column({ type: 'datetime', nullable: true }) cooldownUntil: Date | null;
  @Column({ default: 'normal' }) riskState: string;
  @Column({ type: 'simple-json', nullable: true }) recentEvents: Array<Record<string, unknown>> | null;
  @CreateDateColumn() createdAt: Date;
  @UpdateDateColumn() updatedAt: Date;
}
