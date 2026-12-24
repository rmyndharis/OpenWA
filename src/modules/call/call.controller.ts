import { Controller, Post, Param, Body, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam } from '@nestjs/swagger';
import { CallAckResponseDto } from './dto/call-response.dto';
import { CreateCallLinkDto } from './dto/create-call-link.dto';
import { CallLinkResponseDto } from './dto/call-link-response.dto';
import { CallService } from './call.service';
import { Capability, RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { ENGINE_NOT_READY_409 } from '../../common/openapi/engine-status-responses';

@ApiTags('calls')
@Controller('sessions/:sessionId/calls')
export class CallController {
  constructor(private readonly callService: CallService) {}

  @Capability(ApiKeyCapability.CALLS_MANAGE)
  @Post('link')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Generate a shareable WhatsApp call link' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'The generated link', type: CallLinkResponseDto })
  @ApiResponse({ status: 400, description: 'Session is not started, or an invalid type / startTime' })
  @ApiResponse({ status: 403, description: 'WhatsApp generated no link for this request' })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no function to generate a call ' +
      'link with. Nothing was asked of WhatsApp.',
  })
  @ApiResponse({
    status: 503,
    description:
      'No link was generated, so retry after a pause. On Baileys, WhatsApp rate-limited the request (code 429). On ' +
      "whatsapp-web.js, the page's call link bundle failed to load or stayed pending for ten seconds, or the page " +
      'died or stopped answering before the link was asked for. A failure after that is a 500, because a link may ' +
      'have been generated.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async createLink(
    @Param('sessionId') sessionId: string,
    @Body() dto: CreateCallLinkDto,
  ): Promise<CallLinkResponseDto> {
    const link = await this.callService.createCallLink(sessionId, dto.type, dto.startTime);
    return { link };
  }

  @Capability(ApiKeyCapability.CALLS_MANAGE)
  @Post(':callId/reject')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject a ringing incoming call' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'callId', description: 'Call ID from the call.received event' })
  @ApiResponse({ status: 200, description: 'Call rejected', type: CallAckResponseDto })
  @ApiResponse({ status: 400, description: 'Session is not started' })
  @ApiResponse({ status: 404, description: 'Call not found or no longer ringing' })
  @ApiResponse({ status: 501, description: 'The active engine cannot reject a call (whatsapp-web.js)' })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async reject(@Param('sessionId') sessionId: string, @Param('callId') callId: string) {
    await this.callService.rejectCall(sessionId, callId);
    return { success: true };
  }
}
