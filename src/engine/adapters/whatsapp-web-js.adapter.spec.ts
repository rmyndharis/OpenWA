import { Client, MessageMedia, WAState } from 'whatsapp-web.js';
import { EventEmitter } from 'events';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { runChannelWriteInPage } from './wwebjs-channels';
import { extractLinkedParentJID, joinInviteInPage, readSelfLidInPage } from './wwebjs-groups';
import { type WwebjsEngineHost, MAX_UNSENT_EDITS_KEPT, ownEdits } from './wwebjs-host';
import { registerWwebjsMessageEvents } from './wwebjs-message-events';
import { getInboundMediaDownloads, resetInboundMediaDownloads } from './wwebjs-inbound-media-metrics';
import {
  downloadMediaInPage,
  isHttpUrl,
  loadRemoteMedia,
  extractWwebjsCall,
  wwebjsAckToDeliveryStatus,
  PAGE_RELOADED_DURING_SEND_MESSAGE,
} from './wwebjs-messaging';
import { isSupportedProxyUrl, buildProxyLaunchConfig } from './wwebjs-proxy';
import { LoggerService } from '../../common/services/logger.service';
import {
  resolveOnboardingContinueLabels,
  probeOnboardingModal,
  collectDialogDiagnostics,
  type WwebjsOnboardingWatcher,
} from './wwebjs-onboarding';
import {
  isExecutionContextDestroyedError,
  NAVIGATION_REINJECT_GRACE_MS,
  NAVIGATION_EPISODE_CAP_MS,
  PAGE_RELOADING_MESSAGE,
  type WwebjsLifecycle,
} from './wwebjs-lifecycle';
import { READY_RECONCILE_TIMEOUT_MS, READY_RECONCILE_BRIDGE_RELOAD_GRACE_MS } from './wwebjs-reconcile';
import { DEFAULT_PUPPETEER_ARGS, PINNED_BROWSER_LOCALE } from '../../config/configuration';
import { type WwebjsCalls } from './wwebjs-calls';
import * as patchStatus from './engine-patch-status';
import { getEffectiveWebVersionInfo, resolveWebVersionPin, __resetWebVersionCache } from '../wa-web-version';
import { resolveAuthTimeoutMs, resolveEngineInitTimeoutMs } from '../engine-init-timeout';
import * as fs from 'fs';
import * as os from 'os';
import { createHash, randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { EngineRegistry } from '../engine-registry.service';
import { LidMapping } from '../identity/lid-mapping.entity';
import { LidMappingStoreService } from '../identity/lid-mapping-store.service';
import { chatOfPage } from '../identity/wa-id';
import { Session } from '../../modules/session/entities/session.entity';
import { SessionLidResolver } from '../../modules/session/session-lid-resolver.service';
import { ChatScopeService } from '../../modules/auth/chat-scope.service';
import * as path from 'path';
import * as ts from 'typescript';
import * as vm from 'vm';
import * as qrcode from 'qrcode';
import { InternalServerErrorException, UnprocessableEntityException, BadRequestException } from '@nestjs/common';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';
import { ChannelNotFoundError } from '../../common/errors/channel-not-found.error';
import { ChannelMediaNotSupportedError } from '../../common/errors/channel-media-not-supported.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { RecipientUnreachableError } from '../../common/errors/recipient-unreachable.error';
import {
  EditedMessage,
  EngineStatus,
  GroupEvent,
  IncomingCallEvent,
  type IWhatsAppEngine,
  type IncomingMessage,
} from '../interfaces/whatsapp-engine.interface';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { EnginePageError } from '../../common/errors/engine-page.error';
import { readCurrentLid } from './wwebjs-contacts';
import { InvalidInviteCodeError } from '../../common/errors/invalid-invite-code.error';
import { GroupNotFoundError } from '../../common/errors/group-not-found.error';
import { LabelNotFoundError } from '../../common/errors/label-not-found.error';
import { SsrfBlockedError } from '../../common/security/ssrf-guard';
import * as loadRemoteMediaModule from '../../common/media/load-remote-media';
import * as ffmpegModule from '../../modules/media/ffmpeg';
import { fetch as undiciFetch } from 'undici';
import { lookup } from 'dns/promises';
import { waitUntil } from '../../../test/helpers/wait-until';

// Allowlisted hosts are PINNED to their DNS answer (ssrf-guard pins allowlisted hosts to their DNS answers), so the specs that exercise
// the SSRF_ALLOWED_HOSTS escape-hatch need a deterministic resolver. Default answers are PUBLIC
// addresses — the non-allowlisted paths keep behaving exactly as they did with the real resolver.
jest.mock('dns/promises', () => {
  const actual = jest.requireActual<typeof import('dns/promises')>('dns/promises');
  return {
    __esModule: true,
    ...actual,
    lookup: jest.fn(() => Promise.resolve([{ address: '93.184.216.34', family: 4 }])),
  };
});

// loadRemoteMedia now fetches bytes through the SSRF-pinned path (undici fetch), then builds the
// MessageMedia locally — so mock undici fetch, not MessageMedia.fromUrl.
jest.mock('undici', () => {
  const actual = jest.requireActual<typeof import('undici')>('undici');
  return { __esModule: true, ...actual, fetch: jest.fn() };
});

// Deterministic QR encode: the real qrcode.toDataURL is an unmocked multi-ms macrotask, so timing-based
// waits are flaky. Mocking it to resolve on the microtask queue lets the 'qr' handler settle within a
// couple of awaited flushes. No existing wwebjs spec emits 'qr', so only the QR tests are affected.
jest.mock('qrcode', () => ({
  __esModule: true,
  toDataURL: jest.fn(() => Promise.resolve('data:image/png;base64,FAKEQR')),
}));

// Spying on child_process.execFile must target the real module exports: the TypeScript __importStar
// namespace wrapper that `import * as childProcess` yields has non-configurable members, so
// jest.spyOn cannot redefine execFile on it. The adapter reads execFile live off this same object.
const childProcess = jest.requireActual<typeof import('child_process')>('child_process');

/**
 * Serve a message's media download from `download`: production reads it through the page
 * (downloadCappedMedia), and the same mock stays reachable as `downloadMedia` for assertions.
 */
const onPage = <T extends jest.Mock>(download: T) => ({
  downloadMedia: download,
  client: { pupPage: { evaluate: download } },
});

describe('wwebjsAckToDeliveryStatus (engine ack-int -> neutral DeliveryStatus boundary, #265)', () => {
  // Regression-locks the integer boundary the decoupling moved behaviour into, incl. the
  // PLAYED(4) -> 'read' collapse that the old ackToMessageStatus(4) -> READ test used to cover.
  it.each([
    [-1, 'failed'],
    [0, 'pending'],
    [1, 'sent'],
    [2, 'delivered'],
    [3, 'read'],
    [4, 'read'], // PLAYED collapses to read
    [5, 'read'], // any future/higher ack stays read, never crashes
  ])('maps wwebjs ack %i -> %s', (ack, expected) => {
    expect(wwebjsAckToDeliveryStatus(ack)).toBe(expected);
  });
});

describe('isHttpUrl (remote-media detection, case-insensitive like Baileys)', () => {
  it.each(['http://x/y.png', 'https://x/y.png', 'HTTP://X/Y.PNG', 'Https://x/y.png', 'hTtPs://x'])(
    'treats %s as a remote URL',
    url => {
      expect(isHttpUrl(url)).toBe(true);
    },
  );

  it.each(['data:image/png;base64,iVBOR', 'iVBORw0KGgoAAAANSU', 'ftp://x/y', 'httpserver-not-a-url'])(
    'treats %s as non-URL (base64 / other)',
    s => {
      expect(isHttpUrl(s)).toBe(false);
    },
  );
});

describe('isSupportedProxyUrl', () => {
  it.each(['http://proxy:8080', 'https://proxy:8443', 'socks4://proxy:1080', 'socks5://user:pass@proxy:1080'])(
    'accepts %s',
    url => {
      expect(isSupportedProxyUrl(url)).toBe(true);
    },
  );

  it.each(['not a url', 'ftp://proxy:21', 'proxy:8080', ''])('rejects %s', url => {
    expect(isSupportedProxyUrl(url)).toBe(false);
  });
});

describe('isExecutionContextDestroyedError (#708 — Puppeteer context loss during initialize)', () => {
  it('matches the bare Puppeteer error', () => {
    expect(isExecutionContextDestroyedError('Execution context was destroyed')).toBe(true);
  });

  it('matches the Runtime.callFunctionOn form (the stale-profile signature during inject)', () => {
    expect(
      isExecutionContextDestroyedError('Protocol error (Runtime.callFunctionOn): Execution context was destroyed.'),
    ).toBe(true);
  });

  it('matches the "most likely because of a navigation" variant', () => {
    expect(
      isExecutionContextDestroyedError('Execution context was destroyed, most likely because of a navigation.'),
    ).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isExecutionContextDestroyedError('EXECUTION CONTEXT WAS DESTROYED')).toBe(true);
  });

  it.each(['Failed to launch the browser process:  Code: null', 'Target closed', 'Navigation timeout exceeded', ''])(
    'does not match unrelated initialize errors (%s)',
    reason => {
      expect(isExecutionContextDestroyedError(reason)).toBe(false);
    },
  );
});

// #1081: the advisory naming the stale profile dir went only to the server log, so the dashboard —
// which renders nothing but onError's text as `lastError` — showed a bare Puppeteer error with no
// next step. The hint has to travel WITH the reason, not beside it.
describe('WhatsAppWebJsAdapter initialize() failure reason (#1081)', () => {
  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: 'sess-advisory', sessionDataPath: './data/sessions', puppeteer: {} });

  let rmSpy: jest.SpyInstance;
  let clientInitSpy: jest.SpyInstance;
  let savedWebVersion: string | undefined;

  beforeEach(() => {
    // 'off' keeps initialize() offline (no wa-version registry fetch); rm is stubbed so the real
    // data dir is never touched by the pre-launch Singleton cleanup.
    savedWebVersion = process.env.WWEBJS_WEB_VERSION;
    process.env.WWEBJS_WEB_VERSION = 'off';
    rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    clientInitSpy = jest.spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize');
  });

  afterEach(() => {
    rmSpy.mockRestore();
    clientInitSpy.mockRestore();
    if (savedWebVersion === undefined) {
      delete process.env.WWEBJS_WEB_VERSION;
    } else {
      process.env.WWEBJS_WEB_VERSION = savedWebVersion;
    }
  });

  /** Drive initialize() to the catch with `message`, and hand back what onError actually received. */
  const reasonFor = async (message: string): Promise<string> => {
    clientInitSpy.mockRejectedValue(new Error(message));
    let surfaced = '';
    const onError = jest.fn((reason: string) => {
      surfaced = reason;
    });
    await expect(newAdapter().initialize({ onError })).rejects.toThrow(message);
    expect(onError).toHaveBeenCalledTimes(1);
    return surfaced;
  };

  it('appends the stale-profile remedy to the reason the dashboard shows', async () => {
    const raw = 'Protocol error (Runtime.callFunctionOn): Execution context was destroyed.';
    const surfaced = await reasonFor(raw);

    // The raw Puppeteer text stays FIRST: it is what operators search for and what issue reports quote.
    expect(surfaced.startsWith(raw)).toBe(true);
    expect(surfaced).toMatch(/browser profile/i);
    expect(surfaced).toMatch(/docs\/12-troubleshooting-faq\.md/);
  });

  it('leaves an unrelated initialize failure byte-identical', async () => {
    const raw = 'Failed to launch the browser process:  Code: null';

    expect(await reasonFor(raw)).toBe(raw);
  });
});

// A WhatsApp Web page navigation during the FIRST inject rejects Client.initialize() before the
// library's own framenavigated re-inject handler exists (it is added after the first inject() resolves), so
// nothing upstream retries it — and the adapter's onError channel is terminal. One in-adapter retry converts that
// one-navigation death into a normal slow start (#1081).
describe('WhatsAppWebJsAdapter initialize() retry on a navigation-killed first inject (#1081)', () => {
  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: 'sess-nav-retry', sessionDataPath: './data/sessions', puppeteer: {} });

  const EXEC_CTX = 'Protocol error (Runtime.callFunctionOn): Execution context was destroyed.';

  let rmSpy: jest.SpyInstance;
  let clientInitSpy: jest.SpyInstance;
  let clientDestroySpy: jest.SpyInstance;
  let savedWebVersion: string | undefined;
  let savedAuthTimeout: string | undefined;

  beforeEach(() => {
    savedWebVersion = process.env.WWEBJS_WEB_VERSION;
    process.env.WWEBJS_WEB_VERSION = 'off';
    // The budget tests assume the 60s outer-deadline floor; an ambient WWEBJS_AUTH_TIMEOUT_MS
    // (a documented operator knob, #353) would widen it and flip their expectations.
    savedAuthTimeout = process.env.WWEBJS_AUTH_TIMEOUT_MS;
    delete process.env.WWEBJS_AUTH_TIMEOUT_MS;
    rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    clientInitSpy = jest.spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize');
    // The inter-attempt cleanup destroys the failed client; the real destroy() would throw on a
    // browserless Client, which is best-effort-tolerated but noisy — keep it deterministic.
    clientDestroySpy = jest
      .spyOn(Client.prototype as unknown as { destroy: () => Promise<void> }, 'destroy')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    rmSpy.mockRestore();
    clientInitSpy.mockRestore();
    clientDestroySpy.mockRestore();
    jest.useRealTimers();
    if (savedWebVersion === undefined) {
      delete process.env.WWEBJS_WEB_VERSION;
    } else {
      process.env.WWEBJS_WEB_VERSION = savedWebVersion;
    }
    if (savedAuthTimeout !== undefined) {
      process.env.WWEBJS_AUTH_TIMEOUT_MS = savedAuthTimeout;
    }
  });

  it('retries once when the first inject dies to a navigation, without surfacing an error', async () => {
    clientInitSpy.mockRejectedValueOnce(new Error(EXEC_CTX)).mockResolvedValueOnce(undefined);
    const onError = jest.fn();

    await expect(newAdapter().initialize({ onError })).resolves.toBeUndefined();

    expect(clientInitSpy).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
    // The inter-attempt reset destroys attempt 1's client, and BOTH attempts run the pre-launch
    // Singleton sweep (3 rm's each) — the docblocks present both as load-bearing.
    expect(clientDestroySpy).toHaveBeenCalledTimes(1);
    expect(rmSpy).toHaveBeenCalledTimes(6);
  });

  it('still retries with exactly the minimum outer budget remaining', async () => {
    jest.useFakeTimers();
    clientInitSpy
      .mockImplementationOnce(() => {
        jest.setSystemTime(Date.now() + 40_000); // 60s floor − 40s = exactly the 20s floor
        throw new Error(EXEC_CTX);
      })
      .mockResolvedValueOnce(undefined);
    const onError = jest.fn();

    await expect(newAdapter().initialize({ onError })).resolves.toBeUndefined();

    expect(clientInitSpy).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it("abandons the retry when attempt 1's browser will not die — never two Chromiums on one profile", async () => {
    // Real timers: the destroy bound is 5s of wall clock. Fake timers cannot drive this path —
    // the pre-launch sweep's real IO and the race's timer interleave in ways an advance loop
    // starves — so this one test simply waits the bound out.
    clientInitSpy.mockRejectedValueOnce(new Error(EXEC_CTX)).mockResolvedValueOnce(undefined);
    clientDestroySpy.mockImplementation(() => new Promise<never>(() => {}));
    const onError = jest.fn();

    await expect(newAdapter().initialize({ onError })).rejects.toThrow(EXEC_CTX);

    expect(clientInitSpy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  }, 10_000);

  it("silences attempt 1's client: a late event from its persisted bindings cannot corrupt the retry", async () => {
    jest.useFakeTimers();
    clientInitSpy.mockRejectedValueOnce(new Error(EXEC_CTX)).mockResolvedValueOnce(undefined);
    const adapter = newAdapter();

    await expect(adapter.initialize({ onError: jest.fn() })).resolves.toBeUndefined();
    // 'authenticated' has no source-client identity fence: without the removeAllListeners in
    // resetForInitRetry, this late emit would flip the retry to AUTHENTICATING and arm a
    // reconcile deadline that belongs to no live attempt. mock.contexts[0] is attempt 1's client.
    (clientInitSpy.mock.contexts[0] as Client).emit('authenticated');

    expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("retries the 'window.require is not a function' navigation variant too", async () => {
    clientInitSpy
      .mockRejectedValueOnce(new Error('Evaluation failed: TypeError: window.require is not a function'))
      .mockResolvedValueOnce(undefined);
    const onError = jest.fn();

    await expect(newAdapter().initialize({ onError })).resolves.toBeUndefined();

    expect(clientInitSpy).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it('fails terminally after the single retry: onError exactly once, raw error rethrown', async () => {
    clientInitSpy.mockRejectedValue(new Error(EXEC_CTX));
    const onError = jest.fn();

    await expect(newAdapter().initialize({ onError })).rejects.toThrow(EXEC_CTX);

    expect(clientInitSpy).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it.each([
    'Failed to launch the browser process:  Code: null',
    'Protocol error (Runtime.callFunctionOn): Target closed',
  ])('does not retry a non-navigation failure: %s', async raw => {
    clientInitSpy.mockRejectedValue(new Error(raw));
    const onError = jest.fn();

    await expect(newAdapter().initialize({ onError })).rejects.toThrow(raw);

    expect(clientInitSpy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("does not retry upstream's bare 'auth timeout' string (its 504 mapping matches by exact message)", async () => {
    clientInitSpy.mockRejectedValue('auth timeout');
    const onError = jest.fn();

    await expect(newAdapter().initialize({ onError })).rejects.toEqual('auth timeout');

    expect(clientInitSpy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('skips the retry when the outer init budget is nearly spent (the lifecycle race must win instead)', async () => {
    jest.useFakeTimers();
    clientInitSpy.mockImplementationOnce(() => {
      jest.setSystemTime(Date.now() + 55_000);
      throw new Error(EXEC_CTX);
    });
    const onError = jest.fn();

    await expect(newAdapter().initialize({ onError })).rejects.toThrow(EXEC_CTX);

    expect(clientInitSpy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('does not retry once a teardown has begun', async () => {
    const adapter = newAdapter();
    clientInitSpy.mockImplementationOnce(async () => {
      // A destroy() lands while attempt 1 is in flight: tearingDown latches before the catch runs.
      await adapter.destroy();
      throw new Error(EXEC_CTX);
    });
    const onError = jest.fn();

    await expect(adapter.initialize({ onError })).resolves.toBeUndefined();

    expect(clientInitSpy).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  // The stop's destroy closes the browser, which rejects the pending launch. That rejection is the
  // stop landing, not a start failure: no FAILED status, no onError, like the other teardown exits.
  it('settles DISCONNECTED without onError when a stop closes the launching browser', async () => {
    const adapter = newAdapter();
    const states: EngineStatus[] = [];
    clientInitSpy.mockImplementationOnce(async () => {
      await adapter.disconnect();
      throw new Error('Protocol error (Runtime.callFunctionOn): Target closed');
    });
    const onError = jest.fn();

    await expect(adapter.initialize({ onError, onStateChanged: state => states.push(state) })).resolves.toBeUndefined();

    expect(onError).not.toHaveBeenCalled();
    expect(states).not.toContain(EngineStatus.FAILED);
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  // A stop, delete or logout that lands while Chromium is still launching runs Client.destroy()
  // before whatsapp-web.js has assigned pupBrowser, so it closes nothing. The launch then finishes
  // with a logged-in browser that nothing owns.
  it('closes the browser a mid-launch teardown could not reach once the launch finishes', async () => {
    const adapter = newAdapter();
    const launch = { finished: false };
    const destroyedAfterLaunch: boolean[] = [];
    clientDestroySpy.mockImplementation(() => {
      destroyedAfterLaunch.push(launch.finished);
      return Promise.resolve();
    });
    clientInitSpy.mockImplementationOnce(async () => {
      await adapter.disconnect();
      launch.finished = true;
    });

    await expect(adapter.initialize({ onError: jest.fn() })).resolves.toBeUndefined();

    // The stop's own destroy ran before the browser existed; only a second one can close it.
    expect(destroyedAfterLaunch).toEqual([false, true]);
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  /** A launch that runs `before`, hands over a browser, and then waits on a page that never loads. */
  const launchHandingOver = (before: () => Promise<void>) => {
    const kill = jest.fn();
    let handedOver!: () => void;
    const done = new Promise<void>(resolve => (handedOver = resolve));
    clientInitSpy.mockImplementationOnce(async function (this: unknown) {
      await before();
      const client = this as { pupBrowser: unknown; authStrategy: { afterBrowserInitialized: () => Promise<void> } };
      client.pupBrowser = { process: () => ({ kill }), on: jest.fn() };
      await client.authStrategy.afterBrowserInitialized();
      handedOver();
      await new Promise<never>(() => undefined);
    });
    return { kill, done };
  };

  // A force-kill that lands before whatsapp-web.js hands the browser over finds nothing to kill, and a launch whose
  // page never loads never reaches the end that would close it: the browser stayed running with no owner, and the
  // next launch of the session was refused as already running.
  it('kills a browser handed over after the engine was torn down', async () => {
    const adapter = newAdapter();
    const { kill, done } = launchHandingOver(() => adapter.forceDestroy());

    void adapter.initialize({ onError: jest.fn() });
    await done;

    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('leaves the browser of a live engine running when it is handed over', async () => {
    const adapter = newAdapter();
    const { kill, done } = launchHandingOver(() => Promise.resolve());

    void adapter.initialize({ onError: jest.fn() });
    await done;

    expect(kill).not.toHaveBeenCalled();
  });

  it('does not launch when a teardown lands during the pre-launch sweep', async () => {
    const adapter = newAdapter();
    clientInitSpy.mockResolvedValue(undefined);
    rmSpy.mockImplementationOnce(async () => {
      await adapter.disconnect();
    });

    await expect(adapter.initialize({ onError: jest.fn() })).resolves.toBeUndefined();

    expect(clientInitSpy).not.toHaveBeenCalled();
  });

  it('clears the abandoned reconcile deadline from a first attempt that authenticated before dying', async () => {
    jest.useFakeTimers();
    clientInitSpy
      .mockImplementationOnce(function (this: Client) {
        // whatsapp-web.js 1.34.8 fires its post-auth callback once on the hasSynced level as well, so
        // AUTHENTICATED can fire before the killed evaluate
        // rejects initialize() — attempt 1 then leaves a live 90s reconcile deadline behind, whose
        // non-bridge branch DELETES credentials (recoverFromStuckAuth). The retry must clear it.
        this.emit('authenticated');
        throw new Error(EXEC_CTX);
      })
      .mockResolvedValueOnce(undefined);
    const onError = jest.fn();
    const adapter = newAdapter();

    await expect(adapter.initialize({ onError })).resolves.toBeUndefined();

    expect(jest.getTimerCount()).toBe(0);
    expect(onError).not.toHaveBeenCalled();
    // Attempt 2 starts from a clean INITIALIZING, not attempt 1's leftover AUTHENTICATING.
    expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);
  });
});

// A stored proxy that bypassed DTO validation used to be dropped with a warning, so Chromium
// launched and the session egressed from the host's own address. It must fail like Baileys (#859).
describe('WhatsAppWebJsAdapter initialize() with an unusable stored proxy', () => {
  let rmSpy: jest.SpyInstance;
  let clientInitSpy: jest.SpyInstance;
  let savedWebVersion: string | undefined;

  beforeEach(() => {
    savedWebVersion = process.env.WWEBJS_WEB_VERSION;
    process.env.WWEBJS_WEB_VERSION = 'off';
    rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    clientInitSpy = jest
      .spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    rmSpy.mockRestore();
    clientInitSpy.mockRestore();
    if (savedWebVersion === undefined) {
      delete process.env.WWEBJS_WEB_VERSION;
    } else {
      process.env.WWEBJS_WEB_VERSION = savedWebVersion;
    }
  });

  it.each([
    ['proxy.example.com:8080', /not a supported http\(s\)\/socks4\/socks5 URL/],
    ['http://u:p%zz@h:1', /malformed percent-encoded credentials/],
  ])('fails the session without launching for %s', async (url, reason) => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-bad-proxy',
      sessionDataPath: './data/sessions',
      puppeteer: {},
      proxy: { url, type: 'http' },
    });
    const onError = jest.fn();

    await expect(adapter.initialize({ onError })).rejects.toThrow(reason);

    expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(reason));
    expect(clientInitSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['--gpu-launcher=/bin/sh'],
    ['--load-extension=/tmp/ext'],
    ['--remote-debugging-port=9222'],
    ['--user-data-dir=/tmp/profile'],
    ['--disable-web-security'],
  ])('refuses disallowed puppeteer.args entry %s at launch sink before starting Chromium', async badArg => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-bad-args',
      sessionDataPath: './data/sessions',
      puppeteer: { args: ['--no-sandbox', badArg] },
    });
    const onError = jest.fn();

    await expect(adapter.initialize({ onError })).rejects.toThrow(/PUPPETEER_ARGS/);

    expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/PUPPETEER_ARGS/));
    expect(clientInitSpy).not.toHaveBeenCalled();
  });

  it('serves SHA-256-verified in-memory HTML to Client.initWebVersionCache even if on-disk cache is tampered after resolve, and re-verifies on navigation retry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-wwebjs-toctou-'));
    const cacheDir = path.join(tmpDir, '.wa-web-cache');
    const VERSION = '2.3000.999999';
    const VERIFIED_HTML = `<!DOCTYPE html><html><head></head><body>${'v'.repeat(2048)}</body></html>`;
    const TAMPERED_HTML = `<!DOCTYPE html><html><head></head><body>${'t'.repeat(2048)}</body></html>`;
    const EXPECTED_SHA = createHash('sha256').update(Buffer.from(VERIFIED_HTML, 'utf8')).digest('hex');

    const origSha = process.env.WWEBJS_WEB_VERSION_SHA256;
    const origAllow = process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(() => {
      const buf = Buffer.from(VERIFIED_HTML, 'utf8');
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: () => Promise.resolve(VERIFIED_HTML),
        arrayBuffer: () => Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
      } as unknown as Response);
    });
    const clientDestroySpy = jest
      .spyOn(Client.prototype as unknown as { destroy: () => Promise<void> }, 'destroy')
      .mockResolvedValue(undefined);
    let servedBody: string | undefined;
    let initCalls = 0;
    clientInitSpy.mockImplementation(async function (this: {
      initWebVersionCache: () => Promise<void>;
      pupPage: unknown;
    }) {
      initCalls += 1;
      // Tamper the on-disk cache AFTER resolveWebVersionPin wrote it and BEFORE initWebVersionCache runs!
      fs.writeFileSync(path.join(cacheDir, `${VERSION}.html`), TAMPERED_HTML);
      if (initCalls === 1) {
        // Trigger navigation retry (attempt 2); attempt 2 must re-verify and heal/refetch the tampered cache.
        throw new Error('Protocol error (Runtime.callFunctionOn): Execution context was destroyed.');
      }
      const handlers: Record<string, (req: unknown) => void> = {};
      this.pupPage = {
        setRequestInterception: jest.fn().mockResolvedValue(undefined),
        on: (event: string, fn: (req: unknown) => void) => {
          handlers[event] = fn;
        },
      };
      await this.initWebVersionCache();
      handlers.request?.({
        url: () => 'https://web.whatsapp.com/',
        respond: (res: { body: string }) => {
          servedBody = res.body;
        },
        continue: jest.fn(),
      });
    });

    try {
      __resetWebVersionCache();
      process.env.WWEBJS_WEB_VERSION = VERSION;
      process.env.WWEBJS_WEB_VERSION_SHA256 = EXPECTED_SHA;
      delete process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED;

      const adapter = new WhatsAppWebJsAdapter({
        sessionId: 'sess-sha-toctou',
        sessionDataPath: tmpDir,
        puppeteer: {},
      });
      await expect(adapter.initialize({})).resolves.toBeUndefined();
      expect(initCalls).toBe(2);
      // Even though the disk file was tampered right before attempt 2's initWebVersionCache ran,
      // Chromium received the verified in-memory bytes, NOT the tampered disk file!
      expect(servedBody).toBe(VERIFIED_HTML);
      // And attempt 2 re-verified the tampered file from attempt 1 before launching attempt 2,
      // triggering a second fetch once the tampered disk file was detected and deleted.
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      __resetWebVersionCache();
      fetchSpy.mockRestore();
      clientDestroySpy.mockRestore();
      if (origSha === undefined) delete process.env.WWEBJS_WEB_VERSION_SHA256;
      else process.env.WWEBJS_WEB_VERSION_SHA256 = origSha;
      if (origAllow === undefined) delete process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED;
      else process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = origAllow;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('swallows rejections from req.respond and req.continue in initWebVersionCache request interception', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-wwebjs-reqcatch-'));
    const VERSION = '2.3000.999998';
    const VERIFIED_HTML = `<!DOCTYPE html><html><head></head><body>${'r'.repeat(2048)}</body></html>`;
    const EXPECTED_SHA = createHash('sha256').update(Buffer.from(VERIFIED_HTML, 'utf8')).digest('hex');

    const origSha = process.env.WWEBJS_WEB_VERSION_SHA256;
    const origAllow = process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(() => {
      const buf = Buffer.from(VERIFIED_HTML, 'utf8');
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: () => Promise.resolve(VERIFIED_HTML),
        arrayBuffer: () => Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
      } as unknown as Response);
    });
    const clientDestroySpy = jest
      .spyOn(Client.prototype as unknown as { destroy: () => Promise<void> }, 'destroy')
      .mockResolvedValue(undefined);
    const respond = jest.fn().mockRejectedValue(new Error('Target closed during respond'));
    const continueReq = jest.fn().mockRejectedValue(new Error('Target closed during continue'));
    clientInitSpy.mockImplementation(async function (this: {
      initWebVersionCache: () => Promise<void>;
      pupPage: unknown;
    }) {
      const handlers: Record<string, (req: unknown) => void> = {};
      this.pupPage = {
        setRequestInterception: jest.fn().mockResolvedValue(undefined),
        on: (event: string, fn: (req: unknown) => void) => {
          handlers[event] = fn;
        },
      };
      await this.initWebVersionCache();
      handlers.request?.({
        url: () => 'https://web.whatsapp.com/',
        respond,
        continue: jest.fn(),
      });
      handlers.request?.({
        url: () => 'https://web.whatsapp.com/app.js',
        respond: jest.fn(),
        continue: continueReq,
      });
    });

    try {
      __resetWebVersionCache();
      process.env.WWEBJS_WEB_VERSION = VERSION;
      process.env.WWEBJS_WEB_VERSION_SHA256 = EXPECTED_SHA;
      delete process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED;

      const adapter = new WhatsAppWebJsAdapter({
        sessionId: 'sess-req-catch',
        sessionDataPath: tmpDir,
        puppeteer: {},
      });
      await expect(adapter.initialize({})).resolves.toBeUndefined();
      await new Promise(resolve => setImmediate(resolve));
      expect(respond).toHaveBeenCalledTimes(1);
      expect(continueReq).toHaveBeenCalledTimes(1);
    } finally {
      __resetWebVersionCache();
      fetchSpy.mockRestore();
      clientDestroySpy.mockRestore();
      if (origSha === undefined) delete process.env.WWEBJS_WEB_VERSION_SHA256;
      else process.env.WWEBJS_WEB_VERSION_SHA256 = origSha;
      if (origAllow === undefined) delete process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED;
      else process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = origAllow;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('buildProxyLaunchConfig (#628 — proxy credentials must not go into --proxy-server)', () => {
  it('strips credentials from an HTTP proxy and returns them as proxyAuthentication', () => {
    expect(buildProxyLaunchConfig('http://user:pass@proxy.example.com:8080')).toEqual({
      serverArg: 'http://proxy.example.com:8080',
      proxyAuthentication: { username: 'user', password: 'pass' },
      socksAuthUnsupported: false,
    });
  });

  it('URL-decodes credentials', () => {
    const cfg = buildProxyLaunchConfig('https://us%40er:p%40ss@proxy:8443');
    expect(cfg.serverArg).toBe('https://proxy:8443');
    expect(cfg.proxyAuthentication).toEqual({ username: 'us@er', password: 'p@ss' });
  });

  it('flags SOCKS credentials as unsupported (Chromium cannot authenticate SOCKS) and does NOT set proxyAuthentication', () => {
    const cfg = buildProxyLaunchConfig('socks5://user:pass@p.webshare.io:80');
    expect(cfg.serverArg).toBe('socks5://p.webshare.io:80');
    expect(cfg.proxyAuthentication).toBeUndefined();
    expect(cfg.socksAuthUnsupported).toBe(true);
  });

  it('leaves a credential-less proxy untouched', () => {
    expect(buildProxyLaunchConfig('socks5://p.webshare.io:1080')).toEqual({
      serverArg: 'socks5://p.webshare.io:1080',
      socksAuthUnsupported: false,
    });
  });
});

describe('extractLinkedParentJID (#201)', () => {
  it('returns null when no metadata is provided', () => {
    expect(extractLinkedParentJID()).toBeNull();
    expect(extractLinkedParentJID({})).toBeNull();
  });

  it('reads a string candidate directly', () => {
    expect(extractLinkedParentJID({ parentGroup: '120363000@g.us' })).toBe('120363000@g.us');
  });

  it('reads the _serialized field of a Wid candidate', () => {
    expect(extractLinkedParentJID({ parentGroup: { _serialized: '120363111@g.us' } })).toBe('120363111@g.us');
  });

  it('returns null when a Wid candidate has no _serialized', () => {
    expect(extractLinkedParentJID({ parentGroup: {} })).toBeNull();
  });

  it('prefers parentGroup, then linkedParentGroup, then linkedParent', () => {
    expect(
      extractLinkedParentJID({
        parentGroup: 'a@g.us',
        linkedParentGroup: 'b@g.us',
        linkedParent: 'c@g.us',
      }),
    ).toBe('a@g.us');

    expect(extractLinkedParentJID({ linkedParentGroup: 'b@g.us', linkedParent: 'c@g.us' })).toBe('b@g.us');
    expect(extractLinkedParentJID({ linkedParent: 'c@g.us' })).toBe('c@g.us');
  });

  it('ignores null/undefined candidates and falls through to the next', () => {
    expect(extractLinkedParentJID({ parentGroup: null, linkedParentGroup: 'b@g.us' })).toBe('b@g.us');
  });
});

describe('loadRemoteMedia — routes through the SSRF-pinned media fetch', () => {
  let fromUrlSpy: jest.SpyInstance;

  // A Response-like with a single-chunk body stream (mirrors load-remote-media.spec).
  const fakeResponse = (bytes: number[], headers: Record<string, string>) => ({
    ok: true,
    status: 200,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    body: {
      getReader: () => {
        let done = false;
        return {
          read: () =>
            done
              ? Promise.resolve({ done: true, value: undefined })
              : ((done = true), Promise.resolve({ done: false, value: new Uint8Array(bytes) })),
          cancel: () => Promise.resolve(),
        };
      },
      cancel: () => Promise.resolve(),
    },
  });

  beforeEach(() => {
    // Spied only to assert the vulnerable fromUrl path is NEVER taken.
    fromUrlSpy = jest.spyOn(MessageMedia, 'fromUrl');
    (undiciFetch as jest.Mock).mockReset();
  });

  afterEach(() => {
    fromUrlSpy.mockRestore();
    (undiciFetch as jest.Mock).mockReset();
    delete process.env.SSRF_ALLOWED_HOSTS;
  });

  it('builds MessageMedia from the pinned fetch bytes, never via MessageMedia.fromUrl', async () => {
    (undiciFetch as jest.Mock).mockResolvedValue(fakeResponse([104, 105], { 'content-type': 'image/png' }));

    const media = await loadRemoteMedia('https://8.8.8.8/x.png', undefined);

    expect(fromUrlSpy).not.toHaveBeenCalled(); // the unpinned node-fetch path is gone
    expect(media.mimetype).toBe('image/png');
    expect(media.data).toBe(Buffer.from([104, 105]).toString('base64'));
    expect(undiciFetch).toHaveBeenCalledWith(
      'https://8.8.8.8/x.png',
      expect.objectContaining({ redirect: 'manual' }), // pinned + redirects refused
    );
  });

  it('blocks an internal/loopback URL BEFORE any fetch (no outbound socket)', async () => {
    await expect(loadRemoteMedia('http://127.0.0.1/x.png', undefined)).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(undiciFetch).not.toHaveBeenCalled();
    expect(fromUrlSpy).not.toHaveBeenCalled();
  });

  it('blocks the cloud-metadata IP before fetching', async () => {
    await expect(loadRemoteMedia('http://169.254.169.254/latest/meta-data/x.png', undefined)).rejects.toBeInstanceOf(
      SsrfBlockedError,
    );
    expect(undiciFetch).not.toHaveBeenCalled();
  });

  it('names the file after the percent-decoded URL basename', async () => {
    (undiciFetch as jest.Mock).mockResolvedValue(fakeResponse([1], { 'content-type': 'application/pdf' }));

    const name = async (url: string): Promise<string | undefined> =>
      (await loadRemoteMedia(url, undefined)).filename ?? undefined;

    expect(await name('https://8.8.8.8/files/Laporan%20Bulanan%20Sept.pdf')).toBe('Laporan Bulanan Sept.pdf');
    // A malformed escape keeps the raw name instead of failing the send.
    expect(await name('https://8.8.8.8/files/x%zz.pdf')).toBe('x%zz.pdf');
    expect(await name('https://8.8.8.8/files/r%E0%A4.pdf')).toBe('r%E0%A4.pdf');
    // A decoded separator cannot put a path into the label.
    expect(await name('https://8.8.8.8/files/a%2Fb%5Cc.pdf')).toBe('a_b_c.pdf');
    expect(await name('https://8.8.8.8/')).toBeUndefined();
  });

  it('honors the SSRF_ALLOWED_HOSTS escape-hatch for trusted internal media stores', async () => {
    // 'minio' resolves to a private address, so only the allow-list can let it through.
    jest.mocked(lookup).mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }] as never);
    await expect(loadRemoteMedia('http://minio:9000/bucket/x.png', undefined)).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(undiciFetch).not.toHaveBeenCalled();

    process.env.SSRF_ALLOWED_HOSTS = 'minio';
    jest.mocked(lookup).mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }] as never);
    (undiciFetch as jest.Mock).mockResolvedValue(fakeResponse([1], { 'content-type': 'image/png' }));

    const media = await loadRemoteMedia('http://minio:9000/bucket/x.png', undefined);

    expect(media.mimetype).toBe('image/png');
    expect(fromUrlSpy).not.toHaveBeenCalled();
  });
});

describe('WhatsAppWebJsAdapter readiness guard (#100)', () => {
  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: 'sess-1', sessionDataPath: './data/sessions', puppeteer: {} });

  it('rejects engine read ops with EngineNotReadyError when not connected', async () => {
    const adapter = newAdapter(); // status defaults to DISCONNECTED, no client

    await expect(adapter.getGroups()).rejects.toBeInstanceOf(EngineNotReadyError);
    await expect(adapter.checkNumberExists('628123')).rejects.toBeInstanceOf(EngineNotReadyError);
    await expect(adapter.getNumberId('628123')).rejects.toBeInstanceOf(EngineNotReadyError);
    await expect(adapter.resolveContactPhone('123@lid')).rejects.toBeInstanceOf(EngineNotReadyError);
  });

  it('carries HTTP 409 so NestJS returns "session not connected" (not 500) without a custom filter', () => {
    expect(new EngineNotReadyError().getStatus()).toBe(409);
  });
});

describe('WhatsAppWebJsAdapter.requestPairingCode readiness', () => {
  /**
   * A whatsapp-web.js Client as it exists between `new Client(...)` and the browser being up: the
   * adapter has already stored it (`this.client = client` runs before `client.initialize()`), but
   * `pupPage` is still null. Calling requestPairingCode on it reaches
   * `exposeFunctionIfAbsent(this.pupPage, ...)` → `page.evaluate(...)` and throws — the fixture
   * reproduces the library's own rejection rather than inventing one.
   */
  const clientBeforeItsPageExists = () => ({
    pupPage: null,
    requestPairingCode: jest.fn(() =>
      Promise.reject(new TypeError("Cannot read properties of null (reading 'evaluate')")),
    ),
  });

  const adapterWith = (status: EngineStatus, client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = status;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  it('rejects with EngineNotReadyError while the client exists but its page does not', async () => {
    const client = clientBeforeItsPageExists();
    const adapter = adapterWith(EngineStatus.INITIALIZING, client);

    await expect(adapter.requestPairingCode('628123456789')).rejects.toBeInstanceOf(EngineNotReadyError);
  });

  it('does not reach into the library while the page is still absent', async () => {
    const client = clientBeforeItsPageExists();
    const adapter = adapterWith(EngineStatus.INITIALIZING, client);

    await expect(adapter.requestPairingCode('628123456789')).rejects.toThrow();
    expect(client.requestPairingCode).not.toHaveBeenCalled();
  });

  it('delegates to the client once the session is showing a QR', async () => {
    const client = { pupPage: {}, requestPairingCode: jest.fn().mockResolvedValue('ABCD1234') };
    const adapter = adapterWith(EngineStatus.QR_READY, client);

    await expect(adapter.requestPairingCode('628123456789')).resolves.toBe('ABCD1234');
    expect(client.requestPairingCode).toHaveBeenCalledWith('628123456789');
  });

  it('still rejects when there is no client at all', async () => {
    const adapter = adapterWith(EngineStatus.DISCONNECTED, null);

    await expect(adapter.requestPairingCode('628123456789')).rejects.toBeInstanceOf(EngineNotReadyError);
  });
});

describe('WhatsAppWebJsAdapter.getChatHistory enrichment (parity with the live path)', () => {
  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  // Chat.fetchMessages only caps the page when `limit > 0` (Chat.js), so a NaN, null or 0 limit
  // returned every loaded message. The channel read already substitutes the default for the same case.
  it.each([Number.NaN, null, 0, -5])('fetches the default page for a limit of %p, not every message', async limit => {
    const chat = { fetchMessages: jest.fn().mockResolvedValue([]) };
    const client = { getChatById: jest.fn().mockResolvedValue(chat) };

    await readyAdapter(client).getChatHistory('6281200000001@c.us', limit as number, false);

    expect(chat.fetchMessages).toHaveBeenCalledWith({ limit: 50 });
  });

  it('passes a usable limit through, truncated', async () => {
    const chat = { fetchMessages: jest.fn().mockResolvedValue([]) };
    const client = { getChatById: jest.fn().mockResolvedValue(chat) };

    await readyAdapter(client).getChatHistory('6281200000001@c.us', 7.9, false);

    expect(chat.fetchMessages).toHaveBeenCalledWith({ limit: 7 });
  });

  describe('with entries it leaves out', () => {
    // As Chat.fetchMessages: the newest `limit` entries, listed or not, by their time, or all of them in the order the
    // page holds them when there are no more. An entry named with a time (`chat@3`) was sent at that second.
    const listing = async (
      entries: string[],
      limit: number,
      {
        chatId = '6281200000001@c.us',
        signal,
        onRead,
      }: {
        chatId?: string;
        signal?: AbortSignal;
        onRead?: (limit: number, lifecycle: { navigationCount: number }) => void;
      } = {},
    ) => {
      const page = entries.map((entry, i) => {
        const [type, second = i] = entry.split('@');
        return {
          id: { _serialized: `M${i}` },
          from: '6281200000001@c.us',
          type: type === 'copy' ? 'image' : type,
          body: '',
          timestamp: 1700000000 + Number(second),
          getContact: () => Promise.resolve(null),
          _data: type === 'copy' ? { parentMsgKey: 'M0', associationType: 'HD_IMAGE_DUAL_UPLOAD' } : {},
        };
      });
      const fetchMessages = jest.fn(({ limit: last }: { limit: number }) => {
        onRead?.(last, (adapter as unknown as { lifecycle: { navigationCount: number } }).lifecycle);
        return Promise.resolve(
          page.length > last ? [...page].sort((a, b) => a.timestamp - b.timestamp).slice(-last) : [...page],
        );
      });
      const adapter = readyAdapter({ getChatById: jest.fn().mockResolvedValue({ fetchMessages }) });
      const messages = await adapter.getChatHistory(chatId, limit, false, undefined, signal);
      return { ids: messages.map(m => m.id), asked: fetchMessages.mock.calls.map(([options]) => options.limit) };
    };
    const headers = (count: number): string[] => Array.from({ length: count }, () => 'album');

    it('answers the newest messages, as many as asked for', async () => {
      expect(await listing(['chat', 'chat', 'album', 'chat'], 2)).toEqual({ ids: ['M1', 'M3'], asked: [2, 4] });
      expect(await listing(['image', 'image', 'copy'], 2, { chatId: 'status@broadcast' })).toEqual({
        ids: ['M0', 'M1'],
        asked: [2, 4],
      });
    });

    it('answers fewer once the chat holds no more, and asks no further', async () => {
      expect(await listing(['chat', ...headers(6)], 4)).toEqual({ ids: ['M0'], asked: [4, 8] });
      expect(await listing(headers(3), 5)).toEqual({ ids: [], asked: [5] });
    });

    it('asks once when no message is missing', async () => {
      expect(await listing(['chat', 'album', 'chat', 'chat'], 2)).toEqual({ ids: ['M2', 'M3'], asked: [2] });
    });

    it('looks back over 500 entries more at most', async () => {
      const { ids, asked } = await listing(['chat', 'chat', ...headers(599)], 100);
      expect(ids).toEqual(['M1']);
      expect(asked).toEqual([100, 200, 400, 600]);
    });

    it('answers from the read before it when a larger one fails, unless the page is gone', async () => {
      const failing = (beyond: number, message: string) => ({
        onRead: (asked: number) => {
          if (asked > beyond) throw new Error(message);
        },
      });
      const entries = ['chat', 'album', 'chat'];
      expect(await listing(entries, 2, failing(2, 'Evaluation failed: t'))).toEqual({ ids: ['M2'], asked: [2, 4] });
      await expect(listing(entries, 2, failing(2, 'Target closed'))).rejects.toBeInstanceOf(EngineTransportError);
      await expect(listing(entries, 2, failing(0, 'Evaluation failed: t'))).rejects.toThrow('Evaluation failed: t');
    });

    it('answers the retryable 409 when the page reloads between two reads', async () => {
      const onRead = (asked: number, lifecycle: { navigationCount: number }): void => {
        if (asked === 4) lifecycle.navigationCount++;
      };
      const reloaded = listing(['album', 'chat'], 2, { onRead });
      await expect(reloaded).rejects.toBeInstanceOf(EnginePageReloadingError);
      expect((await listing(['chat', 'chat', 'album', 'chat'], 2, { onRead })).ids).toEqual(['M1', 'M3']);
    });

    it('asks no further once the client is gone', async () => {
      const { asked } = await listing(['chat', ...headers(600)], 100, { signal: AbortSignal.abort() });
      expect(asked).toEqual([100]);
    });

    it('answers in the order of time a chat it read to the start, and keeps the order within a second', async () => {
      const entries = ['call_log@9', 'chat@1', 'chat@2', 'chat@2', 'chat@2', 'chat@4'];
      expect((await listing(entries, 10)).ids).toEqual(['M1', 'M2', 'M3', 'M4', 'M5', 'M0']);
      expect((await listing([...entries, ...headers(2).map(type => `${type}@9`)], 3)).ids).toEqual(['M4', 'M5', 'M0']);
    });
  });

  it('populates location coordinates and resolves the quoted message for historical messages', async () => {
    const locMsg = {
      id: { _serialized: 'M1' },
      from: '6281200000001@c.us',
      to: 'me',
      body: '',
      type: 'location',
      timestamp: 100,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
      location: { latitude: -6.2, longitude: 106.8, description: 'Office', address: 'Jkt', url: '' },
    };
    const replyMsg = {
      id: { _serialized: 'M2' },
      from: '6281200000001@c.us',
      to: 'me',
      body: '..',
      type: 'chat',
      timestamp: 200,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: true,
      getQuotedMessage: jest.fn().mockResolvedValue({ id: { _serialized: 'Q1' }, body: 'earlier' }),
      mentionedIds: [{ server: 'lid', user: '222', _serialized: '222@lid' }],
    };
    const nowhere = { ...locMsg, id: { _serialized: 'M3' }, timestamp: 300, location: { description: 'Office' } };
    const chat = { fetchMessages: jest.fn().mockResolvedValue([locMsg, replyMsg, nowhere]) };
    const client = { getChatById: jest.fn().mockResolvedValue(chat) };

    const out = await readyAdapter(client).getChatHistory('6281200000001@c.us', 50, false);

    expect(out[2]).toMatchObject({ type: 'location' });
    expect(out[2].location).toBeUndefined();
    expect(out[0].location).toEqual({
      latitude: -6.2,
      longitude: 106.8,
      description: 'Office',
      address: 'Jkt',
      url: undefined,
    });
    expect(out[1].quotedMessage).toEqual({ id: 'Q1', body: 'earlier' });
    expect(out[1].mentionedIds).toEqual(['222@lid']);
  });

  it('derives chatId/isGroup/isStatusBroadcast/kind from the REQUESTED chatId, not from `fromMe ? to : from` (participant-authored status)', async () => {
    // A status reply/post: the raw message is authored by a contact (fromMe: false), so
    // buildIncomingMessageBase's own chatId (`msg.from`) resolves to the participant's JID, not
    // status@broadcast. Only the adapter's post-mapping override — keyed off the chatId this method
    // was actually called with — can produce the correct chat-level fields.
    const statusMsg = {
      id: { _serialized: 'M3' },
      from: '6281200000001@c.us',
      to: 'status@broadcast',
      body: 'status update',
      type: 'chat',
      timestamp: 300,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
    };
    const chat = { fetchMessages: jest.fn().mockResolvedValue([statusMsg]) };
    const client = { getChatById: jest.fn().mockResolvedValue(chat) };

    const out = await readyAdapter(client).getChatHistory('status@broadcast', 50, false);

    expect(out[0].chatId).toBe('status@broadcast');
    expect(out[0].isStatusBroadcast).toBe(true);
    expect(out[0].isGroup).toBe(false);
    expect(out[0].kind).toBe('status');
  });

  it('leaves the copy of a status video out, and names the original of a copy in a chat', async () => {
    const video = (id: string, over: Record<string, unknown> = {}) => ({
      id: { _serialized: id },
      from: '6281200000001@c.us',
      to: '6281200000002@c.us',
      body: '',
      type: 'video',
      timestamp: 300,
      fromMe: false,
      hasMedia: true,
      hasQuotedMsg: false,
      getContact: jest.fn().mockResolvedValue(null),
      _data: { size: 3, mimetype: 'video/mp4', ...over },
      ...onPage(jest.fn().mockResolvedValue({ mimetype: 'video/mp4', data: 'AAAA' })),
    });
    const copy = () =>
      video('COPY', { associationType: 'HEVC_VIDEO_DUAL_UPLOAD', parentMsgKey: { _serialized: 'VIDEO' } });
    const read = (chatId: string, ...messages: unknown[]) => {
      const chat = { fetchMessages: jest.fn().mockResolvedValue(messages) };
      return readyAdapter({ getChatById: jest.fn().mockResolvedValue(chat) }).getChatHistory(chatId, 50, true);
    };

    const story = copy();
    expect((await read('status@broadcast', video('VIDEO'), story)).map(m => m.id)).toEqual(['VIDEO']);
    expect(story.downloadMedia).not.toHaveBeenCalled();
    expect(story.getContact).not.toHaveBeenCalled();

    const inChat = await read('6281200000001@c.us', video('VIDEO'), copy());
    expect(inChat.map(m => [m.id, m.hdCopyOf])).toEqual([
      ['VIDEO', undefined],
      ['COPY', 'VIDEO'],
    ]);
  });

  it('derives chatId-derived fields for a group chat from the requested chatId', async () => {
    const groupMsg = {
      id: { _serialized: 'M4' },
      from: '6281200000001@c.us',
      to: '120363000@g.us',
      body: 'hi all',
      type: 'chat',
      timestamp: 400,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
    };
    const chat = { fetchMessages: jest.fn().mockResolvedValue([groupMsg]) };
    const client = { getChatById: jest.fn().mockResolvedValue(chat) };

    const out = await readyAdapter(client).getChatHistory('120363000@g.us', 50, false);

    expect(out[0].chatId).toBe('120363000@g.us');
    expect(out[0].kind).toBe('group');
    expect(out[0].isGroup).toBe(true);
  });

  it("resolves the sender name via getContact() when the raw payload carries no notifyName (group participant not in the account's own contacts)", async () => {
    // A participant identified only by @lid, with no push name on the stored message object — the
    // shape that made the chat view render a group message with no sender label at all, even though
    // the live `message` event handler resolves a name for the identical message via getContact().
    const groupMsg = {
      id: { _serialized: 'M6' },
      from: '120363000@g.us',
      to: 'me',
      author: '999@lid',
      body: 'hi all',
      type: 'chat',
      timestamp: 500,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
      getContact: jest.fn().mockResolvedValue({ pushname: 'Alice' }),
    };
    const chat = { fetchMessages: jest.fn().mockResolvedValue([groupMsg]) };
    const client = { getChatById: jest.fn().mockResolvedValue(chat) };

    const out = await readyAdapter(client).getChatHistory('120363000@g.us', 50, false);

    expect(groupMsg.getContact).toHaveBeenCalled();
    expect(out[0].contact).toEqual({ pushName: 'Alice' });
  });

  it('tolerates a getContact() failure on a historical message instead of failing the whole history fetch', async () => {
    const groupMsg = {
      id: { _serialized: 'M7' },
      from: '120363000@g.us',
      to: 'me',
      author: '999@lid',
      body: 'hi all',
      type: 'chat',
      timestamp: 600,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
      getContact: jest.fn().mockRejectedValue(new Error('boom')),
    };
    const chat = { fetchMessages: jest.fn().mockResolvedValue([groupMsg]) };
    const client = { getChatById: jest.fn().mockResolvedValue(chat) };

    const out = await readyAdapter(client).getChatHistory('120363000@g.us', 50, false);

    expect(groupMsg.getContact).toHaveBeenCalled();
    expect(out[0].contact).toBeUndefined();
    expect(out[0].body).toBe('hi all');
  });

  it('looks each history sender up once, not once per message', async () => {
    const msg = (id: string, author: string, getContact: jest.Mock) => ({
      id: { _serialized: id },
      from: '120363000@g.us',
      to: 'me',
      author,
      body: 'hi',
      type: 'chat',
      timestamp: 700,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
      getContact,
    });
    const alice1 = msg('M8', '111@lid', jest.fn().mockResolvedValue({ pushname: 'Alice' }));
    const alice2 = msg('M9', '111@lid', jest.fn().mockResolvedValue({ pushname: 'Alice' }));
    const bob = msg('M10', '222@lid', jest.fn().mockResolvedValue({ pushname: 'Bob' }));
    const chat = { fetchMessages: jest.fn().mockResolvedValue([alice1, alice2, bob]) };
    const client = { getChatById: jest.fn().mockResolvedValue(chat) };

    const out = await readyAdapter(client).getChatHistory('120363000@g.us', 50, false);

    expect(alice1.getContact.mock.calls.length + alice2.getContact.mock.calls.length).toBe(1);
    expect(bob.getContact).toHaveBeenCalledTimes(1);
    expect(out.map(m => m.contact)).toEqual([{ pushName: 'Alice' }, { pushName: 'Alice' }, { pushName: 'Bob' }]);
  });

  it.each([
    ['159442138038327:12@lid', '159442138038327@lid'],
    ['628111:12@c.us', '628111@c.us'],
  ])('looks the account up when an own history message has its device %s as the author', async (author, account) => {
    const own = {
      id: { _serialized: 'M11' },
      from: '628111@c.us',
      author,
      to: '999@lid',
      body: 'hi',
      type: 'chat',
      timestamp: 800,
      fromMe: true,
      hasMedia: false,
      hasQuotedMsg: false,
      getContact: jest.fn().mockRejectedValue(new Error('getAlternateUserWid - Invalid get call using deviceWid')),
    };
    const client = {
      getChatById: jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue([own]) }),
      getContactById: jest.fn().mockResolvedValue({ name: 'Shop', pushname: 'Shop' }),
    };

    const out = await readyAdapter(client).getChatHistory('999@lid', 50, false);

    expect(client.getContactById).toHaveBeenCalledWith(account);
    expect(out[0].contact).toEqual({ name: 'Shop', pushName: 'Shop' });
    expect(out[0].author).toBe(account);
  });

  it('looks the account up when an own history message names its device as the sender, with no author', async () => {
    const own = {
      id: { _serialized: 'M14' },
      from: '159442138038327:12@lid',
      to: '999@lid',
      body: 'hi',
      type: 'chat',
      timestamp: 800,
      fromMe: true,
      hasMedia: false,
      hasQuotedMsg: false,
      getContact: jest.fn().mockRejectedValue(new Error('getAlternateUserWid - Invalid get call using deviceWid')),
    };
    const client = {
      getChatById: jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue([own]) }),
      getContactById: jest.fn().mockResolvedValue({ pushname: 'Shop' }),
    };

    const out = await readyAdapter(client).getChatHistory('999@lid', 50, false);

    expect(client.getContactById).toHaveBeenCalledWith('159442138038327@lid');
    expect(out[0]).toEqual(expect.objectContaining({ from: '159442138038327@lid', contact: { pushName: 'Shop' } }));
  });

  it('lists a post the account made in a channel on its phone as sent by the account', async () => {
    const channel = '120363000000000002@newsletter';
    const own = {
      id: { _serialized: 'M15', remote: channel },
      // The page keeps such a post as one from the channel to the account.
      from: channel,
      to: '628111@c.us',
      body: 'hi',
      type: 'chat',
      timestamp: 800,
      fromMe: true,
      hasMedia: false,
      hasQuotedMsg: false,
      getContact: jest.fn(),
    };
    const client = {
      getChatById: jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue([own]) }),
      getContactById: jest.fn().mockResolvedValue({ pushname: 'Shop' }),
    };

    const out = await readyAdapter(client).getChatHistory(channel, 50, false);

    expect(client.getContactById).toHaveBeenCalledWith('628111@c.us');
    expect(out[0]).toMatchObject({ from: '628111@c.us', to: channel, contact: { pushName: 'Shop' } });
  });

  it('answers not ready, not a list without the contact, when the session stops while a device author is looked up', async () => {
    const message = (id: string, author: string | undefined, getContact: jest.Mock) => ({
      id: { _serialized: id },
      from: '628111@c.us',
      author,
      to: '999@lid',
      body: 'hi',
      type: 'chat',
      timestamp: 800,
      fromMe: true,
      hasMedia: false,
      hasQuotedMsg: false,
      getContact,
    });
    const client = {
      getChatById: jest.fn(),
      getContactById: jest.fn().mockResolvedValue({ pushname: 'Shop' }),
    };
    const adapter = readyAdapter(client);
    // The session leaves READY during the first lookup, of the newest message, before a device author is asked for.
    const stops = jest.fn().mockImplementation(() => {
      (adapter as unknown as { status: EngineStatus }).status = EngineStatus.DISCONNECTED;
      return Promise.resolve({ pushname: 'Shop' });
    });
    const page = [message('M12', '159442138038327:12@lid', jest.fn()), message('M13', undefined, stops)];
    client.getChatById.mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue(page) });

    await expect(adapter.getChatHistory('999@lid', 50, false)).rejects.toBeInstanceOf(EngineNotReadyError);
    expect(client.getContactById).not.toHaveBeenCalled();
  });

  describe('with messages WhatsApp marks as written by an AI agent', () => {
    const marked = (id: string, fromMe: boolean) => ({
      id: { _serialized: id },
      from: fromMe ? '628111@c.us' : '628222@c.us',
      to: fromMe ? '628222@c.us' : '628111@c.us',
      body: 'hi',
      type: 'chat',
      timestamp: 800,
      fromMe,
      hasMedia: false,
      hasQuotedMsg: false,
      _data: { bizBotType: 'biz_1p' },
      getContact: jest.fn().mockResolvedValue(null),
    });
    const read = async (getContactById: jest.Mock, ...messages: unknown[]) => {
      const chat = { fetchMessages: jest.fn().mockResolvedValue(messages) };
      const client = { getChatById: jest.fn().mockResolvedValue(chat), getContactById };
      const page = await readyAdapter(client).getChatHistory('628222@c.us', 50, false);
      return page.map(m => [m.id, m.isAiGenerated]);
    };

    it('flags the received and the own ones of a chat with a person, asking for the recipient once', async () => {
      const recipient = jest.fn().mockResolvedValue({ isBusiness: false });
      const plain = { ...marked('OWN_TYPED', true), _data: {} };

      const page = await read(recipient, marked('IN', false), marked('OWN_1', true), plain, marked('OWN_2', true));

      expect(page).toEqual([
        ['IN', true],
        ['OWN_1', true],
        ['OWN_TYPED', undefined],
        ['OWN_2', true],
      ]);
      expect(recipient.mock.calls).toEqual([['628222@c.us']]);
    });

    it('leaves the own ones of a chat with a business that runs the agent unflagged', async () => {
      const recipient = jest
        .fn()
        .mockResolvedValue({ isBusiness: true, businessProfile: { automatedType: '1p_partial' } });

      expect(await read(recipient, marked('IN', false), marked('OWN', true))).toEqual([
        ['IN', true],
        ['OWN', undefined],
      ]);
    });

    it('answers the page with the own ones unflagged when the recipient cannot be read', async () => {
      const recipient = jest.fn().mockRejectedValue(new Error('boom'));

      expect(await read(recipient, marked('OWN', true))).toEqual([['OWN', undefined]]);
    });

    it('asks for no recipient when no own message has the mark', async () => {
      const recipient = jest.fn();

      expect(await read(recipient, marked('IN', false))).toEqual([['IN', true]]);
      expect(recipient).not.toHaveBeenCalled();
    });

    it('answers not ready when the session stops before the recipient is read', async () => {
      const client = { getChatById: jest.fn(), getContactById: jest.fn() };
      const adapter = readyAdapter(client);
      const fetchMessages = jest.fn().mockImplementation(() => {
        (adapter as unknown as { status: EngineStatus }).status = EngineStatus.DISCONNECTED;
        return Promise.resolve([marked('OWN', true)]);
      });
      client.getChatById.mockResolvedValue({ fetchMessages });

      await expect(adapter.getChatHistory('628222@c.us', 50, false)).rejects.toBeInstanceOf(EngineNotReadyError);
      expect(client.getContactById).not.toHaveBeenCalled();
    });
  });

  it('skips the media download when the declared size exceeds a caller-tightened mediaMaxBytes', async () => {
    // 12 MB passes the global 50 MiB default but not the seed's 10 MB store cap — proving the
    // override (not the default) did the gating, and the blob is never downloaded.
    const mediaMsg = {
      id: { _serialized: 'M5' },
      from: '6281200000001@c.us',
      to: 'status@broadcast',
      body: '',
      type: 'image',
      timestamp: 500,
      fromMe: false,
      hasMedia: true,
      hasQuotedMsg: false,
      _data: { size: 12 * 1024 * 1024, mimetype: 'image/jpeg' },
      ...onPage(jest.fn()),
    };
    const chat = { fetchMessages: jest.fn().mockResolvedValue([mediaMsg]) };
    const client = { getChatById: jest.fn().mockResolvedValue(chat) };

    const out = await readyAdapter(client).getChatHistory('status@broadcast', 50, true, 10 * 1024 * 1024);

    expect(mediaMsg.downloadMedia).not.toHaveBeenCalled();
    expect(out[0].media).toMatchObject({ omitted: true, sizeBytes: 12 * 1024 * 1024, mimetype: 'image/jpeg' });
  });

  describe('aggregate media budget + abort', () => {
    const ENV = 'CHAT_HISTORY_MEDIA_BUDGET_BYTES';
    const orig = process.env[ENV];
    afterEach(() => {
      if (orig === undefined) delete process.env[ENV];
      else process.env[ENV] = orig;
    });

    const mediaMsg = (id: string, data: string) => ({
      id: { _serialized: id },
      from: '6281200000001@c.us',
      to: 'me',
      body: '',
      type: 'image',
      timestamp: 100,
      fromMe: false,
      hasMedia: true,
      hasQuotedMsg: false,
      _data: { size: data.length, mimetype: 'image/jpeg' },
      ...onPage(jest.fn().mockResolvedValue({ data, mimetype: 'image/jpeg' })),
    });
    const clientFor = (...msgs: unknown[]) => ({
      getChatById: jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue(msgs) }),
    });

    it('inlines every media payload while the running total stays under the budget (unchanged behaviour)', async () => {
      process.env[ENV] = '100';
      const m1 = mediaMsg('M6', 'QUJD');
      const m2 = mediaMsg('M7', 'QUJDRA');

      const out = await readyAdapter(clientFor(m1, m2)).getChatHistory('6281200000001@c.us', 50, true);

      expect(m1.downloadMedia).toHaveBeenCalled();
      expect(m2.downloadMedia).toHaveBeenCalled();
      expect(out[0].media).toEqual({ mimetype: 'image/jpeg', data: 'QUJD' });
      expect(out[1].media).toEqual({ mimetype: 'image/jpeg', data: 'QUJDRA' });
    });

    it('marks older media omitted once the newest messages spent the budget, with no download', async () => {
      process.env[ENV] = '4'; // exactly one payload's base64 length
      const m1 = mediaMsg('M8', 'QUJD');
      const m2 = mediaMsg('M9', 'QUJD');
      const m3 = mediaMsg('M10', 'QUJD');

      const out = await readyAdapter(clientFor(m1, m2, m3)).getChatHistory('6281200000001@c.us', 50, true);

      // The message that consumes the last of the budget stays inline (check-then-spend); only the messages
      // read after the budget is exhausted, the older ones, degrade to the declared-only marker.
      expect(out.map(m => m.id)).toEqual(['M8', 'M9', 'M10']);
      expect(out[0].media).toEqual({ mimetype: 'image/jpeg', omitted: true, sizeBytes: 4 });
      expect(out[1].media).toEqual({ mimetype: 'image/jpeg', omitted: true, sizeBytes: 4 });
      expect(out[2].media).toEqual({ mimetype: 'image/jpeg', data: 'QUJD' });
      expect(m1.downloadMedia).not.toHaveBeenCalled();
      expect(m2.downloadMedia).not.toHaveBeenCalled();
    });

    it('does not spend the aggregate budget when the caller passes its own per-item cap (status seed)', async () => {
      process.env[ENV] = '4'; // would omit everything but the newest payload on the response path
      const m1 = mediaMsg('M14', 'QUJD');
      const m2 = mediaMsg('M15', 'QUJD');

      const out = await readyAdapter(clientFor(m1, m2)).getChatHistory('status@broadcast', 50, true, 10 * 1024 * 1024);

      // The seed ingests items into the store instead of serialising one HTTP response — its own
      // per-item cap is the accounting, so the aggregate response budget must not strip older items.
      expect(out[0].media).toEqual({ mimetype: 'image/jpeg', data: 'QUJD' });
      expect(out[1].media).toEqual({ mimetype: 'image/jpeg', data: 'QUJD' });
      expect(m1.downloadMedia).toHaveBeenCalled();
    });

    // The per-item cap is clamped to MEDIA_DOWNLOAD_MAX_BYTES, so an override above it must not
    // inflate the aggregate budget derived from it either.
    it('derives the per-item-cap budget from the clamped cap, not a larger override', async () => {
      process.env[ENV] = '4';
      const origMax = process.env.MEDIA_DOWNLOAD_MAX_BYTES;
      process.env.MEDIA_DOWNLOAD_MAX_BYTES = '3'; // budget = ceil(3 * 4 * 1.37) = 17 base64 chars
      try {
        const msgs = ['M16', 'M17', 'M18', 'M19', 'M20', 'M21'].map(id => ({
          ...mediaMsg(id, 'QUJD'),
          _data: { size: 3, mimetype: 'image/jpeg' },
        }));

        const out = await readyAdapter(clientFor(...msgs)).getChatHistory('status@broadcast', 50, true, 1024 * 1024);

        expect(out.slice(1).map(m => m.media)).toEqual(Array(5).fill({ mimetype: 'image/jpeg', data: 'QUJD' }));
        expect(out[0].media).toEqual({ mimetype: 'image/jpeg', omitted: true, sizeBytes: 3 });
        expect(msgs[0].downloadMedia).not.toHaveBeenCalled();
      } finally {
        if (origMax === undefined) delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
        else process.env.MEDIA_DOWNLOAD_MAX_BYTES = origMax;
      }
    });

    it('stops the read loop when the abort signal fires (client disconnect)', async () => {
      const controller = new AbortController();
      const m1 = mediaMsg('M11', 'QUJD');
      const m2 = mediaMsg('M12', 'QUJD');
      m2.downloadMedia.mockImplementation(() => {
        controller.abort(); // the disconnect lands while the first download, of the newest message, is in flight
        return Promise.resolve({ data: 'QUJD', mimetype: 'image/jpeg' });
      });

      const out = await readyAdapter(clientFor(m1, m2)).getChatHistory(
        '6281200000001@c.us',
        50,
        true,
        undefined,
        controller.signal,
      );

      expect(out.map(m => m.id)).toEqual(['M12']); // the older message is never processed
      expect(m1.downloadMedia).not.toHaveBeenCalled();
    });

    it('returns an empty result without downloading when the signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      const m1 = mediaMsg('M13', 'QUJD');

      const out = await readyAdapter(clientFor(m1)).getChatHistory(
        '6281200000001@c.us',
        50,
        true,
        undefined,
        controller.signal,
      );

      expect(out).toEqual([]);
      expect(m1.downloadMedia).not.toHaveBeenCalled();
    });
  });

  it('skips system notices and unlisted contentless entries before any page lookup', async () => {
    const gp2 = {
      id: { _serialized: 'N_GP2' },
      from: '120363000@g.us',
      to: 'me',
      author: '6281200000001@c.us',
      body: 'Alice added Bob',
      type: 'gp2',
      timestamp: 100,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: true,
      getContact: jest.fn(),
      getQuotedMessage: jest.fn(),
      ...onPage(jest.fn()),
    };
    const e2e = {
      id: { _serialized: 'N_E2E' },
      from: '120363000@g.us',
      to: 'me',
      body: '',
      type: 'e2e_notification',
      timestamp: 101,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
      getContact: jest.fn(),
      getQuotedMessage: jest.fn(),
      ...onPage(jest.fn()),
    };
    const unlistedEmpty = {
      id: { _serialized: 'N_UNLISTED' },
      from: '120363000@g.us',
      to: 'me',
      author: '6281200000001@c.us',
      body: '',
      type: 'future_group_notice',
      timestamp: 102,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: true,
      getContact: jest.fn(),
      getQuotedMessage: jest.fn(),
      ...onPage(jest.fn()),
    };
    const real = {
      id: { _serialized: 'M_REAL' },
      from: '120363000@g.us',
      to: 'me',
      author: '622@c.us',
      body: 'real message',
      type: 'chat',
      timestamp: 103,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
      getContact: jest.fn().mockResolvedValue({ pushname: 'Bob' }),
    };
    // The header of an album: its photos are entries of their own.
    const album = {
      ...e2e,
      id: { _serialized: 'N_ALBUM' },
      type: 'album',
      author: '6281200000001@c.us',
      ...onPage(jest.fn()),
    };
    // A listed kind the gateway maps to nothing stays, as an empty `unknown` message.
    const interactive = { ...real, id: { _serialized: 'M_INTERACTIVE' }, body: '', type: 'interactive' };
    const chat = { fetchMessages: jest.fn().mockResolvedValue([gp2, e2e, unlistedEmpty, album, interactive, real]) };
    const adapter = readyAdapter({ getChatById: jest.fn().mockResolvedValue(chat) });
    const debugSpy = jest.spyOn((adapter as unknown as { logger: { debug: jest.Mock } }).logger, 'debug');

    const out = await adapter.getChatHistory('120363000@g.us', 50, true);

    expect(out.map(m => ({ id: m.id, type: m.type, body: m.body }))).toEqual([
      { id: 'M_INTERACTIVE', type: 'unknown', body: '' },
      { id: 'M_REAL', type: 'text', body: 'real message' },
    ]);
    expect(debugSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'wwebjs_drop_notice', type: 'album' }),
    );
    expect(debugSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'wwebjs_keep_unmapped', msgId: 'M_INTERACTIVE', type: 'interactive' }),
    );
    for (const skipped of [gp2, e2e, unlistedEmpty, album]) {
      expect(skipped.getContact).not.toHaveBeenCalled();
      expect(skipped.getQuotedMessage).not.toHaveBeenCalled();
      expect(skipped.downloadMedia).not.toHaveBeenCalled();
    }
    expect(debugSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'wwebjs_drop_notice', type: 'gp2' }),
    );
    expect(debugSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'wwebjs_drop_notice', type: 'e2e_notification' }),
    );
    expect(debugSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'wwebjs_drop_contentless', type: 'future_group_notice' }),
    );
  });

  it('leaves out of the history a message still scheduled, which WhatsApp Web keeps hidden in the chat', async () => {
    const own = {
      id: { _serialized: 'M_SENT' },
      from: 'me',
      to: '6281200000001@c.us',
      body: 'sent already',
      type: 'chat',
      timestamp: 100,
      fromMe: true,
      hasMedia: false,
      hasQuotedMsg: false,
      getContact: jest.fn().mockResolvedValue(null),
      _data: { viewMode: 'VISIBLE' },
    };
    const scheduled = { ...own, body: 'see you at nine', _data: { viewMode: 'SCHEDULED_MESSAGE' } };
    const chat = {
      fetchMessages: jest.fn().mockResolvedValue([
        own,
        { ...scheduled, id: { _serialized: 'M_OWN' } },
        // A contact's, which the page cannot read before its time.
        {
          ...scheduled,
          id: { _serialized: 'M_SEALED' },
          from: '6281200000001@c.us',
          fromMe: false,
          type: 'unknown',
          body: '',
        },
      ]),
    };
    const adapter = readyAdapter({ getChatById: jest.fn().mockResolvedValue(chat) });

    const out = await adapter.getChatHistory('6281200000001@c.us', 50);

    expect(out.map(m => m.id)).toEqual(['M_SENT']);
  });

  it('keeps listed empty-body types and unlisted entries that carry a body or media in history', async () => {
    const entry = (id: string, type: string, body: string, hasMedia: boolean) => ({
      id: { _serialized: id },
      from: '6281200000001@c.us',
      to: 'me',
      body,
      type,
      timestamp: 200,
      fromMe: false,
      hasMedia,
      hasQuotedMsg: false,
    });
    const chat = {
      fetchMessages: jest
        .fn()
        .mockResolvedValue([
          entry('L_INTERACTIVE', 'interactive', '', false),
          entry('L_UNKNOWN', 'unknown', '', false),
          entry('U_TEXT', 'future_text_kind', 'caption', false),
          entry('U_MEDIA', 'future_media_kind', '', true),
        ]),
    };

    const out = await readyAdapter({ getChatById: jest.fn().mockResolvedValue(chat) }).getChatHistory(
      '6281200000001@c.us',
      50,
      false,
    );

    expect(out.map(m => ({ id: m.id, type: m.type, body: m.body }))).toEqual([
      { id: 'L_INTERACTIVE', type: 'unknown', body: '' },
      { id: 'L_UNKNOWN', type: 'unknown', body: '' },
      { id: 'U_TEXT', type: 'unknown', body: 'caption' },
      { id: 'U_MEDIA', type: 'unknown', body: '' },
    ]);
  });

  it('remembers the id WhatsApp Web holds a chat under for the history page read from it', async () => {
    const pageOf = (chat: unknown) =>
      readyAdapter({ getChatById: jest.fn().mockResolvedValue(chat) }).getChatHistory('628999111@c.us', 50, false);
    const fetchMessages = jest.fn().mockResolvedValue([]);

    // Asked for by phone number, held under the lid; the id is read under either property name.
    expect(chatOfPage(await pageOf({ id: { _serialized: '148000111@lid' }, fetchMessages }))).toBe('148000111@lid');
    expect(chatOfPage(await pageOf({ id: { $1: '148000111@lid' }, fetchMessages }))).toBe('148000111@lid');
    // A chat with no readable id, and a chat this account cannot see, leave nothing behind.
    expect(chatOfPage(await pageOf({ fetchMessages }))).toBeUndefined();
    expect(chatOfPage(await pageOf(undefined))).toBeUndefined();
  });

  it('keeps revoked tombstones in history and reports protocolMessageKey when present, or the tombstone id when absent', async () => {
    const directTombstone = {
      id: { _serialized: 'false_621@c.us_REVOKE1' },
      protocolMessageKey: { _serialized: 'false_621@c.us_ORIG1' },
      from: '6281200000001@c.us',
      to: 'me',
      body: '',
      type: 'revoked',
      timestamp: 300,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
    };
    const groupTombstone = {
      id: { _serialized: 'false_120363000@g.us_REVOKE2_621@c.us' },
      protocolMessageKey: { _serialized: 'false_120363000@g.us_ORIG2_621@c.us' },
      from: '120363000@g.us',
      to: 'me',
      author: '6281200000001@c.us',
      body: '',
      type: 'revoked',
      timestamp: 301,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
    };
    const renamedKeyTombstone = {
      id: { _serialized: 'false_621@c.us_REVOKE3' },
      protocolMessageKey: { $1: 'false_621@c.us_ORIG3' },
      from: '6281200000001@c.us',
      to: 'me',
      body: '',
      type: 'revoked',
      timestamp: 302,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
    };
    const withoutKeyTombstone = {
      id: { _serialized: 'false_621@c.us_TOMB4' },
      from: '6281200000001@c.us',
      to: 'me',
      body: '',
      type: 'revoked',
      timestamp: 303,
      fromMe: false,
      hasMedia: false,
      hasQuotedMsg: false,
    };
    const chat = {
      fetchMessages: jest
        .fn()
        .mockResolvedValue([directTombstone, groupTombstone, renamedKeyTombstone, withoutKeyTombstone]),
    };

    const out = await readyAdapter({ getChatById: jest.fn().mockResolvedValue(chat) }).getChatHistory(
      '120363000@g.us',
      50,
      false,
    );

    expect(out.map(m => ({ id: m.id, type: m.type, body: m.body }))).toEqual([
      { id: 'false_621@c.us_ORIG1', type: 'revoked', body: '' },
      { id: 'false_120363000@g.us_ORIG2_621@c.us', type: 'revoked', body: '' },
      { id: 'false_621@c.us_ORIG3', type: 'revoked', body: '' },
      { id: 'false_621@c.us_TOMB4', type: 'revoked', body: '' },
    ]);
  });
});

describe('WhatsAppWebJsAdapter.sendPollMessage', () => {
  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  it('sends a wwebjs Poll with mapped options and the allowMultipleAnswers flag', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'POLL1' }, timestamp: 1700000010 });
    const result = await readyAdapter({ sendMessage }).sendPollMessage('120363000@g.us', {
      name: 'Where?',
      options: ['Park', 'Beach'],
      allowMultipleAnswers: true,
    });

    expect(result).toEqual({ id: 'POLL1', timestamp: 1700000010 });
    const [to, poll] = sendMessage.mock.calls[0] as [
      string,
      {
        pollName: string;
        pollOptions: { name: string; localId: number }[];
        options: { allowMultipleAnswers: boolean };
      },
    ];
    expect(to).toBe('120363000@g.us');
    expect(poll.pollName).toBe('Where?');
    expect(poll.pollOptions).toEqual([
      { name: 'Park', localId: 0 },
      { name: 'Beach', localId: 1 },
    ]);
    expect(poll.options.allowMultipleAnswers).toBe(true);
  });

  it('defaults to single choice (allowMultipleAnswers false) when the flag is omitted', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'POLL2' }, timestamp: 1700000011 });
    await readyAdapter({ sendMessage }).sendPollMessage('120363000@g.us', { name: 'Q', options: ['A', 'B'] });

    const [, poll] = sendMessage.mock.calls[0] as [string, { options: { allowMultipleAnswers: boolean } }];
    expect(poll.options.allowMultipleAnswers).toBe(false);
  });

  it('rejects with EngineNotReadyError when the session is not connected', async () => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    await expect(
      adapter.sendPollMessage('6281200000011@c.us', { name: 'Q', options: ['A', 'B'] }),
    ).rejects.toBeInstanceOf(EngineNotReadyError);
  });
});

describe('WhatsAppWebJsAdapter.forwardMessage (returns the real sent id, not a synthetic fwd_ id)', () => {
  const readyAdapter = (client: object): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = {
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
      ...client,
    };
    return adapter;
  };

  it('returns the real id of the forwarded copy fetched from the destination chat', async () => {
    const forward = jest.fn().mockResolvedValue(undefined);
    const sourceChat = { fetchMessages: jest.fn().mockResolvedValue([{ id: { _serialized: 'SRC1' }, forward }]) };
    const destChat = {
      fetchMessages: jest
        .fn()
        .mockResolvedValueOnce([{ id: { _serialized: 'OLD' }, timestamp: 100 }]) // read before the forward
        .mockResolvedValueOnce([
          { id: { _serialized: 'OLD' }, timestamp: 100 },
          { id: { _serialized: 'REAL_FWD' }, timestamp: 200 }, // the one new fromMe = the forwarded copy
        ]),
    };
    const client = {
      getChatById: jest.fn((id: string) => Promise.resolve(id === '6281200000002@c.us' ? destChat : sourceChat)),
    };

    const result = await readyAdapter(client).forwardMessage('6281200000013@c.us', '6281200000002@c.us', 'SRC1');

    expect(forward).toHaveBeenCalledWith('6281200000002@c.us');
    expect(result.id).toBe('REAL_FWD');
    expect(result.id).not.toMatch(/^fwd_/);
    // No limit on either read: with one, whatsapp-web.js pages earlier history in until it has that
    // many own messages, which in a chat this account rarely writes to walks the whole history.
    expect(destChat.fetchMessages.mock.calls).toEqual([[{ fromMe: true }], [{ fromMe: true }]]);
  });

  it('returns an explicit-unknown id (empty, not a real/synthetic id) when the sent copy cannot be identified', async () => {
    // Empty id leaves the forward row's waMessageId unset, so no ack can mis-match it (a source/synthetic
    // id could cross-drive another row's delivery status).
    const forward = jest.fn().mockResolvedValue(undefined);
    const sourceChat = { fetchMessages: jest.fn().mockResolvedValue([{ id: { _serialized: 'SRC1' }, forward }]) };
    const copies = ['A', 'B'].map(id => ({ id: { _serialized: id }, timestamp: 200, isForwarded: true }));
    const destChat = { fetchMessages: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(copies) };
    const client = {
      getChatById: jest.fn((id: string) => Promise.resolve(id === '6281200000002@c.us' ? destChat : sourceChat)),
    };

    const result = await readyAdapter(client).forwardMessage('6281200000013@c.us', '6281200000002@c.us', 'SRC1');

    expect(result.id).toBe('');
    expect(result.id).not.toMatch(/^fwd_/);
  });

  it('does not report a failure when post-forward id recovery throws (the forward already happened)', async () => {
    const forward = jest.fn().mockResolvedValue(undefined);
    const sourceChat = { fetchMessages: jest.fn().mockResolvedValue([{ id: { _serialized: 'SRC1' }, forward }]) };
    const client = {
      getChatById: jest.fn((id: string) =>
        id === '6281200000002@c.us' ? Promise.reject(new Error('puppeteer detached')) : Promise.resolve(sourceChat),
      ),
    };

    const result = await readyAdapter(client).forwardMessage('6281200000013@c.us', '6281200000002@c.us', 'SRC1');

    expect(forward).toHaveBeenCalledWith('6281200000002@c.us');
    expect(result.id).toBe('');
  });

  // Destination reads: the first call is the snapshot taken before the forward, the second the read
  // after it. Timestamps are whole seconds, so a send just before the forward can share one.
  const forwardWith = async (beforeRows: unknown[], afterRows: unknown[]): Promise<string> => {
    const forward = jest.fn().mockResolvedValue(undefined);
    const sourceChat = { fetchMessages: jest.fn().mockResolvedValue([{ id: { _serialized: 'SRC1' }, forward }]) };
    const destChat = { fetchMessages: jest.fn().mockResolvedValueOnce(beforeRows).mockResolvedValueOnce(afterRows) };
    const client = {
      getChatById: jest.fn((id: string) => Promise.resolve(id === '6281200000002@c.us' ? destChat : sourceChat)),
    };
    const result = await readyAdapter(client).forwardMessage('6281200000013@c.us', '6281200000002@c.us', 'SRC1');
    expect(forward).toHaveBeenCalledWith('6281200000002@c.us');
    return result.id;
  };
  const row = (id: string, isForwarded = false) => ({ id: { _serialized: id }, timestamp: 1000, isForwarded });

  it('returns the new copy, not an earlier send that landed in the same second', async () => {
    // Order matters: the earlier send comes first, where a strict latest-timestamp pick keeps the
    // first of a tie.
    expect(await forwardWith([row('TEXT')], [row('TEXT'), row('FWD')])).toBe('FWD');
  });

  // WhatsApp Web logs a forward it failed and answers it like one it made. The copy is in the chat before it is sent, so
  // a chat that holds what it held before was sent nothing.
  it.each([
    ['one with messages of this account', [row('TEXT')]],
    ['one without any', []],
  ])('fails, as nothing sent, when no copy appears in the destination chat: %s', async (_case, rows) => {
    const error: unknown = await forwardWith(rows, rows).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EnginePageError);
    expect((error as Error).message).toContain('nothing was sent');
    expect(provesNothingSent(error)).toBe(true);
  });

  it('returns the unknown id when the messages of the chat cannot be told apart by their ids', async () => {
    const unread = { id: {}, timestamp: 1000 };
    expect(await forwardWith([unread, unread], [unread, unread])).toBe('');
  });

  it('returns the unknown id when the page reloaded since the chat was read', async () => {
    const forward = jest.fn().mockResolvedValue(undefined);
    const sourceChat = { fetchMessages: jest.fn().mockResolvedValue([{ id: { _serialized: 'SRC1' }, forward }]) };
    const adapter = readyAdapter({});
    const { lifecycle } = adapter as unknown as { lifecycle: { latestReload: () => number } };
    // A chat of a fresh page holds only what that page has loaded.
    const destChat = { fetchMessages: jest.fn().mockResolvedValue([row('TEXT')]) };
    jest.spyOn(lifecycle, 'latestReload').mockImplementation(() => destChat.fetchMessages.mock.calls.length);
    (adapter as unknown as { client: { getChatById: unknown } }).client.getChatById = jest.fn((id: string) =>
      Promise.resolve(id === '6281200000002@c.us' ? destChat : sourceChat),
    );

    await expect(adapter.forwardMessage('6281200000013@c.us', '6281200000002@c.us', 'SRC1')).resolves.toMatchObject({
      id: '',
    });
  });

  it('returns the unknown id when several new messages appear and none, or more than one, is marked forwarded', async () => {
    expect(await forwardWith([row('TEXT')], [row('TEXT'), row('A'), row('B')])).toBe('');
    expect(await forwardWith([], [row('A', true), row('B', true)])).toBe('');
    // As many as before, when others were deleted meanwhile.
    expect(await forwardWith([row('X'), row('Y')], [row('A'), row('B')])).toBe('');
  });

  it('picks the one marked forwarded when a concurrent send also appeared', async () => {
    expect(await forwardWith([row('TEXT')], [row('TEXT'), row('OTHER'), row('FWD', true)])).toBe('FWD');
  });

  it('still forwards, with the unknown id, when the destination cannot be read beforehand', async () => {
    const forward = jest.fn().mockResolvedValue(undefined);
    const sourceChat = { fetchMessages: jest.fn().mockResolvedValue([{ id: { _serialized: 'SRC1' }, forward }]) };
    const destChat = {
      fetchMessages: jest
        .fn()
        .mockRejectedValueOnce(new Error('Evaluation failed'))
        .mockResolvedValueOnce([row('FWD', true)]),
    };
    const client = {
      getChatById: jest.fn((id: string) => Promise.resolve(id === '6281200000002@c.us' ? destChat : sourceChat)),
    };

    const result = await readyAdapter(client).forwardMessage('6281200000013@c.us', '6281200000002@c.us', 'SRC1');

    expect(forward).toHaveBeenCalledWith('6281200000002@c.us');
    expect(result.id).toBe('');
  });
});

describe('WhatsAppWebJsAdapter channels (#625 — wwebjs Client has no getChannelById)', () => {
  const CHANNEL = '120363401234567890@newsletter';

  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  it('getChannelMessages fetches via the subscribed Channel (getChannels), not the non-existent getChannelById', async () => {
    const fetchMessages = jest
      .fn()
      .mockResolvedValue([{ id: { _serialized: 'M1' }, body: 'hello', timestamp: 1700000000, hasMedia: false }]);
    const getChannels = jest.fn().mockResolvedValue([{ id: { _serialized: CHANNEL }, name: 'News', fetchMessages }]);

    const result = await readyAdapter({ getChannels }).getChannelMessages(CHANNEL, 10);

    expect(getChannels).toHaveBeenCalled();
    expect(fetchMessages).toHaveBeenCalledWith({ limit: 10 });
    expect(result).toEqual([{ id: 'M1', body: 'hello', timestamp: 1700000000, hasMedia: false }]);
  });

  it('getChannelMessages finds a channel whose id carries only the renamed `$1` field, as getChannelById does', async () => {
    const fetchMessages = jest.fn().mockResolvedValue([]);
    const getChannels = jest.fn().mockResolvedValue([{ id: { $1: CHANNEL }, name: 'News', fetchMessages }]);
    const adapter = readyAdapter({ getChannels });

    await expect(adapter.getChannelById(CHANNEL)).resolves.toMatchObject({ id: CHANNEL });
    await expect(adapter.getChannelMessages(CHANNEL, 10)).resolves.toEqual([]);
    expect(fetchMessages).toHaveBeenCalledWith({ limit: 10 });
  });

  it('getChannelMessages surfaces a not-found channel as ChannelNotFoundError (→ 404), not a silent []', async () => {
    const getChannels = jest
      .fn()
      .mockResolvedValue([{ id: { _serialized: 'other@newsletter' }, fetchMessages: jest.fn() }]);
    // Typed NotFoundException subclass so it maps to 404, not a plain Error → generic 500.
    await expect(readyAdapter({ getChannels }).getChannelMessages(CHANNEL)).rejects.toBeInstanceOf(
      ChannelNotFoundError,
    );
  });

  it('getChannelMessages returns [] for a channel with no messages (empty is not an error)', async () => {
    const fetchMessages = jest.fn().mockResolvedValue([]);
    const getChannels = jest.fn().mockResolvedValue([{ id: { _serialized: CHANNEL }, name: 'News', fetchMessages }]);
    await expect(readyAdapter({ getChannels }).getChannelMessages(CHANNEL)).resolves.toEqual([]);
  });

  it('getChannelMessages skips revoked entries and entries with neither body nor media while keeping text and media posts', async () => {
    const fetchMessages = jest.fn().mockResolvedValue([
      { id: { _serialized: 'REV1' }, type: 'revoked', body: '', timestamp: 1700000001, hasMedia: false },
      { id: { _serialized: 'REV2' }, type: 'revoked', body: 'stale', timestamp: 1700000002, hasMedia: true },
      { id: { _serialized: 'EMPTY1' }, type: 'chat', body: '', timestamp: 1700000003, hasMedia: false },
      { id: { _serialized: 'EMPTY2' }, type: 'unknown_notice', body: '', timestamp: 1700000004, hasMedia: false },
      { id: { _serialized: 'MEDIA_ONLY' }, type: 'image', body: '', timestamp: 1700000005, hasMedia: true },
      { id: { _serialized: 'TEXT_ONLY' }, type: 'chat', body: 'news', timestamp: 1700000006, hasMedia: false },
    ]);
    const getChannels = jest.fn().mockResolvedValue([{ id: { _serialized: CHANNEL }, name: 'News', fetchMessages }]);

    const result = await readyAdapter({ getChannels }).getChannelMessages(CHANNEL, 10);

    expect(result).toEqual([
      { id: 'MEDIA_ONLY', body: '', timestamp: 1700000005, hasMedia: true },
      { id: 'TEXT_ONLY', body: 'news', timestamp: 1700000006, hasMedia: false },
    ]);
  });

  describe('getChannelMessages in a channel that holds deleted posts', () => {
    // The page holds the newest entries last, and Channel.fetchMessages keeps the newest `limit` of them, deleted or not.
    const listing = async (
      entries: string[],
      limit: number,
      onRead?: (limit: number, lifecycle: { navigationCount: number }) => void,
    ) => {
      const page = entries.map((type, i) => ({
        id: { _serialized: `M${i}` },
        type,
        body: type === 'chat' ? `post ${i}` : '',
        timestamp: 1700000000 + i,
        hasMedia: false,
      }));
      // eslint-disable-next-line @typescript-eslint/require-await -- a read of the page rejects, it does not throw
      const fetchMessages = jest.fn(async ({ limit: last }: { limit: number }) => {
        onRead?.(last, (adapter as unknown as { lifecycle: { navigationCount: number } }).lifecycle);
        return page.slice(-last);
      });
      const getChannels = jest.fn().mockResolvedValue([{ id: { _serialized: CHANNEL }, name: 'News', fetchMessages }]);
      const adapter = readyAdapter({ getChannels });
      const messages = await adapter.getChannelMessages(CHANNEL, limit);
      return { ids: messages.map(m => m.id), asked: fetchMessages.mock.calls.map(([options]) => options.limit) };
    };
    const deleted = (count: number): string[] => Array.from({ length: count }, () => 'revoked');

    it('answers the newest posts, as many as asked for, past the deleted ones', async () => {
      expect((await listing(['chat', 'chat', 'revoked'], 1)).ids).toEqual(['M1']);
      expect((await listing(['chat', 'chat', 'revoked', 'chat', ...deleted(9)], 2)).ids).toEqual(['M1', 'M3']);
    });

    it('answers fewer once the channel holds no more, and asks no further', async () => {
      expect(await listing(['chat', ...deleted(6)], 4)).toEqual({ ids: ['M0'], asked: [4, 8] });
      expect(await listing(deleted(3), 5)).toEqual({ ids: [], asked: [5] });
    });

    it('asks once when no post is missing', async () => {
      expect(await listing(['chat', 'revoked', 'chat', 'chat'], 2)).toEqual({ ids: ['M2', 'M3'], asked: [2] });
    });

    it('looks back over 500 entries at most', async () => {
      const { ids, asked } = await listing(['chat', 'chat', ...deleted(499)], 100);
      expect(ids).toEqual(['M1']);
      expect(asked).toEqual([100, 200, 400, 500]);
    });

    it('answers from the read before it when a larger one fails, unless the page is gone', async () => {
      const entries = ['chat', 'revoked', 'chat'];
      const failing = (beyond: number, message: string) => (asked: number) => {
        if (asked > beyond) throw new Error(message);
      };
      expect(await listing(entries, 2, failing(2, 'Evaluation failed: t'))).toEqual({ ids: ['M2'], asked: [2, 4] });
      await expect(listing(entries, 2, failing(2, 'Target closed'))).rejects.toBeInstanceOf(EngineTransportError);
      await expect(listing(entries, 2, failing(0, 'Evaluation failed: t'))).rejects.toThrow('Evaluation failed: t');
    });

    it('answers the retryable 409 when the page reloads between two reads', async () => {
      const onRead = (asked: number, lifecycle: { navigationCount: number }): void => {
        if (asked === 4) lifecycle.navigationCount++;
      };
      await expect(listing(['revoked', 'chat'], 2, onRead)).rejects.toBeInstanceOf(EnginePageReloadingError);
      expect((await listing(['chat', 'chat', 'revoked', 'chat'], 2, onRead)).ids).toEqual(['M1', 'M3']);
    });
  });

  it('getChannelById resolves from the subscribed-channel list (no getChannelById call)', async () => {
    // The shape Client.getChannels() returns: Channel._patch copies these fields and keeps the newsletter metadata
    // only under channelMetadata, which the mapping does not read, so no invite code, count or badge is filled.
    const getChannels = jest.fn().mockResolvedValue([
      {
        id: { _serialized: CHANNEL },
        name: 'News',
        description: 'desc',
        isChannel: true,
        channelMetadata: { description: 'desc', createdAtTs: 1717200000 },
      },
    ]);
    const ch = await readyAdapter({ getChannels }).getChannelById(CHANNEL);
    expect(ch).toEqual({ id: CHANNEL, name: 'News', description: 'desc' });
  });

  it('getChannelById returns null for a channel not in the subscribed list (service maps null → 404)', async () => {
    const getChannels = jest.fn().mockResolvedValue([{ id: { _serialized: 'other@newsletter' }, name: 'Other' }]);
    await expect(readyAdapter({ getChannels }).getChannelById(CHANNEL)).resolves.toBeNull();
  });
});

describe('WhatsAppWebJsAdapter channel-JID guard (#554 — wwebjs Channel lacks Chat methods)', () => {
  const NEWSLETTER = '120363401234567890@newsletter';
  const USER = '628111@c.us';

  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  describe('sendChatState', () => {
    it('no-ops on a newsletter JID without resolving a Channel (the #554 TypeError path)', async () => {
      const getChatById = jest.fn();
      await expect(readyAdapter({ getChatById }).sendChatState(NEWSLETTER, 'typing')).resolves.toBeUndefined();
      expect(getChatById).not.toHaveBeenCalled();
    });

    it('still drives typing presence on a user JID', async () => {
      const sendStateTyping = jest.fn().mockResolvedValue(undefined);
      const getChatById = jest.fn().mockResolvedValue({ sendStateTyping });
      await readyAdapter({ getChatById }).sendChatState(USER, 'typing');
      expect(getChatById).toHaveBeenCalledWith(USER);
      expect(sendStateTyping).toHaveBeenCalled();
    });

    it('drives recording presence on a user JID', async () => {
      const sendStateRecording = jest.fn().mockResolvedValue(undefined);
      const getChatById = jest.fn().mockResolvedValue({ sendStateRecording });
      await readyAdapter({ getChatById }).sendChatState(USER, 'recording');
      expect(sendStateRecording).toHaveBeenCalled();
    });

    it('clears presence on a user JID for the paused state', async () => {
      const clearState = jest.fn().mockResolvedValue(undefined);
      const getChatById = jest.fn().mockResolvedValue({ clearState });
      await readyAdapter({ getChatById }).sendChatState(USER, 'paused');
      expect(clearState).toHaveBeenCalled();
    });
  });

  describe('markUnread', () => {
    it('returns false and skips getChatById on a newsletter JID', async () => {
      const getChatById = jest.fn();
      await expect(readyAdapter({ getChatById }).markUnread(NEWSLETTER)).resolves.toBe(false);
      expect(getChatById).not.toHaveBeenCalled();
    });

    it('marks a user chat unread (returns true)', async () => {
      const markUnread = jest.fn().mockResolvedValue(undefined);
      const getChatById = jest.fn().mockResolvedValue({ markUnread });
      const pupPage = { evaluate: jest.fn().mockResolvedValue(true) };
      await expect(readyAdapter({ getChatById, pupPage }).markUnread(USER)).resolves.toBe(true);
      expect(markUnread).toHaveBeenCalled();
    });
  });

  describe('deleteChat', () => {
    it('returns false and skips getChatById on a newsletter JID (does not route to deleteChannel)', async () => {
      const getChatById = jest.fn();
      await expect(readyAdapter({ getChatById }).deleteChat(NEWSLETTER)).resolves.toBe(false);
      expect(getChatById).not.toHaveBeenCalled();
    });

    it('deletes a user chat (returns the underlying delete result)', async () => {
      const del = jest.fn().mockResolvedValue(true);
      const getChatById = jest.fn().mockResolvedValue({ delete: del });
      await expect(readyAdapter({ getChatById }).deleteChat(USER)).resolves.toBe(true);
      expect(del).toHaveBeenCalled();
    });
  });

  describe('group picture', () => {
    const groupChat = (over: Record<string, unknown> = {}) => ({
      getChatById: jest.fn().mockResolvedValue({ isGroup: true, ...over }),
    });

    // The picture is sent in the page, addressed to the group (the own account's picture is setProfilePicture). What the
    // page answers is covered in wwebjs-group-write-status.spec.ts.
    it('sends the picture to the group in the page, and touches neither library setter', async () => {
      const setPicture = jest.fn();
      const setProfilePicture = jest.fn();
      const evaluate = jest.fn().mockResolvedValue({ status: 200 });
      await readyAdapter({
        ...groupChat({ setPicture }),
        setProfilePicture,
        pupPage: { evaluate },
      }).setGroupPicture('120363000000000077@g.us', { mimetype: 'image/png', data: 'QUJD' });
      expect(evaluate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ kind: 'picture', chatId: '120363000000000077@g.us' }),
      );
      expect(setPicture).not.toHaveBeenCalled();
      expect(setProfilePicture).not.toHaveBeenCalled();
    });

    it('treats a refusal status as a refusal (admin rights required)', async () => {
      const evaluate = jest.fn().mockResolvedValue({ status: 403 });
      await expect(
        readyAdapter({ ...groupChat(), pupPage: { evaluate } }).setGroupPicture('120363000000000077@g.us', {
          mimetype: 'image/png',
          data: 'QUJD',
        }),
      ).rejects.toBeInstanceOf(EngineRefusedError);
    });

    // The request goes out in the page and WhatsApp's status decides: wwebjs-group-picture-delete.spec.ts.
    it('deletes with a request of its own and maps a refusal status to a refusal', async () => {
      const deletePicture = jest.fn();
      const accepted = jest.fn().mockResolvedValue(200);
      await readyAdapter({ ...groupChat({ deletePicture }), pupPage: { evaluate: accepted } }).deleteGroupPicture(
        '120363000000000077@g.us',
      );
      expect(accepted).toHaveBeenCalledWith(expect.any(Function), '120363000000000077@g.us');
      // GroupChat.deletePicture answers nothing for a picture the page never loaded, so it is not asked.
      expect(deletePicture).not.toHaveBeenCalled();

      const refused = jest.fn().mockResolvedValue(403);
      await expect(
        readyAdapter({ ...groupChat({}), pupPage: { evaluate: refused } }).deleteGroupPicture(
          '120363000000000077@g.us',
        ),
      ).rejects.toBeInstanceOf(EngineRefusedError);
    });
  });

  describe('addressbook contacts', () => {
    it('passes a bare PHONE NUMBER, not the JID — wwjs addresses the entry by number', async () => {
      const saveOrEditAddressbookContact = jest.fn().mockResolvedValue(undefined);
      await readyAdapter({ saveOrEditAddressbookContact }).upsertContact('628123@c.us', 'Ada', 'Lovelace');
      expect(saveOrEditAddressbookContact).toHaveBeenCalledWith('628123', 'Ada', 'Lovelace');
    });

    it("sends an empty last name rather than undefined, which would stringify to 'undefined'", async () => {
      const saveOrEditAddressbookContact = jest.fn().mockResolvedValue(undefined);
      await readyAdapter({ saveOrEditAddressbookContact }).upsertContact('628123@c.us', 'Ada');
      expect(saveOrEditAddressbookContact).toHaveBeenCalledWith('628123', 'Ada', '');
    });

    it('deletes by phone number too', async () => {
      const deleteAddressbookContact = jest.fn().mockResolvedValue(undefined);
      await readyAdapter({ deleteAddressbookContact }).deleteContact('628123@c.us');
      expect(deleteAddressbookContact).toHaveBeenCalledWith('628123');
    });
  });

  describe('group invite code', () => {
    // The page has no job to read the invite code with, so the library's own call answers.
    const groupChat = (over: Record<string, unknown> = {}) => ({
      getChatById: jest.fn().mockResolvedValue({ isGroup: true, ...over }),
      pupPage: { evaluate: jest.fn().mockResolvedValue('missing') },
    });

    it('returns the code when WA Web supplies one', async () => {
      const getInviteCode = jest.fn().mockResolvedValue('ABC123');
      await expect(
        readyAdapter(groupChat({ getInviteCode })).getGroupInviteCode('120363000000000077@g.us'),
      ).resolves.toBe('ABC123');
    });

    // WA Web yields no code when the account is not an admin of the group. String(undefined)
    // turned that into the literal 'undefined', which the controller rendered as the link
    // "https://chat.whatsapp.com/undefined" and returned with a 200.
    it('getGroupInviteCode treats a missing code as a refusal, not the string "undefined"', async () => {
      const getInviteCode = jest.fn().mockResolvedValue(undefined);
      await expect(
        readyAdapter(groupChat({ getInviteCode })).getGroupInviteCode('120363000000000077@g.us'),
      ).rejects.toBeInstanceOf(EngineRefusedError);
    });

    describe('revokeGroupInviteCode', () => {
      const globals = globalThis as unknown as { window?: unknown };
      afterEach(() => delete globals.window);

      // Runs the in-page function in Node against a stubbed WA Web module registry, the way the page would.
      const revokeWith = (resetGroupInviteCode: jest.Mock): Promise<string> => {
        globals.window = {
          require: (m: string) =>
            m === 'WAWebWidFactory' ? { createWid: (id: string) => ({ id }) } : { resetGroupInviteCode },
        };
        const evaluate = jest.fn(<T, A>(fn: (arg: A) => Promise<T>, arg: A) => fn(arg));
        // What upstream's GroupChat.revokeInvite hands back for a refusal: the page error, its name lost.
        const revokeInvite = jest.fn().mockRejectedValue(new Error('Evaluation failed: ServerStatusCodeError'));
        return readyAdapter({ ...groupChat({ revokeInvite }), pupPage: { evaluate } }).revokeGroupInviteCode(
          '120363000000000077@g.us',
        );
      };

      it('returns the new code', async () => {
        await expect(revokeWith(jest.fn().mockResolvedValue({ code: 'NEW123' }))).resolves.toBe('NEW123');
      });

      // A non-admin revoke is refused by WA Web with ServerStatusCodeError, which used to reach the
      // caller as a raw 500 while the route declares 403.
      it('answers a non-admin refusal with EngineRefusedError (403)', async () => {
        const refusal = Object.assign(new Error('403'), { name: 'ServerStatusCodeError' });
        await expect(revokeWith(jest.fn().mockRejectedValue(refusal))).rejects.toBeInstanceOf(EngineRefusedError);
      });

      it('treats a missing code as a refusal, not the string "undefined"', async () => {
        await expect(revokeWith(jest.fn().mockResolvedValue(undefined))).rejects.toBeInstanceOf(EngineRefusedError);
      });

      it('keeps any other page failure unchanged', async () => {
        const failure = new TypeError('resetGroupInviteCode is not a function');
        await expect(revokeWith(jest.fn().mockRejectedValue(failure))).rejects.toBe(failure);
      });
    });
  });

  describe('setGroupMemberAddMode', () => {
    // The write is sent in the page, as the property WhatsApp names it: 0 for admins only, 1 for every member. What the
    // page answers is covered in wwebjs-group-write-status.spec.ts.
    const onPage = (evaluate: jest.Mock) => ({
      getChatById: jest.fn().mockResolvedValue({ isGroup: true }),
      pupPage: { evaluate },
    });

    it.each([
      ['admins', 0],
      ['all', 1],
    ] as const)("maps '%s' to the member_add_mode value %i", async (mode, value) => {
      const evaluate = jest.fn().mockResolvedValue({ status: 200 });
      await readyAdapter(onPage(evaluate)).setGroupMemberAddMode('120363000000000077@g.us', mode);
      expect(evaluate).toHaveBeenCalledWith(expect.any(Function), {
        kind: 'property',
        chatId: '120363000000000077@g.us',
        property: 'member_add_mode',
        value,
      });
    });

    it('treats a refusal status as a refusal (admin rights required), not a silent no-op', async () => {
      const evaluate = jest.fn().mockResolvedValue({ status: 403 });
      await expect(
        readyAdapter(onPage(evaluate)).setGroupMemberAddMode('120363000000000077@g.us', 'admins'),
      ).rejects.toBeInstanceOf(EngineRefusedError);
    });
  });

  describe('clearChatMessages', () => {
    it('clears via Chat.clearMessages and returns its result', async () => {
      const clearMessages = jest.fn().mockResolvedValue(true);
      const getChatById = jest.fn().mockResolvedValue({ clearMessages });
      await expect(readyAdapter({ getChatById }).clearChatMessages(USER)).resolves.toBe(true);
      expect(clearMessages).toHaveBeenCalled();
    });

    it('returns false for an unknown chat (getChatById resolves undefined) instead of a TypeError', async () => {
      const getChatById = jest.fn().mockResolvedValue(undefined);
      await expect(readyAdapter({ getChatById }).clearChatMessages(USER)).resolves.toBe(false);
    });

    it('reports false instead of throwing when the engine call fails', async () => {
      const getChatById = jest.fn().mockRejectedValue(new Error('Evaluation failed'));
      await expect(readyAdapter({ getChatById }).clearChatMessages(USER)).resolves.toBe(false);
    });
  });

  describe('archiveChat', () => {
    // The page finds the chat as asked.
    const pupPage = { evaluate: jest.fn().mockResolvedValue(true) };

    it('archives via Client.archiveChat, not Chat.archive (which resolves void)', async () => {
      const archiveChat = jest.fn().mockResolvedValue(true);
      const unarchiveChat = jest.fn().mockResolvedValue(false);
      await expect(readyAdapter({ archiveChat, unarchiveChat, pupPage }).archiveChat(USER, true)).resolves.toBe(true);
      expect(archiveChat).toHaveBeenCalledWith(USER);
      expect(unarchiveChat).not.toHaveBeenCalled();
    });

    it("reports a successful UNARCHIVE as true, ignoring the library's new-state return value", async () => {
      // Client.unarchiveChat resolves the chat's new archive state — hard-coded FALSE
      // (in Client.unarchiveChat) — not a success flag. Passing it through reported every successful
      // unarchive as success:false, which this API documents as "the engine declined to act".
      const archiveChat = jest.fn().mockResolvedValue(true);
      const unarchiveChat = jest.fn().mockResolvedValue(false);
      await expect(readyAdapter({ archiveChat, unarchiveChat, pupPage }).archiveChat(USER, false)).resolves.toBe(true);
      expect(unarchiveChat).toHaveBeenCalledWith(USER);
      expect(archiveChat).not.toHaveBeenCalled();
    });

    it('reports false only when the engine actually threw', async () => {
      const unarchiveChat = jest.fn().mockRejectedValue(new Error('Evaluation failed'));
      await expect(readyAdapter({ unarchiveChat }).archiveChat(USER, false)).resolves.toBe(false);
    });

    it('reports false instead of throwing when the engine call fails', async () => {
      const archiveChat = jest.fn().mockRejectedValue(new Error('Evaluation failed'));
      await expect(readyAdapter({ archiveChat }).archiveChat(USER, true)).resolves.toBe(false);
    });
  });

  describe('getChatLabels', () => {
    it('returns [] on a newsletter JID instead of throwing (was an unguarded HTTP 500)', async () => {
      const getChatById = jest.fn();
      await expect(readyAdapter({ getChatById }).getChatLabels(NEWSLETTER)).resolves.toEqual([]);
      expect(getChatById).not.toHaveBeenCalled();
    });

    it('maps labels through for a user JID', async () => {
      const getLabels = jest.fn().mockResolvedValue([{ id: 1, name: 'VIP', hexColor: '#fff' }]);
      const getChatById = jest.fn().mockResolvedValue({ getLabels });
      await expect(readyAdapter({ getChatById }).getChatLabels(USER)).resolves.toEqual([
        { id: '1', name: 'VIP', hexColor: '#fff' },
      ]);
    });
  });

  describe('media sends (sendImageMessage/sendVideo/sendAudio/sendDocument/sendSticker)', () => {
    // whatsapp-web.js crashes building a channel media message: `msg.avParams is not a function`
    // (upstream wwebjs#201823). image/video/audio/document funnel through sendMediaMessage; sticker
    // has its own path but hits the same channel crash. Guarding both fail-fasts as a typed 501
    // instead of surfacing the raw TypeError as a 500 (#673).
    it('rejects sendImageMessage on a newsletter JID with ChannelMediaNotSupportedError (→ 501)', async () => {
      const sendMessage = jest.fn();
      const err = await readyAdapter({ sendMessage })
        .sendImageMessage(NEWSLETTER, { mimetype: 'image/jpeg', data: Buffer.from([1]).toString('base64') })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ChannelMediaNotSupportedError);
      // Pin the user-facing contract: this must surface as 501, not regress to a 500 (the raw
      // upstream crash) or drift if the base class ever changes.
      expect((err as ChannelMediaNotSupportedError).getStatus()).toBe(501);
      expect(sendMessage).not.toHaveBeenCalled();
    });

    it('rejects sendStickerMessage on a newsletter JID too (parity — sticker has its own path but same crash)', async () => {
      const sendMessage = jest.fn();
      const err = await readyAdapter({ sendMessage })
        .sendStickerMessage(NEWSLETTER, { mimetype: 'image/webp', data: Buffer.from([1]).toString('base64') })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ChannelMediaNotSupportedError);
      expect((err as ChannelMediaNotSupportedError).getStatus()).toBe(501);
      expect(sendMessage).not.toHaveBeenCalled();
    });

    it('still sends media on a user JID', async () => {
      const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1 });
      await expect(
        readyAdapter({ sendMessage }).sendImageMessage(USER, {
          mimetype: 'image/jpeg',
          data: Buffer.from([1]).toString('base64'),
        }),
      ).resolves.toMatchObject({ id: 'M1' });
      expect(sendMessage).toHaveBeenCalledWith(USER, expect.anything(), expect.anything());
    });
  });
});

describe('WhatsAppWebJsAdapter chat labels (Business-only)', () => {
  const readyAdapter = (evaluate: jest.Mock): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = { pupPage: { evaluate } };
    return adapter;
  };

  it('rethrows a failure of the page unchanged (does not mask it as 422)', async () => {
    const evaluate = jest.fn().mockRejectedValue(new Error('puppeteer detached'));
    await expect(readyAdapter(evaluate).addLabelToChat('628111@c.us', 'B')).rejects.toThrow('puppeteer detached');
  });

  it('rejects with 422 for a channel JID and never touches the client', async () => {
    const evaluate = jest.fn();
    await expect(readyAdapter(evaluate).addLabelToChat('120363401234567890@newsletter', 'B')).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(evaluate).not.toHaveBeenCalled();
  });
});

describe('WhatsAppWebJsAdapter.forceDestroy (recover a wedged session, #351)', () => {
  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: 'sess-1', sessionDataPath: './data/sessions', puppeteer: {} });
  const setClient = (adapter: WhatsAppWebJsAdapter, client: unknown): void => {
    (adapter as unknown as { client: unknown }).client = client;
  };
  const getClient = (adapter: WhatsAppWebJsAdapter): unknown => (adapter as unknown as { client: unknown }).client;

  it('SIGKILLs only its own browser process, then best-effort destroys the client', async () => {
    const kill = jest.fn();
    const destroy = jest.fn().mockResolvedValue(undefined);
    const adapter = newAdapter();
    setClient(adapter, { pupBrowser: { process: () => ({ kill }) }, destroy });

    await adapter.forceDestroy();

    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(getClient(adapter)).toBeNull();
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('still completes when the process handle is gone and destroy() rejects (best-effort)', async () => {
    const adapter = newAdapter();
    setClient(adapter, {
      pupBrowser: { process: () => null },
      destroy: jest.fn().mockRejectedValue(new Error('wedged')),
    });

    await expect(adapter.forceDestroy()).resolves.toBeUndefined();
    expect(getClient(adapter)).toBeNull();
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('records teardown intent even when startup has not assigned a client yet', async () => {
    const adapter = newAdapter();
    await expect(adapter.forceDestroy()).resolves.toBeUndefined();
    expect((adapter as unknown as { tearingDown: boolean }).tearingDown).toBe(true);
  });
});

// Credential teardown is the only operation that removes this session's on-disk WhatsApp credentials
// (the LocalAuth profile dir). Two code paths reach it: the adapter's own logout() (client.logout()
// chains authStrategy.logout() → fs.rm) and a WhatsApp-initiated unlink (the lib emits
// disconnected:LOGOUT, THEN awaits authStrategy.logout() → fs.rm). Both must surface the destructive
// promise to the lifecycle via onCredentialTeardownStarted SYNCHRONOUSLY, before the awaited settle,
// so a concurrent start()/delete()/reconnect for the same session NAME sees the in-flight rm and waits
// for it instead of re-creating/purging credentials the rm is about to delete.
describe('WhatsAppWebJsAdapter credential-teardown observation', () => {
  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: 'sess-1', sessionDataPath: './data/sessions', puppeteer: {} });
  type FakeClient = EventEmitter & {
    info?: { wid?: { user?: string }; pushname?: string };
    getState: jest.Mock;
    pupPage: { evaluate: jest.Mock };
    destroy?: jest.Mock;
    logout?: jest.Mock;
  };

  // Mirrors the ready-reconciliation helper but wires the credential-teardown callback too.
  const attach = (
    adapter: WhatsAppWebJsAdapter,
    overrides: Partial<FakeClient> = {},
  ): { client: FakeClient; onCredentialTeardownStarted: jest.Mock } => {
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
      ...overrides,
    }) as FakeClient;
    const onCredentialTeardownStarted = jest.fn();
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = { onCredentialTeardownStarted };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    return { client, onCredentialTeardownStarted };
  };

  // clearLocalAuth() really removes `<sessionDataPath>/session-<sessionId>`, and these tests assert
  // the registration contract rather than the removal itself. Stub the rm: unmocked, a developer whose
  // machine happens to hold a session named 'sess-1' would have its WhatsApp credentials deleted just
  // by running the suite — and force:true makes that silent.
  let rmSpy: jest.SpyInstance;

  beforeEach(() => {
    rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
  });

  afterEach(() => {
    rmSpy.mockRestore();
    jest.useRealTimers();
  });

  // A caller-initiated logout is tracked from OUTSIDE the adapter: SessionService hands the session
  // name to teardownEngineSafely, which registers the whole engine.logout() promise — a superset of
  // the in-page unlink and the profile rm that follows it — and that is the single owner for both
  // engines (the Baileys adapter reports nothing here either). Registering again from inside would
  // add a second, narrower promise for the same removal.
  it('logout() does not register a credential teardown — the lifecycle already tracks this call', async () => {
    const adapter = newAdapter();
    const { onCredentialTeardownStarted } = attach(adapter, {
      logout: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn().mockResolvedValue(undefined),
    });

    await expect(adapter.logout()).resolves.toBeUndefined();

    expect(onCredentialTeardownStarted).not.toHaveBeenCalled();
  });

  // …and the stand-in the 'disconnected' handler adds for a WhatsApp-initiated logout must not fire
  // for this one either, or the same removal would be registered twice from two directions.
  it('logout() suppresses the disconnected-LOGOUT stand-in for its own unlink', async () => {
    const adapter = newAdapter();
    const { client, onCredentialTeardownStarted } = attach(adapter, {
      // client.logout() triggers the in-page logout, which surfaces as disconnected:LOGOUT while the
      // adapter is still awaiting it.
      logout: jest.fn().mockImplementation(() => {
        client.emit('disconnected', 'LOGOUT');
        return Promise.resolve();
      }),
      destroy: jest.fn().mockResolvedValue(undefined),
    });

    await adapter.logout();

    expect(onCredentialTeardownStarted).not.toHaveBeenCalled();
  });

  it('a WhatsApp-originated disconnected:LOGOUT registers the credential-teardown promise synchronously before the event loop can run', async () => {
    // The lib emits disconnected:LOGOUT BEFORE it awaits authStrategy.logout() (the fs.rm). The adapter
    // must register the destructive cleanup synchronously within the event handler so a start()/reconnect
    // that races on the next tick observes the in-flight rm.
    const adapter = newAdapter();
    const { client, onCredentialTeardownStarted } = attach(adapter);

    client.emit('disconnected', 'LOGOUT');

    // Synchronous: the callback was handed a promise before any await settled.
    expect(onCredentialTeardownStarted).toHaveBeenCalledTimes(1);
    const [tracked] = onCredentialTeardownStarted.mock.calls[0] as [Promise<void>];
    expect(tracked).toBeInstanceOf(Promise);
    // The fence survives until the tracked rm settles (here it resolves).
    await expect(tracked).resolves.toBeUndefined();
  });

  it('does not register a credential teardown for a non-LOGOUT disconnect (a transient drop, not credential removal)', () => {
    const adapter = newAdapter();
    const { client, onCredentialTeardownStarted } = attach(adapter);

    client.emit('disconnected', 'NAVIGATION');

    expect(onCredentialTeardownStarted).not.toHaveBeenCalled();
  });

  it('does not register a second credential teardown when THIS adapter started the logout', () => {
    // client.logout() during adapter.logout() also fires disconnected:LOGOUT. That path already
    // registered the real client.logout() promise, which covers the same rm, so the handler must not
    // add a redundant stand-in. Keyed on logoutInitiated — NOT on tearingDown, which every teardown
    // path sets (see the next test).
    const adapter = newAdapter();
    const { client, onCredentialTeardownStarted } = attach(adapter);
    (adapter as unknown as { logoutInitiated: boolean }).logoutInitiated = true;
    (adapter as unknown as { tearingDown: boolean }).tearingDown = true;

    client.emit('disconnected', 'LOGOUT');

    expect(onCredentialTeardownStarted).not.toHaveBeenCalled();
  });

  // The regression this pair guards: whatsapp-web.js runs authStrategy.logout() → fs.rm(userDataDir)
  // whatever our listener does. If a stop()/destroy() has already latched the finished flags, an
  // early return would hide that in-flight rm from the name fence, and a later start() under the same
  // session name could have its freshly written profile deleted by it.
  it('registers the credential teardown for a WhatsApp LOGOUT that lands after a stop/destroy set tearingDown', () => {
    const adapter = newAdapter();
    const { client, onCredentialTeardownStarted } = attach(adapter);
    // disconnect()/destroy()/forceDestroy() all set this WITHOUT owning a credential teardown.
    (adapter as unknown as { tearingDown: boolean }).tearingDown = true;

    client.emit('disconnected', 'LOGOUT');

    expect(onCredentialTeardownStarted).toHaveBeenCalledTimes(1);
    const [tracked] = onCredentialTeardownStarted.mock.calls[0] as [Promise<void>];
    expect(tracked).toBeInstanceOf(Promise);
    // The registered promise is the profile removal itself, not an unrelated resolved promise — and
    // asserting on the spy also proves the stub above is the fs call being made, not the real one.
    expect(rmSpy).toHaveBeenCalledWith(expect.stringContaining('session-sess-1'), {
      recursive: true,
      force: true,
      maxRetries: 4,
    });
  });

  it('registers the credential teardown for a WhatsApp LOGOUT that lands after a disconnect was already reported', () => {
    const adapter = newAdapter();
    const { client, onCredentialTeardownStarted } = attach(adapter);
    // setStatus(DISCONNECTED) latches this on the first drop; a LOGOUT arriving afterwards still
    // means the library is deleting the profile.
    (adapter as unknown as { disconnectReported: boolean }).disconnectReported = true;

    client.emit('disconnected', 'LOGOUT');

    expect(onCredentialTeardownStarted).toHaveBeenCalledTimes(1);
  });

  // #1072: whatsapp-web.js emits 'disconnected' from a `.on('framenavigated')` listener with no guard
  // of its own — it resets `lastLoggedOut` only after three awaits and never filters on the main frame
  // — so one unlink can raise the event more than once. The registration above is keyed on
  // `logoutInitiated`, which stays false throughout a WhatsApp-initiated unlink, and it sits ABOVE the
  // duplicate-event latch on purpose (#994), so every repeat used to start another rm of the same
  // profile. The reporter's log is that signature exactly: two deletion lines, one disconnect, one
  // reconnect — with the two rms racing each other and a still-open Chromium.
  it('removes the credentials once for a repeated WhatsApp LOGOUT (one unlink can raise the event twice)', () => {
    const adapter = newAdapter();
    const { client, onCredentialTeardownStarted } = attach(adapter);

    client.emit('disconnected', 'LOGOUT');
    client.emit('disconnected', 'LOGOUT');

    // One unlink, one removal — and one fence for the lifecycle to await.
    expect(onCredentialTeardownStarted).toHaveBeenCalledTimes(1);
    expect(rmSpy).toHaveBeenCalledTimes(1);
  });

  // The latch is one-shot per adapter, not a coalescing window: it must hold even when the repeat
  // arrives after the rest of the handler has latched, which is the ordering the reporter hit.
  it('holds the once-only removal when the repeat lands after the disconnect was reported', () => {
    const adapter = newAdapter();
    const { client, onCredentialTeardownStarted } = attach(adapter);

    client.emit('disconnected', 'LOGOUT');
    (adapter as unknown as { disconnectReported: boolean }).disconnectReported = true;
    client.emit('disconnected', 'LOGOUT');

    expect(onCredentialTeardownStarted).toHaveBeenCalledTimes(1);
    expect(rmSpy).toHaveBeenCalledTimes(1);
  });

  // #1072: the reporter's second cycle logged ENOTEMPTY on the leveldb dir. On a WhatsApp-initiated
  // unlink whatsapp-web.js does NOT close the browser first (Client.js emits from `framenavigated`;
  // only the explicit Client.logout() closes it), so Chromium is still rotating IndexedDB files while
  // the removal walks the tree. LocalAuth's own rm survives that with `rmMaxRetries ?? 4`; ours passed
  // no budget at all, leaving Node's default of 0 — which is why the error surfaced on ours and not
  // the library's.
  it('gives the removal the retry budget LocalAuth uses, so a live Chromium cannot fail it', async () => {
    const adapter = newAdapter();

    await (adapter as unknown as { clearLocalAuth: () => Promise<void> }).clearLocalAuth.call(adapter);

    expect(rmSpy).toHaveBeenCalledWith(expect.stringContaining('session-sess-1'), {
      recursive: true,
      force: true,
      maxRetries: 4,
    });
  });

  it('still reports nothing else for a latched LOGOUT — no status change and no onDisconnected', () => {
    // Registering the rm must NOT resurrect the rest of the handler: a finished adapter still must
    // not drive a status transition or schedule a reconnect for its replacement.
    const adapter = newAdapter();
    const client = Object.assign(new EventEmitter(), {
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    }) as FakeClient;
    const onCredentialTeardownStarted = jest.fn();
    const onDisconnected = jest.fn();
    const onStateChanged = jest.fn();
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = {
      onCredentialTeardownStarted,
      onDisconnected,
      onStateChanged,
    };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    (adapter as unknown as { tearingDown: boolean }).tearingDown = true;

    client.emit('disconnected', 'LOGOUT');

    expect(onCredentialTeardownStarted).toHaveBeenCalledTimes(1);
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(onStateChanged).not.toHaveBeenCalled();
  });
});

describe('WhatsAppWebJsAdapter ready reconciliation (#251/#273)', () => {
  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: 'sess-1', sessionDataPath: './data/sessions', puppeteer: {} });
  type FakeClient = EventEmitter & {
    info?: { wid?: { user?: string }; pushname?: string };
    getState: jest.Mock;
    pupPage: { evaluate: jest.Mock; reload?: jest.Mock };
    eventsAttached?: boolean;
    destroy?: jest.Mock;
    logout?: jest.Mock;
    pupBrowser?: { process?: jest.Mock };
  };
  const attachFakeClient = (
    adapter: WhatsAppWebJsAdapter,
    overrides: Partial<FakeClient> = {},
  ): { client: FakeClient; onReady: jest.Mock; onStateChanged: jest.Mock } => {
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: {
        evaluate: jest.fn().mockResolvedValue(true),
      },
      ...overrides,
    }) as FakeClient;
    const onReady = jest.fn();
    const onStateChanged = jest.fn();

    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = { onReady, onStateChanged };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    return { client, onReady, onStateChanged };
  };
  // The readiness deadline clears credentials only for a pairing this engine showed a QR for.
  const markFreshPairing = (adapter: WhatsAppWebJsAdapter): void => {
    (adapter as unknown as { lifecycle: { qrShown: boolean } }).lifecycle.qrShown = true;
  };
  const deferredVoid = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve = (): void => undefined;
    const promise = new Promise<void>(res => {
      resolve = res;
    });
    return { promise, resolve };
  };
  const expectNoReadyDuringTeardown = async (
    configureClient: (client: FakeClient, teardownWait: Promise<void>) => void,
    startTeardown: (adapter: WhatsAppWebJsAdapter) => Promise<void>,
  ): Promise<void> => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const teardownWait = deferredVoid();
    const { client, onReady, onStateChanged } = attachFakeClient(adapter);
    configureClient(client, teardownWait.promise);

    client.emit('authenticated');
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);
    expect(jest.getTimerCount()).toBe(1);

    const teardown = startTeardown(adapter);

    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(onStateChanged).toHaveBeenLastCalledWith(EngineStatus.DISCONNECTED);
    expect(jest.getTimerCount()).toBe(0);

    client.emit('ready');
    await jest.advanceTimersByTimeAsync(2100);

    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(onReady).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);

    teardownWait.resolve();
    await teardown;

    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(onReady).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  };

  afterEach(() => {
    jest.useRealTimers();
  });

  it('marks the adapter ready when authenticated runtime is connected but the ready event is missed', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const { client, onReady } = attachFakeClient(adapter);

    client.emit('authenticated');
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);

    await jest.advanceTimersByTimeAsync(2100);

    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    expect(onReady).toHaveBeenCalledWith('628123', 'Tester');
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  // WhatsApp Web navigates while the session authenticates (a reload at startup, or OpenWA's own reload of a page whose
  // event bridge never attached). The navigation stamps the reload window, and the library's `ready` closes it. A
  // `ready` that is missed leaves the promotion to this reconciliation, and the session would then read ready while
  // every call answered the reload 409 for up to a minute, though the probe had just found the helpers in the page.
  describe('a navigation before the session is ready', () => {
    const IDENT = 'https://web.whatsapp.com/';
    const withNavigatingPage = (adapter: WhatsAppWebJsAdapter, overrides: Partial<FakeClient> = {}) => {
      const pupPage = Object.assign(new EventEmitter(), { evaluate: jest.fn().mockResolvedValue(true) });
      const attached = attachFakeClient(adapter, { pupPage, pupBrowser: new EventEmitter() } as Partial<FakeClient>);
      Object.assign(attached.client, overrides);
      (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.attachPuppeteerLifecycleListeners();
      return { ...attached, pupPage };
    };
    const navigate = (pupPage: EventEmitter): void => void pupPage.emit('framenavigated', { url: () => IDENT });

    it('is not a reload window once the reconciliation finds the helpers in the page and promotes the session', async () => {
      jest.useFakeTimers();
      const adapter = newAdapter();
      const { client, pupPage } = withNavigatingPage(adapter);

      client.emit('authenticated');
      navigate(pupPage);
      await jest.advanceTimersByTimeAsync(2100);

      expect(adapter.getStatus()).toBe(EngineStatus.READY);
      expect((adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.isInNavigationReinjectWindow()).toBe(
        false,
      );
      // The guard every call of the engine begins with.
      expect(() => (adapter as unknown as { ensureReady(): void }).ensureReady()).not.toThrow();
    });

    it('stays a reload window when another navigation lands while the probe is out', async () => {
      jest.useFakeTimers();
      const adapter = newAdapter();
      let answer!: (found: boolean) => void;
      const { client, pupPage } = withNavigatingPage(adapter);
      pupPage.evaluate.mockReturnValueOnce(
        new Promise<boolean>(resolve => {
          answer = resolve;
        }),
      );

      client.emit('authenticated');
      navigate(pupPage);
      await jest.advanceTimersByTimeAsync(2100);
      // The probe read the helpers from the document it asked, which a newer navigation has since replaced.
      navigate(pupPage);
      answer(true);
      await jest.advanceTimersByTimeAsync(0);

      expect(adapter.getStatus()).toBe(EngineStatus.READY);
      expect((adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.isInNavigationReinjectWindow()).toBe(
        true,
      );
      await expect(adapter.getChats()).rejects.toMatchObject({ response: { code: 'ENGINE_PAGE_RELOADING' } });
    });

    it('is closed by the library ready event as before', () => {
      jest.useFakeTimers();
      const adapter = newAdapter();
      const { client, pupPage } = withNavigatingPage(adapter);

      client.emit('authenticated');
      navigate(pupPage);
      client.emit('ready');

      expect(adapter.getStatus()).toBe(EngineStatus.READY);
      expect((adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.isInNavigationReinjectWindow()).toBe(
        false,
      );
    });
  });

  it('does not promote while the runtime is connected but client info is not populated yet', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const { client, onReady } = attachFakeClient(adapter, { info: undefined });

    client.emit('authenticated');
    await jest.advanceTimersByTimeAsync(2100);

    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);
    expect(onReady).not.toHaveBeenCalled();

    client.emit('auth_failure', 'stop test timer');
    expect(jest.getTimerCount()).toBe(0);
  });

  // The patched whatsapp-web.js client carries `eventsAttached`: false until attachEventListeners
  // resolves. A runtime that reports CONNECTED with the flag still false is exactly the live
  // incident this guards against — sends work, but every inbound event is lost. Promoting such a
  // session to READY masks the loss; the probe must refuse it. An UNPATCHED client (flag
  // undefined) keeps the legacy behaviour — covered by the promotion tests above.
  it('does not promote while the runtime is connected but the event bridge never attached', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const { client, onReady } = attachFakeClient(adapter, {
      eventsAttached: false,
      pupPage: { evaluate: jest.fn().mockResolvedValue(true), reload: jest.fn().mockResolvedValue(undefined) },
    });

    client.emit('authenticated');
    await jest.advanceTimersByTimeAsync(2100);

    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);
    expect(onReady).not.toHaveBeenCalled();

    client.emit('auth_failure', 'stop test timer');
    expect(jest.getTimerCount()).toBe(0);
  });

  // whatsapp-web.js sets `eventsAttached = false` in its constructor (and, with the ready-sync patch, whenever its
  // post-auth callback starts attaching for a page without the helpers) and flips it only after
  // attachEventListeners() resolves. Everything in between — LoadUtils, a poll of
  // up to 30s for window.WWebJS, ClientInfo, InterfaceController — is a legitimately
  // slow attach, not a dead bridge. Reloading inside that window navigates the page out from under the
  // in-flight inject(): the re-inject then dies at getWWebVersion before it re-exposes any of the
  // bridge, and the one-shot guard blocks a retry, so the session is doomed to the deadline (#1081).
  it("does not reload a merely slow attach, so a bridge attaching inside upstream's budget still promotes", async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    // A faithful reload: navigating destroys the in-flight injection, so an attach that was about to
    // complete never does. Stubbing it inert — as the surrounding tests do — hides the whole defect.
    const attach = { destroyed: false };
    const reload = jest.fn().mockImplementation(() => {
      attach.destroyed = true;
      return Promise.resolve(undefined);
    });
    const { client, onReady } = attachFakeClient(adapter, {
      eventsAttached: false,
      pupPage: { evaluate: jest.fn().mockResolvedValue(true), reload },
    });

    client.emit('authenticated');

    // Upstream is still well inside its own attach budget at this point.
    await jest.advanceTimersByTimeAsync(20_000);
    expect(reload).not.toHaveBeenCalled();

    // The attach resolves, comfortably within upstream's 30s WWebJS poll.
    if (!attach.destroyed) client.eventsAttached = true;
    await jest.advanceTimersByTimeAsync(2100);

    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('still reloads a genuinely dead bridge once the grace period has elapsed', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const reload = jest.fn().mockResolvedValue(undefined);
    const { client } = attachFakeClient(adapter, {
      eventsAttached: false,
      pupPage: { evaluate: jest.fn().mockResolvedValue(true), reload },
    });

    client.emit('authenticated');
    await jest.advanceTimersByTimeAsync(READY_RECONCILE_BRIDGE_RELOAD_GRACE_MS + 2100);

    expect(reload).toHaveBeenCalledTimes(1);

    // Upstream's window.WWebJS poll alone is 30s and is only one stage of the attach.
    // The grace has to outlast it, or we go back to aborting healthy attaches; and what remains before
    // the deadline has to outlast it too, or a warranted reload could never finish reinjecting.
    const UPSTREAM_WWEBJS_POLL_MS = 30_000;
    expect(READY_RECONCILE_BRIDGE_RELOAD_GRACE_MS).toBeGreaterThan(UPSTREAM_WWEBJS_POLL_MS);
    expect(READY_RECONCILE_TIMEOUT_MS - READY_RECONCILE_BRIDGE_RELOAD_GRACE_MS).toBeGreaterThan(
      UPSTREAM_WWEBJS_POLL_MS,
    );

    client.emit('auth_failure', 'stop test timer');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('reloads the page once — and only once — to reinject a dead event bridge, then promotes when it heals', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const reload = jest.fn().mockResolvedValue(undefined);
    const { client, onReady } = attachFakeClient(adapter, {
      eventsAttached: false,
      pupPage: { evaluate: jest.fn().mockResolvedValue(true), reload },
    });

    client.emit('authenticated');
    // Past the grace period: an attach still unfinished this late is dead, not slow.
    await jest.advanceTimersByTimeAsync(READY_RECONCILE_BRIDGE_RELOAD_GRACE_MS + 2100 * 3);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);

    // The reload re-ran the injection and the bridge attached: the next probe promotes normally.
    client.eventsAttached = true;
    await jest.advanceTimersByTimeAsync(2100);

    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('a deadline hit while connected-but-bridge-dead fails WITHOUT clearing the credentials', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const { client, onReady, onStateChanged } = attachFakeClient(adapter, {
      eventsAttached: false,
      pupPage: { evaluate: jest.fn().mockResolvedValue(true), reload: jest.fn().mockResolvedValue(undefined) },
    });
    const onError = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onReady, onStateChanged, onError };
    const clearLocalAuth = jest.fn();
    (adapter as unknown as { clearLocalAuth: unknown }).clearLocalAuth = clearLocalAuth;

    client.emit('authenticated');
    await jest.advanceTimersByTimeAsync(91_000);

    // The link itself is healthy — wiping the only copy of the credentials would trade a
    // restart-fixable fault for a forced re-pair. FAILED with the reason, auth left alone.
    expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
    expect(clearLocalAuth).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('event bridge'));
    expect(onReady).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  // The reload only follows a probe that saw CONNECTED, but the page it reboots reports OPENING
  // while its socket comes back. That reading is caused by the reload, not by broken credentials.
  it('keeps the credentials when the page the bridge reload rebooted is not yet connected at the deadline', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const getState = jest.fn().mockResolvedValue(WAState.CONNECTED);
    const reload = jest.fn().mockImplementation(() => {
      getState.mockResolvedValue(WAState.OPENING);
      return Promise.resolve(undefined);
    });
    const { client, onReady, onStateChanged } = attachFakeClient(adapter, {
      eventsAttached: false,
      getState,
      pupPage: { evaluate: jest.fn().mockResolvedValue(true), reload },
    });
    const onError = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onReady, onStateChanged, onError };
    // The deadline's non-bridge branch: it deletes the LocalAuth profile and forces a re-pair.
    const recoverFromStuckAuth = jest.fn().mockResolvedValue(undefined);
    (adapter as unknown as { recoverFromStuckAuth: unknown }).recoverFromStuckAuth = recoverFromStuckAuth;

    client.emit('authenticated');
    await jest.advanceTimersByTimeAsync(91_000);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(recoverFromStuckAuth).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('event bridge'));
  });

  it('ignores a premature ready emitted before the bridge attached, then promotes on the real one', () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const { client, onReady } = attachFakeClient(adapter, {
      eventsAttached: false,
      pupPage: { evaluate: jest.fn().mockResolvedValue(true), reload: jest.fn().mockResolvedValue(undefined) },
    });

    client.emit('authenticated');
    // The bare re-emit that races ahead of attachEventListeners (observed live): must not promote.
    client.emit('ready');
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);
    expect(onReady).not.toHaveBeenCalled();

    // The attach completes and re-emits ready — this one counts.
    client.eventsAttached = true;
    client.emit('ready');
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('drops a late ready from the old client while stuck-auth recovery has nulled it', async () => {
    jest.useFakeTimers();
    const rm = deferredVoid();
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockReturnValue(rm.promise);

    const adapter = newAdapter();
    const { client, onReady } = attachFakeClient(adapter, { destroy: jest.fn().mockResolvedValue(undefined) });
    client.emit('authenticated');

    const recover = (adapter as unknown as { recoverFromStuckAuth: () => Promise<void> }).recoverFromStuckAuth.bind(
      adapter,
    );
    const recovery = recover();
    // The client is nulled and the profile rm is still pending: the old page flushes its READY.
    expect(() => client.emit('ready')).not.toThrow();
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);
    expect(onReady).not.toHaveBeenCalled();

    rm.resolve();
    await recovery;
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(() => client.emit('ready')).not.toThrow();
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(onReady).not.toHaveBeenCalled();
    rmSpy.mockRestore();
  });

  it('drops a late ready from a client that was torn down', async () => {
    const adapter = newAdapter();
    const { client, onReady } = attachFakeClient(adapter, { destroy: jest.fn().mockResolvedValue(undefined) });
    client.emit('authenticated');

    await adapter.destroy();

    expect(() => client.emit('ready')).not.toThrow();
    expect(adapter.getStatus()).not.toBe(EngineStatus.READY);
    expect(onReady).not.toHaveBeenCalled();
  });

  it('deduplicates the genuine ready event after reconciliation promotes the adapter', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const { client, onReady } = attachFakeClient(adapter);

    client.emit('authenticated');
    await jest.advanceTimersByTimeAsync(2100);
    client.emit('ready');

    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it.each([['disconnected', EngineStatus.DISCONNECTED] as const, ['auth_failure', EngineStatus.FAILED] as const])(
    'does not promote if %s fires during an in-flight probe tick',
    async (event, expectedStatus) => {
      jest.useFakeTimers();

      const adapter = newAdapter();
      const { client, onReady } = attachFakeClient(adapter);
      client.pupPage.evaluate.mockImplementation(() => {
        client.emit(event, 'test teardown');
        return Promise.resolve(true);
      });

      client.emit('authenticated');
      await jest.advanceTimersByTimeAsync(2100);

      expect(adapter.getStatus()).toBe(expectedStatus);
      expect(onReady).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('keeps repeated authenticated events to one timer chain and ignores authenticated after ready', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const { client, onReady } = attachFakeClient(adapter);

    client.emit('authenticated');
    expect(jest.getTimerCount()).toBe(1);
    client.emit('authenticated');
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(2100);
    client.emit('authenticated');

    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    // Ready reconciliation is done (0 reconcile timers), but reaching READY arms the onboarding-modal
    // watcher (#982), so one timer remains until it self-terminates or teardown clears it.
    expect(jest.getTimerCount()).toBe(1);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('disables ready reconciliation before disconnect awaits client teardown', async () => {
    await expectNoReadyDuringTeardown(
      (client, teardownWait) => {
        client.destroy = jest.fn().mockReturnValue(teardownWait);
      },
      adapter => adapter.disconnect(),
    );
  });

  it('disables ready reconciliation before logout awaits client teardown', async () => {
    await expectNoReadyDuringTeardown(
      (client, teardownWait) => {
        client.logout = jest.fn().mockReturnValue(teardownWait);
        client.destroy = jest.fn().mockResolvedValue(undefined);
      },
      adapter => adapter.logout(),
    );
  });

  it('logout() rethrows after the destroy fallback so an unconfirmed unlink is observable', async () => {
    // Swallowing the failure would report a successful unlink that never reached WhatsApp —
    // and write a false SESSION_LOGGED_OUT audit row up-stack. The session must still die
    // locally (destroy fallback), but the error must reach the caller.
    const adapter = newAdapter();
    const unlinkError = new Error('evaluate failed');
    const { client } = attachFakeClient(adapter, {
      logout: jest.fn().mockRejectedValue(unlinkError),
      destroy: jest.fn().mockResolvedValue(undefined),
    });

    await expect(adapter.logout()).rejects.toBe(unlinkError);
    expect(client.destroy).toHaveBeenCalledTimes(1); // local teardown still happened
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  // The session layer's "is it started?" check only sees that an engine is registered. An engine can
  // outlive its client — a stuck-auth recovery nulls it and then waits out the reconnect backoff — and
  // resolving here would report a confirmed unlink for a request that never left the process, complete
  // with a SESSION_LOGGED_OUT audit row, while the device stayed listed under Linked Devices.
  it('logout() rejects when there is no live client rather than reporting a phantom unlink', async () => {
    const adapter = newAdapter();
    (adapter as unknown as { client: unknown }).client = null;

    await expect(adapter.logout()).rejects.toThrow(/no live whatsapp web client/i);
  });

  it('disables ready reconciliation before destroy awaits client teardown', async () => {
    await expectNoReadyDuringTeardown(
      (client, teardownWait) => {
        client.destroy = jest.fn().mockReturnValue(teardownWait);
      },
      adapter => adapter.destroy(),
    );
  });

  it('disables ready reconciliation before forceDestroy awaits client teardown', async () => {
    await expectNoReadyDuringTeardown(
      (client, teardownWait) => {
        client.pupBrowser = { process: jest.fn().mockReturnValue({ kill: jest.fn() }) };
        client.destroy = jest.fn().mockReturnValue(teardownWait);
      },
      adapter => adapter.forceDestroy(),
    );
  });

  // A re-fired 'authenticated' (whatsapp-web.js can emit it again on a resume/resync before 'ready')
  // must NOT restart the 90s reconcile window, or a flapping link keeps the probe alive forever.
  it('does not reset the 90s reconcile deadline when authenticated re-fires mid-probe', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    // Runtime never reports the WWebJS global, so the probe never promotes and ticks to the deadline.
    const { client } = attachFakeClient(adapter, { pupPage: { evaluate: jest.fn().mockResolvedValue(false) } });

    client.emit('authenticated');
    await jest.advanceTimersByTimeAsync(80_000);
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);

    client.emit('authenticated'); // re-fire 80s in — must not restart the window
    await jest.advanceTimersByTimeAsync(11_000); // 91s total since the FIRST authenticated

    expect(adapter.getStatus()).toBe(EngineStatus.FAILED); // a restore gives up at the deadline
    expect(jest.getTimerCount()).toBe(0); // gave up at 90s; not reset by the re-fire
  });

  // beginClientTeardown sets DISCONNECTED before the awaited destroy/logout; an 'authenticated' event
  // arriving in that window must not resurrect the adapter to AUTHENTICATING.
  it('ignores an authenticated event fired during teardown (status stays disconnected)', async () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const teardownWait = deferredVoid();
    const { client, onReady } = attachFakeClient(adapter);
    client.destroy = jest.fn().mockReturnValue(teardownWait.promise);

    client.emit('authenticated');
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);

    const teardown = adapter.disconnect();
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(jest.getTimerCount()).toBe(0);

    client.emit('authenticated'); // must NOT revive to AUTHENTICATING / re-arm the probe
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(jest.getTimerCount()).toBe(0);

    teardownWait.resolve();
    await teardown;
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(onReady).not.toHaveBeenCalled();
  });

  // A 'qr' IPC buffered by a wedged page can flush during the awaited client.destroy() (teardown sets
  // tearingDown + DISCONNECTED first), and must not resurrect the adapter to QR_READY / re-emit a stale QR.
  // The guard returns BEFORE the qrcode encode, so spying on qrcode.toDataURL gives a deterministic check
  // (no timing dependence on the real ~ms encode): guarded => never called; unguarded => called (regression).
  it('ignores a qr event fired during teardown (status stays disconnected, no stale QR emitted)', async () => {
    (qrcode.toDataURL as unknown as jest.Mock).mockClear();
    const adapter = newAdapter();
    const teardownWait = deferredVoid();
    const { client } = attachFakeClient(adapter);
    const onQRCode = jest.fn();
    (adapter as unknown as { callbacks: { onQRCode: jest.Mock } }).callbacks.onQRCode = onQRCode;
    client.destroy = jest.fn().mockReturnValue(teardownWait.promise);

    const teardown = adapter.disconnect();
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);

    client.emit('qr', '2@abc'); // buffered QR flushed mid-destroy — must NOT flip to QR_READY
    await Promise.resolve();
    await Promise.resolve();
    expect(qrcode.toDataURL as unknown as jest.Mock).not.toHaveBeenCalled(); // guard short-circuits before the encode
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(onQRCode).not.toHaveBeenCalled();

    teardownWait.resolve();
    await teardown;
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(onQRCode).not.toHaveBeenCalled();
  });

  // Guards against over-suppression: the legitimate first QR still reaches QR_READY + onQRCode. Await the
  // real completion signal (the onQRCode callback) rather than guessing microtask-flush counts.
  it('emits the normal first qr (status becomes qr_ready and onQRCode is called)', async () => {
    (qrcode.toDataURL as unknown as jest.Mock).mockClear();
    const adapter = newAdapter();
    const { client } = attachFakeClient(adapter);
    const qrDone = deferredVoid();
    const onQRCode = jest.fn(() => qrDone.resolve());
    (adapter as unknown as { callbacks: { onQRCode: jest.Mock } }).callbacks.onQRCode = onQRCode;

    client.emit('qr', '2@abc');
    await qrDone.promise;
    expect(adapter.getStatus()).toBe(EngineStatus.QR_READY);
    expect(onQRCode).toHaveBeenCalledTimes(1);
  });

  it.each([EngineStatus.AUTHENTICATING, EngineStatus.READY, EngineStatus.ACTION_REQUIRED])(
    'ignores a QR event while the session is %s',
    async status => {
      jest.useFakeTimers();
      const encode = qrcode.toDataURL as unknown as jest.Mock;
      encode.mockClear();
      const adapter = newAdapter();
      const { client, onStateChanged } = attachFakeClient(adapter);
      const onQRCode = jest.fn();
      (adapter as unknown as { callbacks: { onQRCode: jest.Mock } }).callbacks.onQRCode = onQRCode;
      client.emit('authenticated');
      if (status === EngineStatus.READY) client.emit('ready');
      if (status === EngineStatus.ACTION_REQUIRED) {
        (adapter as unknown as { lifecycle: { setStatus: (status: EngineStatus) => void } }).lifecycle.setStatus(
          status,
        );
      }
      onStateChanged.mockClear();

      client.emit('qr', '2@buffered');
      await Promise.resolve();

      expect(encode).not.toHaveBeenCalled();
      expect(adapter.getStatus()).toBe(status);
      expect(adapter.getQRCode()).toBeNull();
      expect(onQRCode).not.toHaveBeenCalled();
      expect(onStateChanged).not.toHaveBeenCalled();
    },
  );

  it('publishes QR rotations while the session is awaiting linking', async () => {
    (qrcode.toDataURL as unknown as jest.Mock)
      .mockResolvedValueOnce('data:image/png;base64,FIRSTQR')
      .mockResolvedValueOnce('data:image/png;base64,NEXTQR');
    const adapter = newAdapter();
    const { client } = attachFakeClient(adapter);
    const onQRCode = jest.fn();
    (adapter as unknown as { callbacks: { onQRCode: jest.Mock } }).callbacks.onQRCode = onQRCode;

    client.emit('qr', '2@first');
    await Promise.resolve();
    expect(adapter.getQRCode()).toBe('data:image/png;base64,FIRSTQR');
    client.emit('qr', '2@next');
    await Promise.resolve();

    expect(adapter.getStatus()).toBe(EngineStatus.QR_READY);
    expect(adapter.getQRCode()).toBe('data:image/png;base64,NEXTQR');
    expect(onQRCode.mock.calls).toEqual([['data:image/png;base64,FIRSTQR'], ['data:image/png;base64,NEXTQR']]);
  });

  it.each(['failed', 'replaced', 'teardown'])(
    'drops a QR whose encode finishes after the client is %s',
    async state => {
      let finishEncode!: (value: string) => void;
      (qrcode.toDataURL as unknown as jest.Mock).mockReturnValueOnce(
        new Promise<string>(resolve => {
          finishEncode = resolve;
        }),
      );
      const adapter = newAdapter();
      const { client, onStateChanged } = attachFakeClient(adapter);
      const onQRCode = jest.fn();
      (adapter as unknown as { callbacks: { onQRCode: jest.Mock } }).callbacks.onQRCode = onQRCode;
      client.emit('qr', '2@rendering');
      if (state === 'failed') {
        (adapter as unknown as { lifecycle: { setStatus: (status: EngineStatus) => void } }).lifecycle.setStatus(
          EngineStatus.FAILED,
        );
      } else if (state === 'replaced') {
        attachFakeClient(adapter);
        (adapter as unknown as { callbacks: { onQRCode: jest.Mock } }).callbacks.onQRCode = onQRCode;
      } else {
        client.destroy = jest.fn().mockResolvedValue(undefined);
        await adapter.disconnect();
      }
      const status = adapter.getStatus();
      onStateChanged.mockClear();

      finishEncode('data:image/png;base64,LATEQR');
      await Promise.resolve();

      expect(adapter.getStatus()).toBe(status);
      expect(adapter.getQRCode()).toBeNull();
      expect(onQRCode).not.toHaveBeenCalled();
      expect(onStateChanged).not.toHaveBeenCalled();
    },
  );

  it.each([EngineStatus.AUTHENTICATING, EngineStatus.READY, EngineStatus.ACTION_REQUIRED])(
    'drops a QR whose encode finishes after the session becomes %s',
    async status => {
      jest.useFakeTimers();
      let finishEncode!: (value: string) => void;
      (qrcode.toDataURL as unknown as jest.Mock).mockReturnValueOnce(
        new Promise<string>(resolve => {
          finishEncode = resolve;
        }),
      );
      const adapter = newAdapter();
      const { client, onReady, onStateChanged } = attachFakeClient(adapter, { eventsAttached: true });
      const onQRCode = jest.fn();
      (adapter as unknown as { callbacks: { onQRCode: jest.Mock } }).callbacks.onQRCode = onQRCode;

      client.emit('qr', '2@rendering');
      client.emit('authenticated');
      if (status === EngineStatus.READY) client.emit('ready');
      if (status === EngineStatus.ACTION_REQUIRED) {
        (adapter as unknown as { lifecycle: { setStatus: (status: EngineStatus) => void } }).lifecycle.setStatus(
          status,
        );
      }
      expect(adapter.getStatus()).toBe(status);
      onStateChanged.mockClear();
      finishEncode('data:image/png;base64,LATEQR');
      await Promise.resolve();

      expect(adapter.getStatus()).toBe(status);
      expect(adapter.getQRCode()).toBeNull();
      expect(onQRCode).not.toHaveBeenCalled();
      expect(onStateChanged).not.toHaveBeenCalled();
      expect(onReady).toHaveBeenCalledTimes(status === EngineStatus.READY ? 1 : 0);
      if (status === EngineStatus.READY) {
        client.pupPage.evaluate.mockResolvedValue([]);
        await expect(adapter.getChats()).resolves.toEqual([]);
      }
    },
  );

  // The cached QR belongs to the page that produced it. A Chromium crash or tab close while the operator
  // is looking at the QR is the reachable vector: handlePuppeteerDeath fires at QR_READY, the session
  // keeps the engine registered across its reconnect backoff, and GET /qr kept answering 200 with a code
  // whose page is gone instead of the documented 400.
  it('drops the cached QR when the page dies at QR_READY', async () => {
    (qrcode.toDataURL as unknown as jest.Mock).mockClear();
    const adapter = newAdapter();
    const pupPage = Object.assign(new EventEmitter(), { evaluate: jest.fn().mockResolvedValue(true) });
    const { client } = attachFakeClient(adapter, { pupPage: pupPage as unknown as FakeClient['pupPage'] });
    // The death listeners are armed by runInitAttempt, not by setupEventHandlers.
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.attachPuppeteerLifecycleListeners();
    const qrDone = deferredVoid();
    (adapter as unknown as { callbacks: { onQRCode: jest.Mock } }).callbacks.onQRCode = jest.fn(() => qrDone.resolve());

    client.emit('qr', '2@abc');
    await qrDone.promise;
    expect(adapter.getStatus()).toBe(EngineStatus.QR_READY);
    expect(adapter.getQRCode()).not.toBeNull();

    pupPage.emit('close');

    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(adapter.getQRCode()).toBeNull();
  });

  // #982: whatsapp-web.js does NOT destroy the client on LOGOUT — it deletes the auth profile and
  // re-runs inject() on the SAME browser, which re-arms the QR handler. The session lifecycle only
  // tears the engine down after the reconnect backoff (~5s by default, operator-raisable to 300s), so
  // there is a window where the adapter is DISCONNECTED but NOT tearing down. A QR emitted then belongs
  // to a browser about to be killed: scanning it links a phantom device and the real QR arrives seconds
  // later. Same short-circuit-before-encode check as the teardown case above.
  it('ignores a qr event fired after a LOGOUT disconnect (before teardown starts)', async () => {
    (qrcode.toDataURL as unknown as jest.Mock).mockClear();
    const adapter = newAdapter();
    const { client } = attachFakeClient(adapter);
    const onQRCode = jest.fn();
    (adapter as unknown as { callbacks: { onQRCode: jest.Mock } }).callbacks.onQRCode = onQRCode;

    client.emit('disconnected', 'LOGOUT');
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    // The distinguishing property of this window: no teardown has begun, so `tearingDown` is still
    // false and cannot be what suppresses the stale QR.
    expect((adapter as unknown as { tearingDown: boolean }).tearingDown).toBe(false);

    client.emit('qr', '2@stale-after-logout');
    await Promise.resolve();
    await Promise.resolve();

    expect(qrcode.toDataURL as unknown as jest.Mock).not.toHaveBeenCalled(); // guard short-circuits before the encode
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(onQRCode).not.toHaveBeenCalled();
  });

  // A 'qr' whose pre-await guard passes but whose source client disconnects during the
  // qrcode.toDataURL() await must not publish a QR after the await resolves. The handler captures the
  // source client reference, encodes to a LOCAL variable, and re-checks the source-client identity and
  // the finished flags AFTER the await — so a late encode does not resurrect a finished adapter to
  // QR_READY, does not overwrite qrCode with a stale value, and does not re-fire the publish/webhook
  // callback. A native 'disconnected' emitted mid-encode latches disconnectReported synchronously (via
  // setStatus(DISCONNECTED)) and is exactly the post-await-unsafe window the reconnect latch exists to close.
  it('drops a QR whose encode finishes after the source client disconnects', async () => {
    let resolveEncode!: (value: string) => void;
    const encodePending = new Promise<string>(resolve => {
      resolveEncode = resolve;
    });
    (qrcode.toDataURL as unknown as jest.Mock).mockReturnValue(encodePending);

    const adapter = newAdapter();
    const { client } = attachFakeClient(adapter);
    const onQRCode = jest.fn();
    const onStateChanged = jest.fn();
    (adapter as unknown as { callbacks: { onQRCode: jest.Mock; onStateChanged: jest.Mock } }).callbacks = {
      ...((adapter as unknown as { callbacks: unknown }).callbacks as object),
      onQRCode,
      onStateChanged,
    };

    // Pre-await guard passes: the adapter is fresh, no teardown, no disconnect reported.
    client.emit('qr', '2@late');
    await Promise.resolve();
    // The encode is in flight (handler is parked on the awaited toDataURL).

    // The source client disconnects while the encode is pending. setStatus(DISCONNECTED) latches
    // disconnectReported synchronously — the post-await fence must observe it.
    client.emit('disconnected', 'NAVIGATION');
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect((adapter as unknown as { disconnectReported: boolean }).disconnectReported).toBe(true);

    // The late encode resolves. The post-await fence must drop it.
    resolveEncode('data:image/png;base64,LATEQR');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(onQRCode).not.toHaveBeenCalled();
    expect((adapter as unknown as { qrCode: string | null }).qrCode).toBeNull();
    expect(onStateChanged).not.toHaveBeenCalledWith(EngineStatus.QR_READY);
  });

  // #982: 'LOGOUT' is not a transient drop and the lifecycle cannot recover the link from it —
  // whatsapp-web.js has already deleted the auth profile by the time the event arrives. The opaque
  // engine token alone left operators reading it as an ordinary disconnect, so the adapter explains it.
  it('explains a LOGOUT disconnect (credentials deleted, re-scan required)', () => {
    const adapter = newAdapter();
    const logger = (adapter as unknown as { logger: { warn: (m: string) => void } }).logger;
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { client } = attachFakeClient(adapter);

    client.emit('disconnected', 'LOGOUT');

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatch(/re-scan/i);
    expect(warnSpy.mock.calls[0][0]).toMatch(/credential/i);
  });

  // Guards against over-explaining: an ordinary transient reason must not gain the re-scan advisory.
  it('does not explain an ordinary transient disconnect reason', () => {
    const adapter = newAdapter();
    const logger = (adapter as unknown as { logger: { warn: (m: string) => void } }).logger;
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { client } = attachFakeClient(adapter);

    client.emit('disconnected', 'CONFLICT');

    expect(warnSpy).not.toHaveBeenCalled();
  });

  // A deliberate logout() also raises this event: client.logout() triggers the in-page Cmd 'logout'
  // → framenavigated → DISCONNECTED 'LOGOUT' while the adapter is still awaiting it. The unlink is
  // already acknowledged by the API response and the session service writes DISCONNECTED itself, so
  // the handler must stay silent — mirroring the puppeteer-death gate. A WhatsApp-initiated unlink
  // arrives with tearingDown=false and still flows through (the tests above).
  it('does not report a disconnected event raised by a deliberate logout()', async () => {
    let settleLogout: () => void = () => undefined;
    const logout = jest.fn(
      () =>
        new Promise<void>(resolve => {
          settleLogout = resolve;
        }),
    );
    const adapter = newAdapter();
    const { client } = attachFakeClient(adapter, {
      logout,
      destroy: jest.fn().mockResolvedValue(undefined),
    });
    const onDisconnected = jest.fn();
    (adapter as unknown as { callbacks: { onDisconnected: jest.Mock } }).callbacks.onDisconnected = onDisconnected;

    const logoutCall = adapter.logout();
    client.emit('disconnected', 'LOGOUT'); // the in-page Socket.logout() raises this mid-flight
    settleLogout();
    await logoutCall;

    expect(logout).toHaveBeenCalledTimes(1);
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  // A duplicate native 'disconnected' (whatsapp-web.js can fire it more than once for one underlying
  // drop) must not re-run clearReadyReconcile, re-enter setStatus(DISCONNECTED), or re-fire
  // onDisconnected — otherwise the lifecycle schedules a second reconnect. setStatus(DISCONNECTED)
  // already latches disconnectReported synchronously on the first event; the handler's first line must
  // check that latch and no-op before any log/status/callback. The first reason is preserved.
  it('emits exactly one onDisconnected when duplicate client disconnected fires', () => {
    const adapter = newAdapter();
    const { client } = attachFakeClient(adapter);
    const onDisconnected = jest.fn();
    const onStateChanged = jest.fn();
    (adapter as unknown as { callbacks: { onDisconnected: jest.Mock; onStateChanged: jest.Mock } }).callbacks = {
      ...((adapter as unknown as { callbacks: unknown }).callbacks as object),
      onDisconnected,
      onStateChanged,
    };

    client.emit('disconnected', 'NAV_TIMEOUT');
    client.emit('disconnected', 'NAV_TIMEOUT');

    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenLastCalledWith('NAV_TIMEOUT');
    expect(onStateChanged).toHaveBeenCalledTimes(1);
    expect(onStateChanged).toHaveBeenLastCalledWith(EngineStatus.DISCONNECTED);
  });

  // The same #982 window for 'authenticated': the re-injected client can re-authenticate on the browser
  // that is about to be replaced. Reviving to AUTHENTICATING would also re-arm the 90s ready-reconcile
  // probe against it.
  it('ignores an authenticated event fired after a LOGOUT disconnect (before teardown starts)', () => {
    jest.useFakeTimers();

    const adapter = newAdapter();
    const { client } = attachFakeClient(adapter);

    client.emit('disconnected', 'LOGOUT');
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);

    client.emit('authenticated');
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(jest.getTimerCount()).toBe(0); // no ready-reconcile armed on an engine about to be replaced
  });

  // A wedged page can make getState() hang (the exact #251/#273 condition). The probe must keep its
  // own cadence (a hung probe can't stall the loop) and still honor the 90s give-up deadline.
  it('keeps probing and self-heals (clears auth + disconnects) when getState hangs past the deadline', async () => {
    jest.useFakeTimers();
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);

    const adapter = newAdapter();
    const { client } = attachFakeClient(adapter, {
      getState: jest.fn().mockReturnValue(new Promise<never>(() => {})),
      destroy: jest.fn().mockResolvedValue(undefined),
    });
    const onDisconnected = jest.fn();
    (adapter as unknown as { callbacks: { onDisconnected?: jest.Mock } }).callbacks.onDisconnected = onDisconnected;
    markFreshPairing(adapter);

    client.emit('authenticated');
    await jest.advanceTimersByTimeAsync(50_000);
    expect(jest.getTimerCount()).toBe(1); // chain still alive despite the hung probe

    await jest.advanceTimersByTimeAsync(45_000); // ~95s total
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED); // never falsely promoted; self-healed
    expect(jest.getTimerCount()).toBe(0); // gave up at the 90s deadline
    expect(client.getState).toHaveBeenCalledTimes(1); // at-most-one-in-flight guard held
    // Self-heal: the broken auth is cleared and a disconnect surfaced so the lifecycle re-pairs (QR).
    expect(rmSpy).toHaveBeenCalledWith(expect.stringContaining('session-sess-1'), {
      recursive: true,
      force: true,
      maxRetries: 4,
    });
    expect(onDisconnected).toHaveBeenCalled();

    rmSpy.mockRestore();
  });

  // #1655: a session can be perfectly healthy for messages and unable to see a single incoming call,
  // because whatsapp-web.js patches the call collection only when the page's module for it exposes
  // an `.on` method, and the rest of its evaluate completes either way. The page read that settles
  // it is one line, so ready says it instead of staying quiet.
  it('warns at ready when the page carries no call hook', async () => {
    // The probe only runs on a tree that carries the ready-sync patch; what the installed tree carries is not this
    // test's concern.
    const patches = jest.spyOn(patchStatus, 'unappliedPatches').mockReturnValue([]);
    const adapter = newAdapter();
    const logger = (adapter as unknown as { logger: { warn: jest.Mock } }).logger;
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    // The probe stringifies the collection's Map.set; an untouched one reports native code.
    const lifecycle = (
      adapter as unknown as {
        lifecycle: { client: unknown; status: EngineStatus; markReadyFromClientInfo: () => void };
      }
    ).lifecycle;
    // The promotion early-returns from a terminal status, and a fresh adapter starts DISCONNECTED.
    lifecycle.status = EngineStatus.AUTHENTICATING;
    lifecycle.client = {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      pupPage: { evaluate: jest.fn().mockResolvedValue(false) },
    };

    lifecycle.markReadyFromClientInfo();
    await new Promise(resolve => setImmediate(resolve));

    const missing = warnSpy.mock.calls.find(
      ([, meta]) => (meta as { action?: string })?.action === 'call_hook_missing',
    );
    expect(missing).toBeDefined();
    expect(missing?.[1]).toMatchObject({ sessionId: 'sess-1' });
    warnSpy.mockRestore();
    patches.mockRestore();
  });

  it('stays quiet at ready when the call hook is installed', async () => {
    const adapter = newAdapter();
    const logger = (adapter as unknown as { logger: { warn: jest.Mock } }).logger;
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const lifecycle = (
      adapter as unknown as {
        lifecycle: { client: unknown; status: EngineStatus; markReadyFromClientInfo: () => void };
      }
    ).lifecycle;
    // The promotion early-returns from a terminal status, and a fresh adapter starts DISCONNECTED.
    lifecycle.status = EngineStatus.AUTHENTICATING;
    lifecycle.client = {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    };

    lifecycle.markReadyFromClientInfo();
    await new Promise(resolve => setImmediate(resolve));

    expect(
      warnSpy.mock.calls.find(([, meta]) => (meta as { action?: string })?.action === 'call_hook_missing'),
    ).toBeUndefined();
    warnSpy.mockRestore();
  });

  // #981: clearing the auth dir destroys the ONLY copy of the session's WhatsApp credentials, and the
  // loss is permanent — every later start finds an empty profile and can only show a QR. Until now the
  // adapter logged only the FAILURE to delete, so a successful wipe left no trace at all and triage
  // could not tell an OpenWA self-heal apart from a WhatsApp-side logout or an untouched profile.
  it('records the credential deletion, naming the session and the directory removed', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const adapter = newAdapter();
    const logger = (adapter as unknown as { logger: { warn: jest.Mock } }).logger;
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await (adapter as unknown as { clearLocalAuth: () => Promise<void> }).clearLocalAuth.call(adapter);

    expect(rmSpy).toHaveBeenCalled();
    const deletion = warnSpy.mock.calls.find(([message]) => /deleted/i.test(String(message)));
    expect(deletion).toBeDefined();
    expect(String(deletion?.[0])).toContain('session-sess-1'); // which profile is gone
    expect(deletion?.[1]).toMatchObject({ sessionId: 'sess-1' }); // which session, for a multi-session host

    warnSpy.mockRestore();
    rmSpy.mockRestore();
  });

  // #981: the reporter saw "all sessions" come back as QR. Without a sessionId on the timeout warning
  // there is no way to tell from the logs whether one session timed out or every one of them did.
  it('identifies the session in the readiness-timeout warning that precedes the deletion', async () => {
    jest.useFakeTimers();
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);

    const adapter = newAdapter();
    const logger = (adapter as unknown as { logger: { warn: jest.Mock } }).logger;
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { client } = attachFakeClient(adapter, {
      getState: jest.fn().mockReturnValue(new Promise<never>(() => {})),
      destroy: jest.fn().mockResolvedValue(undefined),
    });
    markFreshPairing(adapter);

    client.emit('authenticated');
    await jest.advanceTimersByTimeAsync(95_000); // past the 90s give-up deadline

    const timeout = warnSpy.mock.calls.find(([message]) => /Timed out waiting/i.test(String(message)));
    expect(timeout).toBeDefined();
    expect(timeout?.[1]).toMatchObject({ sessionId: 'sess-1' });

    warnSpy.mockRestore();
    rmSpy.mockRestore();
  });

  // A restore never showed a QR, so nothing says its saved credentials are bad; a stuck restore is
  // usually an incompatible WhatsApp Web build, which deleting the only copy of the link cannot fix.
  it('keeps the saved credentials of a restored session stuck past the deadline and marks it failed', async () => {
    jest.useFakeTimers();
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);

    const adapter = newAdapter();
    const logger = (adapter as unknown as { logger: { error: jest.Mock } }).logger;
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const { client } = attachFakeClient(adapter, {
      getState: jest.fn().mockReturnValue(new Promise<never>(() => {})),
      destroy: jest.fn().mockResolvedValue(undefined),
    });
    const onError = jest.fn();
    const onDisconnected = jest.fn();
    Object.assign((adapter as unknown as { callbacks: object }).callbacks, { onError, onDisconnected });

    client.emit('authenticated'); // no 'qr' first: a restore of saved credentials
    await jest.advanceTimersByTimeAsync(95_000);

    expect(rmSpy).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('credentials were kept'));
    // A FAILED session has no engine, so a logout answers 400; only a delete clears the credentials.
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('to pair again, delete it'));
    expect(onError).not.toHaveBeenCalledWith(expect.stringContaining('log it out'));
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    const failed = errorSpy.mock.calls.find(
      ([, , meta]) => (meta as { action?: string })?.action === 'ready_reconcile_timeout_restored',
    );
    expect(failed?.[2]).toMatchObject({ sessionId: 'sess-1' });

    errorSpy.mockRestore();
    rmSpy.mockRestore();
  });

  it('records a shown QR as a fresh pairing, but not one dropped by a finished adapter', () => {
    const adapter = newAdapter();
    const lifecycle = (adapter as unknown as { lifecycle: { qrShown: boolean } }).lifecycle;
    const { client } = attachFakeClient(adapter);

    client.emit('qr', '2@abc');
    expect(lifecycle.qrShown).toBe(true);

    const finished = newAdapter();
    const finishedLifecycle = (finished as unknown as { lifecycle: { qrShown: boolean; disconnectReported: boolean } })
      .lifecycle;
    const { client: finishedClient } = attachFakeClient(finished);
    finishedLifecycle.disconnectReported = true;

    finishedClient.emit('qr', '2@abc');
    expect(finishedLifecycle.qrShown).toBe(false);
  });

  it('drops a qr from a client that is no longer the live one', async () => {
    (qrcode.toDataURL as unknown as jest.Mock).mockClear();
    const adapter = newAdapter();
    const lifecycle = (adapter as unknown as { lifecycle: { qrShown: boolean } }).lifecycle;
    const { client: stale } = attachFakeClient(adapter);
    const onQRCode = jest.fn();
    (adapter as unknown as { callbacks: { onQRCode: jest.Mock } }).callbacks.onQRCode = onQRCode;
    // A replacement client is live while the old one still has its listeners.
    (adapter as unknown as { client: unknown }).client = new EventEmitter();

    stale.emit('qr', '2@stale');
    await Promise.resolve();
    await Promise.resolve();

    expect(qrcode.toDataURL as unknown as jest.Mock).not.toHaveBeenCalled();
    expect(lifecycle.qrShown).toBe(false);
    expect(adapter.getStatus()).not.toBe(EngineStatus.QR_READY);
    expect(onQRCode).not.toHaveBeenCalled();
  });

  // The wedged Chromium still writes into the profile being removed; killing it first stops that. The
  // kill fires the browser's 'disconnected', which must not report a second disconnect mid-removal.
  it('kills the browser before clearing the saved session, and reports the disconnect once', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const adapter = newAdapter();
    const pupBrowser = new EventEmitter();
    const kill = jest.fn(() => pupBrowser.emit('disconnected'));
    Object.assign(pupBrowser, { process: () => ({ kill }) });
    attachFakeClient(adapter, {
      pupBrowser,
      pupPage: Object.assign(new EventEmitter(), { evaluate: jest.fn().mockResolvedValue(true) }),
      destroy: jest.fn().mockResolvedValue(undefined),
    } as never);
    (adapter as unknown as { lifecycle: { status: EngineStatus } }).lifecycle.status = EngineStatus.AUTHENTICATING;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.attachPuppeteerLifecycleListeners();
    const onDisconnected = jest.fn();
    Object.assign((adapter as unknown as { callbacks: object }).callbacks, {
      onDisconnected,
      claimStuckAuthRecovery: () => true,
    });

    await (adapter as unknown as { recoverFromStuckAuth: () => Promise<void> }).recoverFromStuckAuth.call(adapter);

    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(kill.mock.invocationCallOrder[0]).toBeLessThan(rmSpy.mock.invocationCallOrder[0]);
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledWith(expect.stringContaining('cleared for re-pairing'));

    rmSpy.mockRestore();
  });

  it('fails terminally on a second stuck-auth cycle (no QR -> timeout -> clear loop)', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const adapter = newAdapter();
    const onError = jest.fn();
    (adapter as unknown as { callbacks: { onError?: jest.Mock } }).callbacks = { onError };
    const recover = (adapter as unknown as { recoverFromStuckAuth: () => Promise<void> }).recoverFromStuckAuth.bind(
      adapter,
    );

    await recover(); // first stuck cycle: clears + disconnects
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    await recover(); // second: terminal failure, not another clear
    expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalled();
    expect(rmSpy).toHaveBeenCalledTimes(1); // auth cleared only once
    rmSpy.mockRestore();
  });

  // Stuck-auth recovery budget is now owned by the SESSION, not the adapter. The adapter asks the
  // session's synchronous claim callback before any destructive I/O; a DENIAL is terminal and must
  // never touch the auth dir. (The instance-local boolean above remains as the fallback for standalone
  // adapter use/test where no callback is supplied.)
  describe('stuck-auth recovery claim/deny path', () => {
    const newAdapter = (): WhatsAppWebJsAdapter =>
      new WhatsAppWebJsAdapter({ sessionId: 'sess-1', sessionDataPath: './data/sessions', puppeteer: {} });

    // Failing assertions throw before the per-test rmSpy.mockRestore() runs, which would leave the
    // fs.promises.rm spy installed and let its call count leak into the next test. Restore every spy
    // after each test so each starts from a clean fs.
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('does NOT clear auth and goes terminal FAILED when the claim callback DENIES (budget already spent by an earlier generation)', async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      const adapter = newAdapter();
      const onError = jest.fn();
      const onDisconnected = jest.fn();
      // The session denies: a prior generation already used the one-shot budget.
      (adapter as unknown as { callbacks: unknown }).callbacks = {
        onError,
        onDisconnected,
        claimStuckAuthRecovery: () => false,
      };
      const recover = (adapter as unknown as { recoverFromStuckAuth: () => Promise<void> }).recoverFromStuckAuth.bind(
        adapter,
      );

      await recover();

      // The destructive rm must NEVER run — denial is terminal before any I/O.
      expect(rmSpy).not.toHaveBeenCalled();
      expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.stringMatching(/could not reach readiness after re-pairing/i));
      // A denied claim does NOT drive the reconnect path: no disconnect, no re-pair.
      expect(onDisconnected).not.toHaveBeenCalled();
      rmSpy.mockRestore();
    });

    it('clears auth and disconnects when the claim callback GRANTS (the recovery is allowed to proceed)', async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      const adapter = newAdapter();
      const onDisconnected = jest.fn();
      (adapter as unknown as { callbacks: unknown }).callbacks = {
        onDisconnected,
        claimStuckAuthRecovery: () => true,
      };
      const recover = (adapter as unknown as { recoverFromStuckAuth: () => Promise<void> }).recoverFromStuckAuth.bind(
        adapter,
      );

      await recover();

      expect(rmSpy).toHaveBeenCalledTimes(1);
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect(onDisconnected).toHaveBeenCalledWith(expect.stringContaining('cleared for re-pairing'));
      rmSpy.mockRestore();
    });

    it('still grants only once via the fallback instance-local boolean when NO claim callback is supplied (standalone adapter use stays one-shot)', async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      const adapter = newAdapter();
      const onError = jest.fn();
      // No claimStuckAuthRecovery callback — standalone adapter (no session lifecycle).
      (adapter as unknown as { callbacks: { onError?: jest.Mock } }).callbacks = { onError };
      const recover = (adapter as unknown as { recoverFromStuckAuth: () => Promise<void> }).recoverFromStuckAuth.bind(
        adapter,
      );

      await recover(); // fallback grants: clears + disconnects
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      await recover(); // fallback denies: terminal
      expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
      expect(onError).toHaveBeenCalled();
      expect(rmSpy).toHaveBeenCalledTimes(1);
      rmSpy.mockRestore();
    });

    it('treats a claim callback that THROWS as a denial (fail-closed: never wipe credentials on an unsettled claim)', async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      const adapter = newAdapter();
      const onError = jest.fn();
      const onDisconnected = jest.fn();
      (adapter as unknown as { callbacks: unknown }).callbacks = {
        onError,
        onDisconnected,
        claimStuckAuthRecovery: () => {
          throw new Error('claim blew up');
        },
      };
      const recover = (adapter as unknown as { recoverFromStuckAuth: () => Promise<void> }).recoverFromStuckAuth.bind(
        adapter,
      );

      await recover();

      expect(rmSpy).not.toHaveBeenCalled();
      expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
      expect(onError).toHaveBeenCalled();
      expect(onDisconnected).not.toHaveBeenCalled();
      rmSpy.mockRestore();
    });
  });
});

describe('WhatsAppWebJsAdapter.resolveContactPhone (@lid -> phone, #263)', () => {
  // Stub a "ready" adapter with a fake client so we exercise the mapping without a real browser.
  const readyAdapter = (getContactLidAndPhone: jest.Mock): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = { getContactLidAndPhone };
    return adapter;
  };

  it('returns the phone JID stripped to MSISDN digits', async () => {
    const adapter = readyAdapter(jest.fn().mockResolvedValue([{ lid: '123@lid', pn: '628123456789@c.us' }]));
    await expect(adapter.resolveContactPhone('123@lid')).resolves.toBe('628123456789');
  });

  it('returns null when the engine has no mapping (empty result or empty pn)', async () => {
    await expect(readyAdapter(jest.fn().mockResolvedValue([])).resolveContactPhone('123@lid')).resolves.toBeNull();
    await expect(
      readyAdapter(jest.fn().mockResolvedValue([{ lid: '123@lid', pn: '' }])).resolveContactPhone('123@lid'),
    ).resolves.toBeNull();
  });

  it('propagates a lookup failure instead of nulling it: a transient error must not read as "no mapping"', async () => {
    // The engine method rejects on failure (dead page, evaluation error, rate limit) so the lid
    // resolver never mistakes one for a definitive negative; the HTTP boundary
    // (ContactService.resolveContactPhone) is where null-on-failure is produced.
    const adapter = readyAdapter(jest.fn().mockRejectedValue(new Error('Evaluation failed')));
    await expect(adapter.resolveContactPhone('123@lid')).rejects.toThrow('Evaluation failed');
  });
});

describe('WhatsAppWebJsAdapter status methods', () => {
  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  const media = { mimetype: 'image/png', data: 'iVBOR' };
  const options = {};
  const STATUS_TTL_MS = 24 * 3_600_000;

  // whatsapp-web.js has no way to limit a status to a list: it would go to the account's whole status audience.
  it.each([['postTextStatus'], ['postImageStatus'], ['postVideoStatus'], ['postVoiceStatus']] as const)(
    '%s refuses a recipients list, and posts nothing',
    async method => {
      const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'STATUS9' }, timestamp: 1700000014 });
      const adapter = readyAdapter({ sendMessage });
      const to = { recipients: ['628111@c.us'] };
      const call = method === 'postTextStatus' ? adapter.postTextStatus('hello', to) : adapter[method](media, to);

      await expect(call).rejects.toBeInstanceOf(EngineNotSupportedError);
      await expect(call).rejects.toThrow(/recipients/);
      expect(provesNothingSent(await call.catch((error: unknown) => error))).toBe(true);
      expect(sendMessage).not.toHaveBeenCalled();
    },
  );

  it.each([['postTextStatus'], ['postImageStatus'], ['postVideoStatus'], ['postVoiceStatus']] as const)(
    '%s refuses a group, and posts nothing',
    async method => {
      const sendMessage = jest.fn();
      const adapter = readyAdapter({ sendMessage });
      const to = { groupId: '120363000000000000@g.us' };
      const call = method === 'postTextStatus' ? adapter.postTextStatus('hello', to) : adapter[method](media, to);

      await expect(call).rejects.toBeInstanceOf(EngineNotSupportedError);
      expect(provesNothingSent(await call.catch((error: unknown) => error))).toBe(true);
      expect(sendMessage).not.toHaveBeenCalled();
    },
  );

  it('posts a status whose recipients list is empty, as one without a list', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'STATUS0' }, timestamp: 1700000009 });
    await expect(readyAdapter({ sendMessage }).postTextStatus('hello', { recipients: [] })).resolves.toMatchObject({
      statusId: 'STATUS0',
    });
  });

  it('postTextStatus posts to status@broadcast with styling in `extra` and returns a StatusResult', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'STATUS1' }, timestamp: 1700000010 });
    const result = await readyAdapter({ sendMessage }).postTextStatus('hello', {
      ...options,
      backgroundColor: '#ff0000',
      font: 2,
    });
    expect(sendMessage).toHaveBeenCalledWith('status@broadcast', 'hello', {
      extra: { backgroundColor: '#ff0000', fontStyle: 2 },
    });
    const ts = new Date(1700000010 * 1000);
    expect(result).toEqual({ statusId: 'STATUS1', timestamp: ts, expiresAt: new Date(ts.getTime() + STATUS_TTL_MS) });
  });

  it.each([['postImageStatus'], ['postVideoStatus']] as const)(
    '%s posts media to status@broadcast with the caption and returns a StatusResult',
    async method => {
      const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'STATUS2' }, timestamp: 1700000011 });
      const result = await readyAdapter({ sendMessage })[method](media, { ...options, caption: 'cap' });
      expect(sendMessage).toHaveBeenCalledWith('status@broadcast', expect.any(MessageMedia), { caption: 'cap' });
      const ts = new Date(1700000011 * 1000);
      expect(result.statusId).toBe('STATUS2');
      expect(result.expiresAt).toEqual(new Date(ts.getTime() + STATUS_TTL_MS));
    },
  );

  it('postTextStatus reads a renamed `$1` id when the dependency has not normalized it', async () => {
    // The id is right there — spending the "posted, id unknown" sentinel on it would hand the caller a
    // statusId that deleteStatus can never revoke, for a status that really is live.
    const sendMessage = jest.fn().mockResolvedValue({ id: { $1: 'STATUS_RENAMED' }, timestamp: 1700000012 });
    const result = await readyAdapter({ sendMessage }).postTextStatus('hello', options);
    expect(result.statusId).toBe('STATUS_RENAMED');
  });

  it('postTextStatus reports an unreadable id as posted-id-unknown rather than inventing one', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { someFutureName: 'X' }, timestamp: 1700000013 });
    const result = await readyAdapter({ sendMessage }).postTextStatus('hello', options);
    // A Message came back, so the post itself is proven — only the id is unreadable.
    expect(result.statusId).toBe('');
  });

  it.each([['postTextStatus'], ['postImageStatus'], ['postVideoStatus']] as const)(
    '%s fails rather than claim a status that may never have been published',
    async method => {
      // whatsapp-web.js resolves undefined when the chat could not be resolved — nothing was posted.
      // Returning a 201 with a fabricated timestamp here is unrecoverable; a visible failure is not.
      const sendMessage = jest.fn().mockResolvedValue(undefined);
      const adapter = readyAdapter({ sendMessage });
      const call =
        method === 'postTextStatus' ? adapter.postTextStatus('hello', options) : adapter[method](media, options);
      // Assert the TYPE, not just the text: a bare Error is a 500 whose body says only "Internal server
      // error" (no global filter — see message-not-found.error.spec.ts), which would silently discard
      // the reason this throw exists to deliver.
      await expect(call).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(call).rejects.toThrow(/may not have been published/);
    },
  );

  it('deleteStatus revokes via client.revokeStatusMessage(statusId)', async () => {
    const revokeStatusMessage = jest.fn().mockResolvedValue(undefined);
    const pupPage = { evaluate: jest.fn().mockResolvedValue(true) };
    await readyAdapter({ sendMessage: jest.fn(), revokeStatusMessage, pupPage }).deleteStatus('STATUS1');
    expect(revokeStatusMessage).toHaveBeenCalledWith('STATUS1');
  });

  const storyBroadcast = {
    getContact: () => Promise.resolve({ id: { _serialized: '628111@c.us' }, name: 'Alice', pushname: 'Alice' }),
    msgs: [
      { id: { _serialized: 'ST1' }, type: 'image', body: 'cap1', timestamp: 1700000020 },
      { id: { _serialized: 'ST2' }, type: 'chat', body: 'hello', timestamp: 1700000021 },
    ],
  };

  it('getContactStatuses reads contact stories via getBroadcasts() mapped to Status[]', async () => {
    const getBroadcasts = jest.fn().mockResolvedValue([storyBroadcast]);
    const result = await readyAdapter({ sendMessage: jest.fn(), getBroadcasts }).getContactStatuses();
    expect(getBroadcasts).toHaveBeenCalled();
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      id: 'ST1',
      contact: { id: '628111@c.us', name: 'Alice', pushName: 'Alice' },
      type: 'image',
      caption: 'cap1',
      timestamp: new Date(1700000020 * 1000),
      expiresAt: new Date(1700000020 * 1000 + 24 * 3_600_000),
    });
    expect(result[1].type).toBe('text');
  });

  it.each([
    ['image', 'image'],
    ['video', 'video'],
    ['ptv', 'video'], // a round video note
    ['ptt', 'voice'],
    ['audio', 'text'], // no kind of its own in a status
  ])('getContactStatuses reports a %s story as %s', async (raw, type) => {
    const story = {
      ...storyBroadcast,
      msgs: [{ id: { _serialized: 'ST9' }, type: raw, body: 'x', timestamp: 1700000022 }],
    };
    const getBroadcasts = jest.fn().mockResolvedValue([story]);
    const result = await readyAdapter({ sendMessage: jest.fn(), getBroadcasts }).getContactStatuses();
    expect(result.map(status => status.type)).toEqual([type]);
  });

  it('getContactStatus reads one contact stories via getBroadcastById mapped to Status[]', async () => {
    const getBroadcastById = jest.fn().mockResolvedValue(storyBroadcast);
    const result = await readyAdapter({ sendMessage: jest.fn(), getBroadcastById }).getContactStatus('628111@c.us');
    expect(getBroadcastById).toHaveBeenCalledWith('628111@c.us');
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual(
      expect.objectContaining({
        id: 'ST1',
        type: 'image',
        contact: { id: '628111@c.us', name: 'Alice', pushName: 'Alice' },
      }),
    );
  });

  it('getContactStatus returns [] for a contact with no active story (empty Broadcast, no 500)', async () => {
    // getBroadcastById for a contact not currently posting resolves an "empty" Broadcast: the
    // Broadcast constructor only _patches when data is truthy, so id/msgs/getContact are undefined.
    const getBroadcastById = jest.fn().mockResolvedValue({ msgs: undefined });
    const result = await readyAdapter({ sendMessage: jest.fn(), getBroadcastById }).getContactStatus(
      '628999@s.whatsapp.net',
    );
    expect(getBroadcastById).toHaveBeenCalledWith('628999@s.whatsapp.net');
    expect(result).toEqual([]);
  });

  it('getContactStatuses skips empty Broadcasts in the plural path (no crash)', async () => {
    const getBroadcasts = jest.fn().mockResolvedValue([
      { msgs: undefined }, // a contact whose story expired / phantom entry
      storyBroadcast,
    ]);
    const result = await readyAdapter({ sendMessage: jest.fn(), getBroadcasts }).getContactStatuses();
    expect(result).toHaveLength(2); // only the populated broadcast maps
  });

  it('getContactStatuses downloads media for a media status via the shared inbound cap helper', async () => {
    const downloadMedia = jest.fn().mockResolvedValue({ mimetype: 'image/png', data: 'QUJD' });
    const mediaBroadcast = {
      getContact: () => Promise.resolve({ id: { _serialized: '628222@c.us' }, name: 'Bob' }),
      msgs: [
        {
          id: { _serialized: 'ST3' },
          type: 'image',
          body: 'seeded pic',
          timestamp: 1700000030,
          hasMedia: true,
          _data: { mimetype: 'image/png', size: 3 },
          ...onPage(downloadMedia),
        },
      ],
    };
    const getBroadcasts = jest.fn().mockResolvedValue([mediaBroadcast]);
    const result = await readyAdapter({ sendMessage: jest.fn(), getBroadcasts }).getContactStatuses();
    expect(downloadMedia).toHaveBeenCalled();
    expect(result).toHaveLength(1);
    expect(result[0].media).toEqual(expect.objectContaining({ mimetype: 'image/png', data: 'QUJD' }));
  });

  it('getContactStatuses does not attempt a media download for a text status (hasMedia false)', async () => {
    // storyBroadcast msgs carry no hasMedia flag, matching a real text/chat story.
    const getBroadcasts = jest.fn().mockResolvedValue([storyBroadcast]);
    const result = await readyAdapter({ sendMessage: jest.fn(), getBroadcasts }).getContactStatuses();
    expect(result[0].media).toBeUndefined();
    expect(result[1].media).toBeUndefined();
  });

  it('getContactStatuses and getContactStatus skip revoked stories, system notices, and unlisted contentless entries', async () => {
    const badDownload = jest.fn();
    const skippedContact = jest.fn().mockResolvedValue({ id: { _serialized: '628999@c.us' } });
    const filteredBroadcast = {
      getContact: () => Promise.resolve({ id: { _serialized: '628111@c.us' }, name: 'Alice', pushname: 'Alice' }),
      msgs: [
        {
          id: { _serialized: 'ST_REV' },
          type: 'revoked',
          body: '',
          timestamp: 1700000040,
          hasMedia: true,
          ...onPage(badDownload),
        },
        {
          id: { _serialized: 'ST_GP2' },
          type: 'gp2',
          body: 'notice',
          timestamp: 1700000041,
          hasMedia: false,
        },
        {
          id: { _serialized: 'ST_E2E' },
          type: 'e2e_notification',
          body: '',
          timestamp: 1700000042,
          hasMedia: false,
        },
        {
          id: { _serialized: 'ST_UNLISTED_EMPTY' },
          type: 'future_story_notice',
          body: '',
          timestamp: 1700000043,
          hasMedia: false,
        },
        {
          id: { _serialized: 'ST_UNLISTED_TEXT' },
          type: 'future_story_kind',
          body: 'still text',
          timestamp: 1700000044,
          hasMedia: false,
        },
        {
          id: { _serialized: 'ST_INTERACTIVE' },
          type: 'interactive',
          body: '',
          timestamp: 1700000045,
          hasMedia: false,
        },
        {
          id: { _serialized: 'ST_OK' },
          type: 'chat',
          body: 'hello story',
          timestamp: 1700000046,
          hasMedia: false,
        },
      ],
    };
    const revokedOnlyBroadcast = {
      getContact: skippedContact,
      msgs: [{ id: { _serialized: 'ST_REV_ONLY' }, type: 'revoked', body: '', timestamp: 1700000050, hasMedia: false }],
    };

    const getBroadcasts = jest.fn().mockResolvedValue([revokedOnlyBroadcast, filteredBroadcast]);
    const getBroadcastById = jest.fn().mockResolvedValue(filteredBroadcast);

    const all = await readyAdapter({ sendMessage: jest.fn(), getBroadcasts }).getContactStatuses();
    const one = await readyAdapter({ sendMessage: jest.fn(), getBroadcastById }).getContactStatus('628111@c.us');

    expect(all.map(s => s.id)).toEqual(['ST_UNLISTED_TEXT', 'ST_INTERACTIVE', 'ST_OK']);
    expect(one.map(s => s.id)).toEqual(['ST_UNLISTED_TEXT', 'ST_INTERACTIVE', 'ST_OK']);
    expect(badDownload).not.toHaveBeenCalled();
    expect(skippedContact).not.toHaveBeenCalled();
  });

  it('getContactStatuses omits later media and preserves captions once STATUS_COLLECT_MEDIA_BUDGET_BYTES is exhausted', async () => {
    const prev = process.env.STATUS_COLLECT_MEDIA_BUDGET_BYTES;
    process.env.STATUS_COLLECT_MEDIA_BUDGET_BYTES = '4';
    try {
      const download1 = jest.fn().mockResolvedValue({ mimetype: 'image/png', data: 'QUJD' }); // 3 decoded bytes
      const download2 = jest.fn().mockResolvedValue({ mimetype: 'image/png', data: 'QUJDRA==' }); // 4 decoded bytes (> 1 remaining)
      const download3 = jest.fn().mockResolvedValue({ mimetype: 'image/png', data: 'QUJD' });
      const broadcast = {
        getContact: () => Promise.resolve({ id: { _serialized: '628333@c.us' }, name: 'Carol' }),
        msgs: [
          {
            id: { _serialized: 'ST_CAP_1' },
            type: 'image',
            body: 'cap 1',
            timestamp: 1700000060,
            hasMedia: true,
            _data: { mimetype: 'image/png', size: 3 },
            ...onPage(download1),
          },
          {
            id: { _serialized: 'ST_CAP_2' },
            type: 'image',
            body: 'cap 2',
            timestamp: 1700000061,
            hasMedia: true,
            _data: { mimetype: 'image/png', size: 4 },
            ...onPage(download2),
          },
          {
            id: { _serialized: 'ST_CAP_3' },
            type: 'image',
            body: 'cap 3',
            timestamp: 1700000062,
            hasMedia: true,
            _data: { mimetype: 'image/png', size: 3 },
            ...onPage(download3),
          },
        ],
      };
      const getBroadcasts = jest.fn().mockResolvedValue([broadcast]);
      const result = await readyAdapter({ sendMessage: jest.fn(), getBroadcasts }).getContactStatuses();

      expect(result).toHaveLength(3);
      expect(result[0]).toMatchObject({
        id: 'ST_CAP_1',
        caption: 'cap 1',
        media: { mimetype: 'image/png', data: 'QUJD' },
      });
      expect(result[1]).toMatchObject({
        id: 'ST_CAP_2',
        caption: 'cap 2',
        media: { mimetype: 'image/png', omitted: true, sizeBytes: 4 },
      });
      expect(result[2]).toMatchObject({
        id: 'ST_CAP_3',
        caption: 'cap 3',
        media: { mimetype: 'image/png', omitted: true, sizeBytes: 3 },
      });
      expect(download1).toHaveBeenCalledTimes(1);
      expect(download2).not.toHaveBeenCalled();
      expect(download3).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.STATUS_COLLECT_MEDIA_BUDGET_BYTES;
      else process.env.STATUS_COLLECT_MEDIA_BUDGET_BYTES = prev;
    }
  });
});

describe('resolveWebVersionPin (#251/#488: explicit pin + opt-in auto-resolve current WA-Web build)', () => {
  const orig = {
    v: process.env.WWEBJS_WEB_VERSION,
    p: process.env.WWEBJS_WEB_VERSION_REMOTE_PATH,
    sha: process.env.WWEBJS_WEB_VERSION_SHA256,
    allow: process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED,
  };
  const fetcherFor = (currentVersion: unknown, ok = true) =>
    jest.fn(() =>
      Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve({ currentVersion }) }),
    ) as unknown as typeof fetch;

  beforeEach(() => {
    __resetWebVersionCache();
    delete process.env.WWEBJS_WEB_VERSION_SHA256;
    delete process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED;
  });
  afterEach(() => {
    __resetWebVersionCache();
    if (orig.v === undefined) delete process.env.WWEBJS_WEB_VERSION;
    else process.env.WWEBJS_WEB_VERSION = orig.v;
    if (orig.p === undefined) delete process.env.WWEBJS_WEB_VERSION_REMOTE_PATH;
    else process.env.WWEBJS_WEB_VERSION_REMOTE_PATH = orig.p;
    if (orig.sha === undefined) delete process.env.WWEBJS_WEB_VERSION_SHA256;
    else process.env.WWEBJS_WEB_VERSION_SHA256 = orig.sha;
    if (orig.allow === undefined) delete process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED;
    else process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = orig.allow;
  });

  it('defaults unset WWEBJS_WEB_VERSION to native (undefined) with zero network calls', async () => {
    delete process.env.WWEBJS_WEB_VERSION;
    const fetcher = fetcherFor('SHOULD-NOT-BE-USED');
    expect(await resolveWebVersionPin(fetcher)).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('pins the explicit version without any network call when opted into unverified remote HTML', async () => {
    delete process.env.WWEBJS_WEB_VERSION_REMOTE_PATH;
    process.env.WWEBJS_WEB_VERSION = '2.3000.1041203030-alpha';
    process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = 'true';
    const fetcher = fetcherFor('SHOULD-NOT-BE-USED');
    expect(await resolveWebVersionPin(fetcher)).toEqual({
      webVersion: '2.3000.1041203030-alpha',
      webVersionCache: {
        type: 'remote',
        remotePath:
          'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.3000.1041203030-alpha.html',
      },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('honors a custom WWEBJS_WEB_VERSION_REMOTE_PATH template ({version} placeholder)', async () => {
    process.env.WWEBJS_WEB_VERSION = '2.9999.0';
    process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = 'true';
    process.env.WWEBJS_WEB_VERSION_REMOTE_PATH = 'https://cdn.example.com/wa/{version}.html';
    expect((await resolveWebVersionPin(fetcherFor('x')))?.webVersionCache.remotePath).toBe(
      'https://cdn.example.com/wa/2.9999.0.html',
    );
  });

  it('"off" disables pinning (native whatsapp-web.js auto-select) with no network call', async () => {
    process.env.WWEBJS_WEB_VERSION = 'off';
    const fetcher = fetcherFor('x');
    expect(await resolveWebVersionPin(fetcher)).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['auto', 'latest'])(
    'auto-resolves the current wa-version build when WWEBJS_WEB_VERSION=%p and WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED=true',
    async value => {
      process.env.WWEBJS_WEB_VERSION = value;
      process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = 'true';
      const pin = await resolveWebVersionPin(fetcherFor('2.3000.1042251103-alpha'));
      expect(pin?.webVersion).toBe('2.3000.1042251103-alpha');
      expect(pin?.webVersionCache.remotePath).toContain('2.3000.1042251103-alpha.html');
    },
  );

  it('falls back to native auto-select (undefined) when the wa-version fetch fails', async () => {
    process.env.WWEBJS_WEB_VERSION = 'auto';
    process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = 'true';
    expect(await resolveWebVersionPin(fetcherFor(null, false))).toBeUndefined();
  });

  it('caches the resolved current version (fetches once across calls)', async () => {
    process.env.WWEBJS_WEB_VERSION = 'auto';
    process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = 'true';
    const fetcher = fetcherFor('2.3000.1042251103-alpha');
    await resolveWebVersionPin(fetcher);
    await resolveWebVersionPin(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rate-limits a transient failure (no refetch within the backoff window) but does NOT cache it permanently', async () => {
    process.env.WWEBJS_WEB_VERSION = 'auto';
    process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = 'true';
    expect(await resolveWebVersionPin(fetcherFor(null, false))).toBeUndefined(); // transient failure

    // Within the backoff window: a 2nd call returns undefined WITHOUT another network fetch.
    const blocked = fetcherFor('2.3000.1042251103-alpha');
    expect(await resolveWebVersionPin(blocked)).toBeUndefined();
    expect(blocked).not.toHaveBeenCalled();

    // After the window elapses (reset simulates it / a process restart): it retries and resolves.
    __resetWebVersionCache();
    const ok = fetcherFor('2.3000.1042251103-alpha');
    const pin = await resolveWebVersionPin(ok);
    expect(pin?.webVersion).toBe('2.3000.1042251103-alpha');
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('dedupes concurrent in-flight resolves into a single fetch', async () => {
    process.env.WWEBJS_WEB_VERSION = 'auto';
    process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = 'true';
    const fetcher = fetcherFor('2.3000.1042251103-alpha');
    const [a, b] = await Promise.all([resolveWebVersionPin(fetcher), resolveWebVersionPin(fetcher)]);
    expect(a?.webVersion).toBe('2.3000.1042251103-alpha');
    expect(b?.webVersion).toBe('2.3000.1042251103-alpha');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('getEffectiveWebVersionInfo (#488 — surface the running WA-Web build to the dashboard)', () => {
  const orig = {
    v: process.env.WWEBJS_WEB_VERSION,
    sha: process.env.WWEBJS_WEB_VERSION_SHA256,
    allow: process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED,
  };
  beforeEach(() => {
    __resetWebVersionCache();
    delete process.env.WWEBJS_WEB_VERSION_SHA256;
    delete process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED;
  });
  afterEach(() => {
    __resetWebVersionCache();
    if (orig.v === undefined) delete process.env.WWEBJS_WEB_VERSION;
    else process.env.WWEBJS_WEB_VERSION = orig.v;
    if (orig.sha === undefined) delete process.env.WWEBJS_WEB_VERSION_SHA256;
    else process.env.WWEBJS_WEB_VERSION_SHA256 = orig.sha;
    if (orig.allow === undefined) delete process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED;
    else process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = orig.allow;
  });

  it('reports native by default when WWEBJS_WEB_VERSION is unset', () => {
    delete process.env.WWEBJS_WEB_VERSION;
    expect(getEffectiveWebVersionInfo()).toEqual({ version: null, source: 'native' });
  });

  it('reports an explicitly pinned env version when verified or opted in', () => {
    process.env.WWEBJS_WEB_VERSION = '2.3000.1041203030-alpha';
    process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = 'true';
    expect(getEffectiveWebVersionInfo()).toEqual({ version: '2.3000.1041203030-alpha', source: 'pinned' });
  });

  it('reports native auto-select for "off"', () => {
    process.env.WWEBJS_WEB_VERSION = 'off';
    expect(getEffectiveWebVersionInfo()).toEqual({ version: null, source: 'native' });
  });

  it('reports the auto-resolved current build once opt-in resolution has run', async () => {
    process.env.WWEBJS_WEB_VERSION = 'auto';
    process.env.WWEBJS_WEB_VERSION_ALLOW_UNVERIFIED = 'true';
    expect(getEffectiveWebVersionInfo()).toEqual({ version: null, source: 'auto' });
    await resolveWebVersionPin(
      jest.fn(() =>
        Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ currentVersion: '2.3000.9-alpha' }) }),
      ) as never,
    );
    expect(getEffectiveWebVersionInfo()).toEqual({ version: '2.3000.9-alpha', source: 'auto' });
  });
});

describe('resolveAuthTimeoutMs (#353 — configurable first-boot init wait)', () => {
  const orig = process.env.WWEBJS_AUTH_TIMEOUT_MS;
  afterEach(() => {
    if (orig === undefined) delete process.env.WWEBJS_AUTH_TIMEOUT_MS;
    else process.env.WWEBJS_AUTH_TIMEOUT_MS = orig;
  });

  it('returns undefined (wwebjs default) when unset', () => {
    delete process.env.WWEBJS_AUTH_TIMEOUT_MS;
    expect(resolveAuthTimeoutMs()).toBeUndefined();
  });

  it('parses a positive integer milliseconds value', () => {
    process.env.WWEBJS_AUTH_TIMEOUT_MS = '120000';
    expect(resolveAuthTimeoutMs()).toBe(120000);
  });

  it('ignores non-positive-integer values (falls back to the default)', () => {
    for (const bad of ['', '  ', '0', '-5', '1.5', 'abc', '60s']) {
      process.env.WWEBJS_AUTH_TIMEOUT_MS = bad;
      expect(resolveAuthTimeoutMs()).toBeUndefined();
    }
  });

  it('ignores all-digit values that are not finite safe integers (falls back to the default)', () => {
    // A huge digit string coerces to Infinity; MAX_SAFE_INTEGER + 1 is a finite but unsafe integer.
    // Both pass the /^\d+$/ shape check, so without a numeric guard they would reach whatsapp-web.js
    // as an effectively unbounded inject wait.
    for (const bad of ['9'.repeat(352), String(Number.MAX_SAFE_INTEGER + 1)]) {
      process.env.WWEBJS_AUTH_TIMEOUT_MS = bad;
      expect(resolveAuthTimeoutMs()).toBeUndefined();
    }
  });

  it('accepts large but safe integer millisecond values', () => {
    process.env.WWEBJS_AUTH_TIMEOUT_MS = '600000';
    expect(resolveAuthTimeoutMs()).toBe(600000);
  });

  // The outer init deadline is a setTimeout, and Node fires any delay above 2^31-1 after 1 ms: every
  // start on either engine was then a 504. The auth value handed to whatsapp-web.js is held to the same limit,
  // since the library arms a Puppeteer timer with it (see auth-timeout-timer-ceiling.spec.ts).
  it('keeps the derived init deadline within what a Node timer can hold', () => {
    process.env.WWEBJS_AUTH_TIMEOUT_MS = '3000000000';
    expect(resolveAuthTimeoutMs()).toBe(2_147_483_647);
    expect(resolveEngineInitTimeoutMs()).toBe(2_147_483_647);
    process.env.WWEBJS_AUTH_TIMEOUT_MS = '600000';
    expect(resolveEngineInitTimeoutMs()).toBe(630000);
  });
});

describe('WhatsAppWebJsAdapter inbound media (MEDIA_DOWNLOAD_ENABLED=false)', () => {
  const ENV = 'MEDIA_DOWNLOAD_ENABLED';
  const orig = process.env[ENV];

  afterEach(() => {
    if (orig === undefined) delete process.env[ENV];
    else process.env[ENV] = orig;
  });

  it('skips the media download and emits the omitted marker when disabled', async () => {
    process.env[ENV] = 'false';

    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-media-test',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessage = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessage };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    const mockMsg = {
      id: { _serialized: 'MEDIA_OFF_1' },
      from: '628111@c.us',
      to: '628111@c.us',
      body: '',
      type: 'image',
      timestamp: 1700000050,
      fromMe: false,
      hasMedia: true,
      _data: { mimetype: 'image/png', size: 5000 },
      getContact: jest.fn().mockResolvedValue(null),
      hasQuotedMsg: false,
    };

    client.emit('message', mockMsg);
    await new Promise(r => setImmediate(r));

    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as {
      media?: { omitted?: boolean; mimetype?: string; sizeBytes?: number };
      type: string;
    };
    expect(msg.type).toBe('image');
    expect(msg.media).toBeDefined();
    expect(msg.media?.omitted).toBe(true);
    expect(msg.media?.mimetype).toBe('image/png');
    expect(msg.media?.sizeBytes).toBe(5000);
  });

  it('surfaces call detail on a live incoming call_log message (#494)', async () => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-call-test',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessage = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessage };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    const mockMsg = {
      id: { _serialized: 'CALL_1' },
      from: '628111@c.us',
      to: '628111@c.us',
      body: '',
      type: 'call_log',
      timestamp: 1700000060,
      fromMe: false,
      hasMedia: false,
      _data: { isVideoCall: true }, // no callDuration on an incoming call => missed
      getContact: jest.fn().mockResolvedValue(null),
      hasQuotedMsg: false,
    };

    client.emit('message', mockMsg);
    await new Promise(r => setImmediate(r));

    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { call?: { video: boolean; missed: boolean } };
    expect(msg.call).toEqual({ video: true, missed: true });
  });

  it('enriches an own-send (message_create) echo with the media payload', async () => {
    // buildIncomingMessageBase is sync and carries no media; without enrichment a phone-composed
    // image persists/renders as a bare 📎 marker. The echo must reuse the same capped download path
    // as the incoming handler, so the payload lands on the outgoing row.
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-echo-media',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageCreate = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageCreate };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    const mockMsg = {
      id: { _serialized: 'OWN_MEDIA_1' },
      from: '628123@c.us',
      to: '628111@c.us',
      body: '',
      type: 'image',
      timestamp: 1700000070,
      fromMe: true,
      hasMedia: true,
      _data: { mimetype: 'image/png', size: 3 },
      ...onPage(jest.fn().mockResolvedValue({ mimetype: 'image/png', data: 'QUJD', filename: 'a.png' })),
      getContact: jest.fn().mockResolvedValue(null),
      hasQuotedMsg: false,
    };

    client.emit('message_create', mockMsg);
    // The echo runs async (media download through the limiter) — flush the chain.
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    expect(onMessageCreate).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessageCreate.mock.calls[0][0] as {
      media?: { mimetype?: string; data?: string; omitted?: boolean };
    };
    expect(msg.media?.mimetype).toBe('image/png');
    expect(msg.media?.data).toBe('QUJD');
    expect(msg.media?.omitted).toBeUndefined();
  });

  it('carries the quote, the location and the call of an own message, as on a received one', async () => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-echo-content',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const evaluate = jest.fn().mockResolvedValue(true);
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageCreate = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageCreate };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    // The library's own Message over a page model, as its message_create hands it over.
    const { Message } = jest.requireActual<{ Message: new (client: unknown, model: unknown) => unknown }>(
      'whatsapp-web.js',
    );
    const own = (id: string, model: Record<string, unknown>): unknown =>
      new Message(client, {
        id: { _serialized: id, fromMe: true },
        from: { _serialized: '628123@c.us' },
        to: { _serialized: '628111@c.us' },
        t: 1700000072,
        ...model,
      });
    evaluate.mockResolvedValue({ id: { _serialized: 'Q1', fromMe: false }, type: 'chat', body: 'Which day?' });

    client.emit('message_create', own('OWN_REPLY', { type: 'chat', body: 'Friday', quotedMsg: { type: 'chat' } }));
    client.emit(
      'message_create',
      own('OWN_PLACE', { type: 'location', body: '/9j/', lat: -6.2, lng: 106.8, loc: 'Office\nJkt' }),
    );
    client.emit('message_create', own('OWN_CALL', { type: 'call_log', body: '', isVideoCall: true }));
    client.emit('message_create', own('OWN_NOWHERE', { type: 'location', body: '/9j/' }));
    await new Promise(r => setImmediate(r));

    const sent = new Map((onMessageCreate.mock.calls as Array<[IncomingMessage]>).map(([m]) => [m.id, m]));
    expect(sent.get('OWN_REPLY')).toMatchObject({ body: 'Friday', quotedMessage: { id: 'Q1', body: 'Which day?' } });
    expect(sent.get('OWN_PLACE')?.location).toEqual({
      latitude: -6.2,
      longitude: 106.8,
      description: 'Office\nJkt',
      address: 'Jkt',
      url: undefined,
    });
    expect(sent.get('OWN_CALL')?.call).toEqual({ video: true, missed: false });
    expect(sent.get('OWN_NOWHERE')).toMatchObject({ type: 'location' });
    expect(sent.get('OWN_NOWHERE')?.location).toBeUndefined();
  });

  it.each<[string, () => Promise<unknown>, boolean | undefined]>([
    ['flags an own message its AI agent wrote', () => Promise.resolve({ isBusiness: false }), true],
    [
      'does not flag what the page marked for a business that runs the agent',
      () => Promise.resolve({ isBusiness: true, businessProfile: { automatedType: '1p_partial' } }),
      undefined,
    ],
    [
      'hands over a marked own message unflagged when its recipient cannot be read',
      () => Promise.reject(new Error('x')),
      undefined,
    ],
  ])('%s', async (_case, recipient, flag) => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-echo-ai',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const getContactById = jest.fn().mockImplementation(recipient);
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
      getContactById,
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageCreate = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageCreate };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    const own = (id: string, bizBotType: string | null) => ({
      id: { _serialized: id },
      from: '628123@c.us',
      to: '628111@c.us',
      body: 'We open at nine.',
      type: 'chat',
      timestamp: 1700000074,
      fromMe: true,
      hasMedia: false,
      hasQuotedMsg: false,
      _data: { bizBotType },
    });

    client.emit('message_create', own('OWN_AI', 'biz_1p'));
    client.emit('message_create', own('OWN_TYPED', null));
    await new Promise(r => setImmediate(r));

    const sent = new Map((onMessageCreate.mock.calls as Array<[IncomingMessage]>).map(([m]) => [m.id, m]));
    expect(sent.get('OWN_AI')?.isAiGenerated).toBe(flag);
    expect(sent.get('OWN_TYPED')).not.toHaveProperty('isAiGenerated');
    expect(getContactById.mock.calls).toEqual([['628111@c.us']]);
  });

  it('hands over an own reply without its quote when the page cannot give it', async () => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-echo-quote-lost',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageCreate = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageCreate };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    client.emit('message_create', {
      id: { _serialized: 'OWN_REPLY_2' },
      from: '628123@c.us',
      to: '628111@c.us',
      body: 'Friday',
      type: 'chat',
      timestamp: 1700000073,
      fromMe: true,
      hasMedia: false,
      hasQuotedMsg: true,
      getQuotedMessage: jest.fn().mockRejectedValue(new Error('Evaluation failed')),
    });
    await new Promise(r => setImmediate(r));

    expect(onMessageCreate).toHaveBeenCalledTimes(1);
    const [message] = onMessageCreate.mock.calls[0] as [IncomingMessage];
    expect(message.body).toBe('Friday');
    expect(message).not.toHaveProperty('quotedMessage');
  });

  it('logs an own-send echo whose base cannot be built instead of dropping it silently', async () => {
    // The echo runs in an async function whose rejection holdWhileProcessing consumes, so an unreadable
    // `to` (a WhatsApp Web build renaming the field) vanished without a log line or the unhandled-rejection
    // metric. The incoming handler logs the same defect; the echo must too. It is not admitted either, since
    // its chat is unknown, so there is no ticket to settle.
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-echo-unreadable',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const logger = (adapter as unknown as { logger: { error: jest.Mock } }).logger;
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageCreate = jest.fn();
    const admitInbound = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageCreate, admitInbound };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    client.emit('message_create', {
      id: { _serialized: 'OWN_UNREADABLE_1' },
      from: '628123@c.us',
      to: undefined,
      body: '',
      type: 'chat',
      timestamp: 1700000074,
      fromMe: true,
      hasMedia: false,
      hasQuotedMsg: false,
    });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    expect(onMessageCreate).not.toHaveBeenCalled();
    expect(admitInbound).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('Error processing outgoing message', expect.stringContaining('endsWith'));
  });

  it('does not download the media of an own status post echo', async () => {
    // The echo consumer drops status posts, so the blob was fetched in full, held an inbound limiter
    // slot, and was thrown away.
    process.env[ENV] = 'true';
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-echo-status',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageCreate = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageCreate };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    const mockMsg = {
      id: { _serialized: 'OWN_STATUS_1' },
      from: '628123@c.us',
      to: 'status@broadcast',
      body: '',
      type: 'image',
      timestamp: 1700000072,
      fromMe: true,
      hasMedia: true,
      _data: { mimetype: 'image/png', size: 3 },
      ...onPage(jest.fn().mockResolvedValue({ mimetype: 'image/png', data: 'QUJD', filename: 'a.png' })),
      hasQuotedMsg: false,
    };

    client.emit('message_create', mockMsg);
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    expect(onMessageCreate).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    expect((onMessageCreate.mock.calls[0][0] as { isStatusBroadcast?: boolean }).isStatusBroadcast).toBe(true);
    expect(mockMsg.downloadMedia).not.toHaveBeenCalled();
  });

  it('emits the echo with the omitted marker when the own-send media download fails', async () => {
    // Pinned on: the disabled exit builds an identical marker, so an ambient 'false' would let this
    // pass without ever attempting a download. The describe's afterEach restores it.
    process.env[ENV] = 'true';

    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-echo-media-fail',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageCreate = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageCreate };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    const mockMsg = {
      id: { _serialized: 'OWN_MEDIA_2' },
      from: '628123@c.us',
      to: '628111@c.us',
      body: '',
      type: 'image',
      timestamp: 1700000071,
      fromMe: true,
      hasMedia: true,
      _data: { mimetype: 'image/png', size: 3 },
      ...onPage(jest.fn().mockRejectedValue(new Error('media gone'))),
      getContact: jest.fn().mockResolvedValue(null),
      hasQuotedMsg: false,
    };

    client.emit('message_create', mockMsg);
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    expect(onMessageCreate).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessageCreate.mock.calls[0][0] as { media?: unknown };
    // The failure is contained in capInboundMediaFor: the echo still fires, carrying the declared-only
    // marker so a consumer can tell "the image was lost" from "there was no image".
    expect(msg.media).toEqual({ mimetype: 'image/png', omitted: true, sizeBytes: 3 });
    expect(mockMsg.downloadMedia).toHaveBeenCalled(); // the disabled exit builds the same marker
  });

  it('emits the omitted marker when an inbound media download fails', async () => {
    // The received path guards its assignment with `if (capped)`, so it drops the field on its own if the
    // adapter ever stops returning an envelope. A webhook consumer filtering on hasMedia sees nothing then.
    process.env[ENV] = 'true';

    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-inbound-media-fail',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessage = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessage };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    const mockMsg = {
      id: { _serialized: 'IN_MEDIA_FAIL_1' },
      from: '628111@c.us',
      to: '628123@c.us',
      body: '',
      type: 'image',
      timestamp: 1700000080,
      fromMe: false,
      hasMedia: true,
      _data: { mimetype: 'image/jpeg', size: 2048 },
      // The minified page-side throw a WhatsApp Web build surfaces through Puppeteer.
      ...onPage(jest.fn().mockRejectedValue(new Error('t: t'))),
      getContact: jest.fn().mockResolvedValue(null),
      hasQuotedMsg: false,
    };

    client.emit('message', mockMsg);
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { media?: unknown; type?: string };
    expect(msg.type).toBe('image');
    expect(msg.media).toEqual({ mimetype: 'image/jpeg', omitted: true, sizeBytes: 2048 });
    expect(mockMsg.downloadMedia).toHaveBeenCalled(); // the disabled exit builds the same marker
  });
});

describe('WhatsAppWebJsAdapter chat_archived (chat.update)', () => {
  it('registers the chat events on the client it builds', () => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-chat-update-test',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { _serialized: 'me@c.us', user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onChatUpdate = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onChatUpdate };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();

    client.emit('chat_archived', { id: { _serialized: 'peer@c.us' }, isMuted: false, muteExpiration: 0 }, true, false);

    expect(onChatUpdate).toHaveBeenCalledWith({ chatId: 'peer@c.us', muted: false, archived: true });
  });
});

describe('WhatsAppWebJsAdapter vote_update (poll.vote)', () => {
  const wireVoteHandler = (): { onPollVote: jest.Mock; client: EventEmitter } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-vote-test',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { _serialized: 'me@c.us', user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onPollVote = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onPollVote };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    return { onPollVote, client };
  };

  // The shape `PollVote` builds: `voter` and `parentMsgKey` are raw page-context Wids, and
  // `parentMessage` a Message built from the poll creation message (or from nothing).
  const ownPoll = {
    id: { _serialized: 'true_peer@c.us_POLL1' },
    from: 'me@c.us',
    to: 'peer@c.us',
    fromMe: true,
    pollName: 'Did you finish the report?',
  };
  const vote = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    voter: { _serialized: 'peer@c.us' },
    selectedOptions: [{ name: 'Done', localId: 0 }],
    interractedAtTs: 1786000000123,
    parentMessage: ownPoll,
    parentMsgKey: { _serialized: 'true_peer@c.us_POLL1', remote: { _serialized: 'peer@c.us' } },
    ...overrides,
  });

  it('maps a vote on a poll the account sent to the neutral event', () => {
    const { onPollVote, client } = wireVoteHandler();

    client.emit('vote_update', vote());

    expect(onPollVote).toHaveBeenCalledWith({
      pollMessageId: 'true_peer@c.us_POLL1',
      chatId: 'peer@c.us',
      voterId: 'peer@c.us',
      selectedOptions: ['Done'],
      pollName: 'Did you finish the report?',
      timestamp: 1786000000,
      timestampMs: 1786000000123,
    });
  });

  it('takes the chat from the sender of a poll the account received in a group', () => {
    const { onPollVote, client } = wireVoteHandler();
    const groupPoll = { ...ownPoll, from: '120363000000000001@g.us', to: 'me@c.us', fromMe: false };

    client.emit('vote_update', vote({ parentMessage: groupPoll, voter: { _serialized: 'member@lid' } }));

    expect(onPollVote).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: '120363000000000001@g.us', voterId: 'member@lid' }),
    );
  });

  it('reports a cleared vote as an empty selection', () => {
    const { onPollVote, client } = wireVoteHandler();

    client.emit('vote_update', vote({ selectedOptions: [] }));

    expect(onPollVote).toHaveBeenCalledWith(expect.objectContaining({ selectedOptions: [] }));
  });

  it('falls back to the poll key for a cleared vote when WhatsApp Web no longer holds the poll', () => {
    const { onPollVote, client } = wireVoteHandler();

    // Without the creation message, PollVote builds an empty Message from the poll key alone.
    client.emit('vote_update', vote({ parentMessage: {}, selectedOptions: [], voter: { $1: 'peer@c.us' } }));

    const event = (onPollVote.mock.calls as Array<[Record<string, unknown>]>)[0][0];
    expect(event).toEqual({
      pollMessageId: 'true_peer@c.us_POLL1',
      chatId: 'peer@c.us',
      voterId: 'peer@c.us',
      selectedOptions: [],
      timestamp: 1786000000,
      timestampMs: 1786000000123,
    });
    expect(event).not.toHaveProperty('pollName');
  });

  it('skips a vote whose options WhatsApp Web cannot name, rather than reporting it as a cleared vote', () => {
    const { onPollVote, client } = wireVoteHandler();

    // Without the creation message PollVote keeps only local option ids, so the choice is unknown.
    client.emit(
      'vote_update',
      vote({ parentMessage: {}, selectedOptions: [{ name: undefined, localId: 1 }], voter: { $1: 'peer@c.us' } }),
    );

    expect(onPollVote).not.toHaveBeenCalled();
  });

  it('logs and drops a malformed vote instead of throwing into the client', () => {
    const { onPollVote, client } = wireVoteHandler();

    expect(() => client.emit('vote_update', null)).not.toThrow();
    expect(onPollVote).not.toHaveBeenCalled();
  });

  it('bounds option texts, option count, and poll name on vote_update', () => {
    const { onPollVote, client } = wireVoteHandler();
    const longOption = 'A'.repeat(1100);
    const longPollName = 'P'.repeat(1100);
    const selectedOptions = Array.from({ length: 35 }, (_, i) => ({
      name: i === 0 ? longOption : `Option ${i}`,
      localId: i,
    }));

    client.emit(
      'vote_update',
      vote({
        selectedOptions,
        parentMessage: { ...ownPoll, pollName: longPollName },
      }),
    );

    expect(onPollVote).toHaveBeenCalledTimes(1);
    const event = (onPollVote.mock.calls as Array<[Record<string, unknown>]>)[0][0];
    const bounded = event.selectedOptions as string[];
    expect(bounded).toHaveLength(32);
    expect(bounded[0]).toBe('A'.repeat(1024));
    expect(bounded[31]).toBe('Option 31');
    expect(event.pollName).toBe('P'.repeat(1024));
  });
});

describe('WhatsAppWebJsAdapter message_reaction (id resolution across WA Web builds)', () => {
  const wireReactionHandler = (): { onMessageReaction: jest.Mock; client: EventEmitter } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-reaction-test',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { _serialized: 'me@c.us', user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageReaction = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageReaction };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    return { onMessageReaction, client };
  };

  const reactionArg = (mock: jest.Mock): { messageId: string; chatId: string } => {
    const calls = mock.mock.calls as Array<[{ messageId: string; chatId: string }]>;
    return calls[0][0];
  };

  const emitReaction = (client: EventEmitter, msgId: unknown, key: object = { remote: 'peer@c.us' }): void => {
    client.emit('message_reaction', {
      msgId,
      id: key,
      reaction: '👍',
      senderId: 'peer@c.us',
    });
  };

  it('reads _serialized on a healthy WA Web build', () => {
    const { onMessageReaction, client } = wireReactionHandler();

    emitReaction(client, { _serialized: 'REACTED_MSG' });

    expect(reactionArg(onMessageReaction).messageId).toBe('REACTED_MSG');
  });

  it('falls back to $1 on a build that renamed _serialized (#747)', () => {
    const { onMessageReaction, client } = wireReactionHandler();

    // `Reaction` passes its keys straight through, so upstream's id normalization never reaches it —
    // this fallback is the only thing keeping reactions attributable on an affected build.
    emitReaction(client, { $1: 'REACTED_MSG_RENAMED' });

    expect(reactionArg(onMessageReaction).messageId).toBe('REACTED_MSG_RENAMED');
  });

  it('emits the empty no-id sentinel rather than undefined when neither field resolves', () => {
    const { onMessageReaction, client } = wireReactionHandler();

    emitReaction(client, {});

    // Never undefined: downstream looks the message up by this id, and TypeORM drops an undefined
    // condition from the where-clause — which would match an unrelated row.
    expect(reactionArg(onMessageReaction).messageId).toBe('');
  });

  // The reaction's key crosses the page boundary as JSON, so a chat id WhatsApp Web keeps as a Wid object arrives
  // as an object; downstream compares chatId as a string and publishes it in the message.reaction payload.
  it.each([
    ['a string', 'peer@c.us'],
    ['an object with _serialized', { _serialized: 'peer@c.us', user: 'peer', server: 'c.us' }],
    ['an object on a build that renamed _serialized (#747)', { $1: 'peer@c.us' }],
  ])('reads the chat id of a reaction whose remote arrives as %s', (_how, remote) => {
    const { onMessageReaction, client } = wireReactionHandler();

    emitReaction(client, { _serialized: 'REACTED_MSG' }, { remote });

    expect(reactionArg(onMessageReaction).chatId).toBe('peer@c.us');
  });

  it.each([
    ['missing', {}],
    ['an object with no readable id', { remote: {} }],
  ])('emits the empty chat id, never undefined or an object, when the remote is %s', (_how, key) => {
    const { onMessageReaction, client } = wireReactionHandler();

    emitReaction(client, { _serialized: 'REACTED_MSG' }, key);

    expect(reactionArg(onMessageReaction).chatId).toBe('');
  });
});

describe('WhatsAppWebJsAdapter message_revoke_everyone (forwards the original deleted id as revokedId)', () => {
  const wireRevokeHandler = (): { onMessageRevoked: jest.Mock; client: EventEmitter } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-revoke-test',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { _serialized: 'me@c.us', user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageRevoked = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageRevoked };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    return { onMessageRevoked, client };
  };

  it('emits revokedId from `before` (the original) distinct from `id` (the revocation notification)', () => {
    const { onMessageRevoked, client } = wireRevokeHandler();

    client.emit(
      'message_revoke_everyone',
      { id: { _serialized: 'REVOKE_NOTIF' }, from: 'peer@c.us', to: 'me@c.us', timestamp: 1700000070 },
      { id: { _serialized: 'ORIGINAL_MSG' } },
    );

    expect(onMessageRevoked).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const revoked = onMessageRevoked.mock.calls[0][0] as {
      id: string;
      revokedId?: string;
      chatId: string;
      type: string;
      body: string;
    };
    expect(revoked.id).toBe('REVOKE_NOTIF');
    expect(revoked.revokedId).toBe('ORIGINAL_MSG');
    expect(revoked.chatId).toBe('peer@c.us'); // incoming: chatId is the peer, not self
    expect(revoked.type).toBe('revoked');
    expect(revoked.body).toBe('');
  });

  it('leaves revokedId undefined when neither the notification nor `before` names the original', () => {
    const { onMessageRevoked, client } = wireRevokeHandler();

    client.emit(
      'message_revoke_everyone',
      { id: { _serialized: 'REVOKE_NOTIF_2' }, from: 'peer@c.us', to: 'me@c.us', timestamp: 1700000071 },
      undefined,
    );

    expect(onMessageRevoked).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const revoked = onMessageRevoked.mock.calls[0][0] as { id: string; revokedId?: string };
    expect(revoked.id).toBe('REVOKE_NOTIF_2');
    expect(revoked.revokedId).toBeUndefined();
  });

  it('reads renamed `$1` ids on both sides (#747)', () => {
    // `revokedId` needs this even on a patched tree: Client.js overwrites the normalized id with a raw
    // spread of `protocolMessageKey`, which neither normalization layer touches. Losing it strands the
    // revocation — the UPDATE matches no row and the deleted body stays in the DB.
    const { onMessageRevoked, client } = wireRevokeHandler();

    client.emit(
      'message_revoke_everyone',
      { id: { $1: 'REVOKE_NOTIF_RENAMED' }, from: 'peer@c.us', to: 'me@c.us', timestamp: 1700000072 },
      { id: { $1: 'ORIGINAL_RENAMED' } },
    );

    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const revoked = onMessageRevoked.mock.calls[0][0] as { id: string; revokedId?: string };
    expect(revoked.id).toBe('REVOKE_NOTIF_RENAMED');
    expect(revoked.revokedId).toBe('ORIGINAL_RENAMED');
  });
});

describe('WhatsAppWebJsAdapter message_edit', () => {
  const wireEditHandler = (): { onMessageEdited: jest.Mock; client: EventEmitter } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-edit-test',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { _serialized: 'me@c.us', user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageEdited = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageEdited };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    return { onMessageEdited, client };
  };

  // The client emits `new Message(client, model)` with the model serialized inside WhatsApp Web's change:body or
  // change:caption handler, so it holds the values after the change (Client.js, onEditMessageEvent). Built here
  // with the real structure, whose `body` is the caption of a message with a file and the body attribute otherwise.
  const WwebjsMessage = jest.requireActual<{ Message: new (client: unknown, data: object) => unknown }>(
    'whatsapp-web.js',
  ).Message;
  const changed = (client: EventEmitter, model: Record<string, unknown>, newBody: unknown, prevBody: unknown): void => {
    client.emit(
      'message_edit',
      new WwebjsMessage(client, {
        id: { id: 'EDIT1', remote: 'peer@c.us', fromMe: false, _serialized: 'false_peer@c.us_EDIT1' },
        from: 'peer@c.us',
        to: 'me@c.us',
        t: 1700000080,
        ...model,
      }),
      newBody,
      prevBody,
    );
  };
  const editedBodies = (onMessageEdited: jest.Mock): string[] =>
    (onMessageEdited.mock.calls as Array<[EditedMessage]>).map(([edit]) => edit.body);
  const THUMB = '/9j/4AAQSkZJRgABAQAAAQABAAD';

  it('emits onMessageEdited with the new body and mapped fields', () => {
    const { onMessageEdited, client } = wireEditHandler();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1700000089123);

    try {
      client.emit(
        'message_edit',
        new WwebjsMessage(client, {
          id: { id: 'MSG_EDIT_1', remote: 'peer@c.us', fromMe: false, _serialized: 'MSG_EDIT_1' },
          from: 'peer@c.us',
          to: 'me@c.us',
          author: 'peer@c.us',
          body: 'Edited new text',
          type: 'chat',
          mentionedJidList: ['mentioned@c.us'],
          t: 1700000080,
        }),
        'Edited new text',
        'Old text',
      );
    } finally {
      now.mockRestore();
    }

    expect(onMessageEdited).toHaveBeenCalledTimes(1);
    const calls = onMessageEdited.mock.calls as Array<[EditedMessage]>;
    expect(calls[0][0]).toEqual({
      messageId: 'MSG_EDIT_1',
      chatId: 'peer@c.us',
      body: 'Edited new text',
      senderId: 'peer@c.us',
      from: 'peer@c.us',
      to: 'me@c.us',
      fromMe: false,
      isGroup: false,
      type: 'text',
      hasMedia: false,
      author: 'peer@c.us',
      mentionedIds: ['mentioned@c.us'],
      timestamp: 1700000089,
    });
  });

  it.each([
    ['author', { author: '159442138038327:12@lid' }, '159442138038327@lid'],
    ['sender, with no author,', {}, undefined],
  ])('names the account as the sender of an own edit whose %s is another of its devices', (_, authored, author) => {
    const { onMessageEdited, client } = wireEditHandler();
    client.emit(
      'message_edit',
      new WwebjsMessage(client, {
        id: { id: 'MSG_EDIT_2', remote: 'peer@lid', fromMe: true, _serialized: 'MSG_EDIT_2' },
        from: '159442138038327:12@lid',
        to: 'peer@lid',
        ...authored,
        body: 'Edited new text',
        type: 'chat',
        t: 1700000080,
      }),
      'Edited new text',
      'Old text',
    );

    const [[edit]] = onMessageEdited.mock.calls as Array<[EditedMessage]>;
    expect(edit).toEqual(
      expect.objectContaining({ chatId: 'peer@lid', senderId: '159442138038327@lid', from: '159442138038327@lid' }),
    );
    expect(edit.author).toBe(author);
  });

  it('emits the new caption of a media message whose caption changed', () => {
    const { onMessageEdited, client } = wireEditHandler();
    changed(
      client,
      { type: 'image', body: THUMB, caption: 'new caption', directPath: '/v/t62/1', mimetype: 'image/jpeg' },
      'new caption',
      'old caption',
    );

    expect(editedBodies(onMessageEdited)).toEqual(['new caption']);
    const [[edit]] = onMessageEdited.mock.calls as Array<[EditedMessage]>;
    expect(edit).toEqual(expect.objectContaining({ type: 'image', hasMedia: true }));
  });

  it.each([
    ['the thumbnail of a captioned image', { type: 'image', caption: 'cap', directPath: '/v/t62/1' }],
    [
      'the thumbnail of a forwarded video',
      { type: 'video', caption: 'cap', directPath: '/v/t62/2', isForwarded: true },
    ],
    ['the thumbnail of an image without a caption', { type: 'image', directPath: '/v/t62/3' }],
  ])('emits nothing when only %s changed', (_what, model) => {
    const { onMessageEdited, client } = wireEditHandler();
    changed(client, { ...model, body: `${THUMB}new` }, `${THUMB}new`, `${THUMB}old`);

    expect(onMessageEdited).not.toHaveBeenCalled();
  });

  it.each([
    ['location preview', { type: 'location', body: `${THUMB}new`, lat: 1, lng: 2 }],
    ['contact card', { type: 'vcard', body: 'BEGIN:VCARD' }],
  ])('emits nothing for a changed %s, which no user edits', (_what, model) => {
    const { onMessageEdited, client } = wireEditHandler();
    changed(client, model, model.body, `${THUMB}old`);

    expect(onMessageEdited).not.toHaveBeenCalled();
  });

  it('emits nothing for a changed caption attribute of a text message, which shows its body', () => {
    const { onMessageEdited, client } = wireEditHandler();
    changed(client, { type: 'chat', body: 'hello', caption: 'stray' }, 'stray', undefined);

    expect(onMessageEdited).not.toHaveBeenCalled();
  });

  it('emits the new caption, and no new thumbnail, of a media message WhatsApp Web holds no file for', () => {
    const { onMessageEdited, client } = wireEditHandler();
    changed(client, { type: 'image', body: `${THUMB}new`, caption: 'cap' }, `${THUMB}new`, `${THUMB}old`);
    changed(client, { type: 'image', body: `${THUMB}new` }, `${THUMB}new`, `${THUMB}old`);
    expect(onMessageEdited).not.toHaveBeenCalled();

    changed(client, { type: 'image', body: THUMB, caption: 'new caption' }, 'new caption', 'cap');
    expect(editedBodies(onMessageEdited)).toEqual(['new caption']);
    const [[edit]] = onMessageEdited.mock.calls as Array<[EditedMessage]>;
    expect(edit).toEqual(expect.objectContaining({ type: 'image', hasMedia: false }));
  });

  it('emits the text of a product whose text changed, not the name of the product', () => {
    const { onMessageEdited, client } = wireEditHandler();
    const product = { type: 'product', body: THUMB, title: 'Blue mug', directPath: '/v/t62/4' };
    changed(client, { ...product, caption: 'now cheaper' }, 'now cheaper', 'cheap');

    expect(editedBodies(onMessageEdited)).toEqual(['now cheaper']);
  });
});

describe('WhatsAppWebJsAdapter group notifications (group_join / group_leave / group_update)', () => {
  const wireGroupHandler = (): { onGroupEvent: jest.Mock; client: EventEmitter } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-group-test',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { _serialized: 'me@c.us', user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onGroupEvent = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onGroupEvent };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    return { onGroupEvent, client };
  };

  const groupArg = (mock: jest.Mock): GroupEvent => {
    const calls = mock.mock.calls as Array<[GroupEvent]>;
    return calls[0][0];
  };

  it('maps group_join to a neutral join GroupEvent with the notification timestamp', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    client.emit('group_join', {
      id: { _serialized: 'NOTIF_JOIN' },
      chatId: '120363@g.us',
      author: 'admin@c.us',
      recipientIds: ['628111@c.us', '628222@c.us'],
      body: '',
      timestamp: 1700000100,
      type: 'add',
    });

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    // wwebjs ids are already neutral (@c.us/@g.us): they pass through untranslated. A join
    // carries no metadata delta, so `changes` stays absent (kind is carried by the event name).
    expect(groupArg(onGroupEvent)).toEqual({
      kind: 'join',
      groupId: '120363@g.us',
      actorId: 'admin@c.us',
      participantIds: ['628111@c.us', '628222@c.us'],
      timestamp: 1700000100,
    });
  });

  it('maps group_leave to a neutral leave GroupEvent', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    client.emit('group_leave', {
      id: { _serialized: 'NOTIF_LEAVE' },
      chatId: '120363@g.us',
      author: 'admin@c.us',
      recipientIds: ['628111@c.us'],
      body: '',
      timestamp: 1700000200,
      type: 'remove',
    });

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(groupArg(onGroupEvent)).toEqual({
      kind: 'leave',
      groupId: '120363@g.us',
      actorId: 'admin@c.us',
      participantIds: ['628111@c.us'],
      timestamp: 1700000200,
    });
  });

  it('maps group_membership_request to a join_request GroupEvent, with the author as the requester', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    // Upstream documents chatId/author/timestamp for this event (the `group_membership_request` event of Client.js); a
    // self-request carries no recipients, so the author IS the user asking to join.
    client.emit('group_membership_request', {
      id: { _serialized: 'NOTIF_REQ' },
      chatId: '120363@g.us',
      author: '628111@c.us',
      recipientIds: [],
      body: '',
      timestamp: 1700000300,
      type: 'membership_approval_request',
    });

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(groupArg(onGroupEvent)).toEqual({
      kind: 'join_request',
      groupId: '120363@g.us',
      actorId: '628111@c.us',
      participantIds: ['628111@c.us'],
      timestamp: 1700000300,
    });
  });

  it('reports recipientIds as the requested users when present (a non-admin add request)', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    client.emit('group_membership_request', {
      id: { _serialized: 'NOTIF_REQ2' },
      chatId: '120363@g.us',
      author: '628111@c.us',
      recipientIds: ['628222@c.us'],
      body: '',
      timestamp: 1700000400,
      type: 'membership_approval_request',
    });

    expect(groupArg(onGroupEvent)).toEqual({
      kind: 'join_request',
      groupId: '120363@g.us',
      actorId: '628111@c.us',
      participantIds: ['628222@c.us'],
      timestamp: 1700000400,
    });
  });

  it('drops a membership request that names no requester at all — nothing addressable to report', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    client.emit('group_membership_request', {
      id: { _serialized: 'NOTIF_REQ3' },
      chatId: '120363@g.us',
      recipientIds: [],
      body: '',
      timestamp: 1700000500,
      type: 'membership_approval_request',
    });

    expect(onGroupEvent).not.toHaveBeenCalled();
  });

  it('omits actorId when the notification has no author', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    client.emit('group_join', {
      id: { _serialized: 'NOTIF_NOAUTHOR' },
      chatId: '120363@g.us',
      author: '',
      recipientIds: ['628111@c.us'],
      body: '',
      timestamp: 1700000250,
      type: 'invite',
    });

    expect(groupArg(onGroupEvent).actorId).toBeUndefined();
  });

  it('falls back to receipt time when the notification carries no usable timestamp', () => {
    const { onGroupEvent, client } = wireGroupHandler();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1700000300123);

    try {
      client.emit('group_join', {
        id: { _serialized: 'NOTIF_NOTS' },
        chatId: '120363@g.us',
        author: 'admin@c.us',
        recipientIds: ['628111@c.us'],
        body: '',
        type: 'add',
      });
    } finally {
      now.mockRestore();
    }

    expect(groupArg(onGroupEvent).timestamp).toBe(1700000300);
  });

  it('coerces $1-renamed recipientIds entries (#747) and drops unreadable ones', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    client.emit('group_join', {
      id: { _serialized: 'NOTIF_RENAMED' },
      chatId: '120363@g.us',
      author: 'admin@c.us',
      // GroupNotification._patch assigns data.recipients straight through, outside upstream's id
      // normalization — a renamed WA Web build hands us raw id objects here.
      recipientIds: [{ $1: '628111@c.us' }, { _serialized: '628222@c.us' }, { someFutureName: 'x' }, '628333@c.us'],
      body: '',
      timestamp: 1700000400,
      type: 'add',
    });

    expect(groupArg(onGroupEvent).participantIds).toEqual(['628111@c.us', '628222@c.us', '628333@c.us']);
  });

  it('maps group_update subject/description bodies into the changes delta', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    client.emit('group_update', {
      id: { _serialized: 'NOTIF_SUBJ' },
      chatId: '120363@g.us',
      author: 'admin@c.us',
      recipientIds: [],
      body: 'New group name',
      timestamp: 1700000500,
      type: 'subject',
    });
    client.emit('group_update', {
      id: { _serialized: 'NOTIF_DESC' },
      chatId: '120363@g.us',
      author: 'admin@c.us',
      recipientIds: [],
      body: 'New description',
      timestamp: 1700000501,
      type: 'description',
    });

    const calls = onGroupEvent.mock.calls as Array<[GroupEvent]>;
    expect(calls[0][0]).toMatchObject({ kind: 'update', changes: { subject: 'New group name' } });
    expect(calls[1][0]).toMatchObject({ kind: 'update', changes: { description: 'New description' } });
  });

  it('maps group_update announce/restrict on-off bodies to the neutral booleans', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    client.emit('group_update', {
      id: { _serialized: 'NOTIF_ANNOUNCE' },
      chatId: '120363@g.us',
      author: 'admin@c.us',
      recipientIds: [],
      body: 'on',
      timestamp: 1700000600,
      type: 'announce',
    });
    client.emit('group_update', {
      id: { _serialized: 'NOTIF_RESTRICT' },
      chatId: '120363@g.us',
      author: 'admin@c.us',
      recipientIds: [],
      body: 'off',
      timestamp: 1700000601,
      type: 'restrict',
    });

    const calls = onGroupEvent.mock.calls as Array<[GroupEvent]>;
    expect(calls[0][0].changes).toEqual({ announce: true });
    expect(calls[1][0].changes).toEqual({ locked: false });
  });

  it('still emits an update with empty changes when the subtype is uninterpretable (picture)', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    client.emit('group_update', {
      id: { _serialized: 'NOTIF_PIC' },
      chatId: '120363@g.us',
      author: 'admin@c.us',
      recipientIds: [],
      body: '',
      timestamp: 1700000700,
      type: 'picture',
    });

    // Never dropped silently: the occurrence reaches consumers, just without guessed fields.
    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(groupArg(onGroupEvent)).toMatchObject({ kind: 'update', groupId: '120363@g.us', changes: {} });
  });

  it('emits a join with empty participantIds when recipientIds is missing (malformed payload)', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    expect(() =>
      client.emit('group_join', {
        id: { _serialized: 'NOTIF_MALFORMED' },
        chatId: '120363@g.us',
        author: 'admin@c.us',
        body: '',
        timestamp: 1700000800,
        type: 'add',
      }),
    ).not.toThrow();

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(groupArg(onGroupEvent).participantIds).toEqual([]);
  });

  it('logs and drops a null notification instead of throwing into the client emitter', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    expect(() => client.emit('group_update', null)).not.toThrow();
    expect(onGroupEvent).not.toHaveBeenCalled();
  });

  it('drops a notification without a chatId before building the payload', () => {
    const { onGroupEvent, client } = wireGroupHandler();

    client.emit('group_join', {
      id: { _serialized: 'NOTIF_NOCHAT' },
      author: 'admin@c.us',
      recipientIds: ['628111@c.us'],
      body: '',
      timestamp: 1700000900,
      type: 'add',
    });

    expect(onGroupEvent).not.toHaveBeenCalled();
  });
});

describe('WhatsAppWebJsAdapter call event + rejectCall', () => {
  const wireCallHandler = (): { adapter: WhatsAppWebJsAdapter; onCall: jest.Mock; client: EventEmitter } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-call-test',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { _serialized: 'me@c.us', user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
      destroy: jest.fn().mockResolvedValue(undefined),
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onCall = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onCall };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    return { adapter, onCall, client };
  };

  const liveCall = (over: Record<string, unknown> = {}) => ({
    id: 'CALL1',
    from: '628111@c.us',
    timestamp: 1700000200,
    isVideo: false,
    isGroup: false,
    fromMe: false,
    canHandleLocally: false,
    webClientShouldHandle: false,
    participants: {},
    reject: jest.fn().mockResolvedValue(undefined),
    ...over,
  });

  const firstCallEvent = (mock: jest.Mock): IncomingCallEvent => {
    const calls = mock.mock.calls as Array<[IncomingCallEvent]>;
    if (!calls[0]) throw new Error('Expected a call event');
    return calls[0][0];
  };

  it('maps the call event to a neutral IncomingCallEvent', () => {
    const { onCall, client } = wireCallHandler();

    client.emit('call', liveCall({ isVideo: true }));

    expect(onCall).toHaveBeenCalledTimes(1);
    expect(firstCallEvent(onCall)).toEqual({
      callId: 'CALL1',
      from: '628111@c.us',
      isVideo: true,
      isGroup: false,
      timestamp: 1700000200,
    });
  });

  it('skips own-account (fromMe) calls — they are outgoing, not incoming', () => {
    const { onCall, client } = wireCallHandler();

    client.emit('call', liveCall({ fromMe: true }));

    expect(onCall).not.toHaveBeenCalled();
  });

  // The upstream handler is driven by a patched internalCallMap.set(), which fires on every write
  // to that map rather than only on insertion, so the same ringing call reaches the adapter more
  // than once.
  it('emits once per call id even when the same call is signalled repeatedly', () => {
    const { onCall, client } = wireCallHandler();

    client.emit('call', liveCall());
    client.emit('call', liveCall());
    client.emit('call', liveCall());

    expect(onCall).toHaveBeenCalledTimes(1);
  });

  it('still emits for a genuinely different call id', () => {
    const { onCall, client } = wireCallHandler();

    client.emit('call', liveCall({ id: 'CALL1' }));
    client.emit('call', liveCall({ id: 'CALL2' }));

    expect(onCall).toHaveBeenCalledTimes(2);
  });

  // Discriminating on the REFRESH specifically: the second signal lands 90s in, so the entry is
  // only expired at 150s if its expiry was never extended. LIVE_CALL_TTL_MS is 120s.
  it('a repeat keeps the call cached from the latest signal, so it is not announced again', () => {
    jest.useFakeTimers();
    try {
      const { onCall, client } = wireCallHandler();

      client.emit('call', liveCall());
      jest.advanceTimersByTime(90_000);
      client.emit('call', liveCall());
      jest.advanceTimersByTime(60_000); // 150s after the first signal, 60s after the second
      client.emit('call', liveCall());

      expect(onCall).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('announces the same call id again once its entry expired with no repeat', () => {
    jest.useFakeTimers();
    try {
      const { onCall, client } = wireCallHandler();

      client.emit('call', liveCall());
      jest.advanceTimersByTime(150_000);
      client.emit('call', liveCall());

      expect(onCall).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([{ id: '' }, { id: undefined }, { from: '' }, { from: undefined }, null])(
    'drops a malformed call (%o): nothing emitted, nothing cached',
    malformed => {
      const { onCall, client } = wireCallHandler();

      client.emit('call', malformed === null ? null : liveCall(malformed));
      expect(onCall).not.toHaveBeenCalled();

      // Nothing cached: a well-formed call with the same id is still announced.
      client.emit('call', liveCall());
      expect(onCall).toHaveBeenCalledTimes(1);
    },
  );

  it('drops a call arriving during teardown', () => {
    const { adapter, onCall, client } = wireCallHandler();
    (adapter as unknown as { tearingDown: boolean }).tearingDown = true;

    client.emit('call', liveCall());

    expect(onCall).not.toHaveBeenCalled();
  });

  // A whatsapp-web.js rejection resolved while the caller's phone kept ringing, so the adapter refuses,
  // even for a ringing call, instead of reporting a rejection that did not stop the call.
  it('rejectCall answers EngineNotSupportedError and never calls Call.reject()', async () => {
    const { adapter, client } = wireCallHandler();
    const call = liveCall();
    client.emit('call', call);

    const err: unknown = await adapter.rejectCall('CALL1').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EngineNotSupportedError);
    expect((err as EngineNotSupportedError).getStatus()).toBe(501);
    expect(call.reject).not.toHaveBeenCalled();
  });

  it('teardown clears the ringing call cache', async () => {
    const { adapter, client } = wireCallHandler();
    client.emit('call', liveCall());
    const cache = (adapter as unknown as { calls: WwebjsCalls }).calls.liveCalls;
    expect(cache.has('CALL1')).toBe(true);

    await adapter.disconnect();

    expect(cache.size).toBe(0);
  });

  it('logs and drops a malformed call instead of throwing into the client emitter', () => {
    const { onCall, client } = wireCallHandler();

    expect(() => client.emit('call', null)).not.toThrow();
    expect(onCall).not.toHaveBeenCalled();
  });
});

describe('outbound mentions (#530)', () => {
  const ready = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  const sentMessage = { id: { _serialized: 'OUT1' }, timestamp: 1700000001 };

  it('sendTextMessage forwards mentions as a wwebjs option (WIDs pass through)', async () => {
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ sendMessage }).sendTextMessage('120@g.us', 'hi @62811', ['62811@c.us']);
    expect(sendMessage).toHaveBeenCalledWith('120@g.us', 'hi @62811', { mentions: ['62811@c.us'] });
  });

  it('sendTextMessage sends no options object when there are no mentions (no behavior change)', async () => {
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ sendMessage }).sendTextMessage('120@g.us', 'plain');
    expect(sendMessage).toHaveBeenCalledWith('120@g.us', 'plain');
  });

  it('sendImageMessage forwards media.mentions alongside the caption', async () => {
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ sendMessage }).sendImageMessage('120@g.us', {
      mimetype: 'image/png',
      data: Buffer.from([1]).toString('base64'),
      caption: 'look @62811',
      mentions: ['62811@c.us'],
    });
    expect(sendMessage).toHaveBeenCalledWith(
      '120@g.us',
      expect.anything(),
      expect.objectContaining({ caption: 'look @62811', mentions: ['62811@c.us'] }),
    );
  });
});

describe('outbound voice note (PTT)', () => {
  const ready = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  const sentMessage = { id: { _serialized: 'OUT1' }, timestamp: 1700000001 };

  it('sendAudioMessage with ptt passes sendAudioAsVoice:true', async () => {
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ sendMessage }).sendAudioMessage('628123456789@c.us', {
      mimetype: 'audio/ogg; codecs=opus',
      data: Buffer.from([1]).toString('base64'),
      ptt: true,
    });
    expect(sendMessage).toHaveBeenCalledWith(
      '628123456789@c.us',
      expect.anything(),
      expect.objectContaining({ sendAudioAsVoice: true }),
    );
  });

  it('sendAudioMessage without ptt passes no sendAudioAsVoice option', async () => {
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ sendMessage }).sendAudioMessage('628123456789@c.us', {
      mimetype: 'audio/mpeg',
      data: Buffer.from([1]).toString('base64'),
    });
    expect(sendMessage).toHaveBeenCalledWith(
      '628123456789@c.us',
      expect.anything(),
      expect.not.objectContaining({ sendAudioAsVoice: true }),
    );
  });
});

describe('outbound document mode (#989)', () => {
  const ready = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  const sentMessage = { id: { _serialized: 'OUT1' }, timestamp: 1700000001 };
  const bytes = Buffer.from([1]).toString('base64');

  // The regression itself: an image mimetype is exactly what WA Web would reclassify into a photo
  // bubble, so the flag — not the mimetype — has to decide that this is a document.
  it('sendDocumentMessage forces sendMediaAsDocument even for an image mimetype', async () => {
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ sendMessage }).sendDocumentMessage('628123456789@c.us', {
      mimetype: 'image/png',
      data: bytes,
      filename: 'chart.png',
    });
    expect(sendMessage).toHaveBeenCalledWith(
      '628123456789@c.us',
      expect.objectContaining({ mimetype: 'image/png', filename: 'chart.png' }),
      expect.objectContaining({ sendMediaAsDocument: true }),
    );
  });

  // whatsapp-web.js returns null for ANY @broadcast recipient once the flag is set, and a null send
  // throws — so these two must keep taking the unflagged path.
  it.each(['status@broadcast', '1234567890@broadcast'])('withholds sendMediaAsDocument for %s', async chatId => {
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ sendMessage }).sendDocumentMessage(chatId, {
      mimetype: 'application/pdf',
      data: bytes,
      filename: 'report.pdf',
    });
    expect(sendMessage).toHaveBeenCalledWith(
      chatId,
      expect.anything(),
      expect.not.objectContaining({ sendMediaAsDocument: true }),
    );
  });

  it('defaults a nameless document to "file" (WA Web would otherwise label it "undefined")', async () => {
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ sendMessage }).sendDocumentMessage('628123456789@c.us', { mimetype: 'application/pdf', data: bytes });
    expect(sendMessage).toHaveBeenCalledWith(
      '628123456789@c.us',
      expect.objectContaining({ filename: 'file' }),
      expect.objectContaining({ sendMediaAsDocument: true }),
    );
  });

  it('leaves the other media senders off the document path', async () => {
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ sendMessage }).sendImageMessage('628123456789@c.us', { mimetype: 'image/png', data: bytes });
    expect(sendMessage).toHaveBeenCalledWith('628123456789@c.us', expect.anything(), { caption: undefined });
  });

  // A URL fetch can only describe the bytes from the response — content-type and the URL basename —
  // so it used to overwrite whatever the request actually said. The caller knows better.
  describe('remote-URL sends honour the metadata the caller declared', () => {
    const remoteResponse = (headers: Record<string, string>) => ({
      ok: true,
      status: 200,
      headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
      body: {
        getReader: () => {
          let done = false;
          return {
            read: () =>
              done
                ? Promise.resolve({ done: true, value: undefined })
                : ((done = true), Promise.resolve({ done: false, value: new Uint8Array([1, 2]) })),
            cancel: () => Promise.resolve(),
          };
        },
        cancel: () => Promise.resolve(),
      },
    });

    beforeEach(() => {
      (undiciFetch as jest.Mock).mockReset();
      process.env.SSRF_ALLOWED_HOSTS = 'files.example.com';
    });
    afterEach(() => {
      (undiciFetch as jest.Mock).mockReset();
      delete process.env.SSRF_ALLOWED_HOSTS;
    });

    it('prefers the declared mimetype and filename over what the response advertised', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': 'image/jpeg' }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage }).sendDocumentMessage('628123456789@c.us', {
        mimetype: 'application/pdf',
        filename: 'report.pdf',
        data: 'https://files.example.com/generated',
      });

      expect(sendMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ mimetype: 'application/pdf', filename: 'report.pdf' }),
        expect.objectContaining({ sendMediaAsDocument: true }),
      );
    });

    it('passes a sticker tag list through the same options bag as any other media send', async () => {
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage }).sendStickerMessage('120363@g.us', {
        mimetype: 'image/webp',
        data: Buffer.from([1]).toString('base64'),
        mentions: ['62811@c.us'],
      });

      expect(sendMessage).toHaveBeenCalledWith(
        '120363@g.us',
        expect.anything(),
        expect.objectContaining({ sendMediaAsSticker: true, mentions: ['62811@c.us'] }),
      );

      // Control: without a list the options bag must not gain a mentions key at all, or every untagged
      // sticker send changes shape.
      sendMessage.mockClear();
      await ready({ sendMessage }).sendStickerMessage('120363@g.us', {
        mimetype: 'image/webp',
        data: Buffer.from([1]).toString('base64'),
        mentions: [],
      });
      const [, , opts] = sendMessage.mock.calls[0] as [string, unknown, Record<string, unknown>];
      expect(Object.keys(opts)).not.toContain('mentions');
    });

    // A sticker's mimetype is an instruction, not a label: whatsapp-web.js returns the media
    // unconverted once it reads as webp, so trusting a declared image/webp over bytes that are not
    // webp ships raw bytes as a sticker. The response saw the bytes; the caller did not.
    it('keeps the fetched type for a sticker, where the mimetype selects the conversion', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': 'image/png' }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage }).sendStickerMessage('628123456789@c.us', {
        mimetype: 'image/webp',
        data: 'https://files.example.com/not-really-a-webp',
      });

      expect(sendMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ mimetype: 'image/png' }),
        expect.objectContaining({ sendMediaAsSticker: true }),
      );
    });

    // A specific fetched image/video MIME stays authoritative — a host that actually says
    // image/jpeg for the bytes is trusted over a caller that just guessed. Here the declared type
    // is itself a convertible image type, yet the fetched type still wins.
    it('keeps the fetched type for a sticker even when the declared type is also convertible', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': 'image/jpeg' }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage }).sendStickerMessage('628123456789@c.us', {
        mimetype: 'image/png',
        data: 'https://files.example.com/actually-a-jpeg',
      });

      expect(sendMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ mimetype: 'image/jpeg' }),
        expect.objectContaining({ sendMediaAsSticker: true }),
      );
    });

    // Regression guard: when the fetched MIME says nothing useful (no Content-Type, blank, or the
    // octet-stream placeholder — including mixed case), the caller's declared convertible image/video
    // MIME must survive, canonicalized to lowercased/param-stripped. Otherwise whatsapp-web.js rejects
    // the format before it ever runs the sticker conversion.
    it.each<[string, string, string, string]>([
      ['declared image type for a sticker survives a missing Content-Type', '', 'image/png', 'image/png'],
      ['declared image type for a sticker survives a blank Content-Type', '   ', 'image/png', 'image/png'],
      [
        'declared image type for a sticker survives application/octet-stream',
        'application/octet-stream',
        'image/png',
        'image/png',
      ],
      [
        'declared image type for a sticker survives Application/Octet-Stream (mixed case)',
        'Application/Octet-Stream',
        'Image/PNG',
        'image/png',
      ],
      [
        'declared image type for a sticker survives a parameterised octet-stream',
        'application/octet-stream; charset=binary',
        'image/png',
        'image/png',
      ],
      [
        'declared image type for a sticker survives binary/octet-stream',
        'binary/octet-stream',
        'image/png',
        'image/png',
      ],
    ])('%s', async (_name, fetchedContentType, declaredMimetype, expectedMimetype) => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': fetchedContentType }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage }).sendStickerMessage('628123456789@c.us', {
        mimetype: declaredMimetype,
        data: 'https://files.example.com/sticker-source',
      });

      expect(sendMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ mimetype: expectedMimetype }),
        expect.objectContaining({ sendMediaAsSticker: true }),
      );
    });

    it('declared video type for a sticker survives a missing Content-Type and converts to webp before send', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': '' }));
      const convertSpy = jest
        .spyOn(ffmpegModule, 'convertVideoToWebpSticker')
        .mockResolvedValue(Buffer.from('RIFF\x00\x00\x00\x00WEBP'));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      try {
        await ready({ sendMessage }).sendStickerMessage('628123456789@c.us', {
          mimetype: 'video/mp4',
          data: 'https://files.example.com/sticker-source',
        });

        expect(convertSpy).toHaveBeenCalledTimes(1);
        expect(sendMessage).toHaveBeenCalledWith(
          '628123456789@c.us',
          expect.objectContaining({ mimetype: 'image/webp' }),
          expect.objectContaining({ sendMediaAsSticker: true }),
        );
      } finally {
        convertSpy.mockRestore();
      }
    });

    // The fallback is narrow: a generic fetched MIME plus a non-convertible declared type (e.g. the
    // DTO's own octet-stream placeholder, or any application/*) must NOT be promoted — that would
    // re-open the "caller can forge any format" hole the trustDeclaredType:false branch closes.
    it.each<[string, string]>([
      ['does not promote a declared octet-stream placeholder', 'application/octet-stream'],
      ['does not promote a declared application/pdf', 'application/pdf'],
    ])('for a generic fetched response, %s over a sticker send', async (_name, declaredMimetype) => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': 'application/octet-stream' }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      // The placeholder sticks, and whatsapp-web.js cannot convert it, so the send is refused before it.
      await expect(
        ready({ sendMessage }).sendStickerMessage('628123456789@c.us', {
          mimetype: declaredMimetype,
          data: 'https://files.example.com/sticker-source',
        }),
      ).rejects.toThrow("Received 'application/octet-stream'");
      expect(sendMessage).not.toHaveBeenCalled();
    });

    // The document/image normal path (trustDeclaredType is undefined, not false) is unchanged by the
    // new fallback: a declared type still wins over the response even when the response is generic.
    it('does not change the document path when the fetched type is generic (declared type still wins)', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': 'application/octet-stream' }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage }).sendDocumentMessage('628123456789@c.us', {
        mimetype: 'application/pdf',
        filename: 'report.pdf',
        data: 'https://files.example.com/report',
      });

      expect(sendMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ mimetype: 'application/pdf', filename: 'report.pdf' }),
        expect.objectContaining({ sendMediaAsDocument: true }),
      );
    });

    // The browser's own requests ride Chromium's --proxy-server; this fetch is made by the gateway,
    // so the adapter has to hand it the session proxy or it leaves from the gateway's address (#1626).
    it('fetches a media URL through the session proxy on a proxied session', async () => {
      const load = jest
        .spyOn(loadRemoteMediaModule, 'loadRemoteMediaBuffer')
        .mockResolvedValue({ data: Buffer.from([1]), mimetype: 'image/png' });
      const adapter = new WhatsAppWebJsAdapter({
        sessionId: 's',
        sessionDataPath: './data/sessions',
        puppeteer: {},
        proxy: { url: 'socks5://proxy.invalid:1080', type: 'socks5' },
      });
      (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
      (adapter as unknown as { client: unknown }).client = { sendMessage: jest.fn().mockResolvedValue(sentMessage) };

      await adapter.sendImageMessage('628123456789@c.us', {
        mimetype: 'image/png',
        data: 'https://files.example.com/photo.jpg',
      });

      expect(load).toHaveBeenCalledWith('https://files.example.com/photo.jpg', 'socks5://proxy.invalid:1080');
      load.mockRestore();
    });

    // The DTO fills this in when the client said nothing, so it is a placeholder rather than a claim
    // about the bytes — the response has to win, or every URL send would go out as a generic blob.
    it('lets the response win when the declared mimetype is the octet-stream placeholder', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': 'image/jpeg' }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage }).sendImageMessage('628123456789@c.us', {
        mimetype: 'application/octet-stream',
        data: 'https://files.example.com/photo.jpg',
      });

      expect(sendMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ mimetype: 'image/jpeg' }),
        expect.anything(),
      );
    });

    // WA Web classifies an attachment from its mimetype, so a photo whose host says nothing useful
    // (no Content-Type, or the S3 default for an object uploaded without one) would reach the
    // recipient as a document. The route already says what kind of media it is.
    it.each<[string, 'sendImageMessage' | 'sendVideoMessage' | 'sendAudioMessage', string, string]>([
      ['an image with application/octet-stream', 'sendImageMessage', 'application/octet-stream', 'image/jpeg'],
      ['an image with no Content-Type', 'sendImageMessage', '', 'image/jpeg'],
      ['a video with binary/octet-stream', 'sendVideoMessage', 'binary/octet-stream', 'video/mp4'],
      [
        'an audio with a mixed-case, parameterised octet-stream',
        'sendAudioMessage',
        'Application/Octet-Stream; x=1',
        'audio/mpeg',
      ],
    ])('falls back to the kind default for %s and no declared type', async (_name, send, fetched, expected) => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': fetched }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage })[send]('628123456789@c.us', {
        mimetype: 'application/octet-stream',
        data: 'https://files.example.com/media',
      });

      expect(sendMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ mimetype: expected }),
        expect.anything(),
      );
    });

    it('keeps a specific fetched type on the video path', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': 'video/webm' }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage }).sendVideoMessage('628123456789@c.us', {
        mimetype: 'application/octet-stream',
        data: 'https://files.example.com/clip',
      });

      expect(sendMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ mimetype: 'video/webm' }),
        expect.anything(),
      );
    });

    // Status media takes the same route default: a URL posted without a declared type keeps a specific
    // fetched type, and a generic one would otherwise reach WA Web and turn a photo into a document.
    it.each<['postImageStatus' | 'postVideoStatus' | 'postVoiceStatus', string, string]>([
      ['postImageStatus', 'image/png', 'image/png'],
      ['postImageStatus', 'application/octet-stream', 'image/jpeg'],
      ['postVideoStatus', '', 'video/mp4'],
      ['postVoiceStatus', 'binary/octet-stream', 'audio/ogg; codecs=opus'],
    ])('%s from a URL served as %j goes out as %s', async (post, fetched, expected) => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': fetched }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage })[post](
        { mimetype: 'application/octet-stream', data: 'https://files.example.com/status' },
        {},
      );

      expect(sendMessage).toHaveBeenCalledWith(
        'status@broadcast',
        expect.objectContaining({ mimetype: expected }),
        expect.anything(),
      );
    });

    it('leaves a document with a generic fetched type as it is', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue(remoteResponse({ 'content-type': 'binary/octet-stream' }));
      const sendMessage = jest.fn().mockResolvedValue(sentMessage);

      await ready({ sendMessage }).sendDocumentMessage('628123456789@c.us', {
        mimetype: 'application/octet-stream',
        data: 'https://files.example.com/blob',
      });

      expect(sendMessage).toHaveBeenCalledWith(
        '628123456789@c.us',
        expect.objectContaining({ mimetype: 'binary/octet-stream' }),
        expect.objectContaining({ sendMediaAsDocument: true }),
      );
    });
  });
});

describe('LID resolution for individual sends (#573 — WhatsApp @c.us → @lid migration)', () => {
  const ready = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  const sentMessage = { id: { _serialized: 'OUT1' }, timestamp: 1700000001 };

  it('sendTextMessage resolves a migrated @c.us recipient to its @lid before sending', async () => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ getNumberId, sendMessage }).sendTextMessage('529934031058@c.us', 'hi');
    expect(getNumberId).toHaveBeenCalledWith('529934031058');
    expect(sendMessage).toHaveBeenCalledWith('159442138038327@lid', 'hi');
  });

  it('leaves a @g.us group id untouched (no LID lookup)', async () => {
    const getNumberId = jest.fn();
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ getNumberId, sendMessage }).sendTextMessage('120@g.us', 'hi');
    expect(getNumberId).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith('120@g.us', 'hi');
  });

  it('falls back to the original id when getNumberId returns null (unregistered/unmigrated)', async () => {
    const getNumberId = jest.fn().mockResolvedValue(null);
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ getNumberId, sendMessage }).sendTextMessage('628123456789@c.us', 'hi');
    expect(sendMessage).toHaveBeenCalledWith('628123456789@c.us', 'hi');
  });

  it('never blocks the send when resolution throws (best-effort)', async () => {
    const getNumberId = jest.fn().mockRejectedValue(new Error('network'));
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ getNumberId, sendMessage }).sendTextMessage('628123456789@c.us', 'hi');
    expect(sendMessage).toHaveBeenCalledWith('628123456789@c.us', 'hi');
  });

  it('resolves the recipient on media sends too (sendImageMessage)', async () => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await ready({ getNumberId, sendMessage }).sendImageMessage('529934031058@c.us', {
      mimetype: 'image/png',
      data: Buffer.from([1]).toString('base64'),
    });
    expect(sendMessage).toHaveBeenCalledWith('159442138038327@lid', expect.anything(), expect.anything());
  });

  it('resolves the recipient on the typing path (sendChatState) so it no longer errors', async () => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const sendStateTyping = jest.fn().mockResolvedValue(undefined);
    const getChatById = jest.fn().mockResolvedValue({ sendStateTyping });
    await ready({ getNumberId, getChatById }).sendChatState('529934031058@c.us', 'typing');
    expect(getChatById).toHaveBeenCalledWith('159442138038327@lid');
    expect(sendStateTyping).toHaveBeenCalled();
  });

  it('caches a resolved @lid so a later getNumberId failure still sends to the @lid, not @c.us (#580)', async () => {
    // getNumberId is flaky: it resolves the first time, then throws `t: t` (a WhatsApp Web internal
    // error). Without a cache the second send falls back to @c.us and 500s with `No LID for user`.
    const getNumberId = jest
      .fn()
      .mockResolvedValueOnce({ _serialized: '159442138038327@lid' })
      .mockRejectedValueOnce(new Error('t: t'));
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    const adapter = ready({ getNumberId, sendMessage });
    await adapter.sendTextMessage('529934031058@c.us', 'first');
    await adapter.sendTextMessage('529934031058@c.us', 'second');
    // Second send reused the cached lid instead of re-querying the flaky resolver.
    expect(getNumberId).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenNthCalledWith(1, '159442138038327@lid', 'first');
    expect(sendMessage).toHaveBeenNthCalledWith(2, '159442138038327@lid', 'second');
  });

  it('does not cache a non-resolution (getNumberId null) — keeps retrying for that contact', async () => {
    const getNumberId = jest.fn().mockResolvedValue(null);
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    const adapter = ready({ getNumberId, sendMessage });
    await adapter.sendTextMessage('628123456789@c.us', 'a');
    await adapter.sendTextMessage('628123456789@c.us', 'b');
    expect(getNumberId).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(1, '628123456789@c.us', 'a');
    expect(sendMessage).toHaveBeenNthCalledWith(2, '628123456789@c.us', 'b');
  });

  it('caches a confirmed non-migrated @c.us so repeat sends do not re-probe getNumberId (#580 perf)', async () => {
    // getNumberId confirms the contact is not migrated (echoes the @c.us). That is a stable fact,
    // so it must be cached — otherwise every ordinary send re-runs the rate-limited existence probe.
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '628123456789@c.us' });
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    const adapter = ready({ getNumberId, sendMessage });
    await adapter.sendTextMessage('628123456789@c.us', 'a');
    await adapter.sendTextMessage('628123456789@c.us', 'b');
    expect(getNumberId).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenNthCalledWith(1, '628123456789@c.us', 'a');
    expect(sendMessage).toHaveBeenNthCalledWith(2, '628123456789@c.us', 'b');
  });

  it('re-resolves and retries once when a send fails with "No LID for user" (contact migrated mid-session)', async () => {
    // First resolution said non-migrated (@c.us) and was cached; the contact then migrated, so the
    // send fails with `No LID for user`. The adapter evicts, re-resolves to the new @lid, and retries.
    const getNumberId = jest
      .fn()
      .mockResolvedValueOnce({ _serialized: '628123456789@c.us' })
      .mockResolvedValueOnce({ _serialized: '999@lid' });
    const sendMessage = jest
      .fn()
      .mockRejectedValueOnce(new Error('No LID for user'))
      .mockResolvedValueOnce(sentMessage);
    const adapter = ready({ getNumberId, sendMessage });
    const res = await adapter.sendTextMessage('628123456789@c.us', 'x');
    expect(sendMessage).toHaveBeenNthCalledWith(1, '628123456789@c.us', 'x');
    expect(sendMessage).toHaveBeenNthCalledWith(2, '999@lid', 'x');
    expect(getNumberId).toHaveBeenCalledTimes(2);
    expect(res.id).toBe('OUT1');
  });

  // An unreachable recipient is a caller-visible fact, not a server fault: getNumberId already
  // returned null. The bare page-side `No LID for user` carries no status, so letting it through
  // surfaced as `500 Internal server error` with nothing to act on (#1068).
  it('does not retry when re-resolution yields the same id, and reports a 400 (no pointless second send)', async () => {
    const getNumberId = jest.fn().mockResolvedValue(null); // unresolvable → fallback stays @c.us
    const sendMessage = jest.fn().mockRejectedValue(new Error('No LID for user'));
    const adapter = ready({ getNumberId, sendMessage });
    await expect(adapter.sendTextMessage('628123456789@c.us', 'x')).rejects.toBeInstanceOf(RecipientUnreachableError);
    await expect(adapter.sendTextMessage('628123456789@c.us', 'x')).rejects.toMatchObject({ status: 400 });
    // The raw engine wording must not reach the caller — it named neither the recipient nor the cause.
    await expect(adapter.sendTextMessage('628123456789@c.us', 'x')).rejects.not.toThrow('No LID for user');
    expect(sendMessage).toHaveBeenCalledTimes(3); // one per attempt above, never a retry within one
  });

  it('reports a 400 when the RETRY against a re-resolved id is also unreachable', async () => {
    const getNumberId = jest
      .fn()
      .mockResolvedValueOnce({ _serialized: '628123456789@c.us' })
      .mockResolvedValueOnce({ _serialized: '999@lid' });
    const sendMessage = jest.fn().mockRejectedValue(new Error('No LID for user'));
    const adapter = ready({ getNumberId, sendMessage });
    await expect(adapter.sendTextMessage('628123456789@c.us', 'x')).rejects.toBeInstanceOf(RecipientUnreachableError);
    expect(sendMessage).toHaveBeenCalledTimes(2); // original + the one re-resolved retry
  });

  it('does not retry on a non-LID send error', async () => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '999@lid' });
    const sendMessage = jest.fn().mockRejectedValue(new Error('rate limited'));
    const adapter = ready({ getNumberId, sendMessage });
    await expect(adapter.sendTextMessage('628123456789@c.us', 'x')).rejects.toThrow('rate limited');
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(getNumberId).toHaveBeenCalledTimes(1);
  });

  it('reply routes its send leg to the resolved @lid (#583 R1)', async () => {
    const reply = jest.fn().mockResolvedValue(sentMessage);
    const quoted = { id: { _serialized: 'Q1' }, reply };
    const getChatById = jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue([quoted]) });
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    await ready({ getChatById, getNumberId }).replyToMessage('529934031058@c.us', 'Q1', 'hi');
    expect(reply).toHaveBeenCalledWith('hi', '159442138038327@lid');
  });

  it('reply is unchanged for a non-migrated contact (#583 R1)', async () => {
    const reply = jest.fn().mockResolvedValue(sentMessage);
    const quoted = { id: { _serialized: 'Q1' }, reply };
    const getChatById = jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue([quoted]) });
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '628123456789@c.us' });
    await ready({ getChatById, getNumberId }).replyToMessage('628123456789@c.us', 'Q1', 'hi');
    expect(reply).toHaveBeenCalledWith('hi', '628123456789@c.us');
  });

  it('reply passes the tag list through as send options, and omits the options bag without one', async () => {
    const reply = jest.fn().mockResolvedValue(sentMessage);
    const quoted = { id: { _serialized: 'Q1' }, reply };
    const getChatById = jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue([quoted]) });
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '628123456789@c.us' });

    await ready({ getChatById, getNumberId }).replyToMessage('628123456789@c.us', 'Q1', 'hi @62811', ['62811@c.us']);
    expect(reply).toHaveBeenCalledWith('hi @62811', '628123456789@c.us', { mentions: ['62811@c.us'] });

    // Control: an empty list must not start passing an options bag to every untagged reply.
    reply.mockClear();
    await ready({ getChatById, getNumberId }).replyToMessage('628123456789@c.us', 'Q1', 'hi', []);
    expect(reply).toHaveBeenCalledWith('hi', '628123456789@c.us');
  });

  it('forward routes to the resolved @lid and recovers the id from that chat (#583 R1)', async () => {
    const forward = jest.fn().mockResolvedValue(undefined);
    const srcMsg = { id: { _serialized: 'M1' }, forward };
    const srcChat = { fetchMessages: jest.fn().mockResolvedValue([srcMsg]) };
    const destChat = {
      fetchMessages: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: { _serialized: 'OUT1' }, timestamp: 123 }]),
    };
    const getChatById = jest.fn().mockResolvedValueOnce(srcChat).mockResolvedValue(destChat);
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const pupPage = { evaluate: jest.fn().mockResolvedValue(true) };
    const res = await ready({ getChatById, getNumberId, pupPage }).forwardMessage(
      '6281200000013@c.us',
      '529934031058@c.us',
      'M1',
    );
    expect(forward).toHaveBeenCalledWith('159442138038327@lid');
    expect(getChatById).toHaveBeenNthCalledWith(2, '159442138038327@lid');
    expect(getChatById).toHaveBeenNthCalledWith(3, '159442138038327@lid');
    expect(res.id).toBe('OUT1');
  });
});

describe('editMessage', () => {
  // Puppeteer's own words for a command the page did not answer within protocolTimeout.
  const PROTOCOL_TIMEOUT =
    "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls.";
  const ready = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  const chatWith = (messages: unknown[]) => ({
    getChatById: jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue(messages) }),
  });

  it('edits a message found by _serialized id and returns its (unchanged) id', async () => {
    const edit = jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1700000002 });
    const adapter = ready(chatWith([{ id: { _serialized: 'M1', id: 'RAW1' }, edit }]));
    const res = await adapter.editMessage('628123456789@c.us', 'M1', 'new body');
    expect(edit).toHaveBeenCalledWith('new body', { linkPreview: false });
    expect(res).toEqual({ id: 'M1', timestamp: 1700000002 });
  });

  it('reports the chat the edited message is stored under, as the inbound mapper derives it', async () => {
    const edit = jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1700000002 });
    const own = { id: { _serialized: 'M1', id: 'RAW1' }, fromMe: true, from: '628000@c.us', to: '99887766@lid', edit };
    const res = await ready(chatWith([own])).editMessage('628123456789@c.us', 'M1', 'new body');
    expect(res).toEqual({ id: 'M1', timestamp: 1700000002, engineChatId: '99887766@lid' });
  });

  it('reports the lid for a message sent before its chat moved there, when the caller names the phone number', async () => {
    const edit = jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1700000002 });
    const id = { _serialized: 'M1', id: 'RAW1', remote: '99887766@lid' };
    const own = { id, fromMe: true, from: '628000@c.us', to: '628123456789@c.us', edit };
    const res = await ready(chatWith([own])).editMessage('628123456789@c.us', 'M1', 'new body');
    expect(res.engineChatId).toBe('99887766@lid');
  });

  it('edit re-applies participant tags, and names none when none were asked for', async () => {
    const edit = jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1700000002 });
    const adapter = ready(chatWith([{ id: { _serialized: 'M1', id: 'RAW1' }, edit }]));

    await adapter.editMessage('628123456789@c.us', 'M1', 'new @62811', ['62811@c.us']);
    expect(edit).toHaveBeenCalledWith('new @62811', { linkPreview: false, mentions: ['62811@c.us'] });

    // Control: without tags the library call names none.
    edit.mockClear();
    await adapter.editMessage('628123456789@c.us', 'M1', 'new body', []);
    expect(edit).toHaveBeenCalledWith('new body', { linkPreview: false });
  });

  it('also matches the bare id.id fallback (like deleteMessage)', async () => {
    const edit = jest.fn().mockResolvedValue({ id: { _serialized: 'true_628@c.us_RAW1' }, timestamp: 1700000002 });
    const adapter = ready(chatWith([{ id: { _serialized: 'true_628@c.us_RAW1', id: 'RAW1' }, edit }]));
    const res = await adapter.editMessage('628123456789@c.us', 'RAW1', 'new body');
    expect(edit).toHaveBeenCalledWith('new body', { linkPreview: false });
    expect(res.id).toBe('true_628@c.us_RAW1');
  });

  it('finds a message as far back as the chat history lists one, and no further', async () => {
    const edit = jest.fn().mockResolvedValue({ id: { _serialized: 'M50' }, timestamp: 1700000002 });
    const page = Array.from({ length: 650 }, (_, i) => ({ id: { _serialized: `M${i}`, id: `RAW${i}` }, edit }));
    const fetchMessages = jest.fn(({ limit }: { limit: number }) => Promise.resolve(page.slice(-limit)));
    const adapter = ready({ getChatById: jest.fn().mockResolvedValue({ fetchMessages }) });
    const asked = () => fetchMessages.mock.calls.map(([{ limit }]) => limit);

    await adapter.editMessage('628123456789@c.us', 'M550', 'x');
    expect(asked()).toEqual([100]);
    fetchMessages.mockClear();
    await adapter.editMessage('628123456789@c.us', 'M50', 'x');
    expect(asked()).toEqual([100, 600]);
    await expect(adapter.editMessage('628123456789@c.us', 'M49', 'x')).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(edit).toHaveBeenCalledTimes(2);

    // A chat that holds no more is not asked again.
    page.length = 40;
    fetchMessages.mockClear();
    await expect(adapter.editMessage('628123456789@c.us', 'M49', 'x')).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(asked()).toEqual([100]);
  });

  it('answers the retryable 409 for a message or a chat a page that reloaded meanwhile does not hold yet', async () => {
    const getChatById = jest.fn();
    const adapter = ready({ getChatById });
    const reloadsAnd = <T>(answer: T) =>
      jest.fn(() => {
        (adapter as unknown as { lifecycle: { navigationCount: number } }).lifecycle.navigationCount++;
        return Promise.resolve(answer);
      });
    for (const lookup of [jest.fn().mockResolvedValue({ fetchMessages: reloadsAnd([]) }), reloadsAnd(undefined)]) {
      getChatById.mockImplementation(lookup);
      const edit = adapter.editMessage('628123456789@c.us', 'M1', 'x');
      await expect(edit).rejects.toBeInstanceOf(EnginePageReloadingError);
    }
    // The history of a chat the page does not hold is an empty list otherwise.
    await expect(adapter.getChatHistory('628123456789@c.us')).rejects.toBeInstanceOf(EnginePageReloadingError);
  });

  it('throws MessageNotFoundError when the message is outside the fetch window', async () => {
    const adapter = ready(chatWith([]));
    await expect(adapter.editMessage('628123456789@c.us', 'GONE', 'x')).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  it('propagates an engine edit failure unchanged', async () => {
    const edit = jest.fn().mockRejectedValue(new Error('Evaluation failed'));
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, edit }]));
    await expect(adapter.editMessage('628123456789@c.us', 'M1', 'x')).rejects.toThrow('Evaluation failed');
  });

  it('throws MessageNotFoundError when the chat id itself is unknown (getChatById resolves undefined)', async () => {
    const adapter = ready({ getChatById: jest.fn().mockResolvedValue(undefined) });
    await expect(adapter.editMessage('6281299999999@c.us', 'M1', 'x')).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  it('treats a null edit result as a refusal (EngineRefusedError, 403), not a phantom success', async () => {
    const edit = jest.fn().mockResolvedValue(null);
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, edit }]));
    const err = await adapter.editMessage('628123456789@c.us', 'M1', 'x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineRefusedError);
    expect((err as Error).message).toMatch(/was rejected/);
  });

  // WhatsApp Web shows the new text at once, then sends it, and marks the message when that fails: the library resolves
  // the message either way.
  it.each([
    [
      'WhatsApp takes no edit of it any more',
      { isSendFailure: true, errorCode: 'EditWindowExpired' },
      EngineRefusedError,
    ],
    ['the edit was not sent', { isSendFailure: true, errorCode: 'NoError' }, EngineTransportError],
    ['the edit was not sent, and the build names no reason', { isSendFailure: true }, EngineTransportError],
  ])('answers an edit WhatsApp Web marked as failed as a failure: %s', async (_case, _data, expected) => {
    const edit = jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1700000002, _data });
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, edit }]));
    await expect(adapter.editMessage('628123456789@c.us', 'M1', 'x')).rejects.toBeInstanceOf(expected);
  });

  it('answers an edit WhatsApp took, whatever an earlier one left on the message', async () => {
    const _data = { isSendFailure: false, errorCode: 'EditWindowExpired' };
    const edit = jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1700000002, _data });
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, edit }]));
    await expect(adapter.editMessage('628123456789@c.us', 'M1', 'x')).resolves.toMatchObject({ id: 'M1' });
  });

  // WhatsApp Web changes its own copy before it sends the edit, and whatsapp-web.js raises message_edit from that.
  it.each([
    ['announces it once WhatsApp took it', { isSendFailure: false }, 1],
    ['announces nothing of one that was not sent', { isSendFailure: true }, 0],
    ['announces nothing of one WhatsApp takes no more', { isSendFailure: true, errorCode: 'EditWindowExpired' }, 0],
    // The page shows the new text and has not said that the edit failed, so it may have gone out.
    ['announces it when the page gives no answer', new Error(PROTOCOL_TIMEOUT), 1],
  ])('keeps the edit event of an edit it is sending, and %s', async (_case, _data, announced) => {
    const page = new EventEmitter();
    const onMessageEdited = jest.fn();
    const id = { _serialized: 'true_628123456789@c.us_M1', id: 'M1' };
    const shown = { id, from: '628000@c.us', to: '628123456789@c.us', body: 'new', type: 'chat', fromMe: true };
    let announcedWhileSending = -1;
    const edit = jest.fn().mockImplementation(() => {
      page.emit('message_edit', { ...shown, timestamp: 1700000001 }, 'new', 'old');
      announcedWhileSending = onMessageEdited.mock.calls.length;
      return _data instanceof Error ? Promise.reject(_data) : Promise.resolve({ id, timestamp: 1700000002, _data });
    });
    const adapter = ready(chatWith([{ id, fromMe: true, to: shown.to, edit }]));
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageEdited };
    registerWwebjsMessageEvents(page as unknown as Client, (adapter as unknown as { host: WwebjsEngineHost }).host);

    const sent = await adapter.editMessage(shown.to, 'M1', 'new').then(
      () => true,
      () => false,
    );

    expect(announcedWhileSending).toBe(0);
    expect(sent).toBe(announced === 1 && !(_data instanceof Error));
    expect(onMessageEdited).toHaveBeenCalledTimes(announced);
    // Nothing is kept for the message afterwards: an edit made on another device is announced as it comes.
    page.emit('message_edit', { ...shown, body: 'newer', timestamp: 1700000003 }, 'newer', 'new');
    expect(onMessageEdited).toHaveBeenCalledTimes(announced + 1);
  });

  describe('an edit WhatsApp Web did not send', () => {
    const id = { _serialized: 'true_628123456789@c.us_M1', id: 'M1' };
    const shown = { id, from: '628000@c.us', to: '628123456789@c.us', type: 'chat', fromMe: true };
    /** A page that answers each edit in turn: whether it raises the event, and whether it sent the edit (unset: no answer). */
    const editing = (...answers: { raises: boolean; sent?: boolean }[]) => {
      const page = new EventEmitter();
      const onMessageEdited = jest.fn();
      const edit = jest.fn().mockImplementation(async (body: string) => {
        const answer = answers.shift() ?? { raises: true, sent: true };
        await Promise.resolve();
        if (answer.raises) page.emit('message_edit', { ...shown, body, timestamp: 1700000001 }, body, 'old');
        await Promise.resolve();
        if (answer.sent === undefined) throw new Error(PROTOCOL_TIMEOUT);
        return { id, timestamp: 1700000002, _data: { isSendFailure: !answer.sent } };
      });
      const adapter = ready(chatWith([{ id, fromMe: true, to: shown.to, edit }]));
      (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageEdited };
      const { host } = adapter as unknown as { host: WwebjsEngineHost };
      registerWwebjsMessageEvents(page as unknown as Client, host);
      return {
        page,
        unsent: ownEdits(host).unsent,
        send: (body: string, as = 'M1') =>
          adapter.editMessage(shown.to, as, body).then(
            () => true,
            () => false,
          ),
        announced: () => onMessageEdited.mock.calls.map(([edited]: [{ body: string }]) => edited.body),
      };
    };

    // The page keeps the text of an edit it did not send, and raises nothing when the same text is set again.
    it('is announced once a repeat of it is sent, though the page raises no event for the repeat', async () => {
      const quiet = { raises: false, sent: true };
      const { send, announced } = editing({ raises: true, sent: false }, quiet, quiet);

      expect(await send('new')).toBe(false);
      expect(announced()).toEqual([]);
      expect(await send('new')).toBe(true);
      expect(announced()).toEqual(['new']);
      // Once: a further edit of the same text has nothing left to announce.
      await send('new');
      expect(announced()).toEqual(['new']);
    });

    it('gives way to the event the page raises for the repeat', async () => {
      const { send, announced } = editing({ raises: true, sent: false }, { raises: true, sent: true });

      await send('new');
      await send('newer');

      expect(announced()).toEqual(['newer']);
    });

    it('is forgotten once the page shows another text', async () => {
      const { page, send, announced } = editing({ raises: true, sent: false }, { raises: false, sent: true });

      await send('new');
      page.emit('message_edit', { ...shown, body: 'theirs', timestamp: 1700000003 }, 'theirs', 'new');
      await send('theirs');

      expect(announced()).toEqual(['theirs']);
    });

    it('stays kept through a repeat the page gave no answer to', async () => {
      const { send, announced } = editing(
        { raises: true, sent: false },
        { raises: false },
        { raises: false, sent: true },
      );

      await send('new');
      expect(await send('new')).toBe(false);
      expect(announced()).toEqual([]);
      await send('new');

      expect(announced()).toEqual(['new']);
    });

    it('remembers no more unsent edits than its bound, the oldest first to go', async () => {
      const { send, announced, unsent } = editing({ raises: true, sent: false }, { raises: false, sent: true });
      for (let n = 0; n < MAX_UNSENT_EDITS_KEPT; n++) unsent.set(`other-${n}`, () => undefined);

      await send('new');

      expect(unsent.size).toBe(MAX_UNSENT_EDITS_KEPT);
      expect(unsent.has('other-0')).toBe(false);
      await send('new');
      expect(announced()).toEqual(['new']);
    });

    it('is forgotten when an edit the page gave no answer to changed the text', async () => {
      const { send, announced } = editing(
        { raises: true, sent: false },
        { raises: true },
        { raises: false, sent: true },
      );

      await send('new');
      await send('newer');
      expect(announced()).toEqual(['newer']);
      await send('newer');

      expect(announced()).toEqual(['newer']);
    });

    // The page does not tell whose edit an event is, so two edits of one message must not be under way together.
    it('does not take the event of another edit of the same message for its own', async () => {
      const { send, announced } = editing({ raises: true, sent: true }, { raises: true, sent: false });

      const sent = await Promise.all([send('one'), send('two', id._serialized)]);

      expect(sent).toEqual([true, false]);
      expect(announced()).toEqual(['one']);
    });
  });
});

describe('votePoll', () => {
  const ready = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  const chatWith = (messages: unknown[]) => ({
    getChatById: jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue(messages) }),
  });

  it('passes the option TEXTS straight through — wwjs matches by name, not id', async () => {
    const vote = jest.fn().mockResolvedValue(undefined);
    const adapter = ready(chatWith([{ id: { _serialized: 'P1' }, vote }]));
    await adapter.votePoll('628123456789@c.us', 'P1', ['Pizza', 'Sushi']);
    expect(vote).toHaveBeenCalledWith(['Pizza', 'Sushi']);
  });

  it('passes an empty array through to clear the vote', async () => {
    const vote = jest.fn().mockResolvedValue(undefined);
    const adapter = ready(chatWith([{ id: { _serialized: 'P1' }, vote }]));
    await adapter.votePoll('628123456789@c.us', 'P1', []);
    expect(vote).toHaveBeenCalledWith([]);
  });

  it('maps the BARE STRING throw on a non-poll target to a 400, not an opaque 500', async () => {
    // Message.js throws a plain string, which would otherwise escape as an unhandled
    // non-Error and surface as a 500 for what is really a client mistake.
    const vote = jest.fn().mockRejectedValue('Invalid usage! Can only be used with a pollCreation message');
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, vote }]));
    const err = await adapter.votePoll('628123456789@c.us', 'M1', ['x']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toMatch(/is not a poll/);
  });

  it('propagates a genuine Error unchanged rather than calling it a client mistake', async () => {
    const vote = jest.fn().mockRejectedValue(new Error('Evaluation failed'));
    const adapter = ready(chatWith([{ id: { _serialized: 'P1' }, vote }]));
    const err = await adapter.votePoll('628123456789@c.us', 'P1', ['x']).catch((e: unknown) => e);
    // Asserting the TYPE, not the message: a wrapped error would still contain the original text,
    // so a message match alone would not notice a real engine fault being downgraded to a 400.
    expect(err).not.toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe('Evaluation failed');
  });

  it('404s for a poll outside the fetch window', async () => {
    const adapter = ready(chatWith([]));
    await expect(adapter.votePoll('628123456789@c.us', 'OLD', ['x'])).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  describe('option texts checked against the poll', () => {
    const poll = (vote: jest.Mock) => ({
      id: { _serialized: 'P1' },
      pollOptions: [
        { name: 'Pizza', localId: 0 },
        { name: 'Sushi', localId: 1 },
      ],
      vote,
    });

    it('refuses options that match none of the poll texts with 400, never sending the empty vote', async () => {
      // vote() would send an empty selection here, which clears the account's vote, while the route
      // answered 200 (the hidden defect behind #1738).
      const vote = jest.fn().mockResolvedValue(undefined);
      const adapter = ready(chatWith([poll(vote)]));

      const err = await adapter.votePoll('628123456789@c.us', 'P1', ['pizza', 'Burger']).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({ code: 'POLL_OPTION_NOT_FOUND', validOptions: ['Pizza', 'Sushi'] }),
      );
      expect((err as Error).message).toMatch(/"Pizza", "Sushi"/);
      expect(vote).not.toHaveBeenCalled();
    });

    it('still votes when at least one text matches, as before', async () => {
      const vote = jest.fn().mockResolvedValue(undefined);
      const adapter = ready(chatWith([poll(vote)]));

      await adapter.votePoll('628123456789@c.us', 'P1', ['Pizza', 'Burger']);

      expect(vote).toHaveBeenCalledWith(['Pizza', 'Burger']);
    });

    it('keeps an explicit empty array as a deliberate clear', async () => {
      const vote = jest.fn().mockResolvedValue(undefined);
      const adapter = ready(chatWith([poll(vote)]));

      await adapter.votePoll('628123456789@c.us', 'P1', []);

      expect(vote).toHaveBeenCalledWith([]);
    });

    it('refuses a vote on a poll that has ended, and one that takes a vote back there', async () => {
      const vote = jest.fn().mockResolvedValue(undefined);
      const ending = (pollEndTime: number) => ready(chatWith([{ ...poll(vote), _data: { pollEndTime } }]));

      for (const options of [['Pizza'], []]) {
        const voting = ending(Date.now() - 1_000).votePoll('628123456789@c.us', 'P1', options);
        const err = await voting.catch((e: unknown) => e);
        expect(err).toBeInstanceOf(BadRequestException);
        expect((err as Error).message).toBe('Poll P1 has ended');
      }
      expect(vote).not.toHaveBeenCalled();

      await ending(Date.now() + 60_000).votePoll('628123456789@c.us', 'P1', ['Pizza']);
      // The page sends a vote in a channel without such a check, so WhatsApp judges it there.
      await ending(Date.now() - 1_000).votePoll('120363000000000001@newsletter', 'P1', ['Pizza']);
      expect(vote).toHaveBeenCalledTimes(2);
    });
  });
});

describe('pinMessage / unpinMessage', () => {
  const ready = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  // A build whose pin sender still takes positional arguments, so a pin and an unpin are the library's own call (the
  // sender that takes one options object is covered by wwebjs-message-pin-layout.spec.ts).
  const chatWith = (messages: unknown[]) => ({
    getChatById: jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue(messages) }),
    pupPage: { evaluate: jest.fn().mockResolvedValue('legacy') },
  });

  it('pins a message found by _serialized id, passing the duration through', async () => {
    const pin = jest.fn().mockResolvedValue(true);
    const adapter = ready(chatWith([{ id: { _serialized: 'M1', id: 'RAW1' }, pin }]));
    await adapter.pinMessage('628123456789@c.us', 'M1', 604800);
    expect(pin).toHaveBeenCalledWith(604800);
  });

  it('also matches the bare id.id fallback (like deleteMessage)', async () => {
    const pin = jest.fn().mockResolvedValue(true);
    const adapter = ready(chatWith([{ id: { _serialized: 'true_628@c.us_RAW1', id: 'RAW1' }, pin }]));
    await adapter.pinMessage('628123456789@c.us', 'RAW1', 86400);
    expect(pin).toHaveBeenCalledWith(86400);
  });

  it('treats a false pin result as a refusal (EngineRefusedError, 403), not a phantom success', async () => {
    // The page-side helper returns false for every refusal — non-admin, unresolvable message, or a
    // duration WhatsApp will not accept — so a truthiness check is the ONLY signal there is.
    const pin = jest.fn().mockResolvedValue(false);
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, pin }]));
    const err = await adapter.pinMessage('628123456789@c.us', 'M1', 86400).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineRefusedError);
    expect((err as Error).message).toMatch(/was rejected/);
  });

  it('throws MessageNotFoundError when the message is outside the fetch window', async () => {
    const adapter = ready(chatWith([]));
    await expect(adapter.pinMessage('628123456789@c.us', 'GONE', 86400)).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  it('throws MessageNotFoundError when the chat id itself is unknown (getChatById resolves undefined)', async () => {
    const adapter = ready({ getChatById: jest.fn().mockResolvedValue(undefined) });
    await expect(adapter.pinMessage('6281299999999@c.us', 'M1', 86400)).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  it('unpins without passing any duration', async () => {
    const unpin = jest.fn().mockResolvedValue(true);
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, unpin }]));
    await adapter.unpinMessage('628123456789@c.us', 'M1');
    expect(unpin).toHaveBeenCalledWith();
  });

  it('treats a false unpin result as a refusal too', async () => {
    const unpin = jest.fn().mockResolvedValue(false);
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, unpin }]));
    await expect(adapter.unpinMessage('628123456789@c.us', 'M1')).rejects.toBeInstanceOf(EngineRefusedError);
  });
});

describe('starMessage', () => {
  const ready = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  // A build without the functions the page call needs: the library's own star and unstar.
  const chatWith = (messages: unknown[]) => ({
    getChatById: jest.fn().mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue(messages) }),
    pupPage: { evaluate: jest.fn().mockResolvedValue('legacy') },
  });

  it('stars via star() and never calls unstar()', async () => {
    const star = jest.fn().mockResolvedValue(undefined);
    const unstar = jest.fn().mockResolvedValue(undefined);
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, star, unstar }]));
    await adapter.starMessage('628123456789@c.us', 'M1', true);
    expect(star).toHaveBeenCalled();
    expect(unstar).not.toHaveBeenCalled();
  });

  it('unstars via unstar() and never calls star()', async () => {
    const star = jest.fn().mockResolvedValue(undefined);
    const unstar = jest.fn().mockResolvedValue(undefined);
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, star, unstar }]));
    await adapter.starMessage('628123456789@c.us', 'M1', false);
    expect(unstar).toHaveBeenCalled();
    expect(star).not.toHaveBeenCalled();
  });

  it('throws MessageNotFoundError when the message is outside the fetch window', async () => {
    const adapter = ready(chatWith([]));
    await expect(adapter.starMessage('628123456789@c.us', 'GONE', true)).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  // The library's own star answers nothing either when the page holds no such message.
  it('answers the retryable 409 when the page reloaded under the library call', async () => {
    const star = jest.fn().mockResolvedValue(undefined);
    const adapter = ready(chatWith([{ id: { _serialized: 'M1' }, star }]));
    const { lifecycle } = adapter as unknown as { lifecycle: { latestReload: () => number } };
    jest.spyOn(lifecycle, 'latestReload').mockImplementation(() => star.mock.calls.length);

    await expect(adapter.starMessage('628123456789@c.us', 'M1', true)).rejects.toBeInstanceOf(EnginePageReloadingError);
  });
});

describe('LID mapping persistence to LidMappingStore (#583 R3)', () => {
  const readyWithStore = (client: unknown, lidMappingStore: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 's1',
      sessionDataPath: './data/sessions',
      puppeteer: {},
      lidMappingStore: lidMappingStore as never,
    });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  const sentMessage = { id: { _serialized: 'OUT1' }, timestamp: 1700000001 };
  const makeStore = (remember: jest.Mock) => ({ remember, getCached: () => undefined, lidsForPhone: () => [] });

  it('persists phone->lid (bare digits) when a contact resolves to an @lid', async () => {
    const remember = jest.fn().mockResolvedValue(undefined);
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await readyWithStore({ getNumberId, sendMessage }, makeStore(remember)).sendTextMessage('529934031058@c.us', 'hi');
    expect(remember).toHaveBeenCalledWith('159442138038327', '529934031058', 's1');
  });

  it('does not persist a confirmed non-migrated (@c.us) resolution', async () => {
    const remember = jest.fn().mockResolvedValue(undefined);
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '628123456789@c.us' });
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await readyWithStore({ getNumberId, sendMessage }, makeStore(remember)).sendTextMessage('628123456789@c.us', 'hi');
    expect(remember).not.toHaveBeenCalled();
  });

  it('a rejecting remember never fails the send (fire-and-forget)', async () => {
    const remember = jest.fn().mockRejectedValue(new Error('db down'));
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const sendMessage = jest.fn().mockResolvedValue(sentMessage);
    await expect(
      readyWithStore({ getNumberId, sendMessage }, makeStore(remember)).sendTextMessage('529934031058@c.us', 'hi'),
    ).resolves.toBeDefined();
  });

  it.each(['resolves false', 'rejects'])(
    'reports the pair again with the next send when the mapping write %s, without probing again',
    async failure => {
      const remember = jest.fn().mockResolvedValue(true);
      if (failure === 'rejects') remember.mockRejectedValueOnce(new Error('db down'));
      else remember.mockResolvedValueOnce(false);
      const getNumberId = jest.fn().mockResolvedValue({ _serialized: '555000111@lid' });
      const sendMessage = jest.fn<Promise<typeof sentMessage>, [string, ...unknown[]]>().mockResolvedValue(sentMessage);
      const adapter = readyWithStore({ getNumberId, sendMessage }, makeStore(remember));

      await adapter.sendTextMessage('628111@c.us', 'first');
      await adapter.sendTextMessage('628111@c.us', 'second');
      await adapter.sendTextMessage('628111@c.us', 'third');

      expect(getNumberId).toHaveBeenCalledTimes(1);
      expect(remember).toHaveBeenCalledTimes(2);
      expect(remember).toHaveBeenNthCalledWith(2, '555000111', '628111', 's1');
      expect(sendMessage.mock.calls.map(call => call[0])).toEqual(['555000111@lid', '555000111@lid', '555000111@lid']);
    },
  );

  it('does not report a newer resolution again when an older mapping write fails late', async () => {
    let settleOlder!: (stored: boolean) => void;
    const getNumberId = jest
      .fn()
      .mockResolvedValueOnce({ _serialized: '555000111@lid' })
      .mockResolvedValueOnce({ _serialized: '555000222@lid' });
    const remember = jest
      .fn()
      .mockReturnValueOnce(new Promise<boolean>(resolve => (settleOlder = resolve)))
      .mockResolvedValue(true);
    const sendMessage = jest.fn<Promise<typeof sentMessage>, [string, ...unknown[]]>().mockResolvedValue(sentMessage);
    const adapter = readyWithStore({ getNumberId, sendMessage }, makeStore(remember));

    await Promise.all([adapter.sendTextMessage('628111@c.us', 'a'), adapter.sendTextMessage('628111@c.us', 'b')]);
    settleOlder(false);
    await new Promise(resolve => setImmediate(resolve));
    await adapter.sendTextMessage('628111@c.us', 'c');

    expect(getNumberId).toHaveBeenCalledTimes(2);
    expect(remember).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[2][0]).toBe('555000222@lid');
  });
});

describe('extractWwebjsCall (call_log → { video, missed }, salvaged from #494)', () => {
  const m = (over: Record<string, unknown>) => over as unknown as Parameters<typeof extractWwebjsCall>[0];

  it('returns undefined for a non-call message', () => {
    expect(extractWwebjsCall(m({ type: 'chat' }))).toBeUndefined();
  });

  it('flags a video call with a recorded duration as not-missed', () => {
    expect(
      extractWwebjsCall(m({ type: 'call_log', fromMe: false, _data: { isVideoCall: true, callDuration: 30 } })),
    ).toEqual({
      video: true,
      missed: false,
    });
  });

  it('marks an unanswered incoming voice call (no duration) as missed', () => {
    expect(extractWwebjsCall(m({ type: 'call_log', fromMe: false, _data: {} }))).toEqual({
      video: false,
      missed: true,
    });
  });

  it('never marks an outgoing call as missed', () => {
    expect(extractWwebjsCall(m({ type: 'call_log', fromMe: true, _data: {} }))).toEqual({
      video: false,
      missed: false,
    });
  });
});

describe('WhatsAppWebJsAdapter inbound media concurrency (slot held until the real download settles)', () => {
  const ENV_KEYS = [
    'INBOUND_MEDIA_CONCURRENCY',
    'MEDIA_DOWNLOAD_TIMEOUT_MS',
    'MEDIA_DOWNLOAD_MAX_BYTES',
    'MEDIA_DOWNLOAD_ENABLED',
  ];
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = {};
    ENV_KEYS.forEach(k => (saved[k] = process.env[k]));
  });
  afterEach(() => {
    ENV_KEYS.forEach(k => {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    });
    jest.useRealTimers();
  });

  type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
  const defer = <T>(): Deferred<T> => {
    let resolve: (v: T) => void = () => undefined;
    let reject: (e: unknown) => void = () => undefined;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: 'media-1', sessionDataPath: './data/sessions', puppeteer: {} });

  it('does not start a second download until the first real download settles, even after the caller times out', async () => {
    process.env.INBOUND_MEDIA_CONCURRENCY = '1';
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '20';
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = String(10 * 1024 * 1024);
    process.env.MEDIA_DOWNLOAD_ENABLED = 'true';
    jest.useFakeTimers();

    const adapter = newAdapter();
    let inFlight = 0;
    let maxInFlight = 0;
    const downloads: Deferred<{ mimetype: string; data: string }>[] = [];
    const makeMsg = (id: string): unknown => ({
      id: { _serialized: id },
      _data: { size: 100, mimetype: 'image/png' },
      ...onPage(
        jest.fn(() => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const d = defer<{ mimetype: string; data: string }>();
          downloads.push(d);
          return d.promise.finally(() => {
            inFlight--;
          });
        }),
      ),
    });
    const cap = (m: unknown): Promise<unknown> =>
      (adapter as unknown as { capInboundMediaFor: (msg: unknown) => Promise<unknown> }).capInboundMediaFor(m);

    const r1 = cap(makeMsg('m1')); // download1 starts synchronously (slot 1)
    // r2 arrives later, so its own deadline (t=35) outlasts r1's (t=20) and the slot handover below.
    await jest.advanceTimersByTimeAsync(15);
    const r2 = cap(makeMsg('m2')); // parks on the limiter; download2 must NOT start
    expect(downloads.length).toBe(1);

    // Time out r1's wall-clock deadline while its real download is still pending. With the old
    // coupling this freed the slot and admitted download2 (inFlight 2); the fix holds the slot.
    await jest.advanceTimersByTimeAsync(10);
    expect(await r1).toEqual(expect.objectContaining({ mimetype: 'image/png', omitted: true, sizeBytes: 100 }));
    expect(downloads.length).toBe(1); // download2 still not started: slot held by the pending real download1
    expect(maxInFlight).toBe(1);

    // The real download1 finally settles -> the slot transfers and download2 may now start.
    downloads[0].resolve({ mimetype: 'image/png', data: Buffer.from('a').toString('base64') });
    await jest.advanceTimersByTimeAsync(0);
    expect(downloads.length).toBe(2);
    expect(maxInFlight).toBe(1);

    // r2 was still waiting, so it gets its media.
    downloads[1].resolve({ mimetype: 'image/png', data: Buffer.from('b').toString('base64') });
    await jest.advanceTimersByTimeAsync(0);
    expect(await r2).toEqual(
      expect.objectContaining({ mimetype: 'image/png', data: Buffer.from('b').toString('base64') }),
    );
    expect(maxInFlight).toBe(1);
  });

  it('skips the download of a queued message whose caller already gave up, so a later message keeps its media', async () => {
    process.env.INBOUND_MEDIA_CONCURRENCY = '1';
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '100';
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = String(10 * 1024 * 1024);
    process.env.MEDIA_DOWNLOAD_ENABLED = 'true';
    jest.useFakeTimers();

    const adapter = newAdapter();
    const started: string[] = [];
    const makeMsg = (id: string): unknown => ({
      id: { _serialized: id },
      _data: { size: 100, mimetype: 'image/png' },
      ...onPage(
        jest.fn(() => {
          started.push(id);
          // Every download takes 60 ms, inside the 100 ms deadline on its own.
          return new Promise(resolve =>
            setTimeout(() => resolve({ mimetype: 'image/png', data: Buffer.from(id).toString('base64') }), 60),
          );
        }),
      ),
    });
    const cap = (m: unknown): Promise<{ data?: string; omitted?: boolean }> =>
      (
        adapter as unknown as { capInboundMediaFor: (msg: unknown) => Promise<{ data?: string; omitted?: boolean }> }
      ).capInboundMediaFor(m);

    // A burst of six: m1 downloads at t=0, m2 is admitted at t=60, and m3..m6 time out at t=100
    // while still queued. Their downloads must never start.
    const burst = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map(id => cap(makeMsg(id)));
    await jest.advanceTimersByTimeAsync(120);
    const results = await Promise.all(burst);
    expect(results[0].data).toBe(Buffer.from('m1').toString('base64'));
    expect(results.slice(1).every(r => r.omitted === true)).toBe(true);
    expect(started).toEqual(['m1', 'm2']);

    // A message arriving right after the burst is not stuck behind downloads nobody reads.
    const fresh = cap(makeMsg('m7'));
    await jest.advanceTimersByTimeAsync(60);
    expect((await fresh).data).toBe(Buffer.from('m7').toString('base64'));
    expect(started).toEqual(['m1', 'm2', 'm7']);
  });

  it('returns the omitted marker for a rejecting download and releases the slot for the next one', async () => {
    process.env.INBOUND_MEDIA_CONCURRENCY = '1';
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '10000'; // long: we want the reject, not the timeout
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = String(10 * 1024 * 1024);
    process.env.MEDIA_DOWNLOAD_ENABLED = 'true';
    jest.useFakeTimers();

    const adapter = newAdapter();
    const calls: string[] = [];
    const makeMsg = (id: string, behavior: 'reject' | 'resolve'): unknown => ({
      id: { _serialized: id },
      _data: { size: 100, mimetype: 'image/png' },
      ...onPage(
        jest.fn(() => {
          calls.push(id);
          return behavior === 'reject'
            ? Promise.reject(new Error('download blew up'))
            : Promise.resolve({ mimetype: 'image/png', data: Buffer.from('ok').toString('base64') });
        }),
      ),
    });
    const cap = (m: unknown): Promise<unknown> =>
      (adapter as unknown as { capInboundMediaFor: (msg: unknown) => Promise<unknown> }).capInboundMediaFor(m);

    // A rejection is the same "no usable media" outcome as the disabled, pre-gate and timeout exits, and
    // reports it the same way. It used to be the one download outcome with no exit of its own: the caller's
    // race adopted it and rethrew, so every call site dropped the media field entirely.
    await expect(cap(makeMsg('bad', 'reject'))).resolves.toEqual(
      expect.objectContaining({ mimetype: 'image/png', omitted: true, sizeBytes: 100 }),
    );
    // Slot must have been released despite the rejection — the next download proceeds and resolves.
    const media = (await cap(makeMsg('good', 'resolve'))) as { mimetype: string; data: string };
    expect(media.data).toBe(Buffer.from('ok').toString('base64'));
    expect(calls).toEqual(['bad', 'good']);
  });

  it('never lets a per-call override raise the cap above MEDIA_DOWNLOAD_MAX_BYTES', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '1000';
    process.env.MEDIA_DOWNLOAD_ENABLED = 'true';

    const adapter = newAdapter();
    const downloadMedia = jest.fn(() => Promise.resolve({ mimetype: 'video/mp4', data: 'x'.repeat(2000) }));
    const msg = { id: { _serialized: 'big' }, _data: { size: 1500, mimetype: 'video/mp4' }, ...onPage(downloadMedia) };
    const cap = (m: unknown, override: number): Promise<unknown> =>
      (adapter as unknown as { capInboundMediaFor: (msg: unknown, o: number) => Promise<unknown> }).capInboundMediaFor(
        m,
        override,
      );

    // The declared 1500 bytes is over the global 1000 cap, so the larger override must not admit it.
    await expect(cap(msg, 5000)).resolves.toEqual(
      expect.objectContaining({ mimetype: 'video/mp4', omitted: true, sizeBytes: 1500 }),
    );
    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it('drops a downloaded payload over the per-call override when no size was declared', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '1000';
    process.env.MEDIA_DOWNLOAD_ENABLED = 'true';

    const adapter = newAdapter();
    const data = Buffer.alloc(300).toString('base64');
    const downloadMedia = jest.fn(() => Promise.resolve({ mimetype: 'image/jpeg', data }));
    const msg = { id: { _serialized: 'undeclared' }, _data: {}, ...onPage(downloadMedia) };
    const cap = (m: unknown, override: number): Promise<unknown> =>
      (adapter as unknown as { capInboundMediaFor: (msg: unknown, o: number) => Promise<unknown> }).capInboundMediaFor(
        m,
        override,
      );

    // Nothing declared, so the pre-gate admits it; the real 300 bytes is under the global cap but over 100.
    await expect(cap(msg, 100)).resolves.toEqual(
      expect.objectContaining({ mimetype: 'image/jpeg', omitted: true, sizeBytes: 300 }),
    );
    expect(downloadMedia).toHaveBeenCalledTimes(1);
  });
});

/**
 * The cap on what the page actually decrypted. The pre-gate only sees the size the sender declares,
 * so a message that understates it passes; downloadMediaInPage runs here against a stand-in `window`
 * whose download returns more than that.
 */
describe('WhatsAppWebJsAdapter inbound media measured in the page', () => {
  const g = globalThis as unknown as { window?: unknown };
  const ENV_KEYS = ['MEDIA_DOWNLOAD_MAX_BYTES', 'MEDIA_DOWNLOAD_ENABLED'];
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = {};
    ENV_KEYS.forEach(k => (saved[k] = process.env[k]));
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '1000';
    process.env.MEDIA_DOWNLOAD_ENABLED = 'true';
    runInPage.mockClear();
  });
  afterEach(() => {
    ENV_KEYS.forEach(k => {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    });
    delete g.window;
    jest.restoreAllMocks();
  });

  /**
   * A page holding message `M1`, whose decrypted media is `bytes` long; returns the encoder spy. `stage` is
   * the media stage before the download, `resolvedStage` the one the page's own resolve step leaves.
   */
  function pageServing(
    bytes: number,
    page: {
      stage?: string;
      resolvedStage?: string;
      decrypt?: (opts: Record<string, unknown>) => Promise<ArrayBuffer>;
      msg?: Record<string, unknown>;
      getMsgMediaType?: (msg: Record<string, unknown>) => string;
      mmsMediaTypesMissing?: boolean;
    } = {},
  ): jest.Mock {
    const toBase64 = jest.fn((buffer: ArrayBuffer) => Promise.resolve(Buffer.from(buffer).toString('base64')));
    const pageMsg = {
      type: 'video',
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      ...page.msg,
      mediaData: {
        mediaStage: page.stage ?? 'RESOLVED',
        ...((page.msg?.mediaData as Record<string, unknown> | undefined) ?? {}),
      },
      downloadMedia:
        (page.msg?.downloadMedia as (() => Promise<unknown>) | undefined) ??
        (() => {
          pageMsg.mediaData.mediaStage = page.resolvedStage ?? 'RESOLVED';
          return Promise.resolve();
        }),
    };
    const decrypt = page.decrypt ?? (() => Promise.resolve(new ArrayBuffer(bytes)));
    g.window = {
      require: (name: string) => {
        if (name === 'WAWebCollections') {
          return {
            Msg: {
              get: (id: string) => (id === 'M1' ? pageMsg : undefined),
              getMessagesById: () => Promise.resolve({ messages: [] }),
            },
          };
        }
        if (name === 'WAWebMmsMsgMediaType') {
          if (page.mmsMediaTypesMissing) throw new Error('Module WAWebMmsMsgMediaType not found');
          return page.getMsgMediaType ? { getMsgMediaType: page.getMsgMediaType } : {};
        }
        return { downloadManager: { downloadAndMaybeDecrypt: decrypt } };
      },
      WWebJS: { arrayBufferToBase64Async: toBase64 },
    };
    return toBase64;
  }

  // The sender declares 10 bytes, well under the 1000-byte cap, so the pre-gate lets every case through.
  const understated = (evaluate: jest.Mock) => ({
    id: { _serialized: 'M1' },
    _data: { size: 10, mimetype: 'video/mp4' },
    ...onPage(evaluate),
  });
  const runInPage = jest.fn((fn: (arg: unknown) => Promise<unknown>, arg: unknown) => fn(arg));
  const cap = (msg: unknown, override?: number): Promise<unknown> =>
    (
      new WhatsAppWebJsAdapter({
        sessionId: 'media-2',
        sessionDataPath: './data/sessions',
        puppeteer: {},
      }) as unknown as {
        capInboundMediaFor: (m: unknown, o?: number) => Promise<unknown>;
      }
    ).capInboundMediaFor(msg, override);

  it('drops a payload the page decrypted over the cap before encoding it, despite a small declared size', async () => {
    const toBase64 = pageServing(5000);
    const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);

    await expect(cap(understated(runInPage))).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      omitted: true,
      sizeBytes: 5000,
    });
    expect(toBase64).not.toHaveBeenCalled();
    expect(runInPage).toHaveBeenCalledWith(downloadMediaInPage, {
      msgId: 'M1',
      maxBytes: 1000,
      timeoutMs: expect.any(Number) as number,
      maxResolveSteps: expect.any(Number) as number,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Inbound media exceeds MEDIA_DOWNLOAD_MAX_BYTES; dropped payload, kept envelope',
      expect.objectContaining({ msgId: 'M1', sizeBytes: 5000 }),
    );
  });

  it('checks the payload in the page against a per-call override below the global cap', async () => {
    const toBase64 = pageServing(700);

    await expect(cap(understated(runInPage), 500)).resolves.toEqual(
      expect.objectContaining({ omitted: true, sizeBytes: 700 }),
    );
    expect(runInPage).toHaveBeenCalledWith(downloadMediaInPage, {
      msgId: 'M1',
      maxBytes: 500,
      timeoutMs: expect.any(Number) as number,
      maxResolveSteps: expect.any(Number) as number,
    });
    expect(toBase64).not.toHaveBeenCalled();
  });

  const notFound = () => Promise.reject(Object.assign(new Error('gone'), { status: 404 }));

  it.each<
    [string, { stage?: string; resolvedStage?: string; decrypt?: () => Promise<ArrayBuffer> }, Record<string, unknown>]
  >([
    [
      'a page that does not offer the media yet',
      { stage: 'REUPLOADING' },
      { exit: 'reuploading', stageAtEntry: 'REUPLOADING' },
    ],
    [
      'media the server no longer has',
      { decrypt: notFound },
      { exit: 'not_found', stageAtEntry: 'RESOLVED', status: 404 },
    ],
  ])('says why %s leaves the omitted marker', async (_case, page, context) => {
    pageServing(3, page);
    const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);

    await expect(cap(understated(runInPage))).resolves.toEqual(expect.objectContaining({ omitted: true }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Inbound media download returned nothing; emitting the omitted marker',
      expect.objectContaining({ msgId: 'M1', ...context, elapsedMs: expect.any(Number) as number }),
    );
  });

  it('looks the message up by an id the WhatsApp Web build stores under $1', async () => {
    // A bare `_serialized` read sends the page an empty id, which finds no message and comes back null.
    pageServing(3);
    const renamed = { ...understated(runInPage), id: { $1: 'M1' } };

    await expect(cap(renamed)).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      data: Buffer.alloc(3).toString('base64'),
    });
    expect(runInPage).toHaveBeenCalledWith(downloadMediaInPage, {
      msgId: 'M1',
      maxBytes: 1000,
      timeoutMs: expect.any(Number) as number,
      maxResolveSteps: expect.any(Number) as number,
    });
  });

  it('still inlines a payload within the cap', async () => {
    pageServing(3);

    await expect(cap(understated(runInPage))).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      data: Buffer.alloc(3).toString('base64'),
    });
  });

  // The comparison in the page and the one that plans the download are each one character from the wrong one.
  it('inlines a payload of exactly the cap and drops one a byte over it', async () => {
    pageServing(1000);
    await expect(cap(understated(runInPage))).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      data: Buffer.alloc(1000).toString('base64'),
    });

    pageServing(1001);
    await expect(cap(understated(runInPage))).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      omitted: true,
      sizeBytes: 1001,
    });
  });

  it('drops a payload over the cap by its received length even when the page reports it small', async () => {
    const data = Buffer.alloc(2000).toString('base64');
    const page = jest.fn().mockResolvedValue({ mimetype: 'video/mp4', data, sizeBytes: 10 });

    await expect(cap(understated(page))).resolves.toEqual(expect.objectContaining({ omitted: true, sizeBytes: 2000 }));
  });

  type PageCase = {
    msgId?: string;
    stage?: string;
    resolvedStage?: string;
    decrypt?: (opts: Record<string, unknown>) => Promise<ArrayBuffer>;
    msg?: Record<string, unknown>;
    getMsgMediaType?: (msg: Record<string, unknown>) => string;
    mmsMediaTypesMissing?: boolean;
  };
  it.each<[string, PageCase, Record<string, unknown>]>([
    ['a message the page does not hold', { msgId: 'M2' }, { unavailable: 'no_message' }],
    [
      'media the phone is re-uploading',
      { stage: 'REUPLOADING' },
      { unavailable: 'reuploading', stageAtEntry: 'REUPLOADING' },
    ],
    [
      'media the server no longer has',
      { decrypt: notFound },
      { unavailable: 'not_found', stageAtEntry: 'RESOLVED', status: 404 },
    ],
  ])('returns unavailable exit for %s', async (_case, page, expected) => {
    const resolveSpy = jest.fn(() => Promise.resolve());
    const toBase64 = pageServing(5, { ...page, msg: { ...page.msg, downloadMedia: resolveSpy } });

    await expect(downloadMediaInPage({ msgId: page.msgId ?? 'M1', maxBytes: 1000 })).resolves.toEqual({
      ...expected,
      elapsedMs: expect.any(Number) as number,
    });
    expect(toBase64).not.toHaveBeenCalled();
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('returns unavailable exit when the page message has no mediaData', async () => {
    const toBase64 = pageServing(5);
    const req = (g.window as { require: (m: string) => unknown }).require;
    const origGet = (req('WAWebCollections') as { Msg: { get: (id: string) => unknown } }).Msg.get;
    (g.window as { require: (m: string) => unknown }).require = (name: string) =>
      name === 'WAWebCollections'
        ? {
            Msg: {
              get: () => ({ type: 'video', mimetype: 'video/mp4' }),
              getMessagesById: () => Promise.resolve({ messages: [] }),
            },
          }
        : req(name);
    expect(origGet).toBeDefined();

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toEqual({
      unavailable: 'no_media_data',
      elapsedMs: expect.any(Number) as number,
    });
    expect(toBase64).not.toHaveBeenCalled();
  });

  it('fetches unresolved media without waiting for the page to resolve it', async () => {
    const resolveSpy = jest.fn(() => Promise.resolve());
    pageServing(5, { stage: 'INIT', msg: { downloadMedia: resolveSpy } });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 5,
      data: Buffer.alloc(5).toString('base64'),
      stageAtEntry: 'INIT',
      via: 'first_fetch',
    });
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('downloads media the page is still fetching', async () => {
    const resolveSpy = jest.fn(() => Promise.resolve());
    pageServing(5, { stage: 'FETCHING', resolvedStage: 'FETCHING', msg: { downloadMedia: resolveSpy } });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 5,
      data: Buffer.alloc(5).toString('base64'),
      stageAtEntry: 'FETCHING',
      via: 'first_fetch',
    });
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('downloads media whose page stage is an error', async () => {
    const resolveSpy = jest.fn(() => Promise.resolve());
    pageServing(5, { stage: 'ERROR_MISSING', msg: { downloadMedia: resolveSpy } });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 5,
      data: Buffer.alloc(5).toString('base64'),
      stageAtEntry: 'ERROR_MISSING',
      via: 'first_fetch',
    });
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('names the exit and fromMe when the server has no file', async () => {
    resetInboundMediaDownloads();
    const resolveSpy = jest.fn(() => Promise.resolve());
    pageServing(5, { decrypt: notFound, msg: { downloadMedia: resolveSpy } });
    const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);

    await expect(cap({ ...understated(runInPage), fromMe: true })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: undefined,
      omitted: true,
      sizeBytes: 10,
    });
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(getInboundMediaDownloads().omitted_error).toBe(1);
    expect(warn).toHaveBeenCalledWith(
      'Inbound media download returned nothing; emitting the omitted marker',
      expect.objectContaining({
        msgId: 'M1',
        fromMe: true,
        exit: 'not_found',
        stageAtEntry: 'RESOLVED',
        status: 404,
        elapsedMs: expect.any(Number) as number,
      }),
    );
  });

  it('asks the page to resolve only after a failed fetch, then fetches from the fields the re-upload wrote', async () => {
    const order: string[] = [];
    const seenDecryptOpts: Array<Record<string, unknown>> = [];
    const decrypt = jest.fn((opts: Record<string, unknown>) => {
      order.push('decrypt');
      seenDecryptOpts.push(opts);
      if (opts.directPath === '/v/old') {
        return Promise.reject(Object.assign(new Error('gone'), { status: 404 }));
      }
      if (opts.directPath === '/v/new') {
        return Promise.resolve(new ArrayBuffer(5));
      }
      return Promise.reject(new Error(`unexpected path: ${String(opts.directPath)}`));
    });
    const downloadMedia = jest.fn(function (this: Record<string, unknown>) {
      order.push('downloadMedia');
      this.directPath = '/v/new';
      this.mediaKey = 'k2';
      this.encFilehash = 'ef2';
      this.filehash = 'f2';
      this.mediaKeyTimestamp = 2;
      (this.mediaData as { mediaStage: string }).mediaStage = 'RESOLVED';
      return Promise.resolve();
    });
    pageServing(5, {
      stage: 'INIT',
      decrypt,
      msg: {
        directPath: '/v/old',
        mediaKey: 'k1',
        encFilehash: 'ef1',
        filehash: 'f1',
        mediaKeyTimestamp: 1,
        downloadMedia,
      },
    });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 5,
      data: Buffer.alloc(5).toString('base64'),
      stageAtEntry: 'INIT',
      via: 'after_resolve',
    });
    expect(order).toEqual(['decrypt', 'downloadMedia', 'decrypt']);
    expect(downloadMedia).toHaveBeenCalledWith({ downloadEvenIfExpensive: true, rmrReason: 1 });
    expect(seenDecryptOpts[1]).toEqual(
      expect.objectContaining({
        directPath: '/v/new',
        mediaKey: 'k2',
        encFilehash: 'ef2',
        filehash: 'f2',
        mediaKeyTimestamp: 2,
      }),
    );
  });

  it("fetches again after WhatsApp Web's step even when the stage still reads FETCHING", async () => {
    const order: string[] = [];
    let attempt = 0;
    const decrypt = jest.fn(() => {
      order.push('decrypt');
      attempt++;
      if (attempt === 1) return Promise.reject(Object.assign(new Error('gone'), { status: 404 }));
      return Promise.resolve(new ArrayBuffer(5));
    });
    const downloadMedia = jest.fn(function (this: { mediaData: { mediaStage: string } }) {
      order.push('downloadMedia');
      this.mediaData.mediaStage = 'FETCHING';
      return Promise.resolve();
    });
    pageServing(5, { stage: 'INIT', decrypt, msg: { downloadMedia } });
    const debug = jest.spyOn(LoggerService.prototype, 'debug').mockImplementation(() => undefined);

    await expect(cap(understated(runInPage))).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      data: Buffer.alloc(5).toString('base64'),
    });
    expect(order).toEqual(['decrypt', 'downloadMedia', 'decrypt']);
    expect(debug).toHaveBeenCalledWith(
      'Inbound media fetched while WhatsApp Web had not resolved it',
      expect.objectContaining({
        msgId: 'M1',
        fromMe: false,
        stageAtEntry: 'INIT',
        via: 'after_resolve',
      }),
    );
  });

  it('logs debug with fromMe true when an own-phone unresolved message succeeds on the first fetch', async () => {
    resetInboundMediaDownloads();
    pageServing(5, { stage: 'FETCHING' });
    const debug = jest.spyOn(LoggerService.prototype, 'debug').mockImplementation(() => undefined);

    await expect(cap({ ...understated(runInPage), fromMe: true })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      data: Buffer.alloc(5).toString('base64'),
    });
    expect(getInboundMediaDownloads().ok).toBe(1);
    expect(debug).toHaveBeenCalledWith(
      'Inbound media fetched while WhatsApp Web had not resolved it',
      expect.objectContaining({
        msgId: 'M1',
        fromMe: true,
        stageAtEntry: 'FETCHING',
        via: 'first_fetch',
      }),
    );
  });

  it('tries isUserInitiated when the fallback resolve step left media unresolved and the fetch after it failed', async () => {
    const resolveCalls: Array<Record<string, unknown>> = [];
    let decryptAttempt = 0;
    const decrypt = jest.fn(() => {
      decryptAttempt++;
      if (decryptAttempt <= 2) return Promise.reject(Object.assign(new Error('gone'), { status: 404 }));
      return Promise.resolve(new ArrayBuffer(5));
    });
    const downloadMedia = jest.fn(function (
      this: { mediaData: { mediaStage: string } },
      opts: Record<string, unknown>,
    ) {
      resolveCalls.push(opts);
      this.mediaData.mediaStage = resolveCalls.length === 1 ? 'NEED_POKE' : 'RESOLVED';
      return Promise.resolve();
    });
    pageServing(5, { stage: 'INIT', decrypt, msg: { downloadMedia } });
    const debug = jest.spyOn(LoggerService.prototype, 'debug').mockImplementation(() => undefined);

    await expect(cap(understated(runInPage))).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      data: Buffer.alloc(5).toString('base64'),
    });
    expect(resolveCalls).toEqual([
      { downloadEvenIfExpensive: true, rmrReason: 1 },
      { downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: true },
    ]);
    expect(decrypt).toHaveBeenCalledTimes(3);
    expect(debug).toHaveBeenCalledWith(
      'Inbound media fetched while WhatsApp Web had not resolved it',
      expect.objectContaining({
        msgId: 'M1',
        fromMe: false,
        stageAtEntry: 'INIT',
        via: 'after_resolve_user_initiated',
      }),
    );
  });

  it('returns reuploading when the fallback resolve step transitions stage to REUPLOADING', async () => {
    const decrypt = jest.fn(notFound);
    pageServing(5, { stage: 'INIT', resolvedStage: 'REUPLOADING', decrypt });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 1000 })).resolves.toEqual({
      unavailable: 'reuploading',
      stageAtEntry: 'INIT',
      stageAfterResolve: 'REUPLOADING',
      elapsedMs: expect.any(Number) as number,
    });
    expect(decrypt).toHaveBeenCalledTimes(1);
  });

  it('returns not_found with both stages without calling isUserInitiated when fallback reached RESOLVED and second fetch 404s', async () => {
    const resolveCalls: Array<Record<string, unknown>> = [];
    const decrypt = jest.fn(notFound);
    const downloadMedia = jest.fn(function (
      this: { mediaData: { mediaStage: string } },
      opts: Record<string, unknown>,
    ) {
      resolveCalls.push(opts);
      this.mediaData.mediaStage = 'RESOLVED';
      return Promise.resolve();
    });
    pageServing(5, { stage: 'INIT', decrypt, msg: { downloadMedia } });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 1000 })).resolves.toEqual({
      unavailable: 'not_found',
      stageAtEntry: 'INIT',
      stageAfterResolve: 'RESOLVED',
      status: 404,
      elapsedMs: expect.any(Number) as number,
    });
    expect(resolveCalls).toEqual([{ downloadEvenIfExpensive: true, rmrReason: 1 }]);
    expect(decrypt).toHaveBeenCalledTimes(2);
  });

  it('returns over-cap marker without a second fetch when the fallback resolve step reveals a size over the cap', async () => {
    const decrypt = jest.fn(notFound);
    const downloadMedia = jest.fn(function (this: { mediaData: { mediaStage: string }; mediaObject?: unknown }) {
      this.mediaData.mediaStage = 'RESOLVED';
      this.mediaObject = { mediaBlob: { size: 4096 } };
      return Promise.resolve();
    });
    pageServing(5, { stage: 'INIT', decrypt, msg: { downloadMedia } });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 4096,
      data: '',
    });
    expect(decrypt).toHaveBeenCalledTimes(1);
  });

  it('swallows a resolve step rejection and lets the second fetch decide', async () => {
    let attempt = 0;
    const decrypt = jest.fn(() => {
      attempt++;
      if (attempt === 1) return Promise.reject(Object.assign(new Error('gone'), { status: 404 }));
      return Promise.resolve(new ArrayBuffer(5));
    });
    pageServing(5, {
      stage: 'INIT',
      decrypt,
      msg: { downloadMedia: () => Promise.reject(new Error('resolve refused')) },
    });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 5,
      data: Buffer.alloc(5).toString('base64'),
      stageAtEntry: 'INIT',
      via: 'after_resolve',
    });
  });

  it('recovers after a non-404 first fetch error when the fallback resolve step succeeds', async () => {
    let attempt = 0;
    const decrypt = jest.fn(() => {
      attempt++;
      if (attempt === 1) return Promise.reject(Object.assign(new Error('temp error'), { status: 500 }));
      return Promise.resolve(new ArrayBuffer(5));
    });
    pageServing(5, { stage: 'INIT', decrypt });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 5,
      data: Buffer.alloc(5).toString('base64'),
      stageAtEntry: 'INIT',
      via: 'after_resolve',
    });
  });

  // #2312: WhatsApp Business `interactive` messages with a media header carry `msg.type === 'interactive'`,
  // which WAWebWamMediaMetricUtils rejects with `webMediaType is invalid: interactive`. Ask WAWebMmsMsgMediaType
  // for the MMS media type (matching WAWebMediaDownloadMsg) and fall back cleanly when unavailable.
  it.each<[string, Record<string, unknown>, string, string]>([
    [
      'interactive message with image header',
      { type: 'interactive', mimetype: 'image/jpeg', filename: undefined, interactiveHeader: { mediaType: 'IMAGE' } },
      'image',
      'image/jpeg',
    ],
    [
      'interactive message with video header',
      { type: 'interactive', mimetype: 'video/mp4', filename: undefined, interactiveHeader: { mediaType: 'VIDEO' } },
      'video',
      'video/mp4',
    ],
    [
      'interactive message with document header',
      {
        type: 'interactive',
        mimetype: 'application/pdf',
        filename: 'brochure.pdf',
        interactiveHeader: { mediaType: 'DOCUMENT' },
      },
      'document',
      'application/pdf',
    ],
    [
      'interactive message with product header',
      {
        type: 'interactive',
        mimetype: 'image/jpeg',
        filename: undefined,
        interactiveHeader: { mediaType: 'PRODUCT' },
      },
      'product',
      'image/jpeg',
    ],
    [
      'newsletter image message with staticUrl',
      { type: 'image', mimetype: 'image/jpeg', filename: undefined, staticUrl: 'https://mmg.whatsapp.net/o1/v/t24/x' },
      'newsletter-image',
      'image/jpeg',
    ],
    ['gif video message', { type: 'video', mimetype: 'video/mp4', isGif: true }, 'gif', 'video/mp4'],
  ])('passes WAWebMmsMsgMediaType.getMsgMediaType for %s', async (_label, msgOverrides, expectedType, expectedMime) => {
    const decrypt = jest.fn((opts: Record<string, unknown>) => {
      if (opts.type === 'interactive') {
        return Promise.reject(new Error('webMediaType is invalid: interactive'));
      }
      return Promise.resolve(new ArrayBuffer(4));
    });
    const getMsgMediaType = jest.fn(() => expectedType);
    pageServing(4, { msg: msgOverrides, decrypt, getMsgMediaType });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toMatchObject({
      mimetype: expectedMime,
      sizeBytes: 4,
      data: Buffer.alloc(4).toString('base64'),
    });
    expect(getMsgMediaType).toHaveBeenCalledTimes(1);
    expect(decrypt).toHaveBeenCalledWith(
      expect.objectContaining({
        type: expectedType,
        mimetype: expectedMime,
        ...(msgOverrides.staticUrl ? { staticUrl: msgOverrides.staticUrl } : {}),
      }),
    );
  });

  it('downloads inbound interactive image media end-to-end through capInboundMediaFor', async () => {
    const decrypt = jest.fn((opts: Record<string, unknown>) => {
      if (opts.type !== 'image') {
        return Promise.reject(new Error(`webMediaType is invalid: ${String(opts.type)}`));
      }
      return Promise.resolve(new ArrayBuffer(6));
    });
    pageServing(6, {
      msg: {
        type: 'interactive',
        mimetype: 'image/jpeg',
        filename: undefined,
        interactiveHeader: { mediaType: 'IMAGE' },
      },
      decrypt,
      getMsgMediaType: () => 'image',
    });
    const interactiveMsg = {
      id: { _serialized: 'M1' },
      type: 'interactive',
      hasMedia: true,
      _data: { size: 6, mimetype: 'image/jpeg' },
      ...onPage(runInPage),
    };

    await expect(cap(interactiveMsg)).resolves.toEqual({
      mimetype: 'image/jpeg',
      filename: undefined,
      data: Buffer.alloc(6).toString('base64'),
    });
  });

  it.each<
    [
      string,
      Record<string, unknown>,
      string,
      { mmsMediaTypesMissing?: boolean; throws?: boolean; returnedType?: string },
    ]
  >([
    [
      'consolidated mediaData.type when WAWebMmsMsgMediaType is missing',
      {
        type: 'interactive',
        mimetype: 'image/jpeg',
        mediaData: { type: 'image' },
      },
      'image',
      { mmsMediaTypesMissing: true },
    ],
    [
      'interactiveHeader.mediaType over mimetype when getMsgMediaType throws (e.g. PNG sent as DOCUMENT)',
      {
        type: 'interactive',
        mimetype: 'image/png',
        mediaData: { type: 'interactive' },
        interactiveHeader: { mediaType: 'DOCUMENT' },
      },
      'document',
      { throws: true },
    ],
    [
      'mimetype image/* when interactive header and mediaData.type are absent',
      { type: 'interactive', mimetype: 'IMAGE/JPEG', mediaData: { type: 'unknown' } },
      'image',
      { throws: true },
    ],
    [
      'mimetype video/* when interactive header is absent',
      { type: 'interactive', mimetype: 'video/mp4' },
      'video',
      { mmsMediaTypesMissing: true },
    ],
    [
      'mimetype audio/* when interactive header is absent',
      { type: 'interactive', mimetype: 'audio/ogg; codecs=opus' },
      'audio',
      { mmsMediaTypesMissing: true },
    ],
    [
      'mimetype non-AV fallback to document when interactive header is absent',
      { type: 'interactive', mimetype: 'application/pdf' },
      'document',
      { mmsMediaTypesMissing: true },
    ],
    [
      'native_flow fallback via mimetype when getMsgMediaType returns native_flow',
      { type: 'native_flow', mimetype: 'image/jpeg' },
      'image',
      {},
    ],
    [
      'instant_image fallback to image when WAWebMmsMsgMediaType is missing',
      { type: 'instant_image', mimetype: 'image/jpeg', mediaData: { type: 'instant_image' } },
      'image',
      { mmsMediaTypesMissing: true },
    ],
    [
      'instant_video fallback to video when WAWebMmsMsgMediaType is missing',
      { type: 'instant_video', mimetype: 'video/mp4', mediaData: { type: 'instant_video' } },
      'video',
      { mmsMediaTypesMissing: true },
    ],
    [
      'hsm fallback via mimetype when WAWebMmsMsgMediaType is missing',
      { type: 'hsm', mimetype: 'image/jpeg', mediaData: { type: 'hsm' } },
      'image',
      { mmsMediaTypesMissing: true },
    ],
    [
      'buttons fallback via mimetype when getMsgMediaType returns non-MMS buttons',
      { type: 'buttons', mimetype: 'video/mp4', mediaData: { type: 'buttons' } },
      'video',
      { returnedType: 'buttons' },
    ],
    [
      'template fallback via interactiveHeader over mimetype when WAWebMmsMsgMediaType is missing',
      {
        type: 'template',
        mimetype: 'image/png',
        mediaData: { type: 'template' },
        interactiveHeader: { mediaType: 'DOCUMENT' },
      },
      'document',
      { mmsMediaTypesMissing: true },
    ],
    [
      'template fallback via mimetype when header is absent and getMsgMediaType returns template',
      { type: 'template', mimetype: 'application/pdf', mediaData: { type: 'template' } },
      'document',
      { returnedType: 'template' },
    ],
    [
      'allow-listed ptt keeps ptt instead of downgrading via audio/* mimetype',
      { type: 'ptt', mimetype: 'audio/ogg; codecs=opus' },
      'ptt',
      { mmsMediaTypesMissing: true },
    ],
    [
      'allow-listed sticker keeps sticker instead of downgrading via image/* mimetype',
      { type: 'sticker', mimetype: 'image/webp' },
      'sticker',
      { mmsMediaTypesMissing: true },
    ],
    [
      'allow-listed ptv keeps ptv instead of downgrading via video/* mimetype',
      { type: 'ptv', mimetype: 'video/mp4' },
      'ptv',
      { mmsMediaTypesMissing: true },
    ],
    [
      'allow-listed document keeps document instead of downgrading via image/* mimetype',
      { type: 'document', mimetype: 'image/png' },
      'document',
      { mmsMediaTypesMissing: true },
    ],
  ])('falls back to %s', async (_label, msgOverrides, expectedType, opts) => {
    const decrypt = jest.fn(() => Promise.resolve(new ArrayBuffer(3)));
    pageServing(3, {
      msg: msgOverrides,
      decrypt,
      mmsMediaTypesMissing: opts.mmsMediaTypesMissing,
      getMsgMediaType: opts.throws
        ? () => {
            throw new Error('msg is not a media msg: interactive');
          }
        : opts.returnedType
          ? () => opts.returnedType!
          : msgOverrides.type === 'native_flow'
            ? () => 'native_flow'
            : undefined,
    });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toMatchObject({
      sizeBytes: 3,
      data: Buffer.alloc(3).toString('base64'),
    });
    expect(decrypt).toHaveBeenCalledWith(expect.objectContaining({ type: expectedType }));
  });

  it('refuses over-cap media from in-page metadata before calling downloadAndMaybeDecrypt', async () => {
    const decrypt = jest.fn(() => Promise.resolve(new ArrayBuffer(4)));
    const toBase64 = pageServing(4, {
      msg: { size: 5000 },
      decrypt,
    });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 5000,
      data: '',
    });
    expect(decrypt).not.toHaveBeenCalled();
    expect(toBase64).not.toHaveBeenCalled();
  });

  it('refuses over-cap media when mediaObject.mediaBlob.size exceeds cap after resolve', async () => {
    const decrypt = jest.fn(() => Promise.resolve(new ArrayBuffer(4)));
    const toBase64 = pageServing(4, {
      stage: 'INIT',
      msg: { mediaObject: { mediaBlob: { size: 4096 } } },
      decrypt,
    });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 4096,
      data: '',
    });
    expect(decrypt).not.toHaveBeenCalled();
    expect(toBase64).not.toHaveBeenCalled();
  });

  it('aborts downloadAndMaybeDecrypt via signal when onProgress reports Content-Length over cap', async () => {
    let observedSignal: AbortSignal | undefined;
    const decrypt = jest.fn((opts: Record<string, unknown>) => {
      observedSignal = opts.signal as AbortSignal | undefined;
      const onProgress = opts.onProgress as ((event: { loaded: number; total: number }) => void) | undefined;
      return new Promise<ArrayBuffer>((resolve, reject) => {
        observedSignal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true },
        );
        onProgress?.({ loaded: 128, total: 5000 });
        if (!observedSignal?.aborted) {
          resolve(new ArrayBuffer(5000));
        }
      });
    });
    const toBase64 = pageServing(5000, { msg: { mediaKey: 'enc-key' }, decrypt });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 5000,
      data: '',
    });
    expect(observedSignal?.aborted).toBe(true);
    expect(toBase64).not.toHaveBeenCalled();
  });

  it('returns the over-cap marker even if downloadAndMaybeDecrypt swallows AbortError and resolves a truncated buffer', async () => {
    const decrypt = jest.fn((opts: Record<string, unknown>) => {
      const onProgress = opts.onProgress as ((event: { loaded: number; total: number }) => void) | undefined;
      onProgress?.({ loaded: 128, total: 5000 });
      // Simulates a build that catches AbortError internally and resolves an empty/truncated buffer.
      return Promise.resolve(new ArrayBuffer(0));
    });
    const toBase64 = pageServing(0, { decrypt });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 5000,
      data: '',
    });
    expect(toBase64).not.toHaveBeenCalled();
  });

  it('aborts an over-cap transfer of unresolved media without resolving it in the page', async () => {
    let observedSignal: AbortSignal | undefined;
    const resolveSpy = jest.fn(() => Promise.resolve());
    const decrypt = jest.fn((opts: Record<string, unknown>) => {
      observedSignal = opts.signal as AbortSignal | undefined;
      const onProgress = opts.onProgress as ((event: { loaded: number; total: number }) => void) | undefined;
      return new Promise<ArrayBuffer>((resolve, reject) => {
        observedSignal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true },
        );
        onProgress?.({ loaded: 128, total: 5000 });
        if (!observedSignal?.aborted) resolve(new ArrayBuffer(5000));
      });
    });
    pageServing(5000, { stage: 'INIT', msg: { mediaKey: 'enc-key', downloadMedia: resolveSpy }, decrypt });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 5000,
      data: '',
    });
    expect(observedSignal?.aborted).toBe(true);
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('arms the deadline before the first network step', async () => {
    jest.useFakeTimers();
    try {
      let observedSignal: AbortSignal | undefined;
      const resolveSpy = jest.fn(() => Promise.resolve());
      const decrypt = jest.fn((opts: Record<string, unknown>) => {
        observedSignal = opts.signal as AbortSignal | undefined;
        return new Promise<ArrayBuffer>((_resolve, reject) => {
          observedSignal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      });
      pageServing(5, { stage: 'INIT', msg: { downloadMedia: resolveSpy }, decrypt });
      (g.window as { Debug?: unknown }).Debug = { VERSION: '2.3000.1' };

      const pending = downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 50 });
      const settled = pending.catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(50);

      expect(observedSignal?.aborted).toBe(true);
      const err = await settled;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('Inbound media download timed out after 50ms');
      expect(resolveSpy).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('shares one deadline between the fetch, the page resolve step, and the second fetch', async () => {
    jest.useFakeTimers();
    try {
      let observedSignal: AbortSignal | undefined;
      let attempt = 0;
      const decrypt = jest.fn((opts: Record<string, unknown>) => {
        attempt++;
        if (attempt === 1) return Promise.reject(Object.assign(new Error('gone'), { status: 404 }));
        observedSignal = opts.signal as AbortSignal | undefined;
        return new Promise<ArrayBuffer>((_resolve, reject) => {
          observedSignal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      });
      pageServing(5, {
        stage: 'INIT',
        decrypt,
        msg: {
          downloadMedia: function (this: { mediaData: { mediaStage: string } }) {
            return new Promise<void>(resolve => {
              setTimeout(() => {
                this.mediaData.mediaStage = 'RESOLVED';
                resolve();
              }, 30);
            });
          },
        },
      });
      (g.window as { Debug?: unknown }).Debug = { VERSION: '2.3000.1' };

      const pending = downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 50 });
      const settled = pending.catch((err: unknown) => err);
      // 30ms spent in msg.downloadMedia leaves 20ms for the second fetch.
      await jest.advanceTimersByTimeAsync(49);
      expect(observedSignal?.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(observedSignal?.aborted).toBe(true);
      const err = await settled;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('Inbound media download timed out after 50ms');
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not fetch again after a resolve step that outlived the deadline', async () => {
    jest.useFakeTimers();
    try {
      const decrypt = jest.fn(notFound);
      pageServing(5, {
        stage: 'INIT',
        decrypt,
        msg: {
          downloadMedia: function (this: { mediaData: { mediaStage: string } }) {
            return new Promise<void>(resolve => {
              setTimeout(() => {
                this.mediaData.mediaStage = 'RESOLVED';
                resolve();
              }, 60);
            });
          },
        },
      });
      (g.window as { Debug?: unknown }).Debug = { VERSION: '2.3000.1' };

      const pending = downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 50 });
      const settled = pending.catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(60);

      const err = await settled;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('Inbound media download timed out after 50ms');
      expect(decrypt).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("releases the caller at the deadline and keeps the slot while the page's download ignores abort", async () => {
    const origConc = process.env.INBOUND_MEDIA_CONCURRENCY;
    const origTimeout = process.env.MEDIA_DOWNLOAD_TIMEOUT_MS;
    process.env.INBOUND_MEDIA_CONCURRENCY = '1';
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '50';
    resetInboundMediaDownloads();
    jest.useFakeTimers();
    try {
      const adapter = new WhatsAppWebJsAdapter({
        sessionId: 'media-resolve-slot',
        sessionDataPath: './data/sessions',
        puppeteer: {},
      });
      const runCap = (m: unknown): Promise<unknown> =>
        (adapter as unknown as { capInboundMediaFor: (msg: unknown) => Promise<unknown> }).capInboundMediaFor(m);
      let releaseStep!: () => void;
      const pageCalls: string[] = [];
      const pageMsg1: Record<string, unknown> & { mediaData: { mediaStage: string } } = {
        type: 'video',
        mimetype: 'video/mp4',
        filename: 'clip1.mp4',
        directPath: '/v/1',
        mediaData: { mediaStage: 'RESOLVED' },
        downloadMedia: () => Promise.resolve(),
      };
      const pageMsg2 = {
        type: 'video',
        mimetype: 'video/mp4',
        filename: 'clip2.mp4',
        directPath: '/v/2',
        mediaData: { mediaStage: 'RESOLVED' },
        downloadMedia: () => Promise.resolve(),
      };
      g.window = {
        require: (name: string) => {
          if (name === 'WAWebCollections') {
            return {
              Msg: {
                get: (id: string) => (id === 'M1' ? pageMsg1 : id === 'M2' ? pageMsg2 : undefined),
                getMessagesById: () => Promise.resolve({ messages: [] }),
              },
            };
          }
          if (name === 'WAWebMmsMsgMediaType') return {};
          return {
            downloadManager: {
              downloadAndMaybeDecrypt: (opts: Record<string, unknown>) => {
                if (opts.directPath === '/v/1') {
                  return new Promise<ArrayBuffer>(resolve => {
                    releaseStep = () => resolve(new ArrayBuffer(4));
                  });
                }
                return Promise.resolve(new ArrayBuffer(4));
              },
            },
          };
        },
        WWebJS: { arrayBufferToBase64Async: (b: ArrayBuffer) => Promise.resolve(Buffer.from(b).toString('base64')) },
      };
      const evalTracked = jest.fn((fn: (arg: { msgId: string }) => Promise<unknown>, arg: { msgId: string }) => {
        pageCalls.push(arg.msgId);
        return fn(arg);
      });

      const p1 = runCap({
        id: { _serialized: 'M1' },
        _data: { size: 4, mimetype: 'video/mp4' },
        ...onPage(evalTracked),
      });
      // M2 arrives 25ms later so its own 50ms deadline outlasts M1's deadline and the slot handover.
      await jest.advanceTimersByTimeAsync(25);
      const p2 = runCap({
        id: { _serialized: 'M2' },
        _data: { size: 4, mimetype: 'video/mp4' },
        ...onPage(evalTracked),
      });

      await jest.advanceTimersByTimeAsync(25);
      await expect(p1).resolves.toEqual(expect.objectContaining({ omitted: true }));
      expect(getInboundMediaDownloads().omitted_timeout).toBe(1);
      expect(pageCalls).toEqual(['M1']);

      releaseStep();
      await jest.advanceTimersByTimeAsync(0);
      expect(pageCalls).toEqual(['M1', 'M2']);
      await expect(p2).resolves.toEqual(expect.objectContaining({ data: Buffer.alloc(4).toString('base64') }));
    } finally {
      jest.useRealTimers();
      if (origConc === undefined) delete process.env.INBOUND_MEDIA_CONCURRENCY;
      else process.env.INBOUND_MEDIA_CONCURRENCY = origConc;
      if (origTimeout === undefined) delete process.env.MEDIA_DOWNLOAD_TIMEOUT_MS;
      else process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = origTimeout;
    }
  });

  it("skips WhatsApp Web's resolve step while the cap's worth already runs", async () => {
    const resolveSpy = jest.fn(() => Promise.resolve());
    pageServing(5, { stage: 'INIT', decrypt: notFound, msg: { downloadMedia: resolveSpy } });
    (g.window as { __openwaInboundResolveSteps?: number }).__openwaInboundResolveSteps = 2;

    await expect(
      downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 1000, maxResolveSteps: 2 }),
    ).resolves.toEqual({
      unavailable: 'not_found',
      stageAtEntry: 'INIT',
      status: 404,
      resolveSkipped: 'busy',
      elapsedMs: expect.any(Number) as number,
    });
    expect(resolveSpy).not.toHaveBeenCalled();
    expect((g.window as { __openwaInboundResolveSteps?: number }).__openwaInboundResolveSteps).toBe(2);
  });

  it('counts a resolve step until it settles, whether it resolves or rejects', async () => {
    let settleStep!: () => void;
    pageServing(5, {
      stage: 'INIT',
      decrypt: notFound,
      msg: {
        downloadMedia: function (this: { mediaData: { mediaStage: string } }) {
          return new Promise<void>(resolve => {
            settleStep = () => {
              this.mediaData.mediaStage = 'RESOLVED';
              resolve();
            };
          });
        },
      },
    });
    const run1 = downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 1000, maxResolveSteps: 2 });
    await Promise.resolve();
    await Promise.resolve();
    expect((g.window as { __openwaInboundResolveSteps?: number }).__openwaInboundResolveSteps).toBe(1);
    settleStep();
    await run1;
    expect((g.window as { __openwaInboundResolveSteps?: number }).__openwaInboundResolveSteps).toBe(0);

    let rejectStep!: (err: Error) => void;
    let calls = 0;
    pageServing(5, {
      stage: 'INIT',
      decrypt: notFound,
      msg: {
        downloadMedia: function (this: { mediaData: { mediaStage: string } }) {
          calls++;
          if (calls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectStep = reject;
            });
          }
          this.mediaData.mediaStage = 'RESOLVED';
          return Promise.reject(new Error('step rejected'));
        },
      },
    });
    const run2 = downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 1000, maxResolveSteps: 2 });
    await Promise.resolve();
    await Promise.resolve();
    expect((g.window as { __openwaInboundResolveSteps?: number }).__openwaInboundResolveSteps).toBe(1);
    rejectStep(new Error('step rejected'));
    await run2;
    expect((g.window as { __openwaInboundResolveSteps?: number }).__openwaInboundResolveSteps).toBe(0);
  });

  it('keeps counting a resolve step that outlives its call', async () => {
    const resolveSpy = jest.fn(() => Promise.resolve());
    pageServing(5, {
      stage: 'INIT',
      decrypt: notFound,
      msg: { downloadMedia: () => new Promise<void>(() => undefined) },
    });
    void downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 0, maxResolveSteps: 1 });
    await Promise.resolve();
    await Promise.resolve();
    expect((g.window as { __openwaInboundResolveSteps?: number }).__openwaInboundResolveSteps).toBe(1);

    // Replace Msg.get to return a second message with resolveSpy on the same window.
    const req = (g.window as { require: (m: string) => unknown }).require;
    const msg2 = {
      type: 'video',
      mimetype: 'video/mp4',
      mediaData: { mediaStage: 'INIT' },
      downloadMedia: resolveSpy,
    };
    (g.window as { require: (m: string) => unknown }).require = (name: string) =>
      name === 'WAWebCollections'
        ? { Msg: { get: () => msg2, getMessagesById: () => Promise.resolve({ messages: [] }) } }
        : req(name);

    await expect(
      downloadMediaInPage({ msgId: 'M2', maxBytes: 1000, timeoutMs: 1000, maxResolveSteps: 1 }),
    ).resolves.toEqual({
      unavailable: 'not_found',
      stageAtEntry: 'INIT',
      status: 404,
      resolveSkipped: 'busy',
      elapsedMs: expect.any(Number) as number,
    });
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('decrements __openwaInboundResolveSteps on abort/timeout so the next download is not skipped as busy', async () => {
    jest.useFakeTimers();
    try {
      pageServing(5, {
        stage: 'INIT',
        decrypt: notFound,
        msg: { downloadMedia: () => new Promise<void>(() => undefined) },
      });
      (g.window as { Debug?: unknown }).Debug = { VERSION: '2.3000.1' };

      const first = downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 50, maxResolveSteps: 1 });
      const settled = first.catch((err: unknown) => err);
      await Promise.resolve();
      await Promise.resolve();
      expect((g.window as { __openwaInboundResolveSteps?: number }).__openwaInboundResolveSteps).toBe(1);

      await jest.advanceTimersByTimeAsync(50);
      const err = await settled;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('Inbound media download timed out after 50ms');
      expect((g.window as { __openwaInboundResolveSteps?: number }).__openwaInboundResolveSteps).toBe(0);

      // Subsequent download on the same window runs its resolve step instead of skipping as busy.
      const resolveSpy = jest.fn(function (this: { mediaData: { mediaStage: string } }) {
        this.mediaData.mediaStage = 'RESOLVED';
        return Promise.resolve();
      });
      let attempts = 0;
      const decrypt = jest.fn(() => {
        attempts++;
        if (attempts === 1) return Promise.reject(Object.assign(new Error('not found'), { status: 404 }));
        return Promise.resolve(new Uint8Array([1, 2, 3, 4]).buffer);
      });
      const req = (g.window as { require: (m: string) => unknown }).require;
      const msg2 = {
        type: 'video',
        mimetype: 'video/mp4',
        filename: 'next.mp4',
        mediaData: { mediaStage: 'INIT' },
        downloadMedia: resolveSpy,
      };
      (g.window as { require: (m: string) => unknown }).require = (name: string) => {
        if (name === 'WAWebCollections') {
          return { Msg: { get: () => msg2, getMessagesById: () => Promise.resolve({ messages: [] }) } };
        }
        if (name === 'WAWebDownloadManager') {
          return { downloadManager: { downloadAndMaybeDecrypt: decrypt } };
        }
        return req(name);
      };

      const second = await downloadMediaInPage({ msgId: 'M2', maxBytes: 1000, timeoutMs: 1000, maxResolveSteps: 1 });
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(second).toMatchObject({
        mimetype: 'video/mp4',
        filename: 'next.mp4',
        sizeBytes: 4,
        via: 'after_resolve',
      });
      expect(second).not.toHaveProperty('resolveSkipped');
      expect((g.window as { __openwaInboundResolveSteps?: number }).__openwaInboundResolveSteps).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('passes only the remaining timeout budget to downloadMediaInPage after waiting in the concurrency queue', async () => {
    const origConc = process.env.INBOUND_MEDIA_CONCURRENCY;
    const origTimeout = process.env.MEDIA_DOWNLOAD_TIMEOUT_MS;
    process.env.INBOUND_MEDIA_CONCURRENCY = '1';
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '100';
    jest.useFakeTimers();
    try {
      const adapter = new WhatsAppWebJsAdapter({
        sessionId: 'media-queue-budget',
        sessionDataPath: './data/sessions',
        puppeteer: {},
      });
      const runCap = (msg: unknown): Promise<unknown> =>
        (adapter as unknown as { capInboundMediaFor: (m: unknown) => Promise<unknown> }).capInboundMediaFor(msg);
      const seenTimeouts: Array<number | undefined> = [];
      let releaseFirst!: () => void;
      const eval1 = jest.fn((_fn: unknown, arg: { timeoutMs?: number }) => {
        seenTimeouts.push(arg.timeoutMs);
        return new Promise(resolve => {
          releaseFirst = () =>
            resolve({ mimetype: 'video/mp4', sizeBytes: 3, data: Buffer.alloc(3).toString('base64') });
        });
      });
      const eval2 = jest.fn((_fn: unknown, arg: { timeoutMs?: number }) => {
        seenTimeouts.push(arg.timeoutMs);
        return Promise.resolve({ mimetype: 'video/mp4', sizeBytes: 3, data: Buffer.alloc(3).toString('base64') });
      });

      const first = runCap({ id: { _serialized: 'M1' }, _data: { size: 3, mimetype: 'video/mp4' }, ...onPage(eval1) });
      const second = runCap({ id: { _serialized: 'M2' }, _data: { size: 3, mimetype: 'video/mp4' }, ...onPage(eval2) });

      await jest.advanceTimersByTimeAsync(60);
      releaseFirst();
      await Promise.all([first, second]);

      expect(seenTimeouts).toEqual([100, 40]);
    } finally {
      jest.useRealTimers();
      if (origConc === undefined) delete process.env.INBOUND_MEDIA_CONCURRENCY;
      else process.env.INBOUND_MEDIA_CONCURRENCY = origConc;
      if (origTimeout === undefined) delete process.env.MEDIA_DOWNLOAD_TIMEOUT_MS;
      else process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = origTimeout;
    }
  });

  it('does not abort encrypted media within the AES-CBC + HMAC framing overhead', async () => {
    let observedSignal: AbortSignal | undefined;
    const decrypt = jest.fn((opts: Record<string, unknown>) => {
      observedSignal = opts.signal as AbortSignal | undefined;
      const onProgress = opts.onProgress as ((event: { loaded: number; total: number }) => void) | undefined;
      onProgress?.({ loaded: 1026, total: 1026 });
      return Promise.resolve(new ArrayBuffer(1000));
    });
    pageServing(1000, { msg: { mediaKey: 'enc-key' }, decrypt });

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).resolves.toEqual({
      mimetype: 'video/mp4',
      filename: 'clip.mp4',
      sizeBytes: 1000,
      data: Buffer.alloc(1000).toString('base64'),
    });
    expect(observedSignal?.aborted).toBe(false);
  });

  it('aborts the in-page AbortController signal when timeoutMs expires', async () => {
    jest.useFakeTimers();
    try {
      let observedSignal: AbortSignal | undefined;
      const decrypt = jest.fn((opts: Record<string, unknown>) => {
        observedSignal = opts.signal as AbortSignal | undefined;
        return new Promise<ArrayBuffer>((_resolve, reject) => {
          observedSignal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      });
      pageServing(5, { decrypt });
      (g.window as { Debug?: unknown }).Debug = { VERSION: '2.3000.1' };

      const pending = downloadMediaInPage({ msgId: 'M1', maxBytes: 1000, timeoutMs: 50 });
      const settled = pending.catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(50);

      expect(observedSignal?.aborted).toBe(true);
      const err = await settled;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('Inbound media download timed out after 50ms');
    } finally {
      jest.useRealTimers();
    }
  });

  it('emits omitted marker and logs timeout once when in-page abort fires under capInboundMediaFor', async () => {
    const origTimeout = process.env.MEDIA_DOWNLOAD_TIMEOUT_MS;
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '50';
    jest.useFakeTimers();
    try {
      let observedSignal: AbortSignal | undefined;
      const decrypt = jest.fn((opts: Record<string, unknown>) => {
        observedSignal = opts.signal as AbortSignal | undefined;
        return new Promise<ArrayBuffer>((_resolve, reject) => {
          observedSignal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      });
      pageServing(5, { decrypt });
      const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);

      const pending = cap(understated(runInPage));
      await jest.advanceTimersByTimeAsync(50);

      await expect(pending).resolves.toEqual({
        mimetype: 'video/mp4',
        filename: undefined,
        omitted: true,
        sizeBytes: 10,
      });
      expect(observedSignal?.aborted).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'Inbound media download timed out (MEDIA_DOWNLOAD_TIMEOUT_MS); emitting message without media',
        expect.objectContaining({ msgId: 'M1' }),
      );
    } finally {
      jest.useRealTimers();
      if (origTimeout === undefined) delete process.env.MEDIA_DOWNLOAD_TIMEOUT_MS;
      else process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = origTimeout;
    }
  });

  it('tracks ok, omitted_cap, omitted_error, and omitted_timeout outcomes and warns once per WhatsApp Web build', async () => {
    const origTimeout = process.env.MEDIA_DOWNLOAD_TIMEOUT_MS;
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '50';
    resetInboundMediaDownloads();
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'media-obs',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const runCap = (msg: unknown): Promise<unknown> =>
      (adapter as unknown as { capInboundMediaFor: (m: unknown) => Promise<unknown> }).capInboundMediaFor(msg);
    const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);

    try {
      // 1. ok
      pageServing(4);
      await runCap(understated(runInPage));

      // 2. omitted_cap (pre-gate declared size)
      await runCap({
        id: { _serialized: 'M_BIG' },
        _data: { size: 5000, mimetype: 'video/mp4' },
        ...onPage(runInPage),
      });

      // 3. omitted_cap (post-decrypt / in-page cap)
      pageServing(2000);
      await runCap(understated(runInPage));

      // 4. omitted_error (two failures on build 2.3000.1 -> summary warning emitted once; one on 2.3000.2 -> emitted again)
      pageServing(4, { decrypt: () => Promise.reject(new Error('bad media type')) });
      (g.window as { Debug?: unknown }).Debug = { VERSION: '2.3000.1' };
      await runCap(understated(runInPage));
      await runCap(understated(runInPage));

      pageServing(4, { decrypt: () => Promise.reject(new Error('bad media type')) });
      (g.window as { Debug?: unknown }).Debug = { VERSION: '2.3000.2' };
      await runCap(understated(runInPage));

      // 5. omitted_timeout
      jest.useFakeTimers();
      pageServing(4, {
        decrypt: opts =>
          new Promise<ArrayBuffer>((_resolve, reject) => {
            (opts.signal as AbortSignal).addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
          }),
      });
      const timed = runCap(understated(runInPage));
      await jest.advanceTimersByTimeAsync(50);
      await timed;
      jest.useRealTimers();

      expect(getInboundMediaDownloads()).toEqual({
        ok: 1,
        omitted_cap: 2,
        omitted_error: 3,
        omitted_timeout: 1,
      });

      const buildWarnings = warn.mock.calls.filter(
        ([, ctx]) => (ctx as { action?: string } | undefined)?.action === 'inbound_media_download_build_failure',
      );
      expect(buildWarnings).toHaveLength(2);
      expect(buildWarnings[0][1]).toMatchObject({
        sessionId: 'media-obs',
        action: 'inbound_media_download_build_failure',
        build: '2.3000.1',
      });
      expect(buildWarnings[1][1]).toMatchObject({
        sessionId: 'media-obs',
        action: 'inbound_media_download_build_failure',
        build: '2.3000.2',
      });
    } finally {
      jest.useRealTimers();
      if (origTimeout === undefined) delete process.env.MEDIA_DOWNLOAD_TIMEOUT_MS;
      else process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = origTimeout;
    }
  });

  it('extracts the WhatsApp Web build from multi-line Puppeteer page rejection messages', async () => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'media-multiline',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const runCap = (msg: unknown): Promise<unknown> =>
      (adapter as unknown as { capInboundMediaFor: (m: unknown) => Promise<unknown> }).capInboundMediaFor(msg);
    const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    const multiLineErr = new Error(
      'InvalidMediaFileType: bad type (WhatsApp Web 2.3000.99)\n    at downloadMediaInPage (<anonymous>:12:5)',
    );
    const failingPage = jest.fn().mockRejectedValue(multiLineErr);
    const msg = { id: { _serialized: 'M_ML' }, _data: { size: 10, mimetype: 'video/mp4' }, ...onPage(failingPage) };

    await runCap(msg);
    await runCap(msg);

    const buildWarnings = warn.mock.calls.filter(
      ([, ctx]) => (ctx as { action?: string } | undefined)?.action === 'inbound_media_download_build_failure',
    );
    expect(buildWarnings).toHaveLength(1);
    expect(buildWarnings[0][1]).toMatchObject({
      sessionId: 'media-multiline',
      action: 'inbound_media_download_build_failure',
      build: '2.3000.99',
    });
  });

  // puppeteer rebuilds a page exception from its class name alone, and WhatsApp Web's classes are minified
  // (`t: t`), so the page names the rejection itself, with the build it came from.
  it('names any other download error with its WhatsApp Web build', async () => {
    const failure = Object.assign(new Error('bad type'), { name: 'InvalidMediaFileType', status: 500 });
    pageServing(5, { decrypt: () => Promise.reject(failure) });
    (g.window as { Debug?: unknown }).Debug = { VERSION: '2.3000.1' };

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).rejects.toThrow(
      'InvalidMediaFileType: bad type (WhatsApp Web 2.3000.1)',
    );
  });

  // WhatsApp Web rejects with more than errors: a bare string, or an object that carries only a status
  // (upstream reads e.status === 404), and the operator reads the warning that names it.
  it.each([
    ['a bare string', 'download refused', 'download refused (WhatsApp Web 2.3000.1)'],
    ['an object with only a status', { status: 500 }, 'status 500 (WhatsApp Web 2.3000.1)'],
    [
      'an object with a name and a status',
      { name: 'MediaError', status: 410 },
      'MediaError: status 410 (WhatsApp Web 2.3000.1)',
    ],
    ['nothing at all', undefined, 'unknown rejection (WhatsApp Web 2.3000.1)'],
  ])('names a rejection that is %s', async (_label, rejection, expected) => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    pageServing(5, { decrypt: () => Promise.reject(rejection) });
    (g.window as { Debug?: unknown }).Debug = { VERSION: '2.3000.1' };

    await expect(downloadMediaInPage({ msgId: 'M1', maxBytes: 1000 })).rejects.toThrow(expected);
  });

  // puppeteer ships downloadMediaInPage into the page as Function#toString(), so it can reach nothing of this
  // module: a constant or helper it closes over resolves in Node, where every test above runs it, and throws
  // ReferenceError in the page, where every download then fails. The source is compiled from the file with the
  // project's compiler options and run in a context holding only the page's window and AbortController. The
  // loaded copy is not used: coverage instruments it with counters the page does not have.
  function shippedToPage(): typeof downloadMediaInPage {
    const root = path.join(__dirname, '..', '..', '..');
    const { config } = ts.readConfigFile(path.join(root, 'tsconfig.json'), name => fs.readFileSync(name, 'utf8')) as {
      config: { compilerOptions: Record<string, unknown> };
    };
    const { options } = ts.convertCompilerOptionsFromJson({ ...config.compilerOptions, module: 'CommonJS' }, root);
    const file = fs.readFileSync(path.join(__dirname, 'wwebjs-messaging.ts'), 'utf8');
    const start = file.indexOf('async function downloadMediaInPage');
    expect(start).toBeGreaterThan(-1);
    const compiled = ts.transpileModule(file.slice(start, file.indexOf('\n}\n', start) + 2), {
      compilerOptions: options,
    }).outputText;
    // Declared alongside whatever helpers the compiler hoisted, then sent as its own text, as puppeteer does.
    const declared = vm.runInNewContext(`${compiled}\n;downloadMediaInPage`) as { toString(): string };
    return vm.runInNewContext(`(${declared.toString()})`, {
      window: (globalThis as unknown as { window: unknown }).window,
      AbortController,
      setTimeout,
      clearTimeout,
    }) as typeof downloadMediaInPage;
  }

  const clip = { mimetype: 'video/mp4', filename: 'clip.mp4' };
  it.each<[string, number, PageCase, unknown]>([
    ['a payload within the cap', 3, {}, { ...clip, sizeBytes: 3, data: Buffer.alloc(3).toString('base64') }],
    ['a payload over the cap', 5000, {}, { ...clip, sizeBytes: 5000, data: '' }],
    [
      'unresolved media',
      3,
      { stage: 'INIT' },
      { ...clip, sizeBytes: 3, data: Buffer.alloc(3).toString('base64'), stageAtEntry: 'INIT', via: 'first_fetch' },
    ],
    [
      'a message the page does not hold',
      3,
      { msgId: 'M2' },
      { unavailable: 'no_message', elapsedMs: expect.any(Number) as number },
    ],
    [
      'media the phone is re-uploading',
      3,
      { stage: 'REUPLOADING' },
      { unavailable: 'reuploading', stageAtEntry: 'REUPLOADING', elapsedMs: expect.any(Number) as number },
    ],
    [
      'media whose resolve step fails',
      3,
      { stage: 'INIT', resolvedStage: 'ERROR_MISSING' },
      { ...clip, sizeBytes: 3, data: Buffer.alloc(3).toString('base64'), stageAtEntry: 'INIT', via: 'first_fetch' },
    ],
    [
      'media still fetching after the resolve step',
      3,
      { stage: 'INIT', resolvedStage: 'FETCHING' },
      { ...clip, sizeBytes: 3, data: Buffer.alloc(3).toString('base64'), stageAtEntry: 'INIT', via: 'first_fetch' },
    ],
    [
      'media the server no longer has',
      3,
      { decrypt: notFound },
      { unavailable: 'not_found', stageAtEntry: 'RESOLVED', status: 404, elapsedMs: expect.any(Number) as number },
    ],
    [
      'interactive message resolved via WAWebMmsMsgMediaType',
      3,
      {
        msg: {
          type: 'interactive',
          mimetype: 'image/jpeg',
          filename: undefined,
          interactiveHeader: { mediaType: 'IMAGE' },
        },
        getMsgMediaType: () => 'image',
        decrypt: opts =>
          opts.type === 'image'
            ? Promise.resolve(new ArrayBuffer(3))
            : Promise.reject(new Error(`webMediaType is invalid: ${String(opts.type)}`)),
      },
      { mimetype: 'image/jpeg', filename: undefined, sizeBytes: 3, data: Buffer.alloc(3).toString('base64') },
    ],
    [
      'interactive message falling back via mimetype when WAWebMmsMsgMediaType is absent',
      3,
      {
        msg: { type: 'interactive', mimetype: 'image/jpeg', filename: undefined },
        mmsMediaTypesMissing: true,
        decrypt: opts =>
          opts.type === 'image'
            ? Promise.resolve(new ArrayBuffer(3))
            : Promise.reject(new Error(`webMediaType is invalid: ${String(opts.type)}`)),
      },
      { mimetype: 'image/jpeg', filename: undefined, sizeBytes: 3, data: Buffer.alloc(3).toString('base64') },
    ],
    [
      'hsm message falling back via mimetype when WAWebMmsMsgMediaType is absent',
      3,
      {
        msg: { type: 'hsm', mimetype: 'video/mp4', filename: undefined },
        mmsMediaTypesMissing: true,
        decrypt: opts =>
          opts.type === 'video'
            ? Promise.resolve(new ArrayBuffer(3))
            : Promise.reject(new Error(`webMediaType is invalid: ${String(opts.type)}`)),
      },
      { mimetype: 'video/mp4', filename: undefined, sizeBytes: 3, data: Buffer.alloc(3).toString('base64') },
    ],
    [
      'over-cap payload aborted mid-download via onProgress',
      5000,
      {
        decrypt: opts =>
          new Promise<ArrayBuffer>((resolve, reject) => {
            const signal = opts.signal as AbortSignal;
            const onProgress = opts.onProgress as (e: { loaded: number; total: number }) => void;
            signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
            onProgress({ loaded: 64, total: 5000 });
            if (!signal.aborted) resolve(new ArrayBuffer(5000));
          }),
      },
      { ...clip, sizeBytes: 5000, data: '' },
    ],
  ])('reaches nothing outside the page when it runs there: %s', async (_case, bytes, page, expected) => {
    pageServing(bytes, page);

    await expect(shippedToPage()({ msgId: page.msgId ?? 'M1', maxBytes: 1000, timeoutMs: 30_000 })).resolves.toEqual(
      expected,
    );
  });

  it('reaches nothing outside the page when a download fails with any other error', async () => {
    const failure = Object.assign(new Error('boom'), { status: 500 });
    pageServing(3, { decrypt: () => Promise.reject(failure) });
    (g.window as { Debug?: unknown }).Debug = { VERSION: '2.3000.1' };

    await expect(shippedToPage()({ msgId: 'M1', maxBytes: 1000 })).rejects.toThrow(
      'Error: boom (WhatsApp Web 2.3000.1)',
    );
  });

  // downloadMediaInPage keeps the explicit decrypt of whatsapp-web.js 1.34.7's Message#downloadMedia, with the
  // `mimetype` option current WhatsApp Web builds need, because it measures the decrypted length before encoding.
  // 1.34.8 replaced that method with a read from WhatsApp Web's own blob cache (WWebJS.resolveMediaBlob), which
  // has no such measure. The fingerprint pins that upstream function, comments and formatting aside, so a release
  // that changes how upstream gets at the media fails here and the copy is checked against it again.
  it('matches the media download of the installed whatsapp-web.js', () => {
    const squash = (src: string) =>
      src
        .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
        .replace(/\s+/g, ' ')
        .replace(/ ?([^\w$ ]) ?/g, '$1')
        .replace(/,(?=[)}\]])/g, '');
    const utils = fs.readFileSync(require.resolve('whatsapp-web.js/src/util/Injected/Utils.js'), 'utf8');
    const start = utils.indexOf('window.WWebJS.resolveMediaBlob = async');
    const resolveMediaBlob = squash(utils.slice(start, utils.indexOf('\n    };\n', start)));

    expect(start).toBeGreaterThan(-1);
    expect(createHash('sha256').update(resolveMediaBlob).digest('hex')).toBe(
      'a86f35cd071c58efa582f02eac750b1353458f728a460c5e363a36f8c64f924f',
    );
    // The one page helper the copy still shares with upstream.
    expect(utils).toContain('window.WWebJS.arrayBufferToBase64Async = ');
  });
});

/**
 * The send contract when whatsapp-web.js cannot hand back a usable message (#757).
 *
 * `Client.sendMessage` RESOLVES with `undefined` rather than throwing, collapsing two opposite outcomes
 * into one value (the end of `Client.sendMessage`), and its typings claim `Promise<Message>` — so nothing upstream of
 * these tests catches a regression here.
 */
describe('WhatsAppWebJsAdapter send-result contract', () => {
  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  it('reports a send as failed when the engine resolves without a message', async () => {
    // The dangerous case: `undefined` means EITHER the chat never resolved and nothing was sent, OR the
    // message went out and only its id was unreadable. Indistinguishable here — so this must not be
    // reported as success. A false negative is retryable; a 201 for a message that never left is not.
    const sendMessage = jest.fn().mockResolvedValue(undefined);

    await expect(readyAdapter({ sendMessage }).sendTextMessage('6281200000001@c.us', 'hi')).rejects.toThrow(
      /may not have been delivered/,
    );
    // Regression guard: the old code dereferenced `msg.id` and surfaced an opaque TypeError instead.
    await expect(readyAdapter({ sendMessage }).sendTextMessage('6281200000001@c.us', 'hi')).rejects.not.toThrow(
      TypeError,
    );
  });

  it('returns the empty no-id sentinel when the message exists but its id is unreadable', async () => {
    // A Message instance proves the send happened, so an unreadable id is unambiguously "sent, id
    // unknown" — the shape a future WhatsApp Web re-mangle of `$1` would produce. Never fabricate one.
    const sendMessage = jest.fn().mockResolvedValue({ id: { someFutureName: 'x' }, timestamp: 1700000000 });

    const res = await readyAdapter({ sendMessage }).sendTextMessage('6281200000001@c.us', 'hi');

    expect(res).toEqual({ id: '', timestamp: 1700000000 });
  });

  it('reads a renamed $1 id when the dependency has not normalized it', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { $1: 'true_621@c.us_ABC' }, timestamp: 1700000001 });

    const res = await readyAdapter({ sendMessage }).sendTextMessage('6281200000001@c.us', 'hi');

    expect(res).toEqual({ id: 'true_621@c.us_ABC', timestamp: 1700000001 });
  });

  it('passes a healthy id straight through', async () => {
    const sendMessage = jest
      .fn()
      .mockResolvedValue({ id: { _serialized: 'true_621@c.us_XYZ' }, timestamp: 1700000002 });

    const res = await readyAdapter({ sendMessage }).sendTextMessage('6281200000001@c.us', 'hi');

    expect(res).toEqual({ id: 'true_621@c.us_XYZ', timestamp: 1700000002 });
  });
});

describe('WhatsAppWebJsAdapter message_ack (unreadable id)', () => {
  const wireAckHandler = (): { onMessageAck: jest.Mock; client: EventEmitter } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-ack-test',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { _serialized: 'me@c.us', user: '628123' }, pushname: 'Tester' },
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    (adapter as unknown as { client: unknown }).client = client;
    const onMessageAck = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onMessageAck };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    return { onMessageAck, client };
  };

  it('forwards the ack on a healthy build', () => {
    const { onMessageAck, client } = wireAckHandler();

    client.emit('message_ack', { id: { _serialized: 'ACKED_MSG' } }, 3);

    expect(onMessageAck).toHaveBeenCalledWith('ACKED_MSG', expect.any(String), undefined);
  });

  it('derives the acked message chat as Message._getChatId does', () => {
    // Acks ride outbound messages, so the chat is the recipient, in a group and in a 1:1 chat alike.
    const { onMessageAck, client } = wireAckHandler();

    client.emit(
      'message_ack',
      { id: { _serialized: 'ACKED_OUT' }, fromMe: true, from: 'me@c.us', to: '120363000@g.us' },
      3,
    );
    client.emit(
      'message_ack',
      { id: { _serialized: 'ACKED_DM' }, fromMe: true, from: 'me@c.us', to: '6281200000001@c.us' },
      2,
    );

    expect(onMessageAck).toHaveBeenCalledWith('ACKED_OUT', expect.any(String), '120363000@g.us');
    expect(onMessageAck).toHaveBeenCalledWith('ACKED_DM', expect.any(String), '6281200000001@c.us');
  });

  it('reads a renamed `$1` id when the dependency has not normalized it', () => {
    // The send path recovers from the rename; the ack path must too, or a message sent on an unpatched
    // build can never leave SENT — including via `ack < 0`, the one signal that it failed outright.
    const { onMessageAck, client } = wireAckHandler();

    client.emit('message_ack', { id: { $1: 'ACKED_RENAMED' } }, 3);

    expect(onMessageAck).toHaveBeenCalledWith('ACKED_RENAMED', expect.any(String), undefined);
  });

  it('drops an ack whose id cannot be read instead of passing undefined on', () => {
    // An undefined id reaches the ack UPDATE as `waMessageId = NULL`, which matches nothing (`x = NULL`
    // is never true in SQL). The ack would advance no row and still burn its one-shot retry, leaving the
    // message at SENT with only a misleading "no status row advanced" in the log.
    const { onMessageAck, client } = wireAckHandler();

    client.emit('message_ack', { id: { someFutureName: 'x' } }, 3);

    expect(onMessageAck).not.toHaveBeenCalled();
  });
});

describe('WhatsAppWebJsAdapter puppeteer death detection (browser/page silent death)', () => {
  type PuppeteerFakeClient = EventEmitter & {
    getState: jest.Mock;
    pupBrowser: EventEmitter;
    pupPage: EventEmitter;
    destroy?: jest.Mock;
  };

  const wireAdapter = (
    overrides: { status?: EngineStatus; tearingDown?: boolean; client?: Partial<PuppeteerFakeClient> } = {},
  ): { adapter: WhatsAppWebJsAdapter; client: PuppeteerFakeClient; onDisconnected: jest.Mock } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-pup-death',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupBrowser: new EventEmitter(),
      pupPage: new EventEmitter(),
      ...overrides.client,
    });
    const onDisconnected = jest.fn();
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = { onDisconnected };
    (adapter as unknown as { status: EngineStatus }).status = overrides.status ?? EngineStatus.READY;
    (adapter as unknown as { tearingDown: boolean }).tearingDown = overrides.tearingDown ?? false;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.attachPuppeteerLifecycleListeners();
    return { adapter, client, onDisconnected };
  };

  it('reports the browser process closing or crashing as a disconnect', () => {
    const { adapter, client, onDisconnected } = wireAdapter();

    client.pupBrowser.emit('disconnected');

    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledWith('Browser process closed or crashed');
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('reports a renderer crash (page error) as a disconnect', () => {
    const { adapter, client, onDisconnected } = wireAdapter();

    client.pupPage.emit('error', new Error('Page crashed!'));

    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledWith('Page crashed');
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('reports the page being closed as a disconnect', () => {
    const { adapter, client, onDisconnected } = wireAdapter();

    client.pupPage.emit('close');

    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledWith('Page closed');
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('does not double-report when page error and browser disconnected fire together', () => {
    const { client, onDisconnected } = wireAdapter();

    client.pupPage.emit('error', new Error('Page crashed!'));
    client.pupBrowser.emit('disconnected');
    client.pupPage.emit('close');

    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledWith('Page crashed');
  });

  it.each([
    ['pupBrowser', 'disconnected'],
    ['pupPage', 'error'],
    ['pupPage', 'close'],
  ] as const)('ignores %s %s during an intentional teardown', (handle, event) => {
    const { client, onDisconnected } = wireAdapter({ tearingDown: true });

    client[handle].emit(event, new Error('boom'));

    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('ignores the death events once the status is already DISCONNECTED', () => {
    const { client, onDisconnected } = wireAdapter({ status: EngineStatus.DISCONNECTED });

    client.pupBrowser.emit('disconnected');
    client.pupPage.emit('error', new Error('boom'));
    client.pupPage.emit('close');

    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('ignores the browser disconnected event raised by a deliberate disconnect()', async () => {
    const destroy = jest.fn().mockResolvedValue(undefined);
    const { adapter, client, onDisconnected } = wireAdapter({ client: { destroy } });

    await adapter.disconnect(); // sets tearingDown + DISCONNECTED, then destroys the client
    client.pupBrowser.emit('disconnected');

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(onDisconnected).not.toHaveBeenCalled();
  });
});

describe('WhatsAppWebJsAdapter.probeLiveness (session watchdog probe)', () => {
  const adapterWith = (client: unknown, status: EngineStatus = EngineStatus.READY): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = status;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  it('resolves true when getState() reports CONNECTED', async () => {
    const adapter = adapterWith({ getState: jest.fn().mockResolvedValue(WAState.CONNECTED) });

    await expect(adapter.probeLiveness()).resolves.toBe(true);
  });

  it('resolves false when getState() rejects (page already gone)', async () => {
    const adapter = adapterWith({ getState: jest.fn().mockRejectedValue(new Error('Target closed')) });

    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('resolves false when getState() reports a non-CONNECTED state', async () => {
    const adapter = adapterWith({ getState: jest.fn().mockResolvedValue(WAState.OPENING) });

    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('asks the page when the session awaits operator action, so the watchdog can tell a live page from a dead one', async () => {
    // The watchdog probes ACTION_REQUIRED observe-only; a probe that never asked reported "dead" for a
    // healthy page and could never report the recovery.
    const alive = adapterWith(
      { getState: jest.fn().mockResolvedValue(WAState.CONNECTED) },
      EngineStatus.ACTION_REQUIRED,
    );
    const gone = adapterWith(
      { getState: jest.fn().mockRejectedValue(new Error('Target closed')) },
      EngineStatus.ACTION_REQUIRED,
    );

    await expect(alive.probeLiveness()).resolves.toBe(true);
    await expect(gone.probeLiveness()).resolves.toBe(false);
  });

  it('resolves false without touching the client when the adapter is not READY', async () => {
    const getState = jest.fn();
    const adapter = adapterWith({ getState }, EngineStatus.AUTHENTICATING);

    await expect(adapter.probeLiveness()).resolves.toBe(false);
    expect(getState).not.toHaveBeenCalled();
  });

  it('resolves false when there is no client', async () => {
    await expect(adapterWith(null).probeLiveness()).resolves.toBe(false);
  });

  it('resolves false when getState() hangs past the 10s timeout, leaving no dangling timer', async () => {
    jest.useFakeTimers();
    try {
      const adapter = adapterWith({ getState: jest.fn().mockReturnValue(new Promise<never>(() => {})) });

      const probe = adapter.probeLiveness();
      const assertion = expect(probe).resolves.toBe(false);
      await jest.advanceTimersByTimeAsync(10_000);

      await assertion;
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

// A post-READY WhatsApp Web page navigation is a designed-survivable event: whatsapp-web.js
// re-injects on framenavigated. But getState() rejects until WA Web reboots, so without a grace the
// watchdog (2 failed probes) tears down a session that was about to heal, and every delegate call
// answers a raw 500 while the status still says READY (#1081).
describe('WhatsAppWebJsAdapter navigation re-inject grace (#1081)', () => {
  type NavFakeClient = EventEmitter & {
    getState: jest.Mock;
    getChats?: jest.Mock;
    lastLoggedOut?: boolean;
    pupBrowser: EventEmitter;
    pupPage: EventEmitter & { mainFrame?: () => unknown };
  };

  const wireAdapter = (
    clientOverrides: Partial<NavFakeClient> = {},
  ): { adapter: WhatsAppWebJsAdapter; client: NavFakeClient } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-nav',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      getState: jest
        .fn()
        .mockRejectedValue(new Error('Execution context was destroyed, most likely because of a navigation.')),
      pupBrowser: new EventEmitter(),
      pupPage: new EventEmitter(),
      ...clientOverrides,
    });
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = {};
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    // Mirror the real init order: event handlers first, puppeteer listeners after initialize().
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.attachPuppeteerLifecycleListeners();
    return { adapter, client };
  };

  const navFrame = (url = 'https://web.whatsapp.com/'): { url: () => string } => ({ url: () => url });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('keeps answering the liveness probe while a fresh main-frame navigation is re-injecting', async () => {
    const { adapter, client } = wireAdapter();

    client.pupPage.emit('framenavigated', navFrame());

    await expect(adapter.probeLiveness()).resolves.toBe(true);
  });

  it('stops gracing once the per-navigation window has expired', async () => {
    jest.useFakeTimers();
    const { adapter, client } = wireAdapter();

    client.pupPage.emit('framenavigated', navFrame());
    jest.setSystemTime(Date.now() + NAVIGATION_REINJECT_GRACE_MS);

    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('a navigation loop cannot suppress the watchdog forever: the episode cap denies further grace', async () => {
    jest.useFakeTimers();
    const { adapter, client } = wireAdapter();

    // Re-navigate every 30s: each nav lands inside the previous grace, so the rolling window alone
    // would never expire — only the episode cap ends it.
    client.pupPage.emit('framenavigated', navFrame());
    for (let elapsed = 0; elapsed < NAVIGATION_EPISODE_CAP_MS; elapsed += 30_000) {
      jest.setSystemTime(Date.now() + 30_000);
      client.pupPage.emit('framenavigated', navFrame());
    }

    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it("a completed re-inject (the library's re-emitted 'ready') closes the window", async () => {
    const { adapter, client } = wireAdapter();

    client.pupPage.emit('framenavigated', navFrame());
    client.emit('ready');

    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('does not stamp a post_logout navigation — the credential teardown path must win', async () => {
    const { adapter, client } = wireAdapter();

    client.pupPage.emit('framenavigated', navFrame('https://web.whatsapp.com/?post_logout=1&logout_reason=0'));

    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('does not stamp when upstream has latched a logout (lastLoggedOut)', async () => {
    const { adapter, client } = wireAdapter({ lastLoggedOut: true });

    client.pupPage.emit('framenavigated', navFrame());

    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('does not stamp a subframe navigation', async () => {
    const { adapter, client } = wireAdapter();
    const mainFrame = navFrame();
    client.pupPage.mainFrame = () => mainFrame;

    client.pupPage.emit('framenavigated', navFrame());

    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('never graces past the status gate: a non-READY adapter stays dead to the probe', async () => {
    const { adapter, client } = wireAdapter();

    client.pupPage.emit('framenavigated', navFrame());
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.DISCONNECTED;

    await expect(adapter.probeLiveness()).resolves.toBe(false);
    expect(client.getState).not.toHaveBeenCalled();
  });

  it('also graces a probe that RESOLVES non-CONNECTED during the window (WA Web mid-boot)', async () => {
    const { adapter, client } = wireAdapter();
    client.getState.mockResolvedValue(WAState.OPENING);

    client.pupPage.emit('framenavigated', navFrame());

    await expect(adapter.probeLiveness()).resolves.toBe(true);
  });

  it('stamps a REAL main frame — the page shape production always has', async () => {
    const { adapter, client } = wireAdapter();
    const mainFrame = navFrame();
    client.pupPage.mainFrame = () => mainFrame;

    client.pupPage.emit('framenavigated', mainFrame);

    await expect(adapter.probeLiveness()).resolves.toBe(true);
  });

  it('a CONNECTED probe closes the episode, so a much later navigation gets a fresh grace', async () => {
    jest.useFakeTimers();
    const { adapter, client } = wireAdapter();
    client.getState.mockResolvedValueOnce(WAState.CONNECTED);

    // Episode 1: the re-inject dies silently (no 'ready'), but WA Web's socket comes back —
    // the watchdog's CONNECTED probe is the observed recovery that must close the episode.
    client.pupPage.emit('framenavigated', navFrame());
    await expect(adapter.probeLiveness()).resolves.toBe(true);

    // Hours later, the next routine reload must still be graced — a stale episode anchor would
    // trip the episode cap and hand the healing page straight back to the watchdog.
    jest.setSystemTime(Date.now() + 4 * 60 * 60 * 1000);
    client.pupPage.emit('framenavigated', navFrame());
    await expect(adapter.probeLiveness()).resolves.toBe(true);
  });

  it.each([false, true])('keeps a newer navigation after an older probe settles; previous=%s', async previous => {
    jest.useFakeTimers();
    const { adapter, client } = wireAdapter();
    if (previous) client.pupPage.emit('framenavigated', navFrame());
    let resolve!: (state: WAState) => void;
    client.getState.mockReturnValueOnce(
      new Promise<WAState>(done => {
        resolve = done;
      }),
    );
    const probe = adapter.probeLiveness();
    client.pupPage.emit('framenavigated', navFrame());
    resolve(WAState.CONNECTED);
    await expect(probe).resolves.toBe(true);
    await expect(adapter.getChats()).rejects.toBeInstanceOf(EngineNotReadyError);
  });

  it('keeps a newer recovery episode when overlapping probes settle out of order', async () => {
    jest.useFakeTimers();
    const { adapter, client } = wireAdapter();
    let first!: (state: WAState) => void;
    let second!: (state: WAState) => void;
    client.getState
      .mockReturnValueOnce(
        new Promise<WAState>(done => {
          first = done;
        }),
      )
      .mockReturnValueOnce(
        new Promise<WAState>(done => {
          second = done;
        }),
      );
    const older = adapter.probeLiveness();
    client.pupPage.emit('framenavigated', navFrame());
    const current = adapter.probeLiveness();
    second(WAState.CONNECTED);
    await expect(current).resolves.toBe(true);
    const lifecycle = (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle;
    expect(lifecycle.isInNavigationReinjectWindow()).toBe(false);
    client.pupPage.emit('framenavigated', navFrame());
    first(WAState.CONNECTED);
    await expect(older).resolves.toBe(true);
    expect(lifecycle.isInNavigationReinjectWindow()).toBe(true);
    await expect(adapter.getChats()).rejects.toBeInstanceOf(EngineNotReadyError);
  });

  it('does not report a transport-matching error as death inside the window (in-flight race)', () => {
    const { adapter, client } = wireAdapter();
    const report = (adapter as unknown as { reportIfPageTransportError: (e: unknown, c: string) => void })
      .reportIfPageTransportError;

    client.pupPage.emit('framenavigated', navFrame());
    report.call(
      adapter,
      new Error('Protocol error (Runtime.callFunctionOn): Execution context was destroyed.'),
      'getChats',
    );

    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });

  describe('a call the reload kills while it runs, before the window is stamped', () => {
    // What CDP answers for a call running when the page navigates, passed on by puppeteer with its prefix. The
    // navigation itself is dispatched on a later turn, so the call's catch runs before the window exists.
    const IN_FLIGHT = 'Protocol error (Runtime.callFunctionOn): Execution context was destroyed.';
    const GROUP = '120363000000000000@g.us';

    const wire = (overrides: Record<string, jest.Mock>) => {
      const onDisconnected = jest.fn();
      const { adapter, client } = wireAdapter(overrides as Partial<NavFakeClient>);
      (adapter as unknown as { callbacks: unknown }).callbacks = { onDisconnected };
      const navigateLater = async (): Promise<void> => {
        await new Promise(resolve => setImmediate(resolve));
        client.pupPage.emit('framenavigated', navFrame());
      };
      return { adapter, client, onDisconnected, navigateLater };
    };

    it('answers a read with the reload 409 and keeps the session ready', async () => {
      const { adapter, onDisconnected, navigateLater } = wire({
        getNumberId: jest.fn().mockRejectedValue(new Error(IN_FLIGHT)),
      });

      await expect(adapter.getNumberId('628123456789')).rejects.toEqual(
        expect.objectContaining({
          message: PAGE_RELOADING_MESSAGE,
          response: expect.objectContaining({ code: 'ENGINE_PAGE_RELOADING', retryAfterSeconds: 5 }) as unknown,
        }),
      );
      await navigateLater();

      expect(adapter.getStatus()).toBe(EngineStatus.READY);
      expect(onDisconnected).not.toHaveBeenCalled();
    });

    it('answers a send that dies that way as one that may have gone out, and keeps the session ready', async () => {
      const { adapter, onDisconnected, navigateLater } = wire({
        sendMessage: jest.fn().mockRejectedValue(new Error(IN_FLIGHT)),
      });

      await expect(adapter.sendTextMessage(GROUP, 'hi')).rejects.toThrow(PAGE_RELOADED_DURING_SEND_MESSAGE);
      await navigateLater();

      expect(adapter.getStatus()).toBe(EngineStatus.READY);
      expect(onDisconnected).not.toHaveBeenCalled();
    });

    it('answers a reply whose quoted message read dies that way with the reload 409', async () => {
      const { adapter, onDisconnected, navigateLater } = wire({
        getChatById: jest.fn().mockRejectedValue(new Error(IN_FLIGHT)),
      });

      const error = await adapter.replyToMessage(GROUP, 'Q1', 'hi').catch((e: unknown) => e);
      expect(error).toEqual(
        expect.objectContaining({
          message: PAGE_RELOADING_MESSAGE,
          response: expect.objectContaining({ code: 'ENGINE_PAGE_RELOADING', retryAfterSeconds: 5 }) as unknown,
        }),
      );
      // Nothing was sent, so a keyed send frees its key for the retry the 409 asks for.
      expect(provesNothingSent(error)).toBe(true);
      await navigateLater();

      expect(adapter.getStatus()).toBe(EngineStatus.READY);
      expect(onDisconnected).not.toHaveBeenCalled();
    });

    it('still reports the session dead when the page then closes', async () => {
      const { adapter, client, onDisconnected } = wire({
        getNumberId: jest.fn().mockRejectedValue(new Error(IN_FLIGHT)),
      });

      await expect(adapter.getNumberId('628123456789')).rejects.toBeInstanceOf(EngineNotReadyError);
      client.pupPage.emit('close');

      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect(onDisconnected).toHaveBeenCalledWith('Page closed');
    });

    it('still reports a closed target as a death', async () => {
      const { adapter, onDisconnected } = wire({
        getNumberId: jest.fn().mockRejectedValue(new Error('Protocol error (Runtime.callFunctionOn): Target closed')),
      });

      await expect(adapter.getNumberId('628123456789')).rejects.toBeInstanceOf(EngineTransportError);

      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect(onDisconnected).toHaveBeenCalledWith('Page transport error during getNumberId');
    });
  });

  it('reports a transport-matching error as death again once the window expired', () => {
    jest.useFakeTimers();
    const { adapter, client } = wireAdapter();
    const report = (adapter as unknown as { reportIfPageTransportError: (e: unknown, c: string) => void })
      .reportIfPageTransportError;

    client.pupPage.emit('framenavigated', navFrame());
    jest.setSystemTime(Date.now() + NAVIGATION_REINJECT_GRACE_MS);
    report.call(adapter, new Error('Protocol error: Target closed'), 'getChats');

    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('answers engine operations with a retryable 409 while the page is re-injecting', async () => {
    const { adapter, client } = wireAdapter();
    const evaluate = jest.fn().mockResolvedValue([]);
    (client.pupPage as unknown as { evaluate: jest.Mock }).evaluate = evaluate;

    client.pupPage.emit('framenavigated', navFrame());

    await expect(adapter.getChats()).rejects.toBeInstanceOf(EngineNotReadyError);
    await expect(adapter.getChats()).rejects.toThrow(/reload/i);
    // The one read is the adapter's own, asking at the navigation whether the page kept its helpers. Neither
    // refused operation reached the page.
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it('lets engine operations through again once the window has expired', async () => {
    jest.useFakeTimers();
    const { adapter, client } = wireAdapter();
    (client.pupPage as unknown as { evaluate: jest.Mock }).evaluate = jest.fn().mockResolvedValue([]);

    client.pupPage.emit('framenavigated', navFrame());
    jest.setSystemTime(Date.now() + NAVIGATION_REINJECT_GRACE_MS);

    await expect(adapter.getChats()).resolves.toEqual([]);
  });
});

describe('WhatsAppWebJsAdapter stale Singleton cleanup (pre-launch)', () => {
  const SESSION_ID = 'sess-singleton';
  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: SESSION_ID, sessionDataPath: './data/sessions', puppeteer: {} });

  let rmSpy: jest.SpyInstance;
  let clientInitSpy: jest.SpyInstance;
  let savedWebVersion: string | undefined;

  beforeEach(() => {
    // Keep initialize() offline: 'off' skips the wa-version registry fetch in resolveWebVersionPin.
    savedWebVersion = process.env.WWEBJS_WEB_VERSION;
    process.env.WWEBJS_WEB_VERSION = 'off';
    rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    // Stub Client.prototype.initialize so the real wwebjs Client is built but no browser launches.
    // (Structural cast: the wwebjs Client typings don't resolve under the lint project.)
    clientInitSpy = jest
      .spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    rmSpy.mockRestore();
    clientInitSpy.mockRestore();
    if (savedWebVersion === undefined) {
      delete process.env.WWEBJS_WEB_VERSION;
    } else {
      process.env.WWEBJS_WEB_VERSION = savedWebVersion;
    }
  });

  it('removes the three Singleton files from the LocalAuth profile dir right before client.initialize()', async () => {
    const order: string[] = [];
    rmSpy.mockImplementation(() => {
      order.push('rm');
      return Promise.resolve(undefined);
    });
    clientInitSpy.mockImplementation(() => {
      order.push('client.initialize');
      return Promise.resolve(undefined);
    });

    await newAdapter().initialize({});

    // Same dir LocalAuth uses as userDataDir: <resolved dataPath>/session-<clientId>.
    const profileDir = path.join(path.resolve('./data/sessions'), `session-${SESSION_ID}`);
    expect(rmSpy).toHaveBeenCalledTimes(3);
    expect(rmSpy).toHaveBeenCalledWith(path.join(profileDir, 'SingletonLock'), { force: true });
    expect(rmSpy).toHaveBeenCalledWith(path.join(profileDir, 'SingletonSocket'), { force: true });
    expect(rmSpy).toHaveBeenCalledWith(path.join(profileDir, 'SingletonCookie'), { force: true });
    expect(clientInitSpy).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['rm', 'rm', 'rm', 'client.initialize']);
  });

  it('still initializes when the Singleton files cannot be removed (best-effort, never fails the start)', async () => {
    rmSpy.mockRejectedValue(new Error('EPERM: operation not permitted'));

    await expect(newAdapter().initialize({})).resolves.toBeUndefined();

    expect(rmSpy).toHaveBeenCalledTimes(3); // all three attempted even though each failed
    expect(clientInitSpy).toHaveBeenCalledTimes(1);
  });
});

describe('WhatsAppWebJsAdapter orphaned Chromium sweep (pre-launch)', () => {
  const SESSION_ID = 'sess-orphan';
  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: SESSION_ID, sessionDataPath: './data/sessions', puppeteer: {} });

  type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

  let execFileSpy: jest.SpyInstance;
  let killSpy: jest.SpyInstance;
  let rmSpy: jest.SpyInstance;
  let clientInitSpy: jest.SpyInstance;
  let savedWebVersion: string | undefined;

  // execFile is overloaded, so spy through a structural shape like the Client.prototype spies above.
  // The adapter invokes it as execFile('ps', args, opts, callback); the callback is always last.
  const mockPsResult = (result: { stdout?: string; error?: Error }): void => {
    execFileSpy.mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as ExecFileCallback;
      cb(result.error ?? null, result.stdout ?? '', '');
    });
  };
  // `ps -eo pid=,args=` rows: leading whitespace, pid, then the full command line.
  const psTable = (rows: [number, string][]): string => rows.map(([pid, args]) => `  ${pid} ${args}`).join('\n') + '\n';
  const loggerLogSpy = (adapter: WhatsAppWebJsAdapter): jest.SpyInstance => {
    const logger = (adapter as unknown as { logger: { log: (message: string, context?: unknown) => void } }).logger;
    return jest.spyOn(logger, 'log').mockImplementation(() => undefined);
  };

  beforeEach(() => {
    // Keep initialize() offline: 'off' skips the wa-version registry fetch in resolveWebVersionPin.
    savedWebVersion = process.env.WWEBJS_WEB_VERSION;
    process.env.WWEBJS_WEB_VERSION = 'off';
    // Default: an empty process table (nothing to sweep); tests override via mockPsResult.
    execFileSpy = jest
      .spyOn(childProcess as unknown as { execFile: (...args: unknown[]) => void }, 'execFile')
      .mockImplementation((...args: unknown[]) => {
        (args[args.length - 1] as ExecFileCallback)(null, '', '');
      });
    // Never let a test signal a real process.
    killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);
    rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    // Stub Client.prototype.initialize so the real wwebjs Client is built but no browser launches.
    clientInitSpy = jest
      .spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    execFileSpy.mockRestore();
    killSpy.mockRestore();
    rmSpy.mockRestore();
    clientInitSpy.mockRestore();
    if (savedWebVersion === undefined) {
      delete process.env.WWEBJS_WEB_VERSION;
    } else {
      process.env.WWEBJS_WEB_VERSION = savedWebVersion;
    }
  });

  it('appends the --openwa-session marker to the puppeteer args handed to the Client', async () => {
    const adapter = newAdapter();

    await adapter.initialize({});

    const client = (adapter as unknown as { client: { options: { puppeteer?: { args?: string[] } } } }).client;
    expect(client.options.puppeteer?.args).toContain(`--openwa-session=${SESSION_ID}`);
  });

  it('does not mutate the caller-owned puppeteer args array shared across sessions', async () => {
    // Every adapter receives the SAME array instance — ConfigService.get() returns a live reference
    // into the cached config tree, via the plugin path (engine/builtin/whatsapp-web-js). Appending
    // in place therefore rewrites global config for the rest of the process lifetime, leaking one
    // session's flags (proxy, session marker) into every later launch. Without the defensive copy
    // this assertion sees both session markers accumulate.
    const sharedArgs = ['--no-sandbox'];
    const argsFor = async (sessionId: string): Promise<string[] | undefined> => {
      const adapter = new WhatsAppWebJsAdapter({
        sessionId,
        sessionDataPath: './data/sessions',
        puppeteer: { args: sharedArgs },
      });
      await adapter.initialize({});
      return (adapter as unknown as { client: { options: { puppeteer?: { args?: string[] } } } }).client.options
        .puppeteer?.args;
    };

    await argsFor('sess-a');
    const argsB = await argsFor('sess-b');

    expect(sharedArgs).toEqual(['--no-sandbox']);
    expect(argsB).toContain('--openwa-session=sess-b');
    // The cross-session leak that let a restart of sess-a SIGKILL sess-b's live browser: the sweep
    // substring-matches this marker against the full `ps` command line.
    expect(argsB).not.toContain('--openwa-session=sess-a');
  });

  describe('the browser locale', () => {
    const argsWith = async (args: unknown): Promise<string[] | undefined> => {
      const adapter = new WhatsAppWebJsAdapter({
        sessionId: SESSION_ID,
        sessionDataPath: './data/sessions',
        puppeteer: { args: args as string[] },
      });
      await adapter.initialize({});
      return (adapter as unknown as { client: { options: { puppeteer?: { args?: string[] } } } }).client.options
        .puppeteer?.args;
    };

    it('is pinned on configured args as it is on the defaults', async () => {
      const args = await argsWith(['--no-sandbox']);

      expect(args).toEqual(expect.arrayContaining(['--no-sandbox', `--lang=${PINNED_BROWSER_LOCALE}`]));
    });

    it('keeps a locale the configured args already set', async () => {
      const args = await argsWith(['--no-sandbox', '--lang=pt-BR']);

      expect(args).toContain('--lang=pt-BR');
      expect(args).not.toContain(`--lang=${PINNED_BROWSER_LOCALE}`);
    });

    it('falls back to the pinned defaults when the configured args are not a list', async () => {
      const args = await argsWith('--no-sandbox');

      expect(args).toEqual(expect.arrayContaining([...DEFAULT_PUPPETEER_ARGS, `--lang=${PINNED_BROWSER_LOCALE}`]));
      expect(args).not.toContain('-');
    });
  });

  it('SIGKILLs a Chromium process carrying this session marker and logs the sweep', async () => {
    mockPsResult({
      stdout: psTable([
        [
          1501,
          `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless --openwa-session=${SESSION_ID}`,
        ],
        [1502, '/usr/bin/node dist/main.js'],
      ]),
    });
    const adapter = newAdapter();
    const logSpy = loggerLogSpy(adapter);

    await adapter.initialize({});

    expect(execFileSpy).toHaveBeenCalledTimes(1);
    // No shell: ps is exec'd directly with an argv array, an options object, and a callback.
    expect(execFileSpy).toHaveBeenCalledWith('ps', ['-eo', 'pid=,args='], expect.any(Object), expect.any(Function));
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenCalledWith(1501, 'SIGKILL');
    expect(logSpy).toHaveBeenCalledWith(
      'Killed 1 orphaned Chromium process(es) left over from a previous process lifetime',
      {
        sessionId: SESSION_ID,
        pids: [1501],
      },
    );
  });

  it('does NOT kill a non-browser process that merely carries the marker string', async () => {
    mockPsResult({
      stdout: psTable([
        [1601, `/bin/grep --openwa-session=${SESSION_ID}`],
        [1602, `/usr/bin/node scan-sessions.js --openwa-session=${SESSION_ID}`],
      ]),
    });

    await newAdapter().initialize({});

    expect(killSpy).not.toHaveBeenCalled();
  });

  it('does NOT kill a Chromium process belonging to a different session', async () => {
    mockPsResult({
      stdout: psTable([[1701, '/usr/lib/chromium/chromium --headless --no-sandbox --openwa-session=session-lain']]),
    });

    await newAdapter().initialize({});

    expect(killSpy).not.toHaveBeenCalled();
  });

  it('does NOT kill a live sibling whose marker merely SHARES A PREFIX with ours (sess vs sess-2)', async () => {
    // `--openwa-session=sess-orphan` is a substring of `--openwa-session=sess-orphan-2`: a substring
    // match would SIGKILL the sibling's live browser; the token-exact match must spare it.
    mockPsResult({
      stdout: psTable([
        [1801, `/usr/lib/chromium/chromium --headless --no-sandbox --openwa-session=${SESSION_ID}-2`],
        [1802, `/usr/lib/chromium/chromium --headless --no-sandbox --openwa-session=${SESSION_ID}extra`],
      ]),
    });

    await newAdapter().initialize({});

    expect(killSpy).not.toHaveBeenCalled();
  });

  it('kills the orphan when the marker is the LAST token on the command line', async () => {
    mockPsResult({
      stdout: psTable([[1803, `/usr/lib/chromium/chromium --headless --no-sandbox --openwa-session=${SESSION_ID}`]]),
    });

    await newAdapter().initialize({});

    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenCalledWith(1803, 'SIGKILL');
  });

  it('skips the sweep on platforms other than darwin/linux (no ps, no kill)', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await newAdapter().initialize({});
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }

    expect(execFileSpy).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('still initializes when ps fails (best-effort, never fails the start)', async () => {
    mockPsResult({ error: new Error('spawn ps ENOENT') });

    await expect(newAdapter().initialize({})).resolves.toBeUndefined();

    expect(killSpy).not.toHaveBeenCalled();
    expect(clientInitSpy).toHaveBeenCalledTimes(1);
  });

  it('runs the orphan sweep before the Singleton cleanup and client.initialize()', async () => {
    const order: string[] = [];
    execFileSpy.mockImplementation((...args: unknown[]) => {
      order.push('ps');
      (args[args.length - 1] as ExecFileCallback)(
        null,
        psTable([[1801, `/usr/bin/chromium --headless --openwa-session=${SESSION_ID}`]]),
        '',
      );
    });
    killSpy.mockImplementation(() => {
      order.push('kill');
      return true;
    });
    rmSpy.mockImplementation(() => {
      order.push('rm');
      return Promise.resolve(undefined);
    });
    clientInitSpy.mockImplementation(() => {
      order.push('client.initialize');
      return Promise.resolve(undefined);
    });

    await newAdapter().initialize({});

    expect(order).toEqual(['ps', 'kill', 'rm', 'rm', 'rm', 'client.initialize']);
  });
});

describe('WhatsAppWebJsAdapter page transport error detection (wedged page fast-path, wwebjs #5728)', () => {
  const readyAdapter = (client: unknown): { adapter: WhatsAppWebJsAdapter; onDisconnected: jest.Mock } => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    const onDisconnected = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onDisconnected };
    return { adapter, onDisconnected };
  };

  // A wedged page fires no events while still reporting CONNECTED, so a failed operation carrying a
  // transport-death signature is the earliest signal — it must route through the disconnect path.
  it.each([
    'Protocol error: Target closed',
    'Protocol error (Runtime.callFunctionOn): Target closed.',
    'TargetClosedError: page closed',
    'Attempted to use detached Frame',
    'Session closed',
    'Connection closed',
  ])('reports a failed send carrying "%s" as a disconnect', async message => {
    const sendMessage = jest.fn().mockRejectedValue(new Error(message));
    const { adapter, onDisconnected } = readyAdapter({ sendMessage });

    await expect(adapter.sendTextMessage('628111@c.us', 'hi')).rejects.toThrow(message);

    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledWith('Page transport error during sendMessage');
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  // Ordinary operation failures must NOT trip the death path — the error only propagates to the caller.
  it.each(['WhatsApp rate limit', 'Evaluation failed: TypeError: x is not a function'])(
    'does not report an ordinary send failure (%s) as a disconnect',
    async message => {
      const sendMessage = jest.fn().mockRejectedValue(new Error(message));
      const { adapter, onDisconnected } = readyAdapter({ sendMessage });

      await expect(adapter.sendTextMessage('628111@c.us', 'hi')).rejects.toThrow(message);

      expect(onDisconnected).not.toHaveBeenCalled();
      expect(adapter.getStatus()).toBe(EngineStatus.READY);
    },
  );

  it('converts a transport error from a getter into a 503 (getContacts)', async () => {
    // #1501: getContacts now reads via pupPage.evaluate(readLeanContacts) so the liveness probe is
    // not starved; a dead page rejects the evaluate the same way client.getContacts() used to.
    const evaluate = jest.fn().mockRejectedValue(new Error('Protocol error: Target closed'));
    const { adapter, onDisconnected } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).rejects.toBeInstanceOf(EngineTransportError);
    expect(onDisconnected).toHaveBeenCalledWith('Page transport error during getContacts');
  });

  // #1476: a raw wwebjs contact carries its wid under `_serialized` or, on a renamed WA Web build,
  // under `$1` (see readWid). Both shapes must map to the same library-agnostic Contact.
  it('maps both the `_serialized` and the renamed `$1` id shapes in getContacts', async () => {
    const raw = [
      {
        id: { _serialized: '111@c.us' },
        name: 'Alice',
        pushname: 'Ally',
        number: '111',
        isMyContact: true,
        isBlocked: false,
      },
      { id: { $1: '222@c.us' }, name: 'Bob', pushname: 'Bobby', number: '222', isMyContact: false, isBlocked: true },
    ];
    const evaluate = jest.fn().mockResolvedValue({ rows: raw, failed: 0 });
    const { adapter } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).resolves.toEqual([
      { id: '111@c.us', name: 'Alice', pushName: 'Ally', number: '111', isMyContact: true, isBlocked: false },
      { id: '222@c.us', name: 'Bob', pushName: 'Bobby', number: '222', isMyContact: false, isBlocked: true },
    ]);
    // The whole address book is read in a single in-page walk, not re-fetched per page.
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  // A contact migrated to privacy-id addressing is two WhatsApp Web records, its LID and its phone.
  // whatsapp-web.js answers the LID record under the phone id (a plain string, the model's `phoneNumber`)
  // but leaves `number` at the LID's digits, so the phone id came back twice, once with the wrong number.
  const lidRecord = {
    id: '628111@c.us',
    pushname: 'Ally',
    number: '262813461250071',
    isMyContact: false,
    isBlocked: false,
  };
  const phoneRecord = {
    id: { _serialized: '628111@c.us' },
    name: 'Alice',
    number: '628111',
    isMyContact: true,
    isBlocked: false,
  };

  it.each([
    ['the LID record first', [lidRecord, phoneRecord]],
    ['the phone record first', [phoneRecord, lidRecord]],
  ])('lists a contact held as a LID and a phone record once, with its phone as number (%s)', async (_order, rows) => {
    const evaluate = jest.fn().mockResolvedValue({ rows, failed: 0 });
    const { adapter } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).resolves.toEqual([
      { id: '628111@c.us', name: 'Alice', pushName: 'Ally', number: '628111', isMyContact: true, isBlocked: false },
    ]);
  });

  it('keeps a folded contact where its first copy was, and a block on either copy survives', async () => {
    const other = { id: { _serialized: '999@c.us' }, name: 'Zed', number: '999', isMyContact: true, isBlocked: false };
    const evaluate = jest.fn().mockResolvedValue({
      rows: [lidRecord, other, { ...phoneRecord, isBlocked: true }],
      failed: 0,
    });
    const { adapter } = readyAdapter({ pupPage: { evaluate } });

    const contacts = await adapter.getContacts();

    expect(contacts.map(c => c.id)).toEqual(['628111@c.us', '999@c.us']);
    expect(contacts[0].isBlocked).toBe(true);
  });

  it('leaves a LID with no known phone under its @lid id and the number WhatsApp Web gave', async () => {
    const unresolved = {
      id: { _serialized: '262813461250071@lid' },
      number: '262813461250071',
      isMyContact: false,
      isBlocked: false,
    };
    const evaluate = jest.fn().mockResolvedValue({ rows: [unresolved], failed: 0 });
    const { adapter } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).resolves.toEqual([
      { id: '262813461250071@lid', number: '262813461250071', isMyContact: false, isBlocked: false },
    ]);
  });

  it('getContactById gives a contact answered under its phone id that phone as number', async () => {
    const getContactById = jest.fn().mockResolvedValue({ ...lidRecord, name: 'Alice', isMyContact: true });
    const { adapter } = readyAdapter({ getContactById });

    await expect(adapter.getContactById('262813461250071@lid')).resolves.toEqual({
      id: '628111@c.us',
      name: 'Alice',
      pushName: 'Ally',
      number: '628111',
      isMyContact: true,
      isBlocked: false,
    });
  });

  // #1476: an entry with no readable wid under either name (a shape wwebjs itself sometimes returns)
  // must not reject the whole address book — it is dropped and counted instead.
  it('skips a contact with no readable id and counts it in the warn log, keeping the rest', async () => {
    const good1 = { id: { _serialized: '111@c.us' }, name: 'Alice', number: '111' };
    const unreadable = { id: {}, name: 'Ghost', number: '000' };
    const good2 = { id: { $1: '222@c.us' }, name: 'Bob', number: '222' };
    const evaluate = jest.fn().mockResolvedValue({ rows: [good1, unreadable, good2], failed: 0 });
    const { adapter } = readyAdapter({ pupPage: { evaluate } });
    const logger = (adapter as unknown as { logger: { warn: (m: string) => void } }).logger;
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    const contacts = await adapter.getContacts();

    expect(contacts.map(c => c.id)).toEqual(['111@c.us', '222@c.us']);
    expect(warnSpy).toHaveBeenCalledWith('Skipped 1 contact(s) without a serialized id');
  });

  // #1720: a contact model WhatsApp Web cannot read is skipped in-page; the rest of the address
  // book still answers, and the count and first error reach one warn line.
  it('keeps the readable contacts when WhatsApp Web could not read some, and warns once', async () => {
    const good = { id: { _serialized: '111@c.us' }, name: 'Alice', number: '111' };
    const evaluate = jest.fn().mockResolvedValue({
      rows: [good],
      failed: 2,
      firstError: 'getAlternateUserWid - Invalid get call using deviceWid',
    });
    const { adapter, onDisconnected } = readyAdapter({ pupPage: { evaluate } });
    const logger = (adapter as unknown as { logger: { warn: (m: string, c?: unknown) => void } }).logger;
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    const contacts = await adapter.getContacts();

    expect(contacts.map(c => c.id)).toEqual(['111@c.us']);
    expect(warnSpy).toHaveBeenCalledWith('Skipped 2 contact(s) WhatsApp Web could not read', {
      error: 'getAlternateUserWid - Invalid get call using deviceWid',
    });
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  // When no model at all could be read, the page is broken as a whole; an empty 200 would read as an
  // address book with every contact deleted, so the failure still reaches the caller.
  it('fails the read when WhatsApp Web could not read any contact', async () => {
    const evaluate = jest.fn().mockResolvedValue({ rows: [], failed: 3, firstError: 'x is not a function' });
    const { adapter, onDisconnected } = readyAdapter({ pupPage: { evaluate } });
    const logger = (adapter as unknown as { logger: { error: (m: string) => void } }).logger;
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const reason =
      'WhatsApp Web could not read any unblocked contact (3 failed, 0 without an id, 0 blocked read): x is not a function';

    const failure = adapter.getContacts();
    await expect(failure).rejects.toThrow(reason);
    // The documented 500 carries its reason: a bare Error would answer Nest's context-free one.
    await expect(failure).rejects.toBeInstanceOf(InternalServerErrorException);
    // Nest does not log an HttpException, so the page-wide failure needs its own server log line.
    expect(errorSpy).toHaveBeenCalledWith(reason);
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  // Models that failed plus rows that came back without a readable id leave nothing to list: the
  // same page-wide failure, not an empty address book.
  it('fails the read when the only rows left after a partial failure have no readable id', async () => {
    const evaluate = jest.fn().mockResolvedValue({ rows: [{ id: {}, number: '1' }], failed: 2, firstError: 'boom' });
    const { adapter } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).rejects.toThrow(
      'WhatsApp Web could not read any unblocked contact (2 failed, 1 without an id, 0 blocked read): boom',
    );
  });

  it('fails the read when no row at all has a readable id', async () => {
    const evaluate = jest.fn().mockResolvedValue({ rows: [{ id: {} }, { id: {} }], failed: 0 });
    const { adapter } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).rejects.toThrow(
      'WhatsApp Web could not read any unblocked contact (0 failed, 2 without an id, 0 blocked read)',
    );
  });

  // getContactModel calls getAlternateUserWid only for an unblocked contact, so a build that breaks
  // that call still reads every blocked row. Blocked survivors alone say nothing about the rest.
  it('fails the read when only blocked contacts survive a failure', async () => {
    const blocked = { id: { _serialized: '9@c.us' }, number: '9', isBlocked: true };
    const evaluate = jest.fn().mockResolvedValue({
      rows: [blocked],
      failed: 499,
      firstError: 'getAlternateUserWid - Invalid get call using deviceWid',
    });
    const { adapter, onDisconnected } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).rejects.toThrow(
      'WhatsApp Web could not read any unblocked contact (499 failed, 0 without an id, 1 blocked read): ' +
        'getAlternateUserWid - Invalid get call using deviceWid',
    );
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('keeps a blocked-only address book when nothing failed, and an empty one', async () => {
    const blocked = { id: { _serialized: '9@c.us' }, number: '9', isBlocked: true };
    const evaluate = jest
      .fn()
      .mockResolvedValueOnce({ rows: [blocked], failed: 0 })
      .mockResolvedValueOnce({ rows: [], failed: 0 });
    const { adapter } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).resolves.toEqual([expect.objectContaining({ id: '9@c.us', isBlocked: true })]);
    await expect(adapter.getContacts()).resolves.toEqual([]);
  });

  // The #1720 shape at scale: a single device-scoped wid among ordinary contacts still answers.
  it('keeps the readable unblocked contacts when one of many could not be read', async () => {
    const rows = Array.from({ length: 499 }, (_, i) => ({ id: { _serialized: `${i}@c.us` }, number: String(i) }));
    const evaluate = jest.fn().mockResolvedValue({ rows, failed: 1, firstError: 'x' });
    const { adapter } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).resolves.toHaveLength(499);
  });

  // A walk over a large address book that outruns Puppeteer's per-command budget got no answer: a
  // 503 the client retries, not a bare 500, and not a death.
  it('answers a protocol timeout on the contact walk with a 503 and reports no death', async () => {
    const evaluate = jest
      .fn()
      .mockRejectedValue(
        new Error(
          "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
        ),
      );
    const { adapter, onDisconnected } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).rejects.toBeInstanceOf(EngineTransportError);
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });

  // A rejection that carries no transport-death signature is an ordinary failure, not a dead page —
  // it must reach the caller unchanged and leave the session READY, unlike the 503 case above.
  it('propagates a non-transport rejection from getContacts untouched and leaves the session READY', async () => {
    const evaluate = jest.fn().mockRejectedValue(new Error('Evaluation failed: TypeError: x is not a function'));
    const { adapter, onDisconnected } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.getContacts()).rejects.toThrow('Evaluation failed: TypeError: x is not a function');

    expect(onDisconnected).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });

  it('getContactById maps the renamed `$1` id shape too', async () => {
    const getContactById = jest.fn().mockResolvedValue({
      id: { $1: '6283330000@c.us' },
      name: 'Cara',
      pushname: 'C',
      number: '6283330000',
      isMyContact: true,
      isBlocked: false,
    });
    const { adapter } = readyAdapter({ getContactById });

    await expect(adapter.getContactById('6283330000@c.us')).resolves.toEqual({
      id: '6283330000@c.us',
      name: 'Cara',
      pushName: 'C',
      number: '6283330000',
      isMyContact: true,
      isBlocked: false,
    });
  });

  it('getContactById returns null for an entry with no readable id', async () => {
    const getContactById = jest.fn().mockResolvedValue({ id: {}, name: 'Ghost', number: '000' });
    const { adapter } = readyAdapter({ getContactById });

    await expect(adapter.getContactById('6281234567890@c.us')).resolves.toBeNull();
  });

  // joinGroupViaInviteCode answers 503 for a transport failure (a refused invite is no longer
  // conflated with a dead page at that call site). The dead page still has to reach the liveness
  // path rather than being reported purely as the caller's bad invite code.
  it('detects a transport error during joinGroupViaInviteCode (a 503 to the caller)', async () => {
    const evaluate = jest.fn().mockRejectedValue(new Error('Protocol error: Target closed'));
    const { adapter, onDisconnected } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.joinGroupViaInviteCode('CODE123')).rejects.toBeInstanceOf(EngineTransportError);

    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledWith('Page transport error during joinGroupViaInviteCode');
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('does not report an ordinary refused invite as a disconnect', async () => {
    const evaluate = jest.fn().mockRejectedValue(new Error('Evaluation failed: invite revoked'));
    const { adapter, onDisconnected } = readyAdapter({ pupPage: { evaluate } });

    await expect(adapter.joinGroupViaInviteCode('BAD')).rejects.toBeInstanceOf(InvalidInviteCodeError);

    expect(onDisconnected).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });

  it('reports nothing when the failure happens during an intentional teardown', async () => {
    const sendMessage = jest.fn().mockRejectedValue(new Error('Protocol error: Target closed'));
    const { adapter, onDisconnected } = readyAdapter({ sendMessage });
    (adapter as unknown as { tearingDown: boolean }).tearingDown = true;

    await expect(adapter.sendTextMessage('628111@c.us', 'hi')).rejects.toThrow('Protocol error: Target closed');

    expect(onDisconnected).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });
});

describe('WhatsAppWebJsAdapter group join + settings + own profile', () => {
  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  describe('joinGroupViaInviteCode', () => {
    it('returns the joined group id the join job answers', async () => {
      const evaluate = jest.fn().mockResolvedValue({ gid: '120363000@g.us' });
      await expect(readyAdapter({ pupPage: { evaluate } }).joinGroupViaInviteCode('CODE123')).resolves.toBe(
        '120363000@g.us',
      );
      expect(evaluate).toHaveBeenCalledWith(joinInviteInPage, 'CODE123');
    });

    it('maps a thrown page error to InvalidInviteCodeError (400)', async () => {
      const evaluate = jest.fn().mockRejectedValue(new Error('Evaluation failed: invite revoked'));
      await expect(readyAdapter({ pupPage: { evaluate } }).joinGroupViaInviteCode('BAD')).rejects.toBeInstanceOf(
        InvalidInviteCodeError,
      );
    });

    it('maps a gid-less result to InvalidInviteCodeError (400)', async () => {
      const evaluate = jest.fn().mockResolvedValue({});
      await expect(readyAdapter({ pupPage: { evaluate } }).joinGroupViaInviteCode('BAD')).rejects.toBeInstanceOf(
        InvalidInviteCodeError,
      );
    });
  });

  describe('setGroupMessagesAdminsOnly / setGroupInfoAdminsOnly', () => {
    // Both are sent in the page, as the property WhatsApp names them. What the page answers is covered in
    // wwebjs-group-write-status.spec.ts.
    const groupClient = (evaluate: jest.Mock) => ({
      getChatById: jest.fn().mockResolvedValue({ isGroup: true }),
      pupPage: { evaluate },
    });

    it.each([
      ['setGroupMessagesAdminsOnly', true, 'announcement', 1],
      ['setGroupMessagesAdminsOnly', false, 'announcement', 0],
      ['setGroupInfoAdminsOnly', true, 'restrict', 1],
      ['setGroupInfoAdminsOnly', false, 'restrict', 0],
    ] as const)('%s(%s) is sent as the property %s with the value %i', async (method, adminsOnly, property, value) => {
      const evaluate = jest.fn().mockResolvedValue({ status: 200 });
      await readyAdapter(groupClient(evaluate))[method]('120363000000000077@g.us', adminsOnly);
      expect(evaluate).toHaveBeenCalledWith(expect.any(Function), {
        kind: 'property',
        chatId: '120363000000000077@g.us',
        property,
        value,
      });
    });

    it('throws GroupNotFoundError (404) when the chat is not a group', async () => {
      const getChatById = jest.fn().mockResolvedValue({ isGroup: false });
      await expect(
        readyAdapter({ getChatById }).setGroupMessagesAdminsOnly('628111@c.us', true),
      ).rejects.toBeInstanceOf(GroupNotFoundError);
    });

    it('throws GroupNotFoundError (404) when the chat id is unknown (getChatById resolves undefined)', async () => {
      const getChatById = jest.fn().mockResolvedValue(undefined);
      await expect(
        readyAdapter({ getChatById }).setGroupMessagesAdminsOnly('120363000000000078@g.us', true),
      ).rejects.toBeInstanceOf(GroupNotFoundError);
    });

    // The nine write routes that previously threw a bare Error('Chat is not a group') for a
    // non-group id (surfacing as an opaque 500) now share this guard: unknown id, 1:1 id and
    // status id are all GroupNotFoundError (404), like the guarded settings writes above. The
    // membership-request approve/reject writes went straight to the page and answered 500 the same way.
    it.each([
      ['addParticipants', (a: WhatsAppWebJsAdapter) => a.addParticipants('628111@c.us', ['628222@c.us'])],
      ['removeParticipants', (a: WhatsAppWebJsAdapter) => a.removeParticipants('628111@c.us', ['628222@c.us'])],
      ['promoteParticipants', (a: WhatsAppWebJsAdapter) => a.promoteParticipants('628111@c.us', ['628222@c.us'])],
      ['demoteParticipants', (a: WhatsAppWebJsAdapter) => a.demoteParticipants('628111@c.us', ['628222@c.us'])],
      ['leaveGroup', (a: WhatsAppWebJsAdapter) => a.leaveGroup('628111@c.us')],
      ['setGroupSubject', (a: WhatsAppWebJsAdapter) => a.setGroupSubject('628111@c.us', 'New subject')],
      ['setGroupDescription', (a: WhatsAppWebJsAdapter) => a.setGroupDescription('628111@c.us', 'New description')],
      ['getGroupInviteCode', (a: WhatsAppWebJsAdapter) => a.getGroupInviteCode('628111@c.us')],
      ['revokeGroupInviteCode', (a: WhatsAppWebJsAdapter) => a.revokeGroupInviteCode('628111@c.us')],
      ['approveGroupMembershipRequests', (a: WhatsAppWebJsAdapter) => a.approveGroupMembershipRequests('628111@c.us')],
      ['rejectGroupMembershipRequests', (a: WhatsAppWebJsAdapter) => a.rejectGroupMembershipRequests('628111@c.us')],
      [
        'approveGroupMembershipRequests (named)',
        (a: WhatsAppWebJsAdapter) => a.approveGroupMembershipRequests('628111@c.us', ['628222@c.us']),
      ],
      [
        'rejectGroupMembershipRequests (named)',
        (a: WhatsAppWebJsAdapter) => a.rejectGroupMembershipRequests('628111@c.us', ['628222@c.us']),
      ],
    ])('%s answers 404 (GroupNotFoundError) when the id is not a group', async (_name, call) => {
      const getChatById = jest.fn().mockResolvedValue({ isGroup: false });
      await expect(call(readyAdapter({ getChatById }))).rejects.toBeInstanceOf(GroupNotFoundError);
    });

    it.each(['setGroupMessagesAdminsOnly', 'setGroupInfoAdminsOnly'] as const)(
      '%s throws EngineRefusedError (403) when WhatsApp refuses it (no admin rights)',
      async method => {
        const evaluate = jest.fn().mockResolvedValue({ status: 403 });
        const err = await readyAdapter(groupClient(evaluate))
          [method]('120363000000000077@g.us', true)
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(EngineRefusedError);
        expect((err as Error).message).toMatch(/WhatsApp refused it \(403\)/);
      },
    );
  });

  describe('sendAlbumMessage (no album send in wwjs 1.34.8 → honest 501)', () => {
    it('rejects with EngineNotSupportedError (501) before reading any photo', async () => {
      const engine: IWhatsAppEngine = readyAdapter({});
      const err = await engine
        .sendAlbumMessage('628111@c.us', [{ data: 'https://example.com/1.jpg', mimetype: 'image/jpeg' }], {
          beforeTile: jest.fn(),
          tileSent: jest.fn(),
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineNotSupportedError);
      expect((err as EngineNotSupportedError).getStatus()).toBe(501);
    });
  });

  describe('setGroupEphemeral (no wwjs 1.34.8 API → honest 501)', () => {
    it('rejects with EngineNotSupportedError (501)', async () => {
      const err = await readyAdapter({})
        .setGroupEphemeral('g@g.us', 86400)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineNotSupportedError);
      expect((err as EngineNotSupportedError).getStatus()).toBe(501);
    });
  });

  describe('setGroupMemberLabel (no wwjs 1.34.8 API → honest 501)', () => {
    it('rejects with EngineNotSupportedError (501)', async () => {
      const err = await readyAdapter({})
        .setGroupMemberLabel('g@g.us', 'Site A')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineNotSupportedError);
      expect((err as EngineNotSupportedError).getStatus()).toBe(501);
    });
  });

  describe('setProfileName / setProfileStatus', () => {
    const pupPage = { evaluate: () => Promise.resolve(true) };

    it('setProfileName resolves when the engine accepts', async () => {
      const setDisplayName = jest.fn().mockResolvedValue(true);
      await expect(readyAdapter({ setDisplayName, pupPage }).setProfileName('New Name')).resolves.toBeUndefined();
      expect(setDisplayName).toHaveBeenCalledWith('New Name');
    });

    it('setProfileName throws EngineRefusedError (403) when the engine resolves false', async () => {
      const setDisplayName = jest.fn().mockResolvedValue(false);
      const err = await readyAdapter({ setDisplayName, pupPage })
        .setProfileName('New Name')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineRefusedError);
      expect((err as Error).message).toMatch(/rejected the profile name change/);
    });

    it('setProfileStatus delegates to client.setStatus', async () => {
      const setStatus = jest.fn().mockResolvedValue(undefined);
      // The page says the build still has the setter the library calls.
      await readyAdapter({ setStatus, pupPage }).setProfileStatus('busy');
      expect(setStatus).toHaveBeenCalledWith('busy');
    });
  });

  describe('setProfilePicture', () => {
    const OWN = '628000000001@c.us';
    // The picture is sent in the page under the id of the account itself. What the page answers is covered in
    // wwebjs-group-write-status.spec.ts.
    const accountOn = (answer: unknown) => {
      const evaluate = jest.fn().mockResolvedValue(answer);
      return { evaluate, adapter: readyAdapter({ info: { wid: { _serialized: OWN } }, pupPage: { evaluate } }) };
    };
    const sentPicture = (evaluate: jest.Mock): MessageMedia =>
      (evaluate.mock.calls as Array<[unknown, { kind: string; chatId: string; picture: MessageMedia }]>)[0][1].picture;

    it('converts base64 MediaInput to a MessageMedia (same helper as media sends)', async () => {
      const { adapter, evaluate } = accountOn({ status: 200 });
      await adapter.setProfilePicture({ mimetype: 'image/png', data: Buffer.from([1, 2, 3]).toString('base64') });
      expect(evaluate).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ kind: 'picture', chatId: OWN }),
      );
      const media = sentPicture(evaluate);
      expect(media).toBeInstanceOf(MessageMedia);
      expect(media.mimetype).toBe('image/png');
      expect(media.data).toBe(Buffer.from([1, 2, 3]).toString('base64'));
    });

    it('converts a Buffer payload to base64 MessageMedia', async () => {
      const { adapter, evaluate } = accountOn({ status: 200 });
      await adapter.setProfilePicture({ mimetype: 'image/jpeg', data: Buffer.from('IMG') });
      expect(sentPicture(evaluate).data).toBe(Buffer.from('IMG').toString('base64'));
    });

    it('throws EngineRefusedError (403) when WhatsApp refuses it', async () => {
      const err = await accountOn({ status: 403 })
        .adapter.setProfilePicture({ mimetype: 'image/jpeg', data: 'AAAA' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineRefusedError);
      expect((err as Error).message).toMatch(/rejected the profile picture change/);
    });

    // The write is addressed by the account's own id, so a client that has not reported it asks nothing of the page.
    it('answers the retryable 409 when the client has not reported its own account id', async () => {
      const evaluate = jest.fn();
      const err = await readyAdapter({ info: {}, pupPage: { evaluate } })
        .setProfilePicture({ mimetype: 'image/jpeg', data: 'AAAA' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineNotReadyError);
      expect(evaluate).not.toHaveBeenCalled();
    });
  });

  describe('getGroupInfo settings fields', () => {
    it('populates announce/locked/ephemeralSeconds from the native groupMetadata', async () => {
      const getChatById = jest.fn().mockResolvedValue({
        isGroup: true,
        id: { _serialized: '120363000@g.us' },
        name: 'G',
        participants: [],
        groupMetadata: { announce: true, restrict: true, ephemeralDuration: 604800 },
      });
      const info = await readyAdapter({ getChatById }).getGroupInfo('120363000@g.us');
      expect(info?.announce).toBe(true);
      expect(info?.locked).toBe(true);
      expect(info?.ephemeralSeconds).toBe(604800);
    });

    it('leaves the settings fields undefined when the metadata does not carry them', async () => {
      const getChatById = jest.fn().mockResolvedValue({
        isGroup: true,
        id: { _serialized: '120363000@g.us' },
        name: 'G',
        participants: [],
        groupMetadata: {},
      });
      const info = await readyAdapter({ getChatById }).getGroupInfo('120363000@g.us');
      expect(info?.announce).toBeUndefined();
      expect(info?.locked).toBeUndefined();
      expect(info?.ephemeralSeconds).toBeUndefined();
    });
  });
});

describe('WhatsAppWebJsAdapter honest outcomes (no phantom success)', () => {
  const GROUP = '120363000@g.us';

  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  const groupChat = (over: Record<string, unknown> = {}) => ({
    isGroup: true,
    id: { _serialized: GROUP },
    name: 'G',
    participants: [],
    ...over,
  });

  describe('subscribeToChannel (phantom → honest 501)', () => {
    it('throws EngineNotSupportedError instead of fabricating a Channel from the library boolean', async () => {
      // wwebjs Client.subscribeToChannel(channelId) takes a channel id and resolves a boolean; the
      // old wiring passed the invite code and mapped the boolean as a Channel ({ id: "undefined" }).
      const subscribeToChannel = jest.fn().mockResolvedValue(true);
      const adapter = readyAdapter({ subscribeToChannel });
      await expect(adapter.subscribeToChannel('INVITE123')).rejects.toBeInstanceOf(EngineNotSupportedError);
      expect(subscribeToChannel).not.toHaveBeenCalled();
    });
  });

  describe('catalog reads (phantom stubs → honest 501s)', () => {
    it.each(['getCatalog', 'getProducts', 'getProduct'] as const)('%s throws EngineNotSupportedError', async method => {
      const adapter = readyAdapter({});
      await expect((adapter as unknown as Record<string, () => Promise<unknown>>)[method]()).rejects.toBeInstanceOf(
        EngineNotSupportedError,
      );
    });
  });

  describe('setGroupSubject / setGroupDescription (the status of WhatsApp is honored)', () => {
    // Both are sent in the page. What the page answers beyond a refusal or a success is covered in
    // wwebjs-group-write-status.spec.ts.
    const onPage = (evaluate: jest.Mock) => ({
      getChatById: jest.fn().mockResolvedValue(groupChat({})),
      pupPage: { evaluate },
    });

    it.each(['setGroupSubject', 'setGroupDescription'] as const)(
      '%s throws EngineRefusedError when WhatsApp refuses it',
      async method => {
        const adapter = readyAdapter(onPage(jest.fn().mockResolvedValue({ status: 403 })));
        await expect(adapter[method](GROUP, 'New')).rejects.toBeInstanceOf(EngineRefusedError);
      },
    );

    it.each(['setGroupSubject', 'setGroupDescription'] as const)('%s resolves on a success', async method => {
      const adapter = readyAdapter(onPage(jest.fn().mockResolvedValue({ status: 200 })));
      await expect(adapter[method](GROUP, 'New')).resolves.toBeUndefined();
    });
  });

  describe('getChannelMessages limit guard (wwebjs fails OPEN on limit < 1)', () => {
    const CHANNEL = '120363401234567890@newsletter';
    const adapterWithChannel = (fetchMessages: jest.Mock) =>
      readyAdapter({ getChannels: jest.fn().mockResolvedValue([{ id: { _serialized: CHANNEL }, fetchMessages }]) });

    it.each([
      [0, 50],
      [-5, 50],
      [NaN, 50],
      [Number.POSITIVE_INFINITY, 50],
      [30, 30],
      [30.9, 30],
    ])('limit %s is forwarded as { limit: %i }', async (input, expected) => {
      const fetchMessages = jest.fn().mockResolvedValue([]);
      await adapterWithChannel(fetchMessages).getChannelMessages(CHANNEL, input);
      expect(fetchMessages).toHaveBeenCalledWith({ limit: expected });
    });
  });

  describe('unsubscribeFromChannel (the status of the page is honored)', () => {
    // The unsubscription is sent in the page, which answers the status WhatsApp gave. What the page answers for each
    // status is covered in wwebjs-channel-write-status.spec.ts.
    const pageAnswering = (answer: unknown) => ({ pupPage: { evaluate: jest.fn().mockResolvedValue(answer) } });

    it('throws EngineRefusedError when the page answers a refusal', async () => {
      const adapter = readyAdapter(pageAnswering({ status: 403, local: true }));
      await expect(adapter.unsubscribeFromChannel('120363401234567890@newsletter')).rejects.toBeInstanceOf(
        EngineRefusedError,
      );
    });

    it('resolves on 200', async () => {
      const adapter = readyAdapter(pageAnswering({ status: 200 }));
      await expect(adapter.unsubscribeFromChannel('120363401234567890@newsletter')).resolves.toBeUndefined();
    });
  });

  describe('transport death vs genuine not-found', () => {
    const transportError = () => new Error('Protocol error: Connection closed. Target closed');

    it('getGroupInfo answers EngineTransportError (503) on a dead page — not null (→ false 404)', async () => {
      const adapter = readyAdapter({ getChatById: jest.fn().mockRejectedValue(transportError()) });
      await expect(adapter.getGroupInfo(GROUP)).rejects.toBeInstanceOf(EngineTransportError);
    });

    it('getGroupInfo still maps a genuine lookup failure to null (→ 404)', async () => {
      // getChatById RESOLVES undefined for an unknown chat (wwebjs does not throw): dereferencing it
      // fails inside the try — that is the genuine not-found path.
      const adapter = readyAdapter({ getChatById: jest.fn().mockResolvedValue(undefined) });
      await expect(adapter.getGroupInfo(GROUP)).resolves.toBeNull();
    });

    it('joinGroupViaInviteCode answers EngineTransportError (503) on a dead page — not 400', async () => {
      const adapter = readyAdapter({ pupPage: { evaluate: jest.fn().mockRejectedValue(transportError()) } });
      await expect(adapter.joinGroupViaInviteCode('CODE123')).rejects.toBeInstanceOf(EngineTransportError);
    });

    // The profile/status/channel delegates gained the same split the chats reads already had:
    // a dead page is the documented 503 plus an early death signal, not an opaque 500.
    // Adapter-level signatures (no sessionId: that is the service layer's argument).
    it.each([
      ['setProfileName', (a: WhatsAppWebJsAdapter) => a.setProfileName('New Name')],
      ['setProfileStatus', (a: WhatsAppWebJsAdapter) => a.setProfileStatus('Busy')],
      ['getContactStatuses', (a: WhatsAppWebJsAdapter) => a.getContactStatuses()],
      ['deleteStatus', (a: WhatsAppWebJsAdapter) => a.deleteStatus('status@broadcast')],
      ['getSubscribedChannels', (a: WhatsAppWebJsAdapter) => a.getSubscribedChannels()],
    ])('%s answers EngineTransportError (503) on a dead page', async (_name, call) => {
      const adapter = readyAdapter({
        setDisplayName: jest.fn().mockRejectedValue(transportError()),
        setStatus: jest.fn().mockRejectedValue(transportError()),
        pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
        getBroadcasts: jest.fn().mockRejectedValue(transportError()),
        sendMessage: jest.fn().mockRejectedValue(transportError()),
        revokeStatusMessage: jest.fn().mockRejectedValue(transportError()),
        getChannels: jest.fn().mockRejectedValue(transportError()),
      });
      await expect(call(adapter)).rejects.toBeInstanceOf(EngineTransportError);
    });

    // The pictures and the channel writes are sent in the page, so the death is the page call's.
    it.each([
      ['setProfilePicture', (a: WhatsAppWebJsAdapter) => a.setProfilePicture({ mimetype: 'image/png', data: 'aGk=' })],
      ['deleteProfilePicture', (a: WhatsAppWebJsAdapter) => a.deleteProfilePicture()],
      ['deleteChannel', (a: WhatsAppWebJsAdapter) => a.deleteChannel('1200@newsletter')],
      ['unsubscribeFromChannel', (a: WhatsAppWebJsAdapter) => a.unsubscribeFromChannel('1200@newsletter')],
    ])('%s answers EngineTransportError (503) on a dead page', async (_name, call) => {
      const adapter = readyAdapter({
        info: { wid: { _serialized: '628000000001@c.us' } },
        pupPage: { evaluate: jest.fn().mockRejectedValue(transportError()) },
      });
      await expect(call(adapter)).rejects.toBeInstanceOf(EngineTransportError);
    });

    /**
     * The non-idempotent writes are the exception, and deliberately so.
     *
     * whatsapp-web.js can throw AFTER the request is on the wire, so a transport failure here does
     * not prove the status was not posted or the channel not created. `503` is the one status the
     * clients read as "the gateway declined before acting", and the Go client replays a POST on it,
     * so answering it would have a retrying caller publish the status twice. These report the death
     * like everything else, then rethrow untouched, which is what the message sends already do.
     */
    it.each([
      ['postTextStatus', (a: WhatsAppWebJsAdapter) => a.postTextStatus('hello', {})],
      // The three media variants all land on the same postMediaStatus delegate.
      ['postImageStatus', (a: WhatsAppWebJsAdapter) => a.postImageStatus({ mimetype: 'image/png', data: 'aGk=' }, {})],
      ['postVideoStatus', (a: WhatsAppWebJsAdapter) => a.postVideoStatus({ mimetype: 'video/mp4', data: 'aGk=' }, {})],
      ['postVoiceStatus', (a: WhatsAppWebJsAdapter) => a.postVoiceStatus({ mimetype: 'audio/ogg', data: 'aGk=' }, {})],
      ['createChannel', (a: WhatsAppWebJsAdapter) => a.createChannel('name')],
    ])('%s reports the death but keeps its own error, so a replay cannot duplicate', async (_name, call) => {
      const adapter = readyAdapter({
        sendMessage: jest.fn().mockRejectedValue(transportError()),
        pupPage: { evaluate: jest.fn().mockRejectedValue(transportError()) },
      });
      const thrown = await call(adapter).catch((error: unknown) => error);

      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(EngineTransportError);
      expect((thrown as Error).message).toContain('Target closed');
    });

    it('deleteStatus keeps the 503: revoking an already-revoked status converges, so a replay is safe', async () => {
      const adapter = readyAdapter({
        pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
        revokeStatusMessage: jest.fn().mockRejectedValue(transportError()),
      });
      await expect(adapter.deleteStatus('status@broadcast')).rejects.toBeInstanceOf(EngineTransportError);
    });

    it('setProfilePicture classifies a dead page even when the media conversion itself fails on the dying transport', async () => {
      // toMessageMedia with an http URL fetches through the page; on a dead transport that fetch
      // dies first. The conversion stays OUTSIDE withPage by design (a bad URL is a 400-class
      // failure, not a transport death), so this case asserts the rejection is the raw TypeError
      // from the mock - documenting the boundary rather than forcing it into the 503 class.
      const adapter = readyAdapter({});
      await expect(
        adapter.setProfilePicture({ mimetype: 'image/png', data: 'http://dead.lan/x.png' }),
      ).rejects.toBeInstanceOf(Error);
    });

    it('joinGroupViaInviteCode still maps a refused invite to InvalidInviteCodeError (400)', async () => {
      const adapter = readyAdapter({
        pupPage: { evaluate: jest.fn().mockRejectedValue(new Error('Evaluation failed: Error: 404')) },
      });
      await expect(adapter.joinGroupViaInviteCode('BAD')).rejects.toBeInstanceOf(InvalidInviteCodeError);
    });

    // The picture is read in the page too. What each answer of WhatsApp means is covered in wwebjs-lookup-failure.spec.ts.
    it('getProfilePicture answers EngineTransportError (503) on a dead page, not null ("no picture")', async () => {
      const adapter = readyAdapter({ pupPage: { evaluate: jest.fn().mockRejectedValue(transportError()) } });
      await expect(adapter.getProfilePicture('12345@c.us')).rejects.toBeInstanceOf(EngineTransportError);
    });
  });

  describe('WhatsAppWebJsAdapter onboarding modal watcher (#982)', () => {
    type ModalProbe = { modalPresent: boolean; dismissed: boolean };

    const newAdapter = (): WhatsAppWebJsAdapter =>
      new WhatsAppWebJsAdapter({ sessionId: 'sess-1', sessionDataPath: './data/sessions', puppeteer: {} });

    // Promote the adapter to READY the same way production does (authenticate then let the reconcile
    // probe flip it), with a controllable pupPage.evaluate shared by both the reconcile probe and the
    // watcher. Default `evaluate` returns true so the reconcile probe sees window.WWebJS and promotes
    // to READY; individual tests override the return (mockResolvedValueOnce) for the next watcher tick.
    const promoteToReady = (): {
      adapter: WhatsAppWebJsAdapter;
      client: EventEmitter & {
        info?: { wid?: { user?: string }; pushname?: string };
        getState: jest.Mock;
        pupPage: { evaluate: jest.Mock };
      };
      evaluate: jest.Mock;
      onActionRequired: jest.Mock;
      onStateChanged: jest.Mock;
    } => {
      const adapter = newAdapter();
      const evaluate = jest.fn();
      const client = Object.assign(new EventEmitter(), {
        info: { wid: { user: '628123' }, pushname: 'Tester' },
        getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
        pupPage: { evaluate },
      });
      const onActionRequired = jest.fn();
      const onStateChanged = jest.fn();
      (adapter as unknown as { client: unknown }).client = client;
      (adapter as unknown as { callbacks: unknown }).callbacks = { onActionRequired, onStateChanged };
      (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
      // Default: window.WWebJS present (reconcile probe) AND no modal (watcher ticks that aren't
      // overridden). mockResolvedValueOnce in a test takes precedence for exactly the next call.
      evaluate.mockResolvedValue(true);
      return { adapter, client, evaluate, onActionRequired, onStateChanged };
    };

    it('dismisses the modal when the Continue button is present and keeps the session ready (no fallback)', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, evaluate, onActionRequired, client } = promoteToReady();

        (client as EventEmitter).emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100); // reconcile → READY → watcher armed
        expect(adapter.getStatus()).toBe(EngineStatus.READY);

        // Next watcher tick sees the modal and clicks Continue.
        evaluate.mockResolvedValueOnce({ modalPresent: true, dismissed: true } satisfies ModalProbe);
        await jest.advanceTimersByTimeAsync(5100); // ONBOARDING_MODAL_INTERVAL_MS

        expect(onActionRequired).not.toHaveBeenCalled();
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
      } finally {
        jest.useRealTimers();
      }
    });

    it('only falls back to ACTION_REQUIRED once repeated clicks have failed to dismiss the modal', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, evaluate, onActionRequired } = promoteToReady();

        (adapter as unknown as { client: EventEmitter }).client.emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);

        // A modal that really goes away is clicked once, so a single click must NOT move the session:
        // the whole point of the threshold is that only a click which fails to land is evidence.
        evaluate.mockResolvedValueOnce({ modalPresent: true, dismissed: true } satisfies ModalProbe);
        await jest.advanceTimersByTimeAsync(5100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();

        evaluate.mockResolvedValueOnce({ modalPresent: true, dismissed: true } satisfies ModalProbe);
        await jest.advanceTimersByTimeAsync(5100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();

        // Clicks three and four still fit a multi-step "What's new" flow being clicked through one
        // screen per tick — not yet evidence the modal is stuck.
        evaluate.mockResolvedValueOnce({ modalPresent: true, dismissed: true } satisfies ModalProbe);
        await jest.advanceTimersByTimeAsync(5100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();

        evaluate.mockResolvedValueOnce({ modalPresent: true, dismissed: true } satisfies ModalProbe);
        await jest.advanceTimersByTimeAsync(5100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();

        // The fifth click may be the one that dismisses the last screen of a flow, which is only known when the
        // next probe finds the modal gone, so it does not trip yet.
        evaluate.mockResolvedValueOnce({ modalPresent: true, dismissed: true } satisfies ModalProbe);
        await jest.advanceTimersByTimeAsync(5100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();

        // A sixth click on a modal that survived five: the click is not landing, a human must act.
        evaluate.mockResolvedValueOnce({ modalPresent: true, dismissed: true } satisfies ModalProbe);
        await jest.advanceTimersByTimeAsync(5100);

        expect(adapter.getStatus()).toBe(EngineStatus.ACTION_REQUIRED);
        expect(onActionRequired).toHaveBeenCalledTimes(1);
        expect(onActionRequired).toHaveBeenCalledWith(expect.stringMatching(/onboarding modal after 5 attempts/i));
      } finally {
        jest.useRealTimers();
      }
    });

    // A flow of five screens is five clicks that each land. The probe after the last one finds the modal gone, and
    // what was clicked before is not held against a modal that shows up again later.
    it('does not fall back for clicks that landed: the count restarts once the modal is gone', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, evaluate, onActionRequired } = promoteToReady();
        (adapter as unknown as { client: EventEmitter }).client.emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);

        const tick = async (probe: ModalProbe): Promise<void> => {
          evaluate.mockResolvedValueOnce(probe);
          await jest.advanceTimersByTimeAsync(5100);
        };
        const click: ModalProbe = { modalPresent: true, dismissed: true };
        const gone: ModalProbe = { modalPresent: false, dismissed: false };

        for (let i = 0; i < 5; i++) await tick(click);
        await tick(gone);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();

        // Five more clicks after it was gone are a new run, not the sixth to ninth of one.
        for (let i = 0; i < 5; i++) await tick(click);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();

        await tick(click);
        expect(adapter.getStatus()).toBe(EngineStatus.ACTION_REQUIRED);
        expect(onActionRequired).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    // A rejected probe means the page went away (reload, teardown, timeout) — it says nothing about
    // the modal. Moving the session out of READY on that signal would block every send on a HEALTHY
    // session for a reason the operator cannot act on, so the probe failure must be inert.
    it('keeps the session READY when the page evaluate rejects', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, evaluate, onActionRequired } = promoteToReady();

        (adapter as unknown as { client: EventEmitter }).client.emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);

        evaluate.mockRejectedValueOnce(new Error('Execution context was destroyed'));
        await jest.advanceTimersByTimeAsync(5100);
        evaluate.mockRejectedValueOnce(new Error('Target closed'));
        await jest.advanceTimersByTimeAsync(5100);

        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not fire the fallback when no modal is present (over-suppression guard)', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, onActionRequired } = promoteToReady();

        (adapter as unknown as { client: EventEmitter }).client.emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);

        // Several ticks, all reporting no modal — must stay READY and never call onActionRequired.
        await jest.advanceTimersByTimeAsync(5100);
        await jest.advanceTimersByTimeAsync(5100);
        await jest.advanceTimersByTimeAsync(5100);

        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('self-terminates after the lifetime cap with no dangling timer', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, onActionRequired } = promoteToReady();

        (adapter as unknown as { client: EventEmitter }).client.emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);

        // Walk just past the 5-minute lifetime cap; every tick sees no modal.
        await jest.advanceTimersByTimeAsync(5 * 60_000 + 5100);

        expect(adapter.getStatus()).toBe(EngineStatus.READY); // never fell back — the modal never appeared
        expect(onActionRequired).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0); // watcher self-terminated
      } finally {
        jest.useRealTimers();
      }
    });

    it('is idempotent: a single watcher regardless of ready event vs reconcile path', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, client } = promoteToReady();

        (client as EventEmitter).emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100); // reconcile promotes → watcher #1 armed
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(jest.getTimerCount()).toBe(1);

        // A late 'ready' event runs markReadyFromClientInfo again — it must not arm a second watcher.
        (client as EventEmitter).emit('ready');
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(jest.getTimerCount()).toBe(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('clears the watcher on teardown (no dangling timer across all teardown paths)', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, client } = promoteToReady();
        (client as EventEmitter & { destroy?: jest.Mock }).destroy = jest.fn().mockResolvedValue(undefined);

        (client as EventEmitter).emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(jest.getTimerCount()).toBe(1); // watcher armed

        await adapter.destroy();

        expect(jest.getTimerCount()).toBe(0); // watcher cleared on teardown
        expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not re-promote from ACTION_REQUIRED back to READY', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, evaluate, client, onActionRequired } = promoteToReady();

        (client as EventEmitter).emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);

        // Drive it to the fallback the only way that reaches it: a modal that survives five clicks and is clicked again.
        for (let i = 0; i < 6; i++) {
          evaluate.mockResolvedValueOnce({ modalPresent: true, dismissed: true } satisfies ModalProbe);
          await jest.advanceTimersByTimeAsync(5100);
        }
        expect(adapter.getStatus()).toBe(EngineStatus.ACTION_REQUIRED);

        // A stray ready event must not resurrect READY from the action-required state.
        (client as EventEmitter).emit('ready');
        expect(adapter.getStatus()).toBe(EngineStatus.ACTION_REQUIRED);
        expect(onActionRequired).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    // A page navigation re-runs the inject, which fires 'authenticated' and then 'ready' again.
    it('stays ACTION_REQUIRED through a re-inject and arms no readiness deadline', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, evaluate, client } = promoteToReady();

        (client as EventEmitter).emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);
        for (let i = 0; i < 6; i++) {
          evaluate.mockResolvedValueOnce({ modalPresent: true, dismissed: true } satisfies ModalProbe);
          await jest.advanceTimersByTimeAsync(5100);
        }
        expect(adapter.getStatus()).toBe(EngineStatus.ACTION_REQUIRED);
        const { reconcile: deadline } = adapter as unknown as { reconcile: { scheduleReadyReconcile: () => void } };
        const reconcile = jest.spyOn(deadline, 'scheduleReadyReconcile');

        (client as EventEmitter).emit('authenticated');
        expect(adapter.getStatus()).toBe(EngineStatus.ACTION_REQUIRED);
        (client as EventEmitter).emit('ready');
        await jest.advanceTimersByTimeAsync(0);

        expect(adapter.getStatus()).toBe(EngineStatus.ACTION_REQUIRED);
        expect(reconcile).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    // ── Dialog diagnostics (#1072 follow-up) ─────────────────────────────────────
    // When the probe finds nothing to click, the watcher asks the page what dialogs ARE visible,
    // so a modal whose title or button label the detector does not recognise lands in the logs
    // instead of failing silently until WhatsApp unlinks the companion.

    it('warns once per unique unrecognised dialog, carrying its heading and button labels', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, client, evaluate, onActionRequired } = promoteToReady();

        (client as EventEmitter).emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);

        // Spy AFTER promotion: the reconcile path warns once on its own ('ready event was missed'),
        // which would otherwise pollute the counts this test asserts.
        const logger = (adapter as unknown as { logger: { warn: (m: string, meta?: unknown) => void } }).logger;
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

        evaluate.mockImplementation((fn: unknown) =>
          fn === probeOnboardingModal
            ? Promise.resolve({ modalPresent: false, dismissed: false })
            : Promise.resolve([{ heading: 'A fresh look for WhatsApp Web', buttons: ['Get started'] }]),
        );

        await jest.advanceTimersByTimeAsync(5100); // first tick seeing the dialog
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringMatching(/dialog/i),
          expect.objectContaining({
            action: 'onboarding_dialog_unrecognized',
            dialogs: [{ heading: 'A fresh look for WhatsApp Web', buttons: ['Get started'] }],
          }),
        );

        await jest.advanceTimersByTimeAsync(5100); // the same dialog again — no repeat warn
        expect(warnSpy).toHaveBeenCalledTimes(1);

        // A different dialog (another step of the flow, or another language) is a new signature.
        evaluate.mockImplementation((fn: unknown) =>
          fn === probeOnboardingModal
            ? Promise.resolve({ modalPresent: false, dismissed: false })
            : Promise.resolve([{ heading: 'Novedades de WhatsApp Web', buttons: ['Continuar'] }]),
        );
        await jest.advanceTimersByTimeAsync(5100);
        expect(warnSpy).toHaveBeenCalledTimes(2);

        // The warning is observational: the session itself must never move on it.
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not run the diagnostics collector on a tick that dismissed the modal', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, client, evaluate } = promoteToReady();

        (client as EventEmitter).emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);

        evaluate.mockClear(); // drop the reconcile calls; the default `true` implementation stays
        evaluate.mockResolvedValueOnce({ modalPresent: true, dismissed: true } satisfies ModalProbe);
        await jest.advanceTimersByTimeAsync(5100);

        expect(evaluate.mock.calls.filter((call: unknown[]) => call[0] === collectDialogDiagnostics)).toHaveLength(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not run the diagnostics collector when the probe itself fails', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, client, evaluate, onActionRequired } = promoteToReady();

        (client as EventEmitter).emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);

        evaluate.mockClear();
        evaluate.mockRejectedValueOnce(new Error('Execution context was destroyed'));
        await jest.advanceTimersByTimeAsync(5100);

        expect(evaluate.mock.calls.filter((call: unknown[]) => call[0] === collectDialogDiagnostics)).toHaveLength(0);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(onActionRequired).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('logs when the watcher arms and when it stops at the lifetime cap', async () => {
      jest.useFakeTimers();
      try {
        const { adapter, client } = promoteToReady();
        const logger = (adapter as unknown as { logger: { debug: (m: string, meta?: unknown) => void } }).logger;
        const debugSpy = jest.spyOn(logger, 'debug').mockImplementation(() => undefined);

        (client as EventEmitter).emit('authenticated');
        await jest.advanceTimersByTimeAsync(2100);
        expect(adapter.getStatus()).toBe(EngineStatus.READY);
        expect(debugSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'onboarding_watcher_started' }),
        );

        await jest.advanceTimersByTimeAsync(5 * 60_000 + 5100);
        expect(debugSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'onboarding_watcher_stopped', clicks: 0, dialogsSeen: 0 }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('logs and does not call back when the fallback fires after READY was already left', () => {
      const adapter = newAdapter();
      const onActionRequired = jest.fn();
      (adapter as unknown as { callbacks: unknown }).callbacks = { onActionRequired };
      (adapter as unknown as { status: EngineStatus }).status = EngineStatus.DISCONNECTED;
      const logger = (adapter as unknown as { logger: { debug: (m: string, meta?: unknown) => void } }).logger;
      const debugSpy = jest.spyOn(logger, 'debug').mockImplementation(() => undefined);

      (adapter as unknown as { onboardingWatcher: WwebjsOnboardingWatcher }).onboardingWatcher.reportActionRequired(
        'modal stuck after five clicks',
      );

      // The status a concurrent teardown chose stands; the reason survives as a debug line only.
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect(onActionRequired).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ action: 'onboarding_action_required_suppressed' }),
      );
    });
  });
});

// The in-page half of the onboarding watcher. Every other test in this file drives the watcher with a
// mocked `pupPage.evaluate`, which proves the loop but says nothing about the matching that runs
// inside the browser — the part that is actually fragile, and the part that decides whether a healthy
// session keeps working. `probeOnboardingModal` is a self-contained function precisely so it can be
// executed here against representative DOM shapes.
describe('probeOnboardingModal (in-page onboarding modal detection)', () => {
  type FakeEl = {
    tagName: string;
    role: string | null;
    textContent: string;
    parentElement: FakeEl | null;
    offsetParent: unknown;
    getBoundingClientRect: () => { width: number; height: number };
    getAttribute: (name: string) => string | null;
    click: jest.Mock;
  };

  const el = (
    textContent: string,
    opts: {
      button?: boolean;
      roleButton?: boolean;
      hidden?: boolean;
      fixed?: boolean;
      dialog?: boolean;
      ariaModal?: boolean;
    } = {},
  ): FakeEl => {
    const role = opts.roleButton ? 'button' : opts.dialog ? 'dialog' : null;
    return {
      tagName: opts.button ? 'BUTTON' : 'DIV',
      role,
      textContent,
      parentElement: null,
      // Chromium answers a null offsetParent for a position: fixed element, which is still on screen.
      offsetParent: opts.hidden || opts.fixed ? null : {},
      getBoundingClientRect: () => (opts.hidden ? { width: 0, height: 0 } : { width: 200, height: 40 }),
      getAttribute: (name: string) =>
        name === 'role' ? role : name === 'aria-modal' && opts.ariaModal ? 'true' : null,
      click: jest.fn(),
    };
  };

  /** Wire children to a parent and return the parent, so ancestor walks have something to walk. */
  const nest = (parent: FakeEl, ...children: FakeEl[]): FakeEl => {
    for (const child of children) child.parentElement = parent;
    return parent;
  };

  const install = (all: FakeEl[]): void => {
    (globalThis as unknown as { document: unknown }).document = {
      // The probe's selector is 'button, [role="button"]'. Mirror the DOM per branch: the tag branch
      // matches BUTTON elements, the attribute branch matches anything carrying role="button".
      querySelectorAll: (selector: string) => {
        const branches = selector.split(',').map(branch => branch.trim());
        return all.filter(
          e =>
            (branches.includes('button') && e.tagName === 'BUTTON') ||
            (branches.includes('[role="button"]') && e.role === 'button'),
        );
      },
    };
  };

  afterEach(() => {
    delete (globalThis as unknown as { document?: unknown }).document;
  });

  it('clicks Continue when it sits inside the onboarding modal', () => {
    const button = el('Continue', { button: true });
    nest(el("What's new on WhatsApp Web"), button);
    install([button]);

    expect(probeOnboardingModal()).toEqual({ modalPresent: true, dismissed: true });
    expect(button.click).toHaveBeenCalledTimes(1);
  });

  it('clicks a Continue rendered with position: fixed', () => {
    const button = el('Continue', { button: true, fixed: true });
    nest(el("What's new on WhatsApp Web"), button);
    install([button]);

    expect(probeOnboardingModal()).toEqual({ modalPresent: true, dismissed: true });
    expect(button.click).toHaveBeenCalledTimes(1);
  });

  // WhatsApp Web renders the typographic apostrophe. Matching only the ASCII form meant the real
  // modal was never recognised — the fix silently doing nothing at all.
  it('recognises the typographic apostrophe as well as the ASCII one', () => {
    const button = el('Continue', { button: true });
    nest(el('What’s new on WhatsApp Web'), button);
    install([button]);

    expect(probeOnboardingModal()).toEqual({ modalPresent: true, dismissed: true });
    expect(button.click).toHaveBeenCalledTimes(1);
  });

  // The probe's selector covers ARIA buttons too ('button, [role="button"]'): WhatsApp Web has
  // rendered the control as a div[role="button"] in some builds. A role-button carrying the exact
  // label inside the modal is the same presence signal as a real <button>.
  it('detects a div[role="button"] carrying the exact Continue label', () => {
    const button = el('Continue', { roleButton: true });
    nest(el("What's new on WhatsApp Web"), button);
    install([button]);

    expect(probeOnboardingModal()).toEqual({ modalPresent: true, dismissed: true });
    expect(button.click).toHaveBeenCalledTimes(1);
  });

  // The regression that matters: an element's text includes all of its descendants, so a chat row
  // previewing an ordinary message matches a heading-only test. Reporting a modal here took a healthy
  // session out of READY, which refuses every send.
  it.each([
    ['a chat preview of the message "What\'s new?"', "Alice12:34What's new?"],
    ['a chat preview without an apostrophe', 'Bob09:15whats new with you'],
    ['a group named after the phrase', "What's New at Acme  09:15  Hi team"],
    ['the typographic form in a message', 'Carol11:02What’s new?'],
  ])('reports no modal for %s', (_label, text) => {
    install([el(text)]); // a div, never a button — the chat list has no "Continue" control
    expect(probeOnboardingModal()).toEqual({ modalPresent: false, dismissed: false });
  });

  it('ignores a Continue button that belongs to something other than the onboarding modal', () => {
    const button = el('Continue', { button: true });
    nest(el('Update your payment method'), button);
    install([button]);

    expect(probeOnboardingModal()).toEqual({ modalPresent: false, dismissed: false });
    expect(button.click).not.toHaveBeenCalled();
  });

  it('ignores an offscreen Continue button', () => {
    const button = el('Continue', { button: true, hidden: true });
    nest(el("What's new on WhatsApp Web"), button);
    install([button]);

    expect(probeOnboardingModal()).toEqual({ modalPresent: false, dismissed: false });
    expect(button.click).not.toHaveBeenCalled();
  });

  // The ancestor walk is bounded so a match against <body> — i.e. the words appearing anywhere on the
  // page — can never qualify a button that is nowhere near the modal.
  it('does not match a heading further up the tree than the bounded walk reaches', () => {
    const button = el('Continue', { button: true });
    let node = button;
    for (let i = 0; i < 9; i++) {
      node = nest(el('wrapper'), node);
    }
    node.textContent = "What's new on WhatsApp Web";
    install([button]);

    expect(probeOnboardingModal()).toEqual({ modalPresent: false, dismissed: false });
    expect(button.click).not.toHaveBeenCalled();
  });

  it('reports no modal on a page with nothing to click', () => {
    install([]);
    expect(probeOnboardingModal()).toEqual({ modalPresent: false, dismissed: false });
  });

  // ── Localised modal ─────────────────────────────────────────────────────────
  // The match is on visible text, so a WhatsApp Web rendering this modal in another language is
  // invisible to the English default. An operator can add their label; that path deliberately does not
  // also require the English heading, which would reject the very modal it is meant to reach.

  it('ignores a localised modal with the default English label — the pre-existing behaviour', () => {
    const button = el('Continuar', { button: true });
    nest(el('Novedades de WhatsApp Web'), button);
    install([button]);

    expect(probeOnboardingModal()).toEqual({ modalPresent: false, dismissed: false });
    expect(button.click).not.toHaveBeenCalled();
  });

  it('clicks a localised confirm button when the operator supplied its label', () => {
    const button = el('Continuar', { button: true });
    nest(el('Novedades de WhatsApp Web', { dialog: true }), button);
    install([button]);

    const result = probeOnboardingModal({
      labels: ['Continue', 'Continuar'],
      headingOptionalFor: ['Continuar'],
    });

    expect(result).toEqual({ modalPresent: true, dismissed: true });
    expect(button.click).toHaveBeenCalledTimes(1);
  });

  it('accepts an aria-modal container as the dialog around an operator label', () => {
    const button = el('Continuar', { button: true });
    nest(el('Novidades do WhatsApp Web', { ariaModal: true }), nest(el('footer'), button));
    install([button]);

    expect(probeOnboardingModal({ labels: ['Continue', 'Continuar'], headingOptionalFor: ['Continuar'] })).toEqual({
      modalPresent: true,
      dismissed: true,
    });
    expect(button.click).toHaveBeenCalledTimes(1);
  });

  // The operator label skips the heading check, so the dialog is its only anchor: the same word on a
  // button anywhere else on the page must not be clicked, since every click counts toward the limit
  // that moves a ready session to action_required.
  it('does not click an operator label that sits outside any dialog', () => {
    const button = el('Continuar', { button: true });
    nest(el('Novedades de WhatsApp Web'), button);
    install([button]);

    expect(probeOnboardingModal({ labels: ['Continue', 'Continuar'], headingOptionalFor: ['Continuar'] })).toEqual({
      modalPresent: false,
      dismissed: false,
    });
    expect(button.click).not.toHaveBeenCalled();
  });

  // The loosening is scoped to the operator's own labels: the default label keeps its heading guard, so
  // configuring an extra label cannot start matching stray "Continue" buttons elsewhere on the page.
  it('still requires the heading for the default label even when extra labels are configured', () => {
    const button = el('Continue', { button: true });
    nest(el('some unrelated panel'), button);
    install([button]);

    const result = probeOnboardingModal({
      labels: ['Continue', 'Continuar'],
      headingOptionalFor: ['Continuar'],
    });

    expect(result).toEqual({ modalPresent: false, dismissed: false });
    expect(button.click).not.toHaveBeenCalled();
  });

  it('never clicks a hidden localised button', () => {
    const button = el('Continuar', { button: true, hidden: true });
    install([button]);

    expect(probeOnboardingModal({ labels: ['Continue', 'Continuar'], headingOptionalFor: ['Continuar'] })).toEqual({
      modalPresent: false,
      dismissed: false,
    });
    expect(button.click).not.toHaveBeenCalled();
  });

  // The unrecognised-dialog warning prints a label with whitespace runs collapsed, and operators are
  // told to copy it into WWEBJS_ONBOARDING_CONTINUE_LABELS: a multi-word label must match as printed.
  it.each([
    ['split over elements and lines', 'Tudo\n  certo'],
    ['joined by a non-breaking space', 'Tudo\u00a0certo'],
  ])('dismisses a confirm button whose text is %s, with the label as the warning prints it', (_how, text) => {
    const button = el(text, { button: true });
    nest(el('Novidades', { dialog: true }), button);
    install([button]);

    expect(probeOnboardingModal({ labels: ['Continue', 'Tudo certo'], headingOptionalFor: ['Tudo certo'] })).toEqual({
      modalPresent: true,
      dismissed: true,
    });
    expect(button.click).toHaveBeenCalledTimes(1);
  });

  it('matches the label exactly, so a longer string containing it is not a confirm button', () => {
    const button = el('Continuar con la copia de seguridad', { button: true });
    install([button]);

    expect(probeOnboardingModal({ labels: ['Continue', 'Continuar'], headingOptionalFor: ['Continuar'] })).toEqual({
      modalPresent: false,
      dismissed: false,
    });
    expect(button.click).not.toHaveBeenCalled();
  });
});

// The diagnostics half of the watcher (#1072 follow-up): when the probe finds nothing to click, the
// adapter asks what dialogs ARE on screen, so a modal the detector does not recognise — a new title,
// another language — shows up in the logs instead of failing silently. `collectDialogDiagnostics` is
// a self-contained function for the same reason as the probe: it is stringified into the page, and
// being plain means the DOM work is unit-testable here directly.
describe('resolveOnboardingContinueLabels', () => {
  const original = process.env.WWEBJS_ONBOARDING_CONTINUE_LABELS;

  afterEach(() => {
    if (original === undefined) delete process.env.WWEBJS_ONBOARDING_CONTINUE_LABELS;
    else process.env.WWEBJS_ONBOARDING_CONTINUE_LABELS = original;
  });

  it('collapses whitespace runs in a configured label, as the probe compares it', () => {
    process.env.WWEBJS_ONBOARDING_CONTINUE_LABELS = ' Tudo   certo ,Weiter,Tudo\u00a0certo, ';

    expect(resolveOnboardingContinueLabels()).toEqual(['Continue', 'Tudo certo', 'Weiter', 'Tudo certo']);
  });
});

describe('collectDialogDiagnostics (in-page dialog diagnostics)', () => {
  type FakeEl = {
    tagName: string;
    role: string | null;
    ariaModal: boolean;
    ariaLabel: string | null;
    textContent: string;
    parentElement: FakeEl | null;
    offsetParent: unknown;
    getBoundingClientRect: () => { width: number; height: number };
    getAttribute: (name: string) => string | null;
  };

  const el = (
    textContent: string,
    opts: {
      tag?: string;
      role?: string;
      ariaModal?: boolean;
      ariaLabel?: string;
      hidden?: boolean;
      fixed?: boolean;
    } = {},
  ): FakeEl => {
    const ariaLabel = opts.ariaLabel ?? null;
    return {
      tagName: opts.tag ?? 'DIV',
      role: opts.role ?? null,
      ariaModal: opts.ariaModal ?? false,
      ariaLabel,
      textContent,
      parentElement: null,
      // Chromium answers a null offsetParent for a position: fixed element, which is still on screen.
      offsetParent: opts.hidden || opts.fixed ? null : {},
      getBoundingClientRect: () => (opts.hidden ? { width: 0, height: 0 } : { width: 200, height: 40 }),
      getAttribute: (name: string) => (name === 'aria-label' ? ariaLabel : null),
    };
  };

  /** Wire children to a parent and return the parent, so ancestor walks have something to walk. */
  const nest = (parent: FakeEl, ...children: FakeEl[]): FakeEl => {
    for (const child of children) child.parentElement = parent;
    return parent;
  };

  const install = (all: FakeEl[]): void => {
    (globalThis as unknown as { document: unknown }).document = {
      // Mirror the collector's selectors per comma branch: tag branches match tagName, attribute
      // branches match the corresponding fake field.
      querySelectorAll: (selector: string) => {
        const branches = selector.split(',').map(branch => branch.trim());
        return all.filter(e =>
          branches.some(branch =>
            branch === 'button'
              ? e.tagName === 'BUTTON'
              : branch === '[role="button"]'
                ? e.role === 'button'
                : branch === '[role="dialog"]'
                  ? e.role === 'dialog'
                  : branch === '[aria-modal="true"]'
                    ? e.ariaModal
                    : branch === '[role="heading"]'
                      ? e.role === 'heading'
                      : /^h[1-6]$/.test(branch)
                        ? e.tagName === branch.toUpperCase()
                        : false,
          ),
        );
      },
    };
  };

  afterEach(() => {
    delete (globalThis as unknown as { document?: unknown }).document;
  });

  it('captures the heading and confirm-button labels of a visible dialog', () => {
    const heading = el('A fresh look for WhatsApp Web', { role: 'heading' });
    const button = el('Get started', { tag: 'BUTTON' });
    const dialog = nest(el('', { role: 'dialog' }), heading, button);
    install([dialog, heading, button]);

    expect(collectDialogDiagnostics()).toEqual([
      { heading: 'A fresh look for WhatsApp Web', buttons: ['Get started'] },
    ]);
  });

  // Chat rows and stray buttons are not dialogs: nothing they carry may be reported, or the log
  // would end up capturing ordinary page content.
  it('returns nothing when nothing on the page is a dialog', () => {
    install([el('Alice12:34What’s new?'), el('Continue', { tag: 'BUTTON' })]);

    expect(collectDialogDiagnostics()).toEqual([]);
  });

  // Modal layers are commonly rendered with position: fixed.
  it('reports a dialog rendered with position: fixed', () => {
    const heading = el('A fresh look for WhatsApp Web', { role: 'heading' });
    const button = el('Get started', { tag: 'BUTTON' });
    const dialog = nest(el('', { role: 'dialog', fixed: true }), heading, button);
    install([dialog, heading, button]);

    expect(collectDialogDiagnostics()).toEqual([
      { heading: 'A fresh look for WhatsApp Web', buttons: ['Get started'] },
    ]);
  });

  it('ignores a dialog that is not visible', () => {
    const heading = el("What's new on WhatsApp Web", { role: 'heading' });
    const dialog = nest(el('', { role: 'dialog', hidden: true }), heading);
    install([dialog, heading]);

    expect(collectDialogDiagnostics()).toEqual([]);
  });

  it('caps the report at three dialogs', () => {
    const dialogs = [1, 2, 3, 4].map(i => el(`dialog ${i}`, { role: 'dialog' }));
    install(dialogs);

    expect(collectDialogDiagnostics()).toHaveLength(3);
  });

  it('excludes buttons and headings that sit outside the dialog', () => {
    const dialog = el('', { role: 'dialog' });
    install([dialog, el('Continue', { tag: 'BUTTON' }), el('Page title', { role: 'heading' })]);

    expect(collectDialogDiagnostics()).toEqual([{ heading: null, buttons: [] }]);
  });

  it("falls back to the dialog's aria-label when it carries no heading element", () => {
    const button = el('Continue', { tag: 'BUTTON' });
    const dialog = nest(el('', { ariaModal: true, ariaLabel: "What's new on WhatsApp Web" }), button);
    install([dialog, button]);

    expect(collectDialogDiagnostics()).toEqual([{ heading: "What's new on WhatsApp Web", buttons: ['Continue'] }]);
  });

  // The other half of the copy contract the probe spec pins: this is the label operators copy.
  it('prints a multi-word button label with its whitespace runs collapsed', () => {
    const button = el('Tudo\n  certo', { tag: 'BUTTON' });
    const dialog = nest(el('', { role: 'dialog' }), button);
    install([dialog, button]);

    expect(collectDialogDiagnostics()).toEqual([{ heading: null, buttons: ['Tudo certo'] }]);
  });

  // Captured page text goes straight into the logs: a newline in it would forge extra log lines.
  it('strips control characters so captured text cannot forge log lines', () => {
    const heading = el("What's new\non WhatsApp Web\r\n", { role: 'heading' });
    const dialog = nest(el('', { role: 'dialog' }), heading);
    install([dialog, heading]);

    expect(collectDialogDiagnostics()).toEqual([{ heading: "What's new on WhatsApp Web", buttons: [] }]);
  });

  it('truncates over-long captured text', () => {
    const heading = el('x'.repeat(200), { role: 'heading' });
    const dialog = nest(el('', { role: 'dialog' }), heading);
    install([dialog, heading]);

    const [report] = collectDialogDiagnostics();
    expect(report.heading).toHaveLength(80);
  });

  // Association walks up from the candidate, bounded, so a heading anywhere on the page is not
  // attributed to a dialog it merely shares a distant ancestor with.
  it('associates content only within a bounded ancestor walk', () => {
    const heading = el("What's new on WhatsApp Web", { role: 'heading' });
    let node = heading;
    for (let i = 0; i < 13; i++) {
      node = nest(el('wrapper'), node);
    }
    const dialog = nest(el('', { role: 'dialog' }), node);
    install([dialog, heading]);

    expect(collectDialogDiagnostics()).toEqual([{ heading: null, buttons: [] }]);
  });
});

// WhatsApp Web has no dedicated channel for account standing: a ToS block arrives as a WAState
// string on the same generic `disconnected` event as an unlink, a takeover or a version mismatch.
// These tests pin which of those twelve states the adapter is willing to call a restriction, because
// a false positive here is worse than no signal at all — it is the input a consumer acts on.
describe('WhatsAppWebJsAdapter account-restriction reporting', () => {
  type FakeClient = EventEmitter & { getState: jest.Mock; pupPage: { evaluate: jest.Mock } };

  // These tests emit disconnected:LOGOUT, whose handler reaches clearLocalAuth() → fs.rm(force:true)
  // of `<sessionDataPath>/session-sess-1`. Stub it: unmocked, running this suite on a machine that
  // happens to hold a session with that name would silently delete its WhatsApp credentials.
  let rmSpy: jest.SpyInstance;
  beforeEach(() => {
    rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
  });
  afterEach(() => rmSpy.mockRestore());

  const attachRestrictionAware = (): {
    client: FakeClient;
    onAccountRestriction: jest.Mock;
    onDisconnected: jest.Mock;
  } => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-1',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });
    const client = Object.assign(new EventEmitter(), {
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    });
    const onAccountRestriction = jest.fn();
    const onDisconnected = jest.fn();
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = { onAccountRestriction, onDisconnected };
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    return { client, onAccountRestriction, onDisconnected };
  };

  it.each([
    [WAState.TOS_BLOCK, 'tos_block'],
    [WAState.SMB_TOS_BLOCK, 'tos_block'],
    [WAState.PROXYBLOCK, 'proxy_block'],
  ])('reports %s as a %s restriction, passing the state through as the cause', (state, kind) => {
    const { client, onAccountRestriction } = attachRestrictionAware();

    client.emit('disconnected', state);

    expect(onAccountRestriction).toHaveBeenCalledWith({ kind, code: state });
  });

  // The states that are NOT WhatsApp judging the account. UNPAIRED/LOGOUT are unlinks, CONFLICT is
  // another device taking over, DEPRECATED_VERSION is our client being stale and TIMEOUT is a fault.
  // Reporting any of them would make the signal meaningless for the consumers that act on it.
  it.each([
    WAState.UNPAIRED,
    WAState.UNPAIRED_IDLE,
    WAState.CONFLICT,
    WAState.DEPRECATED_VERSION,
    WAState.TIMEOUT,
    'LOGOUT',
    'NAVIGATION',
  ])('does not report %s as a restriction', state => {
    const { client, onAccountRestriction } = attachRestrictionAware();

    client.emit('disconnected', state);

    expect(onAccountRestriction).not.toHaveBeenCalled();
    // Guards the stub above rather than the feature: proves no LOGOUT path in these tests reached a
    // real credential removal, so a future change here cannot start deleting a developer's profile.
    expect(rmSpy).not.toHaveBeenCalled();
  });

  // The restriction explains the disconnect, so it has to be known before the disconnect is handled —
  // a consumer that schedules a reconnect on the disconnect must already be able to see why.
  it('reports the restriction before the disconnect it explains', () => {
    const order: string[] = [];
    const { client, onAccountRestriction, onDisconnected } = attachRestrictionAware();
    onAccountRestriction.mockImplementation(() => order.push('restriction'));
    onDisconnected.mockImplementation(() => order.push('disconnected'));

    client.emit('disconnected', WAState.TOS_BLOCK);

    expect(order).toEqual(['restriction', 'disconnected']);
  });

  // Detection is observation only. If it also decided the session were dead, a misread state would
  // permanently down a session that the existing reconnect would have recovered.
  it('leaves the disconnect handling untouched — the reason still flows through unchanged', () => {
    const { client, onDisconnected } = attachRestrictionAware();

    client.emit('disconnected', WAState.TOS_BLOCK);

    expect(onDisconnected).toHaveBeenCalledWith(WAState.TOS_BLOCK);
  });
});

// whatsapp-web.js can publish the account's OWN presence but cannot observe anyone else's, and
// emits no presence event at all. The refusal is declared inline on the adapter rather than in a
// delegate so the parity gate — which reads method bodies off the prototype — can actually see it.
describe('WhatsAppWebJsAdapter presence', () => {
  it('refuses to subscribe, with the method named', async () => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-1',
      sessionDataPath: './data/sessions',
      puppeteer: {},
    });

    await expect(adapter.subscribeToPresence('628111@c.us')).rejects.toThrow(/subscribeToPresence/);
  });

  it('declares the refusal inline, where the parity gate can read it', () => {
    const body = Object.getOwnPropertyDescriptor(WhatsAppWebJsAdapter.prototype, 'subscribeToPresence')
      ?.value as () => unknown;

    expect(String(body)).toMatch(/EngineNotSupportedError/);
  });
});

// whatsapp-web.js can READ labels and assign them, but cannot edit one. The split is the whole
// point of this pair of tests: the read it does have must work, and the writes it does not have must
// be refused inline where the parity gate can verify the matrix row.
describe('WhatsAppWebJsAdapter labels', () => {
  const newAdapter = () =>
    new WhatsAppWebJsAdapter({ sessionId: 'sess-1', sessionDataPath: './data/sessions', puppeteer: {} });

  it.each([
    ['upsertLabel', (a: WhatsAppWebJsAdapter) => a.upsertLabel({ id: 'l1', name: 'VIP' })],
    ['deleteLabel', (a: WhatsAppWebJsAdapter) => a.deleteLabel('l1')],
  ])('refuses %s, with the method named', async (name, call) => {
    await expect(call(newAdapter())).rejects.toThrow(new RegExp(name));
  });

  it.each(['upsertLabel', 'deleteLabel'])('declares %s inline, where the parity gate can read it', name => {
    const body = Object.getOwnPropertyDescriptor(WhatsAppWebJsAdapter.prototype, name)?.value as () => unknown;

    expect(String(body)).toMatch(/EngineNotSupportedError/);
  });
});

describe('WhatsAppWebJsAdapter channel administration', () => {
  const CHANNEL = '120363401234567890@newsletter';

  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  // The writes of a channel are sent in the page, which answers the status WhatsApp gave. What the page answers for each
  // status is covered in wwebjs-channel-write-status.spec.ts.
  it('surfaces a refused delete rather than reporting success', async () => {
    const evaluate = jest.fn().mockResolvedValue({ status: 403, local: true });

    await expect(readyAdapter({ pupPage: { evaluate } }).deleteChannel(CHANNEL)).rejects.toBeInstanceOf(
      EngineRefusedError,
    );
  });

  it('resolves a successful delete', async () => {
    const evaluate = jest.fn().mockResolvedValue({ status: 200 });

    await expect(readyAdapter({ pupPage: { evaluate } }).deleteChannel(CHANNEL)).resolves.toBeUndefined();
    expect(evaluate).toHaveBeenCalledWith(runChannelWriteInPage, 'delete', CHANNEL);
  });

  // Mute lives on the Channel structure, reached through getChatById — the client itself has no
  // channel mute.
  it.each([
    [true, 'mute'],
    [false, 'unmute'],
  ])('routes mute=%s to the %s write of the page', async (mute, write) => {
    // The structure only has to exist, which is what tells a channel from a chat: the page sends the write.
    const getChatById = jest.fn().mockResolvedValue({ [write]: jest.fn() });
    const evaluate = jest.fn().mockResolvedValue({ status: 200 });

    await expect(
      readyAdapter({ getChatById, pupPage: { evaluate } }).muteChannel(CHANNEL, mute),
    ).resolves.toBeUndefined();

    expect(getChatById).toHaveBeenCalledWith(CHANNEL);
    expect(evaluate).toHaveBeenCalledWith(runChannelWriteInPage, write, CHANNEL);
  });

  it('surfaces a refused mute rather than reporting success', async () => {
    const getChatById = jest.fn().mockResolvedValue({ mute: jest.fn() });
    const evaluate = jest.fn().mockResolvedValue({ status: 403 });

    await expect(
      readyAdapter({ getChatById, pupPage: { evaluate } }).muteChannel(CHANNEL, true),
    ).rejects.toBeInstanceOf(EngineRefusedError);
  });

  // A non-channel chat has no mute() at all; that is a wrong-id error, not a refusal.
  it('reports an unknown or non-channel id as not-found', async () => {
    const getChatById = jest.fn().mockResolvedValue(null);

    await expect(readyAdapter({ getChatById }).muteChannel(CHANNEL, true)).rejects.toBeInstanceOf(ChannelNotFoundError);
  });
});

// getInviteInfo is typed Promise<object> and forwards whatever WA Web returns, so there is no shape
// to rely on. These pin that missing fields are OMITTED rather than defaulted into something a
// caller would read as fact, and that a shapeless answer becomes a not-found.
describe('WhatsAppWebJsAdapter group join-info', () => {
  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  /** A client whose page answers the preview job with `info` and the 200 of a read that went through. */
  const previewing = (info: unknown) => ({ pupPage: { evaluate: jest.fn().mockResolvedValue({ status: 200, info }) } });

  it('maps the full shape, taking the disclosed member count', async () => {
    const raw = {
      id: { _serialized: '120363@g.us' },
      subject: 'Team',
      desc: 'Internal',
      owner: { _serialized: '628111@c.us' },
      creation: 1700000000,
      size: 42,
    };

    await expect(readyAdapter(previewing(raw)).getGroupJoinInfo('ABC')).resolves.toEqual({
      id: '120363@g.us',
      name: 'Team',
      description: 'Internal',
      owner: '628111@c.us',
      createdAt: 1700000000,
      participantCount: 42,
    });
  });

  // Absent fields must not become empty strings or zeroes: "created at the epoch" and "owned by
  // nobody" are claims, and this engine never promised to report them.
  it('omits everything the engine did not report', async () => {
    const info = await readyAdapter(previewing({ id: '120363@g.us', subject: 'Team' })).getGroupJoinInfo('ABC');

    expect(info).toEqual({ id: '120363@g.us', name: 'Team' });
  });

  it('falls back to a participants array when no count is disclosed', async () => {
    const raw = { id: 'g@g.us', subject: 'T', participants: [{}, {}, {}] };

    await expect(readyAdapter(previewing(raw)).getGroupJoinInfo('ABC')).resolves.toMatchObject({
      participantCount: 3,
    });
  });

  // No id means there is no group to describe — the invite was refused, which is a 404 rather than a
  // half-populated success.
  it.each([{}, null, { subject: 'Team' }])('reports %p as not-found', async raw => {
    await expect(readyAdapter(previewing(raw)).getGroupJoinInfo('ABC')).rejects.toBeInstanceOf(GroupNotFoundError);
  });
});

// whatsapp-web.js reads the flag as `linkPreview === false ? undefined : true` (in Client.sendMessage), so
// only an explicit false is worth forwarding — and forwarding it is what actually suppresses.
describe('WhatsAppWebJsAdapter link preview', () => {
  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  const sentOptions = (sendMessage: jest.Mock): unknown => (sendMessage.mock.calls[0] as unknown[] | undefined)?.[2];

  it('forwards an explicit suppression', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1 });

    await readyAdapter({ sendMessage }).sendTextMessage('6281200000003@c.us', 'hi', undefined, { linkPreview: false });

    expect(sentOptions(sendMessage)).toEqual({ linkPreview: false });
  });

  // Passing true is identical to passing nothing, so sending an options object would add one to
  // every plain send for no change in behaviour.
  it('sends no options object when the preview is merely allowed', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1 });

    await readyAdapter({ sendMessage }).sendTextMessage('6281200000003@c.us', 'hi', undefined, { linkPreview: true });

    expect(sentOptions(sendMessage)).toBeUndefined();
  });

  it('keeps mentions working alongside a suppression', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1 });

    await readyAdapter({ sendMessage }).sendTextMessage('6281200000003@c.us', 'hi', ['628123456789@c.us'], {
      linkPreview: false,
    });

    expect(sentOptions(sendMessage)).toEqual({ mentions: ['628123456789@c.us'], linkPreview: false });
  });
});

// whatsapp-web.js takes a boolean only — there is no way to hand it a title or description. Silently
// dropping the caller's preview would send a message that looks nothing like what they asked for.
describe('WhatsAppWebJsAdapter custom link preview', () => {
  it('refuses a caller-supplied preview rather than ignoring it', async () => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    const sendMessage = jest.fn();
    (adapter as unknown as { client: unknown }).client = { sendMessage };

    await expect(
      adapter.sendTextMessage('6281200000003@c.us', 'hi', undefined, {
        customPreview: { url: 'https://example.com', title: 'Example' },
      }),
    ).rejects.toThrow(/customPreview/);

    expect(sendMessage).not.toHaveBeenCalled();
  });
});

/**
 * `sendAudioAsVoice` is the whole difference between a status voice note and a status audio file:
 * inside the page it becomes `isPtt`, which selects the mic bubble. Dropping it would still send the
 * audio and still succeed, so nothing but this assertion would notice.
 */
describe('WhatsAppWebJsAdapter voice status', () => {
  const readyWith = (sendMessage: jest.Mock): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = { sendMessage };
    return adapter;
  };

  it('posts to status@broadcast as a voice note', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'S1' }, timestamp: 1700000000 });

    await readyWith(sendMessage).postVoiceStatus(
      { mimetype: 'audio/ogg; codecs=opus', data: Buffer.from('audio').toString('base64') },
      { recipients: [] },
    );

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [chatId, , options] = sendMessage.mock.calls[0] as [string, unknown, { sendAudioAsVoice?: boolean }];
    expect(chatId).toBe('status@broadcast');
    expect(options.sendAudioAsVoice).toBe(true);
  });

  // An image or video status must not acquire the flag: it is audio-only, and the shared media path
  // is what both go through.
  it('does not set the voice flag for an image status', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ id: { _serialized: 'S2' }, timestamp: 1700000000 });

    await readyWith(sendMessage).postImageStatus(
      { mimetype: 'image/png', data: Buffer.from('img').toString('base64') },
      { recipients: [] },
    );

    const [, , options] = sendMessage.mock.calls[0] as [string, unknown, { sendAudioAsVoice?: boolean }];
    expect(options.sendAudioAsVoice).toBeUndefined();
  });
});

// WA Web's minifier periodically renames the page-context `_serialized` property to `$1` (#747),
// and getChatsByLabelId yields undefined ENTRIES for label items whose chat no longer resolves.
// These raw-id extraction sites must read the rename and skip the hole instead of crashing or
// minting the literal id "undefined".
// A dead page and a genuinely-missing resource both reject; only the second is a 404. Folding a
// transport death into "not found" sends operators debugging the wrong layer — the sibling
// joinGroupViaInviteCode already makes this split.
describe('WhatsAppWebJsAdapter transport death is not a not-found', () => {
  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  const dead = (): Error => new Error('Protocol error (Runtime.callFunctionOn): Target closed');

  it('getGroupJoinInfo answers 503 for a dead page, 404 for a refused invite', async () => {
    const transport = readyAdapter({ pupPage: { evaluate: jest.fn().mockRejectedValue(dead()) } });
    await expect(transport.getGroupJoinInfo('CODE')).rejects.toBeInstanceOf(EngineTransportError);

    const refused = readyAdapter({ pupPage: { evaluate: jest.fn().mockRejectedValue(new Error('invite revoked')) } });
    await expect(refused.getGroupJoinInfo('CODE')).rejects.toBeInstanceOf(GroupNotFoundError);
  });

  it('getChatsByLabel answers 503 for a dead page, 404 for an unknown label', async () => {
    const transport = readyAdapter({ getChatsByLabelId: jest.fn().mockRejectedValue(dead()) });
    await expect(transport.getChatsByLabel('7')).rejects.toBeInstanceOf(EngineTransportError);

    const unknown = readyAdapter({
      getChatsByLabelId: jest.fn().mockRejectedValue(new TypeError('Cannot read properties of undefined')),
    });
    await expect(unknown.getChatsByLabel('7')).rejects.toBeInstanceOf(LabelNotFoundError);
  });

  // getChats was the one read delegate without this split: a dead page propagated raw as a 500
  // while the status still said READY, and the early-death signal never fired (#1081).
  it('getChats answers 503 for a dead page and feeds the death signal', async () => {
    const adapter = readyAdapter({
      pupPage: {
        evaluate: jest.fn().mockRejectedValue(new Error('Protocol error (Runtime.callFunctionOn): Target closed')),
      },
    });

    await expect(adapter.getChats()).rejects.toBeInstanceOf(EngineTransportError);
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('getChats rethrows a non-transport failure untouched', async () => {
    const boom = new TypeError("Cannot read properties of undefined (reading 'getChats')");
    const adapter = readyAdapter({ pupPage: { evaluate: jest.fn().mockRejectedValue(boom) } });

    await expect(adapter.getChats()).rejects.toBe(boom);
  });
});

describe('WhatsAppWebJsAdapter raw-id extraction hardening', () => {
  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  it('getChatsByLabel skips an undefined entry (deleted chat behind the label) instead of a 500', async () => {
    const getChatsByLabelId = jest
      .fn()
      .mockResolvedValue([
        undefined,
        { id: { _serialized: '628111@c.us' }, name: 'Kept', isGroup: false, lastMessage: { type: 'image' } },
        { id: {} },
      ]);

    const result = await readyAdapter({ getChatsByLabelId }).getChatsByLabel('7');

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('628111@c.us');
    expect(result[0].lastMessageType).toBe('image');
  });

  it('getChatsByLabel reports no last message type for a system notice or a contentless entry of an unlisted type', async () => {
    const chat = (id: string, lastMessage: unknown) => ({
      id: { _serialized: id },
      name: id,
      isGroup: true,
      lastMessage,
    });
    const getChatsByLabelId = jest
      .fn()
      .mockResolvedValue([
        chat('1@g.us', { type: 'gp2', body: '', hasMedia: false }),
        chat('2@g.us', { type: 'new_engine_kind', body: '', hasMedia: false }),
        chat('3@g.us', { type: 'interactive', body: '', hasMedia: false }),
        chat('4@g.us', { type: 'new_engine_kind', body: 'text', hasMedia: false }),
      ]);

    const result = await readyAdapter({ getChatsByLabelId }).getChatsByLabel('7');

    expect(result.map(c => c.lastMessageType)).toEqual([undefined, undefined, 'unknown', 'unknown']);
  });

  // getNumberId returns a raw page-context Wid; on a WA Web build that renamed _serialized to $1,
  // reading only _serialized made every number resolve to null — and checkNumberExists then reports
  // every contact as unregistered.
  it('getNumberId reads $1 on a renamed build, and checkNumberExists follows', async () => {
    const renamed = readyAdapter({ getNumberId: jest.fn().mockResolvedValue({ $1: '628111@c.us' }) });
    await expect(renamed.getNumberId('628111')).resolves.toBe('628111@c.us');
    await expect(renamed.checkNumberExists('628111')).resolves.toBe(true);

    const missing = readyAdapter({ getNumberId: jest.fn().mockResolvedValue(null) });
    await expect(missing.getNumberId('628111')).resolves.toBeNull();
    await expect(missing.checkNumberExists('628111')).resolves.toBe(false);
  });

  // The interface answers in the neutral dialect (`<phone>@c.us`), as the Baileys engine does. WhatsApp
  // Web names a migrated contact by its lid, an engine-private id that the number check must not expose.
  it.each([
    ['a bare number', '628111'],
    ['a phone id', '628111@c.us'],
    ['a number with a plus', '+628111'],
  ])('getNumberId answers %s of a migrated contact with the phone id, not its lid', async (_label, input) => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const getContactLidAndPhone = jest.fn().mockResolvedValue([{ lid: '159442138038327@lid', pn: '628111@c.us' }]);
    const adapter = readyAdapter({ getNumberId, getContactLidAndPhone });

    await expect(adapter.getNumberId(input)).resolves.toBe('628111@c.us');
    await expect(adapter.checkNumberExists(input)).resolves.toBe(true);
    expect(getNumberId).toHaveBeenCalledWith('628111');
    expect(getContactLidAndPhone).toHaveBeenCalledWith(['159442138038327@lid']);
  });

  // Brazil, Mexico and Argentina numbers exist on WhatsApp under another digit string than the one typed (the
  // ninth digit). The number check reports the id WhatsApp knows, as the Baileys engine does.
  it('getNumberId answers the phone WhatsApp holds for a migrated contact, not the digits typed', async () => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const getContactLidAndPhone = jest
      .fn()
      .mockResolvedValue([{ lid: '159442138038327@lid', pn: '551187654321@c.us' }]);
    const adapter = readyAdapter({ getNumberId, getContactLidAndPhone });

    await expect(adapter.getNumberId('5511987654321')).resolves.toBe('551187654321@c.us');
  });

  it.each([
    ['no mapping', []],
    ['an empty phone', [{ lid: '159442138038327@lid', pn: '' }]],
    ['no phone', [{ lid: '159442138038327@lid' }]],
  ])('getNumberId keeps the typed number for a migrated contact WhatsApp Web has %s for', async (_label, mapping) => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const adapter = readyAdapter({ getNumberId, getContactLidAndPhone: jest.fn().mockResolvedValue(mapping) });

    await expect(adapter.getNumberId('+5511987654321')).resolves.toBe('5511987654321@c.us');
  });

  it('getNumberId does not read a phone for a contact that is not migrated', async () => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '551187654321@c.us' });
    const getContactLidAndPhone = jest.fn();
    const adapter = readyAdapter({ getNumberId, getContactLidAndPhone });

    await expect(adapter.getNumberId('5511987654321')).resolves.toBe('551187654321@c.us');
    expect(getContactLidAndPhone).not.toHaveBeenCalled();
  });

  // The lookup already answered that the number exists; a failed read of its phone (a second page call that can
  // run a second WhatsApp query) must not turn that answer into a 500.
  it('getNumberId answers the typed number when the phone read fails, and logs it at debug', async () => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const adapter = readyAdapter({
      getNumberId,
      getContactLidAndPhone: jest.fn().mockRejectedValue(new Error('Evaluation failed')),
    });
    const logger = (adapter as unknown as { logger: { debug: (m: string, meta?: unknown) => void } }).logger;
    const debug = jest.spyOn(logger, 'debug').mockImplementation(() => undefined);

    await expect(adapter.getNumberId('+5511987654321')).resolves.toBe('5511987654321@c.us');
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('phone'), { error: 'Error: Evaluation failed' });
    // Existence is all checkNumberExists asks, so the phone read never reaches it.
    await expect(adapter.checkNumberExists('5511987654321')).resolves.toBe(true);
  });

  it('getNumberId still answers 503 when the page dies during the phone read', async () => {
    const getNumberId = jest.fn().mockResolvedValue({ _serialized: '159442138038327@lid' });
    const adapter = readyAdapter({
      getNumberId,
      getContactLidAndPhone: jest.fn().mockRejectedValue(new Error('Protocol error: Target closed')),
    });

    await expect(adapter.getNumberId('5511987654321')).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('getSubscribedChannels reads $1 on a renamed build, never the literal "undefined"', async () => {
    const getChannels = jest.fn().mockResolvedValue([{ id: { $1: '120363@newsletter' }, name: 'Renamed' }]);

    const result = await readyAdapter({ getChannels }).getSubscribedChannels();

    expect(result[0].id).toBe('120363@newsletter');
  });

  it('getGroupJoinInfo reads id/owner via $1 on a renamed build instead of a false 404', async () => {
    const raw = { id: { $1: '120363000@g.us' }, subject: 'G', owner: { $1: '628111@c.us' }, size: 3 };
    const evaluate = jest.fn().mockResolvedValue({ status: 200, info: raw });

    const info = await readyAdapter({ pupPage: { evaluate } }).getGroupJoinInfo('CODE');

    expect(info.id).toBe('120363000@g.us');
    expect(info.owner).toBe('628111@c.us');
    expect(info.participantCount).toBe(3);
  });
});

/**
 * The number check of a migrated contact through the library's own page code (Client.getNumberId,
 * Client.getContactLidAndPhone and the injected WWebJS.enforceLidAndPnRetrieval) against a stand-in
 * WhatsApp Web, counting the existence queries one check sends.
 */
describe('WhatsAppWebJsAdapter number check through the library page code', () => {
  const g = globalThis as unknown as { window?: unknown };
  const LID = '159442138038327@lid';
  const PN = '551187654321@c.us';
  afterEach(() => {
    delete g.window;
  });

  /** The typed number exists under LID; `knownLocally` is whether the page already holds that lid's phone. */
  function checkOn(page: { knownLocally: boolean; secondQuery?: 'fills' | 'throws' | 'absent' }) {
    const wid = (id: string) => ({ _serialized: id, server: id.split('@')[1], user: id.split('@')[0] });
    let mapped = page.knownLocally;
    const queryWidExists = jest.fn((queried: { server: string }) => {
      if (queried.server === 'lid') {
        if (page.secondQuery === 'throws') return Promise.reject(new Error('query failed'));
        if (page.secondQuery === 'absent') return Promise.resolve({});
        mapped = true;
      }
      return Promise.resolve({ wid: wid(LID) });
    });
    const modules: Record<string, unknown> = {
      WAWebWidFactory: { createWid: wid },
      WAWebQueryExistsJob: { queryWidExists },
      WAWebApiContact: { getPhoneNumber: () => (mapped ? wid(PN) : null), getCurrentLid: () => wid(LID) },
    };
    g.window = { require: (name: string) => modules[name] };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require('whatsapp-web.js/src/util/Injected/Utils.js') as { LoadUtils: () => void }).LoadUtils();
    const client = Object.assign(Object.create(Client.prototype) as object, {
      pupPage: { evaluate: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => fn(...args) },
    });
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return { adapter, queryWidExists };
  }

  it('sends one query when the page already holds the phone of the lid', async () => {
    const { adapter, queryWidExists } = checkOn({ knownLocally: true });
    await expect(adapter.getNumberId('5511987654321')).resolves.toBe(PN);
    expect(queryWidExists).toHaveBeenCalledTimes(1);
  });

  it('seeds an unknown lid from the page cache without replacing a newer shared phone or negative', async () => {
    const pg = process.env.DATABASE_TYPE === 'postgres';
    const server = {
      type: 'postgres' as const,
      host: process.env.DATABASE_HOST || '127.0.0.1',
      port: Number(process.env.DATABASE_PORT || 5432),
      username: process.env.DATABASE_USERNAME || 'openwa',
      password: process.env.DATABASE_PASSWORD || 'openwa',
      database: process.env.DATABASE_NAME || 'openwa',
    };
    const schema = `lid_lookup_${randomUUID().replace(/-/g, '')}`;
    const admin = pg ? await new DataSource(server).initialize() : undefined;
    if (admin) await admin.query(`CREATE SCHEMA "${schema}"`);
    const entities = [LidMapping, Session];
    const ds = await new DataSource(
      pg
        ? { ...server, schema, extra: { options: `-c search_path=${schema},public` }, entities, synchronize: true }
        : { type: 'better-sqlite3', database: ':memory:', entities, synchronize: true },
    ).initialize();
    const [s1, s2] = ['00000001-0000-4000-8000-000000000000', '00000002-0000-4000-8000-000000000000'];
    await ds.getRepository(Session).insert([s1, s2].map(id => ({ id, name: id, phone: '6290000000' })));
    const repo = ds.getRepository(LidMapping);
    const store = new LidMappingStoreService(repo);
    const peer = new LidMappingStoreService(repo);
    await store.onModuleInit();
    await peer.onModuleInit();
    const { adapter, queryWidExists } = checkOn({ knownLocally: true });
    const engines = new EngineRegistry();
    engines.set(s1, adapter);
    const resolver = new SessionLidResolver(engines, store);
    let clock = 0;
    (resolver as unknown as { now: () => number }).now = () => clock;
    const pending = new Set<Promise<boolean>>();
    for (const method of ['remember', 'rememberIfUnknown'] as const) {
      const real = store[method].bind(store);
      jest.spyOn(store, method).mockImplementation((...args: Parameters<typeof store.remember>) => {
        const promise = real(...(args as [string, string, string]));
        pending.add(promise);
        void promise.finally(() => pending.delete(promise));
        return promise;
      });
    }
    const settle = async () => {
      for (let i = 0; i < 5; i++) {
        await Promise.allSettled([...pending]);
        await new Promise(resolve => setImmediate(resolve));
      }
    };
    try {
      await expect(resolver.resolveSenderPhone(s1, LID)).resolves.toBe('551187654321');
      // The seed is written in the background, through a PostgreSQL round trip: wait for the row, not for turns.
      await waitUntil(
        async () => (await repo.findOne({ where: { lid: '159442138038327' } }))?.phone === '551187654321',
      );
      await settle();
      expect(await repo.findOne({ where: { lid: '159442138038327' } })).toMatchObject({ phone: '551187654321' });
      await peer.remember('159442138038327', '628222', s2);
      await store.reload();
      clock += 300_000;
      await expect(resolver.resolveSenderPhone(s1, LID)).resolves.toBe('551187654321');
      await settle();
      expect(queryWidExists).not.toHaveBeenCalled();
      expect(await repo.findOne({ where: { lid: '159442138038327' } })).toMatchObject({
        phone: '628222',
        sessionId: s2,
      });
      await peer.remember('159442138038327', null, s2);
      await store.reload();
      clock += 300_000;
      await expect(resolver.resolveSenderPhone(s1, LID)).resolves.toBe('551187654321');
      await settle();
      expect(await repo.findOne({ where: { lid: '159442138038327' } })).toMatchObject({ phone: null });
      for (const node of [store, peer]) {
        const fence = new ChatScopeService(node);
        const key = { allowedChats: [PN] };
        expect(await fence.allows(key, LID)).toBe(false);
        expect((await fence.scopeForFilter(key))!.allowed.has(LID)).toBe(false);
      }
      const restarted = new LidMappingStoreService(repo);
      await restarted.onModuleInit();
      expect(await restarted.findPhoneForLid(LID)).toBeNull();
      await store.remember('159442138038327', '551187654321', s1);
      const hidden = checkOn({ knownLocally: false, secondQuery: 'absent' });
      engines.set(s1, hidden.adapter);
      await expect(resolver.resolveSenderPhone(s1, LID)).resolves.toBeNull();
      await waitUntil(async () => {
        const row = await repo.findOne({ where: { lid: '159442138038327' } });
        return row?.phone === null && row.sessionId === s1;
      });
      await settle();
      expect(hidden.queryWidExists).toHaveBeenCalledTimes(1);
      expect(await repo.findOne({ where: { lid: '159442138038327' } })).toMatchObject({ phone: null, sessionId: s1 });
    } finally {
      await ds.destroy();
      if (admin) {
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        await admin.destroy();
      }
    }
  }, 60_000);

  it('sends a second query when the page does not, and answers the phone it reads', async () => {
    const { adapter, queryWidExists } = checkOn({ knownLocally: false, secondQuery: 'fills' });
    await expect(adapter.getNumberId('5511987654321')).resolves.toBe(PN);
    expect(queryWidExists).toHaveBeenCalledTimes(2);
  });

  it('answers the typed number when that second query fails', async () => {
    const { adapter, queryWidExists } = checkOn({ knownLocally: false, secondQuery: 'throws' });
    await expect(adapter.getNumberId('5511987654321')).resolves.toBe('5511987654321@c.us');
    expect(queryWidExists).toHaveBeenCalledTimes(2);
  });
});

/**
 * WhatsApp Web keys a migrated contact's chat by its LID, so the picture lookup by its phone id can come back
 * empty or fail where the LID form answers. The lookup is retried once by the LID the page already holds.
 */
describe('WhatsAppWebJsAdapter profile picture of a migrated contact', () => {
  const PHONE = '628111@c.us';
  const LID = '159442138038327@lid';
  const URL = 'https://pps.whatsapp.net/v/avatar.jpg';
  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };
  /** A client whose picture lookup answers per id (an address, or an Error to throw), on a page holding `lid`. */
  const clientWith = (answers: Record<string, string | undefined | Error>, lid: string | null = LID) => {
    const picture = jest.fn((id: string) => {
      const answer = answers[id];
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ url: answer });
    });
    const readLid = jest.fn().mockResolvedValue(lid);
    const evaluate = (fn: unknown, id: string) => (fn === readCurrentLid ? readLid(id) : picture(id)) as unknown;
    return { client: { pupPage: { evaluate } }, picture, readLid };
  };

  it('answers the phone form without reading the LID when it works', async () => {
    const { client, picture, readLid } = clientWith({ [PHONE]: URL });
    await expect(readyAdapter(client).getProfilePicture(PHONE)).resolves.toBe(URL);
    expect(readLid).not.toHaveBeenCalled();
    expect(picture).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['answers nothing', undefined],
    ['fails in the page', new Error("Cannot read properties of undefined (reading 'id')")],
  ])('retries by the LID when the phone form %s', async (_label, phoneAnswer) => {
    const { client, picture, readLid } = clientWith({ [PHONE]: phoneAnswer, [LID]: URL });
    await expect(readyAdapter(client).getProfilePicture(PHONE)).resolves.toBe(URL);
    expect(readLid).toHaveBeenCalledWith(PHONE);
    expect(picture.mock.calls).toEqual([[PHONE], [LID]]);
  });

  it.each([
    ['nothing, then nothing', undefined, undefined, null],
    ['nothing, then a failure', undefined, new Error('lid lookup failed'), null],
  ])('answers as before when both forms give %s', async (_label, phoneAnswer, lidAnswer, expected) => {
    const { client, picture } = clientWith({ [PHONE]: phoneAnswer, [LID]: lidAnswer });
    await expect(readyAdapter(client).getProfilePicture(PHONE)).resolves.toBe(expected);
    expect(picture).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['nothing', undefined],
    ['a failure', new Error('lid lookup failed')],
  ])('answers 503 as before when the phone form fails and the LID form gives %s', async (_label, lidAnswer) => {
    const { client, picture } = clientWith({ [PHONE]: new Error('phone lookup failed'), [LID]: lidAnswer });
    await expect(readyAdapter(client).getProfilePicture(PHONE)).rejects.toBeInstanceOf(EngineTransportError);
    expect(picture).toHaveBeenCalledTimes(2);
  });

  it('reports a page that dies during the retry, and answers 503 rather than "no picture"', async () => {
    const { client } = clientWith({
      [PHONE]: undefined,
      [LID]: new Error('Protocol error (Runtime.callFunctionOn): Target closed.'),
    });
    const adapter = readyAdapter(client);
    const onDisconnected = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onDisconnected };
    await expect(adapter.getProfilePicture(PHONE)).rejects.toBeInstanceOf(EngineTransportError);
    expect(onDisconnected).toHaveBeenCalledTimes(1);
  });

  // A lookup the page gave up after its wait is asked once more by the LID, so a phone id can take that wait twice.
  it('retries by the LID when the phone form got no answer, and fails when the LID form gets none either', async () => {
    const answers: Record<string, unknown> = { [PHONE]: 'unanswered', [LID]: { url: URL } };
    const evaluate = (fn: unknown, id: string) => Promise.resolve(fn === readCurrentLid ? LID : answers[id]);
    const adapter = readyAdapter({ pupPage: { evaluate } });
    await expect(adapter.getProfilePicture(PHONE)).resolves.toBe(URL);
    answers[LID] = 'unanswered';
    await expect(adapter.getProfilePicture(PHONE)).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('does not retry when the page holds no LID for the phone', async () => {
    const { client, picture } = clientWith({ [PHONE]: undefined }, null);
    await expect(readyAdapter(client).getProfilePicture(PHONE)).resolves.toBeNull();
    expect(picture).toHaveBeenCalledTimes(1);
  });

  it('does not retry after a dead page or a protocol timeout', async () => {
    for (const failure of [
      new Error('Protocol error: Connection closed. Target closed'),
      new Error("Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls"),
    ]) {
      const { client, readLid } = clientWith({ [PHONE]: failure, [LID]: URL });
      await expect(readyAdapter(client).getProfilePicture(PHONE)).rejects.toBeInstanceOf(EngineTransportError);
      expect(readLid).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['a group', '120363000000000001@g.us'],
    ['a LID', LID],
  ])('does not retry for %s', async (_label, id) => {
    const { client, readLid } = clientWith({ [id]: undefined });
    await expect(readyAdapter(client).getProfilePicture(id)).resolves.toBeNull();
    expect(readLid).not.toHaveBeenCalled();
  });

  describe('readCurrentLid, the in-page read', () => {
    const g = globalThis as unknown as { window?: unknown };
    afterEach(() => {
      delete g.window;
    });
    const pageHolding = (lid: { _serialized?: string; $1?: string } | null) => {
      const queryWidExists = jest.fn();
      const getCurrentLid = jest.fn(() => lid);
      const modules: Record<string, unknown> = {
        WAWebWidFactory: { createWid: (id: string) => ({ _serialized: id }) },
        WAWebApiContact: { getCurrentLid },
        WAWebQueryExistsJob: { queryWidExists },
      };
      g.window = { require: (name: string) => modules[name] };
      return { getCurrentLid, queryWidExists };
    };

    it('reads the LID the page holds for a phone id, in either property name, and queries nothing', () => {
      const page = pageHolding({ _serialized: LID });
      expect(readCurrentLid(PHONE)).toBe(LID);
      expect(page.getCurrentLid).toHaveBeenCalledWith({ _serialized: PHONE });
      expect(page.queryWidExists).not.toHaveBeenCalled();
      pageHolding({ $1: LID });
      expect(readCurrentLid(PHONE)).toBe(LID);
    });

    it('answers null when the page holds none', () => {
      pageHolding(null);
      expect(readCurrentLid(PHONE)).toBeNull();
    });
  });
});

// A chat, contact or group id belongs to a third party, and a serialized message id embeds the chat JID:
// the per-action lines keep them out of info-level output and carry them as debug metadata only.
describe('WhatsAppWebJsAdapter per-action log lines', () => {
  const CHAT = '628123@c.us';
  const MESSAGE_ID = `false_${CHAT}_3EB0ABC`;
  const GROUP = '120363777000@g.us';

  const readyAdapter = (client: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  it.each<[string, () => unknown, (a: WhatsAppWebJsAdapter) => Promise<unknown>, string, string, object]>([
    [
      'deleteContact',
      () => ({ deleteAddressbookContact: jest.fn().mockResolvedValue(undefined) }),
      a => a.deleteContact(CHAT),
      '628123',
      'Deleted addressbook contact',
      { contactId: CHAT },
    ],
    [
      'blockContact',
      () => ({
        getContactLidAndPhone: jest.fn().mockResolvedValue([{ lid: '100000000000001@lid' }]),
        getContactById: jest.fn().mockResolvedValue({ block: jest.fn().mockResolvedValue(true) }),
      }),
      a => a.blockContact(CHAT),
      '628123',
      'Blocked contact',
      { contactId: CHAT },
    ],
    [
      'reactToMessage',
      () => ({
        getChatById: jest.fn().mockResolvedValue({
          fetchMessages: jest
            .fn()
            .mockResolvedValue([{ id: { _serialized: MESSAGE_ID }, react: jest.fn().mockResolvedValue(undefined) }]),
        }),
      }),
      a => a.reactToMessage(CHAT, MESSAGE_ID, 'x'),
      '628123',
      'Reacted to message',
      { messageId: MESSAGE_ID },
    ],
    [
      'addLabelToChat',
      () => ({
        pupPage: { evaluate: jest.fn().mockResolvedValue('done') },
      }),
      a => a.addLabelToChat(CHAT, 'L1'),
      '628123',
      'Added label to chat',
      { labelId: 'L1', chatId: CHAT },
    ],
    [
      'getGroupInviteCode',
      () => ({
        getChatById: jest.fn().mockResolvedValue({ isGroup: true, getInviteCode: jest.fn().mockResolvedValue('C0DE') }),
        pupPage: { evaluate: jest.fn().mockResolvedValue('missing') },
      }),
      a => a.getGroupInviteCode(GROUP),
      '120363777000',
      'Got group invite code',
      { groupId: GROUP },
    ],
  ])('%s logs the id at debug only', async (_name, client, call, id, message, meta) => {
    const adapter = readyAdapter(client());
    const logger = (adapter as unknown as { logger: { log: () => void; debug: () => void } }).logger;
    const log = jest.spyOn(logger, 'log');
    const debug = jest.spyOn(logger, 'debug').mockImplementation(() => undefined);

    await call(adapter);

    expect(JSON.stringify(log.mock.calls)).not.toContain(id);
    expect(debug).toHaveBeenCalledWith(message, expect.objectContaining(meta));
  });
});

describe('WhatsAppWebJsAdapter client event fencing and stuck-auth teardown', () => {
  const newAdapter = (): WhatsAppWebJsAdapter =>
    new WhatsAppWebJsAdapter({ sessionId: 'sess-fence', sessionDataPath: './data/sessions', puppeteer: {} });

  const makeClient = (extra: Record<string, unknown> = {}) =>
    Object.assign(new EventEmitter(), {
      destroy: jest.fn().mockResolvedValue(undefined),
      getState: jest.fn().mockResolvedValue(WAState.CONNECTED),
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
      ...extra,
    });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('ignores disconnected (including LOGOUT) and auth_failure from a superseded client', () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const adapter = newAdapter();
    const oldClient = makeClient();
    const newClient = makeClient();
    const onDisconnected = jest.fn();
    const onError = jest.fn();
    const onCredentialTeardownStarted = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = {
      onDisconnected,
      onError,
      onCredentialTeardownStarted,
    };
    (adapter as unknown as { client: unknown }).client = oldClient;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    // Superseded by a newer client instance.
    (adapter as unknown as { client: unknown }).client = newClient;

    oldClient.emit('disconnected', 'LOGOUT');
    oldClient.emit('auth_failure', 'stale');

    expect(onCredentialTeardownStarted).not.toHaveBeenCalled();
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    expect(rmSpy).not.toHaveBeenCalled();
  });

  it('ignores non-LOGOUT disconnected and auth_failure once this.client is null or finished', () => {
    const adapter = newAdapter();
    const client = makeClient();
    const onDisconnected = jest.fn();
    const onError = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onDisconnected, onError };
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.AUTHENTICATING;
    // Client nulled while recovery or teardown is in progress.
    (adapter as unknown as { client: unknown }).client = null;

    client.emit('disconnected', 'NAVIGATION');
    client.emit('auth_failure', 'late failure');

    expect(onDisconnected).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);
  });

  it('ignores duplicate or post-teardown auth_failure events', () => {
    const adapter = newAdapter();
    const client = makeClient();
    const onError = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = { onError };
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.INITIALIZING;

    client.emit('auth_failure', 'first');
    client.emit('auth_failure', 'second');

    expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalledTimes(1);

    // Also ignored when teardown already latched on a fresh adapter.
    const adapter2 = newAdapter();
    const client2 = makeClient();
    const onError2 = jest.fn();
    (adapter2 as unknown as { callbacks: unknown }).callbacks = { onError: onError2 };
    (adapter2 as unknown as { client: unknown }).client = client2;
    (adapter2 as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    (adapter2 as unknown as { tearingDown: boolean }).tearingDown = true;

    client2.emit('auth_failure', 'after teardown');
    expect(onError2).not.toHaveBeenCalled();
  });

  it('skips stuck-auth recovery entirely when teardown is already in progress', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const adapter = newAdapter();
    const claimStuckAuthRecovery = jest.fn(() => true);
    const onDisconnected = jest.fn();
    const onError = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = {
      claimStuckAuthRecovery,
      onDisconnected,
      onError,
    };
    (adapter as unknown as { tearingDown: boolean }).tearingDown = true;

    await (adapter as unknown as { recoverFromStuckAuth: () => Promise<void> }).recoverFromStuckAuth.call(adapter);

    expect(claimStuckAuthRecovery).not.toHaveBeenCalled();
    expect(rmSpy).not.toHaveBeenCalled();
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('detaches listeners, marks credential teardown, and skips duplicate disconnect when torn down mid-removal', async () => {
    let releaseRm!: () => void;
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockReturnValue(new Promise<void>(r => (releaseRm = r)));
    const adapter = newAdapter();
    const destroy = jest.fn().mockResolvedValue(undefined);
    const kill = jest.fn();
    const client = makeClient({
      destroy,
      pupBrowser: { process: () => ({ kill }) },
    });
    const onDisconnected = jest.fn();
    const onCredentialTeardownStarted = jest.fn();
    (adapter as unknown as { callbacks: unknown }).callbacks = {
      claimStuckAuthRecovery: () => true,
      onDisconnected,
      onCredentialTeardownStarted,
    };
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.AUTHENTICATING;

    const recovery = (adapter as unknown as { recoverFromStuckAuth: () => Promise<void> }).recoverFromStuckAuth.call(
      adapter,
    );

    // Listeners were detached and credential teardown was already marked before killing Chromium.
    expect(client.listenerCount('disconnected')).toBe(0);
    expect(client.listenerCount('auth_failure')).toBe(0);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);
    expect(onCredentialTeardownStarted).toHaveBeenCalledTimes(1);

    // A teardown lands while awaiting profile removal.
    await adapter.destroy();
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    releaseRm();
    await recovery;

    // Background client.destroy() still runs, status remains DISCONNECTED, and no duplicate onDisconnected fires.
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(rmSpy).toHaveBeenCalledTimes(1);
  });
});

describe('WhatsAppWebJsAdapter LID self-admin resolution in groups', () => {
  const GROUP = '120363999000@g.us';
  const SELF_PHONE = '628111222333';
  const SELF_WID = `${SELF_PHONE}@c.us`;
  const SELF_LID = '777888999@lid';

  const makeReady = (client: unknown, lidMappingStore?: unknown): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'sess-lid-groups',
      sessionDataPath: './data/sessions',
      puppeteer: {},
      ...(lidMappingStore ? { lidMappingStore: lidMappingStore as never } : {}),
    });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  };

  it('matches isSuperAdmin in getGroups and getGroupInfo without extra pupPage.evaluate when no @lid participants exist', async () => {
    const evaluate = jest.fn().mockResolvedValueOnce([
      {
        id: { _serialized: GROUP, server: 'g.us', user: '120363999000' },
        name: 'Phone Group',
        isGroup: true,
        groupMetadata: {
          participants: [{ id: { _serialized: SELF_WID, user: SELF_PHONE }, isAdmin: false, isSuperAdmin: true }],
        },
      },
    ]);
    const getChatById = jest.fn().mockResolvedValue({
      id: { _serialized: GROUP },
      name: 'Phone Group',
      isGroup: true,
      participants: [{ id: { _serialized: SELF_WID, user: SELF_PHONE }, isAdmin: false, isSuperAdmin: true }],
      groupMetadata: { announce: true },
    });
    const adapter = makeReady({
      info: { wid: { _serialized: SELF_WID, user: SELF_PHONE } },
      getChatById,
      pupPage: { evaluate },
    });

    const groups = await adapter.getGroups();
    expect(groups).toEqual([expect.objectContaining({ id: GROUP, isAdmin: true })]);
    // Only the single readChatModels evaluate ran; no self-LID evaluate was invoked.
    expect(evaluate).toHaveBeenCalledTimes(1);

    const info = await adapter.getGroupInfo(GROUP);
    expect(info?.isAnnounce).toBe(true);
    expect(info?.isReadOnly).toBe(false);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it('resolves self LID via client.info.lid, lidMappingStore, and lazy WAWebUserPrefsMeUser evaluate', async () => {
    // 1. Via client.info.lid
    const evaluate1 = jest.fn();
    const adapter1 = makeReady({
      info: { wid: { _serialized: SELF_WID, user: SELF_PHONE }, lid: { _serialized: SELF_LID } },
      getChatById: jest.fn().mockResolvedValue({
        id: { _serialized: GROUP },
        name: 'LID Group',
        isGroup: true,
        participants: [{ id: { _serialized: SELF_LID, user: '777888999' }, isAdmin: true, isSuperAdmin: false }],
        groupMetadata: { announce: true },
      }),
      pupPage: { evaluate: evaluate1 },
    });
    const info1 = await adapter1.getGroupInfo(GROUP);
    expect(info1?.isReadOnly).toBe(false);
    expect(evaluate1).not.toHaveBeenCalled();

    // 2. Via async lidMappingStore.findLidsForPhone when sync lidsForPhone misses
    const evaluate2 = jest.fn();
    const lidStore2 = {
      getCached: jest.fn(() => undefined),
      resolveLid: jest.fn(() => null),
      lidsForPhone: jest.fn(() => []),
      findLidsForPhone: jest.fn().mockResolvedValue(['777888999']),
      remember: jest.fn().mockResolvedValue(true),
    };
    const adapter2 = makeReady(
      {
        info: { wid: { _serialized: SELF_WID, user: SELF_PHONE } },
        getChatById: jest.fn().mockResolvedValue({
          id: { _serialized: GROUP },
          name: 'LID Group',
          isGroup: true,
          participants: [{ id: { _serialized: SELF_LID, user: '777888999' }, isAdmin: false, isSuperAdmin: false }],
        }),
        pupPage: { evaluate: evaluate2 },
      },
      lidStore2,
    );
    await expect(adapter2.removeParticipants(GROUP, ['628999000@c.us'])).rejects.toBeInstanceOf(EngineRefusedError);
    expect(lidStore2.findLidsForPhone).toHaveBeenCalledWith(SELF_PHONE);
    expect(evaluate2).not.toHaveBeenCalled();

    // 3. Via lazy pupPage.evaluate reading WAWebUserPrefsMeUser, cached per Client and persisted via remember()
    const g = globalThis as unknown as { window?: Record<string, unknown> };
    g.window = {
      require: (name: string) =>
        name === 'WAWebUserPrefsMeUser' ? { getMaybeMeLidUser: () => ({ _serialized: SELF_LID }) } : undefined,
    };
    try {
      const evaluate3 = jest.fn((fn: () => unknown) => Promise.resolve().then(() => fn()));
      const lidStore3 = {
        getCached: jest.fn(() => undefined),
        resolveLid: jest.fn(() => null),
        lidsForPhone: jest.fn(() => []),
        findLidsForPhone: jest.fn().mockResolvedValue([]),
        remember: jest.fn().mockResolvedValue(true),
      };
      const adapter3 = makeReady(
        {
          info: { wid: { _serialized: SELF_WID, user: SELF_PHONE } },
          getChatById: jest.fn().mockResolvedValue({
            id: { _serialized: GROUP },
            name: 'LID Group',
            isGroup: true,
            participants: [{ id: { _serialized: SELF_LID, user: '777888999' }, isAdmin: true, isSuperAdmin: false }],
            groupMetadata: { announce: true },
          }),
          pupPage: { evaluate: evaluate3 },
        },
        lidStore3,
      );

      const info3a = await adapter3.getGroupInfo(GROUP);
      expect(info3a?.isReadOnly).toBe(false);
      expect(evaluate3).toHaveBeenCalledTimes(1);
      expect(lidStore3.remember).toHaveBeenCalledWith('777888999', SELF_PHONE, 'sess-lid-groups');

      // Second call hits the per-Client WeakMap cache with zero additional pupPage.evaluate calls.
      const info3b = await adapter3.getGroupInfo(GROUP);
      expect(info3b?.isReadOnly).toBe(false);
      expect(evaluate3).toHaveBeenCalledTimes(1);
    } finally {
      delete g.window;
    }
  });

  it('resolves LID admin in getGroups for mixed phone and LID groups and refuses LID non-admin membership requests', async () => {
    const GROUP_2 = '120363999001@g.us';
    const g = globalThis as unknown as { window?: Record<string, unknown> };
    g.window = {
      require: (name: string) =>
        name === 'WAWebUserPrefsMeUser' ? { getMaybeMeLidUser: () => ({ _serialized: SELF_LID }) } : undefined,
    };
    try {
      const evaluate = jest.fn((fn: () => unknown) => {
        if (fn.name === 'readChatModels') {
          return Promise.resolve([
            {
              id: { _serialized: GROUP, server: 'g.us', user: '120363999000' },
              name: 'Phone Group',
              isGroup: true,
              groupMetadata: {
                participants: [
                  {
                    id: { _serialized: `${SELF_PHONE}@s.whatsapp.net`, user: SELF_PHONE },
                    isAdmin: true,
                    isSuperAdmin: false,
                  },
                ],
              },
            },
            {
              id: { _serialized: GROUP_2, server: 'g.us', user: '120363999001' },
              name: 'LID Group',
              isGroup: true,
              groupMetadata: {
                participants: [
                  { id: { _serialized: SELF_LID, user: '777888999' }, isAdmin: false, isSuperAdmin: true },
                ],
              },
            },
          ]);
        }
        return Promise.resolve().then(() => fn());
      });
      const getGroupMembershipRequests = jest.fn().mockResolvedValue([]);
      const adapter = makeReady({
        info: { wid: { _serialized: SELF_WID, user: SELF_PHONE } },
        pupPage: { evaluate },
        getChatById: jest.fn().mockResolvedValue({
          id: { _serialized: GROUP_2 },
          name: 'LID Group',
          isGroup: true,
          participants: [{ id: { _serialized: SELF_LID, user: '777888999' }, isAdmin: false, isSuperAdmin: false }],
        }),
        getGroupMembershipRequests,
      });

      const groups = await adapter.getGroups();
      expect(groups).toEqual([
        expect.objectContaining({ id: GROUP, isAdmin: true }),
        expect.objectContaining({ id: GROUP_2, isAdmin: true }),
      ]);
      // 1 call for readChatModels + 1 lazy self-LID call for GROUP_2.
      expect(evaluate).toHaveBeenCalledTimes(2);

      // Non-admin LID is refused on both membership-request reads and approve-all without hitting the library.
      await expect(adapter.getGroupMembershipRequests(GROUP_2)).rejects.toBeInstanceOf(EngineRefusedError);
      await expect(adapter.approveGroupMembershipRequests(GROUP_2)).rejects.toBeInstanceOf(EngineRefusedError);
      expect(getGroupMembershipRequests).not.toHaveBeenCalled();
      // Cached in WeakMap: still 2 evaluate calls total, so the approval did not reach the page either.
      expect(evaluate).toHaveBeenCalledTimes(2);
    } finally {
      delete g.window;
    }
  });

  it('does not cache null on transient errors, unloaded modules, or early-boot null LID, and caches once LID resolves', async () => {
    const g = globalThis as unknown as { window?: Record<string, unknown> };
    const evaluate = jest
      .fn()
      // 1st attempt: transient evaluation error (must not cache null)
      .mockRejectedValueOnce(new Error('transient eval failure'))
      // 2nd attempt: page mid-reload (window.require missing -> { ok: false })
      .mockImplementationOnce((fn: () => unknown) => {
        g.window = {};
        return Promise.resolve().then(() => fn());
      })
      // 3rd attempt: window.require present, but WAWebUserPrefsMeUser still loading (returns undefined -> { ok: false })
      .mockImplementationOnce((fn: () => unknown) => {
        g.window = { require: () => undefined };
        const res = fn();
        expect(res).toEqual({ ok: false });
        return Promise.resolve(res);
      })
      // 4th attempt: module loaded but getMaybeMeLidUser() returns null before LID hydrates (must not cache null)
      .mockImplementationOnce((fn: () => unknown) => {
        g.window = {
          require: (name: string) => (name === 'WAWebUserPrefsMeUser' ? { getMaybeMeLidUser: () => null } : undefined),
        };
        return Promise.resolve().then(() => fn());
      })
      // 5th attempt: LID hydrated and returned (must cache permanently for this Client)
      .mockImplementationOnce((fn: () => unknown) => {
        g.window = {
          require: (name: string) =>
            name === 'WAWebUserPrefsMeUser' ? { getMaybeMeLidUser: () => ({ _serialized: SELF_LID }) } : undefined,
        };
        return Promise.resolve().then(() => fn());
      });
    try {
      // Direct check on unloaded WAWebUserPrefsMeUser module.
      g.window = { require: () => undefined };
      expect(readSelfLidInPage()).toEqual({ ok: false });

      const adapter = makeReady({
        info: { wid: { _serialized: SELF_WID, user: SELF_PHONE } },
        pupPage: { evaluate },
        getChatById: jest.fn().mockResolvedValue({
          id: { _serialized: GROUP },
          name: 'LID Group',
          isGroup: true,
          participants: [{ id: { _serialized: SELF_LID, user: '777888999' }, isAdmin: true, isSuperAdmin: false }],
          groupMetadata: { announce: true },
        }),
      });

      const info1 = await adapter.getGroupInfo(GROUP);
      expect(info1?.isReadOnly).toBe(true);
      expect(evaluate).toHaveBeenCalledTimes(1);

      const info2 = await adapter.getGroupInfo(GROUP);
      expect(info2?.isReadOnly).toBe(true);
      expect(evaluate).toHaveBeenCalledTimes(2);

      const info3 = await adapter.getGroupInfo(GROUP);
      expect(info3?.isReadOnly).toBe(true);
      expect(evaluate).toHaveBeenCalledTimes(3);

      const info4 = await adapter.getGroupInfo(GROUP);
      expect(info4?.isReadOnly).toBe(true);
      expect(evaluate).toHaveBeenCalledTimes(4);

      // 5th call retries, resolves the LID, and caches it for subsequent calls.
      const info5 = await adapter.getGroupInfo(GROUP);
      expect(info5?.isReadOnly).toBe(false);
      expect(evaluate).toHaveBeenCalledTimes(5);

      const info6 = await adapter.getGroupInfo(GROUP);
      expect(info6?.isReadOnly).toBe(false);
      expect(evaluate).toHaveBeenCalledTimes(5);
    } finally {
      delete g.window;
    }
  });

  it('throws EnginePageReloadingError when navigation lands during null self-LID read and retries cleanly after', async () => {
    const g = globalThis as unknown as { window?: Record<string, unknown> };
    let bumpNavigation!: () => void;
    const evaluate = jest
      .fn()
      // 1st attempt: page navigates while getMaybeMeLidUser() returns null.
      .mockImplementationOnce((fn: () => unknown) => {
        g.window = {
          require: (name: string) => (name === 'WAWebUserPrefsMeUser' ? { getMaybeMeLidUser: () => null } : undefined),
        };
        bumpNavigation();
        return Promise.resolve().then(() => fn());
      })
      // 2nd attempt: page booted and returns the real LID.
      .mockImplementationOnce((fn: () => unknown) => {
        g.window = {
          require: (name: string) =>
            name === 'WAWebUserPrefsMeUser' ? { getMaybeMeLidUser: () => ({ _serialized: SELF_LID }) } : undefined,
        };
        return Promise.resolve().then(() => fn());
      });
    try {
      const adapter = makeReady({
        info: { wid: { _serialized: SELF_WID, user: SELF_PHONE } },
        pupPage: { evaluate },
        getChatById: jest.fn().mockResolvedValue({
          id: { _serialized: GROUP },
          name: 'LID Group',
          isGroup: true,
          participants: [{ id: { _serialized: SELF_LID, user: '777888999' }, isAdmin: true, isSuperAdmin: false }],
          groupMetadata: { announce: true },
        }),
      });
      const lifecycle = (adapter as unknown as { lifecycle: { navigationCount: number } }).lifecycle;
      bumpNavigation = () => {
        lifecycle.navigationCount++;
      };

      await expect(adapter.getGroupInfo(GROUP)).rejects.toBeInstanceOf(EnginePageReloadingError);
      expect(evaluate).toHaveBeenCalledTimes(1);

      // Next call retries without stale null cache and caches the resolved LID.
      const info2 = await adapter.getGroupInfo(GROUP);
      expect(info2?.isReadOnly).toBe(false);
      expect(evaluate).toHaveBeenCalledTimes(2);

      const info3 = await adapter.getGroupInfo(GROUP);
      expect(info3?.isReadOnly).toBe(false);
      expect(evaluate).toHaveBeenCalledTimes(2);
    } finally {
      delete g.window;
    }
  });

  it('re-checks ensureReady after awaiting resolveSelfIds in refuseNonAdmin before mutating participants', async () => {
    let releaseFindLids!: (lids: string[]) => void;
    const evaluate = jest.fn();
    const lidStore = {
      getCached: jest.fn(() => undefined),
      resolveLid: jest.fn(() => null),
      lidsForPhone: jest.fn(() => []),
      findLidsForPhone: jest.fn(
        () =>
          new Promise<string[]>(resolve => {
            releaseFindLids = resolve;
          }),
      ),
      remember: jest.fn().mockResolvedValue(true),
    };
    const adapter = makeReady(
      {
        info: { wid: { _serialized: SELF_WID, user: SELF_PHONE } },
        getChatById: jest.fn().mockResolvedValue({
          id: { _serialized: GROUP },
          name: 'LID Group',
          isGroup: true,
          participants: [{ id: { _serialized: SELF_LID, user: '777888999' }, isAdmin: true, isSuperAdmin: false }],
        }),
        pupPage: { evaluate },
      },
      lidStore,
    );

    const op = adapter.removeParticipants(GROUP, ['628999000@c.us']);
    while (!releaseFindLids) await new Promise(resolve => setImmediate(resolve));

    // Adapter disconnects while async self-LID lookup is in flight.
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.DISCONNECTED;
    releaseFindLids(['777888999']);

    await expect(op).rejects.toBeInstanceOf(EngineNotReadyError);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('propagates navigation and transport-death errors from lazy self-LID evaluation without poisoning the cache', async () => {
    const g = globalThis as unknown as { window?: Record<string, unknown> };
    const evaluate = jest
      .fn()
      .mockRejectedValueOnce(new Error('Execution context was destroyed, most likely because of a navigation.'))
      .mockRejectedValueOnce(new Error('Protocol error (Runtime.callFunctionOn): Target closed'))
      .mockImplementationOnce((fn: () => unknown) => {
        g.window = {
          require: (name: string) =>
            name === 'WAWebUserPrefsMeUser' ? { getMaybeMeLidUser: () => ({ _serialized: SELF_LID }) } : undefined,
        };
        return Promise.resolve().then(() => fn());
      });
    try {
      const adapter = makeReady({
        info: { wid: { _serialized: SELF_WID, user: SELF_PHONE } },
        pupPage: { evaluate, isClosed: () => false },
        getChatById: jest.fn().mockResolvedValue({
          id: { _serialized: GROUP },
          name: 'LID Group',
          isGroup: true,
          participants: [{ id: { _serialized: SELF_LID, user: '777888999' }, isAdmin: true, isSuperAdmin: false }],
          groupMetadata: { announce: true },
        }),
      });

      await expect(adapter.getGroupInfo(GROUP)).rejects.toBeInstanceOf(EnginePageReloadingError);
      await expect(adapter.getGroupInfo(GROUP)).rejects.toBeInstanceOf(EngineTransportError);

      // Re-mark ready (after transport death test) and confirm selfLidCache was not poisoned by either error.
      (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
      const info = await adapter.getGroupInfo(GROUP);
      expect(info?.isReadOnly).toBe(false);
      expect(evaluate).toHaveBeenCalledTimes(3);
    } finally {
      delete g.window;
    }
  });
});
