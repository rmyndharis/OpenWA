import { InternalServerErrorException } from '@nestjs/common';
import { MessageTypes, type Client, type Message } from 'whatsapp-web.js';
import {
  IncomingMessage,
  MediaInput,
  Status,
  StatusPostOptions,
  StatusResult,
} from '../interfaces/whatsapp-engine.interface';
import { SerializedWid, readWid } from '../types/whatsapp-web-js.types';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { markNothingSent } from '../../common/errors/engine-not-sent.error';
import { declaredOnlyMedia, throwIfCutByReload, toMessageMedia } from './wwebjs-messaging';
import { resolvePositiveIntEnv } from '../../common/utils/env-int';
import { isNotice, isUnlistedContentless } from './wwebjs-message-events';
import { hasFile, mapWwebjsMessageType, wwebjsBody } from './message-mapper';
import {
  type WwebjsEngineHost,
  endsPageRead,
  navigationsSeen,
  readBeforeWrite,
  requireClient,
  rethrowIfNavigation,
  throwIfNavigatedSince,
  withPageWrite,
  reportPageDeath,
} from './wwebjs-host';
import { noteVideoLoadTimeout } from './wwebjs-video-load-timeout';
import { type BundledFunction, missingBundledFunction } from './wwebjs-bundles';
import { type EvaluatePage, recordStatusReceiversInPage } from './wwebjs-page-writes';

/**
 * The status-post counterpart of `toMessageResult`, but its absent-message case is *narrower* than a
 * send's. The `isStatus` branch of `Injected/Utils.js`, as `patch-wwebjs-status.js` leaves it, returns the
 * message WhatsApp Web posted, or throws `StatusNotPosted` when the post failed, before
 * ever reaching the `Msg.get` miss that makes an ordinary send ambiguous — so the only way back with no
 * message is `Client.js`'s `if (!chat) return null`, i.e. nothing was posted at all. Not an ambiguity:
 * a plain failure, which was previously dressed up as a `201` carrying a `new Date()` invented for a
 * status that never existed.
 *
 * Thrown as an `InternalServerErrorException` rather than a bare `Error` because there is no global
 * exception filter (see `message-not-found.error.spec.ts`), so a bare `Error` reaches the caller as
 * `{"statusCode":500,"message":"Internal server error"}` — and unlike a send, which routes its message
 * into the `message:failed` hook, HTTP is the only consumer a status post has. The same 500, with the
 * reason surviving.
 *
 * A present `Message` proves the post happened, so an id it cannot read there carries the same empty
 * sentinel `toMessageResult` uses. Read `$1` before falling back to it (#747): the sentinel means
 * "posted, id unknown", and `deleteStatus` takes this id as the revoke handle — spending it on an id
 * that was readable all along leaves a status nothing can revoke.
 */
export function toStatusResult(msg: Message | undefined): StatusResult {
  if (!msg) {
    throw new InternalServerErrorException(
      'the engine returned no message for this status post, so it may not have been published — check your status before retrying',
    );
  }
  const id = msg.id as unknown as SerializedWid | undefined;
  const ts = msg.timestamp ? new Date(msg.timestamp * 1000) : new Date();
  return {
    statusId: readWid(id) ?? '',
    timestamp: ts,
    expiresAt: new Date(ts.getTime() + 24 * 3_600_000),
  };
}

/** Default aggregate decoded media byte budget per collectStatuses() call (50 MiB). */
const DEFAULT_STATUS_COLLECT_MEDIA_BUDGET_BYTES = 50 * 1024 * 1024;

export function statusCollectMediaBudgetBytes(): number {
  return resolvePositiveIntEnv(
    process.env.STATUS_COLLECT_MEDIA_BUDGET_BYTES,
    DEFAULT_STATUS_COLLECT_MEDIA_BUDGET_BYTES,
  );
}

/**
 * What a status post answers 409 when WhatsApp Web reloaded its page while the post was running. The post may have
 * been published, so unlike the reload refusal of a request that posted nothing, it does not say to post it again.
 */
export const PAGE_RELOADED_DURING_STATUS_POST =
  'WhatsApp Web reloaded its page while the status was being posted, and it may or may not have been posted. ' +
  'Check your status before posting it again.';

/** What `Client.revokeStatusMessage` calls in the page, which defines it once the status screen loads. */
const STATUS_REVOKE_ACTION: BundledFunction = {
  module: 'WAWebRevokeStatusAction',
  fn: 'sendStatusRevokeMsgAction',
  loadable: 'WAWebStatusDrawerFlowLoadable',
  entry: 'WAWebStatusDrawerFlow.react',
  bundle: 'status',
};

/**
 * Status/Stories operations extracted from WhatsAppWebJsAdapter. The adapter keeps the public
 * methods as thin forwarders and injects the shared host surface (./wwebjs-host) via closures, so
 * the delegate never touches lifecycle state directly.
 */
export class WwebjsStatus {
  constructor(private readonly host: WwebjsEngineHost) {}

  /** Post-ensureReady client handle; see {@link requireClient} for a teardown that lands in between. */
  private client(): Client {
    return requireClient(this.host);
  }

  /** Pre-send readiness check: its 409 proves nothing reached the page, so keyed posts free Idempotency-Key. */
  private ensureReadyToSend(): void {
    try {
      this.host.ensureReady();
    } catch (error) {
      throw markNothingSent(error);
    }
  }

  /** Pre-send client lookup: a disconnect or reload before sendMessage proves nothing reached the page. */
  private clientToSend(): Client {
    try {
      return this.client();
    } catch (error) {
      throw markNothingSent(error);
    }
  }

  /** The reads of this delegate: {@link withPageWrite} says what a dead page and an expired timeout answer. */
  private withPage<T>(context: string, op: () => Promise<T>): Promise<T> {
    return withPageWrite(this.host, context, op);
  }

  async getContactStatuses(): Promise<Status[]> {
    this.host.ensureReady();
    const since = navigationsSeen(this.host);
    return this.collectStatuses(await this.withPage('getContactStatuses', () => this.client().getBroadcasts()), since);
  }

  async getContactStatus(contactId: string): Promise<Status[]> {
    this.host.ensureReady();
    // A contact with no active 24h story resolves to an "empty" Broadcast (id/msgs/getContact
    // undefined — Broadcast._patch only runs when data is truthy). That is the common case, so guard
    // it: return [] rather than dereferencing undefined inside collectStatuses (→ 500).
    const since = navigationsSeen(this.host);
    const broadcast = await this.withPage('getContactStatus', () => this.client().getBroadcastById(contactId));
    return broadcast?.msgs?.length ? this.collectStatuses([broadcast], since) : [];
  }

  /**
   * Map whatsapp-web.js story Broadcasts (+ their Messages) into the neutral Status shape. Each
   * Broadcast is one contact's story (its `msgs`); we flatten across broadcasts. type collapses to
   * the Status union (image, video or voice, else text: other stories are rare and become 'text').
   * expiresAt is timestamp + 24h (WhatsApp status TTL). Broadcasts without msgs are skipped (a story
   * that expired between getBroadcasts and here, or a phantom entry). `since` is {@link navigationsSeen}
   * from before the broadcasts were read: a reload while they are walked answers the 409.
   */
  private async collectStatuses(
    broadcasts: ReadonlyArray<{
      msgs?: Message[];
      getContact: () => Promise<{ id: { _serialized: string }; name?: string; pushname?: string }>;
    }>,
    since: number,
  ): Promise<Status[]> {
    const statuses: Status[] = [];
    let remainingMediaBudget = statusCollectMediaBudgetBytes();
    for (const broadcast of broadcasts) {
      if (!broadcast?.msgs?.length) {
        continue;
      }
      const eligible = broadcast.msgs.filter(
        msg =>
          msg.type !== MessageTypes.REVOKED &&
          !isNotice(msg, this.host.logger) &&
          !isUnlistedContentless(msg, this.host.logger),
      );
      if (eligible.length === 0) {
        continue;
      }
      let contact: { id: { _serialized: string }; name?: string; pushname?: string };
      try {
        contact = await broadcast.getContact();
      } catch (error) {
        rethrowIfNavigation(this.host, error, since);
        if (this.host.isPageTransportError(error)) {
          this.host.reportIfPageTransportError(error, 'collectStatuses');
          throw new EngineTransportError('Transport died during collectStatuses');
        }
        throw error;
      }
      const contactSummary = {
        id: contact.id._serialized,
        ...(contact.name ? { name: contact.name } : {}),
        ...(contact.pushname ? { pushName: contact.pushname } : {}),
      };
      for (const msg of eligible) {
        const ts = new Date(msg.timestamp * 1000);
        // Reuse the same capped/limited/timeout-bounded inbound media download the live message path
        // uses (capInboundMediaFor), so a seeded status renders identically to one that arrived live.
        let media: IncomingMessage['media'];
        if (hasFile(msg)) {
          if (remainingMediaBudget <= 0) {
            media = declaredOnlyMedia(msg);
          } else {
            try {
              const capped = await this.host.capInboundMediaFor(msg, remainingMediaBudget, undefined, error =>
                endsPageRead(this.host, error, since),
              );
              if (capped) {
                media = capped;
                if (capped.data) {
                  remainingMediaBudget = Math.max(0, remainingMediaBudget - Buffer.byteLength(capped.data, 'base64'));
                }
              }
            } catch (error) {
              rethrowIfNavigation(this.host, error, since);
              if (this.host.isPageTransportError(error)) {
                this.host.reportIfPageTransportError(error, 'collectStatuses');
                throw new EngineTransportError('Transport died during collectStatuses');
              }
              this.host.logger.warn(`Failed to download media for status ${msg.id._serialized}: ${String(error)}`);
            }
          }
        }
        const kind = mapWwebjsMessageType(msg.type);
        const caption = wwebjsBody(msg);
        statuses.push({
          // `deleteStatus` takes this id as its revoke handle, so losing it to the rename makes a
          // listed status unactionable (#747). The contact id above is a Wid and is unaffected.
          id: readWid(msg.id) || '',
          contact: contactSummary,
          type: kind === 'image' || kind === 'video' || kind === 'voice' ? kind : 'text',
          ...(caption ? { caption } : {}),
          ...(media ? { media } : {}),
          timestamp: ts,
          expiresAt: new Date(ts.getTime() + 24 * 3_600_000),
        });
      }
    }
    return statuses;
  }

  /**
   * {@link reportPageDeath} for a status post, which also answers a post that a page reload cut short as
   * {@link PAGE_RELOADED_DURING_STATUS_POST} (see throwIfCutByReload). The death is reported first, as before.
   */
  private async postOnPage<T>(context: string, post: () => Promise<T>): Promise<T> {
    const since = navigationsSeen(this.host);
    try {
      return await reportPageDeath(this.host, context, post);
    } catch (error) {
      throwIfCutByReload(this.host, error, since, PAGE_RELOADED_DURING_STATUS_POST);
      throw error;
    }
  }

  async postTextStatus(text: string, options: StatusPostOptions): Promise<StatusResult> {
    this.ensureReadyToSend();
    this.refuseRecipients(options);
    const client = this.clientToSend();
    // whatsapp-web.js posts a text status by messaging status@broadcast with styling in `extra`
    // (Client.js maps options.extra → page extraOptions → sendStatusTextMsgAction in Utils.js).
    // backgroundColor is a #RRGGBB hex; font is the fontStyle index 0-7.
    // Non-idempotent: report a dead page and keep the 500 (a failure WhatsApp Web threw in the page
    // gains its reason). See reportPageDeath and postOnPage.
    const msg = await this.postOnPage('postTextStatus', () =>
      client.sendMessage('status@broadcast', text, {
        extra: {
          ...(options.backgroundColor !== undefined ? { backgroundColor: options.backgroundColor } : {}),
          ...(options.font !== undefined ? { fontStyle: options.font } : {}),
        },
      }),
    );
    return toStatusResult(msg);
  }

  async postImageStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.postMediaStatus(media, options, 'image/jpeg');
  }

  async postVideoStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.postMediaStatus(media, options, 'video/mp4');
  }

  async postVoiceStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    // `sendAudioAsVoice` is what makes the bubble a voice note rather than an audio file: it becomes
    // `isPtt` inside the page. The waveform is separate — whatsapp-web.js already generates one for
    // any audio going to status, so it appears either way, but only this flag changes the bubble.
    return this.postMediaStatus(media, options, 'audio/ogg; codecs=opus', { sendAudioAsVoice: true });
  }

  /** `fallbackType` labels a URL whose host serves a generic type, which WA Web would deliver as a document. */
  private async postMediaStatus(
    media: MediaInput,
    options: StatusPostOptions,
    fallbackType: string,
    extra?: { sendAudioAsVoice: true },
  ): Promise<StatusResult> {
    this.ensureReadyToSend();
    this.refuseRecipients(options);
    const messageMedia = await toMessageMedia(media, this.host.config.proxy?.url, { fallbackType });
    const client = this.clientToSend();
    // Non-idempotent: a replayed post would publish the status twice. See reportPageDeath and postOnPage.
    const msg = await this.postOnPage('postMediaStatus', () =>
      client.sendMessage('status@broadcast', messageMedia, {
        ...(options.caption !== undefined ? { caption: options.caption } : {}),
        ...extra,
      }),
    ).catch((error: unknown) => {
      noteVideoLoadTimeout(this.host, error, messageMedia.mimetype);
      throw error;
    });
    return toStatusResult(msg);
  }

  /**
   * whatsapp-web.js has no way to limit a status to a list, so one posted with `recipients` would reach the account's
   * whole status audience: people the caller meant to leave out. So would one meant for a group, which WhatsApp Web
   * cannot post. Refused, with nothing posted.
   */
  private refuseRecipients(options: StatusPostOptions): void {
    if (options.groupId !== undefined) {
      throw markNothingSent(
        new EngineNotSupportedError('postStatus(groupId: whatsapp-web.js cannot post a status to a group)'),
      );
    }
    if (!options.recipients?.length) return;
    throw markNothingSent(
      new EngineNotSupportedError(
        'postStatus(recipients: whatsapp-web.js cannot limit a status to a list of people, so leave them out)',
      ),
    );
  }

  async deleteStatus(statusId: string): Promise<void> {
    this.host.ensureReady();
    const since = navigationsSeen(this.host);
    // The page needs the function only for a status it holds and the account posted. For any other id the library
    // leaves before that, so its answers below stand on a page that cannot have the function.
    const missing = await missingBundledFunction(
      this.host,
      'deleteStatus',
      STATUS_REVOKE_ACTION,
      () => new EngineNotSupportedError('deleteStatus(no revoke action on this build)'),
    );
    const recorded = await readBeforeWrite(this.host, 'deleteStatus', () =>
      (this.client() as unknown as { pupPage: EvaluatePage }).pupPage.evaluate(recordStatusReceiversInPage, statusId),
    );
    if (!recorded) {
      throwIfNavigatedSince(this.host, since);
      throw new EngineNotSupportedError('deleteStatus(no record of receivers on this build)');
    }
    // Revokes the caller's own status post. revokeStatusMessage resolves the message by id and
    // throws if it isn't fromMe/isn't a status — the statusId returned by postText/Image/VideoStatus
    // (msg.id._serialized) is the id it expects. That refusal arrives as a bare page-side string,
    // so a contact's status id (which GET /status lists) was an opaque 500; it is a 403. An id that
    // resolves to no message returns silently, which keeps the documented idempotent 200. Caught
    // outside withPage so a dead page still answers 503 first.
    let result: unknown;
    try {
      result = await withPageWrite(this.host, 'deleteStatus', () => this.client().revokeStatusMessage(statusId));
    } catch (error) {
      if (typeof error === 'string' && error.startsWith('Invalid usage!')) {
        throw new EngineRefusedError("Only the account's own statuses can be deleted");
      }
      throw missing ?? error;
    }
    // A document a reload has just opened holds no status yet either: that is the retryable 409.
    if (result === undefined) throwIfNavigatedSince(this.host, since);
    // The page resolves a revoke that failed too, with an ERROR_ code in place of 'OK'. It may have gone out before it
    // failed, and a repeat converges, so it is the retryable 503.
    if (typeof result === 'string' && result.startsWith('ERROR')) {
      throw new EngineTransportError(`WhatsApp Web did not complete the status deletion (${result})`);
    }
  }
}
