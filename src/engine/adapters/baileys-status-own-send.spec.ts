import { BadRequestException } from '@nestjs/common';
import { provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { BaileysStatus, type BaileysStatusHost } from './baileys-status';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { BAILEYS_QUERY_BUDGET_MS } from './baileys-query-deadline';

/**
 * A status post and a status revoke both go through `sock.sendMessage` directly rather than the
 * messaging delegate's chokepoint, so each has to record its own id. Nothing else in the suite
 * covered either call.
 *
 * What the recording buys differs per call, and neither is "the post shows up as an inbound
 * message": the projector drops a `fromMe` status outright, so a post's echo would be discarded
 * anyway, just after the whole inbound pipeline had run for it. The revoke is the one with a
 * visible consequence. Its echo is a `protocolMessage` REVOKE, which the event handler turns into
 * `onMessageRevoked` whether or not it came from this session, so deleting your own status would
 * raise a `message.revoked` webhook for your own delete. It goes out under an id recorded ahead.
 */
function makeStatus(
  sendMessage: jest.Mock,
  proxyUrl?: string,
): {
  status: BaileysStatus;
  remembered: Array<string | null | undefined>;
  socket: { waitForMessage: jest.Mock };
} {
  // Records the argument verbatim, with no guard of its own: OwnSendRegistry.remember is what
  // ignores a nullish id (see baileys-own-sends.spec.ts), and a guard here would test the stub.
  const remembered: Array<string | null | undefined> = [];
  // One socket for the whole session, as the production host holds one: a post is written to the socket it started on.
  const socket = {
    sendMessage,
    waitForMessage: jest.fn().mockResolvedValue({ tag: 'ack', attrs: { class: 'message' } }),
  };
  const host = {
    sessionProxyUrl: () => proxyUrl,
    ensureReady: () => undefined,
    getSocket: () => socket,
    getSocketOrNull: () => socket,
    toEngineJid: (jid: string) => jid,
    normalizedSelfJid: () => '628999@s.whatsapp.net',
    toUnixSeconds: () => 1700000000,
    rememberOwnSend: (id: string | null | undefined) => remembered.push(id),
    newChangeId: () => Promise.resolve('3EB0CHANGE'),
  } as unknown as BaileysStatusHost;
  return { status: new BaileysStatus(host), remembered, socket };
}

describe('BaileysStatus records the ids of the statuses this session sends', () => {
  it('remembers the id of a posted status', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'STATUS-1' }, messageTimestamp: 1700000000 });
    const { status, remembered } = makeStatus(sendMessage);

    await status.postTextStatus('hello', { recipients: ['628111@s.whatsapp.net'] });

    expect(remembered).toEqual(['STATUS-1']);
  });

  it('sends a status revoke under the id recorded for it', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'STATUS-1' } });
    const { status } = makeStatus(sendMessage);
    await status.postTextStatus('hello', { recipients: ['628111@s.whatsapp.net'] });

    await status.deleteStatus('STATUS-1');

    expect(sendMessage).toHaveBeenLastCalledWith(
      'status@broadcast',
      expect.objectContaining({ delete: expect.anything() as unknown }),
      expect.objectContaining({ messageId: '3EB0CHANGE' }),
    );
  });

  it('survives a send that echoes nothing back, and hands on the nothing it found', async () => {
    // The library can resolve a send with no message object at all. Reading the id off it must not
    // throw, and the registry is what decides that an absent id is not worth remembering.
    const { status, remembered } = makeStatus(jest.fn().mockResolvedValue(undefined));

    await expect(status.postTextStatus('hello', { recipients: ['628111@s.whatsapp.net'] })).resolves.not.toThrow();

    expect(remembered).toEqual([undefined]);
  });
});

describe('BaileysStatus keeps a posted status for the viewers who ask for it again', () => {
  it('with whom it went to, until it is deleted or expires', async () => {
    const message = { conversation: 'hello' };
    const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'STATUS-1' }, message });
    const { status } = makeStatus(sendMessage);
    await status.postTextStatus('hello', { recipients: ['628111@s.whatsapp.net'] });
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now');
    try {
      expect(status.posted('STATUS-1')).toMatchObject({ jids: ['628111@s.whatsapp.net'], message });
      clock.mockReturnValue(now + 25 * 3_600_000);
      expect(status.posted('STATUS-1')).toBeUndefined();
    } finally {
      clock.mockRestore();
    }

    await status.deleteStatus('STATUS-1');
    expect(status.posted('STATUS-1')?.message).toBeUndefined();
  });

  it('and drops an expired one with the next post', async () => {
    const sendMessage = jest
      .fn()
      .mockResolvedValueOnce({ key: { id: 'STATUS-1' } })
      .mockResolvedValue({ key: { id: 'STATUS-2' } });
    const { status } = makeStatus(sendMessage);
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await status.postTextStatus('hello', { recipients: ['628111@s.whatsapp.net'] });
      clock.mockReturnValue(now + 25 * 3_600_000);
      await status.postTextStatus('hello', { recipients: ['628111@s.whatsapp.net'] });
      clock.mockReturnValue(now); // by this clock neither has expired
      expect([status.posted('STATUS-1'), status.posted('STATUS-2')]).toEqual([undefined, expect.anything()]);
    } finally {
      clock.mockRestore();
    }
  });

  it('and after a deletion WhatsApp turned down, or did not answer', async () => {
    const message = { conversation: 'hello' };
    const { status, socket } = makeStatus(jest.fn().mockResolvedValue({ key: { id: 'STATUS-1' }, message }));
    await status.postTextStatus('hello', { recipients: ['628111@s.whatsapp.net'] });

    socket.waitForMessage.mockResolvedValueOnce({ tag: 'ack', attrs: { class: 'message', error: '401' } });
    await expect(status.deleteStatus('STATUS-1')).rejects.toBeInstanceOf(EngineRefusedError);
    expect(status.posted('STATUS-1')?.message).toEqual(message);

    socket.waitForMessage.mockRejectedValueOnce(new Error('no answer'));
    await expect(status.deleteStatus('STATUS-1')).rejects.toBeInstanceOf(EngineTransportError);
    expect(status.posted('STATUS-1')?.message).toEqual(message);
  });

  // A viewer who cannot read the deletion keeps the status on their phone until it expires.
  it('and its deletion, which is no status to delete', async () => {
    const deletion = { protocolMessage: { type: 0, key: { id: 'STATUS-1' } } };
    const sendMessage = jest
      .fn()
      .mockResolvedValueOnce({ key: { id: 'STATUS-1' }, message: { conversation: 'hello' } })
      .mockResolvedValue({ key: { id: '3EB0CHANGE' }, message: deletion });
    const { status } = makeStatus(sendMessage);
    await status.postTextStatus('hello', { recipients: ['628111@s.whatsapp.net'] });

    await status.deleteStatus('STATUS-1');

    expect(status.posted('3EB0CHANGE')).toMatchObject({ jids: ['628111@s.whatsapp.net'], message: deletion });
    await expect(status.deleteStatus('3EB0CHANGE')).rejects.toBeInstanceOf(EngineRefusedError);
    await status.deleteStatus('STATUS-1'); // once more, for a viewer it did not reach
    expect(sendMessage).toHaveBeenCalledTimes(3);
  });
});

describe('BaileysStatus addresses a status revoke to the status recipients', () => {
  // Baileys sends a status stanza to exactly its statusJidList, the revoke included: without one the
  // revoke reaches nobody, the send still resolves, and the status stays up for every viewer.
  it('sends the revoke to the recipients the status was posted to', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'STATUS-1' } });
    const { status } = makeStatus(sendMessage);
    await status.postTextStatus('hello', { recipients: ['628111@s.whatsapp.net', '628222@s.whatsapp.net'] });

    await status.deleteStatus('STATUS-1');

    expect(sendMessage).toHaveBeenLastCalledWith(
      'status@broadcast',
      { delete: { remoteJid: 'status@broadcast', fromMe: true, id: 'STATUS-1', participant: '628999@s.whatsapp.net' } },
      {
        statusJidList: ['628111@s.whatsapp.net', '628222@s.whatsapp.net'],
        messageId: '3EB0CHANGE',
        upload: expect.any(Function) as unknown,
      },
    );
  });

  it('refuses a status whose recipients it does not know rather than revoke it for nobody', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'STATUS-1' } });
    const { status } = makeStatus(sendMessage);
    await status.postTextStatus('hello', { recipients: ['628111@s.whatsapp.net'] });
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now');
    try {
      await expect(status.deleteStatus('POSTED-ELSEWHERE')).rejects.toBeInstanceOf(EngineRefusedError);
      clock.mockReturnValue(now + 25 * 3_600_000); // the posted one has expired by now
      await expect(status.deleteStatus('STATUS-1')).rejects.toBeInstanceOf(EngineRefusedError);
    } finally {
      clock.mockRestore();
    }
    expect(sendMessage).toHaveBeenCalledTimes(1); // the post alone
  });
});

describe('BaileysStatus media upload deadline', () => {
  const image = {
    data: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
    mimetype: 'image/png',
  };

  // Baileys sets none, and a session proxy's agent has no idle timeout to end a stalled upload.
  it('bounds the upload of a status posted through a session proxy', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'STATUS-1' } });
    const { status } = makeStatus(sendMessage, 'http://proxy.example:8080');

    await status.postImageStatus(image, { recipients: ['628111@s.whatsapp.net'] });

    expect(sendMessage).toHaveBeenCalledWith(
      'status@broadcast',
      expect.anything(),
      expect.objectContaining({ mediaUploadTimeoutMs: BAILEYS_QUERY_BUDGET_MS }),
    );
  });

  // Node's global agent already ends a stalled upload after 5 s idle; a request timeout would replace it.
  it('leaves a direct session to the idle timeout of the agent it uploads through', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'STATUS-1' } });
    const { status } = makeStatus(sendMessage);

    await status.postImageStatus(image, { recipients: ['628111@s.whatsapp.net'] });

    expect(sendMessage).toHaveBeenCalledWith(
      'status@broadcast',
      expect.anything(),
      expect.not.objectContaining({ mediaUploadTimeoutMs: expect.anything() as unknown }),
    );
  });
});

describe('BaileysStatus posts to a group', () => {
  const GROUP = '120363000000000000@g.us';

  it('as a group status, and takes it down from there', async () => {
    const message = { groupStatusMessageV2: {} };
    const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'STATUS-1' }, message });
    const { status, remembered } = makeStatus(sendMessage);

    await expect(status.postTextStatus('hello', { groupId: GROUP })).resolves.toMatchObject({ statusId: 'STATUS-1' });

    const [to, , options] = sendMessage.mock.calls[0] as [string, unknown, Record<string, unknown>];
    expect(to).toBe(GROUP);
    expect(options).toMatchObject({ groupStatus: true });
    expect(options).not.toHaveProperty('statusJidList');
    expect(options).not.toHaveProperty('group');
    expect(options).toMatchObject({ messageId: '3EB0CHANGE' });
    expect(remembered).toEqual(['STATUS-1']);
    expect(status.posted('STATUS-1')).toMatchObject({ jids: [], group: GROUP, message });

    await status.deleteStatus('STATUS-1');

    expect(sendMessage).toHaveBeenLastCalledWith(
      GROUP,
      { delete: { remoteJid: GROUP, fromMe: true, id: 'STATUS-1', participant: '628999@s.whatsapp.net' } },
      expect.objectContaining({ groupStatus: true, messageId: '3EB0CHANGE' }),
    );
  });

  it('and says so when WhatsApp refuses it, which it does after the send resolved', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ key: { id: '3EB0CHANGE' }, message: {} });
    const { status, socket } = makeStatus(sendMessage);
    socket.waitForMessage.mockResolvedValue({ tag: 'ack', attrs: { class: 'message', error: '479' } });

    const error: unknown = await status.postTextStatus('hello', { groupId: GROUP }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineRefusedError);
    expect(provesNothingSent(error)).toBe(true);
    expect(status.posted('3EB0CHANGE')).toBeUndefined();
  });

  it('forgets a group status WhatsApp rate-limited, and keeps one WhatsApp never answered', async () => {
    const sendMessage = jest
      .fn()
      .mockResolvedValue({ key: { id: '3EB0CHANGE' }, message: { groupStatusMessageV2: {} } });
    const { status, socket } = makeStatus(sendMessage);

    socket.waitForMessage.mockResolvedValueOnce({ tag: 'ack', attrs: { class: 'message', error: '429' } });
    const throttled: unknown = await status.postTextStatus('hello', { groupId: GROUP }).catch((e: unknown) => e);
    expect(throttled).toBeInstanceOf(EngineThrottledError);
    expect(provesNothingSent(throttled)).toBe(true);
    expect(status.posted('3EB0CHANGE')).toBeUndefined();

    socket.waitForMessage.mockRejectedValueOnce(new Error('no answer'));
    const unanswered: unknown = await status.postTextStatus('hello', { groupId: GROUP }).catch((e: unknown) => e);
    expect(unanswered).toBeInstanceOf(EngineTransportError);
    expect(provesNothingSent(unanswered)).toBe(false);
    expect(status.posted('3EB0CHANGE')).toMatchObject({ group: GROUP });
  });

  it.each([
    ['with recipients as well', { groupId: GROUP, recipients: ['628111@c.us'] }],
    ['named by the id of a person', { groupId: '628111@c.us' }],
    ['named by nothing', { groupId: '' }],
  ])('but not %s: nothing is sent', async (_label, options) => {
    const sendMessage = jest.fn();
    const { status } = makeStatus(sendMessage);

    const error: unknown = await status.postTextStatus('hello', options).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(provesNothingSent(error)).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
