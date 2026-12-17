// Render smoke tests for the general Settings page: it hosts the
// dashboard-menus (module visibility) card that used to sit on Email
// Settings. Same jsdom + recorded-fetch harness as EmailSettings.test.ts.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { installJsdomGlobals as installJsdomGlobalsFn } from '../test-helpers/jsdom.ts';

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
let uiEnabledModules: string[] | null = null;
let uiEnvOverride = false;

function resetFetchCalls(): void {
  fetchCalls.length = 0;
  uiEnabledModules = null;
  uiEnvOverride = false;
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

    if (method === 'GET' && pathname === '/api/settings/ui') {
      return Promise.resolve(jsonResponse({ enabledModules: uiEnabledModules, envOverride: uiEnvOverride }));
    }
    if (method === 'PUT' && pathname === '/api/settings/ui') {
      uiEnabledModules = (body as { enabledModules: string[] | null }).enabledModules;
      return Promise.resolve(jsonResponse({ enabledModules: uiEnabledModules, envOverride: uiEnvOverride }));
    }

    return Promise.resolve(jsonResponse({ message: `unstubbed ${method} ${path}` }, 404));
  };
}

type RTL = typeof import('@testing-library/react');
type SettingsModule = typeof import('./Settings.tsx');
type ToastModule = typeof import('../components/Toast.tsx');

let rtl: RTL;
let Settings: SettingsModule['Settings'];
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
  ({ Settings } = await import('./Settings.tsx'));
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
      createElement(ToastProvider, null, createElement(Settings)),
    ),
  );
}

test('module visibility card reflects the stored list and saves checkbox changes', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  uiEnabledModules = ['sessions', 'send', 'emailSettings'];
  renderPage();

  const sendBox = (await screen.findByLabelText('Send')) as HTMLInputElement;
  assert.equal(sendBox.checked, true);
  assert.equal((screen.getByLabelText('Flow') as HTMLInputElement).checked, false);
  const dashboardBox = screen.getByLabelText('Dashboard') as HTMLInputElement;
  assert.equal(dashboardBox.checked, true);
  assert.equal(dashboardBox.disabled, true);

  fireEvent.click(screen.getByLabelText('Flow'));
  fireEvent.click(screen.getByRole('button', { name: /Save menus/ }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/settings/ui');
    assert.ok(call, 'expected PUT /settings/ui');
    assert.deepEqual((call!.body as Record<string, unknown>).enabledModules, [
      'sessions',
      'send',
      'flow',
      'emailSettings',
    ]);
  });
});

test('show all menus saves null; env override note is shown when pinned', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  resetFetchCalls();
  uiEnabledModules = ['send'];
  uiEnvOverride = true;
  renderPage();

  await screen.findByText(/UI_ENABLED_MODULES environment variable currently decides/);
  fireEvent.click(screen.getByRole('button', { name: /Show all menus/ }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/settings/ui');
    assert.ok(call, 'expected PUT /settings/ui');
    assert.equal((call!.body as Record<string, unknown>).enabledModules, null);
  });
});
