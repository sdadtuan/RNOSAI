"""Read signal quality from a fixture. Does not call Meta."""
from __future__ import annotations

import logging
from datetime import date
from typing import Any

from ptt_jobs.store import mark_job_done, mark_job_failed
from ptt_meta.signal_quality import parse_dataset_quality, signal_quality_enabled

logger = logging.getLogger(__name__)


def run_meta_signal_quality_job(job: dict[str, Any]) -> dict[str, Any]:
    job_id = str(job["id"])
    if not signal_quality_enabled():
        mark_job_done(job_id)
        logger.info("meta_signal_quality skipped job_id=%s", job_id)
        return {"ok": True, "skipped": True, "reason": "signal_quality_disabled"}
    payload = job.get("payload") or {}
    if isinstance(payload, str):
        import json

        payload = json.loads(payload)
    fixture = payload.get("fixture") if isinstance(payload, dict) else None
    if not isinstance(fixture, dict):
        mark_job_done(job_id)
        logger.info("meta_signal_quality fixture required job_id=%s", job_id)
        return {"ok": True, "skipped": True, "reason": "fixture_required"}
    rows = parse_dataset_quality(
        fixture,
        tenant_id=str(payload.get("tenant_id") or ""),
        dataset_id=str(payload.get("dataset_id") or ""),
        snapshot_date=date.today(),
    )
    from ptt_jobs.db import pg_connection
    from ptt_meta.pg_rows import save_param_check, save_signal_snapshot
    from ptt_meta.signal_quality import check_event_params

    event = payload.get("event") if isinstance(payload, dict) else None
    with pg_connection() as live:
        for row in rows:
            save_signal_snapshot(live, row)
        if isinstance(event, dict):
            checked = check_event_params(event)
            save_param_check(
                live,
                tenant_id=str(payload.get("tenant_id") or ""),
                event_name=str(event.get("event_name") or ""),
                checks=checked["checks"],
                ok=bool(checked["ok"]),
            )
        live.commit()
    mark_job_done(job_id)
    logger.info("meta_signal_quality done job_id=%s rows=%s", job_id, len(rows))
    return {"ok": True, "rows": len(rows)}
