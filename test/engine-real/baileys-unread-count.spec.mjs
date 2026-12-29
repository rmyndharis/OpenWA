/**
 * The unread count of a Baileys chat, through the library's REAL socket and event buffer and the compiled adapter: what
 * the messages of one chat add up to, what a read made on another device of the account leaves of them, and what a
 * restart keeps, over the compiled chat state store and a real table. WhatsApp tells a linked device of a read by the
 * receipt of the device it was made on alone.
 *
 * Runs over dist/: `npm run build && node --test test/engine-real/baileys-unread-count.spec.mjs`.
 * No network, no WhatsApp account.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { CHAT, PEER, lib, quiet, until } from './support/baileys-session.mjs';
import { messageNode, startSocketSession } from './support/baileys-socket.mjs';

const require = createRequire(import.meta.url);
const { DataSource } = require('typeorm');
const { ChatState } = require('../../dist/engine/adapters/baileys-chat-state.entity.js');
const { ChatStateStoreService } = require('../../dist/engine/adapters/baileys-chat-state-store.service.js');

const GROUP = '120363000000000001@g.us';
const ANN = '11111111111111@lid';
const PHONE = '6280000000000:0@s.whatsapp.net';
const now = () => String(Math.floor(Date.now() / 1000));

/** The account's phone read `ids` of a chat; a receipt names the first of them itself and lists the others. */
const readOnPhone = ([id, ...others], attrs) => ({
  tag: 'receipt',
  attrs: { id, t: now(), type: 'read', ...attrs },
  ...(others.length
    ? { content: [{ tag: 'list', attrs: {}, content: others.map(other => ({ tag: 'item', attrs: { id: other } })) }] }
    : {}),
});

const unread = async (session, chat) => (await session.adapter.getChats()).find(c => c.id === chat)?.unreadCount;
const lists = (session, chat, count) =>
  session.settled(async () => (await unread(session, chat)) === count, `${chat} to list ${count} unread`);

const CHATS = [
  {
    what: 'a one-to-one chat',
    chat: CHAT,
    from: { from: PEER },
    receipt: { from: PHONE, recipient: PEER },
  },
  {
    what: 'a group',
    chat: GROUP,
    from: { from: GROUP, participant: ANN, addressing_mode: 'lid' },
    receipt: { from: GROUP, participant: '99999999999999:0@lid', recipient: ANN },
  },
];

for (const { what, chat, from, receipt } of CHATS) {
  test(`the messages of ${what} add up, and a read on the phone takes those it names`, async t => {
    const session = await startSocketSession(t);
    const receive = async (id, count) => {
      session.inject(messageNode({ ...from, id }, { conversation: id }));
      await lists(session, chat, count);
    };
    await receive('M1', 1);
    await receive('M2', 2);
    await receive('M3', 3);

    session.inject(readOnPhone(['M1', 'M2'], receipt));
    await lists(session, chat, 1);
    await receive('M4', 2);
    session.inject(readOnPhone(['M3', 'M4'], receipt));
    await lists(session, chat, 0);
  });

  test(`a message of ${what} read on the phone in the flush that brings it is not counted`, async t => {
    const session = await startSocketSession(t);
    // The backlog of a reconnect: its nodes are taken in order, and the buffer holds what they bring until it ends.
    session.sock.ev.buffer();
    for (const id of ['M1', 'M2']) {
      session.inject(messageNode({ ...from, id, offline: '0' }, { conversation: id }));
    }
    const { tag, attrs } = readOnPhone(['M1'], receipt);
    session.inject({ tag, attrs: { ...attrs, offline: '0' } });
    await until(() => session.written.some(xml => /^<ack .*class='receipt'/.test(xml)), 'the backlog to be taken');
    assert.equal(await unread(session, chat), undefined);

    session.sock.ev.flush();
    await lists(session, chat, 1);

    // Nor is it taken off a second time when a client names it then.
    session.inject(messageNode({ ...from, id: 'M3' }, { conversation: 'M3' }));
    await lists(session, chat, 2);
    session.sock.readMessages = async () => {};
    await session.adapter.sendSeen(chat, ['M1'], new Map([['M1', ANN]]));
    assert.equal(await unread(session, chat), 2);
  });

  test(`${what} is read when the backlog brings its last messages and the receipts of all of them`, async t => {
    const session = await startSocketSession(t);
    session.inject(messageNode({ ...from, id: 'M1' }, { conversation: 'M1' }));
    await lists(session, chat, 1);
    session.sock.ev.buffer();
    for (const id of ['M2', 'M3']) session.inject(messageNode({ ...from, id, offline: '0' }, { conversation: id }));
    const read = readOnPhone(['M1', 'M2', 'M3'], receipt);
    session.inject({ ...read, attrs: { ...read.attrs, offline: '0' } });
    await until(() => session.written.some(xml => /^<ack .*class='receipt'/.test(xml)), 'the backlog to be taken');
    await lists(session, chat, 0);
  });

  test(`a message of ${what} goes off the count once, whoever names it again`, async t => {
    const session = await startSocketSession(t);
    // The library asks WhatsApp for the privacy settings before the receipt, which nothing answers here.
    session.sock.readMessages = async () => {};
    const receive = async (id, count) => {
      session.inject(messageNode({ ...from, id }, { conversation: id }));
      await lists(session, chat, count);
    };
    const authors = new Map(['M1', 'M2'].map(id => [id, ANN]));
    for (const [i, id] of ['M1', 'M2', 'M3', 'M4'].entries()) await receive(id, i + 1);
    await session.adapter.sendSeen(chat, ['M1', 'M2'], authors);
    await session.adapter.sendSeen(chat, ['M1', 'M2'], authors);
    assert.equal(await unread(session, chat), 2);
    session.inject(readOnPhone(['M1', 'M2'], receipt));
    await receive('M5', 3);

    // Nor after a read of the whole chat, as when a voice note read by then is played.
    await session.adapter.sendSeen(chat);
    assert.equal(await unread(session, chat), 0);
    await receive('M6', 1);
    session.inject(readOnPhone(['M3'], receipt));
    session.inject(readOnPhone(['M4'], { ...receipt, type: 'played' }));
    await receive('M7', 2);
  });
}

test('a message is counted by itself, whatever the library counts for its flush', async t => {
  const session = await startSocketSession(t);
  const receipts = () => session.written.filter(xml => /^<ack .*class='receipt'/.test(xml)).length;
  const read = readOnPhone(['M1'], { from: PHONE, recipient: PEER });
  session.sock.ev.buffer();
  for (const id of ['M1', 'M2']) {
    session.inject(messageNode({ from: PEER, id, offline: '0' }, { conversation: id }));
  }
  // The library takes one off the count of the flush for each receipt, the second of the same message included.
  for (let i = 0; i < 2; i++) session.inject({ ...read, attrs: { ...read.attrs, offline: '0' } });
  await until(() => receipts() > 1, 'both receipts');
  session.sock.ev.flush();
  await lists(session, CHAT, 1);

  // A live message makes the library hand over what it holds of the backlog, and tell how many they were after that.
  session.sock.ev.buffer();
  session.inject(messageNode({ from: PEER, id: 'M3', offline: '0' }, { conversation: 'M3' }));
  session.inject(messageNode({ from: PEER, id: 'M4' }, { conversation: 'M4' }));
  await until(() => session.written.filter(xml => /^<receipt .*id='M4'/.test(xml)).length, 'the live message');
  session.sock.ev.flush();
  await lists(session, CHAT, 3);
  session.inject(readOnPhone(['M2', 'M3'], { from: PHONE, recipient: PEER }));
  await lists(session, CHAT, 1);
});

test('a message read on the phone before it could be decrypted is not unread when it comes again', async t => {
  const session = await startSocketSession(t);
  session.inject(messageNode({ from: PEER, id: 'M1' }, { conversation: 'M1' }));
  await lists(session, CHAT, 1);
  session.inject(readOnPhone(['M1', 'M2'], { from: PHONE, recipient: PEER }));
  await lists(session, CHAT, 0);
  session.inject(messageNode({ from: PEER, id: 'M2' }, { conversation: 'M2' }));
  session.inject(messageNode({ from: PEER, id: 'M3' }, { conversation: 'M3' }));
  await lists(session, CHAT, 1);
});

test('a status viewed on the phone reads no chat of its author', async t => {
  const session = await startSocketSession(t);
  session.inject(messageNode({ from: PEER, id: 'M1' }, { conversation: 'M1' }));
  await lists(session, CHAT, 1);

  session.inject(readOnPhone(['S1'], { from: 'status@broadcast', participant: PHONE, recipient: PEER }));
  session.inject(messageNode({ from: PEER, id: 'M2' }, { conversation: 'M2' }));
  await lists(session, CHAT, 2);
});

test('a voice note read and played on the phone in one flush is read', async t => {
  const session = await startSocketSession(t);
  session.inject(messageNode({ from: PEER, id: 'V1' }, { audioMessage: { ptt: true, directPath: '/v1' } }));
  await lists(session, CHAT, 1);
  session.sock.ev.buffer();
  for (const type of ['read', 'played']) {
    const { tag, attrs } = readOnPhone(['V1'], { from: PHONE, recipient: PEER });
    session.inject({ tag, attrs: { ...attrs, type, offline: '0' } });
  }
  await until(() => session.written.filter(xml => /^<ack .*class='receipt'/.test(xml)).length > 1, 'both receipts');
  await lists(session, CHAT, 0);
});

test('a message that comes while a read of the session is out is the one left unread', async t => {
  const session = await startSocketSession(t);
  for (const [i, id] of ['M1', 'M2', 'M3'].entries()) {
    session.inject(messageNode({ from: PEER, id }, { conversation: id }));
    await lists(session, CHAT, i + 1);
  }
  // The library asks WhatsApp for the privacy settings before the receipt, which nothing answers here.
  session.sock.readMessages = async () => {
    session.inject(messageNode({ from: PEER, id: 'M4' }, { conversation: 'M4' }));
    await lists(session, CHAT, 4);
  };
  assert.equal(await session.adapter.sendSeen(CHAT), true);
  assert.equal(await unread(session, CHAT), 1);
});

test('a message the phone hands over for one that came without its content is unread', async t => {
  const session = await startSocketSession(t);
  session.inject(messageNode({ from: PEER, id: 'M1' }, { conversation: 'M1' }));
  await lists(session, CHAT, 1);
  const handedOver = (id, message, key = {}) => {
    const messageInfo = { key: { remoteJid: PEER, fromMe: false, id, ...key }, message, messageTimestamp: now() };
    const webMessageInfoBytes = lib.proto.WebMessageInfo.encode(
      lib.proto.WebMessageInfo.fromObject(messageInfo),
    ).finish();
    const peerDataOperationRequestResponseMessage = {
      stanzaId: `ASKED-${id}`,
      peerDataOperationResult: [{ placeholderMessageResendResponse: { webMessageInfoBytes } }],
    };
    const type = 'PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE';
    const attrs = { from: PHONE, id: `ANSWER-${id}`, category: 'peer' };
    session.inject(messageNode(attrs, { protocolMessage: { type, peerDataOperationRequestResponseMessage } }));
  };
  handedOver('AD', { conversation: 'from an ad' });
  await lists(session, CHAT, 2);
  handedOver('OWN', { conversation: 'typed elsewhere' }, { fromMe: true });
  handedOver('LIKE', { reactionMessage: { key: { remoteJid: PEER, fromMe: true, id: 'X' }, text: '+' } });
  session.inject(messageNode({ from: PEER, id: 'M2' }, { conversation: 'M2' }));
  await lists(session, CHAT, 3);
  // One that came by itself in the meantime was counted then.
  handedOver('M1', { conversation: 'M1' });
  session.inject(messageNode({ from: PEER, id: 'M3' }, { conversation: 'M3' }));
  await lists(session, CHAT, 4);
});

test('a restart keeps what each chat held unread, and takes in what the account did meanwhile', async t => {
  const db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [ChatState], synchronize: true });
  await db.initialize();
  t.after(() => db.destroy());
  // A process of its own for each start: nothing but the table is shared.
  const store = () => new ChatStateStoreService(db.getRepository(ChatState));

  const before = await startSocketSession(t, undefined, {}, store());
  for (const id of ['M1', 'M2', 'M3']) before.inject(messageNode({ from: PEER, id }, { conversation: id }));
  await lists(before, CHAT, 3);
  lib.processSyncAction(
    {
      index: ['markChatAsRead', GROUP],
      syncAction: lib.proto.SyncActionData.create({
        value: lib.proto.SyncActionValue.create({ timestamp: Date.now(), markChatAsReadAction: { read: false } }),
      }),
    },
    before.sock.ev,
    before.sock.authState.creds.me,
    undefined,
    quiet,
  );
  await lists(before, GROUP, -1);
  await before.stop();

  const after = await startSocketSession(t, before, {}, store());
  await lists(after, CHAT, 3);
  await lists(after, GROUP, -1);
  assert.equal(after.adapter.sessionStore.isMarkedUnread(GROUP), true);

  // The backlog: the phone read two of them while the gateway was down, and another message came.
  after.sock.ev.buffer();
  after.inject(messageNode({ from: PEER, id: 'M4', offline: '0' }, { conversation: 'M4' }));
  const read = readOnPhone(['M1', 'M2'], { from: PHONE, recipient: PEER });
  after.inject({ ...read, attrs: { ...read.attrs, offline: '0' } });
  await until(() => after.written.some(xml => /^<ack .*class='receipt'/.test(xml)), 'the backlog to be taken');
  await lists(after, CHAT, 2);
  await after.stop();

  const again = await startSocketSession(t, after, {}, store());
  await lists(again, CHAT, 2);
});
