// The plugin config dialog (Configuration / Sessions) and the install dialog (Upload / Catalog) switch their content
// with a row of buttons. A screen reader must hear that these are tabs and which one is showing, as it does for the
// pairing tabs on the Sessions page and the mode tabs on the Number Checker.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

const PLUGIN = {
  id: 'greeter',
  name: 'Greeter',
  version: '1.0.0',
  type: 'extension',
  status: 'enabled',
  config: { greeting: 'hello' },
  builtIn: false,
  provides: [],
  ingressCapable: false,
  configSchema: { type: 'object', properties: { greeting: { type: 'string', title: 'Greeting' } } },
  sessionScoped: true,
  activeSessions: ['*'],
  sessionConfig: {},
};

let pluginsFixture = [PLUGIN];
let instanceMutationGate: Promise<void> | null = null;
const requestedPaths: string[] = [];

function installFetchStub(): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    requestedPaths.push(`${method} ${path}`);
    if (method === 'GET' && path === '/api/plugins') return Promise.resolve(jsonResponse(pluginsFixture));
    if (method === 'GET' && path === '/api/sessions') return Promise.resolve(jsonResponse([]));
    if (method === 'GET' && path === '/api/integration/plugins/chatwoot/instances') {
      return Promise.resolve(
        jsonResponse([
          {
            id: 'i-1',
            pluginId: 'chatwoot',
            instanceId: 'acct1',
            sessionScope: null,
            secret: '***',
            verifyToken: null,
            config: null,
            enabled: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            ingressUrls: [],
          },
        ]),
      );
    }
    if (method === 'PATCH' && path === '/api/integration/plugins/chatwoot/instances/acct1') {
      return (instanceMutationGate ?? Promise.resolve()).then(() =>
        jsonResponse({
          id: 'i-1',
          pluginId: 'chatwoot',
          instanceId: 'acct1',
          sessionScope: null,
          secret: '***',
          verifyToken: null,
          config: null,
          enabled: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          ingressUrls: [],
        }),
      );
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;
}

let rtl: typeof import('@testing-library/react');
let Plugins: (typeof import('./Plugins.tsx'))['default'];
let ToastProvider: (typeof import('../components/Toast.tsx'))['ToastProvider'];
let RoleProvider: (typeof import('../components/RoleProvider.tsx'))['RoleProvider'];
let queryClient: QueryClient | undefined;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  installFetchStub();
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ default: Plugins } = await import('./Plugins.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient?.clear();
  queryClient = undefined;
  pluginsFixture = [PLUGIN];
  instanceMutationGate = null;
  requestedPaths.length = 0;
  window.sessionStorage.removeItem('openwa_user_role');
  window.sessionStorage.removeItem('openwa_denied_permissions');
});

function renderPlugins(): void {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ToastProvider, null, createElement(Plugins)),
    ),
  );
}

test('the config dialog exposes Configuration and Sessions as tabs with the shown one selected', async () => {
  renderPlugins();
  rtl.fireEvent.click(await rtl.screen.findByTitle('Configure'));
  await rtl.screen.findByRole('dialog');
  const tabs = rtl.screen.queryAllByRole('tab');
  assert.deepEqual(
    tabs.map(tab => [tab.textContent, tab.getAttribute('aria-selected')]),
    [
      ['Configuration', 'true'],
      ['Sessions', 'false'],
    ],
  );
});

test('the install dialog exposes Upload and Catalog as tabs with the shown one selected', async () => {
  renderPlugins();
  await rtl.screen.findByTitle('Configure');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: /Install plugin/i }));
  await rtl.screen.findByRole('dialog');
  const tabs = rtl.screen.queryAllByRole('tab');
  assert.equal(tabs.length, 2, 'the install dialog exposes no tabs');
  assert.deepEqual(
    tabs.map(tab => tab.getAttribute('aria-selected')),
    ['true', 'false'],
  );
});

test('the Instances tab is hidden when integrations:manage is denied and shown when allowed', async () => {
  const ingressPlugin = { ...PLUGIN, id: 'chatwoot', name: 'Chatwoot', ingressCapable: true, sessionScoped: false };
  pluginsFixture = [ingressPlugin];

  // Denied integrations:manage: no Instances tab, no tab bar on a non-session-scoped plugin, no instances query.
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['integrations:manage']));
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Plugins))),
    ),
  );
  rtl.fireEvent.click(await rtl.screen.findByTitle('Configure'));
  await rtl.screen.findByRole('dialog');
  assert.deepEqual(rtl.screen.queryAllByRole('tab'), [], 'tab bar must not render when Instances is gated off');
  assert.equal(
    requestedPaths.some(p => p.includes('/integration/plugins/')),
    false,
    'instances endpoint must not be fetched when integrations:manage is denied',
  );

  // Without the denial, the Instances tab is offered.
  rtl.cleanup();
  queryClient.clear();
  window.sessionStorage.removeItem('openwa_denied_permissions');
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Plugins))),
    ),
  );
  rtl.fireEvent.click(await rtl.screen.findByTitle('Configure'));
  await rtl.screen.findByRole('dialog');
  assert.deepEqual(
    rtl.screen.queryAllByRole('tab').map(tab => tab.textContent),
    ['Configuration', 'Instances'],
  );
});

test('the Instances tab is hidden when an admin key has any unrelated denied capability', async () => {
  const ingressPlugin = { ...PLUGIN, id: 'chatwoot', name: 'Chatwoot', ingressCapable: true, sessionScoped: false };
  pluginsFixture = [ingressPlugin];

  window.sessionStorage.setItem('openwa_user_role', 'admin');
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['audit:read']));
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Plugins))),
    ),
  );
  rtl.fireEvent.click(await rtl.screen.findByTitle('Configure'));
  await rtl.screen.findByRole('dialog');
  assert.deepEqual(
    rtl.screen.queryAllByRole('tab'),
    [],
    'Instances tab must stay hidden when any capability is denied',
  );
  assert.equal(
    requestedPaths.some(p => p.includes('/integration/plugins/')),
    false,
    'instances endpoint must not be fetched when any capability is denied',
  );
});

test('the parent config modal locks Close and tabs while an instance mutation is in flight', async () => {
  const ingressPlugin = { ...PLUGIN, id: 'chatwoot', name: 'Chatwoot', ingressCapable: true, sessionScoped: false };
  pluginsFixture = [ingressPlugin];
  let releaseMutation!: () => void;
  instanceMutationGate = new Promise<void>(resolve => {
    releaseMutation = resolve;
  });

  window.sessionStorage.setItem('openwa_user_role', 'admin');
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Plugins))),
    ),
  );
  rtl.fireEvent.click(await rtl.screen.findByTitle('Configure'));
  const dialog = await rtl.screen.findByRole('dialog');
  rtl.fireEvent.click(rtl.within(dialog).getByRole('tab', { name: 'Instances' }));

  const disableBtn = await rtl.within(dialog).findByTitle('Disable');
  rtl.fireEvent.click(disableBtn);

  await rtl.waitFor(() => {
    const tabs = rtl.within(dialog).getAllByRole<HTMLButtonElement>('tab');
    assert.ok(
      tabs.every(tab => tab.disabled),
      'modal tabs must be disabled while an instance mutation runs',
    );
  });
  const footerClose = rtl.within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Close' });
  assert.equal(footerClose.disabled, true, 'footer Close must be disabled while an instance mutation runs');
  rtl.fireEvent.keyDown(document, { key: 'Escape' });
  assert.ok(rtl.screen.queryByRole('dialog'), 'Escape must not close the parent modal mid-mutation');

  releaseMutation();
  await rtl.waitFor(() => assert.equal(footerClose.disabled, false));
});
