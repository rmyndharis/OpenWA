/**
 * Engine capability matrix: for each `IWhatsAppEngine` method, the REAL availability on each
 * adapter — `wwjs` = whatsapp-web.js (the default engine), `baileys` = the browser-free
 * alternative.
 *
 * DERIVED — membership and the default. The method list is not hand-maintained: it is read from
 * `interfaces/whatsapp-engine.interface.ts` with the same member regex the parity gate
 * (`engine-parity.spec.ts`) applies, so a method added to the interface appears in the derived
 * matrix the moment it compiles and a removed one drops out. A method with no
 * curated entry defaults to `{wwjs: supported, baileys: supported}` — "plainly works on both" is
 * the common case and costs no line here.
 *
 * CURATED — availability truth. Introspection alone CANNOT derive whether a capability actually
 * works (an adapter body can exist and still not deliver), so every row that is more than the
 * default — a `not-available` cell on either adapter, or a `supported` row worth annotating — is
 * hand-curated in CURATED_CAPABILITY_EXCEPTIONS below. The curated fields:
 *  - `status`: 'supported' (the capability genuinely works end-to-end) or 'not-available' (the method
 *    either throws `EngineNotSupportedError`/`ChannelMediaNotSupportedError` at the adapter boundary
 *    → HTTP 501, OR the adapter claims support but the underlying library cannot deliver — a
 *    phantom-support case surfaced by source verification, e.g. wwjs catalog methods that log
 *    "not implemented" and return null/[] without throwing).
 *  - `rootCause` (present only when `not-available`): WHY it is not available, so a contributor knows
 *    exactly where to start. Three values:
 *      'adapter-gap'        — the underlying library HAS the capability; only the OpenWA adapter
 *                             wiring is missing. FIXABLE in this repo (a PR that calls the library
 *                             symbol the evidence points at).
 *      'library-limitation' — the underlying library exposes NO first-class symbol for this op. Not
 *                             fixable without a raw-proto/fork effort or an event-cache hack.
 *      'uncertain'          — source trace was inconclusive; needs a live spike.
 *
 * `evidence` cites the library symbol(s) that were inspected, so an engineer can open the exact file
 * and start wiring immediately. REQUIRED when at least one adapter is `not-available`; may also
 * annotate a newly-wired `supported` row with the symbols it now calls — such a row stays curated
 * until its evidence stops being worth a contributor's attention.
 *
 * `engine-parity.spec.ts` enforces exact correspondence between the derived matrix keys and the
 * interface methods, the throw-invariants it can observe in live adapter method bodies, and a
 * stale-curation fence: a curated entry naming a method that no longer exists on the interface
 * FAILS the spec instead of being silently dropped. It does not read the operator documentation
 * and cannot classify non-throwing phantom stubs. The `status`, `rootCause`, and `evidence` fields
 * therefore remain hand-curated, source-traced annotations that must be reviewed as adapters are
 * wired or libraries change.
 *
 * NOTE on phantom support: the drift gate's throw-heuristic cannot see adapter methods that silently
 * stub (return null/[] + a warn log) without throwing. The wwjs catalog rows (getCatalog/getProducts/
 * getProduct) used to be the live example — marked `not-available` here while their adapter bodies
 * did not throw — until the adapter stubs were replaced with explicit EngineNotSupportedError 501s,
 * so the throw-scan now sees them like every other unavailable row. If a future row must stay
 * non-throwing while `not-available`, the gate cannot verify it: keep it hand-tracked here (or make
 * the adapter throw). getContactStatus/getContactStatuses were on this list until #714 wired them on
 * whatsapp-web.js; their rows say `supported` and the adapter really does read stories, so they no
 * longer belong here.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';

export type CapabilityStatus = 'supported' | 'not-available';
export type RootCause = 'adapter-gap' | 'library-limitation' | 'uncertain';

export interface AdapterCapability {
  status: CapabilityStatus;
  /** Present only when `status === 'not-available'`. */
  rootCause?: RootCause;
}

export interface MethodCapability {
  wwjs: AdapterCapability;
  baileys: AdapterCapability;
  /** Cited library symbols (baileys; wwjs). Required when at least one adapter is not-available. */
  evidence?: string;
}

/**
 * The hand-curated half: every method whose capability is more than the supported/supported
 * default. Adding a plain supported/supported row here is a no-op by construction (the derivation
 * already produces it); an entry whose method leaves the interface is a fence failure, not a
 * silent drop.
 */
export const CURATED_CAPABILITY_EXCEPTIONS: Record<string, MethodCapability> = {
  upsertLabel: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      "baileys addLabel(jid, LabelActionBody{id,name?,color?,deleted?}) (Socket/chats.d.ts) emits one `label_edit` app-state patch indexed by ['label_edit', id] (Utils/chat-utils.js), so create and update are the same write; whatsapp-web.js 1.34.8 exposes getLabels/getLabelById/getChatLabels/getChatsByLabelId/addOrRemoveLabels (index.d.ts) and nothing that edits a label itself",
  },
  deleteLabel: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'baileys the same addLabel write with deleted:true (LabelActionBody.deleted, Types/Label.d.ts → labelEditAction.deleted, Utils/chat-utils.js); whatsapp-web.js has no label delete',
  },
  getChatsByLabel: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence:
      "wwjs Client.getChatsByLabelId(labelId) (index.d.ts); baileys exposes label WRITES only (Socket/chats.d.ts addLabel/addChatLabel/removeChatLabel) with no query at all — Types/Label.d.ts is types-only, so listing a label's chats needs an app-state cache fed by the label-association sync events",
  },
  addParticipants: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs WAWebGroupModifyParticipantsJob.addGroupParticipants, one request for everybody named, sent in-page by the adapter (GroupChat.addParticipants of the library sends one per person) and answered by the code WhatsApp gave each person or, for a refused request, by its own; allowed to whom participants.canAdd() lets add, and where the page's WAWebChatSendMessages has no sendGroupInviteMessage (the library's invitation sender, gone on current WhatsApp Web builds) an invite-only participant is a 403 and no invite is sent; baileys groupParticipantsUpdate(jid,pids,'add') → per-jid [{status:'200'|error}] (Socket/groups.js); per-participant results surface on the HTTP `results` field, a total refusal throws",
  },
  approveGroupMembershipRequests: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs WAWebGroupMembershipRequestsActionJob.membershipApprovalRequestAction, one request for everybody named, sent in-page by the adapter (Client.approveGroupMembershipRequests of the library sends one per person and drops the code of a refused request), no ids = every pending request; baileys groupRequestParticipantsUpdate(jid, pids, 'approve') → per-jid [{status:'200'|error, jid}] (Socket/groups.d.ts; groups.js), which has no act-on-all form, so an omitted list enumerates groupRequestParticipantsList first",
  },
  archiveChat: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs Client.archiveChat(chatId)/unarchiveChat(chatId) → Promise<boolean> (index.d.ts) — the CLIENT methods, not Chat.archive(), which resolves void. They only raise the change in the page, so the adapter waits for it there and answers the state of the chat; baileys chatModify({archive,lastMessages}, jid) (Types/Chat.d.ts) keyed to the chat's last message in memory, else the newest stored one, else sent with an empty range for a chat the session knows, which WhatsApp applies as well; an unknown id resolves false",
  },
  getBlockedContacts: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs Client.getBlockedContacts() → Contact[] models (index.d.ts) — mapped to neutral ids via readWid; baileys fetchBlocklist() → bare jid strings (Socket/chats.d.ts; chats.js) — an unanswered query would resolve [] (query() swallows its timeout), so the adapter bounds it with its own deadline',
  },
  clearChatMessages: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs Chat.clearMessages() → boolean (index.d.ts); the injected sendClearChat returns false for an unknown chat (Injected/Utils.js); baileys chatModify({clear:true,lastMessages}, jid) (Types/Chat.d.ts) — keyed to the chat's last message in memory or stored, so a chat with neither resolves false",
  },
  createGroup: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'baileys <create> request to @g.us, the one Socket/groups.js groupCreate sends, whose answer marks who WhatsApp did not add with an `error` the library drops. wwjs WAWebGroupCreateJob.createGroup(settings, participants), run in-page by the adapter: Client.createGroup hands it announce and restrict as the opposite of what the job reads and drops the status of a refusal; on WhatsApp Web 2.3000.1056699981 the job is defined only once WAWebNewGroupFlowLoadable has loaded, which the adapter loads in the page first. Measured live for #2186: the group was created with its participant added',
  },
  deleteContact: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs Client.deleteAddressbookContact(phoneNumber) → void (index.d.ts; the parameter is misspelled `honeNumber` upstream, positional so harmless); baileys removeContact(jid) (Socket/chats.d.ts). wwjs addresses the entry by PHONE, baileys by JID — the adapter converts',
  },
  deleteGroupPicture: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs WAWebContactProfilePicThumbBridge.requestDeletePicture(wid), sent in-page by the adapter (the request GroupChat.deletePicture() sends only when the page already holds the picture), answered by its status: 2xx success, 408/423/429/5xx a retryable 503, any other code EngineRefusedError, and a build without the job answers 501; baileys removeProfilePicture(groupJid) (Socket/groups.d.ts) — the same call used for the own account, addressed at the group JID',
  },
  demoteParticipants: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs WAWebModifyParticipantsGroupAction.demoteParticipants(chat, participants) → {status: 207, participants: [{userWid, code}]}, called in-page by the adapter with the members the page lets the account change (GroupChat.demoteParticipants answers {status: 200} for whatever the codes are); baileys groupParticipantsUpdate(jid,pids,'demote') → per-jid [{status}] (Socket/groups.js)",
  },
  editMessage: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs Message.edit(content,options?) (index.d.ts; MessageEditOptions), whose answer is null for a message that cannot be edited any more and carries isSendFailure when the edit was not sent; baileys Editable.edit?: WAMessageKey on the text content variant (Types/Message.d.ts, AnyRegularMessageContent) via sendMessage(jid,{text,edit:key})',
  },
  getCatalogCollections: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence: 'Baileys getCollections in Socket/business.d.ts returns the linked business collections.',
  },
  createCatalogCollection: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence: 'scripts/patch-baileys-own-catalog.js adds the own-business create collection mutation.',
  },
  createProduct: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'Baileys productCreate in Socket/business.d.ts performs a native own-account catalog mutation; wwjs has no catalog mutation API',
  },
  updateProduct: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'Baileys productUpdate in Socket/business.d.ts performs a native own-account catalog mutation; wwjs has no catalog mutation API',
  },
  deleteProduct: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'Baileys productDelete in Socket/business.d.ts performs a native own-account catalog mutation; wwjs has no catalog mutation API',
  },
  getCatalog: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'baileys getCollections(jid) (Socket/business.d.ts) → first collection synthesized into Catalog metadata at BaileysCatalog (adapters/baileys-catalog.ts; #905); wwjs index.d.ts has NO Client.getCatalog (0 hits) — adapter throws EngineNotSupportedError',
  },
  transferChannelOwnership: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'baileys newsletterChangeOwner(jid, newOwnerJid) → void via executeWMexQuery QueryIds.CHANGE_OWNER (Socket/newsletter.d.ts; newsletter.js) — refusal verified live as a server round trip (418ms, WhatsApp code named). wwjs Client.transferChannelOwnership exists and is typed Promise<boolean> (index.d.ts), and its page function WAWebChangeNewsletterOwnerAction.changeNewsletterOwnerAction is present, but on Web 2.3000.1044824727-alpha it rejects LOCALLY with contact-not-found-in-newsletter-subscriber-list: 4-9ms against a 352-531ms known-server baseline taken in the same page, unchanged by subscribing the target, promoting it to admin, or restarting the session. WAWebCollections.NewsletterMetadataCollection.update — the only repopulation path, and the line transferChannelOwnership itself calls for an uncached channel — is undefined',
  },
  demoteChannelAdmin: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'baileys newsletterDemote(jid, userJid) → void via executeWMexQuery QueryIds.DEMOTE (Socket/newsletter.d.ts; newsletter.js). wwjs Client.demoteChannelAdmin exists and is typed Promise<boolean> (index.d.ts) but its page body calls window.require("WAWebDemoteNewsletterAdminAction").demoteNewsletterAdmin (Client.js), a function WhatsApp Web no longer provides — measured live on Web 2.3000.1044824727-alpha (unpinned): TypeError "demoteNewsletterAdmin is not a function", while muteChannel answered 200 on the same session. A module probe in that page shows the module still resolves and only the function is missing, and the alternative path (WAWebNewsletterDemoteAdminJob.demoteNewsletterAdminAction) is undefined too, so there is no sibling module to retarget. Neither library exposes a promote counterpart',
  },
  muteChat: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'baileys chatModify({mute: <epoch milliseconds> | null}) (ChatModification, Types/Chat.d.ts) → MuteAction.muteEndTimestamp (Utils/chat-utils.js); wwjs Client.muteChat(chatId, unmuteDate)/unmuteChat(chatId) (index.d.ts), which floors getTime()/1000 before the page write (Client.js)',
  },
  getGroupMembershipRequests: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs Client.getGroupMembershipRequests(groupId) → raw page-context store objects {id, addedBy, parentGroupId, requestMethod, t} (index.d.ts; Client.js) — wids read via readWid for the #747 $1 rename; baileys groupRequestParticipantsList(jid) → bare wire attrs [{jid, request_method, request_time}] (Socket/groups.d.ts; groups.js)',
  },
  getChannelMessages: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'adapter-gap' },
    evidence:
      'baileys Socket/newsletter.d.ts newsletterFetchMessages(jid,count,since,after) returns RAW BinaryNode of <message_updates> (newsletter.js) — adapter unwired AND no exposed library parser (BinaryNode→ChannelMessage mapping is the work); wwjs Channel.fetchMessages (Channel.js)',
  },
  getChatHistory: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence:
      'baileys only fetchMessageHistory(count,oldestKey,oldestTs) (Socket/business.d.ts) returns a sync-token string; messages arrive later via messaging-history.set event — no synchronous per-chat fetchMessages; wwjs Chat.fetchMessages (Chat.js)',
  },
  getChatLabels: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence:
      'baileys no getChatLabels in lib/**/*.d.ts; Types/LabelAssociation.d.ts defines ChatLabelAssociation but no query fn (only addChatLabel/removeChatLabel writes @chats.d.ts); wwjs Client.getChatLabels (Client.js)',
  },
  getContactStatus: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence:
      'baileys fetchStatus (Socket/chats.d.ts via USyncStatusProtocol) = about/profile text only, NOT 24h stories — no story getter in lib',
  },
  getContactStatuses: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence: 'baileys fetchStatus = about text only; no story enumerate in lib',
  },
  getLabelById: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence:
      'baileys no getLabel/getLabelById in lib/**/*.d.ts (Types/Label.d.ts has only Label interface + LabelColor enum + LabelActionBody); derivable only from an app-state-sync label cache; wwjs picks from Client.getLabels (Client.js), since Client.getLabelById (Client.js) throws page-side for an unknown id',
  },
  getLabels: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence:
      'baileys no getLabel/fetchLabel in lib/**/*.d.ts; chats.d.ts + business.d.ts expose ONLY writes; derivable only from an app-state-sync event cache; wwjs Client.getLabels (Client.js)',
  },
  getMessageReactions: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence:
      'baileys no getReactions/fetchReactions; reactions exist only as event-augmented WAMessage.reactions (proto.IReaction @WAProto/index.d.ts) via messages.reaction event; adapter does not persist them into its store; wwjs Message.getReactions (Message.js)',
  },
  getMessageReceipts: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence:
      'baileys no getReceipts/fetchReceipts on socket or store; receipts arrive only via message-receipt.update event; wwjs Client.getMessageById (Client.js) resolves any message the page holds, then Message.getInfo (Message.js), which answers null for a received message',
  },
  getProduct: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'baileys getCatalog cursor-walk then find-by-id (compose-and-filter over the full catalog; adapters/baileys-catalog.ts; #905); wwjs no Client.getProduct — only page-internal getProductMetadata (Utils.js), not a public Client fn — adapter throws EngineNotSupportedError',
  },
  getProducts: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'baileys getCatalog({jid,limit,cursor}) (Socket/business.d.ts) cursor-walked in full, then page/limit sliced at the adapter (adapters/baileys-catalog.ts; #905); wwjs no Client.getProducts in index.d.ts (0 hits) — adapter throws EngineNotSupportedError',
  },
  getSubscribedChannels: {
    wwjs: { status: 'supported' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence:
      'baileys no enumerate-newsletters fn; 18 of the 19 Socket/newsletter.d.ts newsletter members are per-jid (only newsletterCreate is not) (newsletterMetadata requires a key; newsletterSubscribers returns the count of ONE). Only the newsletter EVENT surfaces jids opportunistically (incremental, not list-all); wwjs Client.getChannels (Client.js)',
  },
  joinGroupViaInviteCode: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs WAWebGroupInviteJob.joinGroupViaInvite(code), run in the page by the adapter the way Client.acceptInvite (index.d.ts; Client.js) calls it, answering res.gid._serialized or res.gid.$1; a build without the job answers 501, a group that has an admin approve new members is told apart as a request sent, and the status the job rejects with decides the rest (408/423/429/5xx a retryable 503, any other status the invalid invite); baileys groupAcceptInvite(code) → string|undefined (Socket/groups.d.ts) — undefined mapped to a thrown error',
  },
  pinChat: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'baileys chatModify({pin: boolean}) (ChatModification, Types/Chat.d.ts) -> pinAction indexed by [pin_v1, jid] (Utils/chat-utils.js); wwjs Client.pinChat/unpinChat (index.d.ts), which resolve the NEW pin state and enforce MAX_PIN_COUNT = 3 page-side (Client.js), before the change is stored: the adapter waits for it and answers the state of the chat',
  },
  pinMessage: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs WAWebSendPinMessageAction.sendPinInChatMsg, run in the page by the adapter the way the build takes it: one options object {msg, pinType, pinExpiryDurationOption} on current builds, which Message.pin(duration) → boolean (index.d.ts) cannot call because it passes three positional arguments (Injected/Utils.js), and Message.pin itself on a build whose sender still takes them. A send that did not go through, an unknown message, a duration the page has no option for and a chat with a contact the account blocked (the page rejects ContactBlocked before it sends) map to EngineRefusedError, and a ServerStatusCodeError of the group read the sender makes first is answered by its status (408/423/429/5xx a retryable 503); a build with neither shape answers 501. baileys sendMessage(jid,{pin:key,type:PinInChat.Type.PIN_FOR_ALL,time}) (Types/Message.d.ts) — NOT chatModify({pin}), which pins the CHAT in the chat list',
  },
  probeLiveness: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'Both implement it, but not to the same depth, which is what the optional marker on the interface allows: wwjs races a real Client.getState() round trip against a 10s timeout (WwebjsLifecycle.probeLiveness, wwebjs-lifecycle.ts) and answers alive inside the bounded navigation re-inject window; baileys returns a local check, status === READY && sock != null (BaileysLifecycle.probeLiveness, baileys-lifecycle.ts), because its keepalive already emits a close event within ~35s. So a wedged wwjs page is caught by the probe, while a wedged baileys socket is caught by the transport rather than here',
  },
  promoteParticipants: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs WAWebModifyParticipantsGroupAction.promoteParticipants(chat, participants) → {status: 207, participants: [{userWid, code}]}, called in-page by the adapter with the members the page lets the account change (GroupChat.promoteParticipants answers {status: 200} for whatever the codes are); baileys groupParticipantsUpdate(jid,pids,'promote') → per-jid [{status}] (Socket/groups.js)",
  },
  removeParticipants: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs WAWebModifyParticipantsGroupAction.removeParticipants(chat, participants) → {status: 207, participants: [{userWid, code}]}, called in-page by the adapter with the members the page lets the account change (GroupChat.removeParticipants answers {status: 200} for whatever the codes are); baileys groupParticipantsUpdate(jid,pids,'remove') → per-jid [{status}] (Socket/groups.js)",
  },
  rejectGroupMembershipRequests: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "same shapes as approveGroupMembershipRequests with the 'Reject' action of the request (wwjs) / the 'reject' update action (baileys groups.js)",
  },
  createCallLink: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'baileys createCallLink(type, {startTime}, timeoutMs) (Socket/chats.d.ts) resolves the bare link_create token (Socket/chats.js), assembled behind CALL_VIDEO_PREFIX / CALL_AUDIO_PREFIX (Defaults/index.d.ts); wwjs Client.createCallLink(startTime, callType) (index.d.ts) resolves the finished link or an empty string (Client.js)',
  },
  rejectCall: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      "baileys rejectCall(callId, callFrom) (Socket/messages-recv.d.ts) with the raw `from` JID cached from the 'offer' call event (Types/Call.d.ts); measured live on 2026-09-17 with 7.0.0-rc14, a real call fired call.received then call.rejected and auto-reject stopped the caller's phone at once. wwjs Call.reject() exists and is typed Promise<void> (index.d.ts) on the Call from the client 'call' event (index.d.ts), but measured live on 2026-09-17 on OpenWA 0.23.4 with WhatsApp Web 2.3000.1047471845-alpha the reject resolved and OpenWA logged the call as auto-rejected while the caller's phone kept ringing until it timed out. The cause is not established. The page function Call.reject() runs, WWebJS.rejectCall, carries upstream #201832 (shipped in 1.34.8), which reads getMaybeMePnUser()._serialized || $1",
  },
  requestPairingCode: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'Curated for a hazard, not a gap: both engines return a code. wwjs Client.requestPairingCode ' +
      '(Client.js) runs in the shared WhatsApp Web page and calls ' +
      'setPairingType + initializeAltDeviceLinking before startAltLinkingFlow (on PairingCodeLinkUtils ' +
      'before 1.34.8, on WAWebAltDeviceLinkingApi since), checking no precondition; measured twice on ' +
      'the earlier release (2026-09-17, 2026-09-18) a request for a number that ' +
      'already had a linked session was followed within about a minute by WhatsApp revoking that ' +
      'device, whatsapp-web.js deleting its credentials and the session returning to qr_ready. It ' +
      'also arms an in-page 3-minute re-request interval that mints a fresh code and notifies the ' +
      'phone on every tick. The interval lives in the page, so it dies with the next WhatsApp Web ' +
      'reload (roughly every 20s while UNPAIRED) and with the session; the library does expose ' +
      'cancelPairingCode, but it returns the page to QR mode, which is not what a retry wants. ' +
      'The gateway answers 409 before asking, on whatsapp-web.js only, for a number that is the stored ' +
      'phone of another of its sessions; it cannot see a link made on another gateway or only on the phone. ' +
      'baileys requestPairingCode ' +
      '(Socket/socket.js) writes only its own creds and sends one link_code_companion_reg IQ, ' +
      'with no shared page; no side effect was observed there.',
  },
  sendCatalog: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'not-available', rootCause: 'library-limitation' },
    evidence:
      'baileys AnyMessageContent (Types/Message.d.ts) has no catalog key — only {product} single-product + product_catalog_edit/add/delete CRUD (Socket/business.js); wwjs no Client.sendCatalog in index.d.ts (0 hits)',
  },
  sendProduct: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'baileys AnyRegularMessageContent {product: WASendableProduct} (Types/Message.d.ts) — adapter resolves the product via getCatalog then sends the snapshot with businessOwnerJid=self (adapters/baileys-messaging.ts; #905); wwjs no Client.sendProduct — Product/Order are inbound-only parsers',
  },
  subscribeToPresence: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      "baileys presenceSubscribe(toJid) (Socket/chats.d.ts) + the 'presence.update' event carrying a per-participant PresenceData map (Types/Events.d.ts, Types/Chat.d.ts); whatsapp-web.js 1.34.8 has only sendPresenceAvailable/sendPresenceUnavailable (index.d.ts), which publish the ACCOUNT's own presence — it exposes no subscribe and emits no presence event",
  },
  starMessage: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs WAWebChatSendMessages.sendStarMsgs(chat, [msg], star), run in-page by the adapter after the page's own canStarMsg, a refusal when it says no: Message.star()/unstar() → Promise<void> (index.d.ts) say nothing, and are the call only on a build without those functions; baileys chatModify({star:{messages:[{id,fromMe}],star}}, jid) (Types/Chat.d.ts) — needs the stored key's fromMe, since the same id means different messages depending on direction",
  },
  setGroupDescription: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs WAWebGroupModifyInfoJob.setGroupDescription({desc, groupWid, newDescId, prevDescId}), sent in-page by the adapter and answered by its status: 2xx success, 408/423/429/5xx a retryable 503, any other code EngineRefusedError, and a build without the job answers 501. Stock 1.34.8 GroupChat.setDescription() calls that job positionally, whereas the job takes a single options object, so the adapter bypasses GroupChat.setDescription() and invokes the page job directly. setGroupSubject in the same module is still positional and is unaffected. The options-object call was measured live on wwjs 1.34.7: set reads back, empty string clears. baileys groupUpdateDescription(jid, description?) (Socket/groups.d.ts)',
  },
  setGroupEphemeral: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs 1.34.8 exposes NO ephemeral setter — 0 hits for ephemeral in index.d.ts; only a create-time messageTimer option (Client.js); adapter throws EngineNotSupportedError; baileys groupToggleEphemeral(jid, ephemeralExpiration) (Socket/groups.d.ts)',
  },
  setGroupMemberLabel: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs 1.34.8 exposes NO member-label setter: 0 hits for memberLabel or member tag in index.d.ts and src/; adapter throws EngineNotSupportedError; baileys relayMessage(jid, message, {messageId}) (Socket/messages-send.d.ts) with the GROUP_MEMBER_LABEL_CHANGE protocol message that updateMemberLabel(jid, memberLabel) (messages-send.js) sends too, but without telling the id that WhatsApp acknowledges',
  },
  setGroupInfoAdminsOnly: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs WAWebSetPropertyGroupAction.setGroupProperty(chat, 'restrict', 1|0), sent in-page by the adapter (the call GroupChat.setInfoAdminsOnly() makes), answered the same way as the announce setting, and a build without the job answers 501; baileys groupSettingUpdate(jid, 'locked'|'unlocked') (Socket/groups.d.ts)",
  },
  setGroupMemberAddMode: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs WAWebSetPropertyGroupAction.setGroupProperty(chat, 'member_add_mode', 0|1), sent in-page by the adapter (the call GroupChat.setAddMembersAdminsOnly() makes), answered the same way as the announce setting, and a build without the job answers 501; baileys groupMemberAddMode(jid,'admin_add'|'all_member_add') (Socket/groups.d.ts). NOT a groupSettingUpdate option on either engine. Read side disagrees between engines and with wwjs's own types: baileys GroupMetadata.memberAddMode is a boolean where true = all_member_add (Socket/groups.js), while wwjs stores WhatsApp's raw strings (GroupChat.js) despite index.d.ts declaring a boolean with the OPPOSITE sense — both are normalised to 'all'|'admins' at the adapter",
  },
  setGroupMessagesAdminsOnly: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs WAWebSetPropertyGroupAction.setGroupProperty(chat, 'announcement', 1|0), sent in-page by the adapter (the call GroupChat.setMessagesAdminsOnly() makes), answered by the response union it resolves or the status it rejects with: 2xx success, 408/423/429/5xx a retryable 503, any other code or the page's own refusal EngineRefusedError, and a build without the job answers 501; baileys groupSettingUpdate(jid, 'announcement'|'not_announcement') (Socket/groups.d.ts)",
  },
  setGroupPicture: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs WAWebContactProfilePicThumbBridge.sendSetPicture(wid, thumbnail, picture) with the group id, sent in-page by the adapter (the call GroupChat.setPicture() makes, which reads every status as false), answered by its status: 2xx success, 408/423/429/5xx a retryable 503, any other code or a picture the page says the account may not set EngineRefusedError, and a build without the job answers 501; the own account is setProfilePicture; baileys updateProfilePicture(groupJid, WAMediaUpload) (Socket/groups.d.ts)',
  },
  setGroupSubject: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs WAWebGroupModifyInfoJob.setGroupSubject(wid, subject), sent in-page by the adapter (the call GroupChat.setSubject() makes, which reads every status as false), answered by its status: 2xx success, 408/423/429/5xx a retryable 503, any other code EngineRefusedError, and a build without the job answers 501; baileys groupUpdateSubject(jid, subject) (Socket/groups.d.ts)',
  },
  setOnlinePresence: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs Client.sendPresenceAvailable()/sendPresenceUnavailable() (index.d.ts); baileys sendPresenceUpdate('available'|'unavailable') with no jid — the global <presence> form, distinct from per-chat <chatstate> (Socket/chats.js). A successful call is remembered on the engine and re-applied once on each connection open, because markOnlineOnConnect re-broadcasts available",
  },
  setProfileName: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs Client.setDisplayName(displayName) → boolean (index.d.ts; false → adapter throws); baileys updateProfileName(name) (Socket/chats.d.ts)',
  },
  deleteProfilePicture: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'baileys removeProfilePicture(ownJid) (Socket/groups.d.ts), the same symbol deleteGroupPicture already uses, resolving void; wwjs WAWebContactProfilePicThumbBridge.requestDeletePicture(ownWid), sent in-page by the adapter (the call Client.deleteProfilePicture() makes, which reads every status as false), answered by its status: 2xx success, 408/423/429/5xx a retryable 503, any other code EngineRefusedError, and a build without the job answers 501',
  },
  setProfilePicture: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs WAWebContactProfilePicThumbBridge.sendSetPicture(ownWid, thumbnail, picture), sent in-page by the adapter (the call Client.setProfilePicture() makes, which reads every status as false), answered by its status: 2xx success, 408/423/429/5xx a retryable 503, any other code or a picture the page says the account may not set EngineRefusedError, and a build without the job answers 501; baileys updateProfilePicture(ownJid, WAMediaUpload) (Socket/chats.d.ts)',
  },
  setProfileStatus: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs Client.setStatus(status) (index.d.ts) calls setMyStatus of WAWebContactStatusBridge in the page, which WhatsApp Web builds from about mid November 2026 no longer export (the About text became an expiring text status, set through modules the library does not call): the adapter asks the page for it and answers 501 on such a build; baileys updateProfileStatus(status) (Socket/chats.d.ts)',
  },
  subscribeToChannel: {
    wwjs: { status: 'not-available', rootCause: 'adapter-gap' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs Client.subscribeToChannel(channelId) → boolean (index.d.ts; Client.js) takes a CHANNEL id, not the interface's invite code, and getChannelByInviteCode(inviteCode) (index.d.ts; Client.js) is the invite→channel bridge — the adapter used to pass the invite code straight in and fabricate a Channel from the returned boolean; now an honest EngineNotSupportedError pending a verified two-step wiring; baileys newsletterMetadata('invite', code) + newsletterFollow (Socket/newsletter.d.ts)",
  },
  upsertContact: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      "wwjs Client.saveOrEditAddressbookContact(phoneNumber, firstName, lastName, syncToAddressbook=false) → void (index.d.ts; Client.js) — lastName is positional and required, so an absent one is passed as ''; baileys addOrEditContact(jid, IContactAction{firstName,fullName,saveOnPrimaryAddressbook}) (Socket/chats.d.ts; WAProto IContactAction)",
  },
  votePoll: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs Message.vote(selectedOptions: string[]) (index.d.ts) matches poll options BY NAME against msg.pollOptions and throws a bare STRING on a non-poll target (Message.js); baileys sendMessage(jid, { pollVote: { key, selectedOptions, messageSecret? } }) (Types/Message.d.ts, since 7.3.0) in a one-to-one chat or a group: any other jid, and a key of another chat than the vote goes to, is a Boom 400 (assertAddonChat, Socket/messages-send.js), so the adapter answers 501 for a poll elsewhere and names the chat it votes in. It hands over the texts it matched in the stored poll, and the secret of that poll: the library sends a text the poll does not offer, more options than it allows, and a vote on a poll that has ended, as they are',
  },
  sendAlbumMessage: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs 1.34.8 builds no album header or media association (0 hits for albumMessage in src/ and index.d.ts); baileys sendMessage({ album: { expectedImageCount, expectedVideoCount } }) sends the header, and a photo sent with albumParentKey (Types/Message.d.ts) gets a MEDIA_ALBUM messageAssociation to it (Utils/messages.js)',
  },
  sendInteractiveMessage: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'Baileys sendMessage({interactive:{body,nativeFlow}}), Types/Interactive.d.ts NativeFlowButton and LimitedTimeOfferOptions (7.3.1); whatsapp-web.js has no reliable outbound interactive button path. Actual client rendering varies; live delivery is not claimed.',
  },
  clickButton: {
    wwjs: { status: 'not-available', rootCause: 'library-limitation' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs has no interactive button-reply send path; baileys sendMessage({buttonReply,type}) / sendMessage({listReply}) for buttonsMessage, templateMessage and listMessage (Types/Message.d.ts ButtonReplyInfo / listReply; Utils/messages.js). Native-flow interactiveMessage has no helper and is unverified: the adapter sends a template buttonReply, not InteractiveResponseMessage, and must not be advertised as fully supported until a live business native-flow prompt confirms the server accepts it',
  },
  unpinMessage: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs the same sender with the unpin type (UNPIN_FOR_ALL, no duration option), or Message.unpin() → boolean (index.d.ts) on a build whose sender still takes positional arguments (Injected/Utils.js); a send that did not go through → EngineRefusedError, a build with neither shape answers 501; baileys sendMessage(jid,{pin:key,type:PinInChat.Type.UNPIN_FOR_ALL}) — `time` is ignored when unpinning',
  },
  unsubscribeFromChannel: {
    wwjs: { status: 'supported' },
    baileys: { status: 'supported' },
    evidence:
      'wwjs WAWebNewsletterUnsubscribeAction.unsubscribeFromNewsletterAction(channel, options), sent in-page by the adapter with the lookups and arguments of Client.unsubscribeFromChannel(channelId, options?) → boolean (index.d.ts; Client.js), which reads every status as false: 2xx success, 408/423/429/5xx a 503 that says the outcome is unknown (a retryable status of this write cannot promise nothing changed), any other status, a channel the page does not hold and a channel the account owns EngineRefusedError; baileys newsletterUnfollow(jid) (Socket/newsletter.d.ts)',
  },
};

/**
 * Extract every callable method name on `IWhatsAppEngine` (including optional and inherited
 * members across extended capability interfaces) using the TypeScript AST and type checker.
 */
export function extractInterfaceMethodsFromFile(interfacePath: string): string[] {
  const program = ts.createProgram([interfacePath], {
    noLib: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    skipLibCheck: true,
  });
  const sourceFile = program.getSourceFile(interfacePath);
  if (!sourceFile) {
    throw new Error(`Cannot derive the engine capability matrix: failed to parse ${interfacePath}`);
  }
  const iface = sourceFile.statements.find(
    (stmt): stmt is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(stmt) && stmt.name.text === 'IWhatsAppEngine',
  );
  if (!iface) {
    throw new Error(`Cannot derive the engine capability matrix: IWhatsAppEngine not found in ${interfacePath}`);
  }
  const checker = program.getTypeChecker();
  const type = checker.getTypeAtLocation(iface);
  const names = new Set<string>();
  for (const sym of type.getProperties()) {
    const isMethod =
      (sym.flags & ts.SymbolFlags.Method) !== 0 ||
      Boolean(sym.valueDeclaration && ts.isMethodSignature(sym.valueDeclaration));
    if (isMethod) {
      names.add(sym.name);
    }
  }
  return [...names].sort();
}

function readInterfaceMethods(): string[] {
  // The interface SOURCE is the inventory's source of truth, so it is read from disk when the
  // matrix is first derived - lazily, on the first engineCapabilityMatrix() call, never at import.
  // Two layouts resolve it: this file among its sources (ts-jest / ts-node), and this file compiled
  // into dist inside a checkout (dist/engine -> ../../src/engine).
  const candidates = [
    join(__dirname, 'interfaces', 'whatsapp-engine.interface.ts'),
    join(__dirname, '..', '..', 'src', 'engine', 'interfaces', 'whatsapp-engine.interface.ts'),
  ];
  const interfacePath = candidates.find(p => existsSync(p));
  if (!interfacePath) {
    throw new Error(
      `Cannot derive the engine capability matrix: the interface source was not found (tried ${candidates.join(', ')}). ` +
        'The matrix is derived from src/engine/interfaces/whatsapp-engine.interface.ts, which must be present.',
    );
  }
  return extractInterfaceMethodsFromFile(interfacePath);
}

/**
 * Derive the full matrix: one row per interface method, the curated exception where there is one,
 * the supported/supported default where there is not. Entries keyed by a name that is not on the
 * interface are not reachable from here — the parity gate's stale-curation fence is what makes
 * that visible instead of silent.
 */
function deriveEngineCapabilityMatrix(): Record<string, MethodCapability> {
  const matrix: Record<string, MethodCapability> = {};
  for (const method of readInterfaceMethods()) {
    // Copy, never alias: a consumer mutating its matrix row (or an adapter cell on it) must not
    // write through into CURATED_CAPABILITY_EXCEPTIONS, which every future derivation reads.
    matrix[method] = copyCapability(
      CURATED_CAPABILITY_EXCEPTIONS[method] ?? {
        wwjs: { status: 'supported' },
        baileys: { status: 'supported' },
      },
    );
  }
  return matrix;
}

/** A two-level copy — exactly the shape MethodCapability has, so the derived row shares no object
 * with the curated table it came from. */
function copyCapability(entry: MethodCapability): MethodCapability {
  const copy: MethodCapability = { wwjs: { ...entry.wwjs }, baileys: { ...entry.baileys } };
  if (entry.evidence !== undefined) copy.evidence = entry.evidence;
  return copy;
}

/**
 * The derived matrix, produced on FIRST CALL and memoized. Deriving at module load meant importing
 * this module read `whatsapp-engine.interface.ts` from disk at import time — harmless for the spec
 * and docs gates that are its only consumers today, but a runtime import from a dist-only
 * deployment image would have crashed at import. Lazy derivation moves that failure to CALL time,
 * where the loud named error in readInterfaceMethods still names the fix; if a dist-only runtime
 * consumer ever appears for real, making the matrix a build-time artifact is the fix, not this
 * cache. The memoized object is shared across callers exactly like the const it replaced, and
 * derivation copies each row, so no caller can alias CURATED_CAPABILITY_EXCEPTIONS.
 */
let cachedMatrix: Record<string, MethodCapability> | undefined;

export function engineCapabilityMatrix(): Record<string, MethodCapability> {
  cachedMatrix ??= deriveEngineCapabilityMatrix();
  return cachedMatrix;
}
