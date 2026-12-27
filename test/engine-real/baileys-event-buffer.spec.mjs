/**
 * What Baileys' event buffer hands the adapter when several events of one kind arrive while it is on: from a linked
 * account's connect until the offline marker, and around every node the socket processes. Through the REAL library
 * buffer, as scripts/patch-baileys-event-buffer.js leaves it, into the compiled adapter (lifecycle listeners, group and
 * RSVP handlers, session store).
 *
 * Runs over dist/ and needs the install-time patches applied (npm install runs them):
 * `npm run build && node --test test/engine-real/baileys-event-buffer.spec.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { deflateSync } from 'node:zlib';
import { createRequire } from 'node:module';
import {
  FakeChatStateStore,
  PEER,
  deliverTogether,
  lib,
  listed,
  memoryMessageStore,
  quiet,
  startSession,
  until,
  wireMessage,
} from './support/baileys-session.mjs';
import { messageNode, startSocketSession } from './support/baileys-socket.mjs';

const require = createRequire(import.meta.url);
const { BaileysAdapter } = require('../../dist/engine/adapters/baileys.adapter.js');
const { messageSecretCrypto } = await import('@whiskeysockets/baileys/lib/Utils/message-secret-crypto.js');

const GROUP = '120363000000000001@g.us';
const OTHER_GROUP = '120363000000000002@g.us';
const ADMIN = '111111111111111@lid';
const LID = '222222222222222@lid';
const PN = '6282222222222@s.whatsapp.net';

test('every change of a group that arrives in one buffer window is announced, in order', async t => {
  const reported = [];
  const { sock } = await startSession(t, { callbacks: { onGroupEvent: event => reported.push(event) } });
  sock.ev.buffer();
  sock.ev.emit('groups.update', [{ id: GROUP, subject: 'New name', author: ADMIN }]);
  sock.ev.emit('groups.update', [{ id: GROUP, desc: 'New description', author: ADMIN }]);
  sock.ev.emit('groups.update', [{ id: GROUP, announce: true, author: ADMIN }]);
  sock.ev.flush();
  assert.deepEqual(
    reported.map(event => [event.groupId, event.changes]),
    [
      [GROUP, { subject: 'New name' }],
      [GROUP, { description: 'New description' }],
      [GROUP, { announce: true }],
    ],
  );
});

test('a change that follows a snapshot of its group in one window is announced, and the snapshot is not', async t => {
  const reported = [];
  const { sock } = await startSession(t, { callbacks: { onGroupEvent: event => reported.push(event) } });
  sock.ev.buffer();
  // groupFetchAllParticipating emits the whole metadata of every group through the same event
  sock.ev.emit('groups.update', [
    { id: GROUP, subject: 'Old name', participants: [], creation: 1, subjectTime: 1, owner: ADMIN, size: 1 },
    { id: OTHER_GROUP, subject: 'Other', participants: [], creation: 1, subjectTime: 1, owner: ADMIN, size: 1 },
  ]);
  sock.ev.emit('groups.update', [{ id: GROUP, restrict: true, author: ADMIN }]);
  sock.ev.flush();
  assert.deepEqual(
    reported.map(event => [event.groupId, event.changes]),
    [[GROUP, { locked: true }]],
  );
});

test('the lid to phone pairs of a history sync emitted while the buffer is on are learned', async t => {
  const { adapter, sock } = await startSession(t);
  const history = pairs => ({ chats: [], contacts: [], messages: [], lidPnMappings: pairs, syncType: 0, progress: 50 });
  sock.ev.buffer();
  sock.ev.emit('messaging-history.set', history([{ lid: LID, pn: PN }]));
  sock.ev.emit('messaging-history.set', history([{ lid: ADMIN, pn: '6281111111111@s.whatsapp.net' }]));
  sock.ev.flush();
  assert.equal(adapter.sessionStore.resolvePhone(LID), '6282222222222');
  assert.equal(adapter.sessionStore.resolvePhone(ADMIN), '6281111111111');
});

test('every answer to one event that arrives in one buffer window is reported', async t => {
  const reported = [];
  const { sock } = await startSession(t, { callbacks: { onEventResponse: event => reported.push(event) } });
  const eventKey = { remoteJid: GROUP, id: 'EVENT1', fromMe: true };
  // One messages.update per decrypted RSVP, keyed by the event, as Utils/process-message.js emits it
  const rsvp = (guest, id, response) => [
    {
      key: eventKey,
      update: {
        eventResponses: [
          {
            eventResponseMessageKey: { remoteJid: GROUP, id, fromMe: false, participant: guest },
            senderTimestampMs: 1_786_000_000_000,
            response: { response, timestampMs: 1_786_000_000_000 },
          },
        ],
      },
    },
  ];
  sock.ev.buffer();
  sock.ev.emit('messages.update', rsvp(ADMIN, 'RSVP1', 1));
  sock.ev.emit('messages.update', rsvp(LID, 'RSVP2', 2));
  sock.ev.emit('messages.update', rsvp(ADMIN, 'RSVP3', 2));
  sock.ev.flush();
  await until(() => reported.length >= 3, 'three event responses', 10_000);
  assert.deepEqual(reported.map(event => event.responseMessageId).sort(), ['RSVP1', 'RSVP2', 'RSVP3']);
});

/**
 * An edit and a deletion also arrive as messages of their own, which the adapter judges and applies. What it has to find
 * is the message as it was sent: with its own text and time, the secret its later encrypted changes are read with, and
 * the address and key of its media.
 */
const SENT = 1_786_000_000;
const SECRET = Buffer.alloc(32, 0x42);
const PHOTO = { mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/photo', mediaKey: Buffer.alloc(32, 3) };
const BOB = '333333333333333@lid';
const sent = (message, from) =>
  wireMessage({
    id: 'FIRST',
    at: SENT,
    ...from,
    message: { ...message, messageContextInfo: { messageSecret: SECRET } },
  });
const change = (body, { id = 'CHANGE', chat = PEER, target = 'FIRST', participant } = {}) =>
  wireMessage({
    id,
    chat,
    participant,
    at: SENT + 60,
    message: { protocolMessage: { key: { remoteJid: chat, fromMe: false, id: target }, ...body } },
  });
const edit = (editedMessage, from) =>
  change({ type: 'MESSAGE_EDIT', editedMessage, timestampMs: (SENT + 60) * 1000 }, from);

/** A session that notes what it is told of a message, with the seconds since it was sent. */
async function listening(t, { callbacks, ...options } = {}) {
  const told = [];
  const messageStore = memoryMessageStore();
  const session = await startSession(t, {
    messageStore,
    callbacks: {
      onMessage: message => void told.push(['received', message.body, message.timestamp - SENT]),
      onMessageEdited: message => void told.push(['edited', message.body, message.timestamp - SENT]),
      onMessageRevoked: message => void told.push(['revoked', message.id]),
      ...callbacks?.(told),
    },
    ...options,
  });
  return { ...session, told, stored: () => messageStore.getMessage('real-session', 'FIRST') };
}

for (const [what, first, second] of [
  ['a text', { conversation: 'first' }, { conversation: 'second' }],
  ['the caption of a photo', { imageMessage: { ...PHOTO, caption: 'first' } }, { imageMessage: { caption: 'second' } }],
])
  for (const order of ['message', 'edit'])
    test(`${what} edited in the buffer window it arrives in is told as sent and then as edited, the ${order} first`, async t => {
      const { sock, told, stored } = await listening(t);
      const window = [sent(first), edit(second)];
      await deliverTogether(sock, order === 'edit' ? window.reverse() : window);
      const textOf = message => message?.conversation ?? message?.imageMessage?.caption;
      await until(async () => told.length >= 2 && textOf((await stored())?.message) === 'second', 'the edit');
      assert.deepEqual(told, [
        ['received', 'first', 0],
        ['edited', 'second', 60],
      ]);
      const { message, messageTimestamp } = await stored();
      assert.equal(Number(messageTimestamp), SENT);
      assert.equal(message.messageContextInfo.messageSecret, SECRET.toString('base64'));
      if (what === 'a text') return;
      assert.equal(message.imageMessage.url, PHOTO.url);
      assert.equal(message.imageMessage.mediaKey, PHOTO.mediaKey.toString('base64'));
    });

const FIRST = { id: 'FIRST', remoteJid: ADMIN, fromMe: false };
/** What ADMIN's device seals with the secret of its message FIRST. */
const sealed = (use, plaintext) => {
  const encIv = Buffer.alloc(12, 5);
  const ids = { originalSender: ADMIN, addonSender: ADMIN };
  return { encIv, encPayload: messageSecretCrypto.encryptAddon(plaintext, SECRET, encIv, 'FIRST', ids, use) };
};
const sealedEdit = (use, id, editedMessage, attrs) => {
  const type = lib.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT;
  const plaintext = lib.proto.Message.encode({ protocolMessage: { type, key: FIRST, editedMessage } }).finish();
  const secretEncType = { 'Event Edit': 1, 'Message Edit': 2, 'Poll Edit': 4 }[use];
  const secretEncryptedMessage = { targetMessageKey: FIRST, secretEncType, ...sealed(use, plaintext) };
  return messageNode({ from: ADMIN, id, ...attrs }, { secretEncryptedMessage });
};
/** Hands the socket stanzas that waited for the account, which Baileys takes in one buffer window. */
async function takenTogether(s, ...stanzas) {
  s.sock.ev.buffer();
  for (const stanza of stanzas) s.inject(stanza);
  // They are taken in turn, so once this is answered the last of them has been opened.
  s.inject({ tag: 'receipt', attrs: { id: 'AFTER', from: PEER, type: 'read', t: String(SENT), offline: '0' } });
  await until(() => s.written.some(xml => xml.includes('AFTER')), 'all to be taken in one window');
}
/** Hands the socket a message with its secret and an edit of it, as they come together after a reconnect. */
const injectTogether = (s, message, edit) => {
  const attrs = { from: ADMIN, id: 'FIRST', offline: '0', t: String(SENT) };
  return takenTogether(s, messageNode(attrs, { ...message, messageContextInfo: { messageSecret: SECRET } }), edit);
};

test('an encrypted edit in the buffer window of its message is told, and so is the next one', async t => {
  const told = [];
  const s = await startSocketSession(t, undefined, {
    onMessage: message => void told.push(['received', message.body]),
    onMessageEdited: message => void told.push(['edited', message.body]),
  });
  const edit = (id, conversation, attrs) => sealedEdit('Message Edit', id, { conversation }, attrs);
  await injectTogether(s, { conversation: 'first' }, edit('EDIT1', 'second', { offline: '0', t: String(SENT + 60) }));
  await s.settled(() => told.length >= 2, 'the message and its edit');
  s.inject(edit('EDIT2', 'third', { t: String(SENT + 120) }));
  await s.settled(() => told.length >= 3, 'the next edit');
  assert.deepEqual(told, [
    ['received', 'first'],
    ['edited', 'second'],
    ['edited', 'third'],
  ]);
});

/** The notice the phone sends a linked device with a chunk of its history: ADMIN's chat, which holds FIRST. */
function historySync(message, messageTimestamp) {
  const { HistorySync } = lib.proto;
  const first = {
    key: FIRST,
    messageTimestamp,
    message: { ...message, messageContextInfo: { messageSecret: SECRET } },
  };
  const conversations = [{ id: ADMIN, messages: [{ message: first }] }];
  const chunk = HistorySync.encode(HistorySync.fromObject({ syncType: 'RECENT', conversations })).finish();
  const historySyncNotification = { syncType: 'RECENT', initialHistBootstrapInlinePayload: deflateSync(chunk) };
  const phone = '6280000000000@s.whatsapp.net';
  return messageNode(
    { from: phone, recipient: phone, category: 'peer', id: 'HISTORY', offline: '0' },
    { protocolMessage: { type: 'HISTORY_SYNC_NOTIFICATION', historySyncNotification } },
  );
}
const reactionToFirst = lib.proto.Message.ReactionMessage.encode({ text: 'ok', senderTimestampMs: 1 }).finish();
const SEALED_REACTION = messageNode(
  { from: ADMIN, id: 'REACTION' },
  { encReactionMessage: { targetMessageKey: { ...FIRST, fromMe: true }, ...sealed('Enc Reaction', reactionToFirst) } },
);

test('an encrypted edit and reaction of a message only the history sync brought are told, in its buffer window and after', async t => {
  const told = [];
  const s = await startSocketSession(t, undefined, {
    onHistoryMessages: async messages => void told.push(...messages.map(({ body }) => ['history', body])),
    onMessageEdited: message => void told.push(['edited', message.body]),
    onMessageReaction: event => void told.push(['reaction', event.reaction]),
  });
  const edit = (id, conversation, attrs) => sealedEdit('Message Edit', id, { conversation }, attrs);
  const first = historySync({ conversation: 'first' }, SENT);
  await takenTogether(s, first, edit('EDIT1', 'second', { offline: '0', t: String(SENT + 60) }));
  await s.settled(() => told.length >= 2, 'the history and the edit');
  s.inject(SEALED_REACTION);
  s.inject(edit('EDIT2', 'third', { t: String(SENT + 120) }));
  await s.settled(() => told.length >= 4, 'the reaction and the next edit');
  assert.deepEqual(told, [
    ['history', 'first'],
    ['edited', 'second'],
    ['reaction', 'ok'],
    ['edited', 'third'],
  ]);
});

const { EventResponseMessage, PollVoteMessage } = lib.proto.Message;
const eventOf = name => ({ eventMessage: { name } });
const pollOf = (name, ...options) => ({
  pollCreationMessageV3: { name, options: options.map(optionName => ({ optionName })), selectableOptionsCount: 1 },
});
const going = EventResponseMessage.encode({ response: 1, timestampMs: 1 }).finish();
const maybe = PollVoteMessage.encode({ selectedOptions: [createHash('sha256').update('maybe').digest()] }).finish();
for (const [what, use, first, second, answer, told] of [
  [
    'an event',
    'Event Edit',
    eventOf('first'),
    eventOf('second'),
    { encEventResponseMessage: { eventCreationMessageKey: FIRST, ...sealed('Event Response', going) } },
    ['answered', 'second'],
  ],
  [
    'a poll',
    'Poll Edit',
    pollOf('first', 'yes', 'no'),
    pollOf('second', 'yes', 'maybe'),
    { pollUpdateMessage: { pollCreationMessageKey: FIRST, vote: sealed('Poll Vote', maybe), senderTimestampMs: 1 } },
    ['voted', 'second', 'maybe'],
  ],
])
  test(`${what} that arrives together with its own edit is told as edited, and so are the answers to it`, async t => {
    const seen = [];
    const s = await startSocketSession(t, undefined, {
      onMessage: message => void seen.push(['received', message.body, message.timestamp - SENT]),
      onMessageEdited: message => void seen.push(['edited', message.body]),
      onEventResponse: ({ eventName }) => void seen.push(['answered', eventName]),
      onPollVote: ({ pollName, selectedOptions }) => void seen.push(['voted', pollName, ...selectedOptions]),
    });
    await injectTogether(s, first, sealedEdit(use, 'EDIT', second, { offline: '0', t: String(SENT + 60) }));
    await s.settled(() => seen.length >= 1, 'the message');
    s.inject(messageNode({ from: ADMIN, id: 'ANSWER' }, answer));
    await s.settled(() => seen.length >= 2, 'the answer');
    assert.deepEqual(seen, [['received', 'second', 0], told]);
  });

for (const [what, expiration, told] of [
  ['a disappearing message are left out', 86_400, []],
  ['a message that stays are told', 0, ['reaction', 'answer']],
])
  test(`with STORE_EPHEMERAL_MESSAGES off, the encrypted reaction and answer to ${what}`, async t => {
    process.env.STORE_EPHEMERAL_MESSAGES = 'false';
    t.after(() => delete process.env.STORE_EPHEMERAL_MESSAGES);
    const seen = [];
    let history = 0;
    const s = await startSocketSession(t, undefined, {
      onHistoryMessages: async () => void history++,
      onMessageReaction: ({ messageId }) => void seen.push(messageId === 'FIRST' ? 'reaction' : 'last'),
      onEventResponse: () => void seen.push('answer'),
    });
    const { eventMessage } = eventOf('first');
    const event = { eventMessage: { ...eventMessage, contextInfo: { expiration } } };
    await takenTogether(s, historySync(event, Math.floor(Date.now() / 1000) - 60));
    await s.settled(() => history > 0, 'the history');
    s.inject(SEALED_REACTION);
    const response = { eventCreationMessageKey: FIRST, ...sealed('Event Response', going) };
    s.inject(messageNode({ from: ADMIN, id: 'ANSWER' }, { encEventResponseMessage: response }));
    await s.settled(() => seen.length >= told.length, 'what is told');
    s.inject(
      messageNode({ from: ADMIN, id: 'LAST' }, { reactionMessage: { key: { ...FIRST, id: 'OTHER' }, text: 'ok' } }),
    );
    await s.settled(() => seen.includes('last'), 'the reaction that comes after');
    assert.deepEqual(seen, [...told, 'last']);
  });

const FORGED = { conversation: 'forged' };
const REVOKE = { type: 'REVOKE' };
const RECEIVED = ['received', 'first', 0];
const REVOKED = ['revoked', 'FIRST'];
for (const [what, window, told] of [
  ['an edit by another member changes nothing', from => edit(FORGED, from(LID)), [RECEIVED]],
  ['a deletion by a member who is no admin changes nothing', from => change(REVOKE, from(LID)), [RECEIVED]],
  ['a deletion by an admin follows the message', from => change(REVOKE, from(BOB)), [RECEIVED, REVOKED]],
  ['a deletion by its sender takes the message with it', from => change(REVOKE, from(ADMIN)), [REVOKED]],
])
  for (const order of ['message', 'change'])
    test(`in the buffer window of a group message ${what}, the ${order} first`, async t => {
      const participants = [{ id: ADMIN }, { id: LID }, { id: BOB, admin: 'admin' }];
      const session = await listening(t, {
        socket: { groupMetadata: () => Promise.resolve({ id: GROUP, subject: 'Group', participants }) },
      });
      // The roster as the gateway holds it once it has sent to the group.
      await session.adapter.lifecycle.groupMetadata.read(GROUP, () => session.sock.groupMetadata(GROUP));
      const from = participant => ({ chat: GROUP, participant });
      const both = [sent({ conversation: 'first' }, from(ADMIN)), window(from)];
      await deliverTogether(session.sock, order === 'change' ? both.reverse() : both);
      const kept = !told.includes(REVOKED);
      // The changes of one message are judged in turn, so once this one is told the other has been.
      if (kept) await deliverTogether(session.sock, [edit({ conversation: 'last' }, { id: 'LAST', ...from(ADMIN) })]);
      const expected = kept ? [...told, ['edited', 'last', 60]] : told;
      await until(() => session.told.length >= expected.length, 'what the session is told');
      await settled();
      assert.deepEqual(session.told, expected);
    });

const EDITED_BEFORE = { type: 'MESSAGE_EDIT', key: { id: 'FIRST', remoteJid: PEER, fromMe: false } };
for (const [what, record] of [
  ['its message', sent({ conversation: 'first' })],
  [
    'its message as an earlier edit',
    wireMessage({
      id: 'EARLIER',
      at: SENT,
      message: { protocolMessage: { ...EDITED_BEFORE, editedMessage: { conversation: 'first' } } },
    }),
  ],
])
  test(`a change in the buffer window of the history sync that brings ${what} waits until that is stored`, async t => {
    let stored;
    const { adapter, sock, told } = await listening(t, {
      callbacks: told => ({
        onHistoryMessages: () => new Promise(resolve => (stored = resolve)),
        onMessageReaction: event => void told.push(['reaction', event.reaction]),
      }),
    });
    sock.ev.buffer();
    sock.ev.emit('messaging-history.set', {
      chats: [],
      contacts: [],
      messages: [record],
      syncType: 3,
      progress: 50,
    });
    const reaction = { reactionMessage: { key: { remoteJid: PEER, fromMe: false, id: 'FIRST' }, text: 'ok' } };
    await deliverTogether(sock, [
      edit({ conversation: 'second' }),
      wireMessage({ id: 'REACTION', at: SENT + 60, message: reaction }),
      edit({ conversation: 'of a message the sync does not bring' }, { id: 'OTHER', target: 'ELSEWHERE' }),
    ]);
    await until(() => told.length >= 1, 'the edit that waits for nothing');
    await settled();
    assert.deepEqual(told, [['edited', 'of a message the sync does not bring', 60]]);
    stored();
    await until(() => told.length >= 3, 'the edit and the reaction');
    assert.deepEqual(told.slice(1), [
      ['edited', 'second', 60],
      ['reaction', 'ok'],
    ]);
    assert.equal((await listed(adapter)).lastMessage, 'second');
  });

/**
 * The initial app-state sync of a pairing emits every mute and archive as a conditional chat update: the buffer holds
 * it until the chat's history chunk is in the same window and merges it into that chunk (Utils/chat-utils.js
 * getChatUpdateConditional). Both orders are covered: the update before its chunk, and after it.
 */
const initialSync = (id, change) => ({
  id,
  ...change,
  conditional: data => (data.historySets.chats[id] || data.chatUpserts[id] ? true : undefined),
});
const PEER_CHAT = '6283333333333@s.whatsapp.net';
const OTHER_CHAT = '6284444444444@s.whatsapp.net';
const settled = () => new Promise(resolve => setImmediate(resolve));

test('the mute and archive a pairing syncs are kept without a chat.update, and the next live change has one', async t => {
  const reported = [];
  const chatStateStore = new FakeChatStateStore();
  const { sock } = await startSession(t, {
    chatStateStore,
    callbacks: { onChatUpdate: event => reported.push(event) },
  });
  const chunk = chats => ({ chats, contacts: [], messages: [], syncType: 0, progress: 100 });
  sock.ev.buffer();
  sock.ev.emit('chats.update', [initialSync(PEER_CHAT, { muteEndTime: -1 })]);
  sock.ev.emit('messaging-history.set', chunk([{ id: PEER_CHAT, conversationTimestamp: 1_700_000_000 }]));
  sock.ev.emit('messaging-history.set', chunk([{ id: OTHER_CHAT, conversationTimestamp: 1_700_000_000 }]));
  sock.ev.emit('chats.update', [initialSync(OTHER_CHAT, { archived: true })]);
  sock.ev.flush();
  await settled();
  assert.deepEqual(reported, []);
  assert.equal(chatStateStore.get('real-session', PEER_CHAT)?.muteEndTime, -1);
  assert.equal(chatStateStore.get('real-session', OTHER_CHAT)?.archived, true);

  // A change made while the session was away comes back unconditional, in the resync's buffer window.
  sock.ev.buffer();
  sock.ev.emit('chats.update', [{ id: OTHER_CHAT, archived: false }]);
  sock.ev.flush();
  await until(() => reported.length >= 1, 'the unarchive');
  // Replayed again, it changes nothing: only the unmute after the replays is reported.
  sock.ev.emit('chats.update', [{ id: OTHER_CHAT, archived: false }]);
  sock.ev.emit('chats.update', [{ id: PEER_CHAT, muteEndTime: -1 }]);
  sock.ev.emit('chats.update', [{ id: PEER_CHAT, muteEndTime: null }]);
  await until(() => reported.length >= 2, 'the unmute');
  assert.deepEqual(reported, [
    { chatId: '6284444444444@c.us', muted: false, archived: false },
    { chatId: '6283333333333@c.us', muted: false, archived: false },
  ]);
});

/**
 * A pairing's chat update for a chat no history chunk carries waits in the buffer until no chunk is due, then leaves
 * still marked as first-sync state (scripts/patch-baileys-event-buffer.js): the adapter keeps it without a chat.update.
 */
const recentHistoryDone = { syncType: 3, status: 'complete', explicit: true };
const listedState = async adapter =>
  (await adapter.getChats()).map(chat => [chat.id, chat.muted, chat.archived]).sort();

test('the state a pairing syncs for chats no chunk carries is kept quietly, listing only a chat it shows', async t => {
  const reported = [];
  const chatStateStore = new FakeChatStateStore();
  const { adapter, sock } = await startSession(t, {
    chatStateStore,
    callbacks: { onChatUpdate: event => reported.push(event) },
  });
  sock.ev.buffer();
  sock.ev.emit('chats.update', [initialSync(PEER_CHAT, { archived: true })]);
  sock.ev.emit('chats.update', [initialSync(GROUP, { muteEndTime: -1 })]);
  sock.ev.emit('chats.update', [initialSync(OTHER_CHAT, { muteEndTime: null })]);
  sock.ev.emit('chats.update', [initialSync(PN, { muteEndTime: Date.now() - 60_000 })]);
  sock.ev.flush();
  await settled();
  assert.deepEqual(await listedState(adapter), []);
  sock.ev.emit('messaging-history.status', recentHistoryDone);
  await settled();
  assert.deepEqual(reported, []);
  assert.equal(chatStateStore.get('real-session', PEER_CHAT)?.archived, true);
  assert.equal(chatStateStore.get('real-session', GROUP)?.muteEndTime, -1);
  assert.equal(chatStateStore.get('real-session', OTHER_CHAT), undefined);
  assert.equal(chatStateStore.get('real-session', PN), undefined);
  assert.deepEqual(await listedState(adapter), [
    [GROUP, true, false],
    ['6283333333333@c.us', false, true],
  ]);
});

test('a live change of a chat whose pairing state waits is told at once over it, and a late chunk changes nothing', async t => {
  const reported = [];
  const chatStateStore = new FakeChatStateStore();
  const { adapter, sock } = await startSession(t, {
    chatStateStore,
    callbacks: { onChatUpdate: event => reported.push(event) },
  });
  const window = (...events) => {
    sock.ev.buffer();
    for (const [name, data] of events) sock.ev.emit(name, data);
    sock.ev.flush();
  };
  window(['chats.update', [initialSync(PEER_CHAT, { archived: true })]]);
  window(['chats.update', [{ id: PEER_CHAT, muteEndTime: -1 }]]);
  await until(() => reported.length >= 1, 'the mute');
  // The chat's chunk comes after, cut before the mute.
  window([
    'messaging-history.set',
    {
      chats: [{ id: PEER_CHAT, conversationTimestamp: 1_700_000_000, muteEndTime: null, archived: false }],
      contacts: [],
      messages: [],
      syncType: 6,
      progress: 100,
    },
  ]);
  await settled();
  assert.deepEqual(reported, [{ chatId: '6283333333333@c.us', muted: true, muteExpiration: 0, archived: true }]);
  assert.deepEqual(await listedState(adapter), [['6283333333333@c.us', true, true]]);
});

test('the state a pairing syncs survives a stop before the recent history is in, and the next change is told', async t => {
  const chatStateStore = new FakeChatStateStore();
  const first = await startSession(t, { chatStateStore });
  first.sock.ev.buffer();
  first.sock.ev.emit('chats.update', [initialSync(PEER_CHAT, { archived: true })]);
  first.sock.ev.flush();
  first.sock.ev.buffer();
  // A stop detaches and ends the socket unheard: no close reaches the buffer.
  await first.adapter.destroy();
  await settled();
  assert.equal(chatStateStore.get('real-session', PEER_CHAT)?.archived, true);
  const reported = [];
  const second = await startSession(t, { chatStateStore, callbacks: { onChatUpdate: event => reported.push(event) } });
  second.sock.ev.emit('chats.update', [{ id: PEER_CHAT, archived: false }]);
  await until(() => reported.length >= 1, 'the unarchive');
  assert.deepEqual(reported, [{ chatId: '6283333333333@c.us', muted: false, archived: false }]);
});

/**
 * A session whose credentials were lost links its account again over the chat states the earlier link persisted. The
 * device identity the new pairing stores in the credentials dates it, and its sync is newer than those rows.
 */
test("a new link's pairing state replaces what an earlier link left, and its own later changes stay", async t => {
  const chatStateStore = new FakeChatStateStore();
  chatStateStore.clock = Date.now();
  chatStateStore.rows.set(chatStateStore.key('real-session', PEER_CHAT), {
    muteEndTime: null,
    archived: false,
    pinned: false,
    observed: ['archived'],
    updatedAt: Date.now() - 86_400_000,
  });
  const timestamp = Math.floor(Date.now() / 1000) - 60;
  const account = { details: lib.proto.ADVDeviceIdentity.encode({ rawId: 1, timestamp, keyIndex: 1 }).finish() };
  const relink = async () => {
    const session = await startSession(t, { chatStateStore });
    session.sock.authState.creds.account = account;
    session.sock.ev.emit('connection.update', { connection: 'open' });
    return session;
  };
  const chunk = (chat, syncType) => ({ chats: [chat], contacts: [], messages: [], syncType, progress: 100 });

  const { sock } = await relink();
  sock.ev.buffer();
  sock.ev.emit('chats.update', [initialSync(PEER_CHAT, { archived: true })]);
  sock.ev.emit('messaging-history.set', chunk({ id: PEER_CHAT, conversationTimestamp: 1_700_000_000 }, 0));
  sock.ev.flush();
  await settled();
  assert.equal(chatStateStore.get('real-session', PEER_CHAT)?.archived, true);

  // Unarchived on the phone once linked, then a late chunk of the new link's full sync, after a restart.
  sock.ev.emit('chats.update', [{ id: PEER_CHAT, archived: false }]);
  await until(() => chatStateStore.get('real-session', PEER_CHAT)?.archived === false, 'the unarchive');
  const restarted = await relink();
  restarted.sock.ev.emit(
    'messaging-history.set',
    chunk({ id: PEER_CHAT, conversationTimestamp: 1_700_000_000, archived: true }, 2),
  );
  await settled();
  assert.equal(chatStateStore.get('real-session', PEER_CHAT)?.archived, false);
});

/**
 * A change made on the phone after the link, dated by the patched library (scripts/patch-baileys-sync-actions.js), and
 * a chunk of the chat's full history in one buffer window: the library merges the change into the chunk, and the change
 * is newer than what the chunk tells, whichever of the two reached the buffer first. A change from a state the session
 * never held (an unmute of a chat first seen in the chunk) is kept but not told.
 */
const LINKED_SEC = 1_765_500_000;
const AFTER_LINK_MS = (LINKED_SEC + 60) * 1000;
function syncAction(index, value) {
  const wire = lib.proto.SyncActionValue.encode(lib.proto.SyncActionValue.fromObject(value)).finish();
  return { index, syncAction: lib.proto.SyncActionData.create({ value: lib.proto.SyncActionValue.decode(wire) }) };
}
const madeAfterLink = {
  mute: syncAction(['mute', PEER_CHAT], {
    timestamp: AFTER_LINK_MS,
    muteAction: { muted: true, muteEndTimestamp: -1 },
  }),
  unmute: syncAction(['mute', PEER_CHAT], { timestamp: AFTER_LINK_MS, muteAction: { muted: false } }),
  archive: syncAction(['archive', PEER_CHAT], { timestamp: AFTER_LINK_MS, archiveChatAction: { archived: true } }),
};
const fullHistoryChunk = state => ({
  chats: [{ id: PEER_CHAT, conversationTimestamp: 1_700_000_000, ...state }],
  contacts: [],
  messages: [],
  syncType: 2,
  progress: 50,
});
// How the adapter names the chat it lists and reports.
const PEER_CHAT_LISTED = PEER_CHAT.replace('@s.whatsapp.net', '@c.us');
const UNMUTED = { muteEndTime: null, archived: false };
const MUTED = { muteEndTime: -1, archived: false };
for (const [label, chunk, steps, [muted, archived], told] of [
  [
    'a mute after the chunk',
    UNMUTED,
    ['chunk', 'mute'],
    [true, false],
    [{ muted: true, muteExpiration: 0, archived: false }],
  ],
  [
    'a mute before the chunk',
    UNMUTED,
    ['mute', 'chunk'],
    [true, false],
    [{ muted: true, muteExpiration: 0, archived: false }],
  ],
  ['an unmute before the chunk', MUTED, ['unmute', 'chunk'], [false, false], []],
  [
    'a mute before and an archive after the chunk',
    UNMUTED,
    ['mute', 'chunk', 'archive'],
    [true, true],
    [{ muted: true, muteExpiration: 0, archived: true }],
  ],
])
  test(`${label}: a change made after the link wins over the history chunk one buffer window merges it into`, async t => {
    const reported = [];
    const { adapter, sock } = await startSession(t, {
      chatStateStore: new FakeChatStateStore(),
      callbacks: { onChatUpdate: event => reported.push(event) },
    });
    sock.authState.creds.account = { details: lib.proto.ADVDeviceIdentity.encode({ timestamp: LINKED_SEC }).finish() };
    sock.ev.emit('connection.update', { connection: 'open' });
    sock.ev.buffer();
    for (const step of steps) {
      if (step === 'chunk') sock.ev.emit('messaging-history.set', fullHistoryChunk(chunk));
      else lib.processSyncAction(madeAfterLink[step], sock.ev, sock.user, undefined, quiet);
    }
    sock.ev.flush();
    const expected = JSON.stringify([[PEER_CHAT_LISTED, muted, archived]]);
    await until(async () => JSON.stringify(await listedState(adapter)) === expected, `the chat listed as ${expected}`);
    await settled();
    assert.deepEqual(
      reported,
      told.map(change => ({ chatId: PEER_CHAT_LISTED, ...change })),
    );
  });

/**
 * Baileys' autoConnect end() emits connection.update('close') and immediately calls ev.destroy()
 * without flushing buffered events. Over a real makeWASocket dialing a closed loopback port (so
 * Baileys' own end() runs on ECONNREFUSED), buffered offline messages must survive transient close
 * because the adapter's close handler flushes the event buffer before ev.destroy() runs.
 */
test('buffered offline messages survive a transient close through real makeWASocket end()', async t => {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));

  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-real-end-flush-'));
  const messageStore = memoryMessageStore();
  const delivered = [];
  const adapter = new BaileysAdapter({
    sessionId: 'real-end-flush',
    dbSessionId: 'db-real-end-flush',
    authDir,
    messageStore,
  });
  t.after(async () => {
    await adapter.destroy();
    fs.rmSync(authDir, { recursive: true, force: true });
  });

  // Seed logged-in credentials so real makeWASocket activates ev.buffer() in startConnection().
  const creds = {
    ...lib.initAuthCreds(),
    me: { id: '6280000000000:3@s.whatsapp.net', lid: '99999999999999:3@lid', name: 'Gateway' },
    account: {
      details: lib.proto.ADVDeviceIdentity.encode({ rawId: 1, timestamp: 1_700_000_000, keyIndex: 1 }).finish(),
    },
  };
  fs.mkdirSync(adapter.authPath, { recursive: true });
  fs.writeFileSync(path.join(adapter.authPath, 'creds.json'), JSON.stringify(creds, lib.BufferJSON.replacer));

  let createdSock;
  let sawConnectingBuffered = false;
  let sawClose = false;
  const offlineMsg = wireMessage({
    id: 'OFFLINE-TRANSIENT-CLOSE-1',
    chat: PEER_CHAT,
    at: 1_700_000_000,
    message: { conversation: 'survived transient drop' },
  });

  adapter.lifecycle.lib = {
    ...lib,
    default: config => {
      const sock = lib.default({
        ...config,
        waWebSocketUrl: `ws://127.0.0.1:${port}`,
        logger: quiet,
      });
      createdSock = sock;
      sock.ev.on('connection.update', update => {
        if (update.connection === 'connecting' && !sawConnectingBuffered) {
          sawConnectingBuffered = sock.ev.isBuffering();
          // Queue an offline message while Baileys' own startup buffer is active.
          sock.ev.emit('messages.upsert', { messages: [offlineMsg], type: 'append' });
          assert.equal(delivered.length, 0, 'message must remain buffered before close');
        }
        if (update.connection === 'close') {
          sawClose = true;
        }
      });
      return sock;
    },
  };

  await adapter.initialize({
    onMessage: msg => delivered.push(msg),
    onMessageCreate: () => undefined,
  });

  await until(
    () => sawClose && delivered.length >= 1 && messageStore.rows.has('OFFLINE-TRANSIENT-CLOSE-1'),
    'buffered offline message flushed when real makeWASocket end() ran on ECONNREFUSED',
    5_000,
  );
  assert.equal(sawConnectingBuffered, true);
  assert.equal(createdSock.ev.isBuffering(), false);
  assert.equal(delivered[0].id, 'OFFLINE-TRANSIENT-CLOSE-1');
  assert.equal(delivered[0].body, 'survived transient drop');
});

test('a message buffered when the session stops is kept, and the next engine delivers it', async t => {
  const kept = [];
  const delivered = [];
  const messageStore = memoryMessageStore();
  const { adapter, sock } = await startSession(t, {
    messageStore,
    callbacks: {
      onInboundUnreadable: entry => kept.push(entry),
      onMessage: msg => delivered.push(msg),
    },
  });

  await deliverTogether(
    sock,
    [wireMessage({ id: 'OFFLINE-STOP-1', at: 1_700_000_000, message: { conversation: 'kept across a stop' } })],
    { flush: false },
  );
  assert.equal(sock.ev.isBuffering(), true);
  assert.equal(delivered.length, 0);

  await adapter.disconnect();
  sock.ev.destroy();

  assert.deepEqual(
    kept.map(k => k.messageId),
    ['OFFLINE-STOP-1'],
  );
  assert.equal(kept[0].targetId, 'OFFLINE-STOP-1');
  assert.equal(kept[0].teardown, true);
  assert.equal(kept[0].account, '6280000000000');
  assert.equal(delivered.length, 0);
  assert.equal(messageStore.rows.has('OFFLINE-STOP-1'), false);

  const delivered2 = [];
  const second = await startSession(t, {
    messageStore,
    callbacks: { onMessage: msg => delivered2.push(msg) },
  });
  assert.equal(await second.adapter.redeliverInbound(kept[0].raw), true);
  assert.equal(delivered2.length, 1);
  assert.equal(delivered2[0].id, 'OFFLINE-STOP-1');
  assert.equal(delivered2[0].body, 'kept across a stop');
});

test('a message buffered when the connection is replaced (440) is kept', async t => {
  const kept = [];
  const delivered = [];
  const messageStore = memoryMessageStore();
  const { adapter, sock } = await startSession(t, {
    messageStore,
    callbacks: {
      onInboundUnreadable: entry => kept.push(entry),
      onMessage: msg => delivered.push(msg),
    },
  });

  await deliverTogether(
    sock,
    [wireMessage({ id: 'OFFLINE-440-1', at: 1_700_000_000, message: { conversation: 'kept across 440' } })],
    { flush: false },
  );
  assert.equal(sock.ev.isBuffering(), true);
  assert.equal(delivered.length, 0);

  sock.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 440 } } },
  });
  sock.ev.destroy();

  assert.equal(adapter.getStatus(), 'failed');
  await until(() => kept.length >= 1, 'kept message after 440');
  await settled();
  assert.deepEqual(
    kept.map(k => k.messageId),
    ['OFFLINE-440-1'],
  );
  assert.equal(kept[0].teardown, true);
  assert.equal(delivered.length, 0);
});
