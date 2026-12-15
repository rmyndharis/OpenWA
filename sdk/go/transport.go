package openwa

import (
	"net/http"
	"net/url"
	"strings"
	"time"
)

// RoundTripperFunc adapts a function to an http.RoundTripper, so a middleware
// can be written as a closure instead of a named type.
type RoundTripperFunc func(*http.Request) (*http.Response, error)

// RoundTrip implements http.RoundTripper.
func (f RoundTripperFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

// Middleware wraps an http.RoundTripper to add behavior (retry, logging,
// metrics, tracing, custom auth). Middlewares compose into a pipeline: the
// first one passed to WithMiddleware is the outermost (runs first on the way
// out, last on the way back). Inject cross-cutting concerns like this instead
// of subclassing the client.
//
//	client, _ := openwa.New(baseURL, apiKey,
//	    openwa.WithMiddleware(tracingMiddleware, metricsMiddleware),
//	)
type Middleware func(next http.RoundTripper) http.RoundTripper

// buildTransport composes the request pipeline from the base transport outward:
//
//	base -> auth -> logging -> retry -> user middlewares (index 0 outermost)
//
// Auth sits innermost so every attempt — including retries — carries the API
// key. Retry wraps logging+auth so each attempt is logged and re-authenticated.
func buildTransport(cfg *config, base http.RoundTripper) http.RoundTripper {
	rt := base
	rt = authMiddleware(cfg)(rt)
	rt = loggingMiddleware(cfg.logger)(rt)
	if cfg.retry != nil {
		rt = retryMiddleware(*cfg.retry, cfg.logger)(rt)
	}
	for i := len(cfg.middlewares) - 1; i >= 0; i-- {
		rt = cfg.middlewares[i](rt)
	}
	return rt
}

// authMiddleware injects the API key and default headers on every outbound
// request. Caller-supplied default headers are applied first so the auth and
// content headers below always win and can never be clobbered.
func authMiddleware(cfg *config) Middleware {
	return func(next http.RoundTripper) http.RoundTripper {
		return RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
			// Clone so we never mutate the caller's request headers.
			r := req.Clone(req.Context())
			for k, vs := range cfg.headers {
				// Only apply defaults for a header the caller has not already
				// set. The check runs once per key so all default values are
				// added (not just the first, which the earlier per-value check
				// silently dropped).
				if r.Header.Get(k) != "" {
					continue
				}
				for _, v := range vs {
					r.Header.Add(k, v)
				}
			}
			r.Header.Set("X-API-Key", cfg.apiKey)
			if cfg.userAgent != "" && r.Header.Get("User-Agent") == "" {
				r.Header.Set("User-Agent", cfg.userAgent)
			}
			return next.RoundTrip(r)
		})
	}
}

// redactURL returns u without credentials, query parameters, or fragment so
// secrets carried in proxy userinfo or query strings never reach logs or errors.
func redactURL(u *url.URL) string {
	if u == nil {
		return ""
	}
	cleaned := *u
	cleaned.User = nil
	cleaned.RawQuery = ""
	cleaned.ForceQuery = false
	cleaned.Fragment = ""
	cleaned.RawFragment = ""
	return cleaned.String()
}

// redactRawURL strips credentials, query parameters, and fragments from a raw URL string.
func redactRawURL(raw string) string {
	if raw == "" {
		return ""
	}
	if u, err := url.Parse(raw); err == nil {
		return redactURL(u)
	}
	s := sanitizePath(raw)
	if i := strings.Index(s, "://"); i >= 0 {
		authStart := i + 3
		authEnd := len(s)
		if slash := strings.IndexByte(s[authStart:], '/'); slash >= 0 {
			authEnd = authStart + slash
		}
		if at := strings.LastIndexByte(s[authStart:authEnd], '@'); at >= 0 {
			s = s[:authStart] + s[authStart+at+1:]
		}
	}
	return s
}

// sanitizePath removes any query string or fragment from a request path before logging or formatting errors.
func sanitizePath(path string) string {
	if i := strings.IndexAny(path, "?#"); i >= 0 {
		return path[:i]
	}
	return path
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func isSchemeByte(b byte) bool {
	return isASCIIAlpha(b) || (b >= '0' && b <= '9') || b == '+' || b == '-' || b == '.'
}

func isURLDelimiter(b byte) bool {
	return b <= ' ' || b == '"' || b == '\'' || b == '(' || b == ')' || b == '<' || b == '>'
}

func indexSchemeSep(s string, from int) int {
	if from >= len(s) {
		return -1
	}
	rel := strings.Index(s[from:], "://")
	if rel < 0 {
		return -1
	}
	return from + rel
}

// redactMessageUrls redacts embedded URLs (including non-HTTP proxy schemes) in O(n) time.
func redactMessageUrls(msg, rawURL string) string {
	if msg == "" {
		return msg
	}
	out := msg
	if rawURL != "" {
		cleanRaw := redactRawURL(rawURL)
		if cleanRaw != rawURL {
			out = strings.ReplaceAll(out, rawURL, cleanRaw)
		}
	}
	sep := indexSchemeSep(out, 0)
	if sep < 0 {
		return out
	}
	var b strings.Builder
	emitted := 0
	for sep >= 0 {
		schemeStart := sep
		for schemeStart > emitted && isSchemeByte(out[schemeStart-1]) {
			schemeStart--
		}
		for schemeStart < sep && !isASCIIAlpha(out[schemeStart]) {
			schemeStart++
		}
		nextSep := indexSchemeSep(out, sep+3)
		if schemeStart < sep {
			urlEnd := sep + 3
			hasQueryOrFragment := false
			for urlEnd < len(out) && !isURLDelimiter(out[urlEnd]) {
				if out[urlEnd] == '?' || out[urlEnd] == '#' {
					hasQueryOrFragment = true
				}
				if !hasQueryOrFragment && nextSep >= 0 && urlEnd == nextSep {
					break
				}
				urlEnd++
			}
			if !hasQueryOrFragment && nextSep >= 0 && urlEnd == nextSep {
				nextSchemeStart := nextSep
				for nextSchemeStart > sep+3 && isSchemeByte(out[nextSchemeStart-1]) {
					nextSchemeStart--
				}
				for nextSchemeStart < nextSep && !isASCIIAlpha(out[nextSchemeStart]) {
					nextSchemeStart++
				}
				urlEnd = nextSchemeStart
			}
			if urlEnd > sep+3 {
				b.WriteString(out[emitted:schemeStart])
				b.WriteString(redactRawURL(out[schemeStart:urlEnd]))
				emitted = urlEnd
				if nextSep >= 0 && nextSep >= urlEnd {
					sep = nextSep
				} else {
					sep = indexSchemeSep(out, urlEnd)
				}
				continue
			}
		}
		sep = nextSep
	}
	if emitted == 0 {
		return out
	}
	b.WriteString(out[emitted:])
	return b.String()
}

type redactedError struct {
	msg string
	err error
}

func (e *redactedError) Error() string { return e.msg }
func (e *redactedError) Unwrap() error { return e.err }

type redactedTimeoutError struct {
	redactedError
}

func (*redactedTimeoutError) Timeout() bool { return true }

type redactedMultiError struct {
	msg  string
	errs []error
}

func (e *redactedMultiError) Error() string   { return e.msg }
func (e *redactedMultiError) Unwrap() []error { return e.errs }

type redactedMultiTimeoutError struct {
	redactedMultiError
}

func (*redactedMultiTimeoutError) Timeout() bool { return true }

func hasDirectTimeout(err error) bool {
	t, ok := err.(interface{ Timeout() bool })
	return ok && t.Timeout()
}

func applyURLReplacements(msg string, reps [][2]string) string {
	for _, rep := range reps {
		if rep[0] != "" && rep[0] != rep[1] {
			msg = strings.ReplaceAll(msg, rep[0], rep[1])
		}
	}
	return msg
}

// sanitizeURLError replaces any embedded *url.Error URL (including nested ones)
// and embedded URLs in error messages with their redacted form while preserving
// error unwrapping (errors.Is / errors.As) and timeout checks.
func sanitizeURLError(err error) error {
	sanitized, _ := sanitizeURLErrorChanged(err)
	return sanitized
}

func sanitizeURLErrorChanged(err error) (error, bool) {
	sanitized, changed, _ := sanitizeURLErrorTree(err, "")
	return sanitized, changed
}

func sanitizeURLErrorTree(err error, rawURL string) (error, bool, [][2]string) {
	if err == nil {
		return nil, false, nil
	}
	if ue, ok := err.(*url.Error); ok {
		if ue == nil {
			return err, false, nil
		}
		innerRaw := rawURL
		if ue.URL != "" {
			innerRaw = ue.URL
		}
		cleanURL := redactRawURL(ue.URL)
		cleanInner, innerChanged, reps := sanitizeURLErrorTree(ue.Err, innerRaw)
		if cleanURL == ue.URL && !innerChanged {
			return err, false, nil
		}
		if cleanURL != ue.URL {
			reps = append(reps, [2]string{ue.URL, cleanURL})
		}
		return &url.Error{
			Op:  ue.Op,
			URL: cleanURL,
			Err: cleanInner,
		}, true, reps
	}
	if multi, ok := err.(interface{ Unwrap() []error }); ok {
		origErrs := multi.Unwrap()
		newErrs := make([]error, len(origErrs))
		changed := false
		var reps [][2]string
		for i, child := range origErrs {
			cleanChild, childChanged, childReps := sanitizeURLErrorTree(child, rawURL)
			newErrs[i] = cleanChild
			if childChanged {
				changed = true
				reps = append(reps, childReps...)
			}
		}
		origMsg := err.Error()
		msg := origMsg
		for i, origChild := range origErrs {
			if origChild != nil && newErrs[i] != nil {
				if oldText := origChild.Error(); oldText != "" {
					newText := newErrs[i].Error()
					if oldText != newText {
						msg = strings.ReplaceAll(msg, oldText, newText)
					}
				}
			}
		}
		msg = applyURLReplacements(msg, reps)
		msg = redactMessageUrls(msg, rawURL)
		if !changed && msg == origMsg {
			return err, false, nil
		}
		wrapped := redactedMultiError{msg: msg, errs: newErrs}
		if hasDirectTimeout(err) {
			return &redactedMultiTimeoutError{redactedMultiError: wrapped}, true, reps
		}
		return &wrapped, true, reps
	}
	if single, ok := err.(interface{ Unwrap() error }); ok {
		origInner := single.Unwrap()
		cleanInner, innerChanged, reps := sanitizeURLErrorTree(origInner, rawURL)
		origMsg := err.Error()
		msg := origMsg
		if origInner != nil && cleanInner != nil {
			if oldText := origInner.Error(); oldText != "" {
				newText := cleanInner.Error()
				if oldText != newText {
					msg = strings.ReplaceAll(msg, oldText, newText)
				}
			}
		}
		msg = applyURLReplacements(msg, reps)
		msg = redactMessageUrls(msg, rawURL)
		if !innerChanged && msg == origMsg {
			return err, false, nil
		}
		wrapped := redactedError{msg: msg, err: cleanInner}
		if hasDirectTimeout(err) {
			return &redactedTimeoutError{redactedError: wrapped}, true, reps
		}
		return &wrapped, true, reps
	}
	origMsg := err.Error()
	cleanMsg := redactMessageUrls(origMsg, rawURL)
	if cleanMsg == origMsg {
		return err, false, nil
	}
	wrapped := redactedError{msg: cleanMsg}
	if hasDirectTimeout(err) {
		return &redactedTimeoutError{redactedError: wrapped}, true, nil
	}
	return &wrapped, true, nil
}

// loggingMiddleware logs one record per attempt at debug level, and errors at
// error level. It is a no-op in practice when the injected logger is nopLogger.
func loggingMiddleware(log Logger) Middleware {
	return func(next http.RoundTripper) http.RoundTripper {
		return RoundTripperFunc(func(req *http.Request) (*http.Response, error) {
			start := time.Now()
			resp, err := next.RoundTrip(req)
			dur := time.Since(start)
			if err != nil {
				log.Log(req.Context(), LevelError, "openwa request failed",
					"method", req.Method, "url", redactURL(req.URL),
					"duration_ms", dur.Milliseconds(), "error", sanitizeURLError(err).Error())
				return resp, err
			}
			log.Log(req.Context(), LevelDebug, "openwa request",
				"method", req.Method, "url", redactURL(req.URL),
				"status", resp.StatusCode, "duration_ms", dur.Milliseconds())
			return resp, nil
		})
	}
}
