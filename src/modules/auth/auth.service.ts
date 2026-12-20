import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
  OnModuleInit,
  OnModuleDestroy,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, UpdateQueryBuilder, DeleteQueryBuilder, type QueryDeepPartialEntity } from 'typeorm';
import { randomBytes } from 'crypto';
import { matchAnyIp } from '../../common/utils/ip';
import { resolvePositiveIntEnv } from '../../common/utils/env-int';
import { hashApiKey } from './api-key-hash';
import { ApiKey, ApiKeyRole } from './entities/api-key.entity';
import { ALLOWED_CHATS_MAX, ALLOWED_IPS_MAX, ALLOWED_SESSIONS_MAX, CreateApiKeyDto, UpdateApiKeyDto } from './dto';
import { createLogger } from '../../common/services/logger.service';
import { setRequestActor } from '../../common/services/request-context';
import { bootstrapKeyFilePath, readBootstrapKey, removeBootstrapKey, writeBootstrapKey } from './bootstrap-key-file';
import { ApiKeyUsageTracker } from './api-key-usage-tracker.service';
import { ActiveKeyIndex } from './active-key-index';
import { apiKeyAuthorizationFingerprint, normalizeScopeList } from './api-key-authorization';
import { normalizeDeniedCapabilities } from './api-key-permissions';
import { normalizeChatAllowList } from '../../common/security/chat-scope';
import { EventsGateway, type ApiKeyEvictionReason } from '../events/events.gateway';
import { BrowserSessionService } from './browser-session.service';
import { isSwaggerEnabled } from '../../config/bootstrap-security';
import { isSharedMainDatabase } from '../../database/main-connection';
import { qualifyPgTable } from '../../database/pg-schema-ddl';
import {
  inspectLocalMainSqliteApiKeys,
  resolveLocalMainSqlitePath,
} from '../../database/migrate-main-sqlite-to-postgres';

/**
 * A 401 that names no stored key: the credential was missing or matched no row. Producing one costs
 * the caller nothing, so its audit row is bounded per client IP. Every other rejection (a revoked or
 * expired key's 401, an IP or session refusal's 403) required a real key and is audited on every
 * attempt. The name stays `UnauthorizedException` because MCP tool errors carry it on the wire.
 */
export class UnresolvedApiKeyException extends UnauthorizedException {
  constructor(message: string) {
    super(message);
    this.name = UnauthorizedException.name;
  }
}

/**
 * The key the operator chose in `API_MASTER_KEY`, or undefined when there is none.
 * Trimmed because validateApiKey hashes the trimmed key: a seed hashed with a trailing newline could
 * never authenticate. A whitespace-only value counts as unset.
 */
function configuredMasterKey(): string | undefined {
  return process.env.API_MASTER_KEY?.trim() || undefined;
}

/**
 * The prefix the key list shows for the key seeded from `API_MASTER_KEY`. A generated key lists its first 12
 * characters, a fixed tag plus five hex digits; a key the operator chose has no such tag, so every character
 * of it is secret. Exactly the 12 characters of the column.
 */
export const MASTER_KEY_PREFIX = '(master key)';

/** The lists a create or update bounds, with their limits. */
const LIST_LIMITS = [
  ['allowedIps', ALLOWED_IPS_MAX],
  ['allowedSessions', ALLOWED_SESSIONS_MAX],
  ['allowedChats', ALLOWED_CHATS_MAX],
] as const;

/**
 * Resolves the API key to seed on first boot (when no keys exist yet).
 * Precedence: an explicit `API_MASTER_KEY` always wins; otherwise a
 * cryptographically random `owa_k1_` key is generated — the secure default,
 * including in non-production. The legacy fixed `dev-admin-key` is used only when
 * a developer explicitly opts in with `ALLOW_DEV_API_KEY=true`, never by default.
 */
export function resolveSeedApiKey(): string {
  const masterKey = configuredMasterKey();
  if (masterKey) {
    return masterKey;
  }
  if (process.env.ALLOW_DEV_API_KEY === 'true') {
    return 'dev-admin-key';
  }
  return `owa_k1_${randomBytes(32).toString('hex')}`;
}

/**
 * The line to print for the API key in the startup banner. The full raw key is shown ONLY when it was
 * just created and the operator has no other copy (a generated key on the first run, when they need to
 * capture it once); a key taken from API_MASTER_KEY arrives as the placeholder masterKeyBannerLine builds.
 * On every subsequent boot the banner names only where the key is, so the live admin key is not re-written
 * to the log pipeline (Docker/Loki/CloudWatch) on each restart — it stays in `data/.api-key` (0600), or wherever
 * `BOOTSTRAP_KEY_FILE` points; the dashboard only ever shows a key's prefix. A key stored as a generated one
 * keeps a short fingerprint, its fixed `owa_k1_` tag and one hex digit. Any other key may have every character
 * secret (an API_MASTER_KEY is taken verbatim), so none is printed.
 *
 * `storedPrefix` is the prefix the live row is stored under, and only one that starts with the tag identifies a
 * generated key; a missing or unreadable one identifies nothing. A seed from API_MASTER_KEY is stored under a fixed
 * marker, so one shaped like a generated key prints no fingerprint, and neither does the key still configured as
 * API_MASTER_KEY (see readLiveBootstrapKey). A row seeded by an earlier release holds the first 12 characters of
 * its key instead, so a key chosen in that shape, once its variable is removed or set to another value, cannot be
 * told from a generated one and keeps its fingerprint until it is replaced.
 *
 * `displayKey` is null when no live key file is left to point at, and the banner then names the dashboard. A key is
 * never taken for that placeholder by how it starts: an API_MASTER_KEY may begin with any character.
 */
export function bannerKeyLine(displayKey: string | null, isNewKey: boolean, storedPrefix?: string | null): string {
  if (displayKey === null) return '(check dashboard for keys)';
  if (isNewKey) return displayKey;
  const generated = displayKey.startsWith('owa_k1_') && !!storedPrefix?.startsWith('owa_k1_');
  const fingerprint = generated ? `${displayKey.slice(0, 8)}… ` : '';
  return `${fingerprint}(full key in ${bootstrapKeyFilePath()})`;
}

/**
 * What the banner shows, on the boot that seeds it, for a key taken from `API_MASTER_KEY`: the operator chose
 * that value and already holds it, so the banner says where else it is kept and never prints a character of it.
 * The file is named only when it was written.
 */
function masterKeyBannerLine(savedToFile: boolean): string {
  return `(the configured API_MASTER_KEY${savedToFile ? `; also in ${bootstrapKeyFilePath()}` : ''})`;
}

/** Transaction-scoped PostgreSQL advisory lock key serializing initial admin-key seeding ("OWA", "auth"). */
export const POSTGRES_AUTH_BOOTSTRAP_LOCK_KEYS: readonly [number, number] = [0x4f5741, 0x61757468];

@Injectable()
export class AuthService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = createLogger('AuthService');

  constructor(
    @InjectRepository(ApiKey, 'main')
    private readonly apiKeyRepository: Repository<ApiKey>,
    private readonly usageTracker: ApiKeyUsageTracker,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly keyIndex?: ActiveKeyIndex,
  ) {}

  private isPostgres(): boolean {
    return isSharedMainDatabase(this.apiKeyRepository);
  }

  private warnIfLocalSqliteMainExists(): void {
    const sqlitePath = resolveLocalMainSqlitePath();
    const inspected = inspectLocalMainSqliteApiKeys(sqlitePath);
    if (!inspected.exists || inspected.keyCount === 0) return;
    const countDetail = inspected.keyCount !== undefined ? ` containing ${inspected.keyCount} API key(s)` : '';
    this.logger.warn(
      `PostgreSQL main database has no API keys while local SQLite file ${sqlitePath} exists${countDetail}. ` +
        "Existing SQLite API keys, audit logs, and plugin storage values are not carried over automatically, and plugin settings only from this node's registry file; " +
        'this boot seeds a new Default Admin Key and replaces the bootstrap key file. ' +
        'Run `node --run migrate:main-to-postgres:prod` (or `node dist/database/migrate-main-sqlite-to-postgres.js`) ' +
        'before any node boots on this database with the same API_KEY_PEPPER to migrate them.',
      {
        path: sqlitePath,
        ...(inspected.keyCount !== undefined ? { sqliteKeyCount: inspected.keyCount } : {}),
        action: 'main_sqlite_not_migrated_to_postgres',
      },
    );
  }

  private notifyKeyIndex(evictApiKeyId?: string): void {
    if (typeof this.keyIndex?.invalidate === 'function') {
      this.keyIndex.invalidate({ reason: 'api_key', ...(evictApiKeyId ? { evictApiKeyId } : {}) });
    } else {
      this.keyIndex?.refreshSoon();
    }
  }

  async onModuleInit(): Promise<void> {
    // Seed a default API key if none exist. On PostgreSQL, serialize the empty-table check and
    // initial seed under a transaction-scoped advisory lock so two replicas booting concurrently
    // against an empty database seed exactly one key without split-brain or unique-key crashes.
    let displayKey: string | null;
    let storedPrefix: string | undefined;
    let isNewKey = false;
    let seeded: { seedKey: string; fromMasterKey: boolean } | null = null;

    if (this.isPostgres()) {
      seeded = await this.apiKeyRepository.manager.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock($1, $2)', [...POSTGRES_AUTH_BOOTSTRAP_LOCK_KEYS]);
        const repo = manager.getRepository(ApiKey);
        const existingCount = await repo.count();
        if (existingCount > 0) return null;
        this.warnIfLocalSqliteMainExists();
        const seedKey = resolveSeedApiKey();
        const fromMasterKey = seedKey === configuredMasterKey();
        const apiKey = repo.create({
          name: 'Default Admin Key',
          keyHash: this.hashKey(seedKey),
          keyPrefix: fromMasterKey ? MASTER_KEY_PREFIX : seedKey.substring(0, 12),
          role: ApiKeyRole.ADMIN,
        });
        await repo.save(apiKey);
        return { seedKey, fromMasterKey };
      });
    } else {
      const count = await this.apiKeyRepository.count();
      if (count === 0) {
        const seedKey = resolveSeedApiKey();
        const fromMasterKey = seedKey === configuredMasterKey();
        await this.seedApiKey(
          seedKey,
          'Default Admin Key',
          ApiKeyRole.ADMIN,
          fromMasterKey ? MASTER_KEY_PREFIX : undefined,
        );
        seeded = { seedKey, fromMasterKey };
      }
    }

    if (seeded) {
      isNewKey = true;
      this.notifyKeyIndex();

      // Save raw key to file for startup script to read (owner-only: it holds the raw admin key).
      let saved = true;
      try {
        writeBootstrapKey(seeded.seedKey);
      } catch (err) {
        saved = false;
        this.logger.warn('Could not save API key file', { error: String(err) });
      }
      // A generated key is shown once, because the operator has no other copy of it; a key they chose is not.
      displayKey = seeded.fromMasterKey ? masterKeyBannerLine(saved) : seeded.seedKey;
    } else {
      // Read the saved bootstrap key from the file, only while it still resolves to a LIVE key.
      const live = await this.readLiveBootstrapKey();
      displayKey = live?.rawKey ?? null;
      storedPrefix = live?.keyPrefix;
    }

    // Always show the welcome banner on startup
    const port = resolvePositiveIntEnv(process.env.PORT, 2785, 65535);
    const apiBaseUrl = process.env.BASE_URL?.trim() || `http://localhost:${port}`;
    // The dashboard is served by NestJS at the same origin as the API now, so default to it.
    const dashboardUrl = process.env.DASHBOARD_URL?.trim() || apiBaseUrl;

    this.logger.log('');
    this.logger.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    this.logger.log('');
    this.logger.log('  🟢 Welcome to OpenWA - WhatsApp API Gateway');
    this.logger.log('');
    this.logger.log(`  📊 Dashboard: ${dashboardUrl}`);
    // Swagger is off by default under NODE_ENV=production, where the URL would answer 404.
    if (isSwaggerEnabled(process.env.ENABLE_SWAGGER, process.env.NODE_ENV)) {
      this.logger.log(`  📚 API Docs:  ${apiBaseUrl}/api/docs`);
    }
    this.logger.log('');
    if (isNewKey) {
      this.logger.log('  🔑 API Key (newly created):');
    } else {
      this.logger.log('  🔑 API Key:');
    }
    this.logger.log(`     ${bannerKeyLine(displayKey, isNewKey, storedPrefix)}`);
    this.logger.log('');
    this.logger.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    this.logger.log('');
  }

  /**
   * Names each active key holding a list longer than a create or update takes, as one stored before its limit: the
   * key keeps working, and nothing else tells the operator which one to trim.
   */
  async onApplicationBootstrap(): Promise<void> {
    const keys = await this.apiKeyRepository
      .find({
        select: { id: true, name: true, allowedIps: true, allowedSessions: true, allowedChats: true },
        where: { isActive: true },
      })
      // Only a note for the operator: a read that fails must not keep the gateway from starting.
      .catch((error: unknown) => {
        this.logger.warn('Could not read the API keys at startup to check the length of their lists', {
          error: error instanceof Error ? error.message : String(error),
          action: 'api_key_list_check_failed',
        });
        return [];
      });
    for (const key of keys) {
      for (const [field, limit] of LIST_LIMITS) {
        const entries = key[field]?.length ?? 0;
        if (entries <= limit) continue;
        this.logger.warn(
          `API key "${key.name}" holds ${entries} ${field} entries, more than the ${limit} a create or update takes; an update that names ${field} must bring it within that limit`,
          { keyId: key.id, field, entries, limit, action: 'api_key_list_over_limit' },
        );
      }
    }
  }

  /** Flush the coalesced usage counters before the DB connection closes. See ApiKeyUsageTracker. */
  async onModuleDestroy(): Promise<void> {
    await this.usageTracker.flushOnShutdown();
  }

  /**
   * Read the bootstrap key file for the startup banner — only while it still points at a LIVE key.
   * The file is written once at first boot; when that key is later revoked, rotated, or deleted, the
   * file (and the banner quoting it) would otherwise keep advertising a dead credential. A stale file
   * is removed here too, so a backup restore that lost the key self-heals on the next boot.
   * Returns null when the file is absent, unreadable, empty, or stale; otherwise the key and the prefix it is
   * stored under, which is the fixed one when the key is the one configured as API_MASTER_KEY.
   */
  private async readLiveBootstrapKey(): Promise<{ rawKey: string; keyPrefix: string | undefined } | null> {
    const rawKey = readBootstrapKey(this.logger);
    if (!rawKey) return null;
    const stored = await this.apiKeyRepository.findOne({ where: { keyHash: this.hashKey(rawKey) } });
    const live = Boolean(stored && stored.isActive && (!stored.expiresAt || stored.expiresAt > new Date()));
    if (live) {
      // The key still configured as API_MASTER_KEY is a chosen one whatever its row holds: a row seeded by an
      // earlier release holds its first 12 characters, which could pass for the tag of a generated key.
      return { rawKey, keyPrefix: rawKey === configuredMasterKey() ? MASTER_KEY_PREFIX : stored?.keyPrefix };
    }
    if (!stored) {
      // A hash miss alone does not prove the key is gone: the same raw key hashes differently under
      // a changed API_KEY_PEPPER. The prefix is seeded unhashed alongside the key, so it still finds
      // the row — when it resolves, the file holds the only copy of a still-live key and must
      // survive. A key seeded from API_MASTER_KEY lists a fixed marker instead of its first characters,
      // and a row seeded by an earlier release carries them, so both are tried. Delete only when
      // nothing carries either (e.g. a backup restore that lost the key row), preserving the
      // documented self-heal.
      const byPrefix =
        (await this.apiKeyRepository.findOne({ where: { keyPrefix: rawKey.substring(0, 12) } })) ??
        (await this.apiKeyRepository.findOne({ where: { keyPrefix: MASTER_KEY_PREFIX } }));
      if (byPrefix) {
        this.logger.warn(
          'Bootstrap API key file does not match any stored key hash — API_KEY_PEPPER changed since the key was seeded? The key itself is still live, so the file is kept; restore the original pepper, or clear the api_keys table and restart to seed a new admin key.',
          { keyId: byPrefix.id, action: 'bootstrap_key_pepper_mismatch' },
        );
        return null;
      }
    }
    removeBootstrapKey('it no longer resolves to an active key', this.logger);
    return null;
  }

  /**
   * Remove the bootstrap key file when it still holds the key being revoked or deleted, so the next
   * boot's banner cannot point the operator at a dead credential. The file is an operator
   * convenience (banner + backup scripts); it is never read for seeding or authentication, so
   * removing it cannot break first-boot seeding — seeding writes it only when no keys exist.
   */
  private removeBootstrapKeyFileIfMatching(apiKey: ApiKey): void {
    const fileKey = readBootstrapKey(this.logger);
    if (!fileKey || this.hashKey(fileKey) !== apiKey.keyHash) return;
    removeBootstrapKey('its key was revoked or deleted', this.logger);
  }

  private async seedApiKey(
    rawKey: string,
    name: string,
    role: ApiKeyRole,
    keyPrefix = rawKey.substring(0, 12),
  ): Promise<ApiKey> {
    const keyHash = this.hashKey(rawKey);

    const apiKey = this.apiKeyRepository.create({
      name,
      keyHash,
      keyPrefix,
      role,
    });

    // No implicit transaction: on SQLite's shared connection its rollback would undo other callers' writes.
    return this.apiKeyRepository.save(apiKey, { transaction: false });
  }

  async createApiKey(dto: CreateApiKeyDto): Promise<{ apiKey: ApiKey; rawKey: string }> {
    // Generate secure random key: owa_k1_<32 bytes hex>
    const rawKey = `owa_k1_${randomBytes(32).toString('hex')}`;
    const keyHash = this.hashKey(rawKey);
    const keyPrefix = rawKey.substring(0, 12);

    const apiKey = this.apiKeyRepository.create({
      name: dto.name,
      keyHash,
      keyPrefix,
      role: dto.role || ApiKeyRole.OPERATOR,
      allowedIps: dto.allowedIps || null,
      allowedSessions: normalizeScopeList(dto.allowedSessions),
      allowedChats: normalizeChatAllowList(dto.allowedChats),
      deniedPermissions: normalizeDeniedCapabilities(dto.deniedPermissions),
      expiresAt: dto.expiresAt ? AuthService.parseExpiry(dto.expiresAt) : null,
    });

    // No implicit transaction: on SQLite's shared connection its rollback would undo other callers' writes.
    const saved = await this.apiKeyRepository.save(apiKey, { transaction: false });
    this.notifyKeyIndex();
    this.logger.log(`API key created: ${saved.name}`, {
      keyId: saved.id,
      role: saved.role,
      action: 'api_key_created',
    });

    return { apiKey: saved, rawKey };
  }

  async findAll(): Promise<ApiKey[]> {
    return this.apiKeyRepository.find({
      order: { createdAt: 'DESC' },
    });
  }

  async findOne(id: string): Promise<ApiKey> {
    const apiKey = await this.apiKeyRepository.findOne({ where: { id } });
    if (!apiKey) {
      throw new NotFoundException(`API key with id '${id}' not found`);
    }
    return apiKey;
  }

  async update(id: string, dto: UpdateApiKeyDto): Promise<ApiKey> {
    const apiKey = await this.findOne(id);

    // Scoping the last unscoped admin (non-empty allowedSessions) strips key-management just as
    // surely as demoting or expiring it: @RequireUnscopedKey would then 403 every lifecycle route.
    // A role that is null (or empty) is read as no role by the patch below, so it demotes nothing.
    const stripsAdmin =
      (!!dto.role && dto.role !== ApiKeyRole.ADMIN) ||
      (normalizeScopeList(dto.allowedSessions)?.length ?? 0) > 0 ||
      (normalizeChatAllowList(dto.allowedChats)?.length ?? 0) > 0 ||
      // A blocked-capability list can include `apikeys:manage`, so such an admin can no longer manage
      // keys even when it can authenticate — same lockout risk as a scope.
      (normalizeDeniedCapabilities(dto.deniedPermissions)?.length ?? 0) > 0;
    const expiry = dto.expiresAt ? AuthService.parseExpiry(dto.expiresAt) : null;
    const setsExpiry = expiry !== null;
    const removesOrSchedulesLastAdmin = stripsAdmin || setsExpiry;

    // Capture the authorization-relevant fields BEFORE applying the change. Only a change to role,
    // allowedIps, allowedSessions, allowedChats, deniedPermissions, or expiry can widen or restrict what an
    // already-connected WebSocket socket may see, so only those trigger eviction of live /events
    // sockets — a benign rename must NOT disconnect clients. REST enforces the new state immediately;
    // without eviction a live socket keeps streaming events for sessions/IPs the key just lost until
    // it resubscribes or drops.
    const before = {
      role: apiKey.role,
      allowedIps: apiKey.allowedIps,
      allowedSessions: apiKey.allowedSessions,
      allowedChats: apiKey.allowedChats,
      deniedPermissions: apiKey.deniedPermissions,
      expiresAt: apiKey.expiresAt,
    };

    const patch: QueryDeepPartialEntity<ApiKey> = {};
    if (dto.name) patch.name = dto.name;
    if (dto.role) patch.role = dto.role;
    if (dto.allowedIps !== undefined) patch.allowedIps = dto.allowedIps;
    if (dto.allowedSessions !== undefined) patch.allowedSessions = normalizeScopeList(dto.allowedSessions);
    if (dto.allowedChats !== undefined) patch.allowedChats = normalizeChatAllowList(dto.allowedChats);
    if (dto.deniedPermissions !== undefined) {
      patch.deniedPermissions = normalizeDeniedCapabilities(dto.deniedPermissions);
    }
    if (dto.expiresAt !== undefined) patch.expiresAt = expiry;

    let saved: ApiKey;
    if (removesOrSchedulesLastAdmin) {
      // Guarded whatever role the pre-read saw: a concurrent promotion can make the target the last
      // usable admin before this write lands, and only the statement itself sees the live row. On a
      // row that is not a usable admin the guard passes, so non-admin keys are unaffected.
      // An expiry pushed later on a key that already expires cannot bring a lockout closer, so the
      // guard lets it through on its own; alongside a demotion or scoping it is guarded as usual.
      saved = await this.runWithAdminMutationLock(async repo => {
        const result = await this.withLastAdminGuard(
          repo.createQueryBuilder().update(ApiKey).set(patch),
          id,
          stripsAdmin ? undefined : (expiry ?? undefined),
        ).execute();
        await this.assertMutationApplied(id, result.affected, repo);
        // The row's post-write state, for the eviction comparison below.
        return this.findOneWithRepo(id, repo);
      });
    } else {
      await this.applyUnguardedUpdate(patch, id);
      // The row's post-write state, for the eviction comparison below.
      saved = await this.findOne(id);
    }
    // One fingerprint definition, two callers: this immediate eviction and the gateway's periodic
    // re-validation sweep. Sharing it keeps the two from disagreeing about what an authorization
    // change is (membership over order, '' and NULL alike, usage statistics ignored).
    const authChanged = apiKeyAuthorizationFingerprint(saved) !== apiKeyAuthorizationFingerprint(before);
    this.notifyKeyIndex(authChanged || !saved.isActive ? id : undefined);
    if (authChanged) {
      this.evictActiveSockets(id, 'authorization_changed');
    }
    return saved;
  }

  async delete(id: string): Promise<void> {
    const apiKey = await this.findOne(id);
    // Guarded whatever role the pre-read saw, so the statement judges the live row (see update).
    await this.runWithAdminMutationLock(async repo => {
      const result = await this.withLastAdminGuard(repo.createQueryBuilder().delete().from(ApiKey), id).execute();
      await this.assertMutationApplied(id, result.affected, repo);
    });
    // Drop any un-flushed usage accumulator so a deleted key leaves nothing behind in the Map.
    this.usageTracker.forget(id);
    this.removeBootstrapKeyFileIfMatching(apiKey);
    await this.revokeBrowserSessionsForKey(id);
    this.evictActiveSockets(id, 'deleted');
    this.notifyKeyIndex(id);
    this.logger.log(`API key deleted: ${apiKey.name}`, {
      keyId: id,
      action: 'api_key_deleted',
    });
  }

  async revoke(id: string): Promise<ApiKey> {
    const apiKey = await this.findOne(id);
    // Guarded whatever role the pre-read saw, so the statement judges the live row (see update).
    const saved = await this.runWithAdminMutationLock(async repo => {
      const result = await this.withLastAdminGuard(
        repo.createQueryBuilder().update(ApiKey).set({ isActive: false }),
        id,
      ).execute();
      await this.assertMutationApplied(id, result.affected, repo);
      return this.findOneWithRepo(id, repo);
    });
    // A revoked key fails validation before its next flush, so its accumulator would orphan —
    // drop it here.
    this.usageTracker.forget(id);
    this.removeBootstrapKeyFileIfMatching(apiKey);
    await this.revokeBrowserSessionsForKey(id);
    // Kick any WebSocket connections already authenticated with this key: without this, a revoked
    // key keeps receiving events on already-subscribed sockets until they happen to disconnect.
    this.evictActiveSockets(id, 'revoked');
    this.notifyKeyIndex(id);
    return saved;
  }

  /**
   * Serialize last-admin-guarded mutations on PostgreSQL with a transaction-scoped advisory lock
   * so MVCC snapshot isolation cannot allow two concurrent revokes/deletes/demotions of the last
   * two usable admins to both succeed and leave zero usable admins.
   */
  private async runWithAdminMutationLock<T>(fn: (repo: Repository<ApiKey>) => Promise<T>): Promise<T> {
    if (!this.isPostgres()) {
      return fn(this.apiKeyRepository);
    }
    return this.apiKeyRepository.manager.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock($1, $2)', [...POSTGRES_AUTH_BOOTSTRAP_LOCK_KEYS]);
      return fn(manager.getRepository(ApiKey));
    });
  }

  private async findOneWithRepo(id: string, repo: Repository<ApiKey>): Promise<ApiKey> {
    if (repo === this.apiKeyRepository) {
      return this.findOne(id);
    }
    const apiKey = await repo.findOne({ where: { id } });
    if (!apiKey) {
      throw new NotFoundException(`API key with id '${id}' not found`);
    }
    return apiKey;
  }

  /**
   * @IsDateString accepts every ISO 8601 form, but `new Date` parses only some of them: a week
   * ('2026-W40-1'), ordinal ('2026-274') or basic ('20261001T101010Z') date is an Invalid Date, which
   * would be stored as NaN and never compare as expired. Refuse it instead.
   */
  private static parseExpiry(value: string): Date {
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) throw new BadRequestException('expiresAt is not a parseable date');
    return at;
  }

  /**
   * "Usable admin" — the SQL-level subject of the last-admin invariant: an active, unexpired ADMIN
   * key with NO session scope. The key-lifecycle routes are fenced behind @RequireUnscopedKey
   * (AuthController), so a session-scoped admin can authenticate but can never manage keys —
   * counting it as a surviving admin would bless the removal of the last key that actually can, a
   * permanent management lockout with no in-band recovery (the boot seed only fires on an EMPTY
   * table, not on zero unscoped admins). The simple-array column stores an empty array as '' (rows
   * updated with allowedSessions: [] hold exactly that), so "no session scope" is NULL or ''.
   * Dates are stored as UTC "YYYY-MM-DD HH:mm:ss.SSS" strings, so :guardNow is bound in that exact
   * format (see guardNowParam) and the string comparison is chronological. Parameterized by column
   * prefix so one definition serves both the row being mutated (bare) and the EXISTS subquery's
   * `other` row.
   */
  private static usableAdminCondition(prefix: string, isPostgres = false): string {
    const col = (name: string) => (prefix ? `"${prefix}"."${name}"` : `"${name}"`);
    const activeLiteral = isPostgres ? 'TRUE' : '1';
    return (
      `${col('role')} = :adminRole AND ${col('isActive')} = ${activeLiteral} AND ` +
      `(${col('expiresAt')} IS NULL OR ${col('expiresAt')} > :guardNow) AND ` +
      `(${col('allowedSessions')} = '' OR ${col('allowedSessions')} IS NULL) AND ` +
      `(${col('allowedChats')} = '' OR ${col('allowedChats')} IS NULL) AND ` +
      `(${col('deniedPermissions')} = '' OR ${col('deniedPermissions')} IS NULL)`
    );
  }

  /**
   * The instant bound as :guardNow (and :extendsTo). On PostgreSQL a Date binds directly to the
   * UTC `timestamp` column; on SQLite it is formatted exactly as AbstractSqliteDriver persists
   * datetime columns (UTC "YYYY-MM-DD HH:mm:ss.SSS") so string comparison is chronological.
   */
  private static guardNowParam(at = new Date(), isPostgres = false): Date | string {
    return isPostgres ? at : at.toISOString().slice(0, 23).replace('T', ' ');
  }

  /**
   * The surviving admin must last at least as long as the target: never expiring, or expiring no
   * earlier than a target that expires itself. A survivor due to expire first only postpones the
   * lockout, so removing (or scheduling the expiry of) a non-expiring admin next to an expiring one
   * is refused, while rotating to a key that outlives the old one still goes through. The target is
   * the statement's own row, referenced by table name because the subquery aliases its row `other`.
   */
  private static readonly OUTLASTS_TARGET =
    `("other"."expiresAt" IS NULL OR ` +
    `("api_keys"."expiresAt" IS NOT NULL AND "other"."expiresAt" >= "api_keys"."expiresAt"))`;

  /**
   * Bind the last-admin guard onto a single-row UPDATE/DELETE: the statement touches its target row
   * ONLY when that row is not a usable admin, or another usable admin that outlasts it survives it
   * (see OUTLASTS_TARGET), or, given `extendsTo`, that row already expires no later than it. The
   * guard runs inside the same statement as the write, so the database serializes concurrent last-admin
   * mutations — including across processes sharing this database. The disjunct is parenthesized
   * explicitly: without the outer parens, `id = :id AND NOT (…) OR EXISTS (…)` would parse as
   * `(id = :id AND NOT …) OR EXISTS (…)` and the EXISTS branch would escape the row scope.
   */
  private withLastAdminGuard<T extends UpdateQueryBuilder<ApiKey> | DeleteQueryBuilder<ApiKey>>(
    qb: T,
    id: string,
    extendsTo?: Date,
  ): T {
    const isPg = this.isPostgres();
    const apiKeysTable = qualifyPgTable(this.apiKeyRepository.manager?.connection?.options, 'api_keys', true);
    const extension = extendsTo ? `("expiresAt" IS NOT NULL AND "expiresAt" <= :extendsTo) OR ` : '';
    // Cast: the chained this-types collapse to the union across a generic receiver.
    return qb
      .where('"id" = :id', { id })
      .andWhere(
        `(NOT (${AuthService.usableAdminCondition('', isPg)}) OR ${extension}EXISTS (` +
          `SELECT 1 FROM ${apiKeysTable} "other" WHERE "other"."id" <> :id AND ${AuthService.usableAdminCondition('other', isPg)} AND ` +
          `${AuthService.OUTLASTS_TARGET}))`,
      )
      .setParameters({
        adminRole: ApiKeyRole.ADMIN,
        guardNow: AuthService.guardNowParam(new Date(), isPg),
        ...(extendsTo && { extendsTo: AuthService.guardNowParam(extendsTo, isPg) }),
      }) as T;
  }

  /**
   * A guarded statement that affected zero rows either hit the guard (the target was the last
   * usable admin) or lost a race with a concurrent delete (the row is gone). Distinguish by
   * re-reading: findOne raises the same NotFoundException it does anywhere else, and a row that
   * still exists was refused by the guard.
   */
  private async assertMutationApplied(
    id: string,
    affected: number | null | undefined,
    repo: Repository<ApiKey> = this.apiKeyRepository,
  ): Promise<void> {
    if (affected) return;
    await this.findOneWithRepo(id, repo);
    throw new ConflictException('Cannot remove the last active admin key: no other admin key lasts as long');
  }

  /**
   * Apply a single-row UPDATE with no last-admin guard — the caller has established the target
   * cannot strand the system (a patch that neither strips nor expires a key). The SET list is only
   * the patch itself: saving the pre-read ENTITY instead would write every column from that
   * snapshot, resurrecting a revoke or demote that committed between the read and the write (a
   * rename writing isActive: true back over a concurrent false, for instance). There is no guard
   * clause that can refuse, so zero affected rows can only mean a concurrent delete won the race;
   * the re-read then raises the same NotFoundException the pre-read would have.
   */
  private async applyUnguardedUpdate(patch: QueryDeepPartialEntity<ApiKey>, id: string): Promise<void> {
    const result = await this.apiKeyRepository
      .createQueryBuilder()
      .update(ApiKey)
      .set(patch)
      .where('"id" = :id', { id })
      .execute();
    if (!result.affected) {
      await this.findOne(id);
    }
  }

  /**
   * Disconnect every WebSocket socket authenticated with the given key id. Resolved lazily via
   * ModuleRef (not constructor injection) to avoid a static DI cycle between AuthModule and
   * EventsModule. Best-effort: if the WS gateway isn't loaded (or has no sockets for the key),
   * this is a silent no-op.
   */
  private evictActiveSockets(keyId: string, reason: ApiKeyEvictionReason = 'revoked'): void {
    try {
      const gateway = this.moduleRef.get(EventsGateway, { strict: false });
      if (gateway) {
        gateway.evictApiKey(keyId, reason);
      }
    } catch (error) {
      // Eviction is best-effort: the key's DB state is already authoritative (validateApiKey
      // rejects it), so a failure here must never roll back the revoke/delete.
      this.logger.warn(`Failed to evict WebSocket sockets for key ${keyId}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async revokeBrowserSessionsForKey(keyId: string): Promise<void> {
    let sessions: BrowserSessionService | undefined;
    try {
      sessions = this.moduleRef.get(BrowserSessionService, { strict: false });
    } catch {
      return; // BrowserSessionService may be absent in minimal unit-test modules.
    }
    try {
      await sessions?.revokeByApiKeyId(keyId);
    } catch (error) {
      // The key change itself stands, and each cookie request re-validates the key, so a session left
      // live is still refused; the warning says which key's rows to clear.
      this.logger.warn(`Failed to revoke browser sessions for key ${keyId}`, {
        keyId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The current rows for a set of key ids, in one statement. Feeds the WebSocket gateway's periodic
   * re-validation of the keys behind its live sockets: an id whose row is gone simply comes back
   * absent, which the gateway reads as deleted. Usage statistics are deliberately not recorded here,
   * so a passive socket does not look like traffic.
   */
  async findAuthorizationStates(ids: string[]): Promise<ApiKey[]> {
    if (ids.length === 0) return [];
    return this.apiKeyRepository.findBy({ id: In(ids) });
  }

  async validateApiKey(
    rawKey: string,
    clientIp?: string,
    sessionId?: string,
    { recordUsage = true }: { recordUsage?: boolean } = {},
  ): Promise<ApiKey> {
    // Trim before hashing so every surface agrees on what the credential is. HTTP already strips
    // surrounding whitespace from header values, so a pasted key with a stray space/newline
    // authenticates over REST but fails on the WebSocket handshake (the CONNECT payload carries the
    // literal string). Whitespace is never part of a key.
    const keyHash = this.hashKey(rawKey?.trim());
    const apiKey = await this.apiKeyRepository.findOne({ where: { keyHash } });
    return this.checkAndRecordApiKey(apiKey, clientIp, sessionId, { recordUsage });
  }

  /**
   * Re-validate a live API key by its primary key id (used by browser session cookies so revoking,
   * expiring, demoting, or re-scoping a key takes immediate effect without storing raw keys).
   */
  async validateApiKeyById(
    apiKeyId: string,
    clientIp?: string,
    sessionId?: string,
    { recordUsage = true }: { recordUsage?: boolean } = {},
  ): Promise<ApiKey> {
    const apiKey = await this.apiKeyRepository.findOne({ where: { id: apiKeyId } });
    return this.checkAndRecordApiKey(apiKey, clientIp, sessionId, { recordUsage });
  }

  private async checkAndRecordApiKey(
    apiKey: ApiKey | null,
    clientIp?: string,
    sessionId?: string,
    { recordUsage = true }: { recordUsage?: boolean } = {},
  ): Promise<ApiKey> {
    if (!apiKey) {
      throw new UnresolvedApiKeyException('Invalid API key');
    }

    // Name the key before any check below can refuse it, so the audit row every caller writes for a
    // revoked, expired, IP- or session-refused key says which key to revoke or re-scope. No-op
    // outside a request scope (WebSocket frames, workers).
    setRequestActor({ apiKeyId: apiKey.id, apiKeyName: apiKey.name });

    if (!apiKey.isActive) {
      throw new UnauthorizedException('API key is revoked');
    }

    // Negated so a stored expiry that hydrates to an Invalid Date (every comparison false) counts as
    // expired rather than never expiring.
    if (apiKey.expiresAt && !(apiKey.expiresAt >= new Date())) {
      throw new UnauthorizedException('API key has expired');
    }

    // A live key refused by its own IP or session restriction answers 403, like every other scope
    // refusal (role, chats): the key is valid, so a client must not read it as one to discard.

    // Check IP whitelist (fail closed: if a whitelist is configured but the client
    // IP could not be determined, reject rather than silently skipping the check)
    if (apiKey.allowedIps && apiKey.allowedIps.length > 0) {
      if (!clientIp) {
        throw new ForbiddenException('Client IP could not be determined');
      }
      if (!this.isIpAllowed(clientIp, apiKey.allowedIps)) {
        this.logger.warn(`IP not allowed: ${clientIp}`, {
          keyId: apiKey.id,
          action: 'ip_rejected',
        });
        throw new ForbiddenException('IP address not allowed');
      }
    }

    // Check session restriction
    if (apiKey.allowedSessions && apiKey.allowedSessions.length > 0 && sessionId) {
      if (!apiKey.allowedSessions.includes(sessionId)) {
        throw new ForbiddenException('API key not authorized for this session');
      }
    }

    // Advisory stats only; the tracker coalesces the write and never throws. A caller that validates
    // the same key again later in the request (the MCP mount gate) opts out, so a request counts once.
    if (recordUsage) await this.usageTracker.record(apiKey);

    return apiKey;
  }

  private hashKey(rawKey: string): string {
    return hashApiKey(rawKey, process.env.API_KEY_PEPPER);
  }

  private isIpAllowed(clientIp: string, allowedIps: string[]): boolean {
    // Delegate to the shared, compiled matcher (also used by the throttler and the API-key guard's IP
    // resolution): it handles both an exact IP entry and CIDR notation, and rejects malformed octets.
    return matchAnyIp(clientIp, allowedIps);
  }

  hasPermission(apiKey: ApiKey, requiredRole: ApiKeyRole): boolean {
    const roleHierarchy: Record<ApiKeyRole, number> = {
      [ApiKeyRole.VIEWER]: 1,
      [ApiKeyRole.OPERATOR]: 2,
      [ApiKeyRole.ADMIN]: 3,
    };

    return roleHierarchy[apiKey.role] >= roleHierarchy[requiredRole];
  }
}
