/**
 * Stop unpacking a part of the chat history once it passes 256 MB.
 *
 * WhatsApp hands a linked device its history in compressed parts, each a file to download or inside the message. The
 * library unpacks both without a limit and decodes them only then, so a small file can fill the memory of the gateway
 * and take every session down (GHSA-9xf3-r85r-v86j for a downloaded part, GHSA-mxpf-29q3-gxf6 for one inside the
 * message).
 *
 * This is the library's own fix, released with 7.3.1: a part past the limit is refused with a 413 while it still
 * unpacks, and its download is let go. The session goes on without it, as after a part that cannot be downloaded.
 *
 * Exact and self-disabling like the other patchers: an unknown shape fails before anything is written.
 *
 * **RETIRE THIS** with Baileys 7.3.1, which has the limit itself.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
const FILE = path.join('lib', 'Utils', 'history.js');

const IMPORT_FIND = "import { proto } from 'protococktail';\n";
const IMPORT_REPLACE = `import { Boom } from '@hapi/boom';\n${IMPORT_FIND}`;

const LIMIT_FIND = 'const inflatePromise = promisify(inflate);\n';
const LIMIT_REPLACE = `${LIMIT_FIND}// OpenWA: the largest part of the history that is unpacked, so a small file cannot unpack without end
export const HISTORY_MAX_INFLATED_BYTES = 256 * 1024 * 1024;
const tooLarge = () => new Boom('history sync inflates beyond the size limit', { statusCode: 413 });
const inflateInline = (payload, maxOutputLength) => inflatePromise(payload, { maxOutputLength }).catch(err => {
    throw err?.code === 'ERR_BUFFER_TOO_LARGE' ? tooLarge() : err;
});
`;

const CHUNKS_FIND = "    inflater.on('data', (chunk) => chunks.push(chunk));\n";
const CHUNKS_REPLACE = `    let size = 0;
    inflater.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxInflatedBytes)
            inflater.destroy(tooLarge());
        else
            chunks.push(chunk);
    });
`;

const EDITS = [
  ['import', IMPORT_FIND, IMPORT_REPLACE],
  ['limit', LIMIT_FIND, LIMIT_REPLACE],
  [
    'download signature',
    'async (msg, options, host) =>',
    'async (msg, options, host, maxInflatedBytes = HISTORY_MAX_INFLATED_BYTES) =>',
  ],
  ['downloaded part', CHUNKS_FIND, CHUNKS_REPLACE],
  [
    'notification signature',
    'async (msg, options, logger, host) =>',
    'async (msg, options, logger, host, maxInflatedBytes = HISTORY_MAX_INFLATED_BYTES) =>',
  ],
  [
    'part inside the message',
    'await inflatePromise(msg.initialHistBootstrapInlinePayload)',
    'await inflateInline(msg.initialHistBootstrapInlinePayload, maxInflatedBytes)',
  ],
  [
    'download call',
    'await downloadHistory(msg, options, host)',
    'await downloadHistory(msg, options, host, maxInflatedBytes)',
  ],
];

const occurrences = (source, text) => source.split(text).length - 1;
const UPSTREAM_LIMIT = LIMIT_REPLACE.replace(
  '// OpenWA: the largest part of the history that is unpacked, so a small file cannot unpack without end',
  '/** Largest part of the history that is unpacked, so a small file cannot fill the memory. Real parts are far smaller. */',
);
const isCurrent = source => EDITS.every(([label, , replace]) =>
  occurrences(source, label === 'limit' && source.includes(UPSTREAM_LIMIT) ? UPSTREAM_LIMIT : replace) === 1,
);

/** Apply the transform. Returns {skipped, reason} or {note}. */
function applyHistorySizePatch(baileysDir = DEFAULT_BAILEYS) {
  const file = path.join(baileysDir, FILE);
  if (!fs.existsSync(file)) throw new Error(`@whiskeysockets/baileys ${FILE} not found at ${file}`);
  let source = fs.readFileSync(file, 'utf8');
  if (isCurrent(source)) return { skipped: true, reason: 'already patched' };
  const changed =
    'no file written. The upstream shape changed, so check whether the library limits what it unpacks of the history ' +
    'itself now and this patcher can go';
  // Declared twice, either name would keep the library from loading.
  const known = ['Boom', 'HISTORY_MAX_INFLATED_BYTES'].find(name => source.includes(name));
  if (known) throw new Error(`${FILE} has ${known} already; ${changed}`);
  for (const [label, find, replace] of EDITS) {
    const found = occurrences(source, find);
    if (found !== 1) throw new Error(`expected exactly 1 ${label} site in ${FILE}, found ${found}; ${changed}`);
    source = source.replace(find, () => replace);
  }
  writeFileAtomic(file, source);
  return { note: 'a part of the history is not unpacked past 256 MB' };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyHistorySizePatch();
    console.log(`patch-baileys-history-size: ${result.skipped ? `skipped, ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-history-size: skipped, ${error.message}`);
      return;
    }
    console.error(`patch-baileys-history-size: ${error.message}`);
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

module.exports = { applyHistorySizePatch, isApplied, EDITS };
