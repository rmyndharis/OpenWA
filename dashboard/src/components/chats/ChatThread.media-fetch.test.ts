// A press on the button of a message whose file the message list left out: a picture, a video or a voice note shows in
// its bubble, a document is saved. When the media route answers 404, a key that may write has the gateway fetch the
// file from WhatsApp first (POST on the same path). A fetch that is refused says why in the bubble, and only one that
// can still succeed can be pressed again.
import '../../test-helpers/register-hooks.ts';
import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, createRef } from 'react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { Chat } from '../../services/api.ts';
import type { ChatMessageView } from '../../utils/chatMessages.ts';

type RTL = typeof import('@testing-library/react');

let rtl: RTL;
let ChatThread: typeof import('./ChatThread.tsx').default;
let RoleProvider: typeof import('../RoleProvider.tsx').RoleProvider;
let ToastProvider: typeof import('../Toast.tsx').ToastProvider;
let useChatMessageActions: typeof import('../../hooks/useChatMessageActions.ts').useChatMessageActions;
let messageCache: typeof import('../../hooks/useChatMessages.ts');

before(async () => {
  const { installJsdomGlobals } = await import('../../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  const { i18nReady } = await import('../../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../RoleProvider.tsx'));
  ({ ToastProvider } = await import('../Toast.tsx'));
  ({ useChatMessageActions } = await import('../../hooks/useChatMessageActions.ts'));
  messageCache = await import('../../hooks/useChatMessages.ts');
  ({ default: ChatThread } = await import('./ChatThread.tsx'));
});

const CHAT: Chat = {
  id: '15551234567@c.us',
  name: 'Alice',
  isGroup: false,
  kind: 'individual',
  unreadCount: 0,
  timestamp: 1_700_000_000,
  archived: false,
  pinned: false,
  muted: false,
};
const GROUP: Chat = { ...CHAT, id: '120363000000000000@g.us', name: 'Team', isGroup: true, kind: 'group' };
const pathIn = (chat: Chat) => `/api/sessions/s1/messages/${encodeURIComponent(chat.id)}/wamid.old/media`;
const PATH = pathIn(CHAT);

/** A message known from the chat history alone: the list has neither the type nor the name of its file. */
const fromHistory = (type: ChatMessageView['type']): ChatMessageView => ({
  id: 'wamid.old',
  waMessageId: 'wamid.old',
  chatId: CHAT.id,
  from: CHAT.id,
  to: 'me',
  body: '',
  type,
  direction: 'incoming',
  timestamp: 1_700_000_000,
  createdAt: new Date(1_700_000_000_000).toISOString(),
  metadata: { media: { mimetype: '', omitted: true } },
});

const json = (status: number, body: Record<string, unknown> = {}): Response =>
  new Response(JSON.stringify({ statusCode: status, message: 'refused', ...body }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const file = (): Response => new Response(new Blob(['x']), { status: 200 });
const NOT_STORED = () => json(404);

type Answer = () => Response | Promise<Response>;

let calls: string[];
let saved: string[];
/** What was brought into view, and how. */
let broughtIn: Array<{ el: Element; how: unknown }>;
/** Opens another chat in the page of renderThread, or closes the one that is open. */
let open: (chat: Chat | null) => void;
const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
const originals = { fetch: globalThis.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL };

/** Answer the requests one after the other; one past the last fails the test that made it. */
function serve(...answers: Answer[]): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${new URL(String(input), 'http://localhost').pathname}`);
    const answer = answers.shift();
    return answer ? Promise.resolve().then(answer) : Promise.reject(new TypeError('no more answers'));
  }) as typeof fetch;
}

beforeEach(() => {
  calls = [];
  saved = [];
  broughtIn = [];
  // jsdom has no layout, and so no scrollIntoView.
  Element.prototype.scrollIntoView = function (this: Element, how) {
    broughtIn.push({ el: this, how });
  };
  URL.createObjectURL = () => 'blob:file';
  URL.revokeObjectURL = () => {};
  Object.defineProperty(window.HTMLAnchorElement.prototype, 'click', {
    configurable: true,
    value(this: HTMLAnchorElement) {
      saved.push(this.download);
    },
  });
});

afterEach(() => {
  rtl.cleanup();
  queryClient.clear();
  globalThis.fetch = originals.fetch;
  URL.createObjectURL = originals.create;
  URL.revokeObjectURL = originals.revoke;
  delete (window.HTMLAnchorElement.prototype as { click?: unknown }).click;
  window.sessionStorage.removeItem('openwa_user_role');
  window.sessionStorage.removeItem('openwa_api_key_id');
});

const noop = () => {};
const containerRef = createRef<HTMLDivElement>();

/** The thread on its page, which has its messages in the cache and keeps what the presses came to. */
function Page({ chat }: { chat: Chat | null }) {
  const { data: messages } = useQuery({
    queryKey: messageCache.messagesQueryKey('s1', chat?.id ?? ''),
    enabled: false,
    select: messageCache.flattenMessagePages,
  });
  const { handleStoreMedia, mediaFetchOf, noteMediaFetch } = useChatMessageActions({
    selectedSessionId: 's1',
    activeChatId: chat?.id,
    selectedSessionPhone: null,
  });
  if (!chat || !messages) return null;
  return createElement(ChatThread, {
    sessionId: 's1',
    activeChat: chat,
    messages,
    loadingMessages: false,
    messagesError: false,
    messagesContainerRef: containerRef,
    hasMoreMessages: false,
    loadingOlderMessages: false,
    onLoadOlderMessages: noop,
    onMediaLoad: noop,
    measureMedia: noop,
    onOpenImage: noop,
    onReply: noop,
    onReact: noop,
    onDelete: noop,
    onClickButton: async () => {},
    onStoreMedia: handleStoreMedia,
    mediaFetchOf,
    onMediaFetch: noteMediaFetch,
  });
}

function renderThread(
  stored: ChatMessageView | ChatMessageView[],
  role: 'operator' | 'viewer' = 'operator',
): HTMLElement {
  window.sessionStorage.setItem('openwa_user_role', role);
  window.sessionStorage.setItem('openwa_api_key_id', 'key-a');
  const db = [stored].flat();
  for (const chat of [CHAT, GROUP]) {
    queryClient.setQueryData(messageCache.messagesQueryKey('s1', chat.id), {
      pages: [{ db, history: [], fetched: db.length }],
      pageParams: [0],
    });
  }
  const page = (chat: Chat | null) =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ToastProvider, null, createElement(RoleProvider, null, createElement(Page, { chat }))),
    );
  const { container, rerender } = rtl.render(page(CHAT));
  open = chat => rerender(page(chat));
  return container;
}

function reopen(container: HTMLElement): void {
  open(null);
  assert.ok(!container.querySelector('.room-messages'));
  open(CHAT);
}

const marker = (container: HTMLElement) => container.querySelector('button.message-media-omitted') as HTMLButtonElement;
/** Whether a press on it does nothing. It is not `disabled`, which would take the keyboard off it. */
const inert = (container: HTMLElement) => marker(container).getAttribute('aria-disabled') === 'true';
const waitFor = (check: () => void) => rtl.waitFor(check, { timeout: 10_000 });

for (const [type, shown] of [
  ['image', 'img.chat-image-media'],
  ['sticker', 'img.chat-image-media'],
  ['video', 'video.chat-video-media'],
  ['voice', 'audio.chat-audio-media'],
] as const) {
  test(`a file the gateway holds shows in its bubble, read once and not saved: ${type}`, async () => {
    for (const role of ['operator', 'viewer'] as const) {
      serve(file);
      const container = renderThread(fromHistory(type), role);
      rtl.fireEvent.click(marker(container));
      await waitFor(() => assert.ok(container.querySelector(shown), `it does not show for the ${role}`));
      assert.deepEqual(calls.splice(0), [`GET ${PATH}`]);
      assert.deepEqual(saved, []);
      rtl.cleanup();
    }
  });
}

test('a picture the gateway does not hold is fetched from WhatsApp and shown in its bubble', async () => {
  let stored!: (answer: Response) => void;
  serve(NOT_STORED, () => new Promise(resolve => (stored = resolve)), file);
  const container = renderThread(fromHistory('image'));
  rtl.fireEvent.click(marker(container));
  // A second click while the first one runs starts nothing, whichever of its requests is under way.
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.deepEqual(calls, [`GET ${PATH}`, `POST ${PATH}`]));
  assert.ok(inert(container), 'the bubble can be pressed while its file is fetched');
  assert.equal(marker(container).getAttribute('aria-busy'), 'true');
  assert.ok(marker(container).querySelector('.animate-spin'), 'the bubble shows no progress');
  assert.equal(marker(container).textContent, 'Loading...', 'the busy button has no name');
  assert.ok(marker(container).querySelector('.visually-hidden'), 'the word is drawn beside the spinner');
  rtl.fireEvent.click(marker(container));

  stored(json(200, { mimetype: 'image/jpeg', sizeBytes: 1, fetched: true }));
  const picture = await rtl.waitFor(
    () => {
      const found = container.querySelector('img.chat-image-media');
      assert.ok(found, 'the picture did not show in the thread');
      return found;
    },
    { timeout: 10_000 },
  );
  assert.equal(picture.getAttribute('src'), 'blob:file');
  assert.deepEqual(calls, [`GET ${PATH}`, `POST ${PATH}`, `GET ${PATH}`]);
  assert.deepEqual(saved, [], 'the picture was saved as a file instead');
});

test('a press brings the button wholly into view before the picture opens in its place, and only that press', async () => {
  let answer!: (blob: Response) => void;
  serve(() => new Promise(resolve => (answer = resolve)));
  const container = renderThread(fromHistory('image'));
  const button = marker(container);
  rtl.fireEvent.click(button);
  assert.ok(broughtIn[0]?.el === button, 'a button half above the edge has its picture open above the thread');
  assert.deepEqual(broughtIn[0].how, { block: 'nearest' });
  await waitFor(() => assert.ok(inert(container)));
  rtl.fireEvent.click(marker(container));
  answer(file());
  await waitFor(() => assert.ok(container.querySelector('img.chat-image-media')));
  assert.equal(broughtIn.length, 1, 'the reader is moved again');
});

test('a document is saved under the name the gateway answers, which its card shows from then on', async () => {
  serve(
    NOT_STORED,
    () => json(200, { mimetype: 'application/pdf', sizeBytes: 2_500_000, filename: 'invoice.pdf', fetched: true }),
    file,
    file,
  );
  const container = renderThread(fromHistory('document'));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.deepEqual(saved, ['invoice.pdf']));
  await waitFor(() => assert.equal(inert(container), false));
  assert.equal(container.querySelector('.chat-document-title')?.textContent, 'invoice.pdf');
  assert.equal(container.querySelector('.chat-document-meta')?.textContent, '2.4 MB • PDF');

  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.deepEqual(saved, ['invoice.pdf', 'invoice.pdf']));
  assert.deepEqual(calls, [`GET ${PATH}`, `POST ${PATH}`, `GET ${PATH}`, `GET ${PATH}`]);
});

test('a document without a name is saved under the id of its message, whose dot is no start of a file ending', async () => {
  serve(file);
  rtl.fireEvent.click(marker(renderThread(fromHistory('document'))));
  await waitFor(() => assert.deepEqual(saved, ['wamid_old']));
});

// Stored by a version that kept no marker for a file it did not store.
test('a row stored without a word on its file offers it too, and its card names it once it is fetched', async () => {
  serve(
    NOT_STORED,
    () => json(200, { mimetype: 'application/pdf', sizeBytes: 2_500_000, filename: 'invoice.pdf', fetched: true }),
    file,
  );
  const container = renderThread({ ...fromHistory('document'), metadata: undefined });
  assert.ok(marker(container), 'the message has no button');
  assert.ok(!container.querySelector('.message-text'), 'the message still says [Document]');
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.deepEqual(saved, ['invoice.pdf']));
  await waitFor(() => assert.equal(container.querySelector('.chat-document-title')?.textContent, 'invoice.pdf'));
  assert.equal(container.querySelector('.chat-document-meta')?.textContent, '2.4 MB • PDF');
});

test('a preview whose archived file is missing shows the picture once it is fetched again', async () => {
  serve(NOT_STORED, NOT_STORED, () => json(200, { mimetype: 'image/jpeg', fetched: true }), file);
  const container = renderThread({
    ...fromHistory('image'),
    mediaPath: 'chat-media/s1/old.jpg',
    metadata: { media: { mimetype: 'image/jpeg', omitted: true, archived: true } },
  });
  // The preview reads its file by itself, finds none and leaves the button.
  await waitFor(() => assert.ok(marker(container)));
  assert.deepEqual(calls, [`GET ${PATH}`]);
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.ok(container.querySelector('img.chat-image-media'), 'the picture did not show'));
  assert.deepEqual(calls.slice(1), [`GET ${PATH}`, `POST ${PATH}`, `GET ${PATH}`]);
  assert.deepEqual(saved, []);
});

test('a preview that could not read its file starts anew with the next press', async () => {
  serve(
    NOT_STORED,
    () => json(200, { mimetype: 'image/jpeg', fetched: true }),
    () => json(500),
    file,
  );
  const container = renderThread(fromHistory('image'));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => {
    assert.equal(calls.length, 3);
    assert.ok(marker(container), 'the preview that failed left no button');
  });
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.ok(container.querySelector('img.chat-image-media'), 'the picture did not show'));
  assert.deepEqual(calls.slice(3), [`GET ${PATH}`]);
  assert.deepEqual(saved, []);
});

// The cap on the media a thread holds left the file out of the view alone, so its cached row does not say so.
test('a photo sent by its address, older than the newest 100 files, shows with the first press', async () => {
  const photo = (id: string, data: string, timestamp: number): ChatMessageView => ({
    ...fromHistory('image'),
    id,
    waMessageId: id,
    timestamp,
    metadata: { media: { mimetype: 'image/jpeg', data } },
  });
  serve(NOT_STORED, () => json(200, { mimetype: 'image/jpeg', fetched: true }), file);
  const container = renderThread([
    photo('wamid.old', 'https://example.com/photo.jpg', 1_700_000_000),
    ...Array.from({ length: 100 }, (_, n) => photo(`wamid.${n}`, 'eA==', 1_700_000_001 + n)),
  ]);
  rtl.fireEvent.click(marker(container));
  const inBubble = '[data-wa-message-id="wamid.old"] img.chat-image-media';
  await waitFor(() => assert.ok(container.querySelector(inBubble), 'the press changed nothing'));
  assert.deepEqual(calls, [`GET ${PATH}`, `POST ${PATH}`, `GET ${PATH}`]);
});

test('a chat closed and opened again while a document is fetched is still fetching it, and saves it once', async () => {
  let stored!: (answer: Response) => void;
  serve(NOT_STORED, () => new Promise(resolve => (stored = resolve)), file);
  const container = renderThread(fromHistory('document'));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.equal(calls.length, 2));
  reopen(container);
  assert.ok(inert(container), 'the card can be pressed while its file is fetched');
  assert.equal(marker(container).getAttribute('aria-busy'), 'true');
  assert.equal(marker(container).querySelector('.chat-document-action')?.textContent, 'Loading...');
  rtl.fireEvent.click(marker(container));

  stored(json(200, { mimetype: 'application/pdf', filename: 'invoice.pdf', fetched: true }));
  await waitFor(() => assert.deepEqual(saved, ['invoice.pdf']));
  await waitFor(() => assert.equal(inert(container), false));
  assert.deepEqual(calls, [`GET ${PATH}`, `POST ${PATH}`, `GET ${PATH}`]);
});

test('a refusal still stands when the chat is closed and opened again', async () => {
  serve(NOT_STORED, () => json(404, { code: 'MEDIA_GONE' }));
  const container = renderThread(fromHistory('image'));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.ok(inert(container) && !marker(container).querySelector('.animate-spin')));
  reopen(container);
  assert.equal(marker(container).textContent, '📎 WhatsApp no longer has this file');
  assert.ok(inert(container));
});

// A message id on Baileys names neither the chat nor the author.
test('a picture shows the file of its own chat when another chat has a message with the same id', async () => {
  serve(file, file, file);
  const container = renderThread(fromHistory('image'));
  for (const chat of [CHAT, GROUP]) {
    open(chat);
    rtl.fireEvent.click(marker(container));
    await waitFor(() => assert.ok(container.querySelector('img.chat-image-media'), 'the picture did not show'));
  }
  open(CHAT);
  await waitFor(() => assert.deepEqual(calls, [`GET ${PATH}`, `GET ${pathIn(GROUP)}`, `GET ${PATH}`]));
});

const LATER = "Couldn't fetch the file. Tap to retry.";
const REFUSALS: Array<[name: string, answer: Answer, text: string, again: boolean]> = [
  ['a file WhatsApp deleted', () => json(404, { code: 'MEDIA_GONE' }), 'WhatsApp no longer has this file', false],
  [
    'a message the session does not have',
    () => json(404),
    "The session doesn't have this message, so its file can't be fetched",
    false,
  ],
  ['a file over the cap', () => json(413), "This file is over the gateway's size limit", false],
  [
    'a file a setting refuses',
    () => json(422, { code: 'REFUSED_BY_SETTING', setting: 'MESSAGE_RETENTION_DAYS' }),
    "A gateway setting doesn't allow this file: MESSAGE_RETENTION_DAYS",
    false,
  ],
  ['a message without a file', () => json(400, { code: 'NO_MEDIA' }), 'Media unavailable', false],
  ['a key that may not fetch it', () => json(403), 'Media unavailable', false],
  ['a gateway without the route', () => json(404, { message: `Cannot POST ${PATH}` }), 'Media unavailable', false],
  ['a session that is not started', () => json(400), LATER, true],
  ['a session that is not ready', () => json(409), LATER, true],
  ['a request over the rate limit', () => json(429), LATER, true],
  ['a download that failed', () => json(503), LATER, true],
  ['a proxy that gave up', () => new Response('<html></html>', { status: 504 }), LATER, true],
  ['a gateway that cannot be reached', () => Promise.reject(new TypeError('fetch failed')), LATER, true],
];

for (const [name, answer, text, again] of REFUSALS) {
  test(`${name}: the bubble says so and ${again ? 'can be pressed again' : 'offers no second try'}`, async () => {
    serve(NOT_STORED, answer);
    const container = renderThread(fromHistory('voice'));
    rtl.fireEvent.click(marker(container));
    await waitFor(() => assert.equal(marker(container).textContent, `📎 ${text}`));
    assert.equal(inert(container), !again);
    if (!again) rtl.fireEvent.click(marker(container));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(calls, [`GET ${PATH}`, `POST ${PATH}`]);
    assert.equal(marker(container).getAttribute('aria-live'), 'polite', 'the outcome is not announced');
  });
}

test('a document says in place of its size why its file cannot come, and draws no download mark', async () => {
  serve(NOT_STORED, () => json(404, { code: 'MEDIA_GONE' }));
  const container = renderThread(fromHistory('document'));
  assert.ok(marker(container).querySelector('.chat-document-action svg'));
  assert.equal(container.querySelector('.chat-document-title')?.textContent, 'Download document');
  rtl.fireEvent.click(marker(container));
  await waitFor(() =>
    assert.equal(container.querySelector('.chat-document-meta')?.textContent, 'WhatsApp no longer has this file'),
  );
  assert.ok(!marker(container).querySelector('.chat-document-action svg'), 'the card still draws a download mark');
  assert.equal(container.querySelector('.chat-document-title')?.textContent, 'Document');
  assert.ok(inert(container));
});

test('a document that was fetched and then could not be read can be pressed again', async () => {
  serve(NOT_STORED, () => json(200, { mimetype: 'application/pdf', filename: 'invoice.pdf' }), NOT_STORED, file);
  const container = renderThread(fromHistory('document'));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.equal(container.querySelector('.chat-document-meta')?.textContent, LATER));
  assert.equal(inert(container), false);
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.deepEqual(saved, ['invoice.pdf']));
  assert.deepEqual(calls.slice(2), [`GET ${PATH}`, `GET ${PATH}`]);
});

test('the keyboard stays on the button while the file is fetched, and on its message once the picture is there', async () => {
  let stored!: (answer: Response) => void;
  serve(NOT_STORED, () => new Promise(resolve => (stored = resolve)), file);
  const container = renderThread(fromHistory('image'));
  marker(container).focus();
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.equal(calls.length, 2));
  assert.equal(marker(container).disabled, false, 'a browser takes the focus off a disabled button');
  assert.ok(document.activeElement?.matches('button.message-media-omitted'));

  stored(json(200, { mimetype: 'image/jpeg', fetched: true }));
  await waitFor(() => assert.ok(container.querySelector('img.chat-image-media')));
  assert.ok(document.activeElement?.matches('[data-roving-message]'), 'the focus fell to the page');
});

// Unlike a fetch, it changes nothing in the messages.
test('the keyboard is on the message of a picture that the gateway held as well', async () => {
  serve(file);
  const container = renderThread(fromHistory('image'));
  marker(container).focus();
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.ok(container.querySelector('img.chat-image-media')));
  assert.ok(document.activeElement?.matches('[data-roving-message]'), 'the focus fell to the page');
});

test('a fetch that failed is asked for again by the next click', async () => {
  serve(
    NOT_STORED,
    () => json(503),
    NOT_STORED,
    () => json(200, { mimetype: 'image/jpeg', fetched: true }),
    file,
  );
  const container = renderThread(fromHistory('image'));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.equal(marker(container).textContent, `📎 ${LATER}`));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.ok(container.querySelector('img.chat-image-media')));
  assert.deepEqual(calls.slice(2), [`GET ${PATH}`, `POST ${PATH}`, `GET ${PATH}`]);
});

// The gateway may have stored the file although its answer never arrived.
test('a fetch whose answer was lost shows the picture with the next press', async () => {
  serve(NOT_STORED, () => json(504), file);
  const container = renderThread(fromHistory('image'));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.equal(marker(container).textContent, `📎 ${LATER}`));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.ok(container.querySelector('img.chat-image-media'), 'the picture did not show'));
  assert.deepEqual(calls.slice(2), [`GET ${PATH}`]);
  assert.deepEqual(saved, []);
});

test('a read-only key asks for no fetch and keeps its note', async () => {
  serve(NOT_STORED);
  const container = renderThread(fromHistory('image'), 'viewer');
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.equal(marker(container).textContent, '📎 Media unavailable'));
  assert.deepEqual(calls, [`GET ${PATH}`]);
  assert.equal(inert(container), false);
});

test('only a 404 has the file fetched from WhatsApp', async () => {
  serve(() => json(500));
  const container = renderThread(fromHistory('image'));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.equal(marker(container).textContent, `📎 ${LATER}`));
  assert.deepEqual(calls, [`GET ${PATH}`]);
});

test('no fetch is asked for under another key than the one that was clicked with', async () => {
  let answer!: (response: Response) => void;
  serve(
    () => new Promise(resolve => (answer = resolve)),
    () => json(200, { mimetype: 'image/jpeg', fetched: true }),
  );
  const container = renderThread(fromHistory('image'));
  rtl.fireEvent.click(marker(container));
  await waitFor(() => assert.ok(answer));
  window.sessionStorage.setItem('openwa_api_key_id', 'key-b');
  answer(NOT_STORED());
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(calls, [`GET ${PATH}`]);
});
