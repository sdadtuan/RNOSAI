"""Single Graph API version reader.

Default stays ``v19.0`` so unset environments keep the previous URL.
Do not raise this default in code. Spec 3.4 says the sunset schedule still
needs checking, so this module does not pick a newer version.
"""
from __future__ import annotations

import os
import re
from typing import Mapping

DEFAULT_GRAPH_API_VERSION = "v19.0"
_VERSION_RE = re.compile(r"^v\d+\.\d+$")


def graph_api_version(environ: Mapping[str, str] | None = None) -> str:
    """Return ``PTT_META_GRAPH_VERSION`` when it looks like ``v19.0``.

    Missing or invalid values fall back to ``v19.0``.
    """
    source = os.environ if environ is None else environ
    raw = str(source.get("PTT_META_GRAPH_VERSION") or "").strip()
    if _VERSION_RE.fullmatch(raw):
        return raw
    return DEFAULT_GRAPH_API_VERSION
