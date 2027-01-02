import { applyDecorators } from '@nestjs/common';
import { IsString, IsOptional, IsInt, IsIn, Matches, MaxLength, IsArray, ArrayMaxSize } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ToStrictArray, ToStrictNumber, ToStrictString } from '../../../common/utils/strict-boolean';

/**
 * A status recipient: a phone id whose digits follow canBePhoneNumber (a number with its country code, 5 to 20
 * digits, none starting with 0 or 10), or a privacy id. The status DTO specs hold the two rules together.
 */
export const STATUS_RECIPIENT_PATTERN = /^((?!10)[1-9]\d{4,19}@c\.us|\d+@lid)$/;

/** A group id: `<id>@g.us`, or the older `<phone>-<time>@g.us`. */
export const STATUS_GROUP_PATTERN = /^\d+(-\d+)?@g\.us$/;

/** The `groupId` of the four status posts. */
export const IsStatusGroupId = (): PropertyDecorator =>
  applyDecorators(
    ApiPropertyOptional({
      description:
        'Post to this group as a group status, which its members see, instead of to the status of the account. One ' +
        'group per request. Baileys only: whatsapp-web.js refuses it with a 501. It cannot be combined with ' +
        '`recipients` (400).',
      type: String,
      example: '120363000000000000@g.us',
    }),
    IsOptional(),
    ToStrictString(),
    IsString(),
    Matches(STATUS_GROUP_PATTERN, { message: 'groupId must be a group id (<id>@g.us)' }),
  );

export class SendTextStatusDto {
  @ApiProperty({
    description: 'Status text body. Must contain a non-whitespace character.',
    example: 'Out for delivery 📦',
    minLength: 1,
    maxLength: 4096,
  })
  @ToStrictString()
  @IsString()
  // A blank body would publish an empty story (Baileys) or fail inside the engine with a 500.
  @Matches(/\S/, { message: 'text must not be blank' })
  @MaxLength(4096)
  text!: string;

  @ApiPropertyOptional({ description: 'Background color (hex).', example: '#25D366' })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @Matches(/^#[0-9A-Fa-f]{6}$/, { message: 'backgroundColor must be a hex color (e.g., #25D366)' })
  backgroundColor?: string;

  @ApiPropertyOptional({
    description:
      'Font family index from the WhatsApp status font enum: 0 (default), 1, 2, 6 (bold), 7, 8, 9, ' +
      'or 10. whatsapp-web.js honors only 0–7 and clamps anything above to the default.',
    example: 0,
    enum: [0, 1, 2, 6, 7, 8, 9, 10],
  })
  @ToStrictNumber()
  @IsOptional()
  @IsInt()
  @IsIn([0, 1, 2, 6, 7, 8, 9, 10])
  font?: number;

  @ApiPropertyOptional({
    description:
      'Recipient JIDs (0–256), @c.us or @lid individuals; to post to a group, use `groupId`. ' +
      'Required on the Baileys engine without a `groupId` (it posts to exactly this allow-list). Leave it out on whatsapp-web.js, ' +
      "which can only post to the account's status-privacy audience and refuses a list with a 501.",
    type: String,
    isArray: true,
    example: ['628123456789@c.us'],
    maxItems: 256,
  })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(256)
  @IsString({ each: true })
  @Matches(STATUS_RECIPIENT_PATTERN, { each: true, message: 'Invalid recipient JID' })
  recipients?: string[];

  @IsStatusGroupId()
  groupId?: string;
}
