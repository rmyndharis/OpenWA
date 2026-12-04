import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { isAddressableParticipant, isChannelJid, toNeutralJid, toParticipantWid } from '../../engine/identity/wa-id';
import { ChannelNotFoundError } from '../../common/errors/channel-not-found.error';

/**
 * Owns engine access for channel/newsletter operations so the "session not started" guard
 * and channel business rules (not-found mapping) live behind the service boundary.
 */
@Injectable()
export class ChannelService {
  private static readonly MAX_CHANNEL_HISTORY_LIMIT = 100;

  constructor(private readonly engines: EngineRegistry) {}

  private getEngine(sessionId: string): IWhatsAppEngine {
    // EngineRegistry.require()'s default is this exact 400 "Session is not started".
    return this.engines.require(sessionId);
  }

  getSubscribedChannels(sessionId: string) {
    return this.getEngine(sessionId).getSubscribedChannels();
  }

  async getChannelById(sessionId: string, channelId: string) {
    const channel = await this.getEngine(sessionId).getChannelById(this.requireChannelId(channelId));
    if (!channel) {
      throw new NotFoundException(`Channel ${channelId} not found`);
    }
    return channel;
  }

  /**
   * `limit` is clamped to [1, 100] (and falls back to 50 for non-finite input) so a caller cannot
   * ask the engine for an unbounded history window — the wwjs engine treats a limit < 1 as "no
   * limit" and would return every loaded message (same clamp discipline as MessageService.getChatHistory).
   */
  getChannelMessages(sessionId: string, channelId: string, limit = 50) {
    const safeLimit = Number.isFinite(limit)
      ? Math.min(Math.max(Math.trunc(limit), 1), ChannelService.MAX_CHANNEL_HISTORY_LIMIT)
      : 50;
    return this.getEngine(sessionId).getChannelMessages(this.requireChannelId(channelId), safeLimit);
  }

  /** Create a channel. The account owns it, which is what makes deleting it possible later. */
  createChannel(sessionId: string, name: string, description?: string) {
    // The DTO lets a JSON null through as "no description". whatsapp-web.js echoes a non-undefined one back in
    // the created channel, which would answer `"description": null` for a field typed as an optional string.
    return this.getEngine(sessionId).createChannel(name, description ?? undefined);
  }

  /**
   * A channel id in the lower case WhatsApp writes it in, or 404. whatsapp-web.js resolves any other id to an
   * ordinary chat, creating one if needed, before its channel delete or unsubscribe fails with a 500, and Baileys
   * hands it to WhatsApp, which refuses it with a 403 or an opaque failure. Every channel id ends in `@newsletter`
   * on both engines.
   */
  private requireChannelId(channelId: string): string {
    if (!isChannelJid(channelId)) {
      throw new ChannelNotFoundError(channelId);
    }
    return toNeutralJid(channelId);
  }

  /** Delete a channel this account owns. Irreversible, and its subscribers lose it. */
  deleteChannel(sessionId: string, channelId: string) {
    const engine = this.getEngine(sessionId);
    return engine.deleteChannel(this.requireChannelId(channelId));
  }

  /** Mute or unmute a channel's notifications. Subscription is untouched either way. */
  muteChannel(sessionId: string, channelId: string, mute: boolean) {
    const engine = this.getEngine(sessionId);
    return engine.muteChannel(this.requireChannelId(channelId), mute);
  }

  /**
   * The user id both admin writes address, qualified for the engine.
   *
   * Their DTOs only require a non-empty string, and `toEngineJid` passes anything it cannot
   * classify through verbatim — so free text, a group id or a bare `@c.us` reached the socket and
   * failed opaquely, while the group participant writes reject the same input with a naming 400.
   *
   * Guarded here rather than in the DTO to match where the group guard sits, so the rule holds for
   * any caller and not only the HTTP body. Note the group guard's stated reason does NOT carry over
   * verbatim: it covers the agent tools because `AgentToolDeps` injects `GroupService`, and there is
   * no channel tool family — `src/core/agent-tools/tools/index.ts` wires session, message, contact,
   * group, webhook, labels and automation, and nothing else. Today the controller is the only
   * caller; the placement is for the next one.
   */
  private addressableUser(userId: string): string {
    if (!isAddressableParticipant(userId)) {
      throw new BadRequestException(
        `Not an individual user id: ${userId} — pass a phone number with its country code, <phone>@c.us or <lid>@lid`,
      );
    }
    return toParticipantWid(userId);
  }

  /** Demote a channel admin back to a subscriber. There is no promote counterpart on either engine. */
  demoteChannelAdmin(sessionId: string, channelId: string, userId: string) {
    const engine = this.getEngine(sessionId);
    return engine.demoteChannelAdmin(this.requireChannelId(channelId), this.addressableUser(userId));
  }

  /** Hand the channel to a new owner. Irreversible — the account stops being the owner. */
  transferChannelOwnership(sessionId: string, channelId: string, newOwnerId: string) {
    const engine = this.getEngine(sessionId);
    return engine.transferChannelOwnership(this.requireChannelId(channelId), this.addressableUser(newOwnerId));
  }

  subscribeToChannel(sessionId: string, inviteCode: string) {
    return this.getEngine(sessionId).subscribeToChannel(inviteCode);
  }

  unsubscribeFromChannel(sessionId: string, channelId: string) {
    const engine = this.getEngine(sessionId);
    return engine.unsubscribeFromChannel(this.requireChannelId(channelId));
  }
}
