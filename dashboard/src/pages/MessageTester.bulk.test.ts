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

/** One ready session and the bulk routes. `requests` lists every call but the session list, as `METHOD path`. */
function stubGateway(routes: { sendBulk?: (body: BulkBody) => Answer } = {}): {
  bodies: BulkBody[];
  requests: string[];
} {
  const bodies: BulkBody[] = [];
  const requests: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api/sessions', '');
    if (path === '') {
      return Promise.resolve(json({ body: [{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }] }));
    }
    requests.push(`${init?.method ?? 'GET'} ${path}`);
    if (path === '/s1/messages/send-bulk') {
      const body = JSON.parse(String(init?.body)) as BulkBody;
      bodies.push(body);
      return Promise.resolve(json((routes.sendBulk ?? accepted)(body)));
    }
    return Promise.resolve(json({ body: [] }));
  }) as typeof fetch;
  return { bodies, requests };
}

async function renderBulk(role = 'operator', denied: string[] = []): Promise<void> {
  window.sessionStorage.setItem('openwa_user_role', role);
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(denied));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  await rtl.screen.findByRole('option', { name: /Main/ });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Bulk' }));
}

const recipients = () => rtl.screen.getByLabelText('Recipients') as HTMLTextAreaElement;
const message = () => rtl.screen.getByLabelText('Message Content') as HTMLTextAreaElement;
const sendButton = () => rtl.screen.getByRole('button', { name: 'Send Message' }) as HTMLButtonElement;
const type = (field: HTMLElement, value: string) => rtl.fireEvent.change(field, { target: { value } });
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
