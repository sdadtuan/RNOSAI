"""Read KPI targets from meta_kpi_targets, then the old hub column (T0.8).

hub_campaign_map.target_cpl_vnd stays in place. This module does not delete it
and does not invent a target number.
"""
from __future__ import annotations

from typing import Any


def prefer_target_cpl(kpi_row: dict[str, Any] | None, hub_target_cpl_vnd: Any) -> tuple[Any, str | None]:
    if isinstance(kpi_row, dict) and kpi_row.get("target_cpl") is not None:
        return kpi_row.get("target_cpl"), "meta_kpi_targets"
    if hub_target_cpl_vnd is not None:
        return hub_target_cpl_vnd, "hub_campaign_map"
    return None, None


def prefer_target_cpa(kpi_row: dict[str, Any] | None) -> Any:
    if isinstance(kpi_row, dict):
        return kpi_row.get("target_cpa")
    return None
