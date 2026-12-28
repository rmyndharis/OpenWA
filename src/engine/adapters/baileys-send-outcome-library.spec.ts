import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import {
  ALL_ENCRYPTIONS_FAILED,
  CHANNEL_CHANGE_REJECTED,
  CHANNEL_DELETE_NEEDS_SERVER_ID,
  CHANNEL_REACTION_NEEDS_SERVER_ID,
} from './baileys-messaging';

/**
 * Whether a failed Baileys send sent nothing (503, a keyed send's Idempotency-Key freed) or may have sent the message
 * (the key kept) is read from the library's own errors: their text, their status and the data they carry. Specs build
 * those errors by hand, so a library upgrade that rewords or reshapes one would move a failure from one answer to the
 * other with every spec still green. This reads the library as installed and names the mapping to re-check.
 */
describe('the Baileys errors the send outcome mapping reads', () => {
  // The installed library, by path: Jest maps the package name to its stub.
  const lib = path.join(__dirname, '../../../node_modules/@whiskeysockets/baileys/lib');

  interface BoomSite {
    /** The message: a string literal's text, or a template's source between its backticks. */
    text: string;
    /** The source text of each option given to the Boom, by name. */
    options: Map<string, string>;
  }

  /** Every `new Boom(message, options)` in a library file. */
  function boomsIn(file: string): BoomSite[] {
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(path.join(lib, file), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const sites: BoomSite[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node) && node.expression.getText(source) === 'Boom' && node.arguments?.length) {
        const [message, options] = node.arguments;
        const text = ts.isStringLiteralLike(message) ? message.text : message.getText(source).slice(1, -1);
        const named = new Map<string, string>();
        if (options && ts.isObjectLiteralExpression(options)) {
          for (const option of options.properties) {
            if (option.name && ts.isPropertyAssignment(option)) {
              named.set(option.name.getText(source), option.initializer.getText(source));
            }
          }
        }
        sites.push({ text, options: named });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return sites;
  }

  /** Fails with what to re-check unless `file` raises a Boom that `matches`. */
  function expectBoom(file: string, matches: (site: BoomSite) => boolean, recheck: string): void {
    if (!boomsIn(file).some(matches)) {
      throw new Error(`lib/${file} no longer raises the error ${recheck} reads: re-check ${recheck}`);
    }
  }

  /** The value of a DisconnectReason member, as lib/Types/index.js declares it. */
  function disconnectReason(name: string): number | undefined {
    const types = fs.readFileSync(path.join(lib, 'Types/index.js'), 'utf8');
    const declared = new RegExp(`DisconnectReason\\["${name}"\\] = (\\d+)`).exec(types);
    return declared ? Number(declared[1]) : undefined;
  }

  it('reads WhatsApp code 408 and 428 as the DisconnectReason values Baileys raises them with', () => {
    if (disconnectReason('timedOut') !== 408) {
      throw new Error('DisconnectReason.timedOut is no longer 408: re-check isUnansweredQuery and mapSendRefusal');
    }
    if (disconnectReason('connectionClosed') !== 428) {
      throw new Error(
        'DisconnectReason.connectionClosed is no longer 428: re-check mapSendRefusal (CONNECTION_CLOSED)',
      );
    }
  });

  it('reads a query WhatsApp never answered as a 408 that names it in data.msgId', () => {
    expectBoom(
      'Socket/socket.js',
      site =>
        site.text.startsWith('Timed out waiting for response to query') &&
        site.options.get('statusCode') === 'DisconnectReason.timedOut' &&
        /\bmsgId\b/.test(site.options.get('data') ?? ''),
      'isUnansweredQuery',
    );
  });

  it('reads a write that timed out as a 408 that names no query', () => {
    expectBoom(
      'Utils/generics.js',
      site =>
        site.text === 'Timed Out' &&
        site.options.get('statusCode') === 'DisconnectReason.timedOut' &&
        /\bstack\b/.test(site.options.get('data') ?? '') &&
        !/\bmsgId\b/.test(site.options.get('data') ?? ''),
      'isUnansweredQuery',
    );
  });

  it('reads a write refused on a closed socket as a 428 that carries no data', () => {
    expectBoom(
      'Socket/socket.js',
      site =>
        site.text === 'Connection Closed' &&
        site.options.get('statusCode') === 'DisconnectReason.connectionClosed' &&
        !site.options.has('data'),
      'mapSendRefusal',
    );
  });

  it('reads a message that could be encrypted for no device by its text', () => {
    expectBoom(
      'Socket/messages-send.js',
      site => site.text === ALL_ENCRYPTIONS_FAILED,
      'mapSendRefusal (ALL_ENCRYPTIONS_FAILED)',
    );
  });

  it('reads a channel change its acknowledgement refused by its text, with WhatsApp code as its status', () => {
    expectBoom(
      'Socket/messages-send.js',
      site => site.text === CHANNEL_CHANGE_REJECTED && /ack\.attrs\.error/.test(site.options.get('statusCode') ?? ''),
      'mapChannelChangeFailure (CHANNEL_CHANGE_REJECTED)',
    );
  });

  it('reads a channel change turned away while an earlier one awaits its acknowledgement as a 409', () => {
    expectBoom(
      'Socket/messages-send.js',
      site =>
        site.text === 'A channel operation is already awaiting acknowledgement for this message' &&
        site.options.get('statusCode') === '409',
      'mapChannelChangeFailure (its 409 branch)',
    );
  });

  it.each([
    ['delete', CHANNEL_DELETE_NEEDS_SERVER_ID],
    ['reaction', CHANNEL_REACTION_NEEDS_SERVER_ID],
  ])('reads a channel %s without the server id of the post as a 400 with that text', (_change, text) => {
    expectBoom(
      'Socket/messages-send.js',
      site => site.text.startsWith(text) && site.options.get('statusCode') === '400',
      `mapChannelChangeFailure (${text})`,
    );
  });
});
