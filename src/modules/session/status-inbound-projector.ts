import { EngineRegistry } from '../../engine/engine-registry.service';
import { StatusStoreService } from '../status-store/status-store.service';
import { buildIncomingStatus, type IncomingStatus } from '../status-store/incoming-status';
import type { StatusUpdate } from '../status-store/entities/status-update.entity';
import { EventsGateway } from '../events/events.gateway';
import { WebhookService } from '../webhook/webhook.service';
import { LoggerService } from '../../common/services/logger.service';
import { IncomingMessage, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { RecoveryQueue, isDatabaseUnavailable } from '../../common/utils/recovery-queue';
import { KeptInbound, keptInboundKey, type KeptInboundKind } from './received-row';
import { SessionOwnershipService, nodeOwnsOrUncontested, nodeOwnsSession } from './session-ownership.service';

/**
 * Projects inbound status/story broadcasts and story revocations into StatusStoreService,
 * parking refused database writes in the shared recovery queue and announcing stored stories.
 */
export class StatusInboundProjector {
  constructor(
    private readonly engines: EngineRegistry,
    private readonly statusStore: StatusStoreService,
    private readonly eventsGateway: EventsGateway,
    private readonly webhookService: WebhookService,
    private readonly logger: LoggerService,
    private readonly recovery: RecoveryQueue,
    private readonly keepInbound: (
      key: string,
      sessionId: string,
      messageId: string,
      raw: string,
      kind: KeptInboundKind,
      targetId: string | undefined,
    ) => void,
    private readonly ownership?: SessionOwnershipService,
  ) {}

  private isOwnedLive(id: string, engine: IWhatsAppEngine): boolean {
    return this.engines.isLive(id, engine) && nodeOwnsSession(this.ownership, id);
  }

  /** `isStatusBroadcast` arm of `handleInboundMessage`: ingest into the status store, not the message pipeline. */
  ingestInboundStatus(id: string, engine: IWhatsAppEngine, message: IncomingMessage): Promise<void> {
    if (!this.isOwnedLive(id, engine)) {
      this.logger.warn('Dropping inbound status for retired or unowned engine', {
        sessionId: id,
        ...(message.id ? { messageId: message.id } : {}),
        reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
        action: 'status_ingest_dropped',
      });
      return Promise.resolve();
    }
    // Status/Story posts arrive via the inbound path for some engines; ingest them into the
    // status store instead of the message pipeline. Mirrors the isStatusBroadcast guard in
    // onMessageCreate below: an own-send echo (fromMe) stays a plain drop (never ingested,
    // never dispatched) so a status you posted never re-appears in your own webhooks/API as
    // if a contact had posted it.
    if (message.fromMe) return Promise.resolve();
    const status = buildIncomingStatus(message);
    if (!status) return Promise.resolve();
    return (
      this.statusStore
        .ingest(id, status)
        // Dispatch only on a fresh insert: ingest also resolves with the pre-existing row
        // for a duplicate delivery (or the winner's row after a lost insert race), and the
        // webhook must fire once per status, not once per (re)delivery.
        .then(({ row, created }) => {
          // The ingest awaited; a stop()/delete() or cluster lease loss can retire this session
          // mid-flight, so do not dispatch once the engine is retired or ownership has moved.
          if (!this.isOwnedLive(id, engine)) {
            this.logger.warn('Dropping inbound status dispatch because engine retired or ownership was lost', {
              sessionId: id,
              messageId: status.waStatusId,
              reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
              action: 'status_dispatch_dropped',
            });
            return;
          }
          // One that expired while the ingest ran (a slow media write) is gone from every read: announcing it
          // would point a consumer at a status the API no longer serves.
          if (created && row.expiresAt > Date.now()) this.dispatchStatusReceived(id, row);
        })
        .catch(err => {
          if (!this.isOwnedLive(id, engine)) {
            this.logger.warn('Dropping failed inbound status ingest because engine retired or ownership was lost', {
              sessionId: id,
              messageId: status.waStatusId,
              reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
              action: 'status_error_dropped',
            });
            return;
          }
          // Kept rather than lost: no backfill brings a status back on every engine, and it is announced only once stored.
          if (isDatabaseUnavailable(err)) return this.keepStory(id, status, err);
          this.logger.warn('Status ingest failed', {
            sessionId: id,
            error: err instanceof Error ? err.message : String(err),
          });
        })
    );
  }

  /** Keep a received status the database refused, to store and announce it once it answers. */
  private keepStory(id: string, status: IncomingStatus, error: unknown): void {
    this.logger.warn('Keeping a received status the database refused, to store it once it answers', {
      sessionId: id,
      statusId: status.waStatusId,
      error: error instanceof Error ? error.message : String(error),
      action: 'status_ingest_kept',
    });
    const key = keptInboundKey(id, status.waStatusId, 'story');
    this.keepInbound(key, id, status.waStatusId, JSON.stringify(status), 'story', status.waStatusId);
  }

  /** One more try of a kept status: stored and announced as a live one is, or its poster's delete applied. */
  async applyKeptStory(kept: KeptInbound): Promise<boolean> {
    const statusId = kept.targetId ?? kept.messageId;
    if (kept.kind === 'story-removal') {
      const { by } = JSON.parse(kept.raw) as { by?: { poster?: string } };
      await this.statusStore.removeRevoked(kept.sessionId, statusId, by);
      return true;
    }
    let row = kept.ingestedRow;
    if (!row) {
      const owned = nodeOwnsSession(this.ownership, kept.sessionId)
        ? true
        : await nodeOwnsOrUncontested(this.ownership, kept.sessionId);
      if (!owned) {
        const drop = !(kept.restored && Boolean(this.ownership?.mayHoldUnderPreviousId?.(kept.sessionId)));
        if (drop) {
          this.logger.warn('Dropping kept inbound status because session ownership moved', {
            sessionId: kept.sessionId,
            messageId: statusId,
            reason: 'ownership_lost',
            action: 'kept_status_dropped',
          });
        }
        return drop;
      }
      const ingested = await this.statusStore.ingest(kept.sessionId, JSON.parse(kept.raw) as IncomingStatus);
      if (!ingested.created) return true;
      row = ingested.row;
      kept.ingestedRow = row;
    }
    if (row.expiresAt <= Date.now()) return true;
    const stillOwned = nodeOwnsSession(this.ownership, kept.sessionId)
      ? true
      : await nodeOwnsOrUncontested(this.ownership, kept.sessionId);
    if (!stillOwned) {
      const drop = !(kept.restored && Boolean(this.ownership?.mayHoldUnderPreviousId?.(kept.sessionId)));
      if (drop) {
        this.logger.warn('Dropping kept inbound status dispatch because session ownership moved', {
          sessionId: kept.sessionId,
          messageId: statusId,
          reason: 'ownership_lost',
          action: 'kept_status_dispatch_dropped',
        });
      }
      return drop;
    }
    this.dispatchStatusReceived(kept.sessionId, row);
    return true;
  }

  /**
   * Drop a story its poster deleted from the status store, with its media. An engine that passes an actor does not
   * vouch for who sent the delete (Baileys), so the store holds the sender to the poster of the story, and removes
   * nothing when the sender is unknown. One that passes none (whatsapp-web.js) reports a delete only after WhatsApp
   * Web accepted it.
   */
  removeDeletedStory(id: string, statusId: string, actor?: { participant?: string }): void {
    const by = actor && { poster: actor.participant };
    const keep = (): void => {
      const key = keptInboundKey(id, statusId, 'story-removal');
      this.keepInbound(key, id, statusId, JSON.stringify({ by }), 'story-removal', statusId);
    };
    // A copy of the story kept to be stored would land after the delete: the delete waits behind it, judged by the
    // store as any delete is once the story is there.
    if (this.recovery.get('receive', keptInboundKey(id, statusId, 'story'))) return keep();
    void this.statusStore.removeRevoked(id, statusId, by).catch((err: unknown) => {
      if (!nodeOwnsSession(this.ownership, id)) {
        this.logger.warn('Dropping failed status removal because session ownership was lost', {
          sessionId: id,
          messageId: statusId,
          reason: 'ownership_lost',
          action: 'status_removal_dropped',
        });
        return;
      }
      if (isDatabaseUnavailable(err)) return keep();
      this.logger.warn('Failed to remove a status its poster deleted', {
        sessionId: id,
        statusId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * Dispatches the opt-in `status.received` webhook once an inbound status row is ingested, and
   * mirrors it over the websocket so the dashboard's statuses view refreshes live instead of
   * waiting for a focus refetch. `WebhookService.dispatch` already filters delivery to webhooks
   * whose `events` array includes `status.received`, so no extra gating is needed here. No media
   * bytes are included in the payload; consumers fetch media via the status media endpoint.
   */
  private dispatchStatusReceived(sessionId: string, row: StatusUpdate): void {
    const payload = {
      sessionId,
      statusId: row.waStatusId,
      contact: {
        id: row.contactJid,
        ...(row.contactName ? { name: row.contactName } : {}),
        ...(row.contactPushName ? { pushName: row.contactPushName } : {}),
      },
      type: row.type,
      ...(row.caption ? { caption: row.caption } : {}),
      hasMedia: Boolean(row.mediaPath) && !row.mediaOmitted,
      mediaOmitted: row.mediaOmitted,
      ...(row.omitReason ? { omitReason: row.omitReason } : {}),
      postedAt: row.postedAt,
      expiresAt: row.expiresAt,
    };
    void this.webhookService.dispatch(sessionId, 'status.received', payload);
    this.eventsGateway.emitStatusReceived(sessionId, payload);
  }
}
