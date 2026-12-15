"""PB-02 pause suggestions. They are recommendations, not Meta writes.

The CPL multiple `m` stays null, so that branch does not run. Pins come
from the autonomy store for one tenant and one client.
"""
from __future__ import annotations

from typing import Any

from ptt_meta.policy_params import policy_param


def read_pin_state(
    tenant_id: str,
    client_id: str | None = None,
    *,
    store: Any | None = None,
    now: Any | None = None,
    session: Any | None = None,
    conn: Any | None = None,
):
    """Known pins, or unknown when the source cannot be read."""
    if conn is not None:
        from ptt_meta.autonomy_repo import load_pins

        return load_pins(conn, client_id=client_id)
    from ptt_meta.autonomy import read_pin_state as memory_pins

    return memory_pins(tenant_id, client_id, store=store, now=now, session=session)


def pinned_object_ids(
    tenant_id: str,
    client_id: str | None = None,
    *,
    store: Any | None = None,
    now: Any | None = None,
    session: Any | None = None,
) -> set[str]:
    """Known pin ids. An unknown read returns an empty set and must not be treated as unpinned."""
    state = read_pin_state(tenant_id, client_id, store=store, now=now, session=session)
    if state.state != "known":
        return set()
    return set(state.ids)


def propose_pauses(
    adsets: list[dict[str, Any]],
    *,
    tenant_id: str,
    client_id: str | None = None,
    pins: set[str] | None = None,
    pin_store: Any | None = None,
) -> list[dict[str, Any]]:
    multiple = policy_param("PB-02.spend_multiple_of_target_cpl").value
    min_hours = policy_param("PB-02.min_hours_since_start").value
    skip_last = policy_param("PB-02.skip_last_active_adset").value
    cpl_multiple = policy_param("pause.cpl_multiple_m").value
    if pins is None:
        state = read_pin_state(tenant_id, client_id, store=pin_store)
        if state.state != "known":
            return []
        held = set(state.ids)
    else:
        held = pins
    active = [row for row in adsets if row.get("status") == "active"]
    by_campaign: dict[str, list[dict[str, Any]]] = {}
    for row in active:
        by_campaign.setdefault(str(row.get("campaign_id") or ""), []).append(row)
    proposals: list[dict[str, Any]] = []
    for campaign_id, rows in by_campaign.items():
        last_alive = bool(skip_last) and len(rows) <= 1
        for row in rows:
            object_id = str(row.get("id") or "")
            if object_id in held:
                continue
            if last_alive:
                continue
            spend = float(row.get("spend") or 0)
            target = row.get("target_cpl")
            results = int(row.get("results") or 0)
            hours = float(row.get("hours_since_start") or 0)
            reasons: list[str] = []
            if (
                isinstance(multiple, (int, float))
                and isinstance(min_hours, (int, float))
                and target not in (None, 0)
                and results == 0
                and hours >= float(min_hours)
                and spend >= float(multiple) * float(target)
            ):
                reasons.append("spend_without_result")
            if cpl_multiple is not None and row.get("cpl") is not None and target not in (None, 0):
                if float(row["cpl"]) > float(cpl_multiple) * float(target):
                    reasons.append("cpl_multiple")
            if not reasons:
                continue
            proposals.append(
                {
                    "type": "pause_adset",
                    "playbook_code": "PB-02",
                    "object_id": object_id,
                    "campaign_id": campaign_id,
                    "reasons": reasons,
                    "evidence": {
                        "spend": spend,
                        "target_cpl": target,
                        "results": results,
                        "hours_since_start": hours,
                        "cpl_multiple_m": cpl_multiple,
                    },
                }
            )
    return proposals
