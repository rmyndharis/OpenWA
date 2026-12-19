package com.rmyndharis.openwa.errors;

import java.util.List;
import java.util.Map;

/** 409 Conflict: a conflicting state, typically a session that is not ready for the operation, or a keyed send that is pending or may already have been sent (see {@code code()}). An album that went out in part is also a 409 ({@code ALBUM_PARTIALLY_SENT}): do not send it again whole. */
public class OpenWAConflictError extends OpenWAApiError {
    public OpenWAConflictError(String message, int status, Object body, String errorKind) {
        super(message, status, body, errorKind);
    }

    public OpenWAConflictError(
            String message, int status, Object body, String errorKind, Map<String, List<String>> headers) {
        super(message, status, body, errorKind, headers);
    }
}
