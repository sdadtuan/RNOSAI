"""Measure data age by action. Logs the verdict and does not block."""
from __future__ import annotations

import logging
from datetime import datetime
from typing import Any

logger = logging.getLogger(__name__)

# Spec data_freshness.max_age_minutes_by_action.
MAX_AGE_MINUTES = {
    "protective": 30,
    "budget_change": 30,
    "structure_or_creative": 1440,
}


def check_action_freshness(action: str, last_sync: datetime | None, now: datetime) -> dict[str, Any]:
    limit = MAX_AGE_MINUTES.get(action)
    if limit is None or last_sync is None:
        logger.info("freshness action=%s verdict=UNCONFIGURED blocks=0", action)
        return {"action": action, "verdict": "UNCONFIGURED", "blocks": False}
    current = now if now.tzinfo else now.replace(tzinfo=last_sync.tzinfo)
    seen = last_sync if last_sync.tzinfo else last_sync.replace(tzinfo=current.tzinfo)
    age = (current - seen).total_seconds() / 60.0
    verdict = "STALE" if age > limit else "PASS"
    logger.info("freshness action=%s verdict=%s blocks=0", action, verdict)
    return {"action": action, "verdict": verdict, "age_minutes": age, "limit": limit, "blocks": False}
