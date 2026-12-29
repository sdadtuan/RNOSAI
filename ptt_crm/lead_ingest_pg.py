"""PostgreSQL-primary lead ingest for worker (Phase 2 — no SQLite OLTP commit)."""
from __future__ import annotations

import json
import logging
import re
from datetime import datetime, timezone
from typing import Any

from crm_lead_store import normalize_email, normalize_phone
from ptt_crm.lead_sync import _normalize_uuid, _parse_meta, _parse_ts, upsert_pg_lead
from ptt_jobs.db import json_dumps, pg_available, pg_connection

logger = logging.getLogger(__name__)

_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.I,
)


def _utc_ts() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _default_source(channel: str) -> str:
    ch = (channel or "").lower()
    if ch in {"meta", "facebook"}:
        return "facebook"
    return ch or "webhook"


def _external_lead_id(item: dict[str, Any], channel: str) -> str | None:
    meta = item.get("meta") if isinstance(item.get("meta"), dict) else {}
    ch = (channel or "").lower()
    if ch in {"meta", "facebook"}:
        ext = str(meta.get("facebook_leadgen_id") or item.get("external_lead_id") or "").strip()
        return ext or None
    if ch == "zalo":
        ext = str(meta.get("zalo_lead_id") or item.get("external_lead_id") or "").strip()
        return ext or None
    ext = str(item.get("external_lead_id") or meta.get("external_lead_id") or "").strip()
    return ext or None


def _parse_pg_meta(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return dict(raw)
    try:
        meta = json.loads(raw or "{}")
    except (json.JSONDecodeError, TypeError):
        meta = {}
    return meta if isinstance(meta, dict) else {}


def _pg_phone_norm_expr(column: str = "phone") -> str:
    return f"""
        CASE
            WHEN regexp_replace({column}, '[^0-9]', '', 'g') ~ '^84'
            THEN '0' || substring(regexp_replace({column}, '[^0-9]', '', 'g') from 3)
            ELSE regexp_replace({column}, '[^0-9]', '', 'g')
        END
    """


def resolve_project_for_lead_ingest_pg(
    *,
    re_project_id: int | None = None,
    re_project_code: str | None = None,
    utm_campaign: str | None = None,
    ingest_site: str | None = None,
) -> int | None:
    """Resolve website/form RE attribution using the PostgreSQL project tables."""
    with pg_connection() as conn:
        with conn.cursor() as cur:
            if re_project_id is not None:
                try:
                    candidate = int(re_project_id)
                except (TypeError, ValueError):
                    candidate = 0
                if candidate > 0:
                    cur.execute("SELECT id FROM crm_re_projects WHERE id = %s", (candidate,))
                    row = cur.fetchone()
                    if row:
                        return int(row[0])

            code = str(re_project_code or "").strip()
            if code:
                cur.execute(
                    "SELECT id FROM crm_re_projects WHERE lower(trim(code)) = lower(%s)",
                    (code,),
                )
                row = cur.fetchone()
                if row:
                    return int(row[0])

            for raw_route in (utm_campaign, ingest_site):
                route_key = str(raw_route or "").strip()
                if not route_key:
                    continue
                cur.execute(
                    """
                    SELECT w.project_id
                    FROM crm_re_project_website_routes w
                    JOIN crm_re_project_lead_config c ON c.project_id = w.project_id
                    WHERE w.route_key = %s
                      AND w.active = 1
                      AND c.enabled = 1
                      AND c.webhook_enabled = 1
                    """,
                    (route_key,),
                )
                row = cur.fetchone()
                if row:
                    return int(row[0])
    return None


def fetch_pg_lead_by_id(lead_id: int) -> dict[str, Any] | None:
    with pg_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT sqlite_lead_id, full_name, phone, email, status, source,
                       owner_id, is_duplicate, meta_json, agency_client_id,
                       channel, external_lead_id, campaign_id, received_at, created_at
                FROM crm_leads
                WHERE sqlite_lead_id = %s
                LIMIT 1
                """,
                (int(lead_id),),
            )
            row = cur.fetchone()
            if not row:
                return None
            cols = [d[0] for d in cur.description]
            return dict(zip(cols, row))


def find_pg_contact_duplicates(
    *,
    phone: str = "",
    email: str = "",
    exclude_id: int | None = None,
    b2b_project_id: str | None = None,
) -> list[dict[str, Any]]:
    ph = normalize_phone(phone)
    em = normalize_email(email)
    if not ph and not em:
        return []
    clauses = ["COALESCE(is_duplicate, FALSE) IS NOT TRUE"]
    params: list[Any] = []
    sub: list[str] = []
    if ph:
        sub.append(f"{_pg_phone_norm_expr()} = %s")
        params.append(ph)
    if em:
        sub.append("lower(trim(email)) = %s")
        params.append(em)
    clauses.append("(" + " OR ".join(sub) + ")")
    if exclude_id:
        clauses.append("sqlite_lead_id <> %s")
        params.append(int(exclude_id))
    if b2b_project_id is not None:
        clauses.append("b2b_project_id IS NOT DISTINCT FROM %s::uuid")
        params.append(b2b_project_id)
    with pg_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                f"""
                SELECT sqlite_lead_id, full_name, phone, email, owner_id, is_duplicate, meta_json
                FROM crm_leads
                WHERE {' AND '.join(clauses)}
                ORDER BY sqlite_lead_id ASC
                LIMIT 5
                """,
                params,
            )
            rows = cur.fetchall()
            cols = [d[0] for d in cur.description]
            out: list[dict[str, Any]] = []
            for row in rows:
                rec = dict(zip(cols, row))
                rec["lead_id"] = int(rec["sqlite_lead_id"])
                out.append(rec)
            return out


def update_pg_lead_fields(
    lead_id: int,
    *,
    full_name: str | None = None,
    phone: str | None = None,
    email: str | None = None,
    status: str | None = None,
    owner_id: int | None = None,
    is_duplicate: bool | None = None,
    meta_json: dict[str, Any] | None = None,
    updated_by: str = "worker",
) -> None:
    sets: list[str] = ["synced_at = NOW()", "sync_version = crm_leads.sync_version + 1"]
    params: list[Any] = []
    if full_name is not None:
        sets.append("full_name = %s")
        params.append(full_name[:500])
    if phone is not None:
        sets.append("phone = %s")
        params.append(phone[:64])
    if email is not None:
        sets.append("email = %s")
        params.append(email[:240])
    if status is not None:
        sets.append("status = %s")
        params.append(status[:64])
    if owner_id is not None:
        sets.append("owner_id = %s")
        params.append(owner_id)
    if is_duplicate is not None:
        sets.append("is_duplicate = %s")
        params.append(bool(is_duplicate))
    if meta_json is not None:
        sets.append("meta_json = %s::jsonb")
        params.append(json_dumps(meta_json))
    sets.append("write_source = %s")
    params.append("worker")
    sets.append("updated_at = NOW()")
    sets.append("updated_by = %s")
    params.append(str(updated_by or "worker")[:120])
    params.append(int(lead_id))
    with pg_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                f"""
                UPDATE crm_leads SET {', '.join(sets)}
                WHERE sqlite_lead_id = %s
                """,
                params,
            )
        conn.commit()


def find_pg_lead_by_external(
    *,
    agency_client_id: str | None,
    channel: str,
    external_lead_id: str,
) -> int | None:
    if not external_lead_id:
        return None
    clauses = ["external_lead_id = %s", "COALESCE(is_duplicate, FALSE) IS NOT TRUE"]
    params: list[Any] = [external_lead_id]
    if agency_client_id:
        clauses.append("agency_client_id = %s::uuid")
        params.append(agency_client_id)
    if channel:
        clauses.append("lower(COALESCE(channel, '')) = %s")
        params.append(channel.strip().lower())
    with pg_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                f"""
                SELECT sqlite_lead_id FROM crm_leads
                WHERE {' AND '.join(clauses)}
                ORDER BY created_at DESC
                LIMIT 1
                """,
                params,
            )
            row = cur.fetchone()
            return int(row[0]) if row else None


def next_prod_lead_id(cur) -> int:
    cur.execute("SELECT nextval('crm_leads_prod_id_seq') AS next_id")
    row = cur.fetchone()
    lead_id = int(row[0] if row else 0)
    if lead_id <= 0 or lead_id >= 900_000_000:
        raise RuntimeError("prod_id_allocator_unavailable")
    return lead_id


def legacy_item_to_pg_record(
    item: dict[str, Any],
    *,
    lead_id: int,
    channel: str,
    client_id: str | None,
    default_source: str,
    ts: str,
) -> dict[str, Any]:
    meta = dict(item.get("meta") if isinstance(item.get("meta"), dict) else {})
    if item.get("re_project_id") not in (None, ""):
        meta["re_project_id"] = int(item["re_project_id"])
    if item.get("re_project_code"):
        meta["re_project_code"] = str(item["re_project_code"]).strip()[:120]
    if item.get("ingest_site"):
        meta["ingest_site"] = str(item["ingest_site"]).strip()[:120]
    if client_id:
        meta.setdefault("agency_client_id", client_id)
    if item.get("lead_flow_kind"):
        meta["lead_flow_kind"] = str(item["lead_flow_kind"])
    name = str(item.get("full_name") or "").strip() or str(item.get("phone") or item.get("email") or "Lead")
    phone = str(item.get("phone") or "").strip()
    email = str(item.get("email") or "").strip()
    try:
        from ptt_crm.lead_meeting_prep.tier1_hints import enrich_lead_meta_for_lmp

        meta = enrich_lead_meta_for_lmp(meta, phone=phone, email=email, item=item)
    except Exception:
        pass
    ext = _external_lead_id(item, channel)
    campaign_id = str(item.get("campaign_id") or meta.get("campaign_id") or "").strip() or None
    parsed_ts = _parse_ts(ts) or _parse_ts(_utc_ts())
    return {
        "sqlite_lead_id": lead_id,
        "full_name": name[:500],
        "phone": phone[:64],
        "email": email[:240],
        "status": str(item.get("status") or "new")[:64],
        "source": str(item.get("source") or default_source)[:64],
        "owner_id": int(item["owner_id"]) if item.get("owner_id") not in (None, "") else None,
        "is_duplicate": False,
        "meta_json": json_dumps(meta),
        "agency_client_id": _normalize_uuid(client_id),
        "owner_company_id": _normalize_uuid(item.get("owner_company_id")),
        "b2b_project_id": _normalize_uuid(item.get("b2b_project_id")),
        "channel": (channel or meta.get("channel") or "")[:32],
        "external_lead_id": ext,
        "campaign_id": campaign_id,
        "received_at": parsed_ts,
        "created_at": parsed_ts,
    }


def insert_pg_lead_record(record: dict[str, Any]) -> None:
    upsert_pg_lead(record, write_source="worker")


def ingest_legacy_item_pg(
    item: dict[str, Any],
    *,
    channel: str,
    client_id: str | None,
    default_source: str,
    ts: str,
) -> dict[str, Any]:
    """Insert one lead into PG; return status dict compatible with webhook processors."""
    ext = _external_lead_id(item, channel)
    agency_uuid = _normalize_uuid(client_id)
    if ext:
        existing = find_pg_lead_by_external(
            agency_client_id=agency_uuid,
            channel=channel,
            external_lead_id=ext,
        )
        if existing:
            return {
                "status": "duplicate_seen",
                "lead_id": existing,
                "message": f"Lead external {ext} đã tồn tại (PG #{existing})",
            }

    name = str(item.get("full_name") or "").strip()
    phone = str(item.get("phone") or "").strip()
    email = str(item.get("email") or "").strip()
    if not name:
        name = phone or email or "Lead webhook"
    if not normalize_phone(phone) and not normalize_email(email):
        if not ext:
            return {"status": "skipped", "message": "Thiếu phone/email", "full_name": name}

    b2b_project_id = _normalize_uuid(item.get("b2b_project_id"))
    dup_matches = find_pg_contact_duplicates(phone=phone, email=email, b2b_project_id=b2b_project_id)
    if dup_matches:
        primary_id = int(dup_matches[0].get("lead_id") or dup_matches[0].get("sqlite_lead_id") or 0)
        if primary_id:
            return {
                "status": "duplicate_seen",
                "lead_id": primary_id,
                "message": f"Lead trùng SĐT/email trong dự án (PG #{primary_id})",
            }

    with pg_connection() as conn:
        with conn.cursor() as cur:
            lead_id = next_prod_lead_id(cur)
    record = legacy_item_to_pg_record(
        item,
        lead_id=lead_id,
        channel=channel,
        client_id=client_id,
        default_source=default_source,
        ts=ts,
    )
    insert_pg_lead_record(record)
    try:
        from ptt_crm.lead_utm_write import write_lead_utm_columns

        write_lead_utm_columns(lead_id, item)
    except Exception as exc:
        logger.warning("lead_utm_write_failed lead_id=%s error=%s", lead_id, type(exc).__name__)
    status = "created_unassigned" if record.get("owner_id") is None else "created_assigned"
    return {
        "status": status,
        "lead_id": lead_id,
        "full_name": record["full_name"],
        "external_lead_id": ext,
    }


def ingest_webhook_leads_pg(
    items: list[dict[str, Any]],
    *,
    channel: str,
    client_id: str | None,
    default_source: str,
    created_by: str,
    ts: str,
    webhook_slug: str | None = None,
) -> dict[str, Any]:
    """PG-primary ingest — mirrors ingest_webhook_leads result shape."""
    source = default_source or _default_source(channel)
    results: list[dict[str, Any]] = []
    for raw in items:
        item = dict(raw)
        if webhook_slug:
            meta = item.setdefault("meta", {})
            if isinstance(meta, dict):
                meta.setdefault("webhook_slug", webhook_slug)
        if client_id and client_id not in {"", "unknown"}:
            meta = item.setdefault("meta", {})
            if isinstance(meta, dict):
                meta.setdefault("agency_client_id", client_id)
        try:
            out = ingest_legacy_item_pg(
                item,
                channel=channel,
                client_id=client_id,
                default_source=source,
                ts=ts,
            )
            results.append(out)
        except Exception as exc:
            logger.exception("pg ingest item failed: %s", exc)
            results.append({"status": "error", "message": str(exc), "item": item.get("full_name")})

    created_statuses = {"created_assigned", "created_unassigned", "duplicate_linked"}
    if source == "facebook":
        created_statuses = {"created_assigned", "created_unassigned"}
    created = [r for r in results if r.get("status") in created_statuses]
    return {
        "created_ids": [int(r["lead_id"]) for r in created if r.get("lead_id")],
        "created_count": len(created),
        "skipped": [r for r in results if r.get("status") not in created_statuses],
        "results": results,
    }


def shadow_sync_created(lead_ids: list[int]) -> None:
    if not lead_ids:
        return
    from ptt_crm.config import lead_shadow_sync_enabled

    if not lead_shadow_sync_enabled():
        return
    try:
        from ptt_crm.lead_shadow_sync import sync_shadow_lead_ids

        sync_shadow_lead_ids(lead_ids)
    except Exception as exc:
        logger.warning("shadow sync after pg ingest: %s", exc)


def process_ingest_lead_payload_pg(
    payload: dict[str, Any],
    *,
    correlation_id: str | None = None,
) -> dict[str, Any]:
    if not pg_available():
        return {"ok": False, "error": "pg_unavailable_for_primary_write"}

    lead_dict = payload.get("lead") if isinstance(payload.get("lead"), dict) else payload
    channel = str(payload.get("channel") or lead_dict.get("channel") or "meta")
    client_id = str(payload.get("client_id") or lead_dict.get("client_id") or "").strip()
    client_id_norm = client_id if client_id not in {"", "unknown"} else None
    b2b_project_id = _normalize_uuid(payload.get("b2b_project_id") or lead_dict.get("b2b_project_id"))
    owner_company_id = _normalize_uuid(payload.get("owner_company_id") or lead_dict.get("owner_company_id"))
    lead_flow_kind = str(payload.get("lead_flow_kind") or lead_dict.get("lead_flow_kind") or "").strip() or None

    from ptt_channel.mappers import normalized_lead_to_legacy

    legacy_item = normalized_lead_to_legacy(lead_dict)
    project_hints = (
        legacy_item.get("re_project_id"),
        legacy_item.get("re_project_code"),
        legacy_item.get("utm_campaign"),
        legacy_item.get("ingest_site"),
    )
    if any(value not in (None, "") for value in project_hints):
        resolved_re_project_id = resolve_project_for_lead_ingest_pg(
            re_project_id=legacy_item.get("re_project_id"),
            re_project_code=legacy_item.get("re_project_code"),
            utm_campaign=legacy_item.get("utm_campaign"),
            ingest_site=legacy_item.get("ingest_site"),
        )
        if resolved_re_project_id is not None:
            legacy_item["re_project_id"] = resolved_re_project_id
        else:
            legacy_item.pop("re_project_id", None)
    if client_id_norm:
        meta = legacy_item.setdefault("meta", {})
        if isinstance(meta, dict):
            meta["agency_client_id"] = client_id_norm
    if b2b_project_id:
        legacy_item["b2b_project_id"] = b2b_project_id
    if owner_company_id:
        legacy_item["owner_company_id"] = owner_company_id
    if lead_flow_kind:
        legacy_item["lead_flow_kind"] = lead_flow_kind

    source = _default_source(channel)
    ts = _utc_ts()

    result = ingest_webhook_leads_pg(
        [legacy_item],
        channel=channel,
        client_id=client_id_norm,
        default_source=source,
        created_by="ptt_worker",
        ts=ts,
        webhook_slug=f"v1_{channel}",
    )

    created_ids = list(result.get("created_ids") or [])
    shadow_sync_created(created_ids)

    from ptt_jobs.events import emit_domain_event

    for lead_id in created_ids:
        emit_domain_event(
            "LeadCreated",
            "lead",
            str(lead_id),
            {
                "lead_id": lead_id,
                "channel": channel,
                "client_id": client_id_norm,
                "external_lead_id": lead_dict.get("external_lead_id"),
                "write_path": "pg_primary",
                "canonical_event": "tenant.lead.created",
            },
            correlation_id=correlation_id,
        )
        try:
            from ptt_crm.timeline_events import (
                build_attribution_from_legacy_item,
                record_lead_ingested_timeline,
            )

            record_lead_ingested_timeline(
                lead_id=int(lead_id),
                channel=channel,
                client_id=client_id_norm,
                external_lead_id=str(lead_dict.get("external_lead_id") or "") or None,
                source=source,
                attribution=build_attribution_from_legacy_item(legacy_item, channel),
                correlation_id=correlation_id,
            )
        except Exception as exc:
            logger.debug("timeline after pg ingest skipped: %s", exc)
        if client_id_norm:
            try:
                from ptt_meta.capi_dispatch import enqueue_capi_lead_dispatch

                enqueue_capi_lead_dispatch(
                    lead_id=int(lead_id),
                    client_id=client_id_norm,
                    external_lead_id=str(lead_dict.get("external_lead_id") or "") or None,
                    correlation_id=correlation_id,
                )
            except Exception as exc:
                logger.debug("capi enqueue skipped: %s", exc)
        try:
            from ptt_crm.ai_score_enqueue import enqueue_score_lead_job

            enqueue_score_lead_job(
                lead_id=int(lead_id),
                client_id=client_id_norm,
                correlation_id=correlation_id,
            )
        except Exception as exc:
            logger.debug("score_lead enqueue skipped: %s", exc)

    return {
        "ok": True,
        "created_count": result.get("created_count", 0),
        "created_ids": created_ids,
        "skipped": result.get("skipped", []),
        "results": result.get("results"),
        "write_path": "pg_primary",
    }
