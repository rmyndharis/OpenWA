'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const {
  applyEventBufferPatch,
  isApplied,
  SITES,
  CHAT_SITES,
  ANSWER_SITES,
  EDIT_SITES,
  GROUPS_FIND,
  HISTORY_FIND,
  HISTORY_EMIT_FIND,
  RSVP_FIND,
  CHAT_UPDATE_FIND,
  MARKER,
  CHAT_MARKER,
  ANSWER_MARKER,
  EDIT_MARKER,
} = require('./patch-baileys-event-buffer');

/**
 * Same contract as the sibling patcher specs: fire only on the exact shape, refuse loudly on anything else, be safe to
 * run twice, stand down on a library that keeps the events itself. The last cases load the installed library's own
 * buffer, before and after the patch, and feed it the events it drops; what the adapter makes of them is exercised in
 * test/engine-real/baileys-event-buffer.spec.mjs.
 */

const BUFFER = path.join('lib', 'Utils', 'event-buffer.js');
const INSTALLED = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys', BUFFER);

const ALL_SITES = [...SITES, ...CHAT_SITES, ...ANSWER_SITES, ...EDIT_SITES];
// The real chats.update case reads each update's condition, as the fake does in one line.
const CONDITION_READ =
  '                const conditionMatches = update.conditional ? update.conditional(data) : true;\n';
const shape = () => `'use strict';\n${ALL_SITES.map(([, find]) => find).join('\n')}\n${CONDITION_READ}`;

function fakeBaileys(t, source = shape()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-event-buffer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib', 'Utils'), { recursive: true });
  fs.writeFileSync(path.join(dir, BUFFER), source);
  return { dir, file: path.join(dir, BUFFER) };
}

const count = (source, text) => source.split(text).length - 1;

test('patched: every site rewritten once and marked once', t => {
  const { dir, file } = fakeBaileys(t);
  assert.equal(isApplied(dir), false);
  assert.equal(applyEventBufferPatch(dir).skipped, undefined);
  const patched = fs.readFileSync(file, 'utf8');
  assert.equal(count(patched, MARKER), 1);
  assert.equal(count(patched, CHAT_MARKER), 1);
  assert.equal(count(patched, ANSWER_MARKER), 1);
  assert.equal(count(patched, EDIT_MARKER), 1);
  for (const [label, , replace] of ALL_SITES) {
    assert.equal(count(patched, replace), 1, label);
  }
  assert.equal(count(patched, 'if (!data.groupUpdates[id])'), 0);
  assert.equal(isApplied(dir), true);
});

test('idempotent: a second run stands down', t => {
  const { dir, file } = fakeBaileys(t);
  applyEventBufferPatch(dir);
  const once = fs.readFileSync(file, 'utf8');
  assert.deepEqual(applyEventBufferPatch(dir), { skipped: true, reason: 'already patched' });
  assert.equal(fs.readFileSync(file, 'utf8'), once);
});

for (const [label, find] of ALL_SITES) {
  test(`refuses an unknown shape instead of shipping unpatched: no ${label}`, t => {
    const source = shape().replace(find, '// reshaped');
    const { dir, file } = fakeBaileys(t, source);
    assert.throws(() => applyEventBufferPatch(dir), new RegExp(`expected exactly 1 ${label} site .* found 0`));
    assert.equal(fs.readFileSync(file, 'utf8'), source);
    assert.equal(isApplied(dir), false);
  });
}

test('refuses a site that appears twice, writing nothing', t => {
  const source = shape() + RSVP_FIND;
  const { dir, file } = fakeBaileys(t, source);
  assert.throws(() => applyEventBufferPatch(dir), /expected exactly 1 messages\.update merge site .* found 2/);
  assert.equal(fs.readFileSync(file, 'utf8'), source);
});

/** A buffer that keeps every one of them itself, written differently from this patch. */
const UPSTREAM = `        case 'groups.update':
            for (const update of eventData) {
                data.groupUpdates.push(update);
            }
            break;
    map['messaging-history.set'] = { lidPnMappings: data.historySets.lidPnMappings };
    msgUpdate.update.eventResponses = mergeEventResponses(msgUpdate.update, update);
    if (existing && !('eventResponses' in update)) Object.assign(existing, update);
    if (update.message?.editedMessage) data.messageEdits.push(update);
`;

test('stands down on a library that keeps every event itself, writing nothing and saying so', t => {
  const { dir, file } = fakeBaileys(t, UPSTREAM);
  assert.deepEqual(applyEventBufferPatch(dir), {
    skipped: true,
    reason:
      'the library already keeps every buffered group update, history pair and RSVP; ' +
      'the library has no first-sync chat updates waiting on their chats; ' +
      'the library already keeps an RSVP apart from its event; ' +
      'the library already keeps an edit apart from its message',
  });
  assert.equal(fs.readFileSync(file, 'utf8'), UPSTREAM);
  assert.equal(isApplied(dir), true);
});

test('stands down on a fixed library that keeps the two lines the history sites insert after', t => {
  // Those two sites add to a line the library has anyway, so a library that merges the pairs itself still has them.
  const upstream = UPSTREAM + HISTORY_FIND + HISTORY_EMIT_FIND;
  const { dir, file } = fakeBaileys(t, upstream);
  assert.equal(applyEventBufferPatch(dir).skipped, true);
  assert.equal(fs.readFileSync(file, 'utf8'), upstream);
  assert.equal(isApplied(dir), true);
});

test('a library that fixes only some of the three is refused as an unknown shape', t => {
  // The updates of a group are no list, though the two lists are handled.
  const source = UPSTREAM.replace('data.groupUpdates.push(update);', 'if (!data.groupUpdates[update.id]) {}');
  const { dir, file } = fakeBaileys(t, source);
  assert.throws(() => applyEventBufferPatch(dir), /expected exactly 1 groups\.update append site .* found 0/);
  assert.equal(fs.readFileSync(file, 'utf8'), source);
  assert.equal(isApplied(dir), false);
  // And the other way: groups fixed upstream, the pairs still dropped.
  const partial = fakeBaileys(t, shape().replace(GROUPS_FIND, "        case 'groups.update': break;"));
  assert.throws(() => applyEventBufferPatch(partial.dir), /expected exactly 1 groups\.update append site .* found 0/);
  assert.equal(isApplied(partial.dir), false);
});

test('a missing file is an error, and an unreadable tree reads as applied', t => {
  const { dir } = fakeBaileys(t);
  fs.rmSync(path.join(dir, BUFFER));
  assert.throws(() => applyEventBufferPatch(dir), /event-buffer\.js not found/);
  assert.equal(isApplied(dir), true);
});

test('a buffer patched before the later parts existed gets those alone', t => {
  let source = shape();
  for (const [, find, replace] of SITES) source = source.replace(find, () => replace);
  const { dir, file } = fakeBaileys(t, source);
  assert.equal(isApplied(dir), false);
  assert.deepEqual(applyEventBufferPatch(dir), {
    note:
      'the event buffer releases the first-sync chat updates no chunk settles; ' +
      'the event buffer keeps an RSVP apart from its event; ' +
      'the event buffer keeps an edit apart from its message and the furthest status of each',
  });
  const patched = fs.readFileSync(file, 'utf8');
  assert.equal(count(patched, MARKER), 1);
  assert.equal(count(patched, CHAT_MARKER), 1);
  for (const [site, , replace] of ALL_SITES) assert.equal(count(patched, replace), 1, site);
  assert.equal(isApplied(dir), true);
});

test('a library with no conditional chat updates gets the other parts alone', t => {
  const source = `'use strict';\n${[...SITES, ...ANSWER_SITES, ...EDIT_SITES].map(([, find]) => find).join('\n')}\n`;
  const { dir, file } = fakeBaileys(t, source);
  assert.deepEqual(applyEventBufferPatch(dir), {
    note:
      'the event buffer keeps every group update, the history sync lid to phone pairs and every RSVP; ' +
      'the event buffer keeps an RSVP apart from its event; ' +
      'the event buffer keeps an edit apart from its message and the furthest status of each',
  });
  assert.equal(count(fs.readFileSync(file, 'utf8'), CHAT_MARKER), 0);
  assert.equal(isApplied(dir), true);
});

test('a chat site that appears twice refuses the whole patch, writing nothing', t => {
  const source = shape() + CHAT_UPDATE_FIND;
  const { dir, file } = fakeBaileys(t, source);
  assert.throws(() => applyEventBufferPatch(dir), /expected exactly 1 live chats\.update site .* found 2/);
  assert.equal(fs.readFileSync(file, 'utf8'), source);
});

/** The installed buffer as the library ships it: postinstall may already have patched any part. */
function pristineInstalled() {
  let source = fs.readFileSync(INSTALLED, 'utf8');
  for (const [marker, sites] of [
    [MARKER, SITES],
    [CHAT_MARKER, CHAT_SITES],
    [ANSWER_MARKER, ANSWER_SITES],
    [EDIT_MARKER, EDIT_SITES],
  ]) {
    if (source.includes(marker)) {
      for (const [, find, replace] of sites) source = source.replace(replace, () => find);
    }
  }
  return source;
}

test('the find strings match the installed Baileys exactly once', { skip: !fs.existsSync(INSTALLED) }, () => {
  const source = pristineInstalled();
  for (const [label, find] of ALL_SITES) assert.equal(count(source, find), 1, label);
});

/**
 * Loads a copy of the installed buffer module from a temporary file, its relative imports pointed back at the library,
 * so the copy runs exactly as the library's own file does.
 */
async function loadBuffer(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-event-buffer-load-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'event-buffer.mjs');
  const utils = path.dirname(INSTALLED);
  fs.writeFileSync(
    file,
    source.replace(/from '(\.{1,2}\/[^']+)'/g, (_, rel) => `from '${pathToFileURL(path.resolve(utils, rel)).href}'`),
  );
  const { makeEventBuffer } = await import(pathToFileURL(file).href);
  const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
  return () => makeEventBuffer(quiet);
}

/** Runs one buffered window and returns what each listened event delivered. The buffer writes into what it is given. */
function window(makeBuffer, emits, { buffered = true } = {}) {
  const ev = makeBuffer();
  const seen = {};
  for (const name of ['groups.update', 'messaging-history.set', 'messages.update', 'messages.upsert']) {
    ev.on(name, value => (seen[name] = [...(seen[name] || []), value]));
  }
  if (buffered) ev.buffer();
  for (const [name, value] of structuredClone(emits)) ev.emit(name, value);
  if (buffered) ev.flush();
  ev.destroy();
  return seen;
}

const GROUP = '120363000000000001@g.us';
const OTHER = '120363000000000002@g.us';
const snapshot = { id: GROUP, subject: 'Old name', participants: [], creation: 1, subjectTime: 1, owner: 'o@lid' };
const history = lidPnMappings => ({ chats: [], contacts: [], messages: [], lidPnMappings, syncType: 0, progress: 50 });
const pair = n => ({ lid: `${n}@lid`, pn: `62${n}@s.whatsapp.net` });
const eventKey = { remoteJid: GROUP, id: 'EVENT1', fromMe: true };
const rsvp = id => [
  { key: eventKey, update: { eventResponses: [{ eventResponseMessageKey: { id }, response: { response: 1 } }] } },
];
// A message of a group as its sender sent it, and the updates Utils/process-message.js makes of an edit and a deletion:
// keyed by the message, whoever sent the change.
const changeKey = (id, participant, fromMe = false) => ({ remoteJid: GROUP, id, fromMe, participant });
const post = (id, options, key = changeKey(id, 'author@lid')) => ({
  messages: [{ key, message: 'as sent', messageTimestamp: 100 }],
  type: 'notify',
  ...options,
});
const editOf = (id, message = 'as edited', participant = 'author@lid', fromMe) => [
  {
    key: changeKey(id, participant, fromMe),
    update: { message: { editedMessage: { message } }, messageTimestamp: 160 },
  },
];
const deletionOf = (id, participant, fromMe) => [
  {
    key: changeKey(id, participant, fromMe),
    update: { message: null, messageStubType: 1, key: changeKey(`DELETION-OF-${id}`, participant, fromMe) },
  },
];

// An event or a poll of a group, with the secret its answers, votes and edits are sealed with.
const asked = (id, message, key) => ({ ...post(id), messages: [{ ...post(id, {}, key).messages[0], message }] });
const PARTY = { name: 'Party', description: 'as sent' };
const SECRET = { messageContextInfo: { messageSecret: 'secret' } };
const TIMER = { contextInfo: { expiration: 86400 } };
const LUNCH_IN_A_TIMED_CHAT = { ephemeralMessage: { message: { eventMessage: { name: 'Lunch' } } } };

// An own message as it comes from another device of the account, and a receipt of it as Socket/messages-recv.js emits it:
// 2 is the account's own phone, 3 a delivery, 4 a read, 0 a refusal by the server.
const own = (id, key) => ({
  messages: [{ key: { remoteJid: 'peer@lid', id, fromMe: true, ...key }, message: 'typed', status: 2 }],
  type: 'append',
});
const receipt = (id, status, key) => [{ key: { remoteJid: 'peer@lid', id, fromMe: true, ...key }, update: { status } }];
const LIST = { remoteJid: '1700000000@broadcast' };
const NO_AUTHOR = { author: undefined, authorPn: undefined, authorUsername: undefined };

const SCENARIOS = [
  {
    label: 'two changes of one group, and a change after a snapshot of it',
    emits: [
      ['groups.update', [{ id: GROUP, subject: 'New name' }]],
      ['groups.update', [{ id: OTHER, announce: true }]],
      ['groups.update', [{ id: GROUP, desc: 'New description' }]],
      ['groups.update', [snapshot]],
      ['groups.update', [{ id: GROUP, restrict: true }]],
    ],
    read: seen => seen['groups.update'].flat(),
    // One update, which carries the marks of the snapshot and none of its author.
    pristine: [
      { ...snapshot, desc: 'New description', restrict: true, ...NO_AUTHOR },
      { id: OTHER, announce: true },
    ],
    patched: [
      { id: GROUP, subject: 'New name' },
      { id: GROUP, desc: 'New description' },
      snapshot,
      { id: GROUP, restrict: true },
      { id: OTHER, announce: true },
    ],
  },
  {
    label: 'the lid to phone pairs of two history syncs',
    emits: [
      ['messaging-history.set', history([pair(1), pair(2)])],
      ['messaging-history.set', history([pair(3)])],
    ],
    read: seen => seen['messaging-history.set'].map(set => set.lidPnMappings),
    pristine: [undefined],
    patched: [[pair(1), pair(2), pair(3)]],
  },
  {
    label: 'three answers to one event',
    emits: [
      ['messages.update', rsvp('RSVP1')],
      ['messages.update', rsvp('RSVP2')],
      ['messages.update', [{ key: eventKey, update: { status: 3 } }]],
      ['messages.update', rsvp('RSVP3')],
    ],
    read: seen =>
      seen['messages.update']
        .flat()
        .map(({ update }) => [update.status, update.eventResponses.map(r => r.eventResponseMessageKey.id)]),
    pristine: [[3, ['RSVP3']]],
    patched: [[3, ['RSVP1', 'RSVP2', 'RSVP3']]],
  },
  {
    label: 'the answers around their event',
    emits: [
      ['messages.update', rsvp('RSVP1')],
      [
        'messages.upsert',
        { messages: [{ key: eventKey, message: { eventMessage: { name: 'Party' } } }], type: 'append' },
      ],
      ['messages.update', rsvp('RSVP2')],
    ],
    read: seen =>
      (seen['messages.update'] ?? [])
        .flat()
        .flatMap(({ update }) => update.eventResponses.map(r => r.eventResponseMessageKey.id)),
    pristine: [],
    patched: ['RSVP1', 'RSVP2'],
  },
  {
    label: 'the messages that are edited, or deleted by somebody else, in their window',
    emits: [
      ['messages.update', editOf('RESENT')],
      ['messages.upsert', post('RESENT', { requestId: 'REQUEST' })],
      ['messages.upsert', post('EDITED1')],
      ['messages.update', editOf('EDITED1')],
      ['messages.update', editOf('EDITED2')],
      ['messages.upsert', post('EDITED2')],
      ['messages.upsert', post('DELETED1')],
      ['messages.update', deletionOf('DELETED1', 'member@lid')],
      ['messages.update', deletionOf('DELETED2', 'member@lid')],
      ['messages.upsert', post('DELETED2')],
      ['messages.upsert', post('WITHDRAWN')],
      ['messages.update', deletionOf('WITHDRAWN', 'author@lid')],
      // Sent through the API, so its key names no participant, and deleted on the phone.
      ['messages.upsert', post('OWN', {}, changeKey('OWN', undefined, true))],
      ['messages.update', deletionOf('OWN', 'me@lid', true)],
    ],
    read: seen =>
      seen['messages.upsert']
        .flatMap(({ messages }) => messages)
        .map(({ key, message, messageTimestamp }) => [key.id, message, messageTimestamp]),
    pristine: [
      ['RESENT', { editedMessage: { message: 'as edited' } }, 160],
      ['EDITED1', { editedMessage: { message: 'as edited' } }, 160],
      ['EDITED2', { editedMessage: { message: 'as edited' } }, 160],
      ['DELETION-OF-DELETED1', null, 100],
      ['DELETION-OF-DELETED2', null, 100],
      ['DELETION-OF-WITHDRAWN', null, 100],
      ['DELETION-OF-OWN', null, 100],
    ],
    patched: [
      ['RESENT', 'as sent', 100],
      ['EDITED1', 'as sent', 100],
      ['EDITED2', 'as sent', 100],
      ['DELETED1', 'as sent', 100],
      ['DELETED2', 'as sent', 100],
      ['DELETION-OF-WITHDRAWN', null, 100],
      ['DELETION-OF-OWN', null, 100],
    ],
  },
  {
    label: 'an event and a poll, with what their author made of them in the window',
    emits: [
      ['messages.upsert', asked('EVENT', { eventMessage: { ...PARTY, ...TIMER }, ...SECRET })],
      ['messages.update', editOf('EVENT', { eventMessage: { name: 'Dinner' } })],
      ['messages.update', editOf('EVENT', { ephemeralMessage: { message: { eventMessage: { name: 'Lunch' } } } })],
      ['messages.upsert', asked('POLL', { ephemeralMessage: { message: { pollCreationMessage: PARTY, ...SECRET } } })],
      ['messages.update', editOf('POLL', { pollCreationMessageV3: { name: 'Dinner?' } })],
      // Sent through the API, so its key names no participant, and edited on the phone.
      ['messages.upsert', asked('OWN', { eventMessage: PARTY, ...SECRET }, changeKey('OWN', undefined, true))],
      ['messages.update', editOf('OWN', { eventMessage: { name: 'Dinner' } }, 'me@lid', true)],
      ['messages.upsert', asked('NOT THEIRS', { eventMessage: PARTY, ...SECRET })],
      ['messages.update', editOf('NOT THEIRS', { eventMessage: { name: 'Forged' } }, 'member@lid')],
      ['messages.upsert', asked('NO EVENT', { conversation: 'as sent', ...SECRET })],
      ['messages.update', editOf('NO EVENT', { eventMessage: { name: 'Dinner' } })],
      // An edit is sealed with the secret of its message, so the library reads none ahead of it: this one is a claim.
      ['messages.update', editOf('CLAIMED', { eventMessage: { name: 'Forged' } }, 'member@lid')],
      ['messages.upsert', asked('CLAIMED', { eventMessage: PARTY, ...SECRET })],
    ],
    read: seen =>
      seen['messages.upsert']
        .flatMap(({ messages }) => messages)
        .map(({ key, message, messageTimestamp }) => [key.id, JSON.parse(JSON.stringify(message)), messageTimestamp]),
    pristine: [
      ['EVENT', { editedMessage: { message: LUNCH_IN_A_TIMED_CHAT } }, 160],
      ['POLL', { editedMessage: { message: { pollCreationMessageV3: { name: 'Dinner?' } } } }, 160],
      ['OWN', { editedMessage: { message: { eventMessage: { name: 'Dinner' } } } }, 160],
      ['NOT THEIRS', { editedMessage: { message: { eventMessage: { name: 'Forged' } } } }, 160],
      ['NO EVENT', { editedMessage: { message: { eventMessage: { name: 'Dinner' } } } }, 160],
      ['CLAIMED', { editedMessage: { message: { eventMessage: { name: 'Forged' } } } }, 160],
    ],
    patched: [
      ['EVENT', { eventMessage: { name: 'Lunch', ...TIMER }, ...SECRET }, 100],
      ['POLL', { ephemeralMessage: { message: { pollCreationMessageV3: { name: 'Dinner?' }, ...SECRET } } }, 100],
      ['OWN', { eventMessage: { name: 'Dinner' }, ...SECRET }, 100],
      ['NOT THEIRS', { eventMessage: PARTY, ...SECRET }, 100],
      ['NO EVENT', { conversation: 'as sent', ...SECRET }, 100],
      ['CLAIMED', { eventMessage: PARTY, ...SECRET }, 100],
    ],
  },
  {
    label: 'the furthest status of an own message, and the receipt of each member of a broadcast list',
    emits: [
      ['messages.update', receipt('READ', 4)],
      ['messages.update', receipt('READ', 2)],
      ['messages.update', receipt('REFUSED', 2)],
      ['messages.update', receipt('REFUSED', 0)],
      ['messages.update', receipt('REFUSED FIRST', 0)],
      ['messages.update', receipt('REFUSED FIRST', 2)],
      // A second device of the recipient had it sent again, which the server refused.
      ['messages.update', receipt('REFUSED LATER', 3)],
      ['messages.update', receipt('REFUSED LATER', 0)],
      ['messages.update', receipt('ARRIVED AFTER ALL', 0)],
      ['messages.update', receipt('ARRIVED AFTER ALL', 3)],
      ['messages.update', receipt('TOLD FIRST', 3)],
      ['messages.update', receipt('TOLD FIRST', 2)],
      ['messages.upsert', own('TOLD FIRST')],
      ['messages.upsert', own('TOLD LAST')],
      ['messages.update', receipt('TOLD LAST', 3)],
      ['messages.update', receipt('TOLD LAST', 2)],
      ['messages.update', receipt('TO A LIST', 4, { ...LIST, participant: 'one@lid' })],
      ['messages.update', receipt('TO A LIST', 3, { ...LIST, participant: 'two@lid' })],
      ['messages.upsert', own('LIST TYPED', { ...LIST, participant: 'me@lid' })],
      ['messages.update', receipt('LIST TYPED', 4, { ...LIST, participant: 'me@lid' })],
      ['messages.update', receipt('LIST TYPED', 3, { ...LIST, participant: 'two@lid' })],
      ['messaging-history.set', { ...history([]), messages: own('SYNCED').messages }],
      ['messages.update', receipt('SYNCED', 4)],
      ['messages.update', receipt('SYNCED', 2)],
      // A received message read on the phone, whose status the buffer counts the unread messages by.
      ['messages.update', receipt('RECEIVED', 4, { fromMe: false })],
      ['messages.update', receipt('RECEIVED', 3, { fromMe: false })],
    ],
    read: seen => [
      ...[...seen['messaging-history.set'], ...seen['messages.upsert']]
        .flatMap(({ messages }) => messages)
        .map(({ key, status }) => [key.id, status]),
      ...seen['messages.update']
        .flat()
        .map(({ key, update }) => [key.id, update.status, key.participant].filter(v => v !== undefined)),
    ],
    pristine: [
      ['SYNCED', 2],
      ['TOLD FIRST', 2],
      ['TOLD LAST', 2],
      ['LIST TYPED', 3],
      ['READ', 2],
      ['REFUSED', 0],
      ['REFUSED FIRST', 2],
      ['REFUSED LATER', 0],
      ['ARRIVED AFTER ALL', 3],
      ['TO A LIST', 3, 'one@lid'],
      ['RECEIVED', 3],
    ],
    patched: [
      ['SYNCED', 4],
      ['TOLD FIRST', 3],
      ['TOLD LAST', 3],
      ['LIST TYPED', 2],
      ['READ', 4],
      ['REFUSED', 0],
      ['REFUSED FIRST', 0],
      ['REFUSED LATER', 3],
      ['ARRIVED AFTER ALL', 3],
      ['TO A LIST', 4, 'one@lid'],
      ['TO A LIST', 3, 'two@lid'],
      ['LIST TYPED', 4, 'me@lid'],
      ['LIST TYPED', 3, 'two@lid'],
      ['RECEIVED', 3],
    ],
  },
];

for (const scenario of SCENARIOS) {
  test(`the installed buffer keeps ${scenario.label} once patched`, { skip: !fs.existsSync(INSTALLED) }, async t => {
    const source = pristineInstalled();
    const { dir, file } = fakeBaileys(t, source);
    applyEventBufferPatch(dir);
    const before = await loadBuffer(t, source);
    const after = await loadBuffer(t, fs.readFileSync(file, 'utf8'));
    // The library as shipped loses them, so the case can see the loss it guards against.
    assert.deepEqual(scenario.read(window(before, scenario.emits)), scenario.pristine);
    assert.deepEqual(scenario.read(window(after, scenario.emits)), scenario.patched);
    // Unbuffered, every event goes through as it was emitted, patched or not.
    assert.deepEqual(
      window(after, scenario.emits, { buffered: false }),
      window(before, scenario.emits, { buffered: false }),
    );
  });
}

/**
 * First-sync chat updates through the installed buffer: each step is a buffered window, a buffer left open, or an
 * event emitted as it comes. Returns the chat updates and history chats delivered, in order, a released first-sync
 * update marked by the `conditional` it still carries.
 */
function chatRun(makeBuffer, steps) {
  const ev = makeBuffer();
  const delivered = [];
  const plain = ({ conditional, ...fields }) =>
    typeof conditional === 'function' ? { ...fields, firstSync: true } : fields;
  ev.on('chats.update', updates => delivered.push(['update', updates.map(plain)]));
  ev.on('messaging-history.set', set => delivered.push(['history', set.chats.map(plain)]));
  for (const step of steps) {
    if (step.window) {
      ev.buffer();
      for (const [name, value] of step.window) ev.emit(name, value);
      ev.flush();
    } else if (step.open) {
      ev.buffer();
    } else if (step.call) {
      ev[step.call]?.();
    } else {
      ev.emit(step.emit[0], step.emit[1]);
    }
  }
  ev.destroy();
  return delivered;
}

const CHAT = '6285555555555@s.whatsapp.net';
const PEER = '6286666666666@s.whatsapp.net';
// The library's conditions: a mute, pin or kept archive asks that the chat exist; a read mark is bound to its range.
const exists = id => data => (data.historySets.chats[id] || data.chatUpserts[id] ? true : undefined);
const ranged = id => data => {
  const chat = data.historySets.chats[id] || data.chatUpserts[id];
  if (chat) return 100 >= Number(chat.lastMessageRecvTimestamp || 0);
};
const chunk = chats => ({ chats, contacts: [], messages: [], syncType: 3, progress: 50 });
const recentDone = ['messaging-history.status', { syncType: 3, status: 'complete', explicit: true }];

const CHAT_SCENARIOS = [
  {
    label: 'a live change of a chat whose first-sync state waits',
    steps: () => [
      { window: [['chats.update', [{ id: CHAT, archived: true, conditional: exists(CHAT) }]]] },
      { window: [['chats.update', [{ id: CHAT, muteEndTime: -1 }]]] },
    ],
    pristine: [['update', [{ id: CHAT, muteEndTime: -1 }]]],
    patched: [
      ['update', [{ id: CHAT, archived: true, firstSync: true }]],
      ['update', [{ id: CHAT, muteEndTime: -1 }]],
    ],
  },
  {
    label: 'two first-sync updates of one chat, met by its chunk',
    steps: () => [
      {
        window: [
          ['chats.update', [{ id: CHAT, archived: true, conditional: exists(CHAT) }]],
          ['chats.update', [{ id: CHAT, muteEndTime: -1, conditional: exists(CHAT) }]],
        ],
      },
      { window: [['messaging-history.set', chunk([{ id: CHAT, conversationTimestamp: 1 }])]] },
    ],
    pristine: [['history', [{ id: CHAT, conversationTimestamp: 1, archived: true, muteEndTime: -1 }]]],
    patched: [['history', [{ id: CHAT, conversationTimestamp: 1, archived: true, muteEndTime: -1 }]]],
  },
  {
    label: 'a first-sync update after a live update of its window',
    steps: () => [
      {
        window: [
          ['chats.update', [{ id: CHAT, pinned: 5 }]],
          ['chats.update', [{ id: CHAT, archived: true, conditional: exists(CHAT) }]],
        ],
      },
    ],
    pristine: [['update', [{ id: CHAT, pinned: 5 }]]],
    patched: [['update', [{ id: CHAT, pinned: 5 }]]],
  },
  {
    label: 'the waiting state once the recent history is in, a read mark bound to its range waiting on',
    steps: () => [
      {
        window: [
          ['chats.update', [{ id: CHAT, archived: true, conditional: exists(CHAT) }]],
          ['chats.update', [{ id: PEER, unreadCount: -1, conditional: ranged(PEER) }]],
        ],
      },
      { emit: recentDone },
    ],
    pristine: [],
    patched: [['update', [{ id: CHAT, archived: true, firstSync: true }]]],
  },
  {
    label: 'the waiting state after the last chunk, when the recent history ends in a window',
    steps: () => [
      {
        window: [
          ['chats.update', [{ id: CHAT, archived: true, conditional: exists(CHAT) }]],
          ['chats.update', [{ id: PEER, muteEndTime: -1, conditional: exists(PEER) }]],
        ],
      },
      { window: [recentDone, ['messaging-history.set', chunk([{ id: PEER, conversationTimestamp: 1 }])]] },
    ],
    pristine: [['history', [{ id: PEER, conversationTimestamp: 1, muteEndTime: -1 }]]],
    patched: [
      ['update', [{ id: CHAT, archived: true, firstSync: true }]],
      ['history', [{ id: PEER, conversationTimestamp: 1, muteEndTime: -1 }]],
    ],
  },
  {
    label: 'the waiting state on a close, though the buffer is on',
    steps: () => [
      { window: [['chats.update', [{ id: CHAT, archived: true, conditional: exists(CHAT) }]]] },
      { open: true },
      { emit: ['connection.update', { connection: 'close' }] },
    ],
    pristine: [],
    patched: [['update', [{ id: CHAT, archived: true, firstSync: true }]]],
  },
  {
    label: 'the waiting state to a listener about to stop listening, though the buffer is on',
    steps: () => [
      { window: [['chats.update', [{ id: CHAT, muteEndTime: -1, conditional: exists(CHAT) }]]] },
      { open: true },
      { call: 'releaseFirstSyncChatUpdates' },
    ],
    pristine: [],
    patched: [['update', [{ id: CHAT, muteEndTime: -1, firstSync: true }]]],
  },
  {
    label: 'the waiting state ahead of a live change emitted unbuffered',
    steps: () => [
      { window: [['chats.update', [{ id: CHAT, archived: true, conditional: exists(CHAT) }]]] },
      { emit: ['chats.update', [{ id: CHAT, muteEndTime: -1 }]] },
    ],
    pristine: [['update', [{ id: CHAT, muteEndTime: -1 }]]],
    patched: [
      ['update', [{ id: CHAT, archived: true, firstSync: true }]],
      ['update', [{ id: CHAT, muteEndTime: -1 }]],
    ],
  },
  {
    label: 'a change held before its chunk over the chunk',
    steps: () => [
      {
        window: [
          ['chats.update', [{ id: CHAT, muteEndTime: -1 }]],
          ['messaging-history.set', chunk([{ id: CHAT, conversationTimestamp: 1, muteEndTime: null }])],
        ],
      },
    ],
    pristine: [['history', [{ id: CHAT, conversationTimestamp: 1, muteEndTime: -1 }]]],
    patched: [['history', [{ id: CHAT, conversationTimestamp: 1, muteEndTime: -1 }]]],
  },
  {
    label: 'a read mark its chat brings after the recent history is in',
    steps: () => [
      { window: [['chats.update', [{ id: CHAT, unreadCount: -1, conditional: ranged(CHAT) }]]] },
      { emit: recentDone },
      { window: [['messaging-history.set', chunk([{ id: CHAT, lastMessageRecvTimestamp: 50 }])]] },
    ],
    pristine: [['history', [{ id: CHAT, lastMessageRecvTimestamp: 50, unreadCount: -1 }]]],
    patched: [['history', [{ id: CHAT, lastMessageRecvTimestamp: 50, unreadCount: -1 }]]],
  },
  {
    label: 'a read mark its chunk shows stale, and one it does not',
    steps: () => [
      {
        window: [
          ['chats.update', [{ id: CHAT, unreadCount: -1, conditional: ranged(CHAT) }]],
          ['chats.update', [{ id: PEER, unreadCount: -1, conditional: ranged(PEER) }]],
        ],
      },
      {
        window: [
          [
            'messaging-history.set',
            chunk([
              { id: CHAT, lastMessageRecvTimestamp: 200 },
              { id: PEER, lastMessageRecvTimestamp: 50 },
            ]),
          ],
        ],
      },
    ],
    pristine: [
      [
        'history',
        [
          { id: CHAT, lastMessageRecvTimestamp: 200 },
          { id: PEER, lastMessageRecvTimestamp: 50, unreadCount: -1 },
        ],
      ],
    ],
    patched: [
      [
        'history',
        [
          { id: CHAT, lastMessageRecvTimestamp: 200 },
          { id: PEER, lastMessageRecvTimestamp: 50, unreadCount: -1 },
        ],
      ],
    ],
  },
];

for (const scenario of CHAT_SCENARIOS) {
  test(`the installed buffer delivers ${scenario.label} once patched`, { skip: !fs.existsSync(INSTALLED) }, async t => {
    const source = pristineInstalled();
    const { dir, file } = fakeBaileys(t, source);
    applyEventBufferPatch(dir);
    const before = await loadBuffer(t, source);
    const after = await loadBuffer(t, fs.readFileSync(file, 'utf8'));
    assert.deepEqual(chatRun(before, scenario.steps()), scenario.pristine);
    assert.deepEqual(chatRun(after, scenario.steps()), scenario.patched);
  });
}

test(
  'a listener re-entering buffer() + emit() during released first-sync chats.update flush does not lose its event',
  { skip: !fs.existsSync(INSTALLED) },
  async t => {
    const source = pristineInstalled();
    const { dir, file } = fakeBaileys(t, source);
    applyEventBufferPatch(dir);
    const makeBuffer = await loadBuffer(t, fs.readFileSync(file, 'utf8'));
    const ev = makeBuffer();
    const reentrantUpdates = [];
    let reentered = false;
    ev.on('chats.update', updates => {
      if (!reentered && updates.some(u => u.id === CHAT && u.conditional)) {
        reentered = true;
        ev.buffer();
        ev.emit('groups.update', [{ id: '120363000@g.us', subject: 'reentrant-after-swap' }]);
      }
    });
    ev.on('groups.update', updates => reentrantUpdates.push(...updates));

    ev.buffer();
    ev.emit('chats.update', [{ id: CHAT, muteEndTime: -1, conditional: exists(CHAT) }]);
    ev.emit('messaging-history.status', { syncType: 3, status: 'complete' });
    ev.flush();
    // Flush the re-entrant buffer opened inside the released chats.update listener.
    ev.flush();
    ev.destroy();

    assert.equal(reentered, true);
    assert.deepEqual(reentrantUpdates, [{ id: '120363000@g.us', subject: 'reentrant-after-swap' }]);
  },
);

test(
  'a listener re-entering unbuffered chats.update during released first-sync emit neither duplicates nor drops updates',
  { skip: !fs.existsSync(INSTALLED) },
  async t => {
    const source = pristineInstalled();
    const { dir, file } = fakeBaileys(t, source);
    applyEventBufferPatch(dir);
    const makeBuffer = await loadBuffer(t, fs.readFileSync(file, 'utf8'));
    const ev = makeBuffer();
    const delivered = [];
    let reentered = false;
    ev.on('chats.update', updates => {
      delivered.push(
        updates.map(({ conditional, ...fields }) =>
          typeof conditional === 'function' ? { ...fields, firstSync: true } : fields,
        ),
      );
      if (!reentered && updates.some(u => u.id === CHAT && typeof u.conditional === 'function')) {
        reentered = true;
        // Re-entrantly trigger release of PEER's waiting first-sync update while CHAT's release is still emitting.
        ev.emit('chats.update', [{ id: PEER, pinned: 7 }]);
      }
    });

    ev.buffer();
    ev.emit('chats.update', [{ id: CHAT, archived: true, conditional: exists(CHAT) }]);
    ev.emit('chats.update', [{ id: PEER, muteEndTime: -1, conditional: exists(PEER) }]);
    ev.flush();

    ev.emit('chats.update', [{ id: CHAT, muteEndTime: -1 }]);
    ev.destroy();

    assert.equal(reentered, true);
    assert.deepEqual(delivered, [
      [{ id: CHAT, archived: true, firstSync: true }],
      [{ id: PEER, muteEndTime: -1, firstSync: true }],
      [{ id: PEER, pinned: 7 }],
      [{ id: CHAT, muteEndTime: -1 }],
    ]);
  },
);

test(
  'a listener re-entering releaseFirstSyncChatUpdates during handover does not recurse or duplicate released updates',
  { skip: !fs.existsSync(INSTALLED) },
  async t => {
    const source = pristineInstalled();
    const { dir, file } = fakeBaileys(t, source);
    applyEventBufferPatch(dir);
    const makeBuffer = await loadBuffer(t, fs.readFileSync(file, 'utf8'));
    const ev = makeBuffer();
    const delivered = [];
    let calls = 0;
    ev.on('chats.update', updates => {
      delivered.push(
        updates.map(({ conditional, ...fields }) =>
          typeof conditional === 'function' ? { ...fields, firstSync: true } : fields,
        ),
      );
      if (calls === 0) {
        calls += 1;
        ev.releaseFirstSyncChatUpdates();
      }
    });

    ev.buffer();
    ev.emit('chats.update', [{ id: CHAT, muteEndTime: -1, conditional: exists(CHAT) }]);
    ev.flush();
    ev.buffer();
    ev.releaseFirstSyncChatUpdates();
    ev.destroy();

    assert.equal(calls, 1);
    assert.deepEqual(delivered, [[{ id: CHAT, muteEndTime: -1, firstSync: true }]]);
  },
);

test('a reformatted merge of group updates is refused rather than read as fixed', t => {
  const { dir } = fakeBaileys(t, shape().replace('existing = data.groupUpdates[', 'existing=data.groupUpdates['));
  assert.throws(() => applyEventBufferPatch(dir), /expected exactly 1/);
});

test('an RSVP kept apart only by the edit of another part is no fix of the library', t => {
  // Both sites of the third part reformatted: the merge the first part writes looks for eventResponses as well.
  const moved = ANSWER_SITES.reduce((text, [, find]) => text.replace(find, () => find.replace('if (', 'if(')), shape());
  const { dir, file } = fakeBaileys(t, moved);
  assert.throws(() => applyEventBufferPatch(dir), /expected exactly 1 messages\.upsert absorb site .* found 0/);
  assert.equal(fs.readFileSync(file, 'utf8'), moved);

  // Nor does the startup guard read it as applied where the other parts are.
  const others = [...SITES, ...CHAT_SITES, ...EDIT_SITES];
  fs.writeFileSync(
    file,
    others.reduce((text, [, find, replace]) => text.replace(find, () => replace), moved),
  );
  assert.equal(isApplied(dir), false);
});
