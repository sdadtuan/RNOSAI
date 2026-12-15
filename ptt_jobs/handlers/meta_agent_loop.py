"""One agent-loop job. No timer is installed and no Meta write is performed.

A decision or a change-request id in the payload is ignored.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from ptt_meta.agent_loop import LoopStore, start_loop


def run_meta_agent_loop_job(
    job: dict[str, Any],
    *,
    store: LoopStore | None = None,
    now: datetime | None = None,
    conn: Any | None = None,
    handoff_store: list[dict[str, Any]] | None = None,
    handoff_box: Any | None = None,
) -> dict[str, Any]:
    return start_loop(
        store or LoopStore(),
        tenant_id=str(job.get("tenant_id") or ""),
        client_id=str(job.get("client_id") or ""),
        ad_account_id=str(job.get("ad_account_id") or ""),
        playbook=str(job.get("playbook") or ""),
        object_ref=str(job.get("object_ref") or ""),
        now=now or datetime.now(timezone.utc),
        data_fresh=bool(job.get("data_fresh", True)),
        conn=conn,
        handoff_store=handoff_store,
        handoff_box=handoff_box,
    )
