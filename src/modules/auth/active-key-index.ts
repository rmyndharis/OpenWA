import { Injectable, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { IsNull, MoreThan, Repository } from 'typeorm';
import type { IncomingHttpHeaders } from 'http';
import { ApiKey, ApiKeyRole } from './entities/api-key.entity';
import { BrowserSession } from './entities/browser-session.entity';
import { hashApiKey } from './api-key-hash';
import { hasBlockedCapabilities } from './api-key-permissions';
import {
  extractBrowserSessionCookie,
  hashBrowserSessionToken,
  isCookieAuthDisallowedPath,
} from './browser-session.util';
import { presentedApiKey } from '../../common/security/bearer-token';
import { compileIpMatcher } from '../../common/utils/ip';
import { createLogger } from '../../common/services/logger.service';
import { CacheService } from '../../common/cache/cache.service';
import { isSharedMainDatabase } from '../../database/main-connection';

const REFRESH_INTERVAL_MS = 30_000;
/** Shorter fallback refresh cadence when multiple replicas share a PostgreSQL main DB. */
const SHARED_MAIN_REFRESH_INTERVAL_MS = 10_000;
/** The least time between two reloads a caller forces. */
const FORCED_REFRESH_INTERVAL_MS = 1_000;

/** Redis pub/sub channel used to broadcast auth-index invalidations across replicas. */
export const AUTH_INDEX_INVALIDATION_CHANNEL = 'openwa:auth-index:changed';

export interface AuthIndexInvalidationPayload {
  origin?: string;
  reason: 'api_key' | 'browser_session';
  evictApiKeyId?: string;
  evictTokenHash?: string;
  evictTokenHashes?: string[];
}

interface IndexedKey {
  keyHash: string;
  allowedIpsMatcher: ((ip: string) => boolean) | null;
  expiresAt: Date | null;
  /** Admin with no session or chat restriction and no blocked capability: the only key the restore route accepts. */
  unrestrictedAdmin: boolean;
}

interface IndexedSession {
  apiKeyId: string;
  expiresAt: Date;
}

/**
 * In-memory view of the active API keys and browser sessions, used BEFORE a request body is read
 * to decide which tier of the in-flight body budget the request draws on. It is advisory only: it
 * never authorises anything, the API-key guard still validates every request against the database.
 */
@Injectable()
export class ActiveKeyIndex implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = createLogger('ActiveKeyIndex');
  private readonly instanceId = randomUUID();
  private keys = new Map<string, IndexedKey>();
  private keysById = new Map<string, IndexedKey>();
  private sessions = new Map<string, IndexedSession>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private loading: Promise<void> | undefined;
  private reloadAgain = false;
  private invalidationEpoch = 0;
  private forcedAt = 0;
  private destroyed = false;
  private unsubscribeRedis: (() => void) | undefined;

  constructor(
    @InjectRepository(ApiKey, 'main')
    private readonly apiKeyRepository: Repository<ApiKey>,
    @Optional()
    @InjectRepository(BrowserSession, 'main')
    private readonly browserSessionRepository?: Repository<BrowserSession>,
    @Optional()
    private readonly cacheService?: CacheService,
  ) {}

  private isSharedMainDb(): boolean {
    return isSharedMainDatabase(this.apiKeyRepository);
  }

  async onApplicationBootstrap(): Promise<void> {
    const sharedMain = this.isSharedMainDb();
    if (sharedMain && this.cacheService?.isEnabled()) {
      this.unsubscribeRedis = this.cacheService.subscribe(
        AUTH_INDEX_INVALIDATION_CHANNEL,
        message => this.handleInvalidationMessage(message),
        () => this.refreshSoon(),
      );
      await this.cacheService.awaitSubscribed?.(AUTH_INDEX_INVALIDATION_CHANNEL);
    }
    if (this.destroyed) return;
    this.refreshSoon();
    await this.loading;
    if (this.destroyed) return;
    const intervalMs = sharedMain ? SHARED_MAIN_REFRESH_INTERVAL_MS : REFRESH_INTERVAL_MS;
    this.timer = setInterval(() => this.refreshSoon(), intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    this.unsubscribeRedis?.();
    this.unsubscribeRedis = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Reload locally and, on a shared PostgreSQL main DB with Redis enabled, broadcast the
   * invalidation so peer replicas evict stale entries and reload immediately.
   */
  invalidate(options: Omit<AuthIndexInvalidationPayload, 'origin'> = { reason: 'api_key' }): void {
    this.invalidationEpoch++;
    this.evictImmediate(options);
    this.refreshSoon();
    if (this.isSharedMainDb() && this.cacheService?.isEnabled()) {
      const payload: AuthIndexInvalidationPayload = { ...options, origin: this.instanceId };
      void this.cacheService.publish(AUTH_INDEX_INVALIDATION_CHANNEL, JSON.stringify(payload));
    }
  }

  private handleInvalidationMessage(raw: string): void {
    if (this.destroyed) return;
    let payload: AuthIndexInvalidationPayload | undefined;
    try {
      payload = JSON.parse(raw) as AuthIndexInvalidationPayload;
    } catch {
      this.invalidationEpoch++;
      this.refreshSoon();
      return;
    }
    if (payload?.origin === this.instanceId) return;
    this.invalidationEpoch++;
    if (payload) this.evictImmediate(payload);
    this.refreshSoon();
  }

  private evictImmediate(
    payload: Pick<AuthIndexInvalidationPayload, 'evictApiKeyId' | 'evictTokenHash' | 'evictTokenHashes'>,
  ): void {
    if (payload.evictApiKeyId) {
      const existing = this.keysById.get(payload.evictApiKeyId);
      if (existing) {
        this.keys.delete(existing.keyHash);
        this.keysById.delete(payload.evictApiKeyId);
      }
      for (const [tokenHash, session] of this.sessions.entries()) {
        if (session.apiKeyId === payload.evictApiKeyId) {
          this.sessions.delete(tokenHash);
        }
      }
    }
    if (payload.evictTokenHash) {
      this.sessions.delete(payload.evictTokenHash);
    }
    if (Array.isArray(payload.evictTokenHashes)) {
      for (const tokenHash of payload.evictTokenHashes) {
        if (typeof tokenHash === 'string' && tokenHash) {
          this.sessions.delete(tokenHash);
        }
      }
    }
  }

  /**
   * Reload without blocking the caller. A call that lands while a load is running queues exactly
   * one more load, so a write that committed after the running SELECT started is never missed.
   */
  refreshSoon(): void {
    if (this.destroyed) return;
    if (this.loading) {
      this.reloadAgain = true;
      return;
    }
    // Cleared in the same continuation that leaves the loop: a `.finally` on the returned promise
    // would run a microtask later, and a call landing in that gap would set reloadAgain after the
    // loop had stopped reading it. load() always awaits, so the assignment lands first.
    this.loading = (async () => {
      try {
        do {
          this.reloadAgain = false;
          await this.load();
        } while (this.reloadAgain && !this.destroyed);
      } finally {
        this.loading = undefined;
      }
    })();
  }

  /**
   * Reload now, and resolve once the view holds every key and session written before this call. A failed load
   * keeps the last view, as the timed ones do. At most one reload a second is forced, since the caller asks
   * before anything has authenticated or throttled the request; a call within that second waits for what runs.
   */
  async refresh(): Promise<void> {
    if (Date.now() - this.forcedAt >= FORCED_REFRESH_INTERVAL_MS) {
      this.forcedAt = Date.now();
      this.refreshSoon();
    }
    await this.loading;
  }

  /**
   * The stored hash of the request's key (or the underlying key of an active browser session) when
   * it names an active, unexpired credential that may be used from clientIp; undefined otherwise.
   * Header credentials take exclusive precedence over session cookies.
   */
  recognise(headers: IncomingHttpHeaders, clientIp: string, path?: string): string | undefined {
    const presented = presentedApiKey(headers);
    if (presented !== undefined) {
      const trimmed = presented.trim();
      if (!trimmed) return undefined;
      const keyHash = hashApiKey(trimmed, process.env.API_KEY_PEPPER);
      const key = this.keys.get(keyHash);
      if (!key || !this.isKeyUsable(key, clientIp)) return undefined;
      return keyHash;
    }

    if (isCookieAuthDisallowedPath(path)) return undefined;
    const cookieToken = extractBrowserSessionCookie(headers.cookie);
    if (!cookieToken) return undefined;
    const tokenHash = hashBrowserSessionToken(cookieToken, process.env.API_KEY_PEPPER);
    const session = this.sessions.get(tokenHash);
    if (!session || !(session.expiresAt >= new Date())) return undefined;
    const key = this.keysById.get(session.apiKeyId);
    if (!key || !this.isKeyUsable(key, clientIp)) return undefined;
    return key.keyHash;
  }

  /** Whether `recognise` names a key that is an unrestricted admin. Advisory like the rest of the index. */
  isUnrestrictedAdmin(headers: IncomingHttpHeaders, clientIp: string, path?: string): boolean {
    const keyHash = this.recognise(headers, clientIp, path);
    return keyHash !== undefined && this.keys.get(keyHash)?.unrestrictedAdmin === true;
  }

  private isKeyUsable(key: IndexedKey, clientIp: string): boolean {
    // Expiry is checked here rather than in the query: SQLite stores dates as strings, and a key
    // that expires between two refreshes must stop counting at once. An expiry that reads back as an
    // invalid date counts as expired, as it does in validateApiKey.
    if (key.expiresAt && !(key.expiresAt >= new Date())) return false;
    if (key.allowedIpsMatcher && !key.allowedIpsMatcher(clientIp)) return false;
    return true;
  }

  private async load(): Promise<void> {
    const startEpoch = this.invalidationEpoch;
    try {
      const rows = await this.apiKeyRepository.find({
        select: {
          id: true,
          keyHash: true,
          allowedIps: true,
          expiresAt: true,
          role: true,
          allowedSessions: true,
          allowedChats: true,
          deniedPermissions: true,
        },
        where: { isActive: true },
      });
      if (this.destroyed) return;
      if (this.invalidationEpoch !== startEpoch) {
        this.reloadAgain = true;
        return;
      }
      const nextKeys = new Map<string, IndexedKey>();
      const nextKeysById = new Map<string, IndexedKey>();
      for (const row of rows) {
        const entry: IndexedKey = {
          keyHash: row.keyHash,
          allowedIpsMatcher: row.allowedIps?.length ? compileIpMatcher(row.allowedIps) : null,
          expiresAt: row.expiresAt,
          // As @RequireUnrestrictedKey() judges it.
          unrestrictedAdmin:
            row.role === ApiKeyRole.ADMIN &&
            !row.allowedSessions?.length &&
            !row.allowedChats?.length &&
            !hasBlockedCapabilities(row),
        };
        nextKeys.set(row.keyHash, entry);
        if (row.id) nextKeysById.set(row.id, entry);
      }

      let nextSessions: Map<string, IndexedSession> | undefined;
      if (this.browserSessionRepository) {
        const now = new Date();
        const sessionRows = await this.browserSessionRepository.find({
          select: { tokenHash: true, apiKeyId: true, expiresAt: true },
          where: { revokedAt: IsNull(), expiresAt: MoreThan(now) },
        });
        if (this.destroyed) return;
        if (this.invalidationEpoch !== startEpoch) {
          this.reloadAgain = true;
          return;
        }
        nextSessions = new Map(
          sessionRows.map(row => [row.tokenHash, { apiKeyId: row.apiKeyId, expiresAt: row.expiresAt }]),
        );
      }

      this.keys = nextKeys;
      this.keysById = nextKeysById;
      if (nextSessions !== undefined) {
        this.sessions = nextSessions;
      }
    } catch (error) {
      // Keep the last good view: a transient database error must not move every keyed request into
      // the anonymous tier.
      this.logger.warn('Could not refresh the active API key index; keeping the previous one', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
