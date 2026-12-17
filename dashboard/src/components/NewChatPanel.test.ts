// The New chat panel reads a number typed with its country code. The panel lives under components/chats, so this
// test sits beside the other component tests, on the harness of the page tests (providers and a fetch stub).
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

type RTL = typeof import('@testing-library/react');

let rtl: RTL;
let NewChatPanel: (typeof import('./chats/NewChatPanel.tsx'))['default'];
let RoleProvider: (typeof import('./RoleProvider.tsx'))['RoleProvider'];
let ToastProvider: (typeof import('./Toast.tsx'))['ToastProvider'];
let realFetch: typeof fetch;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

const CONTACTS = [
  { id: '491701234567@c.us', name: 'Anna', number: '491701234567', isMyContact: true, isBlocked: false },
  { id: '628123456789@c.us', name: 'Ben', number: '628123456789', isMyContact: true, isBlocked: false },
];

const native = (ascii: string, zero: number) => [...ascii].map(d => String.fromCharCode(zero + Number(d))).join('');

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ default: NewChatPanel } = await import('./chats/NewChatPanel.tsx'));
  ({ RoleProvider } = await import('./RoleProvider.tsx'));
  ({ ToastProvider } = await import('./Toast.tsx'));
  realFetch = globalThis.fetch;
});

afterEach(() => {
  rtl.cleanup();
  globalThis.fetch = realFetch;
  sessionStorage.clear();
});

function renderPanel(): { lookups: string[] } {
  const lookups: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.includes('/contacts/check/')) {
      const number = path.split('/contacts/check/')[1];
      lookups.push(number);
      return jsonResponse({ number, exists: true, whatsappId: `${number}@c.us` });
    }
    if (path.includes('/contacts?')) return jsonResponse(CONTACTS);
    return jsonResponse([]);
  }) as typeof fetch;
  sessionStorage.setItem('openwa_user_role', 'operator');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        RoleProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(NewChatPanel, { sessionId: 's1', onOpenChat: () => {}, onClose: () => {} }),
        ),
      ),
    ),
  );
  return { lookups };
}

const search = () => rtl.screen.getByPlaceholderText('Search name or number with country code');

for (const [script, zero] of [
  ['Arabic-Indic', 0x0660],
  ['full-width', 0xff10],
] as const) {
  test(`a number typed in ${script} digits is offered and looked up as ASCII digits`, async () => {
    const { lookups } = renderPanel();
    rtl.fireEvent.change(search(), { target: { value: `+${native('491701234567', zero)}` } });
    rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: /Start chat with/ }));
    await rtl.waitFor(() => assert.equal(lookups.length, 1));
    assert.deepEqual(lookups, ['491701234567']);
  });

  test(`digits typed in ${script} digits find a contact by its number`, async () => {
    renderPanel();
    await rtl.screen.findByText('Anna');
    rtl.fireEvent.change(search(), { target: { value: native('1701234', zero) } });
    await rtl.waitFor(() => assert.equal(rtl.screen.queryByText('Ben') === null, true));
    assert.ok(rtl.screen.getByText('Anna'));
  });
}

// A query that reads as a number, but is not one that can start a chat, is told to carry the country code: in the
// digits of any script, as it is in ASCII.
for (const [script, zero] of [
  ['ASCII', 0x30],
  ['Arabic-Indic', 0x0660],
  ['full-width', 0xff10],
] as const) {
  test(`a short number typed in ${script} digits gets the country code hint`, async () => {
    renderPanel();
    rtl.fireEvent.change(search(), { target: { value: native('628123', zero) } });
    assert.ok(await rtl.screen.findByText(/with the country code/));
  });
}

// The Enter that commits an input method composition (isComposing, or keyCode 229) is the input method's: the number
// is looked up on the Enter pressed once it is typed, not on the digits composed so far.
test('the Enter that commits an input method composition does not look the number up', async () => {
  const { lookups } = renderPanel();
  await rtl.screen.findByText('Anna');
  const field = search();

  rtl.fireEvent.compositionStart(field);
  rtl.fireEvent.change(field, { target: { value: '+4917012345' } });
  rtl.fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
  rtl.fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
  rtl.fireEvent.compositionEnd(field);

  rtl.fireEvent.change(field, { target: { value: '+491701234567' } });
  rtl.fireEvent.keyDown(field, { key: 'Enter' });
  await rtl.waitFor(() => assert.ok(lookups.length > 0));
  assert.deepEqual(lookups, ['491701234567']);
});

test('does not request contacts when contacts:read is denied', async () => {
  let contactReads = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.includes('/contacts?')) {
      contactReads += 1;
      return jsonResponse(CONTACTS);
    }
    return jsonResponse([]);
  }) as typeof fetch;

  sessionStorage.setItem('openwa_user_role', 'operator');
  sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['contacts:read']));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        RoleProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(NewChatPanel, { sessionId: 's1', onOpenChat: () => {}, onClose: () => {} }),
        ),
      ),
    ),
  );

  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(contactReads, 0, 'NewChatPanel must not call contactApi.list when contacts:read is denied');
  assert.ok(rtl.screen.getByText('No contacts found'));
});

test('starts a 1:1 chat and adds a group participant without calling checkNumber when contacts:read is denied', async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const openedChats: Array<{ id: string; kind?: string; sessionId: string }> = [];
  const listedLookups: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    if (method === 'POST' && path.endsWith('/sessions/s1/groups')) {
      return jsonResponse({ id: 'g-created@g.us', name: 'Ops Team' });
    }
    return jsonResponse({ message: `unexpected ${method} ${path}` }, 403);
  }) as typeof fetch;

  sessionStorage.setItem('openwa_user_role', 'operator');
  sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['contacts:read']));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });

  rtl.render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        RoleProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(NewChatPanel, {
            sessionId: 's1',
            findListedChat: async phoneId => {
              listedLookups.push(phoneId);
              return phoneId === '628123456789@c.us' ? '99887766@lid' : null;
            },
            onOpenChat: (chat, sessionId) => {
              openedChats.push({ id: chat.id, kind: chat.kind, sessionId });
            },
            onClose: () => {},
          }),
        ),
      ),
    ),
  );

  // 1. Start 1:1 chat with typed number -> skips checkNumber, runs findListedChat, opens listed chat id.
  rtl.fireEvent.change(search(), { target: { value: '+62 812-3456-789' } });
  rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: /Start chat with/ }));
  await rtl.waitFor(() => assert.equal(openedChats.length, 1));
  assert.deepEqual(listedLookups, ['628123456789@c.us']);
  assert.deepEqual(openedChats[0], { id: '99887766@lid', kind: 'individual', sessionId: 's1' });

  // 2. Fallback to @c.us directly when findListedChat returns null.
  rtl.fireEvent.change(search(), { target: { value: '+49 170 1234567' } });
  rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: /Start chat with/ }));
  await rtl.waitFor(() => assert.equal(openedChats.length, 2));
  assert.deepEqual(openedChats[1], { id: '491701234567@c.us', kind: 'individual', sessionId: 's1' });

  // 3. Switch to New group mode, add participant by number without checkNumber, create group.
  rtl.fireEvent.change(search(), { target: { value: '' } });
  rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: 'New group' }));
  rtl.fireEvent.change(rtl.screen.getByPlaceholderText('Group name'), { target: { value: 'Ops Team' } });
  rtl.fireEvent.change(rtl.screen.getByPlaceholderText('Search participants or enter a number'), {
    target: { value: '+49 170 9998888' },
  });
  rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: /Add/ }));
  await rtl.screen.findByText('1 selected');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Create group' }));

  await rtl.waitFor(() => assert.ok(calls.some(c => c.method === 'POST' && c.path.endsWith('/sessions/s1/groups'))));
  assert.equal(
    calls.some(c => c.path.includes('/contacts/check/')),
    false,
    'NewChatPanel must not call contactApi.checkNumber when contacts:read is denied',
  );
  const createCall = calls.find(c => c.method === 'POST' && c.path.endsWith('/sessions/s1/groups'));
  assert.deepEqual(createCall?.body, { name: 'Ops Team', participants: ['491709998888@c.us'] });
});

test('a group creation the gateway did not settle is shown as possibly created', async () => {
  const openedChats: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    if (path.includes('/contacts?')) return jsonResponse(CONTACTS);
    if (method === 'POST' && path.endsWith('/sessions/s1/groups')) {
      return jsonResponse({ message: 'Gateway Timeout' }, 504);
    }
    return jsonResponse([]);
  }) as typeof fetch;

  sessionStorage.setItem('openwa_user_role', 'operator');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        RoleProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(NewChatPanel, {
            sessionId: 's1',
            onOpenChat: chat => openedChats.push(chat.id),
            onClose: () => {},
          }),
        ),
      ),
    ),
  );

  await rtl.screen.findByText('Anna');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'New group' }));
  const nameInput = rtl.screen.getByPlaceholderText('Group name') as HTMLInputElement;
  rtl.fireEvent.change(nameInput, { target: { value: 'Ops Team' } });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: /Anna/ }));
  await rtl.screen.findByText('1 selected');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Create group' }));

  await rtl.waitFor(() => assert.ok(document.querySelector('.toast-warning')));
  const warning = document.querySelector('.toast-warning')!;
  assert.match(warning.textContent ?? '', /The group may have been created\. Check your chats before trying again\./);
  assert.equal(document.querySelector('.toast-error'), null);
  assert.equal(nameInput.value, 'Ops Team');
  assert.ok(rtl.screen.getByText('1 selected'));
  assert.deepEqual(openedChats, []);
});

test('a refused group creation is still shown as an error', async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    if (path.includes('/contacts?')) return jsonResponse(CONTACTS);
    if (method === 'POST' && path.endsWith('/sessions/s1/groups')) {
      return jsonResponse({ message: 'Forbidden' }, 403);
    }
    return jsonResponse([]);
  }) as typeof fetch;

  sessionStorage.setItem('openwa_user_role', 'operator');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        RoleProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(NewChatPanel, { sessionId: 's1', onOpenChat: () => {}, onClose: () => {} }),
        ),
      ),
    ),
  );

  await rtl.screen.findByText('Anna');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'New group' }));
  const nameInput = rtl.screen.getByPlaceholderText('Group name') as HTMLInputElement;
  rtl.fireEvent.change(nameInput, { target: { value: 'Ops Team' } });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: /Anna/ }));
  await rtl.screen.findByText('1 selected');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Create group' }));

  await rtl.waitFor(() => assert.ok(document.querySelector('.toast-error')));
  const errToast = document.querySelector('.toast-error')!;
  assert.match(errToast.textContent ?? '', /Could not create the group/);
  assert.match(errToast.textContent ?? '', /Forbidden/);
  assert.equal(document.querySelector('.toast-warning'), null);
  assert.equal(nameInput.value, 'Ops Team');
  assert.ok(rtl.screen.getByText('1 selected'));
});

test('attaches Idempotency-Key on group creation, reuses it on unchanged resubmit, and rotates on edit or terminal key error', async () => {
  const keys: Array<string | null> = [];
  let mode: 'timeout' | 'outcome-unknown' | 'ok' = 'timeout';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    if (path.includes('/contacts?')) return jsonResponse(CONTACTS);
    if (method === 'POST' && path.endsWith('/sessions/s1/groups')) {
      const headers = new Headers(init?.headers);
      keys.push(headers.get('Idempotency-Key'));
      if (mode === 'timeout') return jsonResponse({ message: 'Gateway Timeout' }, 504);
      if (mode === 'outcome-unknown') {
        return jsonResponse({ code: 'IDEMPOTENCY_OUTCOME_UNKNOWN', message: 'Outcome unknown' }, 409);
      }
      return jsonResponse({ id: '120363@g.us', name: 'Ops Team 2' }, 201);
    }
    return jsonResponse([]);
  }) as typeof fetch;

  sessionStorage.setItem('openwa_user_role', 'operator');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        RoleProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(NewChatPanel, { sessionId: 's1', onOpenChat: () => {}, onClose: () => {} }),
        ),
      ),
    ),
  );

  await rtl.screen.findByText('Anna');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'New group' }));
  const nameInput = rtl.screen.getByPlaceholderText('Group name') as HTMLInputElement;
  rtl.fireEvent.change(nameInput, { target: { value: 'Ops Team' } });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: /Anna/ }));
  await rtl.screen.findByText('1 selected');
  const createBtn = rtl.screen.getByRole('button', { name: 'Create group' }) as HTMLButtonElement;

  rtl.fireEvent.click(createBtn);
  await rtl.waitFor(() => assert.equal(keys.length, 1));
  assert.ok(keys[0] && keys[0].length > 0, 'expected Idempotency-Key header on createGroup');

  // Unchanged resubmit after 504 must reuse the exact same key.
  await rtl.waitFor(() => assert.equal(createBtn.disabled, false));
  rtl.fireEvent.click(createBtn);
  await rtl.waitFor(() => assert.equal(keys.length, 2));
  assert.equal(keys[1], keys[0], 'unchanged resubmit must reuse Idempotency-Key');

  // Editing the group name must mint a fresh key.
  rtl.fireEvent.change(nameInput, { target: { value: 'Ops Team 2' } });
  mode = 'outcome-unknown';
  rtl.fireEvent.click(createBtn);
  await rtl.waitFor(() => assert.equal(keys.length, 3));
  assert.notEqual(keys[2], keys[1], 'edited group name must mint a fresh Idempotency-Key');

  // After IDEMPOTENCY_OUTCOME_UNKNOWN, even an unchanged resubmit must mint a fresh key.
  await rtl.waitFor(() => assert.equal(createBtn.disabled, false));
  mode = 'ok';
  rtl.fireEvent.click(createBtn);
  await rtl.waitFor(() => assert.equal(keys.length, 4));
  assert.notEqual(keys[3], keys[2], 'non-retriable key rejection must rotate Idempotency-Key');
});
