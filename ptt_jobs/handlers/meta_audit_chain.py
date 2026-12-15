"""Job handler — verify one tenant's audit hash chain (FR-9.24)."""
from __future__ import annotations

import logging
import os
from typing import Any

from ptt_jobs.store import mark_job_done, mark_job_failed
from ptt_meta.audit_log import verify_audit_chain

logger = logging.getLogger(__name__)


def run_meta_audit_chain_job(job: dict[str, Any]) -> None:
    job_id = str(job["id"])
    payload = job.get("payload") or {}
    if isinstance(payload, str):
        import json

        payload = json.loads(payload)
    tenant = str(payload.get("tenant_id") or os.environ.get("PTT_META_AGENT_DEFAULT_TENANT_ID") or "").strip()
    outcome = verify_audit_chain(tenant)
    if outcome.get("ok"):
        mark_job_done(job_id)
        logger.info("meta_audit_chain done job_id=%s rows=%s", job_id, outcome.get("rows", 0))
        return
    mark_job_failed(
        job_id,
        str(outcome.get("error") or "chain_broken"),
        attempts=int(job.get("attempts") or 1),
        max_attempts=int(job.get("max_attempts") or 5),
    )
