"""Recommendation ingest hook. No timer is installed (Q-N7 is still a proposal)."""
from __future__ import annotations

from typing import Any

from ptt_meta.recommendations import recommendations_enabled


def run_meta_recommendations_job(job: dict[str, Any]) -> dict[str, Any]:
    del job
    if not recommendations_enabled():
        return {"ok": True, "skipped": True, "reason": "recommendations_disabled"}
    return {"ok": True, "skipped": True, "reason": "timer_not_installed", "note": "Q-N7"}
