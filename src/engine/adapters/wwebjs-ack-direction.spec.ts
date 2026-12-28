import { EventEmitter } from 'events';
import type { Client } from 'whatsapp-web.js';
import { createLogger } from '../../common/services/logger.service';
import { type WwebjsEngineHost } from './wwebjs-host';
import { registerWwebjsMessageEvents } from './wwebjs-message-events';

/**
 * `message.ack` reports a delivery or read receipt of a message the account sent (docs/06 and the
 * `onMessageAck` contract). whatsapp-web.js forwards every `change:ack` of the page's message store,
 * so an ack of a message the account received must stop at the adapter.
 */
function wire(): { client: EventEmitter; onMessageAck: jest.Mock; onPollVote: jest.Mock } {
  const client = new EventEmitter();
  const onMessageAck = jest.fn();
  const onPollVote = jest.fn();
  const host = {
    logger: createLogger('wwebjs-ack-direction.spec'),
    getCallbacks: () => ({ onMessageAck, onPollVote }),
  } as unknown as WwebjsEngineHost;
  registerWwebjsMessageEvents(client as unknown as Client, host);
  return { client, onMessageAck, onPollVote };
}

describe('wwebjs message_ack direction', () => {
  it('forwards the ack of a message the account sent, with its chat', () => {
    const { client, onMessageAck } = wire();
    client.emit('message_ack', { id: { _serialized: 'OUT1' }, fromMe: true, from: 'me@c.us', to: '621@c.us' }, 3);
    expect(onMessageAck).toHaveBeenCalledWith('OUT1', 'read', '621@c.us');
  });

  it('does not forward an ack of a message the account received', () => {
    const { client, onMessageAck } = wire();
    client.emit('message_ack', { id: { _serialized: 'IN1' }, fromMe: false, from: '621@c.us', to: 'me@c.us' }, 3);
    expect(onMessageAck).not.toHaveBeenCalled();
  });

  it('forwards an ack whose direction cannot be read', () => {
    const { client, onMessageAck } = wire();
    client.emit('message_ack', { id: { _serialized: 'ACK2' }, from: 'me@c.us', to: '621@c.us' }, 2);
    expect(onMessageAck).toHaveBeenCalledWith('ACK2', 'delivered', expect.any(String));
  });
});

/**
 * The chat an ack and a vote name is the one the key of their message names, like its id and every other event of the
 * chat. WhatsApp Web files a new message in the chat of its other end, so there the two are one.
 */
describe('the chat of a wwebjs ack and vote', () => {
  const ME = '628000@c.us';
  const PHONE = '628111@c.us';
  const LID = '111222333@lid';
  const GROUP = '120363000000000001@g.us';
  const CHANNEL = '120363000000000002@newsletter';

  const ackOf = (message: Record<string, unknown>): unknown => {
    const { client, onMessageAck } = wire();
    client.emit('message_ack', message, 3);
    return (onMessageAck.mock.calls as unknown[][])[0][2];
  };
  const voteOn = (poll: Record<string, unknown>, parentMsgKey: Record<string, unknown> = {}): unknown => {
    const { client, onPollVote } = wire();
    client.emit('vote_update', {
      voter: { _serialized: LID },
      selectedOptions: [{ name: 'Yes', localId: 0 }],
      interractedAtTs: 1786000000123,
      parentMessage: poll,
      parentMsgKey,
    });
    return (onPollVote.mock.calls as Array<[{ chatId: string }]>)[0][0].chatId;
  };

  // WhatsApp renamed the keys of older messages when it moved the chat to the lid, and left their ends.
  it('is the lid for the ack of an own message older than the move of its chat', () => {
    const old = { id: { _serialized: `true_${LID}_OLD`, remote: LID }, fromMe: true, from: ME, to: PHONE };
    expect(ackOf(old)).toBe(LID);
  });

  it.each([
    ['sent', true, ME, PHONE],
    ['received', false, PHONE, ME],
  ])('is the lid for a vote on a poll %s before the move of its chat', (_kind, fromMe, from, to) => {
    expect(voteOn({ id: { _serialized: `${fromMe}_${LID}_OLD`, remote: { $1: LID } }, fromMe, from, to })).toBe(LID);
  });

  it.each([
    ['a contact', LID, ME],
    ['a contact WhatsApp keeps under the phone number', PHONE, ME],
    ['a group', GROUP, ME],
    ['a channel', CHANNEL, ME],
    ['the own statuses', 'status@broadcast', '999888777@lid'],
    ['the account itself', '999888777@lid', '999888777:12@lid'],
  ])('is unchanged for a new own message to %s', (_kind, chat, from) => {
    const sent = { id: { _serialized: `true_${chat}_NEW`, remote: chat }, fromMe: true, from, to: chat };
    expect(ackOf(sent)).toBe(chat);
    expect(voteOn(sent)).toBe(chat);
  });

  it.each([
    ['a contact', LID],
    ['a group', GROUP],
    ['a channel', CHANNEL],
  ])('is unchanged for a vote on a new poll received from %s', (_kind, chat) => {
    expect(voteOn({ id: { _serialized: `false_${chat}_NEW`, remote: chat }, fromMe: false, from: chat, to: ME })).toBe(
      chat,
    );
  });

  it('is the other end of a message whose key names no chat', () => {
    expect(ackOf({ id: { $1: 'NEW' }, fromMe: true, from: ME, to: PHONE })).toBe(PHONE);
    expect(voteOn({ id: { $1: 'NEW' }, fromMe: true, from: ME, to: PHONE })).toBe(PHONE);
  });

  it('is the one the vote names for a poll WhatsApp Web no longer holds', () => {
    expect(voteOn({}, { _serialized: `true_${LID}_GONE`, remote: { $1: LID } })).toBe(LID);
  });
});
