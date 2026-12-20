/**
 * Make the Baileys event buffer keep every buffered event it currently drops or overwrites, in
 * lib/Utils/event-buffer.js.
 *
 * While the buffer is on (from a linked account's connect until the offline marker or 30 seconds,
 * and around every node the socket processes), append() folds what is emitted into one batch per
 * flush. Three of its merges lose data the adapter reports:
 *
 *  1. `groups.update` is stored only when the group has no update yet in the window. WhatsApp sends
 *     one notification per changed setting, so a rename and a new description saved together, or
 *     every change replayed after downtime, reach the listener as the first change only. A
 *     groupFetchAllParticipating() snapshot that lands first (every connect, every GET of the groups)
 *     also hides a real change after it, and the adapter skips the snapshot, so nothing is announced.
 *  2. `messaging-history.set` merges chats, contacts, messages and past participants, and drops
 *     `lidPnMappings`: a sync emitted while buffering reaches the listener without its lid to phone
 *     pairs, while the same sync emitted unbuffered keeps them.
 *  3. `messages.update` merges the updates of one message with Object.assign. A decrypted RSVP arrives
 *     as `{ eventResponses: [rsvp] }` keyed by its event, so of several answers to one event in the
 *     window only the last is delivered.
 *  4. A chat's mute, archive, pin or read mark from the app-state sync that follows a link is a
 *     conditional `chats.update`: it waits until a history chunk or an upsert of its window carries the
 *     chat, and is carried to the next window when none does. A sync without the full history never
 *     sends a chunk for an older chat, so that state never lands, and a reconnect does not repeat the
 *     sync: after a restart it is gone. Meanwhile a live update of the chat merges into the waiting one
 *     and waits with it, a second waiting update of the chat overwrites the first, and a waiting update
 *     overwrites a live one of its window.
 *  5. A history chunk merged with a held update of its chat overwrites the update's fields, so a mute,
 *     archive or pin made on the phone after the link that reaches the buffer before the chunk is lost.
 *
 * The patch keeps the updates of a group as an ordered list (flattened when the batch is emitted, so
 * the order within a group holds while groups keep the order they first appeared in), concatenates the
 * pairs into the consolidated history set, and concatenates the RSVPs of a message. Every other field
 * keeps the library's merge. The adapter already takes one change, one pair and one RSVP per entry.
 *
 * A first-sync update waits apart (`pendingChatUpdates`, a list per chat), so it overwrites nothing and
 * nothing merges into it; a chunk or upsert of its chat still settles it by its own condition, after the
 * window's live update of the chat. It is released once no chunk is due: when the recent history sync
 * completes or pauses, when the socket closes, ahead of a live update of its chat, or when the adapter
 * stops listening to the socket (`ev.releaseFirstSyncChatUpdates()`, which a stop or a handover calls
 * before it detaches, as it never sees the close). Released, it still carries `conditional`, which tells
 * the adapter it is the account's state when linked (kept, never announced, and holding no row for a
 * default). One whose condition is bound to a message range cannot be checked without its chat and is
 * dropped, which is all the library's waiting came to.
 *
 * A field of a held update that an app-state action set, dated by patch-baileys-sync-actions.js, wins
 * over its chunk's value; every other field keeps the library's merge.
 *
 * Exact and self-disabling, like the other patchers, in five parts with a marker each: the five sites
 * of the first three fixes, the six of the fourth, the one of the fifth, and two in-place upgrade parts
 * for buffers patched before post-swap flush ordering and pre-emit draining of releasedChatUpdates. A
 * part's sites are all or nothing, an unknown shape fails rather than shipping unpatched, and a part the
 * library carries itself is left alone (the first three: a groups.update case without the first-wins
 * guard, and a buffer that handles lidPnMappings and eventResponses; the fourth and its upgrades: a
 * buffer with no conditional chat updates at all; the fifth: a buffer that merges no held chat update
 * into a chunk). A library that carries only some of the first three fails, as an unknown shape. A
 * buffer patched before a later part existed gets the parts it lacks alone.
 *
 * **RETIRE THIS** once @whiskeysockets/baileys keeps these events itself. 7.1.1 still loses all five.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
const BUFFER_PATH = path.join('lib', 'Utils', 'event-buffer.js');

const MARKER = 'OpenWA: keep every buffered group update, history pair and RSVP';

const GROUPS_FIND = `        case 'groups.update':
            const groupUpdates = eventData;
            for (const update of groupUpdates) {
                const id = update.id;
                const groupUpdate = data.groupUpdates[id] || {};
                if (!data.groupUpdates[id]) {
                    data.groupUpdates[id] = Object.assign(groupUpdate, update);
                }
            }
            break;`;

const GROUPS_REPLACE = `        case 'groups.update':
            // ${MARKER}.
            // Every update of a group, in order: WhatsApp sends one per changed setting, and a snapshot
            // (groupFetchAllParticipating) must not hide a change that follows it in the window.
            const groupUpdates = eventData;
            for (const update of groupUpdates) {
                const id = update.id;
                (data.groupUpdates[id] = data.groupUpdates[id] || []).push(update);
            }
            break;`;

const GROUP_LIST_FIND = '    const groupUpdateList = Object.values(data.groupUpdates);';
const GROUP_LIST_REPLACE = '    const groupUpdateList = Object.values(data.groupUpdates).flat();';

const HISTORY_FIND = '            data.historySets.syncType = eventData.syncType;\n';
const HISTORY_REPLACE = `${HISTORY_FIND}            // The sync's lid to phone pairs, which the consolidated set used to leave out
            data.historySets.lidPnMappings = [...(data.historySets.lidPnMappings || []), ...(eventData.lidPnMappings || [])];
`;

const HISTORY_EMIT_FIND = '            pastParticipants: data.historySets.pastParticipants,\n';
const HISTORY_EMIT_REPLACE = `${HISTORY_EMIT_FIND}            lidPnMappings: data.historySets.lidPnMappings,
`;

const RSVP_FIND = `                    const msgUpdate = data.messageUpdates[keyStr] || { key, update: {} };
                    Object.assign(msgUpdate.update, update);`;

const RSVP_REPLACE = `                    const msgUpdate = data.messageUpdates[keyStr] || { key, update: {} };
                    // One RSVP per update: keep every one rather than the last
                    const eventResponses = [...(msgUpdate.update.eventResponses || []), ...(update.eventResponses || [])];
                    Object.assign(msgUpdate.update, update);
                    if (eventResponses.length) {
                        msgUpdate.update.eventResponses = eventResponses;
                    }`;

const SITES = [
  ['groups.update append', GROUPS_FIND, GROUPS_REPLACE],
  ['groups.update list', GROUP_LIST_FIND, GROUP_LIST_REPLACE],
  ['history set append', HISTORY_FIND, HISTORY_REPLACE],
  ['history set emit', HISTORY_EMIT_FIND, HISTORY_EMIT_REPLACE],
  ['messages.update merge', RSVP_FIND, RSVP_REPLACE],
];

const CHAT_MARKER = 'OpenWA: release the first-sync chat updates no chunk settles';

const RELEASE_FIND = 'function concatChats(a, b) {\n';
const RELEASE_REPLACE = `// ${CHAT_MARKER}.
// A first-sync update leaves still carrying \`conditional\`: the adapter keeps it as the account's state when linked,
// neither announced nor listing a chat. Released are those whose condition asks only that the chat exist (a mute, a
// pin, an archive the account keeps on new messages); one bound to a message range (a read mark, an archive a new
// message undoes) cannot be checked without the chat, and the library never applies it while the chat stays away.
function releaseWaitingChatUpdates(data, chatId) {
    const waiting = data.pendingChatUpdates?.[chatId];
    if (!waiting) {
        return;
    }
    const chats = { [chatId]: { lastMessageRecvTimestamp: Number.MAX_SAFE_INTEGER } };
    const released = waiting.filter(update => update.conditional({ historySets: { chats }, chatUpserts: {} }));
    data.releasedChatUpdates = [...(data.releasedChatUpdates || []), ...released];
    delete data.pendingChatUpdates[chatId];
}
${RELEASE_FIND}`;

const FLUSH_TAIL_PRISTINE = `        const consolidatedData = consolidateEvents(data);
        // M6 fix: swap \`data\` to the new (empty) buffer BEFORE invoking the
        // synchronous \`ev.emit\`. EventEmitter listeners run synchronously
        // inside \`emit\`; if a listener re-enters \`buffer() + emit(...)\`, the
        // re-entrant event must land in the NEW buffer instead of the
        // about-to-be-overwritten old one. Previously this swap happened
        // AFTER the emit, opening a silent lost-event window.
        data = newData;
`;

const FLUSH_FIND = `        const newData = makeBufferData();
        const chatUpdates = Object.values(data.chatUpdates);
        let conditionalChatUpdatesLeft = 0;
        for (const update of chatUpdates) {
            if (update.conditional) {
                conditionalChatUpdatesLeft += 1;
                newData.chatUpdates[update.id] = update;
                delete data.chatUpdates[update.id];
            }
        }
${FLUSH_TAIL_PRISTINE}`;

const FLUSH_ORDER_MARKER = 'OpenWA: emit released first-sync chat updates after buffer swap';

const LEGACY_FLUSH_TAIL = `        if (data.releasedChatUpdates?.length) {
            ev.emit('event', { 'chats.update': data.releasedChatUpdates });
        }
${FLUSH_TAIL_PRISTINE}`;

const FIXED_FLUSH_TAIL = `        const releasedChatUpdates = data.releasedChatUpdates;
${FLUSH_TAIL_PRISTINE}        // ${FLUSH_ORDER_MARKER}.
        if (releasedChatUpdates?.length) {
            ev.emit('event', { 'chats.update': releasedChatUpdates });
        }
`;

const FLUSH_REPLACE = `        const newData = makeBufferData();
        // First-sync updates still waiting on their chats go on to the next window until no chunk is due (see emit).
        // The released leave ahead of this window's events, so a later change of the chat wins over them.
        if (data.firstSyncSettled) {
            for (const chatId of Object.keys(data.pendingChatUpdates || {})) {
                releaseWaitingChatUpdates(data, chatId);
            }
        }
        newData.firstSyncSettled = data.firstSyncSettled;
        newData.pendingChatUpdates = data.pendingChatUpdates;
        const conditionalChatUpdatesLeft = Object.keys(data.pendingChatUpdates || {}).length;
${FIXED_FLUSH_TAIL}`;

const RELEASE_DRAIN_MARKER = 'OpenWA: drain released first-sync chat updates before emitting';

const LEGACY_EMIT_RELEASE = `                if (data.releasedChatUpdates?.length) {
                    ev.emit('event', { 'chats.update': data.releasedChatUpdates });
                    data.releasedChatUpdates = [];
                }
`;

const FIXED_EMIT_RELEASE = `                // ${RELEASE_DRAIN_MARKER}.
                if (data.releasedChatUpdates?.length) {
                    const released = data.releasedChatUpdates;
                    data.releasedChatUpdates = [];
                    ev.emit('event', { 'chats.update': released });
                }
`;

const EMIT_FIND = '            if (isBuffering && BUFFERABLE_EVENT_SET.has(event)) {\n';
const EMIT_REPLACE = `            // No chunk is due for a chat a first-sync update waits on once the recent history is in (3 is
            // proto.HistorySync.HistorySyncType.RECENT, complete or paused for want of chunks) or the socket closes.
            // Buffering, the updates leave with the next flush, which follows the last chunk; else they leave now, and on
            // a close always, as the socket destroys this buffer next. A live update emitted unbuffered sends its own first.
            const settles = (event === 'messaging-history.status' &&
                evData?.syncType === 3 &&
                (evData.status === 'complete' || evData.status === 'paused')) ||
                (event === 'connection.update' && evData?.connection === 'close');
            if (settles) {
                data.firstSyncSettled = true;
            }
            if ((settles || event === 'chats.update') && (!isBuffering || (settles && event === 'connection.update'))) {
                const chatIds = settles
                    ? Object.keys(data.pendingChatUpdates || {})
                    : evData.filter(update => !update.conditional).map(update => update.id);
                for (const chatId of chatIds) {
                    releaseWaitingChatUpdates(data, chatId);
                }
${FIXED_EMIT_RELEASE}            }
${EMIT_FIND}`;

const CHAT_UPDATE_FIND = `                    else {
                        // merge the update into the existing update
                        const chatUpdate = data.chatUpdates[chatId] || {};
                        data.chatUpdates[chatId] = concatChats(chatUpdate, update);
                    }
                }
                else if (conditionMatches === undefined) {
                    // condition yet to be fulfilled
                    data.chatUpdates[chatId] = update;
                }
`;
const CHAT_UPDATE_REPLACE = `                    else {
                        // merge the update into the existing update
                        const chatUpdate = data.chatUpdates[chatId] || {};
                        data.chatUpdates[chatId] = concatChats(chatUpdate, update);
                        // A live change of a chat whose first-sync state still waits: that state leaves first, so the
                        // change is told over it rather than over none
                        releaseWaitingChatUpdates(data, chatId);
                    }
                }
                else if (conditionMatches === undefined) {
                    // Waits apart: in chatUpdates it would overwrite a live update or an earlier first-sync one, and a
                    // live update of the chat would merge into it and wait with it
                    data.pendingChatUpdates = data.pendingChatUpdates || {};
                    (data.pendingChatUpdates[chatId] = data.pendingChatUpdates[chatId] || []).push(update);
                }
`;

const ABSORB_FIND = `            else if (conditionMatches === false) {
                logger.debug({ chatId }, 'chat update condition fail, removing');
                delete data.chatUpdates[chatId];
            }
        }
    }
`;
const ABSORB_REPLACE = `            else if (conditionMatches === false) {
                logger.debug({ chatId }, 'chat update condition fail, removing');
                delete data.chatUpdates[chatId];
            }
        }
        // Then each first-sync update waiting on this chat, by its own condition: what the chat and its live update
        // already hold stays
        const waiting = data.pendingChatUpdates?.[chatId];
        if (waiting) {
            const still = [];
            for (const pending of waiting) {
                const matches = pending.conditional(data);
                if (matches) {
                    delete pending.conditional;
                    Object.assign(existing, concatChats(pending, existing));
                }
                else if (matches === undefined) {
                    still.push(pending);
                }
            }
            if (still.length) {
                data.pendingChatUpdates[chatId] = still;
            }
            else {
                delete data.pendingChatUpdates[chatId];
            }
        }
    }
`;

const LEGACY_HANDOVER_RELEASE = `            if (data.releasedChatUpdates?.length) {
                ev.emit('event', { 'chats.update': data.releasedChatUpdates });
                data.releasedChatUpdates = [];
            }
`;

const FIXED_HANDOVER_RELEASE = `            if (data.releasedChatUpdates?.length) {
                const released = data.releasedChatUpdates;
                data.releasedChatUpdates = [];
                ev.emit('event', { 'chats.update': released });
            }
`;

const HANDOVER_FIND = '        on: (...args) => ev.on(...args),\n';
const HANDOVER_REPLACE = `        // For a listener about to stop listening (a stop, a handover) before the recent history settles the
        // first-sync updates still waiting on their chats: they leave now, as they would on a close
        releaseFirstSyncChatUpdates() {
            data.firstSyncSettled = true;
            for (const chatId of Object.keys(data.pendingChatUpdates || {})) {
                releaseWaitingChatUpdates(data, chatId);
            }
${FIXED_HANDOVER_RELEASE}        },
${HANDOVER_FIND}`;

const CHAT_SITES = [
  ['first-sync release', RELEASE_FIND, RELEASE_REPLACE],
  ['flush carry', FLUSH_FIND, FLUSH_REPLACE],
  ['emit settle', EMIT_FIND, EMIT_REPLACE],
  ['chats.update wait', CHAT_UPDATE_FIND, CHAT_UPDATE_REPLACE],
  ['chat absorb', ABSORB_FIND, ABSORB_REPLACE],
  ['handover release', HANDOVER_FIND, HANDOVER_REPLACE],
];

const DATED_MARKER = 'OpenWA: a dated change of a chat wins over its history chunk';

const DATED_ABSORB_FIND = '                Object.assign(existing, concatChats(update, existing));\n';
const DATED_ABSORB_REPLACE = `                // ${DATED_MARKER}.
                // A field an app-state action set (dated by scripts/patch-baileys-sync-actions.js) is newer than the
                // chunk's value for it; every other field keeps the library's merge, and so does an update with no dates.
                const dated = Object.fromEntries(Object.keys(update).filter(field => update[Symbol.for('openwa.sync-action.' + field)]).map(field => [field, update[field]]));
                Object.assign(existing, concatChats(update, existing), dated);
`;

const DATED_SITES = [['dated chat absorb', DATED_ABSORB_FIND, DATED_ABSORB_REPLACE]];

const FLUSH_ORDER_SITES = [['flush emit order', LEGACY_FLUSH_TAIL, FIXED_FLUSH_TAIL]];

const RELEASE_DRAIN_SITES = [
  ['emit release drain', LEGACY_EMIT_RELEASE, FIXED_EMIT_RELEASE],
  ['handover release drain', LEGACY_HANDOVER_RELEASE, FIXED_HANDOVER_RELEASE],
];

const GROUPS_CASE = /case 'groups\.update':((?:(?!break;)[\s\S])*)break;/;

/** A site that replaces its line, so a library that fixes it no longer has the line; an insertion keeps its line either way. */
const isRewrite = ([, find, replace]) => !replace.startsWith(find);

/** A library that keeps the first three itself: no first-wins guard on group updates, and a buffer that handles both lists. */
function carriesEventFix(source) {
  const groups = GROUPS_CASE.exec(source);
  return (
    !!groups &&
    !/if\s*\([^)]*groupUpdates/.test(groups[1]) &&
    /\blidPnMappings\b/.test(source) && /\beventResponses\b/.test(source)
  );
}

/** A library with no conditional chat updates, so nothing of the fourth to keep. */
function carriesChatFix(source) {
  return !/\bconditional\b/.test(source);
}

const PARTS = [
  {
    marker: MARKER,
    sites: SITES,
    carriesFix: source =>
      SITES.filter(isRewrite).every(([, find]) => !source.includes(find)) && carriesEventFix(source),
    upstream: 'the library already keeps every buffered group update, history pair and RSVP',
    note: 'the event buffer keeps every group update, the history sync lid to phone pairs and every RSVP',
  },
  {
    marker: CHAT_MARKER,
    sites: CHAT_SITES,
    carriesFix: carriesChatFix,
    upstream: 'the library has no first-sync chat updates waiting on their chats',
    note: 'the event buffer releases the first-sync chat updates no chunk settles',
  },
  {
    marker: DATED_MARKER,
    sites: DATED_SITES,
    carriesFix: source =>
      carriesChatFix(source) || (!/\babsorbingChatUpdate\b/.test(source) && !/concatChats\s*\(\s*update\b/.test(source)),
    upstream: 'the library merges no held chat update into a chunk of its chat',
    note: 'a dated change of a chat wins over the history chunk the event buffer merges it into',
  },
  {
    marker: FLUSH_ORDER_MARKER,
    sites: FLUSH_ORDER_SITES,
    carriesFix: source =>
      carriesChatFix(source) || (source.includes(FIXED_FLUSH_TAIL) && !source.includes(LEGACY_FLUSH_TAIL)),
    upstream: 'the library has no first-sync chat updates waiting on their chats',
    note: 'released first-sync chat updates emit after swapping the event buffer',
  },
  {
    marker: RELEASE_DRAIN_MARKER,
    sites: RELEASE_DRAIN_SITES,
    carriesFix: source =>
      carriesChatFix(source) ||
      (source.includes(FIXED_EMIT_RELEASE) &&
        source.includes(FIXED_HANDOVER_RELEASE) &&
        !source.includes(LEGACY_EMIT_RELEASE) &&
        !source.includes(LEGACY_HANDOVER_RELEASE)),
    upstream: 'the library has no first-sync chat updates waiting on their chats',
    note: 'released first-sync chat updates drain before emitting on settle and handover',
  },
];

/** Apply the transform, part by part. Returns {skipped, reason} or {note}, never a partial write. */
function applyEventBufferPatch(baileysDir = DEFAULT_BAILEYS) {
  const file = path.join(baileysDir, BUFFER_PATH);
  if (!fs.existsSync(file)) {
    throw new Error(`@whiskeysockets/baileys ${BUFFER_PATH} not found at ${file}`);
  }
  const source = fs.readFileSync(file, 'utf8');
  let patched = source;
  const notes = [];
  const reasons = [];
  for (const part of PARTS) {
    if (patched.includes(part.marker)) {
      reasons.push('already patched');
      continue;
    }
    if (part.carriesFix(patched)) {
      reasons.push(part.upstream);
      continue;
    }
    for (const [label, find] of part.sites) {
      const count = patched.split(find).length - 1;
      if (count !== 1) {
        throw new Error(
          `expected exactly 1 ${label} site in ${BUFFER_PATH}, found ${count}; ` +
            'the upstream shape changed, so check what the buffer now keeps before removing this patcher',
        );
      }
    }
    for (const [, find, replace] of part.sites) patched = patched.replace(find, () => replace);
    notes.push(part.note);
  }
  if (!notes.length) return { skipped: true, reason: [...new Set(reasons)].join('; ') };
  writeFileAtomic(file, patched);
  return { note: notes.join('; ') };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyEventBufferPatch();
    console.log(`patch-baileys-event-buffer: ${result.skipped ? `skipped, ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-event-buffer: skipped, ${error.message}`);
      return;
    }
    console.error(`patch-baileys-event-buffer: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

/**
 * The stand-down branches above as a predicate, for the startup guard (engine-patch-status.ts): each
 * part's marker, or a library that carries that part itself. Unreadable reads as applied, like the siblings.
 */
function isApplied(baileysDir = DEFAULT_BAILEYS) {
  try {
    const source = fs.readFileSync(path.join(baileysDir, BUFFER_PATH), 'utf8');
    return PARTS.every(part => source.includes(part.marker) || part.carriesFix(source));
  } catch {
    return true;
  }
}

module.exports = {
  applyEventBufferPatch,
  isApplied,
  SITES,
  CHAT_SITES,
  DATED_SITES,
  FLUSH_ORDER_SITES,
  RELEASE_DRAIN_SITES,
  GROUPS_FIND,
  GROUP_LIST_FIND,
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
};
