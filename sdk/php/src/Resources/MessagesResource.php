<?php

declare(strict_types=1);

namespace OpenWA\Resources;

use OpenWA\Http\HttpExecutor;

/**
 * Messages resource — sending and querying messages.
 *
 * Backed by src/modules/message/message.controller.ts.
 * NOTE: the real paths use the /send- prefix, e.g. /messages/send-text.
 */
class MessagesResource
{
    private HttpExecutor $http;

    public function __construct(HttpExecutor $http)
    {
        $this->http = $http;
    }

    /**
     * List messages, optionally filtered by chat or sender. Returns a page shaped
     * {messages: list, total: count} — iterate over the `messages` field, not the
     * result itself. Consistent with the JavaScript, Python, and Java SDKs.
     *
     * @param array<string,mixed> $query
     * @return array{messages: array<int,array<string,mixed>>, total: int}
     */
    public function list(string $sessionId, array $query = []): array
    {
        return $this->http->requestNullableArray('GET', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages", $query)
            ?? ['messages' => [], 'total' => 0];
    }

    /**
     * @param array<string,mixed> $body
     * @return array<string,mixed>
     */
    public function sendText(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/send-text", [], HttpExecutor::lists($body, 'mentions'), $idempotencyKey);
    }

    /**
     * @param array<string,mixed> $body
     * @return array<string,mixed>
     */
    public function sendImage(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->sendMedia($sessionId, 'send-image', $body, $idempotencyKey);
    }

    /**
     * Send 2 to 30 photos as one album. Baileys only (whatsapp-web.js answers 501). On a 409 with code
     * ALBUM_PARTIALLY_SENT the exception's body lists the photos that went out: check the chat rather than sending
     * the whole album again. An album takes as long as all its uploads, which can pass the client's default 30 s
     * 'timeout': raise it for a long album, and pass an idempotency key so a retry cannot send it twice.
     *
     * @param array<string,mixed> $body ['chatId' => ..., 'items' => [['url' => ...], ...]]
     * @return array<string,mixed> ['albumId' => ..., 'messages' => [...]]
     */
    public function sendAlbum(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/send-album", [], HttpExecutor::lists($body, 'items'), $idempotencyKey);
    }

    /** @return array<string,mixed> */
    public function sendVideo(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->sendMedia($sessionId, 'send-video', $body, $idempotencyKey);
    }

    /** @return array<string,mixed> */
    public function sendAudio(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->sendMedia($sessionId, 'send-audio', $body, $idempotencyKey);
    }

    /** @return array<string,mixed> */
    public function sendDocument(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->sendMedia($sessionId, 'send-document', $body, $idempotencyKey);
    }

    /** @return array<string,mixed> */
    public function sendSticker(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->sendMedia($sessionId, 'send-sticker', $body, $idempotencyKey);
    }

    /** @return array<string,mixed> */
    private function sendMedia(string $sessionId, string $segment, array $body, ?string $idempotencyKey = null): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/{$this->http->encodeSegment($segment)}", [], HttpExecutor::lists($body, 'mentions'), $idempotencyKey);
    }

    /** @return array<string,mixed> */
    public function sendLocation(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/send-location", [], $body, $idempotencyKey);
    }

    /** @return array<string,mixed> */
    public function sendContact(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/send-contact", [], $body, $idempotencyKey);
    }

    /** @return array<string,mixed> */
    public function sendTemplate(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        $body = HttpExecutor::lists($body, 'mentions');
        // Encode maps as objects without assigning through caller-held references.
        if (isset($body['vars']) && is_array($body['vars'])) {
            $body = array_merge($body, ['vars' => (object) $body['vars']]);
        }
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/send-template", [], $body, $idempotencyKey);
    }

    /** Send interactive buttons to an individual chat (Baileys only). @return array<string,mixed> */
    public function sendInteractive(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/send-interactive", [], HttpExecutor::lists($body, 'buttons'), $idempotencyKey);
    }

    /**
     * Send a native WhatsApp poll (2–12 options).
     *
     * @param array<string,mixed> $body {chatId, name, options, allowMultipleAnswers?}
     * @return array<string,mixed>
     */
    public function sendPoll(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/send-poll", [], HttpExecutor::lists($body, 'options'), $idempotencyKey);
    }

    /** @return array<string,mixed> */
    public function reply(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/reply", [], HttpExecutor::lists($body, 'mentions'), $idempotencyKey);
    }

    /**
     * Click a button on a WhatsApp Business prompt. Baileys only (whatsapp-web.js returns 501).
     *
     * @param array<string,mixed> $body chatId, messageId, buttonId; text optional.
     * @return array<string,mixed>
     */
    public function clickButton(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/click-button", [], $body, $idempotencyKey);
    }

    /** @return array<string,mixed> */
    public function forward(string $sessionId, array $body, ?string $idempotencyKey = null): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/forward", [], $body, $idempotencyKey);
    }

    /** @return array<string,mixed> */
    public function react(string $sessionId, array $body): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/react", [], $body);
    }

    /** @return array<string,mixed> */
    public function delete(string $sessionId, array $body): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/delete", [], $body);
    }

    /**
     * Edit the text of a message sent by this account. Body is
     * {chatId, messageId, body}; 404 when the message is not found.
     *
     * @param array<string,mixed> $body
     * @return array<string,mixed>
     */
    public function editMessage(string $sessionId, array $body): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/edit", [], HttpExecutor::lists($body, 'mentions'));
    }

    /**
     * Read a chat's message history live from WhatsApp. whatsapp-web.js only; Baileys answers 501.
     * Poll messages include poll.name, poll.options, and poll.allowMultipleAnswers when available.
     * @param array<string,mixed> $query
     * @return array<int,array<string,mixed>>
     */
    public function history(string $sessionId, string $chatId, array $query = []): array
    {
        return $this->http->requestNullableArray('GET', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/{$this->http->encodeSegment($chatId)}/history", $query) ?? [];
    }

    /**
     * Get the reactions on a message. whatsapp-web.js only; Baileys answers 501.
     *
     * @return array<int,array<string,mixed>>
     */
    public function reactions(string $sessionId, string $chatId, string $messageId): array
    {
        return $this->http->requestNullableArray('GET', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/{$this->http->encodeSegment($chatId)}/{$this->http->encodeSegment($messageId)}/reactions") ?? [];
    }

    /**
     * Get who received, read and played a message the account sent. whatsapp-web.js only; Baileys answers 501.
     *
     * @return array<string,mixed>
     */
    public function receipts(string $sessionId, string $chatId, string $messageId): array
    {
        return $this->http->requestNullableArray('GET', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/{$this->http->encodeSegment($chatId)}/{$this->http->encodeSegment($messageId)}/receipts") ?? [];
    }

    /**
     * Pin a message in its chat.
     *
     * @param array<string,mixed> $body chatId, messageId and an optional durationSeconds of
     *                                   86400 (24h), 604800 (7d) or 2592000 (30d); defaults to 24h.
     * @return array<string,mixed>
     */
    public function pin(string $sessionId, array $body): array
    {
        return $this->http->requestNullableArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/pin", [], $body) ?? [];
    }

    /**
     * Cast a vote on a poll. On Baileys, 501 for a poll in a channel, and up to OpenWA 0.42.1 for every poll.
     *
     * @param array<string,mixed> $body chatId, pollMessageId and options (option TEXTS; [] clears).
     * @return array<string,mixed>
     */
    public function votePoll(string $sessionId, array $body): array
    {
        return $this->http->requestNullableArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/vote-poll", [], HttpExecutor::lists($body, 'options')) ?? [];
    }

    /**
     * Star or unstar a message. whatsapp-web.js answers 403 for a message it will not star (older
     * gateways ignored it silently).
     *
     * @param array<string,mixed> $body chatId, messageId and star (bool).
     * @return array<string,mixed>
     */
    public function star(string $sessionId, array $body): array
    {
        return $this->http->requestNullableArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/star", [], $body) ?? [];
    }

    /**
     * @param array<string,mixed> $body
     * @return array<string,mixed>
     */
    public function unpin(string $sessionId, array $body): array
    {
        return $this->http->requestNullableArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/unpin", [], $body) ?? [];
    }

    /**
     * Fetch a message's stored media bytes: the archived file when one exists, else the inline
     * copy on the message row (covers media sent by this account); 404 when neither holds bytes.
     *
     * @return array{data: string, contentType: ?string}
     */
    public function media(string $sessionId, string $chatId, string $messageId): array
    {
        return $this->http->requestBinary('GET', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/{$this->http->encodeSegment($chatId)}/{$this->http->encodeSegment($messageId)}/media");
    }

    /**
     * Fetch the file of an older message from WhatsApp and store it, after which media() serves its bytes.
     * A file stored already is answered without asking WhatsApp. A download can pass the client's default
     * 30 s `timeout`: raise it, or call again, which joins a download still running or finds the file
     * stored. Requires an OPERATOR-level key.
     *
     * @return array{mimetype: string, sizeBytes?: int, filename?: string, fetched: bool}
     */
    public function storeMedia(string $sessionId, string $chatId, string $messageId): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/{$this->http->encodeSegment($chatId)}/{$this->http->encodeSegment($messageId)}/media");
    }

    /** @return array<string,mixed> */
    public function sendBulk(string $sessionId, array $body): array
    {
        // Rebuild each array layer so referenced maps, items and lists stay untouched. array_values keeps a
        // filtered list a JSON array: json_encode writes one with key gaps as an object, which the gateway refuses.
        if (isset($body['messages']) && is_array($body['messages'])) {
            $body = array_merge($body, [
                'messages' => array_values(array_map(static function ($item) {
                    if (is_array($item) && isset($item['content']) && is_array($item['content'])) {
                        $item = array_replace($item, ['content' => HttpExecutor::lists($item['content'], 'mentions')]);
                    }
                    if (is_array($item) && isset($item['variables']) && is_array($item['variables'])) {
                        return array_merge($item, ['variables' => (object) $item['variables']]);
                    }
                    return $item;
                }, $body['messages'])),
            ]);
        }
        if (isset($body['options']) && is_array($body['options'])) {
            $body = array_merge($body, ['options' => (object) $body['options']]);
        }
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/send-bulk", [], $body);
    }

    /** @return array<string,mixed> */
    public function batchStatus(string $sessionId, string $batchId): array
    {
        return $this->http->requestArray('GET', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/batch/{$this->http->encodeSegment($batchId)}");
    }

    /** @return array<string,mixed> */
    public function cancelBatch(string $sessionId, string $batchId): array
    {
        return $this->http->requestArray('POST', "/api/sessions/{$this->http->encodeSegment($sessionId)}/messages/batch/{$this->http->encodeSegment($batchId)}/cancel");
    }
}
