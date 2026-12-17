import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsBoolean,
  IsArray,
  IsObject,
  IsIn,
  IsNumber,
  IsInt,
  MaxLength,
  Min,
  Max,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  Matches,
  IsISO8601,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ToStrictBoolean, ToStrictNumber } from '../../../common/utils/strict-boolean';
import { TEMPLATE_VARIABLES_DOC } from '../../../common/utils/template-render';

const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const COUNTRY_CODE_PATTERN = /^\d{1,4}$/;

export class SendTargetDto {
  @ApiProperty({ description: 'Recipient phone in any spelling; normalized server-side', example: '081234567890' })
  @IsString()
  @IsNotEmpty()
  phone!: string;

  @ApiPropertyOptional({
    description: 'Recipient name (fills the {{name}} variable)',
    maxLength: 100,
    example: 'Budi Santoso',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({
    description:
      'Template variable values for this recipient: each key fills the matching {{key}} placeholder in the message. ' +
      'Positional Fonnte parts (number|name|var1|var2) arrive as var1, var2, …; named keys such as customer/status come from spreadsheet or Phonebook columns. ' +
      TEMPLATE_VARIABLES_DOC,
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { customer: 'Budi Santoso', status: 'Lunas' },
  })
  @IsOptional()
  @IsObject()
  variables?: Record<string, string>;
}

export class SendPollDto {
  @ApiProperty({
    description: 'Poll question (Fonnte "Message"); supports {{key}} placeholders per recipient',
    maxLength: 255,
    example: 'Seberapa puas anda dengan layanan kami?',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @ApiProperty({
    description: 'Poll choices (Fonnte "Choice 1..12"); each choice supports {{key}} placeholders',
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

  @ApiPropertyOptional({ description: 'Fonnte "Select: Multiple" (default single choice)', default: false })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  multipleSelect?: boolean;
}

export class SendButtonDto {
  @ApiProperty({
    description:
      'Button id returned when the recipient taps it (buttonsResponseMessage). Optional: derived from the label when omitted.',
    maxLength: 100,
    example: 'yes',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  id?: string;

  @ApiProperty({
    description: 'Button label; supports {{key}} placeholders per recipient',
    maxLength: 25,
    example: 'Ya, lanjut',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(25)
  text!: string;
}

export class SendMessageDto {
  @ApiProperty({
    description:
      'Where the message comes from: input (inline text), template (stored text template), poll (stored or inline poll)',
    enum: ['input', 'template', 'poll'],
    example: 'input',
  })
  @IsIn(['input', 'template', 'poll'])
  source!: 'input' | 'template' | 'poll';

  @ApiPropertyOptional({
    description: `Message text (source input; caption when a file is attached). ${TEMPLATE_VARIABLES_DOC}`,
    maxLength: 4096,
    example: 'Hi {{customer}}, status anda {{status}}',
  })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  text?: string;

  @ApiPropertyOptional({
    description: 'Text template id (source template)',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  @IsOptional()
  @IsString()
  templateId?: string;

  @ApiPropertyOptional({
    description: 'Poll template id (source poll)',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  @IsOptional()
  @IsString()
  pollTemplateId?: string;

  @ApiPropertyOptional({ description: 'Inline poll (source poll, instead of pollTemplateId)', type: SendPollDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => SendPollDto)
  poll?: SendPollDto;

  @ApiPropertyOptional({
    description:
      'Quick-reply buttons (1-3, Baileys engine only) attached to the input text; the text becomes the buttons body. ' +
      'Cannot be combined with a file, template, or poll. Labels support {{key}} placeholders per recipient.',
    type: [SendButtonDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => SendButtonDto)
  buttons?: SendButtonDto[];

  @ApiPropertyOptional({
    description: 'Small footer text under the buttons body (only with buttons); supports {{key}} placeholders',
    maxLength: 60,
  })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  footer?: string;
}

export class SendFileDto {
  @ApiProperty({
    description: 'File origin: an uploaded file (base64), a URL, or a PDF generated from text (Fonnte ImakePDF)',
    enum: ['upload', 'url', 'pdf'],
    example: 'upload',
  })
  @IsIn(['upload', 'url', 'pdf'])
  source!: 'upload' | 'url' | 'pdf';

  @ApiPropertyOptional({
    description:
      'Base64-encoded file data (source upload; a data: URI prefix is accepted and stripped). ' +
      'Media type is picked from mimetype. Capped by MEDIA_DOWNLOAD_MAX_BYTES (413 above it) ' +
      'and by the request body limit.',
  })
  @IsOptional()
  @IsString()
  base64?: string;

  @ApiPropertyOptional({
    description: 'MIME type of the uploaded file (required for source upload)',
    example: 'image/jpeg',
    maxLength: 255,
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  mimetype?: string;

  @ApiPropertyOptional({
    description: 'Media/document URL (source url); type is picked by extension',
    example: 'https://example.com/report.pdf',
  })
  @IsOptional()
  @IsString()
  url?: string;

  @ApiPropertyOptional({
    description:
      'Text rendered into the PDF (source pdf; defaults to the message text). Supports template variables such as {{name}} per recipient.',
    maxLength: 20000,
    example: 'Invoice for {{customer}} — status: {{status}}',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  pdfText?: string;

  @ApiPropertyOptional({ description: 'Filename for documents/PDFs', maxLength: 255, example: 'invoice.pdf' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  filename?: string;
}

export class SendScheduleDto {
  @ApiProperty({ description: 'ISO 8601 datetime the send starts', example: '2026-12-06T01:00:00.000Z' })
  @IsISO8601()
  at!: string;

  @ApiPropertyOptional({
    description: 'Fonnte "Type Schedule: Split" window in minutes (0–10080): sends are spread across [at, at + window]',
    minimum: 0,
    maximum: 10080,
    example: 60,
  })
  @IsOptional()
  @ToStrictNumber()
  @IsNumber()
  @Min(0)
  @Max(10080)
  windowMinutes?: number;
}

export class RecurringSpecDto {
  @ApiProperty({
    description: 'Recurring schedule name (unique per owner)',
    maxLength: 100,
    example: 'Pengingat tagihan bulanan',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @ApiProperty({ description: 'Repeat period', enum: ['daily', 'weekly', 'monthly', 'annually'], example: 'monthly' })
  @IsIn(['daily', 'weekly', 'monthly', 'annually'])
  period!: 'daily' | 'weekly' | 'monthly' | 'annually';

  @ApiPropertyOptional({
    description: 'Weekly: weekdays 0 (Sunday) – 6 (Saturday)',
    type: [Number],
    example: [1, 3],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  daysOfWeek?: number[];

  @ApiPropertyOptional({
    description: 'Monthly: day of month 1–31 (clamped to month length)',
    minimum: 1,
    maximum: 31,
    example: 1,
  })
  @IsOptional()
  @ToStrictNumber()
  @IsInt()
  @Min(1)
  @Max(31)
  dayOfMonth?: number;

  @ApiProperty({ description: 'Local time of day HH:mm', example: '09:00' })
  @IsString()
  @Matches(TIME_OF_DAY_PATTERN)
  timeOfDay!: string;

  @ApiPropertyOptional({ description: 'IANA timezone (default Asia/Jakarta)', example: 'Asia/Jakarta' })
  @IsOptional()
  @IsString()
  timezone?: string;

  @ApiPropertyOptional({ description: 'First eligible date YYYY-MM-DD (annually anchor)', example: '2026-12-10' })
  @IsOptional()
  @IsString()
  @Matches(DATE_PATTERN)
  fromDate?: string;

  @ApiPropertyOptional({ description: 'Last eligible date YYYY-MM-DD', example: '2027-12-10' })
  @IsOptional()
  @IsString()
  @Matches(DATE_PATTERN)
  toDate?: string;
}

export class SendFollowUpDto {
  @ApiProperty({
    description: 'Hours after the send (its scheduledAt when scheduled) when the follow-up goes out',
    minimum: 0.01,
    maximum: 8760,
    example: 24,
  })
  @ToStrictNumber()
  @IsNumber()
  @Min(0.01)
  @Max(8760)
  delayHours!: number;

  @ApiProperty({
    description:
      'Follow-up message text. Supports template variables ({{key}}) per recipient, same values as the main send.',
    maxLength: 4096,
    example: 'Hi {{customer}}, status anda masih {{status}} — ada yang bisa kami bantu?',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  message!: string;
}

export class WaGroupTargetDto {
  @ApiProperty({ description: 'Session whose WhatsApp group supplies the participants', example: 'my-session' })
  @IsString()
  @IsNotEmpty()
  sessionId!: string;

  @ApiProperty({ description: 'WhatsApp group id (e.g. 120363000000000000@g.us)', example: '120363000000000000@g.us' })
  @IsString()
  @IsNotEmpty()
  groupId!: string;
}

export class WaContactsTargetDto {
  @ApiProperty({ description: 'Session whose WhatsApp contacts supply the recipients', example: 'my-session' })
  @IsString()
  @IsNotEmpty()
  sessionId!: string;

  @ApiProperty({
    description: 'WhatsApp contact ids from that session (e.g. 6281234567890@c.us), 1–10000',
    type: [String],
    example: ['628123456789@c.us'],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10000)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  contactIds!: string[];
}

export class UnifiedSendDto {
  @ApiProperty({
    description: 'Sending sessions (devices), 1–20; recipients are distributed across them',
    type: [String],
    example: ['my-session'],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsString({ each: true })
  sessionIds!: string[];

  @ApiPropertyOptional({
    description:
      'Per-session send weights for distribution (default 1 each); a weight of 2 sends that session roughly twice the share',
    type: 'object',
    additionalProperties: { type: 'number' },
    example: { 'my-session': 2, 'backup-session': 1 },
  })
  @IsOptional()
  @IsObject()
  sessionWeights?: Record<string, number>;

  @ApiProperty({
    description:
      "Where recipients come from: input (explicit targets), contacts (Phonebook contact ids), group (a Phonebook group), waGroup (a WhatsApp group's participants), waContacts (a session's WhatsApp contacts), spreadsheet (a public sheet/CSV URL)",
    enum: ['input', 'contacts', 'group', 'waGroup', 'waContacts', 'spreadsheet'],
    example: 'input',
  })
  @IsIn(['input', 'contacts', 'group', 'waGroup', 'waContacts', 'spreadsheet'])
  targetSource!: 'input' | 'contacts' | 'group' | 'waGroup' | 'waContacts' | 'spreadsheet';

  @ApiPropertyOptional({
    description: 'Explicit recipients (targetSource input); each target may carry its own `variables` map',
    type: [SendTargetDto],
    example: [
      { phone: '081234567890', name: 'Budi Santoso', variables: { customer: 'Budi Santoso', status: 'Lunas' } },
    ],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SendTargetDto)
  targets?: SendTargetDto[];

  @ApiPropertyOptional({
    description:
      'Phonebook contact ids (targetSource contacts); each contact supplies {{name}} plus its stored variables (e.g. {{customer}}, {{status}})',
    type: [String],
    example: ['b1c2d3e4-f5a6-7890-bcde-f01234567890'],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  contactIds?: string[];

  @ApiPropertyOptional({
    description: 'Phonebook group id (targetSource group); members supply {{name}} plus their stored variables',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  @IsOptional()
  @IsString()
  groupId?: string;

  @ApiPropertyOptional({ description: 'WhatsApp group participants (targetSource waGroup)', type: WaGroupTargetDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => WaGroupTargetDto)
  waGroup?: WaGroupTargetDto;

  @ApiPropertyOptional({
    description: 'WhatsApp address-book contacts of a session (targetSource waContacts)',
    type: WaContactsTargetDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => WaContactsTargetDto)
  waContacts?: WaContactsTargetDto;

  @ApiPropertyOptional({
    description:
      'Public Google Sheets URL or direct https CSV URL (targetSource spreadsheet). ' +
      'Columns: `name` and `phone` identify the recipient; every extra header becomes a named template variable — ' +
      'a `customer` column fills {{customer}}, a `status` column fills {{status}}. Headerless pipe rows (number|name|var1|var2) fill {{name}}, {{var1}}, {{var2}} positionally.',
    example: 'https://docs.google.com/spreadsheets/d/1AbC2dEf3GhI4jKlMnOpQrStUvWxYz/edit',
  })
  @IsOptional()
  @IsString()
  spreadsheetUrl?: string;

  @ApiPropertyOptional({ description: 'Country code for numbers without one (default 62)', example: '62' })
  @IsOptional()
  @IsString()
  @Matches(COUNTRY_CODE_PATTERN)
  countryCode?: string;

  @ApiProperty({ description: 'The message to send', type: SendMessageDto })
  @ValidateNested()
  @Type(() => SendMessageDto)
  message!: SendMessageDto;

  @ApiPropertyOptional({ description: 'Optional attachment (URL media/document or generated PDF)', type: SendFileDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => SendFileDto)
  file?: SendFileDto;

  @ApiPropertyOptional({
    description: 'Max recipients after target resolution (Fonnte Limitation)',
    minimum: 1,
    example: 500,
  })
  @IsOptional()
  @ToStrictNumber()
  @IsInt()
  @Min(1)
  limitation?: number;

  @ApiPropertyOptional({
    description:
      'Delay between messages in ms (Fonnte Delay; default 10000, values below the 10000 anti-ban floor are raised to it)',
    minimum: 1000,
    maximum: 600000,
    example: 10000,
  })
  @IsOptional()
  @ToStrictNumber()
  @IsNumber()
  @Min(1000)
  @Max(600000)
  delayMs?: number;

  @ApiPropertyOptional({
    description: 'Upper bound of the random delay (Fonnte "Delay To"); must be ≥ delayMs',
    minimum: 1000,
    maximum: 600000,
    example: 20000,
  })
  @IsOptional()
  @ToStrictNumber()
  @IsNumber()
  @Min(1000)
  @Max(600000)
  delayToMs?: number;

  @ApiPropertyOptional({
    description: 'Fonnte "Typing": typing indicator before each send. ALWAYS on (anti-ban) — false is ignored',
    default: true,
    example: true,
  })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  simulateTyping?: boolean;

  @ApiPropertyOptional({ description: 'Schedule the send (Fonnte schedule + split)', type: SendScheduleDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => SendScheduleDto)
  schedule?: SendScheduleDto;

  @ApiPropertyOptional({
    description: 'Make this a recurring send instead of sending now (creates a recurring schedule)',
    type: RecurringSpecDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => RecurringSpecDto)
  recurring?: RecurringSpecDto;

  @ApiPropertyOptional({
    description:
      'Fonnte Follow Up: after this send, send one more message to the same recipients after a delay ' +
      '(anchored to schedule.at when scheduled). One follow-up per session batch.',
    type: SendFollowUpDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => SendFollowUpDto)
  followUp?: SendFollowUpDto;
}

export class CreateRecurringScheduleDto extends RecurringSpecDto {
  @ApiProperty({
    description: 'The unified-send body replayed on every run (without recurring/schedule)',
    type: UnifiedSendDto,
  })
  @ValidateNested()
  @Type(() => UnifiedSendDto)
  payload!: UnifiedSendDto;
}

export class UpdateRecurringScheduleDto {
  @ApiPropertyOptional({ description: 'Schedule name', maxLength: 100, example: 'Pengingat tagihan' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({
    description: 'Enable or disable the schedule (re-enabling recomputes nextRunAt)',
    example: false,
  })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class UnifiedSendBatchDto {
  @ApiProperty({ description: 'Session this batch sends from', example: 'my-session' })
  sessionId!: string;

  @ApiProperty({ description: 'Bulk batch ID on that session', example: 'batch_a1b2c3d4' })
  batchId!: string;

  @ApiProperty({ description: 'Batch status at creation (processing or scheduled)', example: 'processing' })
  status!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'When the batch becomes due (ISO 8601); null when sending immediately',
    example: '2026-12-10T01:00:00.000Z',
  })
  scheduledAt!: string | null;

  @ApiProperty({ description: 'Recipients assigned to this session', example: 120 })
  targetCount!: number;
}

export class UnifiedSendResponseDto {
  @ApiPropertyOptional({
    type: [UnifiedSendBatchDto],
    description: 'One batch per sending session (absent when a recurring schedule was created instead)',
  })
  batches?: UnifiedSendBatchDto[];

  @ApiPropertyOptional({
    description: 'Set when a recurring schedule was created instead of sending now',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  recurringScheduleId?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Next recurring run (ISO 8601)',
    example: '2027-01-01T02:00:00.000Z',
  })
  nextRunAt?: string | null;

  @ApiPropertyOptional({
    type: [String],
    description: 'Follow-up ids created from the followUp attachment (one per session batch)',
    example: ['b1c2d3e4-f5a6-7890-bcde-f01234567890'],
  })
  followUpIds?: string[];

  @ApiProperty({ description: 'Recipients resolved (after limitation)', example: 120 })
  totalTargets!: number;
}

export class RecurringScheduleResponseDto {
  @ApiProperty({ description: 'Schedule ID', example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890' })
  id!: string;

  @ApiProperty({ description: 'Schedule name (unique per owner)', example: 'Pengingat tagihan bulanan' })
  name!: string;

  @ApiProperty({ description: 'Repeat period', enum: ['daily', 'weekly', 'monthly', 'annually'], example: 'monthly' })
  period!: string;

  @ApiPropertyOptional({
    type: [Number],
    nullable: true,
    description: 'Weekly: weekdays 0 (Sunday) – 6 (Saturday); null for other periods',
    example: [1, 3],
  })
  daysOfWeek!: number[] | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description: 'Monthly: day of month 1–31 (clamped to month length); null for other periods',
    example: 1,
  })
  dayOfMonth!: number | null;

  @ApiProperty({ description: 'Local time of day HH:mm', example: '09:00' })
  timeOfDay!: string;

  @ApiProperty({ description: 'IANA timezone the timeOfDay is read in', example: 'Asia/Jakarta' })
  timezone!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'First eligible date YYYY-MM-DD; null = no lower bound',
    example: '2026-12-10',
  })
  fromDate!: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Last eligible date YYYY-MM-DD; null = no upper bound',
    example: '2027-12-10',
  })
  toDate!: string | null;

  @ApiPropertyOptional({ description: 'The replayed unified-send payload (detail view only)' })
  payload?: Record<string, unknown>;

  @ApiProperty({ description: 'Whether the schedule runs automatically', example: true })
  enabled!: boolean;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Next automatic run (ISO 8601); null when disabled or exhausted',
    example: '2027-01-01T02:00:00.000Z',
  })
  nextRunAt!: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Last run, scheduled or manual (ISO 8601); null when never run',
    example: '2026-12-01T02:00:00.000Z',
  })
  lastRunAt!: string | null;

  @ApiProperty({ type: [String], description: 'Bulk batch ids created by the last run', example: ['batch_a1b2c3d4'] })
  lastBatchIds!: string[];

  @ApiProperty({ description: 'Creation time (ISO 8601)', example: '2026-12-09T03:00:00.000Z' })
  createdAt!: Date;

  @ApiProperty({ description: 'Last update time (ISO 8601)', example: '2026-12-09T03:00:00.000Z' })
  updatedAt!: Date;
}

export class RunRecurringScheduleResponseDto {
  @ApiProperty({
    type: [String],
    description: 'Bulk batch ids created by this run (one per payload session)',
    example: ['batch_a1b2c3d4'],
  })
  batchIds!: string[];
}
