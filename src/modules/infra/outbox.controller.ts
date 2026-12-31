import { Body, Controller, Get, Header, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { CurrentApiKey, RequireRole, RequireUnscopedKey } from '../auth/decorators/auth.decorators';
import { ApiKey, ApiKeyRole } from '../auth/entities/api-key.entity';
import { OutboxService, preview, type Input } from './outbox.service';
@Controller('workflows')
@RequireRole(ApiKeyRole.ADMIN)
@RequireUnscopedKey()
export class OutboxController {
  constructor(private readonly jobs: OutboxService) {}
  private check() {
    if (!this.jobs.enabled) throw new NotFoundException();
  }
  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    this.check();
    return this.jobs.list();
  }
  @Post('preview')
  preview(@Body() input: Input) {
    this.check();
    return preview(input);
  }
  @Post('approve')
  approve(@Body() input: Input, @CurrentApiKey() actor: ApiKey) {
    this.check();
    return this.jobs.submit(input, actor.id);
  }
  @Post(':id/cancel')
  cancel(@Param('id', ParseUUIDPipe) id: string, @CurrentApiKey() actor: ApiKey) {
    this.check();
    return this.jobs.change(id, false, actor.id);
  }
  @Post(':id/retry')
  retry(@Param('id', ParseUUIDPipe) id: string, @CurrentApiKey() actor: ApiKey) {
    this.check();
    return this.jobs.change(id, true, actor.id);
  }
}
