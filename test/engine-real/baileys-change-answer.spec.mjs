/**
 * A reaction, an edit, a delete for everyone, a pin, a status deletion and a member label made through the compiled
 * adapter over the library's REAL socket. WhatsApp answers each with an acknowledgement of the stanza's id, which the
 * library hands to nobody who did not register for that id. What this pins is the library's part: the stanza goes out
 * under the id the adapter chose, the adapter hears the acknowledgement of that id, and the library's own echo of the
 * change, which comes first, announces nothing.
 *
 * Runs over dist/: `npm run build && node --test test/engine-real/baileys-change-answer.spec.mjs`.
 * No WhatsApp account, no traffic beyond the loopback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { until } from './support/baileys-session.mjs';
import { startSocketSession } from './support/baileys-socket.mjs';

const LID = '11111111111111@lid';
const GROUP = '120363000000000000@g.us';

/** A session that holds an own message and an own status, and what it announced of changes. */
async function start(t) {
  const announced = [];
  const session = await startSocketSession(t, undefined, {
    onMessageReaction: event => announced.push(['reaction', event.messageId]),
    onMessageEdited: event => announced.push(['edit', event.messageId]),
    onMessageRevoked: event => announced.push(['delete', event.revokedId]),
    onMessageAck: event => announced.push(['ack', event.messageId]),
  });
  session.messageStore.seed({
    key: { remoteJid: LID, fromMe: true, id: 'OWN' },
    message: { conversation: 'as sent' },
    messageTimestamp: Math.floor(Date.now() / 1000) - 60,
  });
  const status = await session.adapter.postTextStatus('hello', { recipients: [LID] });
  await writtenMessage(session);
  return { ...session, announced, status };
}

/** The next message stanza the session writes: its attributes, and those of its `<meta>` child. */
async function writtenMessage({ written }) {
  const messages = () => written.filter(xml => xml.startsWith('<message '));
  await until(() => messages().length, 'the message to be written');
  const [xml] = written.splice(0).filter(line => line.startsWith('<message '));
  const attributesOf = tag =>
    Object.fromEntries([...(tag ?? '').matchAll(/([\w-]+)='([^']*)'/g)].map(([, name, value]) => [name, value]));
  return { ...attributesOf(/^<message [^>]*>/.exec(xml)[0]), meta: attributesOf(/<meta [^>]*>/.exec(xml)?.[0]) };
}

const changes = [
  ['a reaction', LID, undefined, ({ adapter }) => adapter.reactToMessage(LID, 'OWN', '+'), [['reaction', 'OWN']]],
  ['an edit', LID, '1', ({ adapter }) => adapter.editMessage(LID, 'OWN', 'as edited'), [['edit', 'OWN']]],
  ['a delete for everyone', LID, '7', ({ adapter }) => adapter.deleteMessage(LID, 'OWN', true), [['delete', 'OWN']]],
  ['a pin', LID, '2', ({ adapter }) => adapter.pinMessage(LID, 'OWN', 86_400), []],
  ['a status deletion', 'status@broadcast', '7', ({ adapter, status }) => adapter.deleteStatus(status.statusId), []],
  ['a member label', GROUP, undefined, ({ adapter }) => adapter.setGroupMemberLabel(GROUP, 'Site A'), []],
];

for (const [name, chat, edit, change, announcement] of changes) {
  test(`${name} is through, and announced, once WhatsApp acknowledged its stanza`, async t => {
    const session = await start(t);
    let through = false;
    const changing = change(session).then(() => (through = true));
    const written = await writtenMessage(session);
    assert.equal(written.to, chat);
    assert.equal(written.edit, edit);
    // The library's echo of the change is out by the time its buffer is.
    await session.settled(() => !session.sock.ev.isBuffering(), 'the echo of the change');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(through, false);
    assert.deepEqual(session.announced, []);

    session.acknowledge(written.id);
    await changing;
    await session.settled(() => session.announced.length >= announcement.length, 'the announcement');
    assert.deepEqual(session.announced, announcement);
  });

  test(`${name} WhatsApp refuses is refused, and announced nowhere`, async t => {
    const session = await start(t);
    const changing = change(session);
    const { id } = await writtenMessage(session);
    session.acknowledge(id, { error: '401' });
    await assert.rejects(changing, { name: 'EngineRefusedError', status: 403 });
    session.sock.ev.flush();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(session.announced, []);
  });
}

// The adapter relays the label itself, to know its id, so what the library sends for one is what it has to send.
test('a member label goes out as the library sends one, but for the reason of a cleared label', async t => {
  const session = await start(t);
  const sent = async label => {
    const setting = session.adapter.setGroupMemberLabel(GROUP, label);
    const { id, ...written } = await writtenMessage(session);
    session.acknowledge(id);
    await setting;
    return written;
  };
  await session.sock.updateMemberLabel(GROUP, 'Site A');
  const { id: _id, ...own } = await writtenMessage(session);

  assert.deepEqual(own.meta, { tag_reason: 'user_update', appdata: 'member_tag' });
  assert.deepEqual(await sent('Site A'), own);
  assert.deepEqual(await sent(''), { ...own, meta: { ...own.meta, tag_reason: 'user_delete' } });
});
