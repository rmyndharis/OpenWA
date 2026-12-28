package com.rmyndharis.openwa.model;

/**
 * The stored file of a message. {@code sizeBytes} is null for a file stored already when the storage does not
 * tell its size, {@code filename} when the sender gave none; {@code fetched} is true when the file was fetched
 * from WhatsApp now, false when it was stored already.
 */
public record StoreMessageMediaResponse(String mimetype, Long sizeBytes, String filename, boolean fetched) {}
