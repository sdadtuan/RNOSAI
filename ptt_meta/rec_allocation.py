"""PB-04 combined budget suggestion. The total does not change.

Money is an integer in the currency's minor unit (VND has no fraction).
Each object moves by at most allocation.max_step_pct of its own budget.
The amount moved in the day is at most velocity.max_budget_shift_pct_per_day
percent of the group total. That daily figure is a cap on the sum, not the
step size.

A group is one tenant and client, one level, one campaign (ad set budgets,
not CBO) or one objective (campaign budgets), one currency, and one budget
kind. Daily and lifetime budgets are never mixed.
"""
from __future__ import annotations

from typing import Any

from ptt_meta.policy_params import PLATFORM_AUTO_CAP_PCT, basis_points, policy_param
from ptt_meta.rec_pause import pinned_object_ids

_CAP_KEYS = (
    "daily_ad_account",
    "monthly_ad_account",
    "daily_client",
    "monthly_client",
)


def score_budget_changes(
    changes: list[dict[str, Any]],
    *,
    prior_by_id: dict[str, Any] | None = None,
    tenant_auto_increase_pct: Any = None,
    tenant_auto_decrease_pct: Any = None,
) -> tuple[str, bool]:
    """Return (risk, auto_at_l2) using basis points, not a truncated integer percent.

    An increase stays R2 through r2_max_increase_pct and a decrease through
    r2_max_decrease_pct. Above that the whole request is R3. More objects than
    risk.max_objects_per_request is R4. Shadow auto-apply needs every object,
    including its last 24 hours, to stay within the 10% cap.
    """
    max_objects = int(policy_param("risk.max_objects_per_request").value or 0)
    if len(changes) > max_objects:
        return "R4", False
    history = prior_by_id or {}
    r2_up = basis_points(policy_param("risk.budget.r2_max_increase_pct").value)
    r2_down = basis_points(policy_param("risk.budget.r2_max_decrease_pct").value)
    increase_cap = tenant_auto_increase_pct if tenant_auto_increase_pct is not None else PLATFORM_AUTO_CAP_PCT
    decrease_cap = tenant_auto_decrease_pct if tenant_auto_decrease_pct is not None else PLATFORM_AUTO_CAP_PCT
    auto_up = min(basis_points(PLATFORM_AUTO_CAP_PCT), basis_points(increase_cap))
    auto_down = min(basis_points(PLATFORM_AUTO_CAP_PCT), basis_points(decrease_cap))
    risk = "R2"
    auto = True
    for item in changes:
        direction = _direction(item)
        pct = basis_points(0 if item.get("pct") is None else item["pct"])
        prior = basis_points(history.get(str(item.get("id") or ""), 0))
        cumulative = pct + prior
        if direction == "increase" and pct > r2_up:
            risk = "R3"
        elif direction == "decrease" and pct > r2_down:
            risk = "R3"
        cap = auto_up if direction == "increase" else auto_down
        if pct > cap or cumulative > cap:
            auto = False
    if risk != "R2":
        auto = False
    return risk, auto


def allocation_risk(changes: list[dict[str, Any]]) -> str:
    return score_budget_changes(changes)[0]


def allocation_needs_approval(changes: list[dict[str, Any]]) -> bool:
    return not score_budget_changes(changes)[1]


def _direction(item: dict[str, Any]) -> str:
    named = item.get("direction")
    if named in {"increase", "decrease"}:
        return str(named)
    delta = item.get("delta")
    if isinstance(delta, int) and not isinstance(delta, bool) and delta < 0:
        return "decrease"
    return "increase"


def propose_allocation(
    objects: list[dict[str, Any]],
    *,
    tenant_id: str,
    pins: set[str] | None = None,
    hard_caps: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    min_results = int(policy_param("PB-04.min_results_per_adset").value or 0)
    max_objects = int(policy_param("risk.max_objects_per_request").value or 0)
    shift_pct = int(policy_param("velocity.max_budget_shift_pct_per_day").value or 0)
    step_pct = int(policy_param("allocation.max_step_pct").value or 0)
    min_gap = policy_param("PB-04.min_gap_pct").value
    hours_rule = policy_param("velocity.min_hours_between_edits").value
    budget_hours = int(hours_rule["budget"]) if isinstance(hours_rule, dict) else None
    held = pins if pins is not None else pinned_object_ids(tenant_id)
    groups: dict[tuple[Any, ...], list[dict[str, Any]]] = {}
    for row in objects:
        if not _eligible(row, tenant_id=tenant_id, held=held, min_results=min_results, budget_hours=budget_hours):
            continue
        key = _group_key(row, tenant_id)
        if key is None:
            continue
        groups.setdefault(key, []).append(row)
    proposals: list[dict[str, Any]] = []
    for key, rows in groups.items():
        proposal = _propose_group(
            key,
            rows,
            max_objects=max_objects,
            shift_pct=shift_pct,
            step_pct=step_pct,
            min_gap=min_gap,
            hard_caps=hard_caps,
        )
        if proposal is not None:
            proposals.append(proposal)
    return proposals


def _eligible(
    row: dict[str, Any],
    *,
    tenant_id: str,
    held: set[str],
    min_results: int,
    budget_hours: int | None,
) -> bool:
    object_id = str(row.get("id") or "")
    if row.get("learning") or object_id in held:
        return False
    if row.get("level") == "adset" and row.get("cbo"):
        return False
    if str(row.get("tenant_id") or tenant_id) != tenant_id:
        return False
    if budget_hours is not None and int(row.get("hours_since_edit") or 0) < budget_hours:
        return False
    if int(row.get("results") or 0) < min_results:
        return False
    if row.get("cpl") is None:
        return False
    budget = row.get("budget")
    if not isinstance(budget, int) or isinstance(budget, bool) or budget <= 0:
        return False
    return True


def _group_key(row: dict[str, Any], tenant_id: str) -> tuple[Any, ...] | None:
    level = row.get("level")
    if level == "adset":
        scope_name, scope_id = "campaign_id", row.get("campaign_id")
    elif level == "campaign":
        scope_name, scope_id = "objective", row.get("objective")
    else:
        return None
    if not scope_id or not row.get("client_id") or not row.get("currency") or not row.get("budget_kind"):
        return None
    if row["budget_kind"] not in {"daily", "lifetime"}:
        return None
    return (
        str(row.get("tenant_id") or tenant_id),
        str(row["client_id"]),
        str(level),
        scope_name,
        str(scope_id),
        str(row["currency"]),
        str(row["budget_kind"]),
    )


def _propose_group(
    key: tuple[Any, ...],
    rows: list[dict[str, Any]],
    *,
    max_objects: int,
    shift_pct: int,
    step_pct: int,
    min_gap: Any,
    hard_caps: dict[str, Any] | None,
) -> dict[str, Any] | None:
    rank_metric = "cpl"
    try:
        from ptt_meta.agent_flags import crm_kpi_recommend_enabled

        if crm_kpi_recommend_enabled() and all(item.get("cpql") is not None for item in rows):
            rank_metric = "cpql"
    except Exception:
        rank_metric = "cpl"
    ranked = sorted(rows, key=lambda item: (float(item[rank_metric]), str(item["id"])))
    best_cpl = float(ranked[0][rank_metric])
    worst_cpl = float(ranked[-1][rank_metric])
    if best_cpl == worst_cpl or len(ranked) < 2:
        return None
    evidence: dict[str, Any] = {
        "metric": "CPQL chính thức" if rank_metric == "cpql" else "CPL nền tảng",
        "metric_branch": "FR-6.27 (3)",
        "min_gap_pct": min_gap,
        "question": None
        if min_gap is not None
        else "PB-04.min_gap_pct không có số trong spec; vẫn đề xuất khi CPL tốt nhất nhỏ hơn CPL kém nhất",
        "confidence_note": "ngưỡng cỡ mẫu và chênh lệch hiệu quả chưa cấu hình; độ tin cậy thấp; chưa hiệu chỉnh theo lượng dữ liệu",
        "money_unit": "số nguyên đơn vị nhỏ nhất của tiền tệ",
    }
    cap_note, blocked = _cap_note(hard_caps, currency=str(key[5]), total=sum(int(item["budget"]) for item in ranked))
    evidence["hard_cap"] = cap_note
    if blocked:
        return None
    midpoint = len(ranked) // 2
    recipients = ranked[:midpoint]
    cut = float(recipients[-1][rank_metric])
    donors = [item for item in reversed(ranked[midpoint:]) if float(item[rank_metric]) > cut]
    chosen_up, chosen_down, excluded = _choose(recipients, donors, max_objects)
    if not chosen_up or not chosen_down:
        return None
    evidence["excluded"] = [
        {"id": str(item["id"]), "reason": "vượt max_objects_per_request; giữ đối tượng tốt nhất và kém nhất"}
        for item in excluded
    ]
    group_total = sum(int(item["budget"]) for item in ranked)
    shift_cap = group_total * shift_pct // 100
    up_room = sum(_room(item, step_pct) for item in chosen_up)
    down_room = sum(_room(item, step_pct) for item in chosen_down)
    move = min(up_room, down_room, shift_cap)
    if move <= 0:
        return None
    increases = _take_signed(chosen_up, move, step_pct, 1)
    decreases = _take_signed(chosen_down, move, step_pct, -1)
    changes = increases + decreases
    changes.sort(key=lambda item: item["id"])
    if len(changes) > max_objects:
        return None
    moved_up = sum(int(item["delta"]) for item in increases)
    moved_down = sum(-int(item["delta"]) for item in decreases)
    if moved_up != moved_down:
        return None
    changed = {item["id"]: int(item["new"]) for item in changes}
    total_after = sum(changed.get(str(item["id"]), int(item["budget"])) for item in ranked)
    if total_after != group_total:
        return None
    risk, _auto = score_budget_changes(changes)
    return {
        "type": "allocate_budget",
        "playbook_code": "PB-04",
        "tenant_id": key[0],
        "client_id": key[1],
        "level": key[2],
        "scope_name": key[3],
        "scope_id": key[4],
        "currency": key[5],
        "budget_kind": key[6],
        "ad_account_id": _one_account(ranked),
        "object_id": f"{key[2]}:{key[4]}",
        "metric": evidence["metric"],
        "metric_branch": "FR-6.27 (2)" if rank_metric == "cpql" else "FR-6.27 (3)",
        "confidence": "thấp",
        "risk_level": risk,
        "needs_approval": not _auto,
        "changes": changes,
        "total_before": group_total,
        "total_after": total_after,
        "moved": moved_up,
        "evidence": evidence,
    }


def _room(item: dict[str, Any], step_pct: int) -> int:
    return int(item["budget"]) * step_pct // 100


def _take_signed(items: list[dict[str, Any]], amount: int, step_pct: int, sign: int) -> list[dict[str, Any]]:
    left = amount
    out: list[dict[str, Any]] = []
    for item in items:
        if left <= 0:
            break
        room = _room(item, step_pct)
        delta = min(room, left)
        if delta <= 0:
            continue
        old = int(item["budget"])
        new = old + sign * delta
        out.append(
            {
                "id": str(item["id"]),
                "old": old,
                "new": new,
                "delta": sign * delta,
                "pct": abs(new - old) * 100 // old,
            }
        )
        left -= delta
    return out


def _choose(
    recipients: list[dict[str, Any]],
    donors: list[dict[str, Any]],
    max_objects: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    if max_objects < 2:
        return [], [], recipients + donors
    chosen_up: list[dict[str, Any]] = []
    chosen_down: list[dict[str, Any]] = []
    i = 0
    j = 0
    while len(chosen_up) + len(chosen_down) < max_objects and (i < len(recipients) or j < len(donors)):
        if (len(chosen_up) <= len(chosen_down) and i < len(recipients)) or j >= len(donors):
            if i >= len(recipients):
                break
            chosen_up.append(recipients[i])
            i += 1
        else:
            chosen_down.append(donors[j])
            j += 1
    if not chosen_up or not chosen_down:
        return [], [], recipients + donors
    return chosen_up, chosen_down, recipients[i:] + donors[j:]


def _one_account(rows: list[dict[str, Any]]) -> str:
    accounts = sorted({str(item.get("ad_account_id") or "") for item in rows if item.get("ad_account_id")})
    if len(accounts) == 1:
        return accounts[0]
    return ""


def _cap_note(hard_caps: dict[str, Any] | None, *, currency: str, total: int) -> tuple[str, bool]:
    if not hard_caps:
        return "chưa kiểm trần, thiếu cấu hình", False
    present = False
    for name in _CAP_KEYS:
        raw = hard_caps.get(name)
        if not isinstance(raw, dict) or raw.get("value") is None:
            continue
        present = True
        if raw.get("currency") != currency:
            return "trần khác tiền tệ, không quy đổi", True
        if not isinstance(raw["value"], int) or raw["value"] < total:
            return f"vượt trần cứng {name}", True
    if not present:
        return "chưa kiểm trần, thiếu cấu hình", False
    return "đã kiểm trần, không vượt", False
