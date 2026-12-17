import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsArray,
  IsObject,
  MaxLength,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  Matches,
} from 'class-validator';
import { Type } from 'class-transformer';

const NAME_MAX_LENGTH = 100;
const COUNTRY_CODE_PATTERN = /^\d{1,4}$/;

export class CreatePhonebookGroupDto {
  @ApiProperty({ description: 'Group name (unique per owner)', example: 'TEM', maxLength: NAME_MAX_LENGTH })
  @IsString()
  @IsNotEmpty()
  @MaxLength(NAME_MAX_LENGTH)
  name!: string;
}

export class UpdatePhonebookGroupDto {
  @ApiPropertyOptional({
    description: 'Group name (unique per owner; trimmed on save)',
    maxLength: NAME_MAX_LENGTH,
    example: 'Pelanggan VIP',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(NAME_MAX_LENGTH)
  name?: string;
}

export class PhonebookGroupResponseDto {
  @ApiProperty({ description: 'Group ID', example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890' })
  id!: string;

  @ApiProperty({ description: 'Group name', example: 'Pelanggan VIP' })
  name!: string;

  @ApiProperty({ description: 'Contacts currently in the group', example: 42 })
  contactCount!: number;

  @ApiProperty({ description: 'Creation time (ISO 8601)', example: '2026-12-09T03:00:00.000Z' })
  createdAt!: Date;

  @ApiProperty({ description: 'Last update time (ISO 8601)', example: '2026-12-09T03:00:00.000Z' })
  updatedAt!: Date;
}

export class CreatePhonebookContactDto {
  @ApiPropertyOptional({
    description: 'Contact name (fills the {{name}} variable)',
    maxLength: NAME_MAX_LENGTH,
    example: 'Budi Santoso',
  })
  @IsOptional()
  @IsString()
  @MaxLength(NAME_MAX_LENGTH)
  name?: string;

  @ApiProperty({ description: 'Phone number in any spelling; normalized server-side', example: '081234567890' })
  @IsString()
  @IsNotEmpty()
  phone!: string;

  @ApiPropertyOptional({
    description:
      'Template variables stored with the contact. When sending to this contact, each key fills the matching {{key}} placeholder in the message — ' +
      'e.g. { customer: "Budi Santoso", status: "Lunas" } fills {{customer}} and {{status}}. Positional keys var1, var2, … come from pipe/spreadsheet imports.',
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { customer: 'Budi Santoso', status: 'Lunas' },
  })
  @IsOptional()
  @IsObject()
  variables?: Record<string, string>;

  @ApiPropertyOptional({
    description: 'Group to file the contact under',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  @IsOptional()
  @IsString()
  groupId?: string;
}

export class CreatePhonebookContactsDto {
  @ApiProperty({
    description: 'Contacts to create (duplicates by phone are skipped)',
    type: [CreatePhonebookContactDto],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10000)
  @ValidateNested({ each: true })
  @Type(() => CreatePhonebookContactDto)
  contacts!: CreatePhonebookContactDto[];

  @ApiPropertyOptional({ description: 'Country code for numbers without one (default 62)', example: '62' })
  @IsOptional()
  @IsString()
  @Matches(COUNTRY_CODE_PATTERN)
  countryCode?: string;
}

export class UpdatePhonebookContactDto {
  @ApiPropertyOptional({
    description: 'Contact name (fills the {{name}} variable)',
    maxLength: NAME_MAX_LENGTH,
    example: 'Budi Santoso',
  })
  @IsOptional()
  @IsString()
  @MaxLength(NAME_MAX_LENGTH)
  name?: string;

  @ApiPropertyOptional({
    description: 'Phone number in any spelling; normalized server-side under countryCode',
    example: '081234567890',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  phone?: string;

  @ApiPropertyOptional({
    description:
      'Replacement template variables (the whole map is replaced). Keys fill {{key}} placeholders when sending to this contact.',
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { customer: 'Budi Santoso', status: 'Lunas' },
  })
  @IsOptional()
  @IsObject()
  variables?: Record<string, string>;

  @ApiPropertyOptional({
    description: 'Group id, or null to ungroup',
    nullable: true,
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  @IsOptional()
  @IsString()
  groupId?: string | null;

  @ApiPropertyOptional({ description: 'Country code for a changed phone number (default 62)', example: '62' })
  @IsOptional()
  @IsString()
  @Matches(COUNTRY_CODE_PATTERN)
  countryCode?: string;
}

export class ImportPhonebookContactsDto {
  @ApiPropertyOptional({
    description: 'Group every imported contact is filed under',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  @IsOptional()
  @IsString()
  groupId?: string;

  @ApiPropertyOptional({ description: 'Country code for numbers without one (default 62)', example: '62' })
  @IsOptional()
  @IsString()
  @Matches(COUNTRY_CODE_PATTERN)
  countryCode?: string;
}

export class PhonebookContactResponseDto {
  @ApiProperty({ description: 'Contact ID', example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890' })
  id!: string;

  @ApiProperty({ description: 'Contact name (fills the {{name}} variable)', example: 'Budi Santoso' })
  name!: string;

  @ApiProperty({ description: 'Normalized international digits', example: '6281234567890' })
  phone!: string;

  @ApiProperty({
    description: 'Stored template variables; keys fill {{key}} placeholders when sending to this contact',
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { customer: 'Budi Santoso', status: 'Lunas' },
  })
  variables!: Record<string, string>;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Group the contact is filed under; null when ungrouped',
    example: 'b1c2d3e4-f5a6-7890-bcde-f01234567890',
  })
  groupId!: string | null;

  @ApiProperty({ description: 'Creation time (ISO 8601)', example: '2026-12-09T03:00:00.000Z' })
  createdAt!: Date;

  @ApiProperty({ description: 'Last update time (ISO 8601)', example: '2026-12-09T03:00:00.000Z' })
  updatedAt!: Date;
}

export class PhonebookContactListResponseDto {
  @ApiProperty({ type: [PhonebookContactResponseDto], description: 'Contacts on this page, newest first' })
  data!: PhonebookContactResponseDto[];

  @ApiProperty({ description: 'Total contacts matching the filters, across all pages', example: 128 })
  total!: number;
}

export class PhonebookImportErrorDto {
  @ApiProperty({ description: 'The phone as supplied', example: '08abc' })
  phone!: string;

  @ApiProperty({ description: 'Why this row could not be created', example: 'Invalid phone number' })
  reason!: string;
}

export class PhonebookCreateContactsResultDto {
  @ApiProperty({ description: 'Contacts created', example: 95 })
  created!: number;

  @ApiProperty({ description: 'Duplicates (same normalized phone) skipped', example: 3 })
  skipped!: number;

  @ApiProperty({ type: [PhonebookImportErrorDto], description: 'Rows that could not be created, with the reason each' })
  errors!: PhonebookImportErrorDto[];
}

export class ParsedImportTargetDto {
  @ApiProperty({ description: 'Normalized phone number (digits, with country code)', example: '6281234567890' })
  phone!: string;

  @ApiPropertyOptional({ description: 'Contact name from the file (fills {{name}})', example: 'Budi Santoso' })
  name?: string;

  @ApiPropertyOptional({
    description: 'Template variables from the extra columns (var1, var2, … or named headers)',
    example: { var1: 'Jakarta', var2: 'Premium' },
  })
  variables?: Record<string, string>;
}

export class PhonebookParseContactsResultDto {
  @ApiProperty({
    type: [ParsedImportTargetDto],
    description: 'Send-ready targets parsed from the file (nothing saved)',
  })
  targets!: ParsedImportTargetDto[];

  @ApiProperty({ type: [PhonebookImportErrorDto], description: 'Rows that could not be parsed, with the reason each' })
  errors!: PhonebookImportErrorDto[];
}

export class ImportFromWhatsAppDto {
  @ApiProperty({ description: 'Connected session whose WhatsApp address book is imported', example: 'my-session' })
  @IsString()
  @IsNotEmpty()
  sessionId!: string;
}

export class PhonebookWhatsAppImportResultDto {
  @ApiProperty({ description: 'New phonebook contacts created', example: 87 })
  created!: number;

  @ApiProperty({
    description:
      'Candidates skipped: already in the phonebook (same normalized phone, never overwritten) or without a dialable number',
    example: 12,
  })
  skipped!: number;

  @ApiProperty({
    description: 'WhatsApp address-book contacts considered (isMyContact only); created + skipped = total',
    example: 99,
  })
  total!: number;

  @ApiProperty({
    description:
      'Name of the source session the contacts came from; created contacts carry it as their waSource variable',
    example: 'my-session',
  })
  sessionName!: string;
}
