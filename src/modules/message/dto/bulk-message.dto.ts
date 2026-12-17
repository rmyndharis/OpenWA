import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsIn,
  IsArray,
  IsObject,
  IsOptional,
  IsNumber,
  IsBoolean,
  ValidateNested,
  MaxLength,
  Min,
  Max,
  IsISO8601,
  ArrayMinSize,
  ArrayMaxSize,
  IsNotEmpty,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ToStrictBoolean, ToStrictNumber } from '../../../common/utils/strict-boolean';
import { TEMPLATE_VARIABLES_DOC } from '../../../common/utils/template-render';

class BulkMediaDto {
  @ApiPropertyOptional({
    description: 'Media URL (http/https, server-fetched and SSRF-guarded)',
    example: 'https://example.com/image.jpg',
  })
  @IsOptional()
  @IsString()
  url?: string;

  @ApiPropertyOptional({
    description: 'Base64-encoded media data. When both url and base64 are given, base64 wins.',
    example: '/9j/4AAQSkZJRgABAQAAAQABAAD...',
  })
  @IsOptional()
  @IsString()
  base64?: string;

  @ApiPropertyOptional({ description: 'Media MIME type (required when using base64)', example: 'image/jpeg' })
  @IsOptional()
  @IsString()
  mimetype?: string;

  @ApiPropertyOptional({ description: 'Filename (documents only)', example: 'report.pdf' })
  @IsOptional()
  @IsString()
  filename?: string;

  @ApiPropertyOptional({
    description: 'Audio only: send as a WhatsApp voice note (PTT); provide Ogg/Opus bytes for reliable playback',
    example: true,
  })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  ptt?: boolean;
}

class BulkPollDto {
  @ApiProperty({
    description:
      'Poll question (Fonnte "Message"). Supports template variables ({{key}}) from the message `variables` map.',
    maxLength: 255,
    example: 'Seberapa puas anda dengan layanan kami?',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @ApiProperty({
    description: 'Poll choices (Fonnte "Choice 1..12"). Each choice supports template variables ({{key}}).',
    type: [String],
    minItems: 2,
    maxItems: 12,
    example: ['Sangat puas', 'Puas', 'Kurang puas'],
  })
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(100, { each: true })
  choices!: string[];

  @ApiPropertyOptional({
    description: 'Fonnte "Select: Multiple" (default single choice)',
    default: false,
    example: false,
  })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  multipleSelect?: boolean;
}

class BulkButtonDto {
  @ApiProperty({ description: 'Button id returned when tapped', maxLength: 100, example: 'yes' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  id!: string;

  @ApiProperty({
    description: 'Button label. Supports template variables ({{key}}) from the message `variables` map.',
    maxLength: 25,
    example: 'Ya, lanjut',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(25)
  text!: string;
}

class BulkButtonsDto {
  @ApiProperty({
    description: 'Main text above the buttons. Supports template variables ({{key}}).',
    maxLength: 1024,
    example: 'Halo {{name}}, lanjut?',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  body!: string;

  @ApiPropertyOptional({ description: 'Small footer text. Supports template variables ({{key}}).', maxLength: 60 })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  footer?: string;

  @ApiProperty({ description: 'Quick-reply buttons (1-3, Baileys engine only)', type: [BulkButtonDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => BulkButtonDto)
  buttons!: BulkButtonDto[];
}

class BulkPdfDto {
  @ApiProperty({
    description:
      'Text rendered into a generated PDF document (Fonnte ImakePDF). Supports template variables such as {{name}} (see the per-message `variables` map).',
    maxLength: 20000,
    example: 'Invoice for {{customer}} — status: {{status}}',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20000)
  text!: string;

  @ApiPropertyOptional({ description: 'PDF filename (default document.pdf)', maxLength: 255, example: 'invoice.pdf' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  filename?: string;
}

class BulkMessageContentDto {
  @ApiPropertyOptional({
    description: `Text content for text messages. ${TEMPLATE_VARIABLES_DOC}`,
    maxLength: 4096,
    example: 'Hi {{customer}}, status anda {{status}}',
  })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  text?: string;

  // Typed nested DTOs (not bare object literals) so the global ValidationPipe's whitelist /
  // forbidNonWhitelisted actually reaches their fields — otherwise unknown props inside a media
  // object pass straight through and are persisted verbatim.
  @ApiPropertyOptional({ description: 'Image media (type image): url or base64+mimetype', type: BulkMediaDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkMediaDto)
  image?: BulkMediaDto;

  @ApiPropertyOptional({ description: 'Video media (type video): url or base64+mimetype', type: BulkMediaDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkMediaDto)
  video?: BulkMediaDto;

  @ApiPropertyOptional({ description: 'Audio media (type audio): url or base64+mimetype', type: BulkMediaDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkMediaDto)
  audio?: BulkMediaDto;

  @ApiPropertyOptional({ description: 'Document media (type document): url or base64+mimetype', type: BulkMediaDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkMediaDto)
  document?: BulkMediaDto;

  @ApiPropertyOptional({
    description: 'Caption for media messages. Supports template variables ({{key}}) from the message `variables` map.',
    maxLength: 1024,
    example: 'Hi {{customer}}, invoice anda terlampir',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  caption?: string;

  @ApiPropertyOptional({ description: 'Poll content (type poll)', type: BulkPollDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkPollDto)
  poll?: BulkPollDto;

  @ApiPropertyOptional({ description: 'Buttons content (type buttons, Baileys engine only)', type: BulkButtonsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkButtonsDto)
  buttons?: BulkButtonsDto;

  @ApiPropertyOptional({
    description: 'Generate a PDF from text and send it as the document (type document, Fonnte ImakePDF)',
    type: BulkPdfDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkPdfDto)
  pdf?: BulkPdfDto;
}

class BulkMessageItemDto {
  @ApiProperty({ description: 'Recipient chat ID', example: '628123456789@c.us' })
  @IsString()
  chatId!: string;

  @ApiProperty({
    description: 'Message type — selects which content field is sent',
    enum: ['text', 'image', 'video', 'audio', 'document', 'poll', 'buttons'],
    example: 'text',
  })
  @IsIn(['text', 'image', 'video', 'audio', 'document', 'poll', 'buttons'])
  type!: 'text' | 'image' | 'video' | 'audio' | 'document' | 'poll' | 'buttons';

  @ApiProperty({
    description:
      "Message content based on type. Template variables ({{key}}) in any text field — text, caption, poll question/choices, PDF text — are substituted from this message's `variables` map.",
  })
  @ValidateNested()
  @Type(() => BulkMessageContentDto)
  content!: BulkMessageContentDto;

  @ApiPropertyOptional({
    description:
      'Per-recipient template variable values for this message. Keys fill the matching {{key}} placeholders in the content; a placeholder without a key here is sent literally. ' +
      TEMPLATE_VARIABLES_DOC,
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { customer: 'Budi Santoso', status: 'Lunas' },
  })
  @IsOptional()
  @IsObject()
  variables?: Record<string, string>;
}

class BulkMessageOptionsDto {
  @ApiPropertyOptional({
    description: 'Delay between messages in ms (min: 1000, max: 60000, default: 3000)',
    default: 3000,
    example: 3000,
  })
  @IsOptional()
  @IsNumber()
  @Min(1000)
  @Max(60000)
  delayBetweenMessages?: number;

  @ApiPropertyOptional({ description: 'Add random 0-2s to delay', default: true, example: true })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  randomizeDelay?: boolean;

  @ApiPropertyOptional({
    description: 'Stop batch on first error (default: continue with the remaining messages)',
    default: false,
    example: false,
  })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  stopOnError?: boolean;

  @ApiPropertyOptional({
    description:
      'Lower bound of the random inter-message delay (ms). Must be sent together with maxDelay; when both are set, delayBetweenMessages and randomizeDelay are ignored.',
    minimum: 1000,
    maximum: 120000,
    example: 30000,
  })
  @IsOptional()
  @IsNumber()
  @Min(1000)
  @Max(120000)
  minDelay?: number;

  @ApiPropertyOptional({
    description:
      'Upper bound of the random inter-message delay (ms). Must be sent together with minDelay and be >= minDelay.',
    minimum: 1000,
    maximum: 120000,
    example: 50000,
  })
  @IsOptional()
  @IsNumber()
  @Min(1000)
  @Max(120000)
  maxDelay?: number;

  @ApiPropertyOptional({
    description:
      'Gap (ms) before this batch starts when it must wait behind another batch on the same session. Omitted = server default (env).',
    minimum: 0,
    maximum: 600000,
    example: 120000,
  })
  @IsOptional()
  @ToStrictNumber()
  @IsNumber()
  @Min(0)
  @Max(600000)
  batchGapMs?: number;

  @ApiPropertyOptional({
    description:
      'ISO 8601 datetime when the batch should start (Fonnte schedule). A future value parks the batch as "scheduled" until due; a past/omitted value sends immediately.',
    example: '2026-12-06T01:00:00.000Z',
  })
  @IsOptional()
  @IsISO8601()
  scheduleAt?: string;

  @ApiPropertyOptional({
    description:
      'Fonnte "Type Schedule: Split" window in minutes (0–10080). Sends are spread across [scheduleAt, scheduleAt + window].',
    minimum: 0,
    maximum: 10080,
    example: 60,
  })
  @IsOptional()
  @ToStrictNumber()
  @IsNumber()
  @Min(0)
  @Max(10080)
  scheduleWindowMinutes?: number;

  @ApiPropertyOptional({
    description: 'Fonnte "Typing": typing indicator before each send. ALWAYS on (anti-ban) — false is ignored',
    default: true,
    example: true,
  })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  simulateTyping?: boolean;
}

export class SendBulkMessageDto {
  @ApiPropertyOptional({
    description: 'Custom batch ID, unique per session (auto-generated as batch_<random> if not provided)',
    example: 'promo-desember-2026',
  })
  @IsOptional()
  @IsString()
  batchId?: string;

  @ApiProperty({
    description:
      'Array of messages (no per-request cap; exact duplicate entries are collapsed — first occurrence wins)',
    type: [BulkMessageItemDto],
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BulkMessageItemDto)
  messages!: BulkMessageItemDto[];

  @ApiPropertyOptional({
    description: 'Batch processing options (delays, scheduling, typing simulation)',
    type: BulkMessageOptionsDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkMessageOptionsDto)
  options?: BulkMessageOptionsDto;
}

export class BulkMessageResponseDto {
  @ApiProperty({ description: 'Batch ID (the custom batchId when one was supplied)', example: 'batch_a1b2c3d4' })
  batchId!: string;

  @ApiProperty({
    description: 'Batch status at creation: processing (immediate) or scheduled (future scheduleAt)',
    example: 'processing',
  })
  status!: string;

  @ApiProperty({ description: 'Messages accepted into the batch, after exact duplicates were collapsed', example: 2 })
  totalMessages!: number;

  @ApiPropertyOptional({
    description: 'Rough estimate of when the batch finishes (ISO 8601)',
    example: '2026-12-09T03:05:00.000Z',
  })
  estimatedCompletionTime?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'When a scheduled batch becomes due (ISO 8601); null for immediate batches',
    example: '2026-12-10T01:00:00.000Z',
  })
  scheduledAt?: string | null;

  @ApiProperty({
    description: 'Relative URL to poll for batch status and per-message results',
    example: '/api/sessions/my-session/messages/batch/batch_a1b2c3d4',
  })
  statusUrl!: string;
}

export class RescheduleBulkDto {
  @ApiProperty({
    description: 'New ISO 8601 datetime for the scheduled batch',
    example: '2026-12-07T01:00:00.000Z',
  })
  @IsISO8601()
  scheduleAt!: string;
}
