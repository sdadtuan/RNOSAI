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
_NUMBER = re.compile(r"(?<![\w.])(\d+(?:[.,]\d+)?)\s*(%|VND|đ|lead|leads)?", re.IGNORECASE)
_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")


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
        route = model_route(role)
        return {
            "ok": False,
            "reason": "llm_deferred",
            "deferred_to": "C15",
            "llm": False,
            "model": route["model"],
            "tools": tools,
            "writes_meta": False,
        }
    return {"ok": True, "role": role, "llm": False, "tools": tools, "writes_meta": False}


def model_route(role: str) -> dict[str, Any]:
    """Routing stays unset until the owner picks a model. No network call."""
    light = policy_param("agents.model_routing.light")
    strong = policy_param("agents.model_routing.strong")
    return {
        "role": role,
        "model": None,
        "light": light.value,
        "strong": strong.value,
        "reason": "model_unset",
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
    if gates.get("pin") not in {"clear", "known"}:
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


def _number_mismatches(text: str, facts: dict[str, Any]) -> list[str]:
    tolerance = policy_param("agents.verifier_tolerance").value or {}
    count_tol = tolerance.get("count", 0)
    money_tol = tolerance.get("money", 0)
    mismatches: list[str] = []
    for match in _NUMBER.finditer(text):
        raw = match.group(1).replace(",", ".")
        unit = (match.group(2) or "").lower()
        try:
            number = Decimal(raw)
        except Exception:
            mismatches.append("unparsed")
            continue
        if unit == "%":
            if not _rate_ok(number, facts):
                mismatches.append("rate")
            continue
        if unit in {"vnd", "đ"}:
            if not _close(number, facts.get("spend"), money_tol):
                mismatches.append("money")
            continue
        if unit in {"lead", "leads"}:
            if not _close(number, facts.get("leads"), count_tol):
                mismatches.append("count")
            continue
        mismatches.append("unsourced")
    return mismatches


def _rate_ok(shown: Decimal, facts: dict[str, Any]) -> bool:
    """Match the written percent to the source. No extra rounding scale is set."""
    rate = facts.get("rate")
    if isinstance(rate, str):
        try:
            source = Decimal(rate)
        except Exception:
            return False
    elif isinstance(rate, (int, float, Decimal)):
        source = Decimal(str(rate))
    else:
        return False
    if source <= 1:
        source = source * 100
    return source == shown


def _close(number: Decimal, fact: Any, tolerance: Any) -> bool:
    if not isinstance(fact, (int, float, Decimal)):
        return False
    limit = Decimal(str(0 if tolerance is None else tolerance))
    return abs(number - Decimal(str(fact))) <= limit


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
