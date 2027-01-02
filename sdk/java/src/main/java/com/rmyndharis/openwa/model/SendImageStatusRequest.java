package com.rmyndharis.openwa.model;

import java.util.List;

/** Request body for posting an image status. The server expects a nested {@code { image: {...} }} body. */
public record SendImageStatusRequest(StatusMediaInput image, List<String> recipients, String caption, String groupId) {
    /** Back-compat constructor for callers written before {@code groupId} existed; leaves it unset. */
    public SendImageStatusRequest(StatusMediaInput image, List<String> recipients, String caption) {
        this(image, recipients, caption, null);
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder {
        private StatusMediaInput image;
        private List<String> recipients;
        private String groupId;
        private String caption;

        /** Media payload: provide {@code url} OR {@code base64}. */
        public Builder image(StatusMediaInput v) {
            this.image = v;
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

        public SendImageStatusRequest build() {
            return new SendImageStatusRequest(image, recipients, caption, groupId);
        }
    }
}
