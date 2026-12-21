"""GĐ3 D10: the L2 -> L3 gate per (tenant, client, ad account, playbook), PB-01 / PB-07 / PB-08 only.

Same shape as l2_gate: every condition pass / fail / no_data, anything but pass closes the gate. One Admin
(admin_tenant) approves; the promotion is a ledger row (autonomy_promotion, level L3, playbook_code). No model.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any, Mapping, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditSink
from ptt_meta.l2_gate import (
    FACT_TEST_ACCOUNT_TRIAL,
    FAIL,
    NO_DATA,
    PASS,
    GateCondition,
    GateResult,
    _backtest,
    _cond,
    _dec,
    _trust_score,
)

L3_FLAG = "PTT_META_AGENT_L3_PLAYBOOKS_ENABLED"
L3_PLAYBOOKS = frozenset({"PB-01", "PB-07", "PB-08"})
E_L3_PLAYBOOK_NOT_ALLOWED = "l3_playbook_not_allowed"  # proposal
# Spec 9.3 criteria.
L2_MIN_DAYS = 28
MAX_UNDO_ROLLBACK_RATE = Decimal("0.10")


@dataclass(frozen=True)
class L3GateFacts:
    tenant_id: str
    client_id: str
    ad_account_id: str
    playbook_code: str
    account_at_l2: bool = False
    l2_since: datetime | None = None
    trust_rows: Sequence[Mapping[str, Any]] | None = None
    backtest: Mapping[str, Any] | None = None
    shadow_since: datetime | None = None
    recorded_facts: Mapping[str, Mapping[str, Any]] = field(default_factory=dict)
    cb11_in_window: bool | None = None
    params: Mapping[str, Any] = field(default_factory=dict)


def l3_gate_from_facts(facts: L3GateFacts, *, now: datetime, environ: Mapping[str, str] | None = None,
                       approver: tuple[str, Sequence[str]] | None = None) -> GateResult:
    from ptt_meta.cr_approvals import ROLE_ADMIN

    p = facts.params
    out: list[GateCondition] = []
    if facts.playbook_code not in L3_PLAYBOOKS:
        return GateResult((_cond("playbook", FAIL, E_L3_PLAYBOOK_NOT_ALLOWED, facts.playbook_code),))
    out.append(_cond("l3_flag", PASS, "flag_on") if flag_enabled(L3_FLAG, environ)
               else _cond("l3_flag", FAIL, "gd2_level_closed"))
    out.append(_cond("account_at_l2", PASS, "l2_granted") if facts.account_at_l2
               else _cond("account_at_l2", FAIL, "account_not_at_l2"))
    if facts.l2_since is None:
        out.append(_cond("l2_four_weeks", NO_DATA, "l2_since_missing"))
    else:
        days = (now - facts.l2_since).total_seconds() / 86400
        out.append(_cond("l2_four_weeks", PASS if days >= L2_MIN_DAYS else FAIL,
                         "l2_long_enough" if days >= L2_MIN_DAYS else "l2_too_recent", round(days, 2), L2_MIN_DAYS))
    rows = list(facts.trust_rows or [])
    rates = [_dec(r.get("rollback_rate")) for r in rows]
    if not rows or any(r is None for r in rates):
        out.append(_cond("undo_rollback_rate", NO_DATA, "rollback_rate_missing", None, MAX_UNDO_ROLLBACK_RATE))
    else:
        worst = max(r for r in rates if r is not None)
        out.append(_cond("undo_rollback_rate", PASS if worst <= MAX_UNDO_ROLLBACK_RATE else FAIL,
                         "rollback_rate_ok" if worst <= MAX_UNDO_ROLLBACK_RATE else "rollback_rate_above", worst,
                         MAX_UNDO_ROLLBACK_RATE))
    min_days = p.get("shadow.min_days")
    if min_days is None:
        out.append(_cond("shadow_two_weeks", FAIL, "threshold_unset:shadow.min_days"))
    elif facts.shadow_since is None:
        out.append(_cond("shadow_two_weeks", NO_DATA, "shadow_missing", None, min_days))
    else:
        days = (now - facts.shadow_since).total_seconds() / 86400
        out.append(_cond("shadow_two_weeks", PASS if days >= float(min_days) else FAIL,
                         "shadow_long_enough" if days >= float(min_days) else "shadow_too_recent", round(days, 2),
                         min_days))
    trial = facts.recorded_facts.get(f"{FACT_TEST_ACCOUNT_TRIAL}:{facts.playbook_code}")
    out.append(_cond("test_account_trial", PASS, "recorded") if trial and trial.get("passed") is True
               else _cond("test_account_trial", NO_DATA if not trial else FAIL,
                          "not_recorded" if not trial else "recorded_not_passed"))
    out.append(_backtest(facts.backtest, p))
    if not rows:
        out.append(_cond("trust_score", NO_DATA, "trust_score_missing"))
    else:
        verdicts = [_trust_score(r, p) for r in rows]
        bad = [v for v in verdicts if v.status != PASS]
        out.append(bad[0] if bad else _cond("trust_score", PASS, "fr_7_34_met"))
    if facts.cb11_in_window is None:
        out.append(_cond("no_cb11_in_window", NO_DATA, "breaker_state_unknown"))
    else:
        out.append(_cond("no_cb11_in_window", FAIL if facts.cb11_in_window else PASS,
                         "cb11_opened_in_window" if facts.cb11_in_window else "none",
                         None, p.get("trust_score.window_days")))
    if approver is None:
        out.append(_cond("admin_approval", NO_DATA, "waiting_for_admin"))
    else:
        out.append(_cond("admin_approval", PASS, "admin", approver[0]) if ROLE_ADMIN in set(approver[1])
                   else _cond("admin_approval", FAIL, "admin_required"))
    return GateResult(tuple(out))


# --- facts ---------------------------------------------------------------------------------------------------------

TRUST_ROWS_SQL = """
SELECT DISTINCT ON (action_type) action_type, score_date, acceptance_rate, improve_72h_rate, rollback_rate,
       n_decisions, shadow_agreement_rate, eligible, reason
FROM meta_trust_scores
WHERE tenant_id = %(tenant_id)s AND client_id = %(client_id)s::uuid AND ad_account_id = %(ad_account_id)s
ORDER BY action_type, score_date DESC
"""
SHADOW_SINCE_SQL = """
SELECT MIN(proposed_at) FROM meta_shadow_actions
WHERE tenant_id = %(tenant_id)s AND ad_account_id = %(ad_account_id)s AND playbook_code = %(playbook)s
"""


def _cb11_in_window(breaker_store: Any, tenant: str, ad_account_id: str, since: datetime) -> bool | None:
    if breaker_store is None:
        return None
    try:
        rows = breaker_store.list_breakers(tenant.lower(), include_closed=True)
    except Exception:
        return None
    for row in rows:
        if row.breaker_code != "CB-11":
            continue
        if row.scope not in ("tenant",) and (row.scope_id or "") != ad_account_id:
            continue
        if row.state in ("open", "half_open"):
            return True
        if row.opened_at is not None and row.opened_at >= since:
            return True
    return False


def load_l3_gate_facts(unit: Any, *, client_id: str, ad_account_id: str, playbook_code: str, now: datetime,
                       breaker_store: Any = None, environ: Mapping[str, str] | None = None) -> L3GateFacts:
    from ptt_meta.autonomy_promotion import account_at_l2, ledger_records, recorded_facts
    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.cr_server_inputs import legacy_rls
    from ptt_meta.l2_gate import BACKTEST_SQL, _gate_params, base_level

    params = dict(_gate_params(unit, client_id, ad_account_id, environ))
    from ptt_meta.policy_params import resolve_policy_params

    resolved = resolve_policy_params(tenant_id=unit.tenant, client_id=client_id, ad_account_id=ad_account_id,
                                     playbook_code=playbook_code, documents=list(unit.active_policies()),
                                     environ=environ)
    params["shadow.min_days"] = resolved.get("shadow.min_days")
    level, since = base_level(unit, client_id, ad_account_id)
    records = ledger_records(unit, client_id, ad_account_id)
    on_l2, l2_since = account_at_l2(records, since) if level == "L1" else (False, None)
    facts = dict(recorded_facts([r for r in records if not r.get("playbook_code")]))
    for rec in records:
        if rec.get("kind") == "fact" and rec.get("playbook_code") and rec.get("name"):
            facts[f"{rec['name']}:{rec['playbook_code']}"] = dict(rec)
    window = int(params.get("trust_score.window_days") or 28)
    cb11 = _cb11_in_window(breaker_store, unit.tenant, ad_account_id, now - timedelta(days=window))
    common = dict(tenant_id=unit.tenant, client_id=client_id, ad_account_id=ad_account_id, playbook_code=playbook_code,
                  account_at_l2=on_l2, l2_since=l2_since, recorded_facts=facts, cb11_in_window=cb11, params=params)
    if isinstance(unit, _InMemoryUnit):
        given = dict(getattr(unit.store, "autonomy_facts", {}).get((unit.tenant, client_id, ad_account_id,
                                                                     playbook_code)) or {})
        return L3GateFacts(**common, trust_rows=given.get("trust_rows"), backtest=given.get("backtest"),
                           shadow_since=given.get("shadow_since"))
    cur = unit.cur
    args = {"tenant_id": unit.tenant, "client_id": client_id, "ad_account_id": ad_account_id, "rule": playbook_code,
            "playbook": playbook_code}
    legacy_rls(cur, unit.tenant)
    cur.execute(TRUST_ROWS_SQL, args)
    names = ("action_type", "score_date", "acceptance_rate", "improve_72h_rate", "rollback_rate", "n_decisions",
             "shadow_agreement_rate", "eligible", "reason")
    trust_rows = [dict(zip(names, r)) for r in cur.fetchall()]
    cur.execute(BACKTEST_SQL, args)
    row = cur.fetchone()
    backtest = {"passed": row[0], "l2_ready": row[1], "run_at": row[2]} if row else None
    cur.execute(SHADOW_SINCE_SQL, args)
    row = cur.fetchone()
    return L3GateFacts(**common, trust_rows=trust_rows, backtest=backtest, shadow_since=row[0] if row else None)


def evaluate_l3_gate(repo: Any, tenant_id: str, client_id: str, ad_account_id: str, playbook_code: str, *,
                     now: datetime, breaker_store: Any = None, environ: Mapping[str, str] | None = None,
                     approver: tuple[str, Sequence[str]] | None = None) -> GateResult:
    with repo.unit(tenant_id) as unit:
        facts = load_l3_gate_facts(unit, client_id=client_id, ad_account_id=ad_account_id,
                                   playbook_code=playbook_code, now=now, breaker_store=breaker_store, environ=environ)
    return l3_gate_from_facts(facts, now=now, environ=environ, approver=approver)


def promote_playbook_l3(repo: Any, *, tenant_id: str, client_id: str, ad_account_id: str, playbook_code: str,
                        actor_id: str, breaker_store: Any = None, now: datetime | None = None,
                        environ: Mapping[str, str] | None = None, audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """An Admin approves L3 for one playbook; every other condition must pass now."""
    from ptt_meta.autonomy_promotion import KIND_PROMOTED, _audit, _now, _roles, append_record

    if playbook_code not in L3_PLAYBOOKS:
        return {"ok": False, "error": E_L3_PLAYBOOK_NOT_ALLOWED}
    if not flag_enabled(L3_FLAG, environ):
        return {"ok": False, "error": "gd2_level_closed"}
    actor = (actor_id or "").strip()
    moment = _now(now)
    with repo.unit(tenant_id) as unit:
        roles = _roles(unit, actor) if actor else []
        facts = load_l3_gate_facts(unit, client_id=client_id, ad_account_id=ad_account_id,
                                   playbook_code=playbook_code, now=moment, breaker_store=breaker_store,
                                   environ=environ)
        gate = l3_gate_from_facts(facts, now=moment, environ=environ, approver=(actor, roles))
        if not gate.passed:
            _audit("autonomy.l3_refused", unit.tenant, actor or "unknown", f"{ad_account_id}:{playbook_code}", None,
                   {"reasons": gate.reasons()}, audit_sink)
            return {"ok": False, "error": "l3_gate_failed", "gate": gate.as_dict(), "reasons": gate.reasons()}
        record = append_record(unit, client_id=client_id, ad_account_id=ad_account_id, kind=KIND_PROMOTED,
                               actor_id=actor, at=moment, playbook_code=playbook_code, level="L3",
                               approvers=[actor], gate=gate.as_dict())
        _audit("autonomy.l3_promoted", unit.tenant, actor, f"{ad_account_id}:{playbook_code}", None,
               {"level": "L3", "record_id": record["id"]}, audit_sink)
    return {"ok": True, "applied": True, "level": "L3", "record_id": record["id"]}
