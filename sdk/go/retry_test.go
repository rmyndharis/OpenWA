package openwa

import (
	"context"
	"io"
	"math"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestRetryPolicyBackoffOverflowAndClamp(t *testing.T) {
	t.Run("large attempt with zero MaxDelay does not overflow negative", func(t *testing.T) {
		p := RetryPolicy{BaseDelay: 200 * time.Millisecond, MaxDelay: 0}
		for _, attempt := range []int{0, 10, 62, 63, 64, 1000} {
			d := p.backoff(attempt)
			if d <= 0 {
				t.Fatalf("attempt %d produced non-positive delay %v", attempt, d)
			}
		}
	})

	t.Run("huge BaseDelay and attempt clamp to MaxDelay without overflow", func(t *testing.T) {
		p := RetryPolicy{
			BaseDelay: time.Duration(math.MaxInt64 / 3),
			MaxDelay:  5 * time.Second,
		}
		for _, attempt := range []int{0, 1, 5, 100} {
			d := p.backoff(attempt)
			if d < 2500*time.Millisecond || d > 5*time.Second {
				t.Fatalf("attempt %d out of clamped jitter bounds [2.5s, 5s]: %v", attempt, d)
			}
		}
	})

	t.Run("jitter stays bounded in [d/2, d] and spreads delays", func(t *testing.T) {
		p := RetryPolicy{BaseDelay: 100 * time.Millisecond, MaxDelay: 5 * time.Second}
		seen := map[time.Duration]bool{}
		for i := 0; i < 32; i++ {
			d := p.backoff(2) // nominal d = 400ms -> [200ms, 400ms]
			if d < 200*time.Millisecond || d > 400*time.Millisecond {
				t.Fatalf("delay out of expected [200ms, 400ms] range: %v", d)
			}
			seen[d] = true
		}
		if len(seen) < 2 {
			t.Fatalf("expected randomized jitter across samples, got %v", seen)
		}
	})

	t.Run("deterministic bounds helper covers edges", func(t *testing.T) {
		p := RetryPolicy{BaseDelay: 100 * time.Millisecond, MaxDelay: 400 * time.Millisecond}
		if got := p.backoffWithJitter(2, func(time.Duration) time.Duration { return 0 }); got != 200*time.Millisecond {
			t.Fatalf("min jitter = %v, want 200ms", got)
		}
		if got := p.backoffWithJitter(2, func(span time.Duration) time.Duration { return span - 1 }); got != 400*time.Millisecond-1 {
			t.Fatalf("max jitter = %v, want 399.999999ms", got)
		}
	})
}

func TestDefaultRetryPolicy503BackoffUsesElevatedBaseAndJitter(t *testing.T) {
	p := DefaultRetryPolicy()
	if p.BaseDelay < time.Second {
		t.Fatalf("DefaultRetryPolicy().BaseDelay = %v, want >= 1s", p.BaseDelay)
	}
	if p.MaxDelay < 10*time.Second {
		t.Fatalf("DefaultRetryPolicy().MaxDelay = %v, want >= 10s", p.MaxDelay)
	}

	// Verify 503 retries through retryMiddlewareWithSleep without real wall-clock waiting.
	var delays []time.Duration
	sleepFn := func(ctx context.Context, d time.Duration) error {
		delays = append(delays, d)
		return ctx.Err()
	}
	attempts := 0
	base := RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
		attempts++
		status := http.StatusServiceUnavailable
		body := `{"statusCode":503,"message":"WhatsApp throttled (code 429)"}`
		if attempts == 4 {
			status = http.StatusOK
			body = `{"messageId":"m1"}`
		}
		return &http.Response{
			StatusCode: status,
			Header:     http.Header{"Content-Type": {"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
			Request:    req,
		}, nil
	})
	rt := retryMiddlewareWithSleep(p, nopLogger{}, sleepFn)(base)
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, "https://api.example.com/api/sessions/s1/messages/send-text", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Idempotency-Key", "k-503")
	req.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(strings.NewReader(`{}`)), nil }

	resp, err := rt.RoundTrip(req)
	if err != nil {
		t.Fatalf("RoundTrip: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || attempts != 4 {
		t.Fatalf("status=%d attempts=%d, want 200 after 4 attempts", resp.StatusCode, attempts)
	}
	if len(delays) != 3 {
		t.Fatalf("recorded %d delays, want 3: %v", len(delays), delays)
	}
	bounds := [][2]time.Duration{
		{500 * time.Millisecond, time.Second},
		{time.Second, 2 * time.Second},
		{2 * time.Second, 4 * time.Second},
	}
	for i, b := range bounds {
		if delays[i] < b[0] || delays[i] > b[1] {
			t.Errorf("delay[%d] = %v, want in [%v, %v]", i, delays[i], b[0], b[1])
		}
	}
}

func TestRetryAfterHeaderTrimsWhitespace(t *testing.T) {
	if d, ok := retryAfterHeader(http.Header{"Retry-After": {"  7  "}}); !ok || d != 7*time.Second {
		t.Fatalf("trimmed seconds = (%v, %v), want (7s, true)", d, ok)
	}
	if d, ok := retryAfterHeader(http.Header{"Retry-After": {"\t 0 \t"}}); !ok || d != 0 {
		t.Fatalf("trimmed zero = (%v, %v), want (0, true)", d, ok)
	}
	if _, ok := retryAfterHeader(http.Header{"Retry-After": {"   "}}); ok {
		t.Fatalf("whitespace-only Retry-After should not parse")
	}
	future := time.Now().UTC().Add(5 * time.Second).Format(http.TimeFormat)
	if d, ok := retryAfterHeader(http.Header{"Retry-After": {"  " + future + "  "}}); !ok || d <= 0 || d > 6*time.Second {
		t.Fatalf("trimmed HTTP-date = (%v, %v), want (0, 6s] and true", d, ok)
	}
}
