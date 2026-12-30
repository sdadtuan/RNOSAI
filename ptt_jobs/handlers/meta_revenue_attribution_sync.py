"""Sync CRM revenue into daily_performance.conversion_value. Flag off skips. No schedule."""
from __future__ import annotations

import json
import logging
from typing import Any

from ptt_jobs.store import mark_job_done, mark_job_failed
from ptt_meta.agent_flags import crm_revenue_sync_enabled, crm_value_split_enabled, k0_blocks_writes
from ptt_meta.log_mask import mask_text
from ptt_meta.revenue_attribution import run_revenue_sync
from ptt_meta.tenant_scope import job_tenant_scope

logger = logging.getLogger(__name__)


def run_meta_revenue_attribution_sync_job(job: dict[str, Any]) -> dict[str, Any]:
    job_id = str(job["id"])
    if k0_blocks_writes():
        mark_job_done(job_id)
        logger.info("meta_revenue_attribution_sync blocked job_id=%s reason=k0_engaged", job_id)
        return {"ok": True, "blocked": True, "reason": "k0_engaged"}
    if not crm_revenue_sync_enabled():
        mark_job_done(job_id)
        logger.info("meta_revenue_attribution_sync skipped job_id=%s", job_id)
        return {"ok": True, "skipped": True, "reason": "crm_revenue_sync_disabled"}
    if not crm_value_split_enabled():
        mark_job_done(job_id)
        logger.info("meta_revenue_attribution_sync skipped job_id=%s reason=value_split_disabled", job_id)
        return {"ok": True, "skipped": True, "reason": "value_split_disabled"}
    payload = job.get("payload") or {}
    if isinstance(payload, str):
        payload = json.loads(payload)
    if not isinstance(payload, dict):
        payload = {}
    tenant_id = str(payload.get("tenant_id") or "").strip()
    client_id = str(payload.get("client_id") or "").strip() or None
    try:
        with job_tenant_scope(payload):
            out = run_revenue_sync(tenant_id=tenant_id, client_id=client_id)
        if not out.get("ok"):
            mark_job_failed(job_id, str(out.get("error") or "revenue_sync_failed"), attempts=int(job.get("attempts") or 1), max_attempts=int(job.get("max_attempts") or 5))
            return out
        mark_job_done(job_id)
        logger.info("meta_revenue_attribution_sync done job_id=%s", job_id)
        return out
    except Exception as exc:
        mark_job_failed(job_id, mask_text(type(exc).__name__), attempts=int(job.get("attempts") or 1), max_attempts=int(job.get("max_attempts") or 5))
        logger.warning("meta_revenue_attribution_sync failed job_id=%s error=%s", job_id, mask_text(type(exc).__name__))
        return {"ok": False, "error": "revenue_sync_failed"}
