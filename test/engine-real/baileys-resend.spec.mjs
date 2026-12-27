/**
 * Whom the compiled adapter over the library's REAL socket sends a message again: a device that cannot read one asks for
 * it by its id, and only somebody the message went to may have it (scripts/patch-baileys-receipts.js, its second part).
 *
 * Runs over dist/: `npm run build && node --test test/engine-real/baileys-resend.spec.mjs`.
 * No WhatsApp account, no traffic beyond the loopback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { lib, until } from './support/baileys-session.mjs';
import { startSocketSession } from './support/baileys-socket.mjs';

const GROUP = '120363000000000001@g.us';
const STATUS = 'status@broadcast';
/** The member the harness lists in every group, and people it does not. */
const ANN = '11111111111111';
const ANN_PHONE = '6281111111111@s.whatsapp.net';
const BOB = '22222222222222';
const EVE = '33333333333333';
const PEER = '6282222222222';

/** Somebody's request for the message `id`, and for `more`, with the keys of their device unless `keys` is false. */
const retry = (from, participant, id, { count = '1', keys = true, more = [] } = {}) => ({
  tag: 'receipt',
  attrs: { from, ...(participant && { participant }), id, type: 'retry', t: String(Math.floor(Date.now() / 1000)) },
  content: [
    ...(more.length
      ? [{ tag: 'list', attrs: {}, content: more.map(other => ({ tag: 'item', attrs: { id: other } })) }]
      : []),
    { tag: 'retry', attrs: { count, id, t: '1', v: '1' } },
    { tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0, 1]) },
    ...(keys
      ? [
          {
            tag: 'keys',
            attrs: {},
            content: [
              { tag: 'type', attrs: {}, content: Buffer.from([5]) },
              { tag: 'identity', attrs: {}, content: Buffer.alloc(32, 1) },
              {
                tag: 'skey',
                attrs: {},
                content: [
                  { tag: 'id', attrs: {}, content: Buffer.from([0, 0, 1]) },
                  { tag: 'value', attrs: {}, content: Buffer.alloc(32, 2) },
                  { tag: 'signature', attrs: {}, content: Buffer.alloc(64, 3) },
                ],
              },
            ],
          },
        ]
      : []),
  ],
});

/** A session that notes whose keys the library replaced, and gives the group the members of `roster`. */
async function start(t, { from, roster = [], ...metadata } = {}) {
  const session = await startSocketSession(t, from);
  const { sock } = session;
  const replaced = [];
  Object.assign(sock.signalRepository, {
    injectE2ESession: async ({ jid }) => void replaced.push(jid),
    deleteSession: async jids => void replaced.push(...jids),
  });
  sock.groupMetadata = async id => ({ id, participants: roster.map(jid => ({ id: jid })), ...metadata });
  const messages = () => session.written.filter(xml => xml.startsWith('<message'));
  /** What the session sends because of `node`: the address of each stanza, and whether it is for one device alone. */
  const answers = async node => {
    const before = messages().length;
    const done = session.written.length;
    session.inject(node);
    // The library acknowledges the request once it is done with it.
    await until(
      () => session.written.slice(done).some(xml => xml.startsWith('<ack') && xml.includes(`id='${node.attrs.id}'`)),
      'the request to be worked on',
    );
    return messages()
      .slice(before)
      .map(xml => ({
        to: /^<message[^>]* to='([^']*)'/.exec(xml)[1],
        ...(/^<message[^>]* participant='/.test(xml) && {
          participant: /^<message[^>]* participant='([^']*)'/.exec(xml)[1],
        }),
        ...(/^<message[^>]* edit='/.test(xml) && { edit: /^<message[^>]* edit='(\d)'/.exec(xml)[1] }),
        alone: /<enc [^>]*count='/.test(xml) && !xml.includes('<participants') && !xml.includes("type='skmsg'"),
      }));
  };
  return { ...session, replaced, answers, messages };
}

const alone = (to, participant, edit) => [
  { to, ...(participant && { participant }), ...(edit && { edit }), alone: true },
];

test('a member who cannot read a group message gets it again, and only the device that asked', async t => {
  const { sock, answers } = await start(t);
  const { key } = await sock.sendMessage(GROUP, { text: 'hello' });
  await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: `${ANN}@lid`, pn: ANN_PHONE }]);

  for (const device of [`${ANN}@lid`, `${ANN}:5@lid`, ANN_PHONE, ANN_PHONE.replace('@', ':5@')]) {
    assert.deepEqual(await answers(retry(GROUP, device, key.id)), alone(GROUP, device), device);
  }
});

test('somebody who is not in the group gets neither the message nor a session with their keys', async t => {
  const { sock, answers, replaced } = await start(t, { roster: [`${ANN}@lid`, `${BOB}@lid`] });
  const { key } = await sock.sendMessage(GROUP, { text: 'hello' });

  // A phone number that reads like the privacy id of a member is not that member.
  for (const device of [`${EVE}@lid`, `${EVE}:7@lid`, `${ANN}@s.whatsapp.net`, undefined]) {
    assert.deepEqual(await answers(retry(GROUP, device, key.id)), [], device);
  }
  // Nor does an id of no message of the account get them that far.
  assert.deepEqual(await answers(retry(GROUP, `${EVE}:7@lid`, 'MADE-UP')), []);
  assert.deepEqual(replaced, []);
});

test('a member the message was not sent by gets it: one who joined since, and one a partial list leaves out', async t => {
  const joined = await start(t, { roster: [`${ANN}@lid`, `${BOB}@lid`] });
  const { key } = await joined.sock.sendMessage(GROUP, { text: 'hello' });
  assert.deepEqual(await joined.answers(retry(GROUP, `${BOB}@lid`, key.id)), alone(GROUP, `${BOB}@lid`));

  const partial = await start(t, { roster: [`${ANN}@lid`], size: 40 });
  const { key: other } = await partial.sock.sendMessage(GROUP, { text: 'hello' });
  assert.deepEqual(await partial.answers(retry(GROUP, `${BOB}@lid`, other.id)), alone(GROUP, `${BOB}@lid`));
});

test('a request that cannot be checked is refused, and one of a recorded recipient needs no check', async t => {
  const { sock, answers, replaced } = await start(t);
  let queries = 0;
  sock.groupMetadata = async () => {
    queries++;
    throw new Error('not answered');
  };
  const { key } = await sock.sendMessage(GROUP, { text: 'hello' });

  // One request is checked as a whole, whatever it names, and once more when WhatsApp does not answer.
  assert.deepEqual(await answers(retry(GROUP, `${BOB}@lid`, key.id, { more: ['M2', 'M3', 'M4'] })), []);
  assert.equal(queries, 2);
  assert.deepEqual(replaced, []);
  assert.deepEqual(await answers(retry(GROUP, `${ANN}@lid`, key.id)), alone(GROUP, `${ANN}@lid`));
  assert.equal(queries, 2);

  sock.groupMetadata = async id => {
    if (++queries === 3) throw new Error('not answered');
    return { id, participants: [{ id: `${BOB}@lid` }] };
  };
  assert.deepEqual(await answers(retry(GROUP, `${BOB}@lid`, key.id)), alone(GROUP, `${BOB}@lid`));
});

test('another device of the account gets its message, by either of its ids', async t => {
  const { sock, answers } = await start(t);
  const { key } = await sock.sendMessage(GROUP, { text: 'hello' });

  for (const device of ['99999999999999:9@lid', '6280000000000:9@s.whatsapp.net', '99999999999999@lid']) {
    assert.deepEqual(await answers(retry(GROUP, device, key.id)), alone(GROUP, device), device);
  }
});

test('every viewer of a status gets it again under the status, with its key, and nobody else', async t => {
  const { adapter, sock, answers, replaced, messages, acknowledge, messageStore } = await start(t, {
    roster: [`${EVE}@lid`],
  });
  Object.assign(sock.signalRepository, {
    hasSenderKey: async () => true,
    getSenderKeyDistributionMessage: async () => Buffer.from('the key of the status'),
  });
  // The library drops its copy at the first request, a refused one included: the adapter's serves every viewer.
  const { statusId } = await adapter.postTextStatus('my day', { recipients: [`${ANN}@lid`, `${BOB}@lid`] });

  assert.deepEqual(await answers(retry(STATUS, `${EVE}:7@lid`, statusId)), []);
  assert.deepEqual(await answers(retry(STATUS, `${EVE}@lid`, statusId)), []);
  assert.deepEqual(replaced, []);

  for (const device of [`${ANN}@lid`, `${BOB}@lid`, `${BOB}:9@lid`]) {
    assert.deepEqual(await answers(retry(STATUS, device, statusId)), alone(STATUS, device), device);
    const sent = Buffer.from(/<enc [^>]*>\s*([0-9a-f]+)\s*</.exec(messages().at(-1))[1], 'hex');
    const message = lib.proto.Message.decode(sent.subarray(0, -sent.at(-1)));
    assert.equal(message.senderKeyDistributionMessage?.groupId, STATUS);
  }
  sock.ev.flush();
  assert.equal(messageStore.rows.size, 0);

  // What the library does when the connection ends: the next one starts without the messages sent before.
  sock.messageRetryManager.clear();
  assert.deepEqual(await answers(retry(STATUS, `${ANN}@lid`, statusId)), alone(STATUS, `${ANN}@lid`));
  // Asked for as a message of a group or of a one-to-one chat, it is no message of theirs.
  assert.deepEqual(await answers(retry(GROUP, `${EVE}@lid`, statusId)), []);
  assert.deepEqual(await answers(retry(`${EVE}@lid`, undefined, statusId)), []);

  const before = messages().length;
  const deleted = adapter.deleteStatus(statusId);
  await until(() => messages().length > before, 'the deletion to be sent');
  const [, deletionId] = /^<message[^>]* id='([^']*)'/.exec(messages().at(-1));
  acknowledge(deletionId);
  await deleted;
  assert.deepEqual(await answers(retry(STATUS, `${BOB}@lid`, statusId)), []);

  // The deletion is a message like the status: a viewer who cannot read it keeps the status on their phone.
  for (const viewer of [`${ANN}@lid`, `${BOB}@lid`]) {
    assert.deepEqual(await answers(retry(STATUS, viewer, deletionId)), alone(STATUS, viewer, '7'), viewer);
  }
  sock.messageRetryManager.clear();
  assert.deepEqual(await answers(retry(STATUS, `${BOB}@lid`, deletionId)), alone(STATUS, `${BOB}@lid`, '7'));
  assert.deepEqual(await answers(retry(STATUS, `${EVE}@lid`, deletionId)), []);
});

test('a reaction to a status goes out again to whoever posted it, and to nobody else', async t => {
  const { adapter, answers, messages, acknowledge, messageStore } = await start(t);
  const theirs = { remoteJid: STATUS, fromMe: false, id: 'THEIRS', participant: `${ANN}@lid` };
  await messageStore.put('db-s1', { key: theirs, message: { conversation: 'my day' } });
  const reacting = adapter.reactToMessage(STATUS, 'THEIRS', '+');
  await until(() => messages().length > 0, 'the reaction to be sent');
  const [, reactionId] = /^<message[^>]* id='([^']*)'/.exec(messages().at(-1));
  acknowledge(reactionId);
  await reacting;

  assert.deepEqual(await answers(retry(STATUS, `${EVE}@lid`, reactionId)), []);
  assert.deepEqual(await answers(retry(STATUS, `${ANN}:5@lid`, reactionId)), alone(STATUS, `${ANN}:5@lid`));
});

test('a contact who cannot read a message gets it again on the device that asked, over the session it has', async t => {
  const { sock, answers, written } = await start(t);
  const chat = `${PEER}@s.whatsapp.net`;
  const { key } = await sock.sendMessage(chat, { text: 'hello' });
  const asked = written.length;

  assert.deepEqual(await answers(retry(chat, undefined, key.id, { keys: false })), alone(chat));
  assert.deepEqual(
    written.slice(asked).filter(xml => xml.includes("xmlns='encrypt'")),
    [],
  );
});

test('a deletion made as an admin of the group goes out again as one', async t => {
  const { sock, answers } = await start(t);
  const theirs = { remoteJid: GROUP, fromMe: false, id: 'THEIRS', participant: `${BOB}@lid` };
  const { key } = await sock.sendMessage(GROUP, { delete: theirs });
  assert.deepEqual(await answers(retry(GROUP, `${ANN}@lid`, key.id)), alone(GROUP, `${ANN}@lid`, '8'));
});

test('a message sent before a restart is given to the members of the group alone', async t => {
  const before = await start(t);
  const { key, message } = await before.sock.sendMessage(GROUP, { text: 'hello' });
  await before.messageStore.put('db-s1', { key, message });
  await before.stop();

  const { answers, replaced } = await start(t, { from: before, roster: [`${ANN}@lid`] });
  assert.deepEqual(await answers(retry(GROUP, `${EVE}:7@lid`, key.id)), []);
  assert.deepEqual(replaced, []);
  assert.deepEqual(await answers(retry(GROUP, `${ANN}:5@lid`, key.id)), alone(GROUP, `${ANN}:5@lid`));
});
