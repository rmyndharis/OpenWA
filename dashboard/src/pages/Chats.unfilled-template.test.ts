// A template that went into a draft with its placeholders still open is not sent by the next Enter. The page keeps the
// draft of every chat, so the hold has to be kept with it: a look at another chat, or the room closed and opened again,
// used to let "{{name}}" out to the customer.
import '../test-helpers/register-hooks.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Chat, Session } from '../services/api';
import { resetSocketDouble } from '../test-helpers/socket-io-double.ts';

const at = '2026-01-01T00:00:00.000Z';
const SESSION: Session = {
  id: 'session-1',
  name: 'Main',
  status: 'ready',
  phone: '15551234567',
  createdAt: at,
  updatedAt: at,
};
const chat = (id: string, name: string): Chat => ({
  id,
  name,
  isGroup: false,
  kind: 'individual',
  unreadCount: 0,
  timestamp: 1_700_000_000,
  archived: false,
  pinned: false,
  muted: false,
});
const CHATS = [chat('15550001111@c.us', 'Alice'), chat('15550002222@c.us', 'Bob')];
const GREETING = { id: 't1', name: 'Greeting', body: 'Hello {{name}}, how are you?' };

const sent: string[] = [];
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

let rtl: typeof import('@testing-library/react');
let Chats: (typeof import('./Chats.tsx'))['Chats'];
let RoleProvider: (typeof import('../components/RoleProvider.tsx'))['RoleProvider'];
let ToastProvider: (typeof import('../components/Toast.tsx'))['ToastProvider'];
let client: QueryClient;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  Element.prototype.scrollIntoView = function () {};
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    if (path.endsWith('/messages/send-text')) {
      sent.push((JSON.parse(String(init?.body)) as { text: string }).text);
      return Promise.resolve(json({ messageId: `sent-${sent.length}`, timestamp: 1_700_000_100 }));
    }
    if (path === '/api/sessions') return Promise.resolve(json([SESSION]));
    if (/\/chats\?/.test(path)) return Promise.resolve(json(CHATS));
    if (path.includes('/templates')) return Promise.resolve(json([GREETING]));
    if (path.includes('/contacts/profile-pictures')) return Promise.resolve(json({ pictures: {} }));
    if (path.includes('/profile-picture')) return Promise.resolve(json({ url: null }));
    if (path.includes('/messages?')) return Promise.resolve(json({ messages: [], total: 0 }));
    return Promise.resolve(json([]));
  }) as typeof fetch;
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  window.sessionStorage.setItem('openwa_engine_type', 'whatsapp-web.js');
  window.sessionStorage.setItem('openwa_api_key_id', 'test-key');
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ Chats } = await import('./Chats.tsx'));
});

after(async () => {
  rtl.cleanup();
  resetSocketDouble();
  await client?.cancelQueries();
  client?.clear();
});

const field = () => document.querySelector('.message-text-input') as HTMLTextAreaElement;
const send = () => rtl.screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });

async function open(name: string): Promise<void> {
  const row = (await rtl.screen.findByText(name, { selector: '.chat-item-name' })).closest('[role="button"]');
  rtl.fireEvent.click(row as HTMLElement);
  await rtl.waitFor(() => assert.ok(document.querySelector('.room-header')?.textContent?.includes(name)));
}

/** Enter pressed in the field, and time for a send it would start. */
async function enter(): Promise<void> {
  rtl.fireEvent.keyDown(field(), { key: 'Enter' });
  await rtl.act(() => new Promise(resolve => setTimeout(resolve, 20)));
}

test('a template left unfilled in a typed draft is held when its chat is come back to, and when it is opened again', async () => {
  const { fireEvent, screen, waitFor } = rtl;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  rtl.render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Chats))),
    ),
  );
  await open('Alice');
  fireEvent.change(field(), { target: { value: 'Hi Alice. ' } });
  field().setSelectionRange(10, 10);
  fireEvent.click(await screen.findByRole('button', { name: 'Canned replies' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Greeting/ }));
  const draft = 'Hi Alice. Hello {{name}}, how are you?';
  assert.equal(field().value, draft);
  await enter();
  assert.deepEqual(sent, [], 'the draft goes out right after the pick');

  await open('Bob');
  assert.equal(field().value, '');
  await open('Alice');
  assert.equal(field().value, draft);
  assert.equal(send().disabled, true, 'the draft can go out after a look at another chat');
  await enter();
  assert.deepEqual(sent, []);

  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => assert.equal(document.querySelector('.room-header') === null, true, 'the room is still open'));
  await open('Alice');
  assert.equal(field().value, draft);
  assert.equal(send().disabled, true, 'the draft can go out after its room was closed');
  await enter();
  assert.deepEqual(sent, []);

  fireEvent.change(field(), { target: { value: draft.replace('{{name}}', 'there') } });
  await enter();
  assert.deepEqual(sent, ['Hi Alice. Hello there, how are you?']);
});
