"""One agent pass and a shadow preview. GĐ2 does not write to Meta.

Freshness comes from the C4 gate. A missing data age is stale.
The playbook engines propose the shadow action. Overlap, the workflow id,
and overdue runs are rows in Postgres, not process memory.
The advisory lock is transactional and includes the tenant.
No timer is installed (Q-N7). Change-request ids stay empty (Q-N2).
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from uuid import uuid4

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.handoff import open_handoff
from ptt_meta.meta_policy import _step_freshness, simulate_policy
from ptt_meta.policy_params import policy_param
from ptt_meta.tenant_scope import apply_connection_scope, current_tenant_id, tenant_context

LOOP_FLAG = "PTT_META_AGENT_AGENT_LOOP_ENABLED"
SHADOW_FLAG = "PTT_META_AGENT_SHADOW_ENABLED"
RECOMMENDATION_FLAG = "PTT_META_AGENT_RECOMMENDATIONS_ENABLED"
NO_ACTION = "no_action"
_FRESHNESS_KIND = {
    "PB-02": "protect",
    "PB-03": "protect",
    "PB-13": "protect",
    "PB-04": "budget",
    "PB-14": "budget",
    "PB-12": "structure_creative",
}


class LoopStore:
    """Kept so older callers can pass it. Run state is not stored here."""

    def __init__(self) -> None:
        self.runs: list[dict[str, Any]] = []
        self.playbook_runs: list[dict[str, Any]] = []
        self.shadows: list[dict[str, Any]] = []
        self.write_requests: list[dict[str, Any]] = []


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


def lock_key(tenant_id: str, ad_account_id: str, playbook: str) -> str:
    return f"{tenant_id}:{ad_account_id}:{playbook}"


class SqlInsightCatalog:
    """Read snapshot age and objects for the current tenant only."""

    def load(self, conn: Any, *, ad_account_id: str, client_id: str, now: datetime) -> dict[str, Any]:
        tenant = current_tenant_id()
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT body, captured_at
                FROM meta_entity_snapshots
                WHERE tenant_id = %s::uuid
                ORDER BY captured_at DESC
                LIMIT 500
                """,
                (tenant,),
            )
            rows = cur.fetchall()
        adsets: list[dict[str, Any]] = []
        ads: list[dict[str, Any]] = []
        newest: datetime | None = None
        for body, captured in rows:
            if isinstance(body, str):
                body = json.loads(body)
            if not isinstance(body, dict):
                continue
            if body.get("ad_account_id") and str(body.get("ad_account_id")) != ad_account_id:
                continue
            if body.get("client_id") and str(body.get("client_id")) != client_id:
                continue
            if isinstance(captured, datetime):
                stamp = captured if captured.tzinfo else captured.replace(tzinfo=timezone.utc)
                if newest is None or stamp > newest:
                    newest = stamp
            if body.get("adset_id") or str(body.get("entity_type") or "") == "ad":
                ads.append(body)
            else:
                adsets.append(body)
        age = None if newest is None else (now - newest).total_seconds() / 60
        return {
            "data_age_minutes": age,
            "adsets": adsets,
            "ads": ads,
            "objects": adsets,
            "checks": [],
            "pins": None,
        }


def start_loop(
    store: LoopStore | None = None,
    *,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    playbook: str,
    object_ref: str,
    now: datetime,
    conn: Any | None = None,
    catalog: Any | None = None,
    handoff_store: list[dict[str, Any]] | None = None,
    handoff_box: Any | None = None,
    hold: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Run one playbook. Caller-supplied freshness is not accepted."""
    del store
    empty = {"ok": False, "skipped": True, "cr_ids": [], "write_requests": [], "shadows": [], "shadow": None}
    if not str(tenant_id or "").strip() or not str(client_id or "").strip():
        return {**empty, "reason": "tenant_required"}
    if not str(ad_account_id or "").strip() or not str(playbook or "").strip() or not str(object_ref or "").strip():
        return {**empty, "ok": True, "reason": "missing_scope"}
    if not loop_enabled():
        return {**empty, "ok": True, "reason": "agent_loop_disabled"}
    if conn is None:
        return {**empty, "reason": "no_connection"}
    reader = catalog if catalog is not None else SqlInsightCatalog()
    wf = workflow_id(ad_account_id, playbook, time_bucket(now))
    previous = getattr(conn, "autocommit", True)
    conn.autocommit = False
    run_id: str | None = None
    try:
        try:
            with tenant_context(tenant_id):
                apply_connection_scope(conn)
                if not try_xact_lock(conn, tenant_id, ad_account_id, playbook):
                    conn.rollback()
                    return {**empty, "ok": True, "reason": "advisory_lock"}
                _cancel_overdue(conn, tenant_id, now)
                if _young_running(conn, tenant_id, ad_account_id, playbook):
                    conn.rollback()
                    return {**empty, "ok": True, "reason": "overlap"}
                run_id = _insert_running(
                    conn,
                    tenant_id=tenant_id,
                    client_id=client_id,
                    ad_account_id=ad_account_id,
                    playbook=playbook,
                    workflow_id=wf,
                    now=now,
                )
                if run_id is None:
                    conn.rollback()
                    return {**empty, "ok": True, "reason": "duplicate_workflow"}
                if hold is not None:
                    hold()
                conn.commit()
        except Exception as exc:
            conn.rollback()
            return {**empty, "reason": type(exc).__name__}
        try:
            with tenant_context(tenant_id):
                apply_connection_scope(conn)
                outcome = _work(
                    conn,
                    reader,
                    tenant_id=tenant_id,
                    client_id=client_id,
                    ad_account_id=ad_account_id,
                    playbook=playbook,
                    object_ref=object_ref,
                    now=now,
                    run_id=run_id,
                    workflow_id_value=wf,
                    handoff_store=handoff_store,
                    handoff_box=handoff_box,
                )
            conn.commit()
            return outcome
        except Exception as exc:
            conn.rollback()
            _mark_failed(conn, run_id, tenant_id, type(exc).__name__)
            conn.commit()
            return {**empty, "reason": type(exc).__name__, "run_id": run_id}
    finally:
        conn.autocommit = previous


def try_xact_lock(conn: Any, tenant_id: str, ad_account_id: str, playbook: str) -> bool:
    """64-bit transactional lock. It ends when the transaction commits or rolls back."""
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT pg_try_advisory_xact_lock(
                ('x' || substr(md5(%s), 1, 16))::bit(64)::bigint
            )
            """,
            (lock_key(tenant_id, ad_account_id, playbook),),
        )
        row = cur.fetchone()
    return bool(row and row[0])


def compare_shadow(
    shadows: list[dict[str, Any]],
    decisions: list[dict[str, Any]],
) -> dict[str, Any]:
    """Pair each shadow with the nearest unused decision of the same kind.

    `no_action` with no human action is agreement, counted apart from agent_only.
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
            "cr_ids": [],
            "writes_meta": False,
        }
    window = timedelta(hours=float(window_hours))
    ordered = sorted(shadows, key=lambda row: row.get("proposed_at") or datetime.min.replace(tzinfo=timezone.utc))
    used: set[int] = set()
    agreed = 0
    paired = 0
    agent_only = 0
    human_only = 0
    no_action_matched = 0
    for shadow in ordered:
        if str(shadow.get("action") or "") == NO_ACTION:
            human = _human_acted(shadow, decisions, window, used)
            if human is None:
                no_action_matched += 1
                shadow["agreement"] = True
                shadow["matched_decision_id"] = None
            else:
                used.add(id(human))
                human_only += 1
                shadow["agreement"] = False
                shadow["matched_decision_id"] = human.get("id")
            continue
        match = _nearest_decision(shadow, decisions, window, used)
        if match is None:
            agent_only += 1
            shadow["agreement"] = False
            shadow["matched_decision_id"] = None
            continue
        used.add(id(match))
        paired += 1
        same = bool(_kinds(shadow) & _kinds(match))
        shadow["agreement"] = same
        shadow["matched_decision_id"] = match.get("id")
        if same:
            agreed += 1
    for decision in decisions:
        if id(decision) in used:
            continue
        if _covered(decision, shadows):
            human_only += 1
    rate = None if paired == 0 else agreed / paired
    return {
        "ok": True,
        "agreed": agreed,
        "paired": paired,
        "agent_only": agent_only,
        "human_only": human_only,
        "no_action_matched": no_action_matched,
        "agreement_rate": rate,
        "threshold": threshold,
        "label": label,
        "passed": None if threshold is None else (rate is not None and rate >= float(threshold)),
        "outcome_72h": None,
        "writes_meta": False,
        "cr_ids": [],
    }


def compare_shadow_db(conn: Any, *, tenant_id: str, client_id: str, now: datetime) -> dict[str, Any]:
    """Load one tenant's shadows and human decisions, then store the pairing."""
    window_hours = policy_param("shadow.match_window_hours").value
    if window_hours is None or not tenant_id or not client_id:
        return compare_shadow([], [])
    since = now - timedelta(hours=float(window_hours))
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id::text, client_id::text, object_ref, action, playbook_code, proposed_at
                FROM meta_shadow_actions
                WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND proposed_at >= %s
                ORDER BY proposed_at
                """,
                (tenant_id, client_id, since),
            )
            shadows = [
                {
                    "id": row[0],
                    "tenant_id": tenant_id,
                    "client_id": row[1],
                    "object_ref": row[2],
                    "action": row[3],
                    "playbook_code": row[4],
                    "proposed_at": row[5],
                }
                for row in cur.fetchall()
            ]
            cur.execute(
                """
                SELECT id::text, client_id::text, object_ref, field, new_value, detected_at
                FROM meta_human_decisions
                WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND detected_at >= %s
                ORDER BY detected_at
                """,
                (tenant_id, client_id, since),
            )
            decisions = [
                {
                    "id": row[0],
                    "tenant_id": tenant_id,
                    "client_id": row[1],
                    "object_ref": row[2],
                    "field": row[3],
                    "action": row[3],
                    "new_value": row[4],
                    "decided_at": row[5],
                }
                for row in cur.fetchall()
            ]
        compared = compare_shadow(shadows, decisions)
        with conn.cursor() as cur:
            for shadow in shadows:
                cur.execute(
                    """
                    UPDATE meta_shadow_actions
                    SET agreement = %s, matched_decision_id = %s
                    WHERE id = %s::uuid AND tenant_id = %s::uuid AND client_id = %s::uuid
                    """,
                    (
                        shadow.get("agreement"),
                        shadow.get("matched_decision_id"),
                        shadow["id"],
                        tenant_id,
                        client_id,
                    ),
                )
    compared["loaded"] = len(shadows)
    return compared


def _work(
    conn: Any,
    reader: Any,
    *,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    playbook: str,
    object_ref: str,
    now: datetime,
    run_id: str,
    workflow_id_value: str,
    handoff_store: list[dict[str, Any]] | None,
    handoff_box: Any | None,
) -> dict[str, Any]:
    loaded = reader.load(conn, ad_account_id=ad_account_id, client_id=client_id, now=now)
    age = loaded.get("data_age_minutes")
    kind = _FRESHNESS_KIND.get(playbook, "budget")
    stale = _is_stale(age, kind)
    proposals: list[dict[str, Any]] = []
    reason = None
    if stale:
        reason = "stale_data"
        if handoff_store is not None and handoff_box is not None:
            open_handoff(
                handoff_store,
                handoff_box,
                tenant_id=tenant_id,
                ad_account_id=ad_account_id,
                reason_code="stale_data",
                conn=None,
            )
    elif not flag_enabled(RECOMMENDATION_FLAG):
        reason = "recommendations_disabled"
    else:
        proposals = _engine(playbook, loaded, tenant_id=tenant_id, client_id=client_id, now=now)
        proposals = [row for row in proposals if not row.get("object_id") or str(row.get("object_id")) == object_ref]
    chosen = proposals[0] if proposals else None
    action = _action_label(chosen)
    decision = "REQUIRE_APPROVAL"
    if chosen is not None and not stale:
        scored = simulate_policy(
            {
                "code": action,
                "object_id": object_ref,
                "object_ref": object_ref,
                "playbook_code": playbook,
                "currency": (chosen.get("action") or {}).get("currency") if isinstance(chosen.get("action"), dict) else None,
                "pct": (chosen.get("action") or {}).get("pct") if isinstance(chosen.get("action"), dict) else None,
            },
            {
                "tenant_id": tenant_id,
                "client_id": client_id,
                "data_age_minutes": age,
                "freshness_kind": kind,
            },
        )
        decision = _live_decision(str(scored.get("decision") or ""))
    shadow = None
    if shadow_enabled():
        shadow = {
            "id": str(uuid4()),
            "tenant_id": tenant_id,
            "client_id": client_id,
            "run_id": run_id,
            "ad_account_id": ad_account_id,
            "object_ref": object_ref,
            "action": action,
            "playbook_code": playbook,
            "live_decision": decision,
            "proposed_at": now,
            "matched_decision_id": None,
            "agreement": None,
            "cr_ids": [],
            "writes_meta": False,
        }
        _insert_shadow(conn, shadow)
    _finish(
        conn,
        run_id=run_id,
        tenant_id=tenant_id,
        client_id=client_id,
        playbook=playbook,
        object_ref=object_ref,
        workflow_id_value=workflow_id_value,
        now=now,
        decision=decision,
    )
    return {
        "ok": True,
        "skipped": False,
        "reason": reason,
        "run": {"id": run_id, "status": "completed", "decision": decision, "workflow_id": workflow_id_value},
        "shadow": shadow,
        "shadows": [] if shadow is None else [shadow],
        "decision": decision,
        "cr_ids": [],
        "write_requests": [],
    }


def _engine(
    playbook: str,
    loaded: dict[str, Any],
    *,
    tenant_id: str,
    client_id: str,
    now: datetime,
) -> list[dict[str, Any]]:
    pins = loaded.get("pins")
    if playbook == "PB-02":
        from ptt_meta.rec_pause import propose_pauses

        return list(propose_pauses(list(loaded.get("adsets") or []), tenant_id=tenant_id, client_id=client_id, pins=pins))
    if playbook == "PB-03":
        from ptt_meta.rec_fatigue import propose_fatigue_pauses

        return list(
            propose_fatigue_pauses(
                list(loaded.get("ads") or []),
                tenant_id=tenant_id,
                client_id=client_id,
                pins=pins,
                audience_rules=loaded.get("audience_rules"),
            )
        )
    if playbook == "PB-04":
        from ptt_meta.rec_allocation import propose_allocation

        rows = propose_allocation(list(loaded.get("objects") or []), tenant_id=tenant_id, pins=pins)
        return [row for row in rows if row]
    if playbook == "PB-12":
        from ptt_meta.rec_learning import propose_merge

        return list(
            propose_merge(
                list(loaded.get("adsets") or []),
                now=now,
                timezone_name=str(loaded.get("timezone") or "UTC"),
                existing=list(loaded.get("batches") or []),
            )
        )
    if playbook == "PB-13":
        from ptt_meta.rec_learning import propose_consecutive_breach

        found = []
        for obj in list(loaded.get("objects") or []):
            row = propose_consecutive_breach(obj, list(loaded.get("checks") or []))
            if row:
                found.append(row)
        return found
    if playbook == "PB-14":
        from ptt_meta.rec_learning import propose_scale_step

        found = []
        for obj in list(loaded.get("objects") or []):
            row = propose_scale_step(obj)
            if row and row.get("proposed") is not False:
                found.append(row)
        return found
    return []


def _is_stale(age: Any, kind: str) -> bool:
    if age is None:
        return True
    step = _step_freshness({"data_age_minutes": age, "freshness_kind": kind})
    return step["result"] == "FAIL"


def _action_label(proposal: dict[str, Any] | None) -> str:
    if not proposal:
        return NO_ACTION
    action = proposal.get("action")
    if isinstance(action, dict):
        code = str(action.get("code") or "").strip()
        if code:
            return code
    if isinstance(action, str) and action.strip():
        return action.strip()
    for key in ("type", "code"):
        value = str(proposal.get(key) or "").strip()
        if value and value != "False":
            return value
    return NO_ACTION


def _live_decision(decision: str) -> str:
    if decision == "DENY":
        return "DENY"
    return "REQUIRE_APPROVAL"


def _cancel_overdue(conn: Any, tenant_id: str, now: datetime) -> None:
    minutes = policy_param("agent_loop.max_minutes").value
    if minutes is None:
        return
    cutoff = now - timedelta(minutes=float(minutes))
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE meta_agent_runs
            SET status = 'cancelled', error = 'overdue', finished_at = %s
            WHERE tenant_id = %s::uuid AND status = 'running' AND started_at <= %s
            """,
            (now, tenant_id, cutoff),
        )


def _young_running(conn: Any, tenant_id: str, ad_account_id: str, playbook: str) -> bool:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT 1 FROM meta_agent_runs
            WHERE tenant_id = %s::uuid AND ad_account_id = %s AND playbook_code = %s AND status = 'running'
            LIMIT 1
            """,
            (tenant_id, ad_account_id, playbook),
        )
        return cur.fetchone() is not None


def _insert_running(
    conn: Any,
    *,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    playbook: str,
    workflow_id: str,
    now: datetime,
) -> str | None:
    run_id = str(uuid4())
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_agent_runs (
                id, tenant_id, client_id, ad_account_id, playbook_code, workflow_id,
                status, started_at, decision, cr_ids, idempotency_key
            ) VALUES (
                %s::uuid, %s::uuid, %s::uuid, %s, %s, %s,
                'running', %s, NULL, '[]'::jsonb, %s
            )
            ON CONFLICT (tenant_id, workflow_id) WHERE status <> 'cancelled' DO NOTHING
            RETURNING id::text
            """,
            (run_id, tenant_id, client_id, ad_account_id, playbook, workflow_id, now, workflow_id),
        )
        row = cur.fetchone()
    return None if row is None else str(row[0])


def _finish(
    conn: Any,
    *,
    run_id: str,
    tenant_id: str,
    client_id: str,
    playbook: str,
    object_ref: str,
    workflow_id_value: str,
    now: datetime,
    decision: str,
) -> None:
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE meta_agent_runs
            SET status = 'completed', finished_at = %s, decision = %s, error = NULL
            WHERE id = %s::uuid AND tenant_id = %s::uuid AND status = 'running'
            """,
            (now, decision, run_id, tenant_id),
        )
        cur.execute(
            """
            INSERT INTO meta_playbook_runs (
                id, tenant_id, client_id, run_id, playbook_code, object_ref
            ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, %s)
            """,
            (str(uuid4()), tenant_id, client_id, run_id, playbook, object_ref),
        )
    del workflow_id_value


def _mark_failed(conn: Any, run_id: str, tenant_id: str, code: str) -> None:
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE meta_agent_runs
                SET status = 'failed', error = %s, finished_at = NOW()
                WHERE id = %s::uuid AND tenant_id = %s::uuid AND status = 'running'
                """,
                (code, run_id, tenant_id),
            )


def _insert_shadow(conn: Any, shadow: dict[str, Any]) -> None:
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_shadow_actions (
                id, tenant_id, client_id, run_id, ad_account_id, object_ref, action, playbook_code,
                proposed_at, matched_decision_id, agreement, cr_ids
            ) VALUES (
                %s::uuid, %s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s, %s, %s::jsonb
            )
            """,
            (
                shadow["id"],
                shadow["tenant_id"],
                shadow["client_id"],
                shadow["run_id"],
                shadow["ad_account_id"],
                shadow["object_ref"],
                shadow["action"],
                shadow["playbook_code"],
                shadow["proposed_at"],
                shadow["matched_decision_id"],
                shadow["agreement"],
                json.dumps(shadow["cr_ids"]),
            ),
        )


def _kinds(row: dict[str, Any]) -> set[str]:
    found: set[str] = set()
    for key in ("playbook_code", "field", "action", "action_type", "new_value"):
        value = row.get(key)
        if isinstance(value, dict):
            value = value.get("code")
        text = str(value or "").strip()
        if text and text != NO_ACTION:
            found.add(text)
    return found


def _same_scope(shadow: dict[str, Any], decision: dict[str, Any]) -> bool:
    if not shadow.get("tenant_id") or not shadow.get("client_id"):
        return False
    return (
        str(shadow.get("tenant_id")) == str(decision.get("tenant_id") or "")
        and str(shadow.get("client_id")) == str(decision.get("client_id") or "")
        and str(shadow.get("object_ref") or "") == str(decision.get("object_ref") or "")
    )


def _in_window(shadow: dict[str, Any], decision: dict[str, Any], window: timedelta) -> bool:
    proposed = shadow.get("proposed_at")
    decided = decision.get("decided_at")
    if not isinstance(proposed, datetime) or not isinstance(decided, datetime):
        return False
    return proposed <= decided <= proposed + window


def _nearest_decision(
    shadow: dict[str, Any],
    decisions: list[dict[str, Any]],
    window: timedelta,
    used: set[int],
) -> dict[str, Any] | None:
    best: dict[str, Any] | None = None
    best_delta: float | None = None
    proposed = shadow.get("proposed_at")
    if not isinstance(proposed, datetime):
        return None
    kinds = _kinds(shadow)
    for decision in decisions:
        if id(decision) in used or not _same_scope(shadow, decision) or not _in_window(shadow, decision, window):
            continue
        if not (kinds & _kinds(decision)):
            continue
        decided = decision.get("decided_at")
        if not isinstance(decided, datetime):
            continue
        delta = abs((decided - proposed).total_seconds())
        if best is None or best_delta is None or delta < best_delta:
            best = decision
            best_delta = delta
    return best


def _human_acted(
    shadow: dict[str, Any],
    decisions: list[dict[str, Any]],
    window: timedelta,
    used: set[int],
) -> dict[str, Any] | None:
    """Nearest unused human action on the same object and playbook."""
    best: dict[str, Any] | None = None
    best_delta: float | None = None
    proposed = shadow.get("proposed_at")
    playbook = str(shadow.get("playbook_code") or "")
    if not isinstance(proposed, datetime):
        return None
    for decision in decisions:
        if id(decision) in used or not _same_scope(shadow, decision) or not _in_window(shadow, decision, window):
            continue
        kinds = _kinds(decision)
        if playbook and playbook not in kinds:
            continue
        decided = decision.get("decided_at")
        if not isinstance(decided, datetime):
            continue
        delta = abs((decided - proposed).total_seconds())
        if best is None or best_delta is None or delta < best_delta:
            best = decision
            best_delta = delta
    return best


def _covered(decision: dict[str, Any], shadows: list[dict[str, Any]]) -> bool:
    window_hours = policy_param("shadow.match_window_hours").value
    if window_hours is None:
        return False
    window = timedelta(hours=float(window_hours))
    for shadow in shadows:
        if _same_scope(shadow, decision) and _in_window(shadow, decision, window):
            if str(shadow.get("action") or "") == NO_ACTION:
                playbook = str(shadow.get("playbook_code") or "")
                if playbook and playbook not in _kinds(decision):
                    continue
            return True
    return False
