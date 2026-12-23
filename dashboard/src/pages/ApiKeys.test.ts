// Render test for the API Keys page under the bare `node --test` runner, on the Templates.test.ts
// harness. The list endpoint returns only each key's prefix (the plaintext exists once, at creation),
// so the row offers no control that claims to show the key.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ALLOWED_CHATS_MAX, ALLOWED_IPS_MAX, ALLOWED_SESSIONS_MAX } from '../utils/sessionScope.ts';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

// The status GET /auth/api-keys answers with: 200 lists `keyList`.
let listStatus = 200;
const billingBot = {
  id: 'key-1',
  name: 'billing-bot',
  keyPrefix: 'owa_k1ab',
  role: 'operator',
  isActive: true,
  usageCount: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
};
let keyList: Record<string, unknown>[] = [billingBot];
let sessionList: Record<string, unknown>[] = [];
let createBody: Record<string, unknown> | undefined;
let createCalls = 0;
// When set, POST /auth/api-keys answers only once this settles.
let createGate: Promise<void> | undefined;
let updateBodies: Record<string, unknown>[] = [];
let updateStatus = 200;
let updateGate: Promise<void> | undefined;
const updatePaths: string[] = [];
let revokeGate: Promise<void> | undefined;
const revokePaths: string[] = [];
let deleteGate: Promise<void> | undefined;
const deletePaths: string[] = [];
// Every path the page asked for, in order.
const requested: string[] = [];

function installFetchStub(): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    requested.push(path);
    if (path === '/api/sessions') return Promise.resolve(jsonResponse(sessionList));
    if (init?.method === 'POST' && path === '/api/auth/api-keys') {
      createCalls += 1;
      createBody = JSON.parse(String(init.body));
      const created = jsonResponse({ ...billingBot, id: 'key-new', apiKey: 'owa_k1_new' }, 201);
      return createGate ? createGate.then(() => created) : Promise.resolve(created);
    }
    if (init?.method === 'PUT' && path.startsWith('/api/auth/api-keys/')) {
      updateBodies.push(JSON.parse(String(init.body)));
      updatePaths.push(path);
      const status = updateStatus;
      return (updateGate ?? Promise.resolve()).then(() => {
        if (status === 409) return jsonResponse({ message: 'Cannot remove the last active admin key' }, 409);
        return jsonResponse(billingBot);
      });
    }
    if (init?.method === 'POST' && /^\/api\/auth\/api-keys\/[^/]+\/revoke$/.test(path)) {
      revokePaths.push(path);
      return (revokeGate ?? Promise.resolve()).then(() => jsonResponse({ ...billingBot, isActive: false }));
    }
    if (init?.method === 'DELETE' && /^\/api\/auth\/api-keys\/[^/]+$/.test(path)) {
      deletePaths.push(path);
      return (deleteGate ?? Promise.resolve()).then(() => new Response(null, { status: 204 }));
    }
    if (path === '/api/auth/api-keys') {
      if (listStatus !== 200) {
        return Promise.resolve(jsonResponse({ message: 'This API key cannot access this resource' }, listStatus));
      }
      return Promise.resolve(jsonResponse(keyList));
    }
    return Promise.resolve(jsonResponse({ message: `unstubbed ${path}` }, 404));
  }) as typeof fetch;
}

let rtl: typeof import('@testing-library/react');
let ApiKeys: (typeof import('./ApiKeys.tsx'))['ApiKeys'];
let ToastProvider: (typeof import('../components/Toast.tsx'))['ToastProvider'];
let RoleContext: (typeof import('../hooks/useRole.tsx'))['RoleContext'];
let queryClient: QueryClient | undefined;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  installFetchStub();
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ RoleContext } = await import('../hooks/useRole.tsx'));
  ({ ApiKeys } = await import('./ApiKeys.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient?.clear();
  queryClient = undefined;
  listStatus = 200;
  keyList = [billingBot];
  sessionList = [];
  createBody = undefined;
  createCalls = 0;
  createGate = undefined;
  updateBodies = [];
  updateStatus = 200;
  updateGate = undefined;
  updatePaths.length = 0;
  revokeGate = undefined;
  revokePaths.length = 0;
  deleteGate = undefined;
  deletePaths.length = 0;
  requested.length = 0;
  window.sessionStorage.removeItem('openwa_api_key_id');
});

function renderApiKeys(deniedPermissions: readonly string[] = []): void {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const page = createElement(ApiKeys);
  const content =
    deniedPermissions.length === 0
      ? page
      : createElement(
          RoleContext.Provider,
          {
            value: {
              role: 'admin',
              setRole: () => undefined,
              isAdmin: true,
              isOperator: false,
              isViewer: false,
              canWrite: true,
              deniedPermissions,
              setDeniedPermissions: () => undefined,
              engineType: 'baileys',
              setEngineType: () => undefined,
              scoped: false,
              setScoped: () => undefined,
              apiKeyId: 'actor-key',
              setApiKeyId: () => undefined,
            },
          },
          page,
        );
  rtl.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ToastProvider, null, content)));
}

test('a key row shows its prefix masked and offers no show/hide toggle', async () => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ToastProvider, null, createElement(ApiKeys)),
    ),
  );
  await rtl.screen.findByText('owa_k1ab****');
  assert.ok(
    !rtl.screen.queryByRole('button', { name: 'Show API key' }),
    'the row offers to show a key it does not have',
  );
});

// ApiKeys.css turns rows into cards at max-width: 768px, which has no slot for the Last Used cell.
test('at 768px the table drops the columns the card layout has no place for', async () => {
  const width = window.innerWidth;
  window.innerWidth = 768;
  try {
    renderApiKeys();
    await rtl.screen.findByText('owa_k1ab****');
    assert.equal(rtl.screen.queryByText('Last Used') === null, true, 'the Last Used column is still shown');
  } finally {
    window.innerWidth = width;
  }
});

// An admin key restricted to sessions is refused here (the route needs an unscoped key), and a
// failed read is not an empty list: "No API keys created" would read as a gateway with no keys.
test('a refused read says so instead of showing the empty state', async () => {
  listStatus = 403;
  renderApiKeys();
  await rtl.screen.findByText('No access to API keys');
  assert.ok(!rtl.screen.queryByText('No API keys created'), 'a refused read rendered as an empty list');
});

test('a failed read shows the error instead of the empty state', async () => {
  listStatus = 500;
  renderApiKeys();
  await rtl.screen.findByText('Could not load API keys');
  assert.ok(!rtl.screen.queryByText('No API keys created'), 'a failed read rendered as an empty list');
});

async function openCreate(deniedPermissions: readonly string[] = []): Promise<HTMLButtonElement> {
  renderApiKeys(deniedPermissions);
  await rtl.screen.findByText('owa_k1ab****');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Create API Key' }));
  return rtl.screen.getByRole<HTMLButtonElement>('button', { name: 'Create' });
}

test('a created key inherits blocked capabilities from the signed-in key and cannot clear them', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const create = await openCreate(['messages:read']);
  const picker = screen.getByRole('dialog').querySelector<HTMLDetailsElement>('.key-permissions');
  assert.ok(picker);
  fireEvent.click(picker.querySelector('summary') as HTMLElement);
  fireEvent.change(screen.getByLabelText('Search Blocked capabilities'), { target: { value: 'messages:read' } });
  const inherited = screen.getByRole<HTMLInputElement>('checkbox', { name: 'messages:read' });
  assert.equal(inherited.checked, true);
  assert.equal(inherited.disabled, true);
  screen.getByText('Restrictions inherited from your current API key cannot be removed.');

  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'inherited-key' } });
  fireEvent.click(create);
  await waitFor(() => assert.ok(createBody));
  assert.deepEqual(createBody, {
    name: 'inherited-key',
    role: 'operator',
    allowedSessions: [],
    deniedPermissions: ['messages:read'],
  });
});

test('blocked capabilities stay compact, can be searched, and are submitted', async () => {
  const { screen, fireEvent, waitFor, within } = rtl;
  const create = await openCreate();
  const dialog = screen.getByRole('dialog');
  within(dialog).getByText('Session access (optional)');
  within(dialog).getByText('Permission access (optional)');
  const sessionPicker = dialog.querySelector<HTMLDetailsElement>('.session-scope-picker');
  assert.ok(sessionPicker);
  assert.equal(sessionPicker.open, false, 'an unrestricted session picker should start collapsed');
  fireEvent.click(sessionPicker.querySelector('summary') as HTMLElement);
  assert.equal(sessionPicker.open, true, 'the session picker did not expand');
  fireEvent.click(sessionPicker.querySelector('summary') as HTMLElement);
  assert.equal(sessionPicker.open, false, 'the session picker did not collapse');

  const capabilityPicker = dialog.querySelector<HTMLDetailsElement>('.key-permissions');
  assert.ok(capabilityPicker);
  assert.equal(capabilityPicker.open, false, 'an empty capability picker should start collapsed');
  fireEvent.click(capabilityPicker.querySelector('summary') as HTMLElement);
  assert.equal(capabilityPicker.open, true, 'the capability picker did not expand');
  const groups = dialog.querySelectorAll<HTMLDetailsElement>('.permission-group');
  assert.ok(groups.length > 1, 'capabilities were not grouped');
  assert.ok(
    [...groups].every(group => !group.open),
    'capability groups should start collapsed',
  );
  fireEvent.click(groups[0].querySelector('summary') as HTMLElement);
  const blockAll = within(groups[0]).getByRole('button', { name: 'Block all' });
  fireEvent.click(blockAll);
  assert.ok(
    within(groups[0])
      .getAllByRole<HTMLInputElement>('checkbox')
      .every(checkbox => checkbox.checked),
    'Block all did not select the whole group',
  );
  fireEvent.click(within(groups[0]).getByRole('button', { name: 'Clear all' }));

  fireEvent.change(screen.getByLabelText('Search Blocked capabilities'), { target: { value: 'messages:send' } });
  const blocked = screen.getByRole<HTMLInputElement>('checkbox', { name: 'messages:send' });
  fireEvent.click(blocked);
  fireEvent.click(capabilityPicker.querySelector('summary') as HTMLElement);
  assert.equal(capabilityPicker.open, false, 'the capability picker did not collapse');
  assert.equal(blocked.checked, true, 'collapsing the picker cleared the selected capability');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'send-only' } });
  fireEvent.click(create);

  await waitFor(() => assert.ok(createBody));
  assert.deepEqual(createBody, {
    name: 'send-only',
    role: 'operator',
    allowedSessions: [],
    deniedPermissions: ['messages:send'],
  });
});

test('a create sends the IP allow-list, chats and expiry only when filled in', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  let create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'ab' } });
  assert.equal(create.disabled, true, 'the gateway needs at least 3 characters');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.click(create);
  await waitFor(() => assert.ok(createBody));
  assert.deepEqual(createBody, { name: 'crm-bot', role: 'operator', allowedSessions: [] });

  rtl.cleanup();
  createBody = undefined;
  create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.change(screen.getByLabelText('Allowed IP addresses (optional)'), {
    target: { value: ' 10.0.0.1 \n\n10.0.0.0/8\n' },
  });
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), {
    target: { value: '6281234\n120363000@g.us\n6281234@c.us' },
  });
  fireEvent.change(screen.getByLabelText('Expires at (optional)'), { target: { value: '2027-06-01T09:30' } });
  fireEvent.click(create);
  await waitFor(() => assert.ok(createBody));
  assert.deepEqual(createBody, {
    name: 'crm-bot',
    role: 'operator',
    allowedSessions: [],
    allowedIps: ['10.0.0.1', '10.0.0.0/8'],
    allowedChats: ['6281234@c.us', '120363000@g.us'],
    expiresAt: new Date('2027-06-01T09:30').toISOString(),
  });
});

// The gateway takes ASCII digits only; a number typed with an Arabic or Persian keyboard is sent as the same number.
test('a create folds native digits in the chat list and sends the ASCII chat id', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), {
    target: {
      value: '\u0666\u0662\u0668\u0661\u0662\u0663\u0664\n\u06f1\u06f2\u06f0\u06f3\u06f6\u06f3\u06f0\u06f0\u06f0@g.us',
    },
  });
  assert.equal(screen.queryByText(/Not a chat ID or phone number/) === null, true);
  assert.equal(create.disabled, false);
  fireEvent.click(create);
  await waitFor(() => assert.ok(createBody));
  assert.deepEqual(createBody, {
    name: 'crm-bot',
    role: 'operator',
    allowedSessions: [],
    allowedChats: ['6281234@c.us', '120363000@g.us'],
  });
});

test('a native digit entry that is no chat id is still refused and names the folded value', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), { target: { value: '\u0661\u0662\u0663\u0664' } });
  assert.equal(create.disabled, true);
  screen.getByText('Not a chat ID or phone number: 1234');
});

// An @lid entry also admits the number mapped to it, which WhatsApp may later give to someone else.
test('the chat field says what an @lid entry admits, only while one is listed', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  const chats = screen.getByLabelText('Chat access (optional)');
  const lidHint = /An @lid entry also admits the phone number currently mapped to it/;
  fireEvent.change(chats, { target: { value: '6281234\n120363000@g.us' } });
  assert.equal(screen.queryByText(lidHint) === null, true, 'no hint without an @lid entry');
  assert.equal(chats.getAttribute('aria-describedby'), null);

  fireEvent.change(chats, { target: { value: '6281234\n99887766554433@LID' } });
  const hint = screen.getByText(lidHint);
  assert.ok(hint.id);
  assert.equal(chats.getAttribute('aria-describedby'), hint.id);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  assert.equal(create.disabled, false, 'the hint does not block the create');
});

test('an edit in native digits for the chat already stored sends nothing', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const save = await openEdit({ ...billingBot, allowedChats: ['6281234@c.us'] });
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), {
    target: { value: '\u0666\u0662\u0668\u0661\u0662\u0663\u0664' },
  });
  fireEvent.click(save);
  await waitFor(() => assert.equal(screen.queryByRole('button', { name: 'Save' }) === null, true));
  assert.deepEqual(updateBodies, []);
});

// The key exists once the request lands; a modal closed meanwhile would leave its one-time secret
// unseen and pop it up on the next Create API Key click.
test('the create modal stays open until the request settles and then shows the secret', async () => {
  const { screen, fireEvent } = rtl;
  let release = (): void => {};
  createGate = new Promise(resolve => {
    release = resolve;
  });
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.click(create);
  const cancel = await screen.findByRole<HTMLButtonElement>('button', { name: 'Cancel' });
  await rtl.waitFor(() => assert.equal(cancel.disabled, true, 'Cancel is live while the key is being created'));
  assert.equal(screen.queryByRole('button', { name: 'Close' }) === null, true, 'the close button is live mid-request');
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.mouseDown(document.querySelector('.modal-overlay') as HTMLElement);
  screen.getByRole('dialog');
  release();
  await screen.findByText('owa_k1_new');
});

// The secret is shown once: closing the dialog that shows it drops it, and the next Create opens the form.
test('closing the dialog that shows a new key drops the secret, and Create opens the form again', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.click(create);
  await screen.findByText('owa_k1_new');

  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  assert.equal(screen.queryByRole('dialog') === null, true, 'the dialog stayed open');
  fireEvent.click(screen.getByRole('button', { name: 'Create API Key' }));
  assert.equal(screen.queryByText('owa_k1_new') === null, true, 'the previous secret is shown again');
  assert.equal(screen.getByLabelText<HTMLInputElement>('Name').value, '');
  assert.ok(screen.getByRole('button', { name: 'Create' }));
});

// The secret is shown only here. An Escape or a click beside the dialog closed it before it was copied, leaving an
// active key nobody holds, so the dialog that shows it closes only on its Close button.
test('a new key stays on screen through Escape and a click beside the dialog, until Close', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.click(create);
  await screen.findByText('owa_k1_new');

  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(screen.queryByText('owa_k1_new') === null, false, 'Escape dismissed the one-time key');
  fireEvent.mouseDown(document.querySelector('.modal-overlay') as HTMLElement);
  assert.equal(screen.queryByText('owa_k1_new') === null, false, 'a click beside the dialog dismissed the key');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  assert.equal(screen.queryByRole('dialog') === null, true, 'Close left the dialog open');
});

// The gateway counts an emoji, with or without its presentation selector, as one character.
test('a name of two emoji keeps Create disabled', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  for (const name of ['\u{1F511}\u{1F511}', '\u2714\uFE0F\u2714\uFE0F']) {
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: name } });
    assert.equal(create.disabled, true, `Create is enabled for ${name}`);
    screen.getByText('Use at least 3 characters.');
  }
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: '\u{1F511}\u{1F511}\u{1F511}' } });
  assert.equal(create.disabled, false);
});

// A production gateway refuses a name over 100 characters with a bare "Bad Request". It counts code
// points, while a maxlength attribute counts UTF-16 units and would cut an emoji name at 50.
test('a key name over the 100 characters the gateway takes keeps Create disabled', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  const name = screen.getByLabelText<HTMLInputElement>('Name');
  assert.equal(name.hasAttribute('maxlength'), false);
  fireEvent.change(name, { target: { value: '\u{1F511}'.repeat(100) } });
  assert.equal(create.disabled, false, 'Create is disabled for a 100-character name');
  const regions = screen.queryAllByRole('status');
  fireEvent.change(name, { target: { value: '\u{1F511}'.repeat(101) } });
  assert.equal(create.disabled, true, 'Create is enabled for a 101-character name');
  // A live region mounted together with its text is often not announced, so the hint fills one already there.
  assert.ok(regions.includes(screen.getByText('Limited to 100 characters (101 now).')));
});

test('an IP or chat line the gateway would refuse keeps Create disabled and names the line', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.change(screen.getByLabelText('Allowed IP addresses (optional)'), {
    target: { value: '10.0.0.1\n10.0.0.0/33' },
  });
  assert.equal(create.disabled, true);
  screen.getByText('Not an IPv4 address or CIDR range: 10.0.0.0/33');

  fireEvent.change(screen.getByLabelText('Allowed IP addresses (optional)'), { target: { value: '10.0.0.1' } });
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), { target: { value: 'sales-team' } });
  assert.equal(create.disabled, true);
  screen.getByText('Not a chat ID or phone number: sales-team');
  fireEvent.click(create);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(createBody, undefined);
});

test('switching the new key to admin hides and drops the chat list', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'root-key' } });
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), { target: { value: '120363000@g.us' } });
  fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'admin' } });
  assert.equal(screen.queryByLabelText('Chat access (optional)') === null, true);
  fireEvent.click(create);
  await waitFor(() => assert.ok(createBody));
  assert.deepEqual(createBody, { name: 'root-key', role: 'admin' });
});

test('a key row shows its IP, chat and expiry limits, and an expired key is not badged active', async () => {
  keyList = [
    {
      ...billingBot,
      allowedIps: ['10.0.0.1', '10.0.0.0/8'],
      allowedChats: ['120363000@g.us'],
      expiresAt: '2020-01-01T00:00:00.000Z',
    },
    { ...billingBot, id: 'key-2', name: 'open-key', keyPrefix: 'owa_k1cd' },
  ];
  renderApiKeys();
  await rtl.screen.findByText('IPs: 2');
  rtl.screen.getByText('Chats: 1');
  rtl.screen.getByText(/^Expired .+/);
  const rows = Array.from(document.querySelectorAll('tbody tr'));
  assert.equal(rows[0].querySelector('.status-badge')?.textContent, 'Expired');
  assert.equal(rows[1].querySelector('.status-badge')?.textContent, 'Active');
  assert.equal(rows[1].querySelector('.restrictions-cell')?.textContent, 'None');
});

test('an active admin key can be edited; a revoked key cannot', async () => {
  keyList = [
    { ...billingBot, role: 'admin' },
    { ...billingBot, id: 'key-2', name: 'old-key', keyPrefix: 'owa_k1cd', isActive: false },
  ];
  renderApiKeys();
  await rtl.screen.findByText('owa_k1ab****');
  assert.equal(rtl.screen.getAllByTitle('Edit access').length, 1);
  rtl.fireEvent.click(rtl.screen.getByTitle('Edit access'));
  // Admin keys stay unscoped in the dashboard: no session or chat fields.
  assert.equal(rtl.screen.queryByLabelText('Chat access (optional)') === null, true);
  rtl.screen.getByLabelText('Allowed IP addresses (optional)');
});

test('a restricted signed-in key offers Edit only on keys that block everything it blocks', async () => {
  keyList = [
    { ...billingBot, deniedPermissions: ['messages:read', 'messages:send'] },
    { ...billingBot, id: 'key-2', name: 'ops', keyPrefix: 'owa_k1cd', deniedPermissions: [] },
  ];
  renderApiKeys(['messages:read']);
  await rtl.screen.findByText('owa_k1cd****');
  const rows = Array.from(document.querySelectorAll('tbody tr'));
  assert.equal(rows[0].querySelectorAll('[title="Edit access"]').length, 1);
  assert.equal(rows[1].querySelectorAll('[title="Edit access"]').length, 0);
});

test('a restricted signed-in key offers Revoke and Delete only on keys that block everything it blocks, and on itself', async () => {
  keyList = [
    { ...billingBot, deniedPermissions: ['messages:read', 'messages:send'] },
    { ...billingBot, id: 'key-2', name: 'ops', keyPrefix: 'owa_k1cd', deniedPermissions: [] },
    // The signed-in key's own row, as stored before it was given the block the gateway now reports for it.
    { ...billingBot, id: 'actor-key', name: 'me', keyPrefix: 'owa_k1ef', role: 'admin', deniedPermissions: [] },
  ];
  renderApiKeys(['messages:read']);
  await rtl.screen.findByText('owa_k1ef****');
  const rows = Array.from(document.querySelectorAll('tbody tr'));
  for (const [row, offered] of [
    [rows[0], 1],
    [rows[1], 0],
    [rows[2], 1],
  ] as const) {
    assert.equal(row.querySelectorAll('[title="Revoke"]').length, offered);
    assert.equal(row.querySelectorAll('[title="Delete"]').length, offered);
  }
});

test('an unrestricted signed-in key offers Revoke and Delete on every key', async () => {
  keyList = [billingBot, { ...billingBot, id: 'key-2', name: 'ops', keyPrefix: 'owa_k1cd', deniedPermissions: [] }];
  renderApiKeys();
  await rtl.screen.findByText('owa_k1cd****');
  assert.equal(rtl.screen.getAllByTitle('Revoke').length, 2);
  assert.equal(rtl.screen.getAllByTitle('Delete').length, 2);
});

// The gateway holds a capability-restricted admin to its own IP list and expiry: a key it creates with either field
// empty takes them, and an update that clears or widens them is refused. Restricted is read from the session, the IP
// list and expiry from the signed-in key's own row.
const anyAddress = 'One IP address or CIDR range per line. Leave empty to accept any address.';
const neverExpires = "In this browser's time zone. Leave empty for a key that never expires.";
const ownIpsOrEmpty =
  'One IP address or CIDR range per line, within the list of your current API key. Leave empty to use that list.';
const ownExpiryOrEmpty =
  "In this browser's time zone, no later than the expiry of your current API key. Leave empty to use that expiry.";
const ownIps =
  "One IP address or CIDR range per line, within the list of your current API key. This key's list cannot be left empty.";
const ownIpsNamed =
  'One IP address or CIDR range per line, within the list of your current API key. That list is longer than a new key can take, so this field cannot be left empty.';
const ownExpiry =
  "In this browser's time zone, no later than the expiry of your current API key. This key's expiry cannot be removed.";
const limitHints = () =>
  [...rtl.screen.getByRole('dialog').querySelectorAll('.key-field-hint')]
    .map(hint => String(hint.textContent))
    .filter(text => /^(One IP address|In this browser's time zone)/.test(text));
const signedInRow = (limits: Record<string, unknown>) => ({
  ...billingBot,
  id: 'actor-key',
  name: 'me',
  keyPrefix: 'owa_k1ef',
  role: 'admin',
  deniedPermissions: ['messages:read'],
  ...limits,
});
const ownLimits = { allowedIps: ['10.0.0.0/8'], expiresAt: '2027-03-04T05:06:59.000Z' };

test('a restricted signed-in key with an IP list and an expiry offers its actions only on keys within them, and on itself', async () => {
  const inside = {
    deniedPermissions: ['messages:read'],
    allowedIps: ['10.1.2.0/24'],
    expiresAt: '2027-01-02T03:04:00Z',
  };
  keyList = [
    { ...billingBot, ...inside },
    { ...billingBot, ...inside, id: 'key-2', name: 'any-address', allowedIps: [] },
    { ...billingBot, ...inside, id: 'key-3', name: 'elsewhere', allowedIps: ['10.0.0.1', '192.168.0.1'] },
    { ...billingBot, ...inside, id: 'key-4', name: 'wider', allowedIps: ['10.0.0.0/7'] },
    { ...billingBot, ...inside, id: 'key-5', name: 'never-expires', expiresAt: null },
    { ...billingBot, ...inside, id: 'key-6', name: 'expires-later', expiresAt: '2027-03-04T05:07:00Z' },
    signedInRow(ownLimits),
  ];
  renderApiKeys(['messages:read']);
  await rtl.screen.findByText('owa_k1ef****');
  const offered = (name: string) => {
    const row = rtl.screen.getByText(name).closest('tr')!;
    return ['Edit access', 'Revoke', 'Delete'].map(title => row.querySelectorAll(`[title="${title}"]`).length);
  };
  assert.deepEqual(offered('billing-bot'), [1, 1, 1]);
  for (const name of ['any-address', 'elsewhere', 'wider', 'never-expires', 'expires-later']) {
    assert.deepEqual(offered(name), [0, 0, 0], name);
  }
  assert.deepEqual(offered('me'), [1, 1, 1]);
});

test('the create form says a key left without an IP list or expiry takes those of a restricted signed-in key', async () => {
  for (const [limits, hints] of [
    [ownLimits, [ownIpsOrEmpty, ownExpiryOrEmpty]],
    [{ allowedIps: ownLimits.allowedIps }, [ownIpsOrEmpty, neverExpires]],
    [{ expiresAt: ownLimits.expiresAt }, [anyAddress, ownExpiryOrEmpty]],
    [{}, [anyAddress, neverExpires]],
  ] as const) {
    keyList = [billingBot, signedInRow(limits)];
    await openCreate(['messages:read']);
    assert.deepEqual(limitHints(), hints, JSON.stringify(limits));
    rtl.cleanup();
  }
});

test('the create form keeps the open-key hints for an unrestricted signed-in key with an IP list and an expiry', async () => {
  window.sessionStorage.setItem('openwa_api_key_id', 'actor-key');
  keyList = [billingBot, signedInRow({ ...ownLimits, deniedPermissions: [] })];
  await openCreate();
  assert.deepEqual(limitHints(), [anyAddress, neverExpires]);
});

test('the editor offers no empty IP list or expiry under a restricted signed-in key that has them', async () => {
  const fenced = {
    ...billingBot,
    deniedPermissions: ['messages:read'],
    allowedIps: ['10.0.0.5'],
    expiresAt: '2027-01-02T03:04:00.000Z',
  };
  for (const [limits, hints, removable] of [
    [ownLimits, [ownIps, ownExpiry], false],
    [{}, [anyAddress, neverExpires], true],
  ] as const) {
    keyList = [fenced, signedInRow(limits)];
    renderApiKeys(['messages:read']);
    const row = (await rtl.screen.findByText('billing-bot')).closest('tr');
    assert.ok(row);
    rtl.fireEvent.click(rtl.within(row).getByTitle('Edit access'));
    assert.deepEqual(limitHints(), hints, JSON.stringify(limits));
    // The gateway refuses an update that removes the expiry, so the editor does not offer it.
    assert.equal(
      rtl.screen.queryByRole('button', { name: 'Remove expiry' }) !== null,
      removable,
      JSON.stringify(limits),
    );
    rtl.cleanup();
  }
});

test('a half-filled expiry under a restricted signed-in key that expires names that expiry as the limit', async () => {
  const { screen, fireEvent } = rtl;
  const ownExpiryInvalid = 'Enter a complete date and time no later than the expiry of your current API key.';
  keyList = [billingBot, signedInRow(ownLimits)];
  const create = await openCreate(['messages:read']);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  markExpiryIncomplete();
  fireEvent.click(create);
  assert.equal((await screen.findByText(/^Enter a complete date and time/)).textContent, ownExpiryInvalid);
  assert.equal(createBody, undefined);

  rtl.cleanup();
  keyList = [
    {
      ...billingBot,
      deniedPermissions: ['messages:read'],
      allowedIps: ['10.0.0.5'],
      expiresAt: '2027-01-02T03:04:00.000Z',
    },
    signedInRow(ownLimits),
  ];
  renderApiKeys(['messages:read']);
  const row = (await screen.findByText('billing-bot')).closest('tr');
  assert.ok(row);
  fireEvent.click(rtl.within(row).getByTitle('Edit access'));
  // A blank segment leaves the input without a value, as no expiry at all does.
  fireEvent.change(screen.getByLabelText('Expires at (optional)'), { target: { value: '' } });
  markExpiryIncomplete();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  assert.equal((await screen.findByText(/^Enter a complete date and time/)).textContent, ownExpiryInvalid);
  assert.deepEqual(updateBodies, []);
});

test('a restricted signed-in key with an IP list holds Create and Save on a list outside it', async () => {
  const { screen, fireEvent } = rtl;
  const ips = () => screen.getByLabelText('Allowed IP addresses (optional)');
  keyList = [billingBot, signedInRow(ownLimits)];
  const create = await openCreate(['messages:read']);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.change(ips(), { target: { value: '10.0.0.7\n11.0.0.1' } });
  assert.equal(create.disabled, true);
  screen.getByText('Not within the list of your current API key: 11.0.0.1');
  fireEvent.change(ips(), { target: { value: '10.0.0.7' } });
  assert.equal(create.disabled, false);
  rtl.cleanup();

  const fenced = {
    ...billingBot,
    deniedPermissions: ['messages:read'],
    allowedIps: ['10.0.0.5'],
    expiresAt: '2027-01-02T03:04:00.000Z',
  };
  keyList = [fenced, signedInRow(ownLimits)];
  renderApiKeys(['messages:read']);
  const row = (await screen.findByText('billing-bot')).closest('tr');
  assert.ok(row);
  fireEvent.click(rtl.within(row).getByTitle('Edit access'));
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
  fireEvent.change(ips(), { target: { value: '192.0.2.1' } });
  assert.equal(save.disabled, true);
  screen.getByText('Not within the list of your current API key: 192.0.2.1');
  fireEvent.change(ips(), { target: { value: '10.0.0.9' } });
  assert.equal(save.disabled, false);
});

// Under such a key the gateway refuses, and audits, an update that empties a key's IP list or removes its expiry, and a
// key created or changed to expire after the signed-in key does.
test('a restricted signed-in key with an IP list and an expiry holds back the changes the gateway refuses', async () => {
  const { screen, fireEvent } = rtl;
  const ownExpiryInvalid = 'Enter a complete date and time no later than the expiry of your current API key.';
  const fenced = {
    ...billingBot,
    deniedPermissions: ['messages:read'],
    allowedIps: ['10.0.0.5'],
    expiresAt: '2027-01-02T03:04:00.000Z',
  };
  const editFenced = async (): Promise<HTMLButtonElement> => {
    keyList = [fenced, signedInRow(ownLimits)];
    renderApiKeys(['messages:read']);
    const row = (await screen.findByText('billing-bot')).closest('tr');
    assert.ok(row);
    fireEvent.click(rtl.within(row).getByTitle('Edit access'));
    return screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
  };
  // Later than the signed-in key's expiry in every time zone.
  const later = '2027-03-05T00:00';

  let save = await editFenced();
  fireEvent.change(screen.getByLabelText('Allowed IP addresses (optional)'), { target: { value: '' } });
  assert.equal(save.disabled, true, 'an emptied IP list');
  fireEvent.change(screen.getByLabelText('Allowed IP addresses (optional)'), { target: { value: '10.0.0.6' } });
  assert.equal(save.disabled, false);
  rtl.cleanup();

  for (const expires of ['', later]) {
    save = await editFenced();
    fireEvent.change(screen.getByLabelText('Expires at (optional)'), { target: { value: expires } });
    fireEvent.click(save);
    assert.equal((await screen.findByText(/^Enter a complete date and time/)).textContent, ownExpiryInvalid, expires);
    assert.deepEqual(updateBodies, [], expires);
    rtl.cleanup();
  }

  keyList = [billingBot, signedInRow(ownLimits)];
  const create = await openCreate(['messages:read']);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.change(screen.getByLabelText('Expires at (optional)'), { target: { value: later } });
  fireEvent.click(create);
  assert.equal((await screen.findByText(/^Enter a complete date and time/)).textContent, ownExpiryInvalid);
  assert.equal(createBody, undefined);
});

async function openEdit(key: Record<string, unknown>): Promise<HTMLButtonElement> {
  keyList = [key];
  renderApiKeys();
  await rtl.screen.findByText(`${String(key.keyPrefix)}****`);
  rtl.fireEvent.click(rtl.screen.getByTitle('Edit access'));
  return rtl.screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
}

test('saving an untouched key sends nothing, even with an expiry and lists set', async () => {
  const save = await openEdit({
    ...billingBot,
    allowedIps: ['10.0.0.1'],
    allowedChats: ['6281234@c.us'],
    allowedSessions: ['sess-gone'],
    expiresAt: '2027-03-04T05:06:59.000Z',
  });
  rtl.fireEvent.click(save);
  await rtl.waitFor(() => assert.equal(rtl.screen.queryByRole('button', { name: 'Save' }) === null, true));
  assert.deepEqual(updateBodies, []);
});

// The gateway blocks a key from everything while its stored list holds a name this release does not know. Only a change
// to the picker replaces that list (with the names it shows); any other edit leaves it, and the block, as stored.
test('a key whose stored list holds an unknown name keeps it through an edit that leaves the picker alone', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  for (const deniedPermissions of [['messages:read', 'messages:future'], ['messages:future']]) {
    const save = await openEdit({ ...billingBot, deniedPermissions });
    fireEvent.change(screen.getByLabelText('Allowed IP addresses (optional)'), { target: { value: '10.0.0.1' } });
    fireEvent.click(save);
    await waitFor(() => assert.equal(updateBodies.length, 1));
    assert.deepEqual(updateBodies[0], { allowedIps: ['10.0.0.1'] }, `stored ${deniedPermissions.join(', ')}`);
    rtl.cleanup();
    queryClient?.clear();
    updateBodies = [];
  }
});

test('the edit dialog names the stored names this release does not know, and only for such a key', async () => {
  const { screen } = rtl;
  await openEdit({ ...billingBot, deniedPermissions: ['messages:read', 'messages:future'] });
  const note = screen.getByText(/messages:future/, { selector: '[role="note"]' });
  assert.match(note.textContent ?? '', /blocked from everything/);
  rtl.cleanup();
  queryClient?.clear();

  await openEdit({ ...billingBot, deniedPermissions: ['messages:read'] });
  assert.equal(screen.queryByText(/blocked from everything/) === null, true, 'a known list was called unknown');
});

test('a change to the picker replaces a stored list holding an unknown name with the names it shows', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const save = await openEdit({ ...billingBot, deniedPermissions: ['messages:read', 'messages:future'] });
  fireEvent.click(screen.getByRole('checkbox', { name: 'messages:send' }));
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.deepEqual(updateBodies[0], { deniedPermissions: ['messages:read', 'messages:send'] });
});

test('a key whose stored names are all unknown is cleared by a change to the picker', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const save = await openEdit({ ...billingBot, deniedPermissions: ['messages:future'] });
  const box = screen.getByRole('checkbox', { name: 'messages:send' });
  fireEvent.click(box);
  fireEvent.click(box);
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.deepEqual(updateBodies[0], { deniedPermissions: [] });
});

test('an edit sends only what changed', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  let save = await openEdit({ ...billingBot, expiresAt: '2027-03-04T05:06:59.000Z' });
  fireEvent.click(screen.getByRole('button', { name: 'Remove expiry' }));
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), { target: { value: '6281234' } });
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.deepEqual(updateBodies[0], { allowedChats: ['6281234@c.us'], expiresAt: null });

  rtl.cleanup();
  save = await openEdit({ ...billingBot, allowedSessions: ['sess-1'] });
  fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'admin' } });
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 2));
  assert.deepEqual(updateBodies[1], { role: 'admin', allowedSessions: [] });
});

test('a bad IP line keeps Save disabled in the editor', async () => {
  const { screen, fireEvent } = rtl;
  const save = await openEdit(billingBot);
  fireEvent.change(screen.getByLabelText('Allowed IP addresses (optional)'), { target: { value: '::1' } });
  assert.equal(save.disabled, true);
  screen.getByText('Not an IPv4 address or CIDR range: ::1');
  fireEvent.click(save);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(updateBodies, []);
});

// A list stored before the gateway checked entries, or before a chat rule tightened, is not sent when
// left as it is, so its old entries must not block an unrelated edit.
test('an untouched list with an entry the form would refuse does not block Save', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const save = await openEdit({
    ...billingBot,
    allowedIps: ['fd00::1', '10.0.0.1'],
    allowedChats: ['legacy-chat'],
    expiresAt: '2027-03-04T05:06:59.000Z',
  });
  assert.equal(save.disabled, false);
  fireEvent.click(screen.getByRole('button', { name: 'Remove expiry' }));
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.deepEqual(updateBodies[0], { expiresAt: null });

  // Once the list is edited it is sent whole, so every entry is checked again.
  rtl.cleanup();
  const edited = await openEdit({ ...billingBot, allowedIps: ['fd00::1', '10.0.0.1'] });
  fireEvent.change(screen.getByLabelText('Allowed IP addresses (optional)'), { target: { value: 'fd00::1' } });
  assert.equal(edited.disabled, true);
  screen.getByText('Not an IPv4 address or CIDR range: fd00::1');
});

// The gateway answers a list of more than 2000 chats with 400 and, in production, words it as a bare
// "Bad Request". The form counts entries itself, so it has to hold the same bound the gateway publishes
// and spare a stored list that the update does not send.
const chatList = (count: number, offset = 0): string =>
  Array.from({ length: count }, (_, i) => `1203630${String(offset + i).padStart(9, '0')}@g.us`).join('\n');

test('the form holds the chat limit the gateway publishes', () => {
  const contract = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../openapi.json', import.meta.url)), 'utf8'),
  ) as {
    components: { schemas: Record<string, { properties: { allowedChats: { maxItems: number } } }> };
  };
  for (const dto of ['CreateApiKeyDto', 'UpdateApiKeyDto']) {
    assert.equal(contract.components.schemas[dto].properties.allowedChats.maxItems, ALLOWED_CHATS_MAX);
  }
});

test('a chat list at the limit keeps Create enabled and one past it disables it', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), { target: { value: chatList(ALLOWED_CHATS_MAX) } });
  assert.equal(create.disabled, false);
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), {
    target: { value: chatList(ALLOWED_CHATS_MAX + 1) },
  });
  assert.equal(create.disabled, true);
});

test('a stored list past the limit does not block an unrelated edit, and a new one does', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const stored = chatList(ALLOWED_CHATS_MAX + 1).split('\n');
  const save = await openEdit({ ...billingBot, allowedChats: stored, expiresAt: '2027-03-04T05:06:59.000Z' });
  // Left as stored it is not sent, so its length is not checked.
  assert.equal(save.disabled, false);
  fireEvent.click(screen.getByRole('button', { name: 'Remove expiry' }));
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.deepEqual(updateBodies[0], { expiresAt: null });

  // Replaced, it is sent whole, so it is counted again.
  rtl.cleanup();
  const edited = await openEdit({ ...billingBot, allowedChats: stored });
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), {
    target: { value: chatList(ALLOWED_CHATS_MAX + 1, 100_000) },
  });
  assert.equal(edited.disabled, true);
});

// The gateway caps the IP list the same way.
const ipList = (count: number, offset = 0): string =>
  Array.from({ length: count }, (_, i) => {
    const n = offset + i;
    return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
  }).join('\n');

test('the form holds the IP limit the gateway publishes', () => {
  const contract = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../openapi.json', import.meta.url)), 'utf8'),
  ) as {
    components: { schemas: Record<string, { properties: { allowedIps: { maxItems: number } } }> };
  };
  for (const dto of ['CreateApiKeyDto', 'UpdateApiKeyDto']) {
    assert.equal(contract.components.schemas[dto].properties.allowedIps.maxItems, ALLOWED_IPS_MAX);
  }
});

test('an IP list at the limit keeps Create enabled and one past it disables it with the reason', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  const ips = screen.getByLabelText('Allowed IP addresses (optional)');
  fireEvent.change(ips, { target: { value: ipList(ALLOWED_IPS_MAX) } });
  assert.equal(create.disabled, false);
  fireEvent.change(ips, { target: { value: ipList(ALLOWED_IPS_MAX + 1) } });
  assert.equal(create.disabled, true);
  screen.getByText('Too many IP addresses and ranges (2001): a key may list at most 2000.');
});

test('a restricted signed-in key whose own IP list is past the limit holds Create until the new key names one', async () => {
  const { screen, fireEvent } = rtl;
  for (const [count, hint, createsEmpty] of [
    [ALLOWED_IPS_MAX, ownIpsOrEmpty, true],
    [ALLOWED_IPS_MAX + 1, ownIpsNamed, false],
  ] as const) {
    keyList = [billingBot, signedInRow({ allowedIps: ipList(count).split('\n') })];
    const create = await openCreate(['messages:read']);
    assert.deepEqual(limitHints(), [hint, neverExpires], String(count));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
    assert.equal(create.disabled, !createsEmpty, String(count));
    fireEvent.change(screen.getByLabelText('Allowed IP addresses (optional)'), { target: { value: '10.0.0.1' } });
    assert.equal(create.disabled, false, String(count));
    rtl.cleanup();
  }
});

test('a stored IP list past the limit does not block an unrelated edit, and a new one does', async () => {
  const { screen, fireEvent } = rtl;
  const stored = ipList(ALLOWED_IPS_MAX + 1).split('\n');
  const save = await openEdit({ ...billingBot, allowedIps: stored });
  assert.equal(save.disabled, false);

  rtl.cleanup();
  const edited = await openEdit({ ...billingBot, allowedIps: stored });
  fireEvent.change(screen.getByLabelText('Allowed IP addresses (optional)'), {
    target: { value: ipList(ALLOWED_IPS_MAX + 1, 100_000) },
  });
  assert.equal(edited.disabled, true);
});

test('the form holds the session limit the gateway publishes', () => {
  const contract = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../openapi.json', import.meta.url)), 'utf8'),
  ) as {
    components: { schemas: Record<string, { properties: { allowedSessions: { maxItems: number } } }> };
  };
  for (const dto of ['CreateApiKeyDto', 'UpdateApiKeyDto']) {
    assert.equal(contract.components.schemas[dto].properties.allowedSessions.maxItems, ALLOWED_SESSIONS_MAX);
  }
});

test('a stored session list past the limit does not block an unrelated edit, and unticking one of it does', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const stored = Array.from({ length: ALLOWED_SESSIONS_MAX + 2 }, (_, index) => `sess-${index}`);
  const save = await openEdit({ ...billingBot, allowedSessions: stored, expiresAt: '2027-03-04T05:06:59.000Z' });
  // Left as stored it is not sent, so its length is not checked.
  assert.equal(save.disabled, false);
  fireEvent.click(screen.getByRole('button', { name: 'Remove expiry' }));
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.deepEqual(updateBodies[0], { expiresAt: null });

  rtl.cleanup();
  const edited = await openEdit({ ...billingBot, allowedSessions: stored });
  fireEvent.click(screen.getByLabelText('sess-0'));
  assert.equal(edited.disabled, true);
  screen.getByText('Too many sessions (2001): a key may list at most 2000.');

  fireEvent.click(screen.getByLabelText('sess-1'));
  assert.equal(edited.disabled, false);
});

// A promotion to admin clears the session list, so its length no longer holds the form.
test('a session list past the limit stops holding Save once the key is made an admin', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const stored = Array.from({ length: ALLOWED_SESSIONS_MAX + 2 }, (_, index) => `sess-${index}`);
  const save = await openEdit({ ...billingBot, allowedSessions: stored });
  fireEvent.click(screen.getByLabelText('sess-0'));
  assert.equal(save.disabled, true);

  fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'admin' } });
  assert.equal(save.disabled, false);
  assert.equal(screen.queryByText('Too many sessions (2001): a key may list at most 2000.'), null);
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.equal(updateBodies[0].role, 'admin');
  assert.deepEqual(updateBodies[0].allowedSessions, []);
});

// A key written before the gateway checked its session list can hold a repeat or a padded id, which an update refuses.
test('a stored session list with a repeat is saved without it once a session is unticked', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const save = await openEdit({ ...billingBot, allowedSessions: ['sess-a', 'sess-a', 'sess-b'] });
  fireEvent.click(screen.getByLabelText('sess-b'));
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.deepEqual(updateBodies[0], { allowedSessions: ['sess-a'] });
});

test('a stored session id the gateway would refuse holds Save, named, until it is unticked', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const save = await openEdit({ ...billingBot, allowedSessions: [' sess-a', 'sess-b', 'sess-c'] });
  assert.equal(save.disabled, false);
  fireEvent.click(screen.getByLabelText('sess-b'));
  assert.equal(save.disabled, true);
  screen.getByText('Not a session ID a key can hold: " sess-a". Untick it.');

  fireEvent.click(screen.getByLabelText('" sess-a"'));
  assert.equal(save.disabled, false);
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.deepEqual(updateBodies[0], { allowedSessions: ['sess-c'] });
});

// A list stored with a trailing comma reads back with a blank id; one padded with a tab is shown escaped, in its row and
// in the message alike, so the row the message names can be found.
test('a stored blank or tab-padded session id is named as its row shows it', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const save = await openEdit({ ...billingBot, allowedSessions: ['sess-a', '', 'sess-b\t', 'sess-c'] });
  fireEvent.click(screen.getByLabelText('sess-c'));
  assert.equal(save.disabled, true);
  screen.getByText('Not a session ID a key can hold: "". Untick it.');

  fireEvent.click(screen.getByLabelText('""'));
  assert.equal(save.disabled, true);
  screen.getByText('Not a session ID a key can hold: "sess-b\\t". Untick it.');

  fireEvent.click(screen.getByLabelText('"sess-b\\t"'));
  assert.equal(save.disabled, false);
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.deepEqual(updateBodies[0], { allowedSessions: ['sess-a'] });
});

// No live session should carry such an id; the create form checks the sessions it sends all the same, and shows the id
// quoted rather than the session's name, as the message names it.
test('the create form names a session id the gateway would refuse and holds Create', async () => {
  const { screen, fireEvent } = rtl;
  sessionList = [{ id: 'sess-x ', name: 'trailing-space', status: 'ready' }];
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  assert.equal(create.disabled, false);
  fireEvent.click(await screen.findByLabelText('"sess-x "'));
  assert.equal(create.disabled, true);
  screen.getByText('Not a session ID a key can hold: "sess-x ". Untick it.');
});

test('a refused update keeps the editor open and shows the reason', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  updateStatus = 409;
  const save = await openEdit({ ...billingBot, role: 'admin' });
  fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'viewer' } });
  fireEvent.click(save);
  await screen.findByText('Cannot remove the last active admin key');
  await waitFor(() => assert.equal(save.disabled, false));
  screen.getByRole('button', { name: 'Save' });
});

test('editing the key the dashboard is signed in with warns before saving', async () => {
  window.sessionStorage.setItem('openwa_api_key_id', billingBot.id);
  await openEdit(billingBot);
  rtl.screen.getByText(/This dashboard is signed in with this key/);
  rtl.cleanup();
  window.sessionStorage.setItem('openwa_api_key_id', 'key-other');
  await openEdit(billingBot);
  assert.equal(rtl.screen.queryByText(/This dashboard is signed in with this key/) === null, true);
});

// The key seeded from API_MASTER_KEY lists a fixed marker instead of a prefix; matching by the
// session's non-secret apiKeyId identifies it unambiguously without storing any raw key.
const masterKey = {
  ...billingBot,
  id: 'key-master',
  name: 'Default Admin Key',
  keyPrefix: '(master key)',
  role: 'admin',
};

async function openEditOf(list: Record<string, unknown>[], name: string): Promise<void> {
  keyList = list;
  renderApiKeys();
  const row = (await rtl.screen.findByText(name)).closest('tr');
  assert.ok(row, `no table row for ${name}`);
  rtl.fireEvent.click(rtl.within(row).getByTitle('Edit access'));
  await rtl.screen.findByRole('button', { name: 'Save' });
}

const signedInNote = () => rtl.screen.queryByText(/This dashboard is signed in with this key/);

test('editing the key seeded from API_MASTER_KEY warns when the dashboard is signed in with it', async () => {
  window.sessionStorage.setItem('openwa_api_key_id', masterKey.id);
  await openEditOf([masterKey, billingBot], 'Default Admin Key');
  assert.notEqual(signedInNote(), null);
  rtl.cleanup();
  await openEditOf([masterKey, billingBot], 'billing-bot');
  assert.equal(signedInNote(), null);
});

test('editing the key seeded from API_MASTER_KEY does not warn when the dashboard is signed in with another key', async () => {
  window.sessionStorage.setItem('openwa_api_key_id', billingBot.id);
  await openEditOf([masterKey, billingBot], 'Default Admin Key');
  assert.equal(signedInNote(), null);
  rtl.cleanup();
  await openEditOf([masterKey, billingBot], 'billing-bot');
  assert.notEqual(signedInNote(), null);
});

// A datetime-local with a blank segment reports value '' (as an empty field does) and sets badInput.
// jsdom never sets badInput, so it is stubbed on the element. As in a browser, assigning the element's
// value from code wipes the leftover segments; the value fireEvent.change types goes through the
// prototype setter and leaves them.
function markExpiryIncomplete(): void {
  const input = rtl.screen.getByLabelText<HTMLInputElement>('Expires at (optional)');
  let incomplete = true;
  const own = Object.getOwnPropertyDescriptor(input, 'value');
  const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  Object.defineProperty(input, 'value', {
    configurable: true,
    get: () => (own?.get ?? proto!.get!).call(input),
    set: (value: string) => {
      incomplete = false;
      (own?.set ?? proto!.set!).call(input, value);
    },
  });
  Object.defineProperty(input, 'validity', {
    configurable: true,
    get: () => ({ valid: !incomplete, badInput: incomplete }),
  });
}

const invalidExpiry =
  'Enter a complete date and time no later than the year 9999, or clear the field for a key that never expires.';

test('a half-filled expiry blocks Create and Save instead of meaning no expiry', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  markExpiryIncomplete();
  fireEvent.click(create);
  await screen.findByText(invalidExpiry);
  assert.equal(createBody, undefined);

  rtl.cleanup();
  const save = await openEdit({ ...billingBot, expiresAt: '2027-03-04T05:06:59.000Z' });
  fireEvent.change(screen.getByLabelText('Expires at (optional)'), { target: { value: '' } });
  markExpiryIncomplete();
  fireEvent.click(save);
  await screen.findByText(invalidExpiry);
  assert.deepEqual(updateBodies, []);
});

test('Remove expiry clears a half-filled expiry so Save drops it', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const save = await openEdit({ ...billingBot, expiresAt: '2027-03-04T05:06:59.000Z' });
  markExpiryIncomplete();
  // Deleting one segment turns the value to '' while the others stay filled.
  fireEvent.change(screen.getByLabelText('Expires at (optional)'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Remove expiry' }));
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.deepEqual(updateBodies[0], { expiresAt: null });

  rtl.cleanup();
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.change(screen.getByLabelText('Expires at (optional)'), { target: { value: '2027-03-04T05:06' } });
  markExpiryIncomplete();
  fireEvent.change(screen.getByLabelText('Expires at (optional)'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Remove expiry' }));
  fireEvent.click(create);
  await waitFor(() => assert.notEqual(createBody, undefined));
  assert.equal(createBody?.expiresAt, undefined);
});

// Typing part of a date into an empty field keeps the value at '', so the browser fires no change
// event; leaving the field (as clicking Create or Save does) must still offer Remove expiry.
test('Remove expiry appears for a partial expiry typed into an empty field', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  markExpiryIncomplete();
  fireEvent.blur(screen.getByLabelText('Expires at (optional)'));
  fireEvent.click(create);
  await screen.findByText(invalidExpiry);
  assert.equal(createBody, undefined);
  fireEvent.click(screen.getByRole('button', { name: 'Remove expiry' }));
  fireEvent.click(create);
  await waitFor(() => assert.notEqual(createBody, undefined));
  assert.deepEqual(createBody, { name: 'crm-bot', role: 'operator', allowedSessions: [] });

  rtl.cleanup();
  const save = await openEdit(billingBot);
  markExpiryIncomplete();
  fireEvent.blur(screen.getByLabelText('Expires at (optional)'));
  fireEvent.click(save);
  await screen.findByText(invalidExpiry);
  assert.deepEqual(updateBodies, []);
  fireEvent.click(screen.getByRole('button', { name: 'Remove expiry' }));
  fireEvent.click(save);
  await waitFor(() => assert.equal(screen.queryByRole('button', { name: 'Save' }) === null, true));
  assert.deepEqual(updateBodies, []);
});

// Chrome takes up to six year digits in a datetime-local without a max, and new Date() cannot parse a
// five-digit year, so such a value used to reach toISOString() and throw.
test('an expiry past the year 9999 blocks Create and Save with a message', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  fireEvent.change(screen.getByLabelText('Expires at (optional)'), { target: { value: '20266-01-01T00:00' } });
  fireEvent.click(create);
  await screen.findByText(invalidExpiry);
  assert.equal(createBody, undefined);

  rtl.cleanup();
  const save = await openEdit(billingBot);
  fireEvent.change(screen.getByLabelText('Expires at (optional)'), { target: { value: '20266-01-01T00:00' } });
  fireEvent.click(save);
  await screen.findByText(invalidExpiry);
  assert.deepEqual(updateBodies, []);
});

async function inTimeZone(zone: string, run: () => Promise<void>): Promise<void> {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

// 9999-12-31T23:00 in New York is 10000-01-01T04:00Z, which serializes with a six-digit year the
// gateway refuses, so the cap follows the browser's offset.
test('west of UTC the expiry cap is the last minute of 9999 in UTC', () =>
  inTimeZone('America/New_York', async () => {
    const { screen, fireEvent } = rtl;
    const create = await openCreate();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
    const input = screen.getByLabelText<HTMLInputElement>('Expires at (optional)');
    assert.equal(input.max, '9999-12-31T18:59');
    fireEvent.change(input, { target: { value: '9999-12-31T23:00' } });
    fireEvent.click(create);
    await screen.findByText(invalidExpiry);
    assert.equal(createBody, undefined);
  }));

// A 9999-12-31T23:59:59Z expiry reads as 10000-01-01T06:59 in Jakarta, past the input's max.
test('east of UTC a stored expiry past the cap does not block an unrelated edit', () =>
  inTimeZone('Asia/Jakarta', async () => {
    const { screen, fireEvent, waitFor } = rtl;
    const save = await openEdit({ ...billingBot, expiresAt: '9999-12-31T23:59:59.000Z' });
    assert.equal(screen.getByLabelText<HTMLInputElement>('Expires at (optional)').max, '9999-12-31T23:59');
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'viewer' } });
    fireEvent.click(save);
    await waitFor(() => assert.equal(updateBodies.length, 1));
    assert.deepEqual(updateBodies[0], { role: 'viewer' });
  }));

test('an expiry Save cannot convert ends in an error toast, not a silent no-op', async () => {
  const { screen, fireEvent } = rtl;
  const save = await openEdit(billingBot);
  const input = screen.getByLabelText<HTMLInputElement>('Expires at (optional)');
  fireEvent.change(input, { target: { value: '20266-01-01T00:00' } });
  // A browser that let the value through as valid.
  Object.defineProperty(input, 'validity', { value: { valid: true }, configurable: true });
  fireEvent.click(save);
  await screen.findByText('Invalid time value');
  assert.deepEqual(updateBodies, []);
});

// The name of a key is free text and is interpolated into the delete confirmation. A name carrying a
// styled tag became a real element with a string `style`, which React throws on, so the page went down.
test('deleting a key whose name carries markup shows the name as text', async () => {
  const { screen, fireEvent } = rtl;
  const name = '<strong style="font-size:50px">boom</strong>';
  keyList = [{ ...billingBot, name }];
  renderApiKeys();
  await screen.findByText('owa_k1ab****');

  fireEvent.click(screen.getByTitle('Delete'));

  const dialog = await screen.findByRole('dialog');
  assert.ok(dialog.textContent?.includes(name), 'the name was not shown as typed');
  assert.equal(dialog.querySelector('strong[style]'), null, 'the name became an element');
});

// The gateway refuses a list of more than 2000 chats with a 400, which a production gateway answers with a
// bare "Bad Request"; the form says so before it is sent.
test('a chat list past the gateway limit blocks Create and says how many it holds', async () => {
  const { screen, fireEvent } = rtl;
  const create = await openCreate();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'crm-bot' } });
  const numbers = Array.from({ length: 2001 }, (_, i) => String(628000000000 + i)).join('\n');
  fireEvent.change(screen.getByLabelText('Chat access (optional)'), { target: { value: numbers } });

  const alert = await screen.findByText(/Too many chats \(2001\): a key may list at most 2000/);
  assert.ok(alert);
  assert.equal(create.disabled, true, 'Create is live with a list the gateway refuses');

  fireEvent.change(screen.getByLabelText('Chat access (optional)'), { target: { value: '6281234' } });
  await rtl.waitFor(() => assert.equal(create.disabled, false));
});

for (const dismissal of ['Cancel', 'Close'] as const) {
  test(`a completed key update keeps the editor opened after ${dismissal}`, async () => {
    const { screen, fireEvent, within, waitFor, act } = rtl;
    keyList = [billingBot, { ...billingBot, id: 'key-2', name: 'support-bot', keyPrefix: 'owa_k1cd' }];
    let release!: () => void;
    updateGate = new Promise<void>(resolve => (release = resolve));
    renderApiKeys();
    await screen.findByText('owa_k1ab****');
    const firstRow = screen.getByText('billing-bot').closest('tr') as HTMLElement;
    fireEvent.click(within(firstRow).getByTitle('Edit access'));
    const firstDialog = await screen.findByRole('dialog');
    fireEvent.change(within(firstDialog).getByLabelText('Role'), { target: { value: 'viewer' } });
    fireEvent.click(within(firstDialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => assert.equal(updateBodies.length, 1));
    fireEvent.click(within(firstDialog).getByRole('button', { name: dismissal }));
    assert.equal(screen.queryByRole('dialog') === null, true);

    const secondRow = screen.getByText('support-bot').closest('tr') as HTMLElement;
    fireEvent.click(within(secondRow).getByTitle('Edit access'));
    const secondDialog = await screen.findByRole('dialog');
    within(secondDialog).getByText('support-bot');
    assert.equal(within(secondDialog).getByLabelText<HTMLSelectElement>('Role').disabled, true);
    await act(async () => {
      release();
      await updateGate;
    });
    await waitFor(() => assert.equal(queryClient!.isMutating(), 0));
    assert.equal(
      screen.queryByRole('dialog') === secondDialog,
      true,
      'the completed key update closed the replacement editor',
    );
    within(secondDialog).getByText('support-bot');
    assert.equal(within(secondDialog).getByLabelText<HTMLSelectElement>('Role').value, 'operator');
    assert.deepEqual(updatePaths, ['/api/auth/api-keys/key-1']);
    assert.deepEqual(updateBodies, [{ role: 'viewer' }]);
  });
}

test('a successful key update closes its own editor after the response settles', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  let release!: () => void;
  updateGate = new Promise<void>(resolve => (release = resolve));
  const save = await openEdit(billingBot);
  fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'viewer' } });
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Role').disabled, true);
  assert.equal(save.disabled, true);
  fireEvent.click(save);
  assert.equal(updateBodies.length, 1, 'a pending save sent another update');
  release();
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));
  assert.deepEqual(updatePaths, ['/api/auth/api-keys/key-1']);
  assert.deepEqual(updateBodies, [{ role: 'viewer' }]);
});

test('cancelling an unsaved key edit closes it without an update', async () => {
  const { screen, fireEvent, within } = rtl;
  await openEdit(billingBot);
  fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'viewer' } });
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  assert.equal(screen.queryByRole('dialog') === null, true);
  assert.deepEqual(updateBodies, []);
});

test('a refused delayed key update keeps the draft available for retry and cancellation', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  updateStatus = 409;
  let release!: () => void;
  updateGate = new Promise<void>(resolve => (release = resolve));
  const save = await openEdit({ ...billingBot, role: 'admin' });
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Role'), { target: { value: 'viewer' } });
  fireEvent.click(save);
  await waitFor(() => assert.equal(updateBodies.length, 1));
  assert.equal(within(dialog).getByLabelText<HTMLSelectElement>('Role').disabled, true);
  assert.equal(save.disabled, true);
  release();
  await screen.findByText('Cannot remove the last active admin key');
  await waitFor(() => assert.equal(save.disabled, false));
  assert.equal(screen.getByRole('dialog') === dialog, true);
  assert.equal(within(dialog).getByLabelText<HTMLSelectElement>('Role').value, 'viewer');
  assert.equal(within(dialog).getByLabelText<HTMLSelectElement>('Role').disabled, false);
  assert.deepEqual(updatePaths, ['/api/auth/api-keys/key-1']);
  assert.deepEqual(updateBodies, [{ role: 'viewer' }]);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  assert.equal(screen.queryByRole('dialog') === null, true);
});

// The session picker of the key forms reads GET /sessions, which a key blocking sessions:read is refused.
test('an admin blocked from sessions:read is not sent the session list', async () => {
  // The same admin blocking something else reads it.
  renderApiKeys(['messages:send']);
  await rtl.screen.findByText('billing-bot');
  assert.ok(requested.includes('/api/sessions'), 'the session list was not requested');
  rtl.cleanup();
  requested.length = 0;

  renderApiKeys(['sessions:read']);
  // The session read starts in the same commit as the key list's, which the row has waited for.
  await rtl.screen.findByText('billing-bot');
  assert.ok(!requested.includes('/api/sessions'), 'the session list was requested');
});

for (const action of ['revoke', 'delete'] as const) {
  test(`${action} confirmation stays locked until mutation settles, prevents double-click, and disables target row actions`, async () => {
    const { screen, fireEvent, within, waitFor, act } = rtl;
    keyList = [billingBot, { ...billingBot, id: 'key-2', name: 'support-bot', keyPrefix: 'owa_k1cd' }];
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    if (action === 'revoke') revokeGate = gate;
    else deleteGate = gate;

    try {
      renderApiKeys();
      await screen.findByText('owa_k1ab****');
      const targetRow = screen.getByText('billing-bot').closest('tr') as HTMLElement;
      const otherRow = screen.getByText('support-bot').closest('tr') as HTMLElement;

      const triggerTitle = action === 'revoke' ? 'Revoke' : 'Delete';
      fireEvent.click(within(targetRow).getByTitle(triggerTitle));
      const dialog = await screen.findByRole('dialog');
      const confirmBtn = within(dialog).getByRole<HTMLButtonElement>('button', { name: triggerTitle });

      act(() => {
        fireEvent.click(confirmBtn);
        fireEvent.click(confirmBtn);
      });

      const recordedPaths = action === 'revoke' ? revokePaths : deletePaths;
      await waitFor(() => assert.equal(recordedPaths.length, 1));

      // Confirmation modal stays open and locked while the mutation is in flight.
      assert.equal(screen.queryByRole('dialog') === dialog, true, 'confirmation modal closed before mutation settled');
      assert.equal(within(dialog).queryByRole('button', { name: 'Close' }) === null, true);
      const cancelBtn = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Cancel' });
      assert.equal(cancelBtn.disabled, true);
      assert.equal(confirmBtn.disabled, true);
      fireEvent.click(cancelBtn);
      fireEvent.keyDown(document, { key: 'Escape' });
      fireEvent.mouseDown(document.querySelector('.modal-overlay') as HTMLElement);
      assert.equal(screen.queryByRole('dialog') === dialog, true, 'pending confirmation modal was dismissed');

      // Target row actions are disabled while another key's row actions stay enabled.
      assert.equal((within(targetRow).getByTitle('Edit access') as HTMLButtonElement).disabled, true);
      assert.equal((within(targetRow).getByTitle('Revoke') as HTMLButtonElement).disabled, true);
      assert.equal((within(targetRow).getByTitle('Delete') as HTMLButtonElement).disabled, true);
      assert.equal((within(otherRow).getByTitle('Edit access') as HTMLButtonElement).disabled, false);

      release();
      await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));
      assert.deepEqual(
        recordedPaths,
        [action === 'revoke' ? '/api/auth/api-keys/key-1/revoke' : '/api/auth/api-keys/key-1'],
        'rapid double-click fired more than one mutation',
      );
    } finally {
      release();
    }
  });
}

test('same-tick double-click on Create and Edit Save fires once and same-tick Escape/Cancel cannot lose the created key secret', async () => {
  const { screen, fireEvent, within, waitFor, act } = rtl;
  let releaseCreate!: () => void;
  createGate = new Promise<void>(resolve => (releaseCreate = resolve));
  renderApiKeys();
  await screen.findByText('owa_k1ab****');

  fireEvent.click(screen.getByRole('button', { name: 'Create API Key' }));
  const createDialog = await screen.findByRole('dialog');
  fireEvent.change(within(createDialog).getByPlaceholderText('e.g., Production Key'), {
    target: { value: 'single-create' },
  });
  const createBtn = within(createDialog).getByRole('button', { name: 'Create' });
  const cancelBtn = within(createDialog).getByRole('button', { name: 'Cancel' });

  act(() => {
    fireEvent.click(createBtn);
    fireEvent.click(createBtn);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(cancelBtn);
  });

  await waitFor(() => assert.equal(createCalls, 1));
  assert.ok(screen.queryByRole('dialog'), 'same-tick Escape/Cancel closed the create modal before secret arrived');
  releaseCreate();
  await screen.findByText('owa_k1_new');
  assert.equal(createCalls, 1, 'same-tick double-click on Create sent more than one POST');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));

  let releaseUpdate!: () => void;
  updateGate = new Promise<void>(resolve => (releaseUpdate = resolve));
  const row = screen.getByText('billing-bot').closest('tr') as HTMLElement;
  fireEvent.click(within(row).getByTitle('Edit access'));
  const editDialog = await screen.findByRole('dialog');
  fireEvent.change(within(editDialog).getByLabelText('Role'), { target: { value: 'viewer' } });
  const saveBtn = within(editDialog).getByRole('button', { name: 'Save' });

  act(() => {
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
  });
  await waitFor(() => assert.equal(updateBodies.length, 1));
  releaseUpdate();
  await waitFor(() => assert.equal(screen.queryByRole('dialog') === null, true));
  assert.equal(updateBodies.length, 1, 'same-tick double-click on Edit Save sent more than one PUT');
});
