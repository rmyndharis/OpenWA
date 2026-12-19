// Windowing tests for large chat lists in ChatSidebar.
import '../../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import type { Channel, Chat } from '../../services/api.ts';

let rtl: typeof import('@testing-library/react');
let ChatSidebar: (typeof import('./ChatSidebar.tsx'))['default'];
let RoleContext: (typeof import('../../hooks/useRole.tsx'))['RoleContext'];

before(async () => {
  const { installJsdomGlobals } = await import('../../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  const { i18nReady } = await import('../../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleContext } = await import('../../hooks/useRole.tsx'));
  ({ default: ChatSidebar } = await import('./ChatSidebar.tsx'));
});

afterEach(() => rtl.cleanup());

const makeChats = (count: number): Chat[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `100${String(i).padStart(4, '0')}@c.us`,
    name: `Chat ${i}`,
    isGroup: false,
    kind: 'individual',
    unreadCount: 0,
    timestamp: i,
    archived: false,
    pinned: false,
    muted: false,
  }));

const noop = () => undefined;

function renderChats(chats: Chat[]) {
  const role = {
    role: 'operator' as const,
    setRole: noop,
    isAdmin: false,
    isOperator: true,
    isViewer: false,
    canWrite: true,
    engineType: 'whatsapp-web.js',
    setEngineType: noop,
    scoped: false,
    setScoped: noop,
  };
  const query = { isLoading: false, error: null, data: [] } as unknown as UseQueryResult<Channel[], Error>;
  return rtl.render(
    createElement(
      RoleContext.Provider,
      { value: role },
      createElement(ChatSidebar, {
        sessions: [],
        selectedSessionId: '',
        onSelectSession: noop,
        activeTab: 'chats',
        onSwitchTab: noop,
        searchQuery: '',
        onSearchQueryChange: noop,
        onComposeStatus: noop,
        formatChatTime: () => '',
        chatsTab: {
          loading: false,
          chats,
          filter: 'all',
          onFilterChange: noop,
          onSelectChat: noop,
        },
        channelsTab: { engineLoading: false, supported: true, query, channels: [], onSelectChannel: noop },
        statusTab: { loading: false, error: false, groups: [], activeContactId: null, onSelectContact: noop },
      }),
    ),
  );
}

test('mounts all rows directly when list size is at or below threshold', () => {
  const { container } = renderChats(makeChats(40));
  assert.equal(container.querySelectorAll('.chat-item-card').length, 40);
  assert.equal(container.querySelector('.chats-list-spacer-top'), null);
  assert.equal(container.querySelector('.chats-list-spacer-bottom'), null);
});

test('windows large chat lists and slides visible rows on scroll', () => {
  const origResizeObserver = globalThis.ResizeObserver;
  let observedCallback: (() => void) | undefined;
  globalThis.ResizeObserver = class {
    constructor(cb: () => void) {
      observedCallback = cb;
    }
    observe() {}
    disconnect() {}
    unobserve() {}
  } as unknown as typeof ResizeObserver;

  try {
    const { container } = renderChats(makeChats(500));
    const list = container.querySelector('.chats-list') as HTMLElement;
    assert.ok(list);

    // Measure viewport height via ResizeObserver -> initial window mounts bounded DOM near top.
    Object.defineProperty(list, 'clientHeight', { value: 330, configurable: true });
    rtl.act(() => {
      observedCallback?.();
    });

    const initialCards = container.querySelectorAll('.chat-item-card');
    assert.ok(initialCards.length > 0 && initialCards.length < 30);
    assert.ok(container.querySelector('.chats-list-spacer-bottom'));
    assert.equal(container.querySelector('.chats-list-spacer-top'), null);
    assert.ok(rtl.screen.queryByText('Chat 0'));
    assert.equal(rtl.screen.queryByText('Chat 300'), null);

    // Simulate scrolling down to item 300.
    Object.defineProperty(list, 'scrollTop', { value: 300 * 66, writable: true, configurable: true });
    rtl.fireEvent.scroll(list);

    assert.equal(rtl.screen.queryByText('Chat 0'), null);
    assert.ok(rtl.screen.getByText('Chat 300'));
    assert.ok(container.querySelector('.chats-list-spacer-top'));
    assert.ok(container.querySelector('.chats-list-spacer-bottom'));
  } finally {
    globalThis.ResizeObserver = origResizeObserver;
  }
});
