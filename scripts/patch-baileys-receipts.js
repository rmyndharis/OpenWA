/**
 * Read the receipts of several recipients that WhatsApp sends in one stanza, in lib/Socket/messages-recv.js.
 *
 * For a message to a group, a status or a broadcast list it can write one
 *
 *   <receipt from="<group>" id="<of the stanza>" type="read">
 *     <participants key="<message id>"><user jid="..." t="..."/>...</participants>
 *   </receipt>
 *
 * where the type of the stanza is every user's, or `<participants message_id="...">`, where each user has a type. Baileys
 * 7.2.4 looks for one recipient in the attributes of the stanza, finds none and acknowledges it, so those receipts are
 * gone: no member is reported and an own group message never counts as delivered or read. For a broadcast list it reports
 * the id of the stanza, which names no message.
 *
 * Each user is reported here as if their receipt had come alone, from the lowest status to the highest, inside the same
 * queue as single receipts, behind the message they belong to. The ids of a receipt of several messages are read from its
 * `<list>` by name: another node can stand in front of it.
 *
 * Exact and self-disabling like the other patchers: an unknown shape fails before anything is written.
 *
 * **RETIRE THIS** once a release carries WhiskeySockets/Baileys#3391, merged after 7.3.1.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');

const LIST_FIND = "            const items = getBinaryNodeChildren(content[0], 'item');\n";
const LIST_REPLACE = "            const items = getBinaryNodeChildren(getBinaryNodeChild(node, 'list'), 'item');\n";

const GROUPED_FIND = '                    const status = getStatusFromReceiptType(attrs.type);\n';
const GROUPED_REPLACE = `                    // OpenWA: the receipts of several recipients, reported as if each had come alone. <participants> names
                    // the message and them; the id of the stanza is only its own.
                    const grouped = getBinaryNodeChild(node, 'participants');
                    if (grouped) {
                        const ofOneMessage = grouped.attrs.message_id;
                        const id = ofOneMessage ?? grouped.attrs.key;
                        const { DELIVERY_ACK, READ, PLAYED } = proto.WebMessageInfo.Status;
                        const statuses = { delivery: DELIVERY_ACK, read: READ, played: PLAYED };
                        const users = getBinaryNodeChildren(grouped, 'user')
                            .map(({ attrs: user }) => ({ ...user, status: statuses[(ofOneMessage ? user.type : attrs.type) ?? 'delivery'] }))
                            .filter(({ jid, t, status }) => status && +t > 0 && jidDecode(jid)?.user)
                            .sort((a, b) => a.status - b.status);
                        learnUsernames(users.map(user => ({ id: user.jid, username: user.participant_username })));
                        if (isJidGroup(remoteJid) || isJidStatusBroadcast(remoteJid)) {
                            ev.emit('message-receipt.update', users.map(({ jid, t, status }) => ({
                                key: { ...key, id, participant: jid },
                                receipt: {
                                    userJid: jidNormalizedUser(jid),
                                    [status === DELIVERY_ACK ? 'receiptTimestamp' : 'readTimestamp']: +t
                                }
                            })));
                        }
                        else {
                            ev.emit('messages.update', users.map(({ jid, status }) => ({
                                key: { ...key, id, participant: jid },
                                update: { status }
                            })));
                        }
                        return;
                    }
${GROUPED_FIND}`;

/** Each file with its edits, in the order they are written. */
const FILES = [
  [
    path.join('lib', 'Socket', 'messages-recv.js'),
    [
      ['receipt list', LIST_FIND, LIST_REPLACE],
      ['grouped receipt', GROUPED_FIND, GROUPED_REPLACE],
    ],
  ],
];

const occurrences = (source, text) => source.split(text).length - 1;
const isCurrent = (source, edits) => edits.every(([, , replace]) => occurrences(source, replace) === 1);

/** Apply the transform. Returns {skipped, reason} or {note}. */
function applyReceiptsPatch(baileysDir = DEFAULT_BAILEYS) {
  const writes = [];
  for (const [relative, edits] of FILES) {
    const file = path.join(baileysDir, relative);
    if (!fs.existsSync(file)) throw new Error(`@whiskeysockets/baileys ${relative} not found at ${file}`);
    let source = fs.readFileSync(file, 'utf8');
    if (isCurrent(source, edits)) continue;
    for (const [label, find, replace] of edits) {
      const found = occurrences(source, find);
      if (found !== 1) {
        throw new Error(
          `expected exactly 1 ${label} site in ${relative}, found ${found}; no files written. The upstream shape ` +
            'changed, so check what the library does with this receipt now before removing this patcher',
        );
      }
      source = source.replace(find, () => replace);
    }
    writes.push([file, source]);
  }
  if (writes.length === 0) return { skipped: true, reason: 'already patched' };
  for (const [file, source] of writes) writeFileAtomic(file, source);
  return { note: 'the receipts of several recipients in one stanza are reported' };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyReceiptsPatch();
    console.log(`patch-baileys-receipts: ${result.skipped ? `skipped, ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-receipts: skipped, ${error.message}`);
      return;
    }
    console.error(`patch-baileys-receipts: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

/** The stand-down branch above as a predicate, for the startup guard (engine-patch-status.ts). Unreadable reads as applied. */
function isApplied(baileysDir = DEFAULT_BAILEYS) {
  try {
    return FILES.every(([relative, edits]) =>
      isCurrent(fs.readFileSync(path.join(baileysDir, relative), 'utf8'), edits),
    );
  } catch {
    return true;
  }
}

module.exports = { applyReceiptsPatch, isApplied, FILES };
