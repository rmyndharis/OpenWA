package com.rmyndharis.openwa.model;

/**
 * Partial update of a session's configuration — no re-link and no QR scan. {@code autoRejectCalls},
 * {@code linkPreview}, {@code quietHours}, {@code minGapMs} and {@code maxPerHour} apply immediately;
 * {@code maxReconnectAttempts} and {@code reconnectBaseDelay} apply on the next start.
 *
 * <p>The route needs THREE states per field, not two: an absent key leaves the value unchanged, a key
 * sent as explicit null clears it back to the default, and a value sets it. A record of nullable
 * boxes can only express two, because Gson omits nulls by default — so the one operation this route
 * exists for, restoring {@code maxReconnectAttempts} to unlimited (which no in-range number can
 * express), was unreachable. The {@code clear*} flags carry the null case and
 * {@code UpdateSessionConfigRequestSerializer} is what emits it.
 *
 * <p>Build one with {@link #builder()}; a {@code clear} wins over a value for the same field.
 */
public record UpdateSessionConfigRequest(
        Boolean autoRejectCalls,
        Integer maxReconnectAttempts,
        Integer reconnectBaseDelay,
        Boolean linkPreview,
        boolean clearAutoRejectCalls,
        boolean clearMaxReconnectAttempts,
        boolean clearReconnectBaseDelay,
        boolean clearLinkPreview,
        QuietHoursSetting quietHours,
        boolean disableQuietHours,
        boolean clearQuietHours,
        Integer minGapMs,
        boolean clearMinGapMs,
        Integer maxPerHour,
        boolean clearMaxPerHour) {

    /** Back-compatible constructor without the fields of {@code minGapMs} and {@code maxPerHour}. */
    public UpdateSessionConfigRequest(
            Boolean autoRejectCalls,
            Integer maxReconnectAttempts,
            Integer reconnectBaseDelay,
            Boolean linkPreview,
            boolean clearAutoRejectCalls,
            boolean clearMaxReconnectAttempts,
            boolean clearReconnectBaseDelay,
            boolean clearLinkPreview,
            QuietHoursSetting quietHours,
            boolean disableQuietHours,
            boolean clearQuietHours) {
        this(
                autoRejectCalls,
                maxReconnectAttempts,
                reconnectBaseDelay,
                linkPreview,
                clearAutoRejectCalls,
                clearMaxReconnectAttempts,
                clearReconnectBaseDelay,
                clearLinkPreview,
                quietHours,
                disableQuietHours,
                clearQuietHours,
                null,
                false,
                null,
                false);
    }

    /** Back-compatible constructor without the quiet-hours fields. */
    public UpdateSessionConfigRequest(
            Boolean autoRejectCalls,
            Integer maxReconnectAttempts,
            Integer reconnectBaseDelay,
            Boolean linkPreview,
            boolean clearAutoRejectCalls,
            boolean clearMaxReconnectAttempts,
            boolean clearReconnectBaseDelay,
            boolean clearLinkPreview) {
        this(
                autoRejectCalls,
                maxReconnectAttempts,
                reconnectBaseDelay,
                linkPreview,
                clearAutoRejectCalls,
                clearMaxReconnectAttempts,
                clearReconnectBaseDelay,
                clearLinkPreview,
                null,
                false,
                false);
    }

    /** Back-compatible constructor without {@code linkPreview} or {@code clearLinkPreview}. */
    public UpdateSessionConfigRequest(
            Boolean autoRejectCalls,
            Integer maxReconnectAttempts,
            Integer reconnectBaseDelay,
            boolean clearAutoRejectCalls,
            boolean clearMaxReconnectAttempts,
            boolean clearReconnectBaseDelay) {
        this(
                autoRejectCalls,
                maxReconnectAttempts,
                reconnectBaseDelay,
                null,
                clearAutoRejectCalls,
                clearMaxReconnectAttempts,
                clearReconnectBaseDelay,
                false,
                null,
                false,
                false);
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder {
        private Boolean autoRejectCalls;
        private Integer maxReconnectAttempts;
        private Integer reconnectBaseDelay;
        private Boolean linkPreview;
        private boolean clearAutoRejectCalls;
        private boolean clearMaxReconnectAttempts;
        private boolean clearReconnectBaseDelay;
        private boolean clearLinkPreview;
        private QuietHoursSetting quietHours;
        private boolean disableQuietHours;
        private boolean clearQuietHours;
        private Integer minGapMs;
        private boolean clearMinGapMs;
        private Integer maxPerHour;
        private boolean clearMaxPerHour;

        /**
         * Auto-reject incoming calls. Baileys only: whatsapp-web.js stores the flag but cannot reject a
         * call, so calls keep ringing there.
         */
        public Builder autoRejectCalls(Boolean v) {
            this.autoRejectCalls = v;
            return this;
        }

        /** Cap consecutive reconnect attempts (0 disables reconnect entirely). */
        public Builder maxReconnectAttempts(Integer v) {
            this.maxReconnectAttempts = v;
            return this;
        }

        /** Base delay of the reconnect backoff, in milliseconds. */
        public Builder reconnectBaseDelay(Integer v) {
            this.reconnectBaseDelay = v;
            return this;
        }

        /**
         * Link preview for a send-text or send-template that sets neither {@code linkPreview} nor
         * {@code customLinkPreview}.
         */
        public Builder linkPreview(Boolean v) {
            this.linkPreview = v;
            return this;
        }

        /** Send an explicit null for autoRejectCalls, restoring the server default. */
        public Builder clearAutoRejectCalls() {
            this.clearAutoRejectCalls = true;
            return this;
        }

        /** Send an explicit null, restoring UNLIMITED reconnect attempts. */
        public Builder clearMaxReconnectAttempts() {
            this.clearMaxReconnectAttempts = true;
            return this;
        }

        /** Send an explicit null for reconnectBaseDelay, restoring the server default. */
        public Builder clearReconnectBaseDelay() {
            this.clearReconnectBaseDelay = true;
            return this;
        }

        /** Send an explicit null for linkPreview, restoring the engine's own default. */
        public Builder clearLinkPreview() {
            this.clearLinkPreview = true;
            return this;
        }

        /** Set this session's own quiet-hours window. */
        public Builder quietHours(QuietHoursSetting v) {
            this.quietHours = v;
            return this;
        }

        /** Send {@code false}: no quiet hours for this session, even when {@code SEND_QUIET_HOURS} sets them. */
        public Builder disableQuietHours() {
            this.disableQuietHours = true;
            return this;
        }

        /** Send an explicit null for quietHours, so the session follows {@code SEND_QUIET_HOURS} again. */
        public Builder clearQuietHours() {
            this.clearQuietHours = true;
            return this;
        }

        /**
         * Minimum gap between two sends of this session, in whole milliseconds up to 3600000: a send that comes
         * sooner is refused with {@code 429 SEND_PACING_LIMITED}. 0 means no gap for this session, even when
         * {@code SEND_PACING_MIN_GAP_MS} sets one.
         */
        public Builder minGapMs(Integer v) {
            this.minGapMs = v;
            return this;
        }

        /** Send an explicit null for minGapMs, so the session follows {@code SEND_PACING_MIN_GAP_MS} again. */
        public Builder clearMinGapMs() {
            this.clearMinGapMs = true;
            return this;
        }

        /**
         * The most sends of this session in any 60 minutes, up to 10000: one more is refused with
         * {@code 429 SEND_PACING_LIMITED}. 0 means no cap for this session, even when
         * {@code SEND_PACING_MAX_PER_HOUR} sets one.
         */
        public Builder maxPerHour(Integer v) {
            this.maxPerHour = v;
            return this;
        }

        /** Send an explicit null for maxPerHour, so the session follows {@code SEND_PACING_MAX_PER_HOUR} again. */
        public Builder clearMaxPerHour() {
            this.clearMaxPerHour = true;
            return this;
        }

        public UpdateSessionConfigRequest build() {
            return new UpdateSessionConfigRequest(
                    autoRejectCalls,
                    maxReconnectAttempts,
                    reconnectBaseDelay,
                    linkPreview,
                    clearAutoRejectCalls,
                    clearMaxReconnectAttempts,
                    clearReconnectBaseDelay,
                    clearLinkPreview,
                    quietHours,
                    disableQuietHours,
                    clearQuietHours,
                    minGapMs,
                    clearMinGapMs,
                    maxPerHour,
                    clearMaxPerHour);
        }
    }
}
