// Render test for the Message Tester's bulk recipients file picker, on the Logs.test.ts harness
// (jsdom loader hooks, providers, a fetch stub). The picker refuses an oversized file BEFORE reading
// it: FileReader would otherwise materialize a mistaken multi-hundred-MB pick as one JS string.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider, environmentManager } from '@tanstack/react-query';

type RTL = typeof import('@testing-library/react');

let rtl: RTL;
let MessageTester: typeof import('./MessageTester.tsx').MessageTester;
let RoleProvider: typeof import('../components/RoleProvider.tsx').RoleProvider;
let maxBytes: number;
let inlineMediaBudgetBytes: (recipientCount: number) => number;
let textReads = 0;
let emptyFetch: typeof fetch;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  // The only request the page makes on mount is the session list; none of it matters here.
  emptyFetch = ((): Promise<Response> =>
    Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }))) as typeof fetch;
  globalThis.fetch = emptyFetch;
  // Count reads at the source: the page names the global FileReader when it reads a pick.
  const Reader = globalThis.FileReader;
  globalThis.FileReader = class extends Reader {
    readAsText(blob: Blob, encoding?: string): void {
      textReads += 1;
      super.readAsText(blob, encoding);
    }
  };
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ MessageTester } = await import('./MessageTester.tsx'));
  ({ BULK_RECIPIENTS_FILE_MAX_BYTES: maxBytes } = await import('../utils/bulkRecipients.ts'));
  ({ inlineMediaBudgetBytes } = await import('../utils/bulkMedia.ts'));
});

afterEach(() => {
  rtl.cleanup();
  textReads = 0;
  globalThis.fetch = emptyFetch;
  window.sessionStorage.removeItem('openwa_user_role');
  window.sessionStorage.removeItem('openwa_denied_permissions');
});

interface BulkItem {
  chatId: string;
  type: string;
  content: { caption?: string; image?: { base64?: string; mimetype?: string } };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubGateway(): { bulkBodies: { messages: BulkItem[] }[] } {
  const bulkBodies: { messages: BulkItem[] }[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/messages/send-bulk')) {
      const body = JSON.parse(String(init?.body)) as { messages: BulkItem[] };
      bulkBodies.push(body);
      return Promise.resolve(
        jsonResponse({ batchId: 'b1', status: 'pending', totalMessages: body.messages.length }, 202),
      );
    }
    if (url.includes('/messages/batch/')) {
      return Promise.resolve(
        jsonResponse({
          batchId: 'b1',
          status: 'completed',
          progress: { total: 0, sent: 0, failed: 0, pending: 0, cancelled: 0 },
          results: [],
        }),
      );
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;
  return { bulkBodies };
}

async function renderBulkAsWriter(): Promise<HTMLElement> {
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const { container } = rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: 'Bulk' }));
  await rtl.screen.findByRole('option', { name: /Main/ });
  return container;
}

function field(container: HTMLElement, selector: string): HTMLInputElement | HTMLTextAreaElement {
  const element = container.querySelector(selector);
  assert.ok(element, `expected ${selector}`);
  return element as HTMLInputElement | HTMLTextAreaElement;
}

function type(container: HTMLElement, selector: string, value: string): void {
  rtl.fireEvent.change(field(container, selector), { target: { value } });
}

function pickMedia(container: HTMLElement, file: File): void {
  rtl.fireEvent.change(field(container, 'input[type="file"][accept="*/*"]'), { target: { files: [file] } });
}

function sendButton(): HTMLButtonElement {
  return rtl.screen.getByRole('button', { name: 'Send Message' }) as HTMLButtonElement;
}

/** Render the page, switch to Bulk, and pick a recipients file of `size` bytes. */
async function pickRecipientsFile(size: number): Promise<{ container: HTMLElement }> {
  const { screen, fireEvent } = rtl;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const { container } = rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Bulk' }));
  const input = container.querySelector('input[type="file"][accept=".txt,.csv"]');
  assert.ok(input, 'expected the recipients file input');
  // jsdom's File, not Node's: jsdom's FileReader only reads its own Blob implementation.
  const file = new window.File(['6'.repeat(size)], 'recipients.txt', { type: 'text/plain' });
  fireEvent.change(input, { target: { files: [file] } });
  return { container };
}

let restoreFetch: (() => void) | null = null;

afterEach(() => {
  restoreFetch?.();
  restoreFetch = null;
  window.sessionStorage.removeItem('openwa_user_role');
});

function groupJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

// How the first text send fails: an HTTP status, a fetch that never gets an answer, or a 201 with no message id.
type FirstSendFailure = number | 'unreachable' | 'unconfirmed' | 'empty-id' | 'vetoed';

function stubGroupGateway(
  groups: { id: string; name?: string }[],
  refuseFirstWith?: FirstSendFailure,
): { textSends: string[]; imageBodies: { chatId: string; url?: string; caption?: string }[] } {
  const previousFetch = globalThis.fetch;
  restoreFetch = () => {
    globalThis.fetch = previousFetch;
  };
  const textSends: string[] = [];
  const imageBodies: { chatId: string; url?: string; caption?: string }[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(groupJsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/sessions/s1/groups')) return Promise.resolve(groupJsonResponse(groups));
    if (url.endsWith('/messages/send-image')) {
      imageBodies.push(JSON.parse(String(init?.body)) as { chatId: string; url?: string; caption?: string });
      return Promise.resolve(groupJsonResponse({ messageId: 'img1', timestamp: 1 }, 201));
    }
    if (url.endsWith('/messages/send-text')) {
      const { chatId } = JSON.parse(String(init?.body)) as { chatId: string };
      textSends.push(chatId);
      if (refuseFirstWith && textSends.length === 1) {
        if (refuseFirstWith === 'unreachable') return Promise.reject(new TypeError('Failed to fetch'));
        if (refuseFirstWith === 'unconfirmed') return Promise.resolve(groupJsonResponse({ timestamp: 1 }, 201));
        if (refuseFirstWith === 'empty-id') {
          return Promise.resolve(groupJsonResponse({ messageId: '', timestamp: 1 }, 201));
        }
        // A plugin that vetoes one chat's send: the gateway answers 400 for that chat alone.
        if (refuseFirstWith === 'vetoed') {
          return Promise.resolve(groupJsonResponse({ message: 'Message sending blocked by plugin' }, 400));
        }
        const message =
          refuseFirstWith === 400 ? "Session 's1' is not active. Start the session first." : 'Too many requests';
        return Promise.resolve(groupJsonResponse({ message }, refuseFirstWith));
      }
      return Promise.resolve(groupJsonResponse({ messageId: `m${textSends.length}`, timestamp: 1 }, 201));
    }
    return Promise.resolve(groupJsonResponse([]));
  }) as typeof fetch;
  return { textSends, imageBodies };
}

async function renderGroupsAsWriter(): Promise<void> {
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  await rtl.screen.findByRole('option', { name: /Main/ });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Group' }));
}

function sendMessageButton(): HTMLButtonElement {
  return rtl.screen.getByRole('button', { name: 'Send Message' }) as HTMLButtonElement;
}

async function sendTextToAllGroups(): Promise<void> {
  await rtl.screen.findByRole('checkbox', { name: 'Work' });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Select all' }));
  rtl.fireEvent.change(rtl.screen.getByPlaceholderText('Enter your message here...'), { target: { value: 'hi' } });
  await rtl.waitFor(() => assert.equal(sendMessageButton().disabled, false));
  rtl.fireEvent.click(sendMessageButton());
}

test('a group without a name is listed by its id', async () => {
  stubGroupGateway([{ id: 'nameless@g.us' }, { id: 'g2@g.us', name: 'Work' }]);
  await renderGroupsAsWriter();

  await rtl.screen.findByRole('checkbox', { name: 'nameless@g.us' });
  assert.ok(rtl.screen.getByRole('checkbox', { name: 'Work' }));
});

test('cancelling a group send stops the groups still waiting', async () => {
  const gateway = stubGroupGateway([
    { id: 'g1@g.us', name: 'Family' },
    { id: 'g2@g.us', name: 'Work' },
  ]);
  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  await rtl.waitFor(() => assert.equal(gateway.textSends.length, 1));
  // The run sends what was on screen when it started, so the composer is locked while it runs.
  assert.equal(window.document.getElementById('mt-2')?.matches(':disabled'), true);
  const cancel = (await rtl.screen.findByRole('button', { name: 'Cancel' })) as HTMLButtonElement;
  cancel.focus();
  rtl.fireEvent.click(cancel);
  assert.deepEqual(
    [cancel.textContent, cancel.disabled],
    ['Cancelling...', false],
    'a disabled button loses the focus',
  );

  await rtl.screen.findByText('1, cancelled');
  // The button is gone, and the focus on it with it, unless it goes to the panel that says how the run ended.
  assert.equal(document.activeElement === rtl.screen.getByRole('heading', { name: 'API Response' }), true);
  assert.deepEqual(gateway.textSends, ['g1@g.us']);
  assert.ok(rtl.screen.getByText('1/2 sent'));
  // One of two groups sent is not a success.
  assert.ok(rtl.screen.getByText('Failed'));
  assert.equal(rtl.screen.queryByText('Success') === null, true);
  assert.equal(window.document.getElementById('mt-2')?.matches(':disabled'), false);
});

test('a 429 from the gateway stops the run instead of trying the rest', async () => {
  const gateway = stubGroupGateway(
    [
      { id: 'g1@g.us', name: 'Family' },
      { id: 'g2@g.us', name: 'Work' },
    ],
    429,
  );
  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  await rtl.screen.findByText('1, stopped after HTTP 429');
  assert.deepEqual(gateway.textSends, ['g1@g.us']);
  assert.ok(rtl.screen.getByText('Failed'));
});

test('a 409 (engine not ready) stops the run, since every group would fail alike', async () => {
  const gateway = stubGroupGateway(
    [
      { id: 'g1@g.us', name: 'Family' },
      { id: 'g2@g.us', name: 'Work' },
    ],
    409,
  );
  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  await rtl.screen.findByText('1, stopped after HTTP 409');
  assert.deepEqual(gateway.textSends, ['g1@g.us']);
});

test('a 400 (the session is not active) stops the run, since every group would fail alike', async () => {
  const gateway = stubGroupGateway(
    [
      { id: 'g1@g.us', name: 'Family' },
      { id: 'g2@g.us', name: 'Work' },
    ],
    400,
  );
  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  await rtl.screen.findByText('1, stopped after HTTP 400');
  assert.ok(rtl.screen.getByText(/is not active/, { selector: 'li' }));
  assert.deepEqual(gateway.textSends, ['g1@g.us']);
});

// The same 400 status, but about one chat: that group fails by itself and the others are still sent.
test('a 400 that blocks one group fails that group and the run goes on', async () => {
  const gateway = stubGroupGateway(
    [
      { id: 'g1@g.us', name: 'Family' },
      { id: 'g2@g.us', name: 'Work' },
    ],
    'vetoed',
  );
  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  // The run waits 3 seconds between groups, so the second send comes after that.
  await rtl.screen.findByText('1/2 sent', {}, { timeout: 8000 });
  assert.deepEqual(gateway.textSends, ['g1@g.us', 'g2@g.us']);
  assert.ok(rtl.screen.getByText(/blocked by plugin/, { selector: 'li' }));
  assert.equal(rtl.screen.queryByText(/stopped/) === null, true);
});

test('a gateway that does not answer stops the run, and the notice says so', async () => {
  const gateway = stubGroupGateway(
    [
      { id: 'g1@g.us', name: 'Family' },
      { id: 'g2@g.us', name: 'Work' },
    ],
    'unreachable',
  );
  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  await rtl.screen.findByText('1, stopped: the gateway did not answer');
  assert.match(
    document.querySelector('.group-failures li')?.textContent ?? '',
    /^Family: The backend server is unreach/,
  );
  assert.deepEqual(gateway.textSends, ['g1@g.us']);
});

// The page's own "no message id" failure has no HTTP status either, but the gateway did answer.
test('a send answered without a messageId field fails that group and the run goes on', async () => {
  const gateway = stubGroupGateway(
    [
      { id: 'g1@g.us', name: 'Family' },
      { id: 'g2@g.us', name: 'Work' },
    ],
    'unconfirmed',
  );
  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  // The run waits 3 seconds between groups, so the second send comes after that.
  await rtl.screen.findByText('1/2 sent', {}, { timeout: 8000 });
  assert.deepEqual(gateway.textSends, ['g1@g.us', 'g2@g.us']);
  assert.ok(rtl.screen.getByText(/Failed to send message/, { selector: 'li' }));
  assert.equal(rtl.screen.queryByText(/stopped/) === null, true);
});

test('an accepted group send with an empty message id counts as sent', async () => {
  const gateway = stubGroupGateway(
    [
      { id: 'g1@g.us', name: 'Family' },
      { id: 'g2@g.us', name: 'Work' },
    ],
    'empty-id',
  );
  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  await rtl.screen.findByText('2/2 sent', {}, { timeout: 8000 });
  assert.deepEqual(gateway.textSends, ['g1@g.us', 'g2@g.us']);
  assert.ok(rtl.screen.getByText('Success'));
  assert.equal(rtl.screen.queryByText('Failed'), null);
});

test('a 502 from a reverse proxy stops the run, since the gateway behind it is down', async () => {
  const gateway = stubGroupGateway(
    [
      { id: 'g1@g.us', name: 'Family' },
      { id: 'g2@g.us', name: 'Work' },
    ],
    502,
  );
  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  await rtl.screen.findByText('1, stopped after HTTP 502');
  assert.deepEqual(gateway.textSends, ['g1@g.us']);
});

// The list is read from a textarea that holds up to 2 MiB, so it is parsed when the list changes, not on every render.
test('the recipient list is parsed when it changes, not on every other keystroke', async () => {
  stubGroupGateway([]);
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const { container } = rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  await rtl.screen.findByRole('option', { name: /Main/ });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Bulk' }));

  // Count the phone normalization of the list: a textarea value read replaces other patterns in the same text.
  const list = '628111222333\n628222333444';
  const fullWidth = /[\uFF01-\uFF5E]/g;
  let normalizations = 0;
  const replace = RegExp.prototype[Symbol.replace];
  RegExp.prototype[Symbol.replace] = function (this: RegExp, text: string, replacement: unknown): string {
    if (text === list && this.source === fullWidth.source && this.flags === fullWidth.flags) normalizations++;
    return Reflect.apply(replace, this, [text, replacement]) as string;
  };
  try {
    type(container, '#mt-11', list);
    assert.ok(rtl.screen.getByText(/Recipients: 2$/));
    const afterList = normalizations;
    assert.ok(afterList >= 1, 'the list was not normalized');
    for (const text of ['a', 'ab', 'abc']) type(container, '#mt-12', text);
    assert.equal(normalizations, afterList);
  } finally {
    RegExp.prototype[Symbol.replace] = replace;
  }
});

test('an empty message or a media type with no file or URL keeps Send disabled', async () => {
  stubGroupGateway([
    { id: 'g1@g.us', name: 'Family' },
    { id: 'g2@g.us', name: 'Work' },
  ]);
  await renderGroupsAsWriter();
  await rtl.screen.findByRole('checkbox', { name: 'Work' });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Select all' }));

  const message = rtl.screen.getByPlaceholderText('Enter your message here...');
  rtl.fireEvent.change(message, { target: { value: '   ' } });
  assert.equal(sendMessageButton().disabled, true);
  rtl.fireEvent.change(message, { target: { value: 'hi' } });
  await rtl.waitFor(() => assert.equal(sendMessageButton().disabled, false));

  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Image' }));
  assert.equal(sendMessageButton().disabled, true);
});

test('a group media send holds a URL or caption the gateway would refuse, and sends the URL trimmed', async () => {
  const gateway = stubGroupGateway([{ id: 'g1@g.us', name: 'Family' }]);
  await renderGroupsAsWriter();
  rtl.fireEvent.click(await rtl.screen.findByRole('checkbox', { name: 'Family' }));
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Image' }));
  const mediaUrl = window.document.getElementById('mt-3')!;
  const caption = window.document.getElementById('mt-14')!;

  // Without a scheme the gateway reads the string as base64 and refuses it, once per group.
  rtl.fireEvent.change(mediaUrl, { target: { value: 'cdn.example.com/a.jpg' } });
  await rtl.screen.findByText('Use a full http:// or https:// address, like https://example.com/file.pdf.');
  assert.equal(sendMessageButton().disabled, true);

  rtl.fireEvent.change(mediaUrl, { target: { value: ' https://cdn.example.com/a.jpg' } });
  rtl.fireEvent.change(caption, { target: { value: 'x'.repeat(1025) } });
  assert.equal(sendMessageButton().disabled, true);
  rtl.fireEvent.change(caption, { target: { value: 'x'.repeat(1024) } });
  await rtl.waitFor(() => assert.equal(sendMessageButton().disabled, false));

  rtl.fireEvent.click(sendMessageButton());
  await rtl.waitFor(() => assert.equal(gateway.imageBodies.length, 1));
  assert.equal(gateway.imageBodies[0].url, 'https://cdn.example.com/a.jpg');
});

/** Render a group send to one group and switch to `type`. */
async function renderGroupSendOf(type: string): Promise<void> {
  stubGroupGateway([{ id: 'g1@g.us', name: 'Family' }]);
  await renderGroupsAsWriter();
  rtl.fireEvent.click(await rtl.screen.findByRole('checkbox', { name: 'Family' }));
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: type }));
}

function byId(id: string): HTMLElement {
  const element = window.document.getElementById(id);
  assert.ok(element, `expected #${id}`);
  return element;
}

function setValue(element: HTMLElement, value: string): void {
  rtl.fireEvent.change(element, { target: { value } });
}

/** Exactly `max` characters in `element` lets Send through; one more holds it and says why. */
async function assertLengthBound(element: HTMLElement, max: number, char = 'x'): Promise<void> {
  const reason = `Limited to ${max} characters (${max + 1} now).`;
  setValue(element, char.repeat(max));
  await rtl.waitFor(() => assert.equal(sendMessageButton().disabled, false));
  assert.equal(rtl.screen.queryByText(reason), null);
  setValue(element, char.repeat(max + 1));
  assert.equal(sendMessageButton().disabled, true);
  rtl.screen.getByText(reason);
  setValue(element, char.repeat(max));
}

test('a group text send holds a message over 4096 characters', async () => {
  await renderGroupSendOf('Text');
  await assertLengthBound(byId('mt-2'), 4096);
});

test('a group document send holds a filename over 255 characters', async () => {
  await renderGroupSendOf('Document');
  setValue(byId('mt-3'), 'https://cdn.example.com/a.pdf');
  await assertLengthBound(byId('mt-14'), 255);
});

test('a group location send holds a description or address over 1024 characters', async () => {
  await renderGroupSendOf('Location');
  setValue(byId('mt-4'), '-6.2');
  setValue(byId('mt-5'), '106.8');
  await assertLengthBound(byId('mt-15'), 1024);
  await assertLengthBound(byId('mt-16'), 1024);
});

test('a group contact send holds a name over 255 or a number over 30 characters', async () => {
  await renderGroupSendOf('Contact');
  setValue(byId('mt-6'), 'Ann');
  setValue(byId('mt-7'), '15550000000');
  await assertLengthBound(byId('mt-6'), 255);
  await assertLengthBound(byId('mt-7'), 30, '1');
});

test('a group poll send holds a question over 255 or an option over 100 characters', async () => {
  await renderGroupSendOf('Poll');
  setValue(rtl.screen.getByPlaceholderText('Option 1'), 'a');
  setValue(rtl.screen.getByPlaceholderText('Option 2'), 'b');
  await assertLengthBound(byId('mt-8'), 255);
  await assertLengthBound(rtl.screen.getByPlaceholderText('Option 1'), 100);
});

test('no single-send field truncates input by UTF-16 units', async () => {
  // A native maxlength counts a surrogate pair as two and cuts pasted text the gateway would accept;
  // Send alone holds an over-limit field, counting characters the way the gateway does.
  const capped = (element: HTMLElement): boolean => element.hasAttribute('maxlength');
  await renderGroupSendOf('Text');
  assert.equal(capped(byId('mt-2')), false);
  await assertLengthBound(byId('mt-2'), 4096, '\u{1F600}');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Image' }));
  assert.equal(capped(byId('mt-14')), false);
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Location' }));
  assert.equal(capped(byId('mt-15')), false);
  assert.equal(capped(byId('mt-16')), false);
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Contact' }));
  assert.equal(capped(byId('mt-6')), false);
  assert.equal(capped(byId('mt-7')), false);
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Poll' }));
  assert.equal(capped(byId('mt-8')), false);
  assert.equal(capped(rtl.screen.getByPlaceholderText('Option 1')), false);
});

test('the chosen session stays while it is away, and is replaced by what the selector shows once it is gone', async t => {
  // The query library was loaded before the DOM was there, so it takes this for a server and starts no interval.
  environmentManager.setIsServer(() => false);
  t.after(() => environmentManager.setIsServer(() => true));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const alpha = { id: 's1', name: 'Alpha', status: 'ready', phone: '15550000001' };
  const beta = { id: 's2', name: 'Beta', status: 'ready', phone: '15550000002' };
  let sessions = [alpha, beta];
  const reads: string[] = [];
  const sends: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL): Promise<Response> => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api', '');
    if (path.endsWith('/messages/send-text')) {
      sends.push(path);
      return Promise.resolve(jsonResponse({ messageId: `m${sends.length}`, timestamp: 1 }, 201));
    }
    reads.push(path);
    if (path === '/sessions') return Promise.resolve(jsonResponse(sessions));
    return Promise.resolve(jsonResponse(path.endsWith('/groups') ? [{ id: 'g1@g.us', name: 'Family' }] : []));
  }) as typeof fetch;
  const client = renderTesterAsWriter();
  await rtl.screen.findByRole('option', { name: 'Beta (15550000002)' });
  const select = byId('mt-1') as HTMLSelectElement;
  const wait = (ms: number) =>
    rtl.act(async () => {
      t.mock.timers.tick(ms);
      await new Promise(resolve => setTimeout(resolve, 5));
    });
  const sendToFamily = async () => {
    rtl.fireEvent.click(await rtl.screen.findByRole('checkbox', { name: 'Family' }));
    assert.equal(sendButton().disabled, false);
    rtl.fireEvent.click(sendButton());
    await rtl.screen.findByText(`m${sends.length}`);
    return sends.at(-1);
  };
  setValue(select, 's2');
  setValue(byId('mt-13'), '15550000009@c.us');
  setValue(byId('mt-2'), 'hi');
  assert.equal(sendButton().disabled, false);

  sessions = [alpha, { ...beta, status: 'disconnected' }];
  await readSessionsAgain(client);
  rtl.screen.getByRole('option', { name: 'Beta (15550000002) · Disconnected' });
  rtl.screen.getByText('The session is not connected');
  assert.deepEqual([select.value, sendButton().disabled], ['s2', true]);
  // Its groups are asked for once it is back.
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Group' }));
  rtl.screen.getByText('Failed to load data');

  sessions = [alpha, beta];
  await wait(5_000);
  assert.equal(rtl.screen.queryByText('The session is not connected') === null, true);
  assert.equal(await sendToFamily(), '/sessions/s2/messages/send-text');
  await wait(60_000);
  assert.deepEqual(reads, ['/sessions', '/sessions', '/sessions', '/sessions/s2/groups']);

  sessions = [alpha];
  await readSessionsAgain(client);
  assert.equal(select.value, 's1');
  assert.equal(await sendToFamily(), '/sessions/s1/messages/send-text');

  sessions = [{ ...alpha, status: 'disconnected' }];
  await readSessionsAgain(client);
  assert.deepEqual([select.value, sendButton().disabled], ['s1', true]);
  sessions = [];
  await readSessionsAgain(client);
  assert.deepEqual([select.value, sendButton().disabled], ['', true]);
  assert.equal(rtl.screen.queryByText('The session is not connected') === null, true);
});

test('a recipients file over the cap is refused without being read', async () => {
  const { container } = await pickRecipientsFile(maxBytes + 1);

  await rtl.screen.findByText('The recipients file is too large (max 2 MB)');
  assert.equal(textReads, 0);
  assert.equal((container.querySelector('#mt-11') as HTMLTextAreaElement).value, '');
});

test('a recipients file at the cap is read into the recipients box', async () => {
  const { container } = await pickRecipientsFile(maxBytes);

  const box = container.querySelector('#mt-11') as HTMLTextAreaElement;
  await rtl.waitFor(() => assert.equal(box.value.length, maxBytes));
  assert.equal(textReads, 1);
  assert.equal(
    rtl.screen.queryByText('The recipients file is too large (max 2 MB)') === null,
    true,
    'at-cap file refused',
  );
});

test('a bulk send with a picked image carries it in every item', async () => {
  const gateway = stubGateway();
  const container = await renderBulkAsWriter();
  type(container, '#mt-11', '15550000001\n15550000002');
  pickMedia(container, new window.File([new Uint8Array(32)], 'promo.png', { type: 'image/png' }));
  await rtl.screen.findByText('promo.png');
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));

  rtl.fireEvent.click(sendButton());

  await rtl.waitFor(() => assert.equal(gateway.bulkBodies.length, 1));
  const { messages } = gateway.bulkBodies[0];
  assert.deepEqual(
    messages.map(item => item.chatId),
    ['15550000001@c.us', '15550000002@c.us'],
  );
  for (const item of messages) {
    assert.equal(item.type, 'image');
    assert.equal(item.content.image?.mimetype, 'image/png');
    assert.ok(item.content.image?.base64, 'expected the file inline');
  }
});

test('a bulk text over 4096 characters with no attachment keeps Send disabled and says why', async () => {
  stubGateway();
  const container = await renderBulkAsWriter();
  type(container, '#mt-11', '15550000001');
  type(container, '#mt-12', 'x'.repeat(4096));
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
  type(container, '#mt-12', 'x'.repeat(4097));
  assert.equal(sendButton().disabled, true);
  rtl.screen.getByText('Limited to 4096 characters (4097 now).');
});

test('a bulk send that resolves after the page is left starts no progress polling', async () => {
  let release: (response: Response) => void = () => {};
  let bulkPosted = false;
  globalThis.fetch = ((input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/messages/send-bulk')) {
      bulkPosted = true;
      return new Promise<Response>(resolve => {
        release = resolve;
      });
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;
  const container = await renderBulkAsWriter();
  type(container, '#mt-11', '15550000001');
  rtl.fireEvent.change(rtl.screen.getByPlaceholderText('Enter your message here...'), { target: { value: 'hi' } });
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
  rtl.fireEvent.click(sendButton());
  await rtl.waitFor(() => assert.ok(bulkPosted));

  // Record the poller instead of waiting it out, and clear it so a regression fails instead of hanging.
  const pollers: ReturnType<typeof setInterval>[] = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((handler: () => void, ms?: number) => {
    const id = realSetInterval(handler, ms);
    if (ms === 2000) pollers.push(id);
    return id;
  }) as typeof setInterval;
  try {
    rtl.cleanup();
    release(jsonResponse({ batchId: 'b1', status: 'pending', totalMessages: 1 }, 202));
    await new Promise(resolve => setTimeout(resolve, 100));
  } finally {
    globalThis.setInterval = realSetInterval;
    pollers.forEach(clearInterval);
  }
  assert.equal(pollers.length, 0);
});

test('a progress poll that answers after Cancel does not undo the cancel', async () => {
  const progress = { total: 1, sent: 0, failed: 0, pending: 0, cancelled: 0 };
  let answerPoll: (response: Response) => void = () => {};
  globalThis.fetch = ((input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/messages/send-bulk')) {
      return Promise.resolve(jsonResponse({ batchId: 'b1', status: 'pending', totalMessages: 1 }, 202));
    }
    if (url.endsWith('/messages/batch/b1/cancel')) {
      return Promise.resolve(
        jsonResponse({ batchId: 'b1', status: 'cancelled', progress: { ...progress, cancelled: 1 }, results: [] }),
      );
    }
    if (url.endsWith('/messages/batch/b1')) {
      return new Promise<Response>(resolve => {
        answerPoll = resolve;
      });
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  // Run the progress poll by hand instead of waiting out its 2 s interval.
  const polls: Array<() => void> = [];
  const timers: ReturnType<typeof setInterval>[] = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((handler: () => void, ms?: number) => {
    const id = ms === 2000 ? realSetInterval(() => {}, 2 ** 30) : realSetInterval(handler, ms);
    if (ms === 2000) polls.push(handler);
    timers.push(id);
    return id;
  }) as typeof setInterval;
  try {
    const container = await renderBulkAsWriter();
    type(container, '#mt-11', '15550000001');
    rtl.fireEvent.change(rtl.screen.getByPlaceholderText('Enter your message here...'), { target: { value: 'hi' } });
    await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
    rtl.fireEvent.click(sendButton());
    const cancel = await rtl.screen.findByRole('button', { name: 'Cancel Batch' });
    const badge = () => container.querySelector('.batch-badge')?.textContent;

    polls[0]();
    rtl.fireEvent.click(cancel);
    await rtl.waitFor(() => assert.equal(badge(), 'Cancelled'));
    await rtl.act(async () => {
      answerPoll(
        jsonResponse({ batchId: 'b1', status: 'processing', progress: { ...progress, pending: 1 }, results: [] }),
      );
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    assert.equal(badge(), 'Cancelled', 'a poll that answered after the cancel put the batch back to processing');
  } finally {
    globalThis.setInterval = realSetInterval;
    timers.forEach(clearInterval);
  }
});

// Sends one bulk batch 'b1' with its 2 s progress poll run by hand: `poll()` runs one tick inside act
// (`tick()` runs it bare, for a poll left in flight), `stopped()` says whether the poll's timer was
// cleared, and the progress route answers `answer()`.
async function withManualBatchPoll(
  answer: () => Promise<Response>,
  body: (h: {
    container: HTMLElement;
    poll: () => Promise<void>;
    tick: () => Promise<void>;
    stopped: () => boolean;
    badge: () => string | null | undefined;
    error: () => string | null | undefined;
  }) => Promise<void>,
): Promise<void> {
  globalThis.fetch = ((input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/messages/send-bulk')) {
      return Promise.resolve(jsonResponse({ batchId: 'b1', status: 'pending', totalMessages: 1 }, 202));
    }
    if (url.endsWith('/messages/batch/b1/cancel')) {
      return Promise.resolve(
        jsonResponse({
          batchId: 'b1',
          status: 'cancelled',
          progress: { total: 1, sent: 0, failed: 0, pending: 0, cancelled: 1 },
          results: [],
        }),
      );
    }
    if (url.endsWith('/messages/batch/b1')) return answer();
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  const polls: Array<() => Promise<void>> = [];
  const pollTimers: ReturnType<typeof setInterval>[] = [];
  const cleared: unknown[] = [];
  const timers: ReturnType<typeof setInterval>[] = [];
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = ((handler: () => Promise<void>, ms?: number) => {
    const id = ms === 2000 ? realSetInterval(() => {}, 2 ** 30) : realSetInterval(handler, ms);
    if (ms === 2000) {
      polls.push(handler);
      pollTimers.push(id);
    }
    timers.push(id);
    return id;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    cleared.push(id);
    realClearInterval(id);
  }) as typeof clearInterval;
  try {
    const container = await renderBulkAsWriter();
    type(container, '#mt-11', '15550000001');
    rtl.fireEvent.change(rtl.screen.getByPlaceholderText('Enter your message here...'), { target: { value: 'hi' } });
    await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
    rtl.fireEvent.click(sendButton());
    await rtl.screen.findByRole('button', { name: 'Cancel Batch' });
    await body({
      container,
      poll: () =>
        rtl.act(async () => {
          await polls[0]();
        }),
      tick: () => polls[0](),
      stopped: () => cleared.includes(pollTimers[0]),
      badge: () => container.querySelector('.batch-badge')?.textContent,
      error: () => container.querySelector('.batch-error')?.textContent,
    });
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    timers.forEach(id => realClearInterval(id));
  }
}

for (const status of [404, 403]) {
  test(`a progress poll answered ${status} stops polling and shows the error`, async () => {
    const answer = () =>
      Promise.resolve(jsonResponse({ statusCode: status, message: `Batch 'b1' not found`, error: 'x' }, status));
    await withManualBatchPoll(answer, async ({ poll, stopped, badge, error }) => {
      await poll();
      assert.equal(error(), `Batch 'b1' not found`);
      assert.ok(stopped(), `a ${status} kept the progress poll running`);
      assert.equal(badge(), 'Pending', 'the last known status was dropped');
    });
  });
}

test('a progress poll answered 503 keeps polling', async () => {
  const progress = { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 };
  const answers = [
    () => Promise.resolve(new Response('bad gateway', { status: 503 })),
    () => Promise.resolve(jsonResponse({ batchId: 'b1', status: 'processing', progress, results: [] })),
  ];
  await withManualBatchPoll(
    () => answers.shift()!(),
    async ({ poll, stopped, badge, error }) => {
      await poll();
      assert.equal(error(), undefined);
      assert.ok(!stopped(), 'a transient 503 stopped the progress poll');
      await poll();
      assert.equal(badge(), 'Processing');
    },
  );
});

test('a 404 from a poll that answers after Cancel shows no error', async () => {
  let answerPoll: (response: Response) => void = () => {};
  const answer = () =>
    new Promise<Response>(resolve => {
      answerPoll = resolve;
    });
  await withManualBatchPoll(answer, async ({ tick, badge, error }) => {
    const pending = tick();
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Cancel Batch' }));
    await rtl.waitFor(() => assert.equal(badge(), 'Cancelled'));
    await rtl.act(async () => {
      answerPoll(jsonResponse({ statusCode: 404, message: `Batch 'b1' not found`, error: 'Not Found' }, 404));
      await pending;
    });
    assert.equal(error(), undefined, 'a poll the cancel had already stopped raised an error');
  });
});

test('an inline file too large for the recipient count keeps Send disabled', async () => {
  stubGateway();
  const container = await renderBulkAsWriter();
  const recipients = Array.from({ length: 100 }, (_, index) => String(15550000100 + index)).join('\n');
  type(container, '#mt-11', recipients);
  const size = inlineMediaBudgetBytes(100) + 3 * 1024;
  pickMedia(container, new window.File([new Uint8Array(size)], 'catalog.pdf', { type: 'application/pdf' }));

  await rtl.screen.findByText(/too large to send inline to 100 recipients/);
  assert.equal(sendButton().disabled, true);

  type(container, '#mt-11', '15550000100');
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
});

test('a media URL without http(s) keeps Send disabled', async () => {
  stubGateway();
  const container = await renderBulkAsWriter();
  type(container, '#mt-11', '15550000001');
  // With text present the form is otherwise valid, so only the URL guard can hold Send.
  type(container, '#mt-12', 'Price list attached');
  type(container, '#mt-3', 'https:/cdn.example.com/pricelist.pdf');

  await rtl.screen.findByText('Use a full http:// or https:// address, like https://example.com/file.pdf.');
  assert.equal(sendButton().disabled, true);

  type(container, '#mt-3', 'https://cdn.example.com/pricelist.pdf');
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
});

test('attaching a file holds the message to the caption limit', async () => {
  stubGateway();
  const container = await renderBulkAsWriter();
  type(container, '#mt-11', '15550000001');
  type(container, '#mt-12', 'x'.repeat(1025));
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));

  type(container, '#mt-3', 'https://cdn.example.com/logo.png');

  await rtl.screen.findByText(/limited to 1024 characters \(1025 now\)/);
  assert.equal(sendButton().disabled, true);
});

test('text next to an audio attachment keeps Send disabled, since audio carries no caption', async () => {
  stubGateway();
  const container = await renderBulkAsWriter();
  type(container, '#mt-11', '15550000001');
  type(container, '#mt-3', 'https://cdn.example.com/jingle.mp3');
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));

  type(container, '#mt-12', 'Listen to our new jingle');

  await rtl.screen.findByText(/Audio goes out without a caption/);
  assert.equal(sendButton().disabled, true);
});

test('a media file that cannot be read is reported and not attached', async () => {
  stubGateway();
  const readAsDataURL = globalThis.FileReader.prototype.readAsDataURL;
  globalThis.FileReader.prototype.readAsDataURL = function (this: FileReader): void {
    queueMicrotask(() => this.onerror?.(new window.ProgressEvent('error') as ProgressEvent<FileReader>));
  };
  try {
    const container = await renderBulkAsWriter();
    pickMedia(container, new window.File(['x'], 'broken.png', { type: 'image/png' }));

    await rtl.screen.findByText('File read failed');
    assert.equal(rtl.screen.queryByText('broken.png') === null, true);
  } finally {
    globalThis.FileReader.prototype.readAsDataURL = readAsDataURL;
  }
});

function renderTesterAsWriter(): QueryClient {
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  return client;
}

/** Read the session list again, with what the page makes of it on screen by the end. */
const readSessionsAgain = (client: QueryClient) =>
  rtl.act(async () => {
    await client.invalidateQueries({ queryKey: ['sessions'] });
    await new Promise(resolve => setTimeout(resolve, 5));
  });

test('a failed sessions read is reported, not shown as "no ready sessions"', async () => {
  globalThis.fetch = ((): Promise<Response> =>
    Promise.resolve(jsonResponse({ message: 'gateway restarting' }, 502))) as typeof fetch;
  renderTesterAsWriter();

  const alert = await rtl.screen.findByRole('alert');
  rtl.within(alert).getByText(/Failed to load data/);
  rtl.within(alert).getByText(/gateway restarting/);
  assert.equal(rtl.screen.queryByRole('option', { name: 'No ready sessions' }) === null, true);
});

test('a failed groups read is reported, not shown as "no groups found"', async () => {
  globalThis.fetch = ((input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/sessions/s1/groups')) return Promise.resolve(jsonResponse({ message: 'engine busy' }, 500));
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;
  renderTesterAsWriter();
  await rtl.screen.findByRole('option', { name: /Main/ });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Group' }));

  const alert = await rtl.screen.findByRole('alert');
  rtl.within(alert).getByText(/Failed to load data/);
  assert.equal(rtl.screen.queryByText('No groups found') === null, true);
});

test('a batch cancel answered after a newer batch was sent changes only its own batch', async () => {
  const progress = { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 };
  let answerCancel: (response: Response) => void = () => {};
  const sent: string[] = [];
  const cancelled: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/messages/send-bulk')) {
      const { batchId } = JSON.parse(String(init?.body)) as { batchId: string };
      sent.push(batchId);
      return Promise.resolve(jsonResponse({ batchId, status: 'pending', totalMessages: 1 }, 202));
    }
    if (url.endsWith('/cancel')) {
      cancelled.push(url.split('/').at(-2)!);
      return new Promise<Response>(resolve => {
        answerCancel = resolve;
      });
    }
    if (url.includes('/messages/batch/')) {
      return Promise.resolve(
        jsonResponse({ batchId: url.split('/').pop(), status: 'processing', progress, results: [] }),
      );
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;
  const container = await renderBulkAsWriter();
  type(container, '#mt-11', '15550000001');
  rtl.fireEvent.change(rtl.screen.getByPlaceholderText('Enter your message here...'), { target: { value: 'hi' } });
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
  rtl.fireEvent.click(sendButton());
  rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: 'Cancel Batch' }));
  await rtl.screen.findByRole('button', { name: 'Cancelling...' });

  type(container, '#mt-11', '15550000002');
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByRole('button', { name: 'Cancel Batch' });
  const badges = () =>
    Array.from(container.querySelectorAll('.batch-status-row .batch-badge'), badge => badge.textContent);
  assert.deepEqual(badges(), ['Pending', 'Pending']);

  await rtl.act(async () => {
    answerCancel(
      jsonResponse({ batchId: sent[0], status: 'cancelled', progress: { ...progress, pending: 0, cancelled: 1 } }),
    );
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  assert.deepEqual(badges(), ['Pending', 'Cancelled']);
  assert.deepEqual(cancelled, [sent[0]]);
});

for (const mode of ['text', 'forward'] as const) {
  for (const change of ['replace key', 'sign out', 'unmount', 'sign in again'] as const) {
    test(`a pending ${mode} lookup cannot dispatch after ${change}`, async () => {
      let release!: (response: Response) => void;
      const pending = new Promise<Response>(resolve => {
        release = resolve;
      });
      const writes: { key: string | null; body: unknown }[] = [];
      let lookups = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/sessions')) return jsonResponse([{ id: 's1', name: 'Main', status: 'ready' }]);
        if (url.includes('/contacts/check/')) {
          lookups++;
          if (mode === 'text' || lookups === 2) return pending;
          return jsonResponse({ number: '15550000001', exists: true, whatsappId: 'primary@lid' });
        }
        if (url.includes('/messages/')) {
          writes.push({ key: sessionStorage.getItem('openwa_api_key_id'), body: JSON.parse(String(init?.body)) });
          return jsonResponse({ messageId: 'sent', timestamp: 1 });
        }
        return jsonResponse([]);
      }) as typeof fetch;
      sessionStorage.setItem('openwa_api_key_id', 'original-key');
      sessionStorage.setItem('openwa_user_role', 'operator');
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1 } } });
      const tree = () =>
        createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester)));
      const view = rtl.render(tree());
      await rtl.screen.findByRole('option', { name: /Main/ });
      type(view.container, '#mt-13', '15550000001');
      if (mode === 'forward') {
        rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Forward' }));
        type(view.container, '#mt-9', '15550000002');
        type(view.container, '#mt-10', 'original-message');
      } else type(view.container, '#mt-2', 'hello');
      await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
      rtl.fireEvent.click(sendButton());
      await rtl.waitFor(() => assert.equal(lookups, mode === 'text' ? 1 : 2));
      if (change === 'replace key') sessionStorage.setItem('openwa_api_key_id', 'replacement-key');
      if (change === 'sign out') sessionStorage.removeItem('openwa_api_key_id');
      if (change === 'unmount' || change === 'sign in again') view.unmount();
      if (change === 'sign in again') {
        sessionStorage.removeItem('openwa_api_key_id');
        sessionStorage.setItem('openwa_api_key_id', 'original-key');
        client.clear();
        rtl.render(tree());
        await rtl.screen.findByRole('option', { name: /Main/ });
      }
      await rtl.act(async () => {
        release(jsonResponse({ number: '15550000002', exists: true, whatsappId: 'destination@lid' }));
        await new Promise(resolve => setImmediate(resolve));
      });
      assert.deepEqual(writes, [], 'the abandoned lookup issued a write');
      client.clear();
      sessionStorage.removeItem('openwa_api_key_id');
    });
  }
}

// The recipient and a forward target are resolved through the number check, which takes ASCII digits only.
for (const [script, zero] of [
  ['Arabic-Indic', 0x0660],
  ['full-width', 0xff10],
] as const) {
  test(`a recipient and a forward target typed in ${script} digits are looked up as ASCII digits`, async () => {
    const checked: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/sessions')) return jsonResponse([{ id: 's1', name: 'Main', status: 'ready' }]);
      if (path.includes('/contacts/check/')) {
        const number = path.split('/contacts/check/')[1];
        checked.push(number);
        return jsonResponse({ number, exists: true, whatsappId: `${number}@c.us` });
      }
      if (path.includes('/messages/')) return jsonResponse({ messageId: 'sent', timestamp: 1 });
      return jsonResponse([]);
    }) as typeof fetch;
    sessionStorage.setItem('openwa_api_key_id', 'original-key');
    sessionStorage.setItem('openwa_user_role', 'operator');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1 } } });
    const view = rtl.render(
      createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
    );
    try {
      await rtl.screen.findByRole('option', { name: /Main/ });
      const native = (ascii: string) => [...ascii].map(d => String.fromCharCode(zero + Number(d))).join('');
      type(view.container, '#mt-13', native('15550000001'));
      rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Forward' }));
      type(view.container, '#mt-9', native('15550000002'));
      type(view.container, '#mt-10', 'original-message');
      await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
      rtl.fireEvent.click(sendButton());
      await rtl.waitFor(() => assert.equal(checked.length, 2));
      assert.deepEqual(checked, ['15550000001', '15550000002']);
    } finally {
      client.clear();
      sessionStorage.removeItem('openwa_api_key_id');
    }
  });
}

// A space inside a number is formatting, so two numbers pasted with a space between them read as one run of digits.
// No phone number has more than 15, so such a run is refused before the number check rather than looked up or split.
for (const field of ['recipient', 'forward target'] as const) {
  test(`a ${field} longer than any phone number is refused without a lookup or a send`, async () => {
    const checked: string[] = [];
    const sent: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/sessions')) return jsonResponse([{ id: 's1', name: 'Main', status: 'ready' }]);
      if (path.includes('/contacts/check/')) {
        const number = path.split('/contacts/check/')[1];
        checked.push(number);
        return jsonResponse({ number, exists: true, whatsappId: `${number}@c.us` });
      }
      if (path.includes('/messages/')) {
        sent.push(path);
        return jsonResponse({ messageId: 'sent', timestamp: 1 });
      }
      return jsonResponse([]);
    }) as typeof fetch;
    sessionStorage.setItem('openwa_api_key_id', 'original-key');
    sessionStorage.setItem('openwa_user_role', 'operator');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1 } } });
    const view = rtl.render(
      createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
    );
    try {
      await rtl.screen.findByRole('option', { name: /Main/ });
      const joined = '628111222333 628222333444';
      // A formatted number of 13 digits is still one number.
      type(view.container, '#mt-13', field === 'recipient' ? joined : '+62 812 3456 7890');
      if (field === 'recipient') {
        type(view.container, '#mt-2', 'hello');
      } else {
        rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Forward' }));
        type(view.container, '#mt-9', joined);
        type(view.container, '#mt-10', 'original-message');
      }
      await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
      rtl.fireEvent.click(sendButton());
      // The refusal names its reason: the number was never looked up, so nothing is said about its registration.
      await rtl.screen.findByText('More than 15 digits is not one phone number. Enter one number.');
      assert.deepEqual(checked, field === 'recipient' ? [] : ['6281234567890'], 'the joined digits were looked up');
      assert.deepEqual(sent, [], 'a message was sent');
    } finally {
      client.clear();
      sessionStorage.removeItem('openwa_api_key_id');
    }
  });
}

// The number check and the send of one personal recipient, recorded, with every number answered as unregistered.
function stubPersonalSend(): { checked: string[]; writes: unknown[] } {
  const record = { checked: [] as string[], writes: [] as unknown[] };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith('/sessions')) return jsonResponse([{ id: 's1', name: 'Main', status: 'ready' }]);
    if (path.includes('/contacts/check')) {
      record.checked.push(path.split('/contacts/check')[1]);
      return jsonResponse({ number: '0', exists: false });
    }
    if (path.includes('/messages/')) {
      record.writes.push(JSON.parse(String(init?.body)));
      return jsonResponse({ messageId: 'sent', timestamp: 1 });
    }
    return jsonResponse([]);
  }) as typeof fetch;
  sessionStorage.setItem('openwa_api_key_id', 'original-key');
  sessionStorage.setItem('openwa_user_role', 'operator');
  return record;
}

function renderTesterForKey(): { container: HTMLElement; client: QueryClient } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1 } } });
  const view = rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  return { container: view.container, client };
}

// Read as a phone number, a pasted chat id lost its meaning: a lid's digits were looked up as a number nobody has,
// and a device suffix was glued onto the phone, making a different number that could belong to a stranger.
for (const chatId of ['185290012345678@lid', '628123456789:5@s.whatsapp.net']) {
  test(`a recipient written as a chat id (${chatId}) is sent to as it is, without a number lookup`, async () => {
    const { checked, writes } = stubPersonalSend();
    const { container, client } = renderTesterForKey();
    try {
      await rtl.screen.findByRole('option', { name: /Main/ });
      type(container, '#mt-13', ` ${chatId} `);
      type(container, '#mt-2', 'hello');
      rtl.fireEvent.click(sendButton());
      await rtl.waitFor(() => assert.ok(writes.length + checked.length > 0));
      assert.deepEqual(checked, [], 'the chat id was looked up as a phone number');
      assert.deepEqual(writes, [{ chatId, text: 'hello' }]);
    } finally {
      client.clear();
      sessionStorage.removeItem('openwa_api_key_id');
    }
  });
}

// No phone number starts with 0, so `00` in front of one is the international exit code. Kept, it made a registered
// number look unregistered, and a full-length number written with it read as more than one number.
for (const [typed, number] of [
  ['00376 612 345', '376612345'],
  ['00 49 151 2345 6789', '4915123456789'],
  ['00 123 456 789 012 345', '123456789012345'],
] as const) {
  test(`a recipient written as ${typed} is looked up without its 00 exit code`, async () => {
    const { checked } = stubPersonalSend();
    const { container, client } = renderTesterForKey();
    try {
      await rtl.screen.findByRole('option', { name: /Main/ });
      type(container, '#mt-13', typed);
      type(container, '#mt-2', 'hello');
      rtl.fireEvent.click(sendButton());
      await rtl.screen.findAllByText(/not registered|More than 15 digits/);
      assert.deepEqual(checked, [`/${number}`]);
    } finally {
      client.clear();
      sessionStorage.removeItem('openwa_api_key_id');
    }
  });
}

// With no digit and no @ there is no number to check: the lookup went out as GET .../contacts/check/, which the gateway
// routes to the contact read with the id "check", and the tester showed that answer instead of asking for a number.
// The 00 exit code is no digit of a number, so a field holding only that names nothing either, however it is spaced.
// A full-width @ (U+FF20) is no chat id: the send reads the text as typed and finds no number in it.
for (const typed of [' abc ', '00', '+00', '0 0', String.fromCharCode(0xff20)]) {
  for (const field of ['recipient', 'forward target'] as const) {
    test(`a ${field} written as ${JSON.stringify(typed)} names no number and holds Send`, async () => {
      const { checked } = stubPersonalSend();
      const { container, client } = renderTesterForKey();
      try {
        await rtl.screen.findByRole('option', { name: /Main/ });
        type(container, '#mt-13', field === 'recipient' ? typed : '15550000001');
        if (field === 'recipient') {
          type(container, '#mt-2', 'hello');
        } else {
          rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Forward' }));
          type(container, '#mt-9', typed);
          type(container, '#mt-10', 'original-message');
        }
        assert.equal(sendButton().disabled, true, 'Send was offered for a field with no number in it');
        rtl.fireEvent.click(sendButton());
        assert.deepEqual(checked, []);
      } finally {
        client.clear();
        sessionStorage.removeItem('openwa_api_key_id');
      }
    });
  }
}

// The recipient is only the default chat a forward is taken from. With From Chat ID filled it goes unused, yet Send
// still required it and its lookup ran first, so a stale or mistyped number refused the forward as "not registered".
test('a forward from a named chat neither needs nor looks up the personal recipient', async () => {
  const { checked, writes } = stubPersonalSend();
  const { container, client } = renderTesterForKey();
  try {
    await rtl.screen.findByRole('option', { name: /Main/ });
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Forward' }));
    type(container, '#mt-17', '120363000000000000@g.us');
    type(container, '#mt-9', '120363999999999999@g.us');
    type(container, '#mt-10', 'original-message');
    assert.equal(sendButton().disabled, false, 'Send waited for a recipient the forward does not use');
    type(container, '#mt-13', '123');
    rtl.fireEvent.click(sendButton());
    await rtl.waitFor(() => assert.ok(writes.length + checked.length > 0));
    assert.deepEqual(checked, [], 'the unused recipient was looked up');
    assert.deepEqual(writes, [
      { fromChatId: '120363000000000000@g.us', toChatId: '120363999999999999@g.us', messageId: 'original-message' },
    ]);
  } finally {
    client.clear();
    sessionStorage.removeItem('openwa_api_key_id');
  }
});

test('an unchanged actor sends to canonical personal and forward destinations', async () => {
  const writes: { path: string; key: string | null; body: unknown }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith('/sessions')) return jsonResponse([{ id: 's1', name: 'Main', status: 'ready' }]);
    if (path.includes('/contacts/check/'))
      return jsonResponse({
        number: '15550000001',
        exists: true,
        whatsappId: path.endsWith('2') ? 'destination@lid' : 'primary@lid',
      });
    if (path.includes('/messages/')) {
      writes.push({ path, key: sessionStorage.getItem('openwa_api_key_id'), body: JSON.parse(String(init?.body)) });
      return jsonResponse({ messageId: 'sent', timestamp: 1 });
    }
    return jsonResponse([]);
  }) as typeof fetch;
  sessionStorage.setItem('openwa_api_key_id', 'original-key');
  sessionStorage.setItem('openwa_user_role', 'operator');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1 } } });
  const view = rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  await rtl.screen.findByRole('option', { name: /Main/ });
  type(view.container, '#mt-13', '15550000001');
  type(view.container, '#mt-2', 'hello');
  rtl.fireEvent.click(sendButton());
  await rtl.waitFor(() => assert.equal(writes.length, 1));
  await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Forward' }));
  type(view.container, '#mt-9', '15550000002');
  type(view.container, '#mt-10', 'original-message');
  rtl.fireEvent.click(sendButton());
  await rtl.waitFor(() => assert.equal(writes.length, 2));
  assert.equal(writes[0].key, 'original-key');
  assert.deepEqual(writes[0].body, { chatId: 'primary@lid', text: 'hello' });
  assert.equal(writes[1].key, 'original-key');
  assert.deepEqual(writes[1].body, {
    fromChatId: 'primary@lid',
    toChatId: 'destination@lid',
    messageId: 'original-message',
  });
  client.clear();
  sessionStorage.removeItem('openwa_api_key_id');
});

test('replacing the key stops a sequential group send and releases the composer', async () => {
  sessionStorage.setItem('openwa_api_key_id', 'original-key');
  const gateway = stubGroupGateway([
    { id: 'g1@g.us', name: 'Family' },
    { id: 'g2@g.us', name: 'Work' },
  ]);
  await renderGroupsAsWriter();
  await sendTextToAllGroups();
  await rtl.waitFor(() => assert.equal(gateway.textSends.length, 1));
  sessionStorage.setItem('openwa_api_key_id', 'replacement-key');
  await rtl.waitFor(() => assert.equal(sendMessageButton().disabled, false), { timeout: 4000 });
  assert.deepEqual(gateway.textSends, ['g1@g.us']);
  assert.equal(field(window.document.body, '#mt-2').matches(':disabled'), false);
  assert.equal(rtl.screen.queryByText('Success'), null);
  sessionStorage.removeItem('openwa_api_key_id');
});

test('an old lookup cannot complete a new operation after signing in with the same key', async () => {
  const releases: ((response: Response) => void)[] = [];
  const writes: unknown[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/sessions')) return jsonResponse([{ id: 's1', name: 'Main', status: 'ready' }]);
    if (url.includes('/contacts/check/'))
      return new Promise<Response>(resolve => {
        releases.push(resolve);
      });
    if (url.endsWith('/messages/send-text')) {
      writes.push(JSON.parse(String(init?.body)));
      return jsonResponse({ messageId: 'new-operation', timestamp: 1 });
    }
    return jsonResponse([]);
  }) as typeof fetch;
  sessionStorage.setItem('openwa_api_key_id', 'same-key');
  sessionStorage.setItem('openwa_user_role', 'operator');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1 } } });
  const render = () =>
    rtl.render(
      createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
    );
  const start = async (view: ReturnType<typeof render>, content: string) => {
    await rtl.screen.findByRole('option', { name: /Main/ });
    type(view.container, '#mt-13', '15550000001');
    type(view.container, '#mt-2', content);
    rtl.fireEvent.click(sendButton());
  };
  const original = render();
  await start(original, 'old operation');
  await rtl.waitFor(() => assert.equal(releases.length, 1));
  original.unmount();
  client.clear();
  sessionStorage.removeItem('openwa_api_key_id');
  sessionStorage.setItem('openwa_api_key_id', 'same-key');
  const current = render();
  await start(current, 'new operation');
  await rtl.waitFor(() => assert.equal(releases.length, 2));
  const resolved = () => jsonResponse({ number: '15550000001', exists: true, whatsappId: 'canonical@lid' });
  await rtl.act(async () => {
    releases[0](resolved());
    await new Promise(resolve => setImmediate(resolve));
  });
  assert.deepEqual(writes, []);
  assert.equal(
    (current.container.querySelector('.send-btn') as HTMLButtonElement).disabled,
    true,
    'the old completion unlocked the new operation',
  );
  await rtl.act(async () => {
    releases[1](resolved());
    await new Promise(resolve => setImmediate(resolve));
  });
  assert.deepEqual(writes, [{ chatId: 'canonical@lid', text: 'new operation' }]);
  assert.ok(rtl.screen.getByText('new-operation'));
  client.clear();
  sessionStorage.removeItem('openwa_api_key_id');
});

// A phone number or chat id typed into a plain text field is laid out right to left in an Arabic or Hebrew
// page: "+62 812 3456 7890" reads "7890 3456 812 62+" and "15550001111@c.us" splits around the at sign. The
// dashboard forces left to right on tel inputs only, so a phone field is a tel input and the fields that
// take a chat id or a mixed list say dir="ltr" themselves.
test('phone fields are tel inputs and id fields are left to right', async () => {
  stubGateway();
  renderTesterAsWriter();
  await rtl.screen.findByRole('option', { name: /Main/ });
  const attr = (id: string, name: string): string | null => byId(id).getAttribute(name);

  assert.equal(attr('mt-13', 'type'), 'tel');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Contact' }));
  assert.equal(attr('mt-7', 'type'), 'tel');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Forward' }));
  for (const id of ['mt-17', 'mt-9', 'mt-10']) assert.equal(attr(id, 'dir'), 'ltr', id);
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Bulk' }));
  assert.equal(attr('mt-11', 'dir'), 'ltr');
});

test('a send that gets no answer in time says so in the words of the page', async () => {
  const { REQUEST_TIMEOUT_MESSAGE } = await import('../services/api.ts');
  globalThis.fetch = ((input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/messages/send-text')) {
      return Promise.reject(new DOMException(REQUEST_TIMEOUT_MESSAGE, 'TimeoutError'));
    }
    const sessions = [{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }];
    return Promise.resolve(jsonResponse(url.endsWith('/sessions') ? sessions : []));
  }) as typeof fetch;
  renderTesterAsWriter();
  await rtl.screen.findByRole('option', { name: /Main/ });
  rtl.fireEvent.change(byId('mt-13'), { target: { value: '15550000001@c.us' } });
  rtl.fireEvent.change(byId('mt-2'), { target: { value: 'order #7' } });
  rtl.fireEvent.click(sendButton());
  // Alone: the note beside it says what may have been done.
  await rtl.screen.findByText('The gateway did not answer in time.');
});

test('MessageTester reuses Idempotency-Key on failed retry, mints fresh keys after success or edit, and warns on 503/408', async () => {
  const sentKeys: Array<string | null> = [];
  let nextStatus = 503;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/messages/send-text')) {
      sentKeys.push(new Headers(init?.headers).get('Idempotency-Key'));
      if (nextStatus >= 400) {
        return Promise.resolve(
          jsonResponse({ message: nextStatus === 503 ? 'Service Unavailable' : 'Request Timeout' }, nextStatus),
        );
      }
      return Promise.resolve(jsonResponse({ messageId: `msg-${sentKeys.length}`, timestamp: 1 }));
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  renderTesterAsWriter();
  await rtl.screen.findByRole('option', { name: /Main/ });
  rtl.fireEvent.change(byId('mt-13'), { target: { value: '15550000001@c.us' } });
  rtl.fireEvent.change(byId('mt-2'), { target: { value: 'order #7' } });

  // 1. First send gets 503 -> shows uncertain-outcome alert and preserves Idempotency-Key.
  rtl.fireEvent.click(sendButton());
  const alert503 = await rtl.screen.findByRole('alert');
  assert.match(alert503.textContent ?? '', /outcome uncertain/i);
  assert.match(alert503.textContent ?? '', /check the chat before resending/i);
  assert.equal(sentKeys.length, 1);
  assert.ok(sentKeys[0], 'expected Idempotency-Key on first send');

  // 2. Retrying unchanged gets 408 -> reuses the same key and still shows uncertain-outcome alert.
  nextStatus = 408;
  rtl.fireEvent.click(sendButton());
  await rtl.waitFor(() => assert.equal(sentKeys.length, 2));
  assert.equal(sentKeys[1], sentKeys[0], 'retry after 503 must reuse Idempotency-Key');
  assert.match(rtl.screen.getByRole('alert').textContent ?? '', /outcome uncertain/i);

  // 3. Retrying unchanged succeeds -> reuses the same key, then clears it.
  nextStatus = 200;
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('msg-3');
  assert.equal(sentKeys[2], sentKeys[0], 'retry after 408 must reuse Idempotency-Key');

  // 4. Sending again after success mints a fresh key.
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('msg-4');
  assert.ok(sentKeys[3]);
  assert.notEqual(sentKeys[3], sentKeys[0], 'a new send after success must mint a fresh key');

  // 5. Failing then editing the draft mints a fresh key on the next send.
  nextStatus = 500;
  rtl.fireEvent.click(sendButton());
  await rtl.waitFor(() => assert.equal(sentKeys.length, 5));
  rtl.fireEvent.change(byId('mt-2'), { target: { value: 'order #8' } });
  nextStatus = 200;
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('msg-6');
  assert.ok(sentKeys[5]);
  assert.notEqual(sentKeys[5], sentKeys[4], 'editing the message after failure must mint a fresh key');
});

for (const target of ['person', 'group'] as const) {
  test(`a send to a ${target} waits for its session and keeps its Idempotency-Key, though another one is ready`, async () => {
    const keys: Array<string | null> = [];
    let status = 'ready';
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/sessions')) {
        return Promise.resolve(
          jsonResponse([
            { id: 's1', name: 'Main', status, phone: '15550000000' },
            { id: 's2', name: 'Shop', status: 'ready', phone: '15550000099' },
          ]),
        );
      }
      if (url.endsWith('/groups')) return Promise.resolve(jsonResponse([{ id: 'g1@g.us', name: 'Family' }]));
      if (url.endsWith('/sessions/s1/messages/send-text')) {
        keys.push(new Headers(init?.headers).get('Idempotency-Key'));
        return Promise.resolve(jsonResponse({ message: 'Service Unavailable' }, 503));
      }
      return Promise.resolve(jsonResponse([]));
    }) as typeof fetch;
    const client = renderTesterAsWriter();
    await rtl.screen.findByRole('option', { name: /Main/ });
    const send = async () => {
      assert.equal(sendButton().disabled, false);
      rtl.fireEvent.click(sendButton());
      await rtl.screen.findByText('Outcome Uncertain');
    };
    if (target === 'group') {
      rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Group' }));
      rtl.fireEvent.click(await rtl.screen.findByRole('checkbox', { name: 'Family' }));
    } else setValue(byId('mt-13'), '15550000001@c.us');
    setValue(byId('mt-2'), 'order #7');
    await send();

    for (const next of ['disconnected', 'ready']) {
      status = next;
      await readSessionsAgain(client);
      assert.equal(sendButton().disabled, next !== 'ready');
    }
    await send();
    assert.equal(keys.length, 2, 'the message went out from the other account');
    assert.ok(keys[0]);
    assert.equal(keys[1], keys[0], 'a fresh key would send the message again');
  });
}

/** Answer every send but the `landing`th with a 503, which leaves its outcome open, and list the keys they came with. */
function stubUnclearSends(landing?: number): Array<string | null> {
  const keys: Array<string | null> = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/sessions')) {
      return Promise.resolve(
        jsonResponse([
          { id: 's1', name: 'Main', status: 'ready', phone: '15550000000' },
          { id: 's2', name: 'Spare', status: 'ready', phone: '15550000008' },
        ]),
      );
    }
    if (url.endsWith('/groups')) {
      return Promise.resolve(
        jsonResponse([
          { id: 'g1@g.us', name: 'Family' },
          { id: 'g2@g.us', name: 'Work' },
        ]),
      );
    }
    const [, checked] = /\/contacts\/check\/(\d+)/.exec(url) ?? [];
    if (checked) return Promise.resolve(jsonResponse({ number: checked, exists: true, whatsappId: `${checked}@c.us` }));
    if (!url.includes('/messages/')) return Promise.resolve(jsonResponse([]));
    keys.push(new Headers(init?.headers).get('Idempotency-Key'));
    if (keys.length === landing) return Promise.resolve(jsonResponse({ messageId: 'm-1', timestamp: 1 }, 201));
    return Promise.resolve(jsonResponse({ message: 'Service Unavailable' }, 503));
  }) as typeof fetch;
  return keys;
}

const choose = (name: string) => rtl.fireEvent.click(rtl.screen.getByRole('button', { name }));

async function sendUnclear(keys: Array<string | null>): Promise<string> {
  const before = keys.length;
  assert.equal(sendButton().disabled, false);
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('Outcome Uncertain');
  assert.equal(keys.length, before + 1);
  const key = keys[before];
  assert.ok(key);
  return key;
}

const setId = (id: string, value: string) => () => setValue(byId(id), value);
const setOption = (index: number, value: string) => () =>
  setValue(rtl.screen.getByPlaceholderText(`Option ${index}`), value);
const LATITUDE_ELSEWHERE = ['Location', setId('mt-4', '9')] as const;
const TEXT_ELSEWHERE = ['Text', setId('mt-2', 'words')] as const;
type Edit = () => void;

// What fills the form of a type, what is typed under another one meanwhile, and the edits that make it another send.
const SENDS: Array<[type: string, filled: Edit[], elsewhere: readonly [type: string, edit: Edit], edits: Edit[]]> = [
  [
    'Text',
    [setId('mt-2', 'hi')],
    LATITUDE_ELSEWHERE,
    [
      setId('mt-2', 'ho'),
      setId('mt-13', '15550000009@c.us'),
      // The same digits, and somebody else.
      setId('mt-13', '15550000009@lid'),
      setId('mt-1', 's2'),
    ],
  ],
  [
    'Image',
    [setId('mt-3', 'https://example.com/a.jpg')],
    LATITUDE_ELSEWHERE,
    [setId('mt-3', 'https://example.com/b.jpg'), setId('mt-14', 'a caption'), () => choose('Video')],
  ],
  ['Audio', [setId('mt-3', 'https://example.com/a.mp3')], TEXT_ELSEWHERE, [setId('mt-3', 'https://example.com/b.mp3')]],
  [
    'Location',
    [setId('mt-4', '1'), setId('mt-5', '2')],
    TEXT_ELSEWHERE,
    [setId('mt-4', '3'), setId('mt-5', '4'), setId('mt-15', 'a place'), setId('mt-16', 'a street')],
  ],
  [
    'Contact',
    [setId('mt-6', 'Ann'), setId('mt-7', '15550000002')],
    ['Image', setId('mt-3', 'https://example.com/a.jpg')],
    [setId('mt-6', 'Ben'), setId('mt-7', '15550000003')],
  ],
  [
    'Poll',
    [setId('mt-8', 'When?'), setOption(1, 'today'), setOption(2, 'tomorrow')],
    LATITUDE_ELSEWHERE,
    [
      setId('mt-8', 'Where?'),
      setOption(2, 'never'),
      () => rtl.fireEvent.click(rtl.screen.getByRole('checkbox', { name: 'Allow multiple answers' })),
    ],
  ],
  [
    // From a chat of its own, so the recipient above it is not used.
    'Forward',
    [setId('mt-17', '15550000004@c.us'), setId('mt-9', '15550000005'), setId('mt-10', 'id-1')],
    ['Text', () => [setId('mt-2', 'words'), setId('mt-13', '15550000009@c.us')].forEach(edit => edit())],
    [setId('mt-17', '15550000006@c.us'), setId('mt-9', '15550000007@c.us'), setId('mt-10', 'id-2')],
  ],
];

for (const [name, filled, [other, edit], edits] of SENDS) {
  test(`an unclear ${name} send keeps its Idempotency-Key until something it sends is changed`, async () => {
    const keys = stubUnclearSends();
    renderTesterAsWriter();
    await rtl.screen.findByRole('option', { name: /Main/ });
    setValue(byId('mt-13'), '15550000001');
    choose(name);
    for (const fill of filled) fill();
    const first = await sendUnclear(keys);

    choose(other);
    edit();
    choose(name);
    // A URL and a number that are typed another way go out as they did.
    for (const [id, before, after] of [
      ['mt-3', ' ', ' '],
      ['mt-9', '+', ''],
      ['mt-13', '+', ''],
    ]) {
      const field = document.getElementById(id) as HTMLInputElement | null;
      if (field) setValue(field, `${before}${field.value}${after}`);
    }
    assert.equal(await sendUnclear(keys), first, 'a fresh key would send the same message again');

    for (const change of edits) {
      change();
      await sendUnclear(keys);
    }
    assert.equal(new Set(keys).size, 1 + edits.length, 'a key stands for one send, and is refused for another');
  });
}

test('an unclear forward from a named chat keeps its Idempotency-Key whatever the recipient is', async () => {
  const keys = stubUnclearSends();
  renderTesterAsWriter();
  await rtl.screen.findByRole('option', { name: /Main/ });
  choose('Group');
  const toggle = (group: string) => rtl.fireEvent.click(rtl.screen.getByRole('checkbox', { name: group }));
  await rtl.screen.findByRole('checkbox', { name: 'Family' });
  toggle('Family');
  choose('Forward');
  for (const fill of [setId('mt-17', '15550000004@c.us'), setId('mt-9', '15550000005@c.us'), setId('mt-10', 'id-1')]) {
    fill();
  }
  const first = await sendUnclear(keys);
  for (const [recipient, pick] of [
    ['no group', () => toggle('Family')],
    ['another group', () => toggle('Work')],
    ['no person', () => choose('Personal')],
  ] as const) {
    pick();
    assert.equal(await sendUnclear(keys), first, `with ${recipient} a fresh key would forward the message again`);
  }
});

/** Pick a picture whose name, size and first 24 bytes are always the same. */
async function pickClip(tail: string, type = 'image/png'): Promise<void> {
  if (rtl.screen.queryByText('clip.png') !== null) choose('Remove file');
  const clip = new window.File(['A'.repeat(24) + tail.repeat(40)], 'clip.png', { type });
  const picker = document.querySelector('input[type="file"][accept="image/*"]')!;
  rtl.fireEvent.change(picker, { target: { files: [clip] } });
  await rtl.screen.findByText('clip.png');
}

for (const target of ['a person', 'a group', 'two groups']) {
  test(`an unclear send of a file to ${target} keeps its Idempotency-Key until the content is another`, async () => {
    const keys = stubUnclearSends();
    renderTesterAsWriter();
    await rtl.screen.findByRole('option', { name: /Main/ });
    if (target === 'a person') setValue(byId('mt-13'), '15550000001@c.us');
    else {
      choose('Group');
      rtl.fireEvent.click(await rtl.screen.findByRole('checkbox', { name: 'Family' }));
      if (target === 'two groups') rtl.fireEvent.click(rtl.screen.getByRole('checkbox', { name: 'Work' }));
    }
    choose('Image');
    const sendClip = async (tail: string, type?: string) => {
      await pickClip(tail, type);
      return sendUnclear(keys);
    };
    const first = await sendClip('B');
    assert.equal(await sendClip('B'), first, 'a fresh key would send the same file again');
    const other = await sendClip('C');
    assert.notEqual(other, first, 'the gateway refuses a key for another file');
    assert.notEqual(await sendClip('C', 'image/jpeg'), other, 'nor does it take one for another type of file');
  });
}

test('a file sent to one group leaves the other the Idempotency-Key of its unclear send', async () => {
  const keys = stubUnclearSends(2);
  renderTesterAsWriter();
  await rtl.screen.findByRole('option', { name: /Main/ });
  choose('Group');
  const family = await rtl.screen.findByRole('checkbox', { name: 'Family' });
  const work = rtl.screen.getByRole('checkbox', { name: 'Work' });
  choose('Image');
  await pickClip('B');
  rtl.fireEvent.click(family);
  const first = await sendUnclear(keys);

  rtl.fireEvent.click(family);
  rtl.fireEvent.click(work);
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('m-1');

  rtl.fireEvent.click(work);
  rtl.fireEvent.click(family);
  assert.equal(await sendUnclear(keys), first, 'a fresh key would send the file to that group again');
});

for (const [status, code] of [
  [409, 'IDEMPOTENCY_OUTCOME_UNKNOWN'],
  [422, 'IDEMPOTENCY_KEY_REUSED'],
  [400, 'IDEMPOTENCY_KEY_INVALID'],
] as const) {
  test(`MessageTester mints a fresh Idempotency-Key after HTTP ${status} ${code}`, async () => {
    const sentKeys: Array<string | null> = [];
    let failFirst = true;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/sessions')) {
        return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
      }
      if (url.endsWith('/messages/send-text')) {
        sentKeys.push(new Headers(init?.headers).get('Idempotency-Key'));
        if (failFirst) {
          failFirst = false;
          return Promise.resolve(jsonResponse({ statusCode: status, code, message: 'key rejected' }, status));
        }
        return Promise.resolve(jsonResponse({ messageId: 'msg-fresh', timestamp: 1 }));
      }
      return Promise.resolve(jsonResponse([]));
    }) as typeof fetch;

    renderTesterAsWriter();
    await rtl.screen.findByRole('option', { name: /Main/ });
    rtl.fireEvent.change(byId('mt-13'), { target: { value: '15550000001@c.us' } });
    rtl.fireEvent.change(byId('mt-2'), { target: { value: 'order #9' } });

    rtl.fireEvent.click(sendButton());
    await rtl.waitFor(() => assert.equal(sentKeys.length, 1));
    await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
    assert.ok(sentKeys[0]);

    rtl.fireEvent.click(sendButton());
    await rtl.screen.findByText('msg-fresh');
    assert.equal(sentKeys.length, 2);
    assert.ok(sentKeys[1]);
    assert.notEqual(sentKeys[1], sentKeys[0], `retry after ${code} must mint a fresh Idempotency-Key`);
  });
}

test('multi-group partial failure with 503 warns of uncertain outcome and retries only the failed group with its saved key', async () => {
  const sends: Array<{ chatId: string; key: string | null }> = [];
  let failSecondGroup = true;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/sessions/s1/groups')) {
      return Promise.resolve(
        jsonResponse([
          { id: 'g1@g.us', name: 'Family' },
          { id: 'g2@g.us', name: 'Work' },
        ]),
      );
    }
    if (url.endsWith('/messages/send-text')) {
      const { chatId } = JSON.parse(String(init?.body)) as { chatId: string };
      sends.push({ chatId, key: new Headers(init?.headers).get('Idempotency-Key') });
      if (chatId === 'g2@g.us' && failSecondGroup) {
        failSecondGroup = false;
        return Promise.resolve(jsonResponse({ message: 'Service Unavailable' }, 503));
      }
      return Promise.resolve(jsonResponse({ messageId: `m-${sends.length}`, timestamp: 1 }, 201));
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  const alert = await rtl.screen.findByRole('alert', {}, { timeout: 8000 });
  assert.match(alert.textContent ?? '', /outcome uncertain/i);
  assert.ok(rtl.screen.getByText('Outcome Uncertain'));
  assert.ok(rtl.screen.getByText('1/2 sent'));
  assert.deepEqual(
    sends.map(s => s.chatId),
    ['g1@g.us', 'g2@g.us'],
  );
  assert.ok(sends[1].key, 'expected Idempotency-Key on failed group send');

  // Succeeded group is deselected while failed group stays checked.
  const familyCheckbox = rtl.screen.getByRole('checkbox', { name: 'Family' }) as HTMLInputElement;
  const workCheckbox = rtl.screen.getByRole('checkbox', { name: 'Work' }) as HTMLInputElement;
  assert.equal(familyCheckbox.checked, false);
  assert.equal(workCheckbox.checked, true);

  // Clicking Send retries ONLY g2 (now in single-group mode) with its exact saved Idempotency-Key.
  rtl.fireEvent.click(sendMessageButton());
  await rtl.screen.findByText('m-3');
  assert.deepEqual(
    sends.map(s => s.chatId),
    ['g1@g.us', 'g2@g.us', 'g2@g.us'],
    'retry must not duplicate-send to the already-succeeded group',
  );
  assert.equal(sends[2].key, sends[1].key, 'retry must reuse the failed group Idempotency-Key');
});

test('multi-group TimeoutError surfaces the uncertain-outcome warning and drops key on IDEMPOTENCY_OUTCOME_UNKNOWN', async () => {
  const sends: Array<{ chatId: string; key: string | null }> = [];
  let attempt = 0;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/sessions/s1/groups')) {
      return Promise.resolve(
        jsonResponse([
          { id: 'g1@g.us', name: 'Family' },
          { id: 'g2@g.us', name: 'Work' },
        ]),
      );
    }
    if (url.endsWith('/messages/send-text')) {
      const { chatId } = JSON.parse(String(init?.body)) as { chatId: string };
      sends.push({ chatId, key: new Headers(init?.headers).get('Idempotency-Key') });
      attempt += 1;
      if (attempt === 1) {
        return Promise.reject(new DOMException('The operation timed out', 'TimeoutError'));
      }
      if (attempt === 2) {
        return Promise.resolve(
          jsonResponse({ statusCode: 409, code: 'IDEMPOTENCY_OUTCOME_UNKNOWN', message: 'Outcome unknown' }, 409),
        );
      }
      return Promise.resolve(jsonResponse({ messageId: `m-${attempt}`, timestamp: 1 }, 201));
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  const alert = await rtl.screen.findByRole('alert', {}, { timeout: 8000 });
  assert.match(alert.textContent ?? '', /outcome uncertain/i);
  assert.ok(rtl.screen.getByText('Outcome Uncertain'));
  assert.deepEqual(
    sends.map(s => s.chatId),
    ['g1@g.us', 'g2@g.us'],
  );

  // Retrying reuses g1's key (TimeoutError is retriable) and mints a fresh key for g2 (IDEMPOTENCY_OUTCOME_UNKNOWN is not).
  rtl.fireEvent.click(sendMessageButton());
  await rtl.screen.findByText('2/2 sent', {}, { timeout: 8000 });
  assert.equal(sends.length, 4);
  assert.equal(sends[2].chatId, 'g1@g.us');
  assert.equal(sends[2].key, sends[0].key, 'g1 should reuse its TimeoutError key');
  assert.equal(sends[3].chatId, 'g2@g.us');
  assert.notEqual(sends[3].key, sends[1].key, 'g2 must mint a fresh key after IDEMPOTENCY_OUTCOME_UNKNOWN');
});

test('multi-group send continues to remaining groups when one group returns a per-key 409 idempotency conflict', async () => {
  const sends: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (url.endsWith('/sessions/s1/groups')) {
      return Promise.resolve(
        jsonResponse([
          { id: 'g1@g.us', name: 'Family' },
          { id: 'g2@g.us', name: 'Work' },
        ]),
      );
    }
    if (url.endsWith('/messages/send-text')) {
      const { chatId } = JSON.parse(String(init?.body)) as { chatId: string };
      sends.push(chatId);
      if (chatId === 'g1@g.us') {
        return Promise.resolve(
          jsonResponse({ statusCode: 409, code: 'IDEMPOTENCY_KEY_IN_PROGRESS', message: 'Key in progress' }, 409),
        );
      }
      return Promise.resolve(jsonResponse({ messageId: 'm-g2', timestamp: 1 }, 201));
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  await renderGroupsAsWriter();
  await sendTextToAllGroups();

  await rtl.screen.findByText('1/2 sent', {}, { timeout: 8000 });
  assert.deepEqual(sends, ['g1@g.us', 'g2@g.us'], 'per-key 409 conflict must not abort remaining groups');
});

test('MessageTester skips contact checkNumber when contacts:read is denied and hides Group option when groups:read is denied', async () => {
  const calls: Array<{ path: string; body?: unknown }> = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    calls.push({ path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    if (path === '/api/sessions') {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (path.endsWith('/messages/send-text') || path.endsWith('/messages/forward')) {
      return Promise.resolve(jsonResponse({ messageId: 'm-direct-1', timestamp: 1 }, 201));
    }
    return Promise.resolve(jsonResponse({ message: `unexpected ${path}` }, 403));
  }) as typeof fetch;

  window.sessionStorage.setItem('openwa_user_role', 'operator');
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['contacts:read', 'groups:read']));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const { container } = rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  await rtl.screen.findByRole('option', { name: /Main/ });

  // Group recipient option is hidden and /groups is never queried when groups:read is denied.
  assert.equal(rtl.screen.queryByRole('button', { name: 'Group' }), null);
  assert.equal(
    calls.some(c => c.path.includes('/groups')),
    false,
    'groups query must stay disabled when groups:read is denied',
  );

  // Personal text send formats digits directly as @c.us without calling contacts/check.
  type(container, '#mt-13', '+62 812-3456-789');
  type(container, '#mt-2', 'Hello without checkNumber');
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('m-direct-1');
  assert.equal(
    calls.some(c => c.path.includes('/contacts/check/')),
    false,
    'checkNumber must not be called when contacts:read is denied',
  );
  const textSend = calls.find(c => c.path === '/api/sessions/s1/messages/send-text');
  assert.deepEqual(textSend?.body, { chatId: '628123456789@c.us', text: 'Hello without checkNumber' });

  // Forward target phone also formats directly as @c.us without calling contacts/check.
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Forward' }));
  type(container, '#mt-17', '628111111111@c.us');
  type(container, '#mt-9', '+62 819-0000-111');
  type(container, '#mt-10', 'wamid.fwd-1');
  rtl.fireEvent.click(sendButton());
  await rtl.waitFor(() => assert.ok(calls.some(c => c.path === '/api/sessions/s1/messages/forward')));
  assert.equal(
    calls.some(c => c.path.includes('/contacts/check/')),
    false,
    'forward checkNumber must not be called when contacts:read is denied',
  );
  const forwardSend = calls.find(c => c.path === '/api/sessions/s1/messages/forward');
  assert.deepEqual(forwardSend?.body, {
    fromChatId: '628111111111@c.us',
    toChatId: '628190000111@c.us',
    messageId: 'wamid.fwd-1',
  });
});

test('MessageTester hides Forward and skips bulk batch polling while keeping Cancel when messages:read is denied', async t => {
  const calls: Array<{ method: string; path: string }> = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    calls.push({ method, path });
    if (path === '/api/sessions') {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (method === 'POST' && path === '/api/sessions/s1/messages/send-bulk') {
      return Promise.resolve(jsonResponse({ batchId: 'batch-no-read-1', status: 'pending', totalMessages: 2 }, 202));
    }
    if (method === 'POST' && path === '/api/sessions/s1/messages/batch/batch-no-read-1/cancel') {
      return Promise.resolve(jsonResponse({ batchId: 'batch-no-read-1', status: 'cancelled' }, 200));
    }
    return Promise.resolve(jsonResponse({ message: `unexpected ${method} ${path}` }, 403));
  }) as typeof fetch;

  window.sessionStorage.setItem('openwa_user_role', 'operator');
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['messages:read']));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const { container } = rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  await rtl.screen.findByRole('option', { name: /Main/ });

  // Forward mode must be hidden when messages:read is denied.
  assert.equal(rtl.screen.queryByRole('button', { name: 'Forward' }), null);

  // Bulk submit shows batchId, Cancel button, and progress-unavailable note without polling batch status.
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Bulk' }));
    type(container, '#mt-11', '+628123456789\n+628987654321');
    type(container, '#mt-12', 'Announcement');
    rtl.fireEvent.click(sendButton());

    await rtl.screen.findByText('batch-no-read-1');
    assert.ok(rtl.screen.getByText('Live progress polling requires the messages:read permission.'));
    const cancelBtn = rtl.screen.getByRole('button', { name: 'Cancel Batch' }) as HTMLButtonElement;
    assert.equal(cancelBtn.disabled, false);

    // Advancing past several polling intervals must not trigger GET /messages/batch/:id.
    rtl.act(() => t.mock.timers.tick(6_000));
    assert.equal(
      calls.some(c => c.method === 'GET' && c.path.includes('/messages/batch/')),
      false,
      'bulk batch status polling must not run when messages:read is denied',
    );

    // Cancel Batch only needs messages:send and still works.
    rtl.fireEvent.click(cancelBtn);
    await rtl.screen.findByText('Cancelled');
    assert.ok(
      calls.some(c => c.method === 'POST' && c.path === '/api/sessions/s1/messages/batch/batch-no-read-1/cancel'),
    );
  } finally {
    t.mock.timers.reset();
  }
});

test('MessageTester resets messageType from forward to text if messages:read becomes denied', async () => {
  const { RoleContext } = await import('../hooks/useRole.tsx');
  globalThis.fetch = ((input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/sessions')) {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const roleValue = (deniedPermissions: readonly string[]) => ({
    role: 'operator' as const,
    setRole: () => undefined,
    isAdmin: false,
    isOperator: true,
    isViewer: false,
    canWrite: true,
    engineType: 'baileys',
    setEngineType: () => undefined,
    scoped: false,
    setScoped: () => undefined,
    deniedPermissions,
  });

  const view = rtl.render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RoleContext.Provider, { value: roleValue([]) }, createElement(MessageTester)),
    ),
  );
  await rtl.screen.findByRole('option', { name: /Main/ });
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Forward' }));
  assert.ok(rtl.screen.getByLabelText('Message ID'));

  view.rerender(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RoleContext.Provider, { value: roleValue(['messages:read']) }, createElement(MessageTester)),
    ),
  );
  await rtl.waitFor(() => assert.equal(rtl.screen.queryByRole('button', { name: 'Forward' }), null));
  assert.equal(rtl.screen.queryByLabelText('Message ID'), null);
  assert.equal(rtl.screen.getByRole('button', { name: 'Text' }).getAttribute('aria-pressed'), 'true');
});

test('same-tick double-click on Send and Cancel Batch fires only one request each', async () => {
  let releaseBulk!: () => void;
  let releaseCancel!: () => void;
  const bulkGate = new Promise<void>(resolve => (releaseBulk = resolve));
  const cancelGate = new Promise<void>(resolve => (releaseCancel = resolve));
  let bulkCalls = 0;
  let cancelCalls = 0;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    if (path === '/api/sessions') return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready' }]));
    if (method === 'POST' && path === '/api/sessions/s1/messages/send-bulk') {
      bulkCalls += 1;
      return bulkGate.then(() => jsonResponse({ batchId: 'b-once', totalMessages: 2 }, 202));
    }
    if (method === 'POST' && path === '/api/sessions/s1/messages/batch/b-once/cancel') {
      cancelCalls += 1;
      return cancelGate.then(() =>
        jsonResponse({
          batchId: 'b-once',
          status: 'cancelled',
          progress: { total: 2, sent: 0, failed: 0, pending: 0, cancelled: 2 },
          results: [],
        }),
      );
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  window.sessionStorage.setItem('openwa_user_role', 'operator');
  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['messages:read']));
  window.sessionStorage.setItem('openwa_api_key_id', 'key-mt-double');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const { container } = rtl.render(
    createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
  );
  try {
    await rtl.screen.findByRole('option', { name: /Main/ });
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Bulk' }));
    type(container, '#mt-11', '+628123456789\n+628987654321');
    type(container, '#mt-12', 'Announcement');
    const sendBtn = sendButton();

    rtl.act(() => {
      rtl.fireEvent.click(sendBtn);
      rtl.fireEvent.click(sendBtn);
    });
    await rtl.waitFor(() => assert.equal(bulkCalls, 1));
    releaseBulk();
    await rtl.screen.findByText('b-once');
    assert.equal(bulkCalls, 1, 'same-tick double-click on Send fired duplicate bulk requests');

    const cancelBtn = rtl.screen.getByRole('button', { name: 'Cancel Batch' });
    rtl.act(() => {
      rtl.fireEvent.click(cancelBtn);
      rtl.fireEvent.click(cancelBtn);
    });
    await rtl.waitFor(() => assert.equal(cancelCalls, 1));
    releaseCancel();
    await rtl.screen.findByText('Cancelled');
    assert.equal(cancelCalls, 1, 'same-tick double-click on Cancel Batch fired duplicate cancel requests');
  } finally {
    client.clear();
    window.sessionStorage.removeItem('openwa_api_key_id');
  }
});

test('an unconfirmed bulk batch is resent under its batch ID and adopted when the gateway reports it already exists', async t => {
  const sentBodies: Array<{ batchId?: string; messages: BulkItem[] }> = [];
  const polledBatches: string[] = [];
  let attempt = 0;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    if (path === '/api/sessions') {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (method === 'POST' && path === '/api/sessions/s1/messages/send-bulk') {
      const body = JSON.parse(String(init?.body)) as { batchId?: string; messages: BulkItem[] };
      sentBodies.push(body);
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve(jsonResponse({ message: 'Gateway Timeout' }, 504));
      }
      if (attempt === 2) {
        return Promise.resolve(jsonResponse({ message: `Batch ID '${body.batchId}' already exists` }, 400));
      }
      return Promise.resolve(
        jsonResponse(
          { batchId: body.batchId ?? 'fallback', status: 'pending', totalMessages: body.messages.length },
          202,
        ),
      );
    }
    if (method === 'GET' && path.startsWith('/api/sessions/s1/messages/batch/')) {
      const id = path.split('/').pop()!;
      polledBatches.push(id);
      return Promise.resolve(
        jsonResponse({
          batchId: id,
          status: 'completed',
          progress: { total: 1, sent: 1, failed: 0, pending: 0, cancelled: 0 },
          results: [],
        }),
      );
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    const container = await renderBulkAsWriter();
    type(container, '#mt-11', '+628123456789');
    type(container, '#mt-12', 'Announcement');
    rtl.fireEvent.click(sendButton());

    await rtl.screen.findByText('Outcome Uncertain');
    assert.ok(rtl.screen.getByText('HTTP 504'));
    assert.equal(sentBodies.length, 1);
    const firstBatchId = sentBodies[0].batchId;
    assert.equal(typeof firstBatchId, 'string');
    assert.ok(firstBatchId && firstBatchId.length > 0, 'expected a client-generated batchId on send-bulk');

    // Resend unchanged: reuses the exact batchId and adopts the batch when 400 names it.
    rtl.fireEvent.click(sendButton());
    await rtl.screen.findByText('Success');
    assert.equal(sentBodies.length, 2);
    assert.equal(sentBodies[1].batchId, firstBatchId);
    assert.ok(rtl.screen.getByText(firstBatchId!));
    assert.ok(rtl.screen.getByText('Pending'));

    rtl.act(() => t.mock.timers.tick(2_000));
    await rtl.screen.findByText('Completed');
    assert.deepEqual(polledBatches, [firstBatchId]);

    // A subsequent send after adoption mints a fresh batchId.
    rtl.fireEvent.click(sendButton());
    await rtl.waitFor(() => assert.equal(sentBodies.length, 3));
    assert.ok(sentBodies[2].batchId);
    assert.notEqual(sentBodies[2].batchId, firstBatchId);
  } finally {
    t.mock.timers.reset();
  }
});

test('editing bulk recipients after an uncertain answer mints a new batch ID', async () => {
  const sentBodies: Array<{ batchId?: string }> = [];
  let attempt = 0;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    if (path === '/api/sessions') {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (path === '/api/sessions/s1/messages/send-bulk') {
      const body = JSON.parse(String(init?.body)) as { batchId?: string; messages: BulkItem[] };
      sentBodies.push(body);
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve(jsonResponse({ message: 'Gateway Timeout' }, 504));
      }
      return Promise.resolve(
        jsonResponse(
          { batchId: body.batchId ?? 'fallback', status: 'pending', totalMessages: body.messages.length },
          202,
        ),
      );
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['messages:read']));
  const container = await renderBulkAsWriter();
  type(container, '#mt-11', '+628123456789');
  type(container, '#mt-12', 'Announcement');
  rtl.fireEvent.click(sendButton());

  await rtl.screen.findByText('Outcome Uncertain');
  assert.equal(sentBodies.length, 1);
  assert.ok(sentBodies[0].batchId);

  type(container, '#mt-11', '+628123456789\n+628987654321');
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('Success');
  assert.equal(sentBodies.length, 2);
  assert.ok(sentBodies[1].batchId);
  assert.notEqual(sentBodies[1].batchId, sentBodies[0].batchId);
});

// The same size and the same first 24 bytes (32 base64 chars) each time.
type Picked = [tail: string, name: string, type: string];
const pickedFile = ([tail, name, type]: Picked) => new window.File(['A'.repeat(24) + tail.repeat(40)], name, { type });
const OTHER_FILES: Array<[other: string, first: Picked, second: Picked]> = [
  ['content', ['B', 'clip.png', 'image/png'], ['C', 'clip.png', 'image/png']],
  ['type', ['B', 'clip.png', 'image/png'], ['B', 'clip.png', 'image/jpeg']],
  ['name', ['B', 'offer.pdf', 'application/pdf'], ['B', 'price.pdf', 'application/pdf']],
];
for (const [other, first, second] of OTHER_FILES) {
  test(`picking a file with another ${other} after an uncertain bulk answer mints a new batch ID`, async () => {
    const sentBodies: Array<{ batchId?: string; messages: BulkItem[] }> = [];
    let attempt = 0;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = url.replace(/^https?:\/\/[^/]+/, '');
      if (path === '/api/sessions') {
        return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
      }
      if (path === '/api/sessions/s1/messages/send-bulk') {
        const body = JSON.parse(String(init?.body)) as { batchId?: string; messages: BulkItem[] };
        sentBodies.push(body);
        attempt += 1;
        if (attempt === 1) {
          return Promise.resolve(jsonResponse({ message: 'Gateway Timeout' }, 504));
        }
        return Promise.resolve(
          jsonResponse(
            { batchId: body.batchId ?? 'fallback', status: 'pending', totalMessages: body.messages.length },
            202,
          ),
        );
      }
      return Promise.resolve(jsonResponse([]));
    }) as typeof fetch;

    window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['messages:read']));
    const container = await renderBulkAsWriter();
    type(container, '#mt-11', '+628123456789');

    pickMedia(container, pickedFile(first));
    await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
    rtl.fireEvent.click(sendButton());

    await rtl.screen.findByText('Outcome Uncertain');
    assert.equal(sentBodies.length, 1);
    assert.ok(sentBodies[0].batchId);

    pickMedia(container, pickedFile(second));
    await rtl.act(() => new Promise(resolve => setTimeout(resolve, 50)));
    rtl.fireEvent.click(sendButton());

    await rtl.screen.findByText('Success');
    assert.equal(sentBodies.length, 2);
    assert.notDeepEqual(sentBodies[1].messages, sentBodies[0].messages, 'the second file did not replace the first');
    assert.ok(sentBodies[1].batchId);
    assert.notEqual(sentBodies[1].batchId, sentBodies[0].batchId);
  });
}

test('bulk batch ID handling covers 503 named drop, generic 503 reuse, 429 refusal, and 202 fresh ID', async () => {
  const sentBodies: Array<{ batchId?: string }> = [];
  let mode: '503-named' | '503-generic' | '429' | '202' = '503-named';

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    if (path === '/api/sessions') {
      return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready', phone: '15550000000' }]));
    }
    if (path === '/api/sessions/s1/messages/send-bulk') {
      const body = JSON.parse(String(init?.body)) as { batchId?: string; messages: BulkItem[] };
      sentBodies.push(body);
      if (mode === '503-named') {
        return Promise.resolve(
          jsonResponse(
            {
              message: `The server is shutting down; batch '${body.batchId}' was not sent. Retry it shortly under a new batch ID`,
            },
            503,
          ),
        );
      }
      if (mode === '503-generic') {
        return Promise.resolve(jsonResponse({ message: 'The server is shutting down; retry the batch shortly' }, 503));
      }
      if (mode === '429') {
        return Promise.resolve(jsonResponse({ message: 'Too many bulk batches in progress' }, 429));
      }
      return Promise.resolve(
        jsonResponse(
          { batchId: body.batchId ?? 'fallback', status: 'pending', totalMessages: body.messages.length },
          202,
        ),
      );
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;

  window.sessionStorage.setItem('openwa_denied_permissions', JSON.stringify(['messages:read']));
  const container = await renderBulkAsWriter();
  type(container, '#mt-11', '+628123456789');
  type(container, '#mt-12', 'Announcement');

  // 1. 503 naming the batchId drops it so the next press mints a new one.
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('Outcome Uncertain');
  assert.ok(sentBodies[0].batchId);

  // 2. Generic 503 gets a new batchId (because 503-named dropped the first) and retains it.
  mode = '503-generic';
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('Outcome Uncertain');
  assert.ok(sentBodies[1].batchId);
  assert.notEqual(sentBodies[1].batchId, sentBodies[0].batchId);

  // 3. Resend after generic 503 reuses batchId #2; 202 accepts and clears saved id.
  mode = '202';
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('Success');
  assert.equal(sentBodies[2].batchId, sentBodies[1].batchId);

  // 4. Another send after 202 mints a fresh batchId; 429 shows Failed.
  mode = '429';
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('Failed');
  assert.equal(rtl.screen.queryByText('Outcome Uncertain'), null);
  assert.ok(sentBodies[3].batchId);
  assert.notEqual(sentBodies[3].batchId, sentBodies[2].batchId);

  // 5. The 429 can answer the browser's own repeat of a request that was taken, so the resend keeps its batchId.
  mode = '202';
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('Success');
  assert.equal(sentBodies[4].batchId, sentBodies[3].batchId);

  // 6. A 429 on the retry of an unconfirmed batch says nothing about that batch, so its ID is kept.
  mode = '503-generic';
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('Outcome Uncertain');
  mode = '429';
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('Failed');
  mode = '202';
  rtl.fireEvent.click(sendButton());
  await rtl.screen.findByText('Success');
  assert.equal(sentBodies[6].batchId, sentBodies[5].batchId);
  assert.equal(sentBodies[7].batchId, sentBodies[5].batchId);
});

test('the Baileys message tester sends a copy card plus quick reply with the configured text', async () => {
  const previous = globalThis.fetch;
  const bodies: unknown[] = [];
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  window.sessionStorage.setItem('openwa_engine_type', 'baileys');
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/sessions')) return Promise.resolve(jsonResponse([{ id: 's1', name: 'Main', status: 'ready' }]));
    if (url.endsWith('/messages/send-interactive')) {
      bodies.push(JSON.parse(String(init?.body)));
      return Promise.resolve(jsonResponse({ messageId: 'fixture', timestamp: 1 }, 201));
    }
    return Promise.resolve(jsonResponse([]));
  }) as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  try {
    const { container } = rtl.render(
      createElement(QueryClientProvider, { client }, createElement(RoleProvider, null, createElement(MessageTester))),
    );
    await rtl.screen.findByRole('option', { name: /Main/ });
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Interactive' }));
    type(container, '#mt-13', '15550000009@c.us');
    type(container, '#mt-2', 'Code DEMO');
    rtl.fireEvent.change(container.querySelector('#interactive-kind-0')!, { target: { value: 'cta_copy' } });
    type(container, '#interactive-label-0', 'Copy');
    type(container, '#interactive-value-0', 'DEMO');
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: /Add option/i }));
    type(container, '#interactive-label-1', 'Not requested');
    type(container, '#interactive-value-1', 'not_requested');
    await rtl.waitFor(() => assert.equal(sendButton().disabled, false));
    rtl.fireEvent.click(sendButton());
    await rtl.waitFor(() =>
      assert.deepEqual(bodies, [
        {
          chatId: '15550000009@c.us',
          text: 'Code DEMO',
          buttons: [
            { type: 'cta_copy', text: 'Copy', code: 'DEMO' },
            { type: 'quick_reply', text: 'Not requested', id: 'not_requested' },
          ],
        },
      ]),
    );
  } finally {
    globalThis.fetch = previous;
    window.sessionStorage.removeItem('openwa_engine_type');
    client.clear();
  }
});
