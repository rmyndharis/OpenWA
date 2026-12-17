import {
  escapeHtml,
  renderDisconnectAlertEmail,
  renderTestEmail,
  resolveDashboardUrl,
  resolveLogo,
  resolveLogoSrc,
} from './email-template';

const baseAlert = {
  sessionName: 'toko-utama',
  phone: '6281234567890',
  status: 'disconnected' as const,
  localTime: '9 Des 2026 08.30',
  timeZone: 'Asia/Jakarta',
  utcTime: '2026-12-09 01:30:00 UTC',
  reason: 'logged out',
  cooldownMinutes: 15,
  dashboardUrl: 'https://wa.example.com',
  logoSrc: 'cid:goffi-beacon-logo',
};

describe('email-template', () => {
  it('escapes HTML in dynamic values', () => {
    expect(escapeHtml('<script>alert("x")</script> & \'y\'')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;',
    );
  });

  it('renders a branded disconnect alert with escaped details and a text fallback', () => {
    const rendered = renderDisconnectAlertEmail({ ...baseAlert, sessionName: '<b>toko</b> & "utama"' });

    expect(rendered.subject).toBe('[Goffi Beacon] Sesi <b>toko</b> & "utama" terputus');
    // Brand shell: wordmark, beacon blue, tri-color bar segments, CID logo with alt text.
    expect(rendered.html).toContain('Goffi Beacon');
    expect(rendered.html).toContain('#0085b5');
    expect(rendered.html).toContain('#a9cd38');
    expect(rendered.html).toContain('#e32127');
    expect(rendered.html).toContain('src="cid:goffi-beacon-logo"');
    expect(rendered.html).toContain('alt="Goffi Beacon logo"');
    // Dynamic values are escaped in HTML, never raw markup.
    expect(rendered.html).toContain('&lt;b&gt;toko&lt;/b&gt; &amp; &quot;utama&quot;');
    expect(rendered.html).not.toContain('<b>toko</b>');
    // Detail card + single CTA to the sessions page.
    expect(rendered.html).toContain('081234567890');
    expect(rendered.html).not.toContain('6281234567890');
    expect(rendered.html).toContain('logged out');
    expect(rendered.html).toContain('href="https://wa.example.com/sessions"');
    expect(rendered.html).toContain('Mohon tidak dibalas');
    expect(rendered.html).toContain('15 menit');
    // Plain-text part carries the same facts (balanced multipart).
    expect(rendered.text).toContain('Nama sesi: <b>toko</b> & "utama"');
    expect(rendered.text).toContain('Nomor WhatsApp: 081234567890');
    expect(rendered.text).toContain('https://wa.example.com/sessions');
    expect(rendered.text).toContain('Mohon tidak dibalas');
  });

  it('uses the failed wording and omits optional rows when absent', () => {
    const rendered = renderDisconnectAlertEmail({
      ...baseAlert,
      status: 'failed',
      phone: null,
      reason: null,
      cooldownMinutes: 0,
      dashboardUrl: null,
      logoSrc: null,
    });

    expect(rendered.subject).toBe('[Goffi Beacon] Sesi toko-utama gagal');
    expect(rendered.html).toContain('Sesi WhatsApp Gagal');
    expect(rendered.html).not.toContain('Nomor WhatsApp');
    expect(rendered.html).not.toContain('Alasan');
    expect(rendered.html).not.toContain('cid:');
    // No public URL configured: text guidance instead of a dead link.
    expect(rendered.html).not.toContain('href=');
    expect(rendered.html).toContain('menu Sessions');
    expect(rendered.text).not.toContain('Nomor WhatsApp');
    expect(rendered.text).not.toContain('http');
  });

  it('renders the test email with the same branded shell', () => {
    const rendered = renderTestEmail({
      sentAtDisplay: '9 Desember 2026, 08.30 WIB',
      dashboardUrl: 'https://wa.example.com',
      logoSrc: 'cid:goffi-beacon-logo',
    });

    expect(rendered.subject).toBe('[Goffi Beacon] Email tes');
    expect(rendered.html).toContain('Pengaturan Email Berfungsi');
    expect(rendered.html).toContain('9 Desember 2026, 08.30 WIB');
    expect(rendered.html).toContain('href="https://wa.example.com"');
    expect(rendered.text).toContain('email tes');
    expect(rendered.text).toContain('pengaturan SMTP sudah benar');
  });

  it('resolves the dashboard URL from DASHBOARD_URL/BASE_URL and rejects junk', () => {
    expect(resolveDashboardUrl({ DASHBOARD_URL: 'https://dash.example.com/' })).toBe('https://dash.example.com');
    expect(resolveDashboardUrl({ BASE_URL: 'https://api.example.com' })).toBe('https://api.example.com');
    expect(resolveDashboardUrl({})).toBeNull();
    expect(resolveDashboardUrl({ BASE_URL: 'not a url' })).toBeNull();
    expect(resolveDashboardUrl({ BASE_URL: 'ftp://example.com' })).toBeNull();
  });

  it('finds the shipped Beacon logo asset for CID embedding', () => {
    const logo = resolveLogo();
    expect(logo).not.toBeNull();
    expect(logo?.cid).toBe('goffi-beacon-logo');
    expect(logo?.contentType).toBe('image/png');
    expect(logo?.content.length).toBeGreaterThan(0);
  });

  it('resolves the email-sized logo variant (96px, under 10KB)', () => {
    const logo = resolveLogo();
    expect(logo).not.toBeNull();
    // The email variant ships in dashboard/public; the 480px dashboard
    // logo (20KB) must not be what rides along in every alert.
    expect(logo?.content.length).toBeLessThan(10_000);
    // PNG IHDR: width is the big-endian uint32 at offset 16.
    expect(logo?.content.readUInt32BE(16)).toBe(96);
    expect(logo?.content.readUInt32BE(20)).toBe(96);
  });

  it('prefers the hosted logo URL with a public HTTPS dashboard, else the inline CID', () => {
    expect(resolveLogoSrc({ env: { DASHBOARD_URL: 'https://wa.example.com' } })).toBe(
      'https://wa.example.com/goffi-beacon-logo.png',
    );
    expect(resolveLogoSrc({ env: { BASE_URL: 'https://wa.example.com/' } })).toBe(
      'https://wa.example.com/goffi-beacon-logo.png',
    );
    // Plain HTTP (local/tunnel deployments) keeps the CID path — a hosted
    // http logo would be blocked as mixed content by webmail clients.
    expect(resolveLogoSrc({ env: { DASHBOARD_URL: 'http://localhost:2785' } })).toBe('cid:goffi-beacon-logo');
    expect(resolveLogoSrc({ env: {} })).toBe('cid:goffi-beacon-logo');
  });

  it('logo source priority: explicit Logo URL > HTTPS dashboard > CID', () => {
    const explicit = 'https://cdn.example.com/beacon.png';
    // Explicit Logo URL wins over the dashboard-hosted logo.
    expect(resolveLogoSrc({ logoUrl: explicit, env: { DASHBOARD_URL: 'https://wa.example.com' } })).toBe(explicit);
    // Explicit Logo URL alone (no dashboard URL) is used as-is.
    expect(resolveLogoSrc({ logoUrl: explicit, env: {} })).toBe(explicit);
    // Surrounding whitespace from a stored/env value is tolerated.
    expect(resolveLogoSrc({ logoUrl: `  ${explicit}  `, env: {} })).toBe(explicit);
    // Non-HTTPS or malformed explicit values are ignored (DTO rejects them
    // at save time; env-provided values reach here unvalidated).
    expect(resolveLogoSrc({ logoUrl: 'http://cdn.example.com/beacon.png', env: {} })).toBe('cid:goffi-beacon-logo');
    expect(resolveLogoSrc({ logoUrl: 'not a url', env: { DASHBOARD_URL: 'https://wa.example.com' } })).toBe(
      'https://wa.example.com/goffi-beacon-logo.png',
    );
    expect(resolveLogoSrc({ logoUrl: null, env: {} })).toBe('cid:goffi-beacon-logo');
    expect(resolveLogoSrc({ logoUrl: '', env: {} })).toBe('cid:goffi-beacon-logo');
  });

  it('renders the hosted logo URL without any cid reference', () => {
    const rendered = renderTestEmail({
      sentAtDisplay: '9 Desember 2026, 08.30 WIB',
      dashboardUrl: 'https://wa.example.com',
      logoSrc: 'https://wa.example.com/goffi-beacon-logo.png',
    });

    expect(rendered.html).toContain('src="https://wa.example.com/goffi-beacon-logo.png"');
    expect(rendered.html).not.toContain('cid:');
    expect(rendered.html).toContain('alt="Goffi Beacon logo"');
  });
});
