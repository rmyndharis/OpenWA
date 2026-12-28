// The Message Tester's bulk mode against a stand-in gateway, on the MessageTester.test.ts harness.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BULK_RECIPIENTS_FILE_MAX_BYTES } from '../utils/bulkRecipients.ts';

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

interface Result {
  chatId: string;
  status: 'sent' | 'failed';
  sentAt?: string;
  error?: { code: string; message: string; outcomeUnknown?: true };
}

const sentTo = (chatId: string, sentAt = '2026-12-27T08:15:30.000Z'): Result => ({ chatId, status: 'sent', sentAt });
const failedFor = (chatId: string, error: string): Result => ({
  chatId,
  status: 'failed',
  error: { code: 'SEND_FAILED', message: error },
});
/** A send that failed without an answer, so the message may have gone out. */
const unclearFor = (chatId: string, error: string): Result => ({
  chatId,
  status: 'failed',
  error: { code: 'SEND_FAILED', message: error, outcomeUnknown: true },
});

/**
 * A batch as its status route answers it: a result only for a recipient that was tried, in the order of the batch.
 * The counts of the answer are those of `counted`, for a read that finds a result written and not yet counted.
 */
function batch(status: string, total: number, results: Result[], counted = results): Answer {
  const sent = counted.filter(result => result.status === 'sent').length;
  const untried = total - counted.length;
  const cancelled = status === 'cancelled' ? untried : 0;
  return {
    body: {
      status,
      progress: { total, sent, failed: counted.length - sent, pending: untried - cancelled, cancelled },
      results,
    },
  };
}

/** The batch once nothing of it is on its way any more. A cancelled one is answered without this until then. */
const ended = ({ body }: Answer): Answer => ({
  body: { ...(body as object), completedAt: '2026-12-27T08:15:31.000Z' },
});

const SESSIONS = [
  { id: 's1', name: 'Main', status: 'ready', phone: '15550000000' },
  { id: 's2', name: 'Shop', status: 'ready', phone: '15550000099' },
];

/**
 * Two ready sessions, templates on the first, the bulk routes and a text send. The batch route gives the answers of
 * `batch` in turn and repeats the last, or asks it for the batch, and a cancel answers its counts without the results.
 * `requests` lists every call but the session list, as `METHOD path`.
 */
function stubGateway(
  routes: {
    sendBulk?: (body: BulkBody) => Answer;
    templates?: Answer;
    batch?: Answer[] | ((batchId: string) => Answer);
    cancel?: Answer;
    sessions?: () => unknown[];
  } = {},
): {
  bodies: BulkBody[];
  requests: string[];
} {
  const bodies: BulkBody[] = [];
  const requests: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api/sessions', '');
    if (path === '') return Promise.resolve(json({ body: routes.sessions?.() ?? SESSIONS }));
    requests.push(`${init?.method ?? 'GET'} ${path}`);
    if (path === '/s1/messages/send-bulk') {
      const body = JSON.parse(String(init?.body)) as BulkBody;
      bodies.push(body);
      return Promise.resolve(json((routes.sendBulk ?? accepted)(body)));
    }
    if (path.startsWith('/s1/messages/batch/')) {
      const [, , , , batchId, cancel] = path.split('/');
      const answers = cancel
        ? [routes.cancel!]
        : typeof routes.batch === 'function'
          ? [routes.batch(batchId)]
          : routes.batch!;
      const { status, body } = answers.length > 1 ? answers.shift()! : answers[0];
      return Promise.resolve(
        json({ status, body: { batchId, ...(body as object), ...(cancel && { results: undefined }) } }),
      );
    }
    if (path === '/s1/templates') return Promise.resolve(json(routes.templates ?? { body: TEMPLATES }));
    if (path === '/s1/messages/send-text')
      return Promise.resolve(json({ body: { messageId: 'text-1', timestamp: 1 } }));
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

test('the lines that gave no recipient are counted beside the recipients', async () => {
  stubGateway();
  await renderBulk();
  const hint = () => recipients().parentElement!.querySelector('.hint')?.textContent;
  const rule = 'One phone number or chat ID per line (max 100)';
  type(recipients(), '15550000001\n15550000002 15550000003\nann@example.com\n12345\n15550000004');
  assert.equal(hint(), `${rule} · Recipients: 2 · 3 lines left out`);
  type(recipients(), '15550000001\n12345');
  assert.equal(hint(), `${rule} · Recipients: 1 · 1 line left out`);
  type(recipients(), '15550000001');
  assert.equal(hint(), `${rule} · Recipients: 1`);

  // The header of an uploaded list is none of them, below recipients that were there before either.
  const file = new window.File(['name,phone\nBen,15550000002'], 'list.csv');
  rtl.fireEvent.change(document.querySelector('input[accept=".txt,.csv"]')!, { target: { files: [file] } });
  await rtl.waitFor(() => assert.equal(hint(), `${rule} · Recipients: 2`));
  assert.equal(recipients().value, '15550000001\n\nname,phone\nBen,15550000002');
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

test('a send whose answer was lost keeps its batch ID when its session leaves the list and comes back', async () => {
  let sessions = [SESSIONS[0]];
  const { bodies } = stubGateway({
    sendBulk: () => ({ status: 504, body: { message: 'Gateway Timeout' } }),
    sessions: () => sessions,
  });
  await renderBulk();
  type(recipients(), '15550000001');
  type(message(), 'hi');
  const first = await send(bodies, 1);
  await rtl.screen.findByText('Outcome Uncertain');

  const picker = rtl.screen.getByLabelText('Session') as HTMLSelectElement;
  for (const [there, picked] of [
    [[], ''],
    [[SESSIONS[0]], 's1'],
  ] as const) {
    sessions = [...there];
    await rtl.act(() => client.invalidateQueries({ queryKey: ['sessions'] }));
    await rtl.waitFor(() => assert.equal(picker.value, picked));
  }
  assert.equal((await send(bodies, 2)).batchId, first.batchId);
});

test('a batch keeps its session, its hold on Send and its ID while that session is away and another one is ready', async t => {
  let sessions = SESSIONS;
  let sends = 0;
  const gateway = stubGateway({
    sendBulk: body => (++sends === 1 ? { status: 504, body: { message: 'Gateway Timeout' } } : accepted(body)),
    batch: [batch('processing', 2, [sentTo(ANN)])],
    sessions: () => sessions,
  });
  await renderBulk();
  type(recipients(), `${ANN}\n${BEN}`);
  type(message(), 'hi');
  const first = await send(gateway.bodies, 1);
  await rtl.screen.findByText('Outcome Uncertain');

  const away = 'The session is not connected';
  const isAway = async (there: boolean) => {
    sessions = there ? [{ ...SESSIONS[0], status: 'disconnected' }, SESSIONS[1]] : SESSIONS;
    await rtl.act(async () => {
      await client.invalidateQueries({ queryKey: ['sessions'] });
      await new Promise(resolve => setTimeout(resolve, 5));
    });
    assert.equal(rtl.screen.queryByText(away) !== null, there);
  };
  await isAway(true);
  assert.deepEqual(sendState(), ['held', '']);
  await isAway(false);
  await sendBatch(t, gateway, [ANN, BEN]);
  assert.equal(gateway.bodies[1].batchId, first.batchId, 'another ID would reach everybody a second time');

  await isAway(true);
  assert.deepEqual(sendState(), ['held', 'Sending...']);
  await isAway(false);
  assert.deepEqual(sendState(), ['held', 'Sending...']);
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

const batchReads = (requests: string[]) => requests.filter(request => request.startsWith('GET /s1/messages/batch/'));
const progressLine = () => document.querySelector('.batch-progress-line')?.textContent;
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString();

/** The results table row by row: the recipient, then everything its status cell says. */
const rows = () =>
  Array.from(document.querySelectorAll('.batch-results tbody tr'), row =>
    Array.from(row.querySelectorAll('td'), cell => cell.textContent),
  );

/** Send to `chatIds` with the 2 s status poll run by hand: `poll()` lets one interval pass and its read land. */
async function sendBatch(t: TestContext, gateway: ReturnType<typeof stubGateway>, chatIds: string[]) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  type(recipients(), chatIds.join('\n'));
  type(message(), 'hi');
  await send(gateway.bodies, gateway.bodies.length + 1);
  await rtl.screen.findByRole('button', { name: 'Cancel Batch' });
  return {
    poll: () =>
      rtl.act(async () => {
        t.mock.timers.tick(2_000);
        await new Promise(resolve => setTimeout(resolve, 5));
      }),
  };
}

const [ANN, BEN, CAT, DAN] = [1, 2, 3, 4].map(n => `1555000000${n}@c.us`);
const UNCERTAIN = 'Outcome uncertain. Check the chat before resending.';
const cancelButtons = () => rtl.screen.queryAllByRole('button', { name: 'Cancel Batch' });
/** Whether Send can be pressed, and what the page says beneath it. */
const sendState = () => [
  sendButton().disabled ? 'held' : 'free',
  document.querySelector('.group-send-status [role="status"]')?.textContent,
];

/** Pick a media file of this content, in place of the one that is there. */
async function attach(name: string, content: string): Promise<void> {
  const remove = rtl.screen.queryByRole('button', { name: 'Remove file' });
  if (remove) rtl.fireEvent.click(remove);
  const picker = document.querySelector('input[accept="*/*"]')!;
  rtl.fireEvent.change(picker, { target: { files: [new window.File([content], name, { type: 'image/png' })] } });
  await rtl.screen.findByText(name);
}

test('every recipient is listed with its result, and the list stays once the batch has ended', async t => {
  const gateway = stubGateway({
    batch: [
      batch('processing', 3, [sentTo(ANN)]),
      batch('completed', 3, [sentTo(ANN), failedFor(BEN, 'This number is not on WhatsApp'), sentTo(CAT)]),
    ],
  });
  await renderBulk();
  const { poll } = await sendBatch(t, gateway, [ANN, BEN, CAT]);
  assert.deepEqual(rows(), [], 'nothing is known about a recipient before the first answer');

  // The list is the batch's own, whatever the box holds by now.
  type(recipients(), '15559999999');
  await poll();
  const time = timeOf('2026-12-27T08:15:30.000Z');
  assert.deepEqual(rows(), [
    [ANN, `Sent${time}`],
    [BEN, 'Pending'],
    [CAT, 'Pending'],
  ]);
  assert.equal(progressLine(), 'Sent 1 of 3 · 0 failed · 2 pending');

  await poll();
  await poll();
  assert.deepEqual(rows(), [
    [ANN, `Sent${time}`],
    [BEN, 'FailedThis number is not on WhatsApp'],
    [CAT, `Sent${time}`],
  ]);
  assert.equal(batchReads(gateway.requests).length, 2, 'the reads went on after the batch had ended');
});

test('a batch whose first answer was lost is listed once the resend finds it', async t => {
  let sends = 0;
  const gateway = stubGateway({
    sendBulk: ({ batchId }) =>
      ++sends === 1
        ? { status: 504, body: { message: 'Gateway Timeout' } }
        : { status: 400, body: { message: `Batch ID '${batchId}' already exists` } },
    batch: [batch('processing', 2, [sentTo(ANN)])],
  });
  await renderBulk();
  type(recipients(), [ANN, BEN].join('\n'));
  type(message(), 'hi');
  await send(gateway.bodies, 1);
  await rtl.screen.findByText('Outcome Uncertain');

  const { poll } = await sendBatch(t, gateway, [ANN, BEN]);
  await poll();
  assert.equal(gateway.bodies[1].batchId, gateway.bodies[0].batchId);
  assert.deepEqual(rows(), [
    [ANN, `Sent${timeOf('2026-12-27T08:15:30.000Z')}`],
    [BEN, 'Pending'],
  ]);
});

// A browser sends a request again by itself when the connection dies before an answer, so the first the page hears of
// its batch can be that the ID is taken.
test('a batch that started without an answer is followed, and Send waits for it', async t => {
  const gateway = stubGateway({
    sendBulk: ({ batchId }) => ({ status: 400, body: { message: `Batch ID '${batchId}' already exists` } }),
    batch: [batch('processing', 2, [sentTo(ANN)])],
  });
  await renderBulk();
  const { poll } = await sendBatch(t, gateway, [ANN, BEN]);
  assert.deepEqual([sendState(), cancelButtons().length], [['held', 'Sending...'], 1]);
  await poll();
  assert.equal(progressLine(), 'Sent 1 of 2 · 0 failed · 1 pending');
});

test('a batch the gateway refuses is not taken for one that runs', async () => {
  const gateway = stubGateway({ sendBulk: () => ({ status: 400, body: { message: 'Invalid chat ID' } }) });
  await renderBulk();
  type(recipients(), ANN);
  type(message(), 'hi');
  await send(gateway.bodies, 1);
  await rtl.screen.findByText('Invalid chat ID');
  assert.deepEqual([sendState(), cancelButtons().length], [['free', ''], 0]);
});

test('a batch that stopped at an error lists the others as not sent', async t => {
  const gateway = stubGateway({
    batch: [batch('failed', 4, [sentTo(ANN), failedFor(BEN, 'Send refused')])],
  });
  await renderBulk();
  toggle('Stop at the first failed message');
  const { poll } = await sendBatch(t, gateway, [ANN, BEN, CAT, DAN]);
  // The option is the batch's own, whatever the form says by now.
  toggle('Stop at the first failed message');
  await poll();
  assert.deepEqual(
    rows().map(([, status]) => status),
    [`Sent${timeOf('2026-12-27T08:15:30.000Z')}`, 'FailedSend refused', 'Not sent', 'Not sent'],
  );
  assert.equal(progressLine(), 'Sent 1 of 4 · 1 failed · 2 not sent');
});

// A restart of the gateway ends a running batch as failed, and the message it was at by then may have gone out.
for (const [when, stops, result] of [
  ['before any failure', true, sentTo(ANN)],
  ['after a failure it was to go on from', false, failedFor(ANN, 'Send refused')],
] as const) {
  test(`a batch cut off ${when} leaves the recipient it was at uncertain`, async t => {
    const gateway = stubGateway({ batch: [batch('failed', 3, [result])] });
    await renderBulk();
    if (stops) toggle('Stop at the first failed message');
    const { poll } = await sendBatch(t, gateway, [ANN, BEN, CAT]);
    await poll();
    assert.deepEqual(rows().slice(1), [
      [BEN, UNCERTAIN],
      [CAT, 'Not sent'],
    ]);
    assert.match(progressLine() ?? '', /^Sent \d of 3 · \d failed · 1 not sent · Outcome Uncertain \(1\)$/);
  });
}

for (const by of ['this page', 'another client']) {
  test(`a message on its way when ${by} cancels the batch is listed as sent once it lands`, async t => {
    const gateway = stubGateway({
      batch: [
        batch('processing', 3, [sentTo(ANN)]),
        batch('cancelled', 3, [sentTo(ANN)]),
        ended(batch('cancelled', 3, [sentTo(ANN), sentTo(BEN)])),
      ],
      cancel: batch('cancelled', 3, [sentTo(ANN)]),
    });
    await renderBulk();
    const { poll } = await sendBatch(t, gateway, [ANN, BEN, CAT]);
    await poll();
    if (by === 'this page') {
      rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Cancel Batch' }));
      await rtl.screen.findAllByText('Cancelled');
    } else {
      await poll();
    }
    const statuses = () => rows().map(([, status]) => status?.replace(/^Sent.+/, 'Sent'));
    assert.deepEqual(statuses(), ['Sent', UNCERTAIN, 'Cancelled']);
    assert.equal(progressLine(), 'Sent 1 of 3 · 0 failed · 1 not sent · Outcome Uncertain (1)');

    await poll();
    if (by === 'this page') await poll();
    assert.deepEqual(statuses(), ['Sent', 'Sent', 'Cancelled']);
    assert.equal(progressLine(), 'Sent 2 of 3 · 0 failed · 1 not sent');

    for (let i = 0; i < 110; i++) await poll();
    const settled = batchReads(gateway.requests).length;
    await poll();
    assert.equal(batchReads(gateway.requests).length, settled, 'a cancelled batch is read for ever');
  });

  test(`a batch that ${by} cancels between two messages leaves nobody in doubt`, async t => {
    const over = ended(batch('cancelled', 3, [sentTo(ANN)]));
    const gateway = stubGateway({
      batch: [batch('processing', 3, [sentTo(ANN)]), over],
      cancel: batch('cancelled', 3, [sentTo(ANN)]),
    });
    await renderBulk();
    const { poll } = await sendBatch(t, gateway, [ANN, BEN, CAT]);
    await poll();
    if (by === 'this page') {
      rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Cancel Batch' }));
      await rtl.screen.findAllByText('Cancelled');
    }
    await poll();
    const read = batchReads(gateway.requests).length;
    assert.deepEqual(
      rows().map(([, status]) => status?.replace(/^Sent.+/, 'Sent')),
      ['Sent', 'Cancelled', 'Cancelled'],
    );
    assert.equal(progressLine(), 'Sent 1 of 3 · 0 failed · 2 not sent');
    await poll();
    assert.equal(batchReads(gateway.requests).length, read, 'read again although it has ended');
  });
}

test('a message that ended after the last read is not called cancelled', async t => {
  const gateway = stubGateway({
    batch: [batch('processing', 3, [sentTo(ANN)]), batch('cancelled', 3, [sentTo(ANN), sentTo(BEN)])],
    cancel: batch('cancelled', 3, [sentTo(ANN), sentTo(BEN)]),
  });
  await renderBulk();
  const { poll } = await sendBatch(t, gateway, [ANN, BEN, CAT]);
  await poll();
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Cancel Batch' }));
  await rtl.waitFor(() => assert.equal(progressLine(), 'Sent 2 of 3 · 0 failed · 0 not sent · Outcome Uncertain (1)'));
  const time = timeOf('2026-12-27T08:15:30.000Z');
  assert.deepEqual(rows(), [
    [ANN, `Sent${time}`],
    [CAT, UNCERTAIN],
  ]);

  await poll();
  assert.deepEqual(rows(), [
    [ANN, `Sent${time}`],
    [BEN, `Sent${time}`],
    [CAT, UNCERTAIN],
  ]);
});

test('a result that is not counted yet is listed once', async t => {
  const gateway = stubGateway({
    batch: [
      batch('processing', 3, [sentTo(ANN), sentTo(BEN)], [sentTo(ANN)]),
      batch('failed', 3, [sentTo(ANN), sentTo(BEN), sentTo(CAT)], [sentTo(ANN), sentTo(BEN)]),
    ],
  });
  await renderBulk();
  const { poll } = await sendBatch(t, gateway, [ANN, BEN, CAT]);
  const time = timeOf('2026-12-27T08:15:30.000Z');
  await poll();
  assert.deepEqual(rows(), [
    [ANN, `Sent${time}`],
    [BEN, `Sent${time}`],
    [CAT, 'Pending'],
  ]);
  assert.equal(progressLine(), 'Sent 2 of 3 · 0 failed · 1 pending');

  // Cut off between storing the last result and counting it: nobody is left to be in doubt about.
  await poll();
  assert.deepEqual(rows(), [
    [ANN, `Sent${time}`],
    [BEN, `Sent${time}`],
    [CAT, `Sent${time}`],
  ]);
});

// No row can name the one a batch left in doubt then, so the counts alone say that there is one.
for (const [state, answer, line] of [
  [
    'a cancelled batch',
    batch('cancelled', 2, [sentTo(ANN)]),
    'Sent 1 of 2 · 0 failed · 0 not sent · Outcome Uncertain (1)',
  ],
  [
    'a cancelled batch that has ended',
    ended(batch('cancelled', 2, [sentTo(ANN)])),
    'Sent 1 of 2 · 0 failed · 1 not sent',
  ],
  [
    'a batch that was cut off',
    batch('failed', 2, [sentTo(ANN)]),
    'Sent 1 of 2 · 0 failed · 0 not sent · Outcome Uncertain (1)',
  ],
  [
    'a batch cut off after its last result',
    batch('failed', 2, [sentTo(ANN), sentTo(CAT)], [sentTo(ANN)]),
    'Sent 2 of 2 · 0 failed · 0 not sent',
  ],
] as const) {
  test(`recipients the gateway joined into one are not lined up with the results of ${state}`, async t => {
    // The second is the first on one of its devices: the gateway sends to them once and counts two, not three.
    const device = ANN.replace('@', ':2@');
    const gateway = stubGateway({ batch: [answer] });
    await renderBulk();
    const { poll } = await sendBatch(t, gateway, [ANN, device, CAT]);
    await poll();
    const { results } = answer.body as { results: Result[] };
    assert.deepEqual(
      rows().map(([chatId]) => chatId),
      results.map(({ chatId }) => chatId),
    );
    assert.equal(progressLine(), line);
  });
}

test('a send that got no clear answer is listed and counted apart from a failed one', async t => {
  const gateway = stubGateway({
    batch: [
      batch('completed', 3, [failedFor(ANN, 'Not on WhatsApp'), unclearFor(BEN, 'Connection lost'), sentTo(CAT)]),
    ],
  });
  await renderBulk();
  const { poll } = await sendBatch(t, gateway, [ANN, BEN, CAT]);
  await poll();
  assert.deepEqual(rows(), [
    [ANN, 'FailedNot on WhatsApp'],
    [BEN, `${UNCERTAIN}Connection lost`],
    [CAT, `Sent${timeOf('2026-12-27T08:15:30.000Z')}`],
  ]);
  assert.equal(progressLine(), 'Sent 1 of 3 · 1 failed · 0 not sent · Outcome Uncertain (1)');
});

test('a batch that stopped at such a send leaves that recipient alone uncertain', async t => {
  const gateway = stubGateway({ batch: [batch('failed', 3, [unclearFor(ANN, 'Connection lost')])] });
  await renderBulk();
  toggle('Stop at the first failed message');
  const { poll } = await sendBatch(t, gateway, [ANN, BEN, CAT]);
  await poll();
  assert.deepEqual(
    rows().map(([, status]) => status),
    [`${UNCERTAIN}Connection lost`, 'Not sent', 'Not sent'],
  );
  assert.equal(progressLine(), 'Sent 0 of 3 · 0 failed · 2 not sent · Outcome Uncertain (1)');
});

test('a key that may not read messages is shown no rows, and its cancel starts no reads', async t => {
  const gateway = stubGateway({ cancel: batch('cancelled', 2, []) });
  await renderBulk('operator', ['messages:read']);
  const { poll } = await sendBatch(t, gateway, [ANN, BEN]);
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Cancel Batch' }));
  await rtl.screen.findByText('Cancelled');
  await poll();
  assert.deepEqual(rows(), []);
  assert.deepEqual(batchReads(gateway.requests), []);
});

test('a cancel that gets no answer says that the server cannot be reached, and can be tried again', async t => {
  const gateway = stubGateway({ batch: [batch('processing', 2, [])] });
  await renderBulk();
  await sendBatch(t, gateway, [ANN, BEN]);
  globalThis.fetch = () => Promise.reject(new TypeError('Failed to fetch'));
  rtl.fireEvent.click(cancelButtons()[0]);
  await rtl.screen.findByText(/^The backend server is unreachable\./);
  assert.equal(cancelButtons().length, 1);
});

test('the failed recipients can be copied for the recipients box, and an uncertain one is left out', async t => {
  const copied: string[] = [];
  let refuse = false;
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: (text: string) => {
        if (refuse) return Promise.reject(new Error('not allowed'));
        copied.push(text);
        return Promise.resolve();
      },
    },
  });
  t.after(() => Reflect.deleteProperty(window.navigator, 'clipboard'));
  const gateway = stubGateway({
    batch: [
      batch('processing', 4, [sentTo(ANN)]),
      batch('completed', 4, [sentTo(ANN), failedFor(BEN, 'x'), unclearFor(CAT, 'y'), failedFor(DAN, 'z')]),
    ],
  });
  await renderBulk();
  const { poll } = await sendBatch(t, gateway, [ANN, BEN, CAT, DAN]);
  await poll();
  const name = 'Copy the failed recipients';
  assert.equal(rtl.screen.queryByRole('button', { name }) === null, true, 'nobody has failed yet');

  await poll();
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name }));
  await rtl.screen.findByRole('button', { name: 'Copied' });
  assert.deepEqual(copied, [`${BEN}\n${DAN}`]);

  refuse = true;
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Copied' }));
  await rtl.screen.findByRole('button', { name: 'Could not copy to clipboard' });
});

const progressLines = () => Array.from(document.querySelectorAll('.batch-progress-line'), line => line.textContent);

test('a running batch stays on the page beside a refused file and beside another message, an ended one leaves', async t => {
  const gateway = stubGateway({
    batch: [batch('processing', 2, [sentTo(ANN)]), batch('completed', 2, [sentTo(ANN), sentTo(BEN)])],
  });
  await renderBulk();
  const { poll } = await sendBatch(t, gateway, [ANN, BEN]);
  await poll();

  const tooLarge = new window.File(['6'.repeat(BULK_RECIPIENTS_FILE_MAX_BYTES + 1)], 'list.csv');
  const picker = document.querySelector('input[accept=".txt,.csv"]')!;
  rtl.fireEvent.change(picker, { target: { files: [tooLarge] } });
  await rtl.screen.findByText('The recipients file is too large (max 2 MB)');
  assert.equal(progressLine(), 'Sent 1 of 2 · 0 failed · 1 pending');
  assert.equal(cancelButtons().length, 1);

  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Text' }));
  type(rtl.screen.getByLabelText('Recipient Phone Number'), CAT);
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('text-1');
  assert.equal(progressLine(), 'Sent 1 of 2 · 0 failed · 1 pending');
  assert.equal(cancelButtons().length, 1);

  await poll();
  assert.equal(progressLine(), 'Sent 2 of 2 · 0 failed · 0 not sent');
  rtl.fireEvent.click(sendButton());
  await rtl.waitFor(() => assert.deepEqual(progressLines(), []));
});

test('an edited list sent while a batch runs is followed beside it, at the pace of one batch in all', async t => {
  const totals = new Map<string, number>();
  const gateway = stubGateway({
    sendBulk: body => {
      totals.set(body.batchId, body.messages.length);
      return accepted(body);
    },
    batch: batchId => batch('processing', totals.get(batchId)!, [sentTo(ANN)]),
  });
  await renderBulk();
  const { poll } = await sendBatch(t, gateway, [ANN, BEN]);
  type(recipients(), [ANN, BEN, CAT].join('\n'));
  await send(gateway.bodies, 2);
  await rtl.waitFor(() => assert.equal(cancelButtons().length, 2));

  await poll();
  await poll();
  assert.deepEqual(progressLines(), ['Sent 1 of 3 · 0 failed · 2 pending', 'Sent 1 of 2 · 0 failed · 1 pending']);
  const ids = gateway.bodies.map(({ batchId }) => batchId);
  assert.deepEqual(
    batchReads(gateway.requests),
    [ids[1], ids[0]].map(id => `GET /s1/messages/batch/${id}`),
  );
});

test('Send is held for the form of a batch that runs, and says why', async t => {
  const gateway = stubGateway({
    batch: [batch('processing', 2, [sentTo(ANN)]), batch('completed', 2, [sentTo(ANN), sentTo(BEN)])],
  });
  await renderBulk();
  const { poll } = await sendBatch(t, gateway, [ANN, BEN]);
  assert.deepEqual(sendState(), ['held', 'Sending...']);

  // What another type is made of leaves the bulk form as it was.
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Location' }));
  type(rtl.screen.getByLabelText('Latitude'), '1');
  openBulk();
  assert.deepEqual(sendState(), ['held', 'Sending...']);

  type(recipients(), [ANN, CAT].join('\n'));
  assert.deepEqual(sendState(), ['free', '']);
  type(recipients(), `${ANN}\n${BEN}\n`);
  assert.deepEqual(sendState(), ['held', 'Sending...'], 'a line break below the list changes nobody in it');

  await poll();
  assert.deepEqual(sendState(), ['held', 'Sending...']);
  await poll();
  assert.deepEqual(sendState(), ['free', '']);
});

test('the content of the picked file is part of that form', async t => {
  const gateway = stubGateway();
  await renderBulk();
  // The two differ in their last byte alone.
  await attach('promo.png', `${'A'.repeat(63)}1`);
  await sendBatch(t, gateway, [ANN]);
  assert.deepEqual(sendState(), ['held', 'Sending...']);
  await attach('promo.png', `${'A'.repeat(63)}2`);
  assert.deepEqual(sendState(), ['free', '']);
  await attach('promo.png', `${'A'.repeat(63)}1`);
  assert.deepEqual(sendState(), ['held', 'Sending...']);
});

test('what leaves the request of a batch as it is leaves it the same batch', async t => {
  let sends = 0;
  const gateway = stubGateway({
    sendBulk: body => (++sends === 1 ? { status: 504, body: { message: 'Gateway Timeout' } } : accepted(body)),
  });
  await renderBulk();
  const url = () => rtl.screen.getByLabelText(/^Media URL/);
  const detach = () => rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Remove file' }));
  type(recipients(), ANN);
  type(message(), 'hi');
  const first = await send(gateway.bodies, 1);
  await rtl.screen.findByText('Outcome Uncertain');
  // Either one picks the kind of an attachment that is gone again.
  type(url(), 'https://example.com/a.mp4');
  type(url(), '');
  await sendBatch(t, gateway, [ANN]);
  assert.equal(gateway.bodies[1].batchId, first.batchId, 'another ID would reach everybody a second time');

  assert.deepEqual(sendState(), ['held', 'Sending...']);
  await attach('promo.png', 'A');
  assert.deepEqual(sendState(), ['free', '']);
  detach();
  assert.deepEqual(sendState(), ['held', 'Sending...']);
  type(url(), ' ');
  assert.deepEqual(sendState(), ['held', 'Sending...']);

  // A picture goes out without its name, and a caption of spaces is none.
  await attach('promo.png', 'A');
  type(message(), '');
  type(rtl.screen.getByLabelText(/^Delay Between Messages/), '2000');
  await send(gateway.bodies, 3);
  await rtl.waitFor(() => assert.deepEqual(sendState(), ['held', 'Sending...']));
  await attach('promo-2.png', 'A');
  type(message(), ' ');
  assert.deepEqual(sendState(), ['held', 'Sending...']);
  for (const change of [
    () => type(rtl.screen.getByLabelText(/^Delay Between Messages/), '3000'),
    () => type(message(), 'news'),
    () => {
      const kinds = rtl.screen.getByRole('group', { name: 'Send as' });
      rtl.fireEvent.click(rtl.within(kinds).getByRole('button', { name: 'Document' }));
    },
    detach,
    () => type(url(), 'https://example.com/a.pdf'),
  ]) {
    change();
    assert.deepEqual(sendState(), ['free', '']);
    await send(gateway.bodies, gateway.bodies.length + 1);
    await rtl.waitFor(() => assert.deepEqual(sendState(), ['held', 'Sending...']));
  }

  for (const [id, state] of [
    ['s2', ['free', '']],
    ['s1', ['held', 'Sending...']],
  ] as const) {
    type(rtl.screen.getByLabelText('Session'), id);
    assert.deepEqual(sendState(), state);
  }
});

test('a cancel frees Send once it is answered', async t => {
  const gateway = stubGateway({ batch: [batch('processing', 2, [])], cancel: batch('cancelled', 2, []) });
  await renderBulk();
  await sendBatch(t, gateway, [ANN, BEN]);
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Cancel Batch' }));
  assert.equal(sendState()[0], 'held');
  await rtl.waitFor(() => assert.deepEqual(sendState(), ['free', '']));
});

test('the focus on Cancel moves to the batch when the button goes', async t => {
  const gateway = stubGateway({
    batch: [batch('completed', 2, [sentTo(ANN), sentTo(BEN)])],
    cancel: batch('cancelled', 2, []),
  });
  await renderBulk();
  const { poll } = await sendBatch(t, gateway, [ANN, BEN]);
  const cancel = cancelButtons()[0] as HTMLButtonElement;
  cancel.focus();
  rtl.fireEvent.click(cancel);
  rtl.fireEvent.click(cancel);
  // A disabled button would lose the focus here already.
  assert.deepEqual([cancel.textContent, cancel.disabled], ['Cancelling...', false]);
  assert.equal(cancel.getAttribute('aria-disabled'), 'true');
  await rtl.waitFor(() => assert.equal(cancelButtons().length, 0));
  const named = () => rtl.screen.getByRole('group', { name: `Batch ID${gateway.bodies.at(-1)!.batchId}` });
  assert.equal(document.activeElement === named(), true, 'the focus fell to the page');
  assert.equal(gateway.requests.filter(request => request.endsWith('/cancel')).length, 1);

  // A batch that ends by itself moves only a focus that is on its Cancel.
  for (const onCancel of [true, false]) {
    await send(gateway.bodies, gateway.bodies.length + 1);
    await rtl.waitFor(() => assert.equal(cancelButtons().length, 1));
    if (onCancel) cancelButtons()[0].focus();
    else message().focus();
    await poll();
    await rtl.waitFor(() => assert.equal(cancelButtons().length, 0));
    assert.equal(document.activeElement === (onCancel ? named() : message()), true);
  }
});

// A batch that is gone leaves with the next send. One the key may no longer read may still run, so its Cancel stays.
for (const [status, cancels] of [
  [404, 1],
  [403, 2],
] as const) {
  test(`a batch that a read answers with ${status} holds Send no longer`, async t => {
    const gateway = stubGateway({ batch: [{ status, body: { message: 'No such batch' } }] });
    await renderBulk();
    const { poll } = await sendBatch(t, gateway, [ANN, BEN]);
    await poll();
    rtl.screen.getByText('No such batch');
    assert.deepEqual(sendState(), ['free', '']);

    await send(gateway.bodies, 2);
    await rtl.waitFor(() => assert.equal(cancelButtons().length, cancels));
  });
}

test('a key that may not read messages keeps every Cancel until it is used, and can send again', async () => {
  const gateway = stubGateway({ cancel: { status: 400, body: { message: 'This batch is already completed' } } });
  await renderBulk('operator', ['messages:read']);
  type(recipients(), ANN);
  type(message(), 'hi');
  await send(gateway.bodies, 1);
  await rtl.waitFor(() => assert.equal(cancelButtons().length, 1));
  assert.deepEqual(sendState(), ['free', '']);
  await send(gateway.bodies, 2);
  await rtl.waitFor(() => assert.equal(cancelButtons().length, 2));

  rtl.fireEvent.click(cancelButtons()[0]);
  await rtl.screen.findByText('This batch is already completed');
  await send(gateway.bodies, 3);
  await rtl.waitFor(() => assert.equal(rtl.screen.queryAllByText('This batch is already completed').length, 0));
  await rtl.waitFor(() => assert.equal(cancelButtons().length, 2));
});

test('the second click of a double click sends nothing', async () => {
  const gateway = stubGateway();
  await renderBulk('operator', ['messages:read']);
  type(recipients(), ANN);
  type(message(), 'hi');
  for (const [detail, sends] of [
    [1, 1],
    [2, 1],
    [1, 2],
  ]) {
    await rtl.waitFor(() => assert.deepEqual(sendState(), ['free', '']));
    await rtl.act(async () => {
      rtl.fireEvent.click(sendButton(), { detail });
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    assert.equal(gateway.bodies.length, sends);
  }
});
