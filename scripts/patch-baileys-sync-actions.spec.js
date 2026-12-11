'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createRequire } = require('module');
const { pathToFileURL } = require('url');

const {
  applySyncActionsPatch,
  isApplied,
  ACTION_FIND,
  ACTION_REPLACE,
  RESYNC_FIND,
  RESYNC_REPLACE,
} = require('./patch-baileys-sync-actions.js');

const CHAT_UTILS = path.join('lib', 'Utils', 'chat-utils.js');
const CHATS = path.join('lib', 'Socket', 'chats.js');
const INSTALLED = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
const MUTE_ACTION = Symbol.for('openwa.sync-action.muteEndTime');

const PRISTINE = {
  [CHAT_UTILS]: `export const processSyncAction = (syncAction, ev) => {\n${ACTION_FIND}};\n`,
  [CHATS]: `const makeChatsSocket = () => {\n${RESYNC_FIND}};\n`,
};
const PATCHED = {
  [CHAT_UTILS]: PRISTINE[CHAT_UTILS].replace(ACTION_FIND, ACTION_REPLACE),
  [CHATS]: PRISTINE[CHATS].replace(RESYNC_FIND, RESYNC_REPLACE),
};

function makeDependency(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-sync-actions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [relative, source] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return root;
}

const read = (root, relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('writes both sites', t => {
  const root = makeDependency(t, PRISTINE);

  assert.deepEqual(applySyncActionsPatch(root), { skipped: false, note: 'sync actions are reported with their dates' });
  for (const relative of Object.keys(PATCHED)) assert.equal(read(root, relative), PATCHED[relative]);
});

test('is idempotent once both sites are present', t => {
  const root = makeDependency(t, PATCHED);

  assert.deepEqual(applySyncActionsPatch(root), {
    skipped: true,
    reason: 'installed Baileys already reports its sync actions',
  });
  for (const relative of Object.keys(PATCHED)) assert.equal(read(root, relative), PATCHED[relative]);
});

test('reports the patch as applied only once the transform has run', t => {
  const root = makeDependency(t, PRISTINE);

  assert.equal(isApplied(root), false);
  applySyncActionsPatch(root);
  assert.equal(isApplied(root), true);
});

test('rejects an unknown shape without writing any file', t => {
  const shapes = [
    { ...PRISTINE, [CHATS]: 'const makeChatsSocket = () => {};\n' },
    { ...PRISTINE, [CHAT_UTILS]: PRISTINE[CHAT_UTILS] + ACTION_FIND },
  ];
  for (const files of shapes) {
    const root = makeDependency(t, files);
    assert.throws(
      () => applySyncActionsPatch(root),
      error => /unsupported Baileys app-state shape/.test(error.message) && !error.partial,
    );
    for (const [relative, source] of Object.entries(files)) assert.equal(read(root, relative), source);
  }
});

test('a run cut short after chat-utils.js says to reinstall, and --best-effort does not skip it', t => {
  // The files are replaced chat-utils.js first, so a rename that fails on chats.js leaves exactly this tree,
  // and only a reinstall of Baileys brings back the pristine pair.
  const root = makeDependency(t, { ...PRISTINE, [CHAT_UTILS]: PATCHED[CHAT_UTILS] });

  assert.throws(
    () => applySyncActionsPatch(root),
    error =>
      error.partial === true &&
      /cut short[\s\S]*lib\/Utils\/chat-utils\.js[\s\S]*Reinstall @whiskeysockets\/baileys/.test(error.message) &&
      !/unsupported Baileys app-state shape/.test(error.message),
  );
  assert.equal(read(root, CHATS), PRISTINE[CHATS]);
});

test('the reverse mix is not a cut-short run: it stays an unsupported shape, and is still partial', t => {
  const root = makeDependency(t, { ...PRISTINE, [CHATS]: PATCHED[CHATS] });

  assert.throws(
    () => applySyncActionsPatch(root),
    error =>
      /unsupported Baileys app-state shape/.test(error.message) &&
      error.partial === true &&
      !/cut short/.test(error.message),
  );
  assert.equal(read(root, CHAT_UTILS), PRISTINE[CHAT_UTILS]);
});

test('a tree an earlier build of this patch wrote says to reinstall, also when --best-effort runs', t => {
  // The earlier text opens with the very line this patch finds, so its first site reads as pristine beside an applied second one.
  const earlier = PRISTINE[CHAT_UTILS].replace(ACTION_FIND, `${ACTION_FIND}    // an earlier OpenWA edit\n`);
  const root = makeDependency(t, { [CHAT_UTILS]: earlier, [CHATS]: PATCHED[CHATS] });

  assert.throws(
    () => applySyncActionsPatch(root),
    error =>
      error.partial === true &&
      /unsupported Baileys app-state shape/.test(error.message) &&
      /Reinstall @whiskeysockets\/baileys \(`rm -rf node_modules\/@whiskeysockets\/baileys && npm ci`\)/.test(
        error.message,
      ),
  );
  assert.equal(read(root, CHAT_UTILS), earlier);
});

test('an unknown shape with no patched site does not tell a reinstall, which would change nothing', t => {
  const root = makeDependency(t, { ...PRISTINE, [CHATS]: 'const makeChatsSocket = () => {};\n' });

  assert.throws(
    () => applySyncActionsPatch(root),
    error => /unsupported Baileys app-state shape/.test(error.message) && !/Reinstall/.test(error.message),
  );
});

test('a missing file is an error, and an unreadable tree reads as applied', t => {
  const root = makeDependency(t, { [CHAT_UTILS]: PRISTINE[CHAT_UTILS] });

  assert.throws(() => applySyncActionsPatch(root), /ENOENT/);
  assert.equal(isApplied(root), true);
});

test('a resync reports its end with whether it is the sync after a link, however it ends', async () => {
  // Resyncs run side by side (the patch mutex is per collection), so only the end of the sync after a link may settle
  // its deletions: another resync can end while it still waits on a later collection.
  const done = [];
  const ev = { createBufferedFunction: fn => fn, emit: (event, data) => done.push([event, data]) };
  const sync = async name => {
    if (name === 'broken') throw new Error('collection failed');
  };
  const resyncAppState = new Function(
    'ev',
    'appStateConnection',
    'isAppStateConnectionActive',
    'appStatePatchMutex',
    'syncAppStateCollection',
    `${RESYNC_REPLACE}return resyncAppState;`,
  )(ev, {}, () => true, { mutex: (name, run) => run() }, sync);

  await resyncAppState(['regular_high', 'regular_low'], true);
  await resyncAppState(['regular'], false);
  await assert.rejects(resyncAppState(['broken'], true), /collection failed/);

  assert.deepEqual(done, [
    ['openwa.sync-actions.done', { initial: true }],
    ['openwa.sync-actions.done', { initial: false }],
    ['openwa.sync-actions.done', { initial: true }],
  ]);
});

/** The installed module as the library ships it, whether or not this tree has been patched already. */
function pristineInstalled(relative, find, replace) {
  const source = fs.readFileSync(path.join(INSTALLED, relative), 'utf8');
  return source.includes(replace) ? source.replace(replace, find) : source;
}

/** Loads a copy of an installed module from a temporary file, its imports pointed back at the installed library. */
async function loadCopy(t, relative, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-sync-actions-load-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const installed = path.join(INSTALLED, relative);
  const resolve = createRequire(installed).resolve;
  const file = path.join(dir, path.basename(relative, '.js') + '.mjs');
  fs.writeFileSync(
    file,
    source.replace(/from '([^']+)'/g, (_, spec) => {
      const target = spec.startsWith('.') ? path.resolve(path.dirname(installed), spec) : resolve(spec);
      return `from '${pathToFileURL(target).href}'`;
    }),
  );
  return import(pathToFileURL(file).href);
}

const DELETED = '628111000000@s.whatsapp.net';
const MUTED = '628222000000@s.whatsapp.net';

test(
  'the installed processSyncAction reports actions with their dates once patched, and a deletion by id alone unpatched',
  { skip: !fs.existsSync(path.join(INSTALLED, CHAT_UTILS)) },
  async t => {
    const resolve = createRequire(path.join(INSTALLED, 'package.json')).resolve;
    const { proto } = await import(pathToFileURL(resolve('protococktail')).href);
    const action = (index, value) => ({
      syncAction: proto.SyncActionData.fromObject({ index: Buffer.from(JSON.stringify(index)), value, version: 6 }),
      index,
    });
    const deletion = action(['deleteChat', DELETED, '1'], {
      timestamp: 1765000000123,
      deleteChatAction: { messageRange: { lastMessageTimestamp: 1765000000 } },
    });
    const mute = action(['mute', MUTED], {
      timestamp: 1765000000456,
      muteAction: { muted: true, muteEndTimestamp: 1999999999000 },
    });
    const run = async source => {
      const { processSyncAction } = await loadCopy(t, CHAT_UTILS, source);
      const ev = new EventEmitter();
      const reported = [];
      const deleted = [];
      const updated = [];
      ev.on('openwa.sync-action', a => reported.push(a));
      ev.on('chats.delete', ids => deleted.push(...ids));
      ev.on('chats.update', updates => updated.push(...updates));
      const me = { id: '628999000000@s.whatsapp.net' };
      for (const mutation of [deletion, mute]) {
        processSyncAction(mutation, ev, me, undefined, undefined);
        processSyncAction(mutation, ev, me, { accountSettings: {} }, undefined);
      }
      return { reported, deleted, updated };
    };

    const pristine = pristineInstalled(CHAT_UTILS, ACTION_FIND, ACTION_REPLACE);
    const patched = await run(pristine.replace(ACTION_FIND, ACTION_REPLACE));
    assert.deepEqual(
      patched.reported.map(a => [a.type, a.id, a.at, Number(String(a.messageRange?.lastMessageTimestamp)), a.initial]),
      [
        ['deleteChat', DELETED, 1765000000123, 1765000000, false],
        ['deleteChat', DELETED, 1765000000123, 1765000000, true],
        ['mute', MUTED, 1765000000456, NaN, false],
        ['mute', MUTED, 1765000000456, NaN, true],
      ],
    );
    // The sync after a link still sends no chats.delete: the listener applies that deletion from the report.
    assert.deepEqual(patched.deleted, [DELETED]);
    // Each field of a chat update carries its action's time and the value it set, which Object.keys does not list,
    // live or the account's state; the id and the condition carry none.
    assert.deepEqual(
      patched.updated.map(u => [
        u.id,
        u[MUTE_ACTION],
        u[Symbol.for('openwa.sync-action.id')],
        u[Symbol.for('openwa.sync-action.conditional')],
        typeof u.conditional,
        Object.keys(u).length,
      ]),
      [
        [MUTED, { at: 1765000000456, value: 1999999999000 }, undefined, undefined, 'undefined', 3],
        [MUTED, { at: 1765000000456, value: 1999999999000 }, undefined, undefined, 'function', 3],
      ],
    );
    // The control: the library as shipped reports the live deletion by its id alone, and dates no update.
    const control = await run(pristine);
    assert.deepEqual(control.reported, []);
    assert.deepEqual(control.deleted, [DELETED]);
    assert.deepEqual(
      control.updated.map(u => [u.id, u[MUTE_ACTION], Object.keys(u).length]),
      [
        [MUTED, undefined, 3],
        [MUTED, undefined, 3],
      ],
    );
  },
);

test(
  'the installed processSyncAction reports whether a mute, archive, pin or read cleared what it concerns',
  { skip: !fs.existsSync(path.join(INSTALLED, CHAT_UTILS)) },
  async t => {
    const resolve = createRequire(path.join(INSTALLED, 'package.json')).resolve;
    const { proto } = await import(pathToFileURL(resolve('protococktail')).href);
    const timestamp = 1765000000789;
    const cases = [
      [['mute', MUTED], { muteAction: { muted: true, muteEndTimestamp: 1999999999000 } }, false],
      [['mute', MUTED], { muteAction: { muted: false } }, true],
      // A mute that names no end sets none, which the chat update reads as no mute: a clearing action too.
      [['mute', MUTED], { muteAction: { muted: true } }, true],
      [['mute', MUTED], { muteAction: { muted: true, muteEndTimestamp: 0 } }, true],
      [['mute', MUTED], { muteAction: { muted: true, muteEndTimestamp: -1 } }, false],
      [['archive', MUTED], { archiveChatAction: { archived: true } }, false],
      [['archive', MUTED], { archiveChatAction: { archived: false } }, true],
      [['pin_v1', MUTED], { pinAction: { pinned: true } }, false],
      [['pin_v1', MUTED], { pinAction: { pinned: false } }, true],
      [['markChatAsRead', MUTED], { markChatAsReadAction: { read: true } }, true],
      [['markChatAsRead', MUTED], { markChatAsReadAction: { read: false } }, false],
      [
        ['deleteChat', DELETED, '1'],
        { deleteChatAction: { messageRange: { lastMessageTimestamp: 1765000000 } } },
        undefined,
      ],
    ];
    const pristine = pristineInstalled(CHAT_UTILS, ACTION_FIND, ACTION_REPLACE);
    const { processSyncAction } = await loadCopy(t, CHAT_UTILS, pristine.replace(ACTION_FIND, ACTION_REPLACE));
    const ev = new EventEmitter();
    const reported = [];
    ev.on('openwa.sync-action', a => reported.push([a.type, a.reset]));
    for (const [index, value] of cases) {
      const syncAction = proto.SyncActionData.fromObject({
        index: Buffer.from(JSON.stringify(index)),
        value: { timestamp, ...value },
        version: 6,
      });
      processSyncAction(
        { syncAction, index },
        ev,
        { id: '628999000000@s.whatsapp.net' },
        { accountSettings: {} },
        undefined,
      );
    }

    assert.deepEqual(
      reported,
      cases.map(([index, , reset]) => [index[0], reset]),
    );
  },
);

test(
  'the installed chats.js carries the resync site exactly once, patched or pristine',
  { skip: !fs.existsSync(path.join(INSTALLED, CHATS)) },
  () => {
    const source = fs.readFileSync(path.join(INSTALLED, CHATS), 'utf8');
    assert.equal(source.split(RESYNC_REPLACE).length - 1 + (source.split(RESYNC_FIND).length - 1), 1);
  },
);
