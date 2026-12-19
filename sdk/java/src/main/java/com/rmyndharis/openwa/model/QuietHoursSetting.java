package com.rmyndharis.openwa.model;

/**
 * A quiet-hours window in whole local hours: {@code start} inclusive, {@code end} exclusive (0-23, not
 * equal), wrapping midnight when {@code start > end}. Sends inside it are refused with
 * {@code 429 SEND_PACING_LIMITED}.
 *
 * @param start local hour the window starts, inclusive
 * @param end local hour the window ends, exclusive
 * @param timeZone IANA zone; null defaults to {@code SEND_QUIET_HOURS_TZ}, or UTC
 */
public record QuietHoursSetting(Integer start, Integer end, String timeZone) {

    /** A window read in the server's default zone. */
    public QuietHoursSetting(Integer start, Integer end) {
        this(start, end, null);
    }
}
