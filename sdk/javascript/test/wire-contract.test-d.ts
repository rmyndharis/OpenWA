/**
 * Type-level contract test for the engine-resource endpoints — `tsc` is the gate, which `npm test`
 * runs ahead of vitest (`.test-d.ts` sits outside vitest's `test/**\/*.test.ts` include, so there is
 * no suite to run here; the build tsconfigs exclude `test/`, so nothing else would check it).
 *
 * The status, label and channel record types below describe what those routes answer. Their
 * response schemas (`LabelDto`, `ChannelDto`, `ChannelMessageDto`, `StatusDto` and
 * `StatusListResponseDto`) are published in `openapi.json`, and `check:contract-shapes` compares the
 * SDK records with them field by field. This file adds a second check: the top-level keys of these
 * records must match the engine-neutral shapes from
 * `src/engine/interfaces/whatsapp-engine.interface.ts` as they arrive over JSON. The resource tests
 * mock the transport and assert URLs only (#754), so they check neither.
 *
 * The `Wire*` types are the server interfaces as they arrive over JSON — `Date` fields serialize to
 * ISO strings, everything else is verbatim. Keep them in sync with the engine interface by hand;
 * `sdk-ci.yml` re-runs this job when that file changes.
 * @packageDocumentation
 */

import type {
  CatalogInfo,
  ChannelMessageRecord,
  ChannelRecord,
  ChatHistoryMessage,
  HealthReadyResponse,
  LabelRecord,
  StatusRecord,
} from '../src/types.js';

/** `Label` — `hexColor` is the only colour field the wire shape carries. */
interface WireLabel {
  id: string;
  name: string;
  hexColor: string;
}

/**
 * `Status` — `timestamp`/`expiresAt` are `Date` on the server and ISO strings once serialized.
 * Reads come from the status store: `mediaUrl` is set only when the status media was stored (it
 * points at `/api/sessions/:id/status/:statusId/media`), and `backgroundColor`/`font` only when the
 * stored row carries them, so all three are optional.
 */
interface WireStatus {
  id: string;
  contact: { id: string; name?: string; pushName?: string };
  type: 'text' | 'image' | 'video' | 'voice';
  caption?: string;
  mediaUrl?: string;
  backgroundColor?: string;
  font?: number;
  timestamp: string;
  expiresAt: string;
}

/** `Channel` — `createdAt` comes from the Baileys `toChannel()` path; wwjs omits it. No engine fills `picture`. */
interface WireChannel {
  id: string;
  name: string;
  description?: string;
  inviteCode?: string;
  subscriberCount?: number;
  picture?: string;
  verified?: boolean;
  createdAt?: number;
}

/** `ChannelMessage` — the live engine payload, NOT the persisted `MessageRecord`. */
interface WireChannelMessage {
  id: string;
  body: string;
  timestamp: number;
  hasMedia: boolean;
  mediaUrl?: string;
}

/**
 * `IncomingMessage` — `messages.history()` hands back the engine array verbatim, so the wire shape is
 * that interface serialized. `backgroundColor`/`font` are set by the Baileys extended-text mapper but
 * are not reachable through this route (Baileys answers `getChatHistory` with `unsupported`); they are
 * declared for forward-compatibility.
 *
 * Scope, so nobody reads more into a green build than it carries: `Mirrors` compares TOP-LEVEL keys,
 * so drift inside `contact`, `call`, `media`, `quotedMessage` or `location` compiles clean. And like
 * every `Wire*` type here this one is a hand transcription, so a field added to the server's
 * `IncomingMessage` does not fail this build either — `sdk-ci.yml` re-runs the job when that file
 * changes, which prompts a human to update the transcription. What this pair does lock is the SDK
 * type against the transcription: neither side can lose or gain a top-level key unnoticed.
 */
interface WireChatHistoryMessage {
  id: string;
  from: string;
  to: string;
  chatId: string;
  body: string;
  type:
    | 'text'
    | 'image'
    | 'video'
    | 'audio'
    | 'voice'
    | 'document'
    | 'sticker'
    | 'location'
    | 'contact'
    | 'poll'
    | 'call'
    | 'revoked'
    | 'order'
    | 'product'
    | 'masked'
    | 'unknown';
  timestamp: number;
  fromMe: boolean;
  isGroup: boolean;
  kind: 'individual' | 'group' | 'channel' | 'status' | 'broadcast' | 'unknown';
  isStatusBroadcast?: boolean;
  ephemeralDuration?: number;
  isForwarded?: boolean;
  forwardingScore?: number;
  isAiGenerated?: boolean;
  hdCopyOf?: string;
  author?: string;
  mentionedIds?: string[];
  call?: { video: boolean; missed: boolean };
  isLidSender?: boolean;
  senderPhone?: string | null;
  contact?: {
    id?: string;
    number?: string;
    name?: string;
    pushName?: string;
    shortName?: string;
    type?: string;
    isMyContact?: boolean;
    isWAContact?: boolean;
    isBusiness?: boolean;
    isEnterprise?: boolean;
    verifiedName?: string;
    verifiedLevel?: number;
    isBlocked?: boolean;
    labels?: string[];
  };
  backgroundColor?: string;
  font?: number;
  media?: { mimetype: string; filename?: string; data?: string; omitted?: boolean; sizeBytes?: number };
  quotedMessage?: { id: string; body: string };
  poll?: { name: string; options: string[]; allowMultipleAnswers: boolean };
  location?: { latitude: number; longitude: number; description?: string; address?: string; url?: string };
  order?: { orderId: string; token?: string };
  product?: { productId: string; title?: string; description?: string; businessOwnerJid?: string };
}

/** `Catalog` — the control: this pair already agreed before #754 and must stay agreeing. */
interface WireCatalog {
  id: string;
  name: string;
  description?: string;
  productCount: number;
  url: string;
}

/**
 * `ReadinessResponseDto`: the 200 body of `GET /api/health/ready`. Each dependency is an object
 * carrying its own `status`, not a bare string.
 */
interface WireReadiness {
  status: string;
  details: { mainDatabase: { status: 'up' | 'down' }; dataDatabase: { status: 'up' | 'down' } };
}

/**
 * Resolves to `true` only when `Rec` is an honest view of `Wire`: it can hold every real response
 * (so no field access that the server answers is a compile error), and it declares no field the
 * server never sends (so no access silently evaluates to `undefined`). A mismatch resolves to a
 * message tuple, which fails to accept `true` at the assertion site.
 */
type Mirrors<Wire, Rec> = Wire extends Rec
  ? [Exclude<keyof Wire, keyof Rec>] extends [never]
    ? [Exclude<keyof Rec, keyof Wire>] extends [never]
      ? true
      : ['sdk declares fields the server never sends:', Exclude<keyof Rec, keyof Wire>]
    : ['sdk omits fields the server sends:', Exclude<keyof Wire, keyof Rec>]
  : ['sdk type cannot hold a real response:', Wire];

const label: Mirrors<WireLabel, LabelRecord> = true;
const status: Mirrors<WireStatus, StatusRecord> = true;
const channel: Mirrors<WireChannel, ChannelRecord> = true;
const channelMessage: Mirrors<WireChannelMessage, ChannelMessageRecord> = true;
const catalog: Mirrors<WireCatalog, CatalogInfo> = true;
const chatHistoryMessage: Mirrors<WireChatHistoryMessage, ChatHistoryMessage> = true;
const poll: Mirrors<NonNullable<WireChatHistoryMessage['poll']>, NonNullable<ChatHistoryMessage['poll']>> = true;
const readiness: Mirrors<WireReadiness, HealthReadyResponse> = true;

export const contract = [label, status, channel, channelMessage, catalog, chatHistoryMessage, poll, readiness];
