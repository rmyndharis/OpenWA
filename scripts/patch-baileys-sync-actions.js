/**
 * Report the chat actions of Baileys' app-state sync with their dates, in lib/Utils/chat-utils.js and
 * lib/Socket/chats.js.
 *
 * WhatsApp dates every app-state action, and keeps a deleted chat as a `deleteChat` action whose message
 * range names the newest message it removed. Baileys 7.1.1 passes on neither:
 *
 *  1. The sync that follows a link drops every deletion, so a chat deleted on the phone while the session
 *     was unlinked stays listed once it links again.
 *  2. Any other deletion reaches the listener as `chats.delete` with the chat id alone, so it can only be
 *     dated on arrival: a message sent after it but delivered in the same reconnect counts as deleted, and a
 *     deletion a snapshot replays hides its chat until the next message.
 *  3. A chat update an action brings carries no date. A collection first synced after the link's sync (its
 *     key arrived late, or the wait for it timed out) is processed as live changes, so every mute and archive
 *     the account already had comes out as a change made now.
 *
 * The patch emits `openwa.sync-action` for every action processSyncAction handles, with its index type, id,
 * time (epoch ms), a deletion's message range, whether it is the sync after a link (`initial`), and whether a
 * mute, archive, pin or read cleared what it concerns (`reset`: an unmute, a mute that names no end, an unarchive,
 * unpin or read, which is what a deletion leaves, so one dated after a deletion is no sign that its chat exists
 * again), and whether the action was taken back (`removed`: a contact deleted on the phone is a `contact` or
 * `lid_contact` taken back, and nothing follows from any other); stamps
 * each field of a `chats.update` the action brings with that time and the value the action set, as the property
 * `Symbol.for('openwa.sync-action.<field>')`, which a merge or a spread keeps and Object.keys does not list. One
 * per field, because the event buffer merges the updates of one chat: a field another update changed since still
 * carries the action's value, which no longer matches it. It also emits `openwa.sync-actions.done` when a
 * resync ends, however it ends, with whether it is the sync after a link (`initial`), so the deletions of that
 * sync are applied once every action of it is known, and not when another resync, which runs beside it (the
 * patch mutex is per collection), ends first. Neither event is buffered: they reach the listener before the
 * buffered events of the same sync.
 *
 * Exact and self-disabling like the other patchers: both sites are written together or not at all, and an
 * unknown shape fails rather than shipping unpatched. Retire once Baileys reports a deletion's range and
 * dates the chat updates of an action.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFilesAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');

const ACTION_FIND = '    const { syncAction: { value: action }, index: [type, id, msgId, fromMe] } = syncAction;\n';
const ACTION_REPLACE =
  ACTION_FIND +
  '    // OpenWA: report the action with its time, whether it cleared the mute, archive, pin or unread mark it sets, and,\n' +
  '    // for a deleted chat, the messages the deletion covered, and stamp each field of the chat updates it brings with\n' +
  '    // that time and the value it set. Every use of `ev` below is an emit.\n' +
  '    const openwaActionAt = toNumber(action?.timestamp);\n' +
  '    const openwaReset = action?.muteAction ? !(action.muteAction.muted && toNumber(action.muteAction.muteEndTimestamp)) : action?.archiveChatAction ? !action.archiveChatAction.archived : action?.markChatAsReadAction ? !!action.markChatAsReadAction.read : action?.pinAction ? !action.pinAction.pinned : undefined;\n' +
  "    ev.emit('openwa.sync-action', { type, id, at: openwaActionAt, messageRange: action?.deleteChatAction?.messageRange, initial: isInitialSync, reset: openwaReset, removed: syncAction.operation === proto.SyncdMutation.SyncdOperation.REMOVE });\n" +
  '    const openwaEv = ev;\n' +
  "    const openwaDated = update => Object.assign({ ...update }, ...Object.keys(update).filter(field => field !== 'id' && field !== 'conditional').map(field => ({ [Symbol.for('openwa.sync-action.' + field)]: { at: openwaActionAt, value: update[field] } })));\n" +
  "    ev = { emit: (event, data) => openwaEv.emit(event, event === 'chats.update' ? data.map(openwaDated) : data) };\n";

const RESYNC_FIND = `    const resyncAppState = ev.createBufferedFunction(async (collections, isInitialSync) => {
        const connection = appStateConnection;
        for (const name of new Set(collections)) {
            if (!isAppStateConnectionActive(connection))
                return;
            await appStatePatchMutex.mutex(name, () => syncAppStateCollection(name, isInitialSync, connection));
        }
    });
`;
const RESYNC_REPLACE = `    const resyncAppState = ev.createBufferedFunction(async (collections, isInitialSync) => {
        const connection = appStateConnection;
        try {
            for (const name of new Set(collections)) {
                if (!isAppStateConnectionActive(connection))
                    return;
                await appStatePatchMutex.mutex(name, () => syncAppStateCollection(name, isInitialSync, connection));
            }
        }
        finally {
            // OpenWA: every action of this resync has been reported.
            ev.emit('openwa.sync-actions.done', { initial: isInitialSync });
        }
    });
`;

const FILES = [
  ['lib/Utils/chat-utils.js', [[ACTION_FIND, ACTION_REPLACE]]],
  ['lib/Socket/chats.js', [[RESYNC_FIND, RESYNC_REPLACE]]],
];

/** Each site as `applied`, `pristine` or `unknown`, with the file's source. */
function classify(dir) {
  return FILES.map(([relative, edits]) => {
    const file = path.join(dir, relative);
    const source = fs.readFileSync(file, 'utf8');
    const states = edits.map(([find, replace]) => {
      const replaced = source.split(replace).length - 1;
      const pristine = source.split(replace).join('').split(find).length - 1;
      return replaced === 1 && pristine === 0 ? 'applied' : replaced === 0 && pristine === 1 ? 'pristine' : 'unknown';
    });
    return { file, source, edits, states };
  });
}

function isApplied(dir = DEFAULT_BAILEYS) {
  try {
    return classify(dir).every(item => item.states.every(state => state === 'applied'));
  } catch {
    return true;
  }
}

function applySyncActionsPatch(dir = DEFAULT_BAILEYS) {
  const items = classify(dir);
  const states = items.flatMap(item => item.states);
  if (states.every(state => state === 'applied')) {
    return { skipped: true, reason: 'installed Baileys already reports its sync actions' };
  }
  if (!states.every(state => state === 'pristine')) {
    // The files are replaced in FILES order, so a run cut short by a failed rename leaves the first ones
    // patched and the rest pristine. Only a reinstall restores that tree; any other mix is a shape this patch
    // does not know.
    const kind = item =>
      item.states.every(state => state === 'applied')
        ? 'applied'
        : item.states.every(state => state === 'pristine')
          ? 'pristine'
          : 'unknown';
    const patched = items.filter(item => kind(item) === 'applied').length;
    const cutShort = patched > 0 && items.every((item, i) => kind(item) === (i < patched ? 'applied' : 'pristine'));
    const reinstall =
      'Reinstall @whiskeysockets/baileys (`rm -rf node_modules/@whiskeysockets/baileys && npm ci`) and re-run.';
    const error = new Error(
      cutShort
        ? `Baileys app-state patch cut short: ${FILES.slice(0, patched)
            .map(([relative]) => relative)
            .join(', ')} is patched and the rest is not, which only an interrupted run leaves; no files written. ` +
            reinstall
        : `unsupported Baileys app-state shape (${items
            .map(item => `${path.relative(dir, item.file)}: ${item.states.join(', ')}`)
            .join('; ')}); no files written` +
            // An earlier text of this patch opens with the line the current one finds, so its site reads as pristine.
            (states.includes('applied')
              ? `. A tree an earlier build of this patch wrote reads this way too. ${reinstall}`
              : ''),
    );
    error.partial = states.includes('applied');
    throw error;
  }
  // Both files are staged before the first is replaced, so a failed write leaves the tree as it was.
  writeFilesAtomic(
    items.map(item => [
      item.file,
      item.edits.reduce((text, [find, replace]) => text.replace(find, () => replace), item.source),
    ]),
  );
  return { skipped: false, note: 'sync actions are reported with their dates' };
}

function run(dir = DEFAULT_BAILEYS, bestEffort = process.argv.includes('--best-effort')) {
  try {
    const result = applySyncActionsPatch(dir);
    console.log(`patch-baileys-sync-actions: ${result.skipped ? `skipped: ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort && !error.partial) {
      console.warn(`patch-baileys-sync-actions: skipped, ${error.message}`);
      return 0;
    }
    console.error(`patch-baileys-sync-actions: ${error.message}`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exitCode = run();

module.exports = {
  applySyncActionsPatch,
  isApplied,
  run,
  ACTION_FIND,
  ACTION_REPLACE,
  RESYNC_FIND,
  RESYNC_REPLACE,
};
