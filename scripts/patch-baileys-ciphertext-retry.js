/**
 * Let Baileys process a message that arrives again after it failed to decrypt.
 *
 * processMessage (lib/Utils/process-message.js) marks every message it is handed as processed, by
 * id and sender, before doing any work, and skips a later message with the same pair for ten
 * minutes. A message that fails to decrypt is handed to it too, as a CIPHERTEXT stub, while the
 * socket asks the sender to send it again. The copy that then decrypts carries the same id and
 * sender, so it was skipped as a repeat: it still reached messages.upsert, which is emitted first,
 * but nothing processMessage derives from a message happened for it. An RSVP lost its
 * eventResponses update, a real message no longer counted as unread or, on an account that does not
 * keep chats archived, unarchived its chat, and a disappearing-messages change no longer reached
 * chats.update. A stub carries nothing to process,
 * so it no longer takes the mark; the copy that decrypts takes it, and a second copy of that is
 * still skipped.
 *
 * Exact and self-disabling, like the other patchers: an unknown shape fails the production image
 * build instead of shipping without the fix, and the patch stands down once the installed tree
 * carries the condition itself.
 *
 * **RETIRE THIS** once @whiskeysockets/baileys leaves a CIPHERTEXT stub out of its idempotency
 * guard. 7.1.1 does not.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
const PROCESS_PATH = path.join('lib', 'Utils', 'process-message.js');
const ANCHOR = '    if (processedMessageCache && message.key?.id) {\n';
const FIX =
  '    if (processedMessageCache && message.key?.id && message.messageStubType !== WAMessageStubType.CIPHERTEXT) {\n';
// The condition reads the stub enum the module already imports; a tree without that import is an unknown shape.
const IMPORT = "import { WAMessageStubType } from '../Types/index.js';\n";

function occurrences(source, needle) {
  return source.split(needle).length - 1;
}

function applyBackport(baileysDir = DEFAULT_BAILEYS) {
  const file = path.join(baileysDir, PROCESS_PATH);
  if (!fs.existsSync(file)) {
    throw new Error(`@whiskeysockets/baileys ${PROCESS_PATH} not found at ${file}`);
  }

  const source = fs.readFileSync(file, 'utf8');
  const anchorCount = occurrences(source, ANCHOR);
  const fixCount = occurrences(source, FIX);

  if (anchorCount === 0 && fixCount === 1) {
    return { skipped: true, reason: 'installed Baileys already processes a message that decrypts after a stub' };
  }
  if (anchorCount !== 1 || fixCount !== 0 || occurrences(source, IMPORT) !== 1) {
    throw new Error(
      `unsupported ${PROCESS_PATH} shape (anchors: ${anchorCount}, fixes: ${fixCount}); ` +
        're-evaluate the CIPHERTEXT stub idempotency fix against the installed Baileys',
    );
  }

  writeFileAtomic(file, source.replace(ANCHOR, () => FIX));
  return { skipped: false, note: 'a message that decrypts after a CIPHERTEXT stub is processed, not skipped' };
}

/**
 * The stand-down branch above as a predicate, for the startup guard (engine-patch-status.ts).
 * Unreadable reads as applied: a tree we cannot inspect is not evidence of a broken one.
 */
function isApplied(baileysDir = DEFAULT_BAILEYS) {
  try {
    const source = fs.readFileSync(path.join(baileysDir, PROCESS_PATH), 'utf8');
    return occurrences(source, ANCHOR) === 0 && occurrences(source, FIX) === 1;
  } catch {
    return true;
  }
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyBackport();
    console.log(`patch-baileys-ciphertext-retry: ${result.skipped ? `skipped: ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-ciphertext-retry: skipped: ${error.message}`);
      return;
    }
    console.error(`patch-baileys-ciphertext-retry: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

module.exports = { applyBackport, isApplied, ANCHOR, FIX, IMPORT };
