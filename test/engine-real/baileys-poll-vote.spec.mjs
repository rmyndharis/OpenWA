/**
 * A vote made through the compiled adapter over the library's REAL socket. It goes out encrypted, so only whoever gets
 * it can tell whether it is the vote that was asked for: the library reads it back here as it does on their device,
 * with the key of the poll put on their side and the secret the poll came with. The session tells of it as of one made
 * on the phone of the account, by the poll.vote event alone.
 *
 * Runs over dist/: `npm run build && node --test test/engine-real/baileys-poll-vote.spec.mjs`.
 * No WhatsApp account, no traffic beyond the loopback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lib, until } from './support/baileys-session.mjs';
import { messageNode, startSocketSession } from './support/baileys-socket.mjs';

const ME = { pn: '6280000000000@s.whatsapp.net', lid: '99999999999999@lid' };
const ANN = { pn: '6281111111111@s.whatsapp.net', lid: '11111111111111@lid' };
const ANN_CHAT = '6281111111111@c.us';
const GROUP = '120363000000000000@g.us';
const LIST = '1700000000@broadcast';
const SECRET = Buffer.alloc(32, 0x42);

const byText = text => createHash('sha256').update(text).digest('hex');
/** A poll as it is delivered, with the secret its votes are encrypted with. */
const pollOf = (fields = {}) => ({
  pollCreationMessage: {
    name: 'Lunch?',
    options: [{ optionName: 'Rice' }, { optionName: 'Noodles' }, { optionName: 'Soup' }],
    selectableOptionsCount: 0,
    ...fields,
  },
  messageContextInfo: { messageSecret: SECRET.toString('base64') },
});

/** A session, with what it told of votes, of messages the account sent and of acknowledgements. */
async function start(t) {
  const votes = [];
  const created = [];
  const acks = [];
  const session = await startSocketSession(t, undefined, {
    onPollVote: vote => votes.push(vote),
    onMessageCreate: message => created.push(message.id),
    onMessageAck: id => acks.push(id),
  });
  const { adapter, written, messageStore } = session;
  /** Has the session hold a poll under `key`. */
  const seed = (key, message = pollOf()) =>
    messageStore.seed({ key: { fromMe: false, ...key, id: 'POLL' }, message, messageTimestamp: 1_700_000_000 });
  /** Votes, has WhatsApp accept it, and gives the stanza that went out. */
  const vote = async (chatId, options, pollId = 'POLL') => {
    written.length = 0;
    const voting = adapter.votePoll(chatId, pollId, options);
    // A vote refused before it is written fails here, not at the wait for a stanza that never comes.
    await Promise.race([voting, until(() => written.some(xml => xml.startsWith('<message ')), 'the vote to go out')]);
    const xml = written.find(line => line.startsWith('<message '));
    const [, id, to] = /^<message id='([^']*)' to='([^']*)'/.exec(xml);
    session.acknowledge(id);
    await voting;
    await session.settled(() => votes.length, 'the vote to be told');
    return { xml, id, to };
  };
  return { ...session, votes, created, acks, seed, vote };
}

/** The vote a stanza carries to others. The copy for the account's own phone has it one level down. */
const carried = xml =>
  [...xml.matchAll(/<enc [^>]*>\s*([0-9a-f]+)\s*</g)]
    .map(([, hex]) => Buffer.from(hex, 'hex'))
    .map(enc => lib.proto.Message.decode(enc.subarray(0, -enc.at(-1))))
    .find(message => message.pollUpdateMessage);

/** What the library reads on Ann's device of the vote in a stanza to `to`: the options, and the key of the poll. */
async function readByAnn(to, { xml, id }, secret = SECRET) {
  const from = to === GROUP ? { remoteJid: GROUP, participant: ME.lid, participantAlt: ME.pn } : { remoteJid: ME.lid };
  const received = { key: { ...from, fromMe: false, id }, message: carried(xml) };
  lib.cleanMessage(received, ANN.pn, ANN.lid);
  const read = await lib.decryptMessageAddon(received, {
    me: { id: ANN.pn, lid: ANN.lid },
    getParent: async () => ({ messageSecret: secret }),
  });
  assert.equal(read.ok, true, `${read.reason}: ${read.error}`);
  // The library tries every pair of ids. WhatsApp's own apps read a vote for two ids of one kind.
  const kinds = Object.values(read.usedJids).map(jid => jid.split('@')[1]);
  assert.equal(new Set(kinds).size, 1, `encrypted for ${kinds}`);
  const options = read.message.selectedOptions.map(hash => Buffer.from(hash).toString('hex'));
  return { options, poll: read.targetKey };
}

/** Each poll by the chat it is voted in and its key in the store, and whether it was Ann who posted it. */
const polls = [
  ['of the contact in a one-to-one chat', ANN.lid, { remoteJid: ANN.lid, remoteJidAlt: ANN.pn }, true],
  ['of the account in a one-to-one chat', ANN.lid, { remoteJid: ANN.lid, remoteJidAlt: ME.pn, fromMe: true }, false],
  ['of somebody else in a group', GROUP, { remoteJid: GROUP, participant: ANN.lid, participantAlt: ANN.pn }, true],
  ['of somebody a group names by number alone', GROUP, { remoteJid: GROUP, participant: ANN.pn }, true],
  ['of the account in a group', GROUP, { remoteJid: GROUP, participant: ME.lid, fromMe: true }, false],
  // Beside the phone number of the contact stands the account itself, which the library takes for the chat too.
  ['of the account, kept by phone number', ANN_CHAT, { remoteJid: ANN.pn, remoteJidAlt: ME.lid, fromMe: true }, false],
  // The key names the list, which nobody but its owner knows.
  ['of a broadcast list the account is on', ANN.lid, { remoteJid: LIST, participant: ANN.lid }, true],
];

for (const [whose, chat, key, byAnn] of polls) {
  for (const [what, options] of [
    ['a vote', ['Noodles', 'Rice']],
    ['the vote taken back', []],
  ]) {
    test(`${what} on a poll ${whose} is read as it was cast`, async t => {
      const session = await start(t);
      await session.sock.signalRepository.lidMapping.storeLIDPNMappings([ANN]);
      session.seed(key);

      const stanza = await session.vote(chat, options);

      const to = chat === GROUP ? GROUP : ANN.lid;
      assert.equal(stanza.to, to);
      assert.match(stanza.xml, /<meta [^>]*polltype='vote'/);
      const read = await readByAnn(to, stanza);
      assert.deepEqual(read.options.sort(), options.map(byText).sort());
      assert.deepEqual([read.poll.id, read.poll.fromMe], ['POLL', byAnn]);

      const [{ timestamp, timestampMs, selectedOptions, chatId, ...told }, ...more] = session.votes;
      assert.deepEqual(told, { pollMessageId: 'POLL', voterId: '6280000000000@c.us', pollName: 'Lunch?' });
      assert.deepEqual(selectedOptions.sort(), options.toSorted());
      assert.equal(timestamp, Math.floor(timestampMs / 1000));
      assert.equal(chatId, to);
      assert.deepEqual(more, []);
    });
  }
}

test('a vote on a poll sent through the API is encrypted with the secret the library made for it', async t => {
  const session = await start(t);
  const poll = await session.adapter.sendPollMessage(ANN.lid, { name: 'Lunch?', options: ['Rice', 'Soup'] });
  const { message } = await session.messageStore.getMessage('db-s1', poll.id);
  const secret = Buffer.from(message.messageContextInfo.messageSecret, 'base64');

  const stanza = await session.vote(ANN.lid, ['Soup'], poll.id);

  assert.deepEqual((await readByAnn(ANN.lid, stanza, secret)).options, [byText('Soup')]);
  assert.deepEqual(session.votes[0].selectedOptions, ['Soup']);
});

test('the secret of a poll in a disappearing chat, and that of one in a wrapper of its own, is found', async t => {
  for (const wrap of [
    ({ messageContextInfo, ...poll }) => ({ ephemeralMessage: { message: poll }, messageContextInfo }),
    poll => ({ pollCreationMessageV4: { message: poll } }),
  ]) {
    const session = await start(t);
    session.seed({ remoteJid: ANN.lid }, wrap(pollOf()));
    const stanza = await session.vote(ANN.lid, ['Soup']);
    assert.deepEqual((await readByAnn(ANN.lid, stanza)).options, [byText('Soup')]);
  }
});

test('a vote on a poll with pictures names the option by its text, as on any other', async t => {
  const session = await start(t);
  const options = ['Rice', 'Soup'].map((optionName, i) => ({ optionName, optionHash: `${i}a`.repeat(32) }));
  session.seed({ remoteJid: ANN.lid }, pollOf({ pollContentType: 'IMAGE', options }));

  const stanza = await session.vote(ANN.lid, ['Soup']);

  assert.deepEqual((await readByAnn(ANN.lid, stanza)).options, [byText('Soup')]);
  assert.deepEqual(session.votes[0].selectedOptions, ['Soup']);
});

test('a vote is told where only the library knows the privacy id of a contact the poll names by number', async t => {
  const session = await start(t);
  session.seed({ remoteJid: ANN.pn });
  await session.sock.signalRepository.lidMapping.storeLIDPNMappings([ANN]);

  const stanza = await session.vote(ANN_CHAT, ['Rice']);

  assert.equal(stanza.to, ANN.lid);
  assert.deepEqual((await readByAnn(ANN.lid, stanza)).options, [byText('Rice')]);
  assert.deepEqual(session.votes[0].selectedOptions, ['Rice']);
});

test('a vote is no message of its chat: not stored, announced, previewed, counted or acknowledged as one', async t => {
  const session = await start(t);
  session.inject(messageNode({ id: 'POLL', type: 'poll', from: ANN.lid, sender_pn: ANN.pn }, pollOf()));
  const listed = async () => (await session.adapter.getChats()).find(chat => chat.id === ANN.lid);
  await session.settled(async () => (await listed())?.lastMessage === 'Lunch?', 'the poll to be previewed');
  const before = await listed();
  assert.equal(before.unreadCount, 1);

  const { id } = await session.vote(ANN.lid, ['Rice']);
  session.inject({ tag: 'receipt', attrs: { id, from: ANN.lid, t: '1700000000' } });
  await until(
    () => session.written.some(xml => xml.startsWith('<ack ') && xml.includes(id)),
    'the receipt to be taken',
  );
  await session.settled(() => !session.sock.ev.isBuffering(), 'what the library makes of the vote');
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual([...session.messageStore.rows.keys()], ['POLL']);
  assert.deepEqual(session.created, []);
  assert.deepEqual(session.acks, []);
  assert.equal(session.votes.length, 1);
  assert.deepEqual(await listed(), before);
});
