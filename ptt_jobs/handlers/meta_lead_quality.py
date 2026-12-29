"""Snapshot mature lead scores and refresh leads_qualified. Flag off skips. No schedule."""
from __future__ import annotations

import json
import logging
from typing import Any

from ptt_jobs.store import mark_job_done, mark_job_failed
from ptt_meta.agent_flags import crm_cpql_enabled, k0_blocks_writes
from ptt_meta.lead_quality import run_lead_quality
from ptt_meta.log_mask import mask_text
from ptt_meta.tenant_scope import job_tenant_scope

logger = logging.getLogger(__name__)


def run_meta_lead_quality_job(job: dict[str, Any]) -> dict[str, Any]:
    job_id = str(job["id"])
    if k0_blocks_writes():
        mark_job_done(job_id)
        logger.info("meta_lead_quality blocked job_id=%s reason=k0_engaged", job_id)
        return {"ok": True, "blocked": True, "reason": "k0_engaged"}
    if not crm_cpql_enabled():
        mark_job_done(job_id)
        logger.info("meta_lead_quality skipped job_id=%s", job_id)
        return {"ok": True, "skipped": True, "reason": "crm_cpql_disabled"}
    payload = job.get("payload") or {}
    if isinstance(payload, str):
        payload = json.loads(payload)
    if not isinstance(payload, dict):
        payload = {}
    tenant_id = str(payload.get("tenant_id") or "").strip()
    client_id = str(payload.get("client_id") or "").strip() or None
    try:
        with job_tenant_scope(payload):
            out = run_lead_quality(tenant_id=tenant_id, client_id=client_id)
        if not out.get("ok"):
            mark_job_failed(job_id, str(out.get("error") or "lead_quality_failed"), attempts=int(job.get("attempts") or 1), max_attempts=int(job.get("max_attempts") or 5))
            return out
        mark_job_done(job_id)
        logger.info("meta_lead_quality done job_id=%s", job_id)
        return out
    except Exception as exc:
        mark_job_failed(job_id, mask_text(type(exc).__name__), attempts=int(job.get("attempts") or 1), max_attempts=int(job.get("max_attempts") or 5))
        logger.warning("meta_lead_quality failed job_id=%s error=%s", job_id, mask_text(type(exc).__name__))
        return {"ok": False, "error": "lead_quality_failed"}
