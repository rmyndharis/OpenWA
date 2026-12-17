package com.rmyndharis.openwa;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.rmyndharis.openwa.errors.OpenWAApiError;
import com.rmyndharis.openwa.errors.OpenWAError;
import com.rmyndharis.openwa.http.HttpMethod;
import com.rmyndharis.openwa.http.HttpTransport;
import com.rmyndharis.openwa.model.SuccessResult;
import com.rmyndharis.openwa.support.MockTransport;
import java.io.IOException;
import java.net.ConnectException;
import java.net.URI;
import java.time.Duration;
import java.util.HashMap;
import java.util.Map;
import org.junit.jupiter.api.Test;

class ConfigTest {
    private static ClientConfig.Builder base() {
        return ClientConfig.builder().baseUrl("http://h").apiKey("owa_k1_x");
    }

    @Test
    void rejectsZeroAndNegativeTimeout() {
        assertThrows(IllegalArgumentException.class, () -> base().timeout(Duration.ZERO).build());
        assertThrows(IllegalArgumentException.class, () -> base().timeout(Duration.ofSeconds(-1)).build());
    }

    @Test
    void rejectsMalformedBaseUrl() {
        assertThrows(IllegalArgumentException.class,
            () -> ClientConfig.builder().baseUrl("http://my host:2785").apiKey("owa_k1_x").build());
    }

    @Test
    void rejectsApiKeyWithInteriorControlChar() {
        assertThrows(IllegalArgumentException.class,
            () -> ClientConfig.builder().baseUrl("http://h").apiKey("owa\nk1").build());
    }

    @Test
    void trimsWhitespaceFromBaseUrlAndApiKey() {
        // A trailing newline (e.g. key read from a file/env) must be tolerated, not fatal.
        MockTransport tx = new MockTransport().respond(200, "{\"valid\":true}");
        OpenWAClient c = new OpenWAClient(
            ClientConfig.builder().baseUrl("http://h ").apiKey(" owa_k1_x\n").transport(tx).build());
        c.auth();
        assertEquals("owa_k1_x", tx.lastRequest().headers().get("X-API-Key"));
        assertTrue(tx.lastRequest().url().startsWith("http://h/"));
    }

    @Test
    void aDefaultHeaderValueWithAStrayNewlineIsRefusedWithoutBeingQuoted() {
        Map<String, String> h = new HashMap<>();
        h.put("CF-Access-Client-Secret", "s3cret-token\n");
        IllegalArgumentException e =
            assertThrows(IllegalArgumentException.class, () -> base().defaultHeaders(h).build());
        assertTrue(e.getMessage().contains("CF-Access-Client-Secret"));
        assertFalse(e.getMessage().contains("s3cret-token"));
        Map<String, String> badName = Map.of("X Bad Name", "v");
        assertThrows(IllegalArgumentException.class, () -> base().defaultHeaders(badName).build());
        // A tab and plain printable ASCII are fine.
        base().defaultHeaders(Map.of("X-Trace", "a\tb c")).build();
    }

    @Test
    void defaultHeadersAreCopiedAtBuildTime() {
        Map<String, String> h = new HashMap<>(Map.of("X-Tenant", "a"));
        MockTransport tx = new MockTransport().respond(200, "{\"valid\":true}");
        OpenWAClient c = new OpenWAClient(base().defaultHeaders(h).transport(tx).build());
        h.put("X-Tenant", "b");
        c.auth();
        assertEquals("a", tx.lastRequest().headers().get("X-Tenant"));
    }

    @Test
    void rejectsNullDefaultHeaderValue() {
        Map<String, String> h = new HashMap<>();
        h.put("X-Trace", null);
        assertThrows(IllegalArgumentException.class, () -> base().defaultHeaders(h).build());
    }

    @Test
    void transportIllegalArgumentIsWrappedAsOpenWAError() {
        HttpTransport bad = req -> {
            throw new IllegalArgumentException("restricted header name: \"Host\"");
        };
        OpenWAClient c = new OpenWAClient(base().transport(bad).build());
        OpenWAError e = assertThrows(OpenWAError.class,
            () -> c.request(HttpMethod.GET, "/x", null, null, SuccessResult.class));
        assertTrue(e.getMessage().contains("Invalid request"));
    }

    @Test
    void aRefusedHeaderValueIsNotRepeatedButARefusedHeaderNameIsNamed() {
        HttpTransport badValue = req -> {
            throw new IllegalArgumentException("invalid header value: \"s3cret-token\"");
        };
        OpenWAError value = assertThrows(OpenWAError.class,
            () -> new OpenWAClient(base().transport(badValue).build())
                .request(HttpMethod.GET, "/x", null, null, SuccessResult.class));
        assertFalse(value.getMessage().contains("s3cret-token"));
        assertTrue(value.getMessage().contains("header value"));

        HttpTransport restricted = req -> {
            throw new IllegalArgumentException("restricted header name: \"Host\"");
        };
        OpenWAError name = assertThrows(OpenWAError.class,
            () -> new OpenWAClient(base().transport(restricted).build())
                .request(HttpMethod.GET, "/x", null, null, SuccessResult.class));
        assertTrue(name.getMessage().contains("restricted header name: \"Host\""));
    }

    @Test
    void anApiKeyWithAnInnerSpaceIsAcceptedAsTheGatewayAndOtherClientsTakeIt() {
        MockTransport tx = new MockTransport().respond(200, "{\"valid\":true}");
        new OpenWAClient(ClientConfig.builder().baseUrl("http://h").apiKey("correct horse battery staple\n").transport(tx).build()).auth();
        assertEquals("correct horse battery staple", tx.lastRequest().headers().get("X-API-Key"));
    }

    @Test
    void rejectsApiKeyWithNonAsciiCharacterWithoutEchoingIt() {
        // A zero-width space is a common copy artifact; the JDK would quote the whole key when it
        // refused the header, so the key is refused here and never repeated.
        String key = "owa_k1_0123456789abcdef\u200b";
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
            () -> ClientConfig.builder().baseUrl("http://h").apiKey(key).build());
        assertFalse(e.getMessage().contains("owa_k1_0123456789abcdef"));
    }

    @Test
    void transportFailureWithoutDetailTextNamesTheExceptionAndKeepsTheCause() {
        ConnectException refused = new ConnectException();
        HttpTransport down = req -> {
            throw refused;
        };
        OpenWAClient c = new OpenWAClient(base().transport(down).build());
        OpenWAError e = assertThrows(OpenWAError.class,
            () -> c.request(HttpMethod.GET, "/x", null, null, SuccessResult.class));
        assertTrue(e.getMessage().endsWith(": ConnectException"), e.getMessage());
        assertSame(refused, e.getCause());
    }

    @Test
    void malformedOrHostlessBaseUrlIsRefusedWithoutRepeatingAnyPart() {
        for (String bad : new String[] {
            "http://proxyuser:proxypass@my host:2785/gw?token=topsecret#frag",
            "//h.example",
            "https:/h.invalid",
            "https:\\h",
            "https:\\\\u:SECRET@h.invalid",
            "https://u:SE/CRET@h.invalid",
            "https://u:SE\\CRET@h.invalid",
            "https://:8080",
            "unix:/run/gw.sock",
            "file:///etc/passwd",
            "mailto:a@b.com",
        }) {
            IllegalArgumentException e = assertThrows(
                IllegalArgumentException.class,
                () -> ClientConfig.builder().baseUrl(bad).apiKey("owa_k1_x").build(),
                bad);
            assertTrue(e.getMessage().contains("must be an absolute URL with a host"), e.getMessage());
            assertNull(e.getCause());
            for (String secret : new String[] {
                "proxyuser", "proxypass", "my host", "2785", "topsecret", "frag",
                "SECRET", "CRET", "u:SE", "h.invalid", "h.example", "8080", "gw.sock", "passwd", "a@b.com",
            }) {
                assertFalse(e.getMessage().contains(secret), bad + " leaked " + secret + ": " + e.getMessage());
            }
        }
        for (String valid : new String[] {
            " https://gw.example \n",
            "http://localhost:2785/openwa",
            "https://u:p@gw.example",
            "HTTP://openwa:2785",
        }) {
            ClientConfig.builder().baseUrl(valid).apiKey("owa_k1_x").build();
        }
    }

    @Test
    void clientErrorPathsAndTransportExceptionsRedactQueryFragmentAndUrls() {
        String dirtyPath = "/api/sessions?token=topsecret#frag";
        String dirtyBase = "https://proxyuser:proxypass@api.example.com";

        // URI.create IllegalArgumentException (e.g. illegal space in path/query) redacts URL and path.
        HttpTransport uriCreateTx = req -> {
            URI.create(req.url());
            return null;
        };
        OpenWAClient uriClient = new OpenWAClient(
            ClientConfig.builder().baseUrl(dirtyBase).apiKey("owa_k1_x").transport(uriCreateTx).build());
        OpenWAError badUriErr = assertThrows(
            OpenWAError.class,
            () -> uriClient.request(HttpMethod.GET, "/api/bad path?token=topsecret#frag", null, null, SuccessResult.class));
        for (String secret : new String[] {"proxyuser", "proxypass", "topsecret", "frag"}) {
            assertFalse(badUriErr.getMessage().contains(secret), badUriErr.getMessage());
        }
        assertTrue(badUriErr.getMessage().contains("GET /api/bad path"), badUriErr.getMessage());

        // IOException with embedded proxy/request URLs redacts both message URLs and path.
        HttpTransport ioTx = req -> {
            throw new IOException("connect failed via socks5h://su:sp@proxy.local:1080/p?a=1 for " + req.url());
        };
        OpenWAClient ioClient = new OpenWAClient(
            ClientConfig.builder().baseUrl(dirtyBase).apiKey("owa_k1_x").transport(ioTx).build());
        OpenWAError ioErr = assertThrows(
            OpenWAError.class,
            () -> ioClient.request(HttpMethod.GET, dirtyPath, null, null, SuccessResult.class));
        for (String secret : new String[] {"proxyuser", "proxypass", "topsecret", "frag", "su:sp", "a=1"}) {
            assertFalse(ioErr.getMessage().contains(secret), ioErr.getMessage());
        }
        assertTrue(ioErr.getMessage().contains("socks5h://proxy.local:1080/p"), ioErr.getMessage());
        assertNull(ioErr.getCause());

        // InterruptedException strips query/fragment from path.
        HttpTransport intrTx = req -> {
            throw new InterruptedException("stop");
        };
        OpenWAClient intrClient = new OpenWAClient(
            ClientConfig.builder().baseUrl(dirtyBase).apiKey("owa_k1_x").transport(intrTx).build());
        try {
            OpenWAError intrErr = assertThrows(
                OpenWAError.class,
                () -> intrClient.request(HttpMethod.GET, dirtyPath, null, null, SuccessResult.class));
            assertFalse(intrErr.getMessage().contains("topsecret"), intrErr.getMessage());
            assertFalse(intrErr.getMessage().contains("frag"), intrErr.getMessage());
            assertTrue(intrErr.getMessage().contains("GET /api/sessions"), intrErr.getMessage());
        } finally {
            Thread.interrupted();
        }

        // JSON decode errors (request and requestList) and API errors strip query/fragment from path.
        MockTransport mock = new MockTransport()
            .respond(200, "not-json")
            .respond(200, "not-json")
            .respond(400, "{\"statusCode\":400,\"message\":\"bad\"}");
        OpenWAClient mockClient = new OpenWAClient(
            ClientConfig.builder().baseUrl(dirtyBase).apiKey("owa_k1_x").transport(mock).build());

        OpenWAError parseErr = assertThrows(
            OpenWAError.class,
            () -> mockClient.request(HttpMethod.GET, dirtyPath, null, null, SuccessResult.class));
        assertFalse(parseErr.getMessage().contains("topsecret"), parseErr.getMessage());
        assertFalse(parseErr.getMessage().contains("frag"), parseErr.getMessage());

        OpenWAError listParseErr = assertThrows(
            OpenWAError.class,
            () -> mockClient.requestList(HttpMethod.GET, dirtyPath, null, null, SuccessResult.class));
        assertFalse(listParseErr.getMessage().contains("topsecret"), listParseErr.getMessage());
        assertFalse(listParseErr.getMessage().contains("frag"), listParseErr.getMessage());

        OpenWAApiError apiErr = assertThrows(
            OpenWAApiError.class,
            () -> mockClient.request(HttpMethod.GET, dirtyPath, null, null, SuccessResult.class));
        assertFalse(apiErr.getMessage().contains("topsecret"), apiErr.getMessage());
        assertFalse(apiErr.getMessage().contains("frag"), apiErr.getMessage());
        assertTrue(apiErr.getMessage().contains("GET /api/sessions:"), apiErr.getMessage());
    }

    @Test
    void transportErrorDropsDirtyCauseOrSuppressedButPreservesCleanCause() {
        // Clean outer IOException wrapping a dirty cause drops cause.
        HttpTransport dirtyCauseTx = req -> {
            IOException inner = new IOException("proxy socks5h://su:sp@proxy.local:1080/p?token=secret refused");
            throw new IOException("connect failed", inner);
        };
        OpenWAClient dirtyCauseClient = new OpenWAClient(base().transport(dirtyCauseTx).build());
        OpenWAError dirtyCauseErr = assertThrows(
            OpenWAError.class,
            () -> dirtyCauseClient.request(HttpMethod.GET, "/api/sessions", null, null, SuccessResult.class));
        assertTrue(dirtyCauseErr.getMessage().contains("connect failed"), dirtyCauseErr.getMessage());
        assertNull(dirtyCauseErr.getCause());

        // Clean outer IOException carrying a dirty suppressed throwable drops cause.
        HttpTransport dirtySuppressedTx = req -> {
            IOException outer = new IOException("connect failed");
            outer.addSuppressed(new IOException("fallback https://u:p@backup.example/x?k=secret failed"));
            throw outer;
        };
        OpenWAClient dirtySuppressedClient = new OpenWAClient(base().transport(dirtySuppressedTx).build());
        OpenWAError dirtySuppressedErr = assertThrows(
            OpenWAError.class,
            () -> dirtySuppressedClient.request(HttpMethod.GET, "/api/sessions", null, null, SuccessResult.class));
        assertNull(dirtySuppressedErr.getCause());

        // Clean ConnectException with clean cause preserves exact cause identity.
        ConnectException cleanConn = new ConnectException("connection refused");
        HttpTransport cleanTx = req -> {
            throw cleanConn;
        };
        OpenWAClient cleanClient = new OpenWAClient(base().transport(cleanTx).build());
        OpenWAError cleanErr = assertThrows(
            OpenWAError.class,
            () -> cleanClient.request(HttpMethod.GET, "/api/sessions", null, null, SuccessResult.class));
        assertSame(cleanConn, cleanErr.getCause());
    }

    @Test
    void transportSecurityExceptionIsWrappedRedactedAndDropsDirtyCause() {
        String dirtyBase = "https://proxyuser:proxypass@api.example.com";
        HttpTransport dirtySecTx = req -> {
            throw new SecurityException("access denied for " + req.url() + " via socks5h://su:sp@proxy.local:1080/p?k=1");
        };
        OpenWAClient dirtyClient = new OpenWAClient(
            ClientConfig.builder().baseUrl(dirtyBase).apiKey("owa_k1_x").transport(dirtySecTx).build());
        OpenWAError dirtyErr = assertThrows(
            OpenWAError.class,
            () -> dirtyClient.request(HttpMethod.GET, "/api/sessions?token=topsecret#frag", null, null, SuccessResult.class));
        for (String secret : new String[] {"proxyuser", "proxypass", "topsecret", "frag", "su:sp", "k=1"}) {
            assertFalse(dirtyErr.getMessage().contains(secret), dirtyErr.getMessage());
        }
        assertTrue(dirtyErr.getMessage().contains("GET /api/sessions"), dirtyErr.getMessage());
        assertTrue(dirtyErr.getMessage().contains("socks5h://proxy.local:1080/p"), dirtyErr.getMessage());
        assertNull(dirtyErr.getCause());

        // Clean outer SecurityException wrapping a dirty cause drops cause.
        HttpTransport dirtyCauseSecTx = req -> {
            throw new SecurityException("access denied", new SecurityException("denied https://u:p@h/a?k=secret"));
        };
        OpenWAClient dirtyCauseClient = new OpenWAClient(base().transport(dirtyCauseSecTx).build());
        OpenWAError dirtyCauseErr = assertThrows(
            OpenWAError.class,
            () -> dirtyCauseClient.request(HttpMethod.GET, "/api/sessions", null, null, SuccessResult.class));
        assertNull(dirtyCauseErr.getCause());

        // Clean SecurityException preserves exact cause identity.
        SecurityException cleanSec = new SecurityException("policy denied");
        HttpTransport cleanSecTx = req -> {
            throw cleanSec;
        };
        OpenWAClient cleanClient = new OpenWAClient(base().transport(cleanSecTx).build());
        OpenWAError cleanErr = assertThrows(
            OpenWAError.class,
            () -> cleanClient.request(HttpMethod.GET, "/api/sessions", null, null, SuccessResult.class));
        assertSame(cleanSec, cleanErr.getCause());
    }
}
