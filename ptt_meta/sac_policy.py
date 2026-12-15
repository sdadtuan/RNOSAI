"""SAC country list lives here, not inside the audit rules.

Source, check date, and version come from spec appendix A.
An admin update replaces the stored list. The rules only read the list they are given.
"""
from __future__ import annotations

from typing import Any

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit

SAC_FLAG = "PTT_META_AGENT_SAC_AUDIT_ENABLED"
PLATFORM_ADMIN_CAP = "meta_agent:configure"
DEFAULT_RESTRICTED_COUNTRIES = [
    "US", "CA", "AD", "AT", "BE", "BG", "GG", "JE", "HR", "CY", "CZ", "DK", "EE", "FI",
    "FR", "GF", "DE", "GR", "GP", "HU", "IS", "IE", "IM", "IT", "LV", "LI", "LT", "LU",
    "MT", "MQ", "YT", "MC", "NL", "NO", "PL", "PT", "RE", "RO", "MF", "SM", "SK", "SI",
    "ES", "SE", "CH", "GB", "VA",
]
DEFAULT_POLICY = {
    "restricted_countries": list(DEFAULT_RESTRICTED_COUNTRIES),
    "source": "business.facebook.com/business/help/1198401317374558/ (đọc 14/12/2026)",
    "checked_on": "2026-12-14",
    "version": "2026-12-14",
}


def sac_audit_enabled() -> bool:
    return flag_enabled(SAC_FLAG)


def default_policy() -> dict[str, Any]:
    return {
        "restricted_countries": list(DEFAULT_POLICY["restricted_countries"]),
        "source": DEFAULT_POLICY["source"],
        "checked_on": DEFAULT_POLICY["checked_on"],
        "version": DEFAULT_POLICY["version"],
    }


def load_policy(conn: Any) -> dict[str, Any]:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT countries, source, checked_on::text, version
            FROM sac_country_policy
            ORDER BY updated_at DESC
            LIMIT 1
            """
        )
        row = cur.fetchone()
    if not row:
        return default_policy()
    return {
        "restricted_countries": list(row[0]),
        "source": row[1],
        "checked_on": row[2],
        "version": row[3],
    }


def update_policy(
    conn: Any,
    *,
    countries: list[str],
    source: str,
    checked_on: str,
    version: str,
    actor: str,
    caps: list[str],
    sink: AuditSink,
) -> dict[str, Any]:
    if PLATFORM_ADMIN_CAP not in caps:
        return {"ok": False, "error": "platform_admin_required"}
    with conn.cursor() as cur:
        cur.execute("DELETE FROM sac_country_policy")
        cur.execute(
            """
            INSERT INTO sac_country_policy (countries, source, checked_on, version, updated_by)
            VALUES (%s::jsonb, %s, %s::date, %s, %s)
            """,
            (__import__("json").dumps(countries), source, checked_on, version, actor),
        )
    record_audit(
        AuditEvent(action="sac_policy.update", actor=actor, object_ref="sac.restricted_countries", after={"version": version}),
        sink=sink,
    )
    return {"ok": True, "version": version}
