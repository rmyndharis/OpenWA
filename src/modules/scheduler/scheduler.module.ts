import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduledMessage } from './entities/scheduled-message.entity';
import { AutoBroadcast } from './entities/auto-broadcast.entity';
import { Session } from '../session/entities/session.entity';
import { MessageModule } from '../message/message.module';
import { SessionModule } from '../session/session.module';
import { SchedulerService } from './scheduler.service';
import { SchedulerController } from './scheduler.controller';

@Module({
  imports: [TypeOrmModule.forFeature([ScheduledMessage, AutoBroadcast, Session], 'data'), MessageModule, SessionModule],
  controllers: [SchedulerController],
  providers: [SchedulerService],
  exports: [SchedulerService],
})
export class SchedulerModule {}
