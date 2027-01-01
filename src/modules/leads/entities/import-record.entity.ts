import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity('import_records')
@Index('IDX_import_records_batch', ['importBatchId'])
export class ImportRecord {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column() importBatchId: string;
  @Column({ type: 'varchar', nullable: true }) leadId: string | null;
  @Column({ type: 'int' }) rowNumber: number;
  @Column({ type: 'simple-json' }) rawData: Record<string, string>;
  @Column({ type: 'varchar', nullable: true }) matchType: string | null;
  @Column() action: string;
  @CreateDateColumn() importedAt: Date;
}
