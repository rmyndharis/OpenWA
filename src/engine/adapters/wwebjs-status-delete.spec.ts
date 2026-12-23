import type { Client } from 'whatsapp-web.js';
import { WwebjsStatus } from './wwebjs-status';
import { WwebjsLifecycle } from './wwebjs-lifecycle';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { createLogger } from '../../common/services/logger.service';
import { type WwebjsEngineHost } from './wwebjs-host';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';

/**
 * Client.revokeStatusMessage refuses a status that is not the account's own with a bare page-side
 * string (Client.js revokeStatusMessage), which Puppeteer rejects with as-is. GET /status lists
 * contacts' statuses, so their ids reach DELETE /status/:id, and the refusal answered 500.
 */
const REFUSAL = 'Invalid usage! Can only revoke the message its from own status broadcast';

function makeStatus(outcome: unknown): { status: WwebjsStatus; reportIfPageTransportError: jest.Mock } {
  const client = {
    pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    revokeStatusMessage: jest.fn().mockRejectedValue(outcome),
  };
  const reportIfPageTransportError = jest.fn();
  const host = {
    ensureReady: jest.fn(),
    getClient: () => client as unknown as Client,
    isPageTransportError: (error: unknown) => WwebjsLifecycle.prototype.isPageTransportError.call({}, error),
    reportIfPageTransportError,
    logger: createLogger('wwebjs-status-delete.spec'),
  } as unknown as WwebjsEngineHost;
  return { status: new WwebjsStatus(host), reportIfPageTransportError };
}

describe('deleteStatus on whatsapp-web.js', () => {
  it("answers the library's refusal of a foreign status with a 403", async () => {
    await expect(makeStatus(REFUSAL).status.deleteStatus('false_status@broadcast_ABC_628111@c.us')).rejects.toThrow(
      EngineRefusedError,
    );
  });

  it('still answers a dead page with a 503, even as a bare string', async () => {
    const { status, reportIfPageTransportError } = makeStatus('Protocol error: Target closed');

    await expect(status.deleteStatus('x')).rejects.toThrow(EngineTransportError);
    expect(reportIfPageTransportError).toHaveBeenCalled();
  });

  it('propagates any other failure unchanged', async () => {
    const other = new Error('Invalid usage! as an Error is not the library refusal');

    await expect(makeStatus(other).status.deleteStatus('x')).rejects.toBe(other);
    await expect(makeStatus('something else').status.deleteStatus('x')).rejects.toBe('something else');
  });
});

describe('collectStatuses when a page call fails', () => {
  const transportErr = new Error('Protocol error (Runtime.callFunctionOn): Session closed.');

  // Text stories only: a story's media goes through the adapter (see the describe below).
  function makeCollector() {
    const reportIfPageTransportError = jest.fn();
    const host = {
      ensureReady: jest.fn(),
      getClient: () => ({}) as unknown as Client,
      isPageTransportError: (error: unknown) => error === transportErr,
      reportIfPageTransportError,
      logger: createLogger('wwebjs-status-collect.spec'),
    } as unknown as WwebjsEngineHost;
    const status = new WwebjsStatus(host) as unknown as {
      collectStatuses(broadcasts: unknown[], since: number): Promise<Array<{ id: string; media?: unknown }>>;
    };
    return { status, reportIfPageTransportError };
  }

  const textStory = (n: number) => ({
    id: { _serialized: `false_status@broadcast_${n}` },
    type: 'chat',
    timestamp: 1_700_000_000 + n,
  });

  const poster = (n: number) => jest.fn().mockResolvedValue({ id: { _serialized: `62811${n}@c.us` } });

  it("answers a page that dies reading a poster's contact with the 503, not the stories read before it", async () => {
    const { status, reportIfPageTransportError } = makeCollector();
    const laterContact = jest.fn();

    await expect(
      status.collectStatuses(
        [
          { msgs: [textStory(5)], getContact: poster(5) },
          { msgs: [textStory(6)], getContact: jest.fn().mockRejectedValue(transportErr) },
          { msgs: [textStory(7)], getContact: laterContact },
        ],
        0,
      ),
    ).rejects.toThrow(EngineTransportError);

    expect(reportIfPageTransportError).toHaveBeenCalledWith(transportErr, 'collectStatuses');
    expect(laterContact).not.toHaveBeenCalled();
  });

  it("answers a reload that cuts the read of a poster's contact with the 409, as every other read does", async () => {
    const { status, reportIfPageTransportError } = makeCollector();
    const reload = new Error('Execution context was destroyed, most likely because of a navigation.');
    const laterContact = jest.fn();

    await expect(
      status.collectStatuses(
        [
          { msgs: [textStory(8)], getContact: poster(8) },
          { msgs: [textStory(9)], getContact: jest.fn().mockRejectedValue(reload) },
          { msgs: [textStory(10)], getContact: laterContact },
        ],
        0,
      ),
    ).rejects.toThrow(EnginePageReloadingError);

    expect(reportIfPageTransportError).not.toHaveBeenCalled();
    expect(laterContact).not.toHaveBeenCalled();
  });
});

// A story's media goes through the adapter's capInboundMediaFor, which answers a failed download with the omitted
// marker, as live delivery needs. A page that dies under one must still end the read.
describe('getContactStatuses on the adapter when a media download fails', () => {
  const dead = new Error('Protocol error (Runtime.callFunctionOn): Target closed.');

  const setup = (failure: unknown, pageGone: boolean) => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 'status-media', sessionDataPath: '/tmp/status-media' });
    const pupPage = { evaluate: jest.fn().mockRejectedValue(failure), isClosed: () => pageGone, on: jest.fn() };
    const client: Record<string, unknown> = { pupPage, pupBrowser: { connected: !pageGone } };
    const imageStory = (n: number) => ({
      id: { _serialized: `false_status@broadcast_${n}` },
      type: 'image',
      hasMedia: true,
      timestamp: 1_700_000_000 + n,
      _data: { size: 1000, mimetype: 'image/jpeg' },
      client,
    });
    const laterContact = jest.fn().mockResolvedValue({ id: { _serialized: '628113@c.us' } });
    client.getBroadcasts = jest.fn().mockResolvedValue([
      {
        msgs: [imageStory(1), imageStory(2)],
        getContact: jest.fn().mockResolvedValue({ id: { _serialized: '628111@c.us' } }),
      },
      { msgs: [imageStory(3)], getContact: laterContact },
    ]);
    const internals = adapter as unknown as { lifecycle: { client: unknown; status: EngineStatus } };
    internals.lifecycle.client = client;
    internals.lifecycle.status = EngineStatus.READY;
    return { adapter, pupPage, laterContact };
  };

  it('answers a page that dies downloading a story with the 503, and asks it for nothing more', async () => {
    const { adapter, pupPage, laterContact } = setup(dead, true);

    await expect(adapter.getContactStatuses()).rejects.toThrow(EngineTransportError);
    expect(pupPage.evaluate).toHaveBeenCalledTimes(1);
    expect(laterContact).not.toHaveBeenCalled();
    // Reported as the death it is.
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  // A reload cuts a download as it cuts a poster's contact, and is no death.
  it('answers a reload that cuts a story download with the 409', async () => {
    const reload = new Error('Execution context was destroyed, most likely because of a navigation.');
    const { adapter, pupPage, laterContact } = setup(reload, false);

    await expect(adapter.getContactStatuses()).rejects.toThrow(EnginePageReloadingError);
    expect(pupPage.evaluate).toHaveBeenCalledTimes(1);
    expect(laterContact).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });

  it('still lists every story, with the omitted marker, when a download fails for another reason', async () => {
    const { adapter, pupPage } = setup(new Error('Evaluation failed: media key expired'), false);

    const statuses = await adapter.getContactStatuses();

    expect(statuses.map(s => [s.id, s.media?.omitted])).toEqual([
      ['false_status@broadcast_1', true],
      ['false_status@broadcast_2', true],
      ['false_status@broadcast_3', true],
    ]);
    expect(pupPage.evaluate).toHaveBeenCalledTimes(3);
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });
});

describe('collectStatuses aggregate media budget cap', () => {
  const prevBudget = process.env.STATUS_COLLECT_MEDIA_BUDGET_BYTES;

  afterEach(() => {
    if (prevBudget === undefined) delete process.env.STATUS_COLLECT_MEDIA_BUDGET_BYTES;
    else process.env.STATUS_COLLECT_MEDIA_BUDGET_BYTES = prevBudget;
  });

  it('omits media and preserves text metadata once STATUS_COLLECT_MEDIA_BUDGET_BYTES is exhausted', async () => {
    // 6 bytes decoded per status ('QUJDREVGRw==' is 8 bytes; 'QUJDREVG' is 6 bytes).
    process.env.STATUS_COLLECT_MEDIA_BUDGET_BYTES = '8';
    const capInboundMediaFor = jest.fn().mockResolvedValue({
      mimetype: 'image/jpeg',
      data: 'QUJDREVG', // 6 decoded bytes
    });
    const host = {
      ensureReady: jest.fn(),
      getClient: () => ({}) as unknown as Client,
      isPageTransportError: () => false,
      reportIfPageTransportError: jest.fn(),
      capInboundMediaFor,
      logger: createLogger('wwebjs-status-budget.spec'),
    } as unknown as WwebjsEngineHost;
    const status = new WwebjsStatus(host) as unknown as {
      collectStatuses(
        broadcasts: unknown[],
        since: number,
      ): Promise<
        Array<{ id: string; caption?: string; media?: { data?: string; omitted?: boolean; sizeBytes?: number } }>
      >;
    };
    const mediaStory = (n: number) => ({
      id: { _serialized: `false_status@broadcast_${n}` },
      type: 'image',
      body: `caption ${n}`,
      hasMedia: true,
      timestamp: 1_700_000_000 + n,
      _data: { size: 6, mimetype: 'image/jpeg' },
    });

    const collected = await status.collectStatuses(
      [
        {
          msgs: [mediaStory(1), mediaStory(2), mediaStory(3)],
          getContact: jest.fn().mockResolvedValue({ id: { _serialized: '628111@c.us' } }),
        },
      ],
      0,
    );

    expect(collected).toHaveLength(3);
    expect(collected[0]).toMatchObject({
      id: 'false_status@broadcast_1',
      caption: 'caption 1',
      media: { data: 'QUJDREVG' },
    });
    // Second status consumes the remaining 2 bytes via capInboundMediaFor -> still 6 > 2? Mock returns data here, leaving 0 budget for the third.
    expect(collected[1].caption).toBe('caption 2');
    // Third status sees remainingMediaBudget <= 0 and skips capInboundMediaFor completely with omitted marker.
    expect(collected[2]).toMatchObject({
      id: 'false_status@broadcast_3',
      caption: 'caption 3',
      media: { mimetype: 'image/jpeg', omitted: true, sizeBytes: 6 },
    });
    expect(capInboundMediaFor).toHaveBeenCalledTimes(2);
    expect(capInboundMediaFor).toHaveBeenNthCalledWith(1, expect.anything(), 8, undefined, expect.any(Function));
    expect(capInboundMediaFor).toHaveBeenNthCalledWith(2, expect.anything(), 2, undefined, expect.any(Function));
  });
});
