"""Replay production playbooks on history. A decision at t sees only earlier rows.

Thresholds that are still null do not become a pass or a fail. The run is not
ready for L2. Nothing here writes to Meta, opens a change request, or changes
autonomy.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import uuid4

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.policy_params import basis_points, policy_param
from ptt_meta.rec_pause import read_pin_state
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

FLAG = "PTT_META_AGENT_BACKTEST_ENABLED"
CODE_VERSION = "gd2-c12"
UNSET_REASON = "chưa có ngưỡng"
PLATFORM_CAP_BP = basis_points(10)


def backtest_enabled() -> bool:
    return flag_enabled(FLAG)


def production_engines() -> dict[str, Any]:
    """The same functions the live loop calls. Backtest does not keep a copy."""
    from ptt_meta.rec_allocation import propose_allocation
    from ptt_meta.rec_fatigue import propose_fatigue_pauses
    from ptt_meta.rec_learning import propose_consecutive_breach, propose_merge, propose_scale_step
    from ptt_meta.rec_pause import propose_pauses

    return {
        "PB-02": propose_pauses,
        "PB-03": propose_fatigue_pauses,
        "PB-04": propose_allocation,
        "PB-12": propose_merge,
        "PB-13": propose_consecutive_breach,
        "PB-14": propose_scale_step,
    }


def run_backtest(
    conn: Any,
    *,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    playbook: str,
    seed: str,
    period_start: datetime | None = None,
    period_end: datetime | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    empty = {"ok": False, "skipped": True, "l2_ready": False, "cr_ids": [], "write_requests": [], "passed": None}
    if not str(tenant_id or "").strip() or not str(client_id or "").strip():
        return {**empty, "reason": "tenant_required"}
    if not backtest_enabled():
        return {**empty, "ok": True, "reason": "backtest_disabled"}
    if conn is None:
        return {**empty, "reason": "no_connection"}
    moment = period_end or now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    if period_start is None:
        return {**empty, "ok": True, "reason": "period_required", "l2_ready": False}
    if period_start.tzinfo is None:
        period_start = period_start.replace(tzinfo=timezone.utc)
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        from ptt_meta.agent_loop import fetch_owned_insights, fetch_owned_snapshots

        history = fetch_owned_snapshots(
            conn,
            client_id=client_id,
            ad_account_id=ad_account_id,
            period_start=period_start,
            period_end=moment,
        )
        insights = fetch_owned_insights(
            conn,
            client_id=client_id,
            ad_account_id=ad_account_id,
            period_start=period_start,
            period_end=moment,
        )
        decisions = _load_decisions(conn, client_id, tenant_id)
        pin_rows, pin_assumption = _pin_rows(conn, client_id)
    steps = _steps(period_start, moment)
    activations = _replay(
        playbook,
        history,
        insights,
        pin_rows,
        pin_assumption,
        tenant_id,
        client_id,
        steps,
        seed,
    )
    compared = _match(activations, decisions, tenant_id, client_id, playbook)
    rate = compared["agreement_rate"]
    violations = sum(1 for item in activations if item["cap_violation"])
    allow = policy_param("backtest.allow_cap_violations").value
    min_agree = policy_param("backtest.min_agreement_rate").value
    max_unmatched = policy_param("backtest.max_false_positive_rate").value
    min_history = policy_param("backtest.min_history_days").value
    shadow_rate_min = policy_param("shadow.min_agreement_rate").value
    history_days = _history_days(history)
    thresholds_missing = any(value is None for value in (min_agree, max_unmatched, min_history, shadow_rate_min))
    cap_ok = None if allow is None else violations <= int(allow)
    passed = None if thresholds_missing else False
    reason = UNSET_REASON if thresholds_missing else "không đạt"
    if (
        not thresholds_missing
        and cap_ok is True
        and rate is not None
        and compared["unmatched_rate"] is not None
        and rate >= float(min_agree)
        and compared["unmatched_rate"] <= float(max_unmatched)
        and history_days >= int(min_history)
        and pin_assumption is None
    ):
        passed = True
        reason = "đạt"
    l2_ready = passed is True and cap_ok is True and pin_assumption is None
    metrics = {
        "activations": len(activations),
        "activation_times": [item["at"].isoformat() for item in activations],
        "object_ids": [item["object_id"] for item in activations],
        "agreement_rate": rate,
        "unmatched_rate": compared["unmatched_rate"],
        "no_action_matched": compared["no_action_matched"],
        "cap_violations": violations,
        "allow_cap_violations": allow,
        "history_days": history_days,
        "min_history_days": min_history,
        "min_agreement_rate": min_agree,
        "max_false_positive_rate": max_unmatched,
        "shadow_min_agreement_rate": shadow_rate_min,
        "steps": len(steps),
        "step_minutes": policy_param("backtest.step_minutes").value,
        "step_source": "backtest.step_minutes" if policy_param("backtest.step_minutes").value is not None else "agent_loop_hour_bucket",
        "pins": "as_of",
        "pin_assumption": pin_assumption,
        "look_ahead": False,
        "assumption": "quyet dinh tai t chi dung snapshot va insight co moc truoc t",
        "seed": str(seed),
    }
    row = {
        "id": str(uuid4()),
        "tenant_id": tenant_id,
        "client_id": client_id,
        "ad_account_id": ad_account_id,
        "rule_or_playbook": playbook,
        "code_version": CODE_VERSION,
        "seed": str(seed),
        "period_start": history[0]["captured_at"] if history else None,
        "period_end": moment,
        "metrics": metrics,
        "passed": passed,
        "reason": reason,
        "l2_ready": l2_ready,
    }
    _save(conn, row)
    return {
        "ok": True,
        "skipped": False,
        "passed": passed,
        "reason": reason,
        "l2_ready": l2_ready,
        "code_version": CODE_VERSION,
        "metrics": metrics,
        "cr_ids": [],
        "write_requests": [],
        "row_id": row["id"],
    }


def _steps(start: datetime, end: datetime) -> list[datetime]:
    """Hour buckets, the same grain as the agent loop, unless step_minutes is set."""
    from ptt_meta.agent_loop import time_bucket

    raw = policy_param("backtest.step_minutes").value
    minutes = 60 if raw is None else int(raw)
    if minutes <= 0:
        minutes = 60
    cap = policy_param("backtest.max_steps").value
    cursor = start
    found: list[datetime] = []
    while cursor <= end:
        if raw is None:
            cursor = cursor.replace(minute=0, second=0, microsecond=0)
            if cursor < start:
                cursor = start
        if not found or time_bucket(found[-1]) != time_bucket(cursor) or raw is not None:
            found.append(cursor)
        if cap is not None and len(found) >= int(cap):
            break
        nxt = cursor + timedelta(minutes=minutes)
        if nxt <= cursor:
            break
        cursor = nxt
    if not found or found[-1] < end:
        if cap is None or len(found) < int(cap):
            found.append(end)
    return found


def _replay(
    playbook: str,
    history: list[dict[str, Any]],
    insights: list[dict[str, Any]],
    pin_rows: list[dict[str, Any]] | None,
    pin_assumption: str | None,
    tenant_id: str,
    client_id: str,
    steps: list[datetime],
    seed: str,
) -> list[dict[str, Any]]:
    from ptt_meta.agent_loop import _engine, materialize_inputs

    del pin_assumption
    if pin_rows is None or playbook not in production_engines():
        return []
    found: list[dict[str, Any]] = []
    for moment in steps:
        loaded = materialize_inputs(history, insights, now=moment, as_of=moment)
        loaded["pins"] = _pins_at(pin_rows, moment)
        proposals = _engine(playbook, loaded, tenant_id=tenant_id, client_id=client_id, now=moment)
        proposals = [row for row in proposals if row]
        for proposal in proposals:
            found.append(
                {
                    "at": moment,
                    "object_id": str(proposal.get("object_id") or ""),
                    "action": _label(proposal),
                    "cap_violation": _over_cap(proposal),
                    "seed": str(seed),
                }
            )
    found.sort(key=lambda item: (item["at"], item["object_id"], item["seed"]))
    return found


def _match(
    activations: list[dict[str, Any]],
    decisions: list[dict[str, Any]],
    tenant_id: str,
    client_id: str,
    playbook: str,
) -> dict[str, Any]:
    from ptt_meta.agent_loop import compare_shadow

    shadows = [
        {
            "tenant_id": tenant_id,
            "client_id": client_id,
            "object_ref": item["object_id"],
            "playbook_code": playbook,
            "action": item["action"],
            "proposed_at": item["at"],
        }
        for item in activations
    ]
    compared = compare_shadow(shadows, decisions)
    unmatched = None if not activations else compared["agent_only"] / len(activations)
    return {
        "agreement_rate": compared["agreement_rate"],
        "unmatched_rate": unmatched,
        "no_action_matched": compared["no_action_matched"],
    }


def _pins_at(rows: list[dict[str, Any]], moment: datetime) -> set[str]:
    active: set[str] = set()
    for row in rows:
        created = row.get("created_at")
        until = row.get("until_at")
        removed = row.get("removed_at")
        if not isinstance(created, datetime) or created >= moment:
            continue
        if isinstance(until, datetime) and until <= moment:
            continue
        if isinstance(removed, datetime) and removed <= moment:
            continue
        active.add(str(row["object_id"]))
    return active


def _pin_rows(conn: Any, client_id: str) -> tuple[list[dict[str, Any]] | None, str | None]:
    tenant = current_tenant()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.meta_object_pins')")
            if cur.fetchone()[0] is None:
                return None, "không có bảng pin nên không dựng lại được trạng thái tại t"
            cur.execute(
                """
                SELECT object_id, created_at, until_at
                FROM meta_object_pins
                WHERE tenant_id = %s::uuid AND client_id = %s::uuid
                """,
                (tenant, client_id),
            )
            pins = [
                {"object_id": row[0], "created_at": _aware(row[1]), "until_at": _aware(row[2]), "removed_at": None}
                for row in cur.fetchall()
            ]
            cur.execute("SELECT to_regclass('public.meta_agent_audit_log')")
            audit_table = cur.fetchone()[0]
    except Exception:
        return None, "không đọc được lịch sử pin"
    if audit_table is None:
        return pins, "không có lịch sử gỡ pin, pin đã xoá không dựng lại được"
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT action, object_ref, created_at
                FROM meta_agent_audit_log
                WHERE tenant_id = %s::uuid
                  AND action IN ('autonomy.pin.add', 'autonomy.pin.remove')
                ORDER BY created_at
                """,
                (tenant,),
            )
            events = cur.fetchall()
    except Exception:
        return pins, "không đọc được lịch sử gỡ pin"
    if not events and pins:
        return pins, "không có lịch sử gỡ pin, pin đã xoá không dựng lại được"
    return pins, None


def _aware(value: Any) -> datetime | None:
    if not isinstance(value, datetime):
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _over_cap(proposal: dict[str, Any]) -> bool:
    action = proposal.get("action")
    pct = action.get("pct") if isinstance(action, dict) else proposal.get("pct")
    if pct is None:
        return False
    try:
        return basis_points(pct) > PLATFORM_CAP_BP
    except (TypeError, ValueError):
        return False


def _label(proposal: dict[str, Any]) -> str:
    action = proposal.get("action")
    if isinstance(action, dict) and action.get("code"):
        return str(action["code"])
    return str(proposal.get("type") or proposal.get("code") or "")


def _history_days(history: list[dict[str, Any]]) -> int:
    if len(history) < 2:
        return 0
    span = history[-1]["captured_at"] - history[0]["captured_at"]
    return span.days


def _load_decisions(conn: Any, client_id: str, tenant_id: str) -> list[dict[str, Any]]:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT id::text, object_ref, field, new_value, detected_at
            FROM meta_human_decisions
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid
            ORDER BY detected_at, object_ref
            """,
            (current_tenant(), client_id),
        )
        fetched = cur.fetchall()
    rows = []
    for row_id, object_ref, field, new_value, detected in fetched:
        if not isinstance(detected, datetime):
            continue
        stamp = detected if detected.tzinfo else detected.replace(tzinfo=timezone.utc)
        rows.append(
            {
                "id": str(row_id),
                "tenant_id": tenant_id,
                "client_id": client_id,
                "object_ref": str(object_ref),
                "field": str(field or ""),
                "action": str(field or ""),
                "playbook_code": str(field or ""),
                "new_value": str(new_value or ""),
                "decided_at": stamp,
            }
        )
    return rows


def _save(conn: Any, row: dict[str, Any]) -> None:
    with tenant_context(str(row["tenant_id"])):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_backtest_runs (
                    id, tenant_id, client_id, ad_account_id, rule_or_playbook, code_version, seed,
                    period_start, period_end, metrics, passed, reason, l2_ready
                ) VALUES (
                    %s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s,
                    %s, %s, %s::jsonb, %s, %s, %s
                )
                """,
                (
                    row["id"],
                    row["tenant_id"],
                    row["client_id"],
                    row["ad_account_id"],
                    row["rule_or_playbook"],
                    row["code_version"],
                    row["seed"],
                    row["period_start"],
                    row["period_end"],
                    json.dumps(row["metrics"]),
                    row["passed"],
                    row["reason"],
                    row["l2_ready"],
                ),
            )


def current_tenant() -> str:
    from ptt_meta.tenant_scope import current_tenant_id

    return current_tenant_id() or ""
