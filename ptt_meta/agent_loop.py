"""One agent pass and a shadow preview. GĐ2 does not write to Meta.

The live autonomy level is L1, so the stored decision is never ALLOW_AUTO.
`shadow_if_l2` is only the preview of what a later level would do.
No timer is installed (Q-N7). Change-request ids stay empty (Q-N2).
"""
from __future__ import annotations

import json
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from uuid import uuid4

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.handoff import open_handoff
from ptt_meta.meta_policy import simulate_policy
from ptt_meta.policy_params import policy_param
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

LOOP_FLAG = "PTT_META_AGENT_AGENT_LOOP_ENABLED"
SHADOW_FLAG = "PTT_META_AGENT_SHADOW_ENABLED"


class LoopStore:
    def __init__(self) -> None:
        self.runs: list[dict[str, Any]] = []
        self.playbook_runs: list[dict[str, Any]] = []
        self.shadows: list[dict[str, Any]] = []
        self.write_requests: list[dict[str, Any]] = []
        self._locks: set[tuple[str, str, str]] = set()
        self._guard = threading.Lock()

    def try_lock(self, key: tuple[str, str, str]) -> bool:
        with self._guard:
            if key in self._locks:
                return False
            self._locks.add(key)
            return True

    def release(self, key: tuple[str, str, str]) -> None:
        with self._guard:
            self._locks.discard(key)


def loop_enabled() -> bool:
    return flag_enabled(LOOP_FLAG)


def shadow_enabled() -> bool:
    return flag_enabled(SHADOW_FLAG)


def time_bucket(now: datetime) -> str:
    """UTC hour. The spec names a time window and does not name a smaller grain."""
    moment = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc).strftime("%Y%m%d%H")


def workflow_id(ad_account_id: str, playbook: str, bucket: str) -> str:
    return f"agent:{ad_account_id}:{playbook}:{bucket}"


def start_loop(
    store: LoopStore,
    *,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    playbook: str,
    object_ref: str,
    now: datetime,
    data_fresh: bool = True,
    conn: Any | None = None,
    handoff_store: list[dict[str, Any]] | None = None,
    handoff_box: Any | None = None,
    step: Callable[[], None] | None = None,
) -> dict[str, Any]:
    empty = {"ok": False, "skipped": True, "cr_ids": [], "write_requests": []}
    if not str(tenant_id or "").strip() or not str(client_id or "").strip():
        return {**empty, "reason": "tenant_required"}
    if not str(ad_account_id or "").strip() or not str(playbook or "").strip() or not str(object_ref or "").strip():
        return {**empty, "ok": True, "reason": "missing_scope"}
    if not loop_enabled():
        return {**empty, "ok": True, "reason": "agent_loop_disabled"}
    _cancel_overdue(store, tenant_id, ad_account_id, playbook, now, conn)
    if _running(store, tenant_id, ad_account_id, playbook):
        return {**empty, "ok": True, "reason": "overlap"}
    bucket = time_bucket(now)
    wf = workflow_id(ad_account_id, playbook, bucket)
    if any(
        row["tenant_id"] == tenant_id and row["workflow_id"] == wf and row["status"] != "cancelled"
        for row in store.runs
    ):
        return {**empty, "ok": True, "reason": "duplicate_workflow"}
    key = (tenant_id, ad_account_id, playbook)
    if not store.try_lock(key):
        return {**empty, "ok": True, "reason": "overlap"}
    acquired = False
    try:
        if conn is not None:
            acquired = try_advisory_lock(conn, ad_account_id, playbook)
            if not acquired:
                return {**empty, "ok": True, "reason": "advisory_lock"}
        if step is not None:
            step()
        if not data_fresh:
            if handoff_store is not None and handoff_box is not None:
                open_handoff(
                    handoff_store,
                    handoff_box,
                    tenant_id=tenant_id,
                    ad_account_id=ad_account_id,
                    reason_code="stale_data",
                    conn=None,
                )
            return {**empty, "ok": True, "reason": "stale_data"}
        scored = simulate_policy(
            {"code": playbook, "object_id": object_ref, "object_ref": object_ref},
            {"tenant_id": tenant_id, "client_id": client_id, "data_fresh": True},
        )
        decision = _live_decision(str(scored.get("decision") or ""))
        run = {
            "id": str(uuid4()),
            "tenant_id": tenant_id,
            "client_id": client_id,
            "ad_account_id": ad_account_id,
            "playbook_code": playbook,
            "workflow_id": wf,
            "status": "completed",
            "started_at": now,
            "finished_at": now,
            "error": None,
            "decision": decision,
            "cr_ids": [],
            "idempotency_key": wf,
            "writes_meta": False,
        }
        playbook_row = {
            "id": str(uuid4()),
            "tenant_id": tenant_id,
            "client_id": client_id,
            "run_id": run["id"],
            "playbook_code": playbook,
            "object_ref": object_ref,
        }
        shadow = None
        if shadow_enabled():
            shadow = {
                "id": str(uuid4()),
                "tenant_id": tenant_id,
                "client_id": client_id,
                "object_ref": object_ref,
                "action": str(scored.get("shadow_if_l2") or ""),
                "live_decision": decision,
                "proposed_at": now,
                "matched_decision_id": None,
                "agreement": None,
                "cr_ids": [],
                "writes_meta": False,
            }
            store.shadows.append(shadow)
        store.runs.append(run)
        store.playbook_runs.append(playbook_row)
        if conn is not None:
            _persist(conn, run, playbook_row, shadow)
        return {
            "ok": True,
            "skipped": False,
            "run": run,
            "shadow": shadow,
            "decision": decision,
            "cr_ids": [],
            "write_requests": [],
        }
    finally:
        if acquired and conn is not None:
            unlock_advisory(conn, ad_account_id, playbook)
        store.release(key)


def compare_shadow(
    shadows: list[dict[str, Any]],
    decisions: list[dict[str, Any]],
) -> dict[str, Any]:
    """Match a preview to a human decision on the same tenant, client, and object.

    `shadow.min_agreement_rate` is null, so the result never says the rate passed.
    """
    window_hours = policy_param("shadow.match_window_hours").value
    threshold = policy_param("shadow.min_agreement_rate").value
    label = "chưa có ngưỡng" if threshold is None else None
    if window_hours is None:
        return {
            "ok": False,
            "reason": "window_unset",
            "threshold": None,
            "label": label,
            "passed": None,
            "outcome_72h": None,
        }
    window = timedelta(hours=float(window_hours))
    used: set[int] = set()
    agreed = 0
    paired = 0
    agent_only = 0
    for shadow in shadows:
        match = _match_decision(shadow, decisions, window)
        if match is None:
            agent_only += 1
            shadow["agreement"] = False
            shadow["matched_decision_id"] = None
            continue
        used.add(id(match))
        paired += 1
        same = str(match.get("action") or "") == str(shadow.get("action") or "")
        shadow["agreement"] = same
        shadow["matched_decision_id"] = match.get("id")
        if same:
            agreed += 1
    scopes = {(str(row.get("tenant_id") or ""), str(row.get("client_id") or "")) for row in shadows}
    human_only = 0
    for decision in decisions:
        if id(decision) in used:
            continue
        scope = (str(decision.get("tenant_id") or ""), str(decision.get("client_id") or ""))
        if scope not in scopes:
            continue
        if _match_shadow(decision, shadows, window) is None:
            human_only += 1
    rate = None if paired == 0 else agreed / paired
    return {
        "ok": True,
        "agreed": agreed,
        "paired": paired,
        "agent_only": agent_only,
        "human_only": human_only,
        "agreement_rate": rate,
        "threshold": threshold,
        "label": label,
        "passed": None if threshold is None else (rate is not None and rate >= float(threshold)),
        "outcome_72h": None,
        "writes_meta": False,
        "cr_ids": [],
    }


def try_advisory_lock(conn: Any, ad_account_id: str, playbook: str) -> bool:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT pg_try_advisory_lock(hashtext(%s), hashtext(%s))",
            (ad_account_id, playbook),
        )
        row = cur.fetchone()
    return bool(row and row[0])


def unlock_advisory(conn: Any, ad_account_id: str, playbook: str) -> None:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT pg_advisory_unlock(hashtext(%s), hashtext(%s))",
            (ad_account_id, playbook),
        )


def _live_decision(decision: str) -> str:
    if decision == "ALLOW_AUTO" or policy_param("autonomy.max_level").value == "L1":
        if decision == "DENY":
            return "DENY"
        return "REQUIRE_APPROVAL"
    return decision or "REQUIRE_APPROVAL"


def _cancel_overdue(
    store: LoopStore,
    tenant_id: str,
    ad_account_id: str,
    playbook: str,
    now: datetime,
    conn: Any | None,
) -> None:
    minutes = policy_param("agent_loop.max_minutes").value
    if minutes is None:
        return
    limit = timedelta(minutes=float(minutes))
    for run in store.runs:
        if run["status"] != "running":
            continue
        if run["tenant_id"] != tenant_id or run["ad_account_id"] != ad_account_id or run["playbook_code"] != playbook:
            continue
        started = run["started_at"]
        if now - started < limit:
            continue
        run["status"] = "cancelled"
        run["error"] = "overdue"
        run["finished_at"] = now
        if conn is not None:
            _mark_cancelled(conn, run)


def _running(store: LoopStore, tenant_id: str, ad_account_id: str, playbook: str) -> bool:
    return any(
        row["status"] == "running"
        and row["tenant_id"] == tenant_id
        and row["ad_account_id"] == ad_account_id
        and row["playbook_code"] == playbook
        for row in store.runs
    )


def _match_decision(
    shadow: dict[str, Any],
    decisions: list[dict[str, Any]],
    window: timedelta,
) -> dict[str, Any] | None:
    proposed = shadow.get("proposed_at")
    if not isinstance(proposed, datetime):
        return None
    for decision in decisions:
        if not _same_scope(shadow, decision):
            continue
        decided = decision.get("decided_at")
        if not isinstance(decided, datetime):
            continue
        if proposed <= decided <= proposed + window:
            return decision
    return None


def _match_shadow(
    decision: dict[str, Any],
    shadows: list[dict[str, Any]],
    window: timedelta,
) -> dict[str, Any] | None:
    decided = decision.get("decided_at")
    if not isinstance(decided, datetime):
        return None
    for shadow in shadows:
        if not _same_scope(shadow, decision):
            continue
        proposed = shadow.get("proposed_at")
        if isinstance(proposed, datetime) and proposed <= decided <= proposed + window:
            return shadow
    return None


def _same_scope(shadow: dict[str, Any], decision: dict[str, Any]) -> bool:
    return (
        str(shadow.get("tenant_id") or "") == str(decision.get("tenant_id") or "")
        and str(shadow.get("client_id") or "") == str(decision.get("client_id") or "")
        and str(shadow.get("object_ref") or "") == str(decision.get("object_ref") or "")
        and str(shadow.get("tenant_id") or "") != ""
        and str(shadow.get("client_id") or "") != ""
    )


def _persist(conn: Any, run: dict[str, Any], playbook_row: dict[str, Any], shadow: dict[str, Any] | None) -> None:
    with tenant_context(str(run["tenant_id"])):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_agent_runs (
                    id, tenant_id, client_id, ad_account_id, playbook_code, workflow_id,
                    status, started_at, finished_at, error, decision, cr_ids, idempotency_key
                ) VALUES (
                    %s::uuid, %s::uuid, %s::uuid, %s, %s, %s,
                    %s, %s, %s, %s, %s, %s::jsonb, %s
                )
                """,
                (
                    run["id"],
                    run["tenant_id"],
                    run["client_id"],
                    run["ad_account_id"],
                    run["playbook_code"],
                    run["workflow_id"],
                    run["status"],
                    run["started_at"],
                    run["finished_at"],
                    run["error"],
                    run["decision"],
                    json.dumps(run["cr_ids"]),
                    run["idempotency_key"],
                ),
            )
            cur.execute(
                """
                INSERT INTO meta_playbook_runs (
                    id, tenant_id, client_id, run_id, playbook_code, object_ref
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, %s)
                """,
                (
                    playbook_row["id"],
                    playbook_row["tenant_id"],
                    playbook_row["client_id"],
                    playbook_row["run_id"],
                    playbook_row["playbook_code"],
                    playbook_row["object_ref"],
                ),
            )
            if shadow is None:
                return
            cur.execute(
                """
                INSERT INTO meta_shadow_actions (
                    id, tenant_id, client_id, object_ref, action, proposed_at,
                    matched_decision_id, agreement, cr_ids
                ) VALUES (
                    %s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s::jsonb
                )
                """,
                (
                    shadow["id"],
                    shadow["tenant_id"],
                    shadow["client_id"],
                    shadow["object_ref"],
                    shadow["action"],
                    shadow["proposed_at"],
                    shadow["matched_decision_id"],
                    shadow["agreement"],
                    json.dumps(shadow["cr_ids"]),
                ),
            )


def _mark_cancelled(conn: Any, run: dict[str, Any]) -> None:
    with tenant_context(str(run["tenant_id"])):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE meta_agent_runs
                SET status = 'cancelled', error = 'overdue', finished_at = %s
                WHERE id = %s::uuid AND tenant_id = %s::uuid AND status = 'running'
                """,
                (run["finished_at"], run["id"], run["tenant_id"]),
            )
