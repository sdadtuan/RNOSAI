"""PB-11 read-only low lead-quality suggestion. Max L1, pending approval only."""
from __future__ import annotations

from typing import Any

from ptt_meta.agent_flags import crm_kpi_recommend_enabled


def propose_low_quality(
    rows: list[dict[str, Any]],
    *,
    tenant_id: str,
) -> list[dict[str, Any]]:
    if not crm_kpi_recommend_enabled():
        return []
    out: list[dict[str, Any]] = []
    for row in rows:
        if str(row.get("tenant_id") or tenant_id) != tenant_id:
            continue
        target_cpql = row.get("target_cpql")
        official_cpql = row.get("cpql")
        cpl = row.get("cpl")
        target_cpl = row.get("target_cpl")
        if target_cpql is None:
            out.append(
                {
                    "playbook_code": "PB-11",
                    "object_id": str(row.get("id") or ""),
                    "client_id": str(row.get("client_id") or ""),
                    "skipped": True,
                    "reason": "cpql_target_missing",
                    "max_level": "L1",
                    "auto_apply": False,
                }
            )
            continue
        if official_cpql is None or cpl is None or target_cpl is None:
            continue
        cpl_ok = float(cpl) <= float(target_cpl)
        if float(official_cpql) > float(target_cpql) and cpl_ok:
            out.append(
                {
                    "playbook_code": "PB-11",
                    "object_id": str(row.get("id") or ""),
                    "client_id": str(row.get("client_id") or ""),
                    "recommendation_type": "review_lead_quality",
                    "max_level": "L1",
                    "auto_apply": False,
                    "status": "chờ duyệt",
                    "reason": "chất lượng lead thấp",
                    "evidence": {
                        "cpql": float(official_cpql),
                        "target_cpql": float(target_cpql),
                        "cpl": float(cpl),
                        "target_cpl": float(target_cpl),
                    },
                }
            )
    return out
