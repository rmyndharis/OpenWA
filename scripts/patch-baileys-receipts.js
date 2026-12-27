/**
 * Two things Baileys 7.2.4 makes of a receipt, in lib/Socket/messages-recv.js and lib/Socket/messages-send.js.
 *
 * **The receipts of several recipients in one stanza.** For a message to a group, a status or a broadcast list WhatsApp can
 * write one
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
 * **Who may ask for a message again.** A device that cannot read a message answers with a receipt of type `retry` that
 * names it. Baileys 7.2.4 answers whoever asks (GHSA-x2pr-g2wh-m7pq): somebody who knew the id of a group message or a
 * status could have it sent to them, and the keys in their receipt replaced the session with them. OpenWA is asked first
 * here which of the ids they may have (`openwaMayResend`), told at the send whom the message goes to (`openwaSentTo`), and
 * a request for none ends before any key work, one that names no message included. The answer follows 7.3.1: it goes to
 * the device that asked and to no other, a phone included, where a phone's request had the message sent to the whole group
 * again; that of a status is addressed to the status and carries its key; and the keys of the device are fetched only when
 * no session with it is left. A deletion, a pin and an edit carry the `edit` of their first send, as in WhatsApp Web,
 * which drops a deletion or a pin without it.
 *
 * Two files. The edits of `messages-send.js` do no harm on their own, so a run cut between them is finished by the next
 * one. Exact and self-disabling like the other patchers: an unknown shape fails before anything is written.
 *
 * **RETIRE THIS** once a release carries WhiskeySockets/Baileys#3391, merged after 7.3.1, and sends a change again with its
 * `edit`, which 7.3.1 does not. The rest of the second part is in 7.3.1, with a check of the library's own in place of
 * OpenWA's.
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

const SENT_FIND =
  '                    const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false);\n';
const SENT_REPLACE = `${SENT_FIND}                    // OpenWA: whom the message goes to, for a retry that asks for it later
                    config.openwaSentTo?.(destinationJid, msgId, participantsList);
`;

const REACTED_FIND =
  '                    const statusDevices = await getUSyncDevices(targetUsers, !!useUserDevicesCache, false);\n';
const REACTED_REPLACE = `${REACTED_FIND}                    // OpenWA: a reaction to a status goes to whoever posted it, who can ask for it too
                    config.openwaSentTo?.(destinationJid, msgId, targetUsers);
`;

const ADDRESS_FIND = '                if (isJidGroup(destinationJid) || isStatusReaction) {\n';
const ADDRESS_REPLACE = '                if (isGroupOrStatus) {\n';

const ASKED_FIND = '        const msgId = ids[0];\n';
const ASKED_REPLACE = `        // OpenWA: only what the requester may have; a request for nothing else ends before any session work
        if (config.openwaMayResend) {
            ids = await config.openwaMayResend(remoteJid, ids, participant);
            if (!ids.length)
                return;
        }
${ASKED_FIND}`;

const TO_ALL_FIND = `        // if it's the primary jid sending the request
        // just re-send the message to everyone
        // prevents the first message decryption failure
        const sendToAll = !jidDecode(participant)?.device;
`;
const TO_ALL_REPLACE = `        // OpenWA: a phone is answered alone, like any other device
        const sendToAll = false;
`;

const SESSION_FIND = '            await assertSessions([participant], true);\n';
const SESSION_REPLACE = '            await assertSessions([participant]);\n';

const AGAIN_FIND = '                await relayMessage(key.remoteJid, msg, msgRelayOpts);\n';
const AGAIN_REPLACE = `                // OpenWA: it can have been deleted for everyone while the session was prepared
                if (await config.openwaIsWithdrawn?.(ids[i]))
                    continue;
                // OpenWA: and the same \`edit\`, without which WhatsApp Web drops a deletion or a pin
                const { protocolMessage: change, pinInChatMessage: pin } = normalizeMessageContent(msg) ?? {};
                const { MESSAGE_EDIT, REVOKE } = proto.Message.ProtocolMessage.Type;
                const byAdmin = isJidGroup(remoteJid) && !change?.key?.fromMe;
                const edit = pin ? '2' : change?.type === MESSAGE_EDIT ? '1' : change?.type === REVOKE && (byAdmin ? '8' : '7');
                if (edit)
                    msgRelayOpts.additionalAttributes = { edit };
${AGAIN_FIND}`;

/** Each file with its edits, in the order they are written. */
const FILES = [
  [
    path.join('lib', 'Socket', 'messages-send.js'),
    [
      ['recipient record', SENT_FIND, SENT_REPLACE],
      ['reaction record', REACTED_FIND, REACTED_REPLACE],
      ['resend address', ADDRESS_FIND, ADDRESS_REPLACE],
    ],
  ],
  [
    path.join('lib', 'Socket', 'messages-recv.js'),
    [
      ['receipt list', LIST_FIND, LIST_REPLACE],
      ['grouped receipt', GROUPED_FIND, GROUPED_REPLACE],
      ['requester check', ASKED_FIND, ASKED_REPLACE],
      ['resend to all', TO_ALL_FIND, TO_ALL_REPLACE],
      ['forced session', SESSION_FIND, SESSION_REPLACE],
      ['repeated change', AGAIN_FIND, AGAIN_REPLACE],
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
            'changed, so check what the library does with receipts now before removing this patcher',
        );
      }
      source = source.replace(find, () => replace);
    }
    writes.push([file, source]);
  }
  if (writes.length === 0) return { skipped: true, reason: 'already patched' };
  for (const [file, source] of writes) writeFileAtomic(file, source);
  return { note: 'joined receipts are read, and a message is sent again only to somebody it went to' };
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
