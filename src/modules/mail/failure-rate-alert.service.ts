import { Injectable, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { Session } from '../session/entities/session.entity';
import { AlertStateService } from './alert-state.service';
import { DisconnectAlertService } from './disconnect-alert.service';
import { EmailSettingsService } from './email-settings.service';
import { renderFailureRateAlertEmail, resolveDashboardUrl, resolveLogoSrc } from './email-template';
import { ALERT_STATE_KINDS } from './entities/session-alert-state.entity';
import { MailService } from './mail.service';
import { formatDateTimeID } from '../../common/utils/format-date-id';

/** How often the failure rate is evaluated. */
export const FAILURE_RATE_TICK_MS = 60_000;

export interface SessionFailureRate {
  sessionId: string;
  attempts: number;
  failed: number;
  failurePercent: number;
}

/**
 * Pure threshold decision (unit-tested): a session alerts only with enough volume
 * (minAttempts, so one failure can never alert) and a failure percentage at or above
 * the configured threshold.
 */
export function exceedsFailureThreshold(
  rate: Pick<SessionFailureRate, 'attempts' | 'failurePercent'>,
  thresholdPercent: number,
  minAttempts: number,
): boolean {
  return rate.attempts >= minAttempts && rate.failurePercent >= thresholdPercent;
}

/**
 * Periodic send failure-rate alert. Every tick, per session, the trailing window's
 * outgoing attempts (sent/delivered/read + failed rows, by message createdAt) are
 * aggregated; a session at/above the configured failure percentage with at least the
 * configured minimum volume emails its scoped owners (same recipients as the
 * disconnect alert), bounded by a persisted per-session cooldown. Settings live in
 * Email Settings (failureAlert*); the alert is off until armed there. Never throws.
 */
@Injectable()
export class FailureRateAlertService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = createLogger('FailureRateAlertService');
  private timer: NodeJS.Timeout | null = null;
  private evaluating = false;

  constructor(
    private readonly mailService: MailService,
    private readonly emailSettingsService: EmailSettingsService,
    private readonly disconnectAlertService: DisconnectAlertService,
    @InjectRepository(Message, 'data')
    private readonly messageRepository: Repository<Message>,
    @InjectRepository(Session, 'data')
    private readonly sessionRepository: Repository<Session>,
    @Optional()
    private readonly alertState?: AlertStateService,
    @Optional()
    private readonly auditService?: AuditService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      void this.evaluate();
    }, FAILURE_RATE_TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One evaluation pass; exposed for tests. Re-entrancy-guarded, never throws. */
  async evaluate(now: Date = new Date()): Promise<void> {
    if (this.evaluating) return;
    this.evaluating = true;
    try {
      const settings = await this.emailSettingsService.getEffective();
      if (!settings.enabled || !settings.failureAlertEnabled) return;

      const windowStart = new Date(now.getTime() - settings.failureAlertWindowMinutes * 60_000);
      const rates = await this.loadRates(windowStart);
      for (const rate of rates) {
        if (!exceedsFailureThreshold(rate, settings.failureAlertThresholdPercent, settings.failureAlertMinAttempts)) {
          continue;
        }
        await this.maybeAlertSession(rate, settings, now);
      }
    } catch (error) {
      this.logger.warn('Failure-rate evaluation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.evaluating = false;
    }
  }

  /** Per-session attempts/failures in the window (outgoing rows that reached an outcome). */
  private async loadRates(windowStart: Date): Promise<SessionFailureRate[]> {
    const raw = await this.messageRepository
      .createQueryBuilder('m')
      .select('m.sessionId', 'sessionId')
      .addSelect('COUNT(*)', 'attempts')
      .addSelect(`SUM(CASE WHEN m.status = '${MessageStatus.FAILED}' THEN 1 ELSE 0 END)`, 'failed')
      .where('m.direction = :direction', { direction: MessageDirection.OUTGOING })
      .andWhere('m.createdAt >= :windowStart', { windowStart })
      .andWhere('m.status IN (:...statuses)', {
        statuses: [MessageStatus.SENT, MessageStatus.DELIVERED, MessageStatus.READ, MessageStatus.FAILED],
      })
      .groupBy('m.sessionId')
      .getRawMany<{ sessionId: string; attempts: string; failed: string }>();
    return raw.map(row => {
      const attempts = parseInt(row.attempts || '0');
      const failed = parseInt(row.failed || '0');
      return {
        sessionId: row.sessionId,
        attempts,
        failed,
        failurePercent: attempts > 0 ? (failed / attempts) * 100 : 0,
      };
    });
  }

  private async maybeAlertSession(
    rate: SessionFailureRate,
    settings: Awaited<ReturnType<EmailSettingsService['getEffective']>>,
    now: Date,
  ): Promise<void> {
    const cooldownMs = settings.failureAlertCooldownMinutes * 60_000;
    if (
      this.alertState &&
      (await this.alertState.isCoolingDown(rate.sessionId, ALERT_STATE_KINDS.FAILURE_RATE_COOLDOWN, cooldownMs, now))
    ) {
      this.logger.debug('Failure-rate alert suppressed: cooldown', { sessionId: rate.sessionId });
      return;
    }

    const session = await this.sessionRepository.findOne({ where: { id: rate.sessionId } });
    if (!session) return;
    const recipients = await this.disconnectAlertService.resolveAlertRecipients(rate.sessionId);
    if (recipients.length === 0) {
      this.logger.debug('Failure-rate alert skipped: no recipient with an email', { sessionId: rate.sessionId });
      return;
    }

    // Stamp at attempt time (persisted): a broken SMTP server must not retry every tick.
    await this.alertState?.stampAlert(rate.sessionId, ALERT_STATE_KINDS.FAILURE_RATE_COOLDOWN, now);

    const timeZone = 'Asia/Jakarta';
    const { subject, text, html } = renderFailureRateAlertEmail({
      sessionName: session.name,
      phone: session.phone,
      failurePercent: rate.failurePercent,
      thresholdPercent: settings.failureAlertThresholdPercent,
      failed: rate.failed,
      attempts: rate.attempts,
      windowMinutes: settings.failureAlertWindowMinutes,
      localTime: formatDateTimeID(now),
      timeZone,
      utcTime: now
        .toISOString()
        .replace('T', ' ')
        .replace(/\.\d+Z$/, ' UTC'),
      cooldownMinutes: settings.failureAlertCooldownMinutes,
      dashboardUrl: resolveDashboardUrl(),
      logoSrc: resolveLogoSrc({ logoUrl: settings.logoUrl }),
    });

    let sent = 0;
    let lastFailure: string | undefined;
    for (const recipient of recipients) {
      const result = await this.mailService.send(recipient, subject, text, { html });
      if (result.ok) sent += 1;
      else lastFailure = result.message;
    }
    if (sent > 0) {
      this.logger.log('Failure-rate alert email sent', {
        sessionId: rate.sessionId,
        failurePercent: rate.failurePercent,
        recipients: sent,
      });
      void this.auditService?.logInfo(AuditAction.SESSION_FAILURE_RATE_ALERT_SENT, {
        sessionId: rate.sessionId,
        sessionName: session.name,
        metadata: {
          failurePercent: Math.round(rate.failurePercent * 10) / 10,
          failed: rate.failed,
          attempts: rate.attempts,
          recipients: sent,
        },
      });
    }
    if (lastFailure !== undefined) {
      this.logger.warn('Failure-rate alert email failed', { sessionId: rate.sessionId, error: lastFailure });
      void this.auditService?.logWarn(AuditAction.SESSION_FAILURE_RATE_ALERT_FAILED, {
        sessionId: rate.sessionId,
        sessionName: session.name,
        metadata: { recipients: recipients.length - sent },
        errorMessage: lastFailure,
      });
    }
  }
}
