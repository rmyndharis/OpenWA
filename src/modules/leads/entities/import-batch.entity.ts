import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity('import_batches')
export class ImportBatch {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column() originalFilename: string;
  @CreateDateColumn() importedAt: Date;
  @Column({ type: 'int', default: 0 }) totalRows: number;
  @Column({ type: 'int', default: 0 }) newLeads: number;
  @Column({ type: 'int', default: 0 }) updatedLeads: number;
  @Column({ type: 'int', default: 0 }) duplicateRows: number;
  @Column({ type: 'int', default: 0 }) invalidRows: number;
  @Column({ type: 'varchar', nullable: true }) accountId: string | null;
  @Column({ default: 'completed' }) status: string;
  @Column({ type: 'text', nullable: true }) errorSummary: string | null;
}
