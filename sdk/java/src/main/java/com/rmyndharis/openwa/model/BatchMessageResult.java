package com.rmyndharis.openwa.model;

/** Per-message outcome within a batch result list. Optional fields are {@code null} when absent. */
public record BatchMessageResult(
    String chatId,
    BatchMessageStatus status,
    String messageId,
    String sentAt,
    BatchError error) {

    /**
     * Why a message failed. With code {@code SEND_PACING_LIMITED}, {@code reason} is the rule that refused
     * the send and {@code retryAfterSeconds} how long to wait, counted from when this message was refused.
     */
    public record BatchError(String code, String message, String reason, Integer retryAfterSeconds) {
        public BatchError(String code, String message) {
            this(code, message, null, null);
        }
    }
}
