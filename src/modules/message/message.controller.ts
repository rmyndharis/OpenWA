import {
  BadRequestException,
  Controller,
  Post,
  Get,
  Param,
  Body,
  Query,
  Res,
  HttpCode,
  HttpStatus,
  StreamableFile,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam, ApiQuery, ApiBody } from '@nestjs/swagger';
import type { Response } from 'express';
import { retryAfterWhenBusy, storedFileAttachment } from '../../common/storage/storage-transfer';
import { MessageService } from './message.service';
import { BulkMessageService } from './bulk-message.service';
import {
  SendTextMessageDto,
  SendMediaMessageDto,
  SendAudioMessageDto,
  MessageResponseDto,
  SEND_TEXT_BODY_EXAMPLES,
  SEND_IMAGE_BODY_EXAMPLES,
  SEND_VIDEO_BODY_EXAMPLES,
  SEND_AUDIO_BODY_EXAMPLES,
  SEND_DOCUMENT_BODY_EXAMPLES,
  SEND_STICKER_BODY_EXAMPLES,
  SEND_LOCATION_BODY_EXAMPLES,
  SEND_CONTACT_BODY_EXAMPLES,
  SEND_POLL_BODY_EXAMPLES,
  SendAlbumMessageDto,
  AlbumResponseDto,
  SEND_ALBUM_BODY_EXAMPLES,
} from './dto';
import { SendTemplateMessageDto } from './dto/send-template.dto';
import { SendInteractiveMessageDto, SEND_INTERACTIVE_BODY_EXAMPLES } from './dto/send-interactive.dto';
import {
  SendBulkMessageDto,
  BulkMessageResponseDto,
  BatchStatusResponseDto,
  BatchCancelResponseDto,
} from './dto/bulk-message.dto';
import {
  MessageActionResponseDto,
  MessageListResponseDto,
  ChatHistoryMessageDto,
  MessageReactionDto,
  MessageReceiptsResponseDto,
  StoreMessageMediaResponseDto,
} from './dto/message-responses.dto';
import {
  SendLocationDto,
  SendContactDto,
  SendPollDto,
  ReplyMessageDto,
  ForwardMessageDto,
  ReactMessageDto,
  DeleteMessageDto,
  EditMessageDto,
  PinMessageDto,
  StarMessageDto,
  VotePollDto,
  ClickButtonDto,
  UnpinMessageDto,
} from './dto/message-actions.dto';
import {
  Capability,
  ChatQuotedAllowed,
  ChatScoped,
  CurrentApiKey,
  RequireRole,
} from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { type ApiKey, ApiKeyRole } from '../auth/entities/api-key.entity';
import { ChatScopeService } from '../auth/chat-scope.service';
import { parseMessageWindow } from './message-window';
import {
  CHANNEL_MEDIA_501,
  CUSTOM_LINK_PREVIEW_501,
  ENGINE_NOT_READY_409,
  ENGINE_NOT_SUPPORTED_501,
  MEDIA_TOO_LARGE_413,
  ALBUM_TOO_LARGE_413,
  ALBUM_PARTIALLY_SENT_409,
  BULK_MEDIA_TOO_LARGE_413,
  MEDIA_URL_PROXY_503,
  MESSAGE_NOT_FOUND_404,
  PREVIEW_IMAGE_PROXY_503,
  PREVIEW_IMAGE_TOO_LARGE_413,
  QUOTED_MESSAGE_NOT_FOUND_404,
  RECIPIENT_UNREACHABLE_400,
  SEND_503,
  CHANNEL_CHANGE_503,
  CHANNEL_POST_ID_503,
  MESSAGE_CHANGE_409,
  MESSAGE_CHANGE_503,
} from '../../common/openapi/engine-status-responses';
import { IdempotentSend } from './idempotency/idempotent-send.decorator';

// whatsapp-web.js drops these sends without an error, so its adapter refuses them up front
// (ensureSendable in wwebjs-messaging.ts). The contract keeps one entry per status, so on a route
// that already declares a 501 these are appended to its text rather than declared again.
const CHANNEL_OR_BROADCAST = 'a channel (`<id>@newsletter`) or a status or broadcast list (`@broadcast`)';
const QUOTED_SEND_501 = `whatsapp-web.js also refuses a send with \`quotedMessageId\` to ${CHANNEL_OR_BROADCAST}; nothing is sent.`;
const wwebjsRefuses501 = (what: string): string => `whatsapp-web.js cannot send ${what}; nothing is sent.`;

// whatsapp-web.js converts a video sticker with the ffmpeg of the host before it calls the page, so a failed conversion
// sends nothing and never counts toward the send breaker.
const WWJS_STICKER_CONVERSION_400 =
  'On whatsapp-web.js, also a video that ffmpeg refused (its reason is included): nothing was sent.';
const WWJS_STICKER_CONVERSION_503 =
  'On whatsapp-web.js, also when the ffmpeg of the host is missing or cannot run the video conversion: nothing was sent.';

// whatsapp-web.js posts to a channel through a job of WhatsApp Web that answers with WhatsApp's own code.
const WWJS_CHANNEL_POST_403 =
  'On whatsapp-web.js, WhatsApp refused a post to a channel: nothing was published, and a keyed send frees its ' +
  '`Idempotency-Key`.';
const WWJS_CHANNEL_POST_503 =
  'On whatsapp-web.js, also when WhatsApp answers a post to a channel with a rate limit, a timeout or a server error: ' +
  'nothing was published, and a keyed send frees its `Idempotency-Key`.';

@ApiTags('messages')
@Controller('sessions/:sessionId/messages')
export class MessageController {
  constructor(
    private readonly messageService: MessageService,
    private readonly bulkMessageService: BulkMessageService,
    private readonly chatScope: ChatScopeService,
  ) {}

  // Fenced on the optional ?chatId=: the guard checks it when present, and requireChat refuses a
  // chat-restricted key that omits it, so such a key reads only its own chats' stored history.
  @ApiQuery({
    name: 'messageId',
    required: false,
    type: String,
    description: 'Exact WhatsApp message reference; remains scoped to the session and chat.',
  })
  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_READ)
  @Get()
  @ApiOperation({ summary: 'Get message history for a session' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiQuery({
    name: 'chatId',
    required: false,
    type: String,
    description: 'Filter by chat ID. Required for an API key restricted to selected chats.',
  })
  @ApiQuery({
    name: 'from',
    required: false,
    type: String,
    description:
      'Filter by sender. A phone also matches group messages via the author field and any lid that resolves to it.',
  })
  @ApiQuery({ name: 'limit', required: false, type: 'integer', description: 'Max messages to return (default 50)' })
  @ApiQuery({ name: 'offset', required: false, type: 'integer', description: 'Offset for pagination' })
  @ApiQuery({
    name: 'inlineMedia',
    required: false,
    type: Boolean,
    description:
      "Set false to omit inline media payloads, leaving each row's { omitted, sizeBytes } marker and " +
      'the media endpoint. The inline-media budget is per response, so a paged walk pulls it afresh on ' +
      'every page; default true.',
  })
  @ApiQuery({
    name: 'after',
    required: false,
    type: String,
    description:
      'Keyset cursor: the id of the last message of the previous page. Anchors the window to a row ' +
      'rather than a count, so a message arriving mid-walk cannot shift it. Takes precedence over offset.',
  })
  @ApiResponse({
    status: 200,
    description: 'Message history',
    type: MessageListResponseDto,
  })
  @ApiQuery({
    name: 'since',
    required: false,
    type: Number,
    description: 'Inclusive message-time lower bound, Unix epoch milliseconds (not ingestion time).',
  })
  @ApiQuery({
    name: 'until',
    required: false,
    type: Number,
    description: 'Exclusive message-time upper bound, Unix epoch milliseconds.',
  })
  @ApiQuery({ name: 'direction', required: false, enum: ['incoming', 'outgoing'] })
  @ApiQuery({
    name: 'type',
    required: false,
    type: String,
    description: 'Exact stored message type token, e.g. text, image, voice.',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    enum: ['createdAt', 'timestamp'],
    description:
      'Newest first. Default createdAt preserves existing ordering; timestamp uses message time and excludes rows without a known timestamp.',
  })
  @ApiResponse({
    status: 400,
    description:
      'Invalid message filters or an unknown cursor. With time, direction, type or message-reference filters, ' +
      'the cursor must belong to the same selection.',
  })
  @ApiResponse({
    status: 403,
    description:
      'The API key is restricted to selected chats and either sent no `chatId` or named a chat outside ' +
      'its allowlist.',
  })
  async getMessages(
    @Param('sessionId') sessionId: string,
    @Query('chatId') chatId?: string | string[],
    @Query('from') from?: string | string[],
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('after') after?: string | string[],
    @Query('inlineMedia') inlineMedia?: string,
    @CurrentApiKey() apiKey?: ApiKey,
    @Query('since') since?: string,
    @Query('until') until?: string,
    @Query('direction') direction?: string,
    @Query('orderBy') orderBy?: string,
    @Query('type') type?: string,
    @Query('messageId') messageId?: string | string[],
  ) {
    if (chatId !== undefined && (typeof chatId !== 'string' || chatId.includes('\0'))) {
      throw new BadRequestException('chatId must be a single string without NUL bytes');
    }
    if (from !== undefined && (typeof from !== 'string' || from.includes('\0'))) {
      throw new BadRequestException('from must be a single string without NUL bytes');
    }
    if (after !== undefined && (typeof after !== 'string' || after.includes('\0'))) {
      throw new BadRequestException('after must be a single string without NUL bytes');
    }
    this.chatScope.requireChat(apiKey, chatId);
    return this.messageService.getMessages(sessionId, {
      ...parseMessageWindow({ since, until, direction, orderBy, type, messageId }),
      chatId,
      from,
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
      // Blank means absent, as it already does for `limit` and `offset` above. A client templating
      // a cursor it has not got yet sends `?after=`, and the service only skips the keyset branch
      // on `undefined`: the empty string reached the anchor lookup, matched no row, and turned a
      // working list request into a 400.
      after: after?.trim() || undefined,
      // Opt-out, so anything but an explicit false keeps today's behaviour. Same string pair the
      // opt-in flags on this controller accept, read the other way round.
      inlineMedia: inlineMedia !== 'false' && inlineMedia !== '0',
    });
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-text')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send a text message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  // Without an explicit example Swagger UI samples the body from EVERY property, which pairs
  // `linkPreview: false` with a `customLinkPreview` — the combination sendText rejects (#1068).
  @ApiBody({ type: SendTextMessageDto, examples: SEND_TEXT_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Message sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Session not active or invalid request',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: QUOTED_MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: `${CUSTOM_LINK_PREVIEW_501} ${QUOTED_SEND_501}` })
  @ApiResponse({ status: 413, description: PREVIEW_IMAGE_TOO_LARGE_413 })
  @ApiResponse({ status: 403, description: WWJS_CHANNEL_POST_403 })
  @ApiResponse({ status: 503, description: `${PREVIEW_IMAGE_PROXY_503} ${SEND_503} ${WWJS_CHANNEL_POST_503}` })
  async sendText(@Param('sessionId') sessionId: string, @Body() dto: SendTextMessageDto): Promise<MessageResponseDto> {
    return this.messageService.sendText(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND, ApiKeyCapability.TEMPLATES_READ)
  @Post('send-template')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Render a stored text template and send it as a text message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 201,
    description: 'Template rendered and sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Session not active or invalid request',
  })
  @ApiResponse({ status: 404, description: 'Template not found' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 403, description: WWJS_CHANNEL_POST_403 })
  @ApiResponse({ status: 503, description: `${SEND_503} ${WWJS_CHANNEL_POST_503}` })
  async sendTemplate(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendTemplateMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendTemplate(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-image')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send an image message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  // Without an explicit example Swagger UI samples `url` AND `base64` into the body, and base64 wins
  // in buildMediaInput — so Execute uploaded the literal string "string" instead of the URL (#1068).
  @ApiBody({ type: SendMediaMessageDto, examples: SEND_IMAGE_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Image sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Session not active, invalid request, or a url that answers non-2xx, times out or cannot be reached',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: QUOTED_MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: `${CHANNEL_MEDIA_501} ${QUOTED_SEND_501}` })
  @ApiResponse({ status: 413, description: MEDIA_TOO_LARGE_413 })
  @ApiResponse({ status: 503, description: `${MEDIA_URL_PROXY_503} ${SEND_503}` })
  async sendImage(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendMediaMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendImage(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-album')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send photos as one album',
    description:
      'Baileys only, to a contact or a group. Every photo is paced and passes the message:sending hook as a single image send would, and is ' +
      'fetched and checked, before anything goes out. Each photo is its own message, with `album.id` and `album.index`.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SendAlbumMessageDto, examples: SEND_ALBUM_BODY_EXAMPLES })
  @ApiResponse({ status: 201, description: 'Album sent', type: AlbumResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'Session not active or invalid request: fewer than 2 or more than 30 photos, a channel, status or broadcast list, ' +
      'a photo that is not a readable ' +
      'image, a plugin veto, or a url that answers non-2xx, times out or cannot be reached. Nothing was sent.',
  })
  @ApiResponse({ status: 409, description: `${ENGINE_NOT_READY_409} ${ALBUM_PARTIALLY_SENT_409}` })
  @ApiResponse({ status: 413, description: ALBUM_TOO_LARGE_413 })
  @ApiResponse({ status: 429, description: 'Send pacing refused one of the photos; nothing was sent.' })
  @ApiResponse({ status: 501, description: 'The whatsapp-web.js engine cannot send an album.' })
  @ApiResponse({ status: 503, description: `${MEDIA_URL_PROXY_503} ${SEND_503}` })
  async sendAlbum(@Param('sessionId') sessionId: string, @Body() dto: SendAlbumMessageDto): Promise<AlbumResponseDto> {
    return this.messageService.sendAlbum(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-video')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send a video message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SendMediaMessageDto, examples: SEND_VIDEO_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Video sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Session not active, invalid request, or a url that answers non-2xx, times out or cannot be reached',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: QUOTED_MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: `${CHANNEL_MEDIA_501} ${QUOTED_SEND_501}` })
  @ApiResponse({ status: 413, description: MEDIA_TOO_LARGE_413 })
  @ApiResponse({ status: 503, description: `${MEDIA_URL_PROXY_503} ${SEND_503}` })
  async sendVideo(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendMediaMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendVideo(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-audio')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send an audio/voice message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SendAudioMessageDto, examples: SEND_AUDIO_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Audio sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Session not active, invalid request, or a url that answers non-2xx, times out or cannot be reached',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: QUOTED_MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: `${CHANNEL_MEDIA_501} ${QUOTED_SEND_501}` })
  @ApiResponse({ status: 413, description: MEDIA_TOO_LARGE_413 })
  @ApiResponse({ status: 503, description: `${MEDIA_URL_PROXY_503} ${SEND_503}` })
  async sendAudio(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendAudioMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendAudio(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-document')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send a document/file' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SendMediaMessageDto, examples: SEND_DOCUMENT_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Document sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Session not active, invalid request, or a url that answers non-2xx, times out or cannot be reached',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: QUOTED_MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: `${CHANNEL_MEDIA_501} ${QUOTED_SEND_501}` })
  @ApiResponse({ status: 413, description: MEDIA_TOO_LARGE_413 })
  @ApiResponse({ status: 503, description: `${MEDIA_URL_PROXY_503} ${SEND_503}` })
  async sendDocument(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendMediaMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendDocument(sessionId, dto);
  }

  // ========== Phase 3: Extended Messaging ==========

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-location')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send a location message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SendLocationDto, examples: SEND_LOCATION_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Location sent',
    type: MessageResponseDto,
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: QUOTED_MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 400, description: RECIPIENT_UNREACHABLE_400 })
  @ApiResponse({ status: 501, description: wwebjsRefuses501(`a location to ${CHANNEL_OR_BROADCAST}`) })
  @ApiResponse({ status: 503, description: SEND_503 })
  async sendLocation(@Param('sessionId') sessionId: string, @Body() dto: SendLocationDto): Promise<MessageResponseDto> {
    return this.messageService.sendLocation(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-contact')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send a contact card message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SendContactDto, examples: SEND_CONTACT_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Contact sent',
    type: MessageResponseDto,
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: QUOTED_MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 400, description: RECIPIENT_UNREACHABLE_400 })
  @ApiResponse({ status: 501, description: wwebjsRefuses501(`a contact card to ${CHANNEL_OR_BROADCAST}`) })
  @ApiResponse({ status: 503, description: SEND_503 })
  async sendContact(@Param('sessionId') sessionId: string, @Body() dto: SendContactDto): Promise<MessageResponseDto> {
    return this.messageService.sendContact(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-sticker')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send a sticker message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SendMediaMessageDto, examples: SEND_STICKER_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Sticker sent',
    type: MessageResponseDto,
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: QUOTED_MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 400, description: `${RECIPIENT_UNREACHABLE_400} ${WWJS_STICKER_CONVERSION_400}` })
  @ApiResponse({
    status: 501,
    description: `${CHANNEL_MEDIA_501} ${wwebjsRefuses501('a sticker to a status or broadcast list (`@broadcast`) either')}`,
  })
  @ApiResponse({ status: 413, description: MEDIA_TOO_LARGE_413 })
  @ApiResponse({
    status: 503,
    description: `${MEDIA_URL_PROXY_503} ${SEND_503} ${WWJS_STICKER_CONVERSION_503}`,
  })
  async sendSticker(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendMediaMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendSticker(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-interactive')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send an interactive message with reply, copy or URL buttons (Baileys only)',
    description:
      'Experimental individual-chat interactive controls. A successful response means the engine accepted the send, not that every WhatsApp client rendered the buttons.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SendInteractiveMessageDto, examples: SEND_INTERACTIVE_BODY_EXAMPLES })
  @ApiResponse({ status: 201, description: 'Interactive message sent', type: MessageResponseDto })
  @ApiResponse({ status: 400, description: RECIPIENT_UNREACHABLE_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({
    status: 501,
    description: 'Interactive sends are not available on whatsapp-web.js; nothing was sent.',
  })
  @ApiResponse({ status: 503, description: SEND_503 })
  async sendInteractive(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendInteractiveMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendInteractive(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-poll')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send a native WhatsApp poll' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SendPollDto, examples: SEND_POLL_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Poll sent',
    type: MessageResponseDto,
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: QUOTED_MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 400, description: RECIPIENT_UNREACHABLE_400 })
  @ApiResponse({
    status: 501,
    description: wwebjsRefuses501(
      'a poll to a status or broadcast list (`@broadcast`), nor one with `quotedMessageId` to a channel (`<id>@newsletter`)',
    ),
  })
  @ApiResponse({ status: 403, description: WWJS_CHANNEL_POST_403 })
  @ApiResponse({ status: 503, description: `${SEND_503} ${WWJS_CHANNEL_POST_503}` })
  async sendPoll(@Param('sessionId') sessionId: string, @Body() dto: SendPollDto): Promise<MessageResponseDto> {
    return this.messageService.sendPoll(sessionId, dto);
  }

  @ChatQuotedAllowed()
  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('reply')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Reply to a message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 201,
    description: 'Reply sent',
    type: MessageResponseDto,
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 400, description: RECIPIENT_UNREACHABLE_400 })
  @ApiResponse({ status: 404, description: MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: wwebjsRefuses501(`a reply to ${CHANNEL_OR_BROADCAST}`) })
  @ApiResponse({
    status: 503,
    description:
      SEND_503 +
      ' On whatsapp-web.js, also when WhatsApp Web does not answer the lookup of the quoted message in time: nothing ' +
      'was sent, and a keyed send frees its `Idempotency-Key`.',
  })
  async reply(@Param('sessionId') sessionId: string, @Body() dto: ReplyMessageDto): Promise<MessageResponseDto> {
    return this.messageService.reply(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('click-button')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Click a button on a WhatsApp Business prompt (Baileys only)',
    description:
      'Sends a structured button/list reply quoted to a previously received prompt. Not a native UI ' +
      'tap, so WhatsApp may reject it or treat it differently. Classic button/template/list prompts ' +
      'are supported; native-flow interactiveMessage replies are unverified. whatsapp-web.js ' +
      'returns 501. ' +
      'URL/call CTA buttons cannot be clicked this way. The prompt must still be in the engine store ' +
      '(a reloaded bubble can render choices from persisted metadata and then 404).',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 201,
    description: 'Button reply sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Session not active, prompt is not clickable, buttonId is not among its choices, or recipient unreachable',
  })
  @ApiResponse({ status: 404, description: MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: ENGINE_NOT_SUPPORTED_501 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 503, description: SEND_503 })
  async clickButton(@Param('sessionId') sessionId: string, @Body() dto: ClickButtonDto): Promise<MessageResponseDto> {
    return this.messageService.clickButton(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND, ApiKeyCapability.MESSAGES_READ)
  @Post('forward')
  @IdempotentSend()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Forward a message to another chat' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 201,
    description:
      "Message forwarded. `messageId` is the forwarded copy's id, or an empty string when the engine could not " +
      'read it back.',
    type: MessageResponseDto,
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 400, description: RECIPIENT_UNREACHABLE_400 })
  @ApiResponse({ status: 404, description: MESSAGE_NOT_FOUND_404 })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no function to forward a message ' +
      'with. Nothing was sent.',
  })
  @ApiResponse({
    status: 500,
    description:
      'On whatsapp-web.js, `ENGINE_PAGE_ERROR` with the name `ForwardFailed` when WhatsApp Web did not add the copy to ' +
      'the chat: nothing was sent, and a keyed send frees its `Idempotency-Key`.',
  })
  @ApiResponse({
    status: 503,
    description:
      SEND_503 +
      ' On whatsapp-web.js, also when WhatsApp Web does not answer the lookup of the message in time, or when the ' +
      "page's forward message bundle fails to load or stays pending for ten seconds: nothing was sent, and a keyed " +
      'send frees its `Idempotency-Key`.',
  })
  async forward(@Param('sessionId') sessionId: string, @Body() dto: ForwardMessageDto): Promise<MessageResponseDto> {
    return this.messageService.forward(sessionId, dto);
  }

  // ========== Phase 3: Reactions ==========

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('react')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Add or remove a reaction to a message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 200,
    description: 'Reaction added or removed. Send empty emoji to remove reaction.',
    type: MessageActionResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Session not active or invalid request',
  })
  @ApiResponse({
    status: 403,
    description:
      'WhatsApp refused the reaction. On whatsapp-web.js this is answered for a channel post only: in a chat a reaction ' +
      'that WhatsApp Web could not send is a `500`.',
  })
  @ApiResponse({ status: 409, description: MESSAGE_CHANGE_409 })
  @ApiResponse({ status: 404, description: MESSAGE_NOT_FOUND_404 })
  @ApiResponse({
    status: 503,
    description:
      MESSAGE_CHANGE_503 +
      ' ' +
      CHANNEL_POST_ID_503 +
      ' ' +
      'The whatsapp-web.js page connection died mid-request, or WhatsApp Web did not answer within the ' +
      'request budget. The change may or may not have been applied; ' +
      'repeating the request is safe, since it converges on the same state. On whatsapp-web.js, also when WhatsApp did ' +
      'not take a reaction to a channel post, or has not given the post its server id yet (nothing was sent).',
  })
  async react(@Param('sessionId') sessionId: string, @Body() dto: ReactMessageDto): Promise<{ success: boolean }> {
    await this.messageService.reactToMessage(sessionId, dto);
    return { success: true };
  }

  // Declared before ':chatId/history': Express takes the first matching route, so a batch whose
  // caller-supplied id is 'history' would otherwise be read as the chat history of chat 'batch'.
  @Capability(ApiKeyCapability.MESSAGES_READ)
  @Get('batch/:batchId')
  @ApiOperation({ summary: 'Get batch processing status' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'batchId', description: 'Batch ID' })
  @ApiResponse({
    status: 200,
    description: 'Batch status and progress',
    type: BatchStatusResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Batch not found',
  })
  @ApiResponse({
    status: 403,
    description:
      'The calling key is restricted with `allowedChats`. A batch row has no key owner, so the ' +
      "status cannot be checked against the key's allowlist and a chat-restricted key is refused; " +
      'use the single-send routes instead.',
  })
  async getBatchStatus(@Param('sessionId') sessionId: string, @Param('batchId') batchId: string) {
    const batch = await this.bulkMessageService.getBatchStatus(sessionId, batchId);
    return {
      batchId: batch.batchId,
      status: batch.status,
      progress: batch.progress,
      results: batch.results,
      startedAt: batch.startedAt,
      completedAt: batch.completedAt,
    };
  }

  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('batch/:batchId/cancel')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel a running batch' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'batchId', description: 'Batch ID' })
  @ApiResponse({
    status: 200,
    description: 'Batch cancelled',
    type: BatchCancelResponseDto,
  })
  @ApiResponse({
    status: 403,
    description:
      'The calling key is restricted with `allowedChats`. A batch row has no key owner, so the ' +
      "cancel cannot be checked against the key's allowlist and a chat-restricted key is refused.",
  })
  @ApiResponse({
    status: 400,
    description: 'Batch already completed, cancelled, or failed (terminal statuses are exclusive)',
  })
  @ApiResponse({
    status: 404,
    description: 'Batch not found',
  })
  async cancelBatch(@Param('sessionId') sessionId: string, @Param('batchId') batchId: string) {
    const batch = await this.bulkMessageService.cancelBatch(sessionId, batchId);
    return {
      batchId: batch.batchId,
      status: batch.status,
      progress: batch.progress,
    };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_READ)
  @Get(':chatId/history')
  @ApiOperation({
    summary: 'Fetch chat history live from WhatsApp',
    description:
      'Reads messages directly from the WhatsApp client for the given chat, bypassing the local DB. ' +
      'Useful for retrieving messages that arrived before the gateway was started.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'chatId', description: 'Chat ID (e.g. 1234567890@c.us or groupId@g.us)' })
  @ApiQuery({ name: 'limit', required: false, type: 'integer', description: 'Max messages to return (default 50)' })
  @ApiQuery({
    name: 'includeMedia',
    required: false,
    type: Boolean,
    description: 'When true, downloads media (base64) for messages that have it. Slower; default false.',
  })
  @ApiQuery({
    name: 'deep',
    required: false,
    type: Boolean,
    description:
      'When true, raises the limit ceiling from 100 to 2000 for reaching further back in history ' +
      '(whatsapp-web.js only; loads earlier messages on demand). Forces metadata-only (includeMedia ' +
      'is ignored). Large/slow requests may increase WhatsApp rate-limiting risk; default false.',
  })
  @ApiResponse({
    status: 200,
    description: 'Chat history (most recent messages, oldest first), none for a number the session has no chat with',
    type: [ChatHistoryMessageDto],
  })
  @ApiResponse({ status: 400, description: 'Session not active' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 501, description: ENGINE_NOT_SUPPORTED_501 })
  @ApiResponse({
    status: 503,
    description:
      'The whatsapp-web.js page connection died mid-read, or WhatsApp Web did not answer within the ' +
      'protocol timeout, so nothing could be read. Retry shortly.',
  })
  async getChatHistory(
    @Param('sessionId') sessionId: string,
    @Param('chatId') chatId: string,
    @Query('limit') limit?: string,
    @Query('includeMedia') includeMedia?: string,
    @Query('deep') deep?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    // Parse the limit defensively: a non-numeric query value (?limit=abc) yields NaN,
    // so fall back to undefined and let the service apply its default + clamp.
    const parsedLimit = limit ? parseInt(limit, 10) : undefined;
    // A client that disconnects mid-history (includeMedia can mean dozens of multi-MB downloads) must
    // stop the loop: `close` fires on premature disconnect AND after a normal finish — aborting then is
    // a no-op because the loop has already run to completion.
    const abort = new AbortController();
    res?.on('close', () => abort.abort());
    return this.messageService.getChatHistory(
      sessionId,
      chatId,
      parsedLimit !== undefined && !Number.isNaN(parsedLimit) ? parsedLimit : undefined,
      includeMedia === 'true' || includeMedia === '1',
      deep === 'true' || deep === '1',
      abort.signal,
    );
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_READ)
  @Get(':chatId/:messageId/reactions')
  @ApiOperation({ summary: 'Get reactions for a specific message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'chatId', description: 'Chat ID containing the message' })
  @ApiParam({ name: 'messageId', description: 'Message ID to get reactions for' })
  @ApiResponse({
    status: 200,
    description: 'List of reactions with senders',
    type: [MessageReactionDto],
  })
  @ApiResponse({ status: 400, description: 'Session not active' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: MESSAGE_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: ENGINE_NOT_SUPPORTED_501 })
  @ApiResponse({
    status: 503,
    description:
      'The whatsapp-web.js page connection died mid-read, or WhatsApp Web did not answer within the ' +
      'protocol timeout, so nothing could be read. Retry shortly.',
  })
  async getReactions(
    @Param('sessionId') sessionId: string,
    @Param('chatId') chatId: string,
    @Param('messageId') messageId: string,
  ) {
    return this.messageService.getMessageReactions(sessionId, chatId, messageId);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_READ)
  @Get(':chatId/:messageId/receipts')
  @ApiOperation({ summary: 'Get delivery and read receipts for a specific message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'chatId', description: 'Chat ID containing the message' })
  @ApiParam({
    name: 'messageId',
    description: 'Full serialized ID of a message this account sent, as the send routes return it',
  })
  @ApiResponse({
    status: 200,
    description: 'Message delivery and read receipts with timestamps',
    type: MessageReceiptsResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Session not active' })
  @ApiResponse({
    status: 403,
    description:
      'The message was received, not sent by this account (only its own messages carry receipts), or the ' +
      "API key's role, session or chat scope, capability blocklist, or IP allow-list does not allow this operation.",
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({
    status: 404,
    description:
      'No such message in this chat: the id is not a full serialized message id, WhatsApp Web no longer ' +
      'holds the message, or the message belongs to another chat.',
  })
  @ApiResponse({ status: 501, description: ENGINE_NOT_SUPPORTED_501 })
  @ApiResponse({
    status: 503,
    description:
      'The whatsapp-web.js page connection died mid-read, or WhatsApp Web did not answer within the ' +
      'protocol timeout, so nothing could be read. Retry shortly.',
  })
  async getReceipts(
    @Param('sessionId') sessionId: string,
    @Param('chatId') chatId: string,
    @Param('messageId') messageId: string,
  ) {
    return this.messageService.getMessageReceipts(sessionId, chatId, messageId);
  }

  // Three path segments, so it never collides with `:chatId/history` (two) regardless of
  // declaration order — Nest/Express match on segment count first.
  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_READ)
  @Get(':chatId/:messageId/media')
  @ApiOperation({ summary: 'Download a message’s stored media' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'chatId', description: 'Chat ID containing the message' })
  @ApiParam({ name: 'messageId', description: 'WhatsApp message ID whose media to download' })
  @ApiResponse({
    status: 200,
    description:
      'The media bytes — the archived file when one exists, else the inline copy stored on the ' +
      'message row (which is how media sent by this account is served) — as an attachment.',
    content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({
    status: 404,
    description:
      'No stored media for this message — it carries no media, media download was disabled or the ' +
      'payload was over the cap when it was stored (size-only marker), it was a URL-based API send ' +
      '(the gateway stores none of those bytes, though on whatsapp-web.js the own-send echo may), or ' +
      'the message is not in this gateway’s history.',
  })
  @ApiResponse({
    status: 503,
    description:
      'On S3 storage, the gateway already has 50 media downloads open across the status and chat media ' +
      'routes. Retry once the Retry-After header (1 second) has passed.',
  })
  async getChatMedia(
    @Param('sessionId') sessionId: string,
    @Param('chatId') chatId: string,
    @Param('messageId') messageId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { mimetype, ...source } = await this.messageService
      .getChatMedia(sessionId, chatId, messageId)
      .catch(retryAfterWhenBusy(res));
    // attachment + nosniff together: the mimetype is already reduced to an inert set, and forcing a
    // download means even a mistake there cannot render as active content on the API origin. The
    // dashboard renders chat media from the inline copy, so nothing depends on inline display here.
    return storedFileAttachment(res, source, mimetype);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_READ)
  @Post(':chatId/:messageId/media')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Fetch the file of a message from WhatsApp and store it',
    description:
      'For a message whose file the gateway does not hold: it arrived while downloads were off, its file was over the ' +
      'cap or did not download, or, on whatsapp-web.js, it came with a history sync. The file is stored as if the ' +
      'message had just arrived, and `GET` on this path serves it from then on. A file stored already is answered ' +
      'without asking WhatsApp.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'chatId', description: 'Chat ID containing the message' })
  @ApiParam({ name: 'messageId', description: 'WhatsApp message ID whose file to fetch' })
  @ApiResponse({ status: 200, description: 'The file is stored.', type: StoreMessageMediaResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'Session not active, or a status, which has a media route of its own. With `code: "NO_MEDIA"` the message has no ' +
      'file.',
  })
  @ApiResponse({
    status: 404,
    description:
      'No such message in this chat, or it was deleted for everyone. whatsapp-web.js looks among everything WhatsApp ' +
      'Web holds; Baileys among the messages it keeps, the newest `BAILEYS_MESSAGE_STORE_LIMIT` the session received ' +
      'or sent, so one that came with a history sync is not found. With `code: "MEDIA_GONE"` the message is there, but ' +
      'WhatsApp no longer has its file.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 413, description: 'The file is larger than `MEDIA_DOWNLOAD_MAX_BYTES`.' })
  @ApiResponse({
    status: 422,
    description:
      'A setting refuses the file, and a retry gets the same answer. `code` is `REFUSED_BY_SETTING` and `setting` ' +
      'names it: `MEDIA_DOWNLOAD_ENABLED` (downloads are off), `MESSAGE_RETENTION_DAYS` (the message is older), ' +
      '`STORE_EPHEMERAL_MESSAGES` (a disappearing message, and those are not kept) or `CHAT_MEDIA_ARCHIVE_TTL_DAYS` ' +
      '(the message is older, and `MESSAGE_INLINE_MEDIA=archive` keeps no other copy).',
  })
  @ApiResponse({
    status: 503,
    description:
      'Finding the message or downloading its file took longer than `MEDIA_DOWNLOAD_TIMEOUT_MS`, the download failed, the ' +
      'phone has not uploaded an expired file again yet, the whatsapp-web.js page connection died, or a restore of the ' +
      'database is running. Retry shortly. On S3 storage also, with `Retry-After: 1`, while 50 media downloads are open.',
  })
  async storeChatMedia(
    @Param('sessionId') sessionId: string,
    @Param('chatId') chatId: string,
    @Param('messageId') messageId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StoreMessageMediaResponseDto> {
    return this.messageService.storeChatMedia(sessionId, chatId, messageId).catch(retryAfterWhenBusy(res));
  }

  // ========== Delete Message ==========

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_DELETE)
  @Post('delete')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Delete a message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 200,
    description:
      "Message deleted. A message that cannot be deleted for everyone any more (one that is neither the account's own " +
      'nor in a group or a channel it administers, or that was sent more than 2.5 days ago, longer for a channel ' +
      'post, whose age Baileys leaves to WhatsApp) is deleted for this account alone.',
    type: MessageActionResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Session not active or invalid request',
  })
  @ApiResponse({
    status: 403,
    description: 'WhatsApp refused the deletion.',
  })
  @ApiResponse({
    status: 503,
    description:
      MESSAGE_CHANGE_503 +
      ' ' +
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came. On whatsapp-web.js, also when WhatsApp Web ' +
      'could not complete the deletion. ' +
      CHANNEL_POST_ID_503,
  })
  @ApiResponse({ status: 409, description: MESSAGE_CHANGE_409 })
  @ApiResponse({ status: 404, description: MESSAGE_NOT_FOUND_404 })
  async deleteMessage(
    @Param('sessionId') sessionId: string,
    @Body() dto: DeleteMessageDto,
  ): Promise<{ success: boolean }> {
    await this.messageService.deleteMessage(sessionId, dto);
    return { success: true };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_MODERATE)
  @Post('vote-poll')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Cast a vote on a poll' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'Vote cast', type: MessageActionResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'Session not active, the target message is not a poll, the poll has ended (in a chat or a group), or ' +
      '`POLL_OPTION_NOT_FOUND`: none of the option texts match the poll (the body lists `validOptions`). On Baileys, ' +
      'also when the options are more than the poll lets a voter select. Nothing is sent, so the current vote stays.',
  })
  @ApiResponse({ status: 404, description: MESSAGE_NOT_FOUND_404 })
  @ApiResponse({
    status: 501,
    description:
      'On Baileys, the poll is in a channel, a status or a broadcast list: that engine votes in one-to-one chats and ' +
      'groups only. Nothing was sent.',
  })
  @ApiResponse({
    status: 403,
    description:
      'WhatsApp refused the vote. On whatsapp-web.js this is answered for a channel poll only, where WhatsApp Web ' +
      'does not allow the vote: nothing was sent.',
  })
  @ApiResponse({ status: 409, description: MESSAGE_CHANGE_409 })
  @ApiResponse({
    status: 503,
    description:
      MESSAGE_CHANGE_503 +
      ' ' +
      'The whatsapp-web.js page connection died mid-request, or WhatsApp Web did not answer within the ' +
      'request budget. The change may or may not have been applied; ' +
      'repeating the request is safe, since it converges on the same state. For a channel poll, also when WhatsApp did ' +
      'not take the vote, or has not given the poll its server id yet (nothing was sent: retry shortly after the post).',
  })
  async votePoll(@Param('sessionId') sessionId: string, @Body() dto: VotePollDto): Promise<{ success: boolean }> {
    return this.messageService.votePoll(sessionId, dto);
  }

  // ========== Pin / Unpin ==========

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_MODERATE)
  @Post('pin')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Pin a message in its chat' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'Message pinned', type: MessageActionResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Session not active, or durationSeconds is not one of 86400 / 604800 / 2592000',
  })
  @ApiResponse({
    status: 403,
    description:
      'WhatsApp refused the pin, such as one of an account that may not pin in the group. On whatsapp-web.js, also ' +
      'answered in a chat with a contact the account blocked, and when WhatsApp Web reports the send as failed, which ' +
      'its sender says no more about, so a rate limit of the send reads the same.',
  })
  @ApiResponse({ status: 404, description: 'Message not found in the chat' })
  @ApiResponse({ status: 409, description: MESSAGE_CHANGE_409 })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no pin sender this gateway can ' +
      'call. Nothing was sent: the message is not pinned.',
  })
  @ApiResponse({
    status: 503,
    description:
      MESSAGE_CHANGE_503 +
      ' ' +
      'The whatsapp-web.js page connection died mid-request, or WhatsApp Web did not answer within the ' +
      'request budget. The pin may or may not have been applied; a ' +
      'retry is safe, but it restarts the pin duration from the moment it succeeds. Also answered on whatsapp-web.js ' +
      'when WhatsApp answers the read of the group in front of the send with a rate limit, a timeout or a server error ' +
      '(408, 423, 429 or 5xx): nothing was sent.',
  })
  async pinMessage(@Param('sessionId') sessionId: string, @Body() dto: PinMessageDto): Promise<{ success: boolean }> {
    return this.messageService.pinMessage(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_MODERATE)
  @Post('unpin')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Remove a message’s pin' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'Message unpinned', type: MessageActionResponseDto })
  @ApiResponse({ status: 400, description: 'Session not active' })
  @ApiResponse({
    status: 403,
    description:
      'WhatsApp refused the unpin, such as one of an account that may not unpin in the group. On whatsapp-web.js, also ' +
      'answered in a chat with a contact the account blocked, and when WhatsApp Web reports the send as failed, which ' +
      'its sender says no more about, so a rate limit of the send reads the same.',
  })
  @ApiResponse({ status: 404, description: 'Message not found in the chat' })
  @ApiResponse({ status: 409, description: MESSAGE_CHANGE_409 })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no pin sender this gateway can ' +
      'call. Nothing was sent: the pin is unchanged.',
  })
  @ApiResponse({
    status: 503,
    description:
      MESSAGE_CHANGE_503 +
      ' ' +
      'The whatsapp-web.js page connection died mid-request, or WhatsApp Web did not answer within the ' +
      'request budget. The change may or may not have been applied; ' +
      'repeating the request is safe, since it converges on the same state. Also answered on whatsapp-web.js ' +
      'when WhatsApp answers the read of the group in front of the send with a rate limit, a timeout or a server error ' +
      '(408, 423, 429 or 5xx): nothing was sent.',
  })
  async unpinMessage(
    @Param('sessionId') sessionId: string,
    @Body() dto: UnpinMessageDto,
  ): Promise<{ success: boolean }> {
    return this.messageService.unpinMessage(sessionId, dto);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_MODERATE)
  @Post('star')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Star or unstar a message' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 200,
    description:
      'Star set or removed. A WhatsApp Web build whose functions the gateway cannot call falls back to the ' +
      "whatsapp-web.js library's own call, which says nothing: there it means that the instruction was delivered.",
    type: MessageActionResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Session not active' })
  @ApiResponse({ status: 403, description: 'On whatsapp-web.js, WhatsApp Web does not let the message be starred.' })
  @ApiResponse({ status: 404, description: 'Message not found in the chat' })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came. On whatsapp-web.js, also when WhatsApp Web ' +
      'could not store the change.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async starMessage(@Param('sessionId') sessionId: string, @Body() dto: StarMessageDto): Promise<{ success: boolean }> {
    return this.messageService.starMessage(sessionId, dto);
  }

  // ========== Edit Message ==========

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_EDIT)
  @Post('edit')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Edit the text of a message sent by this account' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 200,
    description:
      'Message edited. Both fields describe the edited message, not the edit: `messageId` is its id and ' +
      '`timestamp` the time it was originally sent.',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Session not active, invalid request, or the send was blocked by a plugin',
  })
  @ApiResponse({
    status: 403,
    description:
      'The engine refused the edit, or WhatsApp did. Both engines refuse a message the account did not send, a ' +
      'forwarded one, one sent more than 20 minutes ago, and one with no text or caption to edit (a location, sticker, ' +
      'poll, contact card or audio): WhatsApp acknowledges such an edit, but recipients drop it. A channel post can ' +
      'be edited for 30 days: whatsapp-web.js refuses a later edit, and the edit of a forwarded post, itself, and ' +
      'Baileys leaves both to WhatsApp.',
  })
  @ApiResponse({ status: 404, description: 'Message not found' })
  @ApiResponse({ status: 409, description: MESSAGE_CHANGE_409 })
  @ApiResponse({
    status: 503,
    description:
      MESSAGE_CHANGE_503 +
      ' ' +
      'The whatsapp-web.js page connection died mid-request, or WhatsApp Web did not answer within the ' +
      'request budget, or it could not send the edit. The change may or may not have been applied; ' +
      'repeating the request is safe, since it converges on the same state. ' +
      CHANNEL_CHANGE_503,
  })
  async edit(@Param('sessionId') sessionId: string, @Body() dto: EditMessageDto): Promise<MessageResponseDto> {
    return this.messageService.editMessage(sessionId, dto);
  }

  // ========== Bulk Messaging ==========

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send-bulk')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Send messages to multiple recipients (async batch processing)' })
  // Stated whole: a body built from the schema holds all five kinds of content in one message, and a fixed batchId.
  @ApiBody({
    type: SendBulkMessageDto,
    examples: {
      textAndImage: {
        summary: 'A text with a variable and an image from a URL',
        value: {
          messages: [
            {
              chatId: '628123456789@c.us',
              type: 'text',
              content: { text: 'Hi {{name}}' },
              variables: { name: 'Alice' },
            },
            {
              chatId: '628987654321@c.us',
              type: 'image',
              content: { image: { url: 'https://example.com/promo.jpg' }, caption: 'Promo' },
            },
          ],
          options: { delayBetweenMessages: 3000, randomizeDelay: true, stopOnError: false },
        },
      },
    },
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({
    status: 202,
    description: 'Batch created and processing started',
    type: BulkMessageResponseDto,
  })
  // No 409 here, unlike the single sends: the batch is queued and drained after this handler has
  // already answered 202, so an engine that is not ready surfaces in the per-message results on
  // GET /messages/batch/{batchId}, never as a status on this route. An absent engine is the 400 above.
  @ApiResponse({
    status: 400,
    description:
      'Session not active or invalid request, including a media item whose `url` is not an absolute http(s) URL or carries a user name or password',
  })
  @ApiResponse({ status: 413, description: BULK_MEDIA_TOO_LARGE_413 })
  @ApiResponse({
    status: 429,
    description:
      'Too many bulk batches in progress on this node (BULK_MAX_CONCURRENT_BATCHES), retry shortly; or the session is ' +
      'in its quiet hours (`code: SEND_PACING_LIMITED`), retry after `retryAfterSeconds`',
  })
  @ApiResponse({ status: 503, description: 'The server is shutting down; retry the batch shortly' })
  async sendBulk(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendBulkMessageDto,
  ): Promise<BulkMessageResponseDto> {
    const batch = await this.bulkMessageService.createBatch(sessionId, dto);
    const estimatedTime = new Date(Date.now() + this.bulkMessageService.leastDurationMs(batch));

    return {
      batchId: batch.batchId,
      status: batch.status,
      totalMessages: batch.messages.length,
      estimatedCompletionTime: estimatedTime.toISOString(),
      statusUrl: `/api/sessions/${encodeURIComponent(sessionId)}/messages/batch/${encodeURIComponent(batch.batchId)}`,
    };
  }
}
