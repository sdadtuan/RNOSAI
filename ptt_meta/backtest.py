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
    now: datetime | None = None,
) -> dict[str, Any]:
    empty = {"ok": False, "skipped": True, "l2_ready": False, "cr_ids": [], "write_requests": [], "passed": None}
    if not str(tenant_id or "").strip() or not str(client_id or "").strip():
        return {**empty, "reason": "tenant_required"}
    if not backtest_enabled():
        return {**empty, "ok": True, "reason": "backtest_disabled"}
    if conn is None:
        return {**empty, "reason": "no_connection"}
    moment = now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        history = _load_history(conn, client_id, ad_account_id)
        decisions = _load_decisions(conn, client_id)
        pins = read_pin_state(tenant_id, client_id, conn=conn)
    pin_ids = set(pins.ids) if pins.state == "known" else None
    activations = _replay(playbook, history, pin_ids, tenant_id, client_id, moment, seed)
    agreed = _agreements(activations, decisions)
    rate = None if not activations else agreed / len(activations)
    false_positive = None if not activations else (len(activations) - agreed) / len(activations)
    violations = sum(1 for item in activations if item["cap_violation"])
    allow = policy_param("backtest.allow_cap_violations").value
    min_agree = policy_param("backtest.min_agreement_rate").value
    max_fp = policy_param("backtest.max_false_positive_rate").value
    min_history = policy_param("backtest.min_history_days").value
    shadow_rate_min = policy_param("shadow.min_agreement_rate").value
    history_days = _history_days(history)
    thresholds_missing = any(value is None for value in (min_agree, max_fp, min_history, shadow_rate_min))
    cap_ok = None if allow is None else violations <= int(allow)
    passed = None if thresholds_missing else False
    reason = UNSET_REASON if thresholds_missing else "không đạt"
    if not thresholds_missing and cap_ok is True and rate is not None and false_positive is not None:
        if rate >= float(min_agree) and false_positive <= float(max_fp) and history_days >= int(min_history):
            passed = True
            reason = "đạt"
    l2_ready = passed is True and cap_ok is True
    metrics = {
        "activations": len(activations),
        "activation_times": [item["at"].isoformat() for item in activations],
        "agreement_rate": rate,
        "false_positive_rate": false_positive,
        "cap_violations": violations,
        "allow_cap_violations": allow,
        "history_days": history_days,
        "min_history_days": min_history,
        "min_agreement_rate": min_agree,
        "max_false_positive_rate": max_fp,
        "shadow_min_agreement_rate": shadow_rate_min,
        "pins": pins.state,
        "look_ahead": False,
        "assumption": "quyet dinh tai t chi dung snapshot co captured_at truoc t",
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


def _replay(
    playbook: str,
    history: list[dict[str, Any]],
    pins: set[str] | None,
    tenant_id: str,
    client_id: str,
    now: datetime,
    seed: str,
) -> list[dict[str, Any]]:
    engines = production_engines()
    engine = engines.get(playbook)
    if engine is None or pins is None:
        return []
    times = sorted({row["captured_at"] for row in history})
    if not times or times[-1] < now:
        times.append(now)
    found: list[dict[str, Any]] = []
    for moment in times:
        visible = _before(history, moment)
        proposals = _call_engine(engine, playbook, visible, pins, tenant_id, client_id, moment)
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


def _call_engine(
    engine: Any,
    playbook: str,
    visible: list[dict[str, Any]],
    pins: set[str],
    tenant_id: str,
    client_id: str,
    moment: datetime,
) -> list[dict[str, Any]]:
    bodies = [row["body"] for row in visible]
    if playbook == "PB-02":
        return list(engine(bodies, tenant_id=tenant_id, client_id=client_id, pins=pins))
    if playbook == "PB-03":
        return list(engine(bodies, tenant_id=tenant_id, client_id=client_id, pins=pins))
    if playbook == "PB-04":
        return [row for row in engine(bodies, tenant_id=tenant_id, pins=pins) if row]
    if playbook == "PB-12":
        return list(engine(bodies, now=moment, timezone_name="Asia/Ho_Chi_Minh", existing=[]))
    if playbook == "PB-13":
        rows = []
        for body in bodies:
            row = engine(body, [])
            if row:
                rows.append(row)
        return rows
    if playbook == "PB-14":
        rows = []
        for body in bodies:
            row = engine(body)
            if row and row.get("proposed") is not False:
                rows.append(row)
        return rows
    return []


def _before(history: list[dict[str, Any]], moment: datetime) -> list[dict[str, Any]]:
    latest: dict[str, dict[str, Any]] = {}
    for row in history:
        if row["captured_at"] < moment:
            latest[row["external_id"]] = row
    return [latest[key] for key in sorted(latest)]


def _agreements(activations: list[dict[str, Any]], decisions: list[dict[str, Any]]) -> int:
    window_hours = policy_param("shadow.match_window_hours").value
    if window_hours is None:
        return 0
    window = timedelta(hours=float(window_hours))
    used: set[int] = set()
    agreed = 0
    for action in activations:
        best = None
        best_delta = None
        for decision in decisions:
            if id(decision) in used:
                continue
            if decision["object_ref"] != action["object_id"]:
                continue
            if action["action"] not in {decision["field"], decision["new_value"]}:
                continue
            if not action["at"] <= decision["detected_at"] <= action["at"] + window:
                continue
            delta = (decision["detected_at"] - action["at"]).total_seconds()
            if best is None or best_delta is None or delta < best_delta:
                best = decision
                best_delta = delta
        if best is not None:
            used.add(id(best))
            agreed += 1
    return agreed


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


def _load_history(conn: Any, client_id: str, ad_account_id: str) -> list[dict[str, Any]]:
    with conn.cursor() as cur:
        cur.execute("SELECT to_regclass('public.meta_entity_snapshots')")
        if cur.fetchone()[0] is None:
            return []
        cur.execute(
            """
            SELECT external_id, body, captured_at
            FROM meta_entity_snapshots
            WHERE tenant_id = %s::uuid
            ORDER BY captured_at, external_id
            """,
            (current_tenant(),),
        )
        fetched = cur.fetchall()
    rows = []
    for external_id, body, captured in fetched:
        if isinstance(body, str):
            body = json.loads(body)
        if not isinstance(body, dict) or not isinstance(captured, datetime):
            continue
        if body.get("client_id") and str(body["client_id"]) != client_id:
            continue
        if body.get("ad_account_id") and str(body["ad_account_id"]) != ad_account_id:
            continue
        stamp = captured if captured.tzinfo else captured.replace(tzinfo=timezone.utc)
        rows.append({"external_id": str(external_id), "body": body, "captured_at": stamp})
    return rows


def _load_decisions(conn: Any, client_id: str) -> list[dict[str, Any]]:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT object_ref, field, new_value, detected_at
            FROM meta_human_decisions
            WHERE tenant_id = %s::uuid AND client_id = %s::uuid
            ORDER BY detected_at, object_ref
            """,
            (current_tenant(), client_id),
        )
        fetched = cur.fetchall()
    rows = []
    for object_ref, field, new_value, detected in fetched:
        if not isinstance(detected, datetime):
            continue
        stamp = detected if detected.tzinfo else detected.replace(tzinfo=timezone.utc)
        rows.append({"object_ref": str(object_ref), "field": str(field or ""), "new_value": str(new_value or ""), "detected_at": stamp})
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
