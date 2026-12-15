"""PB-04 combined budget suggestion. The total does not change.

Objects are ranked by platform CPL (FR-6.27 branch 3). Lift and CPQL are not
used. A shift above the 10% auto cap marks the whole suggestion as needing
approval. Different currencies are never moved together.
"""
from __future__ import annotations

from typing import Any

from ptt_meta.policy_params import policy_param
from ptt_meta.rec_pause import pinned_object_ids


def propose_allocation(
    objects: list[dict[str, Any]],
    *,
    tenant_id: str,
    pins: set[str] | None = None,
) -> list[dict[str, Any]]:
    min_results = int(policy_param("PB-04.min_results_per_adset").value or 0)
    max_objects = int(policy_param("risk.max_objects_per_request").value or 0)
    max_shift = float(policy_param("velocity.max_budget_shift_pct_per_day").value or 0)
    auto_cap = float(policy_param("allocation.max_step_pct").value or 0)
    hours_rule = policy_param("velocity.min_hours_between_edits").value
    budget_hours = float(hours_rule["budget"]) if isinstance(hours_rule, dict) else None
    held = pins if pins is not None else pinned_object_ids(tenant_id)
    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for row in objects:
        object_id = str(row.get("id") or "")
        if row.get("learning") or object_id in held:
            continue
        if budget_hours is not None and float(row.get("hours_since_edit") or 0) < budget_hours:
            continue
        if int(row.get("results") or 0) < min_results:
            continue
        if row.get("cpl") is None or not row.get("currency") or not row.get("ad_account_id"):
            continue
        key = (str(row["ad_account_id"]), str(row["currency"]))
        groups.setdefault(key, []).append(row)
    proposals: list[dict[str, Any]] = []
    for (account, currency), rows in groups.items():
        ranked = sorted(rows, key=lambda item: float(item["cpl"]))[:max_objects]
        if len(ranked) < 2:
            continue
        best, worst = ranked[0], ranked[-1]
        move = float(worst["budget"]) * max_shift / 100.0
        changes = []
        for item in ranked:
            old = float(item["budget"])
            if item["id"] == best["id"]:
                new = old + move
            elif item["id"] == worst["id"]:
                new = old - move
            else:
                new = old
            pct = abs(new - old) / old * 100 if old else 0
            changes.append({"id": item["id"], "old": old, "new": new, "pct": pct})
        total_before = sum(float(item["budget"]) for item in ranked)
        total_after = sum(item["new"] for item in changes)
        proposals.append(
            {
                "type": "allocate_budget",
                "playbook_code": "PB-04",
                "ad_account_id": account,
                "currency": currency,
                "metric": "CPL nền tảng",
                "metric_branch": "FR-6.27 (3)",
                "needs_approval": any(item["pct"] > auto_cap for item in changes),
                "changes": changes,
                "total_before": total_before,
                "total_after": total_after,
            }
        )
    return proposals
