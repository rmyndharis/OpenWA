// Where the keyboard is after a row was deleted from its dialog, on every page with such rows: on the button that asks
// the same of the next row. Some pages disable the buttons of a row while the request runs, so the button that opened
// the dialog cannot take the focus back as the dialog closes.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, type ComponentType } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lastSocket } from '../test-helpers/socket-io-double.ts';
import { DENIED_PERMISSIONS_STORAGE_KEY } from '../utils/authLifecycle.ts';

let rtl: typeof import('@testing-library/react');
let RoleProvider: (typeof import('../components/RoleProvider.tsx'))['RoleProvider'];
let ToastProvider: (typeof import('../components/Toast.tsx'))['ToastProvider'];
let Modal: (typeof import('../components/Modal.tsx'))['Modal'];
let queryClient: QueryClient | undefined;

const at = '2026-01-01T00:00:00.000Z';
const times = { createdAt: at, updatedAt: at };
const named = <T>(row: (id: string) => T) => ['one', 'two', 'three'].map(row);
const seed = () => ({
  sessions: named(id => ({ id, name: `${id}-session`, status: 'disconnected', engineLoaded: false, ...times })),
  'automation-rules': named(id => ({
    ...{ id, sessionId: 'one', name: id, enabled: true, conditions: null, replyText: 'Hi', cooldownSeconds: 60 },
    ...times,
  })),
  templates: named(id => ({ id, sessionId: 'one', name: id, body: 'Hi', header: null, footer: null, ...times })),
  webhooks: named(id => ({
    ...{ id, sessionId: 'one', url: `https://${id}.example.com`, events: ['message.received'], active: true },
    ...times,
  })),
  'api-keys': named(id => ({ id, name: id, keyPrefix: id, role: 'operator', isActive: true, ...times })),
  instances: named(id => ({
    ...{ id, instanceId: id, pluginId: 'p', sessionScope: null, config: null, enabled: true, ingressUrls: [] },
    ...times,
  })),
  plugins: named(id => ({
    ...{ id, name: id, version: '1.0.0', type: 'extension', status: 'enabled', config: {}, sessionConfig: {} },
    ...{ builtIn: false, provides: [], ingressCapable: false, sessionScoped: false, activeSessions: ['*'] },
  })),
});
let rows: Record<string, { id: string; isActive?: boolean; status?: string }[]> = seed();
/** The requests the gateway refuses, by method and path. */
let refused = /^$/;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? 'GET';
  const path = String(input)
    .replace(/^https?:\/\/[^/]+/, '')
    .split('?')[0];
  // Never in the turn of the request: the page renders first what it shows while one is on its way.
  await new Promise(resolve => setTimeout(resolve, 5));
  if (refused.test(`${method} ${path}`)) return json({ message: 'refused' }, 403);
  const [, list, id, change] =
    path.match(new RegExp(`/(${Object.keys(rows).join('|')})(?:/([^/]+))?(/revoke)?$`)) ?? [];
  if (path.endsWith('/regenerate-secret')) return json({ secret: 'new-secret', ingressUrls: [] });
  if (!list || path.endsWith('/plugins/catalog')) return json([]);
  if (method === 'DELETE') {
    rows[list] = rows[list].filter(row => row.id !== id);
    if (list === 'plugins') return json({ success: true, message: `Plugin ${id} uninstalled successfully` });
    return new Response(null, { status: 204 });
  }
  if (change) rows[list] = rows[list].map(row => (row.id === id ? { ...row, isActive: false } : row));
  return json(id ? {} : rows[list]);
}

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  // jsdom lays nothing out; the dialog looks for controls that are drawn.
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement;
    },
  });
  globalThis.fetch = answer as typeof fetch;
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ Modal } = await import('../components/Modal.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient?.clear();
  rows = seed();
  refused = /^$/;
  window.sessionStorage.removeItem('openwa_api_key_id');
  window.sessionStorage.removeItem(DENIED_PERMISSIONS_STORAGE_KEY);
});

const pages: Record<string, () => Promise<ComponentType>> = {
  Sessions: async () => (await import('./Sessions.tsx')).Sessions,
  'Auto Reply': async () => (await import('./AutoReply.tsx')).AutoReplyPage,
  Templates: async () => (await import('./Templates.tsx')).Templates,
  Webhooks: async () => (await import('./Webhooks.tsx')).Webhooks,
  'API Keys': async () => (await import('./ApiKeys.tsx')).ApiKeys,
  Plugins: async () => (await import('./Plugins.tsx')).default,
  // Inside the dialog of their plugin, which the focus must not leave.
  'Plugin instances': async () => {
    const { PluginInstances } = await import('../components/PluginInstances.tsx');
    const plugin = { open: true, onClose: () => {}, title: 'Plugin', children: h(PluginInstances, { pluginId: 'p' }) };
    return () => h('div', null, h(Modal, plugin), h('button', null, 'Behind the dialog'));
  },
};

/** The buttons of the rows that do `action`, in the order of the rows. */
const buttons = (action: string) =>
  rtl.screen.queryAllByRole<HTMLButtonElement>('button', { name: new RegExp(`^${action}\\b`) });
async function show(page: string, action = 'Delete'): Promise<void> {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const content = h('main', null, h(await pages[page]()));
  rtl.render(
    h(
      MemoryRouter,
      null,
      h(QueryClientProvider, { client: queryClient }, h(RoleProvider, null, h(ToastProvider, null, content))),
    ),
  );
  await rtl.waitFor(() => assert.equal(buttons(action).length, 3), { timeout: 10_000 });
}
/** Presses `button` with the keyboard and then the button of its dialog that is called `answer`. */
async function answerDialog(button: HTMLButtonElement, name: string): Promise<void> {
  rtl.act(() => button.focus());
  rtl.fireEvent.click(button);
  const dialog = rtl.screen.getAllByRole('dialog').at(-1)!;
  rtl.fireEvent.click(rtl.within(dialog).getByRole('button', { name }));
  await rtl.waitFor(() => assert.equal(dialog.isConnected, false));
}
/** Where the focus is: the button's place among those of the rows that do the same, or its name. */
function focused(action = 'Delete'): string {
  const active = document.activeElement as HTMLElement;
  const place = buttons(action).indexOf(active as HTMLButtonElement);
  if (place !== -1) return `${action} of row ${place + 1} of ${buttons(action).length}`;
  return active === document.body ? 'the document' : active.title || active.id || active.textContent || active.tagName;
}

for (const page of Object.keys(pages)) {
  const action = page === 'Plugins' ? 'Uninstall' : 'Delete';
  test(`${page}: the focus is on ${action} of the next row once a row is deleted`, async () => {
    await show(page, action);
    await answerDialog(buttons(action)[1], action);
    await rtl.waitFor(() => assert.equal(buttons(action).length, 2));
    await rtl.waitFor(() => assert.equal(focused(action), `${action} of row 2 of 2`));
  });
}

test('Sessions: one that is linked through its code leaves the focus on its card, not on Show QR of the next', async () => {
  window.sessionStorage.setItem('openwa_api_key_id', 'own');
  rows.sessions = rows.sessions.map(row => ({ ...row, status: 'qr_ready', engineLoaded: true }));
  await show('Sessions', 'Show QR');
  rtl.act(() => buttons('Show QR')[0].focus());
  rtl.fireEvent.click(buttons('Show QR')[0]);
  const dialog = await rtl.screen.findByRole('dialog');
  rows.sessions = rows.sessions.map(row => (row.id === 'one' ? { ...row, status: 'ready' } : row));
  await rtl.act(async () =>
    lastSocket()!.receive('message', {
      type: 'event',
      timestamp: at,
      payload: { event: 'session.status', sessionId: 'one', data: { status: 'ready' } },
    }),
  );
  await rtl.waitFor(() => assert.equal(dialog.isConnected, false));
  assert.equal(buttons('Show QR').length, 2);
  await rtl.waitFor(() => assert.equal(focused('View'), 'View of row 1 of 3'));
});

test('Templates: Delete beside the open template leaves the focus on the form it was in', async () => {
  await show('Templates');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: /^two/ }));
  await answerDialog(
    buttons('Delete').find(button => !button.closest('[role="listitem"]'))!,
    'Delete',
  );
  await rtl.waitFor(() => assert.equal(buttons('Delete').length, 2));
  assert.equal(focused(), rtl.screen.getByLabelText('Name').id);
});

test('Plugin instances: the last one leaves the focus in the dialog of its plugin', async () => {
  await show('Plugin instances');
  for (let left = 2; left >= 0; left -= 1) {
    await answerDialog(buttons('Delete')[0], 'Delete');
    await rtl.waitFor(() => assert.equal(buttons('Delete').length, left));
  }
  assert.equal(focused(), 'Create instance');
});

test('Plugin instances: a new secret on screen does not cost the button that asked for it the focus', async () => {
  await show('Plugin instances', 'Regenerate');
  await answerDialog(buttons('Regenerate')[1], 'Regenerate');
  const secret = (await rtl.screen.findByText('new-secret')).closest<HTMLElement>('[role="dialog"]')!;
  rtl.fireEvent.click(rtl.within(secret).getByRole('button', { name: 'Close' }));
  await rtl.waitFor(() => assert.equal(focused('Regenerate'), 'Regenerate of row 2 of 3'));
});

test('API Keys: a Revoke that is refused leaves the focus on it, and one that is not on Delete of the same key', async () => {
  await show('API Keys');
  refused = /revoke$/;
  await answerDialog(buttons('Revoke')[1], 'Revoke');
  await rtl.waitFor(() => assert.equal(focused('Revoke'), 'Revoke of row 2 of 3'));
  refused = /^$/;
  await answerDialog(buttons('Revoke')[1], 'Revoke');
  await rtl.waitFor(() => assert.equal(buttons('Revoke').length, 2));
  await rtl.waitFor(() => assert.equal(focused(), 'Delete of row 2 of 3'));
});

test('API Keys: the buttons keep the focus while the sessions the keys are limited to cannot be read', async () => {
  refused = /^GET \/api\/sessions$/;
  await show('API Keys');
  await answerDialog(buttons('Delete')[1], 'Cancel');
  assert.equal(focused(), 'Delete of row 2 of 3');
  await answerDialog(buttons('Delete')[1], 'Delete');
  await rtl.waitFor(() => assert.equal(buttons('Delete').length, 2));
  await rtl.waitFor(() => assert.equal(focused(), 'Delete of row 2 of 2'));
});

test('API Keys: the buttons keep the focus while the key that is signed in changes with every read', async () => {
  // With a capability blocked it is held to its own limits, which are read from its row.
  window.sessionStorage.setItem('openwa_api_key_id', 'one');
  window.sessionStorage.setItem(DENIED_PERMISSIONS_STORAGE_KEY, '["sessions:pair"]');
  let reads = 0;
  rows['api-keys'] = rows['api-keys'].map(row => ({ ...row, deniedPermissions: ['sessions:pair'] }));
  Object.defineProperty(rows['api-keys'][0], 'lastUsedAt', {
    enumerable: true,
    get: () => new Date(++reads * 86_400_000).toISOString(),
  });
  await show('API Keys');
  await answerDialog(buttons('Delete')[1], 'Delete');
  await rtl.waitFor(() => assert.equal(buttons('Delete').length, 2));
  assert.equal(reads, 2);
  await rtl.waitFor(() => assert.equal(focused(), 'Delete of row 2 of 2'));
});
