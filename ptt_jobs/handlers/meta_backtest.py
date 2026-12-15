"""Backtest job. No timer, no Meta call, no change request, no autonomy write."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from ptt_meta.backtest import run_backtest


def run_meta_backtest_job(
    job: dict[str, Any],
    *,
    now: datetime | None = None,
    conn: Any | None = None,
) -> dict[str, Any]:
    return run_backtest(
        conn,
        tenant_id=str(job.get("tenant_id") or ""),
        client_id=str(job.get("client_id") or ""),
        ad_account_id=str(job.get("ad_account_id") or ""),
        playbook=str(job.get("playbook") or ""),
        seed=str(job.get("seed") or ""),
        now=now or datetime.now(timezone.utc),
    )
