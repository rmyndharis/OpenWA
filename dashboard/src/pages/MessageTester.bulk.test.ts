// The Message Tester's bulk mode against a stand-in gateway, on the MessageTester.test.ts harness.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

let rtl: typeof import('@testing-library/react');
let MessageTester: typeof import('./MessageTester.tsx').MessageTester;
let RoleProvider: typeof import('../components/RoleProvider.tsx').RoleProvider;
let client: QueryClient;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ MessageTester } = await import('./MessageTester.tsx'));
});

afterEach(async () => {
  rtl.cleanup();
  await client.cancelQueries();
  client.clear();
  window.sessionStorage.clear();
});

interface BulkBody {
  batchId: string;
  messages: { chatId: string; type: string; content: { text?: string } }[];
  options?: Record<string, unknown>;
}

type Answer = { status?: number; body: unknown };

const json = ({ status = 200, body }: Answer): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const accepted = (body: BulkBody): Answer => ({
  status: 202,
  body: { batchId: body.batchId, status: 'pending', totalMessages: body.messages.length },
});

// The first is stored with the line breaks of an API client on Windows.
const TEMPLATES = [
  { id: 't1', name: 'order-ready', header: 'Hello', body: 'Hi {{name}},\r\nyour order is ready.', footer: 'The shop' },
  { id: 't2', name: 'closed-friday', header: null, body: 'We are closed on Friday.', footer: null },
];
const ORDER_READY = 'Hello\n\nHi {{name}},\nyour order is ready.\n\nThe shop';
const CLOSED_FRIDAY = 'We are closed on Friday.';
const FILL_IN = "Fill in the template's placeholders before sending.";

/** Two ready sessions, templates on the first, and the bulk routes. `requests` lists every call but the session list, as `METHOD path`. */
function stubGateway(routes: { sendBulk?: (body: BulkBody) => Answer; templates?: Answer } = {}): {
  bodies: BulkBody[];
  requests: string[];
} {
  const bodies: BulkBody[] = [];
  const requests: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api/sessions', '');
    if (path === '') {
      return Promise.resolve(
        json({
          body: [
            { id: 's1', name: 'Main', status: 'ready', phone: '15550000000' },
            { id: 's2', name: 'Shop', status: 'ready', phone: '15550000099' },
          ],
        }),
      );
    }
    requests.push(`${init?.method ?? 'GET'} ${path}`);
    if (path === '/s1/messages/send-bulk') {
      const body = JSON.parse(String(init?.body)) as BulkBody;
      bodies.push(body);
      return Promise.resolve(json((routes.sendBulk ?? accepted)(body)));
    }
    if (path === '/s1/templates') return Promise.resolve(json(routes.templates ?? { body: TEMPLATES }));
    return Promise.resolve(json({ body: [] }));
  }) as typeof fetch;
  return { bodies, requests };
}

async function renderPage(role: string, denied: string[]): Promise<void> {
  window.sessionStorage.setItem('openwa_user_role', role);
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(denied));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  await rtl.screen.findByRole('option', { name: /Main/ });
}

const openBulk = () => rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Bulk' }));

async function renderBulk(role = 'operator', denied: string[] = []): Promise<void> {
  await renderPage(role, denied);
  openBulk();
}

const recipients = () => rtl.screen.getByLabelText('Recipients') as HTMLTextAreaElement;
const message = () => rtl.screen.getByLabelText('Message Content') as HTMLTextAreaElement;
const sendButton = () => rtl.screen.getByRole('button', { name: 'Send Message' }) as HTMLButtonElement;
const type = (field: HTMLElement, value: string) => rtl.fireEvent.change(field, { target: { value } });
const templateSelect = () => rtl.screen.getByLabelText(/^Insert a saved template/) as HTMLSelectElement;
const toggle = (name: string) => rtl.fireEvent.click(rtl.screen.getByRole('checkbox', { name }));

/** Press Send and wait until the gateway got its request number `count`. */
async function send(bodies: BulkBody[], count: number): Promise<BulkBody> {
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
  rtl.fireEvent.click(sendButton());
  await rtl.waitFor(() => assert.equal(bodies.length, count));
  return bodies[count - 1];
}

test('a bulk send states the options the form shows, which start as the gateway defaults', async () => {
  const { bodies } = stubGateway();
  await renderBulk('operator', ['messages:read']);
  type(recipients(), '15550000001');
  type(message(), 'hi');
  assert.deepEqual((await send(bodies, 1)).options, { randomizeDelay: true, stopOnError: false });

  toggle('Add a random 0 to 2 seconds to each delay');
  toggle('Stop at the first failed message');
  type(rtl.screen.getByLabelText(/^Delay Between Messages/), '5000');
  assert.deepEqual((await send(bodies, 2)).options, {
    delayBetweenMessages: 5000,
    randomizeDelay: false,
    stopOnError: true,
  });
});

test('a send whose answer was lost keeps its batch ID until an option changes', async () => {
  const { bodies } = stubGateway({ sendBulk: () => ({ status: 504, body: { message: 'Gateway Timeout' } }) });
  await renderBulk();
  type(recipients(), '15550000001');
  type(message(), 'hi');
  const first = await send(bodies, 1);
  await rtl.screen.findByText('Outcome Uncertain');
  const again = await send(bodies, 2);
  assert.equal(again.batchId, first.batchId, 'an unchanged resend could reach everybody twice');
  await rtl.screen.findByText('Outcome Uncertain');

  toggle('Stop at the first failed message');
  const stopping = await send(bodies, 3);
  assert.notEqual(stopping.batchId, first.batchId);
  await rtl.screen.findByText('Outcome Uncertain');

  toggle('Add a random 0 to 2 seconds to each delay');
  const steady = await send(bodies, 4);
  assert.notEqual(steady.batchId, stopping.batchId);
});

test('a template is held back until its placeholders are filled in', async () => {
  const { bodies } = stubGateway();
  await renderBulk('operator', ['messages:read']);
  type(recipients(), '15550000001');
  await rtl.screen.findByRole('option', { name: 'order-ready' });
  type(templateSelect(), 't1');
  assert.equal(message().value, ORDER_READY);
  rtl.screen.getByText(FILL_IN);
  assert.equal(sendButton().disabled, true, 'an untouched template would reach everybody with {{name}} in it');

  type(message(), `${ORDER_READY}\n`);
  assert.equal(sendButton().disabled, true, 'a line break after the template fills nothing in');

  type(message(), ORDER_READY.replace('{{name}}', 'Alice'));
  assert.equal(rtl.screen.queryByText(FILL_IN) === null, true, 'the warning outlived the placeholder');
  const { messages } = await send(bodies, 1);
  assert.equal(messages[0].content.text, 'Hello\n\nHi Alice,\nyour order is ready.\n\nThe shop');
});

test('a template joins the text typed so far, and another choice replaces only that template', async () => {
  stubGateway();
  await renderBulk();
  await rtl.screen.findByRole('option', { name: 'order-ready' });
  type(message(), 'Good morning');
  type(templateSelect(), 't1');
  assert.equal(message().value, `Good morning\n\n${ORDER_READY}`);
  assert.equal(templateSelect().value, 't1');

  type(message(), `Good morning all\n\n${ORDER_READY}`);
  type(templateSelect(), 't2');
  assert.equal(message().value, `Good morning all\n\n${CLOSED_FRIDAY}`);

  // Edited, the text is the sender's own: the next template goes below it.
  type(message(), 'Good morning all\n\nWe are closed on Monday.');
  assert.equal(templateSelect().value, '');
  type(templateSelect(), 't2');
  assert.equal(message().value, `Good morning all\n\nWe are closed on Monday.\n\n${CLOSED_FRIDAY}`);
  type(templateSelect(), '');
  assert.equal(message().value, 'Good morning all\n\nWe are closed on Monday.');
});

test('a template stays held back after a switch to a session that does not have it', async () => {
  const { requests } = stubGateway();
  await renderBulk();
  type(recipients(), '15550000001');
  await rtl.screen.findByRole('option', { name: 'order-ready' });
  type(templateSelect(), 't1');
  type(rtl.screen.getByLabelText('Session'), 's2');
  await rtl.screen.findByRole('option', { name: 'No templates saved' });
  assert.deepEqual(requests, ['GET /s1/templates', 'GET /s2/templates']);
  rtl.screen.getByText(FILL_IN);
  assert.equal(sendButton().disabled, true);
});

test('a template taken along to another message type is held back there too', async () => {
  stubGateway();
  await renderPage('operator', []);
  const choose = (name: string) => rtl.fireEvent.click(rtl.screen.getByRole('button', { name }));
  const warned = () => rtl.screen.queryByText(FILL_IN) !== null;
  type(rtl.screen.getByLabelText('Recipient Phone Number'), '15550000001');
  type(message(), 'Hi {{name}}');
  assert.equal(warned(), false, 'no template was inserted, so nothing says that this is one');

  openBulk();
  await rtl.screen.findByRole('option', { name: 'order-ready' });
  type(message(), '');
  type(templateSelect(), 't1');
  choose('Text');
  assert.deepEqual([warned(), sendButton().disabled], [true, true]);

  choose('Image');
  type(rtl.screen.getByLabelText('Media URL'), 'https://example.com/a.jpg');
  assert.deepEqual([warned(), sendButton().disabled], [true, true]);

  choose('Audio');
  assert.deepEqual([warned(), sendButton().disabled], [false, false], 'audio carries no text');

  choose('Text');
  type(message(), 'Hi Ann, your order {{id}} is ready');
  assert.deepEqual([warned(), sendButton().disabled], [true, false], "the edited text is the sender's to send");
  type(message(), 'Hi Ann, your order is ready');
  assert.equal(warned(), false);
});

test('a placeholder typed by hand is warned about too', async () => {
  const { bodies } = stubGateway();
  await renderBulk('operator', ['messages:read', 'templates:read']);
  type(recipients(), '15550000001');
  type(message(), 'Hi {{name}}');
  rtl.screen.getByText(FILL_IN);
  // Not a template left as it was inserted, so it is the sender's to send, as in the chat composer.
  assert.equal((await send(bodies, 1)).messages[0].content.text, 'Hi {{name}}');
});

test('templates are read once the bulk mode is opened', async () => {
  const { requests } = stubGateway();
  await renderPage('operator', []);
  type(rtl.screen.getByLabelText('Recipient Phone Number'), '15550000001');
  type(message(), 'hi');
  // Send is offered once the page has picked the session a read would go to.
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
  assert.deepEqual(requests, []);
  openBulk();
  await rtl.screen.findByRole('option', { name: 'order-ready' });
  assert.deepEqual(requests, ['GET /s1/templates']);
});

test('a key that may not read templates is offered none', async () => {
  const { requests } = stubGateway();
  await renderBulk('operator', ['templates:read']);
  assert.equal(rtl.screen.queryByLabelText(/^Insert a saved template/) === null, true);
  assert.deepEqual(requests, []);
});

test('a viewer key can neither send nor load templates', async () => {
  const { requests } = stubGateway();
  await renderBulk('viewer');
  type(recipients(), '15550000001');
  type(message(), 'hi');
  const button = rtl.screen.getByRole('button', { name: 'View Only' }) as HTMLButtonElement;
  assert.equal(button.disabled, true);
  rtl.fireEvent.click(button);
  assert.equal(rtl.screen.queryByLabelText(/^Insert a saved template/) === null, true);
  assert.deepEqual(requests, []);
});

test('a failed template read is not shown as an empty list', async () => {
  stubGateway({ templates: { status: 500, body: { message: 'boom' } } });
  await renderBulk();
  await rtl.screen.findByRole('option', { name: 'Could not load templates' });
});

test('a session without templates says so', async () => {
  stubGateway({ templates: { body: [] } });
  await renderBulk();
  await rtl.screen.findByRole('option', { name: 'No templates saved' });
});
