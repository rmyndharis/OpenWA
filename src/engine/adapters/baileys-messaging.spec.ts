import { crc32 } from 'zlib';
import { Boom } from '@hapi/boom';
import { BadRequestException } from '@nestjs/common';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { BaileysMessaging, IMAGE_MAX_INPUT_PIXELS, type BaileysMessagingHost } from './baileys-messaging';
import * as loadRemoteMedia from '../../common/media/load-remote-media';
import { SsrfBlockedError } from '../../common/security/ssrf-guard';
import { BaileysLifecycle, type BaileysLifecycleHost } from './baileys-lifecycle';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { RecipientUnreachableError } from '../../common/errors/recipient-unreachable.error';
import { EngineNotSentError, provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { countsTowardSendBreaker, sentNothing } from '../../modules/message/send-pacing.service';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function pngWithDeclaredDimensions(width: number, height: number): Buffer {
  const buf = Buffer.from(PNG_BYTES);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf.writeUInt32BE(crc32(buf.subarray(12, 29)) >>> 0, 29);
  return buf;
}

type FakeSock = {
  onWhatsApp: jest.Mock;
  sendMessage: jest.Mock;
  waitForMessage: jest.Mock;
  waUploadToServer: jest.Mock;
  end: jest.Mock;
};

function makeFakeSock(): FakeSock {
  let seq = 1;
  return {
    onWhatsApp: jest.fn((jid: string) =>
      Promise.resolve([{ jid: jid.includes('@') ? jid : `${jid}@s.whatsapp.net`, exists: true }]),
    ),
    sendMessage: jest.fn(() => Promise.resolve({ key: { id: `MSG-${seq++}` }, messageTimestamp: 1_700_000_000 })),
    // WhatsApp accepts every change unless a test answers otherwise.
    waitForMessage: jest.fn().mockResolvedValue({ tag: 'ack', attrs: { class: 'message' } }),
    waUploadToServer: jest.fn(),
    end: jest.fn(),
  };
}

function makeHost(getSock: () => FakeSock | null): BaileysMessagingHost {
  return {
    sessionProxyUrl: () => undefined,
    ensureReady: () => undefined,
    getSocket: () => getSock() as unknown as WASocket,
    getSocketOrNull: () => getSock() as unknown as WASocket | null,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never,
    toNeutralJid: (jid: string) => jid.replace(/@s\.whatsapp\.net$/, '@c.us'),
    toEngineJid: (jid: string) => jid.replace(/@c\.us$/, '@s.whatsapp.net'),
    normalizedSelfJid: () => '628000000000@s.whatsapp.net',
    getEphemeralExpiration: () => undefined,
    toUnixSeconds: ts => (typeof ts === 'number' ? ts : 0),
    loadLib: () => Promise.resolve({ proto: { Message: { fromObject: (content: unknown) => content } } } as never),
    putStoredMessage: () => undefined,
    recordMessage: () => undefined,
    recordMessageEdit: () => undefined,
    rememberOwnSend: () => undefined,
    newChangeId: () => Promise.resolve('3EB0CHANGE'),
    announceOwnChange: () => undefined,
    getStoredMessage: () => undefined,
    updateStoredMessage: () => undefined,
    wasDeletedForEveryone: () => false,
    markDeletedForEveryone: () => undefined,
    pendingEditOf: () => undefined,
    recordLidMapping: () => undefined,
    getOnMessageCreate: () => undefined,
    mapMessage: jest.fn(),
    downloadFile: jest.fn(),
  };
}

// WhatsApp can answer a number typed without its country code under the linked account's (#2208), and whether it does
// for a national number that keeps its leading 0 is WhatsApp's to say, so Baileys asks rather than refusing it.
describe('BaileysMessaging and a number with a leading 0', () => {
  it('asks WhatsApp about it and sends to the number WhatsApp answers', async () => {
    const sock = makeFakeSock();
    sock.onWhatsApp.mockResolvedValueOnce([{ jid: '2250712345678@s.whatsapp.net', exists: true }]);
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await messaging.sendTextMessage('0712345678@c.us', 'hi');

    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);
    const [sentTo] = sock.sendMessage.mock.calls[0] as [string];
    expect(sentTo).toBe('2250712345678@s.whatsapp.net');
  });

  // WhatsApp leaves the LID query for such digits unanswered, which held the send for the whole query budget.
  it('asks no LID for it first, so a number WhatsApp does not hold is refused at once', async () => {
    const getLIDForPN = jest.fn(() => new Promise<never>(() => undefined));
    const sock = Object.assign(makeFakeSock(), { signalRepository: { lidMapping: { getLIDForPN } } });
    sock.onWhatsApp.mockResolvedValueOnce([]);
    const messaging = new BaileysMessaging(
      makeHost(() => sock),
      50,
    );

    await expect(messaging.sendTextMessage('0812345678@c.us', 'hi')).rejects.toBeInstanceOf(RecipientUnreachableError);
    expect(getLIDForPN).not.toHaveBeenCalled();
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });

  // No phone number starts with 10, but a Korean mobile, or an Egyptian one on 010, written without its trunk 0 does:
  // WhatsApp still gets the recipient check, which can answer such a number under the linked account's country code.
  it('asks no LID for digits starting with 10 either, and still asks WhatsApp whether it holds them', async () => {
    const getLIDForPN = jest.fn(() => new Promise<never>(() => undefined));
    const sock = Object.assign(makeFakeSock(), { signalRepository: { lidMapping: { getLIDForPN } } });
    sock.onWhatsApp.mockResolvedValueOnce([]);
    const messaging = new BaileysMessaging(
      makeHost(() => sock),
      50,
    );

    await expect(messaging.sendTextMessage('1012345678@c.us', 'hi')).rejects.toBeInstanceOf(RecipientUnreachableError);
    expect(getLIDForPN).not.toHaveBeenCalled();
    expect(sock.onWhatsApp).toHaveBeenCalled();
  });
});

// The digits of the whole user part of `<n>.1@c.us` are another number, which some stranger may hold: the send went to
// whoever WhatsApp answered for them.
describe('BaileysMessaging and a phone id naming an agent other than .0', () => {
  it.each(['6281234567890.1@c.us', '6281234567890_1@c.us'])(
    'refuses a send to %s without asking about another number',
    async id => {
      const sock = makeFakeSock();

      const caught: unknown = await new BaileysMessaging(makeHost(() => sock))
        .sendTextMessage(id, 'hi')
        .catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(BadRequestException);
      expect(provesNothingSent(caught)).toBe(true);
      expect(sock.onWhatsApp).not.toHaveBeenCalled();
      expect(sock.sendMessage).not.toHaveBeenCalled();
    },
  );

  // Typing is refused as the send is: the typing a send simulates first must not hold that send's refusal.
  it.each(['6281234567890.1@c.us', '6281234567890_1@c.us', 'abc@c.us'])(
    'refuses typing to %s, and asks no LID for it',
    async id => {
      const getLIDForPN = jest.fn(() => new Promise<never>(() => undefined));
      const sendPresenceUpdate = jest.fn(() => Promise.resolve());
      const sock = Object.assign(makeFakeSock(), {
        sendPresenceUpdate,
        signalRepository: { lidMapping: { getLIDForPN } },
      });

      await expect(
        new BaileysMessaging(
          makeHost(() => sock),
          50,
        ).sendChatState(id, 'typing'),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(getLIDForPN).not.toHaveBeenCalled();
      expect(sendPresenceUpdate).not.toHaveBeenCalled();
    },
  );
});

// A plugin's number check takes any string, and Baileys asks WhatsApp about everything before the `@` of an id it does
// not read as a privacy id as a phone number, which some stranger may hold.
// Baileys reads a group by its exact server, so a group written `@G.US` was addressed as a one-to-one chat.
describe('BaileysMessaging and a group id written in upper case', () => {
  it.each([
    ['120363401234567890@G.US', '120363401234567890@g.us'],
    ['628123456789-1600000000@g.us', '628123456789-1600000000@g.us'],
  ])('addresses %s to WhatsApp as %s', async (chatId, addressed) => {
    const sendPresenceUpdate = jest.fn(() => Promise.resolve());
    const sock = { ...makeFakeSock(), sendPresenceUpdate };
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await messaging.sendChatState(chatId, 'typing');

    expect(sendPresenceUpdate.mock.calls).toEqual([['composing', addressed]]);
  });
});

// A send to a group starts with a query for its members, and WhatsApp left a group query unanswered for an id that
// names no group.
describe('BaileysMessaging and a group id that names no group', () => {
  it.each(['0@g.us', 'abc@g.us', '0123456789@g.us', '628123456789-150000000@g.us'])(
    'refuses a send to %s with a 400 that proves nothing was sent',
    async id => {
      const sock = makeFakeSock();

      const caught: unknown = await new BaileysMessaging(makeHost(() => sock))
        .sendTextMessage(id, 'hi')
        .catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(BadRequestException);
      expect((caught as Error).message).toBe(`${id} is not an id WhatsApp accepts`);
      expect(provesNothingSent(caught)).toBe(true);
      expect(sock.onWhatsApp).not.toHaveBeenCalled();
      expect(sock.sendMessage).not.toHaveBeenCalled();
    },
  );

  it('refuses typing in it and a presence subscription to it', async () => {
    const sendPresenceUpdate = jest.fn(() => Promise.resolve());
    const presenceSubscribe = jest.fn(() => Promise.resolve());
    const sock = { ...makeFakeSock(), sendPresenceUpdate, presenceSubscribe };
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await expect(messaging.sendChatState('0@g.us', 'typing')).rejects.toBeInstanceOf(BadRequestException);
    await expect(messaging.subscribeToPresence('0@g.us')).rejects.toBeInstanceOf(BadRequestException);

    expect(sendPresenceUpdate).not.toHaveBeenCalled();
    expect(presenceSubscribe).not.toHaveBeenCalled();
  });

  it.each(['120363401234567890@g.us', '628123456789-1600000000@g.us'])('still sends to %s', async id => {
    const sock = makeFakeSock();

    await new BaileysMessaging(makeHost(() => sock)).sendTextMessage(id, 'hi');

    const [sentTo] = sock.sendMessage.mock.calls[0] as [string];
    expect(sentTo).toBe(id);
  });
});

// WhatsApp left the LID query unanswered for a number with its country code written with anything but its digits:
// typing took the whole query budget, and a send ended in a 503 after a minute. The recipient check asks about the
// digits alone, and a letter, a digit of another script or a sign that is no separator can make those another number,
// which some stranger may hold, in whatever form the number is written.
describe('BaileysMessaging and a number written with anything but its digits', () => {
  const unanswered = () => jest.fn(() => new Promise<never>(() => undefined));

  it.each([
    '+628123456789@c.us',
    '62-812-3456-789@c.us',
    '(62)8123456789@c.us',
    '62812x3456789@c.us',
    '0812x3456789@c.us',
    '0812*3456789@c.us',
    '0812#3456789@c.us',
    // An Arabic-Indic three, which the digits alone would leave out.
    '0812\u0663456789@c.us',
  ])('refuses a send to %s without asking about its digits', async id => {
    const getLIDForPN = unanswered();
    const sock = Object.assign(makeFakeSock(), { signalRepository: { lidMapping: { getLIDForPN } } });

    const caught: unknown = await new BaileysMessaging(
      makeHost(() => sock),
      50,
    )
      .sendTextMessage(id, 'hi')
      .catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as Error).message).toBe(
      `${id} is not an id WhatsApp accepts: a phone id is the number with its country code in digits, as in 628123456789@c.us`,
    );
    expect(provesNothingSent(caught)).toBe(true);
    expect(getLIDForPN).not.toHaveBeenCalled();
    expect(sock.onWhatsApp).not.toHaveBeenCalled();
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });

  // Digits in national form are WhatsApp's to read, with or without separators, which cannot change them: that send
  // reached the number check before, and still does. A pasted number brings separators of its own.
  it.each([
    ['digits alone', '08123456789@c.us'],
    ['hyphens', '0812-3456-789@c.us'],
    ['a plus and parentheses', '+(0812)3456-789@c.us'],
    ['spaces', '0812 3456 789@c.us'],
    ['a slash', '0812/3456789@c.us'],
    ['non-breaking hyphens', '0812\u20113456\u2011789@c.us'],
    ['the direction marks a contact card is copied with', '\u202a0812 3456 789\u202c@c.us'],
  ])('still asks WhatsApp whether it holds digits in national form written with %s', async (_label, id) => {
    const getLIDForPN = unanswered();
    const sock = Object.assign(makeFakeSock(), { signalRepository: { lidMapping: { getLIDForPN } } });
    sock.onWhatsApp.mockResolvedValueOnce([]);

    await expect(
      new BaileysMessaging(
        makeHost(() => sock),
        50,
      ).sendTextMessage(id, 'hi'),
    ).rejects.toBeInstanceOf(RecipientUnreachableError);

    expect(sock.onWhatsApp.mock.calls).toEqual([['08123456789@s.whatsapp.net']]);
    expect(getLIDForPN).not.toHaveBeenCalled();
  });

  // Typing is refused as the send is: the typing a send simulates first held the send for the whole query budget.
  it.each(['+628123456789@c.us', '62-812-3456-789@c.us', '62812x3456789@c.us', '0812x3456789@c.us'])(
    'refuses typing to %s, and asks no LID for it',
    async id => {
      const getLIDForPN = unanswered();
      const sendPresenceUpdate = jest.fn(() => Promise.resolve());
      const sock = Object.assign(makeFakeSock(), {
        sendPresenceUpdate,
        signalRepository: { lidMapping: { getLIDForPN } },
      });

      await expect(
        new BaileysMessaging(
          makeHost(() => sock),
          50,
        ).sendChatState(id, 'typing'),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(getLIDForPN).not.toHaveBeenCalled();
      expect(sendPresenceUpdate).not.toHaveBeenCalled();
    },
  );

  // A send asks WhatsApp which number such digits are; a chat state addressed to them as written reaches no account.
  it.each(['08123456789@c.us', '0812-3456-789@c.us', '1@c.us'])(
    'shows no typing to %s, without refusing it',
    async id => {
      const getLIDForPN = unanswered();
      const sendPresenceUpdate = jest.fn(() => Promise.resolve());
      const sock = Object.assign(makeFakeSock(), {
        sendPresenceUpdate,
        signalRepository: { lidMapping: { getLIDForPN } },
      });

      await expect(
        new BaileysMessaging(
          makeHost(() => sock),
          50,
        ).sendChatState(id, 'typing'),
      ).resolves.toBeUndefined();

      expect(getLIDForPN).not.toHaveBeenCalled();
      expect(sendPresenceUpdate).not.toHaveBeenCalled();
    },
  );

  // Presence stays best effort for everything else: a failure of the lookup or of the socket is logged, not thrown.
  it('still swallows a lookup WhatsApp never answers, and shows no typing', async () => {
    const getLIDForPN = unanswered();
    const sendPresenceUpdate = jest.fn(() => Promise.resolve());
    const sock = Object.assign(makeFakeSock(), {
      sendPresenceUpdate,
      signalRepository: { lidMapping: { getLIDForPN } },
    });

    await expect(
      new BaileysMessaging(
        makeHost(() => sock),
        50,
      ).sendChatState('628123456789@c.us', 'typing'),
    ).resolves.toBeUndefined();

    expect(getLIDForPN).toHaveBeenCalledTimes(1);
    expect(sendPresenceUpdate).not.toHaveBeenCalled();
  });

  it('still swallows a failure of the chat state itself', async () => {
    const sendPresenceUpdate = jest.fn(() => Promise.reject(new Error('No LID for user')));
    const sock = { ...makeFakeSock(), sendPresenceUpdate };

    await expect(
      new BaileysMessaging(makeHost(() => sock)).sendChatState('628123456789@c.us', 'typing'),
    ).resolves.toBeUndefined();
    expect(sendPresenceUpdate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['628123456789@c.us', '628123456789@s.whatsapp.net'],
    // WhatsApp's own account.
    ['0@c.us', '0@s.whatsapp.net'],
  ])('still shows typing to %s', async (id, addressed) => {
    const sendPresenceUpdate = jest.fn(() => Promise.resolve());
    const sock = { ...makeFakeSock(), sendPresenceUpdate };

    await new BaileysMessaging(makeHost(() => sock)).sendChatState(id, 'typing');

    expect(sendPresenceUpdate.mock.calls).toEqual([['composing', addressed]]);
  });
});

// The library asks WhatsApp for the LID of a phone id before it subscribes, and WhatsApp left that unanswered for each
// of these: the request was held for a minute and then reported a subscription to nobody, or failed after 30 seconds
// for the number written with a `+`.
describe('BaileysMessaging presence subscription to an id that is no phone number', () => {
  it.each(['08123456789@c.us', '+628123456789@c.us', '1012345678@c.us', '00@c.us', '1@c.us'])(
    'refuses %s with 400 before anything is asked',
    async id => {
      const getLIDForPN = jest.fn(() => new Promise<never>(() => undefined));
      const presenceSubscribe = jest.fn(() => Promise.resolve());
      const sock = Object.assign(makeFakeSock(), {
        presenceSubscribe,
        signalRepository: { lidMapping: { getLIDForPN } },
      });

      const caught: unknown = await new BaileysMessaging(makeHost(() => sock))
        .subscribeToPresence(id)
        .catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(BadRequestException);
      expect((caught as Error).message).toContain(`${id} is not an id WhatsApp accepts: a phone id is the number`);
      expect(getLIDForPN).not.toHaveBeenCalled();
      expect(presenceSubscribe).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['628123456789@c.us', '628123456789@s.whatsapp.net'],
    ['123456789012345@lid', '123456789012345@lid'],
    // A privacy id is no phone number, whatever digits it starts with.
    ['101234567890123@lid', '101234567890123@lid'],
    // WhatsApp's own account, which WhatsApp answered at once.
    ['0@c.us', '0@s.whatsapp.net'],
    ['120363401234567890@g.us', '120363401234567890@g.us'],
  ])('still subscribes to %s', async (id, subscribed) => {
    const presenceSubscribe = jest.fn(() => Promise.resolve());
    const sock = { ...makeFakeSock(), presenceSubscribe };

    await new BaileysMessaging(makeHost(() => sock)).subscribeToPresence(id);

    expect(presenceSubscribe.mock.calls).toEqual([[subscribed]]);
  });

  // The `.0` agent suffix is the account itself. What the subscription is addressed to is the session store's to say.
  it('still subscribes to a phone id with the .0 agent suffix', async () => {
    const presenceSubscribe = jest.fn(() => Promise.resolve());
    const sock = { ...makeFakeSock(), presenceSubscribe };

    await new BaileysMessaging(makeHost(() => sock)).subscribeToPresence('628123456789.0@c.us');

    expect(presenceSubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('BaileysMessaging number check of an id that names no phone', () => {
  it.each([
    '120363401234567890@g.us',
    '120363401234567890@newsletter',
    '39900313309999@lid',
    '39900313309999@LID',
    '39900313309999:99@hosted.lid',
    '6281234567890@nohost',
    // An agent other than `.0` is not the account, and the digits of the whole user part are another number.
    '6281234567890.1@c.us',
    '6281234567890.1.0@s.whatsapp.net',
    '6281234567890_1@c.us',
  ])('answers %s as not registered without asking WhatsApp', async id => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await expect(messaging.checkNumberExists(id)).resolves.toBe(false);
    await expect(messaging.getNumberId(id)).resolves.toBeNull();
    expect(sock.onWhatsApp).not.toHaveBeenCalled();
  });

  it.each(['6281234567890@C.US', '6281234567890@s.whatsapp.net', '6281234567890'])(
    'still asks WhatsApp about %s',
    async number => {
      const sock = makeFakeSock();

      await expect(new BaileysMessaging(makeHost(() => sock)).checkNumberExists(number)).resolves.toBe(true);
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);
    },
  );

  // WhatsApp Web reads `<n>.0@c.us` as the account `<n>`, while Baileys put `+<n>.0` in its contact query.
  it('asks WhatsApp about the number of a phone id with the .0 agent suffix', async () => {
    const sock = makeFakeSock();

    await new BaileysMessaging(makeHost(() => sock)).checkNumberExists('6281234567890.0@c.us');

    expect(sock.onWhatsApp.mock.calls).toEqual([['6281234567890@s.whatsapp.net']]);
  });
});

describe('BaileysMessaging onWhatsApp send cache', () => {
  it('queries sock.onWhatsApp once for two sequential 1:1 sends to the same contact across JID dialects', async () => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await messaging.sendTextMessage('628111222333@c.us', 'first');
    await messaging.sendTextMessage('628111222333@s.whatsapp.net', 'second');

    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);
    expect(sock.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent 1:1 sends to the same contact into one sock.onWhatsApp query', async () => {
    const sock = makeFakeSock();
    let resolveLookup!: (value: Array<{ jid: string; exists: boolean }>) => void;
    sock.onWhatsApp.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveLookup = resolve;
        }),
    );
    const messaging = new BaileysMessaging(makeHost(() => sock));

    const first = messaging.sendTextMessage('628111222333@c.us', 'one');
    const second = messaging.sendTextMessage('628111222333@c.us', 'two');

    // Flush toDeliverableJid microtasks before resolving the shared lookup.
    await new Promise(resolve => setImmediate(resolve));
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

    resolveLookup([{ jid: '628111222333@s.whatsapp.net', exists: true }]);
    await Promise.all([first, second]);

    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);
    expect(sock.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('re-queries sock.onWhatsApp after the 15-minute positive TTL expires', async () => {
    jest.useFakeTimers();
    try {
      const sock = makeFakeSock();
      const messaging = new BaileysMessaging(makeHost(() => sock));

      await messaging.sendTextMessage('628111222333@c.us', 'before expiry');
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(15 * 60_000 - 1);
      await messaging.sendTextMessage('628111222333@c.us', 'still cached');
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(1);
      await messaging.sendTextMessage('628111222333@c.us', 'after expiry');
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('evicts and re-queries when the wall clock steps backward past storedAt', async () => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(2_000_000_000);
      await messaging.sendTextMessage('628111222333@c.us', 'before clock step');
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

      // Wall clock jumps backward by 1 minute (e.g. NTP adjustment).
      nowSpy.mockReturnValue(2_000_000_000 - 60_000);
      await messaging.sendTextMessage('628111222333@c.us', 'after clock step');
      expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not cache transport or timeout errors from onWhatsApp', async () => {
    const sock = makeFakeSock();
    sock.onWhatsApp
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce([{ jid: '628111222333@s.whatsapp.net', exists: true }]);
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await expect(messaging.sendTextMessage('628111222333@c.us', 'try 1')).rejects.toBeInstanceOf(EngineNotSentError);
    await expect(messaging.sendTextMessage('628111222333@c.us', 'try 2')).rejects.toBeInstanceOf(EngineNotSentError);
    await messaging.sendTextMessage('628111222333@c.us', 'try 3');

    expect(sock.onWhatsApp).toHaveBeenCalledTimes(3);
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('throws RecipientUnreachableError when exists is false and does not cache the negative result', async () => {
    const sock = makeFakeSock();
    sock.onWhatsApp
      .mockResolvedValueOnce([{ jid: '628999000111@s.whatsapp.net', exists: false }])
      .mockResolvedValueOnce([{ jid: '628999000111@s.whatsapp.net', exists: true }]);
    const messaging = new BaileysMessaging(makeHost(() => sock));

    let caught: unknown;
    try {
      await messaging.sendTextMessage('628999000111@c.us', 'first');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RecipientUnreachableError);
    expect(provesNothingSent(caught)).toBe(true);
    expect(sock.sendMessage).not.toHaveBeenCalled();

    // Second send re-queries live rather than reusing the unregistered verdict.
    await messaging.sendTextMessage('628999000111@c.us', 'second');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
  });

  it.each<[string, unknown]>([
    ['WA status 400 (data)', Object.assign(new Error('bad-request'), { data: 400 })],
    ['WA status 404 (data)', Object.assign(new Error('item-not-found'), { data: 404 })],
    ['Boom output statusCode 404', { isBoom: true, output: { statusCode: 404 } }],
    ['RecipientUnreachableError', new RecipientUnreachableError('628111222333@c.us')],
  ])('invalidates the cached entry when sock.sendMessage fails with %s', async (_label, sendError) => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));

    await messaging.sendTextMessage('628111222333@c.us', 'warm cache');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

    sock.sendMessage.mockRejectedValueOnce(sendError);
    await expect(messaging.sendTextMessage('628111222333@c.us', 'fails')).rejects.toBeDefined();
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

    // Cache entry was evicted on the 400/404/RecipientUnreachableError failure -> re-queries.
    await messaging.sendTextMessage('628111222333@c.us', 're-queries');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);
  });

  it('clearNumberIdCache clears cached entries and fences in-flight writes from repopulating the cache', async () => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));

    // Populate entry A and verify clearNumberIdCache drops it.
    await messaging.sendTextMessage('628100000001@c.us', 'a1');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);
    messaging.clearNumberIdCache();
    await messaging.sendTextMessage('628100000001@c.us', 'a2');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);

    // Fence an in-flight lookup started before clearNumberIdCache().
    let resolveInFlight!: (value: Array<{ jid: string; exists: boolean }>) => void;
    sock.onWhatsApp.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveInFlight = resolve;
        }),
    );
    const inFlightSend = messaging.sendTextMessage('628100000002@c.us', 'in-flight');
    await new Promise(resolve => setImmediate(resolve));
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(3);

    // Disconnect/clear while lookup is still pending.
    messaging.clearNumberIdCache();
    resolveInFlight([{ jid: '628100000002@s.whatsapp.net', exists: true }]);
    await inFlightSend;

    // Because the lookup belonged to the prior generation, it must not have populated the cache.
    await messaging.sendTextMessage('628100000002@c.us', 'after-clear');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(4);
  });

  it('evicts the least-recently-used entry when the cache exceeds capacity and preserves touched entries', async () => {
    const sock = makeFakeSock();
    // Exercise both the default 5000 capacity and LRU touch ordering.
    const messaging = new BaileysMessaging(makeHost(() => sock));

    for (let i = 0; i < 5000; i++) {
      await messaging.sendTextMessage(`6280000${String(i).padStart(5, '0')}@c.us`, 'fill');
    }
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5000);

    // Touch entry 0 so entry 1 becomes the oldest (LRU).
    await messaging.sendTextMessage('628000000000@c.us', 'touch-0');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5000);

    // Insert entry 5000 -> evicts entry 1, keeping entry 0.
    await messaging.sendTextMessage('628000005000@c.us', 'insert-5000');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5001);

    // Entry 0 is still cached.
    await messaging.sendTextMessage('628000000000@c.us', 'hit-0');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5001);

    // Entry 1 was evicted and must re-query.
    await messaging.sendTextMessage('628000000001@c.us', 'miss-1');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5002);
  });

  it('keeps public checkNumberExists() and getNumberId() querying sock.onWhatsApp live', async () => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));

    // Warm the send cache for this number.
    await messaging.sendTextMessage('628111222333@c.us', 'warm');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(1);

    // Public probes always query live even when cached for sends.
    await expect(messaging.checkNumberExists('628111222333')).resolves.toBe(true);
    await expect(messaging.getNumberId('628111222333')).resolves.toBe('628111222333@c.us');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(3);

    // Calling getNumberId for a fresh number does not populate the send cache.
    await expect(messaging.getNumberId('628444555666')).resolves.toBe('628444555666@c.us');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(4);
    await messaging.sendTextMessage('628444555666@c.us', 'send-after-probe');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(5);
  });

  it('clears the number-id cache when BaileysLifecycle drops connection state on disconnect', async () => {
    const clearNumberIdCache = jest.fn();
    const lifecycle = new BaileysLifecycle({
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      authPath: '/tmp/baileys-test-auth',
      config: { sessionId: 'test-sess' },
      liveCalls: new Map(),
      clearNumberIdCache,
      getOnStateChanged: () => undefined,
      getOnDisconnected: () => undefined,
    } as unknown as BaileysLifecycleHost);

    await lifecycle.disconnect();
    expect(clearNumberIdCache).toHaveBeenCalledTimes(1);
  });

  it('re-applies withEphemeral after onWhatsApp canonicalizes a regional recipient JID', async () => {
    const sock = makeFakeSock();
    sock.onWhatsApp.mockResolvedValueOnce([{ jid: '541112345678@s.whatsapp.net', exists: true }]);
    const host = makeHost(() => sock);
    host.getEphemeralExpiration = jest.fn((jid: string) => (jid === '541112345678@s.whatsapp.net' ? 86400 : undefined));
    const messaging = new BaileysMessaging(host);

    await messaging.sendTextMessage('5491112345678@c.us', 'hola');

    expect(sock.sendMessage).toHaveBeenCalledWith(
      '541112345678@s.whatsapp.net',
      expect.objectContaining({ text: 'hola' }),
      expect.objectContaining({ ephemeralExpiration: 86400 }),
    );
  });

  it('pre-fetches product.imageUrl through loadRemoteMediaBuffer (with proxy & SSRF guard) and sends a Buffer', async () => {
    const sock = makeFakeSock();
    const host = makeHost(() => sock);
    host.sessionProxyUrl = () => 'http://proxy.internal:8080';
    const messaging = new BaileysMessaging(host);
    const buf = PNG_BYTES;
    const spy = jest.spyOn(loadRemoteMedia, 'loadRemoteMediaBuffer').mockResolvedValue({
      data: buf,
      mimetype: 'image/png',
    });
    try {
      await messaging.sendProductMessage('120363999@newsletter', {
        id: 'P1',
        name: 'Coffee',
        description: 'Roast',
        price: 12.5,
        currency: 'USD',
        retailerId: 'SKU1',
        url: 'https://shop.example/p1',
        imageUrl: 'https://cdn.example/coffee.jpg',
        isAvailable: true,
      });

      expect(spy).toHaveBeenCalledWith('https://cdn.example/coffee.jpg', 'http://proxy.internal:8080');
      expect(sock.sendMessage).toHaveBeenCalledTimes(1);
      const [sentTo, sentContent] = sock.sendMessage.mock.calls[0] as [string, { product?: { productImage?: Buffer } }];
      expect(sentTo).toBe('120363999@newsletter');
      expect(sentContent.product?.productImage).toBe(buf);
    } finally {
      spy.mockRestore();
    }

    await expect(
      messaging.sendProductMessage('120363999@newsletter', {
        id: 'P2',
        name: 'Internal',
        description: 'SSRF',
        imageUrl: 'http://127.0.0.1/secret.jpg',
        url: 'https://shop.example/p2',
        isAvailable: true,
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);

    for (const badImageUrl of ['file:///etc/passwd', 'data:image/png;base64,AQ==', 'not-a-url']) {
      const error: unknown = await messaging
        .sendProductMessage('120363999@newsletter', {
          id: 'P3',
          name: 'BadScheme',
          description: 'Invalid scheme',
          imageUrl: badImageUrl,
          url: 'https://shop.example/p3',
          isAvailable: true,
        })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect(sentNothing(error)).toBe(true);
    }
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized pixel-count PNGs in sendImageMessage and sendProductMessage with 400 and provesNothingSent', async () => {
    const sock = makeFakeSock();
    const messaging = new BaileysMessaging(makeHost(() => sock));
    const oversizedPng = pngWithDeclaredDimensions(8000, 7000);
    expect(8000 * 7000).toBeGreaterThan(IMAGE_MAX_INPUT_PIXELS);

    const imageError: unknown = await messaging
      .sendImageMessage('628111@c.us', { data: oversizedPng, mimetype: 'image/png' })
      .catch((e: unknown) => e);
    expect(imageError).toBeInstanceOf(BadRequestException);
    expect((imageError as Error).message).toMatch(/pixel limit/i);
    expect(provesNothingSent(imageError)).toBe(true);
    expect(sock.sendMessage).not.toHaveBeenCalled();

    const spy = jest.spyOn(loadRemoteMedia, 'loadRemoteMediaBuffer').mockResolvedValueOnce({
      data: oversizedPng,
      mimetype: 'image/png',
    });
    try {
      const productError: unknown = await messaging
        .sendProductMessage('628111@c.us', {
          id: 'P-BOMB',
          name: 'Bomb',
          description: 'Oversized image',
          imageUrl: 'https://cdn.example/bomb.png',
          url: 'https://shop.example/p-bomb',
          isAvailable: true,
        })
        .catch((e: unknown) => e);
      expect(productError).toBeInstanceOf(BadRequestException);
      expect((productError as Error).message).toMatch(/pixel limit/i);
      expect(provesNothingSent(productError)).toBe(true);
      expect(sock.sendMessage).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves EngineThrottledError (WA 429) from onWhatsApp instead of flattening to EngineNotSentError', async () => {
    const sock = makeFakeSock();
    sock.onWhatsApp
      .mockRejectedValueOnce(new Boom('rate-overlimit', { data: 429 }))
      .mockResolvedValueOnce([{ jid: '628111222333@s.whatsapp.net', exists: true }]);
    const messaging = new BaileysMessaging(makeHost(() => sock));

    const error: unknown = await messaging.sendTextMessage('628111222333@c.us', 'throttled').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EngineThrottledError);
    expect(error).not.toBeInstanceOf(EngineNotSentError);
    expect(sentNothing(error)).toBe(true);
    expect(provesNothingSent(error)).toBe(true);
    expect(countsTowardSendBreaker(error)).toBe(true);
    expect(sock.sendMessage).not.toHaveBeenCalled();

    // 429 is not cached: a subsequent send retries onWhatsApp and succeeds.
    await messaging.sendTextMessage('628111222333@c.us', 'after-throttle');
    expect(sock.onWhatsApp).toHaveBeenCalledTimes(2);
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('BaileysMessaging.deleteMessage groupMetadata error mapping', () => {
  const GROUP = '120363000000000001@g.us';
  const memberMsg: WAMessage = {
    key: { id: 'TARGET', remoteJid: GROUP, fromMe: false, participant: '628111@s.whatsapp.net' },
    message: { conversation: 'hi' },
    messageTimestamp: Math.floor(Date.now() / 1000),
  };

  function setup(groupMetadata: jest.Mock, opts: { ready?: () => boolean; activeSock?: () => unknown } = {}) {
    const sock = Object.assign(makeFakeSock(), {
      groupMetadata,
      chatModify: jest.fn().mockResolvedValue(undefined),
    });
    const current = opts.activeSock ?? (() => sock);
    const host: BaileysMessagingHost = {
      ...makeHost(() => current() as FakeSock | null),
      ensureReady: () => {
        if (opts.ready && !opts.ready()) throw new EngineNotReadyError();
      },
      getSocket: () => {
        const s = current();
        if (!s) throw new EngineNotReadyError();
        return s as unknown as WASocket;
      },
      getSocketOrNull: () => (current() as WASocket) ?? null,
      getStoredMessage: () => Promise.resolve(memberMsg),
    };
    return { sock, messaging: new BaileysMessaging(host, 50) };
  }

  it('maps WA 429 from groupMetadata to EngineThrottledError without deleting', async () => {
    const groupMetadata = jest.fn().mockRejectedValueOnce(new Boom('rate-overlimit', { data: 429 }));
    const { sock, messaging } = setup(groupMetadata);

    const error: unknown = await messaging.deleteMessage(GROUP, 'TARGET', true).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EngineThrottledError);
    expect(sentNothing(error)).toBe(true);
    expect(provesNothingSent(error)).toBe(true);
    expect(countsTowardSendBreaker(error)).toBe(true);
    expect(sock.sendMessage).not.toHaveBeenCalled();
    expect(sock.chatModify).not.toHaveBeenCalled();
  });

  it('maps WA 408 from groupMetadata to EngineNotSentError without leaking raw Boom', async () => {
    const groupMetadata = jest.fn().mockRejectedValueOnce(new Boom('request-timeout', { data: 408 }));
    const { sock, messaging } = setup(groupMetadata);

    const error: unknown = await messaging.deleteMessage(GROUP, 'TARGET', true).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EngineNotSentError);
    expect(error).toBeInstanceOf(EngineTransportError);
    expect(provesNothingSent(error)).toBe(true);
    expect(sock.sendMessage).not.toHaveBeenCalled();
    expect(sock.chatModify).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404])('falls back to delete-for-me when groupMetadata refuses with WA %i', async code => {
    const groupMetadata = jest.fn().mockRejectedValueOnce(new Boom('refused', { data: code }));
    const { sock, messaging } = setup(groupMetadata);

    await messaging.deleteMessage(GROUP, 'TARGET', true);

    expect(sock.sendMessage).not.toHaveBeenCalled();
    expect(sock.chatModify).toHaveBeenCalledWith(
      { deleteForMe: { deleteMedia: true, key: memberMsg.key, timestamp: memberMsg.messageTimestamp } },
      GROUP,
    );
  });

  it.each<[string, unknown]>([
    ['Boom(Connection Closed, 428)', new Boom('Connection Closed', { statusCode: 428 })],
    ['bare websocket close code', 1006],
    ['WA server error 500', new Boom('internal-server-error', { data: 500 })],
  ])('maps %s from groupMetadata to EngineNotSentError when socket is still assigned', async (_label, failure) => {
    const groupMetadata = jest.fn().mockRejectedValueOnce(failure);
    const { sock, messaging } = setup(groupMetadata);

    const error: unknown = await messaging.deleteMessage(GROUP, 'TARGET', true).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EngineNotSentError);
    expect(provesNothingSent(error)).toBe(true);
    expect(sock.sendMessage).not.toHaveBeenCalled();
    expect(sock.chatModify).not.toHaveBeenCalled();
  });

  it('maps groupMetadata failure to EngineNotReadyError when the socket is torn down or swapped mid-query', async () => {
    let active: unknown;
    let ready = true;
    const groupMetadata = jest.fn(() => {
      ready = false;
      active = null;
      return Promise.reject(new Boom('Connection Closed', { statusCode: 428 }));
    });
    const { sock, messaging } = setup(groupMetadata, {
      ready: () => ready,
      activeSock: () => active,
    });
    active = sock;

    const error: unknown = await messaging.deleteMessage(GROUP, 'TARGET', true).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EngineNotReadyError);
    expect(provesNothingSent(error)).toBe(true);
    expect(sock.sendMessage).not.toHaveBeenCalled();
    expect(sock.chatModify).not.toHaveBeenCalled();
  });
});

describe('BaileysMessaging.changeStored accountClears unlink fence', () => {
  const unavailable = () => Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' });
  const ownMsg: WAMessage = {
    key: { id: 'OWN1', remoteJid: '628111@s.whatsapp.net', fromMe: true },
    message: { conversation: 'hello' },
    messageTimestamp: Math.floor(Date.now() / 1000),
  };

  it('keeps a failed stored-copy change while accountClears is unchanged, and drops it if an unlink lands mid-update', async () => {
    let clears = 0;
    let releaseUpdate!: () => void;
    const keepStoredChange = jest.fn();
    const updateStoredMessage = jest.fn();
    const sock = makeFakeSock();
    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: () => Promise.resolve(ownMsg),
      updateStoredMessage,
      keepStoredChange,
      accountClears: () => clears,
    };
    const messaging = new BaileysMessaging(host);

    // Control: database unavailable with no unlink -> keepStoredChange is called.
    updateStoredMessage.mockRejectedValueOnce(unavailable());
    await messaging.deleteMessage('628111@c.us', 'OWN1', true);
    expect(keepStoredChange).toHaveBeenCalledTimes(1);

    // Unlink lands while updateStoredMessage is in flight and then fails -> keepStoredChange is NOT called.
    updateStoredMessage.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          releaseUpdate = () => reject(unavailable());
        }),
    );
    const deleting = messaging.deleteMessage('628111@c.us', 'OWN1', true);
    for (let i = 0; i < 10 && !releaseUpdate; i++) await new Promise(resolve => setImmediate(resolve));
    clears++;
    releaseUpdate();
    await deleting;

    expect(keepStoredChange).toHaveBeenCalledTimes(1);
  });

  it('skips updateStoredMessage and keepStoredChange when an unlink lands during the outbound send', async () => {
    let clears = 0;
    const keepStoredChange = jest.fn();
    const updateStoredMessage = jest.fn().mockRejectedValue(unavailable());
    const sock = makeFakeSock();
    sock.sendMessage.mockImplementationOnce(() => {
      clears++;
      return Promise.resolve({ key: { id: 'DEL1' }, messageTimestamp: 1_700_000_001 });
    });
    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: () => Promise.resolve(ownMsg),
      updateStoredMessage,
      keepStoredChange,
      accountClears: () => clears,
    };
    const messaging = new BaileysMessaging(host);

    await messaging.deleteMessage('628111@c.us', 'OWN1', true);

    expect(updateStoredMessage).not.toHaveBeenCalled();
    expect(keepStoredChange).not.toHaveBeenCalled();
  });
});

describe('BaileysMessaging.forwardMessage strips messageContextInfo', () => {
  it('strips top-level messageContextInfo (album association and messageSecret) without mutating the stored message', async () => {
    const sock = makeFakeSock();
    const albumPhoto = {
      key: { id: 'ALBUM-IMG-1', remoteJid: '628111@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1_700_000_000,
      message: {
        messageContextInfo: {
          messageSecret: Buffer.alloc(32, 7),
          messageAssociation: {
            associationType: 1,
            parentMessageKey: { id: 'ALBUM-HEADER-1', remoteJid: '628111@s.whatsapp.net', fromMe: false },
          },
        },
        imageMessage: { caption: 'photo 1', mimetype: 'image/jpeg' },
      },
    } as unknown as WAMessage;

    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: () => Promise.resolve(albumPhoto),
    };
    const messaging = new BaileysMessaging(host);

    await messaging.forwardMessage('628111@c.us', '628222@c.us', 'ALBUM-IMG-1');

    const [, payload] = sock.sendMessage.mock.calls[0] as [string, { forward: WAMessage }];
    expect(payload.forward).not.toBe(albumPhoto);
    expect(payload.forward.message).toEqual({ imageMessage: { caption: 'photo 1', mimetype: 'image/jpeg' } });
    expect('messageContextInfo' in (payload.forward.message ?? {})).toBe(false);
    // Stored copy remains intact with its original association and secret.
    expect(albumPhoto.message?.messageContextInfo?.messageAssociation?.parentMessageKey?.id).toBe('ALBUM-HEADER-1');
    expect(albumPhoto.message?.messageContextInfo?.messageSecret).toEqual(Buffer.alloc(32, 7));
  });

  it('strips nested messageContextInfo inside an ephemeralMessage wrapper without mutating the stored message', async () => {
    const sock = makeFakeSock();
    const wrappedAlbumPhoto = {
      key: { id: 'ALBUM-EPH-1', remoteJid: '628111@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1_700_000_000,
      message: {
        ephemeralMessage: {
          message: {
            imageMessage: { caption: 'disappearing album photo', mimetype: 'image/jpeg' },
            messageContextInfo: {
              messageSecret: Buffer.alloc(32, 9),
              messageAssociation: { associationType: 1, parentMessageKey: { id: 'ALBUM-HEADER-2' } },
            },
          },
        },
        messageContextInfo: { messageSecret: Buffer.alloc(32, 8) },
      },
    } as unknown as WAMessage;

    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: () => Promise.resolve(wrappedAlbumPhoto),
    };
    const messaging = new BaileysMessaging(host);

    await messaging.forwardMessage('628111@c.us', '628222@c.us', 'ALBUM-EPH-1');

    const [, payload] = sock.sendMessage.mock.calls[0] as [string, { forward: WAMessage }];
    expect('messageContextInfo' in (payload.forward.message ?? {})).toBe(false);
    const inner = payload.forward.message?.ephemeralMessage?.message ?? {};
    expect('messageContextInfo' in inner).toBe(false);
    expect(inner.imageMessage).toEqual({ caption: 'disappearing album photo', mimetype: 'image/jpeg' });
    // Original stored object is untouched at both levels.
    expect(wrappedAlbumPhoto.message?.messageContextInfo).toBeDefined();
    expect(wrappedAlbumPhoto.message?.ephemeralMessage?.message?.messageContextInfo).toBeDefined();
  });

  it('strips messageContextInfo inside pollCreationOptionImageMessage and up to 5 wrapper levels deep', async () => {
    const sock = makeFakeSock();
    const deepWrapped = {
      key: { id: 'ALBUM-DEEP-1', remoteJid: '628111@s.whatsapp.net', fromMe: false },
      messageTimestamp: 1_700_000_000,
      message: {
        ephemeralMessage: {
          message: {
            viewOnceMessage: {
              message: {
                viewOnceMessageV2: {
                  message: {
                    associatedChildMessage: {
                      message: {
                        pollCreationOptionImageMessage: {
                          message: {
                            imageMessage: { caption: 'deep photo', mimetype: 'image/jpeg' },
                            messageContextInfo: {
                              messageSecret: Buffer.alloc(32, 5),
                              messageAssociation: { associationType: 1, parentMessageKey: { id: 'HEADER-DEEP' } },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    } as unknown as WAMessage;

    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: () => Promise.resolve(deepWrapped),
    };
    const messaging = new BaileysMessaging(host);

    await messaging.forwardMessage('628111@c.us', '628222@c.us', 'ALBUM-DEEP-1');

    const [, payload] = sock.sendMessage.mock.calls[0] as [string, { forward: WAMessage }];
    const leaf =
      payload.forward.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.viewOnceMessageV2?.message
        ?.associatedChildMessage?.message?.pollCreationOptionImageMessage?.message ?? {};
    expect('messageContextInfo' in leaf).toBe(false);
    expect(leaf.imageMessage).toEqual({ caption: 'deep photo', mimetype: 'image/jpeg' });
    // Stored copy remains intact.
    const origLeaf =
      deepWrapped.message?.ephemeralMessage?.message?.viewOnceMessage?.message?.viewOnceMessageV2?.message
        ?.associatedChildMessage?.message?.pollCreationOptionImageMessage?.message;
    expect(origLeaf?.messageContextInfo).toBeDefined();
  });

  it('strips protocol noise keys inside audioStickerMessage on forward without mutating the stored copy', async () => {
    const sock = makeFakeSock();
    const stored = {
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'AUDIO-STICKER-FWD-1' },
      message: {
        audioStickerMessage: {
          message: {
            stickerMessage: { mimetype: 'image/webp' },
            messageContextInfo: { messageSecret: Buffer.alloc(32, 3) },
          },
        },
      },
    } as unknown as WAMessage;

    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: () => Promise.resolve(stored),
    };
    const messaging = new BaileysMessaging(host);

    await messaging.forwardMessage('628111@c.us', '628222@c.us', 'AUDIO-STICKER-FWD-1');

    const [, payload] = sock.sendMessage.mock.calls[0] as [string, { forward: WAMessage }];
    const leaf = payload.forward.message?.audioStickerMessage?.message ?? {};
    expect('messageContextInfo' in leaf).toBe(false);
    expect(leaf.stickerMessage).toEqual({ mimetype: 'image/webp' });
    expect(stored.message?.audioStickerMessage?.message?.messageContextInfo).toBeDefined();
  });

  it.each([
    ['this version cannot read', { messageContextInfo: { messageSecret: Buffer.alloc(32, 3) } }],
    [
      'this version cannot read, in a disappearing chat',
      { ephemeralMessage: { message: { messageContextInfo: { messageSecret: Buffer.alloc(32, 3) } } } },
    ],
    ['an earlier version stored for a group call', { call: { callKey: Buffer.from('CALL1') } }],
  ])('refuses to forward a message %s, which holds nothing to send', async (_what, message) => {
    const sock = makeFakeSock();
    const stored = { key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'EMPTY-1' }, message };
    const normalizeMessageContent = (content: WAMessage['message']) => content?.ephemeralMessage?.message ?? content;
    const messaging = new BaileysMessaging({
      ...makeHost(() => sock),
      loadLib: () =>
        Promise.resolve({
          normalizeMessageContent,
          proto: { Message: { fromObject: (content: unknown) => content } },
        } as never),
      getStoredMessage: () => Promise.resolve(stored as unknown as WAMessage),
    });

    const refused = await messaging.forwardMessage('628111@c.us', '628222@c.us', 'EMPTY-1').catch((e: unknown) => e);

    expect(refused).toBeInstanceOf(BadRequestException);
    expect(provesNothingSent(refused)).toBe(true);
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });

  it('strips senderKeyDistributionMessage and other protocol noise keys for conversation and non-conversation messages without mutating stored copies', async () => {
    const sock = makeFakeSock();
    const senderKeyDist = {
      groupId: '120363000111@g.us',
      axolotlSenderKeyDistributionMessage: Buffer.from([1, 2, 3, 4]),
    };
    const fastRatchetDist = {
      groupId: '120363000111@g.us',
      axolotlSenderKeyDistributionMessage: Buffer.from([5, 6, 7, 8]),
    };
    const conversationMsg = {
      key: { id: 'GRP-CONV-1', remoteJid: '120363000111@g.us', fromMe: false, participant: '628333@s.whatsapp.net' },
      messageTimestamp: 1_700_000_000,
      message: {
        senderKeyDistributionMessage: senderKeyDist,
        fastRatchetKeySenderKeyDistributionMessage: fastRatchetDist,
        messageHistoryNotice: { code: 1 },
        messageHistoryBundle: { mimetype: 'application/octet-stream' },
        messageContextInfo: { messageSecret: Buffer.alloc(32, 3) },
        conversation: 'hello group',
      },
    } as unknown as WAMessage;
    const extendedTextMsg = {
      key: { id: 'GRP-EXT-1', remoteJid: '120363000111@g.us', fromMe: false, participant: '628333@s.whatsapp.net' },
      messageTimestamp: 1_700_000_001,
      message: {
        senderKeyDistributionMessage: senderKeyDist,
        extendedTextMessage: { text: 'hello with link' },
      },
    } as unknown as WAMessage;
    const wrappedImageMsg = {
      key: { id: 'GRP-IMG-1', remoteJid: '120363000111@g.us', fromMe: false, participant: '628333@s.whatsapp.net' },
      messageTimestamp: 1_700_000_002,
      message: {
        senderKeyDistributionMessage: senderKeyDist,
        ephemeralMessage: {
          message: {
            senderKeyDistributionMessage: senderKeyDist,
            fastRatchetKeySenderKeyDistributionMessage: fastRatchetDist,
            messageHistoryNotice: { code: 2 },
            messageHistoryBundle: { mimetype: 'application/octet-stream' },
            messageContextInfo: { messageSecret: Buffer.alloc(32, 4) },
            imageMessage: { caption: 'group photo', mimetype: 'image/jpeg' },
          },
        },
      },
    } as unknown as WAMessage;

    const storedById = new Map<string, WAMessage>([
      ['GRP-CONV-1', conversationMsg],
      ['GRP-EXT-1', extendedTextMsg],
      ['GRP-IMG-1', wrappedImageMsg],
    ]);
    const host: BaileysMessagingHost = {
      ...makeHost(() => sock),
      getStoredMessage: id => Promise.resolve(storedById.get(id) ?? null),
    };
    const messaging = new BaileysMessaging(host);

    await messaging.forwardMessage('120363000111@g.us', '628222@c.us', 'GRP-CONV-1');
    await messaging.forwardMessage('120363000111@g.us', '628222@c.us', 'GRP-EXT-1');
    await messaging.forwardMessage('120363000111@g.us', '628222@c.us', 'GRP-IMG-1');

    const [, convPayload] = sock.sendMessage.mock.calls[0] as [string, { forward: WAMessage }];
    expect(convPayload.forward).not.toBe(conversationMsg);
    expect(convPayload.forward.message).toEqual({ conversation: 'hello group' });
    expect(Object.keys(convPayload.forward.message ?? {})).toEqual(['conversation']);

    const [, extPayload] = sock.sendMessage.mock.calls[1] as [string, { forward: WAMessage }];
    expect(extPayload.forward).not.toBe(extendedTextMsg);
    expect(extPayload.forward.message).toEqual({ extendedTextMessage: { text: 'hello with link' } });
    expect(Object.keys(extPayload.forward.message ?? {})).toEqual(['extendedTextMessage']);

    const [, imgPayload] = sock.sendMessage.mock.calls[2] as [string, { forward: WAMessage }];
    expect(imgPayload.forward).not.toBe(wrappedImageMsg);
    expect(imgPayload.forward.message).toEqual({
      ephemeralMessage: {
        message: {
          imageMessage: { caption: 'group photo', mimetype: 'image/jpeg' },
        },
      },
    });
    expect(Object.keys(imgPayload.forward.message ?? {})).toEqual(['ephemeralMessage']);
    expect(Object.keys(imgPayload.forward.message?.ephemeralMessage?.message ?? {})).toEqual(['imageMessage']);

    // Stored originals keep all protocol keys untouched.
    expect(conversationMsg.message?.senderKeyDistributionMessage).toBe(senderKeyDist);
    expect(conversationMsg.message?.fastRatchetKeySenderKeyDistributionMessage).toBe(fastRatchetDist);
    expect(conversationMsg.message?.messageHistoryNotice).toBeDefined();
    expect(conversationMsg.message?.messageHistoryBundle).toBeDefined();
    expect(conversationMsg.message?.messageContextInfo).toBeDefined();
    expect(extendedTextMsg.message?.senderKeyDistributionMessage).toBe(senderKeyDist);
    expect(wrappedImageMsg.message?.senderKeyDistributionMessage).toBe(senderKeyDist);
    expect(wrappedImageMsg.message?.ephemeralMessage?.message?.senderKeyDistributionMessage).toBe(senderKeyDist);
  });
});
