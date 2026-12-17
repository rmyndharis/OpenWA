import { Injectable } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { createLogger } from '../../common/services/logger.service';
import { EffectiveEmailSettings, EmailSettingsService } from './email-settings.service';
import { resolveLogo } from './email-template';

export interface MailSendOptions {
  /** Branded HTML part; sent as multipart/alternative alongside the text part. */
  html?: string;
}

export type MailFailureKind = 'disabled' | 'not_configured' | 'send_failed';

export interface MailSendResult {
  ok: boolean;
  /** Human-readable outcome. Never contains the SMTP password. */
  message: string;
  /** Present only when ok=false; lets the test endpoint map disabled/config to 400 and SMTP failures to 502. */
  failureKind?: MailFailureKind;
}

/**
 * SMTP sender over the effective email settings. `send` NEVER throws: every failure —
 * disabled, unconfigured, DNS, auth, timeout — comes back as a result value, so alert
 * paths can fire-and-forget without a mail outage ever disturbing session handling.
 * A fresh transport is built per send (volume is alert-scale, and settings edits then
 * apply immediately with no cache to invalidate).
 */
@Injectable()
export class MailService {
  private readonly logger = createLogger('MailService');

  constructor(private readonly emailSettingsService: EmailSettingsService) {}

  async send(
    to: string | string[],
    subject: string,
    text: string,
    options: MailSendOptions = {},
  ): Promise<MailSendResult> {
    const recipients = (Array.isArray(to) ? to : [to]).filter(address => address.trim() !== '');
    if (recipients.length === 0) {
      return { ok: false, message: 'No recipient address given', failureKind: 'not_configured' };
    }

    let settings: EffectiveEmailSettings;
    try {
      settings = await this.emailSettingsService.getEffective();
    } catch (error) {
      this.logger.warn('Could not load email settings for send', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, message: 'Email settings could not be loaded', failureKind: 'not_configured' };
    }

    if (!settings.enabled) {
      return { ok: false, message: 'Email notifications are not enabled', failureKind: 'disabled' };
    }
    if (!settings.host) {
      return { ok: false, message: 'SMTP host is not configured', failureKind: 'not_configured' };
    }
    const fromAddress = settings.fromAddress ?? settings.username;
    if (!fromAddress) {
      return {
        ok: false,
        message: 'Sender address is not configured (set fromAddress or username)',
        failureKind: 'not_configured',
      };
    }

    try {
      // Some deployments can only reach the internet through an HTTP CONNECT
      // egress proxy (direct TCP to the SMTP port is blackholed, surfacing as
      // nodemailer's "Greeting never received"). Nodemailer tunnels SMTP over
      // an http(s) proxy natively when given `proxy`; honour the standard
      // proxy env vars, with SMTP_PROXY_URL as an explicit override. Unset
      // (the normal self-hosted case) keeps the direct connection.
      const proxy = process.env.SMTP_PROXY_URL || process.env.HTTPS_PROXY || process.env.https_proxy || undefined;
      const transport = nodemailer.createTransport({
        host: settings.host,
        port: settings.port,
        secure: settings.secure,
        ...(proxy ? { proxy } : {}),
        auth: settings.username ? { user: settings.username, pass: settings.password ?? '' } : undefined,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
      const from = settings.fromName ? `"${settings.fromName.replace(/"/g, "'")}" <${fromAddress}>` : fromAddress;
      // Balanced multipart: the HTML part always travels with the full text
      // part (never image-only). The brand logo rides as a small inline CID
      // attachment when the HTML references its cid (hosted-logo HTML has
      // no cid reference and attaches nothing). The disposition MUST be
      // inline: nodemailer defaults attachments to "attachment", which
      // makes Gmail hide the header logo and list the PNG as a separate
      // downloadable file instead of rendering it in the body.
      const logoCandidate = options.html?.includes('cid:') ? resolveLogo() : null;
      const logo = logoCandidate && options.html?.includes(`cid:${logoCandidate.cid}`) ? logoCandidate : null;
      const info = await transport.sendMail({
        from,
        to: recipients,
        subject,
        text,
        ...(options.html ? { html: options.html } : {}),
        ...(logo
          ? {
              attachments: [
                {
                  filename: logo.filename,
                  content: logo.content,
                  contentType: logo.contentType,
                  cid: logo.cid,
                  contentDisposition: 'inline' as const,
                },
              ],
            }
          : {}),
        // A real List-Unsubscribe (mailto to the sender) is a positive
        // legitimacy signal for mailbox providers and gives recipients a
        // working opt-out path. List-Unsubscribe-Post (one-click) is only
        // valid with an HTTPS endpoint, which this deployment does not
        // expose, so it is deliberately not sent.
        headers: { 'List-Unsubscribe': `<mailto:${fromAddress}?subject=unsubscribe>` },
      });
      this.logger.log('Email sent', { recipients: recipients.length, subject, messageId: info.messageId });
      return { ok: true, message: `Email sent to ${recipients.join(', ')}` };
    } catch (error) {
      const message = this.safeErrorMessage(error, settings.password);
      this.logger.warn('Email send failed', { recipients: recipients.length, subject, error: message });
      return { ok: false, message, failureKind: 'send_failed' };
    }
  }

  /**
   * Error text safe to return to an admin and to log: the SMTP password is scrubbed if
   * it somehow appears (nodemailer does not echo credentials, but a server banner could),
   * and the text is capped so a verbose server reply cannot flood a response.
   */
  private safeErrorMessage(error: unknown, password: string | null): string {
    let message = error instanceof Error ? error.message : String(error);
    if (password) {
      message = message.split(password).join('***');
    }
    message = message.replace(/\s+/g, ' ').trim();
    if (message.length > 300) message = `${message.slice(0, 297)}...`;
    return message || 'SMTP send failed';
  }
}
