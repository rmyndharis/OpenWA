package openwa

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestURLErrorAndLogsRedactQueryAndCredentials(t *testing.T) {
	sentinel := errors.New("dial tcp: connection refused")

	t.Run("transport failure strips query string and userinfo from error and logs", func(t *testing.T) {
		lg := &argsLogger{}
		rt := RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
			return nil, sentinel
		})
		c, err := New("https://proxyuser:proxypass@api.example.com", "k", WithTransport(rt), WithLogger(lg))
		if err != nil {
			t.Fatalf("New: %v", err)
		}

		err = c.Do(context.Background(), "GET", "/api/sessions?token=topsecret&filter=private#frag", url.Values{"extra": {"hidden"}}, nil, nil)
		if err == nil {
			t.Fatal("expected error")
		}
		if !errors.Is(err, sentinel) {
			t.Fatalf("expected wrapped sentinel error, got %v", err)
		}
		msg := err.Error()
		for _, leak := range []string{"topsecret", "hidden", "proxyuser", "proxypass", "frag", "filter=private"} {
			if strings.Contains(msg, leak) {
				t.Errorf("error string leaked %q: %s", leak, msg)
			}
		}
		var ue *url.Error
		if errors.As(err, &ue) {
			for _, leak := range []string{"topsecret", "hidden", "proxyuser", "proxypass", "frag"} {
				if strings.Contains(ue.URL, leak) {
					t.Errorf("url.Error.URL leaked %q: %s", leak, ue.URL)
				}
			}
			if ue.URL != "https://api.example.com/api/sessions" {
				t.Errorf("url.Error.URL = %q, want https://api.example.com/api/sessions", ue.URL)
			}
		}
		logOut := lg.text.String()
		for _, leak := range []string{"topsecret", "hidden", "proxyuser", "proxypass", "frag"} {
			if strings.Contains(logOut, leak) {
				t.Errorf("error log leaked %q: %s", leak, logOut)
			}
		}
		if !strings.Contains(logOut, "https://api.example.com/api/sessions") {
			t.Errorf("expected redacted URL in log, got %s", logOut)
		}
	})

	t.Run("debug log and retry log strip query string and userinfo", func(t *testing.T) {
		lg := &argsLogger{}
		attempts := 0
		rt := RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
			attempts++
			status := http.StatusServiceUnavailable
			if attempts > 1 {
				status = http.StatusOK
			}
			return &http.Response{
				StatusCode: status,
				Header:     http.Header{"Content-Type": {"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{}`)),
				Request:    req,
			}, nil
		})
		policy := RetryPolicy{MaxRetries: 1, BaseDelay: time.Millisecond, MaxDelay: time.Millisecond}
		c, err := New("https://proxyuser:proxypass@api.example.com", "k", WithTransport(rt), WithLogger(lg), WithRetry(policy))
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		if err := c.Do(context.Background(), "GET", "/api/sessions?token=topsecret", url.Values{"q": {"secretquery"}}, nil, nil); err != nil {
			t.Fatalf("Do: %v", err)
		}
		logOut := lg.text.String()
		for _, leak := range []string{"topsecret", "secretquery", "proxyuser", "proxypass"} {
			if strings.Contains(logOut, leak) {
				t.Errorf("debug/retry log leaked %q: %s", leak, logOut)
			}
		}
		if !strings.Contains(logOut, "openwa retrying request") {
			t.Errorf("expected retry log line, got %s", logOut)
		}
	})

	t.Run("timeout error strips query string from wrapped url.Error", func(t *testing.T) {
		rt := RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
			return nil, context.DeadlineExceeded
		})
		c, err := New("https://proxyuser:proxypass@api.example.com", "k", WithTransport(rt))
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		err = c.Do(context.Background(), "GET", "/api/sessions?token=topsecret", nil, nil, nil)
		var te *TimeoutError
		if !errors.As(err, &te) {
			t.Fatalf("expected *TimeoutError, got %v", err)
		}
		if te.Err != nil {
			for _, leak := range []string{"topsecret", "proxyuser", "proxypass"} {
				if strings.Contains(te.Err.Error(), leak) {
					t.Errorf("TimeoutError.Err leaked %q: %s", leak, te.Err.Error())
				}
			}
		}
	})

	t.Run("non-2xx API error strips query string and fragment from Context", func(t *testing.T) {
		rt := RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusBadRequest,
				Header:     http.Header{"Content-Type": {"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"statusCode":400,"message":"bad request"}`)),
				Request:    req,
			}, nil
		})
		c, err := New("https://api.example.com", "k", WithTransport(rt))
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		err = c.Do(context.Background(), "GET", "/api/sessions?token=topsecret#frag", nil, nil, nil)
		var apiErr *APIError
		if !errors.As(err, &apiErr) {
			t.Fatalf("expected *APIError, got %v", err)
		}
		for _, leak := range []string{"topsecret", "frag"} {
			if strings.Contains(apiErr.Context, leak) || strings.Contains(apiErr.Error(), leak) {
				t.Errorf("APIError leaked %q: context=%q err=%q", leak, apiErr.Context, apiErr.Error())
			}
		}
		if apiErr.Context != "GET /api/sessions" {
			t.Errorf("APIError.Context = %q, want %q", apiErr.Context, "GET /api/sessions")
		}
	})

	t.Run("nested url.Error with clean outer URL still redacts inner url.Error", func(t *testing.T) {
		inner := &url.Error{
			Op:  "Get",
			URL: "https://proxyuser:proxypass@upstream.example.com/inner?token=nestedsecret#frag",
			Err: sentinel,
		}
		outer := &url.Error{
			Op:  "Get",
			URL: "https://api.example.com/api/sessions",
			Err: inner,
		}
		sanitized := sanitizeURLError(outer)
		if !errors.Is(sanitized, sentinel) {
			t.Fatalf("expected sentinel error preserved, got %v", sanitized)
		}
		msg := sanitized.Error()
		for _, leak := range []string{"nestedsecret", "proxyuser", "proxypass", "frag"} {
			if strings.Contains(msg, leak) {
				t.Errorf("nested sanitized error leaked %q: %s", leak, msg)
			}
		}
		if !strings.Contains(msg, "https://upstream.example.com/inner") {
			t.Errorf("expected redacted inner URL in %q", msg)
		}
	})

	t.Run("non-comparable error value type inside url.Error does not panic", func(t *testing.T) {
		// Ensure the value type implements error without a pointer receiver.
		var _ error = nonComparableSliceError{}

		cleanOuter := &url.Error{
			Op:  "Get",
			URL: "https://api.example.com/api/sessions",
			Err: nonComparableSliceError{tags: []string{"a", "b"}},
		}
		sanitizedClean := sanitizeURLError(cleanOuter)
		if sanitizedClean == nil || !strings.Contains(sanitizedClean.Error(), "non-comparable: a,b") {
			t.Fatalf("unexpected clean sanitized error: %v", sanitizedClean)
		}

		dirtyOuter := &url.Error{
			Op:  "Get",
			URL: "https://proxyuser:proxypass@api.example.com/api/sessions?token=topsecret",
			Err: nonComparableSliceError{tags: []string{"c"}},
		}
		sanitizedDirty := sanitizeURLError(dirtyOuter)
		msg := sanitizedDirty.Error()
		for _, leak := range []string{"topsecret", "proxyuser", "proxypass"} {
			if strings.Contains(msg, leak) {
				t.Errorf("sanitized non-comparable error leaked %q: %s", leak, msg)
			}
		}
		if !strings.Contains(msg, "non-comparable: c") {
			t.Errorf("expected wrapped non-comparable error message in %q", msg)
		}
	})

	t.Run("malformed URL fallback strips authority userinfo query and fragment", func(t *testing.T) {
		cases := []struct {
			raw  string
			want string
		}{
			{
				raw:  "http://proxyuser:p@ss@api.example.com:notaport/api/sessions?token=topsecret#frag",
				want: "http://api.example.com:notaport/api/sessions",
			},
			{
				raw:  "socks5h://socksuser:sockspass@proxy.local:badport?auth=hidden#f",
				want: "socks5h://proxy.local:badport",
			},
			{
				raw:  "http://user:pass@host:1234/path\x7f?token=secret#frag",
				want: "http://host:1234/path\x7f",
			},
		}
		for _, tc := range cases {
			got := redactRawURL(tc.raw)
			if got != tc.want {
				t.Errorf("redactRawURL(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		}
	})

	t.Run("single and multi-unwrap error trees preserve sentinels and redact every branch", func(t *testing.T) {
		outerSentinel := errors.New("outer failure")
		dirty1 := &url.Error{
			Op:  "Get",
			URL: "https://u1:p1@a.example.com/api/one?token=secret1#f1",
			Err: sentinel,
		}
		dirty2 := &url.Error{
			Op:  "Post",
			URL: "https://u2:p2@b.example.com/api/two?token=secret2#f2",
			Err: context.DeadlineExceeded,
		}

		// Single-unwrap preserves outer message and inner sentinel.
		single := fmt.Errorf("gateway call failed: %w", dirty1)
		sSingle := sanitizeURLError(single)
		if !errors.Is(sSingle, sentinel) {
			t.Fatalf("single-unwrap lost inner sentinel: %v", sSingle)
		}
		if !strings.Contains(sSingle.Error(), "gateway call failed:") {
			t.Errorf("single-unwrap lost outer message: %q", sSingle.Error())
		}
		for _, leak := range []string{"u1", "p1", "secret1", "f1"} {
			if strings.Contains(sSingle.Error(), leak) {
				t.Errorf("single-unwrap leaked %q in %q", leak, sSingle.Error())
			}
		}
		var ue *url.Error
		if !errors.As(sSingle, &ue) || ue.URL != "https://a.example.com/api/one" {
			t.Fatalf("single-unwrap url.Error = %+v", ue)
		}

		// Multi-unwrap fmt.Errorf("%w: %w", sentinel, dirtyUE) preserves BOTH sentinels.
		multi := fmt.Errorf("%w: %w", outerSentinel, dirty1)
		sMulti := sanitizeURLError(multi)
		if !errors.Is(sMulti, outerSentinel) {
			t.Fatalf("multi-unwrap lost outerSentinel: %v", sMulti)
		}
		if !errors.Is(sMulti, sentinel) {
			t.Fatalf("multi-unwrap lost inner sentinel: %v", sMulti)
		}
		for _, leak := range []string{"u1", "p1", "secret1", "f1"} {
			if strings.Contains(sMulti.Error(), leak) {
				t.Errorf("multi-unwrap leaked %q in %q", leak, sMulti.Error())
			}
		}
		var multiUE *url.Error
		if !errors.As(sMulti, &multiUE) || multiUE.URL != "https://a.example.com/api/one" {
			t.Fatalf("multi-unwrap url.Error = %+v", multiUE)
		}

		// Multi-unwrap errors.Join with two dirty branches redacts BOTH.
		joined := errors.Join(dirty1, dirty2)
		sJoined := sanitizeURLError(joined)
		if !errors.Is(sJoined, sentinel) || !errors.Is(sJoined, context.DeadlineExceeded) {
			t.Fatalf("joined error lost sentinels: %v", sJoined)
		}
		for _, leak := range []string{"u1", "p1", "secret1", "f1", "u2", "p2", "secret2", "f2"} {
			if strings.Contains(sJoined.Error(), leak) {
				t.Errorf("joined error leaked %q in %q", leak, sJoined.Error())
			}
		}
		if !strings.Contains(sJoined.Error(), "https://a.example.com/api/one") ||
			!strings.Contains(sJoined.Error(), "https://b.example.com/api/two") {
			t.Errorf("joined error missing redacted URLs: %q", sJoined.Error())
		}

		// Typed-nil *url.Error does not panic.
		var typedNil *url.Error
		if got := sanitizeURLError(typedNil); got != typedNil {
			t.Errorf("typed-nil *url.Error changed unexpectedly: %v", got)
		}
	})

	t.Run("checkPathSegments strips query fragment and URL credentials from errors", func(t *testing.T) {
		cases := []struct {
			path       string
			allowEmpty bool
		}{
			{path: "https://u:p@evil.example/x?token=topsecret#frag", allowEmpty: true},
			{path: "api/sessions?token=topsecret#frag", allowEmpty: true},
			{path: "/api/sessions//contacts?token=topsecret#frag", allowEmpty: false},
			{path: "/api/sessions/../secret?token=topsecret#frag", allowEmpty: true},
		}
		for _, tc := range cases {
			err := checkPathSegments(tc.path, tc.allowEmpty)
			if err == nil {
				t.Fatalf("expected error for %q", tc.path)
			}
			for _, leak := range []string{"topsecret", "frag", "u:p"} {
				if strings.Contains(err.Error(), leak) {
					t.Errorf("checkPathSegments(%q) leaked %q: %s", tc.path, leak, err.Error())
				}
			}
		}
	})

	t.Run("embedded URLs in url.Error.Err and leaf errors are redacted while preserving Timeout()", func(t *testing.T) {
		proxyURL := "socks5h://socksuser:sockspass@proxy.internal:1080/tunnel?auth=hidden#f"

		// Dirty proxy URL inside url.Error.Err with clean outer url.Error.URL.
		dirtyInner := &url.Error{
			Op:  "Get",
			URL: "https://api.example.com/api/sessions",
			Err: errors.New("proxyconnect tcp: dial via " + proxyURL),
		}
		sanitizedInner := sanitizeURLError(dirtyInner)
		msg := sanitizedInner.Error()
		for _, leak := range []string{"socksuser", "sockspass", "hidden", "#f"} {
			if strings.Contains(msg, leak) {
				t.Errorf("url.Error.Err leaked %q: %s", leak, msg)
			}
		}
		if !strings.Contains(msg, "socks5h://proxy.internal:1080/tunnel") {
			t.Errorf("expected redacted proxy URL in %q", msg)
		}
		var ue *url.Error
		if !errors.As(sanitizedInner, &ue) {
			t.Fatalf("expected *url.Error, got %T", sanitizedInner)
		}
		if errors.Unwrap(ue.Err) != nil {
			t.Errorf("dirty leaf error should not retain raw wrapped error, got %v", errors.Unwrap(ue.Err))
		}

		// Non-*url.Error leaf error redacts embedded URLs without retaining raw leaf.
		rawLeaf := errors.New("connect failed for https://u:p@target.example/p?token=topsecret#frag")
		sanitizedLeaf := sanitizeURLError(rawLeaf)
		for _, leak := range []string{"u:p", "topsecret", "frag"} {
			if strings.Contains(sanitizedLeaf.Error(), leak) {
				t.Errorf("leaf error leaked %q: %s", leak, sanitizedLeaf.Error())
			}
		}
		if sanitizedLeaf.Error() != "connect failed for https://target.example/p" {
			t.Errorf("sanitized leaf = %q", sanitizedLeaf.Error())
		}
		if errors.Unwrap(sanitizedLeaf) != nil {
			t.Errorf("sanitized leaf retained raw inner error: %v", errors.Unwrap(sanitizedLeaf))
		}

		// Dirty timeout leaf preserves Timeout() both directly and through Client.Do.
		dirtyTimeoutLeaf := directTimeoutError{msg: "dial timeout via " + proxyURL}
		sanitizedTimeout := sanitizeURLError(dirtyTimeoutLeaf)
		if !isTimeout(sanitizedTimeout) {
			t.Fatalf("expected Timeout() preserved on sanitized leaf, got %T", sanitizedTimeout)
		}
		for _, leak := range []string{"socksuser", "sockspass", "hidden"} {
			if strings.Contains(sanitizedTimeout.Error(), leak) {
				t.Errorf("timeout leaf leaked %q: %s", leak, sanitizedTimeout.Error())
			}
		}
		if errors.Unwrap(sanitizedTimeout) != nil {
			t.Errorf("sanitized timeout leaf retained raw inner error: %v", errors.Unwrap(sanitizedTimeout))
		}

		rt := RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
			return nil, dirtyTimeoutLeaf
		})
		c, err := New("https://api.example.com", "k", WithTransport(rt))
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		doErr := c.Do(context.Background(), "GET", "/api/sessions", nil, nil, nil)
		var te *TimeoutError
		if !errors.As(doErr, &te) {
			t.Fatalf("expected *TimeoutError, got %v", doErr)
		}
		for _, leak := range []string{"socksuser", "sockspass", "hidden"} {
			if strings.Contains(doErr.Error(), leak) {
				t.Errorf("TimeoutError leaked %q: %s", leak, doErr.Error())
			}
		}
	})

	t.Run("redactMessageUrls handles adjacent and nested URLs without truncating query commas", func(t *testing.T) {
		cases := []struct {
			in   string
			want string
		}{
			{"https://u:p@h/a,https://u2:p2@h2/b", "https://h/a,https://h2/b"},
			{"https://u:p@h/a;https://u2:p2@h2/b", "https://h/a;https://h2/b"},
			{"http://http://u:p@h/a", "http://http://h/a"},
			{"http://http://u:p@h/a?s=1", "http://http://h/a"},
			{"https://h/proxy/https://u:p@t/b", "https://h/proxy/https://t/b"},
			{"https://u:p@h/a?tokens=secret1,secret2", "https://h/a"},
			{"https://u:p@h/a?next=https://u2:p2@h2/b&x=1", "https://h/a"},
			{"https://u:p@h/a#https://u2:p2@h2/b", "https://h/a"},
			{"http://[::1]:8080,https://u2:p2@h2/b", "http://[::1]:8080,https://h2/b"},
		}
		for _, tc := range cases {
			got := redactMessageUrls(tc.in, "")
			if got != tc.want {
				t.Errorf("redactMessageUrls(%q) = %q, want %q", tc.in, got, tc.want)
			}
		}
		bracketed := redactMessageUrls("[https://u:p@h/a,https://u2:p2@h2/b]", "")
		for _, leak := range []string{"u:p", "u2:p2"} {
			if strings.Contains(bracketed, leak) {
				t.Errorf("bracketed URLs leaked %q: %q", leak, bracketed)
			}
		}
		if !strings.Contains(bracketed, "https://h/a,https://h2/b") {
			t.Errorf("unexpected bracketed output: %q", bracketed)
		}
	})

	t.Run("extended query parameters are redacted when rawURL is a prefix", func(t *testing.T) {
		got := redactMessageUrls("redirect http://host/api?limit=10&token=SECRET", "http://host/api?limit=10")
		if got != "redirect http://host/api" {
			t.Errorf("redactMessageUrls extended query = %q, want %q", got, "redirect http://host/api")
		}
		malformed := redactMessageUrls(
			"Invalid URI: https://u:p@my host:2785/api?limit=10&token=SECRET",
			"https://u:p@my host:2785/api?limit=10",
		)
		if malformed != "Invalid URI: https://my host:2785/api" {
			t.Errorf("redactMessageUrls malformed extended query = %q", malformed)
		}

		wrapped := fmt.Errorf("redirect to http://host/api?limit=10&token=SECRET: %w", &url.Error{
			Op:  "Get",
			URL: "http://host/api?limit=10",
			Err: sentinel,
		})
		sanitized := sanitizeURLError(wrapped)
		if !errors.Is(sanitized, sentinel) {
			t.Fatalf("expected sentinel preserved, got %v", sanitized)
		}
		for _, leak := range []string{"limit=10", "token=SECRET", "SECRET"} {
			if strings.Contains(sanitized.Error(), leak) {
				t.Errorf("wrapped url.Error leaked %q: %q", leak, sanitized.Error())
			}
		}

		wrappedLeaf := fmt.Errorf("redirect to http://host/api?limit=10&token=SECRET: %w", errors.New("http://host/api?limit=10"))
		sanitizedLeaf := sanitizeURLError(wrappedLeaf)
		for _, leak := range []string{"limit=10", "token=SECRET", "SECRET"} {
			if strings.Contains(sanitizedLeaf.Error(), leak) {
				t.Errorf("wrapped leaf error leaked %q: %q", leak, sanitizedLeaf.Error())
			}
		}
	})

	t.Run("scheme-less and embedded userinfo separators do not leak secrets", func(t *testing.T) {
		cases := []struct {
			in        string
			forbidden []string
		}{
			{"err http://u1:p1@h1/foo/://bar?secret=1", []string{"u1:p1", "secret=1"}},
			{"err http://u1:p1@h1/foo/://u2:p2@h2/bar?secret=1", []string{"u1:p1", "u2:p2", "secret=1"}},
			{"err https://://user:pw@host/a?secret=1", []string{"user:pw", "secret=1"}},
			{"err http://123://user:pw@host/a?secret=1", []string{"user:pw", "secret=1"}},
			{"proxy http://user:my_SECRET_pw://b@host/path?s=1 failed", []string{"my_SECRET_pw", "s=1", "user:"}},
			{"proxy http://user:pw://b@host/path?s=1 failed", []string{"user:pw", "s=1"}},
			{"https://u1:p1@h1/a,https://u2:p2@h2/b", []string{"u1:p1", "u2:p2"}},
			{"http://http://u:p@h/a?s=1", []string{"u:p", "s=1"}},
			{"https://h/a?tokens=s1,s2", []string{"tokens", "s1", "s2"}},
		}
		for _, tc := range cases {
			got := redactMessageUrls(tc.in, "")
			for _, secret := range tc.forbidden {
				if strings.Contains(got, secret) {
					t.Errorf("redactMessageUrls(%q) leaked %q in %q", tc.in, secret, got)
				}
			}
		}
		waPath := "err http://h/api/sessions/s1/contacts/628123@c.us"
		if got := redactMessageUrls(waPath, ""); got != waPath {
			t.Errorf("redactMessageUrls(%q) = %q, want %q", waPath, got, waPath)
		}
	})
}

type directTimeoutError struct {
	msg string
}

func (e directTimeoutError) Error() string { return e.msg }
func (directTimeoutError) Timeout() bool   { return true }

type nonComparableSliceError struct {
	tags []string
}

func (e nonComparableSliceError) Error() string {
	return "non-comparable: " + strings.Join(e.tags, ",")
}

func TestGroupTypedRequestStructsAndWirePayloads(t *testing.T) {
	ctx := context.Background()

	var bodies []string
	rt := RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
		b, _ := io.ReadAll(req.Body)
		bodies = append(bodies, string(b))
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": {"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"success":true,"results":[]}`)),
			Request:    req,
		}, nil
	})
	c := newTestClient(t, rt)

	// Compile-time and serialization check for the exported typed structs.
	pBytes, err := json.Marshal(ParticipantsRequest{Participants: []string{"6281@c.us"}})
	if err != nil || string(pBytes) != `{"participants":["6281@c.us"]}` {
		t.Fatalf("ParticipantsRequest marshal = %s, %v", pBytes, err)
	}
	sBytes, err := json.Marshal(GroupSubjectRequest{Subject: "Team"})
	if err != nil || string(sBytes) != `{"subject":"Team"}` {
		t.Fatalf("GroupSubjectRequest marshal = %s, %v", sBytes, err)
	}
	dBytes, err := json.Marshal(GroupDescriptionRequest{Description: "Notes"})
	if err != nil || string(dBytes) != `{"description":"Notes"}` {
		t.Fatalf("GroupDescriptionRequest marshal = %s, %v", dBytes, err)
	}
	lBytes, err := json.Marshal(GroupMemberLabelRequest{Label: "Ops"})
	if err != nil || string(lBytes) != `{"label":"Ops"}` {
		t.Fatalf("GroupMemberLabelRequest marshal = %s, %v", lBytes, err)
	}

	if _, err := c.Groups.AddParticipants(ctx, "s1", "g@g.us", []string{"6281@c.us"}); err != nil {
		t.Fatalf("AddParticipants: %v", err)
	}
	if _, err := c.Groups.SetSubject(ctx, "s1", "g@g.us", "Team"); err != nil {
		t.Fatalf("SetSubject: %v", err)
	}
	if _, err := c.Groups.SetDescription(ctx, "s1", "g@g.us", "Notes"); err != nil {
		t.Fatalf("SetDescription: %v", err)
	}
	if _, err := c.Groups.SetMemberLabel(ctx, "s1", "g@g.us", "Ops"); err != nil {
		t.Fatalf("SetMemberLabel: %v", err)
	}
	want := []string{
		`{"participants":["6281@c.us"]}`,
		`{"subject":"Team"}`,
		`{"description":"Notes"}`,
		`{"label":"Ops"}`,
	}
	for i, w := range want {
		if bodies[i] != w {
			t.Errorf("body[%d] = %s, want %s", i, bodies[i], w)
		}
	}
}
