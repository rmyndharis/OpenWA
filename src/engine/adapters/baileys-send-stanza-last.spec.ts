import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

/**
 * mapSendRefusal reports a send that failed on a closed connection as one that sent nothing, which a client
 * may then retry. That is only true while the installed library writes the message stanza as the last
 * thing a send awaits: a later awaited socket step could fail on the same closed connection after the
 * message already went out, and the retry would deliver it twice. This reads the library as installed, so
 * an upgrade that awaits anything after the stanza fails here instead of duplicating messages.
 */
describe('Baileys sendMessage writes the message stanza last', () => {
  const file = path.join(__dirname, '../../../node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

  const isFunction = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
    ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node);

  /** Every node under `root` matching `match`, not descending into `skip`. */
  function collect<T extends ts.Node>(
    root: ts.Node,
    match: (node: ts.Node) => node is T,
    skip: (node: ts.Node) => boolean = () => false,
  ) {
    const found: T[] = [];
    const visit = (node: ts.Node): void => {
      if (match(node)) found.push(node);
      if (!skip(node)) ts.forEachChild(node, visit);
    };
    ts.forEachChild(root, visit);
    return found;
  }

  /** The function a library binding names, as `const name = async () => ...` or `name: async () => ...`. */
  function named(name: string): ts.FunctionLikeDeclaration {
    const bindings = collect(
      source,
      (node): node is ts.VariableDeclaration | ts.PropertyAssignment =>
        (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) &&
        node.name.getText(source) === name &&
        !!node.initializer &&
        isFunction(node.initializer),
    );
    expect(bindings).toHaveLength(1);
    return bindings[0].initializer as ts.FunctionLikeDeclaration;
  }

  /** Awaits that run in `fn` itself, not in a function it creates (a callback left running). */
  const ownAwaits = (fn: ts.Node): ts.AwaitExpression[] =>
    collect(fn, ts.isAwaitExpression, node => node !== fn && isFunction(node));

  /** True when `node` sits inside a `try` block whose `catch` clause never throws. */
  function isSwallowedInTryCatch(node: ts.Node, outer: ts.Node): boolean {
    for (let cursor: ts.Node | undefined = node.parent; cursor && cursor !== outer; cursor = cursor.parent) {
      const parent: ts.Node | undefined = cursor.parent;
      if (parent && ts.isTryStatement(parent) && cursor === parent.tryBlock && parent.catchClause) {
        const catchClause = parent.catchClause;
        const throws = collect(catchClause, ts.isThrowStatement, child => child !== catchClause && isFunction(child));
        if (throws.length === 0) return true;
      }
    }
    return false;
  }

  /**
   * Awaited expressions that can actually execute in `fn` after `step`: walks upward from `step` through
   * each enclosing block up to `outer`, skipping mutually-exclusive `else`/`catch` siblings and
   * stopping at an unconditional `return` in the same block while still checking any enclosing
   * `finally` block.
   */
  function awaitedNodesAfter(step: ts.AwaitExpression, outer: ts.Node): ts.AwaitExpression[] {
    const later: ts.AwaitExpression[] = [];
    for (let cursor: ts.Node = step; cursor; cursor = cursor.parent) {
      if (isFunction(cursor)) {
        if (cursor === outer) break;
        continue;
      }
      const parent = cursor.parent;
      if (!parent) break;
      if (ts.isBlock(parent)) {
        const idx = parent.statements.indexOf(cursor as ts.Statement);
        let returned = false;
        for (const stmt of parent.statements.slice(idx + 1)) {
          for (const awaited of ownAwaits(stmt)) {
            later.push(awaited);
          }
          if (ts.isReturnStatement(stmt)) {
            returned = true;
            break;
          }
        }
        if (returned) {
          for (let anc: ts.Node = parent.parent; anc && !isFunction(anc); anc = anc.parent) {
            if (ts.isTryStatement(anc.parent) && anc !== anc.parent.finallyBlock && anc.parent.finallyBlock) {
              for (const awaited of ownAwaits(anc.parent.finallyBlock)) {
                later.push(awaited);
              }
            }
            cursor = anc;
          }
        }
      } else if (ts.isTryStatement(parent) && cursor !== parent.finallyBlock && parent.finallyBlock) {
        for (const awaited of ownAwaits(parent.finallyBlock)) {
          later.push(awaited);
        }
      }
    }
    return later;
  }

  const awaitedAfter = (step: ts.AwaitExpression, outer: ts.Node): string[] =>
    awaitedNodesAfter(step, outer).map(awaited => awaited.getText(source).slice(0, 80));

  const awaitsCall = (callee: string) => (node: ts.Node) =>
    ts.isAwaitExpression(node) &&
    ts.isCallExpression(node.expression) &&
    node.expression.expression.getText(source) === callee;

  it('awaits nothing in relayMessage/relayMessageInternal once the stanza is written', () => {
    // Since Baileys 7.1, `relayMessage` is a single-call forwarder to `relayMessageInternal`, which
    // writes either directly via `await sendNode(stanza)` or via `await sendWithAckTracking(stanza, ...)`.
    const relayMessage = named('relayMessage');
    expect(relayMessage.getText(source)).toMatch(/=>\s*relayMessageInternal\(/);

    const relayInternal = named('relayMessageInternal');
    const directWrites = collect(relayInternal, (node): node is ts.AwaitExpression => awaitsCall('sendNode')(node));
    const trackedWrites = collect(relayInternal, (node): node is ts.AwaitExpression =>
      awaitsCall('sendWithAckTracking')(node),
    );

    expect(directWrites.length).toBeGreaterThanOrEqual(1);
    expect(trackedWrites.length).toBeGreaterThanOrEqual(2);
    for (const write of directWrites) {
      expect((write.expression as ts.CallExpression).arguments.map(arg => arg.getText(source))).toEqual(['stanza']);
      // Baileys 7.2.0 persists sender-key-memory locally after sendNode(stanza), wrapped in a try/catch
      // that logs and swallows any error, so it can never reject a send after the stanza went out.
      const unguarded = awaitedNodesAfter(write, relayInternal).filter(
        awaited =>
          !(
            awaited.getText(source).startsWith('await authState.keys.transaction(') &&
            isSwallowedInTryCatch(awaited, relayInternal)
          ),
      );
      expect(unguarded.map(a => a.getText(source).slice(0, 80))).toEqual([]);
    }
    for (const write of trackedWrites) {
      expect((write.expression as ts.CallExpression).arguments[0]?.getText(source)).toBe('stanza');
      const unguarded = awaitedNodesAfter(write, relayInternal).filter(
        awaited =>
          !(
            awaited.getText(source).startsWith('await authState.keys.transaction(') &&
            isSwallowedInTryCatch(awaited, relayInternal)
          ),
      );
      expect(unguarded.map(a => a.getText(source).slice(0, 80))).toEqual([]);
    }

    // Only channel mutations (`mutation === true`, i.e. newsletterMutation) await `waitForAck` after
    // `sendNode(stanza)`; every other send (`!mutation`) awaits only `sending` with nothing awaited after.
    const sendWithAckTracking = named('sendWithAckTracking');
    const sendCalls = collect(
      sendWithAckTracking,
      (node): node is ts.CallExpression => ts.isCallExpression(node) && node.expression.getText(source) === 'sendNode',
    );
    expect(sendCalls.length).toBeGreaterThanOrEqual(1);
    expect(sendCalls.every(c => c.arguments.map(a => a.getText(source)).join(',') === 'stanza')).toBe(true);
    const bodyText = sendWithAckTracking.body?.getText(source) ?? '';
    expect(bodyText).toContain('await (mutation ? Promise.all([sending, waitForAck(entry)]) : sending)');
    const sendAwait = collect(sendWithAckTracking, ts.isAwaitExpression).find(a =>
      a.getText(source).includes('Promise.all([sending, waitForAck(entry)])'),
    );
    expect(sendAwait).toBeDefined();
    expect(awaitedAfter(sendAwait!, sendWithAckTracking)).toEqual([]);
  });

  it('awaits nothing throwing in sendMessage once relayMessageInternal returns', () => {
    const sendMessage = named('sendMessage');
    const relays = collect(sendMessage, (node): node is ts.AwaitExpression => awaitsCall('relayMessageInternal')(node));

    // Baileys 7.2.0 follows relayMessageInternal with `if (statusMentions.length) await sendStatusMentionNotices(...)`.
    // Verify sendStatusMentionNotices uses Promise.allSettled and never throws, and that nothing else is awaited after.
    const sendStatusMentionNotices = named('sendStatusMentionNotices');
    const mentionAwaits = ownAwaits(sendStatusMentionNotices).map(a => a.getText(source));
    expect(mentionAwaits).toHaveLength(1);
    expect(mentionAwaits[0]).toMatch(/^await Promise\.allSettled\(/);
    const mentionThrows = collect(
      sendStatusMentionNotices,
      ts.isThrowStatement,
      node => node !== sendStatusMentionNotices && isFunction(node),
    );
    expect(mentionThrows).toEqual([]);

    expect(relays.length).toBeGreaterThanOrEqual(1);
    for (const relay of relays) {
      const unexpected = awaitedAfter(relay, sendMessage).filter(
        text => text !== 'await sendStatusMentionNotices(fullMsg.key, statusMentions)',
      );
      expect(unexpected).toEqual([]);
    }
  });
});
