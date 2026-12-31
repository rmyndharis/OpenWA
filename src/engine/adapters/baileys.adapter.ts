import { ChatLabelsUnsupportedError } from '../../common/errors/chat-labels-unsupported.error';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { isChannelJid, parseWaId, toNeutralJid, userPart } from '../identity/wa-id';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { GroupMetadata, WASocket } from '@whiskeysockets/baileys';
import { BaileysChannels } from './baileys-channels';
import { BaileysCatalog } from './baileys-catalog';
import { BaileysContacts } from './baileys-contacts';
import { assertBuildableId } from './baileys-identity-query';
import { BaileysEvents, keptInboundRaw, revivedInbound, type GroupMember, type StoredChange } from './baileys-events';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';
import { BaileysGroups } from './baileys-groups';
import { BaileysHistory, toUnixSeconds } from './baileys-history';
import { type BaileysEngineHost } from './baileys-host';
import { OwnSendRegistry } from './baileys-own-sends';
import { BaileysLifecycle } from './baileys-lifecycle';
import { BaileysMessaging, blockSvgDecoding, mapSendRefusal } from './baileys-messaging';
import { BaileysStatus } from './baileys-status';
import {
  AlbumProgress,
  CallLinkType,
  ChatState,
  Channel,
  ChannelMessage,
  Catalog,
  Contact,
  ContactCard,
  EngineEventCallbacks,
  EngineStatus,
  FoundMessageMedia,
  Group,
  GroupInfo,
  GroupMemberAddMode,
  GroupMembershipRequest,
  IncomingMessage,
  IWhatsAppEngine,
  Label,
  CustomLinkPreview,
  GroupJoinInfo,
  LabelInput,
  LocationInput,
  MediaInput,
  MessageReaction,
  MessageReceipts,
  MessageResult,
  PaginatedProducts,
  ParticipantOperationResult,
  PollInput,
  InteractiveButton,
  Product,
  ProductQueryOptions,
  CatalogProductCreate,
  Status,
  StatusResult,
  ChatSummary,
  StatusPostOptions,
  StoredChatMessageLookup,
} from '../interfaces/whatsapp-engine.interface';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineNotSentError, markNothingSent } from '../../common/errors/engine-not-sent.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { createLogger } from '../../common/services/logger.service';
import { BaileysAdapterConfig } from '../types/baileys.types';
import { baileysAuthDir } from '../auth-dir-paths';
import { BaileysSessionStore } from './baileys-session-store';
import { inboundMediaConcurrency } from './inbound-media-cap';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { readGroupMetadata } from './baileys-group-metadata-cache';
import { BAILEYS_QUERY_BUDGET_MS, withQueryDeadline } from './baileys-query-deadline';

// The implementation moved with connectInner to BaileysLifecycle; it remains part of this module's
// public surface (imported from './baileys.adapter' by the spec).
export { createProxyAgent } from './baileys-lifecycle';

export class BaileysAdapter implements IWhatsAppEngine {
  readonly contactPhoneLookupPersistence = 'seed' as const;

  private readonly logger = createLogger('BaileysAdapter');
  // Bound concurrent inbound media downloads: each materialises a full decrypted buffer in heap, so an
  // unbounded fire-and-forget loop lets a sender flood the gateway with N parallel multi-MB allocations.
  //
  // The QUEUE is deliberately unbounded. handleMessagesUpsert submits a whole upsert synchronously,
  // so admission is decided before any download finishes: a queue capped at the active slots admitted
  // a constant 2n regardless of batch size, and everything past it was re-processed with skipMedia —
  // a 40-message upsert lost the media of 32. A parked closure holds the message, not the file, and
  // inbound-media-cap.ts bounds what any one download may allocate, so capping the queue again needs
  // a threshold an ordinary burst does not reach. That is its own question.
  private readonly inboundLimiter = new ConcurrencyLimiter(inboundMediaConcurrency());
  private readonly authPath: string;
  private readonly sessionStore: BaileysSessionStore;
  private readonly groups: BaileysGroups;
  private readonly messaging: BaileysMessaging;
  private readonly contacts: BaileysContacts;
  private readonly statusOps: BaileysStatus;
  private readonly channels: BaileysChannels;
  private readonly catalog: BaileysCatalog;
  private readonly history: BaileysHistory;
  private readonly events: BaileysEvents;
  private readonly lifecycle: BaileysLifecycle;
  private callbacks: EngineEventCallbacks = {};
  // How many times the account was unlinked and its stored state cleared (see onStoredAccountCleared).
  private accountClears = 0;
  /** Connection-lifecycle state is owned by the lifecycle delegate; these accessors alias it by
   *  reference so delegate host closures (and an unmodified spec poking `adapter.sock` via a cast)
   *  keep working byte-identically — the liveCalls precedent below. */
  private get sock(): WASocket | null {
    return this.lifecycle.sock;
  }
  private set sock(value: WASocket | null) {
    this.lifecycle.sock = value;
  }
  /** Live-call cache handle: the map is owned by the events delegate (call events + rejectCall);
   *  lifecycle teardown clears it so a late rejectCall() reports not-found on a dead socket. The
   *  adapter keeps this alias for the unmodified spec, which reads `adapter.liveCalls` via a cast. */
  private get liveCalls(): Map<string, { callFrom: string; expiresAt: number }> {
    return this.events.liveCalls;
  }

  /** Lazily loaded @whiskeysockets/baileys module (ESM-only; loaded on first connect, not at boot). */
  private loadLib(): Promise<typeof BaileysLib> {
    return this.lifecycle.loadLib();
  }

  /** Ids of the messages this session sent through the API, until each one's library echo returns. */
  private readonly ownSends = new OwnSendRegistry();
  /** The reactions, edits, deletes, pins, votes and member labels this session sent: their ids name no message. */
  private readonly ownChanges = new OwnSendRegistry();

  constructor(private readonly config: BaileysAdapterConfig) {
    // Isolate each session's auth state under its own subdirectory of the shared auth dir.
    this.authPath = baileysAuthDir(config.authDir, config.sessionId);
    this.sessionStore = new BaileysSessionStore(
      config.lidMappingStore,
      config.sessionId,
      config.chatStateStore,
      event => {
        try {
          this.callbacks.onChatUpdate?.(event);
        } catch (error) {
          this.logger.warn('chat.update consumer failed', { chatId: event.chatId, error: String(error) });
        }
      },
      // The lifecycle delegate is built below: the read runs long after, when a deletion is dated.
      chatIds => this.lifecycle.readStoredRows(chatIds),
      () => this.accountClears,
    );
    // Constructed before messaging: the messaging delegate's own-send echo maps through
    // events.mapMessage (and the lifecycle delegate clears that same live-call cache on teardown).
    // One host literal for every delegate (the wwebjs-host pattern): a new cross-cutting member
    // is added once here, not to nine per-delegate bags. Each delegate keeps its own narrow Host
    // interface, which this literal satisfies structurally - least privilege stays enforceable.
    const delegates: { events?: BaileysEvents } = {};
    // A group's members: every id form each is listed under, and whether an admin.
    const membersOf = (metadata: GroupMetadata): GroupMember[] =>
      metadata.participants.map(participant => ({
        ids: [participant.id, participant.lid, participant.phoneNumber].filter((jid): jid is string => !!jid),
        admin: !!participant.admin,
      }));
    // From the cached metadata, or from a bounded query.
    const readGroupMembers = async (groupId: string): Promise<GroupMember[] | null> => {
      const sock = this.sock;
      if (!sock) return null;
      return membersOf(await readGroupMetadata(this.lifecycle.groupMetadata, sock, groupId));
    };
    const host: BaileysEngineHost = {
      // Read after a delegate's awaits too, when a stop or logout may have torn the socket down since
      // its readiness check: that is a not-ready session (409), not a null dereference (500).
      getSocket: () => {
        if (!this.sock) throw new EngineNotReadyError();
        return this.sock;
      },
      getSocketOrNull: () => this.sock,
      logger: this.logger,
      toNeutralJid: jid => {
        const ownLid = this.sock?.user?.lid;
        if (ownLid && parseWaId(jid).kind === 'lid' && parseWaId(jid).userPart === parseWaId(ownLid).userPart) {
          return toNeutralJid(this.normalizedSelfJid());
        }
        return this.sessionStore.toNeutralJid(jid);
      },
      normalizedSelfJid: () => this.normalizedSelfJid(),
      loadLib: () => this.loadLib(),
      getFetchDispatcher: () => this.lifecycle.fetchDispatcher(),
      sessionProxyUrl: () => this.config.proxyUrl,
      toUnixSeconds,
      inboundLimiter: this.inboundLimiter,
      recordKeyLidMappings: key => this.sessionStore.recordKeyLidMappings(key),
      recordMessage: (msg, type, order?: number, withhold?: boolean) =>
        this.sessionStore.recordMessage(msg, type, order, withhold),
      nextMessageOrder: () => this.sessionStore.nextMessageOrder(),
      recordMessageEdit: (
        chatId,
        messageId,
        text,
        type,
        accept?: Parameters<BaileysSessionStore['recordMessageEdit']>[4],
      ) => this.sessionStore.recordMessageEdit(chatId, messageId, text, type, accept),
      // A copy the database could not take is kept to be written once it answers (see restoreStoredCopy): a later edit,
      // reaction, vote or RSVP of the message is read with the secret it holds. Not one an unlink overtook while it was
      // written: the session dropped what it kept for that account before the unlink's clear waited for this write. A
      // stop or a replaced connection unlinks nothing, so a copy refused across one is still kept.
      putStoredMessage: msg => {
        const clears = this.accountClears;
        // A channel post whose acknowledgement was handled before this copy was stored takes its server id here.
        const copy = this.events.withServerId(msg);
        return this.config.messageStore?.put(this.config.dbSessionId, copy).catch((error: unknown) => {
          const lib = this.lifecycle.loadedLib;
          const callback = this.callbacks.onStoredCopyRefused;
          const current = clears === this.accountClears;
          if (lib && callback && msg.key.id && current && isDatabaseUnavailable(error)) {
            // The acknowledgement can be handled while the write is in flight, when no copy is kept for it to revise.
            callback({ messageId: msg.key.id, raw: keptInboundRaw(lib, this.events.withServerId(copy)) });
          }
          throw error;
        });
      },
      updateStoredMessage: (messageId, change) =>
        this.config.messageStore?.update(this.config.dbSessionId, messageId, change),
      reviseKeptCopy: (messageId, revise) => this.callbacks.reviseStoredCopy?.(messageId, revise),
      removeStoredMessage: (messageId, shouldRemove) =>
        this.config.messageStore?.remove(this.config.dbSessionId, messageId, shouldRemove),
      wasDeletedForEveryone: messageId => this.events.wasDeletedForEveryone(messageId),
      markDeletedForEveryone: messageId => this.events.markDeletedForEveryone(messageId),
      applyHistoryRevoke: (target, envelope) => this.events.applyHistoryRevoke(target, envelope),
      pendingEditOf: (messageId, target) => this.events.pendingEditOf(messageId, target),
      rememberOwnSend: id => this.ownSends.remember(id),
      consumeOwnSend: id => this.ownSends.consume(id),
      newChangeId: async () => {
        const id = (await this.loadLib()).generateMessageIDV2(this.sock?.user?.id);
        this.ownSends.remember(id);
        this.ownChanges.remember(id);
        return id;
      },
      rememberOwnChange: change => this.ownChanges.remember(change.key.id, change),
      sentChange: id => this.ownChanges.get(id),
      isWithdrawn: async id => {
        const { key, editedMessage } = this.ownChanges.get(id)?.message?.protocolMessage ?? {};
        const messageId = (editedMessage && key?.id) || id;
        return (await this.lifecycle.resendGuard.isWithdrawn(messageId)) || this.events.wasOwnTakenBack(messageId);
      },
      withdraw: (id, deletion) => this.lifecycle.resendGuard.withdraw(id, deletion),
      isOwnChange: id => this.ownChanges.has(id),
      wasSent: (chat, id) => this.lifecycle.resendGuard.wasSent(chat, id),
      noteReceived: (chat, id) => this.lifecycle.resendGuard.noteReceived(chat, id),
      isOneCopy: (chat, id) => this.lifecycle.resendGuard.isOneCopy(chat, id),
      announceOwnChange: change => this.events.handleMessagesUpsert({ messages: [change], type: 'append' }),
      getAdmitInbound: () => this.callbacks.admitInbound,
      getLoadedLib: () => this.lifecycle.loadedLib,
      getOnMessage: () => this.callbacks.onMessage,
      getOnMessageCreate: () => this.callbacks.onMessageCreate,
      getOnMessageRevoked: () => this.callbacks.onMessageRevoked,
      getOnMessageEdited: () => this.callbacks.onMessageEdited,
      getOnMessageReaction: () => this.callbacks.onMessageReaction,
      getOnMessageAck: () => this.callbacks.onMessageAck,
      getOnMessageReceipt: () => this.callbacks.onMessageReceipt,
      readGroupRoster: async groupId => (await readGroupMembers(groupId))?.map(member => member.ids) ?? null,
      readGroupMembers,
      peekGroupMembers: groupId => {
        const cached = this.lifecycle.groupMetadata.peek(groupId);
        return cached ? membersOf(cached) : null;
      },
      getOnGroupEvent: () => this.callbacks.onGroupEvent,
      getOnEventResponse: () => this.callbacks.onEventResponse,
      getOnPollVote: () => this.callbacks.onPollVote,
      getOnCall: () => this.callbacks.onCall,
      getOnPresenceUpdate: () => this.callbacks.onPresenceUpdate,
      getOnCallOutcome: () => this.callbacks.onCallOutcome,
      ensureReady: () => this.ensureReady(),
      toEngineJid: jid => this.sessionStore.toEngineJid(jid),
      chatJid: chatId => this.sessionStore.chatJid(chatId),
      forgetGroupMetadata: groupId => this.lifecycle.groupMetadata.invalidate(groupId),
      getEphemeralExpiration: chatId => this.sessionStore.getEphemeralExpiration(chatId),
      // A channel post's server id the store refused to keep is still known here, and a delete of the post needs it.
      getStoredMessage: messageId =>
        this.config.messageStore
          ?.getMessage(this.config.dbSessionId, messageId)
          .then(stored => (stored ? this.events.withServerId(stored) : stored)),
      keepUnreadInbound: (msg, targetId, teardown) => {
        const lib = this.lifecycle.loadedLib;
        const callback = this.callbacks.onInboundUnreadable;
        if (!lib || !callback || !msg.key.id) {
          this.logger.warn('Dropping a message that could not be read and cannot be kept to be read again', {
            ...(msg.key.id ? { messageId: msg.key.id } : {}),
            action: 'inbound_unreadable_dropped',
          });
          return;
        }
        const account = userPart(this.lifecycle.getPhoneNumber() ?? '') || undefined;
        callback({
          messageId: msg.key.id,
          raw: keptInboundRaw(lib, msg),
          ...(targetId ? { targetId } : {}),
          ...(account ? { account } : {}),
          ...(teardown ? { teardown: true as const } : {}),
        });
      },
      isChangeKept: targetId => this.callbacks.isChangeKept?.(targetId) === true,
      isMessageKept: messageId => this.callbacks.isMessageKept?.(messageId) === true,
      postedStatus: id => this.statusOps.posted(id),
      isStoredCopyKept: messageId => this.callbacks.isStoredCopyKept?.(messageId) === true,
      accountClears: () => this.accountClears,
      isReady: () => this.getStatus() === EngineStatus.READY,
      onStoredAccountCleared: () => {
        this.accountClears++;
        this.callbacks.onStoredAccountCleared?.();
      },
      onStoredAccountWipeRefused: before =>
        this.callbacks.onStoredAccountWipeRefused?.({ raw: JSON.stringify({ before: before.toISOString() }) }),
      keepStoredChange: (messageId, changeId, change) =>
        this.callbacks.onStoredChangeRefused?.({
          messageId,
          changeId,
          raw: JSON.stringify({ messageId, change }),
          kind: change.kind,
        }),
      noteUnreadStoredMessage: key => delegates.events?.noteUnreadStoredMessage(key),
      getStoredMessages: messageIds => this.config.messageStore?.getMessages(this.config.dbSessionId, messageIds),
      recordLidMapping: (lid, pn, isReported = true) =>
        this.sessionStore.addLidMappings([{ lid: `${userPart(lid)}@lid`, pn }], isReported),
      mapMessage: (msg, contentType, opts) => this.events.mapMessage(msg, contentType, opts),
      downloadFile: (msg, declared) => this.events.downloadFile(msg, declared),
      listContacts: () => this.sessionStore.listContacts(),
      contactCount: () => this.sessionStore.listContacts().length,
      findContact: contactId => this.sessionStore.findContact(contactId),
      resolvePhone: contactId => this.sessionStore.resolvePhone(contactId),
      resolveConfirmedPhone: jid => this.sessionStore.resolveConfirmedPhone(jid),
      findPersistedLidPhone: lid => this.config.lidMappingStore?.findPhoneForLid?.(lid) ?? Promise.resolve(null),
      phoneOfLid: async lid => {
        const table = this.config.lidMappingStore;
        const phone = this.sessionStore.resolveConfirmedPhone(lid) ?? (await table?.findPhoneForLid?.(lid)) ?? null;
        if (!phone) return null;
        // A number reported for another LID too has changed hands, and the pairs do not tell who holds it now.
        const others = ((await table?.findLidsForPhone?.(phone)) ?? []).filter(other => other !== userPart(lid));
        return others.length || this.sessionStore.mapsManyLids(phone) ? null : phone;
      },
      lidOfPhone: phone => this.contacts.getContactLid(phone),
      listChats: () => this.sessionStore.listChats(),
      lastMessage: chatId => this.sessionStore.lastMessage(chatId),
      lastInboundMessage: chatId => this.sessionStore.lastInboundMessage(chatId),
      newestInboundId: chatId => this.sessionStore.newestInboundId(chatId),
      hasUnrecordedInbound: chatId => this.sessionStore.followsLastInbound(chatId, this.events.receivedInFlight()),
      isMarkedUnread: chatId => this.sessionStore.isMarkedUnread(chatId),
      clearUnread: (chatId, marks) => this.sessionStore.clearUnread(chatId, marks),
      readUpTo: (...read) => this.sessionStore.readUpTo(...read),
      keepUnread: chatId => this.sessionStore.keepUnread(chatId),
      listMarkedUnread: jid => this.sessionStore.upsertChats([{ id: jid, unreadCount: -1 }]),
      readElsewhere: (...read) => this.sessionStore.readElsewhere(...read),
      placeInbound: (messages, handedOver) => this.sessionStore.placeInbound(messages, handedOver),
      expectReadEcho: jid => this.sessionStore.expectReadEcho(jid),
      noteOwnChatWrite: (jid, field) => this.sessionStore.noteOwnChatWrite(jid, field),
      endReadEcho: jid => this.sessionStore.endReadEcho(jid),
      weighDeletion: jid => this.sessionStore.weighDeletion(jid),
      dropReadEchoes: () => this.sessionStore.dropReadEchoes(),
      clearNumberIdCache: () => this.messaging.clearNumberIdCache(),
      lidOf: jid => this.sessionStore.lidOf(jid),
      chatTwins: jid => this.sessionStore.chatTwins(jid),
      chatDeletedAt: chatId => this.sessionStore.chatDeletedAt(chatId),
      upsertContacts: records => this.sessionStore.upsertContacts(records),
      upsertChats: (records, history?: boolean) => this.sessionStore.upsertChats(records, history),
      removeChats: ids => this.sessionStore.removeChats(ids),
      noteSyncAction: action => this.sessionStore.noteSyncAction(action),
      settleSyncedDeletions: () => this.sessionStore.settleSyncedDeletions(),
      endSyncActions: settle => this.sessionStore.endSyncActions(settle),
      setLinkedAt: at => this.sessionStore.setLinkedAt(at),
      seedStoredPreviews: rows => this.sessionStore.seedStoredPreviews(rows),
      seedUnread: counts => this.sessionStore.seedUnread(counts),
      closeUnread: () => this.sessionStore.closeUnread(),
      extractEphemeralDuration: msg => this.sessionStore.extractEphemeralDuration(msg),
      getOnHistoryMessages: () => this.callbacks.onHistoryMessages,
      getScheduledMessages: () => this.lifecycle.scheduledMessages,
      getLinkedAt: () => this.sessionStore.linkedAt,
      getStoredWriteGeneration: () => this.events.getStoredWriteGeneration(),
      authPath: this.authPath,
      config: this.config,
      // A getter so the events delegate exists by first read: the literal is built before the
      // delegates are constructed, and the OLD wiring captured this.events.liveCalls eagerly -
      // a stable readonly reference owned by BaileysEvents. The indirection defers the capture.
      get liveCalls() {
        // Construction order guarantees the events delegate exists before lifecycle first reads
        // this (lifecycle is constructed last and only USES the bag during socket events).
        return delegates.events!.liveCalls;
      },
      extractPhone: id => this.extractPhone(id),
      addLidMappings: mappings => this.sessionStore.addLidMappings(mappings),
      handleMessagesUpsert: event => this.events.handleMessagesUpsert(event),
      handleMessagesUpdate: updates => this.events.handleMessagesUpdate(updates),
      handleMessageReceiptUpdate: updates => this.events.handleMessageReceiptUpdate(updates),
      logContactEvent: (event, records) => this.events.logContactEvent(event, records),
      handleGroupParticipantsUpdate: event => this.events.handleGroupParticipantsUpdate(event),
      handleGroupsUpdate: updates => this.events.handleGroupsUpdate(updates),
      handleGroupsUpsert: groups => this.events.handleGroupsUpsert(groups),
      handleGroupJoinRequest: event => this.events.handleGroupJoinRequest(event),
      handleCallEvents: calls => this.events.handleCallEvents(calls),
      handlePresenceUpdate: update => this.events.handlePresenceUpdate(update),
      fenceStoredWrites: () => this.events.fenceStoredWrites(),
      captureHistoryMessages: messages =>
        this.events.holdForHistory(messages, this.history.captureHistoryMessages(messages)),
      hydrateNames: () => this.history.hydrateNames(),
      restoreAddressbookSnapshot: () => this.history.restoreAddressbookSnapshot(),
      getOnQRCode: () => this.callbacks.onQRCode,
      getOnReady: () => this.callbacks.onReady,
      getOnPushNameChanged: () => this.callbacks.onPushNameChanged,
      getOnDisconnected: () => this.callbacks.onDisconnected,
      getOnReconnecting: () => this.callbacks.onReconnecting,
      getOnError: () => this.callbacks.onError,
      getOnStateChanged: () => this.callbacks.onStateChanged,
      getOnCredentialTeardownStarted: () => this.callbacks.onCredentialTeardownStarted,
      getOnAccountRestriction: () => this.callbacks.onAccountRestriction,
    };
    delegates.events = this.events = new BaileysEvents(host);
    this.groups = new BaileysGroups(host);
    this.messaging = new BaileysMessaging(host);
    this.contacts = new BaileysContacts(host);
    this.statusOps = new BaileysStatus(host);
    this.channels = new BaileysChannels(host);
    this.catalog = new BaileysCatalog(host);
    this.history = new BaileysHistory(host);
    this.lifecycle = new BaileysLifecycle(host);
  }

  // ----- Lifecycle -----

  async initialize(callbacks: EngineEventCallbacks): Promise<void> {
    this.callbacks = callbacks;
    await blockSvgDecoding();
    return this.lifecycle.initialize();
  }

  disconnect(): Promise<void> {
    return this.lifecycle.disconnect();
  }

  async logout(options?: { refusedLink?: boolean }): Promise<void> {
    return this.lifecycle.logout(options);
  }

  destroy(): Promise<void> {
    return this.lifecycle.destroy();
  }

  // Baileys has no separate Chromium process to SIGKILL (destroy() already ends the socket
  // synchronously), so a force-destroy is just a destroy.
  forceDestroy(): Promise<void> {
    return this.lifecycle.forceDestroy();
  }

  // ----- Status -----

  getStatus(): EngineStatus {
    return this.lifecycle.getStatus();
  }

  async probeLiveness(): Promise<boolean> {
    return this.lifecycle.probeLiveness();
  }

  getQRCode(): string | null {
    return this.lifecycle.getQRCode();
  }

  async requestPairingCode(phoneNumber: string): Promise<string> {
    return this.lifecycle.requestPairingCode(phoneNumber);
  }

  getPhoneNumber(): string | null {
    return this.lifecycle.getPhoneNumber();
  }

  getPushName(): string | null {
    return this.lifecycle.getPushName();
  }

  /** A message kept because a stored message it needs could not be read, handed back (see InboundRedelivery). */
  async redeliverInbound(raw: string): Promise<boolean> {
    const lib = await this.lifecycle.loadLib();
    // Read as on arrival, which needs the session connected (an RSVP is read with the account's own id). Checked with
    // no await before the delegate reads the store generation: every teardown leaves READY in the step it fences in.
    if (this.getStatus() !== EngineStatus.READY) return false;
    return this.events.redeliverInbound(revivedInbound(lib, raw));
  }

  /** An edit or delete of a stored copy the database refused, applied once it answers (see InboundRedelivery). */
  async restoreStoredChange(raw: string): Promise<boolean> {
    const { messageId, change } = JSON.parse(raw) as { messageId: string; change: StoredChange };
    await this.events.restoreStoredChange(messageId, change);
    return true;
  }

  /** A copy of a message the database refused, written once it answers (see InboundRedelivery). */
  async restoreStoredCopy(raw: string, revoked: boolean, keptAt: number): Promise<boolean> {
    const store = this.config.messageStore;
    if (!store) return true;
    // A channel post's acknowledgement can have named its server id since the copy was kept.
    const msg = this.events.withServerId(revivedInbound(await this.lifecycle.loadLib(), raw));
    const deleted = revoked || (!!msg.key.id && this.events.wasDeletedForEveryone(msg.key.id));
    await store.put(this.config.dbSessionId, deleted ? { ...msg, message: null } : msg, new Date(keptAt));
    return true;
  }

  // ----- Messaging -----

  async sendTextMessage(
    chatId: string,
    text: string,
    mentions?: string[],
    options?: { linkPreview?: boolean; customPreview?: CustomLinkPreview },
  ): Promise<MessageResult> {
    return this.messaging.sendTextMessage(chatId, text, mentions, options);
  }

  async checkNumberExists(number: string): Promise<boolean> {
    return this.messaging.checkNumberExists(number);
  }

  async getNumberId(number: string): Promise<string | null> {
    return this.messaging.getNumberId(number);
  }

  async sendChatState(chatId: string, state: ChatState): Promise<void> {
    return this.messaging.sendChatState(chatId, state);
  }

  async setOnlinePresence(available: boolean): Promise<void> {
    return this.messaging.setOnlinePresence(available);
  }

  async sendImageMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.messaging.sendImageMessage(chatId, media);
  }

  async sendVideoMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.messaging.sendVideoMessage(chatId, media);
  }

  async sendAudioMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.messaging.sendAudioMessage(chatId, media);
  }

  async sendDocumentMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.messaging.sendDocumentMessage(chatId, media);
  }

  async sendStickerMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.messaging.sendStickerMessage(chatId, media);
  }

  async sendAlbumMessage(chatId: string, media: MediaInput[], progress: AlbumProgress): Promise<{ albumId: string }> {
    return this.messaging.sendAlbumMessage(chatId, media, progress);
  }

  async sendLocationMessage(chatId: string, location: LocationInput): Promise<MessageResult> {
    return this.messaging.sendLocationMessage(chatId, location);
  }

  async sendContactMessage(chatId: string, contact: ContactCard): Promise<MessageResult> {
    return this.messaging.sendContactMessage(chatId, contact);
  }

  async sendInteractiveMessage(chatId: string, text: string, buttons: InteractiveButton[]): Promise<MessageResult> {
    return this.messaging.sendInteractiveMessage(chatId, text, buttons);
  }

  async sendPollMessage(chatId: string, poll: PollInput): Promise<MessageResult> {
    return this.messaging.sendPollMessage(chatId, poll);
  }

  async replyToMessage(
    chatId: string,
    quotedMsgId: string,
    text: string,
    mentions?: string[],
    options?: { quotedChatId?: string },
  ): Promise<MessageResult> {
    return this.messaging.replyToMessage(chatId, quotedMsgId, text, mentions, options);
  }

  async forwardMessage(fromChatId: string, toChatId: string, messageId: string): Promise<MessageResult> {
    return this.messaging.forwardMessage(fromChatId, toChatId, messageId);
  }

  async reactToMessage(chatId: string, messageId: string, emoji: string): Promise<void> {
    return this.messaging.reactToMessage(chatId, messageId, emoji);
  }

  async deleteMessage(chatId: string, messageId: string, forEveryone = true): Promise<{ engineChatId: string }> {
    return this.messaging.deleteMessage(chatId, messageId, forEveryone);
  }

  async findMessageMedia(chatId: string, messageId: string): Promise<FoundMessageMedia> {
    return this.messaging.findMessageMedia(chatId, messageId);
  }

  async starMessage(chatId: string, messageId: string, star: boolean): Promise<void> {
    return this.messaging.starMessage(chatId, messageId, star);
  }

  async pinMessage(chatId: string, messageId: string, durationSeconds: number): Promise<void> {
    return this.messaging.pinMessage(chatId, messageId, durationSeconds);
  }

  async unpinMessage(chatId: string, messageId: string): Promise<void> {
    return this.messaging.unpinMessage(chatId, messageId);
  }

  async votePoll(chatId: string, pollMessageId: string, options: string[]): Promise<void> {
    return this.messaging.votePoll(chatId, pollMessageId, options);
  }

  async clickButton(chatId: string, messageId: string, buttonId: string, text?: string): Promise<MessageResult> {
    return this.messaging.clickButton(chatId, messageId, buttonId, text);
  }

  async editMessage(chatId: string, messageId: string, body: string, mentions?: string[]): Promise<MessageResult> {
    return this.messaging.editMessage(chatId, messageId, body, mentions);
  }

  // ----- Groups -----

  async getGroups(): Promise<Group[]> {
    return this.groups.getGroups();
  }

  async getGroupInfo(groupId: string): Promise<GroupInfo | null> {
    return this.groups.getGroupInfo(groupId);
  }

  async createGroup(name: string, participants: string[]): Promise<Group> {
    return this.groups.createGroup(name, participants);
  }

  async addParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.groups.addParticipants(groupId, participants);
  }

  async removeParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.groups.removeParticipants(groupId, participants);
  }

  async promoteParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.groups.promoteParticipants(groupId, participants);
  }

  async demoteParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.groups.demoteParticipants(groupId, participants);
  }

  async leaveGroup(groupId: string): Promise<void> {
    return this.groups.leaveGroup(groupId);
  }

  async setGroupSubject(groupId: string, subject: string): Promise<void> {
    return this.groups.setGroupSubject(groupId, subject);
  }

  async setGroupDescription(groupId: string, description: string): Promise<void> {
    return this.groups.setGroupDescription(groupId, description);
  }

  async getGroupInviteCode(groupId: string): Promise<string> {
    return this.groups.getGroupInviteCode(groupId);
  }

  async revokeGroupInviteCode(groupId: string): Promise<string> {
    return this.groups.revokeGroupInviteCode(groupId);
  }

  getGroupJoinInfo(inviteCode: string): Promise<GroupJoinInfo> {
    return this.groups.getGroupJoinInfo(inviteCode);
  }

  async joinGroupViaInviteCode(inviteCode: string): Promise<string> {
    return this.groups.joinGroupViaInviteCode(inviteCode);
  }

  async setGroupMessagesAdminsOnly(groupId: string, adminsOnly: boolean): Promise<void> {
    return this.groups.setGroupMessagesAdminsOnly(groupId, adminsOnly);
  }

  async setGroupInfoAdminsOnly(groupId: string, adminsOnly: boolean): Promise<void> {
    return this.groups.setGroupInfoAdminsOnly(groupId, adminsOnly);
  }

  async setGroupMemberAddMode(groupId: string, mode: GroupMemberAddMode): Promise<void> {
    return this.groups.setGroupMemberAddMode(groupId, mode);
  }

  async setGroupPicture(groupId: string, media: MediaInput): Promise<void> {
    return this.groups.setGroupPicture(groupId, media);
  }

  async deleteGroupPicture(groupId: string): Promise<void> {
    return this.groups.deleteGroupPicture(groupId);
  }

  async setGroupEphemeral(groupId: string, durationSec: number): Promise<void> {
    return this.groups.setGroupEphemeral(groupId, durationSec);
  }

  async setGroupMemberLabel(groupId: string, label: string): Promise<void> {
    return this.groups.setGroupMemberLabel(groupId, label);
  }

  async getGroupMembershipRequests(groupId: string): Promise<GroupMembershipRequest[]> {
    return this.groups.getGroupMembershipRequests(groupId);
  }

  async approveGroupMembershipRequests(
    groupId: string,
    participants?: string[],
  ): Promise<ParticipantOperationResult[]> {
    return this.groups.approveGroupMembershipRequests(groupId, participants);
  }

  async rejectGroupMembershipRequests(groupId: string, participants?: string[]): Promise<ParticipantOperationResult[]> {
    return this.groups.rejectGroupMembershipRequests(groupId, participants);
  }

  async getProfilePicture(contactId: string): Promise<string | null> {
    return this.contacts.getProfilePicture(contactId);
  }

  async blockContact(contactId: string): Promise<void> {
    return this.contacts.blockContact(contactId);
  }

  async upsertContact(contactId: string, firstName: string, lastName?: string): Promise<void> {
    return this.contacts.upsertContact(contactId, firstName, lastName);
  }

  async deleteContact(contactId: string): Promise<void> {
    return this.contacts.deleteContact(contactId);
  }

  async unblockContact(contactId: string): Promise<void> {
    return this.contacts.unblockContact(contactId);
  }

  async getBlockedContacts(): Promise<string[]> {
    return this.contacts.getBlockedContacts();
  }

  // ----- Profile (own account) -----

  async setProfileName(name: string): Promise<void> {
    return this.contacts.setProfileName(name);
  }

  async setProfileStatus(status: string): Promise<void> {
    return this.contacts.setProfileStatus(status);
  }

  async deleteProfilePicture(): Promise<void> {
    return this.contacts.deleteProfilePicture();
  }

  async setProfilePicture(media: MediaInput): Promise<void> {
    return this.contacts.setProfilePicture(media);
  }

  // ----- Contacts & chats -----

  async getContacts(): Promise<Contact[]> {
    return this.contacts.getContacts();
  }

  async getContactById(contactId: string): Promise<Contact | null> {
    return this.contacts.getContactById(contactId);
  }

  async resolveContactPhone(contactId: string): Promise<string | null> {
    return this.contacts.resolveContactPhone(contactId);
  }

  async getContactLid(number: string): Promise<string | null> {
    return this.contacts.getContactLid(number);
  }

  async getChats(): Promise<ChatSummary[]> {
    return this.contacts.getChats();
  }

  async subscribeToPresence(chatId: string): Promise<void> {
    return this.messaging.subscribeToPresence(chatId);
  }

  async sendSeen(
    chatId: string,
    messageIds?: string[],
    authors?: ReadonlyMap<string, string>,
    stored?: StoredChatMessageLookup,
  ): Promise<boolean> {
    return this.contacts.sendSeen(chatId, messageIds, authors, stored);
  }

  async markUnread(chatId: string, stored?: StoredChatMessageLookup): Promise<boolean> {
    return this.contacts.markUnread(chatId, stored);
  }

  async deleteChat(chatId: string, stored?: StoredChatMessageLookup): Promise<boolean> {
    return this.contacts.deleteChat(chatId, stored);
  }

  async muteChat(chatId: string, muteUntil: number | null): Promise<void> {
    return this.contacts.muteChat(chatId, muteUntil);
  }

  async pinChat(chatId: string, pin: boolean): Promise<boolean> {
    return this.contacts.pinChat(chatId, pin);
  }

  async archiveChat(chatId: string, archive: boolean, stored?: StoredChatMessageLookup): Promise<boolean> {
    return this.contacts.archiveChat(chatId, archive, stored);
  }

  async clearChatMessages(chatId: string, stored?: StoredChatMessageLookup): Promise<boolean> {
    return this.contacts.clearChatMessages(chatId, stored);
  }

  // ----- Gated: unsupported on Baileys (reasons inline) -----
  /* eslint-disable @typescript-eslint/no-unused-vars */

  getMessageReactions(_chatId: string, _messageId: string): Promise<MessageReaction[]> {
    return this.unsupported('getMessageReactions');
  }

  getMessageReceipts(_chatId: string, _messageId: string): Promise<MessageReceipts> {
    return this.unsupported('getMessageReceipts');
  }

  // Baileys exposes label WRITES only — chats.d.ts has addLabel/addChatLabel/removeChatLabel
  // and no query of any kind, and Types/Label.d.ts is types-only. Listing the chats on a label would
  // mean maintaining an app-state cache fed by the label-association sync events, which is a
  // separate piece of work from this one and is tracked as such.
  getChatsByLabel(_labelId: string): Promise<ChatSummary[]> {
    return this.unsupported('getChatsByLabel');
  }

  getChatHistory(
    _chatId: string,
    _limit?: number,
    _includeMedia?: boolean,
    _mediaMaxBytes?: number,
    _signal?: AbortSignal,
  ): Promise<IncomingMessage[]> {
    return this.unsupported('getChatHistory');
  }
  getLabels(): Promise<Label[]> {
    return this.unsupported('getLabels');
  }
  getLabelById(_labelId: string): Promise<Label | null> {
    return this.unsupported('getLabelById');
  }
  getChatLabels(_chatId: string): Promise<Label[]> {
    return this.unsupported('getChatLabels');
  }
  // WhatsApp Business only — Baileys rejects these on personal accounts. The label must already
  // exist (use getLabels on an engine that lists them); addChatLabel/removeChatLabel associate it
  // with a chat, they do not create/edit the label definition.
  // Resolve to the jid the chat is keyed under first (its lid for a lid-migrated contact, the engine
  // form for a chat the store does not know): chatModify (which both calls wrap) keys the label
  // app-state index by the RAW jid, so any other spelling labels a phantom chat the phone never
  // reads, reported as success.
  /**
   * Labels are a Business-account chat feature and WhatsApp has no concept of labelling a channel.
   * whatsapp-web.js refuses a channel jid outright; this engine forwarded it and answered success
   * while nothing was labelled, so the same request reported two different outcomes per engine.
   */
  private assertLabelable(chatId: string): void {
    if (isChannelJid(chatId)) {
      throw new ChatLabelsUnsupportedError('Channels do not support chat labels.');
    }
  }

  async addLabelToChat(chatId: string, labelId: string): Promise<void> {
    this.ensureReady();
    // A malformed id is refused as on any other route, ahead of the answer a channel gets.
    assertBuildableId(chatId);
    this.assertLabelable(chatId);
    const socket = this.sock!;
    const jid = await this.contacts.confirmedChatJid(chatId);
    this.ensureReady();
    if (this.sock !== socket) throw new EngineNotReadyError();
    await withQueryDeadline(
      socket.addChatLabel(jid, labelId),
      BAILEYS_QUERY_BUDGET_MS,
      'WhatsApp did not confirm the chat label add in time',
    );
  }
  async removeLabelFromChat(chatId: string, labelId: string): Promise<void> {
    this.ensureReady();
    // A malformed id is refused as on any other route, ahead of the answer a channel gets.
    assertBuildableId(chatId);
    this.assertLabelable(chatId);
    const socket = this.sock!;
    const jid = await this.contacts.confirmedChatJid(chatId);
    this.ensureReady();
    if (this.sock !== socket) throw new EngineNotReadyError();
    await withQueryDeadline(
      socket.removeChatLabel(jid, labelId),
      BAILEYS_QUERY_BUDGET_MS,
      'WhatsApp did not confirm the chat label removal in time',
    );
  }
  /**
   * Create or update a label.
   *
   * WhatsApp models this as ONE app-state write — a `label_edit` patch indexed by the label id — so
   * create and update are the same operation, distinguished only by whether the id already exists.
   * That is why the id is caller-supplied rather than returned.
   *
   * The `jid` Baileys asks for is unused on this patch: `chatModifyToPatch` builds the index from
   * `['label_edit', id]` and never reads it (Utils/chat-utils.js). The account's own jid is
   * passed because the call demands one, not because it addresses anything.
   */
  async upsertLabel(label: LabelInput): Promise<void> {
    this.ensureReady();
    // Unset fields are passed through as undefined rather than stripped: the protobuf encoder skips
    // a field that is `!= null` false, exactly as it skips a missing one (WAProto/index.js,
    // LabelEditAction.encode). That does not make the write partial: the patch is an app-state SET
    // on ['label_edit', id], which replaces the stored action whole, so an omitted name is not kept
    // (Utils/chat-utils.js builds it with OP.SET and the receiver applies it without a merge). Colour 0
    // is a real WhatsApp colour and survives that check — which is why it must never be tested for
    // truthiness on the way here.
    await withQueryDeadline(
      this.sock!.addLabel(this.ownJidForAppState(), { id: label.id, name: label.name, color: label.color }),
      BAILEYS_QUERY_BUDGET_MS,
      'WhatsApp did not confirm the label save in time',
    );
  }

  /** Delete a label. The same `label_edit` write, with the tombstone flag set. */
  async deleteLabel(labelId: string): Promise<void> {
    this.ensureReady();
    await withQueryDeadline(
      this.sock!.addLabel(this.ownJidForAppState(), { id: labelId, deleted: true }),
      BAILEYS_QUERY_BUDGET_MS,
      'WhatsApp did not confirm the label delete in time',
    );
  }

  /**
   * A jid for the label-edit app-state write, which needs one but never uses it. The account's own
   * id is the honest choice — the write is about this account, not about a conversation.
   */
  private ownJidForAppState(): string {
    return this.sock?.user?.id ?? 'status@broadcast';
  }

  createChannel(name: string, description?: string): Promise<Channel> {
    return this.channels.createChannel(name, description);
  }

  deleteChannel(channelId: string): Promise<void> {
    return this.channels.deleteChannel(channelId);
  }

  muteChannel(channelId: string, mute: boolean): Promise<void> {
    return this.channels.muteChannel(channelId, mute);
  }

  demoteChannelAdmin(channelId: string, userId: string): Promise<void> {
    return this.channels.demoteChannelAdmin(channelId, userId);
  }

  transferChannelOwnership(channelId: string, newOwnerId: string): Promise<void> {
    return this.channels.transferChannelOwnership(channelId, newOwnerId);
  }

  getSubscribedChannels(): Promise<Channel[]> {
    return this.unsupported('getSubscribedChannels');
  }
  async getChannelById(channelId: string): Promise<Channel | null> {
    return this.channels.getChannelById(channelId);
  }

  async subscribeToChannel(inviteCode: string): Promise<Channel> {
    return this.channels.subscribeToChannel(inviteCode);
  }

  async unsubscribeFromChannel(channelId: string): Promise<void> {
    return this.channels.unsubscribeFromChannel(channelId);
  }

  // getChannelMessages is not wired: Baileys' newsletterFetchMessages returns the RAW query
  // BinaryNode with no library parser, so mapping it to ChannelMessage[] needs a verified
  // BinaryNode walk (or a live spike) that can't be validated without a WhatsApp session. Kept as a
  // documented adapter-gap in the engine capability matrix rather than shipped as an unverified walk.
  getChannelMessages(_channelId: string, _limit?: number): Promise<ChannelMessage[]> {
    return this.unsupported('getChannelMessages');
  }
  getContactStatuses(): Promise<Status[]> {
    return this.unsupported('getContactStatuses');
  }
  getContactStatus(_contactId: string): Promise<Status[]> {
    return this.unsupported('getContactStatus');
  }
  postTextStatus(text: string, options: StatusPostOptions): Promise<StatusResult> {
    return this.statusOps.postTextStatus(text, options);
  }
  postImageStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.statusOps.postImageStatus(media, options);
  }
  postVideoStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.statusOps.postVideoStatus(media, options);
  }

  postVoiceStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.statusOps.postVoiceStatus(media, options);
  }
  async deleteStatus(statusId: string): Promise<void> {
    return this.statusOps.deleteStatus(statusId);
  }
  getCatalog(): Promise<Catalog | null> {
    return this.catalog.getCatalog();
  }
  getProducts(options?: ProductQueryOptions): Promise<PaginatedProducts> {
    return this.catalog.getProducts(options);
  }
  getProduct(productId: string): Promise<Product | null> {
    return this.catalog.getProduct(productId);
  }
  getCatalogCollections() {
    return this.catalog.getCatalogCollections();
  }

  createCatalogCollection(name: string, productIds: string[]) {
    return this.catalog.createCatalogCollection(name, productIds);
  }

  createProduct(input: CatalogProductCreate): Promise<Product> {
    return this.catalog.createProduct(input);
  }
  updateProduct(productId: string, input: Omit<CatalogProductCreate, 'originCountryCode'>): Promise<Product> {
    return this.catalog.updateProduct(productId, input);
  }
  deleteProduct(productId: string): Promise<void> {
    return this.catalog.deleteProduct(productId);
  }
  async sendProduct(chatId: string, productId: string, body?: string): Promise<MessageResult> {
    const sock = this.ensureReadySocket();
    // Ahead of the catalog read, which walks every page of it over WhatsApp.
    this.messaging.assertRecipientForm(chatId);
    const product = await this.catalog.getProduct(productId, sock).catch((error: unknown) => {
      this.ensureReadySocket(sock);
      if (error instanceof EngineNotReadyError) throw markNothingSent(error);
      // Still 403, but no longer an EngineRefusedError: the send breaker counts WhatsApp refusing a
      // send, and a catalog read it refused says nothing about the account's send standing.
      if (error instanceof EngineRefusedError) throw markNothingSent(new ForbiddenException(error.message));
      // A lookup that timed out failed before the message was handed to WhatsApp, and so did any other failure
      // of this read: the write comes after it. A rate limit keeps its own class so the send breaker still sees it.
      if (error instanceof EngineTransportError && !(error instanceof EngineThrottledError)) {
        throw new EngineNotSentError(error.message);
      }
      throw markNothingSent(mapSendRefusal(error));
    });
    this.ensureReadySocket(sock);
    if (!product) {
      throw markNothingSent(new NotFoundException(`Product ${productId} not found in the session catalog`));
    }
    return this.messaging.sendProductMessage(chatId, product, body, sock);
  }
  // No catalog-level message primitive exists in Baileys (only the single-product {product}
  // content), so sendCatalog stays a documented library limitation.
  sendCatalog(_chatId: string, _body?: string): Promise<MessageResult> {
    return this.unsupported('sendCatalog');
  }
  /* eslint-enable @typescript-eslint/no-unused-vars */

  // ----- Events -----

  createCallLink(type: CallLinkType, startTime: number): Promise<string> {
    return this.messaging.createCallLink(type, startTime);
  }

  async rejectCall(callId: string): Promise<void> {
    return this.events.rejectCall(callId);
  }

  // ----- Helpers -----

  private ensureReadySocket(expected?: WASocket): WASocket {
    try {
      this.ensureReady();
    } catch (error) {
      throw markNothingSent(error);
    }
    if (!this.sock || (expected && this.sock !== expected)) {
      throw markNothingSent(new EngineNotReadyError());
    }
    return this.sock;
  }

  private normalizedSelfJid(): string {
    const phone = this.extractPhone(this.sock?.user?.id);
    return phone ? `${phone}@s.whatsapp.net` : '';
  }

  private unsupported(method: string): Promise<any> {
    return Promise.reject(new EngineNotSupportedError(method));
  }

  protected ensureReady(): void {
    this.lifecycle.ensureReady();
  }

  /** `628999:12@s.whatsapp.net` / `628999@s.whatsapp.net` -> `628999`. */
  private extractPhone(id: string | undefined): string | null {
    if (!id) {
      return null;
    }
    return id.split(':')[0].split('@')[0] || null;
  }
}
