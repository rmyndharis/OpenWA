/**
 * Decode and acknowledge the top-level `<status>` stanza WhatsApp now uses to deliver a contact's status
 * to some accounts, instead of the `<message from="status@broadcast">` node Baileys understands.
 *
 * WhatsApp does not leave an unanswered `<status>` stanza alone:
 *
 *  1. About 50 minutes after the connection opened, the server closes the stream and names the ack it
 *     never got (`<stream:error><ack class="status"/></stream:error>`). Baileys reports it as
 *     "Stream Errored (ack)" with status code 500, which OpenWA treats as a transient drop and
 *     reconnects from.
 *  2. The pending stanza is redelivered on every reconnect, as an offline node, and is again never
 *     answered, so the loop repeats for as long as one status is pending. Reports also describe an
 *     account that stops receiving after such a reconnect while the session still reads ready.
 *
 * The rollout is server-side and gradual, so an account either receives statuses this way or does not.
 *
 * Since 7.0.1 the library registers a `CB:status` handler of its own, which hands the node to
 * `handleMessage` as if it were a `<message>` (in 7.2.0 via a `handleStatus` wrapper that sends a
 * ParsingError nack for non-status/group/newsletter JIDs and still forwards the rest to
 * `handleMessage`). This patch replaces that wrapper and registration with the handler
 * OpenWA has shipped since 0.30.2. The node still goes through `processNode` and the offline queue's
 * `status` entry, so an ignored JID is acknowledged on its fast path and an `offline` node waits its
 * turn in the offline queue.
 *
 * On the accounts observed the node is the status message itself under another tag
 * (`from="status@broadcast"`, the poster in `participant`, the content in an skmsg `<enc>` and the
 * sender key in a pkmsg or msg one), and it is the only delivery of that status. A node of that shape
 * goes through the library's own `decryptMessageNode` and `upsertMessage`, as `handleMessage` takes a
 * `<message>`, with the three differences that keep this handler in place of the library's:
 *
 *  - Group (`@g.us` with `participant`) and newsletter (`@newsletter`) `<status>` stanzas are forwarded
 *    to Baileys' `handleMessage` so group statuses and channel statuses decode normally.
 *  - Personal contact statuses (`from="status@broadcast"` with `participant`) use the custom decrypt path
 *    where every outcome ends in one plain ack with no error code. `handleMessage` answers a decrypted
 *    message with a receipt and no ack, and a failed decryption with a retry receipt and an error ack.
 *    The stream error names an `<ack class="status">` it never got, an error ack is reported to leave the
 *    stanza pending, and the plain ack is the only answer shown to clear it, so a status that does not
 *    decrypt is dropped, not retried.
 *  - Any other shape is acknowledged undecoded with a plain ack. `decodeMessageNode` never reads the tag,
 *    so a contact JID in `from`, the form one upstream report describes, would surface the status as a
 *    direct message.
 *
 * Exact and self-disabling, like the other patchers: an unknown shape fails rather than silently
 * shipping unpatched, and that includes a library whose own `CB:status` registration is no longer the
 * one replaced here.
 *
 * **RETIRE THIS** once the library's handler ends every outcome in a plain ack and decodes only the
 * status shape, or a session held open for more than 50 minutes with a status pending shows that its
 * answers clear the stanza. A changed registration fails the build, which is the moment to check.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
const RECV_PATH = path.join('lib', 'Socket', 'messages-recv.js');

const MARKER = 'OpenWA: decode and acknowledge the top-level <status> stanza';

const MAP_FIND = `    const handleStatus = async (node) => {
        const from = node.attrs.from;
        if (!from || (!isJidStatusBroadcast(from) && !isJidGroup(from) && !isJidNewsletter(from))) {
            await sendMessageAck(node, NACK_REASONS.ParsingError);
            return;
        }
        await handleMessage(node);
    };
    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([
        ['message', handleMessage],
        ['status', handleStatus],
        ['call', handleCall],
        ['receipt', handleReceipt],
        ['notification', handleNotification]
    ]), {`;

const MAP_WITH_STATUS = `    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([
        ['message', handleMessage],
        ['status', handleStatus],
        ['call', handleCall],
        ['receipt', handleReceipt],
        ['notification', handleNotification]
    ]), {`;

const MAP_REPLACE = `    // ${MARKER}.
    // WhatsApp delivers some accounts' contact statuses as a <status> node instead of
    // <message from="status@broadcast">. Left unanswered, the server ends the stream about 50 minutes later
    // ("Stream Errored (ack)") and redelivers the node on every reconnect. The library's own handler answers it
    // as a message, with a receipt when it decrypts and an error ack when it does not; only a plain ack is shown
    // to clear it.
    const handleStatus = async (node) => {
        const from = node.attrs.from;
        // Group and newsletter <status> stanzas follow Baileys' standard message pipeline.
        if (from && ((isJidGroup(from) && node.attrs.participant) || isJidNewsletter(from))) {
            await handleMessage(node);
            return;
        }
        // The personal status message under another tag. Any other shape is only acknowledged: decodeMessageNode
        // would file a contact JID in \`from\` under that contact's chat.
        if (isJidStatusBroadcast(from) && node.attrs.participant) {
            try {
                const statusSessionMode = config.getStatusSessionMode?.() ?? 1;
                const { fullMessage: msg, decrypt } = decryptMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '', signalRepository, logger, statusSessionMode);
                // As handleMessage does: learn the poster's other address under the same per-address lock, and store
                // and migrate only when the stored pairing differs. Unlike handleMessage it reads the store alone: a
                // status is never retried, so it must not wait on, or fail with, a lookup of an unknown number.
                const alt = msg.key.participantAlt || msg.key.remoteJidAlt;
                if (alt) {
                    await lidMigrationLocks.withLock({ namespace: 'lid-migration', id: alt }, async () => {
                        const [lid, pn] = jidDecode(alt)?.server === 'lid' ? [alt, msg.key.participant] : [msg.key.participant, alt];
                        if (!areJidsSameUser(await signalRepository.lidMapping.getPNForLID(lid), pn)) {
                            await signalRepository.lidMapping.storeLIDPNMappings([{ lid, pn }]);
                            await signalRepository.migrateSession(pn, lid);
                        }
                    });
                }
                await messageMutex.mutex(msg.key.remoteJid ?? '__no-chat__', async () => {
                    await decrypt();
                    if (msg.message) {
                        cleanMessage(msg, authState.creds.me.id, authState.creds.me.lid);
                        await upsertMessage(msg, node.attrs.offline ? 'append' : 'notify');
                    }
                });
            }
            catch (error) {
                logger.error({ error, id: node.attrs.id }, 'failed to decode status stanza');
            }
        }
        // One ack with no error code, whatever the decoding came to: an error ack is reported to leave the
        // stanza pending, and nothing is known to answer a retry receipt for it.
        await sendMessageAck(node);
    };
${MAP_WITH_STATUS}`;

/** The library's own registration, which delegates to the stock handleStatus. */
const HANDLER_FIND = `    ws.on('CB:status', async (node) => {
        await processNode('status', node, 'processing status', handleStatus);
    });`;

const HANDLER_REPLACE = `    ws.on('CB:status', async (node) => {
        // processNode acknowledges an ignored JID itself, so a failure there reaches this listener
        await processNode('status', node, 'acking status stanza', handleStatus).catch(error => onUnexpectedError(error, 'acking status stanza'));
    });`;

const SITES = [
  ['offline node map', MAP_FIND, MAP_REPLACE],
  ['status handler', HANDLER_FIND, HANDLER_REPLACE],
];

const occurrences = (source, text) => source.split(text).length - 1;

/**
 * Whether both edits are in the tree as this patch writes them: the marker alone is not enough, as the one a tree
 * patched by an earlier version of this patch carries too, with a handler or a registration of another shape.
 */
function isCurrent(source) {
  return occurrences(source, MAP_REPLACE) === 1 && occurrences(source, HANDLER_REPLACE) === 1;
}

/** Apply the transform. Returns {skipped, reason} or {note}, never a partial write. */
function applyStatusAckPatch(baileysDir = DEFAULT_BAILEYS) {
  const file = path.join(baileysDir, RECV_PATH);
  if (!fs.existsSync(file)) {
    throw new Error(`@whiskeysockets/baileys ${RECV_PATH} not found at ${file}`);
  }
  const source = fs.readFileSync(file, 'utf8');
  if (isCurrent(source)) {
    return { skipped: true, reason: 'already patched' };
  }
  if (source.includes(MARKER)) {
    throw new Error(
      `${RECV_PATH} carries this patch in another shape than the one this version writes, which only a tree patched ` +
        'by an earlier version leaves; no files written. ' +
        'Reinstall @whiskeysockets/baileys (`rm -rf node_modules/@whiskeysockets/baileys && npm ci`) and re-run.',
    );
  }
  for (const [label, find] of SITES) {
    const found = occurrences(source, find);
    if (found !== 1) {
      throw new Error(
        `expected exactly 1 ${label} site in ${RECV_PATH}, found ${found}; ` +
          'the upstream shape changed, so check how the library answers a <status> stanza before removing this patcher',
      );
    }
  }
  let patched = source;
  for (const [, find, replace] of SITES) patched = patched.replace(find, () => replace);
  writeFileAtomic(file, patched);
  return {
    note: 'decoded and acknowledged the top-level <status> stanza: its status is delivered and the server stops ending the stream over it',
  };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyStatusAckPatch();
    console.log(`patch-baileys-status-ack: ${result.skipped ? `skipped, ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-status-ack: skipped, ${error.message}`);
      return;
    }
    console.error(`patch-baileys-status-ack: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

/**
 * The stand-down branch above as a predicate, for the startup guard (engine-patch-status.ts): both edits
 * as this patch writes them. The library's own handler answers the stanza another way, and a tree an earlier
 * version patched answers it in a shape this one no longer writes, so both read as not applied. Unreadable
 * reads as applied, like the siblings.
 */
function isApplied(baileysDir = DEFAULT_BAILEYS) {
  try {
    const source = fs.readFileSync(path.join(baileysDir, RECV_PATH), 'utf8');
    return isCurrent(source);
  } catch {
    return true;
  }
}

module.exports = {
  applyStatusAckPatch,
  isApplied,
  MAP_FIND,
  MAP_REPLACE,
  HANDLER_FIND,
  HANDLER_REPLACE,
  MARKER,
};
