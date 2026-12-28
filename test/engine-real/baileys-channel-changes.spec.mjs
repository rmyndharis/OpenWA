/**
 * The edit and the deletion of a channel post, from the stanza through the library's REAL socket into the compiled
 * adapter. WhatsApp sends both under the id of the post itself, told apart by the stanza's `edit` attribute alone, and
 * marks what the account posted with `is_sender`; the library hands neither on without
 * scripts/patch-baileys-channel-changes.js.
 *
 * Runs over dist/ and needs the install-time patches applied (npm install runs them):
 * `npm run build && node --test test/engine-real/baileys-channel-changes.spec.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { lib, until } from './support/baileys-session.mjs';
import { messageNode, startSocketSession } from './support/baileys-socket.mjs';

const CHANNEL = '120363000000000000@newsletter';
const GROUP = '120363000000000000@g.us';
const POSTED = 1_766_000_000;
const EDITED = POSTED + 60;

const encoded = message => Buffer.from(lib.proto.Message.encode(lib.proto.Message.fromObject(message)).finish());
/** A stanza of the channel. Its content is not encrypted: a message, bytes as they are, or `null` for none. */
const stanza = (id, message, { tag = 'message', meta, ...attrs } = {}) => ({
  tag,
  attrs: { from: CHANNEL, id, type: 'text', server_id: '101', t: String(POSTED), ...attrs },
  content: [
    {
      tag: 'plaintext',
      attrs: {},
      ...(message ? { content: Buffer.isBuffer(message) ? message : encoded(message) } : {}),
    },
    ...(meta ? [{ tag: 'meta', attrs: meta }] : []),
  ],
});
const deletion = (id, attrs) => stanza(id, null, { edit: '8', t: String(EDITED), ...attrs });
/** What an edit says of its time, in milliseconds: the stanza itself can go out later. */
const editedAt = ms => ({ msg_edit_t: `${EDITED}${ms}`, original_msg_t: String(POSTED) });
const edit = (id, message, attrs) =>
  stanza(id, message, { edit: '3', t: String(EDITED + 1), meta: editedAt('123'), ...attrs });

/** A session whose events are kept in the order they were raised, as `[event, id, text]`. */
async function start(t) {
  const events = [];
  const changes = [];
  const session = await startSocketSession(t, undefined, {
    onMessage: message => events.push(['received', message.id, message.body]),
    onMessageCreate: message => events.push(['sent', message.id, message.body]),
    onMessageEdited: message => {
      events.push(['edited', message.messageId, message.body]);
      changes.push(message);
    },
    onMessageRevoked: (message, actor) => {
      events.push(['revoked', message.id, message.body]);
      changes.push({ ...message, actor });
    },
  });
  const stored = async id => (await session.messageStore.getMessage('db-s1', id))?.message;
  const textOf = async id => {
    const content = lib.normalizeMessageContent(await stored(id));
    return content?.conversation ?? content?.extendedTextMessage?.text ?? content?.imageMessage?.caption;
  };
  const has = (event, id) => events.some(seen => seen[0] === event && seen[1] === id);
  // Another post is deleted after everything else, by the same path, so its event says the changes before it are through.
  const other = stanza('OTHER', { conversation: 'another post' });
  const through = async () => {
    await session.settled(() => has('revoked', 'OTHER'), 'the deletion of the other post');
    return events.filter(([, id]) => id !== 'OTHER');
  };
  /** Hands the socket a post, and once it was reported what follows it. Returns the events of all but the other post. */
  const receive = async (first, ...rest) => {
    session.inject(other);
    session.inject(first);
    await session.settled(() => events.length === 2, 'both posts');
    for (const node of [...rest, deletion('OTHER')]) session.inject(node);
    return through();
  };
  /** Hands everything over as the server does on a reconnect: the event buffer holds it, and lets go of it once. */
  const receiveTogether = async (...nodes) => {
    session.sock.ev.buffer();
    const answered = () => session.written.filter(xml => xml.startsWith('<ack ')).length;
    for (const node of [other, ...nodes, deletion('OTHER'), stanza('LAST', { conversation: 'the last one' })]) {
      session.inject({ ...node, attrs: { ...node.attrs, offline: '0' } });
    }
    // The stanzas of a chat are worked on in turn: the answer to the last one says that those before it are done.
    await until(() => answered() === nodes.length + 3, 'the answers to all of them');
    return (await through()).filter(([, id]) => id !== 'LAST');
  };
  return { ...session, events, changes, stored, textOf, receive, receiveTogether };
}

const post = attrs => stanza('POST', { conversation: 'old text' }, attrs);
const RECEIVED = ['received', 'POST', 'old text'];

for (const [shape, message] of [
  ['no content', null],
  ['empty content', {}],
  ['content that is no message', Buffer.from('not a message')],
  ['no payload', undefined],
]) {
  test(`a deleted post is reported as deleted and its stored copy loses its text (${shape})`, async t => {
    const session = await start(t);
    const change = stanza('POST', message, { edit: '8', t: String(EDITED) });
    const seen = await session.receive(post(), message === undefined ? { ...change, content: undefined } : change);
    assert.deepEqual(seen, [RECEIVED, ['revoked', 'POST', '']]);
    const [{ chatId, revokedId, timestamp, actor }] = session.changes;
    assert.deepEqual([chatId, revokedId, timestamp, actor], [CHANNEL, 'POST', EDITED, { fromMe: false }]);
    await until(async () => (await session.stored('POST')) === null, 'the stored copy to lose its text');
    // Read as a message that did not decrypt, it is answered with the request to send it again.
    assert.deepEqual(
      session.written
        .filter(xml => /^<(ack|receipt) /.test(xml))
        .map(xml => xml.match(/^<(\w+) .*\bid='(\w+)'/).slice(1)),
      ['OTHER', 'POST', 'POST', 'OTHER'].map(id => ['ack', id]),
    );
  });
}

for (const [kind, before, after, attrs] of [
  ['text', { conversation: 'old text' }, { extendedTextMessage: { text: 'new text' } }],
  [
    'the caption of a photo',
    { imageMessage: { mimetype: 'image/jpeg', caption: 'old text' } },
    { imageMessage: { mimetype: 'image/jpeg', caption: 'new text' } },
    { type: 'media' },
  ],
]) {
  test(`an edited post is reported as edited and its stored copy takes the new text (${kind})`, async t => {
    const session = await start(t);
    const seen = await session.receive(stanza('POST', before, attrs), edit('POST', after, attrs));
    assert.deepEqual(seen, [RECEIVED, ['edited', 'POST', 'new text']]);
    const [{ chatId, timestamp, hasMedia }] = session.changes;
    assert.deepEqual([chatId, timestamp, hasMedia], [CHANNEL, EDITED, attrs?.type === 'media']);
    await until(async () => (await session.textOf('POST')) === 'new text', 'the stored copy to take the new text');
  });
}

test('every change of a post is reported, in order', async t => {
  const session = await start(t);
  const seen = await session.receive(
    post(),
    edit('POST', { conversation: 'new text' }),
    edit('POST', { conversation: 'newer text' }, { meta: editedAt('456') }),
    deletion('POST'),
  );
  assert.deepEqual(seen, [
    RECEIVED,
    ['edited', 'POST', 'new text'],
    ['edited', 'POST', 'newer text'],
    ['revoked', 'POST', ''],
  ]);
  await until(async () => (await session.stored('POST')) === null, 'the stored copy to lose its text');
});

test('a post is not lost to its own edit when both arrive in one window of the event buffer', async t => {
  const session = await start(t);
  const seen = await session.receiveTogether(post(), edit('POST', { conversation: 'new text' }));
  assert.deepEqual(seen, [RECEIVED, ['edited', 'POST', 'new text']]);
  await until(async () => (await session.textOf('POST')) === 'new text', 'the stored copy to hold the new text');
});

test('changes of one post in one window are each handed on, as the protocol messages of other chats', async t => {
  const session = await start(t);
  const handed = [];
  session.sock.ev.on('messages.upsert', ({ messages }) => handed.push(...messages));
  const seen = await session.receiveTogether(
    edit('POST', { conversation: 'new text' }),
    edit('POST', { conversation: 'newer text' }, { meta: editedAt('456') }),
    deletion('POST', { meta: editedAt('456') }),
  );
  assert.deepEqual(seen, [
    ['edited', 'POST', 'new text'],
    ['edited', 'POST', 'newer text'],
    ['revoked', 'POST', ''],
  ]);
  const key = { remoteJid: CHANNEL, fromMe: false, id: 'POST' };
  const text = body => ({ type: 'MESSAGE_EDIT', editedMessage: { conversation: body } });
  assert.deepEqual(
    handed
      .filter(({ message }) => message?.protocolMessage?.key.id === 'POST')
      .map(({ key: { id }, message }) => [id, lib.proto.Message.toObject(message, { enums: String, longs: Number })]),
    [
      [`POST-3-${EDITED}123`, { protocolMessage: { key, ...text('new text'), timestampMs: Number(`${EDITED}123`) } }],
      [`POST-3-${EDITED}456`, { protocolMessage: { key, ...text('newer text'), timestampMs: Number(`${EDITED}456`) } }],
      [`POST-8-${EDITED}456`, { protocolMessage: { key, type: 'REVOKE' } }],
    ],
  );
});

test('a change handed over twice in one window is reported once', async t => {
  const session = await start(t);
  const change = edit('POST', { conversation: 'new text' });
  assert.deepEqual(await session.receiveTogether(post(), change, change), [RECEIVED, ['edited', 'POST', 'new text']]);
});

test('a post deleted in the window it arrives in is reported as deleted, without its text', async t => {
  const session = await start(t);
  assert.deepEqual(await session.receiveTogether(post(), deletion('POST')), [['revoked', 'POST', '']]);
});

const reaction = attrs => ({
  tag: 'message',
  attrs: { from: CHANNEL, id: 'POST', type: 'reaction', server_id: '101', t: String(EDITED), ...attrs },
  content: [{ tag: 'reaction', attrs: {} }],
});
const answers = { questiontype: 'response', response_server_id: '7' };
for (const [name, node] of [
  ['a reaction taken back', reaction({ edit: '7' })],
  ['the answer to a question taken back', stanza('POST', null, { edit: '7', meta: answers })],
  // WhatsApp Web takes it for no deletion, and a deletion empties the stored message.
  ['the mark of a deletion on a stanza of media', deletion('POST', { type: 'media' })],
  ['an edit without content', stanza('POST', null, { edit: '3' })],
  ['an edit of content only subscribers get', stanza('POST', { messageContextInfo: {} }, { edit: '3' })],
]) {
  test(`a post is left alone by ${name}`, async t => {
    const session = await start(t);
    assert.deepEqual(await session.receive(post(), node), [RECEIVED]);
    assert.equal(await session.textOf('POST'), 'old text');
  });
}

test('a change that arrives as a protocol message already is taken as it is', async t => {
  const session = await start(t);
  const key = { remoteJid: CHANNEL, fromMe: false, id: 'POST' };
  const change = { protocolMessage: { type: 'MESSAGE_EDIT', key, editedMessage: { conversation: 'new text' } } };
  const seen = await session.receive(
    post(),
    edit('POST', change),
    edit('POST', { editedMessage: { message: change } }),
  );
  assert.deepEqual(seen, [RECEIVED, ['edited', 'POST', 'new text'], ['edited', 'POST', 'new text']]);
});

test('a channel status is deleted the same way', async t => {
  const session = await start(t);
  const seen = await session.receive(post({ tag: 'status' }), deletion('POST', { tag: 'status' }));
  assert.deepEqual(seen, [RECEIVED, ['revoked', 'POST', '']]);
});

test('a post the account made elsewhere is reported as sent, and so are its changes', async t => {
  const session = await start(t);
  const own = { is_sender: 'true' };
  const seen = await session.receive(post(own), edit('POST', { conversation: 'new text' }, own), deletion('POST', own));
  assert.deepEqual(seen, [
    ['sent', 'POST', 'old text'],
    ['edited', 'POST', 'new text'],
    ['revoked', 'POST', ''],
  ]);
  const [edited, { actor }] = session.changes;
  assert.deepEqual([edited.fromMe, edited.to, actor], [true, CHANNEL, { fromMe: true }]);
});

test('a post the account made elsewhere can be edited and deleted for everyone', async t => {
  const session = await start(t);
  await session.receive(post({ is_sender: 'true' }));
  session.events.length = 0;
  /** Makes a change that WhatsApp takes, and returns the stanza it went out in and what was announced. */
  const make = async change => {
    session.written.length = 0;
    const changing = change();
    const written = () => session.written.find(xml => xml.startsWith('<message '));
    await until(written, 'the stanza of the change');
    session.acknowledge('POST', { from: CHANNEL });
    await changing;
    await session.settled(() => session.events.length, 'the announcement of the change');
    const { to, id, edit } = Object.fromEntries(
      [...written().matchAll(/([\w-]+)='([^']*)'/g)].map(([, ...pair]) => pair),
    );
    return { to, id, edit, announced: session.events.splice(0) };
  };
  assert.deepEqual(await make(() => session.adapter.editMessage(CHANNEL, 'POST', 'new text')), {
    to: CHANNEL,
    id: 'POST',
    edit: '3',
    announced: [['edited', 'POST', 'new text']],
  });
  assert.deepEqual(await make(() => session.adapter.deleteMessage(CHANNEL, 'POST', true)), {
    to: CHANNEL,
    id: 'POST',
    edit: '8',
    announced: [['revoked', 'POST', '']],
  });
});

// WhatsApp Web publishes an edited post whole, with its file.
test('the edit of a photo post goes out as the whole post with its new caption', async t => {
  const session = await start(t);
  const photo = { mimetype: 'image/jpeg', directPath: '/m1/photo', fileSha256: Buffer.alloc(32, 7), width: 3 };
  await session.receive(
    stanza('POST', { imageMessage: { ...photo, caption: 'old text' } }, { is_sender: 'true', type: 'media' }),
  );
  session.written.length = 0;
  const editing = session.adapter.editMessage(CHANNEL, 'POST', 'new text');
  const written = () => session.written.find(xml => xml.startsWith('<message '));
  await until(written, 'the stanza of the edit');
  session.acknowledge('POST', { from: CHANNEL });
  await editing;
  assert.match(written(), /^<message (?=[^>]*\bid='POST')(?=[^>]*\btype='media')(?=[^>]*\bedit='3')/);
  const [, mediatype, content] = /<plaintext mediatype='(\w+)'>\s*([0-9a-f]+)\s*</.exec(written());
  const { imageMessage } = lib.proto.Message.decode(Buffer.from(content, 'hex'));
  const expected = lib.proto.Message.ImageMessage.fromObject({ ...photo, caption: 'new text', contextInfo: {} });
  assert.deepEqual([mediatype, imageMessage.toJSON()], ['image', expected.toJSON()]);
  await session.settled(() => session.changes.length > 1, 'the announcement of the edit');
  const { body, type, hasMedia } = session.changes.at(-1);
  assert.deepEqual([body, type, hasMedia], ['new text', 'image', true]);
});

test('a post somebody else made is deleted for everyone by an admin of the channel', async t => {
  const session = await start(t);
  await session.receive(post());
  session.written.length = 0;
  const deleted = session.adapter.deleteMessage(CHANNEL, 'POST', true);
  const asked = () => session.written.find(xml => xml.includes("xmlns='w:mex'"));
  await until(asked, 'the question for the role of the account');
  const node = { id: CHANNEL, thread_metadata: {}, viewer_metadata: { mute: 'OFF', role: 'ADMIN' } };
  const content = Buffer.from(JSON.stringify({ data: { xwa2_newsletter: node } }));
  const [, id] = /\bid='([^']+)'/.exec(asked());
  session.sock.ws.emit(`TAG:${id}`, {
    tag: 'iq',
    attrs: { id, type: 'result', from: 's.whatsapp.net' },
    content: [{ tag: 'result', attrs: {}, content }],
  });
  const stanza = () => session.written.find(xml => /^<message [^>]*\bedit='8'/.test(xml));
  await until(stanza, 'the deletion');
  session.acknowledge('POST', { from: CHANNEL });
  await deleted;
  assert.match(stanza(), new RegExp(`^<message (?=[^>]*\\bto='${CHANNEL}')[^>]*\\bid='POST'`));
  const announced = () => session.changes.find(({ revokedId }) => revokedId === 'POST');
  await session.settled(announced, 'the announcement of the deletion');
  assert.deepEqual(announced().actor, { fromMe: true });
  await until(async () => (await session.stored('POST')) === null, 'the stored copy to lose its text');
});

test('a post kept as received takes the changes the account makes', async t => {
  const session = await start(t);
  const own = { is_sender: 'true' };
  assert.deepEqual(await session.receive(post(), edit('POST', { conversation: 'new text' }, own)), [
    RECEIVED,
    ['edited', 'POST', 'new text'],
  ]);
  await until(async () => (await session.textOf('POST')) === 'new text', 'the stored copy to take the new text');
  session.inject(deletion('POST', own));
  await session.settled(() => session.changes.at(-1).type === 'revoked', 'the deletion');
  await until(async () => (await session.stored('POST')) === null, 'the stored copy to lose its text');
});

test('a post of the account takes the changes another admin makes', async t => {
  const session = await start(t);
  const seen = await session.receive(
    post({ is_sender: 'true' }),
    edit('POST', { conversation: 'new text' }),
    deletion('POST'),
  );
  assert.deepEqual(seen, [
    ['sent', 'POST', 'old text'],
    ['edited', 'POST', 'new text'],
    ['revoked', 'POST', ''],
  ]);
  const [edited, { actor }] = session.changes;
  assert.deepEqual([edited.fromMe, actor], [false, { fromMe: false }]);
  await until(async () => (await session.stored('POST')) === null, 'the stored copy to lose its text');
});

test('the edit of a post the session never had is reported as an edit, not as a post', async t => {
  const session = await start(t);
  const seen = await session.receive(post(), edit('MISSED', { conversation: 'new text' }));
  assert.deepEqual(seen, [RECEIVED, ['edited', 'MISSED', 'new text']]);
  assert.equal(await session.stored('MISSED'), undefined);
});

test('the marks of a channel stanza are not read in a group', async t => {
  const session = await start(t);
  const member = { from: GROUP, participant: '6281111111111@s.whatsapp.net', is_sender: 'true' };
  session.inject(messageNode({ ...member, id: 'FIRST', edit: '3' }, { conversation: 'a message' }));
  session.inject(messageNode({ ...member, id: 'SECOND', edit: '8' }, { conversation: 'another' }));
  await session.settled(() => session.events.length === 2, 'the messages');
  assert.deepEqual(session.events, [
    ['received', 'FIRST', 'a message'],
    ['received', 'SECOND', 'another'],
  ]);
});
