package openwa

import "context"

// MessagesService sends and queries messages.
// Backed by src/modules/message/message.controller.ts. NOTE: send paths use the
// "send-" prefix (e.g. /messages/send-text).
type MessagesService struct{ client *Client }

func (s *MessagesService) base(sessionID string) string {
	return "/api/sessions/" + pathEscape(sessionID) + "/messages"
}

// List returns persisted messages for a session.
func (s *MessagesService) List(ctx context.Context, sessionID string, query *ListMessagesQuery) (*MessageListResponse, error) {
	var out MessageListResponse
	err := s.client.do(ctx, "GET", s.base(sessionID), valuesOf(query), nil, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// SendText sends a plain text message.
func (s *MessagesService) SendText(ctx context.Context, sessionID string, body SendTextRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-text", body)
}

// SendImage sends an image.
func (s *MessagesService) SendImage(ctx context.Context, sessionID string, body SendMediaRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-image", body)
}

// SendAlbum sends 2 to 30 photos as one album. Baileys only (whatsapp-web.js returns 501). On a 409 with code
// ALBUM_PARTIALLY_SENT the error's Body lists the photos that went out: check the chat rather than sending the whole
// album again. An album takes as long as all its uploads, which can pass the default 30 s timeout: raise it with
// WithTimeout for a long album, and use WithIdempotencyKey so a retry cannot send it twice.
func (s *MessagesService) SendAlbum(ctx context.Context, sessionID string, body SendAlbumRequest) (*AlbumResponse, error) {
	var out AlbumResponse
	if err := s.client.do(ctx, "POST", s.base(sessionID)+"/send-album", nil, body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// SendVideo sends a video.
func (s *MessagesService) SendVideo(ctx context.Context, sessionID string, body SendMediaRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-video", body)
}

// SendAudio sends audio (set PTT for a voice note).
func (s *MessagesService) SendAudio(ctx context.Context, sessionID string, body SendAudioRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-audio", body)
}

// SendDocument sends a document.
func (s *MessagesService) SendDocument(ctx context.Context, sessionID string, body SendMediaRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-document", body)
}

// SendSticker sends a sticker.
func (s *MessagesService) SendSticker(ctx context.Context, sessionID string, body SendMediaRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-sticker", body)
}

// SendLocation sends a location pin.
func (s *MessagesService) SendLocation(ctx context.Context, sessionID string, body SendLocationRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-location", body)
}

// SendContact sends a contact card.
func (s *MessagesService) SendContact(ctx context.Context, sessionID string, body SendContactRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-contact", body)
}

// SendTemplate sends a stored template.
func (s *MessagesService) SendTemplate(ctx context.Context, sessionID string, body SendTemplateRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-template", body)
}

// SendInteractive sends interactive buttons to an individual chat (Baileys only).
func (s *MessagesService) SendInteractive(ctx context.Context, sessionID string, body SendInteractiveRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-interactive", body)
}

// SendPoll sends a native WhatsApp poll (2–12 options).
func (s *MessagesService) SendPoll(ctx context.Context, sessionID string, body SendPollRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "send-poll", body)
}

func (s *MessagesService) send(ctx context.Context, sessionID, segment string, body any) (*MessageResponse, error) {
	var out MessageResponse
	err := s.client.do(ctx, "POST", s.base(sessionID)+"/"+segment, nil, body, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// Reply replies to a quoted message.
func (s *MessagesService) Reply(ctx context.Context, sessionID string, body ReplyMessageRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "reply", body)
}

// ClickButton taps a choice on a WhatsApp Business prompt. Baileys only (whatsapp-web.js returns 501).
func (s *MessagesService) ClickButton(ctx context.Context, sessionID string, body ClickButtonRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "click-button", body)
}

// Forward forwards a message between chats.
func (s *MessagesService) Forward(ctx context.Context, sessionID string, body ForwardMessageRequest) (*MessageResponse, error) {
	return s.send(ctx, sessionID, "forward", body)
}

// React adds (or, with an empty emoji, removes) a reaction.
func (s *MessagesService) React(ctx context.Context, sessionID string, body ReactMessageRequest) (*SuccessResult, error) {
	var out SuccessResult
	err := s.client.do(ctx, "POST", s.base(sessionID)+"/react", nil, body, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// Delete deletes a message.
func (s *MessagesService) Delete(ctx context.Context, sessionID string, body DeleteMessageRequest) (*SuccessResult, error) {
	var out SuccessResult
	err := s.client.do(ctx, "POST", s.base(sessionID)+"/delete", nil, body, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// EditMessage edits the text of a message sent by this account. Requires an
// OPERATOR-level key. The server responds 404 when the message is not found.
func (s *MessagesService) EditMessage(ctx context.Context, sessionID string, body EditMessageRequest) (*MessageResponse, error) {
	var out MessageResponse
	err := s.client.do(ctx, "POST", s.base(sessionID)+"/edit", nil, body, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// History reads live chat history from WhatsApp. whatsapp-web.js only; Baileys answers 501.
func (s *MessagesService) History(ctx context.Context, sessionID, chatID string, query *MessageHistoryQuery) ([]ChatHistoryMessage, error) {
	var out []ChatHistoryMessage
	path := s.base(sessionID) + "/" + pathEscape(chatID) + "/history"
	err := s.client.do(ctx, "GET", path, valuesOf(query), nil, &out)
	return out, err
}

// Reactions returns the reactions on a message. whatsapp-web.js only; Baileys answers 501.
func (s *MessagesService) Reactions(ctx context.Context, sessionID, chatID, messageID string) ([]ReactionRecord, error) {
	var out []ReactionRecord
	path := s.base(sessionID) + "/" + pathEscape(chatID) + "/" + pathEscape(messageID) + "/reactions"
	err := s.client.do(ctx, "GET", path, nil, nil, &out)
	return out, err
}

// Receipts returns who received, read and played a message the account sent. whatsapp-web.js only;
// Baileys answers 501.
func (s *MessagesService) Receipts(ctx context.Context, sessionID, chatID, messageID string) (*MessageReceiptsResponse, error) {
	var out MessageReceiptsResponse
	path := s.base(sessionID) + "/" + pathEscape(chatID) + "/" + pathEscape(messageID) + "/receipts"
	err := s.client.do(ctx, "GET", path, nil, nil, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// Pin pins a message in its chat for a bounded window.
func (s *MessagesService) Pin(ctx context.Context, sessionID string, body PinMessageRequest) (*SuccessResult, error) {
	var out SuccessResult
	if err := s.client.do(ctx, "POST", s.base(sessionID)+"/pin", nil, body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// VotePoll casts a vote on a poll. On Baileys, 501 for a poll in a channel, and up to OpenWA 0.42.1 for every poll.
func (s *MessagesService) VotePoll(ctx context.Context, sessionID string, body VotePollRequest) (*SuccessResult, error) {
	var out SuccessResult
	if err := s.client.do(ctx, "POST", s.base(sessionID)+"/vote-poll", nil, body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// Star stars or unstars a message.
func (s *MessagesService) Star(ctx context.Context, sessionID string, body StarMessageRequest) (*SuccessResult, error) {
	var out SuccessResult
	if err := s.client.do(ctx, "POST", s.base(sessionID)+"/star", nil, body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// Unpin removes a message's pin.
func (s *MessagesService) Unpin(ctx context.Context, sessionID string, body UnpinMessageRequest) (*SuccessResult, error) {
	var out SuccessResult
	if err := s.client.do(ctx, "POST", s.base(sessionID)+"/unpin", nil, body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// Media fetches a message's stored media bytes: the archived file when one
// exists, else the inline copy on the message row — which covers media sent by
// this account. The server answers 404 when neither holds bytes (no media, a
// size-only marker, or a URL-based send, whose bytes the gateway does not store
// though on whatsapp-web.js the own-send echo may).
func (s *MessagesService) Media(ctx context.Context, sessionID, chatID, messageID string) (*MessageMedia, error) {
	data, contentType, err := s.client.doRaw(ctx, "GET", s.base(sessionID)+"/"+pathEscape(chatID)+"/"+pathEscape(messageID)+"/media", nil, nil, false)
	if err != nil {
		return nil, err
	}
	return &MessageMedia{Data: data, ContentType: contentType}, nil
}

// StoreMedia fetches the file of an older message from WhatsApp and stores it,
// after which Media serves its bytes. A file stored already is answered without
// asking WhatsApp. A download can pass DefaultTimeout: raise the timeout, or call
// again, which joins a download still running or finds the file stored. Requires
// an OPERATOR-level key.
func (s *MessagesService) StoreMedia(ctx context.Context, sessionID, chatID, messageID string) (*StoreMessageMediaResponse, error) {
	var out StoreMessageMediaResponse
	err := s.client.do(ctx, "POST", s.base(sessionID)+"/"+pathEscape(chatID)+"/"+pathEscape(messageID)+"/media", nil, nil, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// SendBulk queues a batch of messages.
func (s *MessagesService) SendBulk(ctx context.Context, sessionID string, body SendBulkRequest) (*BulkMessageResponse, error) {
	var out BulkMessageResponse
	err := s.client.do(ctx, "POST", s.base(sessionID)+"/send-bulk", nil, body, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// BatchStatus returns the status of a bulk batch.
func (s *MessagesService) BatchStatus(ctx context.Context, sessionID, batchID string) (*BatchStatusResponse, error) {
	var out BatchStatusResponse
	path := s.base(sessionID) + "/batch/" + pathEscape(batchID)
	err := s.client.do(ctx, "GET", path, nil, nil, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// CancelBatch cancels a running batch. Requires an OPERATOR-level key. The reply
// carries no per-recipient results; call BatchStatus for those.
func (s *MessagesService) CancelBatch(ctx context.Context, sessionID, batchID string) (*BatchCancelResponse, error) {
	var out BatchCancelResponse
	path := s.base(sessionID) + "/batch/" + pathEscape(batchID) + "/cancel"
	err := s.client.do(ctx, "POST", path, nil, nil, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}
