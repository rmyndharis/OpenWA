package com.rmyndharis.openwa.model;

/** One photo of a {@link SendAlbumRequest}: {@code url}, or {@code base64} with its image {@code mimetype}. */
public record AlbumItem(String url, String base64, String mimetype, String filename, String caption) {

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder {
        private String url;
        private String base64;
        private String mimetype;
        private String filename;
        private String caption;

        /** Mutually exclusive with {@code base64}. */
        public Builder url(String v) {
            this.url = v;
            return this;
        }

        /** Requires {@code mimetype}. */
        public Builder base64(String v) {
            this.base64 = v;
            return this;
        }

        public Builder mimetype(String v) {
            this.mimetype = v;
            return this;
        }

        /** Max 255 chars. */
        public Builder filename(String v) {
            this.filename = v;
            return this;
        }

        /** Max 1024 chars. */
        public Builder caption(String v) {
            this.caption = v;
            return this;
        }

        public AlbumItem build() {
            return new AlbumItem(url, base64, mimetype, filename, caption);
        }
    }
}
