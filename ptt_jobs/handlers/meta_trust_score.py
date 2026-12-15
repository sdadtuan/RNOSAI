"""Daily trust-score job. No timer is installed and no level is raised."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from ptt_meta.trust_score import compute_trust_score


def run_meta_trust_score_job(
    job: dict[str, Any],
    *,
    now: datetime | None = None,
    conn: Any | None = None,
) -> dict[str, Any]:
    return compute_trust_score(
        conn,
        tenant_id=str(job.get("tenant_id") or ""),
        client_id=str(job.get("client_id") or ""),
        ad_account_id=str(job.get("ad_account_id") or ""),
        action_type=str(job.get("action_type") or job.get("playbook") or ""),
        now=now or datetime.now(timezone.utc),
    )
