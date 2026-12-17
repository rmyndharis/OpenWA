import {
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
  BadRequestException,
  NotFoundException,
  HttpException,
  Delete,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam, ApiQuery, ApiBody } from '@nestjs/swagger';
import type { Response } from 'express';
import { MessageService, type GetMessagesOptions } from './message.service';
import {
  CSV_BOM,
  CSV_MIME,
  XLSX_HEADER_STYLE_ID,
  EXPORT_ROW_LIMIT,
  XLSX_SHEET_FOOTER,
  XLSX_MIME,
  createBufferedTextWriter,
  createXlsxArchive,
  csvRow,
  exportRowCells,
  normalizeTimeZone,
  parseExportFormat,
  resolveExportLabels,
  xlsxRowXml,
  xlsxSheetHeaderXml,
  type ExportLabels,
} from './message-export';
import { BulkMessageService } from './bulk-message.service';
import { MessageDirection, MessageStatus } from './entities/message.entity';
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
} from './dto';
import { SendTemplateMessageDto } from './dto/send-template.dto';
import { SendBulkMessageDto, BulkMessageResponseDto, RescheduleBulkDto } from './dto/bulk-message.dto';
import { BatchStatus } from './entities/message-batch.entity';
import {
  SendLocationDto,
  SendContactDto,
  SendPollDto,
  SendButtonsDto,
  ReplyMessageDto,
  ForwardMessageDto,
  ReactMessageDto,
  DeleteMessageDto,
  EditMessageDto,
  PinMessageDto,
  StarMessageDto,
  VotePollDto,
  UnpinMessageDto,
  ResendBulkMessageDto,
} from './dto/message-actions.dto';
import { RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { createLogger } from '../../common/services/logger.service';
import { ApiErrorResponseDto } from '../../common/dto/api-error-response.dto';

@ApiTags('messages')
@Controller('sessions/:sessionId/messages')
export class MessageController {
  private readonly logger = createLogger('MessageController');

  // One export at a time: two tabs exporting a 38k-message session at once is what drained the
  // database pool hard enough to drop the WhatsApp sessions, so the second request is refused.
  private exportInFlight: string | null = null;

  constructor(
    private readonly messageService: MessageService,
    private readonly bulkMessageService: BulkMessageService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Get message history for a session',
    description:
      'Returns stored message rows for the session, newest first, with the total match count. Reads the ' +
      'local database only — the session does not need to be connected, and an unknown session id simply ' +
      'matches no rows (200 with an empty page, not a 404). `limit` is clamped to 1–100 (default 50); a ' +
      'non-numeric limit/offset falls back to the defaults instead of failing.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiQuery({ name: 'chatId', required: false, description: 'Filter by chat ID', example: '628123456789@c.us' })
  @ApiQuery({
    name: 'from',
    required: false,
    description:
      'Filter by sender. A phone also matches group messages via the author field and any lid that resolves to it.',
    example: '628123456789@c.us',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    description: 'Filter by delivery status. Repeat the parameter for multiple statuses.',
    enum: ['pending', 'sent', 'delivered', 'read', 'failed'],
    isArray: true,
    example: 'failed',
  })
  @ApiQuery({
    name: 'direction',
    required: false,
    description: 'Filter by direction.',
    enum: ['incoming', 'outgoing'],
    example: 'incoming',
  })
  @ApiQuery({
    name: 'startDate',
    required: false,
    description: 'Only messages stored at or after this ISO 8601 timestamp',
    example: '2026-12-01T00:00:00.000Z',
  })
  @ApiQuery({
    name: 'endDate',
    required: false,
    description: 'Only messages stored at or before this ISO 8601 timestamp',
    example: '2026-12-09T23:59:59.999Z',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    description: 'Free-text match against chat ID, sender and message body',
    example: 'invoice',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Max messages to return (clamped to 1–100, default 50)',
    example: 50,
  })
  @ApiQuery({ name: 'offset', required: false, type: Number, description: 'Offset for pagination', example: 0 })
  @ApiResponse({
    status: 200,
    description: 'Message history page: `messages` (newest first) plus `total` matches across all pages',
    schema: {
      type: 'object',
      properties: {
        messages: { type: 'array', items: { type: 'object' }, description: 'Stored message rows' },
        total: { type: 'number', example: 128, description: 'Total rows matching the filters' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid status, direction, startDate or endDate filter value',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  async getMessages(
    @Param('sessionId') sessionId: string,
    @Query('chatId') chatId?: string,
    @Query('from') from?: string,
    @Query('status') status?: string | string[],
    @Query('direction') direction?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.messageService.getMessages(sessionId, {
      chatId,
      from,
      status: this.parseStatusFilter(status),
      direction: this.parseDirection(direction),
      startDate: this.parseDateOnly('startDate', startDate),
      endDate: this.parseDateOnly('endDate', endDate),
      search,
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  }

  /**
   * Export the filtered history as a spreadsheet.
   *
   * The list endpoint deliberately caps `limit` at 100, so a client-side export of a 38k-message
   * session would mean ~400 requests and the whole file held in a browser tab. Here the rows are
   * read with keyset pagination and written into the response as they arrive: memory stays flat and
   * the download is a single request.
   */
  @Get('export')
  @ApiOperation({
    summary: 'Export message history as an Excel workbook (or CSV)',
    description:
      'Streams the same rows the history list shows — same filters, without the 100-row page cap. ' +
      'The default xlsx is a real Excel workbook; every cell is written as text so a chat JID keeps ' +
      'its digits instead of being turned into a number.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiQuery({ name: 'chatId', required: false, description: 'Filter by chat ID', example: '628123456789@c.us' })
  @ApiQuery({ name: 'from', required: false, description: 'Filter by sender', example: '628123456789@c.us' })
  @ApiQuery({
    name: 'status',
    required: false,
    description: 'Filter by delivery status. Repeat the parameter for multiple statuses.',
    enum: ['pending', 'sent', 'delivered', 'read', 'failed'],
    isArray: true,
    example: 'failed',
  })
  @ApiQuery({
    name: 'direction',
    required: false,
    description: 'Filter by direction.',
    enum: ['incoming', 'outgoing'],
    example: 'incoming',
  })
  @ApiQuery({
    name: 'startDate',
    required: false,
    description: 'Only messages stored at or after this ISO 8601 timestamp',
    example: '2026-12-01T00:00:00.000Z',
  })
  @ApiQuery({
    name: 'endDate',
    required: false,
    description: 'Only messages stored at or before this ISO 8601 timestamp',
    example: '2026-12-09T23:59:59.999Z',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    description: 'Free-text match against chat ID, sender and message body',
    example: 'invoice',
  })
  @ApiQuery({
    name: 'format',
    required: false,
    enum: ['xlsx', 'csv'],
    description: 'xlsx (default) or csv',
    example: 'xlsx',
  })
  @ApiQuery({ name: 'lang', required: false, description: 'Header language: id or en (default en)', example: 'en' })
  @ApiQuery({
    name: 'tz',
    required: false,
    description: 'IANA time zone for the human-readable time column (default UTC)',
    example: 'Asia/Jakarta',
  })
  @ApiResponse({ status: 200, description: 'Excel workbook (xlsx) or CSV attachment, streamed as a download' })
  @ApiResponse({
    status: 400,
    description:
      'Invalid format, tz or filter value, or the filters match more than the per-export row limit (10000) — narrow the date range',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Session not found, or no messages match these filters',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: 'Another export is already running — exports run one at a time; retry when it finishes',
    type: ApiErrorResponseDto,
  })
  async exportMessages(
    @Param('sessionId') sessionId: string,
    @Res() res: Response,
    @Query('chatId') chatId?: string,
    @Query('from') from?: string,
    @Query('status') status?: string | string[],
    @Query('direction') direction?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('search') search?: string,
    @Query('format') format?: string,
    @Query('lang') lang?: string,
    @Query('tz') tz?: string,
  ): Promise<void> {
    // Everything that can fail with a 400 must fail BEFORE the first byte: once the response is a
    // stream of spreadsheet bytes, an error can no longer be reported as JSON.
    const exportFormat = parseExportFormat(format);
    if (!exportFormat) {
      throw new BadRequestException(`Invalid format "${format}" — expected xlsx or csv.`);
    }
    const timeZone = normalizeTimeZone(tz);
    if (!timeZone) {
      throw new BadRequestException(`Invalid tz "${tz}" — expected an IANA time zone.`);
    }

    const options: GetMessagesOptions = {
      chatId,
      from,
      status: this.parseStatusFilter(status),
      direction: this.parseDirection(direction),
      startDate: this.parseDateOnly('startDate', startDate),
      endDate: this.parseDateOnly('endDate', endDate),
      search,
    };
    // Nothing below can report an error once the body is a spreadsheet stream, so every check runs
    // BEFORE the first header: an unknown session is a 404, a database failure is a 500, a filter
    // that matches nothing is a 404, and a second simultaneous export is a 429.
    if (this.exportInFlight) {
      throw new HttpException(
        `Ekspor lain sedang berjalan (sesi ${this.exportInFlight}). Tunggu sampai selesai.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.exportInFlight = sessionId;
    try {
      await this.messageService.assertExportableSession(sessionId);
      const matching = await this.messageService.countForExport(sessionId, options);
      if (matching === 0) {
        throw new NotFoundException(`No messages match these filters for session "${sessionId}".`);
      }
      if (matching > EXPORT_ROW_LIMIT) {
        throw new BadRequestException(
          `Terlalu banyak ${matching} baris (batas ${EXPORT_ROW_LIMIT} per ekspor). ` +
            'Persempit rentang tanggal, misalnya 30 hari terakhir.',
        );
      }
      // One extra query before any byte is written: WhatsApp only sends a chat name with some
      // messages, so names are resolved per chat here instead of leaving the column mostly blank.
      const chatNames = await this.messageService.latestChatNames(sessionId);
      this.logger.log(`Ekspor riwayat ${sessionId}: ${matching} baris (${exportFormat})`);

      const labels = resolveExportLabels(lang);
      const filename = `riwayat-pesan-${new Date().toISOString().slice(0, 10)}.${exportFormat}`;

      res.setHeader('Content-Type', exportFormat === 'xlsx' ? XLSX_MIME : CSV_MIME);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      // A large session takes a while; keep nginx from buffering the whole file (or timing out).
      res.setHeader('X-Accel-Buffering', 'no');

      if (exportFormat === 'csv') {
        await this.streamCsvExport(res, sessionId, options, labels, timeZone, chatNames);
        return;
      }
      await this.streamXlsxExport(res, sessionId, options, labels, timeZone, chatNames);
    } finally {
      this.exportInFlight = null;
    }
  }

  private async streamXlsxExport(
    res: Response,
    sessionId: string,
    options: GetMessagesOptions,
    labels: ExportLabels,
    timeZone: string,
    chatNames: Map<string, string>,
  ): Promise<void> {
    const workbook = createXlsxArchive(res, labels.sheet);
    try {
      await workbook.sheet.write(xlsxSheetHeaderXml());
      await workbook.sheet.write(xlsxRowXml(labels.columns, 1, XLSX_HEADER_STYLE_ID));

      let rowNumber = 1;
      const result = await this.messageService.forEachMessageForExport(sessionId, options, async rows => {
        let chunk = '';
        for (const row of rows) {
          rowNumber += 1;
          chunk += xlsxRowXml(exportRowCells(row, timeZone, chatNames), rowNumber);
        }
        await workbook.sheet.write(chunk);
      });

      // Close <sheetData> and <worksheet>. Without this the part ends after the last </row>, which
      // Excel reports as a corrupt workbook: it "repairs" the file and drops the entire sheet.
      await workbook.sheet.write(XLSX_SHEET_FOOTER);
      await workbook.sheet.end();
      await workbook.finalize();
      if (result.truncated) {
        this.logger.warn(`Export riwayat ${sessionId} dipotong di ${result.rows} baris (batas ekspor).`);
      }
    } catch (error) {
      // The headers are already on the wire, so the only honest signal left is a broken download —
      // a half-written workbook would look like a valid file with rows missing.
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async streamCsvExport(
    res: Response,
    sessionId: string,
    options: GetMessagesOptions,
    labels: ExportLabels,
    timeZone: string,
    chatNames: Map<string, string>,
  ): Promise<void> {
    const writer = createBufferedTextWriter(res);
    try {
      await writer.write(CSV_BOM + csvRow(labels.columns));
      const result = await this.messageService.forEachMessageForExport(sessionId, options, async rows => {
        await writer.write(rows.map(row => csvRow(exportRowCells(row, timeZone, chatNames))).join(''));
      });
      await writer.flush();
      res.end();
      if (result.truncated) {
        this.logger.warn(`Export riwayat ${sessionId} dipotong di ${result.rows} baris (batas ekspor).`);
      }
    } catch (error) {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  }

  // ========== Query-param validation helpers ==========

  private parseStatusFilter(value: string | string[] | undefined): MessageStatus[] | undefined {
    if (value === undefined) return undefined;
    const values = (Array.isArray(value) ? value : [value]).filter(Boolean);
    if (values.length === 0) return undefined;
    const allowed = new Set<MessageStatus>(Object.values(MessageStatus));
    const unknown = values.find(v => !allowed.has(v as MessageStatus));
    if (unknown) {
      throw new BadRequestException(
        `Invalid status "${unknown}" — expected one of ${Object.values(MessageStatus).join(', ')}.`,
      );
    }
    return values as MessageStatus[];
  }

  private parseDirection(value: string | undefined): MessageDirection | undefined {
    if (value === undefined) return undefined;
    const allowed = new Set<MessageDirection>(Object.values(MessageDirection));
    if (!allowed.has(value as MessageDirection)) {
      throw new BadRequestException(
        `Invalid direction "${value}" — expected one of ${Object.values(MessageDirection).join(', ')}.`,
      );
    }
    return value as MessageDirection;
  }

  private parseDateOnly(name: string, value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    const parsed = new Date(value);
    // A date that could not be produced from the output expresses either a wrong
    // shape (e.g. `?startDate=nope`) or an out-of-range instant the engine cannot store.
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`Invalid ${name} "${value}" — expected an ISO 8601 timestamp.`);
    }
    return parsed.toISOString();
  }

  @Post('send-text')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send a text message',
    description:
      "Sends a plain text message through the session's WhatsApp connection and stores the outgoing row. " +
      'The chatId must be <phone>@c.us, <group>@g.us, <lid>@lid or <channel>@newsletter. A 201 means the ' +
      'gateway accepted the message for sending — it does not confirm delivery (see MessageResponseDto). ' +
      'The send passes the pacing policy and the message:sending plugin gate, either of which can refuse it.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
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
    description:
      'Validation failed, invalid chatId, session not active, linkPreview:false combined with customLinkPreview, or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 501,
    description: 'customLinkPreview is not supported on the whatsapp-web.js engine (Baileys only)',
    type: ApiErrorResponseDto,
  })
  async sendText(@Param('sessionId') sessionId: string, @Body() dto: SendTextMessageDto): Promise<MessageResponseDto> {
    return this.messageService.sendText(sessionId, dto);
  }

  @Post('send-template')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Render a stored text template and send it as a text message',
    description:
      'Resolves a template of this session by templateId or templateName, renders its header, body and ' +
      'footer (joined by blank lines) with the `vars` map — each {{key}} placeholder is filled from vars, ' +
      'and a placeholder whose key is missing is sent literally ({{status}} stays {{status}}) — then sends ' +
      'the result exactly like send-text. A render over the configured character cap (default 64 KiB) is ' +
      'rejected instead of truncated.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiBody({
    type: SendTemplateMessageDto,
    examples: {
      byName: {
        summary: 'Render by template name with variables',
        value: {
          chatId: '628123456789@c.us',
          templateName: 'order-status',
          vars: { customer: 'Budi Santoso', status: 'Lunas' },
        },
      },
      byId: {
        summary: 'Render by template id',
        value: { chatId: '628123456789@c.us', templateId: 'b1c2d3e4-f5a6-7890-bcde-f01234567890' },
      },
    },
  })
  @ApiResponse({
    status: 201,
    description: 'Template rendered and sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed, invalid chatId, session not active, rendered text over the size cap, or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 404,
    description: 'Template not found for this session (also when neither templateId nor templateName is given)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async sendTemplate(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendTemplateMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendTemplate(sessionId, dto);
  }

  @Post('send-image')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send an image message',
    description:
      'Sends an image from a URL (server-fetched, SSRF-guarded) or from base64 data (mimetype required); when both are given, base64 wins. An optional caption (max 1024 chars) may carry @<number> mention tokens matching `mentions`. A 201 means accepted for sending, not delivered.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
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
    description:
      'Validation failed, invalid chatId, session not active, neither url nor base64 given, base64 without mimetype, the URL could not be fetched (SSRF-guarded), or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 413,
    description: 'Base64 media exceeds the media size cap (MEDIA_DOWNLOAD_MAX_BYTES)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async sendImage(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendMediaMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendImage(sessionId, dto);
  }

  @Post('send-video')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send a video message',
    description:
      'Sends a video from a URL (server-fetched, SSRF-guarded) or from base64 data (mimetype required); when both are given, base64 wins. For wide codec compatibility convert first via POST /sessions/{sessionId}/media/convert/video. A 201 means accepted for sending, not delivered.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiBody({ type: SendMediaMessageDto, examples: SEND_VIDEO_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Video sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed, invalid chatId, session not active, neither url nor base64 given, base64 without mimetype, the URL could not be fetched (SSRF-guarded), or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 413,
    description: 'Base64 media exceeds the media size cap (MEDIA_DOWNLOAD_MAX_BYTES)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async sendVideo(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendMediaMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendVideo(sessionId, dto);
  }

  @Post('send-audio')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send an audio/voice message',
    description:
      'Sends audio from a URL or base64 data (mimetype required). With ptt=true the audio is sent as a WhatsApp voice note (mic bubble + waveform), which only plays reliably as Ogg/Opus — convert first via POST /sessions/{sessionId}/media/convert/voice. A 201 means accepted for sending, not delivered.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiBody({ type: SendAudioMessageDto, examples: SEND_AUDIO_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Audio sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed, invalid chatId, session not active, neither url nor base64 given, base64 without mimetype, the URL could not be fetched (SSRF-guarded), or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 413,
    description: 'Base64 media exceeds the media size cap (MEDIA_DOWNLOAD_MAX_BYTES)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async sendAudio(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendAudioMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendAudio(sessionId, dto);
  }

  @Post('send-document')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send a document/file',
    description:
      'Sends a file as a document from a URL (server-fetched, SSRF-guarded) or from base64 data (mimetype required); when both are given, base64 wins. `filename` is what the recipient sees (defaults to the URL basename on whatsapp-web.js, else "file"). A 201 means accepted for sending, not delivered.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiBody({ type: SendMediaMessageDto, examples: SEND_DOCUMENT_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Document sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed, invalid chatId, session not active, neither url nor base64 given, base64 without mimetype, the URL could not be fetched (SSRF-guarded), or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 413,
    description: 'Base64 media exceeds the media size cap (MEDIA_DOWNLOAD_MAX_BYTES)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async sendDocument(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendMediaMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendDocument(sessionId, dto);
  }

  // ========== Phase 3: Extended Messaging ==========

  @ApiBody({
    type: SendLocationDto,
    examples: {
      example: {
        summary: 'Send a location pin',
        value: { chatId: '6281234567890@c.us', latitude: -6.2088, longitude: 106.8456 },
      },
    },
  })
  @Post('send-location')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send a location message',
    description:
      'Sends a location pin (latitude/longitude) with an optional place name (`description`) and street `address`. A 201 means accepted for sending, not delivered.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({
    status: 201,
    description: 'Location sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed (including out-of-range coordinates), session not active, or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async sendLocation(@Param('sessionId') sessionId: string, @Body() dto: SendLocationDto): Promise<MessageResponseDto> {
    return this.messageService.sendLocation(sessionId, dto);
  }

  @ApiBody({
    type: SendContactDto,
    examples: {
      example: {
        summary: 'Send a contact card',
        value: { chatId: '6281234567890@c.us', contactName: 'Budi Santoso', contactNumber: '6281234567890' },
      },
    },
  })
  @Post('send-contact')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send a contact card message',
    description:
      'Sends a WhatsApp contact card (vCard) for contactName/contactNumber to the chat. A 201 means accepted for sending, not delivered.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({
    status: 201,
    description: 'Contact sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, session not active, or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async sendContact(@Param('sessionId') sessionId: string, @Body() dto: SendContactDto): Promise<MessageResponseDto> {
    return this.messageService.sendContact(sessionId, dto);
  }

  @Post('send-sticker')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send a sticker message',
    description:
      'Sends a sticker from a URL (server-fetched, SSRF-guarded) or base64 data (mimetype required); when both are given, base64 wins. WhatsApp renders WebP stickers best. A 201 means accepted for sending, not delivered.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiBody({ type: SendMediaMessageDto, examples: SEND_STICKER_BODY_EXAMPLES })
  @ApiResponse({
    status: 201,
    description: 'Sticker sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed, session not active, neither url nor base64 given, base64 without mimetype, or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 413,
    description: 'Base64 media exceeds the media size cap (MEDIA_DOWNLOAD_MAX_BYTES)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async sendSticker(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendMediaMessageDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendSticker(sessionId, dto);
  }

  @ApiBody({
    type: SendPollDto,
    examples: {
      example: {
        summary: 'Send a poll',
        value: {
          chatId: '6281234567890@c.us',
          name: 'Pilih menu hari ini',
          options: ['Nasi goreng', 'Mie ayam', 'Soto'],
        },
      },
    },
  })
  @Post('send-poll')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send a native WhatsApp poll',
    description:
      'Sends a native WhatsApp poll: a question (`name`) with 2–12 options. allowMultipleAnswers lets voters pick several options (default single choice). Vote with POST vote-poll. A 201 means accepted for sending, not delivered.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({
    status: 201,
    description: 'Poll sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed (including fewer than 2 or more than 12 options), session not active, or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async sendPoll(@Param('sessionId') sessionId: string, @Body() dto: SendPollDto): Promise<MessageResponseDto> {
    return this.messageService.sendPoll(sessionId, dto);
  }

  @Post('send-buttons')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Send a quick-reply buttons message (prototype, Baileys engine only)',
    description:
      'Sends a buttonsMessage with 1-3 quick-reply buttons (Baileys >= 7.2). PROTOTYPE: WhatsApp does not guarantee phone rendering for non-business senders — iOS may disable the buttons and some clients show only the body text. A 201 means accepted for sending, not rendered. Tapping a button replies with a buttonsResponseMessage carrying the button id.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({ status: 201, description: 'Buttons message sent', type: MessageResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, session not active, engine does not support buttons, or blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  async sendButtons(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendButtonsDto,
  ): Promise<MessageResponseDto> {
    return this.messageService.sendButtons(sessionId, dto);
  }

  @ApiBody({
    type: ReplyMessageDto,
    examples: {
      example: {
        summary: 'Reply quoting a message',
        value: {
          chatId: '6281234567890@c.us',
          quotedMessageId: 'true_6281234567890@c.us_3EB0ABC123',
          text: 'Siap, terima kasih!',
        },
      },
    },
  })
  @Post('reply')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Reply to a message',
    description:
      'Sends a text reply quoting quotedMessageId in the same chat. The quoted message must exist in that chat; the reply text follows the same 4096-char cap as send-text.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({
    status: 201,
    description: 'Reply sent',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, session not active, or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async reply(@Param('sessionId') sessionId: string, @Body() dto: ReplyMessageDto): Promise<MessageResponseDto> {
    return this.messageService.reply(sessionId, dto);
  }

  @ApiBody({
    type: ForwardMessageDto,
    examples: {
      example: {
        summary: 'Forward a message',
        value: {
          fromChatId: '6281234567890@c.us',
          toChatId: '6289876543210@c.us',
          messageId: 'true_6281234567890@c.us_3EB0ABC123',
        },
      },
    },
  })
  @Post('forward')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Forward a message to another chat',
    description:
      'Forwards the message identified by messageId from fromChatId to toChatId, keeping its original content (media included). The message must be reachable in the source chat.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({
    status: 201,
    description: 'Message forwarded',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, session not active, or the send was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async forward(@Param('sessionId') sessionId: string, @Body() dto: ForwardMessageDto): Promise<MessageResponseDto> {
    return this.messageService.forward(sessionId, dto);
  }

  // ========== Phase 3: Reactions ==========

  @ApiBody({
    type: ReactMessageDto,
    examples: {
      example: {
        summary: 'React with an emoji',
        value: { chatId: '6281234567890@c.us', messageId: 'true_6281234567890@c.us_3EB0ABC123', emoji: '👍' },
      },
    },
  })
  @Post('react')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Add or remove a reaction to a message',
    description:
      "Sets this account's reaction on the message to the given emoji; an empty emoji string removes the " +
      'reaction. One reaction per account per message — reacting again replaces the previous emoji.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({
    status: 200,
    description: 'Reaction added or removed. Send empty emoji to remove reaction.',
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, session not active, or the message could not be reacted to',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  async react(@Param('sessionId') sessionId: string, @Body() dto: ReactMessageDto): Promise<{ success: boolean }> {
    await this.messageService.reactToMessage(sessionId, dto);
    return { success: true };
  }

  @Get(':chatId/history')
  @ApiOperation({
    summary: 'Fetch chat history live from WhatsApp',
    description:
      'Reads messages directly from the WhatsApp client for the given chat, bypassing the local DB. ' +
      'Useful for retrieving messages that arrived before the gateway was started.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiParam({
    name: 'chatId',
    description: 'Chat ID (e.g. 1234567890@c.us or groupId@g.us)',
    example: '628123456789@c.us',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Max messages to return (clamped to 1–100, or 1–2000 with deep=true; default 50)',
    example: 50,
  })
  @ApiQuery({
    name: 'includeMedia',
    required: false,
    type: Boolean,
    description: 'When true, downloads media (base64) for messages that have it. Slower; default false.',
    example: false,
  })
  @ApiQuery({
    name: 'deep',
    required: false,
    type: Boolean,
    description:
      'When true, raises the limit ceiling from 100 to 2000 for reaching further back in history ' +
      '(whatsapp-web.js only; loads earlier messages on demand). Forces metadata-only (includeMedia ' +
      'is ignored). Large/slow requests may increase WhatsApp rate-limiting risk; default false.',
    example: false,
  })
  @ApiResponse({ status: 200, description: 'Chat history (most recent messages, as reported by WhatsApp)' })
  @ApiResponse({ status: 400, description: 'Session not active', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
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

  @Get(':chatId/:messageId/reactions')
  @ApiOperation({
    summary: 'Get reactions for a specific message',
    description:
      'Reads the reactions currently on the message live from WhatsApp (not from the local store), with ' +
      'the sender of each reaction. The session must be connected.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiParam({ name: 'chatId', description: 'Chat ID containing the message', example: '628123456789@c.us' })
  @ApiParam({ name: 'messageId', description: 'Message ID to get reactions for', example: '3EB0123456789ABCDEF' })
  @ApiResponse({
    status: 200,
    description: 'List of reactions with senders',
  })
  @ApiResponse({ status: 400, description: 'Session not active', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  async getReactions(
    @Param('sessionId') sessionId: string,
    @Param('chatId') chatId: string,
    @Param('messageId') messageId: string,
  ) {
    return this.messageService.getMessageReactions(sessionId, chatId, messageId);
  }

  // Three path segments, so it never collides with `:chatId/history` (two) regardless of
  // declaration order — Nest/Express match on segment count first.
  @Get(':chatId/:messageId/media')
  @ApiOperation({
    summary: 'Download a message’s archived media',
    description:
      'Returns the media bytes the gateway archived when the message arrived, served as an attachment ' +
      'with an inert mimetype. Only inbound media is archived; nothing here talks to WhatsApp, so the ' +
      'session need not be connected.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiParam({ name: 'chatId', description: 'Chat ID containing the message', example: '628123456789@c.us' })
  @ApiParam({
    name: 'messageId',
    description: 'WhatsApp message ID whose media to download',
    example: '3EB0123456789ABCDEF',
  })
  @ApiResponse({ status: 200, description: 'The archived media bytes, served as an attachment.' })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description:
      'Nothing archived for this message — archiving was off when it arrived, the message carries no ' +
      'media, the media was above the archive cap, retention has since cleared it, or the message ' +
      'was sent BY this account (only inbound media is archived).',
    type: ApiErrorResponseDto,
  })
  async getChatMedia(
    @Param('sessionId') sessionId: string,
    @Param('chatId') chatId: string,
    @Param('messageId') messageId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { buffer, mimetype } = await this.messageService.getChatMedia(sessionId, chatId, messageId);
    // attachment + nosniff together: the mimetype is already reduced to an inert set, and forcing a
    // download means even a mistake there cannot render as active content on the API origin. The
    // dashboard renders chat media from the inline copy, so nothing depends on inline display here.
    res.set({
      'Content-Type': mimetype,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'attachment',
    });
    return new StreamableFile(buffer);
  }

  // ========== Delete Message ==========

  @ApiBody({
    type: DeleteMessageDto,
    examples: {
      example: {
        summary: 'Delete for everyone',
        value: { chatId: '6281234567890@c.us', messageId: 'true_6281234567890@c.us_3EB0ABC123', forEveryone: true },
      },
    },
  })
  @Post('delete')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Delete a message',
    description:
      'Deletes a message on WhatsApp. forEveryone defaults to true (revoke for all participants, subject ' +
      "to WhatsApp's revoke window); false deletes only on this account. The stored local row is flagged " +
      'as revoked either way. To wipe local history rows without touching WhatsApp, use DELETE on this route.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({
    status: 200,
    description: 'Message deleted',
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, session not active, or the message could not be deleted',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  async deleteMessage(
    @Param('sessionId') sessionId: string,
    @Body() dto: DeleteMessageDto,
  ): Promise<{ success: boolean }> {
    await this.messageService.deleteMessage(sessionId, dto);
    return { success: true };
  }

  @Delete()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Clear message history',
    description:
      'Hard-deletes the stored local rows matching the same status/direction/date/search filters ' +
      'as GET /. Unlike POST /delete this does not revoke anything on WhatsApp — it drops the local ' +
      'log rows so the history page can be flushed (e.g. all pending or failed rows).',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiQuery({
    name: 'status',
    required: false,
    description: 'Only clear rows with these delivery statuses. Repeat the parameter for multiple statuses.',
    enum: ['pending', 'sent', 'delivered', 'read', 'failed'],
    isArray: true,
    example: 'failed',
  })
  @ApiQuery({
    name: 'direction',
    required: false,
    description: 'Only clear rows with this direction.',
    enum: ['incoming', 'outgoing'],
    example: 'outgoing',
  })
  @ApiQuery({
    name: 'startDate',
    required: false,
    description: 'Only clear rows stored at or after this ISO 8601 timestamp',
    example: '2026-12-01T00:00:00.000Z',
  })
  @ApiQuery({
    name: 'endDate',
    required: false,
    description: 'Only clear rows stored at or before this ISO 8601 timestamp',
    example: '2026-12-09T23:59:59.999Z',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    description: 'Only clear rows whose chat ID, sender or body matches this free-text value',
    example: 'invoice',
  })
  @ApiQuery({
    name: 'chatId',
    required: false,
    description: 'Only clear rows for this chat ID',
    example: '628123456789@c.us',
  })
  @ApiQuery({
    name: 'from',
    required: false,
    description: 'Only clear rows sent by this sender',
    example: '628123456789@c.us',
  })
  @ApiQuery({
    name: 'id',
    required: false,
    description: 'Only clear these specific stored row ids (UUIDs). Repeat the parameter for multiple ids.',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  @ApiResponse({
    status: 200,
    description:
      "The number of rows deleted from the local history. With no filters this clears the session's whole " +
      'stored history; an unknown session id matches no rows and deletes 0.',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid status, direction, startDate or endDate filter value',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  async clearMessages(
    @Param('sessionId') sessionId: string,
    @Query('status') status?: string | string[],
    @Query('direction') direction?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('search') search?: string,
    @Query('chatId') chatId?: string,
    @Query('from') from?: string,
    @Query('id') id?: string | string[],
  ): Promise<{ deleted: number }> {
    return this.messageService.clearMessages(sessionId, {
      status: this.parseStatusFilter(status),
      direction: this.parseDirection(direction),
      startDate: this.parseDateOnly('startDate', startDate),
      endDate: this.parseDateOnly('endDate', endDate),
      search,
      chatId,
      from,
      ids: id,
    });
  }

  @ApiBody({
    type: VotePollDto,
    examples: {
      example: {
        summary: 'Vote on a poll',
        value: {
          chatId: '6281234567890@c.us',
          pollMessageId: 'true_6281234567890@c.us_3EB0ABC123',
          options: ['Nasi goreng'],
        },
      },
    },
  })
  @Post('vote-poll')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Cast a vote on a poll',
    description:
      'Votes on the poll creation message pollMessageId by selecting option TEXTS exactly as they appear ' +
      "on the poll. The selection replaces this account's current vote; an empty options array clears it.",
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({ status: 200, description: 'Vote cast' })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, session not active, or the target message is not a poll',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, description: 'Poll not found in the chat’s recent history', type: ApiErrorResponseDto })
  @ApiResponse({ status: 501, description: 'Not supported on the Baileys engine', type: ApiErrorResponseDto })
  async votePoll(@Param('sessionId') sessionId: string, @Body() dto: VotePollDto): Promise<{ success: boolean }> {
    return this.messageService.votePoll(sessionId, dto);
  }

  // ========== Pin / Unpin ==========

  @ApiBody({
    type: PinMessageDto,
    examples: {
      example: {
        summary: 'Pin for 7 days',
        value: {
          chatId: '6281234567890@c.us',
          messageId: 'true_6281234567890@c.us_3EB0ABC123',
          durationSeconds: 604800,
        },
      },
    },
  })
  @Post('pin')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Pin a message in its chat',
    description:
      'Pins the message for durationSeconds — one of 86400 (24h, default), 604800 (7d) or 2592000 (30d), ' +
      'the only windows WhatsApp recognises. The pin is WhatsApp-owned chat state and expires on its clock; ' +
      'nothing is mirrored locally.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({ status: 200, description: 'Message pinned' })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed (including a durationSeconds outside 86400 / 604800 / 2592000), or session not active',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description: 'API key role below OPERATOR, or the engine refused the pin — in a group only admins may pin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 404, description: 'Message not found in the chat', type: ApiErrorResponseDto })
  async pinMessage(@Param('sessionId') sessionId: string, @Body() dto: PinMessageDto): Promise<{ success: boolean }> {
    return this.messageService.pinMessage(sessionId, dto);
  }

  @ApiBody({
    type: UnpinMessageDto,
    examples: {
      example: {
        summary: 'Unpin a message',
        value: { chatId: '6281234567890@c.us', messageId: 'true_6281234567890@c.us_3EB0ABC123' },
      },
    },
  })
  @Post('unpin')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Remove a message’s pin',
    description:
      'Removes the pin from the message before its window expires. Like pinning, this is WhatsApp-owned state; nothing is stored locally.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({ status: 200, description: 'Message unpinned' })
  @ApiResponse({ status: 400, description: 'Validation failed, or session not active', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description: 'API key role below OPERATOR, or the engine refused the unpin — in a group only admins may unpin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 404, description: 'Message not found in the chat', type: ApiErrorResponseDto })
  async unpinMessage(
    @Param('sessionId') sessionId: string,
    @Body() dto: UnpinMessageDto,
  ): Promise<{ success: boolean }> {
    return this.messageService.unpinMessage(sessionId, dto);
  }

  @ApiBody({
    type: StarMessageDto,
    examples: {
      example: {
        summary: 'Star a message',
        value: { chatId: '6281234567890@c.us', messageId: 'true_6281234567890@c.us_3EB0ABC123', star: true },
      },
    },
  })
  @Post('star')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Star or unstar a message',
    description:
      'Stars (star=true) or unstars (star=false) the message. A star is private to this account and never ' +
      'expires; it is WhatsApp-owned state and is not mirrored locally.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({
    status: 200,
    description:
      'Instruction delivered. On whatsapp-web.js the engine silently ignores a message it will not ' +
      'star, so this does not guarantee the star is set.',
  })
  @ApiResponse({ status: 400, description: 'Validation failed, or session not active', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, description: 'Message not found in the chat', type: ApiErrorResponseDto })
  async starMessage(@Param('sessionId') sessionId: string, @Body() dto: StarMessageDto): Promise<{ success: boolean }> {
    return this.messageService.starMessage(sessionId, dto);
  }

  // ========== Edit Message ==========

  @ApiBody({
    type: EditMessageDto,
    examples: {
      example: {
        summary: 'Edit a sent message',
        value: {
          chatId: '6281234567890@c.us',
          messageId: 'true_6281234567890@c.us_3EB0ABC123',
          body: 'Revisi: rapat pukul 10.00',
        },
      },
    },
  })
  @Post('edit')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Edit the text of a message sent by this account',
    description:
      "Replaces the text of a message this account sent (subject to WhatsApp's edit window). The new body " +
      'passes the same pacing and plugin gate as a fresh send, and the stored local copy is updated to match.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiResponse({
    status: 200,
    description: 'Message edited',
    type: MessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, session not active, or the edit was blocked by a plugin',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description:
      'API key role below OPERATOR, the message was not sent by this account, or the engine refused the edit',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 404, description: 'Message not found', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 429,
    description: 'Send pacing limit reached for this session — retry later',
    type: ApiErrorResponseDto,
  })
  async edit(@Param('sessionId') sessionId: string, @Body() dto: EditMessageDto): Promise<MessageResponseDto> {
    return this.messageService.editMessage(sessionId, dto);
  }

  @Post('resend-bulk')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Re-send stored text messages in bulk',
    description:
      'Re-sends stored outgoing text messages by their local row ids. Each id produces a NEW outbound ' +
      'send (the original row is kept). Non-text or incoming rows are reported as skipped, never sent.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiBody({
    type: ResendBulkMessageDto,
    examples: {
      resend: {
        summary: 'Re-send two stored messages by row id',
        value: { ids: ['b1c2d3e4-f5a6-7890-bcde-f01234567890', 'c2d3e4f5-a6b7-8901-cdef-0123456789ab'] },
      },
    },
  })
  @ApiResponse({
    status: 201,
    description:
      'Per-message resend outcomes ({ total, sent, failed, skipped, results }). Unknown ids and non-text/incoming rows are reported per item in results (failed/skipped), never as a top-level error; an inactive session likewise fails each item individually.',
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed — ids must be 1–100 UUID v4 values',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  async resendBulk(@Param('sessionId') sessionId: string, @Body() dto: ResendBulkMessageDto) {
    return this.messageService.resendBulk(sessionId, dto.ids);
  }

  // ========== Bulk Messaging ==========

  @Post('send-bulk')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Send messages to multiple recipients (async batch processing)',
    description:
      'Each message may carry a `variables` map for template substitution: {{key}} placeholders in the content (text, caption, poll, PDF text) ' +
      'are replaced with that message\'s values — e.g. content text "Hi {{customer}}, status anda {{status}}" with variables { customer: "Budi", status: "Lunas" }. ' +
      'The legacy single-brace {key} syntax is still substituted. A placeholder whose key is missing from `variables` is sent literally ({{status}} stays {{status}}).',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiBody({
    type: SendBulkMessageDto,
    examples: {
      withVariables: {
        summary: "Personalized text per recipient ({{key}} from each message's variables)",
        value: {
          messages: [
            {
              chatId: '628123456789@c.us',
              type: 'text',
              content: { text: 'Hi {{customer}}, status anda {{status}}' },
              variables: { customer: 'Budi Santoso', status: 'Lunas' },
            },
            {
              chatId: '628987654321@c.us',
              type: 'text',
              content: { text: 'Hi {{customer}}, status anda {{status}}' },
              variables: { customer: 'Sari Dewi', status: 'Belum lunas' },
            },
          ],
        },
      },
      scheduled: {
        summary: 'Scheduled batch (future scheduleAt parks it until due)',
        value: {
          messages: [
            { chatId: '628123456789@c.us', type: 'text', content: { text: 'Reminder: payment due tomorrow' } },
          ],
          options: { scheduleAt: '2026-12-10T01:00:00.000Z', scheduleWindowMinutes: 60 },
        },
      },
    },
  })
  @ApiResponse({
    status: 202,
    description:
      'Batch created and processing started (or parked as scheduled when options.scheduleAt is in the future). Poll statusUrl / GET batch/{batchId} for progress; per-message outcomes land in the batch results, not in this response.',
    type: BulkMessageResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed; session not found (scheduled batch) or not active (immediate batch); batchId already exists for this session; too many batches in progress; invalid scheduleAt; or minDelay/maxDelay not sent as a valid pair',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 413,
    description: 'A base64 media payload exceeds the media size cap',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: 'The per-session batch queue is full — retry shortly',
    type: ApiErrorResponseDto,
  })
  async sendBulk(
    @Param('sessionId') sessionId: string,
    @Body() dto: SendBulkMessageDto,
  ): Promise<BulkMessageResponseDto> {
    const batch = await this.bulkMessageService.createBatch(sessionId, dto);
    const estimatedTime = new Date(Date.now() + batch.messages.length * (batch.options?.delayBetweenMessages || 3000));

    return {
      batchId: batch.batchId,
      status: batch.status,
      totalMessages: batch.messages.length,
      estimatedCompletionTime: estimatedTime.toISOString(),
      scheduledAt: batch.scheduleAt ? batch.scheduleAt.toISOString() : null,
      statusUrl: `/api/sessions/${sessionId}/messages/batch/${batch.batchId}`,
    };
  }

  @Get(['batch', 'bulk'])
  @ApiOperation({
    summary: 'List bulk batches for a session (filter by status, e.g. scheduled)',
    description:
      "Lists the session's bulk batches newest first as summaries (progress, schedule, timestamps) without " +
      'per-message results — fetch GET batch/{batchId} for those. An unknown session id matches no batches.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: BatchStatus,
    description: 'Only batches in this status',
    example: 'scheduled',
  })
  @ApiQuery({ name: 'limit', required: false, description: 'Max batches to return (1–200, default 50)', example: 50 })
  @ApiQuery({ name: 'offset', required: false, description: 'Batches to skip (default 0)', example: 0 })
  @ApiResponse({ status: 200, description: 'Batch summaries, newest first' })
  @ApiResponse({ status: 400, description: 'status is not a valid batch status', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  async listBatches(
    @Param('sessionId') sessionId: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    if (status !== undefined && !Object.values(BatchStatus).includes(status as BatchStatus)) {
      throw new BadRequestException(`status must be one of: ${Object.values(BatchStatus).join(', ')}`);
    }
    const batches = await this.bulkMessageService.listBatches(sessionId, {
      status: status as BatchStatus | undefined,
      limit: limit === undefined ? undefined : Number(limit),
      offset: offset === undefined ? undefined : Number(offset),
    });
    return batches.map(batch => ({
      batchId: batch.batchId,
      status: batch.status,
      totalMessages: batch.messages.length,
      progress: batch.progress,
      // Durable-queue view: recipients still to attempt and why a batch could not resume.
      remaining: batch.progress?.pending ?? 0,
      currentIndex: batch.currentIndex,
      failureReason: batch.failureReason ?? null,
      scheduledAt: batch.scheduleAt ? batch.scheduleAt.toISOString() : null,
      scheduleWindowMinutes: batch.scheduleWindowMinutes ?? 0,
      createdAt: batch.createdAt,
      startedAt: batch.startedAt,
      completedAt: batch.completedAt,
    }));
  }

  @Get('batch/:batchId')
  @ApiOperation({
    summary: 'Get batch processing status',
    description:
      "Returns the batch's status, progress counters and per-message results (each recipient's outcome " +
      'and error, once attempted), plus its schedule fields. Batches are scoped to the session: an id ' +
      'that exists under another session is a 404 here.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiParam({ name: 'batchId', description: 'Batch ID', example: 'batch_a1b2c3d4' })
  @ApiResponse({
    status: 200,
    description: 'Batch status, progress and per-message results',
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Batch not found for this session',
    type: ApiErrorResponseDto,
  })
  async getBatchStatus(@Param('sessionId') sessionId: string, @Param('batchId') batchId: string) {
    const batch = await this.bulkMessageService.getBatchStatus(sessionId, batchId);
    return {
      batchId: batch.batchId,
      status: batch.status,
      progress: batch.progress,
      // Durable-queue view: recipients still to attempt, the resume cursor, per-recipient
      // attempts inside results, and why a batch could not resume (failureReason).
      remaining: batch.progress?.pending ?? 0,
      currentIndex: batch.currentIndex,
      failureReason: batch.failureReason ?? null,
      results: batch.results,
      scheduledAt: batch.scheduleAt ? batch.scheduleAt.toISOString() : null,
      scheduleWindowMinutes: batch.scheduleWindowMinutes ?? 0,
      startedAt: batch.startedAt,
      completedAt: batch.completedAt,
    };
  }

  @Post(['batch/:batchId/cancel', 'bulk/:batchId/cancel'])
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Cancel a running batch',
    description:
      'Cancels a pending, processing or scheduled batch: messages not yet sent are dropped (counted as ' +
      'cancelled in progress) and already-sent messages stay sent. Terminal batches (completed, cancelled, ' +
      'failed) cannot be cancelled — their outcome is final.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiParam({ name: 'batchId', description: 'Batch ID', example: 'batch_a1b2c3d4' })
  @ApiResponse({
    status: 200,
    description: 'Batch cancelled',
  })
  @ApiResponse({
    status: 400,
    description: 'Batch already completed, cancelled, or failed (terminal statuses are exclusive)',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 404,
    description: 'Batch not found for this session',
    type: ApiErrorResponseDto,
  })
  async cancelBatch(@Param('sessionId') sessionId: string, @Param('batchId') batchId: string) {
    const batch = await this.bulkMessageService.cancelBatch(sessionId, batchId);
    return {
      batchId: batch.batchId,
      status: batch.status,
      progress: batch.progress,
    };
  }

  @Post(['bulk/:batchId/reschedule', 'batch/:batchId/reschedule'])
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reschedule a scheduled bulk batch to a new due time',
    description:
      'Moves a batch still in scheduled status to a new scheduleAt due time. A batch that already started ' +
      'or finished has no schedule left to move and is rejected with 409; the guard is atomic, so a batch ' +
      'the scheduler claims concurrently also answers 409.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID', example: 'my-session' })
  @ApiParam({ name: 'batchId', description: 'Batch ID', example: 'batch_a1b2c3d4' })
  @ApiBody({
    type: RescheduleBulkDto,
    examples: {
      reschedule: { summary: 'Move the batch to a new due time', value: { scheduleAt: '2026-12-07T01:00:00.000Z' } },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Batch rescheduled',
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed — scheduleAt must be a valid ISO 8601 datetime',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'API key missing/invalid, or the key is not authorized for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 403, description: 'API key role below OPERATOR', type: ApiErrorResponseDto })
  @ApiResponse({
    status: 404,
    description: 'Batch not found for this session',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 409,
    description: 'Batch is not in scheduled status',
    type: ApiErrorResponseDto,
  })
  async rescheduleBatch(
    @Param('sessionId') sessionId: string,
    @Param('batchId') batchId: string,
    @Body() dto: RescheduleBulkDto,
  ) {
    const batch = await this.bulkMessageService.rescheduleBatch(sessionId, batchId, dto.scheduleAt);
    return {
      batchId: batch.batchId,
      status: batch.status,
      scheduledAt: batch.scheduleAt ? batch.scheduleAt.toISOString() : null,
      scheduleWindowMinutes: batch.scheduleWindowMinutes ?? 0,
      progress: batch.progress,
    };
  }
}
