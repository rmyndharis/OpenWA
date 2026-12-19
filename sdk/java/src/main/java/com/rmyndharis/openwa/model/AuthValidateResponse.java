package com.rmyndharis.openwa.model;

import java.util.List;

/** Result of validating the configured API key. */
public record AuthValidateResponse(
    boolean valid, String role, String engineType, Boolean scoped, List<String> deniedPermissions) {
    /** Construct a response without the blocked capabilities, as code built against SDK 0.14.0 does. */
    public AuthValidateResponse(boolean valid, String role, String engineType, Boolean scoped) {
        this(valid, role, engineType, scoped, null);
    }
}
