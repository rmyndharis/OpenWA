package com.rmyndharis.openwa;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonParseException;
import com.rmyndharis.openwa.errors.OpenWAApiError;
import com.rmyndharis.openwa.errors.OpenWAError;
import com.rmyndharis.openwa.http.BinaryResponse;
import com.rmyndharis.openwa.http.DefaultHttpTransport;
import com.rmyndharis.openwa.http.Http;
import com.rmyndharis.openwa.http.HttpMethod;
import com.rmyndharis.openwa.model.MuteChatRequest;
import com.rmyndharis.openwa.model.UpdateSessionConfigRequest;
import com.rmyndharis.openwa.model.UpdateSessionConfigRequestSerializer;
import com.rmyndharis.openwa.model.UpdateSessionProxyRequest;
import com.rmyndharis.openwa.http.HttpRequestData;
import com.rmyndharis.openwa.http.HttpResponseData;
import com.rmyndharis.openwa.http.HttpTransport;
import com.rmyndharis.openwa.model.AuthValidateResponse;
import com.rmyndharis.openwa.resources.CallsResource;
import com.rmyndharis.openwa.resources.MediaResource;
import com.rmyndharis.openwa.resources.CatalogResource;
import com.rmyndharis.openwa.resources.ChannelsResource;
import com.rmyndharis.openwa.resources.ChatsResource;
import com.rmyndharis.openwa.resources.ContactsResource;
import com.rmyndharis.openwa.resources.GroupsResource;
import com.rmyndharis.openwa.resources.HealthResource;
import com.rmyndharis.openwa.resources.LabelsResource;
import com.rmyndharis.openwa.resources.MessagesResource;
import com.rmyndharis.openwa.resources.ProfileResource;
import com.rmyndharis.openwa.resources.SearchResource;
import com.rmyndharis.openwa.resources.SessionsResource;
import com.rmyndharis.openwa.resources.StatusResource;
import com.rmyndharis.openwa.resources.TemplatesResource;
import com.rmyndharis.openwa.resources.WebhooksResource;
import com.rmyndharis.openwa.schema.OpenApiSchemas;
import java.io.IOException;
import java.lang.reflect.Array;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.Deque;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The single entry point to the OpenWA SDK. Holds configuration and exposes
 * domain resources as fields:
 *
 * <pre>{@code
 * OpenWAClient client = new OpenWAClient("http://localhost:2785", "owa_k1_…");
 * // Sessions are addressed by the UUID that create() returns, not by name.
 * SessionResponse session = client.sessions.create(CreateSessionRequest.builder().name("my-session").build());
 * client.sessions.start(session.id());
 * // Link the account before sending: scan sessions.getQrCode (or use sessions.requestPairingCode for a number with no linked session),
 * // then wait for status READY. An unlinked session answers the send with 409.
 * client.messages.sendText(session.id(),
 *     SendTextRequest.builder().chatId("628123456789@c.us").text("Hello!").build());
 * }</pre>
 */
public final class OpenWAClient {
    // An unrecognised enum token decodes to that enum's UNKNOWN constant rather than null.
    private final Gson gson = new GsonBuilder()
            .registerTypeAdapterFactory(new LenientEnumTypeAdapterFactory())
            .create();

    // Used for the body types listed in bodySerializer(), never the shared default. Emitting an
    // explicit null needs two things that pull in opposite directions: a serializer that decides
    // WHICH keys appear, and serializeNulls() so the ones it chose survive the writer — Gson drops
    // JsonNull members otherwise, even from a JsonObject the serializer already built. Applying
    // serializeNulls() to the shared instance instead would turn every unset field of every other
    // body into an explicit null, which the session-config route reads as "reset to default": a far
    // worse bug than the one it fixes.
    private final Gson nullEmittingGson = new GsonBuilder()
            .serializeNulls()
            .registerTypeAdapter(UpdateSessionConfigRequest.class, new UpdateSessionConfigRequestSerializer())
            .create();
    private final ClientConfig config;
    private final HttpTransport transport;

    // ── Resources ──────────────────────────────────────────────────────
    public final SessionsResource sessions = new SessionsResource(this);
    public final MessagesResource messages = new MessagesResource(this);
    public final SearchResource search = new SearchResource(this);
    public final ContactsResource contacts = new ContactsResource(this);
    public final GroupsResource groups = new GroupsResource(this);
    public final WebhooksResource webhooks = new WebhooksResource(this);
    public final ChatsResource chats = new ChatsResource(this);
    public final LabelsResource labels = new LabelsResource(this);
    public final ChannelsResource channels = new ChannelsResource(this);
    public final CatalogResource catalog = new CatalogResource(this);
    public final StatusResource status = new StatusResource(this);
    public final TemplatesResource templates = new TemplatesResource(this);
    public final HealthResource health = new HealthResource(this);
    public final ProfileResource profile = new ProfileResource(this);
    public final CallsResource calls = new CallsResource(this);
    public final MediaResource media = new MediaResource(this);

    public OpenWAClient(ClientConfig config) {
        // ClientConfig's constructor validates baseUrl/apiKey/timeout, so config is already sound here.
        this.config = config;
        this.transport = config.transport != null ? config.transport : new DefaultHttpTransport();
    }

    public OpenWAClient(String baseUrl, String apiKey) {
        this(ClientConfig.builder().baseUrl(baseUrl).apiKey(apiKey).build());
    }

    /** Validate the configured API key and resolve its role. */
    public AuthValidateResponse auth() {
        return request(HttpMethod.POST, "/api/auth/validate", null, null, AuthValidateResponse.class);
    }

    // ── Internal request API used by all resources ─────────────────────

    /**
     * Issue a request and deserialize a single object (or {@code null} for 204/empty).
     *
     * <p>A {@code String} target receives a non-JSON 2xx body as raw text — the same
     * fallback the JS/Python/PHP transports apply. For any other target the body must
     * be JSON that fits the type; a body that is not, including valid JSON with a value
     * the type cannot hold, surfaces as a tidy {@link OpenWAError} whose cause is the
     * Gson failure (naming the field for a value that does not fit), never as a raw
     * Gson exception.
     */
    public <T> T request(HttpMethod method, String path, Object query, Object body, Class<T> type) {
        return request(method, path, query, body, type, null);
    }

    /** Issue a request with an optional caller-supplied send idempotency key. */
    @SuppressWarnings("unchecked")
    public <T> T request(HttpMethod method, String path, Object query, Object body, Class<T> type, String idempotencyKey) {
        HttpResponseData res = execute(method, path, query, body, idempotencyKey);
        String text = utf8(res.body());
        if (res.status() == 204 || text.isEmpty()) {
            return null;
        }
        if (type == String.class) {
            // A String target mirrors the JS/Python/PHP raw-text fallback: decode a
            // JSON string body, accept a non-JSON 2xx body as the raw text.
            try {
                T parsed = gson.fromJson(text, type);
                if (parsed != null) {
                    return parsed;
                }
            } catch (JsonParseException ignore) {
                // fall through to the raw text
            }
            return (T) text;
        }
        try {
            return gson.fromJson(text, type);
        } catch (JsonParseException e) {
            // Also thrown for valid JSON that does not fit the type; the cause names the field.
            throw new OpenWAError("Unexpected response body for " + method + " " + Http.stripQueryAndFragment(path), e);
        }
    }

    /** Issue a request and deserialize a JSON array into a {@code List} (empty for 204/empty). */
    @SuppressWarnings("unchecked")
    public <T> List<T> requestList(HttpMethod method, String path, Object query, Object body, Class<T> elementType) {
        HttpResponseData res = execute(method, path, query, body);
        String text = utf8(res.body());
        if (res.status() == 204 || text.isEmpty()) {
            return List.of();
        }
        Class<T[]> arrayType = (Class<T[]>) Array.newInstance(elementType, 0).getClass();
        try {
            T[] arr = gson.fromJson(text, arrayType);
            return arr == null ? List.of() : List.of(arr);
        } catch (JsonParseException e) {
            throw new OpenWAError("Unexpected response body for " + method + " " + Http.stripQueryAndFragment(path), e);
        }
    }

    /** Issue a request that returns no body. */
    public void requestVoid(HttpMethod method, String path, Object query, Object body) {
        execute(method, path, query, body);
    }

    /**
     * Issue a request for a non-JSON (binary) 2xx body — e.g. stored status media —
     * and return the raw bytes plus the served Content-Type. A 204/empty body yields
     * empty data and a {@code null} content type.
     */
    public BinaryResponse requestBytes(HttpMethod method, String path, Object query) {
        HttpResponseData res = execute(method, path, query, null);
        if (res.status() == 204 || res.body() == null || res.body().length == 0) {
            return new BinaryResponse(new byte[0], null);
        }
        String contentType = null;
        for (Map.Entry<String, List<String>> e : res.headers().entrySet()) {
            if ("content-type".equalsIgnoreCase(e.getKey()) && !e.getValue().isEmpty()) {
                contentType = e.getValue().get(0);
                break;
            }
        }
        return new BinaryResponse(res.body(), contentType);
    }

    private static String utf8(byte[] body) {
        return body == null ? "" : new String(body, StandardCharsets.UTF_8);
    }

    /**
     * The bodies that must be able to emit an explicit null.
     *
     * Gson drops null members by default, so for these a null field would leave the request
     * without the key at all — which is not a weaker version of the request, it is a different one.
     * {@link MuteChatRequest} and {@link OpenApiSchemas.MuteChatDto} are safe to route here despite the
     * warning on {@code nullEmittingGson} because both of their fields are required: they have no
     * optional field that an explicit null could turn into an unintended "reset to default".
     * {@link UpdateSessionProxyRequest} and {@link OpenApiSchemas.UpdateSessionProxyDto} are routed
     * here so that a null {@code proxyUrl} is sent as an explicit null, which clears the session proxy.
     */
    private Gson bodySerializer(Object body) {
        return body instanceof UpdateSessionConfigRequest
                        || body instanceof MuteChatRequest
                        || body instanceof OpenApiSchemas.MuteChatDto
                        || body instanceof UpdateSessionProxyRequest
                        || body instanceof OpenApiSchemas.UpdateSessionProxyDto
                ? nullEmittingGson
                : gson;
    }

    /** A refused connection carries no detail text; name the exception class instead of printing "null". */
    private static String reason(Exception e) {
        String message = e.getMessage();
        return message != null ? message : e.getClass().getSimpleName();
    }

    private static boolean hasRedactedMessage(Throwable root, String rawUrl) {
        Set<Throwable> visited = Collections.newSetFromMap(new IdentityHashMap<>());
        Deque<Throwable> stack = new ArrayDeque<>();
        stack.push(root);
        while (!stack.isEmpty()) {
            Throwable current = stack.pop();
            if (current == null || !visited.add(current)) {
                continue;
            }
            String msg = current.getMessage();
            if (msg != null && !Http.redactMessageUrls(msg, rawUrl).equals(msg)) {
                return true;
            }
            Throwable cause = current.getCause();
            if (cause != null) {
                stack.push(cause);
            }
            for (Throwable suppressed : current.getSuppressed()) {
                if (suppressed != null) {
                    stack.push(suppressed);
                }
            }
        }
        return false;
    }

    private HttpResponseData execute(HttpMethod method, String path, Object query, Object body) {
        return execute(method, path, query, body, null);
    }

    private HttpResponseData execute(HttpMethod method, String path, Object query, Object body, String idempotencyKey) {
        Map<String, String> defaults = config.defaultHeaders;
        if (idempotencyKey != null) {
            boolean valid = !idempotencyKey.isEmpty() && idempotencyKey.length() <= 255;
            for (int i = 0; valid && i < idempotencyKey.length(); i++) {
                char value = idempotencyKey.charAt(i);
                valid = value >= 0x21 && value <= 0x7e;
            }
            if (!valid) {
                throw new IllegalArgumentException("OpenWA: idempotencyKey must be 1-255 visible ASCII characters");
            }
            defaults = new LinkedHashMap<>(defaults);
            defaults.keySet().removeIf(name -> name.equalsIgnoreCase("Idempotency-Key"));
        }
        String url = Http.buildUrl(config.baseUrl, path, query, gson);
        String safePath = Http.stripQueryAndFragment(path);
        Map<String, String> headers = Http.mergeHeaders(
            defaults, idempotencyKey == null ? null : Map.of("Idempotency-Key", idempotencyKey), config.apiKey);
        String bodyJson = body != null ? bodySerializer(body).toJson(body) : null;
        HttpRequestData reqData = new HttpRequestData(method, url, headers, bodyJson, config.timeout);
        HttpResponseData res;
        try {
            // A timeout surfaces as OpenWATimeoutError (unchecked) and propagates.
            res = transport.send(reqData);
        } catch (IOException e) {
            String message = "Transport error — " + method + " " + safePath + ": " + Http.redactMessageUrls(reason(e), url);
            if (hasRedactedMessage(e, url)) {
                throw new OpenWAError(message);
            }
            throw new OpenWAError(message, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            String message = "Transport interrupted — " + method + " " + safePath;
            if (hasRedactedMessage(e, url)) {
                throw new OpenWAError(message);
            }
            throw new OpenWAError(message, e);
        } catch (SecurityException e) {
            String message = "Transport security error: " + method + " " + safePath + ": " + Http.redactMessageUrls(reason(e), url);
            if (hasRedactedMessage(e, url)) {
                throw new OpenWAError(message);
            }
            throw new OpenWAError(message, e);
        } catch (IllegalArgumentException e) {
            // e.g. a JDK-restricted header name in defaultHeaders, or a URI-illegal char — keep it
            // inside the OpenWAError contract instead of leaking a raw JDK exception to the caller.
            // The JDK words a refused header VALUE as: invalid header value: "<the value>". Never repeat that.
            // A refused header NAME is worded with the name only (restricted header name: "Host"), which is
            // what tells the caller what to change, so it stays.
            String why = reason(e);
            if (why.toLowerCase(java.util.Locale.ROOT).contains("header value")) {
                why = "a header value was refused by the HTTP stack (check defaultHeaders for control or non-ASCII characters)";
            } else {
                why = Http.redactMessageUrls(why, url);
            }
            throw new OpenWAError("Invalid request — " + method + " " + safePath + ": " + why);
        } catch (OpenWAError e) {
            throw e;
        } catch (RuntimeException e) {
            String message = "Transport error: " + method + " " + safePath + ": " + Http.redactMessageUrls(reason(e), url);
            if (hasRedactedMessage(e, url)) {
                throw new OpenWAError(message);
            }
            throw new OpenWAError(message, e);
        }
        if (res.status() < 200 || res.status() >= 300) {
            throw OpenWAApiError.fromResponse(res.status(), "", utf8(res.body()), method + " " + safePath, res.headers());
        }
        return res;
    }
}
