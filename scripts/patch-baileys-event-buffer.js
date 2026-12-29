/**
 * Make the Baileys event buffer keep every buffered event it currently drops or overwrites, in
 * lib/Utils/event-buffer.js.
 *
 * While the buffer is on (from a linked account's connect until the offline marker or 30 seconds,
 * and around every node the socket processes), append() folds what is emitted into one batch per
 * flush. Some of its merges lose data the adapter reports:
 *
 *  1. `groups.update` merges the updates of one group into one. WhatsApp sends one notification per
 *     changed setting, so of a rename and a new description by two admins, or of every change replayed
 *     after downtime, the listener hears one change by the last of them. A change that follows a
 *     groupFetchAllParticipating() snapshot in the window (every connect, every GET of the groups) is
 *     merged into it, and the adapter skips the snapshot, so nothing is announced.
 *  2. `messaging-history.set` merges chats, contacts, messages and past participants, and drops
 *     `lidPnMappings`: a sync emitted while buffering reaches the listener without its lid to phone
 *     pairs, while the same sync emitted unbuffered keeps them.
 *  3. `messages.update` merges the updates of one message with Object.assign. A decrypted RSVP arrives
 *     as `{ eventResponses: [rsvp] }` keyed by its event, so of several answers to one event in the
 *     window only the last is delivered.
 *  4. A chat's mute, archive, pin or read mark from the app-state sync that follows a link is a
 *     conditional `chats.update`: it waits until a history chunk or an upsert carries the chat. A sync
 *     without the full history never sends a chunk for an older chat, so that state never lands, and a
 *     reconnect does not repeat the sync: after a restart it is gone.
 *  5. A `messages.update` of a message that is in the same window is folded into it, or into its upsert
 *     when that comes second. An RSVP is one, so an event and its answers arriving together, as after a
 *     disconnect, reach the listener as the event alone.
 *  6. An edit and a deletion are folded in the same way, though each also arrives as a message of its own.
 *     The edited message then reaches the listener with the new text as if it had been sent so, at the time
 *     of the edit, and without what an edit does not carry: the message's secret, with which every later
 *     encrypted edit, vote and RSVP is read, and the address and key of a media whose caption was edited.
 *     Nor does the buffer ask who sent the change, which is the listener's to judge.
 *  7. A receipt is folded into its message, or into the receipt before it, by Object.assign, so the last status
 *     wins. The account's own phone confirms every message as `sent`, which takes back the `delivered` or
 *     `read` of the recipient. Of a message to a broadcast list one member's receipt is left, under the name of
 *     another.
 *
 * The patch keeps the updates of a group as an ordered list (flattened when the batch is emitted, so
 * the order within a group holds while groups keep the order they first appeared in), concatenates the
 * pairs into the consolidated history set, and concatenates the RSVPs of a message. Every other field
 * keeps the library's merge. The adapter already takes one change, one pair and one RSVP per entry. An
 * update that carries RSVPs stays an update, which leaves after the messages of its window.
 *
 * An edit is folded into nothing: its own message, in the same flush, tells the adapter of it. So does a
 * deletion that is not from the message's own sender; one that is still takes the message with it, so that
 * content withdrawn before anybody heard of it is not announced. The exception is the edit of an event or a
 * poll, which arrives sealed and which the adapter does not read: its author's is still folded in, but into
 * the event or the poll alone, so that the message keeps its time and its secret. Of the statuses of a message
 * the furthest is kept, and the receipts of a broadcast list's members stay updates of their own. A refusal by
 * the server goes further than `sent` and less far than `delivered`, as in the stored message.
 *
 * A waiting first-sync update (the library's `pendingChatUpdates`, a list per chat) is still settled by a
 * chunk or upsert of its chat. It is released once no chunk is due: when the recent history sync
 * completes or pauses, when the socket closes, ahead of a live update of its chat, or when the adapter
 * stops listening to the socket (`ev.releaseFirstSyncChatUpdates()`, which a stop or a handover calls
 * before it detaches, as it never sees the close). Released, it still carries `conditional`, which tells
 * the adapter it is the account's state when linked (kept, never announced, and holding no row for a
 * default). One whose condition is bound to a message range cannot be checked without its chat, so it
 * goes on waiting for it, as the library has it.
 *
 * Exact and self-disabling, like the other patchers, in four parts with a marker each: the five sites of
 * the first three fixes, the six of the fourth, the two of the fifth and the five of the last two. A part's
 * sites are all or nothing, an unknown shape fails rather than shipping unpatched, and a part the library
 * carries itself is left alone (the first three: a groups.update case that keeps a list, and a
 * buffer that handles lidPnMappings and eventResponses; the fourth: a buffer with no conditional chat
 * updates at all; the fifth: a buffer that folds in no update without looking for eventResponses; the
 * last: one that looks for editedMessage). A library that carries only some of the first three fails, as
 * an unknown shape.
 *
 * **RETIRE THIS** once @whiskeysockets/baileys keeps these events itself. Read against 7.3.1, which keeps
 * every waiting update of a chat and lets it win over the chunk.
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
                const existing = data.groupUpdates[id];
                // later updates win (a buffered suspend then unsuspend ends unsuspended, \`desc: undefined\`
                // still clears a description); the actor always comes from the latest update, so an
                // earlier author is never attributed to a later change
                data.groupUpdates[id] = existing
                    ? { ...existing, author: undefined, authorPn: undefined, authorUsername: undefined, ...update }
                    : { ...update };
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

const HISTORY_FIND = '            data.historySets.empty = false;\n';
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
// message undoes) cannot be checked without the chat, so it goes on waiting for it.
function releaseWaitingChatUpdates(data, pendingChatUpdates, chatId) {
    const chats = { [chatId]: { lastMessageRecvTimestamp: Number.MAX_SAFE_INTEGER } };
    const due = update => update.conditional({ historySets: { chats }, chatUpserts: {} });
    const waiting = pendingChatUpdates.get(chatId) || [];
    data.releasedChatUpdates = [...(data.releasedChatUpdates || []), ...waiting.filter(due)];
    const still = waiting.filter(update => !due(update));
    if (still.length) {
        pendingChatUpdates.set(chatId, still);
    }
    else {
        pendingChatUpdates.delete(chatId);
    }
}
${RELEASE_FIND}`;

const FLUSH_FIND = `        const newData = makeBufferData();
        let conditionalChatUpdatesLeft = 0;
`;
const FLUSH_REPLACE = `        const newData = makeBufferData();
        // First-sync updates wait on their chats across windows until no chunk is due (see emit).
        if (data.firstSyncSettled) {
            for (const chatId of [...pendingChatUpdates.keys()]) {
                releaseWaitingChatUpdates(data, pendingChatUpdates, chatId);
            }
        }
        newData.firstSyncSettled = data.firstSyncSettled;
        const releasedChatUpdates = data.releasedChatUpdates;
        let conditionalChatUpdatesLeft = 0;
`;

const FLUSH_EMIT_FIND = `        if (Object.keys(consolidatedData).length) {
            ev.emit('event', consolidatedData);
        }
`;
const FLUSH_EMIT_REPLACE = `        // The released leave ahead of this window's events, so a later change of the chat wins over them, and after the
        // buffer swap, so an event a listener emits meanwhile lands in the new window.
        if (releasedChatUpdates?.length) {
            ev.emit('event', { 'chats.update': releasedChatUpdates });
        }
${FLUSH_EMIT_FIND}`;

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
                    ? [...pendingChatUpdates.keys()]
                    : evData.filter(update => !update.conditional).map(update => update.id);
                for (const chatId of chatIds) {
                    releaseWaitingChatUpdates(data, pendingChatUpdates, chatId);
                }
                // Emptied before it is emitted: a listener may emit again
                const released = data.releasedChatUpdates;
                data.releasedChatUpdates = undefined;
                if (released?.length) {
                    ev.emit('event', { 'chats.update': released });
                }
            }
${EMIT_FIND}`;

const CHAT_UPDATE_FIND = '                    supersedePendingChatUpdates(chatId, update);\n';
const CHAT_UPDATE_REPLACE = `                    // A live change of a chat whose first-sync state still waits: that state leaves first and as it was, so
                    // the change is told over it rather than over none
                    releaseWaitingChatUpdates(data, pendingChatUpdates, chatId);
${CHAT_UPDATE_FIND}`;

const HANDOVER_FIND = '        on: (...args) => ev.on(...args),\n';
const HANDOVER_REPLACE = `        // For a listener about to stop listening (a stop, a handover) before the recent history settles the
        // first-sync updates still waiting on their chats: they leave now, as they would on a close
        releaseFirstSyncChatUpdates() {
            data.firstSyncSettled = true;
            for (const chatId of [...pendingChatUpdates.keys()]) {
                releaseWaitingChatUpdates(data, pendingChatUpdates, chatId);
            }
            const released = data.releasedChatUpdates;
            data.releasedChatUpdates = undefined;
            if (released?.length) {
                ev.emit('event', { 'chats.update': released });
            }
        },
${HANDOVER_FIND}`;

const CHAT_SITES = [
  ['first-sync release', RELEASE_FIND, RELEASE_REPLACE],
  ['flush settle', FLUSH_FIND, FLUSH_REPLACE],
  ['flush emit', FLUSH_EMIT_FIND, FLUSH_EMIT_REPLACE],
  ['emit settle', EMIT_FIND, EMIT_REPLACE],
  ['live chats.update', CHAT_UPDATE_FIND, CHAT_UPDATE_REPLACE],
  ['handover release', HANDOVER_FIND, HANDOVER_REPLACE],
];

const ANSWER_MARKER = 'OpenWA: an RSVP is not folded into its event';

const ANSWER_UPSERT_FIND = '                if (data.messageUpdates[key]) {\n';
const ANSWER_UPSERT_REPLACE = `                // ${ANSWER_MARKER}.
                if (data.messageUpdates[key] && !data.messageUpdates[key].update.eventResponses) {
`;
const ANSWER_UPDATE_FIND = `                const existing = data.historySets.messages[keyStr] || data.messageUpserts[keyStr]?.message;
                if (existing) {
`;
const ANSWER_UPDATE_REPLACE = `                const existing = data.historySets.messages[keyStr] || data.messageUpserts[keyStr]?.message;
                if (existing && !update.eventResponses) {
`;

const ANSWER_SITES = [
  ['messages.upsert absorb', ANSWER_UPSERT_FIND, ANSWER_UPSERT_REPLACE],
  ['messages.update absorb', ANSWER_UPDATE_FIND, ANSWER_UPDATE_REPLACE],
];

const EDIT_MARKER = 'OpenWA: an edit is not folded into its message';

const FOLDABLE_FIND = 'function consolidateEvents(data) {\n';
const FOLDABLE_REPLACE = `// ${EDIT_MARKER}, nor a deletion into the message of somebody else.
// What is left out here also arrives as a message of its own, which the adapter judges and applies. It reads no edit of
// an event or a poll, so where the sender of the edit is known (\`by\`) the author's goes into the message.
function foldable(message, update, by) {
    const { message: content, messageTimestamp, messageStubType, key, ...rest } = update;
    const isAuthor = sender => sender.fromMe || (sender.participant || '') === (message.key.participant || '');
    if (content?.editedMessage) {
        const edited = by && isAuthor(by) && withEditedEvent(message.message, content.editedMessage.message);
        return edited ? { ...rest, message: edited } : rest;
    }
    return content === null && key && !isAuthor(key) ? rest : update;
}
// The event or the poll alone is replaced: beside it stands the secret of its answers and votes, around it a disappearing
// chat's envelope, and in it that chat's timer.
function withEditedEvent(message, edit) {
    const open = content => content?.ephemeralMessage?.message ?? content ?? {};
    const find = content => Object.entries(open(content)).find(([name, value]) => value && /^(event|pollCreation)Message/.test(name));
    const [was, now] = [find(message), find(edit)];
    if (!was || !now) {
        return undefined;
    }
    const { [was[0]]: { contextInfo }, ...beside } = open(message);
    const content = { ...beside, [now[0]]: { contextInfo, ...now[1] } };
    return message.ephemeralMessage ? { ...message, ephemeralMessage: { ...message.ephemeralMessage, message: content } } : content;
}
${FOLDABLE_FIND}`;

const EDIT_UPSERT_FIND = `                    Object.assign(message, data.messageUpdates[key].update);
                    Object.assign(absorbedChanges(key).update, data.messageUpdates[key].update);
`;
const EDIT_UPSERT_REPLACE = `                    const folded = foldable(message, data.messageUpdates[key].update);
                    Object.assign(message, folded);
                    Object.assign(absorbedChanges(key).update, folded);
`;
const EDIT_UPDATE_FIND = `                    Object.assign(existing, update);
                    Object.assign(absorbedChanges(keyStr).update, update);
`;
const EDIT_UPDATE_REPLACE = `                    const folded = foldable(existing, update, key);
                    Object.assign(existing, folded);
                    Object.assign(absorbedChanges(keyStr).update, folded);
`;
const EDIT_RESEND_FIND = '                        Object.assign(message, pendingUpdate.update);\n';
const EDIT_RESEND_REPLACE =
  '                        Object.assign(message, foldable(message, pendingUpdate.update));\n';

const RECEIPT_FIND = `            for (const { key, update } of msgUpdates) {
                const keyStr = stringifyMessageKey(key);
`;
const RECEIPT_REPLACE = `            for (const { key, update: arrived } of msgUpdates) {
                // The receipt of a member of a broadcast list is kept apart from the message and from the others' receipts,
                // as the listener judges it by who gave it.
                const receipt = key.fromMe && arrived.status;
                const keyStr = stringifyMessageKey(key) + (receipt && key.participant ? ',' + key.participant : '');
                const held = data.historySets.messages[keyStr] || data.messageUpserts[keyStr]?.message || data.messageUpdates[keyStr]?.update;
                // Of two statuses the further one counts. A refusal (0) stands between sent (2), which the account's own phone
                // says of every message, and delivered (3), which proves that the message arrived.
                const reach = status => status === 0 ? 2.5 : status;
                const update = key.fromMe && reach(arrived.status) < reach(held?.status) ? { ...arrived, status: held.status } : arrived;
`;

const EDIT_SITES = [
  ['foldable update', FOLDABLE_FIND, FOLDABLE_REPLACE],
  ['edit in messages.upsert', EDIT_UPSERT_FIND, EDIT_UPSERT_REPLACE],
  ['edit in messages.update', EDIT_UPDATE_FIND, EDIT_UPDATE_REPLACE],
  ['edit of a resent message', EDIT_RESEND_FIND, EDIT_RESEND_REPLACE],
  ['receipt in messages.update', RECEIPT_FIND, RECEIPT_REPLACE],
];

const GROUPS_CASE = /case 'groups\.update':((?:(?!break;)[\s\S])*)break;/;

/** A site that replaces its line, so a library that fixes it no longer has the line; an insertion keeps its line either way. */
const isRewrite = ([, find, replace]) => !replace.startsWith(find);

/** A library that keeps the first three itself: a list of the updates of a group, and a buffer that handles both lists. */
function carriesEventFix(source) {
  const groups = GROUPS_CASE.exec(source);
  return (
    !!groups && /\.push\(/.test(groups[1]) && /\blidPnMappings\b/.test(source) && /\beventResponses\b/.test(source)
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
    marker: ANSWER_MARKER,
    sites: ANSWER_SITES,
    carriesFix: source =>
      ANSWER_SITES.every(([, find]) => !source.includes(find)) && /if\s*\([^)]*eventResponses/.test(source),
    upstream: 'the library already keeps an RSVP apart from its event',
    note: 'the event buffer keeps an RSVP apart from its event',
  },
  {
    marker: EDIT_MARKER,
    sites: EDIT_SITES,
    carriesFix: source =>
      EDIT_SITES.filter(isRewrite).every(([, find]) => !source.includes(find)) && /\beditedMessage\b/.test(source),
    upstream: 'the library already keeps an edit apart from its message',
    note: 'the event buffer keeps an edit apart from its message and the furthest status of each',
  },
];

/** The library's own text: `source` with every edit of this patch taken back, so that no part takes another's for the library's. */
const upstreamOf = source =>
  PARTS.flatMap(part => part.sites).reduce((text, [, find, replace]) => text.split(replace).join(find), source);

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
    if (part.carriesFix(upstreamOf(source))) {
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
    return PARTS.every(part => source.includes(part.marker) || part.carriesFix(upstreamOf(source)));
  } catch {
    return true;
  }
}

module.exports = {
  applyEventBufferPatch,
  isApplied,
  SITES,
  CHAT_SITES,
  ANSWER_SITES,
  EDIT_SITES,
  GROUPS_FIND,
  GROUP_LIST_FIND,
  HISTORY_FIND,
  HISTORY_EMIT_FIND,
  RSVP_FIND,
  CHAT_UPDATE_FIND,
  MARKER,
  CHAT_MARKER,
  ANSWER_MARKER,
  EDIT_MARKER,
};
