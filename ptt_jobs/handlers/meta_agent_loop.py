"""One agent-loop job. No timer is installed and no Meta write is performed.

Payload fields `data_fresh`, `decision`, `shadow`, and `cr_ids` are ignored.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from ptt_meta.agent_loop import start_loop


def run_meta_agent_loop_job(
    job: dict[str, Any],
    *,
    store: Any | None = None,
    now: datetime | None = None,
    conn: Any | None = None,
    catalog: Any | None = None,
    handoff_store: list[dict[str, Any]] | None = None,
    handoff_box: Any | None = None,
) -> dict[str, Any]:
    return start_loop(
        store,
        tenant_id=str(job.get("tenant_id") or ""),
        client_id=str(job.get("client_id") or ""),
        ad_account_id=str(job.get("ad_account_id") or ""),
        playbook=str(job.get("playbook") or ""),
        object_ref=str(job.get("object_ref") or ""),
        now=now or datetime.now(timezone.utc),
        conn=conn,
        catalog=catalog,
        handoff_store=handoff_store,
        handoff_box=handoff_box,
    )
