"""Graph API version readers.

Meta-agent modules use ``graph_api_version`` and only ``PTT_META_GRAPH_VERSION``.
Existing CRM callers use ``crm_graph_api_version``, which may fall back to
``CRM_FACEBOOK_GRAPH_VERSION`` when the new variable is unset. Neither reader
picks a version on its own.
"""
from __future__ import annotations

import logging
import os
import re
from typing import Mapping

GRAPH_VERSION_UNSET = "graph_version_unset"
_VERSION_RE = re.compile(r"^v\d+\.\d+$")
logger = logging.getLogger(__name__)


def _valid(raw: str) -> str | None:
    text = raw.strip()
    if _VERSION_RE.fullmatch(text):
        return text
    return None


def graph_api_version(environ: Mapping[str, str] | None = None) -> str | None:
    """Return ``PTT_META_GRAPH_VERSION``, or None when it is missing or invalid."""
    source = os.environ if environ is None else environ
    return _valid(str(source.get("PTT_META_GRAPH_VERSION") or ""))


def crm_graph_api_version(environ: Mapping[str, str] | None = None) -> str | None:
    """CRM lead sync and webhooks. Prefer the new variable, then the legacy name."""
    source = os.environ if environ is None else environ
    primary = graph_api_version(source)
    if primary:
        return primary
    legacy = _valid(str(source.get("CRM_FACEBOOK_GRAPH_VERSION") or ""))
    if legacy:
        logger.warning("PTT_META_GRAPH_VERSION is unset; using CRM_FACEBOOK_GRAPH_VERSION")
        return legacy
    logger.warning("graph_version_unset: set PTT_META_GRAPH_VERSION or CRM_FACEBOOK_GRAPH_VERSION")
    return None
