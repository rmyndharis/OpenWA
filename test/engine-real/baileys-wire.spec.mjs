/**
 * What the compiled adapter makes of stanzas the library's REAL socket worked on: a scheduled message, sealed until its
 * key comes, the containers WhatsApp wraps ordinary content in, what it shows nowhere, the copies it sends beside a
 * photo or video, a disappearing timer that was switched off, the answers to a group's adds and join requests, and the
 * receipts of the account's own devices and of several recipients at once.
 *
 * Runs over dist/: `npm run build && node --test test/engine-real/baileys-wire.spec.mjs`.
 * No WhatsApp account, no traffic beyond the loopback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CHAT, PEER, lib, quiet, until } from './support/baileys-session.mjs';
import { messageNode, startSocketSession } from './support/baileys-socket.mjs';

const { encryptScheduledMessage } = await import('@whiskeysockets/baileys/lib/Utils/scheduled-messages.js');
const { processHistoryMessage } = await import('@whiskeysockets/baileys/lib/Utils/history.js');

const now = () => Math.floor(Date.now() / 1000);
/** When the credentials of a session of ./support/baileys-socket.mjs say the account was linked. */
const LINKED_AT = 1_700_000_000;
const seen = session => session.received.map(({ id, type, body }) => [id, type, body]);
const unread = async session => (await session.adapter.getChats()).find(chat => chat.id === CHAT)?.unreadCount;

const notice = (op_name, data) => ({
  tag: 'notification',
  attrs: { id: `N-${op_name}`, type: 'mex', from: 's.whatsapp.net', t: String(now()) },
  content: [{ tag: 'update', attrs: { op_name }, content: Buffer.from(JSON.stringify({ data })) }],
});
const cancelled = (attrs, key, rkid) =>
  messageNode(attrs, { protocolMessage: { type: 'MESSAGE_UNSCHEDULE', key } }, [
    { tag: 'meta', attrs: { type: 'scheduled_message' }, content: [{ tag: 'key', attrs: { rkid } }] },
  ]);

/**
 * A message scheduled by PEER as it comes live and in a history sync, the notification that brings its key when it is
 * due, and its cancellation.
 */
function scheduled(id, body) {
  const { wrapped, revealKey, revealKeyId: rkid } = encryptScheduledMessage({ conversation: body });
  const st = String(now());
  const key = { tag: 'key', attrs: { rkid } };
  const payload = { rkid, rk: Buffer.from(revealKey).toString('base64'), chat_jid: PEER, st };
  return {
    sealed: messageNode({ from: PEER, id }, wrapped, [
      { tag: 'meta', attrs: { type: 'scheduled_message', st }, content: [key] },
    ]),
    due: notice('NotificationScheduledMessageReveal', { xwa2_notify_scheduled_message_reveal: payload }),
    record: { key: { remoteJid: PEER, fromMe: false, id }, message: wrapped, pushName: 'Bob' },
    cancelled: cancelled({ from: PEER, id: `C-${id}` }, { remoteJid: PEER, fromMe: false, id }, rkid),
  };
}

const folderOf = session => path.join(session.adapter.authPath, 'scheduled-messages');
const waiting = session =>
  fs.existsSync(folderOf(session))
    ? fs.readdirSync(folderOf(session)).filter(name => name.endsWith('.json')).length
    : 0;

test('a scheduled message is announced once, with its content, and counted unread when it is due', async t => {
  const session = await startSocketSession(t);
  const message = scheduled('S1', 'see you at nine');
  session.inject(message.sealed);
  await session.settled(() => waiting(session) === 1, 'the sealed message to be kept');
  // One that comes after it, so the sealed one had its turn.
  session.inject(messageNode({ from: '6282222222222@s.whatsapp.net', id: 'PLAIN' }, { conversation: 'hello' }));
  await session.settled(() => session.received.length > 0, 'the plain message');
  assert.deepEqual(seen(session), [['PLAIN', 'text', 'hello']]);
  assert.ok(!(await unread(session)), 'nothing to read yet');

  session.inject(message.due);
  await session.settled(() => session.received.length > 1, 'the scheduled message');
  assert.deepEqual(seen(session)[1], ['S1', 'text', 'see you at nine']);
  await session.settled(() => waiting(session) === 0, 'the kept copy to go');
  assert.equal(await unread(session), 1);
});

test('a scheduled message that is due after a restart is announced and counted unread', async t => {
  const first = await startSocketSession(t);
  const message = scheduled('S1', 'see you at nine');
  first.inject(message.sealed);
  await first.settled(() => waiting(first) === 1, 'the sealed message to be kept');
  await first.stop();

  const second = await startSocketSession(t, first);
  second.inject(message.due);
  await second.settled(() => second.received.length > 0, 'the scheduled message');
  assert.deepEqual(seen(second), [['S1', 'text', 'see you at nine']]);
  await second.settled(() => waiting(second) === 0, 'the kept copy to go');
  assert.equal(await unread(second), 1);
});

test('a scheduled message and its key in one window of the event buffer count as one', async t => {
  const session = await startSocketSession(t);
  const message = scheduled('S1', 'see you at nine');
  session.sock.ev.buffer();
  session.inject(message.sealed);
  await until(() => waiting(session) === 1, 'the sealed message to be kept');
  session.inject(message.due);
  await until(() => waiting(session) === 0, 'the key to be used');
  await session.settled(() => session.received.length > 0, 'the scheduled message');
  assert.deepEqual(seen(session), [['S1', 'text', 'see you at nine']]);
  assert.equal(await unread(session), 1);
});

/** A message the account scheduled on its phone, as a history sync brings it, and the notice that it was sent. */
function ownScheduled(id, message, { at = now() + 3600, ...record } = {}) {
  const rkid = `key-of-${id}`;
  return {
    record: {
      key: { remoteJid: PEER, fromMe: true, id },
      message,
      messageTimestamp: now() - 60,
      scheduledMessageMetadata: { revealKeyId: rkid, revealKey: Buffer.alloc(32, 7), scheduledTime: at },
      ...record,
    },
    sent: notice('NotificationScheduledMessagePost', {
      xwa2_notify_scheduled_message_post: { rkid, status: 'SUCCESS' },
    }),
    at,
  };
}

/** A linked session, with what its history and the account's own messages were made of. */
async function linked(t) {
  const history = [];
  const own = [];
  const session = await startSocketSession(t, undefined, {
    onHistoryMessages: async messages => void history.push(...messages.map(({ id, type, body }) => [id, type, body])),
    onMessageCreate: message => own.push(message),
  });
  return Object.assign(session, { history, own });
}

/** Brings the session a chunk of the history sync that holds these records. */
function bringHistory(session, ...records) {
  const { HistorySync } = lib.proto;
  const sync = { syncType: 'RECENT', conversations: [{ id: PEER, messages: records.map(message => ({ message })) }] };
  const chunk = HistorySync.decode(HistorySync.encode(HistorySync.fromObject(sync)).finish());
  session.sock.ev.emit('messaging-history.set', { ...processHistoryMessage(chunk), isLatest: true });
}

async function linkedWith(t, ...records) {
  const session = await linked(t);
  bringHistory(session, ...records);
  return session;
}
const PLAIN = { key: { remoteJid: PEER, fromMe: true, id: 'PLAIN' }, message: { conversation: 'hello' } };

test('a message a contact scheduled before the link is announced when it is due', async t => {
  const message = scheduled('S1', 'see you at nine');
  const session = await linkedWith(t, message.record, PLAIN);
  await session.settled(() => session.history.length > 0, 'the history');
  assert.deepEqual(session.history, [['PLAIN', 'text', 'hello']]);
  assert.equal(waiting(session), 1);

  session.inject(message.due);
  await session.settled(() => session.received.length > 0, 'the scheduled message');
  assert.deepEqual(seen(session), [['S1', 'text', 'see you at nine']]);
  assert.equal(session.received[0].contact?.pushName, 'Bob');
  await session.settled(() => waiting(session) === 0, 'the kept copy to go');
  assert.equal(await unread(session), 1);
});

test('a scheduled message whose key came before the history that holds it is announced, dated when it came', async t => {
  const message = scheduled('S1', 'see you at nine');
  const session = await linked(t);
  session.inject(message.due);
  await session.settled(() => waiting(session) === 1, 'the key to be kept');
  const [file] = fs.readdirSync(folderOf(session)).map(name => path.join(folderOf(session), name));
  const { at, ...kept } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cameAt = at - 600_000;
  fs.writeFileSync(file, JSON.stringify({ at: cameAt, ...kept }));

  bringHistory(session, message.record, PLAIN);
  await session.settled(() => session.received.length > 0, 'the scheduled message');
  assert.deepEqual(seen(session), [['S1', 'text', 'see you at nine']]);
  assert.equal(session.received[0].timestamp, Math.floor(cameAt / 1000));
  assert.equal(session.received[0].contact?.pushName, 'Bob');
  await session.settled(() => session.history.length > 0, 'the history');
  assert.deepEqual(session.history, [['PLAIN', 'text', 'hello']]);
  assert.equal(await unread(session), 1);
  assert.equal(waiting(session), 0);
});

test('a scheduled message is announced once however closely its key and its history come', async t => {
  const session = await linked(t);
  const messages = Array.from({ length: 12 }, (_, i) => scheduled(`S${i}`, `number ${i}`));
  for (const [i, { due, record }] of messages.entries()) {
    const steps = [() => session.inject(due), () => bringHistory(session, record)];
    if (i % 2) steps.reverse();
    steps[0]();
    for (let turn = 0; turn < i / 2; turn++) await new Promise(setImmediate);
    steps[1]();
  }
  await session.settled(() => session.received.length >= messages.length, 'every scheduled message');
  await session.settled(() => waiting(session) === 0, 'the kept copies to go');
  assert.deepEqual(seen(session).sort(), messages.map((_, i) => [`S${i}`, 'text', `number ${i}`]).sort());
});

test('a message the account scheduled before the link is reported when it is sent, not before', async t => {
  const message = ownScheduled('O1', { conversation: 'on my way' }, { ephemeralDuration: 86400 });
  const session = await linkedWith(t, message.record, PLAIN);
  await session.settled(() => session.history.length > 0, 'the history');
  assert.deepEqual(session.history, [['PLAIN', 'text', 'hello']]);
  const chat = async () => (await session.adapter.getChats()).find(({ id }) => id === CHAT)?.lastMessage;
  assert.equal(await chat(), 'hello');

  session.inject(message.sent);
  await session.settled(() => session.own.length > 0, 'the scheduled message');
  const [{ id, body, fromMe, timestamp, ephemeralDuration }] = session.own;
  assert.deepEqual(
    { id, body, fromMe, timestamp, ephemeralDuration },
    { id: 'O1', body: 'on my way', fromMe: true, timestamp: message.at, ephemeralDuration: 86400 },
  );
  assert.equal(await chat(), 'on my way');
  assert.equal(waiting(session), 0);
});

test('a message the account scheduled before the link keeps its mentions, its timer and its secret', async t => {
  const text = { text: '@Bob on my way', contextInfo: { mentionedJid: [PEER] } };
  const secret = Buffer.alloc(32, 9);
  const more = { ephemeralDuration: 86400, messageSecret: secret };
  const message = ownScheduled('O1', { extendedTextMessage: text }, more);
  const session = await linkedWith(t, message.record);
  await session.settled(() => waiting(session) === 1, 'the message to be kept');
  session.inject(message.sent);
  await session.settled(() => session.own.length > 0, 'the scheduled message');
  const [{ body, mentionedIds, ephemeralDuration }] = session.own;
  assert.deepEqual(
    { body, mentionedIds, ephemeralDuration },
    { body: '@Bob on my way', mentionedIds: [CHAT], ephemeralDuration: 86400 },
  );
  await session.settled(() => session.messageStore.rows.has('O1'), 'the stored copy');
  const stored = await session.messageStore.getMessage('db-s1', 'O1');
  assert.deepEqual(Buffer.from(stored.message.messageContextInfo.messageSecret), secret);
});

test('a message the account scheduled that went out before the history came is reported as sent', async t => {
  const more = { ephemeralDuration: 86400, pushName: 'A name of old' };
  const message = ownScheduled('O1', { conversation: 'on my way' }, { at: now() - 5, ...more });
  const soon = ownScheduled('O2', { conversation: 'by a clock ahead of ours' }, { at: now() + 30 });
  const session = await linked(t);
  session.inject(message.sent);
  session.inject(soon.sent);
  bringHistory(session, message.record, soon.record, PLAIN);
  await session.settled(() => session.own.length > 1, 'the scheduled messages');
  assert.deepEqual(
    session.own.map(({ id, body, timestamp, ephemeralDuration }) => ({ id, body, timestamp, ephemeralDuration })),
    [
      { id: 'O1', body: 'on my way', timestamp: message.at, ephemeralDuration: 86400 },
      { id: 'O2', body: 'by a clock ahead of ours', timestamp: soon.at, ephemeralDuration: undefined },
    ],
  );
  await session.settled(() => session.history.length > 0, 'the history');
  assert.deepEqual(session.history, [['PLAIN', 'text', 'hello']]);
  assert.equal(waiting(session), 0);
  assert.equal(session.sock.authState.creds.me.name, 'Gateway');
});

test('a scheduled message the disk refuses to keep is stored with the history when it is in the clear', async t => {
  const session = await linked(t);
  fs.writeFileSync(folderOf(session), 'in the way');
  const own = ownScheduled('O1', { conversation: 'on my way' });
  bringHistory(session, scheduled('S1', 'see you at nine').record, own.record, PLAIN);
  await session.settled(() => session.history.length > 0, 'the history');
  assert.deepEqual(session.history, [
    ['O1', 'text', 'on my way'],
    ['PLAIN', 'text', 'hello'],
  ]);
});

test('a message that was sent before the link, or that lacks its key, is stored with the history', async t => {
  const past = ownScheduled('O1', { conversation: 'sent already' }, { at: LINKED_AT - 60 });
  const keyless = ownScheduled('O2', { conversation: 'no key' }).record;
  delete keyless.scheduledMessageMetadata.revealKey;
  const session = await linkedWith(t, past.record, keyless);
  await session.settled(() => session.history.length > 0, 'the history');
  assert.deepEqual(session.history, [
    ['O1', 'text', 'sent already'],
    ['O2', 'text', 'no key'],
  ]);
  assert.equal(waiting(session), 0);
});

test('a message scheduled before the link and cancelled before its time is never reported', async t => {
  const message = scheduled('S1', 'see you at nine');
  const own = ownScheduled('O1', { conversation: 'on my way' });
  const session = await linkedWith(t, message.record, own.record, PLAIN);
  await session.settled(() => waiting(session) === 2, 'both to be kept');
  const { revealKeyId } = own.record.scheduledMessageMetadata;
  session.inject(message.cancelled);
  session.inject(
    cancelled({ from: '6280000000000@s.whatsapp.net', recipient: PEER, id: 'C-O1' }, own.record.key, revealKeyId),
  );
  await session.settled(() => waiting(session) === 0, 'the kept copies to go');
  session.inject(message.due);
  session.inject(own.sent);
  session.inject(messageNode({ from: PEER, id: 'LATER' }, { conversation: 'still here' }));
  await session.settled(() => session.received.length > 0, 'a later message');
  assert.deepEqual(seen(session), [['LATER', 'text', 'still here']]);
  assert.deepEqual(session.own, []);
});

const inside = message => ({ message });
const poll = { name: 'Lunch?', options: [{ optionName: 'Yes' }, { optionName: 'No' }], selectableOptionsCount: 1 };
const CONTAINERS = {
  spoilerMessage: [inside({ conversation: 'spoiler' }), 'text', 'spoiler'],
  groupMentionedMessage: [inside({ extendedTextMessage: { text: '@group hi' } }), 'text', '@group hi'],
  questionMessage: [inside({ conversation: 'which one?' }), 'text', 'which one?'],
  questionReplyMessage: [inside({ conversation: 'that one' }), 'text', 'that one'],
  botInvokeMessage: [inside({ conversation: '@bot hi' }), 'text', '@bot hi'],
  newsletterAdminProfileMessage: [inside({ conversation: 'from the editor' }), 'text', 'from the editor'],
  newsletterAdminProfileStatusMessage: [inside({ conversation: 'editor status' }), 'text', 'editor status'],
  newsletterScheduledMessage: [inside({ conversation: 'on schedule' }), 'text', 'on schedule'],
  botForwardedMessage: [inside({ conversation: 'a bot said' }), 'text', 'a bot said'],
  botGroupParticipantMessage: [inside({ conversation: 'bot in a group' }), 'text', 'bot in a group'],
  audioStickerPackMessage: [inside({ conversation: 'a pack with sound' }), 'text', 'a pack with sound'],
  lottieStickerMessage: [inside({ stickerMessage: { mimetype: 'image/webp' } }), 'sticker', ''],
  audioStickerMessage: [inside({ stickerMessage: { mimetype: 'image/webp' } }), 'sticker', ''],
  pollCreationMessageV6: [poll, 'poll', 'Lunch?'],
};

test('a scheduled message cancelled before the history that holds it came is not reported', async t => {
  const message = scheduled('S1', 'see you at nine');
  const own = ownScheduled('O1', { conversation: 'on my way' }, { at: now() - 5 });
  const { revealKeyId } = own.record.scheduledMessageMetadata;
  const session = await linked(t);
  session.inject(message.cancelled);
  session.inject(
    cancelled({ from: '6280000000000@s.whatsapp.net', recipient: PEER, id: 'C-O1' }, own.record.key, revealKeyId),
  );
  await session.settled(() => waiting(session) === 2, 'both cancellations to be noted');
  bringHistory(session, message.record, own.record, PLAIN);
  await session.settled(() => session.history.length > 0, 'the history');
  session.inject(messageNode({ from: PEER, id: 'LATER' }, { conversation: 'still here' }));
  await session.settled(() => session.received.length > 0, 'a later message');
  assert.deepEqual(seen(session), [['LATER', 'text', 'still here']]);
  assert.deepEqual(session.own, []);
  assert.deepEqual(session.history, [['PLAIN', 'text', 'hello']]);
});

test('a scheduled message that a later part of the history holds again is not taken up twice', async t => {
  const message = scheduled('S1', 'see you at nine');
  const own = ownScheduled('O1', { conversation: 'on my way' });
  const session = await linkedWith(t, message.record, own.record);
  await session.settled(() => waiting(session) === 2, 'both to be kept');
  const { revealKeyId } = own.record.scheduledMessageMetadata;
  session.inject(message.due);
  session.inject(
    cancelled({ from: '6280000000000@s.whatsapp.net', recipient: PEER, id: 'C-O1' }, own.record.key, revealKeyId),
  );
  await session.settled(() => waiting(session) === 0, 'the kept copies to go');
  // The copy can be gone before the message is announced.
  await session.settled(() => session.received.length > 0, 'the scheduled message');

  bringHistory(
    session,
    message.record,
    ownScheduled('O1', { conversation: 'on my way' }, { at: now() - 5 }).record,
    PLAIN,
  );
  await session.settled(() => session.history.length > 0, 'the history');
  session.inject(messageNode({ from: PEER, id: 'LATER' }, { conversation: 'still here' }));
  await session.settled(() => session.received.length > 1, 'a later message');
  assert.deepEqual(seen(session), [
    ['S1', 'text', 'see you at nine'],
    ['LATER', 'text', 'still here'],
  ]);
  assert.deepEqual(session.own, []);
  assert.deepEqual(session.history, [['PLAIN', 'text', 'hello']]);
  assert.equal(waiting(session), 0);
});

test('the content inside a container WhatsApp wraps it in is announced as itself', async t => {
  const session = await startSocketSession(t);
  for (const [name, [value, type, body]] of Object.entries(CONTAINERS)) {
    session.inject(messageNode({ from: PEER, id: name }, { [name]: value }));
    await session.settled(() => session.received.some(message => message.id === name), name);
    assert.deepEqual(seen(session).at(-1), [name, type, body]);
  }
});

const setting = protocolMessage => inside({ protocolMessage });
const SHOWN_NOWHERE = {
  statusNotificationMessage: { originalMessageKey: { id: 'ST1' }, type: 'STATUS_RESHARE' },
  associatedChildMessage: inside({ statusNotificationMessage: { originalMessageKey: { id: 'ST1' } } }),
  pollAddOptionMessage: { pollCreationMessageKey: { id: 'POLL1' }, addOption: { optionName: 'Maybe' } },
  groupRootKeyShare: { keys: [{ keyId: 'k1' }] },
  rootSecretDistributeMessage: { chatJid: PEER },
  limitSharingMessage: setting({ type: 'LIMIT_SHARING', limitSharing: { sharingLimited: true } }),
  acp2SettingMessage: setting({ type: 'LIMIT_SHARING' }),
  botInvokeMessage: setting({ type: 'REQUEST_WELCOME_MESSAGE' }),
};

test('what WhatsApp shows nowhere is not announced and leaves the chat read', async t => {
  const session = await startSocketSession(t);
  const arrived = new Set();
  session.sock.ev.on('messages.upsert', ({ messages }) => messages.forEach(({ key }) => arrived.add(key.id)));
  for (const [name, value] of Object.entries(SHOWN_NOWHERE)) {
    session.inject(messageNode({ from: PEER, id: name }, { [name]: value }));
    await session.settled(() => arrived.has(name), name);
  }
  session.inject(messageNode({ from: '6282222222222@s.whatsapp.net', id: 'PLAIN' }, { conversation: 'hello' }));
  await session.settled(() => session.received.some(message => message.id === 'PLAIN'), 'the plain message');
  assert.deepEqual(seen(session), [['PLAIN', 'text', 'hello']]);
  assert.ok(!(await unread(session)), 'the chat is not listed unread');
});

test('the copy a phone sends beside a video names the video it copies', async t => {
  const session = await startSocketSession(t);
  const video = { videoMessage: { mimetype: 'video/mp4', caption: 'party' } };
  const copyOf = associationType => ({
    associatedChildMessage: inside(video),
    messageContextInfo: { messageAssociation: { associationType, parentMessageKey: { id: 'VIDEO' } } },
  });
  session.inject(messageNode({ from: PEER, id: 'VIDEO' }, video));
  session.inject(messageNode({ from: PEER, id: 'HD' }, copyOf('HD_VIDEO_DUAL_UPLOAD')));
  session.inject(messageNode({ from: PEER, id: 'HEVC' }, copyOf('HEVC_VIDEO_DUAL_UPLOAD')));
  await session.settled(() => session.received.length === 3, 'the video and its copies');
  assert.deepEqual(Object.fromEntries(session.received.map(({ id, hdCopyOf }) => [id, hdCopyOf])), {
    VIDEO: undefined,
    HD: 'VIDEO',
    HEVC: 'VIDEO',
  });
});

test('a group call is reported as a call and not as a message too', async t => {
  const session = await startSocketSession(t);
  const offer = { 'call-id': 'CALL1', 'call-creator': PEER, type: 'group' };
  session.inject({
    tag: 'call',
    attrs: { from: PEER, id: 'STANZA1', t: String(now()) },
    content: [{ tag: 'offer', attrs: offer, content: [{ tag: 'audio', attrs: { enc: 'opus', rate: '16000' } }] }],
  });
  await session.settled(() => session.calls.length > 0, 'the call');
  session.inject(messageNode({ from: '6282222222222@s.whatsapp.net', id: 'PLAIN' }, { conversation: 'hello' }));
  await session.settled(() => session.received.some(message => message.id === 'PLAIN'), 'the plain message');
  assert.deepEqual(
    session.calls.map(({ callId, isGroup }) => [callId, isGroup]),
    [['CALL1', true]],
  );
  assert.deepEqual(seen(session), [['PLAIN', 'text', 'hello']]);
});

test('a group WhatsApp suspends or releases, and reports to its admins switched on or off, tell of an update', async t => {
  const told = [];
  const session = await startSocketSession(t, undefined, { onGroupEvent: event => told.push(event) });
  const from = '120363000000000000@g.us';
  const tags = ['suspended', 'unsuspended', 'allow_admin_reports', 'not_allow_admin_reports'];
  for (const tag of tags) {
    session.inject({
      tag: 'notification',
      attrs: { id: tag, type: 'w:gp2', from, participant: PEER, t: String(now()) },
      content: [{ tag, attrs: {} }],
    });
  }
  await session.settled(() => told.length >= tags.length, 'the updates');
  assert.deepEqual(
    told.map(({ kind, groupId, changes }) => [kind, groupId, changes]),
    tags.map(() => ['update', from, {}]),
  );
});

const DAY = 86_400;
const timed = (id, setAt, sentAgo) =>
  messageNode(
    { from: PEER, id, t: String(now() - sentAgo) },
    { extendedTextMessage: { text: id, contextInfo: { expiration: DAY, ephemeralSettingTimestamp: String(setAt) } } },
  );
const switchedOff = sentAgo =>
  messageNode({ from: PEER, id: 'OFF', t: String(now() - sentAgo) }, { protocolMessage: { type: 3 } });

for (const [name, stanzas] of [
  // Messages of a backlog, all older than now, from a contact whose clock runs five minutes ahead.
  ['by a contact whose clock runs ahead', () => [timed('ON', now() + 200, 100), switchedOff(90)]],
  // The sender of LATE had not received the change yet.
  [
    'before a message that still names the old setting',
    () => [timed('ON', now() - 7200, 100), switchedOff(90), timed('LATE', now() - 7200, 50)],
  ],
]) {
  test(`a disappearing timer stays off when it was switched off ${name}`, async t => {
    const session = await startSocketSession(t);
    const timer = () => session.adapter.sessionStore.getEphemeralExpiration(PEER);
    const [on, ...later] = stanzas();
    session.inject(on);
    await session.settled(() => timer() === DAY, 'the timer to be learned');
    for (const stanza of later) session.inject(stanza);
    session.inject(messageNode({ from: '6282222222222@s.whatsapp.net', id: 'PLAIN' }, { conversation: 'hello' }));
    await session.settled(() => session.received.some(message => message.id === 'PLAIN'), 'the plain message');
    assert.ok(!timer(), `the timer reads ${timer()}`);
  });
}

const GROUP = '120363000000000000@g.us';

/** Answers the next request about the group that holds a `tag` node, and returns the ids of the people it named. */
async function answerGroupRequest(session, tag, content) {
  const find = () => session.written.find(xml => xml.startsWith('<iq ') && xml.includes(`<${tag}`));
  await until(find, `the ${tag} request`);
  const xml = find();
  session.written.length = 0;
  const [, id] = / id='([^']*)'/.exec(xml);
  session.sock.ws.emit(`TAG:${id}`, { tag: 'iq', attrs: { id, type: 'result', from: GROUP }, content: [content] });
  return [...xml.matchAll(/<participant jid='([^']*)'/g)].map(([, jid]) => jid);
}

test('an add answers each person by the number they were named by, one without an account among them', async t => {
  const session = await startSocketSession(t);
  const adding = session.adapter.addParticipants(GROUP, ['6281111111111', '6282222222222', '6283333333333']);
  const phone = '@s.whatsapp.net';
  const asked = await answerGroupRequest(session, 'add', {
    tag: 'add',
    attrs: {},
    content: [
      // As WhatsApp names somebody who is not on it: by number alone, with a request nobody can be sent.
      {
        tag: 'participant',
        attrs: { phone_number: `6283333333333${phone}`, error: '403' },
        content: [{ tag: 'add_request', attrs: {} }],
      },
      { tag: 'participant', attrs: { jid: '22222222222222@lid', phone_number: `6282222222222${phone}`, error: '409' } },
      { tag: 'participant', attrs: { jid: '11111111111111@lid', phone_number: `6281111111111${phone}` } },
    ],
  });
  assert.deepEqual(asked, [`6281111111111${phone}`, `6282222222222${phone}`, `6283333333333${phone}`]);
  assert.deepEqual(await adding, [
    { id: '6281111111111@c.us', success: true, status: 200 },
    { id: '6282222222222@c.us', success: false, status: 409 },
    { id: '6283333333333@c.us', success: false, status: 404 },
  ]);
});

test('an approval names WhatsApp only the people whose request it lists', async t => {
  const session = await startSocketSession(t);
  const approving = session.adapter.approveGroupMembershipRequests(GROUP, ['6281111111111', '6282222222222']);
  await answerGroupRequest(session, 'membership_approval_requests', {
    tag: 'membership_approval_requests',
    attrs: {},
    content: [
      {
        tag: 'membership_approval_request',
        attrs: {
          jid: '11111111111111@lid',
          phone_number: '6281111111111@s.whatsapp.net',
          request_method: 'invite_link',
          request_time: String(now()),
        },
      },
    ],
  });
  const asked = await answerGroupRequest(session, 'membership_requests_action', {
    tag: 'membership_requests_action',
    attrs: {},
    content: [{ tag: 'approve', attrs: {}, content: [{ tag: 'participant', attrs: { jid: '11111111111111@lid' } }] }],
  });
  assert.deepEqual(asked, ['11111111111111@lid']);
  assert.deepEqual(await approving, [
    { id: '6281111111111@c.us', success: true, status: 200 },
    { id: '6282222222222@c.us', success: false, status: 404 },
  ]);
});

test("a receipt of the account's own device is no ack, one of a recipient is", async t => {
  const acks = [];
  const session = await startSocketSession(t, undefined, { onMessageAck: (...ack) => acks.push(ack) });
  const channel = '120363000000000002@newsletter';
  const list = '1700000000@broadcast';
  const [phone, lid] = ['6280000000000:58@s.whatsapp.net', '99999999999999:58@lid'];
  const receipt = (id, attrs) => session.inject({ tag: 'receipt', attrs: { id, t: String(now()), ...attrs } });
  const answered = () => session.written.filter(xml => xml.startsWith('<ack ')).length;

  // Another device of the account read a channel post, got a message sent to a list, saw the account's own status.
  for (const participant of [phone, lid]) {
    receipt(`POST-${participant}`, { from: channel, type: 'read-self', subtype: 'organic', participant });
    receipt(`LIST-${participant}`, { from: list, participant });
    receipt(`STATUS-${participant}`, { from: 'status@broadcast', type: 'read', participant });
  }
  receipt('SELF', { from: phone });
  receipt('INBOX', { from: phone, type: 'read-self', recipient: PEER });
  receipt('LIST-SENT', { from: list, type: 'sender', participant: phone });
  await session.settled(() => answered() === 9, 'the receipts of the own devices to be taken');
  assert.deepEqual(acks, []);

  receipt('CHAT', { from: PEER, type: 'read' });
  await session.settled(() => acks.length === 1, 'the receipt of a contact');
  receipt('LIST', { from: list, participant: PEER });
  await session.settled(() => acks.length === 2, 'the receipt of a member of the list');
  assert.deepEqual(acks, [
    ['CHAT', 'read', CHAT],
    ['LIST', 'delivered', list],
  ]);
});

/** One stanza with the receipts of several recipients: `named` says for which message, `users` who and what. */
const groupedReceipt = (from, attrs, named, users) => ({
  tag: 'receipt',
  attrs: { from, id: 'STANZA', ...attrs },
  content: [
    {
      tag: 'participants',
      attrs: named,
      content: users.map(user => ({ tag: 'user', attrs: { t: '1700000000', ...user } })),
    },
  ],
});
const [ANN, BOB, ME] = ['11111111111111@lid', '22222222222222@lid', '99999999999999@lid'];

test('the receipts of several recipients in one stanza are each told, for the message they name', async t => {
  const told = [];
  const session = await startSocketSession(t, undefined, {
    onMessageReceipt: ({ messageId, status, participant }) => told.push([messageId, status, participant]),
    onMessageAck: (id, status) => told.push([id, status]),
  });
  session.sock.groupMetadata = async id => ({ id, participants: [ANN, BOB, ME].map(jid => ({ id: jid })) });

  // One type for all of them, the account's own tablet included.
  const users = [{ jid: '11111111111111:4@lid' }, { jid: BOB }, { jid: '99999999999999:58@lid' }];
  session.inject(groupedReceipt(GROUP, {}, { key: 'G1' }, users));
  await session.settled(() => told.length >= 3, 'a message received by the whole group');
  assert.deepEqual(told.splice(0), [
    ['G1', 'delivered', ANN],
    ['G1', 'delivered', BOB],
    ['G1', 'delivered'],
  ]);

  // A type for each of them. What names nobody, no time or no state of the message is left out.
  const mixed = [
    { jid: BOB, type: 'played' },
    { jid: 'nobody', type: 'read' },
    { jid: ANN, type: 'read', t: '' },
    { jid: ANN, type: 'inactive' },
    { jid: ANN, type: 'delivery' },
    { jid: ANN, type: 'read' },
  ];
  session.inject(groupedReceipt(GROUP, {}, { message_id: 'G1', key: 'OTHER' }, mixed));
  await session.settled(() => told.length >= 4, 'a message read by the whole group');
  assert.deepEqual(told.splice(0), [
    ['G1', 'delivered', ANN],
    ['G1', 'read', ANN],
    ['G1', 'read', BOB],
    ['G1', 'read'],
  ]);

  session.inject(groupedReceipt('status@broadcast', { type: 'read' }, { key: 'S1' }, [{ jid: ANN }]));
  await session.settled(() => told.length >= 1, 'a status');
  assert.deepEqual(told.splice(0), [['S1', 'read', ANN]]);

  // The members of a broadcast list are told of as acks of the message, which ends at the furthest.
  const members = [{ jid: ANN, type: 'read' }, { jid: BOB }];
  session.inject(groupedReceipt('1700000000@broadcast', {}, { message_id: 'L1' }, members));
  await session.settled(() => told.length >= 2, 'a message to a broadcast list');
  assert.deepEqual(told, [
    ['L1', 'delivered'],
    ['L1', 'read'],
  ]);
});

test('the ack that a stanza of receipts makes up right behind its message follows the message', async t => {
  const told = [];
  const session = await startSocketSession(t, undefined, {
    onMessageReceipt: ({ messageId, participant }) => told.push([messageId, participant]),
    onMessageCreate: message => told.push([message.id, 'message.sent']),
    onMessageAck: (id, status) => told.push([id, status]),
  });
  session.sock.groupMetadata = async id => ({ id, participants: [ANN, BOB, ME].map(jid => ({ id: jid })) });
  session.sock.ev.buffer();
  const own = { from: GROUP, participant: ME, id: 'OWN', offline: '1' };
  session.inject(messageNode(own, { conversation: 'typed on the phone' }));
  session.inject(groupedReceipt(GROUP, { offline: '1' }, { key: 'OWN' }, [{ jid: ANN }, { jid: BOB }]));
  await until(() => session.written.some(xml => xml.startsWith('<ack ')), 'the receipts to be answered');
  assert.deepEqual(told, []);

  await session.settled(() => told.length >= 4, 'the window to be let go');
  // A receipt is told as it comes, the ack once the message was.
  assert.deepEqual(told, [
    ['OWN', ANN],
    ['OWN', BOB],
    ['OWN', 'message.sent'],
    ['OWN', 'delivered'],
  ]);
});

test('a receipt of several messages names them in its list, whatever stands in front of it', async t => {
  const acks = [];
  const session = await startSocketSession(t, undefined, { onMessageAck: (id, status) => acks.push([id, status]) });
  session.inject({
    tag: 'receipt',
    attrs: { from: PEER, id: 'M1', type: 'read', t: String(now()) },
    content: [
      { tag: 'biz', attrs: { actual_actors: '1', host_storage: '1', privacy_mode_ts: '1' } },
      { tag: 'list', attrs: {}, content: [{ tag: 'item', attrs: { id: 'M2' } }] },
    ],
  });
  await session.settled(() => acks.length >= 2, 'both messages');
  assert.deepEqual(acks, [
    ['M1', 'read'],
    ['M2', 'read'],
  ]);
});

test('of the receipts that arrive together after a reconnect none takes back or hides another', async t => {
  const told = [];
  const session = await startSocketSession(t, undefined, {
    onMessageAck: (id, status) => told.push([id, status]),
    onMessageCreate: message => told.push([message.id, 'message.sent']),
  });
  const list = '1700000000@broadcast';
  const me = '99999999999999@lid';
  const receipt = (id, attrs) =>
    session.inject({ tag: 'receipt', attrs: { id, t: String(now()), offline: '0', ...attrs } });
  session.sock.ev.buffer();

  // The account's own phone confirms each message too, here after the recipient did.
  receipt('READ', { from: PEER, type: 'read' });
  receipt('READ', { from: me, recipient: PEER, type: 'sender' });
  const typed = { from: me, recipient: PEER, id: 'TYPED', offline: '0' };
  session.inject(messageNode(typed, { conversation: 'typed on the phone' }));
  receipt('TYPED', { from: PEER });
  receipt('TYPED', { from: me, recipient: PEER, type: 'sender' });
  // Two members of a broadcast list and the account's own tablet.
  receipt('LIST', { from: list, participant: PEER, type: 'read' });
  receipt('LIST', { from: list, participant: '22222222222222@lid' });
  receipt('LIST', { from: list, participant: '99999999999999:58@lid', type: 'read' });
  await until(() => session.written.filter(xml => xml.startsWith('<ack ')).length === 7, 'the receipts to be taken');
  assert.deepEqual(told, []);

  await session.settled(() => told.length >= 5, 'the window to be let go');
  assert.deepEqual(told.sort(), [
    ['LIST', 'delivered'],
    ['LIST', 'read'],
    ['READ', 'read'],
    ['TYPED', 'delivered'],
    ['TYPED', 'message.sent'],
  ]);
});

test('own presence goes out for an account whose name has not synced', async t => {
  const session = await startSocketSession(t);
  session.sock.authState.creds.me.name = undefined;
  await session.adapter.setOnlinePresence(false);
  assert.equal(session.written.at(-1), "<presence type='unavailable'/>");
});

test('an account that connects offline stays so when its name changes', async t => {
  process.env.BAILEYS_MARK_ONLINE_ON_CONNECT = 'false';
  t.after(() => delete process.env.BAILEYS_MARK_ONLINE_ON_CONNECT);
  const { sock, written } = await startSocketSession(t);
  sock.ev.emit('creds.update', { me: { ...sock.authState.creds.me, name: 'Synced Later' } });
  // The library announces the name in a presence without a type, which WhatsApp takes for `available`.
  assert.deepEqual(written.slice(-2), [
    "<presence name='Synced Later'/>",
    "<presence type='unavailable' name='Synced Later'/>",
  ]);
});

for (const [type, kind, id] of [
  ['contact', 'contactAction', '6281111111111@s.whatsapp.net'],
  ['lid_contact', 'lidContactAction', PEER],
]) {
  test(`a contact deleted on the phone is no saved contact any more (${type})`, async t => {
    const { adapter, sock } = await startSocketSession(t);
    const { SET, REMOVE } = lib.proto.SyncdMutation.SyncdOperation;
    const act = (operation, contact) =>
      lib.processSyncAction(
        { index: [type, id], operation, syncAction: { value: { [kind]: contact } } },
        sock.ev,
        sock.user,
        undefined,
        quiet,
      );
    const saved = async () => (await adapter.getContacts()).map(contact => contact.name);

    act(SET, { fullName: 'Bob' });
    sock.ev.emit('contacts.update', [{ id, notify: 'Bobby' }]);
    act(SET, {}); // an action that names nobody takes no name away
    assert.deepEqual(await saved(), ['Bob']);

    act(REMOVE, { fullName: 'Bob' });
    assert.deepEqual(await saved(), []);
    assert.equal((await adapter.getContactById(id))?.pushName, 'Bobby');

    act(SET, { fullName: 'Robert' });
    assert.deepEqual(await saved(), ['Robert']);
  });
}
