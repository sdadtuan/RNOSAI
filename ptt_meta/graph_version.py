"""Single Graph API version reader.

``PTT_META_GRAPH_VERSION`` is required. This module does not pick a version
when the variable is missing or does not look like ``v<number>.<number>``.
The target version after leaving the old default is an open question.
"""
from __future__ import annotations

import os
import re
from typing import Mapping

GRAPH_VERSION_UNSET = "graph_version_unset"
_VERSION_RE = re.compile(r"^v\d+\.\d+$")


def graph_api_version(environ: Mapping[str, str] | None = None) -> str | None:
    """Return the configured Graph version, or None when it is not set."""
    source = os.environ if environ is None else environ
    raw = str(source.get("PTT_META_GRAPH_VERSION") or "").strip()
    if _VERSION_RE.fullmatch(raw):
        return raw
    return None
