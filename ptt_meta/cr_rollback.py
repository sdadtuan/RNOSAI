"""GĐ3 D8 part C: rollback through a rollback ChangeRequest (spec 4.8.4, FR-7.12, AC-4).

- request_rollback: one-tap (manual) or automatic rollback of a MONITORING CR. The rollback CR has
  source='rollback', parent_cr_id = the original CR, and every applied item reversed (old_value = value written,
  new_value = value before the change, precondition = value written). It is created in the call (AC-4: queued at
  request time) and goes through the create-stage policy and the D6 approval like any CR.
- Object locks: the original CR keeps its meta_cr_object_locks during MONITORING. The rollback CR takes them over in
  the transaction that creates it (create_change_request(transfer_parent_locks=True)); when the rollback CR ends
  without rolling back (FAILED / CANCELLED / EXPIRED / REJECTED / REJECTED_BY_POLICY) transition_in_unit hands them
  back to the original CR while it is still MONITORING. The objects are never unlocked in between.
- auto_rollback: only for a worsened agent change nobody approved (FR-7.12), at most one automatic rollback per
  object in monitoring.auto_rollback.max_auto_rollbacks_per_object_hours (MĐ 72 h); otherwise a suggestion only.
- run_rollback_pass: right before a rollback CR is sent, check 4.8.4 (object exists, current value = value written by
  the original CR); a changed or missing object cancels the rollback CR (locks back to the original CR, which stays
  MONITORING with verification_status degraded and a suggestion). Valid rollback CRs run through the D7 executor
  (WriteQuotaGate + MetaWriteMock): exempt from min_hours_between_edits and the blackout (policy live), never from
  the 30 s rule, quota or K0. A rollback CR read back equal to the snapshot ends VERIFIED and its parent
  ROLLED_BACK (cr_verify).

Needs PTT_META_AGENT_CR_CORE_ENABLED, PTT_META_AGENT_EXECUTOR_ENABLED, PTT_META_AGENT_ROLLBACK_ENABLED and
PTT_META_AGENT_POLICY_LIVE_ENABLED (the rollback CR is never created without its policy check). No model, no network,
no notification (audit only).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Mapping, Sequence

from ptt_meta.audit_stub import AuditSink
from ptt_meta.change_requests import (
    ChangeItem,
    ChangeRequestError,
    _InMemoryUnit,
    _require_uuid,
    create_change_request,
    transition_in_unit,
)
from ptt_meta.cr_server_inputs import (
    build_policy_action,
    cr_items,
    legacy_rls,
    lock_cr_row,
    run_policy_check_server,
    server_params,
)
from ptt_meta.cr_verify import (
    VS_DEGRADED,
    Reader,
    _audit,
    _meta_key,
    _positive_int,
    _server_now,
    active_rollback,
    human_approved,
    action_code,
    item_plan,
    max_auto_rollbacks_hours,
    merge_meta_key,
    missing_flags as verify_missing_flags,
    read_back,
    resolve_reader,
    require_verify,
    set_verification_status,
    verification_of,
    verify_after_write,
    window_hours,
)
from ptt_meta.workflow_port import as_utc

POLICY_LIVE_FLAG = "PTT_META_AGENT_POLICY_LIVE_ENABLED"
AUTO_ACTOR = "system:auto_rollback"
ROLLBACK_ACTOR = "system:rollback"
TRIGGERS = ("manual", "auto")
FAILED_ENDS = frozenset({"FAILED", "CANCELLED", "EXPIRED", "REJECTED", "REJECTED_BY_POLICY"})
PROPOSAL_GRACE_HOURS = 24  # proposal (review D8): a suggestion ends at executed_at + monitoring window + 24 h

# Reverse of the stored action (proposal). Generic budget actions keep their name: the direction comes from old/new.
REVERSE_ACTION: Mapping[str, str] = {
    "increase_budget": "decrease_budget", "decrease_budget": "increase_budget", "pause_adset": "resume",
    "pause_ad": "resume", "pause_campaign": "resume", "pause": "resume", "pause_review": "resume",
}
_PAUSE_ACTION_BY_LEVEL: Mapping[str, str] = {"adset": "pause_adset", "ad": "pause_ad", "campaign": "pause_campaign"}

ERROR_CODES = ("rollback_disabled", "not_found", "status_conflict", "rollback_forbidden", "nothing_to_roll_back",
               "snapshot_missing", "trigger_invalid")

AUTO_ROLLBACKS_SQL = """
SELECT COUNT(*) FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND source = 'rollback' AND submitted_by = %(actor)s
  AND object_level = %(object_level)s AND external_object_id = %(object_id)s AND created_at > %(since)s
"""
SET_RISK_SQL = """
UPDATE campaign_write_requests SET risk_level = %(risk_level)s, updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s AND status = 'PENDING_APPROVAL'
"""


class RollbackDisabled(ChangeRequestError):
    def __init__(self, missing: Sequence[str] = ()) -> None:
        super().__init__("rollback_disabled", f"{', '.join(missing)} is OFF")
        self.missing = tuple(missing)


def missing_flags(environ: Mapping[str, str] | None = None) -> list[str]:
    from ptt_meta.policy_params import policy_live_enabled

    missing = verify_missing_flags(environ)
    if not policy_live_enabled(environ):
        missing.append(POLICY_LIVE_FLAG)
    return missing


def require_rollback(environ: Mapping[str, str] | None = None) -> None:
    missing = missing_flags(environ)
    if missing:
        raise RollbackDisabled(missing)


@dataclass(frozen=True)
class RollbackResult:
    parent_cr_id: str
    rollback_cr_id: str | None
    status: str | None  # rollback CR status
    outcome: str  # created / replayed / suggested / not_valid / skipped
    reason: str | None = None
    requested_at: datetime | None = None
    queued_at: datetime | None = None
    risk_floor: str | None = None


@dataclass
class RollbackPass:
    results: list[Any] = field(default_factory=list)
    cancelled: list[tuple[str, str]] = field(default_factory=list)
    settled: list[tuple[str, str]] = field(default_factory=list)
    errors: list[tuple[str, str]] = field(default_factory=list)


def reverse_action(row: Mapping[str, Any]) -> str:
    action = str(row.get("action") or "")
    if action == "resume":
        return _PAUSE_ACTION_BY_LEVEL.get(str(row.get("object_level") or ""), "pause")
    return REVERSE_ACTION.get(action, action)


def _rollback_info(row: Mapping[str, Any]) -> dict[str, Any]:
    return _meta_key(row, "rollback")


def _can_request(unit: Any, row: Mapping[str, Any], cr: str, actor: str) -> bool:
    """One-tap rollback: the creator of the original CR, a person whose approval of it still counts, or an
    admin_tenant (tenant_role_assignments, as in D6) (proposal)."""
    from ptt_meta.cr_approvals import ROLE_ADMIN, _counted, _ops

    ops = _ops(unit)
    if actor == str(row.get("submitted_by") or "").strip():
        return True
    if actor in {s.approver_id for s in _counted(row, ops.approvals(cr))}:
        return True
    return ROLE_ADMIN in ops.roles(actor)


def _reversed_items(row: Mapping[str, Any], plan: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for p in plan:
        if p["status"] != "applied":
            continue
        if p.get("expected") is None:
            raise ChangeRequestError("snapshot_missing", f"no value before the change for {p['object_id']}")
        out.append({"object_id": p["object_id"], "field": p["field"], "written": p["target"], "before": p["expected"]})
    if not out:
        raise ChangeRequestError("nothing_to_roll_back", "no applied item to roll back")
    return out


def check_validity(reader: Reader, items: Sequence[Mapping[str, Any]]) -> str | None:
    """4.8.4 right before writing: None when every object exists and still holds the value written by the original
    CR, else object_missing / object_changed / read_failed. The budget cap is checked by the policy of the rollback
    CR (create and pre_execute stages)."""
    plan = [{"object_id": i["object_id"], "field": i["field"], "target": i["written"], "status": "applied"} for i in items]
    reads = read_back(reader, plan, ("applied",))
    for item in plan:
        read = reads.get(item["object_id"]) or {}
        if read.get("read") != "ok":
            return "read_failed"
        if not read.get("exists"):
            return "object_missing"
        if read.get("value") != item["target"]:
            return "object_changed"
    return None


def _suggest(unit: Any, parent: str, *, reason: str, trigger: str, actor: str, moment: datetime,
             degraded: bool) -> None:
    if degraded:
        set_verification_status(unit, parent, VS_DEGRADED)
    merge_meta_key(unit, parent, "rollback", {"result": "suggested", "reason": reason, "result_at": moment.isoformat()})
    merge_meta_key(unit, parent, "verification", {"rollback_suggested": {
        "reason": reason, "trigger": trigger, "actor": actor, "at": moment.isoformat()}})


def request_rollback(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    actor_id: str,
    reason: str | None = None,
    trigger: str = "manual",
    reader: Reader | None = None,
    mock: Any = None,
    fresh_facts: Mapping[str, Any] | None = None,
    stores: Mapping[str, Any] | None = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    audit_sink: AuditSink | None = None,
) -> RollbackResult:
    """Create (or return) the rollback CR of a MONITORING CR, run its create-stage policy check and leave it in
    PENDING_APPROVAL / SCHEDULED like any CR. Calling again while it is active returns the same rollback CR."""
    require_rollback(environ)
    if trigger not in TRIGGERS:
        raise ChangeRequestError("trigger_invalid", f"trigger must be one of {TRIGGERS}")
    source_reader = resolve_reader(reader, mock)
    tenant = _require_uuid("tenant_id", tenant_id)
    parent = _require_uuid("cr_id", cr_id)
    assert tenant is not None and parent is not None
    actor = (actor_id or "").strip()
    if not actor:
        raise ChangeRequestError("rollback_forbidden", "actor_id is required")
    if trigger == "auto" and actor != AUTO_ACTOR:
        raise ChangeRequestError("rollback_forbidden", "automatic rollback runs as the system actor only")
    moment = _server_now(now)
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, parent)
        if row is None:
            raise ChangeRequestError("not_found")
        info = _rollback_info(row)
        child = info.get("cr_id")
        if child and active_rollback(unit, row):
            child_row = lock_cr_row(unit, str(child))
            return RollbackResult(parent, str(child), child_row["status"] if child_row else None, "replayed",
                                  requested_at=moment)
        if row["status"] != "MONITORING":
            raise ChangeRequestError("status_conflict", f"CR {parent} is {row['status']}; only MONITORING rolls back")
        if trigger == "manual" and not _can_request(unit, row, parent, actor):
            raise ChangeRequestError("rollback_forbidden",
                                     "only the creator, an approver of the CR or an admin_tenant requests a rollback")
        items = _reversed_items(row, item_plan(row, cr_items(unit, parent)))
        if info.get("key") and not child and info.get("result") is None:
            key, attempt = str(info["key"]), int(info.get("attempts") or 1)
        else:
            attempt = int(info.get("attempts") or 0) + 1
            key = f"rollback:{parent}:{attempt}"
        merge_meta_key(unit, parent, "rollback", {
            "key": key, "attempts": attempt, "requested_at": moment.isoformat(), "trigger": trigger, "actor": actor,
            "reason": (reason or "").strip() or None, "cr_id": None, "result": None,
        })
        human = human_approved(unit, parent, row)
        parent_risk = row.get("risk_level")
    problem = check_validity(source_reader, items)
    if problem is not None:
        with repo.unit(tenant) as unit:
            _suggest(unit, parent, reason=problem, trigger=trigger, actor=actor, moment=moment,
                     degraded=problem != "read_failed")
        _audit("change_request.rollback_not_valid", tenant, parent, {"reason": problem, "trigger": trigger}, audit_sink,
               actor=actor)
        return RollbackResult(parent, None, None, "not_valid", problem, moment)
    level = str(row.get("object_level") or "adset")
    first_field = items[0]["field"]
    single = len(items) == 1
    created = create_change_request(
        repo, tenant_id=tenant, client_id=str(row["client_id"]), submitted_by=actor, source="rollback",
        idempotency_key=key,
        items=[ChangeItem(level, i["object_id"], i["written"], i["before"]) for i in items],
        action=reverse_action(row), precondition={first_field: items[0]["written"]} if single else None,
        diff={"field": first_field, "rollback_of": parent, "trigger": trigger}, parent_cr_id=parent,
        object_level=level, external_object_id=row.get("external_object_id"),
        campaign_id=None if level == "campaign" else row.get("external_campaign_id"),
        ad_account_id=row.get("external_account_id"), currency=row.get("currency"),
        account_timezone=row.get("account_timezone"), environ=environ, audit_sink=audit_sink,
        transfer_parent_locks=True,
    )
    rollback_cr = created.change_request.id
    status = created.change_request.status
    if status == "DRAFT":
        try:
            check = run_policy_check_server(repo, tenant_id=tenant, cr_id=rollback_cr, fresh_facts=fresh_facts,
                                            stores=stores, actor_id=actor, environ=environ, now=moment)
            status = check.change_request.status
        except ChangeRequestError as exc:
            if exc.code != "status_conflict":
                raise
            # Another worker on the same request moved the rollback CR out of DRAFT first: its policy check and
            # evaluation stand, nothing more is written here.
            with repo.unit(tenant) as unit:
                current = lock_cr_row(unit, rollback_cr)
            if (current is None or current["status"] == "DRAFT" or current.get("source") != "rollback"
                    or str(current.get("parent_cr_id") or "") != parent):
                raise
            return RollbackResult(parent, rollback_cr, current["status"], "replayed", None, moment)
    floor = None
    with repo.unit(tenant) as unit:
        if human and status == "PENDING_APPROVAL":
            floor = _raise_risk(unit, rollback_cr, parent_risk)
        current = lock_cr_row(unit, rollback_cr)
        status = current["status"] if current else status
        merge_meta_key(unit, parent, "rollback", {"cr_id": rollback_cr, "queued_at": moment.isoformat(),
                                                  "rollback_cr_status": status, "risk_floor": floor})
        if status in FAILED_ENDS:
            merge_meta_key(unit, parent, "rollback", {"result": "failed", "result_at": moment.isoformat()})
    _audit("change_request.rollback_requested", tenant, parent,
           {"rollback_cr_id": rollback_cr, "trigger": trigger, "status": status, "risk_floor": floor,
            "items": [i["object_id"] for i in items]}, audit_sink, actor=actor)
    return RollbackResult(parent, rollback_cr, status, "created" if created.created else "replayed", None, moment,
                          moment, floor)


def _raise_risk(unit: Any, rollback_cr: str, parent_risk: Any) -> str | None:
    """Rolling back a human-approved change needs an approver of the same level (4.8.4): the rollback CR's risk is
    raised to the original CR's when the policy gave it a lower one, so D6 asks for as many signatures (proposal)."""
    from ptt_meta.cr_approvals import _RISK_RANK

    row = lock_cr_row(unit, rollback_cr)
    if row is None or parent_risk not in _RISK_RANK:
        return None
    current = row.get("risk_level")
    if current in _RISK_RANK and _RISK_RANK[current] >= _RISK_RANK[parent_risk]:
        return None
    if isinstance(unit, _InMemoryUnit):
        unit.store.rows[(unit.tenant, rollback_cr)]["risk_level"] = parent_risk
    else:
        legacy_rls(unit.cur, unit.tenant)
        unit.cur.execute(SET_RISK_SQL, {"tenant_id": unit.tenant, "cr_id": rollback_cr, "risk_level": parent_risk})
    return str(parent_risk)


def _auto_rollbacks_since(unit: Any, row: Mapping[str, Any], since: datetime) -> int:
    level, oid = row.get("object_level"), row.get("external_object_id")
    if isinstance(unit, _InMemoryUnit):
        from ptt_meta.cr_approvals import _ops

        ops = _ops(unit)
        count = 0
        for (tenant, cr), other in unit.store.rows.items():
            if tenant != unit.tenant or other.get("source") != "rollback" or other.get("submitted_by") != AUTO_ACTOR:
                continue
            if (other.get("object_level"), other.get("external_object_id")) != (level, oid):
                continue
            created = ops.entered_at(cr, "DRAFT")
            if created is not None and created > since:
                count += 1
        return count
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(AUTO_ROLLBACKS_SQL, {"tenant_id": unit.tenant, "actor": AUTO_ACTOR, "object_level": level,
                                          "object_id": oid, "since": since})
    return int(unit.cur.fetchone()[0])


def auto_rollback(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    reader: Reader | None = None,
    mock: Any = None,
    checkpoint: Any = None,
    fresh_facts: Mapping[str, Any] | None = None,
    stores: Mapping[str, Any] | None = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    audit_sink: AuditSink | None = None,
) -> RollbackResult:
    """FR-7.12: a worsened agent change nobody approved -> rollback CR; a human-approved change, or a second automatic
    rollback of the object inside max_auto_rollbacks_per_object_hours -> suggestion only."""
    require_rollback(environ)
    tenant = _require_uuid("tenant_id", tenant_id)
    parent = _require_uuid("cr_id", cr_id)
    assert tenant is not None and parent is not None
    moment = _server_now(now)
    verdict = getattr(checkpoint, "verdict", None) or "worsened"
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, parent)
        if row is None:
            raise ChangeRequestError("not_found")
        if row["status"] != "MONITORING":
            return RollbackResult(parent, None, None, "skipped", "not_monitoring", moment)
        why = None
        if human_approved(unit, parent, row):
            why = "human_approved_change"
        elif _auto_rollbacks_since(unit, row, moment - timedelta(hours=max_auto_rollbacks_hours(
                server_params(unit, row, build_policy_action(row, cr_items(unit, parent)), environ)))) >= 1:
            why = "auto_rollback_cap"
        if why is not None:
            _suggest(unit, parent, reason=why, trigger="auto", actor=AUTO_ACTOR, moment=moment, degraded=False)
    if why is not None:
        _audit("change_request.rollback_suggested", tenant, parent, {"reason": why, "verdict": verdict}, audit_sink,
               actor=AUTO_ACTOR)
        return RollbackResult(parent, None, None, "suggested", why, moment)
    return request_rollback(repo, tenant_id=tenant, cr_id=parent, actor_id=AUTO_ACTOR, reason=f"auto:{verdict}",
                            trigger="auto", reader=reader, mock=mock, fresh_facts=fresh_facts, stores=stores,
                            environ=environ, now=moment, audit_sink=audit_sink)


def _rollback_items(row: Mapping[str, Any], items: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    plan = item_plan(row, items)
    return [{"object_id": p["object_id"], "field": p["field"], "written": p["expected"], "before": p["target"]}
            for p in plan]


def cancel_invalid_rollback(repo: Any, *, tenant_id: str, rollback_cr_id: str, reason: str, moment: datetime,
                            audit_sink: AuditSink | None = None) -> bool:
    """SCHEDULED / QUEUED rollback CR whose object changed or disappeared -> CANCELLED (locks back to the original
    CR), original CR stays MONITORING, verification_status degraded, rollback suggested."""
    with repo.unit(tenant_id) as unit:
        row = lock_cr_row(unit, rollback_cr_id)
        if row is None or row["status"] not in ("SCHEDULED", "QUEUED", "ON_HOLD"):
            return False
        from ptt_meta.executor import cancel_timers_in_unit

        transition_in_unit(unit, cr_id=rollback_cr_id, from_state=row["status"], to_state="CANCELLED",
                           idempotency_key=f"rollback:{rollback_cr_id}:not_valid", actor_id=ROLLBACK_ACTOR,
                           reason=reason)
        cancel_timers_in_unit(unit, rollback_cr_id)
        parent = row.get("parent_cr_id")
        if parent:
            parent_row = lock_cr_row(unit, str(parent))
            if parent_row is not None and parent_row["status"] == "MONITORING":
                _suggest(unit, str(parent), reason=reason, trigger=str((row.get("diff") or {}).get("trigger") or "manual"),
                         actor=ROLLBACK_ACTOR, moment=moment, degraded=True)
                merge_meta_key(unit, str(parent), "rollback", {"rollback_cr_status": "CANCELLED"})
    _audit("change_request.rollback_cancelled", tenant_id, rollback_cr_id, {"reason": reason, "parent_cr_id": parent},
           audit_sink, actor=ROLLBACK_ACTOR)
    return True


def settle_rollback(repo: Any, *, tenant_id: str, rollback_cr_id: str, moment: datetime,
                    audit_sink: AuditSink | None = None) -> str | None:
    """Record on the original CR how a rollback CR ended without rolling back (FAILED and the other failed ends, or
    DRAFT after an executor conflict). The original CR stays MONITORING; there is no ROLLBACK_FAILED state."""
    with repo.unit(tenant_id) as unit:
        row = lock_cr_row(unit, rollback_cr_id)
        if row is None or not row.get("parent_cr_id"):
            return None
        parent = str(row["parent_cr_id"])
        parent_row = lock_cr_row(unit, parent)
        if parent_row is None or parent_row["status"] != "MONITORING":
            return None
        info = _rollback_info(parent_row)
        if info.get("cr_id") != rollback_cr_id or info.get("result") is not None:
            return None
        status = row["status"]
        if status in FAILED_ENDS:
            result = "failed"
        elif status == "DRAFT" and _meta_key(row, "execution").get("outcome") == "draft":
            result = "suggested"
        else:
            return None
        reason = row.get("execution_error") or _meta_key(row, "execution").get("outcome_reason") or status.lower()
        if result == "suggested":
            _suggest(unit, parent, reason=str(reason), trigger="auto" if row.get("submitted_by") == AUTO_ACTOR else "manual",
                     actor=ROLLBACK_ACTOR, moment=moment, degraded=True)
        else:
            merge_meta_key(unit, parent, "rollback", {"result": "failed", "reason": str(reason),
                                                      "result_at": moment.isoformat()})
        merge_meta_key(unit, parent, "rollback", {"rollback_cr_status": status})
    _audit("change_request.rollback_ended", tenant_id, parent, {"rollback_cr_id": rollback_cr_id, "status": status,
                                                                "result": result, "reason": str(reason)},
           audit_sink, actor=ROLLBACK_ACTOR)
    return result


@dataclass(frozen=True)
class ProposalExpiry:
    cr_id: str
    kind: str  # suggestion / draft_rollback
    deadline: datetime
    rollback_cr_id: str | None = None


def proposal_deadline(row: Mapping[str, Any], items: Sequence[Mapping[str, Any]], params: Any) -> datetime | None:
    """executed_at of the original CR + its monitoring window (as stored when it entered MONITORING) +
    PROPOSAL_GRACE_HOURS (proposal). executed_at, not the time of the suggestion: the deadline never moves."""
    executed = row.get("executed_at")
    if not executed:
        return None
    window = _positive_int(verification_of(row).get("window_hours")) or window_hours(action_code(row, items), params)
    return as_utc("executed_at", executed) + timedelta(hours=window + PROPOSAL_GRACE_HOURS)


def _pending_proposal(unit: Any, row: Mapping[str, Any]) -> tuple[str, str | None] | None:
    """("suggestion", None) for a MONITORING CR waiting on a rollback suggestion with no rollback CR running,
    ("draft_rollback", id) when its rollback CR is stuck in DRAFT after an executor conflict, else None."""
    if row.get("status") != "MONITORING" or str(row.get("source") or "") == "rollback":
        return None
    info = _rollback_info(row)
    child = info.get("cr_id")
    if child:
        child_row = lock_cr_row(unit, str(child))
        if (child_row is not None and child_row["status"] == "DRAFT"
                and _meta_key(child_row, "execution").get("outcome") == "draft"):
            return "draft_rollback", str(child)
    if not (verification_of(row).get("rollback_suggested") or info.get("result") == "suggested"):
        return None
    if active_rollback(unit, row) is not None:
        return None
    return "suggestion", None


MONITORING_PAGE_SQL = """
SELECT id::text, created_at FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND status = 'MONITORING'
  AND (%(after_id)s::uuid IS NULL OR (created_at, id) > (%(after_at)s::timestamptz, %(after_id)s::uuid))
ORDER BY created_at, id
LIMIT %(limit)s
"""


def _monitoring_page(unit: Any, after: tuple[Any, str] | None, limit: int) -> list[tuple[Any, str]]:
    """(created_at, id) of MONITORING CRs after the cursor, oldest first."""
    if isinstance(unit, _InMemoryUnit):
        rows = sorted((str(row.get("created_at") or ""), cr) for (tenant, cr), row in unit.store.rows.items()
                      if tenant == unit.tenant and row["status"] == "MONITORING")
        start = (str(after[0]), after[1]) if after is not None else None
        return [r for r in rows if start is None or r > start][:limit]
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(MONITORING_PAGE_SQL, {"tenant_id": unit.tenant, "after_at": after[0] if after else None,
                                           "after_id": after[1] if after else None, "limit": limit})
    return [(r[1], str(r[0])) for r in unit.cur.fetchall()]


def _all_monitoring(repo: Any, tenant: str, page: int) -> list[str]:
    """Every MONITORING CR of the tenant, read page by page: CRs that never expire (a rollback still running) must
    not hide later ones behind a fixed LIMIT."""
    found: list[str] = []
    after: tuple[Any, str] | None = None
    size = max(1, int(page))
    while True:
        with repo.unit(tenant) as unit:
            rows = _monitoring_page(unit, after, size)
        found.extend(cr for _, cr in rows)
        if len(rows) < size:
            return found
        after = rows[-1]


def expire_rollback_proposals(repo: Any, *, tenant_id: str, environ: Mapping[str, str] | None = None,
                              now: datetime | None = None, limit: int = 100,
                              audit_sink: AuditSink | None = None) -> list[ProposalExpiry]:
    """Review D8: a rollback suggestion (or a rollback CR stuck in DRAFT after an executor conflict) past its deadline
    ends the original CR MONITORING -> VERIFIED, verification_status kept (pending / degraded), and releases every
    lock in that one transaction (the stuck rollback CR's locks too). Audit only, no notification. Idempotent.
    Every MONITORING CR is looked at, `limit` per page."""
    require_verify(environ)
    tenant = _require_uuid("tenant_id", tenant_id)
    assert tenant is not None
    moment = _server_now(now)
    candidates = _all_monitoring(repo, tenant, limit)
    out: list[ProposalExpiry] = []
    for cr in candidates:
        with repo.unit(tenant) as unit:
            row = lock_cr_row(unit, cr)
            pending = _pending_proposal(unit, row) if row is not None else None
            if row is None or pending is None:
                continue
            kind, child = pending
            items = cr_items(unit, cr)
            deadline = proposal_deadline(row, items, server_params(unit, row, build_policy_action(row, items), environ))
            if deadline is None or moment < deadline:
                continue
            expired = {"at": moment.isoformat(), "deadline": deadline.isoformat(), "reason": kind}
            if child is not None:
                unit.release(child)
                merge_meta_key(unit, child, "rollback", {"expired": {**expired, "parent_cr_id": cr}})
            transition_in_unit(unit, cr_id=cr, from_state="MONITORING", to_state="VERIFIED",
                               idempotency_key=f"rollback:{cr}:proposal_expired", actor_id=ROLLBACK_ACTOR,
                               reason="rollback_proposal_expired")
            merge_meta_key(unit, cr, "verification", {"proposal_expired": expired})
            status_kept = row.get("verification_status")
        _audit("change_request.rollback_proposal_expired", tenant, cr,
               {**expired, "rollback_cr_id": child, "verification_status_kept": status_kept}, audit_sink,
               actor=ROLLBACK_ACTOR, before={"status": "MONITORING"})
        out.append(ProposalExpiry(cr, kind, deadline, child))
    return out


PASS_STATES = ("SCHEDULED", "QUEUED", "EXECUTING", "SUCCESS", "PARTIAL", "DRAFT") + tuple(sorted(FAILED_ENDS))
# Ended rollback CRs (failed ends, DRAFT) are only work while settle_rollback can still record them: the original CR
# is MONITORING, its meta_response.rollback points at this rollback CR and has no result yet (review D13). Read only.
SETTLE_STATES = ("DRAFT",) + tuple(sorted(FAILED_ENDS))
ROLLBACK_PAGE_SQL = """
SELECT c.id::text, c.created_at FROM campaign_write_requests c
WHERE c.tenant_id = %(tenant_id)s AND c.source = 'rollback' AND c.parent_cr_id IS NOT NULL
  AND c.status = ANY(%(states)s::text[])
  AND (c.status <> ALL(%(settle_states)s::text[]) OR EXISTS (
        SELECT 1 FROM campaign_write_requests p
        WHERE p.tenant_id = c.tenant_id AND p.id = c.parent_cr_id AND p.status = 'MONITORING'
          AND p.meta_response -> 'rollback' ->> 'cr_id' = c.id::text
          AND COALESCE(p.meta_response -> 'rollback' -> 'result', 'null'::jsonb) = 'null'::jsonb))
  AND (%(after_id)s::uuid IS NULL OR (c.created_at, c.id) > (%(after_at)s::timestamptz, %(after_id)s::uuid))
ORDER BY c.created_at, c.id
LIMIT %(limit)s
"""


def _settle_pending(row: Mapping[str, Any], parent: Mapping[str, Any] | None, cr: str) -> bool:
    if row["status"] not in SETTLE_STATES:
        return True
    if parent is None or parent.get("status") != "MONITORING":
        return False
    info = _rollback_info(parent)
    return info.get("cr_id") == cr and info.get("result") is None


def _rollback_page(unit: Any, states: Sequence[str], after: tuple[Any, str] | None,
                   limit: int) -> list[tuple[Any, str]]:
    """(created_at, id) of rollback CRs (source 'rollback' with a parent) in `states` after the cursor, oldest first."""
    if isinstance(unit, _InMemoryUnit):
        store = unit.store.rows
        rows = sorted((str(row.get("created_at") or ""), cr) for (tenant, cr), row in store.items()
                      if tenant == unit.tenant and row["status"] in states and row.get("source") == "rollback"
                      and row.get("parent_cr_id")
                      and _settle_pending(row, store.get((tenant, str(row["parent_cr_id"]))), cr))
        start = (str(after[0]), after[1]) if after is not None else None
        return [r for r in rows if start is None or r > start][:limit]
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(ROLLBACK_PAGE_SQL, {"tenant_id": unit.tenant, "states": list(states),
                                         "settle_states": list(SETTLE_STATES),
                                         "after_at": after[0] if after else None,
                                         "after_id": after[1] if after else None, "limit": limit})
    return [(r[1], str(r[0])) for r in unit.cur.fetchall()]


def _rollback_pages(repo: Any, tenant: str, states: Sequence[str], page: int) -> list[list[str]]:
    """Every rollback CR of the tenant in `states`, `page` per transaction. Closed CRs of other sources (and settled
    rollback CRs) must not hide a due rollback CR behind a fixed LIMIT (review D10 A1)."""
    pages: list[list[str]] = []
    after: tuple[Any, str] | None = None
    size = max(1, int(page))
    while True:
        with repo.unit(tenant) as unit:
            rows = _rollback_page(unit, states, after, size)
        if rows:
            pages.append([cr for _, cr in rows])
        if len(rows) < size:
            return pages
        after = rows[-1]


def run_rollback_pass(
    repo: Any,
    *,
    tenant_id: str,
    gate: Any,
    reader: Reader | None = None,
    fresh_facts: Any = None,
    kill_switch_store: Any = None,
    breaker_store: Any = None,
    worker_id: str | None = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    limit: int = 100,
    audit_sink: AuditSink | None = None,
) -> RollbackPass:
    """One rollback pass for one tenant, callable from tests (no background loop): check 4.8.4 right before each due
    rollback CR is sent, run the valid ones through the D7 executor, read back what was written (cr_verify) and
    record failed rollbacks on their original CR."""
    from ptt_meta.executor import _mock_of, execute_change_request, require_executor

    require_rollback(environ)
    require_executor(environ)
    mock = _mock_of(gate, environ)
    source_reader = resolve_reader(reader, None if getattr(mock, "live", False) else mock)
    tenant = _require_uuid("tenant_id", tenant_id)
    assert tenant is not None
    moment = _server_now(now)
    out = RollbackPass()
    candidates = []
    for page in _rollback_pages(repo, tenant, PASS_STATES, limit):
        with repo.unit(tenant) as unit:
            for cr in page:
                row = lock_cr_row(unit, cr)
                if row is not None and row.get("source") == "rollback" and row.get("parent_cr_id"):
                    candidates.append((cr, row["status"], _rollback_items(row, cr_items(unit, cr))))
    for cr, status, items in candidates:
        try:
            if status in ("SCHEDULED", "QUEUED"):
                problem = check_validity(source_reader, items)
                if problem in ("object_missing", "object_changed"):
                    if cancel_invalid_rollback(repo, tenant_id=tenant, rollback_cr_id=cr, reason=problem,
                                               moment=moment, audit_sink=audit_sink):
                        out.cancelled.append((cr, problem))
                    continue
                if problem is not None:
                    continue
            if status in ("SCHEDULED", "QUEUED", "EXECUTING"):
                result = execute_change_request(repo, tenant_id=tenant, cr_id=cr, gate=gate, fresh_facts=fresh_facts,
                                                kill_switch_store=kill_switch_store, breaker_store=breaker_store,
                                                worker_id=worker_id, environ=environ, now=moment,
                                                audit_sink=audit_sink)
                out.results.append(result)
                status = result.status
            if status in ("SUCCESS", "PARTIAL"):
                out.results.append(verify_after_write(repo, tenant_id=tenant, cr_id=cr, reader=source_reader,
                                                      environ=environ, now=moment, audit_sink=audit_sink))
                continue
            settled = settle_rollback(repo, tenant_id=tenant, rollback_cr_id=cr, moment=moment, audit_sink=audit_sink)
            if settled is not None:
                out.settled.append((cr, settled))
        except ChangeRequestError as exc:
            out.errors.append((cr, exc.code))
    return out

