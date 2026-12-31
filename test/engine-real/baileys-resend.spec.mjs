/**
 * Whom the compiled adapter over the library's REAL socket sends a message again: a device that cannot read one asks for
 * it by its id, and only somebody the message went to may have it (scripts/patch-baileys-receipts.js, its second part).
 *
 * Runs over dist/: `npm run build && node --test test/engine-real/baileys-resend.spec.mjs`.
 * No WhatsApp account, no traffic beyond the loopback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { lib, until } from './support/baileys-session.mjs';
import { messageNode, startSocketSession } from './support/baileys-socket.mjs';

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
async function start(t, { from, roster = [], callbacks, ...metadata } = {}) {
  const session = await startSocketSession(t, from, callbacks);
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
  /** Runs `send` and gives the id of the stanza that went out, accepted by WhatsApp. */
  const sentBy = async send => {
    const before = messages().length;
    const done = send();
    await until(() => messages().length > before, 'the message to go out');
    const [, id] = /^<message[^>]* id='([^']*)'/.exec(messages().at(-1));
    session.acknowledge(id);
    await done;
    return id;
  };
  return { ...session, replaced, answers, messages, sentBy };
}

/** The message a stanza carries. The copy for the account's own phone, which comes first, has it one level down. */
const carried = xml => {
  const enc = Buffer.from(/<enc [^>]*>\s*([0-9a-f]+)\s*</.exec(xml)[1], 'hex');
  const message = lib.proto.Message.decode(enc.subarray(0, -enc.at(-1)));
  return message.deviceSentMessage?.message ?? message;
};

/** The message a stanza carries for a whole group. */
const carriedByGroup = xml => {
  const enc = Buffer.from(/<enc [^>]*type='skmsg'[^>]*>\s*([0-9a-f]+)\s*</.exec(xml)[1], 'hex');
  return lib.proto.Message.decode(enc.subarray(0, -enc.at(-1)));
};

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

test('a group status goes to its group as one, and again to a member who asks, until it is deleted', async t => {
  const { adapter, sock, answers, messages, sentBy, messageStore } = await start(t, { roster: [`${ANN}@lid`] });
  const isGroupStatus = xml => /<meta [^>]*is_group_status='true'/.test(xml);

  const statusId = await sentBy(() => adapter.postTextStatus('our day', { groupId: GROUP }));
  const [posted] = messages();
  assert.match(posted, new RegExp(`^<message[^>]* to='${GROUP}'`));
  assert.ok(isGroupStatus(posted), posted);
  assert.equal(carriedByGroup(posted).groupStatusMessageV2.message.extendedTextMessage.text, 'our day');
  sock.ev.flush();
  assert.equal(messageStore.rows.size, 0);

  assert.deepEqual(await answers(retry(GROUP, `${ANN}@lid`, statusId)), alone(GROUP, `${ANN}@lid`));
  // The next connection starts without the messages the library kept: the adapter's copy serves the member.
  sock.messageRetryManager.clear();
  assert.deepEqual(await answers(retry(GROUP, `${ANN}@lid`, statusId)), alone(GROUP, `${ANN}@lid`));
  assert.ok(isGroupStatus(messages().at(-1)), messages().at(-1));
  assert.deepEqual(await answers(retry(GROUP, `${EVE}@lid`, statusId)), []);
  // It is no status of the account, and no message of another group.
  assert.deepEqual(await answers(retry(STATUS, `${ANN}@lid`, statusId)), []);
  assert.deepEqual(await answers(retry('120363000000000002@g.us', `${ANN}@lid`, statusId)), []);

  await sentBy(() => adapter.deleteStatus(statusId));
  const deletion = messages().at(-1);
  assert.match(deletion, new RegExp(`^<message[^>]* to='${GROUP}'`));
  assert.match(deletion, /^<message[^>]* edit='7'/);
  assert.ok(isGroupStatus(deletion), deletion);
  assert.deepEqual(await answers(retry(GROUP, `${ANN}@lid`, statusId)), []);
});

test('a group status with media names its type, as media sent to the group does, and again to a member who asks', async t => {
  const { adapter, sock, answers, messages, sentBy } = await start(t, { roster: [`${ANN}@lid`] });
  sock.waUploadToServer = async () => ({ mediaUrl: 'https://mmg.whatsapp.net/v/x', directPath: '/v/x' });
  const types = xml => [...xml.matchAll(/<enc [^>]*>/g)].map(([enc]) => /mediatype='([^']*)'/.exec(enc)?.[1]);

  const data = Buffer.from('OggS');
  const statusId = await sentBy(() => adapter.postVoiceStatus({ data, mimetype: 'audio/ogg' }, { groupId: GROUP }));
  const video = { data: Buffer.from('not a real video'), mimetype: 'video/mp4' };
  await sentBy(() => adapter.postVideoStatus(video, { groupId: GROUP }));

  const [voice, clip] = messages();
  for (const xml of [voice, clip]) assert.match(xml, /^<message[^>]* type='media'/);
  assert.deepEqual([...new Set(types(voice))], ['ptt']);
  assert.deepEqual([...new Set(types(clip))], ['video']);

  assert.deepEqual(await answers(retry(GROUP, `${ANN}@lid`, statusId)), alone(GROUP, `${ANN}@lid`));
  assert.deepEqual(types(messages().at(-1)), ['ptt']);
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
  for (const device of [`${ANN}@lid`, `${ANN}:5@lid`]) {
    assert.deepEqual(await answers(retry(STATUS, device, reactionId)), alone(STATUS, device), device);
  }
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

test('a reaction, a pin, a vote, an edit and a deletion are given again as they went out, to all who ask', async t => {
  const { adapter, sock, answers, messages, acknowledge } = await start(t, { roster: [`${ANN}@lid`, `${BOB}@lid`] });
  sock.onWhatsApp = async (...jids) => jids.map(jid => ({ jid, exists: true }));
  /** The `edit` of a stanza, without which WhatsApp Web drops a deletion or a pin, and the change it carries. */
  const said = xml => {
    const { reactionMessage, pinInChatMessage, protocolMessage, pollUpdateMessage } = carried(xml);
    return [
      /^<message[^>]* edit='(\d)'/.exec(xml)?.[1],
      reactionMessage ?? pinInChatMessage ?? protocolMessage ?? pollUpdateMessage,
    ];
  };
  const contact = `${PEER}@s.whatsapp.net`;
  for (const [chat, requests] of [
    [GROUP, [`${ANN}@lid`, `${BOB}@lid`].map(member => id => retry(GROUP, member, id))],
    [contact, [contact, `${PEER}:7@s.whatsapp.net`].map(device => id => retry(device, undefined, id))],
  ]) {
    const { id } = await adapter.sendTextMessage(chat, 'hello');
    const poll = await adapter.sendPollMessage(chat, { name: 'Lunch?', options: ['Rice', 'Soup'] });
    /** Makes a change; gives what went out first, and what each device is sent that asks for it. */
    const change = async (edit, run, changed = id) => {
      const before = messages().length;
      const done = run();
      await until(() => messages().length > before, 'the change to be sent');
      const first = said(messages().at(-1));
      assert.equal(first[0], edit);
      assert.equal((first[1].key ?? first[1].pollCreationMessageKey).id, changed);
      const [, changeId] = /^<message[^>]* id='([^']*)'/.exec(messages().at(-1));
      acknowledge(changeId);
      await done;
      const given = async () => {
        const asked = messages().length;
        for (const request of requests) await answers(request(changeId));
        return messages().slice(asked).map(said);
      };
      return [first, given, changeId];
    };
    const changes = [
      await change(undefined, () => adapter.reactToMessage(chat, id, '+')),
      await change('2', () => adapter.pinMessage(chat, id, 86400)),
      await change('1', () => adapter.editMessage(chat, id, 'changed')),
      await change(undefined, () => adapter.votePoll(chat, poll.id, ['Soup']), poll.id),
    ];
    for (const [first, given] of changes) assert.deepEqual(await given(), [first, first], chat);
    sock.messageRetryManager.clear(); // as when the connection ends
    for (const [first, given] of changes) assert.deepEqual(await given(), [first, first], chat);

    const lastEdit = await change('1', () => adapter.editMessage(chat, id, 'changed again'));
    const [deletion, given] = await change('7', () => adapter.deleteMessage(chat, id, true));
    // The text of a deleted message is no longer given, whether the library still holds the edit or the adapter alone.
    assert.ok(sock.messageRetryManager.messageKeyIndex.has(lastEdit[2]));
    assert.deepEqual(await lastEdit[1](), [], chat);
    sock.messageRetryManager.clear();
    assert.deepEqual(await changes[2][1](), [], chat);
    assert.deepEqual(await given(), [deletion, deletion], chat);
  }
});

test('what was deleted on the phone or by an admin is given to nobody any more, and nor is its edit', async t => {
  const revoked = [];
  const { adapter, sock, answers, sentBy, inject, settled, messageStore } = await start(t, {
    participants: [{ id: `${ANN}@lid` }, { id: `${BOB}@lid`, admin: 'admin' }],
    callbacks: { onMessageRevoked: ({ id }) => revoked.push(id) },
  });
  sock.onWhatsApp = async (...jids) => jids.map(jid => ({ jid, exists: true }));
  const phone = '6280000000000@s.whatsapp.net';
  const contact = `${PEER}@s.whatsapp.net`;
  const deletion = (id, key) => ({ protocolMessage: { type: 0, key: { id, ...key } } });
  const own = { fromMe: true };
  const byAdmin = id => [
    { from: GROUP, participant: `${BOB}@lid` },
    deletion(id, { remoteJid: GROUP, fromMe: false, participant: '99999999999999@lid' }),
  ];
  let deletions = 0;
  for (const [what, chat, requester, node, unstored] of [
    ['on the phone, in a group', GROUP, `${ANN}@lid`, id => [{ from: GROUP, participant: phone }, deletion(id, own)]],
    ['by an admin of the group', GROUP, `${ANN}@lid`, byAdmin],
    // One the session keeps no copy of, as with STORE_EPHEMERAL_MESSAGES=false.
    ['by an admin, of a message that was not stored', GROUP, `${ANN}@lid`, byAdmin, true],
    [
      'on the phone, in a chat',
      contact,
      undefined,
      id => [
        { from: phone, recipient: contact },
        { deviceSentMessage: { destinationJid: contact, message: deletion(id, { ...own, remoteJid: contact }) } },
      ],
    ],
  ]) {
    const id = await sentBy(() => adapter.sendTextMessage(chat, 'hello'));
    const editId = await sentBy(() => adapter.editMessage(chat, id, 'changed'));
    const unasked = await sentBy(() => adapter.sendTextMessage(chat, 'nobody asked for this one yet'));
    if (unstored) messageStore.rows.clear();
    // Outside a group the library drops its copy at the first request, so the message is the store's from then on.
    for (const [asked, edit] of [
      [id, undefined],
      [editId, '1'],
    ]) {
      assert.deepEqual(await answers(retry(chat, requester, asked)), alone(chat, requester, edit), what);
    }
    for (const gone of [id, unasked]) {
      const [attrs, message] = node(gone);
      inject(messageNode({ ...attrs, id: `DELETION-${++deletions}` }, message));
      await settled(() => revoked.includes(gone), `the deletion ${what}`);
    }
    for (const asked of [id, editId, unasked]) {
      assert.deepEqual(await answers(retry(chat, requester, asked)), [], what);
    }
    // Of a request for several messages, the others are given.
    const left = await sentBy(() => adapter.sendTextMessage(chat, 'still there'));
    assert.deepEqual(
      await answers(retry(chat, requester, id, { more: [left, unasked] })),
      alone(chat, requester),
      what,
    );
  }
});

test('a status that was deleted, here or on the phone, is given to no viewer any more', async t => {
  const revoked = [];
  const { adapter, sock, answers, messages, acknowledge, inject, settled } = await start(t, {
    callbacks: { onMessageRevoked: ({ id }) => revoked.push(id) },
  });
  const post = async () => (await adapter.postTextStatus('my day', { recipients: [`${ANN}@lid`] })).statusId;
  const [kept, asked, unasked, deletedHere] = [await post(), await post(), await post(), await post()];
  assert.deepEqual(await answers(retry(STATUS, `${ANN}@lid`, asked)), alone(STATUS, `${ANN}@lid`));

  for (const id of [asked, unasked]) {
    inject(
      messageNode(
        { from: STATUS, participant: '6280000000000@s.whatsapp.net', id: `DELETION-${id}` },
        { protocolMessage: { type: 0, key: { remoteJid: STATUS, fromMe: true, id } } },
      ),
    );
    await settled(() => revoked.includes(id), 'the deletion on the phone');
  }
  const before = messages().length;
  const deleted = adapter.deleteStatus(deletedHere);
  await until(() => messages().length > before, 'the deletion to be sent');
  const [, deletionId] = /^<message[^>]* id='([^']*)'/.exec(messages().at(-1));
  // The library is done with a send once it keeps a copy of it.
  await until(() => sock.messageRetryManager.getRecentMessage(STATUS, deletionId), 'the deletion to be kept');
  const askedMeanwhile = answers(retry(STATUS, `${ANN}@lid`, deletedHere));
  acknowledge(deletionId);
  await deleted;
  assert.deepEqual(await askedMeanwhile, []);

  for (const id of [asked, unasked, deletedHere]) {
    assert.deepEqual(await answers(retry(STATUS, `${ANN}@lid`, id)), []);
  }
  assert.deepEqual(await answers(retry(STATUS, `${ANN}@lid`, kept)), alone(STATUS, `${ANN}@lid`));
});

test('whoever asks for what is being deleted waits, and gets it only if WhatsApp turns the deletion down', async t => {
  const { adapter, sock, answers, messages, acknowledge, sentBy } = await start(t);
  sock.onWhatsApp = async (...jids) => jids.map(jid => ({ jid, exists: true }));
  const contact = `${PEER}@s.whatsapp.net`;
  const say = chat => async () => (await adapter.sendTextMessage(chat, 'hello')).id;
  const post = async () => (await adapter.postTextStatus('my day', { recipients: [`${ANN}@lid`] })).statusId;
  for (const [chat, requester, send, remove] of [
    [GROUP, `${ANN}@lid`, say(GROUP), id => adapter.deleteMessage(GROUP, id, true)],
    [contact, undefined, say(contact), id => adapter.deleteMessage(contact, id, true)],
    [STATUS, `${ANN}@lid`, post, id => adapter.deleteStatus(id)],
  ]) {
    /** Sends the deletion of `id`; gives how it ends, and what answers it. */
    const deletion = async id => {
      const before = messages().length;
      const ended = remove(id).then(
        () => 'accepted',
        () => 'turned down',
      );
      await until(() => messages().length > before, 'the deletion to be sent');
      const [, deletionId] = /^<message[^>]* id='([^']*)'/.exec(messages().at(-1));
      await until(() => sock.messageRetryManager.getRecentMessage(chat, deletionId), 'the deletion to be kept');
      return { ended, answer: attrs => acknowledge(deletionId, attrs) };
    };
    /** Asks for `id`; gives what is sent for it, and whether the request waits still. */
    const ask = async id => {
      const given = answers(retry(chat, requester, id));
      const waits = () => Promise.race([given.then(() => false), pause(50, true)]);
      assert.equal(await waits(), true, `${chat}, while the deletion is out`);
      return { given, waits };
    };
    for (const error of ['401', '429', '503']) {
      const id = await send();
      const [first, second] = [await deletion(id), await deletion(id)];
      const { given, waits } = await ask(id);
      first.answer({ error });
      assert.equal(await first.ended, 'turned down');
      assert.equal(await waits(), true, `${chat}, while the second is out`);
      second.answer({ error });
      assert.equal(await second.ended, 'turned down');
      assert.deepEqual(await given, alone(chat, requester), `${chat}, after ${error}`);
    }
    const id = await send();
    const [first, second] = [await deletion(id), await deletion(id)];
    const { given } = await ask(id);
    second.answer();
    assert.equal(await second.ended, 'accepted');
    first.answer({ error: '429' });
    assert.equal(await first.ended, 'turned down');
    assert.deepEqual(await given, [], `${chat}, once one was accepted`);
    assert.deepEqual(await answers(retry(chat, requester, id)), [], `${chat}, later`);
    if (chat === STATUS) continue;

    for (const [error, sent] of [
      ['401', alone(chat, requester, '1')],
      [undefined, []],
    ]) {
      const edited = await send();
      const edit = await sentBy(() => adapter.editMessage(chat, edited, 'changed'));
      const { ended, answer } = await deletion(edited);
      const asked = await ask(edit);
      answer(error && { error });
      await ended;
      assert.deepEqual(await asked.given, sent, `${chat}, the edit after ${error}`);
    }
  }
});

test('a message deleted while the session of whoever asks is prepared does not follow its deletion', async t => {
  const { adapter, sock, answers, messages, acknowledge } = await start(t);
  sock.onWhatsApp = async (...jids) => jids.map(jid => ({ jid, exists: true }));
  const contact = `${PEER}@s.whatsapp.net`;
  for (const [chat, requester] of [
    [GROUP, `${ANN}@lid`],
    [contact, undefined],
  ]) {
    for (const [error, copies] of [
      [undefined, []],
      ['401', alone(chat, requester)],
    ]) {
      const { id } = await adapter.sendTextMessage(chat, 'hello');
      let prepared;
      const session = new Promise(resolve => (prepared = resolve));
      const asked = new Promise(resolve => {
        sock.signalRepository.getSessionInfo = () => {
          resolve();
          return session;
        };
      });
      const given = answers(retry(chat, requester, id, { keys: false }));
      await asked;
      const before = messages().length;
      const ended = adapter.deleteMessage(chat, id, true).catch(() => 'turned down');
      await until(() => messages().length > before, 'the deletion to go out');
      prepared();
      await pause(50);
      acknowledge(/^<message[^>]* id='([^']*)'/.exec(messages().at(-1))[1], error && { error });
      await ended;
      const [deletion, ...rest] = await given;
      assert.equal(deletion.edit, '7');
      assert.deepEqual(rest, copies, `${chat}, ${error ?? 'accepted'}`);
    }
  }
});

test('nothing waits for the answer to a deletion once its connection ended', async t => {
  const { adapter, sock, messages } = await start(t);
  const { id } = await adapter.sendTextMessage(GROUP, 'hello');
  const before = messages().length;
  const ended = adapter.deleteMessage(GROUP, id, true).then(
    () => 'accepted',
    error => error.getStatus(),
  );
  await until(() => messages().length > before, 'the deletion to go out');
  await sock.end(new Error('no answer to a ping'));

  assert.equal(await Promise.race([ended, pause(1_000, 'waits still')]), 503);
  // It may have been applied, so whoever asks on the next connection is given nothing, at once.
  assert.equal(await Promise.race([adapter.lifecycle.resendGuard.isWithdrawn(id), pause(1_000)]), true);
});

test('nobody but the account and a group admin takes a message of the account back', async t => {
  const revoked = [];
  const { adapter, answers, sentBy, inject, settled, messageStore } = await start(t, {
    participants: [{ id: `${ANN}@lid` }, { id: `${BOB}@lid`, admin: 'admin' }],
    callbacks: { onMessageRevoked: ({ id }) => revoked.push(id) },
  });
  const { statusId } = await adapter.postTextStatus('my day', { recipients: [`${ANN}@lid`] });
  const messageId = await sentBy(() => adapter.sendTextMessage(GROUP, 'hello'));
  messageStore.rows.clear(); // one the session keeps no copy of
  const chat = `${ANN}@lid`;
  for (const [n, [attrs, id]] of [
    [{ from: GROUP, participant: chat }, messageId],
    [{ from: STATUS, participant: chat }, statusId],
    [{ from: chat }, statusId],
  ].entries()) {
    // Whoever got a message knows its id, and chooses the ids of what they send.
    if (attrs.from === chat) inject(messageNode({ from: chat, id }, { conversation: 'mine' }));
    const target = { remoteJid: attrs.from, fromMe: false, id, ...(attrs.participant && { participant: chat }) };
    inject(messageNode({ ...attrs, id: `DELETION-${n}` }, { protocolMessage: { type: 0, key: target } }));
    await settled(() => revoked.length > n, `the deletion in ${attrs.from}`);
  }

  assert.deepEqual(await answers(retry(STATUS, chat, statusId)), alone(STATUS, chat));
  assert.deepEqual(await answers(retry(GROUP, chat, messageId)), alone(GROUP, chat));
});

test('a copy WhatsApp refuses for one device makes a failure of the message only if nobody can have it', async t => {
  const failed = [];
  const { adapter, sock, answers, acknowledge, inject, settled } = await start(t, {
    callbacks: { onMessageAck: (id, status) => status === 'failed' && failed.push(id) },
  });
  const say = async text => (await sock.sendMessage(GROUP, { text })).key.id;
  const post = async (...viewers) =>
    (await adapter.postTextStatus('my day', { recipients: viewers.map(viewer => `${viewer}@lid`) })).statusId;
  const askAgain = async (chat, id, device) =>
    assert.deepEqual(await answers(retry(chat, device, id)), alone(chat, device));
  // WhatsApp Web expects the answer to a copy to name the device in a group, and does not look for it in one for a status.
  const refuse = (chat, id, device) =>
    acknowledge(id, { from: chat, ...(chat === GROUP && { participant: device }), error: '479' });
  const refuseCopy = async (chat, id, device) => {
    await askAgain(chat, id, device);
    refuse(chat, id, device);
    sock.ev.flush();
  };
  const [toAnn, refusedAtOnce, forTwo, forOne, seen, onTwoDevices, seenAtOnce, ...refusedTogether] = [
    await say('hello'),
    await say('hi'),
    await post(ANN, BOB),
    await post(ANN),
    await post(ANN),
    await post(ANN),
    await post(ANN),
    await say('hey'),
    await post(ANN),
  ];

  await refuseCopy(GROUP, toAnn, `${ANN}:5@lid`); // her phone may have it
  await refuseCopy(STATUS, forTwo, `${ANN}@lid`);
  // Her phone read what it was sent, and then her computer asks too.
  await askAgain(STATUS, seen, `${ANN}@lid`);
  const receipts = [];
  sock.ev.on('message-receipt.update', updates => receipts.push(...updates));
  const read = id =>
    inject({ tag: 'receipt', attrs: { from: STATUS, participant: `${ANN}@lid`, id, type: 'read', t: '1700000000' } });
  read(seen);
  await settled(() => receipts.length, 'the receipt');
  await refuseCopy(STATUS, seen, `${ANN}:5@lid`);
  // Her phone asked and may get its copy, which her computer is refused.
  await askAgain(STATUS, onTwoDevices, `${ANN}@lid`);
  await refuseCopy(STATUS, onTwoDevices, `${ANN}:5@lid`);
  // Her computer read it, which the session is told together with the refusal of her phone's copy.
  await askAgain(STATUS, seenAtOnce, `${ANN}@lid`);
  const batches = [];
  sock.ev.process(events => void batches.push(Object.keys(events)));
  sock.ev.buffer();
  refuse(STATUS, seenAtOnce, `${ANN}@lid`);
  read(seenAtOnce);
  await until(() => receipts.length > 1, 'the refusal and the receipt'); // one batch, let go of by the library
  assert.ok(batches.some(names => names.includes('messages.update') && names.includes('message-receipt.update')));
  assert.deepEqual(failed, []);

  await refuseCopy(STATUS, onTwoDevices, `${ANN}@lid`);
  assert.deepEqual(failed.splice(0), [onTwoDevices]);
  // The library makes one update of the refusals of a message that come in one window.
  for (const [at, id] of refusedTogether.entries()) {
    const chat = [GROUP, STATUS][at];
    const devices = [`${ANN}@lid`, `${ANN}:5@lid`];
    for (const device of devices) await askAgain(chat, id, device);
    const updates = [];
    sock.ev.on('messages.update', told => updates.push(...told));
    sock.ev.buffer();
    for (const device of devices) refuse(chat, id, device);
    sock.ev.flush();
    assert.equal(updates.filter(({ key }) => key.id === id).length, 1);
    await settled(() => failed.length, 'the refusal of both copies');
    assert.deepEqual(failed.splice(0), [id]);
  }
  await refuseCopy(GROUP, toAnn, `${ANN}@lid`);
  await refuseCopy(STATUS, forOne, `${ANN}@lid`);
  acknowledge(refusedAtOnce, { from: GROUP, error: '479' });
  await settled(() => failed.length > 2, 'the refusal of a message nobody asked for again');
  assert.deepEqual(failed, [toAnn, forOne, refusedAtOnce]);
});

// The store keeps a message as JSON, which holds the names of such values. The encoder takes a name for 0.
test('what a stored message says with a value of a fixed set is said again when it is sent again', async t => {
  const { adapter, sock, answers, messages, sentBy, messageStore } = await start(t);
  sock.onWhatsApp = async (...jids) => jids.map(jid => ({ jid, exists: true }));
  const contact = `${PEER}@s.whatsapp.net`;
  const store = (id, message) =>
    messageStore.seed({
      key: { id, remoteJid: contact, fromMe: true },
      messageTimestamp: 1_700_000_000,
      message: lib.proto.Message.fromObject(message),
    });
  const last = () => carried(messages().at(-1));

  const messageAssociation = { associationType: 'MEDIA_ALBUM', parentMessageKey: { id: 'ALBUM' } };
  store('PHOTO', { imageMessage: { directPath: '/photo' }, messageContextInfo: { messageAssociation } });
  assert.deepEqual(await answers(retry(contact, undefined, 'PHOTO')), alone(contact));
  const { MEDIA_ALBUM } = lib.proto.MessageAssociation.AssociationType;
  assert.equal(last().messageContextInfo.messageAssociation.associationType, MEDIA_ALBUM);

  store('GIF', { videoMessage: { directPath: '/gif', gifPlayback: true, gifAttribution: 'TENOR' } });
  const { TENOR } = lib.proto.Message.VideoMessage.Attribution;
  await sentBy(() => adapter.forwardMessage(contact, contact, 'GIF'));
  assert.equal(last().videoMessage.gifAttribution, TENOR);
  await sentBy(() => adapter.replyToMessage(contact, 'GIF', 'nice'));
  assert.equal(last().extendedTextMessage.contextInfo.quotedMessage.videoMessage.gifAttribution, TENOR);
});

test('a message sent before a restart is given to the members of the group alone', async t => {
  const before = await start(t);
  const { key, message } = await before.sock.sendMessage(GROUP, { text: 'hello' });
  await before.messageStore.put('db-s1', { key, message });
  await before.stop();

  const failed = [];
  const { sock, answers, replaced, acknowledge } = await start(t, {
    from: before,
    roster: [`${ANN}@lid`],
    callbacks: { onMessageAck: (id, status) => failed.push([id, status]) },
  });
  assert.deepEqual(await answers(retry(GROUP, `${EVE}:7@lid`, key.id)), []);
  assert.deepEqual(replaced, []);
  // A refusal is one of the message once every member asked for it from their phone.
  for (const [device, told] of [
    [`${ANN}:5@lid`, []],
    [`${ANN}@lid`, [[key.id, 'failed']]],
  ]) {
    assert.deepEqual(await answers(retry(GROUP, device, key.id)), alone(GROUP, device));
    acknowledge(key.id, { from: GROUP, participant: device, error: '479' });
    sock.ev.flush();
    await pause(0);
    assert.deepEqual(failed, told, device);
  }
});
