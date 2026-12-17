import { Injectable, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { User } from '../auth/entities/user.entity';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { EmailSettingsService } from './email-settings.service';
import { renderDisconnectAlertEmail, resolveDashboardUrl, resolveLogoSrc } from './email-template';
import { MailService } from './mail.service';
import { AlertStateService } from './alert-state.service';
import { ALERT_STATE_KINDS } from './entities/session-alert-state.entity';
import { formatDateTimeID } from '../../common/utils/format-date-id';

/** How long an intentional-stop mark suppresses the alert for its disconnect transition. */
export const INTENTIONAL_MARK_TTL_MS = 5 * 60 * 1000;

/**
 * Email alert when a WhatsApp session drops unexpectedly.
 *
 * Called fire-and-forget from SessionStatusBroadcaster on every ACTUAL (de-duped)
 * transition into DISCONNECTED or FAILED. Recipients are the active users with an email
 * whose allowedSessions contains the session (the ownership model — sessions carry no
 * owner column); when no scoped owner has an email, active ADMIN users with an email
 * are the fallback. Deliberate stops (stop/logout/forceKill/delete/shutdown) call
 * markIntentional first, and maybeAlert consumes that one-shot mark instead of mailing.
 * A per-session cooldown (alertCooldownMinutes) bounds repeats while a session flaps.
 *
 * Cooldown and intentional marks persist in the main DB (AlertStateService) with an
 * in-memory write-through cache in front: reads hit the cache first and fall back to
 * the DB, so a restart neither resets a cooldown nor forgets a deliberate stop, while
 * the common same-process path stays write-light. The one residual window is a crash
 * between markIntentional and its DB write landing (milliseconds).
 */
@Injectable()
export class DisconnectAlertService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = createLogger('DisconnectAlertService');
  /** sessionId → expiry timestamp (ms) of a deliberate-stop mark (cache over the DB row). */
  private readonly intentionalMarks = new Map<string, number>();
  /** sessionId → timestamp (ms) of the last alert attempt that reached sending (cache). */
  private readonly lastAlertAt = new Map<string, number>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly mailService: MailService,
    private readonly emailSettingsService: EmailSettingsService,
    @InjectRepository(User, 'main')
    private readonly userRepository: Repository<User>,
    @InjectRepository(Session, 'data')
    private readonly sessionRepository: Repository<Session>,
    @Optional()
    private readonly auditService?: AuditService,
    @Optional()
    private readonly alertState?: AlertStateService,
  ) {}

  onApplicationBootstrap(): void {
    // Prune expired marks / stale cooldown anchors periodically (unref'd; never keeps
    // the process alive). Also runs once shortly after boot via the first tick.
    this.cleanupTimer = setInterval(() => {
      void this.alertState?.cleanupExpired();
    }, 10 * 60_000);
    this.cleanupTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  /**
   * Mark the next disconnect transition of this session as deliberate (operator stop,
   * logout, force-kill, delete, shutdown). One-shot: maybeAlert consumes the mark.
   */
  markIntentional(sessionId: string): void {
    this.intentionalMarks.set(sessionId, Date.now() + INTENTIONAL_MARK_TTL_MS);
    // Persist alongside the cache so the mark survives a restart inside its TTL.
    void this.alertState?.markIntentional(sessionId, INTENTIONAL_MARK_TTL_MS);
  }

  /**
   * Alert on a transition into DISCONNECTED/FAILED. Never throws and never blocks the
   * caller beyond its own awaits (the broadcaster voids the promise).
   */
  async maybeAlert(sessionId: string, status: SessionStatus): Promise<void> {
    try {
      if (status !== SessionStatus.DISCONNECTED && status !== SessionStatus.FAILED) return;

      if (await this.consumeIntentionalMark(sessionId)) {
        this.logger.debug('Disconnect alert suppressed: intentional stop', { sessionId, status });
        return;
      }

      const settings = await this.emailSettingsService.getEffective();
      if (!settings.enabled) {
        this.logger.debug('Disconnect alert skipped: email disabled', { sessionId, status });
        return;
      }

      const cooldownMs = settings.alertCooldownMinutes * 60_000;
      const last = await this.lastAlertAtMs(sessionId);
      if (cooldownMs > 0 && last !== undefined && Date.now() - last < cooldownMs) {
        this.logger.debug('Disconnect alert suppressed: cooldown', { sessionId, status });
        return;
      }

      const session = await this.sessionRepository.findOne({ where: { id: sessionId } });
      if (!session) {
        this.logger.debug('Disconnect alert skipped: session no longer exists', { sessionId, status });
        return;
      }

      const recipients = await this.resolveRecipients(sessionId);
      if (recipients.length === 0) {
        this.logger.debug('Disconnect alert skipped: no recipient with an email', { sessionId, status });
        return;
      }

      // Stamp the cooldown at attempt time: a flapping session against a broken SMTP
      // server must not retry on every transition for the whole cooldown window.
      this.lastAlertAt.set(sessionId, Date.now());
      await this.alertState?.stampAlert(sessionId, ALERT_STATE_KINDS.DISCONNECT_COOLDOWN);

      const { subject, text, html } = this.composeEmail(
        session,
        status,
        settings.alertCooldownMinutes,
        settings.logoUrl,
      );
      let sent = 0;
      let lastFailure: string | undefined;
      for (const recipient of recipients) {
        const result = await this.mailService.send(recipient, subject, text, { html });
        if (result.ok) sent += 1;
        else lastFailure = result.message;
      }

      if (sent > 0) {
        this.logger.log('Disconnect alert email sent', { sessionId, status, recipients: sent });
        void this.auditService?.logInfo(AuditAction.SESSION_DISCONNECT_ALERT_SENT, {
          sessionId,
          sessionName: session.name,
          metadata: { status, recipients: sent },
        });
      }
      if (lastFailure !== undefined) {
        this.logger.warn('Disconnect alert email failed', { sessionId, status, error: lastFailure });
        void this.auditService?.logWarn(AuditAction.SESSION_DISCONNECT_ALERT_FAILED, {
          sessionId,
          sessionName: session.name,
          metadata: { status, recipients: recipients.length - sent },
          errorMessage: lastFailure,
        });
      }
    } catch (error) {
      // An alert failure must never disturb session handling.
      this.logger.warn('Disconnect alert failed unexpectedly', {
        sessionId,
        status,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** True (once) when a live intentional mark covers this transition (cache, then DB). */
  private async consumeIntentionalMark(sessionId: string): Promise<boolean> {
    const expiresAt = this.intentionalMarks.get(sessionId);
    if (expiresAt !== undefined) {
      this.intentionalMarks.delete(sessionId);
      // Keep the DB row in sync: a consumed mark must not suppress a later transition
      // after a restart.
      await this.alertState?.consumeIntentionalMark(sessionId);
      return Date.now() <= expiresAt;
    }
    return (await this.alertState?.consumeIntentionalMark(sessionId)) ?? false;
  }

  /** Cooldown anchor from the cache, falling back to the persisted row after a restart. */
  private async lastAlertAtMs(sessionId: string): Promise<number | undefined> {
    const cached = this.lastAlertAt.get(sessionId);
    if (cached !== undefined) return cached;
    const persisted = await this.alertState?.lastAlertAt(sessionId, ALERT_STATE_KINDS.DISCONNECT_COOLDOWN);
    if (persisted !== undefined) this.lastAlertAt.set(sessionId, persisted);
    return persisted;
  }

  /**
   * Active users with an email whose allowedSessions contains the session; if none,
   * active ADMIN users with an email. An unrestricted (null/empty) allowedSessions is
   * NOT ownership of every session here — the fallback is what covers those operators.
   */
  /** Recipients for a session-scoped alert (shared with the failure-rate alert). */
  async resolveAlertRecipients(sessionId: string): Promise<string[]> {
    return this.resolveRecipients(sessionId);
  }

  private async resolveRecipients(sessionId: string): Promise<string[]> {
    const activeUsers = await this.userRepository.find({ where: { isActive: true } });
    const withEmail = activeUsers.filter(user => user.email);
    const owners = withEmail.filter(user => user.allowedSessions?.includes(sessionId));
    const chosen = owners.length > 0 ? owners : withEmail.filter(user => user.role === ApiKeyRole.ADMIN);
    return chosen.map(user => user.email as string);
  }

  private composeEmail(
    session: Session,
    status: SessionStatus,
    cooldownMinutes: number,
    logoUrl: string | null,
  ): { subject: string; text: string; html: string } {
    const now = new Date();
    const timeZone = 'Asia/Jakarta';
    return renderDisconnectAlertEmail({
      sessionName: session.name,
      phone: session.phone,
      status: status === SessionStatus.FAILED ? 'failed' : 'disconnected',
      localTime: formatDateTimeID(now),
      timeZone,
      utcTime: now
        .toISOString()
        .replace('T', ' ')
        .replace(/\.\d+Z$/, ' UTC'),
      reason: session.lastDisconnectReason,
      cooldownMinutes,
      dashboardUrl: resolveDashboardUrl(),
      logoSrc: resolveLogoSrc({ logoUrl }),
    });
  }
}
