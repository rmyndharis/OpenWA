import { Controller, Get, Post, Put, Delete, Param, Body, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam, ApiBody } from '@nestjs/swagger';
import { LabelAckResponseDto, LabelDto } from './dto/label-response.dto';
import { ChatSummaryDto } from '../session/dto/chat-summary.dto';
import { LabelService } from './label.service';
import { AddLabelDto } from './dto/add-label.dto';
import { UpsertLabelDto } from './dto/upsert-label.dto';
import { Capability, ChatScoped, CurrentApiKey, RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { type ApiKey, ApiKeyRole } from '../auth/entities/api-key.entity';
import { ChatScopeService } from '../auth/chat-scope.service';
import {
  ENGINE_NOT_READY_409,
  ENGINE_NOT_SUPPORTED_501,
  LABEL_NOT_FOUND_404,
} from '../../common/openapi/engine-status-responses';

@ApiTags('labels')
@Controller('sessions/:sessionId/labels')
export class LabelController {
  constructor(
    private readonly labelService: LabelService,
    private readonly chatScope: ChatScopeService,
  ) {}

  @Capability(ApiKeyCapability.LABELS_READ)
  @Get()
  @ApiOperation({ summary: 'Get all labels (WhatsApp Business only)' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 200,
    description: 'List of labels (empty on a personal, non-Business account)',
    type: [LabelDto],
  })
  @ApiResponse({ status: 400, description: 'Session not started' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 501, description: ENGINE_NOT_SUPPORTED_501 })
  @ApiResponse({
    status: 503,
    description:
      'The whatsapp-web.js page connection died mid-read, or WhatsApp Web did not answer within the ' +
      'protocol timeout, so nothing could be read. Retry shortly.',
  })
  async findAll(@Param('sessionId') sessionId: string) {
    return this.labelService.getLabels(sessionId);
  }

  @Capability(ApiKeyCapability.LABELS_READ)
  @Get(':labelId')
  @ApiOperation({ summary: 'Get a specific label by ID' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'labelId', description: 'Label ID' })
  @ApiResponse({ status: 200, description: 'Label details', type: LabelDto })
  @ApiResponse({ status: 400, description: 'Session not started' })
  @ApiResponse({ status: 404, description: 'Label not found' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 501, description: ENGINE_NOT_SUPPORTED_501 })
  @ApiResponse({
    status: 503,
    description:
      'The whatsapp-web.js page connection died mid-read, or WhatsApp Web did not answer within the ' +
      'protocol timeout, so nothing could be read. Retry shortly.',
  })
  async findOne(@Param('sessionId') sessionId: string, @Param('labelId') labelId: string) {
    return this.labelService.getLabelById(sessionId, labelId);
  }

  @ChatScoped('filtered')
  // Each row carries the chat's last message, as the session chat list does, so the route needs what that list needs.
  @Capability(ApiKeyCapability.LABELS_READ, ApiKeyCapability.CHATS_READ, ApiKeyCapability.MESSAGES_READ)
  @Get(':labelId/chats')
  @ApiOperation({
    summary: 'Get every chat carrying a label',
    description:
      'whatsapp-web.js only. Baileys exposes label writes but no label query of any kind, so it ' + 'answers `501`.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'labelId', description: 'Label ID' })
  @ApiResponse({ status: 200, description: 'Chats carrying the label', type: [ChatSummaryDto] })
  @ApiResponse({ status: 400, description: 'Session not started' })
  @ApiResponse({ status: 501, description: 'The active engine cannot list chats by label (Baileys)' })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp Web did not answer (the page died or the command timed out), so nothing could be ' +
      'read. Deliberately not reported as a missing label: no answer says nothing about whether the label ' +
      'exists. The other engine never answers this: Baileys has no label query at all and answers 501 above.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: LABEL_NOT_FOUND_404 })
  async getChatsByLabel(
    @Param('sessionId') sessionId: string,
    @Param('labelId') labelId: string,
    @CurrentApiKey() apiKey?: ApiKey,
  ) {
    return this.chatScope.filter(apiKey, await this.labelService.getChatsByLabel(sessionId, labelId), c => c.id);
  }

  @Capability(ApiKeyCapability.LABELS_WRITE)
  @Put(':labelId')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Create or update a label',
    description:
      'Baileys only. `PUT` rather than `POST` because the label id is chosen by the caller: WhatsApp ' +
      'carries one `label_edit` write keyed on that id, so whether this creates or updates depends ' +
      'purely on whether the id already exists, and there is no server-assigned id to return.\n\n' +
      '**Choose an unused id to create.** Reusing one silently rewrites that label rather than ' +
      'failing, because the protocol has no create-only form. The write replaces the whole label, so ' +
      'send every field it should keep: an omitted name or colour is not preserved.\n\n' +
      'whatsapp-web.js can read and assign labels but cannot edit one, and answers `501`.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'labelId', description: 'Label ID — caller-chosen' })
  @ApiBody({
    type: UpsertLabelDto,
    examples: {
      whole: { summary: 'Every field: the write replaces the whole label', value: { name: 'VIP customer', color: 3 } },
    },
  })
  @ApiResponse({ status: 200, description: 'Label created or updated', type: LabelAckResponseDto })
  @ApiResponse({ status: 400, description: 'Session not started, or validation failed' })
  @ApiResponse({ status: 501, description: 'The active engine cannot edit labels (whatsapp-web.js)' })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async upsertLabel(
    @Param('sessionId') sessionId: string,
    @Param('labelId') labelId: string,
    @Body() dto: UpsertLabelDto,
  ): Promise<{ success: boolean }> {
    await this.labelService.upsertLabel(sessionId, labelId, dto);
    return { success: true };
  }

  @Capability(ApiKeyCapability.LABELS_WRITE)
  @Delete(':labelId')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Delete a label',
    description:
      'Baileys only. The label disappears from every chat it was on. whatsapp-web.js cannot edit ' +
      'labels and answers `501`.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'labelId', description: 'Label ID' })
  @ApiResponse({ status: 200, description: 'Label deleted', type: LabelAckResponseDto })
  @ApiResponse({ status: 400, description: 'Session not started' })
  @ApiResponse({ status: 501, description: 'The active engine cannot edit labels (whatsapp-web.js)' })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async deleteLabel(
    @Param('sessionId') sessionId: string,
    @Param('labelId') labelId: string,
  ): Promise<{ success: boolean }> {
    await this.labelService.deleteLabel(sessionId, labelId);
    return { success: true };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.LABELS_READ)
  @Get('chat/:chatId')
  @ApiOperation({ summary: 'Get labels for a specific chat' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'chatId', description: 'Chat ID' })
  @ApiResponse({
    status: 200,
    description: 'Labels of the chat, none for a number the session has no chat with',
    type: [LabelDto],
  })
  @ApiResponse({ status: 400, description: 'Session not started' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 501, description: ENGINE_NOT_SUPPORTED_501 })
  @ApiResponse({
    status: 503,
    description:
      'The whatsapp-web.js page connection died mid-read, or WhatsApp Web did not answer within the ' +
      'protocol timeout, so nothing could be read. Retry shortly.',
  })
  async getChatLabels(@Param('sessionId') sessionId: string, @Param('chatId') chatId: string) {
    return this.labelService.getChatLabels(sessionId, chatId);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.LABELS_WRITE)
  @Post('chat/:chatId')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Add a label to a chat' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'chatId', description: 'Chat ID' })
  @ApiBody({ type: AddLabelDto })
  @ApiResponse({ status: 200, description: 'Label added to chat', type: LabelAckResponseDto })
  @ApiResponse({ status: 400, description: 'Session not started, validation failed, or a malformed chat id' })
  @ApiResponse({
    status: 404,
    description:
      'The chat does not exist on this session, or the account has no label with this id, so nothing was ' +
      'written (whatsapp-web.js)',
  })
  @ApiResponse({
    status: 422,
    description: 'Labels require a WhatsApp Business account, or the chat type has no labels',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came. On whatsapp-web.js, also when WhatsApp Web ' +
      "did not store the change: the chat's labels are unchanged.",
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async addLabelToChat(
    @Param('sessionId') sessionId: string,
    @Param('chatId') chatId: string,
    @Body() body: AddLabelDto,
  ) {
    await this.labelService.addLabelToChat(sessionId, chatId, body.labelId);
    return { success: true };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.LABELS_WRITE)
  @Delete('chat/:chatId/:labelId')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Remove a label from a chat' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'chatId', description: 'Chat ID' })
  @ApiParam({ name: 'labelId', description: 'Label ID to remove' })
  @ApiResponse({ status: 200, description: 'Label removed from chat', type: LabelAckResponseDto })
  @ApiResponse({ status: 400, description: 'Session not started, or a malformed chat id' })
  @ApiResponse({
    status: 404,
    description: 'The chat does not exist on this session, so nothing was written (whatsapp-web.js)',
  })
  @ApiResponse({
    status: 422,
    description: 'Labels require a WhatsApp Business account, or the chat type has no labels',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came. On whatsapp-web.js, also when WhatsApp Web ' +
      "did not store the change: the chat's labels are unchanged.",
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async removeLabelFromChat(
    @Param('sessionId') sessionId: string,
    @Param('chatId') chatId: string,
    @Param('labelId') labelId: string,
  ) {
    await this.labelService.removeLabelFromChat(sessionId, chatId, labelId);
    return { success: true };
  }
}
