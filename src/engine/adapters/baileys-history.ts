import { randomBytes } from 'crypto';
import { parseWaId } from '../identity/wa-id';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type {
  Chat,
  Contact as BaileysContact,
  PendingScheduledMessage,
  WAMessage,
  WAMessageKey,
  WASocket,
  proto,
} from '@whiskeysockets/baileys';
import { EngineEventCallbacks, IncomingMessage, MessageType } from '../interfaces/whatsapp-engine.interface';
import {
  buildIncomingMessageFromBaileys,
  contentTypeOf,
  extractBaileysBody,
  extractBaileysButtonReply,
  extractBaileysButtons,
  extractBaileysCommerce,
  extractBaileysAlbum,
  extractBaileysHdCopy,
  extractBaileysContext,
  extractBaileysPoll,
  hasNoContentOfItsOwn,
  isBaileysCatalogShare,
  keyParticipant,
  mapBaileysStatus,
  normalizeBaileysContent,
} from './baileys-message-mapper';
import { hasBaileysFile, omittedFile } from './baileys-inbound-media';
import { BAILEYS_QUERY_BUDGET_MS, withQueryDeadline } from './baileys-query-deadline';
import { isDroppedEphemeral } from './inbound-media-cap';
import { parseBaileysNumber } from './baileys-number';
import { type ScheduledMessageCache } from './baileys-auth-store';
import { type createLogger } from '../../common/services/logger.service';

/**
 * History-sync machinery extracted from BaileysAdapter: the bulk `messaging-history.set`
 * capture and the post-connect name hydration. The adapter's lifecycle calls these methods
 * directly and injects this narrow host surface via closures, so the delegate never touches
 * lifecycle state directly.
 */
export interface BaileysHistoryHost {
  /** Socket handle for the post-connect hydration calls (fired on connection 'open'). */
  getSocket(): WASocket;
  readonly logger: ReturnType<typeof createLogger>;
  toNeutralJid(jid: string): string;
  findPersistedLidPhone?(jid: string): Promise<string | null>;
  chatTwins?(jid: string): string[];
  normalizedSelfJid(): string;
  /** Lazily loaded @whiskeysockets/baileys module (ESM-only; loaded on first connect, not at boot). */
  loadLib(): Promise<typeof BaileysLib>;
  /**
   * Seed the chat's last-message preview + sort time from a history/live message. `withhold` keeps its text out of the
   * preview, for a message the session drops (see isDroppedEphemeral).
   */
  recordMessage(msg: WAMessage, type?: MessageType, order?: number, withhold?: boolean): void;
  recordMessageEdit(
    chatId: string,
    messageId: string,
    text: string,
    type?: MessageType,
    accept?: (key: WAMessageKey) => boolean,
  ): void;
  applyHistoryRevoke(target: WAMessageKey, envelope: WAMessageKey): Promise<WAMessageKey | undefined>;
  upsertContacts(records: Partial<BaileysContact>[]): void;
  upsertChats(records: Partial<Chat>[]): void;
  /**
   * How many saved contacts the in-memory session store currently holds. Reported alongside the
   * address-book restore so a log line says what the pull was worth; it does not decide whether the
   * pull happens, because a partial address book counts as plenty (see restoreAddressbookSnapshot).
   */
  contactCount(): number;
  /** The chat's cached disappearing-messages timer extraction (`msg.ephemeralDuration` primary). */
  extractEphemeralDuration(msg: WAMessage): number | undefined;
  /** The currently-registered onHistoryMessages callback, if any (assigned at initialize()). */
  getOnHistoryMessages(): EngineEventCallbacks['onHistoryMessages'];
  /** Where Baileys keeps the messages that wait for their scheduled time. */
  getScheduledMessages?(): ScheduledMessageCache;
  /** When WhatsApp linked this device, epoch ms, when that is known. */
  getLinkedAt?(): number | undefined;
  getStoredWriteGeneration?(): number;
}

export { parseBaileysNumber };

/**
 * Timestamp shapes produced by Baileys protobuf messages and JSON/BufferJSON round-trips:
 * plain numbers, decimal strings, `Long` instances (`.toNumber()`), and plain `{ low, high, unsigned }`
 * objects left when a `Long` is serialized without `.toNumber()` (e.g. placeholder-resent messages).
 */
export type BaileysTimestamp =
  number | string | { toNumber(): number } | { low: number; high: number; unsigned?: boolean } | null | undefined;

/**
 * Normalize a Baileys timestamp (`number`, decimal `string`, `Long`, or plain `{ low, high, unsigned }`
 * object from a JSON/BufferJSON round-trip) to unix seconds.
 *
 * Never answers NaN or Infinity, from any arm: a timestamp is not worth failing an operation over,
 * but a non-finite one poisons every arithmetic consumer downstream and would reach the wire. An
 * absent or unusable value falls back to `fallback` when provided, or current unix seconds otherwise.
 */
export function toUnixSeconds(ts: BaileysTimestamp, fallback?: number): number {
  const parsed = parseBaileysNumber(ts);
  if (parsed !== undefined) return parsed;
  return fallback !== undefined ? fallback : Math.floor(Date.now() / 1000);
}

/**
 * The key a history revoke is judged against when neither its chunk nor the store holds the message it names.
 * The revoker's client writes that key from its own side (Baileys flips it for a live revoke), so only the
 * account's own revoke reads as is. A contact's `fromMe` in a 1:1 chat can only be their own message there. In a
 * group, a member's `fromMe` is their own message, and a key that names the account as participant is the
 * account's message deleted by an admin.
 *
 * Nothing in a key says which side wrote it, so this rests on that reading. Were a group key ever written from the
 * account's side, an admin's delete of the account's message arriving before the message would be stored as a
 * deleted message of the admin (with no text, the account's copy losing its id), and one arriving after it would
 * leave the message as it was. A member can also forge a delete keyed `fromMe` that names someone else's message: it
 * clears that member's stored message when it comes after the message, and when it comes first it is stored as a
 * deleted message of the sender under that id, so the real message never lands. A delete keyed as an admin's, with
 * the other member as participant, already did both, since history deletes are not checked against the roster, so
 * the reach is not wider.
 */
function revokeFallbackKey(
  target: WAMessageKey,
  envelope: WAMessageKey,
  isSelf: (jid: string | null | undefined) => boolean,
): WAMessageKey {
  const remoteJid = target.remoteJid ?? envelope.remoteJid;
  const kind = parseWaId(envelope.remoteJid ?? '').kind;
  if (envelope.fromMe !== true && kind === 'group') {
    if (target.fromMe === true) {
      const { participant, participantAlt } = envelope;
      return { remoteJid, fromMe: false, participant, participantAlt, id: target.id };
    }
    if (isSelf(target.participant) || isSelf(target.participantAlt)) return { remoteJid, fromMe: true, id: target.id };
  }
  if (envelope.fromMe === true || target.fromMe !== true) return { ...target, remoteJid };
  if (kind !== 'user' && kind !== 'lid') return { id: target.id };
  return { remoteJid: envelope.remoteJid, remoteJidAlt: envelope.remoteJidAlt, fromMe: false, id: target.id };
}

/** How far the gateway's clock may run behind WhatsApp's, for a message just sent not to be taken for one to come. */
const SCHEDULE_CLOCK_MARGIN_MS = 60_000;

/** Wire values of `proto.WebMessageInfo.StubType.REVOKE` and `ADMIN_REVOKE`: the mark of a deleted message. */
const REVOKED_STUB_TYPES = [1, 132] as WAMessage['messageStubType'][];

/**
 * The key of the message a history record says was deleted: named by a delete itself, or by the mark the phone files in
 * place of the message, under another id. A mark that names none is what the library's event buffer makes of a message
 * whose delete came in the same flush; the delete follows as a message of its own.
 */
function historyRevokeTarget(b: typeof BaileysLib, msg: WAMessage): WAMessageKey | undefined {
  const protocol = normalizeBaileysContent(msg.message, b.normalizeMessageContent)?.protocolMessage;
  if (protocol?.key && protocol.type === b.proto.Message.ProtocolMessage.Type.REVOKE) return protocol.key;
  if (!REVOKED_STUB_TYPES.includes(msg.messageStubType)) return undefined;
  const [id] = (msg.messageStubParameters as string[] | null | undefined) ?? [];
  return { ...msg.key, id };
}

/**
 * The message an edit in the history stands for, undefined for any other record. The phone files a message edited before
 * the link as its last edit: under that edit's id, dated as the message, holding the whole message as it reads now. Only
 * the id is taken from the key inside, which a contact's client writes from its own side. What ties a photo to its album
 * can be on the edit alone.
 */
function editedHistoryMessage(b: typeof BaileysLib, msg: WAMessage): WAMessage | undefined {
  const content = normalizeBaileysContent(msg.message, b.normalizeMessageContent);
  const edit = content?.protocolMessage;
  if (!edit?.key?.id || !edit.editedMessage) return undefined;
  const messageContextInfo = { ...content?.messageContextInfo, ...edit.editedMessage.messageContextInfo };
  return { ...msg, key: { ...msg.key, id: edit.key.id }, message: { ...edit.editedMessage, messageContextInfo } };
}

/** The content of a history record with the record's disappearing timer, which a live message carries inside. */
function timedContent(b: typeof BaileysLib, msg: WAMessage): proto.IMessage {
  const content = normalizeBaileysContent(msg.message, b.normalizeMessageContent) ?? {};
  const type = contentTypeOf(content, b.getContentType) as keyof proto.IMessage | undefined;
  if (!type || !msg.ephemeralDuration) return content;
  const { conversation, ...rest } = content;
  const node = (conversation ? { text: conversation } : content[type]) as { contextInfo?: proto.IContextInfo };
  const contextInfo = { ...node.contextInfo, expiration: msg.ephemeralDuration };
  return { ...rest, [conversation ? 'extendedTextMessage' : type]: { ...node, contextInfo } };
}

export class BaileysHistory {
  private static readonly TRACKED_LID_MESSAGES_LIMIT = 2_000;
  private readonly lidByMessageId = new Map<string, { chatId: string; fromMe: boolean }>();
  /** The scheduled messages Baileys was given, by reveal key: a later chunk holds some again, however they ended. */
  private readonly scheduledGiven = new Set<string>();

  constructor(private readonly host: BaileysHistoryHost) {}

  private rememberLidMessage(id: string, chatId: string, fromMe: boolean): void {
    this.lidByMessageId.delete(id);
    this.lidByMessageId.set(id, { chatId, fromMe });
    if (this.lidByMessageId.size > BaileysHistory.TRACKED_LID_MESSAGES_LIMIT) {
      const [oldest] = this.lidByMessageId.keys();
      if (oldest !== undefined) this.lidByMessageId.delete(oldest);
    }
  }

  /**
   * Whether the address-book snapshot has been pulled for this engine instance.
   *
   * One pull per process is what the in-memory contact store needs: it is empty at construction and
   * dies with the process, so every later reconnect on the same instance would re-download the whole
   * contact collection for a store that already holds it.
   */
  private addressbookRestored = false;

  /** Post-connect socket handle (hydrateNames runs on connection 'open'). */
  private sock(): WASocket {
    return this.host.getSocket();
  }

  /**
   * Persist the bulk history Baileys pushes on connect (`messaging-history.set`) - the only
   * pre-connection history source. Maps each message media-free and hands the batch to the dispatch-free
   * `onHistoryMessages` callback, harvesting `pushName` into contacts on the way (history `contacts`
   * carry no names) and seeding each chat's last-message preview.
   */
  async captureHistoryMessages(messages: WAMessage[]): Promise<void> {
    if (!messages.length) {
      return;
    }
    const generation = this.host.getStoredWriteGeneration?.();
    const current = (): boolean => generation === this.host.getStoredWriteGeneration?.();
    const b = await this.host.loadLib();
    if (!current()) return;
    const syncContacts = process.env.BAILEYS_SYNC_CONTACTS !== 'false';
    const nameUpdates: { id: string; notify: string }[] = [];
    const mapped: IncomingMessage[] = [];
    const revokes: { message: WAMessage; target: WAMessageKey }[] = [];
    // An id can name messages of different chats: each mapped message keeps its own source, and a revoke is
    // matched with the message of its own chat.
    const sources = new Map<IncomingMessage, WAMessage>();
    const targets = new Map<string, WAMessage[]>();
    for (const record of messages) {
      const edited = editedHistoryMessage(b, record);
      let msg = edited ?? record;
      if (msg.key?.id) targets.set(msg.key.id, [...(targets.get(msg.key.id) ?? []), msg]);
      if (syncContacts && msg.key?.fromMe !== true && msg.pushName) {
        const sender = keyParticipant(msg.key ?? {}) ?? msg.key?.remoteJid;
        if (sender) {
          nameUpdates.push({ id: sender, notify: msg.pushName });
        }
      }
      if (msg.scheduledMessageMetadata || msg.message?.conditionalRevealMessage) {
        const due = await this.keepUntilDue(b, msg);
        if (!current()) return;
        if (!due) continue;
        msg = due;
      }
      const incoming = this.mapHistoryMessage(b, msg);
      if (incoming) {
        if (edited) incoming.edited = true;
        mapped.push(incoming);
        sources.set(incoming, msg);
      } else if (msg.key?.remoteJid) {
        const target = historyRevokeTarget(b, msg);
        if (target?.id) revokes.push({ message: msg, target });
      }
    }
    // Targets can precede or follow their revokes, including across separate history chunks.
    const crossFormRevokes: { confirmedKey: string; extra: IncomingMessage }[] = [];
    const self = this.host.toNeutralJid(this.host.normalizedSelfJid());
    const isSelf = (jid: string | null | undefined): boolean => !!jid && !!self && this.host.toNeutralJid(jid) === self;
    for (const { message, target } of revokes) {
      const sameId = targets.get(target.id!) ?? [];
      const chat = this.host.toNeutralJid(message.key.remoteJid!);
      // None in the revoke's chat: the last one, as before, which the chat check then refuses.
      const original =
        sameId.find(msg => !!msg.key.remoteJid && this.host.toNeutralJid(msg.key.remoteJid) === chat) ?? sameId.at(-1);
      const key = await this.host.applyHistoryRevoke(
        original?.key ?? revokeFallbackKey(target, message.key, isSelf),
        message.key,
      );
      if (!current()) return;
      if (!key?.remoteJid) continue;
      const timestamp = toUnixSeconds(original?.messageTimestamp ?? message.messageTimestamp);
      const cleared = this.revokedMessage(key, timestamp);
      // For the sink, which leaves no row of a disappearing message while those are not stored.
      cleared.ephemeralDuration = this.host.extractEphemeralDuration(original ?? message);
      mapped.push(cleared);
      // A mark holds the place of the message in the chat, where a delete has one of its own.
      if (message.messageStubType) sources.set(cleared, { ...message, key });
      const confirmedKey = JSON.stringify([cleared.id, cleared.chatId, cleared.fromMe]);
      for (const remoteJid of [key.remoteJid, message.key.remoteJid]) {
        if (!remoteJid) continue;
        const extra = this.revokedMessage({ ...key, remoteJid }, timestamp);
        if (extra.chatId !== cleared.chatId) crossFormRevokes.push({ confirmedKey, extra });
      }
    }
    if (nameUpdates.length) {
      this.host.upsertContacts(nameUpdates);
    }
    if (mapped.length) {
      const storedRevokes = await this.host.getOnHistoryMessages()?.(mapped);
      if (!current()) return;
      const baseRevoked = (storedRevokes ?? mapped).filter(m => m.type === 'revoked');
      const confirmedKeys = new Set(baseRevoked.map(m => JSON.stringify([m.id, m.chatId, m.fromMe])));
      const revoked: IncomingMessage[] = [];
      const revokedKeys = new Set<string>();
      for (const m of [
        ...baseRevoked,
        ...crossFormRevokes.filter(r => confirmedKeys.has(r.confirmedKey)).map(r => r.extra),
      ]) {
        const revokeKey = JSON.stringify([m.id, m.chatId, m.fromMe]);
        if (revokedKeys.has(revokeKey)) continue;
        revokedKeys.add(revokeKey);
        revoked.push(m);
      }
      for (const incoming of mapped) {
        const original = sources.get(incoming);
        const deleted = revokedKeys.has(JSON.stringify([incoming.id, incoming.chatId, incoming.fromMe]));
        if (!original || (incoming.type === 'revoked' && !deleted)) continue;
        if (parseWaId(incoming.chatId).kind === 'lid') {
          this.rememberLidMessage(incoming.id, incoming.chatId, incoming.fromMe);
        }
        // History has no observed order: equal-time messages keep the first one met, and give way to a live one.
        this.host.recordMessage(original, deleted ? 'revoked' : incoming.type, 0, isDroppedEphemeral(incoming));
      }
      for (const m of revoked) {
        const kind = parseWaId(m.chatId).kind;
        if (kind === 'lid') {
          this.host.recordMessageEdit(m.chatId, m.id, '', 'revoked');
          const phone = await this.host.findPersistedLidPhone?.(m.chatId).catch(() => null);
          if (!current()) return;
          if (phone) this.host.recordMessageEdit(`${phone}@s.whatsapp.net`, m.id, '', 'revoked');
        } else if (kind === 'user') {
          const tracked = this.lidByMessageId.get(m.id);
          const candidateLids = new Set([
            ...(tracked && tracked.fromMe === m.fromMe ? [tracked.chatId] : []),
            ...(this.host.chatTwins?.(m.chatId) ?? []).filter(jid => parseWaId(jid).kind === 'lid'),
          ]);
          this.host.recordMessageEdit(m.chatId, m.id, '', 'revoked', key => {
            if (key.remoteJid && parseWaId(key.remoteJid).kind === 'lid') {
              if ((key.fromMe === true) === m.fromMe) candidateLids.add(key.remoteJid);
              return false;
            }
            return true;
          });
          for (const lidChatId of candidateLids) {
            const phone = await this.host.findPersistedLidPhone?.(lidChatId).catch(() => null);
            if (!current()) return;
            if (phone && `${phone}@c.us` === this.host.toNeutralJid(m.chatId)) {
              this.host.recordMessageEdit(lidChatId, m.id, '', 'revoked', key => (key.fromMe === true) === m.fromMe);
            }
          }
        } else {
          this.host.recordMessageEdit(m.chatId, m.id, '', 'revoked');
        }
      }
    }
  }

  /**
   * Hands a message that still waits for its scheduled time to Baileys, as if it had come live: the history holds a
   * contact's sealed, and the account's own in the clear with the key it was sealed with. Baileys reports it when its
   * key comes or WhatsApp says that it was sent, and drops it when it is cancelled. That can happen between the link and
   * this chunk, when Baileys does not hold the message yet, so such a one is reported here. Answers the message itself
   * when it is one of the history: sent before the link, or not to be kept.
   */
  private async keepUntilDue(b: typeof BaileysLib, msg: WAMessage): Promise<WAMessage | undefined> {
    const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
    const { revealKeyId, revealKey, scheduledTime } = msg.scheduledMessageMetadata ?? {};
    const scheduledTimestamp = toUnixSeconds(scheduledTime, 0);
    const store = this.host.getScheduledMessages?.();
    let sealed = msg.message?.conditionalRevealMessage;
    try {
      if (msg.key.fromMe) {
        if (!revealKeyId || !revealKey) return msg;
        if (scheduledTimestamp * 1000 <= (this.host.getLinkedAt?.() ?? Date.now())) return msg;
        const encIv = randomBytes(12);
        const content = b.proto.Message.encode(timedContent(b, msg)).finish();
        sealed = { revealKeyId, encIv, encPayload: b.aesEncryptGCM(content, revealKey, encIv, new Uint8Array(0)) };
      }
      if (!store || !sealed?.revealKeyId || !sealed.encIv || !sealed.encPayload) return msg;
      const id = sealed.revealKeyId;
      if (this.scheduledGiven.has(id) || (await store.read(b.cancelledScheduledMessageCacheKey(id)))) return undefined;
      const secret = msg.message?.messageContextInfo?.messageSecret ?? msg.messageSecret;
      if (msg.key.fromMe && revealKey && scheduledTimestamp * 1000 <= Date.now() + SCHEDULE_CLOCK_MARGIN_MS) {
        await this.reportDue(msg, b.decryptConditionalRevealMessage(sealed, revealKey, secret), scheduledTimestamp);
        this.scheduledGiven.add(id);
        return undefined;
      }
      const waiting: PendingScheduledMessage = {
        key: { ...msg.key },
        pushName: msg.pushName,
        verifiedBizName: msg.verifiedBizName,
        encIv: base64(sealed.encIv),
        encPayload: base64(sealed.encPayload),
        ...(secret?.length ? { outerMessageSecret: base64(secret) } : {}),
        ...(msg.key.fromMe && revealKey ? { revealKey: base64(revealKey) } : {}),
        scheduledTimestamp,
      };
      if (!(await store.keep(b.pendingScheduledMessageCacheKey(id), waiting))) return msg;
      this.scheduledGiven.add(id);
      // Looked for only now: a key that comes from here on finds the message.
      const early = await store.read(b.orphanRevealKeyCacheKey(id));
      if (!early) return undefined;
      const message = b.decryptConditionalRevealMessage(sealed, Buffer.from(early.value as string, 'base64'), secret);
      await store.del(b.pendingScheduledMessageCacheKey(id));
      await store.del(b.orphanRevealKeyCacheKey(id));
      await this.reportDue(msg, message, Math.floor(early.at / 1000));
      return undefined;
    } catch (error) {
      this.host.logger.warn('A scheduled message of the history could not be kept for its time', {
        error: error instanceof Error ? error.message : String(error),
      });
      return msg;
    }
  }

  /** Has Baileys take a scheduled message for the live one it has become, sent at `at` (unix seconds). */
  private async reportDue(msg: WAMessage, message: proto.IMessage, at: number): Promise<void> {
    const { key, verifiedBizName } = msg;
    // Baileys would take the name on an own message for a new name of the account.
    const pushName = key.fromMe ? undefined : msg.pushName;
    await this.sock().upsertMessage({ key, pushName, verifiedBizName, message, messageTimestamp: at }, 'notify');
  }

  private revokedMessage(key: WAMessageKey, timestamp: number): IncomingMessage {
    const message = buildIncomingMessageFromBaileys(
      {
        id: key.id!,
        remoteJid: key.remoteJid!,
        fromMe: key.fromMe === true,
        participant: keyParticipant(key),
        body: '',
        contentType: undefined,
        timestamp,
        selfJid: this.host.normalizedSelfJid(),
      },
      jid => this.host.toNeutralJid(jid),
    );
    return { ...message, type: 'revoked' };
  }

  /**
   * Backfill chat/contact display names after connect. Baileys 6.7.x often skips the initial app-state
   * sync (the state machine goes Online before it runs) and the PUSH_NAME sync can fail to decrypt, so
   * names never arrive. Fetch group subjects (reliable) and best-effort re-trigger the app-state sync;
   * both are non-fatal, and DM push-names still arrive via `contacts.update` on live messages.
   *
   * On a reconnect (`accountSyncCounter > 0`) Baileys skips history sync and the address-book snapshot
   * entirely: WhatsApp assumes the linked device kept its local copy. This gateway's contact store is
   * in-memory, so a process restart leaves GET /contacts empty. Once per engine instance we therefore drop
   * the stored version of the contact collection (so the next resync asks for a snapshot, not an
   * incremental patch) and process its mutations as an initial sync, which is what emits
   * `contacts.upsert` for the saved address book. The other collections keep the incremental resync
   * below.
   *
   * Once per engine instance, not "only when no saved contact is held": during the initial sync the event
   * buffer folds an app-state `contacts.upsert` into a `messaging-history.set` record it is already
   * holding for that id (`absorbed contact upsert in contact set` in Baileys' event-buffer), and the
   * whole initial sync is buffered as one batch, so those saved names arrive only inside the history
   * event, where the handler strips `name` because a history name is a chat title. The address book
   * is then PARTIAL rather than empty, and a count-based gate reads partial as "nothing to do" and
   * never repairs it. The snapshot pull is the only source that cannot be absorbed, so it runs on its
   * own schedule instead of on a count.
   *
   * A first link opens with the counter still at 0, so this method skips the pull there; the
   * lifecycle pulls once the initial history sync has gone quiet instead (see
   * BaileysLifecycle.scheduleAddressbookRestore). That pull does not count as this instance's one, so
   * a first reconnect still repairs whatever a late history chunk absorbed again.
   */
  async hydrateNames(): Promise<void> {
    try {
      // Bounded like getGroups: Baileys gives up on an unanswered query only at its own 60 s, past the
      // budget every other bounded call keeps.
      const groups = await withQueryDeadline(
        this.sock().groupFetchAllParticipating(),
        BAILEYS_QUERY_BUDGET_MS,
        'WhatsApp did not answer the group list query in time',
      );
      const named = Object.values(groups)
        .filter(g => g?.id && g.subject)
        .map(g => ({ id: g.id, name: g.subject }));
      if (named.length) {
        this.host.upsertChats(named);
        this.host.logger.debug('Hydrated group names', { action: 'baileys_hydrate_groups', count: named.length });
      }
    } catch (err) {
      this.host.logger.warn('Group name hydration failed', { error: err instanceof Error ? err.message : String(err) });
    }
    try {
      const b = await this.host.loadLib();
      const syncContacts = process.env.BAILEYS_SYNC_CONTACTS !== 'false';
      const collections = b.ALL_WA_PATCH_NAMES?.filter(
        name => syncContacts || name !== BaileysHistory.ADDRESSBOOK_COLLECTION,
      );
      if (!collections?.length) {
        return;
      }
      const alreadySynced = (this.sock().authState?.creds?.accountSyncCounter ?? 0) > 0;
      if (syncContacts && alreadySynced && !this.addressbookRestored) {
        // Set before the await so a second connect cannot start a concurrent pull, and cleared again
        // if it fails, so one bad attempt does not count as the one pull this instance gets.
        this.addressbookRestored = true;
        try {
          await this.restoreAddressbookSnapshot();
        } catch (err) {
          this.addressbookRestored = false;
          throw err;
        }
      }
      await this.sock().resyncAppState(collections, false);
      this.host.logger.debug('Re-synced app state for contact names', { action: 'baileys_resync_appstate' });
    } catch (err) {
      this.host.logger.warn('App-state resync for contact names failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The app-state collection that carries `contactAction` mutations, i.e. the saved address book
   * (Baileys files its own contact edits under this name too). The other four collections carry chat
   * and message actions; a snapshot of those would re-emit every archive, pin, mute and star on each
   * restart for nothing, since only contacts are missing from the store.
   */
  private static readonly ADDRESSBOOK_COLLECTION = 'critical_unblock_low' as const;

  /**
   * Drop the persisted version of the contact collection and resync it from a snapshot so
   * `contactAction` mutations fire again. `null` in `keys.set` is Baileys' own delete; the next resync
   * then sets `return_snapshot` because the collection has no version. `isInitialSync: true` keeps
   * delete-chat mutations from wiping conversations that history is not about to rebuild.
   */
  async restoreAddressbookSnapshot(): Promise<void> {
    const name = BaileysHistory.ADDRESSBOOK_COLLECTION;
    await this.sock().authState.keys.set({ 'app-state-sync-version': { [name]: null } });
    await this.sock().resyncAppState([name], true);
    this.host.logger.debug('Restored address-book snapshot', {
      action: 'baileys_restore_addressbook',
      contacts: this.host.contactCount(),
    });
  }

  /**
   * Media-free WAMessage -> IncomingMessage map for bulk history (downloading media for thousands of
   * messages would be ruinous; the type is kept, the payload left out). Returns null for protocol /
   * reaction / empty messages, for a message of protocol noise alone (sender-key distributions) and for
   * one that has no content of its own ({@link hasNoContentOfItsOwn}).
   */
  private mapHistoryMessage(b: typeof BaileysLib, msg: WAMessage): IncomingMessage | null {
    const raw = msg.message;
    if (!raw || !msg.key?.remoteJid || !msg.key.id) {
      return null;
    }
    // Unwrap ephemeral/viewOnce/documentWithCaption/edited wrappers so the real type and body surface —
    // else a disappearing-chat message maps to type 'unknown' with an empty body. Identity no-op when
    // already unwrapped. Derive ONE contentType from the normalized content for both the skip-filter and
    // the type mapping, and reuse extractBaileysBody (the same body extraction the live path uses).
    const content = normalizeBaileysContent(raw, b.normalizeMessageContent) ?? raw;
    const contentType = contentTypeOf(content, b.getContentType);
    if (
      !contentType ||
      contentType === 'protocolMessage' ||
      contentType === 'reactionMessage' ||
      hasNoContentOfItsOwn(content, contentType)
    ) {
      return null;
    }
    const body = extractBaileysBody(content);
    const context = extractBaileysContext(content);
    const commerce = extractBaileysCommerce(content, contentType);
    const button = extractBaileysButtonReply(content, contentType);
    const buttons = extractBaileysButtons(content, contentType);
    const message = buildIncomingMessageFromBaileys(
      {
        id: msg.key.id,
        remoteJid: msg.key.remoteJid,
        fromMe: msg.key.fromMe === true,
        participant: keyParticipant(msg.key),
        body,
        contentType,
        isPtt: content.audioMessage?.ptt === true,
        timestamp: toUnixSeconds(msg.messageTimestamp),
        pushName: msg.pushName ?? undefined,
        selfJid: this.host.normalizedSelfJid(),
        media: hasBaileysFile(content, contentType) ? omittedFile(content, contentType) : undefined,
        // Same commerce mapping as the live path, so a whole-catalog share is `unknown` on both.
        order: commerce.order,
        product: commerce.product,
        poll: extractBaileysPoll(content),
        button,
        buttons,
        quotedMessage: context.quotedMessage,
        mentionedJids: context.mentionedJids,
        isAiGenerated: msg.is1PBizBotMessage,
        // A lead who tapped an ad while the session was offline arrives through history sync: keep the attribution.
        adReferral: context.adReferral,
        isCatalogShare: isBaileysCatalogShare(content),
        album: extractBaileysAlbum(raw),
        hdCopyOf: extractBaileysHdCopy(raw),
        // Populate the disappearing-messages timer using the same extraction the live path and the
        // session-store cache share (`msg.ephemeralDuration` primary, `contextInfo.expiration` fallback),
        // so the history sink can apply the STORE_EPHEMERAL_MESSAGES opt-out symmetrically with onMessage.
        ephemeralDuration: this.host.extractEphemeralDuration(msg),
      },
      jid => this.host.toNeutralJid(jid),
    );
    // On a received message it is the account's own reading, which a received row does not keep.
    if (message.fromMe) message.deliveryStatus = mapBaileysStatus(msg.status) ?? undefined;
    return message;
  }
}
