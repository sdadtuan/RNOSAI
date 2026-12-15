"""Turn untrusted Meta text into plain display text (FR-9.33)."""
from __future__ import annotations

import re

_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_URL = re.compile(r"https?://\S+|www\.\S+", re.IGNORECASE)
_TAG = re.compile(r"<[^>]*>")
_MARKDOWN = str.maketrans({"*": "", "_": "", "`": "", "[": "", "]": "", "(": "", ")": ""})


def sanitize_untrusted(value: str, *, limit: int = 180) -> str:
    text = _CONTROL.sub("", value or "")
    text = _URL.sub("", text)
    text = _TAG.sub("", text)
    text = text.translate(_MARKDOWN)
    text = " ".join(text.split())
    return text[:limit]
