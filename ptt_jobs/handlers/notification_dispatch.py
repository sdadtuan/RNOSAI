"""Job handler — send pending Meta notification outbox rows."""
from __future__ import annotations

import logging
from typing import Any

from ptt_jobs.db import pg_connection
from ptt_jobs.store import mark_job_done, mark_job_failed
from ptt_meta.alert_dispatch import alert_dispatch_enabled
from ptt_meta.outbox_store import dispatch_outbox_connection

logger = logging.getLogger(__name__)


def run_notification_dispatch_job(job: dict[str, Any], conn: Any | None = None) -> None:
    job_id = str(job["id"])
    if not alert_dispatch_enabled():
        mark_job_done(job_id)
        logger.info("notification_dispatch skipped job_id=%s", job_id)
        return
    try:
        from ptt_agency.notifications import write_in_app_notification

        def _run(live: Any) -> dict[str, int]:
            return dispatch_outbox_connection(live, write_in_app=write_in_app_notification)

        if conn is None:
            with pg_connection() as live:
                result = _run(live)
        else:
            result = _run(conn)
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
