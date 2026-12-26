/**
 * Read the edit and the deletion of a channel post, and which posts the account itself made.
 *
 * WhatsApp sends both changes as a stanza of the channel under the id of the post itself, told apart by the stanza's
 * `edit` attribute alone, and marks the account's own posts with `is_sender="true"` (WhatsApp Web's
 * WASmaxMessageDeliverNewsletterRPC and WASmaxStatusDeliverIncomingNewsletterStatusRPC). The library reads neither
 * attribute: an edit arrived as a second copy of the post, a deletion as a message without content, and a post typed on
 * the phone as one somebody else made.
 *
 * A change is handed on as the protocol message every other chat carries, under an id of its own, as WhatsApp Web files
 * it: the event buffer and the gateway tell messages apart by id, so under the post's id a change would replace the post.
 * `edit="7"` takes back a reaction or the answer to a question and changes no post, so it is left alone, like an edit
 * without content and a payload that is a protocol message already.
 *
 * Exact and self-disabling like the other patchers: an unknown shape fails before anything is written.
 *
 * **RETIRE THIS** once a release reads `edit` and `is_sender` of a channel stanza itself.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
const FILE = path.join('lib', 'Utils', 'decode-wa-message.js');

const OWN_FIND = `        msgType = 'newsletter';
        chatId = from;
        author = from;
        if (isMe(from) || isMeLid(from)) {`;

const OWN_REPLACE = `        msgType = 'newsletter';
        chatId = from;
        author = from;
        // OpenWA: a post the account made, from its phone or another device
        if (isMe(from) || isMeLid(from) || stanza.attrs.is_sender === 'true') {`;

const CHANGE_FIND = `            // if nothing was found to decrypt
            if (!decryptables && !fullMessage.key?.isViewOnce) {`;

const CHANGE_REPLACE = `            // OpenWA: a channel sends the edit or the deletion of a post under the post's own id, told apart by \`edit\` alone
            if (msgType === 'newsletter' && !fullMessage.message?.protocolMessage && !fullMessage.message?.editedMessage) {
                const { edit, type, t } = stanza.attrs;
                const { REVOKE, MESSAGE_EDIT } = proto.Message.ProtocolMessage.Type;
                const editedAt = getBinaryNodeChild(stanza, 'meta')?.attrs.msg_edit_t;
                const hasContent = Object.keys(fullMessage.message ?? {}).some(name => name === 'conversation' || name.includes('Message'));
                const change = edit === '8' && type === 'text'
                    ? { type: REVOKE }
                    : edit === '3' && hasContent
                        ? { type: MESSAGE_EDIT, editedMessage: fullMessage.message, timestampMs: editedAt && +editedAt }
                        : undefined;
                if (change) {
                    const { remoteJid, fromMe, id } = fullMessage.key;
                    fullMessage.message = proto.Message.create({ protocolMessage: { key: { remoteJid, fromMe, id }, ...change } });
                    // an id of its own: messages are buffered and stored by id
                    fullMessage.key.id = \`\${id}-\${edit}-\${editedAt ?? t}\`;
                    // WhatsApp Web never reads the payload of a deletion, so one that is no message is no failure
                    delete fullMessage.messageStubType;
                    delete fullMessage.messageStubParameters;
                    return;
                }
            }
            // if nothing was found to decrypt
            if (!decryptables && !fullMessage.key?.isViewOnce) {`;

const EDITS = [
  ['own post', OWN_FIND, OWN_REPLACE],
  ['post change', CHANGE_FIND, CHANGE_REPLACE],
];

const occurrences = (source, text) => source.split(text).length - 1;
const isCurrent = source => EDITS.every(([, , replace]) => occurrences(source, replace) === 1);

/** Apply the transform. Returns {skipped, reason} or {note}. */
function applyChannelChangesPatch(baileysDir = DEFAULT_BAILEYS) {
  const file = path.join(baileysDir, FILE);
  if (!fs.existsSync(file)) throw new Error(`@whiskeysockets/baileys ${FILE} not found at ${file}`);
  let source = fs.readFileSync(file, 'utf8');
  if (isCurrent(source)) return { skipped: true, reason: 'already patched' };
  for (const [label, find, replace] of EDITS) {
    const found = occurrences(source, find);
    if (found !== 1) {
      throw new Error(
        `expected exactly 1 ${label} site in ${FILE}, found ${found}; no file written. The upstream shape changed, so ` +
          'check whether the library reads the changes of channel posts itself now and this patcher can go',
      );
    }
    source = source.replace(find, () => replace);
  }
  writeFileAtomic(file, source);
  return { note: 'the edit and the deletion of a channel post are read, and which posts the account made' };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyChannelChangesPatch();
    console.log(`patch-baileys-channel-changes: ${result.skipped ? `skipped, ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-channel-changes: skipped, ${error.message}`);
      return;
    }
    console.error(`patch-baileys-channel-changes: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

/** The stand-down branch above as a predicate, for the startup guard (engine-patch-status.ts). Unreadable reads as applied. */
function isApplied(baileysDir = DEFAULT_BAILEYS) {
  try {
    return isCurrent(fs.readFileSync(path.join(baileysDir, FILE), 'utf8'));
  } catch {
    return true;
  }
}

module.exports = { applyChannelChangesPatch, isApplied, EDITS };
