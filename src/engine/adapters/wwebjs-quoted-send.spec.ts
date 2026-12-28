import type { Client } from 'whatsapp-web.js';
import { WwebjsMessaging } from './wwebjs-messaging';
import { createLogger } from '../../common/services/logger.service';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { hasUnknownOutcome, provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';
import { type WwebjsEngineHost } from './wwebjs-host';

/**
 * whatsapp-web.js attaches a quote as a plain send option, orthogonal to the content kind:
 * `quotedMessageId` is copied into `internalOptions` (in `Client.sendMessage`) BEFORE the content-kind
 * dispatch that moves the payload into `.media` / `.location` / `.poll` / `.contactCard`, so a quote
 * never competes with what is being sent.
 *
 * The reason these tests assert `ignoreQuoteErrors: false` rather than just the id: the library
 * default is TRUE (`Client.sendMessage` documents `[ignoreQuoteErrors = true]` and applies it), which
 * makes an unresolvable quote send the message ANYWAY, unquoted, and report success. A caller who
 * asked for a reply and got a loose message with a 201 has no way to detect it. Opting out turns
 * that into an error the caller can see.
 */

const logger = createLogger('wwebjs-quoted-send.spec');

const QUOTED = 'true_628111@c.us_3EB0ABCD';

function makeMessaging() {
  const client = {
    sendMessage: jest.fn().mockResolvedValue({ id: { _serialized: 'M1' }, timestamp: 1 }),
    // A page that holds no quoted message, unless a test gives it one.
    getMessageById: jest.fn().mockResolvedValue(null),
    getChatById: jest.fn((id: string) => Promise.resolve({ id: { _serialized: id } })),
  };
  const getNumberId = jest.fn();
  const reportIfPageTransportError = jest.fn();
  const reportOnceGone = jest.fn().mockResolvedValue(undefined);
  let navigations = 0;
  let stopped = false;
  const ensureReady = (): void => {
    if (stopped) throw new EngineNotReadyError();
  };
  const host = {
    ensureReady,
    ensureNotChannelRecipient: jest.fn(),
    getClient: () => {
      ensureReady();
      return client as unknown as Client;
    },
    navigationCount: () => navigations,
    logger,
    config: {},
    getNumberId,
    capInboundMediaFor: jest.fn(),
    isPageTransportError: () => false,
    reportIfPageTransportError,
    reportOnceGone,
  } as unknown as WwebjsEngineHost;
  return {
    messaging: new WwebjsMessaging(host),
    client,
    getNumberId,
    reportIfPageTransportError,
    reportOnceGone,
    reload: () => void navigations++,
    stop: () => void (stopped = true),
  };
}

const optionsOf = (client: { sendMessage: jest.Mock }): Record<string, unknown> => {
  const [, , options] = client.sendMessage.mock.calls[0] as unknown[];
  return (options ?? {}) as Record<string, unknown>;
};

const CHAT = '628111@c.us';
// Base64 rather than a URL: a URL payload runs the real remote-media loader through the SSRF guard,
// so the test would exercise the network instead of the option plumbing it is about.
const IMAGE = {
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  mimetype: 'image/png',
};

/** Every kind of send that takes a quote, to `chat`. */
const QUOTING: Array<[kind: string, send: (m: WwebjsMessaging, chat?: string) => Promise<unknown>]> = [
  ['image', (m, chat = CHAT) => m.sendImageMessage(chat, { ...IMAGE, quotedMessageId: QUOTED })],
  ['document', (m, chat = CHAT) => m.sendDocumentMessage(chat, { ...IMAGE, quotedMessageId: QUOTED })],
  ['sticker', (m, chat = CHAT) => m.sendStickerMessage(chat, { ...IMAGE, quotedMessageId: QUOTED })],
  ['location', (m, chat = CHAT) => m.sendLocationMessage(chat, { latitude: 1, longitude: 2, quotedMessageId: QUOTED })],
  [
    'contact',
    (m, chat = CHAT) => m.sendContactMessage(chat, { name: 'Alice', number: '628999', quotedMessageId: QUOTED }),
  ],
  ['poll', (m, chat = CHAT) => m.sendPollMessage(chat, { name: 'Q', options: ['a', 'b'], quotedMessageId: QUOTED })],
  ['text', (m, chat = CHAT) => m.sendTextMessage(chat, 'hi', undefined, { quotedMessageId: QUOTED })],
];

describe('WwebjsMessaging — a quote rides along with every content kind', () => {
  // Each of these builds its own options object (or, for location and poll, had none at all before
  // this change), so covering only the shared media funnel would leave the others silently unquoted.
  it.each(QUOTING)('%s send forwards the quoted id with quote errors made visible', async (_kind, send) => {
    const { messaging, client } = makeMessaging();

    await send(messaging);

    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(optionsOf(client).quotedMessageId).toBe(QUOTED);
    // The library would otherwise send unquoted and report success on a bad id.
    expect(optionsOf(client).ignoreQuoteErrors).toBe(false);
  });

  // Known-negative control: without it an implementation that hardcoded the keys onto every send
  // would satisfy every assertion above while changing behaviour for unquoted callers too.
  it('adds no quote keys at all when no id is supplied', async () => {
    const { messaging, client } = makeMessaging();

    await messaging.sendImageMessage(CHAT, IMAGE);

    expect(optionsOf(client)).not.toHaveProperty('quotedMessageId');
    expect(optionsOf(client)).not.toHaveProperty('ignoreQuoteErrors');
  });

  it('keeps the caption and mentions it already sent alongside the quote', async () => {
    const { messaging, client } = makeMessaging();

    await messaging.sendImageMessage(CHAT, {
      ...IMAGE,
      caption: 'look',
      mentions: ['628222@c.us'],
      quotedMessageId: QUOTED,
    });

    expect(optionsOf(client)).toMatchObject({
      caption: 'look',
      mentions: ['628222@c.us'],
      quotedMessageId: QUOTED,
    });
  });

  it('keeps sendMediaAsDocument, which shares the options object with the quote', async () => {
    const { messaging, client } = makeMessaging();

    await messaging.sendDocumentMessage(CHAT, { ...IMAGE, quotedMessageId: QUOTED });

    expect(optionsOf(client).sendMediaAsDocument).toBe(true);
    expect(optionsOf(client).quotedMessageId).toBe(QUOTED);
  });

  /**
   * Opting out of `ignoreQuoteErrors` only gets the caller an error; it does not decide WHICH error.
   * The page throws a bare `Error`, and two things ride on that being remapped: the caller sees the
   * same 404 the Baileys adapter returns for the identical request (and that `docs/06` publishes for
   * both engines), and `countsTowardSendBreaker` treats anything that is not an HttpException as an
   * account-standing failure — so an unmapped error let a caller's own stale id trip the send breaker.
   */
  describe('an id the page cannot resolve', () => {
    const pageError = (): Error => new Error('Evaluation failed: Error: Could not get the quoted message.');

    it.each(QUOTING)('is a 404 naming the id, not a bare 500, on a %s send', async (_kind, send) => {
      const { messaging, client } = makeMessaging();
      client.sendMessage.mockRejectedValue(pageError());

      // getStatus() rather than a `status` property: that is what NestJS exposes, and what
      // message-not-found.error.spec.ts already pins the 404 mapping on.
      await expect(send(messaging)).rejects.toBeInstanceOf(MessageNotFoundError);
      const err = (await send(messaging).catch((e: unknown) => e)) as MessageNotFoundError;
      expect(err.getStatus()).toBe(404);
      expect(err.message).toContain(QUOTED);
    });

    // Known-negative control: the remap keys off the id the caller supplied, so a send that asked
    // for no quote must still surface the page's own error rather than a fabricated not-found.
    it('leaves the error of an unquoted send untouched', async () => {
      const { messaging, client } = makeMessaging();
      client.sendMessage.mockRejectedValue(pageError());

      const err = (await messaging.sendImageMessage(CHAT, IMAGE).catch((e: unknown) => e)) as Error;
      expect(err).not.toBeInstanceOf(MessageNotFoundError);
      expect(err.message).toContain('Could not get the quoted message');
    });

    /**
     * The LID retry runs the send a SECOND time against a freshly resolved recipient, through its own
     * catch — which the first attempt's remap does not cover. Re-resolving the RECIPIENT says nothing
     * about the quoted message, so a send that gets past the stale id and only then fails on the quote
     * is the same caller fault. Without the second remap, one request answers 404 or 500 depending on
     * whether the recipient happened to need re-resolving.
     */
    it('is still a 404 when the quote fails on the LID retry rather than the first attempt', async () => {
      const { messaging, client } = makeMessaging();
      const host = (messaging as unknown as { host: { getNumberId: jest.Mock } }).host;
      // First resolve yields nothing (the send goes to the raw @c.us); after the LID failure the
      // re-resolve returns a DIFFERENT id, which is what makes sendResolved retry at all.
      host.getNumberId.mockResolvedValueOnce(undefined).mockResolvedValueOnce('999@lid');
      client.sendMessage
        .mockRejectedValueOnce(new Error('Evaluation failed: Error: No LID for user'))
        .mockRejectedValueOnce(pageError());

      const err = (await messaging
        .sendImageMessage(CHAT, { ...IMAGE, quotedMessageId: QUOTED })
        .catch((e: unknown) => e)) as MessageNotFoundError;

      expect(client.sendMessage).toHaveBeenCalledTimes(2); // the retry really ran
      expect(err).toBeInstanceOf(MessageNotFoundError);
      expect(err.getStatus()).toBe(404);
      expect(err.message).toContain(QUOTED);
    });

    // Second control: an unrelated failure on a QUOTED send must not be relabelled not-found.
    it('does not relabel an unrelated send failure as a missing quote', async () => {
      const { messaging, client } = makeMessaging();
      client.sendMessage.mockRejectedValue(new Error('Evaluation failed: Error: something else broke'));

      const err = (await messaging
        .sendImageMessage(CHAT, { ...IMAGE, quotedMessageId: QUOTED })
        .catch((e: unknown) => e)) as Error;
      expect(err).not.toBeInstanceOf(MessageNotFoundError);
      expect(err.message).toContain('something else broke');
    });
  });

  /**
   * A row stored before WhatsApp moved the chat to the lid names it by the phone number, and that id is the one a client
   * quotes. WhatsApp Web holds the message under the lid.
   */
  describe('a message stored before its chat moved to the lid', () => {
    const LID = '99887766@lid';
    const NOW = `true_${LID}_3EB0ABCD`;
    const SELF = '628000@c.us';
    const refused = new Error('Evaluation failed: Error: Could not get the quoted message.');

    /** The page once the chat has moved: it takes a quote by the id with the lid alone. */
    const moved = (to = CHAT) => {
      const wired = makeMessaging();
      const held = { id: { _serialized: NOW }, fromMe: true, from: SELF, to };
      wired.client.getMessageById.mockImplementation((id: string) => Promise.resolve(id === NOW ? held : null));
      wired.client.getChatById.mockImplementation((id: string) =>
        Promise.resolve({ id: { _serialized: id === CHAT ? LID : id } }),
      );
      wired.client.sendMessage.mockImplementation((_to, _content, options?: { quotedMessageId?: string }) =>
        options?.quotedMessageId === NOW
          ? Promise.resolve({ id: { _serialized: 'M1' }, timestamp: 1 })
          : Promise.reject(refused),
      );
      return wired;
    };

    it.each(QUOTING.flatMap(([kind, send]) => [CHAT, LID].map(to => [kind, to, send] as const)))(
      'is quoted by the id it goes by now, in a %s send to %s',
      async (_kind, to, send) => {
        const { messaging, client } = moved();

        await expect(send(messaging, to)).resolves.toMatchObject({ id: 'M1' });

        // The page refuses a quote before it sends, so the first call sent nothing. The second differs in the id alone.
        expect(client.sendMessage).toHaveBeenCalledTimes(2);
        const [first, second] = client.sendMessage.mock.calls as unknown[][];
        expect(first[2]).toMatchObject({ quotedMessageId: QUOTED, ignoreQuoteErrors: false });
        expect(second).toEqual([first[0], first[1], { ...(first[2] as object), quotedMessageId: NOW }]);
      },
    );

    // A send can quote a message of another chat, so the chat the id names is looked in as well.
    it.each([
      ['a group', '120363000000000001@g.us'],
      ['the chat of another contact', '55443322@lid'],
    ])('is quoted by that id in %s too', async (_where, to) => {
      const { messaging, client } = moved();

      await expect(messaging.sendTextMessage(to, 'hi', undefined, { quotedMessageId: QUOTED })).resolves.toMatchObject({
        id: 'M1',
      });

      const calls = client.sendMessage.mock.calls as Array<[string, string, { quotedMessageId: string }]>;
      expect(calls.map(([chat, , options]) => [chat, options.quotedMessageId])).toEqual([
        [to, QUOTED],
        [to, NOW],
      ]);
    });

    // As for a contact who changed numbers since.
    it('is found in the chat sent to when WhatsApp Web opens none for the number', async () => {
      const { messaging, client } = moved();
      client.getChatById.mockImplementation((id: string) =>
        id === LID
          ? Promise.resolve({ id: { _serialized: LID } })
          : Promise.reject(new Error('Evaluation failed: Error: No LID for user')),
      );

      await expect(messaging.sendTextMessage(LID, 'hi', undefined, { quotedMessageId: QUOTED })).resolves.toMatchObject(
        { id: 'M1' },
      );
      expect(client.sendMessage).toHaveBeenCalledTimes(2);
    });

    it('is quoted by that id also in the retry after "No LID for user"', async () => {
      const { messaging, client, getNumberId } = moved();
      getNumberId.mockResolvedValueOnce(undefined).mockResolvedValueOnce(LID);
      client.sendMessage.mockRejectedValueOnce(new Error('Evaluation failed: Error: No LID for user'));

      await expect(
        messaging.sendTextMessage(CHAT, 'hi', undefined, { quotedMessageId: QUOTED }),
      ).resolves.toMatchObject({ id: 'M1' });

      const calls = client.sendMessage.mock.calls as Array<[string, string, { quotedMessageId: string }]>;
      expect(calls.map(([to, , options]) => [to, options.quotedMessageId])).toEqual([
        [CHAT, QUOTED],
        [LID, QUOTED],
        [LID, NOW],
      ]);
    });

    it("is the 404 of one send for the id of another contact's copy, which can have the same key", async () => {
      const { messaging, client } = moved('628999@c.us');

      await expect(messaging.sendTextMessage(CHAT, 'hi', undefined, { quotedMessageId: QUOTED })).rejects.toThrow(
        MessageNotFoundError,
      );
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
    });

    // The page has refused the quote by then, and nothing went out, whatever the lookup answers.
    it.each([
      ['the chat', 'getChatById'],
      ['the message', 'getMessageById'],
    ] as const)('is the 404 of one send that sent nothing when %s cannot be read', async (_what, read) => {
      const { messaging, client, reportIfPageTransportError, reportOnceGone } = moved();
      const failure = new Error('Evaluation failed: Error: rate-overlimit 429');
      client[read].mockRejectedValue(failure);

      const error: unknown = await messaging
        .sendTextMessage(CHAT, 'hi', undefined, { quotedMessageId: QUOTED })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(MessageNotFoundError);
      expect(provesNothingSent(error)).toBe(true);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      // The send goes on to its own answer, so the text of the failure alone must not end the session.
      expect(reportOnceGone).toHaveBeenCalledWith(failure, 'sendMessage');
      expect(reportIfPageTransportError).not.toHaveBeenCalledWith(failure, expect.anything());
    });

    describe('when WhatsApp Web reloads or the session stops around the lookup', () => {
      const quote = (messaging: WwebjsMessaging): Promise<unknown> =>
        messaging.sendTextMessage(CHAT, 'hi', undefined, { quotedMessageId: QUOTED }).then(
          () => undefined,
          (error: unknown) => error,
        );
      const cut = new Error('Execution context was destroyed, most likely because of a navigation.');

      // The page that refused the quote held its messages, so its answer stands whatever becomes of it later.
      it.each<[string, () => Promise<unknown>]>([
        ['fails on the reload', () => Promise.reject(cut)],
        ['finds no chat after it', () => Promise.resolve(undefined)],
      ])('is the 404 of one send that sent nothing, also when the lookup %s', async (_how, answer) => {
        const { messaging, client, reload } = moved();
        client.getChatById.mockImplementation(() => {
          reload();
          return answer() as ReturnType<typeof client.getChatById>;
        });

        const error = await quote(messaging);

        expect(error).toBeInstanceOf(MessageNotFoundError);
        expect(provesNothingSent(error)).toBe(true);
        expect(client.sendMessage).toHaveBeenCalledTimes(1);
      });

      it('is the 404 that sent nothing when the page it reloaded refuses the found id too', async () => {
        const { messaging, client, reload } = moved();
        client.getChatById.mockImplementation(() => {
          reload();
          return Promise.resolve({ id: { _serialized: LID } });
        });
        client.sendMessage.mockRejectedValue(refused);

        const error = await quote(messaging);

        expect(error).toBeInstanceOf(MessageNotFoundError);
        expect((error as Error).message).toContain(QUOTED);
        expect(provesNothingSent(error)).toBe(true);
        expect(client.sendMessage).toHaveBeenCalledTimes(2);
      });

      // The page the reload opened holds no messages, so what it says of a quote is no answer.
      it.each([
        ['the send that is refused', 1],
        ['the send with the found id', 2],
      ])('leaves open whether it went out when the reload cuts %s', async (_which, sends) => {
        const { messaging, client, reload } = moved();
        client.sendMessage.mockImplementation(() => {
          if (client.sendMessage.mock.calls.length === sends) reload();
          return Promise.reject(refused);
        });

        const error = await quote(messaging);

        expect(error).toBeInstanceOf(EngineNotReadyError);
        expect(hasUnknownOutcome(error)).toBe(true);
        expect(client.sendMessage).toHaveBeenCalledTimes(sends);
      });

      const stoppedOnceFound = () => {
        const wired = moved();
        const find = wired.client.getMessageById.getMockImplementation() as (id: string) => Promise<unknown>;
        wired.client.getMessageById.mockImplementation((id: string) => {
          if (id === NOW) wired.stop();
          return find(id);
        });
        return wired;
      };

      it('is a 409 that sent nothing when the session stops as the message is found', async () => {
        const { messaging, client } = stoppedOnceFound();

        const error = await quote(messaging);

        expect(error).toBeInstanceOf(EngineNotReadyError);
        expect(provesNothingSent(error)).toBe(true);
        expect(client.sendMessage).toHaveBeenCalledTimes(1);
      });

      // The send that failed with "No LID for user" can have left the page all the same.
      it('is a 409 that leaves that open in the retry after "No LID for user"', async () => {
        const { messaging, client, getNumberId } = stoppedOnceFound();
        getNumberId.mockResolvedValueOnce(undefined).mockResolvedValueOnce(LID);
        client.sendMessage.mockRejectedValueOnce(new Error('Evaluation failed: Error: No LID for user'));

        const error = await quote(messaging);

        expect(error).toBeInstanceOf(EngineNotReadyError);
        expect((error as Error).message).toContain('may or may not have been sent');
        expect(hasUnknownOutcome(error)).toBe(true);
        expect(client.sendMessage).toHaveBeenCalledTimes(2);
      });
    });

    // The 404 names the id as the caller wrote it, which can read like another failure of a send.
    it.each(['No LID for user', 'channel post refused: 429'])('is a 404 also for an id that says "%s"', async words => {
      const { messaging, client } = moved();

      const error: unknown = await messaging
        .sendTextMessage(CHAT, 'hi', undefined, { quotedMessageId: `true_${CHAT}_${words}` })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(MessageNotFoundError);
      expect(provesNothingSent(error)).toBe(true);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('keeps the answer of the second attempt, which can have left the page', async () => {
      const { messaging, client } = moved();
      client.sendMessage
        .mockRejectedValueOnce(refused)
        .mockRejectedValueOnce(new Error('Evaluation failed: Error: something else broke'));

      const error: unknown = await messaging
        .sendTextMessage(CHAT, 'hi', undefined, { quotedMessageId: QUOTED })
        .catch((e: unknown) => e);

      expect(String(error)).toContain('something else broke');
      expect(provesNothingSent(error)).toBe(false);
      expect(client.sendMessage).toHaveBeenCalledTimes(2);
    });

    // Any other failure can come after the message went out.
    it('is sent once when the page fails on something else', async () => {
      const { messaging, client } = moved();
      client.sendMessage.mockRejectedValue(new Error('Evaluation failed: Error: something else broke'));

      await expect(messaging.sendTextMessage(CHAT, 'hi', undefined, { quotedMessageId: QUOTED })).rejects.toThrow(
        'something else broke',
      );
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['an id that names the lid', CHAT, `true_${LID}_3EB0GONE`],
      ['a bare id', CHAT, '3EB0ABCD'],
      ['a message of a group', '120363000000000001@g.us', 'false_120363000000000001@g.us_3EB0ABCD_628111@c.us'],
    ])('is not looked for by %s', async (_what, to, quotedMessageId) => {
      const { messaging, client } = moved();

      await expect(messaging.sendTextMessage(to, 'hi', undefined, { quotedMessageId })).rejects.toThrow(
        MessageNotFoundError,
      );
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(client.getMessageById).not.toHaveBeenCalled();
      expect(client.getChatById).not.toHaveBeenCalled();
    });
  });
});
