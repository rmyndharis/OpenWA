package com.rmyndharis.openwa.model;

import com.google.gson.JsonElement;

/**
 * A session's effective runtime configuration.
 *
 * <p>A null {@code maxReconnectAttempts} means unlimited — not unset; a null {@code linkPreview} means
 * the engine's own default.
 *
 * @param autoRejectCalls whether incoming calls are auto-rejected; Baileys only, whatsapp-web.js stores
 *     the flag but cannot reject a call, so calls keep ringing there
 * @param maxReconnectAttempts cap on consecutive reconnect attempts; null means unlimited
 * @param reconnectBaseDelay base delay of the reconnect backoff, in milliseconds
 * @param linkPreview link preview of a send-text or send-template that sets none; null keeps the engine's default
 * @param quietHours this session's own quiet hours as sent: a {@link QuietHoursSetting} object, {@code false}
 *     for none even when {@code SEND_QUIET_HOURS} sets them, or null when it follows {@code SEND_QUIET_HOURS};
 *     kept as JSON because the value is a union (see {@link #quietHoursSetting()})
 * @param minGapMs this session's own minimum gap between two sends, in milliseconds: 0 for none even when
 *     {@code SEND_PACING_MIN_GAP_MS} sets one, or null when it follows {@code SEND_PACING_MIN_GAP_MS}
 * @param maxPerHour this session's own hourly cap, the most sends in any 60 minutes: 0 for none even when
 *     {@code SEND_PACING_MAX_PER_HOUR} sets one, or null when it follows {@code SEND_PACING_MAX_PER_HOUR}
 */
public record SessionConfig(
        Boolean autoRejectCalls,
        Integer maxReconnectAttempts,
        Integer reconnectBaseDelay,
        Boolean linkPreview,
        JsonElement quietHours,
        Integer minGapMs,
        Integer maxPerHour) {

    public SessionConfig {
        // Gson hands a JSON null to a JsonElement component as JsonNull.
        if (quietHours != null && quietHours.isJsonNull()) {
            quietHours = null;
        }
    }

    /** Back-compatible constructor without {@code minGapMs} or {@code maxPerHour}. */
    public SessionConfig(
            Boolean autoRejectCalls,
            Integer maxReconnectAttempts,
            Integer reconnectBaseDelay,
            Boolean linkPreview,
            JsonElement quietHours) {
        this(autoRejectCalls, maxReconnectAttempts, reconnectBaseDelay, linkPreview, quietHours, null, null);
    }

    /** Back-compatible constructor without {@code quietHours}. */
    public SessionConfig(
            Boolean autoRejectCalls, Integer maxReconnectAttempts, Integer reconnectBaseDelay, Boolean linkPreview) {
        this(autoRejectCalls, maxReconnectAttempts, reconnectBaseDelay, linkPreview, null);
    }

    /** Back-compatible constructor without {@code linkPreview}. */
    public SessionConfig(Boolean autoRejectCalls, Integer maxReconnectAttempts, Integer reconnectBaseDelay) {
        this(autoRejectCalls, maxReconnectAttempts, reconnectBaseDelay, null, null);
    }

    /** The session's own quiet-hours window, or null when it has none or follows {@code SEND_QUIET_HOURS}. */
    public QuietHoursSetting quietHoursSetting() {
        if (quietHours == null || !quietHours.isJsonObject()) {
            return null;
        }
        var o = quietHours.getAsJsonObject();
        return new QuietHoursSetting(
                o.has("start") ? o.get("start").getAsInt() : null,
                o.has("end") ? o.get("end").getAsInt() : null,
                o.has("timeZone") && !o.get("timeZone").isJsonNull() ? o.get("timeZone").getAsString() : null);
    }

    /** Whether this session turned quiet hours off ({@code false}), even when {@code SEND_QUIET_HOURS} sets them. */
    public boolean quietHoursDisabled() {
        return quietHours != null
                && quietHours.isJsonPrimitive()
                && quietHours.getAsJsonPrimitive().isBoolean()
                && !quietHours.getAsBoolean();
    }
}
