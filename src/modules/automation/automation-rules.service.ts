import { BadRequestException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { isPacingLimitedError } from '../../common/errors/send-pacing-limited';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { chatKind, parseWaId, toNeutralJid } from '../../engine/identity/wa-id';
import { evaluateFilters, prepareFilterLidResolver } from '../webhook/filters/filter-evaluator';
import {
  PLUGIN_CONVERSATION_MAPPING_PORT,
  PLUGIN_MESSAGE_PORT,
  type PluginConversationMappingPort,
  type PluginMessagePort,
} from '../../core/plugins/plugin-host-ports';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { AutomationRule } from './entities/automation-rule.entity';
import { reserveAutomationQuota, releaseAutomationQuota, type AutomationQuotaReservation } from './automation-quota';
import { Session } from '../session/entities/session.entity';
import {
  AUTOMATION_COOLDOWN_MAX_SECONDS,
  CreateAutomationRuleDto,
  UpdateAutomationRuleDto,
} from './dto/automation-rule.dto';

/**
 * The cooldown map is swept of entries older than the longest allowed cooldown once it reaches this
 * size, and after a sweep only once it doubles again, so a sweep that frees nothing is not repeated
 * on every reply.
 */
const COOLDOWN_SWEEP_THRESHOLD = 10_000;
/** Hard upper bound on entries retained in the in-memory cooldown map. */
const COOLDOWN_MAX_ENTRIES = 50_000;

/** TTL for the per-session cache of enabled automation rules. */
export const ENABLED_RULES_CACHE_TTL_MS = 5_000;

/** Hard upper bound on distinct session entries kept in the enabled-rules cache. */
export const MAX_ENABLED_RULES_CACHE_ENTRIES = 1_000;

/**
 * Messages older than this never get an automated answer. A reconnect replays the offline-queued
 * backlog through the same inbound path; answering it would burst-reply every stale message — and
 * it is the unbounded arm of an autoreply-vs-autoreply loop, where each side answers the other's
 * queued message only after its own cooldown has long expired.
 */
const MAX_MESSAGE_AGE_SECONDS = 300;

/**
 * Chat kinds a rule answers only when it names them. A reply into a channel is published to every
 * follower when the account is an admin there, and is refused everywhere else (a failed send that can
 * also count toward the send-pacing breaker); a status or broadcast list has no conversation to answer.
 */
const OPT_IN_CHAT_KINDS: ReadonlySet<string> = new Set(['channel', 'broadcast', 'status']);

/**
 * Single-message autoreply rules: evaluated on every inbound message, first matching rule replies
 * into the chat through the ordinary send path.
 *
 * The reply is sent via the plugin message port (bound to `MessageService.sendText` by
 * MessageModule), which the module graph cannot inject directly: `MessageModule` imports
 * `SessionModule`, and this module is imported BY `SessionModule` (the projector calls
 * `evaluateInbound`), so a constructor dependency here would close a module cycle.
 * `ModuleRef.get(..., { strict: false })` resolves the core-owned token lazily at first use
 * instead. In unit contexts without a ModuleRef the evaluator logs and skips.
 */
@Injectable()
export class AutomationRulesService {
  private readonly logger = createLogger('AutomationRulesService');

  /**
   * `${sessionId}:${ruleId}:${chatId}` -> when the rule last fired in that chat. The quiet period
   * is judged against the rule's CURRENT cooldownSeconds, so an edit takes effect on a window
   * already running; the sweep only drops an entry older than the longest cooldown a rule may have.
   * Per-process.
   */
  private readonly cooldowns = new Map<string, number>();
  private readonly cooldownMeta = new Map<string, { sessionId: string; ruleId: string }>();
  private readonly ruleCooldownSeconds = new Map<string, { sessionId: string; cooldownSeconds: number }>();
  private nextCooldownSweepAt = COOLDOWN_SWEEP_THRESHOLD;
  private writesAtCapSinceSweep = 0;
  private lastCapSweepAt = 0;

  /**
   * Per-session cache of enabled rules. The in-flight promise is cached rather than its resolved
   * array so a concurrent inbound burst on a cold entry shares a single DB query.
   */
  private readonly enabledRulesCache = new Map<
    string,
    { rules: Promise<AutomationRule[]>; loadedAt: number; expiresAt: number }
  >();

  /**
   * Active inbound evaluations per session. Marked invalidated when rules are mutated, a session
   * is forgotten, or the cache is cleared so a stale pre-mutation snapshot neither sends nor writes
   * back removed cooldowns after resuming from an await.
   */
  private readonly inFlightEvaluations = new Map<string, Set<{ invalidated: boolean }>>();

  private messagePort?: PluginMessagePort;

  constructor(
    @InjectRepository(AutomationRule, 'data')
    private readonly ruleRepository: Repository<AutomationRule>,
    @InjectRepository(Session, 'data')
    private readonly sessionRepository: Repository<Session>,
    @Optional()
    private readonly moduleRef?: ModuleRef,
    @Optional()
    private readonly lidMappingStore?: LidMappingStoreService,
    @Optional()
    private readonly configService?: ConfigService,
    @Optional()
    private readonly engines?: EngineRegistry,
    @Optional()
    @Inject(PLUGIN_CONVERSATION_MAPPING_PORT)
    private readonly conversationMappingPort?: PluginConversationMappingPort,
    @Optional()
    private readonly pluginLoader?: PluginLoaderService,
  ) {
    if (typeof this.engines?.onRetire === 'function') {
      this.engines.onRetire(id => {
        if (!this.engines?.has(id)) this.invalidateSession(id);
      });
    }
  }

  /** Drop the cached enabled rules for a session so the next inbound evaluation reads fresh rows. */
  invalidateSession(sessionId: string): void {
    this.enabledRulesCache.delete(sessionId);
    this.markInFlightInvalidated(sessionId);
  }

  /** Drop cached rules and all per-chat cooldown entries for a deleted or forgotten session. */
  forgetSession(sessionId: string): void {
    this.enabledRulesCache.delete(sessionId);
    this.markInFlightInvalidated(sessionId);
    const prefix = `${sessionId}:`;
    for (const key of this.cooldowns.keys()) {
      if (key.startsWith(prefix)) {
        this.cooldowns.delete(key);
        this.cooldownMeta.delete(key);
      }
    }
    for (const [ruleId, entry] of this.ruleCooldownSeconds) {
      if (entry.sessionId === sessionId) {
        this.ruleCooldownSeconds.delete(ruleId);
      }
    }
  }

  /** Clear all cached rule lists and cooldown state across every session. */
  clearCache(): void {
    this.enabledRulesCache.clear();
    this.cooldowns.clear();
    this.cooldownMeta.clear();
    this.ruleCooldownSeconds.clear();
    this.writesAtCapSinceSweep = 0;
    this.lastCapSweepAt = 0;
    this.nextCooldownSweepAt = COOLDOWN_SWEEP_THRESHOLD;
    for (const tokens of this.inFlightEvaluations.values()) {
      for (const token of tokens) token.invalidated = true;
    }
  }

  private markInFlightInvalidated(sessionId: string): void {
    const tokens = this.inFlightEvaluations.get(sessionId);
    if (!tokens) return;
    for (const token of tokens) token.invalidated = true;
  }

  async create(sessionId: string, dto: CreateAutomationRuleDto): Promise<AutomationRule> {
    // The automation_rules.sessionId FK turns a missing session into a driver error (500) at save
    // time; check first so the caller gets a truthful 404, as the webhook create route does.
    if (!(await this.sessionRepository.exists({ where: { id: sessionId } }))) {
      throw new NotFoundException(`Session with id '${sessionId}' not found`);
    }
    // Per-session cap, the same shape (and softness) the webhook fan-out cap has: every inbound
    // message is evaluated against every rule of its session, so an unbounded count turns each
    // message into unbounded work. A concurrent create can race the count — the cap bounds
    // amplification, it is not an invariant. Rules already above it are left alone.
    const maxPerSession = this.configService?.get<number>('automation.maxPerSession', 32) ?? 32;
    if (maxPerSession > 0) {
      const existing = await this.ruleRepository.count({ where: { sessionId } });
      if (existing >= maxPerSession) {
        throw new BadRequestException(
          `Automation rule limit reached for this session (${existing}/${maxPerSession}); delete one before adding another`,
        );
      }
    }
    const rule = this.ruleRepository.create({
      sessionId,
      name: dto.name,
      replyText: dto.replyText,
      conditions: dto.conditions ?? null,
      cooldownSeconds: dto.cooldownSeconds ?? 60,
      enabled: dto.enabled ?? true,
    });
    // No transaction of its own: on SQLite's single shared connection the rollback of a foreign key failure (the
    // session deleted since the check above) would discard what other callers wrote while it was open.
    try {
      return await this.ruleRepository.save(rule, { transaction: false });
    } finally {
      this.invalidateSession(sessionId);
    }
  }

  async findAll(sessionId: string): Promise<AutomationRule[]> {
    // id is the tiebreak: createdAt has 1-second precision on SQLite, so rules created together
    // would otherwise have an unstable order — and order here IS the evaluation order.
    return this.ruleRepository.find({ where: { sessionId }, order: { createdAt: 'ASC', id: 'ASC' } });
  }

  async findOne(sessionId: string, id: string): Promise<AutomationRule> {
    const rule = await this.ruleRepository.findOne({ where: { id, sessionId } });
    if (!rule) {
      throw new NotFoundException(`Automation rule ${id} not found`);
    }
    return rule;
  }

  async update(sessionId: string, id: string, dto: UpdateAutomationRuleDto): Promise<AutomationRule> {
    const rule = await this.findOne(sessionId, id);
    const patch: Partial<Pick<AutomationRule, 'name' | 'replyText' | 'conditions' | 'cooldownSeconds' | 'enabled'>> =
      {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.replyText !== undefined) patch.replyText = dto.replyText;
    if (dto.conditions !== undefined) patch.conditions = dto.conditions;
    if (dto.cooldownSeconds !== undefined) patch.cooldownSeconds = dto.cooldownSeconds;
    if (dto.enabled !== undefined) patch.enabled = dto.enabled;
    if (Object.keys(patch).length === 0) return rule;

    // A conditional UPDATE of the carried fields, not save() of the entity read above: save() would
    // write back stale values of every column this request did not touch (switching a rule off could
    // be undone by an overlapping edit) and re-insert a rule a concurrent DELETE removed.
    try {
      const result = await this.ruleRepository.update({ id, sessionId }, patch);
      if (!result.affected) throw new NotFoundException(`Automation rule ${id} not found`);
    } finally {
      this.invalidateSession(sessionId);
    }
    return this.findOne(sessionId, id);
  }

  async remove(sessionId: string, id: string): Promise<void> {
    const rule = await this.findOne(sessionId, id);
    try {
      await this.ruleRepository.remove(rule, { transaction: false });
    } finally {
      this.invalidateSession(sessionId);
    }
    this.ruleCooldownSeconds.delete(id);
    const prefix = `${sessionId}:${id}:`;
    for (const key of this.cooldowns.keys()) {
      if (key.startsWith(prefix)) {
        this.cooldowns.delete(key);
        this.cooldownMeta.delete(key);
      }
    }
  }

  /**
   * Evaluate one inbound message against the session's rules; first match replies.
   *
   * Called fire-and-forget from the projector's dispatch stage, which runs at most once per inbound
   * message (the UNIQUE(sessionId, waMessageId) insert oracle) — so a rule sees no engine re-fires.
   * Everything here must swallow its own failures: a broken rule, a dead DB or a refused send must
   * never surface into the receive path.
   *
   * `fromMe` is guarded HERE because the inbound path does not filter it — some engine deliveries
   * carry the account's own messages, and answering yourself is the shortest possible reply loop.
   */
  async evaluateInbound(sessionId: string, message: Record<string, unknown>): Promise<void> {
    if (message.fromMe === true) return;
    if (message.type === 'revoked') return;
    // The copy of a photo or video repeats its caption, and the photo was answered already.
    if (message.hdCopyOf) return;
    const chatId = typeof message.chatId === 'string' ? message.chatId : null;
    if (!chatId) return;
    // Freshness gate (see MAX_MESSAGE_AGE_SECONDS). A missing timestamp counts as fresh — losing
    // one legitimate reply to a mapper quirk is worse than answering a possibly old message once.
    const timestamp = typeof message.timestamp === 'number' ? message.timestamp : null;
    if (timestamp !== null && Date.now() / 1000 - timestamp > MAX_MESSAGE_AGE_SECONDS) return;

    const token = { invalidated: false };
    let active = this.inFlightEvaluations.get(sessionId);
    if (!active) this.inFlightEvaluations.set(sessionId, (active = new Set()));
    active.add(token);

    let rule: AutomationRule | undefined;
    let cooldownChatId = chatId;
    let reservation: AutomationQuotaReservation;
    let messagePort: PluginMessagePort | undefined;
    try {
      let rules: AutomationRule[];
      try {
        rules = await this.loadEnabledRules(sessionId);
      } catch (error) {
        this.logger.warn('Automation rule lookup failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (token.invalidated || rules.length === 0) return;

      const resolveLid = await prepareFilterLidResolver(
        rules.map(candidate => candidate.conditions),
        'message.received',
        message,
        this.lidMappingStore ? lids => this.lidMappingStore!.phonesForLidsPersisted(lids) : undefined,
      );
      if (token.invalidated) return;

      // Resolved the way the `kind` filter field resolves it, and also checked against `chatKind(chatId)`
      // so rewriting `message.kind` cannot bypass opt-in fencing on newsletter, broadcast, or status chats.
      const derivedKind = chatKind(chatId);
      const kind = typeof message.kind === 'string' && message.kind ? message.kind : derivedKind;
      const optInOnly = OPT_IN_CHAT_KINDS.has(kind) || OPT_IN_CHAT_KINDS.has(derivedKind);
      const requiredKinds = [
        ...(OPT_IN_CHAT_KINDS.has(derivedKind) ? [derivedKind] : []),
        ...(OPT_IN_CHAT_KINDS.has(kind) && kind !== derivedKind ? [kind] : []),
      ];

      // First match wins: one inbound message never produces more than one automated reply, and rule
      // order (creation order) is the tiebreak the operator can reason about. A rule without an
      // explicit `kind` `is` condition naming this chat kind skips the opt-in chat kinds; opting into
      // the kind explicitly is how a rule reaches them. A rule whose
      // stored conditions are malformed (a restore bypasses the DTO) is skipped on its own, so it cannot
      // silence every other rule of the session. A `conditions` that is not a plain object, or a
      // non-array `conditions.conditions`, is refused explicitly: evaluateFilters reads either as "no
      // filter", which would answer every inbound message.
      rule = rules.find(candidate => {
        try {
          const conditions: unknown = candidate.conditions;
          if (
            conditions != null &&
            (typeof conditions !== 'object' ||
              Array.isArray(conditions) ||
              !Array.isArray(candidate.conditions?.conditions))
          ) {
            throw new TypeError('conditions must be an object with a conditions array');
          }
          return (
            (!optInOnly ||
              requiredKinds.every(required =>
                candidate.conditions?.conditions?.some(
                  c =>
                    c.field === 'kind' && c.operator === 'is' && Array.isArray(c.value) && c.value.includes(required),
                ),
              )) &&
            evaluateFilters(candidate.conditions, 'message.received', message, resolveLid)
          );
        } catch (error) {
          this.logger.warn('Skipping automation rule with malformed conditions', {
            sessionId,
            ruleId: candidate.id,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        }
      });
      if (!rule) return;
      if (rule.cooldownSeconds) cooldownChatId = await this.canonicalCooldownChatId(chatId, resolveLid);
      if (token.invalidated) return;
      if (this.inCooldown(sessionId, rule, cooldownChatId)) return;
      if (await this.isChatHandedOver(sessionId, chatId)) return;
      if (token.invalidated) return;
      // Re-check cooldown after awaiting handover lookup so concurrent burst messages cannot
      // both pass inCooldown() while the first lookup is in flight and send duplicate auto-replies.
      if (this.inCooldown(sessionId, rule, cooldownChatId)) return;
      // Enter the cooldown BEFORE the send: a burst of matching messages must collapse to one reply
      // even while the first send is still in flight.
      this.enterCooldown(sessionId, rule, cooldownChatId);
      messagePort = this.resolveMessagePort();
      if (!messagePort) return;
      reservation = await reserveAutomationQuota(sessionId, message.id);
      if (reservation.kind === 'denied') return;
      if (token.invalidated) {
        await releaseAutomationQuota(reservation);
        return;
      }
    } finally {
      active.delete(token);
      if (active.size === 0 && this.inFlightEvaluations.get(sessionId) === active) {
        this.inFlightEvaluations.delete(sessionId);
      }
    }

    try {
      if (!messagePort) return;
      await messagePort.sendText(sessionId, { chatId, text: rule.replyText });
      this.logger.debug('Automation rule replied', { sessionId, ruleId: rule.id, chatId });
    } catch (error) {
      // Pacing refuses before anything is sent, so the rule has not replied and its cooldown has not begun.
      if (isPacingLimitedError(error)) {
        this.leaveCooldown(sessionId, rule, cooldownChatId);
        await releaseAutomationQuota(reservation);
      }
      // The send path already persisted/audited its own failure; here it only must not propagate.
      this.logger.warn('Automation rule reply failed', {
        sessionId,
        ruleId: rule.id,
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private resolveConversationMappingPort(): PluginConversationMappingPort | undefined {
    if (typeof this.conversationMappingPort?.findHandoverForChat === 'function') {
      return this.conversationMappingPort;
    }
    if (!this.moduleRef) return undefined;
    try {
      const resolved = this.moduleRef.get<typeof PLUGIN_CONVERSATION_MAPPING_PORT, PluginConversationMappingPort>(
        PLUGIN_CONVERSATION_MAPPING_PORT,
        { strict: false },
      );
      return typeof resolved?.findHandoverForChat === 'function' ? resolved : undefined;
    } catch {
      return undefined;
    }
  }

  private resolvePluginLoader(): PluginLoaderService | undefined {
    if (
      typeof this.pluginLoader?.getPlugin === 'function' ||
      typeof this.pluginLoader?.getRegistryEntry === 'function'
    ) {
      return this.pluginLoader;
    }
    if (!this.moduleRef) return undefined;
    try {
      const resolved = this.moduleRef.get(PluginLoaderService, { strict: false });
      return typeof resolved?.getPlugin === 'function' || typeof resolved?.getRegistryEntry === 'function'
        ? resolved
        : undefined;
    } catch {
      return undefined;
    }
  }

  private async isChatHandedOver(sessionId: string, chatId: string): Promise<boolean> {
    const port = this.resolveConversationMappingPort();
    if (!port) return false;
    const loader = this.resolvePluginLoader();
    const isHolderInstalled = loader
      ? (holder: string) => Boolean(loader.getPlugin?.(holder) || loader.getRegistryEntry?.(holder))
      : undefined;
    try {
      const handover = await port.findHandoverForChat(sessionId, chatId, isHolderInstalled);
      return handover !== null && handover.handoverState !== 'bot';
    } catch (error) {
      this.logger.warn(
        `Handover gate lookup failed for automation rule session=${sessionId} chat=${chatId}; evaluating normally: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private resolveMessagePort(): PluginMessagePort | undefined {
    if (!this.messagePort) {
      try {
        // The core-owned port token, resolved lazily — never a static import of MessageService: a
        // value-import here closes the file cycle session (projector) -> automation -> message ->
        // session, and whichever class evaluates last in that cycle is `undefined` while Nest builds
        // the graph. By reply time every module is loaded, so resolving the token lazily sidesteps
        // the cycle entirely.
        this.messagePort = this.moduleRef?.get<typeof PLUGIN_MESSAGE_PORT, PluginMessagePort>(PLUGIN_MESSAGE_PORT, {
          strict: false,
        });
      } catch (error) {
        this.logger.warn('MessageService is not resolvable; automation replies are disabled', {
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      }
    }
    return this.messagePort;
  }

  private loadEnabledRules(sessionId: string): Promise<AutomationRule[]> {
    const now = Date.now();
    const cached = this.enabledRulesCache.get(sessionId);
    // Reject entries whose loadedAt is ahead of now so a backward wall-clock jump never pins stale rules.
    if (cached && now >= cached.loadedAt && now < cached.expiresAt) {
      return cached.rules;
    }
    this.enabledRulesCache.delete(sessionId);
    for (const [key, entry] of this.enabledRulesCache) {
      if (now < entry.loadedAt || now >= entry.expiresAt) this.enabledRulesCache.delete(key);
    }
    while (this.enabledRulesCache.size >= MAX_ENABLED_RULES_CACHE_ENTRIES) {
      const oldest = this.enabledRulesCache.keys().next().value;
      if (oldest === undefined) break;
      this.enabledRulesCache.delete(oldest);
    }
    const rules = this.ruleRepository
      .find({
        where: { sessionId, enabled: true },
        order: { createdAt: 'ASC', id: 'ASC' },
      })
      .then(rows => {
        for (const r of rows) this.ruleCooldownSeconds.set(r.id, { sessionId, cooldownSeconds: r.cooldownSeconds });
        return rows;
      });
    const entry = { rules, loadedAt: now, expiresAt: now + ENABLED_RULES_CACHE_TTL_MS };
    this.enabledRulesCache.set(sessionId, entry);
    // Never cache failures, and evict only if this exact entry is still the current one.
    rules.catch(() => {
      if (this.enabledRulesCache.get(sessionId) === entry) {
        this.enabledRulesCache.delete(sessionId);
      }
    });
    return rules;
  }

  private async canonicalCooldownChatId(chatId: string, resolveLid?: (jid: string) => string | null): Promise<string> {
    const parsed = parseWaId(chatId);
    if (parsed.kind === 'lid') {
      const cached = resolveLid?.(chatId) ?? this.lidMappingStore?.resolveLid(chatId) ?? null;
      if (cached) return `${cached}@c.us`;
      try {
        const persisted = (await this.lidMappingStore?.findPhoneForLid?.(chatId)) ?? null;
        if (persisted) return `${persisted}@c.us`;
      } catch {
        // Fall back to neutral LID when mapping store lookup is unavailable.
      }
    }
    return toNeutralJid(chatId);
  }

  private inCooldown(sessionId: string, rule: AutomationRule, chatId: string): boolean {
    if (!rule.cooldownSeconds) return false;
    const firedAt = this.cooldowns.get(`${sessionId}:${rule.id}:${chatId}`);
    return firedAt !== undefined && firedAt + rule.cooldownSeconds * 1000 > Date.now();
  }

  private leaveCooldown(sessionId: string, rule: AutomationRule, chatId: string): void {
    const key = `${sessionId}:${rule.id}:${chatId}`;
    this.cooldowns.delete(key);
    this.cooldownMeta.delete(key);
  }

  private enterCooldown(sessionId: string, rule: AutomationRule, chatId: string): void {
    if (!rule.cooldownSeconds) return;
    const now = Date.now();
    const key = `${sessionId}:${rule.id}:${chatId}`;
    this.ruleCooldownSeconds.set(rule.id, { sessionId, cooldownSeconds: rule.cooldownSeconds });
    // Keep insertion order reflective of most-recent activation for bounded FIFO eviction at ceiling.
    this.cooldowns.delete(key);
    this.cooldownMeta.delete(key);

    const needsThresholdSweep = this.cooldowns.size >= this.nextCooldownSweepAt;
    const atCap = this.cooldowns.size >= COOLDOWN_MAX_ENTRIES;
    const capSweepDue =
      atCap &&
      (this.writesAtCapSinceSweep === 0 ||
        now - this.lastCapSweepAt >= 1_000 ||
        now < this.lastCapSweepAt ||
        this.writesAtCapSinceSweep >= COOLDOWN_SWEEP_THRESHOLD);
    if (needsThresholdSweep || capSweepDue) {
      for (const [entryKey, firedAt] of this.cooldowns) {
        const meta = this.cooldownMeta.get(entryKey);
        const ttlSeconds = meta
          ? (this.ruleCooldownSeconds.get(meta.ruleId)?.cooldownSeconds ?? AUTOMATION_COOLDOWN_MAX_SECONDS)
          : AUTOMATION_COOLDOWN_MAX_SECONDS;
        if (firedAt + ttlSeconds * 1000 <= now) {
          this.cooldowns.delete(entryKey);
          this.cooldownMeta.delete(entryKey);
        }
      }
      this.writesAtCapSinceSweep = 0;
      if (atCap) this.lastCapSweepAt = now;
      this.nextCooldownSweepAt =
        this.cooldowns.size >= COOLDOWN_MAX_ENTRIES
          ? COOLDOWN_MAX_ENTRIES + 1
          : Math.min(COOLDOWN_MAX_ENTRIES, Math.max(COOLDOWN_SWEEP_THRESHOLD, this.cooldowns.size * 2));
    }

    while (this.cooldowns.size >= COOLDOWN_MAX_ENTRIES) {
      const oldestKey = this.cooldowns.keys().next().value;
      if (oldestKey === undefined) break;
      this.cooldowns.delete(oldestKey);
      this.cooldownMeta.delete(oldestKey);
      this.writesAtCapSinceSweep++;
    }

    this.cooldowns.set(key, now);
    this.cooldownMeta.set(key, { sessionId, ruleId: rule.id });
  }
}
