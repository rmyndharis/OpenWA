import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, Post, Put, Req } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ApiErrorResponseDto } from '../../common/dto/api-error-response.dto';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { RequireRole, RequireUnscopedKey } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { EmailSettingsService } from './email-settings.service';
import { renderTestEmail, resolveDashboardUrl, resolveLogoSrc } from './email-template';
import { MailService } from './mail.service';
import {
  EmailSettingsResponseDto,
  TestEmailDto,
  TestEmailResponseDto,
  UpdateEmailSettingsDto,
} from './dto/email-settings.dto';
import { formatDateTimeID } from '../../common/utils/format-date-id';

/**
 * SMTP sys_pref endpoints. Deployment-wide configuration (no session dimension), so
 * every handler carries the same ADMIN + unscoped-key fence as GET /settings. The
 * stored password is write-only: responses expose passwordSet/passwordLast4 only.
 */
@ApiTags('settings')
@Controller('settings/email')
export class EmailSettingsController {
  constructor(
    private readonly emailSettingsService: EmailSettingsService,
    private readonly mailService: MailService,
    private readonly auditService: AuditService,
  ) {}

  private auditContext(req: Request): { ipAddress?: string; method?: string; path?: string } {
    return {
      ipAddress: (req as Request & { clientIp?: string }).clientIp ?? undefined,
      method: req.method,
      path: req.path,
    };
  }

  @Get()
  @RequireRole(ApiKeyRole.ADMIN)
  @RequireUnscopedKey()
  @ApiOperation({
    summary: 'Get effective email (SMTP) settings; env-overridden fields are marked',
    description:
      'Returns the SMTP settings actually used for sending: the stored row merged with environment ' +
      'overrides (`SMTP_*` / `EMAIL_ENABLED` win over stored values). Fields currently shadowed by the ' +
      'environment are listed in `envOverrides`. The password is never returned — only `passwordSet` ' +
      'and `passwordLast4`. Requires an unscoped ADMIN credential.',
  })
  @ApiResponse({
    status: 401,
    description:
      'Missing, invalid, revoked, or expired credential, or the credential is not allowed from this client IP or for this session.',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description:
      'Insufficient permissions: requires an ADMIN credential with no session scope; session-scoped keys are rejected on this route.',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 200,
    description: 'Effective settings (password never returned)',
    type: EmailSettingsResponseDto,
  })
  async get(): Promise<EmailSettingsResponseDto> {
    return EmailSettingsResponseDto.fromEffective(await this.emailSettingsService.getEffective());
  }

  @Put()
  @RequireRole(ApiKeyRole.ADMIN)
  @RequireUnscopedKey()
  @ApiOperation({
    summary: 'Update email (SMTP) settings (partial upsert; password write-only)',
    description:
      'Partially updates the stored SMTP settings: omitted fields keep their stored values, `null` ' +
      'clears a nullable field, and the password is write-only (omit to keep, `null` to clear, a string ' +
      'to replace). The save is refused when email would be enabled without a host anywhere (stored or ' +
      'via `SMTP_HOST`). Fields overridden by the environment are still stored but stay shadowed until ' +
      'the env var is removed. The response is the effective settings. Requires an unscoped ADMIN ' +
      'credential.',
  })
  @ApiBody({
    type: UpdateEmailSettingsDto,
    examples: {
      enableSmtp: {
        summary: 'Enable SMTP notifications',
        value: {
          enabled: true,
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          username: 'alerts@example.com',
          password: 'smtp-password',
          fromName: 'OpenWA',
          fromAddress: 'alerts@example.com',
          alertCooldownMinutes: 15,
        },
      },
      disableEmail: { summary: 'Disable email notifications', value: { enabled: false } },
    },
  })
  @ApiResponse({ status: 200, description: 'Saved effective settings', type: EmailSettingsResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, or email enabled without a host.',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 401,
    description:
      'Missing, invalid, revoked, or expired credential, or the credential is not allowed from this client IP or for this session.',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description:
      'Insufficient permissions: requires an ADMIN credential with no session scope; session-scoped keys are rejected on this route.',
    type: ApiErrorResponseDto,
  })
  async update(@Body() dto: UpdateEmailSettingsDto, @Req() req: Request): Promise<EmailSettingsResponseDto> {
    const effective = await this.emailSettingsService.upsert(dto);
    await this.auditService.logInfo(AuditAction.EMAIL_SETTINGS_UPDATED, {
      ...this.auditContext(req),
      // Field NAMES only — values (above all the password) never enter the audit trail.
      metadata: { fields: Object.keys(dto), enabled: effective.enabled },
    });
    return EmailSettingsResponseDto.fromEffective(effective);
  }

  @Post('test')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.ADMIN)
  @RequireUnscopedKey()
  @ApiOperation({
    summary: 'Send a test email through the configured SMTP server',
    description:
      'Sends the branded test email (text + HTML) to the given recipient through the effective SMTP ' +
      'settings, proving the configuration end to end. A disabled or unconfigured mail setup answers ' +
      '400 and an SMTP-level failure (DNS, auth, timeout) answers 502; both carry ' +
      '`{ ok: false, message }` with the password scrubbed from the message. A malformed recipient ' +
      'address is a validation 400 in the standard error shape. Requires an unscoped ADMIN credential.',
  })
  @ApiBody({
    type: TestEmailDto,
    examples: { testSend: { summary: 'Send a test email', value: { to: 'admin@example.com' } } },
  })
  @ApiResponse({ status: 200, description: 'Test email accepted by the SMTP server', type: TestEmailResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'Email disabled or not configured (`{ ok: false, message }`), or a validation failure in the standard error shape.',
    type: TestEmailResponseDto,
  })
  @ApiResponse({
    status: 401,
    description:
      'Missing, invalid, revoked, or expired credential, or the credential is not allowed from this client IP or for this session.',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description:
      'Insufficient permissions: requires an ADMIN credential with no session scope; session-scoped keys are rejected on this route.',
    type: ApiErrorResponseDto,
  })
  @ApiResponse({ status: 502, description: 'SMTP send failed (`{ ok: false, message }`)', type: TestEmailResponseDto })
  async test(@Body() dto: TestEmailDto, @Req() req: Request): Promise<TestEmailResponseDto> {
    const settings = await this.emailSettingsService.getEffective();
    const rendered = renderTestEmail({
      sentAtDisplay: formatDateTimeID(new Date()),
      dashboardUrl: resolveDashboardUrl(),
      logoSrc: resolveLogoSrc({ logoUrl: settings.logoUrl }),
    });
    const result = await this.mailService.send(dto.to, rendered.subject, rendered.text, { html: rendered.html });

    if (!result.ok) {
      await this.auditService.logWarn(AuditAction.EMAIL_TEST_FAILED, {
        ...this.auditContext(req),
        metadata: { failureKind: result.failureKind },
        errorMessage: result.message,
      });
      const status = result.failureKind === 'send_failed' ? HttpStatus.BAD_GATEWAY : HttpStatus.BAD_REQUEST;
      throw new HttpException({ ok: false, message: result.message }, status);
    }

    await this.auditService.logInfo(AuditAction.EMAIL_TEST_SENT, {
      ...this.auditContext(req),
      metadata: {},
    });
    return { ok: true, message: result.message };
  }
}
