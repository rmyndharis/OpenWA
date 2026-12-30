import { EventEmitter } from 'events';
import * as fs from 'fs';
import { Client, WAState } from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { NAVIGATION_EPISODE_CAP_MS, NAVIGATION_REINJECT_GRACE_MS, WwebjsLifecycle } from './wwebjs-lifecycle';
import { type WwebjsEngineHost, navigationsSeen, throwIfNavigatedSince } from './wwebjs-host';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';

/**
 * WhatsApp Web's socket answers CONNECTED again after a page reload whether or not whatsapp-web.js managed to
 * re-inject into the new page, and the library's re-emitted 'ready' can come from a run that started in the
 * previous document. So while a reload of a ready page is unverified the liveness probe, and every 'ready', also asks
 * the page for whatsapp-web.js's helpers. It never answers dead for a reload that is merely slow, inside its grace or
 * after it: only once the helpers stayed missing past the episode cap, counted from the first reload after the page
 * was last found re-injected, or re-emitted 'ready' well after its own reload.
 */
describe('liveness of a ready page after a reload', () => {
  type Page = EventEmitter & { evaluate: jest.Mock };
  type FakeClient = EventEmitter & { getState: jest.Mock; pupBrowser: EventEmitter; pupPage: Page };

  const wire = (): { adapter: WhatsAppWebJsAdapter; client: FakeClient } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-reload',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const pupPage = Object.assign(new EventEmitter(), { evaluate: jest.fn().mockResolvedValue(true) });
    const client = Object.assign(new EventEmitter(), {
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupBrowser: new EventEmitter(),
      pupPage,
    });
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = {};
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    const lifecycle = (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle;
    lifecycle.setupEventHandlers();
    lifecycle.attachPuppeteerLifecycleListeners();
    return { adapter, client };
  };
  // A page that has just reloaded holds none of the helpers yet, which is what the adapter's own read at the
  // navigation finds; the reads a test scripts for the probe start after it.
  const reload = (client: FakeClient): void => {
    client.pupPage.evaluate.mockImplementationOnce(() => Promise.resolve(false));
    client.pupPage.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });
  };
  /** The adapter's own read of the page when a navigation lands, counted apart from the reads a probe makes. */
  const AT_NAVIGATION = 1;
  // A navigation inside the document: the page keeps its helpers, and the adapter's read finds them.
  const navigateWithinDocument = (client: FakeClient): void => {
    client.pupPage.evaluate.mockImplementationOnce(() => Promise.resolve(true));
    client.pupPage.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });
  };
  const later = (ms: number): void => {
    jest.setSystemTime(Date.now() + ms);
  };
  const delayed = <T>(value: T, ms: number): Promise<T> => new Promise(resolve => setTimeout(() => resolve(value), ms));
  /**
   * Probe at the watchdog's cadence: the first probe `firstProbeAt` from now, then one every 60 s, each given its 15 s
   * deadline. With `loop`, that page reloads again 20 s after each probe (a navigation loop).
   */
  const watchdogAnswers = async (
    adapter: WhatsAppWebJsAdapter,
    ticks: number,
    { firstProbeAt = 45_000, loop }: { firstProbeAt?: number; loop?: FakeClient } = {},
  ): Promise<boolean[]> => {
    const answers: boolean[] = [];
    for (let tick = 0; tick < ticks; tick++) {
      if (tick === 0) {
        await jest.advanceTimersByTimeAsync(firstProbeAt);
      } else if (loop) {
        await jest.advanceTimersByTimeAsync(20_000);
        reload(loop);
        await jest.advanceTimersByTimeAsync(60_000 - 15_000 - 20_000);
      } else {
        await jest.advanceTimersByTimeAsync(60_000 - 15_000);
      }
      const probe = adapter.probeLiveness();
      await jest.advanceTimersByTimeAsync(15_000);
      answers.push(await probe);
    }
    return answers;
  };

  /** The watchdog's verdict on a run of answers: two dead in a row recycle the session. */
  const recycled = (answers: boolean[]): boolean => answers.some((alive, i) => i > 0 && !alive && !answers[i - 1]);
  /**
   * Nine watchdog answers for one page, read in budget (1 s + 1 s) or late (7 s + 5 s): its helpers are missing until
   * read number `found` (from 0, Infinity for never), after a single reload or while it keeps reloading between
   * probes, the first probe `firstProbeAt` after the reload.
   */
  const pageAnswers = async (
    found: number,
    late: boolean,
    loop: boolean,
    firstProbeAt = 45_000,
  ): Promise<boolean[]> => {
    const { adapter, client } = wire();
    let reads = 0;
    client.getState.mockImplementation(() => delayed(WAState.CONNECTED, late ? 7_000 : 1_000));
    client.pupPage.evaluate.mockImplementation(() => delayed(reads++ >= found, late ? 5_000 : 1_000));
    reload(client);
    return watchdogAnswers(adapter, 9, { firstProbeAt, loop: loop ? client : undefined });
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('answers alive after a normal reload and stops asking once the helpers were found', async () => {
    const { adapter, client } = wire();
    reload(client);
    client.emit('ready');

    await expect(adapter.probeLiveness()).resolves.toBe(true);
    later(NAVIGATION_EPISODE_CAP_MS);
    client.pupPage.evaluate.mockResolvedValue(false);
    await expect(adapter.probeLiveness()).resolves.toBe(true);

    // Once by the 'ready' itself and once by the probe that started before that read answered; never after.
    expect(client.pupPage.evaluate).toHaveBeenCalledTimes(AT_NAVIGATION + 2);
  });

  it('never answers dead inside the reload grace while the helpers are still missing', async () => {
    const { adapter, client } = wire();
    client.pupPage.evaluate.mockResolvedValue(false);
    reload(client);
    later(NAVIGATION_REINJECT_GRACE_MS / 2);

    await expect(adapter.probeLiveness()).resolves.toBe(true);
  });

  it('keeps answering alive for a slow reload that is still under the episode cap', async () => {
    const { adapter, client } = wire();
    client.pupPage.evaluate.mockResolvedValue(false);
    reload(client);
    later(NAVIGATION_EPISODE_CAP_MS - 1_000);

    await expect(adapter.probeLiveness()).resolves.toBe(true);
  });

  it('answers dead once the helpers stayed missing past the episode cap', async () => {
    const { adapter, client } = wire();
    client.pupPage.evaluate.mockResolvedValue(false);
    reload(client);
    later(NAVIGATION_EPISODE_CAP_MS);

    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  // A 'ready' that reaches us after the reload closes the grace window, but it may belong to the previous page.
  it('is not convinced by a ready that the reloaded page itself did not back', async () => {
    const { adapter, client } = wire();
    client.pupPage.evaluate.mockResolvedValue(false);
    reload(client);
    client.emit('ready');

    later(NAVIGATION_EPISODE_CAP_MS - 1_000);
    await expect(adapter.probeLiveness()).resolves.toBe(true);
    later(1_000);
    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('treats a helpers read that fails like missing helpers', async () => {
    const { adapter, client } = wire();
    client.pupPage.evaluate.mockRejectedValue(new Error('Execution context was destroyed.'));
    reload(client);
    later(NAVIGATION_REINJECT_GRACE_MS + 1_000);
    await expect(adapter.probeLiveness()).resolves.toBe(true);

    later(NAVIGATION_EPISODE_CAP_MS);
    await expect(adapter.probeLiveness()).resolves.toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  // getState() answered CONNECTED inside the probe budget, and a helpers read that has not finished proves nothing
  // either way, so it is not counted toward the cap. The reload stays unverified and the next probe asks again.
  it('answers alive when the helpers read is still pending at the deadline, and asks again next time', async () => {
    const { adapter, client } = wire();
    reload(client);
    later(NAVIGATION_EPISODE_CAP_MS);
    client.pupPage.evaluate.mockReturnValueOnce(new Promise<never>(() => {}));
    const probe = adapter.probeLiveness();
    const assertion = expect(probe).resolves.toBe(true);
    await jest.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(jest.getTimerCount()).toBe(0);

    client.pupPage.evaluate.mockResolvedValue(false);
    await expect(adapter.probeLiveness()).resolves.toBe(false);
    expect(client.pupPage.evaluate).toHaveBeenCalledTimes(AT_NAVIGATION + 2);
  });

  // A loaded renderer after a reload that did re-inject: getState() answers CONNECTED after 7 s and the helpers read
  // answers yes 5 s later, past the 10 s budget. Probed at the watchdog's cadence (every 60 s, each probe given 15 s),
  // the page must never read dead, also once the episode cap has passed.
  it('keeps a slow but re-injected page alive on every watchdog probe', async () => {
    const { adapter, client } = wire();
    client.getState.mockImplementation(() => delayed(WAState.CONNECTED, 7_000));
    client.pupPage.evaluate.mockImplementation(() => delayed(true, 5_000));
    reload(client);
    client.emit('ready');

    await expect(watchdogAnswers(adapter, 5)).resolves.toEqual([true, true, true, true, true]);
  });

  // The same loaded host after a reload that never re-injected: every helpers read answers no, or fails, but only
  // after the budget. Such an answer is still about the page now loaded, so the next probe counts it once it was
  // itself read past the cap, and the watchdog sees the page dead twice in a row (ticks 5 and 6 of 60 s).
  it.each([
    ['answers no', () => delayed(false, 5_000)],
    [
      'fails',
      () => new Promise((_, reject) => setTimeout(() => reject(new Error('Execution context was destroyed.')), 5_000)),
    ],
  ])('recycles a reload that never re-injected when every helpers read %s late', async (_label, read) => {
    const { adapter, client } = wire();
    client.getState.mockImplementation(() => delayed(WAState.CONNECTED, 7_000));
    client.pupPage.evaluate.mockImplementation(read);
    reload(client);

    const answers = await watchdogAnswers(adapter, 6);

    expect(answers).toEqual([true, true, true, true, false, false]);
    expect(client.pupPage.evaluate).toHaveBeenCalledTimes(AT_NAVIGATION + 6);
  });

  // A page stuck reloading that never re-injects: each late no is about a page the next reload replaces, but the
  // reloads belong to one unverified episode, so the no still counts toward its cap, as an in-budget no does.
  it('recycles a navigation loop that never re-injects when every helpers read answers no late', async () => {
    const { adapter, client } = wire();
    client.getState.mockImplementation(() => delayed(WAState.CONNECTED, 7_000));
    client.pupPage.evaluate.mockImplementation(() => delayed(false, 5_000));
    reload(client);

    const answers = await watchdogAnswers(adapter, 8, { loop: client });

    expect(answers).toEqual([true, true, true, true, false, false, false, false]);
  });

  // The same loop on a page that does re-inject, only slowly and only from the fourth read on: the no kept from the
  // reloads before was read under the cap and costs nothing, the late yes closes the episode, and the next reload
  // starts clean.
  it('keeps a slow reloading page alive once it re-injects, after late no answers earlier in the episode', async () => {
    const { adapter, client } = wire();
    let reads = 0;
    client.getState.mockImplementation(() => delayed(WAState.CONNECTED, 7_000));
    client.pupPage.evaluate.mockImplementation(() => delayed(reads++ >= 3, 5_000));
    reload(client);

    const answers = await watchdogAnswers(adapter, 8, { loop: client });

    expect(recycled(answers)).toBe(false);
    expect(answers.slice(-4)).toEqual([true, true, true, true]);
  });

  // Helpers still missing at the first probe past the cap and found by the next: in budget that is one dead answer,
  // then alive, and the session is kept. A late read answers from the no kept before it, so it must count that no
  // only when the probe that read it started past the cap, or this healthy page would be recycled. At 50 s the late
  // read of that probe settles past the cap although its in-budget answer comes before it.
  it.each([
    [false, 45_000],
    [true, 45_000],
    [false, 50_000],
    [true, 50_000],
  ])(
    'keeps a page that re-injects in the first interval past the cap (loop %s, first probe at %i ms)',
    async (loop, at) => {
      expect(recycled(await pageAnswers(4, false, loop, at))).toBe(false);
      expect(recycled(await pageAnswers(4, true, loop, at))).toBe(false);
    },
  );

  // The watchdog's tick lands anywhere in the minute after a reload. At every phase, wherever the re-inject lands,
  // late reads recycle only pages that in-budget reads recycle, later by up to two watchdog intervals after one reload
  // and by more while the page keeps reloading, and a page that never re-injects is recycled on either.
  it.each(
    Array.from({ length: 12 }, (_, i) => i * 5_000).flatMap((at): [number, boolean][] => [
      [at, false],
      [at, true],
    ]),
  )('recycles on late reads only what in-budget reads recycle, first probe at %i ms (loop %s)', async (at, loop) => {
    const recycledOnlyLate: number[] = [];
    for (let found = 0; found <= 8; found++) {
      const late = recycled(await pageAnswers(found, true, loop, at));
      if (late && !recycled(await pageAnswers(found, false, loop, at))) recycledOnlyLate.push(found);
    }

    expect(recycledOnlyLate).toEqual([]);
    expect(recycled(await pageAnswers(Infinity, true, loop, at))).toBe(true);
    expect(recycled(await pageAnswers(Infinity, false, loop, at))).toBe(true);
  });

  // Latency that swings between probes: a no read in budget one minute and after it the next. Neither may reset the
  // watchdog's count, or two dead answers in a row never occur.
  it('recycles a reload that never re-injected when its helpers read is late only on some probes', async () => {
    const { adapter, client } = wire();
    let slow = true;
    client.getState.mockImplementation(() => delayed(WAState.CONNECTED, slow ? 7_000 : 1_000));
    client.pupPage.evaluate.mockImplementation(() => {
      slow = !slow;
      return delayed(false, 5_000);
    });
    reload(client);

    const answers = await watchdogAnswers(adapter, 8);

    expect(answers.slice(3)).toEqual([false, false, false, false, false]);
  });

  // A yes that arrives after the deadline is the same proof an in-budget yes gives, so it verifies the reload and
  // closes its episode. Left open, that episode would deny the reload grace to every later reload of the page.
  it('lets a late yes from the helpers read verify the reload, so a later reload is graced again', async () => {
    const { adapter, client } = wire();
    client.getState.mockImplementation(() => delayed(WAState.CONNECTED, 7_000));
    client.pupPage.evaluate.mockImplementation(() => delayed(true, 5_000));
    reload(client);
    const probe = adapter.probeLiveness();
    await jest.advanceTimersByTimeAsync(15_000);
    await expect(probe).resolves.toBe(true);

    later(NAVIGATION_EPISODE_CAP_MS);
    client.getState.mockRejectedValue(new Error('Execution context was destroyed.'));
    reload(client);
    await expect(adapter.probeLiveness()).resolves.toBe(true);
    expect(client.pupPage.evaluate).toHaveBeenCalledTimes(2 * AT_NAVIGATION + 1);
  });

  /**
   * A page that reloads at each of `reloads` (ms from now). A reload destroys whatsapp-web.js's helpers, and only that
   * page's own re-inject, `reinjectAfter` ms later, brings them back and re-emits 'ready'. With `previousPageReady`, a
   * 'ready' also arrives 1 s after each reload, from a run that read the page before it.
   */
  const reloadingPage = (
    client: FakeClient,
    reloads: number[],
    reinjectAfter: number[],
    { late = false, previousPageReady = false }: { late?: boolean; previousPageReady?: boolean } = {},
  ): void => {
    let page = 0;
    let helpers = true;
    client.getState.mockImplementation(() => delayed(WAState.CONNECTED, late ? 7_000 : 1_000));
    client.pupPage.evaluate.mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve(helpers), late ? 5_000 : 1_000)),
    );
    reloads.forEach((at, i) => {
      setTimeout(() => {
        page = i + 1;
        helpers = false;
        reload(client);
      }, at);
      if (previousPageReady) setTimeout(() => client.emit('ready'), at + 1_000);
      setTimeout(() => {
        if (page === i + 1) helpers = true;
        client.emit('ready');
      }, at + reinjectAfter[i]);
    });
  };

  // A slow re-inject (170 s, under the cap) is followed 5 s later by a second reload, before any probe saw the helpers.
  // The second page re-injects 100 s after its own reload. Every page re-injected, so the second reload begins an
  // episode of its own: inheriting the first one's anchor read it dead inside its own grace and recycled the session.
  it.each([
    ['in budget', false, false],
    ['late', true, false],
    ['in budget, with a ready from the previous page after each reload', false, true],
    ['late, with a ready from the previous page after each reload', true, true],
  ])(
    'keeps a page alive whose second reload follows a slow re-inject (%s)',
    async (_label, late, previousPageReady) => {
      const { adapter, client } = wire();
      reloadingPage(client, [0, 175_000], [170_000, 100_000], { late, previousPageReady });

      const answers = await watchdogAnswers(adapter, 6, { firstProbeAt: 60_000 });

      expect(answers).toEqual([true, true, true, true, true, true]);
    },
  );

  // A 'ready' that comes moments after a reload is no sign that the reloaded page re-injected: a page that keeps
  // reloading and never does is still recycled once its first reload is past the cap.
  it.each([
    ['in budget', false],
    ['late', true],
  ])(
    'recycles a navigation loop that never re-injects although a ready follows each reload (%s)',
    async (_label, late) => {
      const { adapter, client } = wire();
      client.getState.mockImplementation(() => delayed(WAState.CONNECTED, late ? 7_000 : 1_000));
      client.pupPage.evaluate.mockImplementation(() => delayed(false, late ? 5_000 : 1_000));
      client.pupPage.on('framenavigated', () => setTimeout(() => client.emit('ready'), 1_000));
      reload(client);

      const answers = await watchdogAnswers(adapter, 9, { loop: client });

      expect(recycled(answers)).toBe(true);
    },
  );

  // A fast host re-injects 3 or 4.5 s after each reload, too soon to be trusted on its delay, and the page reloads in
  // step with the watchdog, so each probe's helpers read lands just after a reload, before the helpers are back. The
  // 'ready' of each re-inject asks the page itself, finds the helpers, and the session is kept.
  it.each([
    ['every 60 s, re-injected 3 s after each reload', 60_000, 3_000],
    ['every 60 s, re-injected 4.5 s after each reload', 60_000, 4_500],
    ['every 30 s, re-injected 4.5 s after each reload', 30_000, 4_500],
  ])('keeps a page alive that keeps reloading and re-injects fast (%s)', async (_label, period, reinject) => {
    const { adapter, client } = wire();
    const reloads = Array.from({ length: Math.ceil(400_000 / period) }, (_, i) => 1_500 + i * period);
    const reinjects = reloads.map(() => reinject);
    reloadingPage(client, reloads, reinjects);

    const answers = await watchdogAnswers(adapter, 6, { firstProbeAt: 60_000 });

    expect(answers).toEqual([true, true, true, true, true, true]);
  });

  // The helpers read a 'ready' starts answers for the page it reached. One that answers only after a later reload
  // landed may have read the page before it, so it verifies nothing: that later page never re-injects and is recycled.
  it('does not let a helpers read that a reload overtook verify the page that reload loaded', async () => {
    const { adapter, client } = wire();
    reload(client);
    client.pupPage.evaluate.mockReturnValueOnce(delayed(true, 2_000));
    client.emit('ready');
    await jest.advanceTimersByTimeAsync(1_000);
    reload(client);
    await jest.advanceTimersByTimeAsync(1_000);

    client.pupPage.evaluate.mockReset().mockResolvedValue(false);
    later(NAVIGATION_EPISODE_CAP_MS);
    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('does not ask the page when no reload is pending', async () => {
    const { adapter, client } = wire();

    await expect(adapter.probeLiveness()).resolves.toBe(true);
    expect(client.pupPage.evaluate).not.toHaveBeenCalled();
  });

  /**
   * The patched client keeps `eventsAttached` for the page now loaded: false from the start of a re-inject until its
   * event listeners are attached. A reload whose re-inject loaded the helpers but did not attach them is not recovered:
   * sends work on it, but inbound events never arrive, which nothing else would show.
   */
  describe('when the patched client reports the event bridge of the loaded page', () => {
    const bridge = (client: FakeClient, attached: boolean | undefined): void => {
      (client as FakeClient & { eventsAttached?: boolean }).eventsAttached = attached;
    };

    it('does not count a reload as recovered while its helpers exist but the bridge is not attached', async () => {
      const { adapter, client } = wire();
      bridge(client, false);
      reload(client);
      later(NAVIGATION_REINJECT_GRACE_MS + 1_000);

      await expect(adapter.probeLiveness()).resolves.toBe(true);
      later(NAVIGATION_EPISODE_CAP_MS - NAVIGATION_REINJECT_GRACE_MS - 2_000);
      await expect(adapter.probeLiveness()).resolves.toBe(true);
      later(1_000);
      await expect(adapter.probeLiveness()).resolves.toBe(false);
    });

    it('keeps asking the page while the bridge is not attached, and stops once it is', async () => {
      const { adapter, client } = wire();
      bridge(client, false);
      reload(client);

      await adapter.probeLiveness();
      await adapter.probeLiveness();
      expect(client.pupPage.evaluate).toHaveBeenCalledTimes(AT_NAVIGATION + 2);

      bridge(client, true);
      await expect(adapter.probeLiveness()).resolves.toBe(true);
      later(NAVIGATION_EPISODE_CAP_MS);
      client.pupPage.evaluate.mockResolvedValue(false);
      await expect(adapter.probeLiveness()).resolves.toBe(true);
      expect(client.pupPage.evaluate).toHaveBeenCalledTimes(AT_NAVIGATION + 3);
    });

    it('closes the reload when the attach that was pending completes and the page re-emits ready', async () => {
      const { adapter, client } = wire();
      bridge(client, false);
      reload(client);
      await expect(adapter.probeLiveness()).resolves.toBe(true);

      bridge(client, true);
      client.emit('ready');
      await jest.advanceTimersByTimeAsync(0);
      later(NAVIGATION_EPISODE_CAP_MS);
      client.pupPage.evaluate.mockClear();

      await expect(adapter.probeLiveness()).resolves.toBe(true);
      expect(client.pupPage.evaluate).not.toHaveBeenCalled();
    });

    it('does not let a ready from a pass that has not attached the bridge close the reload', async () => {
      const { adapter, client } = wire();
      bridge(client, false);
      reload(client);
      client.emit('ready');
      await jest.advanceTimersByTimeAsync(0);

      later(NAVIGATION_EPISODE_CAP_MS);
      await expect(adapter.probeLiveness()).resolves.toBe(false);
    });

    it('does not take a ready it ignored as proof that the page it replaced re-injected', async () => {
      const { adapter, client } = wire();
      bridge(client, false);
      reload(client);
      later(7_000);
      client.emit('ready');
      await jest.advanceTimersByTimeAsync(0);
      later(53_000);
      reload(client);

      // 180 s after the first reload, 120 s after the second: the episode began with the first.
      later(NAVIGATION_EPISODE_CAP_MS - 60_000);
      await expect(adapter.probeLiveness()).resolves.toBe(false);
    });

    it('warns about the ignored ready, as for the first page', () => {
      const { adapter, client } = wire();
      const warn = jest.spyOn((adapter as unknown as { logger: { warn: () => void } }).logger, 'warn');
      bridge(client, false);
      reload(client);
      client.emit('ready');

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('premature ready'),
        expect.objectContaining({ action: 'premature_ready_ignored' }),
      );
    });

    // Late reads recycle only what in-budget reads recycle, and a page that never attaches is recycled on either.
    it.each([
      ['in budget', false],
      ['late', true],
    ])('recycles a page with helpers and no bridge on every watchdog probe, reads %s', async (_label, late) => {
      const { adapter, client } = wire();
      bridge(client, false);
      client.getState.mockImplementation(() => delayed(WAState.CONNECTED, late ? 7_000 : 1_000));
      client.pupPage.evaluate.mockImplementation(() => delayed(true, late ? 5_000 : 1_000));
      reload(client);

      const answers = await watchdogAnswers(adapter, 9);

      expect(recycled(answers)).toBe(true);
    });

    it.each([
      ['in budget', false],
      ['late', true],
    ])('keeps a page alive that has helpers and an attached bridge, reads %s', async (_label, late) => {
      const { adapter, client } = wire();
      bridge(client, true);
      client.getState.mockImplementation(() => delayed(WAState.CONNECTED, late ? 7_000 : 1_000));
      client.pupPage.evaluate.mockImplementation(() => delayed(true, late ? 5_000 : 1_000));
      reload(client);

      await expect(watchdogAnswers(adapter, 6)).resolves.toEqual([true, true, true, true, true, true]);
    });

    // A false marker is not a missing helper: the page can still send, so no operation is refused for it.
    it('does not mark the page as lacking its helpers', async () => {
      const { adapter, client } = wire();
      bridge(client, false);
      reload(client);
      later(NAVIGATION_REINJECT_GRACE_MS + 1_000);

      await adapter.probeLiveness();

      const lifecycle = (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle;
      expect(lifecycle.isPageWithoutHelpers()).toBe(false);
    });
  });

  // Since 1.34.8 whatsapp-web.js re-injects only into a page that lost its helpers. After a navigation inside
  // the document it runs nothing and emits no 'ready', so nothing closed the window this navigation opened.
  describe('a navigation that leaves the page with its helpers', () => {
    const lifecycleOf = (adapter: WhatsAppWebJsAdapter): WwebjsLifecycle =>
      (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle;
    const settle = (): Promise<void> => jest.advanceTimersByTimeAsync(0);
    const CHAT = '6281200000001@c.us';

    it('closes the window at once, where it stayed open for its grace', async () => {
      const { adapter, client } = wire();
      navigateWithinDocument(client);
      expect(lifecycleOf(adapter).isInNavigationReinjectWindow()).toBe(true);

      await settle();

      expect(lifecycleOf(adapter).isInNavigationReinjectWindow()).toBe(false);
      // Verified by that read, so a probe asks the page for nothing more.
      await expect(adapter.probeLiveness()).resolves.toBe(true);
      expect(client.pupPage.evaluate).toHaveBeenCalledTimes(AT_NAVIGATION);
    });

    it('counts as no reload once the page is found to have come through it', async () => {
      const { adapter, client } = wire();
      const host = { navigationCount: () => lifecycleOf(adapter).latestReload() } as WwebjsEngineHost;
      const before = navigationsSeen(host);
      navigateWithinDocument(client);
      // Until the page has answered it may be one.
      const unknown = navigationsSeen(host);
      expect(() => throwIfNavigatedSince(host, before)).toThrow(EnginePageReloadingError);

      await settle();
      expect(() => throwIfNavigatedSince(host, before)).not.toThrow();
      expect(() => throwIfNavigatedSince(host, unknown)).not.toThrow();

      reload(client);
      navigateWithinDocument(client);
      await settle();
      expect(() => throwIfNavigatedSince(host, unknown)).toThrow(EnginePageReloadingError);
    });

    it('leaves a chat history that is shorter than its limit the answer, which a reload does not', async () => {
      const history = async (navigate: (client: FakeClient) => void): Promise<string[]> => {
        const { adapter, client } = wire();
        const message = { id: { _serialized: 'M1' }, from: CHAT, type: 'chat', body: 'hi', timestamp: 1, _data: {} };
        const fetchMessages = async () => {
          navigate(client);
          await settle();
          return [{ ...message, getContact: () => Promise.resolve(null) }];
        };
        Object.assign(client, {
          getChatById: () => Promise.resolve({ id: { _serialized: CHAT }, fetchMessages }),
        });
        return (await adapter.getChatHistory(CHAT, 50)).map(({ id }) => id);
      };

      expect(await history(navigateWithinDocument)).toEqual(['M1']);
      await expect(history(reload)).rejects.toBeInstanceOf(EnginePageReloadingError);
    });

    it('keeps the window for a page that reloaded and holds no helpers yet', async () => {
      const { adapter, client } = wire();
      reload(client);
      await settle();

      expect(lifecycleOf(adapter).isInNavigationReinjectWindow()).toBe(true);
    });

    it('keeps the window while the helpers are there but the event bridge is not attached', async () => {
      const { adapter, client } = wire();
      (client as FakeClient & { eventsAttached?: boolean }).eventsAttached = false;
      navigateWithinDocument(client);
      await settle();

      expect(lifecycleOf(adapter).isInNavigationReinjectWindow()).toBe(true);
    });

    it('keeps the window when the page could not be read', async () => {
      const { adapter, client } = wire();
      client.pupPage.evaluate.mockImplementationOnce(() =>
        Promise.reject(new Error('Execution context was destroyed.')),
      );
      client.pupPage.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });
      await settle();

      expect(lifecycleOf(adapter).isInNavigationReinjectWindow()).toBe(true);
    });

    it('does not let a read that a reload overtook close the window of that reload', async () => {
      const { adapter, client } = wire();
      // The first navigation kept the page whole, but its answer lands after the page has reloaded.
      client.pupPage.evaluate.mockImplementationOnce(() => delayed(true, 2_000));
      client.pupPage.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });
      reload(client);

      await jest.advanceTimersByTimeAsync(3_000);

      expect(lifecycleOf(adapter).isInNavigationReinjectWindow()).toBe(true);
    });
  });

  it('does not clear navigationReinjectWindow when a premature ready arrives before the event bridge attaches', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(1_786_000_000_000);
      const { adapter, client } = wire();
      reload(client);
      (client as unknown as { eventsAttached?: boolean }).eventsAttached = false;
      client.emit('ready');

      expect((adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.isInNavigationReinjectWindow()).toBe(
        true,
      );
      jest.setSystemTime(1_786_000_000_000 + NAVIGATION_REINJECT_GRACE_MS - 1_000);
      await expect(adapter.probeLiveness()).resolves.toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('a re-inject that throws in a reloaded page', () => {
  let rmSpy: jest.SpyInstance;
  let initSpy: jest.SpyInstance;
  let injectSpy: jest.SpyInstance;
  let savedWebVersion: string | undefined;

  beforeEach(() => {
    savedWebVersion = process.env.WWEBJS_WEB_VERSION;
    process.env.WWEBJS_WEB_VERSION = 'off';
    rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    initSpy = jest
      .spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
    injectSpy = jest
      .spyOn(Client.prototype as unknown as { inject: () => Promise<void> }, 'inject')
      .mockRejectedValue('ready timeout');
  });
  afterEach(() => {
    rmSpy.mockRestore();
    initSpy.mockRestore();
    injectSpy.mockRestore();
    if (savedWebVersion === undefined) delete process.env.WWEBJS_WEB_VERSION;
    else process.env.WWEBJS_WEB_VERSION = savedWebVersion;
  });

  it('is logged as a warning naming the session instead of escaping as an unhandled rejection', async () => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-reinject',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const warn = jest.spyOn((adapter as unknown as { logger: { warn: () => void } }).logger, 'warn');
    await adapter.initialize({});
    const client = (adapter as unknown as { client: { inject: () => Promise<void> } }).client;

    // whatsapp-web.js calls this from its own framenavigated listener, which awaits nothing.
    await expect(client.inject()).resolves.toBeUndefined();

    expect(injectSpy).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('re-inject'),
      expect.objectContaining({ sessionId: 'sess-reinject', action: 'page_reinject_failed', error: 'ready timeout' }),
    );
  });

  type WrappedClient = Client & { inject: () => Promise<void> };

  // The liveness watchdog probes only a linked session, so nothing else recycles a page that reloads at the QR.
  it('ends a session that shows a QR, whose code no page refreshes any more', async () => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-reinject',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const onDisconnected = jest.fn();
    let showQr: () => void = () => undefined;
    const qrShown = new Promise<void>(resolve => (showQr = resolve));
    await adapter.initialize({ onQRCode: () => showQr(), onDisconnected });
    const client = (adapter as unknown as { client: WrappedClient }).client;
    client.emit('qr', 'ref-of-the-first-page');
    await qrShown;
    expect(adapter.getStatus()).toBe(EngineStatus.QR_READY);

    await client.inject();

    expect(adapter.getQRCode()).toBeNull();
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(onDisconnected).toHaveBeenCalledTimes(1);
  });

  it.each([
    [EngineStatus.INITIALIZING, EngineStatus.DISCONNECTED, 1],
    // These have their own way out: the reconcile deadline, the watchdog, and the operator.
    [EngineStatus.AUTHENTICATING, EngineStatus.AUTHENTICATING, 0],
    [EngineStatus.READY, EngineStatus.READY, 0],
    [EngineStatus.ACTION_REQUIRED, EngineStatus.ACTION_REQUIRED, 0],
  ])('takes a session that is %s to %s', async (from, to, disconnects) => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-reinject',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const onDisconnected = jest.fn();
    await adapter.initialize({ onDisconnected });
    (adapter as unknown as { status: EngineStatus }).status = from;

    await (adapter as unknown as { client: WrappedClient }).client.inject();

    expect(adapter.getStatus()).toBe(to);
    expect(onDisconnected).toHaveBeenCalledTimes(disconnects);
  });

  // A second navigation rejects the evaluate it interrupts before the library starts the inject that takes over, so
  // that failure alone does not tell a page nobody serves from one the next inject is about to bring back.
  it.each([
    ['keeps the session when the next inject takes over', true, EngineStatus.QR_READY, 0],
    ['ends the session when no inject follows', false, EngineStatus.DISCONNECTED, 1],
  ])('cut short by another navigation %s', async (_label, takenOver, to, disconnects) => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-reinject',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const onDisconnected = jest.fn();
    await adapter.initialize({ onDisconnected });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.QR_READY;
    const client = (adapter as unknown as { client: WrappedClient }).client;
    injectSpy.mockRejectedValueOnce(new Error('Execution context was destroyed, most likely because of a navigation.'));
    jest.useFakeTimers();
    try {
      await client.inject();
      // The next inject may start late on a loaded host, so the wait itself is what keeps the session here.
      await jest.advanceTimersByTimeAsync(5_000);
      expect(adapter.getStatus()).toBe(EngineStatus.QR_READY);
      if (takenOver) {
        injectSpy.mockResolvedValueOnce(undefined);
        await client.inject();
      }

      await jest.advanceTimersByTimeAsync(5_000);

      expect(adapter.getStatus()).toBe(to);
      expect(onDisconnected).toHaveBeenCalledTimes(disconnects);
    } finally {
      jest.useRealTimers();
    }
  });

  // Before the link a navigation inside the document re-injects too, and the listeners of the last inject stay in it.
  it.each([
    ['keeps a session whose page navigated inside its document', { _wwjsListeners: [] }, EngineStatus.QR_READY, 0],
    ['ends a session whose page was replaced', {}, EngineStatus.DISCONNECTED, 1],
  ])('%s', async (_label, page, to, disconnects) => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-reinject',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const onDisconnected = jest.fn();
    await adapter.initialize({ onDisconnected });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.QR_READY;
    const client = (adapter as unknown as { client: WrappedClient }).client;
    (client as unknown as { pupPage: unknown }).pupPage = { evaluate: (fn: () => unknown) => Promise.resolve(fn()) };
    const scope = globalThis as { window?: unknown };
    scope.window = page;
    try {
      await client.inject();
    } finally {
      delete scope.window;
    }

    expect(adapter.getStatus()).toBe(to);
    expect(onDisconnected).toHaveBeenCalledTimes(disconnects);
  });

  // The library asks a page for its helpers before it re-injects: from one that never answers no inject follows to fail.
  it.each([
    ['ends a session whose reloaded page never answers', false, EngineStatus.DISCONNECTED, 1],
    ['keeps a session whose page navigated again before that answer ran out', true, EngineStatus.QR_READY, 0],
  ])('%s', async (_label, navigatedAgain, to, disconnects) => {
    let runOut: (error: Error) => void = () => undefined;
    const evaluate = jest.fn().mockResolvedValue(false);
    const pupPage = Object.assign(new EventEmitter(), { evaluate });
    initSpy.mockImplementation(function (this: { pupPage: unknown }) {
      this.pupPage = pupPage;
      return Promise.resolve();
    });
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-reinject',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const onDisconnected = jest.fn();
    await adapter.initialize({ onDisconnected });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.QR_READY;
    const navigate = (): void => void pupPage.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });

    evaluate.mockReturnValueOnce(new Promise((_resolve, reject) => (runOut = reject)));
    navigate();
    if (navigatedAgain) navigate();
    runOut(
      new Error("Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls"),
    );
    await new Promise(resolve => setImmediate(resolve));

    expect(injectSpy).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(to);
    expect(onDisconnected).toHaveBeenCalledTimes(disconnects);
  });

  // The page check has a deadline of its own, or a page that hangs would hold the session for puppeteer's 180 s.
  it('does not wait for a page that never answers whether it still serves', async () => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-reinject',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    await adapter.initialize({});
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.QR_READY;
    const client = (adapter as unknown as { client: WrappedClient }).client;
    (client as unknown as { pupPage: unknown }).pupPage = { evaluate: () => new Promise(() => undefined) };
    jest.useFakeTimers();
    try {
      void client.inject();
      await jest.advanceTimersByTimeAsync(10_000);
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    } finally {
      jest.useRealTimers();
    }
  });

  // The library re-injects on every navigation, also on the ones a teardown brings: the in-page unlink of our own
  // logout navigates while the logout is still awaited, and an unlink WhatsApp reports navigates to the QR page. A
  // re-inject that dies then is that teardown at work, not a reloaded page heading for a recycle.
  it.each<[string, (adapter: WhatsAppWebJsAdapter, client: WrappedClient) => Promise<void>]>([
    [
      'our own logout',
      async adapter => {
        const logout = jest
          .spyOn(Client.prototype as unknown as { logout: () => Promise<void> }, 'logout')
          .mockImplementation(function (this: WrappedClient) {
            return this.inject();
          });
        try {
          await adapter.logout();
        } finally {
          logout.mockRestore();
        }
      },
    ],
    [
      'a stop that already let go of the client',
      async (adapter, client) => {
        const destroy = jest
          .spyOn(Client.prototype as unknown as { destroy: () => Promise<void> }, 'destroy')
          .mockResolvedValue(undefined);
        try {
          await adapter.disconnect();
        } finally {
          destroy.mockRestore();
        }
        await client.inject();
      },
    ],
    [
      'an unlink WhatsApp reported',
      async (_adapter, client) => {
        client.emit('disconnected', 'LOGOUT');
        await client.inject();
      },
    ],
    [
      // The stuck-auth recovery drops the client with no teardown flag set, before the session reports anything.
      'a recovery that let go of the client',
      async (adapter, client) => {
        (adapter as unknown as { client: unknown }).client = null;
        await client.inject();
      },
    ],
  ])('is not logged when it dies under %s', async (_label, teardown) => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-reinject',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const warn = jest.spyOn((adapter as unknown as { logger: { warn: () => void } }).logger, 'warn');
    await adapter.initialize({});
    const client = (adapter as unknown as { client: WrappedClient }).client;

    await teardown(adapter, client);

    expect(injectSpy).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'page_reinject_failed' }),
    );
  });
});

/**
 * whatsapp-web.js 1.34.8 registers its framenavigated listener before the launch's own inject. A navigation that
 * lands while that inject waits for the page to boot makes the listener start another, which aborts the first, and
 * the aborted one resolves: initialize() resolves although the inject that took over is still running, unawaited.
 */
describe('a launch whose first inject a navigation handed over', () => {
  type Launching = Client & { inject: () => Promise<void> };
  let rmSpy: jest.SpyInstance;
  let initSpy: jest.SpyInstance;
  let injectSpy: jest.SpyInstance;
  let savedWebVersion: string | undefined;
  const unhandled = jest.fn();

  beforeEach(() => {
    savedWebVersion = process.env.WWEBJS_WEB_VERSION;
    process.env.WWEBJS_WEB_VERSION = 'off';
    rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    unhandled.mockClear();
    process.on('unhandledRejection', unhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', unhandled);
    rmSpy.mockRestore();
    initSpy.mockRestore();
    injectSpy.mockRestore();
    if (savedWebVersion === undefined) delete process.env.WWEBJS_WEB_VERSION;
    else process.env.WWEBJS_WEB_VERSION = savedWebVersion;
  });

  /**
   * A launch in which `injects` run one after another: the first is the one initialize() awaits, each later one is
   * started by the listener with nothing awaiting it, as in the library.
   */
  const launchWith = (injects: Array<() => Promise<void>>): void => {
    let call = 0;
    injectSpy = jest
      .spyOn(Client.prototype as unknown as { inject: () => Promise<void> }, 'inject')
      .mockImplementation(() => injects[call++]());
    initSpy = jest
      .spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize')
      .mockImplementation(async function (this: Launching) {
        const own = this.inject();
        for (let later = 1; later < injects.length; later++) void this.inject();
        await own;
      });
  };
  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: 'sess-handover', sessionDataPath: './data/sessions', puppeteer: {} });
  const aborted = (): Promise<void> => Promise.resolve();
  // The library rejects with a bare string, which a mock can hand over where a literal Promise.reject may not.
  const failing = (reason: string): (() => Promise<void>) => jest.fn<Promise<void>, []>().mockRejectedValue(reason);
  const macrotask = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  it('fails the launch with what the inject that took over failed with, and leaves no unhandled rejection', async () => {
    launchWith([aborted, failing('auth timeout')]);
    const adapter = newAdapter();
    const onError = jest.fn();

    await expect(adapter.initialize({ onError })).rejects.toBe('auth timeout');

    expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalledWith('auth timeout');
    await macrotask();
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('does not count the launch as finished until the inject that took over has settled', async () => {
    let finish: () => void = () => undefined;
    launchWith([aborted, () => new Promise<void>(resolve => (finish = resolve))]);
    const adapter = newAdapter();
    let launched = false;
    const launch = adapter.initialize({}).then(() => (launched = true));

    // The sweeps that run before a launch take real time, so wait for the library's initialize() to have started
    // both injects. It has resolved by then: its own inject was the aborted one.
    for (let turn = 0; turn < 2000 && injectSpy.mock.calls.length < 2; turn++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(injectSpy).toHaveBeenCalledTimes(2);
    for (let turn = 0; turn < 5; turn++) await macrotask();
    expect(launched).toBe(false);

    finish();
    await launch;
    expect(launched).toBe(true);
  });

  it('follows the newest inject when the page navigates again', async () => {
    launchWith([aborted, aborted, failing('auth timeout')]);
    const adapter = newAdapter();

    await expect(adapter.initialize({})).rejects.toBe('auth timeout');
    expect(injectSpy).toHaveBeenCalledTimes(3);
    await macrotask();
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('logs a re-inject that fails once the launch is over, as before', async () => {
    launchWith([aborted, aborted, failing('ready timeout')]);
    initSpy.mockImplementation(async function (this: Launching) {
      const own = this.inject();
      void this.inject();
      await own;
    });
    const adapter = newAdapter();
    const warn = jest.spyOn((adapter as unknown as { logger: { warn: () => void } }).logger, 'warn');
    await adapter.initialize({});
    const client = (adapter as unknown as { client: Launching }).client;

    await expect(client.inject()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('re-inject'),
      expect.objectContaining({ sessionId: 'sess-handover', action: 'page_reinject_failed', error: 'ready timeout' }),
    );
  });

  // 1.34.8 waits for WhatsApp Web's socket under authTimeoutMs too, and that wait rejects with Puppeteer's error.
  const socketWaitTimeout = (): Error =>
    Object.assign(new Error('Waiting failed: 30000ms exceeded'), { name: 'TimeoutError' });

  it.each<[string, Array<() => Promise<void>>]>([
    ['the launch itself', [() => Promise.reject(socketWaitTimeout())]],
    ['the inject that took over', [aborted, () => Promise.reject(socketWaitTimeout())]],
  ])('reports the socket wait running out in %s as the auth timeout', async (_where, injects) => {
    launchWith(injects);
    const adapter = newAdapter();
    const onError = jest.fn();

    await expect(adapter.initialize({ onError })).rejects.toBe('auth timeout');
    expect(onError).toHaveBeenCalledWith('auth timeout');
  });

  it('leaves any other failure of the launch as it is', async () => {
    const failure = new Error('Failed to launch the browser process!');
    launchWith([() => Promise.reject(failure)]);

    await expect(newAdapter().initialize({})).rejects.toBe(failure);
  });
});
