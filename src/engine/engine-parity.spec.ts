import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ts from 'typescript';
import { BaileysAdapter } from './adapters/baileys.adapter';
import { WhatsAppWebJsAdapter } from './adapters/whatsapp-web-js.adapter';
import {
  CURATED_CAPABILITY_EXCEPTIONS,
  engineCapabilityMatrix,
  extractInterfaceMethodsFromFile,
} from './engine-capability-matrix';

/**
 * Drift invariants for the engine capability matrix. Status and throw behaviour must agree exactly:
 * a cell is `not-available` if and only if the adapter method throws
 * EngineNotSupportedError/ChannelMediaNotSupportedError.
 *
 * The reverse direction — `not-available` implies throws — is the one that catches a "phantom
 * support" stub: an adapter method that returns null/[] for a capability it cannot deliver, so a
 * caller reads an empty result as an answer instead of the 501 it should get. Those stubs are what
 * docs/29-engine-capability-matrix.md's "0 phantom-support rows" asserts, and until this direction
 * was checked, that claim was true only by inspection — a cell could be marked `not-available`,
 * quietly stop throwing, and nothing would go red.
 *
 * Both directions now trip on any change, forcing a deliberate matrix update.
 *
 * No engine is instantiated and no Chromium/socket is opened: it reads method bodies via
 * `Class.prototype.method.toString()`, a fast hermetic structural check.
 */
const UNSUPPORTED_RE = /this\.unsupported\(|EngineNotSupportedError|ChannelMediaNotSupportedError/;

function readInterfaceMethods(): string[] {
  const interfacePath = join(__dirname, 'interfaces', 'whatsapp-engine.interface.ts');
  const program = ts.createProgram([interfacePath], {
    noLib: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    skipLibCheck: true,
  });
  const sourceFile = program.getSourceFile(interfacePath);
  if (!sourceFile) throw new Error(`Failed to parse ${interfacePath}`);
  const iface = sourceFile.statements.find(
    (stmt): stmt is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(stmt) && stmt.name.text === 'IWhatsAppEngine',
  );
  if (!iface) throw new Error(`IWhatsAppEngine not found in ${interfacePath}`);
  const checker = program.getTypeChecker();
  const names = new Set<string>();
  for (const sym of checker.getTypeAtLocation(iface).getProperties()) {
    const isMethod =
      (sym.flags & ts.SymbolFlags.Method) !== 0 ||
      Boolean(sym.valueDeclaration && ts.isMethodSignature(sym.valueDeclaration));
    if (isMethod) names.add(sym.name);
  }
  return [...names].sort();
}

describe('the interface reader sees every member', () => {
  it('extracts required, optional, and inherited methods across imported files while skipping properties and nested signatures', () => {
    const dir = mkdtempSync(join(tmpdir(), 'owa-engine-ast-'));
    try {
      writeFileSync(
        join(dir, 'sub.ts'),
        `export interface SubCapability {
          inheritedMethod(opts: { nested(): void }): Promise<void>;
          someProperty: string;
        }
`,
      );
      const entry = join(dir, 'engine.ts');
      writeFileSync(
        entry,
        `import type { SubCapability } from './sub';
        interface OtherHelper { helperCall(): void; }
        export interface IWhatsAppEngine extends SubCapability {
          probeLiveness?(): Promise<boolean>;
          getStatus(): string;
          nonMethodProp: number;
        }
`,
      );
      expect(extractInterfaceMethodsFromFile(entry)).toEqual(['getStatus', 'inheritedMethod', 'probeLiveness']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

type AdapterCtor = { prototype: Record<string, unknown> };
type AdapterKey = 'wwjs' | 'baileys';
const ADAPTERS: ReadonlyArray<[AdapterKey, AdapterCtor]> = [
  ['wwjs', WhatsAppWebJsAdapter as unknown as AdapterCtor],
  ['baileys', BaileysAdapter as unknown as AdapterCtor],
];

/**
 * Unsupported-throws that live in DELEGATE modules rather than in the adapter prototype.
 *
 * The prototype scan reads a method's own body text, so once an adapter method forwards to a
 * delegate its `EngineNotSupportedError` becomes invisible and BOTH invariants stop applying to it:
 * a genuinely unsupported method could be marked `supported` and the gate would say nothing. That is
 * not hypothetical — every wwjs unsupported-throw except a handful now lives in a `wwebjs-*` module.
 *
 * Every throw site names its own method as a string literal, so the registry is derived from those
 * literals instead of by following delegation, which would mean resolving call graphs in a spec.
 * Bucketed by filename because that is what identifies the engine: `baileys*` is Baileys, the wwjs
 * adapter and its `wwebjs-*` delegates are wwjs.
 */
const THROW_SITE_RE = /(?:new EngineNotSupportedError|this\.unsupported)\(\s*'([^']+)'/;
/** Every construction site, literal-arg or not - the fence denominator. */
const ANY_THROW_SITE_RE = /(?:new EngineNotSupportedError|this\.unsupported)\(/;

/**
 * Throw sites whose literal names a CONDITION, not a whole method: the method is supported and the
 * refusal fires only when the caller passes the named option. These must NOT flip the matrix cell
 * ('supported with a refused option' is not 'not-available'), but they stay pinned here so deleting
 * the throw without updating this list fails the fence below - the registry keys on the literal, so
 * an unlisted conditional site would otherwise register as a pseudo-method nothing reads.
 */
const CONDITIONAL_THROW_SITES: Readonly<Record<string, string>> = {
  'postStatus(groupId: whatsapp-web.js cannot post a status to a group)':
    'the status posts work on wwebjs without a groupId; WhatsApp Web has no way to post a group status',
  'postStatus(recipients: whatsapp-web.js cannot limit a status to a list of people, so leave them out)':
    'wwjs posts a status of every kind; it refuses only a request that carries recipients, because whatsapp-web.js has no way to limit a status to a list and would post it to the whole status-privacy audience of the account',
  'sendTextMessage(customPreview)':
    'wwjs sendTextMessage is supported; it refuses only when customPreview is passed, because whatsapp-web.js takes a boolean linkPreview and cannot represent a custom card',
  'revokeGroupInviteCode(no reset job on this build)':
    'wwjs revokeGroupInviteCode is supported; it answers 501 only on a WhatsApp Web build that exports the invite reset job from neither WAWebGroupInviteJob nor WAWebGroupQueryJob, or that lacks the WAWebWidFactory.createWid the job takes its id from',
  'getGroupInviteCode(no invite code job on this build)':
    'wwjs getGroupInviteCode is supported; it answers 501 only on a WhatsApp Web build that has no WAWebMexFetchGroupInviteCodeJob job, where whatsapp-web.js getInviteCode cannot read the code either',
  'deleteGroupPicture(no picture delete job on this build)':
    'wwjs deleteGroupPicture is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebContactProfilePicThumbBridge.requestDeletePicture or the WAWebWidFactory.createWid it takes its id from',
  'deleteProfilePicture(no picture delete job on this build)':
    'wwjs deleteProfilePicture is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebContactProfilePicThumbBridge.requestDeletePicture or the WAWebWidFactory.createWid it takes its id from, which whatsapp-web.js deleteProfilePicture reads as well',
  'setGroupSubject(no write job on this build)':
    'wwjs setGroupSubject is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebWidFactory.createWid or WAWebGroupModifyInfoJob.setGroupSubject, which whatsapp-web.js setSubject reads as well',
  'setGroupDescription(no write job on this build)':
    'wwjs setGroupDescription is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebWidFactory.createWid, WARandomHex.randomHex or WAWebGroupModifyInfoJob.setGroupDescription, which whatsapp-web.js setDescription reads as well',
  'leaveGroup(no write job on this build)':
    'wwjs leaveGroup is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebWidFactory.createWid or WAWebExitGroupAction, whose sendExitGroup whatsapp-web.js leave calls as well',
  'setGroupPicture(no write job on this build)':
    'wwjs setGroupPicture is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebWidFactory.createWid, the ProfilePicThumb collection or WAWebContactProfilePicThumbBridge.sendSetPicture, which whatsapp-web.js setPicture reads as well',
  'setGroupMessagesAdminsOnly(no write job on this build)':
    'wwjs setGroupMessagesAdminsOnly is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebWidFactory.createWid or WAWebSetPropertyGroupAction.setGroupProperty, which whatsapp-web.js setMessagesAdminsOnly reads as well',
  'setGroupInfoAdminsOnly(no write job on this build)':
    'wwjs setGroupInfoAdminsOnly is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebWidFactory.createWid or WAWebSetPropertyGroupAction.setGroupProperty, which whatsapp-web.js setInfoAdminsOnly reads as well',
  'setGroupMemberAddMode(no write job on this build)':
    'wwjs setGroupMemberAddMode is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebWidFactory.createWid or WAWebSetPropertyGroupAction.setGroupProperty, which whatsapp-web.js setAddMembersAdminsOnly reads as well',
  'setProfilePicture(no write job on this build)':
    'wwjs setProfilePicture is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebWidFactory.createWid, the ProfilePicThumb collection or WAWebContactProfilePicThumbBridge.sendSetPicture, which whatsapp-web.js setProfilePicture reads as well',
  'getGroupJoinInfo(no invite preview job on this build)':
    'wwjs getGroupJoinInfo is supported; it answers 501 only on a WhatsApp Web build whose WAWebGroupQueryJob has no queryGroupInvite, which whatsapp-web.js getInviteInfo calls',
  'createGroup(no create job on this build)':
    'wwjs createGroup is supported; it answers 501 only on a WhatsApp Web build that has no WAWebGroupCreateJob.createGroup, neither at rest nor once WAWebNewGroupFlowLoadable has loaded, or that lacks WAWebWidFactory.createWid or WAWebQueryExistsJob.queryWidExists, which whatsapp-web.js createGroup calls',
  'addParticipants(no add request on this build)':
    'wwjs addParticipants is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebGroupModifyParticipantsJob.addGroupParticipants, or the id, number lookup or group refresh functions the request needs',
  'removeParticipants(no member action on this build)':
    'wwjs removeParticipants is supported; it answers 501 only on a WhatsApp Web build whose WAWebModifyParticipantsGroupAction has no removeParticipants, which whatsapp-web.js removeParticipants calls',
  'promoteParticipants(no member action on this build)':
    'wwjs promoteParticipants is supported; it answers 501 only on a WhatsApp Web build whose WAWebModifyParticipantsGroupAction has no promoteParticipants, which whatsapp-web.js promoteParticipants calls',
  'demoteParticipants(no member action on this build)':
    'wwjs demoteParticipants is supported; it answers 501 only on a WhatsApp Web build whose WAWebModifyParticipantsGroupAction has no demoteParticipants, which whatsapp-web.js demoteParticipants calls',
  'approveGroupMembershipRequests(no request action on this build)':
    'wwjs approveGroupMembershipRequests is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebGroupMembershipRequestsActionJob.membershipApprovalRequestAction, the list of pending requests, or the id, number lookup or group refresh functions the request needs',
  'rejectGroupMembershipRequests(no request action on this build)':
    'wwjs rejectGroupMembershipRequests is supported; it answers 501 only on a WhatsApp Web build that lacks WAWebGroupMembershipRequestsActionJob.membershipApprovalRequestAction, the list of pending requests, or the id, number lookup or group refresh functions the request needs',
  'forwardMessage(no forward action on this build)':
    'wwjs forwardMessage is supported; it answers 501 only on a WhatsApp Web build that has no WAWebChatForwardMessage.forwardMessages, neither at rest nor once WAWebForwardMessageFlowLoadable has loaded, which whatsapp-web.js Message.forward calls',
  'createCallLink(no call link action on this build)':
    'wwjs createCallLink is supported; it answers 501 only on a WhatsApp Web build that has no WAWebGenerateEventCallLink.createEventCallLink, neither at rest nor once the screen of WAWebEventsCreateEventModalFlowLoadable has loaded, which whatsapp-web.js createCallLink calls',
  'setProfileName(no name action on this build)':
    'wwjs setProfileName is supported; it answers 501 only on a WhatsApp Web build that has no WAWebSetPushnameConnAction.setPushname, neither at rest nor once the screen of WAWebProfileDrawerLoadable has loaded, which whatsapp-web.js setDisplayName calls',
  'deleteStatus(no revoke action on this build)':
    'wwjs deleteStatus is supported; it answers 501 only on a WhatsApp Web build that has no WAWebRevokeStatusAction.sendStatusRevokeMsgAction, neither at rest nor once the screen of WAWebStatusDrawerFlowLoadable has loaded, which whatsapp-web.js revokeStatusMessage calls',
  'deleteStatus(no record of receivers on this build)':
    'wwjs deleteStatus is supported; it answers 501 only for a status posted before the session was linked, on a WhatsApp Web build that has no WAWebStatusDBMessageInfo.updatePeerStatusReceiptInfo to record whom the revoke goes to',
  'joinGroupViaInviteCode(no join job on this build)':
    'wwjs joinGroupViaInviteCode is supported; it answers 501 only on a WhatsApp Web build that has no WAWebGroupInviteJob.joinGroupViaInvite, which whatsapp-web.js acceptInvite calls',
  'pinMessage(no compatible pin sender on this build)':
    'wwjs pinMessage is supported; it answers 501 only on a WhatsApp Web build whose WAWebSendPinMessageAction.sendPinInChatMsg takes neither one options object nor the positional arguments whatsapp-web.js passes, or that lacks the enum, the option mapper or the message collection the call needs',
  'unpinMessage(no compatible pin sender on this build)':
    'wwjs unpinMessage is supported; it answers 501 only on a WhatsApp Web build whose WAWebSendPinMessageAction.sendPinInChatMsg takes neither one options object nor the positional arguments whatsapp-web.js passes, or that lacks the enum or the message collection the call needs',
  'setProfileStatus(no status setter on this build)':
    'wwjs setProfileStatus is supported; it answers 501 only on a WhatsApp Web build whose WAWebContactStatusBridge no longer exports setMyStatus, which Client.setStatus calls',
  'votePoll(a poll outside a one-to-one chat or a group)':
    'baileys votePoll is supported; it answers 501 only for a poll in a channel, a status or a broadcast list, because the library builds a vote for a one-to-one chat or a group alone',
};

function readDelegateThrows(): Record<string, Set<string>> {
  const registry: Record<string, Set<string>> = { wwjs: new Set(), baileys: new Set() };
  for (const file of adapterFiles()) {
    for (const method of throwsIn(file)) {
      if (method in CONDITIONAL_THROW_SITES) continue;
      for (const engine of enginesForFile(file)) registry[engine].add(method);
    }
  }
  return registry;
}

/** Adapter modules, spec files excluded — the same set both the scan and its guard below read. */
function adapterFiles(): string[] {
  return readdirSync(join(__dirname, 'adapters')).filter(f => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
}

/** The engine a filename names, or undefined when it carries no engine prefix at all. */
function prefixEngine(file: string): AdapterKey | undefined {
  if (file.startsWith('baileys')) return 'baileys';
  if (file.startsWith('wwebjs-') || file.startsWith('whatsapp-web-js')) return 'wwjs';
  return undefined;
}

/**
 * Adapter modules whose filename names no engine, read off the import graph rather than the name.
 * `safe-link-preview.ts` is reached only from baileys-messaging.ts, so the `else wwjs` default this
 * replaces already credited it to the wrong engine; `chromium-profile-hygiene.ts` is reached only
 * from the wwjs adapter, so for that one the old default happened to be right.
 *
 * `'shared'` marks a module BOTH adapters import. It is not an attribution — it is the statement
 * that no correct attribution exists. Crediting such a file to both engines would make the invariant
 * demand `not-available` on the engine that never refuses; crediting it to neither would make the
 * invariant demand `supported` on the engine that does. Both directions press a false cell into the
 * matrix, which is the failure this whole scan exists to prevent, so a throw in a shared module is
 * refused outright by `shared modules carry no unsupported-throw` below.
 *
 * None of these files throws today, so the registry is byte-identical to the prefix-only scan.
 */
const SHARED = 'shared' as const;
const UNPREFIXED_FILE_ENGINES: Record<string, readonly AdapterKey[] | typeof SHARED> = {
  'chromium-profile-hygiene.ts': ['wwjs'],
  'engine-patch-status.ts': SHARED,
  'inbound-media-cap.ts': SHARED,
  'message-mapper.ts': SHARED,
  'participant-outcomes.ts': SHARED,
  'safe-link-preview.ts': ['baileys'],
  'vcard.ts': SHARED,
};

function enginesForFile(file: string): readonly AdapterKey[] {
  const prefix = prefixEngine(file);
  if (prefix) return [prefix];
  const declared = UNPREFIXED_FILE_ENGINES[file];
  return declared === undefined || declared === SHARED ? [] : declared;
}

/** Modules both adapters import, where a refusal cannot be attributed to one engine. */
const SHARED_FILES = Object.entries(UNPREFIXED_FILE_ENGINES)
  .filter(([, engines]) => engines === SHARED)
  .map(([file]) => file);

/** Method names an adapter file refuses by literal, in file order. */
function throwsIn(file: string): string[] {
  const src = readFileSync(join(__dirname, 'adapters', file), 'utf8');
  // A fresh regex per call: matchAll requires the global flag, and a shared /g regex keeps lastIndex between
  // calls, so reusing the instance would silently skip matches on every other file.
  return [...src.matchAll(new RegExp(THROW_SITE_RE.source, 'g'))].map(m => m[1]);
}

const DELEGATE_THROWS = readDelegateThrows();
const UNPREFIXED_FILES = adapterFiles().filter(f => prefixEngine(f) === undefined);

function liveThrows(adapter: AdapterCtor, method: string, engine: string): boolean {
  if (DELEGATE_THROWS[engine].has(method)) return true;
  const fn = adapter.prototype[method];
  if (typeof fn !== 'function') return true; // missing method = effectively unavailable
  return UNSUPPORTED_RE.test(String(fn));
}

describe('engine capability matrix — drift invariants', () => {
  const methods = readInterfaceMethods();
  const matrix = engineCapabilityMatrix();
  const matrixKeys = Object.keys(matrix).sort();

  // Guard against a pattern that silently stops matching: an empty registry would make the widened
  // scan collapse back to the prototype-only one without a single test turning red.
  it('the delegate throw registry actually found the delegated throws', () => {
    expect(DELEGATE_THROWS.wwjs.size).toBeGreaterThanOrEqual(5);
    // Known-positive: getCatalog's throw lives in wwebjs-catalog.ts, not in the adapter prototype.
    expect(DELEGATE_THROWS.wwjs.has('getCatalog')).toBe(true);
    // Indexed rather than dotted so the unbound-method rule does not fire: this reads the body TEXT,
    // it never calls the method.
    const body = String((WhatsAppWebJsAdapter.prototype as unknown as Record<string, unknown>)['getCatalog']);
    expect(body).not.toMatch(UNSUPPORTED_RE);
  });

  // Guard the guard, in both directions. The right-hand side is the files that carry no engine
  // prefix today, so a scan that stopped seeing the directory would report an empty left side and
  // fail here rather than pass vacuously. A NEW unprefixed adapter file appears on the left and names
  // itself — attribute it in UNPREFIXED_FILE_ENGINES or give it an engine prefix — and an entry left
  // behind by a rename or deletion is caught the same way from the other side.
  // A construction site the literal registry cannot see (template literal, variable argument,
  // anything but a plain single-quoted string) is invisible to BOTH invariants while still
  // refusing at runtime. And a literal that names a CONDITION rather than a method registers as a
  // pseudo-method no assertion reads. This fence counts every construction site in every adapter
  // file and requires each to be exactly one of: a literal naming a real interface method, a
  // conditional site listed above, or the single variable-argument site in the unsupported() helper.
  it('every EngineNotSupportedError construction site is literal-arg, a method name, and registered', () => {
    const interfaceMethods = new Set(readInterfaceMethods());
    const exemptHelperBody = /private unsupported\(method: string\)[\s\S]*?new EngineNotSupportedError\(method\)/;
    for (const file of adapterFiles()) {
      const src = readFileSync(join(__dirname, 'adapters', file), 'utf8');
      const all = [...src.matchAll(new RegExp(ANY_THROW_SITE_RE.source, 'g'))];
      const literal = [...src.matchAll(new RegExp(THROW_SITE_RE.source, 'g'))].map(m => m[1]);
      for (const name of literal) {
        if (name in CONDITIONAL_THROW_SITES) continue;
        if (!interfaceMethods.has(name)) {
          throw new Error(
            `throw site '${name}' in ${file} names no interface method: it is a conditional refusal ` +
              '(list it in CONDITIONAL_THROW_SITES) or a name typo (name the method it refuses)',
          );
        }
      }
      const nonLiteral = all.length - literal.length;
      const hasHelper = exemptHelperBody.test(src);
      if (nonLiteral !== (hasHelper ? 1 : 0)) {
        throw new Error(
          `${file}: ${nonLiteral} non-literal construction site(s) (expected ${hasHelper ? 1 : 0}) - ` +
            'a template-literal or variable-argument EngineNotSupportedError escapes the registry',
        );
      }
    }
    // Reverse direction: a conditional entry whose throw site no longer exists is stale.
    const allLiterals = new Set(
      adapterFiles().flatMap(file =>
        [
          ...readFileSync(join(__dirname, 'adapters', file), 'utf8').matchAll(new RegExp(THROW_SITE_RE.source, 'g')),
        ].map(m => m[1]),
      ),
    );
    const stale = Object.keys(CONDITIONAL_THROW_SITES).filter(name => !allLiterals.has(name));
    expect(stale).toEqual([]);
  });

  it('every adapter file is attributed to an engine', () => {
    expect([...UNPREFIXED_FILES].sort()).toEqual(Object.keys(UNPREFIXED_FILE_ENGINES).sort());
  });

  // The other half of the same problem. Attribution fixes files the prefix rule could not name; this
  // fixes files that CANNOT be named, because both adapters import them. There is no safe default:
  // credit a shared module's refusal to both engines and the invariant demands `not-available` from
  // the engine that never refuses; credit it to neither and it demands `supported` from the engine
  // that does. Either way a false cell gets pressed into the matrix — the exact outcome this scan
  // exists to prevent — so the throw is refused where it stands, with the fix named.
  it('shared modules carry no unsupported-throw', () => {
    expect(SHARED_FILES.length).toBeGreaterThanOrEqual(3); // non-vacuous: the shared set was read
    const offenders = SHARED_FILES.filter(file => throwsIn(file).length > 0);
    // Fix: move the throw into that engine's own delegate (`baileys-*.ts` / `wwebjs-*.ts`) and call
    // the shared helper from there, so the refusal carries an engine and this scan can see it.
    expect(offenders).toEqual([]);
  });

  // The matrix is a DERIVED value: engine-capability-matrix.ts walks this same interface file with
  // its own copy of MEMBER_RE and merges the curated exceptions on top. This check is therefore the
  // binding between the two readers — if the module's copy drifted from the spec's, the derived
  // keys and the inventory read here would disagree and this test would fail.
  it('matrix keys exactly match the interface methods (no missing, no stale)', () => {
    const missing = methods.filter(m => !(m in matrix));
    const stale = matrixKeys.filter(k => !methods.includes(k));
    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  // The derivation reads an exception only for a name found on the interface, so a curated entry
  // whose method was renamed or removed would otherwise vanish without a signal — exactly the
  // silent drop this fence exists to prevent: the row's rootCause/evidence knowledge must be
  // re-homed deliberately, not lost.
  it('curated exceptions name interface methods (no stale curation)', () => {
    const curated = Object.keys(CURATED_CAPABILITY_EXCEPTIONS);
    // Non-vacuous: an emptied table passes the filter below trivially, while every not-available
    // cell would quietly become the supported/supported default.
    expect(curated.length).toBeGreaterThan(0);
    expect(curated.filter(k => !methods.includes(k))).toEqual([]);
  });

  it.each(methods)('%s: throws ⇔ not-available', method => {
    const entry = matrix[method];
    for (const [adapter, ctor] of ADAPTERS) {
      const throws = liveThrows(ctor, method, adapter);
      const status = entry[adapter].status;
      // A `not-available` cell that does not throw is a phantom stub: the caller gets an empty
      // answer where the contract promises a 501.
      expect({ method, adapter, throws }).toEqual({ method, adapter, throws: status === 'not-available' });
    }
  });
});
