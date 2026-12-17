// Render smoke tests for the Email Settings page (same jsdom + recorded-fetch
// harness as Ai.test.ts). The cases pin the write-only password contract end
// to end (the field starts empty with a bullets+last4 placeholder, saving
// without typing sends no password, typing sends it once, removing sends
// null), the enabled-only host validation, and the test-send panel outcomes.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { installJsdomGlobals as installJsdomGlobalsFn } from '../test-helpers/jsdom.ts';

const SETTINGS = {
  enabled: true,
  host: 'smtp.example.com',
  port: 587,
  secure: false,
  username: 'alerts@example.com',
  passwordSet: true,
  passwordLast4: 'wxyz',
  fromName: 'OpenWA Alerts',
  fromAddress: 'alerts@example.com',
  alertCooldownMinutes: 30,
  envOverrides: [] as string[],
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface FetchCall {
  method: string;
  path: string;
  body?: unknown;
}

const fetchCalls: FetchCall[] = [];
let testShouldFail = false;
let envOverrides: string[] = [];
let settingsLoadShouldFail = false;
let serverHost = SETTINGS.host;

function resetFetchCalls(): void {
  fetchCalls.length = 0;
  testShouldFail = false;
  envOverrides = [];
  settingsLoadShouldFail = false;
  serverHost = SETTINGS.host;
}

function findFetchCall(method: string, path: string): FetchCall | undefined {
  return fetchCalls.find(call => call.method === method && call.path === path);
}

function installFetchStub(): void {
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const [pathname] = path.split('?');

    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    fetchCalls.push({ method, path, body });

    if (method === 'GET' && pathname === '/api/settings/email') {
      if (settingsLoadShouldFail) return Promise.resolve(jsonResponse({ message: 'settings store down' }, 500));
      return Promise.resolve(jsonResponse({ ...SETTINGS, host: serverHost, envOverrides }));
    }
    if (method === 'PUT' && pathname === '/api/settings/email') {
      const sent = body as { password?: string | null };
      return Promise.resolve(
        jsonResponse({
          ...SETTINGS,
          ...(body as object),
          passwordSet: sent.password === null ? false : true,
          passwordLast4: sent.password ? sent.password.slice(-4) : SETTINGS.passwordLast4,
        }),
      );
    }
    if (method === 'POST' && pathname === '/api/settings/email/test') {
      return Promise.resolve(
        testShouldFail
          ? // The real API answers SMTP failures as 502 {ok:false,message} decorated by the
            // friendly-error catalog (friendlyMessage/hint/errorCode alongside the raw text).
            jsonResponse(
              {
                ok: false,
                message: 'SMTP connection refused',
                friendlyMessage: 'Server email (SMTP) tidak merespons.',
                hint: 'Periksa host dan port SMTP, lalu kirim email tes lagi.',
                errorCode: 'SMTP_UNREACHABLE',
              },
              502,
            )
          : jsonResponse({ ok: true, message: 'Test email accepted by smtp.example.com' }),
      );
    }

    return Promise.resolve(jsonResponse({ message: `unstubbed ${method} ${path}` }, 404));
  };
}

type RTL = typeof import('@testing-library/react');
type EmailSettingsModule = typeof import('./EmailSettings.tsx');
type ToastModule = typeof import('../components/Toast.tsx');

let rtl: RTL;
let EmailSettings: EmailSettingsModule['EmailSettings'];
let ToastProvider: ToastModule['ToastProvider'];
let installJsdomGlobals: typeof installJsdomGlobalsFn;
let queryClient: QueryClient | undefined;

before(async () => {
  ({ installJsdomGlobals } = await import('../test-helpers/jsdom.ts'));
  await installJsdomGlobals();
  installFetchStub();
  await import('../i18n/index.ts');
  rtl = await import('@testing-library/react');
  rtl.configure({ asyncUtilTimeout: 5000 });
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ EmailSettings } = await import('./EmailSettings.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient?.clear();
  queryClient = undefined;
});

function renderPage(): { container: HTMLElement } {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  return rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ToastProvider, null, createElement(EmailSettings)),
    ),
  );
}

test('form hydrates from the API and saving untouched sends no password', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  renderPage();

  const passwordInput = (await screen.findByLabelText('Password')) as HTMLInputElement;
  assert.equal(passwordInput.value, '');
  assert.equal(passwordInput.placeholder, '••••wxyz');
  assert.equal(passwordInput.type, 'password');
  assert.equal((screen.getByLabelText('Host') as HTMLInputElement).value, 'smtp.example.com');
  assert.equal((screen.getByLabelText('Port') as HTMLInputElement).value, '587');
  assert.equal((screen.getByLabelText('From address') as HTMLInputElement).value, 'alerts@example.com');

  fireEvent.click(screen.getByRole('button', { name: /Save settings/ }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/settings/email');
    assert.ok(call, 'expected PUT /settings/email');
    const body = call!.body as Record<string, unknown>;
    assert.ok(!('password' in body), 'untouched password field must not send password');
    assert.equal(body.host, 'smtp.example.com');
    assert.equal(body.port, 587);
    assert.equal(body.alertCooldownMinutes, 30);
  });
});

test('logo URL field saves a hosted HTTPS URL and refuses http', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  renderPage();

  const logoInput = (await screen.findByLabelText('Logo URL (optional)')) as HTMLInputElement;
  assert.equal(logoInput.value, '');

  fireEvent.change(logoInput, { target: { value: 'https://cdn.example.com/goffi-beacon-logo.png' } });
  fireEvent.click(screen.getByRole('button', { name: /Save settings/ }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/settings/email');
    assert.ok(call, 'expected PUT /settings/email');
    assert.equal((call!.body as Record<string, unknown>).logoUrl, 'https://cdn.example.com/goffi-beacon-logo.png');
  });

  resetFetchCalls();
  fireEvent.change(logoInput, { target: { value: 'http://cdn.example.com/goffi-beacon-logo.png' } });
  fireEvent.click(screen.getByRole('button', { name: /Save settings/ }));

  await screen.findByText('Enter a valid HTTPS logo URL, or leave it empty.');
  assert.equal(findFetchCall('PUT', '/api/settings/email'), undefined);
});

test('typing a new password sends it once; removing it sends null', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  renderPage();

  const passwordInput = (await screen.findByLabelText('Password')) as HTMLInputElement;
  fireEvent.change(passwordInput, { target: { value: 'sandi-baru-9876' } });
  fireEvent.click(screen.getByRole('button', { name: /Save settings/ }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/settings/email');
    assert.ok(call, 'expected PUT /settings/email');
    assert.equal((call!.body as Record<string, unknown>).password, 'sandi-baru-9876');
  });

  resetFetchCalls();
  fireEvent.click(await screen.findByRole('button', { name: /Remove password/ }));
  fireEvent.click(screen.getByRole('button', { name: /Save settings/ }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/settings/email');
    assert.ok(call, 'expected PUT /settings/email after remove');
    assert.equal((call!.body as Record<string, unknown>).password, null);
  });
});

test('Gmail simple mode asks only for sender + app password and saves the preset transport', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  renderPage();

  const providerSelect = (await screen.findByLabelText('Email provider')) as HTMLSelectElement;
  assert.equal(providerSelect.value, 'manual');
  fireEvent.change(providerSelect, { target: { value: 'gmail' } });

  // The manual transport fields are gone; the simple pair is shown instead.
  assert.equal(screen.queryByLabelText('Host'), null);
  const senderInput = (await screen.findByLabelText('Sender email')) as HTMLInputElement;
  const appPasswordInput = screen.getByLabelText('App password') as HTMLInputElement;
  assert.equal(appPasswordInput.placeholder, '••••wxyz');

  fireEvent.change(senderInput, { target: { value: 'toko@gmail.com' } });
  fireEvent.change(appPasswordInput, { target: { value: 'abcd efgh ijkl mnop' } });
  fireEvent.change(screen.getByLabelText('From name'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: /Save settings/ }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/settings/email');
    assert.ok(call, 'expected PUT /settings/email');
    const body = call!.body as Record<string, unknown>;
    assert.equal(body.host, 'smtp.gmail.com');
    assert.equal(body.port, 587);
    assert.equal(body.secure, false);
    assert.equal(body.username, 'toko@gmail.com');
    assert.equal(body.fromAddress, 'toko@gmail.com');
    assert.equal(body.fromName, 'OpenWA');
    assert.equal(body.password, 'abcd efgh ijkl mnop');
  });
});

test('enabled with an empty host is blocked client-side', async () => {
  const { screen, fireEvent } = rtl;
  resetFetchCalls();
  renderPage();

  const hostInput = (await screen.findByLabelText('Host')) as HTMLInputElement;
  fireEvent.change(hostInput, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: /Save settings/ }));

  assert.ok(await screen.findByText('Enter the SMTP host.'));
  assert.equal(findFetchCall('PUT', '/api/settings/email'), undefined);
});

test('env-overridden fields carry the pin note, and clearing the sender sends null', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  envOverrides = ['host'];
  renderPage();

  assert.ok(
    await screen.findByText(
      "Set by an environment variable — changes here won't take effect until that variable is removed.",
    ),
  );

  const fromAddressInput = (await screen.findByLabelText('From address')) as HTMLInputElement;
  fireEvent.change(fromAddressInput, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: /Save settings/ }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/settings/email');
    assert.ok(call, 'expected PUT /settings/email');
    assert.equal((call!.body as Record<string, unknown>).fromAddress, null);
  });
});

test('test panel validates the recipient, then reports the API outcome', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  renderPage();

  const recipientInput = (await screen.findByLabelText('Recipient')) as HTMLInputElement;
  fireEvent.change(recipientInput, { target: { value: 'bukan-email' } });
  fireEvent.click(screen.getByRole('button', { name: /Send test/ }));
  assert.ok(await screen.findByText('Enter a valid test recipient email address.'));
  assert.equal(findFetchCall('POST', '/api/settings/email/test'), undefined);

  fireEvent.change(recipientInput, { target: { value: 'budi@example.com' } });
  fireEvent.click(screen.getByRole('button', { name: /Send test/ }));

  assert.ok(await screen.findByText('Test email sent'));
  assert.ok(screen.getByText('Test email accepted by smtp.example.com'));
  await waitFor(() => {
    const call = findFetchCall('POST', '/api/settings/email/test');
    assert.ok(call, 'expected POST /settings/email/test');
    assert.deepEqual(call!.body, { to: 'budi@example.com' });
  });

  testShouldFail = true;
  fireEvent.click(screen.getByRole('button', { name: /Send test/ }));
  assert.ok(await screen.findByText('Test email failed'));
  // Friendly rendering: plain-language summary + fix step lead, raw SMTP text stays available
  // under the expandable technical detail.
  assert.ok(screen.getByText('Server email (SMTP) tidak merespons.'));
  assert.ok(screen.getByText('Periksa host dan port SMTP, lalu kirim email tes lagi.'));
  assert.ok(screen.getByText('SMTP connection refused'));
  assert.ok(screen.getByText('Technical detail'));
});

test('a failed settings load shows the error with Retry instead of spinning forever', async () => {
  const { screen, fireEvent } = rtl;
  resetFetchCalls();
  settingsLoadShouldFail = true;
  renderPage();

  await screen.findByText('settings store down');
  settingsLoadShouldFail = false;
  fireEvent.click(screen.getByRole('button', { name: /Retry/ }));

  assert.equal(((await screen.findByLabelText('Host')) as HTMLInputElement).value, 'smtp.example.com');
});

test('a background refetch does not clobber unsaved edits', async () => {
  const { screen, fireEvent, act } = rtl;
  resetFetchCalls();
  renderPage();

  const hostInput = (await screen.findByLabelText('Host')) as HTMLInputElement;
  fireEvent.change(hostInput, { target: { value: 'typed.example.com' } });

  serverHost = 'server-changed.example.com';
  await act(async () => {
    await queryClient!.invalidateQueries();
  });

  assert.equal((screen.getByLabelText('Host') as HTMLInputElement).value, 'typed.example.com');
});

test('email settings page no longer hosts the dashboard-menus card', async () => {
  const { screen } = rtl;
  resetFetchCalls();
  renderPage();

  await screen.findByLabelText('Host');
  assert.equal(screen.queryByText('Dashboard menus'), null);
  assert.equal(screen.queryByRole('button', { name: /Save menus/ }), null);
});
