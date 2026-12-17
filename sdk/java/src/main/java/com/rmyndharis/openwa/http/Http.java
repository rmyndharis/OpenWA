package com.rmyndharis.openwa.http;

import com.google.gson.Gson;
import com.google.gson.JsonElement;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Locale;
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
        return stripAuthorityUserinfo(stripQueryAndFragment(raw));
    }

    private static String stripAuthorityUserinfo(String cleaned) {
        boolean hasLeadingProtoRel = cleaned.startsWith("//");
        int sep = hasLeadingProtoRel ? -1 : cleaned.indexOf("://");
        if (!hasLeadingProtoRel && sep < 0) {
            return cleaned;
        }
        StringBuilder sb = new StringBuilder(cleaned.length());
        int emitted = 0;
        int len = cleaned.length();
        int rawStart = hasLeadingProtoRel ? 2 : sep + 3;
        while (true) {
            int authStart = rawStart;
            while (authStart < len && cleaned.charAt(authStart) == '/') {
                authStart++;
            }
            int p = authStart;
            int lastAt = -1;
            while (p < len) {
                if (cleaned.charAt(p) == ':'
                    && p + 2 < len
                    && cleaned.charAt(p + 1) == '/'
                    && cleaned.charAt(p + 2) == '/') {
                    p += 3;
                    continue;
                }
                char c = cleaned.charAt(p);
                if (c == '@') {
                    lastAt = p;
                } else if (c == '/') {
                    break;
                }
                p++;
            }
            if (lastAt >= authStart) {
                sb.append(cleaned, emitted, authStart);
                emitted = lastAt + 1;
            }
            int nextSep = cleaned.indexOf("://", p);
            if (nextSep < 0) {
                break;
            }
            rawStart = nextSep + 3;
        }
        if (emitted == 0) {
            return cleaned;
        }
        sb.append(cleaned, emitted, len);
        return sb.toString();
    }

    private static boolean isAsciiAlpha(char c) {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
    }

    private static boolean isSchemeChar(char c) {
        return isAsciiAlpha(c) || (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.';
    }

    private static boolean isHardUrlDelimiter(char c) {
        return c <= 0x20
            || Character.isWhitespace(c)
            || c == '"'
            || c == '<'
            || c == '>';
    }

    private static boolean isUrlDelimiter(char c) {
        return isHardUrlDelimiter(c)
            || c == '\''
            || c == '('
            || c == ')';
    }

    private static boolean isAdjacentUrlBoundary(char c) {
        return c == '/' || c == ',' || c == ';' || c == '[' || c == ']' || c == '{' || c == '}';
    }

    private static boolean hasUrlDelimiter(String s) {
        for (int i = 0; i < s.length(); i++) {
            if (isUrlDelimiter(s.charAt(i))) {
                return true;
            }
        }
        return false;
    }

    private static boolean isQueryTailStop(String s, int i, int len) {
        char c = s.charAt(i);
        if (c != ':' && c != ',' && c != ';' && c != '`') {
            return false;
        }
        return i + 1 >= len || isHardUrlDelimiter(s.charAt(i + 1));
    }

    private static int advanceRawUrlQueryEnd(String message, int start, char openWrapper) {
        int end = start;
        int parenDepth = 0;
        int len = message.length();
        while (end < len) {
            char ch = message.charAt(end);
            if (isUrlDelimiter(ch)) {
                if (isHardUrlDelimiter(ch)) {
                    break;
                }
                if (ch == '\'' && openWrapper == '\'') {
                    break;
                }
                if (ch == ')' && openWrapper == '(' && parenDepth == 0) {
                    break;
                }
                if (ch == '(') {
                    parenDepth++;
                } else if (ch == ')' && parenDepth > 0) {
                    parenDepth--;
                }
                end++;
                continue;
            }
            if (isQueryTailStop(message, end, len)) {
                break;
            }
            end++;
        }
        return end;
    }

    private static boolean isRawUrlSubpathStop(char c, boolean stopOnSingleQuote) {
        return c <= 0x20
            || Character.isWhitespace(c)
            || c == '"'
            || c == ','
            || c == ';'
            || c == '<'
            || c == '>'
            || (stopOnSingleQuote && c == '\'');
    }

    private static String replaceRawUrl(String message, String rawUrl, String cleanRaw) {
        int idx = message.indexOf(rawUrl);
        if (idx < 0) {
            return message;
        }
        boolean rawHasQF = rawUrl.indexOf('?') >= 0 || rawUrl.indexOf('#') >= 0;
        boolean rawHasDelim = hasUrlDelimiter(rawUrl);
        int len = message.length();
        int rawLen = rawUrl.length();
        StringBuilder sb = new StringBuilder(len);
        int pos = 0;
        while (idx >= 0) {
            char openWrapper = (idx > 0 && (message.charAt(idx - 1) == '(' || message.charAt(idx - 1) == '\''))
                ? message.charAt(idx - 1)
                : 0;
            int end = idx + rawLen;
            int nextIdx = -1;
            boolean hasNextIdx = false;
            if (rawHasQF) {
                end = advanceRawUrlQueryEnd(message, end, openWrapper);
                sb.append(message, pos, idx);
                sb.append(cleanRaw);
                pos = end;
            } else if (end < len && (message.charAt(end) == '?' || message.charAt(end) == '#')) {
                end = advanceRawUrlQueryEnd(message, end, openWrapper);
                sb.append(message, pos, idx);
                sb.append(cleanRaw);
                pos = end;
            } else if (rawHasDelim) {
                boolean stopOnSingleQuote = idx > 0 && message.charAt(idx - 1) == '\'';
                int scanLimit = len;
                if (end < len) {
                    nextIdx = message.indexOf(rawUrl, end);
                    if (nextIdx >= 0) {
                        scanLimit = nextIdx;
                    }
                    hasNextIdx = true;
                }
                int p = end;
                int qf = -1;
                while (p < scanLimit) {
                    char c = message.charAt(p);
                    if (c == '?' || c == '#') {
                        qf = p;
                        break;
                    }
                    if (isRawUrlSubpathStop(c, stopOnSingleQuote)
                        || (c == ':' && p + 2 < len && message.charAt(p + 1) == '/' && message.charAt(p + 2) == '/')) {
                        break;
                    }
                    p++;
                }
                if (qf >= 0) {
                    int qEnd = advanceRawUrlQueryEnd(message, qf, openWrapper);
                    sb.append(message, pos, idx);
                    sb.append(cleanRaw);
                    sb.append(message, end, qf);
                    pos = qEnd;
                } else {
                    sb.append(message, pos, idx);
                    sb.append(cleanRaw);
                    pos = end;
                }
            } else {
                sb.append(message, pos, idx);
                sb.append(cleanRaw);
                pos = end;
            }
            if (pos >= len) {
                break;
            }
            if (hasNextIdx) {
                if (nextIdx < 0) {
                    break;
                }
                if (nextIdx >= pos) {
                    idx = nextIdx;
                    continue;
                }
            }
            idx = message.indexOf(rawUrl, pos);
        }
        sb.append(message, pos, len);
        return sb.toString();
    }

    private static final int MAX_REDACTION_UNITS = 65536;

    private static String capRedactionInput(String s) {
        int len = s.length();
        if (len <= MAX_REDACTION_UNITS) {
            return s;
        }
        int cut = 0;
        for (int i = MAX_REDACTION_UNITS - 1; i >= 0; i--) {
            if (isHardUrlDelimiter(s.charAt(i))) {
                cut = i + 1;
                break;
            }
        }
        return s.substring(0, cut) + " [truncated " + (len - cut) + " bytes]";
    }

    private record UrlSepMatch(int sep, int sepLen, boolean protoRel) {}

    record RedactedCounted(String text, int steps) {}

    private static final class UrlScan {
        final String s;
        final int len;
        int sepFrom = -1;
        int sepAt = -1;
        int runFrom = -1;
        int runEnd = -1;
        int[] atBelow = new int[0];
        int[] parenTo = new int[0];
        int steps = 0;

        UrlScan(String s) {
            this.s = s;
            this.len = s.length();
        }

        int schemeSep(int from) {
            if (from >= len) {
                return -1;
            }
            if (sepFrom >= 0 && from >= sepFrom && (sepAt < 0 || from <= sepAt)) {
                steps++;
                return sepAt;
            }
            int idx = s.indexOf("://", from);
            sepFrom = from;
            sepAt = idx;
            steps += idx < 0 ? len - from : idx - from + 3;
            return idx;
        }

        /** Assumes parenDepth == 0 at entry: redactMessageUrls calls it once per token before updating parenDepth. */
        int authorityLastAt(int from, char openWrapper) {
            if (from < runFrom || from >= runEnd) {
                int rFrom = from;
                int k = from;
                while (k < len) {
                    if (s.charAt(k) == ':'
                        && k + 2 < len
                        && s.charAt(k + 1) == '/'
                        && s.charAt(k + 2) == '/') {
                        k += 3;
                        steps++;
                        continue;
                    }
                    char c = s.charAt(k);
                    if (isHardUrlDelimiter(c) || c == '/' || c == '?' || c == '#') {
                        break;
                    }
                    steps++;
                    k++;
                }
                int rEnd = k;
                int rLen = rEnd - rFrom;
                int[] nextAtBelow = new int[rLen + 1];
                int[] nextParenTo = new int[rLen + 1];
                nextAtBelow[0] = -1;
                int lastAt = -1;
                for (int i = rFrom; i < rEnd; ) {
                    steps++;
                    if (s.charAt(i) == ':'
                        && i + 2 < len
                        && s.charAt(i + 1) == '/'
                        && s.charAt(i + 2) == '/') {
                        int idx = i - rFrom;
                        nextAtBelow[idx + 1] = lastAt;
                        nextAtBelow[idx + 2] = lastAt;
                        nextAtBelow[idx + 3] = lastAt;
                        i += 3;
                        continue;
                    }
                    if (s.charAt(i) == '@') {
                        lastAt = i;
                    }
                    nextAtBelow[i - rFrom + 1] = lastAt;
                    i++;
                }
                nextParenTo[rLen] = rEnd;
                for (int idx = rLen - 1; idx >= 0; idx--) {
                    steps++;
                    char c = s.charAt(rFrom + idx);
                    if (c == ')') {
                        nextParenTo[idx] = rFrom + idx;
                    } else if (c == '(') {
                        int m = nextParenTo[idx + 1];
                        nextParenTo[idx] = m >= rEnd ? rEnd : nextParenTo[m + 1 - rFrom];
                    } else {
                        nextParenTo[idx] = nextParenTo[idx + 1];
                    }
                }
                runFrom = rFrom;
                runEnd = rEnd;
                atBelow = nextAtBelow;
                parenTo = nextParenTo;
            } else {
                steps++;
            }

            int stop = runEnd;
            if (openWrapper == '(') {
                stop = parenTo[from - runFrom];
            } else if (openWrapper == '\'') {
                for (int k = from; k < runEnd; k++) {
                    steps++;
                    if (s.charAt(k) == '\'') {
                        stop = k;
                        break;
                    }
                }
            }
            int lastAt = atBelow[stop - runFrom];
            return lastAt < from ? -1 : lastAt;
        }
    }

    private static UrlSepMatch findNextUrlSep(UrlScan sc, int from, int floor) {
        String s = sc.s;
        int len = sc.len;
        if (from >= len) {
            return null;
        }
        int schemeSep = sc.schemeSep(from);
        int limit = schemeSep >= 0 ? schemeSep : len;
        int search = from;
        while (search < limit) {
            sc.steps++;
            int j = s.indexOf("//", search);
            if (j < 0 || j >= limit) {
                sc.steps += limit - search;
                break;
            }
            sc.steps += j - search + 2;
            boolean validBoundary = j == 0
                || (s.charAt(j - 1) != ':'
                    && s.charAt(j - 1) != '/'
                    && (j == floor || isUrlDelimiter(s.charAt(j - 1)) || isAdjacentUrlBoundary(s.charAt(j - 1))));
            if (validBoundary) {
                int k = j + 2;
                while (k < len && s.charAt(k) == '/') {
                    sc.steps++;
                    k++;
                }
                if (k < len && !isHardUrlDelimiter(s.charAt(k))) {
                    return new UrlSepMatch(j, 2, true);
                }
            }
            search = j + 2;
        }
        if (schemeSep >= 0) {
            return new UrlSepMatch(schemeSep, 3, false);
        }
        return null;
    }

    /** Redact any embedded URLs (including non-HTTP proxy schemes) in an error message in O(n) time. */
    public static String redactMessageUrls(String message, String rawUrl) {
        return redactMessageUrlsCounted(message, rawUrl).text();
    }

    static RedactedCounted redactMessageUrlsCounted(String message, String rawUrl) {
        if (message == null || message.isEmpty()) {
            return new RedactedCounted(message, 0);
        }
        String out = capRedactionInput(message);
        if (rawUrl != null && !rawUrl.isEmpty()) {
            String cleanRaw = redactUrl(rawUrl);
            if (!cleanRaw.equals(rawUrl) || hasUrlDelimiter(rawUrl)) {
                out = replaceRawUrl(out, rawUrl, cleanRaw);
            }
        }
        UrlScan sc = new UrlScan(out);
        UrlSepMatch match = findNextUrlSep(sc, 0, 0);
        if (match == null) {
            return new RedactedCounted(out, sc.steps);
        }
        StringBuilder sb = new StringBuilder(out.length());
        int emitted = 0;
        int floor = 0;
        int len = out.length();
        while (match != null) {
            sc.steps++;
            int sep = match.sep();
            int sepLen = match.sepLen();
            boolean isProtoRel = match.protoRel();
            int rawSchemeStart = sep;
            int schemeStart = sep;
            if (!isProtoRel) {
                while (rawSchemeStart > floor && isSchemeChar(out.charAt(rawSchemeStart - 1))) {
                    sc.steps++;
                    rawSchemeStart--;
                }
                schemeStart = rawSchemeStart;
                while (schemeStart < sep && !isAsciiAlpha(out.charAt(schemeStart))) {
                    sc.steps++;
                    schemeStart++;
                }
            }
            char openWrapper = (rawSchemeStart > 0
                && (out.charAt(rawSchemeStart - 1) == '(' || out.charAt(rawSchemeStart - 1) == '\''))
                ? out.charAt(rawSchemeStart - 1)
                : 0;
            int authStart = sep + sepLen;
            while (authStart < len && out.charAt(authStart) == '/') {
                sc.steps++;
                authStart++;
            }
            UrlSepMatch curNext = findNextUrlSep(sc, authStart, authStart);
            int urlEnd = authStart;
            boolean hasQueryOrFragment = false;
            boolean hasSlash = false;
            boolean hasAt = false;
            boolean inBrackets = false;
            int colonIdx = -1;
            int firstNonDigitAfterColon = -1;
            int parenDepth = 0;
            int authorityLastAt = -2;
            while (urlEnd < len) {
                sc.steps++;
                char ch = out.charAt(urlEnd);
                if (isUrlDelimiter(ch)) {
                    if (isHardUrlDelimiter(ch)) {
                        break;
                    }
                    if (ch == '\'' && openWrapper == '\'') {
                        break;
                    }
                    if (ch == ')' && openWrapper == '(' && parenDepth == 0) {
                        break;
                    }
                    if (!hasSlash && !hasQueryOrFragment) {
                        if (authorityLastAt == -2) {
                            authorityLastAt = sc.authorityLastAt(urlEnd, openWrapper);
                        }
                        if (urlEnd >= authorityLastAt) {
                            break;
                        }
                    }
                    if (ch == '(') {
                        parenDepth++;
                    } else if (ch == ')' && parenDepth > 0) {
                        parenDepth--;
                    }
                    urlEnd++;
                    continue;
                }
                if (hasQueryOrFragment && isQueryTailStop(out, urlEnd, len)) {
                    break;
                }
                if (ch == '?' || ch == '#') {
                    hasQueryOrFragment = true;
                }
                if (!hasQueryOrFragment && curNext != null && urlEnd == curNext.sep()) {
                    int nextSchemeStart = curNext.sep();
                    if (!curNext.protoRel()) {
                        while (nextSchemeStart > authStart && isSchemeChar(out.charAt(nextSchemeStart - 1))) {
                            sc.steps++;
                            nextSchemeStart--;
                        }
                        while (nextSchemeStart < curNext.sep() && !isAsciiAlpha(out.charAt(nextSchemeStart))) {
                            sc.steps++;
                            nextSchemeStart++;
                        }
                    }
                    boolean canSplit = false;
                    int splitEnd = nextSchemeStart;
                    if (curNext.protoRel() || nextSchemeStart < curNext.sep()) {
                        if (nextSchemeStart == authStart) {
                            canSplit = true;
                        } else {
                            int boundaryIdx = nextSchemeStart - 1;
                            char boundaryChar = out.charAt(boundaryIdx);
                            if (isAdjacentUrlBoundary(boundaryChar)) {
                                if (hasSlash || boundaryChar == '/' || hasAt || colonIdx < 0) {
                                    canSplit = true;
                                } else if (boundaryIdx > colonIdx + 1
                                    && (firstNonDigitAfterColon < 0 || firstNonDigitAfterColon >= boundaryIdx)) {
                                    canSplit = true;
                                }
                                if (canSplit && boundaryChar != '/' && boundaryIdx > authStart) {
                                    splitEnd = boundaryIdx;
                                }
                            }
                        }
                    }
                    if (canSplit) {
                        urlEnd = splitEnd;
                        break;
                    }
                    if (!hasSlash && !hasAt && colonIdx >= 0 && firstNonDigitAfterColon < 0) {
                        firstNonDigitAfterColon = urlEnd;
                    }
                    urlEnd += curNext.sepLen();
                    curNext = findNextUrlSep(sc, curNext.sep() + curNext.sepLen(), authStart);
                    continue;
                }
                if (!hasSlash) {
                    if (ch == '/') {
                        hasSlash = true;
                    } else if (ch == '@') {
                        hasAt = true;
                    } else if (ch == '[' && !hasAt && colonIdx < 0) {
                        inBrackets = true;
                    } else if (ch == ']' && inBrackets) {
                        inBrackets = false;
                    } else if (ch == ':' && !hasAt && !inBrackets && colonIdx < 0) {
                        colonIdx = urlEnd;
                    } else if (colonIdx >= 0
                        && !hasAt
                        && firstNonDigitAfterColon < 0
                        && (ch < '0' || ch > '9')) {
                        firstNonDigitAfterColon = urlEnd;
                    }
                }
                urlEnd++;
            }
            if (urlEnd > authStart) {
                String rawSeg = out.substring(schemeStart, urlEnd);
                String cleanSeg = redactUrl(rawSeg);
                if (!cleanSeg.equals(rawSeg)) {
                    sb.append(out, emitted, schemeStart);
                    sb.append(cleanSeg);
                    emitted = urlEnd;
                }
                floor = urlEnd;
                match = (curNext != null && curNext.sep() >= urlEnd) ? curNext : findNextUrlSep(sc, urlEnd, floor);
                continue;
            }
            match = curNext;
        }
        if (emitted == 0) {
            return new RedactedCounted(out, sc.steps);
        }
        sb.append(out, emitted, len);
        return new RedactedCounted(sb.toString(), sc.steps);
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
        // Header names are case-insensitive, and the transport sends every entry: fold by lowercased
        // name so perRequest replaces any case-variant in defaults, and drop caller copies of
        // Content-Type / X-API-Key in any case before setting ours.
        Map<String, String[]> folded = new LinkedHashMap<>();
        putFolded(folded, defaults);
        putFolded(folded, perRequest);
        Map<String, String> out = new LinkedHashMap<>(folded.size() + 2);
        for (String[] entry : folded.values()) {
            out.put(entry[0], entry[1]);
        }
        out.put("Content-Type", "application/json");
        out.put("X-API-Key", apiKey);
        return out;
    }

    private static void putFolded(Map<String, String[]> folded, Map<String, String> source) {
        if (source == null) {
            return;
        }
        for (Map.Entry<String, String> entry : source.entrySet()) {
            String key = entry.getKey();
            if (key == null) {
                continue;
            }
            String lower = key.toLowerCase(Locale.ROOT);
            if (lower.equals("content-type") || lower.equals("x-api-key")) {
                continue;
            }
            folded.put(lower, new String[] {key, entry.getValue()});
        }
    }
}
