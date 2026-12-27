import { Boom } from '@hapi/boom';
import type { GroupMetadata, WASocket } from '@whiskeysockets/baileys';
import { EngineNotSentError, markOutcomeUnknown } from '../../common/errors/engine-not-sent.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import type { createLogger } from '../../common/services/logger.service';
import { toNeutralJid } from '../identity/wa-id';
import { GroupMetadataCache } from './baileys-group-metadata-cache';
import { BaileysResendGuard } from './baileys-resend-guard';

const GROUP = '120363000000000001@g.us';
const STATUS = 'status@broadcast';
const ANN = '11111111111111@lid';
const ANN_PHONE = '6281111111111@s.whatsapp.net';
const EVE = '33333333333333:7@lid';

/** What the group query answers, or the error it ends in. */
let roster: Partial<GroupMetadata> | Error;
let query: jest.Mock;
let warn: jest.Mock;
let lidOf: jest.Mock;
let sock: WASocket;
let cache: GroupMetadataCache;
let host: ConstructorParameters<typeof BaileysResendGuard>[0];
let guard: BaileysResendGuard;

/** Whether a request for one message is granted. */
const allows = async (chat: string, id: string, requester: string): Promise<boolean> =>
  (await guard.allowed(sock, chat, [id], requester)).length > 0;

const listing = (...ids: Array<Partial<GroupMetadata['participants'][number]>>): Partial<GroupMetadata> => ({
  participants: ids as GroupMetadata['participants'],
});

beforeEach(() => {
  roster = listing({ id: ANN });
  query = jest.fn((id: string) =>
    roster instanceof Error ? Promise.reject(roster) : Promise.resolve({ id, ...roster }),
  );
  warn = jest.fn();
  lidOf = jest.fn((pn: string) => Promise.resolve(pn.startsWith('6281111111111') ? ANN : null));
  sock = {
    user: { id: '6280000000000:3@s.whatsapp.net' },
    groupMetadata: query,
    signalRepository: {
      lidMapping: {
        getPNForLID: (lid: string) =>
          Promise.resolve({ '9': '6280000000000@s.whatsapp.net', '1': ANN_PHONE }[lid[0]] ?? null),
        getLIDForPN: lidOf,
      },
    },
  } as unknown as WASocket;
  cache = new GroupMetadataCache(60_000);
  host = {
    logger: { warn } as unknown as ReturnType<typeof createLogger>,
    toNeutralJid: jid => toNeutralJid(jid),
    postedStatus: id => (id === 'POSTED' ? { jids: [ANN_PHONE] } : undefined),
    isWithdrawn: id => Promise.resolve(id === 'WITHDRAWN'),
  };
  guard = new BaileysResendGuard(host, cache, 0);
});
afterEach(() => cache.clear());

describe('who may have a message again', () => {
  it('whoever it went to, by either id, without reading the group', async () => {
    guard.record(GROUP, 'M1', [ANN]);

    expect(await allows(GROUP, 'M1', '11111111111111:5@lid')).toBe(true);
    expect(await allows(GROUP, 'M1', '11111111111111:99@hosted.lid')).toBe(true);
    expect(await allows(GROUP, 'M1', ANN_PHONE)).toBe(true);
    // Only what the library has stored: a request must not make it ask WhatsApp about a number.
    expect(lidOf).toHaveBeenCalledWith(ANN_PHONE, { useUSync: false });
    expect(query).not.toHaveBeenCalled();
  });

  it('the account itself, by its number, its privacy id, or a privacy id its credentials do not name', async () => {
    expect(await allows(GROUP, 'M1', '6280000000000:9@s.whatsapp.net')).toBe(true);
    expect(await allows(STATUS, 'M1', '99999999999999:9@lid')).toBe(true);

    sock.user!.lid = '88888888888888:3@lid';
    expect(await allows(STATUS, 'M1', '88888888888888:9@lid')).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it('a contact in a one-to-one chat, which names its own chat', async () => {
    expect(await allows(EVE, 'M1', EVE)).toBe(true);
  });

  it('for a status, nobody it did not go to, one of an unknown id included', async () => {
    guard.record(GROUP, 'S1', [EVE]);
    guard.record(STATUS, 'S1', [ANN_PHONE]);

    expect(await allows(GROUP, 'S1', EVE)).toBe(true);
    expect(await allows(STATUS, 'S1', ANN_PHONE)).toBe(true);
    expect(await allows(STATUS, 'S1', EVE)).toBe(false);
    expect(await allows(STATUS, 'S2', ANN_PHONE)).toBe(false);
    // One posted more than 256 sends ago, whose viewers the session still knows.
    expect(await allows(STATUS, 'POSTED', ANN)).toBe(true);
    expect(await allows(STATUS, 'POSTED', EVE)).toBe(false);
    roster = listing({ id: '22222222222222@lid' });
    expect(await allows(GROUP, 'POSTED', ANN)).toBe(false);
    query.mockClear();
    // A message the phone sent to a list, which this device holds a copy of.
    expect(await allows('1700000000@broadcast', 'L1', EVE)).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });
});

it('nobody may have what was deleted since, whatever the chat', async () => {
  for (const chat of [GROUP, STATUS, ANN]) {
    guard.record(chat, 'WITHDRAWN', [ANN]);
    expect(await allows(chat, 'WITHDRAWN', ANN)).toBe(false);
  }
  expect(warn).not.toHaveBeenCalled();
});

describe('a request from somebody a group message was not sent by', () => {
  it('is checked against the list at hand first, then against a fresh one', async () => {
    await cache.read(GROUP, () => Promise.resolve({ id: GROUP, ...listing({ id: ANN }) } as GroupMetadata));

    expect(await allows(GROUP, 'M1', ANN)).toBe(true);
    expect(query).not.toHaveBeenCalled();

    roster = listing({ id: ANN }, { id: '33333333333333@lid' });
    expect(await allows(GROUP, 'M1', EVE)).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('has the group read once for all that is asked for, until the group changes', async () => {
    guard.record(GROUP, 'M2', [EVE]);
    expect(await guard.allowed(sock, GROUP, ['M1', 'M2', 'WITHDRAWN', 'M3'], EVE)).toEqual(['M2']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ msgIds: ['M1', 'M3'] }));
    expect(await allows(GROUP, 'M4', EVE)).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);

    // What the notice of somebody who joins does.
    cache.invalidate(GROUP);
    roster = listing({ id: ANN }, { id: '33333333333333@lid' });
    expect(await allows(GROUP, 'M1', EVE)).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('finds a member under any of the ids the group lists them by', async () => {
    roster = listing({ id: '44444444444444@lid', phoneNumber: '6284444444444@s.whatsapp.net' });
    expect(await allows(GROUP, 'M1', '6284444444444:2@s.whatsapp.net')).toBe(true);

    cache.clear();
    roster = listing({ id: '6285555555555@s.whatsapp.net', lid: '55555555555555@lid' });
    expect(await allows(GROUP, 'M1', '55555555555555:2@lid')).toBe(true);
  });

  it('is refused when neither names them, and says so', async () => {
    expect(await allows(GROUP, 'M1', EVE)).toBe(false);
    expect(warn).toHaveBeenCalledWith('Refusing to send a message again to somebody it did not go to', {
      chatId: GROUP,
      msgIds: ['M1'],
      requester: EVE,
    });
  });

  it('makes one query with the cache off, whatever the number of ids', async () => {
    cache = new GroupMetadataCache(0);
    guard = new BaileysResendGuard({ ...host, isWithdrawn: undefined }, cache, 0);
    expect(await guard.allowed(sock, GROUP, ['M1', 'M2', 'M3'], EVE)).toEqual([]);
    expect(await guard.allowed(sock, GROUP, ['M1', 'M2', 'M3'], ANN)).toEqual(['M1', 'M2', 'M3']);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it.each([
    [true, 'fewer members than it counts', { ...listing({ id: ANN }), size: 2 }],
    [true, 'the admins of a community alone', { ...listing({ id: ANN, admin: 'admin' }), isCommunityAnnounce: true }],
    [true, 'the admins in the group of the community', { ...listing({ id: ANN, admin: 'admin' }), isCommunity: true }],
    [false, 'the members of a community too', { ...listing({ id: ANN }), isCommunityAnnounce: true, size: 1 }],
    [false, 'a group of admins', { ...listing({ id: ANN, admin: 'admin' }), size: 1 }],
  ])('is allowed (%p) where WhatsApp names %s', async (allowed, _names, group) => {
    roster = group;
    expect(await allows(GROUP, 'M1', EVE)).toBe(allowed);
  });

  it('is refused when the group cannot be read twice, and the next request reads it again', async () => {
    roster = new Error('not answered');
    expect(await guard.allowed(sock, GROUP, ['M1', 'M2'], ANN)).toEqual([]);
    expect(query).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Could not read the group to check who asks for a message again; refusing',
      expect.objectContaining({ msgIds: ['M1', 'M2'], error: 'not answered' }),
    );

    query.mockRejectedValueOnce(new Error('not answered'));
    roster = listing({ id: ANN });
    expect(await allows(GROUP, 'M1', ANN)).toBe(true);
    expect(query).toHaveBeenCalledTimes(4);
  });
});

it('knows what the account sent to a group', () => {
  guard.record(GROUP, 'M1', [ANN]);
  expect([guard.wasSent(GROUP, 'M1'), guard.wasSent(STATUS, 'M1'), guard.wasSent(GROUP, 'M2')]).toEqual([
    true,
    false,
    false,
  ]);
});

describe('a deletion for everyone', () => {
  const settled = () => new Promise(resolve => setImmediate(resolve));
  const refusal = () => new EngineRefusedError('WhatsApp refused the message change (code 401)');
  /** A deletion of this message that is out, and what ends it. */
  const deletionOf = (id: string) => {
    let accept!: () => void;
    let fail!: (error: unknown) => void;
    guard.withdraw(id, new Promise<void>((resolve, reject) => ([accept, fail] = [resolve, reject])));
    return { accept, fail };
  };

  beforeEach(() => {
    host.isWithdrawn = id => guard.isWithdrawn(id);
    guard.record(GROUP, 'M1', [ANN]);
  });

  it('has whoever asks wait for its answer, and get the message only once every one was turned down', async () => {
    const [first, second] = [deletionOf('M1'), deletionOf('M1')];
    let given: boolean | undefined;
    const request = allows(GROUP, 'M1', ANN).then(allowed => (given = allowed));

    first.fail(refusal());
    await settled();
    expect(given).toBeUndefined();
    second.fail(refusal());
    await request;
    expect(given).toBe(true);
  });

  it('withdraws its message once WhatsApp accepted one, whatever became of another', async () => {
    const [first, second] = [deletionOf('M1'), deletionOf('M1')];
    first.accept();
    second.fail(refusal());
    expect(await allows(GROUP, 'M1', ANN)).toBe(false);
  });

  it('counts when it goes out while the group is read', async () => {
    let answer!: (metadata: unknown) => void;
    query.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)));
    const request = allows(GROUP, 'M2', ANN);
    await settled();

    guard.withdraw('M2', Promise.resolve());
    answer({ id: GROUP, ...listing({ id: ANN }) });
    expect(await request).toBe(false);
  });

  it.each<[boolean, string, Error]>([
    [true, 'no answer came', markOutcomeUnknown(new EngineTransportError('not confirmed'))],
    [true, 'its write timed out', new Boom('Timed Out', { statusCode: 408, data: { stack: 'at sendRawMessage' } })],
    [true, 'the connection failed its write', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })],
    [false, 'it was not sent', new EngineNotSentError('The WhatsApp connection closed before the message was sent')],
    [false, 'a lookup before it was refused', new Boom('item-not-found', { statusCode: 404, data: 404 })],
    [false, 'a lookup before it got no answer', new Boom('Timed Out', { statusCode: 408, data: { msgId: 'Q1' } })],
  ])('stands (%p) when %s', async (stands, _when, error) => {
    guard.withdraw('M1', Promise.reject(error));
    expect(await guard.isWithdrawn('M1')).toBe(stands);
  });

  it('is forgotten after a thousand others, counted from the last one of its message', async () => {
    for (let i = 0; i < 1000; i++) guard.withdraw(`M${i}`, Promise.resolve());
    expect(await guard.isWithdrawn('M0')).toBe(true);

    guard.withdraw('M0', Promise.resolve());
    guard.withdraw('M1000', Promise.resolve());
    expect([await guard.isWithdrawn('M0'), await guard.isWithdrawn('M1')]).toEqual([true, false]);
  });
});

it('remembers as many sends as the library keeps messages, per chat', async () => {
  guard.record(STATUS, 'S0', [ANN]);
  guard.record(GROUP, 'S0', []);
  for (let i = 1; i < 255; i++) guard.record(STATUS, `S${i}`, [ANN]);
  expect(await allows(STATUS, 'S0', ANN)).toBe(true);

  guard.record(STATUS, 'S255', [ANN]);
  expect(await allows(STATUS, 'S0', ANN)).toBe(false);
  expect(await allows(STATUS, 'S1', ANN)).toBe(true);
});
