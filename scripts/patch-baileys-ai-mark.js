/**
 * Keep WhatsApp's mark on a message that the AI agent of a business wrote.
 *
 * WhatsApp puts `<bot biz_bot="1">` into the stanza of a message Meta's AI agent wrote for a business, and `biz_bot="3"`
 * where another company's automation did (WhatsApp Web's WAWebParseIncomingMsgBotInfo). The phone writes the first as
 * `is1PBizBotMessage` into its record of the message, which the library hands on in a history sync. The library leaves the
 * mark out of a live message twice: it does not read the node of the stanza, and of the record the phone answers with when
 * it is asked for a message that came without its content it takes only the content, the time and the name. The field of
 * the record is set in both places here, so every way of arriving says it alike.
 *
 * Two files. Neither edit needs the other, so a run cut between them is finished by the next one. Exact and
 * self-disabling like the other patchers: an unknown shape fails before anything is written.
 *
 * **RETIRE THIS** once a release sets `is1PBizBotMessage` on a live message itself, in both places.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');

const STANZA_FIND = `    if (key.fromMe) {
        fullMessage.status = proto.WebMessageInfo.Status.SERVER_ACK;
    }
`;
const STANZA_REPLACE = `${STANZA_FIND}    // OpenWA: written by the AI agent of a business, marked as a history sync marks it
    if (getBinaryNodeChild(stanza, 'bot')?.attrs.biz_bot === '1') {
        fullMessage.is1PBizBotMessage = true;
    }
`;

const ANSWER_FIND = '                                    cachedData.message = webMessageInfo.message;\n';
const ANSWER_REPLACE = `${ANSWER_FIND}                                    // OpenWA: and the mark of a message the AI agent of a business wrote
                                    if (webMessageInfo.is1PBizBotMessage) {
                                        cachedData.is1PBizBotMessage = true;
                                    }
`;

/** Each file with its edits. */
const FILES = [
  [path.join('lib', 'Utils', 'decode-wa-message.js'), [['stanza', STANZA_FIND, STANZA_REPLACE]]],
  [path.join('lib', 'Utils', 'process-message.js'), [['phone answer', ANSWER_FIND, ANSWER_REPLACE]]],
];

const occurrences = (source, text) => source.split(text).length - 1;
const isCurrent = (source, edits) => edits.every(([, , replace]) => occurrences(source, replace) === 1);

/** Apply the transform. Returns {skipped, reason} or {note}. */
function applyAiMarkPatch(baileysDir = DEFAULT_BAILEYS) {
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
            'changed, so check whether the library sets `is1PBizBotMessage` there itself now and this patcher can go',
        );
      }
      source = source.replace(find, () => replace);
    }
    writes.push([file, source]);
  }
  if (writes.length === 0) return { skipped: true, reason: 'already patched' };
  for (const [file, source] of writes) writeFileAtomic(file, source);
  return { note: 'a live message the AI agent of a business wrote is marked as such' };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyAiMarkPatch();
    console.log(`patch-baileys-ai-mark: ${result.skipped ? `skipped, ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-ai-mark: skipped, ${error.message}`);
      return;
    }
    console.error(`patch-baileys-ai-mark: ${error.message}`);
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

module.exports = { applyAiMarkPatch, isApplied, FILES };
