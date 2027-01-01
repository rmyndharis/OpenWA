import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity('leads')
@Index('IDX_leads_place_id', ['placeId'])
@Index('IDX_leads_phone', ['phone'])
@Index('IDX_leads_website', ['website'])
export class Lead {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', nullable: true }) name: string | null;
  @Column({ type: 'varchar', nullable: true }) category: string | null;
  @Column({ type: 'varchar', nullable: true }) discoveryCategory: string | null;
  @Column({ type: 'float', nullable: true }) leadScore: number | null;
  @Column({ type: 'varchar', nullable: true }) leadTier: string | null;
  @Column({ type: 'float', nullable: true }) rating: number | null;
  @Column({ type: 'int', nullable: true }) reviews: number | null;
  @Column({ type: 'varchar', nullable: true }) phone: string | null;
  @Column({ type: 'varchar', nullable: true }) phoneConfidence: string | null;
  @Column({ type: 'varchar', nullable: true }) email: string | null;
  @Column({ type: 'varchar', nullable: true }) emailConfidence: string | null;
  @Column({ type: 'varchar', nullable: true }) emailMaps: string | null;
  @Column({ type: 'varchar', nullable: true }) website: string | null;
  @Column({ type: 'varchar', nullable: true }) websiteStatus: string | null;
  @Column({ type: 'text', nullable: true }) socialProfiles: string | null;
  @Column({ type: 'text', nullable: true }) socialProfilesMaps: string | null;
  @Column({ type: 'varchar', nullable: true }) whatsapp: string | null;
  @Column({ type: 'varchar', nullable: true }) contactPage: string | null;
  @Column({ type: 'text', nullable: true }) technologies: string | null;
  @Column({ type: 'varchar', nullable: true }) ownerName: string | null;
  @Column({ type: 'text', nullable: true }) address: string | null;
  @Column({ type: 'text', nullable: true }) businessHours: string | null;
  @Column({ type: 'varchar', nullable: true }) priceRange: string | null;
  @Column({ type: 'varchar', nullable: true }) plusCode: string | null;
  @Column({ type: 'varchar', nullable: true }) status: string | null;
  @Column({ type: 'float', nullable: true }) latitude: number | null;
  @Column({ type: 'float', nullable: true }) longitude: number | null;
  @Column({ type: 'varchar', nullable: true }) placeId: string | null;
  @Column({ type: 'text', nullable: true }) mapsUrl: string | null;
  @Column({ type: 'float', nullable: true }) gridLatitude: number | null;
  @Column({ type: 'float', nullable: true }) gridLongitude: number | null;
  @CreateDateColumn() createdAt: Date;
  @UpdateDateColumn() updatedAt: Date;
  @Column({ type: 'datetime', nullable: true }) lastImportedAt: Date | null;
}
