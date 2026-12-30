package com.rmyndharis.openwa.model;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonSerializationContext;
import com.google.gson.JsonSerializer;
import java.lang.reflect.Type;

/**
 * Emits only the fields the caller actually addressed: a {@code clear*} flag becomes an explicit
 * null, a non-null box becomes its value, and a field that is neither is left out so the server
 * leaves it unchanged.
 *
 * <p>Registered only on the client's dedicated null-emitting Gson, which uses {@code serializeNulls()}
 * so the explicit nulls emitted here survive the writer, and which {@code bodySerializer()} selects
 * for this type. The shared Gson must not use {@code serializeNulls()}: it would turn every unset
 * field of every other request body into an explicit null.
 */
public final class UpdateSessionConfigRequestSerializer implements JsonSerializer<UpdateSessionConfigRequest> {
    @Override
    public JsonElement serialize(UpdateSessionConfigRequest src, Type type, JsonSerializationContext ctx) {
        JsonObject out = new JsonObject();
        if (src.clearAutoRejectCalls()) {
            out.add("autoRejectCalls", null);
        } else if (src.autoRejectCalls() != null) {
            out.addProperty("autoRejectCalls", src.autoRejectCalls());
        }
        if (src.clearMaxReconnectAttempts()) {
            out.add("maxReconnectAttempts", null);
        } else if (src.maxReconnectAttempts() != null) {
            out.addProperty("maxReconnectAttempts", src.maxReconnectAttempts());
        }
        if (src.clearReconnectBaseDelay()) {
            out.add("reconnectBaseDelay", null);
        } else if (src.reconnectBaseDelay() != null) {
            out.addProperty("reconnectBaseDelay", src.reconnectBaseDelay());
        }
        if (src.clearLinkPreview()) {
            out.add("linkPreview", null);
        } else if (src.linkPreview() != null) {
            out.addProperty("linkPreview", src.linkPreview());
        }
        if (src.clearQuietHours()) {
            out.add("quietHours", null);
        } else if (src.disableQuietHours()) {
            out.addProperty("quietHours", false);
        } else if (src.quietHours() != null) {
            // Built by hand: this Gson serialises nulls, and the server refuses an explicit null timeZone.
            JsonObject window = new JsonObject();
            window.addProperty("start", src.quietHours().start());
            window.addProperty("end", src.quietHours().end());
            if (src.quietHours().timeZone() != null) {
                window.addProperty("timeZone", src.quietHours().timeZone());
            }
            out.add("quietHours", window);
        }
        if (src.clearMinGapMs()) {
            out.add("minGapMs", null);
        } else if (src.minGapMs() != null) {
            out.addProperty("minGapMs", src.minGapMs());
        }
        if (src.clearMaxPerHour()) {
            out.add("maxPerHour", null);
        } else if (src.maxPerHour() != null) {
            out.addProperty("maxPerHour", src.maxPerHour());
        }
        return out;
    }
}
