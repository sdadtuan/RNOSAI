"""GĐ3 D10: L2 / L3 promotions per (tenant, client, ad account, action type) and per playbook, without a migration.

Ledger: append-only rows of meta_policies with active = FALSE, scope = 'account', scope_id = the ad account and the
record under document.meta_autonomy. policy_params reads active rows only (LIST_ACTIVE_POLICIES_SQL), so these rows
never change D5 resolution or the D3 snapshot; meta_autonomy_settings / meta_playbooks keep their CHECK L0/L1.
Rows are only ever inserted (never updated or deleted); every promotion, demotion, fact and freeze is also written
to meta_agent_audit_log.

resolve_grant is the only way a level above L1 reaches the Policy Engine (autonomy_grant.GRANT_CTX_KEY). It needs
the L2 flag; L3 also needs the L3 flag. Everything else lowers the level: no grant, breakers / kill switches not
enforced, a kill switch, an open breaker (CB-05 / CB-11 -> L1, CB-04 -> L0, recorded as a demotion), the PB-07
freeze, unknown data age. No model, no Meta call, no notification.
"""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Mapping, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.autonomy_grant import RANK, AutonomyGrant, lower

L2_FLAG = "PTT_META_AGENT_L2_AUTO_ENABLED"
L3_FLAG = "PTT_META_AGENT_L3_PLAYBOOKS_ENABLED"
DOC_KEY = "meta_autonomy"
LEDGER_SCOPE = "account"
SYSTEM_ACTOR = "system:autonomy"

KIND_PENDING = "pending"
KIND_PENDING_CLOSED = "pending_closed"
KIND_PROMOTED = "promoted"
KIND_DEMOTED = "demoted"
KIND_FACT = "fact"
KIND_FREEZE = "freeze"
KIND_UNFREEZE = "unfreeze"
KIND_PLAYBOOK_RUN = "playbook_run"
KINDS = (KIND_PENDING, KIND_PENDING_CLOSED, KIND_PROMOTED, KIND_DEMOTED, KIND_FACT, KIND_FREEZE, KIND_UNFREEZE,
         KIND_PLAYBOOK_RUN)

DEMOTE_ROLES = frozenset({"admin_tenant", "approver", "media_buyer"})
# 4.7.6: PB-01 / PB-07 protect spend or measurement and run without the pre-execute delay.
NO_DELAY_PLAYBOOKS = frozenset({"PB-01", "PB-07"})
# PB-07 freezes automatic optimisation (increase / reallocate / scale); protective actions still run.
FROZEN_CODES = frozenset({"budget_increase", "budget_reallocate", "raise_cap", "scale"})
BREAKER_DOWNGRADE_CODES = {"CB-04": "L0", "CB-05": "L1", "CB-11": "L1"}

LEDGER_SQL = """
SELECT id::text, document -> 'meta_autonomy', created_at
FROM meta_policies
WHERE tenant_id = %(tenant_id)s AND active = FALSE AND scope = 'account' AND scope_id = %(scope_id)s
  AND document ? 'meta_autonomy'
ORDER BY (document -> 'meta_autonomy' ->> 'seq')::int, created_at, id
"""
INSERT_LEDGER_SQL = """
INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, approved_by, active, created_at)
VALUES (%(id)s, %(tenant_id)s, 'account', %(scope_id)s, 0, %(document)s::jsonb, %(approved_by)s::jsonb, FALSE,
        %(created_at)s)
"""
LEDGER_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended(%(key)s, 0))"
SET_AUTONOMY_SQL = """
UPDATE campaign_write_requests
SET autonomy_level = COALESCE(%(level)s, autonomy_level), execute_after = COALESCE(%(execute_after)s, execute_after),
    undo_until = COALESCE(%(undo_until)s, undo_until), updated_at = NOW()
WHERE tenant_id = %(tenant_id)s AND id = %(cr_id)s
"""


def l2_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(L2_FLAG, environ)


def l3_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(L3_FLAG, environ)


def _now(now: datetime | None) -> datetime:
    from ptt_meta.cr_approvals import server_now

    return server_now(now)


def _iso(value: Any) -> Any:
    return value.isoformat() if isinstance(value, datetime) else value


def _parse(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value:
        try:
            parsed = datetime.fromisoformat(value)
        except ValueError:
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


def _audit(action: str, tenant: str, actor: str, object_ref: str, before: Mapping[str, Any] | None,
           after: Mapping[str, Any], sink: AuditSink | None = None) -> None:
    record_audit(AuditEvent(action=action, actor=actor, object_ref=object_ref, tenant_id=tenant,
                            before=dict(before) if before else None, after=dict(after)), sink)


# --- ledger --------------------------------------------------------------------------------------------------------


def ledger_records(unit: Any, client_id: str, ad_account_id: str) -> list[dict[str, Any]]:
    """Records of one (client, ad account), oldest first."""
    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.cr_server_inputs import legacy_rls

    if isinstance(unit, _InMemoryUnit):
        docs = [doc for tenant, doc in unit.store.policies
                if tenant == unit.tenant and not doc.active and doc.scope == LEDGER_SCOPE
                and doc.scope_id == ad_account_id and DOC_KEY in (doc.document or {})]
        out = [dict(doc.document[DOC_KEY]) for doc in docs]
    else:
        legacy_rls(unit.cur, unit.tenant)
        unit.cur.execute(LEDGER_SQL, {"tenant_id": unit.tenant, "scope_id": ad_account_id})
        out = []
        for _id, record, _at in unit.cur.fetchall():
            out.append(dict(json.loads(record) if isinstance(record, str) else record or {}))
    return [r for r in out if r.get("client_id") == client_id]


def append_record(unit: Any, *, client_id: str, ad_account_id: str, kind: str, actor_id: str, at: datetime,
                  **fields: Any) -> dict[str, Any]:
    """Insert one ledger row (never updated). seq orders rows of the same account inside one transaction."""
    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.cr_server_inputs import legacy_rls
    from ptt_meta.policy_params import PolicyDocument

    if kind not in KINDS:
        raise ValueError(f"ledger kind {kind!r}")
    if not isinstance(unit, _InMemoryUnit):
        legacy_rls(unit.cur, unit.tenant)
        unit.cur.execute(LEDGER_LOCK_SQL, {"key": f"meta_autonomy:{unit.tenant}:{ad_account_id}"})
    seq = len(ledger_records(unit, client_id, ad_account_id)) + 1
    record = {"id": str(uuid.uuid4()), "seq": seq, "kind": kind, "at": at.isoformat(), "client_id": client_id,
              "ad_account_id": ad_account_id, "actor_id": actor_id,
              **{k: _iso(v) for k, v in fields.items()}}
    if isinstance(unit, _InMemoryUnit):
        unit.store.policies.append((unit.tenant, PolicyDocument(
            id=record["id"], scope=LEDGER_SCOPE, scope_id=ad_account_id, version=0, document={DOC_KEY: record},
            active=False, created_at=at)))
        return record
    unit.cur.execute(INSERT_LEDGER_SQL, {
        "id": record["id"], "tenant_id": unit.tenant, "scope_id": ad_account_id,
        "document": json.dumps({DOC_KEY: record}, ensure_ascii=False, sort_keys=True, default=str),
        "approved_by": json.dumps(fields.get("approvers")) if fields.get("approvers") else None, "created_at": at,
    })
    return record


def recorded_facts(records: Sequence[Mapping[str, Any]]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for r in records:
        if r.get("kind") == KIND_FACT and r.get("name"):
            out[str(r["name"])] = dict(r)
    return out


def _matches(record: Mapping[str, Any], action_type: str | None, playbook: str | None) -> bool:
    if playbook:
        return record.get("playbook_code") == playbook
    return not record.get("playbook_code") and record.get("action_type") == action_type


def granted(records: Sequence[Mapping[str, Any]], *, action_type: str | None = None, playbook: str | None = None,
            since: datetime | None = None) -> tuple[str, dict[str, Any] | None]:
    """Ledger level of one action type (or playbook): L1 until promoted; the latest promotion / demotion wins and an
    account-wide demotion (no action type, no playbook) lowers every key. Rows older than `since` (start of the
    current meta_autonomy_settings level) no longer count."""
    level, last = "L1", None
    for r in records:
        at = _parse(r.get("at"))
        if since is not None and (at is None or at < since):
            continue
        kind = r.get("kind")
        if kind == KIND_PROMOTED and _matches(r, action_type, playbook):
            level, last = str(r.get("level")), dict(r)
        elif kind == KIND_DEMOTED and (_matches(r, action_type, playbook)
                                       or (not r.get("action_type") and not r.get("playbook_code"))):
            level, last = lower(level, str(r.get("level") or "L1")), dict(r)
    return (level if level in RANK else "L0"), last


def account_at_l2(records: Sequence[Mapping[str, Any]], since: datetime | None = None) -> tuple[bool, datetime | None]:
    """(some action type of the account is at L2 or above now, when the oldest of those promotions happened)."""
    types = {r.get("action_type") for r in records if r.get("kind") == KIND_PROMOTED and r.get("action_type")
             and not r.get("playbook_code")}
    starts = []
    for action_type in types:
        level, rec = granted(records, action_type=action_type, since=since)
        if RANK.get(level, 0) >= 2 and rec is not None:
            starts.append(_parse(rec.get("at")))
    starts = [s for s in starts if s is not None]
    return bool(starts), (min(starts) if starts else None)


def freeze_state(records: Sequence[Mapping[str, Any]]) -> dict[str, Any] | None:
    """The PB-07 freeze in force (latest freeze not followed by an unfreeze), or None."""
    state = None
    for r in records:
        if r.get("kind") == KIND_FREEZE:
            state = dict(r)
        elif r.get("kind") == KIND_UNFREEZE:
            state = None
    return state


def _roles(unit: Any, actor: str) -> list[str]:
    from ptt_meta.cr_approvals import _ops

    return list(_ops(unit).roles(actor))


# --- request / confirm / demote ------------------------------------------------------------------------------------


def _pending(records: Sequence[Mapping[str, Any]], pending_id: str) -> tuple[dict[str, Any] | None, bool]:
    found, closed = None, False
    for r in records:
        if r.get("kind") == KIND_PENDING and r.get("id") == pending_id:
            found = dict(r)
        elif r.get("pending_id") == pending_id and r.get("kind") in (KIND_PENDING_CLOSED, KIND_PROMOTED):
            closed = True
    return found, closed


def _pending_expired(created: datetime | None, now: datetime) -> bool:
    from ptt_meta.policy_params import policy_param

    hours = policy_param("risk.approval_sla_hours").value
    limit = hours.get("R4") if isinstance(hours, dict) else None
    if created is None or limit is None:
        return True
    return now > created + timedelta(hours=int(limit))


def request_promotion(repo: Any, *, tenant_id: str, client_id: str, ad_account_id: str, action_type: str,
                      actor_id: str, now: datetime | None = None, environ: Mapping[str, str] | None = None,
                      audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """First of two people (Admin or Approver) asks for L2 on one action type. Every 9.3 condition except the
    two-person approval must pass now; the request waits for the other role (C7 pending, R4 SLA)."""
    from ptt_meta.cr_approvals import ROLE_ADMIN, ROLE_APPROVER
    from ptt_meta.l2_gate import l2_gate_from_facts, load_l2_gate_facts

    if not l2_enabled(environ):
        return {"ok": False, "error": "gd2_level_closed"}
    actor = (actor_id or "").strip()
    moment = _now(now)
    with repo.unit(tenant_id) as unit:
        roles = _roles(unit, actor)
        if not actor or not ({ROLE_ADMIN, ROLE_APPROVER} & set(roles)):
            return {"ok": False, "error": "admin_or_approver_required"}
        facts = load_l2_gate_facts(unit, client_id=client_id, ad_account_id=ad_account_id, action_type=action_type,
                                   now=moment, environ=environ)
        gate = l2_gate_from_facts(facts, now=moment, environ=environ)
        if not gate.passed_except("two_person_approval"):
            _audit("autonomy.promotion_refused", unit.tenant, actor, f"{ad_account_id}:{action_type}", None,
                   {"stage": "request", "reasons": gate.reasons()}, audit_sink)
            return {"ok": False, "error": "l2_gate_failed", "gate": gate.as_dict(), "reasons": gate.reasons()}
        records = ledger_records(unit, client_id, ad_account_id)
        current, _ = granted(records, action_type=action_type, since=facts.l1_since)
        record = append_record(unit, client_id=client_id, ad_account_id=ad_account_id, kind=KIND_PENDING,
                               actor_id=actor, at=moment, action_type=action_type, level="L2", roles=roles,
                               from_level=current, gate=gate.as_dict())
        _audit("autonomy.promotion_requested", unit.tenant, actor, f"{ad_account_id}:{action_type}",
               {"level": current}, {"pending_id": record["id"], "level": "L2"}, audit_sink)
    return {"ok": True, "applied": False, "pending_id": record["id"], "level": current}


def confirm_promotion(repo: Any, *, tenant_id: str, client_id: str, ad_account_id: str, pending_id: str,
                      actor_id: str, now: datetime | None = None, environ: Mapping[str, str] | None = None,
                      audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """Second person, the other role of the Admin + Approver pair, confirms. The gate is checked again in full."""
    from ptt_meta.l2_gate import l2_gate_from_facts, load_l2_gate_facts

    if not l2_enabled(environ):
        return {"ok": False, "error": "gd2_level_closed"}
    actor = (actor_id or "").strip()
    moment = _now(now)
    with repo.unit(tenant_id) as unit:
        records = ledger_records(unit, client_id, ad_account_id)
        pending, closed = _pending(records, pending_id)
        if pending is None or closed:
            return {"ok": False, "error": "pending_missing"}
        if actor == pending.get("actor_id"):
            return {"ok": False, "error": "self_confirm_forbidden"}
        action_type = str(pending["action_type"])
        if _pending_expired(_parse(pending.get("at")), moment):
            append_record(unit, client_id=client_id, ad_account_id=ad_account_id, kind=KIND_PENDING_CLOSED,
                          actor_id=actor, at=moment, pending_id=pending_id, action_type=action_type, reason="expired")
            return {"ok": False, "error": "pending_expired"}
        facts = load_l2_gate_facts(unit, client_id=client_id, ad_account_id=ad_account_id, action_type=action_type,
                                   now=moment, environ=environ)
        current, _ = granted(records, action_type=action_type, since=facts.l1_since)
        if current != pending.get("from_level"):
            return {"ok": False, "error": "pending_stale"}
        approvers = [(str(pending["actor_id"]), list(_roles(unit, str(pending["actor_id"])))),
                     (actor, _roles(unit, actor))]
        gate = l2_gate_from_facts(facts, now=moment, environ=environ, approvers=approvers)
        if not gate.passed:
            _audit("autonomy.promotion_refused", unit.tenant, actor, f"{ad_account_id}:{action_type}", None,
                   {"stage": "confirm", "pending_id": pending_id, "reasons": gate.reasons()}, audit_sink)
            return {"ok": False, "error": "l2_gate_failed", "gate": gate.as_dict(), "reasons": gate.reasons()}
        record = append_record(unit, client_id=client_id, ad_account_id=ad_account_id, kind=KIND_PROMOTED,
                               actor_id=actor, at=moment, action_type=action_type, level="L2", pending_id=pending_id,
                               approvers=[a for a, _ in approvers], gate=gate.as_dict())
        _audit("autonomy.promoted", unit.tenant, actor, f"{ad_account_id}:{action_type}", {"level": current},
               {"level": "L2", "record_id": record["id"], "approvers": [a for a, _ in approvers]}, audit_sink)
    return {"ok": True, "applied": True, "level": "L2", "record_id": record["id"]}


def demote_in_unit(unit: Any, *, client_id: str, ad_account_id: str, level: str, actor_id: str, reason: str,
                   at: datetime, action_type: str | None = None, playbook_code: str | None = None,
                   audit_sink: AuditSink | None = None) -> dict[str, Any]:
    record = append_record(unit, client_id=client_id, ad_account_id=ad_account_id, kind=KIND_DEMOTED,
                           actor_id=actor_id, at=at, action_type=action_type, playbook_code=playbook_code,
                           level=level, reason=reason)
    _audit("autonomy.demoted", unit.tenant, actor_id, f"{ad_account_id}:{playbook_code or action_type or '*'}", None,
           {"level": level, "reason": reason, "record_id": record["id"]}, audit_sink)
    return record


def demote(repo: Any, *, tenant_id: str, client_id: str, ad_account_id: str, actor_id: str, reason: str,
           level: str = "L1", action_type: str | None = None, playbook_code: str | None = None,
           now: datetime | None = None, audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """Lowering applies at once and needs one person (admin_tenant, approver or media_buyer); no flag needed, so it
    also works while L2 is switched off. No action type and no playbook = the whole ad account."""
    if level not in ("L0", "L1"):
        return {"ok": False, "error": "level_unknown"}
    actor = (actor_id or "").strip()
    moment = _now(now)
    with repo.unit(tenant_id) as unit:
        if not actor or not (DEMOTE_ROLES & set(_roles(unit, actor))):
            return {"ok": False, "error": "forbidden"}
        record = demote_in_unit(unit, client_id=client_id, ad_account_id=ad_account_id, level=level, actor_id=actor,
                                reason=(reason or "").strip() or "manual", at=moment, action_type=action_type,
                                playbook_code=playbook_code, audit_sink=audit_sink)
    return {"ok": True, "applied": True, "level": level, "record_id": record["id"]}


def record_fact(repo: Any, *, tenant_id: str, client_id: str, ad_account_id: str, name: str, passed: bool,
                actor_id: str, detail: Mapping[str, Any] | None = None, playbook_code: str | None = None,
                now: datetime | None = None, environ: Mapping[str, str] | None = None,
                audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """An admin_tenant records an input fact the system cannot observe (kill switch + rollback test on a test ad
    account, playbook trial on a test ad account). Needs the L2 flag."""
    from ptt_meta.cr_approvals import ROLE_ADMIN

    if not l2_enabled(environ):
        return {"ok": False, "error": "gd2_level_closed"}
    actor = (actor_id or "").strip()
    moment = _now(now)
    with repo.unit(tenant_id) as unit:
        if not actor or ROLE_ADMIN not in _roles(unit, actor):
            return {"ok": False, "error": "admin_required"}
        record = append_record(unit, client_id=client_id, ad_account_id=ad_account_id, kind=KIND_FACT,
                               actor_id=actor, at=moment, name=name, passed=bool(passed),
                               playbook_code=playbook_code, detail=dict(detail or {}))
        _audit("autonomy.fact_recorded", unit.tenant, actor, f"{ad_account_id}:{name}", None,
               {"name": name, "passed": bool(passed), "record_id": record["id"]}, audit_sink)
    return {"ok": True, "record_id": record["id"]}


# --- grant for the Policy Engine -----------------------------------------------------------------------------------


def _breaker_downgrade(ctx: Mapping[str, Any], action: Mapping[str, Any],
                       environ: Mapping[str, str] | None) -> tuple[str | None, list[str]]:
    from ptt_meta.circuit_breakers import evaluate_breakers

    decision = evaluate_breakers(
        {"tenant_id": ctx.get("tenant_id"), "ad_account_id": ctx.get("ad_account_id"),
         "object_id": ctx.get("object_id") or action.get("object_id"), "object_ids": ctx.get("object_ids") or (),
         "campaign_id": ctx.get("campaign_id"), "action": action.get("code"),
         "source": str(ctx.get("source") or "agent")},
        store=ctx.get("breaker_store"), environ=environ)
    if decision.reason_code and not decision.breaker_codes and decision.blocked:
        return "L1", [str(decision.reason_code)]
    seen = set(decision.breaker_codes) | set(decision.approval_codes)
    codes = sorted(c for c in seen if c in BREAKER_DOWNGRADE_CODES)
    if decision.downgrade in RANK and not codes:
        codes = [f"downgrade_{decision.downgrade}"]
    level = None
    for code in codes:
        cap = BREAKER_DOWNGRADE_CODES.get(code, "L1")
        level = cap if level is None else lower(level, cap)
    if decision.downgrade in RANK:
        level = decision.downgrade if level is None else lower(level, decision.downgrade)
    return level, codes


def _kill_switch_blocked(ctx: Mapping[str, Any], action: Mapping[str, Any], environ: Mapping[str, str] | None) -> str | None:
    from ptt_meta.kill_switches import evaluate_kill_switches

    decision = evaluate_kill_switches(
        {"tenant_id": ctx.get("tenant_id"), "client_id": ctx.get("client_id"), "ad_account_id": ctx.get("ad_account_id"),
         "playbook_code": ctx.get("playbook_code") or action.get("playbook_code"),
         "object_id": ctx.get("object_id") or action.get("object_id"), "object_ids": ctx.get("object_ids") or (),
         "source": str(ctx.get("source") or "agent"), "campaign_id": ctx.get("campaign_id")},
        store=ctx.get("kill_switch_store"), environ=environ)
    return (decision.level or decision.reason_code or "unknown") if decision.blocked else None


def _breaker_demote(unit: Any, client: str, account: str, code: str, playbook: str | None, since: datetime | None, *,
                    level: str, reason: str, now: datetime, audit_sink: AuditSink | None) -> dict[str, Any] | None:
    """Write the breaker demotion once: take the ledger lock first, read the ledger again and demote only while the
    ledger level of this key is still L2 or above (two CR transactions may both have read the old level)."""
    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.cr_server_inputs import legacy_rls

    if not isinstance(unit, _InMemoryUnit):
        legacy_rls(unit.cur, unit.tenant)
        unit.cur.execute(LEDGER_LOCK_SQL, {"key": f"meta_autonomy:{unit.tenant}:{account}"})
    records = ledger_records(unit, client, account)
    current, _ = granted(records, action_type=code, since=since)
    if playbook:
        pb_level, _ = granted(records, playbook=playbook, since=since)
        current = pb_level if RANK.get(pb_level, 0) > RANK.get(current, 0) else current
    if RANK.get(current, 0) < 2:
        return None
    return demote_in_unit(unit, client_id=client, ad_account_id=account, level=level, actor_id=SYSTEM_ACTOR,
                          reason=reason, at=now, audit_sink=audit_sink)


def resolve_grant(unit: Any, row: Mapping[str, Any], action: Mapping[str, Any], ctx: Mapping[str, Any], *,
                  environ: Mapping[str, str] | None, now: datetime, params: Any = None,
                  audit_sink: AuditSink | None = None) -> AutonomyGrant | None:
    """Server-side grant for one CR, read in the CR's transaction. None with the L2 flag off (D9 behaviour)."""
    from ptt_meta.circuit_breakers import breakers_enabled
    from ptt_meta.kill_switches import kill_switch_enabled
    from ptt_meta.l2_gate import base_level

    if not l2_enabled(environ):
        return None
    tenant = unit.tenant
    client = str(row.get("client_id") or "")
    account = str(row.get("external_account_id") or "")
    code = str(action.get("code") or "")
    playbook = str(action.get("playbook_code") or ctx.get("playbook_code") or "") or None
    reasons: list[str] = []
    base, since = base_level(unit, client, account) if client and account else (None, None)
    records = ledger_records(unit, client, account) if client and account else []
    if base is None:
        level, record = "L1", None
        reasons.append("autonomy_setting_missing")
    else:
        level, record = granted(records, action_type=code, since=since)
        if playbook:
            pb_level, pb_record = granted(records, playbook=playbook, since=since)
            on_l2, _ = account_at_l2(records, since)
            if pb_level == "L3" and l3_enabled(environ) and on_l2:
                level, record = "L3", pb_record
            elif pb_level == "L3":
                reasons.append("l3_needs_flag_and_l2_account")
        if level == "L3" and not playbook:
            level = "L2"
        if base != "L1":
            level = lower(level, base)
            reasons.append(f"autonomy_setting:{base}")
    granted_level = level
    if RANK.get(level, 0) >= 2:
        for key, value in (("autonomy.pre_execute_delay_minutes", _param(params, "autonomy.pre_execute_delay_minutes")),
                           ("autonomy.undo_window_hours", _param(params, "autonomy.undo_window_hours"))):
            if value is None:
                level = "L1"
                reasons.append(f"threshold_unset:{key}")
        if not kill_switch_enabled(environ) or not breakers_enabled(environ):
            level = "L1"
            reasons.append("kill_switch_and_breakers_must_be_enforced")
        if ctx.get("data_age_minutes") is None:
            level = "L1"
            reasons.append("data_age_unknown")
    killed = _kill_switch_blocked(ctx, action, environ)
    if killed:
        level = "L0"
        reasons.append(f"kill_switch:{killed}")
    downgrade, codes = _breaker_downgrade(ctx, action, environ)
    if downgrade is not None:
        level = lower(level, downgrade)
        reasons.append("breaker:" + ",".join(codes or ["state"]))
        if RANK.get(granted_level, 0) >= 2 and codes:
            _breaker_demote(unit, client, account, code, playbook, since, level=lower("L1", downgrade),
                            reason="breaker:" + ",".join(codes), now=now, audit_sink=audit_sink)
    if code in FROZEN_CODES and freeze_state(records) is not None:
        level = lower(level, "L1")
        reasons.append("pb07_freeze")
    return AutonomyGrant(tenant_id=tenant, client_id=client or None, ad_account_id=account or None, action_type=code,
                         level=level, playbook_code=playbook, record_id=(record or {}).get("id"),
                         reasons=tuple(reasons))


def _param(params: Any, key: str) -> Any:
    if params is None:
        from ptt_meta.policy_params import policy_param

        return policy_param(key).value
    getter = getattr(params, "get", None)
    return getter(key) if getter else None


# --- auto-applied CR: delay, marker, re-check, undo ------------------------------------------------------------------


def autonomy_info(row: Mapping[str, Any]) -> dict[str, Any]:
    meta = row.get("meta_response") or {}
    if isinstance(meta, str):
        try:
            meta = json.loads(meta)
        except ValueError:
            meta = {}
    value = meta.get("autonomy") if isinstance(meta, Mapping) else None
    return dict(value) if isinstance(value, Mapping) else {}


def is_auto_applied(row: Mapping[str, Any]) -> bool:
    return autonomy_info(row).get("auto_applied") is True


def _set_columns(unit: Any, cr_id: str, *, level: str | None = None, execute_after: datetime | None = None,
                 undo_until: datetime | None = None) -> None:
    from ptt_meta.change_requests import _InMemoryUnit
    from ptt_meta.cr_server_inputs import legacy_rls

    if isinstance(unit, _InMemoryUnit):
        row = unit.store.rows[(unit.tenant, cr_id)]
        for key, value in (("autonomy_level", level), ("execute_after", execute_after), ("undo_until", undo_until)):
            if value is not None:
                row[key] = value
        return
    legacy_rls(unit.cur, unit.tenant)
    unit.cur.execute(SET_AUTONOMY_SQL, {"tenant_id": unit.tenant, "cr_id": cr_id, "level": level,
                                        "execute_after": execute_after, "undo_until": undo_until})


def mark_auto_scheduled(unit: Any, cr_id: str, result: Mapping[str, Any], grant: AutonomyGrant, *, params: Any,
                        now: datetime, playbook_code: str | None, audit_sink: AuditSink | None = None) -> dict[str, Any]:
    """ALLOW_AUTO at create: SCHEDULED without signatures, execute_after = now + delay (PB-01 / PB-07: 0),
    autonomy_level and meta_response.autonomy written in the same transaction."""
    from ptt_meta.cr_server_inputs import merge_meta_response

    delay = 0 if playbook_code in NO_DELAY_PLAYBOOKS else int(_param(params, "autonomy.pre_execute_delay_minutes"))
    undo_hours = int(_param(params, "autonomy.undo_window_hours"))
    execute_after = now + timedelta(minutes=delay)
    level = str(result.get("applied_level") or grant.level)
    info = {"auto_applied": True, "level": level, "action_type": grant.action_type, "playbook_code": playbook_code,
            "grant_record_id": grant.record_id, "scheduled_at": now.isoformat(), "delay_minutes": delay,
            "execute_after": execute_after.isoformat(), "undo_window_hours": undo_hours,
            "decision_code": result.get("decision_code")}
    _set_columns(unit, cr_id, level=level, execute_after=execute_after)
    merge_meta_response(unit, cr_id, {"autonomy": info})
    _audit("change_request.auto_scheduled", unit.tenant, SYSTEM_ACTOR, cr_id, {"status": "POLICY_CHECK"},
           {"status": "SCHEDULED", "autonomy_level": level, "execute_after": execute_after.isoformat(),
            "delay_minutes": delay}, audit_sink)
    return info


def auto_recheck(row: Mapping[str, Any], result: Mapping[str, Any]) -> str | None:
    """pre_execute of an auto-applied CR: the level must still be L2+ and the change still auto-eligible, otherwise
    the CR is held (nobody approved it)."""
    if not is_auto_applied(row):
        return None
    if RANK.get(str(result.get("applied_level") or "L0"), 0) < 2:
        return "autonomy_level_dropped"
    if result.get("auto_eligible") is not True:
        return "auto_not_eligible"
    return None


def set_undo_window(unit: Any, cr_id: str, row: Mapping[str, Any], executed_at: datetime) -> datetime | None:
    """undo_until = executed_at + autonomy.undo_window_hours for an auto-applied CR (4.7.6)."""
    from ptt_meta.cr_server_inputs import merge_meta_response

    info = autonomy_info(row)
    if info.get("auto_applied") is not True or info.get("undo_window_hours") is None:
        return None
    until = executed_at + timedelta(hours=int(info["undo_window_hours"]))
    _set_columns(unit, cr_id, undo_until=until)
    merge_meta_response(unit, cr_id, {"autonomy": {**info, "undo_until": until.isoformat()}})
    return until


class AutonomyHook:
    """Passed by run_policy_check_server to run_policy_check: adds the server grant before the evaluation and marks
    an ALLOW_AUTO CR after the transitions, inside the same tenant transaction."""

    def __init__(self, *, environ: Mapping[str, str] | None, now: datetime, audit_sink: AuditSink | None = None):
        self.environ = environ
        self.now = now
        self.audit_sink = audit_sink
        self.grant: AutonomyGrant | None = None

    def prepare(self, unit: Any, row: Mapping[str, Any], action: Mapping[str, Any], ctx: dict[str, Any],
                params: Any) -> None:
        from ptt_meta.autonomy_grant import GRANT_CTX_KEY

        self.grant = resolve_grant(unit, row, action, ctx, environ=self.environ, now=self.now, params=params,
                                   audit_sink=self.audit_sink)
        if self.grant is not None:
            ctx[GRANT_CTX_KEY] = self.grant

    def finish(self, unit: Any, cr_id: str, result: Mapping[str, Any], final_status: str, params: Any,
               playbook_code: str | None) -> None:
        if self.grant is None or result.get("decision") != "ALLOW_AUTO" or final_status != "SCHEDULED":
            return
        mark_auto_scheduled(unit, cr_id, result, self.grant, params=params, now=self.now, playbook_code=playbook_code,
                            audit_sink=self.audit_sink)
