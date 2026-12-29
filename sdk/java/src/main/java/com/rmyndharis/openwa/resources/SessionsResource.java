package com.rmyndharis.openwa.resources;

import static com.rmyndharis.openwa.http.Http.encodeSegment;

import com.rmyndharis.openwa.OpenWAClient;
import com.rmyndharis.openwa.http.HttpMethod;
import com.rmyndharis.openwa.model.CreateSessionRequest;
import com.rmyndharis.openwa.model.ListSessionsQuery;
import com.rmyndharis.openwa.model.PairingCodeResponse;
import com.rmyndharis.openwa.model.QrCodeResponse;
import com.rmyndharis.openwa.model.RequestPairingCodeRequest;
import com.rmyndharis.openwa.model.SessionConfig;
import com.rmyndharis.openwa.model.SessionProxy;
import com.rmyndharis.openwa.model.SessionResponse;
import com.rmyndharis.openwa.model.SessionStatsOverview;
import com.rmyndharis.openwa.model.SetOwnPresenceRequest;
import com.rmyndharis.openwa.model.SuccessResult;
import com.rmyndharis.openwa.model.UpdateSessionConfigRequest;
import com.rmyndharis.openwa.model.UpdateSessionProxyRequest;
import java.util.List;
import java.util.Map;

/** Sessions resource — lifecycle management for WhatsApp sessions. */
public final class SessionsResource {
    private final OpenWAClient client;

    public SessionsResource(OpenWAClient client) {
        this.client = client;
    }

    /** List all sessions (scoped to the API key's allowed sessions). */
    public List<SessionResponse> list() {
        return list(null);
    }

    /** List sessions, applying the given pagination query. */
    public List<SessionResponse> list(ListSessionsQuery query) {
        return client.requestList(HttpMethod.GET, "/api/sessions", query, null, SessionResponse.class);
    }

    /** Read a session's effective configuration. */
    public SessionConfig getConfig(String id) {
        return client.request(
                HttpMethod.GET, "/api/sessions/" + encodeSegment(id) + "/config", null, null, SessionConfig.class);
    }

    /**
     * Update a session's configuration, in any state, without a restart or re-linking the account.
     * {@code autoRejectCalls}, {@code linkPreview}, {@code quietHours}, {@code minGapMs} and {@code maxPerHour}
     * apply immediately; {@code maxReconnectAttempts} and {@code reconnectBaseDelay} apply on the next start.
     */
    public SessionConfig updateConfig(String id, UpdateSessionConfigRequest body) {
        return client.request(
                HttpMethod.PATCH, "/api/sessions/" + encodeSegment(id) + "/config", null, body, SessionConfig.class);
    }

    /** Read a session's masked proxy configuration (credentials never returned). */
    public SessionProxy getProxy(String id) {
        return client.request(
                HttpMethod.GET, "/api/sessions/" + encodeSegment(id) + "/proxy", null, null, SessionProxy.class);
    }

    /**
     * Update per-session proxy settings. No restart is performed — changes apply on the next start.
     * Send {@code proxyUrl: null} to clear the proxy. Requires an unscoped ADMIN key.
     */
    public SessionProxy updateProxy(String id, UpdateSessionProxyRequest body) {
        return client.request(
                HttpMethod.PATCH, "/api/sessions/" + encodeSegment(id) + "/proxy", null, body, SessionProxy.class);
    }

    /** Get a single session by id. */
    public SessionResponse get(String id) {
        return client.request(HttpMethod.GET, "/api/sessions/" + encodeSegment(id), null, null, SessionResponse.class);
    }

    /** Create a new session. Requires an OPERATOR-level key; setting proxyUrl requires an ADMIN key. */
    public SessionResponse create(CreateSessionRequest body) {
        return client.request(HttpMethod.POST, "/api/sessions", null, body, SessionResponse.class);
    }

    /**
     * Delete a session. Requires an OPERATOR-level key. Throws on HTTP {@code 503}, deleting
     * nothing, while the node that holds the session's stored credentials cannot be reached; retry
     * later, or start the session with {@code relink = true}, then delete it.
     */
    public void delete(String id) {
        client.requestVoid(HttpMethod.DELETE, "/api/sessions/" + encodeSegment(id), null, null);
    }

    /** Start a session and initialize the WhatsApp connection. */
    public SessionResponse start(String id) {
        return start(id, null);
    }

    /**
     * Start a session and initialize the WhatsApp connection.
     *
     * @param relink pass {@code true} to start fresh QR pairing on this node when stored
     *     credentials belong to another node and are unavailable locally
     */
    public SessionResponse start(String id, Boolean relink) {
        String path = "/api/sessions/" + encodeSegment(id) + "/start";
        if (relink == null) {
            return client.request(HttpMethod.POST, path, null, null, SessionResponse.class);
        }
        return client.request(HttpMethod.POST, path, Map.of("relink", relink), null, SessionResponse.class);
    }

    /**
     * Stop a session and disconnect gracefully. Throws on HTTP {@code 502} with
     * {@code code: 'SESSION_STOP_INCOMPLETE'} when the session was stopped locally but the engine
     * teardown did not complete (the graceful disconnect and the force-destroy escalation both
     * failed, so the engine process may still be running); the status is settled to
     * {@code disconnected} and no success audit is written. Retry the stop; restart the node to
     * reap a leaked process.
     */
    public SessionResponse stop(String id) {
        return client.request(HttpMethod.POST, "/api/sessions/" + encodeSegment(id) + "/stop", null, null, SessionResponse.class);
    }

    /**
     * Attempt an engine-native unlink of this device, then stop the session. A {@code 200} means the
     * unlink operation AND the required local credential cleanup completed — it is not an
     * independent observation that the handset UI no longer shows the linked device. Because a
     * completed unlink wipes the stored credentials, a later {@code start} requires a fresh QR scan
     * or pairing code. Requires a running session. Throws on HTTP {@code 502} with
     * {@code code: 'SESSION_LOGOUT_INCOMPLETE'} when the session was stopped locally but the logout
     * operation did not complete (no send, no acknowledgement, timeout/transport error, or local
     * cleanup failure); {@code phone} is cleared and no success audit is written. Start the session
     * again and retry the logout; do not assume the retry reconnects automatically or lands in a
     * guaranteed QR state. On Baileys, a session with no linked device throws on HTTP {@code 409}
     * instead: it was stopped locally, {@code phone} is cleared and no success audit is written.
     * Start it to link a device, or delete it; retrying the logout cannot help.
     */
    public SessionResponse logout(String id) {
        return client.request(HttpMethod.POST, "/api/sessions/" + encodeSegment(id) + "/logout", null, null, SessionResponse.class);
    }

    /**
     * Force-kill a stuck session (SIGKILL + teardown). Throws with HTTP 502 and {@code code()}
     * {@code SESSION_FORCE_KILL_INCOMPLETE} when the session was stopped locally but the
     * force-destroy threw or timed out, so the engine process may still be running; the status is
     * settled to {@code disconnected} and a retry answers 400 because no engine is left to kill.
     * Restart the node to reap a leaked process.
     */
    public SessionResponse forceKill(String id) {
        return client.request(HttpMethod.POST, "/api/sessions/" + encodeSegment(id) + "/force-kill", null, null, SessionResponse.class);
    }

    /** Get the current QR code for authentication (live from the engine, not the DB). */
    public QrCodeResponse getQrCode(String id) {
        return client.request(HttpMethod.GET, "/api/sessions/" + encodeSegment(id) + "/qr", null, null, QrCodeResponse.class);
    }

    /**
     * Request an 8-character pairing code for phone-based login. On whatsapp-web.js, never request one for a
     * number that already has a linked session: WhatsApp can revoke that device. Link it by QR instead.
     */
    public PairingCodeResponse requestPairingCode(String id, RequestPairingCodeRequest body) {
        return client.request(HttpMethod.POST, "/api/sessions/" + encodeSegment(id) + "/pairing-code", null, body, PairingCodeResponse.class);
    }

    /** Aggregate statistics across the API key's sessions. */
    public SessionStatsOverview stats() {
        return client.request(HttpMethod.GET, "/api/sessions/stats/overview", null, null, SessionStatsOverview.class);
    }

    /**
     * Set the account's own global presence — appear online, or offline.
     *
     * <p>{@code available: false} hands notifications back to the phone: a linked device that stays
     * online suppresses the phone's own alerts. This is the ACCOUNT's presence, not a chat's — see
     * {@code ChatsResource.sendState} for per-chat typing/recording states.
     */
    public SuccessResult setOnlinePresence(String id, SetOwnPresenceRequest body) {
        return client.request(HttpMethod.PUT, "/api/sessions/" + encodeSegment(id) + "/presence", null, body, SuccessResult.class);
    }

}
