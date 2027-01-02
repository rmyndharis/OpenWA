package com.rmyndharis.openwa.model;

import java.util.List;

/** Request body for posting a video status. The server expects a nested {@code { video: {...} }} body. */
public record SendVideoStatusRequest(StatusMediaInput video, List<String> recipients, String caption, String groupId) {
    /** Back-compat constructor for callers written before {@code groupId} existed; leaves it unset. */
    public SendVideoStatusRequest(StatusMediaInput video, List<String> recipients, String caption) {
        this(video, recipients, caption, null);
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder {
        private StatusMediaInput video;
        private List<String> recipients;
        private String groupId;
        private String caption;

        /** Media payload: provide {@code url} OR {@code base64}. */
        public Builder video(StatusMediaInput v) {
            this.video = v;
            return this;
        }

        /** Recipient JIDs. Required on the Baileys engine (absent/empty → 400); omit on whatsapp-web.js, which broadcasts instead. */
        public Builder recipients(List<String> v) {
            this.recipients = v;
            return this;
        }

        /** Post to this group ({@code <id>@g.us}) as a group status instead. Baileys only, without recipients. */
        public Builder groupId(String v) {
            this.groupId = v;
            return this;
        }

        public Builder caption(String v) {
            this.caption = v;
            return this;
        }

        public SendVideoStatusRequest build() {
            return new SendVideoStatusRequest(video, recipients, caption, groupId);
        }
    }
}
