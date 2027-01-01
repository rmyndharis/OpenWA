import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { parse } from 'csv-parse/sync';
import { Lead } from './entities/lead.entity';
import { ImportBatch } from './entities/import-batch.entity';
import { ImportRecord } from './entities/import-record.entity';

export const REQUIRED_HEADERS = ['name','category','discovery_category','lead_score','lead_tier','rating','reviews','phone','phone_confidence','email','email_confidence','email_maps','website','website_status','social_profiles','social_profiles_maps','whatsapp','contact_page','technologies','owner_name','address','business_hours','price_range','plus_code','status','latitude','longitude','place_id','maps_url','grid_latitude','grid_longitude'];

const fieldMap: Record<string, keyof Lead> = {
  name: 'name', category: 'category', discovery_category: 'discoveryCategory', lead_score: 'leadScore', lead_tier: 'leadTier', rating: 'rating', reviews: 'reviews', phone: 'phone', phone_confidence: 'phoneConfidence', email: 'email', email_confidence: 'emailConfidence', email_maps: 'emailMaps', website: 'website', website_status: 'websiteStatus', social_profiles: 'socialProfiles', social_profiles_maps: 'socialProfilesMaps', whatsapp: 'whatsapp', contact_page: 'contactPage', technologies: 'technologies', owner_name: 'ownerName', address: 'address', business_hours: 'businessHours', price_range: 'priceRange', plus_code: 'plusCode', status: 'status', latitude: 'latitude', longitude: 'longitude', place_id: 'placeId', maps_url: 'mapsUrl', grid_latitude: 'gridLatitude', grid_longitude: 'gridLongitude',
};

function clean(value: unknown): string | null {
  const text = String(value ?? '').trim();
  return !text || ['null', 'n/a', 'na', 'none', 'undefined', '-'].includes(text.toLowerCase()) ? null : text;
}
function numberValue(value: string | null): number | null {
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
function normalized(value: string | null): string | null { return value?.toLowerCase().replace(/[^a-z0-9]/g, '') || null; }

@Injectable()
export class LeadsService {
  constructor(
    @InjectRepository(Lead, 'data') private readonly leads: Repository<Lead>,
    @InjectRepository(ImportBatch, 'data') private readonly batches: Repository<ImportBatch>,
    @InjectRepository(ImportRecord, 'data') private readonly records: Repository<ImportRecord>,
    @InjectDataSource('data') private readonly dataSource: DataSource,
  ) {}

  preview(buffer: Buffer) {
    const { headers, rows } = this.parseCsv(buffer);
    return { headers, rows: rows.slice(0, 20), totalRows: rows.length, validHeaders: REQUIRED_HEADERS.every(header => headers.includes(header)) };
  }

  private parseCsv(buffer: Buffer): { headers: string[]; rows: Record<string, string>[] } {
    let rows: Record<string, string>[];
    try {
      rows = parse(buffer.toString('utf8').replace(/^\uFEFF/, ''), { columns: true, skip_empty_lines: true, relax_column_count: true, trim: true, bom: true });
    } catch (error) {
      throw new BadRequestException(`Invalid CSV: ${error instanceof Error ? error.message : 'parse failed'}`);
    }
    const headers = rows.length ? Object.keys(rows[0]) : [];
    if (!REQUIRED_HEADERS.every(header => headers.includes(header))) throw new BadRequestException('CSV header does not match the required lead columns');
    return { headers, rows };
  }

  private normalizeRow(row: Record<string, string>): Record<string, string> {
    return Object.fromEntries(REQUIRED_HEADERS.map(header => [header, clean(row[header]) ?? '']));
  }

  private toLead(row: Record<string, string>): Partial<Lead> {
    const lead: Partial<Lead> = {};
    for (const [csvField, entityField] of Object.entries(fieldMap)) {
      const value = clean(row[csvField]);
      if (['leadScore', 'rating', 'latitude', 'longitude', 'gridLatitude', 'gridLongitude'].includes(entityField)) (lead as Record<string, unknown>)[entityField] = numberValue(value);
      else if (entityField === 'reviews') (lead as Record<string, unknown>)[entityField] = value === null ? null : Number.parseInt(value, 10) || null;
      else (lead as Record<string, unknown>)[entityField] = value;
    }
    return lead;
  }

  private async findMatch(manager: typeof this.leads.manager, lead: Partial<Lead>): Promise<{ lead: Lead | null; type: string | null }> {
    if (lead.placeId) { const match = await manager.findOne(Lead, { where: { placeId: lead.placeId } }); if (match) return { lead: match, type: 'place_id' }; }
    if (lead.phone) { const match = await manager.findOne(Lead, { where: { phone: lead.phone } }); if (match) return { lead: match, type: 'phone' }; }
    if (lead.website) { const match = await manager.findOne(Lead, { where: { website: lead.website } }); if (match) return { lead: match, type: 'website' }; }
    if (lead.name && lead.address) {
      const candidates = await manager.find(Lead, { where: { name: lead.name } });
      const match = candidates.find(item => normalized(item.address) === normalized(lead.address ?? null));
      if (match) return { lead: match, type: 'name_address' };
    }
    return { lead: null, type: null };
  }

  async importCsv(buffer: Buffer, filename: string) {
    const { rows } = this.parseCsv(buffer);
    const batch = await this.batches.save(this.batches.create({ originalFilename: filename || 'upload.csv', totalRows: rows.length, status: 'processing' }));
    const summary = { totalRows: rows.length, newLeads: 0, updatedLeads: 0, duplicateRows: 0, invalidRows: 0 };
    try {
      await this.dataSource.transaction(async manager => {
        for (let index = 0; index < rows.length; index += 1) {
          const rawData = this.normalizeRow(rows[index]);
          const leadData = this.toLead(rawData);
          if (!leadData.name && !leadData.phone && !leadData.placeId && !leadData.website) {
            summary.invalidRows += 1;
            await manager.save(ImportRecord, { importBatchId: batch.id, leadId: null, rowNumber: index + 2, rawData, matchType: null, action: 'invalid' });
            continue;
          }
          const match = await this.findMatch(manager, leadData);
          if (match.lead) {
            const duplicate = index > 0 && await manager.findOne(ImportRecord, { where: { importBatchId: batch.id, leadId: match.lead.id } });
            if (duplicate) {
              summary.duplicateRows += 1;
              await manager.save(ImportRecord, { importBatchId: batch.id, leadId: match.lead.id, rowNumber: index + 2, rawData, matchType: match.type, action: 'duplicate_skipped' });
            } else {
              Object.assign(match.lead, leadData, { lastImportedAt: new Date() });
              await manager.save(Lead, match.lead);
              summary.updatedLeads += 1;
              await manager.save(ImportRecord, { importBatchId: batch.id, leadId: match.lead.id, rowNumber: index + 2, rawData, matchType: match.type, action: 'updated' });
            }
          } else {
            const created = await manager.save(Lead, manager.create(Lead, { ...leadData, lastImportedAt: new Date() }));
            summary.newLeads += 1;
            await manager.save(ImportRecord, { importBatchId: batch.id, leadId: created.id, rowNumber: index + 2, rawData, matchType: 'no_match', action: 'created' });
          }
        }
      });
      Object.assign(batch, summary, { status: 'completed' });
      await this.batches.save(batch);
      return { batchId: batch.id, ...summary, status: batch.status };
    } catch (error) {
      batch.status = 'failed'; batch.errorSummary = error instanceof Error ? error.message : 'Import failed'; await this.batches.save(batch);
      throw error;
    }
  }

  listBatches() { return this.batches.find({ order: { importedAt: 'DESC' } }); }
  async getBatch(id: string) {
    const batch = await this.batches.findOne({ where: { id } });
    if (!batch) throw new NotFoundException('Import batch not found');
    const records = await this.records.find({ where: { importBatchId: id }, order: { rowNumber: 'ASC' } });
    return { batch, records };
  }
  listLeads() { return this.leads.find({ order: { updatedAt: 'DESC' } }); }
}
