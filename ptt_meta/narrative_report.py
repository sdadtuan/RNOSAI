"""Customer narrative report. Numbers come from code. A blocked model falls back to the template.

The template is the GĐ1 digest plus the four sentence sections. Nothing here
opens a socket or queues a customer channel. Dispatch stays on the digest flag.
"""
from __future__ import annotations

from typing import Any, Callable

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.digest_report import NOT_ENOUGH, build_daily_report
from ptt_meta.log_mask import mask_text
from ptt_meta.policy_params import policy_param

FLAG = "PTT_META_AGENT_NARRATIVE_REPORT_ENABLED"
_HIDDEN = frozenset({"internal_note", "notes_internal", "trust_score", "llm_cost", "other_clients"})
_LABELS = {
    "what_changed": "Đã đổi gì",
    "why": "Vì sao",
    "result": "Kết quả",
    "next_step": "Bước tiếp",
}
_GATES = {"preflight": "PASS", "pin": "unpinned", "sac": "PASS", "needs_approval": False, "over_cap": False}
_LEAKS = ("trust score", "ghi chú nội bộ", "chi phí mô hình", "llm_cost")


def narrative_enabled() -> bool:
    return flag_enabled(FLAG)


def customer_report(
    source: dict[str, Any],
    *,
    transport: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
    conn: Any | None = None,
    _test_ledger: dict[str, Any] | None = None,
    tenant_id: str | None = None,
    client_id: str | None = None,
    input_tokens: int | None = None,
    output_tokens_estimate: int | None = None,
    now: Any | None = None,
) -> dict[str, Any]:
    """Return a customer-facing report. A failed model check keeps the template."""
    public = _public_source(source)
    template = _template(public)
    facts = _facts(public)
    if not narrative_enabled():
        return _pack(template, facts, llm=False, fallback=False, reason="narrative_disabled")
    from ptt_meta.llm_gateway import complete

    answered = complete(
        task="report",
        prompt=template,
        facts=facts,
        gates=_GATES,
        usage="background",
        role_name="Reporter",
        user_id="reporter",
        transport=transport,
        conn=conn,
        _test_ledger=_test_ledger,
        tenant_id=tenant_id,
        client_id=client_id,
        input_tokens=input_tokens,
        output_tokens_estimate=output_tokens_estimate,
        now=now,
        risk_tier="R1",
    )
    text = str(answered.get("text") or "")
    if not answered.get("ok") or _leaks(text, source):
        return _pack(template, facts, llm=False, fallback=True, reason=str(answered.get("reason") or "internal_leak"))
    return _pack(text, facts, llm=True, fallback=False, reason=answered.get("reason"))


def _public_source(source: dict[str, Any]) -> dict[str, Any]:
    clean = {key: value for key, value in source.items() if key not in _HIDDEN}
    if "client_label" in clean and clean["client_label"] is not None:
        clean["client_label"] = mask_text(str(clean["client_label"]))
    return clean


def _template(source: dict[str, Any]) -> str:
    daily = build_daily_report(source)
    lines = [daily["text"]]
    sections = policy_param("reporting.narrative_sections").value or ()
    for key in sections:
        label = _LABELS.get(str(key), str(key))
        raw = source.get(key)
        body = NOT_ENOUGH if raw in (None, "") else mask_text(str(raw))
        lines.append(f"{label}: {body}")
    return "\n".join(lines)


def _facts(source: dict[str, Any]) -> dict[str, Any]:
    numbers = []
    if source.get("spend") is not None:
        numbers.append({"type": "money", "value": source["spend"], "ref": "spend", "unit": "vnd"})
    if source.get("leads") is not None:
        numbers.append({"type": "count", "value": source["leads"], "ref": "leads"})
    return {"numbers": numbers, "dates": list(source.get("dates") or [])}


def _leaks(text: str, source: dict[str, Any]) -> bool:
    folded = text.casefold()
    if any(piece in folded for piece in _LEAKS):
        return True
    for other in source.get("other_clients") or []:
        label = str(other).strip()
        if label and label.casefold() in folded:
            return True
    return False


def _pack(text: str, facts: dict[str, Any], *, llm: bool, fallback: bool, reason: Any) -> dict[str, Any]:
    return {
        "ok": True,
        "text": text,
        "facts": facts,
        "llm": llm,
        "fallback": fallback,
        "reason": reason,
        "sent": False,
        "channels": (),
        "writes_meta": False,
    }
