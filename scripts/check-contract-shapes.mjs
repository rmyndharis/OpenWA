#!/usr/bin/env node
/**
 * Shape gate: the hand-written wire types of all five clients (the JavaScript SDK's types.ts, the
 * dashboard's api.ts, the Python TypedDicts, the Go structs and the Java records) against the DTO
 * schemas of the committed openapi.json. Both directions of the traffic are mapped: response
 * payloads and request bodies alike.
 *
 * This is the contract verification the repo previously had in name only: every existing gate
 * checks WHICH routes/events/methods exist, none checks request/response body SHAPES — the mocks
 * in each client's own suite are a circular oracle. Why a source-parsing script rather than
 * type-level assertions against a generated contract view: deep comparisons through schema trees
 * this large were observed driving the TypeScript 6 checker to composition-dependent verdicts (the
 * same pair failing in one file, silently passing in another — instantiation-budget degradation),
 * which is worse than no gate at all. Comparing parsed declarations against JSON schemas is
 * deterministic, and it is the same mechanism the other check-* gates trust.
 *
 * Everywhere the vocabulary IS compared member by member: TypeScript type aliases and `as const`
 * tuple unions, Python Literals, Go const blocks and Java enum constants (by their `@SerializedName`,
 * or the constant's own name when it has none, which is what Gson emits; a bare `UNKNOWN` is the
 * decode-only sentinel and is skipped), whether the field carries one member or a list of them.
 *
 * One exception, in Java only: Gson serializes an enum constant by name, i.e. as a JSON string, so
 * a NUMERIC enum cannot be modelled as a Java enum without a custom adapter: the wire would carry
 * "86400" for a field the contract types as a number. Those components stay `Integer` and their
 * literal set is gated on the other four clients instead. Java also cannot express requiredness
 * through a record, which is why it alone runs with compareOptionality=false.
 *
 * What one comparison covers, per mapped pair: field-name sets in both directions, required vs
 * optional (hand `?` vs the schema's `required` array), and, for fields whose contract side reduces
 * to a simple token (primitive, enum literal set, array of those, null union), the hand token itself,
 * which is what catches `string` widened to `string | number` or a re-ordered enum growing a
 * member. A hand type no parser reduces to a token (an alias that is not exported, a TypeScript
 * enum, a Go type outside the known kinds) fails such a field instead of leaving it uncompared.
 * Complex/nested fields are compared by presence and optionality only; that limit is
 * deliberate (the hand parser stays regular), and the exclusions below record what is known to be
 * unpinned. Every mapping entry must resolve on BOTH sides — a renamed hand type or schema fails
 * loudly instead of being skipped (the vacuous-pass failure mode), and the run refuses to gate
 * fewer than 8 pairs per client for the same reason (the dashboard's mappable surface is smaller than the SDK's; exclusions are explicit and counted either way).
 *
 * The contract keeps `integer` apart from `number`. A whole-number hand type (Python int, the Go int kinds, Java
 * int, long, Integer and Long) and JavaScript's one `number` conform to an integer; a fractional one (Python float,
 * Go float64, Java double and Double) does not, since the gateway answers 400 for a fraction where the field is
 * validated as an integer. A contract `number` takes every numeric kind.
 *
 * Not read by the hand parser: the members of a type alias written as an object literal or an
 * intersection (`type X = { ... }`, `A & B`), and of an array of inline objects. A field typed through
 * one of them is held to presence and optionality, and the members behind it are not compared.
 *
 * Pairs that drift today live in EXCLUDED with a one-line reason, mirroring the per-advisory
 * allowlist culture of check-audit: an exclusion is a recorded decision, not a silent skip, and
 * the goal is to shrink it to zero (usually by tightening the hand type; where the CONTRACT
 * under-describes reality, fix the backend DTO decorator, regenerate, and un-exclude).
 *
 * An excluded pair listed in NAMES_ONLY is still compared by field NAME in both directions (not by
 * optionality or token), so a renamed or dropped field in it fails the run. Those are the Go and Java
 * types, and the dashboard types that model client state, whose field TYPES are deliberately looser than the contract: a plain string where the
 * contract lists a vocabulary keeps a value the server adds later decodable and callers' string
 * handling compiling, and a defined type, a changed pointer or a changed numeric kind would be a source
 * break for a published client. Only a pair whose every other field conforms belongs there; one that cannot be
 * read as wire fields at all (a hand-written MarshalJSON, a client-side flag) stays whole-excluded.
 * Nothing holds a NAMES_ONLY pair to that rule: a field added to it later is compared by name alone.
 * STRING_FOR_ENUM is the narrower allowance for a field whose vocabulary alone is looser: it lets go of
 * that vocabulary and compares the rest of the pair in full.
 *
 * A mapping only gates the types somebody remembered to list, so a new DTO used to ship ungated by
 * default. The coverage check closes that: every schema an exposed operation sends or returns
 * (request bodies and 2xx responses, nested schemas included, the resources sdk/README.md declares
 * unexposed left out) must be compared by at least one of the JavaScript, Python, Go and Java
 * clients, or be recorded in UNMAPPED_SCHEMAS with a reason. The dashboard does not count towards it.
 * An operation that declares its body inline has no schema name for a client to map, so it is
 * recorded in INLINE_BODIES instead, and a new one fails the run.
 */

import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Resolve from the script's own location, not process.cwd() — same reason check-sdk-coverage.mjs
// does: the gate must run identically from any directory (npm run pins cwd, direct invocation
// does not).
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** hand file -> { handTypeName: schemaName } */
const MAPPINGS = {
  'sdk/javascript/src/types.ts': {
    AccountRestriction: 'AccountRestrictionDto',
    ArchiveChatRequest: 'ArchiveChatDto',
    BatchCancelResponse: 'BatchCancelResponseDto',
    BatchMessageResult: 'BatchMessageResultDto',
    BatchProgress: 'BatchProgressDto',
    BatchStatusResponse: 'BatchStatusResponseDto',
    BulkMediaRequest: 'BulkMediaDto',
    BulkMessageContent: 'BulkMessageContentDto',
    BulkMessageItem: 'BulkMessageItemDto',
    BulkMessageResponse: 'BulkMessageResponseDto',
    CallLinkResponse: 'CallLinkResponseDto',
    ChatHistoryMessage: 'ChatHistoryMessageDto',
    ChatSummary: 'ChatSummaryDto',
    CreateCallLinkRequest: 'CreateCallLinkDto',
    CreateChannelRequest: 'CreateChannelDto',
    CreateGroupRequest: 'CreateGroupDto',
    CreateSessionRequest: 'CreateSessionDto',
    CreateTemplateRequest: 'CreateTemplateDto',
    CreateWebhookRequest: 'CreateWebhookDto',
    DeleteChatRequest: 'DeleteChatDto',
    DeleteMessageRequest: 'DeleteMessageDto',
    DemoteChannelAdminRequest: 'DemoteChannelAdminDto',
    EditMessageRequest: 'EditMessageDto',
    ForwardMessageRequest: 'ForwardMessageDto',
    GroupDescriptionRequest: 'GroupDescriptionDto',
    GroupMemberLabelRequest: 'GroupMemberLabelDto',
    GroupInfo: 'GroupInfoDto',
    GroupJoinInfo: 'GroupJoinInfoDto',
    GroupMembershipRequest: 'GroupMembershipRequestDto',
    GroupParticipant: 'GroupParticipantDto',
    GroupSubjectRequest: 'GroupSubjectDto',
    GroupSummary: 'GroupSummaryDto',
    HealthReadyResponse: 'ReadinessResponseDto',
    JoinGroupRequest: 'JoinGroupDto',
    MarkChatReadRequest: 'MarkChatReadDto',
    MarkChatRequest: 'MarkChatUnreadDto',
    SubscribePresenceRequest: 'SubscribePresenceDto',
    MessageListResponse: 'MessageListResponseDto',
    MessageReceiptParticipant: 'MessageReceiptParticipantDto',
    MessageReceiptsResponse: 'MessageReceiptsResponseDto',
    MessageRecord: 'MessageListItemDto',
    MessageResponse: 'MessageResponseDto',
    MuteChannelRequest: 'MuteChannelDto',
    MuteChatRequest: 'MuteChatDto',
    PairingCodeResponse: 'PairingCodeResponseDto',
    ParticipantPresence: 'ParticipantPresenceDto',
    ParticipantsRequest: 'ParticipantsDto',
    PinChatRequest: 'PinChatDto',
    PinMessageRequest: 'PinMessageDto',
    ProfilePictureResponse: 'ProfilePictureResponseDto',
    ProfilePicturesResponse: 'ProfilePicturesResponseDto',
    ReactMessageRequest: 'ReactMessageDto',
    ReplyMessageRequest: 'ReplyMessageDto',
    RequestPairingCodeRequest: 'RequestPairingCodeDto',
    SearchHit: 'SearchHitDto',
    SendAudioRequest: 'SendAudioMessageDto',
    SendBulkRequest: 'SendBulkMessageDto',
    SendChatStateRequest: 'SendChatStateDto',
    SendContactRequest: 'SendContactDto',
    SendImageStatusRequest: 'SendImageStatusDto',
    SendLocationRequest: 'SendLocationDto',
    AlbumItem: 'AlbumItemDto',
    AlbumResponse: 'AlbumResponseDto',
    SendAlbumRequest: 'SendAlbumMessageDto',
    SendMediaRequest: 'SendMediaMessageDto',
    SendPollRequest: 'SendPollDto',
    SendInteractiveRequest: 'SendInteractiveMessageDto',
    InteractiveButton: 'InteractiveButtonDto',
    SendProductRequest: 'SendProductDto',
    CreateCatalogProductRequest: 'CreateProductDto',
    UpdateCatalogProductRequest: 'UpdateProductDto',
    SendTemplateRequest: 'SendTemplateMessageDto',
    SendTextRequest: 'SendTextMessageDto',
    SendTextStatusRequest: 'SendTextStatusDto',
    SendVideoStatusRequest: 'SendVideoStatusDto',
    SendVoiceStatusRequest: 'SendVoiceStatusDto',
    SessionResponse: 'SessionResponseDto',
    SessionProxy: 'SessionProxyResponseDto',
    SetGroupPictureRequest: 'SetGroupPictureDto',
    SetOwnPresenceRequest: 'SetOwnPresenceDto',
    SetProfileNameRequest: 'SetProfileNameDto',
    SetProfilePictureRequest: 'SetProfilePictureDto',
    SetProfileStatusRequest: 'SetProfileStatusDto',
    StarMessageRequest: 'StarMessageDto',
    StatusResult: 'StatusResultDto',
    StoreMessageMediaResponse: 'StoreMessageMediaResponseDto',
    TransferChannelOwnershipRequest: 'TransferChannelOwnershipDto',
    UnpinMessageRequest: 'UnpinMessageDto',
    UpdateSessionConfigRequest: 'UpdateSessionConfigDto',
    UpdateSessionProxyRequest: 'UpdateSessionProxyDto',
    UpsertContactRequest: 'UpsertContactDto',
    UpsertLabelRequest: 'UpsertLabelDto',
    RedriveWebhookDeliveriesRequest: 'RedriveWebhookDeliveriesDto',
    VotePollRequest: 'VotePollDto',
    WebhookDeliveryFailure: 'WebhookDeliveryFailureDto',
    WebhookFilterCondition: 'WebhookFilterConditionDto',
    WebhookFilters: 'WebhookFiltersDto',
    WebhookRedriveResult: 'WebhookRedriveResultDto',
    WebhookResponse: 'WebhookResponseDto',
    // Payloads that sat outside every mapping until the coverage check required one.
    AuthValidateResponse: 'ValidateApiKeyResponseDto',
    CatalogInfo: 'CatalogDto',
    CatalogProduct: 'ProductDto',
    ChannelMessageRecord: 'ChannelMessageDto',
    ChannelRecord: 'ChannelDto',
    ChatPresence: 'ChatPresenceResponseDto',
    CheckNumberResponse: 'NumberCheckResponseDto',
    ClickButtonRequest: 'ClickButtonDto',
    ContactLidResponse: 'ContactLidResponseDto',
    ContactPhoneResponse: 'ResolvedPhoneResponseDto',
    ContactRecord: 'ContactDto',
    ConvertMediaInput: 'ConvertMediaDto',
    ConvertedMedia: 'ConvertedMediaResponseDto',
    GroupSettingsResponse: ['GroupSettingsResponseDto', 'GroupSettingsDto'],
    HealthResponse: 'HealthCheckResponseDto',
    JoinGroupResponse: 'GroupJoinedResponseDto',
    LabelRecord: 'LabelDto',
    MediaConversionAvailability: 'ConversionStatusResponseDto',
    PaginatedProducts: 'PaginatedProductsDto',
    ParticipantResult: 'ParticipantOperationResultDto',
    ParticipantsResult: 'ParticipantsOperationResponseDto',
    ProductMessageResponse: 'ProductMessageResponseDto',
    QrCodeResponse: 'QRCodeResponseDto',
    ReactionRecord: 'MessageReactionDto',
    ReactionSender: 'MessageReactionSenderDto',
    SearchResults: 'SearchResultsResponseDto',
    QuietHoursSetting: 'QuietHoursSettingDto',
    SessionConfig: 'SessionConfigResponseDto',
    SessionStatsOverview: 'SessionsOverviewResponseDto',
    StatusMediaInput: 'StatusMediaInput',
    StatusRecord: 'StatusDto',
    SubscribeChannelRequest: 'SubscribeChannelDto',
    AddLabelRequest: 'AddLabelDto',
    TemplateRecord: 'TemplateResponseDto',
    WebhookTestResult: 'WebhookTestResponseDto',
  },
  'dashboard/src/services/api.ts': {
    AccountRestriction: 'AccountRestrictionDto',
    AuditLog: 'AuditLogDto',
    BatchCancelResponse: 'BatchCancelResponseDto',
    BatchMessageResult: 'BatchMessageResultDto',
    BatchProgress: 'BatchProgressDto',
    BatchStatusResponse: 'BatchStatusResponseDto',
    BulkMessageItem: 'BulkMessageItemDto',
    Channel: 'ChannelDto',
    ChannelMessage: 'ChannelMessageDto',
    Chat: 'ChatSummaryDto',
    ChatPresence: 'ChatPresenceResponseDto',
    Contact: 'ContactDto',
    CreatedApiKey: 'ApiKeyCreatedResponseDto',
    EngineHistoryMessage: 'ChatHistoryMessageDto',
    InteractiveButtonPayload: 'InteractiveButtonDto',
    SendInteractivePayload: 'SendInteractiveMessageDto',
    MessageResponse: 'MessageResponseDto',
    ParticipantPresence: 'ParticipantPresenceDto',
    ProfilePictureResponse: 'ProfilePictureResponseDto',
    SearchHit: 'SearchHitDto',
    Session: 'SessionResponseDto',
    SessionConfig: 'SessionConfigResponseDto',
    SessionProxy: 'SessionProxyResponseDto',
    StoreMessageMediaResponse: 'StoreMessageMediaResponseDto',
    Webhook: 'WebhookResponseDto',
  },
};

/**
 * Floor on the mapping SIZE per client. The per-file compared-pairs guard above cannot see a
 * rewrite that silently DROPS entries (protection shrinks while everything stays green: a rewrite
 * once lost four conforming pairs and the run still passed). Raising these floors as pairs are
 * added makes the shrink loud. Each must EQUAL its mapping's size, and the run fails when it does
 * not: a floor left below its mapping let that many pairs be dropped with nothing failing.
 */
const MINIMUM_MAPPED = {
  'sdk/javascript/src/types.ts': 134,
  'dashboard/src/services/api.ts': 25,
  'sdk/python/openwa/types.py': 145,
  'sdk/go': 150,
  'sdk/java': 151,
};

/** Known drift, deliberately not gated yet — each line is a to-adjudicate follow-up. */
const EXCLUDED = {
  'sdk/go': {
    UpdateWebhookRequest:
      'BY DESIGN, same alias as WebhookResponse below: the events list resolves to array<string> because `WebhookEvent` is an alias for string, so the vocabulary cannot be carried on this client',
    WebhookResponse:
      'BY DESIGN: `WebhookEvent` is a type ALIAS for string so the Event* constants drop into a []string literal without a conversion, which means the events list resolves to array<string> and cannot carry the vocabulary. Un-excluding means making it a defined type and retyping the three Events fields, a source break for a published client',
    CreateWebhookRequest:
      'BY DESIGN: `events` carries no omitempty, so a nil slice is sent as null, which the server treats like an absent key (default ["message.received"]), and an empty slice is sent as [] and refused with 400 (ArrayMinSize(1)). Adding omitempty would silently turn that empty slice into the default subscription. The harvester reads the missing omitempty as a required field, which the optional DTO field does not match',
    UpdateSessionConfigRequest:
      'BY DESIGN: every component is `json:"-"` and MarshalJSON writes the body by hand, because the four fields need an explicit null to reset and Go cannot express "null" and "absent" through one pointer, so the harvester sees no wire fields at all',
    UpdateSessionProxyRequest:
      'BY DESIGN, same shape as UpdateSessionConfigRequest above: clearing a proxy needs an explicit null and `omitempty` on a nil pointer omits the key instead, so ProxyURL is `json:"-"` with a ClearProxyURL flag and MarshalJSON writes the body, leaving no wire fields for the harvester to see',
    ContactRecord:
      'Number is a *string although the contract requires it and the server always sends it; making it a string is a source break for callers that dereference it, so it waits for a breaking release. The other fields conform',
    GroupPictureResponse:
      'URL is a plain string although the contract types it string|null (null when the group has no picture); a JSON null decodes to the empty string, which is how callers read "no picture", and a *string would be a source break',
    GroupSettings:
      'memberAddMode is a plain string because this struct is also the PUT body; the defined MemberAddMode type that GroupInfo uses would be a source break for callers that assign a string. The other fields conform',
    MembershipRequestActionRequest:
      'BY DESIGN: `participants` carries no omitempty so that a non-nil slice always sends the key, empty included, and naming nobody stays a 400 instead of collapsing into the absent key that means every pending request',
    StatusRecord:
      'Type is a plain string holding text, image, video or voice; a defined type would be a source break for callers that pass it on as a string. The other fields conform',
  },
  'sdk/java': {
    UpdateSessionConfigRequest:
      'BY DESIGN: the four clear* components are client-side control flags consumed by UpdateSessionConfigRequestSerializer, which is what emits the explicit null; they never reach the wire',
    GroupSettings:
      'memberAddMode is a String because this record is also the PUT body; the MemberAddMode enum that GroupInfo uses would break callers that pass a string. The other components conform',
    StatusRecord:
      'type is a String holding text, image, video or voice; an enum would break callers that compare it as a string. The other components conform',
  },
  'dashboard/src/services/api.ts': {
    Webhook:
      'the events list models client state as much as the wire: it is rebuilt from checkbox toggles in Webhooks.tsx and re-guarded at runtime in queries.ts/useWebSocket.ts, so narrowing it to the event union would type those call sites rather than the payload. The vocabulary is gated on the JavaScript, Python and Java clients',
    Session:
      'BY DESIGN, not drift: the wire always carries engineLoaded, but this client clears it to "unknown" after a websocket status event so the action helpers fall back to the status set — the type models client state, not the wire',
  },
};

/**
 * Excluded pairs that are still compared by field name (see the header). Each entry must also be in
 * EXCLUDED: the run fails on one that is not, so a retyped pair cannot keep the weaker comparison.
 */
const NAMES_ONLY = {
  'sdk/go': [
    'ContactRecord',
    'GroupPictureResponse',
    'GroupSettings',
    'StatusRecord',
    'CreateWebhookRequest',
    'UpdateWebhookRequest',
    'WebhookResponse',
    'MembershipRequestActionRequest',
  ],
  'sdk/java': ['GroupSettings', 'StatusRecord'],
  'dashboard/src/services/api.ts': ['Webhook', 'Session'],
};

/**
 * Fields a client types as a float where the contract says integer (the gateway answers 400 for a fraction), because an
 * integer type would break callers that pass a float. Only the listed field accepts the float kind: the rest of its pair
 * stays fully compared, which listing the whole pair in EXCLUDED did not leave. Keyed by client, then hand type name.
 */
const FLOAT_FOR_INTEGER = {};

/**
 * Fields a client types as a plain string, or a list of them, where the contract lists a vocabulary of strings, each
 * with its reason. Only the vocabulary is let go: the field's kind, its list or null wrapper and its optionality stay
 * compared, and so does every other field of the pair, which a NAMES_ONLY pair did not leave (a field added to it went
 * unchecked). Keyed by client, then hand type name, then field.
 */
const STRING_FOR_ENUM = {
  'sdk/go': {
    AuthValidateResponse: {
      role: 'holds admin, operator or viewer; a defined type would be a source break for callers that pass it on as a string',
      deniedPermissions:
        'a []string like role: the client declares no capability type, so one a newer gateway adds reads like the rest',
    },
  },
  'sdk/java': {
    AuthValidateResponse: {
      role: 'holds admin, operator or viewer; an enum would break callers that compare it as a string',
      deniedPermissions:
        'a List<String>, so a capability a newer gateway adds keeps its name, which an enum would decode as null',
    },
  },
};

const ACK_SHAPE =
  'every client answers it as the shared SuccessResult {success, message?}, which spans the success-only and the success-plus-message acks, so no single schema fits it';
const INVITE_CODE_SHAPE =
  'both invite routes are answered as InviteCodeResponse, whose message exists on the revoke route only, so it cannot conform to either schema';

/**
 * Schemas that an exposed operation sends or returns and that no client compares, each with the
 * reason. The coverage check fails on a schema in neither place, and on an entry here that a client
 * now compares (or that no exposed operation uses any more), so the list cannot rot.
 */
const UNMAPPED_SCHEMAS = {
  CallAckResponseDto: ACK_SHAPE,
  ChannelAckResponseDto: ACK_SHAPE,
  ContactAckResponseDto: ACK_SHAPE,
  GroupAckResponseDto: ACK_SHAPE,
  GroupInviteCodeResponseDto: INVITE_CODE_SHAPE,
  GroupInviteCodeRevokedResponseDto: INVITE_CODE_SHAPE,
  LabelAckResponseDto: ACK_SHAPE,
  LivenessResponseDto:
    'GET /health/live answers {status}, which JavaScript, Python and Go read as an inline map and Java as the HealthResponse of GET /health',
  MessageActionResponseDto: ACK_SHAPE,
  ProfileAckResponseDto: ACK_SHAPE,
  SessionActionResponseDto: ACK_SHAPE,
  SessionGroupSummaryDto:
    'GET /groups is read as GroupSummary, the shape the create route answers, which also carries a participantsCount and an isAdmin that a listing never sends',
  StatusDeletedResponseDto: 'every client discards the {message} body of DELETE status and returns nothing',
};

/**
 * Exposed operations that send or return an object declared inline (an `@ApiBody({ schema })`) rather
 * than through a named schema. No hand type can be mapped to it, so renaming one of its fields
 * changes the contract with no comparison to notice. Each is recorded with its reason; a new one
 * fails the run, and so does an entry whose operation names its schema now. Naming the DTO in the
 * controller gates it.
 */
const INLINE_BODIES = {};

// UpdateWebhookRequest is mapped on the three clients that declare it as a named type. The
// JavaScript SDK spells it `Partial<CreateWebhookRequest> & { active?: boolean }`, a type ALIAS
// rather than an interface, which the hand parser does not read; mapping it there would fail as a
// missing hand type rather than gate anything.

/** Python client pairs (TypedDict classes in openwa/types.py). */
const PYTHON_MAPPING = {
  AccountRestriction: 'AccountRestrictionDto',
  ArchiveChatRequest: 'ArchiveChatDto',
  BatchCancelResponse: 'BatchCancelResponseDto',
  BatchMessageResult: 'BatchMessageResultDto',
  BatchProgress: 'BatchProgressDto',
  BatchStatusResponse: 'BatchStatusResponseDto',
  BulkMediaRequest: 'BulkMediaDto',
  BulkMessageContent: 'BulkMessageContentDto',
  BulkMessageItem: 'BulkMessageItemDto',
  BulkMessageResponse: 'BulkMessageResponseDto',
  CallLinkResponse: 'CallLinkResponseDto',
  ChatHistoryMessage: 'ChatHistoryMessageDto',
  ChatSummary: 'ChatSummaryDto',
  CreateCallLinkRequest: 'CreateCallLinkDto',
  CreateChannelRequest: 'CreateChannelDto',
  CreateGroupRequest: 'CreateGroupDto',
  CreateSessionRequest: 'CreateSessionDto',
  CreateTemplateRequest: 'CreateTemplateDto',
  CreateWebhookRequest: 'CreateWebhookDto',
  CustomLinkPreview: 'CustomLinkPreviewDto',
  DeleteChatRequest: 'DeleteChatDto',
  DeleteMessageRequest: 'DeleteMessageDto',
  DemoteChannelAdminRequest: 'DemoteChannelAdminDto',
  EditMessageRequest: 'EditMessageDto',
  ForwardMessageRequest: 'ForwardMessageDto',
  GroupInfo: 'GroupInfoDto',
  GroupJoinInfo: 'GroupJoinInfoDto',
  GroupMembershipRequest: 'GroupMembershipRequestDto',
  GroupParticipant: 'GroupParticipantDto',
  GroupSummary: 'GroupSummaryDto',
  HealthReadyResponse: 'ReadinessResponseDto',
  JoinGroupRequest: 'JoinGroupDto',
  MarkChatReadRequest: 'MarkChatReadDto',
  MarkChatRequest: 'MarkChatUnreadDto',
  SubscribePresenceRequest: 'SubscribePresenceDto',
  MessageListResponse: 'MessageListResponseDto',
  MessageReceiptParticipant: 'MessageReceiptParticipantDto',
  MessageReceiptsResponse: 'MessageReceiptsResponseDto',
  MessageRecord: 'MessageListItemDto',
  MessageResponse: 'MessageResponseDto',
  MuteChannelRequest: 'MuteChannelDto',
  MuteChatRequest: 'MuteChatDto',
  PairingCodeResponse: 'PairingCodeResponseDto',
  ParticipantPresence: 'ParticipantPresenceDto',
  PinChatRequest: 'PinChatDto',
  PinMessageRequest: 'PinMessageDto',
  ProfilePictureResponse: 'ProfilePictureResponseDto',
  ProfilePicturesResponse: 'ProfilePicturesResponseDto',
  ReactMessageRequest: 'ReactMessageDto',
  ReplyMessageRequest: 'ReplyMessageDto',
  RequestPairingCodeRequest: 'RequestPairingCodeDto',
  SearchHit: 'SearchHitDto',
  SendAudioRequest: 'SendAudioMessageDto',
  SendBulkRequest: 'SendBulkMessageDto',
  SendChatStateRequest: 'SendChatStateDto',
  SendContactRequest: 'SendContactDto',
  SendImageStatusRequest: 'SendImageStatusDto',
  SendLocationRequest: 'SendLocationDto',
  AlbumItem: 'AlbumItemDto',
  AlbumResponse: 'AlbumResponseDto',
  SendAlbumRequest: 'SendAlbumMessageDto',
  SendMediaRequest: 'SendMediaMessageDto',
  SendPollRequest: 'SendPollDto',
  SendInteractiveRequest: 'SendInteractiveMessageDto',
  InteractiveButton: 'InteractiveButtonDto',
  SendProductRequest: 'SendProductDto',
  CreateCatalogProductRequest: 'CreateProductDto',
  UpdateCatalogProductRequest: 'UpdateProductDto',
  SendTemplateRequest: 'SendTemplateMessageDto',
  SendTextRequest: 'SendTextMessageDto',
  SendTextStatusRequest: 'SendTextStatusDto',
  SendVideoStatusRequest: 'SendVideoStatusDto',
  SendVoiceStatusRequest: 'SendVoiceStatusDto',
  SessionResponse: 'SessionResponseDto',
  SessionProxy: 'SessionProxyResponseDto',
  SetGroupPictureRequest: 'SetGroupPictureDto',
  SetOwnPresenceRequest: 'SetOwnPresenceDto',
  SetProfileNameRequest: 'SetProfileNameDto',
  SetProfilePictureRequest: 'SetProfilePictureDto',
  SetProfileStatusRequest: 'SetProfileStatusDto',
  StarMessageRequest: 'StarMessageDto',
  StatusResult: 'StatusResultDto',
  StoreMessageMediaResponse: 'StoreMessageMediaResponseDto',
  TransferChannelOwnershipRequest: 'TransferChannelOwnershipDto',
  UnpinMessageRequest: 'UnpinMessageDto',
  UpdateSessionConfigRequest: 'UpdateSessionConfigDto',
  UpdateSessionProxyRequest: 'UpdateSessionProxyDto',
  UpdateWebhookRequest: 'UpdateWebhookDto',
  UpsertContactRequest: 'UpsertContactDto',
  UpsertLabelRequest: 'UpsertLabelDto',
  RedriveWebhookDeliveriesRequest: 'RedriveWebhookDeliveriesDto',
  VotePollRequest: 'VotePollDto',
  WebhookDeliveryFailure: 'WebhookDeliveryFailureDto',
  WebhookFilterCondition: 'WebhookFilterConditionDto',
  WebhookFilters: 'WebhookFiltersDto',
  WebhookRedriveResult: 'WebhookRedriveResultDto',
  WebhookResponse: 'WebhookResponseDto',
  // Payloads that sat outside every mapping until the coverage check required one.
  AuthValidateResponse: 'ValidateApiKeyResponseDto',
  BatchError: 'BatchMessageErrorDto',
  BulkOptions: 'BulkMessageOptionsDto',
  CatalogInfo: 'CatalogDto',
  CatalogProduct: 'ProductDto',
  ChannelMessageRecord: 'ChannelMessageDto',
  ChannelRecord: 'ChannelDto',
  ChatHistoryMedia: 'ChatHistoryMediaDto',
  ChatHistoryPoll: 'ChatHistoryPollDto',
  ChatPresence: 'ChatPresenceResponseDto',
  CheckNumberResponse: 'NumberCheckResponseDto',
  ClickButtonRequest: 'ClickButtonDto',
  ContactLidResponse: 'ContactLidResponseDto',
  ContactPhoneResponse: 'ResolvedPhoneResponseDto',
  ContactRecord: 'ContactDto',
  ConvertedMedia: 'ConvertedMediaResponseDto',
  GroupSettings: ['GroupSettingsResponseDto', 'GroupSettingsDto'],
  HealthResponse: 'HealthCheckResponseDto',
  JoinGroupResponse: 'GroupJoinedResponseDto',
  LabelRecord: 'LabelDto',
  MediaConversionAvailability: 'ConversionStatusResponseDto',
  MemoryUsage: 'SessionMemoryUsageDto',
  MessageCall: 'ChatHistoryCallDto',
  MessageContact: 'ChatHistoryContactDto',
  MessageLocation: 'ChatHistoryLocationDto',
  MessageOrder: 'ChatHistoryOrderDto',
  MessageProduct: 'ChatHistoryProductDto',
  PaginatedProducts: 'PaginatedProductsDto',
  ParticipantResult: 'ParticipantOperationResultDto',
  ParticipantsResult: 'ParticipantsOperationResponseDto',
  ProductMessageResponse: 'ProductMessageResponseDto',
  ProductPagination: 'ProductPaginationDto',
  QrCodeResponse: 'QRCodeResponseDto',
  QuotedMessage: 'ChatHistoryQuotedMessageDto',
  ReactionRecord: 'MessageReactionDto',
  ReactionSender: 'MessageReactionSenderDto',
  SearchResults: 'SearchResultsResponseDto',
  QuietHoursSetting: 'QuietHoursSettingDto',
  SessionConfig: 'SessionConfigResponseDto',
  SessionStatsOverview: 'SessionsOverviewResponseDto',
  StatusContact: 'StatusContactDto',
  StatusMediaInput: 'StatusMediaInput',
  StatusRecord: 'StatusDto',
  SubscribeChannelRequest: 'SubscribeChannelDto',
  AddLabelRequest: 'AddLabelDto',
  TemplateRecord: 'TemplateResponseDto',
  UpdateTemplateRequest: 'UpdateTemplateDto',
  WebhookTestResult: 'WebhookTestResponseDto',
};

/** Go client pairs (wire structs across types_*.go). */
const GO_MAPPING = {
  AccountRestriction: 'AccountRestrictionDto',
  ArchiveChatRequest: 'ArchiveChatDto',
  BatchCancelResponse: 'BatchCancelResponseDto',
  BatchMessageResult: 'BatchMessageResultDto',
  BatchProgress: 'BatchProgressDto',
  BatchStatusResponse: 'BatchStatusResponseDto',
  BulkMessageContent: 'BulkMessageContentDto',
  BulkMessageItem: 'BulkMessageItemDto',
  BulkMessageResponse: 'BulkMessageResponseDto',
  CallLinkResponse: 'CallLinkResponseDto',
  ChatHistoryMessage: 'ChatHistoryMessageDto',
  ChatSummary: 'ChatSummaryDto',
  CreateCallLinkRequest: 'CreateCallLinkDto',
  CreateChannelRequest: 'CreateChannelDto',
  CreateGroupRequest: 'CreateGroupDto',
  CreateSessionRequest: 'CreateSessionDto',
  CreateTemplateRequest: 'CreateTemplateDto',
  CreateWebhookRequest: 'CreateWebhookDto',
  DeleteChatRequest: 'DeleteChatDto',
  DeleteMessageRequest: 'DeleteMessageDto',
  DemoteChannelAdminRequest: 'DemoteChannelAdminDto',
  EditMessageRequest: 'EditMessageDto',
  ForwardMessageRequest: 'ForwardMessageDto',
  GroupDescriptionRequest: 'GroupDescriptionDto',
  GroupInfo: 'GroupInfoDto',
  GroupJoinInfo: 'GroupJoinInfoDto',
  GroupMemberLabelRequest: 'GroupMemberLabelDto',
  GroupMembershipRequest: 'GroupMembershipRequestDto',
  GroupParticipant: 'GroupParticipantDto',
  GroupSubjectRequest: 'GroupSubjectDto',
  GroupSummary: 'GroupSummaryDto',
  HealthReadyResponse: 'ReadinessResponseDto',
  JoinGroupRequest: 'JoinGroupDto',
  MarkChatReadRequest: 'MarkChatReadDto',
  MarkChatRequest: 'MarkChatUnreadDto',
  SubscribePresenceRequest: 'SubscribePresenceDto',
  MessageListResponse: 'MessageListResponseDto',
  MessageReceiptParticipant: 'MessageReceiptParticipantDto',
  MessageReceiptsResponse: 'MessageReceiptsResponseDto',
  MessageRecord: 'MessageListItemDto',
  MessageResponse: 'MessageResponseDto',
  MuteChannelRequest: 'MuteChannelDto',
  MuteChatRequest: 'MuteChatDto',
  PairingCodeResponse: 'PairingCodeResponseDto',
  ParticipantPresence: 'ParticipantPresenceDto',
  ParticipantsRequest: 'ParticipantsDto',
  PinChatRequest: 'PinChatDto',
  PinMessageRequest: 'PinMessageDto',
  ProfilePictureResponse: 'ProfilePictureResponseDto',
  ProfilePicturesResponse: 'ProfilePicturesResponseDto',
  ReactMessageRequest: 'ReactMessageDto',
  ReplyMessageRequest: 'ReplyMessageDto',
  RequestPairingCodeRequest: 'RequestPairingCodeDto',
  SearchHit: 'SearchHitDto',
  SendAudioRequest: 'SendAudioMessageDto',
  SendBulkRequest: 'SendBulkMessageDto',
  SendChatStateRequest: 'SendChatStateDto',
  SendContactRequest: 'SendContactDto',
  SendImageStatusRequest: 'SendImageStatusDto',
  SendLocationRequest: 'SendLocationDto',
  AlbumItem: 'AlbumItemDto',
  AlbumResponse: 'AlbumResponseDto',
  SendAlbumRequest: 'SendAlbumMessageDto',
  SendMediaRequest: 'SendMediaMessageDto',
  SendPollRequest: 'SendPollDto',
  SendInteractiveRequest: 'SendInteractiveMessageDto',
  InteractiveButton: 'InteractiveButtonDto',
  SendProductRequest: 'SendProductDto',
  CreateCatalogProductRequest: 'CreateProductDto',
  UpdateCatalogProductRequest: 'UpdateProductDto',
  SendTemplateRequest: 'SendTemplateMessageDto',
  SendTextRequest: 'SendTextMessageDto',
  SendTextStatusRequest: 'SendTextStatusDto',
  SendVideoStatusRequest: 'SendVideoStatusDto',
  SendVoiceStatusRequest: 'SendVoiceStatusDto',
  SessionResponse: 'SessionResponseDto',
  SessionProxy: 'SessionProxyResponseDto',
  SetGroupPictureRequest: 'SetGroupPictureDto',
  SetOwnPresenceRequest: 'SetOwnPresenceDto',
  SetProfileNameRequest: 'SetProfileNameDto',
  SetProfilePictureRequest: 'SetProfilePictureDto',
  SetProfileStatusRequest: 'SetProfileStatusDto',
  StarMessageRequest: 'StarMessageDto',
  StatusResult: 'StatusResultDto',
  StoreMessageMediaResponse: 'StoreMessageMediaResponseDto',
  TransferChannelOwnershipRequest: 'TransferChannelOwnershipDto',
  UnpinMessageRequest: 'UnpinMessageDto',
  UpdateSessionConfigRequest: 'UpdateSessionConfigDto',
  UpdateSessionProxyRequest: 'UpdateSessionProxyDto',
  UpdateWebhookRequest: 'UpdateWebhookDto',
  UpsertContactRequest: 'UpsertContactDto',
  UpsertLabelRequest: 'UpsertLabelDto',
  RedriveWebhookDeliveriesRequest: 'RedriveWebhookDeliveriesDto',
  VotePollRequest: 'VotePollDto',
  WebhookDeliveryFailure: 'WebhookDeliveryFailureDto',
  WebhookRedriveResult: 'WebhookRedriveResultDto',
  WebhookResponse: 'WebhookResponseDto',
  // Payloads that sat outside every mapping until the coverage check required one.
  AuthValidateResponse: 'ValidateApiKeyResponseDto',
  BatchError: 'BatchMessageErrorDto',
  BulkOptions: 'BulkMessageOptionsDto',
  CatalogInfo: 'CatalogDto',
  CatalogProduct: 'ProductDto',
  ChannelMessageRecord: 'ChannelMessageDto',
  ChannelRecord: 'ChannelDto',
  ChatHistoryMedia: 'ChatHistoryMediaDto',
  ChatHistoryPoll: 'ChatHistoryPollDto',
  ChatPresence: 'ChatPresenceResponseDto',
  CheckNumberResponse: 'NumberCheckResponseDto',
  ClickButtonRequest: 'ClickButtonDto',
  ContactLidResponse: 'ContactLidResponseDto',
  ContactPhoneResponse: 'ResolvedPhoneResponseDto',
  ContactRecord: 'ContactDto',
  ConvertMediaInput: 'ConvertMediaDto',
  ConvertedMedia: 'ConvertedMediaResponseDto',
  CustomLinkPreview: 'CustomLinkPreviewDto',
  GroupPictureResponse: 'GroupPictureResponseDto',
  GroupSettings: ['GroupSettingsResponseDto', 'GroupSettingsDto'],
  HealthResponse: 'HealthCheckResponseDto',
  JoinGroupResponse: 'GroupJoinedResponseDto',
  LabelRecord: 'LabelDto',
  MediaConversionAvailability: 'ConversionStatusResponseDto',
  MembershipRequestActionRequest: 'MembershipRequestActionDto',
  MemoryUsage: 'SessionMemoryUsageDto',
  MessageCall: 'ChatHistoryCallDto',
  MessageContact: 'ChatHistoryContactDto',
  MessageLocation: 'ChatHistoryLocationDto',
  MessageOrder: 'ChatHistoryOrderDto',
  MessageProduct: 'ChatHistoryProductDto',
  PaginatedProducts: 'PaginatedProductsDto',
  ParticipantResult: 'ParticipantOperationResultDto',
  ParticipantsResult: 'ParticipantsOperationResponseDto',
  ProductMessageResponse: 'ProductMessageResponseDto',
  ProductPagination: 'ProductPaginationDto',
  QrCodeResponse: 'QRCodeResponseDto',
  QuotedMessage: 'ChatHistoryQuotedMessageDto',
  ReactionRecord: 'MessageReactionDto',
  ReactionSender: 'MessageReactionSenderDto',
  SearchResults: 'SearchResultsResponseDto',
  QuietHoursSetting: 'QuietHoursSettingDto',
  SessionConfig: 'SessionConfigResponseDto',
  SessionStatsOverview: 'SessionsOverviewResponseDto',
  StatusContact: 'StatusContactDto',
  StatusListResponse: 'StatusListResponseDto',
  StatusMediaInput: 'StatusMediaInput',
  StatusRecord: 'StatusDto',
  SubscribeChannelRequest: 'SubscribeChannelDto',
  AddLabelRequest: 'AddLabelDto',
  TemplateRecord: 'TemplateResponseDto',
  UpdateTemplateRequest: 'UpdateTemplateDto',
  WebhookTestResult: 'WebhookTestResponseDto',
};

/** Java client pairs (record components in model/*.java). */
const JAVA_MAPPING = {
  AccountRestriction: 'AccountRestrictionDto',
  ArchiveChatRequest: 'ArchiveChatDto',
  BatchCancelResponse: 'BatchCancelResponseDto',
  BatchMessageResult: 'BatchMessageResultDto',
  BatchProgress: 'BatchProgressDto',
  BatchStatusResponse: 'BatchStatusResponseDto',
  BulkMediaRequest: 'BulkMediaDto',
  BulkMessageContent: 'BulkMessageContentDto',
  BulkMessageItem: 'BulkMessageItemDto',
  BulkMessageResponse: 'BulkMessageResponseDto',
  CallLinkResponse: 'CallLinkResponseDto',
  ChatHistoryMessage: 'ChatHistoryMessageDto',
  ChatSummary: 'ChatSummaryDto',
  CreateCallLinkRequest: 'CreateCallLinkDto',
  CreateChannelRequest: 'CreateChannelDto',
  CreateGroupRequest: 'CreateGroupDto',
  CreateSessionRequest: 'CreateSessionDto',
  CreateTemplateRequest: 'CreateTemplateDto',
  CreateWebhookRequest: 'CreateWebhookDto',
  DeleteChatRequest: 'DeleteChatDto',
  DeleteMessageRequest: 'DeleteMessageDto',
  DemoteChannelAdminRequest: 'DemoteChannelAdminDto',
  EditMessageRequest: 'EditMessageDto',
  ForwardMessageRequest: 'ForwardMessageDto',
  GroupDescriptionRequest: 'GroupDescriptionDto',
  GroupMemberLabelRequest: 'GroupMemberLabelDto',
  GroupInfo: 'GroupInfoDto',
  GroupJoinInfo: 'GroupJoinInfoDto',
  GroupMembershipRequest: 'GroupMembershipRequestDto',
  GroupParticipant: 'GroupParticipantDto',
  GroupSubjectRequest: 'GroupSubjectDto',
  GroupSummary: 'GroupSummaryDto',
  HealthReadyResponse: 'ReadinessResponseDto',
  JoinGroupRequest: 'JoinGroupDto',
  MarkChatReadRequest: 'MarkChatReadDto',
  MarkChatRequest: 'MarkChatUnreadDto',
  SubscribePresenceRequest: 'SubscribePresenceDto',
  MessageListResponse: 'MessageListResponseDto',
  MessageReceiptParticipant: 'MessageReceiptParticipantDto',
  MessageReceiptsResponse: 'MessageReceiptsResponseDto',
  MessageRecord: 'MessageListItemDto',
  MessageResponse: 'MessageResponseDto',
  MuteChannelRequest: 'MuteChannelDto',
  MuteChatRequest: 'MuteChatDto',
  PairingCodeResponse: 'PairingCodeResponseDto',
  ParticipantPresence: 'ParticipantPresenceDto',
  ParticipantsRequest: 'ParticipantsDto',
  PinChatRequest: 'PinChatDto',
  PinMessageRequest: 'PinMessageDto',
  ProfilePictureResponse: 'ProfilePictureResponseDto',
  ProfilePicturesResponse: 'ProfilePicturesResponseDto',
  ReactMessageRequest: 'ReactMessageDto',
  ReplyMessageRequest: 'ReplyMessageDto',
  RequestPairingCodeRequest: 'RequestPairingCodeDto',
  SearchHit: 'SearchHitDto',
  SendAudioRequest: 'SendAudioMessageDto',
  SendBulkRequest: 'SendBulkMessageDto',
  SendChatStateRequest: 'SendChatStateDto',
  SendContactRequest: 'SendContactDto',
  SendImageStatusRequest: 'SendImageStatusDto',
  SendLocationRequest: 'SendLocationDto',
  AlbumItem: 'AlbumItemDto',
  AlbumResponse: 'AlbumResponseDto',
  SendAlbumRequest: 'SendAlbumMessageDto',
  SendMediaRequest: 'SendMediaMessageDto',
  SendPollRequest: 'SendPollDto',
  SendInteractiveRequest: 'SendInteractiveMessageDto',
  InteractiveButton: 'InteractiveButtonDto',
  SendProductRequest: 'SendProductDto',
  CreateCatalogProductRequest: 'CreateProductDto',
  UpdateCatalogProductRequest: 'UpdateProductDto',
  SendTemplateRequest: 'SendTemplateMessageDto',
  SendTextRequest: 'SendTextMessageDto',
  SendTextStatusRequest: 'SendTextStatusDto',
  SendVideoStatusRequest: 'SendVideoStatusDto',
  SendVoiceStatusRequest: 'SendVoiceStatusDto',
  SessionResponse: 'SessionResponseDto',
  SessionProxy: 'SessionProxyResponseDto',
  SetGroupPictureRequest: 'SetGroupPictureDto',
  SetOwnPresenceRequest: 'SetOwnPresenceDto',
  SetProfileNameRequest: 'SetProfileNameDto',
  SetProfilePictureRequest: 'SetProfilePictureDto',
  SetProfileStatusRequest: 'SetProfileStatusDto',
  StarMessageRequest: 'StarMessageDto',
  StatusResult: 'StatusResultDto',
  StoreMessageMediaResponse: 'StoreMessageMediaResponseDto',
  TransferChannelOwnershipRequest: 'TransferChannelOwnershipDto',
  UnpinMessageRequest: 'UnpinMessageDto',
  UpdateSessionConfigRequest: 'UpdateSessionConfigDto',
  UpdateSessionProxyRequest: 'UpdateSessionProxyDto',
  UpdateWebhookRequest: 'UpdateWebhookDto',
  UpsertContactRequest: 'UpsertContactDto',
  UpsertLabelRequest: 'UpsertLabelDto',
  RedriveWebhookDeliveriesRequest: 'RedriveWebhookDeliveriesDto',
  VotePollRequest: 'VotePollDto',
  WebhookDeliveryFailure: 'WebhookDeliveryFailureDto',
  WebhookRedriveResult: 'WebhookRedriveResultDto',
  WebhookResponse: 'WebhookResponseDto',
  // Payloads that sat outside every mapping until the coverage check required one.
  AuthValidateResponse: 'ValidateApiKeyResponseDto',
  BatchError: 'BatchMessageErrorDto',
  Call: 'ChatHistoryCallDto',
  CatalogInfo: 'CatalogDto',
  CatalogProduct: 'ProductDto',
  ChannelMessageRecord: 'ChannelMessageDto',
  ChannelRecord: 'ChannelDto',
  ChatPresence: 'ChatPresenceResponseDto',
  CheckNumberResponse: 'NumberCheckResponseDto',
  ClickButtonRequest: 'ClickButtonDto',
  Contact: 'ChatHistoryContactDto',
  ContactLidResponse: 'ContactLidResponseDto',
  ContactPhoneResponse: 'ResolvedPhoneResponseDto',
  ContactRecord: 'ContactDto',
  ConvertMediaRequest: 'ConvertMediaDto',
  ConvertedMedia: 'ConvertedMediaResponseDto',
  CustomLinkPreview: 'CustomLinkPreviewDto',
  GroupPictureResponse: 'GroupPictureResponseDto',
  GroupSettings: ['GroupSettingsResponseDto', 'GroupSettingsDto'],
  HealthResponse: 'HealthCheckResponseDto',
  JoinGroupResponse: 'GroupJoinedResponseDto',
  LabelRecord: 'LabelDto',
  Location: 'ChatHistoryLocationDto',
  Media: 'ChatHistoryMediaDto',
  MediaConversionAvailability: 'ConversionStatusResponseDto',
  MembershipRequestActionRequest: 'MembershipRequestActionDto',
  MemoryUsage: 'SessionMemoryUsageDto',
  Options: 'BulkMessageOptionsDto',
  Order: 'ChatHistoryOrderDto',
  PaginatedProducts: 'PaginatedProductsDto',
  Pagination: 'ProductPaginationDto',
  ParticipantResult: 'ParticipantOperationResultDto',
  ParticipantsResult: 'ParticipantsOperationResponseDto',
  Poll: 'ChatHistoryPollDto',
  Product: 'ChatHistoryProductDto',
  ProductMessageResponse: 'ProductMessageResponseDto',
  QrCodeResponse: 'QRCodeResponseDto',
  QuotedMessage: 'ChatHistoryQuotedMessageDto',
  ReactionRecord: 'MessageReactionDto',
  ReactionSender: 'MessageReactionSenderDto',
  SearchResults: 'SearchResultsResponseDto',
  QuietHoursSetting: 'QuietHoursSettingDto',
  SessionConfig: 'SessionConfigResponseDto',
  SessionStatsOverview: 'SessionsOverviewResponseDto',
  StatusContact: 'StatusContactDto',
  StatusListResult: 'StatusListResponseDto',
  StatusMediaInput: 'StatusMediaInput',
  StatusRecord: 'StatusDto',
  SubscribeChannelRequest: 'SubscribeChannelDto',
  AddLabelRequest: 'AddLabelDto',
  TemplateRecord: 'TemplateResponseDto',
  UpdateTemplateRequest: 'UpdateTemplateDto',
  WebhookTestResult: 'WebhookTestResponseDto',
};

// ── hand-type parsing (declarations follow the regular formatting of the two files) ──

const memberContext = new WeakMap();
let lastAliases = {};

export function parseHandTypes(source) {
  source = source.replace(/\r\n/g, '\n');
  const types = {};
  const parents = {};
  const constArrays = {};
  for (const [, name, body] of source.matchAll(/export const (\w+)\s*=\s*\[([\s\S]*?)\]\s*as const;/g)) {
    const items = [...body.matchAll(/'([^']*)'|"([^"]*)"/g)].map(m => `'${m[1] ?? m[2]}'`);
    if (items.length) constArrays[name] = items.join(' | ');
  }
  const aliases = {};
  for (const [, name, raw] of source.matchAll(/export type (\w+)\s*=\s*([^{;]+);/g)) {
    const rhs = raw.trim();
    const typeofMatch = rhs.match(/^\(\s*typeof\s+(\w+)\s*\)\s*\[number\]$/);
    aliases[name] = typeofMatch && constArrays[typeofMatch[1]] ? constArrays[typeofMatch[1]] : rhs;
  }
  lastAliases = { ...lastAliases, ...aliases };
  const iface = /export interface (\w+)(?: extends (\w+))? \{([\s\S]*?)\n\}/g;
  for (const [, name, parent, body] of source.matchAll(iface)) {
    types[name] = parseMembers(body);
    if (parent) parents[name] = parent;
  }
  // An `extends` adds the parent's members underneath the child's own (child wins on collision) —
  // without this, every inherited field reads as "missing" and response types like the dashboard's
  // CreatedApiKey (extends ApiKey) can never conform.
  for (const [name, parent] of Object.entries(parents)) {
    if (types[parent]) types[name] = { ...types[parent], ...types[name] };
  }
  const ctx = { types, aliases };
  for (const members of Object.values(types)) {
    memberContext.set(members, ctx);
  }
  return types;
}

/** Splits a declaration body into { field: { optional, token } } via brace-depth scanning. */
function parseMembers(body) {
  const members = {};
  let depth = 0;
  let field = null;
  let buffer = '';
  for (const line of body.split('\n')) {
    const cleaned = line
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/, '')
      .trim();
    if (!cleaned) continue;
    if (depth === 0) {
      const m = cleaned.match(/^(\w+)(\?)?:\s*(.*)$/);
      if (m) {
        field = m[1];
        members[field] = { optional: m[2] === '?', token: m[3] };
        if (m[3].startsWith('{')) {
          depth = countUnbalanced(m[3]);
          buffer = m[3];
        }
        continue;
      }
      // A union too long for one line, as prettier wraps it: each `| member` line continues the field above.
      if (field && cleaned.startsWith('|')) {
        members[field].token = `${members[field].token} ${cleaned}`.trim();
        continue;
      }
    }
    if (depth > 0) {
      buffer += ' ' + cleaned;
      depth += countUnbalanced(cleaned);
      if (depth <= 0) members[field].token = buffer.replace(/\s+/g, ' ');
    }
  }
  return members;
}

function countUnbalanced(s) {
  let n = 0;
  for (const ch of s) {
    if (ch === '{' || ch === '[') n++;
    else if (ch === '}' || ch === ']') n--;
  }
  return n;
}

// ── shape tokens: reduce hand TS text and JSON schema nodes to comparable strings ──

const MAX_DEPTH = 4;

/** Preserve JSON kinds while sorting numeric enums numerically and other enums by their encoded values. */
const sortEnumMembers = members =>
  members.every(member => typeof member === 'number')
    ? members.slice().sort((a, b) => a - b)
    : members.slice().sort((a, b) => {
        const left = JSON.stringify(a);
        const right = JSON.stringify(b);
        return left < right ? -1 : left > right ? 1 : 0;
      });
const enumToken = members => `enum(${JSON.stringify(sortEnumMembers(members))})`;

export function handToken(text, types = {}, depth = 0, aliases = lastAliases) {
  const t = text
    .trim()
    .replace(/;$/, '')
    .replace(/^\|\s*/, '')
    .trim();
  if (t.endsWith('[]')) return `array<${handToken(t.slice(0, -2), types, depth, aliases)}>`;
  const arrMatch = t.match(/^Array<([\s\S]+)>$/);
  if (arrMatch) return `array<${handToken(arrMatch[1], types, depth, aliases)}>`;
  if (/^(string|number|boolean|unknown|any)$/.test(t)) return t;
  if (aliases && aliases[t] && depth < MAX_DEPTH) {
    return handToken(aliases[t], types, depth + 1, aliases);
  }
  const literals = [...t.matchAll(/'([^']*)'|"([^"]*)"/g)].map(m => m[1] ?? m[2]);
  // Unquoted numeric literals (font enums like 0|1|2|6) count too.
  const numerics = [...t.matchAll(/(?<![\w.'"])(-?\d+(?:\.\d+)?)(?![\w.])/g)].map(m => Number(m[1]));
  if (literals.length && literals.length === t.split('|').length) return enumToken(literals);
  if (numerics.length && numerics.length === t.split('|').length) return enumToken(numerics);
  if (t.includes('|')) {
    const parts = t
      .split('|')
      .map(p => p.trim())
      .filter(p => p && p !== 'undefined');
    const nullable = parts.includes('null');
    const rest = parts.filter(p => p !== 'null');
    if (nullable && rest.length === 1) return `${handToken(rest[0], types, depth, aliases)}|null`;
    // A nullable literal union ('a' | 'b' | null) is the enum of its literals with a null arm.
    const inner = nullable && rest.length > 1 ? handToken(rest.join(' | '), types, depth, aliases) : '';
    if (inner.startsWith('enum(')) return `${inner}|null`;
    return `union(${rest
      .map(p => handToken(p, types, depth, aliases))
      .sort()
      .join(',')})`;
  }
  if (t.startsWith('{') && t.endsWith('}') && depth < MAX_DEPTH) {
    const inlineMembers = parseMembers(t.slice(1, -1).replace(/;\s*/g, ';\n'));
    return `object(${Object.entries(inlineMembers)
      .map(([f, v]) => `${f}${v.optional ? '?' : ''}:${handToken(v.token, types, depth + 1, aliases)}`)
      .sort()
      .join(',')})`;
  }
  const ref = types[t];
  if (ref && depth < MAX_DEPTH) {
    return `object(${Object.entries(ref)
      .map(([f, v]) => `${f}${v.optional ? '?' : ''}:${handToken(v.token, types, depth + 1, aliases)}`)
      .sort()
      .join(',')})`;
  }
  return t; // named type not resolvable in this file (e.g. Jid) — compare by name
}

export function schemaToken(node, schemas, depth = 0) {
  const token = baseSchemaToken(node, schemas, depth);
  // OpenAPI 3.0 nullability is a SIBLING flag on the node (`nullable: true`), not a type member —
  // dropping it silently downgraded every honest `string | null` hand type to a false mismatch.
  return node?.nullable === true && !token.endsWith('|null') ? `${token}|null` : token;
}

function baseSchemaToken(node, schemas, depth = 0) {
  if (!node || typeof node !== 'object') return 'any';
  if (node.$ref) {
    const target = schemas[node.$ref.split('/').pop()];
    return depth < MAX_DEPTH ? schemaToken(target, schemas, depth + 1) : 'object';
  }
  if (node.enum) {
    // OpenAPI 3.0 lists null among the members of a nullable enum; schemaToken adds the null arm back.
    const members = node.nullable === true ? node.enum.filter(m => m !== null) : node.enum;
    return enumToken(members);
  }
  if (node.type === 'array') return `array<${schemaToken(node.items, schemas, depth)}>`;
  if (node.anyOf || node.oneOf) {
    const parts = (node.anyOf ?? node.oneOf).map(n => schemaToken(n, schemas, depth + 1));
    const nullable = parts.includes('null');
    const rest = parts.filter(p => p !== 'null').filter(p => p !== 'any' || !nullable);
    if (nullable && rest.length === 1) return `${rest[0]}|null`;
    return `union(${rest.sort().join(',')})`;
  }
  if (node.allOf) {
    // OpenAPI 3.0 composes class-typed fields (and ref+nullable pairs) as allOf members — merge
    // the members' object tokens into one (later members win, matching composition semantics).
    const merged = Object.assign({}, ...node.allOf.map(n => parseObjectToken(schemaToken(n, schemas, depth + 1))));
    return `object(${Object.entries(merged)
      .map(([f, v]) => `${f}${v.optional ? '?' : ''}:${v.token}`)
      .sort()
      .join(',')})`;
  }
  if (node.type === 'object') {
    if (depth >= MAX_DEPTH) return 'object';
    const required = new Set(node.required ?? []);
    const props = Object.entries(node.properties ?? {}).map(
      ([f, v]) => `${f}${required.has(f) ? '' : '?'}:${schemaToken(v, schemas, depth + 1)}`,
    );
    return `object(${props.sort().join(',')})`;
  }
  return node.type ?? 'any';
}

/** Splits an object(...) token back into { field: { optional, token } } for field-level diffing. */
export function parseObjectToken(token) {
  const inner = token.match(/^object\((.*)\)$/)?.[1];
  if (inner === undefined) return {};
  const members = {};
  let depth = 0;
  let buffer = '';
  let quoted = false;
  let escaped = false;
  for (const ch of inner) {
    if (quoted) {
      buffer += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      buffer += ch;
      continue;
    }
    if (ch === ',' && depth === 0) {
      pushMember();
      continue;
    }
    if (ch === '(' || ch === '<' || ch === '{') depth++;
    if (ch === ')' || ch === '>' || ch === '}') depth--;
    buffer += ch;
  }
  pushMember();
  function pushMember() {
    const m = buffer.match(/^(\w+)(\?)?:(.*)$/s);
    if (m) members[m[1]] = { optional: m[2] === '?', token: m[3] };
    buffer = '';
  }
  return members;
}

/** Fields whose contract side reduces to a primitive/enum/array/null-union get token-level diffing.
 *  `array<enum(...)>` counts: an array of enum members is exactly as comparable as a bare one, and
 *  leaving it out silently ungated every vocabulary that travels as a list, the webhook event set
 *  above all, on every client at once. So does a null arm after an enum or an array: a nullable
 *  field was skipped, and with it the vocabulary of SessionProxy.proxyType. */
function isSimpleToken(token) {
  return /^(string|number|integer|float|boolean|unknown|any)(\|null)?$|^enum\(\[[\s\S]*\]\)(\|null)?$|^array<((string|number|integer|float|boolean)(\|null)?|enum\(\[[\s\S]*\]\))>(\|null)?$/.test(
    token,
  );
}

/**
 * Whether a hand token conforms to a contract token. Equal tokens do. Beyond that only the numeric kinds differ: a
 * contract `number` takes every kind, and a contract `integer` takes an integer kind and JavaScript's `number` but
 * never a float. The wrapper around the kind (an array, a null arm) must be the same on both sides.
 */
const NUMERIC_KIND = /^(array<)?(number|integer|float)((?:\|null)?>?(?:\|null)?)$/;
function tokensAgree(hand, contract) {
  if (hand === contract) return true;
  const h = NUMERIC_KIND.exec(hand);
  const c = NUMERIC_KIND.exec(contract);
  if (!h || !c || h[1] !== c[1] || h[3] !== c[3]) return false;
  return c[2] === 'number' || (c[2] === 'integer' && h[2] !== 'float');
}

function resolveObjectSchema(node, schemas) {
  if (!node || typeof node !== 'object') return null;
  if (node.$ref) return schemas[node.$ref.split('/').pop()] ?? null;
  if (Array.isArray(node.allOf) && node.allOf.length === 1 && node.allOf[0].$ref) {
    return schemas[node.allOf[0].$ref.split('/').pop()] ?? null;
  }
  if (node.type === 'object' && node.properties) return node;
  return null;
}

/**
 * Compares one hand type against one schema. Returns an array of human-readable diff lines —
 * empty when the pair conforms. Exported for the spec; the CLI loop below is a thin driver.
 * `namesOnly` keeps the field-name comparison and drops optionality and token (see NAMES_ONLY).
 */
export function comparePair(
  handName,
  handMembers,
  schemaName,
  schema,
  schemas,
  compareOptionality = true,
  namesOnly = false,
  floatFields = [],
  stringFields = [],
) {
  const diffs = [];
  const ctx = memberContext.get(handMembers);
  const schemaFields = parseObjectToken(schemaToken(schema, schemas));
  for (const [field, handInfo] of Object.entries(handMembers)) {
    const sField = schemaFields[field];
    if (!sField) {
      diffs.push(`hand has "${field}" — contract does not`);
      continue;
    }
    if (namesOnly) continue;
    if (compareOptionality && handInfo.optional !== sField.optional) {
      diffs.push(
        `"${field}": hand ${handInfo.optional ? 'optional' : 'required'}, contract ${sField.optional ? 'optional' : 'required'}`,
      );
      continue;
    }
    const rawHand = handInfo.token.trim().replace(/;$/, '');
    if (rawHand.startsWith('{') && rawHand.endsWith('}')) {
      const subSchema = resolveObjectSchema(schema?.properties?.[field], schemas);
      if (subSchema) {
        const inlineMembers = parseMembers(rawHand.slice(1, -1).replace(/;\s*/g, ';\n'));
        if (ctx) memberContext.set(inlineMembers, ctx);
        for (const subDiff of comparePair(
          `${handName}.${field}`,
          inlineMembers,
          `${schemaName}.${field}`,
          subSchema,
          schemas,
          compareOptionality,
          namesOnly,
          floatFields,
          stringFields,
        )) {
          diffs.push(`${field}.${subDiff}`);
        }
        continue;
      }
    }
    if (isSimpleToken(sField.token)) {
      let hand = isSimpleToken(handInfo.token)
        ? handInfo.token
        : handToken(handInfo.token, ctx?.types ?? { [handName]: handMembers }, 0, ctx?.aliases ?? lastAliases);
      let contract = sField.token;
      if (!compareOptionality) {
        // Java (the only such client) cannot express non-null references — strip null arms on
        // BOTH sides so nullability does not read as drift there; enums and kinds still compare.
        hand = hand.replace(/\|null$/, '');
        contract = contract.replace(/\|null$/, '');
        // Gson serializes an enum constant by its name, i.e. as a JSON string, so a NUMERIC enum
        // cannot be modelled as a Java enum without a custom adapter: the wire would carry
        // "86400" for a field the contract types as a number. Those components stay `Integer`
        // here; the literal set is gated on every other client. String enums ARE modelled as Java
        // enums and keep comparing by presence.
        const enumMembers = /^enum\((\[[\s\S]*\])\)$/.exec(contract)?.[1];
        const members = enumMembers ? JSON.parse(enumMembers) : [];
        // A scalar only: a list of integers is no stand-in for a scalar enum.
        if (
          /^(number|integer|float)$/.test(hand) &&
          members.length > 0 &&
          members.every(value => typeof value === 'number')
        ) {
          hand = contract;
        }
      }
      // The one field a client deliberately types as a float for an integer contract (see FLOAT_FOR_INTEGER).
      if (floatFields.includes(field) && /^float(\|null)?$/.test(hand))
        contract = contract.replace(/^integer/, 'float');
      // A field a client deliberately types as a plain string for a vocabulary of strings (see STRING_FOR_ENUM).
      if (stringFields.includes(field)) {
        contract = contract.replace(/enum\((\[[\s\S]*\])\)/, (token, members) =>
          JSON.parse(members).every(value => typeof value === 'string') ? 'string' : token,
        );
      }
      const absorbs = handInfo.absorbsNull && tokensAgree(`${hand}|null`, contract);
      // Any other hand token is drift. One no parser could reduce (an alias that is not exported, an enum, a
      // type outside the known kinds) fails too: skipping it left the field uncompared while the run passed.
      if (!tokensAgree(hand, contract) && !absorbs) {
        const read = isSimpleToken(hand) || /^(?:union\(|object\(|array<|dict$|object$)/.test(hand);
        diffs.push(
          read
            ? `"${field}": hand ${hand}, contract ${contract}`
            : `"${field}": hand type could not be read (${hand || 'empty'}), contract ${contract}`,
        );
      }
    }
  }
  for (const field of Object.keys(schemaFields)) {
    if (!(field in handMembers)) diffs.push(`contract has "${field}" — hand does not`);
  }
  return diffs;
}

// ── per-language hand parsers (same member-map contract as parseHandTypes) ──

/**
 * Python (sdk/python/openwa/types.py): TypedDict classes with `total=False` optionality,
 * `Optional[X]`/`X | None` null unions, `List[X]`, inline and aliased `Literal[...]` enums, and
 * TypedDict inheritance (the parent's own total flag governs its members).
 */
export function parsePythonTypes(source) {
  source = source.replace(/\r\n/g, '\n');
  // Join continuation lines inside unclosed brackets so multi-line Literal[...] aliases and
  // annotations parse as one token (a truncated `Literal[` is worse than no token).
  const joined = [];
  let carry = '';
  for (const line of source.split('\n')) {
    if (line.trim().startsWith('#')) continue;
    carry = carry ? carry + ' ' + line.trim() : line;
    let depth = 0;
    for (const ch of carry) {
      if (ch === '[' || ch === '{' || ch === '(') depth++;
      else if (ch === ']' || ch === '}' || ch === ')') depth--;
    }
    if (depth <= 0) {
      joined.push(carry);
      carry = '';
    }
  }
  if (carry) joined.push(carry);
  source = joined.join('\n');
  const dicts = {};
  const parents = {};
  const optionalAll = new Set();
  // Functional TypedDict form (`Name = TypedDict("Name", { ... }, total=False)`): the only way to
  // declare a field named `from` (a Python keyword), so MessageRecord uses it. Normalise each into
  // the same shape the class-form parse below produces, so both forms map identically.
  for (const m of source.matchAll(/(\w+) = TypedDict\(\s*"\w+",\s*\{([\s\S]*?)\}\s*,?\s*(total=False)?\s*,?\s*\)/g)) {
    const [, name, body, totalFalse] = m;
    // Same member shape parsePythonMembers produces, so the downstream token merge treats both
    // forms identically. Optional[...] unwraps to the inner type and marks the member optional.
    const members = {};
    // The bracket-joining preprocessing above collapses the dict to ONE line, so fields are
    // delimited by the next `"key":` (lookahead), not by newlines.
    for (const f of body.matchAll(/"([^"]+)"\s*:\s*([\s\S]+?)(?=\s*,?\s*(?:\}|$)|\s*,\s*"[^"]+"\s*:)/g)) {
      // Optional[...] stays verbatim: the comparator reads it as `T|null` (nullability), distinct
      // from optionality. Only total=False / NotRequired mark a member optional.
      let token = f[2].trim().replace(/,$/, '');
      let optional = !!totalFalse;
      const notReq = token.match(/^NotRequired\[([\s\S]+)\]$/);
      if (notReq) {
        token = notReq[1].trim();
        optional = true;
      }
      members[f[1]] = { optional, token, __py: true };
    }
    dicts[name] = members;
  }
  const blocks = [...source.matchAll(/class (\w+)\(([^)]*)\):\n([\s\S]*?)(?=\nclass |\n_?[A-Z]\w+ = |\n*$)/g)];
  // A subclass never re-mentions TypedDict — accept any class whose base chain reaches one
  // (fixpoint: a class is rooted when a base is itself a rooted class).
  const basesOf = Object.fromEntries(
    blocks.map(([, n, b]) => [
      n,
      b
        .split(',')
        .map(x => x.trim())
        .filter(x => x && x !== 'TypedDict' && !x.includes('=')),
    ]),
  );
  let rooted = new Set([
    ...Object.keys(dicts),
    ...blocks.filter(([, , b]) => /(^|\W)TypedDict(\W|$)/.test(b)).map(([, n]) => n),
  ]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const name of Object.keys(basesOf)) {
      if (rooted.has(name)) continue;
      if (basesOf[name].some(b => rooted.has(b))) {
        rooted.add(name);
        grew = true;
      }
    }
  }
  for (const [, name, bases, body] of blocks) {
    if (!rooted.has(name)) continue;
    if (/total=False/.test(bases)) optionalAll.add(name);
    if (basesOf[name].length) parents[name] = basesOf[name];
    dicts[name] = parsePythonMembers(body);
  }

  const aliases = {};
  for (const [, name, rhs] of source.matchAll(/^([A-Z]\w+) = (.+)$/gm)) aliases[name] = rhs.trim();
  const resolve = (name, depth = 0) => {
    if (depth >= 4) return 'object';
    if (dicts[name]) return pythonObjectToken(dicts[name], resolve, depth);
    if (aliases[name] !== undefined) return pythonToken(aliases[name], resolve, depth);
    return name;
  };
  const merged = {};
  for (const name of Object.keys(dicts)) {
    merged[name] = {};
    for (const base of parents[name] ?? []) Object.assign(merged[name], dicts[base] ?? {});
    Object.assign(merged[name], dicts[name]);
  }
  // total=False marks the class's OWN members optional; inherited members keep the parent's flag.
  for (const [name, members] of Object.entries(merged)) {
    for (const [field, info] of Object.entries(members)) {
      if (dicts[name] && dicts[name][field] && dicts[name][field].__py) {
        if (optionalAll.has(name)) info.optional = true;
        info.token = pythonToken(info.token, resolve);
      }
    }
  }
  return merged;
}

function parsePythonMembers(body) {
  const members = {};
  let inDoc = false;
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    const quotes = (rawLine.match(/"""/g) ?? []).length;
    if (quotes >= 2 && !inDoc) continue; // one-line docstring
    if (quotes === 1) {
      inDoc = !inDoc;
      continue;
    }
    if (inDoc || !t || t.startsWith('#')) continue;
    const m = t.match(/^(\w+)\s*:\s*(.+)$/);
    if (!m) continue;
    let optional = false;
    // A trailing comment would hide the NotRequired[...] wrapper and leave an unreadable type token,
    // so the member read as required and its type went uncompared.
    let typeText = m[2].replace(/\s+#.*$/, '');
    const notReq = typeText.match(/^NotRequired\[(.+)\]$/s);
    if (notReq) {
      optional = true;
      typeText = notReq[1];
    }
    members[m[1]] = { optional, token: typeText.replace(/,$/, '').trim(), __py: true };
  }
  return members;
}

function pythonObjectToken(members, resolve, depth) {
  const parts = [];
  for (const [f, v] of Object.entries(members)) {
    parts.push(`${f}${v.optional ? '?' : ''}:${pythonToken(v.token, resolve, depth + 1)}`);
  }
  return `object(${parts.sort().join(',')})`;
}

function pythonToken(text, resolve, depth = 0) {
  let t = text.trim();
  if (t.endsWith(',')) t = t.slice(0, -1).trim();
  if (depth >= 4) return 'object';
  let nullable = false;
  if (/^Optional\[/.test(t)) {
    nullable = true;
    t = t
      .replace(/^Optional\[/, '')
      .replace(/\]$/, '')
      .trim();
  } else if (/\|\s*None$/.test(t)) {
    // No bracket to strip here: the last one belongs to the type (`Literal["x"] | None`, `list[str] | None`).
    nullable = true;
    t = t.replace(/\s*\|\s*None$/, '').trim();
  }
  const base = (() => {
    if (t === 'str') return 'string';
    if (t === 'int') return 'integer';
    if (t === 'float') return 'float';
    if (t === 'bool') return 'boolean';
    if (t === 'Any') return 'any';
    if (t === 'list' || t === 'List') return 'unknown';
    const lit = t.match(/^Literal\[(.+)\]$/s);
    if (lit) {
      // Quoted members are string enums; bare members are the numeric ones (a status font, a pin
      // window). Both must reduce to the same enum token the schema side emits. A Literal whose
      // members went unread fell through to a non-simple token, which comparePair then skips, so
      // the field silently stopped being gated.
      const quoted = [...lit[1].matchAll(/["']([^"']+)["']/g)].map(m => m[1]);
      const vals = quoted.length ? quoted : [...lit[1].matchAll(/-?\d+(?:\.\d+)?/g)].map(m => Number(m[0]));
      if (vals.length) return enumToken(vals);
    }
    const lst = t.match(/^(?:List|list)\[(.+)\]$/s);
    if (lst) return `array<${pythonToken(lst[1], resolve, depth + 1)}>`;
    if (/^(?:Dict|dict)\[/.test(t)) return 'dict';
    if (/^(?:Union|union)\[/.test(t)) {
      const inner = t.slice(t.indexOf('[') + 1, -1);
      const parts = inner
        .split(',')
        .map(x => pythonToken(x, resolve, depth + 1))
        .sort();
      return `union(${parts.join(',')})`;
    }
    if (/^[A-Z]\w*$/.test(t)) return resolve ? resolve(t, depth) : t;
    return t;
  })();
  return nullable ? `${base}|null` : base;
}

/**
 * Go (sdk/go/types_*.go): struct fields with json tags — pointer/omitempty/slice ⇒ optional,
 * pointer ⇒ token|null; scalar defined types resolve to their underlying kind, and const blocks
 * grouped per defined type produce enum tokens.
 */
export function parseGoTypes(sources) {
  sources = sources.map(s => s.replace(/\r\n/g, '\n'));
  const structs = {};
  const scalarAliases = {};
  const constGroups = {};
  // A time.Time marshals to an RFC 3339 string.
  const kindMap = {
    string: 'string',
    int: 'integer',
    int64: 'integer',
    float64: 'float',
    bool: 'boolean',
    any: 'any',
    'time.Time': 'string',
  };

  for (const source of sources) {
    for (const [, name, underlying] of source.matchAll(/^type (\w+) (string|int|int64|float64|bool|any)$/gm)) {
      scalarAliases[name] = kindMap[underlying];
    }
    for (const block of source.matchAll(/type (\w+) struct \{([\s\S]*?)\n\}/g)) {
      const members = {};
      for (const line of block[2].split('\n')) {
        const m = line.match(/^\s*[A-Z]\w*\s+([\w[\]*.]+)\s+`json:"([^"]+)"`/);
        if (!m) continue;
        const json = m[2].split(',');
        const field = json[0];
        if (!field || field === '-') continue;
        const fullType = m[1];
        const omitempty = json.includes('omitempty');
        const ptr = fullType.startsWith('*');
        // omitempty is what drops a key on the wire — THAT is optionality. A bare pointer (no
        // omitempty) serializes null: a REQUIRED nullable field, not an optional one. A bare
        // []T is a required array (slices are nil-able in Go but not absent on the wire).
        members[field] = { optional: omitempty, token: '', __struct: fullType, __ptr: ptr, __omit: omitempty };
      }
      structs[block[1]] = members;
    }
    for (const cblock of source.matchAll(/const \(([\s\S]*?)\n\)/g)) {
      for (const line of cblock[1].split('\n')) {
        // gofmt pads name/type with multiple spaces — \s+ on both sides of the type.
        // A quoted value is a string enum, a bare one the numeric kind (pin windows, status
        // fonts). Reading only the quoted form left every numeric Go enum resolving to plain
        // `number`, which reports as drift against an enum schema and cannot be satisfied.
        const m = line.match(/^\s*\w+\s+(\w+)\s+=\s+(?:["']([^"']+)["']|(-?\d+(?:\.\d+)?))\s*(?:\/\/.*)?$/);
        if (m) (constGroups[m[1]] ??= []).push(m[2] ?? Number(m[3]));
      }
    }
  }

  // defined scalar types whose consts exist become enums
  for (const [tname, vals] of Object.entries(constGroups)) {
    if (scalarAliases[tname]) scalarAliases[tname] = enumToken([...new Set(vals)]);
  }

  const expand = (typeText, depth = 0) => {
    if (depth >= 4) return 'object';
    if (typeText.startsWith('map[')) return 'dict';
    if (typeText.startsWith('[]')) return `array<${expand(typeText.slice(2), depth + 1)}>`;
    if (typeText.startsWith('*')) return `${expand(typeText.slice(1), depth + 1)}|null`;
    if (structs[typeText]) {
      const parts = Object.entries(structs[typeText]).map(([f, v]) => `${f}${v.optional ? '?' : ''}:${v.token}`);
      return `object(${parts.sort().join(',')})`;
    }
    return scalarAliases[typeText] ?? kindMap[typeText] ?? typeText;
  };

  for (const members of Object.values(structs)) {
    for (const v of Object.values(members)) {
      v.token = expand(v.__struct);
      // pointer+omitempty is "absent-dominant": JSON null and a missing key are indistinguishable
      // through *T with omitempty, so the null arm is dropped and the field flagged absorbsNull —
      // a nil *T covers both an absent key and an explicit null, so it also conforms to an
      // optional-nullable contract, which Go cannot spell distinctly.
      if (v.__ptr && v.__omit) {
        v.token = v.token.replace(/\|null$/, '');
        v.absorbsNull = true;
      }
    }
  }
  return structs;
}

/**
 * Java (sdk/java/.../model/*.java): record components — the object model cannot express
 * requiredness (every reference is nullable), so these pairs compare presence + type tokens only
 * (the client config sets compareOptionality=false).
 */
export function parseJavaTypes(sources) {
  sources = sources.map(s => s.replace(/\r\n/g, '\n'));
  const records = {};
  const primMap = {
    String: 'string',
    int: 'integer',
    long: 'integer',
    double: 'float',
    float: 'float',
    boolean: 'boolean',
    Integer: 'integer',
    Long: 'integer',
    // The boxed numerics as a family: a component typed `Double` resolved to the bare class name,
    // which is not a simple token, so its type went uncompared while the field counted as present.
    Double: 'float',
    Float: 'float',
    Short: 'integer',
    Byte: 'integer',
    Boolean: 'boolean',
    JsonObject: 'any',
    Object: 'any',
    BigDecimal: 'float',
    Instant: 'string',
    LocalDate: 'string',
  };
  const enums = {};
  for (const raw of sources) {
    const source = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of source.matchAll(/public enum (\w+)\s*\{([\s\S]*?)\n\}/g)) {
      // Constants end at the first `;` (anything after it is methods/fields). Gson emits the
      // @SerializedName value when present and the constant's own name otherwise, so that is the
      // wire member. Without this the whole enum resolved to its Java type name, which is not a
      // simple token, so comparePair skipped the field and a wrong wire value went unnoticed.
      const members = [];
      for (const part of m[2].split(';')[0].split(',')) {
        const serialized = part.match(/@SerializedName\("([^"]+)"\)/);
        if (serialized) {
          members.push(serialized[1]);
          continue;
        }
        const bare = part
          .replace(/@\w+\([^)]*\)/g, '')
          .trim()
          .match(/^([A-Z][A-Z0-9_]*)$/);
        // A bare UNKNOWN is the client-side sentinel the SDK decodes an unrecognised token to, not
        // a wire member. An annotated @SerializedName("unknown") is a real member and counts above.
        if (bare && bare[1] !== 'UNKNOWN') members.push(bare[1]);
      }
      if (members.length) enums[m[1]] = enumToken([...new Set(members)]);
    }
  }
  for (const raw of sources) {
    // Javadoc BETWEEN record components breaks comma-splitting — strip comments first.
    const source = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of source.matchAll(/record (\w+)\(([^)]*)\)/g)) {
      const members = {};
      // Split at TOP-LEVEL commas only. A plain split(',') tears `Map<String, Object> config` into
      // two halves: the first is unparseable and dropped, the second parses as type `Object>` with
      // the right field NAME, so the member survived with a token nothing could compare and the
      // pair passed on names alone.
      const components = [];
      let buffer = '';
      let angle = 0;
      for (const ch of m[2]) {
        if (ch === '<') angle++;
        else if (ch === '>') angle--;
        if (ch === ',' && angle === 0) {
          components.push(buffer);
          buffer = '';
          continue;
        }
        buffer += ch;
      }
      if (buffer.trim()) components.push(buffer);
      for (const comp of components) {
        const cm = comp.trim().match(/^(?:final\s+)?([\w<>,.\[\]\s]+?)\s+(\w+)$/);
        if (!cm) continue;
        members[cm[2]] = { optional: true, token: cm[1].trim(), __java: cm[1].trim() };
      }
      records[m[1]] = members;
    }
  }
  const expand = (rawType, depth = 0) => {
    if (depth >= 4) return 'object';
    // Strip a package qualifier first: `java.util.List<String>` is the same shape as `List<String>`,
    // and records here use both spellings. Matching only the unqualified one left the qualified
    // components resolving to their raw text, which is not a simple token, so comparePair skipped
    // them, and `mentions` is carried by two request records with its type uncompared.
    const t = rawType.replace(/^(?:\w+\.)+(?=[A-Z])/, '');
    const lst = t.match(/^List<(.+)>$/);
    if (lst) return `array<${expand(lst[1], depth + 1)}>`;
    if (/^Map</.test(t)) return 'dict';
    if (primMap[t]) return primMap[t];
    if (enums[t]) return enums[t];
    const short = t.split('.').pop();
    if (enums[short]) return enums[short];
    if (records[short]) {
      const parts = Object.entries(records[short]).map(([f, v]) => `${f}:${expand(v.__java, depth + 1)}`);
      return `object(${parts.sort().join(',')})`;
    }
    return t;
  };
  for (const members of Object.values(records)) {
    for (const v of Object.values(members)) v.token = expand(v.__java);
  }
  return records;
}

// ── schema coverage: nothing an exposed operation sends or returns goes unmapped by default ──

/** Resources intentionally listed as unexposed in sdk/README.md that are not emitted in openapi.json. */
const NON_OPENAPI_UNEXPOSED = new Set(['mcp', 'docker']);

/**
 * The resources sdk/README.md declares deliberately unexposed, read from the README rather than
 * restated here: a hand-copied second list is what drifts. Entries are kept as written, because
 * `audit` is a whole resource while `auth/api-keys` is one path under /api/auth, next to the
 * exposed `auth/validate`. A parenthetical is commentary on the entry before it, and its own
 * backticks ("key validation itself is the `auth` row above") name no entry.
 *
 * When `openapi` is provided, every parsed token is validated against actual `/api/...` paths in
 * `openapi.json` (or NON_OPENAPI_UNEXPOSED), rejecting stray backticked words or file paths.
 */
export function unexposedResources(readme, openapi = null) {
  const start = readme.indexOf('Deliberately **not** exposed');
  const end = readme.indexOf('Everything else the gateway publishes', start);
  if (start < 0 || end < 0) {
    throw new Error(
      'sdk/README.md: could not find the "Deliberately not exposed" paragraph, so the gates that derive their scope from it cannot run.',
    );
  }
  const colon = readme.indexOf(':', start);
  if (colon < 0 || colon >= end) {
    throw new Error(
      'sdk/README.md: expected a ":" introducing the unexposed resource list in the "Deliberately not exposed" paragraph.',
    );
  }
  const paragraph = readme.slice(colon + 1, end).replace(/\([^)]*\)/g, '');
  const names = [...paragraph.matchAll(/`([^`]+)`/g)].map(m => m[1].trim());
  if (names.length < 8) {
    throw new Error(`sdk/README.md: parsed only ${names.length} unexposed resources, expected the full list.`);
  }
  for (const name of names) {
    if (!/^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)*$/.test(name)) {
      throw new Error(`sdk/README.md: invalid unexposed resource token "${name}" in "Deliberately not exposed" list.`);
    }
  }
  if (openapi?.paths) {
    const apiPaths = Object.keys(openapi.paths);
    const unknown = names.filter(
      name => !NON_OPENAPI_UNEXPOSED.has(name) && !apiPaths.some(p => isUnexposedPath(p, new Set([name]))),
    );
    if (unknown.length > 0) {
      throw new Error(
        `sdk/README.md: unexposed resource token(s) do not match any /api/... route in openapi.json: ${unknown.join(', ')}`,
      );
    }
  }
  return new Set(names);
}

/**
 * Whether the README leaves a contract path unexposed: its resource is listed, or it lies under a listed
 * path such as `auth/api-keys` (and `/api/auth/api-keys-other` does not). Shared with check-sdk-coverage.mjs.
 */
export function isUnexposedPath(path, unexposed) {
  const shape = path.replace(/\{[^}]*\}/g, '*');
  const resource = /^\/api\/sessions\/\*\/([^/]+)/.exec(shape)?.[1] ?? /^\/api\/([^/*]+)/.exec(shape)?.[1] ?? '';
  if (unexposed.has(resource) || unexposed.has(resource.replace(/-rules$/, ''))) return true;
  return [...unexposed].some(
    entry => entry.includes('/') && (shape === `/api/${entry}` || shape.startsWith(`/api/${entry}/`)),
  );
}

/**
 * Every schema an exposed operation sends or returns, nested ones included: request bodies and 2xx
 * responses only, so the shared error envelope is not asked for. A nested schema counts because a
 * parent's complex field is compared by presence only, which leaves the nested shape ungated.
 */
export function exposedSchemas(openapi, unexposed) {
  const seen = new Set();
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.$ref === 'string') {
      const name = /^#\/components\/schemas\/(.+)$/.exec(node.$ref)?.[1];
      if (!name || seen.has(name)) return;
      seen.add(name);
      visit(openapi.components.schemas[name]);
      return;
    }
    Object.values(node).forEach(visit);
  };
  for (const [path, item] of Object.entries(openapi.paths)) {
    if (isUnexposedPath(path, unexposed)) continue;
    for (const operation of Object.values(item)) {
      if (!operation || typeof operation !== 'object') continue;
      visit(operation.requestBody);
      for (const [status, response] of Object.entries(operation.responses ?? {})) {
        if (status.startsWith('2')) visit(response);
      }
    }
  }
  return seen;
}

/** The exposed operations whose request body or 2xx response holds an object no schema name stands for. */
export function inlineBodies(openapi, unexposed) {
  const inline = node =>
    Boolean(node) &&
    typeof node === 'object' &&
    !node.$ref &&
    (Boolean(node.properties) || Object.values(node).some(inline));
  const found = [];
  for (const [path, item] of Object.entries(openapi.paths)) {
    if (isUnexposedPath(path, unexposed)) continue;
    for (const [verb, operation] of Object.entries(item)) {
      if (!operation || typeof operation !== 'object') continue;
      const success = Object.entries(operation.responses ?? {}).filter(([status]) => status.startsWith('2'));
      if (inline(operation.requestBody) || success.some(([, response]) => inline(response))) {
        found.push(`${verb.toUpperCase()} ${path}`);
      }
    }
  }
  return found;
}

/**
 * What stands between the exposed schemas and a green run: a schema no client compares and
 * UNMAPPED_SCHEMAS does not record, and a record that no longer describes anything.
 */
export function schemaCoverageProblems(exposed, compared, unmapped) {
  const problems = [];
  for (const name of [...exposed].sort()) {
    if (!compared.has(name) && !(name in unmapped)) {
      problems.push(
        `${name} is sent or returned by the SDKs but no client compares it and UNMAPPED_SCHEMAS does not record it`,
      );
    }
  }
  for (const name of Object.keys(unmapped)) {
    if (!exposed.has(name)) problems.push(`UNMAPPED_SCHEMAS lists ${name}, which no exposed operation uses: remove it`);
    else if (compared.has(name))
      problems.push(`UNMAPPED_SCHEMAS lists ${name}, which a client now compares: remove it`);
  }
  return problems;
}

// --- per-operation request/response type bindings ---

const normalizeOpPath = path =>
  path
    .replace(/\$\{[^}]*\}/g, '*')
    .replace(/\{[^}]*\}/g, '*')
    .replace(/\*+/g, '*')
    .replace(/\/+$/, '');

const stripCStyleComments = src =>
  src
    .replace(/\r\n/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const splitTopLevelCommas = text => {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
    } else if ('([{<'.includes(c)) {
      depth++;
    } else if (')]}>'.includes(c)) {
      depth = Math.max(0, depth - 1);
    } else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
};

const schemaRefSpec = schema => {
  if (!schema || typeof schema !== 'object') return null;
  if (typeof schema.$ref === 'string') return /^#\/components\/schemas\/(.+)$/.exec(schema.$ref)?.[1] ?? null;
  if (schema.type === 'array' && schema.items) {
    const inner = schemaRefSpec(schema.items);
    return inner ? `array<${inner}>` : null;
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length === 1) return schemaRefSpec(schema.allOf[0]);
  return null;
};

/** Build a map of `"VERB /normalized/path" -> { req, res }` for exposed OpenAPI operations. */
export function openApiOperationBindings(openapi, unexposed) {
  const ops = new Map();
  for (const [rawPath, item] of Object.entries(openapi.paths ?? {})) {
    if (isUnexposedPath(rawPath, unexposed)) continue;
    for (const [verb, op] of Object.entries(item ?? {})) {
      if (!op || typeof op !== 'object') continue;
      const method = verb.toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) continue;
      const req = schemaRefSpec(op.requestBody?.content?.['application/json']?.schema);
      let res = null;
      for (const [status, resp] of Object.entries(op.responses ?? {})) {
        if (!status.startsWith('2')) continue;
        const found = schemaRefSpec(resp?.content?.['application/json']?.schema);
        if (found) {
          res = found;
          break;
        }
      }
      ops.set(`${method} ${normalizeOpPath(rawPath)}`, { rawPath, req, res });
    }
  }
  return ops;
}

const JS_REQUEST_ALIAS_TARGETS = {
  UpdateGroupSettingsRequest: ['GroupSettingsDto'],
  UpdateTemplateRequest: ['UpdateTemplateDto'],
  UpdateWebhookRequest: ['UpdateWebhookDto'],
};

function extractJsOperationBindings(rootDir) {
  const files = [
    `${rootDir}sdk/javascript/src/client.ts`,
    ...readdirSync(`${rootDir}sdk/javascript/src/resources`)
      .filter(f => f.endsWith('.ts'))
      .sort()
      .map(f => `${rootDir}sdk/javascript/src/resources/${f}`),
  ];
  const bindings = [];
  for (const file of files) {
    const src = stripCStyleComments(readFileSync(file, 'utf8'));
    const methodRe = /^ {2}(?:async\s+)?([a-zA-Z]\w*)\s*\(([^)]*)\)\s*:\s*Promise<([^>]+)>\s*\{([\s\S]*?)\n {2}\}/gm;
    for (const m of src.matchAll(methodRe)) {
      const [, methodName, params, sigRet, body] = m;
      if (methodName === 'sendMedia' || methodName === 'request' || methodName === 'requestBytes') continue;
      let verb = null;
      let path = null;
      let reqArg = null;
      let callRet = null;
      const mediaM = body.match(/\.sendMedia\(\s*\w+\s*,\s*['"`]([\w-]+)['"`]\s*,\s*(\w+)/);
      const reqM = body.match(/\.request(?:<([^>]+)>)?\(\s*\{([\s\S]*)\}\s*(?:,\s*[^)]+)?\)/);
      if (mediaM) {
        verb = 'POST';
        path = `/api/sessions/*/messages/${mediaM[1]}`;
        reqArg = mediaM[2];
        callRet = 'MessageResponse';
      } else if (reqM) {
        callRet = reqM[1]?.trim() ?? null;
        const obj = reqM[2];
        verb = obj.match(/method:\s*['"](GET|POST|PUT|PATCH|DELETE)['"]/)?.[1] ?? null;
        const rawPath = obj.match(/path:\s*[`'"]([^`'"]+)[`'"]/)?.[1] ?? null;
        path = rawPath ? normalizeOpPath(rawPath) : null;
        const bodyM = obj.match(/\bbody(?:\s*:\s*([^,\n]+))?/);
        reqArg = bodyM ? (bodyM[1]?.trim() ?? 'body') : null;
      }
      if (!verb || !path) continue;
      let reqType = null;
      if (reqArg && /^\w+$/.test(reqArg)) {
        const paramM = params.match(new RegExp(`\\b${reqArg}\\??\\s*:\\s*([^,)=]+)`));
        reqType = paramM ? paramM[1].trim() : null;
      }
      bindings.push({
        methodName,
        op: `${verb} ${path}`,
        reqType,
        sigRet: sigRet.trim(),
        callRet,
      });
    }
  }
  return bindings;
}

function extractPythonOperationBindings(rootDir) {
  const files = [
    `${rootDir}sdk/python/openwa/client.py`,
    ...readdirSync(`${rootDir}sdk/python/openwa/resources`)
      .filter(f => f.endsWith('.py') && f !== '__init__.py')
      .sort()
      .map(f => `${rootDir}sdk/python/openwa/resources/${f}`),
  ];
  const bindings = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const dm = /^ {4}def ([a-z]\w*)\(/.exec(lines[i]);
      if (!dm) continue;
      const methodName = dm[1];
      if (methodName.startsWith('_')) continue;
      let j = i;
      while (j < lines.length && !/\)\s*->\s*[^:]+:/.test(lines.slice(i, j + 1).join(' '))) j++;
      const sig = lines.slice(i, j + 1).join(' ');
      const sm = /def \w+\(([\s\S]*)\)\s*->\s*([^:]+):/.exec(sig);
      if (!sm) continue;
      let k = j + 1;
      while (k < lines.length && (lines[k].trim() === '' || lines[k].startsWith('        '))) k++;
      const body = lines.slice(j + 1, k).join('\n');
      const params = sm[1];
      const sigRet = sm[2].trim();
      let verb = null;
      let path = null;
      let reqArg = null;
      const mediaM = body.match(/self\._send_media\(\s*\w+\s*,\s*"([\w-]+)"\s*,\s*(\w+)/);
      const reqM = body.match(/\.request\(\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*((?:f?"[^"\n]*"\s*)+)([\s\S]*?)\)/);
      if (mediaM) {
        verb = 'POST';
        path = `/api/sessions/*/messages/${mediaM[1]}`;
        reqArg = mediaM[2];
      } else if (reqM) {
        verb = reqM[1];
        const rawPath = [...reqM[2].matchAll(/"([^"]*)"/g)].map(x => x[1]).join('');
        path = rawPath.startsWith('/api/') ? normalizeOpPath(rawPath) : null;
        const bm = reqM[3].match(/\bbody\s*=\s*([^,)\n]+)/);
        reqArg = bm ? bm[1].trim() : null;
      }
      if (!verb || !path) continue;
      let reqType = null;
      if (reqArg && /^\w+$/.test(reqArg)) {
        const paramM = params.match(new RegExp(`\\b${reqArg}\\s*:\\s*([^,=)]+)`));
        reqType = paramM ? paramM[1].trim() : null;
      }
      bindings.push({
        methodName,
        op: `${verb} ${path}`,
        reqType,
        sigRet,
        callRet: null,
      });
    }
  }
  return bindings;
}

function extractGoOperationBindings(rootDir) {
  const files = readdirSync(`${rootDir}sdk/go`)
    .filter(f => f.endsWith('.go') && !f.endsWith('_test.go') && !f.startsWith('types_') && !f.startsWith('openapi_'))
    .sort();
  const bindings = [];
  for (const file of files) {
    const src = stripCStyleComments(readFileSync(`${rootDir}sdk/go/${file}`, 'utf8'));
    const bases = new Map();
    for (const h of src.matchAll(/func \(\w+ \*\w+Service\) (\w+)\([^)]*\) string \{\s*return ([^\n]+)\n/g)) {
      const base = normalizeOpPath(
        h[2]
          .split('+')
          .map(t => t.trim())
          .map(t => /^"([^"]*)"$/.exec(t)?.[1] ?? '*')
          .join(''),
      );
      if (base.startsWith('/api/')) bases.set(h[1], base);
    }
    const resolveExpr = (expr, locals) => {
      const joined = expr
        .split('+')
        .map(t => t.trim())
        .map(t => {
          const lit = /^"([^"]*)"$/.exec(t)?.[1];
          if (lit !== undefined) return lit;
          const helper = /^\w+\.(\w+)\(/.exec(t)?.[1];
          if (helper && bases.has(helper)) return bases.get(helper);
          if (locals.has(t)) return locals.get(t);
          return '*';
        })
        .join('');
      return joined.startsWith('/api/') ? normalizeOpPath(joined) : null;
    };
    const fnRe = /^func \(\w+ \*(\w+Service)\) ([A-Z]\w*)\(([^)]*)\)\s*(?:\(([^)]*)\)|(\w+))\s*\{([\s\S]*?)^\}/gm;
    for (const m of src.matchAll(fnRe)) {
      const [, , methodName, params, retTuple, retSingle, body] = m;
      const sigRet = (retTuple ? retTuple.split(',')[0].trim() : retSingle?.trim()) || '';
      const locals = new Map();
      for (const lm of body.matchAll(/^\s*(\w+)\s*:=\s*([^\n]+)$/gm)) {
        const resolved = resolveExpr(lm[2], locals);
        if (resolved) locals.set(lm[1], resolved);
      }
      let verb = null;
      let path = null;
      let reqArg = null;
      let callRet = null;
      let unwrappedField = false;
      const statusSendM =
        file === 'status.go' ? body.match(/s\.send\(\s*ctx\s*,\s*\w+\s*,\s*"(\/[\w-]+)"\s*,\s*(\w+)\s*\)/) : null;
      const msgSendM =
        file === 'messages.go' ? body.match(/s\.send\(\s*ctx\s*,\s*\w+\s*,\s*"([\w-]+)"\s*,\s*(\w+)\s*\)/) : null;
      const chatPostM =
        file === 'chats.go' ? body.match(/s\.post\(\s*ctx\s*,\s*\w+\s*,\s*"(\/[\w-]+)"\s*,\s*(\w+)\s*\)/) : null;
      const partM = body.match(
        /s\.participants\(\s*ctx\s*,\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*\w+\s*,\s*\w+\s*,\s*"([^"]+)"\s*,\s*(\w+)\s*\)/,
      );
      const memM = body.match(
        /s\.membershipRequestAction\(\s*ctx\s*,\s*\w+\s*,\s*\w+\s*,\s*"([\w-]+)"\s*,\s*(\w+)\s*\)/,
      );
      const doM = body.match(
        /\.do\(\s*ctx\s*,\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\)/,
      );
      if (statusSendM) {
        verb = 'POST';
        path = normalizeOpPath(`${bases.get('base')}${statusSendM[1]}`);
        reqArg = statusSendM[2];
        callRet = 'StatusResult';
      } else if (msgSendM) {
        verb = 'POST';
        path = `/api/sessions/*/messages/${msgSendM[1]}`;
        reqArg = msgSendM[2];
        callRet = 'MessageResponse';
      } else if (chatPostM) {
        verb = 'POST';
        path = normalizeOpPath(`${bases.get('base')}${chatPostM[1]}`);
        reqArg = chatPostM[2];
        callRet = 'SuccessResult';
      } else if (partM) {
        verb = partM[1];
        path = normalizeOpPath(`${bases.get('base')}/*${partM[2]}`);
        reqArg = null;
        callRet = 'ParticipantsResult';
      } else if (memM) {
        verb = 'POST';
        path = `/api/sessions/*/groups/*/membership-requests/${memM[1]}`;
        reqArg = null;
        callRet = 'ParticipantsResult';
      } else if (doM) {
        verb = doM[1];
        path = resolveExpr(doM[2].trim(), locals);
        reqArg = doM[4].trim() === 'nil' ? null : doM[4].trim();
        const outArg = doM[5].trim();
        if (outArg.startsWith('&')) {
          const varName = outArg.slice(1);
          callRet = body.match(new RegExp(`\\bvar\\s+${varName}\\s+(\\S+)`))?.[1] ?? null;
          unwrappedField = new RegExp(`return\\s+${varName}\\.[A-Z]\\w*`).test(body);
        }
      }
      if (!verb || !path) continue;
      let reqType = null;
      if (reqArg && /^\w+$/.test(reqArg)) {
        const paramType = params.match(new RegExp(`\\b${reqArg}\\s+(\\*?[A-Za-z0-9_\\[\\]]+)`))?.[1] ?? null;
        const litType = body.match(new RegExp(`\\b${reqArg}\\s*:=\\s*&?([A-Z]\\w*)\\{`))?.[1] ?? null;
        reqType = litType ?? (paramType && /^[*\[]*[A-Z]/.test(paramType) ? paramType : null);
      } else if (reqArg) {
        const inlineLit = /^&?([A-Z]\w*)\{/.exec(reqArg)?.[1] ?? null;
        reqType = inlineLit;
      }
      bindings.push({
        methodName,
        op: `${verb} ${path}`,
        reqType,
        sigRet: unwrappedField && callRet ? callRet : sigRet,
        callRet,
      });
    }
  }
  return bindings;
}

function extractJavaOperationBindings(rootDir) {
  const resDir = `${rootDir}sdk/java/src/main/java/com/rmyndharis/openwa/resources`;
  const files = [
    `${rootDir}sdk/java/src/main/java/com/rmyndharis/openwa/OpenWAClient.java`,
    ...readdirSync(resDir)
      .filter(f => f.endsWith('.java'))
      .sort()
      .map(f => `${resDir}/${f}`),
  ];
  const resolveJavaPathExpr = (expr, locals) => {
    const trimmed = expr.trim();
    if (/^[A-Za-z_]\w*$/.test(trimmed) && locals.has(trimmed)) {
      return locals.get(trimmed);
    }
    let built = '';
    let last = 0;
    for (const lm of expr.matchAll(/"(\/[^"\n]*)"/g)) {
      const between = expr.slice(last, lm.index);
      if (!built && /^[A-Za-z_]\w*\s*\+$/.test(between.trim())) {
        const ident = between.trim().replace(/\s*\+$/, '');
        if (locals.has(ident)) built = locals.get(ident);
      } else if (built && /\S/.test(between.replace(/["+\s]+/g, ''))) {
        built += '*';
      }
      built += lm[1];
      last = lm.index + lm[0].length;
    }
    if (built && expr.slice(last).replace(/["+\s,;)\n]+/g, '')) built += '*';
    return built.startsWith('/api/') ? normalizeOpPath(built) : null;
  };
  const bindings = [];
  for (const file of files) {
    const src = stripCStyleComments(readFileSync(file, 'utf8'));
    const methodRe =
      /^ {4}public (?!final class|class)([A-Za-z0-9_<>, ?\[\]]+)\s+([a-z]\w*)\s*\(([^)]*)\)\s*\{([\s\S]*?)\n {4}\}/gm;
    for (const m of src.matchAll(methodRe)) {
      const [, sigRet, methodName, params, body] = m;
      if (['request', 'requestList', 'requestVoid', 'requestBytes', 'close'].includes(methodName)) continue;
      const locals = new Map();
      for (const lm of body.matchAll(/\b(?:final\s+)?String\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/g)) {
        const resolved = resolveJavaPathExpr(lm[2], locals);
        if (resolved) locals.set(lm[1], resolved);
      }
      let verb = null;
      let path = null;
      let reqArg = null;
      let callRet = null;
      const mediaM = body.match(/\bsendMedia\(\s*\w+\s*,\s*"([\w-]+)"\s*,\s*(\w+)/);
      const reqM = body.match(
        /\b(?:client\.)?(request|requestList|requestVoid)\(\s*HttpMethod\.(GET|POST|PUT|PATCH|DELETE)\s*,\s*([\s\S]*?)\);/,
      );
      if (mediaM) {
        verb = 'POST';
        path = `/api/sessions/*/messages/${mediaM[1]}`;
        reqArg = mediaM[2];
        callRet = 'MessageResponse';
      } else if (reqM) {
        const fnKind = reqM[1];
        verb = reqM[2];
        const args = splitTopLevelCommas(reqM[3]);
        path = resolveJavaPathExpr(args[0] ?? '', locals);
        reqArg = args[2] === 'null' ? null : (args[2] ?? null);
        if (fnKind === 'requestVoid') {
          callRet = 'void';
        } else {
          const clsM = /^([A-Za-z_]\w*)\.class$/.exec(args[3] ?? '');
          callRet = clsM ? (fnKind === 'requestList' ? `List<${clsM[1]}>` : clsM[1]) : null;
        }
      }
      if (!verb || !path) continue;
      let reqType = null;
      if (reqArg && /^\w+$/.test(reqArg)) {
        const paramM = params.match(new RegExp(`([A-Za-z0-9_<>]+)\\s+${reqArg}\\b`));
        const raw = paramM ? paramM[1].trim() : null;
        if (raw && !['String', 'Object', 'boolean', 'int', 'long'].includes(raw)) reqType = raw;
      } else if (reqArg) {
        const ctorM = /^new\s+([A-Z]\w*)\(/.exec(reqArg);
        if (ctorM) reqType = ctorM[1];
      }
      bindings.push({
        methodName,
        op: `${verb} ${path}`,
        reqType,
        sigRet: sigRet.trim(),
        callRet,
      });
    }
  }
  return bindings;
}

function unwrapClientType(raw, lang) {
  if (!raw) return null;
  let s = raw.trim();
  if (lang === 'javascript') {
    s = s.replace(/\s*\|\s*(?:null|undefined)\b/g, '').trim();
    if (s.endsWith('[]')) return { array: true, name: s.slice(0, -2).trim() };
    const arrM = /^Array<(.+)>$/.exec(s);
    if (arrM) return { array: true, name: arrM[1].trim() };
    return { array: false, name: s };
  }
  if (lang === 'python') {
    s = s
      .replace(/\s*\|\s*None\b/g, '')
      .replace(/^Optional\[(.+)\]$/, '$1')
      .trim();
    const arrM = /^(?:List|list)\[(.+)\]$/.exec(s);
    if (arrM) return { array: true, name: arrM[1].trim() };
    return { array: false, name: s };
  }
  if (lang === 'go') {
    if (s.startsWith('[]')) return { array: true, name: s.slice(2).replace(/^\*/, '') };
    return { array: false, name: s.replace(/^\*/, '') };
  }
  if (lang === 'java') {
    const arrM = /^List<(.+)>$/.exec(s);
    if (arrM) return { array: true, name: arrM[1].trim() };
    return { array: false, name: s };
  }
  return { array: false, name: s };
}

function checkUnmappedContractType(raw, contractSpec, lang) {
  const parsed = unwrapClientType(raw, lang);
  const contractArray = contractSpec.startsWith('array<') && contractSpec.endsWith('>');
  const contractName = contractArray ? contractSpec.slice(6, -1) : contractSpec;
  const reason = UNMAPPED_SCHEMAS[contractName];
  if (reason === ACK_SHAPE) {
    return !parsed.array && parsed.name === 'SuccessResult'
      ? null
      : `expected SuccessResult for ${contractName}, got ${raw}`;
  }
  if (reason === INVITE_CODE_SHAPE) {
    return !parsed.array && parsed.name === 'InviteCodeResponse'
      ? null
      : `expected InviteCodeResponse for ${contractName}, got ${raw}`;
  }
  if (contractName === 'SessionGroupSummaryDto') {
    return parsed.array && parsed.name === 'GroupSummary'
      ? null
      : `expected array<GroupSummary> for ${contractSpec}, got ${raw}`;
  }
  if (contractName === 'StatusDeletedResponseDto') {
    const emptyNames = new Set(['void', 'None', 'error']);
    return !parsed.array && emptyNames.has(parsed.name)
      ? null
      : `expected void/None/error for ${contractName}, got ${raw}`;
  }
  if (contractName === 'LivenessResponseDto') {
    if (lang === 'java') {
      return !parsed.array && parsed.name === 'HealthResponse'
        ? null
        : `expected HealthResponse for ${contractName}, got ${raw}`;
    }
    const ok = parsed.name === '{ status: string }' || /^dict\[/.test(parsed.name) || /^map\[/.test(parsed.name);
    return ok ? null : `expected inline liveness map for ${contractName}, got ${raw}`;
  }
  return null;
}

function checkInlineContainerType(raw, contractSpec, lang) {
  if (contractSpec === 'GroupPictureResponseDto') {
    if (lang === 'javascript' && raw === '{ url: string | null }') return true;
    if (lang === 'python' && raw === 'dict[str, Any]') return true;
  }
  if (contractSpec === 'StatusListResponseDto') {
    if (lang === 'javascript' && raw === '{ statuses: StatusRecord[] }') return true;
    if (lang === 'python' && raw === 'dict[str, List[StatusRecord]]') return true;
  }
  return false;
}

function checkBoundType(raw, contractSpec, mapping, lang, direction) {
  if (!raw || !contractSpec) return null;
  const parsed = unwrapClientType(raw, lang);
  const contractArray = contractSpec.startsWith('array<') && contractSpec.endsWith('>');
  const contractName = contractArray ? contractSpec.slice(6, -1) : contractSpec;
  if (direction === 'response' && contractName in UNMAPPED_SCHEMAS) {
    return checkUnmappedContractType(raw, contractSpec, lang);
  }
  if (direction === 'response' && checkInlineContainerType(raw, contractSpec, lang)) {
    return null;
  }
  const extraTargets = lang === 'javascript' && direction === 'request' ? JS_REQUEST_ALIAS_TARGETS[parsed.name] : null;
  const target = mapping[parsed.name] ?? extraTargets;
  if (!target) {
    return `${direction} type ${raw} is not mapped to contract ${contractSpec}`;
  }
  const targets = [target].flat();
  if (parsed.array !== contractArray) {
    return `${direction} type ${raw} (${targets.join('|')}) array-ness disagrees with contract ${contractSpec}`;
  }
  if (!targets.includes(contractName)) {
    return `${direction} type ${raw} maps to ${targets.join('|')}, but contract expects ${contractName}`;
  }
  return null;
}

/**
 * Verify that each typed SDK method binds its HTTP `(VERB, path)` call to the request and response
 * schemas declared for that exact operation in `openapi.json`.
 */
export function operationBindingProblems(openapi, rootDir, unexposed, clientMappings) {
  const ops = openApiOperationBindings(openapi, unexposed);
  const problems = [];
  const extractors = [
    {
      lang: 'javascript',
      label: 'sdk/javascript',
      extract: extractJsOperationBindings,
      mapping: clientMappings.javascript,
    },
    { lang: 'python', label: 'sdk/python', extract: extractPythonOperationBindings, mapping: clientMappings.python },
    { lang: 'go', label: 'sdk/go', extract: extractGoOperationBindings, mapping: clientMappings.go },
    { lang: 'java', label: 'sdk/java', extract: extractJavaOperationBindings, mapping: clientMappings.java },
  ];
  let totalChecked = 0;

  for (const { lang, label, extract, mapping } of extractors) {
    const bindings = extract(rootDir);
    const seenOps = new Set();
    for (const b of bindings) {
      const spec = ops.get(b.op);
      if (!spec) continue;
      seenOps.add(b.op);
      totalChecked++;
      if (b.callRet && b.sigRet) {
        const sigUnwrapped = unwrapClientType(b.sigRet, lang);
        const callUnwrapped = unwrapClientType(b.callRet, lang);
        if (sigUnwrapped.array !== callUnwrapped.array || sigUnwrapped.name !== callUnwrapped.name) {
          problems.push(
            `${label} ${b.methodName} (${b.op}): signature returns ${b.sigRet} but call decodes ${b.callRet}`,
          );
        }
      }
      if (spec.res) {
        const resRaw = b.callRet ?? b.sigRet;
        const resErr = checkBoundType(resRaw, spec.res, mapping, lang, 'response');
        if (resErr) problems.push(`${label} ${b.methodName} (${b.op}): ${resErr}`);
      }
      if (spec.req && b.reqType) {
        const reqErr = checkBoundType(b.reqType, spec.req, mapping, lang, 'request');
        if (reqErr) problems.push(`${label} ${b.methodName} (${b.op}): ${reqErr}`);
      }
    }
    if (seenOps.size < 147) {
      problems.push(`${label}: bound only ${seenOps.size} exposed operations (expected >= 147; extractor drifted)`);
    }
  }
  return { totalChecked, problems };
}

// ── CLI driver ──

// Resolved-path comparison, not a basename match: splitting on `/` finds no separator in a Windows
// path so the whole native path became the "basename" and never matched, and a bare `endsWith` on a
// basename would also fire for any other script sharing this file's name. argv[1] is realpathed
// because Node realpaths the main module's URL, so an unresolved path through a symlink never matched.
const isDirectRun = Boolean(process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url));
if (isDirectRun) {
  const openapi = JSON.parse(readFileSync(`${REPO_ROOT}openapi.json`, 'utf8'));
  const schemas = openapi.components.schemas;

  /**
   * Five HTTP clients, one gate. The two TypeScript trees parse with parseHandTypes; Python, Go
   * and Java each get the parser for their declaration style. PHP is deliberately absent: its
   * client returns untyped array<string,mixed> throughout — there is no types layer to conform
   * (the same reason check-sdk-events exempts it).
   *
   * Java sets compareOptionality=false: record components cannot express requiredness (every
   * reference is nullable), so those pairs verify field presence and type tokens only.
   */
  const goSources = () =>
    readdirSync(`${REPO_ROOT}sdk/go`)
      .filter(f => f.endsWith('.go') && !f.endsWith('_test.go'))
      .map(f => readFileSync(`${REPO_ROOT}sdk/go/${f}`, 'utf8'));
  const javaSources = () =>
    readdirSync(`${REPO_ROOT}sdk/java/src/main/java/com/rmyndharis/openwa/model`)
      .filter(f => f.endsWith('.java'))
      .map(f => readFileSync(`${REPO_ROOT}sdk/java/src/main/java/com/rmyndharis/openwa/model/${f}`, 'utf8'));

  const CLIENTS = [
    ...Object.entries(MAPPINGS).map(([file, mapping]) => ({
      label: file,
      load: () => parseHandTypes(readFileSync(`${REPO_ROOT}${file}`, 'utf8')),
      mapping,
      excluded: EXCLUDED[file] ?? {},
      namesOnly: NAMES_ONLY[file] ?? [],
      floor: MINIMUM_MAPPED[file],
      compareOptionality: true,
      sdk: file.startsWith('sdk/'),
    })),
    {
      label: 'sdk/python/openwa/types.py',
      load: () => parsePythonTypes(readFileSync(`${REPO_ROOT}sdk/python/openwa/types.py`, 'utf8')),
      mapping: PYTHON_MAPPING,
      excluded: EXCLUDED['sdk/python/openwa/types.py'] ?? {},
      namesOnly: NAMES_ONLY['sdk/python/openwa/types.py'] ?? [],
      floor: MINIMUM_MAPPED['sdk/python/openwa/types.py'],
      compareOptionality: true,
      sdk: true,
    },
    {
      label: 'sdk/go (types_*.go)',
      load: () => parseGoTypes(goSources()),
      mapping: GO_MAPPING,
      excluded: EXCLUDED['sdk/go'] ?? {},
      namesOnly: NAMES_ONLY['sdk/go'] ?? [],
      floor: MINIMUM_MAPPED['sdk/go'],
      floatFields: FLOAT_FOR_INTEGER['sdk/go'],
      stringFields: STRING_FOR_ENUM['sdk/go'],
      compareOptionality: true,
      sdk: true,
    },
    {
      label: 'sdk/java (model/*.java)',
      load: () => parseJavaTypes(javaSources()),
      mapping: JAVA_MAPPING,
      excluded: EXCLUDED['sdk/java'] ?? {},
      namesOnly: NAMES_ONLY['sdk/java'] ?? [],
      floor: MINIMUM_MAPPED['sdk/java'],
      floatFields: FLOAT_FOR_INTEGER['sdk/java'],
      stringFields: STRING_FOR_ENUM['sdk/java'],
      compareOptionality: false,
      sdk: true,
    },
  ];

  let failures = 0;
  let compared = 0;

  for (const client of CLIENTS) {
    const handTypes = client.load();
    let fileCompared = 0;
    const fileResults = [];

    for (const name of client.namesOnly.filter(n => !client.excluded[n])) {
      fileResults.push(
        `  ${name} is in NAMES_ONLY but not in EXCLUDED: remove it, or the pair is compared by name only`,
      );
      failures++;
    }

    for (const [handName, target] of Object.entries(client.mapping)) {
      const namesOnly = Boolean(client.excluded[handName]) && client.namesOnly.includes(handName);
      if (client.excluded[handName] && !namesOnly) continue;
      const hand = handTypes[handName];
      if (!hand) {
        fileResults.push(`  MISSING hand type ${handName} (declared in mapping but not found in ${client.label})`);
        failures++;
        continue;
      }
      // A list maps one hand type to several schemas: a body type that is also the response has to
      // conform to each of them.
      for (const schemaName of [target].flat()) {
        const schema = schemas[schemaName];
        if (!schema) {
          fileResults.push(`  MISSING schema ${schemaName} (declared in mapping but not in openapi.json)`);
          failures++;
          continue;
        }
        fileCompared++;
        compared++;
        const diffs = comparePair(
          handName,
          hand,
          schemaName,
          schema,
          schemas,
          client.compareOptionality,
          namesOnly,
          client.floatFields?.[handName],
          Object.keys(client.stringFields?.[handName] ?? {}),
        );
        if (diffs.length) {
          fileResults.push(`  ${handName} ↔ ${schemaName}:`, ...diffs.map(d => `    ${d}`));
          failures++;
        }
      }
    }

    if (Object.keys(client.mapping).length < client.floor) {
      fileResults.push(
        `  only ${Object.keys(client.mapping).length} mapped pairs for ${client.label} (floor ${client.floor}) — entries were dropped`,
      );
      failures++;
    } else if (Object.keys(client.mapping).length > client.floor) {
      const mapped = Object.keys(client.mapping).length;
      fileResults.push(
        `  ${mapped} mapped pairs for ${client.label}, above its floor of ${client.floor}: raise the floor`,
      );
      failures++;
    }
    if (fileCompared < 8) {
      fileResults.push(`  only ${fileCompared} pairs compared for ${client.label} — vacuous-pass guard`);
      failures++;
    }
    console.log(`${client.label}: ${fileCompared} pairs compared, ${fileResults.length ? 'FAILURES' : 'all conform'}`);
    for (const line of fileResults) console.log(line);
    const excludedCount = Object.keys(client.excluded).length;
    if (excludedCount) {
      const byName = client.namesOnly.length ? `, ${client.namesOnly.length} of them still compared by field name` : '';
      console.log(`  (${excludedCount} excluded pair(s) with recorded reasons, see EXCLUDED in this script${byName})`);
    }
  }

  const unexposed = unexposedResources(readFileSync(`${REPO_ROOT}sdk/README.md`, 'utf8'), openapi);
  const exposed = exposedSchemas(openapi, unexposed);
  const comparedSchemas = new Set(
    CLIENTS.filter(c => c.sdk)
      .flatMap(c => Object.entries(c.mapping).filter(([handName]) => !c.excluded[handName]))
      .flatMap(([, target]) => [target].flat()),
  );
  const uncovered = schemaCoverageProblems(exposed, comparedSchemas, UNMAPPED_SCHEMAS);
  console.log(
    `schema coverage: ${exposed.size} schemas sent or returned, ${Object.keys(UNMAPPED_SCHEMAS).length} recorded unmapped in UNMAPPED_SCHEMAS, ${uncovered.length ? 'FAILURES' : 'all covered'}`,
  );
  for (const line of uncovered) console.log(`  ${line}`);
  failures += uncovered.length;

  const inline = inlineBodies(openapi, unexposed);
  const inlineProblems = [
    ...inline
      .filter(operation => !(operation in INLINE_BODIES))
      .map(
        operation =>
          `${operation} declares an inline object no client can map: name its DTO in the controller, or record it in INLINE_BODIES with a reason`,
      ),
    ...Object.keys(INLINE_BODIES)
      .filter(operation => !inline.includes(operation))
      .map(operation => `INLINE_BODIES lists ${operation}, which no longer declares an inline object: remove it`),
  ];
  console.log(
    `inline bodies: ${inline.length} declared, ${Object.keys(INLINE_BODIES).length} recorded in INLINE_BODIES, ${inlineProblems.length ? 'FAILURES' : 'all recorded'}`,
  );
  for (const line of inlineProblems) console.log(`  ${line}`);
  failures += inlineProblems.length;

  const { totalChecked: opBindingsChecked, problems: opBindingProblems } = operationBindingProblems(
    openapi,
    REPO_ROOT,
    unexposed,
    {
      javascript: MAPPINGS['sdk/javascript/src/types.ts'],
      python: PYTHON_MAPPING,
      go: GO_MAPPING,
      java: JAVA_MAPPING,
    },
  );
  console.log(
    `operation bindings: ${opBindingsChecked} method bindings checked across 4 typed SDKs, ${opBindingProblems.length ? 'FAILURES' : 'all conform'}`,
  );
  for (const line of opBindingProblems) console.log(`  ${line}`);
  failures += opBindingProblems.length;

  console.log(
    failures
      ? `\ncheck-contract-shapes: ${failures} failure(s) — the contract side wins; tighten the hand type or fix the backend DTO and regenerate.`
      : `\ncheck-contract-shapes: ${compared} pairs conform.`,
  );
  process.exit(failures ? 1 : 0);
}
