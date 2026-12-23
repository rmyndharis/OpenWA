package com.rmyndharis.openwa.http;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.Gson;
import java.net.URI;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import org.junit.jupiter.api.Test;

class HttpTest {
    final Gson gson = new Gson();

    @Test
    void encodeSegmentKeepsWhatsappIdCharsReadable() {
        assertEquals("628123@c.us", Http.encodeSegment("628123@c.us"));
        assertEquals("a%2Fb", Http.encodeSegment("a/b"));
        assertEquals("a%23b", Http.encodeSegment("a#b"));
        assertEquals("a%3Fb", Http.encodeSegment("a?b"));
        assertEquals("1:2+3", Http.encodeSegment("1:2+3"));
    }

    @Test
    void encodeSegmentRefusesEmptyAndDotSegments() {
        for (String id : new String[] {"", ".", ".."}) {
            assertThrows(IllegalArgumentException.class, () -> Http.encodeSegment(id), id);
        }
        // Dots inside an id are not a dot segment.
        assertEquals("a.b", Http.encodeSegment("a.b"));
        assertEquals("...", Http.encodeSegment("..."));
    }

    @Test
    void buildUrlRefusesDotSegmentsButKeepsEmptyOnes() {
        for (String path : new String[] {
            "/api/sessions/s1/..",
            "/api/./x",
            "/api/sessions/s1/labels/%2E%2e",
            "/api/sessions/s1/contacts/..\\x",
            "/api/sessions/s1/contacts/.\\x",
            "/api/sessions/s1/contacts/%2e%2e\\x",
            "/api/sessions/s1/contacts/x\\..",
        }) {
            assertThrows(IllegalArgumentException.class, () -> Http.buildUrl("http://h", path, null, gson), path);
        }
        assertEquals("http://h/api/sessions/", Http.buildUrl("http://h", "/api/sessions/", null, gson));
        assertEquals("http://h/a//b", Http.buildUrl("http://h", "/a//b", null, gson));
        assertEquals("http://h/api/labels/a.b?x=/..", Http.buildUrl("http://h", "/api/labels/a.b?x=/..", null, gson));
    }

    @Test
    void buildUrlRefusesPathWithoutLeadingSlash() {
        // Appended to the base, these would change the host the request and its API key go to.
        for (String path : new String[] {".evil.example/x", "@evil.example/x", "api/sessions", ""}) {
            assertThrows(IllegalArgumentException.class, () -> Http.buildUrl("https://api.example.com", path, null, gson), path);
        }
    }

    @Test
    void buildUrlStripsTrailingSlashAndPreservesPrefix() {
        assertEquals("http://h:2785/api/sessions", Http.buildUrl("http://h:2785/", "/api/sessions", null, gson));
        assertEquals("http://h/v1/api/sessions", Http.buildUrl("http://h/v1", "/api/sessions", null, gson));
    }

    @Test
    void buildUrlSerializesQueryOmittingNulls() {
        String url = Http.buildUrl("http://h", "/m", new Query("x@c.us", 50, null), gson);
        assertTrue(url.startsWith("http://h/m?"));
        assertTrue(url.contains("chatId=x%40c.us") || url.contains("chatId=x@c.us"));
        assertTrue(url.contains("limit=50"));
        assertFalse(url.contains("cursor"));
    }

    @Test
    void buildUrlAppendsQueryToPathThatAlreadyHasOne() {
        // A second "?" would fold the query into the last value of the path's own query string.
        assertEquals(
            "http://h/m?a=1&limit=50",
            Http.buildUrl("http://h", "/m?a=1", new Query(null, 50, null), gson));
    }

    @Test
    void buildUrlAppendsQueryBeforeFragment() {
        String[][] cases = {
            {"/m#part", "limit=50", "part"},
            {"/m?a=1#part", "a=1&limit=50", "part"},
            {"/m#part?x=2", "limit=50", "part?x=2"}
        };
        for (String[] row : cases) {
            URI uri = URI.create(Http.buildUrl("https://h/v1", row[0], new Query(null, 50, null), gson));
            assertEquals("h", uri.getRawAuthority(), row[0]);
            assertEquals("/v1/m", uri.getRawPath(), row[0]);
            assertEquals(row[1], uri.getRawQuery(), row[0]);
            assertEquals(row[2], uri.getRawFragment(), row[0]);
        }
    }

    @Test
    void buildUrlLeavesFragmentAloneWhenNoQueryValuesAreAdded() {
        String original = "https://h/v1/m?a=1#part?x=2";
        assertEquals(original, Http.buildUrl("https://h/v1", "/m?a=1#part?x=2", null, gson));
        assertEquals(original, Http.buildUrl("https://h/v1", "/m?a=1#part?x=2", Map.of(), gson));
        assertEquals(original, Http.buildUrl("https://h/v1", "/m?a=1#part?x=2", new Query(null, null, null), gson));
    }

    @Test
    void mergeHeadersAuthAndJsonWin() {
        Map<String, String> defaults = new LinkedHashMap<>();
        defaults.put("Content-Type", "text/plain");
        defaults.put("X-App", "1");
        Map<String, String> per = Map.of("X-Trace", "abc");
        Map<String, String> out = Http.mergeHeaders(defaults, per, "owa_k1_secret");
        assertEquals("application/json", out.get("Content-Type"));
        assertEquals("owa_k1_secret", out.get("X-API-Key"));
        assertEquals("1", out.get("X-App"));
        assertEquals("abc", out.get("X-Trace"));
    }

    @Test
    void mergeHeadersDropsCallerCopiesThatDifferOnlyInCase() {
        // Header names are case-insensitive: a lowercase copy left in the map is sent alongside ours.
        Map<String, String> defaults = Map.of("x-api-key", "EVIL", "content-type", "text/plain");
        Map<String, String> out = Http.mergeHeaders(defaults, null, "owa_k1_secret");
        assertEquals(Map.of("Content-Type", "application/json", "X-API-Key", "owa_k1_secret"), out);
    }

    @Test
    void mergeHeadersFoldsCustomHeadersCaseInsensitively() {
        Map<String, String> customOut = Http.mergeHeaders(
            Map.of("x-custom", "1", "X-Keep", "a"),
            Map.of("X-Custom", "2"),
            "owa_k1_secret");
        assertEquals(
            Map.of("X-Custom", "2", "X-Keep", "a", "Content-Type", "application/json", "X-API-Key", "owa_k1_secret"),
            customOut);

        Map<String, String> idemOut = Http.mergeHeaders(
            Map.of("idempotency-key", "old"),
            Map.of("Idempotency-Key", "new"),
            "owa_k1_secret");
        assertEquals(
            Map.of("Idempotency-Key", "new", "Content-Type", "application/json", "X-API-Key", "owa_k1_secret"),
            idemOut);
    }

    private record Query(String chatId, Integer limit, String cursor) {}

    @Test
    void requestToStringShowsNeitherTheApiKeyNorTheBody() {
        // A logging transport prints the request it is handed.
        HttpRequestData req = new HttpRequestData(HttpMethod.POST, "https://h/api/x",
            Map.of("X-API-Key", "owa_k1_secret"), "{\"text\":\"private words\"}", Duration.ofSeconds(5));
        String text = req.toString();
        assertFalse(text.contains("owa_k1_secret"), text);
        assertFalse(text.contains("private words"), text);
        assertTrue(text.contains("POST https://h/api/x") || text.contains("https://h/api/x"), text);
    }

    @Test
    void buildUrlStripsMultipleTrailingSlashes() {
        assertEquals("http://h:2785/api/sessions", Http.buildUrl("http://h:2785///", "/api/sessions", null, gson));
        assertEquals("http://h/v1/api/sessions", Http.buildUrl("http://h/v1///", "/api/sessions", null, gson));
    }

    @Test
    void buildUrlValidationErrorsStripQueryFragmentAndCredentials() {
        for (String badPath : new String[] {
            "api/sessions?token=topsecret#frag",
            "https://u:p@evil.example/x?token=topsecret#frag",
            "/api/sessions/../secret?token=topsecret#frag",
        }) {
            IllegalArgumentException e = assertThrows(
                IllegalArgumentException.class, () -> Http.buildUrl("https://api.example.com", badPath, null, gson));
            assertFalse(e.getMessage().contains("topsecret"), e.getMessage());
            assertFalse(e.getMessage().contains("frag"), e.getMessage());
            assertFalse(e.getMessage().contains("u:p"), e.getMessage());
        }
    }

    @Test
    void redactUrlStripsCredentialsQueryAndFragmentOnValidAndMalformedUrls() {
        assertEquals(
            "https://api.example.com:8443/api/sessions",
            Http.redactUrl("https://proxyuser:proxypass@api.example.com:8443/api/sessions?token=topsecret#frag"));
        assertEquals(
            "socks5h://proxy.internal:1080/tunnel",
            Http.redactUrl("socks5h://socksuser:sockspass@proxy.internal:1080/tunnel?auth=hidden#f"));
        assertEquals(
            "http://my host:2785/api/sessions",
            Http.redactUrl("http://baduser:p@ss@my host:2785/api/sessions?token=secret#frag"));
        assertEquals(
            "https://[::1]:8080/api/sessions",
            Http.redactUrl("https://u:p@[::1]:8080/api/sessions?k=v#frag"));
    }

    @Test
    void requestToStringRedactsUrlCredentialsQueryAndFragment() {
        HttpRequestData req = new HttpRequestData(
            HttpMethod.GET,
            "https://proxyuser:proxypass@api.example.com/api/sessions?token=topsecret#frag",
            Map.of("X-API-Key", "owa_k1_secret"),
            null,
            Duration.ofSeconds(5));
        String text = req.toString();
        assertTrue(text.contains("https://api.example.com/api/sessions"), text);
        for (String secret : new String[] {"proxyuser", "proxypass", "topsecret", "frag", "owa_k1_secret"}) {
            assertFalse(text.contains(secret), text);
        }
    }

    @Test
    void redactMessageUrlsHandlesAdjacentAndNestedUrls() {
        assertEquals("https://h/a,https://h2/b", Http.redactMessageUrls("https://u:p@h/a,https://u2:p2@h2/b", null));
        assertEquals("https://h/a;https://h2/b", Http.redactMessageUrls("https://u:p@h/a;https://u2:p2@h2/b", null));
        assertEquals("[https://h/a,https://h2/b]", Http.redactMessageUrls("[https://u:p@h/a,https://u2:p2@h2/b]", null));
        assertEquals("http://http://h/a", Http.redactMessageUrls("http://http://u:p@h/a", null));
        assertEquals("http://http://h/a", Http.redactMessageUrls("http://http://u:p@h/a?s=1", null));
        assertEquals("https://h/proxy/https://t/b", Http.redactMessageUrls("https://h/proxy/https://u:p@t/b", null));
        assertEquals("https://h/a", Http.redactMessageUrls("https://u:p@h/a?tokens=secret1,secret2", null));
        assertEquals("https://h/a", Http.redactMessageUrls("https://u:p@h/a?next=https://u2:p2@h2/b&x=1", null));
        assertEquals("https://h/a", Http.redactMessageUrls("https://u:p@h/a#https://u2:p2@h2/b", null));
        assertEquals("http://[::1]:8080,https://h2/b", Http.redactMessageUrls("http://[::1]:8080,https://u2:p2@h2/b", null));
    }

    @Test
    void redactMessageUrlsHandlesExtendedQueryAndEmbeddedSeparators() {
        assertEquals(
            "redirect http://host/api",
            Http.redactMessageUrls("redirect http://host/api?limit=10&token=SECRET", "http://host/api?limit=10"));
        assertEquals(
            "Invalid URI: https://my host:2785/api",
            Http.redactMessageUrls(
                "Invalid URI: https://u:p@my host:2785/api?limit=10&token=SECRET",
                "https://u:p@my host:2785/api?limit=10"));

        String[][] cases = {
            {"err http://u1:p1@h1/foo/://bar?secret=1", "u1:p1", "secret=1"},
            {"err http://u1:p1@h1/foo/://u2:p2@h2/bar?secret=1", "u1:p1", "u2:p2", "secret=1"},
            {"err https://://user:pw@host/a?secret=1", "user:pw", "secret=1"},
            {"err http://123://user:pw@host/a?secret=1", "user:pw", "secret=1"},
            {"proxy http://user:my_SECRET_pw://b@host/path?s=1 failed", "my_SECRET_pw", "s=1", "user:"},
            {"proxy http://user:pw://b@host/path?s=1 failed", "user:pw", "s=1"},
            {"https://u1:p1@h1/a,https://u2:p2@h2/b", "u1:p1", "u2:p2"},
            {"http://http://u:p@h/a?s=1", "u:p", "s=1"},
            {"https://h/a?tokens=s1,s2", "tokens", "s1", "s2"},
        };
        for (String[] row : cases) {
            String out = Http.redactMessageUrls(row[0], null);
            for (int i = 1; i < row.length; i++) {
                assertFalse(out.contains(row[i]), row[0] + " leaked " + row[i] + " in " + out);
            }
        }
        assertEquals(
            "err http://h/api/sessions/s1/contacts/628123@c.us",
            Http.redactMessageUrls("err http://h/api/sessions/s1/contacts/628123@c.us", null));
    }

    @Test
    void redactMessageUrlsHandlesDelimiterRawUrlsAndOpaqueSchemes() {
        assertEquals(
            "err http://host/api/items(1)",
            Http.redactMessageUrls("err http://host/api/items(1)?token=SECRET", "http://host/api/items(1)"));
        assertEquals(
            "err http://host/api/items(1)/sub",
            Http.redactMessageUrls("err http://host/api/items(1)/sub?token=SECRET", "http://host/api/items(1)"));
        assertEquals(
            "err http://host/a(1)/b(2)",
            Http.redactMessageUrls("err http://u:SECRET@host/a(1)/b(2)?k=SECRET2", "http://u:SECRET@host/a(1)"));
        assertEquals(
            "http://example.com,https://h2/b",
            Http.redactMessageUrls("http://u:p@example.com,https://u2:p2@h2/b?s=1", null));

        String[][] opaqueCases = {
            {"mailto:foo://user:SECRET@evil.com/x?q=1", "mailto:foo://evil.com/x"},
            {"foo/bar://user:SECRET@evil.com/x?q=1", "foo/bar://evil.com/x"},
            {"bad_scheme://user:SECRET@evil.com/x?q=1", "bad_scheme://evil.com/x"},
            {"123://user:SECRET@evil.com/x?q=1", "123://evil.com/x"},
            {"foo_://u:LEAKME@proxy.local/a?k=1", "foo_://proxy.local/a"},
        };
        for (String[] row : opaqueCases) {
            String out = Http.redactUrl(row[0]);
            assertEquals(row[1], out, row[0]);
            assertFalse(out.contains("SECRET"), out);
            assertFalse(out.contains("LEAKME"), out);
        }
    }

    @Test
    void redactMessageUrlsHandlesSchemeLessProtoRelMultiSlashSubDelimsC0AndRepeatedRawUrl() {
        String[][] messageCases = {
            {"err ://user:SECRET@host/a?token=1", "err ://host/a"},
            {"err 123://user:SECRET@host/a?token=1", "err 123://host/a"},
            {"err foo_://user:SECRET@host/a?token=1", "err foo_://host/a"},
            {"err ://", "err ://"},
            {"//user:SECRET@api.example/v1?token=1#frag", "//api.example/v1"},
            {"parse \"//user:secretpass@api.example:badport/api/sessions?token=SECRET\": invalid port",
                "parse \"//api.example:badport/api/sessions\": invalid port"},
            {"redirect //api.example/v1?token=SECRET#frag", "redirect //api.example/v1"},
            {"https:///user:SECRET@api.example/v1?token=1#frag", "https:///api.example/v1"},
            {"https://///user:SECRET@api.example:badport/v1?token=1", "https://///api.example:badport/v1"},
            {"https://u1:p1@h1/a,//u2:p2@h2/b?s=1", "https://h1/a,//h2/b"},
            {"// this is a comment ? keep @ keep", "// this is a comment ? keep @ keep"},
            {"//plain/path/628123@c.us", "//plain/path/628123@c.us"},
            {"err https://user:p(a)s's@api.example.com/v1?token=SECRET", "err https://api.example.com/v1"},
            {"err https://user:p)ss@api.example.com/v1?token=SECRET", "err https://api.example.com/v1"},
            {"err (https://user:p(a)s's@api.example.com/v1?token=SECRET)", "err (https://api.example.com/v1)"},
            {"err (https://user:p(a)s@api.example.com)", "err (https://api.example.com)"},
            {"err 'https://user:p(1)@api.example.com'", "err 'https://api.example.com'"},
            {"err (https://api.example.com)@after", "err (https://api.example.com)@after"},
            {"err 'https://api.example.com'@after", "err 'https://api.example.com'@after"},
            {"err https://u:SECRET@host/a\u0001tail", "err https://host/a\u0001tail"},
            {"err https://u:SECRET@host/a?k=1\u0000tail", "err https://host/a\u0000tail"},
        };
        for (String[] row : messageCases) {
            assertEquals(row[1], Http.redactMessageUrls(row[0], null), row[0]);
        }

        String[][] rawCases = {
            {"//user:SECRET@host:8080/p?k=1#f", "//host:8080/p"},
            {"//user:p@ss@host:badport/p?k=1", "//host:badport/p"},
            {"https:///user:SECRET@host/p?k=1#f", "https:///host/p"},
            {"https://///user:SECRET@host:badport/p?k=1", "https://///host:badport/p"},
        };
        for (String[] row : rawCases) {
            assertEquals(row[1], Http.redactUrl(row[0]), row[0]);
        }

        // C0 control terminates subpath lookahead in replaceRawUrl.
        assertEquals(
            "err /a(1)/sub\u0001other?keep=1",
            Http.redactMessageUrls("err /a(1)/sub\u0001other?keep=1", "/a(1)"));

        // Repeated scheme-less delimiter rawUrl strips trailing query (step-count scaling is checked in RedactionVectorsTest.java).
        String base = "/a(1)".repeat(4000);
        String gotRep = Http.redactMessageUrls(base + "?token=SECRET", "/a(1)");
        assertFalse(gotRep.contains("SECRET"));
        assertEquals(base, gotRep);
    }
}
