"""Messages resource — sending and querying messages.

Backed by ``src/modules/message/message.controller.ts``.
NOTE: the real paths use the ``/send-`` prefix, e.g. ``/messages/send-text``.
"""

from __future__ import annotations

from typing import List, TYPE_CHECKING

from .._http import quote_segment
from ..types import (
    MessageMedia,
    PinMessageRequest,
    StarMessageRequest,
    VotePollRequest,
    UnpinMessageRequest,
    AlbumResponse,
    BatchCancelResponse,
    BatchStatusResponse,
    BulkMessageResponse,
    ChatHistoryMessage,
    DeleteMessageRequest,
    EditMessageRequest,
    ForwardMessageRequest,
    ListMessagesQuery,
    MessageHistoryQuery,
    MessageListResponse,
    MessageReceiptsResponse,
    MessageResponse,
    ReactionRecord,
    ReactMessageRequest,
    ReplyMessageRequest,
    ClickButtonRequest,
    SendBulkRequest,
    SendContactRequest,
    SendLocationRequest,
    SendAlbumRequest,
    SendAudioRequest,
    SendMediaRequest,
    SendPollRequest,
    SendInteractiveRequest,
    SendTemplateRequest,
    SendTextRequest,
    StoreMessageMediaResponse,
    SuccessResult,
)

if TYPE_CHECKING:
    from .._http import HttpExecutor


class MessagesResource:
    def __init__(self, http: "HttpExecutor") -> None:
        self._http = http

    def list(self, session_id: str, query: ListMessagesQuery | None = None) -> MessageListResponse:
        return self._http.request("GET", f"/api/sessions/{quote_segment(session_id)}/messages", query=query)

    def send_text(self, session_id: str, body: SendTextRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/send-text", body=body, idempotency_key=idempotency_key)

    def send_image(self, session_id: str, body: SendMediaRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._send_media(session_id, "send-image", body, idempotency_key=idempotency_key)

    def send_album(self, session_id: str, body: SendAlbumRequest, *, idempotency_key: str | None = None) -> AlbumResponse:
        """Send 2 to 30 photos as one album. Baileys only (whatsapp-web.js answers 501).

        On a 409 with code ALBUM_PARTIALLY_SENT the error's body lists the photos that went out: check the chat rather
        than sending the whole album again. An album takes as long as all its uploads, which can pass the client's
        default 30 s ``timeout``: raise it for a long album, and pass an idempotency key so a retry cannot send it
        twice.
        """
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/send-album", body=body, idempotency_key=idempotency_key)

    def send_video(self, session_id: str, body: SendMediaRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._send_media(session_id, "send-video", body, idempotency_key=idempotency_key)

    def send_audio(self, session_id: str, body: SendAudioRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._send_media(session_id, "send-audio", body, idempotency_key=idempotency_key)

    def send_document(self, session_id: str, body: SendMediaRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._send_media(session_id, "send-document", body, idempotency_key=idempotency_key)

    def send_sticker(self, session_id: str, body: SendMediaRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._send_media(session_id, "send-sticker", body, idempotency_key=idempotency_key)

    def _send_media(self, session_id: str, segment: str, body: SendMediaRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/{quote_segment(segment)}", body=body, idempotency_key=idempotency_key)

    def send_location(self, session_id: str, body: SendLocationRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/send-location", body=body, idempotency_key=idempotency_key)

    def send_contact(self, session_id: str, body: SendContactRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/send-contact", body=body, idempotency_key=idempotency_key)

    def send_template(self, session_id: str, body: SendTemplateRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/send-template", body=body, idempotency_key=idempotency_key)

    def send_interactive(self, session_id: str, body: SendInteractiveRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        """Send interactive reply, copy or URL controls (Baileys only)."""
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/send-interactive", body=body, idempotency_key=idempotency_key)

    def send_poll(self, session_id: str, body: SendPollRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        """Send a native WhatsApp poll (2–12 options)."""
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/send-poll", body=body, idempotency_key=idempotency_key)

    def reply(self, session_id: str, body: ReplyMessageRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/reply", body=body, idempotency_key=idempotency_key)

    def click_button(
        self, session_id: str, body: ClickButtonRequest, *, idempotency_key: str | None = None
    ) -> MessageResponse:
        """Click a button on a WhatsApp Business prompt. Baileys only (whatsapp-web.js returns 501)."""
        return self._http.request(
            "POST",
            f"/api/sessions/{quote_segment(session_id)}/messages/click-button",
            body=body,
            idempotency_key=idempotency_key,
        )

    def forward(self, session_id: str, body: ForwardMessageRequest, *, idempotency_key: str | None = None) -> MessageResponse:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/forward", body=body, idempotency_key=idempotency_key)

    def react(self, session_id: str, body: ReactMessageRequest) -> SuccessResult:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/react", body=body)

    def delete(self, session_id: str, body: DeleteMessageRequest) -> SuccessResult:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/delete", body=body)

    def edit_message(self, session_id: str, body: EditMessageRequest) -> MessageResponse:
        """Edit the text of a message sent by this account. 404 when the message is not found."""
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/edit", body=body)

    def history(
        self, session_id: str, chat_id: str, query: MessageHistoryQuery | None = None
    ) -> List[ChatHistoryMessage]:
        """Read a chat's message history live from WhatsApp. whatsapp-web.js only; Baileys answers 501."""
        return self._http.request(
            "GET", f"/api/sessions/{quote_segment(session_id)}/messages/{quote_segment(chat_id)}/history", query=query
        )

    def reactions(self, session_id: str, chat_id: str, message_id: str) -> List[ReactionRecord]:
        """Get the reactions on a message. whatsapp-web.js only; Baileys answers 501."""
        return self._http.request(
            "GET", f"/api/sessions/{quote_segment(session_id)}/messages/{quote_segment(chat_id)}/{quote_segment(message_id)}/reactions"
        )

    def receipts(self, session_id: str, chat_id: str, message_id: str) -> MessageReceiptsResponse:
        """Get who received, read and played a message the account sent. whatsapp-web.js only; Baileys answers 501."""
        return self._http.request(
            "GET", f"/api/sessions/{quote_segment(session_id)}/messages/{quote_segment(chat_id)}/{quote_segment(message_id)}/receipts"
        )

    def pin(self, session_id: str, body: PinMessageRequest) -> SuccessResult:
        """Pin a message. ``durationSeconds`` must be 86400, 604800 or 2592000; defaults to 24h."""
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/pin", body=body)

    def vote_poll(self, session_id: str, body: VotePollRequest) -> SuccessResult:
        """Cast a vote on a poll. On Baileys, 501 for a poll in a channel, and up to OpenWA 0.42.1 for every poll."""
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/vote-poll", body=body)

    def star(self, session_id: str, body: StarMessageRequest) -> SuccessResult:
        """Star or unstar a message. whatsapp-web.js answers 403 for one it will not star."""
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/star", body=body)

    def unpin(self, session_id: str, body: UnpinMessageRequest) -> SuccessResult:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/unpin", body=body)

    def media(self, session_id: str, chat_id: str, message_id: str) -> MessageMedia:
        """Fetch a message's stored media bytes: the archived file when one exists, else the
        inline copy on the message row (covers media sent by this account); 404 when neither
        holds bytes."""
        data, content_type = self._http.request_bytes(
            "GET",
            f"/api/sessions/{quote_segment(session_id)}/messages/{quote_segment(chat_id)}/{quote_segment(message_id)}/media",
        )
        return {"data": data, "contentType": content_type}

    def store_media(self, session_id: str, chat_id: str, message_id: str) -> StoreMessageMediaResponse:
        """Fetch the file of an older message from WhatsApp and store it, after which ``media`` serves its bytes.

        A file stored already is answered without asking WhatsApp. A download can pass the client's default 30 s
        ``timeout``: raise it, or call again, which joins a download still running or finds the file stored. Requires
        an OPERATOR-level key.
        """
        return self._http.request(
            "POST",
            f"/api/sessions/{quote_segment(session_id)}/messages/{quote_segment(chat_id)}/{quote_segment(message_id)}/media",
        )

    def send_bulk(self, session_id: str, body: SendBulkRequest) -> BulkMessageResponse:
        return self._http.request("POST", f"/api/sessions/{quote_segment(session_id)}/messages/send-bulk", body=body)

    def batch_status(self, session_id: str, batch_id: str) -> BatchStatusResponse:
        return self._http.request("GET", f"/api/sessions/{quote_segment(session_id)}/messages/batch/{quote_segment(batch_id)}")

    def cancel_batch(self, session_id: str, batch_id: str) -> BatchCancelResponse:
        """Cancel a running batch. Requires an OPERATOR-level key. The reply carries no per-recipient results."""
        return self._http.request(
            "POST", f"/api/sessions/{quote_segment(session_id)}/messages/batch/{quote_segment(batch_id)}/cancel"
        )
