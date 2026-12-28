// A list that was read once is read again now and then, such as after a change, or when its window comes back to the
// front. When that fails, the list stays on screen under a notice: what is on it can be out of date. Only without a list
// is the error all there is to show.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, type ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

let rtl: typeof import('@testing-library/react');
let show: (content: ReactElement) => void;
let queryClient: QueryClient;
/** Whether the gateway fails to answer a read, but for the sessions, without which a page asks for nothing else. */
let down = false;

const contact = { id: '15550001111@c.us', name: 'Anna', number: '15550001111', isMyContact: true, isBlocked: false };
const stats = { timeSeries: [], byType: { voice: 3 }, topChats: [] };
const instance = { id: 'i', instanceId: 'acct1', pluginId: 'p', sessionScope: null, config: null, ingressUrls: [] };
const session = { id: 's', name: 'Main', status: 'ready', phone: '15551234567' };
const soon = new Date(Date.now() + 3_600_000).toISOString();
const posted = {
  id: 'st',
  contact,
  type: 'text',
  caption: 'Hello',
  timestamp: new Date().toISOString(),
  expiresAt: soon,
};

function bodyFor(path: string): unknown {
  if (path.endsWith('/sessions')) return [session];
  if (path.endsWith('/status')) return { statuses: [posted] };
  if (path.includes('/stats/')) return stats;
  return [path.includes('/instances') ? instance : contact];
}

function answer(input: RequestInfo | URL): Promise<Response> {
  const path = String(input);
  const failed = down && !path.endsWith('/sessions');
  const [text, status] = failed ? ['{"message":"down"}', 500] : [JSON.stringify(bodyFor(path)), 200];
  return Promise.resolve(new Response(text, { status, headers: { 'Content-Type': 'application/json' } }));
}

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  // The charts measure the box they are drawn in, which jsdom has none of.
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 260 });
  (globalThis as Record<string, unknown>).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  globalThis.fetch = answer as typeof fetch;
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  const { ToastProvider } = await import('./Toast.tsx');
  const { RoleContext } = await import('../hooks/useRole.tsx');
  const noop = () => {};
  const value = {
    ...{ role: 'operator' as const, isAdmin: false, isOperator: true, isViewer: false, canWrite: true, scoped: false },
    // Only a Baileys session has its contacts to pick from for a status.
    ...{ deniedPermissions: [], engineType: 'baileys', setRole: noop, setEngineType: noop, setScoped: noop },
  };
  show = content => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
    const page = h(RoleContext.Provider, { value }, h(ToastProvider, null, content));
    rtl.render(h(QueryClientProvider, { client: queryClient }, page));
  };
});

afterEach(() => {
  rtl.cleanup();
  queryClient.clear();
  down = false;
});

/** Reads what is on screen again, until the page has heard how that went. */
const readAgain = () =>
  rtl.act(async () => {
    await queryClient.refetchQueries();
    // The page is told of the outcome on a timer of its own, set before this one.
    await new Promise(resolve => setTimeout(resolve, 5));
  });

/** The notices on screen, each of which has to stay in view: above the box that `row` scrolls in, not in it. */
const notices = (row: string) => {
  const below = rtl.screen.getByText(row);
  const box = below.closest('.chats-list, .messages-list, .compose-recipients') ?? below;
  return rtl.screen.queryAllByRole('alert').map(alert => {
    const above = alert.compareDocumentPosition(box) === Node.DOCUMENT_POSITION_FOLLOWING;
    return `${above ? 'above' : 'not above'} the list: ${alert.textContent}`;
  });
};

const noop = () => {};
const lists: [name: string, row: string, error: string, content: () => Promise<ReactElement>][] = [
  [
    'plugin instances',
    'acct1',
    'Failed to load instances.',
    async () => h((await import('./PluginInstances.tsx')).PluginInstances, { pluginId: 'p' }),
  ],
  [
    'message charts',
    'Messages by type',
    "Couldn't load message analytics. Check the server logs.",
    async () => h((await import('./DashboardCharts.tsx')).DashboardCharts),
  ],
  [
    'recipients of a status',
    'Anna',
    'Failed to load data',
    async () =>
      h((await import('./chats/StatusComposeModal.tsx')).default, { sessionId: 's', onClose: noop, onPosted: noop }),
  ],
  [
    'contacts of a new chat',
    'Anna',
    'Could not load contacts',
    async () =>
      h((await import('./chats/NewChatPanel.tsx')).default, { sessionId: 's', onClose: noop, onOpenChat: noop }),
  ],
];

for (const [name, row, error, content] of lists) {
  test(`${name}: what was read stays when it cannot be read again`, async () => {
    const { screen } = rtl;
    show(await content());
    await screen.findByText(row);
    assert.deepEqual(notices(row), []);

    down = true;
    await readAgain();
    const states = queryClient
      .getQueryCache()
      .getAll()
      .map(query => query.state.status);
    assert.ok(states.includes('error'), `the read did not fail: ${states.join(', ')}`);
    assert.deepEqual(notices(row), [`above the list: ${error}`]);

    rtl.cleanup();
    queryClient.clear();
    show(await content());
    await screen.findByText(error);
    assert.equal(screen.queryAllByRole('alert').length, 0);
  });
}

test('posts of a channel: what was read stays when it cannot be read again', async () => {
  const { ChannelRoomPane } = await import('./chats/ChannelAndStatusPanes.tsx');
  const pane = (posts: string[]) =>
    h(ChannelRoomPane, {
      channel: { id: '1@newsletter', name: 'News' },
      messages: posts.map(body => ({ id: body, body, timestamp: 1, hasMedia: false })),
      isLoading: false,
      error: new Error('down'),
      formatChatTime: () => '',
      onClose: noop,
    });
  const { rerender } = rtl.render(pane(['First post']));
  const error = "Couldn't load messages. Check the server logs.";
  // The feed opens at its newest post, far below a notice that would scroll with it.
  assert.deepEqual(notices('First post'), [`above the list: ${error}`]);
  rerender(pane([]));
  rtl.screen.getByText(error);
  assert.equal(rtl.screen.queryAllByRole('alert').length, 0);
});

test('statuses: what was read stays when it cannot be read again, and a search in it finds as much as before', async () => {
  const { screen, fireEvent } = rtl;
  const { Chats } = await import('../pages/Chats.tsx');
  const openStatuses = async () => {
    show(h(Chats));
    fireEvent.click(await screen.findByRole('tab', { name: 'Status' }));
  };
  const search = (value: string) =>
    fireEvent.change(screen.getByPlaceholderText('Search chats...'), { target: { value } });
  const texts = () =>
    ['Anna', 'No chats', 'Failed to load statuses.', 'No contacts have an active status.'].map(
      text => screen.queryAllByText(text).length,
    );

  await openStatuses();
  await screen.findByText('Anna');
  down = true;
  await readAgain();
  assert.deepEqual(notices('Anna'), ['above the list: Failed to load statuses.']);
  search('nobody');
  assert.deepEqual(texts(), [0, 1, 1, 0]);

  rtl.cleanup();
  queryClient.clear();
  await openStatuses();
  await screen.findByText('Failed to load statuses.');
  search('nobody');
  assert.deepEqual(texts(), [0, 0, 1, 0]);
});
