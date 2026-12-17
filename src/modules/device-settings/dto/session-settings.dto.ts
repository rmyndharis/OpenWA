import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { ToStrictBoolean } from '../../../common/utils/strict-boolean';
import { MESSAGE_TEXT_MAX_LENGTH } from '../../message/dto/send-message.dto';
import { SessionSettings } from '../entities/session-settings.entity';
import type { AutoreplyScope, ResponseSource } from '../entities/session-settings.entity';
import { QuickReply } from '../entities/quick-reply.entity';

export class UpdateSessionSettingsDto {
  @ApiPropertyOptional({ description: 'Mark incoming messages as read automatically', default: false, example: true })
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  autoread?: boolean;

  @ApiPropertyOptional({
    description: 'Read silently: process messages without sending read receipts (blue ticks)',
    default: false,
    example: true,
  })
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  silentRead?: boolean;

  @ApiPropertyOptional({
    description: 'Which chats autoreply answers',
    enum: ['personal', 'group', 'both'],
    default: 'both',
    example: 'both',
  })
  @IsOptional()
  @IsIn(['personal', 'group', 'both'])
  autoreplyScope?: AutoreplyScope;

  @ApiPropertyOptional({
    description:
      'Automated response source: autoreply rules, Flow triggers, or AI replies; spreadsheet is not built yet and stays silent',
    enum: ['autoreply', 'spreadsheet', 'flow', 'ai'],
    default: 'autoreply',
    example: 'autoreply',
  })
  @IsOptional()
  @IsIn(['autoreply', 'spreadsheet', 'flow', 'ai'])
  responseSource?: ResponseSource;

  @ApiPropertyOptional({
    description: 'Fire the session.authenticated webhook on connect',
    default: true,
    example: true,
  })
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  webhookOnConnect?: boolean;

  @ApiPropertyOptional({ description: 'Fire session.status webhooks on status changes', default: true, example: true })
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  webhookOnStatus?: boolean;

  @ApiPropertyOptional({
    description: 'Include media when autoreply forwards a message (off = text only)',
    default: false,
    example: false,
  })
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  forwardAttachment?: boolean;

  @ApiPropertyOptional({
    description: 'Delete each incoming message for-me after handling',
    default: false,
    example: false,
  })
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  autodelete?: boolean;

  @ApiPropertyOptional({
    description: 'Persist incoming messages to local history (off still processes autoreply/webhooks)',
    default: true,
    example: true,
  })
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  inboxEnabled?: boolean;

  @ApiPropertyOptional({
    description: 'Send defaultReplyText when no autoreply rule matches',
    default: false,
    example: true,
  })
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  defaultReplyEnabled?: boolean;

  @ApiPropertyOptional({
    description:
      'Fallback reply text; supports {{name}} and {{sender}} (legacy {name}/{sender} also works). Required when defaultReplyEnabled is true',
    maxLength: MESSAGE_TEXT_MAX_LENGTH,
    nullable: true,
    example: 'Halo {{name}}, terima kasih sudah menghubungi kami.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(MESSAGE_TEXT_MAX_LENGTH)
  defaultReplyText?: string | null;

  @ApiPropertyOptional({
    description: 'Notify ownerPhone about incoming chats that reach the autoreply stage',
    default: false,
    example: true,
  })
  @IsOptional()
  @ToStrictBoolean()
  @IsBoolean()
  ownerNotificationEnabled?: boolean;

  @ApiPropertyOptional({
    description: 'Owner phone for notifications (normalized on save). Required when ownerNotificationEnabled is true',
    example: '081234567890',
    maxLength: 32,
    nullable: true,
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  ownerPhone?: string | null;
}

export class SessionSettingsResponseDto {
  @ApiProperty({ description: 'Session these settings belong to', example: '8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a' })
  sessionId!: string;

  @ApiProperty({ description: 'Mark incoming messages as read automatically', example: false })
  autoread!: boolean;

  @ApiProperty({
    description: 'Read silently: process messages without sending read receipts (blue ticks)',
    example: false,
  })
  silentRead!: boolean;

  @ApiProperty({ description: 'Which chats autoreply answers', enum: ['personal', 'group', 'both'], example: 'both' })
  autoreplyScope!: AutoreplyScope;

  @ApiProperty({
    description: 'Automated response source (spreadsheet is not built yet and stays silent)',
    enum: ['autoreply', 'spreadsheet', 'flow', 'ai'],
    example: 'autoreply',
  })
  responseSource!: ResponseSource;

  @ApiProperty({ description: 'Fire the session.authenticated webhook on connect', example: true })
  webhookOnConnect!: boolean;

  @ApiProperty({ description: 'Fire session.status webhooks on status changes', example: true })
  webhookOnStatus!: boolean;

  @ApiProperty({ description: 'Include media when autoreply forwards a message (off = text only)', example: false })
  forwardAttachment!: boolean;

  @ApiProperty({ description: 'Delete each incoming message for-me after handling', example: false })
  autodelete!: boolean;

  @ApiProperty({
    description: 'Persist incoming messages to local history (off still processes autoreply/webhooks)',
    example: true,
  })
  inboxEnabled!: boolean;

  @ApiProperty({ description: 'Send defaultReplyText when no autoreply rule matches', example: false })
  defaultReplyEnabled!: boolean;

  @ApiProperty({
    description: 'Fallback reply text; supports {{name}} and {{sender}} (legacy {name}/{sender} also works)',
    nullable: true,
    example: 'Halo {{name}}, terima kasih sudah menghubungi kami.',
  })
  defaultReplyText!: string | null;

  @ApiProperty({ description: 'Notify ownerPhone about incoming chats that reach the autoreply stage', example: false })
  ownerNotificationEnabled!: boolean;

  @ApiProperty({
    description: 'Owner phone for notifications (normalized on save)',
    nullable: true,
    example: '6281234567890',
  })
  ownerPhone!: string | null;

  static fromEntity(settings: SessionSettings): SessionSettingsResponseDto {
    return {
      sessionId: settings.sessionId,
      autoread: settings.autoread,
      silentRead: settings.silentRead,
      autoreplyScope: settings.autoreplyScope,
      responseSource: settings.responseSource,
      webhookOnConnect: settings.webhookOnConnect,
      webhookOnStatus: settings.webhookOnStatus,
      forwardAttachment: settings.forwardAttachment,
      autodelete: settings.autodelete,
      inboxEnabled: settings.inboxEnabled,
      defaultReplyEnabled: settings.defaultReplyEnabled,
      defaultReplyText: settings.defaultReplyText,
      ownerNotificationEnabled: settings.ownerNotificationEnabled,
      ownerPhone: settings.ownerPhone,
    };
  }
}

export class CreateQuickReplyDto {
  @ApiProperty({ description: 'Display label (unique per session)', example: 'Harga', maxLength: 100 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  label!: string;

  @ApiProperty({
    description:
      'Reply body; supports {{name}}/{{sender}} (legacy {name}/{sender} also works) and chaining placeholders',
    maxLength: MESSAGE_TEXT_MAX_LENGTH,
    example: 'Halo {{name}}, berikut daftar harganya…',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(MESSAGE_TEXT_MAX_LENGTH)
  text!: string;
}

export class UpdateQuickReplyDto {
  @ApiPropertyOptional({ description: 'Display label (unique per session)', maxLength: 100, example: 'Harga' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  label?: string;

  @ApiPropertyOptional({
    description:
      'Reply body; supports {{name}}/{{sender}} (legacy {name}/{sender} also works) and chaining placeholders',
    maxLength: MESSAGE_TEXT_MAX_LENGTH,
    example: 'Halo {{name}}, berikut daftar harganya…',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(MESSAGE_TEXT_MAX_LENGTH)
  text?: string;
}

export class QuickReplyResponseDto {
  @ApiProperty({ description: 'Quick reply ID', example: '5b8f2c1a-7d3e-4a9b-9c1f-2e6d5a4c3b2a' })
  id!: string;

  @ApiProperty({ description: 'Session this quick reply belongs to', example: '8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a' })
  sessionId!: string;

  @ApiProperty({ description: 'Display label (unique per session)', example: 'Harga' })
  label!: string;

  @ApiProperty({
    description: 'Reply body; supports {{name}}/{{sender}} placeholders, expanded at send time',
    example: 'Halo {{name}}, berikut daftar harganya…',
  })
  text!: string;

  @ApiProperty({ description: 'When the quick reply was created', example: '2026-06-20T11:30:00.000Z' })
  createdAt!: Date;

  @ApiProperty({ description: 'When the quick reply was last updated', example: '2026-06-25T09:11:00.000Z' })
  updatedAt!: Date;

  static fromEntity(quickReply: QuickReply): QuickReplyResponseDto {
    return {
      id: quickReply.id,
      sessionId: quickReply.sessionId,
      label: quickReply.label,
      text: quickReply.text,
      createdAt: quickReply.createdAt,
      updatedAt: quickReply.updatedAt,
    };
  }
}
