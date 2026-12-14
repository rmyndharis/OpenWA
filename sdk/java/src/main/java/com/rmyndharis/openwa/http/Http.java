package com.rmyndharis.openwa.http;

import com.google.gson.Gson;
import com.google.gson.JsonElement;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.StringJoiner;

/** Pure helpers for URL construction and header merging (no I/O). */
public final class Http {
    private Http() {}

    /**
     * Percent-encode a path segment, keeping WhatsApp-id chars {@code @ : +} readable.
     *
     * @throws IllegalArgumentException for an empty, {@code .} or {@code ..} segment: a proxy that
     *     resolves dot segments would send the request to the parent resource, and an empty one
     *     means a required id was blank.
     */
    public static String encodeSegment(String segment) {
        if (segment.isEmpty() || segment.equals(".") || segment.equals("..")) {
            throw new IllegalArgumentException("OpenWA: empty or dot path segment \"" + segment + "\"");
        }
        // URLEncoder is form-encoding: it encodes space as '+'. Restore true
        // percent-encoding first, then keep already-path-safe WhatsApp-id chars readable.
        String enc = URLEncoder.encode(segment, StandardCharsets.UTF_8).replace("+", "%20");
        return enc.replace("%40", "@").replace("%3A", ":").replace("%2B", "+");
    }

    /**
     * Build an absolute URL, preserving a base path prefix and omitting null query values.
     *
     * @throws IllegalArgumentException if the path does not begin with {@code /} (appended to the
     *     base, any other path can change the host the request and its API key go to), or has a
     *     {@code .} or {@code ..} segment (also written {@code %2e}, or inside a segment after an
     *     encoded slash); empty segments, such as a trailing slash, are kept as written.
     */
    public static String buildUrl(String baseUrl, String path, Object query, Gson gson) {
        if (!path.startsWith("/")) {
            throw new IllegalArgumentException("OpenWA: path must begin with \"/\": \"" + path + "\"");
        }
        String pathOnly = path.split("[?#]", 2)[0];
        // Literal \, %2F, and %5C split too: a proxy that normalizes backslashes or decodes them before
        // it resolves dot segments reads an id sent as "..%2Fx" or "..\x" as "../x" and sends the call
        // to another route.
        for (String segment : pathOnly.split("(?i)/|\\\\|%2f|%5c", -1)) {
            String dots = segment.replaceAll("(?i)%2e", ".");
            if (dots.equals(".") || dots.equals("..")) {
                throw new IllegalArgumentException("OpenWA: dot path segment in \"" + path + "\"");
            }
        }
        String base = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
        String url = base + path;
        if (query == null) {
            return url;
        }
        StringJoiner qs = new StringJoiner("&");
        for (Map.Entry<String, JsonElement> e : gson.toJsonTree(query).getAsJsonObject().entrySet()) {
            JsonElement v = e.getValue();
            if (v == null || v.isJsonNull()) {
                continue;
            }
            String value = v.isJsonPrimitive() ? v.getAsString() : v.toString();
            qs.add(encodeQuery(e.getKey()) + "=" + encodeQuery(value));
        }
        String q = qs.toString();
        if (q.isEmpty()) {
            return url;
        }
        int fragmentAt = url.indexOf('#');
        String fragment = fragmentAt < 0 ? "" : url.substring(fragmentAt);
        String target = fragmentAt < 0 ? url : url.substring(0, fragmentAt);
        return target + (target.contains("?") ? "&" : "?") + q + fragment;
    }

    private static String encodeQuery(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }

    /** Merge headers so auth + JSON content-type always win over caller-supplied headers. */
    public static Map<String, String> mergeHeaders(Map<String, String> defaults, Map<String, String> perRequest, String apiKey) {
        Map<String, String> out = new LinkedHashMap<>();
        if (defaults != null) {
            out.putAll(defaults);
        }
        if (perRequest != null) {
            out.putAll(perRequest);
        }
        // Header names are case-insensitive, and the transport sends every entry: drop a caller's
        // copy in any case, or a lowercase "x-api-key" would travel alongside ours.
        out.keySet().removeIf(k -> k.equalsIgnoreCase("Content-Type") || k.equalsIgnoreCase("X-API-Key"));
        out.put("Content-Type", "application/json");
        out.put("X-API-Key", apiKey);
        return out;
    }
}
