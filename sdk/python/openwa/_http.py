"""HTTP transport wrapper for the OpenWA Python SDK.

The client never builds a bare :class:`httpx.Client` with a hard-coded
transport. Instead it accepts an optional ``transport`` (an ``httpx.BaseTransport``)
that overrides the default. This makes the SDK trivially testable — a test
passes ``httpx.MockTransport(handler)`` instead of monkey-patching — and lets
consumers intercept/observability-wrap outbound calls.
"""

from __future__ import annotations

import math
from typing import Any, Mapping
from urllib.parse import quote, unquote, urlsplit, urlunsplit

import httpx

from .errors import OpenWAApiError, OpenWATimeoutError, classify

HttpMethod = str  # "GET" | "POST" | "PUT" | "PATCH" | "DELETE"


def quote_segment(segment: Any) -> str:
    """Percent-encode a single path segment so a value containing ``/``, ``#`` or
    ``?`` can't break out of its path position. WhatsApp-id characters that are
    already path-safe (``@``, ``:``, ``+``) are kept readable.

    Raises :class:`ValueError` for an empty, ``.`` or ``..`` segment: httpx
    resolves dot segments before sending, so such an id would reach the
    parent resource instead of the intended one.
    """
    text = str(segment)
    if text in ("", ".", ".."):
        raise ValueError(f"OpenWA: empty or dot path segment {text!r}")
    return quote(text, safe="@:+")


_URL_DELIMITERS = frozenset(" \t\r\n\f\v'\"<>()")
_ADJACENT_URL_BOUNDARIES = frozenset("/,;[]{}")


def _is_scheme_char(ch: str) -> bool:
    return ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ("0" <= ch <= "9") or ch in "+.-"


def _is_ascii_alpha(ch: str) -> bool:
    return ("a" <= ch <= "z") or ("A" <= ch <= "Z")


def _is_url_delimiter(ch: str) -> bool:
    return ch in _URL_DELIMITERS or ch.isspace()


def _has_url_delimiter(value: str) -> bool:
    return any(_is_url_delimiter(ch) for ch in value)


def _is_raw_url_subpath_stop(ch: str, stop_on_single_quote: bool) -> bool:
    return ch.isspace() or ch in "\"<>,;" or (stop_on_single_quote and ch == "'")


def _strip_query_and_fragment(path: str) -> str:
    q = path.find("?")
    h = path.find("#")
    if q == -1 and h == -1:
        return path
    if q == -1:
        return path[:h]
    if h == -1:
        return path[:q]
    return path[: min(q, h)]


def _strip_authority_userinfo(cleaned: str) -> str:
    sep = cleaned.find("://")
    if sep == -1:
        return cleaned
    parts: list[str] = []
    emitted = 0
    length = len(cleaned)
    while sep != -1:
        auth_start = sep + 3
        p = auth_start
        last_at = -1
        while p < length:
            if cleaned.startswith("://", p):
                p += 3
                continue
            ch = cleaned[p]
            if ch == "@":
                last_at = p
            elif ch == "/":
                break
            p += 1
        if last_at >= auth_start:
            parts.append(cleaned[emitted:auth_start])
            emitted = last_at + 1
        sep = cleaned.find("://", p)
    if emitted == 0:
        return cleaned
    parts.append(cleaned[emitted:])
    return "".join(parts)


def _redact_url(raw: str) -> str:
    if not raw:
        return ""
    cleaned = _strip_query_and_fragment(raw)
    scheme_idx = cleaned.find("://")
    if scheme_idx == 0 or (scheme_idx > 0 and cleaned.find("://", scheme_idx + 3) != -1):
        return _strip_authority_userinfo(cleaned)
    try:
        parts = urlsplit(raw)
        # Access port to validate numeric port values; malformed ports fall through to fallback.
        _ = parts.port
    except ValueError:
        return _strip_authority_userinfo(cleaned)
    if (
        scheme_idx > 0
        and len(parts.scheme) == scheme_idx
        and parts.netloc != ""
        and "://" not in parts.netloc
        and "://" not in parts.path
    ):
        netloc = parts.netloc
        if "@" in netloc:
            netloc = netloc.rsplit("@", 1)[1]
        return urlunsplit((parts.scheme, netloc, parts.path, "", ""))
    return _strip_authority_userinfo(cleaned)


def _replace_raw_url(message: str, raw_url: str, clean_raw: str) -> str:
    idx = message.find(raw_url)
    if idx == -1:
        return message
    raw_has_qf = ("?" in raw_url) or ("#" in raw_url)
    raw_has_delim = _has_url_delimiter(raw_url)
    length = len(message)
    raw_len = len(raw_url)
    parts: list[str] = []
    pos = 0
    while idx != -1:
        end = idx + raw_len
        if raw_has_qf:
            while end < length and not _is_url_delimiter(message[end]):
                end += 1
            parts.append(message[pos:idx])
            parts.append(clean_raw)
            pos = end
        elif end < length and (message[end] == "?" or message[end] == "#"):
            while end < length and not _is_url_delimiter(message[end]):
                end += 1
            parts.append(message[pos:idx])
            parts.append(clean_raw)
            pos = end
        elif raw_has_delim:
            stop_on_single_quote = idx > 0 and message[idx - 1] == "'"
            p = end
            qf = -1
            while p < length:
                ch = message[p]
                if ch == "?" or ch == "#":
                    qf = p
                    break
                if _is_raw_url_subpath_stop(ch, stop_on_single_quote) or message.startswith("://", p):
                    break
                p += 1
            if qf != -1:
                q_end = qf
                while q_end < length and not _is_url_delimiter(message[q_end]):
                    q_end += 1
                parts.append(message[pos:idx])
                parts.append(clean_raw)
                parts.append(message[end:qf])
                pos = q_end
            else:
                parts.append(message[pos:idx])
                parts.append(clean_raw)
                pos = end
        else:
            parts.append(message[pos:idx])
            parts.append(clean_raw)
            pos = end
        idx = message.find(raw_url, pos)
    parts.append(message[pos:])
    return "".join(parts)


def _redact_message_urls(message: str, raw_url: str = "") -> str:
    if raw_url:
        clean_raw = _redact_url(raw_url)
        if clean_raw != raw_url or _has_url_delimiter(raw_url):
            message = _replace_raw_url(message, raw_url, clean_raw)
    sep = message.find("://")
    if sep == -1:
        return message
    parts: list[str] = []
    emitted = 0
    length = len(message)
    while sep != -1:
        scheme_start = sep
        while scheme_start > emitted and _is_scheme_char(message[scheme_start - 1]):
            scheme_start -= 1
        while scheme_start < sep and not _is_ascii_alpha(message[scheme_start]):
            scheme_start += 1
        cur_next_sep = message.find("://", sep + 3)
        if scheme_start < sep:
            url_end = sep + 3
            has_query_or_fragment = False
            has_slash = False
            has_at = False
            in_brackets = False
            colon_idx = -1
            first_non_digit_after_colon = -1
            while url_end < length and not _is_url_delimiter(message[url_end]):
                ch = message[url_end]
                if ch == "?" or ch == "#":
                    has_query_or_fragment = True
                if not has_query_or_fragment and cur_next_sep != -1 and url_end == cur_next_sep:
                    next_scheme_start = cur_next_sep
                    while next_scheme_start > sep + 3 and _is_scheme_char(message[next_scheme_start - 1]):
                        next_scheme_start -= 1
                    while next_scheme_start < cur_next_sep and not _is_ascii_alpha(message[next_scheme_start]):
                        next_scheme_start += 1
                    can_split = False
                    split_end = next_scheme_start
                    if next_scheme_start < cur_next_sep:
                        if next_scheme_start == sep + 3:
                            can_split = True
                        else:
                            boundary_idx = next_scheme_start - 1
                            boundary_ch = message[boundary_idx]
                            if boundary_ch in _ADJACENT_URL_BOUNDARIES:
                                if has_slash or boundary_ch == "/" or has_at or colon_idx == -1:
                                    can_split = True
                                elif boundary_idx > colon_idx + 1 and (
                                    first_non_digit_after_colon == -1 or first_non_digit_after_colon >= boundary_idx
                                ):
                                    can_split = True
                                if can_split and boundary_ch != "/" and boundary_idx > sep + 3:
                                    split_end = boundary_idx
                    if can_split:
                        url_end = split_end
                        break
                    if not has_slash and not has_at and colon_idx != -1 and first_non_digit_after_colon == -1:
                        first_non_digit_after_colon = url_end
                    cur_next_sep = message.find("://", cur_next_sep + 3)
                    url_end += 3
                    continue
                if not has_slash:
                    if ch == "/":
                        has_slash = True
                    elif ch == "@":
                        has_at = True
                    elif ch == "[" and not has_at and colon_idx == -1:
                        in_brackets = True
                    elif ch == "]" and in_brackets:
                        in_brackets = False
                    elif ch == ":" and not has_at and not in_brackets and colon_idx == -1:
                        colon_idx = url_end
                    elif (
                        colon_idx != -1
                        and not has_at
                        and first_non_digit_after_colon == -1
                        and not ("0" <= ch <= "9")
                    ):
                        first_non_digit_after_colon = url_end
                url_end += 1
            if url_end > sep + 3:
                parts.append(message[emitted:scheme_start])
                parts.append(_redact_url(message[scheme_start:url_end]))
                emitted = url_end
                sep = cur_next_sep if cur_next_sep != -1 and cur_next_sep >= url_end else message.find("://", url_end)
                continue
        sep = cur_next_sep
    if emitted == 0:
        return message
    parts.append(message[emitted:])
    return "".join(parts)


def _has_dirty_notes(exc: BaseException, raw_url: str) -> bool:
    notes = getattr(exc, "__notes__", None)
    if not isinstance(notes, (list, tuple)):
        return False
    for note in notes:
        try:
            text = note if isinstance(note, str) else str(note)
        except Exception:
            return True
        if _redact_message_urls(text, raw_url) != text:
            return True
    return False


def _get_exception_requests(exc: BaseException) -> list[httpx.Request]:
    reqs: list[httpx.Request] = []
    try:
        req_prop = getattr(exc, "request", None)
    except Exception:
        req_prop = None
    if isinstance(req_prop, httpx.Request):
        reqs.append(req_prop)
    req_attr = getattr(exc, "_request", None)
    if isinstance(req_attr, httpx.Request) and req_attr is not req_prop:
        reqs.append(req_attr)
    return reqs


def _has_dirty_exception_chain(root: BaseException, raw_url: str) -> bool:
    if _has_dirty_notes(root, raw_url):
        return True
    seen: set[int] = {id(root)}
    stack: list[BaseException] = []
    if root.__cause__ is not None:
        stack.append(root.__cause__)
    if root.__context__ is not None:
        stack.append(root.__context__)
    root_sub_excs = getattr(root, "exceptions", None)
    if isinstance(root_sub_excs, (tuple, list)):
        for sub in root_sub_excs:
            if isinstance(sub, BaseException):
                stack.append(sub)
    while stack:
        current = stack.pop()
        obj_id = id(current)
        if obj_id in seen:
            continue
        seen.add(obj_id)
        for req in _get_exception_requests(current):
            try:
                raw_req_url = str(req.url)
            except Exception:
                return True
            if _redact_url(raw_req_url) != raw_req_url or _redact_message_urls(raw_req_url, raw_url) != raw_req_url:
                return True
        try:
            raw_msg = str(current)
        except Exception:
            return True
        if _redact_message_urls(raw_msg, raw_url) != raw_msg:
            return True
        if _has_dirty_notes(current, raw_url):
            return True
        if current.__cause__ is not None:
            stack.append(current.__cause__)
        if current.__context__ is not None:
            stack.append(current.__context__)
        sub_excs = getattr(current, "exceptions", None)
        if isinstance(sub_excs, (tuple, list)):
            for sub in sub_excs:
                if isinstance(sub, BaseException):
                    stack.append(sub)
    return False


def _sanitize_transport_error(exc: httpx.RequestError, raw_url: str) -> httpx.RequestError:
    reqs = _get_exception_requests(exc)
    req_needs_redaction = False
    for r in reqs:
        try:
            r_url = str(r.url)
        except Exception:
            req_needs_redaction = True
            break
        if _redact_url(r_url) != r_url or _redact_message_urls(r_url, raw_url) != r_url:
            req_needs_redaction = True
            break
    clean_req: httpx.Request | None = reqs[0] if reqs else None
    if clean_req is not None:
        try:
            raw_req_url = str(clean_req.url)
            clean_req_url = _redact_message_urls(_redact_url(raw_req_url), raw_url)
            if clean_req_url != raw_req_url:
                clean_req = httpx.Request(clean_req.method, clean_req_url)
        except Exception:
            clean_req = None
            req_needs_redaction = True
    msg_failed = False
    try:
        raw_msg = str(exc)
    except Exception:
        raw_msg = ""
        msg_failed = True
    clean_msg = "" if msg_failed else _redact_message_urls(raw_msg, raw_url)
    chain_dirty = _has_dirty_exception_chain(exc, raw_url)
    if not req_needs_redaction and not msg_failed and clean_msg == raw_msg and not chain_dirty:
        return exc
    try:
        rebuilt: httpx.RequestError | None = type(exc)(clean_msg, request=clean_req)
    except Exception:
        rebuilt = None
    if rebuilt is not None:
        try:
            rebuilt_clean = not any(
                _redact_url(str(r.url)) != str(r.url) or _redact_message_urls(str(r.url), raw_url) != str(r.url)
                for r in _get_exception_requests(rebuilt)
            )
        except Exception:
            rebuilt_clean = False
        if rebuilt_clean:
            return rebuilt
    if isinstance(exc, httpx.TimeoutException):
        return httpx.TimeoutException(clean_msg, request=clean_req)
    if isinstance(exc, httpx.TransportError):
        return httpx.TransportError(clean_msg, request=clean_req)
    return httpx.RequestError(clean_msg, request=clean_req)


def build_url(base_url: str, path: str, query: Mapping[str, Any] | None = None) -> str:
    """Build a URL, serializing query params and skipping ``None`` values.

    Raises :class:`ValueError` for a path that does not begin with ``/``, as the
    JavaScript, Go and Java clients do: an absolute URL such as
    ``https://example.net/x`` would replace the client's base host and carry the
    API key there.
    """
    if not path.startswith("/"):
        safe = _redact_url(path) if "://" in path else _strip_query_and_fragment(path)
        raise ValueError(f"OpenWA: path must begin with '/': {safe!r}")
    raw_path = path.split("?", 1)[0].split("#", 1)[0]
    # Decoded before it is split: a proxy that decodes %2F before it resolves dot segments reads an id
    # sent as "..%2Fx" as "../x" and sends the call to another route.
    for seg in unquote(raw_path).replace("\\", "/").split("/"):
        if seg in (".", ".."):
            raise ValueError(f"OpenWA: path must not contain a dot path segment: {_strip_query_and_fragment(path)!r}")
    url = f"{base_url.rstrip('/')}{path}"
    if not query:
        return url

    def _serialize(v: Any) -> str:
        # Booleans must be lowercase: the backend reads query flags as `=== 'true'`,
        # so Python's default str(True) == 'True' would be silently ignored.
        if v is True:
            return "true"
        if v is False:
            return "false"
        return str(v)

    params = {k: _serialize(v) for k, v in query.items() if v is not None}
    if not params:
        return url
    # Merge rather than pass params= to httpx.Request, which replaces a query already in the path.
    return str(httpx.URL(url).copy_merge_params(params))


def resolve_timeout(
    timeout: float | httpx.Timeout | tuple[float | None, float | None, float | None, float | None] | None,
) -> float | httpx.Timeout | None:
    """The timeout httpx is given: seconds per network operation, or ``None`` for none.

    ``None``, ``0`` and ``math.inf`` mean no timeout, as ``0`` does in the JavaScript and PHP clients;
    httpx would otherwise take ``0`` literally and fail every connect. A ``(connect, read, write, pool)``
    tuple is the way to set the operations apart, and each of its elements means the same: ``0`` and
    ``math.inf`` leave that operation without a limit. An :class:`httpx.Timeout` goes to httpx as given,
    since it was accepted before this validator existed. Anything else that is not a non-negative number
    raises at construction rather than at the first request.
    """
    if timeout is None:
        return None
    if isinstance(timeout, httpx.Timeout):
        return timeout
    if isinstance(timeout, tuple):
        parts = [part for part in timeout]
        if len(parts) != 4 or any(
            part is not None
            and (isinstance(part, bool) or not isinstance(part, (int, float)) or math.isnan(part) or part < 0)
            for part in parts
        ):
            raise ValueError(
                "OpenWAClient: a timeout tuple is (connect, read, write, pool), each a non-negative number "
                f"of seconds or None (got {timeout!r})"
            )
        connect, read, write, pool = (
            None if part is None or part == 0 or math.isinf(part) else float(part) for part in parts
        )
        return httpx.Timeout(connect=connect, read=read, write=write, pool=pool)
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or math.isnan(timeout) or timeout < 0:
        raise ValueError(
            f"OpenWAClient: timeout must be a non-negative number of seconds, or None for none (got {timeout!r})"
        )
    return None if timeout == 0 or math.isinf(timeout) else float(timeout)


_HEADER_NAME_CHARS = frozenset("!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")


def clean_default_headers(default_headers: Any) -> httpx.Headers:
    """The default headers as httpx will hold them, or a ``ValueError`` naming the header and never its value.

    Whatever httpx takes (a mapping, a list of ``(name, value)`` pairs, text or bytes) is read the same way.
    A value is trimmed of the spaces and tabs the HTTP stack would refuse at its ends, as the JDK and PSR-7
    do, and refused when a control or non-ASCII character is left. A credential for a proxy in front of the
    gateway is usually read from a file and keeps its newline; the stack's own error quotes the value, which
    would put the credential in the application's log.
    """
    if default_headers is None:
        return httpx.Headers()
    if isinstance(default_headers, httpx.Headers):
        # Its repeated names are lines of their own; `.items()` would join them into one.
        pairs: list[Any] = list(default_headers.multi_items())
    elif isinstance(default_headers, Mapping):
        pairs = list(default_headers.items())
    else:
        try:
            pairs = list(default_headers)
        except TypeError:
            raise ValueError(
                "OpenWAClient: default_headers must be a mapping of header names to text, or (name, value) pairs"
            ) from None
    cleaned: list[tuple[str, str]] = []
    for pair in pairs:
        try:
            name, value = pair
        except (TypeError, ValueError):
            raise ValueError("OpenWAClient: default_headers entries must be (name, value) pairs") from None
        if isinstance(name, bytes):
            name = name.decode("latin-1")
        if isinstance(value, bytes):
            value = value.decode("latin-1")
        if not isinstance(name, str) or not name or not all(char in _HEADER_NAME_CHARS for char in name):
            raise ValueError("OpenWAClient: default_headers has a header name that is not a valid HTTP token")
        if not isinstance(value, str) or any(char != "\t" and not " " <= char <= "~" for char in value):
            raise ValueError(
                f"OpenWAClient: default_headers value for {name!r} must be text without control or non-ASCII "
                "characters; check for a stray newline"
            )
        cleaned.append((name, value.strip(" \t")))
    return httpx.Headers(cleaned)


class HttpExecutor:
    """Owns the :class:`httpx.Client` and performs JSON requests.

    Constructed once per :class:`OpenWAClient`; the transport is taken from
    the client config so all requests share one connection pool.
    """

    def __init__(
        self,
        base_url: str,
        api_key: str,
        timeout: float | httpx.Timeout | tuple[float | None, float | None, float | None, float | None] | None = 30.0,
        default_headers: Mapping[str, str] | None = None,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        timeout = resolve_timeout(timeout)
        # Caller-supplied default headers are applied FIRST so the auth/JSON
        # headers below always win and can never be clobbered (mirrors the JS SDK).
        # httpx.Headers matches names case-insensitively, so a lowercase copy is
        # replaced instead of being sent alongside ours.
        headers = clean_default_headers(default_headers)
        headers["Content-Type"] = "application/json"
        headers["X-API-Key"] = api_key
        client_kwargs: dict[str, Any] = {
            "base_url": self._base_url,
            "headers": headers,
            "timeout": timeout,
            # Never auto-follow redirects: doing so would re-send the X-API-Key
            # header to the redirect target (potentially a different origin).
            # (This is also httpx's default; set explicitly so it can't regress.)
            "follow_redirects": False,
        }
        if transport is not None:
            client_kwargs["transport"] = transport
        self._client = httpx.Client(**client_kwargs)
        # The seconds a timeout error reports: the one number given, or for an httpx.Timeout the longest
        # of its operations that has a limit.
        if isinstance(timeout, httpx.Timeout):
            limits = [part for part in (timeout.connect, timeout.read, timeout.write, timeout.pool) if part is not None]
            self._timeout: float | None = max(limits) if limits else None
        else:
            self._timeout = timeout

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "HttpExecutor":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    def request(
        self, method: HttpMethod, path: str, *, query: Mapping[str, Any] | None = None,
        body: Any = None, idempotency_key: str | None = None
    ) -> Any:
        """Perform one request and return the parsed JSON (or ``None`` for 204)."""
        res = self._send(method, path, query=query, body=body, idempotency_key=idempotency_key)
        if res.status_code == 204 or not res.content:
            return None
        try:
            return res.json()
        except ValueError:
            # A 2xx body that isn't JSON surfaces as text rather than a raw
            # JSONDecodeError (mirrors the JS and PHP transports).
            return res.text

    def request_bytes(
        self, method: HttpMethod, path: str, *, query: Mapping[str, Any] | None = None
    ) -> tuple[bytes, str | None]:
        """Perform one request for a non-JSON (binary) 2xx body — e.g. stored
        status media — and return ``(body bytes, content type)``. A 204 yields
        empty bytes and ``None``; any other empty 2xx body yields empty bytes
        and the served content type."""
        res = self._send(method, path, query=query, body=None)
        if res.status_code == 204:
            return b"", None
        return res.content, res.headers.get("content-type")

    def _send(
        self, method: HttpMethod, path: str, *, query: Mapping[str, Any] | None,
        body: Any, idempotency_key: str | None = None
    ) -> httpx.Response:
        """Shared transport for :meth:`request` and :meth:`request_bytes`: builds
        the URL, performs the request, and translates a non-2xx into a typed error."""
        headers = None
        if idempotency_key is not None:
            if (
                not isinstance(idempotency_key, str)
                or not 1 <= len(idempotency_key) <= 255
                or any(not "!" <= char <= "~" for char in idempotency_key)
            ):
                raise ValueError("Idempotency-Key must contain 1-255 visible ASCII characters")
            headers = {"Idempotency-Key": idempotency_key}
        url = build_url(self._base_url, path, query)
        timeout_cause: httpx.RequestError | None = None
        sanitized_error: httpx.RequestError | None = None
        res: httpx.Response | None = None
        try:
            res = self._client.request(method, url, json=body if body is not None else None, headers=headers)
        except httpx.TimeoutException as e:
            timeout_cause = _sanitize_transport_error(e, url)
        except httpx.RequestError as e:
            sanitized = _sanitize_transport_error(e, url)
            if sanitized is e:
                raise
            sanitized_error = sanitized
        if timeout_cause is not None:
            raise OpenWATimeoutError(self._timeout or 0) from timeout_cause
        if sanitized_error is not None:
            raise sanitized_error from None
        assert res is not None
        # Treat any non-2xx as an error, including 3xx: redirects are deliberately not followed
        # (so the API key is never re-sent to the target), which makes an unfollowed 3xx unusable
        # rather than a success. A final 1xx from a custom transport is no more usable. Matches the JS
        # transport's `!res.ok`.
        if not 200 <= res.status_code < 300:
            context = f"{method} {_strip_query_and_fragment(path)}"
            raise OpenWAApiError.from_response(
                res.status_code, res.text, context, headers=res.headers, reason=res.reason_phrase
            )
        return res
