import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Capability, RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { SchedulerService } from './scheduler.service';
import {
  CreateAutoBroadcastDto,
  CreateScheduledMessageDto,
  UpdateAutoBroadcastDto,
  UpdateScheduledMessageDto,
} from './dto/scheduler.dto';

@ApiTags('scheduler')
@Controller('sessions/:sessionId')
export class SchedulerController {
  constructor(private readonly scheduler: SchedulerService) {}

  @Capability(ApiKeyCapability.MESSAGES_READ)
  @RequireRole(ApiKeyRole.OPERATOR)
  @Get('scheduled-messages')
  @ApiOperation({ summary: 'List scheduled messages for a session' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  listScheduled(@Param('sessionId') sessionId: string) {
    return this.scheduler.listScheduled(sessionId);
  }

  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @RequireRole(ApiKeyRole.OPERATOR)
  @Post('scheduled-messages')
  @ApiOperation({ summary: 'Schedule a text or media message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  createScheduled(@Param('sessionId') sessionId: string, @Body() dto: CreateScheduledMessageDto) {
    return this.scheduler.createScheduled(sessionId, dto);
  }

  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @RequireRole(ApiKeyRole.OPERATOR)
  @Patch('scheduled-messages/:id')
  @ApiOperation({ summary: 'Update or cancel a scheduled message' })
  updateScheduled(
    @Param('sessionId') sessionId: string,
    @Param('id') id: string,
    @Body() dto: UpdateScheduledMessageDto,
  ) {
    return this.scheduler.updateScheduled(sessionId, id, dto);
  }

  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @RequireRole(ApiKeyRole.OPERATOR)
  @Delete('scheduled-messages/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a scheduled message' })
  async deleteScheduled(@Param('sessionId') sessionId: string, @Param('id') id: string): Promise<void> {
    await this.scheduler.deleteScheduled(sessionId, id);
  }

  @Capability(ApiKeyCapability.MESSAGES_READ)
  @RequireRole(ApiKeyRole.OPERATOR)
  @Get('auto-broadcasts')
  @ApiOperation({ summary: 'List recurring auto-broadcast campaigns for a session' })
  listAutoBroadcasts(@Param('sessionId') sessionId: string) {
    return this.scheduler.listAutoBroadcasts(sessionId);
  }

  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @RequireRole(ApiKeyRole.OPERATOR)
  @Post('auto-broadcasts')
  @ApiOperation({ summary: 'Create a recurring auto-broadcast campaign' })
  createAutoBroadcast(@Param('sessionId') sessionId: string, @Body() dto: CreateAutoBroadcastDto) {
    return this.scheduler.createAutoBroadcast(sessionId, dto);
  }

  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @RequireRole(ApiKeyRole.OPERATOR)
  @Patch('auto-broadcasts/:id')
  @ApiOperation({ summary: 'Update an auto-broadcast campaign' })
  updateAutoBroadcast(
    @Param('sessionId') sessionId: string,
    @Param('id') id: string,
    @Body() dto: UpdateAutoBroadcastDto,
  ) {
    return this.scheduler.updateAutoBroadcast(sessionId, id, dto);
  }

  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @RequireRole(ApiKeyRole.OPERATOR)
  @Delete('auto-broadcasts/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete an auto-broadcast campaign' })
  async deleteAutoBroadcast(@Param('sessionId') sessionId: string, @Param('id') id: string): Promise<void> {
    await this.scheduler.deleteAutoBroadcast(sessionId, id);
  }

  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @RequireRole(ApiKeyRole.OPERATOR)
  @Post('auto-broadcasts/:id/run')
  @ApiOperation({ summary: 'Trigger an auto-broadcast campaign immediately' })
  triggerAutoBroadcast(@Param('sessionId') sessionId: string, @Param('id') id: string) {
    return this.scheduler.triggerAutoBroadcastNow(sessionId, id);
  }
}
