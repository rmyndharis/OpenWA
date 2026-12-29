package openwa

import (
	"encoding/json"
	"net/url"
)

// ListSessionsQuery paginates GET /sessions. All fields optional.
type ListSessionsQuery struct {
	Limit  *int
	Offset *int
	// Name returns only the session with exactly this name (case-sensitive).
	Name *string
}

func (q *ListSessionsQuery) values() url.Values {
	v := url.Values{}
	setInt(v, "limit", q.Limit)
	setInt(v, "offset", q.Offset)
	setStr(v, "name", q.Name)
	return v
}

// StartSessionOptions configures optional query parameters for SessionsService.Start.
type StartSessionOptions struct {
	// Relink starts fresh QR pairing on this node when stored credentials belong to another node
	// and are unavailable locally.
	Relink *bool
}

func (q *StartSessionOptions) values() url.Values {
	v := url.Values{}
	if q == nil {
		return v
	}
	setBool(v, "relink", q.Relink)
	return v
}

// GroupJoinInfo is what an invite code discloses about a group before joining. Not GroupInfo: a
// non-member has no participant list, only a count, and only when WhatsApp discloses one.
type GroupJoinInfo struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
	Owner       *string `json:"owner,omitempty"`
	// CreatedAt is Unix seconds.
	CreatedAt        *int64 `json:"createdAt,omitempty"`
	ParticipantCount *int   `json:"participantCount,omitempty"`
}

// CreateChannelRequest is the body for creating a channel.
type CreateChannelRequest struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// DemoteChannelAdminRequest is the body for ChannelsService.DemoteAdmin.
type DemoteChannelAdminRequest struct {
	UserID string `json:"userId"`
}

// TransferChannelOwnershipRequest is the body for ChannelsService.TransferOwnership. The transfer
// is irreversible.
type TransferChannelOwnershipRequest struct {
	NewOwnerID string `json:"newOwnerId"`
}

// MuteChannelRequest is the body for muting or unmuting a channel. The subscription is unaffected
// either way.
type MuteChannelRequest struct {
	Mute bool `json:"mute"`
}

// CustomLinkPreview is a caller-supplied link preview. The page is not fetched; only ThumbnailURL,
// when set, is.
type CustomLinkPreview struct {
	URL string `json:"url"`
	// Title is required — WhatsApp will not render a preview without one.
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	// ThumbnailURL is the preview image as an http(s) URL, fetched under the media SSRF rules; it
	// renders the large card. At most 5 MiB.
	ThumbnailURL string `json:"thumbnailUrl,omitempty"`
	// ThumbnailBase64 is the preview image as base64, at most 5 MiB decoded. Wins over ThumbnailURL.
	ThumbnailBase64 string `json:"thumbnailBase64,omitempty"`
}

// UpsertLabelRequest is a label create-or-update body. The id travels in the path, because WhatsApp
// keys the write on it.
type UpsertLabelRequest struct {
	// Name nil drops the current name: the write replaces the whole label.
	Name *string `json:"name,omitempty"`
	// Color is WhatsApp's colour INDEX (0-19), NOT a hex value — it does not round-trip with the
	// HexColor labels are read back with, because neither engine exposes the mapping. Nil drops
	// the current colour.
	Color *int `json:"color,omitempty"`
}

// SessionStatus is the session lifecycle state reported by the gateway.
type SessionStatus string

const (
	SessionStatusCreated        SessionStatus = "created"
	SessionStatusInitializing   SessionStatus = "initializing"
	SessionStatusQrReady        SessionStatus = "qr_ready"
	SessionStatusAuthenticating SessionStatus = "authenticating"
	SessionStatusReady          SessionStatus = "ready"
	SessionStatusDisconnected   SessionStatus = "disconnected"
	SessionStatusActionRequired SessionStatus = "action_required"
	SessionStatusFailed         SessionStatus = "failed"
)

// AccountRestrictionKind is the class of a WhatsApp-side account restriction.
type AccountRestrictionKind string

const (
	RestrictionReachoutTimelock AccountRestrictionKind = "reachout_timelock"
	RestrictionTosBlock         AccountRestrictionKind = "tos_block"
	RestrictionProxyBlock       AccountRestrictionKind = "proxy_block"
	RestrictionPasskeyRequired  AccountRestrictionKind = "passkey_required"
)

// PresenceState is a subscribed contact's presence.
type PresenceState string

const (
	PresenceAvailable   PresenceState = "available"
	PresenceUnavailable PresenceState = "unavailable"
	PresenceComposing   PresenceState = "composing"
	PresenceRecording   PresenceState = "recording"
	PresencePaused      PresenceState = "paused"
)

// ParticipantPresence is one participant's presence within a chat.
type ParticipantPresence struct {
	ID string `json:"id"`
	// State is one of: available, unavailable, composing, recording, paused. "composing" and
	// "recording" mean actively typing or recording; "paused" means they stopped.
	State PresenceState `json:"state"`
	// LastSeen is Unix SECONDS. Nil whenever the contact's privacy settings hide last-seen — the
	// common case, not an error.
	LastSeen *int64 `json:"lastSeen,omitempty"`
}

// ChatPresence is the last presence reported for a chat since it was subscribed.
type ChatPresence struct {
	ChatID       string                `json:"chatId"`
	Participants []ParticipantPresence `json:"participants"`
	// GroupOnlineCount is the online member count, groups only.
	GroupOnlineCount *int `json:"groupOnlineCount,omitempty"`
	// ObservedAt is when the gateway received the report — NOT a WhatsApp timestamp.
	ObservedAt string `json:"observedAt"`
}

// AccountRestriction is a restriction WhatsApp has in force on a session's account.
//
// "reachout_timelock" leaves the session connected and existing chats working -- only starting new
// conversations is blocked -- whereas "tos_block", "proxy_block" and "passkey_required" stop a link or
// the connection itself and therefore cannot coexist with a "ready" status. "passkey_required" means
// WhatsApp asked for a passkey to finish linking a device, which the Baileys engine cannot answer.
type AccountRestriction struct {
	// Kind is one of: reachout_timelock, tos_block, proxy_block, passkey_required.
	Kind AccountRestrictionKind `json:"kind"`
	// Code is the engine's own token for the cause, verbatim (TOS_BLOCK, BIZ_QUALITY, ...).
	Code string `json:"code"`
	// ExpiresAt is an ISO timestamp for the end of enforcement, when WhatsApp states one.
	ExpiresAt *string `json:"expiresAt,omitempty"`
}

// SessionResponse describes a WhatsApp session. Status is one of: created,
// initializing, qr_ready, authenticating, ready, disconnected, action_required,
// failed.
type SessionResponse struct {
	ID          string        `json:"id"`
	Name        string        `json:"name"`
	Status      SessionStatus `json:"status"`
	Phone       *string       `json:"phone,omitempty"`
	PushName    *string       `json:"pushName,omitempty"`
	ConnectedAt *string       `json:"connectedAt,omitempty"`
	LastActive  *string       `json:"lastActive,omitempty"`
	CreatedAt   string        `json:"createdAt"`
	UpdatedAt   string        `json:"updatedAt"`
	LastError   *string       `json:"lastError,omitempty"`
	// Restriction reports a limit WhatsApp itself has placed on the account, or nil when there is
	// none. Distinct from LastError, which describes a fault on the gateway's side.
	Restriction *AccountRestriction `json:"restriction,omitempty"`
	// EngineLoaded reports whether the gateway holds a live engine for this session: an engine in
	// the answering process or, in a multi-node deployment, a live claim by the node running it. On
	// the node running the session, true means stop/logout/force-kill can act and start is refused.
	// For a session another node runs, those routes act only when request routing (NODE_URL on
	// every node) forwards them; without it, other nodes answer 409 to start and stop and 400 to
	// logout and force-kill. Not derivable from Status: "disconnected" covers both a session mid
	// automatic-reconnect (engine present) and one stopped with no engine. A gateway that predates
	// the field omits it, which decodes as false; against such a gateway false does not mean no
	// engine is loaded, so fall back to Status.
	EngineLoaded bool `json:"engineLoaded"`
}

// ProxyType is the scheme of a session proxy.
type ProxyType string

const (
	ProxyHTTP   ProxyType = "http"
	ProxyHTTPS  ProxyType = "https"
	ProxySOCKS4 ProxyType = "socks4"
	ProxySOCKS5 ProxyType = "socks5"
)

// CreateSessionRequest is the body for creating a session.
type CreateSessionRequest struct {
	Name     string         `json:"name"`
	Config   map[string]any `json:"config,omitempty"`
	ProxyURL string         `json:"proxyUrl,omitempty"`
	// Deprecated: ignored by the server; the ProxyURL scheme selects the proxy protocol.
	ProxyType ProxyType `json:"proxyType,omitempty"`
}

// SessionProxy is the masked per-session proxy configuration returned by GET/PATCH /proxy.
type SessionProxy struct {
	Enabled        bool       `json:"enabled"`
	ProxyType      *ProxyType `json:"proxyType"`
	ProxyHost      *string    `json:"proxyHost"`
	HasCredentials bool       `json:"hasCredentials"`
}

// UpdateSessionProxyRequest updates per-session proxy settings. Changes apply on the next start,
// not to a running engine.
//
// Three states, the same shape as UpdateSessionConfigRequest: an absent key leaves the proxy
// unchanged, an explicit null clears it, and a value sets it. `omitempty` on a nil pointer OMITS the
// key rather than emitting null, so clearing needs its own flag and the MarshalJSON below.
type UpdateSessionProxyRequest struct {
	ProxyURL *string `json:"-"`

	// ClearProxyURL sends an explicit null, removing the proxy. It wins over ProxyURL if both are set.
	ClearProxyURL bool `json:"-"`
}

// MarshalJSON emits only what the caller addressed: the Clear flag becomes an explicit null, a
// non-nil pointer becomes its value, and neither leaves the key out so the server keeps the proxy
// it already has.
func (r UpdateSessionProxyRequest) MarshalJSON() ([]byte, error) {
	out := map[string]any{}
	if r.ClearProxyURL {
		out["proxyUrl"] = nil
	} else if r.ProxyURL != nil {
		out["proxyUrl"] = *r.ProxyURL
	}
	return json.Marshal(out)
}

// QrCodeResponse carries the current QR code for a session awaiting scan.
type QrCodeResponse struct {
	QrCode string        `json:"qrCode"`
	Status SessionStatus `json:"status"`
}

// PairingCodeResponse carries a phone-pairing code.
type PairingCodeResponse struct {
	PairingCode string `json:"pairingCode"`
	Status      string `json:"status"`
}

// RequestPairingCodeRequest requests a pairing code for a phone number.
type RequestPairingCodeRequest struct {
	PhoneNumber string `json:"phoneNumber"`
}

// MemoryUsage is the process memory snapshot in the stats overview.
type MemoryUsage struct {
	HeapUsed  int64 `json:"heapUsed"`
	HeapTotal int64 `json:"heapTotal"`
	RSS       int64 `json:"rss"`
}

// SessionStatsOverview is the aggregate session stats payload.
// MemoryUsage is nil unless the caller uses an unscoped ADMIN API key.
type SessionStatsOverview struct {
	Total        int            `json:"total"`
	Active       int            `json:"active"`
	Ready        int            `json:"ready"`
	Disconnected int            `json:"disconnected"`
	ByStatus     map[string]int `json:"byStatus"`
	MemoryUsage  *MemoryUsage   `json:"memoryUsage,omitempty"`
}

// SessionConfig is a session's effective runtime configuration. A nil MaxReconnectAttempts means
// unlimited — not unset; a nil LinkPreview means the engine's own default. AutoRejectCalls works on
// Baileys only: whatsapp-web.js stores the flag but cannot reject a call, so calls keep ringing there.
type SessionConfig struct {
	AutoRejectCalls      bool  `json:"autoRejectCalls"`
	MaxReconnectAttempts *int  `json:"maxReconnectAttempts"`
	ReconnectBaseDelay   int   `json:"reconnectBaseDelay"`
	LinkPreview          *bool `json:"linkPreview"`
	// QuietHours is this session's own quiet hours as the server sent them: a QuietHoursSetting object,
	// or `false` for none even when SEND_QUIET_HOURS sets one. Nil when it follows SEND_QUIET_HOURS.
	// Kept raw because the value is a union; decode an object into a QuietHoursSetting. A pointer, so that
	// a SessionConfig stays comparable with ==.
	QuietHours *json.RawMessage `json:"quietHours"`
	// MinGapMs is this session's own minimum gap between two sends, in milliseconds: 0 for none even when
	// SEND_PACING_MIN_GAP_MS sets one. Nil when it follows SEND_PACING_MIN_GAP_MS.
	MinGapMs *int `json:"minGapMs"`
	// MaxPerHour is this session's own hourly cap, the most sends in any 60 minutes: 0 for none even when
	// SEND_PACING_MAX_PER_HOUR sets one. Nil when it follows SEND_PACING_MAX_PER_HOUR.
	MaxPerHour *int `json:"maxPerHour"`
}

// QuietHoursSetting is a quiet-hours window in whole local hours: Start inclusive, End exclusive (0-23,
// not equal), wrapping midnight when Start > End. TimeZone is an IANA zone and defaults to
// SEND_QUIET_HOURS_TZ, or UTC. Sends inside the window are refused with 429 SEND_PACING_LIMITED.
type QuietHoursSetting struct {
	Start    int     `json:"start"`
	End      int     `json:"end"`
	TimeZone *string `json:"timeZone,omitempty"`
}

// UpdateSessionConfigRequest is a partial update of a session's config, merged in any session state
// with no restart, re-link or QR scan. AutoRejectCalls applies immediately, on Baileys only (whatsapp-web.js
// stores the flag but cannot reject a call). LinkPreview applies immediately too, on both engines: it is
// the default preview of a send-text or send-template that sets neither linkPreview nor customLinkPreview.
// QuietHours, MinGapMs and MaxPerHour apply from the next send. MaxReconnectAttempts and ReconnectBaseDelay
// apply on the next start.
//
// The route needs THREE states per field, not two: a key that is absent leaves the value unchanged, a
// key sent as explicit null clears it back to the default, and a value sets it. A `*int` with
// `omitempty` can only express the first and the third — a nil pointer is OMITTED, never emitted as
// null — so the one operation this route exists for, restoring `maxReconnectAttempts` to unlimited
// (which no in-range number can express), was unreachable. The Clear* flags carry the null case, and
// MarshalJSON below is what actually emits it.
type UpdateSessionConfigRequest struct {
	AutoRejectCalls      *bool `json:"-"`
	MaxReconnectAttempts *int  `json:"-"`
	ReconnectBaseDelay   *int  `json:"-"`
	LinkPreview          *bool `json:"-"`
	// QuietHours sets this session's own quiet hours. Nil leaves them unchanged.
	QuietHours *QuietHoursSetting `json:"-"`
	// DisableQuietHours sends `false`: no quiet hours for this session, even when SEND_QUIET_HOURS sets them.
	DisableQuietHours bool `json:"-"`
	// MinGapMs sets this session's own minimum gap between two sends, in whole milliseconds up to 3600000: a
	// send that comes sooner is refused with 429 SEND_PACING_LIMITED. 0 means no gap for this session, even
	// when SEND_PACING_MIN_GAP_MS sets one. Nil leaves it unchanged.
	MinGapMs *int `json:"-"`
	// MaxPerHour sets the most sends of this session in any 60 minutes, up to 10000: one more is refused with
	// 429 SEND_PACING_LIMITED. 0 means no cap for this session, even when SEND_PACING_MAX_PER_HOUR sets one.
	// Nil leaves it unchanged.
	MaxPerHour *int `json:"-"`

	// ClearMaxReconnectAttempts sends an explicit null, restoring unlimited reconnect attempts. It
	// wins over MaxReconnectAttempts if both are set.
	ClearMaxReconnectAttempts bool `json:"-"`
	// ClearAutoRejectCalls sends an explicit null, restoring the server default.
	ClearAutoRejectCalls bool `json:"-"`
	// ClearReconnectBaseDelay sends an explicit null, restoring the server default.
	ClearReconnectBaseDelay bool `json:"-"`
	// ClearLinkPreview sends an explicit null, restoring the engine's own default.
	ClearLinkPreview bool `json:"-"`
	// ClearQuietHours sends an explicit null, so the session follows SEND_QUIET_HOURS again. It wins
	// over DisableQuietHours and QuietHours.
	ClearQuietHours bool `json:"-"`
	// ClearMinGapMs sends an explicit null, so the session follows SEND_PACING_MIN_GAP_MS again. It wins
	// over MinGapMs if both are set.
	ClearMinGapMs bool `json:"-"`
	// ClearMaxPerHour sends an explicit null, so the session follows SEND_PACING_MAX_PER_HOUR again. It wins
	// over MaxPerHour if both are set.
	ClearMaxPerHour bool `json:"-"`
}

// MarshalJSON emits only the fields the caller actually addressed: a Clear* flag becomes an explicit
// null, a non-nil pointer becomes its value, and a field that is neither is left out entirely so the
// server leaves it unchanged.
func (r UpdateSessionConfigRequest) MarshalJSON() ([]byte, error) {
	out := map[string]any{}
	if r.ClearAutoRejectCalls {
		out["autoRejectCalls"] = nil
	} else if r.AutoRejectCalls != nil {
		out["autoRejectCalls"] = *r.AutoRejectCalls
	}
	if r.ClearMaxReconnectAttempts {
		out["maxReconnectAttempts"] = nil
	} else if r.MaxReconnectAttempts != nil {
		out["maxReconnectAttempts"] = *r.MaxReconnectAttempts
	}
	if r.ClearReconnectBaseDelay {
		out["reconnectBaseDelay"] = nil
	} else if r.ReconnectBaseDelay != nil {
		out["reconnectBaseDelay"] = *r.ReconnectBaseDelay
	}
	if r.ClearLinkPreview {
		out["linkPreview"] = nil
	} else if r.LinkPreview != nil {
		out["linkPreview"] = *r.LinkPreview
	}
	if r.ClearQuietHours {
		out["quietHours"] = nil
	} else if r.DisableQuietHours {
		out["quietHours"] = false
	} else if r.QuietHours != nil {
		out["quietHours"] = *r.QuietHours
	}
	if r.ClearMinGapMs {
		out["minGapMs"] = nil
	} else if r.MinGapMs != nil {
		out["minGapMs"] = *r.MinGapMs
	}
	if r.ClearMaxPerHour {
		out["maxPerHour"] = nil
	} else if r.MaxPerHour != nil {
		out["maxPerHour"] = *r.MaxPerHour
	}
	return json.Marshal(out)
}

// DeliveryFailureQuery filters the cross-session webhook list and the delivery-failure log. Nil
// fields are omitted from the query string. SessionID is ignored by the plain webhook list.
type DeliveryFailureQuery struct {
	SessionID *string
	Limit     *int
	Offset    *int
}

func (q *DeliveryFailureQuery) values() url.Values {
	v := url.Values{}
	if q == nil {
		return v
	}
	setStr(v, "sessionId", q.SessionID)
	setInt(v, "limit", q.Limit)
	setInt(v, "offset", q.Offset)
	return v
}
