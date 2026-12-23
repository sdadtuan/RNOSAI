"""Daily knowledge-base expiry. Warn days come from config and may be empty."""
from __future__ import annotations

import logging
import os
from datetime import date
from typing import Any

from ptt_jobs.store import mark_job_done, mark_job_failed
from ptt_meta.brand_kb import brand_kb_enabled, expire_sources

logger = logging.getLogger(__name__)


def warn_days_from_env() -> int | None:
    raw = os.environ.get("PTT_META_KB_EXPIRY_WARN_DAYS", "").strip()
    if not raw:
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def _mark_expired_posts(conn: Any, result: dict[str, Any]) -> dict[str, Any]:
    """FR-17.23. Off unless the claim verifier flag is on. Published posts are only listed; E3 has none."""
    from ptt_meta.content_claim_verifier import mark_expired_source_posts, verifier_enabled

    if result.get("skipped") or not verifier_enabled():
        return result
    marked = mark_expired_source_posts(conn)
    result = dict(result)
    result["content_needs_edit"] = marked["needs_edit"]
    result["published_posts"] = marked["published"]
    return result


def run_meta_kb_expiry_job(job: dict[str, Any], conn: Any | None = None) -> dict[str, Any]:
    job_id = str(job["id"])
    if not brand_kb_enabled():
        mark_job_done(job_id)
        logger.info("meta_kb_expiry skipped job_id=%s", job_id)
        return {"ok": True, "skipped": True, "reason": "brand_kb_disabled"}
    if conn is None:
        from ptt_jobs.db import pg_connection

        with pg_connection() as live:
            result = expire_sources(live, today=date.today(), warn_days=warn_days_from_env())
            result = _mark_expired_posts(live, result)
            live.commit()
    else:
        result = expire_sources(conn, today=date.today(), warn_days=warn_days_from_env())
        result = _mark_expired_posts(conn, result)
    mark_job_done(job_id)
    logger.info("meta_kb_expiry done job_id=%s expired=%s", job_id, result.get("expired"))
    return result
