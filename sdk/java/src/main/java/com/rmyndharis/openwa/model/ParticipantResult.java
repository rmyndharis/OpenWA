package com.rmyndharis.openwa.model;

/**
 * One entry per requested participant, in the order they were requested.
 *
 * <p>{@code success} is true only when the engine confirmed the change for this participant.
 *
 * @param id neutral participant id the outcome belongs to
 * @param success whether the engine confirmed the change for this participant
 * @param status the engine's own status code, when it gave one
 */
public record ParticipantResult(String id, boolean success, Integer status, String message) {}
