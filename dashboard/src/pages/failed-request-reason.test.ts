// Why a page has nothing to show, in the reader's language. The browser and the API client say it in English, and in
// words that help nobody ("Failed to fetch").
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, type ComponentType } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

let rtl: typeof import('@testing-library/react');
let RoleProvider: (typeof import('../components/RoleProvider.tsx'))['RoleProvider'];
let ToastProvider: (typeof import('../components/Toast.tsx'))['ToastProvider'];
let NumberCheckProvider: (typeof import('../components/NumberCheckProvider.tsx'))['NumberCheckProvider'];
let translate: (key: string) => string;
let queryClient: QueryClient;
/** The requests that get no answer. */
let unanswered = /^$/;

const at = '2026-01-01T00:00:00.000Z';
const session = { id: 's', name: 'Main', status: 'ready', phone: '15551234567', createdAt: at, updatedAt: at };

async function answer(input: RequestInfo | URL): Promise<Response> {
  const path = String(input).split('?')[0];
  await new Promise(resolve => setTimeout(resolve, 1));
  if (unanswered.test(path)) throw new TypeError('Failed to fetch');
  const body = path.endsWith('/sessions') ? [session] : [];
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  globalThis.fetch = answer as typeof fetch;
  window.sessionStorage.setItem('openwa_user_role', 'admin');
  const { default: i18n, i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  translate = key => i18n.t(key);
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ NumberCheckProvider } = await import('../components/NumberCheckProvider.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient.clear();
  unanswered = /^$/;
});

const pages: [name: string, unanswered: RegExp, page: () => Promise<ComponentType>, open?: RegExp[]][] = [
  ['the start page', /\/(sessions|stats\/overview)$/, async () => (await import('./Dashboard.tsx')).Dashboard],
  ['the session list', /\/sessions$/, async () => (await import('./Sessions.tsx')).Sessions],
  ['Webhooks', /\/webhooks$/, async () => (await import('./Webhooks.tsx')).Webhooks],
  ['Templates', /\/templates$/, async () => (await import('./Templates.tsx')).Templates],
  ['Templates without sessions', /\/sessions$/, async () => (await import('./Templates.tsx')).Templates],
  ['API Keys', /\/api-keys$/, async () => (await import('./ApiKeys.tsx')).ApiKeys],
  ['Auto Reply', /\/automation-rules$/, async () => (await import('./AutoReply.tsx')).AutoReplyPage],
  ['Auto Reply without sessions', /\/sessions$/, async () => (await import('./AutoReply.tsx')).AutoReplyPage],
  ['Message Tester', /\/sessions$/, async () => (await import('./MessageTester.tsx')).MessageTester],
  ['Number Checker', /\/sessions$/, async () => (await import('./NumberChecker.tsx')).NumberChecker],
  ['Plugins', /\/plugins$/, async () => (await import('./Plugins.tsx')).default],
  [
    'the plugin catalog',
    /\/plugins\/catalog$/,
    async () => (await import('./Plugins.tsx')).default,
    [/^Install plugin/, /^Catalog/],
  ],
  ['Chats', /\/chats$/, async () => (await import('./Chats.tsx')).Chats],
  ['Chats without sessions', /\/sessions$/, async () => (await import('./Chats.tsx')).Chats],
];

for (const [name, requests, page, open = []] of pages) {
  test(`${name}: a read without an answer says that the server cannot be reached`, async () => {
    const { screen, fireEvent } = rtl;
    unanswered = requests;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
    const content = h(RoleProvider, null, h(ToastProvider, null, h(NumberCheckProvider, null, h(await page()))));
    rtl.render(h(MemoryRouter, null, h(QueryClientProvider, { client: queryClient }, content)));
    for (const label of open) fireEvent.click((await screen.findAllByText(label, { selector: 'button' }))[0]);
    await screen.findByText(translate('toast.connectionLost.message'), { exact: false }, { timeout: 5_000 });
    assert.equal(screen.queryAllByText(/failed to fetch/i).length, 0);
  });
}
