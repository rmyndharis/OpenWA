package com.rmyndharis.openwa.resources;

import static com.rmyndharis.openwa.http.Http.encodeSegment;

import com.rmyndharis.openwa.OpenWAClient;
import com.rmyndharis.openwa.http.BinaryResponse;
import com.rmyndharis.openwa.http.HttpMethod;
import com.rmyndharis.openwa.model.SendImageStatusRequest;
import com.rmyndharis.openwa.model.SendTextStatusRequest;
import com.rmyndharis.openwa.model.SendVideoStatusRequest;
import com.rmyndharis.openwa.model.SendVoiceStatusRequest;
import com.rmyndharis.openwa.model.StatusListResult;
import com.rmyndharis.openwa.model.StatusResult;

/**
 * Status (Stories) resource — WhatsApp status updates.
 *
 * <p>NOTE: this is WhatsApp "Status/Stories", distinct from session lifecycle status.
 */
public final class StatusResource {
    private final OpenWAClient client;

    public StatusResource(OpenWAClient client) {
        this.client = client;
    }

    /** Get all status updates. */
    public StatusListResult list(String sessionId) {
        return client.request(
            HttpMethod.GET,
            "/api/sessions/" + encodeSegment(sessionId) + "/status",
            null,
            null,
            StatusListResult.class);
    }

    /** Get status updates from a specific contact. */
    public StatusListResult fromContact(String sessionId, String contactId) {
        return client.request(
            HttpMethod.GET,
            "/api/sessions/" + encodeSegment(sessionId) + "/status/" + encodeSegment(contactId),
            null,
            null,
            StatusListResult.class);
    }

    /**
     * Fetch the stored media bytes for a status update (404 when there is no stored media).
     * The client timeout bounds the whole download.
     */
    public BinaryResponse media(String sessionId, String statusId) {
        return client.requestBytes(
            HttpMethod.GET,
            "/api/sessions/" + encodeSegment(sessionId) + "/status/" + encodeSegment(statusId) + "/media",
            null);
    }

    /** Post a text status update. */
    public StatusResult sendText(String sessionId, SendTextStatusRequest body) {
        return sendText(sessionId, body, null);
    }

    public StatusResult sendText(String sessionId, SendTextStatusRequest body, String idempotencyKey) {
        return client.request(
            HttpMethod.POST,
            "/api/sessions/" + encodeSegment(sessionId) + "/status/send-text",
            null,
            body,
            StatusResult.class,
            idempotencyKey);
    }

    /** Post an image status update. */
    public StatusResult sendImage(String sessionId, SendImageStatusRequest body) {
        return sendImage(sessionId, body, null);
    }

    public StatusResult sendImage(String sessionId, SendImageStatusRequest body, String idempotencyKey) {
        return client.request(
            HttpMethod.POST,
            "/api/sessions/" + encodeSegment(sessionId) + "/status/send-image",
            null,
            body,
            StatusResult.class,
            idempotencyKey);
    }

    /** Post a video status update. */
    public StatusResult sendVideo(String sessionId, SendVideoStatusRequest body) {
        return sendVideo(sessionId, body, null);
    }

    public StatusResult sendVideo(String sessionId, SendVideoStatusRequest body, String idempotencyKey) {
        return client.request(
            HttpMethod.POST,
            "/api/sessions/" + encodeSegment(sessionId) + "/status/send-video",
            null,
            body,
            StatusResult.class,
            idempotencyKey);
    }

    /**
     * Post an audio status as a voice note. WhatsApp plays one only as Ogg/Opus and neither engine
     * transcodes, so convert first with {@code MediaResource.convertVoice}. Requires an OPERATOR key.
     */
    public StatusResult sendVoice(String sessionId, SendVoiceStatusRequest body) {
        return sendVoice(sessionId, body, null);
    }

    public StatusResult sendVoice(String sessionId, SendVoiceStatusRequest body, String idempotencyKey) {
        return client.request(
            HttpMethod.POST,
            "/api/sessions/" + encodeSegment(sessionId) + "/status/send-voice",
            null,
            body,
            StatusResult.class,
            idempotencyKey);
    }

    /** Delete a status update by id. */
    public void delete(String sessionId, String statusId) {
        client.requestVoid(
            HttpMethod.DELETE,
            "/api/sessions/" + encodeSegment(sessionId) + "/status/" + encodeSegment(statusId),
            null,
            null);
    }
}
