"""GĐ3 D10: the L1 -> L2 gate of spec 9.3, per (tenant, client, ad account, action type).

Deterministic and read-only: every condition returns pass / fail / no_data with a reason, and anything other than
pass keeps the gate closed (fail-closed). A threshold the policy leaves null counts as not met. No model, no Meta call.

Facts come from the CR transaction (load_l2_gate_facts): tenant_role_assignments, meta_autonomy_settings,
meta_trust_scores, meta_backtest_runs, meta_policy_evaluations, client_channel_accounts.token_scopes and the input
facts recorded in the autonomy ledger (autonomy_promotion). The in-memory store reads the same facts from
store.autonomy_facts (tests).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any, Mapping, Sequence

from ptt_meta.agent_flags import flag_enabled

L2_FLAG = "PTT_META_AGENT_L2_AUTO_ENABLED"
PASS, FAIL, NO_DATA = "pass", "fail", "no_data"

# Spec 9.3 criteria (fixed by the spec, not a tenant policy value).
L1_MIN_DAYS = 28
MIN_DECIDED = 30
MIN_ACCEPTANCE = Decimal("0.60")
MIN_SHADOW_AGREEMENT = Decimal("0.80")
# Proposal: a Trust Score row older than this is stale for the gate (the spec does not say).
TRUST_MAX_AGE_DAYS = 1
FACT_KILL_ROLLBACK_TEST = "kill_switch_rollback_test"
FACT_TEST_ACCOUNT_TRIAL = "test_account_trial"
AGENT_SOURCES = ("agent", "playbook")

CONDITIONS = (
    "l2_flag", "write_readiness", "l1_four_weeks", "decided_proposals", "acceptance_rate", "shadow_agreement",
    "trust_score", "backtest", "policy_violations", "kill_switch_rollback_test", "token_scope", "two_person_approval",
)


@dataclass(frozen=True)
class GateCondition:
    name: str
    status: str
    reason: str
    value: Any = None
    threshold: Any = None

    def as_dict(self) -> dict[str, Any]:
        return {"name": self.name, "status": self.status, "reason": self.reason,
                "value": _plain(self.value), "threshold": _plain(self.threshold)}


@dataclass(frozen=True)
class GateResult:
    conditions: tuple[GateCondition, ...]

    @property
    def passed(self) -> bool:
        return bool(self.conditions) and all(c.status == PASS for c in self.conditions)

    def passed_except(self, *names: str) -> bool:
        return all(c.status == PASS for c in self.conditions if c.name not in names)

    @property
    def failed(self) -> tuple[GateCondition, ...]:
        return tuple(c for c in self.conditions if c.status != PASS)

    def reasons(self) -> list[str]:
        return [f"{c.name}:{c.reason}" for c in self.failed]

    def as_dict(self) -> dict[str, Any]:
        return {"passed": self.passed, "conditions": [c.as_dict() for c in self.conditions]}


@dataclass(frozen=True)
class L2GateFacts:
    tenant_id: str
    client_id: str
    ad_account_id: str
    action_type: str
    assignments: tuple[tuple[str, str], ...] | None = None
    level: str | None = None
    l1_since: datetime | None = None
    trust: Mapping[str, Any] | None = None
    backtest: Mapping[str, Any] | None = None
    policy_violations: int | None = None
    recorded_facts: Mapping[str, Mapping[str, Any]] = field(default_factory=dict)
    token_scopes: Any = None
    params: Mapping[str, Any] = field(default_factory=dict)


def _plain(value: Any) -> Any:
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return value


def _dec(value: Any) -> Decimal | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None


def _date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str) and value:
        try:
            return date.fromisoformat(value[:10])
        except ValueError:
            return None
    return None


def _cond(name: str, status: str, reason: str, value: Any = None, threshold: Any = None) -> GateCondition:
    return GateCondition(name, status, reason, value, threshold)


def _at_least(name: str, value: Any, threshold: Decimal, label: str) -> GateCondition:
    got = _dec(value)
    if got is None:
        return _cond(name, NO_DATA, f"{label}_missing", None, threshold)
    if got >= threshold:
        return _cond(name, PASS, f"{label}_met", got, threshold)
    return _cond(name, FAIL, f"{label}_below", got, threshold)


def _stricter(spec: Decimal, policy_value: Any) -> Decimal:
    configured = _dec(policy_value)
    return configured if configured is not None and configured > spec else spec


def _trust_fresh(trust: Mapping[str, Any], now: datetime) -> bool:
    day = _date(trust.get("score_date"))
    return day is not None and day >= (now - timedelta(days=TRUST_MAX_AGE_DAYS)).date()


def _trust_score(trust: Mapping[str, Any] | None, params: Mapping[str, Any]) -> GateCondition:
    """FR-7.34: every threshold set and met; a null threshold fails (proposal: worsen_tolerance_pct is compared with
    rollback_rate x 100, the share of changes rolled back in the window)."""
    keys = ("trust_score.min_acceptance_rate", "trust_score.min_improvement_72h_rate", "trust_score.worsen_tolerance_pct")
    unset = [k for k in keys if params.get(k) is None]
    if unset:
        return _cond("trust_score", FAIL, "threshold_unset:" + ",".join(unset))
    if not trust:
        return _cond("trust_score", NO_DATA, "trust_score_missing")
    if trust.get("eligible") is not True:
        return _cond("trust_score", FAIL, "trust_score_not_eligible", trust.get("reason"))
    checks = (
        ("acceptance_rate", _dec(trust.get("acceptance_rate")), _dec(params[keys[0]]), "ge"),
        ("improve_72h_rate", _dec(trust.get("improve_72h_rate")), _dec(params[keys[1]]), "ge"),
        ("rollback_pct", None if _dec(trust.get("rollback_rate")) is None else _dec(trust.get("rollback_rate")) * 100,
         _dec(params[keys[2]]), "le"),
    )
    for label, got, limit, how in checks:
        if got is None or limit is None:
            return _cond("trust_score", NO_DATA, f"{label}_missing", got, limit)
        if (how == "ge" and got < limit) or (how == "le" and got > limit):
            return _cond("trust_score", FAIL, f"{label}_not_met", got, limit)
    return _cond("trust_score", PASS, "fr_7_34_met")


def _backtest(run: Mapping[str, Any] | None, params: Mapping[str, Any]) -> GateCondition:
    """FR-7.42: the latest run of this action type passed and is l2_ready; FR-7.41/7.42 thresholds left null fail."""
    unset = [k for k in ("backtest.min_agreement_rate", "backtest.max_false_positive_rate") if params.get(k) is None]
    if unset:
        return _cond("backtest", FAIL, "threshold_unset:" + ",".join(unset))
    if not run:
        return _cond("backtest", NO_DATA, "backtest_missing")
    if run.get("passed") is True and run.get("l2_ready") is True:
        return _cond("backtest", PASS, "backtest_passed", _plain(run.get("run_at")))
    return _cond("backtest", FAIL, "backtest_not_passed", {"passed": run.get("passed"), "l2_ready": run.get("l2_ready")})


def two_person_pair(approvers: Sequence[tuple[str, Sequence[str]]] | None) -> GateCondition:
    """Two different people, one Admin (admin_tenant) and one Approver, approved the promotion."""
    from ptt_meta.cr_approvals import ROLE_ADMIN, ROLE_APPROVER

    if not approvers or len(approvers) < 2:
        return _cond("two_person_approval", NO_DATA, "waiting_for_two_people")
    (first, first_roles), (second, second_roles) = approvers[0], approvers[1]
    if not first or not second or first == second:
        return _cond("two_person_approval", FAIL, "same_person")
    a, b = set(first_roles), set(second_roles)
    if (ROLE_ADMIN in a and ROLE_APPROVER in b) or (ROLE_APPROVER in a and ROLE_ADMIN in b):
        return _cond("two_person_approval", PASS, "admin_and_approver", [first, second])
    return _cond("two_person_approval", FAIL, "admin_and_approver_required")


def l2_gate_from_facts(facts: L2GateFacts, *, now: datetime, environ: Mapping[str, str] | None = None,
                       approvers: Sequence[tuple[str, Sequence[str]]] | None = None) -> GateResult:
    from ptt_meta.cr_approvals import write_readiness
    from ptt_meta.token_vault import SCOPE_WRITE_CAPABLE, classify_token_scopes

    p = facts.params
    out: list[GateCondition] = []
    out.append(_cond("l2_flag", PASS, "flag_on") if flag_enabled(L2_FLAG, environ)
               else _cond("l2_flag", FAIL, "gd2_level_closed"))
    if facts.assignments is None:
        out.append(_cond("write_readiness", NO_DATA, "role_assignments_unreadable"))
    else:
        ready = write_readiness(facts.assignments)
        out.append(_cond("write_readiness", PASS, "admin_and_approver_present") if ready["write_allowed"]
                   else _cond("write_readiness", FAIL, "missing_roles:" + ",".join(ready["missing_roles"])))
    if facts.level != "L1" or facts.l1_since is None:
        out.append(_cond("l1_four_weeks", NO_DATA if facts.level is None else FAIL,
                         "not_at_l1" if facts.level else "autonomy_setting_missing", facts.level))
    else:
        days = (now - facts.l1_since).total_seconds() / 86400
        out.append(_cond("l1_four_weeks", PASS if days >= L1_MIN_DAYS else FAIL,
                         "l1_long_enough" if days >= L1_MIN_DAYS else "l1_too_recent", round(days, 2), L1_MIN_DAYS))
    trust = facts.trust if facts.trust and _trust_fresh(facts.trust, now) else None
    stale = bool(facts.trust) and trust is None
    if trust is None:
        reason = "trust_score_stale" if stale else "trust_score_missing"
        for name in ("decided_proposals", "acceptance_rate", "shadow_agreement"):
            out.append(_cond(name, NO_DATA, reason))
    else:
        minimum = max(MIN_DECIDED, int(p.get("trust_score.min_decisions") or 0))
        decided = trust.get("n_decisions")
        out.append(_cond("decided_proposals", NO_DATA, "n_decisions_missing", None, minimum) if decided is None
                   else _cond("decided_proposals", PASS if int(decided) >= minimum else FAIL,
                              "enough_decisions" if int(decided) >= minimum else "too_few_decisions", int(decided),
                              minimum))
        out.append(_at_least("acceptance_rate", trust.get("acceptance_rate"),
                             _stricter(MIN_ACCEPTANCE, p.get("trust_score.min_acceptance_rate")), "acceptance"))
        out.append(_at_least("shadow_agreement", trust.get("shadow_agreement_rate"),
                             _stricter(MIN_SHADOW_AGREEMENT, p.get("shadow.min_agreement_rate")), "shadow"))
    out.append(_trust_score(trust, p))
    out.append(_backtest(facts.backtest, p))
    if facts.policy_violations is None:
        out.append(_cond("policy_violations", NO_DATA, "evaluations_unreadable"))
    else:
        out.append(_cond("policy_violations", PASS if facts.policy_violations == 0 else FAIL,
                         "none" if facts.policy_violations == 0 else "violations_found", facts.policy_violations, 0))
    test = facts.recorded_facts.get(FACT_KILL_ROLLBACK_TEST)
    out.append(_cond("kill_switch_rollback_test", PASS, "recorded", test.get("at")) if test and test.get("passed") is True
               else _cond("kill_switch_rollback_test", NO_DATA if not test else FAIL,
                          "not_recorded" if not test else "recorded_not_passed"))
    scope = classify_token_scopes(facts.token_scopes)
    out.append(_cond("token_scope", PASS, "ads_management") if scope == SCOPE_WRITE_CAPABLE
               else _cond("token_scope", FAIL, f"token_{scope}"))
    out.append(two_person_pair(approvers))
    return GateResult(tuple(out))


# --- facts from the CR transaction ---------------------------------------------------------------------------------

BASE_LEVEL_SQL = """
SELECT level, created_at FROM meta_autonomy_settings
WHERE tenant_id = %(tenant_id)s AND client_id = %(client_id)s::uuid AND ad_account_id = %(ad_account_id)s
ORDER BY created_at DESC, id DESC
LIMIT 50
"""
TRUST_SQL = """
SELECT score_date, acceptance_rate, improve_72h_rate, rollback_rate, n_decisions, shadow_agreement_rate, eligible,
       reason, cb11_marked
FROM meta_trust_scores
WHERE tenant_id = %(tenant_id)s AND client_id = %(client_id)s::uuid AND ad_account_id = %(ad_account_id)s
  AND action_type = %(action_type)s
ORDER BY score_date DESC
LIMIT 1
"""
BACKTEST_SQL = """
SELECT passed, l2_ready, run_at FROM meta_backtest_runs
WHERE tenant_id = %(tenant_id)s AND client_id = %(client_id)s::uuid AND ad_account_id = %(ad_account_id)s
  AND rule_or_playbook = %(rule)s
ORDER BY run_at DESC
LIMIT 1
"""
VIOLATIONS_SQL = """
SELECT COUNT(*) FROM meta_policy_evaluations e
JOIN campaign_write_requests c ON c.tenant_id = e.tenant_id AND c.id = e.cr_id
WHERE e.tenant_id = %(tenant_id)s AND c.client_id = %(client_id)s::uuid AND c.external_account_id = %(ad_account_id)s
  AND c.source = ANY(%(sources)s) AND e.decision LIKE 'DENY%%' AND e.evaluated_at >= %(since)s
"""
TOKEN_SCOPES_SQL = """
SELECT token_scopes FROM client_channel_accounts
WHERE tenant_id = %(tenant_id)s AND client_id = %(client_id)s::uuid AND channel = 'meta'
  AND external_account_id = ANY(%(ids)s)
ORDER BY updated_at DESC
LIMIT 1
"""


def account_ids(ad_account_id: str) -> list[str]:
    bare = ad_account_id[4:] if ad_account_id.startswith("act_") else ad_account_id
    return sorted({ad_account_id, bare, f"act_{bare}"})


def l1_start(rows: Sequence[tuple[str, Any]]) -> tuple[str | None, datetime | None]:
    """(current level, start of the current run of that level) from settings rows, newest first."""
    if not rows:
        return None, None
    level = str(rows[0][0])
    since = rows[0][1]
    for value, at in rows[1:]:
        if str(value) != level:
            break
        since = at
    return level, since


def base_level(unit: Any, client_id: str, ad_account_id: str) -> tuple[str | None, datetime | None]:
    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.cr_server_inputs import legacy_rls

    if isinstance(unit, _InMemoryUnit):
        rows = [r for r in getattr(unit.store, "autonomy_settings", [])
                if r["tenant_id"] == unit.tenant and r["client_id"] == client_id and r["ad_account_id"] == ad_account_id]
        rows = sorted(rows, key=lambda r: r["created_at"], reverse=True)
        return l1_start([(r["level"], r["created_at"]) for r in rows])
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(BASE_LEVEL_SQL, {"tenant_id": unit.tenant, "client_id": client_id, "ad_account_id": ad_account_id})
    return l1_start([(r[0], r[1]) for r in unit.cur.fetchall()])


def _gate_params(unit: Any, client_id: str, ad_account_id: str, environ: Mapping[str, str] | None) -> dict[str, Any]:
    from ptt_meta.policy_params import resolve_policy_params

    p = resolve_policy_params(tenant_id=unit.tenant, client_id=client_id, ad_account_id=ad_account_id,
                              documents=list(unit.active_policies()), environ=environ)
    keys = ("trust_score.min_decisions", "trust_score.min_acceptance_rate", "trust_score.min_improvement_72h_rate",
            "trust_score.worsen_tolerance_pct", "trust_score.window_days", "shadow.min_agreement_rate",
            "backtest.min_agreement_rate", "backtest.max_false_positive_rate")
    return {k: p.get(k) for k in keys}


def load_l2_gate_facts(unit: Any, *, client_id: str, ad_account_id: str, action_type: str, now: datetime,
                       environ: Mapping[str, str] | None = None) -> L2GateFacts:
    from ptt_meta.autonomy_promotion import ledger_records, recorded_facts
    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.cr_approvals import _ops
    from ptt_meta.cr_server_inputs import legacy_rls

    params = _gate_params(unit, client_id, ad_account_id, environ)
    level, since = base_level(unit, client_id, ad_account_id)
    assignments = tuple(_ops(unit).assignments())
    facts = recorded_facts(ledger_records(unit, client_id, ad_account_id))
    common = dict(tenant_id=unit.tenant, client_id=client_id, ad_account_id=ad_account_id, action_type=action_type,
                  assignments=assignments, level=level, l1_since=since, recorded_facts=facts, params=params)
    if isinstance(unit, _InMemoryUnit):
        given = dict(getattr(unit.store, "autonomy_facts", {}).get((unit.tenant, client_id, ad_account_id, action_type))
                     or {})
        return L2GateFacts(**common, trust=given.get("trust"), backtest=given.get("backtest"),
                           policy_violations=given.get("policy_violations"), token_scopes=given.get("token_scopes"))
    cur = unit.cur
    args = {"tenant_id": unit.tenant, "client_id": client_id, "ad_account_id": ad_account_id,
            "action_type": action_type, "rule": action_type}
    legacy_rls(cur, unit.tenant)
    cur.execute(TRUST_SQL, args)
    row = cur.fetchone()
    names = ("score_date", "acceptance_rate", "improve_72h_rate", "rollback_rate", "n_decisions",
             "shadow_agreement_rate", "eligible", "reason", "cb11_marked")
    trust = dict(zip(names, row)) if row else None
    cur.execute(BACKTEST_SQL, args)
    row = cur.fetchone()
    backtest = {"passed": row[0], "l2_ready": row[1], "run_at": row[2]} if row else None
    window = int(params.get("trust_score.window_days") or 28)
    cur.execute(VIOLATIONS_SQL, {**args, "sources": list(AGENT_SOURCES), "since": now - timedelta(days=window)})
    violations = int(cur.fetchone()[0])
    cur.execute(TOKEN_SCOPES_SQL, {"tenant_id": unit.tenant, "client_id": client_id, "ids": account_ids(ad_account_id)})
    row = cur.fetchone()
    return L2GateFacts(**common, trust=trust, backtest=backtest, policy_violations=violations,
                       token_scopes=row[0] if row else None)


def evaluate_l2_gate(repo: Any, tenant_id: str, client_id: str, ad_account_id: str, action_type: str, *,
                     now: datetime, environ: Mapping[str, str] | None = None,
                     approvers: Sequence[tuple[str, Sequence[str]]] | None = None) -> GateResult:
    """The 9.3 gate in one tenant transaction (read-only). Without approvers the two-person condition is no_data."""
    with repo.unit(tenant_id) as unit:
        facts = load_l2_gate_facts(unit, client_id=client_id, ad_account_id=ad_account_id, action_type=action_type,
                                   now=now, environ=environ)
    return l2_gate_from_facts(facts, now=now, environ=environ, approvers=approvers)
