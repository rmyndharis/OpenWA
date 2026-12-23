/**
 * What the compiled adapter makes of stanzas the library's REAL socket worked on: a scheduled message, sealed until its
 * key comes, the containers WhatsApp wraps ordinary content in, what it shows nowhere, the copies it sends beside a
 * photo or video, and a disappearing timer that was switched off.
 *
 * Runs over dist/: `npm run build && node --test test/engine-real/baileys-wire.spec.mjs`.
 * No WhatsApp account, no traffic beyond the loopback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CHAT, PEER, until } from './support/baileys-session.mjs';
import { messageNode, startSocketSession } from './support/baileys-socket.mjs';

const { encryptScheduledMessage } = await import('@whiskeysockets/baileys/lib/Utils/scheduled-messages.js');

const now = () => Math.floor(Date.now() / 1000);
const seen = session => session.received.map(({ id, type, body }) => [id, type, body]);
const unread = async session => (await session.adapter.getChats()).find(chat => chat.id === CHAT)?.unreadCount;

/** A message scheduled by PEER, and the notification that brings its key when it is due. */
function scheduled(id, body) {
  const { wrapped, revealKey, revealKeyId: rkid } = encryptScheduledMessage({ conversation: body });
  const st = String(now());
  const key = { tag: 'key', attrs: { rkid } };
  const payload = { rkid, rk: Buffer.from(revealKey).toString('base64'), chat_jid: PEER, st };
  return {
    sealed: messageNode({ from: PEER, id }, wrapped, [
      { tag: 'meta', attrs: { type: 'scheduled_message', st }, content: [key] },
    ]),
    due: {
      tag: 'notification',
      attrs: { id: `N-${id}`, type: 'mex', from: 's.whatsapp.net', t: st },
      content: [
        {
          tag: 'update',
          attrs: { op_name: 'NotificationScheduledMessageReveal' },
          content: Buffer.from(JSON.stringify({ data: { xwa2_notify_scheduled_message_reveal: payload } })),
        },
      ],
    },
  };
}

const waiting = session => {
  const folder = path.join(session.adapter.authPath, 'scheduled-messages');
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter(name => name.endsWith('.json')).length : 0;
};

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
