"""Cold read of ad account health. Does not install a timer and does not write to Meta."""
from __future__ import annotations

import logging
from typing import Any

from ptt_jobs.store import mark_job_done, mark_job_failed
from ptt_meta.account_health import account_health_enabled, read_account_health, raise_alerts
from ptt_meta.alert_dispatch import MemoryDispatchStore

logger = logging.getLogger(__name__)


def run_meta_account_health_job(job: dict[str, Any], store: MemoryDispatchStore | None = None) -> dict[str, Any]:
    job_id = str(job["id"])
    if not account_health_enabled():
        mark_job_done(job_id)
        logger.info("meta_account_health skipped job_id=%s", job_id)
        return {"ok": True, "skipped": True, "reason": "account_health_disabled"}
    payload = job.get("payload") or {}
    if isinstance(payload, str):
        import json

        payload = json.loads(payload)
    account = payload.get("account") if isinstance(payload, dict) else None
    if not isinstance(account, dict):
        mark_job_done(job_id)
        logger.info("meta_account_health no account job_id=%s", job_id)
        return {"ok": True, "skipped": True, "reason": "no_account"}
    interval = payload.get("cold_interval_minutes") if isinstance(payload, dict) else None
    if interval is None:
        logger.info("meta_account_health cold interval unset job_id=%s", job_id)
    try:
        outcome = read_account_health(account)
        box = store if store is not None else MemoryDispatchStore()
        if outcome.get("snapshot"):
            raise_alerts(outcome["snapshot"], box)
            from ptt_jobs.db import pg_connection
            from ptt_meta.pg_rows import save_health_snapshot

            with pg_connection() as live:
                save_health_snapshot(live, outcome["snapshot"])
                live.commit()
        mark_job_done(job_id)
        logger.info(
            "meta_account_health done job_id=%s status=%s",
            job_id,
            (outcome.get("snapshot") or {}).get("account_status"),
        )
        return {**outcome, "cold_interval_minutes": interval}
    except Exception as exc:
        logger.warning("meta_account_health failed: %s", exc.__class__.__name__)
        mark_job_failed(
            job_id,
            "meta_account_health_failed",
            attempts=int(job.get("attempts") or 1),
            max_attempts=int(job.get("max_attempts") or 5),
        )
        return {"ok": False, "error": "meta_account_health_failed"}
