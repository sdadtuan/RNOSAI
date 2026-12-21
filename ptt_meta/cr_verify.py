"""GĐ3 D8 part B: verification after a write and monitoring (spec FR-7.10, FR-7.11, FR-8.7, FR-7.36/7.37, AC-30).

- verify_after_write: right after SUCCESS / PARTIAL, read every applied / unknown item back through an injected
  reader (default: MetaWriteMock.objects; no HTTP path), reconcile unknown items (target -> applied, old value ->
  failed, anything else -> drift), SUCCESS / PARTIAL -> MONITORING, verification_status pending (degraded on drift),
  and one durable verify_checkpoint timer per checkpoint inside the monitoring window of the action.
- run_checkpoint: one meta_change_verifications row per (cr, checkpoint_hours) (ON CONFLICT DO NOTHING), verdict
  stable / worsened / insufficient_data / noisy / readback_mismatch (proposal; the column has no CHECK), drift ->
  degraded + noisy, end of the window -> MONITORING -> VERIFIED, worsened -> auto rollback candidate (agent change)
  or meta_response.verification.rollback_suggested (human-approved change).
- CB-11: at write_lock.evaluation_hours an agent change is judged against write_lock.worsen_threshold_pct and
  write_lock.min_results; either one null -> no conclusion (param_missing). Consecutive worsened changes on one ad
  account and action kind reach write_lock.consecutive_worsening_changes -> open_breaker("CB-11") when breakers
  are on. The chain is read from meta_response.verification.cb11 of the CRs (proposal).
- A rollback CR (source='rollback') read back equal to the snapshot -> rollback CR VERIFIED and its parent
  MONITORING -> ROLLED_BACK (verification_status rolled_back) in one transaction.

Every step runs in repo.unit(tenant) with the CR row locked FOR UPDATE (legacy RLS); reads of Meta happen outside
any transaction. meta_response is only written through merge_meta_response under its own keys (verification,
rollback). Needs PTT_META_AGENT_CR_CORE_ENABLED, PTT_META_AGENT_EXECUTOR_ENABLED and
PTT_META_AGENT_ROLLBACK_ENABLED (proposal). No model, no network, no notification (audit only).
"""
from __future__ import annotations

import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Callable, Mapping, Protocol, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.campaign_write import real_write_mode
from ptt_meta.change_requests import (
    ChangeRequestError,
    _InMemoryUnit,
    _require_uuid,
    canonical_json,
    cr_core_enabled,
    transition_in_unit,
    workflow_id_for,
)
from ptt_meta.cr_server_inputs import (
    EXECUTOR_FLAG,
    build_policy_action,
    cr_items,
    executor_enabled,
    item_expected,
    item_target,
    legacy_rls,
    lock_cr_row,
    merge_meta_response,
    normalize_value,
    server_params,
    write_field,
)
from ptt_meta.executor import _set_execution, _set_item_status, due_timers_in_unit, schedule_timer_in_unit
from ptt_meta.workflow_port import WorkflowTimer, as_utc

FLAG = "PTT_META_AGENT_ROLLBACK_ENABLED"
CR_CORE_FLAG = "PTT_META_AGENT_CR_CORE_ENABLED"
REQUIRED_FLAGS = (CR_CORE_FLAG, EXECUTOR_FLAG, FLAG)
VERIFY_ACTOR = "system:verify"

TIMER_VERIFY_CHECKPOINT = "verify_checkpoint"  # proposal (D0 timer kinds are free text)

VERDICT_STABLE = "stable"
VERDICT_WORSENED = "worsened"
VERDICT_INSUFFICIENT = "insufficient_data"
VERDICT_NOISY = "noisy"
VERDICT_READBACK_MISMATCH = "readback_mismatch"
VERDICTS = (VERDICT_STABLE, VERDICT_WORSENED, VERDICT_INSUFFICIENT, VERDICT_NOISY, VERDICT_READBACK_MISMATCH)

VS_PENDING = "pending"
VS_VERIFIED = "verified"
VS_DEGRADED = "degraded"
VS_ROLLED_BACK = "rolled_back"

# Spec Appendix A, monitoring.* (MĐ values), from GD3_POLICY_DEFAULTS; a tenant policy may override them.
WINDOW_HOURS_KEY = "monitoring.window_hours"
CHECKPOINTS_HOURS_KEY = "monitoring.checkpoints_hours"
MAX_AUTO_ROLLBACKS_KEY = "monitoring.auto_rollback.max_auto_rollbacks_per_object_hours"
# Action code -> Appendix A rule name (the spec calls budget_reallocate "reallocation").
RULE_NAME: Mapping[str, str] = {"budget_increase": "budget_increase", "budget_decrease": "budget_decrease",
                                "pause_adset": "pause_adset", "creative_rotation": "creative_rotation",
                                "budget_reallocate": "reallocation"}
_RULE_PCT_KEYS = ("worse_than_baseline_pct", "worse_than_previous_pct", "drop_pct")
_COST_METRICS = frozenset({"cpa", "group_cpa", "cpl"})
DEFAULT_WINDOW_HOURS = 24  # proposal for actions without a monitoring.window_hours entry (activate, rename, url_tags)


def rule_from_spec(spec: Any) -> dict[str, Any] | None:
    """Appendix A rule ({"metric", "worse_than_baseline_pct" | "worse_than_previous_pct" | "drop_pct", guards}) as
    {"metric", "direction", "pct", guards}: a cost metric gets worse going up, anything else going down."""
    if not isinstance(spec, Mapping) or not spec.get("metric"):
        return None
    pct = next((spec[k] for k in _RULE_PCT_KEYS if spec.get(k) is not None), None)
    if isinstance(pct, bool) or not isinstance(pct, (int, float)) or pct <= 0:
        return None
    rule = {"metric": str(spec["metric"]), "direction": "up" if spec["metric"] in _COST_METRICS else "down",
            "pct": pct}
    for guard in ("min_spend_multiple_of_target_cpa", "min_impressions"):
        if spec.get(guard) is not None:
            rule[guard] = spec[guard]
    return rule


def _param(params: Any, key: str) -> Any:
    from ptt_meta.policy_params import policy_param

    value = params.get(key) if params is not None else None
    return policy_param(key).value if value is None else value


def _positive_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or int(value) != value or value <= 0:
        return None
    return int(value)


def monitoring_windows(params: Any = None) -> dict[str, int]:
    from ptt_meta.policy_params import policy_param

    defaults = dict(policy_param(WINDOW_HOURS_KEY).value)
    value = _param(params, WINDOW_HOURS_KEY)
    if not isinstance(value, Mapping):
        return defaults
    return {k: _positive_int(value.get(k)) or v for k, v in defaults.items()}


def checkpoints_hours(params: Any = None) -> tuple[int, ...]:
    from ptt_meta.policy_params import policy_param

    value = _param(params, CHECKPOINTS_HOURS_KEY)
    hours = [_positive_int(h) for h in value] if isinstance(value, (list, tuple)) else []
    if not hours or None in hours:
        return tuple(policy_param(CHECKPOINTS_HOURS_KEY).value)
    return tuple(sorted(set(h for h in hours if h is not None)))


def auto_rollback_rules(params: Any = None) -> dict[str, dict[str, Any]]:
    from ptt_meta.policy_params import policy_param

    out = {}
    for code, name in RULE_NAME.items():
        key = f"monitoring.auto_rollback.{name}"
        rule = rule_from_spec(_param(params, key)) or rule_from_spec(policy_param(key).value)
        if rule is not None:
            out[code] = rule
    return out


def max_auto_rollbacks_hours(params: Any = None) -> int:
    from ptt_meta.policy_params import policy_param

    return _positive_int(_param(params, MAX_AUTO_ROLLBACKS_KEY)) or int(policy_param(MAX_AUTO_ROLLBACKS_KEY).value)


MONITORING_WINDOW_HOURS: Mapping[str, int] = monitoring_windows()
CHECKPOINTS_HOURS: tuple[int, ...] = checkpoints_hours()
AUTO_ROLLBACK_RULES: Mapping[str, Mapping[str, Any]] = auto_rollback_rules()
MAX_AUTO_ROLLBACKS_PER_OBJECT_HOURS = max_auto_rollbacks_hours()
WINDOW_KIND: Mapping[str, str] = {
    "budget_increase": "budget_change", "budget_decrease": "budget_change", "pause_adset": "pause",
    "pause_ad": "pause", "pause_campaign_protective": "pause", "creative_rotation": "creative_rotation",
    "budget_reallocate": "reallocation",
}
AGENT_SOURCES = frozenset({"agent", "playbook"})
_TIMER_MARK = re.compile(r"^timer:" + TIMER_VERIFY_CHECKPOINT + r":[0-9a-f-]{36}:(\d+)$")

ERROR_CODES = ("verify_disabled", "not_found", "reader_required")


class VerifyDisabled(ChangeRequestError):
    def __init__(self, missing: Sequence[str] = ()) -> None:
        super().__init__("verify_disabled", f"{', '.join(missing) or FLAG} is OFF")
        self.missing = tuple(missing)


def missing_flags(environ: Mapping[str, str] | None = None) -> list[str]:
    state = {CR_CORE_FLAG: cr_core_enabled(environ), EXECUTOR_FLAG: executor_enabled(environ),
             FLAG: flag_enabled(FLAG, environ)}
    return [name for name in REQUIRED_FLAGS if not state[name]]


def require_verify(environ: Mapping[str, str] | None = None) -> None:
    missing = missing_flags(environ)
    if missing:
        raise VerifyDisabled(missing)


# --- reader ---------------------------------------------------------------------------------------------------------


class Reader(Protocol):
    def read(self, object_id: str, field: str) -> tuple[bool, Any]: ...


class MockReader:
    """Reads MetaWriteMock.objects (the only reader in D8; no HTTP path)."""

    def __init__(self, mock: Any) -> None:
        self.mock = mock

    def read(self, object_id: str, field: str) -> tuple[bool, Any]:
        obj = self.mock.objects.get(object_id)
        if obj is None:
            return False, None
        return True, obj.get(field)


def resolve_reader(reader: Reader | None, mock: Any = None) -> Reader:
    if reader is not None:
        return reader
    if mock is not None:
        return MockReader(mock)
    raise ChangeRequestError("reader_required", "pass a reader or a MetaWriteMock")


MetricsProvider = Callable[[Mapping[str, Any], int], "Mapping[str, Any] | None"]


# --- results --------------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class VerifyResult:
    cr_id: str
    status: str
    outcome: str
    items: Mapping[str, str] = field(default_factory=dict)  # object_id -> match / drift / missing / applied / failed
    verification_status: str | None = None
    checkpoints: tuple[int, ...] = ()
    states: tuple[str, ...] = ()
    replayed: bool = False


@dataclass(frozen=True)
class CheckpointResult:
    cr_id: str
    checkpoint_hours: int
    verdict: str | None
    reason: str | None
    status: str
    verification_status: str | None = None
    replayed: bool = False
    rollback_candidate: bool = False
    rollback_suggested: bool = False
    cb11: Mapping[str, Any] | None = None
    states: tuple[str, ...] = ()


@dataclass
class VerifyPass:
    verified: list[VerifyResult] = field(default_factory=list)
    checkpoints: list[CheckpointResult] = field(default_factory=list)
    rollbacks: list[Any] = field(default_factory=list)
    timers: list[WorkflowTimer] = field(default_factory=list)
    errors: list[tuple[str, str]] = field(default_factory=list)
    expired: list[Any] = field(default_factory=list)


# --- storage helpers (memory or Postgres unit) ---------------------------------------------------------------------

SET_VERIFICATION_STATUS_SQL = """
UPDATE campaign_write_requests SET verification_status = %(status)s, updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s
"""
VERIFICATION_COLUMNS = "id::text, tenant_id::text, cr_id::text, checkpoint_hours, metrics_before, metrics_after, verdict, created_at"
INSERT_VERIFICATION_SQL = f"""
INSERT INTO meta_change_verifications (tenant_id, cr_id, checkpoint_hours, metrics_before, metrics_after, verdict)
VALUES (%(tenant_id)s, %(cr_id)s, %(checkpoint_hours)s, %(metrics_before)s::jsonb, %(metrics_after)s::jsonb, %(verdict)s)
ON CONFLICT (tenant_id, cr_id, checkpoint_hours) DO NOTHING
RETURNING {VERIFICATION_COLUMNS}
"""
VERIFICATIONS_OF_CR_SQL = f"""
SELECT {VERIFICATION_COLUMNS} FROM meta_change_verifications
WHERE tenant_id = %(tenant_id)s AND cr_id = %(cr_id)s
ORDER BY checkpoint_hours
"""
CB11_CHAIN_SQL = """
SELECT id::text AS id, executed_at, meta_response -> 'verification' -> 'cb11' AS cb11
FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND external_account_id = %(account)s AND source IN ('agent', 'playbook')
  AND meta_response -> 'verification' -> 'cb11' IS NOT NULL
ORDER BY executed_at DESC NULLS LAST, id DESC
LIMIT 50
"""
CRS_IN_STATES_SQL = """
SELECT id::text FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND status = ANY(%(states)s::text[])
ORDER BY created_at, id
LIMIT %(limit)s
"""


def _dict_rows(cur: Any) -> list[dict[str, Any]]:
    names = [column[0] for column in cur.description]
    return [dict(zip(names, row)) for row in cur.fetchall()]


def set_verification_status(unit: Any, cr_id: str, status: str) -> None:
    if isinstance(unit, _InMemoryUnit):
        unit.store.rows[(unit.tenant, cr_id)]["verification_status"] = status
        return
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(SET_VERIFICATION_STATUS_SQL, {"tenant_id": unit.tenant, "cr_id": cr_id, "status": status})


def insert_verification(unit: Any, *, cr_id: str, checkpoint_hours: int, metrics_before: Any, metrics_after: Any,
                        verdict: str) -> tuple[dict[str, Any], bool]:
    """(row, inserted). A second row for the same (tenant_id, cr_id, checkpoint_hours) is never written; the first
    one is returned with inserted=False."""
    hours = int(checkpoint_hours)
    if isinstance(unit, _InMemoryUnit):
        if hours <= 0:
            raise ChangeRequestError("checkpoint_invalid", "checkpoint_hours must be > 0")
        for row in unit.store.verifications:
            if (row["tenant_id"], row["cr_id"], row["checkpoint_hours"]) == (unit.tenant, cr_id, hours):
                return dict(row), False
        row = {"id": str(uuid.uuid4()), "tenant_id": unit.tenant, "cr_id": cr_id, "checkpoint_hours": hours,
               "metrics_before": metrics_before, "metrics_after": metrics_after, "verdict": verdict,
               "created_at": unit.store.clock()}
        unit.store.verifications.append(row)
        return dict(row), True
    unit.cur.execute(INSERT_VERIFICATION_SQL, {
        "tenant_id": unit.tenant, "cr_id": cr_id, "checkpoint_hours": hours,
        "metrics_before": None if metrics_before is None else canonical_json(metrics_before),
        "metrics_after": None if metrics_after is None else canonical_json(metrics_after), "verdict": verdict,
    })
    rows = _dict_rows(unit.cur)
    if rows:
        return rows[0], True
    existing = find_verification(unit, cr_id, hours)
    if existing is None:
        raise ChangeRequestError("verification_conflict", "verification row disappeared after conflict")
    return existing, False


def verifications_of(unit: Any, cr_id: str) -> list[dict[str, Any]]:
    if isinstance(unit, _InMemoryUnit):
        rows = [dict(r) for r in unit.store.verifications if r["tenant_id"] == unit.tenant and r["cr_id"] == cr_id]
        return sorted(rows, key=lambda r: r["checkpoint_hours"])
    unit.cur.execute(VERIFICATIONS_OF_CR_SQL, {"tenant_id": unit.tenant, "cr_id": cr_id})
    return _dict_rows(unit.cur)


def find_verification(unit: Any, cr_id: str, hours: int) -> dict[str, Any] | None:
    return next((r for r in verifications_of(unit, cr_id) if int(r["checkpoint_hours"]) == int(hours)), None)


def crs_in_states(unit: Any, states: Sequence[str], limit: int) -> list[str]:
    if isinstance(unit, _InMemoryUnit):
        return [cr for (tenant, cr), row in unit.store.rows.items() if tenant == unit.tenant and row["status"] in states][:limit]
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(CRS_IN_STATES_SQL, {"tenant_id": unit.tenant, "states": list(states), "limit": limit})
    return [str(r[0]) for r in unit.cur.fetchall()]


STATES_PAGE_SQL = """
SELECT id::text, created_at FROM campaign_write_requests
WHERE tenant_id = %(tenant_id)s AND status = ANY(%(states)s::text[])
  AND (%(after_id)s::uuid IS NULL OR (created_at, id) > (%(after_at)s::timestamptz, %(after_id)s::uuid))
ORDER BY created_at, id
LIMIT %(limit)s
"""


def states_page(unit: Any, states: Sequence[str], after: tuple[Any, str] | None, limit: int) -> list[tuple[Any, str]]:
    """(created_at, id) of the tenant's CRs in `states` after the cursor, oldest first."""
    if isinstance(unit, _InMemoryUnit):
        rows = sorted((str(row.get("created_at") or ""), cr) for (tenant, cr), row in unit.store.rows.items()
                      if tenant == unit.tenant and row["status"] in states)
        start = (str(after[0]), after[1]) if after is not None else None
        return [r for r in rows if start is None or r > start][:limit]
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(STATES_PAGE_SQL, {"tenant_id": unit.tenant, "states": list(states),
                                       "after_at": after[0] if after else None,
                                       "after_id": after[1] if after else None, "limit": limit})
    return [(r[1], str(r[0])) for r in unit.cur.fetchall()]


def all_in_states(repo: Any, tenant: str, states: Sequence[str], page: int) -> list[str]:
    """Every CR of the tenant in `states`, `page` per transaction: CRs a pass leaves as they are (read failed, no
    checkpoint due) must not hide later ones behind a fixed LIMIT."""
    found: list[str] = []
    after: tuple[Any, str] | None = None
    size = max(1, int(page))
    while True:
        with repo.unit(tenant) as unit:
            rows = states_page(unit, states, after, size)
        found.extend(cr for _, cr in rows)
        if len(rows) < size:
            return found
        after = rows[-1]


def _meta_key(row: Mapping[str, Any], key: str) -> dict[str, Any]:
    meta = row.get("meta_response") or {}
    value = meta.get(key) if isinstance(meta, Mapping) else None
    return dict(value) if isinstance(value, Mapping) else {}


def merge_meta_key(unit: Any, cr_id: str, key: str, changes: Mapping[str, Any],
                   nested: Sequence[str] = ("items", "checkpoints", "readback")) -> dict[str, Any]:
    """Read meta_response.<key> under the row lock, merge `changes` (one level deeper for `nested` maps) and write
    it back with merge_meta_response: every other key of meta_response is kept."""
    current = _meta_key(lock_cr_row(unit, cr_id) or {}, key)
    for name, value in changes.items():
        if name in nested and isinstance(value, Mapping):
            merged = dict(current.get(name) or {})
            for sub, patch in value.items():
                old = merged.get(sub)
                merged[sub] = {**old, **patch} if isinstance(old, Mapping) and isinstance(patch, Mapping) else patch
            current[name] = merged
        else:
            current[name] = value
    merge_meta_response(unit, cr_id, {key: current})
    return current


def verification_of(row: Mapping[str, Any]) -> dict[str, Any]:
    return _meta_key(row, "verification")


def _audit(action: str, tenant: str, cr_id: str, after: Mapping[str, Any], sink: AuditSink | None,
           before: Mapping[str, Any] | None = None, actor: str = VERIFY_ACTOR) -> None:
    record_audit(AuditEvent(action=action, actor=actor, object_ref=cr_id, tenant_id=tenant,
                            before=dict(before) if before else None, after=dict(after)), sink)


def _server_now(now: datetime | None) -> datetime:
    from ptt_meta.cr_approvals import server_now

    return server_now(now)


# --- plan and readback ----------------------------------------------------------------------------------------------


def item_plan(row: Mapping[str, Any], items: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Per item: field, value written (target; an Edit & Approve value comes from meta_response.execution) and the
    value Meta held before (expected), with the change_request_items status."""
    execution = _meta_key(row, "execution")
    entries = execution.get("items") or {}
    single = len(items) <= 1
    out = []
    for item in items:
        oid = str(item["object_id"])
        entry = dict(entries.get(oid) or {})
        name = str(entry.get("field") or write_field(row))
        target = entry["value"] if "value" in entry else item_target(row, item, name, single=single)
        expected = entry["expected"] if entry.get("expected") is not None else item_expected(row, item, name, single=single)[0]
        out.append({"object_id": oid, "field": name, "target": normalize_value(name, target),
                    "expected": None if expected is None else normalize_value(name, expected),
                    "status": str(item.get("status") or "pending")})
    return out


def read_back(reader: Reader, plan: Sequence[Mapping[str, Any]], states: Sequence[str]) -> dict[str, dict[str, Any]]:
    """Read every item in `states` (outside any transaction). A reader error is recorded, never raised."""
    out: dict[str, dict[str, Any]] = {}
    for p in plan:
        if p["status"] not in states:
            continue
        try:
            exists, value = reader.read(p["object_id"], p["field"])
        except Exception as exc:  # the reader is an injected port; its failure only delays the verification
            out[p["object_id"]] = {"read": "error", "error": type(exc).__name__}
            continue
        out[p["object_id"]] = {"read": "ok", "exists": bool(exists),
                               "value": normalize_value(p["field"], value) if exists else None}
    return out


def classify(p: Mapping[str, Any], read: Mapping[str, Any] | None) -> str:
    """match / drift / missing / not_applied (an unknown item still holding the old value) / unread."""
    if read is None or read.get("read") != "ok":
        return "unread"
    if not read.get("exists"):
        return "missing"
    if read.get("value") == p["target"]:
        return "match"
    if p["status"] == "unknown" and p.get("expected") is not None and read.get("value") == p["expected"]:
        return "not_applied"
    return "drift"


# --- monitoring window and checkpoints ------------------------------------------------------------------------------


def action_code(row: Mapping[str, Any], items: Sequence[Mapping[str, Any]] = ()) -> str:
    return str(build_policy_action(row, list(items))["code"])


def window_hours(code: str, params: Any = None) -> int:
    kind = WINDOW_KIND.get(code)
    return int(monitoring_windows(params)[kind]) if kind else DEFAULT_WINDOW_HOURS


def evaluation_hours(params: Any) -> int | None:
    value = params.get("write_lock.evaluation_hours") if params is not None else None
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def checkpoint_plan(row: Mapping[str, Any], code: str, params: Any) -> tuple[int, ...]:
    """Checkpoints inside the monitoring window of the action, plus write_lock.evaluation_hours (72) for an agent
    change so CB-11 can judge it (proposal). A rollback CR has no checkpoint."""
    if str(row.get("source") or "") == "rollback":
        return ()
    window = window_hours(code, params)
    hours = {h for h in checkpoints_hours(params) if h <= window}
    eval_h = evaluation_hours(params)
    if str(row.get("source") or "") in AGENT_SOURCES and eval_h:
        hours.add(eval_h)
    return tuple(sorted(hours))


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _change_pct(rule: Mapping[str, Any], before: Mapping[str, Any], after: Mapping[str, Any]) -> float | None:
    b, a = _number(before.get(rule["metric"])), _number(after.get(rule["metric"]))
    if b is None or a is None or b <= 0:
        return None
    pct = (a - b) * 100.0 / b
    return pct if rule["direction"] == "up" else -pct


def metric_verdict(code: str, metrics: Mapping[str, Any] | None,
                   params: Any = None) -> tuple[str, str, dict[str, Any]]:
    """Checkpoint verdict from the MĐ auto_rollback rule of the action (Appendix A). No rule, no data or a guard not
    met -> insufficient_data (never counts as stable for an auto rollback)."""
    rule = auto_rollback_rules(params).get(code)
    if rule is None:
        return VERDICT_INSUFFICIENT, "no_metric_rule", {}
    if not metrics or not isinstance(metrics.get("before"), Mapping) or not isinstance(metrics.get("after"), Mapping):
        return VERDICT_INSUFFICIENT, "metrics_missing", {"metric": rule["metric"]}
    before, after = metrics["before"], metrics["after"]
    if "min_spend_multiple_of_target_cpa" in rule:
        spend, target = _number(after.get("spend")), _number(after.get("target_cpa"))
        if spend is None or target is None or spend < target * float(rule["min_spend_multiple_of_target_cpa"]):
            return VERDICT_INSUFFICIENT, "min_spend_not_reached", {"metric": rule["metric"]}
    if "min_impressions" in rule:
        impressions = _number(after.get("impressions"))
        if impressions is None or impressions < float(rule["min_impressions"]):
            return VERDICT_INSUFFICIENT, "min_impressions_not_reached", {"metric": rule["metric"]}
    pct = _change_pct(rule, before, after)
    if pct is None:
        return VERDICT_INSUFFICIENT, "metric_missing", {"metric": rule["metric"]}
    detail = {"metric": rule["metric"], "worse_pct": round(pct, 4), "threshold_pct": rule["pct"], "basis": "MĐ"}
    if pct >= float(rule["pct"]):
        return VERDICT_WORSENED, "worse_than_threshold", detail
    return VERDICT_STABLE, "within_threshold", detail


def cb11_assessment(code: str, metrics: Mapping[str, Any] | None, params: Any, verdict: str) -> dict[str, Any]:
    """FR-7.37 judgement at write_lock.evaluation_hours. worsened True / False, or None with a reason (noisy,
    param_missing, insufficient_data): None never counts and never breaks the chain."""
    entry: dict[str, Any] = {"kind": code}
    if verdict in (VERDICT_NOISY, VERDICT_READBACK_MISMATCH):
        return {**entry, "worsened": None, "reason": "noisy"}
    threshold = params.get("write_lock.worsen_threshold_pct") if params is not None else None
    min_results = params.get("write_lock.min_results") if params is not None else None
    missing = [name for name, value in (("write_lock.worsen_threshold_pct", threshold),
                                        ("write_lock.min_results", min_results)) if value is None]
    if missing:
        return {**entry, "worsened": None, "reason": "param_missing", "missing": missing}
    rule = auto_rollback_rules(params).get(code)
    if rule is None:
        return {**entry, "worsened": None, "reason": "no_metric_rule"}
    if not metrics or not isinstance(metrics.get("before"), Mapping) or not isinstance(metrics.get("after"), Mapping):
        return {**entry, "worsened": None, "reason": "insufficient_data"}
    before, after = metrics["before"], metrics["after"]
    counts = [_number(before.get("results")), _number(after.get("results"))]
    if any(c is None or c < float(min_results) for c in counts):
        return {**entry, "worsened": None, "reason": "insufficient_data", "min_results": min_results}
    pct = _change_pct(rule, before, after)
    if pct is None:
        return {**entry, "worsened": None, "reason": "insufficient_data"}
    return {**entry, "worsened": pct >= float(threshold), "worse_pct": round(pct, 4), "threshold_pct": threshold,
            "reason": "evaluated"}


def human_approved(unit: Any, cr_id: str, row: Mapping[str, Any]) -> bool:
    """FR-7.12: a change a person made or approved (an approve signature that still counts) is only ever suggested
    for rollback, never rolled back automatically."""
    from ptt_meta.cr_approvals import _counted, _ops

    if str(row.get("source") or "") not in AGENT_SOURCES:
        return True
    return bool(_counted(row, _ops(unit).approvals(cr_id)))


def active_rollback(unit: Any, row: Mapping[str, Any]) -> str | None:
    """The rollback CR of this CR that has not ended yet (meta_response.rollback.cr_id), or the idempotency key of a
    rollback request still being created, if any."""
    from ptt_meta.change_requests import TERMINAL_STATES

    info = _meta_key(row, "rollback")
    child = info.get("cr_id")
    if not child:
        return str(info["key"]) if info.get("key") and info.get("result") is None else None
    child_row = lock_cr_row(unit, str(child))
    if child_row is None or child_row["status"] in TERMINAL_STATES:
        return None
    return str(child)


# --- verify after write ---------------------------------------------------------------------------------------------


def verify_after_write(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    reader: Reader | None = None,
    mock: Any = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    audit_sink: AuditSink | None = None,
) -> VerifyResult:
    """SUCCESS / PARTIAL -> read back -> MONITORING (or, for a rollback CR matching the snapshot, VERIFIED with the
    parent ROLLED_BACK). Unknown items are reconciled from the read value and never sent again."""
    require_verify(environ)
    source_reader = resolve_reader(reader, mock)
    tenant = _require_uuid("tenant_id", tenant_id)
    cr = _require_uuid("cr_id", cr_id)
    assert tenant is not None and cr is not None
    moment = _server_now(now)
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ChangeRequestError("not_found")
        status = row["status"]
        if status not in ("SUCCESS", "PARTIAL"):
            replayed = status in ("MONITORING", "VERIFIED", "ROLLED_BACK")
            return VerifyResult(cr, status, "replayed" if replayed else "not_verifiable",
                                verification_status=row.get("verification_status"), replayed=replayed)
        plan = item_plan(row, cr_items(unit, cr))
    reads = read_back(source_reader, plan, ("applied", "unknown"))
    classes = {p["object_id"]: classify(p, reads.get(p["object_id"])) for p in plan if p["object_id"] in reads}
    if any(c == "unread" for c in classes.values()):
        return VerifyResult(cr, status, "read_failed", dict(classes))
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None or row["status"] != status:
            return VerifyResult(cr, row["status"] if row else "not_found", "replayed", replayed=True)
        outcome_items: dict[str, str] = {}
        statuses: dict[str, str] = {}
        for p in plan:
            oid, cls = p["object_id"], classes.get(p["object_id"])
            state = p["status"]
            if state == "unknown" and cls == "match":
                _set_item_status(unit, cr, oid, "applied")
                state, cls = "applied", "applied"
            elif state == "unknown" and cls == "not_applied":
                _set_item_status(unit, cr, oid, "failed")
                state, cls = "failed", "failed"
            statuses[oid] = state
            if cls is not None:
                outcome_items[oid] = cls
        drift = any(c in ("drift", "missing") for c in outcome_items.values())
        readback = {oid: {**reads[oid], "result": outcome_items.get(oid), "target": next(
            p["target"] for p in plan if p["object_id"] == oid)} for oid in reads}
        if any(s == "applied" for s in statuses.values()) and row.get("executed_at") is None:
            _set_execution(unit, cr, executed_at=moment)
        parent = row.get("parent_cr_id")
        if str(row.get("source") or "") == "rollback" and parent:
            return _settle_rollback_readback(unit, row, cr, str(parent), status, plan, statuses, outcome_items,
                                             readback, drift, moment, audit_sink)
        params = server_params(unit, row, build_policy_action(row, cr_items(unit, cr)), environ)
        code = action_code(row, cr_items(unit, cr))
        hours = checkpoint_plan(row, code, params)
        transition_in_unit(unit, cr_id=cr, from_state=status, to_state="MONITORING",
                           idempotency_key=f"verify:{cr}:monitoring", actor_id=VERIFY_ACTOR,
                           reason="readback_drift" if drift else "readback_ok")
        vs = VS_DEGRADED if drift else VS_PENDING
        set_verification_status(unit, cr, vs)
        base = row.get("executed_at") or moment
        base = as_utc("executed_at", base)
        for h in hours:
            schedule_timer_in_unit(unit, cr_id=cr, kind=TIMER_VERIFY_CHECKPOINT, run_at=base + timedelta(hours=h),
                                   mark=str(h))
        merge_meta_key(unit, cr, "verification", {
            "readback": readback, "readback_at": moment.isoformat(), "from_status": status,
            "outcome": "drift" if drift else "match", "window_hours": window_hours(code, params), "action_code": code,
            "checkpoints_hours": list(hours), "base_at": base.isoformat(),
        })
        _audit("change_request.verified_after_write", tenant, cr,
               {"status": "MONITORING", "verification_status": vs, "items": outcome_items}, audit_sink,
               before={"status": status})
        return VerifyResult(cr, "MONITORING", "drift" if drift else "monitoring", outcome_items, vs, hours,
                            ("MONITORING",))


def _settle_rollback_readback(unit: Any, row: Mapping[str, Any], cr: str, parent: str, status: str,
                              plan: Sequence[Mapping[str, Any]], statuses: Mapping[str, str],
                              outcome_items: Mapping[str, str], readback: Mapping[str, Any], drift: bool,
                              moment: datetime, audit_sink: AuditSink | None) -> VerifyResult:
    """C6: every item applied and read back equal to the snapshot -> rollback CR MONITORING -> VERIFIED and the
    parent MONITORING -> ROLLED_BACK (verification_status rolled_back), in this transaction. Otherwise the rollback
    CR goes to MONITORING (degraded) and the parent stays MONITORING: not rolled back until verified."""
    tenant = unit.tenant
    matched = bool(plan) and all(statuses.get(p["object_id"]) == "applied" for p in plan) and all(
        c in ("match", "applied") for c in outcome_items.values())
    parent_row = lock_cr_row(unit, parent)
    transition_in_unit(unit, cr_id=cr, from_state=status, to_state="MONITORING",
                       idempotency_key=f"verify:{cr}:monitoring", actor_id=VERIFY_ACTOR,
                       reason="rollback_readback_ok" if matched else "rollback_readback_mismatch")
    merge_meta_key(unit, cr, "verification", {"readback": readback, "readback_at": moment.isoformat(),
                                              "from_status": status, "outcome": "match" if matched else "mismatch"})
    if not matched:
        set_verification_status(unit, cr, VS_DEGRADED)
        if parent_row is not None:
            merge_meta_key(unit, parent, "rollback", {"result": "unverified", "result_at": moment.isoformat(),
                                                      "rollback_cr_status": "MONITORING"})
        _audit("change_request.rollback_unverified", tenant, cr, {"parent_cr_id": parent, "items": dict(outcome_items)},
               audit_sink)
        return VerifyResult(cr, "MONITORING", "rollback_unverified", dict(outcome_items), VS_DEGRADED, (),
                            ("MONITORING",))
    states = ["MONITORING"]
    if parent_row is not None and parent_row["status"] == "MONITORING":
        from ptt_meta.executor import cancel_timers_in_unit

        transition_in_unit(unit, cr_id=parent, from_state="MONITORING", to_state="ROLLED_BACK",
                           idempotency_key=f"rollback:{parent}:rolled_back", actor_id=VERIFY_ACTOR,
                           reason=f"rolled_back_by:{cr}")
        set_verification_status(unit, parent, VS_ROLLED_BACK)
        cancel_timers_in_unit(unit, parent)
        merge_meta_key(unit, parent, "rollback", {"result": "rolled_back", "result_at": moment.isoformat(),
                                                  "rollback_cr_status": "VERIFIED"})
        parent_result = "ROLLED_BACK"
    else:
        parent_result = str(parent_row["status"]) if parent_row else "not_found"
        if parent_row is not None:
            merge_meta_key(unit, parent, "rollback", {"result": "rolled_back_parent_not_monitoring",
                                                      "result_at": moment.isoformat()})
    transition_in_unit(unit, cr_id=cr, from_state="MONITORING", to_state="VERIFIED",
                       idempotency_key=f"verify:{cr}:verified", actor_id=VERIFY_ACTOR, reason="rollback_matches_snapshot")
    set_verification_status(unit, cr, VS_VERIFIED)
    states.append("VERIFIED")
    _audit("change_request.rolled_back", tenant, parent, {"status": parent_result, "rollback_cr_id": cr,
                                                          "items": dict(outcome_items)}, audit_sink,
           before={"status": "MONITORING"})
    return VerifyResult(cr, "VERIFIED", "rolled_back", dict(outcome_items), VS_VERIFIED, (), tuple(states))


# --- checkpoint -----------------------------------------------------------------------------------------------------


def _metrics(provider: MetricsProvider | None, row: Mapping[str, Any], hours: int) -> Mapping[str, Any] | None:
    if provider is None:
        return None
    value = provider(dict(row), hours)
    return dict(value) if isinstance(value, Mapping) else None


def run_checkpoint(
    repo: Any,
    *,
    tenant_id: str,
    cr_id: str,
    checkpoint_hours: int,
    reader: Reader | None = None,
    mock: Any = None,
    metrics: MetricsProvider | None = None,
    breaker_store: Any = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    audit_sink: AuditSink | None = None,
) -> CheckpointResult:
    """One checkpoint of a MONITORING CR (or the CB-11 evaluation of an agent CR already VERIFIED). Metrics come from
    a server-side provider (injected), never from an outside caller. A replay returns the stored row."""
    require_verify(environ)
    source_reader = resolve_reader(reader, mock)
    tenant = _require_uuid("tenant_id", tenant_id)
    cr = _require_uuid("cr_id", cr_id)
    assert tenant is not None and cr is not None
    hours = int(checkpoint_hours)
    moment = _server_now(now)
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ChangeRequestError("not_found")
        existing = find_verification(unit, cr, hours)
        if existing is not None:
            return CheckpointResult(cr, hours, existing.get("verdict"), None, row["status"],
                                    row.get("verification_status"), replayed=True)
        params = server_params(unit, row, build_policy_action(row, cr_items(unit, cr)), environ)
        eval_h = evaluation_hours(params)
        agent = str(row.get("source") or "") in AGENT_SOURCES
        if row["status"] != "MONITORING" and not (agent and hours == eval_h and row["status"] in ("VERIFIED",)):
            return CheckpointResult(cr, hours, None, "not_monitoring", row["status"], row.get("verification_status"))
        plan = item_plan(row, cr_items(unit, cr))
    reads = read_back(source_reader, plan, ("applied",))
    classes = {p["object_id"]: classify(p, reads.get(p["object_id"])) for p in plan if p["object_id"] in reads}
    if any(c == "unread" for c in classes.values()):
        return CheckpointResult(cr, hours, None, "read_failed", row["status"], row.get("verification_status"))
    data = _metrics(metrics, row, hours)
    with repo.unit(tenant) as unit:
        row = lock_cr_row(unit, cr)
        if row is None:
            raise ChangeRequestError("not_found")
        items = cr_items(unit, cr)
        code = action_code(row, items)
        params = server_params(unit, row, build_policy_action(row, items), environ)
        if any(c == "missing" for c in classes.values()):
            verdict, reason, detail = VERDICT_READBACK_MISMATCH, "object_missing", {}
        elif any(c == "drift" for c in classes.values()):
            verdict, reason, detail = VERDICT_NOISY, "drift_manual_edit", {}
        else:
            verdict, reason, detail = metric_verdict(code, data, params)
        before = dict(data["before"]) if data and isinstance(data.get("before"), Mapping) else None
        after = dict(data["after"]) if data and isinstance(data.get("after"), Mapping) else None
        stored, inserted = insert_verification(unit, cr_id=cr, checkpoint_hours=hours, metrics_before=before,
                                               metrics_after=after, verdict=verdict)
        if not inserted:
            return CheckpointResult(cr, hours, stored.get("verdict"), None, row["status"],
                                    row.get("verification_status"), replayed=True)
        drift = verdict in (VERDICT_NOISY, VERDICT_READBACK_MISMATCH)
        vs = row.get("verification_status")
        if drift and row["status"] == "MONITORING":
            vs = VS_DEGRADED
            set_verification_status(unit, cr, vs)
        entry = {"verdict": verdict, "reason": reason, "at": moment.isoformat(), "readback": classes, **detail}
        changes: dict[str, Any] = {"checkpoints": {str(hours): entry}}
        cb11 = None
        if str(row.get("source") or "") in AGENT_SOURCES and hours == evaluation_hours(params):
            executed = row.get("executed_at")
            cb11 = {**cb11_assessment(code, data, params, verdict), "checkpoint_hours": hours,
                    "executed_at": as_utc("executed_at", executed).isoformat() if executed else None,
                    "ad_account_id": row.get("external_account_id"), "at": moment.isoformat()}
            changes["cb11"] = cb11
        states: list[str] = []
        candidate = suggested = False
        if row["status"] == "MONITORING":
            window = window_hours(code, params)
            in_window = [h for h in checkpoints_hours(params) if h <= window]
            last = max(in_window) if in_window else window
            if verdict == VERDICT_WORSENED and hours <= window:
                if human_approved(unit, cr, row):
                    suggested = True
                    changes["rollback_suggested"] = {"checkpoint_hours": hours, "reason": reason,
                                                     "at": moment.isoformat(), "why": "human_approved_change"}
                else:
                    candidate = True
            elif hours >= last and active_rollback(unit, row) is None and not verification_of(row).get("rollback_suggested"):
                window_rows = [r for r in verifications_of(unit, cr) if int(r["checkpoint_hours"]) <= window]
                all_stable = bool(window_rows) and all(r.get("verdict") == VERDICT_STABLE for r in window_rows)
                if not all_stable and real_write_mode(environ):
                    # S2-3: a real write is never called verified without its data; it stays MONITORING for a person.
                    vs = VS_DEGRADED if vs == VS_DEGRADED else VS_PENDING
                    set_verification_status(unit, cr, vs)
                    changes["verified_note"] = {"verification_status_kept": vs, "status_kept": "MONITORING",
                                                "why": "real_write_insufficient_data_or_drift"}
                else:
                    transition_in_unit(unit, cr_id=cr, from_state="MONITORING", to_state="VERIFIED",
                                       idempotency_key=f"verify:{cr}:verified", actor_id=VERIFY_ACTOR,
                                       reason="window_stable" if all_stable else "window_ended_without_full_data")
                    if all_stable and vs != VS_DEGRADED:
                        vs = VS_VERIFIED
                        set_verification_status(unit, cr, vs)
                    else:
                        changes["verified_note"] = {"verification_status_kept": vs,
                                                    "why": "insufficient_data_or_drift_in_window"}
                    states.append("VERIFIED")
        merge_meta_key(unit, cr, "verification", changes)
        _audit("change_request.checkpoint", tenant, cr,
               {"checkpoint_hours": hours, "verdict": verdict, "reason": reason, "states": states,
                "verification_status": vs, "rollback_candidate": candidate, "rollback_suggested": suggested}, audit_sink)
        status = states[-1] if states else row["status"]
    if cb11 is not None and cb11.get("worsened") is True:
        cb11 = {**cb11, "breaker": _cb11_feedback(repo, tenant, cr, row, cb11, breaker_store=breaker_store,
                                                  environ=environ, moment=moment, audit_sink=audit_sink)}
    return CheckpointResult(cr, hours, verdict, reason, status, vs, False, candidate, suggested, cb11, tuple(states))


def cb11_chain(entries: Sequence[Mapping[str, Any]], kind: str) -> int:
    """Consecutive worsened changes, newest first, same action kind. worsened None (noisy, param_missing,
    insufficient_data) is skipped without breaking the chain; worsened False ends it (proposal)."""
    count = 0
    for entry in entries:
        if entry.get("kind") != kind:
            continue
        worsened = entry.get("worsened")
        if worsened is True:
            count += 1
        elif worsened is False:
            break
    return count


def _chain_entries(unit: Any, account: str) -> list[dict[str, Any]]:
    if isinstance(unit, _InMemoryUnit):
        rows = []
        for (tenant, cr), row in unit.store.rows.items():
            if tenant != unit.tenant or row.get("external_account_id") != account:
                continue
            if str(row.get("source") or "") not in AGENT_SOURCES:
                continue
            cb11 = verification_of(row).get("cb11")
            if isinstance(cb11, Mapping):
                rows.append((row.get("executed_at"), cr, dict(cb11)))
        rows.sort(key=lambda r: (as_utc("executed_at", r[0]).isoformat() if r[0] else "", r[1]), reverse=True)
        return [r[2] for r in rows]
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(CB11_CHAIN_SQL, {"tenant_id": unit.tenant, "account": account})
    return [dict(r["cb11"]) for r in _dict_rows(unit.cur) if isinstance(r.get("cb11"), Mapping)]


def _cb11_feedback(repo: Any, tenant: str, cr: str, row: Mapping[str, Any], cb11: Mapping[str, Any], *,
                   breaker_store: Any, environ: Mapping[str, str] | None, moment: datetime,
                   audit_sink: AuditSink | None) -> dict[str, Any]:
    from ptt_meta.circuit_breakers import breakers_enabled, evaluate_breaker, open_breaker

    account = str(row.get("external_account_id") or "")
    with repo.unit(tenant) as unit:
        entries = _chain_entries(unit, account) if account else []
        params = server_params(unit, row, build_policy_action(row, cr_items(unit, cr)), environ)
    count = cb11_chain(entries, str(cb11.get("kind")))
    needed = params.get("write_lock.consecutive_worsening_changes")
    verdict = evaluate_breaker("CB-11", {"consecutive_worsening": count},
                               params={"write_lock.consecutive_worsening_changes": needed})
    feedback: dict[str, Any] = {"consecutive_worsening": count, "needed": needed, "should_open": verdict.open}
    if verdict.open:
        if not account:
            feedback["opened"], feedback["why"] = False, "ad_account_missing"
        elif breaker_store is not None and breakers_enabled(environ):
            _, changed = open_breaker(breaker_store, tenant_id=tenant, code="CB-11",
                                      reason=f"{count} thay đổi liên tiếp của agent bị đánh giá làm xấu đi (FR-7.36)",
                                      actor=VERIFY_ACTOR, scope="ad_account", scope_id=account,
                                      signals={"consecutive_worsening": count, "cr_id": cr}, now=moment,
                                      environ=environ, audit_sink=audit_sink)
            feedback["opened"], feedback["changed"] = True, changed
        else:
            feedback["opened"], feedback["why"] = False, "breakers_disabled_would_open"
    with repo.unit(tenant) as unit:
        merge_meta_key(unit, cr, "verification", {"cb11": {**dict(cb11), "breaker": feedback}})
    _audit("change_request.cb11_feedback", tenant, cr, feedback, audit_sink)
    return feedback


# --- pass -----------------------------------------------------------------------------------------------------------


def _due_checkpoints(row: Mapping[str, Any], moment: datetime) -> list[int]:
    info = verification_of(row)
    base = info.get("base_at")
    if not base:
        return []
    start = as_utc("base_at", datetime.fromisoformat(str(base)))
    done = {int(h) for h in (info.get("checkpoints") or {})}
    return [int(h) for h in info.get("checkpoints_hours") or [] if int(h) not in done
            and start + timedelta(hours=int(h)) <= moment]


def run_verify_pass(
    repo: Any,
    *,
    tenant_id: str,
    reader: Reader | None = None,
    mock: Any = None,
    metrics: MetricsProvider | None = None,
    breaker_store: Any = None,
    auto_rollback: bool = True,
    fresh_facts: Any = None,
    stores: Mapping[str, Any] | None = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    limit: int = 100,
    audit_sink: AuditSink | None = None,
) -> VerifyPass:
    """One verify / monitoring pass for one tenant, callable from tests (no background loop, not wired into
    ptt-worker): read back SUCCESS / PARTIAL CRs, claim the due verify_checkpoint timers, run every due checkpoint of
    MONITORING CRs (timers are hints: the stored base time and rows are the source of truth), and hand worsened
    agent changes to cr_rollback.auto_rollback. SUCCESS / PARTIAL and MONITORING CRs are read `limit` per page on a
    (created_at, id) cursor, so every one of them is looked at; due timers stay capped at `limit` per pass (they are
    hints only)."""
    require_verify(environ)
    source_reader = resolve_reader(reader, mock)
    tenant = _require_uuid("tenant_id", tenant_id)
    assert tenant is not None
    moment = _server_now(now)
    out = VerifyPass()
    written = all_in_states(repo, tenant, ("SUCCESS", "PARTIAL"), limit)
    for cr in written:
        try:
            out.verified.append(verify_after_write(repo, tenant_id=tenant, cr_id=cr, reader=source_reader,
                                                   environ=environ, now=moment, audit_sink=audit_sink))
        except ChangeRequestError as exc:
            out.errors.append((cr, exc.code))
    with repo.unit(tenant) as unit:
        out.timers = due_timers_in_unit(unit, moment, limit, kinds=(TIMER_VERIFY_CHECKPOINT,))
    due: set[tuple[str, int]] = set()
    for timer in out.timers:
        match = _TIMER_MARK.match(timer.idempotency_key or "")
        if match and timer.workflow_id.startswith("cr:"):
            due.add((timer.workflow_id[3:], int(match.group(1))))
    after: tuple[Any, str] | None = None
    size = max(1, int(limit))
    while True:
        with repo.unit(tenant) as unit:
            page = states_page(unit, ("MONITORING",), after, size)
            for _, cr in page:
                row = lock_cr_row(unit, cr)
                if row is not None:
                    due.update((cr, h) for h in _due_checkpoints(row, moment))
        if len(page) < size:
            break
        after = page[-1]
    for cr, hours in sorted(due, key=lambda d: (d[1], d[0])):
        try:
            result = run_checkpoint(repo, tenant_id=tenant, cr_id=cr, checkpoint_hours=hours, reader=source_reader,
                                    metrics=metrics, breaker_store=breaker_store, environ=environ, now=moment,
                                    audit_sink=audit_sink)
        except ChangeRequestError as exc:
            out.errors.append((cr, exc.code))
            continue
        out.checkpoints.append(result)
        if result.rollback_candidate and auto_rollback:
            from ptt_meta.cr_rollback import auto_rollback as start_auto_rollback

            try:
                out.rollbacks.append(start_auto_rollback(repo, tenant_id=tenant, cr_id=cr, reader=source_reader,
                                                         checkpoint=result, fresh_facts=fresh_facts, stores=stores,
                                                         environ=environ, now=moment, audit_sink=audit_sink))
            except ChangeRequestError as exc:
                out.errors.append((cr, exc.code))
    from ptt_meta.cr_rollback import expire_rollback_proposals

    out.expired = expire_rollback_proposals(repo, tenant_id=tenant, environ=environ, now=moment, limit=limit,
                                            audit_sink=audit_sink)
    return out
