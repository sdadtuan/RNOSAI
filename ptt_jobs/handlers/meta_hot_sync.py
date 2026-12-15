"""Job handler — hot Meta insights sync. Does not install a timer."""
from __future__ import annotations

import logging
from typing import Any

from ptt_jobs.db import pg_connection
from ptt_jobs.store import mark_job_done, mark_job_failed
from ptt_meta.hot_sync import hot_sync_enabled, read_hot_slice, run_hot_sync

logger = logging.getLogger(__name__)


def run_meta_hot_sync_job(job: dict[str, Any]) -> None:
    job_id = str(job["id"])
    if not hot_sync_enabled():
        mark_job_done(job_id)
        logger.info("meta_hot_sync skipped job_id=%s", job_id)
        return
    payload = job.get("payload") or {}
    if isinstance(payload, str):
        import json

        payload = json.loads(payload)
    accounts = payload.get("accounts") if isinstance(payload, dict) else None
    if not isinstance(accounts, list):
        accounts = []
    try:
        with pg_connection() as conn:
            outcome = run_hot_sync(accounts, read_hot_slice, conn=conn)
        mark_job_done(job_id)
        logger.info("meta_hot_sync done job_id=%s ran=%s", job_id, outcome.get("ran"))
    except Exception as exc:
        logger.warning("meta_hot_sync failed: %s", exc.__class__.__name__)
        mark_job_failed(
            job_id,
            "meta_hot_sync_failed",
            attempts=int(job.get("attempts") or 1),
            max_attempts=int(job.get("max_attempts") or 5),
        )
