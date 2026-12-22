import type { WACallEvent } from '@whiskeysockets/baileys';
import type { CallOutcome, IncomingCallEvent } from '../interfaces/whatsapp-engine.interface';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { CallNotFoundError } from '../../common/errors/call-not-found.error';
import { BAILEYS_QUERY_BUDGET_MS, withQueryDeadline } from './baileys-query-deadline';
import type { BaileysEventsHost } from './baileys-event-types';
import { queryLidPhone } from './baileys-identity-query';
import { canBePhoneNumber, parseWaId, userPart } from '../identity/wa-id';

/**
 * The call statuses that mean something to a consumer. Everything else Baileys emits (`ringing`,
 * `preaccept`, `transport`, `relaylatency`) is transport chatter, and `terminate` is ambiguous
 * (see reportCallOutcome), so neither is mapped.
 */
const CALL_OUTCOMES: Readonly<Partial<Record<string, CallOutcome>>> = {
  accept: 'accepted',
  reject: 'rejected',
  timeout: 'missed',
};

export interface LiveCallHandle {
  callFrom: string;
  expiresAt: number;
  from: string;
  /** The number the offer gave for the caller. Not confirmed, so only used to know another tag of the same call. */
  offeredPhone?: string;
  isVideo: boolean;
  isGroup: boolean;
}

/**
 * Every teardown clears the live-call map; counting those clears lets a reject in flight tell that its
 * connection was torn down meanwhile.
 */
export class LiveCallMap<V> extends Map<string, V> {
  clears = 0;

  override clear(): void {
    this.clears++;
    super.clear();
  }
}

/** A rejection awaiting WhatsApp: the handle it took out of the live calls, and the teardowns seen when it began. */
interface CallRejection {
  entry: LiveCallHandle;
  clears: number;
  /** A `terminate` for the call arrived meanwhile: the call is over, whatever the attempt turns out to be. */
  ended: boolean;
}

/**
 * Incoming-call lifecycle handling and live-call cache behind `rejectCall` for BaileysEvents.
 */
export class BaileysCallEvents {
  /**
   * How long a received call's handle stays rejectable. Calls ring for roughly a minute, so
   * two minutes covers the ringing window with margin without pinning dead calls for long.
   */
  private static readonly LIVE_CALL_TTL_MS = 2 * 60_000;

  /**
   * Live incoming calls by call id, holding the raw `from` JID sock.rejectCall() needs: the
   * call event is long gone by the time a reject arrives, so it must be cached at event time.
   * Readonly reference, owned here; the adapter's lifecycle clears it on teardown.
   */
  readonly liveCalls = new LiveCallMap<LiveCallHandle>();

  /**
   * Calls whose rejection is pending. The handle is out of liveCalls meanwhile, so it cannot be rejected
   * twice, yet a signal that ends the call still finds it here and publishes its outcome. A signal that
   * publishes an outcome of its own (accept, reject, timeout), a ring of another call under the id and a
   * teardown make the rejection stale. A `terminate`, or another tag of the same call, does not: WhatsApp may
   * send the terminate that follows our own rejection before it acknowledges it.
   */
  private readonly rejections = new Map<string, CallRejection>();

  constructor(private readonly host: BaileysEventsHost) {}

  /**
   * Baileys `call` events carry the whole call lifecycle; only the `offer` status is a NEW incoming
   * call (ringing/preaccept/timeout/reject/accept/terminate are progress and hang-up updates and
   * are skipped). Offline-replayed offers (missed-while-disconnected) and the account's own
   * outgoing calls are skipped too. The raw `from` JID is cached keyed by call id because
   * sock.rejectCall() needs it verbatim later, when the event itself is long gone.
   */
  handleCallEvents(calls: WACallEvent[]): void {
    for (const call of Array.isArray(calls) ? calls : []) {
      if (!call || !call.id || !call.from) {
        continue;
      }
      // An ended call takes its own path and returns. It must never fall through to the offer
      // handling below: a declined call arriving there would be published as a fresh incoming call
      // and, with auto-reject enabled, answered as one.
      if (call.status !== 'offer') {
        this.reportCallOutcome(call);
        continue;
      }
      // Baileys replays offers for calls missed while disconnected with offline: true
      // (Socket/messages-recv.js `offline: !!attrs.offline`; WACallEvent.offline is
      // non-optional). Those calls are long dead: emitting call.received (and, with
      // autoRejectCalls, rejecting a stale call) would be wrong, so drop them before caching.
      if (call.offline) {
        continue;
      }
      // WACallEvent has no fromMe flag, but WhatsApp can relay the account's own outgoing-call
      // signaling; skip a call whose caller is ourselves (the wwjs adapter's call.fromMe
      // guard). Null-safe: with no socket user there is no own id to compare, so nothing is skipped.
      const caller = this.callerOf(call);
      const from = this.publishedId(caller);
      const selfJid = this.host.normalizedSelfJid();
      if (selfJid && from === this.host.toNeutralJid(selfJid)) continue;
      // A rejection goes to the caller's device where `from` names one of the same caller, to the caller otherwise.
      const callFrom = this.publishedId(call.from) === from ? call.from : caller;
      const offeredPhone = call.callerPn ? this.host.toNeutralJid(call.callerPn) : undefined;
      const isSameCaller = (entry: LiveCallHandle) =>
        entry.callFrom === callFrom ||
        [this.publishedId(entry.from), entry.offeredPhone].some(id => id && (id === from || id === offeredPhone));
      const live = this.liveCalls.get(call.id);
      // Baileys maps both the `offer` and `offer_notice` wire tags onto status 'offer' carrying the
      // same call-id, so a single call can reach this loop more than once. Cache first and emit
      // only for an id not already live, otherwise one call surfaces as several `call.received`
      // events.
      const published = {
        // The number may have been learned since the first tag of this call: it keeps the id it was announced with.
        from: live && isSameCaller(live) ? live.from : from,
        isVideo: call.isVideo === true,
        isGroup: call.isGroup === true,
      };
      // Offer and offer_notice carry one call id, so another tag of the call being rejected is neither a new
      // ring nor another call: it must not put the handle back or announce the call a second time. Its caller
      // may be spelled as a lid on one tag and as a phone number on the next, so the published identity counts too.
      const rejection = this.rejections.get(call.id);
      if (rejection && this.isPending(call.id, rejection) && isSameCaller(rejection.entry)) {
        continue;
      }
      const known = live && isSameCaller(live) ? live.offeredPhone : undefined;
      if (!this.cacheLiveCall(call.id, callFrom, { ...published, offeredPhone: offeredPhone ?? known })) {
        continue;
      }
      if (call.callerPn && parseWaId(caller).kind === 'lid')
        void this.learnPhone(this.host.toNeutralJid(caller), call.callerPn);
      const payload: IncomingCallEvent = {
        callId: call.id,
        ...published,
        // The event carries a real Date; fall back to receipt time when absent/unparseable.
        timestamp:
          call.date instanceof Date && !Number.isNaN(call.date.getTime())
            ? Math.floor(call.date.getTime() / 1000)
            : Math.floor(Date.now() / 1000),
      };
      this.host.getOnCall()?.(payload);
    }
  }

  /**
   * Reject a currently-ringing call. The entry is evicted before the attempt, so a rejected call does not
   * become rejectable again. A signal that publishes its own outcome meanwhile makes this attempt stale; a
   * stale attempt publishes nothing. Otherwise a success publishes `rejected`, a `terminate` that arrived
   * first included. A failed attempt leaves the call ringing, so its entry is put back for a retry, unless
   * something ended the call meanwhile (any signal, a `terminate`, another call under the id, a teardown).
   * An unknown id or an expired entry maps to CallNotFoundError (HTTP 404).
   * A failure of the library's rejectCall() itself propagates as-is.
   */
  async rejectCall(callId: string): Promise<void> {
    const entry = this.liveCalls.get(callId);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.liveCalls.delete(callId);
      throw new CallNotFoundError(callId);
    }
    const sock = this.host.getSocketOrNull();
    if (!sock) {
      throw new EngineNotReadyError('Cannot reject a call before the engine is initialized.');
    }
    this.liveCalls.delete(callId);
    const rejection: CallRejection = { entry, clears: this.liveCalls.clears, ended: false };
    this.rejections.set(callId, rejection);
    let current: boolean;
    try {
      await withQueryDeadline(
        sock.rejectCall(callId, entry.callFrom),
        BAILEYS_QUERY_BUDGET_MS,
        'WhatsApp did not confirm the call rejection in time',
      );
      current = this.isPending(callId, rejection);
    } catch (err) {
      if (
        !rejection.ended &&
        this.isPending(callId, rejection) &&
        !this.liveCalls.has(callId) &&
        entry.expiresAt > Date.now()
      ) {
        this.liveCalls.set(callId, entry);
      }
      throw err;
    } finally {
      if (this.rejections.get(callId) === rejection) this.rejections.delete(callId);
    }
    if (!current) return;
    // A rejection made HERE produces no inbound `reject` signal to observe, so without this the
    // one outcome the caller definitely knows about (the one they asked for) was the only one
    // never published. Emitted only after the socket accepted it, and the entry is already evicted,
    // so a server echo arriving later cannot publish a second time.
    this.host.getOnCallOutcome()?.({
      callId,
      from: entry.from,
      outcome: 'rejected',
      isVideo: entry.isVideo,
      isGroup: entry.isGroup,
      timestamp: Math.floor(Date.now() / 1000),
    });
  }

  /**
   * Publish the end of a ringing call.
   *
   * Only the three statuses that mean something to a consumer are mapped. WhatsApp also sends
   * `ringing`, `preaccept`, `transport` and `relaylatency` (transport-level chatter with no
   * user-visible meaning) and `terminate`, which covers both a caller hanging up before the call
   * was answered and either side ending an answered one, with nothing in the event to tell them
   * apart. Publishing `terminate` as an outcome would therefore be wrong roughly half the time.
   *
   * The cached live-call handle is dropped here rather than left to expire: the call is over, and a
   * `rejectCall` arriving afterwards should report not-found instead of acting on a dead call.
   */
  private reportCallOutcome(call: WACallEvent): void {
    // `terminate` publishes no outcome (see above) but DOES end the call: drop the handle so a
    // rejectCall arriving afterwards reports not-found instead of acting on a dead call. A rejection
    // already pending keeps its right to report its own success (see rejectCall). The other
    // unmapped statuses (ringing/preaccept/transport/relaylatency) are chatter on a call that is
    // still live and must stay rejectable.
    if (call.status === 'terminate') {
      const rejection = this.rejections.get(call.id);
      if (rejection) rejection.ended = true;
      this.liveCalls.delete(call.id);
      return;
    }
    const outcome = CALL_OUTCOMES[call.status];
    if (!outcome) return;

    const rejection = this.rejections.get(call.id);
    const live = this.liveCalls.get(call.id) ?? (this.isPending(call.id, rejection) ? rejection?.entry : undefined);
    this.rejections.delete(call.id);
    this.liveCalls.delete(call.id);

    // Offline replay is the same hazard as on the offer path: WhatsApp resends the signalling for
    // calls that ended while this session was disconnected, and announcing those as fresh outcomes
    // would report last week's declined call as if it just happened.
    if (call.offline) return;

    // An outcome for a call this session never saw ring is not actionable (it belongs to another
    // device's conversation, or predates the connection) and would arrive with no caller identity
    // beyond the raw jid. Dropping it keeps the event stream to calls the consumer already knows.
    if (!live) return;

    this.host.getOnCallOutcome()?.({
      callId: call.id,
      from: live.from,
      outcome,
      isVideo: call.isVideo === true,
      isGroup: call.isGroup === true,
      timestamp:
        call.date instanceof Date && !Number.isNaN(call.date.getTime())
          ? Math.floor(call.date.getTime() / 1000)
          : Math.floor(Date.now() / 1000),
    });
  }

  /**
   * The caller as WhatsApp names them on the call stanza (`chatId`). `from`, which comes from inside the stanza, stands
   * in only when the stanza names no user.
   */
  private callerOf(call: WACallEvent): string {
    const kind = parseWaId(call.chatId ?? '').kind;
    return kind === 'user' || kind === 'lid' ? call.chatId : call.from;
  }

  /** The id a caller is published under: the phone number WhatsApp has reported for a lid, else the lid. */
  private publishedId(jid: string): string {
    const id = this.host.toNeutralJid(jid);
    const phone = parseWaId(id).kind === 'lid' ? this.host.resolveConfirmedPhone?.(id) : null;
    return phone ? `${phone}@c.us` : id;
  }

  /** Learn the phone number an offer gives for a caller known by a lid, once WhatsApp confirms the pair. */
  private async learnPhone(lid: string, callerPn: string): Promise<void> {
    const socket = this.host.getSocketOrNull();
    const phone = userPart(callerPn);
    if (!socket || parseWaId(callerPn).kind !== 'user' || !canBePhoneNumber(phone)) return;
    if (this.host.resolveConfirmedPhone?.(lid) === phone) return;
    try {
      const library = await this.host.loadLib();
      const confirmed = await queryLidPhone(socket, library, phone, userPart(lid), BAILEYS_QUERY_BUDGET_MS);
      if (confirmed && this.host.getSocketOrNull() === socket) {
        this.host.recordKeyLidMappings({ remoteJid: lid, remoteJidAlt: `${phone}@s.whatsapp.net` });
      }
    } catch (error) {
      this.host.logger.debug('The phone number of a caller could not be confirmed', {
        action: 'baileys_caller_phone_unconfirmed',
        error: String(error),
      });
    }
  }

  /**
   * Cache a ringing call's raw caller JID for a later rejectCall(). Lazy expiry: inserting a new
   * call drops already-expired entries, so a session that receives calls but never rejects them
   * can't grow the map without bound; an entry that never sees another call is tiny and is dropped
   * on teardown (disconnect/logout/destroy) or at the next call. No per-entry timer to clean up.
   *
   * Returns true when `callId` was not already ringing, which is what makes `call.received` fire
   * once per call rather than once per upstream offer tag. A repeat offer still refreshes the
   * entry, so a long-ringing call stays rejectable for a full TTL from the most recent signal.
   */
  private cacheLiveCall(
    callId: string,
    callFrom: string,
    published: Pick<LiveCallHandle, 'from' | 'offeredPhone' | 'isVideo' | 'isGroup'>,
  ): boolean {
    const now = Date.now();
    for (const [id, entry] of this.liveCalls) {
      if (entry.expiresAt <= now) {
        this.liveCalls.delete(id);
      }
    }
    const isNewCall = !this.liveCalls.has(callId);
    this.rejections.delete(callId);
    // The published identity is cached alongside the raw JID so a rejection issued through the API
    // can report the same shape the engine-observed outcomes do: the call event itself is long
    // gone by then.
    this.liveCalls.set(callId, { callFrom, expiresAt: now + BaileysCallEvents.LIVE_CALL_TTL_MS, ...published });
    return isNewCall;
  }

  /** Whether `rejection` is still the pending one for the call: nothing has ended the call since it began. */
  private isPending(callId: string, rejection: CallRejection | undefined): boolean {
    return (
      rejection !== undefined && this.rejections.get(callId) === rejection && this.liveCalls.clears === rejection.clears
    );
  }
}
