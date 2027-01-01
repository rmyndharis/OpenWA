import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Lead } from './entities/lead.entity';
import { ImportBatch } from './entities/import-batch.entity';
import { ImportRecord } from './entities/import-record.entity';
import { LeadsService } from './leads.service';
import { LeadsController } from './leads.controller';

@Module({
  imports: [TypeOrmModule.forFeature([Lead, ImportBatch, ImportRecord], 'data')],
  controllers: [LeadsController],
  providers: [LeadsService],
})
export class LeadsModule {}
