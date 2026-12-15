"""L0/L1 autonomy, playbook limits, and object pins. L2 and L3 are not opened.

A raise needs two different people, an Admin and an Approver. A lower takes
effect immediately. A tenant cannot set an auto cap above 10 percent.
Pins are scoped by tenant and client. Actor values are opaque ids.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.policy_params import exceeds_platform_auto_cap, policy_param

FLAG = "PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED"
OPEN_LEVELS = ("L0", "L1")
RANK = {"L0": 0, "L1": 1}


class AutonomyStore:
    def __init__(self) -> None:
        self.levels: dict[tuple[str, str, str], str] = {}
        self.history: list[dict[str, Any]] = []
        self.playbooks: dict[tuple[str, str, str], dict[str, Any]] = {}
        self.pins: list[dict[str, Any]] = []
        self.pending: dict[str, dict[str, Any]] = {}
        self.caps: dict[str, Any] = {}
        self.write_requests: list[dict[str, Any]] = []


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
) -> str:
    if not autonomy_enabled() or not data_fresh:
        return "L0"
    system = str(policy_param("autonomy.max_level").value or "L0")
    stored = store.levels.get((tenant_id, client_id, ad_account_id), "L0")
    chosen = _lower(system, stored)
    if playbook_code:
        row = store.playbooks.get((tenant_id, client_id, playbook_code))
        if row and row.get("max_level"):
            chosen = _lower(chosen, str(row["max_level"]))
    return chosen if chosen in OPEN_LEVELS else "L0"


def request_level(
    store: AutonomyStore,
    *,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    level: str,
    actor_id: str,
    role: str,
    kpi_set: bool = False,
    data_fresh: bool = False,
    onboarding_audit_done: bool = False,
) -> dict[str, Any]:
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled", "level": "L0"}
    if level in {"L2", "L3"}:
        return {"ok": False, "error": "gd2_level_closed", "level": effective_level(store, tenant_id=tenant_id, client_id=client_id, ad_account_id=ad_account_id)}
    if level not in OPEN_LEVELS:
        return {"ok": False, "error": "level_unknown"}
    current = store.levels.get((tenant_id, client_id, ad_account_id), "L0")
    if RANK[level] < RANK[current]:
        store.levels[(tenant_id, client_id, ad_account_id)] = level
        _remember(store, tenant_id, client_id, ad_account_id, current, level, actor_id)
        return {"ok": True, "applied": True, "level": level}
    if RANK[level] == RANK[current]:
        return {"ok": True, "applied": True, "level": level}
    if role != "admin":
        return {"ok": False, "error": "admin_required"}
    if not (kpi_set and data_fresh and onboarding_audit_done):
        return {"ok": False, "error": "l1_conditions_missing"}
    pending_id = str(uuid4())
    store.pending[pending_id] = {
        "kind": "level",
        "tenant_id": tenant_id,
        "client_id": client_id,
        "ad_account_id": ad_account_id,
        "level": level,
        "actor_id": actor_id,
        "role": role,
    }
    return {"ok": True, "applied": False, "pending_id": pending_id, "level": current}


def confirm_level(
    store: AutonomyStore,
    pending_id: str,
    *,
    actor_id: str,
    role: str,
) -> dict[str, Any]:
    pending = store.pending.get(pending_id)
    if pending is None or pending.get("kind") != "level":
        return {"ok": False, "error": "pending_missing"}
    if not _r4_pair(pending["actor_id"], pending["role"], actor_id, role):
        return {"ok": False, "error": "r4_two_people_required"}
    store.levels[(pending["tenant_id"], pending["client_id"], pending["ad_account_id"])] = pending["level"]
    _remember(
        store,
        pending["tenant_id"],
        pending["client_id"],
        pending["ad_account_id"],
        "L0",
        pending["level"],
        pending["actor_id"],
    )
    del store.pending[pending_id]
    return {"ok": True, "applied": True, "level": pending["level"]}


def set_auto_cap(store: AutonomyStore, *, tenant_id: str, pct: Any) -> dict[str, Any]:
    if exceeds_platform_auto_cap(float(pct)):
        return {"ok": False, "error": "platform_cap", "note": "Tenant không được đặt trần tự áp dụng trên 10%."}
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled"}
    store.caps[tenant_id] = pct
    return {"ok": True, "pct": pct}


def configure_playbook(
    store: AutonomyStore,
    *,
    tenant_id: str,
    client_id: str,
    playbook_code: str,
    enabled: bool,
    max_level: str,
) -> dict[str, Any]:
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled"}
    if max_level in {"L2", "L3"} or max_level not in OPEN_LEVELS:
        return {"ok": False, "error": "gd2_level_closed"}
    store.playbooks[(tenant_id, client_id, playbook_code)] = {"enabled": enabled, "max_level": max_level}
    return {"ok": True, "max_level": max_level}


def add_pin(
    store: AutonomyStore,
    *,
    tenant_id: str,
    client_id: str,
    object_id: str,
    actor_id: str,
    until: datetime | None = None,
) -> dict[str, Any]:
    if not autonomy_enabled():
        return {"ok": False, "error": "autonomy_disabled"}
    store.pins.append(
        {
            "tenant_id": tenant_id,
            "client_id": client_id,
            "object_id": object_id,
            "actor_id": actor_id,
            "until": until,
        }
    )
    return {"ok": True}


def pin_ids(
    tenant_id: str,
    client_id: str | None = None,
    *,
    store: AutonomyStore | None = None,
    now: datetime | None = None,
) -> set[str]:
    if store is None or client_id is None:
        return set()
    moment = now or datetime.now(timezone.utc)
    found: set[str] = set()
    for row in store.pins:
        if row["tenant_id"] != tenant_id or row["client_id"] != client_id:
            continue
        until = row.get("until")
        if until is not None and until <= moment:
            continue
        found.add(str(row["object_id"]))
    return found


def _r4_pair(first_id: str, first_role: str, second_id: str, second_role: str) -> bool:
    if not first_id or not second_id or first_id == second_id:
        return False
    return {first_role, second_role} == {"admin", "approver"}


def _lower(left: str, right: str) -> str:
    if left not in RANK or right not in RANK:
        return "L0"
    return left if RANK[left] <= RANK[right] else right


def _remember(
    store: AutonomyStore,
    tenant_id: str,
    client_id: str,
    ad_account_id: str,
    old: str,
    new: str,
    actor_id: str,
) -> None:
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
