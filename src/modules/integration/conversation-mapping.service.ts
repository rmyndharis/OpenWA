import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Not, QueryDeepPartialEntity, Repository, SelectQueryBuilder } from 'typeorm';
import { ConversationMapping, HandoverState } from './entities/conversation-mapping.entity';
import { deleteMappings, updateMappings } from './update-mappings';
import { isUniqueViolation } from '../../common/utils/db-errors';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { parseWaId } from '../../engine/identity/wa-id';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { isAllSessionsScope } from '../../core/plugins/plugin-activation';
// Type-only: PluginsModule binds this class to PLUGIN_CONVERSATION_MAPPING_PORT with a `useExisting`
// alias, which TypeScript does not check, so `implements` is what keeps the two in step.
import type { PluginConversationMappingPort } from '../../core/plugins/plugin-host-ports';

export interface MappingKey {
  sessionId: string;
  chatId: string;
  pluginId: string;
  instanceId: string;
}

/**
 * Thrown when a providerConversationId is already bound to a DIFFERENT chat for the same plugin+instance
 * (the reverse unique key). Unlike a forward-key race — which converges by updating the existing row —
 * this is a genuine conflict with no row to fall back to, so it surfaces instead of corrupting state.
 */
export class ConversationMappingConflict extends Error {
  constructor(
    readonly key: MappingKey,
    readonly providerConversationId: string,
  ) {
    super(
      `conversation mapping conflict: providerConversationId "${providerConversationId}" is already bound to ` +
        `a different chat for plugin "${key.pluginId}" instance "${key.instanceId}"`,
    );
    this.name = 'ConversationMappingConflict';
  }
}

@Injectable()
export class ConversationMappingService implements PluginConversationMappingPort {
  constructor(
    @InjectRepository(ConversationMapping, 'data') private readonly repo: Repository<ConversationMapping>,
    @Optional() private readonly lidMappingStore?: LidMappingStoreService,
    @Optional() private readonly pluginLoader?: PluginLoaderService,
  ) {}

  async upsert(key: MappingKey, providerConversationId: string, patch?: Partial<ConversationMapping>): Promise<void> {
    const existing = await this.repo.findOne({ where: key });
    if (existing) {
      await this.updateById(existing.id, key, providerConversationId, patch);
      return;
    }
    try {
      const handoverState = await this.inheritedHandover(key);
      // A bare INSERT, not save(): save() wraps it in a transaction, and on SQLite's single shared
      // connection the rollback of the unique violation handled below would also discard any other
      // write made while it was open.
      await this.repo.insert({
        ...key,
        providerConversationId,
        handoverState,
        ...patch,
      } as QueryDeepPartialEntity<ConversationMapping>);
      // A hand-back on the other form between the read above and this insert did not reach the new row;
      // read again now that the row exists (a later decision updates it directly).
      if (!patch?.handoverState && handoverState !== 'bot') {
        const current = await this.inheritedHandover(key);
        if (current !== handoverState) await this.repo.update({ ...key }, { handoverState: current });
      }
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // A concurrent writer inserted between our findOne and save (forward-key race) OR the reverse
      // unique (pluginId,instanceId,providerConversationId) is bound to another chat. Re-read the
      // FORWARD key: found → converge by updating it; not found → genuine reverse conflict → surface.
      const raced = await this.repo.findOne({ where: key });
      if (raced) {
        await this.updateById(raced.id, key, providerConversationId, patch);
        return;
      }
      throw new ConversationMappingConflict(key, providerConversationId);
    }
  }

  // Update guarded against a reverse-unique collision: moving a row's providerConversationId onto a value
  // already bound to another chat throws ConversationMappingConflict rather than a raw QueryFailedError.
  private async updateById(
    id: string,
    key: MappingKey,
    providerConversationId: string,
    patch?: Partial<ConversationMapping>,
  ): Promise<void> {
    try {
      await this.repo.update({ id }, {
        providerConversationId,
        ...patch,
      } as QueryDeepPartialEntity<ConversationMapping>);
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConversationMappingConflict(key, providerConversationId);
      throw err;
    }
  }

  /**
   * Delete every row of an uninstalled plugin, as its own storage is deleted. A row would otherwise keep the chat
   * id with no way left to remove it, and a takeover it held would keep every other plugin silent on that chat.
   */
  async deleteForPlugin(pluginId: string): Promise<void> {
    await deleteMappings(this.repo.manager, { pluginId });
  }

  /**
   * Delete every mapping row belonging to a deleted session. Callers only invoke this when a
   * session is retired permanently without re-pair rebinding.
   */
  async deleteForSession(sessionId: string): Promise<number> {
    const result = await this.repo.delete({ sessionId });
    return result.affected ?? 0;
  }

  /**
   * Delete every mapping row belonging to a deleted plugin instance, releasing any handover state
   * or reverse-key bindings that instance held.
   */
  async deleteForInstance(pluginId: string, instanceId: string): Promise<number> {
    const result = await this.repo.delete({ pluginId, instanceId });
    return result.affected ?? 0;
  }

  /**
   * Remove stale mappings whose session or plugin instance no longer exists. When `activeSessionIds`
   * or `activeInstances` are provided, prunes rows outside those live sets (optionally gated by
   * `olderThan` to preserve recent mappings during session re-pair windows). Without explicit sets,
   * queries the `sessions` and `plugin_instances` tables when available.
   */
  async cleanupDeletedTargets(
    options: {
      activeSessionIds?: ReadonlySet<string> | readonly string[];
      activeInstances?: ReadonlyArray<{ pluginId: string; instanceId: string }>;
      olderThan?: Date;
    } = {},
  ): Promise<number> {
    let deleted = 0;
    const ageFilter = options.olderThan ? { updatedAt: LessThan(options.olderThan) } : {};
    const CHUNK_SIZE = 500;
    const needsDbCheck =
      (options.activeSessionIds === undefined || options.activeInstances === undefined) &&
      Boolean(this.repo.manager?.connection);
    const runner = needsDbCheck ? this.repo.manager.connection.createQueryRunner() : undefined;

    try {
      const dbType = String(this.repo.manager?.connection?.options?.type ?? '');
      const pgSchema =
        dbType === 'postgres'
          ? (this.repo.manager?.connection?.options as { schema?: string } | undefined)?.schema
          : undefined;
      const qualifyTable = (name: string): string =>
        pgSchema ? `"${pgSchema.replace(/"/g, '""')}"."${name}"` : `"${name}"`;

      if (options.activeSessionIds !== undefined) {
        const ids = [...options.activeSessionIds];
        if (ids.length === 0) {
          if (options.olderThan) {
            const result = await this.repo.delete({ ...ageFilter });
            deleted += result.affected ?? 0;
          } else {
            const result = await this.repo.createQueryBuilder().delete().from(ConversationMapping).execute();
            deleted += result.affected ?? 0;
          }
        } else if (ids.length <= CHUNK_SIZE) {
          const result = await this.repo.delete({ ...ageFilter, sessionId: Not(In(ids)) });
          deleted += result.affected ?? 0;
        } else {
          const liveSessions = new Set(ids);
          const candidates = await this.repo.find({
            where: ageFilter,
            select: { id: true, sessionId: true },
          });
          const staleIds = candidates.filter(row => !liveSessions.has(row.sessionId)).map(row => row.id);
          for (let i = 0; i < staleIds.length; i += CHUNK_SIZE) {
            const result = await this.repo.delete({ id: In(staleIds.slice(i, i + CHUNK_SIZE)) });
            deleted += result.affected ?? 0;
          }
        }
      } else if (runner && (await runner.hasTable('sessions'))) {
        const sessionsTable = qualifyTable('sessions');
        const qb = this.repo
          .createQueryBuilder('conversation_mappings')
          .where(
            `NOT EXISTS (SELECT 1 FROM ${sessionsTable} s WHERE CAST(s."id" AS TEXT) = "conversation_mappings"."sessionId")`,
          );
        if (options.olderThan) {
          qb.andWhere('"updatedAt" < :olderThan', { olderThan: options.olderThan });
        }
        deleted += await this.prune(qb);
      }

      if (options.activeInstances !== undefined) {
        const liveSet = new Set(options.activeInstances.map(i => `${i.pluginId}\0${i.instanceId}`));
        const candidates = await this.repo.find({
          where: options.olderThan ? { updatedAt: LessThan(options.olderThan) } : {},
          select: { id: true, pluginId: true, instanceId: true },
        });
        const staleIds = candidates
          .filter(row => !liveSet.has(`${row.pluginId}\0${row.instanceId}`))
          .map(row => row.id);
        for (let i = 0; i < staleIds.length; i += CHUNK_SIZE) {
          const result = await this.repo.delete({ id: In(staleIds.slice(i, i + CHUNK_SIZE)) });
          deleted += result.affected ?? 0;
        }
      } else if (runner && (await runner.hasTable('plugin_instances'))) {
        const instancesTable = qualifyTable('plugin_instances');
        const loadedPlugins = this.pluginLoader?.getAllPlugins() ?? [];
        const restoringPlugins = new Set(this.pluginLoader?.restorePendingIds?.() ?? []);
        const ingressPluginIds = loadedPlugins
          .filter(p => (p.manifest.ingress?.length ?? 0) > 0 && !restoringPlugins.has(p.manifest.id))
          .map(p => p.manifest.id);

        // Pass 1: prune orphaned direct-instance rows (instanceId != sessionId) for plugins that either
        // have rows in plugin_instances or declare manifest.ingress (covering the case where the last
        // plugin_instances row was deleted). Non-ingress plugins are never touched here.
        const directQb = this.repo
          .createQueryBuilder('conversation_mappings')
          .where('"conversation_mappings"."instanceId" != "conversation_mappings"."sessionId"');
        if (ingressPluginIds.length > 0) {
          directQb.andWhere(
            `(EXISTS (SELECT 1 FROM ${instancesTable} p WHERE p."pluginId" = "conversation_mappings"."pluginId") ` +
              `OR "conversation_mappings"."pluginId" IN (:...ingressPluginIds))`,
            { ingressPluginIds },
          );
        } else {
          directQb.andWhere(
            `EXISTS (SELECT 1 FROM ${instancesTable} p WHERE p."pluginId" = "conversation_mappings"."pluginId")`,
          );
        }
        directQb.andWhere(
          `NOT EXISTS (SELECT 1 FROM ${instancesTable} ii ` +
            `WHERE ii."pluginId" = "conversation_mappings"."pluginId" ` +
            `AND ii."instanceId" = "conversation_mappings"."instanceId")`,
        );
        if (restoringPlugins.size > 0) {
          directQb.andWhere('"conversation_mappings"."pluginId" NOT IN (:...restoringPlugins)', {
            restoringPlugins: [...restoringPlugins],
          });
        }
        if (options.olderThan) {
          directQb.andWhere('"updatedAt" < :olderThan', { olderThan: options.olderThan });
        }
        deleted += await this.prune(directQb);

        // Pass 2: for session-keyed adapter rows (instanceId = sessionId, e.g. chatwoot-adapter),
        // only prune when PluginLoaderService is present so we can verify neither a plugin_instances row
        // nor the plugin's operator-managed activeSessions still binds that session. Without the loader,
        // live sessions are preserved (dead sessions were already pruned by the sessions pass above).
        if (this.pluginLoader && ingressPluginIds.length > 0) {
          const candidates = await this.repo
            .createQueryBuilder('cm')
            .select(['cm.id', 'cm.pluginId', 'cm.sessionId'])
            .where('cm.instanceId = cm.sessionId')
            .andWhere('cm.pluginId IN (:...ingressPluginIds)', { ingressPluginIds })
            .andWhere(
              `NOT EXISTS (SELECT 1 FROM ${instancesTable} ii ` +
                `WHERE ii."pluginId" = cm."pluginId" ` +
                `AND (ii."instanceId" = cm."instanceId" OR ii."sessionScope" = cm."sessionId" OR ii."sessionScope" IS NULL OR ii."sessionScope" = '*'))`,
            )
            .andWhere(options.olderThan ? 'cm.updatedAt < :olderThan' : '1=1', {
              ...(options.olderThan ? { olderThan: options.olderThan } : {}),
            })
            .getMany();
          const staleIds = candidates
            .filter(row => {
              const plugin = this.pluginLoader?.getPlugin(row.pluginId);
              if (!plugin || plugin.manifest.sessionScoped === false) return false;
              const active = plugin.activeSessions ?? ['*'];
              return !active.some(scope => isAllSessionsScope(scope) || scope === row.sessionId);
            })
            .map(row => row.id);
          for (let i = 0; i < staleIds.length; i += CHUNK_SIZE) {
            const chunk = { ...ageFilter, id: In(staleIds.slice(i, i + CHUNK_SIZE)) };
            deleted += await this.prune(this.repo.createQueryBuilder('conversation_mappings').where(chunk));
          }
        }
      }
    } finally {
      await runner?.release();
    }

    return deleted;
  }

  /**
   * Delete the rows `rows` selects. On PostgreSQL one that another write holds is left for the next run: waiting for it
   * while holding others could deadlock with that write.
   */
  private async prune(rows: SelectQueryBuilder<ConversationMapping>): Promise<number> {
    rows.select('conversation_mappings.id');
    if (this.repo.manager?.connection?.options?.type === 'postgres') {
      rows.setLock('pessimistic_write').setOnLocked('skip_locked');
    }
    const result = await this.repo
      .createQueryBuilder()
      .delete()
      .from(ConversationMapping)
      .where(`"id" IN (${rows.getQuery()})`)
      .setParameters(rows.getParameters())
      .execute();
    return result.affected ?? 0;
  }

  get(key: MappingKey): Promise<ConversationMapping | null> {
    return this.repo.findOne({ where: key });
  }

  // Session+chat-scoped handover lookup for the core gate: a human/closed state held by any row for this
  // chat, IGNORING pluginId. A handover taken by one plugin (e.g. the Chatwoot relay) then governs every
  // plugin on that chat — the gate exempts the owner and silences the rest.
  //
  // A 1:1 chat's neutral id is `<lid>@lid` while its lid is unresolved and `<phone>@c.us` once the
  // mapping is learned, so a row written under one form is matched from the other as well. Keyed on
  // the literal id alone, a takeover recorded before the mapping was learned stopped applying after
  // it, and the bot answered a chat a human had taken over. Rows stay keyed on the literal id, so one
  // plugin instance can hold a row under each form; setHandover writes the decision to every one of
  // them, and a new row under another form starts in the state the instance already holds, so they agree.
  //
  // `has` names the plugins the caller has: a takeover held by any other, as one a plugin left when it was removed, is
  // served by nobody and governs nothing.
  async findHandoverForChat(
    sessionId: string,
    chatId: string,
    has: (pluginId: string) => boolean = () => true,
  ): Promise<{ pluginId: string; handoverState: HandoverState } | null> {
    const rows = await this.repo.find({
      where: { sessionId, chatId: In(await this.chatIdAliases(chatId)) },
      order: { updatedAt: 'DESC' },
    });
    const held = rows.find(
      row => (row.handoverState === 'human' || row.handoverState === 'closed') && has(row.pluginId),
    );
    return held ? { pluginId: held.pluginId, handoverState: held.handoverState } : null;
  }

  // A plugin instance's first row under a chat's other id form starts in the handover the instance holds
  // under the old form. The adapter finds no mapping for the new form and links a fresh one; starting
  // it as 'bot' would leave the two forms disagreeing about a takeover.
  private async inheritedHandover(key: MappingKey): Promise<HandoverState> {
    const others = (await this.chatIdAliases(key.chatId)).filter(id => id !== key.chatId);
    if (!others.length) return 'bot';
    const prior = await this.repo.find({ where: { ...key, chatId: In(others) } });
    if (prior.some(row => row.handoverState === 'human')) return 'human';
    if (prior.some(row => row.handoverState === 'closed')) return 'closed';
    return 'bot';
  }

  /**
   * The chat id plus its other individual forms: the phone it belongs to and every lid of that phone.
   * A number WhatsApp recycled keeps its earlier owner's lid in the table too, and the table cannot
   * tell which lid is current (a mapping is re-stamped whenever it is seen again), so for handover the
   * two owners' chats are one chat: a takeover or a hand-back on either reaches both.
   */
  private async chatIdAliases(chatId: string): Promise<string[]> {
    const ids = new Set([chatId]);
    const { kind, userPart } = parseWaId(chatId);
    const store = this.lidMappingStore;
    const phone = kind === 'lid' ? await store?.findPhoneForLid(userPart) : kind === 'user' ? userPart : null;
    if (phone) {
      // The whole set: every phone dialect and every lid of it, so a lid or @s.whatsapp.net row reaches its siblings.
      ids.add(`${phone}@c.us`);
      ids.add(`${phone}@s.whatsapp.net`);
      if (store) {
        for (const lid of await store.findLidsForPhone(phone)) ids.add(`${lid}@lid`);
      }
    }
    return [...ids];
  }

  getByProvider(
    pluginId: string,
    instanceId: string,
    providerConversationId: string,
  ): Promise<ConversationMapping | null> {
    return this.repo.findOne({ where: { pluginId, instanceId, providerConversationId } });
  }

  /**
   * Effective handover held by this plugin instance across every known ID form (`lid` and phone) of
   * the row's chat: `human` outranks `closed`, which outranks `bot`, matching how the dispatch gate
   * resolves split pre-pairing rows. Other plugins, instances, and sessions are excluded, and a
   * `human` row returns immediately without alias or repository lookups.
   */
  async effectiveHandover(
    row: Pick<ConversationMapping, 'sessionId' | 'chatId' | 'pluginId' | 'instanceId' | 'handoverState'>,
  ): Promise<HandoverState> {
    if (row.handoverState === 'human') return 'human';
    const others = (await this.chatIdAliases(row.chatId)).filter(id => id !== row.chatId);
    if (!others.length) return row.handoverState;
    const siblings = await this.repo.find({
      where: {
        sessionId: row.sessionId,
        pluginId: row.pluginId,
        instanceId: row.instanceId,
        chatId: In(others),
      },
    });
    const states = [row.handoverState, ...siblings.map(s => s.handoverState)];
    if (states.includes('human')) return 'human';
    if (states.includes('closed')) return 'closed';
    return 'bot';
  }

  // A handover decision is about the chat, not one id form of it: it is written to every row this plugin
  // instance holds for the chat in the session, so a later write to one form (an idempotent upsert)
  // cannot revive or drop the decision through the other. A row rebound from a deleted session keeps
  // the state it carried; where that disagrees with its other form, the gate reads the chat as taken
  // over until the next decision, which errs on the side of keeping the bot quiet.
  async setHandover(id: string, state: HandoverState): Promise<void> {
    const row = await this.repo.findOne({ where: { id } });
    if (!row) return;
    const { sessionId, pluginId, instanceId } = row;
    const chatId = In(await this.chatIdAliases(row.chatId));
    await updateMappings(this.repo.manager, { sessionId, pluginId, instanceId, chatId }, { handoverState: state });
  }

  /** Remove a mapping row by id — the supersede half of the stale-session repair path. */
  async delete(id: string): Promise<void> {
    await this.repo.delete({ id });
  }

  /**
   * Rebind a mapping whose session was deleted (and re-paired under a new id) onto the caller's
   * current session, so the stale row stops failing every reverse-key resolution. If the current
   * session ALREADY holds a forward-key row for the same chat+plugin+instance, the update hits
   * UQ_conversation_mappings_forward — the only index a sessionId-only update can collide with (the
   * row already owns its reverse key). That existing row is the fresher binding for the same chat,
   * so the stale row is superseded by deleting it instead.
   */
  async rebindSession(id: string, sessionId: string): Promise<void> {
    try {
      await this.repo.update({ id }, { sessionId });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      await this.repo.delete({ id });
    }
  }
}
