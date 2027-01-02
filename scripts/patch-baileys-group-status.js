/**
 * Name the media type of a group status.
 *
 * A stanza of `type="media"` names what it carries in the `mediatype` of its `<enc>`. The library reads that type from the
 * message inside the containers it knows (`getEncMediaType`), and `groupStatusMessageV2`, which it wraps a group status in
 * itself, is not one of them. An image, a video or a voice note posted to a group so goes out as media of no type, and
 * no member gets to see it. A text status is no media and is not affected. The copy a member asks for again is built by the
 * same function.
 *
 * Exact and self-disabling like the other patchers: an unknown shape fails before anything is written.
 *
 * **RETIRE THIS** once `getEncMediaType` looks into `groupStatusMessageV2` itself.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');

const MEDIA_TYPE_FIND = `        message.spoilerMessage ||
        message.botInvokeMessage ||
        message.associatedChildMessage ||
`;
const MEDIA_TYPE_REPLACE = `${MEDIA_TYPE_FIND}        message.groupStatusMessageV2 || // OpenWA: the media type of a group status
        message.groupStatusMessage ||
`;

/** Each file with its edits. */
const FILES = [[path.join('lib', 'Socket', 'messages-send.js'), [['media type', MEDIA_TYPE_FIND, MEDIA_TYPE_REPLACE]]]];

const occurrences = (source, text) => source.split(text).length - 1;
const isCurrent = (source, edits) => edits.every(([, , replace]) => occurrences(source, replace) === 1);

/** Apply the transform. Returns {skipped, reason} or {note}. */
function applyGroupStatusPatch(baileysDir = DEFAULT_BAILEYS) {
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
            'changed, so check whether the library names the media type of a group status itself now and this patcher can go',
        );
      }
      source = source.replace(find, () => replace);
    }
    writes.push([file, source]);
  }
  if (writes.length === 0) return { skipped: true, reason: 'already patched' };
  for (const [file, source] of writes) writeFileAtomic(file, source);
  return { note: 'a group status with media names its media type' };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyGroupStatusPatch();
    console.log(`patch-baileys-group-status: ${result.skipped ? `skipped, ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-group-status: skipped, ${error.message}`);
      return;
    }
    console.error(`patch-baileys-group-status: ${error.message}`);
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

module.exports = { applyGroupStatusPatch, isApplied, FILES };
