package com.rmyndharis.openwa.http;

import com.google.gson.Gson;
import com.google.gson.JsonElement;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.StringJoiner;

/** Pure helpers for URL construction and header merging (no I/O). */
public final class Http {
    private Http() {}

    /** Strip query string and fragment from a path before including it in errors. */
    public static String stripQueryAndFragment(String path) {
        if (path == null) {
            return null;
        }
        int q = path.indexOf('?');
        int h = path.indexOf('#');
        int cut;
        if (q < 0) {
            cut = h;
        } else if (h < 0) {
            cut = q;
        } else {
            cut = Math.min(q, h);
        }
        return cut < 0 ? path : path.substring(0, cut);
    }

    /** Strip credentials, query string, and fragment from a URL before including it in logs or errors. */
    public static String redactUrl(String raw) {
        if (raw == null || raw.isEmpty()) {
            return raw;
        }
        try {
            URI uri = new URI(raw);
            if (uri.getScheme() != null && uri.getRawAuthority() != null) {
                String authority = uri.getRawAuthority();
                int at = authority.lastIndexOf('@');
                if (at >= 0) {
                    authority = authority.substring(at + 1);
                }
                String path = uri.getRawPath();
                return uri.getScheme() + "://" + authority + (path == null ? "" : path);
            }
        } catch (URISyntaxException ignore) {
            // Fall through to string-based fallback below.
        }
        return redactUrlFallback(raw);
    }

    private static String redactUrlFallback(String raw) {
        String cleaned = stripQueryAndFragment(raw);
        int schemeIdx = cleaned.indexOf("://");
        if (schemeIdx >= 0) {
            int authStart = schemeIdx + 3;
            int slashIdx = cleaned.indexOf('/', authStart);
            int authEnd = slashIdx < 0 ? cleaned.length() : slashIdx;
            int atIdx = cleaned.lastIndexOf('@', authEnd - 1);
            if (atIdx >= authStart) {
                cleaned = cleaned.substring(0, authStart) + cleaned.substring(atIdx + 1);
            }
        }
        return cleaned;
    }

    private static boolean isAsciiAlpha(char c) {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
    }

    private static boolean isSchemeChar(char c) {
        return isAsciiAlpha(c) || (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.';
    }

    private static boolean isUrlDelimiter(char c) {
        return Character.isWhitespace(c)
            || c == '\''
            || c == '"'
            || c == '<'
            || c == '>'
            || c == '('
            || c == ')';
    }

    /** Redact any embedded URLs (including non-HTTP proxy schemes) in an error message in O(n) time. */
    public static String redactMessageUrls(String message, String rawUrl) {
        if (message == null || message.isEmpty()) {
            return message;
        }
        String out = message;
        if (rawUrl != null && !rawUrl.isEmpty()) {
            String cleanRaw = redactUrl(rawUrl);
            if (!cleanRaw.equals(rawUrl)) {
                out = out.replace(rawUrl, cleanRaw);
            }
        }
        int sep = out.indexOf("://");
        if (sep < 0) {
            return out;
        }
        StringBuilder sb = new StringBuilder(out.length());
        int emitted = 0;
        int len = out.length();
        while (sep >= 0) {
            int schemeStart = sep;
            while (schemeStart > emitted && isSchemeChar(out.charAt(schemeStart - 1))) {
                schemeStart--;
            }
            while (schemeStart < sep && !isAsciiAlpha(out.charAt(schemeStart))) {
                schemeStart++;
            }
            int nextSep = out.indexOf("://", sep + 3);
            if (schemeStart < sep) {
                int urlEnd = sep + 3;
                boolean hasQueryOrFragment = false;
                while (urlEnd < len && !isUrlDelimiter(out.charAt(urlEnd))) {
                    char ch = out.charAt(urlEnd);
                    if (ch == '?' || ch == '#') {
                        hasQueryOrFragment = true;
                    }
                    if (!hasQueryOrFragment && nextSep >= 0 && urlEnd == nextSep) {
                        break;
                    }
                    urlEnd++;
                }
                if (!hasQueryOrFragment && nextSep >= 0 && urlEnd == nextSep) {
                    int nextSchemeStart = nextSep;
                    while (nextSchemeStart > sep + 3 && isSchemeChar(out.charAt(nextSchemeStart - 1))) {
                        nextSchemeStart--;
                    }
                    while (nextSchemeStart < nextSep && !isAsciiAlpha(out.charAt(nextSchemeStart))) {
                        nextSchemeStart++;
                    }
                    urlEnd = nextSchemeStart;
                }
                if (urlEnd > sep + 3) {
                    sb.append(out, emitted, schemeStart);
                    sb.append(redactUrl(out.substring(schemeStart, urlEnd)));
                    emitted = urlEnd;
                    sep = (nextSep >= 0 && nextSep >= urlEnd) ? nextSep : out.indexOf("://", urlEnd);
                    continue;
                }
            }
            sep = nextSep;
        }
        if (emitted == 0) {
            return out;
        }
        sb.append(out, emitted, len);
        return sb.toString();
    }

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
            String safe = path.contains("://") ? redactUrl(path) : stripQueryAndFragment(path);
            throw new IllegalArgumentException("OpenWA: path must begin with \"/\": \"" + safe + "\"");
        }
        String pathOnly = stripQueryAndFragment(path);
        // Literal \, %2F, and %5C split too: a proxy that normalizes backslashes or decodes them before
        // it resolves dot segments reads an id sent as "..%2Fx" or "..\x" as "../x" and sends the call
        // to another route.
        for (String segment : pathOnly.split("(?i)/|\\\\|%2f|%5c", -1)) {
            String dots = segment.replaceAll("(?i)%2e", ".");
            if (dots.equals(".") || dots.equals("..")) {
                throw new IllegalArgumentException("OpenWA: dot path segment in \"" + pathOnly + "\"");
            }
        }
        int baseEnd = baseUrl.length();
        while (baseEnd > 0 && baseUrl.charAt(baseEnd - 1) == '/') {
            baseEnd--;
        }
        String base = baseEnd == baseUrl.length() ? baseUrl : baseUrl.substring(0, baseEnd);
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
