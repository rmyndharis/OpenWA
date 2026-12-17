import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsLatitude,
  IsLongitude,
  IsBoolean,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  MaxLength,
  IsIn,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ToStrictBoolean, ToStrictNumber } from '../../../common/utils/strict-boolean';
import { MESSAGE_TEXT_MAX_LENGTH } from './send-message.dto';

/**
 * Validated DTOs for the message action endpoints. These replaced inline
 * `@Body()` object-literal types, which erase at runtime so the global ValidationPipe had
 * no metadata to validate or whitelist against.
 */

// Field caps shared with the agent-tool input schemas (src/core/agent-tools/tools/message.tools.ts)
// so MCP and REST enforce the same limits on the equivalent operations.
export const LOCATION_TEXT_MAX_LENGTH = 1024;
export const CONTACT_NAME_MAX_LENGTH = 255;
export const CONTACT_NUMBER_MAX_LENGTH = 30;
export const REACTION_EMOJI_MAX_LENGTH = 32;

export class SendLocationDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({ description: 'Latitude (-90 to 90)', example: -6.2088 })
  @ToStrictNumber()
  @IsLatitude()
  latitude!: number;

  @ApiProperty({ description: 'Longitude (-180 to 180)', example: 106.8456 })
  @ToStrictNumber()
  @IsLongitude()
  longitude!: number;

  @ApiPropertyOptional({
    description: 'Place name shown on the location pin',
    maxLength: LOCATION_TEXT_MAX_LENGTH,
    example: 'Monas',
  })
  @IsOptional()
  @IsString()
  @MaxLength(LOCATION_TEXT_MAX_LENGTH)
  description?: string;

  @ApiPropertyOptional({
    description: 'Street address shown under the place name',
    maxLength: LOCATION_TEXT_MAX_LENGTH,
    example: 'Jl. Medan Merdeka, Jakarta Pusat',
  })
  @IsOptional()
  @IsString()
  @MaxLength(LOCATION_TEXT_MAX_LENGTH)
  address?: string;
}

export class SendContactDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({
    description: 'Display name on the contact card',
    maxLength: CONTACT_NAME_MAX_LENGTH,
    example: 'Budi Santoso',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(CONTACT_NAME_MAX_LENGTH)
  contactName!: string;

  @ApiProperty({
    description: 'Phone number on the contact card (international format recommended)',
    maxLength: CONTACT_NUMBER_MAX_LENGTH,
    example: '+628123456789',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(CONTACT_NUMBER_MAX_LENGTH)
  contactNumber!: string;
}

export class SendPollDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({ description: 'Poll question / title', maxLength: 255, example: 'Where should we meet?' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  // WhatsApp itself caps polls at 12 options and ~100 chars per option; validating here keeps the
  // failure a clean 400 instead of an engine error deep in the send path.
  @ApiProperty({
    description: 'Options to vote on (WhatsApp allows between 2 and 12)',
    type: [String],
    example: ['Park', 'Beach', 'Downtown'],
  })
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(100, { each: true })
  options!: string[];

  @ApiPropertyOptional({ description: 'Allow voters to pick several options (default single choice)', example: false })
  // Read strictly for the same reason as DeleteMessageDto.forEveryone: without it the pipe's
  // implicit conversion turns any non-empty string into `true`, and this file's own spec has always
  // asserted that a non-boolean here is rejected.
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  allowMultipleAnswers?: boolean;
}

export class SendButtonsButtonDto {
  @ApiProperty({ description: 'Button id returned in the buttonsResponseMessage when tapped', maxLength: 100, example: 'yes' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  id!: string;

  @ApiProperty({ description: 'Button label', maxLength: 25, example: 'Ya' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(25)
  text!: string;
}

export class SendButtonsDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({ description: 'Main text above the buttons', maxLength: 1024, example: 'Lanjut?' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  body!: string;

  @ApiPropertyOptional({ description: 'Small footer text under the body', maxLength: 60 })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  footer?: string;

  // Prototype cap: WhatsApp renders at most 3 classic reply buttons reliably.
  @ApiProperty({ description: 'Quick-reply buttons (1-3)', type: [SendButtonsButtonDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => SendButtonsButtonDto)
  buttons!: SendButtonsButtonDto[];
}

export class ReplyMessageDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({ description: 'WhatsApp message ID being replied to (quoted)', example: '3EB0123456789ABCDEF' })
  @IsString()
  @IsNotEmpty()
  quotedMessageId!: string;

  // Same body cap as SendTextMessageDto.text — a reply cannot exceed what a send allows.
  @ApiProperty({ description: 'Reply text', maxLength: MESSAGE_TEXT_MAX_LENGTH, example: 'Siap, terima kasih!' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(MESSAGE_TEXT_MAX_LENGTH)
  text!: string;
}

export class ForwardMessageDto {
  @ApiProperty({ description: 'Chat the message is forwarded from', example: '628123456789@c.us' })
  @IsString()
  @IsNotEmpty()
  fromChatId!: string;

  @ApiProperty({ description: 'Chat the message is forwarded to', example: '120363000000000000@g.us' })
  @IsString()
  @IsNotEmpty()
  toChatId!: string;

  @ApiProperty({ description: 'WhatsApp message ID to forward', example: '3EB0123456789ABCDEF' })
  @IsString()
  @IsNotEmpty()
  messageId!: string;
}

export class ReactMessageDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({ description: 'WhatsApp message ID', example: '3EB0123456789ABCDEF' })
  @IsString()
  @IsNotEmpty()
  messageId!: string;

  // Empty string is VALID — it removes the reaction (endpoint contract). So @IsString, not @IsNotEmpty.
  @ApiProperty({
    description: 'Emoji to react with. Send an empty string to remove the reaction.',
    maxLength: REACTION_EMOJI_MAX_LENGTH,
    example: '👍',
  })
  @IsString()
  @MaxLength(REACTION_EMOJI_MAX_LENGTH)
  emoji!: string;
}

export class DeleteMessageDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({ description: 'WhatsApp message ID', example: '3EB0123456789ABCDEF' })
  @IsString()
  @IsNotEmpty()
  messageId!: string;

  @ApiPropertyOptional({
    description:
      'Delete for everyone — revoke from all participants (default true); false deletes only on this account',
    example: true,
  })
  // The field's only purpose is to say "no, delete locally" — the default is already true
  // (message.service.ts). Under the pipe's implicit conversion a string `"false"` would become
  // boolean `true`, turning an explicit local-only delete into an irreversible retraction from the
  // recipient's device, so the value is read strictly rather than interpreted.
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  forEveryone?: boolean;
}

/**
 * The only pin windows WhatsApp recognises, in seconds. Anything else is rejected page-side by
 * whatsapp-web.js (a silent `false`) and is not representable in the Baileys pin payload, so it is
 * refused here with a 400 rather than turned into an engine-level mystery.
 */
export const PIN_DURATIONS_SECONDS = [86400, 604800, 2592000] as const;

export class PinMessageDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({ description: 'WhatsApp message ID', example: '3EB0123456789ABCDEF' })
  @IsString()
  @IsNotEmpty()
  messageId!: string;

  @ApiPropertyOptional({
    description: 'Pin duration in seconds: 86400 (24h), 604800 (7d) or 2592000 (30d). Defaults to 24h.',
    enum: PIN_DURATIONS_SECONDS,
    default: 86400,
  })
  // Strict conversion for the same reason as DeleteMessageDto.forEveryone: under the pipe's
  // implicit conversion a non-numeric string would arrive as NaN and slip past IsIn as a
  // "different" value rather than being rejected outright.
  @ToStrictNumber()
  @IsOptional()
  @IsIn(PIN_DURATIONS_SECONDS)
  durationSeconds?: number;
}

/** Cap on how many options one vote may select — WhatsApp polls hold at most 12. */
export const POLL_VOTE_MAX_OPTIONS = 12;

export class VotePollDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({ description: 'The poll creation message to vote on.', example: '3EB0123456789ABCDEF' })
  @IsString()
  @IsNotEmpty()
  pollMessageId!: string;

  @ApiProperty({
    description:
      'The option TEXTS to select, exactly as they appear on the poll. Replaces the current ' +
      'selection; an empty array clears the vote.',
    type: [String],
    maxItems: POLL_VOTE_MAX_OPTIONS,
    example: ['Puas'],
  })
  @IsArray()
  @ArrayMaxSize(POLL_VOTE_MAX_OPTIONS)
  @IsString({ each: true })
  options!: string[];
}

export class StarMessageDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({ description: 'WhatsApp message ID', example: '3EB0123456789ABCDEF' })
  @IsString()
  @IsNotEmpty()
  messageId!: string;

  @ApiProperty({ description: 'true to star, false to remove the star.', example: true })
  // Read strictly for the same reason as DeleteMessageDto.forEveryone: implicit conversion would
  // turn the string "false" into boolean true, silently inverting the caller's intent.
  @ToStrictBoolean()
  @IsBoolean()
  star!: boolean;
}

export class UnpinMessageDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({ description: 'WhatsApp message ID', example: '3EB0123456789ABCDEF' })
  @IsString()
  @IsNotEmpty()
  messageId!: string;
}

/**
 * Bulk resend: re-send stored text messages by their local row ids. Only outgoing text rows
 * with a body are actually re-sent — anything else is reported as skipped so the caller can
 * tell "not sent" apart from "send failed". Capped at 100 ids per call so one request cannot
 * turn into an unbounded send burst against the engine (anti-ban backpressure).
 */
export const RESEND_BULK_MAX_IDS = 100;

export class ResendBulkMessageDto {
  @ApiProperty({
    description: 'Stored message row ids (UUIDs) to re-send, 1–100 per call; duplicates are collapsed',
    type: [String],
    example: ['b1c2d3e4-f5a6-7890-bcde-f01234567890'],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(RESEND_BULK_MAX_IDS)
  @IsUUID('4', { each: true })
  ids!: string[];
}

export class EditMessageDto {
  @ApiProperty({
    description: 'WhatsApp chat ID (phone@c.us for individual, groupId@g.us for groups)',
    example: '628123456789@c.us',
  })
  @IsString()
  @IsNotEmpty()
  chatId!: string;

  @ApiProperty({
    description: 'WhatsApp message ID of the message to edit (must be sent by this account)',
    example: '3EB0123456789ABCDEF',
  })
  @IsString()
  @IsNotEmpty()
  messageId!: string;

  // Same body cap as SendTextMessageDto.text — an edit cannot exceed what a send allows.
  @ApiProperty({
    description: 'New text body for the message',
    maxLength: 4096,
    example: 'Harga diperbarui: Rp150.000',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  body!: string;
}
