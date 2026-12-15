package openwa

import (
	"net"
	"net/http"
	"net/url"
	"reflect"
	"strconv"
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

// stripAuthorityUserinfo strips userinfo after every "://" in a query/fragment-stripped URL in O(n) time.
func stripAuthorityUserinfo(cleaned string) string {
	sep := indexSchemeSep(cleaned, 0)
	if sep < 0 {
		return cleaned
	}
	var b strings.Builder
	emitted := 0
	for sep >= 0 {
		authStart := sep + 3
		p := authStart
		lastAt := -1
		for p < len(cleaned) {
			if cleaned[p] == ':' && p+2 < len(cleaned) && cleaned[p+1] == '/' && cleaned[p+2] == '/' {
				p += 3
				continue
			}
			if cleaned[p] == '@' {
				lastAt = p
			} else if cleaned[p] == '/' {
				break
			}
			p++
		}
		if lastAt >= authStart {
			b.WriteString(cleaned[emitted:authStart])
			emitted = lastAt + 1
		}
		sep = indexSchemeSep(cleaned, p)
	}
	if emitted == 0 {
		return cleaned
	}
	b.WriteString(cleaned[emitted:])
	return b.String()
}

// redactRawURL strips credentials, query parameters, and fragments from a raw URL string.
func redactRawURL(raw string) string {
	if raw == "" {
		return ""
	}
	cleaned := sanitizePath(raw)
	schemeIdx := strings.Index(cleaned, "://")
	if schemeIdx == 0 || (schemeIdx > 0 && indexSchemeSep(cleaned, schemeIdx+3) >= 0) {
		return stripAuthorityUserinfo(cleaned)
	}
	if u, err := url.Parse(raw); err == nil &&
		schemeIdx > 0 &&
		len(u.Scheme) == schemeIdx &&
		u.Opaque == "" &&
		u.Host != "" &&
		!strings.Contains(u.Host, "://") &&
		!strings.Contains(u.Path, "://") {
		return redactURL(u)
	}
	return stripAuthorityUserinfo(cleaned)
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

func isAdjacentURLBoundary(b byte) bool {
	return b == '/' || b == ',' || b == ';' || b == '[' || b == ']' || b == '{' || b == '}'
}

func hasURLDelimiter(s string) bool {
	for i := 0; i < len(s); i++ {
		if isURLDelimiter(s[i]) {
			return true
		}
	}
	return false
}

func isRawURLSubpathStop(b byte, stopOnSingleQuote bool) bool {
	return b <= ' ' || b == '"' || b == ',' || b == ';' || b == '<' || b == '>' || (stopOnSingleQuote && b == '\'')
}

func replaceRawURL(msg, rawURL, cleanRaw string) string {
	if rawURL == "" {
		return msg
	}
	rel := strings.Index(msg, rawURL)
	if rel < 0 {
		return msg
	}
	rawHasQF := strings.IndexAny(rawURL, "?#") >= 0
	rawHasDelim := hasURLDelimiter(rawURL)
	var b strings.Builder
	pos := 0
	idx := rel
	for idx >= 0 {
		end := idx + len(rawURL)
		if rawHasQF {
			for end < len(msg) && !isURLDelimiter(msg[end]) {
				end++
			}
			b.WriteString(msg[pos:idx])
			b.WriteString(cleanRaw)
			pos = end
		} else if end < len(msg) && (msg[end] == '?' || msg[end] == '#') {
			for end < len(msg) && !isURLDelimiter(msg[end]) {
				end++
			}
			b.WriteString(msg[pos:idx])
			b.WriteString(cleanRaw)
			pos = end
		} else if rawHasDelim {
			stopOnSingleQuote := idx > 0 && msg[idx-1] == '\''
			p := end
			qf := -1
			for p < len(msg) {
				c := msg[p]
				if c == '?' || c == '#' {
					qf = p
					break
				}
				if isRawURLSubpathStop(c, stopOnSingleQuote) ||
					(c == ':' && p+2 < len(msg) && msg[p+1] == '/' && msg[p+2] == '/') {
					break
				}
				p++
			}
			if qf >= 0 {
				qEnd := qf
				for qEnd < len(msg) && !isURLDelimiter(msg[qEnd]) {
					qEnd++
				}
				b.WriteString(msg[pos:idx])
				b.WriteString(cleanRaw)
				b.WriteString(msg[end:qf])
				pos = qEnd
			} else {
				b.WriteString(msg[pos:idx])
				b.WriteString(cleanRaw)
				pos = end
			}
		} else {
			b.WriteString(msg[pos:idx])
			b.WriteString(cleanRaw)
			pos = end
		}
		if pos >= len(msg) {
			break
		}
		nextRel := strings.Index(msg[pos:], rawURL)
		if nextRel < 0 {
			break
		}
		idx = pos + nextRel
	}
	b.WriteString(msg[pos:])
	return b.String()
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
		if cleanRaw != rawURL || hasURLDelimiter(rawURL) {
			out = replaceRawURL(out, rawURL, cleanRaw)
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
		curNextSep := indexSchemeSep(out, sep+3)
		if schemeStart < sep {
			urlEnd := sep + 3
			hasQueryOrFragment := false
			hasSlash := false
			hasAt := false
			inBrackets := false
			colonIdx := -1
			firstNonDigitAfterColon := -1
			for urlEnd < len(out) && !isURLDelimiter(out[urlEnd]) {
				ch := out[urlEnd]
				if ch == '?' || ch == '#' {
					hasQueryOrFragment = true
				}
				if !hasQueryOrFragment && curNextSep >= 0 && urlEnd == curNextSep {
					nextSchemeStart := curNextSep
					for nextSchemeStart > sep+3 && isSchemeByte(out[nextSchemeStart-1]) {
						nextSchemeStart--
					}
					for nextSchemeStart < curNextSep && !isASCIIAlpha(out[nextSchemeStart]) {
						nextSchemeStart++
					}
					canSplit := false
					splitEnd := nextSchemeStart
					if nextSchemeStart < curNextSep {
						if nextSchemeStart == sep+3 {
							canSplit = true
						} else {
							boundaryIdx := nextSchemeStart - 1
							boundaryByte := out[boundaryIdx]
							if isAdjacentURLBoundary(boundaryByte) {
								if hasSlash || boundaryByte == '/' || hasAt || colonIdx < 0 {
									canSplit = true
								} else if boundaryIdx > colonIdx+1 && (firstNonDigitAfterColon < 0 || firstNonDigitAfterColon >= boundaryIdx) {
									canSplit = true
								}
								if canSplit && boundaryByte != '/' && boundaryIdx > sep+3 {
									splitEnd = boundaryIdx
								}
							}
						}
					}
					if canSplit {
						urlEnd = splitEnd
						break
					}
					if !hasSlash && !hasAt && colonIdx >= 0 && firstNonDigitAfterColon < 0 {
						firstNonDigitAfterColon = urlEnd
					}
					curNextSep = indexSchemeSep(out, curNextSep+3)
					urlEnd += 3
					continue
				}
				if !hasSlash {
					if ch == '/' {
						hasSlash = true
					} else if ch == '@' {
						hasAt = true
					} else if ch == '[' && !hasAt && colonIdx < 0 {
						inBrackets = true
					} else if ch == ']' && inBrackets {
						inBrackets = false
					} else if ch == ':' && !hasAt && !inBrackets && colonIdx < 0 {
						colonIdx = urlEnd
					} else if colonIdx >= 0 && !hasAt && firstNonDigitAfterColon < 0 && (ch < '0' || ch > '9') {
						firstNonDigitAfterColon = urlEnd
					}
				}
				urlEnd++
			}
			if urlEnd > sep+3 {
				b.WriteString(out[emitted:schemeStart])
				b.WriteString(redactRawURL(out[schemeStart:urlEnd]))
				emitted = urlEnd
				if curNextSep >= 0 && curNextSep >= urlEnd {
					sep = curNextSep
				} else {
					sep = indexSchemeSep(out, urlEnd)
				}
				continue
			}
		}
		sep = curNextSep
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

type redactedNetError struct {
	redactedError
	timeout   bool
	temporary bool
}

func (e *redactedNetError) Timeout() bool   { return e.timeout }
func (e *redactedNetError) Temporary() bool { return e.temporary }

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

type redactedMultiNetError struct {
	redactedMultiError
	timeout   bool
	temporary bool
}

func (e *redactedMultiNetError) Timeout() bool   { return e.timeout }
func (e *redactedMultiNetError) Temporary() bool { return e.temporary }

func hasDirectTimeout(err error) bool {
	t, ok := err.(interface{ Timeout() bool })
	return ok && t.Timeout()
}

func wrapRedactedError(orig error, msg string, inner error) error {
	wrapped := redactedError{msg: msg, err: inner}
	if ne, ok := orig.(net.Error); ok {
		return &redactedNetError{
			redactedError: wrapped,
			timeout:       ne.Timeout(),
			temporary:     ne.Temporary(),
		}
	}
	if hasDirectTimeout(orig) {
		return &redactedTimeoutError{redactedError: wrapped}
	}
	return &wrapped
}

func wrapRedactedMultiError(orig error, msg string, errs []error) error {
	wrapped := redactedMultiError{msg: msg, errs: errs}
	if ne, ok := orig.(net.Error); ok {
		return &redactedMultiNetError{
			redactedMultiError: wrapped,
			timeout:            ne.Timeout(),
			temporary:          ne.Temporary(),
		}
	}
	if hasDirectTimeout(orig) {
		return &redactedMultiTimeoutError{redactedMultiError: wrapped}
	}
	return &wrapped
}

func isInnerTextRightBoundaryAt(msg string, end int) bool {
	if end >= len(msg) {
		return true
	}
	b := msg[end]
	if isURLDelimiter(b) || b == ':' || b == ',' || b == ';' || b == ']' || b == '}' {
		return true
	}
	if b == '.' || b == '!' || b == '?' {
		return end+1 == len(msg) || isURLDelimiter(msg[end+1])
	}
	return false
}

func replaceInnerErrorText(msg, oldText, newText string) string {
	if oldText == "" || oldText == newText {
		return msg
	}
	rel := strings.Index(msg, oldText)
	if rel < 0 {
		return msg
	}
	var b strings.Builder
	pos := 0
	idx := rel
	changed := false
	for idx >= 0 {
		end := idx + len(oldText)
		if isInnerTextRightBoundaryAt(msg, end) {
			b.WriteString(msg[pos:idx])
			b.WriteString(newText)
			changed = true
		} else {
			b.WriteString(msg[pos:end])
		}
		pos = end
		if pos >= len(msg) {
			break
		}
		nextRel := strings.Index(msg[pos:], oldText)
		if nextRel < 0 {
			break
		}
		idx = pos + nextRel
	}
	if !changed {
		return msg
	}
	b.WriteString(msg[pos:])
	return b.String()
}

type urlReplacement struct {
	old     string
	new     string
	literal bool
}

func applyURLReplacements(msg string, reps []urlReplacement) string {
	for _, rep := range reps {
		if rep.old == "" {
			continue
		}
		if rep.literal {
			if rep.old != rep.new {
				msg = strings.ReplaceAll(msg, rep.old, rep.new)
			}
		} else if rep.old != rep.new || hasURLDelimiter(rep.old) {
			msg = replaceRawURL(msg, rep.old, rep.new)
		}
	}
	return msg
}

const (
	maxSanitizeDepth  = 16
	maxSanitizeVisits = 256
)

type errorVisitKey struct {
	typ reflect.Type
	ptr uintptr
}

// sanitizeURLError replaces any embedded *url.Error URL (including nested ones)
// and embedded URLs in error messages with their redacted form while preserving
// error unwrapping (errors.Is / errors.As), net.Error, and timeout checks.
func sanitizeURLError(err error) error {
	return sanitizeURLErrorWithRawURL(err, "")
}

func sanitizeURLErrorWithRawURL(err error, rawURL string) error {
	sanitized, _ := sanitizeURLErrorChanged(err, rawURL)
	return sanitized
}

func sanitizeURLErrorChanged(err error, rawURL string) (error, bool) {
	visits := 0
	sanitized, changed, _ := sanitizeURLErrorTree(err, rawURL, 0, &visits, make(map[errorVisitKey]struct{}))
	return sanitized, changed
}

func sanitizeURLErrorTree(
	err error,
	rawURL string,
	depth int,
	visits *int,
	inProgress map[errorVisitKey]struct{},
) (error, bool, []urlReplacement) {
	if err == nil {
		return nil, false, nil
	}
	if ue, ok := err.(*url.Error); ok && ue == nil {
		return err, false, nil
	}
	rv := reflect.ValueOf(err)
	if rv.IsValid() && rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return err, false, nil
		}
		key := errorVisitKey{typ: rv.Type(), ptr: rv.Pointer()}
		if _, seen := inProgress[key]; seen {
			return nil, true, nil
		}
		inProgress[key] = struct{}{}
		defer delete(inProgress, key)
	}
	*visits++
	if depth >= maxSanitizeDepth || *visits > maxSanitizeVisits {
		cleanMsg := redactMessageUrls(err.Error(), rawURL)
		return wrapRedactedError(err, cleanMsg, nil), true, nil
	}
	if ue, ok := err.(*url.Error); ok {
		innerRaw := rawURL
		if ue.URL != "" {
			innerRaw = ue.URL
		}
		cleanOp := redactMessageUrls(ue.Op, innerRaw)
		cleanURL := redactRawURL(ue.URL)
		cleanInner, innerChanged, reps := sanitizeURLErrorTree(ue.Err, innerRaw, depth+1, visits, inProgress)
		if cleanURL != ue.URL {
			quotedRaw := strconv.Quote(ue.URL)
			quotedClean := strconv.Quote(cleanURL)
			if quotedRaw != quotedClean {
				reps = append(reps, urlReplacement{old: quotedRaw, new: quotedClean, literal: true})
			}
			reps = append(reps, urlReplacement{old: ue.URL, new: cleanURL})
		} else if hasURLDelimiter(ue.URL) {
			reps = append(reps, urlReplacement{old: ue.URL, new: cleanURL})
		}
		if cleanOp != ue.Op {
			reps = append(reps, urlReplacement{old: ue.Op, new: cleanOp, literal: true})
		}
		if cleanOp == ue.Op && cleanURL == ue.URL && !innerChanged {
			return err, false, reps
		}
		return &url.Error{
			Op:  cleanOp,
			URL: cleanURL,
			Err: cleanInner,
		}, true, reps
	}
	if multi, ok := err.(interface{ Unwrap() []error }); ok {
		origErrs := multi.Unwrap()
		cleanByIdx := make([]error, len(origErrs))
		newErrs := make([]error, 0, len(origErrs))
		changed := false
		var reps []urlReplacement
		for i, child := range origErrs {
			cleanChild, childChanged, childReps := sanitizeURLErrorTree(child, rawURL, depth+1, visits, inProgress)
			cleanByIdx[i] = cleanChild
			if childChanged {
				changed = true
			}
			if len(childReps) > 0 {
				reps = append(reps, childReps...)
			}
			if cleanChild != nil || child == nil {
				newErrs = append(newErrs, cleanChild)
			}
		}
		origMsg := err.Error()
		msg := origMsg
		for i, origChild := range origErrs {
			if origChild != nil && cleanByIdx[i] != nil {
				if oldText := origChild.Error(); oldText != "" {
					newText := cleanByIdx[i].Error()
					if oldText != newText {
						msg = replaceInnerErrorText(msg, oldText, newText)
					}
				}
			}
		}
		msg = applyURLReplacements(msg, reps)
		msg = redactMessageUrls(msg, rawURL)
		if !changed && msg == origMsg {
			return err, false, reps
		}
		return wrapRedactedMultiError(err, msg, newErrs), true, reps
	}
	if single, ok := err.(interface{ Unwrap() error }); ok {
		origInner := single.Unwrap()
		cleanInner, innerChanged, reps := sanitizeURLErrorTree(origInner, rawURL, depth+1, visits, inProgress)
		origMsg := err.Error()
		msg := origMsg
		if origInner != nil && cleanInner != nil {
			if oldText := origInner.Error(); oldText != "" {
				newText := cleanInner.Error()
				if oldText != newText {
					msg = replaceInnerErrorText(msg, oldText, newText)
				}
			}
		}
		msg = applyURLReplacements(msg, reps)
		msg = redactMessageUrls(msg, rawURL)
		if !innerChanged && msg == origMsg {
			return err, false, reps
		}
		return wrapRedactedError(err, msg, cleanInner), true, reps
	}
	origMsg := err.Error()
	cleanMsg := redactMessageUrls(origMsg, rawURL)
	if cleanMsg == origMsg {
		return err, false, nil
	}
	return wrapRedactedError(err, cleanMsg, nil), true, nil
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
				rawURL := ""
				if req.URL != nil {
					rawURL = req.URL.String()
				}
				log.Log(req.Context(), LevelError, "openwa request failed",
					"method", req.Method, "url", redactURL(req.URL),
					"duration_ms", dur.Milliseconds(), "error", sanitizeURLErrorWithRawURL(err, rawURL).Error())
				return resp, err
			}
			log.Log(req.Context(), LevelDebug, "openwa request",
				"method", req.Method, "url", redactURL(req.URL),
				"status", resp.StatusCode, "duration_ms", dur.Milliseconds())
			return resp, nil
		})
	}
}
