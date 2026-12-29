import { BaileysEvents, type BaileysEventsHost } from './baileys-events';
import { createLogger } from '../../common/services/logger.service';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';

/**
 * `message.ack` reports a delivery or read receipt of a message the account sent (docs/06). Baileys
 * also raises `messages.update` for a receipt of the account's own device, which is no receipt from a
 * recipient and must not reach the ack callback as one. Socket/messages-recv.js handleReceipt keys it
 * `fromMe: false` on the contact's chat when the device read a message there. In a channel, a broadcast
 * list or a status it is `fromMe: true`: without any chat when the receipt names the device by phone
 * number, on the channel or the list when it names it by its lid. test/engine-real/baileys-wire.spec.mjs
 * hands the socket the stanzas themselves.
 */
function build(
  onAck: jest.Mock,
  onEventResponse: jest.Mock = jest.fn(),
  host: Partial<BaileysEventsHost> = {},
): BaileysEvents {
  const noop = (): undefined => undefined;
  return new BaileysEvents({
    getSocket: noop,
    getSocketOrNull: () => ({ user: { id: '628222:3@s.whatsapp.net', lid: '999:3@lid' } }),
    logger: createLogger('baileys-ack-direction.spec'),
    loadLib: noop,
    getFetchDispatcher: noop,
    toNeutralJid: (jid: string) => jid.replace('@s.whatsapp.net', '@c.us'),
    normalizedSelfJid: () => '628222@s.whatsapp.net',
    inboundLimiter: new ConcurrencyLimiter(1),
    recordKeyLidMappings: noop,
    recordMessage: noop,
    recordMessageEdit: noop,
    consumeOwnSend: () => false,
    getStoredMessage: noop,
    putStoredMessage: noop,
    updateStoredMessage: noop,
    removeStoredMessage: noop,
    getOnMessage: noop,
    getOnMessageCreate: noop,
    getOnMessageRevoked: noop,
    getOnMessageEdited: noop,
    getOnMessageReaction: noop,
    getOnMessageAck: () => onAck,
    getOnMessageReceipt: noop,
    getOnGroupEvent: noop,
    getOnEventResponse: () => onEventResponse,
    findContact: () => null,
    getOnCall: noop,
    getOnPresenceUpdate: noop,
    getOnCallOutcome: noop,
    ...host,
  } as unknown as BaileysEventsHost);
}

describe('Baileys message acks by direction', () => {
  it('reports the read receipt of a message the account sent', () => {
    const onAck = jest.fn();
    build(onAck).handleMessagesUpdate([
      { key: { remoteJid: '628111@s.whatsapp.net', id: 'OUT1', fromMe: true }, update: { status: 4 } },
    ]);
    expect(onAck).toHaveBeenCalledWith('OUT1', 'read', '628111@c.us');
  });

  it('does not report the account reading a message it received as an ack of that message', () => {
    const onAck = jest.fn();
    // The shape 7.1.1 emits for a read-self receipt: the contact's chat, fromMe false, status READ.
    build(onAck).handleMessagesUpdate([
      {
        key: { remoteJid: '628111@s.whatsapp.net', id: 'IN1', fromMe: false, participant: undefined },
        update: { status: 4, messageTimestamp: 1_700_000_000 } as never,
      },
    ]);
    expect(onAck).not.toHaveBeenCalled();
  });

  it.each([
    ['named by its phone number', { fromMe: true, participant: '628222:58@s.whatsapp.net' }],
    ['named by its lid', { fromMe: true, remoteJid: '1700000000@broadcast', participant: '999:58@lid' }],
  ])("does not report a receipt of the account's own device, %s, as an ack", (_what, key) => {
    const onAck = jest.fn();
    build(onAck).handleMessagesUpdate([3, 4, 5].map(status => ({ key: { ...key, id: 'OWN1' }, update: { status } })));
    expect(onAck).not.toHaveBeenCalled();
  });

  it("does not report that the account's own device got a message, of a chat it does not name", () => {
    // `sent`, which can come long after a recipient confirmed the message, and names nothing to look its status up by.
    const onAck = jest.fn();
    build(onAck).handleMessagesUpdate([
      { key: { fromMe: true, participant: '628222:58@s.whatsapp.net', id: 'OWN1' }, update: { status: 2 } },
    ]);
    expect(onAck).not.toHaveBeenCalled();
  });

  it('reports the receipt of a member of a broadcast list, and the server refusing or taking a message', () => {
    const onAck = jest.fn();
    const list = '1700000000@broadcast';
    build(onAck).handleMessagesUpdate([
      {
        key: { remoteJid: list, id: 'LIST1', fromMe: true, participant: '628111:0@s.whatsapp.net' },
        update: { status: 3 },
      },
      { key: { remoteJid: list, id: 'LIST2', fromMe: true }, update: { status: 0 } },
      { key: { remoteJid: list, id: 'LIST3', fromMe: true }, update: { status: 2 } },
      { key: { id: 'NOWHERE', fromMe: true }, update: { status: 0 } },
    ]);
    expect(onAck.mock.calls).toEqual([
      ['LIST1', 'delivered', list],
      ['LIST2', 'failed', list],
      ['LIST3', 'sent', list],
      ['NOWHERE', 'failed', undefined],
    ]);
  });

  it('does not report the account reading a channel post as an ack, and reports what the server says of a post', () => {
    const onAck = jest.fn();
    const channel = '120363000000000002@newsletter';
    // Status 3 to 5 come from a receipt; 2 is the server taking a post this session sent, 0 its refusal.
    build(onAck).handleMessagesUpdate(
      [3, 4, 5, 2, 0].map(status => ({
        key: { remoteJid: channel, id: `POST${status}`, fromMe: true },
        update: { status },
      })),
    );
    expect(onAck.mock.calls).toEqual([
      ['POST2', 'sent', channel],
      ['POST0', 'failed', channel],
    ]);
  });

  it('does not report that WhatsApp refused a copy of a message it had passed on, for one device that asked', async () => {
    const onAck = jest.fn();
    const group = '120363000000000001@g.us';
    const received = new Set<string>();
    const isOneCopy = (chat: string, id: string): boolean => chat === group && received.has(id);
    build(onAck, undefined, { isOneCopy }).handleMessagesUpdate([
      { key: { remoteJid: group, id: 'M1', fromMe: true }, update: { status: 0 } },
      { key: { remoteJid: group, id: 'M2', fromMe: true }, update: { status: 0 } },
      { key: { remoteJid: group, id: 'M1', fromMe: true }, update: { status: 3 } },
    ]);
    received.add('M1'); // the library hands the receipts of a batch over after its acks
    await Promise.resolve();
    expect(onAck.mock.calls).toEqual([
      ['M1', 'delivered', group],
      ['M2', 'failed', group],
    ]);
  });

  it('reports a failed send and an update whose key carries no direction', () => {
    const onAck = jest.fn();
    build(onAck).handleMessagesUpdate([
      { key: { remoteJid: '120363000000000001@g.us', id: 'OUT2', fromMe: true }, update: { status: 0 } },
      { key: { remoteJid: '628111@s.whatsapp.net', id: 'OUT3' }, update: { status: 3 } },
    ]);
    expect(onAck).toHaveBeenNthCalledWith(1, 'OUT2', 'failed', '120363000000000001@g.us');
    expect(onAck).toHaveBeenNthCalledWith(2, 'OUT3', 'delivered', '628111@c.us');
  });

  it('still reports an event response carried on a key the account did not send', async () => {
    const onAck = jest.fn();
    const onEventResponse = jest.fn();
    build(onAck, onEventResponse).handleMessagesUpdate([
      {
        key: { remoteJid: '628111@s.whatsapp.net', id: 'EVENT1', fromMe: false },
        update: {
          status: 4,
          eventResponses: [
            {
              eventResponseMessageKey: { id: 'RSVP1', remoteJid: '628111@s.whatsapp.net', fromMe: false },
              response: { response: 1 },
            },
          ],
        },
      },
    ]);
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    expect(onAck).not.toHaveBeenCalled();
    expect(onEventResponse).toHaveBeenCalledWith(
      expect.objectContaining({ eventMessageId: 'EVENT1', responseMessageId: 'RSVP1', response: 'going' }),
    );
  });
});

describe('a message the account reads on another of its devices', () => {
  const GROUP = '120363000000000001@g.us';
  const CHANNEL = '120363000000000002@newsletter';
  const PHONE = '628111@s.whatsapp.net';
  const reads = (): { events: BaileysEvents; readElsewhere: jest.Mock } => {
    const readElsewhere = jest.fn();
    return { events: build(jest.fn(), undefined, { readElsewhere }), readElsewhere };
  };

  it.each([
    ['a one-to-one chat', PHONE, { fromMe: false }],
    ['a channel, where the receipt names the device by its lid', CHANNEL, { fromMe: true, participant: '999:58@lid' }],
  ])('lowers the unread count of %s', (_what, remoteJid, key) => {
    const { events, readElsewhere } = reads();
    events.handleMessagesUpdate([{ key: { ...key, remoteJid, id: 'IN1' }, update: { status: 4 } }]);
    expect(readElsewhere.mock.calls).toEqual([[remoteJid, 'IN1', expect.any(Function), false]]);
  });

  // The event buffer merges the receipt of the read into that of the playing when both come in one flush.
  it('tells a voice note played there from one read there', () => {
    const { events, readElsewhere } = reads();
    events.handleMessagesUpdate([{ key: { remoteJid: PHONE, fromMe: false, id: 'IN1' }, update: { status: 5 } }]);
    expect(readElsewhere.mock.calls).toEqual([[PHONE, 'IN1', expect.any(Function), true]]);
  });

  it.each([
    ['only delivered there', { remoteJid: PHONE, fromMe: false }, 3],
    ['that a contact read', { remoteJid: PHONE, fromMe: true }, 4],
    // A receipt of a status names its author as the recipient, which the library files it under.
    ['of a contact, a status', { remoteJid: PHONE, fromMe: false, participant: '628222:58@s.whatsapp.net' }, 4],
    ['in a chat the receipt does not name', { fromMe: true, participant: '628222:58@s.whatsapp.net' }, 4],
  ])('lowers no count for a message %s', (_what, key, status) => {
    const { events, readElsewhere } = reads();
    events.handleMessagesUpdate([{ key: { ...key, id: 'M1' }, update: { status } }]);
    expect(readElsewhere).not.toHaveBeenCalled();
  });

  it('lowers the count of a group for the receipt of the account alone, also with nobody told of receipts', () => {
    const { events, readElsewhere } = reads();
    const receipt = (id: string, userJid: string, stamp: object) => ({
      key: { remoteJid: GROUP, id, fromMe: false },
      receipt: { userJid, ...stamp },
    });
    events.handleMessageReceiptUpdate([
      receipt('IN1', '999@lid', { readTimestamp: 1_700_000_000 }),
      receipt('IN2', '628222@s.whatsapp.net', { readTimestamp: 1_700_000_000 }),
      receipt('IN3', '999@lid', { receiptTimestamp: 1_700_000_000 }),
      receipt('IN4', '628333@s.whatsapp.net', { readTimestamp: 1_700_000_000 }),
    ]);
    events.handleMessageReceiptUpdate([
      // The library raises a receipt event for a one-to-one chat too, beside the update above.
      { key: { remoteJid: PHONE, id: 'IN5', fromMe: false }, receipt: { userJid: '999@lid', readTimestamp: 1 } },
      // The account's own message, whose readers one stanza can name together, its other devices among them.
      { key: { remoteJid: GROUP, id: 'OUT1', fromMe: true }, receipt: { userJid: '999@lid', readTimestamp: 1 } },
    ]);
    expect(readElsewhere.mock.calls).toEqual([
      [GROUP, 'IN1', expect.any(Function)],
      [GROUP, 'IN2', expect.any(Function)],
    ]);
  });
});
