import { ApiExtraModels, ApiProperty, ApiPropertyOptional, getSchemaPath } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  Max,
  Min,
  Validate,
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from 'class-validator';
import {
  ToStrictBoolean,
  ToStrictNumber,
  coerceStrictBoolean,
  coerceStrictNumber,
} from '../../../common/utils/strict-boolean';
import { sessionQuietHoursError } from '../../../common/utils/quiet-hours';
import { MAX_GAP_MS, MAX_HOURLY_CAP } from '../../message/send-pacing.config';

/** A session's own quiet-hours window. Only the schema: the value is validated by SessionQuietHoursConstraint. */
export class QuietHoursSettingDto {
  @ApiProperty({
    description: 'Local hour the window starts, inclusive (0-23)',
    minimum: 0,
    maximum: 23,
    example: 22,
    type: 'integer',
  })
  start!: number;

  @ApiProperty({
    description: 'Local hour the window ends, exclusive (0-23, not equal to start). A window may wrap midnight.',
    minimum: 0,
    maximum: 23,
    example: 7,
    type: 'integer',
  })
  end!: number;

  @ApiPropertyOptional({
    description: 'IANA time zone the hours are read in. Defaults to SEND_QUIET_HOURS_TZ, or UTC when that is unset.',
    example: 'Asia/Riyadh',
  })
  timeZone?: string;
}

/**
 * Validates `quietHours` as one property rather than through @ValidateNested, because the value is a
 * union (`false` or an object) and because configErrors() on the create route reads only top-level
 * constraints: a nested error would otherwise never reach the 400.
 */
@ValidatorConstraint({ name: 'isSessionQuietHours', async: false })
export class SessionQuietHoursConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return sessionQuietHoursError(value) === null;
  }
  defaultMessage(args: ValidationArguments): string {
    return sessionQuietHoursError(args.value) ?? 'quietHours is invalid';
  }
}

const QUIET_HOURS_SCHEMA = {
  oneOf: [{ $ref: getSchemaPath(QuietHoursSettingDto) }, { type: 'boolean', enum: [false] }],
};

/**
 * The keys the session service actually reads out of the opaque `config` column. Anything
 * else stored there is ignored (see docs/05-database-design.md), so this DTO is the whole tunable
 * surface rather than a subset of it.
 *
 * Omitting a key leaves it unchanged; sending `null` clears it back to the default. The null case
 * is not decoration: `maxReconnectAttempts` defaults to unlimited, which no in-range number can
 * express, so without it a session could never be returned to unlimited retries once capped.
 *
 * The bounds mirror resolveReconnectConfig's clamps exactly. Duplicating them as validation turns a
 * silent clamp into a 400 that names the real range — the clamp still runs at use time and remains
 * the authority for rows written before this endpoint existed.
 */
@ApiExtraModels(QuietHoursSettingDto)
export class UpdateSessionConfigDto {
  @ApiPropertyOptional({
    description:
      'Auto-reject every incoming call as soon as it rings. Baileys engine only: whatsapp-web.js cannot ' +
      'reject a call. The call.received event is still ' +
      'emitted first, so a webhook consumer sees the call regardless. Takes effect on the next ' +
      'incoming call, and the session is not restarted.',
    example: true,
    nullable: true,
    // Explicit because the TypeScript type is a union: emitDecoratorMetadata reduces `boolean | null`
    // to `Object`, so without this the property publishes as `type: object`.
    type: Boolean,
  })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  autoRejectCalls?: boolean | null;

  @ApiPropertyOptional({
    description:
      'Cap on consecutive reconnect attempts (`0` disables reconnect entirely). Send `null` for ' +
      'unlimited, which is the default. Applies on the next session start, not to a reconnect ' +
      "sequence already in flight. Bounds the gateway's own reconnect, which is every reconnect on " +
      'whatsapp-web.js and, on Baileys, only the one after a logged-out close: the Baileys engine ' +
      'retries a transient drop itself, with a fixed 1s to 60s backoff and no cap.',
    minimum: 0,
    maximum: 20,
    example: 5,
    nullable: true,
    // Without an explicit type the union publishes as `type: object`, and JSON Schema ignores
    // minimum/maximum on a non-numeric type — so the range above would be inert as well as wrong.
    type: 'integer',
  })
  @ToStrictNumber()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20)
  maxReconnectAttempts?: number | null;

  @ApiPropertyOptional({
    description:
      'Base delay of the reconnect backoff in milliseconds. Applies on the next session start, ' +
      'not to a reconnect sequence already in flight. Same engine scope as `maxReconnectAttempts`: ' +
      "the Baileys engine's internal retry uses its own fixed backoff instead.",
    minimum: 1000,
    maximum: 300000,
    example: 5000,
    nullable: true,
    type: 'integer',
  })
  @ToStrictNumber()
  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(300000)
  reconnectBaseDelay?: number | null;

  @ApiPropertyOptional({
    description:
      'Link preview for a send-text or send-template that sets neither `linkPreview` nor ' +
      '`customLinkPreview`; a value in the request always wins. `false` sends without a preview on ' +
      'both engines. `true` asks for one: on whatsapp-web.js that is already the default, on Baileys it ' +
      'makes the gateway fetch the page before every such send. Send `null` to go back to the ' +
      "engine's default. Takes effect from the next send, and the session is not restarted.",
    example: false,
    nullable: true,
    type: Boolean,
  })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  linkPreview?: boolean | null;

  @ApiPropertyOptional({
    description:
      'Quiet hours of this session: every send is refused with `429 SEND_PACING_LIMITED` while the local time is ' +
      'inside the window, and `retryAfterSeconds` counts to its end. An object sets a window of its own, `false` ' +
      'turns quiet hours off for this session even when `SEND_QUIET_HOURS` sets them, and `null` goes back to ' +
      '`SEND_QUIET_HOURS`. Takes effect from the next send, and the session is not restarted.',
    nullable: true,
    ...QUIET_HOURS_SCHEMA,
  })
  @IsOptional()
  @Validate(SessionQuietHoursConstraint)
  quietHours?: QuietHoursSettingDto | false | null;

  @ApiPropertyOptional({
    description:
      'Minimum gap between two sends of this session, in milliseconds. A send that follows the previous one ' +
      'sooner is refused at once with `429 SEND_PACING_LIMITED`, and `retryAfterSeconds` counts the rest of the ' +
      'gap; a bulk batch waits for it instead. `0` (or `false`) means no gap for this session even when ' +
      '`SEND_PACING_MIN_GAP_MS` sets one, and `null` goes back to `SEND_PACING_MIN_GAP_MS`. Takes effect from the ' +
      'next send, and the session is not restarted.',
    minimum: 0,
    maximum: MAX_GAP_MS,
    example: 3000,
    nullable: true,
    type: 'integer',
  })
  // `false` turns the setting off, as it does on the other keys; it is stored and reported as 0.
  @Transform(params => (coerceStrictBoolean(params) === false ? 0 : coerceStrictNumber(params)))
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_GAP_MS)
  minGapMs?: number | null;

  @ApiPropertyOptional({
    description:
      'The most sends of this session in any 60 minutes. One more is refused at once with `429 SEND_PACING_LIMITED`, ' +
      'and `retryAfterSeconds` counts until the next one may go; a bulk batch waits for its turn instead. `0` (or ' +
      '`false`) means no hourly cap for this session even when `SEND_PACING_MAX_PER_HOUR` sets one, and `null` goes ' +
      'back to `SEND_PACING_MAX_PER_HOUR`. Takes effect from the next send, and the session is not restarted.',
    minimum: 0,
    maximum: MAX_HOURLY_CAP,
    example: 60,
    nullable: true,
    type: 'integer',
  })
  @Transform(params => (coerceStrictBoolean(params) === false ? 0 : coerceStrictNumber(params)))
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_HOURLY_CAP)
  maxPerHour?: number | null;
}

/**
 * The effective configuration, not the stored blob. `config` is deliberately stripped from
 * SessionResponseDto because it is an opaque column an operator may have put anything into
 * (alongside the credential-bearing proxyUrl) — echoing it back would leak that. Reporting only
 * the seven recognised keys keeps that guarantee while still letting a caller confirm what landed.
 *
 * Values are resolved through resolveReconnectConfig, so what is reported is what the engine will
 * actually do, including for legacy rows whose stored values fall outside the accepted range.
 */
@ApiExtraModels(QuietHoursSettingDto)
export class SessionConfigResponseDto {
  @ApiProperty({ description: 'Whether incoming calls are auto-rejected (Baileys engine only)', example: false })
  autoRejectCalls!: boolean;

  @ApiProperty({
    description:
      "Reconnect attempt cap; `null` means unlimited. Bounds the gateway's own reconnect (every " +
      'reconnect on whatsapp-web.js; on Baileys only the one after a logged-out close).',
    example: 5,
    nullable: true,
    type: Number,
  })
  maxReconnectAttempts!: number | null;

  @ApiProperty({
    description: 'Base reconnect backoff in milliseconds, on the same engine scope as `maxReconnectAttempts`',
    example: 5000,
  })
  reconnectBaseDelay!: number;

  @ApiProperty({
    description:
      "Link preview default of a `send-text` or `send-template` that sets none; `null` means the engine's own default " +
      '(a preview on whatsapp-web.js, none on Baileys)',
    example: false,
    nullable: true,
    type: Boolean,
  })
  linkPreview!: boolean | null;

  @ApiProperty({
    description:
      "This session's own quiet hours: a window, `false` for none, or `null` when it follows `SEND_QUIET_HOURS`",
    nullable: true,
    ...QUIET_HOURS_SCHEMA,
  })
  quietHours!: QuietHoursSettingDto | false | null;

  @ApiProperty({
    description:
      "This session's own minimum gap between two sends, in milliseconds: `0` for none, or `null` when it follows " +
      '`SEND_PACING_MIN_GAP_MS`',
    example: 3000,
    nullable: true,
    type: 'integer',
  })
  minGapMs!: number | null;

  @ApiProperty({
    description:
      "This session's own hourly cap, the most sends in any 60 minutes: `0` for none, or `null` when it follows " +
      '`SEND_PACING_MAX_PER_HOUR`',
    example: 60,
    nullable: true,
    type: 'integer',
  })
  maxPerHour!: number | null;
}
