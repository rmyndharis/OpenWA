import type { IncomingMessage, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import type { ConfigLayerManifest } from './plugin-activation';
// Type-only, on purpose: they keep the port signatures aligned with the real services without
// creating any runtime module edge from core back into a feature module.
import type { MessageResponseDto } from '../../modules/message/dto';
import type { HandoverState } from '../../modules/integration/entities/conversation-mapping.entity';

/**
 * The narrow slices of host feature services that plugin capability code invokes — one port per
 * service, each holding ONLY the members `PluginCapabilityContext` and `PluginSandboxBridge` actually
 * call, plus one for the automation reply path. Deliberately not whole-service mirrors: a reviewer
 * reads here what the plugin runtime can reach, nothing more.
 *
 * The module that owns each service binds it to the port's token with a `useExisting` alias (an
 * alias, not a factory returning the instance: Nest runs lifecycle hooks once per non-alias
 * provider, so a factory doubled the service's hooks). Core resolves the TOKEN at call time via
 * `ModuleRef.get(..., { strict: false })` — never the service class — so the deferral that breaks
 * the plugin provider cycle stays, while core/plugins itself imports no feature-module value and
 * the old lazy `require(...)` of feature-module paths is gone entirely.
 */
export interface PluginMessagePort {
  sendText(
    sessionId: string,
    dto: { chatId: string; text: string; linkPreview?: boolean },
  ): Promise<MessageResponseDto>;
  reply(sessionId: string, dto: { chatId: string; quotedMessageId: string; text: string }): Promise<MessageResponseDto>;
  sendImage(sessionId: string, dto: { chatId: string; url?: string; caption?: string }): Promise<MessageResponseDto>;
  sendVideo(sessionId: string, dto: { chatId: string; url?: string; caption?: string }): Promise<MessageResponseDto>;
  sendDocument(sessionId: string, dto: { chatId: string; url?: string; caption?: string }): Promise<MessageResponseDto>;
  sendAudio(
    sessionId: string,
    dto: { chatId: string; url?: string; caption?: string; ptt?: boolean },
  ): Promise<MessageResponseDto>;
  sendLocation(
    sessionId: string,
    dto: { chatId: string; latitude: number; longitude: number; description?: string },
  ): Promise<MessageResponseDto>;
  /** Report the deleted messages of an engine history page under the ids their stored rows have, in place. */
  nameDeletedByStoredId(sessionId: string, chatId: string, page: IncomingMessage[]): Promise<void>;
}

/** Live-engine resolution + the deleted-session probe the capability gates rely on. */
export interface PluginSessionPort {
  getEngine(sessionId: string): IWhatsAppEngine | undefined;
  /** Rejects with NotFoundException when the session row no longer exists. */
  findOne(sessionId: string): Promise<unknown>;
}

/** Forward key of a conversation mapping — (session, chat, plugin, provisioned instance). */
export interface PluginMappingKey {
  sessionId: string;
  chatId: string;
  pluginId: string;
  instanceId: string;
}

/** The mapping columns plugin capability code reads. */
export interface PluginConversationMappingRow {
  id: string;
  sessionId: string;
  chatId: string;
  pluginId: string;
  instanceId: string;
  providerConversationId: string;
  handoverState: HandoverState;
}

/** Conversation-mapping verbs: the conversation/handover/mappings capabilities and the hook handover gate. */
export interface PluginConversationMappingPort {
  get(key: PluginMappingKey): Promise<PluginConversationMappingRow | null>;
  getByProvider(
    pluginId: string,
    instanceId: string,
    providerConversationId: string,
  ): Promise<PluginConversationMappingRow | null>;
  /** Effective handover held by this instance across all known ID aliases (lid and phone) of the row's chat. */
  effectiveHandover(
    row: Pick<PluginConversationMappingRow, 'sessionId' | 'chatId' | 'pluginId' | 'instanceId' | 'handoverState'>,
  ): Promise<HandoverState>;
  upsert(key: PluginMappingKey, providerConversationId: string): Promise<void>;
  delete(id: string): Promise<void>;
  setHandover(id: string, state: HandoverState): Promise<void>;
  rebindSession(id: string, sessionId: string): Promise<void>;
  /** The newest takeover of the chat (human or closed) held by a plugin `has` names, across its ID aliases. */
  findHandoverForChat(
    sessionId: string,
    chatId: string,
    has?: (pluginId: string) => boolean,
  ): Promise<{ pluginId: string; handoverState: HandoverState } | null>;
  /** Delete every row of an uninstalled plugin, which hands each chat it took over back to the bot. */
  deleteForPlugin(pluginId: string): Promise<void>;
}

/** A provisioned instance of an adapter plugin, as the instance-allowlist and ingress dispatch read it. */
export interface PluginInstanceRecord {
  enabled: boolean;
  config?: Record<string, unknown> | null;
  sessionScope?: string | null;
}

/** Instance lookup verbs: the net-allowlist widening, ingress per-instance config resolution, and redirect cleanup. */
export interface PluginInstancePort {
  list(pluginId: string): Promise<PluginInstanceRecord[]>;
  resolve(pluginId: string, instanceId: string): Promise<PluginInstanceRecord | null>;
  /**
   * Strip secrets from persisted instances of `pluginId` whose config leaves any host key
   * redirected between `previousBase` and `nextBase` unset (inheriting the redirected base host).
   * Pass `retryOnFailure: false` when called pre-commit so a failed write aborts the redirect
   * cleanly without queuing a retry against an uncommitted redirect.
   */
  sanitizeForBaseRedirect?(
    pluginId: string,
    previousBase: Record<string, unknown>,
    nextBase: Record<string, unknown>,
    manifest: ConfigLayerManifest,
    options?: { retryOnFailure?: boolean },
  ): Promise<void>;
  /** Hand back the plugin's takeovers on the sessions an activation change (`before` to `after`) left unserved. */
  releaseLeftTakeovers?(pluginId: string, before?: string[], after?: string[]): Promise<void>;
}

/**
 * Search-registry mutations a sandboxed plugin's registration reaches. `register` takes the provider
 * shape the registration util constructs; the registry port is intentionally wider than nothing but
 * narrower than the whole registry (`active`/`list` belong to the search feature's own callers).
 */
export interface PluginSearchRegistryPort {
  register(provider: { id: string }): void;
  unregister(id: string): void;
  setActive(id: string): void;
}

/** Message send/history surface, bound to MessageService by MessageModule. */
export const PLUGIN_MESSAGE_PORT = Symbol('PLUGIN_MESSAGE_PORT');
/** Session engine resolution, bound to SessionService by SessionModule. */
export const PLUGIN_SESSION_PORT = Symbol('PLUGIN_SESSION_PORT');
/** Conversation mapping verbs, bound to ConversationMappingService by PluginsModule (its provider home). */
export const PLUGIN_CONVERSATION_MAPPING_PORT = Symbol('PLUGIN_CONVERSATION_MAPPING_PORT');
/** Provisioned-instance lookup, bound to PluginInstanceService by IntegrationModule. */
export const PLUGIN_INSTANCE_PORT = Symbol('PLUGIN_INSTANCE_PORT');
/** Search-registry mutations, bound to SearchProviderRegistry by SearchModule. */
export const PLUGIN_SEARCH_REGISTRY_PORT = Symbol('PLUGIN_SEARCH_REGISTRY_PORT');
