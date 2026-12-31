"""Unit tests for the OpenWA Python SDK — assert exact paths and bodies."""

from __future__ import annotations

import json
import math
import time
import warnings
from typing import Callable, get_args, get_type_hints

import httpx
import pytest

from openwa import (
    OpenWAApiError,
    OpenWAAuthError,
    OpenWAClient,
    OpenWAConflictError,
    OpenWAForbiddenError,
    OpenWANotFoundError,
    OpenWANotImplementedError,
    OpenWARateLimitError,
    OpenWATimeoutError,
)
from openwa._http import _redact_message_urls, _redact_url, build_url
from openwa.errors import OpenWAServiceUnavailableError
from openwa.resources.catalog import CatalogResource
from openwa.resources.messages import MessagesResource
from openwa.types import (
    SendAlbumRequest,
    AuthValidateResponse,
    BatchCancelResponse,
    ClickButtonRequest,
    HealthReadyResponse,
    ForwardMessageRequest,
    ReplyMessageRequest,
    SendAudioRequest,
    SendContactRequest,
    SendLocationRequest,
    SendInteractiveRequest,
    SendMediaRequest,
    SendPollRequest,
    SendTemplateRequest,
    SendTextRequest,
    WebhookDelivery,
    WebhookDeliveryEvent,
    WebhookEvent,
    WebhookFilters,
)

from conftest import MockBackend, make_client


# ── Client core ────────────────────────────────────────────────────


class TestClientCore:
    def test_requires_base_url_and_api_key(self):
        with pytest.raises(ValueError, match="base_url is required"):
            OpenWAClient(base_url="", api_key="k")
        with pytest.raises(ValueError, match="base_url is required"):
            OpenWAClient(base_url="   \n\t", api_key="k")
        with pytest.raises(ValueError, match="api_key is required"):
            OpenWAClient(base_url="http://x", api_key="")

    def test_refuses_hostless_or_unparseable_base_url_without_repeating_it(self):
        for bad in [
            "//h.example",
            "https:/h.invalid",
            "https:\\h",
            "https:\\\\u:SECRET@h.invalid",
            "https://u:SE/CRET@h.invalid",
            "https://u:SE\\CRET@h.invalid",
            "https://:8080",
            "http://my host:2785",
            "unix:/run/gw.sock",
            "file:///etc/passwd",
            "mailto:a@b.com",
        ]:
            with pytest.raises(ValueError, match="must be an absolute URL with a host") as raised:
                OpenWAClient(base_url=bad, api_key="k")
            assert raised.value.__cause__ is None
            assert raised.value.__context__ is None
            msg = str(raised.value)
            for secret in ("SECRET", "CRET", "u:SE", "h.invalid", "h.example", "8080", "my host", "gw.sock", "passwd", "a@b.com"):
                assert secret not in msg

        backend = MockBackend().on("GET", "/api/sessions", body=[])
        trimmed = OpenWAClient(base_url=" https://gw.example \n", api_key="k", transport=backend.as_transport())
        trimmed.sessions.list()
        assert backend.last_call.url == "https://gw.example/api/sessions"

        for valid in [
            "http://localhost:2785/openwa",
            "https://u:p@gw.example",
            "HTTP://openwa:2785",
        ]:
            OpenWAClient(base_url=valid, api_key="k")

    def test_sends_api_key_header(self):
        backend = MockBackend().on("GET", "/api/sessions", body=[])
        client = make_client(backend)
        client.sessions.list()
        assert backend.last_call.headers["x-api-key"] == "owa_k1_test"
        assert backend.last_call.headers["content-type"] == "application/json"

    def test_default_headers_cannot_override_api_key(self):
        # A caller-supplied default header must NEVER clobber the auth/JSON headers.
        backend = MockBackend().on("GET", "/api/sessions", body=[])
        client = OpenWAClient(
            base_url="http://x",
            api_key="REAL_KEY",
            default_headers={"X-API-Key": "EVIL", "Content-Type": "text/plain", "X-Trace": "keep"},
            transport=backend.as_transport(),
        )
        client.sessions.list()
        assert backend.last_call.headers["x-api-key"] == "REAL_KEY"
        assert backend.last_call.headers["content-type"] == "application/json"
        assert backend.last_call.headers["x-trace"] == "keep"  # benign custom headers still pass through

    def test_default_headers_cannot_override_api_key_in_another_case(self):
        # Header names are case-insensitive: a lowercase copy must be replaced, not sent alongside.
        backend = MockBackend().on("GET", "/api/sessions", body=[])
        client = OpenWAClient(
            base_url="http://localhost",
            api_key="REAL_KEY",
            default_headers={"x-api-key": "EVIL", "content-type": "text/plain"},
            transport=backend.as_transport(),
        )
        client.sessions.list()
        assert backend.last_call.headers["x-api-key"] == "REAL_KEY"
        assert backend.last_call.headers["content-type"] == "application/json"

    def test_non_json_2xx_body_returns_text(self):
        import httpx

        def handler(_req: httpx.Request) -> httpx.Response:
            return httpx.Response(200, content=b"plain text", headers={"content-type": "text/plain"})

        client = OpenWAClient(base_url="http://x", api_key="k", transport=httpx.MockTransport(handler))
        # A non-JSON 2xx body must surface as text, not raise a raw JSONDecodeError.
        assert client.sessions.list() == "plain text"

    def test_path_segments_are_encoded(self):
        backend = MockBackend().on("GET", "/history", body=[])
        make_client(backend).messages.history("s", "weird/id#x")
        assert "weird%2Fid%23x" in backend.last_call.url
        backend2 = MockBackend().on("GET", "/history", body=[])
        make_client(backend2).messages.history("s", "a@c.us")
        assert "/messages/a@c.us/history" in backend2.last_call.url  # @ preserved

    def test_empty_or_dot_ids_are_refused_before_sending(self):
        # httpx resolves dot segments, so such an id would otherwise reach the
        # parent resource.
        backend = MockBackend()
        client = make_client(backend)
        with pytest.raises(ValueError):
            client.webhooks.delete("s1", "..")
        with pytest.raises(ValueError):
            client.contacts.delete("s1", ".")
        with pytest.raises(ValueError):
            client.templates.delete("s1", "")
        assert backend.calls == []
        backend.on("DELETE", "/webhooks/", status=204)
        client.webhooks.delete("s1", "628123@c.us")
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s1/webhooks/628123@c.us"

    def test_a_dot_part_inside_an_id_is_refused_before_sending(self) -> None:
        # Sent as one encoded segment ("..%2Fx"), such an id reaches another route behind a proxy that
        # decodes %2F before it resolves dot segments (nginx with a URI on proxy_pass).
        backend = MockBackend()
        client = make_client(backend)
        with pytest.raises(ValueError, match="dot path segment"):
            client.templates.delete("S", "../../../sessions/V")
        with pytest.raises(ValueError, match="dot path segment"):
            client.webhooks.delete("s1", "a/./b")
        with pytest.raises(ValueError, match="dot path segment"):
            client.request("DELETE", "/api/sessions/s1/contacts/..%2Fwebhooks%2Fw1")
        assert backend.calls == []

        # A slash inside an id with no dot part, as a caller-chosen batch or label id may hold, still goes out.
        backend.on("DELETE", "/webhooks/", status=204)
        client.webhooks.delete("s1", "a/b")
        client.webhooks.delete("s1", "v1.0/x")
        assert [c.url for c in backend.calls] == [
            "http://localhost:2785/api/sessions/s1/webhooks/a%2Fb",
            "http://localhost:2785/api/sessions/s1/webhooks/v1.0%2Fx",
        ]

    def test_raw_request_escape_hatch(self):
        backend = MockBackend().on("GET", "/api/anything", body={"ok": True})
        result = make_client(backend).request("GET", "/api/anything", query={"a": 1})
        assert result == {"ok": True}
        assert "a=1" in backend.last_call.url

    def test_treats_unfollowed_redirect_as_error(self):
        import httpx

        calls: list[httpx.URL] = []

        def handler(req: httpx.Request) -> httpx.Response:
            calls.append(req.url)
            return httpx.Response(
                302,
                headers={"location": "http://evil.example/x", "content-type": "application/json"},
                content=b'{"redirected": true}',
            )

        client = OpenWAClient(base_url="http://x", api_key="k", transport=httpx.MockTransport(handler))
        # A redirect is NOT followed (which would re-send X-API-Key to the target). An unfollowed 3xx
        # is not a usable response, so it surfaces as an API error — matching the JS transport.
        with pytest.raises(OpenWAApiError):
            client.sessions.list()
        assert len(calls) == 1  # the redirect target was never requested

    @pytest.mark.parametrize("binary", [False, True])
    @pytest.mark.parametrize(
        ("status", "ok"), [(100, False), (101, False), (199, False), (200, True), (204, True), (299, True), (300, False)]
    )
    def test_only_a_2xx_response_is_a_success(self, binary: bool, status: int, ok: bool) -> None:
        # A custom transport can hand back a final informational status; it is no more usable than a 3xx.
        def handler(_: httpx.Request) -> httpx.Response:
            return httpx.Response(status, content=b"" if status == 204 else b'{"status": "ok"}')

        with OpenWAClient(base_url="http://localhost", api_key="k", transport=httpx.MockTransport(handler)) as client:
            call = (lambda: client.messages.media("s", "c", "m")) if binary else client.health.check
            if ok:
                call()
            else:
                with pytest.raises(OpenWAApiError) as caught:
                    call()
                assert caught.value.status == status

    @pytest.mark.parametrize("binary", [False, True])
    def test_a_retry_after_too_long_to_parse_keeps_the_api_error(self, binary: bool) -> None:
        import sys

        limit = getattr(sys, "get_int_max_str_digits", lambda: 0)()
        if limit == 0:
            pytest.skip("this interpreter has no limit on integer string conversion")
        headers = {"Retry-After": "9" * (limit + 1)}
        transport = httpx.MockTransport(
            lambda _: httpx.Response(429, json={"statusCode": 429, "message": "slow down"}, headers=headers)
        )
        with OpenWAClient(base_url="http://localhost", api_key="k", transport=transport) as client:
            with pytest.raises(OpenWARateLimitError) as caught:
                client.messages.media("s", "c", "m") if binary else client.health.check()
        assert caught.value.status == 429
        assert caught.value.retry_after_seconds is None

    def test_errors_survive_pickle_and_copy(self) -> None:
        # Worker pools (multiprocessing, concurrent.futures) carry a raised exception across processes.
        import copy
        import pickle

        err = OpenWAApiError.from_response(
            429,
            '{"statusCode": 429, "message": "slow", "error": "Too Many Requests", "code": "SEND_PACING_LIMITED", "reason": "daily_cap"}',
            "POST /x",
            headers={"Retry-After": "7"},
        )
        for clone in (pickle.loads(pickle.dumps(err)), copy.copy(err), copy.deepcopy(err)):
            assert type(clone) is OpenWARateLimitError
            assert str(clone) == str(err)
            assert (clone.status, clone.body, clone.error_kind, clone.code) == (429, err.body, "Too Many Requests", err.code)
            assert clone.reason == "daily_cap"
            assert clone.retry_after_seconds == 7
            assert clone.headers == {"Retry-After": "7"}
        timeout = pickle.loads(pickle.dumps(OpenWATimeoutError(30.0)))
        assert str(timeout) == "Request timed out after 30.0s"
        assert timeout.timeout == 30.0

    def test_strips_trailing_slash(self):
        backend = MockBackend().on("GET", "/api/sessions", body=[])
        client = OpenWAClient(base_url="http://localhost:2785/", api_key="k", transport=backend.as_transport())
        client.sessions.list()
        assert backend.last_call.url == "http://localhost:2785/api/sessions"

    def test_sessions_list_sends_name(self):
        backend = MockBackend().on("GET", "/api/sessions", body=[])
        make_client(backend).sessions.list({"name": "my-bot"})
        assert "name=my-bot" in backend.last_call.url

    def test_query_params_skip_none(self):
        backend = MockBackend().on("GET", "/messages", body={"messages": [], "total": 0, "unknownTimestampTotal": 2})
        result = make_client(backend).messages.list("s1", {
            "chatId": "a@c.us", "limit": 10, "since": 1789855200000.5, "until": 1789941600000,
            "direction": "incoming", "orderBy": "timestamp", "type": "image", "messageId": "M1",
        })
        url = backend.last_call.url
        assert "chatId=a%40c.us" in url
        assert "limit=10" in url
        for field in ("since=1789855200000.5", "until=1789941600000", "direction=incoming", "orderBy=timestamp", "type=image", "messageId=M1"):
            assert field in url
        assert result["unknownTimestampTotal"] == 2

    def test_build_url_escapes_a_literal_percent_in_a_query_value(self):
        # httpx before 0.27.1 sent "%41" unescaped, so the gateway decoded it to "A".
        assert build_url("http://x", "/api/search", {"q": "%41"}).endswith("q=%2541")
        assert build_url("http://x", "/api/search", {"q": "50%"}).endswith("q=50%25")

    @pytest.mark.parametrize("path", ["https://evil.example/x", ".evil.example/x", "@evil.example/x"])
    def test_build_url_refuses_a_path_without_a_leading_slash(self, path):
        # An absolute URL would replace the base host and carry the API key there.
        with pytest.raises(ValueError):
            build_url("http://x", path)
        backend = MockBackend()
        with pytest.raises(ValueError):
            make_client(backend).request("GET", path)
        assert backend.calls == []

    def test_build_url_omits_none_valued_params(self):
        # The behaviour a caller depends on: a None never reaches the wire as the literal "None".
        # Tested here because build_url is what implements it — the typed resource signatures
        # forbid None, so proving it through one of them would mean lying about a type.
        url = build_url("http://x", "/api/search", {"q": "x", "sessionId": None, "limit": 5})

        assert "q=x" in url
        assert "limit=5" in url
        assert "sessionId" not in url
        assert "None" not in url

    def test_raw_request_keeps_a_query_string_in_the_path(self):
        backend = MockBackend().on("GET", "/api/sessions", body=[])
        make_client(backend).request("GET", "/api/sessions?limit=5", query={"name": "x"})
        assert backend.last_call.url == "http://localhost:2785/api/sessions?limit=5&name=x"

    def test_raw_request_refuses_dot_path_segments_before_sending(self) -> None:
        calls: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(str(request.url))
            return httpx.Response(200, json={"ok": True})

        client = OpenWAClient(
            base_url="http://localhost:2785",
            api_key="owa_test_key",
            transport=httpx.MockTransport(handler),
        )
        for bad_path in (
            "/api/sessions/s1/..",
            "/api/sessions/.",
            "/api/sessions/s1/../api-keys",
            "/api/sessions/%2e%2e",
            "/api/sessions/%2E",
        ):
            with pytest.raises(ValueError, match="dot path segment"):
                client.request("GET", bad_path)
            with pytest.raises(ValueError, match="dot path segment"):
                build_url("http://localhost:2785", bad_path)

        assert calls == []
        client.request("GET", "/api/sessions/s1/labels/a.b?x=/..")
        assert calls == ["http://localhost:2785/api/sessions/s1/labels/a.b?x=/.."]

    def test_raw_request_with_leading_double_slash_does_not_strip_first_segment_as_host(self) -> None:
        calls: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(str(request.url))
            return httpx.Response(200, json={"ok": True})

        client = OpenWAClient(
            base_url="http://localhost:2785",
            api_key="owa_test_key",
            transport=httpx.MockTransport(handler),
        )
        client.request("GET", "//api/sessions", query={"limit": 5})
        assert calls == ["http://localhost:2785//api/sessions?limit=5"]

    def test_raw_request_carries_an_idempotency_key(self) -> None:
        backend = MockBackend().on("POST", "/messages/send-text", body={"messageId": "m", "timestamp": 1})
        client = make_client(backend)
        client.request("POST", "/api/sessions/s/messages/send-text", body={"chatId": "a@c.us", "text": "hi"}, idempotency_key="order-1")
        assert backend.last_call.headers.get("idempotency-key") == "order-1"
        with pytest.raises(ValueError):
            client.request("POST", "/api/sessions/s/messages/send-text", body={}, idempotency_key="has space")
        assert len(backend.calls) == 1

    def test_a_base_url_path_prefix_is_kept_by_typed_and_raw_calls(self) -> None:
        # Behind a reverse proxy at /openwa/, losing the prefix would send every call to a route that 404s.
        backend = MockBackend().on("GET", "/openwa/", body=[])
        client = make_client(backend, base_url="http://h/openwa/")
        client.sessions.list()
        client.request("GET", "//api/x", query={"limit": 5})
        assert [c.url for c in backend.calls] == ["http://h/openwa/api/sessions", "http://h/openwa//api/x?limit=5"]

    def test_204_is_none(self):
        # `delete` is declared `-> None`, so asserting on its result is a type error and proves
        # nothing the signature does not already guarantee. What is worth asserting is that a 204
        # completes without trying to parse an empty body as JSON.
        backend = MockBackend().on("DELETE", "/api/sessions", status=204)
        make_client(backend).sessions.delete("x")
        assert backend.last_call.method == "DELETE"

    def test_404_maps_to_not_found_error(self):
        backend = MockBackend().on("GET", "/api/sessions/missing", status=404, body={
            "statusCode": 404, "message": "Session not found", "error": "Not Found"
        })
        with pytest.raises(OpenWANotFoundError):
            make_client(backend).sessions.get("missing")

    def test_error_exposes_code_retry_after_and_headers(self):
        from email.utils import formatdate

        from openwa.errors import OpenWARateLimitError

        def fail(status: int, body: object = None, headers: dict[str, str] | None = None, text: str = "") -> OpenWAApiError:
            content = json.dumps(body).encode() if body is not None else text.encode()
            transport = httpx.MockTransport(lambda _: httpx.Response(status, content=content, headers=headers))
            client = OpenWAClient(base_url="https://x", api_key="k", transport=transport)
            with pytest.raises(OpenWAApiError) as caught:
                client.sessions.list()
            return caught.value

        throttled = fail(429, {"statusCode": 429, "message": "ThrottlerException: Too Many Requests"}, {"Retry-After": "7"})
        assert isinstance(throttled, OpenWARateLimitError)
        assert throttled.retry_after_seconds == 7
        assert throttled.reason is None
        assert throttled.code is None
        assert throttled.headers is not None and throttled.headers["retry-after"] == "7"

        # Send pacing puts its wait in the body; a header must not shorten it.
        pacing = {
            "statusCode": 429,
            "error": "Too Many Requests",
            "message": "Daily send cap reached",
            "code": "SEND_PACING_LIMITED",
            "reason": "daily_cap",
            "retryAfterSeconds": 34521,
        }
        for headers in (None, {"Retry-After": "1"}):
            err = fail(429, pacing, headers)
            assert err.code == "SEND_PACING_LIMITED"
            assert err.reason == "daily_cap"
            assert err.retry_after_seconds == 34521

        dated = fail(503, headers={"Retry-After": formatdate(time.time() + 2, usegmt=True)})
        assert dated.retry_after_seconds is not None and 0 <= dated.retry_after_seconds <= 3
        assert fail(503, headers={"Retry-After": "soon"}).retry_after_seconds is None
        # An out-of-range date overflows inside the stdlib parser; it is still just unparseable.
        for huge in ("Mon, 01 Jan 99999999999999999999 00:00:00 GMT", "Fri, 1 Jan 2100 00:00:00 +99999999999999999999"):
            assert fail(503, headers={"Retry-After": huge}).retry_after_seconds is None

        logout = fail(502, {"statusCode": 502, "message": "x", "code": "SESSION_LOGOUT_INCOMPLETE"})
        assert logout.code == "SESSION_LOGOUT_INCOMPLETE"
        plain = fail(500, text="oops")
        assert plain.code is None and plain.retry_after_seconds is None

    def test_an_error_with_no_body_names_the_status_text_not_none(self):
        # A proxy in front of the gateway answers 502 and 504 with nothing.
        transport = httpx.MockTransport(lambda _: httpx.Response(502, content=b""))
        client = OpenWAClient(base_url="https://x", api_key="k", transport=transport)
        with pytest.raises(OpenWAApiError) as caught:
            client.health.live()
        assert "Bad Gateway" in str(caught.value)
        assert "None" not in str(caught.value)

    def test_non_envelope_json_error_bodies_render_as_compact_json(self):
        # Readiness 503 returns {status, details} with no NestJS statusCode/message envelope.
        readiness = OpenWAApiError.from_response(
            503,
            '{"status":"error","details":{"mainDatabase":{"status":"down"}}}',
            "GET /api/health/ready",
            reason="Service Unavailable",
        )
        assert '"mainDatabase":{"status":"down"}' in str(readiness)
        assert "'mainDatabase'" not in str(readiness)

        array_err = OpenWAApiError.from_response(
            400,
            '[{"field":"chatId","error":"invalid"}]',
            "POST /api/sessions/s1/messages/send-text",
            reason="Bad Request",
        )
        assert '{"field":"chatId","error":"invalid"}' in str(array_err)
        assert "'field'" not in str(array_err)

        mixed_err = OpenWAApiError.from_response(
            400,
            '{"statusCode":400,"message":["bad",{"detail":"x"},null]}',
            "POST /api/sessions/s1/messages/send-text",
            reason="Bad Request",
        )
        assert 'bad, {"detail":"x"}, null' in str(mixed_err)
        assert "None" not in str(mixed_err)

        no_message_env = OpenWAApiError.from_response(
            503,
            '{"statusCode":503,"details":{"db":"down"}}',
            "GET /api/health/ready",
            reason="Service Unavailable",
        )
        assert '{"statusCode":503,"details":{"db":"down"}}' in str(no_message_env)

    def test_an_httpx_timeout_or_a_tuple_is_taken_as_given(self):
        # The published 0.5.1 handed `timeout` straight to httpx, which takes both.
        per_operation = httpx.Timeout(10.0, connect=2.0)
        client = OpenWAClient(base_url="https://x", api_key="k", timeout=per_operation)
        assert client._http._client.timeout == per_operation
        client = OpenWAClient(base_url="https://x", api_key="k", timeout=(1.0, 2.0, 3.0, 4.0))
        assert client._http._client.timeout == httpx.Timeout(connect=1.0, read=2.0, write=3.0, pool=4.0)
        for bad in [(1.0, 2.0), (1.0, 2.0, 3.0, -1.0), (1.0, "2", 3.0, 4.0)]:
            with pytest.raises(ValueError, match="timeout tuple"):
                OpenWAClient(base_url="https://x", api_key="k", timeout=bad)  # type: ignore[arg-type]
        # 0 and infinity mean no limit for that operation, as they do for the scalar: left as they are,
        # httpx fails the first connect or read, or raises OverflowError, instead of the call.
        client = OpenWAClient(base_url="https://x", api_key="k", timeout=(5, 0, 5, math.inf))
        assert client._http._client.timeout == httpx.Timeout(connect=5.0, read=None, write=5.0, pool=None)

    def test_the_api_key_loses_a_trailing_newline_and_an_illegal_one_is_refused_without_being_quoted(self):
        client = OpenWAClient(base_url="https://x", api_key="owa_k1_secret\n")
        assert client._http._client.headers["X-API-Key"] == "owa_k1_secret"
        for bad in ["owa_k1_se\tcret", "owa_k1_se\x00cret", "owa_k1_sécret", "owa_k1_se\ncret"]:
            with pytest.raises(ValueError, match="api_key") as raised:
                OpenWAClient(base_url="https://x", api_key=bad)
            assert bad not in str(raised.value)
        with pytest.raises(ValueError, match="required"):
            OpenWAClient(base_url="https://x", api_key="  \n")

    def test_a_key_with_an_inner_space_is_accepted_as_the_gateway_and_other_clients_take_it(self):
        client = OpenWAClient(base_url="https://x", api_key="correct horse battery staple correct horse\n")
        assert client._http._client.headers["X-API-Key"] == "correct horse battery staple correct horse"

    def test_a_default_header_the_stack_would_refuse_is_refused_without_quoting_its_value(self):
        for name, value in [
            ("CF-Access-Client-Secret", "s3cret-token\n"),
            ("X-Trace", "caf\u00e9"),
            ("X-Trace", "a\x00b"),
        ]:
            with pytest.raises(ValueError, match=name) as raised:
                OpenWAClient(base_url="https://x", api_key="k", default_headers={name: value})
            assert value.strip() not in str(raised.value)
        with pytest.raises(ValueError, match="header name"):
            OpenWAClient(base_url="https://x", api_key="k", default_headers={"X Bad": "v"})
        # A tab and plain printable ASCII are fine.
        client = OpenWAClient(base_url="https://x", api_key="k", default_headers={"X-Trace": "a\tb c"})
        assert client._http._client.headers["X-Trace"] == "a\tb c"

    def test_a_default_header_value_is_trimmed_of_the_spaces_the_stack_would_refuse_at_its_ends(self):
        client = OpenWAClient(
            base_url="https://x", api_key="k", default_headers={"X-Proxy-Cred": "  token \t", "X-Other": "\tv"}
        )
        assert client._http._client.headers["X-Proxy-Cred"] == "token"
        assert client._http._client.headers["X-Other"] == "v"

    def test_default_headers_take_every_shape_httpx_takes_and_refuse_the_rest_by_name(self):
        pairs = OpenWAClient(
            base_url="https://x", api_key="k", default_headers=[("X-Trace", "abc"), ("X-Two", "2")]  # type: ignore[arg-type]
        )
        assert pairs._http._client.headers["X-Trace"] == "abc"
        assert pairs._http._client.headers["X-Two"] == "2"
        raw = OpenWAClient(base_url="https://x", api_key="k", default_headers={b"X-Trace": b"abc"})  # type: ignore[dict-item]
        assert raw._http._client.headers["X-Trace"] == "abc"
        with pytest.raises(ValueError, match="X-Trace") as raised:
            OpenWAClient(base_url="https://x", api_key="k", default_headers={"X-Trace": b"s3cret\n"})  # type: ignore[dict-item]
        assert "s3cret" not in str(raised.value)
        # An httpx.Headers keeps a repeated name as separate lines, and so does the client.
        repeated = OpenWAClient(
            base_url="https://x",
            api_key="k",
            default_headers=httpx.Headers([("Cookie", "a=1"), ("Cookie", "b=2")]),
        )
        assert repeated._http._client.headers.get_list("Cookie") == ["a=1", "b=2"]
        for bad in (42, ["X-Trace"], [("X-Trace", "a", "b")]):
            with pytest.raises(ValueError, match="default_headers"):
                OpenWAClient(base_url="https://x", api_key="k", default_headers=bad)  # type: ignore[arg-type]

    def test_timeout_zero_none_and_inf_mean_none_and_a_bad_value_raises(self):
        for none in (0, None, float("inf")):
            client = OpenWAClient(base_url="https://x", api_key="k", timeout=none)
            assert client._http._client.timeout == httpx.Timeout(None)
        client = OpenWAClient(base_url="https://x", api_key="k", timeout=2.5)
        assert client._http._client.timeout == httpx.Timeout(2.5)
        for bad in (-1, float("nan"), "30", True):
            with pytest.raises(ValueError, match="timeout"):
                OpenWAClient(base_url="https://x", api_key="k", timeout=bad)  # type: ignore[arg-type]

    def test_maps_503_to_service_unavailable(self):
        # The gateway answers 503 when the engine never confirmed an operation: a transport failure,
        # which is worth retrying, as a 429 is. It used to fall through to the base class while the
        # permanent 501 had a subclass of its own.
        backend = MockBackend()
        backend.on("GET", "/api/sessions/s1", 503, {
            "statusCode": 503, "message": "WhatsApp did not answer", "error": "Service Unavailable"
        })
        with pytest.raises(OpenWAServiceUnavailableError):
            make_client(backend).sessions.get("s1")

    @pytest.mark.parametrize(
        ("status", "cls"),
        [
            (401, OpenWAAuthError),
            (403, OpenWAForbiddenError),
            (404, OpenWANotFoundError),
            (409, OpenWAConflictError),
            (429, OpenWARateLimitError),
            (501, OpenWANotImplementedError),
            (503, OpenWAServiceUnavailableError),
            (400, OpenWAApiError),
            (500, OpenWAApiError),
            (502, OpenWAApiError),
        ],
    )
    def test_each_status_maps_to_its_own_error_class_with_status_body_and_kind(
        self, status: int, cls: type[OpenWAApiError]
    ) -> None:
        envelope = {"statusCode": status, "message": "x", "error": "E"}
        backend = MockBackend().on("GET", "/api/sessions", status=status, body=envelope)
        with pytest.raises(OpenWAApiError) as caught:
            make_client(backend).sessions.list()
        err = caught.value
        # The exact class, not isinstance: every one of them is also an OpenWAApiError.
        assert type(err) is cls
        assert err.status == status
        assert err.body == envelope
        assert err.error_kind == "E"
        assert "GET /api/sessions: x" in str(err)

    def test_an_error_body_that_is_not_json_is_kept_as_text(self) -> None:
        # A proxy in front of the gateway answers 502 with a page of its own.
        page = "<html>Bad Gateway</html>"
        transport = httpx.MockTransport(
            lambda _: httpx.Response(502, content=page.encode(), headers={"content-type": "text/html"})
        )
        client = OpenWAClient(base_url="https://x", api_key="k", transport=transport)
        with pytest.raises(OpenWAApiError) as caught:
            client.health.live()
        assert caught.value.status == 502
        assert caught.value.body == page
        assert page in str(caught.value)

    def test_a_validation_error_names_every_message(self) -> None:
        backend = MockBackend().on("POST", "/api/sessions", status=400, body={
            "statusCode": 400, "message": ["name must be a string", "name should not be empty"], "error": "Bad Request"
        })
        with pytest.raises(OpenWAApiError) as caught:
            make_client(backend).sessions.create({"name": ""})
        assert "name must be a string, name should not be empty" in str(caught.value)

    @pytest.mark.parametrize(
        "failure",
        [httpx.ConnectTimeout("t"), httpx.ReadTimeout("t"), httpx.WriteTimeout("t"), httpx.PoolTimeout("t")],
    )
    def test_a_transport_timeout_raises_openwa_timeout_error_with_the_configured_seconds(
        self, failure: httpx.TimeoutException
    ) -> None:
        def stall(_: httpx.Request) -> httpx.Response:
            raise failure

        for timeout, seconds in (
            (2.5, 2.5),
            ((1.0, 2.0, 3.0, 4.0), 4.0),  # the longest operation that has a limit
            (httpx.Timeout(10.0, connect=2.0), 10.0),
        ):
            client = OpenWAClient(base_url="https://x", api_key="k", timeout=timeout, transport=httpx.MockTransport(stall))
            # Both the JSON path and the binary path map it.
            for call in (client.sessions.list, lambda: client.messages.media("s", "c", "m")):
                with pytest.raises(OpenWATimeoutError) as caught:
                    call()
                assert caught.value.timeout == seconds
                assert caught.value.__cause__ is failure

    def test_a_remote_http_base_url_warns_and_a_local_or_https_one_does_not(self) -> None:
        with pytest.warns(UserWarning, match="insecure http://"):
            OpenWAClient(base_url="http://gateway.example", api_key="k")
        # Recorded rather than raised: the check swallows any exception, a warning turned into one included.
        with warnings.catch_warnings(record=True) as seen:
            warnings.simplefilter("always")
            for url in ("http://localhost:2785", "http://127.0.0.1:2785", "http://[::1]:2785", "https://gateway.example"):
                OpenWAClient(base_url=url, api_key="k")
        assert [str(w.message) for w in seen] == []

    def test_the_context_manager_closes_the_client(self) -> None:
        with OpenWAClient(base_url="https://x", api_key="k") as client:
            assert not client._http._client.is_closed
        assert client._http._client.is_closed

        closed = OpenWAClient(base_url="https://x", api_key="k")
        closed.close()
        assert closed._http._client.is_closed

    def test_exposes_all_resources(self):
        client = make_client(MockBackend())
        for r in ["sessions", "messages", "contacts", "groups", "webhooks", "chats", "status", "health", "search", "profile", "calls"]:
            assert hasattr(client, r)

    def test_path_validation_and_api_errors_strip_query_fragment_and_credentials(self) -> None:
        for bad_path in (
            "api/sessions?token=topsecret#frag",
            "https://u:p@evil.example/x?token=topsecret#frag",
            "/api/sessions/../secret?token=topsecret#frag",
        ):
            with pytest.raises(ValueError) as raised:
                build_url("https://api.example.com", bad_path)
            for secret in ("topsecret", "frag", "u:p"):
                assert secret not in str(raised.value)

        transport = httpx.MockTransport(
            lambda _: httpx.Response(400, json={"statusCode": 400, "message": "bad", "error": "Bad Request"})
        )
        client = OpenWAClient(base_url="https://api.example.com", api_key="k", transport=transport)
        with pytest.raises(OpenWAApiError) as caught:
            client.request("GET", "/api/sessions?token=topsecret#frag")
        assert "GET /api/sessions:" in str(caught.value)
        assert "topsecret" not in str(caught.value)
        assert "frag" not in str(caught.value)

    def test_timeout_and_transport_errors_redact_urls_credentials_and_proxy_schemes(self) -> None:
        raw_url = "https://proxyuser:proxypass@api.example.com/api/sessions?token=topsecret&q=private#frag"
        proxy_url = "socks5h://socksuser:sockspass@proxy.internal:1080/tunnel?auth=hidden#f"
        malformed_url = "http://baduser:p@ss@api.example.com:notaport/api/sessions?token=malformedsecret#badfrag"
        secrets = (
            "topsecret",
            "private",
            "proxyuser",
            "proxypass",
            "frag",
            "socksuser",
            "sockspass",
            "hidden",
            "baduser",
            "p@ss",
            "malformedsecret",
            "badfrag",
        )

        # TimeoutException with dirty request URL and message must not leak via __cause__ or __context__.
        def raise_dirty_timeout(req: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout(f"timed out via {proxy_url} for {raw_url}", request=req)

        timeout_client = OpenWAClient(
            base_url="https://proxyuser:proxypass@api.example.com",
            api_key="k",
            timeout=2.0,
            transport=httpx.MockTransport(raise_dirty_timeout),
        )
        with pytest.raises(OpenWATimeoutError) as caught_timeout:
            timeout_client.request("GET", "/api/sessions?token=topsecret#frag", query={"q": "private"})
        assert caught_timeout.value.__context__ is None
        cause = caught_timeout.value.__cause__
        assert isinstance(cause, httpx.ReadTimeout)
        for secret in secrets:
            assert secret not in str(cause)
            assert secret not in str(cause.request.url)
        assert str(cause.request.url) == "https://api.example.com/api/sessions"
        assert "socks5h://proxy.internal:1080/tunnel" in str(cause)

        # TransportError subclasses redact request.url and message URLs while keeping subclass type.
        for exc_cls in (httpx.ConnectError, httpx.ProxyError, httpx.RemoteProtocolError):
            def raise_dirty(req: httpx.Request, cls: type[httpx.TransportError] = exc_cls) -> httpx.Response:
                raise cls(f"failed via {proxy_url} for {raw_url} and {malformed_url}", request=req)

            client = OpenWAClient(
                base_url="https://proxyuser:proxypass@api.example.com",
                api_key="k",
                transport=httpx.MockTransport(raise_dirty),
            )
            with pytest.raises(exc_cls) as caught:
                client.request("GET", "/api/sessions?token=topsecret#frag", query={"q": "private"})
            assert type(caught.value) is exc_cls
            assert caught.value.__context__ is None
            for secret in secrets:
                assert secret not in str(caught.value)
                assert secret not in str(caught.value.request.url)
            assert str(caught.value.request.url) == "https://api.example.com/api/sessions"
            assert "socks5h://proxy.internal:1080/tunnel" in str(caught.value)
            assert "http://api.example.com:notaport/api/sessions" in str(caught.value)

        # Custom TransportError subclass with extra required ctor arg falls back safely to TransportError.
        class CustomTransportError(httpx.TransportError):
            def __init__(self, message: str, extra: int, *, request: httpx.Request | None = None) -> None:
                super().__init__(message, request=request)
                self.extra = extra

        custom_client = OpenWAClient(
            base_url="https://proxyuser:proxypass@api.example.com",
            api_key="k",
            transport=httpx.MockTransport(
                lambda req: (_ for _ in ()).throw(CustomTransportError(f"boom {raw_url}", 7, request=req))
            ),
        )
        with pytest.raises(httpx.TransportError) as caught_custom:
            custom_client.request("GET", "/api/sessions?token=topsecret#frag", query={"q": "private"})
        assert type(caught_custom.value) is httpx.TransportError
        assert "topsecret" not in str(caught_custom.value)
        assert str(caught_custom.value.request.url) == "https://api.example.com/api/sessions"

        # Clean TransportError preserves original exception identity.
        clean_err = httpx.ConnectError("connection refused", request=httpx.Request("GET", "https://api.example.com/api/sessions"))
        clean_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(lambda _: (_ for _ in ()).throw(clean_err)),
        )
        with pytest.raises(httpx.ConnectError) as caught_clean:
            clean_client.sessions.list()
        assert caught_clean.value is clean_err

        # DecodingError (a direct httpx.RequestError subclass) is also redacted.
        def raise_dirty_decoding(req: httpx.Request) -> httpx.Response:
            raise httpx.DecodingError(f"failed decoding via {proxy_url} for {raw_url}", request=req)

        decoding_client = OpenWAClient(
            base_url="https://proxyuser:proxypass@api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_dirty_decoding),
        )
        with pytest.raises(httpx.DecodingError) as caught_decoding:
            decoding_client.request("GET", "/api/sessions?token=topsecret#frag", query={"q": "private"})
        assert type(caught_decoding.value) is httpx.DecodingError
        assert caught_decoding.value.__cause__ is None
        assert caught_decoding.value.__context__ is None
        for secret in secrets:
            assert secret not in str(caught_decoding.value)
            assert secret not in str(caught_decoding.value.request.url)
        assert str(caught_decoding.value.request.url) == "https://api.example.com/api/sessions"
        assert "socks5h://proxy.internal:1080/tunnel" in str(caught_decoding.value)

        # Clean outer ConnectError wrapping a dirty __cause__ drops the dirty chain.
        def raise_dirty_cause(req: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("connection failed", request=req) from OSError(f"proxy {proxy_url} refused")

        cause_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_dirty_cause),
        )
        with pytest.raises(httpx.ConnectError) as caught_cause:
            cause_client.sessions.list()
        assert str(caught_cause.value) == "connection failed"
        assert caught_cause.value.__cause__ is None
        assert caught_cause.value.__context__ is None

        # Clean outer ConnectError with a dirty implicit __context__ drops the dirty chain.
        def raise_dirty_context(req: httpx.Request) -> httpx.Response:
            try:
                raise RuntimeError(f"proxy {proxy_url} failed")
            except RuntimeError:
                raise httpx.ConnectError("connection failed", request=req)

        context_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_dirty_context),
        )
        with pytest.raises(httpx.ConnectError) as caught_context:
            context_client.sessions.list()
        assert str(caught_context.value) == "connection failed"
        assert caught_context.value.__cause__ is None
        assert caught_context.value.__context__ is None

    def test_keeps_clean_cause_chain_when_only_request_url_is_redacted(self) -> None:
        orig_cause = OSError("[Errno 61] Connection refused")

        def raise_clean_cause(req: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("connection failed", request=req) from orig_cause

        client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_clean_cause),
        )
        with pytest.raises(httpx.ConnectError) as caught:
            client.request("GET", "/api/sessions", query={"limit": 5})
        assert type(caught.value) is httpx.ConnectError
        assert caught.value.__cause__ is orig_cause
        assert "limit" not in str(caught.value.request.url)

        # Clean implicit __context__ and __traceback__ are also kept when only the request URL is redacted.
        orig_ctx = ValueError("lookup failed")

        def raise_clean_context(req: httpx.Request) -> httpx.Response:
            try:
                raise orig_ctx
            except ValueError:
                raise httpx.ConnectError("connection failed", request=req)

        ctx_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_clean_context),
        )
        with pytest.raises(httpx.ConnectError) as caught_ctx:
            ctx_client.request("GET", "/api/sessions", query={"limit": 5})
        assert type(caught_ctx.value) is httpx.ConnectError
        assert caught_ctx.value.__context__ is orig_ctx
        assert caught_ctx.value.__suppress_context__ is False
        assert caught_ctx.value.__traceback__ is not None
        assert "limit" not in str(caught_ctx.value.request.url)

        # Generic non-RequestError transport exception with clean __cause__ keeps it when message is redacted.
        generic_cause = OSError("socket reset")

        def raise_clean_cause_generic(_req: httpx.Request) -> httpx.Response:
            raise RuntimeError("boom https://u:SECRET@proxy.local/a?k=1") from generic_cause

        generic_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_clean_cause_generic),
        )
        with pytest.raises(RuntimeError) as caught_generic:
            generic_client.sessions.list()
        assert "SECRET" not in str(caught_generic.value)
        assert caught_generic.value.__cause__ is generic_cause

    def test_redact_message_urls_handles_adjacent_and_nested_urls(self) -> None:
        assert _redact_message_urls("https://u:p@h/a,https://u2:p2@h2/b") == "https://h/a,https://h2/b"
        assert _redact_message_urls("https://u:p@h/a;https://u2:p2@h2/b") == "https://h/a;https://h2/b"
        assert _redact_message_urls("[https://u:p@h/a,https://u2:p2@h2/b]") == "[https://h/a,https://h2/b]"
        assert _redact_message_urls("http://http://u:p@h/a") == "http://http://h/a"
        assert _redact_message_urls("http://http://u:p@h/a?s=1") == "http://http://h/a"
        assert _redact_message_urls("https://h/proxy/https://u:p@t/b") == "https://h/proxy/https://t/b"
        assert _redact_message_urls("https://u:p@h/a?tokens=secret1,secret2") == "https://h/a"
        assert _redact_message_urls("https://u:p@h/a?next=https://u2:p2@h2/b&x=1") == "https://h/a"
        assert _redact_message_urls("https://u:p@h/a#https://u2:p2@h2/b") == "https://h/a"
        assert _redact_message_urls("http://[::1]:8080,https://u2:p2@h2/b") == "http://[::1]:8080,https://h2/b"

    def test_redact_message_urls_preserves_extended_query_and_embedded_separators(self) -> None:
        assert (
            _redact_message_urls("redirect http://host/api?limit=10&token=SECRET", "http://host/api?limit=10")
            == "redirect http://host/api"
        )
        assert (
            _redact_message_urls(
                "Invalid URI: https://u:p@my host:2785/api?limit=10&token=SECRET",
                "https://u:p@my host:2785/api?limit=10",
            )
            == "Invalid URI: https://my host:2785/api"
        )
        cases: list[tuple[str, tuple[str, ...]]] = [
            ("err http://u1:p1@h1/foo/://bar?secret=1", ("u1:p1", "secret=1")),
            ("err http://u1:p1@h1/foo/://u2:p2@h2/bar?secret=1", ("u1:p1", "u2:p2", "secret=1")),
            ("err https://://user:pw@host/a?secret=1", ("user:pw", "secret=1")),
            ("err http://123://user:pw@host/a?secret=1", ("user:pw", "secret=1")),
            ("proxy http://user:my_SECRET_pw://b@host/path?s=1 failed", ("my_SECRET_pw", "s=1", "user:")),
            ("proxy http://user:pw://b@host/path?s=1 failed", ("user:pw", "s=1")),
            ("https://u1:p1@h1/a,https://u2:p2@h2/b", ("u1:p1", "u2:p2")),
            ("http://http://u:p@h/a?s=1", ("u:p", "s=1")),
            ("https://h/a?tokens=s1,s2", ("tokens", "s1", "s2")),
        ]
        for text, forbidden in cases:
            out = _redact_message_urls(text)
            for secret in forbidden:
                assert secret not in out, f"{text!r} leaked {secret!r} in {out!r}"
        assert (
            _redact_message_urls("err http://h/api/sessions/s1/contacts/628123@c.us")
            == "err http://h/api/sessions/s1/contacts/628123@c.us"
        )

    def test_transport_sanitizer_checks_notes_root_exceptions_and_request_property(self) -> None:
        proxy_url = "socks5h://socksuser:sockspass@proxy.internal:1080/tunnel?auth=hidden#f"

        # Dirty __notes__ on root exception triggers reconstruction without copying dirty notes.
        def raise_root_notes(req: httpx.Request) -> httpx.Response:
            err = httpx.ConnectError("connection failed", request=req)
            setattr(err, "__notes__", [f"attempted via {proxy_url}"])
            raise err

        notes_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_root_notes),
        )
        with pytest.raises(httpx.ConnectError) as caught_notes:
            notes_client.sessions.list()
        assert str(caught_notes.value) == "connection failed"
        assert getattr(caught_notes.value, "__notes__", None) is None

        # Dirty __notes__ on a clean __cause__ drops the dirty chain.
        def raise_cause_notes(req: httpx.Request) -> httpx.Response:
            inner = OSError("dial refused")
            setattr(inner, "__notes__", [f"proxy {proxy_url}"])
            raise httpx.ConnectError("connection failed", request=req) from inner

        cause_notes_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_cause_notes),
        )
        with pytest.raises(httpx.ConnectError) as caught_cause_notes:
            cause_notes_client.sessions.list()
        assert caught_cause_notes.value.__cause__ is None

        # Dirty sub-exception in root.exceptions triggers reconstruction and drops sub-exceptions.
        class GroupedConnectError(httpx.ConnectError):
            def __init__(
                self,
                message: str,
                *,
                request: httpx.Request | None = None,
                exceptions: tuple[BaseException, ...] = (),
            ) -> None:
                super().__init__(message, request=request)
                if exceptions:
                    self.exceptions = exceptions

        def raise_root_group(req: httpx.Request) -> httpx.Response:
            raise GroupedConnectError(
                "all attempts failed",
                request=req,
                exceptions=(OSError(f"proxy {proxy_url} refused"),),
            )

        group_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_root_group),
        )
        with pytest.raises(httpx.ConnectError) as caught_group:
            group_client.sessions.list()
        assert str(caught_group.value) == "all attempts failed"
        assert getattr(caught_group.value, "exceptions", ()) == ()

        # Overridden .request property returning a dirty httpx.Request is redacted.
        dirty_req = httpx.Request("GET", "https://proxyuser:proxypass@api.example.com/api/sessions?token=topsecret#frag")

        class PropertyRequestError(httpx.ConnectError):
            def __init__(
                self,
                message: str,
                *,
                request: httpx.Request | None = None,
                override: httpx.Request | None = None,
            ) -> None:
                super().__init__(message, request=request)
                self._override = override

            @property
            def request(self) -> httpx.Request:
                if self._override is not None:
                    return self._override
                return super().request

            @request.setter
            def request(self, value: httpx.Request) -> None:
                self._request = value

        prop_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(
                lambda _: (_ for _ in ()).throw(PropertyRequestError("connection failed", override=dirty_req))
            ),
        )
        with pytest.raises(httpx.ConnectError) as caught_prop:
            prop_client.sessions.list()
        assert str(caught_prop.value.request.url) == "https://api.example.com/api/sessions"
        for secret in ("proxyuser", "proxypass", "topsecret", "frag"):
            assert secret not in str(caught_prop.value.request.url)

    def test_redact_delimiter_raw_urls_opaque_schemes_and_throwing_exceptions(self) -> None:
        # Delimiter-bearing raw_url suffixes and subpaths with additional delimiters.
        assert (
            _redact_message_urls("err http://host/api/items(1)?token=SECRET", "http://host/api/items(1)")
            == "err http://host/api/items(1)"
        )
        assert (
            _redact_message_urls("err http://host/api/items(1)/sub?token=SECRET", "http://host/api/items(1)")
            == "err http://host/api/items(1)/sub"
        )
        assert (
            _redact_message_urls("err http://u:SECRET@host/a(1)/b(2)?k=SECRET2", "http://u:SECRET@host/a(1)")
            == "err http://host/a(1)/b(2)"
        )
        assert (
            _redact_message_urls("http://u:p@example.com,https://u2:p2@h2/b?s=1")
            == "http://example.com,https://h2/b"
        )

        # Opaque, relative-path, and non-RFC-scheme strings containing "://".
        for raw, expected, forbidden in (
            ("mailto:foo://user:SECRET@evil.com/x?q=1", "mailto:foo://evil.com/x", ("user:SECRET", "q=1")),
            ("foo/bar://user:SECRET@evil.com/x?q=1", "foo/bar://evil.com/x", ("user:SECRET", "q=1")),
            ("bad_scheme://user:SECRET@evil.com/x?q=1", "bad_scheme://evil.com/x", ("user:SECRET", "q=1")),
            ("123://user:SECRET@evil.com/x?q=1", "123://evil.com/x", ("user:SECRET", "q=1")),
            ("foo_://u:LEAKME@proxy.local/a?k=1", "foo_://proxy.local/a", ("LEAKME", "k=1")),
        ):
            out = _redact_url(raw)
            assert out == expected
            for secret in forbidden:
                assert secret not in out

        # Subclass constructor raising ValueError falls back cleanly without leaking original dirty error on __context__.
        class ThrowingConnectError(httpx.ConnectError):
            def __init__(self, message: str, *, request: httpx.Request | None = None, allow: bool = False) -> None:
                if not allow:
                    raise ValueError("cannot reconstruct subclass")
                super().__init__(message, request=request)

        raw_url = "https://proxyuser:proxypass@api.example.com/api/sessions?token=topsecret#frag"
        throwing_client = OpenWAClient(
            base_url="https://proxyuser:proxypass@api.example.com",
            api_key="k",
            transport=httpx.MockTransport(
                lambda req: (_ for _ in ()).throw(ThrowingConnectError(f"boom {raw_url}", request=req, allow=True))
            ),
        )
        with pytest.raises(httpx.TransportError) as caught_throwing:
            throwing_client.request("GET", "/api/sessions?token=topsecret#frag")
        assert type(caught_throwing.value) is httpx.TransportError
        assert caught_throwing.value.__context__ is None
        assert caught_throwing.value.__cause__ is None
        assert "topsecret" not in str(caught_throwing.value)
        assert str(caught_throwing.value.request.url) == "https://api.example.com/api/sessions"

        # Custom TimeoutException subclass whose constructor fails falls back to httpx.TimeoutException.
        class ThrowingTimeoutError(httpx.TimeoutException):
            def __init__(self, message: str, *, request: httpx.Request | None = None, allow: bool = False) -> None:
                if not allow:
                    raise ValueError("cannot reconstruct timeout")
                super().__init__(message, request=request)

        timeout_client = OpenWAClient(
            base_url="https://proxyuser:proxypass@api.example.com",
            api_key="k",
            timeout=2.0,
            transport=httpx.MockTransport(
                lambda req: (_ for _ in ()).throw(ThrowingTimeoutError(f"timed out {raw_url}", request=req, allow=True))
            ),
        )
        with pytest.raises(OpenWATimeoutError) as caught_timeout:
            timeout_client.request("GET", "/api/sessions?token=topsecret#frag")
        assert type(caught_timeout.value.__cause__) is httpx.TimeoutException
        assert caught_timeout.value.__context__ is None
        assert "topsecret" not in str(caught_timeout.value.__cause__)

        # Failing __str__ on a note or chained cause is treated as dirty without crashing.
        class BrokenNote:
            def __str__(self) -> str:
                raise RuntimeError("broken note")

        def raise_broken_note(req: httpx.Request) -> httpx.Response:
            err = httpx.ConnectError("clean msg", request=req)
            setattr(err, "__notes__", [BrokenNote()])
            raise err

        note_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_broken_note),
        )
        with pytest.raises(httpx.ConnectError) as caught_broken_note:
            note_client.sessions.list()
        assert str(caught_broken_note.value) == "clean msg"
        assert getattr(caught_broken_note.value, "__notes__", None) is None

        class BrokenStrCause(Exception):
            def __str__(self) -> str:
                raise RuntimeError("broken cause str")

        def raise_broken_cause(req: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("clean msg", request=req) from BrokenStrCause()

        cause_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(raise_broken_cause),
        )
        with pytest.raises(httpx.ConnectError) as caught_broken_cause:
            cause_client.sessions.list()
        assert str(caught_broken_cause.value) == "clean msg"
        assert caught_broken_cause.value.__cause__ is None

    def test_redact_scheme_less_proto_rel_subdelims_c0_controls_and_non_request_errors(self) -> None:
        # Scheme-less ://, non-alpha schemes, protocol-relative, multi-slash, RFC 3986 sub-delims, C0 controls.
        for raw_msg, expected in (
            ("err ://user:SECRET@host/a?token=1", "err ://host/a"),
            ("err 123://user:SECRET@host/a?token=1", "err 123://host/a"),
            ("err foo_://user:SECRET@host/a?token=1", "err foo_://host/a"),
            ("err ://", "err ://"),
            ("//user:SECRET@api.example/v1?token=1#frag", "//api.example/v1"),
            (
                'parse "//user:secretpass@api.example:badport/api/sessions?token=SECRET": invalid port',
                'parse "//api.example:badport/api/sessions": invalid port',
            ),
            ("redirect //api.example/v1?token=SECRET#frag", "redirect //api.example/v1"),
            ("https:///user:SECRET@api.example/v1?token=1#frag", "https:///api.example/v1"),
            ("https://///user:SECRET@api.example:badport/v1?token=1", "https://///api.example:badport/v1"),
            ("https://u1:p1@h1/a,//u2:p2@h2/b?s=1", "https://h1/a,//h2/b"),
            ("// this is a comment ? keep @ keep", "// this is a comment ? keep @ keep"),
            ("//plain/path/628123@c.us", "//plain/path/628123@c.us"),
            ("err https://user:p(a)s's@api.example.com/v1?token=SECRET", "err https://api.example.com/v1"),
            ("err https://user:p)ss@api.example.com/v1?token=SECRET", "err https://api.example.com/v1"),
            ("err (https://user:p(a)s's@api.example.com/v1?token=SECRET)", "err (https://api.example.com/v1)"),
            ("err (https://user:p(a)s@api.example.com)", "err (https://api.example.com)"),
            ("err 'https://user:p(1)@api.example.com'", "err 'https://api.example.com'"),
            ("err (https://api.example.com)@after", "err (https://api.example.com)@after"),
            ("err 'https://api.example.com'@after", "err 'https://api.example.com'@after"),
            ("err https://u:SECRET@host/a\x01tail", "err https://host/a\x01tail"),
            ("err https://u:SECRET@host/a?k=1\x00tail", "err https://host/a\x00tail"),
        ):
            assert _redact_message_urls(raw_msg) == expected

        for raw, expected in (
            ("//user:SECRET@host:8080/p?k=1#f", "//host:8080/p"),
            ("//user:p@ss@host:badport/p?k=1", "//host:badport/p"),
            ("https:///user:SECRET@host/p?k=1#f", "https:///host/p"),
            ("https://///user:SECRET@host:badport/p?k=1", "https://///host:badport/p"),
        ):
            assert _redact_url(raw) == expected

        # C0 control terminates subpath lookahead in _replace_raw_url.
        assert (
            _redact_message_urls("err /a(1)/sub\x01other?keep=1", "/a(1)")
            == "err /a(1)/sub\x01other?keep=1"
        )

        # Repeated delimiter-bearing scheme-less raw_url strips trailing query (step-count scaling is checked in test_redaction_vectors.py).
        repeated = "/a(1)" * 4000 + "?token=SECRET"
        got_rep = _redact_message_urls(repeated, "/a(1)")
        assert "SECRET" not in got_rep
        assert got_rep == "/a(1)" * 4000

        # Subclass whose rebuilt __str__ or __notes__ stays dirty falls back to httpx.TransportError.
        class SelfLeakingStrError(httpx.ConnectError):
            def __str__(self) -> str:
                return f"{super().__str__()} via https://u:SECRET@proxy.local/p?k=1"

        leaking_str_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(
                lambda req: (_ for _ in ()).throw(SelfLeakingStrError("boom", request=req))
            ),
        )
        with pytest.raises(httpx.TransportError) as caught_self_leak:
            leaking_str_client.sessions.list()
        assert type(caught_self_leak.value) is httpx.TransportError
        assert "SECRET" not in str(caught_self_leak.value)

        class SelfLeakingNotesError(httpx.ConnectError):
            def __init__(self, message: str, *, request: httpx.Request | None = None) -> None:
                super().__init__(message, request=request)
                setattr(self, "__notes__", ["note https://u:SECRET@proxy.local/p?k=1"])

        leaking_notes_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(
                lambda req: (_ for _ in ()).throw(SelfLeakingNotesError("boom", request=req))
            ),
        )
        with pytest.raises(httpx.TransportError) as caught_self_notes:
            leaking_notes_client.sessions.list()
        assert type(caught_self_notes.value) is httpx.TransportError
        assert getattr(caught_self_notes.value, "__notes__", None) is None

        # Throwing __notes__, _request, and exceptions properties are treated as dirty without crashing.
        def _boom_notes(_self: BaseException) -> list[str]:
            raise RuntimeError("notes getter exploded")

        def _boom_exceptions(_self: BaseException) -> tuple[BaseException, ...]:
            raise RuntimeError("exceptions getter exploded")

        ThrowingAttrsError: type[httpx.ConnectError] = type(
            "ThrowingAttrsError",
            (httpx.ConnectError,),
            {"__notes__": property(_boom_notes), "exceptions": property(_boom_exceptions)},
        )

        throwing_attrs_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(
                lambda req: (_ for _ in ()).throw(ThrowingAttrsError("clean msg", request=req))
            ),
        )
        with pytest.raises(httpx.TransportError) as caught_throwing_attrs:
            throwing_attrs_client.sessions.list()
        assert type(caught_throwing_attrs.value) is httpx.TransportError
        assert str(caught_throwing_attrs.value) == "clean msg"

        def _boom_internal_req(_self: BaseException) -> httpx.Request | None:
            raise RuntimeError("_request getter exploded")

        def _noop_set_req(_self: BaseException, _value: httpx.Request | None) -> None:
            return None

        ThrowingInternalRequestError: type[httpx.ConnectError] = type(
            "ThrowingInternalRequestError",
            (httpx.ConnectError,),
            {"_request": property(_boom_internal_req, _noop_set_req)},
        )

        throwing_req_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(
                lambda req: (_ for _ in ()).throw(ThrowingInternalRequestError("clean msg", request=req))
            ),
        )
        with pytest.raises(httpx.TransportError) as caught_throwing_req:
            throwing_req_client.sessions.list()
        assert type(caught_throwing_req.value) is httpx.TransportError
        assert str(caught_throwing_req.value) == "clean msg"

        # Non-RequestError transport exceptions (StreamError, InvalidURL, OSError) are sanitized when dirty.
        secret_url = "https://u:SECRET@proxy.local:8080/p?token=TOPSECRET#frag"
        for exc_factory, expected_type in (
            (lambda: httpx.StreamError(f"stream failed {secret_url}"), httpx.StreamError),
            (lambda: httpx.InvalidURL(f"bad url {secret_url}"), httpx.InvalidURL),
            (lambda: OSError(f"os fail {secret_url}"), OSError),
        ):
            generic_client = OpenWAClient(
                base_url="https://api.example.com",
                api_key="k",
                transport=httpx.MockTransport(
                    lambda _req, make=exc_factory: (_ for _ in ()).throw(make())
                ),
            )
            with pytest.raises(expected_type) as caught_generic:
                generic_client.sessions.list()
            assert "SECRET" not in str(caught_generic.value)
            assert "TOPSECRET" not in str(caught_generic.value)
            assert "https://proxy.local:8080/p" in str(caught_generic.value)
            assert caught_generic.value.__context__ is None

        # Clean non-RequestError keeps its exact identity.
        clean_os_err = OSError("network unreachable")
        clean_generic_client = OpenWAClient(
            base_url="https://api.example.com",
            api_key="k",
            transport=httpx.MockTransport(lambda _req: (_ for _ in ()).throw(clean_os_err)),
        )
        with pytest.raises(OSError) as caught_clean_generic:
            clean_generic_client.sessions.list()
        assert caught_clean_generic.value is clean_os_err

    def test_transport_errors_strip_credential_headers_across_exception_graph(self) -> None:
        secret_key = "APIKEY-SECRET-123"
        proxy_secret = "PROXY-SECRET"
        trace_secret = "TRACE-SECRET"

        # Single-use generator for default_headers must be consumed once while recording credential names.
        def make_client(handler: Callable[[httpx.Request], httpx.Response], timeout: float = 30.0) -> OpenWAClient:
            header_gen = (pair for pair in [("X-Proxy-Auth", proxy_secret), ("X-Trace", trace_secret)])
            return OpenWAClient(
                base_url="https://api.example.com",
                api_key=secret_key,
                timeout=timeout,
                default_headers=header_gen,  # type: ignore[arg-type]
                transport=httpx.MockTransport(handler),
            )

        def assert_no_cred_headers(req: httpx.Request) -> None:
            for name in ("x-api-key", "x-proxy-auth", "x-trace"):
                assert name not in req.headers

        # Positive control: headers are sent on the wire before stripping on error.
        seen_headers: list[httpx.Headers] = []

        def ok_handler(req: httpx.Request) -> httpx.Response:
            seen_headers.append(req.headers.copy())
            return httpx.Response(200, json=[])

        make_client(ok_handler).sessions.list()
        assert seen_headers[0]["x-api-key"] == secret_key
        assert seen_headers[0]["x-proxy-auth"] == proxy_secret
        assert seen_headers[0]["x-trace"] == trace_secret

        # (1) ConnectError without query preserves identity and strips request + _request headers.
        thrown_no_query: list[httpx.ConnectError] = []

        def raise_no_query(req: httpx.Request) -> httpx.Response:
            err = httpx.ConnectError("refused", request=req)
            thrown_no_query.append(err)
            raise err

        with pytest.raises(httpx.ConnectError) as caught_no_query:
            make_client(raise_no_query).sessions.list()
        assert caught_no_query.value is thrown_no_query[0]
        assert_no_cred_headers(caught_no_query.value.request)
        assert caught_no_query.value._request is not None
        assert_no_cred_headers(caught_no_query.value._request)

        # (2) ConnectError with query rebuilds with clean URL and no credential headers.
        def raise_with_query(req: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("refused", request=req)

        with pytest.raises(httpx.ConnectError) as caught_query:
            make_client(raise_with_query).request("GET", "/api/sessions", query={"limit": 5})
        assert str(caught_query.value.request.url) == "https://api.example.com/api/sessions"
        assert_no_cred_headers(caught_query.value.request)

        # (3) ReadTimeout wraps sanitized cause in OpenWATimeoutError.__cause__ without credential headers.
        def raise_timeout(req: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("timed out", request=req)

        with pytest.raises(OpenWATimeoutError) as caught_timeout:
            make_client(raise_timeout, timeout=1.5).sessions.list()
        assert isinstance(caught_timeout.value.__cause__, httpx.ReadTimeout)
        assert_no_cred_headers(caught_timeout.value.__cause__.request)

        # (4) Clean-URL __cause__, __context__, and .exceptions carrying request/_request are all stripped.
        def raise_cause_with_req(req: httpx.Request) -> httpx.Response:
            clean_outer_req = httpx.Request("GET", "https://api.example.com/api/sessions")
            inner = httpx.ConnectError("inner", request=req)
            raise httpx.ConnectError("outer", request=clean_outer_req) from inner

        with pytest.raises(httpx.ConnectError) as caught_cause_req:
            make_client(raise_cause_with_req).sessions.list()
        assert caught_cause_req.value.__cause__ is not None
        assert_no_cred_headers(caught_cause_req.value.__cause__.request)  # type: ignore[attr-defined]

        def raise_context_with_req(req: httpx.Request) -> httpx.Response:
            clean_outer_req = httpx.Request("GET", "https://api.example.com/api/sessions")
            try:
                raise httpx.ConnectError("ctx", request=req)
            except httpx.ConnectError:
                raise httpx.ConnectError("outer", request=clean_outer_req)

        with pytest.raises(httpx.ConnectError) as caught_ctx_req:
            make_client(raise_context_with_req).sessions.list()
        assert caught_ctx_req.value.__context__ is not None
        assert_no_cred_headers(caught_ctx_req.value.__context__.request)  # type: ignore[attr-defined]

        class GroupWrapperError(Exception):
            def __init__(self, msg: str, exceptions: tuple[BaseException, ...]) -> None:
                super().__init__(msg)
                self.exceptions = exceptions

        def raise_group_with_req(req: httpx.Request) -> httpx.Response:
            sub = httpx.ConnectError("sub", request=req)
            outer = GroupWrapperError("group", (sub,))
            sub.__cause__ = outer  # Cycle to exercise cycle guard.
            raise outer

        with pytest.raises(GroupWrapperError) as caught_group_req:
            make_client(raise_group_with_req).sessions.list()
        assert_no_cred_headers(caught_group_req.value.exceptions[0].request)  # type: ignore[attr-defined]

        # (5) HTTPStatusError (non-RequestError) strips both .request and .response.request headers.
        def raise_status_error(req: httpx.Request) -> httpx.Response:
            resp_req = httpx.Request("GET", req.url, headers=req.headers.copy())
            resp = httpx.Response(502, request=resp_req)
            raise httpx.HTTPStatusError("bad gateway", request=req, response=resp)

        with pytest.raises(httpx.HTTPStatusError) as caught_status:
            make_client(raise_status_error).sessions.list()
        assert_no_cred_headers(caught_status.value.request)
        assert_no_cred_headers(caught_status.value.response.request)

        # (6) RequestError with _request=None does not raise RuntimeError during graph stripping.
        def raise_unset_request(_req: httpx.Request) -> httpx.Response:
            raise httpx.RequestError("no request attached")

        with pytest.raises(httpx.RequestError) as caught_unset:
            make_client(raise_unset_request).sessions.list()
        assert str(caught_unset.value) == "no request attached"


# ── Messages (the critical send-text fix) ──────────────────────────


class TestMessages:
    @pytest.mark.parametrize("key", [None, "!", "~", "a", "a" * 255])
    def test_send_methods_forward_keys_without_changing_json(self, key: str | None) -> None:
        backend = MockBackend().on("POST", "/messages/", body={"messageId": "m", "timestamp": 1})
        client = make_client(backend)
        text: SendTextRequest = {"chatId": "a@c.us", "text": "hello", "quotedMessageId": "q"}
        media: SendMediaRequest = {"chatId": "a@c.us", "url": "https://media/image", "caption": "image"}
        audio: SendAudioRequest = {"chatId": "a@c.us", "url": "https://media/audio", "ptt": True}
        location: SendLocationRequest = {"chatId": "a@c.us", "latitude": -6.2, "longitude": 106.8}
        contact: SendContactRequest = {"chatId": "a@c.us", "contactName": "A", "contactNumber": "628"}
        template: SendTemplateRequest = {"chatId": "a@c.us", "templateId": "t", "vars": {}}
        poll: SendPollRequest = {"chatId": "a@c.us", "name": "Q", "options": ["A", "B"]}
        reply: ReplyMessageRequest = {"chatId": "a@c.us", "quotedMessageId": "q", "text": "reply"}
        click: ClickButtonRequest = {"chatId": "a@c.us", "messageId": "p", "buttonId": "yes", "text": "Yes"}
        album: SendAlbumRequest = {"chatId": "a@c.us", "items": [{"url": "https://media/1"}, {"url": "https://media/2"}]}
        forward: ForwardMessageRequest = {"fromChatId": "a@c.us", "toChatId": "b@c.us", "messageId": "m"}

        client.messages.send_text("s", text, idempotency_key=key)
        client.messages.send_image("s", media, idempotency_key=key)
        client.messages.send_video("s", media, idempotency_key=key)
        client.messages.send_audio("s", audio, idempotency_key=key)
        client.messages.send_document("s", media, idempotency_key=key)
        client.messages.send_sticker("s", media, idempotency_key=key)
        client.messages.send_location("s", location, idempotency_key=key)
        client.messages.send_contact("s", contact, idempotency_key=key)
        client.messages.send_template("s", template, idempotency_key=key)
        client.messages.send_poll("s", poll, idempotency_key=key)
        client.messages.reply("s", reply, idempotency_key=key)
        client.messages.click_button("s", click, idempotency_key=key)
        client.messages.forward("s", forward, idempotency_key=key)
        client.messages.send_album("s", album, idempotency_key=key)

        expected = [
            ("send-text", text), ("send-image", media), ("send-video", media), ("send-audio", audio),
            ("send-document", media), ("send-sticker", media), ("send-location", location),
            ("send-contact", contact), ("send-template", template), ("send-poll", poll),
            ("reply", reply), ("click-button", click), ("forward", forward), ("send-album", album),
        ]
        assert len(backend.calls) == len(expected)
        for call, (segment, body) in zip(backend.calls, expected):
            assert call.method == "POST"
            assert call.url == f"http://localhost:2785/api/sessions/s/messages/{segment}"
            assert call.body == body
            if key is None:
                assert "idempotency-key" not in call.headers
            else:
                assert call.headers["idempotency-key"] == key

    def test_send_album_returns_the_album(self) -> None:
        answer = {"albumId": "A1", "messages": [{"messageId": "m1", "timestamp": 1}]}
        backend = MockBackend().on("POST", "/send-album", body=answer)
        body: SendAlbumRequest = {"chatId": "a@c.us", "items": [{"url": "u1", "caption": "one"}, {"url": "u2"}]}

        assert make_client(backend).messages.send_album("s", body) == answer
        assert backend.calls[0].url.endswith("/api/sessions/s/messages/send-album")
        assert backend.calls[0].body == body

    def test_send_keys_stay_local_to_each_request(self) -> None:
        backend = MockBackend().on("POST", "/send-text", body={"messageId": "m", "timestamp": 1})
        client = make_client(backend)
        body: SendTextRequest = {"chatId": "a@c.us", "text": "hello"}
        client.messages.send_text("s", body, idempotency_key="first-key")
        client.messages.send_text("s", body, idempotency_key="second-key")
        client.messages.send_text("s", body)
        assert [call.headers.get("idempotency-key") for call in backend.calls] == ["first-key", "second-key", None]
        assert all(call.body == body for call in backend.calls)

    def test_send_key_overrides_default_header_without_changing_defaults(self) -> None:
        backend = MockBackend().on("POST", "/send-text", body={"messageId": "m", "timestamp": 1})
        defaults = {"iDeMpOtEnCy-KeY": "default-key", "X-Trace": "trace"}
        client = OpenWAClient(
            base_url="http://localhost:2785", api_key="owa_k1_test",
            default_headers=defaults, transport=backend.as_transport(),
        )
        body: SendTextRequest = {"chatId": "a@c.us", "text": "hello"}
        client.messages.send_text("s", body, idempotency_key="request-key")
        assert backend.last_call.headers["idempotency-key"] == "request-key"
        assert backend.last_call.headers["x-trace"] == "trace"
        client.messages.send_text("s", body)
        assert backend.last_call.headers["idempotency-key"] == "default-key"
        assert defaults == {"iDeMpOtEnCy-KeY": "default-key", "X-Trace": "trace"}

    @pytest.mark.parametrize("key", ["", " ", "contains space", "key\n", "\u00e9", "a\x7fb", "a" * 256])
    def test_invalid_send_keys_are_refused_before_transport(self, key: str) -> None:
        backend = MockBackend()
        client = make_client(backend)
        with pytest.raises(ValueError, match="1-255 visible ASCII"):
            client.messages.send_text("s", {"chatId": "a@c.us", "text": "hello"}, idempotency_key=key)
        assert backend.calls == []

    def test_send_text_uses_send_text_path(self):
        backend = MockBackend().on("POST", "/send-text", body={"messageId": "m1", "timestamp": 1})
        make_client(backend).messages.send_text("s1", {"chatId": "a@c.us", "text": "hi"})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s1/messages/send-text"
        assert backend.last_call.body == {"chatId": "a@c.us", "text": "hi"}

    def test_send_text_forwards_mentions_verbatim(self):
        backend = MockBackend().on("POST", "/send-text", body={"messageId": "m1", "timestamp": 1})
        make_client(backend).messages.send_text("s1", {"chatId": "g@g.us", "text": "hi @628123", "mentions": ["628123@c.us"]})
        assert backend.last_call.body == {"chatId": "g@g.us", "text": "hi @628123", "mentions": ["628123@c.us"]}

    def test_send_interactive_uses_dedicated_path(self):
        backend = MockBackend().on("POST", "/send-interactive", body={"messageId": "m2", "timestamp": 2})
        body: SendInteractiveRequest = {"chatId": "a@c.us", "text": "Confirm?", "buttons": [{"type": "quick_reply", "id": "yes", "text": "Yes"}]}
        result = make_client(backend).messages.send_interactive("s1", body)
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s1/messages/send-interactive"
        assert backend.last_call.body == body
        assert result["messageId"] == "m2"

    def test_send_poll_uses_send_poll_path(self):
        backend = MockBackend().on("POST", "/send-poll", body={"messageId": "m2", "timestamp": 2})
        res = make_client(backend).messages.send_poll("s1", {
            "chatId": "a@c.us", "name": "Where?", "options": ["Park", "Beach"], "allowMultipleAnswers": True,
        })
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s1/messages/send-poll"
        assert backend.last_call.body == {
            "chatId": "a@c.us", "name": "Where?", "options": ["Park", "Beach"], "allowMultipleAnswers": True,
        }
        assert res["messageId"] == "m2"

    @pytest.mark.parametrize("method,segment", [
        ("send_image", "send-image"),
        ("send_video", "send-video"),
        ("send_audio", "send-audio"),
        ("send_document", "send-document"),
        ("send_sticker", "send-sticker"),
    ])
    def test_media_segments(self, method, segment):
        backend = MockBackend().on("POST", f"/{segment}", body={"messageId": "m", "timestamp": 2})
        fn = getattr(make_client(backend).messages, method)
        fn("s", {"chatId": "a@c.us", "url": "u"})
        assert f"/messages/{segment}" in backend.last_call.url

    def test_send_location_contact_template(self):
        backend = MockBackend()
        backend.on("POST", "/send-location", body={"messageId": "m", "timestamp": 1})
        backend.on("POST", "/send-contact", body={"messageId": "m", "timestamp": 1})
        backend.on("POST", "/send-template", body={"messageId": "m", "timestamp": 1})
        client = make_client(backend)
        client.messages.send_location("s", {"chatId": "a@c.us", "latitude": -6.2, "longitude": 106.8})
        assert "/messages/send-location" in backend.last_call.url
        client.messages.send_contact("s", {"chatId": "a@c.us", "contactName": "A", "contactNumber": "628"})
        assert "/messages/send-contact" in backend.last_call.url
        # Server DTO field is `vars` (NOT `variables`); body forwarded verbatim.
        client.messages.send_template("s", {"chatId": "a@c.us", "templateId": "t", "vars": {"name": "Sam"}})
        assert "/messages/send-template" in backend.last_call.url
        assert backend.last_call.body == {"chatId": "a@c.us", "templateId": "t", "vars": {"name": "Sam"}}

    def test_send_template_accepts_template_name(self):
        backend = MockBackend().on("POST", "/send-template", body={"messageId": "m", "timestamp": 1})
        make_client(backend).messages.send_template("s", {"chatId": "a@c.us", "templateName": "welcome"})
        assert backend.last_call.body == {"chatId": "a@c.us", "templateName": "welcome"}

    def test_list_returns_messages_total_wrapper(self):
        backend = MockBackend().on("GET", "/messages", body={"messages": [{"id": "1"}], "total": 1})
        res = make_client(backend).messages.list("s")
        assert res["total"] == 1
        assert len(res["messages"]) == 1

    def test_quoted_message_id_reaches_the_body_on_every_send(self):
        # Asserted on the BODY, not the URL: a URL assertion cannot see a dropped key, and dropping
        # one is exactly how a client ends up 400ing while its four siblings work.
        backend = MockBackend()
        for route in ("send-text", "send-image", "send-location", "send-contact", "send-poll"):
            backend.on("POST", f"/{route}", body={"messageId": "m", "timestamp": 1})
        client = make_client(backend)

        client.messages.send_text("s", {"chatId": "a@c.us", "text": "hi", "quotedMessageId": "q1"})
        client.messages.send_image("s", {"chatId": "a@c.us", "url": "http://u", "quotedMessageId": "q1"})
        client.messages.send_location(
            "s", {"chatId": "a@c.us", "latitude": 1, "longitude": 2, "quotedMessageId": "q1"}
        )
        client.messages.send_contact(
            "s", {"chatId": "a@c.us", "contactName": "A", "contactNumber": "628", "quotedMessageId": "q1"}
        )
        client.messages.send_poll(
            "s", {"chatId": "a@c.us", "name": "Q", "options": ["a", "b"], "quotedMessageId": "q1"}
        )

        for call in backend.calls[-5:]:
            assert call.body["quotedMessageId"] == "q1", call.url

    def test_ordinary_send_carries_no_quote_key(self):
        # Known-negative control: without it an implementation that always emitted the key — as null,
        # which some clients drop and others send — would satisfy the assertion above.
        backend = MockBackend().on("POST", "/send-image", body={"messageId": "m", "timestamp": 1})
        make_client(backend).messages.send_image("s", {"chatId": "a@c.us", "url": "http://u"})
        assert "quotedMessageId" not in backend.calls[-1].body

    def test_reply_forwardReactDelete(self):
        backend = MockBackend()
        backend.on("POST", "/reply", body={"messageId": "m", "timestamp": 1})
        backend.on("POST", "/forward", body={"messageId": "m", "timestamp": 1})
        backend.on("POST", "/react", body={"success": True})
        backend.on("POST", "/delete", body={"success": True})
        client = make_client(backend)
        client.messages.reply("s", {"chatId": "a@c.us", "quotedMessageId": "q", "text": "r"})
        client.messages.forward("s", {"fromChatId": "a@c.us", "toChatId": "b@c.us", "messageId": "m"})
        client.messages.react("s", {"chatId": "a@c.us", "messageId": "m", "emoji": "👍"})
        client.messages.delete("s", {"chatId": "a@c.us", "messageId": "m"})
        assert "/messages/reply" in backend.calls[-4].url
        assert "/messages/forward" in backend.calls[-3].url
        assert "/messages/react" in backend.calls[-2].url
        assert "/messages/delete" in backend.calls[-1].url

    def test_edit_message(self):
        backend = MockBackend().on("POST", "/messages/edit", body={"messageId": "m1", "timestamp": 3})
        res = make_client(backend).messages.edit_message("s1", {"chatId": "a@c.us", "messageId": "m1", "body": "edited"})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s1/messages/edit"
        assert backend.last_call.body == {"chatId": "a@c.us", "messageId": "m1", "body": "edited"}
        assert res["messageId"] == "m1"

    def test_history_and_reactions_path(self):
        backend = MockBackend()
        backend.on("GET", "/history", body=[])
        backend.on("GET", "/reactions", body=[])
        backend.on("GET", "/receipts", body={"delivery": [], "read": [], "played": []})
        client = make_client(backend)
        client.messages.history("s", "a@c.us", {"limit": 5})
        assert "/messages/a@c.us/history" in backend.calls[-1].url
        assert "limit=5" in backend.calls[-1].url
        client.messages.reactions("s", "a@c.us", "m1")
        assert "/messages/a@c.us/m1/reactions" in backend.calls[-1].url
        client.messages.receipts("s", "a@c.us", "m1")
        assert "/messages/a@c.us/m1/receipts" in backend.calls[-1].url

    def test_history_boolean_query_serializes_lowercase(self):
        # Server reads `includeMedia === 'true'`; Python str(True) == 'True' would be ignored.
        backend = MockBackend().on("GET", "/history", body=[])
        make_client(backend).messages.history("s", "a@c.us", {"limit": 5, "includeMedia": True, "deep": False})
        url = backend.last_call.url
        assert "includeMedia=true" in url
        assert "deep=false" in url

    def test_bulk_and_batch_status(self):
        backend = MockBackend()
        backend.on("POST", "/send-bulk", body={
            "batchId": "b", "status": "queued", "totalMessages": 1,
            "estimatedCompletionTime": "t", "statusUrl": "/u",
        })
        backend.on("GET", "/batch/b", body={
            "batchId": "b", "status": "done",
            "progress": {"total": 1, "sent": 1, "failed": 0, "pending": 0, "cancelled": 0},
            "results": [], "startedAt": "s", "completedAt": "c",
        })
        backend.on("POST", "/cancel", body={
            "batchId": "b", "status": "cancelled",
            "progress": {"total": 1, "sent": 0, "failed": 0, "pending": 0, "cancelled": 1},
        })
        client = make_client(backend)
        client.messages.send_bulk("s", {"messages": [{"chatId": "a@c.us", "type": "text", "content": {"text": "x"}}]})
        assert "/messages/send-bulk" in backend.calls[-1].url
        status = client.messages.batch_status("s", "b")
        assert status["progress"]["sent"] == 1
        assert "/messages/batch/b" in backend.calls[-1].url
        cancelled = client.messages.cancel_batch("s", "b")
        assert cancelled["status"] == "cancelled"
        assert "/messages/batch/b/cancel" in backend.calls[-1].url
        assert backend.calls[-1].method == "POST"

    def test_cancel_batch_is_typed_as_the_cancel_response(self):
        # The cancel route sends no results, so typing it as BatchStatusResponse (results required)
        # lets a caller read a key that is never there.
        assert get_type_hints(MessagesResource.cancel_batch)["return"] is BatchCancelResponse


# ── Sessions ───────────────────────────────────────────────────────


class TestSessions:
    def test_lifecycle_paths(self):
        backend = MockBackend()
        backend.on("GET", "/api/sessions", body=[])
        backend.on("GET", "/sessions/s1", body={"id": "s1", "name": "n", "status": "ready"})
        backend.on("POST", "/api/sessions", body={"id": "s1", "name": "n", "status": "created"})
        backend.on("DELETE", "/sessions/s1", status=204)
        backend.on("POST", "/start", body={"id": "s1", "status": "initializing"})
        backend.on("POST", "/stop", body={"id": "s1", "status": "disconnected"})
        backend.on("POST", "/logout", body={"id": "s1", "status": "disconnected"})
        backend.on("POST", "/force-kill", body={"id": "s1", "status": "disconnected"})
        client = make_client(backend)
        client.sessions.list()
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions"
        client.sessions.get("s1")
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s1"
        client.sessions.create({"name": "n"})
        assert backend.calls[-1].body == {"name": "n"}
        client.sessions.start("s1")
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s1/start"
        client.sessions.start("s1", relink=True)
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s1/start?relink=true"
        client.sessions.start("s1", relink=False)
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s1/start?relink=false"
        # The mock answers any path under the generic /api/sessions prefix, so only the URL proves
        # stop did not land on logout (which unlinks the device).
        client.sessions.stop("s1")
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s1/stop"
        client.sessions.logout("s1")
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s1/logout"
        client.sessions.force_kill("s1")
        assert "/sessions/s1/force-kill" in backend.calls[-1].url
        client.sessions.delete("s1")
        assert backend.calls[-1].method == "DELETE"

    # 0 turns the limit off and None follows the server again, so neither may be lost on the way out or back.
    @pytest.mark.parametrize("value", [3000, 0, None])
    def test_update_config_sends_and_reads_the_pacing_limits(self, value: int | None) -> None:
        backend = MockBackend()
        limits = {"minGapMs": value, "maxPerHour": value}
        backend.on("PATCH", "/sessions/s1/config", body=limits)
        config = make_client(backend).sessions.update_config("s1", {"minGapMs": value, "maxPerHour": value})
        assert backend.calls[-1].body == limits
        assert (config["minGapMs"], config["maxPerHour"]) == (value, value)

    def test_qr_pairing_stats(self):
        backend = MockBackend()
        backend.on("GET", "/qr", body={"qrCode": "data:image/png;base64,xxx", "status": "qr_ready"})
        backend.on("POST", "/pairing-code", body={"pairingCode": "ABCD1234", "status": "qr_ready"})
        backend.on("GET", "/stats/overview", body={"total": 1, "active": 1, "ready": 1, "disconnected": 0, "byStatus": {"ready": 1}})
        client = make_client(backend)
        client.sessions.get_qr_code("s1")
        assert "/sessions/s1/qr" in backend.calls[-1].url
        client.sessions.request_pairing_code("s1", {"phoneNumber": "628123456789"})
        assert backend.calls[-1].body == {"phoneNumber": "628123456789"}
        client.sessions.stats()
        assert "/sessions/stats/overview" in backend.calls[-1].url

    def test_set_online_presence(self):
        backend = MockBackend()
        backend.on("PUT", "/presence", body={"success": True})
        client = make_client(backend)
        client.sessions.set_online_presence("s1", {"available": False})
        # The account's own presence: no chat id in the path and no /subscribe suffix.
        assert backend.calls[-1].method == "PUT"
        assert backend.calls[-1].url.endswith("/sessions/s1/presence")
        assert backend.calls[-1].body == {"available": False}


# ── Groups, Contacts, Webhooks, Chats, Health ──────────────────────


class TestGroups:
    def test_list_get_create(self):
        backend = MockBackend()
        backend.on("GET", "/groups", body=[])
        backend.on("GET", "/groups/g1@g.us", body={"id": "g1@g.us", "subject": "G", "participants": []})
        backend.on("POST", "/groups", body={"id": "g1@g.us", "subject": "G", "participants": []})
        client = make_client(backend)
        client.groups.list("s")
        client.groups.get("s", "g1@g.us")
        assert "/groups/g1@g.us" in backend.calls[-1].url
        client.groups.create("s", {"name": "G", "participants": ["a@c.us"]})
        assert backend.calls[-1].body == {"name": "G", "participants": ["a@c.us"]}

    def test_participant_ops(self):
        backend = MockBackend()
        backend.on("POST", "/participants", body={"success": True})
        backend.on("DELETE", "/participants", body={"success": True})
        backend.on("POST", "/promote", body={"success": True})
        backend.on("POST", "/demote", body={"success": True})
        client = make_client(backend)
        client.groups.add_participants("s", "g", ["a@c.us", "b@c.us"])
        assert backend.calls[-1].body == {"participants": ["a@c.us", "b@c.us"]}
        assert backend.calls[-1].method == "POST"
        client.groups.remove_participants("s", "g", ["a@c.us"])
        assert backend.calls[-1].method == "DELETE"
        client.groups.promote_participants("s", "g", ["a@c.us"])
        assert "/promote" in backend.calls[-1].url
        client.groups.demote_participants("s", "g", ["a@c.us"])
        assert "/demote" in backend.calls[-1].url

    def test_subject_description_invite(self):
        backend = MockBackend()
        backend.on("PUT", "/subject", body={"success": True})
        backend.on("PUT", "/description", body={"success": True})
        backend.on("POST", "/leave", body={"success": True})
        backend.on("GET", "/invite-code", body={"inviteCode": "c", "inviteLink": "l"})
        backend.on("POST", "/revoke", body={"inviteCode": "c2", "inviteLink": "l2"})
        client = make_client(backend)
        client.groups.set_subject("s", "g", "New")
        assert backend.calls[-1].body == {"subject": "New"}
        assert backend.calls[-1].method == "PUT"
        client.groups.set_description("s", "g", "desc")
        assert backend.calls[-1].body == {"description": "desc"}
        client.groups.leave("s", "g")
        client.groups.invite_code("s", "g")
        client.groups.revoke_invite_code("s", "g")
        assert "/revoke" in backend.calls[-1].url

    def test_set_member_label(self):
        backend = MockBackend().on("PUT", "/member-label", body={"success": True})
        make_client(backend).groups.set_member_label("s", "g@g.us", "Site A")
        assert backend.last_call.method == "PUT"
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/groups/g@g.us/member-label"
        assert backend.last_call.body == {"label": "Site A"}


    def test_join_group(self):
        backend = MockBackend().on("POST", "/groups/join", body={"success": True, "groupId": "g1@g.us"})
        res = make_client(backend).groups.join_group("s", {"inviteCode": "ABCxyz"})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/groups/join"
        assert backend.last_call.body == {"inviteCode": "ABCxyz"}
        assert res["groupId"] == "g1@g.us"

    def test_group_settings_get_and_update(self):
        backend = MockBackend()
        backend.on("GET", "/settings", body={"announce": True, "locked": False, "ephemeralSeconds": 604800})
        backend.on("PUT", "/settings", body={"success": True, "message": "Group settings updated"})
        client = make_client(backend)
        settings = client.groups.get_group_settings("s", "g1@g.us")
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s/groups/g1@g.us/settings"
        assert settings["announce"] is True
        assert settings["ephemeralSeconds"] == 604800
        res = client.groups.update_group_settings("s", "g1@g.us", {"announce": False, "ephemeralSeconds": 0})
        assert backend.calls[-1].method == "PUT"
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s/groups/g1@g.us/settings"
        assert backend.calls[-1].body == {"announce": False, "ephemeralSeconds": 0}
        assert res["success"] is True


class TestProfile:
    def test_set_profile_name_and_status(self):
        backend = MockBackend()
        backend.on("PUT", "/profile/name", body={"success": True, "message": "Profile name updated"})
        backend.on("PUT", "/profile/status", body={"success": True, "message": "Profile status updated"})
        client = make_client(backend)
        client.profile.set_profile_name("s", {"name": "My Business"})
        assert backend.calls[-1].method == "PUT"
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s/profile/name"
        assert backend.calls[-1].body == {"name": "My Business"}
        # An empty status clears the about text; the body is forwarded verbatim.
        client.profile.set_profile_status("s", {"status": ""})
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s/profile/status"
        assert backend.calls[-1].body == {"status": ""}

    def test_set_profile_picture_url_and_base64(self):
        backend = MockBackend().on("PUT", "/profile/picture", body={"success": True, "message": "Profile picture updated"})
        client = make_client(backend)
        client.profile.set_profile_picture("s", {"url": "https://example.com/avatar.jpg"})
        assert backend.calls[-1].method == "PUT"
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s/profile/picture"
        assert backend.calls[-1].body == {"url": "https://example.com/avatar.jpg"}
        client.profile.set_profile_picture("s", {"base64": "aGVsbG8=", "mimetype": "image/jpeg"})
        assert backend.calls[-1].body == {"base64": "aGVsbG8=", "mimetype": "image/jpeg"}

    def test_delete_profile_picture(self):
        backend = MockBackend().on("DELETE", "/profile/picture", body={"success": True, "message": "Profile picture removed"})
        client = make_client(backend)
        client.profile.delete_profile_picture("s")
        assert backend.calls[-1].method == "DELETE"
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s/profile/picture"
        assert backend.calls[-1].body is None


class TestMedia:
    def test_conversion_status(self):
        backend = MockBackend().on("GET", "/media/convert", body={"available": True})
        res = make_client(backend).media.conversion_status("s")
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/media/convert"
        assert res["available"] is True

    def test_convert_voice(self):
        backend = MockBackend().on(
            "POST", "/media/convert/voice", body={"base64": "T2dnUw==", "mimetype": "audio/ogg; codecs=opus", "bytes": 8}
        )
        res = make_client(backend).media.convert_voice("s", base64="SUQz")
        assert backend.last_call.method == "POST"
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/media/convert/voice"
        # Only the field that was given: a blank one reads as supplied-but-empty.
        assert backend.last_call.body == {"base64": "SUQz"}
        assert res["mimetype"] == "audio/ogg; codecs=opus"

    def test_convert_video_with_url(self):
        backend = MockBackend().on(
            "POST", "/media/convert/video", body={"base64": "AAAA", "mimetype": "video/mp4", "bytes": 4}
        )
        make_client(backend).media.convert_video("s", url="https://example.com/c.mov")
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/media/convert/video"
        assert backend.last_call.body == {"url": "https://example.com/c.mov"}


class TestCalls:
    def test_reject_call(self):
        backend = MockBackend().on("POST", "/reject", body={"success": True})
        res = make_client(backend).calls.reject_call("s", "CALL1")
        assert backend.last_call.method == "POST"
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/calls/CALL1/reject"
        assert backend.last_call.body is None  # no request body
        assert res["success"] is True

    def test_reject_call_404_maps_to_not_found(self):
        backend = MockBackend().on("POST", "/reject", status=404, body={
            "statusCode": 404, "message": "Call not found or no longer ringing", "error": "Not Found"
        })
        with pytest.raises(OpenWANotFoundError):
            make_client(backend).calls.reject_call("s", "CALL1")


class TestContacts:
    def test_paths(self):
        backend = MockBackend()
        backend.on("GET", "/contacts", body=[])
        backend.on("GET", "/contacts/a@c.us", body={"id": "a@c.us"})
        backend.on("GET", "/check/628123", body={"number": "628123", "exists": True, "whatsappId": "628123@c.us"})
        backend.on("GET", "/profile-picture", body={"url": "http://p"})
        backend.on("GET", "/phone", body={"contactId": "x@lid", "phone": "628123"})
        client = make_client(backend)
        client.contacts.list("s", {"limit": 10})
        assert "limit=10" in backend.calls[-1].url
        client.contacts.get("s", "a@c.us")
        client.contacts.check("s", "628123")
        assert "/check/628123" in backend.calls[-1].url
        client.contacts.profile_picture("s", "a@c.us")
        client.contacts.phone("s", "x@lid")

    def test_lid_gets_the_number_route_and_a_null_lid_comes_through(self):
        backend = MockBackend().on("GET", "/lid", body={"number": "628123", "lid": None})
        client = make_client(backend)
        res = client.contacts.lid("s", "628123")
        call = backend.calls[-1]
        assert call.method == "GET"
        assert "/api/sessions/s/contacts/628123/lid" in call.url
        assert res["lid"] is None

    def test_block_unblock(self):
        backend = MockBackend()
        backend.on("POST", "/block", body={"success": True})
        backend.on("DELETE", "/block", body={"success": True})
        client = make_client(backend)
        client.contacts.block("s", "a@c.us")
        assert backend.calls[-1].method == "POST"
        client.contacts.unblock("s", "a@c.us")
        assert backend.calls[-1].method == "DELETE"

    def test_list_blocked_gets_session_wide_route(self):
        backend = MockBackend().on("GET", "/contacts/blocked", body=["a@c.us", "b@c.us"])
        client = make_client(backend)
        res = client.contacts.list_blocked("s")
        call = backend.calls[-1]
        assert call.method == "GET"
        # Session-wide: no contact id in the path, and not the /contacts list route.
        assert call.url.endswith("/api/sessions/s/contacts/blocked")
        assert call.body is None
        assert res == ["a@c.us", "b@c.us"]

    def test_profile_pictures_batch_resolves_ids_query(self):
        backend = MockBackend().on("GET", "/contacts/profile-pictures", body={
            "pictures": {"a@c.us": "http://p/a", "b@c.us": None}
        })
        res = make_client(backend).contacts.profile_pictures("s", ["a@c.us", "b@c.us"])
        assert backend.last_call.method == "GET"
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/contacts/profile-pictures?ids=a%40c.us%2Cb%40c.us"
        assert res["pictures"] == {"a@c.us": "http://p/a", "b@c.us": None}


class TestWebhooks:
    def test_delivery_event_excludes_the_subscription_wildcard(self):
        # "*" only matches a subscription; a delivery names one concrete event, or "test".
        assert set(get_args(WebhookEvent)) == set(get_args(WebhookDeliveryEvent)) | {"*"}
        delivery: WebhookDelivery = {
            "event": "*",  # type: ignore[typeddict-item]
            "timestamp": "2026-02-02T10:00:00.000Z",
            "sessionId": "s1",
            "idempotencyKey": "k",
            "deliveryId": "dlv_1",
            "data": {},
        }
        assert delivery["event"] == "*"

    def test_crud_test(self):
        wh = {"id": "w1", "sessionId": "s", "url": "u", "events": ["*"], "active": True, "createdAt": "", "updatedAt": ""}
        backend = MockBackend()
        backend.on("GET", "/webhooks", body=[wh])
        backend.on("GET", "/webhooks/w1", body=wh)
        backend.on("POST", "/webhooks", body=wh)
        backend.on("PUT", "/webhooks/w1", body={**wh, "active": False})
        backend.on("DELETE", "/webhooks/w1", status=204)
        backend.on("POST", "/test", body={"success": True})
        client = make_client(backend)
        client.webhooks.list("s")
        client.webhooks.get("s", "w1")
        # Server DTO field is `retryCount` (NOT `retries`); body forwarded verbatim.
        client.webhooks.create("s", {"url": "u", "events": ["*"], "retryCount": 5})
        assert backend.calls[-1].body == {"url": "u", "events": ["*"], "retryCount": 5}
        client.webhooks.update("s", "w1", {"active": False})
        assert backend.calls[-1].method == "PUT"
        client.webhooks.delete("s", "w1")
        client.webhooks.test("s", "w1")
        assert "/webhooks/w1/test" in backend.calls[-1].url

    def test_create_forwards_polymorphic_filter_values_verbatim(self):
        backend = MockBackend().on("POST", "/webhooks", body={"id": "w1"})
        # Annotated, not inferred: an unannotated literal widens to dict[str, list[object]] and the
        # call below then proves nothing about the declared filter shape — which is the whole point
        # of a test named "forwards polymorphic filter values verbatim".
        filters: WebhookFilters = {
            "conditions": [
                {"field": "sender", "operator": "is", "value": ["123@c.us"]},
                {"field": "body", "operator": "contains", "value": "invoice", "caseSensitive": True},
                {"field": "isGroup", "operator": "is", "value": False},
            ]
        }
        make_client(backend).webhooks.create("s", {"url": "u", "events": ["message.received"], "filters": filters})
        assert backend.last_call.body == {"url": "u", "events": ["message.received"], "filters": filters}

    def test_redrive_delivery_failures_posts_the_filter_or_an_empty_body(self):
        result = {"redriven": 1, "delivered": 1, "enqueued": 0, "failed": 0, "skipped": 0, "remaining": 0}
        backend = MockBackend().on("POST", "/api/webhooks/delivery-failures/redrive", body=result)
        client = make_client(backend)
        assert client.webhooks.redrive_delivery_failures({"sessionId": "s", "limit": 10}) == result
        assert backend.last_call.method == "POST"
        # The mock route is a substring match, so the full URL is what pins the path suffix.
        assert backend.last_call.url == "http://localhost:2785/api/webhooks/delivery-failures/redrive"
        assert backend.last_call.body == {"sessionId": "s", "limit": 10}
        client.webhooks.redrive_delivery_failures()
        assert backend.last_call.body == {}

    def test_redrive_delivery_failures_keeps_an_explicit_empty_ids_list(self):
        # The gateway reads ids: [] as "replay nothing" and an omitted ids as "replay up to 100 rows".
        result = {"redriven": 0, "delivered": 0, "enqueued": 0, "failed": 0, "skipped": 0, "remaining": 3}
        backend = MockBackend().on("POST", "/api/webhooks/delivery-failures/redrive", body=result)
        make_client(backend).webhooks.redrive_delivery_failures({"ids": []})
        assert backend.last_call.body == {"ids": []}


class TestStatus:
    def test_send_image_video_forward_nested_media_body(self):
        backend = MockBackend()
        backend.on("POST", "/status/send-image", body={"statusId": "s1"})
        backend.on("POST", "/status/send-video", body={"statusId": "s2"})
        backend.on("POST", "/status/send-voice", body={"statusId": "s3"})
        client = make_client(backend)
        # Server requires a nested {image|video:{...}} body, not flat media fields,
        # plus a required recipients list.
        client.status.send_image("s", {"image": {"url": "http://img"}, "recipients": ["a@c.us"], "caption": "hi"})
        assert backend.calls[-1].body == {"image": {"url": "http://img"}, "recipients": ["a@c.us"], "caption": "hi"}
        client.status.send_video("s", {"video": {"url": "http://vid"}, "recipients": ["a@c.us"]})
        assert backend.calls[-1].body == {"video": {"url": "http://vid"}, "recipients": ["a@c.us"]}
        # A voice status takes an `audio` wrapper and carries no caption — WhatsApp has nowhere to
        # render one on a status voice note.
        client.status.send_voice("s", {"audio": {"base64": "T2dnUw=="}, "recipients": ["a@c.us"]})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/status/send-voice"
        assert backend.calls[-1].body == {"audio": {"base64": "T2dnUw=="}, "recipients": ["a@c.us"]}

    def test_vote_poll_posts_option_texts(self):
        backend = MockBackend().on("POST", "/messages/vote-poll", body={"success": True})
        make_client(backend).messages.vote_poll("s", {"chatId": "c1", "pollMessageId": "p1", "options": ["Pizza"]})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/messages/vote-poll"
        assert backend.last_call.body == {"chatId": "c1", "pollMessageId": "p1", "options": ["Pizza"]}

    def test_star_posts_the_boolean_through(self):
        backend = MockBackend().on("POST", "/messages/star", body={"success": True})
        make_client(backend).messages.star("s", {"chatId": "c1", "messageId": "m1", "star": False})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/messages/star"
        assert backend.last_call.body == {"chatId": "c1", "messageId": "m1", "star": False}

    def test_pin_and_unpin_post_to_their_routes(self):
        backend = MockBackend().on("POST", "/messages/pin", body={"success": True})
        backend.on("POST", "/messages/unpin", body={"success": True})
        client = make_client(backend)
        client.messages.pin("s", {"chatId": "c1", "messageId": "m1", "durationSeconds": 604800})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/messages/pin"
        assert backend.last_call.method == "POST"
        client.messages.unpin("s", {"chatId": "c1", "messageId": "m1"})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/messages/unpin"

    def test_message_media_fetches_archived_bytes(self):
        backend = MockBackend()
        backend.fallback = lambda _: httpx.Response(200, content=b"PNG_BYTES", headers={"content-type": "image/png"})
        res = make_client(backend).messages.media("s", "c1", "m1")
        assert backend.last_call.method == "GET"
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/messages/c1/m1/media"
        assert res == {"data": b"PNG_BYTES", "contentType": "image/png"}

    def test_store_media_posts_to_the_media_route_of_the_message(self):
        stored = {"mimetype": "image/jpeg", "sizeBytes": 48213, "fetched": True}
        backend = MockBackend().on("POST", "/messages/c1/m1/media", body=stored)
        res = make_client(backend).messages.store_media("s", "c1", "m1")
        assert backend.last_call.method == "POST"
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/messages/c1/m1/media"
        assert backend.last_call.body is None
        assert res == stored

    def test_media_fetches_stored_status_bytes(self):
        backend = MockBackend()
        backend.fallback = lambda _: httpx.Response(200, content=b"PNG_BYTES", headers={"content-type": "image/png"})
        res = make_client(backend).status.media("s", "w1")
        assert backend.last_call.method == "GET"
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/status/w1/media"
        assert res == {"data": b"PNG_BYTES", "contentType": "image/png"}

    def test_media_404_maps_to_not_found_error(self):
        backend = MockBackend()
        backend.fallback = lambda _: httpx.Response(
            404, content=b'{"statusCode": 404, "message": "Status media not found or expired"}'
        )
        with pytest.raises(OpenWANotFoundError):
            make_client(backend).status.media("s", "w1")


class TestChatsAndHealth:
    def test_chats_preserve_optional_last_message_type(self):
        backend = MockBackend().on("GET", "/chats", body=[
            {"id": "photo@c.us", "lastMessageType": "image"}, {"id": "empty@c.us"},
        ])
        chats = make_client(backend).chats.list("s")
        assert chats[0]["lastMessageType"] == "image"
        assert "lastMessageType" not in chats[1]

    def test_chats_keep_false_apart_from_an_omitted_last_message_from_me(self):
        backend = MockBackend().on("GET", "/chats", body=[
            {"id": "own@c.us", "lastMessageFromMe": True},
            {"id": "theirs@c.us", "lastMessageFromMe": False},
            {"id": "empty@c.us"},
        ])
        chats = make_client(backend).chats.list("s")
        assert chats[0]["lastMessageFromMe"] is True
        assert chats[1]["lastMessageFromMe"] is False
        assert "lastMessageFromMe" not in chats[2]

    def test_chats_preserve_optional_phone_of_a_privacy_id_chat(self):
        backend = MockBackend().on("GET", "/chats", body=[
            {"id": "262813461250072@lid", "name": "", "phone": "15550006666"},
            {"id": "15550001111@c.us", "name": "Alice"},
        ])
        chats = make_client(backend).chats.list("s")
        assert chats[0]["phone"] == "15550006666"
        assert chats[0]["name"] == ""
        assert "phone" not in chats[1]

    def test_chats(self):
        backend = MockBackend()
        backend.on("GET", "/chats", body=[])
        backend.on("POST", "/read", body={"success": True})
        backend.on("POST", "/unread", body={"success": True})
        backend.on("POST", "/delete", body={"success": True})
        backend.on("POST", "/typing", body={"success": True})
        client = make_client(backend)
        client.chats.list("s")
        client.chats.mark_read("s", {"chatId": "a@c.us"})
        assert "/chats/read" in backend.calls[-1].url
        client.chats.mark_unread("s", {"chatId": "a@c.us"})
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s/chats/unread"
        client.chats.delete("s", {"chatId": "a@c.us"})
        assert backend.calls[-1].url == "http://localhost:2785/api/sessions/s/chats/delete"
        client.chats.send_state("s", {"chatId": "a@c.us", "state": "typing"})
        assert "/chats/typing" in backend.calls[-1].url

    def test_chats_clear_messages(self):
        backend = MockBackend().on("DELETE", "/messages", body={"success": True})
        make_client(backend).chats.clear_messages("s", "a@c.us")
        assert backend.last_call.method == "DELETE"
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/chats/a@c.us/messages"

    def test_groups_picture(self):
        backend = MockBackend().on("GET", "/picture", body={"url": "https://x/p.jpg"})
        backend.on("PUT", "/picture", body={"success": True})
        backend.on("DELETE", "/picture", body={"success": True})
        client = make_client(backend)
        assert client.groups.get_picture("s", "g@g.us") == {"url": "https://x/p.jpg"}
        client.groups.set_picture("s", "g@g.us", {"url": "https://x/new.jpg"})
        assert backend.last_call.method == "PUT"
        client.groups.delete_picture("s", "g@g.us")
        assert backend.last_call.method == "DELETE"
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/groups/g@g.us/picture"

    def test_contacts_addressbook(self):
        backend = MockBackend().on("PUT", "/contacts/", body={"success": True})
        backend.on("DELETE", "/contacts/", body={"success": True})
        client = make_client(backend)
        client.contacts.upsert("s", "a@c.us", {"firstName": "Ada"})
        assert backend.last_call.method == "PUT"
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/contacts/a@c.us"
        client.contacts.delete("s", "a@c.us")
        assert backend.last_call.method == "DELETE"

    def test_chats_archive(self):
        backend = MockBackend().on("POST", "/chats/archive", body={"success": True})
        make_client(backend).chats.archive("s", {"chatId": "a@c.us", "archive": True})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/chats/archive"
        assert backend.last_call.body == {"chatId": "a@c.us", "archive": True}

    def test_chats_pin(self):
        backend = MockBackend().on("POST", "/chats/pin", body={"success": True})
        make_client(backend).chats.pin("s", {"chatId": "a@c.us", "pin": True})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/chats/pin"
        assert backend.last_call.body == {"chatId": "a@c.us", "pin": True}

    def test_chats_pin_reports_refusal(self):
        backend = MockBackend().on("POST", "/chats/pin", body={"success": False})
        assert make_client(backend).chats.pin("s", {"chatId": "a@c.us", "pin": True}) == {"success": False}

    def test_chats_mute_sends_epoch_milliseconds_unchanged(self):
        # The value must arrive as the exact millisecond number given. A client that divided by 1000
        # would still get a 200 back; the wrong unit is only visible on the wire.
        backend = MockBackend().on("POST", "/chats/mute", body={"success": True})
        make_client(backend).chats.mute("s", {"chatId": "a@c.us", "muteUntil": 1893456000000})
        assert backend.last_call.url == "http://localhost:2785/api/sessions/s/chats/mute"
        assert backend.last_call.body == {"chatId": "a@c.us", "muteUntil": 1893456000000}

    def test_chats_mute_sends_explicit_null_to_unmute(self):
        # None is the unmute signal and is NOT the same as omitting the key, which the route rejects.
        backend = MockBackend().on("POST", "/chats/mute", body={"success": True})
        make_client(backend).chats.mute("s", {"chatId": "a@c.us", "muteUntil": None})
        assert backend.last_call.body == {"chatId": "a@c.us", "muteUntil": None}
        assert "muteUntil" in backend.last_call.body

    def test_health_and_auth(self):
        backend = MockBackend()
        backend.on("GET", "/api/health", body={"status": "ok", "version": "0.7.2"})
        backend.on("GET", "/live", body={"status": "ok"})
        # The full path, so it outranks the shorter /api/health prefix it contains.
        ready = {"status": "ok", "details": {"mainDatabase": {"status": "up"}, "dataDatabase": {"status": "up"}}}
        backend.on("GET", "/api/health/ready", body=ready)
        backend.on("POST", "/validate", body={"valid": True, "role": "admin"})
        client = make_client(backend)
        client.health.check()
        assert backend.calls[-1].url == "http://localhost:2785/api/health"
        client.health.live()
        assert backend.calls[-1].url == "http://localhost:2785/api/health/live"
        assert client.health.ready()["details"]["mainDatabase"]["status"] == "up"
        client.auth()
        assert backend.calls[-1].method == "POST"
        assert "/auth/validate" in backend.calls[-1].url

    def test_health_ready_response_requires_details(self):
        # The readiness route always sends details, on the 200 and on the 503.
        assert HealthReadyResponse.__required_keys__ == frozenset({"status", "details"})

    def test_auth_validate_response_carries_scoped(self):
        assert "scoped" in AuthValidateResponse.__optional_keys__


class TestLabelsChannelsCatalog:
    def test_labels(self):
        backend = MockBackend()
        backend.on("GET", "/labels", body=[{"id": "l1", "name": "VIP"}])
        backend.on("GET", "/labels/l1", body={"id": "l1", "name": "VIP"})
        backend.on("GET", "/labels/chat/a@c.us", body=[{"id": "l1", "name": "VIP"}])
        backend.on("POST", "/labels/chat/a@c.us", body={"success": True})
        backend.on("DELETE", "/labels/chat/a@c.us/l1", body={"success": True})
        client = make_client(backend)
        client.labels.list("s")
        assert "/sessions/s/labels" in backend.calls[-1].url
        client.labels.get("s", "l1")
        client.labels.for_chat("s", "a@c.us")
        client.labels.add_to_chat("s", "a@c.us", {"labelId": "l1"})
        assert backend.calls[-1].method == "POST"
        assert backend.calls[-1].body == {"labelId": "l1"}
        client.labels.remove_from_chat("s", "a@c.us", "l1")
        assert backend.calls[-1].method == "DELETE"

    def test_channels(self):
        backend = MockBackend()
        backend.on("GET", "/channels", body=[{"id": "123@newsletter", "name": "News"}])
        backend.on("GET", "/channels/123@newsletter", body={"id": "123@newsletter", "name": "News"})
        backend.on("GET", "/channels/123@newsletter/messages", body=[])
        backend.on("POST", "/channels/subscribe", body={"id": "123@newsletter", "name": "News"})
        backend.on("DELETE", "/channels/123@newsletter", body={"success": True})
        client = make_client(backend)
        client.channels.list("s")
        assert "/sessions/s/channels" in backend.calls[-1].url
        client.channels.get("s", "123@newsletter")
        client.channels.messages("s", "123@newsletter", {"limit": 10})
        assert "limit=10" in backend.calls[-1].url
        client.channels.subscribe("s", {"inviteCode": "ABCxyz"})
        assert backend.calls[-1].method == "POST"
        assert backend.calls[-1].body == {"inviteCode": "ABCxyz"}
        client.channels.unsubscribe("s", "123@newsletter")
        assert backend.calls[-1].method == "DELETE"

    def test_catalog(self):
        backend = MockBackend()
        backend.on("GET", "/catalog", body={"id": "c1", "name": "My Shop", "productCount": 5, "url": "http://shop"})
        backend.on("GET", "/catalog/products", body={
            "products": [{"id": "p1", "name": "Widget"}],
            "pagination": {"page": 1, "limit": 20, "total": 1, "totalPages": 1},
        })
        backend.on("GET", "/catalog/products/p1", body={"id": "p1", "name": "Widget"})
        backend.on("POST", "/messages/send-product", body={"messageId": "m", "timestamp": 1})
        client = make_client(backend)
        client.catalog.info("s")
        assert "/sessions/s/catalog" in backend.calls[-1].url
        page = client.catalog.products("s", {"page": 1, "limit": 20})
        assert page["pagination"]["total"] == 1
        assert "page=1" in backend.calls[-1].url
        client.catalog.product("s", "p1")
        client.catalog.send_product("s", {"chatId": "a@c.us", "productId": "p1", "body": "x"})
        assert "/messages/send-product" in backend.calls[-1].url
        assert backend.calls[-1].body == {"chatId": "a@c.us", "productId": "p1", "body": "x"}

    def test_catalog_crud(self):
        backend = MockBackend()
        backend.on("POST", "/catalog/products", body={"id": "p1"})
        backend.on("PUT", "/catalog/products/p1", body={"id": "p1"})
        backend.on("DELETE", "/catalog/products/p1", body=None)
        client = make_client(backend)
        client.catalog.create_product("s", {"name": "Mug", "price": 120, "currency": "MAD", "imagesBase64": ["aGVsbG8="]})
        assert backend.calls[-1].method == "POST"
        assert backend.calls[-1].body["price"] == 120
        client.catalog.update_product("s", "p1", {"name": "Mug", "price": 150, "currency": "MAD", "imagesBase64": ["aGVsbG8="]})
        assert backend.calls[-1].method == "PUT"
        assert backend.calls[-1].body["price"] == 150
        client.catalog.delete_product("s", "p1")
        assert backend.calls[-1].method == "DELETE"
        assert backend.calls[-1].url.endswith("/catalog/products/p1")

    def test_catalog_reads_return_none_on_an_empty_body(self):
        # The gateway answers 200 with an empty body when there is no catalog or no such product.
        backend = MockBackend().on("GET", "/catalog", body=None)
        client = make_client(backend)
        assert client.catalog.info("s") is None
        assert client.catalog.product("s", "p1") is None
        # Read the annotation as written: evaluating `X | None` needs Python 3.10, and CI runs 3.9.
        for method in (CatalogResource.info, CatalogResource.product):
            assert method.__annotations__["return"].endswith("| None")

    def test_templates_crud(self):
        tpl = {"id": "t1", "sessionId": "s", "name": "welcome", "body": "Hi {{name}}", "createdAt": "", "updatedAt": ""}
        backend = MockBackend()
        backend.on("GET", "/templates/t1", body=tpl)
        backend.on("GET", "/templates", body=[tpl])
        backend.on("POST", "/templates", body=tpl)
        backend.on("PUT", "/templates/t1", body={**tpl, "body": "Hello {{name}}"})
        backend.on("DELETE", "/templates/t1", status=204)
        client = make_client(backend)
        client.templates.list("s")
        assert "/api/sessions/s/templates" in backend.last_call.url
        client.templates.get("s", "t1")
        assert backend.last_call.url.endswith("/api/sessions/s/templates/t1")
        client.templates.create("s", {"name": "welcome", "body": "Hi {{name}}"})
        assert backend.last_call.method == "POST"
        assert backend.last_call.body == {"name": "welcome", "body": "Hi {{name}}"}
        client.templates.update("s", "t1", {"body": "Hello {{name}}"})
        assert backend.last_call.method == "PUT"
        assert backend.last_call.body == {"body": "Hello {{name}}"}
        client.templates.delete("s", "t1")
        assert backend.last_call.method == "DELETE"

    def test_client_exposes_all_resources(self):
        client = make_client(MockBackend())
        for r in ["sessions", "messages", "contacts", "groups", "webhooks", "chats", "status", "health", "labels", "channels", "catalog", "templates", "search", "profile", "calls"]:
            assert hasattr(client, r)


# ── Search ─────────────────────────────────────────────────────────


class TestSearch:
    def test_search_minimal_required_q(self):
        backend = MockBackend().on("GET", "/api/search", body={
            "hits": [], "total": 0, "tookMs": 3, "provider": "builtin-fts",
        })
        res = make_client(backend).search.search({"q": "hello"})
        assert res["total"] == 0
        assert res["provider"] == "builtin-fts"
        assert backend.last_call.url == "http://localhost:2785/api/search?q=hello"

    def test_search_forwards_all_optional_filters(self):
        backend = MockBackend().on("GET", "/api/search", body={
            "hits": [], "total": 0, "tookMs": 1, "provider": "builtin-fts",
        })
        make_client(backend).search.search({
            "q": "invoice",
            "match": "contains",
            "sessionId": "s1",
            "chatId": "628123@c.us",
            "direction": "incoming",
            "type": "text",
            "from": "628123456789@c.us",
            "dateFrom": 1720000000000,
            "dateTo": 1720100000000,
            "limit": 20,
            "offset": 40,
        })
        url = backend.last_call.url
        assert url.startswith("http://localhost:2785/api/search?")
        assert "q=invoice" in url
        assert "match=contains" in url
        assert "sessionId=s1" in url
        assert "chatId=628123%40c.us" in url  # @ percent-encoded in query
        assert "direction=incoming" in url
        assert "type=text" in url
        assert "from=628123456789%40c.us" in url
        assert "dateFrom=1720000000000" in url
        assert "dateTo=1720100000000" in url
        assert "limit=20" in url
        assert "offset=40" in url

    def test_search_returns_hits_shape(self):
        hit = {
            "messageId": "m1", "waMessageId": "wam1", "sessionId": "s1",
            "chatId": "628123@c.us", "body": "please send the invoice",
            "snippet": "please send the <mark>invoice</mark>", "timestamp": 1720000000,
            "type": "text", "direction": "incoming", "from": "628123456789@c.us",
            "score": 0.42,
        }
        backend = MockBackend().on("GET", "/api/search", body={
            "hits": [hit], "total": 1, "tookMs": 7, "provider": "builtin-fts",
        })
        res = make_client(backend).search.search({"q": "invoice"})
        assert res["total"] == 1
        assert res["hits"][0]["messageId"] == "m1"
        assert res["hits"][0]["snippet"] == "please send the <mark>invoice</mark>"
        assert res["hits"][0]["score"] == 0.42
        assert res["hits"][0]["direction"] == "incoming"

    def test_search_none_values_skipped_in_query(self):
        # Asserted against build_url, which is where the omission actually happens, rather than by
        # routing `sessionId: None` through the typed resource. The contract has sessionId optional
        # but NOT nullable (openapi.json: required false, type string, no nullable), so the
        # TypedDict is right to demand a str and the old call was sending a payload the gateway
        # would reject. Testing the mechanism at its owner keeps the regression covered without
        # anything having to lie about the type.
        backend = MockBackend().on("GET", "/api/search", body={
            "hits": [], "total": 0, "tookMs": 0, "provider": "builtin-fts",
        })
        make_client(backend).search.search({"q": "x", "limit": 5})
        url = backend.last_call.url
        assert "q=x" in url
        assert "limit=5" in url
        assert "sessionId" not in url


class TestGroupMembershipRequests:
    def test_list_approve_reject(self):
        backend = MockBackend()
        backend.on("GET", "/membership-requests", body=[{"participantId": "a@c.us", "method": "invite_link"}])
        backend.on("POST", "/membership-requests/approve", body={"success": True, "message": "ok", "results": []})
        backend.on("POST", "/membership-requests/reject", body={"success": True, "message": "ok", "results": []})
        client = make_client(backend)

        pending = client.groups.get_membership_requests("s", "g1@g.us")
        assert backend.calls[-1].method == "GET"
        assert backend.calls[-1].url.endswith("/groups/g1@g.us/membership-requests")
        assert pending[0]["participantId"] == "a@c.us"

        client.groups.approve_membership_requests("s", "g1@g.us", ["a@c.us"])
        assert backend.calls[-1].url.endswith("/membership-requests/approve")
        assert backend.calls[-1].body == {"participants": ["a@c.us"]}

        # Omitting the list means "every pending request": an empty body, not a null participants key.
        client.groups.reject_membership_requests("s", "g1@g.us")
        assert backend.calls[-1].url.endswith("/membership-requests/reject")
        assert backend.calls[-1].body == {}


class TestCallLink:
    def test_create_link(self):
        backend = MockBackend()
        backend.on("POST", "/calls/link", body={"link": "https://call.whatsapp.com/video/AbC"})
        client = make_client(backend)
        res = client.calls.create_link("s", {"type": "video", "startTime": 1800000000000})
        assert backend.calls[-1].method == "POST"
        assert backend.calls[-1].url.endswith("/sessions/s/calls/link")
        assert backend.calls[-1].body == {"type": "video", "startTime": 1800000000000}
        assert res["link"] == "https://call.whatsapp.com/video/AbC"

    def test_a_fractional_start_time_is_a_type_error(self):
        # The gateway refuses a fraction with 400, so startTime is typed int. mypy reports the float on the
        # call below and the ignore silences it; warn_unused_ignores fails the run if the type goes back to float.
        backend = MockBackend()
        backend.on("POST", "/calls/link", body={"link": "https://call.whatsapp.com/video/AbC"})
        client = make_client(backend)
        client.calls.create_link("s", {"type": "video", "startTime": 1800000000000.5})  # type: ignore[typeddict-item]
        assert backend.calls[-1].body == {"type": "video", "startTime": 1800000000000.5}


class TestChannelAdminOwnership:
    def test_demote_and_transfer(self):
        backend = MockBackend()
        backend.on("POST", "/admins/demote", body={"success": True})
        backend.on("POST", "/owner/transfer", body={"success": True})
        client = make_client(backend)

        client.channels.demote_admin("s", "c@newsletter", {"userId": "a@c.us"})
        assert backend.calls[-1].url.endswith("/channels/c@newsletter/admins/demote")
        assert backend.calls[-1].body == {"userId": "a@c.us"}

        client.channels.transfer_ownership("s", "c@newsletter", {"newOwnerId": "b@c.us"})
        assert backend.calls[-1].url.endswith("/channels/c@newsletter/owner/transfer")
        assert backend.calls[-1].body == {"newOwnerId": "b@c.us"}


# Twelve routes no other test calls. Each row is written from the contract (openapi.json: verb, path,
# query and request-body keys), not read off the client, so a changed verb or a renamed body key fails here.
_BASE = "http://localhost:2785"
_UNTESTED_ROUTES: list[tuple[str, Callable[[OpenWAClient], object], str, str, object]] = [
    ("sessions.get_config", lambda c: c.sessions.get_config("s1"), "GET", f"{_BASE}/api/sessions/s1/config", None),
    (
        "sessions.update_config",
        lambda c: c.sessions.update_config(
            "s1", {"autoRejectCalls": True, "maxReconnectAttempts": None, "reconnectBaseDelay": 2000}
        ),
        "PATCH",
        f"{_BASE}/api/sessions/s1/config",
        {"autoRejectCalls": True, "maxReconnectAttempts": None, "reconnectBaseDelay": 2000},
    ),
    ("sessions.get_proxy", lambda c: c.sessions.get_proxy("s1"), "GET", f"{_BASE}/api/sessions/s1/proxy", None),
    (
        "sessions.update_proxy",
        lambda c: c.sessions.update_proxy("s1", {"proxyUrl": None}),
        "PATCH",
        f"{_BASE}/api/sessions/s1/proxy",
        {"proxyUrl": None},
    ),
    (
        "webhooks.list_all",
        lambda c: c.webhooks.list_all({"limit": 5, "offset": 10}),
        "GET",
        f"{_BASE}/api/webhooks?limit=5&offset=10",
        None,
    ),
    (
        "webhooks.delivery_failures",
        lambda c: c.webhooks.delivery_failures({"sessionId": "s1", "limit": 5, "offset": 10}),
        "GET",
        f"{_BASE}/api/webhooks/delivery-failures?sessionId=s1&limit=5&offset=10",
        None,
    ),
    (
        "chats.subscribe_presence",
        lambda c: c.chats.subscribe_presence("s1", {"chatId": "a@c.us"}),
        "POST",
        f"{_BASE}/api/sessions/s1/presence/subscribe",
        {"chatId": "a@c.us"},
    ),
    (
        "chats.get_presence",
        lambda c: c.chats.get_presence("s1", "a@c.us"),
        "GET",
        f"{_BASE}/api/sessions/s1/presence/a@c.us",
        None,
    ),
    (
        "status.from_contact",
        lambda c: c.status.from_contact("s1", "a@c.us"),
        "GET",
        f"{_BASE}/api/sessions/s1/status/a@c.us",
        None,
    ),
    ("labels.chats", lambda c: c.labels.chats("s1", "l1"), "GET", f"{_BASE}/api/sessions/s1/labels/l1/chats", None),
    (
        "groups.join_info",
        lambda c: c.groups.join_info("s1", "INVITE"),
        "GET",
        f"{_BASE}/api/sessions/s1/groups/join-info?code=INVITE",
        None,
    ),
    (
        "messages.click_button",
        lambda c: c.messages.click_button(
            "s1", {"chatId": "a@c.us", "messageId": "m1", "buttonId": "b1", "text": "Yes"}
        ),
        "POST",
        f"{_BASE}/api/sessions/s1/messages/click-button",
        {"chatId": "a@c.us", "messageId": "m1", "buttonId": "b1", "text": "Yes"},
    ),
]


class TestRoutesNoOtherTestCalls:
    @pytest.mark.parametrize(
        ("call", "method", "url", "body"),
        [row[1:] for row in _UNTESTED_ROUTES],
        ids=[row[0] for row in _UNTESTED_ROUTES],
    )
    def test_verb_path_query_and_body(
        self, call: Callable[[OpenWAClient], object], method: str, url: str, body: object
    ) -> None:
        backend = MockBackend(
            fallback=lambda _: httpx.Response(200, content=b"{}", headers={"content-type": "application/json"})
        )
        call(make_client(backend))
        assert len(backend.calls) == 1
        assert backend.last_call.method == method
        assert backend.last_call.url == url
        assert backend.last_call.body == body


class TestStatusAndGroupCreateIdempotency:
    @pytest.mark.parametrize(
        ("label", "call", "expected_url"),
        [
            (
                "status.send_text",
                lambda c, key: c.status.send_text("s", {"text": "hi"}, idempotency_key=key),
                f"{_BASE}/api/sessions/s/status/send-text",
            ),
            (
                "status.send_image",
                lambda c, key: c.status.send_image("s", {"image": {"url": "http://img"}}, idempotency_key=key),
                f"{_BASE}/api/sessions/s/status/send-image",
            ),
            (
                "status.send_video",
                lambda c, key: c.status.send_video("s", {"video": {"url": "http://vid"}}, idempotency_key=key),
                f"{_BASE}/api/sessions/s/status/send-video",
            ),
            (
                "status.send_voice",
                lambda c, key: c.status.send_voice("s", {"audio": {"base64": "T2dnUw=="}}, idempotency_key=key),
                f"{_BASE}/api/sessions/s/status/send-voice",
            ),
            (
                "groups.create",
                lambda c, key: c.groups.create("s", {"name": "Team", "participants": ["a@c.us"]}, idempotency_key=key),
                f"{_BASE}/api/sessions/s/groups",
            ),
        ],
    )
    def test_forwards_optional_idempotency_key(
        self, label: str, call: Callable[[OpenWAClient, str | None], object], expected_url: str
    ) -> None:
        backend = MockBackend(
            fallback=lambda _: httpx.Response(201, content=b'{"id":"ok"}', headers={"content-type": "application/json"})
        )
        client = make_client(backend)
        call(client, None)
        assert backend.last_call.headers.get("idempotency-key") is None
        call(client, "idem-1")
        assert backend.last_call.url == expected_url
        assert backend.last_call.headers.get("idempotency-key") == "idem-1"
        call(client, None)
        assert backend.last_call.headers.get("idempotency-key") is None
