"""Rule-score a Nest lead, or backfill missing scores. Flag off skips. No AI API."""
from __future__ import annotations

import json
import logging
from typing import Any

from ptt_jobs.store import mark_job_done, mark_job_failed
from ptt_meta.agent_flags import crm_rule_score_enabled, k0_blocks_writes
from ptt_meta.lead_rule_score import run_rule_score
from ptt_meta.log_mask import mask_text
from ptt_meta.tenant_scope import job_tenant_scope

logger = logging.getLogger(__name__)


def run_crm_lead_rule_score_job(job: dict[str, Any]) -> dict[str, Any]:
    job_id = str(job["id"])
    if k0_blocks_writes():
        mark_job_done(job_id)
        logger.info("crm_lead_rule_score blocked job_id=%s reason=k0_engaged", job_id)
        return {"ok": True, "blocked": True, "reason": "k0_engaged"}
    if not crm_rule_score_enabled():
        mark_job_done(job_id)
        logger.info("crm_lead_rule_score skipped job_id=%s", job_id)
        return {"ok": True, "skipped": True, "reason": "crm_rule_score_disabled"}
    payload = job.get("payload") or {}
    if isinstance(payload, str):
        payload = json.loads(payload)
    if not isinstance(payload, dict):
        payload = {}
    tenant_id = str(payload.get("tenant_id") or "").strip()
    client_id = str(payload.get("client_id") or "").strip() or None
    lead_raw = payload.get("lead_id")
    lead_id = int(lead_raw) if str(lead_raw or "").isdigit() else None
    backfill = str(payload.get("mode") or "") == "backfill"
    limit = int(payload.get("limit") or 200)
    try:
        with job_tenant_scope(payload):
            if not tenant_id and client_id:
                tenant_id = _tenant_for_client(client_id) or ""
            if not tenant_id and lead_id:
                tenant_id = _tenant_for_lead(lead_id) or ""
            out = run_rule_score(
                tenant_id=tenant_id,
                lead_id=lead_id,
                client_id=client_id,
                backfill=backfill,
                limit=limit,
            )
        if not out.get("ok"):
            mark_job_failed(job_id, str(out.get("error") or "rule_score_failed"), attempts=int(job.get("attempts") or 1), max_attempts=int(job.get("max_attempts") or 5))
            return out
        mark_job_done(job_id)
        logger.info("crm_lead_rule_score done job_id=%s lead_id=%s", job_id, lead_id)
        return out
    except Exception as exc:
        mark_job_failed(job_id, mask_text(type(exc).__name__), attempts=int(job.get("attempts") or 1), max_attempts=int(job.get("max_attempts") or 5))
        logger.warning("crm_lead_rule_score failed job_id=%s error=%s", job_id, mask_text(type(exc).__name__))
        return {"ok": False, "error": "rule_score_failed"}


def _tenant_for_client(client_id: str) -> str | None:
    from ptt_jobs.db import pg_connection

    with pg_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT tenant_id::text FROM clients WHERE id = %s::uuid", (client_id,))
            row = cur.fetchone()
    return str(row[0]) if row and row[0] else None


def _tenant_for_lead(lead_id: int) -> str | None:
    from ptt_jobs.db import pg_connection

    with pg_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT c.tenant_id::text
                  FROM crm_leads l
                  JOIN clients c ON c.id = l.agency_client_id
                 WHERE l.sqlite_lead_id = %s
                """,
                (lead_id,),
            )
            row = cur.fetchone()
    return str(row[0]) if row and row[0] else None
