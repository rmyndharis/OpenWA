package openwa

import (
	"context"
	"encoding/json"
	"errors"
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
