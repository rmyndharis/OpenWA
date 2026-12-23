import {
  IsString,
  IsOptional,
  IsEnum,
  IsArray,
  ArrayMaxSize,
  IsDateString,
  MinLength,
  Validate,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ToStrictArray, ToStrictString } from '../../../common/utils/strict-boolean';
import { MaxCodePoints } from '../../../common/validation/max-code-points';
import { ApiKeyRole } from '../entities/api-key.entity';
import { API_KEY_CAPABILITIES, ApiKeyCapability } from '../api-key-permissions';
import { IsIpOrCidrConstraint } from './is-ip-or-cidr.validator';
import { IsSessionIdConstraint } from './is-session-id.validator';
import { IsChatIdConstraint } from './is-chat-id.validator';
import { ArrayUnique } from './array-unique.validator';

/**
 * The most chats one key may be restricted to. A chat-restricted WebSocket holds a room per allowed id, two
 * address forms per phone, within the 4096 a socket may hold; past this bound a key subscribed to every event
 * could not subscribe at all. Search binds one SQL parameter per expanded id and reaches its own limit far
 * later, so it does not set this bound.
 */
export const ALLOWED_CHATS_MAX = 2000;

/** The most IP entries one key may hold. */
export const ALLOWED_IPS_MAX = 2000;

/** The most sessions one key may be restricted to. */
export const ALLOWED_SESSIONS_MAX = 2000;

export class CreateApiKeyDto {
  @ApiProperty({
    description: 'Friendly name for the API key',
    example: 'Production Bot',
    minLength: 3,
    maxLength: 100,
  })
  @ToStrictString()
  @IsString()
  @MinLength(3)
  @MaxCodePoints(100)
  name!: string;

  @ApiPropertyOptional({
    description: 'Role/permission level',
    enum: ApiKeyRole,
    default: ApiKeyRole.OPERATOR,
  })
  @IsOptional()
  @IsEnum(ApiKeyRole)
  role?: ApiKeyRole;

  @ApiPropertyOptional({
    description: 'Allowed IP addresses (whitelist)',
    example: ['192.168.1.1', '10.0.0.0/8'],
    maxItems: ALLOWED_IPS_MAX,
  })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(ALLOWED_IPS_MAX)
  @IsString({ each: true })
  @Validate(IsIpOrCidrConstraint, { each: true })
  allowedIps?: string[];

  @ApiPropertyOptional({
    description:
      'Session **ids** this key may act on — the server-generated UUIDs, not session names. Matched by ' +
      'exact equality against the id in the request path, so a name never matches and would silently ' +
      'scope the key to nothing. Omit or leave empty to let the key reach every session.',
    example: ['0a941dac-a965-45e7-b318-74ae8be134f0', '8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a'],
    maxItems: ALLOWED_SESSIONS_MAX,
  })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(ALLOWED_SESSIONS_MAX)
  @IsString({ each: true })
  @ArrayUnique()
  @Validate(IsSessionIdConstraint, { each: true })
  allowedSessions?: string[];

  @ApiPropertyOptional({
    description:
      'Chat ids this key may read and send to — a curated allowlist independent of `allowedSessions`. ' +
      'Entries are a group `<id>@g.us`, a contact `<phone>@c.us` / `<lid>@lid`, or a bare phone number. ' +
      'A contact entry also matches its resolved `@lid` form (and vice versa) through the lid mapping ' +
      'table. Omit or leave empty to let the key reach every chat.',
    example: ['120363000000000000@g.us', '919999999999@c.us'],
    // @ArrayMaxSize is runtime-only; without this the schema, and every client generated from it,
    // advertises an unbounded list and learns the limit from a 400.
    maxItems: ALLOWED_CHATS_MAX,
  })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(ALLOWED_CHATS_MAX)
  @IsString({ each: true })
  @ArrayUnique()
  @Validate(IsChatIdConstraint, { each: true })
  allowedChats?: string[];

  @ApiPropertyOptional({
    description:
      'Capabilities this key is BLOCKED from — a blocklist independent of `role`. Omit or leave empty to let ' +
      'the role and scopes decide everything. Each entry turns off the routes tagged with that capability: ' +
      'for example `["messages:read"]` keeps the key from reading message history, reactions, receipts ' +
      'and stored media, while everything else its role allows keeps working.',
    enum: ApiKeyCapability,
    isArray: true,
    example: [ApiKeyCapability.MESSAGES_READ],
    maxItems: API_KEY_CAPABILITIES.length,
  })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(API_KEY_CAPABILITIES.length)
  @IsString({ each: true })
  @ArrayUnique()
  @IsEnum(ApiKeyCapability, { each: true })
  deniedPermissions?: ApiKeyCapability[];

  @ApiPropertyOptional({
    description: 'Expiration date (ISO 8601)',
    example: '2027-12-31T23:59:59Z',
  })
  @IsOptional()
  @IsDateString()
  expiresAt?: string;
}

export class ApiKeyResponseDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({
    description:
      'First 12 characters of the key (for identification). A key seeded from API_MASTER_KEY lists the fixed text "(master key)" instead, except one seeded by an earlier release, which lists its first 12 characters.',
  })
  keyPrefix!: string;

  @ApiProperty({ enum: ApiKeyRole })
  role!: ApiKeyRole;

  @ApiPropertyOptional()
  allowedIps?: string[];

  @ApiPropertyOptional()
  allowedSessions?: string[];

  @ApiPropertyOptional()
  allowedChats?: string[];

  @ApiPropertyOptional({
    description: 'Capabilities this key is blocked from. Omitted when nothing is blocked.',
    enum: ApiKeyCapability,
    isArray: true,
  })
  deniedPermissions?: ApiKeyCapability[];

  @ApiProperty()
  isActive!: boolean;

  @ApiPropertyOptional()
  expiresAt?: Date;

  @ApiPropertyOptional()
  lastUsedAt?: Date;

  @ApiProperty()
  usageCount!: number;

  @ApiProperty()
  createdAt!: Date;
}

export class ApiKeyCreatedResponseDto extends ApiKeyResponseDto {
  @ApiProperty({
    description: 'Full API key (only shown once at creation)',
    example: 'owa_k1_abc123...',
  })
  apiKey!: string;
}

/** Result of `POST /auth/validate` — the guard's verdict on the presented key. */
export class ValidateApiKeyResponseDto {
  @ApiProperty({ description: 'Whether the presented API key is valid.', example: true })
  valid!: boolean;

  @ApiPropertyOptional({ enum: ApiKeyRole, description: "The key's role; present only when valid." })
  role?: ApiKeyRole;

  @ApiPropertyOptional({
    description: 'Engine the process resolved at boot; present only when valid.',
    example: 'baileys',
  })
  engineType?: string;

  @ApiPropertyOptional({
    description: 'Whether the key is restricted to selected sessions; present only when valid.',
    example: false,
  })
  scoped?: boolean;

  @ApiPropertyOptional({
    description: 'Capabilities the active key is blocked from. Empty when nothing is blocked.',
    enum: ApiKeyCapability,
    isArray: true,
  })
  deniedPermissions?: ApiKeyCapability[];
}

/** Result of `POST /auth/session` and `GET /auth/session`. */
export class BrowserSessionResponseDto extends ValidateApiKeyResponseDto {
  @ApiProperty({
    description: 'ID of the API key bound to this browser session.',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  apiKeyId!: string;
}

/** Result of `DELETE /auth/session`. */
export class BrowserSessionLogoutResponseDto {
  @ApiProperty({ description: 'Always true once the session cookie has been cleared.', example: true })
  ok!: boolean;
}

export class UpdateApiKeyDto {
  @ApiPropertyOptional({ minLength: 3, maxLength: 100 })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MinLength(3)
  @MaxCodePoints(100)
  name?: string;

  @ApiPropertyOptional({ enum: ApiKeyRole })
  @IsOptional()
  @IsEnum(ApiKeyRole)
  role?: ApiKeyRole;

  @ApiPropertyOptional({ maxItems: ALLOWED_IPS_MAX })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(ALLOWED_IPS_MAX)
  @IsString({ each: true })
  @Validate(IsIpOrCidrConstraint, { each: true })
  allowedIps?: string[];

  @ApiPropertyOptional({ maxItems: ALLOWED_SESSIONS_MAX })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(ALLOWED_SESSIONS_MAX)
  @IsString({ each: true })
  @ArrayUnique()
  @Validate(IsSessionIdConstraint, { each: true })
  allowedSessions?: string[];

  @ApiPropertyOptional({ maxItems: ALLOWED_CHATS_MAX })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(ALLOWED_CHATS_MAX)
  @IsString({ each: true })
  @ArrayUnique()
  @Validate(IsChatIdConstraint, { each: true })
  allowedChats?: string[];

  @ApiPropertyOptional({
    description: 'Capabilities this key is blocked from; an empty array clears the blocklist.',
    enum: ApiKeyCapability,
    isArray: true,
    maxItems: API_KEY_CAPABILITIES.length,
  })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(API_KEY_CAPABILITIES.length)
  @IsString({ each: true })
  @ArrayUnique()
  @IsEnum(ApiKeyCapability, { each: true })
  deniedPermissions?: ApiKeyCapability[];

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Expiration date (ISO 8601); null clears it (an empty string is rejected)',
  })
  @IsOptional()
  @IsDateString()
  expiresAt?: string | null;
}
