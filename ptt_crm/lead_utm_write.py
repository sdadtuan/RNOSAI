"""Best-effort write of UTM / Meta ID columns on crm_leads. Never fails lead create."""
from __future__ import annotations

import logging
from typing import Any, Mapping

from ptt_crm.utm_capture import extract_lead_utm, utm_capture_enabled
from ptt_jobs.db import pg_connection
from ptt_meta.log_mask import mask_text

logger = logging.getLogger(__name__)

_COLUMNS = (
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_term",
    "fbclid",
    "meta_campaign_id",
    "meta_adset_id",
    "meta_ad_id",
    "meta_leadgen_id",
)


def write_lead_utm_columns(lead_id: int, item: Mapping[str, Any] | None) -> bool:
    """Write normalised UTM columns when C18 is on. Errors are swallowed."""
    if not utm_capture_enabled() or not lead_id:
        return False
    extracted = extract_lead_utm(item)
    values = [extracted.get(name) for name in _COLUMNS]
    if not any(values):
        return False
    assignments = ", ".join(f"{name} = COALESCE(crm_leads.{name}, %s)" for name in _COLUMNS)
    try:
        with pg_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    f"""
                    UPDATE crm_leads
                       SET {assignments},
                           utm_captured_at = COALESCE(utm_captured_at, NOW())
                     WHERE sqlite_lead_id = %s
                    """,
                    [*values, int(lead_id)],
                )
            conn.commit()
        return True
    except Exception as exc:
        logger.warning("lead_utm_write_failed lead_id=%s error=%s", int(lead_id), mask_text(type(exc).__name__))
        return False
