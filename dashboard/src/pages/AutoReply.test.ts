// Render test for the Auto Reply page under the bare `node --test` runner, on the Webhooks.test.ts harness. Every
// automation-rules route is OPERATOR-only and the gateway records each refusal as a failed authentication, so a key
// that cannot read the rules is not sent the request, and a refused one is not asked again. What the page sends is
// checked field by field: a condition left out or left empty makes a rule answer more chats than its author meant.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

type Row = Record<string, unknown> & { id: string; name: string };

const at = '2026-01-01T00:00:00.000Z';
const rule = (over: Partial<Row> = {}): Row => ({
  id: 'r1',
  sessionId: 'sess-1',
  name: 'Price list',
  enabled: true,
  conditions: { conditions: [{ field: 'kind', operator: 'is', value: ['individual'] }] },
  replyText: 'See https://example.com/prices',
  cooldownSeconds: 300,
  createdAt: at,
  updatedAt: at,
  ...over,
});
const sessionRow = (id: string, name: string, status = 'ready') => ({ id, name, status, createdAt: at, updatedAt: at });
const oneToOne = { field: 'kind', operator: 'is', value: ['individual'] };

let sessions = [sessionRow('sess-1', 'support')];
let rules: Row[] = [];
let listStatus = 200;
let listMessage = '';
/** Set to refuse the next write, with the gateway's words. */
let writeRefusal: string | null = null;
/** Set for a write that is made and whose answer does not come in time. */
let writeUnanswered = false;
let requests: Array<{ method: string; path: string; body: unknown }> = [];
/** A write answers only once this settles, holding it in flight. */
let writeGate: Promise<void> = Promise.resolve();

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

async function answer(method: string, path: string, body: Record<string, unknown>): Promise<Response> {
  if (path === '/api/sessions') return jsonResponse(sessions);
  if (path.includes('/chats?')) return jsonResponse([]);
  const match = /^\/api\/sessions\/([^/]+)\/automation-rules(?:\/([^/]+))?$/.exec(path);
  if (!match) return jsonResponse({ message: `unstubbed ${path}` }, 404);
  if (method === 'GET') {
    if (listStatus !== 200) return jsonResponse({ message: listMessage }, listStatus);
    return jsonResponse(rules.filter(row => row.sessionId === match[1]));
  }
  await writeGate;
  if (writeRefusal) return jsonResponse({ message: writeRefusal }, 400);
  if (method === 'DELETE' && !rules.some(row => row.id === match[2])) return jsonResponse({ message: 'gone' }, 404);
  if (method === 'POST') {
    const row = rule({
      id: `r${rules.length + 1}`,
      sessionId: match[1],
      conditions: null,
      cooldownSeconds: 60,
      ...body,
    });
    rules = [...rules, row];
    return jsonResponse(row, 201);
  }
  if (method === 'PUT') {
    rules = rules.map(row => (row.id === match[2] ? { ...row, ...body } : row));
    return jsonResponse(rules.find(row => row.id === match[2]));
  }
  rules = rules.filter(row => row.id !== match[2]);
  return new Response(null, { status: 204 });
}

let rtl: typeof import('@testing-library/react');
let AutoReplyPage: (typeof import('./AutoReply.tsx'))['AutoReplyPage'];
let RoleProvider: (typeof import('../components/RoleProvider.tsx'))['RoleProvider'];
let ToastProvider: (typeof import('../components/Toast.tsx'))['ToastProvider'];
let queryClient: QueryClient | undefined;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path, body });
    const answered = answer(method, path, body);
    if (method === 'GET' || !writeUnanswered) return answered;
    // What the client rejects with once its own time limit has passed (REQUEST_TIMEOUT_MESSAGE).
    return answered.then(() => Promise.reject(new DOMException('The gateway did not answer in time', 'TimeoutError')));
  }) as typeof fetch;
  window.sessionStorage.setItem('openwa_user_role', 'operator');
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ AutoReplyPage } = await import('./AutoReply.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient?.clear();
  queryClient = undefined;
  sessions = [sessionRow('sess-1', 'support')];
  rules = [];
  listStatus = 200;
  listMessage = '';
  writeRefusal = null;
  writeUnanswered = false;
  requests = [];
  writeGate = Promise.resolve();
  window.sessionStorage.setItem('openwa_user_role', 'operator');
  window.sessionStorage.removeItem('openwa_denied_permissions');
});

function renderPage(): void {
  // The retry of App.tsx, at a pace a test can wait for.
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 1, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(AutoReplyPage))),
    ),
  );
}

const reads = () => requests.filter(r => r.method === 'GET' && r.path.endsWith('/automation-rules'));
const writes = () => requests.filter(r => r.method !== 'GET');
const button = (name: string) => rtl.screen.getByRole<HTMLButtonElement>('button', { name });
const type = (label: string, value: string) =>
  rtl.fireEvent.change(rtl.screen.getByLabelText(label), { target: { value } });
// Compared here: a failed assert on the element itself prints the whole page, and takes minutes to.
const absent = (text: string) => rtl.screen.queryByText(text) === null;
const settle = () => rtl.act(() => new Promise(resolve => setTimeout(resolve, 50)));

/** Opens the form for a new rule with the two fields it requires filled in. */
async function newRule(): Promise<void> {
  renderPage();
  await rtl.waitFor(() => assert.equal(button('New Rule').disabled, false));
  rtl.fireEvent.click(button('New Rule'));
  type('Name', 'Away');
  type('Reply', 'Back at nine.');
}
async function editRule(row: Row): Promise<void> {
  rules = [row];
  renderPage();
  rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: `Edit, ${row.name}` }));
}
async function saved(action: 'Create' | 'Save Changes'): Promise<unknown> {
  rtl.fireEvent.click(button(action));
  await rtl.waitFor(() => assert.ok(rtl.screen.queryByRole('dialog') === null, 'the form stayed open'));
  assert.equal(writes().length, 1);
  return writes()[0].body;
}

test('a viewer key is shown the permission state without a request the gateway would refuse', async () => {
  window.sessionStorage.setItem('openwa_user_role', 'viewer');
  renderPage();
  await rtl.screen.findByText('No access to auto-reply rules');
  window.dispatchEvent(new window.Event('focus'));
  await settle();
  assert.equal(reads().length, 0, 'the page asked for a list the key may not read');
  assert.equal(button('New Rule').disabled, true);
});

test('a refused list is asked for once and gives the reason of the gateway', async () => {
  listStatus = 403;
  listMessage = 'API key is restricted to selected chats';
  renderPage();
  await rtl.screen.findByText('API key is restricted to selected chats');
  await settle();
  assert.equal(reads().length, 1);
  assert.ok(absent('No rules yet'));
});

test('any other failed read is tried again and shown as an error, not as an empty list', async () => {
  listStatus = 500;
  listMessage = 'database offline';
  renderPage();
  await rtl.screen.findByText('database offline');
  rtl.screen.getByText('Could not load the rules');
  assert.equal(reads().length, 2);
  assert.ok(absent('No rules yet'));
});

test('the rules shown are those of the selected session, a ready one first', async () => {
  sessions = [sessionRow('sess-0', 'spare', 'disconnected'), sessionRow('sess-1', 'support')];
  rules = [rule(), rule({ id: 'r2', sessionId: 'sess-0', name: 'Spare rule' })];
  renderPage();
  await rtl.screen.findByRole('heading', { name: 'Price list' });
  assert.ok(absent('Spare rule'));

  type('Session', 'sess-0');
  await rtl.screen.findByRole('heading', { name: 'Spare rule' });
  assert.ok(absent('Price list'));
});

test('a new rule answers one-to-one chats only and leaves the quiet period to the gateway', async () => {
  await newRule();
  rtl.screen.getByText('This rule replies from the session support.');
  assert.deepEqual(await saved('Create'), {
    name: 'Away',
    replyText: 'Back at nine.',
    conditions: { conditions: [oneToOne] },
  });
  assert.equal(writes()[0].path, '/api/sessions/sess-1/automation-rules');
  await rtl.screen.findByRole('heading', { name: 'Away' });
});

test('groups are answered once they are chosen', async () => {
  await newRule();
  rtl.fireEvent.click(button('Group'));
  const { conditions } = (await saved('Create')) as { conditions: unknown };
  assert.deepEqual(conditions, { conditions: [{ ...oneToOne, value: ['individual', 'group'] }] });
});

test('a rule with no condition says that it replies to everything before it is saved', async () => {
  await newRule();
  const sentence = 'With no condition, this rule replies to every incoming message, groups included.';
  assert.ok(absent(sentence));
  rtl.fireEvent.click(button('Remove condition'));
  rtl.screen.getByText(sentence);
  const { conditions } = (await saved('Create')) as { conditions: unknown };
  assert.equal(conditions, null);
  // And on its card.
  rtl.screen.getByText(sentence);
});

test('a rule whose conditions do not settle groups says that it replies there too', async () => {
  const sentence = 'No condition leaves groups out, so this rule replies in groups too.';
  await newRule();
  assert.ok(absent(sentence));
  type('Filter field', 'body');
  rtl.screen.getByText(sentence);
  type('Filter field', 'isGroup');
  assert.ok(absent(sentence));
});

test('only a condition that settles groups takes the sentence off a card', async () => {
  const cases: Array<[says: boolean, condition: Record<string, unknown>]> = [
    [true, { field: 'body', operator: 'contains', value: 'price' }],
    [true, { field: 'sender', operator: 'is', value: ['15550001111@c.us'] }],
    [true, { field: 'chatId', operator: 'isNot', value: ['15550001111@c.us'] }],
    [true, { field: 'kind', operator: 'isNot', value: ['channel'] }],
    [false, { field: 'kind', operator: 'isNot', value: ['group'] }],
    [false, { field: 'kind', operator: 'is', value: ['group'] }],
    [false, { field: 'isGroup', operator: 'is', value: false }],
    [false, { field: 'chatId', operator: 'is', value: ['15550001111@c.us'] }],
  ];
  rules = cases.map(([, condition], i) =>
    rule({ id: `r${i}`, name: `rule ${i}`, conditions: { conditions: [condition] } }),
  );
  renderPage();
  await rtl.screen.findByText('rule 0');
  const cards = rtl.screen.getAllByRole('heading', { level: 2 }).map(heading => heading.closest('li'));
  cases.forEach(([says, condition], i) =>
    assert.equal(/replies in groups too/.test(cards[i]?.textContent ?? ''), says, JSON.stringify(condition)),
  );
});

test('a condition left without a value blocks the save, since it could widen the rule', async () => {
  await newRule();
  assert.equal(button('Create').disabled, false);
  for (const field of ['sender', 'body']) {
    type('Filter field', field);
    assert.equal(button('Create').disabled, true, `an empty ${field} condition can be saved`);
    rtl.screen.getByText(/^Give every filter condition a value/);
  }
  const text = (value: string) =>
    rtl.fireEvent.change(rtl.screen.getByPlaceholderText('Text to match...'), { target: { value } });
  // It looks empty, and every message of more than one word contains it.
  text(' ');
  assert.equal(button('Create').disabled, true, 'a condition of one space can be saved');
  text('price');
  const { conditions } = (await saved('Create')) as { conditions: unknown };
  assert.deepEqual(conditions, { conditions: [{ field: 'body', operator: 'contains', value: 'price' }] });
});

test('a number typed and not added blocks the save, so an exclusion does not leave it out', async () => {
  await newRule();
  type('Filter field', 'sender');
  type('Filter operator', 'isNot');
  const number = rtl.screen.getByPlaceholderText<HTMLInputElement>('Number or WhatsApp ID...');
  const typed = (value: string) => rtl.fireEvent.change(number, { target: { value } });
  typed('15550001111');
  rtl.fireEvent.keyDown(number, { key: 'Enter' });
  assert.equal(button('Create').disabled, false);
  typed('15550002222');
  assert.equal(button('Create').disabled, true, 'the rule can be saved without the second number');
  rtl.fireEvent.keyDown(number, { key: 'Enter' });
  const { conditions } = (await saved('Create')) as { conditions: unknown };
  assert.deepEqual(conditions, {
    conditions: [{ field: 'sender', operator: 'isNot', value: ['15550001111@c.us', '15550002222@c.us'] }],
  });
});

test('an edit of the name sends no conditions, so one the form does not know is kept', async () => {
  const conditions = { conditions: [{ field: 'language', operator: 'is', value: '' }] };
  await editRule(rule({ conditions }));
  type('Name', 'Prices');
  assert.deepEqual(await saved('Save Changes'), {
    name: 'Prices',
    replyText: 'See https://example.com/prices',
    cooldownSeconds: 300,
  });
  assert.deepEqual(rules[0].conditions, conditions);
});

test('an edit of the conditions sends all of them, the one the form does not know included', async () => {
  const unknown = { field: 'language', operator: 'is', value: 'en' };
  await editRule(rule({ conditions: { conditions: [oneToOne, unknown] } }));
  rtl.fireEvent.click(button('Group'));
  const { conditions } = (await saved('Save Changes')) as { conditions: unknown };
  assert.deepEqual(conditions, { conditions: [{ ...oneToOne, value: ['individual', 'group'] }, unknown] });
});

test('an emptied quiet period is left out of an edit and keeps its value', async () => {
  await editRule(rule());
  type('Quiet period per chat (seconds)', '');
  rtl.screen.getByText(/Left empty, 300 applies/);
  assert.equal('cooldownSeconds' in ((await saved('Save Changes')) as object), false);
  assert.equal(rules[0].cooldownSeconds, 300);
});

test('a quiet period is a whole number within the limit, and 0 only when it is typed', async () => {
  await newRule();
  const label = 'Quiet period per chat (seconds)';
  for (const value of ['1.5', '-1', '86401', 'ten']) {
    type(label, value);
    assert.equal(button('Create').disabled, true, `${value} can be saved`);
    rtl.screen.getByText('Enter a whole number from 0 to 86400.');
  }
  // As an Arabic keyboard types it.
  type(label, '٩٠');
  assert.equal(button('Create').disabled, false);
  type(label, '0');
  assert.equal(((await saved('Create')) as { cooldownSeconds: unknown }).cooldownSeconds, 0);
});

test('a name or a reply past the limit of the gateway blocks the save and says so', async () => {
  await newRule();
  // Two code units each, one character to the gateway: a hundred of them still fit.
  type('Name', '🙂'.repeat(100));
  assert.equal(button('Create').disabled, false);
  type('Name', 'n'.repeat(101));
  assert.equal(button('Create').disabled, true);
  rtl.screen.getByText(/101/);
  type('Name', 'Away');
  type('Reply', 'r'.repeat(4097));
  assert.equal(button('Create').disabled, true);
  rtl.screen.getByText(/4097/);
  type('Reply', '   ');
  assert.equal(button('Create').disabled, true, 'a blank reply can be saved');
});

test('a refused save keeps the form with what was typed and gives the reason', async () => {
  writeRefusal = 'Automation rule limit reached for this session (32/32); delete one before adding another';
  await newRule();
  rtl.fireEvent.click(button('Create'));
  await rtl.screen.findByText(/Automation rule limit reached for this session/);
  assert.equal(rtl.screen.getByLabelText<HTMLInputElement>('Name').value, 'Away');
  assert.equal(button('Create').disabled, false);
});

test('a change that got no answer in time says that it may have been made, and the list shows whether it was', async () => {
  const unanswered = /The gateway did not answer in time\. A change may still have been applied/;
  writeUnanswered = true;
  await newRule();
  rtl.fireEvent.click(button('Create'));
  await rtl.screen.findByText(unanswered);
  await rtl.screen.findByRole('heading', { name: 'Away' });
  rtl.fireEvent.click(button('Cancel'));

  rtl.fireEvent.click(button('Delete, Away'));
  rtl.fireEvent.click(button('Delete'));
  await rtl.screen.findByText('No rules yet');
  assert.equal(rtl.screen.getAllByText(unanswered).length, 2);
});

test('a second click while a save is in flight sends nothing more', async () => {
  let release = () => {};
  writeGate = new Promise(resolve => (release = resolve));
  await newRule();
  const create = button('Create');
  rtl.act(() => {
    create.click();
    create.click();
  });
  await settle();
  release();
  await rtl.screen.findByRole('heading', { name: 'Away' });
  assert.equal(writes().length, 1);
});

test('the toggle sends the new state alone, once for a double click', async () => {
  rules = [rule()];
  renderPage();
  const toggle = await rtl.screen.findByRole('button', { name: 'Disable, Price list' });
  rtl.act(() => {
    toggle.click();
    toggle.click();
  });
  await rtl.screen.findByRole('button', { name: 'Enable, Price list' });
  rtl.screen.getByText('Inactive');
  assert.deepEqual(writes(), [
    { method: 'PUT', path: '/api/sessions/sess-1/automation-rules/r1', body: { enabled: false } },
  ]);
});

test('a rule is deleted only once the dialog confirms it', async () => {
  rules = [rule()];
  renderPage();
  const open = await rtl.screen.findByRole('button', { name: 'Delete, Price list' });
  rtl.fireEvent.click(open);
  rtl.screen.getByText('Delete the rule "Price list"? This action cannot be undone.');
  rtl.fireEvent.click(button('Cancel'));
  await settle();
  assert.deepEqual(writes(), []);

  rtl.fireEvent.click(open);
  const confirm = button('Delete');
  rtl.act(() => {
    confirm.click();
    confirm.click();
  });
  await rtl.screen.findByText('No rules yet');
  assert.deepEqual(writes(), [{ method: 'DELETE', path: '/api/sessions/sess-1/automation-rules/r1', body: undefined }]);
});

test('a key is offered only the changes its capabilities allow', async () => {
  const offered: Record<string, string[]> = {};
  for (const denied of ['messages:send', 'automation:write']) {
    window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify([denied]));
    rules = [rule()];
    renderPage();
    const card = (await rtl.screen.findByRole('heading', { name: 'Price list' })).closest('li')!;
    assert.equal(button('New Rule').disabled, true, `${denied} is blocked and a rule can be created`);
    offered[denied] = rtl
      .within(card)
      .queryAllByRole('button')
      .map(b => b.getAttribute('aria-label') ?? '');
    rtl.cleanup();
  }
  // A rule sends messages, so saving one asks for messages:send as well; deleting one does not.
  assert.deepEqual(offered, { 'messages:send': ['Delete, Price list'], 'automation:write': [] });
});

test('the chats for the picker are asked for once the form is open, and only by a key that may read them', async () => {
  const chats = () => requests.filter(r => r.path.includes('/chats?')).length;
  rules = [rule()];
  renderPage();
  const edit = await rtl.screen.findByRole('button', { name: 'Edit, Price list' });
  await settle();
  assert.equal(chats(), 0, 'the list of rules needs no chats');
  rtl.fireEvent.click(edit);
  await rtl.waitFor(() => assert.equal(chats(), 1));
  rtl.cleanup();
  requests = [];

  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['messages:read']));
  await editRule(rule());
  await settle();
  assert.equal(chats(), 0);
});
