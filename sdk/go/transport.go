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
	if cleaned.Opaque != "" {
		return redactRawURL(cleaned.String())
	}
	return cleaned.String()
}

// stripAuthorityUserinfo strips userinfo from a leading protocol-relative "//"
// and after every "://" in a query/fragment-stripped URL in O(n) time.
func stripAuthorityUserinfo(cleaned string) string {
	hasLeadingProtoRel := strings.HasPrefix(cleaned, "//")
	sep := -1
	if !hasLeadingProtoRel {
		sep = indexSchemeSep(cleaned, 0)
		if sep < 0 {
			return cleaned
		}
	}
	var b strings.Builder
	emitted := 0
	rawStart := 2
	if !hasLeadingProtoRel {
		rawStart = sep + 3
	}
	for {
		authStart := rawStart
		for authStart < len(cleaned) && cleaned[authStart] == '/' {
			authStart++
		}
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
		nextSep := indexSchemeSep(cleaned, p)
		if nextSep < 0 {
			break
		}
		rawStart = nextSep + 3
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
	return stripAuthorityUserinfo(sanitizePath(raw))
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

func isHardURLDelimiter(b byte) bool {
	return b <= ' ' || b == '"' || b == '<' || b == '>'
}

func isURLDelimiter(b byte) bool {
	return isHardURLDelimiter(b) || b == '\'' || b == '(' || b == ')'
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

func isQueryTailStop(s string, i int) bool {
	c := s[i]
	if c != ':' && c != ',' && c != ';' && c != '`' {
		return false
	}
	return i+1 >= len(s) || isHardURLDelimiter(s[i+1])
}

func advanceRawURLQueryEnd(msg string, start int, openWrapper byte) int {
	end := start
	parenDepth := 0
	for end < len(msg) {
		ch := msg[end]
		if isURLDelimiter(ch) {
			if isHardURLDelimiter(ch) {
				break
			}
			if ch == '\'' && openWrapper == '\'' {
				break
			}
			if ch == ')' && openWrapper == '(' && parenDepth == 0 {
				break
			}
			if ch == '(' {
				parenDepth++
			} else if ch == ')' && parenDepth > 0 {
				parenDepth--
			}
			end++
			continue
		}
		if isQueryTailStop(msg, end) {
			break
		}
		end++
	}
	return end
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
		var openWrapper byte
		if idx > 0 && (msg[idx-1] == '(' || msg[idx-1] == '\'') {
			openWrapper = msg[idx-1]
		}
		end := idx + len(rawURL)
		nextIdx := -1
		hasNextIdx := false
		if rawHasQF {
			end = advanceRawURLQueryEnd(msg, end, openWrapper)
			b.WriteString(msg[pos:idx])
			b.WriteString(cleanRaw)
			pos = end
		} else if end < len(msg) && (msg[end] == '?' || msg[end] == '#') {
			end = advanceRawURLQueryEnd(msg, end, openWrapper)
			b.WriteString(msg[pos:idx])
			b.WriteString(cleanRaw)
			pos = end
		} else if rawHasDelim {
			stopOnSingleQuote := idx > 0 && msg[idx-1] == '\''
			scanLimit := len(msg)
			if end < len(msg) {
				if nextRel := strings.Index(msg[end:], rawURL); nextRel >= 0 {
					nextIdx = end + nextRel
					scanLimit = nextIdx
				}
				hasNextIdx = true
			}
			p := end
			qf := -1
			for p < scanLimit {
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
				qEnd := advanceRawURLQueryEnd(msg, qf, openWrapper)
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
		if hasNextIdx {
			if nextIdx < 0 {
				break
			}
			if nextIdx >= pos {
				idx = nextIdx
				continue
			}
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

const maxRedactionUnits = 65536

func capRedactionInput(s string) string {
	if len(s) <= maxRedactionUnits {
		return s
	}
	cut := 0
	for i := maxRedactionUnits - 1; i >= 0; i-- {
		if isHardURLDelimiter(s[i]) {
			cut = i + 1
			break
		}
	}
	return s[:cut] + " [truncated " + strconv.Itoa(len(s)-cut) + " bytes]"
}

// urlScan keeps the forward searches redactMessageUrls repeats for each
// URL-like token of one message, so a message costs O(len) whatever its shape.
type urlScan struct {
	s       string
	sepFrom int // where the cached "://" search started, -1 before the first one
	sepAt   int // its answer, -1 when no "://" lies ahead
	runFrom int // the authority run [runFrom, runEnd) the tables below describe
	runEnd  int
	atBelow []int32 // atBelow[i-runFrom]: last '@' in [runFrom, i), or -1
	parenTo []int32 // parenTo[i-runFrom]: where a '('-wrapped look-ahead from i stops
	steps   int
}

func newURLScan(s string) *urlScan {
	return &urlScan{
		s:       s,
		sepFrom: -1,
		sepAt:   -1,
		runFrom: -1,
		runEnd:  -1,
	}
}

func (sc *urlScan) schemeSep(from int) int {
	if from >= len(sc.s) {
		return -1
	}
	if sc.sepFrom >= 0 && from >= sc.sepFrom && (sc.sepAt < 0 || from <= sc.sepAt) {
		sc.steps++
		return sc.sepAt
	}
	rel := strings.Index(sc.s[from:], "://")
	sc.sepFrom = from
	if rel < 0 {
		sc.sepAt = -1
		sc.steps += len(sc.s) - from
		return -1
	}
	sc.sepAt = from + rel
	sc.steps += rel + 3
	return sc.sepAt
}

// authorityLastAt assumes parenDepth == 0 at entry: redactMessageUrls only calls
// it once per token at the first soft delimiter before any parenDepth update.
func (sc *urlScan) authorityLastAt(from int, openWrapper byte) int {
	if from < sc.runFrom || from >= sc.runEnd {
		s := sc.s
		n := len(s)
		runFrom := from
		k := from
		for k < n {
			if s[k] == ':' && k+2 < n && s[k+1] == '/' && s[k+2] == '/' {
				k += 3
				sc.steps++
				continue
			}
			c := s[k]
			if isHardURLDelimiter(c) || c == '/' || c == '?' || c == '#' {
				break
			}
			sc.steps++
			k++
		}
		runEnd := k
		runLen := runEnd - runFrom
		atBelow := make([]int32, runLen+1)
		parenTo := make([]int32, runLen+1)
		atBelow[0] = -1
		lastAt := int32(-1)
		for i := runFrom; i < runEnd; {
			sc.steps++
			if s[i] == ':' && i+2 < n && s[i+1] == '/' && s[i+2] == '/' {
				idx := i - runFrom
				atBelow[idx+1] = lastAt
				atBelow[idx+2] = lastAt
				atBelow[idx+3] = lastAt
				i += 3
				continue
			}
			if s[i] == '@' {
				lastAt = int32(i)
			}
			atBelow[i-runFrom+1] = lastAt
			i++
		}
		parenTo[runLen] = int32(runEnd)
		for idx := runLen - 1; idx >= 0; idx-- {
			sc.steps++
			c := s[runFrom+idx]
			if c == ')' {
				parenTo[idx] = int32(runFrom + idx)
			} else if c == '(' {
				m := int(parenTo[idx+1])
				if m >= runEnd {
					parenTo[idx] = int32(runEnd)
				} else {
					parenTo[idx] = parenTo[m+1-runFrom]
				}
			} else {
				parenTo[idx] = parenTo[idx+1]
			}
		}
		sc.runFrom = runFrom
		sc.runEnd = runEnd
		sc.atBelow = atBelow
		sc.parenTo = parenTo
	} else {
		sc.steps++
	}

	stop := sc.runEnd
	if openWrapper == '(' {
		stop = int(sc.parenTo[from-sc.runFrom])
	} else if openWrapper == '\'' {
		for k := from; k < sc.runEnd; k++ {
			sc.steps++
			if sc.s[k] == '\'' {
				stop = k
				break
			}
		}
	}
	lastAt := int(sc.atBelow[stop-sc.runFrom])
	if lastAt < from {
		return -1
	}
	return lastAt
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

func findNextURLSep(sc *urlScan, from, floor int) (sep int, sepLen int, isProtoRel bool) {
	s := sc.s
	if from >= len(s) {
		return -1, 0, false
	}
	schemeSep := sc.schemeSep(from)
	limit := len(s)
	if schemeSep >= 0 {
		limit = schemeSep
	}
	search := from
	for search < limit {
		sc.steps++
		rel := strings.Index(s[search:limit], "//")
		if rel < 0 {
			sc.steps += limit - search
			break
		}
		sc.steps += rel + 2
		j := search + rel
		validBoundary := j == 0 || (s[j-1] != ':' && s[j-1] != '/' &&
			(j == floor || isURLDelimiter(s[j-1]) || isAdjacentURLBoundary(s[j-1])))
		if validBoundary {
			k := j + 2
			for k < len(s) && s[k] == '/' {
				sc.steps++
				k++
			}
			if k < len(s) && !isHardURLDelimiter(s[k]) {
				return j, 2, true
			}
		}
		search = j + 2
	}
	if schemeSep >= 0 {
		return schemeSep, 3, false
	}
	return -1, 0, false
}

func redactMessageURLsMulti(msg string, rawURLs []string) string {
	if msg == "" {
		return msg
	}
	out := capRedactionInput(msg)
	for _, rawURL := range rawURLs {
		if rawURL == "" {
			continue
		}
		cleanRaw := redactRawURL(rawURL)
		if cleanRaw != rawURL || hasURLDelimiter(rawURL) {
			out = replaceRawURL(out, rawURL, cleanRaw)
		}
	}
	res, _ := redactMessageURLsCore(out, "")
	return res
}

// redactMessageUrls redacts embedded URLs (including non-HTTP proxy schemes) in O(n) time.
func redactMessageUrls(msg, rawURL string) string {
	out, _ := redactMessageURLsCounted(msg, rawURL)
	return out
}

func redactMessageURLsCounted(msg, rawURL string) (string, int) {
	if msg == "" {
		return msg, 0
	}
	out := capRedactionInput(msg)
	return redactMessageURLsCore(out, rawURL)
}

func redactMessageURLsCore(out, rawURL string) (string, int) {
	if rawURL != "" {
		cleanRaw := redactRawURL(rawURL)
		if cleanRaw != rawURL || hasURLDelimiter(rawURL) {
			out = replaceRawURL(out, rawURL, cleanRaw)
		}
	}
	sc := newURLScan(out)
	sep, sepLen, isProtoRel := findNextURLSep(sc, 0, 0)
	if sep < 0 {
		return out, sc.steps
	}
	var b strings.Builder
	emitted := 0
	floor := 0
	for sep >= 0 {
		sc.steps++
		schemeStart := sep
		rawSchemeStart := sep
		if !isProtoRel {
			for rawSchemeStart > floor && isSchemeByte(out[rawSchemeStart-1]) {
				sc.steps++
				rawSchemeStart--
			}
			schemeStart = rawSchemeStart
			for schemeStart < sep && !isASCIIAlpha(out[schemeStart]) {
				sc.steps++
				schemeStart++
			}
		}
		var openWrapper byte
		if rawSchemeStart > 0 && (out[rawSchemeStart-1] == '(' || out[rawSchemeStart-1] == '\'') {
			openWrapper = out[rawSchemeStart-1]
		}
		authStart := sep + sepLen
		for authStart < len(out) && out[authStart] == '/' {
			sc.steps++
			authStart++
		}
		curNextSep, curNextSepLen, curNextIsProtoRel := findNextURLSep(sc, authStart, authStart)
		urlEnd := authStart
		hasQueryOrFragment := false
		hasSlash := false
		hasAt := false
		inBrackets := false
		colonIdx := -1
		firstNonDigitAfterColon := -1
		parenDepth := 0
		authorityLastAt := -2
		for urlEnd < len(out) {
			sc.steps++
			ch := out[urlEnd]
			if isURLDelimiter(ch) {
				if isHardURLDelimiter(ch) {
					break
				}
				if ch == '\'' && openWrapper == '\'' {
					break
				}
				if ch == ')' && openWrapper == '(' && parenDepth == 0 {
					break
				}
				if !hasSlash && !hasQueryOrFragment {
					if authorityLastAt == -2 {
						authorityLastAt = sc.authorityLastAt(urlEnd, openWrapper)
					}
					if urlEnd >= authorityLastAt {
						break
					}
				}
				if ch == '(' {
					parenDepth++
				} else if ch == ')' && parenDepth > 0 {
					parenDepth--
				}
				urlEnd++
				continue
			}
			if hasQueryOrFragment && isQueryTailStop(out, urlEnd) {
				break
			}
			if ch == '?' || ch == '#' {
				hasQueryOrFragment = true
			}
			if !hasQueryOrFragment && curNextSep >= 0 && urlEnd == curNextSep {
				nextSchemeStart := curNextSep
				if !curNextIsProtoRel {
					for nextSchemeStart > authStart && isSchemeByte(out[nextSchemeStart-1]) {
						sc.steps++
						nextSchemeStart--
					}
					for nextSchemeStart < curNextSep && !isASCIIAlpha(out[nextSchemeStart]) {
						sc.steps++
						nextSchemeStart++
					}
				}
				canSplit := false
				splitEnd := nextSchemeStart
				if curNextIsProtoRel || nextSchemeStart < curNextSep {
					if nextSchemeStart == authStart {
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
							if canSplit && boundaryByte != '/' && boundaryIdx > authStart {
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
				urlEnd += curNextSepLen
				curNextSep, curNextSepLen, curNextIsProtoRel = findNextURLSep(sc, curNextSep+curNextSepLen, authStart)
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
		if urlEnd > authStart {
			rawSeg := out[schemeStart:urlEnd]
			cleanSeg := redactRawURL(rawSeg)
			if cleanSeg != rawSeg {
				b.WriteString(out[emitted:schemeStart])
				b.WriteString(cleanSeg)
				emitted = urlEnd
			}
			floor = urlEnd
			if curNextSep >= 0 && curNextSep >= urlEnd {
				sep, sepLen, isProtoRel = curNextSep, curNextSepLen, curNextIsProtoRel
			} else {
				sep, sepLen, isProtoRel = findNextURLSep(sc, urlEnd, floor)
			}
			continue
		}
		sep, sepLen, isProtoRel = curNextSep, curNextSepLen, curNextIsProtoRel
	}
	if emitted == 0 {
		return out, sc.steps
	}
	b.WriteString(out[emitted:])
	return b.String(), sc.steps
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

func safeCallBool(fn func() bool) (res bool) {
	defer func() {
		if recover() != nil {
			res = false
		}
	}()
	return fn()
}

func safeCallErrorChecked(err error) (text string, panicked bool) {
	defer func() {
		if recover() != nil {
			text = ""
			panicked = true
		}
	}()
	return err.Error(), false
}

func safeUnwrapSingle(err error) (inner error, ok bool) {
	x, matches := err.(interface{ Unwrap() error })
	if !matches {
		return nil, false
	}
	defer func() {
		if recover() != nil {
			inner = nil
			ok = false
		}
	}()
	return x.Unwrap(), true
}

func safeUnwrapMulti(err error) (children []error, ok bool) {
	x, matches := err.(interface{ Unwrap() []error })
	if !matches {
		return nil, false
	}
	defer func() {
		if recover() != nil {
			children = nil
			ok = false
		}
	}()
	return x.Unwrap(), true
}

func hasDirectTimeout(err error) bool {
	if isNilError(err) {
		return false
	}
	if ue, ok := err.(*url.Error); ok {
		return hasTimeoutError(ue.Err)
	}
	t, ok := err.(interface{ Timeout() bool })
	return ok && safeCallBool(t.Timeout)
}

func hasTemporaryError(err error) bool {
	visits := 0
	return hasTemporaryErrorWalk(err, &visits, make(map[errorVisitKey]struct{}))
}

func hasTemporaryErrorWalk(err error, visits *int, visited map[errorVisitKey]struct{}) bool {
	if isNilError(err) {
		return false
	}
	*visits++
	if *visits > maxSanitizeVisits {
		return false
	}
	if key, track := errorVisitKeyFor(err); track {
		if _, seen := visited[key]; seen {
			return false
		}
		visited[key] = struct{}{}
	}
	if ue, ok := err.(*url.Error); ok {
		return hasTemporaryErrorWalk(ue.Err, visits, visited)
	}
	if t, ok := err.(interface{ Temporary() bool }); ok {
		return safeCallBool(t.Temporary)
	}
	return false
}

func safeNetTimeout(orig error) bool {
	if isNilError(orig) {
		return false
	}
	if ue, ok := orig.(*url.Error); ok {
		return hasTimeoutError(ue.Err)
	}
	if ne, ok := orig.(net.Error); ok {
		return safeCallBool(ne.Timeout)
	}
	return false
}

func safeNetTemporary(orig error) bool {
	if isNilError(orig) {
		return false
	}
	if ue, ok := orig.(*url.Error); ok {
		return hasTemporaryError(ue.Err)
	}
	if ne, ok := orig.(net.Error); ok {
		return safeCallBool(ne.Temporary)
	}
	return false
}

func wrapRedactedError(orig error, msg string, inner error) error {
	wrapped := redactedError{msg: msg, err: inner}
	if !isNilError(orig) {
		if _, ok := orig.(net.Error); ok {
			return &redactedNetError{
				redactedError: wrapped,
				timeout:       safeNetTimeout(orig),
				temporary:     safeNetTemporary(orig),
			}
		}
	}
	if hasDirectTimeout(orig) {
		return &redactedTimeoutError{redactedError: wrapped}
	}
	return &wrapped
}

func wrapRedactedMultiError(orig error, msg string, errs []error) error {
	wrapped := redactedMultiError{msg: msg, errs: errs}
	if !isNilError(orig) {
		if _, ok := orig.(net.Error); ok {
			return &redactedMultiNetError{
				redactedMultiError: wrapped,
				timeout:            safeNetTimeout(orig),
				temporary:          safeNetTemporary(orig),
			}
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
	len int
}

func errorVisitKeyFor(err error) (errorVisitKey, bool) {
	rv := reflect.ValueOf(err)
	if !rv.IsValid() {
		return errorVisitKey{}, false
	}
	switch rv.Kind() {
	case reflect.Pointer:
		if rv.IsNil() {
			return errorVisitKey{}, false
		}
		return errorVisitKey{typ: rv.Type(), ptr: rv.Pointer()}, true
	case reflect.Slice:
		if rv.IsNil() || rv.Len() == 0 {
			return errorVisitKey{}, false
		}
		return errorVisitKey{typ: rv.Type(), ptr: rv.Pointer(), len: rv.Len()}, true
	case reflect.Map:
		if rv.IsNil() {
			return errorVisitKey{}, false
		}
		return errorVisitKey{typ: rv.Type(), ptr: rv.Pointer()}, true
	default:
		return errorVisitKey{}, false
	}
}

// sanitizeURLError replaces any embedded *url.Error URL (including nested ones)
// and embedded URLs in error messages with their redacted form, preserving
// errors.Is and errors.As for every error it does not replace (an error whose
// own text holds a URL credential or query is replaced by a redacted copy), as
// well as net.Error and timeout checks.
func sanitizeURLError(err error) error {
	return sanitizeURLErrorWithRawURL(err, "")
}

func sanitizeURLErrorWithRawURL(err error, rawURL string) error {
	sanitized, _ := sanitizeURLErrorChanged(err, rawURL)
	return sanitized
}

func isNilValue(v any) bool {
	if v == nil {
		return true
	}
	rv := reflect.ValueOf(v)
	if !rv.IsValid() {
		return true
	}
	switch rv.Kind() {
	case reflect.Pointer, reflect.Func:
		return rv.IsNil()
	default:
		return false
	}
}

func isNilError(err error) bool {
	return isNilValue(err)
}

func safeErrorText(err error) string {
	visits := 0
	return safeErrorTextWalk(err, 0, &visits, make(map[errorVisitKey]struct{}))
}

func safeErrorTextWalk(err error, depth int, visits *int, inProgress map[errorVisitKey]struct{}) string {
	if isNilError(err) {
		return "<nil>"
	}
	if key, track := errorVisitKeyFor(err); track {
		if _, seen := inProgress[key]; seen {
			return "<cycle>"
		}
		inProgress[key] = struct{}{}
		defer delete(inProgress, key)
	}
	*visits++
	if depth >= maxSanitizeDepth || *visits > maxSanitizeVisits {
		if text, panicked := safeCallErrorChecked(err); !panicked {
			return text
		}
		return "<nil>"
	}
	if ue, ok := err.(*url.Error); ok {
		return ue.Op + " " + strconv.Quote(ue.URL) + ": " + safeErrorTextWalk(ue.Err, depth+1, visits, inProgress)
	}
	if text, panicked := safeCallErrorChecked(err); !panicked {
		return text
	}
	if children, ok := safeUnwrapMulti(err); ok {
		parts := make([]string, 0, len(children))
		for _, child := range children {
			parts = append(parts, safeErrorTextWalk(child, depth+1, visits, inProgress))
		}
		return strings.Join(parts, "\n")
	}
	if inner, ok := safeUnwrapSingle(err); ok && inner != nil {
		return safeErrorTextWalk(inner, depth+1, visits, inProgress)
	}
	return "<nil>"
}

func errorMatchesTarget(err, target error) bool {
	visits := 0
	return errorMatchesTargetWalk(err, target, &visits, make(map[errorVisitKey]struct{}))
}

func errorMatchesTargetWalk(err, target error, visits *int, visited map[errorVisitKey]struct{}) bool {
	if target == nil {
		return err == nil
	}
	if isNilError(err) {
		return false
	}
	*visits++
	if *visits > maxSanitizeVisits {
		return false
	}
	if key, track := errorVisitKeyFor(err); track {
		if _, seen := visited[key]; seen {
			return false
		}
		visited[key] = struct{}{}
	}
	if reflect.TypeOf(err).Comparable() && err == target {
		return true
	}
	if x, ok := err.(interface{ Is(error) bool }); ok && safeCallBool(func() bool { return x.Is(target) }) {
		return true
	}
	if inner, ok := safeUnwrapSingle(err); ok {
		return errorMatchesTargetWalk(inner, target, visits, visited)
	}
	if children, ok := safeUnwrapMulti(err); ok {
		for _, child := range children {
			if errorMatchesTargetWalk(child, target, visits, visited) {
				return true
			}
		}
	}
	return false
}

func hasTimeoutError(err error) bool {
	visits := 0
	return hasTimeoutErrorWalk(err, &visits, make(map[errorVisitKey]struct{}))
}

func hasTimeoutErrorWalk(err error, visits *int, visited map[errorVisitKey]struct{}) bool {
	if isNilError(err) {
		return false
	}
	*visits++
	if *visits > maxSanitizeVisits {
		return false
	}
	if key, track := errorVisitKeyFor(err); track {
		if _, seen := visited[key]; seen {
			return false
		}
		visited[key] = struct{}{}
	}
	if ue, ok := err.(*url.Error); ok {
		return hasTimeoutErrorWalk(ue.Err, visits, visited)
	}
	if t, ok := err.(interface{ Timeout() bool }); ok && safeCallBool(t.Timeout) {
		return true
	}
	if x, ok := err.(interface{ As(any) bool }); ok {
		var timeouter interface{ Timeout() bool }
		if safeCallBool(func() bool { return x.As(&timeouter) }) && !isNilValue(timeouter) {
			if ue, ok := timeouter.(*url.Error); ok {
				if hasTimeoutErrorWalk(ue.Err, visits, visited) {
					return true
				}
			} else if safeCallBool(timeouter.Timeout) {
				return true
			}
		}
	}
	if inner, ok := safeUnwrapSingle(err); ok {
		return hasTimeoutErrorWalk(inner, visits, visited)
	}
	if children, ok := safeUnwrapMulti(err); ok {
		for _, child := range children {
			if hasTimeoutErrorWalk(child, visits, visited) {
				return true
			}
		}
	}
	return false
}

func appendRawURL(rawURLs []string, u string) []string {
	if u == "" {
		return rawURLs
	}
	for _, existing := range rawURLs {
		if existing == u {
			return rawURLs
		}
	}
	next := make([]string, len(rawURLs)+1)
	copy(next, rawURLs)
	next[len(rawURLs)] = u
	return next
}

func sanitizeURLErrorChanged(err error, rawURL string) (error, bool) {
	visits := 0
	var rawURLs []string
	if rawURL != "" {
		rawURLs = []string{rawURL}
	}
	sanitized, changed, _ := sanitizeURLErrorTree(err, rawURLs, 0, &visits, make(map[errorVisitKey]struct{}))
	return sanitized, changed
}

func sanitizeURLErrorTree(
	err error,
	rawURLs []string,
	depth int,
	visits *int,
	inProgress map[errorVisitKey]struct{},
) (error, bool, []urlReplacement) {
	if err == nil {
		return nil, false, nil
	}
	if isNilError(err) {
		return err, false, nil
	}
	if key, track := errorVisitKeyFor(err); track {
		if _, seen := inProgress[key]; seen {
			return nil, true, nil
		}
		inProgress[key] = struct{}{}
		defer delete(inProgress, key)
	}
	*visits++
	if depth >= maxSanitizeDepth || *visits > maxSanitizeVisits {
		cleanMsg := redactMessageURLsMulti(safeErrorText(err), rawURLs)
		return wrapRedactedError(err, cleanMsg, nil), true, nil
	}
	if ue, ok := err.(*url.Error); ok {
		innerRawURLs := appendRawURL(rawURLs, ue.URL)
		cleanOp := redactMessageURLsMulti(ue.Op, innerRawURLs)
		cleanURL := redactRawURL(ue.URL)
		cleanInner, innerChanged, reps := sanitizeURLErrorTree(ue.Err, innerRawURLs, depth+1, visits, inProgress)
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
	if origErrs, ok := safeUnwrapMulti(err); ok {
		cleanByIdx := make([]error, len(origErrs))
		changedByIdx := make([]bool, len(origErrs))
		newErrs := make([]error, 0, len(origErrs))
		changed := false
		var reps []urlReplacement
		for i, child := range origErrs {
			cleanChild, childChanged, childReps := sanitizeURLErrorTree(child, rawURLs, depth+1, visits, inProgress)
			cleanByIdx[i] = cleanChild
			changedByIdx[i] = childChanged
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
		origMsg := safeErrorText(err)
		msg := origMsg
		for i, origChild := range origErrs {
			if changedByIdx[i] && !isNilError(origChild) && !isNilError(cleanByIdx[i]) {
				if oldText := safeErrorText(origChild); oldText != "" {
					newText := safeErrorText(cleanByIdx[i])
					if oldText != newText {
						msg = replaceInnerErrorText(msg, oldText, newText)
					}
				}
			}
		}
		msg = applyURLReplacements(msg, reps)
		msg = redactMessageURLsMulti(msg, rawURLs)
		if !changed && msg == origMsg {
			return err, false, reps
		}
		return wrapRedactedMultiError(err, msg, newErrs), true, reps
	}
	if origInner, ok := safeUnwrapSingle(err); ok {
		cleanInner, innerChanged, reps := sanitizeURLErrorTree(origInner, rawURLs, depth+1, visits, inProgress)
		origMsg := safeErrorText(err)
		msg := origMsg
		if innerChanged && !isNilError(origInner) && !isNilError(cleanInner) {
			if oldText := safeErrorText(origInner); oldText != "" {
				newText := safeErrorText(cleanInner)
				if oldText != newText {
					msg = replaceInnerErrorText(msg, oldText, newText)
				}
			}
		}
		msg = applyURLReplacements(msg, reps)
		msg = redactMessageURLsMulti(msg, rawURLs)
		if !innerChanged && msg == origMsg {
			return err, false, reps
		}
		return wrapRedactedError(err, msg, cleanInner), true, reps
	}
	origMsg := safeErrorText(err)
	cleanMsg := redactMessageURLsMulti(origMsg, rawURLs)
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
				sanitized := sanitizeURLErrorWithRawURL(err, rawURL)
				log.Log(req.Context(), LevelError, "openwa request failed",
					"method", req.Method, "url", redactURL(req.URL),
					"duration_ms", dur.Milliseconds(), "error", safeErrorText(sanitized))
				return resp, err
			}
			log.Log(req.Context(), LevelDebug, "openwa request",
				"method", req.Method, "url", redactURL(req.URL),
				"status", resp.StatusCode, "duration_ms", dur.Milliseconds())
			return resp, nil
		})
	}
}
