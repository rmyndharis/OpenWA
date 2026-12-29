import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Readable } from 'stream';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { StatusStoreService } from '../status-store/status-store.service';
import { StorageService, isMissingObjectError } from '../../common/storage/storage.service';
import type { Status, StatusResult, StatusPostOptions } from '../../engine/interfaces/whatsapp-engine.interface';
import { assertBase64WithinMediaCap, resolveMediaBody, stripBase64DataUri } from '../message/media-cap.util';
import { HookManager, applySendingGate } from '../../core/hooks';
import {
  SendPacingService,
  countsTowardSendBreaker,
  neverWentOut,
  type SettleAdmission,
} from '../message/send-pacing.service';
import { clientFacingSsrfError } from '../../common/media/client-facing-ssrf-error';
import { isMediaUrl } from '../../common/media/media-url';
import { createLogger } from '../../common/services/logger.service';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { markNothingSent, provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { markEngineSendFailure } from '../../common/errors/engine-send-failure';
import { handOverSend } from '../message/idempotency/run-idempotent-send';

/** Stored status media is only ever an image, a video or a voice note; a sender-declared mimetype
 * outside that is served as inert octet-stream so the media endpoint can't be turned into active
 * content (HTML/JS) on the API origin. Audio belongs here because a voice status is a first-class
 * status type — without it the dashboard's audio player is handed an octet-stream it cannot play.
 * `image/svg+xml` is excluded despite the image/ prefix: SVG is scriptable, so serving it with its
 * declared Content-Type would make the endpoint stored-XSS material — same exclusion the chat-media
 * path applies. The stored mimetype is engine-reported verbatim, so only its essence (the part before
 * any `;`, trimmed and lowercased) is checked and served, and it must be a single well-formed type:
 * a parameter list or a comma-joined second type could otherwise make a browser read the header as
 * something else. */
const SAFE_STATUS_MIMETYPE = /^(image|video|audio)\/[a-z0-9][a-z0-9.+-]*$/;

// The padding and its trailing whitespace are one optional group: a bare `=*\s*` after a class that
// also matches whitespace let a long whitespace run followed by any other character backtrack
// quadratically, and one request of padded spaces held the event loop for minutes.
const BASE64_TEXT = /^[A-Za-z0-9+/_\-\s]*(?:=+\s*)?$/;

/**
 * Whether a string matching BASE64_TEXT decodes to at least one byte (at least two base64 data
 * characters, ignoring whitespace and padding). Runs in O(n) with no allocation.
 */
function hasBase64Bytes(data: string): boolean {
  let digits = 0;
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i);
    if (
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47 ||
      code === 45 ||
      code === 95
    ) {
      if (++digits >= 2) return true;
    }
  }
  return false;
}

/** What the gate let through, and the settle of its pacing admission. */
interface GatedPost<T> {
  gated: T;
  settle?: SettleAdmission;
}

@Injectable()
export class StatusService {
  private readonly logger = createLogger('StatusService');
  // HookManager comes from the @Global() HooksModule, StorageService from the @Global()
  // StorageModule — neither needs a module import here.
  constructor(
    private readonly engines: EngineRegistry,
    private readonly hookManager: HookManager,
    private readonly store: StatusStoreService,
    private readonly storageService: StorageService,
    private readonly pacing: SendPacingService,
  ) {}

  /**
   * A status post is content published from the account, so it goes through the same
   * `message:sending` moderation gate as a chat send. `source` distinguishes it from MessageService
   * for plugins that only want to police one of the two.
   *
   * Note for plugin authors: `input` here is NOT a send DTO — it carries no `chatId`. Text posts
   * receive `{ text, options }` and media posts `{ media: { mimetype, data }, options }`.
   *
   * `guard` checks what the gate returned, before the post is on its way to the engine.
   */
  private async gate<T extends object>(
    sessionId: string,
    type: string,
    input: T,
    guard: (gated: T) => T = gated => gated,
  ): Promise<GatedPost<T>> {
    // Pacing first, for the same reason as the chat path: a post the policy forbids is never offered
    // to plugins. A status post is published to the account's contacts, so it counts as outbound
    // traffic even though it addresses no single chat. Any pre-handover failure (including transient
    // DB errors during pacing) proves nothing reached WhatsApp, so idempotency keys are released.
    let settle: SettleAdmission | undefined;
    try {
      settle = await this.pacing.assertSendAllowed(sessionId);
      const gated = guard(await applySendingGate(this.hookManager, sessionId, type, input, 'StatusService'));
      return { gated, settle };
    } catch (error) {
      settle?.();
      throw markNothingSent(error);
    }
  }

  /** The gate of a media post: its media passes guardGatedMedia again. */
  private gateMedia(
    sessionId: string,
    type: string,
    input: { media: { mimetype: string; data: string }; options: StatusPostOptions },
  ): Promise<GatedPost<typeof input>> {
    return this.gate(sessionId, type, input, gated => ({ ...gated, media: this.guardGatedMedia(gated.media) }));
  }

  /**
   * Re-apply the media guards to whatever the gate returned. A plugin may rewrite `media.data`, and
   * a rewritten payload has to clear the same data-URI, url and size checks as the original — this is
   * what the chat path gets for free by gating first and calling buildMediaInput afterwards
   * (`message.service.ts`). Here the size guard runs before the gate too, so a plugin cannot use a
   * rewrite to slip past `MEDIA_DOWNLOAD_MAX_BYTES`.
   */
  private guardGatedMedia(media: unknown): { mimetype: string; data: string } {
    if (typeof media !== 'object' || media === null || Array.isArray(media)) {
      throw new BadRequestException('media must be an object with non-empty mimetype and string data');
    }
    const proto = Object.getPrototypeOf(media) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      throw new BadRequestException('media must be an object with non-empty mimetype and string data');
    }
    const candidate = media as { mimetype?: unknown; data?: unknown };
    if (typeof candidate.mimetype !== 'string' || !candidate.mimetype.trim() || typeof candidate.data !== 'string') {
      throw new BadRequestException('media must be an object with non-empty mimetype and string data');
    }
    // `data` carries either a URL or base64: the two are indistinguishable once merged into one
    // field. Both helpers are safe over either form: stripping a data-URI prefix leaves a URL
    // untouched, and the decoded-byte cap on a URL-length string is trivially satisfied.
    const data = stripBase64DataUri(candidate.data) ?? candidate.data;
    // Both engines fetch only an http(s) URL and decode anything else as base64, so a value with another
    // scheme, or with a character base64 does not use (a path with an extension), would be posted as
    // noise. A path made only of base64 characters cannot be told apart from base64 and is sent as such.
    // Whitespace-only or empty base64 decodes to zero bytes and is rejected here too.
    if (!isMediaUrl(data) && (!BASE64_TEXT.test(data) || !hasBase64Bytes(data))) {
      throw new BadRequestException('media must be an absolute http(s) URL or base64');
    }
    assertBase64WithinMediaCap(data);
    return { mimetype: candidate.mimetype.trim(), data };
  }

  // Reads come from the store (StatusStoreService ingests status broadcasts as they arrive, plus a
  // best-effort seed on connect), not the engine — Baileys never implemented
  // `getContactStatuses`/`getContactStatus`, so both engines now answer reads identically from the
  // same 24h-TTL store.
  async getStatuses(sessionId: string): Promise<Status[]> {
    return this.store.list(sessionId);
  }

  async getContactStatus(sessionId: string, contactId: string): Promise<Status[]> {
    return this.store.listByContact(sessionId, contactId);
  }

  /** Opens the stored file as a stream, so a large video is never held in memory whole. */
  async getStatusMedia(
    sessionId: string,
    statusId: string,
  ): Promise<{ stream: Readable; size?: number; mimetype: string }> {
    const media = await this.store.getMedia(sessionId, statusId);
    if (!media) {
      throw new NotFoundException('Status media not found or expired');
    }
    try {
      // A missing or unreadable file rejects here, before anything is answered.
      const { stream, size } = await this.storageService.openFile(media.path);
      // MIME types are case-insensitive, and a browser treats `image/SVG+XML` exactly as it treats
      // `image/svg+xml`: the check runs on the normalized essence, and that is what gets served.
      const essence = media.mimetype.split(';')[0].trim().toLowerCase();
      const mimetype =
        SAFE_STATUS_MIMETYPE.test(essence) && essence !== 'image/svg+xml' ? essence : 'application/octet-stream';
      return { stream, size, mimetype };
    } catch (error) {
      // The row outlived its file: purgeExpired (or a concurrent delete) removed it between the
      // DB read and this read. That's "gone", not a server fault — surface a 404. The helper covers
      // both backends: the local ENOENT and the codeless NoSuchKey/NotFound an S3 miss raises.
      if (isMissingObjectError(error)) {
        throw new NotFoundException('Status media not found or expired');
      }
      throw error;
    }
  }

  /**
   * Report the engine post's outcome to the pacing breaker, exactly as the chat send path does
   * (message.service failSend/persistSentState): the engine was asked, so a refusal counts toward
   * the failure streak and an accept resets it. The pre-engine pacing/plugin gate runs OUTSIDE this
   * wrapper, so a policy refusal never feeds the breaker — and neither do the client-fault checks
   * the adapters run inside the call (Baileys refuses a status with no recipients, a media URL can
   * be SSRF-blocked): those say nothing about the account's standing. See countsTowardSendBreaker.
   * A media URL the SSRF guard refused leaves as the caller's 400, not as the guard's own error.
   */
  private async recordedPost(
    sessionId: string,
    kind: string,
    settle: SettleAdmission | undefined,
    post: () => Promise<StatusResult>,
  ): Promise<StatusResult> {
    try {
      return await this.pacing.handOver(sessionId, () => this.askEngine(sessionId, kind, post));
    } catch (error) {
      if (neverWentOut(error)) settle?.();
      throw error;
    }
  }

  private async askEngine(sessionId: string, kind: string, post: () => Promise<StatusResult>): Promise<StatusResult> {
    await handOverSend();
    try {
      const result = await post();
      this.pacing.recordSendSuccess(sessionId);
      return result;
    } catch (error) {
      if (countsTowardSendBreaker(error)) {
        this.pacing.recordSendFailure(sessionId);
        // The same classification picks the failures worth a log line. Otherwise an engine-side failure
        // leaves only Nest's generic `[ExceptionsHandler]` line, with no session to correlate it with.
        this.logger.warn(`Status post failed in the engine (${kind})`, {
          sessionId,
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          ...(error instanceof Error && error.cause instanceof Error ? { cause: error.cause.message } : {}),
        });
      }
      const out = clientFacingSsrfError(error);
      throw provesNothingSent(out) || out instanceof EngineNotSupportedError ? out : markEngineSendFailure(out);
    }
  }

  async postTextStatus(sessionId: string, text: string, options: StatusPostOptions): Promise<StatusResult> {
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    const { gated, settle } = await this.gate(sessionId, 'status-text', { text, options });
    return this.recordedPost(sessionId, 'text', settle, () => engine.postTextStatus(gated.text, gated.options));
  }

  async postImageStatus(
    sessionId: string,
    media: { url?: string; base64?: string; mimetype?: string } | undefined,
    options: StatusPostOptions,
  ): Promise<StatusResult> {
    const payload = resolveMediaBody(media, { fallbackMimetype: 'image/jpeg' });
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    const { gated, settle } = await this.gateMedia(sessionId, 'status-image', { media: payload, options });
    return this.recordedPost(sessionId, 'image', settle, () => engine.postImageStatus(gated.media, gated.options));
  }

  async postVideoStatus(
    sessionId: string,
    media: { url?: string; base64?: string; mimetype?: string } | undefined,
    options: StatusPostOptions,
  ): Promise<StatusResult> {
    const payload = resolveMediaBody(media, { fallbackMimetype: 'video/mp4' });
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    const { gated, settle } = await this.gateMedia(sessionId, 'status-video', { media: payload, options });
    return this.recordedPost(sessionId, 'video', settle, () => engine.postVideoStatus(gated.media, gated.options));
  }

  /**
   * Post an audio status as a voice note.
   *
   * The mimetype defaults to Ogg/Opus because that is the only thing WhatsApp plays as a status
   * voice note, and neither engine transcodes — the media conversion endpoints produce it. A caller
   * that supplies another type is taken at its word; the result is an unplayable bubble, exactly as
   * it is for a voice message.
   *
   * There is no caption: WhatsApp has nowhere to render one on a status voice note.
   */
  async postVoiceStatus(
    sessionId: string,
    media: { url?: string; base64?: string; mimetype?: string } | undefined,
    options: StatusPostOptions,
  ): Promise<StatusResult> {
    const payload = resolveMediaBody(media, { fallbackMimetype: 'audio/ogg; codecs=opus' });
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    const { gated, settle } = await this.gateMedia(sessionId, 'status-voice', { media: payload, options });
    return this.recordedPost(sessionId, 'voice', settle, () => engine.postVoiceStatus(gated.media, gated.options));
  }

  async deleteStatus(sessionId: string, statusId: string): Promise<void> {
    const engine = this.engines.require(
      sessionId,
      () => new NotFoundException(`Session ${sessionId} not found or not connected`),
    );
    return engine.deleteStatus(statusId);
  }
}
