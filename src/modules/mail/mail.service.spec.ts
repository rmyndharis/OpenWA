import * as nodemailer from 'nodemailer';
import { MailService } from './mail.service';
import { EffectiveEmailSettings } from './email-settings.service';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(),
}));

const createTransportMock = nodemailer.createTransport as jest.Mock;

function settings(overrides: Partial<EffectiveEmailSettings> = {}): EffectiveEmailSettings {
  return {
    enabled: true,
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    username: 'alerts@example.com',
    password: 'smtp-secret-42',
    fromName: 'OpenWA',
    fromAddress: 'alerts@example.com',
    alertCooldownMinutes: 15,
    logoUrl: null,
    failureAlertEnabled: false,
    failureAlertThresholdPercent: 20,
    failureAlertWindowMinutes: 60,
    failureAlertMinAttempts: 10,
    failureAlertCooldownMinutes: 60,
    envOverrides: [],
    ...overrides,
  };
}

describe('MailService', () => {
  const sendMail = jest.fn();
  const settingsService = { getEffective: jest.fn() };
  let service: MailService;

  beforeEach(() => {
    jest.clearAllMocks();
    createTransportMock.mockReturnValue({ sendMail });
    sendMail.mockResolvedValue({ messageId: '<msg-1@example.com>' });
    settingsService.getEffective.mockResolvedValue(settings());
    service = new MailService(settingsService as never);
  });

  it('sends through a nodemailer transport built from the effective settings', async () => {
    const result = await service.send('admin@example.com', '[OpenWA] Tes', 'Isi email');

    expect(result.ok).toBe(true);
    expect(createTransportMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'smtp.example.com',
        port: 587,
        secure: false,
        auth: { user: 'alerts@example.com', pass: 'smtp-secret-42' },
      }),
    );
    expect(sendMail).toHaveBeenCalledWith({
      from: '"OpenWA" <alerts@example.com>',
      to: ['admin@example.com'],
      subject: '[OpenWA] Tes',
      text: 'Isi email',
      headers: { 'List-Unsubscribe': '<mailto:alerts@example.com?subject=unsubscribe>' },
    });
  });

  it('tunnels SMTP through the egress proxy from env when one is configured', async () => {
    const saved = { ...process.env };
    process.env.SMTP_PROXY_URL = 'http://proxy.example.com:3128';
    try {
      const result = await service.send('admin@example.com', 's', 't');
      expect(result.ok).toBe(true);
      expect(createTransportMock).toHaveBeenCalledWith(
        expect.objectContaining({ proxy: 'http://proxy.example.com:3128' }),
      );
    } finally {
      process.env = saved;
    }
  });

  it('sends balanced multipart with the CID logo attachment when html is given', async () => {
    const html = '<p>Halo</p><img src="cid:goffi-beacon-logo" alt="Goffi Beacon logo" />';
    const result = await service.send('admin@example.com', 's', 'Halo teks', { html });

    expect(result.ok).toBe(true);
    const calls = sendMail.mock.calls as unknown as Array<
      [
        {
          text: string;
          html?: string;
          attachments?: Array<{
            cid?: string;
            filename?: string;
            contentType?: string;
            contentDisposition?: string;
          }>;
          headers?: Record<string, string>;
        },
      ]
    >;
    const call = calls[0][0];
    expect(call.text).toBe('Halo teks');
    expect(call.html).toBe(html);
    expect(call.headers?.['List-Unsubscribe']).toBe('<mailto:alerts@example.com?subject=unsubscribe>');
    // The logo asset ships with the repo dashboard, so the CID attachment is present.
    // It MUST be inline: the default "attachment" disposition makes Gmail
    // hide the header logo and list the PNG as a separate download.
    expect(call.attachments).toEqual([
      expect.objectContaining({
        cid: 'goffi-beacon-logo',
        filename: 'goffi-beacon-logo.png',
        contentType: 'image/png',
        contentDisposition: 'inline',
      }),
    ]);
    // The attachment cid matches the cid referenced by the HTML exactly.
    expect(html).toContain(`cid:${call.attachments?.[0].cid}`);
  });

  it('attaches nothing when the HTML uses a hosted logo URL', async () => {
    const html = '<p>Halo</p><img src="https://wa.example.com/goffi-beacon-logo.png" alt="Goffi Beacon logo" />';
    const result = await service.send('admin@example.com', 's', 'Halo teks', { html });

    expect(result.ok).toBe(true);
    const call = (sendMail.mock.calls as unknown as Array<[{ attachments?: unknown }]>)[0][0];
    expect(call.attachments).toBeUndefined();
  });

  it('falls back to the username as sender and omits auth without a username', async () => {
    settingsService.getEffective.mockResolvedValue(settings({ fromAddress: null, fromName: null }));
    await service.send('admin@example.com', 's', 't');
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ from: 'alerts@example.com' }));

    settingsService.getEffective.mockResolvedValue(settings({ username: null, password: null }));
    await service.send('admin@example.com', 's', 't');
    expect(createTransportMock).toHaveBeenLastCalledWith(expect.objectContaining({ auth: undefined }));
  });

  it('reports disabled without touching SMTP', async () => {
    settingsService.getEffective.mockResolvedValue(settings({ enabled: false }));
    const result = await service.send('admin@example.com', 's', 't');
    expect(result).toMatchObject({ ok: false, failureKind: 'disabled' });
    expect(createTransportMock).not.toHaveBeenCalled();
  });

  it('reports not_configured when host or sender is missing', async () => {
    settingsService.getEffective.mockResolvedValue(settings({ host: null }));
    await expect(service.send('admin@example.com', 's', 't')).resolves.toMatchObject({
      ok: false,
      failureKind: 'not_configured',
    });

    settingsService.getEffective.mockResolvedValue(settings({ fromAddress: null, username: null }));
    await expect(service.send('admin@example.com', 's', 't')).resolves.toMatchObject({
      ok: false,
      failureKind: 'not_configured',
    });
    expect(createTransportMock).not.toHaveBeenCalled();
  });

  it('reports not_configured when settings cannot be loaded', async () => {
    settingsService.getEffective.mockRejectedValue(new Error('db down'));
    await expect(service.send('admin@example.com', 's', 't')).resolves.toMatchObject({
      ok: false,
      failureKind: 'not_configured',
    });
  });

  it('SMTP failures return send_failed and never throw, with the password scrubbed', async () => {
    sendMail.mockRejectedValue(new Error('535 auth failed for smtp-secret-42 on host'));
    const result = await service.send('admin@example.com', 's', 't');

    expect(result.ok).toBe(false);
    expect(result.failureKind).toBe('send_failed');
    expect(result.message).toContain('535 auth failed');
    expect(result.message).not.toContain('smtp-secret-42');
  });

  it('rejects an empty recipient list as not_configured', async () => {
    await expect(service.send([], 's', 't')).resolves.toMatchObject({ ok: false, failureKind: 'not_configured' });
    await expect(service.send('  ', 's', 't')).resolves.toMatchObject({ ok: false, failureKind: 'not_configured' });
  });
});
