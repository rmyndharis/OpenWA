// Windowing tests for large chat lists in ChatSidebar.
import '../../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, createRef } from 'react';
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

    // Simulate scrolling down to item 300 (row height 72px).
    Object.defineProperty(list, 'scrollTop', { value: 300 * 72, writable: true, configurable: true });
    rtl.fireEvent.scroll(list);

    assert.equal(rtl.screen.queryByText('Chat 0'), null);
    assert.ok(rtl.screen.getByText('Chat 300'));
    assert.ok(container.querySelector('.chats-list-spacer-top'));
    assert.ok(container.querySelector('.chats-list-spacer-bottom'));
  } finally {
    globalThis.ResizeObserver = origResizeObserver;
  }
});

test('re-attaches ResizeObserver and resets scroll state cleanly across tab switches and filter changes', () => {
  const origResizeObserver = globalThis.ResizeObserver;
  let observeCalls = 0;
  let disconnectCalls = 0;
  let observedCallback: (() => void) | undefined;
  globalThis.ResizeObserver = class {
    constructor(cb: () => void) {
      observedCallback = cb;
    }
    observe() {
      observeCalls++;
    }
    disconnect() {
      disconnectCalls++;
    }
    unobserve() {}
  } as unknown as typeof ResizeObserver;

  try {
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
    const chats = makeChats(500);

    const buildTree = (activeTab: 'chats' | 'channels', filter: 'all' | 'unread') =>
      createElement(
        RoleContext.Provider,
        { value: role },
        createElement(ChatSidebar, {
          sessions: [],
          selectedSessionId: 's1',
          onSelectSession: noop,
          activeTab,
          onSwitchTab: noop,
          searchQuery: '',
          onSearchQueryChange: noop,
          onComposeStatus: noop,
          formatChatTime: () => '',
          chatsTab: {
            loading: false,
            chats: filter === 'all' ? chats : chats.slice(0, 100),
            filter,
            onFilterChange: noop,
            onSelectChat: noop,
          },
          channelsTab: { engineLoading: false, supported: true, query, channels: [], onSelectChannel: noop },
          statusTab: { loading: false, error: false, groups: [], activeContactId: null, onSelectContact: noop },
        }),
      );

    const { container, rerender } = rtl.render(buildTree('chats', 'all'));
    let list = container.querySelector('.chats-list') as HTMLElement;
    Object.defineProperty(list, 'clientHeight', { value: 360, configurable: true });
    Object.defineProperty(list, 'scrollTop', { value: 300 * 72, writable: true, configurable: true });
    rtl.act(() => {
      observedCallback?.();
    });
    rtl.fireEvent.scroll(list);
    assert.ok(rtl.screen.getByText('Chat 300'));
    assert.equal(observeCalls, 1);

    // Switch to Channels tab -> unmounts chat cards and disconnects old ResizeObserver.
    const prevList = list;
    rerender(buildTree('channels', 'all'));
    assert.equal(container.querySelectorAll('.chat-item-card').length, 0);
    assert.equal(disconnectCalls, 1);

    // Switch back to Chats tab -> remounts .chats-list at scrollTop=0 (Chat 0 visible, never blank!)
    rerender(buildTree('chats', 'all'));
    assert.equal(observeCalls, 2);
    list = container.querySelector('.chats-list') as HTMLElement;
    assert.ok(list);
    assert.notEqual(list, prevList);
    Object.defineProperty(list, 'clientHeight', { value: 360, configurable: true });
    rtl.act(() => {
      observedCallback?.();
    });
    assert.ok(container.querySelectorAll('.chat-item-card').length < 30);
    assert.ok(rtl.screen.queryByText('Chat 0'));

    // Scroll down then change filter -> scrollTop resets to 0 while remaining virtualized.
    Object.defineProperty(list, 'scrollTop', { value: 80 * 72, writable: true, configurable: true });
    rtl.fireEvent.scroll(list);
    rerender(buildTree('chats', 'unread'));
    assert.equal(list.scrollTop, 0);
    assert.ok(container.querySelectorAll('.chat-item-card').length < 30);
    assert.ok(rtl.screen.queryByText('Chat 0'));
  } finally {
    globalThis.ResizeObserver = origResizeObserver;
  }
});

test('keeps virtualization active when container collapses to 0 height (mobile display:none)', () => {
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
    Object.defineProperty(list, 'clientHeight', { value: 360, configurable: true });
    rtl.act(() => {
      observedCallback?.();
    });
    assert.ok(container.querySelectorAll('.chat-item-card').length < 30);

    // Simulate mobile has-active-chat setting sidebar to display: none (clientHeight becomes 0).
    Object.defineProperty(list, 'clientHeight', { value: 0, configurable: true });
    rtl.act(() => {
      observedCallback?.();
    });
    assert.ok(
      container.querySelectorAll('.chat-item-card').length < 30,
      '0-height collapse must not de-virtualize and mount all 500 rows',
    );
  } finally {
    globalThis.ResizeObserver = origResizeObserver;
  }
});

test('revealChatRowRef mounts and focuses a virtualized row outside the current window', () => {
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

  const origScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function () {};

  try {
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
    const chats = makeChats(500);
    const revealChatRowRef = createRef<((chatId: string) => boolean) | null>();

    const { container } = rtl.render(
      createElement(
        RoleContext.Provider,
        { value: role },
        createElement(ChatSidebar, {
          sessions: [],
          selectedSessionId: 's1',
          onSelectSession: noop,
          activeTab: 'chats',
          onSwitchTab: noop,
          searchQuery: '',
          onSearchQueryChange: noop,
          onComposeStatus: noop,
          formatChatTime: () => '',
          revealChatRowRef,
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

    const list = container.querySelector('.chats-list') as HTMLElement;
    Object.defineProperty(list, 'clientHeight', { value: 360, configurable: true });
    rtl.act(() => {
      observedCallback?.();
    });
    assert.equal(rtl.screen.queryByText('Chat 300'), null);

    // Non-existent chat ID returns false so caller can fall back to search input.
    assert.equal(revealChatRowRef.current?.('missing@c.us'), false);

    // Revealing an off-window chat scrolls, mounts, and focuses its row.
    let revealed = false;
    rtl.act(() => {
      revealed = Boolean(revealChatRowRef.current?.(chats[300].id));
    });
    assert.equal(revealed, true);
    const targetRow = rtl.screen.getByText('Chat 300').closest('[data-chat-id]') as HTMLElement;
    assert.equal(document.activeElement, targetRow);
    assert.ok(list.scrollTop > 0);

    // Revealing a row already fully visible inside the current viewport must keep scrollTop unchanged.
    const visibleTop = list.scrollTop;
    const visibleIndex = Math.floor(visibleTop / 72) + 2;
    (document.activeElement as HTMLElement | null)?.blur?.();
    let kept = false;
    rtl.act(() => {
      kept = Boolean(revealChatRowRef.current?.(chats[visibleIndex].id));
    });
    assert.equal(kept, true);
    assert.equal(list.scrollTop, visibleTop);
  } finally {
    Element.prototype.scrollIntoView = origScrollIntoView;
    globalThis.ResizeObserver = origResizeObserver;
  }
});
