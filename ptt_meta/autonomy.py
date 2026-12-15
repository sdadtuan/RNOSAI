"""L0/L1 autonomy, playbook limits, and object pins. L2 and L3 are not opened.

A change that tightens protection applies at once. A change that loosens it
needs two different people, an Admin and an Approver. The actor is taken
from the session when one is present. Pins that cannot be read are unknown,
not empty.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Any
from uuid import uuid4

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, record_audit
from ptt_meta.policy_params import basis_points, policy_param

FLAG = "PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED"
OPEN_LEVELS = ("L0", "L1")
RANK = {"L0": 0, "L1": 1}
CAP_MANAGE = "meta_agent_autonomy:manage"
CAP_LOWER = "meta_agent_autonomy:lower"
CAP_PIN = "meta_agent_pin:write"
PLATFORM_CAP_BP = basis_points(10)


@dataclass(frozen=True)
class ActorSession:
    tenant_id: str
    client_id: str
    actor_id: str
    role: str
    caps: tuple[str, ...]


@dataclass(frozen=True)
class PinState:
    state: str
    ids: frozenset[str]
    reason: str | None = None


class AutonomyStore:
    def __init__(self) -> None:
        self.levels: dict[tuple[str, str, str], str] = {}
        self.history: list[dict[str, Any]] = []
        self.playbooks: dict[tuple[str, str, str], dict[str, Any]] = {}
        self.pins: list[dict[str, Any]] = []
        self.pending: dict[str, dict[str, Any]] = {}
        self.caps: dict[str, int] = {}
        self.write_requests: list[dict[str, Any]] = []
        self.level_error: bool = False
        self.pin_error: bool = False


def autonomy_enabled() -> bool:
    return flag_enabled(FLAG)


def effective_level(
    store: AutonomyStore,
    *,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    playbook_code: str | None = None,
    data_fresh: bool = True,
    session: ActorSession | None = None,
) -> str:
    if session is not None and session.tenant_id != tenant_id:
        return "L0"
    if not autonomy_enabled() or not data_fresh:
        return "L0"
    try:
        if store.level_error:
            raise RuntimeError("level_read_failed")
        system = str(policy_param("autonomy.max_level").value or "L0")
        stored = store.levels.get((tenant_id, client_id, ad_account_id), "L0")
        chosen = _lower(system, stored)
        if playbook_code:
            row = store.playbooks.get((tenant_id, client_id, playbook_code))
            if row and row.get("max_level"):
                chosen = _lower(chosen, str(row["max_level"]))
        return chosen if chosen in OPEN_LEVELS else "L0"
    except Exception:
        return "L0"


def request_level(
    store: AutonomyStore,
    *,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    level: str,
    session: ActorSession,
    kpi_set: bool = False,
    data_fresh: bool = False,
    onboarding_audit_done: bool = False,
    now: datetime | None = None,
    notify_store: Any | None = None,
) -> dict[str, Any]:
    denied = _scope(session, tenant_id, client_id)
    if denied:
        return denied
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled", "level": "L0"}
    if level in {"L2", "L3"}:
        return {"ok": False, "error": "gd2_level_closed"}
    if level not in OPEN_LEVELS:
        return {"ok": False, "error": "level_unknown"}
    current = store.levels.get((tenant_id, client_id, ad_account_id), "L0")
    if RANK[level] < RANK[current]:
        if not _has(session, CAP_LOWER) and not _has(session, CAP_MANAGE):
            return {"ok": False, "error": "forbidden"}
        store.levels[(tenant_id, client_id, ad_account_id)] = level
        _remember(store, tenant_id, client_id, ad_account_id, current, level, session.actor_id)
        _audit("autonomy.level.lower", session, tenant_id, ad_account_id, {"level": current}, {"level": level})
        _notify_lower(session, tenant_id, now, notify_store)
        return {"ok": True, "applied": True, "level": level}
    if RANK[level] == RANK[current]:
        return {"ok": True, "applied": True, "level": level}
    if not _has(session, CAP_MANAGE) or session.role != "admin":
        return {"ok": False, "error": "admin_required"}
    if not (kpi_set and data_fresh and onboarding_audit_done):
        return {"ok": False, "error": "l1_conditions_missing"}
    moment = now or datetime.now(timezone.utc)
    pending_id = str(uuid4())
    store.pending[pending_id] = {
        "kind": "level",
        "tenant_id": tenant_id,
        "client_id": client_id,
        "ad_account_id": ad_account_id,
        "level": level,
        "base_level": current,
        "actor_id": session.actor_id,
        "role": session.role,
        "created_at": moment,
    }
    _audit("autonomy.pending.create", session, tenant_id, pending_id, {"level": current}, {"level": level})
    return {"ok": True, "applied": False, "pending_id": pending_id, "level": current}


def confirm_level(
    store: AutonomyStore,
    pending_id: str,
    *,
    session: ActorSession,
    kpi_set: bool = False,
    data_fresh: bool = False,
    onboarding_audit_done: bool = False,
    now: datetime | None = None,
) -> dict[str, Any]:
    pending = store.pending.get(pending_id)
    if pending is None or pending.get("kind") != "level":
        return {"ok": False, "error": "pending_missing"}
    denied = _scope(session, pending["tenant_id"], pending["client_id"])
    if denied:
        return denied
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled"}
    if not _r4_pair(pending["actor_id"], pending["role"], session.actor_id, session.role):
        return {"ok": False, "error": "r4_two_people_required"}
    if not _has(session, CAP_MANAGE):
        return {"ok": False, "error": "forbidden"}
    key = (pending["tenant_id"], pending["client_id"], pending["ad_account_id"])
    current = store.levels.get(key, "L0")
    if current != pending["base_level"]:
        return {"ok": False, "error": "pending_stale"}
    if not (kpi_set and data_fresh and onboarding_audit_done):
        return {"ok": False, "error": "l1_conditions_missing"}
    moment = now or datetime.now(timezone.utc)
    if _pending_expired(pending["created_at"], moment):
        return {"ok": False, "error": "pending_expired"}
    store.levels[key] = pending["level"]
    _remember(store, pending["tenant_id"], pending["client_id"], pending["ad_account_id"], current, pending["level"], pending["actor_id"])
    _audit("autonomy.pending.confirm", session, pending["tenant_id"], pending_id, {"level": current}, {"level": pending["level"]})
    del store.pending[pending_id]
    return {"ok": True, "applied": True, "level": pending["level"]}


def cancel_pending(store: AutonomyStore, pending_id: str, *, session: ActorSession) -> dict[str, Any]:
    pending = store.pending.get(pending_id)
    if pending is None:
        return {"ok": False, "error": "pending_missing"}
    denied = _scope(session, pending["tenant_id"], pending["client_id"])
    if denied:
        return denied
    if session.actor_id != pending["actor_id"]:
        return {"ok": False, "error": "forbidden"}
    del store.pending[pending_id]
    _audit("autonomy.pending.cancel", session, pending["tenant_id"], pending_id, {"level": pending["base_level"]}, None)
    return {"ok": True}


def set_auto_cap(
    store: AutonomyStore,
    *,
    tenant_id: str,
    pct: Any,
    session: ActorSession,
    now: datetime | None = None,
) -> dict[str, Any]:
    denied = _scope(session, tenant_id, session.client_id)
    if denied:
        return denied
    parsed = _parse_pct(pct)
    if parsed.get("error"):
        return {"ok": False, "error": "invalid_pct", "status": 422}
    requested = int(parsed["bp"])
    if requested > PLATFORM_CAP_BP:
        return {"ok": False, "error": "platform_cap", "status": 422, "note": "Tenant không được đặt trần tự áp dụng trên 10%."}
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled"}
    current = store.caps.get(tenant_id, PLATFORM_CAP_BP)
    if requested > current:
        if not _has(session, CAP_MANAGE) or session.role != "admin":
            return {"ok": False, "error": "admin_required"}
        pending_id = str(uuid4())
        store.pending[pending_id] = {
            "kind": "cap",
            "tenant_id": tenant_id,
            "client_id": session.client_id,
            "base_bp": current,
            "bp": requested,
            "actor_id": session.actor_id,
            "role": session.role,
            "created_at": now or datetime.now(timezone.utc),
        }
        _audit("autonomy.cap.pending", session, tenant_id, pending_id, {"bp": current}, {"bp": requested})
        return {"ok": True, "applied": False, "pending_id": pending_id}
    if not _has(session, CAP_LOWER) and not _has(session, CAP_MANAGE):
        return {"ok": False, "error": "forbidden"}
    store.caps[tenant_id] = requested
    _audit("autonomy.cap.lower", session, tenant_id, tenant_id, {"bp": current}, {"bp": requested})
    return {"ok": True, "applied": True, "bp": requested}


def confirm_cap(store: AutonomyStore, pending_id: str, *, session: ActorSession, now: datetime | None = None) -> dict[str, Any]:
    pending = store.pending.get(pending_id)
    if pending is None or pending.get("kind") != "cap":
        return {"ok": False, "error": "pending_missing"}
    denied = _scope(session, pending["tenant_id"], pending["client_id"])
    if denied:
        return denied
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled"}
    if not _r4_pair(pending["actor_id"], pending["role"], session.actor_id, session.role):
        return {"ok": False, "error": "r4_two_people_required"}
    if store.caps.get(pending["tenant_id"], PLATFORM_CAP_BP) != pending["base_bp"]:
        return {"ok": False, "error": "pending_stale"}
    if int(pending["bp"]) > PLATFORM_CAP_BP:
        return {"ok": False, "error": "platform_cap", "status": 422}
    store.caps[pending["tenant_id"]] = int(pending["bp"])
    _audit("autonomy.cap.confirm", session, pending["tenant_id"], pending_id, {"bp": pending["base_bp"]}, {"bp": pending["bp"]})
    del store.pending[pending_id]
    return {"ok": True, "applied": True, "bp": pending["bp"]}


def configure_playbook(
    store: AutonomyStore,
    *,
    tenant_id: str,
    client_id: str,
    playbook_code: str,
    enabled: bool,
    max_level: str,
    session: ActorSession,
    now: datetime | None = None,
) -> dict[str, Any]:
    denied = _scope(session, tenant_id, client_id)
    if denied:
        return denied
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled"}
    if max_level in {"L2", "L3"} or max_level not in OPEN_LEVELS:
        return {"ok": False, "error": "gd2_level_closed"}
    current = store.playbooks.get((tenant_id, client_id, playbook_code), {"enabled": False, "max_level": "L0"})
    loosening = (enabled and not current["enabled"]) or RANK[max_level] > RANK[str(current["max_level"])]
    if loosening:
        if not _has(session, CAP_MANAGE) or session.role != "admin":
            return {"ok": False, "error": "admin_required"}
        pending_id = str(uuid4())
        store.pending[pending_id] = {
            "kind": "playbook",
            "tenant_id": tenant_id,
            "client_id": client_id,
            "playbook_code": playbook_code,
            "enabled": enabled,
            "max_level": max_level,
            "base": dict(current),
            "actor_id": session.actor_id,
            "role": session.role,
            "created_at": now or datetime.now(timezone.utc),
        }
        _audit("autonomy.playbook.pending", session, tenant_id, playbook_code, current, {"enabled": enabled, "max_level": max_level})
        return {"ok": True, "applied": False, "pending_id": pending_id}
    if not _has(session, CAP_LOWER) and not _has(session, CAP_MANAGE):
        return {"ok": False, "error": "forbidden"}
    store.playbooks[(tenant_id, client_id, playbook_code)] = {"enabled": enabled, "max_level": max_level}
    _audit("autonomy.playbook.lower", session, tenant_id, playbook_code, current, {"enabled": enabled, "max_level": max_level})
    return {"ok": True, "applied": True, "max_level": max_level}


def confirm_playbook(store: AutonomyStore, pending_id: str, *, session: ActorSession) -> dict[str, Any]:
    pending = store.pending.get(pending_id)
    if pending is None or pending.get("kind") != "playbook":
        return {"ok": False, "error": "pending_missing"}
    denied = _scope(session, pending["tenant_id"], pending["client_id"])
    if denied:
        return denied
    if not autonomy_enabled() or not _r4_pair(pending["actor_id"], pending["role"], session.actor_id, session.role):
        return {"ok": False, "error": "r4_two_people_required" if autonomy_enabled() else "autonomy_disabled"}
    key = (pending["tenant_id"], pending["client_id"], pending["playbook_code"])
    current = store.playbooks.get(key, {"enabled": False, "max_level": "L0"})
    if current != pending["base"]:
        return {"ok": False, "error": "pending_stale"}
    stored = {"enabled": pending["enabled"], "max_level": pending["max_level"]}
    store.playbooks[key] = stored
    _audit("autonomy.playbook.confirm", session, pending["tenant_id"], pending["playbook_code"], current, stored)
    del store.pending[pending_id]
    return {"ok": True, "applied": True}


def add_pin(
    store: AutonomyStore,
    *,
    tenant_id: str,
    client_id: str,
    object_id: str,
    session: ActorSession,
    until: datetime | None = None,
) -> dict[str, Any]:
    denied = _scope(session, tenant_id, client_id)
    if denied:
        return denied
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled"}
    if not _has(session, CAP_PIN):
        return {"ok": False, "error": "forbidden"}
    store.pins.append(
        {
            "tenant_id": tenant_id,
            "client_id": client_id,
            "object_id": object_id,
            "actor_id": session.actor_id,
            "until": until,
        }
    )
    _audit("autonomy.pin.add", session, tenant_id, object_id, None, {"until": None if until is None else until.isoformat()})
    return {"ok": True}


def remove_pin(
    store: AutonomyStore,
    *,
    tenant_id: str,
    client_id: str,
    object_id: str,
    session: ActorSession,
) -> dict[str, Any]:
    denied = _scope(session, tenant_id, client_id)
    if denied:
        return denied
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled"}
    if session.role not in {"admin", "approver"} or not _has(session, CAP_MANAGE):
        return {"ok": False, "error": "forbidden"}
    before = len(store.pins)
    store.pins = [
        row
        for row in store.pins
        if not (row["tenant_id"] == tenant_id and row["client_id"] == client_id and row["object_id"] == object_id)
    ]
    if len(store.pins) == before:
        return {"ok": False, "error": "pin_missing"}
    _audit("autonomy.pin.remove", session, tenant_id, object_id, {"object_id": object_id}, None)
    return {"ok": True}


def read_pin_state(
    tenant_id: str,
    client_id: str | None = None,
    *,
    store: AutonomyStore | None = None,
    now: datetime | None = None,
    session: ActorSession | None = None,
) -> PinState:
    if session is not None and session.tenant_id != tenant_id:
        return PinState("unknown", frozenset(), "pin_state_unknown")
    if not client_id or store is None:
        return PinState("unknown", frozenset(), "pin_state_unknown")
    try:
        if store.pin_error:
            raise RuntimeError("pin_read_failed")
        moment = now or datetime.now(timezone.utc)
        found = {
            str(row["object_id"])
            for row in store.pins
            if row["tenant_id"] == tenant_id
            and row["client_id"] == client_id
            and (row.get("until") is None or row["until"] > moment)
        }
        return PinState("known", frozenset(found), None)
    except Exception:
        return PinState("unknown", frozenset(), "pin_state_unknown")


def pin_ids(
    tenant_id: str,
    client_id: str | None = None,
    *,
    store: AutonomyStore | None = None,
    now: datetime | None = None,
    session: ActorSession | None = None,
) -> set[str]:
    state = read_pin_state(tenant_id, client_id, store=store, now=now, session=session)
    if state.state != "known":
        return set()
    return set(state.ids)


def _scope(session: ActorSession, tenant_id: str, client_id: str) -> dict[str, Any] | None:
    if session.tenant_id != tenant_id or session.client_id != client_id:
        return {"ok": False, "error": "tenant_mismatch"}
    if session.role == "client_viewer" or CAP_MANAGE not in session.caps and CAP_LOWER not in session.caps and CAP_PIN not in session.caps:
        if "client_portal:read" in session.caps and CAP_MANAGE not in session.caps:
            return {"ok": False, "error": "forbidden"}
    return None


def _has(session: ActorSession, cap: str) -> bool:
    return cap in session.caps


def _parse_pct(pct: Any) -> dict[str, Any]:
    if pct is None or isinstance(pct, bool) or not isinstance(pct, (int, float, str, Decimal)):
        return {"error": "invalid_pct"}
    try:
        value = Decimal(str(pct))
    except (InvalidOperation, ValueError):
        return {"error": "invalid_pct"}
    if value < 0:
        return {"error": "invalid_pct"}
    return {"bp": basis_points(value)}


def _pending_expired(created_at: datetime, now: datetime) -> bool:
    hours = policy_param("risk.approval_sla_hours").value
    limit = hours.get("R4") if isinstance(hours, dict) else None
    if limit is None:
        return False
    return now > created_at + timedelta(hours=int(limit))


def _r4_pair(first_id: str, first_role: str, second_id: str, second_role: str) -> bool:
    if not first_id or not second_id or first_id == second_id:
        return False
    return {first_role, second_role} == {"admin", "approver"}


def _lower(left: str, right: str) -> str:
    if left not in RANK or right not in RANK:
        return "L0"
    return left if RANK[left] <= RANK[right] else right


def _remember(store, tenant_id, client_id, ad_account_id, old, new, actor_id) -> None:
    store.history.append(
        {
            "tenant_id": tenant_id,
            "client_id": client_id,
            "ad_account_id": ad_account_id,
            "old": old,
            "new": new,
            "actor_id": actor_id,
        }
    )


def _audit(action: str, session: ActorSession, tenant_id: str, object_ref: str, before: dict | None, after: dict | None) -> None:
    record_audit(
        AuditEvent(
            action=action,
            actor=session.actor_id,
            object_ref=object_ref,
            tenant_id=tenant_id,
            before=before,
            after=after,
        )
    )


def _notify_lower(session: ActorSession, tenant_id: str, now: datetime | None, notify_store: Any | None) -> None:
    from ptt_meta.alert_dispatch import alert_dispatch_enabled, enqueue_alert

    if not alert_dispatch_enabled() or notify_store is None:
        return
    enqueue_alert(
        notify_store,
        tenant_id=tenant_id,
        alert_id="autonomy-lower",
        alert_type="autonomy_lowered",
        severity="high",
        dedupe_key=f"autonomy-lower:{tenant_id}:{session.client_id}",
        client_label="client",
        detail="autonomy_lowered",
        recipient="admin",
        now=now or datetime.now(timezone.utc),
        zalo_on=False,
    )
