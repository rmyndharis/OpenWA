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

/** What the account did to a chat on another device, `at` seconds from now, as the app-state sync brings it. */
const act = (session, index, value, at = 0) => {
  const wire = lib.proto.SyncActionValue.encode(
    lib.proto.SyncActionValue.fromObject({ timestamp: Date.now() + at * 1000, ...value }),
  ).finish();
  const syncAction = lib.proto.SyncActionData.create({ value: lib.proto.SyncActionValue.decode(wire) });
  lib.processSyncAction({ index, syncAction }, session.sock.ev, session.sock.authState.creds.me, undefined, quiet);
};
const mark = (session, chat, read, at) =>
  act(session, ['markChatAsRead', chat], { markChatAsReadAction: { read } }, at);
const isMarked = (session, chat) => session.adapter.sessionStore.isMarkedUnread(chat);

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

test('a message the library hands over ahead of its count is counted once, beside a pin that brings the count', async t => {
  const session = await startSocketSession(t);
  session.inject(messageNode({ from: PEER, id: 'M1' }, { conversation: 'M1' }));
  await lists(session, CHAT, 1);
  // A live message, here a pin, makes the library hand over what it holds of the backlog, and tell of both after that.
  session.sock.ev.buffer();
  session.inject(messageNode({ from: PEER, id: 'M2', offline: '0' }, { conversation: 'M2' }));
  const pin = { pinInChatMessage: { key: { remoteJid: PEER, fromMe: false, id: 'M1' }, type: 1 } };
  session.inject(messageNode({ from: PEER, id: 'P1' }, pin));
  await until(() => session.written.some(xml => /^<receipt .*id='P1'/.test(xml)), 'the pin to be taken');
  session.sock.ev.flush();
  await lists(session, CHAT, 2);
  session.inject(messageNode({ from: PEER, id: 'M3' }, { conversation: 'M3' }));
  await lists(session, CHAT, 3);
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

test('a message that comes late reads nothing newer', async t => {
  const session = await startSocketSession(t);
  session.sock.readMessages = async () => {};
  const late = { t: String(Number(now()) - 60) };
  // It could not be decrypted the first time, and the sender sends it again after a newer one came.
  session.inject(readOnPhone(['M1'], { from: PHONE, recipient: PEER }));
  session.inject(messageNode({ from: PEER, id: 'M2' }, { conversation: 'M2' }));
  await lists(session, CHAT, 1);
  session.inject(messageNode({ from: PEER, id: 'M1', ...late }, { conversation: 'M1' }));
  session.inject(messageNode({ from: PEER, id: 'M3' }, { conversation: 'M3' }));
  await lists(session, CHAT, 2);

  session.inject(messageNode({ from: PEER, id: 'M0', ...late }, { conversation: 'M0' }));
  await lists(session, CHAT, 3);
  await session.adapter.sendSeen(CHAT, ['M0']);
  assert.equal(await unread(session, CHAT), 2);
});

for (const [what, message, count] of [
  ['a message', { conversation: 'hi' }, 1],
  ['a pin', { pinInChatMessage: { key: { remoteJid: PEER, fromMe: false, id: 'M1' }, type: 1 } }, 0],
]) {
  test(`an unread mark that comes in one flush with ${what} is remembered, and so is its undo`, async t => {
    const session = await startSocketSession(t);
    session.inject(messageNode({ from: PEER, id: 'M1' }, { conversation: 'M1' }));
    await lists(session, CHAT, 1);
    const inOneFlush = async (id, read, at, receipt) => {
      session.sock.ev.buffer();
      mark(session, PEER, read, at);
      const attrs = { offline: '0', t: String(Number(now()) + at + 1) };
      session.inject(messageNode({ from: PEER, id, ...attrs }, message));
      const isIn = () => session.written.some(xml => new RegExp(`^<receipt .*id='${id}'`).test(xml));
      await until(isIn, `${id} to be taken`);
      if (receipt) session.inject(readOnPhone([id], { from: PHONE, recipient: PEER, offline: '0' }));
      await until(() => !receipt || session.written.some(xml => /^<ack .*class='receipt'/.test(xml)), 'the receipt');
      session.sock.ev.flush();
    };
    session.inject(readOnPhone(['M1'], { from: PHONE, recipient: PEER }));
    await lists(session, CHAT, 0);

    await inOneFlush('N1', false, 10);
    await session.settled(() => isMarked(session, CHAT), 'the mark');
    await lists(session, CHAT, count || -1);
    await inOneFlush('N2', true, 20);
    await session.settled(() => !isMarked(session, CHAT), 'the undo of the mark');
    await lists(session, CHAT, count);

    // The read of the message in the same flush takes the count of the library, and not the undo.
    mark(session, PEER, false, 30);
    await session.settled(() => isMarked(session, CHAT), 'the mark');
    await inOneFlush('N3', true, 40, true);
    await session.settled(() => !isMarked(session, CHAT), 'the undo of the mark');
    await lists(session, CHAT, 0);
  });
}

// The app-state sync can tell of a mark made before the deletion after it, and of both after a newer message.
for (const order of [
  ['deletion', 'mark', 'message'],
  ['deletion', 'message', 'mark'],
  ['message', 'deletion', 'mark'],
]) {
  test(`a deletion takes what came before it out of the count, where one flush brings ${order.join(', ')}`, async t => {
    const session = await startSocketSession(t);
    const receive = async (id, at) => {
      const attrs = { offline: '0', t: String(Number(now()) + at) };
      session.inject(messageNode({ from: PEER, id, ...attrs }, { conversation: id }));
      await until(
        () => session.written.some(xml => new RegExp(`^<receipt .*id='${id}'`).test(xml)),
        `${id} to be taken`,
      );
    };
    const flushed = {
      message: () => receive('M3', -10),
      mark: () => mark(session, PEER, false, -45),
      deletion: () => {
        const timestamp = Number(now()) - 50;
        const messages = [{ key: { remoteJid: PEER, fromMe: false, id: 'M2' }, timestamp }];
        const deleteChatAction = { messageRange: { lastMessageTimestamp: timestamp, messages } };
        act(session, ['deleteChat', PEER, '1'], { deleteChatAction }, -40);
      },
    };
    await receive('M1', -60);
    await lists(session, CHAT, 1);
    mark(session, PEER, false, -55);
    await lists(session, CHAT, -1);
    session.sock.ev.buffer();
    await receive('M2', -50);
    for (const what of order) await flushed[what]();
    session.sock.ev.flush();
    await lists(session, CHAT, 1);
    assert.equal(isMarked(session, CHAT), false, 'a mark from before the deletion goes with the chat');

    // One of the deleted chat that comes only now, as on its second delivery, and a mark set since.
    mark(session, PEER, false, -8);
    await lists(session, CHAT, -1);
    await receive('M0', -55);
    await receive('M4', -5);
    await lists(session, CHAT, 2);
    assert.equal(isMarked(session, CHAT), true, 'a mark from after the deletion stays');
  });
}

test('a chat cleared on the phone has nothing from before that to read, and keeps its mark', async t => {
  const session = await startSocketSession(t);
  const at = Number(now()) - 60;
  const receive = (id, seconds) =>
    session.inject(messageNode({ from: PEER, id, offline: '0', t: String(at + seconds) }, { conversation: id }));
  receive('M1', 0);
  await lists(session, CHAT, 1);
  session.sock.ev.buffer();
  receive('M2', 5);
  act(
    session,
    ['clearChat', PEER, '1', '0'],
    { clearChatAction: { messageRange: { lastMessageTimestamp: at + 5 } } },
    -50,
  );
  receive('M3', 20);
  await until(() => session.written.some(xml => /^<receipt .*id='M3'/.test(xml)), 'the backlog to be taken');
  session.sock.ev.flush();
  await lists(session, CHAT, 1);

  mark(session, PEER, false, -30);
  await lists(session, CHAT, -1);
  act(
    session,
    ['clearChat', PEER, '1', '0'],
    { clearChatAction: { messageRange: { lastMessageTimestamp: at + 20 } } },
    -20,
  );
  receive('M4', 50);
  await lists(session, CHAT, 1);
  assert.equal(isMarked(session, CHAT), true);
});

// The buffer of the library can release what it holds ('-') between any two of these.
for (const steps of [
  'deletion M2 M3',
  'deletion - M2 M3',
  'deletion M2 - M3',
  'M2 deletion M3',
  'M2 deletion - M3',
  'M2 - deletion - M3',
  'deletion - older - M3 - M2',
]) {
  test(`a message of the last second of a deletion goes with it, named or not: ${steps}`, async t => {
    const session = await startSocketSession(t);
    const at = Number(now()) - 60;
    const receive = async (id, seconds) => {
      const attrs = { from: PEER, id, offline: '0', t: String(at + seconds) };
      session.inject(messageNode(attrs, { conversation: id }));
      await until(
        () => session.written.some(xml => new RegExp(`^<receipt .*id='${id}'`).test(xml)),
        `${id} to be taken`,
      );
    };
    await receive('M1', 0);
    await lists(session, CHAT, 1);
    const messages = [{ key: { remoteJid: PEER, fromMe: false, id: 'M0' }, timestamp: at + 5 }];
    const deleteChatAction = { messageRange: { lastMessageTimestamp: at + 5, messages } };
    let left = 2;
    session.sock.ev.buffer();
    for (const step of steps.split(' ')) {
      if (step === 'deletion') {
        act(session, ['deleteChat', PEER, '1'], { deleteChatAction }, -40);
        left = undefined;
      } else if (step === 'older') {
        const older = { messageRange: { lastMessageTimestamp: at + 3 } };
        act(session, ['deleteChat', PEER, '0'], { deleteChatAction: older }, -45);
      } else if (step === 'M2') await receive('M2', 5);
      else if (step === 'M3') {
        await receive('M3', 6);
        left = 1;
      } else {
        session.sock.ev.flush();
        await lists(session, CHAT, left);
        session.sock.ev.buffer();
      }
    }
    session.sock.ev.flush();
    await lists(session, CHAT, 1);
    await receive('M0', 5);
    await receive('M4', 7);
    await lists(session, CHAT, 2);
  });
}

// The library drops the chat update of the first message for the deletion, which the second keeps from being applied.
for (const split of [false, true]) {
  test(`a message under the lid of a contact is unread beside one under the phone, with a deletion of older ones between them${split ? ', each released on its own' : ''}`, async t => {
    const session = await startSocketSession(t);
    const LID = '484848484848484@lid';
    const at = Number(now()) - 60;
    session.sock.ev.emit('lid-mapping.update', { lid: LID, pn: PEER });
    const receive = async (from, id, seconds) => {
      session.inject(messageNode({ from, id, offline: '0', t: String(at + seconds) }, { conversation: id }));
      await until(
        () => session.written.some(xml => new RegExp(`^<receipt .*id='${id}'`).test(xml)),
        `${id} to be taken`,
      );
      if (split) session.sock.ev.flush();
      session.sock.ev.buffer();
    };
    session.sock.ev.buffer();
    await receive(LID, 'M1', 3);
    act(
      session,
      ['deleteChat', LID, '1'],
      { deleteChatAction: { messageRange: { lastMessageTimestamp: at + 1 } } },
      -50,
    );
    await receive(PEER, 'M2', 5);
    session.sock.ev.flush();
    await lists(session, CHAT, 1);
    await lists(session, LID, 1);
  });
}

test('a deletion that is told after a newer message leaves that one alone unread', async t => {
  const session = await startSocketSession(t);
  const at = Number(now()) - 60;
  for (const [i, id] of ['M1', 'M2'].entries()) {
    session.inject(messageNode({ from: PEER, id, t: String(at + i * 10) }, { conversation: id }));
    await lists(session, CHAT, i + 1);
  }
  // Its range ends in the second of the first, and names no message.
  act(session, ['deleteChat', PEER, '1'], { deleteChatAction: { messageRange: { lastMessageTimestamp: at } } });
  await lists(session, CHAT, 1);
});

const pin = { pinInChatMessage: { key: { remoteJid: PEER, fromMe: false, id: 'M1' }, type: 1 } };
for (const [what, message, own] of [
  ['a message the deletion covers', { conversation: 'M2' }],
  ['a pin', pin],
  ['a message of another device of the account that the deletion names', { conversation: 'M2' }, true],
]) {
  test(`a chat deleted on the phone goes, though ${what} comes after it in one flush`, async t => {
    const session = await startSocketSession(t);
    const at = Number(now()) - 60;
    session.inject(messageNode({ from: PEER, id: 'M1', t: String(at) }, { conversation: 'M1' }));
    await lists(session, CHAT, 1);
    session.sock.ev.buffer();
    // The range ends at the newest message the phone itself received: one that a linked device sent can be newer.
    const messages = [{ key: { remoteJid: PEER, fromMe: !!own, id: 'M2' }, timestamp: at + 5 }];
    const deleteChatAction = { messageRange: { lastMessageTimestamp: own ? at : at + 5, messages } };
    act(session, ['deleteChat', PEER, '1'], { deleteChatAction }, -40);
    const from = own ? { from: PHONE, recipient: PEER } : { from: PEER };
    session.inject(messageNode({ ...from, id: 'M2', offline: '0', t: String(at + 5) }, message));
    await until(() => session.written.some(xml => /^<receipt .*id='M2'/.test(xml)), 'the message to be taken');
    session.sock.ev.flush();
    await session.settled(async () => (await unread(session, CHAT)) === undefined, 'the chat to go');
    session.inject(messageNode({ from: PEER, id: 'M3' }, { conversation: 'M3' }));
    await lists(session, CHAT, 1);
  });
}

for (const [whose, own] of [
  ['a contact', false],
  ['another device of the account', true],
]) {
  test(`a chat used after its deletion stays, while the newer message of ${whose} is still being handled`, async t => {
    const session = await startSocketSession(t);
    const at = Number(now()) - 60;
    const receive = (id, seconds, from = { from: PEER }) => {
      const attrs = { ...from, id, offline: '0', t: String(at + seconds) };
      session.inject(messageNode(attrs, { conversation: id }));
      return until(
        () => session.written.some(xml => new RegExp(`^<receipt .*id='${id}'`).test(xml)),
        `${id} to be taken`,
      );
    };
    await receive('M1', 0);
    await lists(session, CHAT, 1);
    // As a photo that is still being downloaded, which is recorded when it is in.
    const { sessionStore } = session.adapter;
    const record = sessionStore.recordMessage;
    const waiting = [];
    sessionStore.recordMessage = (...message) => void waiting.push(message);
    session.sock.ev.buffer();
    const deleteChatAction = { messageRange: { lastMessageTimestamp: at + 1 } };
    act(session, ['deleteChat', PEER, '1'], { deleteChatAction }, -40);
    await receive('M3', 10, own ? { from: PHONE, recipient: PEER } : undefined);
    session.sock.ev.flush();
    await lists(session, CHAT, own ? 0 : 1);
    await receive('M2', 0);
    await session.settled(() => waiting.length > 1, 'both messages');
    assert.equal(await unread(session, CHAT), own ? 0 : 1);
    sessionStore.recordMessage = record;
    for (const message of waiting) sessionStore.recordMessage(...message);
    await receive('M4', 20);
    await lists(session, CHAT, own ? 1 : 2);
  });
}

test('a deletion weighs every message still being handled, and none that it names', async t => {
  const session = await startSocketSession(t);
  const at = Number(now()) - 60;
  const receive = (id, seconds, from = { from: PEER }) => {
    const attrs = { ...from, id, offline: '0', t: String(at + seconds) };
    session.inject(messageNode(attrs, { conversation: id }));
    return until(
      () => session.written.some(xml => new RegExp(`^<receipt .*id='${id}'`).test(xml)),
      `${id} to be taken`,
    );
  };
  const { sessionStore } = session.adapter;
  sessionStore.recordMessage = () => undefined;
  await receive('M3', 10);
  await receive('M1', 0);
  await lists(session, CHAT, 2);
  const range = { lastMessageTimestamp: at + 1 };
  act(session, ['deleteChat', PEER, '1'], { deleteChatAction: { messageRange: range } }, -45);
  await lists(session, CHAT, 1);

  // The range ends at the newest message the phone itself received: one that a linked device sent can be newer.
  await receive('OWN', 30, { from: PHONE, recipient: PEER });
  const usedAt = async () => (await session.adapter.getChats()).find(chat => chat.id === CHAT)?.timestamp;
  await session.settled(async () => (await usedAt()) === at + 30, 'the own message');
  const messages = [{ key: { remoteJid: PEER, fromMe: true, id: 'OWN' }, timestamp: at + 30 }];
  const named = { lastMessageTimestamp: at + 10, messages };
  act(session, ['deleteChat', PEER, '1'], { deleteChatAction: { messageRange: named } }, -20);
  await session.settled(async () => (await unread(session, CHAT)) === undefined, 'the chat to go');
});

test('a deletion under one spelling of a contact leaves the newer message of the other in one flush', async t => {
  const session = await startSocketSession(t);
  const at = Number(now()) - 60;
  const lid = '55555555555555@lid';
  const receive = async (id, seconds, attrs) => {
    session.inject(messageNode({ id, offline: '0', t: String(at + seconds), ...attrs }, { conversation: id }));
    await until(() => session.written.some(xml => new RegExp(`^<receipt .*id='${id}'`).test(xml)), `${id} to be taken`);
  };
  session.adapter.sessionStore.addLidMappings([{ lid, pn: PEER }]);
  await receive('M1', 0, { from: PEER });
  await lists(session, CHAT, 1);
  session.sock.ev.buffer();
  act(
    session,
    ['deleteChat', PEER, '1'],
    { deleteChatAction: { messageRange: { lastMessageTimestamp: at + 1 } } },
    -40,
  );
  await receive('M2', 10, { from: lid, addressing_mode: 'lid', sender_pn: PEER });
  session.sock.ev.flush();
  await lists(session, lid, 1);
  await receive('M3', 20, { from: lid, addressing_mode: 'lid', sender_pn: PEER });
  await lists(session, lid, 2);
});

test('a message of a deleted chat that comes late under the other spelling of the contact is not unread', async t => {
  const session = await startSocketSession(t);
  const at = Number(now()) - 60;
  const lid = '55555555555555@lid';
  const receive = async (id, seconds, attrs) => {
    session.inject(messageNode({ id, offline: '0', t: String(at + seconds), ...attrs }, { conversation: id }));
    await until(() => session.written.some(xml => new RegExp(`^<receipt .*id='${id}'`).test(xml)), `${id} to be taken`);
  };
  session.adapter.sessionStore.addLidMappings([{ lid, pn: PEER }]);
  await receive('M1', 0, { from: PEER });
  await lists(session, CHAT, 1);
  session.sock.ev.buffer();
  act(
    session,
    ['deleteChat', PEER, '1'],
    { deleteChatAction: { messageRange: { lastMessageTimestamp: at + 1 } } },
    -40,
  );
  await receive('M3', 10, { from: PEER });
  session.sock.ev.flush();
  await lists(session, CHAT, 1);
  await receive('M0', 1, { from: lid, addressing_mode: 'lid', sender_pn: PEER });
  await lists(session, lid, 0);
  assert.equal(await unread(session, CHAT), 1);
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
  // It is the first of its chat as a rule, which nothing else lists.
  handedOver('FIRST', { conversation: 'from an ad' }, { remoteJid: '6282222222222@s.whatsapp.net' });
  await lists(session, '6282222222222@c.us', 1);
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
  mark(before, GROUP, false);
  await lists(before, GROUP, -1);
  await before.stop();

  const after = await startSocketSession(t, before, {}, store());
  await lists(after, CHAT, 3);
  await lists(after, GROUP, -1);
  assert.equal(isMarked(after, GROUP), true);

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
