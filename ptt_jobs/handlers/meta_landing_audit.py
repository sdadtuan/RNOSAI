"""AUD-29 landing check. Reads running ads and client config inside the tenant.

The job payload is not a source of ads or of trusted config. An empty tenant
stops the job. A client with no approved config gets one finding, not one
finding per ad. No timer is installed.
"""
from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from typing import Any

from ptt_meta.alert_dispatch import MemoryDispatchStore, alert_dispatch_enabled, enqueue_alert
from ptt_meta.pg_rows import save_finding
from ptt_meta.preflight import TrustedConfig, load_trusted, preflight_enabled, run_preflight, save_check
from ptt_meta.tenant_scope import apply_connection_scope, current_tenant_id, tenant_context

logger = logging.getLogger(__name__)


def run_meta_landing_audit_job(
    job: dict[str, Any],
    *,
    now: Any | None = None,
    notify_store: Any | None = None,
    conn: Any | None = None,
    catalog: Any | None = None,
) -> dict[str, Any]:
    tenant_id = str(job.get("tenant_id") or "").strip()
    if not tenant_id:
        return {"ok": False, "skipped": True, "reason": "tenant_required", "findings": [], "write_requests": []}
    if not preflight_enabled():
        return {"ok": True, "skipped": True, "reason": "preflight_disabled", "findings": [], "write_requests": []}
    if catalog is None and conn is None:
        return {"ok": False, "skipped": True, "reason": "no_connection", "findings": [], "write_requests": []}
    reader = catalog if catalog is not None else SqlLandingCatalog(conn)
    moment = now or datetime.now(timezone.utc)
    saved: list[dict[str, Any]] = []
    try:
        with tenant_context(tenant_id):
            if conn is not None:
                apply_connection_scope(conn)
            groups: dict[str, list[dict[str, Any]]] = {}
            for ad in reader.running_ads():
                groups.setdefault(str(ad.get("client_id") or ""), []).append(ad)
            for client_id, ads in groups.items():
                trusted = reader.trusted(client_id)
                if not _configured(trusted):
                    saved.append(
                        _store_finding(
                            reader,
                            tenant_id=tenant_id,
                            client_id=client_id,
                            object_id=client_id or "client",
                            verdict="BLOCK",
                            evidence="chưa cấu hình",
                            notify_store=notify_store,
                            now=moment,
                        )
                    )
                    continue
                for ad in ads:
                    result = run_preflight(ad, trusted=trusted)
                    if result.get("verdict") == "PASS":
                        continue
                    object_id = str(ad.get("id") or ad.get("object_ref") or "")
                    saved.append(
                        _store_finding(
                            reader,
                            tenant_id=tenant_id,
                            client_id=client_id,
                            object_id=object_id,
                            verdict=str(result.get("verdict") or "BLOCK"),
                            evidence="landing_check_failed",
                            notify_store=notify_store,
                            now=moment,
                        )
                    )
    except Exception as exc:
        logger.warning("landing_audit_failed exception=%s", type(exc).__name__)
        return {"ok": False, "skipped": False, "reason": type(exc).__name__, "findings": saved, "write_requests": []}
    return {"ok": True, "skipped": False, "findings": saved, "write_requests": []}


def _configured(trusted: TrustedConfig) -> bool:
    return bool(
        trusted.loaded
        and trusted.industry
        and trusted.allowed_domains is not None
        and trusted.allowed_locations is not None
    )


def _dedupe(tenant_id: str, client_id: str, object_id: str) -> str:
    return f"aud-29:{tenant_id}:{client_id}:{object_id}"


def _store_finding(
    reader: Any,
    *,
    tenant_id: str,
    client_id: str,
    object_id: str,
    verdict: str,
    evidence: str,
    notify_store: Any | None,
    now: datetime,
) -> dict[str, Any]:
    key = _dedupe(tenant_id, client_id, object_id)
    finding = {
        "object_id": object_id,
        "client_id": client_id,
        "code": "AUD-29",
        "severity": "critical",
        "verdict": verdict,
        "evidence": evidence,
        "dedupe_key": key,
    }
    reader.save_finding(finding)
    if alert_dispatch_enabled() and isinstance(notify_store, MemoryDispatchStore):
        enqueue_alert(
            notify_store,
            tenant_id=tenant_id,
            alert_id=key,
            alert_type="landing_critical",
            severity="critical",
            dedupe_key=key,
            client_label="client",
            detail=evidence,
            recipient="admin",
            now=now,
            zalo_on=False,
        )
    return finding


class SqlLandingCatalog:
    """Reads ads and the approved client config for the current tenant only."""

    def __init__(self, conn: Any) -> None:
        self.conn = conn

    def running_ads(self) -> list[dict[str, Any]]:
        tenant = current_tenant_id()
        with self.conn.cursor() as cur:
            cur.execute(
                """
                SELECT e.external_id, s.body
                FROM meta_entities e
                JOIN LATERAL (
                    SELECT body FROM meta_entity_snapshots
                    WHERE tenant_id = e.tenant_id AND external_id = e.external_id
                    ORDER BY captured_at DESC
                    LIMIT 1
                ) s ON TRUE
                WHERE e.tenant_id = %s::uuid AND e.entity_type = 'ad'
                """,
                (tenant,),
            )
            rows = cur.fetchall()
        ads: list[dict[str, Any]] = []
        for external_id, body in rows:
            if isinstance(body, str):
                body = json.loads(body)
            payload = body or {}
            status = str(payload.get("status") or "").lower()
            if status not in {"active", "running"}:
                continue
            ads.append(
                {
                    "id": external_id,
                    "client_id": payload.get("client_id"),
                    "landing_url": payload.get("landing_url"),
                    "text": payload.get("text") or "",
                    "keywords": payload.get("keywords") or [],
                    "target_countries": payload.get("target_countries") or [],
                    "special_ad_categories": payload.get("special_ad_categories") or [],
                    "landing_probe": payload.get("landing_probe"),
                    "object_ref": external_id,
                }
            )
        return ads

    def trusted(self, client_id: str) -> TrustedConfig:
        return load_trusted(self.conn, {"client_id": client_id})

    def save_finding(self, finding: dict[str, Any]) -> None:
        tenant = current_tenant_id() or ""
        save_finding(self.conn, tenant, finding)
        client_id = str(finding.get("client_id") or "")
        if not client_id:
            return
        save_check(
            self.conn,
            {"client_id": client_id, "object_ref": finding.get("object_id")},
            {
                "ran": True,
                "verdict": finding.get("verdict") or "BLOCK",
                "ruleset_version": "gd2-c10",
                "checks": [{"rule_id": "AUD-29", "verdict": finding.get("verdict") or "BLOCK"}],
            },
        )
