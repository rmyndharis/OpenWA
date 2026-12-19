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
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import {
  FakeChatStateStore,
  deliverTogether,
  lib,
  memoryMessageStore,
  quiet,
  startSession,
  until,
  wireMessage,
} from './support/baileys-session.mjs';

const require = createRequire(import.meta.url);
const { BaileysAdapter } = require('../../dist/engine/adapters/baileys.adapter.js');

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
    account: { details: lib.proto.ADVDeviceIdentity.encode({ rawId: 1, timestamp: 1_700_000_000, keyIndex: 1 }).finish() },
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
