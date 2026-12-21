"""GĐ3 D10: L3 protective playbooks PB-01 / PB-07 / PB-08 (deterministic code, no model, no Meta call).

Each playbook reads facts the tenant already stored (insights / snapshots / operational webhooks, passed in by the
caller) and returns its plan. Only with the L3 flag on. Live mode needs the playbook's L3 grant (l3_gate) on an
ad account at L2; otherwise the run is a shadow run: the plan is audited and nothing is created.

- PB-01: spend above the client's / ad account's daily hard cap (caps.*) -> pause CRs (source='playbook') for the
  objects spending most, at most risk.max_objects_per_request. A null cap -> audit only. Pause CRs go through the
  policy like any CR and wait for a person (Q-D5 A); the live policy already lets PB-01 run in the blackout.
- PB-07: measurement incident (pixel / CAPI events stopped, CRM leads at 0 while spending) -> audit + freeze of
  automatic optimisation for the ad account (autonomy_promotion ledger, kind 'freeze'); protective actions still go.
  Lifted by a person (lift_freeze) or by a later PB-07 run whose signals are back (kind 'unfreeze').
- PB-08: account / billing / token problem -> audit + circuit_breakers.open_breaker (CB-08 account health,
  CB-01 for E_AUTH token errors) on the ad account; no CR.

Kill switches (K0-K4, K4 per playbook) stop a run before anything happens; breakers win through the policy of
each CR. FR-7.15: a run key replays the stored run, every CR has the idempotency key playbook:<code>:<run>:<object>
and the object lock keeps one open CR per object. Not wired to any worker or timer.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any, Mapping, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditSink
from ptt_meta.l3_gate import E_L3_PLAYBOOK_NOT_ALLOWED, L3_FLAG, L3_PLAYBOOKS

PLAYBOOK_ACTOR = "playbook:{code}"
# Proposal: the spec names a per-day run limit per ad account without a number.
MAX_RUNS_PER_DAY = 24
MEASUREMENT_SIGNALS = ("pixel_events_24h", "capi_events_24h", "crm_leads_24h")
_PAUSE_ACTION = {"campaign": "pause_campaign", "adset": "pause_adset", "ad": "pause_ad"}


def _actor(code: str) -> str:
    return PLAYBOOK_ACTOR.format(code=code)


def _num(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


# --- pure plans ----------------------------------------------------------------------------------------------------


def plan_pb01(facts: Mapping[str, Any], *, client_cap: Any, account_cap: Any, max_objects: int) -> dict[str, Any]:
    if client_cap is None and account_cap is None:
        return {"action": "alert", "reason": "cap_unset", "pauses": []}
    breaches = []
    for label, cap, spent in (("client", client_cap, facts.get("client_spend_today")),
                              ("ad_account", account_cap, facts.get("ad_account_spend_today"))):
        if cap is None:
            continue
        cap_n, spent_n = _num(cap), _num(spent)
        if cap_n is None or spent_n is None:
            return {"action": "alert", "reason": f"{label}_spend_unknown", "pauses": []}
        if spent_n > cap_n:
            breaches.append({"scope": label, "cap": cap_n, "spend_today": spent_n})
    if not breaches:
        return {"action": "none", "reason": "under_cap", "pauses": []}
    objects = [o for o in facts.get("objects") or []
               if str(o.get("status") or "ACTIVE").upper() == "ACTIVE" and o.get("level") in _PAUSE_ACTION
               and o.get("object_id") and _num(o.get("spend_today")) is not None]
    objects.sort(key=lambda o: (-float(_num(o["spend_today"]) or 0), str(o["object_id"])))
    pauses = [{"level": o["level"], "object_id": str(o["object_id"]), "spend_today": _num(o["spend_today"]),
               "campaign_id": o.get("campaign_id")} for o in objects[:max(0, max_objects)]]
    return {"action": "pause", "reason": "daily_cap_exceeded", "breaches": breaches, "pauses": pauses}


def plan_pb07(facts: Mapping[str, Any]) -> dict[str, Any]:
    spend = _num(facts.get("spend_24h"))
    stopped = [s for s in MEASUREMENT_SIGNALS if facts.get(s) is not None and _num(facts.get(s)) == 0]
    present = [s for s in MEASUREMENT_SIGNALS if facts.get(s) is not None]
    if spend is None or not present:
        return {"action": "alert", "reason": "signals_unknown", "stopped": []}
    if spend > 0 and stopped:
        return {"action": "freeze", "reason": "measurement_incident", "stopped": stopped, "spend_24h": spend}
    if all(_num(facts.get(s)) and _num(facts.get(s)) > 0 for s in present):
        return {"action": "recovered", "reason": "signals_recovered", "stopped": []}
    return {"action": "none", "reason": "no_incident", "stopped": stopped}


def plan_pb08(facts: Mapping[str, Any]) -> dict[str, Any]:
    status = str(facts.get("account_status") or "").upper()
    if facts.get("token_error") == "E_AUTH":
        return {"action": "open_breaker", "code": "CB-01", "reason": "token_e_auth"}
    if facts.get("billing_problem") is True or (status and status != "ACTIVE"):
        return {"action": "open_breaker", "code": "CB-08", "reason": "account_or_billing", "account_status": status}
    if not status and facts.get("billing_problem") is None:
        return {"action": "alert", "reason": "account_state_unknown"}
    return {"action": "none", "reason": "account_ok"}


# --- run -----------------------------------------------------------------------------------------------------------


def _live(records: Sequence[Mapping[str, Any]], code: str, since: Any, environ: Mapping[str, str] | None) -> bool:
    from ptt_meta.autonomy_promotion import account_at_l2, granted

    level, _ = granted(records, playbook=code, since=since)
    on_l2, _ = account_at_l2(records, since)
    return level == "L3" and on_l2 and flag_enabled(L3_FLAG, environ)


def _kill_switched(ctx: Mapping[str, Any], store: Any, environ: Mapping[str, str] | None) -> str | None:
    from ptt_meta.kill_switches import evaluate_kill_switches

    decision = evaluate_kill_switches(ctx, store=store, environ=environ)
    return (decision.level or decision.reason_code or "unknown") if decision.blocked else None


def run_playbook(repo: Any, *, tenant_id: str, client_id: str, ad_account_id: str, playbook_code: str,
                 run_key: str, facts: Mapping[str, Any], kill_switch_store: Any = None, breaker_store: Any = None,
                 write_gate: Any = None, fresh_facts: Mapping[str, Any] | None = None, account_timezone: str | None = None,
                 currency: str | None = None, now: datetime | None = None, environ: Mapping[str, str] | None = None,
                 audit_sink: AuditSink | None = None) -> dict[str, Any]:
    from ptt_meta.autonomy_promotion import (
        KIND_PLAYBOOK_RUN,
        _audit,
        _now,
        append_record,
        ledger_records,
    )
    from ptt_meta.l2_gate import base_level
    from ptt_meta.policy_params import resolve_policy_params

    if playbook_code not in L3_PLAYBOOKS:
        return {"ok": False, "error": E_L3_PLAYBOOK_NOT_ALLOWED}
    if not flag_enabled(L3_FLAG, environ):
        return {"ok": False, "error": "gd2_level_closed"}
    key = (run_key or "").strip()
    if not key:
        return {"ok": False, "error": "run_key_required"}
    moment = _now(now)
    actor = _actor(playbook_code)
    ks_ctx = {"tenant_id": tenant_id, "client_id": client_id, "ad_account_id": ad_account_id,
              "playbook_code": playbook_code, "source": "playbook"}
    killed = _kill_switched(ks_ctx, kill_switch_store, environ)
    if killed:
        _audit("playbook.blocked", tenant_id, actor, f"{ad_account_id}:{playbook_code}", None,
               {"run_key": key, "kill_switch": killed}, audit_sink)
        return {"ok": False, "error": "kill_switch", "level": killed}
    with repo.unit(tenant_id) as unit:
        records = ledger_records(unit, client_id, ad_account_id)
        for r in records:
            if r.get("kind") == KIND_PLAYBOOK_RUN and r.get("playbook_code") == playbook_code and r.get("run_key") == key:
                return {**dict(r.get("result") or {}), "ok": True, "replayed": True}
        day_start = moment.replace(hour=0, minute=0, second=0, microsecond=0)
        today = [r for r in records if r.get("kind") == KIND_PLAYBOOK_RUN and r.get("playbook_code") == playbook_code
                 and str(r.get("at") or "") >= day_start.isoformat()]
        if len(today) >= MAX_RUNS_PER_DAY:
            return {"ok": False, "error": "run_limit_reached", "runs_today": len(today)}
        _, since = base_level(unit, client_id, ad_account_id)
        live = _live(records, playbook_code, since, environ)
        p = resolve_policy_params(tenant_id=unit.tenant, client_id=client_id, ad_account_id=ad_account_id,
                                  playbook_code=playbook_code, documents=list(unit.active_policies()), environ=environ)
        if playbook_code == "PB-01":
            plan = plan_pb01(facts, client_cap=p.get("caps.daily_spend_per_client"),
                             account_cap=p.get("caps.daily_spend_per_ad_account"),
                             max_objects=int(p.get("risk.max_objects_per_request") or 0))
        elif playbook_code == "PB-07":
            plan = plan_pb07(facts)
        else:
            plan = plan_pb08(facts)
    mode = "live" if live else "shadow"
    result: dict[str, Any] = {"ok": True, "mode": mode, "playbook_code": playbook_code, "plan": plan,
                              "created": [], "skipped": []}
    if live:
        if playbook_code == "PB-01" and plan["action"] == "pause":
            _pb01_crs(repo, result, tenant_id=tenant_id, client_id=client_id, ad_account_id=ad_account_id, key=key,
                      plan=plan, stores={"kill_switch_store": kill_switch_store, "breaker_store": breaker_store,
                                         "write_gate": write_gate},
                      fresh_facts=fresh_facts, account_timezone=account_timezone, currency=currency, moment=moment,
                      environ=environ, audit_sink=audit_sink)
        elif playbook_code == "PB-07" and plan["action"] in ("freeze", "recovered"):
            result["freeze"] = _pb07_freeze(repo, tenant_id=tenant_id, client_id=client_id, ad_account_id=ad_account_id,
                                            plan=plan, moment=moment, audit_sink=audit_sink)
        elif playbook_code == "PB-08" and plan["action"] == "open_breaker":
            result["breaker"] = _pb08_breaker(breaker_store, tenant_id=tenant_id, ad_account_id=ad_account_id,
                                              plan=plan, moment=moment, environ=environ, audit_sink=audit_sink)
    _audit(f"playbook.{playbook_code.lower()}.{mode}", tenant_id, actor, f"{ad_account_id}:{playbook_code}", None,
           {"run_key": key, "plan": plan, "created": result["created"], "skipped": result["skipped"]}, audit_sink)
    with repo.unit(tenant_id) as unit:
        append_record(unit, client_id=client_id, ad_account_id=ad_account_id, kind=KIND_PLAYBOOK_RUN, actor_id=actor,
                      at=moment, playbook_code=playbook_code, run_key=key, mode=mode,
                      result={k: v for k, v in result.items() if k != "ok"})
    return result


def _pb01_crs(repo: Any, result: dict[str, Any], *, tenant_id: str, client_id: str, ad_account_id: str, key: str,
              plan: Mapping[str, Any], stores: Mapping[str, Any], fresh_facts: Mapping[str, Any] | None,
              account_timezone: str | None, currency: str | None, moment: datetime,
              environ: Mapping[str, str] | None, audit_sink: AuditSink | None) -> None:
    from ptt_meta.change_requests import ChangeItem, ChangeRequestError, create_change_request
    from ptt_meta.cr_server_inputs import run_policy_check_server

    for pause in plan["pauses"]:
        oid = pause["object_id"]
        try:
            created = create_change_request(
                repo, tenant_id=tenant_id, client_id=client_id, submitted_by=_actor("PB-01"), source="playbook",
                idempotency_key=f"playbook:PB-01:{key}:{oid}", items=[ChangeItem(pause["level"], oid, "ACTIVE", "PAUSED")],
                action=_PAUSE_ACTION[pause["level"]], diff={"playbook_code": "PB-01", "field": "status",
                                                             "spend_today": pause["spend_today"]},
                object_level=pause["level"], external_object_id=oid, campaign_id=pause.get("campaign_id"),
                ad_account_id=ad_account_id, currency=currency, account_timezone=account_timezone, environ=environ,
                audit_sink=audit_sink)
        except ChangeRequestError as exc:
            result["skipped"].append({"object_id": oid, "reason": exc.code})
            continue
        cr = created.change_request
        status = cr.status
        if status == "DRAFT":
            checked = run_policy_check_server(repo, tenant_id=tenant_id, cr_id=cr.id, fresh_facts=fresh_facts,
                                              stores=stores, actor_id=_actor("PB-01"), environ=environ, now=moment)
            status = checked.change_request.status
        result["created"].append({"object_id": oid, "cr_id": cr.id, "status": status})


def _pb07_freeze(repo: Any, *, tenant_id: str, client_id: str, ad_account_id: str, plan: Mapping[str, Any],
                 moment: datetime, audit_sink: AuditSink | None) -> dict[str, Any]:
    from ptt_meta.autonomy_promotion import KIND_FREEZE, KIND_UNFREEZE, _audit, append_record, freeze_state, ledger_records

    with repo.unit(tenant_id) as unit:
        current = freeze_state(ledger_records(unit, client_id, ad_account_id))
        if plan["action"] == "freeze":
            if current is not None:
                return {"state": "frozen", "record_id": current["id"], "new": False}
            rec = append_record(unit, client_id=client_id, ad_account_id=ad_account_id, kind=KIND_FREEZE,
                                actor_id=_actor("PB-07"), at=moment, reason=plan["reason"], signals=list(plan["stopped"]))
            _audit("autonomy.frozen", unit.tenant, _actor("PB-07"), ad_account_id, None,
                   {"reason": plan["reason"], "stopped": list(plan["stopped"]), "record_id": rec["id"]}, audit_sink)
            return {"state": "frozen", "record_id": rec["id"], "new": True}
        if current is None:
            return {"state": "not_frozen"}
        rec = append_record(unit, client_id=client_id, ad_account_id=ad_account_id, kind=KIND_UNFREEZE,
                            actor_id=_actor("PB-07"), at=moment, reason="signals_recovered")
        _audit("autonomy.unfrozen", unit.tenant, _actor("PB-07"), ad_account_id, None,
               {"reason": "signals_recovered", "record_id": rec["id"]}, audit_sink)
        return {"state": "unfrozen", "record_id": rec["id"]}


def lift_freeze(repo: Any, *, tenant_id: str, client_id: str, ad_account_id: str, actor_id: str, reason: str,
                now: datetime | None = None, audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """A person (admin_tenant or approver) lifts the PB-07 freeze."""
    from ptt_meta.autonomy_promotion import (
        KIND_UNFREEZE,
        _audit,
        _now,
        _roles,
        append_record,
        freeze_state,
        ledger_records,
    )

    actor = (actor_id or "").strip()
    moment = _now(now)
    with repo.unit(tenant_id) as unit:
        if not actor or not ({"admin_tenant", "approver"} & set(_roles(unit, actor))):
            return {"ok": False, "error": "forbidden"}
        if freeze_state(ledger_records(unit, client_id, ad_account_id)) is None:
            return {"ok": True, "state": "not_frozen"}
        rec = append_record(unit, client_id=client_id, ad_account_id=ad_account_id, kind=KIND_UNFREEZE,
                            actor_id=actor, at=moment, reason=(reason or "").strip() or "manual")
        _audit("autonomy.unfrozen", unit.tenant, actor, ad_account_id, None,
               {"reason": rec["reason"], "record_id": rec["id"]}, audit_sink)
    return {"ok": True, "state": "unfrozen", "record_id": rec["id"]}


def _pb08_breaker(store: Any, *, tenant_id: str, ad_account_id: str, plan: Mapping[str, Any], moment: datetime,
                  environ: Mapping[str, str] | None, audit_sink: AuditSink | None) -> dict[str, Any]:
    from ptt_meta.circuit_breakers import BreakerDisabled, open_breaker

    if store is None:
        return {"opened": False, "error": "breaker_store_missing"}
    try:
        row, changed = open_breaker(store, tenant_id=tenant_id, code=plan["code"], reason=f"PB-08:{plan['reason']}",
                                    actor=_actor("PB-08"), scope="ad_account", scope_id=ad_account_id,
                                    signals={k: v for k, v in plan.items() if k not in ("action",)}, now=moment,
                                    environ=environ, audit_sink=audit_sink)
    except BreakerDisabled:
        return {"opened": False, "error": "breakers_disabled"}
    return {"opened": True, "code": row.breaker_code, "state": row.state, "changed": changed}

