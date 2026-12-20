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
  DATED_SITES,
  FLUSH_ORDER_SITES,
  RELEASE_DRAIN_SITES,
  GROUPS_FIND,
  HISTORY_FIND,
  HISTORY_EMIT_FIND,
  RSVP_FIND,
  CHAT_UPDATE_FIND,
  LEGACY_FLUSH_TAIL,
  FIXED_FLUSH_TAIL,
  LEGACY_EMIT_RELEASE,
  FIXED_EMIT_RELEASE,
  LEGACY_HANDOVER_RELEASE,
  FIXED_HANDOVER_RELEASE,
  MARKER,
  CHAT_MARKER,
  DATED_MARKER,
  FLUSH_ORDER_MARKER,
  RELEASE_DRAIN_MARKER,
} = require('./patch-baileys-event-buffer');

/**
 * Same contract as the sibling patcher specs: fire only on the exact shape, refuse loudly on anything else, be safe to
 * run twice, stand down on a library that keeps the events itself. The last cases load the installed library's own
 * buffer, before and after the patch, and feed it the events it drops; what the adapter makes of them is exercised in
 * test/engine-real/baileys-event-buffer.spec.mjs.
 */

const BUFFER = path.join('lib', 'Utils', 'event-buffer.js');
const INSTALLED = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys', BUFFER);

const ALL_SITES = [...SITES, ...CHAT_SITES, ...DATED_SITES];
// The real chats.update case reads each update's condition, as the fake does in one line; the real absorb is a function.
const CONDITION_READ =
  '                const conditionMatches = update.conditional ? update.conditional(data) : true;\n';
const ABSORB_FUNCTION = '    function absorbingChatUpdate(existing) {\n';
const shape = () =>
  `'use strict';\n${ALL_SITES.map(([, find]) => find).join('\n')}\n${CONDITION_READ}${ABSORB_FUNCTION}`;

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
  assert.equal(count(patched, DATED_MARKER), 1);
  assert.equal(count(patched, FLUSH_ORDER_MARKER), 1);
  assert.equal(count(patched, RELEASE_DRAIN_MARKER), 1);
  assert.equal(count(patched, LEGACY_EMIT_RELEASE), 0);
  assert.equal(count(patched, LEGACY_HANDOVER_RELEASE), 0);
  assert.equal(count(patched, FIXED_EMIT_RELEASE), 1);
  assert.equal(count(patched, FIXED_HANDOVER_RELEASE), 1);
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

/** A buffer that keeps all three itself, written differently from this patch. */
const UPSTREAM = `        case 'groups.update':
            for (const update of eventData) {
                data.groupUpdates.push(update);
            }
            break;
    map['messaging-history.set'] = { lidPnMappings: data.historySets.lidPnMappings };
    msgUpdate.update.eventResponses = mergeEventResponses(msgUpdate.update, update);
`;

test('stands down on a library that keeps every event itself, writing nothing and saying so', t => {
  const { dir, file } = fakeBaileys(t, UPSTREAM);
  assert.deepEqual(applyEventBufferPatch(dir), {
    skipped: true,
    reason:
      'the library already keeps every buffered group update, history pair and RSVP; ' +
      'the library has no first-sync chat updates waiting on their chats; ' +
      'the library merges no held chat update into a chunk of its chat',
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
  // Still first-wins for groups, though the two lists are handled.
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

for (const [label, applied, note] of [
  [
    'the chat parts existed gets those parts alone',
    SITES,
    'the event buffer releases the first-sync chat updates no chunk settles; ' +
      'a dated change of a chat wins over the history chunk the event buffer merges it into',
  ],
  [
    'the dated part existed gets that part alone',
    [...SITES, ...CHAT_SITES],
    'a dated change of a chat wins over the history chunk the event buffer merges it into',
  ],
]) {
  test(`a buffer patched before ${label}`, t => {
    let source = shape();
    for (const [, find, replace] of applied) source = source.replace(find, () => replace);
    const { dir, file } = fakeBaileys(t, source);
    assert.equal(isApplied(dir), false);
    assert.deepEqual(applyEventBufferPatch(dir), { note });
    const patched = fs.readFileSync(file, 'utf8');
    assert.equal(count(patched, MARKER), 1);
    assert.equal(count(patched, CHAT_MARKER), 1);
    assert.equal(count(patched, DATED_MARKER), 1);
    for (const [site, , replace] of ALL_SITES) assert.equal(count(patched, replace), 1, site);
    assert.equal(isApplied(dir), true);
  });
}

test('a library with no conditional chat updates gets the first part alone', t => {
  const source = `'use strict';\n${SITES.map(([, find]) => find).join('\n')}\n`;
  const { dir, file } = fakeBaileys(t, source);
  assert.deepEqual(applyEventBufferPatch(dir), {
    note: 'the event buffer keeps every group update, the history sync lid to phone pairs and every RSVP',
  });
  assert.equal(count(fs.readFileSync(file, 'utf8'), CHAT_MARKER), 0);
  assert.equal(isApplied(dir), true);
});

test('a chat site that appears twice refuses the whole patch, writing nothing', t => {
  const source = shape() + CHAT_UPDATE_FIND;
  const { dir, file } = fakeBaileys(t, source);
  assert.throws(() => applyEventBufferPatch(dir), /expected exactly 1 chats\.update wait site .* found 2/);
  assert.equal(fs.readFileSync(file, 'utf8'), source);
});

/** The installed buffer as the library ships it: postinstall may already have patched any part. */
function pristineInstalled() {
  let source = fs.readFileSync(INSTALLED, 'utf8');
  if (source.includes(CHAT_MARKER) && source.includes(LEGACY_FLUSH_TAIL)) {
    source = source.replace(LEGACY_FLUSH_TAIL, () => FIXED_FLUSH_TAIL);
  }
  if (source.includes(CHAT_MARKER) && !source.includes(RELEASE_DRAIN_MARKER)) {
    for (const [, find, replace] of RELEASE_DRAIN_SITES) {
      source = source.replace(find, () => replace);
    }
  }
  for (const [marker, sites] of [
    [MARKER, SITES],
    [CHAT_MARKER, CHAT_SITES],
    [DATED_MARKER, DATED_SITES],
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

/** Runs one buffered window and returns what each listened event delivered. */
function window(makeBuffer, emits, { buffered = true } = {}) {
  const ev = makeBuffer();
  const seen = {};
  for (const name of ['groups.update', 'messaging-history.set', 'messages.update']) {
    ev.on(name, value => (seen[name] = [...(seen[name] || []), value]));
  }
  if (buffered) ev.buffer();
  for (const [name, value] of emits) ev.emit(name, value);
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
    pristine: [
      { id: GROUP, subject: 'New name' },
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
// A mute an app-state action set, dated as scripts/patch-baileys-sync-actions.js dates it.
const datedMute = () => ({ muteEndTime: -1, [Symbol.for('openwa.sync-action.muteEndTime')]: { at: 1, value: -1 } });
const recentDone = ['messaging-history.status', { syncType: 3, status: 'complete', explicit: true }];

const CHAT_SCENARIOS = [
  {
    label: 'a live change of a chat whose first-sync state waits',
    steps: () => [
      { window: [['chats.update', [{ id: CHAT, archived: true, conditional: exists(CHAT) }]]] },
      { window: [['chats.update', [{ id: CHAT, muteEndTime: -1 }]]] },
    ],
    pristine: [],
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
    pristine: [['history', [{ id: CHAT, conversationTimestamp: 1, muteEndTime: -1 }]]],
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
    pristine: [],
    patched: [['update', [{ id: CHAT, pinned: 5 }]]],
  },
  {
    label: 'the waiting state once the recent history is in, a read mark bound to its range dropped',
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
    label: 'a dated change held before its chunk over the chunk, and an undated one under it',
    steps: () => [
      {
        window: [
          ['chats.update', [{ id: CHAT, ...datedMute() }]],
          ['chats.update', [{ id: PEER, muteEndTime: -1 }]],
          [
            'messaging-history.set',
            chunk([
              { id: CHAT, conversationTimestamp: 1, muteEndTime: null },
              { id: PEER, conversationTimestamp: 1, muteEndTime: null },
            ]),
          ],
        ],
      },
    ],
    pristine: [
      [
        'history',
        [
          { id: CHAT, conversationTimestamp: 1, ...datedMute(), muteEndTime: null },
          { id: PEER, conversationTimestamp: 1, muteEndTime: null },
        ],
      ],
    ],
    patched: [
      [
        'history',
        [
          { id: CHAT, conversationTimestamp: 1, ...datedMute() },
          { id: PEER, conversationTimestamp: 1, muteEndTime: null },
        ],
      ],
    ],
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

test('upgrades a buffer patched with the legacy pre-swap flush emit order in place', t => {
  let source = shape();
  for (const [, find, replace] of ALL_SITES) source = source.replace(find, () => replace);
  source = source.replace(FIXED_FLUSH_TAIL, () => LEGACY_FLUSH_TAIL);
  const { dir, file } = fakeBaileys(t, source);
  assert.equal(isApplied(dir), false);
  assert.deepEqual(applyEventBufferPatch(dir), {
    note: 'released first-sync chat updates emit after swapping the event buffer',
  });
  const upgraded = fs.readFileSync(file, 'utf8');
  assert.equal(count(upgraded, FLUSH_ORDER_MARKER), 1);
  assert.equal(count(upgraded, LEGACY_FLUSH_TAIL), 0);
  assert.equal(isApplied(dir), true);
  assert.deepEqual(applyEventBufferPatch(dir), { skipped: true, reason: 'already patched' });
});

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

test('upgrades a buffer patched with the legacy post-emit releasedChatUpdates drain in place', t => {
  let source = shape();
  for (const [, find, replace] of ALL_SITES) source = source.replace(find, () => replace);
  source = source.replace(FIXED_EMIT_RELEASE, () => LEGACY_EMIT_RELEASE);
  source = source.replace(FIXED_HANDOVER_RELEASE, () => LEGACY_HANDOVER_RELEASE);
  const { dir, file } = fakeBaileys(t, source);
  assert.equal(isApplied(dir), false);
  assert.deepEqual(applyEventBufferPatch(dir), {
    note: 'released first-sync chat updates drain before emitting on settle and handover',
  });
  const upgraded = fs.readFileSync(file, 'utf8');
  assert.equal(count(upgraded, RELEASE_DRAIN_MARKER), 1);
  assert.equal(count(upgraded, LEGACY_EMIT_RELEASE), 0);
  assert.equal(count(upgraded, LEGACY_HANDOVER_RELEASE), 0);
  assert.equal(count(upgraded, FIXED_EMIT_RELEASE), 1);
  assert.equal(count(upgraded, FIXED_HANDOVER_RELEASE), 1);
  assert.equal(isApplied(dir), true);
  assert.deepEqual(applyEventBufferPatch(dir), { skipped: true, reason: 'already patched' });
});

test('upgrades a buffer carrying both legacy pre-swap flush and legacy post-emit drain in one pass', t => {
  let source = shape();
  for (const [, find, replace] of ALL_SITES) source = source.replace(find, () => replace);
  source = source.replace(FIXED_FLUSH_TAIL, () => LEGACY_FLUSH_TAIL);
  source = source.replace(FIXED_EMIT_RELEASE, () => LEGACY_EMIT_RELEASE);
  source = source.replace(FIXED_HANDOVER_RELEASE, () => LEGACY_HANDOVER_RELEASE);
  const { dir, file } = fakeBaileys(t, source);
  assert.equal(isApplied(dir), false);
  assert.deepEqual(applyEventBufferPatch(dir), {
    note:
      'released first-sync chat updates emit after swapping the event buffer; ' +
      'released first-sync chat updates drain before emitting on settle and handover',
  });
  const upgraded = fs.readFileSync(file, 'utf8');
  assert.equal(count(upgraded, FLUSH_ORDER_MARKER), 1);
  assert.equal(count(upgraded, RELEASE_DRAIN_MARKER), 1);
  assert.equal(isApplied(dir), true);
  assert.deepEqual(applyEventBufferPatch(dir), { skipped: true, reason: 'already patched' });
});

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

test('fails loudly when upstream reformats groupUpdates guard, absorbingChatUpdate, or flush/release tails instead of silently skipping', t => {
  // Reformatting `if (!data.groupUpdates[` without space must not satisfy carriesEventFix.
  const reformattedGroup = shape().replace('if (!data.groupUpdates[', 'if(!data.groupUpdates[');
  const { dir: d1 } = fakeBaileys(t, reformattedGroup);
  assert.throws(() => applyEventBufferPatch(d1), /expected exactly 1/);

  // Removing/renaming absorbingChatUpdate body while conditional updates still exist must not skip Part 3.
  const renamedAbsorb = shape()
    .replace(/absorbingChatUpdate/g, 'mergePendingChatUpdate')
    .replace(DATED_SITES[0][1], '                Object.assign(existing, concatChats(update, existing), {});\n');
  const { dir: d2 } = fakeBaileys(t, renamedAbsorb);
  assert.throws(() => applyEventBufferPatch(d2), /expected exactly 1/);

  // Removing FIXED_FLUSH_TAIL without LEGACY_FLUSH_TAIL must not silently stamp FLUSH_ORDER_MARKER upstream.
  let brokenFlush = shape();
  for (const [, find, replace] of ALL_SITES) brokenFlush = brokenFlush.replace(find, () => replace);
  brokenFlush = brokenFlush.replace(FLUSH_ORDER_MARKER, 'other-marker').replace(FIXED_FLUSH_TAIL, '// altered flush tail');
  const { dir: d3 } = fakeBaileys(t, brokenFlush);
  assert.throws(() => applyEventBufferPatch(d3), /expected exactly 1/);

  // Removing FIXED_EMIT_RELEASE without LEGACY_EMIT_RELEASE must not silently skip RELEASE_DRAIN_MARKER.
  let brokenDrain = shape();
  for (const [, find, replace] of ALL_SITES) brokenDrain = brokenDrain.replace(find, () => replace);
  brokenDrain = brokenDrain.replace(RELEASE_DRAIN_MARKER, 'other-marker').replace(FIXED_EMIT_RELEASE, '// altered emit release');
  const { dir: d4 } = fakeBaileys(t, brokenDrain);
  assert.throws(() => applyEventBufferPatch(d4), /expected exactly 1/);
});
