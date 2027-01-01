import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Message } from '../message/entities/message.entity';
import { SendingRiskState } from './entities/sending-risk-state.entity';
import { SendingRiskService } from './sending-risk.service';
import { AntibanEngineService } from './antiban-engine.service';
import { RiskController } from './risk.controller';
import { SessionModule } from '../session/session.module';

@Module({
  imports: [TypeOrmModule.forFeature([Message, SendingRiskState], 'data'), SessionModule],
  controllers: [RiskController],
  providers: [SendingRiskService, AntibanEngineService],
  exports: [SendingRiskService, AntibanEngineService],
})
export class RiskModule {}
