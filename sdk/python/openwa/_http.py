"""HTTP transport wrapper for the OpenWA Python SDK.

The client never builds a bare :class:`httpx.Client` with a hard-coded
transport. Instead it accepts an optional ``transport`` (an ``httpx.BaseTransport``)
that overrides the default. This makes the SDK trivially testable — a test
passes ``httpx.MockTransport(handler)`` instead of monkey-patching — and lets
consumers intercept/observability-wrap outbound calls.
"""

from __future__ import annotations

from array import array
import math
from typing import Any, Mapping
from urllib.parse import quote, unquote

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


_HARD_URL_DELIMITERS = frozenset(" \t\r\n\f\v\"<>")
_URL_DELIMITERS = frozenset(" \t\r\n\f\v'\"<>()")
_ADJACENT_URL_BOUNDARIES = frozenset("/,;[]{}")


def _is_scheme_char(ch: str) -> bool:
    return ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ("0" <= ch <= "9") or ch in "+.-"


def _is_ascii_alpha(ch: str) -> bool:
    return ("a" <= ch <= "z") or ("A" <= ch <= "Z")


def _is_hard_url_delimiter(ch: str) -> bool:
    return ord(ch) <= 0x20 or ch in _HARD_URL_DELIMITERS or ch.isspace()


def _is_url_delimiter(ch: str) -> bool:
    return ord(ch) <= 0x20 or ch in _URL_DELIMITERS or ch.isspace()


def _has_url_delimiter(value: str) -> bool:
    return any(_is_url_delimiter(ch) for ch in value)


def _is_raw_url_subpath_stop(ch: str, stop_on_single_quote: bool) -> bool:
    return ord(ch) <= 0x20 or ch.isspace() or ch in "\"<>,;" or (stop_on_single_quote and ch == "'")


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
    has_leading_proto_rel = cleaned.startswith("//")
    sep = -1 if has_leading_proto_rel else cleaned.find("://")
    if not has_leading_proto_rel and sep == -1:
        return cleaned
    parts: list[str] = []
    emitted = 0
    length = len(cleaned)
    raw_start = 2 if has_leading_proto_rel else sep + 3
    while True:
        auth_start = raw_start
        while auth_start < length and cleaned[auth_start] == "/":
            auth_start += 1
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
        next_sep = cleaned.find("://", p)
        if next_sep == -1:
            break
        raw_start = next_sep + 3
    if emitted == 0:
        return cleaned
    parts.append(cleaned[emitted:])
    return "".join(parts)


def _redact_url(raw: str) -> str:
    if not raw:
        return ""
    return _strip_authority_userinfo(_strip_query_and_fragment(raw))


def _is_query_tail_stop(s: str, i: int) -> bool:
    ch = s[i]
    if ch not in (":", ",", ";", "`"):
        return False
    return i + 1 >= len(s) or _is_hard_url_delimiter(s[i + 1])


def _advance_raw_url_query_end(message: str, start: int, open_wrapper: str) -> int:
    end = start
    paren_depth = 0
    length = len(message)
    while end < length:
        ch = message[end]
        if _is_url_delimiter(ch):
            if _is_hard_url_delimiter(ch):
                break
            if ch == "'" and open_wrapper == "'":
                break
            if ch == ")" and open_wrapper == "(" and paren_depth == 0:
                break
            if ch == "(":
                paren_depth += 1
            elif ch == ")" and paren_depth > 0:
                paren_depth -= 1
            end += 1
            continue
        if _is_query_tail_stop(message, end):
            break
        end += 1
    return end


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
        open_wrapper = message[idx - 1] if idx > 0 and message[idx - 1] in ("(", "'") else ""
        end = idx + raw_len
        next_idx = -1
        has_next_idx = False
        if raw_has_qf:
            end = _advance_raw_url_query_end(message, end, open_wrapper)
            parts.append(message[pos:idx])
            parts.append(clean_raw)
            pos = end
        elif end < length and (message[end] == "?" or message[end] == "#"):
            end = _advance_raw_url_query_end(message, end, open_wrapper)
            parts.append(message[pos:idx])
            parts.append(clean_raw)
            pos = end
        elif raw_has_delim:
            stop_on_single_quote = idx > 0 and message[idx - 1] == "'"
            scan_limit = length
            if end < length:
                next_idx = message.find(raw_url, end)
                if next_idx != -1:
                    scan_limit = next_idx
                has_next_idx = True
            p = end
            qf = -1
            while p < scan_limit:
                ch = message[p]
                if ch == "?" or ch == "#":
                    qf = p
                    break
                if _is_raw_url_subpath_stop(ch, stop_on_single_quote) or message.startswith("://", p):
                    break
                p += 1
            if qf != -1:
                q_end = _advance_raw_url_query_end(message, qf, open_wrapper)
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
        if pos >= length:
            break
        if has_next_idx:
            if next_idx == -1:
                break
            if next_idx >= pos:
                idx = next_idx
                continue
        idx = message.find(raw_url, pos)
    parts.append(message[pos:])
    return "".join(parts)


_MAX_REDACTION_UNITS = 65536


def _cap_redaction_input(s: str) -> str:
    length = len(s)
    if length <= _MAX_REDACTION_UNITS:
        return s
    cut = 0
    for i in range(_MAX_REDACTION_UNITS - 1, -1, -1):
        if _is_hard_url_delimiter(s[i]):
            cut = i + 1
            break
    return f"{s[:cut]} [truncated {length - cut} bytes]"


class _UrlScan:
    __slots__ = ("s", "sep_from", "sep_at", "run_from", "run_end", "at_below", "paren_to", "steps")

    def __init__(self, s: str) -> None:
        self.s = s
        self.sep_from = -1
        self.sep_at = -1
        self.run_from = -1
        self.run_end = -1
        self.at_below = array("i")
        self.paren_to = array("i")
        self.steps = 0

    def scheme_sep(self, start: int) -> int:
        length = len(self.s)
        if start >= length:
            return -1
        if self.sep_from >= 0 and start >= self.sep_from and (self.sep_at < 0 or start <= self.sep_at):
            self.steps += 1
            return self.sep_at
        idx = self.s.find("://", start)
        self.sep_from = start
        self.sep_at = idx
        self.steps += (length - start) if idx < 0 else (idx - start + 3)
        return idx

    def authority_last_at(self, start: int, open_wrapper: str) -> int:
        # Assumes paren_depth == 0 at entry: _redact_message_urls calls this once per token before updating paren_depth.
        if start < self.run_from or start >= self.run_end:
            s = self.s
            length = len(s)
            run_from = start
            k = start
            while k < length:
                if s[k] == ":" and k + 2 < length and s[k + 1] == "/" and s[k + 2] == "/":
                    k += 3
                    self.steps += 1
                    continue
                ch = s[k]
                if _is_hard_url_delimiter(ch) or ch in "/?#":
                    break
                self.steps += 1
                k += 1
            run_end = k
            run_len = run_end - run_from
            at_below = array("i", [-1]) * (run_len + 1)
            paren_to = array("i", [run_end]) * (run_len + 1)
            last_at = -1
            i = run_from
            while i < run_end:
                self.steps += 1
                if s[i] == ":" and i + 2 < length and s[i + 1] == "/" and s[i + 2] == "/":
                    idx = i - run_from
                    at_below[idx + 1] = last_at
                    at_below[idx + 2] = last_at
                    at_below[idx + 3] = last_at
                    i += 3
                    continue
                if s[i] == "@":
                    last_at = i
                at_below[i - run_from + 1] = last_at
                i += 1
            for idx in range(run_len - 1, -1, -1):
                self.steps += 1
                ch = s[run_from + idx]
                if ch == ")":
                    paren_to[idx] = run_from + idx
                elif ch == "(":
                    m = paren_to[idx + 1]
                    paren_to[idx] = run_end if m >= run_end else paren_to[m + 1 - run_from]
                else:
                    paren_to[idx] = paren_to[idx + 1]
            self.run_from = run_from
            self.run_end = run_end
            self.at_below = at_below
            self.paren_to = paren_to
        else:
            self.steps += 1

        stop = self.run_end
        if open_wrapper == "(":
            stop = self.paren_to[start - self.run_from]
        elif open_wrapper == "'":
            for k in range(start, self.run_end):
                self.steps += 1
                if self.s[k] == "'":
                    stop = k
                    break
        last_at = self.at_below[stop - self.run_from]
        return -1 if last_at < start else last_at


def _find_next_url_sep(sc: _UrlScan, start: int, floor: int) -> tuple[int, int, bool]:
    message = sc.s
    length = len(message)
    if start >= length:
        return -1, 0, False
    scheme_sep = sc.scheme_sep(start)
    limit = scheme_sep if scheme_sep != -1 else length
    search = start
    while search < limit:
        sc.steps += 1
        j = message.find("//", search, limit)
        if j == -1:
            sc.steps += limit - search
            break
        sc.steps += j - search + 2
        valid_boundary = j == 0 or (
            message[j - 1] != ":"
            and message[j - 1] != "/"
            and (j == floor or _is_url_delimiter(message[j - 1]) or message[j - 1] in _ADJACENT_URL_BOUNDARIES)
        )
        if valid_boundary:
            k = j + 2
            while k < length and message[k] == "/":
                sc.steps += 1
                k += 1
            if k < length and not _is_hard_url_delimiter(message[k]):
                return j, 2, True
        search = j + 2
    if scheme_sep != -1:
        return scheme_sep, 3, False
    return -1, 0, False


def _redact_message_urls(message: str, raw_url: str = "") -> str:
    out, _ = _redact_message_urls_counted(message, raw_url)
    return out


def _redact_message_urls_counted(message: str, raw_url: str = "") -> tuple[str, int]:
    if not message:
        return message, 0
    message = _cap_redaction_input(message)
    if raw_url:
        clean_raw = _redact_url(raw_url)
        if clean_raw != raw_url or _has_url_delimiter(raw_url):
            message = _replace_raw_url(message, raw_url, clean_raw)
    sc = _UrlScan(message)
    sep, sep_len, is_proto_rel = _find_next_url_sep(sc, 0, 0)
    if sep == -1:
        return message, sc.steps
    parts: list[str] = []
    emitted = 0
    floor = 0
    length = len(message)
    while sep != -1:
        sc.steps += 1
        raw_scheme_start = sep
        scheme_start = sep
        if not is_proto_rel:
            while raw_scheme_start > floor and _is_scheme_char(message[raw_scheme_start - 1]):
                sc.steps += 1
                raw_scheme_start -= 1
            scheme_start = raw_scheme_start
            while scheme_start < sep and not _is_ascii_alpha(message[scheme_start]):
                sc.steps += 1
                scheme_start += 1
        open_wrapper = (
            message[raw_scheme_start - 1]
            if raw_scheme_start > 0 and message[raw_scheme_start - 1] in ("(", "'")
            else ""
        )
        auth_start = sep + sep_len
        while auth_start < length and message[auth_start] == "/":
            sc.steps += 1
            auth_start += 1
        cur_next_sep, cur_next_sep_len, cur_next_is_proto_rel = _find_next_url_sep(sc, auth_start, auth_start)
        url_end = auth_start
        has_query_or_fragment = False
        has_slash = False
        has_at = False
        in_brackets = False
        colon_idx = -1
        first_non_digit_after_colon = -1
        paren_depth = 0
        authority_last_at = -2
        while url_end < length:
            sc.steps += 1
            ch = message[url_end]
            if _is_url_delimiter(ch):
                if _is_hard_url_delimiter(ch):
                    break
                if ch == "'" and open_wrapper == "'":
                    break
                if ch == ")" and open_wrapper == "(" and paren_depth == 0:
                    break
                if not has_slash and not has_query_or_fragment:
                    if authority_last_at == -2:
                        authority_last_at = sc.authority_last_at(url_end, open_wrapper)
                    if url_end >= authority_last_at:
                        break
                if ch == "(":
                    paren_depth += 1
                elif ch == ")" and paren_depth > 0:
                    paren_depth -= 1
                url_end += 1
                continue
            if has_query_or_fragment and _is_query_tail_stop(message, url_end):
                break
            if ch == "?" or ch == "#":
                has_query_or_fragment = True
            if not has_query_or_fragment and cur_next_sep != -1 and url_end == cur_next_sep:
                next_scheme_start = cur_next_sep
                if not cur_next_is_proto_rel:
                    while next_scheme_start > auth_start and _is_scheme_char(message[next_scheme_start - 1]):
                        sc.steps += 1
                        next_scheme_start -= 1
                    while next_scheme_start < cur_next_sep and not _is_ascii_alpha(message[next_scheme_start]):
                        sc.steps += 1
                        next_scheme_start += 1
                can_split = False
                split_end = next_scheme_start
                if cur_next_is_proto_rel or next_scheme_start < cur_next_sep:
                    if next_scheme_start == auth_start:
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
                            if can_split and boundary_ch != "/" and boundary_idx > auth_start:
                                split_end = boundary_idx
                if can_split:
                    url_end = split_end
                    break
                if not has_slash and not has_at and colon_idx != -1 and first_non_digit_after_colon == -1:
                    first_non_digit_after_colon = url_end
                url_end += cur_next_sep_len
                cur_next_sep, cur_next_sep_len, cur_next_is_proto_rel = _find_next_url_sep(
                    sc, cur_next_sep + cur_next_sep_len, auth_start
                )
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
        if url_end > auth_start:
            raw_seg = message[scheme_start:url_end]
            clean_seg = _redact_url(raw_seg)
            if clean_seg != raw_seg:
                parts.append(message[emitted:scheme_start])
                parts.append(clean_seg)
                emitted = url_end
            floor = url_end
            if cur_next_sep != -1 and cur_next_sep >= url_end:
                sep, sep_len, is_proto_rel = cur_next_sep, cur_next_sep_len, cur_next_is_proto_rel
            else:
                sep, sep_len, is_proto_rel = _find_next_url_sep(sc, url_end, floor)
            continue
        sep, sep_len, is_proto_rel = cur_next_sep, cur_next_sep_len, cur_next_is_proto_rel
    if emitted == 0:
        return message, sc.steps
    parts.append(message[emitted:])
    return "".join(parts), sc.steps


def _has_dirty_notes(exc: BaseException, raw_url: str) -> bool:
    try:
        notes = getattr(exc, "__notes__", None)
    except Exception:
        return True
    if notes is None:
        return False
    if not isinstance(notes, (list, tuple)):
        try:
            text = str(notes)
        except Exception:
            return True
        return _redact_message_urls(text, raw_url) != text
    for note in notes:
        try:
            text = note if isinstance(note, str) else str(note)
        except Exception:
            return True
        if _redact_message_urls(text, raw_url) != text:
            return True
    return False


def _inspect_exception_requests(exc: BaseException) -> tuple[list[httpx.Request], bool]:
    reqs: list[httpx.Request] = []
    failed = False

    def _add_req(candidate: Any) -> None:
        if isinstance(candidate, httpx.Request) and not any(existing is candidate for existing in reqs):
            reqs.append(candidate)

    try:
        req_attr = getattr(exc, "_request", None)
    except Exception:
        req_attr = None
        failed = True
    try:
        req_prop = getattr(exc, "request", None)
    except RuntimeError:
        # httpx.HTTPError.request raises RuntimeError when _request is None.
        req_prop = None
        if req_attr is not None or not isinstance(exc, httpx.HTTPError):
            failed = True
    except Exception:
        req_prop = None
        failed = True
    _add_req(req_prop)
    _add_req(req_attr)
    try:
        resp = getattr(exc, "response", None)
    except Exception:
        resp = None
        failed = True
    if isinstance(resp, httpx.Response):
        try:
            resp_req_attr = getattr(resp, "_request", None)
        except Exception:
            resp_req_attr = None
            failed = True
        try:
            resp_req_prop = getattr(resp, "request", None)
        except RuntimeError:
            resp_req_prop = None
            if resp_req_attr is not None:
                failed = True
        except Exception:
            resp_req_prop = None
            failed = True
        _add_req(resp_req_prop)
        _add_req(resp_req_attr)
    return reqs, failed


def _strip_credential_headers_from_graph(
    root: BaseException,
    credential_header_names: tuple[str, ...],
) -> None:
    if not credential_header_names:
        return
    seen: set[int] = set()
    stack: list[BaseException] = [root]
    while stack:
        current = stack.pop()
        obj_id = id(current)
        if obj_id in seen:
            continue
        seen.add(obj_id)
        reqs, _ = _inspect_exception_requests(current)
        for req in reqs:
            try:
                headers = req.headers
                for name in credential_header_names:
                    headers.pop(name, None)
            except Exception:
                pass
        if current.__cause__ is not None:
            stack.append(current.__cause__)
        if current.__context__ is not None:
            stack.append(current.__context__)
        try:
            sub_excs = getattr(current, "exceptions", None)
        except Exception:
            sub_excs = None
        if isinstance(sub_excs, (tuple, list)):
            for sub in sub_excs:
                if isinstance(sub, BaseException):
                    stack.append(sub)


def _has_dirty_exception_chain(root: BaseException, raw_url: str) -> bool:
    if _has_dirty_notes(root, raw_url):
        return True
    seen: set[int] = {id(root)}
    stack: list[BaseException] = []
    if root.__cause__ is not None:
        stack.append(root.__cause__)
    if root.__context__ is not None:
        stack.append(root.__context__)
    try:
        root_sub_excs = getattr(root, "exceptions", None)
    except Exception:
        return True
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
        reqs, req_failed = _inspect_exception_requests(current)
        if req_failed:
            return True
        for req in reqs:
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
        try:
            sub_excs = getattr(current, "exceptions", None)
        except Exception:
            return True
        if isinstance(sub_excs, (tuple, list)):
            for sub in sub_excs:
                if isinstance(sub, BaseException):
                    stack.append(sub)
    return False


def _is_rebuilt_exception_clean(rebuilt: BaseException, raw_url: str) -> bool:
    try:
        reqs, req_failed = _inspect_exception_requests(rebuilt)
        if req_failed:
            return False
        for req in reqs:
            r_url = str(req.url)
            if _redact_url(r_url) != r_url or _redact_message_urls(r_url, raw_url) != r_url:
                return False
        rebuilt_str = str(rebuilt)
        if _redact_message_urls(rebuilt_str, raw_url) != rebuilt_str:
            return False
        return not _has_dirty_exception_chain(rebuilt, raw_url)
    except Exception:
        return False


def _sanitize_transport_error(exc: httpx.RequestError, raw_url: str) -> httpx.RequestError:
    reqs, req_needs_redaction = _inspect_exception_requests(exc)
    if not req_needs_redaction:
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
    if rebuilt is not None and _is_rebuilt_exception_clean(rebuilt, raw_url):
        result: httpx.RequestError = rebuilt
    elif isinstance(exc, httpx.TimeoutException):
        result = httpx.TimeoutException(clean_msg, request=clean_req)
    elif isinstance(exc, httpx.TransportError):
        result = httpx.TransportError(clean_msg, request=clean_req)
    else:
        result = httpx.RequestError(clean_msg, request=clean_req)
    if not chain_dirty:
        result.__cause__ = exc.__cause__
        result.__context__ = exc.__context__
        result.__suppress_context__ = exc.__suppress_context__
        result = result.with_traceback(exc.__traceback__)
    return result


def _sanitize_generic_transport_error(exc: Exception, raw_url: str) -> Exception:
    reqs, req_dirty = _inspect_exception_requests(exc)
    if not req_dirty:
        for r in reqs:
            try:
                r_url = str(r.url)
            except Exception:
                req_dirty = True
                break
            if _redact_url(r_url) != r_url or _redact_message_urls(r_url, raw_url) != r_url:
                req_dirty = True
                break
    msg_failed = False
    try:
        raw_msg = str(exc)
    except Exception:
        raw_msg = ""
        msg_failed = True
    clean_msg = "" if msg_failed else _redact_message_urls(raw_msg, raw_url)
    chain_dirty = _has_dirty_exception_chain(exc, raw_url)
    if not req_dirty and not msg_failed and clean_msg == raw_msg and not chain_dirty:
        return exc
    try:
        rebuilt: Exception | None = type(exc)(clean_msg)
    except Exception:
        rebuilt = None
    if rebuilt is not None and _is_rebuilt_exception_clean(rebuilt, raw_url):
        result: Exception = rebuilt
    elif isinstance(exc, httpx.InvalidURL):
        result = httpx.InvalidURL(clean_msg)
    elif isinstance(exc, httpx.StreamError):
        result = httpx.StreamError(clean_msg)
    elif isinstance(exc, httpx.HTTPError):
        result = httpx.HTTPError(clean_msg)
    elif isinstance(exc, OSError):
        result = OSError(clean_msg)
    elif isinstance(exc, ValueError):
        result = ValueError(clean_msg)
    else:
        result = RuntimeError(clean_msg)
    if not chain_dirty:
        result.__cause__ = exc.__cause__
        result.__context__ = exc.__context__
        result.__suppress_context__ = exc.__suppress_context__
        result = result.with_traceback(exc.__traceback__)
    return result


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
        cred_names: list[str] = ["x-api-key"]
        seen_cred: set[str] = {"x-api-key"}
        for name, _ in headers.multi_items():
            lower = name.lower()
            if lower not in seen_cred:
                seen_cred.add(lower)
                cred_names.append(lower)
        self._credential_header_names: tuple[str, ...] = tuple(cred_names)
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
        invalid_client_url = False
        try:
            self._client = httpx.Client(**client_kwargs)
        except httpx.InvalidURL:
            invalid_client_url = True
        if invalid_client_url:
            raise ValueError(
                "OpenWAClient: base_url must be an absolute URL with a host, such as https://gateway.example "
                "(the value is not repeated here because it may hold credentials)"
            )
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
        sanitized_error: Exception | None = None
        res: httpx.Response | None = None
        try:
            res = self._client.request(method, url, json=body if body is not None else None, headers=headers)
        except httpx.TimeoutException as e:
            timeout_cause = _sanitize_transport_error(e, url)
            _strip_credential_headers_from_graph(timeout_cause, self._credential_header_names)
        except httpx.RequestError as e:
            sanitized = _sanitize_transport_error(e, url)
            _strip_credential_headers_from_graph(sanitized, self._credential_header_names)
            if sanitized is e:
                raise
            sanitized_error = sanitized
        except Exception as e:
            sanitized_exc = _sanitize_generic_transport_error(e, url)
            _strip_credential_headers_from_graph(sanitized_exc, self._credential_header_names)
            if sanitized_exc is e:
                raise
            sanitized_error = sanitized_exc
        if timeout_cause is not None:
            raise OpenWATimeoutError(self._timeout or 0) from timeout_cause
        if sanitized_error is not None:
            raise sanitized_error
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
