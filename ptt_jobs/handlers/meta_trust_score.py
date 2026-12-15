"""Daily trust-score job. No timer is installed and no level is raised."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from ptt_meta.agent_loop import compare_shadow_db
from ptt_meta.trust_score import compute_trust_score, trust_score_enabled


def run_meta_trust_score_job(
    job: dict[str, Any],
    *,
    now: datetime | None = None,
    conn: Any | None = None,
) -> dict[str, Any]:
    moment = now or datetime.now(timezone.utc)
    tenant_id = str(job.get("tenant_id") or "")
    client_id = str(job.get("client_id") or "")
    if trust_score_enabled() and conn is not None and tenant_id and client_id:
        compare_shadow_db(conn, tenant_id=tenant_id, client_id=client_id, now=moment)
    return compute_trust_score(
        conn,
        tenant_id=tenant_id,
        client_id=client_id,
        ad_account_id=str(job.get("ad_account_id") or ""),
        action_type=str(job.get("action_type") or job.get("playbook") or ""),
        now=moment,
        zone_name=str(job.get("timezone_name") or "") or None,
    )
