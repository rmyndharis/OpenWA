package com.rmyndharis.openwa.model;

/**
 * Outcome of replaying recorded webhook deliveries.
 *
 * @param redriven rows replayed by this call: delivered plus enqueued
 * @param delivered delivered by a direct POST; their failure rows were removed
 * @param enqueued reserved for compatibility; operator redrive always returns zero
 * @param failed replays that failed again; their rows stay, with attempts raised by one
 * @param skipped selected rows not replayed: a hook cancelled the replay, or the row or its webhook
 *     changed during the call, or its message has a delete or an edit still waiting to be stored
 *     (left as it is and not counted in {@code remaining}); rows of a removed, disabled or
 *     unsubscribed webhook are left out before the batch and not counted
 * @param remaining rows the redrive would still take after this call: replayable, in scope, with an
 *     active subscribed webhook, not counting rows skipped because their message has a change still
 *     waiting to be stored; once it is stored, an announced revoke ({@code message.revoked}) leaves
 *     such a row with no event data, while a delete through the API or an edit may keep a changed
 *     copy ({@code replayable: true})
 */
public record WebhookRedriveResult(
    int redriven, int delivered, int enqueued, int failed, int skipped, int remaining) {}
