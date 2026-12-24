from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from typing import Any


def normalize_prompt(text: str) -> str:
    folded = unicodedata.normalize("NFC", text or "")
    return re.sub(r"\s+", " ", folded).strip()


def prompt_hash(text: str) -> str:
    return hashlib.sha256(normalize_prompt(text).encode("utf-8")).hexdigest()


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def workflow_hash(workflow: Any) -> str:
    return hashlib.sha256(canonical_json(workflow).encode("utf-8")).hexdigest()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()
