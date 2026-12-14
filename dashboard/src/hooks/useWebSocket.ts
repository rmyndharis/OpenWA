import { useEffect, useLayoutEffect, useRef, useCallback, useState, useContext } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { io, Socket } from 'socket.io-client';
import { API_ORIGIN, authApi } from '../services/api';
import { resolveSocketUrl, warnIfInsecureHttpUrl } from '../utils/urlSecurity';
import {
  broadcastAuthEvent,
  clearActorState,
  clearSessionMetadata,
  getActiveApiKeyId,
  isKeyUnusable,
  isUserRole,
  normalizeDeniedPermissions,
} from '../utils/authLifecycle';
import { RoleContext } from './useRole';

interface SessionStatusEvent {
  sessionId: string;
  status: string;
  timestamp: string;
}

interface QRCodeEvent {
  sessionId: string;
  qrCode: string;
  timestamp: string;
}

interface MessageEvent {
  sessionId: string;
  message: Record<string, unknown>;
  timestamp: string;
}

interface MessageAckEvent {
  sessionId: string;
  id: string;
  messageId: string;
  // Neutral delivery status emitted by the backend (engine-agnostic), not a raw wwebjs ack integer.
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'failed';
  // Deprecated legacy numeric ack kept for backward compatibility; prefer `status`.
  ack?: number;
  timestamp?: string;
}

interface MessageReactionEvent {
  sessionId: string;
  messageId: string;
  chatId: string;
  reaction: string;
  senderId: string;
  /**
   * The post-apply snapshot of every reaction on the message. ABSENT when the gateway holds no
   * stored copy of the message to compute it from, which it says by omitting the key rather than
   * sending an empty object — absent means "unknown", `{}` means "there are none left". Keep it
   * optional: normalising the absence away here is what makes a consumer's own fallback dead code.
   */
  reactions?: Record<string, string>;
  timestamp: string;
}

interface MessageEditedEvent {
  sessionId: string;
  messageId: string;
  chatId: string;
  body: string;
  timestamp: number;
}

interface MessageRevokedEvent {
  sessionId: string;
  id: string;
  /**
   * Id of the ORIGINAL deleted message. Optional: whatsapp-web.js can only resolve it when the
   * original is still in its local store, and Baileys sets it identical to `id`.
   */
  revokedId?: string;
  chatId: string;
  from: string;
  to: string;
  body: string;
  type: string;
  timestamp: number;
}

/** A freshly ingested contact status (story) — the dashboard uses it purely as a refetch signal. */
interface StatusReceivedEvent {
  sessionId: string;
  timestamp: string;
}

/** A restriction imposed or lifted — the dashboard uses it purely as a refetch signal for the badge. */
interface SessionRestrictionEvent {
  sessionId: string;
  timestamp: string;
}

/** A chat's mute and archive state after it changed anywhere: the phone, another client, the API (`chat.update`). */
export interface ChatUpdateEvent {
  sessionId: string;
  chatId: string;
  muted: boolean;
  // When the mute ends (epoch ms), 0 for one with no end; absent when the chat is not muted.
  muteExpiration?: number;
  archived: boolean;
  // When the gateway reported the change (epoch ms), which orders two updates of one chat.
  changedAt?: number;
}

/** Ack frame answering a client `subscribe` request (`{type: 'subscribed'}`). */
interface SubscribedEvent {
  sessionId: string;
  events: string[];
}

/** Error frame answering a client request (`{type: 'error'}`), e.g. FORBIDDEN_SESSION. */
interface ServerErrorEvent {
  code: string;
  message: string;
}

interface WebSocketEvents {
  onSessionStatus?: (event: SessionStatusEvent) => void;
  onQRCode?: (event: QRCodeEvent) => void;
  onMessage?: (event: MessageEvent) => void;
  onMessageAck?: (event: MessageAckEvent) => void;
  onMessageReaction?: (event: MessageReactionEvent) => void;
  onMessageRevoked?: (event: MessageRevokedEvent) => void;
  onMessageEdited?: (event: MessageEditedEvent) => void;
  onStatusReceived?: (event: StatusReceivedEvent) => void;
  onSessionRestriction?: (event: SessionRestrictionEvent) => void;
  onChatUpdate?: (event: ChatUpdateEvent) => void;
  onSubscribed?: (event: SubscribedEvent) => void;
  onServerError?: (event: ServerErrorEvent) => void;
}

// Shape of the server -> client event envelope produced by the NestJS gateway.
// `type` is the 'event' literal so the frame union below narrows on it.
interface ServerEventEnvelope {
  type: 'event';
  timestamp: string;
  payload?: {
    event: string;
    sessionId: string;
    data: Record<string, unknown>;
  };
}

// The gateway also answers client requests (subscribe/unsubscribe/ping) with ack frames
// (`subscribed` / `unsubscribed` / `pong`) and error frames (`error`) on the same 'message'
// channel. Routing them to the UI matters: a scoped key's rejected wildcard subscribe must be
// visible so the caller can fall back to per-session rooms instead of waiting forever.
interface ServerAckFrame {
  type: 'subscribed' | 'unsubscribed' | 'pong';
  sessionId?: string;
  events?: string[];
}

interface ServerErrorFrame {
  type: 'error';
  code?: string;
  message?: string;
}

// The origin of VITE_WS_URL when set, else of VITE_API_URL (a split-origin build names the API there), else the
// page's own origin (the single-container setup, or nginx proxying /socket.io in Docker).
const SOCKET_URL = resolveSocketUrl(import.meta.env.VITE_WS_URL, API_ORIGIN, window.location.origin);
// Warn when VITE_WS_URL is an insecure http:// or ws:// URL on a non-localhost host; api.ts already warns
// about VITE_API_URL under its own name.
if (import.meta.env.VITE_WS_URL) warnIfInsecureHttpUrl(SOCKET_URL, 'VITE_WS_URL');

// Pauses before a subscribe that joined nothing is sent again, about 48 s in all before the feed counts as failed.
const SUBSCRIBE_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
// The gateway meters every frame of a key, across all of its sockets, at 120 at once and then 60 a second. A scoped key
// with a hundred sessions has as many subscribes to send again, so they go out this many a second.
const SUBSCRIBE_RETRY_BATCH = 30;

interface Subscription {
  sessionId: string;
  events: string[];
}

// A page can hold more than one subscription of a session (Chats joins its session feed and, for the open one, its
// message feed), so a waiting retry is known by both.
const subscriptionKey = ({ sessionId, events }: Subscription) => `${sessionId}\n${events.join(',')}`;

export function useWebSocket(events: WebSocketEvents = {}) {
  const roleContext = useContext(RoleContext);
  const queryClient = useContext(QueryClientContext);
  const hasContextApiKeyId = roleContext?.apiKeyId !== undefined;
  const contextApiKeyId = roleContext?.apiKeyId ?? null;
  const eventsDenied = roleContext?.deniedPermissions?.includes('events:read') ?? false;
  const sessionEpoch = roleContext?.sessionEpoch ?? 0;
  const lastSessionEpochRef = useRef(sessionEpoch);
  const socketRef = useRef<Socket | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  // True when the connection is dead until the user retries: Socket.IO either exhausted its
  // reconnection attempts, or the server itself closed the socket (rate limit, auth rejection,
  // key eviction — a server-initiated close sets skipReconnect, so no auto-reconnect runs and
  // `reconnect_failed` never fires). Lets the UI show a "connection lost" indicator + a manual
  // retry instead of silently going stale. A key that blocks events:read is reported the same way
  // (see the return): it is never given a socket, so nothing it holds is kept current.
  const [connectionFailed, setConnectionFailed] = useState(false);
  const eventsRef = useRef(events);
  const roleContextRef = useRef(roleContext);
  const queryClientRef = useRef(queryClient);
  const mountedRef = useRef(true);
  const socketCleanupRef = useRef<(() => void) | null>(null);
  const activeActorIdRef = useRef<string | null>(null);
  const sessionProbeInFlightRef = useRef<Promise<void> | null>(null);

  useLayoutEffect(() => {
    eventsRef.current = events;
    roleContextRef.current = roleContext;
    queryClientRef.current = queryClient;
  }, [events, roleContext, queryClient]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // A subscribe the gateway could not judge, because its key store failed, is answered INTERNAL_ERROR, and one over the
  // key's frame budget RATE_LIMITED: it joins nothing and the socket stays open, so nothing else would send it again.
  // Such subscribes are sent again after each pause in SUBSCRIBE_RETRY_DELAYS_MS, SUBSCRIBE_RETRY_BATCH a second, and
  // a joined subscribe starts the pauses over. Once they have run out the connection counts as failed, so the page
  // shows its banner and retry. Every other refusal is final. Answers are matched to subscribes by the requestId the
  // gateway echoes, and a waiting retry is kept per session and events.
  // `retried`: the send ends a gap, so its join is reported. `joinedLater`: another send of it, sent before or after
  // this one, joined while this one was out.
  const pendingSubscribes = useRef(new Map<string, Subscription & { retried: boolean; joinedLater?: boolean }>());
  // The subscribes waiting for the next round, and those of the round being sent.
  const retryQueue = useRef(new Map<string, Subscription>());
  const retryDue = useRef(new Map<string, Subscription>());
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retryRound = useRef(0);
  const lastRequestId = useRef(0);
  // Bumped when a subscribe that ends a retry's gap is joined, sent by the retry or again by the page, once for the
  // subscribes sent since the last bump: what its room pushed meanwhile is gone, so the page reads again what it holds,
  // as after a reconnect. Also bumped by a retry while the feed is withheld (events:read blocked), which has no socket
  // to dial: nothing was pushed since the page last read, so reading again is what a retry can do.
  const [rejoins, setRejoins] = useState(0);
  const rejoinNoted = useRef(false);
  // Retries dropped by leaving their session before they joined, until the page subscribes them again.
  const retryGaps = useRef(new Set<string>());

  const clearSubscribeRetry = useCallback(() => {
    clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    pendingSubscribes.current.clear();
    retryQueue.current.clear();
    retryDue.current.clear();
    retryGaps.current.clear();
    retryRound.current = 0;
  }, []);

  const sendSubscribe = useCallback((sessionId: string, eventsList: string[], retried: boolean) => {
    if (!socketRef.current?.connected) return;
    const requestId = `sub-${++lastRequestId.current}`;
    const key = subscriptionKey({ sessionId, events: eventsList });
    // A page subscribe in place of a waiting, dropped or in-flight retry ends the same gap.
    const replacesRetry = [retryQueue.current, retryDue.current, retryGaps.current]
      .map(m => m.delete(key))
      .includes(true);
    const inFlight = [...pendingSubscribes.current.values()].some(p => p.retried && subscriptionKey(p) === key);
    const endsGap = retried || replacesRetry || inFlight;
    if (endsGap) rejoinNoted.current = false;
    pendingSubscribes.current.set(requestId, { sessionId, events: eventsList, retried: endsGap });
    socketRef.current.emit('message', {
      type: 'subscribe',
      sessionId,
      events: eventsList,
      requestId,
    });
  }, []);

  const subscribe = useCallback(
    (sessionId: string, eventsList: string[]) => sendSubscribe(sessionId, eventsList, false),
    [sendSubscribe],
  );

  // Leaves every room of the session, or with `eventsList` only the rooms of those events. A subscribe of the session
  // still waiting or out is dropped when it names any of them: the gateway leaves its rooms of those events out, and a
  // retry would join them again.
  const unsubscribe = useCallback((sessionId: string, eventsList?: string[]) => {
    const overlaps = (subscribed: string[]) => !eventsList || subscribed.some(event => eventsList.includes(event));
    for (const retries of [retryQueue.current, retryDue.current]) {
      for (const [key, queued] of retries) {
        if (queued.sessionId !== sessionId || !overlaps(queued.events)) continue;
        retries.delete(key);
        retryGaps.current.add(key);
      }
    }
    for (const [requestId, pending] of pendingSubscribes.current) {
      if (pending.sessionId !== sessionId || !overlaps(pending.events)) continue;
      pendingSubscribes.current.delete(requestId);
      // The gateway cancels a subscribe an unsubscribe overtakes, so a retry in flight never joined either.
      if (pending.retried) retryGaps.current.add(subscriptionKey(pending));
    }
    if (socketRef.current?.connected) {
      socketRef.current.emit('message', {
        type: 'unsubscribe',
        sessionId,
        ...(eventsList ? { events: eventsList } : {}),
      });
    }
  }, []);

  // Starts the pause before the next round, unless a round is being sent or waited for. A subscribe that fails again
  // while its round is going out waits for the next one.
  const scheduleRetry = useCallback(() => {
    const sendDue = () => {
      retryTimer.current = undefined;
      for (const [key, { sessionId, events }] of [...retryDue.current].slice(0, SUBSCRIBE_RETRY_BATCH)) {
        retryDue.current.delete(key);
        sendSubscribe(sessionId, events, true);
      }
      if (retryDue.current.size > 0) retryTimer.current = setTimeout(sendDue, 1_000);
      else startPause();
    };
    const startPause = () => {
      if (retryTimer.current !== undefined || retryQueue.current.size === 0) return;
      const delay = SUBSCRIBE_RETRY_DELAYS_MS[retryRound.current];
      if (delay === undefined) {
        console.warn('[WebSocket] The gateway could not take a subscribe after every retry');
        retryQueue.current.clear();
        setConnectionFailed(true);
        return;
      }
      retryTimer.current = setTimeout(() => {
        retryRound.current += 1;
        retryDue.current = retryQueue.current;
        retryQueue.current = new Map();
        sendDue();
      }, delay);
    };
    startPause();
  }, [sendSubscribe]);

  const noteSubscribeAnswer = useCallback(
    (frame: { type?: string; code?: string; requestId?: string } | null | undefined) => {
      const requestId = frame?.requestId;
      const pending = requestId === undefined ? undefined : pendingSubscribes.current.get(requestId);
      if (!frame || requestId === undefined || !pending) return;
      pendingSubscribes.current.delete(requestId);
      const noteRejoin = () => {
        rejoinNoted.current = true;
        setRejoins(count => count + 1);
      };
      // The other sends of this subscription still being checked.
      const key = subscriptionKey(pending);
      const others = [...pendingSubscribes.current].filter(([, other]) => subscriptionKey(other) === key);
      if (frame.type === 'subscribed') {
        retryRound.current = 0;
        // Once this join is reported they decide nothing more; otherwise a failure of one is a gap this join ended.
        for (const [id, other] of others) {
          if (pending.retried) pendingSubscribes.current.delete(id);
          else other.joinedLater = true;
        }
        if (pending.retried && !rejoinNoted.current) noteRejoin();
      }
      if (frame.type !== 'error' || (frame.code !== 'INTERNAL_ERROR' && frame.code !== 'RATE_LIMITED')) return;
      if (pending.joinedLater) {
        // The room is joined: this report covers the other sends still out, as a reported join does.
        for (const [id] of others) pendingSubscribes.current.delete(id);
        return noteRejoin();
      }
      // Another send of it is still out: its join ends this gap, and its failure is retried.
      if (others.length > 0) {
        for (const [, other] of others) other.retried = true;
        rejoinNoted.current = false;
        return;
      }
      retryQueue.current.set(key, pending);
      scheduleRetry();
    },
    [scheduleRetry],
  );

  const verifySessionOnAuthError = useCallback((sentActorId: string | null, sentSessionEpoch: number) => {
    if (sessionProbeInFlightRef.current) return;
    const probe = authApi
      .getSession()
      .then(async res => {
        const body = (await res.json().catch(() => null)) as {
          valid?: unknown;
          role?: unknown;
          scoped?: unknown;
          message?: unknown;
          apiKeyId?: unknown;
          deniedPermissions?: unknown;
        } | null;
        if (!mountedRef.current || (roleContextRef.current?.sessionEpoch ?? 0) !== sentSessionEpoch) {
          return;
        }
        const storedActorId = getActiveApiKeyId();
        const responseActorId = typeof body?.apiKeyId === 'string' && body.apiKeyId.length > 0 ? body.apiKeyId : null;
        const sessionUnusable =
          isKeyUnusable(res.status, body?.message) ||
          (res.status === 403 && body?.message === 'API key is restricted to selected chats');
        if (sessionUnusable && (storedActorId === sentActorId || storedActorId === null)) {
          clearSessionMetadata();
          if (queryClientRef.current) clearActorState(queryClientRef.current);
          if (sentActorId !== null && storedActorId === sentActorId) {
            broadcastAuthEvent({ type: 'logout' });
            if (typeof window !== 'undefined') window.location.assign('/');
          }
          return;
        }
        const currentRoleContext = roleContextRef.current;
        if (
          res.ok &&
          body?.valid === true &&
          currentRoleContext &&
          storedActorId === sentActorId &&
          (responseActorId === null || responseActorId === sentActorId)
        ) {
          const nextRole = isUserRole(body.role) ? body.role : null;
          const roleChanged = nextRole !== null && currentRoleContext.role !== nextRole;
          const nextScoped = typeof body.scoped === 'boolean' ? body.scoped : null;
          const scopedChanged = nextScoped !== null && currentRoleContext.scoped !== nextScoped;
          const nextDenied = Array.isArray(body.deniedPermissions)
            ? normalizeDeniedPermissions(body.deniedPermissions)
            : null;
          const currentDenied = currentRoleContext.deniedPermissions ?? [];
          const deniedChanged =
            nextDenied !== null &&
            (nextDenied.length !== currentDenied.length ||
              nextDenied.some((permission, index) => permission !== currentDenied[index]));

          if (roleChanged || scopedChanged || deniedChanged) {
            if (queryClientRef.current) {
              clearActorState(queryClientRef.current);
            }
            if (roleChanged) {
              currentRoleContext.setRole(nextRole);
            }
            if (scopedChanged) {
              currentRoleContext.setScoped(nextScoped);
            }
            if (deniedChanged) {
              currentRoleContext.setDeniedPermissions?.(nextDenied);
            }
          }
        }
      })
      .catch(() => {
        // Network/proxy errors prove nothing about session validity; leave current state intact.
      })
      .finally(() => {
        if (sessionProbeInFlightRef.current === probe) {
          sessionProbeInFlightRef.current = null;
        }
      });
    sessionProbeInFlightRef.current = probe;
  }, []);

  const handleIncomingMessage = useCallback(
    (msg: ServerEventEnvelope | ServerAckFrame | ServerErrorFrame) => {
      if (!msg || typeof msg.type !== 'string') return;
      const currentEvents = eventsRef.current;

      if (msg.type === 'error') {
        const code = String(msg.code ?? '');
        currentEvents.onServerError?.({ code, message: String(msg.message ?? '') });
        if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN_EVENTS') {
          verifySessionOnAuthError(activeActorIdRef.current, roleContextRef.current?.sessionEpoch ?? 0);
        }
        return;
      }
      if (msg.type === 'subscribed') {
        currentEvents.onSubscribed?.({
          sessionId: String(msg.sessionId ?? ''),
          events: Array.isArray(msg.events) ? msg.events : [],
        });
        return;
      }
      if (msg.type !== 'event' || !msg.payload) return;

      const { event, sessionId, data } = msg.payload;

      switch (event) {
        case 'session.status':
          currentEvents.onSessionStatus?.({ sessionId, status: String(data.status), timestamp: msg.timestamp });
          break;
        case 'session.qr':
          currentEvents.onQRCode?.({ sessionId, qrCode: String(data.qrCode), timestamp: msg.timestamp });
          break;
        case 'message.received':
        case 'message.sent':
          currentEvents.onMessage?.({ sessionId, message: data, timestamp: msg.timestamp });
          break;
        case 'status.received':
          currentEvents.onStatusReceived?.({ sessionId, timestamp: msg.timestamp });
          break;
        case 'session.restriction':
          currentEvents.onSessionRestriction?.({ sessionId, timestamp: msg.timestamp });
          break;
        case 'chat.update':
          // A frame without the state changes nothing: the list keeps what it last loaded.
          if (
            typeof data.chatId !== 'string' ||
            !data.chatId ||
            typeof data.muted !== 'boolean' ||
            typeof data.archived !== 'boolean'
          ) {
            break;
          }
          currentEvents.onChatUpdate?.({
            sessionId,
            chatId: data.chatId,
            muted: data.muted,
            muteExpiration: typeof data.muteExpiration === 'number' ? data.muteExpiration : undefined,
            archived: data.archived,
            changedAt: typeof data.changedAt === 'number' ? data.changedAt : undefined,
          });
          break;
        case 'message.ack':
          currentEvents.onMessageAck?.({
            sessionId,
            id: String(data.id),
            messageId: String(data.messageId),
            status: data.status as MessageAckEvent['status'],
            ack: typeof data.ack === 'number' ? data.ack : undefined,
            timestamp: msg.timestamp,
          });
          break;
        case 'message.reaction':
          currentEvents.onMessageReaction?.({
            sessionId,
            messageId: String(data.messageId),
            chatId: String(data.chatId),
            reaction: String(data.reaction),
            senderId: String(data.senderId),
            // Carried through as-is, including absent: `|| {}` here would tell every consumer that
            // the message has no reactions left, which is a different claim from "we do not know".
            reactions: data.reactions as Record<string, string> | undefined,
            timestamp: msg.timestamp,
          });
          break;
        case 'message.revoked':
          currentEvents.onMessageRevoked?.({
            sessionId,
            id: String(data.id),
            // Not String()-coerced like its neighbours: the field is optional on the wire, and
            // String(undefined) would yield the truthy literal "undefined" and defeat the fallback.
            revokedId: typeof data.revokedId === 'string' ? data.revokedId : undefined,
            chatId: String(data.chatId),
            from: String(data.from),
            to: String(data.to),
            body: String(data.body ?? ''),
            type: String(data.type),
            timestamp: Number(data.timestamp),
          });
          break;
        case 'message.edited':
          // Keep optional/malformed wire fields from becoming the truthy strings "undefined"/"null"
          // and accidentally matching an unrelated cached row.
          if (
            typeof data.messageId !== 'string' ||
            !data.messageId ||
            typeof data.chatId !== 'string' ||
            typeof data.body !== 'string'
          ) {
            break;
          }
          currentEvents.onMessageEdited?.({
            sessionId,
            messageId: data.messageId,
            chatId: data.chatId,
            body: data.body,
            timestamp: Number(data.timestamp),
          });
          break;
        default:
          break;
      }
    },
    [verifySessionOnAuthError],
  );

  const teardownSocket = useCallback(() => {
    sessionProbeInFlightRef.current = null;
    const cleanup = socketCleanupRef.current;
    socketCleanupRef.current = null;
    const socket = socketRef.current;
    socketRef.current = null;
    cleanup?.();
    if (socket) {
      socket.disconnect();
    }
    if (mountedRef.current) {
      setIsConnected(false);
    }
  }, []);

  const connect = useCallback(() => {
    if (socketRef.current) return;
    if (eventsDenied) return;

    const activeActorId = hasContextApiKeyId ? contextApiKeyId : getActiveApiKeyId();

    if (!activeActorId) {
      console.warn('[WebSocket] No active session found, skipping connection');
      return;
    }

    activeActorIdRef.current = activeActorId;
    clearSubscribeRetry();
    const socket = io(`${SOCKET_URL}/events`, {
      autoConnect: true,
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      withCredentials: true,
    });
    socketRef.current = socket;

    const onConnect = () => {
      if (socketRef.current !== socket) return;
      setIsConnected(true);
      setConnectionFailed(false);
    };

    const onMessage = (frame: ServerEventEnvelope | ServerAckFrame | ServerErrorFrame) => {
      if (socketRef.current !== socket) return;
      noteSubscribeAnswer(frame as { type?: string; code?: string; requestId?: string });
      handleIncomingMessage(frame);
    };

    const onDisconnect = (reason: string) => {
      if (socketRef.current !== socket) return;
      setIsConnected(false);
      // The rooms went with the socket, and the page subscribes again once it is back.
      clearSubscribeRetry();
      // A server-initiated close (handshake rate limit, auth rejection, key eviction) sets
      // Socket.IO's skipReconnect: no auto-reconnect runs, so `reconnect_failed` never fires
      // and without this the tab would silently stop receiving events. Surface the same
      // recoverable failure state: the banner's manual retry opens a fresh socket, which
      // skipReconnect does not block.
      if (reason === 'io server disconnect') {
        setConnectionFailed(true);
      }
    };

    const onConnectError = (error: Error) => {
      if (socketRef.current !== socket) return;
      console.warn('[WebSocket] Connection error:', error.message);
    };

    const onReconnectFailed = () => {
      if (socketRef.current !== socket) return;
      console.warn('[WebSocket] Reconnection failed after max attempts');
      setConnectionFailed(true);
    };

    socketCleanupRef.current = () => {
      socket.off('connect', onConnect);
      socket.off('message', onMessage);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.io.off('reconnect_failed', onReconnectFailed);
    };

    socket.on('connect', onConnect);

    // Attach message listeners synchronously on socket creation so no early frames emitted
    // immediately after connect can be dropped while waiting for a follow-up React effect.
    socket.on('message', onMessage);

    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onConnectError);

    // `reconnect_failed` is emitted on the Manager once all reconnectionAttempts are exhausted.
    socket.io.on('reconnect_failed', onReconnectFailed);
  }, [
    hasContextApiKeyId,
    contextApiKeyId,
    eventsDenied,
    clearSubscribeRetry,
    noteSubscribeAnswer,
    handleIncomingMessage,
  ]);

  // Manual retry after the socket permanently gave up: tear down the dead socket and reconnect.
  const reconnect = useCallback(() => {
    if (eventsDenied) {
      setRejoins(count => count + 1);
      return;
    }
    setConnectionFailed(false);
    clearSubscribeRetry();
    teardownSocket();
    connect();
  }, [connect, eventsDenied, clearSubscribeRetry, teardownSocket]);

  // Connect and re-connect when credentials/permissions change or another tab rotates the browser
  // session cookie (sessionEpoch), keeping both transitions in one effect to avoid double-connect.
  useEffect(() => {
    if (lastSessionEpochRef.current !== sessionEpoch) {
      lastSessionEpochRef.current = sessionEpoch;
      setConnectionFailed(false);
    }
    connect();

    return () => {
      clearSubscribeRetry();
      teardownSocket();
    };
  }, [connect, clearSubscribeRetry, teardownSocket, sessionEpoch]);

  return {
    isConnected,
    connectionFailed: connectionFailed || eventsDenied,
    reconnect,
    subscribe,
    unsubscribe,
    rejoins,
  };
}
