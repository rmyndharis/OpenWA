import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Req,
  HttpCode,
  HttpStatus,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ApiTags, ApiBody, ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { Request } from 'express';
import { AuthService } from './auth.service';
import { ALLOWED_IPS_MAX, CreateApiKeyDto, UpdateApiKeyDto, ApiKeyResponseDto, ApiKeyCreatedResponseDto } from './dto';
import { Capability, RequireRole, CurrentApiKey, RequireUnscopedKey } from './decorators/auth.decorators';
import { apiKeyDeniedCapabilities, ApiKeyCapability, normalizeDeniedCapabilities } from '../auth/api-key-permissions';
import { type ApiKey, ApiKeyRole } from './entities/api-key.entity';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from './../audit/entities/audit-log.entity';
import { ipEntriesWithin } from '../../common/utils/ip';

// A key stored before expiresAt was validated can hold an unparseable expiry, which SQLite reads back as
// an Invalid Date. The gateway refuses such a key as expired, but JSON would serialize the expiry as null
// (no expiry). Report it as the epoch instead, so the key shows as expired and can be given a new expiry.
function readableExpiry(expiresAt: Date | null): Date | null {
  return expiresAt && Number.isNaN(expiresAt.getTime()) ? new Date(0) : expiresAt;
}

@ApiTags('auth')
@Controller('auth/api-keys')
// Key lifecycle routes have no session dimension, so a session-scoped ADMIN key could otherwise
// escape its confinement here (mint an unrestricted key, or clear another key's allowedSessions).
@RequireUnscopedKey()
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly auditService: AuditService,
  ) {}

  // Build the request-context block for an API-key lifecycle audit entry: who did it (the admin key from
  // the guard), the resolved client IP, and the HTTP method/path.
  private auditContext(
    req: Request,
    actor?: ApiKey,
  ): { apiKey?: ApiKey; ipAddress?: string; method?: string; path?: string } {
    return {
      apiKey: actor,
      ipAddress: (req as Request & { clientIp?: string }).clientIp ?? undefined,
      method: req.method,
      path: req.path,
    };
  }

  // The key's authorization scope as audited on create and update, so a key's scope can be read back
  // from the audit log whether or not it was ever edited.
  private authzSnapshot(key: ApiKey) {
    return {
      role: key.role,
      allowedIps: key.allowedIps,
      allowedSessions: key.allowedSessions,
      allowedChats: key.allowedChats,
      deniedPermissions: key.deniedPermissions,
      expiresAt: readableExpiry(key.expiresAt),
    };
  }

  private toResponse(k: ApiKey): ApiKeyResponseDto {
    return {
      id: k.id,
      name: k.name,
      keyPrefix: k.keyPrefix,
      role: k.role,
      allowedIps: k.allowedIps || undefined,
      allowedSessions: k.allowedSessions || undefined,
      allowedChats: k.allowedChats || undefined,
      deniedPermissions: k.deniedPermissions || undefined,
      isActive: k.isActive,
      expiresAt: readableExpiry(k.expiresAt) || undefined,
      lastUsedAt: k.lastUsedAt || undefined,
      usageCount: k.usageCount,
      createdAt: k.createdAt,
    };
  }

  /**
   * The delegation fence of a capability-restricted admin: which of its own limits a key does not carry. Such a
   * key carries every capability the admin blocks, an IP list inside the admin's when the admin has one, and an
   * expiry no later than the admin's when the admin expires. A key that blocks no capability is not fenced.
   */
  private outsideOwnFence(
    key: { blocks: readonly string[]; allowedIps?: string[] | null; expiresAt?: Date | null },
    actor?: ApiKey,
  ): 'blocks' | 'ips' | 'expiry' | undefined {
    const own = apiKeyDeniedCapabilities(actor);
    if (!actor || own.length === 0) return undefined;
    if (!own.every(c => key.blocks.includes(c))) return 'blocks';
    const ownIps = actor.allowedIps ?? [];
    const ips = key.allowedIps ?? [];
    // The list a created key takes from the actor is the actor's own, so it is not compared with itself.
    if (ownIps.length > 0 && ips !== ownIps && !(ips.length > 0 && ipEntriesWithin(ips, ownIps))) return 'ips';
    const expiresAt = readableExpiry(key.expiresAt ?? null);
    if (actor.expiresAt && !(expiresAt && expiresAt.getTime() <= actor.expiresAt.getTime())) return 'expiry';
    return undefined;
  }

  private refuseOutsideOwnFence(outside: 'blocks' | 'ips' | 'expiry' | undefined): void {
    if (outside === 'blocks') {
      throw new ForbiddenException(
        'A capability-restricted API key may change only keys that block everything it blocks, and must keep those blocks',
      );
    }
    if (outside === 'ips') {
      throw new ForbiddenException(
        'A capability-restricted API key limited to an IP list may create or change only keys limited to addresses within that list',
      );
    }
    if (outside === 'expiry') {
      throw new ForbiddenException(
        'A capability-restricted API key that expires may create or change only keys that expire no later than it does',
      );
    }
  }

  /**
   * A restricted admin may delegate key management, but never past its own limits: the key it creates blocks
   * everything it blocks, and takes its IP list and expiry unless the request names narrower ones.
   */
  private confineToActor(dto: CreateApiKeyDto, actor?: ApiKey): CreateApiKeyDto {
    const inherited = apiKeyDeniedCapabilities(actor);
    if (!actor || inherited.length === 0) return dto;
    const requested = normalizeDeniedCapabilities(dto.deniedPermissions) ?? [];
    const allowedIps = dto.allowedIps?.length ? dto.allowedIps : actor.allowedIps;
    const expiresAt = dto.expiresAt || actor.expiresAt?.toISOString();
    const confined: CreateApiKeyDto = {
      ...dto,
      deniedPermissions: [...new Set([...requested, ...inherited])],
      ...(allowedIps?.length ? { allowedIps } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
    this.refuseOutsideOwnFence(
      this.outsideOwnFence(
        { blocks: confined.deniedPermissions ?? [], allowedIps, expiresAt: expiresAt ? new Date(expiresAt) : null },
        actor,
      ),
    );
    // A list stored before the bound can be longer than a request may name; a key created under it does not take it.
    if (allowedIps && allowedIps.length > ALLOWED_IPS_MAX) {
      throw new BadRequestException(
        `This API key's own IP list holds ${allowedIps.length} entries, more than the ${ALLOWED_IPS_MAX} a key may hold, so a key it creates must name allowedIps`,
      );
    }
    return confined;
  }

  /**
   * A capability-restricted admin changes only keys inside its fence, leaves them inside it, and cannot change its
   * own blocked capabilities or loosen its own IP list or expiry. An update is never rewritten: it is refused.
   */
  private assertWithinOwnFence(target: ApiKey, dto: UpdateApiKeyDto, actor?: ApiKey): void {
    if (apiKeyDeniedCapabilities(actor).length === 0) return;
    const stored = apiKeyDeniedCapabilities(target);
    const next =
      dto.deniedPermissions === undefined ? stored : (normalizeDeniedCapabilities(dto.deniedPermissions) ?? []);
    if (actor?.id === target.id && (next.length !== stored.length || stored.some(c => !next.includes(c)))) {
      throw new ForbiddenException('A capability-restricted API key cannot change its own blocked capabilities');
    }
    this.refuseOutsideOwnFence(
      this.outsideOwnFence({ blocks: stored, allowedIps: target.allowedIps, expiresAt: target.expiresAt }, actor) ??
        this.outsideOwnFence(
          {
            blocks: next,
            allowedIps: dto.allowedIps === undefined ? target.allowedIps : dto.allowedIps,
            expiresAt: dto.expiresAt === undefined ? target.expiresAt : dto.expiresAt ? new Date(dto.expiresAt) : null,
          },
          actor,
        ),
    );
  }

  /** Revoking or deleting a key is stronger than any edit of it, so the same fence applies. A key may remove itself. */
  private assertMayRemove(target: ApiKey, actor?: ApiKey): void {
    if (actor?.id === target.id) return;
    const key = {
      blocks: apiKeyDeniedCapabilities(target),
      allowedIps: target.allowedIps,
      expiresAt: target.expiresAt,
    };
    if (this.outsideOwnFence(key, actor)) {
      throw new ForbiddenException(
        'A capability-restricted API key may revoke or delete only keys that carry all of its own restrictions',
      );
    }
  }

  /**
   * Runs a fence check and records its refusal as the guard records a refused request of a stored key, so an attempt to
   * reach past a restricted admin's limits leaves a trail. The row names the target key, never the request body.
   */
  private async fenced<T>(
    req: Request,
    actor: ApiKey | undefined,
    targetKeyId: string | undefined,
    check: () => T,
  ): Promise<T> {
    try {
      return check();
    } catch (error) {
      if (error instanceof ForbiddenException) {
        await this.auditService.logWarn(AuditAction.API_KEY_AUTH_FAILED, {
          ...this.auditContext(req, actor),
          errorMessage: error.message,
          ...(targetKeyId ? { metadata: { targetKeyId } } : {}),
        });
      }
      throw error;
    }
  }

  @Capability(ApiKeyCapability.APIKEYS_MANAGE)
  @Post()
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Create a new API key (admin only)' })
  @ApiResponse({
    status: 201,
    description: 'API key created',
    type: ApiKeyCreatedResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed, the body carries a field the DTO does not declare, or it names no allowedIps while the ' +
      'calling key, which blocks capabilities, holds an IP list longer than a key may hold.',
  })
  async create(
    @Body() dto: CreateApiKeyDto,
    @Req() req: Request,
    @CurrentApiKey() actor?: ApiKey,
  ): Promise<ApiKeyCreatedResponseDto> {
    const confined = await this.fenced(req, actor, undefined, () => this.confineToActor(dto, actor));
    const { apiKey, rawKey } = await this.authService.createApiKey(confined);
    await this.auditService.logInfo(AuditAction.API_KEY_CREATED, {
      ...this.auditContext(req, actor),
      metadata: {
        targetKeyId: apiKey.id,
        targetKeyName: apiKey.name,
        role: apiKey.role,
        scope: this.authzSnapshot(apiKey),
      },
    });
    return { ...this.toResponse(apiKey), apiKey: rawKey };
  }

  @Capability(ApiKeyCapability.APIKEYS_MANAGE)
  @Get()
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'List all API keys (admin only)' })
  @ApiResponse({
    status: 200,
    description: 'All API keys (the plaintext key is never returned; only the keyPrefix).',
    type: [ApiKeyResponseDto],
  })
  async findAll(): Promise<ApiKeyResponseDto[]> {
    const keys = await this.authService.findAll();
    return keys.map(k => this.toResponse(k));
  }

  @Capability(ApiKeyCapability.APIKEYS_MANAGE)
  @Get(':id')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Get API key details (admin only)' })
  @ApiResponse({
    status: 200,
    description: 'The API key (plaintext never returned; only the keyPrefix).',
    type: ApiKeyResponseDto,
  })
  @ApiResponse({ status: 404, description: 'No API key with this id.' })
  async findOne(@Param('id') id: string): Promise<ApiKeyResponseDto> {
    const k = await this.authService.findOne(id);
    return this.toResponse(k);
  }

  @Capability(ApiKeyCapability.APIKEYS_MANAGE)
  @Put(':id')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Update API key (admin only)' })
  // Stated whole: a body built from the schema would set the role and every restriction of the key at once.
  @ApiBody({
    type: UpdateApiKeyDto,
    examples: { rename: { summary: 'One field; an omitted one keeps its value', value: { name: 'Renamed Bot' } } },
  })
  @ApiResponse({ status: 200, description: 'The updated API key.', type: ApiKeyResponseDto })
  @ApiResponse({ status: 400, description: 'Validation failed, or the body carries a field the DTO does not declare.' })
  @ApiResponse({ status: 404, description: 'No API key with this id.' })
  @ApiResponse({
    status: 409,
    description: 'The change would remove the last usable admin key: no other usable admin key lasts at least as long.',
  })
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateApiKeyDto,
    @Req() req: Request,
    @CurrentApiKey() actor?: ApiKey,
  ): Promise<ApiKeyResponseDto> {
    const before = await this.authService.findOne(id);
    await this.fenced(req, actor, id, () => this.assertWithinOwnFence(before, dto, actor));
    const k = await this.authService.update(id, dto);
    await this.auditService.logInfo(AuditAction.API_KEY_UPDATED, {
      ...this.auditContext(req, actor),
      metadata: {
        targetKeyId: k.id,
        targetKeyName: k.name,
        before: this.authzSnapshot(before),
        after: this.authzSnapshot(k),
      },
    });
    return this.toResponse(k);
  }

  @Capability(ApiKeyCapability.APIKEYS_MANAGE)
  @Delete(':id')
  @RequireRole(ApiKeyRole.ADMIN)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete API key (admin only)' })
  @ApiResponse({ status: 204, description: 'API key deleted' })
  @ApiResponse({ status: 404, description: 'No API key with this id.' })
  @ApiResponse({
    status: 409,
    description: 'The key is the last usable admin key: no other usable admin key lasts at least as long.',
  })
  async delete(@Param('id') id: string, @Req() req: Request, @CurrentApiKey() actor?: ApiKey): Promise<void> {
    const target = await this.authService.findOne(id);
    await this.fenced(req, actor, id, () => this.assertMayRemove(target, actor));
    await this.authService.delete(id);
    await this.auditService.logInfo(AuditAction.API_KEY_DELETED, {
      ...this.auditContext(req, actor),
      metadata: { targetKeyId: id, targetKeyName: target?.name },
    });
  }

  @Capability(ApiKeyCapability.APIKEYS_MANAGE)
  @Post(':id/revoke')
  @RequireRole(ApiKeyRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke API key (admin only)' })
  @ApiResponse({ status: 200, description: 'The revoked API key (isActive now false).', type: ApiKeyResponseDto })
  @ApiResponse({ status: 404, description: 'No API key with this id.' })
  @ApiResponse({
    status: 409,
    description: 'The key is the last usable admin key: no other usable admin key lasts at least as long.',
  })
  async revoke(
    @Param('id') id: string,
    @Req() req: Request,
    @CurrentApiKey() actor?: ApiKey,
  ): Promise<ApiKeyResponseDto> {
    const target = await this.authService.findOne(id);
    await this.fenced(req, actor, id, () => this.assertMayRemove(target, actor));
    const k = await this.authService.revoke(id);
    await this.auditService.logInfo(AuditAction.API_KEY_REVOKED, {
      ...this.auditContext(req, actor),
      metadata: { targetKeyId: k.id, targetKeyName: k.name },
    });
    return this.toResponse(k);
  }
}
