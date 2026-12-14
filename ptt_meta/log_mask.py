"""Mask tokens and PII before they reach a log line or a notification payload.

New Meta agent logs must pass through `mask_text` / `mask_value` or
`MaskingLogFilter`. The replacements are fixed labels so the original value
cannot be recovered from the log.
"""
from __future__ import annotations

import logging
import re
from typing import Any

_PRIVATE_KEY = re.compile(
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
    re.DOTALL,
)
_BEARER = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._\-+/=]{8,}\b")
_KV = re.compile(
    r"(?i)\b(access_token|refresh_token|password|secret|api_key)(\s*[=:]\s*)([^\s&\"']+)"
)
_SK = re.compile(r"\bsk-[A-Za-z0-9_\-]{8,}\b")
_EAA = re.compile(r"\bEAA[A-Za-z0-9]{8,}\b")
_EMAIL = re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b")
_PHONE = re.compile(r"(?<!\d)(?:\+84|84|0)(?:3|5|7|8|9)\d{8}(?!\d)")


def mask_text(value: str) -> str:
    masked = _PRIVATE_KEY.sub("[private-key]", value)
    masked = _BEARER.sub("[token]", masked)
    masked = _KV.sub(lambda match: f"{match.group(1)}{match.group(2)}[redacted]", masked)
    masked = _SK.sub("[token]", masked)
    masked = _EAA.sub("[token]", masked)
    masked = _EMAIL.sub("[email]", masked)
    masked = _PHONE.sub("[phone]", masked)
    return masked


def mask_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return mask_text(value)
    if isinstance(value, bytes):
        return "[binary]"
    if isinstance(value, dict):
        return {mask_text(str(key)): mask_value(item) for key, item in value.items()}
    if isinstance(value, list):
        return [mask_value(item) for item in value]
    if isinstance(value, tuple):
        return tuple(mask_value(item) for item in value)
    return mask_text(str(value))


class MaskingLogFilter(logging.Filter):
    """Rewrite a log record's message and arguments before they are emitted."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = mask_text(record.msg)
        if record.args:
            masked_args = mask_value(record.args)
            if isinstance(record.args, dict) and isinstance(masked_args, dict):
                record.args = masked_args
            elif isinstance(masked_args, tuple):
                record.args = masked_args
            else:
                record.args = (masked_args,)
        return True
