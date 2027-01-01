import { Injectable, BadRequestException, Optional } from '@nestjs/common';`nimport { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, ObjectLiteral, Repository } from 'typeorm';
import { Readable } from 'stream';
import { EngineRegistry } from '../../engine/engine-registry.service';
import {
  downloadFailedError,
  inboundMediaTimeoutMs,
  isDroppedEphemeral,
  isEphemeralStorageEnabled,
  isMediaDownloadEnabled,
  withInboundDownloadTimeout,
} from '../../engine/adapters/inbound-media-cap';
import type { FoundMessageMedia, IncomingMessage } from '../../engine/interfaces/whatsapp-engine.interface';
import { MessageProjector } from '../session/message-projector.service';
import {
  SendTextMessageDto,
  SendMediaMessageDto,
  SendAudioMessageDto,
  SendAlbumMessageDto,
  MessageResponseDto,
  AlbumResponseDto,
} from './dto';
import { SendTemplateMessageDto } from './dto/send-template.dto';
import { ReplyMessageDto, ClickButtonDto } from './dto/message-actions.dto';
import { Message, MessageDirection } from './entities/message.entity';
import { updateMessageMetadata } from './message-metadata';
import { resolveMessageRetentionCutoff } from './message-retention.service';
import { HookManager, applySendingGate } from '../../core/hooks';
import { SendPacingService } from './send-pacing.service';
import { createLogger } from '../../common/services/logger.service';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';
import { resolveNonNegativeIntEnv } from '../../common/utils/env-int';
import { resolveJidCandidates as expandJidCandidates } from '../../engine/identity/jid-candidates';
import {
  SERIALIZED_MESSAGE_ID,
  authorOfMessageId,
  chatOfPage,
  earlierChatOf,
  messageIdByAuthor,
  messageIdInChat,
  messageIdWithoutChat,
  parseWaId,
  sendChatId,
} from '../../engine/identity/wa-id';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { SendingRiskService } from '../risk/sending-risk.service';`n
// Re-exported for existing importers (bulk send shares the rendered-template cap with the send path).
export { DEFAULT_TEMPLATE_RENDER_MAX_CHARS } from './message-send.service';

/**
 * The ids a message in one of these chats can be stored under, its own first. When WhatsApp moved a person's chat from
 * the phone number to the lid, WhatsApp Web renamed it in the ids of its messages, and a row keeps the id it has.
 */
const storedIdsIn = (messageId: string, chatIds: string[]): string[] => [
  ...new Set([messageId, ...chatIds.map(chat => messageIdInChat(messageId, chat))]),
];

/**
 * What a delete or edit through the API says of the message it changed, for its stored row: the chat the engine
 * found it in and, when the engine reports one, the chat its caller named, which the engine accepted for the
 * message too. The engine may keep the message under another form of the caller's chat: Baileys keeps a received
 * broadcast-list message, deleted by its list id, with its sender, and a contact named by phone number under its lid.
 */
const apiChangeSource = <K extends 'revoke' | 'edit'>(kind: K, callerChatId: string, engineChatId?: string) =>
  engineChatId ? { kind, chatId: engineChatId, callerChatId } : { kind, chatId: callerChatId };

/**
 * The ids a delete or edit through the API is written under: the one its caller named and, when the engine answers
 * another form of it, that one too. Both writes are queued at once, as the second would undo an edit that came between.
 */
const changedIds = (named: string, answered: unknown): string[] =>
  typeof answered === 'string' && answered && answered !== named ? [named, answered] : [named];

export interface GetMessagesOptions extends MessageWindow {
  chatId?: string;
  /** Filter by sender. A phone matches stored `@c.us`/`@s.whatsapp.net` ids AND any lid resolving to it. Group messages match on `author` (the real sender) as well as `from` (which holds the group JID). */
  from?: string;
  limit?: number;
  offset?: number;
  /**
   * Keyset cursor: the `id` of the last row of the previous page. Anchors the window to a ROW
   * instead of to a count, so a write between two pages cannot shift it. Takes precedence over
   * `offset`, which is left working unchanged for callers that already use it.
   */
  after?: string;
  /**
   * Set false to omit every inline media payload, leaving each row's `{ omitted, sizeBytes }` marker
   * and the media endpoint. The budget below is per RESPONSE, so a walk pulls it afresh on every
   * page; a client reading many pages usually wants the rows, not the bytes. Defaults to true.
   */
  inlineMedia?: boolean;
}

/**
 * Aggregate budget for the inline base64 media ONE message-list response may carry, counted in the
 * encoded bytes that actually land in the JSON body. Override with
 * MESSAGE_LIST_INLINE_MEDIA_BUDGET_BYTES; 0 omits every payload.
 *
 * The row count was already clamped to 1..100, but a row is not a bounded object: `metadata.media.data`
 * holds the whole base64 payload, so a hundred media rows serialise to hundreds of megabytes — past
 * V8's string ceiling the read fails outright, and the dashboard requests the maximum page size with
 * no way to ask for less. Mirrors the export path's budget rather than inventing a second policy.
 *
 * NOT a hard ceiling on the response. The newest payload is let through whatever its size (see
 * spendInlineMediaBudget), so the real bound is `max(budget, one payload)` — and one payload is
 * bounded upstream by `capInboundMedia` at MEDIA_DOWNLOAD_MAX_BYTES (50 MiB by default, ~68 MiB once
 * base64-encoded). That is well inside V8's string ceiling and is the point: the alternative is a
 * large photo no client can ever read back. Raising MEDIA_DOWNLOAD_MAX_BYTES raises this too.
 *
 * It bounds the read as well: getMessages loads a page in chunks and drops each omitted payload
 * before reading the next chunk, so payloads past the budget are never all held at once.
 */
export const DEFAULT_MESSAGE_LIST_INLINE_MEDIA_BUDGET_BYTES = 8 * 1024 * 1024;

export function resolveMessageListInlineMediaBudgetBytes(): number {
  return resolveNonNegativeIntEnv(
    process.env.MESSAGE_LIST_INLINE_MEDIA_BUDGET_BYTES,
    DEFAULT_MESSAGE_LIST_INLINE_MEDIA_BUDGET_BYTES,
  );
}

/** `metadata.media.data` holds `base64 || url`, so a pointer must never be mistaken for a payload. */
const MEDIA_URL_POINTER = /^https?:\/\//i;

/**
 * The engine's own `{ omitted: true, sizeBytes }` marker for a media object whose payload is dropped,
 * the same shape `capInboundMedia` writes when inbound media is skipped on the way in, so a trimmed
 * row is not a new shape consumers must learn. Every descriptive field except `data` survives.
 */
export function omitInlineMedia(media: { data: string; sizeBytes?: number }): Record<string, unknown> {
  const { data, ...withoutPayload } = media;
  return {
    ...withoutPayload,
    omitted: true,
    // Decoded bytes, matching what capInboundMedia reports: the caller asked how big it WAS.
    sizeBytes: media.sizeBytes ?? Buffer.byteLength(data, 'base64'),
  };
}

/**
 * Stateful form of spendInlineMediaBudget: feed it the rows of one page newest-first, one at a time,
 * so a caller can drop each omitted payload before it reads the next row.
 */
export function createInlineMediaSpender(budgetBytes: number): (message: Message) => void {
  let spent = 0;
  return message => {
    const metadata = message.metadata as Record<string, unknown> | null | undefined;
    if (!metadata || typeof metadata !== 'object') return;
    // A revoked message has no media, even on a row restored or merged after its revoke was cleared.
    if (message.type === 'revoked') {
      delete metadata.media;
      return;
    }
    const media = metadata.media as { data?: unknown; sizeBytes?: number } | null | undefined;
    if (!media || typeof media.data !== 'string' || MEDIA_URL_POINTER.test(media.data)) return;

    const encoded = Buffer.byteLength(media.data, 'utf8');
    // The newest payload is always let through when inlining is enabled at all. Without this an
    // item larger than the whole budget was omitted even as the ONLY media on the page, so a single
    // large photo or video (well inside the bytes the gateway stores inline) could never be read
    // back through this route: the dashboard thread has no other media source and caches with
    // staleTime: Infinity, leaving a permanent placeholder for media WhatsApp displays.
    // A budget of 0 means "do not inline", not "a very small budget", so it grants no allowance.
    const allowanceApplies = spent === 0 && budgetBytes > 0;
    if (spent + encoded <= budgetBytes || allowanceApplies) {
      spent += encoded;
      return;
    }
    metadata.media = omitInlineMedia({ ...media, data: media.data });
  };
}

/**
 * Spend the budget over an already-ordered (newest-first) page, replacing each payload past it with
 * the omitted marker (see omitInlineMedia). Mutates and returns the rows.
 *
 * A budget, not a blanket strip: the recent media a caller is most likely reading still arrives
 * inline, and anything dropped remains fetchable from GET /:chatId/:messageId/media.
 */
export function spendInlineMediaBudget(messages: Message[], budgetBytes: number): Message[] {
  messages.forEach(createInlineMediaSpender(budgetBytes));
  return messages;
}

/**
 * Floor for the bytes of stored metadata one message-list read loads at once. The page is read in
 * chunks of at most `max(budget, this)` metadata bytes (at least one row each), and each chunk's
 * omitted payloads are dropped before the next chunk is read, so the heap holds about one chunk plus
 * what the budget keeps instead of every payload on the page.
 */
const MESSAGE_LIST_READ_CHUNK_MIN_BYTES = 1024 * 1024;

/** The phone digits of a user JID (`<digits>@c.us` or `@s.whatsapp.net`), as a one-item list, or none. */
function bareUserDigits(id: string): string[] {
  const { kind, userPart } = parseWaId(id);
  return kind === 'user' && /^\d+$/.test(userPart) ? [userPart] : [];
}

/**
 * How many ids one stored-row lookup of a chat history asks for. A deep page holds up to 2000 entries and each
 * goes by one id per form of its chat, which together can pass the bind limit of a single statement.
 */
const STORED_ID_LOOKUP_CHUNK = 500;

/** Pin window applied when the caller does not choose one — WhatsApp's own default of 24h. */
export const DEFAULT_PIN_DURATION_SECONDS = 86400;

/**
 * Mimetypes an archived chat-media file may be served as. Everything else — documents, and notably
 * `image/svg+xml`, which is scriptable despite the `image/` prefix — is served as inert
 * octet-stream so the media endpoint cannot host active content on the API origin.
 */
const INERT_MEDIA_MIMETYPE =
  /^(image\/(jpeg|png|gif|webp|bmp)|video\/(mp4|webm|quicktime|3gpp)|audio\/(mpeg|mp4|ogg|aac|wav|webm))$/;

/**
 * The declared mimetype's normalized essence when it is safe to echo back, else inert octet-stream.
 * Parameters are dropped rather than echoed: the sender wrote them, a comma among them makes a
 * browser read a second type, and a character above U+00FF is refused as a header value.
 */
function inertMimetype(mimetype: string): string {
  const essence = mimetype.split(';')[0].trim().toLowerCase();
  return INERT_MEDIA_MIMETYPE.test(essence) ? essence : 'application/octet-stream';
}

/** The file of a message as {@link MessageService.storeChatMedia} answers it. */
export interface StoredChatMedia {
  mimetype: string;
  /** Absent when the store of an archived file does not tell it. */
  sizeBytes?: number;
  filename?: string;
  /** Fetched from WhatsApp for this answer, or stored already. */
  fetched: boolean;
}

/** The stable `code` of a file refused by a setting of the operator, which the body names. */
export const REFUSED_BY_SETTING = 'REFUSED_BY_SETTING';

/** The 422 of a file the gateway is set not to fetch or not to keep: asking again gets the same answer. */
function refusedBySetting(setting: string, message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({
    statusCode: 422,
    error: 'Unprocessable Entity',
    message,
    code: REFUSED_BY_SETTING,
    setting,
  });
}

@Injectable()
export class MessageService implements PluginMessagePort {
  private readonly logger = createLogger('MessageService');
  private readonly sendingRiskService: SendingRiskService;

  /** The fetches of a file under way, by session, chat and message (see storeChatMedia). */
  private readonly mediaFetches = new Map<string, Promise<StoredChatMedia>>();

  constructor(
    @InjectRepository(Message, 'data')
    private readonly messageRepository: Repository<Message>,
    private readonly engines: EngineRegistry,
    private readonly messageProjector: MessageProjector,
    private readonly hookManager: HookManager,
    private readonly lidMappingStore: LidMappingStoreService,
    @Optional() sendingRiskService?: SendingRiskService,
  ) {
    this.sendingRiskService = sendingRiskService ?? ({
      beforeSend: async () => ({ allowed: true, action: 'ALLOW', accountIdentity: 'test', isNewContact: false }),
      afterSend: async () => undefined,
    } as unknown as SendingRiskService);
  }

  private get riskController(): SendingRiskService {
    return this.sendingRiskService;
  }

  async sendText(sessionId: string, dto: SendTextMessageDto): Promise<MessageResponseDto> {
    // Execute hook before sending - plugins can modify or block
    const { continue: shouldContinue, data: hookData } = await this.hookManager.execute(
      'message:sending',
      { sessionId, input: dto, type: 'text' },
      { sessionId, source: 'MessageService' },
    );

    if (!shouldContinue) {
      throw new BadRequestException('Message sending blocked by plugin');
    }

    // Use potentially modified input
    const finalDto = (hookData as { input: SendTextMessageDto }).input;

    const engine = this.getEngine(sessionId);
    const risk = await this.sendingRiskService.beforeSend(this.accountPhone(engine), finalDto.chatId, { messageType: 'text', content: finalDto.text });

    // Save message as pending BEFORE sending
    const message = await this.saveOutgoingMessage(sessionId, {
      chatId: finalDto.chatId,
      body: finalDto.text,
      type: 'text',
    });

    // Opt-in humanising "typing…" pause before the actual send (anti-automation signal).
    await this.simulateTypingIfEnabled(engine, finalDto.chatId, finalDto.text);

    try {
      const result = await engine.sendTextMessage(finalDto.chatId, finalDto.text);
      await this.sendingRiskService.afterSend(this.accountPhone(engine), risk);

      // Update with actual WhatsApp message ID and status
      message.waMessageId = result.id;
      message.status = MessageStatus.SENT;
      message.timestamp = result.timestamp;
      await this.messageRepository.save(message);

      // Note: the `message:sent` hook is emitted solely by SessionService.onMessageCreate (engine
      // `message_create`) with a consistent IncomingMessage payload for ALL sends (text, media,
      // and phone-composed), so it is intentionally not fired here to avoid a double dispatch.
      return {
        messageId: result.id,
        timestamp: result.timestamp,
      };
    } catch (error) {
      // Mark as failed
      message.status = MessageStatus.FAILED;
      await this.messageRepository.save(message);

      // Execute hook on failure
      await this.hookManager.execute(
        'message:failed',
        { sessionId, error: error instanceof Error ? error.message : String(error), input: finalDto },
        { sessionId, source: 'MessageService' },
      );

      throw error;
    }`n  }

  /**
   * The columns of a predicate, taken out of index consideration on SQLite, so a read of rows by `id` is a
   * primary key lookup. Nothing runs ANALYZE there, and from about ten ids on it prefers an index on the session
   * (or the chat) and visits every row of it, on the event loop. PostgreSQL has statistics and the plain
   * predicate. The column is quoted because TypeORM only quotes a path that follows a space, `=` or `(`, and
   * `from` is a keyword.
   */
  private byPrimaryKey(predicate: string): string {
    return this.orderTiebreak === 'rowid'
      ? predicate.replace(/\bmessage\.(?!id\b)(\w+)/g, '+"message"."$1"')
      : predicate;
  }

  async sendImage(sessionId: string, dto: SendMediaMessageDto): Promise<MessageResponseDto> {
    const engine = this.getEngine(sessionId);
    const media = this.buildMediaInput(dto);
    const risk = await this.sendingRiskService.beforeSend(this.accountPhone(engine), dto.chatId, { messageType: 'image', content: dto.caption });

    // Save message as pending BEFORE sending
    const message = await this.saveOutgoingMessage(sessionId, {
      chatId: dto.chatId,
      body: dto.caption || '',
      type: 'image',
      metadata: {
        media: { mimetype: dto.mimetype, filename: dto.filename, data: dto.base64 || dto.url },
      },
    });

    try {
      const result = await engine.sendImageMessage(dto.chatId, media);
      await this.sendingRiskService.afterSend(this.accountPhone(engine), risk);

      // Update with actual WhatsApp message ID and status
      message.waMessageId = result.id;
      message.status = MessageStatus.SENT;
      message.timestamp = result.timestamp;
      await this.messageRepository.save(message);

      return {
        messageId: result.id,
        timestamp: result.timestamp,
      };
    } catch (error) {
      message.status = MessageStatus.FAILED;
      await this.messageRepository.save(message);
      throw this.toClientFacingError(error);
    }
  }

  async sendVideo(sessionId: string, dto: SendMediaMessageDto): Promise<MessageResponseDto> {
    const engine = this.getEngine(sessionId);
    const media = this.buildMediaInput(dto);
    const risk = await this.sendingRiskService.beforeSend(this.accountPhone(engine), dto.chatId, { messageType: 'video', content: dto.caption });

    // Save message as pending BEFORE sending
    const message = await this.saveOutgoingMessage(sessionId, {
      chatId: dto.chatId,
      body: dto.caption || '',
      type: 'video',
      metadata: {
        media: { mimetype: dto.mimetype, filename: dto.filename, data: dto.base64 || dto.url },
      },
    });

    try {
      const result = await engine.sendVideoMessage(dto.chatId, media);
      await this.sendingRiskService.afterSend(this.accountPhone(engine), risk);

      // Update with actual WhatsApp message ID and status
      message.waMessageId = result.id;
      message.status = MessageStatus.SENT;
      message.timestamp = result.timestamp;
      await this.messageRepository.save(message);

      return {
        messageId: result.id,
        timestamp: result.timestamp,
      };
    } catch (error) {
      message.status = MessageStatus.FAILED;
      await this.messageRepository.save(message);
      throw this.toClientFacingError(error);
    }
  }

  async sendAudio(sessionId: string, dto: SendMediaMessageDto): Promise<MessageResponseDto> {
    const engine = this.getEngine(sessionId);
    const media = this.buildMediaInput(dto);
    const risk = await this.sendingRiskService.beforeSend(this.accountPhone(engine), dto.chatId, { messageType: 'audio' });

    // Save message as pending BEFORE sending
    const message = await this.saveOutgoingMessage(sessionId, {
      chatId: dto.chatId,
      type: 'audio',
      metadata: {
        media: { mimetype: dto.mimetype, filename: dto.filename, data: dto.base64 || dto.url },
      },
    });

    try {
      const result = await engine.sendAudioMessage(dto.chatId, media);
      await this.sendingRiskService.afterSend(this.accountPhone(engine), risk);

      // Update with actual WhatsApp message ID and status
      message.waMessageId = result.id;
      message.status = MessageStatus.SENT;
      message.timestamp = result.timestamp;
      await this.messageRepository.save(message);

      return {
        messageId: result.id,
        timestamp: result.timestamp,
      };
    } catch (error) {
      message.status = MessageStatus.FAILED;
      await this.messageRepository.save(message);
      throw this.toClientFacingError(error);
    }
  }

  async sendDocument(sessionId: string, dto: SendMediaMessageDto): Promise<MessageResponseDto> {
    const engine = this.getEngine(sessionId);
    const media = this.buildMediaInput(dto);
    const risk = await this.sendingRiskService.beforeSend(this.accountPhone(engine), dto.chatId, { messageType: 'document', content: dto.caption ?? dto.filename });`n
  sendVideo(sessionId: string, dto: SendMediaMessageDto): Promise<MessageResponseDto> {
    return this.sender.sendVideo(sessionId, dto);
  }

    try {
      const result = await engine.sendDocumentMessage(dto.chatId, media);
      await this.sendingRiskService.afterSend(this.accountPhone(engine), risk);`n
  sendDocument(sessionId: string, dto: SendMediaMessageDto): Promise<MessageResponseDto> {
    return this.sender.sendDocument(sessionId, dto);
  }

  sendLocation(
    sessionId: string,
    dto: {
      chatId: string;
      latitude: number;
      longitude: number;
      description?: string;
      address?: string;
      quotedMessageId?: string;
    },
  ): Promise<MessageResponseDto> {
    return this.sender.sendLocation(sessionId, dto);
  }

  sendContact(
    sessionId: string,
    dto: { chatId: string; contactName: string; contactNumber: string; quotedMessageId?: string },
  ): Promise<MessageResponseDto> {
    return this.sender.sendContact(sessionId, dto);
  }

  sendPoll(
    sessionId: string,
    dto: { chatId: string; name: string; options: string[]; allowMultipleAnswers?: boolean; quotedMessageId?: string },
  ): Promise<MessageResponseDto> {
    return this.sender.sendPoll(sessionId, dto);
  }

  sendSticker(sessionId: string, dto: SendMediaMessageDto): Promise<MessageResponseDto> {
    return this.sender.sendSticker(sessionId, dto);
  }

  // Typed by the DTO rather than an inline literal, like every sibling forwarder here. The literal
  // listed three fields while the controller already handed it a fourth, so the declaration said
  // less than what flowed through, and a non-REST caller (the agent tool) could not pass it at all.
  reply(sessionId: string, dto: ReplyMessageDto): Promise<MessageResponseDto> {
    return this.sender.reply(sessionId, dto);
  }

  clickButton(sessionId: string, dto: ClickButtonDto): Promise<MessageResponseDto> {
    return this.sender.clickButton(sessionId, dto);
  }

  forward(
    sessionId: string,
    dto: { fromChatId: string; toChatId: string; messageId: string },
  ): Promise<MessageResponseDto> {
    return this.sender.forward(sessionId, dto);
  }

  /** Persist an outbound row; exposed for the bulk path, which reuses the send-persistence rules. */
  saveOutgoingMessage(
    sessionId: string,
    data: SaveOutgoingMessageData,
    lifetime?: SessionWriteScope,
  ): Promise<Message> {
    return this.sender.saveOutgoingMessage(sessionId, data, lifetime);
  }

  /**
   * Get message history for a session
   */
  async getMessages(
    sessionId: string,
    options: GetMessagesOptions = {},
  ): Promise<{ messages: Message[]; total: number; unknownTimestampTotal?: number }> {
    const { chatId, from, after, inlineMedia } = options;
    if (chatId !== undefined && (typeof chatId !== 'string' || chatId.includes('\0'))) {
      throw new BadRequestException('chatId must be a single string without NUL bytes');
    }
    if (from !== undefined && (typeof from !== 'string' || from.includes('\0'))) {
      throw new BadRequestException('from must be a single string without NUL bytes');
    }
    if (after !== undefined && (typeof after !== 'string' || after.includes('\0'))) {
      throw new BadRequestException('after must be a single string without NUL bytes');
    }
    validateMessageWindow(options);
    const messageTimeOrder = options.orderBy === 'timestamp';
    // Sanitize pagination: a non-finite limit/offset — e.g. `?limit=abc` -> NaN —
    // must never reach TypeORM's take()/skip(). Clamp to sane bounds; fall back to defaults.
    const rawLimit = options.limit;
    const rawOffset = options.offset;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100) : 50;
    // Capped at the largest safe integer: a driver refuses an OFFSET of 2^63 or more, and any offset that
    // large is past the last row anyway.
    const offset =
      typeof rawOffset === 'number' && Number.isFinite(rawOffset)
        ? Math.min(Math.max(Math.trunc(rawOffset), 0), Number.MAX_SAFE_INTEGER)
        : 0;

    const tiebreak = messageTimeOrder ? 'id' : this.orderTiebreak;
    // Match across dialects: a stored chatId may be `@s.whatsapp.net` (e.g. an outbound send addressed
    // by a raw engine id) while the caller filters by the neutral `@c.us` from the chat list - same
    // chat, different dialect. Resolving both sides through the table keeps them equal.
    const chatIds = chatId ? await this.resolveJidCandidates(chatId) : undefined;
    // SQLite has no planner statistics here (nothing runs ANALYZE), so with several chatId candidates
    // it prefers the (sessionId, createdAt) index because it already yields the order, and walks the
    // whole session filtering chatId row by row. The unary `+` takes createdAt out of index-order
    // consideration, so it seeks (sessionId, chatId, createdAt) and sorts only that chat's rows, the
    // plan ANALYZE would pick. A single candidate already uses that index in order, and PostgreSQL
    // (no unary `+` on timestamps) has statistics, so both keep the plain key.
    const orderColumn = messageTimeOrder ? 'timestamp' : 'createdAt';
    const orderKey =
      this.orderTiebreak === 'rowid' && chatIds !== undefined && chatIds.length > 1
        ? `+message.${orderColumn}`
        : `message.${orderColumn}`;

    const query = this.messageRepository
      .createQueryBuilder('message')
      .where('message.sessionId = :sessionId', { sessionId })
      .orderBy(orderKey, 'DESC')
      // Message times and bulk ingestion times can tie. The second key keeps pages stable;
      // legacy ingestion order retains its dialect-specific tiebreaker.
      .addOrderBy(`message.${tiebreak}`, 'DESC')
      .take(limit);

    // `after` replaces the offset rather than adding to it: mixing a row anchor with a count is
    // meaningless, and silently ignoring one of the two is friendlier to an SDK that always sends
    // `offset=0` than a 400 would be.
    if (after === undefined) {
      query.skip(offset);
    }

    // The filters a page's rows are read against again once its ids are picked (readPageSpendingBudget). Not the
    // whole query: that also carries the order, the page bounds and the cursor, which the picked ids encode.
    const cursorQuery = query.clone();
    const rowFilters: Array<[clause: string, parameters?: ObjectLiteral]> = [];
    const narrow = (clause: string, parameters?: ObjectLiteral, includeInCursor = true): void => {
      query.andWhere(clause, parameters);
      if (includeInCursor) cursorQuery.andWhere(clause, parameters);
      rowFilters.push([clause, parameters]);
    };

    if (chatIds) {
      narrow('message.chatId IN (:...chatIds)', { chatIds }, false);
    }
    if (options.direction !== undefined) {
      narrow('message.direction = :direction', { direction: options.direction });
    }
    if (options.type !== undefined) narrow('message.type = :messageType', { messageType: options.type });

    if (from) {
      // Resolve the filter through the lid->phone table so a phone matches not just the stored
      // `<phone>@c.us` id but also any lid that resolves to the same person - turning the prior
      // silent miss (a lid-stored author vs a phone filter) into a hit.
      // A group message stores the real sender in `author` (`from` holds the group JID), so match
      // BOTH columns against the same candidate set or the filter skips every group message the
      // person wrote. Query plan: neither `from` nor `author` is indexed - the predicate applies
      // within the (sessionId, createdAt)-narrowed scan exactly as the from-only filter did, so the
      // OR costs nothing the old plan didn't already pay. No new index: per-session narrowing
      // dominates selectivity and a single btree cannot serve an OR across two columns anyway.
      const candidates = await this.resolveJidCandidates(from);
      // An API send stored by an earlier version names the account by its bare phone digits, so a filter on the
      // account's JID still matches those rows.
      const froms = [...new Set([...candidates, ...candidates.flatMap(bareUserDigits)])];
      narrow(
        '(message.from IN (:...froms) OR message.author IN (:...authorFroms))',
        {
          froms,
          authorFroms: froms,
        },
        false,
      );
    }

    if (options.messageId !== undefined) {
      narrow('message.waMessageId = :messageId', { messageId: options.messageId });
    }
    return [...candidates];
  }

  // ========== Phase 3: Extended Messaging ==========

  async sendLocation(
    sessionId: string,
    dto: { chatId: string; latitude: number; longitude: number; description?: string; address?: string },
  ): Promise<MessageResponseDto> {
    const engine = this.getEngine(sessionId);
    const risk = await this.sendingRiskService.beforeSend(this.accountPhone(engine), dto.chatId, { messageType: 'location' });

    // Save message as pending BEFORE sending
    const message = await this.saveOutgoingMessage(sessionId, {
      chatId: dto.chatId,
      body: `📍 ${dto.description || 'Location'}`,
      type: 'location',
    });

    try {
      const result = await engine.sendLocationMessage(dto.chatId, {
        latitude: dto.latitude,
        longitude: dto.longitude,
        description: dto.description,
        address: dto.address,
      });
      await this.sendingRiskService.afterSend(this.accountPhone(engine), risk);

      // Update with actual WhatsApp message ID and status
      message.waMessageId = result.id;
      message.status = MessageStatus.SENT;
      message.timestamp = result.timestamp;
      await this.messageRepository.save(message);

      return {
        messageId: result.id,
        timestamp: result.timestamp,
      };
    } catch (error) {
      message.status = MessageStatus.FAILED;
      await this.messageRepository.save(message);
      throw this.toClientFacingError(error);
    }
  }

  async sendContact(
    sessionId: string,
    dto: { chatId: string; contactName: string; contactNumber: string },
  ): Promise<MessageResponseDto> {
    const engine = this.getEngine(sessionId);
    const risk = await this.sendingRiskService.beforeSend(this.accountPhone(engine), dto.chatId, { messageType: 'contact' });

    // Save message as pending BEFORE sending
    const message = await this.saveOutgoingMessage(sessionId, {
      chatId: dto.chatId,
      body: `📇 ${dto.contactName}`,
      type: 'contact',
    });

    try {
      const result = await engine.sendContactMessage(dto.chatId, {
        name: dto.contactName,
        number: dto.contactNumber,
      });
      await this.sendingRiskService.afterSend(this.accountPhone(engine), risk);

      // Update with actual WhatsApp message ID and status
      message.waMessageId = result.id;
      message.status = MessageStatus.SENT;
      message.timestamp = result.timestamp;
      await this.messageRepository.save(message);

      return {
        messageId: result.id,
        timestamp: result.timestamp,
      };
    } catch (error) {
      message.status = MessageStatus.FAILED;
      await this.messageRepository.save(message);
      throw this.toClientFacingError(error);
    }
  }

  async sendSticker(sessionId: string, dto: SendMediaMessageDto): Promise<MessageResponseDto> {
    const engine = this.getEngine(sessionId);
    const media = this.buildMediaInput(dto);
    const risk = await this.sendingRiskService.beforeSend(this.accountPhone(engine), dto.chatId, { messageType: 'sticker' });

    // Save message as pending BEFORE sending
    const message = await this.saveOutgoingMessage(sessionId, {
      chatId: dto.chatId,
      type: 'sticker',
      metadata: {
        media: { mimetype: dto.mimetype, filename: dto.filename, data: dto.base64 || dto.url },
      },
    });

    try {
      const result = await engine.sendStickerMessage(dto.chatId, media);
      await this.sendingRiskService.afterSend(this.accountPhone(engine), risk);

      // Update with actual WhatsApp message ID and status
      message.waMessageId = result.id;
      message.status = MessageStatus.SENT;
      message.timestamp = result.timestamp;
      await this.messageRepository.save(message);

      return {
        messageId: result.id,
        timestamp: result.timestamp,
      };
    } catch (error) {
      message.status = MessageStatus.FAILED;
      await this.messageRepository.save(message);
      throw this.toClientFacingError(error);
    }
  }

  async reply(
    sessionId: string,
    dto: { chatId: string; quotedMessageId: string; text: string },
  ): Promise<MessageResponseDto> {
    const engine = this.getEngine(sessionId);

    // Resolve the quoted message body (best-effort) so the dashboard can render the reply preview.
    let quotedBody = '';
    try {
      const quoted = await this.messageRepository.findOne({
        where: { sessionId, waMessageId: dto.quotedMessageId },
      });
      quotedBody = quoted?.body || '';
    } catch (err) {
      this.logger.warn(`Failed to resolve quoted message ${dto.quotedMessageId}`, { error: String(err) });`n    }

    // A budget of 0 means "never inline" and grants no single-payload allowance, which is exactly
    // what an opted-out caller asks for, so the flag picks the budget rather than a second code path.
    const inlineMediaBudget = inlineMedia === false ? 0 : resolveMessageListInlineMediaBudgetBytes();

    // `total` keeps its documented meaning, rows matching the filters, so count before narrowing.
    const total = await countOffThread(query.clone());

    if (after !== undefined) {
      // A selection cursor must name a row inside this same selection, not merely a row from the
      // session. Otherwise an unrelated time/direction/type could silently truncate a valid walk. A chat or
      // sender filter is left out: its candidate set can change between pages (a lid mapping learned or lost),
      // and the cursor is only a position in time, so checking cursorQuery keeps keyset pagination valid.
      if (
        (messageTimeOrder ||
          options.since !== undefined ||
          options.until !== undefined ||
          options.direction !== undefined ||
          options.type !== undefined ||
          options.messageId !== undefined) &&
        !(await countOffThread(cursorQuery.clone().andWhere('message.id = :cursorId', { cursorId: after })))
      ) {
        throw new BadRequestException('Unknown cursor for this message selection');
      }
      // The anchor's sort key is resolved INSIDE the statement. Carrying it in the cursor instead
      // would mean round-tripping a timestamp through JSON, and neither dialect survives that:
      // SQLite holds two text shapes for one instant (`datetime('now')` writes 19 chars, a stamped
      // JS Date writes 23) and compares them as text, while node-postgres truncates the column's
      // microseconds to a millisecond Date. Both mis-seek silently, which is the very failure this
      // cursor exists to remove.
      const messagesTable = qualifyPgTable(this.messageRepository.manager?.connection?.options, 'messages');
      query.andWhere(
        `(message.${orderColumn}, message.${tiebreak}) < ` +
          `(SELECT anchor."${orderColumn}", anchor."${tiebreak}" FROM ${messagesTable} anchor ` +
          'WHERE anchor."id" = :after AND anchor."sessionId" = :sessionId)',
        { after, sessionId },
      );
    }

    // The page is picked by id only. Each row's metadata can hold a whole base64 payload, so the
    // rows themselves are read in bounded chunks below, sized from a second, id-keyed statement.
    // The size stays out of the ordered one: a sort evaluates its result columns for every matching
    // row, so a size there would be computed across the whole chat, not just this page. On SQLite
    // these reads, and the counts above, are made on a reader thread: they walk rows past their media.
    const pageIds = (await rawManyOffThread<{ id: string }>(query.select('message.id', 'id'))).map(r => r.id);
    const page = await this.readMetadataSizes(sessionId, pageIds);

    // An anchor that does not exist (or belongs to another session) makes the row comparison NULL,
    // which returns zero rows and reads exactly like the end of the history. Only pay for the
    // lookup on an empty page, and turn that silent truncation into a loud 400.
    if (
      after !== undefined &&
      page.length === 0 &&
      !(await this.messageRepository.exists({ where: { id: after, sessionId } }))
    ) {
      throw new BadRequestException(`Unknown cursor '${after}' for this session`);
    }

    // The 1..100 clamp above bounds the ROW COUNT, not the response: each row carries its inline
    // base64 in metadata.media.data. Spent newest-first in the selected order, so the
    // most recently viewed media still arrives inline and the rest keeps its omitted marker.
    return {
      messages: await this.readPageSpendingBudget(sessionId, rowFilters, page, inlineMediaBudget),
      total,
      ...(unknownTimestampTotal !== undefined ? { unknownTimestampTotal } : {}),
    };
  }

  /**
   * The stored metadata size of each page row, in page order. OCTET_LENGTH, not LENGTH: both
   * SQLite and PostgreSQL answer it from the stored header, while a character count has to read
   * (and on PostgreSQL detoast) every payload in full, which the chunked read then does again.
   */
  private async readMetadataSizes(
    sessionId: string,
    pageIds: string[],
  ): Promise<Array<{ id: string; metadataLength: number | string | null }>> {
    if (pageIds.length === 0) return [];
    const sizes = await rawManyOffThread<{ id: string; metadataLength: number | string | null }>(
      this.messageRepository
        .createQueryBuilder('message')
        .select('message.id', 'id')
        .addSelect('OCTET_LENGTH(message.metadata)', 'metadataLength')
        .where('message.id IN (:...pageIds)', { pageIds })
        .andWhere(`${this.byPrimaryKey('message.sessionId')} = :sessionId`, { sessionId }),
    );
    const sizeById = new Map(sizes.map(r => [r.id, r.metadataLength]));
    return pageIds.map(id => ({ id, metadataLength: sizeById.get(id) ?? null }));
  }

  /**
   * Load the rows of a page in its order, in chunks of at most `max(budget, 1 MiB)` stored metadata
   * bytes (at least one row per chunk), spending the inline media budget on each chunk before the
   * next is read. Loading the whole page at once put every payload on the heap before the budget
   * dropped most of them. The rows are re-read against the filters of the selection, so a row deleted or
   * replaced since the page was picked, and no longer matching, is left out.
   */
  private async readPageSpendingBudget(
    sessionId: string,
    filters: Array<[clause: string, parameters?: ObjectLiteral]>,
    page: Array<{ id: string; metadataLength: number | string | null }>,
    budgetBytes: number,
  ): Promise<Message[]> {
    const spend = createInlineMediaSpender(budgetBytes);
    const chunkLimit = Math.max(budgetBytes, MESSAGE_LIST_READ_CHUNK_MIN_BYTES);
    const messages: Message[] = [];
    let chunk: string[] = [];
    let chunkBytes = 0;

    const flush = async (): Promise<void> => {
      const query = this.messageRepository
        .createQueryBuilder('message')
        .select('message')
        .where(`${this.byPrimaryKey('message.sessionId')} = :sessionId`, { sessionId })
        .andWhere('message.id IN (:...chunkIds)', { chunkIds: chunk });
      for (const [clause, parameters] of filters) query.andWhere(this.byPrimaryKey(clause), parameters);
      if (chunkBytes >= LARGE_ROW_BYTES) await warmQuery(query);
      const rows = await query.getMany();
      const byId = new Map(rows.map(row => [row.id, row]));
      for (const id of chunk) {
        const row = byId.get(id);
        if (!row) continue;
        spend(row);
        messages.push(row);
      }
      chunk = [];
      chunkBytes = 0;
    };

    for (const { id, metadataLength } of page) {
      const bytes = Number(metadataLength) || 0;
      if (chunk.length > 0 && chunkBytes + bytes > chunkLimit) await flush();
      chunk.push(id);
      chunkBytes += bytes;
    }
    if (chunk.length > 0) await flush();
    return messages;
  }

  /**
   * Expand a user JID filter into every stored id that refers to the same person: the literal input
   * (so an exact lid filter still matches), the user-part in both user dialects (`@c.us` /
   * `@s.whatsapp.net`), and every lid the resolution table maps to that phone.
   *
   * Scoped by chat kind. For a non-user kind (group/status/newsletter/broadcast) the stored id can
   * only ever be the literal JID, so no candidates are generated: expanding a group or channel id's
   * digits into the user dialects (or probing the lid table with them) could mis-resolve the filter
   * onto an unrelated entity whose phone digits happen to match — fail closed on the literal id.
   * A `@lid` input forward-resolves to its phone instead of minting `<lid-digits>@c.us` (the lid's
   * digits are NOT a phone), so rows stored under the resolved form still match a raw-lid filter.
   */
  private async resolveJidCandidates(value: string): Promise<string[]> {
    // Rules live in the shared helper (engine/identity/jid-candidates) so this filter and the
    // API-key chat scope cannot disagree about which ids refer to the same entity. The raw input is
    // kept as a candidate too: a row stored under a non-folded spelling must still match it.
    const expanded = await expandJidCandidates(value, {
      resolveLid: lid => this.lidMappingStore.findPhoneForLid(lid),
      lidsForPhone: phone => this.lidMappingStore.findLidsForPhone(phone),
    });
    return [...new Set([value, ...expanded])];
  }

  // ========== Phase 3: Reactions ==========

  async reactToMessage(sessionId: string, dto: { chatId: string; messageId: string; emoji: string }): Promise<void> {
    const engine = this.getEngine(sessionId);
    await engine.reactToMessage(await this.engineChatOf(sessionId, dto), dto.messageId, dto.emoji);
  }

  /** The chat the engine acts on the message in (see engineChatOf). */
  private engineChatOf(sessionId: string, dto: { chatId: string; messageId: string }): Promise<string> {
    return engineChatOf(this.messageRepository, sessionId, dto.chatId, dto.messageId, id =>
      this.resolveJidCandidates(id),
    );
  }

  async getMessageReactions(sessionId: string, chatId: string, messageId: string) {
    const engine = this.getEngine(sessionId);
    return engine.getMessageReactions(chatId, messageId);
  }

  async getMessageReceipts(sessionId: string, chatId: string, messageId: string) {
    const engine = this.getEngine(sessionId);
    return engine.getMessageReceipts(chatId, messageId);
  }

  /**
   * Read a message's media: the archived file when one exists, else the inline copy persisted on
   * the message row. The fallback is what makes media sent BY the account retrievable here — the
   * archive covers outbound media only when CHAT_MEDIA_ARCHIVE_OUTBOUND=true, but outbound rows
   * carry the payload inline: the REST send persists it, wwjs downloads it for the own-send echo, and
   * Baileys downloads it for phone-composed fromMe messages (the Baileys API-send echo alone carries
   * only a marker, which the REST-persisted copy covers) — #1165. It also serves an inbound message
   * whose archived file was purged by retention while the inline copy lives on.
   *
   * Unlike status media (only ever an image, a video or a voice note), chat media includes documents
   * a sender chose the type of — so the declared mimetype is echoed back only when it is inert, and the caller
   * serves the result as an attachment regardless. Both matter: an allow-list alone would still let
   * `image/svg+xml` through as active content on the API origin.
   */
  async getChatMedia(
    sessionId: string,
    chatId: string,
    messageId: string,
  ): Promise<{ stream: Readable; size?: number; mimetype: string }> {
    const stored = await this.openStoredMedia(sessionId, await this.resolveJidCandidates(chatId), messageId);
    if (!stored) throw new NotFoundException('No media stored for this message');
    return { stream: stored.stream, size: stored.size, mimetype: inertMimetype(stored.mimetype) };
  }

  /** Which of {@link storedIdsIn} the row of a message has; its own id when there is no row. */
  private async storedIdOf(sessionId: string, chatIds: string[], messageId: string): Promise<string> {
    const ids = storedIdsIn(messageId, chatIds);
    if (ids.length === 1) return messageId;
    const rows = await this.messageRepository.find({
      select: { waMessageId: true },
      where: { sessionId, waMessageId: In(ids) },
    });
    return ids.find(id => rows.some(row => row.waMessageId === id)) ?? messageId;
  }

  /** The stored file of a message, with the type and the name its sender gave it; undefined when there is none. */
  private async openStoredMedia(
    sessionId: string,
    chatIds: string[],
    messageId: string,
  ): Promise<{ stream: Readable; size?: number; mimetype: string; filename?: string } | undefined> {
    const waMessageId = await this.storedIdOf(sessionId, chatIds, messageId);
    const where = { sessionId, chatId: In(chatIds), waMessageId };
    // Ahead of both reads of the row below: its inline media precedes the columns they read.
    await warmFind(this.messageRepository, { where });
    const media = await this.chatMediaArchive?.getMedia(sessionId, chatIds, waMessageId);
    if (media && this.storageService) {
      try {
        // Streamed, not read whole: an archived video can be as large as CHAT_MEDIA_ARCHIVE_MAX_BYTES.
        // A missing or unreadable file rejects here, before anything is answered.
        const { stream, size } = await this.storageService.openFile(media.path);
        return { stream, size, mimetype: media.mimetype, filename: media.filename };
      } catch (error) {
        // The row outlived its file: the retention purge (or a concurrent delete) removed it
        // between the DB read and this read. Not a server fault — try the inline copy instead.
        if (!isMissingObjectError(error)) {
          throw error;
        }
      }
    }

    // Match across dialects like getMessages does: an outbound row stores the caller's literal
    // chatId (REST persist) or the engine-neutral form (own-send echo) depending on which writer
    // won the persist race, so a literal match would 404 on half the rows this fallback exists for.
    const row = await this.messageRepository.findOne({ where });
    const inline = (
      row?.metadata as { media?: { data?: unknown; mimetype?: unknown; omitted?: unknown; filename?: string } }
    )?.media;
    if (
      // A revoked message's media is gone, even on a row cleared before revokes dropped it.
      row?.type === 'revoked' ||
      !inline ||
      inline.omitted ||
      typeof inline.data !== 'string' ||
      !inline.data ||
      typeof inline.mimetype !== 'string' ||
      !inline.mimetype ||
      // A URL-based send persists the URL STRING as `data` (buildMediaInput: `data: base64 ||
      // dto.url!`) — the bytes were fetched at send time and never stored. Decoding the URL as
      // base64 would serve garbage, so report it as absent. Same discriminator as the send path.
      /^https?:\/\//i.test(inline.data)
    ) {
      return undefined;
    }
    const bytes = Buffer.from(inline.data, 'base64');
    return {
      stream: Readable.from([bytes]),
      size: bytes.length,
      mimetype: inline.mimetype,
      filename: inline.filename,
    };
  }

  /**
   * Make sure the file of a message is stored with it, for {@link getChatMedia} to serve: fetched from WhatsApp when it
   * was not downloaded as the message arrived, or when the message was never stored. A message without a row gets one
   * as the history sync writes it, before its file is downloaded, and keeps it when the download then fails.
   *
   * Requests for the same message share one fetch, by whichever of its ids they name it, which goes on when they
   * disconnect.
   */
  async storeChatMedia(sessionId: string, chatId: string, messageId: string): Promise<StoredChatMedia> {
    const chatIds = await this.resolveJidCandidates(chatId);
    // By the chat too: a request that names another chat has its own answer.
    const key = JSON.stringify([sessionId, [...chatIds].sort(), messageIdWithoutChat(messageId)]);
    let fetch = this.mediaFetches.get(key);
    if (!fetch) {
      fetch = this.fetchChatMedia(sessionId, chatId, chatIds, messageId).finally(() => this.mediaFetches.delete(key));
      this.mediaFetches.set(key, fetch);
    }
    return fetch;
  }

  private async fetchChatMedia(
    sessionId: string,
    chatId: string,
    chatIds: string[],
    messageId: string,
  ): Promise<StoredChatMedia> {
    const stored = await this.describeStoredMedia(sessionId, chatIds, messageId);
    if (stored) return stored;
    if (parseWaId(chatId).kind === 'status') {
      throw new BadRequestException(
        'The file of a status is served by GET /sessions/{sessionId}/status/{statusId}/media',
      );
    }
    const engine = this.getEngine(sessionId);
    if (!isMediaDownloadEnabled()) {
      throw refusedBySetting('MEDIA_DOWNLOAD_ENABLED', 'MEDIA_DOWNLOAD_ENABLED=false: the gateway downloads no files');
    }
    // From here on a delete of the session refuses what is written below.
    const writes = captureSessionWrites(
      this.messageRepository.manager?.connection ?? this.messageRepository,
      sessionId,
    );
    try {
      const notFound = (): MessageNotFoundError => new MessageNotFoundError(messageId, chatId);
      const findRow = async (ids: string[]): Promise<Message | null> => {
        const waMessageId = await this.storedIdOf(sessionId, ids, messageId);
        return this.messageRepository.findOne({ where: { sessionId, chatId: In(ids), waMessageId } });
      };

      let row = await findRow(chatIds);
      if (!row && this.messageProjector.isRowChangeKept(sessionId, messageId)) {
        // The database answers again. A change it refused is written in the turn of its message, which the lookup below
        // holds, and the rest of what it refused comes after that.
        await this.messageProjector.retryParkedChanges();
        row = await findRow(chatIds);
      }
      if (row?.type === 'revoked') throw notFound();
      let archived = row ? this.archivesFile(row.createdAt, row.direction === MessageDirection.OUTGOING) : false;

      let deadline: number | undefined;
      const find = async (named = chatId): Promise<FoundMessageMedia> => {
        // A page that stopped answering would hold the changes of a message without a row until Puppeteer gives up on it.
        // A second lookup gets what the first left of the time.
        deadline ??= Date.now() + inboundMediaTimeoutMs();
        const found = await withInboundDownloadTimeout(
          engine.findMessageMedia(await this.engineChatOf(sessionId, { chatId: named, messageId }), messageId),
          Math.max(1, deadline - Date.now()),
        ).catch((error: unknown) => {
          if (error instanceof HttpException) throw error;
          // WhatsApp Web gives no reason, as when WhatsApp refuses for a while to open another chat.
          this.logger.warn('Could not look a message up', { sessionId, messageId, error: String(error) });
          throw downloadFailedError(messageId);
        });
        if (!found) throw downloadFailedError(messageId);
        const disappearing = !isEphemeralStorageEnabled() && (found.message.ephemeralDuration ?? 0) > 0;
        if (row ? isDroppedEphemeral(found.message) : disappearing) {
          throw refusedBySetting(
            'STORE_EPHEMERAL_MESSAGES',
            'STORE_EPHEMERAL_MESSAGES=false: the gateway stores no disappearing messages',
          );
        }
        return found;
      };

      let found: FoundMessageMedia;
      if (row) {
        found = await find();
      } else {
        // A deletion, an edit or a reaction that comes from the lookup on finds no row, so it waits for the one below.
        found = await this.messageProjector.inMessageTurn(sessionId, messageId, async () => {
          const answer = await find();
          const { message } = answer;
          // The row has to be found again by the names the caller used, as the media route looks for it. The lookup may
          // just have learned the lid of the contact.
          chatIds = await this.resolveJidCandidates(chatId);
          if (!storedIdsIn(messageId, chatIds).includes(message.id) || !chatIds.includes(message.chatId)) {
            throw notFound();
          }
          // From before WhatsApp moved the chat to the lid, the message can have a row under the phone number, which it
          // still names at its end. A caller who named the lid does not reach that row until the gateway knows whose
          // number it is, which the lookup by the number teaches it. Not found otherwise: with a second row, a later
          // edit or deletion of the message would reach only one of the two.
          const number = earlierChatOf(message.id, message.from, message.to);
          if (number && !chatIds.includes(number)) {
            const waMessageId = messageIdInChat(message.id, number);
            if (await this.messageRepository.existsBy({ sessionId, waMessageId })) {
              await find(number).catch((error: unknown) => {
                throw error instanceof MessageNotFoundError ? notFound() : error;
              });
              chatIds = await this.resolveJidCandidates(chatId);
              if (!chatIds.includes(number)) throw notFound();
            }
          }
          const sentAt = message.timestamp ? new Date(message.timestamp * 1000) : new Date();
          archived = this.archivesFile((await findRow(chatIds))?.createdAt ?? sentAt, message.fromMe);
          await this.messageProjector.storeOnRequest(sessionId, engine, message, storedIdsIn(message.id, chatIds));
          return answer;
        });
        // Behind what waited: a message deleted meanwhile is not downloaded.
        row = await this.messageProjector.inMessageTurn(sessionId, messageId, () => findRow(chatIds));
        if (!row || row.type === 'revoked') throw notFound();
      }
      // Its live delivery, or a request by the other name of the chat, can have stored the file meanwhile. The row is
      // read ahead of this look and of the one below, as a file stored between the two would else count as gone.
      let arrived = await this.describeStoredMedia(sessionId, chatIds, messageId);
      if (arrived) return arrived;
      // An id of Baileys names neither the chat nor the author, so another member of a group can send a message under it.
      // The engine holds that one until the session has judged it.
      if (
        !messageId.includes('@') &&
        (await this.messageProjector.isAnotherMessage(sessionId, found.message, chatId))
      ) {
        throw notFound();
      }

      const file = await found.download();
      const known = (row.metadata as { media?: { filename?: string } } | null)?.media;
      const media = {
        // Never empty: the media route serves no file without a type.
        mimetype: file.mimetype || 'application/octet-stream',
        filename: file.filename ?? known?.filename,
        data: file.data,
      };
      // Into the row as it is by now, so a reaction or an edit that landed meanwhile stays, and never into one that was
      // deleted, or that its live delivery has archived since.
      const writeTo = ({ id, mediaPath }: Message) =>
        writes.write(() =>
          updateMessageMetadata(this.messageRepository, { id, mediaPath: mediaPath ?? IsNull() }, current => ({
            ...current,
            media,
          })),
        );
      let metadata = await writeTo(row);
      if (!metadata) {
        // The purge of the archive clears a pointer to a file that is gone.
        row = await findRow(chatIds);
        arrived = await this.describeStoredMedia(sessionId, chatIds, messageId);
        if (arrived) return arrived;
        metadata = row && (await writeTo(row));
        if (!row || !metadata) throw notFound();
      }
      const { id, mediaPath } = row;
      if (mediaPath) {
        // The file it names is gone, or it would have been served above.
        await writes.write(() =>
          this.messageRepository.update(
            { id, mediaPath },
            { mediaPath: null as unknown as undefined, mediaMimetype: null as unknown as undefined },
          ),
        );
      }
      if (archived) await this.chatMediaArchive?.archive({ ...row, metadata, mediaPath: undefined });
      return {
        mimetype: media.mimetype,
        sizeBytes: Buffer.byteLength(media.data, 'base64'),
        filename: media.filename,
        fetched: true,
      };
    } finally {
      writes.close();
    }
  }

  /** What {@link openStoredMedia} would serve of a message, without its bytes. */
  private async describeStoredMedia(
    sessionId: string,
    chatIds: string[],
    messageId: string,
  ): Promise<StoredChatMedia | undefined> {
    const stored = await this.openStoredMedia(sessionId, chatIds, messageId);
    if (!stored) return undefined;
    stored.stream.destroy();
    return { mimetype: stored.mimetype, sizeBytes: stored.size, filename: stored.filename, fetched: false };
  }

  /**
   * Whether the archive takes the file of a message this old, or its row alone keeps it. Refused is one that the next
   * cleanup would delete again: the message itself, or the only copy of its file.
   */
  private archivesFile(createdAt: Date, fromMe: boolean): boolean {
    const retention = resolveMessageRetentionCutoff();
    if (retention && createdAt < retention) {
      throw refusedBySetting(
        'MESSAGE_RETENTION_DAYS',
        'The message is older than MESSAGE_RETENTION_DAYS, after which the gateway deletes messages',
      );
    }
    const place = this.chatMediaArchive?.placeOf(createdAt, fromMe);
    if (place === 'expired') {
      throw refusedBySetting(
        'CHAT_MEDIA_ARCHIVE_TTL_DAYS',
        'The message is older than CHAT_MEDIA_ARCHIVE_TTL_DAYS, after which the gateway deletes the files of messages',
      );
    }
    return place === 'archive';
  }

  /** Maximum messages a single getChatHistory call may request from the engine. */
  private static readonly MAX_CHAT_HISTORY_LIMIT = 100;

  /** Higher ceiling for opt-in deep history (`deep=true`). Bounded so a caller still can't ask unbounded. */
  private static readonly MAX_DEEP_CHAT_HISTORY_LIMIT = 2000;

  /**
   * Fetch chat history live from WhatsApp (bypasses local DB).
   * Returns the most recent `limit` messages for the given chat.
   * When `includeMedia` is true, downloads media (base64) for messages that have it.
   *
   * `limit` is clamped to [1, 100] (and falls back to 50 for non-finite input) so a caller cannot ask the
   * engine to fetch an unbounded number of messages. When `deep` is true the ceiling is raised to 2000
   * (for reaching weeks/months back on whatsapp-web.js, which can load earlier messages on demand) and
   * media is forced off — downloading base64 for up to 2000 messages would be an enormous, slow payload.
   *
   * An optional `signal` (HTTP client disconnect) is threaded to the engine, which checks it between
   * media downloads. Callers without cancellation keep the exact three-argument engine call shape.
   */
  async getChatHistory(
    sessionId: string,
    chatId: string,
    limit = 50,
    includeMedia = false,
    deep = false,
    signal?: AbortSignal,
  ) {
    const engine = this.getEngine(sessionId);
    const ceiling = deep ? MessageService.MAX_DEEP_CHAT_HISTORY_LIMIT : MessageService.MAX_CHAT_HISTORY_LIMIT;
    const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), ceiling) : 50;
    const media = deep ? false : includeMedia;
    const page = await (signal
      ? engine.getChatHistory(chatId, safeLimit, media, undefined, signal)
      : engine.getChatHistory(chatId, safeLimit, media));
    await this.nameDeletedByStoredId(sessionId, chatId, page);
    return page;
  }

  /**
   * Report each deleted message of a history page under the id its stored row has. The engine names it as its
   * delete notice does, and a notice can write a person's chat by phone number where the stored row has the
   * lid, or the reverse, and in a group it can do the same to the author. The other forms tried are the ones
   * the lid mapping knows, the one the engine holds the chat under, the ones the ids of the page itself use
   * for the chat, and the account's own id for a message it sent and deleted. An id changes only to one a
   * stored row has. Best effort: the page stays as the engine gave it when the store cannot be read.
   */
  async nameDeletedByStoredId(sessionId: string, chatId: string, page: IncomingMessage[]): Promise<void> {
    const deleted = page.filter(message => message.type === 'revoked');
    if (deleted.length === 0) return;
    try {
      const chats = new Set(await this.resolveJidCandidates(chatId));
      const held = chatOfPage(page);
      if (held) chats.add(held);
      for (const message of page) {
        const chat = SERIALIZED_MESSAGE_ID.exec(message.id)?.[2];
        if (chat) chats.add(chat);
      }
      // Every other id the same message can go by, per deleted entry: a person's chat in its other form, and
      // in a group the author in theirs, as the lid mapping knows it. A channel's ids have one form.
      const otherForms = await this.otherFormsOfAuthors(deleted.map(message => authorOfMessageId(message.id)));
      const others = new Map<IncomingMessage, string[]>();
      for (const message of deleted) {
        const forms = new Set([...chats].map(chat => messageIdInChat(message.id, chat)));
        const author = authorOfMessageId(message.id);
        if (author) {
          for (const other of otherForms(author)) forms.add(messageIdByAuthor(message.id, other));
          // The entry carries the fields of the delete notice, not of the message, so its `author` and
          // `from` name whoever deleted it: in a group that can be an admin. Only a message the account
          // both sent and deleted is known to be by `from`.
          if (message.fromMe && message.id.startsWith('true_')) {
            forms.add(messageIdByAuthor(message.id, message.from));
          }
        }
        forms.delete(message.id);
        if (forms.size > 0) others.set(message, [...forms]);
      }
      const wanted = [...new Set([...others].flatMap(([message, forms]) => [message.id, ...forms]))];
      const stored = new Set<string>();
      for (let from = 0; from < wanted.length; from += STORED_ID_LOOKUP_CHUNK) {
        const rows = await this.messageRepository.find({
          select: { waMessageId: true },
          where: { sessionId, waMessageId: In(wanted.slice(from, from + STORED_ID_LOOKUP_CHUNK)) },
        });
        for (const row of rows) stored.add(row.waMessageId);
      }
      for (const [message, forms] of others) {
        if (!stored.has(message.id)) message.id = forms.find(id => stored.has(id)) ?? message.id;
      }
    } catch (error) {
      this.logger.warn('Could not match the deleted messages of a chat history to their stored rows', {
        sessionId,
        chatId,
        error: String(error),
      });
    }
  }

  /**
   * The other id forms of the authors given, as the lid mapping knows them: a phone number for a lid, the lids
   * of a phone number. Two batched reads however many authors there are, so a page of a busy group costs no
   * more than a short one.
   */
  private async otherFormsOfAuthors(authors: (string | undefined)[]): Promise<(author: string) => string[]> {
    const parts = { lid: new Set<string>(), phone: new Set<string>() };
    for (const author of authors) {
      if (!author) continue;
      const { kind, userPart } = parseWaId(author);
      parts[kind === 'lid' ? 'lid' : 'phone'].add(userPart);
    }
    const phones = parts.lid.size > 0 ? await this.lidMappingStore.phonesForLidsPersisted([...parts.lid]) : {};
    const lids = parts.phone.size > 0 ? await this.lidMappingStore.lidsForPhonesPersisted([...parts.phone]) : {};
    // Looked up by the user part, so every spelling of one author (a device suffix, a hosted dialect) gets them.
    return author => {
      const { kind, userPart } = parseWaId(author);
      if (kind !== 'lid') return (lids[userPart] ?? []).map(lid => `${lid}@lid`);
      return phones[userPart] ? [`${phones[userPart]}@c.us`] : [];
    };
  }

  // ========== Delete Message ==========

  /**
   * Pin a message for a bounded window. Nothing is persisted locally: a pin is chat state owned by
   * WhatsApp, not a property of our message row, and it expires on WhatsApp's clock — a mirrored
   * copy here would silently go stale.
   */
  async pinMessage(sessionId: string, dto: { chatId: string; messageId: string; durationSeconds?: number }) {
    const engine = this.getEngine(sessionId);
    await engine.pinMessage(
      await this.engineChatOf(sessionId, dto),
      dto.messageId,
      dto.durationSeconds ?? DEFAULT_PIN_DURATION_SECONDS,
    );
    return { success: true };
  }

  async unpinMessage(sessionId: string, dto: { chatId: string; messageId: string }) {
    const engine = this.getEngine(sessionId);
    await engine.unpinMessage(await this.engineChatOf(sessionId, dto), dto.messageId);
    return { success: true };
  }

  /**
   * Star or unstar a message. Like a pin, this is WhatsApp-owned state and is not mirrored locally
   * — but unlike a pin it is private to the account and never expires.
   *
   * A message that WhatsApp Web does not let the account star is refused on whatsapp-web.js. A build whose
   * functions the adapter cannot call falls back to the library's star/unstar, which resolve void: there a 200
   * means the instruction was delivered.
   */
  async starMessage(sessionId: string, dto: { chatId: string; messageId: string; star: boolean }) {
    const engine = this.getEngine(sessionId);
    await engine.starMessage(await this.engineChatOf(sessionId, dto), dto.messageId, dto.star);
    return { success: true };
  }

  /** Cast a vote on a poll. `options` are option texts: see the engine interface for why there are no ids. */
  async votePoll(sessionId: string, dto: { chatId: string; pollMessageId: string; options: string[] }) {
    const engine = this.getEngine(sessionId);
    const { chatId, pollMessageId, options } = dto;
    await engine.votePoll(
      await this.engineChatOf(sessionId, { chatId, messageId: pollMessageId }),
      pollMessageId,
      options,
    );
    return { success: true };
  }

  async deleteMessage(
    sessionId: string,
    dto: { chatId: string; messageId: string; forEveryone?: boolean },
  ): Promise<void> {
    const engine = this.getEngine(sessionId);
    const result = await engine.deleteMessage(
      await this.engineChatOf(sessionId, dto),
      dto.messageId,
      dto.forEveryone ?? true,
    );
    // An engine plugin written before the chat was reported resolves the id alone.
    const { id: deleted, engineChatId } = typeof result === 'string' ? { id: result } : (result ?? {});

    // Clear the stored message the same way an engine revoke does (body, media and metadata), on
    // its mutation chain. Best-effort: never rejects. No localized display string is persisted
    // here; the dashboard renders the localized "message deleted" text.
    //
    // Under the id the caller named (Baileys keys its rows by it, and so does a row an earlier engine stored) and,
    // when the engine found the message under another form of that id, under the one it keys it by: whatsapp-web.js
    // also takes the bare key id of a message it stores under the serialized id.
    const source = apiChangeSource('revoke', dto.chatId, engineChatId);
    await Promise.all(
      changedIds(dto.messageId, deleted).map(id => this.messageProjector.recordRevoke(sessionId, id, source)),
    );
  }

  // ========== Edit Message ==========

  async editMessage(
    sessionId: string,
    dto: { chatId: string; messageId: string; body: string; mentions?: string[] },
  ): Promise<MessageResponseDto> {
    const engine = this.getEngine(sessionId);
    // An edit replaces the text the recipient sees, so it is content leaving the account and goes
    // through the same moderation chokepoint as every other sender. A plugin can rewrite `body`
    // here exactly as it can for a first send. Pacing and plugins read the chat as a send files it, as for every other
    // sender; the gate puts that chat back, and the edit acts on the chat its caller named.
    const gated = await this.applySendingGate(
      sessionId,
      'edit',
      { ...dto, chatId: sendChatId(dto.chatId) },
      dto.chatId,
    );
    const finalDto = { ...gated, chatId: dto.chatId };
    const chatId = await this.engineChatOf(sessionId, finalDto);
    const result = finalDto.mentions?.length
      ? await engine.editMessage(chatId, finalDto.messageId, finalDto.body, finalDto.mentions)
      : await engine.editMessage(chatId, finalDto.messageId, finalDto.body);

    // Best-effort: reflect the new body in the stored copy (mirrors deleteMessage's revoked flag),
    // serialized with the inbound edit/reaction writers through the session's per-message mutation
    // queue. A missing row must not fail the request — the engine edit already succeeded.
    //
    // Under the id the caller named and, when the engine answers another form of it, under that one too, as a delete
    // is: whatsapp-web.js also takes the bare key id of a message it stores under the serialized id, and its own
    // edit event, which it does not raise for a text the page already shows, is the only other writer.
    const source = { ...apiChangeSource('edit', finalDto.chatId, result.engineChatId), fromMe: true };
    await Promise.all(
      changedIds(finalDto.messageId, result.id).map(id =>
        this.messageProjector.recordOutboundMessageEdit(sessionId, id, finalDto.body, source),
      ),
    );
    return { messageId: result.id, timestamp: result.timestamp };
  }

  /**
   * Run the pre-send `message:sending` plugin gate for one outbound message and return the
   * (possibly plugin-modified) input, or throw BadRequestException if a plugin blocked the send.
   * On this query-side class the edit path is the one sender it gates; the text, media, and
   * extended senders pass through the twin method in MessageSendService. Both funnel into the
   * same core/hooks/sending-gate implementation (shared with StatusService too), so no outbound
   * sender skips moderation.
   */
  private async applySendingGate<T extends object>(
    sessionId: string,
    type: string,
    input: T,
    writtenAs: string,
  ): Promise<T> {
    // Pacing runs BEFORE the plugin gate, so a send that policy forbids never reaches a plugin at
    // all — plugins should not be asked to moderate, or given the chance to rewrite, traffic that is
    // not going to be sent. The consequence is deliberate and documented in the hook contract: a
    // paced-out send fires no `message:sending`, so a plugin cannot observe it. Refusals are a 429
    // carrying `code: SEND_PACING_LIMITED`; a plugin veto stays a 400.
    // Every gated sender's DTO addresses its destination as `chatId` except forward, which uses
    // `toChatId` — without the fallback a forward skipped the cold-reachout gate entirely, while
    // its persisted row still drained the cold budget. Edit carries a chatId too; the edited
    // message's own row already makes that chat warm, so the cold rule is a no-op there. An edit
    // writes no row, so it is judged against the caps without being held as a new send.
    // Its history is also read under the id as its caller wrote it, where an earlier version filed its sends.
    const target = input as { chatId?: string; toChatId?: string };
    const chatId = target.chatId ?? target.toChatId;
    await this.pacing.assertSendAllowed(
      sessionId,
      chatId,
      writtenAs === chatId ? { hold: false } : { hold: false, writtenAs },
    );
    return applySendingGate(this.hookManager, sessionId, type, input, 'MessageService');
  }

  private getEngine(sessionId: string) {
    const engine = this.sessionService.getEngine(sessionId);
    if (!engine) {
      throw new BadRequestException(`Session '${sessionId}' is not active. Start the session first.`);
    }
    return engine;
  }

  private accountPhone(engine: IWhatsAppEngine): string | null {
    return typeof engine.getPhoneNumber === 'function' ? engine.getPhoneNumber() : null;
  }

  /**
   * Humanising delay: show the engine's typing indicator and pause for a length-scaled, jittered
   * interval before the real send, so automated single sends don't look instantaneous (anti-ban).
   * ON by default — set `SIMULATE_TYPING=false` to disable. Engine-agnostic (goes through
   * `sendChatState`) and strictly best-effort — it never throws and never blocks the send if presence
   * fails or the engine has no presence concept. `SIMULATE_TYPING_MAX_MS` (default 5000) caps the pause.
   * Note: this covers single sends only; bulk sends use their own `delayBetweenMessages` throttle.
   */
  private async simulateTypingIfEnabled(engine: IWhatsAppEngine, chatId: string, text: string): Promise<void> {
    if (process.env.SIMULATE_TYPING === 'false') return;
    try {
      await engine.sendChatState(chatId, 'typing');
      const maxMs = Number(process.env.SIMULATE_TYPING_MAX_MS) || 5000;
      const planned = Math.min(maxMs, 500 + text.length * 45);
      const jittered = Math.round(planned * (0.85 + Math.random() * 0.3)); // ±15% so it isn't metronomic
      await new Promise(resolve => setTimeout(resolve, jittered));
    } catch (error) {
      this.logger.warn(`simulateTyping skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Map a blocked outbound media fetch (SSRF guard) to an HTTP 400 so a
   * caller-supplied internal/unsafe URL returns a client error instead of a 500.
   * All other errors pass through unchanged.
   */
  private toClientFacingError(error: unknown): unknown {
    if (error instanceof SsrfBlockedError) {
      return new BadRequestException(error.message);
    }
    return error;
  }

  private buildMediaInput(dto: SendMediaMessageDto): MediaInput {
    if (!dto.url && !dto.base64) {
      throw new BadRequestException('Either url or base64 must be provided');
    }

    if (dto.base64 && !dto.mimetype) {
      throw new BadRequestException('mimetype is required when using base64 data');
    }

    // Bound an outbound base64 payload to the same byte cap as URL/inbound media, before it is
    // persisted or handed to the engine. URL media is already capped while streaming.
    assertBase64WithinMediaCap(dto.base64);

    return {
      mimetype: dto.mimetype || 'application/octet-stream',
      data: dto.url || dto.base64!,
      filename: dto.filename,
      caption: dto.caption,
    };`n  }
}
