import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy, Optional, forwardRef } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThanOrEqual, MoreThan, Not, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { BrowserSession } from './entities/browser-session.entity';
import { ApiKey } from './entities/api-key.entity';
import { AuthService, UnresolvedApiKeyException } from './auth.service';
import { ActiveKeyIndex } from './active-key-index';
import {
  MAX_BROWSER_SESSION_TTL_MS,
  MIN_BROWSER_SESSION_TTL_MS,
  hashBrowserSessionToken,
  resolveBrowserSessionTtlMs,
} from './browser-session.util';
import { createLogger } from '../../common/services/logger.service';
import { EventsGateway } from '../events/events.gateway';
import { isSharedMainDatabase } from '../../database/main-connection';

const PRUNE_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const REVOKED_RETENTION_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MAX_BROWSER_SESSIONS_PER_KEY = 25;
export const MAX_BROWSER_SESSIONS_GLOBAL = 10_000;

/** Transaction-scoped PostgreSQL advisory lock key serializing browser-session cap enforcement ("OWA", "bses"). */
export const POSTGRES_BROWSER_SESSION_LOCK_KEYS: readonly [number, number] = [0x4f5741, 0x62736573];

export interface CreateBrowserSessionOptions {
  /** Hash of an existing browser session token about to be revoked by this replacement login. */
  replacingTokenHash?: string;
}

export interface ValidatedBrowserSession {
  session: BrowserSession;
  apiKey: ApiKey;
}

@Injectable()
export class BrowserSessionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = createLogger('BrowserSessionService');
  private pruneTimer?: ReturnType<typeof setInterval>;
  private readonly maxSessionsPerKey = MAX_BROWSER_SESSIONS_PER_KEY;
  private readonly maxSessionsGlobal = MAX_BROWSER_SESSIONS_GLOBAL;
  private lastIssuedAtMs = 0;
  private createQueue: Promise<void> = Promise.resolve();

  constructor(
    @InjectRepository(BrowserSession, 'main')
    private readonly sessionRepository: Repository<BrowserSession>,
    @Inject(forwardRef(() => AuthService))
    private readonly authService: AuthService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() private readonly keyIndex?: ActiveKeyIndex,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    void this.pruneExpired().catch(error =>
      this.logger.warn('Failed to prune expired browser sessions on boot', {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    this.pruneTimer = setInterval(() => {
      void this.pruneExpired().catch(error =>
        this.logger.warn('Failed to prune expired browser sessions', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }, PRUNE_INTERVAL_MS);
    this.pruneTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
  }

  private notifyKeyIndex(opts?: {
    evictApiKeyId?: string;
    evictTokenHash?: string;
    evictTokenHashes?: string[];
  }): void {
    if (typeof this.keyIndex?.invalidate === 'function') {
      this.keyIndex.invalidate({ reason: 'browser_session', ...opts });
    } else {
      this.keyIndex?.refreshSoon();
    }
  }

  private isPostgresMainDb(): boolean {
    return isSharedMainDatabase(this.sessionRepository);
  }

  private runSerializedCreate<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.createQueue.then(fn, fn);
    this.createQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private finalizeCapEvictions(
    evicted: ReadonlyArray<{ id: string; tokenHash?: string }>,
    alwaysNotifyKeyIndex: boolean,
  ): void {
    const evictedIds = new Set<string>();
    const evictedTokenHashes = new Set<string>();
    for (const victim of evicted) {
      if (victim.id && !evictedIds.has(victim.id)) {
        evictedIds.add(victim.id);
        this.evictSessionSockets(victim.id, 'revoked');
      }
      if (victim.tokenHash) {
        evictedTokenHashes.add(victim.tokenHash);
      }
    }
    const hashes = Array.from(evictedTokenHashes);
    if (hashes.length > 0) {
      this.notifyKeyIndex({ evictTokenHashes: hashes });
    } else if (alwaysNotifyKeyIndex) {
      this.notifyKeyIndex();
    }
  }

  async createSession(
    apiKey: ApiKey,
    options?: CreateBrowserSessionOptions,
  ): Promise<{ token: string; session: BrowserSession; ttlMs: number }> {
    return this.runSerializedCreate(() => this.createSessionSerialized(apiKey, options));
  }

  private async createSessionSerialized(
    apiKey: ApiKey,
    options?: CreateBrowserSessionOptions,
  ): Promise<{ token: string; session: BrowserSession; ttlMs: number }> {
    const nowMs = Math.max(Date.now(), this.lastIssuedAtMs + 1);
    this.lastIssuedAtMs = nowMs;
    const now = new Date(nowMs);
    const replacingTokenHash = options?.replacingTokenHash?.trim() || undefined;

    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashBrowserSessionToken(token, process.env.API_KEY_PEPPER);
    const configuredTtl = this.configService?.get<number>('auth.dashboardSessionTtlMs');
    const ttlMs =
      typeof configuredTtl === 'number' && Number.isSafeInteger(configuredTtl) && configuredTtl > 0
        ? Math.min(MAX_BROWSER_SESSION_TTL_MS, Math.max(MIN_BROWSER_SESSION_TTL_MS, configuredTtl))
        : resolveBrowserSessionTtlMs(process.env.DASHBOARD_SESSION_TTL_MS);
    const expiresAt = new Date(nowMs + ttlMs);

    if (this.isPostgresMainDb()) {
      const { session, evicted } = await this.sessionRepository.manager.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock($1, $2)', [...POSTGRES_BROWSER_SESSION_LOCK_KEYS]);
        const repo = manager.getRepository(BrowserSession);
        const evictedVictims = await this.enforceSessionCaps(repo, apiKey.id, now, replacingTokenHash);
        const entity = repo.create({
          tokenHash,
          apiKeyId: apiKey.id,
          createdAt: now,
          expiresAt,
          revokedAt: null,
        });
        const saved = await repo.save(entity);
        return { session: saved, evicted: evictedVictims };
      });
      this.finalizeCapEvictions(evicted, true);
      return { token, session, ttlMs };
    }

    // No implicit transaction: on SQLite's shared connection its rollback would undo other callers' writes.
    // Track victims as each cap update commits so WS eviction and key-index invalidation still run if a later step throws.
    const evicted: Array<{ id: string; tokenHash?: string }> = [];
    let session: BrowserSession;
    try {
      await this.enforceSessionCaps(this.sessionRepository, apiKey.id, now, replacingTokenHash, evicted);
      const entity = this.sessionRepository.create({
        tokenHash,
        apiKeyId: apiKey.id,
        createdAt: now,
        expiresAt,
        revokedAt: null,
      });
      session = await this.sessionRepository.save(entity, { transaction: false });
    } catch (error) {
      this.finalizeCapEvictions(evicted, false);
      throw error;
    }
    this.finalizeCapEvictions(evicted, true);
    return { token, session, ttlMs };
  }

  private async enforceSessionCaps(
    repo: Repository<BrowserSession>,
    apiKeyId: string,
    now: Date,
    replacingTokenHash?: string,
    evicted: Array<{ id: string; tokenHash?: string }> = [],
  ): Promise<Array<{ id: string; tokenHash?: string }>> {
    const excludeReplacing = replacingTokenHash ? { tokenHash: Not(replacingTokenHash) } : {};
    const activeForKey = await repo.find({
      select: { id: true, tokenHash: true },
      where: { apiKeyId, revokedAt: IsNull(), expiresAt: MoreThan(now), ...excludeReplacing },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    if (activeForKey.length >= this.maxSessionsPerKey) {
      const victims = activeForKey.slice(0, activeForKey.length - this.maxSessionsPerKey + 1);
      const toEvict = victims.map(row => row.id);
      await repo.update({ id: In(toEvict), revokedAt: IsNull() }, { revokedAt: now });
      evicted.push(...victims);
    }

    const globalWhere = { revokedAt: IsNull(), expiresAt: MoreThan(now), ...excludeReplacing };
    let activeGlobal = await repo.count({ where: globalWhere });
    if (activeGlobal >= this.maxSessionsGlobal) {
      if (repo === this.sessionRepository) {
        await this.pruneExpired(now);
      } else {
        await this.pruneExpiredWithRepo(repo, now);
      }
      activeGlobal = await repo.count({ where: globalWhere });
      if (activeGlobal >= this.maxSessionsGlobal) {
        const excess = activeGlobal - this.maxSessionsGlobal + 1;
        const oldest = await repo.find({
          select: { id: true, tokenHash: true },
          where: globalWhere,
          order: { createdAt: 'ASC', id: 'ASC' },
          take: excess,
        });
        if (oldest.length > 0) {
          const ids = oldest.map(row => row.id);
          await repo.update({ id: In(ids), revokedAt: IsNull() }, { revokedAt: now });
          evicted.push(...oldest);
        }
      }
    }
    return evicted;
  }

  async validateSessionToken(
    rawToken: string,
    clientIp?: string,
    sessionId?: string,
    opts?: { recordUsage?: boolean },
  ): Promise<ValidatedBrowserSession> {
    const trimmed = rawToken?.trim();
    if (!trimmed) {
      throw new UnresolvedApiKeyException('Invalid session');
    }
    const tokenHash = hashBrowserSessionToken(trimmed, process.env.API_KEY_PEPPER);
    const session = await this.sessionRepository.findOne({ where: { tokenHash } });
    return this.verifySessionAndApiKey(session, clientIp, sessionId, opts);
  }

  async validateSessionById(
    browserSessionId: string,
    clientIp?: string,
    sessionId?: string,
    opts?: { recordUsage?: boolean },
  ): Promise<ValidatedBrowserSession> {
    const session = await this.sessionRepository.findOne({ where: { id: browserSessionId } });
    return this.verifySessionAndApiKey(session, clientIp, sessionId, opts);
  }

  /** Revoke the session behind a cookie token. Returns the session only when this call revoked it. */
  async revokeByToken(rawToken: string, options?: { evictSockets?: boolean }): Promise<BrowserSession | null> {
    const trimmed = rawToken?.trim();
    if (!trimmed) return null;
    const tokenHash = hashBrowserSessionToken(trimmed, process.env.API_KEY_PEPPER);
    const session = await this.sessionRepository.findOne({ where: { tokenHash } });
    if (!session) return null;
    let revoked = false;
    if (!session.revokedAt) {
      const result = await this.sessionRepository.update(
        { id: session.id, revokedAt: IsNull() },
        { revokedAt: new Date() },
      );
      revoked = Boolean(result.affected);
      this.notifyKeyIndex({ evictTokenHash: tokenHash });
    }
    if (options?.evictSockets !== false) {
      this.evictSessionSockets(session.id, 'logged_out');
    }
    return revoked ? session : null;
  }

  async revokeByApiKeyId(apiKeyId: string): Promise<void> {
    await this.sessionRepository.update({ apiKeyId, revokedAt: IsNull() }, { revokedAt: new Date() });
    this.notifyKeyIndex({ evictApiKeyId: apiKeyId });
  }

  async pruneExpired(now = new Date()): Promise<number> {
    return this.pruneExpiredWithRepo(this.sessionRepository, now);
  }

  private async pruneExpiredWithRepo(repo: Repository<BrowserSession>, now: Date): Promise<number> {
    const revokedCutoff = new Date(now.getTime() - REVOKED_RETENTION_MS);
    const expiredResult = await repo.delete({ expiresAt: LessThanOrEqual(now) });
    const revokedResult = await repo.delete({ revokedAt: LessThanOrEqual(revokedCutoff) });
    return (expiredResult.affected ?? 0) + (revokedResult.affected ?? 0);
  }

  private async verifySessionAndApiKey(
    session: BrowserSession | null,
    clientIp?: string,
    sessionId?: string,
    opts?: { recordUsage?: boolean },
  ): Promise<ValidatedBrowserSession> {
    if (!session) {
      throw new UnresolvedApiKeyException('Invalid session');
    }
    if (session.revokedAt !== null) {
      throw new UnresolvedApiKeyException('Session has been revoked');
    }
    if (!(session.expiresAt >= new Date())) {
      throw new UnresolvedApiKeyException('Session has expired');
    }
    const apiKey = await this.authService.validateApiKeyById(session.apiKeyId, clientIp, sessionId, opts);
    return { session, apiKey };
  }

  evictSessionSockets(browserSessionId: string, reason: 'logged_out' | 'revoked' | 'expired'): void {
    if (!this.moduleRef) return;
    try {
      const gateway = this.moduleRef.get(EventsGateway, { strict: false });
      gateway?.evictBrowserSession(browserSessionId, reason);
    } catch (error) {
      this.logger.warn(`Failed to evict WebSocket sockets for browser session ${browserSessionId}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
