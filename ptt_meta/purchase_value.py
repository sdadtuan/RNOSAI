"""Meta-reported Purchase value. Same action types as Nest parsePurchaseValue."""
from __future__ import annotations

from typing import Any

PURCHASE_TYPES = frozenset({"purchase", "omni_purchase", "offsite_conversion.fb_pixel_purchase"})


def parse_purchases(actions: Any) -> int:
    if not isinstance(actions, list):
        return 0
    total = 0
    for item in actions:
        if not isinstance(item, dict):
            continue
        action_type = str(item.get("action_type") or "").lower()
        if action_type in PURCHASE_TYPES:
            try:
                total += int(float(item.get("value") or 0))
            except (TypeError, ValueError):
                continue
    return total


def parse_purchase_value(action_values: Any) -> float:
    if not isinstance(action_values, list):
        return 0.0
    total = 0.0
    for item in action_values:
        if not isinstance(item, dict):
            continue
        action_type = str(item.get("action_type") or "").lower()
        if action_type in PURCHASE_TYPES:
            try:
                total += float(item.get("value") or 0)
            except (TypeError, ValueError):
                continue
    return total
