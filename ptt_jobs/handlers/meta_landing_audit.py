"""AUD-29 landing check for ads the caller already loaded. No timer is installed."""
from __future__ import annotations

from typing import Any

from ptt_meta.alert_dispatch import MemoryDispatchStore, alert_dispatch_enabled, enqueue_alert
from ptt_meta.preflight import TrustedConfig, audit_landing_pages, preflight_enabled


def run_meta_landing_audit_job(job: dict[str, Any], *, now: Any | None = None, notify_store: Any | None = None) -> dict[str, Any]:
    del now
    if not preflight_enabled():
        return {"ok": True, "skipped": True, "reason": "preflight_disabled", "findings": []}
    trusted = job.get("trusted")
    if not isinstance(trusted, TrustedConfig):
        trusted = TrustedConfig(loaded=False)
    reports = audit_landing_pages(list(job.get("ads") or []), trusted=trusted)
    findings = [row for row in reports if row["verdict"] != "PASS"]
    notified = 0
    if findings and alert_dispatch_enabled() and notify_store is not None:
        from datetime import datetime, timezone

        enqueue_alert(
            notify_store,
            tenant_id=str(job.get("tenant_id") or ""),
            alert_id="aud-29",
            alert_type="landing_critical",
            severity="critical",
            dedupe_key="aud-29",
            client_label="client",
            detail="landing_check_failed",
            recipient="admin",
            now=datetime.now(timezone.utc),
            zalo_on=False,
        )
        notified = 1
    return {"ok": True, "skipped": False, "findings": findings, "notified": notified, "write_requests": []}
