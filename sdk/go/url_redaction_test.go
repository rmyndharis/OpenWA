package openwa

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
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

	t.Run("delimiter rawURL suffixes, opaque schemes, url.Error.Op, quoted punctuation, net.Error, cycles, and body-read rawURL", func(t *testing.T) {
		// Delimiter-bearing rawURL suffixes and subpaths with additional delimiters.
		if got := redactMessageUrls("err http://host/api/items(1)?token=SECRET", "http://host/api/items(1)"); got != "err http://host/api/items(1)" {
			t.Errorf("delimiter rawURL query = %q", got)
		}
		if got := redactMessageUrls("err http://host/api/items(1)/sub?token=SECRET", "http://host/api/items(1)"); got != "err http://host/api/items(1)/sub" {
			t.Errorf("delimiter rawURL subpath query = %q", got)
		}
		if got := redactMessageUrls("err http://u:SECRET@host/a(1)/b(2)?k=SECRET2", "http://u:SECRET@host/a(1)"); got != "err http://host/a(1)/b(2)" {
			t.Errorf("delimiter rawURL nested delim subpath = %q", got)
		}
		if got := redactMessageUrls("http://u:p@example.com,https://u2:p2@h2/b?s=1", ""); got != "http://example.com,https://h2/b" {
			t.Errorf("pathless adjacent URL = %q", got)
		}

		// Opaque, relative-path, and non-RFC-scheme strings containing "://".
		for _, tc := range []struct {
			raw  string
			want string
		}{
			{"mailto:foo://user:SECRET@evil.com/x?q=1", "mailto:foo://evil.com/x"},
			{"foo/bar://user:SECRET@evil.com/x?q=1", "foo/bar://evil.com/x"},
			{"bad_scheme://user:SECRET@evil.com/x?q=1", "bad_scheme://evil.com/x"},
			{"123://user:SECRET@evil.com/x?q=1", "123://evil.com/x"},
			{"foo_://u:LEAKME@proxy.local/a?k=1", "foo_://proxy.local/a"},
		} {
			got := redactRawURL(tc.raw)
			if got != tc.want {
				t.Errorf("redactRawURL(%q) = %q, want %q", tc.raw, got, tc.want)
			}
			for _, leak := range []string{"SECRET", "LEAKME", "q=1", "k=1"} {
				if strings.Contains(got, leak) {
					t.Errorf("redactRawURL(%q) leaked %q in %q", tc.raw, leak, got)
				}
			}
		}

		// Dirty url.Error.Op is redacted even when URL and Err are clean.
		dirtyOp := &url.Error{
			Op:  "Get https://u:SECRET@proxy.local/a?k=1",
			URL: "https://api.example.com/ok",
			Err: sentinel,
		}
		sanitizedOp := sanitizeURLError(dirtyOp)
		if strings.Contains(sanitizedOp.Error(), "SECRET") || strings.Contains(sanitizedOp.Error(), "k=1") {
			t.Errorf("url.Error.Op leaked secret: %q", sanitizedOp.Error())
		}
		var opUE *url.Error
		if !errors.As(sanitizedOp, &opUE) || opUE.Op != "Get https://proxy.local/a" {
			t.Errorf("sanitized url.Error.Op = %+v", opUE)
		}

		// Sentence-ending punctuation with %q-escaped URLs.
		quotedUE := &url.Error{
			Op:  "Get",
			URL: `http://u:SECRET@host/api?k="VAL"`,
			Err: sentinel,
		}
		punctWrapped := fmt.Errorf("request failed: %w.", quotedUE)
		sanitizedPunct := sanitizeURLError(punctWrapped)
		if !errors.Is(sanitizedPunct, sentinel) {
			t.Fatalf("expected sentinel preserved, got %v", sanitizedPunct)
		}
		for _, leak := range []string{"SECRET", "VAL", "u:"} {
			if strings.Contains(sanitizedPunct.Error(), leak) {
				t.Errorf("punctuated wrapped error leaked %q in %q", leak, sanitizedPunct.Error())
			}
		}
		if !strings.HasSuffix(sanitizedPunct.Error(), ".") {
			t.Errorf("expected trailing period preserved: %q", sanitizedPunct.Error())
		}

		customQuoted := customWrapErr{
			msg: fmt.Sprintf("failed %q.", quotedUE.URL),
			err: quotedUE,
		}
		sanitizedQuoted := sanitizeURLError(customQuoted)
		for _, leak := range []string{"SECRET", "VAL", "u:"} {
			if strings.Contains(sanitizedQuoted.Error(), leak) {
				t.Errorf("custom quoted error leaked %q in %q", leak, sanitizedQuoted.Error())
			}
		}
		if sanitizedQuoted.Error() != `failed "http://host/api".` {
			t.Errorf("sanitized custom quoted = %q", sanitizedQuoted.Error())
		}

		// net.Error Temporary() and Timeout() are preserved on sanitized leaf and wrapper errors.
		dirtyNetLeaf := testNetError{
			msg:       "dial via socks5h://su:sp@proxy.local:1080/p?tok=SECRET",
			timeout:   false,
			temporary: true,
		}
		sanitizedNet := sanitizeURLError(dirtyNetLeaf)
		var netErr net.Error
		if !errors.As(sanitizedNet, &netErr) {
			t.Fatalf("expected net.Error preserved, got %T", sanitizedNet)
		}
		if netErr.Timeout() != false || netErr.Temporary() != true {
			t.Errorf("net.Error flags = (timeout=%v, temp=%v), want (false, true)", netErr.Timeout(), netErr.Temporary())
		}
		if strings.Contains(sanitizedNet.Error(), "SECRET") || strings.Contains(sanitizedNet.Error(), "su:sp") {
			t.Errorf("sanitized net.Error leaked secret: %q", sanitizedNet.Error())
		}

		// Cyclic error graph terminates safely without stack overflow and redacts secrets.
		cycA := &cyclicError{msg: "outer https://u:SECRET@proxy.local/a?k=1"}
		cycB := &cyclicError{msg: "inner", next: cycA}
		cycA.next = cycB
		sanitizedCyc := sanitizeURLError(cycA)
		if strings.Contains(sanitizedCyc.Error(), "SECRET") || strings.Contains(sanitizedCyc.Error(), "k=1") {
			t.Errorf("cyclic error leaked secret: %q", sanitizedCyc.Error())
		}

		// loggingMiddleware and Client.Do body-read pass req.URL as rawURL for delimiter-bearing URLs.
		lg := &argsLogger{}
		rtLog := RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
			return nil, errors.New("err http://api.example.com/api/items(1)?token=SECRET")
		})
		cLog, err := New("http://api.example.com", "k", WithTransport(rtLog), WithLogger(lg))
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		doErr := cLog.Do(context.Background(), "GET", "/api/items(1)", nil, nil, nil)
		if doErr == nil || strings.Contains(doErr.Error(), "SECRET") {
			t.Errorf("Do error leaked secret: %v", doErr)
		}
		if strings.Contains(lg.text.String(), "SECRET") {
			t.Errorf("loggingMiddleware leaked secret: %s", lg.text.String())
		}

		rtBody := RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": {"application/json"}},
				Body:       io.NopCloser(errReader{err: errors.New("read failed http://api.example.com/api/items(1)/sub?token=SECRET")}),
				Request:    req,
			}, nil
		})
		cBody, err := New("http://api.example.com", "k", WithTransport(rtBody))
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		bodyErr := cBody.Do(context.Background(), "GET", "/api/items(1)", nil, nil, nil)
		if bodyErr == nil || strings.Contains(bodyErr.Error(), "SECRET") {
			t.Errorf("body read error leaked secret: %v", bodyErr)
		}
	})

	t.Run("typed nil wrapped errors, rawURL preservation, opaque URLs, protocol-relative, multi-slash, sub-delims, and repeated rawURL replacement", func(t *testing.T) {
		// Typed-nil *url.Error wrapped in single-unwrap and multi-unwrap must not panic.
		singleNil := customWrapErr{msg: "outer clean", err: (*url.Error)(nil)}
		if got := sanitizeURLError(singleNil); got == nil || got.Error() != "outer clean" {
			t.Errorf("single typed-nil unwrap = %v", got)
		}
		singleNilDirtyOuter := customWrapErr{
			msg: "outer https://u:SECRET@host/p?k=1",
			err: (*url.Error)(nil),
		}
		if got := sanitizeURLError(singleNilDirtyOuter); got == nil || strings.Contains(got.Error(), "SECRET") || got.Error() != "outer https://host/p" {
			t.Errorf("single typed-nil dirty outer = %v", got)
		}
		multiNilOnly := customMultiErr{
			msg:  "multi nil only",
			errs: []error{(*url.Error)(nil)},
		}
		if got := sanitizeURLError(multiNilOnly); got == nil || got.Error() != "multi nil only" {
			t.Errorf("multi typed-nil only = %v", got)
		}
		multiNil := customMultiErr{
			msg:  "multi https://u:SECRET@host/p?k=1",
			errs: []error{(*url.Error)(nil), &url.Error{Op: "Get", URL: "https://u2:SECRET2@h2/x?a=1", Err: sentinel}},
		}
		gotMultiNil := sanitizeURLError(multiNil)
		if gotMultiNil == nil {
			t.Fatal("expected non-nil sanitized multi error")
		}
		for _, leak := range []string{"SECRET", "SECRET2", "u2:", "a=1"} {
			if strings.Contains(gotMultiNil.Error(), leak) {
				t.Errorf("multi typed-nil leaked %q: %q", leak, gotMultiNil.Error())
			}
		}
		if unwrapped := gotMultiNil.(interface{ Unwrap() []error }).Unwrap(); len(unwrapped) != 2 || !errors.Is(unwrapped[1], sentinel) {
			t.Errorf("multi typed-nil lost sibling sentinel: %v", unwrapped)
		}

		// Scheme-less :// and non-alpha-scheme URLs inside messages.
		for _, tc := range []struct {
			in   string
			want string
		}{
			{"err ://user:SECRET@host/a?token=1", "err ://host/a"},
			{"err 123://user:SECRET@host/a?token=1", "err 123://host/a"},
			{"err foo_://user:SECRET@host/a?token=1", "err foo_://host/a"},
			{"err ://", "err ://"},
			// Protocol-relative and multi-slash URLs.
			{"//user:SECRET@api.example/v1?token=1#frag", "//api.example/v1"},
			{`parse "//user:secretpass@api.example:badport/api/sessions?token=SECRET": invalid port`, `parse "//api.example:badport/api/sessions": invalid port`},
			{"redirect //api.example/v1?token=SECRET#frag", "redirect //api.example/v1"},
			{"https:///user:SECRET@api.example/v1?token=1#frag", "https:///api.example/v1"},
			{"https://///user:SECRET@api.example:badport/v1?token=1", "https://///api.example:badport/v1"},
			{"https://u1:p1@h1/a,//u2:p2@h2/b?s=1", "https://h1/a,//h2/b"},
			// Plain comments and clean protocol-relative paths stay untouched.
			{"// this is a comment ? keep @ keep", "// this is a comment ? keep @ keep"},
			{"//plain/path/628123@c.us", "//plain/path/628123@c.us"},
			// RFC 3986 sub-delims '(', ')', '\'' in userinfo passwords before '@'.
			{"err https://user:p(a)s's@api.example.com/v1?token=SECRET", "err https://api.example.com/v1"},
			{"err https://user:p)ss@api.example.com/v1?token=SECRET", "err https://api.example.com/v1"},
			{"err (https://user:p(a)s's@api.example.com/v1?token=SECRET)", "err (https://api.example.com/v1)"},
			{"err (https://user:p(a)s@api.example.com)", "err (https://api.example.com)"},
			{"err 'https://user:p(1)@api.example.com'", "err 'https://api.example.com'"},
			// Opening wrapper closing delimiters must not cross into trailing '@'.
			{"err (https://api.example.com)@after", "err (https://api.example.com)@after"},
			{"err 'https://api.example.com'@after", "err 'https://api.example.com'@after"},
		} {
			if got := redactMessageUrls(tc.in, ""); got != tc.want {
				t.Errorf("redactMessageUrls(%q) = %q, want %q", tc.in, got, tc.want)
			}
		}

		// redactRawURL on protocol-relative and multi-slash URLs.
		for _, tc := range []struct {
			raw  string
			want string
		}{
			{"//user:SECRET@host:8080/p?k=1#f", "//host:8080/p"},
			{"//user:p@ss@host:badport/p?k=1", "//host:badport/p"},
			{"https:///user:SECRET@host/p?k=1#f", "https:///host/p"},
			{"https://///user:SECRET@host:badport/p?k=1", "https://///host:badport/p"},
		} {
			if got := redactRawURL(tc.raw); got != tc.want {
				t.Errorf("redactRawURL(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		}

		// Outer delimiter-bearing rawURL is preserved when descending into *url.Error.
		nestedOuter := &url.Error{
			Op:  "Get",
			URL: "https://proxy.internal/connect",
			Err: errors.New("upstream failed for http://api.example.com/api/items(1)?token=SECRET"),
		}
		sanitizedNested := sanitizeURLErrorWithRawURL(nestedOuter, "http://api.example.com/api/items(1)")
		if strings.Contains(sanitizedNested.Error(), "SECRET") {
			t.Errorf("nested url.Error lost outer delimiter rawURL: %q", sanitizedNested.Error())
		}
		if !strings.Contains(sanitizedNested.Error(), "http://api.example.com/api/items(1)") {
			t.Errorf("unexpected nested output: %q", sanitizedNested.Error())
		}

		// redactURL redacts opaque *url.URL credentials and query strings.
		opaqueURL, err := url.Parse("https:foo://user:SECRET@host/path?token=SECRET2#frag")
		if err != nil {
			t.Fatalf("url.Parse opaque: %v", err)
		}
		gotOpaque := redactURL(opaqueURL)
		if gotOpaque != "https:foo://host/path" {
			t.Errorf("redactURL(opaque) = %q, want %q", gotOpaque, "https:foo://host/path")
		}
		manualOpaque := &url.URL{Scheme: "https", Opaque: "foo://user:SECRET@host/path?token=SECRET2#frag"}
		if got := redactURL(manualOpaque); got != "https:foo://host/path" {
			t.Errorf("redactURL(manualOpaque) = %q, want %q", got, "https:foo://host/path")
		}

		// Repeated scheme-less delimiter rawURL strips trailing query (step-count scaling is checked in TestRedactionVectors).
		repeated := strings.Repeat("/a(1)", 4000) + "?token=SECRET"
		gotRep := redactMessageUrls(repeated, "/a(1)")
		if strings.Contains(gotRep, "SECRET") || gotRep != strings.Repeat("/a(1)", 4000) {
			t.Errorf("repeated rawURL redaction failed: len=%d suffix=%q", len(gotRep), gotRep[max(0, len(gotRep)-20):])
		}
		// Repeated unmatched '(' in authority preserves the message untouched.
		manyParens := "https://" + strings.Repeat("(", 10000)
		if got := redactMessageUrls(manyParens, ""); got != manyParens {
			t.Errorf("manyParens unexpectedly modified")
		}
	})

	t.Run("typed nil errors do not panic in loggingMiddleware, isTimeout, retryMiddleware, or Client.Do", func(t *testing.T) {
		var typedNil *url.Error
		if isTimeout(typedNil) {
			t.Fatalf("isTimeout(typedNil) = true, want false")
		}
		wrappedTypedNil := customWrapErr{msg: "outer", err: typedNil}
		if isTimeout(wrappedTypedNil) {
			t.Fatalf("isTimeout(wrappedTypedNil) = true, want false")
		}
		urlWrapTypedNil := &url.Error{Op: "Get", URL: "https://example.com", Err: typedNil}
		if isTimeout(urlWrapTypedNil) {
			t.Fatalf("isTimeout(urlWrapTypedNil) = true, want false")
		}
		multiWithRealTimeout := customMultiErr{
			msg:  "multi",
			errs: []error{typedNil, directTimeoutError{msg: "timed out"}},
		}
		if !isTimeout(multiWithRealTimeout) {
			t.Fatalf("isTimeout(multiWithRealTimeout) = false, want true")
		}
		multiWithDeadline := customMultiErr{
			msg:  "multi",
			errs: []error{typedNil, context.DeadlineExceeded},
		}
		if !isTimeout(multiWithDeadline) {
			t.Fatalf("isTimeout(multiWithDeadline) = false, want true")
		}

		// loggingMiddleware + retryMiddleware + Client.Do must not panic when transport returns typed-nil *url.Error.
		var loggedErrors []string
		recLogger := testFuncLogger(func(_ context.Context, _ string, msg string, kv ...any) {
			if msg == "openwa request failed" {
				for i := 0; i+1 < len(kv); i += 2 {
					if kv[i] == "error" {
						if s, ok := kv[i+1].(string); ok {
							loggedErrors = append(loggedErrors, s)
						}
					}
				}
			}
		})
		for _, tc := range []struct {
			name string
			err  error
		}{
			{"direct typed-nil *url.Error", typedNil},
			{"wrapped typed-nil *url.Error", wrappedTypedNil},
			{"url.Error wrapping typed-nil *url.Error", urlWrapTypedNil},
			{
				"nested url.Error wrapping typed-nil *url.Error",
				&url.Error{
					Op:  "Get",
					URL: "https://u1:SECRET1@example.com/a?token=1",
					Err: &url.Error{Op: "Post", URL: "https://u2:SECRET2@example.com/b?token=2", Err: typedNil},
				},
			},
			{
				"errors.Join with typed-nil *url.Error and dirty sibling",
				errors.Join(typedNil, errors.New("failed https://u:SECRET@example.com/c?token=3")),
			},
			{
				"single wrapper over dirty url.Error wrapping typed-nil",
				customWrapErr{
					msg: "outer",
					err: &url.Error{Op: "Get", URL: "https://u:SECRET@example.com/d?token=4", Err: typedNil},
				},
			},
			{
				"multi wrapper over dirty url.Error wrapping typed-nil",
				customMultiErr{
					msg:  "outer",
					errs: []error{&url.Error{Op: "Get", URL: "https://u:SECRET@example.com/e?token=5", Err: typedNil}},
				},
			},
			{
				"typed-nil func error",
				(funcError)(nil),
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				loggedErrors = nil
				attempts := 0
				rt := RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
					attempts++
					return nil, tc.err
				})
				policy := RetryPolicy{MaxRetries: 1, BaseDelay: time.Millisecond, MaxDelay: time.Millisecond}
				c, err := New("http://api.example.com", "k",
					WithTransport(rt),
					WithLogger(recLogger),
					WithRetry(policy),
				)
				if err != nil {
					t.Fatalf("New: %v", err)
				}
				callErr := c.Do(context.Background(), http.MethodGet, "/api/health/live", nil, nil, nil)
				if callErr == nil {
					t.Fatalf("expected non-nil error")
				}
				if attempts != 2 {
					t.Errorf("attempts = %d, want 2", attempts)
				}
				if len(loggedErrors) == 0 {
					t.Errorf("expected error log entry")
				}
				for _, entry := range loggedErrors {
					for _, secret := range []string{"SECRET", "SECRET1", "SECRET2", "token=", "PANIC="} {
						if strings.Contains(entry, secret) {
							t.Errorf("logged error leaked %q: %q", secret, entry)
						}
					}
				}
			})
		}

		// Deep nested *url.Error reaching maxSanitizeDepth over typed-nil must not panic in wrapRedactedError.
		deep := error(&url.Error{Op: "Get", URL: "https://u:SECRET@example.com/leaf?k=1", Err: typedNil})
		for i := 0; i < maxSanitizeDepth+2; i++ {
			deep = &url.Error{Op: "Get", URL: "https://example.com/hop", Err: deep}
		}
		sanitizedDeep := sanitizeURLError(deep)
		if sanitizedDeep == nil {
			t.Fatal("expected non-nil sanitized deep error")
		}
		if strings.Contains(safeErrorText(sanitizedDeep), "SECRET") {
			t.Errorf("deep nested error leaked secret: %q", safeErrorText(sanitizedDeep))
		}

		// Non-pointer cyclic slice error must terminate without stack overflow.
		sliceCycle := sliceCycleError{nil}
		sliceCycle[0] = sliceCycle
		if isTimeout(sliceCycle) {
			t.Errorf("isTimeout(sliceCycle) = true, want false")
		}
		if errorMatchesTarget(sliceCycle, context.Canceled) {
			t.Errorf("errorMatchesTarget(sliceCycle, Canceled) = true, want false")
		}
		if got := sanitizeURLError(sliceCycle); got == nil {
			t.Errorf("sanitizeURLError(sliceCycle) = nil, want non-nil")
		}

		// Panicking Is/As/Timeout/Temporary/Unwrap methods must not crash helpers or redaction.
		panicker := &panickingNetError{}
		if isTimeout(panicker) {
			t.Errorf("isTimeout(panicker) = true, want false")
		}
		if errorMatchesTarget(panicker, context.Canceled) {
			t.Errorf("errorMatchesTarget(panicker, Canceled) = true, want false")
		}
		if got := sanitizeURLError(panicker); got == nil {
			t.Errorf("sanitizeURLError(panicker) = nil, want non-nil")
		}
	})
}

type testFuncLogger func(ctx context.Context, level, msg string, kv ...any)

func (f testFuncLogger) Log(ctx context.Context, level, msg string, kv ...any) {
	f(ctx, level, msg, kv...)
}

type customMultiErr struct {
	msg  string
	errs []error
}

func (e customMultiErr) Error() string   { return e.msg }
func (e customMultiErr) Unwrap() []error { return e.errs }

type customWrapErr struct {
	msg string
	err error
}

func (e customWrapErr) Error() string { return e.msg }
func (e customWrapErr) Unwrap() error { return e.err }

type testNetError struct {
	msg       string
	timeout   bool
	temporary bool
}

func (e testNetError) Error() string   { return e.msg }
func (e testNetError) Timeout() bool   { return e.timeout }
func (e testNetError) Temporary() bool { return e.temporary }

type cyclicError struct {
	msg  string
	next error
}

func (e *cyclicError) Error() string { return e.msg }
func (e *cyclicError) Unwrap() error { return e.next }

type errReader struct {
	err error
}

func (r errReader) Read([]byte) (int, error) { return 0, r.err }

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

type funcError func() string

func (f funcError) Error() string { return f() }

type sliceCycleError []error

func (s sliceCycleError) Error() string   { return "slice cycle" }
func (s sliceCycleError) Unwrap() []error { return s }

type panickingNetError struct{}

func (*panickingNetError) Error() string   { panic("boom error") }
func (*panickingNetError) Timeout() bool   { panic("boom timeout") }
func (*panickingNetError) Temporary() bool { panic("boom temporary") }
func (*panickingNetError) Is(error) bool   { panic("boom is") }
func (*panickingNetError) As(any) bool     { panic("boom as") }
func (*panickingNetError) Unwrap() error   { panic("boom unwrap") }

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
