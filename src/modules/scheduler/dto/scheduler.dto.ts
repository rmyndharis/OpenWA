import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ToStrictArray, ToStrictBoolean, ToStrictNumber, ToStrictString } from '../../../common/utils/strict-boolean';
import { CHAT_ID_MAX_LENGTH, CHAT_JID_MESSAGE, CHAT_JID_PATTERN, MESSAGE_TEXT_MAX_LENGTH } from '../../message/dto/send-message.dto';
import { IsMediaUrl } from '../../../common/media/media-url';
import type { ScheduledMessageType } from '../entities/scheduled-message.entity';
import type { AutoBroadcastMediaType, AutoBroadcastScope } from '../entities/auto-broadcast.entity';

export class CreateScheduledMessageDto {
  @ApiProperty({ description: 'Target WhatsApp chat ID', example: '919876543210@c.us' })
  @ToStrictString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(CHAT_ID_MAX_LENGTH)
  @Matches(CHAT_JID_PATTERN, { message: CHAT_JID_MESSAGE })
  chatId!: string;

  @ApiPropertyOptional({ enum: ['text', 'image', 'video', 'document'], default: 'text' })
  @IsOptional()
  @IsIn(['text', 'image', 'video', 'document'])
  messageType?: ScheduledMessageType;

  @ApiPropertyOptional({ description: 'Message body or media caption', maxLength: MESSAGE_TEXT_MAX_LENGTH })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(MESSAGE_TEXT_MAX_LENGTH)
  content?: string;

  @ApiPropertyOptional({ description: 'Media URL (http/https) for image/video/document messages' })
  @IsOptional()
  @IsMediaUrl()
  mediaUrl?: string;

  @ApiPropertyOptional({ description: 'Filename for document messages', maxLength: 255 })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(255)
  filename?: string;

  @ApiProperty({ description: 'ISO 8601 timestamp when the message should be sent' })
  @IsDateString()
  sendAt!: string;
}

export class UpdateScheduledMessageDto {
  @ApiPropertyOptional({ enum: ['text', 'image', 'video', 'document'] })
  @IsOptional()
  @IsIn(['text', 'image', 'video', 'document'])
  messageType?: ScheduledMessageType;

  @ApiPropertyOptional({ maxLength: MESSAGE_TEXT_MAX_LENGTH })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(MESSAGE_TEXT_MAX_LENGTH)
  content?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsMediaUrl()
  mediaUrl?: string | null;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(255)
  filename?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  sendAt?: string;

  @ApiPropertyOptional({ enum: ['PENDING', 'CANCELLED'] })
  @IsOptional()
  @IsIn(['PENDING', 'CANCELLED'])
  status?: 'PENDING' | 'CANCELLED';
}

export class CreateAutoBroadcastDto {
  @ApiProperty({ description: 'Campaign name', maxLength: 120 })
  @ToStrictString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ description: 'Repeat interval in minutes (min 5, max 10080)', default: 60 })
  @IsOptional()
  @ToStrictNumber()
  @IsInt()
  @Min(5)
  @Max(10_080)
  intervalMinutes?: number;

  @ApiPropertyOptional({ enum: ['ALL', 'SPECIFIC'], default: 'ALL' })
  @IsOptional()
  @IsIn(['ALL', 'SPECIFIC'])
  scope?: AutoBroadcastScope;

  @ApiPropertyOptional({ type: [String], maxItems: 500 })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  targetGroupIds?: string[];

  @ApiPropertyOptional({ enum: ['text', 'image', 'video', 'document'], default: 'text' })
  @IsOptional()
  @IsIn(['text', 'image', 'video', 'document'])
  mediaType?: AutoBroadcastMediaType;

  @ApiPropertyOptional({ description: 'Message text or media caption', maxLength: MESSAGE_TEXT_MAX_LENGTH })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(MESSAGE_TEXT_MAX_LENGTH)
  content?: string;

  @ApiPropertyOptional({ description: 'Media URL (http/https) for image/video/document' })
  @IsOptional()
  @IsMediaUrl()
  mediaUrl?: string;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(255)
  filename?: string;

  @ApiPropertyOptional({ description: 'Minimum delay between groups (ms)', default: 3000 })
  @IsOptional()
  @ToStrictNumber()
  @IsInt()
  @Min(1000)
  @Max(60_000)
  delayMinMs?: number;

  @ApiPropertyOptional({ description: 'Maximum delay between groups (ms)', default: 6000 })
  @IsOptional()
  @ToStrictNumber()
  @IsInt()
  @Min(1000)
  @Max(120_000)
  delayMaxMs?: number;
}

export class UpdateAutoBroadcastDto {
  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @ToStrictNumber()
  @IsInt()
  @Min(5)
  @Max(10_080)
  intervalMinutes?: number;

  @ApiPropertyOptional({ enum: ['ALL', 'SPECIFIC'] })
  @IsOptional()
  @IsIn(['ALL', 'SPECIFIC'])
  scope?: AutoBroadcastScope;

  @ApiPropertyOptional({ type: [String], maxItems: 500 })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  targetGroupIds?: string[];

  @ApiPropertyOptional({ enum: ['text', 'image', 'video', 'document'] })
  @IsOptional()
  @IsIn(['text', 'image', 'video', 'document'])
  mediaType?: AutoBroadcastMediaType;

  @ApiPropertyOptional({ maxLength: MESSAGE_TEXT_MAX_LENGTH })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(MESSAGE_TEXT_MAX_LENGTH)
  content?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsMediaUrl()
  mediaUrl?: string | null;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(255)
  filename?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @ToStrictNumber()
  @IsInt()
  @Min(1000)
  @Max(60_000)
  delayMinMs?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @ToStrictNumber()
  @IsInt()
  @Min(1000)
  @Max(120_000)
  delayMaxMs?: number;
}
