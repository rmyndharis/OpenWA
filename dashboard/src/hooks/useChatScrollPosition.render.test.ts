// The scroll-position hook mounted on a real container. jsdom has no layout and fires no scroll event
// when a shrinking thread clamps scrollTop, so the container below models both: scrollTop is clamped
// to the content height, and the test dispatches the scroll event a browser would.
import '../test-helpers/register-hooks.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useEffect, type MutableRefObject } from 'react';

let rtl: typeof import('@testing-library/react');
let useChatScrollPosition: (typeof import('./useChatScrollPosition.ts'))['useChatScrollPosition'];

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  rtl = await import('@testing-library/react');
  ({ useChatScrollPosition } = await import('./useChatScrollPosition.ts'));
});

after(() => rtl.cleanup());

const CLIENT_HEIGHT = 400;
// A loaded thread is 100 rows; a chat still loading shows one spinner row.
const LOADED_HEIGHT = 4600;
const SPINNER_HEIGHT = 400;

function Thread({ chatId, isLoaded }: { chatId: string; isLoaded: boolean }) {
  const { containerRef } = useChatScrollPosition(chatId, isLoaded, false);
  return createElement('div', { ref: containerRef, 'data-testid': 'thread' });
}

test('switching to a chat that is still loading does not save the clamped top as its position', async () => {
  const { render, screen, fireEvent } = rtl;
  let height = LOADED_HEIGHT;
  let top = 0;
  const maxTop = () => Math.max(0, height - CLIENT_HEIGHT);
  // Defined before the first commit, so the restore effects already see this geometry.
  const proto = window.HTMLDivElement.prototype;
  const saved = Object.getOwnPropertyDescriptors(proto);
  Object.defineProperties(proto, {
    scrollHeight: { configurable: true, get: () => height },
    clientHeight: { configurable: true, get: () => CLIENT_HEIGHT },
    scrollTop: {
      configurable: true,
      get: () => Math.min(top, maxTop()),
      set: (v: number) => {
        top = Math.max(0, Math.min(v, maxTop()));
      },
    },
  });
  try {
    const { rerender } = render(createElement(Thread, { chatId: 'A', isLoaded: true }));
    const el = screen.getByTestId('thread');
    assert.equal(el.scrollTop, maxTop(), 'chat A did not open at the bottom');
    fireEvent.scroll(el); // the event a browser fires for that write
    el.scrollTop = 3000; // the operator reads a little way up
    fireEvent.scroll(el);

    // Chat B is not cached: the same container swaps A's thread for the spinner, and the browser
    // clamps scrollTop to 0 and reports it as a scroll on the next frame.
    height = SPINNER_HEIGHT;
    rerender(createElement(Thread, { chatId: 'B', isLoaded: false }));
    fireEvent.scroll(el);

    height = LOADED_HEIGHT;
    rerender(createElement(Thread, { chatId: 'B', isLoaded: true }));
    assert.equal(el.scrollTop, maxTop(), 'chat B opened at its oldest message instead of the newest');
  } finally {
    for (const key of ['scrollHeight', 'clientHeight', 'scrollTop'] as const) {
      if (saved[key]) Object.defineProperty(proto, key, saved[key]);
      else delete (proto as unknown as Record<string, unknown>)[key];
    }
  }
});

// The composer under the thread grows a line with its draft, and a banner opens above it: the container gets
// shorter with scrollTop where it was, so the newest message of a thread at its bottom ends up under the composer.
// jsdom has no ResizeObserver; the one below hands the test the callback a browser calls.
test('a thread at its bottom stays there when its box changes size, and a reader further back is not moved', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  let client = CLIENT_HEIGHT;
  let top = 0;
  let writes = 0;
  const maxTop = () => Math.max(0, LOADED_HEIGHT - client);
  const proto = window.HTMLDivElement.prototype;
  const saved = Object.getOwnPropertyDescriptors(proto);
  Object.defineProperties(proto, {
    scrollHeight: { configurable: true, get: () => LOADED_HEIGHT },
    clientHeight: { configurable: true, get: () => client },
    scrollTop: {
      configurable: true,
      get: () => Math.min(top, maxTop()),
      set: (v: number) => {
        writes += 1;
        top = Math.max(0, Math.min(v, maxTop()));
      },
    },
  });
  const observers: Array<{ report: () => void; targets: Element[]; live: boolean }> = [];
  class Observer {
    private readonly entry: (typeof observers)[number];
    constructor(callback: () => void) {
      this.entry = { report: callback, targets: [], live: true };
      observers.push(this.entry);
    }
    observe(target: Element): void {
      this.entry.targets.push(target);
    }
    disconnect(): void {
      this.entry.live = false;
    }
  }
  (globalThis as Record<string, unknown>).ResizeObserver = Observer;
  try {
    const { rerender } = render(createElement(Thread, { chatId: 'A', isLoaded: true }));
    const el = screen.getByTestId('thread');
    const watching = () => observers.filter(observer => observer.live && observer.targets.includes(el));
    assert.equal(watching().length, 1, 'nothing watches the size of the thread');
    assert.equal(el.scrollTop, maxTop());
    fireEvent.scroll(el);

    // An observer first reports the box as it is: nothing changed, so nothing is written.
    const before = writes;
    watching()[0].report();
    assert.equal(writes, before, 'the first report of the observer moved the thread');

    // The draft takes two more lines: 40px less for the thread, which is that far from its bottom now.
    client -= 40;
    assert.equal(LOADED_HEIGHT - client - el.scrollTop, 40);
    watching()[0].report();
    assert.equal(el.scrollTop, maxTop(), 'the newest message went under the composer');
    fireEvent.scroll(el); // the event of that write, which is not the reader leaving the bottom

    client -= 60;
    watching()[0].report();
    assert.equal(el.scrollTop, maxTop(), 'the thread followed its box once only');
    fireEvent.scroll(el);

    // A banner closes as the draft takes three more lines, in one commit. The layout the composer forces while it
    // measures its field clamps the thread to the taller box, and the event of that clamp is handled before the
    // observer reports: it is not the reader leaving the bottom.
    client += 170;
    top = maxTop();
    client -= 66;
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, maxTop(), 'the clamp of a box that grew and shrank left the thread above its bottom');
    watching()[0].report();
    client -= 20;
    watching()[0].report();
    assert.equal(el.scrollTop, maxTop(), 'that clamp was taken for the reader leaving the bottom');
    fireEvent.scroll(el);

    // The reader goes back in the thread: their offset from the top is theirs, whatever the box does.
    el.scrollTop = 3000;
    fireEvent.scroll(el);
    client += 100;
    watching()[0].report();
    assert.equal(el.scrollTop, 3000, 'a reader further back was taken to the bottom');

    // A chat that is still loading shows a spinner: there is no bottom to keep.
    el.scrollTop = maxTop();
    fireEvent.scroll(el);
    rerender(createElement(Thread, { chatId: 'B', isLoaded: false }));
    assert.equal(watching().length, 1, 'the observer of the chat that was left is still reporting');
    const loading = writes;
    client -= 40;
    watching()[0].report();
    assert.equal(writes, loading, 'a thread that has not rendered was scrolled');

    cleanup();
    assert.equal(observers.filter(observer => observer.live).length, 0, 'an observer outlived the thread');
  } finally {
    Reflect.deleteProperty(globalThis, 'ResizeObserver');
    for (const key of ['scrollHeight', 'clientHeight', 'scrollTop'] as const) {
      if (saved[key]) Object.defineProperty(proto, key, saved[key]);
      else delete (proto as unknown as Record<string, unknown>)[key];
    }
  }
});

// An older page lands above the reader. Previews that swap in BELOW the reader while it is in flight grow
// the thread but move nothing on screen, so holding the reader by the thread's height delta dragged them
// down the thread by those pixels. The reader is held by the message they were on.
test('an older page holds the reader by their message, not by every pixel the thread grew', async () => {
  const { render, screen, cleanup } = rtl;
  cleanup();
  const top = { value: 0 };
  // Content-coordinate tops of the three messages the thread holds; the viewport shows 400px of them.
  const messageTops = new Map<string, number>([
    ['m1', 100],
    ['m2', 500],
    ['m3', 900],
  ]);
  let ids = ['m1', 'm2', 'm3'];
  let height = 1300;
  const proto = window.HTMLDivElement.prototype;
  const saved = Object.getOwnPropertyDescriptors(proto);
  const rectSaved = window.Element.prototype.getBoundingClientRect;
  Object.defineProperties(proto, {
    scrollHeight: { configurable: true, get: () => height },
    clientHeight: { configurable: true, get: () => CLIENT_HEIGHT },
    scrollTop: {
      configurable: true,
      get: () => top.value,
      set: (v: number) => {
        top.value = Math.max(0, Math.min(v, height - CLIENT_HEIGHT));
      },
    },
  });
  window.Element.prototype.getBoundingClientRect = function (this: Element) {
    const content = messageTops.get(this.getAttribute('data-id') ?? '');
    const y = content === undefined ? 0 : content - top.value;
    return { top: y, bottom: y + 300, left: 0, right: 0, width: 0, height: 300, x: 0, y } as DOMRect;
  };

  const request: MutableRefObject<(() => void) | null> = { current: null };
  function Older({ fetching }: { fetching: boolean }) {
    const { containerRef, onOlderMessagesRequested } = useChatScrollPosition('A', true, fetching);
    useEffect(() => {
      request.current = onOlderMessagesRequested;
    });
    return createElement(
      'div',
      { ref: containerRef, 'data-testid': 'thread' },
      ids.map(id => createElement('div', { key: id, 'data-id': id, 'data-scroll-anchor': id })),
    );
  }

  try {
    const { rerender } = render(createElement(Older, { fetching: false }));
    const el = screen.getByTestId('thread');
    // The reader is on m2 (500..800 in content, the viewport 400..800), 100px below the container's top.
    top.value = 400;
    request.current?.();
    rerender(createElement(Older, { fetching: true }));

    // A 230px preview swaps in below m3 while the page is out, on a commit of its own before the page lands.
    // Nothing is applied for it, and it must not use up what is owed to the page.
    height += 230;
    rerender(createElement(Older, { fetching: true }));
    assert.equal(el.scrollTop, 400, 'a commit while the page was out moved the reader');

    // The page lands: 2000px of history above.
    ids = ['page', ...ids];
    for (const [id, y] of [...messageTops]) messageTops.set(id, y + 2000);
    height += 2000;
    rerender(createElement(Older, { fetching: false }));

    assert.equal(el.scrollTop, 400 + 2000, 'the reader moved by more or less than the history above them');
  } finally {
    for (const key of ['scrollHeight', 'clientHeight', 'scrollTop'] as const) {
      if (saved[key]) Object.defineProperty(proto, key, saved[key]);
      else delete (proto as unknown as Record<string, unknown>)[key];
    }
    window.Element.prototype.getBoundingClientRect = rectSaved;
  }
});

// The reader's own scrolling while a page is in flight is not the content moving: it must survive the
// landing, and a reader who jumped to the bottom must still be at the bottom, now of the taller thread.
for (const scenario of [
  { name: 'scrolls down 300px', scrollTo: 700, expected: 700 + 2000 },
  { name: 'is carried to the top by momentum', scrollTo: 0, expected: 0 + 2000 },
  { name: 'jumps to the bottom', scrollTo: 900, expected: 900 + 2000 },
]) {
  test(`an older page keeps a position the reader moved to while it was in flight: ${scenario.name}`, async () => {
    const { render, screen, cleanup } = rtl;
    cleanup();
    const top = { value: 0 };
    const messageTops = new Map<string, number>([
      ['m1', 100],
      ['m2', 500],
      ['m3', 900],
    ]);
    let ids = ['m1', 'm2', 'm3'];
    let height = 1300;
    const proto = window.HTMLDivElement.prototype;
    const saved = Object.getOwnPropertyDescriptors(proto);
    const rectSaved = window.Element.prototype.getBoundingClientRect;
    Object.defineProperties(proto, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, get: () => CLIENT_HEIGHT },
      scrollTop: {
        configurable: true,
        get: () => top.value,
        set: (v: number) => {
          top.value = Math.max(0, Math.min(v, height - CLIENT_HEIGHT));
        },
      },
    });
    window.Element.prototype.getBoundingClientRect = function (this: Element) {
      const content = messageTops.get(this.getAttribute('data-id') ?? '');
      const y = content === undefined ? 0 : content - top.value;
      return { top: y, bottom: y + 300, left: 0, right: 0, width: 0, height: 300, x: 0, y } as DOMRect;
    };
    const request: MutableRefObject<(() => void) | null> = { current: null };
    function Older({ fetching }: { fetching: boolean }) {
      const { containerRef, onOlderMessagesRequested } = useChatScrollPosition('A', true, fetching);
      useEffect(() => {
        request.current = onOlderMessagesRequested;
      });
      return createElement(
        'div',
        { ref: containerRef, 'data-testid': 'thread' },
        ids.map(id => createElement('div', { key: id, 'data-id': id, 'data-scroll-anchor': id })),
      );
    }
    try {
      const { rerender } = render(createElement(Older, { fetching: false }));
      const el = screen.getByTestId('thread');
      top.value = 80; // near the top, where an older page is requested
      request.current?.();
      rerender(createElement(Older, { fetching: true }));

      // The reader moves while the page is out, then it lands with 2000px of history above.
      top.value = scenario.scrollTo;
      ids = ['page', ...ids];
      for (const [id, y] of [...messageTops]) messageTops.set(id, y + 2000);
      height += 2000;
      rerender(createElement(Older, { fetching: false }));

      assert.equal(el.scrollTop, scenario.expected, `the reader ended at ${el.scrollTop}`);
    } finally {
      for (const key of ['scrollHeight', 'clientHeight', 'scrollTop'] as const) {
        if (saved[key]) Object.defineProperty(proto, key, saved[key]);
        else delete (proto as unknown as Record<string, unknown>)[key];
      }
      window.Element.prototype.getBoundingClientRect = rectSaved;
    }
  });
}

// ── Live messages and the per-chat position memory ───────────────────────────
// One container whose geometry the test drives: `height` is what its content measures and `top` what a
// browser would report, clamped to the content.

type Geometry = { height: number; top: number };

function installGeometry(state: Geometry): () => void {
  const maxTop = () => Math.max(0, state.height - CLIENT_HEIGHT);
  const proto = window.HTMLDivElement.prototype;
  const saved = Object.getOwnPropertyDescriptors(proto);
  Object.defineProperties(proto, {
    scrollHeight: { configurable: true, get: () => state.height },
    clientHeight: { configurable: true, get: () => CLIENT_HEIGHT },
    scrollTop: {
      configurable: true,
      get: () => Math.min(state.top, maxTop()),
      set: (v: number) => {
        state.top = Math.max(0, Math.min(v, maxTop()));
      },
    },
  });
  return () => {
    for (const key of ['scrollHeight', 'clientHeight', 'scrollTop'] as const) {
      if (saved[key]) Object.defineProperty(proto, key, saved[key]);
      else delete (proto as unknown as Record<string, unknown>)[key];
    }
  };
}

// What the last commit's hook call returned: the callbacks a page would hand to its components.
const hookRef: MutableRefObject<ReturnType<typeof useChatScrollPosition> | null> = { current: null };
const hook = (): ReturnType<typeof useChatScrollPosition> =>
  hookRef.current as ReturnType<typeof useChatScrollPosition>;

function Probe({
  chatId,
  loaded = chatId !== null,
  fetching = false,
}: {
  chatId: string | null;
  loaded?: boolean;
  fetching?: boolean;
}) {
  const result = useChatScrollPosition(chatId, loaded, fetching);
  useEffect(() => {
    hookRef.current = result;
  });
  // An image that is still to load, as jsdom leaves any that has a source.
  const image = createElement('img', { ref: result.measureMedia, src: 'image.png' });
  return createElement('div', { ref: result.containerRef, 'data-testid': 'thread' }, image);
}

const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

/** The reader moves the thread: the position changes, then the browser reports it. */
function readerScrollsTo(el: HTMLElement, top: number): void {
  el.scrollTop = top;
  rtl.fireEvent.scroll(el);
}

/**
 * A live message of `rowPx` the way the Chats page delivers one: announced to the hook while the thread
 * still has the height it had, then committed, then a frame.
 */
async function liveMessage(
  state: Geometry,
  rerender: (ui: ReturnType<typeof createElement>) => void,
  direction: 'incoming' | 'outgoing',
  rowPx: number,
  chatId = 'A',
): Promise<void> {
  hook().onMessageAppended(direction);
  state.height += rowPx;
  rerender(createElement(Probe, { chatId }));
  await nextFrame();
}

test('a chat left at the bottom comes back at its newest message when more arrived while the reader was elsewhere', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000);
    readerScrollsTo(el, g.height - CLIENT_HEIGHT); // the reader leaves A at its bottom

    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);
    g.height = 5200; // while they read B, two messages reached A's cached thread
    rerender(createElement(Probe, { chatId: 'A' }));
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'chat A came back above the messages that arrived');
  } finally {
    restore();
  }
});

test('a chat left at the bottom comes back at the bottom after live messages followed it', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el); // the event for the write that opened the chat at its bottom
    // The reader goes up a little and back down, so the position is remembered by genuine scrolls.
    readerScrollsTo(el, 3000);
    readerScrollsTo(el, g.height - CLIENT_HEIGHT);

    await liveMessage(g, rerender, 'incoming', 300);
    await liveMessage(g, rerender, 'incoming', 300);
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'the thread did not follow the live messages');

    g.height = 4600; // chat B has a thread of its own
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);
    g.height = 5200; // chat A again, its cached thread holding both messages
    rerender(createElement(Probe, { chatId: 'A' }));
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'chat A came back above its newest messages');
  } finally {
    restore();
  }
});

// Between the pin threshold (24px) and the follow threshold (100px) the reader is not pinned but a live message
// still scrolls the thread, and the position remembered for the chat is then the one before the message.
test('a chat left just above the bottom comes back at the bottom after a live message followed it', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, g.height - CLIENT_HEIGHT - 60);

    await liveMessage(g, rerender, 'incoming', 300);
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'the thread did not follow the live message');

    g.height = 4600;
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);
    g.height = 4900;
    rerender(createElement(Probe, { chatId: 'A' }));
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'chat A came back above its newest message');
  } finally {
    restore();
  }
});

test('a chat left mid-thread comes back where the reader left it', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000);

    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);
    rerender(createElement(Probe, { chatId: 'A' }));
    assert.equal(el.scrollTop, 3000);
  } finally {
    restore();
  }
});

test('a chat that goes on under another id keeps the reader where they are, at its end or further back', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000);
    hook().keepPlaceAs('B');
    rerender(createElement(Probe, { chatId: 'B' }));
    assert.equal(el.scrollTop, 3000, 'the reader was taken to the newest message');

    // At the end of the thread they stay there, whatever place an earlier visit left in the other one.
    readerScrollsTo(el, g.height - CLIENT_HEIGHT);
    hook().keepPlaceAs('A');
    rerender(createElement(Probe, { chatId: 'A' }));
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'the reader was taken away from the newest message');
  } finally {
    restore();
  }
});

// ── Which scroll events are the reader's ─────────────────────────────────────
// A browser reports at most one scroll event per frame, however many writes the frame held, and reports the
// clamp a content swap causes as one too. None of that is the reader moving the thread.

test('a restore keeps its pending position through the scroll event the content swap raised', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000); // the reader's spot in A
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);
    readerScrollsTo(el, 4200); // B is left at its bottom

    // Back to A, whose images have not decoded: the cached thread is short, so the browser clamps the offset B
    // left and reports it. The restore write finds the thread already there and moves nothing.
    g.height = 2000;
    rerender(createElement(Probe, { chatId: 'A' }));
    fireEvent.scroll(el);

    g.height = 4600; // the images decode
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 3000, 'the saved spot was lost to the clamp');
  } finally {
    restore();
  }
});

test('decodes that share a frame do not turn their one scroll event into the reader scrolling', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000);
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);
    readerScrollsTo(el, 300);

    g.height = 2000; // A again, its images not decoded
    rerender(createElement(Probe, { chatId: 'A' }));
    fireEvent.scroll(el);

    // Two images decode in one frame. The first write moves the thread; the second finds it where the first
    // left it. The browser reports the frame as a single event.
    g.height = 3200;
    hook().onMediaLoad();
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 2800);
    fireEvent.scroll(el);

    g.height = 4600; // the rest decode
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 3000, "the saved spot was lost to the frame's scroll event");
  } finally {
    restore();
  }
});

test('a reader scrolling back to where a pin left the thread is still the reader', async () => {
  const { render, screen, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 4200 }; // already at the bottom, so the opening pin moves nothing
  const restore = installGeometry(g);
  try {
    render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    readerScrollsTo(el, 3000);
    readerScrollsTo(el, 4200); // exactly where the pin left it: the reader's scroll, which pins the thread again

    g.height = 4900; // an image decodes below
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 4500, 'a reader at the bottom was not kept there');
  } finally {
    restore();
  }
});

// ── Following a live message ─────────────────────────────────────────────────
// The Chats page announces a message when it writes it to the cache, and the row reaches the DOM after the cache
// notifies its observers and React renders, which a frame can overtake.

test('a live message is followed by the commit that adds its row, even when a frame ran first', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);

    hook().onMessageAppended('incoming');
    await nextFrame(); // a frame lands before the commit: the thread has not grown yet
    rerender(createElement(Probe, { chatId: 'A' })); // so does a commit of something else, the sidebar
    g.height += 300;
    rerender(createElement(Probe, { chatId: 'A' })); // the row
    await nextFrame();
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'the newest message was left below the fold');
  } finally {
    restore();
  }
});

test('a reader who scrolled away before the row was committed is not pulled back down', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);

    hook().onMessageAppended('incoming');
    readerScrollsTo(el, 3000);
    await nextFrame();
    g.height += 300;
    rerender(createElement(Probe, { chatId: 'A' }));
    await nextFrame();
    assert.equal(el.scrollTop, 3000, 'the reader was taken to the bottom');
  } finally {
    restore();
  }
});

test('a message announced in a chat that was left before its row committed pins nothing in the next chat', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);
    readerScrollsTo(el, 4140); // the spot the reader left in B, just above its bottom
    rerender(createElement(Probe, { chatId: 'A' }));
    fireEvent.scroll(el);

    hook().onMessageAppended('incoming');
    rerender(createElement(Probe, { chatId: 'B' })); // the reader goes back to B before the row lands
    fireEvent.scroll(el);
    g.height += 300; // B's thread grows for a reason of its own
    rerender(createElement(Probe, { chatId: 'B' }));
    await nextFrame();
    assert.equal(el.scrollTop, 4140, "the other chat's message moved the reader's spot in B");
  } finally {
    restore();
  }
});

test('a message the reader is far from the bottom of leaves their position alone', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1000);

    await liveMessage(g, rerender, 'incoming', 300);
    assert.equal(el.scrollTop, 1000);
  } finally {
    restore();
  }
});

test('a message the reader sent always scrolls the thread to it', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1000);

    await liveMessage(g, rerender, 'outgoing', 300);
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT);
  } finally {
    restore();
  }
});

test('a message announced while its chat is still loading does not override where the chat opens', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000); // the spot the reader left in A
    rerender(createElement(Probe, { chatId: null }));

    // A is opened again from a cold cache: a spinner, then the thread. The message arrives in between.
    g.height = CLIENT_HEIGHT;
    rerender(createElement(Probe, { chatId: 'A', loaded: false }));
    hook().onMessageAppended('incoming');
    g.height = 4900;
    rerender(createElement(Probe, { chatId: 'A', loaded: true }));
    await nextFrame();
    assert.equal(el.scrollTop, 3000, 'the message took the reader from the spot they left');
  } finally {
    restore();
  }
});

// A chat dropped from the cache reopens with a spinner, and the composer is live meanwhile: what the reader sends then
// lands with the first page, and the chat opens on it rather than on the spot they left.
test('a message the reader sends while a chat with a saved spot loads opens the chat at it', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000); // the spot the reader left in A
    rerender(createElement(Probe, { chatId: null }));

    g.height = CLIENT_HEIGHT;
    rerender(createElement(Probe, { chatId: 'A', loaded: false }));
    hook().onMessageAppended('outgoing');
    g.height = 4900; // the first page, with the message sent meanwhile
    rerender(createElement(Probe, { chatId: 'A', loaded: true }));
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'the message the reader sent was left below the fold');

    rerender(createElement(Probe, { chatId: 'B' })); // the reader leaves A at its bottom
    fireEvent.scroll(el);
    rerender(createElement(Probe, { chatId: 'A' }));
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'A reopened at the old spot instead of at the bottom');
  } finally {
    restore();
  }
});

test('a message sent in a loading chat the reader then left does not move the next chat', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'B' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1000); // the spot the reader left in B
    rerender(createElement(Probe, { chatId: null }));

    g.height = CLIENT_HEIGHT;
    rerender(createElement(Probe, { chatId: 'A', loaded: false }));
    hook().onMessageAppended('outgoing');
    g.height = 4600;
    rerender(createElement(Probe, { chatId: 'B' })); // the reader opens B before A has loaded
    assert.equal(el.scrollTop, 1000, 'B did not open at the spot the reader left');
  } finally {
    restore();
  }
});

// ── Media decoding ───────────────────────────────────────────────────────────
// Media has no box before it decodes, so a thread grows after it was positioned.

test('a saved position is applied again on each decode until the reader scrolls', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000);
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);

    g.height = 2000; // back to A before its media has decoded: the thread is short, and the spot out of reach
    rerender(createElement(Probe, { chatId: 'A' }));
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, 1600);

    g.height = 2600; // the first decodes: the spot is still out of reach
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 2200);
    fireEvent.scroll(el);

    g.height = 4600; // the rest: the spot is reached
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 3000);
    fireEvent.scroll(el);

    readerScrollsTo(el, 2000); // the reader moves: the spot is theirs to leave
    g.height = 4900;
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 2000, 'a decode took the reader back to the spot they left');
  } finally {
    restore();
  }
});

test('a thread pinned to the bottom stays there as media decodes, until the reader scrolls away', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, 4200);

    g.height = 5000;
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 4600, 'a decode left the newest message below the fold');
    fireEvent.scroll(el);

    readerScrollsTo(el, 3000);
    g.height = 5400;
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 3000, 'a decode pulled a reader who scrolled up back to the bottom');
  } finally {
    restore();
  }
});

// The echo of a send can add its row before the answer replaces the placeholder, and the thread then shrinks under a
// reader pinned to its bottom: the browser clamps scrollTop and reports the clamp as a scroll. An image that decodes in
// that frame grows the thread before the event is handled, so the clamp reads as a position above the bottom.
for (const scenario of [
  { name: 'in the frame of the echo', frameAfterEcho: false },
  { name: 'a frame after the echo', frameAfterEcho: true },
]) {
  test(`a send whose placeholder is dropped ${scenario.name} keeps the reader pinned through a decode`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const g: Geometry = { height: 4600, top: 0 };
    const restore = installGeometry(g);
    try {
      const { rerender } = render(createElement(Probe, { chatId: 'A' }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);

      await liveMessage(g, rerender, 'outgoing', 300); // the placeholder
      fireEvent.scroll(el);
      hook().onMessageAppended('incoming'); // the echo, under the id the answer will bring
      g.height += 300;
      rerender(createElement(Probe, { chatId: 'A' }));
      if (scenario.frameAfterEcho) {
        fireEvent.scroll(el);
        await nextFrame();
      }
      g.height -= 300; // the answer drops the placeholder, and the browser clamps
      g.top = Math.min(g.top, g.height - CLIENT_HEIGHT);
      rerender(createElement(Probe, { chatId: 'A' }));
      g.height += 500; // an image near the bottom decodes in the same frame
      hook().onMediaLoad();
      fireEvent.scroll(el); // the frame: its one scroll event, then the decode's re-pin
      await nextFrame();
      assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'the reader who sent was left above the bottom');
    } finally {
      restore();
    }
  });
}

// Only a clamp is the thread's own: a commit can also land between the reader moving the thread and the event that
// reports it, and that event is still the reader's.
for (const scenario of [
  { name: 'up from the bottom', from: 'bottom', to: 3000 },
  { name: 'down to the bottom', from: 3000, to: 'bottom' },
] as const) {
  test(`a scroll ${scenario.name} that a commit overtakes is still the reader's`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const g: Geometry = { height: 4600, top: 0 };
    const restore = installGeometry(g);
    try {
      const { rerender } = render(createElement(Probe, { chatId: 'A' }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, scenario.from === 'bottom' ? g.height - CLIENT_HEIGHT : scenario.from);

      el.scrollTop = scenario.to === 'bottom' ? g.height - CLIENT_HEIGHT : scenario.to; // the reader moves
      rerender(createElement(Probe, { chatId: 'A' })); // something else commits before the frame
      fireEvent.scroll(el); // the frame reports the move
      const reader = el.scrollTop;
      g.height += 400; // an image decodes below
      hook().onMediaLoad();
      await nextFrame();
      const expected = scenario.to === 'bottom' ? g.height - CLIENT_HEIGHT : reader;
      assert.equal(el.scrollTop, expected, `the reader ended at ${el.scrollTop}`);
    } finally {
      restore();
    }
  });
}

// The container is reused across chats, so a decode's frame that runs after a switch must not act on the chat entered.
test('a decode in the chat being left does not put the chat entered in the same frame at the spot of the one left', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000); // the reader's spot in A
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);
    readerScrollsTo(el, 1000); // and in B
    rerender(createElement(Probe, { chatId: 'A' })); // back in A, its restore pending
    fireEvent.scroll(el);

    hook().onMediaLoad(); // an image of A decodes; its re-apply waits for the frame
    rerender(createElement(Probe, { chatId: 'B' })); // the reader opens B before that frame
    await nextFrame();
    assert.equal(el.scrollTop, 1000, 'B was put at the spot saved for A');
  } finally {
    restore();
  }
});

test('a decode in a chat pinned to its bottom does not erase the saved spot of the chat entered in the same frame', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);
    readerScrollsTo(el, 1000); // the reader's spot in B
    rerender(createElement(Probe, { chatId: 'A' })); // A opens at its bottom, pinned
    fireEvent.scroll(el);

    hook().onMediaLoad(); // an image of A decodes; its re-pin waits for the frame
    g.height = CLIENT_HEIGHT; // B was dropped from the cache: a spinner while it loads
    rerender(createElement(Probe, { chatId: 'B', loaded: false }));
    await nextFrame();
    g.height = 4600;
    rerender(createElement(Probe, { chatId: 'B', loaded: true }));
    assert.equal(el.scrollTop, 1000, `B opened at ${el.scrollTop}, not at the reader's spot`);
  } finally {
    restore();
  }
});

// A chat comes back at its saved spot while its media has not decoded: the short thread clamps the write, so it reads
// as at the bottom. A live message announced in that window is not the reader following the conversation.
test('a live message in the decode window of a restored chat does not erase the saved spot', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000); // the reader's spot in A
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);

    g.height = 2000; // back to A before its media has decoded: the write clamps
    rerender(createElement(Probe, { chatId: 'A' }));
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, 1600);

    hook().onMessageAppended('incoming');
    g.height = 2070;
    rerender(createElement(Probe, { chatId: 'A' })); // its row commits

    g.height = 4670; // the media decodes and the saved spot is reached
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 3000, 'the decode did not return the reader to the saved spot');
    fireEvent.scroll(el);

    rerender(createElement(Probe, { chatId: 'B' })); // the reader leaves again without scrolling
    fireEvent.scroll(el);
    rerender(createElement(Probe, { chatId: 'A' }));
    assert.equal(el.scrollTop, 3000, `A reopened at ${el.scrollTop}, not at the spot the reader was reading`);
  } finally {
    restore();
  }
});

// The reader's own send is an explicit act: it scrolls to the new row even in a chat that came back at its saved spot
// and is still waiting for its media. The row is where they are now, so the spot is not theirs to be put back on.
test('a message the reader sends in a chat reopened at its saved spot scrolls to it, and no decode takes them back', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 3000); // the reader's spot in A
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);
    rerender(createElement(Probe, { chatId: 'A' })); // back at the spot, the restore still pending
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, 3000);

    await liveMessage(g, rerender, 'outgoing', 300);
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'the sent message was left below the fold');
    fireEvent.scroll(el);

    g.height += 400; // an image decodes
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'a decode took the reader back to the saved spot');
    fireEvent.scroll(el);

    rerender(createElement(Probe, { chatId: 'B' })); // the reader leaves A at its bottom
    fireEvent.scroll(el);
    rerender(createElement(Probe, { chatId: 'A' }));
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'A reopened at the old spot instead of at the bottom');
  } finally {
    restore();
  }
});

// ── Older pages landing under a position the memory holds ────────────────────

// The echo of a send from the page can reach it after the composer reconciled its placeholder: the cache write
// merges into the existing row, the thread does not grow, and the follow the announcement armed has no commit to
// meet. The page that lands next is not that message.
test('a message announced without growing the thread does not pin the reader when an older page lands', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);

    hook().onMessageAppended('incoming');
    rerender(createElement(Probe, { chatId: 'A' })); // its commit: the thread did not grow
    await nextFrame();

    readerScrollsTo(el, 50); // the reader goes to the top to read back
    hook().onOlderMessagesRequested();
    rerender(createElement(Probe, { chatId: 'A', fetching: true }));
    g.height += 4600; // the page lands above them
    rerender(createElement(Probe, { chatId: 'A', fetching: false }));
    await nextFrame();
    assert.equal(el.scrollTop, 50 + 4600, 'the landing page took the reader to the bottom');
  } finally {
    restore();
  }
});

// An older page lands under a reader who jumped to the bottom while it was in flight. The landing holds them there,
// and where it leaves them is the bottom only until something arrives below.
test('a chat left at the bottom after an older page landed under the reader comes back at the bottom', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 50); // near the top: an older page is asked for
    hook().onOlderMessagesRequested();
    rerender(createElement(Probe, { chatId: 'A', fetching: true }));
    readerScrollsTo(el, g.height - CLIENT_HEIGHT); // the reader jumps to the bottom while it is out
    g.height += 4600; // the page lands above them
    rerender(createElement(Probe, { chatId: 'A', fetching: false }));
    await nextFrame();
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'the landing did not hold the reader at the bottom');
    fireEvent.scroll(el);

    rerender(createElement(Probe, { chatId: 'B' })); // the reader leaves A at its bottom
    fireEvent.scroll(el);
    g.height += 200; // two messages reach A's cached thread meanwhile
    rerender(createElement(Probe, { chatId: 'A' }));
    assert.equal(el.scrollTop, g.height - CLIENT_HEIGHT, 'A reopened above the messages that arrived');
  } finally {
    restore();
  }
});

// A chat comes back at a saved spot near the top of its loaded history. The restore stays pending until the reader
// scrolls. An older page lands and holds the reader on their message, and a decode after it must not take them back
// to the offset from before the page, which is now the top of what landed.
test('a decode after an older page landed does not apply the saved spot from before the page', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 0); // the reader leaves A at the top of its loaded history
    rerender(createElement(Probe, { chatId: 'B' }));
    fireEvent.scroll(el);

    g.height = 2000; // back to A, its media not decoded
    rerender(createElement(Probe, { chatId: 'A' }));
    fireEvent.scroll(el); // the restore wrote 0
    hook().onOlderMessagesRequested(); // the thread asks for an older page by itself
    rerender(createElement(Probe, { chatId: 'A', fetching: true }));
    g.height += 3000; // the page lands
    rerender(createElement(Probe, { chatId: 'A', fetching: false }));
    await nextFrame();
    assert.equal(el.scrollTop, 3000, 'the landing did not hold the reader on their message');
    fireEvent.scroll(el);

    g.height += 600; // the media decodes
    hook().onMediaLoad();
    await nextFrame();
    assert.equal(el.scrollTop, 3000, 'a decode took the reader above the page they were held on');
  } finally {
    restore();
  }
});

// ── A thread of message rows ─────────────────────────────────────────────────
// Rows laid out top to bottom in the container, each an anchor; a row may hold an image, which the test grows as it
// decodes, under its text or (imgFirst) above it. Positions are what a browser would report for them at the current
// scrollTop.

type Row = {
  id: string;
  h: number;
  img?: number;
  as?: 'video' | 'preview';
  anchor?: false;
  imgFirst?: true;
  wa?: string;
};
type Thread = { rows: Row[]; top: number; client?: number };

const rowsHeight = (t: Thread) => t.rows.reduce((sum, r) => sum + r.h + (r.img ?? 0), 0);
const rowsMax = (t: Thread) => Math.max(0, rowsHeight(t) - (t.client ?? CLIENT_HEIGHT));
const textRows = (prefix: string, n: number, h = 100): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, h }));

function installRows(t: Thread): () => void {
  const proto = window.HTMLDivElement.prototype;
  const saved = Object.getOwnPropertyDescriptors(proto);
  const rectSaved = window.Element.prototype.getBoundingClientRect;
  Object.defineProperties(proto, {
    scrollHeight: { configurable: true, get: () => rowsHeight(t) },
    clientHeight: { configurable: true, get: () => t.client ?? CLIENT_HEIGHT },
    scrollTop: {
      configurable: true,
      get: () => Math.min(t.top, rowsMax(t)),
      set: (v: number) => {
        t.top = Math.max(0, Math.min(v, rowsMax(t)));
      },
    },
  });
  const box = (y: number, h: number) =>
    ({ top: y, bottom: y + h, left: 0, right: 0, width: 0, height: h, x: 0, y }) as DOMRect;
  window.Element.prototype.getBoundingClientRect = function (this: Element) {
    const id = this.getAttribute('data-id') ?? this.getAttribute('data-img');
    let y = -Math.min(t.top, rowsMax(t));
    for (const r of t.rows) {
      if (r.id === id)
        return this.hasAttribute('data-img') ? box(y + (r.imgFirst ? 0 : r.h), r.img ?? 0) : box(y, r.h + (r.img ?? 0));
      y += r.h + (r.img ?? 0);
    }
    return box(0, CLIENT_HEIGHT); // the container
  };
  return () => {
    for (const key of ['scrollHeight', 'clientHeight', 'scrollTop'] as const) {
      if (saved[key]) Object.defineProperty(proto, key, saved[key]);
      else delete (proto as unknown as Record<string, unknown>)[key];
    }
    window.Element.prototype.getBoundingClientRect = rectSaved;
  };
}

function RowsProbe({ chatId, rows, fetching = false }: { chatId: string; rows: Row[]; fetching?: boolean }) {
  const result = useChatScrollPosition(chatId, rows.length > 0, fetching);
  useEffect(() => {
    hookRef.current = result;
  });
  return createElement(
    'div',
    { ref: result.containerRef, 'data-testid': 'thread' },
    rows.map(r =>
      createElement(
        'div',
        {
          key: r.id,
          'data-id': r.id,
          'data-wa-message-id': r.wa,
          ...(r.anchor === false ? {} : { 'data-scroll-anchor': r.id }),
        },
        r.img === undefined
          ? null
          : r.as === 'preview' // of an archived image, which is drawn once it is fetched
            ? createElement('div', { 'aria-busy': 'true' })
            : createElement(r.as ?? 'img', { ref: result.measureMedia, 'data-img': r.id, src: 'image.png' }),
      ),
    ),
  );
}

// The reader sends while an older page is out, and the page lands in the commit that adds their row: what they sent
// is where they are taken, not the message the page holds them on.
test('a message the reader sends while an older page is out is followed when the page lands with its row', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 50); // near the top: an older page is asked for
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

    hook().onMessageAppended('outgoing');
    t.rows = [...textRows('p', 10), ...t.rows, { id: 'own', h: 100 }];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, rowsMax(t), 'the message the reader sent was left below the fold');
  } finally {
    restore();
  }
});

// The page reports itself as out a turn after it was asked for: whatever the page commits for before that is not it.
test('a commit before the older page is reported as out does not end the wait for it', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 50);
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));

    hook().onMessageAppended('outgoing');
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.rows = [...textRows('p', 10), ...t.rows, { id: 'own', h: 100 }];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, rowsMax(t), 'the message the reader sent was left below the fold');
  } finally {
    restore();
  }
});

// A follow the thread never consumed (the message was announced but added no row) is not the reader's: it must not
// take them to the bottom when a page lands under them later, whichever way the message went.
test('a message announced before the reader went back for history does not pin them when the page lands', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    hook().onMessageAppended('outgoing');
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows })); // no row was added
    await nextFrame();

    readerScrollsTo(el, 50);
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.rows = [...textRows('p', 10), ...t.rows];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 50 + 1000, 'the landing page took the reader to the bottom');
  } finally {
    restore();
  }
});

// The thread is reused across chats, and a page asked for in one chat is not cancelled when the reader leaves it: it
// lands after they come back, above the message the restore put them on.
for (const scenario of [
  { name: 'from a chat with no page out', otherFetching: false },
  { name: 'from a chat whose own page is out', otherFetching: true },
]) {
  test(`an older page that lands after the reader came back ${scenario.name} holds them on their message`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    const restore = installRows(t);
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, 50); // near the top: an older page is asked for
      hook().onOlderMessagesRequested();
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

      const rowsOfA = t.rows;
      t.rows = textRows('b', 30); // the reader opens B before the page lands
      rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows, fetching: scenario.otherFetching }));
      fireEvent.scroll(el);
      t.rows = rowsOfA; // and comes back to A, its page still out
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      fireEvent.scroll(el);
      assert.equal(el.scrollTop, 50, 'A did not reopen where the reader left it');
      t.rows = [...rowsOfA, { id: 'live', h: 100 }]; // a message far below the reader while the page is out
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

      t.rows = [...textRows('p', 10), ...t.rows]; // the page lands: 1000px above the reader
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      assert.equal(el.scrollTop, 50 + 1000, 'the reader was left on the top of the page that landed');
    } finally {
      restore();
    }
  });
}

// The page can also land while the reader is still in the other chat, so it is never seen landing: it is above the
// offset saved for the chat when they come back, and so is everything that offset was measured against.
test('an older page that lands while the reader is in another chat reopens the chat on the message they left', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 50); // near the top: an older page is asked for
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

    const rowsOfA = [...textRows('p', 10), ...t.rows]; // the page lands while the reader is in B: 1000px above
    t.rows = textRows('b', 30);
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
    fireEvent.scroll(el);
    t.rows = rowsOfA;
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, 50 + 1000, 'A reopened on the page that landed instead of the message the reader left');

    // Out and back again without scrolling: the same message, not the offset from before the page.
    t.rows = textRows('b', 30);
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
    fireEvent.scroll(el);
    t.rows = rowsOfA;
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, 50 + 1000, 'the second return went back to the offset from before the page');
  } finally {
    restore();
  }
});

// The rows of that page mount when the chat is shown again, so their images decode after the restore: each one is above
// the reader, and the restore waiting for media holds them through it.
test('an image in a page that landed while the reader was away decodes after they came back without moving them', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 50);
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

    const page = textRows('p', 10);
    page[2] = { id: 'p2', h: 100, img: 0 };
    const rowsOfA = [...page, ...t.rows];
    t.rows = textRows('b', 30);
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
    fireEvent.scroll(el);
    t.rows = rowsOfA;
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    fireEvent.scroll(el);

    t.rows[2] = { id: 'p2', h: 100, img: 300 }; // the page's image decodes
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="p2"]') });
    await nextFrame();
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, 50 + 1000 + 300, 'the image in the page pushed the reader off their message');
  } finally {
    restore();
  }
});

// The chat's history was fetched again from its newest page while the reader was away, and its first rows are gone.
for (const [where, gone, top] of [
  ['on the message they left', 10, 1000],
  ['on the first one left when that message is gone too', 25, 1],
] as const) {
  test(`a chat whose first rows are gone when the reader comes back reopens ${where}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    const restore = installRows(t);
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, 2000);
      t.rows = textRows('b', 30);
      rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
      fireEvent.scroll(el);
      t.rows = textRows('a', 46).slice(gone);
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      assert.equal(el.scrollTop, top);
    } finally {
      restore();
    }
  });
}

// While a page is out, an image that decodes above the reader is left to the landing, which holds them by the message
// they were on: a commit in between (a message far below) must not take that measure again from the moved message.
test('an image that decodes above the reader while an older page is out is counted when the page lands', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[2] = { id: 'a2', h: 100, img: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 450); // the reader is on a4, 50px under the top edge
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

    t.rows[2] = { id: 'a2', h: 100, img: 300 }; // the image in a2 decodes
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a2"]') });
    await nextFrame();
    t.rows = [...t.rows, { id: 'live', h: 100 }]; // a message far below commits while the page is out
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

    t.rows = [...textRows('p', 10), ...t.rows]; // the page lands: 1000px above
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 450 + 300 + 1000, 'the reader was not held on the message they were on');
  } finally {
    restore();
  }
});

// The reader goes on reading while a page is out, and an image above where they went decodes: the landing holds them on
// the row they are on now, the image included, not on the row they were on when the page was asked for.
test('an image that decodes above where the reader scrolled while an older page is out is counted when it lands', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[20] = { id: 'a20', h: 100, img: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 50); // near the top: an older page is asked for
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    readerScrollsTo(el, 2550); // the reader reads on, to a25, while it is out

    t.rows[20] = { id: 'a20', h: 100, img: 300 }; // the image in a20, above them, decodes
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a20"]') });
    await nextFrame();
    t.rows = [...textRows('p', 10), ...t.rows]; // the page lands: 1000px above
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 2550 + 300 + 1000, 'the reader was left displaced by the image');
  } finally {
    restore();
  }
});

// An image above the reader that decodes while a page is out holds them in its frame, as it does with no page out, and
// the landing then counts it once: whichever comes first of its load, the request, a scroll of the reader, the frame
// and the landing. The reader is on a4, 50px under the top edge; the page is 1000px. The image grows by 30px, so the row
// the reader is on stays below it however the thread is read.
for (const scenario of [
  { name: 'in its frame', order: ['request', 'decode', 'frame', 'land'] },
  { name: 'when its load came just before the page was asked for', order: ['decode', 'request', 'frame', 'land'] },
  { name: 'when the page lands before its frame', order: ['request', 'decode', 'land', 'frame'] },
  { name: 'when the reader scrolls before its frame', order: ['request', 'decode', 'scroll', 'frame', 'land'] },
  {
    name: 'when it grows as the reader scrolls and its load comes after',
    order: ['request', 'grow', 'scroll', 'decode', 'frame', 'land'],
  },
  { name: 'when a commit comes before its frame', order: ['request', 'decode', 'commit', 'frame', 'land'] },
  {
    name: 'when a commit comes before its load and the page before its frame',
    order: ['request', 'grow', 'commit', 'decode', 'land', 'frame'],
  },
  { name: 'when the image is in the row the reader is on', order: ['request', 'decode', 'frame', 'land'], inRow: true },
  {
    name: 'when the image is in the row the reader is on and a commit comes before its frame',
    order: ['request', 'decode', 'commit', 'frame', 'land'],
    inRow: true,
  },
  {
    name: 'when the image is in the row the reader is on and the page lands before its frame',
    order: ['request', 'decode', 'land', 'frame'],
    inRow: true,
  },
  { name: 'when no message row is in view', order: ['request', 'decode', 'frame', 'land'], noAnchors: true },
]) {
  test(`an image that decodes above the reader while an older page is out holds them ${scenario.name}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    // In the row the reader is on, the image is above its text and above the top edge: a4 is still the first row.
    const imageRow = scenario.inRow ? 4 : 2;
    t.rows[imageRow] = { id: `a${imageRow}`, h: 100, img: 0, ...(scenario.inRow ? { imgFirst: true as const } : {}) };
    if (scenario.noAnchors) t.rows = t.rows.map(r => ({ ...r, anchor: false as const }));
    const restore = installRows(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      const start = scenario.inRow ? 420 : 450;
      readerScrollsTo(el, start);
      let fetching = false;
      let scrolled = 0;
      for (const step of scenario.order) {
        if (step === 'request') {
          hook().onOlderMessagesRequested();
          fetching = true;
          rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching }));
        } else if (step === 'grow') {
          t.rows[imageRow] = { ...t.rows[imageRow], img: 30 };
        } else if (step === 'decode') {
          t.rows[imageRow] = { ...t.rows[imageRow], img: 30 };
          hook().onMediaLoad({ currentTarget: container.querySelector(`img[data-img="a${imageRow}"]`) });
        } else if (step === 'commit') {
          rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching }));
        } else if (step === 'scroll') {
          scrolled = 10; // the reader moves on by 10px from where they saw the thread
          readerScrollsTo(el, start + scrolled);
        } else if (step === 'frame') {
          await nextFrame();
          if (scenario.order.indexOf('land') > scenario.order.indexOf('frame'))
            assert.equal(el.scrollTop, start + scrolled + 30, 'the image moved the reader while the page was out');
        } else {
          t.rows = [
            ...(scenario.noAnchors
              ? textRows('p', 10).map(r => ({ ...r, anchor: false as const }))
              : textRows('p', 10)),
            ...t.rows,
          ];
          fetching = false;
          rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching }));
        }
      }
      assert.equal(el.scrollTop, start + scrolled + 30 + 1000, 'the image was counted more or less than once');
    } finally {
      restore();
    }
  });
}

test('an image that grows in view while a page is out does not count in how far the rows below it moved', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[4] = { id: 'a4', h: 100, img: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 450); // on a4, with its image right below the text
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.rows[4] = { ...t.rows[4], img: 300 };
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a4"]') });
    await nextFrame();
    assert.equal(el.scrollTop, 450);

    // The page lands and a4 is gone, so a5 holds them: 350px under the top edge, as they saw it last.
    t.rows = [...textRows('p', 10), ...t.rows.filter(r => r.id !== 'a4')];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 1000 + 400 - 350);
  } finally {
    restore();
  }
});

// A browser tells of an element that changed size in the frame in which it did, before that is drawn. jsdom has no
// ResizeObserver; `draw` below hands the reports of one frame over, the last watched first: an older page, whose images
// are above the others, is the last to come.
function installObserver(t: Thread): { draw: () => void; watched: () => number; restore: () => void } {
  const observers: Array<{ report: (entries: Array<{ target: Element }>) => void; heights: Map<Element, number> }> = [];
  class Observer {
    private readonly heights = new Map<Element, number>();
    constructor(report: (entries: Array<{ target: Element }>) => void) {
      observers.push({ report, heights: this.heights });
    }
    observe(el: Element): void {
      this.heights.set(el, 0);
    }
    unobserve(el: Element): void {
      this.heights.delete(el);
    }
    disconnect(): void {
      this.heights.clear();
    }
  }
  (globalThis as Record<string, unknown>).ResizeObserver = Observer;
  return {
    draw: () => {
      // A thread that is too short now for where it was has been moved to its end, and that event comes first.
      if (t.top > rowsMax(t)) {
        t.top = rowsMax(t);
        rtl.fireEvent.scroll(rtl.screen.getByTestId('thread'));
      }
      for (const { report, heights } of observers) {
        const changed: Array<{ target: Element }> = [];
        for (const [target, height] of heights) {
          // No test changes two of them by as much, and jsdom gives an image the first alone.
          const box = target.getBoundingClientRect().height + target.clientWidth + target.clientHeight;
          const now = target.isConnected ? box : 0;
          if (now === height) continue;
          heights.set(target, now);
          changed.unshift({ target });
        }
        if (changed.length > 0) report(changed);
      }
    },
    watched: () =>
      observers.reduce((n, { heights }) => n + [...heights.keys()].filter(el => el.tagName === 'IMG').length, 0),
    restore: () => Reflect.deleteProperty(globalThis, 'ResizeObserver'),
  };
}

// An image sent by link has its height with its first bytes, and its load event only with the last. The reader never
// sees it push the thread down, so where they scroll while it downloads is theirs when it is all there.
for (const { where, due, inRow } of [
  { where: 'above the reader', due: false, inRow: false },
  { where: 'above the reader, with a page on its way', due: true, inRow: false },
  { where: 'in the row the reader is on', due: false, inRow: true },
  { where: 'in the row the reader is on, with a page on its way', due: true, inRow: true },
]) {
  test(`images that grow ${where} hold them before that is drawn, and not again when they are loaded`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    const withImage = inRow ? [2, 4] : [2, 3];
    const grown = (img: number) =>
      t.rows.map((r, i) =>
        withImage.includes(i) ? { ...r, img, ...(i === 4 ? { imgFirst: true as const } : {}) } : r,
      );
    t.rows = grown(0);
    const restore = installRows(t);
    const browser = installObserver(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      browser.draw();
      fireEvent.scroll(el);
      readerScrollsTo(el, 420);
      if (due) {
        hook().onOlderMessagesRequested();
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      }

      t.rows = grown(30);
      browser.draw();
      assert.equal(el.scrollTop, 420 + 60, 'the thread was drawn with the reader moved');
      fireEvent.scroll(el);

      readerScrollsTo(el, 480 + 10);
      for (const img of container.querySelectorAll('img')) hook().onMediaLoad({ currentTarget: img });
      await nextFrame();
      assert.equal(el.scrollTop, 490, 'the images were counted again as they were loaded');
      if (due) {
        t.rows = [...textRows('p', 10), ...t.rows];
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
        assert.equal(el.scrollTop, 490 + 1000);
      }
    } finally {
      restore();
      browser.restore();
    }
  });
}

// A download that breaks off leaves an image the height of its text, and no load event says so. Near the end the browser
// moves the reader too: to the new bottom, which is not their place. A second download can break off later.
for (const { who, rows, at } of [
  { who: 'further back', rows: 60, at: 4050 },
  { who: 'near the end', rows: 46, at: 4140 },
  { who: 'on a message the page went to near the end', rows: 46, at: 4150 },
  { who: 'back in the chat at a place near its end', rows: 46, at: 4140 },
]) {
  for (const due of [false, true]) {
    test(`images whose download breaks off above a reader ${who} do not move them${due ? ', with a page on its way' : ''}`, () => {
      const { render, screen, fireEvent, cleanup } = rtl;
      cleanup();
      const withImages = (first: number, second: number): Row[] =>
        textRows('a', rows).map((r, i) => (i === 38 ? { ...r, img: first } : i === 39 ? { ...r, img: second } : r));
      const t: Thread = { rows: withImages(0, 0), top: 0 };
      const restore = installRows(t);
      const browser = installObserver(t);
      try {
        const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
        const el = screen.getByTestId('thread');
        browser.draw();
        fireEvent.scroll(el);
        if (who.startsWith('on a message')) {
          pageGoesTo(t, 'a43');
          fireEvent.scroll(el);
        } else readerScrollsTo(el, at);
        if (who.startsWith('back')) {
          for (const [chatId, its] of [
            ['B', textRows('b', 30)],
            ['A', withImages(0, 0)],
          ] as const) {
            t.rows = [...its];
            rerender(createElement(RowsProbe, { chatId, rows: t.rows }));
            browser.draw();
            fireEvent.scroll(el);
          }
        }
        assert.equal(el.scrollTop, at);
        if (due) {
          hook().onOlderMessagesRequested();
          rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
        }
        for (const [first, second] of [
          [200, 200],
          [20, 200],
          [20, 20],
        ]) {
          t.rows = withImages(first, second);
          browser.draw();
          assert.equal(
            el.scrollTop,
            at + first + second,
            `the thread was drawn with them moved, at ${first} and ${second} px`,
          );
          fireEvent.scroll(el);
        }
        if (due) {
          t.rows = [...textRows('p', 10), ...t.rows];
          rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
          assert.equal(el.scrollTop, at + 40 + 1000);
        }
      } finally {
        restore();
        browser.restore();
      }
    });
  }
}

test('a reader who scrolls back in the frame in which an image above them grows is held from there', () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[2] = { id: 'a2', h: 100, img: 0 };
  const restore = installRows(t);
  const browser = installObserver(t);
  try {
    render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    browser.draw();
    fireEvent.scroll(el);
    readerScrollsTo(el, 1500);
    el.scrollTop = 1300;
    t.rows[2] = { id: 'a2', h: 100, img: 200 };
    browser.draw();
    assert.equal(el.scrollTop, 1300 + 200);
  } finally {
    restore();
    browser.restore();
  }
});

// Not every scroll in the frame in which a download breaks off is the browser's.
test('a reader who scrolls back from a found message as a download above it breaks off is held where they are', () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[2] = { id: 'a2', h: 100, img: 200 };
  const restore = installRows(t);
  const browser = installObserver(t);
  try {
    render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    browser.draw();
    fireEvent.scroll(el);
    pageGoesTo(t, 'a20');
    fireEvent.scroll(el);
    t.rows[2] = { id: 'a2', h: 100, img: 20 };
    readerScrollsTo(el, 1300);
    browser.draw();
    assert.equal(el.scrollTop, 1300 - 180);
  } finally {
    restore();
    browser.restore();
  }
});

// A refresh takes the oldest rows away and brings new ones at the end. With less brought than taken, the browser has moved
// the reader to the new end by then: not a place to read from it whether they are at the bottom.
for (const above of [116, 600]) {
  for (const change of [20, 300, -20]) {
    test(`a refresh in the frame in which an image above changes by ${change} px keeps a reader ${above} px above the end`, () => {
      const { render, screen, fireEvent, cleanup } = rtl;
      cleanup();
      const rowsOfA = (img: number): Row[] =>
        textRows('a', 60).map((r, i) => (i < 3 ? { ...r, h: 300 } : i === 10 ? { ...r, img } : r));
      const t: Thread = { rows: rowsOfA(50), top: 0 };
      const restore = installRows(t);
      const browser = installObserver(t);
      try {
        const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
        const el = screen.getByTestId('thread');
        browser.draw();
        fireEvent.scroll(el);
        const at = rowsMax(t) - above;
        readerScrollsTo(el, at);
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
        t.rows = [...rowsOfA(50 + change).slice(3), ...textRows('n', 3, 37)];
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
        browser.draw();
        assert.equal(el.scrollTop, at - 900 + change);
      } finally {
        restore();
        browser.restore();
      }
    });
  }
}

// With their message and all that followed it deleted there is nothing to put them back on: they are at the end.
test('a reader whose messages are gone as a refresh lands is followed at the bottom, also when an image above gets lower', () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const rowsOfA = (img: number): Row[] => textRows('a', 60).map((r, i) => (i === 10 ? { ...r, img } : r));
  const t: Thread = { rows: rowsOfA(200), top: 0 };
  const restore = installRows(t);
  const browser = installObserver(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    browser.draw();
    fireEvent.scroll(el);
    readerScrollsTo(el, rowsMax(t) - 600);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.rows = rowsOfA(20).slice(0, 40);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    browser.draw();
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, rowsMax(t));
    t.client = CLIENT_HEIGHT - 60;
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, rowsMax(t), 'the newest message is under the composer');
  } finally {
    restore();
    browser.restore();
  }
});

// What the observer is left to handle is that one scroll. The next is theirs, and so is one no observer tells of after it:
// an image is not watched once it is loaded, and an old browser has none.
for (const what of ['breaks off', 'gets lower that was loaded a moment before', 'breaks off, without an observer']) {
  test(`a reader who scrolls to the end as an image above them ${what} is followed there`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    t.rows[2] = { id: 'a2', h: 100, img: 200 };
    const restore = installRows(t);
    const browser = what.endsWith('observer') ? null : installObserver(t);
    try {
      const { container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      browser?.draw();
      fireEvent.scroll(el);
      readerScrollsTo(el, 1500);
      if (what.includes('loaded')) hook().onMediaLoad({ currentTarget: container.querySelector('img') });
      t.rows[2] = { id: 'a2', h: 100, img: 20 };
      readerScrollsTo(el, rowsMax(t));
      await nextFrame();
      browser?.draw();
      if (what === 'breaks off') readerScrollsTo(el, rowsMax(t));
      t.client = CLIENT_HEIGHT - 60;
      fireEvent.scroll(el);
      assert.equal(el.scrollTop, rowsMax(t), 'the newest message is under the composer');
    } finally {
      restore();
      browser?.restore();
    }
  });
}

// One below them brings the end of the thread nearer, at times to where the thread is too short for their place.
for (const [from, to] of [
  [4600, 4240],
  [4700, 4260],
]) {
  test(`a reader whom downloads that break off leave at the bottom, ${4260 - to} px above the end, is followed there`, () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const withImages = (img: number): Row[] =>
      textRows('a', 46).map((r, i) => (i === 38 || i === 39 || i === 45 ? { ...r, img } : r));
    const t: Thread = { rows: withImages(0), top: 0 };
    const restore = installRows(t);
    const browser = installObserver(t);
    try {
      render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      browser.draw();
      fireEvent.scroll(el);
      t.rows = withImages(200);
      browser.draw();
      fireEvent.scroll(el);
      readerScrollsTo(el, from);
      t.rows = withImages(20);
      browser.draw();
      assert.equal(el.scrollTop, to);
      fireEvent.scroll(el);
      t.client = CLIENT_HEIGHT - 60;
      fireEvent.scroll(el);
      assert.equal(el.scrollTop, rowsMax(t), 'the newest message is under the composer');
    } finally {
      restore();
      browser.restore();
    }
  });
}

// A narrower room makes an image lower as well. Who is kept in a place is put back there, and the others are held through
// what the images gave way: each once, whether the browser tells of the room first or of the images.
for (const [who, top] of [
  ['who scrolled further back', 1500],
  ['on a message the page went to', 2250],
  ['at the bottom', 4600],
] as const) {
  for (const first of ['room', 'images'] as const) {
    test(`images that get lower with the room as they download move no reader ${who}, told of the ${first} first`, async () => {
      const { render, screen, fireEvent, cleanup } = rtl;
      cleanup();
      const withImages = (img: number): Row[] =>
        textRows('a', 46).map((r, i) => (i === 2 || i === 3 ? { ...r, img } : r));
      const t: Thread = { rows: withImages(0), top: 0 };
      const restore = installRows(t);
      const browser = installObserver(t);
      try {
        const { container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
        const el = screen.getByTestId('thread');
        browser.draw();
        fireEvent.scroll(el);
        t.rows = withImages(200);
        browser.draw();
        fireEvent.scroll(el);
        if (top === 1500) readerScrollsTo(el, top);
        if (top === 2250) {
          pageGoesTo(t, 'a20');
          fireEvent.scroll(el);
        }
        assert.equal(el.scrollTop, top);

        t.rows = withImages(150);
        Object.defineProperty(el, 'clientWidth', { configurable: true, value: 300 });
        if (first === 'images') browser.draw();
        fireEvent.scroll(el);
        browser.draw();
        assert.equal(el.scrollTop, top - 100);
        fireEvent.scroll(el);
        for (const img of container.querySelectorAll('img')) hook().onMediaLoad({ currentTarget: img });
        await nextFrame();
        assert.equal(el.scrollTop, top - 100, 'the images were counted again as they were loaded');
      } finally {
        restore();
        browser.restore();
      }
    });
  }
}

test('a thread at its bottom is there before a grown image is drawn, and a reader who leaves it then is not moved', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[2] = { id: 'a2', h: 100, img: 0 };
  const restore = installRows(t);
  const browser = installObserver(t);
  try {
    const { container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    browser.draw();
    fireEvent.scroll(el);
    t.rows[2] = { id: 'a2', h: 100, img: 300 };
    browser.draw();
    assert.equal(el.scrollTop, rowsMax(t), 'the newest message was drawn below the fold');
    fireEvent.scroll(el);

    readerScrollsTo(el, 3000);
    hook().onMediaLoad({ currentTarget: container.querySelector('img') });
    await nextFrame();
    assert.equal(el.scrollTop, 3000);
  } finally {
    restore();
    browser.restore();
  }
});

test('a reader is on their saved spot before a grown image is drawn, and is held from there', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const rowsOfA = (img: number): Row[] => textRows('a', 46).map(r => (r.id === 'a2' ? { ...r, img } : r));
  const t: Thread = { rows: rowsOfA(300), top: 0 };
  const restore = installRows(t);
  const browser = installObserver(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1500);
    t.rows = textRows('b', 30);
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
    browser.draw();
    assert.equal(browser.watched(), 0, 'an image that is gone is still watched');
    fireEvent.scroll(el);

    t.rows = rowsOfA(0);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    browser.draw();
    fireEvent.scroll(el);
    t.rows = rowsOfA(300);
    browser.draw();
    assert.equal(el.scrollTop, 1500, 'the thread was drawn away from the spot');
    fireEvent.scroll(el);
    t.rows = [...textRows('p', 10), ...t.rows];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 1500 + 1000);
    fireEvent.scroll(el);

    readerScrollsTo(el, 2520);
    hook().onMediaLoad({ currentTarget: container.querySelector('img') });
    await nextFrame();
    assert.equal(el.scrollTop, 2520);
  } finally {
    restore();
    browser.restore();
  }
});

// Wider, the room makes an image higher and the text around it shorter: a reader further back keeps their offset, as they
// do for the text alone, and is where they were when it is as narrow again.
test('an image that is loaded does not move the reader when the width of the room changes its height', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[2] = { id: 'a2', h: 100, img: 200 };
  const restore = installRows(t);
  const browser = installObserver(t);
  try {
    const { container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1500);
    browser.draw();
    assert.equal(el.scrollTop, 1500, 'an image that had its height from the start was taken for one that grew');
    hook().onMediaLoad({ currentTarget: container.querySelector('img') });
    await nextFrame();
    for (const img of [260, 200]) {
      t.rows[2] = { id: 'a2', h: 100, img };
      browser.draw();
      assert.equal(el.scrollTop, 1500);
    }
  } finally {
    restore();
    browser.restore();
  }
});

// A thread laid out while its images grew, with a commit in that frame: what the commit reads is not all there is to do.
test('a saved spot further down than the thread reaches is there before the image that makes room is drawn', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const rowsOfA = (img: number): Row[] => textRows('a', 46).map(r => (r.id === 'a45' ? { ...r, img } : r));
  const t: Thread = { rows: rowsOfA(300), top: 0 };
  const restore = installRows(t);
  const browser = installObserver(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 4400);
    comeBack(t, rerender, rowsOfA(0));
    browser.draw();
    assert.equal(el.scrollTop, 4200);
    t.rows = rowsOfA(300);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    browser.draw();
    assert.equal(el.scrollTop, 4400);
  } finally {
    restore();
    browser.restore();
  }
});

test('a thread at its bottom is there before a grown image is drawn, also when an older page is asked for in that frame', async () => {
  const { render, screen, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 5), top: 0 };
  t.rows[4] = { id: 'a4', h: 100, img: 0 };
  const restore = installRows(t);
  const browser = installObserver(t);
  try {
    render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    browser.draw();
    t.rows[4] = { id: 'a4', h: 100, img: 300 };
    hook().onOlderMessagesRequested();
    browser.draw();
    assert.equal(screen.getByTestId('thread').scrollTop, 400);
  } finally {
    restore();
    browser.restore();
  }
});

test('a chat left before its images had made room for its saved spot reopens on that spot', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const rowsOfA = (above: number, below: number): Row[] =>
    textRows('a', 46).map(r => (r.id === 'a2' ? { ...r, img: above } : r.id === 'a45' ? { ...r, img: below } : r));
  const t: Thread = { rows: rowsOfA(300, 300), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 4700);
    comeBack(t, rerender, rowsOfA(0, 0));
    t.rows = rowsOfA(300, 0);
    hook().onMediaLoad({ currentTarget: container.querySelector('img') });
    await nextFrame();
    assert.equal(el.scrollTop, 4500);
    comeBack(t, rerender, rowsOfA(300, 300));
    assert.equal(el.scrollTop, 4700);
  } finally {
    restore();
  }
});

// Text above the reader that takes more lines is not corrected for as it does, but the page that lands puts them back on
// their row. An image that got lower with it, or an audio player that took its place, does not make that their place.
for (const player of [false, true]) {
  test(`a page holds the reader against text that grew while it was out, whatever ${player ? 'player is ready' : 'image got lower'}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    t.rows[2] = { id: 'a2', h: 100, img: 200 };
    const restore = installRows(t);
    const browser = installObserver(t);
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      browser.draw();
      fireEvent.scroll(el);
      readerScrollsTo(el, 1500);
      hook().onOlderMessagesRequested();
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      t.rows[3] = { id: 'a3', h: 140 };
      if (player) hook().onMediaLoad();
      else t.rows[2] = { id: 'a2', h: 100, img: 170 };
      await nextFrame();
      browser.draw();
      t.rows = [...textRows('p', 10), ...t.rows];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      assert.equal(el.scrollTop, 1500 + 1000 + (player ? 40 : 10));
    } finally {
      restore();
      browser.restore();
    }
  });
}

// A browser lays an image out before it raises its load event. A scroll event that comes in between, as the one of a jump
// to a search hit does, reads where the reader is with that growth in it, and so does a page that lands.
for (const { also, commit = false, observed = false } of [
  { also: '' },
  { also: ', with a commit before their frame', commit: true },
  { also: ', where the browser tells of them', observed: true },
  { also: ', where the browser tells of them, with a commit before their frame', commit: true, observed: true },
]) {
  test(`images that have their size before a scroll event and their load events after it hold the reader${also}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    const grown = (img: number) => t.rows.map((r, i) => (i === 2 || i === 18 ? { ...r, img } : r));
    t.rows = grown(0);
    const restore = installRows(t);
    const browser = observed ? installObserver(t) : null;
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      const el = screen.getByTestId('thread');
      browser?.draw();
      fireEvent.scroll(el);
      readerScrollsTo(el, 2000);
      t.rows = grown(300);
      readerScrollsTo(el, 2005);
      for (const img of container.querySelectorAll('img')) hook().onMediaLoad({ currentTarget: img });
      if (commit) rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      await nextFrame();
      browser?.draw();
      assert.equal(el.scrollTop, 2005 + 600);
      fireEvent.scroll(el);
      t.rows = [...textRows('p', 10), ...t.rows];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      assert.equal(el.scrollTop, 2005 + 600 + 1000);
    } finally {
      restore();
      browser?.restore();
    }
  });
}

// A chat shown again with its page still out is held against where the restore put the reader, before the images of
// the thread, mounted again, have decoded. One above the saved spot that decodes while the restore waits is absorbed
// by the restore putting them back on it, so the page that lands after must not count it a second time.
for (const scenario of [{ name: 'by the row they are on' }, { name: 'with no message row in view', noAnchors: true }]) {
  test(`a page still out when the reader comes back lands after an image above their spot decoded ${scenario.name}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const plain = (rows: Row[]) => (scenario.noAnchors ? rows.map(r => ({ ...r, anchor: false as const })) : rows);
    const t: Thread = { rows: plain(textRows('a', 46)), top: 0 };
    t.rows[2] = { ...t.rows[2], img: 300 }; // decoded while the reader was here
    const restore = installRows(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, 1000); // a7 at the top edge
      hook().onOlderMessagesRequested();
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

      const rowsOfA = t.rows;
      t.rows = textRows('b', 30);
      rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
      fireEvent.scroll(el);
      t.rows = rowsOfA.map((r, i) => (i === 2 ? { ...r, img: 0 } : r)); // mounted again, not decoded yet
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      fireEvent.scroll(el);

      t.rows[2] = { ...t.rows[2], img: 300 };
      hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a2"]') });
      await nextFrame();
      fireEvent.scroll(el);
      assert.equal(el.scrollTop, 1000, 'the restore did not put the reader back on their spot');

      t.rows = [...plain(textRows('p', 10)), ...t.rows]; // the page lands: 1000px above
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      assert.equal(el.scrollTop, 1000 + 1000, 'the image the restore absorbed was counted again by the page');
    } finally {
      restore();
    }
  });
}

// A reader can stop where no row is in view (a tall element that is not a message): the landing then holds them by the
// row they were on before, not by every pixel the thread grew, growth below them included.
test('a reader who scrolls to where no message is in view while an older page is out is held by the row before', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: [...textRows('a', 46), { id: 'tail', h: 600, anchor: false }], top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 50); // near the top: an older page is asked for
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    readerScrollsTo(el, 4700); // down to where only the tail is in view

    t.rows = [...t.rows.slice(0, -1), { id: 'tail', h: 700, anchor: false }]; // it grows below the reader
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.rows = [...textRows('p', 10), ...t.rows]; // the page lands: 1000px above
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 4700 + 1000, 'the growth below the reader moved them');
  } finally {
    restore();
  }
});

// Images above the reader that decode in one frame each push them down by their own growth, whatever order their load
// events come in: a later event reads its element after an earlier one grew above it.
for (const scenario of [
  { name: 'one after the other, the upper first', order: ['a10', 'a11'], together: false },
  { name: 'together, the upper reported first', order: ['a10', 'a11'], together: true },
  { name: 'together, the lower reported first', order: ['a11', 'a10'], together: true },
  { name: 'one after the other, the lower first', order: ['a11', 'a10'], together: false },
]) {
  test(`two images above the reader that decode in one frame hold them: ${scenario.name}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    t.rows[10] = { id: 'a10', h: 100, img: 0 };
    t.rows[11] = { id: 'a11', h: 100, img: 0 };
    const restore = installRows(t);
    try {
      const { container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, 1210); // a12 is the first row the reader sees, both images just above it

      const decode = (id: string) => {
        const i = t.rows.findIndex(r => r.id === id);
        t.rows[i] = { ...t.rows[i], img: 300 };
      };
      const loaded = (id: string) =>
        hook().onMediaLoad({ currentTarget: container.querySelector(`img[data-img="${id}"]`) });
      if (scenario.together) {
        for (const id of scenario.order) decode(id);
        for (const id of scenario.order) loaded(id);
      } else {
        for (const id of scenario.order) {
          decode(id);
          loaded(id);
        }
      }
      await nextFrame();
      assert.equal(el.scrollTop, 1210 + 600, 'the reader was moved off the row they were on');
    } finally {
      restore();
    }
  });
}

// The frame of a decode that finds its chat left drops the batch it was asked for: the queue is shared by every chat
// the container shows, and one that kept the element of the chat left would make each later decode queue behind it
// without asking for a frame, so the reader would no longer be held.
test('a decode whose frame runs after a chat switch does not stop the next chat from holding its reader', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[10] = { id: 'a10', h: 100, img: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1210); // the reader reads back in A, a12 the first row they see
    t.rows[10] = { id: 'a10', h: 100, img: 300 };
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a10"]') });
    const rowsOfB = textRows('b', 46);
    rowsOfB[10] = { id: 'b10', h: 100, img: 0 };
    t.rows = rowsOfB;
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows })); // B is opened before that decode's frame
    await nextFrame(); // the frame finds A left
    fireEvent.scroll(el); // the restore's own event (B opened at its bottom)
    readerScrollsTo(el, 1210); // the reader reads back in B

    t.rows[10] = { id: 'b10', h: 100, img: 300 };
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="b10"]') });
    await nextFrame();
    assert.equal(el.scrollTop, 1210 + 300, 'the image above the reader in B moved them off their message');
  } finally {
    restore();
  }
});

// ── Older rows no older page brought ─────────────────────────────────────────
// The history WhatsApp Web refused while it reloaded its page lands minutes after its thread opened, and a refresh
// brings what a thread lacked: above the reader, between the rows they have, and below them.

test('a thread at its bottom stays there as older rows land above it and new ones below, and follows the next', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    t.rows = [...textRows('h', 10), ...t.rows, ...textRows('n', 3)];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, rowsMax(t), 'the thread left its bottom');
    fireEvent.scroll(el);

    hook().onMessageAppended('incoming');
    t.rows = [...t.rows, { id: 'live', h: 100 }];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    assert.equal(el.scrollTop, rowsMax(t), 'the next message was not followed');
  } finally {
    restore();
  }
});

// A bubble goes while the history is still to come, a placeholder whose message was not sent for one.
test('a thread at its bottom that got shorter before older rows land stays at its bottom as they do', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    t.rows = t.rows.slice(0, -1);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.top = rowsMax(t); // the browser clamps the thread to its new bottom, and reports that
    fireEvent.scroll(el);
    t.rows = [...textRows('h', 10), ...t.rows, ...textRows('n', 3)];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, rowsMax(t));
  } finally {
    restore();
  }
});

test('a reader just above the newest message follows the next one while older rows are still to come', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, rowsMax(t) - 50); // not pinned, and near enough to follow what arrives
    hook().onMessageAppended('incoming');
    t.rows = [...t.rows, { id: 'live', h: 100 }];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    assert.equal(el.scrollTop, rowsMax(t));
  } finally {
    restore();
  }
});

test('a reader further back is held as an older page lands with the history still to come, and as that lands', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    // Announced, but the thread got no row for it: the older rows that land are not that message.
    hook().onMessageAppended('incoming');
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    readerScrollsTo(el, 50);
    hook().onOlderMessagesRequested();
    const loaded = t.rows;
    t.rows = [...textRows('p', 10), ...loaded];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    assert.equal(el.scrollTop, 50 + 1000, 'the older page moved the reader');

    t.rows = [...textRows('h', 5), ...textRows('p', 10), ...textRows('g', 3), ...loaded];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 50 + 1000 + 800, 'the history moved the reader');
  } finally {
    restore();
  }
});

// A refresh reads as many pages as the thread had: what arrived in the gap takes the place of its oldest rows. A message
// that came live has another id than its stored row, so after a while the refresh can draw every one of them anew.
// Once WhatsApp has moved the chat to the contact's lid, the history names them by that.
const drawnAgain: Array<[string, (row: Row) => Row]> = [
  ['', r => r],
  [', also when it draws all of them anew', r => ({ ...r, id: `stored-${r.id}` })],
  [', also when it names all of them by the lid', r => ({ ...r, id: `lid-${r.id}`, wa: `false_777@lid_${r.id}` })],
];
for (const [what, again] of drawnAgain) {
  test(`a refresh that takes rows from the top of the thread holds the reader on their row${what}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46).map(r => ({ ...r, wa: `false_628111@c.us_${r.id}` })), top: 0 };
    const restore = installRows(t);
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, 2050);
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      t.rows = [...t.rows.slice(5).map(again), ...textRows('n', 5)];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      assert.equal(el.scrollTop, 2050 - 500);
      fireEvent.scroll(el); // the correction's own event

      const rowsOfA = t.rows;
      t.rows = textRows('b', 46);
      rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows })); // the reader opens B without scrolling
      fireEvent.scroll(el);
      t.rows = rowsOfA;
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows })); // and comes back
      assert.equal(el.scrollTop, 2050 - 500, 'A reopened at the spot from before the refresh');
    } finally {
      restore();
    }
  });
}

// More arrived in the gap than the thread had: no message they saw is left, and what came below them moved nothing.
test('a refresh that leaves none of the messages of the thread does not move the view', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1000);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.rows = textRows('n', 60);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 1000);
  } finally {
    restore();
  }
});

// The history puts its messages between the stored ones, so how much lands above the reader depends on where they are.
test('a reader who scrolls while the history is still to come is held where they are when it lands', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 550);
    t.rows = [...textRows('h', 5), ...t.rows.slice(0, 15), ...textRows('g', 5), ...t.rows.slice(15)];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 550 + 500);
  } finally {
    restore();
  }
});

// The rows of the gap land below the reader and take as many from the top, the ones they were reading among them: they go
// on with the first that is left. Where the next page is asked for again right after, the refresh ends with more to come.
for (const more of [false, true]) {
  test(`a refresh that takes away the row of the reader puts them on the first that is left${more ? ', with more to come' : ''}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46).map(r => ({ ...r, wa: `W${r.id}` })), top: 0 };
    const restore = installRows(t);
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, 250);
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      const kept = t.rows.slice(3);
      t.rows = [...kept, ...textRows('n', 2), { id: 'photo', h: 100, img: 300 }];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: more }));
      assert.equal(el.scrollTop, 0);

      t.rows = [...textRows('p', 10), ...t.rows];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      assert.equal(el.scrollTop, more ? 1000 : 0, 'the page after it moved the reader');
    } finally {
      restore();
    }
  });
}

// A bubble that is being sent or was not sent has no WhatsApp id, and is drawn anew once it has one: the row below it
// says where the reader is.
test('a refresh that draws a bubble without a WhatsApp id anew holds the reader by the row below it', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46).map(r => ({ ...r, wa: `W${r.id}` })), top: 0 };
  t.rows[20] = { id: 'temp', h: 100 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 2050); // on that bubble
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.rows = [...t.rows.slice(5).map(r => (r.id === 'temp' ? { ...r, id: 'sent', wa: 'WS' } : r)), ...textRows('n', 8)];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 2050 - 500);
  } finally {
    restore();
  }
});

// WhatsApp Web lists a message deleted for everyone under another id than the gateway stored it with. The older page that
// brings its stored row draws it anew, and none of its ids is on the new row.
for (const { what, deleted, decodes, away } of [
  { what: 'the message of the reader', deleted: 1 },
  { what: 'every message in view', deleted: 5 },
  { what: 'the message of the reader, with an image above it decoded meanwhile,', deleted: 1, decodes: true },
  { what: 'the message a chat was left on', deleted: 1, away: true },
]) {
  test(`an older page that draws ${what} anew under another id leaves the reader where they were`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const named = (prefix: string, n: number) => textRows(prefix, n).map(r => ({ ...r, wa: `W${r.id}` }));
    const t: Thread = {
      rows: [{ id: 'photo', h: 100, img: 0 }, ...named('notice', deleted), ...named('a', 46)],
      top: 0,
    };
    const restore = installRows(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, 140);
      hook().onOlderMessagesRequested();
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      if (decodes) {
        t.rows[0] = { ...t.rows[0], img: 300 };
        hook().onMediaLoad({ currentTarget: container.querySelector('img') });
        await nextFrame();
      }
      const landed = [...textRows('p', 10), t.rows[0], ...named('row', deleted), ...t.rows.slice(1 + deleted)];
      if (away) {
        t.rows = textRows('b', 30);
        rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
        fireEvent.scroll(el);
      }
      t.rows = landed;
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      assert.equal(el.scrollTop, 140 + (decodes ? 300 : 0) + 1000);
    } finally {
      restore();
    }
  });
}

// The picture of a bubble that is being sent, in view, moves what is below it and not the reader.
test('a picture that decodes in a bubble without a WhatsApp id is not counted as older rows that land', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46).map(r => ({ ...r, wa: `W${r.id}` })), top: 0 };
  t.rows[20] = { id: 'temp', h: 100, img: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 2050);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.rows[20] = { ...t.rows[20], img: 300 };
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="temp"]') });
    await nextFrame();
    assert.equal(el.scrollTop, 2050);
    t.rows = [...textRows('p', 10), ...t.rows];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 2050 + 1000);
  } finally {
    restore();
  }
});

// Its load is handled in the commit that takes the rows away, which has put the picture above the top edge.
test('a picture that decodes in view as a refresh takes rows away above does not move the reader', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[21] = { id: 'a21', h: 100, img: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 2050);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.rows[21] = { ...t.rows[21], img: 300 };
    hook().onMediaLoad({ currentTarget: container.querySelector('img') });
    t.rows = [...t.rows.slice(10), ...textRows('n', 10)];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 2050 - 1000);
  } finally {
    restore();
  }
});

// What a refresh takes away above the reader leaves the thread shorter, and by the time the landing is looked at the
// browser has put a reader near the bottom at the new one: that is neither where they went nor a part of the move.
for (const shorter of [
  { name: 'takes rows from its top', rows: (was: Row[]) => [...was.slice(5), { id: 'gap', h: 100 }] },
  {
    name: 'draws an image anew',
    rows: (was: Row[]) => was.map(r => (r.id === 'live10' ? { ...r, id: 'row10', img: 0 } : r)),
  },
]) {
  test(`a thread at its bottom stays there when a refresh ${shorter.name}, and follows the next message`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    t.rows[10] = { id: 'live10', wa: 'W10', h: 100, img: 300 };
    const restore = installRows(t);
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      t.rows = shorter.rows(t.rows);
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      assert.equal(el.scrollTop, rowsMax(t), 'the refresh moved the reader');
      fireEvent.scroll(el);

      hook().onMessageAppended('incoming');
      t.rows = [...t.rows, { id: 'live', h: 100 }];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      assert.equal(el.scrollTop, rowsMax(t), 'the next message was not followed');
    } finally {
      restore();
    }
  });
}

test('a reader just above the bottom is held when a refresh draws an image above them anew', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[10] = { id: 'live10', wa: 'W10', h: 100, img: 300 };
  t.rows[20] = { ...t.rows[20], img: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    const decode = async (at: number, img: number) => {
      t.rows[at] = { ...t.rows[at], img };
      hook().onMediaLoad({ currentTarget: container.querySelector(`img[data-img="${t.rows[at].id}"]`) });
      await nextFrame();
    };
    fireEvent.scroll(el);
    const was = rowsMax(t) - 100;
    readerScrollsTo(el, was);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    await decode(20, 200); // while the refresh is out
    assert.equal(el.scrollTop, was + 200);

    t.rows = t.rows.map(r => (r.id === 'live10' ? { ...r, id: 'row10', img: 0 } : r));
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, was + 200 - 300, 'the refresh moved the reader');
    await decode(10, 300);
    assert.equal(el.scrollTop, was + 200, 'the image moved the reader');
  } finally {
    restore();
  }
});

// The live copy of a message and its stored row have another id, so a refresh draws those that came live anew, and their
// images take no room until they are decoded again.
test('a refresh that draws the row of the reader and an image above it anew holds them on that row', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[10] = { id: 'live10', wa: 'W10', h: 100, img: 300 };
  t.rows[20] = { id: 'live20', wa: 'W20', h: 100 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 2350); // the reader is on the 21st row, 50px under the top edge
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

    t.rows = [...t.rows, ...textRows('n', 5)]; // what arrived in the gap
    t.rows[10] = { ...t.rows[10], id: 'row10', img: 0 };
    t.rows[20] = { ...t.rows[20], id: 'row20' };
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 2050, 'the refresh moved the reader');

    t.rows[10] = { ...t.rows[10], img: 300 };
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="row10"]') });
    await nextFrame();
    assert.equal(el.scrollTop, 2350, 'the image moved the reader');
  } finally {
    restore();
  }
});

// The row the reader is on gets its WhatsApp id, and with it another key, while the history is still to come.
test('a reader whose row is drawn anew before older rows land is held by the new one', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 2050);
    t.rows = [...t.rows.map(r => (r.id === 'a20' ? { ...r, id: 'sent' } : r)), { id: 'live', h: 100 }];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    t.rows = [...textRows('h', 10), ...t.rows, { id: 'live2', h: 100 }];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 2050 + 1000);
  } finally {
    restore();
  }
});

// An image above a saved spot decodes, and before the frame that puts the reader back on it runs, the page commits for
// something else or the refresh ends with nothing new. No row landed: the spot is still what the frame applies.
for (const scenario of [
  { name: 'with older rows still to come', fetching: true },
  { name: 'that ends a refresh', fetching: false },
]) {
  test(`a commit ${scenario.name} does not take a saved spot for a landing`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    t.rows[2] = { ...t.rows[2], img: 300 };
    const restore = installRows(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, 1000);
      const rowsOfA = t.rows;
      t.rows = textRows('b', 30);
      rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
      fireEvent.scroll(el);
      t.rows = rowsOfA.map((r, i) => (i === 2 ? { ...r, img: 0 } : r)); // mounted again, not decoded yet
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      fireEvent.scroll(el);

      t.rows[2] = { ...t.rows[2], img: 300 };
      hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a2"]') });
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: scenario.fetching }));
      await nextFrame();
      assert.equal(el.scrollTop, 1000, 'the reader was not put back on their spot');
    } finally {
      restore();
    }
  });
}

// The spot was measured with every image above it. One has decoded since the chat is shown again and one has not, and
// a refresh draws the first anew: holding the reader on the row they happen to be on would put them below their own.
test('a refresh that draws an image above a saved spot anew leaves the reader on their way to that spot', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[2] = { id: 'live2', wa: 'W2', h: 100, img: 300 };
  t.rows[3] = { ...t.rows[3], img: 300 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    const decode = async (at: number) => {
      t.rows[at] = { ...t.rows[at], img: 300 };
      hook().onMediaLoad({ currentTarget: container.querySelector(`img[data-img="${t.rows[at].id}"]`) });
      await nextFrame();
    };
    fireEvent.scroll(el);
    readerScrollsTo(el, 2000);
    const rowsOfA = t.rows;
    t.rows = textRows('b', 30);
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
    fireEvent.scroll(el);

    t.rows = rowsOfA.map(r => (r.img === undefined ? r : { ...r, img: 0 })); // mounted again, not decoded yet
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    fireEvent.scroll(el);
    await decode(2);
    t.rows[2] = { ...t.rows[2], id: 'row2', img: 0 };
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    await decode(2);
    await decode(3);
    assert.equal(el.scrollTop, 2000);
  } finally {
    restore();
  }
});

/** Leaves chat A where the reader is, and shows it again with `rows` and older ones still to come. */
function comeBack(t: Thread, rerender: (ui: ReturnType<typeof createElement>) => void, rows: Row[]): void {
  const el = rtl.screen.getByTestId('thread');
  t.rows = textRows('b', 30);
  rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
  rtl.fireEvent.scroll(el);
  t.rows = rows;
  rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
  rtl.fireEvent.scroll(el);
}

// The chat is shown again with its images not decoded, and the refresh lands before they are: what the gap brought takes
// rows from the top, images among them. With the images at the end, the thread is too short at first to go to that message.
for (const [what, images, at, left] of [
  ['', ['a2', 'a5', 'a12', 'a15'], 3050, 'a18'],
  [' that the thread was too short to show', ['a43', 'a44', 'a45'], 4350, 'a43'],
] as const) {
  test(`a refresh that lands before the images of a reopened chat leaves the reader on the message they left${what}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const draw = (rows: Row[], img: number, ids: readonly string[] = images) =>
      rows.map(r => (ids.includes(r.id) ? { ...r, img } : r));
    const t: Thread = {
      rows: draw(
        textRows('a', 46).map(r => ({ ...r, wa: `W${r.id}` })),
        300,
      ),
      top: 0,
    };
    const restore = installRows(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, at);
      const place = () => container.querySelector(`[data-id="${left}"]`)?.getBoundingClientRect().top;
      assert.equal(place(), -50);
      comeBack(t, rerender, draw(t.rows, 0));
      assert.equal(place() === -50, !what);
      t.rows = [...t.rows.slice(10), ...textRows('n', 10)];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      fireEvent.scroll(el);
      assert.equal(place(), -50);
      for (const id of images.filter(image => t.rows.some(r => r.id === image))) {
        t.rows = draw(t.rows, 300, [id]);
        hook().onMediaLoad({ currentTarget: container.querySelector(`img[data-img="${id}"]`) });
        await nextFrame();
        fireEvent.scroll(el);
        assert.equal(place(), -50);
      }
    } finally {
      restore();
    }
  });
}

// The message they left is in the history, which is refused for now: they see the first one after it, and an older page
// lands first.
for (const [what, lands, top] of [
  ['without the message of a saved spot hold the reader on what they see', 'p', 1000],
  ['with the message of a saved spot put the reader back on it', 'h', 550],
] as const) {
  test(`older rows that land ${what}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: [...textRows('h', 10), ...textRows('a', 46)], top: 0 };
    const restore = installRows(t);
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, 550); // on h5
      comeBack(t, rerender, textRows('a', 46));
      assert.equal(el.scrollTop, 1);
      t.rows = [...textRows(lands, 10), ...t.rows];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      assert.equal(el.scrollTop, top);
    } finally {
      restore();
    }
  });
}

test('a saved spot whose message goes after an older page landed is held by the next one, not a page above', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[40] = { id: 'a40', h: 100, img: 300 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1000);
    comeBack(
      t,
      rerender,
      t.rows.map(r => (r.id === 'a40' ? { ...r, img: 0 } : r)),
    );
    t.rows = [...textRows('p', 10), ...t.rows];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, 2000);

    t.rows = t.rows.filter(r => r.id !== 'a10');
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    t.rows = t.rows.map(r => (r.id === 'a40' ? { ...r, img: 300 } : r)); // below them
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a40"]') });
    await nextFrame();
    assert.equal(el.scrollTop, 2000 - 100);
  } finally {
    restore();
  }
});

// The place its reader had is in messages that are gone, and what came since has the thread to itself.
for (const elsewhere of [false, true]) {
  test(`a chat that was cleared ${elsewhere ? 'while another was on screen' : 'by a reader further back'} follows what comes next`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    const restore = installRows(t);
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      readerScrollsTo(el, 1000);
      t.rows = elsewhere ? textRows('b', 30) : [];
      rerender(createElement(RowsProbe, { chatId: elsewhere ? 'B' : 'A', rows: t.rows }));
      fireEvent.scroll(el);
      for (let n = 1; n <= 9; n++) {
        const { scrollTop } = el;
        if (n > 1) hook().onMessageAppended('incoming');
        t.rows = textRows('n', n);
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
        if (el.scrollTop !== scrollTop) fireEvent.scroll(el);
      }
      assert.equal(el.scrollTop, 900 - CLIENT_HEIGHT);
    } finally {
      restore();
    }
  });
}

// That message is all they had in view, and it is drawn anew under its WhatsApp id: the one above it is still there.
test('a reader inside a tall message they sent is back there when it was delivered while they were away', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: [...textRows('a', 10), { id: 'temp', h: 2000 }], top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1000 + 700);
    // A refresh took the oldest messages away as well.
    comeBack(t, rerender, [...textRows('a', 10).slice(3), { id: 'sent', wa: 'WS', h: 2000 }]);
    assert.equal(el.scrollTop, 700 + 700);
  } finally {
    restore();
  }
});

test('a chat left with a page on its way and the one read after it are both back where their reader was last', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    const show = (chatId: string, rows: Row[], fetching = false) => {
      t.rows = rows;
      rerender(createElement(RowsProbe, { chatId, rows, fetching }));
      const { scrollTop } = el;
      fireEvent.scroll(el);
      return scrollTop;
    };
    fireEvent.scroll(el);
    readerScrollsTo(el, 500);
    hook().onOlderMessagesRequested();
    show('A', t.rows, true);
    readerScrollsTo(el, 2000);
    show('B', textRows('b', 30));
    readerScrollsTo(el, 1200);
    assert.deepEqual([show('A', textRows('a', 46), true), show('B', textRows('b', 30))], [2000, 1200]);
  } finally {
    restore();
  }
});

// Where the page was held belongs to the visit it was asked for in: the images have no height yet in the next one.
test('an image above a reader who left with a page on its way and is back after it failed does not move them', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const rowsOfA = (first: number, second: number) =>
    textRows('a', 46).map(r => (r.id === 'a2' ? { ...r, img: first } : r.id === 'a5' ? { ...r, img: second } : r));
  const t: Thread = { rows: rowsOfA(300, 200), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    readerScrollsTo(el, 1500);
    t.rows = textRows('b', 30);
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
    fireEvent.scroll(el);
    t.rows = rowsOfA(0, 0);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    fireEvent.scroll(el);

    readerScrollsTo(el, 650); // on a6, right under the image in a5
    t.rows = rowsOfA(0, 200);
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a5"]') });
    await nextFrame();
    assert.equal(el.scrollTop, 650 + 200);
  } finally {
    restore();
  }
});

// On the way back the picture has no height yet, so what they see is further down than what they left.
test('a chat left on a picture being sent is back on it when older rows land as it is drawn anew', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46).map(r => ({ ...r, wa: `W${r.id}` })), top: 0 };
  t.rows[10] = { id: 'temp', h: 100, img: 300 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1250);
    comeBack(
      t,
      rerender,
      t.rows.map(r => (r.id === 'temp' ? { ...r, img: 0 } : r)),
    );
    t.rows = [...textRows('p', 10), ...t.rows.map(r => (r.id === 'temp' ? { ...r, id: 'sent', wa: 'WS' } : r))];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    fireEvent.scroll(el);
    t.rows = t.rows.map(r => (r.id === 'sent' ? { ...r, img: 300 } : r));
    hook().onMediaLoad({ currentTarget: container.querySelector('img') });
    await nextFrame();
    assert.equal(el.scrollTop, 1250 + 1000);
  } finally {
    restore();
  }
});

// A search hit is shown in the commit that puts its chat back on the saved spot, and rows can land before the browser
// reports that jump.
test('older rows that land right after the page went to a row hold the reader there, not on their saved spot', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  const scrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1000);
    comeBack(t, rerender, t.rows);
    Element.prototype.scrollIntoView = () => {
      t.top = 3000;
    };
    hook().showRow(container.querySelector('[data-id="a31"]') as Element);
    t.rows = [...textRows('p', 10), ...t.rows];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 3000 + 1000);
  } finally {
    if (scrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoView);
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    restore();
  }
});

/** The page goes to a row of the thread, which the browser puts in the middle. */
function pageGoesTo(t: Thread, id: string): void {
  const saved = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
  const above = t.rows.slice(
    0,
    t.rows.findIndex(r => r.id === id),
  );
  const el = rtl.screen.getByTestId('thread');
  Element.prototype.scrollIntoView = () => {
    el.scrollTop = rowsHeight({ rows: above, top: 0 }) - (CLIENT_HEIGHT - 100) / 2;
  };
  hook().showRow(el.querySelector(`[data-id="${id}"]`) as Element);
  if (saved) Object.defineProperty(Element.prototype, 'scrollIntoView', saved);
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
}

// A chat opened for a search hit has none of its images yet. Those in view above the found message would push it out of
// view, and it is what the reader came for.
for (const due of [false, true]) {
  test(`a message the page went to stays where it was put as the images around it get their size${due ? ', and as older rows land' : ''}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    const grown = (img: number, ...at: number[]) => t.rows.map((r, i) => (at.includes(i) ? { ...r, img } : r));
    t.rows = grown(0, 2, 29, 30, 32);
    const restore = installRows(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: due }));
      const el = screen.getByTestId('thread');
      const load = async (img: string) => {
        hook().onMediaLoad({ currentTarget: container.querySelector(`img[data-img="${img}"]`) });
        await nextFrame();
        const { scrollTop } = el;
        fireEvent.scroll(el);
        return scrollTop;
      };
      pageGoesTo(t, 'a31');
      assert.equal(el.scrollTop, 2950);
      fireEvent.scroll(el);
      t.rows = grown(300, 2, 29);
      assert.equal(await load('a2'), 2950 + 600);
      t.rows = grown(300, 30);
      assert.equal(await load('a30'), 2950 + 900);
      if (due) {
        t.rows = [...textRows('p', 10), ...t.rows];
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
        assert.equal(el.scrollTop, 2950 + 900 + 1000);
        fireEvent.scroll(el);
      }

      const left = el.scrollTop + 50;
      readerScrollsTo(el, left);
      t.rows = t.rows.map(r => (r.id === 'a32' ? { ...r, img: 300 } : r));
      assert.equal(await load('a32'), left, 'they had scrolled on');
    } finally {
      restore();
    }
  });
}

test('a chat left on a message the page went to reopens on it, and what comes next is not followed', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const rowsOfA = (img: number): Row[] => textRows('a', 46).map(r => (r.id === 'a30' ? { ...r, img } : r));
  const t: Thread = { rows: rowsOfA(0), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    pageGoesTo(t, 'a31');
    fireEvent.scroll(el);
    comeBack(t, rerender, t.rows);
    t.rows = rowsOfA(300);
    hook().onMediaLoad({ currentTarget: container.querySelector('img') });
    await nextFrame();
    assert.equal(el.scrollTop, 2950 + 300);

    hook().onMessageAppended('incoming');
    t.rows = [...t.rows, { id: 'new', h: 100 }];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    assert.equal(el.scrollTop, 2950 + 300);
  } finally {
    restore();
  }
});

// Near the end the thread follows its bottom, until that message is at the top edge.
for (const [what, wentTo, image, put, kept] of [
  ['stays where it was put', 'a31', 'a30', 2950, 2950 + 300],
  ['near the end stays in view', 'a44', 'a45', 4200, 4400],
] as const) {
  test(`a message the page went to ${what} as its chat goes on under another id`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const rowsOfA = (img: number): Row[] => textRows('a', 46).map(r => (r.id === image ? { ...r, img } : r));
    const t: Thread = { rows: rowsOfA(0), top: 0 };
    const restore = installRows(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      pageGoesTo(t, wentTo);
      fireEvent.scroll(el);
      hook().keepPlaceAs('B');
      rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
      assert.equal(el.scrollTop, put);
      t.rows = rowsOfA(300);
      hook().onMediaLoad({ currentTarget: container.querySelector('img') });
      await nextFrame();
      assert.equal(el.scrollTop, kept);
    } finally {
      restore();
    }
  });
}

test('a chat the page went to the end of shows what lands in it under another id', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    pageGoesTo(t, 'a45');
    fireEvent.scroll(el);
    hook().keepPlaceAs('B');
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows, fetching: true }));
    t.rows = [...t.rows, { id: 'new', h: 100 }];
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 4300);
  } finally {
    restore();
  }
});

// Opened again, a thread whose images have no height yet is at its end for now, short of the message its reader left.
test('a reopened chat that goes on under another id before its images load puts the reader back on their message', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const rowsOfA = (img: number): Row[] => textRows('a', 46).map((r, i) => (i > 42 ? { ...r, img } : r));
  const t: Thread = { rows: rowsOfA(300), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 4350);
    for (const [chatId, rows] of [
      ['B', textRows('b', 30)],
      ['A', rowsOfA(0)],
    ] as const) {
      t.rows = rows;
      rerender(createElement(RowsProbe, { chatId, rows }));
      fireEvent.scroll(el);
    }
    assert.equal(el.scrollTop, 4200, 'the thread is not too short for their message');

    hook().keepPlaceAs('C');
    rerender(createElement(RowsProbe, { chatId: 'C', rows: t.rows }));
    fireEvent.scroll(el);
    t.rows = rowsOfA(300);
    for (const img of container.querySelectorAll('img')) hook().onMediaLoad({ currentTarget: img });
    await nextFrame();
    assert.equal(el.scrollTop, 4350);
  } finally {
    restore();
  }
});

// The history can hold messages from between those the thread has: below where the reader was, above where the page went.
test('a message the page went to stays where it was put as the history lands above it', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 500);
    pageGoesTo(t, 'a31');
    fireEvent.scroll(el);
    t.rows = [...t.rows.slice(0, 11), ...textRows('h', 3), ...t.rows.slice(11)];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
    assert.equal(el.scrollTop, 2950 + 300);
  } finally {
    restore();
  }
});

test('a thread the page went to the end of follows the next message', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 500);
    pageGoesTo(t, 'a45');
    fireEvent.scroll(el);
    hook().onMessageAppended('incoming');
    t.rows = [...t.rows, { id: 'new', h: 100 }];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    assert.equal(el.scrollTop, 4300);
  } finally {
    restore();
  }
});

// Up to 100 px above the bottom counts as following the chat. A reader there has no button that tells of a new message.
test('a thread the page went to a little above its end follows the next message', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: [...textRows('a', 45), { id: 'last', h: 110 }], top: 0 };
  const restore = installRows(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    pageGoesTo(t, 'a43');
    assert.equal(rowsMax(t) - el.scrollTop, 60);
    fireEvent.scroll(el);
    hook().onMessageAppended('incoming');
    t.rows = [...t.rows, { id: 'new', h: 60 }];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    assert.equal(el.scrollTop, rowsMax(t));
  } finally {
    restore();
  }
});

// Opened again it is on its way there: with no image decoded it is too short, and reads as at its bottom.
test('a chat opened again on a message the page went to does not follow what arrives before its images', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const rowsOfA = (img: number): Row[] => textRows('a', 46).map(r => (r.id === 'a45' ? { ...r, img } : r));
  const t: Thread = { rows: rowsOfA(600), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    pageGoesTo(t, 'a44');
    assert.equal(el.scrollTop, 4250);
    fireEvent.scroll(el);
    comeBack(t, rerender, rowsOfA(0));
    assert.equal(el.scrollTop, rowsMax(t));
    hook().onMessageAppended('incoming');
    t.rows = [...t.rows, { id: 'new', h: 20 }];
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    t.rows = t.rows.map(r => (r.id === 'a45' ? { ...r, img: 600 } : r));
    hook().onMediaLoad({ currentTarget: container.querySelector('img') });
    await nextFrame();
    assert.equal(el.scrollTop, 4250);
  } finally {
    restore();
  }
});

// Near the end of a chat the page goes to its bottom, and that is followed as far as the message stays in view.
for (const [img, top, next] of [
  [150, 4350, 4450],
  [300, 4400, 4400],
]) {
  for (const [how, due, commit] of [
    ['', false, false],
    [', with older rows due', true, false],
    [', with older rows due and a commit before its load event', true, true],
  ] as const) {
    test(`a message the page went to near the end of a thread is in view after an image below it grew by ${img}${how}`, async () => {
      const { render, screen, fireEvent, cleanup } = rtl;
      cleanup();
      const rowsOfA = (height: number): Row[] =>
        textRows('a', 46).map(r => (r.id === 'a45' ? { ...r, img: height } : r));
      const t: Thread = { rows: rowsOfA(0), top: 0 };
      const restore = installRows(t);
      try {
        const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: due }));
        const el = screen.getByTestId('thread');
        fireEvent.scroll(el);
        pageGoesTo(t, 'a44');
        assert.equal(el.scrollTop, 4200);
        fireEvent.scroll(el);
        t.rows = rowsOfA(img);
        if (commit) rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: due }));
        hook().onMediaLoad({ currentTarget: container.querySelector('img') });
        await nextFrame();
        assert.equal(el.scrollTop, top);
        fireEvent.scroll(el);

        // Whoever is at the bottom still sees the next message, and whoever is not stays.
        hook().onMessageAppended('incoming');
        t.rows = [...t.rows, { id: 'new', h: 100 }];
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: due }));
        assert.equal(el.scrollTop, next);
      } finally {
        restore();
      }
    });
  }
}

// With that message at the top edge the thread is not at its bottom any more.
for (const next of ['the composer grows', 'the chat is opened again']) {
  test(`a thread that left its bottom for a message the page went to stays on it when ${next}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const rowsOfA = (height: number): Row[] => textRows('a', 46).map(r => (r.id === 'a45' ? { ...r, img: height } : r));
    const t: Thread = { rows: rowsOfA(0), top: 0 };
    const restore = installRows(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      const imageLoads = async () => {
        t.rows = rowsOfA(300);
        hook().onMediaLoad({ currentTarget: container.querySelector('img') });
        await nextFrame();
      };
      fireEvent.scroll(el);
      pageGoesTo(t, 'a44');
      fireEvent.scroll(el);
      await imageLoads();
      assert.equal(el.scrollTop, 4400);
      fireEvent.scroll(el);
      if (next === 'the composer grows') {
        Object.defineProperty(el, 'clientHeight', { configurable: true, value: CLIENT_HEIGHT - 20 });
        fireEvent.scroll(el);
      } else {
        comeBack(t, rerender, rowsOfA(0));
        await imageLoads();
      }
      assert.equal(el.scrollTop, 4400);
    } finally {
      restore();
    }
  });
}

// A refresh can bring messages below it, which take a thread from its bottom as an image does.
for (const [next, top] of [
  ['the composer grows', 4400],
  ['the chat is opened again', 4400],
  ['a message arrives', 4400],
  ['a message arrives with them', 4740],
] as const) {
  test(`a thread at its bottom that gets rows below a message the page went to is ${top === 4400 ? 'kept on that message' : 'at its bottom'} when ${next}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    const restore = installRows(t);
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
      const el = screen.getByTestId('thread');
      const arrives = () => {
        hook().onMessageAppended('incoming');
        t.rows = [...t.rows, { id: 'new', h: 60 }];
      };
      fireEvent.scroll(el);
      pageGoesTo(t, 'a44');
      assert.equal(el.scrollTop, 4200);
      fireEvent.scroll(el);
      if (next === 'a message arrives with them') arrives();
      t.rows = [...t.rows, ...Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, h: 60 }))];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: false }));
      if (top === 4400) assert.equal(el.scrollTop, 4400);
      fireEvent.scroll(el);
      if (next === 'the composer grows') {
        Object.defineProperty(el, 'clientHeight', { configurable: true, value: CLIENT_HEIGHT - 60 });
        fireEvent.scroll(el);
      } else if (next === 'the chat is opened again') {
        comeBack(t, rerender, t.rows);
      } else if (next === 'a message arrives') {
        arrives();
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      }
      assert.equal(el.scrollTop, top);
    } finally {
      restore();
    }
  });
}

// In a narrower room the text above takes more lines. Put back only by the next image, which can be one far below that
// comes in with a new message, the thread would leave the message first and jump back to it later.
for (const reopened of [false, true]) {
  test(`${reopened ? 'a chat opened again stays at the message its reader left' : 'a thread stays on the message the page went to'} when its room gets narrower`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    const restore = installRows(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      if (reopened) {
        readerScrollsTo(el, 1850);
        comeBack(t, rerender, t.rows);
      } else {
        pageGoesTo(t, 'a20');
        fireEvent.scroll(el);
      }
      assert.equal(el.scrollTop, 1850);

      const kept = reopened ? 18 * 130 + 50 : 20 * 130 - 150;
      t.rows = t.rows.map(r => ({ ...r, h: 130 }));
      Object.defineProperty(el, 'clientWidth', { configurable: true, value: 300 });
      fireEvent.scroll(el);
      assert.equal(el.scrollTop, kept);

      hook().onMessageAppended('incoming');
      t.rows = [...t.rows, { id: 'new', h: 40, img: 0 }];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      t.rows = t.rows.map(r => (r.id === 'new' ? { ...r, img: 300 } : r));
      hook().onMediaLoad({ currentTarget: container.querySelector('img') });
      await nextFrame();
      assert.equal(el.scrollTop, kept);

      // Where they scroll is their own, whatever size the room gets.
      fireEvent.scroll(el);
      readerScrollsTo(el, 1000);
      Object.defineProperty(el, 'clientWidth', { configurable: true, value: 500 });
      fireEvent.scroll(el);
      assert.equal(el.scrollTop, 1000);
    } finally {
      restore();
    }
  });
}

/** The reader leaves A this far above its end, and B further back. A is then drawn again, in a room of `client` px. */
function leaveAndComeBack(
  t: Thread,
  rerender: (ui: ReturnType<typeof createElement>) => void,
  { above = 60, client = CLIENT_HEIGHT, rows = t.rows, fetching = false } = {},
): void {
  const el = rtl.screen.getByTestId('thread');
  rtl.fireEvent.scroll(el);
  readerScrollsTo(el, rowsMax(t) - above);
  t.rows = textRows('b', 46);
  rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
  rtl.fireEvent.scroll(el);
  readerScrollsTo(el, 1000);
  t.client = client;
  t.rows = rows;
  rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching }));
  rtl.fireEvent.scroll(el);
}

function messageArrives(t: Thread, rerender: (ui: ReturnType<typeof createElement>) => void, fetching = false): void {
  const el = rtl.screen.getByTestId('thread');
  const was = el.scrollTop;
  hook().onMessageAppended('incoming');
  t.rows = [...t.rows, { id: `new${t.rows.length}`, h: 37 }];
  rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching }));
  if (el.scrollTop !== was) rtl.fireEvent.scroll(el);
}

// Someone leaves a chat 60 px above its end. With a room that is 81 px taller when they are back, as without the draft of
// five lines it had or the panel beside it, that place is past the end.
for (const what of [
  'is taller when they are back',
  'gets taller once they are back',
  'gets taller once they are back, and lower with a new draft',
  'is taller when they are back, with a refresh on its way',
  'is as it was',
]) {
  test(`new messages are followed in a chat opened again near its end, in a room that ${what}`, () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const small = what === 'is as it was' ? CLIENT_HEIGHT : CLIENT_HEIGHT - 81;
    const t: Thread = { rows: textRows('a', 46), top: 0, client: small };
    const restore = installRows(t);
    const room = (client: number) => {
      t.client = client;
      fireEvent.scroll(screen.getByTestId('thread'));
    };
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      const fetching = what.endsWith('on its way');
      leaveAndComeBack(t, rerender, { client: what.startsWith('gets') ? small : CLIENT_HEIGHT, fetching });
      if (what.startsWith('gets')) {
        assert.equal(el.scrollTop, 4221, 'the chat did not open at the place they left');
        room(CLIENT_HEIGHT);
      }
      if (what.endsWith('new draft')) {
        room(small);
        assert.equal(el.scrollTop, rowsMax(t), 'the newest message is under the draft');
      }
      if (fetching) {
        messageArrives(t, rerender, true);
        assert.equal(el.scrollTop, 4200, 'the place was given up with the refresh on its way');
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      }
      for (const message of ['first', 'second']) {
        messageArrives(t, rerender);
        assert.equal(el.scrollTop, rowsMax(t), `the ${message} message is below the fold`);
      }
      t.rows = textRows('b', 46);
      rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
      assert.equal(el.scrollTop, 1000, 'the other chat lost its place');
    } finally {
      restore();
    }
  });
}

// The image above them is an archived one, whose preview is not as high.
test('a new message moves no reader further back in a chat opened again, and leaves them the place they are kept on', async () => {
  const { render, screen, cleanup } = rtl;
  cleanup();
  const rowsOfA = (over: Partial<Row>): Row[] => textRows('a', 46).map(r => (r.id === 'a2' ? { ...r, ...over } : r));
  const t: Thread = { rows: rowsOfA({ img: 200 }), top: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    leaveAndComeBack(t, rerender, { above: 160, rows: rowsOfA({ img: 40, as: 'preview' }) });
    messageArrives(t, rerender);
    assert.equal(el.scrollTop, 4080);
    for (const img of [0, 200]) {
      t.rows = [...rowsOfA({ img }), ...t.rows.slice(46)];
      rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    }
    hook().onMediaLoad({ currentTarget: container.querySelector('[data-img]') });
    await nextFrame();
    assert.equal(el.scrollTop, 4240, 'they are not on the place they left');
  } finally {
    restore();
  }
});

// What is still to get its height from the message they were on down brings a place past the end within reach.
for (const { what, at, row = {}, media = {}, kept } of [
  { what: 'an image below their message is not loaded', at: 44, kept: true },
  { what: 'the image above the text of their message is not loaded', at: 42, row: { imgFirst: true }, kept: true },
  { what: 'an archived image below their message is not fetched', at: 44, row: { as: 'preview' }, kept: true },
  { what: 'a video below their message is not loaded', at: 44, row: { as: 'video' }, kept: true },
  { what: 'an image below their message has failed', at: 44, media: { complete: true }, kept: false },
  {
    what: 'a video below their message has its size',
    at: 44,
    row: { as: 'video' },
    media: { readyState: 1 },
    kept: false,
  },
  { what: 'a video below their message has failed', at: 44, row: { as: 'video' }, media: { error: {} }, kept: false },
  { what: 'an image above their message is not loaded', at: 41, kept: false },
  { what: 'an archived image above their message is not fetched', at: 2, row: { as: 'preview' }, kept: false },
] as Array<{ what: string; at: number; row?: Partial<Row>; media?: object; kept: boolean }>) {
  test(`a place past the end of a chat opened again is ${kept ? 'kept' : 'given up for new messages'} when ${what}`, async () => {
    const { render, screen, cleanup } = rtl;
    cleanup();
    const rowsOfA = (over: Partial<Row>): Row[] => textRows('a', 46).map((r, i) => (i === at ? { ...r, ...over } : r));
    const t: Thread = { rows: rowsOfA({ img: 0, ...row }), top: 0, client: CLIENT_HEIGHT - 81 };
    const restore = installRows(t);
    try {
      const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      leaveAndComeBack(t, rerender);
      for (const [name, value] of Object.entries(media)) {
        Object.defineProperty(container.querySelector('[data-img]'), name, { value });
      }
      messageArrives(t, rerender);
      assert.equal(el.scrollTop, kept ? 4200 : 4237);
      if (!kept) return;
      for (const img of [0, 200]) {
        t.rows = [...rowsOfA({ ...row, as: undefined, img }), ...t.rows.slice(46)];
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      }
      hook().onMediaLoad({ currentTarget: container.querySelector('[data-img]') });
      await nextFrame();
      assert.equal(el.scrollTop, 4221, 'they are not on the place they left');
    } finally {
      restore();
    }
  });
}

// The last image that was to come has made too little room: that is the end of the thread for good.
test('a chat opened again whose last image leaves the place they left past its end is at its bottom', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const rowsOfA = (img: number): Row[] => textRows('a', 46).map(r => (r.id === 'a44' ? { ...r, img } : r));
  const t: Thread = { rows: rowsOfA(200), top: 0, client: CLIENT_HEIGHT - 81 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    leaveAndComeBack(t, rerender, { rows: rowsOfA(0) });
    t.rows = rowsOfA(200);
    hook().onMediaLoad({ currentTarget: container.querySelector('[data-img]') });
    await nextFrame();
    assert.equal(el.scrollTop, 4400);
    fireEvent.scroll(el);
    t.client = CLIENT_HEIGHT - 81;
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, rowsMax(t), 'the newest message is under the draft');
  } finally {
    restore();
  }
});

// The panel beside the chat makes its room narrower and its text longer. When that closes, the thread is shorter and the
// browser moves a reader near the end to the new one: where they are put back from there has its own event a frame later.
for (const reopened of [false, true]) {
  test(`${reopened ? 'the place in a chat opened again' : 'a found message'} near the end is kept as the panel beside it opens, closes and opens again`, () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const t: Thread = { rows: textRows('a', 46), top: 0 };
    const restore = installRows(t);
    const browser = installObserver(t);
    try {
      const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      browser.draw();
      fireEvent.scroll(el);
      if (reopened) {
        readerScrollsTo(el, 4150);
        comeBack(t, rerender, t.rows);
        browser.draw();
      } else {
        pageGoesTo(t, 'a43');
        fireEvent.scroll(el);
      }
      assert.equal(el.scrollTop, 4150);
      for (const [panel, width, h] of [
        ['open', 300, 150],
        ['closed', 500, 100],
        ['open again', 300, 150],
        ['closed again', 500, 100],
      ] as const) {
        t.rows = t.rows.map(r => ({ ...r, h }));
        Object.defineProperty(el, 'clientWidth', { configurable: true, value: width });
        browser.draw();
        fireEvent.scroll(el);
        assert.equal(el.scrollTop, reopened ? 41 * h + 50 : 43 * h - 150, `they are moved with the panel ${panel}`);
      }
    } finally {
      restore();
      browser.restore();
    }
  });
}

/** The panel beside the chat opens or closes, which makes the text of every row longer or shorter. */
function panelMoves(t: Thread, width: number, h: number): void {
  t.rows = t.rows.map(r => ({ ...r, h }));
  Object.defineProperty(rtl.screen.getByTestId('thread'), 'clientWidth', { configurable: true, value: width });
}

/** A browser tells of a scroll only where the position is another one than when it last did. */
function scrollEvents(el: HTMLElement): () => void {
  let told = el.scrollTop;
  return () => {
    if (el.scrollTop === told) return;
    told = el.scrollTop;
    rtl.fireEvent.scroll(el);
  };
}

/** The first row in view, and where. */
function inView(): string {
  const row = [...document.querySelectorAll('[data-id]')].find(r => r.getBoundingClientRect().bottom > 0);
  return `${row?.getAttribute('data-id')} at ${row?.getBoundingClientRect().top}`;
}

// The commit without the panel writes where they are, and the event of the browser's own move to the new end is that write.
test('a reader whom a wider room leaves at the bottom while an older page is on its way is kept there', () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46).map((r, i) => (i >= 2 && i <= 4 ? { ...r, img: 0 } : r)), top: 0 };
  const restore = installRows(t);
  const browser = installObserver(t);
  try {
    const { rerender } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    const scrolled = scrollEvents(el);
    const images = (img: number) => {
      t.rows = t.rows.map(r => (r.img === undefined ? r : { ...r, img }));
      browser.draw();
      scrolled();
    };
    panelMoves(t, 300, 200);
    images(200);
    el.scrollTop = rowsMax(t) - 420;
    scrolled();
    hook().onOlderMessagesRequested();
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

    panelMoves(t, 500, 100);
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));
    scrolled();
    browser.draw();
    assert.equal(el.scrollTop, rowsMax(t));
    t.client = CLIENT_HEIGHT - 61;
    browser.draw();
    assert.equal(el.scrollTop, rowsMax(t), 'the newest message is under the draft');
    scrolled();
    images(20);
    assert.equal(el.scrollTop, rowsMax(t), 'images whose downloads broke off took them from the bottom');
  } finally {
    restore();
    browser.restore();
  }
});

// What was between the message they were on and the one the longer text shows them now is not above them any more. A
// browser tells of the room and of the images in the order in which each was first watched, and of a load before both.
for (const first of ['room', 'images', 'loads'] as const) {
  for (const what of ['grow in the same frame', 'grow later', 'get lower with it'] as const) {
    test(`images that ${what} move no reader in a room that got narrower with an older page on its way, told of the ${first} first`, async () => {
      const { render, screen, fireEvent, cleanup } = rtl;
      cleanup();
      const t: Thread = { rows: textRows('a', 46), top: 0 };
      const restore = installRows(t);
      const browser = installObserver(t);
      const images = (img: number) => {
        t.rows = t.rows.map((r, i) => (i === 20 || i === 22 ? { ...r, img } : r));
      };
      try {
        if (first !== 'room') images(0);
        const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
        const el = screen.getByTestId('thread');
        fireEvent.scroll(el);
        const scrolled = scrollEvents(el);
        images(what === 'get lower with it' ? 200 : 0);
        panelMoves(t, 500, 100);
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
        browser.draw();
        el.scrollTop = 3050;
        scrolled();
        hook().onOlderMessagesRequested();
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows, fetching: true }));

        panelMoves(t, 300, 200);
        const seen = inView();
        if (what === 'grow later') browser.draw();
        scrolled();
        images(what === 'get lower with it' ? 150 : 200);
        if (first === 'loads') {
          container.querySelectorAll('img').forEach(currentTarget => hook().onMediaLoad({ currentTarget }));
          await nextFrame();
        }
        browser.draw();
        scrolled();
        assert.equal(inView(), seen);

        t.rows = [...textRows('p', 20, 200), ...t.rows];
        rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
        assert.equal(inView(), seen, 'the older page moved them');
      } finally {
        restore();
        browser.restore();
      }
    });
  }
}

for (const what of ['the composer grows', 'the room gets narrower']) {
  test(`a thread at its bottom keeps the message the page went to in view when ${what}`, async () => {
    const { render, screen, fireEvent, cleanup } = rtl;
    cleanup();
    const rowsOfA = (img: number, h = 100): Row[] =>
      textRows('a', 46).map(r => (r.id === 'a45' ? { ...r, h, img } : r));
    const t: Thread = { rows: rowsOfA(0), top: 0 };
    const restore = installRows(t);
    try {
      const { container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
      const el = screen.getByTestId('thread');
      fireEvent.scroll(el);
      pageGoesTo(t, 'a44');
      fireEvent.scroll(el);
      t.rows = rowsOfA(180);
      hook().onMediaLoad({ currentTarget: container.querySelector('img') });
      await nextFrame();
      assert.equal(el.scrollTop, 4380);
      fireEvent.scroll(el);
      if (what === 'the composer grows') {
        t.client = CLIENT_HEIGHT - 60;
      } else {
        t.rows = rowsOfA(180, 220);
        Object.defineProperty(el, 'clientWidth', { configurable: true, value: 300 });
      }
      fireEvent.scroll(el);
      assert.equal(el.scrollTop, 4400);
    } finally {
      restore();
    }
  });
}

test('a chat only its history fills opens at its saved spot when that lands', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const g: Geometry = { height: 4600, top: 0 };
  const restore = installGeometry(g);
  try {
    const { rerender } = render(createElement(Probe, { chatId: 'A' }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1000);
    g.height = SPINNER_HEIGHT;
    rerender(createElement(Probe, { chatId: 'B', loaded: false }));
    fireEvent.scroll(el);
    rerender(createElement(Probe, { chatId: 'A', loaded: false, fetching: true })); // back, with no row to show yet
    g.height = 4600;
    rerender(createElement(Probe, { chatId: 'A', fetching: false }));
    assert.equal(el.scrollTop, 1000);
  } finally {
    restore();
  }
});

// A correction raises a scroll event of its own, which the hook skips as its write: the correction is what records
// the spot it moved the reader to, so a chat left without scrolling again reopens on the message they were on.
test('a chat left right after a correction for an image above the reader reopens on the message they were on', async () => {
  const { render, screen, fireEvent, cleanup } = rtl;
  cleanup();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[10] = { id: 'a10', h: 100, img: 0 };
  const restore = installRows(t);
  try {
    const { rerender, container } = render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = screen.getByTestId('thread');
    fireEvent.scroll(el);
    readerScrollsTo(el, 1210); // the reader reads back in A, a12 the first row they see
    t.rows[10] = { id: 'a10', h: 100, img: 300 };
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a10"]') });
    await nextFrame();
    fireEvent.scroll(el); // the correction's own event
    assert.equal(el.scrollTop, 1510, 'the image above the reader moved them');

    const rowsOfA = t.rows;
    t.rows = textRows('b', 46);
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows })); // the reader opens B without scrolling
    fireEvent.scroll(el);
    t.rows = rowsOfA;
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows })); // and comes back
    fireEvent.scroll(el);
    assert.equal(el.scrollTop, 1510, 'A reopened at the spot from before the image grew');
  } finally {
    restore();
  }
});

function queuedMediaFrames() {
  const original = { raf: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  let nextId = 0;
  const pending = new Map<number, FrameRequestCallback>();
  const canceled = new Set<number>();
  const ran: number[] = [];
  globalThis.requestAnimationFrame = callback => {
    const id = ++nextId;
    pending.set(id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = id => {
    pending.delete(id);
    canceled.add(id);
  };
  return {
    pending,
    canceled,
    ran,
    flush() {
      for (const id of [...pending.keys()]) {
        if (!pending.has(id)) continue;
        const callback = pending.get(id)!;
        pending.delete(id);
        assert.equal(canceled.has(id), false);
        ran.push(id);
        callback(0);
      }
    },
    restore() {
      pending.clear();
      globalThis.requestAnimationFrame = original.raf;
      globalThis.cancelAnimationFrame = original.cancel;
    },
  };
}

test('a decode in the next chat is corrected when it arrives before the retired frame', () => {
  rtl.cleanup();
  const frames = queuedMediaFrames();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[10].img = 0;
  const restore = installRows(t);
  try {
    const { rerender, container } = rtl.render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = rtl.screen.getByTestId('thread');
    rtl.fireEvent.scroll(el);
    readerScrollsTo(el, 1210);
    t.rows[10].img = 300;
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a10"]') });
    assert.equal(frames.pending.size, 1);

    t.rows = textRows('b', 46);
    t.rows[10].img = 0;
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
    rtl.fireEvent.scroll(el);
    readerScrollsTo(el, 1210);
    assert.equal(el.scrollTop, 1210);
    t.rows[10].img = 300;
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="b10"]') });
    frames.flush();
    assert.equal(el.scrollTop, 1510);
    frames.flush();
    assert.equal(el.scrollTop, 1510);
    assert.equal(
      frames.ran.some(id => frames.canceled.has(id)),
      false,
    );
  } finally {
    rtl.cleanup();
    restore();
    frames.restore();
  }
});

test('unmount cancels a pending media frame', () => {
  rtl.cleanup();
  const frames = queuedMediaFrames();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[10].img = 0;
  const restore = installRows(t);
  try {
    const { container, unmount } = rtl.render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = rtl.screen.getByTestId('thread');
    rtl.fireEvent.scroll(el);
    readerScrollsTo(el, 1210);
    t.rows[10].img = 300;
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a10"]') });
    assert.equal(frames.pending.size, 1);
    unmount();
    assert.equal(frames.pending.size, 0);
    frames.flush();
    assert.equal(frames.ran.length, 0);
  } finally {
    rtl.cleanup();
    restore();
    frames.restore();
  }
});

test('returning to the same chat starts a new media-frame visit', () => {
  rtl.cleanup();
  const frames = queuedMediaFrames();
  const t: Thread = { rows: textRows('a', 46), top: 0 };
  t.rows[10].img = 0;
  const restore = installRows(t);
  try {
    const { rerender, container } = rtl.render(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    const el = rtl.screen.getByTestId('thread');
    rtl.fireEvent.scroll(el);
    readerScrollsTo(el, 1210);
    t.rows[10].img = 300;
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a10"]') });
    const retired = [...frames.pending.keys()][0];
    assert.ok(retired !== undefined);
    const retiredLoad = hook().onMediaLoad;
    const retiredMedia = container.querySelector('img[data-img="a10"]');
    assert.ok(retiredMedia);
    const rowsOfA = t.rows;
    t.rows = textRows('b', 46);
    rerender(createElement(RowsProbe, { chatId: 'B', rows: t.rows }));
    rtl.fireEvent.scroll(el);
    t.rows = rowsOfA.map((row, i) => (i === 10 ? { ...row, img: 0 } : row));
    rerender(createElement(RowsProbe, { chatId: 'A', rows: t.rows }));
    rtl.fireEvent.scroll(el);
    readerScrollsTo(el, 1220);
    assert.equal(retiredMedia.isConnected, false);
    retiredLoad({ currentTarget: retiredMedia });
    assert.equal(frames.pending.size, 0);
    t.rows[10].img = 300;
    hook().onMediaLoad({ currentTarget: container.querySelector('img[data-img="a10"]') });
    assert.ok(frames.canceled.has(retired));
    frames.flush();
    assert.equal(frames.ran.includes(retired), false);
    assert.equal(el.scrollTop, 1520);
    frames.flush();
    assert.equal(el.scrollTop, 1520);
  } finally {
    rtl.cleanup();
    restore();
    frames.restore();
  }
});
