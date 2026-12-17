"""Shared redaction vector suite for the OpenWA Python SDK."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from openwa._http import _redact_message_urls, _redact_message_urls_counted

_VECTORS = json.loads((Path(__file__).resolve().parent / "redaction_vectors.json").read_text(encoding="utf-8"))
_MARKER_RE = re.compile(r" \[truncated \d+ bytes\]$")


def _build_cap_input(cc: dict) -> str:
    total = int(cc["totalBytes"])
    fill = str(cc["fillUnit"])
    token = str(cc["token"])
    insert_at = int(cc["insertAt"])
    repeats = (total + len(fill) - 1) // len(fill)
    base = (fill * repeats)[:total]
    return base[:insert_at] + token + base[insert_at + len(token) :]


@pytest.mark.parametrize("tc", _VECTORS["cases"], ids=lambda c: c["id"])
def test_redaction_vector_cases(tc: dict) -> None:
    got = _redact_message_urls(tc["text"], tc["requestUrl"])
    expect_by = tc.get("expectBy") or {}
    if "python" in expect_by:
        assert got == expect_by["python"]
        return
    assert got == tc["expect"]
    for sub in tc["absent"]:
        assert sub not in got


@pytest.mark.parametrize("sc", _VECTORS["scaling"], ids=lambda c: c["id"])
def test_redaction_vector_scaling(sc: dict) -> None:
    unit = str(sc["unit"])
    repeats = max(1, int(sc["bytes"]) // len(unit))
    text = unit * repeats
    _, steps = _redact_message_urls_counted(text, "")
    assert steps <= int(_VECTORS["maxStepsPerUnit"]) * len(text)


@pytest.mark.parametrize("cc", _VECTORS["cap"], ids=lambda c: c["id"])
def test_redaction_vector_cap(cc: dict) -> None:
    text = _build_cap_input(cc)
    got = _redact_message_urls(text, "")
    if cc["expectMarkerOnly"]:
        assert got == f" [truncated {cc['totalBytes']} bytes]"
        return
    assert _MARKER_RE.search(got) is not None
    assert len(got) <= int(_VECTORS["maxInputUnits"]) + 64
    for sub in cc["expectPresent"]:
        assert sub in got
    for sub in cc["absent"]:
        assert sub not in got
