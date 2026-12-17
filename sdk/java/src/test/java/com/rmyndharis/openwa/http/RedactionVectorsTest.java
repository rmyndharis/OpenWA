package com.rmyndharis.openwa.http;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;

class RedactionVectorsTest {
    private static final Pattern MARKER_PATTERN = Pattern.compile(" \\[truncated \\d+ bytes\\]$");

    private static JsonObject loadVectors() throws IOException {
        try (InputStream is = RedactionVectorsTest.class.getResourceAsStream("/redaction-vectors.json")) {
            assertNotNull(is, "redaction-vectors.json resource missing");
            return JsonParser.parseReader(new InputStreamReader(is, StandardCharsets.UTF_8)).getAsJsonObject();
        }
    }

    private static String buildCapInput(JsonObject cc) {
        int total = cc.get("totalBytes").getAsInt();
        String fill = cc.get("fillUnit").getAsString();
        String token = cc.get("token").getAsString();
        int insertAt = cc.get("insertAt").getAsInt();
        int repeats = (total + fill.length() - 1) / fill.length();
        StringBuilder sb = new StringBuilder(repeats * fill.length());
        for (int i = 0; i < repeats; i++) {
            sb.append(fill);
        }
        sb.setLength(total);
        sb.replace(insertAt, insertAt + token.length(), token);
        return sb.toString();
    }

    @Test
    void redactionVectorCases() throws IOException {
        JsonObject vectors = loadVectors();
        JsonArray cases = vectors.getAsJsonArray("cases");
        for (JsonElement el : cases) {
            JsonObject tc = el.getAsJsonObject();
            String id = tc.get("id").getAsString();
            String text = tc.get("text").getAsString();
            String requestUrl = tc.get("requestUrl").getAsString();
            String got = Http.redactMessageUrls(text, requestUrl);
            if (tc.has("expectBy")) {
                JsonObject expectBy = tc.getAsJsonObject("expectBy");
                if (expectBy.has("java")) {
                    assertEquals(expectBy.get("java").getAsString(), got, "expectBy[java] for " + id);
                    continue;
                }
            }
            assertEquals(tc.get("expect").getAsString(), got, "case " + id);
            for (JsonElement abs : tc.getAsJsonArray("absent")) {
                String sub = abs.getAsString();
                assertFalse(got.contains(sub), "case " + id + " must not contain " + sub);
            }
        }
    }

    @Test
    void redactionVectorScaling() throws IOException {
        JsonObject vectors = loadVectors();
        int maxStepsPerUnit = vectors.get("maxStepsPerUnit").getAsInt();
        JsonArray scaling = vectors.getAsJsonArray("scaling");
        for (JsonElement el : scaling) {
            JsonObject sc = el.getAsJsonObject();
            String id = sc.get("id").getAsString();
            String unit = sc.get("unit").getAsString();
            int bytes = sc.get("bytes").getAsInt();
            int repeats = Math.max(1, bytes / unit.length());
            String text = unit.repeat(repeats);
            Http.RedactedCounted res = Http.redactMessageUrlsCounted(text, "");
            int limit = maxStepsPerUnit * text.length();
            assertTrue(
                res.steps() <= limit,
                "scaling " + id + " exceeded step bound: " + res.steps() + " > " + limit);
        }
    }

    @Test
    void redactionVectorCap() throws IOException {
        JsonObject vectors = loadVectors();
        int maxUnits = vectors.get("maxInputUnits").getAsInt();
        JsonArray capCases = vectors.getAsJsonArray("cap");
        for (JsonElement el : capCases) {
            JsonObject cc = el.getAsJsonObject();
            String id = cc.get("id").getAsString();
            String text = buildCapInput(cc);
            String got = Http.redactMessageUrls(text, "");
            if (cc.get("expectMarkerOnly").getAsBoolean()) {
                assertEquals(" [truncated " + cc.get("totalBytes").getAsInt() + " bytes]", got, "cap " + id);
                continue;
            }
            assertTrue(MARKER_PATTERN.matcher(got).find(), "missing truncation marker in " + id);
            assertTrue(got.length() <= maxUnits + 64, "output too long in " + id);
            for (JsonElement pres : cc.getAsJsonArray("expectPresent")) {
                String sub = pres.getAsString();
                assertTrue(got.contains(sub), "cap " + id + " missing " + sub);
            }
            for (JsonElement abs : cc.getAsJsonArray("absent")) {
                String sub = abs.getAsString();
                assertFalse(got.contains(sub), "cap " + id + " kept " + sub);
            }
        }
    }
}
