import { Client } from 'whatsapp-web.js';
import { WwebjsStatus } from './wwebjs-status';
import { WwebjsLifecycle } from './wwebjs-lifecycle';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { createLogger } from '../../common/services/logger.service';
import { type WwebjsEngineHost } from './wwebjs-host';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineNotSentError } from '../../common/errors/engine-not-sent.error';

/**
 * Client.revokeStatusMessage refuses a status that is not the account's own with a bare page-side
 * string (Client.js revokeStatusMessage), which Puppeteer rejects with as-is. GET /status lists
 * contacts' statuses, so their ids reach DELETE /status/:id, and the refusal answered 500.
 */
const REFUSAL = 'Invalid usage! Can only revoke the message its from own status broadcast';

function makeStatus(outcome: unknown): { status: WwebjsStatus; reportIfPageTransportError: jest.Mock } {
  return statusOn({
    pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
    revokeStatusMessage: jest.fn().mockRejectedValue(outcome),
  });
}

function statusOn(client: object): { status: WwebjsStatus; reportIfPageTransportError: jest.Mock } {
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

// WhatsApp Web sends the revoke of a status to the receivers it has on record for the post, and answers OK whoever they
// are. It records them for a post it sends or sees sent; of one that came with the history it knows only the readers.
describe('whom the deletion of a status reaches', () => {
  const OWN = 'true_status@broadcast_A_1@lid';
  const THEIRS = 'false_status@broadcast_B_2@lid';
  const CHAT = 'true_3@c.us_C';
  const LINKED_AT = 1_800_000_000;
  const AUDIENCE = ['ann@lid', 'ben@lid', 'cem@lid'];
  const g = globalThis as unknown as { window?: unknown };
  const realWindow = g.window;

  afterEach(() => {
    g.window = realWindow;
  });

  /** Delete a status on a page that knows `onRecord` as the receivers of the account's own; `reached` got the revoke. */
  const deletion = async (
    postedAt: number,
    onRecord: string[],
    opts: { id?: string; without?: string[]; inStoreOnly?: boolean; recordFails?: boolean; unloaded?: boolean } = {},
  ) => {
    const receivers = new Set(onRecord);
    const held = [OWN, THEIRS, CHAT].map(id => ({
      id: { fromMe: id !== THEIRS, remote: { isStatus: () => id !== CHAT }, toString: () => id },
      t: postedAt,
    }));
    const find = (id: string) => held.find(status => String(status.id) === id);
    let reached: string[] | undefined;
    let loaded = !opts.unloaded;
    const modules: Record<string, unknown> = {
      WAWebCollections: {
        Status: {
          getMyStatus: () => (loaded ? {} : undefined),
          sync: async () => {
            await new Promise(resolve => setImmediate(resolve));
            loaded = true;
          },
        },
        Msg: {
          get: (id: string) => (opts.inStoreOnly ? undefined : find(id)),
          getMessagesById: ([id]: string[]) => Promise.resolve({ messages: [find(id)].filter(Boolean) }),
        },
      },
      WAWebUserPrefsMultiDevice: { getPairingTimestamp: () => LINKED_AT },
      WAWebStatusDBMessageInfo: {
        // A post seen while offline waits for a later batch, which this deletion would not see.
        updatePeerStatusReceiptInfo: async (key: unknown, offline: boolean) => {
          await new Promise(resolve => setImmediate(resolve));
          if (opts.recordFails) throw new Error('the store is closed');
          if (key === held[0].id && offline === false) AUDIENCE.forEach(contact => receivers.add(contact));
        },
      },
      WAWebRevokeStatusAction: {
        sendStatusRevokeMsgAction: () => {
          reached = [...receivers].sort();
          return Promise.resolve('OK');
        },
      },
    };
    for (const name of opts.without ?? []) delete modules[name];
    g.window = { require: (name: string) => modules[name] };
    const client = {
      pupPage: {
        evaluate: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
          Promise.resolve().then(() => fn(...args)),
      },
      revokeStatusMessage: (id: string): Promise<unknown> =>
        Client.prototype.revokeStatusMessage.call(client as unknown as Client, id),
    };
    const failure = await statusOn(client)
      .status.deleteStatus(opts.id ?? OWN)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    return { reached, failure };
  };

  it.each([
    ['nobody', []],
    ['one who read it', ['ann@lid']],
    ['one who left the audience since', ['old@lid']],
  ])('is everyone when it was posted before the session was linked, with %s on record', async (_who, onRecord) => {
    await expect(deletion(LINKED_AT - 60, onRecord)).resolves.toEqual({
      reached: [...new Set([...AUDIENCE, ...onRecord])].sort(),
      failure: undefined,
    });
  });

  it('is the receivers on record, and nobody else, when the session saw it posted', async () => {
    await expect(deletion(LINKED_AT + 61, ['ben@lid'])).resolves.toEqual({ reached: ['ben@lid'], failure: undefined });
  });

  it('is everyone for a status of the first minute after the link', async () => {
    await expect(deletion(LINKED_AT + 60, [])).resolves.toEqual({ reached: AUDIENCE, failure: undefined });
  });

  it('is everyone for a status the page holds in its store only', async () => {
    await expect(deletion(LINKED_AT - 60, [], { inStoreOnly: true })).resolves.toEqual({
      reached: AUDIENCE,
      failure: undefined,
    });
  });

  it('is everyone on a build that does not say when it was linked', async () => {
    await expect(deletion(LINKED_AT + 61, ['ben@lid'], { without: ['WAWebUserPrefsMultiDevice'] })).resolves.toEqual({
      reached: AUDIENCE,
      failure: undefined,
    });
  });

  it('is nobody, and a 501, on a build that cannot record the others', async () => {
    const { reached, failure } = await deletion(LINKED_AT - 60, ['ann@lid'], { without: ['WAWebStatusDBMessageInfo'] });

    expect(reached).toBeUndefined();
    expect(failure).toBeInstanceOf(EngineNotSupportedError);
  });

  it('stays the receivers on record on a build that tells neither', async () => {
    await expect(
      deletion(LINKED_AT - 60, ['ann@lid'], { without: ['WAWebUserPrefsMultiDevice', 'WAWebStatusDBMessageInfo'] }),
    ).resolves.toEqual({ reached: ['ann@lid'], failure: undefined });
  });

  // The library sends nothing, and says nothing, while the page has no status of the account.
  it('is the same on a page that has not loaded the statuses of the account yet', async () => {
    await expect(deletion(LINKED_AT + 61, ['ben@lid'], { unloaded: true })).resolves.toEqual({
      reached: ['ben@lid'],
      failure: undefined,
    });
  });

  it('is nobody when the record fails, and the failure is answered', async () => {
    const { reached, failure } = await deletion(LINKED_AT - 60, [], { recordFails: true });

    expect(reached).toBeUndefined();
    expect(String(failure)).toContain('the store is closed');
  });

  it('is nobody when the page dies over the record, which is a 503 that proves nothing was sent', async () => {
    const revokeStatusMessage = jest.fn();
    const evaluate = jest.fn().mockResolvedValueOnce(true).mockRejectedValue('Protocol error: Target closed');

    await expect(
      statusOn({ pupPage: { evaluate }, revokeStatusMessage }).status.deleteStatus(OWN),
    ).rejects.toBeInstanceOf(EngineNotSentError);
    expect(revokeStatusMessage).not.toHaveBeenCalled();
  });

  // The library answers these itself, whatever the build can record.
  it.each([
    ['the 200 of an id the page does not hold', 'gone', undefined],
    ["the 403 of a contact's status", THEIRS, EngineRefusedError],
    ["the 403 of the account's own message in a chat", CHAT, EngineRefusedError],
  ])('keeps %s on a build that cannot record receivers', async (_what, id, refusal) => {
    const { reached, failure } = await deletion(LINKED_AT - 60, [], { id, without: ['WAWebStatusDBMessageInfo'] });

    expect(reached).toBeUndefined();
    expect((failure as Error | undefined)?.constructor).toBe(refusal);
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
