import type { Client } from 'whatsapp-web.js';
import { PICTURE_LOOKUP_MS, WwebjsContacts } from './wwebjs-contacts';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { createLogger } from '../../common/services/logger.service';
import { type WwebjsEngineHost } from './wwebjs-host';
import { WwebjsLifecycle } from './wwebjs-lifecycle';

/**
 * A failed lookup must not be reported as a negative result.
 *
 * WhatsApp Web answers a picture lookup with a record, also when WhatsApp gave a status instead of a
 * picture: with an empty tag and a time for "no picture, or hidden by privacy" (404, 401), and with
 * neither for a rate limit or any other status. `Client.getProfilePicUrl` read the address alone, so
 * an unanswered lookup was "this contact has no avatar" too, answered `200` with `{"url": null}`.
 * Every other error is thrown, and a `catch → return null` would make the same of it.
 *
 * That is the inverse of Baileys, where a no-picture verdict *does* arrive as a throw and swallowing
 * it is correct — which is why the two adapters deliberately do not share a shape here.
 *
 * `getContactById` is a different case: `window.WWebJS.getContact` has no try/catch and reads
 * `contact.isBusiness` straight off `Contact.find`, so an unknown contact throws a TypeError on null.
 * There a throw genuinely can mean not-found, and folding it to `null` (→ 404) is defensible. A dead
 * page is not a missing contact, though: it answers 503 and is reported as a death signal, and a
 * protocol timeout answers 503 without one.
 */

const logger = createLogger('wwebjs-lookup-failure.spec');

function makeContacts(
  client: Record<string, unknown>,
  navigationCount?: () => number,
): {
  contacts: WwebjsContacts;
  reported: string[];
} {
  const reported: string[] = [];
  // The real classifier, so these cases follow its exclusions instead of a copy that drifts from them.
  const isPageTransportError = (error: unknown): boolean =>
    WwebjsLifecycle.prototype.isPageTransportError.call({}, error);
  const host = {
    ensureReady: jest.fn(),
    getClient: () => client as unknown as Client,
    logger,
    isPageTransportError,
    reportIfPageTransportError: (error: unknown, context: string) => {
      if (isPageTransportError(error)) reported.push(context);
    },
    navigationCount,
  } as unknown as WwebjsEngineHost;
  return { contacts: new WwebjsContacts(host), reported };
}

describe('WwebjsContacts.getProfilePicture', () => {
  const g = globalThis as unknown as { window?: unknown };
  afterEach(() => {
    // Here and not in the test: a lookup that never gives up leaves its test no line to restore them on.
    jest.useRealTimers();
    delete g.window;
  });

  /** Contacts on a page whose picture lookup answers `answer` (an Error is what it throws), as build 2.3000.1060655018 does. */
  const contactsWith = (answer: unknown) => {
    const requestProfilePicFromServer = jest.fn(() =>
      answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer),
    );
    g.window = {
      require: () => ({ requestProfilePicFromServer }),
      WWebJS: { getChat: (id: string) => Promise.resolve({ id }) },
    };
    const evaluate = jest.fn((fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
      Promise.resolve().then(() => fn(...args)),
    );
    return makeContacts({ pupPage: { evaluate } });
  };
  // Not a phone id, so that nothing is looked up again by the LID.
  const ID = '159442138038327@lid';
  const statusError = (status: number) =>
    Object.assign(new Error(`status ${status}`), { name: 'ServerStatusCodeError', status });

  it.each([
    [
      'the status of a picture that is absent or hidden',
      { id: ID, tag: '', timestamp: 1, eurlStale: false, stale: false },
    ],
    ['the same status without its time', { id: ID, tag: '', eurlStale: false, stale: false }],
    ['a channel without one', { id: ID }],
    ['a channel whose picture has no address', { id: ID, stale: false, eurlStale: false, timestamp: 1 }],
    ['nothing', undefined],
    ['a thrown 404, on an older build', statusError(404)],
    ['a thrown 401, on an older build', statusError(401)],
  ])('reports no avatar for %s', async (_label, answer) => {
    await expect(contactsWith(answer).contacts.getProfilePicture(ID)).resolves.toBeNull();
  });

  it('returns the url when there is one', async () => {
    const answer = {
      id: ID,
      eurl: 'https://example.com/a.jpg',
      tag: '1',
      timestamp: 1,
      eurlStale: false,
      stale: false,
    };
    await expect(contactsWith(answer).contacts.getProfilePicture(ID)).resolves.toBe('https://example.com/a.jpg');
  });

  it.each([
    ['a rate limit', { id: ID, stale: true }],
    ['a server error', { id: ID, eurlStale: false }],
    ['a thrown 429, on an older build', statusError(429)],
    ['a thrown 500, on an older build', statusError(500)],
  ])('surfaces %s as a failure instead of reporting "no avatar"', async (_label, answer) => {
    await expect(contactsWith(answer).contacts.getProfilePicture(ID)).rejects.toBeInstanceOf(EngineTransportError);
  });

  // WhatsApp answers some ids not at all: an id no account has, and its own account. The page call then ran until
  // Puppeteer failed it, 180 seconds by default, with the request held open for as long.
  it.each([
    ['the picture request', { getChat: () => Promise.resolve({}), request: () => new Promise(() => undefined) }],
    ['the chat lookup before it', { getChat: () => new Promise(() => undefined), request: () => Promise.resolve() }],
  ])('gives up a lookup when %s gets no answer, as a failure and not as "no avatar"', async (_label, page) => {
    jest.useFakeTimers();
    g.window = { require: () => ({ requestProfilePicFromServer: page.request }), WWebJS: { getChat: page.getChat } };
    const evaluate = (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => fn(...args);
    const settled = jest.fn();
    const lookup = makeContacts({ pupPage: { evaluate } }).contacts.getProfilePicture(ID);
    lookup.then(settled, settled);
    await jest.advanceTimersByTimeAsync(PICTURE_LOOKUP_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await expect(lookup).rejects.toBeInstanceOf(EngineTransportError);
  });

  // The defect: a page-side exception carries no transport signature, so it used to fall through to
  // `return null` and reach the caller as "this contact has no avatar" with a 200.
  it('surfaces a page-side exception as a failure instead of reporting "no avatar"', async () => {
    await expect(contactsWith(new Error('t: t')).contacts.getProfilePicture(ID)).rejects.toBeInstanceOf(
      EngineTransportError,
    );
  });

  it('still surfaces a dead page, and still reports it as a death signal', async () => {
    const { contacts, reported } = contactsWith(new Error('Protocol error: Target closed'));
    await expect(contacts.getProfilePicture(ID)).rejects.toBeInstanceOf(EngineTransportError);
    expect(reported).toContain('getProfilePicture');
  });

  it('names the contact in the failure, so an operator can tell which lookup died', async () => {
    await expect(contactsWith(new Error('t: t')).contacts.getProfilePicture(ID)).rejects.toThrow(/159442138038327/);
  });

  // The lookup by a phone id can come back empty for a contact whose picture the LID has, which is why it is retried.
  it.each([
    ['WhatsApp rate-limits', { stale: true }, 'reject'],
    ['finds no picture either', { tag: '', timestamp: 1, stale: false, eurlStale: false }, 'null'],
  ])('answers the retry by LID that %s', async (_label, byLid, expected) => {
    const none = { tag: '', timestamp: 1, stale: false, eurlStale: false };
    g.window = {
      require: () => ({
        requestProfilePicFromServer: ({ id }: { id: string }) => Promise.resolve(id === ID ? byLid : none),
        createWid: (id: string) => id,
        getCurrentLid: () => ({ _serialized: ID }),
      }),
      WWebJS: { getChat: (id: string) => Promise.resolve({ id }) },
    };
    const evaluate = jest.fn((fn: (id: string) => unknown, id: string) => Promise.resolve().then(() => fn(id)));
    const lookup = makeContacts({ pupPage: { evaluate } }).contacts.getProfilePicture('628111@c.us');

    if (expected === 'null') await expect(lookup).resolves.toBeNull();
    else await expect(lookup).rejects.toBeInstanceOf(EngineTransportError);
  });

  // No answer says nothing of the picture, whoever gave none: the first "no picture" was by an id that can miss it.
  it.each([
    ['a page that died', 'Protocol error (Runtime.callFunctionOn): Target closed.', ['getProfilePicture']],
    ['a page that stalled', "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting", []],
  ])('answers 503 for a retry by LID on %s', async (_label, failure, reports) => {
    const none = { tag: '', timestamp: 1, stale: false, eurlStale: false };
    g.window = {
      require: () => ({
        requestProfilePicFromServer: ({ id }: { id: string }) =>
          id === ID ? Promise.reject(new Error(failure)) : Promise.resolve(none),
        createWid: (id: string) => id,
        getCurrentLid: () => ({ _serialized: ID }),
      }),
      WWebJS: { getChat: (id: string) => Promise.resolve({ id }) },
    };
    const evaluate = jest.fn((fn: (id: string) => unknown, id: string) => Promise.resolve().then(() => fn(id)));
    const { contacts, reported } = makeContacts({ pupPage: { evaluate } });

    await expect(contacts.getProfilePicture('628111@c.us')).rejects.toThrow(/628111@c\.us/);
    expect(reported).toEqual(reports);
  });

  // A reload under the call is the retryable 409, whichever of the two lookups it lands on.
  it.each([
    ['the lookup', ID],
    ['the retry by LID', '628111@c.us'],
  ])('answers the reload for a lookup WhatsApp did not answer while the page navigated: %s', async (_label, asked) => {
    const none = { tag: '', timestamp: 1, stale: false, eurlStale: false };
    let navigations = 0;
    g.window = {
      require: () => ({
        requestProfilePicFromServer: ({ id }: { id: string }) => {
          if (id !== ID) return Promise.resolve(none);
          navigations += 1;
          return Promise.resolve({ stale: true });
        },
        createWid: (id: string) => id,
        getCurrentLid: () => ({ _serialized: ID }),
      }),
      WWebJS: { getChat: (id: string) => Promise.resolve({ id }) },
    };
    const evaluate = jest.fn((fn: (id: string) => unknown, id: string) => Promise.resolve().then(() => fn(id)));
    const { contacts } = makeContacts({ pupPage: { evaluate } }, () => navigations);

    await expect(contacts.getProfilePicture(asked)).rejects.toBeInstanceOf(EnginePageReloadingError);
  });
});

describe('WwebjsContacts.getContactById', () => {
  // Not-found semantics are preserved: on this path a throw genuinely can mean the contact is absent.
  it('still answers null for a non-transport error, since an unknown contact throws here', async () => {
    const getContactById = jest
      .fn()
      .mockRejectedValue(new TypeError("Cannot read properties of null (reading 'isBusiness')"));
    await expect(makeContacts({ getContactById }).contacts.getContactById('628@c.us')).resolves.toBeNull();
  });

  it('surfaces a dead page rather than reporting the contact as not found', async () => {
    const getContactById = jest.fn().mockRejectedValue(new Error('Session closed'));
    const { contacts, reported } = makeContacts({ getContactById });
    await expect(contacts.getContactById('628@c.us')).rejects.toBeInstanceOf(EngineTransportError);
    expect(reported).toContain('getContactById');
  });
});
