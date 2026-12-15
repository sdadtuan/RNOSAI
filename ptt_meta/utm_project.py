"""Read UTM links and the project schema. This module does not write to Meta.

Click-parameter name, per-client UTM text, and the project spend split stay
null until the owner decides them. Question 43 is still open, so
meta_project_daily is not created.
"""
from __future__ import annotations

import re
from typing import Any
from urllib.parse import parse_qsl, urlsplit

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.policy_params import policy_param

UTM_FLAG = "PTT_META_AGENT_UTM_CAPTURE_ENABLED"
PROJECT_FLAG = "PTT_META_AGENT_PROJECT_DIM_ENABLED"
_REQUIRED = ("utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term")
_DROP = frozenset({"fbclid", "gclid"})
_EMAIL = re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b")
_PHONE = re.compile(r"(?<!\d)(?:\+84|84|0)(?:3|5|7|8|9)\d{8}(?!\d)")


def utm_enabled() -> bool:
    return flag_enabled(UTM_FLAG)


def project_enabled() -> bool:
    return flag_enabled(PROJECT_FLAG)


def check_destination(url: str) -> dict[str, Any]:
    """Inspect a landing URL. The returned suggestion is not sent to Meta."""
    if not utm_enabled():
        return {"ok": False, "reason": "utm_disabled", "writes_meta": False, "suggestion": None, "utm": {}}
    kept: dict[str, str] = {}
    dropped: list[str] = []
    for key, value in parse_qsl(urlsplit(url).query, keep_blank_values=False):
        if key.lower() in _DROP or _is_pii(key) or _is_pii(value):
            dropped.append(key.lower())
            continue
        if key.startswith("utm_"):
            kept[key] = value
    missing = [name for name in _REQUIRED if name not in kept]
    return {
        "ok": not missing,
        "reason": None if not missing else "utm_incomplete",
        "missing": missing,
        "utm": kept,
        "dropped": dropped,
        "content_holds": policy_param("utm.content_holds").value,
        "term_holds": policy_param("utm.term_holds").value,
        "click_param": policy_param("utm.click_param").value,
        "client_convention": policy_param("utm.client_convention").value,
        "writes_meta": False,
        "suggestion": None
        if not missing
        else {"writes_meta": False, "add": missing, "values": None},
    }


def inspect_project_schema(conn: Any | None = None) -> dict[str, Any]:
    """Report which project columns exist. Does not create meta_project_daily."""
    if not project_enabled():
        return {
            "ok": False,
            "reason": "project_dim_disabled",
            "meta_project_daily": False,
            "source": policy_param("project.source").value,
            "spend_split": policy_param("project.spend_split").value,
            "writes_meta": False,
        }
    found = {"crm_leads.re_project_id": False, "hub_campaign_map": False, "hub_project_column": None}
    if conn is not None:
        found = _read_schema(conn)
    return {
        "ok": True,
        "reason": None,
        "found": found,
        "meta_project_daily": False,
        "source": policy_param("project.source").value,
        "spend_split": policy_param("project.spend_split").value,
        "writes_meta": False,
    }


def _is_pii(value: str) -> bool:
    return bool(_EMAIL.search(value) or _PHONE.search(value))


def _read_schema(conn: Any) -> dict[str, Any]:
    found: dict[str, Any] = {"crm_leads.re_project_id": False, "hub_campaign_map": False, "hub_project_column": None}
    with conn.cursor() as cur:
        cur.execute("SELECT to_regclass('public.crm_leads')")
        if cur.fetchone()[0] is not None:
            cur.execute(
                """
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'crm_leads' AND column_name = 're_project_id'
                """
            )
            found["crm_leads.re_project_id"] = cur.fetchone() is not None
        cur.execute("SELECT to_regclass('public.hub_campaign_map')")
        found["hub_campaign_map"] = cur.fetchone()[0] is not None
        if found["hub_campaign_map"]:
            cur.execute(
                """
                SELECT column_name FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'hub_campaign_map'
                  AND column_name IN ('re_project_id', 'project_id')
                ORDER BY column_name
                LIMIT 1
                """
            )
            row = cur.fetchone()
            found["hub_project_column"] = None if row is None else row[0]
        cur.execute("SELECT to_regclass('public.meta_project_daily')")
        if cur.fetchone()[0] is not None:
            found["meta_project_daily_present"] = True
    return found
