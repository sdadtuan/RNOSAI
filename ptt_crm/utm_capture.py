"""Shared UTM / Meta ID normalisation for CRM lead capture (W4.2).

Same rules as services/ptt-crm-api/src/webhooks/utm-capture.util.ts.
Does not log raw UTM values.
"""
from __future__ import annotations

import re
from typing import Any, Mapping
from urllib.parse import parse_qs, unquote, urlparse

_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_PHONE = re.compile(r"(?:\+84|84|0)(?:3|5|7|8|9)\d{8}")
_DIGITS = re.compile(r"^\d+$")
_UTM_MAX = 255
_FBCLID_MAX = 512
_ID_MAX = 128

UTM_KEYS = (
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_term",
    "fbclid",
    "campaign_id",
    "adset_id",
    "ad_id",
    "meta_campaign_id",
    "meta_adset_id",
    "meta_ad_id",
    "meta_leadgen_id",
    "facebook_leadgen_id",
    "facebook_form_id",
    "adgroup_id",
    "landing_url",
    "page_url",
    "url",
)


def utm_capture_enabled(environ: Mapping[str, str] | None = None) -> bool:
    import os

    source = os.environ if environ is None else environ
    raw = str(source.get("PTT_META_AGENT_UTM_CAPTURE_ENABLED") or "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def looks_like_contact(value: str) -> bool:
    return bool(_EMAIL.search(value) or _PHONE.search(value))


def _decode(value: str) -> str:
    text = value.strip()
    if not text:
        return ""
    try:
        return unquote(text.replace("+", " ")).strip()
    except Exception:
        return text


def normalize_utm_text(value: Any, *, lower: bool = False) -> str | None:
    if value is None:
        return None
    text = _decode(str(value))
    if not text or looks_like_contact(text):
        return None
    if lower:
        text = text.lower()
    return text[:_UTM_MAX] or None


def normalize_fbclid(value: Any) -> str | None:
    if value is None:
        return None
    text = _decode(str(value))
    if not text:
        return None
    return text[:_FBCLID_MAX]


def normalize_meta_id(value: Any) -> str | None:
    if value is None:
        return None
    text = _decode(str(value))
    if not text or not _DIGITS.fullmatch(text):
        return None
    return text[:_ID_MAX]


def _query_from_url(raw: Any) -> dict[str, str]:
    text = str(raw or "").strip()
    if not text or "://" not in text and "?" not in text:
        if "?" in text:
            text = "https://local.invalid/" + text.lstrip("/")
        else:
            return {}
    try:
        parsed = urlparse(text if "://" in text else f"https://local.invalid/{text.lstrip('/')}")
    except Exception:
        return {}
    out: dict[str, str] = {}
    for key, values in parse_qs(parsed.query, keep_blank_values=False).items():
        if values:
            out[key] = values[0]
    return out


def _first(*values: Any) -> Any:
    for value in values:
        if value is None:
            continue
        text = str(value).strip()
        if text:
            return value
    return None


def _mapping(value: Any) -> dict[str, Any]:
    return dict(value) if isinstance(value, dict) else {}


def extract_lead_utm(item: Mapping[str, Any] | None) -> dict[str, str | None]:
    """Collect normalised UTM and Meta IDs from a lead payload, raw row, or meta."""
    row = dict(item or {})
    meta = _mapping(row.get("meta"))
    nested_utm = _mapping(meta.get("utm"))
    raw = _mapping(row.get("raw"))
    raw_meta = _mapping(raw.get("meta"))
    webhook_raw_meta = _mapping(meta.get("webhook_raw_meta"))
    url_fields = _query_from_url(
        _first(
            row.get("landing_url"),
            row.get("page_url"),
            row.get("url"),
            meta.get("landing_url"),
            meta.get("page_url"),
            raw.get("landing_url"),
            raw_meta.get("landing_url"),
        )
    )

    nested_utm_maps = (
        nested_utm,
        _mapping(raw_meta.get("utm")),
        _mapping(webhook_raw_meta.get("utm")),
        _mapping(row.get("utm")),
    )

    def pick(*keys: str, include_url: bool = True) -> Any:
        sources = (
            (row, meta, nested_utm, webhook_raw_meta, raw, raw_meta, url_fields)
            if include_url
            else (row, meta, nested_utm, webhook_raw_meta, raw, raw_meta)
        )
        for key in keys:
            for source in sources:
                if key in source and source.get(key) not in (None, ""):
                    return source.get(key)
        return None

    def pick_utm_text(long_key: str, short_key: str) -> Any:
        long_val = pick(long_key)
        if long_val not in (None, ""):
            return long_val
        for source in nested_utm_maps:
            value = source.get(short_key)
            if value not in (None, ""):
                return value
        return None

    def pick_meta_id(*keys: str, include_url: bool = True) -> str | None:
        sources = (
            (row, meta, nested_utm, webhook_raw_meta, raw, raw_meta, url_fields)
            if include_url
            else (row, meta, nested_utm, webhook_raw_meta, raw, raw_meta)
        )
        for key in keys:
            for source in sources:
                found = normalize_meta_id(source.get(key))
                if found:
                    return found
        return None

    source = normalize_utm_text(pick_utm_text("utm_source", "source"), lower=True)
    medium = normalize_utm_text(pick_utm_text("utm_medium", "medium"), lower=True)
    campaign = normalize_utm_text(pick_utm_text("utm_campaign", "campaign"))
    content = normalize_utm_text(pick_utm_text("utm_content", "content"))
    term = normalize_utm_text(pick_utm_text("utm_term", "term"))
    fbclid = normalize_fbclid(pick("fbclid"))
    ad_id = (
        pick_meta_id("meta_ad_id", "ad_id", include_url=False)
        or normalize_meta_id(content)
        or pick_meta_id("meta_ad_id", "ad_id")
    )
    adset_id = (
        pick_meta_id("meta_adset_id", "adset_id", "adgroup_id", include_url=False)
        or normalize_meta_id(term)
        or pick_meta_id("meta_adset_id", "adset_id", "adgroup_id")
    )
    campaign_id = pick_meta_id("meta_campaign_id", "campaign_id", include_url=False) or pick_meta_id(
        "meta_campaign_id", "campaign_id"
    )
    leadgen_id = pick_meta_id("meta_leadgen_id", "facebook_leadgen_id", "leadgen_id")
    form_id = pick_meta_id("facebook_form_id", "form_id")
    return {
        "utm_source": source,
        "utm_medium": medium,
        "utm_campaign": campaign,
        "utm_content": content,
        "utm_term": term,
        "fbclid": fbclid,
        "meta_campaign_id": campaign_id,
        "meta_adset_id": adset_id,
        "meta_ad_id": ad_id,
        "meta_leadgen_id": leadgen_id,
        "facebook_form_id": form_id,
    }


def captured_utm_object(extracted: Mapping[str, str | None], *, channel: str, campaign_fallback: str | None) -> dict[str, Any]:
    return {
        "source": extracted.get("utm_source") or channel,
        "medium": extracted.get("utm_medium"),
        "campaign": extracted.get("utm_campaign") or (campaign_fallback or None),
        "content": extracted.get("utm_content"),
        "term": extracted.get("utm_term"),
        "fbclid": extracted.get("fbclid"),
        "campaign_id": extracted.get("meta_campaign_id"),
        "adset_id": extracted.get("meta_adset_id"),
        "ad_id": extracted.get("meta_ad_id"),
        "leadgen_id": extracted.get("meta_leadgen_id"),
        "form_id": extracted.get("facebook_form_id"),
    }
