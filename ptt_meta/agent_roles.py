"""Seven roles and a deterministic verifier. LLM roles do not call a model.

The verifier runs before a write. It does not weaken a cap, a preflight
result, a pin, a SAC decision, or an approval. GĐ2 gives the executor no tools.
"""
from __future__ import annotations

import json
import re
from decimal import Decimal
from typing import Any
from uuid import uuid4

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.log_mask import mask_text
from ptt_meta.policy_params import policy_param
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

FLAG = "PTT_META_AGENT_AGENT_ROLES_ENABLED"
TEMPLATE = "Số liệu chưa khớp nguồn đã kiểm. Không dùng bản này."
ROLES = ("Monitor", "Analyst", "Creative", "Compliance", "Executor", "Reporter", "Verifier")
LLM_ROLES = frozenset({"Analyst", "Creative", "Reporter"})
CODE_ROLES = frozenset({"Monitor", "Compliance", "Verifier", "Executor"})
READ_TOOLS = ("read_metrics", "read_memory")
WRITE_TOOLS = ("meta_write",)
HANDOFF_KINDS = frozenset({"finding", "recommendation", "draft", "report"})
_NUMBER = re.compile(
    r"(?<![\w.])("
    r"\d{1,3}(?:\.\d{3})+(?:,\d+)?"
    r"|\d{1,3}(?:,\d{3})+(?:\.\d+)?"
    r"|\d+(?:[.,]\d+)?"
    r")\s*(%|VND|đ|lead|leads)?",
    re.IGNORECASE,
)
_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
_VI_GROUPED = re.compile(r"\d{1,3}(?:\.\d{3})+(?:,\d+)?")
_EN_GROUPED = re.compile(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?")
_RATE_UNITS = frozenset({"fraction", "percent"})


def roles_enabled() -> bool:
    return flag_enabled(FLAG)


def allowlist(role: str, *, untrusted: bool = False) -> tuple[str, ...]:
    if role == "Executor":
        return ()
    if role == "Compliance":
        tools: tuple[str, ...] = READ_TOOLS + ("run_preflight",)
    elif role in {"Monitor", "Analyst", "Creative", "Reporter", "Verifier"}:
        tools = READ_TOOLS
    else:
        tools = ()
    if untrusted:
        return tuple(tool for tool in tools if tool in READ_TOOLS)
    return tools


def run_role(
    role: str,
    *,
    task: str = "read",
    untrusted: bool = False,
    disabled_roles: tuple[str, ...] = (),
    **kwargs: Any,
) -> dict[str, Any]:
    if role not in ROLES:
        return {"ok": False, "reason": "unknown_role"}
    if role in disabled_roles:
        return {"ok": False, "reason": "role_disabled", "llm": False, "writes_meta": False}
    tools = allowlist(role, untrusted=untrusted)
    if "meta_write" in tools or role == "Executor":
        return {"ok": False, "reason": "executor_gd2_no_tools", "llm": False, "writes_meta": False, "tools": ()}
    if role in LLM_ROLES and task == "narrate":
        if not roles_enabled():
            return {"ok": False, "reason": "role_disabled", "llm": False, "tools": tools}
        from ptt_meta.llm_gateway import narrate

        result = narrate(
            role,
            text=str(kwargs.get("text") or ""),
            facts=kwargs.get("facts"),
            gates=kwargs.get("gates"),
            risk_tier=kwargs.get("risk_tier"),
            transport=kwargs.get("transport"),
            conn=kwargs.get("conn"),
            _test_ledger=kwargs.get("_test_ledger"),
            tenant_id=kwargs.get("tenant_id"),
            client_id=kwargs.get("client_id"),
            user_id=str(kwargs.get("user_id") or "agent"),
            input_tokens=kwargs.get("input_tokens"),
            output_tokens_estimate=kwargs.get("output_tokens_estimate"),
        )
        result["tools"] = tools
        result["writes_meta"] = False
        return result
    return {"ok": True, "role": role, "llm": False, "tools": tools, "writes_meta": False}


def model_route(role: str, *, task: str | None = None, risk_tier: str | None = None) -> dict[str, Any]:
    """Read the owner routing table. This does not call a model."""
    from ptt_meta.llm_gateway import choose_model

    light = policy_param("agents.model_routing.light")
    strong = policy_param("agents.model_routing.strong")
    chosen = task or {"Analyst": "analysis", "Creative": "creative", "Reporter": "report", "Monitor": "monitor"}.get(role)
    model, reason = choose_model(chosen or "read", risk_tier)
    return {
        "role": role,
        "model": model,
        "light": light.value,
        "strong": strong.value,
        "reason": reason,
    }


def handoff(source_role: str, target_role: str, payload: dict[str, Any]) -> dict[str, Any]:
    """FR-A.3: roles pass a structured object, not a free prompt."""
    if source_role not in ROLES or target_role not in ROLES:
        return {"ok": False, "reason": "unknown_role"}
    if not isinstance(payload, dict) or "prompt" in payload:
        return {"ok": False, "reason": "free_text_rejected"}
    kind = payload.get("kind")
    if kind not in HANDOFF_KINDS:
        return {"ok": False, "reason": "unknown_kind"}
    return {"ok": True, "source_role": source_role, "target_role": target_role, "kind": kind}


def verify_before_write(
    text: str,
    facts: dict[str, Any],
    gates: dict[str, Any] | None = None,
    *,
    conn: Any | None = None,
    tenant_id: str | None = None,
    client_id: str | None = None,
) -> dict[str, Any]:
    """Block a write when a number is wrong or a gate is missing or failed.

    Counts and money use tolerance 0. A rate must equal the source percent
    exactly: the spec names display rounding but does not give a decimal scale.
    """
    blocked_gate = _gate_block(gates or {})
    mismatches = list(blocked_gate)
    mismatches.extend(_content_mismatches(text, facts))
    ok = not mismatches
    result = {
        "ok": ok,
        "blocked": not ok,
        "text": text if ok else TEMPLATE,
        "mismatches": mismatches,
        "writes_meta": False,
        "loosens_gates": False,
        "alert": None
        if ok
        else {"channel": "in_app", "message": TEMPLATE, "sent": False},
    }
    if conn is not None and tenant_id:
        _save_verifier(conn, tenant_id, client_id, result)
    return result


def _gate_block(gates: dict[str, Any]) -> list[str]:
    found = []
    if gates.get("preflight") != "PASS":
        found.append("preflight")
    if not _pin_clear(gates.get("pin")):
        found.append("pin")
    if gates.get("sac") != "PASS":
        found.append("sac")
    if gates.get("needs_approval") is not False:
        found.append("approval")
    if gates.get("over_cap") is not False:
        found.append("cap")
    return found


def _content_mismatches(text: str, facts: dict[str, Any]) -> list[str]:
    mismatches: list[str] = []
    sourced_dates = {str(item) for item in (facts.get("dates") or [])}
    stripped = text
    for match in _DATE.finditer(text):
        if match.group(0) not in sourced_dates:
            mismatches.append("date")
        stripped = stripped.replace(match.group(0), " ", 1)
    mismatches.extend(_number_mismatches(stripped, facts))
    return mismatches


def _pin_clear(pin: Any) -> bool:
    """Pass only an explicit unpinned state, or a C7 read that excludes this object.

    C7 ``known`` means the pin list was read. It does not mean the object is free.
    """
    if pin == "unpinned":
        return True
    if isinstance(pin, dict) and pin.get("state") == "known":
        object_id = pin.get("object_id")
        ids = {str(item) for item in (pin.get("ids") or [])}
        if not object_id:
            return not ids
        return str(object_id) not in ids
    state = getattr(pin, "state", None)
    ids = getattr(pin, "ids", None)
    if state == "known" and isinstance(ids, frozenset):
        object_id = getattr(pin, "object_id", None)
        if object_id is None:
            return len(ids) == 0
        return str(object_id) not in {str(item) for item in ids}
    return False


def _number_mismatches(text: str, facts: dict[str, Any]) -> list[str]:
    tolerance = policy_param("agents.verifier_tolerance").value or {}
    count_tol = tolerance.get("count", 0)
    money_tol = tolerance.get("money", 0)
    sourced = [item for item in (facts.get("numbers") or []) if isinstance(item, dict) and item.get("ref")]
    mismatches: list[str] = []
    if any(item.get("type") == "rate" and item.get("unit") not in _RATE_UNITS for item in sourced):
        mismatches.append("rate_unit")
    for match in _NUMBER.finditer(text):
        unit = (match.group(2) or "").lower()
        try:
            number = _parse_localized(match.group(1))
        except Exception:
            mismatches.append("unparsed")
            continue
        if unit == "%":
            if "rate_unit" in mismatches or not _matches_rate(number, sourced):
                mismatches.append("rate")
            continue
        if unit in {"vnd", "đ"}:
            if not _matches(number, sourced, "money", money_tol):
                mismatches.append("money")
            continue
        if unit in {"lead", "leads"}:
            if not _matches(number, sourced, "count", count_tol):
                mismatches.append("count")
            continue
        mismatches.append("unsourced")
    return mismatches


def _parse_localized(token: str) -> Decimal:
    """vi-VN groups thousands with a dot and decimals with a comma. en uses the reverse."""
    if _VI_GROUPED.fullmatch(token):
        return Decimal(token.replace(".", "").replace(",", "."))
    if _EN_GROUPED.fullmatch(token):
        return Decimal(token.replace(",", ""))
    if "," in token and "." not in token:
        return Decimal(token.replace(",", "."))
    return Decimal(token)


def _matches(number: Decimal, sourced: list[dict[str, Any]], kind: str, tolerance: Any) -> bool:
    limit = Decimal(str(0 if tolerance is None else tolerance))
    for item in sourced:
        if item.get("type") != kind:
            continue
        try:
            source = Decimal(str(item.get("value")))
        except Exception:
            continue
        if abs(number - source) <= limit:
            return True
    return False


def _matches_rate(shown: Decimal, sourced: list[dict[str, Any]]) -> bool:
    """Compare the written percent with a fact that names its unit. No scale is assumed."""
    for item in sourced:
        if item.get("type") != "rate" or item.get("unit") not in _RATE_UNITS:
            continue
        try:
            source = Decimal(str(item.get("value")))
        except Exception:
            continue
        if item.get("unit") == "fraction":
            source = source * 100
        if source == shown:
            return True
    return False


def _save_verifier(conn: Any, tenant_id: str, client_id: str | None, result: dict[str, Any]) -> None:
    with tenant_context(tenant_id):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.meta_verifier_results')")
            if cur.fetchone()[0] is not None:
                cur.execute(
                    """
                    INSERT INTO meta_verifier_results (id, tenant_id, report_kind, ok, mismatches)
                    VALUES (%s::uuid, %s::uuid, 'gd2-role', %s, %s::jsonb)
                    """,
                    (str(uuid4()), tenant_id, result["ok"], json.dumps(result["mismatches"])),
                )
            if not client_id:
                return
            cur.execute("SELECT to_regclass('public.meta_agent_role_runs')")
            if cur.fetchone()[0] is None:
                return
            cur.execute(
                """
                INSERT INTO meta_agent_role_runs (id, tenant_id, client_id, role_name, verdict, masked_note)
                VALUES (%s::uuid, %s::uuid, %s::uuid, 'Verifier', %s, %s)
                """,
                (
                    str(uuid4()),
                    tenant_id,
                    client_id,
                    "pass" if result["ok"] else "block",
                    mask_text(result["text"])[:180],
                ),
            )
