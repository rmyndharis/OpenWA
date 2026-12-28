// The canned replies button of the composer: it lists the session's templates with a search over them, and the one
// picked goes in at the caret of the draft.
import '../../test-helpers/register-hooks.ts';
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useState, type ReactNode } from 'react';
import type { Chat } from '../../services/api.ts';
import type { ChatMessageView } from '../../utils/chatMessages.ts';
import type { StagedAttachment } from './ChatComposer.tsx';

let rtl: typeof import('@testing-library/react');
let ChatComposer: (typeof import('./ChatComposer.tsx'))['default'];
let wrap: (children: ReactNode, access?: { canWrite?: boolean; deniedPermissions?: string[] }) => ReactNode;
let queryClient: import('@tanstack/react-query').QueryClient;

const chatOf = (id: string, name: string): Chat => ({
  id,
  name,
  isGroup: false,
  kind: 'individual',
  unreadCount: 0,
  timestamp: 0,
  archived: false,
  pinned: false,
  muted: false,
});
const ALICE = chatOf('alice@c.us', 'Alice');
const BOB = chatOf('bob@c.us', 'Bob');

const HOURS = { id: 'h', name: 'Opening hours', body: 'Open until 17:00.' };
const SHIPPED = { id: 's', name: 'Shipped', header: 'Good news', body: 'Order {{order}} has left, {{name}}.' };
const SHIPPED_TEXT = 'Good news\n\nOrder {{order}} has left, {{name}}.';

// What the gateway does with the template list: 'hang' never answers it.
let templatesMode: 'hang' | 'fail' = 'fail';
const sent: string[] = [];

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

before(async () => {
  const { installJsdomGlobals } = await import('../../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/templates')) {
      return templatesMode === 'hang' ? new Promise(() => {}) : Promise.resolve(json({ message: 'nope' }, 500));
    }
    sent.push((JSON.parse(String(init?.body)) as { text: string }).text);
    return Promise.resolve(json({ messageId: `sent-${sent.length}`, timestamp: 1_700_000_000 }));
  }) as typeof fetch;
  const { i18nReady } = await import('../../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  const { ToastProvider } = await import('../Toast.tsx');
  const { RoleContext } = await import('../../hooks/useRole.tsx');
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  wrap = (children, { canWrite = true, deniedPermissions = [] } = {}) =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        RoleContext.Provider,
        {
          value: {
            role: canWrite ? 'admin' : 'viewer',
            setRole: () => undefined,
            isAdmin: canWrite,
            isOperator: false,
            isViewer: !canWrite,
            canWrite,
            engineType: null,
            setEngineType: () => undefined,
            scoped: false,
            setScoped: () => undefined,
            deniedPermissions,
          },
        },
        createElement(ToastProvider, null, children),
      ),
    );
  ({ default: ChatComposer } = await import('./ChatComposer.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient.clear();
  sent.length = 0;
});

after(() => {
  rtl?.cleanup();
  queryClient?.clear();
});

function Harness({ chat = ALICE, draft = '' }: { chat?: Chat; draft?: string }) {
  const [messageInput, setMessageInput] = useState(draft);
  const [attachment, setAttachment] = useState<StagedAttachment | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(null);
  return createElement(ChatComposer, {
    selectedSessionId: 'sess-1',
    activeChat: chat,
    replyingTo,
    setReplyingTo,
    onMessageAppended: () => undefined,
    onSent: () => undefined,
    messageInput,
    setMessageInput,
    attachment,
    setAttachment,
    previewUrl,
    setPreviewUrl,
  });
}

/** The composer of a session that holds `templates`; with null the list is still to be asked for. */
function renderComposer(draft = '', templates: object[] | null = [HOURS, SHIPPED]) {
  if (templates) queryClient.setQueryData(['sessions', 'sess-1', 'templates'], templates);
  return rtl.render(wrap(createElement(Harness, { draft })));
}

const count = (selector: string): number => document.querySelectorAll(selector).length;
const field = (): HTMLTextAreaElement => document.querySelector('.message-text-input') as HTMLTextAreaElement;
const selected = (): string => field().value.slice(field().selectionStart, field().selectionEnd);
const named = (name: string | RegExp): HTMLElement => rtl.screen.getByRole('button', { name });
const toggle = (): HTMLElement => named('Canned replies');
const isOpen = (): boolean => toggle().getAttribute('aria-expanded') === 'true';
const search = (): HTMLInputElement => rtl.screen.getByRole('textbox', { name: 'Search' });
const listed = (): (string | null)[] =>
  Array.from(document.querySelectorAll('button.slash-template-item .slash-template-name'), row => row.textContent);
const status = (): string | null | undefined =>
  document.querySelector('.slash-template-picker [role="status"]')?.textContent;

/** What holds focus, by tag and accessible name: never two DOM nodes compared. */
function focused(): string {
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === document.body) return 'the page';
  return `${active.tagName.toLowerCase()} "${active.getAttribute('aria-label') ?? active.className}"`;
}
const FIELD = 'textarea "message-text-input"';

/** A press the way a browser makes it: the pointer goes down on the button, which takes focus, and then the click. */
function press(button: HTMLElement, pointerType: 'mouse' | 'touch' | 'key' = 'mouse'): void {
  if (pointerType === 'key') rtl.fireEvent.keyDown(button, { key: 'Enter' });
  else rtl.fireEvent.pointerDown(button, { pointerType });
  rtl.act(() => button.focus());
  rtl.fireEvent.click(button);
}

test('the button lists the templates of the session with their texts, and closes the list again', () => {
  renderComposer();
  assert.equal(isOpen(), false);
  assert.equal(count('.slash-template-picker'), 0);
  press(toggle());
  assert.equal(isOpen(), true, 'the open list is not announced as open');
  assert.deepEqual(listed(), ['Opening hours', 'Shipped']);
  assert.ok(named(/Order \{\{order\}\} has left/), 'a row does not show its text');
  assert.equal(status(), '');
  press(toggle());
  assert.equal(isOpen(), false);
  assert.equal(count('.slash-template-picker'), 0);
});

test('a search looks at the names and at the texts, and the next opening starts without it', () => {
  renderComposer();
  press(toggle());
  const look = (value: string) => rtl.fireEvent.change(search(), { target: { value } });
  look(' HOURS ');
  assert.deepEqual(listed(), ['Opening hours']);
  look('good news');
  assert.deepEqual(listed(), ['Shipped']);
  look('invoice');
  assert.deepEqual(listed(), []);
  assert.equal(status(), 'No template matches');
  press(toggle());
  press(toggle());
  assert.equal(search().value, '');
  assert.deepEqual(listed(), ['Opening hours', 'Shipped']);
});

test('a template picked into an empty field has its first placeholder selected, and is not sent', () => {
  renderComposer();
  press(toggle());
  press(named(/^Shipped/));
  assert.equal(field().value, SHIPPED_TEXT);
  assert.equal(selected(), '{{order}}');
  assert.equal(isOpen(), false);
  assert.equal(focused(), FIELD);
  assert.deepEqual(sent, []);
});

test('a template picked into a typed draft goes in at the caret, and the rest of the draft stays', () => {
  renderComposer('Hi Alice,  See you soon!');
  field().setSelectionRange(10, 10);
  press(toggle());
  press(named(/^Opening hours/));
  assert.equal(field().value, 'Hi Alice, Open until 17:00. See you soon!');
  assert.deepEqual([field().selectionStart, field().selectionEnd], [27, 27], 'the caret is not behind what went in');

  // What is selected is what the template takes the place of, and its placeholder is found where it now is.
  field().setSelectionRange(10, 27);
  press(toggle());
  press(named(/^Shipped/));
  assert.equal(field().value, `Hi Alice, ${SHIPPED_TEXT} See you soon!`);
  assert.equal(selected(), '{{order}}');
});

test('Enter right after a pick into a typed draft does not send its placeholders, and does once it is edited', async () => {
  renderComposer('Hi Alice, ');
  press(toggle());
  press(named(/^Shipped/));
  assert.equal(named('Send').hasAttribute('disabled'), true);
  rtl.fireEvent.keyDown(field(), { key: 'Enter' });
  const edited = field().value.replace('{{order}}', '1042');
  rtl.fireEvent.change(field(), { target: { value: edited } });
  rtl.fireEvent.keyDown(field(), { key: 'Enter' });
  await rtl.waitFor(() => assert.deepEqual(sent, [edited]));
});

test('a `/word` whose own list was dismissed goes out as typed, with a placeholder in it as well', async () => {
  renderComposer();
  rtl.act(() => field().focus());
  rtl.fireEvent.change(field(), { target: { value: '/{{name}}' } });
  rtl.fireEvent.keyDown(field(), { key: 'Escape' });
  rtl.fireEvent.keyDown(field(), { key: 'Enter' });
  await rtl.waitFor(() => assert.deepEqual(sent, ['/{{name}}']));
});

test('a `/word` draft makes way for the template picked, as it does in the list it opens itself', () => {
  renderComposer();
  rtl.act(() => field().focus());
  rtl.fireEvent.change(field(), { target: { value: '/ship' } });
  assert.equal(count('[role="listbox"]'), 1);
  press(toggle());
  press(named(/^Shipped/));
  assert.equal(field().value, SHIPPED_TEXT);
  assert.equal(selected(), '{{order}}');
});

test('a `/word` draft whose own list was dismissed makes way for the template picked too', () => {
  renderComposer();
  rtl.act(() => field().focus());
  rtl.fireEvent.change(field(), { target: { value: '/open' } });
  rtl.fireEvent.keyDown(field(), { key: 'Escape' });
  press(toggle());
  press(named(/^Opening hours/));
  assert.equal(field().value, 'Open until 17:00.');
});

test('a second template picked goes in behind the first, not over its placeholder', () => {
  renderComposer('Hi Alice, ');
  press(toggle());
  press(named(/^Shipped/));
  assert.equal(selected(), '{{order}}');
  press(toggle());
  press(named(/^Opening hours/));
  assert.equal(field().value, `Hi Alice, ${SHIPPED_TEXT}Open until 17:00.`);
  assert.equal(named('Send').hasAttribute('disabled'), true, 'the placeholder of the first can go out');

  // A placeholder the operator selected is what the next template takes the place of.
  const from = field().value.indexOf('{{name}}');
  field().setSelectionRange(from, from + '{{name}}'.length);
  press(toggle());
  press(named(/^Opening hours/));
  assert.equal(field().value, `Hi Alice, ${SHIPPED_TEXT.replace('{{name}}', 'Open until 17:00.')}Open until 17:00.`);
});

for (const [place, at, left] of [
  ['the search field', search, FIELD],
  ['a template', () => named(/^Shipped/), FIELD],
  ['the button', toggle, 'button "Canned replies"'],
] as const) {
  test(`Escape on ${place} closes the list and is kept from the conversation`, () => {
    renderComposer();
    press(toggle());
    rtl.act(() => at().focus());
    // An input method that is still composing has the key first.
    assert.equal(rtl.fireEvent.keyDown(at(), { key: 'Escape', keyCode: 229 }), true);
    assert.equal(isOpen(), true, 'an Escape the input method processed closed the list');
    assert.equal(rtl.fireEvent.keyDown(at(), { key: 'Escape' }), false, 'the page behind the list acts on the key');
    assert.equal(isOpen(), false);
    assert.equal(focused(), left);
  });
}

test('the list and its search do not follow into another chat', () => {
  const view = renderComposer();
  press(toggle());
  rtl.fireEvent.change(search(), { target: { value: 'hours' } });
  view.rerender(wrap(createElement(Harness, { chat: BOB })));
  assert.equal(isOpen(), false, 'the list stayed open over the next chat');
  press(toggle());
  assert.equal(search().value, '');
});

test('the list, the emoji panel and the `/name` list make way for each other', () => {
  renderComposer();
  press(named('Pick emoji'));
  press(toggle());
  assert.deepEqual([count('.chats-emoji-picker'), isOpen()], [0, true]);
  press(named('Pick emoji'));
  assert.deepEqual([count('.chats-emoji-picker'), isOpen()], [1, false]);
  press(toggle());
  rtl.act(() => field().focus());
  assert.equal(isOpen(), true, 'placing the caret closed the list');
  rtl.fireEvent.change(field(), { target: { value: '/' } });
  assert.deepEqual([count('[role="listbox"]'), count('.slash-template-picker'), isOpen()], [1, 1, false]);
});

test('the list says why it is empty', async () => {
  templatesMode = 'hang';
  renderComposer('', null);
  press(toggle());
  assert.equal(status(), 'Loading...');
  rtl.cleanup();
  queryClient.clear();

  templatesMode = 'fail';
  renderComposer('', null);
  press(toggle());
  await rtl.waitFor(() => assert.equal(status(), 'Templates could not be loaded'));
  assert.deepEqual(listed(), []);
  rtl.cleanup();

  renderComposer('', []);
  press(toggle());
  assert.equal(status(), 'No templates saved');
});

test('a pick and the close button put the focus in the field, except by a tap, which would raise a keyboard', () => {
  renderComposer();
  for (const target of [/^Opening hours/, 'Close the template list']) {
    for (const [pointerType, focus] of [
      ['mouse', FIELD],
      ['touch', 'the page'],
      ['key', FIELD],
    ] as const) {
      press(toggle());
      press(named(target), pointerType);
      assert.equal(isOpen(), false, `${String(target)} left the list open`);
      assert.equal(focused(), focus, `${String(target)} by ${pointerType}`);
    }
  }
});

test('a key that cannot send, or is blocked from templates:read, has no button', () => {
  for (const [access, buttons] of [
    [{}, 1],
    [{ canWrite: false }, 0],
    [{ deniedPermissions: ['templates:read'] }, 0],
  ] as const) {
    rtl.render(wrap(createElement(Harness), access as { canWrite?: boolean; deniedPermissions?: string[] }));
    assert.equal(rtl.screen.queryAllByRole('button', { name: 'Canned replies' }).length, buttons);
    rtl.cleanup();
  }
});
