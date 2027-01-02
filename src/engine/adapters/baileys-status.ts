import type { AnyMessageContent, WAMessage, WASocket } from '@whiskeysockets/baileys';
import { MediaInput, StatusPostOptions, StatusResult } from '../interfaces/whatsapp-engine.interface';
import { BadRequestException } from '@nestjs/common';
import {
  CONNECTION_LOST_DURING_STATUS_POST,
  CONNECTION_LOST_DURING_STATUS_REVOKE,
  assertReadableImage,
  failureAfterSwap,
  mapSendRefusal,
  resolveMediaBuffer,
  uploadBeforeRelay,
} from './baileys-messaging';
import { describeAudio, describeVideo } from './baileys-audio-probe';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { markNothingSent } from '../../common/errors/engine-not-sent.error';
import { chatKind } from '../identity/wa-id';
import { assertBuildableId } from './baileys-identity-query';
import { BAILEYS_QUERY_BUDGET_MS, acceptedByWhatsApp, listenForAnswer } from './baileys-query-deadline';

/** How long WhatsApp keeps a status up. */
const STATUS_TTL_MS = 24 * 3_600_000;

/**
 * Status-domain operations extracted from BaileysAdapter. The adapter keeps the public
 * methods as thin forwarders and injects this narrow host surface via closures, so the
 * delegate never touches lifecycle state directly.
 */
export interface BaileysStatusHost {
  /** This session's egress proxy URL (snapshotted at session start), or undefined when direct. */
  sessionProxyUrl(): string | undefined;
  ensureReady(): void;
  /** Post-ensureReady socket handle — call host.ensureReady() first. */
  getSocket(): WASocket;
  /** The live socket or null, read without a readiness check: null once a stop or logout tore it down. */
  getSocketOrNull(): WASocket | null;
  toEngineJid(jid: string): string;
  normalizedSelfJid(): string;
  /** Baileys timestamps are `number | Long`; normalize to unix seconds. */
  toUnixSeconds(ts: number | string | { toNumber(): number } | null | undefined): number;
  /** Record the id of a message this session just sent, so its library echo is recognised as ours. */
  rememberOwnSend(id: string | null | undefined): void;
  /** An id for a change that is about to go out, recorded so that its library echo and its receipts are skipped. */
  newChangeId(): Promise<string>;
  /** Give this status to nobody any more, unless its deletion fails (see BaileysResendGuard.withdraw). */
  withdraw?(id: string, deletion: Promise<unknown>): void;
}

/** A status posted here, or its deletion: whom it went to, and what it says, which a deleted status no longer does. */
export interface PostedStatus {
  readonly jids: string[];
  /** The group a group status went to. It names nobody in `jids`: whoever is in the group may have it. */
  readonly group?: string;
  message?: WAMessage['message'];
}

export class BaileysStatus {
  /** Each status posted here and each deletion of one, for as long as a status is up, oldest first. */
  private readonly audiences = new Map<string, PostedStatus & { expiresAt: number }>();

  constructor(
    private readonly host: BaileysStatusHost,
    private readonly queryBudgetMs: number = BAILEYS_QUERY_BUDGET_MS,
  ) {}

  /**
   * Post-ensureReady socket handle. Read before the write, so its 409 (the socket torn down, or
   * replaced since `expected` was read) carries markNothingSent.
   */
  private sock(expected?: WASocket): WASocket {
    let socket: WASocket;
    try {
      this.host.ensureReady();
      socket = this.host.getSocket();
    } catch (error) {
      throw markNothingSent(error);
    }
    if (expected && socket !== expected) throw markNothingSent(new EngineNotReadyError());
    return socket;
  }

  /**
   * Send to `status@broadcast`, or to a group as a group status. A send that fails after a stop or logout has torn its
   * socket down is not ready (409), as a chat send is, and says what `lost` says about the post or the revoke, unless
   * the failure proves the write was never reached; a failure on a socket still in place propagates. A proxied
   * session's media upload gets a deadline, as a chat send's does (BaileysMessaging.uploadTimeoutMs).
   */
  private async sendStatus(
    content: AnyMessageContent,
    { jids, group }: PostedStatus,
    options: Parameters<WASocket['sendMessage']>[2],
    expected?: WASocket,
    lost = CONNECTION_LOST_DURING_STATUS_POST,
  ): Promise<WAMessage | undefined> {
    const sock = this.sock(expected);
    const deadline = this.host.sessionProxyUrl() ? { mediaUploadTimeoutMs: BAILEYS_QUERY_BUDGET_MS } : {};
    // The library takes this option and its type does not list it, so it goes through a variable.
    const sendOptions = {
      ...options,
      ...(group ? { groupStatus: true } : { statusJidList: jids }),
      ...deadline,
      upload: uploadBeforeRelay(sock),
    };
    try {
      return await sock.sendMessage(group ?? 'status@broadcast', content, sendOptions);
    } catch (error) {
      // As a chat send: the write may already be on the wire, unless the failure proves it was never reached.
      const mapped = mapSendRefusal(error);
      throw this.host.getSocketOrNull() === sock ? mapped : failureAfterSwap(error, mapped, lost);
    }
  }

  postTextStatus(text: string, options: StatusPostOptions): Promise<StatusResult> {
    // `linkPreview: null` is Baileys' explicit "no preview": with the key absent it runs its own
    // generator (link-preview-js, unfixed SSRF advisory) on any URL in the status text.
    return this.postStatus({ text, linkPreview: null }, options);
  }

  postImageStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.postMediaStatus('image', media, options);
  }

  postVideoStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.postMediaStatus('video', media, options);
  }

  postVoiceStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.postMediaStatus('voice', media, options);
  }

  private async postMediaStatus(
    kind: 'image' | 'video' | 'voice',
    media: MediaInput,
    options: StatusPostOptions,
  ): Promise<StatusResult> {
    const socket = this.sock();
    // Before the media is fetched or probed: a status that cannot be posted costs neither.
    this.audienceOf(options);
    // The kind's default labels a URL whose host serves a generic type, rather than octet-stream.
    const fallbackType = kind === 'image' ? 'image/jpeg' : kind === 'video' ? 'video/mp4' : 'audio/ogg; codecs=opus';
    const { data, mimetype } = await resolveMediaBuffer(media, this.host.sessionProxyUrl(), fallbackType);
    if (kind === 'image') {
      await assertReadableImage(data);
    }
    // A voice status carries no caption: WhatsApp has nowhere to render one on a status voice note,
    // and `ptt` is what makes it a voice note rather than an audio file. Baileys reads that same flag
    // to decide a status may take a background colour, so the colour `postStatus` already forwards
    // applies here for free.
    const content: AnyMessageContent =
      kind === 'image'
        ? { image: data, caption: options.caption, mimetype }
        : kind === 'video'
          ? { video: data, caption: options.caption, mimetype, ...(await describeVideo(data)) }
          : { audio: data, mimetype, ptt: true, ...(await describeAudio(data, true)) };
    return this.postStatus(content, options, socket);
  }

  /**
   * Baileys posts to exactly the statusJidList allow-list, so a status without recipients is a client error. So is one
   * that names a malformed recipient: each goes, as written, into the query for the devices the status is sent to.
   * A group status goes to its group instead, and naming people as well would promise a limit it does not have.
   */
  private audienceOf(options: StatusPostOptions): Pick<PostedStatus, 'jids' | 'group'> {
    if (options.groupId !== undefined) {
      if (options.recipients?.length) {
        throw markNothingSent(
          new BadRequestException('a status goes either to recipients or to a groupId, not to both'),
        );
      }
      // Checked here too: a plugin can rewrite the options after the request was validated.
      if (chatKind(options.groupId) !== 'group') {
        throw markNothingSent(new BadRequestException('groupId must be a group id (<id>@g.us)'));
      }
      assertBuildableId(options.groupId);
      return { jids: [], group: this.host.toEngineJid(options.groupId) };
    }
    if (!options.recipients?.length) {
      throw markNothingSent(new BadRequestException('recipients is required to post a status on the Baileys engine'));
    }
    options.recipients.forEach(recipient => assertBuildableId(recipient));
    return { jids: options.recipients.map(recipient => this.host.toEngineJid(recipient)) };
  }

  /**
   * Revoke a status, once WhatsApp accepted it. Unlike deleteMessage, status messages are NOT persisted, so the
   * revoke key must be constructed from statusId alone (no messageStore lookup). The participant is the
   * engine-dialect self JID (`<me>@s.whatsapp.net`). Only posting was tried on a live account, not this revoke.
   *
   * Baileys sends a status stanza, the revoke included, to exactly its `statusJidList`: without one
   * the revoke reaches nobody, yet the send resolves and the status stays up for every viewer. Only
   * the recipients of a status this adapter posted are known, so any other id is refused.
   */
  async deleteStatus(statusId: string): Promise<void> {
    this.host.ensureReady();
    const audience = this.posted(statusId);
    if (!audience || audience.message?.protocolMessage) {
      throw new EngineRefusedError(
        `status ${statusId} was not posted by this session in the last 24 hours, so its recipients are ` +
          'unknown and the revoke cannot be addressed to them',
      );
    }
    const messageId = await this.host.newChangeId();
    const sock = this.sock();
    const answer = listenForAnswer(sock, messageId);
    const deletion = this.sendStatus(
      {
        delete: {
          remoteJid: audience.group ?? 'status@broadcast',
          fromMe: true,
          id: statusId,
          participant: this.host.toEngineJid(this.host.normalizedSelfJid()),
        },
      },
      audience,
      { messageId },
      sock,
      CONNECTION_LOST_DURING_STATUS_REVOKE,
    ).then(sent => {
      this.keep(messageId, audience, sent?.message);
      return acceptedByWhatsApp(answer, this.queryBudgetMs, 'the status deletion', () =>
        this.host.getSocketOrNull() === sock
          ? undefined
          : new EngineNotReadyError(CONNECTION_LOST_DURING_STATUS_REVOKE),
      );
    });
    this.host.withdraw?.(statusId, deletion);
    await deletion;
    delete audience.message;
  }

  /**
   * Post a status (story) to a group, or to `status@broadcast` with a denormalized `statusJidList` (the allow-list of
   * neutral recipients folded back to the engine dialect). Image/video variants route through here too.
   * The outbound status echo is NOT persisted: status isn't a chat message (its id is recorded below
   * so handleMessagesUpsert skips the `type:'append'` echo as ours).
   */
  private async postStatus(
    content: AnyMessageContent,
    options: StatusPostOptions,
    expected?: WASocket,
  ): Promise<StatusResult> {
    const socket = this.sock(expected);
    // Baileys posts to exactly the statusJidList allow-list, so unlike whatsapp-web.js (which
    // broadcasts) an absent/empty recipients list would publish to nobody — reject it as a client
    // error here rather than send a status no contact can see.
    const audience = this.audienceOf(options);
    // A send resolves once it is written, and WhatsApp can turn a group status down after that: the group may not allow
    // it, or the stanza may not be to its liking. Its answer is waited for, so that a 201 means it was accepted.
    const messageId = audience.group ? await this.host.newChangeId() : undefined;
    const answer = messageId ? listenForAnswer(socket, messageId) : undefined;
    const sent = await this.sendStatus(
      content,
      audience,
      {
        ...(messageId && { messageId }),
        backgroundColor: options.backgroundColor,
        font: options.font,
      },
      socket,
    );
    this.host.rememberOwnSend(sent?.key?.id);
    if (sent?.key?.id) this.keep(sent.key.id, audience, sent.message);
    if (answer) {
      try {
        await acceptedByWhatsApp(answer, this.queryBudgetMs, 'the group status', () =>
          this.host.getSocketOrNull() === socket
            ? undefined
            : new EngineNotReadyError(CONNECTION_LOST_DURING_STATUS_POST),
        );
      } catch (error) {
        if (error instanceof EngineRefusedError || error instanceof EngineThrottledError) {
          if (sent?.key?.id) this.audiences.delete(sent.key.id);
          throw markNothingSent(error);
        }
        throw error;
      }
    }
    return this.toStatusResult(sent);
  }

  private keep(id: string, audience: PostedStatus, message: WAMessage['message']): void {
    const now = Date.now();
    for (const [oldest, { expiresAt }] of this.audiences) {
      if (expiresAt > now) break;
      this.audiences.delete(oldest);
    }
    this.audiences.set(id, { ...audience, message, expiresAt: now + STATUS_TTL_MS });
  }

  /** What was posted here under this id, a status or the deletion of one, for as long as a status is up. */
  posted(id: string): PostedStatus | undefined {
    const audience = this.audiences.get(id);
    return audience && audience.expiresAt > Date.now() ? audience : undefined;
  }

  /** Shape a Baileys send result into a StatusResult; expiresAt is timestamp + 24h (WhatsApp status TTL). */
  private toStatusResult(sent: WAMessage | undefined): StatusResult {
    const ts = sent?.messageTimestamp ? new Date(this.host.toUnixSeconds(sent.messageTimestamp) * 1000) : new Date();
    return {
      statusId: sent?.key?.id ?? '',
      timestamp: ts,
      expiresAt: new Date(ts.getTime() + STATUS_TTL_MS),
    };
  }
}
