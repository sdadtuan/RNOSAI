"""Insert and read Meta agent rows through a caller-supplied Postgres connection."""
from __future__ import annotations

import json
import uuid
from typing import Any


def _id() -> str:
    return str(uuid.uuid4())


ENTITY_PARENT_COLUMNS = ("parent_adset_id", "parent_campaign_id")


def save_entity(conn: Any, entity: dict[str, Any]) -> str:
    """The S2-4 parent columns are sent only when set, so a database without them still takes rows without parents."""
    row_id = _id()
    parents = [name for name in ENTITY_PARENT_COLUMNS if entity.get(name)]
    columns = ", ".join(["id", "tenant_id", "external_id", "entity_type", "learning_status", "learning_conversions",
                         "last_significant_edit_at", "cooldown_until", *parents])
    marks = ", ".join(["%s::uuid", "%s::uuid", "%s", "%s", "%s", "%s", "%s", "%s"] + ["%s"] * len(parents))
    with conn.cursor() as cur:
        cur.execute(
            f"INSERT INTO meta_entities ({columns}) VALUES ({marks})",
            (
                row_id,
                entity["tenant_id"],
                entity["external_id"],
                entity.get("entity_type") or "adset",
                entity.get("learning_status") or "UNKNOWN",
                entity.get("learning_conversions"),
                entity.get("last_significant_edit_at"),
                entity.get("cooldown_until"),
                *(str(entity[name]) for name in parents),
            ),
        )
    return row_id


def load_entity(conn: Any, tenant_id: str, external_id: str) -> dict[str, Any] | None:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT learning_status, learning_conversions
            FROM meta_entities
            WHERE tenant_id = %s::uuid AND external_id = %s
            ORDER BY created_at DESC
            LIMIT 1
            """,
            (tenant_id, external_id),
        )
        row = cur.fetchone()
    if not row:
        return None
    return {"learning_status": row[0], "learning_conversions": row[1]}


def save_snapshot(conn: Any, snapshot: dict[str, Any]) -> str:
    row_id = _id()
    body = {key: value for key, value in snapshot.items() if key not in {"writes_meta"}}
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, learning_status, body)
            VALUES (%s::uuid, %s::uuid, %s, %s, %s::jsonb)
            """,
            (
                row_id,
                snapshot["tenant_id"],
                snapshot["external_id"],
                snapshot.get("learning_status") or "UNKNOWN",
                json.dumps(body, default=str),
            ),
        )
    return row_id


def load_snapshot_status(conn: Any, tenant_id: str, external_id: str) -> str | None:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT learning_status FROM meta_entity_snapshots
            WHERE tenant_id = %s::uuid AND external_id = %s
            ORDER BY captured_at DESC
            LIMIT 1
            """,
            (tenant_id, external_id),
        )
        row = cur.fetchone()
    return None if not row else str(row[0])


def load_snapshot_daily_budget(conn: Any, tenant_id: str, external_id: str) -> int | None:
    """daily_budget of the latest structure snapshot of one object in this tenant, or None when the snapshot has
    no positive whole-number budget (the snapshot body is whatever the sync stored; nothing is guessed)."""
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT body->>'daily_budget' FROM meta_entity_snapshots
            WHERE tenant_id = %s::uuid AND external_id = %s
            ORDER BY captured_at DESC
            LIMIT 1
            """,
            (tenant_id, external_id),
        )
        row = cur.fetchone()
    return budget_value(None if not row else row[0])


def budget_value(raw: Any) -> int | None:
    if raw is None or isinstance(raw, bool):
        return None
    text = str(raw).strip()
    if not text.isdigit():
        return None
    value = int(text)
    return value if value > 0 else None


def save_finding(conn: Any, tenant_id: str, finding: dict[str, Any]) -> str:
    row_id = _id()
    evidence = {"evidence": str(finding.get("evidence") or finding.get("note") or "")[:180]}
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_audit_findings (id, tenant_id, code, severity, object_id, evidence)
            VALUES (%s::uuid, %s::uuid, %s, %s, %s, %s::jsonb)
            """,
            (
                row_id,
                tenant_id,
                finding.get("code") or "",
                finding.get("severity") or "info",
                str(finding.get("object_id") or ""),
                json.dumps(evidence),
            ),
        )
    return row_id


def load_finding_codes(conn: Any, tenant_id: str) -> list[str]:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT code FROM meta_audit_findings WHERE tenant_id = %s::uuid ORDER BY code",
            (tenant_id,),
        )
        return [str(row[0]) for row in cur.fetchall()]


def save_health_snapshot(conn: Any, snapshot: dict[str, Any]) -> str:
    row_id = _id()
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_account_health_snapshots (
                id, tenant_id, ad_account_id, account_status, disable_reason,
                spend_cap, amount_spent, balance, age, is_prepay, funding_ok,
                method_type, rejected_ads_7d, rejected_ads_30d
            ) VALUES (
                %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s
            )
            """,
            (
                row_id,
                snapshot["tenant_id"],
                snapshot["ad_account_id"],
                snapshot["account_status"],
                snapshot["disable_reason"],
                snapshot.get("spend_cap"),
                snapshot.get("amount_spent"),
                snapshot.get("balance"),
                snapshot.get("age"),
                snapshot.get("is_prepay"),
                snapshot.get("funding_ok"),
                snapshot.get("method_type"),
                int(snapshot.get("rejected_ads_7d") or 0),
                int(snapshot.get("rejected_ads_30d") or 0),
            ),
        )
    return row_id


def load_health_status(conn: Any, tenant_id: str, ad_account_id: str) -> str | None:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT account_status FROM meta_account_health_snapshots
            WHERE tenant_id = %s::uuid AND ad_account_id = %s
            ORDER BY captured_at DESC
            LIMIT 1
            """,
            (tenant_id, ad_account_id),
        )
        row = cur.fetchone()
    return None if not row else str(row[0])


def save_checklist(conn: Any, *, tenant_id: str, item: str, value: Any, actor_id: str) -> str:
    row_id = _id()
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_onboarding_checklist (id, tenant_id, item, value, actor_id)
            VALUES (%s::uuid, %s::uuid, %s, %s::jsonb, %s)
            """,
            (row_id, tenant_id, item, json.dumps({"value": value}), actor_id),
        )
    return row_id


def load_checklist_actor(conn: Any, tenant_id: str, item: str) -> str | None:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT actor_id FROM meta_onboarding_checklist
            WHERE tenant_id = %s::uuid AND item = %s
            ORDER BY confirmed_at DESC
            LIMIT 1
            """,
            (tenant_id, item),
        )
        row = cur.fetchone()
    return None if not row else str(row[0])


def save_season(conn: Any, entry: dict[str, Any]) -> str:
    row_id = _id()
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_seasonality_calendar (
                id, tenant_id, client_id, date_from, date_to, label, expected_effect, factor
            ) VALUES (%s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s)
            """,
            (
                row_id,
                entry["tenant_id"],
                entry.get("client_id"),
                entry["date_from"],
                entry["date_to"],
                entry["label"],
                entry["expected_effect"],
                entry.get("factor"),
            ),
        )
    return row_id


def load_season_label(conn: Any, tenant_id: str) -> str | None:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT label FROM meta_seasonality_calendar WHERE tenant_id = %s::uuid ORDER BY created_at DESC LIMIT 1",
            (tenant_id,),
        )
        row = cur.fetchone()
    return None if not row else str(row[0])


def save_handoff(conn: Any, row: dict[str, Any]) -> str:
    row_id = _id()
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_handoffs (id, tenant_id, ad_account_id, reason_code, status)
            VALUES (%s::uuid, %s::uuid, %s, %s, %s)
            """,
            (row_id, row["tenant_id"], row["ad_account_id"], row["reason_code"], row.get("status") or "open"),
        )
    return row_id


def load_handoff_reason(conn: Any, tenant_id: str, ad_account_id: str) -> str | None:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT reason_code FROM meta_handoffs
            WHERE tenant_id = %s::uuid AND ad_account_id = %s AND status = 'open'
            ORDER BY created_at DESC
            LIMIT 1
            """,
            (tenant_id, ad_account_id),
        )
        row = cur.fetchone()
    return None if not row else str(row[0])


def save_signal_snapshot(conn: Any, row: dict[str, Any]) -> str:
    row_id = _id()
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_signal_quality_snapshots (
                id, tenant_id, dataset_id, event_name, snapshot_date,
                emq_score, match_keys, event_coverage_pct, dedupe, freshness, source
            ) VALUES (
                %s::uuid, %s::uuid, %s, %s, %s, %s, %s::jsonb, %s, %s::jsonb, %s::jsonb, %s
            )
            """,
            (
                row_id,
                row["tenant_id"],
                row["dataset_id"],
                row.get("event_name") or "",
                row["snapshot_date"],
                row.get("emq_score"),
                json.dumps(row.get("match_keys") or {}),
                row.get("event_coverage_pct"),
                json.dumps(row.get("dedupe")),
                json.dumps(row.get("freshness")),
                row.get("source") or "api",
            ),
        )
    return row_id


def load_signal_score(conn: Any, tenant_id: str, dataset_id: str) -> float | None:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT emq_score FROM meta_signal_quality_snapshots
            WHERE tenant_id = %s::uuid AND dataset_id = %s AND emq_score IS NOT NULL
            ORDER BY created_at DESC
            LIMIT 1
            """,
            (tenant_id, dataset_id),
        )
        row = cur.fetchone()
    return None if not row or row[0] is None else float(row[0])


def save_param_check(conn: Any, *, tenant_id: str, event_name: str, checks: dict[str, Any], ok: bool) -> str:
    row_id = _id()
    flags = {key: bool(value) for key, value in checks.items()}
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_capi_param_checks (id, tenant_id, event_name, checks, ok)
            VALUES (%s::uuid, %s::uuid, %s, %s::jsonb, %s)
            """,
            (row_id, tenant_id, event_name, json.dumps(flags), ok),
        )
    return row_id


def load_param_ok(conn: Any, tenant_id: str, event_name: str) -> bool | None:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT ok FROM meta_capi_param_checks
            WHERE tenant_id = %s::uuid AND event_name = %s
            ORDER BY checked_at DESC
            LIMIT 1
            """,
            (tenant_id, event_name),
        )
        row = cur.fetchone()
    return None if not row else bool(row[0])
