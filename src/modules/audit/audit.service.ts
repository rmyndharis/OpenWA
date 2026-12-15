import { BadRequestException, Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThan, In } from 'typeorm';
import { AuditLog, AuditAction, AuditSeverity } from './entities/audit-log.entity';
import { ApiKey } from '../auth/entities/api-key.entity';
import { createLogger } from '../../common/services/logger.service';
import { getRequestId, getRequestActor } from '../../common/services/request-context';
import { resolveSessionScope } from '../../common/security/session-scope';
import { pruneInBatches } from '../../common/utils/batched-prune';
import { MAX_RETENTION_DAYS, resolveSignedIntEnv } from '../../common/utils/env-int';

/** Upper bound on a single audit-log page, so a large `limit` can't load the whole table at once. */
export const MAX_AUDIT_PAGE_SIZE = 200;

/**
 * Text columns are cut to these lengths before they are stored. All except errorMessage match the
 * entity's varchar lengths (enforced strictly by PostgreSQL as SQLSTATE 22001, ignored by SQLite);
 * errorMessage is a text column with no declared bound.
 */
const MAX_API_KEY_ID_LENGTH = 36;
const MAX_API_KEY_NAME_LENGTH = 100;
const MAX_SESSION_ID_LENGTH = 36;
const MAX_SESSION_NAME_LENGTH = 100;
const MAX_IP_ADDRESS_LENGTH = 45;
const MAX_USER_AGENT_LENGTH = 500;
const MAX_METHOD_LENGTH = 10;
const MAX_PATH_LENGTH = 500;
const MAX_ERROR_MESSAGE_LENGTH = 1000;

const clampText = (value: string | undefined, max: number): string | null =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;

interface AuditContext {
  apiKey?: ApiKey;
  sessionId?: string;
  sessionName?: string;
  ipAddress?: string;
  userAgent?: string;
  method?: string;
  path?: string;
  statusCode?: number;
  metadata?: Record<string, unknown>;
  errorMessage?: string;
}

export interface AuditQueryOptions {
  action?: AuditAction;
  apiKeyId?: string;
  sessionId?: string;
  severity?: AuditSeverity;
  limit?: number;
  offset?: number;
}

@Injectable()
export class AuditService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('AuditService');
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(
    @InjectRepository(AuditLog, 'main')
    private readonly auditRepository: Repository<AuditLog>,
  ) {}

  /**
   * Periodically prune audit logs older than AUDIT_RETENTION_DAYS (default 90; set <= 0 to disable).
   * Runs once at startup, then daily. Without this the audit_logs table grows without bound — the
   * existing cleanup() method was never scheduled or called anywhere.
   */
  onModuleInit(): void {
    const retentionDays = Math.min(
      MAX_RETENTION_DAYS,
      Math.max(0, resolveSignedIntEnv(process.env.AUDIT_RETENTION_DAYS, 90)),
    );
    if (retentionDays <= 0) {
      this.logger.log('Audit-log retention disabled (AUDIT_RETENTION_DAYS <= 0)');
      return;
    }
    const runCleanup = (): void => {
      this.cleanup(retentionDays)
        .then(n => {
          if (n > 0) this.logger.log(`Pruned ${n} audit log(s) older than ${retentionDays} day(s)`);
        })
        .catch(err => this.logger.error('Audit-log cleanup failed', err instanceof Error ? err.stack : String(err)));
    };
    runCleanup(); // prune once at startup
    this.cleanupTimer = setInterval(runCleanup, 24 * 60 * 60 * 1000);
    this.cleanupTimer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
  }

  async log(
    action: AuditAction,
    context: AuditContext = {},
    severity: AuditSeverity = AuditSeverity.INFO,
  ): Promise<AuditLog | null> {
    // Stamp the active request id into metadata so an audit row traces back to the same request as
    // the log lines. Absent outside a request scope (so no metadata blob is created for worker/cron).
    const requestId = getRequestId();
    // Auto-attribute the row to the resolved API key + client IP from the per-request async context
    // when the call site didn't pass them explicitly. Most call sites fire from deep services that
    // legitimately don't have the key in scope; without this the apiKey/ipAddress columns are always
    // blank, defeating the audit trail. Explicit context values still win (e.g. a worker that stamps
    // a system key, or the AUTH_FAILED case which only has an IP).
    const actor = getRequestActor();
    const apiKeyId = context.apiKey?.id ?? actor?.apiKeyId;
    const apiKeyName = context.apiKey?.name ?? actor?.apiKeyName;
    const ipAddress = context.ipAddress ?? actor?.ipAddress;
    const metadata =
      context.metadata || requestId ? { ...(context.metadata ?? {}), ...(requestId ? { requestId } : {}) } : null;
    const auditLog = this.auditRepository.create({
      action,
      severity,
      apiKeyId: clampText(apiKeyId, MAX_API_KEY_ID_LENGTH),
      apiKeyName: clampText(apiKeyName, MAX_API_KEY_NAME_LENGTH),
      sessionId: clampText(context.sessionId, MAX_SESSION_ID_LENGTH),
      sessionName: clampText(context.sessionName, MAX_SESSION_NAME_LENGTH),
      ipAddress: clampText(ipAddress, MAX_IP_ADDRESS_LENGTH),
      userAgent: clampText(context.userAgent, MAX_USER_AGENT_LENGTH),
      method: clampText(context.method, MAX_METHOD_LENGTH),
      path: clampText(context.path, MAX_PATH_LENGTH),
      statusCode: context.statusCode || null,
      metadata,
      errorMessage: clampText(context.errorMessage, MAX_ERROR_MESSAGE_LENGTH),
    });

    // Audit logging is best-effort: a failed insert must never turn a succeeded operation into a 500
    // (callers await this after the primary side-effect). Log and swallow. No implicit transaction: on SQLite's
    // shared connection the rollback of a failed insert would undo other callers' writes.
    try {
      return await this.auditRepository.save(auditLog, { transaction: false });
    } catch (error) {
      this.logger.error(
        `Failed to write audit log for ${String(action)}`,
        error instanceof Error ? error.stack : String(error),
        { action: String(action) },
      );
      return null;
    }
  }

  async logInfo(action: AuditAction, context: AuditContext = {}): Promise<AuditLog | null> {
    return this.log(action, context, AuditSeverity.INFO);
  }

  async logWarn(action: AuditAction, context: AuditContext = {}): Promise<AuditLog | null> {
    return this.log(action, context, AuditSeverity.WARN);
  }

  async findAll(
    options: AuditQueryOptions = {},
    allowedSessions?: string[] | null,
  ): Promise<{
    data: AuditLog[];
    total: number;
  }> {
    const where: Record<string, unknown> = {};

    if (options.action) where.action = options.action;
    if (options.apiKeyId !== undefined) {
      if (typeof options.apiKeyId !== 'string' || options.apiKeyId.includes('\0')) {
        throw new BadRequestException('apiKeyId must be a single string without NUL bytes');
      }
      if (options.apiKeyId) where.apiKeyId = options.apiKeyId;
    }
    if (
      options.sessionId !== undefined &&
      (typeof options.sessionId !== 'string' || options.sessionId.includes('\0'))
    ) {
      throw new BadRequestException('sessionId must be a single string without NUL bytes');
    }
    // The calling key's allowedSessions is authoritative; the query sessionId may only narrow within it.
    // Without this, a session-scoped ADMIN key reads every tenant's rows (no param => where.sessionId
    // unset => all), because the ApiKeyGuard fence only inspects route params, not the query string.
    const sessionScope = resolveSessionScope(allowedSessions, options.sessionId);
    if (sessionScope !== null) {
      if (sessionScope.length === 0) return { data: [], total: 0 }; // requested session outside the key's scope
      where.sessionId = In(sessionScope);
    }
    if (options.severity) where.severity = options.severity;

    // Clamp the page size so an arbitrarily large `limit` can't load the whole table into one response.
    const requested = options.limit && options.limit > 0 ? options.limit : 50;
    const take = Math.min(requested, MAX_AUDIT_PAGE_SIZE);

    const [data, total] = await this.auditRepository.findAndCount({
      where,
      // createdAt has one-second precision, so rows written in the same second tie; the unique id gives
      // them one fixed order, or separate LIMIT/OFFSET pages could repeat one row and skip another.
      order: { createdAt: 'DESC', id: 'DESC' },
      take,
      // Bound the skip to [0, MAX_SAFE_INTEGER]: a negative offset (e.g. from an unvalidated `?offset=-5`)
      // would otherwise reach the query driver verbatim, and the driver refuses an OFFSET of 2^63 or more
      // as a 500, where any offset past the last row is just an empty page.
      skip: options.offset && options.offset > 0 ? Math.min(options.offset, Number.MAX_SAFE_INTEGER) : 0,
    });

    return { data, total };
  }

  /** Delete rows older than the window, a batch at a time. Returns the number removed. */
  async cleanup(olderThanDays = 30): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - olderThanDays);

    return pruneInBatches({
      repository: this.auditRepository,
      where: { createdAt: LessThan(cutoffDate) },
      stopped: () => this.stopped,
    });
  }
}
