import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { BadRequestException } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Validate,
  ValidateNested,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { ToStrictArray, ToStrictString } from '../../../common/utils/strict-boolean';
import { CHAT_ID_MAX_LENGTH, CHAT_JID_MESSAGE, CHAT_JID_PATTERN, MESSAGE_TEXT_MAX_LENGTH } from './send-message.dto';
import { parseWaId } from '../../../engine/identity/wa-id';
import type { InteractiveButton } from '../../../engine/interfaces/whatsapp-engine.interface';

const BUTTON_TYPES = ['quick_reply', 'cta_copy', 'cta_url'] as const;
const MAX_BUTTONS = 3;
const LABEL_MAX = 20;
const ID_MAX = 128;
const CODE_MAX = 64;
const URL_MAX = 2048;

export class InteractiveButtonDto {
  @ApiProperty({ enum: BUTTON_TYPES, example: 'quick_reply' })
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
  @IsIn(BUTTON_TYPES)
  type!: (typeof BUTTON_TYPES)[number];

  @ApiProperty({ example: 'Confirm', maxLength: LABEL_MAX })
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
  @IsString()
  @IsNotEmpty()
  @MaxLength(LABEL_MAX)
  text!: string;

  @ApiPropertyOptional({
    description: 'Required only for quick_reply; unique in the message.',
    example: 'confirmed',
    maxLength: ID_MAX,
  })
  @IsOptional()
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
  @IsString()
  @MaxLength(ID_MAX)
  id?: string;

  @ApiPropertyOptional({
    description: 'Required only for cta_copy. Include it in the text as a fallback.',
    example: 'DEMO123',
    maxLength: CODE_MAX,
  })
  @IsOptional()
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
  @IsString()
  @MaxLength(CODE_MAX)
  code?: string;

  @ApiPropertyOptional({
    description: 'Required only for cta_url. HTTPS URL, never fetched by OpenWA.',
    example: 'https://example.com/appointment',
    maxLength: URL_MAX,
  })
  @IsOptional()
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
  @IsString()
  @MaxLength(URL_MAX)
  url?: string;
}

function nonBlank(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    Array.from(value).length <= max &&
    !Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  );
}

/** Validate again after a message:sending hook may have rewritten the DTO. No arbitrary native-flow inputs. */
export function normalizeInteractiveButtons(chatId: string, text: string, input: unknown): InteractiveButton[] {
  const fail = () =>
    new BadRequestException(
      'Invalid interactive message: use 1–3 valid buttons; unique quick replies, at most one copy code present in the text, HTTPS URLs, and no mixing quick replies with URL buttons.',
    );
  if (
    typeof chatId !== 'string' ||
    !CHAT_JID_PATTERN.test(chatId) ||
    !['user', 'lid'].includes(parseWaId(chatId).kind)
  ) {
    throw new BadRequestException('Interactive messages are supported only in individual chats.');
  }
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    text.includes('\u0000') ||
    Array.from(text).length > MESSAGE_TEXT_MAX_LENGTH ||
    !Array.isArray(input) ||
    input.length < 1 ||
    input.length > MAX_BUTTONS
  )
    throw fail();
  const ids = new Set<string>();
  let copy = 0;
  let urls = 0;
  const buttons: InteractiveButton[] = [];
  for (const button of input as unknown[]) {
    if (!button || typeof button !== 'object' || Array.isArray(button)) throw fail();
    const { type, text: label, id, code, url } = button as Record<string, unknown>;
    if (!nonBlank(label, LABEL_MAX)) throw fail();
    if (Object.keys(button).some(key => !['type', 'text', 'id', 'code', 'url'].includes(key))) throw fail();
    if (type === 'quick_reply') {
      if (!nonBlank(id, ID_MAX) || ids.has(id) || code != null || url != null) throw fail();
      ids.add(id);
      buttons.push({ type, text: label, id });
    } else if (type === 'cta_copy') {
      if (!nonBlank(code, CODE_MAX) || !text.includes(code) || id != null || url != null || ++copy > 1) throw fail();
      buttons.push({ type, text: label, code });
    } else if (type === 'cta_url') {
      if (id != null || code != null || !nonBlank(url, URL_MAX) || !/^https:\/\//i.test(url) || /\s/.test(url))
        throw fail();
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) throw fail();
      } catch {
        throw fail();
      }
      urls++;
      buttons.push({ type, text: label, url });
    } else throw fail();
  }
  if (ids.size && urls) throw fail();
  return buttons;
}

@ValidatorConstraint({ name: 'interactiveButtons', async: false })
class InteractiveButtonsConstraint implements ValidatorConstraintInterface {
  validate(value: unknown, args: import('class-validator').ValidationArguments): boolean {
    const dto = args.object as SendInteractiveMessageDto;
    try {
      normalizeInteractiveButtons(dto.chatId, dto.text, value);
      return true;
    } catch {
      return false;
    }
  }
  defaultMessage(): string {
    return 'Interactive buttons must have the matching fields, unique reply IDs, HTTPS links, and at most one copy code present in the message text. Quick replies and links cannot be mixed.';
  }
}

export class SendInteractiveMessageDto {
  @ApiProperty({
    description: 'Individual WhatsApp chat ID (phone@c.us or @lid).',
    example: '212600000000@c.us',
    maxLength: CHAT_ID_MAX_LENGTH,
  })
  @ToStrictString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(CHAT_ID_MAX_LENGTH)
  @Matches(CHAT_JID_PATTERN, { message: CHAT_JID_MESSAGE })
  chatId!: string;

  @ApiProperty({
    description: 'Text shown to the recipient. Include any copy code as text for unsupported clients.',
    example: 'Confirm your appointment?',
    maxLength: MESSAGE_TEXT_MAX_LENGTH,
  })
  @ToStrictString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(MESSAGE_TEXT_MAX_LENGTH)
  text!: string;

  @ApiProperty({
    type: [InteractiveButtonDto],
    minItems: 1,
    maxItems: MAX_BUTTONS,
    description:
      '1–3 buttons. Quick replies and URL CTAs cannot be mixed; one copy code may accompany quick replies via a copy card.',
  })
  @ToStrictArray()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_BUTTONS)
  @ValidateNested({ each: true })
  @Type(() => InteractiveButtonDto)
  @Validate(InteractiveButtonsConstraint)
  buttons!: InteractiveButtonDto[];
}

// A copy-code value is message content, not an ErrorResponse.code.
const sampleCopyCode = 'DEMO123';

export const SEND_INTERACTIVE_BODY_EXAMPLES = {
  replies: {
    value: {
      chatId: '212600000000@c.us',
      text: 'Confirm your appointment?',
      buttons: [
        { type: 'quick_reply', text: 'Confirm', id: 'confirmed' },
        { type: 'quick_reply', text: 'Cancel', id: 'cancelled' },
      ],
    },
  },
  copy: {
    value: {
      chatId: '212600000000@c.us',
      text: `Your example code: ${sampleCopyCode}`,
      buttons: [
        { type: 'cta_copy', text: 'Copy code', code: sampleCopyCode },
        { type: 'quick_reply', text: 'Not requested', id: 'not_requested' },
      ],
    },
  },
  link: {
    value: {
      chatId: '212600000000@c.us',
      text: 'View your appointment',
      buttons: [{ type: 'cta_url', text: 'View appointment', url: 'https://example.com/appointment' }],
    },
  },
};
