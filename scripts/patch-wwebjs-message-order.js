/**
 * Keep messages of the same second in the order they were sent when whatsapp-web.js cuts a history to its limit.
 *
 * WhatsApp dates a message to the second. `fetchMessages` of a chat and of a channel sorts by that time before it cuts
 * the list, with a comparison that never answers "equal" and so turns the messages of one second round: a question and
 * the reply a bot gave in the same second were listed reply first. Not every message carries a number that says which
 * came first, so the order cannot be put right afterwards.
 *
 * Two files with the same line, each of which works without the other. Exact and self-disabling like the other
 * patchers: an unknown shape fails before anything is written.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_WWJS = path.join(__dirname, '..', 'node_modules', 'whatsapp-web.js');
const FILES = [path.join('src', 'structures', 'Chat.js'), path.join('src', 'structures', 'Channel.js')];
const ANCHOR = 'msgs.sort((a, b) => (a.t > b.t ? 1 : -1));';
const FIX = 'msgs.sort((a, b) => a.t - b.t);';

const occurrences = (source, text) => source.split(text).length - 1;
const isCurrent = source => occurrences(source, ANCHOR) === 0 && occurrences(source, FIX) === 1;

function applyBackport(wwjsDir = DEFAULT_WWJS) {
  const writes = [];
  for (const relative of FILES) {
    const file = path.join(wwjsDir, relative);
    if (!fs.existsSync(file)) throw new Error(`whatsapp-web.js ${relative} not found at ${file}`);
    const source = fs.readFileSync(file, 'utf8');
    if (isCurrent(source)) continue;
    const anchors = occurrences(source, ANCHOR);
    const fixes = occurrences(source, FIX);
    if (anchors !== 1 || fixes !== 0) {
      throw new Error(
        `unsupported ${path.basename(relative)} shape (anchors: ${anchors}, fixes: ${fixes}); ` +
          're-evaluate the message order backport against the installed whatsapp-web.js',
      );
    }
    writes.push([file, source.replace(ANCHOR, () => FIX)]);
  }
  if (writes.length === 0) {
    return { skipped: true, reason: 'installed whatsapp-web.js already keeps the order of messages of one second' };
  }
  for (const [file, source] of writes) writeFileAtomic(file, source);
  return { skipped: false, note: 'messages of one second keep their order in a history cut to its limit' };
}

/**
 * The stand-down branch above as a predicate, for the startup guard (engine-patch-status.ts).
 * Unreadable reads as applied: a tree we cannot inspect is not evidence of a broken one.
 */
function isApplied(wwjsDir = DEFAULT_WWJS) {
  try {
    return FILES.every(relative => isCurrent(fs.readFileSync(path.join(wwjsDir, relative), 'utf8')));
  } catch {
    return true;
  }
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyBackport();
    console.log(`patch-wwebjs-message-order: ${result.skipped ? `skipped: ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-wwebjs-message-order: skipped: ${error.message}`);
      return;
    }
    console.error(`patch-wwebjs-message-order: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

module.exports = { applyBackport, isApplied, FILES, ANCHOR, FIX };
