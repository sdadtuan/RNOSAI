"""GĐ3 D12 B2: A/B tests behind PTT_META_AGENT_EXPERIMENTS_ENABLED (default OFF). FR-6.13–6.17, FR-6.20, AC-27.

Method (b) of FR-6.13: two ad sets of one campaign that differ in exactly one variable, even budget split. The ad sets
are created beforehand through the D11 draft path (always PAUSED); this module never creates or activates anything,
never calls Meta, and turning the arms on is a separate R3 ChangeRequest that D12 does not open.

- Sample size per arm (FR-6.15): n = (z(1-α/2) + z(1-β))² · [p0(1-p0) + p1(1-p1)] / (p1-p0)², p1 = p0(1+MDE), with
  statistics.NormalDist. α / power / MDE are incrementality.* parameters; null -> experiment_params_unset (no default
  is invented) and the test cannot start. n above the expected traffic in max_test_days -> experiment_underpowered.
- Result (FR-6.17): pooled two-proportion z-test, two-sided p-value via math.erfc, confidence interval of the
  difference (unpooled standard error). CPA is descriptive only. No conclusion before the minimum duration AND the
  minimum sample in every arm (anti-peeking). Invalid counts are refused. A result is a proposal, never an action.
- Lock (FR-6.14, AC-27): while a test is RUNNING, a CR on its campaign / ad sets (children included through the
  campaign) is refused at create, approve and pre_execute (rule EXPERIMENT_LOCK, E_EXPERIMENT_ACTIVE). Protective
  PB-01 / PB-07 actions and rollbacks still pass and mark the test contaminated. An unreadable ledger with the flag on
  counts as a running test (fail closed). Facts come from the server ledger only (ctx key experiment_lock, which a
  facts provider cannot set). With the flag off no check is added and nothing is read or written.

Storage: gd3_ledger (meta_policies, active = FALSE, document key meta_gd3_experiment). No model, no network.
"""
from __future__ import annotations

import math
import uuid
from datetime import datetime, timedelta, timezone
from statistics import NormalDist
from typing import Any, Callable, Mapping, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.gd3_ledger import EXPERIMENT_KEY, LedgerError, append, records

FLAG = "PTT_META_AGENT_EXPERIMENTS_ENABLED"
CTX_KEY = "experiment_lock"
RULE_ID = "EXPERIMENT_LOCK"
E_ACTIVE = "E_EXPERIMENT_ACTIVE"
E_DISABLED = "experiments_disabled"
E_PARAMS_UNSET = "experiment_params_unset"
E_UNDERPOWERED = "experiment_underpowered"
E_INVALID = "experiment_invalid"
E_DATA_INVALID = "experiment_data_invalid"
E_STATUS = "experiment_status_conflict"
E_BUSY = "experiment_objects_conflict"
E_POLICY_LIVE = "policy_live_required"

DRAFT, RUNNING, ENDED, CANCELLED = "DRAFT", "RUNNING", "ENDED", "CANCELLED"
VARIABLES = ("creative", "audience", "placement", "copy", "offer_presentation", "optimization")
# primary metric -> (successes, trials) columns of the per-arm totals.
METRICS: Mapping[str, tuple[str, str]] = {
    "ctr": ("clicks", "impressions"),
    "conversion_rate": ("conversions", "clicks"),
    "crm_lead_rate": ("leads_crm", "clicks"),
}
PROTECTIVE_PLAYBOOKS = frozenset({"PB-01", "PB-07"})
PARAM_KEYS = ("incrementality.alpha", "incrementality.power", "incrementality.mde_relative")
SPEC_FIELDS = frozenset({"client_id", "ad_account_id", "campaign_id", "hypothesis", "variable", "primary_metric",
                         "arms", "baseline_rate", "expected_daily_traffic_per_arm", "duration_days"})


class ExperimentError(Exception):
    def __init__(self, code: str, **extra: Any) -> None:
        super().__init__(code)
        self.code = code
        self.extra = extra


def experiments_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(FLAG, environ)


def _require(environ: Mapping[str, str] | None) -> None:
    if not experiments_enabled(environ):
        raise ExperimentError(E_DISABLED)


def _audit(action: str, tenant: str, actor: str, ref: str, after: Mapping[str, Any], sink: AuditSink | None) -> None:
    record_audit(AuditEvent(action=action, actor=actor, object_ref=ref, tenant_id=tenant, after=dict(after)), sink)


# --- statistics -----------------------------------------------------------------------------------------------------


def _probability(name: str, value: Any, *, open_low: bool = True) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ExperimentError(E_INVALID, fields=[name])
    if not (0 < value < 1) if open_low else not (0 <= value < 1):
        raise ExperimentError(E_INVALID, fields=[name])
    return float(value)


def sample_size_per_arm(p0: float, mde_relative: float, alpha: float, power: float) -> int:
    """FR-6.15 for a two-sided test; rounded up."""
    p0 = _probability("baseline_rate", p0)
    alpha = _probability("incrementality.alpha", alpha)
    power = _probability("incrementality.power", power)
    if isinstance(mde_relative, bool) or not isinstance(mde_relative, (int, float)) or not mde_relative > 0:
        raise ExperimentError(E_INVALID, fields=["incrementality.mde_relative"])
    p1 = p0 * (1 + float(mde_relative))
    if not p1 < 1:
        raise ExperimentError(E_INVALID, fields=["incrementality.mde_relative"])
    z = NormalDist()
    total = (z.inv_cdf(1 - alpha / 2) + z.inv_cdf(power)) ** 2
    n = total * (p0 * (1 - p0) + p1 * (1 - p1)) / (p1 - p0) ** 2
    return int(math.ceil(n - 1e-9))


def _count(name: str, value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ExperimentError(E_DATA_INVALID, fields=[name])
    return value


def two_proportion_test(x_a: int, n_a: int, x_b: int, n_b: int, alpha: float) -> dict[str, Any]:
    """Pooled z-test of B against A; p-value two-sided; CI of p_b - p_a with the unpooled standard error."""
    x_a, n_a, x_b, n_b = (_count(k, v) for k, v in (("x_a", x_a), ("n_a", n_a), ("x_b", x_b), ("n_b", n_b)))
    if n_a == 0 or n_b == 0:
        raise ExperimentError(E_DATA_INVALID, fields=["zero_denominator"])
    if x_a > n_a or x_b > n_b:
        raise ExperimentError(E_DATA_INVALID, fields=["successes_above_trials"])
    alpha = _probability("incrementality.alpha", alpha)
    p_a, p_b = x_a / n_a, x_b / n_b
    pooled = (x_a + x_b) / (n_a + n_b)
    se = math.sqrt(pooled * (1 - pooled) * (1 / n_a + 1 / n_b))
    z = 0.0 if se == 0 else (p_b - p_a) / se
    p_value = math.erfc(abs(z) / math.sqrt(2))
    se_diff = math.sqrt(p_a * (1 - p_a) / n_a + p_b * (1 - p_b) / n_b)
    margin = NormalDist().inv_cdf(1 - alpha / 2) * se_diff
    diff = p_b - p_a
    return {"rate_a": p_a, "rate_b": p_b, "difference": diff, "z": z, "p_value": p_value,
            "ci": [diff - margin, diff + margin], "alpha": alpha, "significant": p_value < alpha}


# --- design / state -------------------------------------------------------------------------------------------------


def _param(params: Any, key: str) -> Any:
    if params is None:
        return None
    getter = getattr(params, "get", None)
    return getter(key) if callable(getter) else None


def _iso(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value:
        parsed = datetime.fromisoformat(value)
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


def validate_spec(spec: Mapping[str, Any]) -> list[str]:
    errors: list[str] = []
    for key in ("hypothesis", "campaign_id", "ad_account_id", "client_id"):
        if not isinstance(spec.get(key), str) or not spec[key].strip() or len(spec[key]) > 500:
            errors.append(key)
    if spec.get("variable") not in VARIABLES:
        errors.append("variable")
    if spec.get("primary_metric") not in METRICS:
        errors.append("primary_metric")
    arms = spec.get("arms")
    if not isinstance(arms, list) or len(arms) != 2:
        errors.append("arms")
    else:
        names, adsets = set(), set()
        for index, arm in enumerate(arms):
            if not isinstance(arm, Mapping) or set(arm) - {"name", "adset_id"}:
                errors.append(f"arms[{index}]")
                continue
            name, adset = arm.get("name"), arm.get("adset_id")
            if not isinstance(name, str) or not name.strip() or not isinstance(adset, str) or not adset.strip():
                errors.append(f"arms[{index}]")
            names.add(name)
            adsets.add(adset)
        if len(names) != 2 or len(adsets) != 2:
            errors.append("arms_distinct")
    rate = spec.get("baseline_rate")
    if isinstance(rate, bool) or not isinstance(rate, (int, float)) or not 0 < rate < 1:
        errors.append("baseline_rate")
    traffic = spec.get("expected_daily_traffic_per_arm")
    if isinstance(traffic, bool) or not isinstance(traffic, int) or traffic <= 0:
        errors.append("expected_daily_traffic_per_arm")
    duration = spec.get("duration_days")
    if duration is not None and (isinstance(duration, bool) or not isinstance(duration, int)):
        errors.append("duration_days")
    return errors


def fold(recs: Sequence[Mapping[str, Any]]) -> dict[str, dict[str, Any]]:
    """Experiment state by id from its records (designed -> started -> ended / cancelled, contaminated marks)."""
    out: dict[str, dict[str, Any]] = {}
    for r in recs:
        exp = str(r.get("object_id"))
        data = dict(r.get("data") or {})
        kind = r.get("kind")
        if kind == "designed":
            out[exp] = {**data, "id": exp, "client_id": r.get("client_id"), "status": DRAFT, "contaminated": False,
                        "contaminations": [], "created_by": r.get("actor_id"), "created_at": r.get("at")}
            continue
        state = out.get(exp)
        if state is None:
            raise LedgerError("ledger_unreadable")
        if kind == "started":
            state.update(status=RUNNING, started_at=r.get("at"), started_by=r.get("actor_id"))
        elif kind == "ended":
            state.update(status=ENDED, ended_at=r.get("at"), ended_by=r.get("actor_id"), result=data.get("result"),
                         stop_reason=data.get("reason"))
        elif kind == "cancelled":
            state.update(status=CANCELLED, ended_at=r.get("at"), ended_by=r.get("actor_id"), stop_reason=data.get("reason"))
        elif kind == "contaminated":
            state["contaminated"] = True
            state["contaminations"].append({**data, "at": r.get("at")})
        else:
            raise LedgerError("ledger_unreadable")
    return out


def list_experiments(unit: Any, *, client_ids: Sequence[str] | None = None) -> list[dict[str, Any]]:
    states = fold(records(unit, EXPERIMENT_KEY)).values()
    allowed = None if client_ids is None else {c.lower() for c in client_ids}
    return [s for s in states if allowed is None or str(s.get("client_id") or "").lower() in allowed]


def get_experiment(unit: Any, experiment_id: str) -> dict[str, Any] | None:
    return fold(records(unit, EXPERIMENT_KEY, object_id=experiment_id)).get(experiment_id)


def _objects(spec: Mapping[str, Any]) -> list[str]:
    return sorted({str(spec["campaign_id"])} | {str(arm["adset_id"]) for arm in spec["arms"]})


def _busy(unit: Any, objects: Sequence[str], *, exclude: str | None = None) -> list[str]:
    wanted = set(objects)
    return sorted(s["id"] for s in fold(records(unit, EXPERIMENT_KEY)).values()
                  if s["status"] == RUNNING and s["id"] != exclude and wanted & set(s.get("objects") or []))


def design_experiment(unit: Any, *, spec: Mapping[str, Any], actor: str, params: Any, now: datetime,
                      environ: Mapping[str, str] | None = None, request_id: str | None = None,
                      audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """Record a DRAFT test with its pre-computed sample size. Writes the ledger only."""
    _require(environ)
    unknown = sorted(set(spec) - SPEC_FIELDS)
    errors = validate_spec(spec) + [f"unknown:{k}" for k in unknown]
    if errors:
        raise ExperimentError(E_INVALID, fields=errors)
    min_days = int(_param(params, "incrementality.min_test_days") or 14)
    max_days = int(_param(params, "incrementality.max_test_days") or 28)
    duration = int(spec.get("duration_days") or min_days)
    if not min_days <= duration <= max_days:
        raise ExperimentError(E_INVALID, fields=["duration_days"], min_days=min_days, max_days=max_days)
    alpha, power, mde = (_param(params, k) for k in PARAM_KEYS)
    unset = [k for k, v in zip(PARAM_KEYS, (alpha, power, mde)) if v is None]
    sample = None if unset else sample_size_per_arm(float(spec["baseline_rate"]), mde, alpha, power)
    capacity = int(spec["expected_daily_traffic_per_arm"]) * max_days
    exp_id = str(uuid.uuid4())
    data = {
        "hypothesis": spec["hypothesis"].strip(), "variable": spec["variable"], "primary_metric": spec["primary_metric"],
        "method": "duplicated_adsets_even_split", "ad_account_id": spec["ad_account_id"], "campaign_id": spec["campaign_id"],
        "arms": [{"name": a["name"].strip(), "adset_id": a["adset_id"].strip(), "budget_share": "1/2"} for a in spec["arms"]],
        "objects": _objects(spec), "baseline_rate": float(spec["baseline_rate"]),
        "expected_daily_traffic_per_arm": int(spec["expected_daily_traffic_per_arm"]), "duration_days": duration,
        "alpha": alpha, "power": power, "mde_relative": mde, "params_unset": unset, "min_sample_per_arm": sample,
        "traffic_capacity_per_arm": capacity, "feasible": None if sample is None else sample <= capacity,
        "stop_criteria": {"min_days": min_days, "max_days": max_days, "min_sample_per_arm": sample,
                          "rule": "kết luận chỉ khi đủ min_days VÀ mọi nhánh đủ min_sample_per_arm"},
    }
    append(unit, EXPERIMENT_KEY, object_id=exp_id, kind="designed", actor_id=actor, at=now,
           client_id=str(spec["client_id"]).lower(), scope="account", scope_id=str(spec["ad_account_id"]), data=data)
    _audit("experiment.designed", unit.tenant, actor, exp_id,
           {"request_id": request_id, "params_unset": unset, "min_sample_per_arm": sample,
            "feasible": data["feasible"]}, audit_sink)
    return get_experiment(unit, exp_id) or {}


def start_experiment(unit: Any, experiment_id: str, *, actor: str, now: datetime,
                     environ: Mapping[str, str] | None = None, request_id: str | None = None,
                     audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """DRAFT -> RUNNING (the lock starts). Needs the D5 live pipeline, which is where the lock is enforced."""
    from ptt_meta.policy_params import policy_live_enabled

    _require(environ)
    state = get_experiment(unit, experiment_id)
    if state is None:
        raise ExperimentError("not_found")
    if state["status"] != DRAFT:
        raise ExperimentError(E_STATUS, status=state["status"])
    if state.get("params_unset"):
        raise ExperimentError(E_PARAMS_UNSET, params=list(state["params_unset"]))
    if not state.get("feasible"):
        raise ExperimentError(E_UNDERPOWERED, min_sample_per_arm=state.get("min_sample_per_arm"),
                              traffic_capacity_per_arm=state.get("traffic_capacity_per_arm"))
    if not policy_live_enabled(environ):
        raise ExperimentError(E_POLICY_LIVE)
    busy = _busy(unit, state.get("objects") or [], exclude=experiment_id)
    if busy:
        raise ExperimentError(E_BUSY, experiments=busy)
    append(unit, EXPERIMENT_KEY, object_id=experiment_id, kind="started", actor_id=actor, at=now,
           client_id=state.get("client_id"), scope="account", scope_id=str(state["ad_account_id"]),
           data={"ends_after": (now + timedelta(days=int(state["duration_days"]))).isoformat()})
    _audit("experiment.started", unit.tenant, actor, experiment_id, {"request_id": request_id,
                                                                     "objects": state.get("objects")}, audit_sink)
    return get_experiment(unit, experiment_id) or {}


def stop_experiment(unit: Any, experiment_id: str, *, actor: str, reason: str, now: datetime,
                    metrics: Mapping[str, Mapping[str, Any]] | None = None, environ: Mapping[str, str] | None = None,
                    request_id: str | None = None, audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """RUNNING -> ENDED (the lock ends; the result is computed when allowed) or DRAFT -> CANCELLED."""
    _require(environ)
    if not isinstance(reason, str) or not reason.strip():
        raise ExperimentError("reason_required")
    state = get_experiment(unit, experiment_id)
    if state is None:
        raise ExperimentError("not_found")
    if state["status"] not in (DRAFT, RUNNING):
        raise ExperimentError(E_STATUS, status=state["status"])
    if state["status"] == DRAFT:
        kind, data = "cancelled", {"reason": reason.strip()}
    else:
        try:
            result = evaluate(state, metrics, now=now)
        except ExperimentError as exc:
            result = {"concluded": False, "reasons": [exc.code]}
        kind, data = "ended", {"reason": reason.strip(), "result": result}
    append(unit, EXPERIMENT_KEY, object_id=experiment_id, kind=kind, actor_id=actor, at=now,
           client_id=state.get("client_id"), scope="account", scope_id=str(state["ad_account_id"]), data=data)
    _audit(f"experiment.{kind}", unit.tenant, actor, experiment_id, {"request_id": request_id}, audit_sink)
    return get_experiment(unit, experiment_id) or {}


def evaluate(state: Mapping[str, Any], metrics: Mapping[str, Mapping[str, Any]] | None, *, now: datetime) -> dict[str, Any]:
    """Result of a started test from per-arm totals {adset_id: {impressions, clicks, conversions, leads_crm, spend}}.
    Concludes only after min_days and with min_sample_per_arm trials in every arm; a conclusion is a proposal."""
    started = _iso(state.get("started_at"))
    if started is None:
        raise ExperimentError(E_STATUS, status=state.get("status"))
    if metrics is None:
        return {"concluded": False, "reasons": ["experiment_data_unavailable"]}
    success_key, trial_key = METRICS[str(state["primary_metric"])]
    arms = list(state["arms"])
    totals = []
    for arm in arms:
        row = metrics.get(arm["adset_id"])
        if not isinstance(row, Mapping):
            raise ExperimentError(E_DATA_INVALID, fields=[f"missing:{arm['name']}"])
        x, n = _count(success_key, row.get(success_key)), _count(trial_key, row.get(trial_key))
        if x > n:
            raise ExperimentError(E_DATA_INVALID, fields=["successes_above_trials"])
        spend = row.get("spend")
        totals.append({"arm": arm["name"], "adset_id": arm["adset_id"], "successes": x, "trials": n,
                       "cpa": (float(spend) / x) if isinstance(spend, (int, float)) and x > 0 else None})
    stop = dict(state.get("stop_criteria") or {})
    days = (now - started).total_seconds() / 86400
    reasons: list[str] = []
    if days < float(stop.get("min_days") or 0):
        reasons.append("min_duration_not_reached")
    need = stop.get("min_sample_per_arm")
    if need is None:
        reasons.append(E_PARAMS_UNSET)
    elif any(t["trials"] < int(need) for t in totals):
        reasons.append("min_sample_not_reached")
    out: dict[str, Any] = {"arms": totals, "metric": state["primary_metric"], "days_elapsed": round(days, 4),
                           "cpa_note": "CPA chỉ để mô tả, không dùng để kết luận."}
    if reasons:
        return {**out, "concluded": False, "reasons": reasons}
    test = two_proportion_test(totals[0]["successes"], totals[0]["trials"], totals[1]["successes"],
                               totals[1]["trials"], float(state["alpha"]))
    winner = None
    if test["significant"]:
        winner = totals[1]["arm"] if test["difference"] > 0 else totals[0]["arm"]
    return {**out, "concluded": True, "test": test, "contaminated": bool(state.get("contaminated")),
            "proposal": {"winner": winner, "note": "Đề xuất do code tính; người quyết định có áp dụng hay không."}}


# --- AC-27 lock -----------------------------------------------------------------------------------------------------


# Parents of an ad / ad set: first the S2-4 parent columns of meta_entities (latest row with a parent per id, so a new
# ad with no insight yet still resolves), then the insight rows of the same tenant for the ids still without parents.
# In daily_performance an id is looked up both as an ad and as an ad set: the CR items carry no level, and a wider
# lock is the safe side.
ENTITY_PARENTS_SQL = """
SELECT DISTINCT ON (external_id) external_id, entity_type, parent_adset_id, parent_campaign_id
FROM meta_entities
WHERE tenant_id = %(tenant_id)s AND external_id = ANY(%(ids)s) AND entity_type IN ('ad', 'adset')
  AND (parent_adset_id IS NOT NULL OR parent_campaign_id IS NOT NULL)
ORDER BY external_id, created_at DESC
"""
ANCESTRY_SQL = """
SELECT DISTINCT external_ad_id, external_adset_id, external_campaign_id
FROM daily_performance
WHERE tenant_id = %(tenant_id)s
  AND (%(client_id)s::text IS NULL OR client_id::text = %(client_id)s::text)
  AND ((insight_level = 'ad' AND external_ad_id = ANY(%(ids)s))
       OR (insight_level IN ('adset', 'ad') AND external_adset_id = ANY(%(ids)s)))
"""
ANCESTRY_LEVELS = ("ad", "adset")


def _entity_parent_row(external_id: Any, entity_type: Any, adset: Any, campaign: Any) -> tuple[Any, Any, Any]:
    if entity_type == "ad":
        return (external_id, adset, campaign)
    return (None, external_id, campaign)


def _entity_parents(unit: Any, ids: Sequence[str]) -> list[tuple[Any, Any, Any]]:
    """(ad_id, adset_id, campaign_id) from the meta_entities parent columns. Memory units read store.entities.

    On Postgres the read has its own savepoint: a role without SELECT on meta_entities, or a database before S2-4,
    gives no rows here and the caller falls back to daily_performance (the lock read itself still succeeds)."""
    wanted = set(ids)
    if _memory_unit(unit):
        latest: dict[str, Mapping[str, Any]] = {}
        for r in unit.store.entities:
            if (str(r.get("tenant_id")) == unit.tenant and r.get("external_id") in wanted
                    and r.get("entity_type") in ANCESTRY_LEVELS
                    and (r.get("parent_adset_id") or r.get("parent_campaign_id"))):
                latest[str(r["external_id"])] = r
        return [_entity_parent_row(r["external_id"], r["entity_type"], r.get("parent_adset_id"),
                                   r.get("parent_campaign_id")) for r in latest.values()]
    unit.cur.execute("SAVEPOINT s2_4_entity_parents")
    try:
        unit.cur.execute(ENTITY_PARENTS_SQL, {"tenant_id": unit.tenant, "ids": list(ids)})
        rows = list(unit.cur.fetchall())
    except Exception:  # noqa: BLE001 - no grant / no column: daily_performance answers instead
        unit.cur.execute("ROLLBACK TO SAVEPOINT s2_4_entity_parents")
        return []
    unit.cur.execute("RELEASE SAVEPOINT s2_4_entity_parents")
    return [_entity_parent_row(*row) for row in rows]


def _ancestry_rows(unit: Any, client_id: str | None, ids: Sequence[str]) -> list[tuple[Any, Any, Any]]:
    """(ad_id, adset_id, campaign_id) rows of the ids: meta_entities parents first, daily_performance only for the ids
    that have none there. Memory units read store.entities / store.performance (test rows)."""
    if not _memory_unit(unit):
        from ptt_meta.cr_server_inputs import legacy_rls

        legacy_rls(unit.cur, unit.tenant)
    rows = _entity_parents(unit, ids)
    known = {str(v) for ad, adset, _c in rows for v in (ad, adset) if v}
    rest = [i for i in ids if i not in known]
    if not rest:
        return rows
    if _memory_unit(unit):
        wanted = set(rest)
        return rows + [(r.get("external_ad_id"), r.get("external_adset_id"), r.get("external_campaign_id"))
                       for r in unit.store.performance
                       if str(r.get("tenant_id")) == unit.tenant
                       and (client_id is None or str(r.get("client_id") or "").lower() == client_id)
                       and ((r.get("insight_level") == "ad" and r.get("external_ad_id") in wanted)
                            or (r.get("insight_level") in ANCESTRY_LEVELS and r.get("external_adset_id") in wanted))]
    unit.cur.execute(ANCESTRY_SQL, {"tenant_id": unit.tenant, "client_id": client_id, "ids": rest})
    return rows + list(unit.cur.fetchall())


def lock_facts(unit: Any, row: Mapping[str, Any], items: Sequence[Mapping[str, Any]],
               environ: Mapping[str, str] | None) -> dict[str, Any] | None:
    """Server facts for EXPERIMENT_LOCK; None with the flag off (nothing read). {"read": False} when the ledger or the
    ancestry cannot be read (the check then fails closed).

    For an ad / ad set CR the targets also hold its ad sets and campaigns (meta_entities parent columns, else
    daily_performance), since the stored external_campaign_id of a child CR is the object itself when no parent was
    given. The stored ids are kept (a wrong parent from the caller never narrows the lock). Read only while the tenant
    has a running test. No parent anywhere -> "ancestry": "unresolved", not locked for that."""
    if not experiments_enabled(environ):
        return None
    targets = {str(v) for v in (row.get("external_object_id"), row.get("external_campaign_id")) if v}
    ids = sorted({str(i.get("object_id")) for i in items if i.get("object_id")}
                 | {str(v) for v in [row.get("external_object_id")] if v})
    targets |= set(ids)
    resolve = row.get("object_level") in ANCESTRY_LEVELS and bool(ids)
    client = str(row.get("client_id") or "").lower() or None
    savepoint = getattr(unit, "cur", None) is not None and not _memory_unit(unit)
    try:
        if savepoint:
            unit.cur.execute("SAVEPOINT gd3_experiment_lock")
        states = fold(records(unit, EXPERIMENT_KEY)).values()
        resolve = resolve and any(s["status"] == RUNNING for s in states)
        parents = _ancestry_rows(unit, client, ids) if resolve else []
        if savepoint:
            unit.cur.execute("RELEASE SAVEPOINT gd3_experiment_lock")
    except Exception:  # noqa: BLE001 - any read problem means "unknown", which the check treats as locked
        if savepoint:
            unit.cur.execute("ROLLBACK TO SAVEPOINT gd3_experiment_lock")
        return {"read": False, "active": [], "objects": []}
    found = {str(v) for _ad, adset, campaign in parents for v in (adset, campaign) if v}
    matched = {str(v) for ad, adset, _c in parents for v in (ad, adset) if v} & set(ids)
    ancestors = sorted(found - set(ids))
    unresolved = sorted(set(ids) - matched) if resolve else []
    targets |= set(ancestors)
    running = [s for s in states if s["status"] == RUNNING]
    hit = [s for s in running if targets & set(s.get("objects") or [])]
    return {"read": True, "active": sorted(s["id"] for s in hit),
            "objects": sorted(targets & {o for s in hit for o in s.get("objects") or []}),
            "ancestry": ("unresolved" if unresolved else "resolved") if resolve else "not_needed",
            "ancestors": ancestors, "unresolved": unresolved, "running": len(running)}


def _memory_unit(unit: Any) -> bool:
    from ptt_meta.change_requests import _InMemoryUnit

    return isinstance(unit, _InMemoryUnit)


def attach_lock(unit: Any, row: Mapping[str, Any], items: Sequence[Mapping[str, Any]], ctx: dict[str, Any],
                environ: Mapping[str, str] | None) -> None:
    facts = lock_facts(unit, row, items, environ)
    if facts is not None:
        ctx[CTX_KEY] = facts


def exempt(action: Mapping[str, Any], ctx: Mapping[str, Any]) -> bool:
    playbook = str(action.get("playbook_code") or ctx.get("playbook_code") or "")
    return bool(action.get("rollback")) or str(ctx.get("source") or "") == "rollback" or playbook in PROTECTIVE_PLAYBOOKS


def policy_checks(action: Mapping[str, Any], ctx: Mapping[str, Any], environ: Mapping[str, str] | None,
                  make: Callable[..., dict[str, Any]]) -> list[dict[str, Any]]:
    """Sub-checks of step 12 (guards). Empty with the flag off, so the D5 output is unchanged."""
    if not experiments_enabled(environ):
        return []
    facts = ctx.get(CTX_KEY)
    if not isinstance(facts, Mapping) or facts.get("read") is not True:
        return [make(12, RULE_ID, "FAIL", "Không đọc được sổ thử nghiệm; coi như đối tượng đang trong test (fail closed).",
                     reason_code=E_ACTIVE)]
    active = list(facts.get("active") or [])
    if not active:
        if facts.get("running") and facts.get("unresolved"):
            return [make(12, RULE_ID, "WARN", "Có thử nghiệm đang chạy nhưng chưa tra được ad set / campaign cha của đối "
                         "tượng (chưa có dòng daily_performance); không khoá vì thiếu dữ liệu.",
                         experiment_ancestry_unresolved=list(facts["unresolved"]))]
        return []
    if exempt(action, ctx):
        return [make(12, RULE_ID, "WARN", "Hành động bảo vệ khẩn trên đối tượng đang test: được chạy, test bị đánh dấu nhiễu.",
                     experiment_ids=active, contaminates=True)]
    return [make(12, RULE_ID, "FAIL", "Đối tượng thuộc thử nghiệm đang chạy; mọi thay đổi bị đóng băng (AC-27).",
                 reason_code=E_ACTIVE, experiment_ids=active)]


def note_contamination(unit: Any, row: Mapping[str, Any], ctx: Mapping[str, Any], action: Mapping[str, Any], *,
                       now: datetime, environ: Mapping[str, str] | None) -> list[str]:
    """After a protective CR passes pre_execute on a running test: one 'contaminated' record per test and CR."""
    if not experiments_enabled(environ):
        return []
    facts = ctx.get(CTX_KEY)
    if not isinstance(facts, Mapping) or not facts.get("active") or not exempt(action, ctx):
        return []
    cr_id = str(row.get("id"))
    marked = []
    for exp_id in facts["active"]:
        state = get_experiment(unit, exp_id)
        if state is None or any(c.get("cr_id") == cr_id for c in state.get("contaminations") or []):
            continue
        append(unit, EXPERIMENT_KEY, object_id=exp_id, kind="contaminated", actor_id="system:experiment_lock", at=now,
               client_id=state.get("client_id"), scope="account", scope_id=str(state["ad_account_id"]),
               data={"cr_id": cr_id, "playbook_code": action.get("playbook_code"), "rollback": bool(action.get("rollback"))})
        marked.append(exp_id)
    return marked


# --- metrics source -------------------------------------------------------------------------------------------------

ARM_METRICS_SQL = """
SELECT external_adset_id, COALESCE(SUM(impressions), 0)::bigint, COALESCE(SUM(clicks), 0)::bigint,
       COALESCE(SUM(conversions), 0)::bigint, COALESCE(SUM(leads_crm), 0)::bigint, COALESCE(SUM(spend), 0)::float8
FROM daily_performance
WHERE tenant_id = %(tenant_id)s AND insight_level = 'adset' AND external_adset_id = ANY(%(adsets)s)
  AND performance_date >= %(since)s
GROUP BY external_adset_id
"""


def arm_metrics_pg(cur: Any, tenant_id: str, adset_ids: Sequence[str], since: datetime) -> dict[str, dict[str, Any]]:
    """Per-arm totals since the start from the ad-set-level rows of daily_performance (ad rows also carry
    external_adset_id; reading one level avoids counting twice)."""
    cur.execute(ARM_METRICS_SQL, {"tenant_id": tenant_id, "adsets": list(adset_ids), "since": since.date()})
    return {str(r[0]): {"impressions": int(r[1]), "clicks": int(r[2]), "conversions": int(r[3]),
                        "leads_crm": int(r[4]), "spend": float(r[5])} for r in cur.fetchall()}
