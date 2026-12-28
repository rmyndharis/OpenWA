/**
 * WhatsApp's mark on a message the AI agent of a business wrote, from the stanza, an answer of the phone or the history
 * sync through the library's REAL socket and event buffer into the compiled adapter and its message store. Without
 * scripts/patch-baileys-ai-mark.js the library leaves the mark out of a live message.
 *
 * Runs over dist/ and needs the install-time patches applied (npm install runs them):
 * `npm run build && node --test test/engine-real/baileys-ai-mark.spec.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PEER, lib, until } from './support/baileys-session.mjs';
import { messageNode, startSocketSession } from './support/baileys-socket.mjs';

const { processHistoryMessage } = await import('@whiskeysockets/baileys/lib/Utils/history.js');

const PHONE = '6280000000000@s.whatsapp.net';
const TEXT = { conversation: 'We open at nine.' };
const bot = attrs => [{ tag: 'bot', attrs }];
const received = (id, extra, attrs) => messageNode({ from: PEER, id, ...attrs }, TEXT, extra);
/** A message of the account itself, as WhatsApp copies it to its linked devices. */
const own = (id, extra) =>
  messageNode(
    { from: PHONE, recipient: PEER, id },
    { deviceSentMessage: { destinationJid: PEER, message: TEXT } },
    extra,
  );

/** A session with every message it hands over, and the mark of the stored copy of each. */
async function start(t) {
  const seen = [];
  const history = [];
  const session = await startSocketSession(t, undefined, {
    onMessage: message => seen.push(message),
    onMessageCreate: message => seen.push(message),
    onHistoryMessages: async messages => void history.push(...messages),
  });
  const storedMark = async id => (await session.messageStore.getMessage('db-s1', id))?.is1PBizBotMessage;
  return { ...session, seen, history, storedMark };
}
/** What each message says of its author; `absent` for one without the field. */
const flags = messages =>
  Object.fromEntries(messages.map(m => [m.id, 'isAiGenerated' in m ? m.isAiGenerated : 'absent']));

test('only a live message WhatsApp marks as written by the AI agent of a business is flagged', async t => {
  const session = await start(t);
  const nodes = [
    received('AGENT', bot({ biz_bot: '1' })),
    own('OWN_AGENT', bot({ biz_bot: '1' })),
    received('OTHER_BOT', bot({ biz_bot: '3' })),
    received('OTHER_NODE', bot({ edit: 'last' })),
    received('PERSON'),
    own('OWN_PERSON'),
  ];
  for (const node of nodes) session.inject(node);
  await session.settled(() => session.seen.length === nodes.length, 'every message');
  assert.deepEqual(flags(session.seen), {
    AGENT: true,
    OWN_AGENT: true,
    OTHER_BOT: 'absent',
    OTHER_NODE: 'absent',
    PERSON: 'absent',
    OWN_PERSON: 'absent',
  });
  assert.deepEqual(
    session.seen.filter(m => m.fromMe).map(m => m.id),
    ['OWN_AGENT', 'OWN_PERSON'],
  );
  // The store keeps a message as JSON: what is read back still has the mark.
  await until(() => session.messageStore.rows.size === nodes.length, 'the stored copies');
  assert.equal(await session.storedMark('AGENT'), true);
  assert.equal(await session.storedMark('OWN_AGENT'), true);
  assert.ok(!(await session.storedMark('OTHER_BOT')));
  assert.ok(!(await session.storedMark('PERSON')));
});

test('the event buffer keeps the mark of a message that comes twice and is updated meanwhile', async t => {
  const session = await start(t);
  const answered = id => session.written.some(xml => /^<(ack|receipt) /.test(xml) && xml.includes(`id='${id}'`));
  session.sock.ev.buffer();
  // As the server hands over what waited for the account: marked `offline`.
  session.inject(received('AGENT', bot({ biz_bot: '1' }), { offline: '0' }));
  session.inject(received('AGENT', bot({ biz_bot: '1' }), { offline: '0' }));
  session.inject(received('PERSON', [], { offline: '0' }));
  // The stanzas of a chat are worked on in turn: the answer to the last one says that those before it are done.
  await until(() => answered('PERSON'), 'the answer to the last one');
  const key = { remoteJid: PEER, fromMe: false, id: 'AGENT' };
  session.sock.ev.emit('messages.update', [{ key, update: { status: lib.proto.WebMessageInfo.Status.DELIVERY_ACK } }]);
  assert.deepEqual(session.seen, [], 'the buffer still holds them');
  await session.settled(() => session.seen.length >= 2, 'both messages');
  assert.deepEqual(
    session.seen.map(m => m.id),
    ['AGENT', 'PERSON'],
  );
  assert.deepEqual(flags(session.seen), { AGENT: true, PERSON: 'absent' });
  await until(async () => (await session.storedMark('AGENT')) === true, 'the stored copy to have the mark');
});

test('a message the phone was asked for is flagged by the mark of the record it answers with', async t => {
  const session = await start(t);
  const answer = (id, mark) => {
    const key = { remoteJid: PEER, fromMe: false, id };
    // What the library keeps of a message that came without its content, until the phone answers.
    session.sock.placeholderResendCache.set(id, { key: { ...key }, messageTimestamp: Math.floor(Date.now() / 1000) });
    const webMessageInfoBytes = lib.proto.WebMessageInfo.encode({ key, message: TEXT, ...mark }).finish();
    return { placeholderMessageResendResponse: { webMessageInfoBytes } };
  };
  const peerDataOperationResult = [answer('AGENT', { is1PBizBotMessage: true }), answer('PERSON')];
  const protocolMessage = {
    type: 'PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE',
    peerDataOperationRequestResponseMessage: { peerDataOperationResult },
  };
  session.inject(messageNode({ from: PHONE, id: 'ANSWER', category: 'peer' }, { protocolMessage }));
  await session.settled(() => session.seen.length === 2, 'both messages');
  assert.deepEqual(flags(session.seen), { AGENT: true, PERSON: 'absent' });
});

test('a message of a history sync is flagged by the mark of its record', async t => {
  const session = await start(t);
  const record = (id, fromMe, mark) => ({
    message: { key: { remoteJid: PEER, fromMe, id }, message: TEXT, messageTimestamp: 1_786_000_000, ...mark },
  });
  const { HistorySync } = lib.proto;
  const sync = HistorySync.fromObject({
    syncType: 'RECENT',
    conversations: [
      {
        id: PEER,
        messages: [
          record('AGENT', false, { is1PBizBotMessage: true }),
          record('OWN_AGENT', true, { is1PBizBotMessage: true }),
          record('UNMARKED', false, { is1PBizBotMessage: false }),
          record('PERSON', false),
        ],
      },
    ],
  });
  const chunk = HistorySync.decode(HistorySync.encode(sync).finish());
  session.sock.ev.emit('messaging-history.set', { ...processHistoryMessage(chunk), isLatest: true });
  await session.settled(() => session.history.length === 4, 'the history');
  assert.deepEqual(flags(session.history), { AGENT: true, OWN_AGENT: true, UNMARKED: 'absent', PERSON: 'absent' });
});
