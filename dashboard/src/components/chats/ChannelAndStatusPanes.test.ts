// The files of a status arrive after its pane has opened: the pane stays at the newest post while they get their height,
// and leaves a reader who has scrolled away where they are.
import '../../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactElement } from 'react';

let rtl: typeof import('@testing-library/react');
let panes: typeof import('./ChannelAndStatusPanes.tsx');

let pane = 400;
let content = 0;
let observers: Array<{ report: () => void; watched: Element[] }> = [];

before(async () => {
  const { installJsdomGlobals } = await import('../../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  const { i18nReady } = await import('../../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  panes = await import('./ChannelAndStatusPanes.tsx');
  // jsdom lays nothing out: the feed is as high as the test says, and scrolls no further than its end.
  let top = 0;
  Object.defineProperties(window.HTMLElement.prototype, {
    scrollHeight: { configurable: true, get: () => content },
    clientHeight: { configurable: true, get: () => pane },
    scrollTop: { configurable: true, get: () => top, set: (to: number) => void (top = Math.min(to, content - pane)) },
  });
  (globalThis as Record<string, unknown>).ResizeObserver = class {
    watched: Element[] = [];
    report: () => void;
    constructor(report: () => void) {
      this.report = report;
      observers.push(this);
    }
    observe(el: Element): void {
      this.watched.push(el);
    }
    disconnect(): void {
      observers = observers.filter(o => o !== (this as (typeof observers)[number]));
    }
  };
});

afterEach(() => {
  rtl.cleanup();
  assert.equal(observers.length, 0, 'a closed pane is still watched');
});

const shared = { formatChatTime: () => '', onClose: () => {} };
const status = (ids: string[]): ReactElement =>
  createElement(panes.StatusRoomPane, {
    ...shared,
    sessionId: 's1',
    group: {
      contact: { id: '1@c.us', name: 'Alice' },
      latest: '',
      items: ids.map(id => ({
        id,
        contact: { id: '1@c.us' },
        type: 'text' as const,
        caption: id,
        timestamp: '2026-08-01T03:00:00Z',
        expiresAt: '',
      })),
    },
  });
const channel = (ids: string[]): ReactElement =>
  createElement(panes.ChannelRoomPane, {
    ...shared,
    channel: { id: '1@newsletter', name: 'News' },
    messages: ids.map(id => ({ id, body: id, timestamp: 1, hasMedia: false })),
    isLoading: false,
    error: null,
  });

for (const [name, posts] of [
  ['status', status],
  ['channel', channel],
] as const) {
  test(`the posts of a ${name} stay at the newest while their files get their height, until the reader scrolls`, () => {
    pane = 400;
    content = 500;
    const { container, rerender } = rtl.render(posts(['a', 'b']));
    const feed = container.querySelector<HTMLElement>('.messages-list');
    assert.ok(feed);
    const atNewest = () => feed.scrollTop === content - pane;
    // A boolean, not assert.deepEqual: that would print both trees when it fails.
    const everyPostWatched = () => [...feed.children].every(post => observers.some(o => o.watched.includes(post)));
    // A file has come: the browser reports the post it made higher.
    const grow = (by: number) => {
      content += by;
      assert.equal(atNewest(), false);
      for (const { report } of observers) report();
    };
    const scrollTo = (top: number) => {
      feed.scrollTop = top;
      rtl.fireEvent.scroll(feed);
    };
    assert.ok(atNewest(), 'the pane does not open at the newest post');
    assert.ok(everyPostWatched(), 'a post is not watched');
    grow(300);
    assert.ok(atNewest(), 'the first file left the newest post out of sight');

    // The event of that move comes when the next file has already made the feed longer: it is no scroll of the reader.
    content += 300;
    rtl.fireEvent.scroll(feed);
    for (const { report } of observers) report();
    assert.ok(atNewest(), 'a second file that came quickly left the newest post out of sight');

    scrollTo(100);
    grow(300);
    assert.equal(feed.scrollTop, 100, 'the reader was moved');

    // A file above the reader: the browser holds them on their post by moving the feed, past where it was last put.
    content += 600;
    scrollTo(750);
    for (const { report } of observers) report();
    assert.equal(feed.scrollTop, 750, 'a file that opened above the reader took them to the newest post');

    scrollTo(content - pane);
    grow(300);
    assert.ok(atNewest(), 'the newest post is not kept once the reader is back at it');

    // A pane that gets taller ends higher up, and the browser moves the feed there.
    pane += 100;
    scrollTo(content - pane);
    grow(300);
    assert.ok(atNewest(), 'the newest post is not kept once the pane got taller');

    scrollTo(100);
    rerender(posts(['a', 'b', 'c']));
    assert.ok(atNewest(), 'a new post is not shown');
    assert.ok(everyPostWatched(), 'the new post is not watched');
  });
}
