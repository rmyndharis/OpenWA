import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { isIdOf } from '../utils/chatMessages.ts';
import { decideScroll, type ScrollDirection, type ScrollGeometry } from '../utils/scrollDecision.ts';

/**
 * Decide the restore target on a chat switch or load-resolve.
 *
 * Inputs:
 *   - nextChatId: chat we are ENTERING (or null if no chat selected)
 *   - isLoaded:   is the next chat's content rendered now?
 *   - savedScrollTop: previously-saved scrollTop for nextChatId (or undefined)
 *
 * Output: { restore: 'saved' | 'bottom' | null }
 *   - restore: 'saved' = write scrollTop = the saved value; 'bottom' = scrollHeight;
 *              null = do nothing (still loading / deselected).
 *
 * NOTE: there is deliberately no "save the leaving chat's scrollTop" step here. A layout effect
 * runs AFTER React has already swapped the container's content to the NEW chat, so a post-swap
 * read captures the NEW content's (possibly clamped) scrollTop, not the leaving chat's position —
 * saving then restores the returning chat to the TOP. Instead the scroll listener saves the live
 * scrollTop continuously (see below), so the map always holds each chat's last REAL position.
 *
 * This is a pure function so it can be unit-tested without React.
 */
export interface RestoreDecision {
  restore: 'saved' | 'bottom' | null;
}

export function decideRestoreTarget(
  nextChatId: string | null,
  isLoaded: boolean,
  savedScrollTop: number | undefined,
): RestoreDecision {
  const restore: 'saved' | 'bottom' | null =
    nextChatId !== null && isLoaded ? (savedScrollTop !== undefined ? 'saved' : 'bottom') : null;

  return { restore };
}

/**
 * Per-chat scroll-position memory + auto-scroll heuristic.
 *
 * - On chat switch (and once content for the new chat has actually rendered):
 *   saves the leaving chat's scrollTop, restores the entering chat's saved
 *   scrollTop, or jumps to bottom on first visit. All synchronously, before
 *   paint, via useLayoutEffect — no visible "jump" or smooth-scroll animation.
 * - The hook depends on BOTH activeChatId AND isLoaded so that a cold-open
 *   (spinner first, then data) correctly waits to restore until the messages
 *   list is mounted with non-zero scrollHeight.
 * - On message append: `onMessageAppended(direction)` snapshots the geometry
 *   BEFORE the new message is committed and decides whether the thread follows
 *   it; the scroll-to-bottom (if any) is applied by the commit that grows the
 *   thread, so the new message is already in the DOM. A frame is not that
 *   commit: it can run between the cache write and the render.
 * - Pinned-to-bottom: media (`<img>`/`<video>`) has no intrinsic size before it
 *   decodes, so the container's scrollHeight GROWS after the initial restore —
 *   silently un-bottoming the view (the thread looks like it "opened at the
 *   top"). While pinned, each `onMediaLoad` re-pins to the bottom; the pin
 *   releases as soon as the USER scrolls away from the bottom (and re-arms when
 *   they scroll back), so late-decoding media never yanks a reading user.
 * - Reading further back: the same late-decode growth, above a viewport that is
 *   NOT pinned to the bottom, holds the user's position instead of re-pinning
 *   (`applyMediaGrowth`). The baseline comes from
 *   `measureMedia`, a ref callback that records each element's box height at
 *   DOM insertion, because a height read inside the load handler is already
 *   post-decode and would measure the growth as zero. It corrects only for
 *   media above the reading position: growth below it moves nothing on screen.
 *
 * Mount the returned `containerRef` on the scroll container (the `.room-messages`
 * div in Chats.tsx). The Map of saved positions lives in a ref so it doesn't
 * trigger renders and is garbage-collected when the host component unmounts. A chat the
 * reader left at the bottom has no entry (it reopens at its newest message), however
 * much arrived after their last scroll. The key names a thread, not just a chat: the
 * caller puts the session into it, since one chat id can have a thread in two sessions.
 */

/** Distance from the bottom (px) within which the user still counts as "at the bottom". */
const BOTTOM_PIN_THRESHOLD_PX = 24;

/** Pure geometry check, exported for tests: is the viewport (nearly) at the container's bottom? */
export function isNearBottom(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight <= BOTTOM_PIN_THRESHOLD_PX;
}

/**
 * Whether media that just finished loading sits above the reading position, taking both edges in
 * viewport coordinates. This is the one distinction native scroll anchoring made, and the reason
 * the correction cannot be a bare `scrollHeight` delta: growth BELOW the fold moves nothing on
 * screen, so adding it to `scrollTop` would drag the reader toward the newest messages instead of
 * holding them still. The thread is not virtualized, so every image between the reader and the
 * bottom fires one of these.
 *
 * Media straddling the top edge answers false. Only the part above the edge displaces anything, so
 * a full correction would overshoot, and leaving it uncorrected errs in the direction the reader
 * was already travelling rather than against it.
 */
export function grewAboveReadingPosition(mediaBottom: number, containerTop: number): boolean {
  return mediaBottom <= containerTop;
}

/**
 * How much `scrollTop` must gain to hold the reader still after a media element finished decoding,
 * or null when nothing on screen moved. This is a DELTA, not an absolute target, so the caller adds
 * it to the LIVE scrollTop at apply time: two elements decoding in one frame each contribute their
 * own growth and the reader is held through the sum, where a captured absolute would have the second
 * write overwrite the first with the same value and under-correct. It is negative for one that got
 * lower, as an image does whose download breaks off.
 *
 * `seededHeight` is the element's box height recorded when it MOUNTED. That matters: by the time a
 * `load` handler runs, the decoded size is already in layout, and every geometry read there flushes
 * it, so a baseline taken in the handler measures the growth as zero and the correction never
 * fires. DOM insertion is the one moment a browser guarantees is pre-decode.
 *
 * The growth is subtracted from the bottom edge before the above/below question is asked, because
 * `mediaBottom` is read post-decode: an element that displaced the reader can already measure below
 * the container's top edge by exactly the amount it grew.
 */
export function correctionForMediaGrowth(
  seededHeight: number,
  currentHeight: number,
  mediaBottom: number,
  containerTop: number,
): number | null {
  const grew = currentHeight - seededHeight;
  if (grew === 0) return null;
  return grewAboveReadingPosition(mediaBottom - grew, containerTop) ? grew : null;
}

/** Marks the direct children of the scroll container a reader can be held in place by. */
export const SCROLL_ANCHOR_ATTRIBUTE = 'data-scroll-anchor';

/** A row of the thread: its two ids, how far under the top edge it was, and how many rows were above it. */
interface AnchorRow {
  key: string | null;
  wa: string | null;
  top: number;
  above: number;
}

/** Where a reader is: what the thread was scrolled to, and its rows from the top edge down, then the one above it. */
interface ScrollAnchor {
  scrollTop: number;
  rows: AnchorRow[];
}

const anchorRows = (container: HTMLElement): Element[] =>
  Array.from(container.children).filter(child => child.hasAttribute(SCROLL_ANCHOR_ATTRIBUTE));

/** The WhatsApp id on a row, which stays when a refresh draws the live copy of a message anew as its stored row. */
const waIdOf = (row: Element): string | null => row.getAttribute('data-wa-message-id') || null;

const contentTop = (container: HTMLElement, row: Element): number =>
  row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;

/**
 * Where a row of an anchor is among the rows now, -1 when it is gone. A history read since WhatsApp moved the chat to the
 * lid names its message by that.
 */
const indexOfRow = (rows: Element[], { key, wa }: AnchorRow): number => {
  const at = rows.findIndex(
    row => row.getAttribute(SCROLL_ANCHOR_ATTRIBUTE) === key || (wa !== null && waIdOf(row) === wa),
  );
  if (at !== -1 || wa === null) return at;
  const isRow = isIdOf(wa);
  return rows.findIndex(row => isRow(waIdOf(row) ?? ''));
};

/** What a reader is held by: the first row of the anchor that is still there, and where it is among the rows now. */
function heldRow(rows: Element[], anchor: ScrollAnchor | null): { row: AnchorRow; at: number } | null {
  for (const row of anchor?.rows ?? []) {
    const at = indexOfRow(rows, row);
    if (at !== -1) return { row, at };
  }
  return null;
}

/**
 * The rows that say where the reader is, each with how far it is under the visible top edge: what older rows landing
 * above must hold still, whatever grew elsewhere in the thread meanwhile. Added to what the thread was scrolled to that
 * is the place of the row in the content, which changes only when something above the row grew, so a reader who scrolls
 * while the rows are still to come is not counted as the content moving.
 *
 * All from the top edge down, since the first of them can be gone by then: a refresh takes the oldest away, and one that
 * was being sent, or that was deleted for everyone and only the history had, is drawn anew under other ids. A reader inside
 * the last message has nothing else in view, so the one above it comes last.
 */
function readingAnchor(container: HTMLElement): ScrollAnchor {
  const { top } = container.getBoundingClientRect();
  const rows: AnchorRow[] = [];
  let passed: AnchorRow[] = [];
  anchorRows(container).forEach((row, above) => {
    const box = row.getBoundingClientRect();
    const place = { key: row.getAttribute(SCROLL_ANCHOR_ATTRIBUTE), wa: waIdOf(row), top: box.top - top, above };
    if (box.bottom > top) rows.push(place);
    // One that is not laid out is nowhere, so not above them either.
    else if (box.height > 0) passed = [place];
  });
  return { scrollTop: container.scrollTop, rows: [...rows, ...passed] };
}

/**
 * Where a saved spot is in the thread now: its offset, moved along with the row that holds the reader. Above that row an
 * older page can have landed while they were in another chat, a refresh can have taken rows away, and the images have no
 * height until they decode again, so it is read live.
 */
function savedSpotTop(container: HTMLElement, spot: ScrollAnchor): number {
  const rows = anchorRows(container);
  const held = heldRow(rows, spot);
  if (!held) return spot.scrollTop;
  const top = contentTop(container, rows[held.at]) - held.row.top;
  // What they had above that row is gone, and nothing else is there: from now on the row itself is their place.
  if (top < 0) for (const row of spot.rows.slice(spot.rows.indexOf(held.row))) row.top += top;
  // Never the very top, where the thread is as it opens: with no scroll event from there, the older page they were in
  // would not be asked for.
  return Math.max(top, 1);
}

/** How much higher a media element is than when its height was last recorded. */
const grownBy = (media: Element, heights: WeakMap<Element, number>): number =>
  media.getBoundingClientRect().height - (heights.get(media) ?? 0);

/** Whether an image or a video is still to get its height. One that failed keeps the box it has. */
const isLoading = (media: Element): boolean =>
  media instanceof HTMLImageElement
    ? !media.complete
    : media instanceof HTMLVideoElement && !media.error && media.readyState === 0;

export function useChatScrollPosition(
  activeChatId: string | null,
  isLoaded: boolean,
  /**
   * Whether rows may land that no event announces: a page is out, a history that was refused is still to come, or a
   * message read while it was being sent is asked about.
   */
  olderRowsDue: boolean,
): {
  containerRef: RefObject<HTMLDivElement | null>;
  onMessageAppended: (direction: ScrollDirection) => void;
  /** Pass the load event through: which element grew decides whether the reader moved at all. */
  onMediaLoad: (event?: { currentTarget: Element | null }) => void;
  /** Ref callback for every inline media element; seeds the pre-decode height onMediaLoad needs. */
  measureMedia: (el: Element | null) => void;
  /** Call when an older page is requested; the reading position is held once it lands. */
  onOlderMessagesRequested: () => void;
  /**
   * Scrolls a row of the thread to its middle, as a search hit does. Whether the reader is at the bottom is then read
   * from where the jump left them, and the row stays in view until they scroll.
   */
  showRow: (row: Element) => void;
  /** The open chat goes on as `chatId`: the reader is to be found there where they are now, or where they are held. */
  keepPlaceAs: (chatId: string) => void;
} {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Each chat's saved offset, with the rows the reader was on (see savedSpotTop).
  const scrollMap = useRef<Map<string, ScrollAnchor>>(new Map());
  const prevChatIdRef = useRef<string | null>(null);
  const pinnedRef = useRef<boolean>(true);
  // Whether the visible chat's messages have rendered. While a chat loads, the container shows only a
  // spinner and the browser clamps scrollTop to it; that clamp arrives as a scroll event and is not a
  // position to remember.
  const loadedRef = useRef<boolean>(false);
  // A 'saved' restore writes scrollTop BEFORE media decodes — the browser clamps the write to the
  // still-short scrollHeight and the thread lands at the top. The saved value lives here and is
  // re-applied on every media decode until the user scrolls (any genuine scroll cancels it). A row the page went to is
  // kept in its place the same way; while pinned, it is how far the bottom is followed (see showRow).
  const pendingRestoreRef = useRef<ScrollAnchor | null>(null);
  // Whether that is a row the page went to on this visit. The thread is there then, not on its way, and what arrives is
  // followed as if nothing was pending.
  const atFoundRowRef = useRef<boolean>(false);
  // Where our own last write left the thread, so the scroll listener can skip the event it raised (a genuine
  // user scroll both updates the pin state / position map AND cancels pendingRestore; our writes must do
  // neither). That event reports the position by value, and so does the clamp event a content swap queued
  // before a write that then moved nothing. A browser raises one event per frame however many writes the
  // frame held, so a flag cleared by a write that moved nothing handed the frame's one event to the reader.
  const programmaticTopRef = useRef<number | null>(null);
  // The container and its size when it was last looked at (see followBox).
  const boxRef = useRef<{ el: HTMLDivElement; width: number; height: number } | null>(null);
  // A live message the thread is to follow, until the commit that adds its row applies it (see the layout effect
  // after the landing of older rows). `duringPage`: announced while such rows were due.
  const pendingFollowRef = useRef<{
    chat: string | null;
    direction: ScrollDirection;
    geometry: ScrollGeometry;
    duringPage: boolean;
  } | null>(null);
  // See the layout effect below.
  const prevScrollHeightRef = useRef<number>(0);
  const awaitingOlderRowsRef = useRef<boolean>(false);
  const olderRowsWereDueRef = useRef<boolean>(false);
  // Where the landing holds the reader: read when older rows are first due, and again whenever the reader, an image or a
  // commit moved something since. See the landing effect.
  const olderAnchorRef = useRef<ScrollAnchor | null>(null);
  // The chat whose thread was still loading when the reader sent a message in it, until its restore decision.
  const sentWhileLoadingRef = useRef<string | null>(null);
  // Box height of each mounted media element, recorded at DOM insertion: the one moment a browser
  // guarantees is before the decode. A WeakMap so entries die with the nodes on a chat switch.
  const mediaHeights = useRef(new WeakMap<Element, number>());
  // Media that is not loaded yet, and what watches it (see measureMedia).
  const loadingMediaRef = useRef(new Set<Element>());
  const mediaObserverRef = useRef<ResizeObserver | null>(null);
  // Media whose load arrived since the last frame, for the reading-position correction in applyMediaGrowth.
  const decodedMediaRef = useRef<Element[]>([]);
  const mediaFramesRef = useRef(new Set<number>());
  const mediaVisitRef = useRef(0);

  // Each visit owns its frames and queue, including a return to the same chat.
  const retireMediaFrames = useCallback(() => {
    for (const frame of mediaFramesRef.current) cancelAnimationFrame(frame);
    mediaFramesRef.current.clear();
    decodedMediaRef.current = [];
    mediaVisitRef.current += 1;
  }, []);
  const scheduleMediaFrame = useCallback((apply: () => void) => {
    const visit = mediaVisitRef.current;
    const frame = requestAnimationFrame(() => {
      mediaFramesRef.current.delete(frame);
      if (mediaVisitRef.current === visit) apply();
    });
    mediaFramesRef.current.add(frame);
  }, []);

  useEffect(() => () => retireMediaFrames(), [retireMediaFrames]);

  const writeScrollTop = useCallback((el: HTMLDivElement, top: number) => {
    el.scrollTop = top;
    // The read-back, not `top`: the browser clamps a write to the content.
    programmaticTopRef.current = el.scrollTop;
  }, []);

  const pinToBottom = useCallback(
    (el: HTMLDivElement) => {
      writeScrollTop(el, el.scrollHeight);
      pinnedRef.current = true;
      // A pin is a look at the box it was made for: a container that changes size before its first report (the draft
      // of a reopened chat lands in the commit after the room mounted) is still followed.
      boxRef.current = { el, width: el.clientWidth, height: el.clientHeight };
    },
    [writeScrollTop],
  );

  // A pin that follows the thread (a live message, a decoded image) forgets the chat's remembered offset too: the
  // reader is at the bottom again, and the offset from before the thread grew would bring them back above it. For
  // the same reason a saved spot still waiting for media is no longer theirs to be put back on.
  const followBottom = useCallback(
    (el: HTMLDivElement) => {
      pinToBottom(el);
      pendingRestoreRef.current = null;
      if (prevChatIdRef.current !== null) scrollMap.current.delete(prevChatIdRef.current);
    },
    [pinToBottom],
  );

  // Remember where the reader is in a chat, by the one rule every writer of the map follows: at the bottom is a
  // state, not an offset, because the thread keeps growing under a reader who follows it: whatever took them there, that
  // is where they are kept from now on. `place` is where they are, when that has just been read: it takes the box of
  // every row.
  const rememberPosition = useCallback((chatId: string, el: HTMLDivElement, place: ScrollAnchor | null = null) => {
    if (isNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight)) {
      pinnedRef.current = true;
      scrollMap.current.delete(chatId);
    } else scrollMap.current.set(chatId, place ?? readingAnchor(el));
  }, []);

  // Whether the thread can still get longer from the message of a saved spot down, which is what brings a spot past its
  // end within reach: rows are due, or an image has no height yet (an archived one is not drawn before it is fetched).
  // What is above that message moves it and the end alike.
  const onItsWay = useCallback((el: HTMLDivElement): boolean => {
    if (awaitingOlderRowsRef.current) return true;
    const rows = anchorRows(el);
    const held = heldRow(rows, pendingRestoreRef.current);
    const toCome = [...el.querySelectorAll('[aria-busy="true"]'), ...[...loadingMediaRef.current].filter(isLoading)];
    return toCome.some(
      media => !(held && rows[held.at].compareDocumentPosition(media) & Node.DOCUMENT_POSITION_PRECEDING),
    );
  }, []);

  const keepPlaceAs = useCallback(
    (chatId: string) => {
      const el = containerRef.current;
      if (!el || !loadedRef.current) return;
      const spot = pendingRestoreRef.current;
      // On the way to it the thread can be at its bottom only for now, too short until its images load.
      if (spot && onItsWay(el)) scrollMap.current.set(chatId, spot);
      else rememberPosition(chatId, el, spot);
    },
    [onItsWay, rememberPosition],
  );

  // Puts the reader back where they are kept after something moved the thread: on their spot, else at its bottom. A thread
  // at its bottom that a message the page went to has kept from the new one, with that message at the top edge, is not at
  // its bottom any more. One that stays too short for a saved spot, as in a room that got taller since, is.
  const keepPlace = useCallback(
    (el: HTMLDivElement) => {
      const spot = pendingRestoreRef.current;
      if (!spot) {
        if (pinnedRef.current) followBottom(el);
        return;
      }
      const top = savedSpotTop(el, spot);
      if (top > el.scrollHeight - el.clientHeight && !atFoundRowRef.current && !onItsWay(el)) {
        followBottom(el);
        return;
      }
      writeScrollTop(el, top);
      if (!pinnedRef.current || prevChatIdRef.current === null) return;
      pinnedRef.current = isNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
      rememberPosition(prevChatIdRef.current, el, spot);
    },
    [followBottom, onItsWay, rememberPosition, writeScrollTop],
  );

  // Holds the reader through the media that got higher or lower or whose load arrived since this last ran (see
  // settleMedia): sorted by document order, each element is read, re-seeded and counted before the next, so every one is
  // classified against where what grew above it leaves the reader. With an older page out, what is corrected for here
  // is added to the landing's anchor too, so the landing does not count the same pixels again; this runs before the
  // anchor is taken and before the landing measures it. Rows can have landed above by then, so whether an element was
  // above the reader is told by the row they are on, and by how far that moved.
  const applyMediaGrowth = useCallback(() => {
    const batch = [...loadingMediaRef.current]
      .filter(media => grownBy(media, mediaHeights.current) !== 0)
      .concat(decodedMediaRef.current.splice(0))
      .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    const cur = containerRef.current;
    if (!cur || batch.length === 0) return;
    const containerTop = cur.getBoundingClientRect().top;
    const anchor = awaitingOlderRowsRef.current ? olderAnchorRef.current : null;
    const rows = anchorRows(cur);
    const held = heldRow(rows, anchor);
    const { scrollTop, scrollHeight, clientHeight } = cur;
    // Near the end of a thread that got shorter the browser has moved them to its new bottom already.
    const clamped = isNearBottom(scrollTop, scrollHeight, clientHeight);
    const was = clamped ? scrollMap.current.get(prevChatIdRef.current ?? '') : undefined;
    let top = Math.max(scrollTop, was?.scrollTop ?? 0);
    for (const grown of batch) {
      const seeded = mediaHeights.current.get(grown);
      if (seeded === undefined) continue;
      const rect = grown.getBoundingClientRect();
      // The element has finished growing, so its current box is the baseline for any later change (a re-decode
      // on a src swap, a lazy dimension arriving).
      mediaHeights.current.set(grown, rect.height);
      const shift = anchor && held ? contentTop(cur, rows[held.at]) - anchor.scrollTop - held.row.top : 0;
      // What is above that row is above them. It and those after it have moved the row themselves.
      const over = held && rows[held.at].compareDocumentPosition(grown) & Node.DOCUMENT_POSITION_PRECEDING;
      const edge = over ? Infinity : containerTop + shift + top - scrollTop;
      const grew = correctionForMediaGrowth(seeded, rect.height, rect.bottom, edge);
      if (grew === null) continue;
      top += grew;
      if (anchor) anchor.scrollTop += grew;
      // Growth inside the row they are on leaves the top of that row where it was.
      if (held && rows[held.at].contains(grown)) held.row.top -= grew;
      prevScrollHeightRef.current += grew;
    }
    if (top === scrollTop) return;
    writeScrollTop(cur, top);
    // On the way to a saved spot, that is what is remembered.
    if (pendingRestoreRef.current || prevChatIdRef.current === null) return;
    // Rows that have landed are still to be corrected for: until then this is no place to read anything from.
    if (held && held.at !== held.row.above) return;
    rememberPosition(prevChatIdRef.current, cur);
  }, [rememberPosition, writeScrollTop]);

  const onOlderMessagesRequested = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    applyMediaGrowth();
    prevScrollHeightRef.current = el.scrollHeight;
    olderAnchorRef.current = readingAnchor(el);
    awaitingOlderRowsRef.current = true;
  }, [applyMediaGrowth]);

  // The container changes size under a thread that does not: the composer below it grows a line with its draft, a
  // banner opens above the composer, the room gets narrower and its text wraps anew. scrollTop stays where it was,
  // so the newest message of a thread at its bottom would end under the composer, and a message the thread is kept on
  // would leave the view, only to come back with the next image. Both are put back when the box is not the one last seen;
  // the first look at a container only records it. Any other reader further back keeps their offset from the top.
  const followBox = useCallback(
    (el: HTMLDivElement) => {
      const box = boxRef.current;
      const resized = box?.el === el && (box.width !== el.clientWidth || box.height !== el.clientHeight);
      boxRef.current = { el, width: el.clientWidth, height: el.clientHeight };
      if (!resized || !loadedRef.current) return;
      keepPlace(el);
      if (!awaitingOlderRowsRef.current) return;
      // In text that wraps anew they see another message, and what is to land is measured from that one.
      olderAnchorRef.current = null;
      onOlderMessagesRequested();
    },
    [keepPlace, onOlderMessagesRequested],
  );

  // jsdom and old browsers have no ResizeObserver: there the scroll listener below is the only caller.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => followBox(el));
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeChatId, followBox]);

  // Track pin state from scroll geometry: any scroll that lands at the bottom (ours or the user's)
  // pins; any scroll away (only ever the user's) unpins. The SAME listener saves the visible
  // chat's scrollTop on every genuine user scroll, so the per-chat position map always holds the
  // last REAL user position — saving at switch time would read post-swap (clamped) geometry and
  // restore garbage.
  // NOTE: an effect without a dep array re-runs on EVERY render, and React runs the previous
  // cleanup first — so the listener must be (re)attached unconditionally each run.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const onScroll = () => {
      // A container that grew clamps a thread at its bottom, and a layout later in the same commit can make it
      // shorter again: the event of that clamp comes before the observer's report, and reads as the reader having
      // left the bottom. The box is looked at first, so the thread is back at its bottom and the event is ours.
      const told = el.scrollTop;
      followBox(el);
      // Any event ends the marker's use: a reader who lands on the same offset later is the reader. Where the thread was
      // moved just now, that has its own event still to come.
      const ours = el.scrollTop === programmaticTopRef.current;
      if (el.scrollTop === told) programmaticTopRef.current = null;
      if (ours) return;
      const atBottom = isNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
      // Near the end an image that got lower, as one whose download breaks off, takes the reader to the new bottom. That
      // is not a scroll of theirs either: the image's own observer reports next, and puts them back (see measureMedia).
      const lower = (media: Element) => grownBy(media, mediaHeights.current) < 0;
      if (atBottom && mediaObserverRef.current && [...loadingMediaRef.current].some(lower)) return;
      // A genuine user scroll: cancels any pending restore, then updates pin + position map.
      pendingRestoreRef.current = null;
      pinnedRef.current = atBottom;
      // With older rows due, the landing holds the reader where they are now, not where they were when it began.
      const due = awaitingOlderRowsRef.current;
      if (due) onOlderMessagesRequested();
      const visibleChatId = prevChatIdRef.current;
      if (visibleChatId && loadedRef.current) rememberPosition(visibleChatId, el, due ? olderAnchorRef.current : null);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  });

  useLayoutEffect(() => {
    const next = activeChatId;
    const el = containerRef.current;
    // A new restore decision supersedes any pending one (it belongs to a different chat/visit).
    pendingRestoreRef.current = null;
    atFoundRowRef.current = false;
    // Same for older rows still to come: what their landing is measured against belongs to the thread as it was. This
    // effect is declared before the landing's, so the flag is gone before that could act on it.
    awaitingOlderRowsRef.current = false;
    if (next !== prevChatIdRef.current) retireMediaFrames();

    let saved = next !== null ? scrollMap.current.get(next) : undefined;
    // With none of its messages left, as in a chat that was cleared, a spot is no place any more.
    if (el && saved?.rows.length && !heldRow(anchorRows(el), saved)) saved = undefined;
    const decision = decideRestoreTarget(next, isLoaded, saved?.scrollTop);
    // A message the reader sent while this chat loaded opens it at that message, the way a send in a loaded chat
    // scrolls to it. Only in the chat it was sent in: the next restore decision, in whichever chat, forgets it.
    const sentWhileLoading = sentWhileLoadingRef.current === next;
    if (decision.restore !== null) sentWhileLoadingRef.current = null;

    if (el) {
      if (decision.restore !== null && sentWhileLoading) {
        followBottom(el);
      } else if (decision.restore === 'saved' && saved !== undefined) {
        pendingRestoreRef.current = saved; // re-applied on media loads until the user scrolls
        writeScrollTop(el, savedSpotTop(el, saved));
        pinnedRef.current = false; // a saved spot is (almost always) not the bottom
      } else if (decision.restore === 'bottom') {
        pinToBottom(el);
      }
    }

    prevChatIdRef.current = next;
    loadedRef.current = isLoaded;
  }, [activeChatId, isLoaded, followBottom, pinToBottom, writeScrollTop, retireMediaFrames]);

  // Older rows land ABOVE the viewport, so what the user was reading is pushed down by as much. They come with an older
  // page, with the history of a thread that was opened while it could not be read, and with a refresh, which can also
  // take the oldest rows away. Left alone the view jumps, and a thread at its bottom is not at its bottom any more.
  //
  // Where the reader is gets read when such rows are first due, and read again while they are (see olderAnchorRef), so
  // it is where they are when the rows land, and they are held by the first message they had that is still there. The
  // delta is how far that row moved, applied on the commit the rows land in. The older-page indicator is not one of
  // them: it takes no room in the thread (Chats.css), so it moves nothing when it appears. `scrollTop` is read live at
  // apply time, so a deliberate reposition made meanwhile survives. The restore machinery above is not reused: it
  // writes an ABSOLUTE target, which is unknowable here.
  useLayoutEffect(() => {
    const el = containerRef.current;
    const wereDue = olderRowsWereDueRef.current;
    olderRowsWereDueRef.current = olderRowsDue;
    // A chat shown again with its older page still out (leaving does not cancel it): the switch dropped what the
    // request recorded, so the page is held against where the restore has just put the reader instead.
    if (olderRowsDue && !awaitingOlderRowsRef.current) onOlderMessagesRequested();
    // While the rows are due and on the commit where that ends, not merely "not fetching": the request is made in a
    // scroll handler and the query only reports itself in flight a turn later, so any commit in between (a live
    // message, a media decode, another query resolving) would otherwise consume the pending correction.
    if (!el || !awaitingOlderRowsRef.current || !(olderRowsDue || wereDue)) return;
    applyMediaGrowth(); // a decode whose frame has not run yet is counted there, not in the anchor's move
    const height = prevScrollHeightRef.current;
    // How far what the reader was on moved. Measured on the element, not as a change of the
    // whole thread's height: a preview that swapped in below the reader, or a live message at the
    // bottom, is inside that height delta and moves nothing on screen, so
    // adding it dragged the reader down the thread. Where no message was in view the height delta is all there is.
    const anchor = olderAnchorRef.current;
    const rows = anchorRows(el);
    const held = heldRow(rows, anchor);
    let moved: number;
    let landed: boolean;
    if (anchor && held) {
      moved = contentTop(el, rows[held.at]) - anchor.scrollTop - held.row.top;
      // The rows can be due for minutes, and any commit can fall in that time. One with as many rows above the reader
      // as before is no landing if it moved them down: that is an image whose load is still to be handled, and it is
      // corrected for there. If it moved them up it drew rows anew, whose images are corrected for as they grow back.
      landed = held.at !== held.row.above || moved <= -1;
    } else {
      // None of the messages they had is left: the thread can have grown by what came below them.
      moved = olderRowsDue || anchor?.rows.length ? 0 : el.scrollHeight - height;
      landed = moved > 0;
    }
    if (landed) {
      // A follow still armed belongs to a message announced before the reader went back for history; the rows that
      // land are not its row, and consuming it here would take the reader from the message they were held on to the
      // bottom. A message the reader sent while they were due is the exception: its row can land in this same commit,
      // and the follow below takes them to it.
      const follow = pendingFollowRef.current;
      if (!(follow?.direction === 'outgoing' && follow.duringPage)) pendingFollowRef.current = null;
    }
    const spot = pendingRestoreRef.current;
    // A commit that made the thread shorter has had the browser clamp a reader near its bottom to the new one already.
    const clamped = el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
    if (spot && (landed || pinnedRef.current) && heldRow(rows, spot)) {
      // On their way to a saved spot: that is theirs, also where the thread is too short to show it until the images
      // decode. A message the page went to at the bottom is not to leave the view for what comes below it either.
      keepPlace(el);
    } else if (pinnedRef.current && isNearBottom(el.scrollTop, Math.min(height, el.scrollHeight), el.clientHeight)) {
      // At the bottom of the thread as it was: there they stay, below whatever landed.
      if (el.scrollHeight > height) followBottom(el);
    } else if (landed) {
      // With none of its messages left, the offset a pending restore wants is from before the rows; the reader is held on
      // what they see now, and a decode that applied it again would take them to the top of what just landed.
      pendingRestoreRef.current = null;
      const from = clamped && anchor ? Math.max(el.scrollTop, anchor.scrollTop) : el.scrollTop;
      writeScrollTop(el, from + moved);
      // writeScrollTop marks this as a programmatic write, so the scroll listener's own
      // scrollMap.set skips it: without saving it here too, the map keeps whatever the user's
      // last REAL scroll left there, which for an older page is necessarily above the paging threshold (that is
      // what triggered the fetch). Leaving without scrolling again and coming back would restore
      // to that stale, too-high spot instead of the corrected one actually being read.
      if (activeChatId !== null) rememberPosition(activeChatId, el);
    }
    if (!olderRowsDue) {
      awaitingOlderRowsRef.current = false;
      olderAnchorRef.current = null;
    } else if (landed || moved <= 0) {
      // More can come: that is measured from here, except from a commit that an image is still to be corrected for.
      onOlderMessagesRequested();
    }
  });

  // Applies a live message's follow on the first commit that grows the thread (see onMessageAppended): the row
  // is in the DOM, and no frame can have run between the commit and the pin. The reader may have scrolled away
  // while the row was on its way, so the follow question is asked again, against where they are now.
  useLayoutEffect(() => {
    const follow = pendingFollowRef.current;
    const el = containerRef.current;
    if (!follow || !el) return;
    // The chat the message was announced in is not the one on screen any more, or the message is not the reader's own
    // and the chat is on its way to a saved spot.
    if (
      follow.chat !== prevChatIdRef.current ||
      (follow.direction === 'incoming' && pendingRestoreRef.current !== null && !atFoundRowRef.current)
    ) {
      pendingFollowRef.current = null;
      return;
    }
    if (el.scrollHeight <= follow.geometry.scrollHeight) return;
    pendingFollowRef.current = null;
    if (decideScroll(follow.direction, { ...follow.geometry, scrollTop: el.scrollTop }) === 'bottom') followBottom(el);
  });

  // A commit that shrinks a thread pinned to its bottom (a sent message's placeholder dropped after its echo added a
  // row) has the browser clamp scrollTop to the new bottom and report that as a scroll. The clamp is the thread's own
  // move: an image that decodes in the same frame grows the thread before the event is handled, and the listener would
  // take the clamped position for the reader leaving the bottom, dropping the pin the decode was to follow.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || !pinnedRef.current || el.scrollTop === programmaticTopRef.current) return;
    if (el.scrollHeight - el.clientHeight - el.scrollTop <= 1) programmaticTopRef.current = el.scrollTop;
  });

  const onMessageAppended = useCallback(
    (direction: ScrollDirection) => {
      const el = containerRef.current;
      // A chat that has not rendered its thread has nothing to follow: the restore decides where it opens. Nor has one
      // that is still on its way to a saved spot, for a message that arrives: the short, undecoded thread reads as at
      // the bottom, and following it would drop the saved spot the next decode puts the reader back on. A message the
      // reader sends themselves always scrolls, saved spot or not, and one sent while the thread loads opens it there.
      if (!el || !loadedRef.current) {
        if (direction === 'outgoing') sentWhileLoadingRef.current = prevChatIdRef.current;
        return;
      }
      const restoring = direction === 'incoming' && pendingRestoreRef.current !== null && !atFoundRowRef.current;
      if (restoring && onItsWay(el)) return;
      const geometry = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
      if (decideScroll(direction, geometry) === 'preserve') return;
      // With nothing left to come, a chat opened again is one like any other, and near its end done with the spot.
      if (restoring) pendingRestoreRef.current = null;
      pendingFollowRef.current = {
        chat: prevChatIdRef.current,
        direction,
        geometry,
        duringPage: awaitingOlderRowsRef.current,
      };
    },
    [onItsWay],
  );

  // Media has no layout box before it decodes. While pinned, each decode re-pins to the bottom;
  // while a 'saved' restore is pending, each decode RE-APPLIES the saved scrollTop (the first write
  // was clamped to the pre-decode scrollHeight). A user scroll clears both, so late-decoding media
  // never yanks a reading user.
  //
  // Reading further back through media-heavy history is the third case: not pinned, nothing
  // pending. A decode above the viewport still grows the thread with no reserved box (there is no
  // width/height in the media metadata to size one from up front), pushing what the user is
  // reading down exactly like an unabsorbed older-page prepend, and it is held the same way. The
  // decode has no request event to hang a snapshot on, so each element is read against the height
  // `measureMedia` seeded at insertion (applyMediaGrowth), and that says whether the reader moved at all.
  const settleMedia = useCallback(() => {
    const el = containerRef.current;
    if (el) followBox(el);
    applyMediaGrowth();
    if (!el) return;
    keepPlace(el);
    // What grew in view moved the rows below it, which a page still out is measured by.
    if (awaitingOlderRowsRef.current) onOlderMessagesRequested();
  }, [applyMediaGrowth, followBox, keepPlace, onOlderMessagesRequested]);

  const stopWatching = useCallback((media: Element) => {
    loadingMediaRef.current.delete(media);
    mediaObserverRef.current?.unobserve(media);
  }, []);

  /**
   * Attach to every inline media element: seeds its pre-decode height. A browser then tells of the element in the frame in
   * which it grows, before that is drawn, so the reader never sees the thread move and has not scrolled since. Its load
   * event can be a whole download behind, as for an image sent by link, and finds nothing left. A download that breaks
   * off has none, and leaves the image the height of its text.
   */
  const measureMedia = useCallback(
    (el: Element | null) => {
      if (!el) return undefined;
      mediaHeights.current.set(el, el.getBoundingClientRect().height);
      loadingMediaRef.current.add(el);
      if (typeof ResizeObserver !== 'undefined') {
        mediaObserverRef.current ??= new ResizeObserver(() => {
          // The room can have changed with them, and a browser may tell of that only after this.
          if (containerRef.current) followBox(containerRef.current);
          // With nothing higher, a page still out stays measured from where the reader was.
          const grew = [...loadingMediaRef.current].some(media => grownBy(media, mediaHeights.current) > 0);
          if (grew || pinnedRef.current || pendingRestoreRef.current) settleMedia();
          else applyMediaGrowth();
        });
        mediaObserverRef.current.observe(el);
      }
      return () => stopWatching(el);
    },
    [applyMediaGrowth, followBox, settleMedia, stopWatching],
  );

  const onMediaLoad = useCallback(
    (event?: { currentTarget: Element | null }) => {
      // The container is reused across chats, so a switch between the event and its frame would apply the frame's
      // write to a different thread, and save it under that thread's id. prevChatIdRef holds whichever chat is
      // actually on screen, set by the restore effect above.
      const onScreen = () => prevChatIdRef.current === activeChatId;
      if (!onScreen()) return;
      const media = event?.currentTarget ?? null;
      // An audio player names no element, and moves nobody but a reader who is kept at the bottom or on a saved spot.
      if (!media && !pinnedRef.current && !pendingRestoreRef.current) return;
      const decoded = decodedMediaRef.current;
      if (media) {
        if (!containerRef.current?.contains(media) || !mediaHeights.current.has(media)) return;
        // From here on only the width of the room changes its height, and that of the text around it as well.
        stopWatching(media);
        // Measured in the frame, top to bottom, each after the corrections above it: read when its load event fires,
        // an element can sit below another that grew in the same frame and was not corrected yet, and then reads as
        // below the reader by that growth.
        if (decoded.push(media) > 1) return;
      }
      scheduleMediaFrame(() => {
        if (onScreen()) settleMedia();
        else decoded.length = 0;
      });
    },
    [activeChatId, settleMedia, scheduleMediaFrame, stopWatching],
  );

  // A row the page scrolls to on purpose (a search hit). The reader is where the page sent them, which is the bottom
  // only if the row is there. Until the scroll event of this jump is handled the pin the restore made in the same
  // commit still says otherwise, and followBox, which looks at the box first, would put the thread back at its bottom.
  // The pin is read after the jump, so a hit on the newest message still follows its box. The row is the spot the reader
  // is kept on until they scroll: it is what they came for, and the images around it have no height yet, as in a chat that
  // is opened for the hit. A thread at its bottom is followed there until the row is at the top edge.
  const showRow = useCallback(
    (row: Element) => {
      row.scrollIntoView({ block: 'center' });
      pendingRestoreRef.current = null;
      const el = containerRef.current;
      if (!el) return;
      pinnedRef.current = isNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
      const spot = readingAnchor(el);
      const at = spot.rows.findIndex(({ key }) => key === row.getAttribute(SCROLL_ANCHOR_ATTRIBUTE));
      if (at === -1) return;
      spot.rows.splice(0, at);
      if (pinnedRef.current) spot.rows[0].top = 0;
      pendingRestoreRef.current = spot;
      atFoundRowRef.current = true;
      // The scroll event of the jump would end that as one of theirs, so what is left for it to do is done here.
      programmaticTopRef.current = el.scrollTop;
      if (awaitingOlderRowsRef.current) onOlderMessagesRequested();
      if (prevChatIdRef.current !== null) rememberPosition(prevChatIdRef.current, el, spot);
    },
    [onOlderMessagesRequested, rememberPosition],
  );

  return { containerRef, onMessageAppended, onMediaLoad, measureMedia, onOlderMessagesRequested, showRow, keepPlaceAs };
}
