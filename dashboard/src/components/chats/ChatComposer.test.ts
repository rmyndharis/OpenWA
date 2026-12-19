// A picked file is staged only once FileReader has read it. Sending text in that window must not throw the
// file away: the operator saw no banner, so nothing would tell them it was dropped.
import '../../test-helpers/register-hooks.ts';
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, createRef, useState, type ReactNode, type RefObject } from 'react';
import type { Chat } from '../../services/api.ts';
import type { ChatMessageView } from '../../utils/chatMessages.ts';
import type { ChatComposerHandle, StagedAttachment } from './ChatComposer.tsx';

let rtl: typeof import('@testing-library/react');
let ChatComposer: (typeof import('./ChatComposer.tsx'))['default'];
let wrap: (children: ReactNode) => ReactNode;
let queryClient: import('@tanstack/react-query').QueryClient;

// Reads held until the test finishes them, so a send can land while one is still in flight.
const heldReads: Array<() => void> = [];
class HeldFileReader {
  onload: ((event: { target: { result: string } }) => void) | null = null;
  readAsDataURL(): void {
    heldReads.push(() => this.onload?.({ target: { result: 'data:application/pdf;base64,JVBERi0=' } }));
  }
}

// Request paths the composer sent, in order.
const sentPaths: string[] = [];

const chat: Chat = {
  id: 'alice@c.us',
  name: 'Alice',
  isGroup: false,
  kind: 'individual',
  unreadCount: 0,
  timestamp: 0,
  archived: false,
  pinned: false,
  muted: false,
};

before(async () => {
  const { installJsdomGlobals } = await import('../../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  (globalThis as Record<string, unknown>).FileReader = HeldFileReader;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    // Composer also loads session templates for `/name` shortcuts; keep that off the send path log.
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    sentPaths.push(path);
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'sent-1' }), { headers: { 'Content-Type': 'application/json' } }),
    );
  }) as typeof fetch;
  const { i18nReady } = await import('../../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  const { ToastProvider } = await import('../Toast.tsx');
  const { RoleContext } = await import('../../hooks/useRole.tsx');
  // Short GC so the templates query from `/name` does not keep the suite alive past --test-timeout.
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  const role = {
    role: 'admin' as const,
    setRole: () => undefined,
    isAdmin: true,
    isOperator: false,
    isViewer: false,
    canWrite: true,
    engineType: null,
    setEngineType: () => undefined,
    scoped: false,
    setScoped: () => undefined,
  };
  wrap = children =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleContext.Provider, { value: role }, createElement(ToastProvider, null, children)),
    );
  ({ default: ChatComposer } = await import('./ChatComposer.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient.clear();
  heldReads.length = 0;
  sentPaths.length = 0;
});

after(() => {
  rtl.cleanup();
  queryClient.clear();
});

function Harness({ reply = null }: { reply?: ChatMessageView | null }) {
  const [messageInput, setMessageInput] = useState('');
  const [attachment, setAttachment] = useState<StagedAttachment | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(reply);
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

test('sending text while a picked file is still being read keeps the file', async () => {
  const { screen, fireEvent, act, waitFor } = rtl;
  const { container } = rtl.render(wrap(createElement(Harness)));

  fireEvent.change(screen.getByPlaceholderText('Type a message...'), { target: { value: 'see attached' } });
  const file = new window.File(['%PDF-1.4 stub'], 'contract.pdf', { type: 'application/pdf' });
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
  assert.equal(heldReads.length, 1);

  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => assert.equal((screen.getByPlaceholderText('Type a message...') as HTMLInputElement).value, ''));
  await act(async () => heldReads[0]());

  assert.equal(
    container.querySelector('.preview-filename')?.textContent,
    'contract.pdf',
    'the picked file was dropped',
  );
});

test('sending while a replacement pick is still being read sends neither file and stages the new one', async () => {
  const { screen, fireEvent, act, waitFor } = rtl;
  const { container } = rtl.render(wrap(createElement(Harness)));
  const fileInput = container.querySelector('input[type="file"]')!;

  const first = new window.File(['%PDF-1.4 old'], 'old.pdf', { type: 'application/pdf' });
  fireEvent.change(fileInput, { target: { files: [first] } });
  await act(async () => heldReads[0]());
  assert.equal(container.querySelector('.preview-filename')?.textContent, 'old.pdf');

  // The replacement is still being read when the operator sends: the file it replaces must not go out.
  const second = new window.File(['%PDF-1.4 new'], 'new.pdf', { type: 'application/pdf' });
  fireEvent.change(fileInput, { target: { files: [second] } });
  fireEvent.change(container.querySelector('.message-text-input')!, { target: { value: 'see attached' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => assert.equal(sentPaths.length, 1));
  assert.deepEqual(sentPaths, ['/api/sessions/sess-1/messages/send-text'], 'the replaced file was sent');
  await act(async () => heldReads[1]());

  assert.equal(
    container.querySelector('.preview-filename')?.textContent,
    'new.pdf',
    'the replacement pick was dropped',
  );
});

test('Enter sends the draft and Shift+Enter does not', async () => {
  const { screen, fireEvent, waitFor } = rtl;
  rtl.render(wrap(createElement(Harness)));
  const field = screen.getByPlaceholderText('Type a message...');
  fireEvent.change(field, { target: { value: 'hello' } });
  fireEvent.keyDown(field, { key: 'Enter', shiftKey: true });
  assert.equal(sentPaths.length, 0, 'Shift+Enter sent the draft');
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => assert.deepEqual(sentPaths, ['/api/sessions/sess-1/messages/send-text']));
});

test('the attachment and reply banners name the buttons that close them', async () => {
  const { screen, fireEvent, act } = rtl;
  const reply = {
    id: 'm1',
    waMessageId: 'wamid.1',
    chatId: chat.id,
    body: 'see you at noon',
    type: 'text',
    direction: 'incoming',
    status: 'read',
    timestamp: 1_700_000_000,
    createdAt: '2026-01-01T00:00:00.000Z',
  } as ChatMessageView;
  const { container } = rtl.render(wrap(createElement(Harness, { reply })));
  const file = new window.File(['%PDF-1.4 stub'], 'contract.pdf', { type: 'application/pdf' });
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
  await act(async () => heldReads[0]());

  fireEvent.click(screen.getByRole('button', { name: 'Remove file' }));
  assert.equal(container.querySelector('.attachment-preview-banner') === null, true, 'the file stayed staged');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  assert.equal(container.querySelector('.replying-preview-banner') === null, true, 'the reply stayed open');
});

test('uncontrolled draftsRef mode syncs across chat switches without flash and supports restoreDraftIfEmpty', async () => {
  const { screen, fireEvent, act } = rtl;
  const chat2: Chat = { ...chat, id: 'bob@c.us', name: 'Bob' };
  const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
  const composerHandleRef = createRef<ChatComposerHandle | null>();

  function UncontrolledHarness({ active, initialDraft }: { active: Chat; initialDraft?: string }) {
    const [attachment, setAttachment] = useState<StagedAttachment | null>(null);
    const [previewUrl, setPreviewUrl] = useState<string | null>(null);
    const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(null);
    return createElement(ChatComposer, {
      selectedSessionId: 'sess-1',
      activeChat: active,
      replyingTo,
      setReplyingTo,
      onMessageAppended: () => undefined,
      onSent: () => undefined,
      initialDraft,
      draftsRef,
      composerHandleRef,
      attachment,
      setAttachment,
      previewUrl,
      setPreviewUrl,
    });
  }

  const { rerender } = rtl.render(wrap(createElement(UncontrolledHarness, { active: chat, initialDraft: '' })));
  const field = () => screen.getByPlaceholderText('Type a message...') as HTMLTextAreaElement;

  fireEvent.change(field(), { target: { value: 'hello alice' } });
  assert.equal(draftsRef.current.get('sess-1\u0000alice@c.us'), 'hello alice');

  rerender(wrap(createElement(UncontrolledHarness, { active: chat2, initialDraft: '' })));
  assert.equal(field().value, '');

  // restoreDraftIfEmpty ignores mismatched thread and restores active empty thread.
  assert.ok(composerHandleRef.current);
  assert.equal(composerHandleRef.current.restoreDraftIfEmpty('sess-1\u0000alice@c.us', 'wrong'), false);
  act(() => {
    assert.equal(composerHandleRef.current?.restoreDraftIfEmpty('sess-1\u0000bob@c.us', 'restored bob'), true);
  });
  assert.equal(field().value, 'restored bob');
  assert.equal(draftsRef.current.get('sess-1\u0000bob@c.us'), 'restored bob');

  // Does not overwrite non-empty input.
  assert.equal(composerHandleRef.current.restoreDraftIfEmpty('sess-1\u0000bob@c.us', 'should not overwrite'), false);
  assert.equal(field().value, 'restored bob');

  rerender(wrap(createElement(UncontrolledHarness, { active: chat })));
  assert.equal(field().value, 'hello alice');
});

test('a refused dismissed slash send does not suppress the template picker if the user already typed a new draft', async () => {
  const { fireEvent, waitFor } = rtl;
  const fetchOriginal = globalThis.fetch;
  let rejectSend!: () => void;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(
        new Response(JSON.stringify([{ id: 't1', name: 'start', body: 'Welcome aboard!' }]), {
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    sentPaths.push(path);
    return new Promise<Response>(resolve => {
      rejectSend = () =>
        resolve(
          new Response(JSON.stringify({ message: 'refused' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
    });
  }) as typeof fetch;

  try {
    const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
    const composerHandleRef = createRef<ChatComposerHandle | null>();
    function SlashHarness() {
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
        onSendFailed: (sessionId, chatId, text) => {
          const key = `${sessionId}\u0000${chatId}`;
          composerHandleRef.current?.restoreDraftIfEmpty(key, text);
        },
        initialDraft: '',
        draftsRef,
        composerHandleRef,
        attachment,
        setAttachment,
        previewUrl,
        setPreviewUrl,
      });
    }

    const { container } = rtl.render(wrap(createElement(SlashHarness)));
    const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;
    const picker = () => container.querySelector('.slash-template-picker');

    field().focus();
    fireEvent.change(field(), { target: { value: '/start' } });
    await waitFor(() => assert.ok(picker(), 'template picker did not open for /start'));

    // Dismiss the picker for /start and send it as literal text.
    fireEvent.keyDown(field(), { key: 'Escape' });
    assert.equal(picker(), null);
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(sentPaths.length, 1));
    assert.equal(field().value, '');

    // Type a new draft while the dismissed /start send is still in flight, then fail the send.
    fireEvent.change(field(), { target: { value: 'typed while in flight' } });
    rejectSend();
    await waitFor(() => assert.ok(container.querySelector('.toast-error') || document.querySelector('.toast')));
    assert.equal(field().value, 'typed while in flight');

    // Pasting /start directly over the new draft must still open the template picker.
    fireEvent.change(field(), { target: { value: '/start' } });
    await waitFor(() => assert.ok(picker(), 'slashClosedFor was poisoned by the earlier refused send'));
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('ChatComposer reuses Idempotency-Key on retry after failure and mints fresh keys after edit or success', async () => {
  const { fireEvent, waitFor } = rtl;
  const fetchOriginal = globalThis.fetch;
  const sentKeys: Array<string | null> = [];
  let nextStatus = 500;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    sentKeys.push(new Headers(init?.headers).get('Idempotency-Key'));
    if (nextStatus >= 400) {
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'temporary failure' }), {
          status: nextStatus,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: `sent-${sentKeys.length}`, timestamp: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  try {
    const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
    const composerHandleRef = createRef<ChatComposerHandle | null>();
    function RetryHarness() {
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
        onSendFailed: (sessionId, chatId, text, idempotencyKey) => {
          composerHandleRef.current?.restoreDraftIfEmpty(`${sessionId}\u0000${chatId}`, text, idempotencyKey);
        },
        initialDraft: '',
        draftsRef,
        composerHandleRef,
        attachment,
        setAttachment,
        previewUrl,
        setPreviewUrl,
      });
    }

    const { container } = rtl.render(wrap(createElement(RetryHarness)));
    const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;

    // 1. First send fails with 500 -> draft restored with its key.
    fireEvent.change(field(), { target: { value: 'invoice #42' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(sentKeys.length, 1));
    await waitFor(() => assert.equal(field().value, 'invoice #42'));
    assert.ok(sentKeys[0], 'expected non-empty Idempotency-Key');

    // 2. Retrying the restored draft without editing reuses the exact same key and succeeds.
    nextStatus = 200;
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(sentKeys.length, 2));
    await waitFor(() => assert.equal(field().value, ''));
    assert.equal(sentKeys[1], sentKeys[0], 'retry of restored draft must reuse Idempotency-Key');

    // 3. Sending the exact same text again after success mints a fresh key.
    nextStatus = 500;
    fireEvent.change(field(), { target: { value: 'invoice #42' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(sentKeys.length, 3));
    await waitFor(() => assert.equal(field().value, 'invoice #42'));
    assert.ok(sentKeys[2]);
    assert.notEqual(sentKeys[2], sentKeys[0], 'a new message after success must mint a fresh key');

    // 4. Editing the restored draft invalidates the retry key and mints a fresh one.
    nextStatus = 200;
    fireEvent.change(field(), { target: { value: 'invoice #43' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(sentKeys.length, 4));
    assert.ok(sentKeys[3]);
    assert.notEqual(sentKeys[3], sentKeys[2], 'editing a restored draft must mint a fresh key');
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

for (const status of [503, 408] as const) {
  test(`ChatComposer displays an uncertain-outcome warning toast on HTTP ${status}`, async () => {
    const { fireEvent, waitFor } = rtl;
    const fetchOriginal = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
      if (path.includes('/templates')) {
        return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ message: status === 503 ? 'Service Unavailable' : 'Request Timeout' }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }) as typeof fetch;

    try {
      const { container } = rtl.render(wrap(createElement(Harness)));
      const field = container.querySelector('.message-text-input') as HTMLTextAreaElement;
      fireEvent.change(field, { target: { value: 'check delivery' } });
      fireEvent.keyDown(field, { key: 'Enter' });
      const toast = await waitFor(() => {
        const el = document.querySelector('.toast-warning[role="alert"]');
        assert.ok(el, 'expected warning alert toast');
        return el;
      });
      assert.match(toast.textContent ?? '', /outcome uncertain/i);
      assert.match(toast.textContent ?? '', /check the chat before resending/i);
    } finally {
      globalThis.fetch = fetchOriginal;
    }
  });
}

test('ChatComposer does not reuse a failed media+caption Idempotency-Key on a plain-text retry', async () => {
  const { fireEvent, waitFor } = rtl;
  const fetchOriginal = globalThis.fetch;
  const calls: Array<{ path: string; key: string | null }> = [];
  let failNext = true;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    calls.push({ path, key: new Headers(init?.headers).get('Idempotency-Key') });
    if (failNext) {
      failNext = false;
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'upload failed' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'sent-text-1', timestamp: 2 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  try {
    const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
    const composerHandleRef = createRef<ChatComposerHandle | null>();
    function MediaRetryHarness() {
      const [attachment, setAttachment] = useState<StagedAttachment | null>({
        file: new File(['img'], 'photo.png', { type: 'image/png' }),
        base64: 'iVBORw0KGgo=',
        mimetype: 'image/png',
        filename: 'photo.png',
      });
      const [previewUrl, setPreviewUrl] = useState<string | null>(null);
      const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(null);
      return createElement(ChatComposer, {
        selectedSessionId: 'sess-1',
        activeChat: chat,
        replyingTo,
        setReplyingTo,
        onMessageAppended: () => undefined,
        onSent: () => undefined,
        onSendFailed: (sessionId, chatId, text, idempotencyKey) => {
          composerHandleRef.current?.restoreDraftIfEmpty(`${sessionId}\u0000${chatId}`, text, idempotencyKey);
        },
        initialDraft: '',
        draftsRef,
        composerHandleRef,
        attachment,
        setAttachment,
        previewUrl,
        setPreviewUrl,
      });
    }

    const { container } = rtl.render(wrap(createElement(MediaRetryHarness)));
    const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;

    // 1. Send image + caption -> fails, attachment and caption text are restored.
    fireEvent.change(field(), { target: { value: 'photo caption' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(calls.length, 1));
    await waitFor(() => assert.equal(field().value, 'photo caption'));
    assert.equal(container.querySelector('.attachment-preview-banner') !== null, true);
    assert.ok(calls[0].path.endsWith('/messages/send-image'));
    assert.ok(calls[0].key);

    // 2. Remove the restored file, then press Enter on the restored caption -> sends plain text with a FRESH Idempotency-Key.
    fireEvent.click(rtl.screen.getByRole('button', { name: 'Remove file' }));
    assert.equal(container.querySelector('.attachment-preview-banner') === null, true);
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(calls.length, 2));
    assert.ok(calls[1].path.endsWith('/messages/send-text'));
    assert.ok(calls[1].key);
    assert.notEqual(
      calls[1].key,
      calls[0].key,
      'plain-text retry after removing a failed media attachment must not reuse the media Idempotency-Key',
    );
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('ChatComposer treats 409 IDEMPOTENCY_OUTCOME_UNKNOWN as an uncertain send outcome', async () => {
  const { fireEvent, waitFor } = rtl;
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          statusCode: 409,
          code: 'IDEMPOTENCY_OUTCOME_UNKNOWN',
          message: 'Previous attempt outcome is unknown',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ),
    );
  }) as typeof fetch;

  try {
    const { container } = rtl.render(wrap(createElement(Harness)));
    const field = container.querySelector('.message-text-input') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'retry unknown outcome' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    const toast = await waitFor(() => {
      const el = document.querySelector('.toast-warning[role="alert"]');
      assert.ok(el, 'expected warning alert toast on IDEMPOTENCY_OUTCOME_UNKNOWN');
      return el;
    });
    assert.match(toast.textContent ?? '', /outcome uncertain/i);
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

for (const [status, code] of [
  [409, 'IDEMPOTENCY_OUTCOME_UNKNOWN'],
  [422, 'IDEMPOTENCY_KEY_REUSED'],
  [400, 'IDEMPOTENCY_KEY_INVALID'],
] as const) {
  test(`ChatComposer mints a fresh Idempotency-Key after HTTP ${status} ${code}`, async () => {
    const { fireEvent, waitFor } = rtl;
    const fetchOriginal = globalThis.fetch;
    const sentKeys: Array<string | null> = [];
    let failFirst = true;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
      if (path.includes('/templates')) {
        return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
      }
      sentKeys.push(new Headers(init?.headers).get('Idempotency-Key'));
      if (failFirst) {
        failFirst = false;
        return Promise.resolve(
          new Response(JSON.stringify({ statusCode: status, code, message: 'key rejected' }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ messageId: 'sent-fresh', timestamp: 2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }) as typeof fetch;

    try {
      const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
      const composerHandleRef = createRef<ChatComposerHandle | null>();
      function NonRetriableHarness() {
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
          onSendFailed: (sessionId, chatId, text, idempotencyKey, quotedMessageId) => {
            composerHandleRef.current?.restoreDraftIfEmpty(
              `${sessionId}\u0000${chatId}`,
              text,
              idempotencyKey,
              quotedMessageId,
            );
          },
          initialDraft: '',
          draftsRef,
          composerHandleRef,
          attachment,
          setAttachment,
          previewUrl,
          setPreviewUrl,
        });
      }

      const { container } = rtl.render(wrap(createElement(NonRetriableHarness)));
      const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;

      fireEvent.change(field(), { target: { value: 'hello world' } });
      fireEvent.keyDown(field(), { key: 'Enter' });
      await waitFor(() => assert.equal(sentKeys.length, 1));
      await waitFor(() => assert.equal(field().value, 'hello world'));
      assert.ok(sentKeys[0]);

      fireEvent.keyDown(field(), { key: 'Enter' });
      await waitFor(() => assert.equal(sentKeys.length, 2));
      assert.ok(sentKeys[1]);
      assert.notEqual(sentKeys[1], sentKeys[0], `retry after ${code} must mint a fresh Idempotency-Key`);
    } finally {
      globalThis.fetch = fetchOriginal;
    }
  });
}

test('ChatComposer restores replyingTo when a reply fails and retries via messageApi.reply with the same Idempotency-Key', async () => {
  const { fireEvent, waitFor } = rtl;
  const fetchOriginal = globalThis.fetch;
  const requests: Array<{ path: string; key: string | null; body: unknown }> = [];
  let failFirst = true;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    requests.push({
      path,
      key: new Headers(init?.headers).get('Idempotency-Key'),
      body: JSON.parse(String(init?.body ?? '{}')),
    });
    if (failFirst) {
      failFirst = false;
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'temporary failure' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'reply-sent-1', timestamp: 3 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  try {
    const quoted: ChatMessageView = {
      id: 'm1',
      waMessageId: 'wamid.orig-1',
      chatId: chat.id,
      from: chat.id,
      to: 'me',
      body: 'original question',
      type: 'text',
      direction: 'incoming',
      status: 'read',
      timestamp: 1_700_000_000,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
    const composerHandleRef = createRef<ChatComposerHandle | null>();
    function ReplyRetryHarness() {
      const [attachment, setAttachment] = useState<StagedAttachment | null>(null);
      const [previewUrl, setPreviewUrl] = useState<string | null>(null);
      const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(quoted);
      return createElement(ChatComposer, {
        selectedSessionId: 'sess-1',
        activeChat: chat,
        replyingTo,
        setReplyingTo,
        onMessageAppended: () => undefined,
        onSent: () => undefined,
        onSendFailed: (sessionId, chatId, text, idempotencyKey, quotedMessageId) => {
          composerHandleRef.current?.restoreDraftIfEmpty(
            `${sessionId}\u0000${chatId}`,
            text,
            idempotencyKey,
            quotedMessageId,
          );
        },
        initialDraft: '',
        draftsRef,
        composerHandleRef,
        attachment,
        setAttachment,
        previewUrl,
        setPreviewUrl,
      });
    }

    const { container } = rtl.render(wrap(createElement(ReplyRetryHarness)));
    const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;

    fireEvent.change(field(), { target: { value: 'answer to question' } });
    fireEvent.keyDown(field(), { key: 'Enter' });

    await waitFor(() => assert.equal(requests.length, 1));
    await waitFor(() => assert.equal(field().value, 'answer to question'));
    await waitFor(() => assert.ok(container.querySelector('.replying-preview-banner')));
    assert.equal(container.querySelector('.replying-to-body')?.textContent, 'original question');
    assert.ok(requests[0].path.endsWith('/messages/reply'));
    assert.ok(requests[0].key);

    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(requests.length, 2));
    assert.ok(requests[1].path.endsWith('/messages/reply'), 'retry must invoke messageApi.reply');
    assert.equal(requests[1].key, requests[0].key, 'retry must preserve the reply Idempotency-Key');
    assert.deepEqual(requests[1].body, {
      chatId: chat.id,
      quotedMessageId: 'wamid.orig-1',
      text: 'answer to question',
    });
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('unmounting ChatComposer while a reply is in flight does not leak replyingTo back into parent state', async () => {
  const { fireEvent, waitFor, act } = rtl;
  const fetchOriginal = globalThis.fetch;
  let rejectSend!: () => void;

  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    return new Promise<Response>(resolve => {
      rejectSend = () =>
        resolve(
          new Response(JSON.stringify({ message: 'send failed' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
    });
  }) as typeof fetch;

  try {
    const quoted: ChatMessageView = {
      id: 'm-unmount',
      waMessageId: 'wamid.unmount-1',
      chatId: chat.id,
      from: chat.id,
      to: 'me',
      body: 'quoted before unmount',
      type: 'text',
      direction: 'incoming',
      status: 'read',
      timestamp: 1_700_000_000,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
    let latestReplyingTo: ChatMessageView | null = quoted;

    function ParentWrapper({ mounted }: { mounted: boolean }) {
      const [attachment, setAttachment] = useState<StagedAttachment | null>(null);
      const [previewUrl, setPreviewUrl] = useState<string | null>(null);
      const [replyingTo, setReplyingToState] = useState<ChatMessageView | null>(quoted);
      const setReplyingTo: typeof setReplyingToState = value => {
        setReplyingToState(prev => {
          const next = typeof value === 'function' ? value(prev) : value;
          latestReplyingTo = next;
          return next;
        });
      };
      if (!mounted) return null;
      return createElement(ChatComposer, {
        selectedSessionId: 'sess-1',
        activeChat: chat,
        replyingTo,
        setReplyingTo,
        onMessageAppended: () => undefined,
        onSent: () => undefined,
        initialDraft: '',
        draftsRef,
        attachment,
        setAttachment,
        previewUrl,
        setPreviewUrl,
      });
    }

    const { container, rerender } = rtl.render(wrap(createElement(ParentWrapper, { mounted: true })));
    const field = container.querySelector('.message-text-input') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'reply text' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => assert.equal(typeof rejectSend, 'function'));
    assert.equal(latestReplyingTo, null);

    // Unmount the composer (as happens when closing a chat room or switching sessions) before the send fails.
    rerender(wrap(createElement(ParentWrapper, { mounted: false })));
    await act(async () => {
      rejectSend();
      await Promise.resolve();
    });
    assert.equal(latestReplyingTo, null, 'unmounted composer must not restore replyingTo into parent state');
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('a failed attachment reply restores both the attachment and replyingTo and resends under the same Idempotency-Key', async () => {
  const { fireEvent, waitFor, act } = rtl;
  const fetchOriginal = globalThis.fetch;
  const requests: Array<{ path: string; key: string | null; body: Record<string, unknown> }> = [];
  let failFirst = true;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    requests.push({
      path,
      key: new Headers(init?.headers).get('Idempotency-Key'),
      body: JSON.parse(String(init?.body ?? '{}')),
    });
    if (failFirst) {
      failFirst = false;
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'media send failed' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'doc-reply-1', timestamp: 4 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  try {
    const quoted: ChatMessageView = {
      id: 'm-att-reply',
      waMessageId: 'wamid.att-reply-1',
      chatId: chat.id,
      from: chat.id,
      to: 'me',
      body: 'please send the pdf',
      type: 'text',
      direction: 'incoming',
      status: 'read',
      timestamp: 1_700_000_000,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
    const composerHandleRef = createRef<ChatComposerHandle | null>();

    function AttachmentReplyHarness() {
      const [attachment, setAttachment] = useState<StagedAttachment | null>(null);
      const [previewUrl, setPreviewUrl] = useState<string | null>(null);
      const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(quoted);
      return createElement(ChatComposer, {
        selectedSessionId: 'sess-1',
        activeChat: chat,
        replyingTo,
        setReplyingTo,
        onMessageAppended: () => undefined,
        onSent: () => undefined,
        onSendFailed: (sessionId, chatId, text, idempotencyKey, quotedMessageId) => {
          composerHandleRef.current?.restoreDraftIfEmpty(
            `${sessionId}\u0000${chatId}`,
            text,
            idempotencyKey,
            quotedMessageId,
          );
        },
        initialDraft: '',
        draftsRef,
        composerHandleRef,
        attachment,
        setAttachment,
        previewUrl,
        setPreviewUrl,
      });
    }

    const { container } = rtl.render(wrap(createElement(AttachmentReplyHarness)));
    const file = new window.File(['%PDF-1.4 stub'], 'contract.pdf', { type: 'application/pdf' });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
    await act(async () => heldReads[0]());
    assert.equal(container.querySelector('.attachment-preview-banner') !== null, true);
    assert.equal(container.querySelector('.replying-preview-banner') !== null, true);

    const field = container.querySelector('.message-text-input') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'here is the contract' } });
    fireEvent.keyDown(field, { key: 'Enter' });

    await waitFor(() => assert.equal(requests.length, 1));
    assert.ok(requests[0].path.endsWith('/messages/send-document'));
    await waitFor(() => assert.equal(field.value, 'here is the contract'));
    assert.equal(
      container.querySelector('.attachment-preview-banner') !== null,
      true,
      'failed attachment reply must restore the attachment',
    );
    assert.equal(
      container.querySelector('.replying-preview-banner') !== null,
      true,
      'failed attachment reply must restore replyingTo alongside the attachment',
    );

    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => assert.equal(requests.length, 2));
    assert.ok(requests[1].path.endsWith('/messages/send-document'));
    assert.equal(requests[1].key, requests[0].key, 'resend of attachment reply must reuse Idempotency-Key');
    assert.equal(requests[1].body.quotedMessageId, 'wamid.att-reply-1');
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('same-tick double-Enter in ChatComposer fires only one send request per thread', async () => {
  const { fireEvent, waitFor, act } = rtl;
  const fetchOriginal = globalThis.fetch;
  let releaseSend!: () => void;
  const sendGate = new Promise<void>(resolve => {
    releaseSend = resolve;
  });
  let sendPosts = 0;

  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    sendPosts += 1;
    return sendGate.then(
      () =>
        new Response(JSON.stringify({ messageId: 'sent-once', timestamp: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
  }) as typeof fetch;

  try {
    const { container } = rtl.render(wrap(createElement(Harness)));
    const field = container.querySelector('.message-text-input') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'hello once' } });

    act(() => {
      fireEvent.keyDown(field, { key: 'Enter' });
      fireEvent.keyDown(field, { key: 'Enter' });
    });

    await waitFor(() => assert.equal(sendPosts, 1));
    releaseSend();
    await waitFor(() => assert.equal(field.value, ''));
    assert.equal(sendPosts, 1, 'same-tick double-Enter must not fire two send requests');
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('a media send of unknown outcome gives the file back and resends it under the same Idempotency-Key', async () => {
  const { fireEvent, waitFor } = rtl;
  const fetchOriginal = globalThis.fetch;
  const calls: Array<{ path: string; key: string | null; body: unknown }> = [];
  let failFirst = true;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    calls.push({
      path,
      key: new Headers(init?.headers).get('Idempotency-Key'),
      body: JSON.parse(String(init?.body ?? '{}')),
    });
    if (failFirst) {
      failFirst = false;
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'Gateway Timeout' }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'img-1', timestamp: 10 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  try {
    const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
    const composerHandleRef = createRef<ChatComposerHandle | null>();
    function MediaUnknownHarness() {
      const [attachment, setAttachment] = useState<StagedAttachment | null>({
        file: new File(['img'], 'photo.png', { type: 'image/png' }),
        base64: 'iVBORw0KGgo=',
        mimetype: 'image/png',
        filename: 'photo.png',
      });
      const [previewUrl, setPreviewUrl] = useState<string | null>(null);
      const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(null);
      return createElement(ChatComposer, {
        selectedSessionId: 'sess-1',
        activeChat: chat,
        replyingTo,
        setReplyingTo,
        onMessageAppended: () => undefined,
        onSent: () => undefined,
        onSendFailed: (sessionId, chatId, text, idempotencyKey, quotedMessageId) => {
          composerHandleRef.current?.restoreDraftIfEmpty(
            `${sessionId}\u0000${chatId}`,
            text,
            idempotencyKey,
            quotedMessageId,
          );
        },
        initialDraft: '',
        draftsRef,
        composerHandleRef,
        attachment,
        setAttachment,
        previewUrl,
        setPreviewUrl,
      });
    }

    const { container } = rtl.render(wrap(createElement(MediaUnknownHarness)));
    const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;

    fireEvent.change(field(), { target: { value: 'photo caption' } });
    fireEvent.keyDown(field(), { key: 'Enter' });

    await waitFor(() => assert.equal(calls.length, 1));
    await waitFor(() => assert.ok(document.querySelector('.toast-warning[role="alert"]')));
    await waitFor(() => assert.equal(field().value, 'photo caption'));
    assert.equal(
      container.querySelector('.attachment-preview-banner') !== null,
      true,
      'attachment banner must be restored after failure',
    );

    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(calls.length, 2));
    assert.ok(calls[1].path.endsWith('/messages/send-image'), 'resend must call send-image');
    assert.ok(calls[0].key);
    assert.equal(calls[1].key, calls[0].key, 'resend must reuse the original Idempotency-Key');
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

for (const [labelName, makeResponse] of [
  ['fetch TypeError', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['proxy 502 without code', () => Promise.resolve(new Response('<html>Bad Gateway</html>', { status: 502 }))],
  [
    '409 IDEMPOTENCY_KEY_IN_PROGRESS',
    () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            statusCode: 409,
            code: 'IDEMPOTENCY_KEY_IN_PROGRESS',
            message: 'Request with this Idempotency-Key is still in progress',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
  ],
] as const) {
  test(`ChatComposer treats ${labelName} as an uncertain outcome and keeps the bubble pending`, async () => {
    const { fireEvent, waitFor } = rtl;
    const fetchOriginal = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
      if (path.includes('/templates')) {
        return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
      }
      return makeResponse();
    }) as typeof fetch;

    try {
      queryClient.setQueryData(['messages', 'sess-1', 'alice@c.us'], {
        pages: [{ db: [], history: [], fetched: 0 }],
        pageParams: [0],
      });
      const { container } = rtl.render(wrap(createElement(Harness)));
      const field = container.querySelector('.message-text-input') as HTMLTextAreaElement;
      fireEvent.change(field, { target: { value: 'uncertain check' } });
      fireEvent.keyDown(field, { key: 'Enter' });

      const toast = await waitFor(() => {
        const el = document.querySelector('.toast-warning[role="alert"]');
        assert.ok(el, `expected warning toast for ${labelName}`);
        return el;
      });
      assert.match(toast.textContent ?? '', /outcome uncertain/i);
      assert.equal(document.querySelector('.toast-error'), null);

      const cached = queryClient.getQueryData<{ pages: Array<{ db: ChatMessageView[] }> }>([
        'messages',
        'sess-1',
        'alice@c.us',
      ]);
      const tempBubble = cached?.pages[0]?.db[0];
      assert.equal(tempBubble?.status, 'pending', `bubble must stay pending on ${labelName}`);
    } finally {
      globalThis.fetch = fetchOriginal;
    }
  });
}

test('ChatComposer marks the bubble failed on a definite error refusal', async () => {
  const { fireEvent, waitFor } = rtl;
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(
      new Response(JSON.stringify({ statusCode: 400, message: 'Bad request' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  try {
    queryClient.setQueryData(['messages', 'sess-1', 'alice@c.us'], {
      pages: [{ db: [], history: [], fetched: 0 }],
      pageParams: [0],
    });
    const { container } = rtl.render(wrap(createElement(Harness)));
    const field = container.querySelector('.message-text-input') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'definite refusal' } });
    fireEvent.keyDown(field, { key: 'Enter' });

    await waitFor(() => assert.ok(document.querySelector('.toast-error[role="alert"]')));
    const cached = queryClient.getQueryData<{ pages: Array<{ db: ChatMessageView[] }> }>([
      'messages',
      'sess-1',
      'alice@c.us',
    ]);
    assert.equal(cached?.pages[0]?.db[0]?.status, 'failed');
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('typing during a media upload prevents giving the file back so the new text goes alone', async () => {
  const { fireEvent, waitFor } = rtl;
  const fetchOriginal = globalThis.fetch;
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  let answerFirst!: () => void;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    calls.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
    if (calls.length === 1) {
      return new Promise<Response>(resolve => {
        answerFirst = () =>
          resolve(
            new Response(JSON.stringify({ message: 'Gateway Timeout' }), {
              status: 504,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
      });
    }
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'txt-1', timestamp: 11 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  try {
    const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
    const composerHandleRef = createRef<ChatComposerHandle | null>();
    function InterleaveHarness() {
      const [attachment, setAttachment] = useState<StagedAttachment | null>({
        file: new File(['img'], 'photo.png', { type: 'image/png' }),
        base64: 'iVBORw0KGgo=',
        mimetype: 'image/png',
        filename: 'photo.png',
      });
      const [previewUrl, setPreviewUrl] = useState<string | null>(null);
      const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(null);
      return createElement(ChatComposer, {
        selectedSessionId: 'sess-1',
        activeChat: chat,
        replyingTo,
        setReplyingTo,
        onMessageAppended: () => undefined,
        onSent: () => undefined,
        onSendFailed: (sessionId, chatId, text, idempotencyKey) => {
          composerHandleRef.current?.restoreDraftIfEmpty(`${sessionId}\u0000${chatId}`, text, idempotencyKey);
        },
        initialDraft: '',
        draftsRef,
        composerHandleRef,
        attachment,
        setAttachment,
        previewUrl,
        setPreviewUrl,
      });
    }

    const { container } = rtl.render(wrap(createElement(InterleaveHarness)));
    const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;

    fireEvent.change(field(), { target: { value: 'A' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(typeof answerFirst, 'function'));

    fireEvent.change(field(), { target: { value: 'B' } });
    answerFirst();
    await waitFor(() => assert.ok(document.querySelector('.toast-warning[role="alert"]')));

    assert.equal(container.querySelector('.attachment-preview-banner'), null, 'file must stay dropped');
    assert.equal(field().value, 'B');

    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(calls.length, 2));
    assert.ok(calls[1].path.endsWith('/messages/send-text'));
    assert.equal('base64' in calls[1].body, false);
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

for (const [caseName, status, bodyPayload] of [
  ['504 Gateway Timeout', 504, { message: 'Gateway Timeout' }],
  [
    '409 IDEMPOTENCY_OUTCOME_UNKNOWN',
    409,
    { statusCode: 409, code: 'IDEMPOTENCY_OUTCOME_UNKNOWN', message: 'unknown' },
  ],
] as const) {
  test(`editing the caption after a file is given back (${caseName}) drops the file so the new text goes alone`, async () => {
    const { fireEvent, waitFor } = rtl;
    const fetchOriginal = globalThis.fetch;
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    let failFirst = true;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
      if (path.includes('/templates')) {
        return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
      }
      calls.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
      if (failFirst) {
        failFirst = false;
        return Promise.resolve(
          new Response(JSON.stringify(bodyPayload), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ messageId: 'txt-after-edit', timestamp: 12 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }) as typeof fetch;

    try {
      const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
      const composerHandleRef = createRef<ChatComposerHandle | null>();
      function EditAfterGiveBackHarness() {
        const [attachment, setAttachment] = useState<StagedAttachment | null>({
          file: new File(['img'], 'photo.png', { type: 'image/png' }),
          base64: 'iVBORw0KGgo=',
          mimetype: 'image/png',
          filename: 'photo.png',
        });
        const [previewUrl, setPreviewUrl] = useState<string | null>(null);
        const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(null);
        return createElement(ChatComposer, {
          selectedSessionId: 'sess-1',
          activeChat: chat,
          replyingTo,
          setReplyingTo,
          onMessageAppended: () => undefined,
          onSent: () => undefined,
          onSendFailed: (sessionId, chatId, text, idempotencyKey) => {
            composerHandleRef.current?.restoreDraftIfEmpty(`${sessionId}\u0000${chatId}`, text, idempotencyKey);
          },
          initialDraft: '',
          draftsRef,
          composerHandleRef,
          attachment,
          setAttachment,
          previewUrl,
          setPreviewUrl,
        });
      }

      const { container } = rtl.render(wrap(createElement(EditAfterGiveBackHarness)));
      const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;

      fireEvent.change(field(), { target: { value: 'A' } });
      fireEvent.keyDown(field(), { key: 'Enter' });

      await waitFor(() => assert.equal(calls.length, 1));
      await waitFor(() => assert.equal(field().value, 'A'));
      assert.equal(container.querySelector('.attachment-preview-banner') !== null, true);

      fireEvent.change(field(), { target: { value: 'Sent you the video' } });
      assert.equal(
        container.querySelector('.attachment-preview-banner') === null,
        true,
        'editing the caption must drop the given-back attachment',
      );

      fireEvent.keyDown(field(), { key: 'Enter' });
      await waitFor(() => assert.equal(calls.length, 2));
      assert.ok(calls[1].path.endsWith('/messages/send-text'));
      assert.equal('base64' in calls[1].body, false);
    } finally {
      globalThis.fetch = fetchOriginal;
    }
  });
}

for (const [caseName, status, bodyPayload] of [
  ['413 Payload Too Large', 413, { message: 'Payload Too Large' }],
  ['400 Bad Request', 400, { message: 'Invalid caption' }],
] as const) {
  test(`editing the caption after a definite refusal (${caseName}) preserves the attachment for resend`, async () => {
    const { fireEvent, waitFor } = rtl;
    const fetchOriginal = globalThis.fetch;
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    let failFirst = true;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
      if (path.includes('/templates')) {
        return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
      }
      calls.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
      if (failFirst) {
        failFirst = false;
        return Promise.resolve(
          new Response(JSON.stringify(bodyPayload), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ messageId: 'img-after-edit', timestamp: 12 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }) as typeof fetch;

    try {
      const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
      const composerHandleRef = createRef<ChatComposerHandle | null>();
      function EditAfterDefiniteRefusalHarness() {
        const [attachment, setAttachment] = useState<StagedAttachment | null>({
          file: new File(['img'], 'photo.png', { type: 'image/png' }),
          base64: 'iVBORw0KGgo=',
          mimetype: 'image/png',
          filename: 'photo.png',
        });
        const [previewUrl, setPreviewUrl] = useState<string | null>(null);
        const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(null);
        return createElement(ChatComposer, {
          selectedSessionId: 'sess-1',
          activeChat: chat,
          replyingTo,
          setReplyingTo,
          onMessageAppended: () => undefined,
          onSent: () => undefined,
          onSendFailed: (sessionId, chatId, text, idempotencyKey) => {
            composerHandleRef.current?.restoreDraftIfEmpty(`${sessionId}\u0000${chatId}`, text, idempotencyKey);
          },
          initialDraft: '',
          draftsRef,
          composerHandleRef,
          attachment,
          setAttachment,
          previewUrl,
          setPreviewUrl,
        });
      }

      const { container } = rtl.render(wrap(createElement(EditAfterDefiniteRefusalHarness)));
      const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;

      fireEvent.change(field(), { target: { value: 'A' } });
      fireEvent.keyDown(field(), { key: 'Enter' });

      await waitFor(() => assert.equal(calls.length, 1));
      await waitFor(() => assert.equal(field().value, 'A'));
      assert.equal(container.querySelector('.attachment-preview-banner') !== null, true);

      fireEvent.change(field(), { target: { value: 'Shorter caption' } });
      assert.equal(
        container.querySelector('.attachment-preview-banner') !== null,
        true,
        'editing the caption after a definite refusal must preserve the attachment',
      );

      fireEvent.keyDown(field(), { key: 'Enter' });
      await waitFor(() => assert.equal(calls.length, 2));
      assert.ok(calls[1].path.endsWith('/messages/send-image'));
      assert.equal(calls[1].body.base64, 'iVBORw0KGgo=');
      assert.equal(calls[1].body.caption, 'Shorter caption');
    } finally {
      globalThis.fetch = fetchOriginal;
    }
  });
}

test('whitespace-only caption on a non-audio attachment is cleared on restore and resends under the same Idempotency-Key', async () => {
  const { fireEvent, waitFor } = rtl;
  const fetchOriginal = globalThis.fetch;
  const calls: Array<{ path: string; key: string | null; body: Record<string, unknown> }> = [];
  let failFirst = true;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    calls.push({
      path,
      key: new Headers(init?.headers).get('Idempotency-Key'),
      body: JSON.parse(String(init?.body ?? '{}')),
    });
    if (failFirst) {
      failFirst = false;
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'Gateway Timeout' }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'img-ws-1', timestamp: 13 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  try {
    const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
    const composerHandleRef = createRef<ChatComposerHandle | null>();
    function WhitespaceCaptionHarness() {
      const [attachment, setAttachment] = useState<StagedAttachment | null>({
        file: new File(['img'], 'photo.png', { type: 'image/png' }),
        base64: 'iVBORw0KGgo=',
        mimetype: 'image/png',
        filename: 'photo.png',
      });
      const [previewUrl, setPreviewUrl] = useState<string | null>(null);
      const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(null);
      return createElement(ChatComposer, {
        selectedSessionId: 'sess-1',
        activeChat: chat,
        replyingTo,
        setReplyingTo,
        onMessageAppended: () => undefined,
        onSent: () => undefined,
        onSendFailed: (sessionId, chatId, text, idempotencyKey) => {
          composerHandleRef.current?.restoreDraftIfEmpty(`${sessionId}\u0000${chatId}`, text, idempotencyKey);
        },
        initialDraft: '',
        draftsRef,
        composerHandleRef,
        attachment,
        setAttachment,
        previewUrl,
        setPreviewUrl,
      });
    }

    const { container } = rtl.render(wrap(createElement(WhitespaceCaptionHarness)));
    const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;

    fireEvent.change(field(), { target: { value: '   ' } });
    fireEvent.keyDown(field(), { key: 'Enter' });

    await waitFor(() => assert.equal(calls.length, 1));
    await waitFor(() => assert.ok(document.querySelector('.toast-warning[role="alert"]')));
    assert.equal(field().value, '');
    assert.equal(container.querySelector('.attachment-preview-banner') !== null, true);

    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(calls.length, 2));
    assert.ok(calls[1].path.endsWith('/messages/send-image'));
    assert.equal(calls[1].key, calls[0].key, 'resend after whitespace-only caption must reuse Idempotency-Key');
    assert.equal(calls[1].body.caption, '');
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('audio attachment with side text preserves the side text, restores the audio on failure, and resends under the same key', async () => {
  const { fireEvent, waitFor } = rtl;
  const fetchOriginal = globalThis.fetch;
  const calls: Array<{ path: string; key: string | null; body: Record<string, unknown> }> = [];
  let failCount = 2;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost').pathname;
    if (path.includes('/templates')) {
      return Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    }
    calls.push({
      path,
      key: new Headers(init?.headers).get('Idempotency-Key'),
      body: JSON.parse(String(init?.body ?? '{}')),
    });
    if (failCount > 0) {
      failCount -= 1;
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'Gateway Timeout' }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ messageId: 'aud-1', timestamp: 14 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

  try {
    const draftsRef: RefObject<Map<string, string>> = { current: new Map<string, string>() };
    const composerHandleRef = createRef<ChatComposerHandle | null>();
    function AudioSideTextHarness() {
      const [attachment, setAttachment] = useState<StagedAttachment | null>({
        file: new File(['ogg'], 'voice.ogg', { type: 'audio/ogg' }),
        base64: 'T2dnUw==',
        mimetype: 'audio/ogg',
        filename: 'voice.ogg',
      });
      const [previewUrl, setPreviewUrl] = useState<string | null>(null);
      const [replyingTo, setReplyingTo] = useState<ChatMessageView | null>(null);
      return createElement(ChatComposer, {
        selectedSessionId: 'sess-1',
        activeChat: chat,
        replyingTo,
        setReplyingTo,
        onMessageAppended: () => undefined,
        onSent: () => undefined,
        onSendFailed: (sessionId, chatId, text, idempotencyKey) => {
          composerHandleRef.current?.restoreDraftIfEmpty(`${sessionId}\u0000${chatId}`, text, idempotencyKey);
        },
        initialDraft: '',
        draftsRef,
        composerHandleRef,
        attachment,
        setAttachment,
        previewUrl,
        setPreviewUrl,
      });
    }

    const { container } = rtl.render(wrap(createElement(AudioSideTextHarness)));
    const field = () => container.querySelector('.message-text-input') as HTMLTextAreaElement;

    // 1. Send audio with side text left in the input field -> side text stays, audio restored on 504.
    fireEvent.change(field(), { target: { value: 'follow up text' } });
    fireEvent.keyDown(field(), { key: 'Enter' });

    await waitFor(() => assert.equal(calls.length, 1));
    await waitFor(() => assert.ok(document.querySelector('.toast-warning[role="alert"]')));
    assert.ok(calls[0].path.endsWith('/messages/send-audio'));
    assert.equal(calls[0].body.caption, undefined);
    assert.equal(field().value, 'follow up text');
    assert.equal(container.querySelector('.attachment-preview-banner') !== null, true);

    // 2. Unchanged resend reuses the same Idempotency-Key and keeps side text out of caption.
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(calls.length, 2));
    await waitFor(() => assert.equal(container.querySelector('.attachment-preview-banner') !== null, true));
    assert.ok(calls[1].path.endsWith('/messages/send-audio'));
    assert.equal(calls[1].key, calls[0].key, 'audio resend with unchanged side text must reuse Idempotency-Key');
    assert.equal(calls[1].body.caption, undefined);
    assert.equal(field().value, 'follow up text');

    // 3. Editing the side text drops the given-back audio so the edited text goes alone.
    fireEvent.change(field(), { target: { value: 'changed text' } });
    assert.equal(container.querySelector('.attachment-preview-banner'), null);
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => assert.equal(calls.length, 3));
    assert.ok(calls[2].path.endsWith('/messages/send-text'));
    assert.notEqual(calls[2].key, calls[0].key);
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});
