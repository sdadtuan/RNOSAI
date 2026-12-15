"""FR-6.12 and CB-09 in evaluation mode. Nothing is written to Meta.

The independent-model method and divergence are unset (Q-N6). While they
are unset, an increase is not confirmed and needs a person. This module does
not invent a CPA curve and does not copy a Meta budget suggestion.
CB-09 is only a mark.
"""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from ptt_meta.policy_params import basis_points, policy_param


def assess_spend_increase(
    *,
    proposed_pct: Any,
    increases: list[dict[str, Any]] | None = None,
    now: datetime | None = None,
    object_id: str = "",
    meta_suggested_pct: Any = None,
) -> dict[str, Any]:
    del meta_suggested_pct
    method = policy_param("independent_model.method").value
    divergence = policy_param("independent_model.divergence").value
    window_days = policy_param("spend_increase_guard.window_days").value
    max_consecutive = policy_param("spend_increase_guard.max_consecutive").value
    total_cap = policy_param("spend_increase_guard.total_pct").value
    recent = _in_window(increases or [], object_id=object_id, now=now, window_days=window_days)
    spent = sum(basis_points(0 if row.get("pct") is None else row["pct"]) for row in recent)
    proposed_bp = basis_points(0 if proposed_pct is None else proposed_pct)
    over_count = max_consecutive is not None and len(recent) >= int(max_consecutive)
    over_total = total_cap is not None and spent + proposed_bp > basis_points(total_cap)
    unconfirmed = method is None or divergence is None
    return {
        "proposed_pct": proposed_pct,
        "meta_suggestion_used": False,
        "confirmed": False if unconfirmed else None,
        "needs_approval": bool(unconfirmed or over_count or over_total),
        "confidence": "thấp" if unconfirmed else "thấp",
        "over_count": over_count,
        "over_total": over_total,
        "cb09_marked": bool(unconfirmed or over_count or over_total),
        "cb09_live": False,
        "question": None
        if not unconfirmed
        else "Q-N6: phương pháp và mức lệch của mô hình độc lập chưa có trong spec",
        "note": "CB-09 chỉ đánh dấu. Không dùng nguyên đề xuất ngân sách của Meta.",
    }


def _in_window(
    increases: list[dict[str, Any]],
    *,
    object_id: str,
    now: datetime | None,
    window_days: Any,
) -> list[dict[str, Any]]:
    if object_id:
        rows = [row for row in increases if str(row.get("object_id") or "") == object_id]
    else:
        rows = list(increases)
    if now is None or window_days is None:
        return rows
    start = now - timedelta(days=int(window_days))
    kept = []
    for row in rows:
        stamp = row.get("at")
        if isinstance(stamp, datetime) and start <= stamp <= now:
            kept.append(row)
    return kept
