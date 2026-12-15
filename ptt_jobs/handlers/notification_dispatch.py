"""Job handler — send pending Meta notification outbox rows."""
from __future__ import annotations

import logging
from typing import Any

from ptt_jobs.store import mark_job_done, mark_job_failed
from ptt_meta.alert_dispatch import (
    alert_dispatch_enabled,
    dispatch_pending,
    set_dispatch_store,
)
from ptt_meta.alert_dispatch import MemoryDispatchStore

logger = logging.getLogger(__name__)
_PROCESS_STORE = MemoryDispatchStore()
set_dispatch_store(_PROCESS_STORE)


def run_notification_dispatch_job(job: dict[str, Any]) -> None:
    job_id = str(job["id"])
    if not alert_dispatch_enabled():
        mark_job_done(job_id)
        logger.info("notification_dispatch skipped job_id=%s", job_id)
        return
    try:
        from ptt_agency.notifications import write_in_app_notification
        from ptt_meta.alert_dispatch import notifier_for

        payload = job.get("payload") or {}
        if isinstance(payload, str):
            import json

            payload = json.loads(payload)
        config = payload.get("zalo") if isinstance(payload, dict) else {}
        if not isinstance(config, dict):
            config = {}
        result = dispatch_pending(
            _PROCESS_STORE,
            zalo=notifier_for(config),
            write_in_app=write_in_app_notification,
            max_attempts=int(config.get("max_attempts") or 3),
        )
        mark_job_done(job_id)
        logger.info("notification_dispatch done job_id=%s sent=%s", job_id, result.get("sent"))
    except Exception as exc:
        logger.warning("notification_dispatch failed: %s", exc.__class__.__name__)
        mark_job_failed(
            job_id,
            "notification_dispatch_failed",
            attempts=int(job.get("attempts") or 1),
            max_attempts=int(job.get("max_attempts") or 5),
        )
