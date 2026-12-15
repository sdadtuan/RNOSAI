"""FR-6.12 and CB-09 in evaluation mode. Nothing is written to Meta.

The independent-model method and divergence stay unset (Q-N6). Confirmation
is true only when a comparison was actually supplied and it matched. This
module does not invent that comparison and does not copy a Meta suggestion.
CB-09 is only a mark. A budget decrease breaks a consecutive-increase streak.
The ad-account count uses the same guard keys; the spec does not define a
second pair of numbers.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from ptt_meta.policy_params import basis_points, policy_param

UTC = timezone.utc


def assess_spend_increase(
    *,
    proposed_pct: Any,
    changes: list[dict[str, Any]] | None = None,
    increases: list[dict[str, Any]] | None = None,
    now: datetime | None = None,
    object_id: str = "",
    ad_account_id: str = "",
    comparison: dict[str, Any] | None = None,
    resets: list[dict[str, Any]] | None = None,
    meta_suggested_pct: Any = None,
) -> dict[str, Any]:
    del meta_suggested_pct
    rows = list(changes if changes is not None else increases or [])
    require = policy_param("spend_increase_guard.require_independent_model_confirmation").value
    confirmed = _confirmed(comparison)
    reasons: list[str] = []
    if not str(object_id or "").strip():
        reasons.append("thiếu object_id")
    if now is None or now.tzinfo is None or now.utcoffset() != timedelta(0):
        reasons.append("now phải là thời điểm UTC")
    if not str(ad_account_id or "").strip():
        reasons.append("thiếu ad_account_id, chưa đếm cấp ad account")
    evidence: dict[str, Any] = {
        "missing_at": 0,
        "account_uses_same_keys": True,
        "account_note": "spec không tách ngưỡng riêng cho ad account; dùng cùng max_consecutive_increases và max_cumulative_increase_pct",
    }
    over_count = False
    over_total = False
    over_count_account = False
    over_total_account = False
    if not reasons:
        assert now is not None
        reset_at = _latest_reset(resets or [], now)
        if reset_at is not None:
            evidence["reset_at"] = reset_at.isoformat()
            evidence["reset_actor_id"] = _reset_actor(resets or [], reset_at)
        scoped = _after_reset(rows, reset_at)
        object_rows, missing_object = _in_window(scoped, now=now, object_id=object_id, ad_account_id=None)
        account_rows, missing_account = _in_window(scoped, now=now, object_id=None, ad_account_id=ad_account_id)
        evidence["missing_at"] = missing_object + missing_account
        over_count, over_total = _limits(object_rows, proposed_pct)
        over_count_account, over_total_account = _limits(account_rows, proposed_pct)
    needs = bool(reasons or over_count or over_total or over_count_account or over_total_account)
    marked = needs
    if require and confirmed is not True:
        needs = True
        marked = True
        if policy_param("independent_model.method").value is None or policy_param("independent_model.divergence").value is None:
            reasons.append("Q-N6: phương pháp và mức lệch của mô hình độc lập chưa có trong spec")
        elif not (comparison or {}).get("performed"):
            reasons.append("chưa đối chiếu mô hình độc lập")
        elif confirmed is not True:
            reasons.append("đối chiếu mô hình độc lập không khớp")
    return {
        "proposed_pct": proposed_pct,
        "meta_suggestion_used": False,
        "confirmed": confirmed,
        "needs_approval": needs,
        "confidence": "thấp",
        "over_count": over_count,
        "over_total": over_total,
        "over_count_account": over_count_account,
        "over_total_account": over_total_account,
        "cb09_marked": marked,
        "cb09_live": False,
        "reasons": reasons,
        "question": reasons[0] if reasons else None,
        "evidence": evidence,
        "note": "CB-09 chỉ đánh dấu. Không dùng nguyên đề xuất ngân sách của Meta.",
    }


def _confirmed(comparison: dict[str, Any] | None) -> bool:
    if not comparison or comparison.get("performed") is not True:
        return False
    method = policy_param("independent_model.method").value
    divergence = policy_param("independent_model.divergence").value
    if method is None or divergence is None:
        return False
    return comparison.get("matched") is True


def _limits(rows: list[dict[str, Any]], proposed_pct: Any) -> tuple[bool, bool]:
    max_consecutive = policy_param("spend_increase_guard.max_consecutive_increases").value
    total_cap = policy_param("spend_increase_guard.max_cumulative_increase_pct").value
    streak, spent = _streak_and_sum(rows)
    proposed_bp = basis_points(0 if proposed_pct is None else proposed_pct)
    over_count = max_consecutive is not None and streak >= int(max_consecutive)
    over_total = total_cap is not None and spent + proposed_bp > basis_points(total_cap)
    return over_count, over_total


def _streak_and_sum(rows: list[dict[str, Any]]) -> tuple[int, int]:
    ordered = sorted(rows, key=lambda row: (row.get("at") is None, row.get("at") or datetime.min.replace(tzinfo=UTC)))
    streak = 0
    spent = 0
    for row in ordered:
        if _is_decrease(row):
            streak = 0
            continue
        streak += 1
        spent += basis_points(0 if row.get("pct") is None else row["pct"])
    return streak, spent


def _is_decrease(row: dict[str, Any]) -> bool:
    if row.get("direction") == "decrease":
        return True
    pct = row.get("pct")
    return pct is not None and basis_points(pct) < 0


def _latest_reset(resets: list[dict[str, Any]], now: datetime) -> datetime | None:
    stamps = [row["at"] for row in resets if isinstance(row.get("at"), datetime) and row["at"] <= now]
    if not stamps:
        return None
    return max(stamps)


def _reset_actor(resets: list[dict[str, Any]], reset_at: datetime) -> str | None:
    for row in resets:
        if row.get("at") == reset_at:
            actor = row.get("actor_id")
            return str(actor) if actor else None
    return None


def _after_reset(rows: list[dict[str, Any]], reset_at: datetime | None) -> list[dict[str, Any]]:
    if reset_at is None:
        return list(rows)
    kept = []
    for row in rows:
        stamp = row.get("at")
        if stamp is None or (isinstance(stamp, datetime) and stamp > reset_at):
            kept.append(row)
    return kept


def _in_window(
    rows: list[dict[str, Any]],
    *,
    now: datetime,
    object_id: str | None,
    ad_account_id: str | None,
) -> tuple[list[dict[str, Any]], int]:
    window_days = policy_param("spend_increase_guard.window_days").value
    start = now - timedelta(days=int(window_days or 0))
    kept: list[dict[str, Any]] = []
    missing = 0
    for row in rows:
        if object_id is not None and str(row.get("object_id") or "") != object_id:
            continue
        if ad_account_id is not None and str(row.get("ad_account_id") or "") != ad_account_id:
            continue
        stamp = row.get("at")
        if not isinstance(stamp, datetime) or stamp.tzinfo is None:
            kept.append(row)
            missing += 1
            continue
        stamp_utc = stamp.astimezone(UTC)
        if start <= stamp_utc <= now:
            kept.append(row)
    return kept, missing
