package openwa

import (
	"context"
	"net/url"
	"testing"
)

// net/http sends a request that carries Idempotency-Key again after a dropped connection, so the
// key from the context reaches only the routes where the gateway deduplicates.
func TestIdempotencyKeyReachesOnlyRoutesThatHonorIt(t *testing.T) {
	rt := &recordTransport{status: 200, body: `{}`}
	c := newTestClient(t, rt)
	ctx := WithIdempotencyKey(context.Background(), "order-1")
	for _, tc := range []struct {
		name string
		do   func() error
		want string
	}{
		{"send-text", func() error { _, err := c.Messages.SendText(ctx, "s", SendTextRequest{}); return err }, "order-1"},
		{"send-album", func() error { _, err := c.Messages.SendAlbum(ctx, "s", SendAlbumRequest{}); return err }, "order-1"},
		{"reply", func() error { _, err := c.Messages.Reply(ctx, "s", ReplyMessageRequest{}); return err }, "order-1"},
		{"forward", func() error { _, err := c.Messages.Forward(ctx, "s", ForwardMessageRequest{}); return err }, "order-1"},
		{"send-bulk", func() error { _, err := c.Messages.SendBulk(ctx, "s", SendBulkRequest{}); return err }, ""},
		{"click-button", func() error { _, err := c.Messages.ClickButton(ctx, "s", ClickButtonRequest{}); return err }, "order-1"},
		{"status send-text", func() error { _, err := c.Status.SendText(ctx, "s", SendTextStatusRequest{}); return err }, "order-1"},
		{"status send-image", func() error { _, err := c.Status.SendImage(ctx, "s", SendImageStatusRequest{}); return err }, "order-1"},
		{"status send-video", func() error { _, err := c.Status.SendVideo(ctx, "s", SendVideoStatusRequest{}); return err }, "order-1"},
		{"status send-voice", func() error { _, err := c.Status.SendVoice(ctx, "s", SendVoiceStatusRequest{}); return err }, "order-1"},
		{"groups create", func() error { _, err := c.Groups.Create(ctx, "s", CreateGroupRequest{}); return err }, "order-1"},
		{"do on a keyed route", func() error {
			return c.Do(ctx, "POST", "/api/sessions/s/messages/send-text", nil, map[string]string{}, nil)
		}, "order-1"},
		{"do on a keyed route with trailing slash", func() error {
			return c.Do(ctx, "POST", "/api/sessions/s/messages/send-text/", nil, map[string]string{}, nil)
		}, "order-1"},
		{"do on groups create with trailing slash", func() error {
			return c.Do(ctx, "POST", "/api/sessions/s/groups/", nil, map[string]string{}, nil)
		}, "order-1"},
		{"do on a keyed route with trailing slash and query/fragment", func() error {
			return c.Do(ctx, "POST", "/api/sessions/s/messages/send-text/?x=1#client", nil, map[string]string{}, nil)
		}, "order-1"},
		{"do with a query in the path", func() error {
			return c.Do(ctx, "POST", "/api/sessions/s/messages/send-text?x=1", nil, map[string]string{}, nil)
		}, "order-1"},
		{"do with a fragment", func() error {
			return c.Do(ctx, "POST", "/api/sessions/s/messages/send-text#client", nil, map[string]string{}, nil)
		}, "order-1"},
		{"do with a query and fragment", func() error {
			return c.Do(ctx, "POST", "/api/sessions/s/messages/send-text?x=1#client", nil, map[string]string{}, nil)
		}, "order-1"},
		{"do with separate query values", func() error {
			return c.Do(ctx, "POST", "/api/sessions/s/messages/send-text", url.Values{"x": {"1"}}, map[string]string{}, nil)
		}, "order-1"},
		{"do on a bulk route with a query", func() error {
			return c.Do(ctx, "POST", "/api/sessions/s/messages/send-bulk?x=1", nil, map[string]string{}, nil)
		}, ""},
		{"do on a product route with a fragment", func() error {
			return c.Do(ctx, "POST", "/api/sessions/s/messages/send-product#client", nil, map[string]string{}, nil)
		}, ""},
		{"do with a non-POST method", func() error {
			return c.Do(ctx, "GET", "/api/sessions/s/messages/send-text?x=1", nil, nil, nil)
		}, ""},
		{"do on another route", func() error { return c.Do(ctx, "POST", "/api/sessions/s/groups/join", nil, map[string]string{}, nil) }, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rt.lastReq = nil
			if err := tc.do(); err != nil {
				t.Fatal(err)
			}
			if got := rt.lastReq.Header.Get("Idempotency-Key"); got != tc.want {
				t.Fatalf("Idempotency-Key = %q, want %q", got, tc.want)
			}
		})
	}
}
