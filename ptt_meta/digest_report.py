"""Daily and weekly digests from sentence templates. No LLM.

CPQL and deal revenue stay "chưa đủ dữ liệu" in GĐ1.
Flag off does not change the existing email schedule.
"""
from __future__ import annotations

import json
import os
import re
import uuid
from datetime import datetime
from typing import Any, Callable
from zoneinfo import ZoneInfo

from ptt_meta.alert_dispatch import MemoryDispatchStore, OutboxRow
from ptt_meta.anomaly import safe_cpa
from ptt_meta.message_sanitize import sanitize_untrusted

DIGEST_FLAG = "PTT_META_AGENT_DIGEST_ENABLED"
VERIFIER_RESULTS: list[dict[str, Any]] = []
NOT_ENOUGH = "chưa đủ dữ liệu"
WEAK_LABEL = "chỉ báo yếu"
LOW_CONFIDENCE = "thấp"
GLOSSARY = {
    "CPL": "chi phí trên mỗi lead",
    "CPA": "chi phí trên mỗi chuyển đổi",
}
_EMAIL = re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b")
_PHONE = re.compile(r"(?<!\d)(?:\+84|84|0)(?:3|5|7|8|9)\d{8}(?!\d)")


def digest_enabled() -> bool:
    return os.environ.get(DIGEST_FLAG, "0").strip().lower() in {"1", "true", "yes", "on"}


def local_hour(now: datetime, timezone_name: str) -> int:
    moment = now if now.tzinfo else now.replace(tzinfo=ZoneInfo("UTC"))
    return moment.astimezone(ZoneInfo(timezone_name)).hour


def _clean(value: Any) -> str:
    return sanitize_untrusted(str(value if value is not None else ""))


VERIFIER_INSERT = (
    "INSERT INTO meta_verifier_results (id, tenant_id, report_kind, ok, mismatches) "
    "VALUES (%s::uuid, %s::uuid, %s, %s, %s::jsonb)"
)


def figures_from_source(source: dict[str, Any]) -> dict[str, Any]:
    """Recompute CPL and CPA from spend and counts. Do not trust a pre-written CPL."""
    spend = source.get("spend")
    leads = source.get("leads")
    conversions = source.get("conversions")
    cpl: Any = NOT_ENOUGH
    if spend is not None and leads not in (None, 0):
        cpl = float(spend) / float(leads)
        if cpl == int(cpl):
            cpl = int(cpl)
    cpa = safe_cpa(float(spend or 0), None if conversions is None else float(conversions))
    if cpa is not None and cpa == int(cpa):
        cpa = int(cpa)
    return {"spend": spend, "leads": leads, "cpl": cpl if cpl is not None else NOT_ENOUGH, "cpa": cpa if cpa is not None else NOT_ENOUGH}


def build_daily_report(fixture: dict[str, Any]) -> dict[str, Any]:
    client = _clean(fixture.get("client_label") or "khach")
    day = _clean(fixture.get("day_label") or "")
    figures = figures_from_source(fixture)
    spend = figures["spend"]
    leads = figures["leads"]
    cpl = figures["cpl"]
    cpa = figures["cpa"]
    currency = _clean(fixture.get("currency") or "")
    lines = [
        f"Báo cáo ngày {day} – {client}",
        f"Chi tiêu: {spend} {currency} | Lead: {leads} | CPL: {cpl} | CPA: {cpa}",
        f"CPL: {GLOSSARY['CPL']}. CPA: {GLOSSARY['CPA']}.",
        f"Lead đạt chất lượng: {NOT_ENOUGH} | CPQL: {NOT_ENOUGH} | Doanh thu deal: {NOT_ENOUGH}",
    ]
    text = "\n".join(lines)
    return {
        "kind": "daily_digest",
        "text": text,
        "figures": {"spend": spend, "leads": leads, "cpl": cpl, "cpa": cpa},
    }


def build_weekly_report(fixture: dict[str, Any]) -> dict[str, Any]:
    changes = fixture.get("changes") or []
    results = fixture.get("results") or []
    change_lines = ["Tuần này đã đổi gì"]
    for item in changes:
        change_lines.append(
            f"{_clean(item.get('object'))}: {_clean(item.get('old'))} → {_clean(item.get('new'))}. "
            f"Lý do: {_clean(item.get('reason'))}. Người làm: {_clean(item.get('actor'))}."
        )
    if len(change_lines) == 1:
        change_lines.append(NOT_ENOUGH)
    result_lines = ["Kết quả sau thay đổi"]
    for item in results:
        before = item.get("before")
        after = item.get("after")
        before_text = NOT_ENOUGH if before is None else _clean(before)
        after_text = NOT_ENOUGH if after is None else _clean(after)
        result_lines.append(
            f"{_clean(item.get('object'))}: trước {before_text}, sau {after_text}. "
            f"{WEAK_LABEL}. Mức tin cậy: {LOW_CONFIDENCE}."
        )
    if len(result_lines) == 1:
        result_lines.append(f"{NOT_ENOUGH}. {WEAK_LABEL}. Mức tin cậy: {LOW_CONFIDENCE}.")
    result_lines.append(f"CPL: {GLOSSARY['CPL']}. CPA: {GLOSSARY['CPA']}.")
    text = "\n".join(change_lines + [""] + result_lines)
    return {"kind": "weekly_digest", "text": text, "figures": dict(fixture.get("figures") or {})}


def unexplained_terms(text: str, terms: list[str], glossary: dict[str, str] | None = None) -> list[str]:
    gloss = glossary if glossary is not None else GLOSSARY
    found: list[str] = []
    for term in terms:
        explanation = gloss.get(term) or ""
        if term and term in text and (not explanation or explanation not in text):
            found.append(term)
    return found


def verify_report(text: str, source: dict[str, Any]) -> dict[str, Any]:
    """Recompute the published figures from the source row. A mismatch blocks send."""
    figures = figures_from_source(source)
    mismatches: list[str] = []
    checks = {
        "spend": f"Chi tiêu: {figures['spend']}",
        "leads": f"Lead: {figures['leads']}",
        "cpl": f"CPL: {figures['cpl']}",
        "cpa": f"CPA: {figures['cpa']}",
    }
    for key, phrase in checks.items():
        if figures.get(key) is None:
            continue
        if phrase not in text:
            mismatches.append(key)
    return {"ok": not mismatches, "mismatches": mismatches, "figures": figures}


def record_verifier(writer: Callable[..., Any], row: dict[str, Any]) -> None:
    writer(
        VERIFIER_INSERT,
        (
            row.get("id") or str(uuid.uuid4()),
            row["tenant_id"],
            row["report_kind"],
            row["ok"],
            json.dumps(row["mismatches"]),
        ),
    )
    VERIFIER_RESULTS.append(row)


def contains_pii(text: str) -> bool:
    return bool(_EMAIL.search(text) or _PHONE.search(text))


def queue_digest(
    store: MemoryDispatchStore,
    *,
    tenant_id: str,
    text: str,
    channels: list[str],
    recipient: str,
) -> list[OutboxRow]:
    if not digest_enabled():
        return []
    created: list[OutboxRow] = []
    allowed = [channel for channel in channels if channel in {"in_app", "zalo", "email"}]
    if "email" not in (channels or []):
        allowed = [channel for channel in allowed if channel != "email"]
    for channel in allowed:
        row = OutboxRow(
            id="",
            tenant_id=tenant_id,
            channel="in_app_ops" if channel == "in_app" else channel,
            recipient=recipient,
            payload_text=text,
            dedupe_key="digest",
            group_key=f"digest:{channel}",
        )
        store.add(row)
        created.append(row)
    return created


def deliver_report(
    store: MemoryDispatchStore,
    report: dict[str, Any],
    source: dict[str, Any],
    *,
    tenant_id: str,
    channels: list[str] | None = None,
    recipient: str = "ops",
    forbidden_terms: list[str] | None = None,
    verifier_writer: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    if not digest_enabled():
        return {"ok": True, "skipped": True, "reason": "digest_disabled", "sent": False}
    text = str(report.get("text") or "")
    if contains_pii(text):
        return {"ok": False, "sent": False, "error": "pii_blocked"}
    unexplained = unexplained_terms(text, forbidden_terms or [])
    if unexplained:
        return {"ok": False, "sent": False, "error": "unexplained_term", "terms": unexplained}
    if report.get("kind") == "daily_digest":
        from ptt_jobs.report_schedule_gate import check_digest_numbers

        check = check_digest_numbers(text, source)
    else:
        check = {"ok": True, "mismatches": []}
    verifier = {
        "tenant_id": tenant_id,
        "report_kind": str(report.get("kind") or ""),
        "ok": check["ok"],
        "mismatches": check["mismatches"],
    }
    if verifier_writer is not None:
        record_verifier(verifier_writer, verifier)
    else:
        VERIFIER_RESULTS.append(verifier)
    if not check["ok"]:
        queue_digest(
            store,
            tenant_id=tenant_id,
            text="Báo cáo bị chặn vì số không khớp nguồn. chỉ báo yếu.",
            channels=["in_app"],
            recipient=recipient,
        )
        return {"ok": False, "sent": False, "error": "verifier_blocked", "verifier": verifier}
    chosen = channels if channels is not None else ["in_app", "zalo"]
    rows = queue_digest(store, tenant_id=tenant_id, text=text, channels=chosen, recipient=recipient)
    return {"ok": True, "sent": True, "rows": len(rows), "verifier": verifier, "email": "email" in chosen}
