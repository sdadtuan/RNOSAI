"""LLM gateway. Models and caps come from policy_params. This module does not open a socket.

A caller passes a transport. The default transport reads ANTHROPIC_API_KEY and
returns an error. Tests pass a mock. Output is masked, priced, and then checked
by the rule verifier. A model cross-check can only add a block.
"""
from __future__ import annotations

import functools
import logging
import threading
from datetime import datetime
from decimal import Decimal
from typing import Any, Callable
from uuid import uuid4
from zoneinfo import ZoneInfo

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.log_mask import mask_text
from ptt_meta.policy_params import policy_param
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

logger = logging.getLogger("ptt_meta.llm_gateway")

FLAG = "PTT_META_AGENT_LLM_ENABLED"
_SENTENCES = {
    "llm_disabled": "Mô hình ngôn ngữ đang tắt.",
    "task_cap": "Tác vụ vượt trần chi phí cho phép.",
    "cb-06": "Đã chạm trần chi phí. Tạm dừng lời gọi mô hình.",
    "light_context_exceeded": "Nội dung vượt giới hạn ngữ cảnh của mô hình nhẹ.",
    "max_tokens": "Câu trả lời vượt số token đã giới hạn.",
    "cross_check_unfunded": "Không đủ ngân sách cho bước kiểm tra chéo.",
    "llm_cross_check": "Bước kiểm tra chéo không cho dùng bản này.",
    "media_not_configured": "Chưa cấu hình mô hình ảnh hoặc video.",
    "anthropic_api_key_missing": "Chưa có khoá API.",
    "live_transport_disabled": "Chưa bật đường gọi mạng.",
    "role_unmapped": "Vai trò chưa có trần chat.",
    "unknown_task": "Chưa có kiểu tác vụ.",
    "provider_rejected": "Nhà cung cấp không được phép.",
    "ledger_required": "Chưa có sổ chi phí.",
    "llm_error": "Lời gọi mô hình không thành công.",
    "token_estimate_required": "Chưa có ước tính token đầu vào.",
    "model_price_missing": "Model chưa có giá.",
}
_PRICE_OVERRIDE = threading.local()
LIGHT_TASKS = frozenset({"summary", "report", "classify", "monitor"})
STRONG_TASKS = frozenset({"analysis", "recommendation", "creative", "content"})
MEDIA_TASKS = frozenset({"image", "video"})
ROLE_TASK = {"Analyst": "analysis", "Creative": "creative", "Reporter": "report", "Monitor": "monitor"}
_MILLION = Decimal("1000000")
_LOCK = "llm-spend"
Transport = Callable[[dict[str, Any]], dict[str, Any]]


def llm_enabled() -> bool:
    return flag_enabled(FLAG)


def choose_model(
    task: str,
    risk_tier: str | None = None,
    *,
    cross_check: bool = False,
    light_only: bool = False,
) -> tuple[str | None, str]:
    light = policy_param("agents.model_routing.light").value
    strong = policy_param("agents.model_routing.strong").value
    hard = policy_param("agents.model_routing.strong_hard").value
    tiers = set(policy_param("llm.strong_hard_risk_tiers").value or ())
    if light_only:
        return light, "light_only"
    if cross_check:
        return hard, "cross_check"
    if task in LIGHT_TASKS:
        return light, "light"
    if task in STRONG_TASKS and risk_tier in tiers:
        return hard, "strong_hard"
    if task in STRONG_TASKS:
        return strong, "strong"
    return None, "unknown_task"


def default_transport(request: dict[str, Any]) -> dict[str, Any]:
    """Read the key and stop. No network call is made from this function."""
    del request
    key = os_environ_key()
    if not key:
        return {"ok": False, "reason": "anthropic_api_key_missing"}
    return {"ok": False, "reason": "live_transport_disabled"}


def os_environ_key() -> str:
    import os

    return os.environ.get("ANTHROPIC_API_KEY", "").strip()


def set_price_override(table: dict[str, dict[str, str]] | None) -> None:
    """Content E3 sets prices for a selected non-policy model. Other callers leave this unset."""
    _PRICE_OVERRIDE.table = table


def _price_row(model: str) -> dict[str, Any]:
    override = getattr(_PRICE_OVERRIDE, "table", None) or {}
    if model in override:
        return override[model]
    light = getattr(_PRICE_OVERRIDE, "light", None) or {}
    if model in light:
        return light[model]
    return policy_param("llm.prices").value["usd_per_million"][model]


def quote(
    model: str,
    input_tokens: int,
    output_tokens: int,
    *,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
) -> tuple[Decimal, list[str]]:
    table = _price_row(model)
    warnings: list[str] = []
    if "break_tokens" in table:
        over = Decimal(input_tokens) > Decimal(table["break_tokens"])
        input_price = Decimal(table["input_gt_break"] if over else table["input_le_break"])
        output_price = Decimal(table["output_gt_break"] if over else table["output_le_break"])
    else:
        input_price = Decimal(table["input"])
        output_price = Decimal(table["output"])
    cost = (input_price * Decimal(input_tokens) + output_price * Decimal(output_tokens)) / _MILLION
    cost, warnings = _cache_cost(cost, warnings, table, input_price, "cache_read", cache_read_tokens)
    cost, warnings = _cache_cost(cost, warnings, table, input_price, "cache_write", cache_write_tokens)
    return cost, warnings


def _unit_prices(model: str, input_tokens: int) -> tuple[Decimal, Decimal]:
    table = _price_row(model)
    if "break_tokens" in table:
        over = Decimal(input_tokens) > Decimal(table["break_tokens"])
        return (
            Decimal(table["input_gt_break"] if over else table["input_le_break"]),
            Decimal(table["output_gt_break"] if over else table["output_le_break"]),
        )
    return Decimal(table["input"]), Decimal(table["output"])


def _affordable_tokens(remaining: Decimal, per_million: Decimal) -> int:
    if remaining <= 0 or per_million <= 0:
        return 0
    return int((remaining * _MILLION) / per_million)


def _budget_plan(
    model: str,
    input_tokens: int,
    output_tokens_estimate: int | None,
    *,
    cross_check: bool,
    risk_tier: str | None,
    cache_read_tokens: int,
    cache_write_tokens: int,
) -> dict[str, Any]:
    """One task budget. Primary and cross-check share llm.task_cap_usd."""
    task_cap = Decimal(policy_param("llm.task_cap_usd").value)
    input_cost, warnings = quote(
        model,
        input_tokens,
        0,
        cache_read_tokens=cache_read_tokens,
        cache_write_tokens=cache_write_tokens,
    )
    if input_cost > task_cap:
        return {"ok": False, "reason": "task_cap"}
    room = task_cap - input_cost
    _in_price, out_price = _unit_prices(model, input_tokens)
    tiers = set(policy_param("llm.strong_hard_risk_tiers").value or ())
    needs_cross = bool(cross_check and risk_tier in tiers)
    if needs_cross:
        hard, _reason = choose_model("analysis", risk_tier, cross_check=True)
        cross_in, cross_out = _unit_prices(hard or model, 0)
        one_out = cross_out / _MILLION
        if room <= one_out or hard is None:
            return {"ok": False, "reason": "cross_check_unfunded"}
        denom = out_price + cross_in
        max_out = int(((room - one_out) * _MILLION) / denom) if denom > 0 else 0
        if max_out < 1:
            return {"ok": False, "reason": "cross_check_unfunded"}
        primary_max = max_out if output_tokens_estimate is None else min(output_tokens_estimate, max_out)
        return {
            "ok": True,
            "reserve": task_cap,
            "primary_max": primary_max,
            "needs_cross": True,
            "warnings": warnings,
        }
    affordable = _affordable_tokens(room, out_price)
    if output_tokens_estimate is None:
        primary_max = affordable
    elif output_tokens_estimate > affordable:
        return {"ok": False, "reason": "task_cap"}
    else:
        primary_max = output_tokens_estimate
    planned, more = quote(
        model,
        input_tokens,
        primary_max,
        cache_read_tokens=cache_read_tokens,
        cache_write_tokens=cache_write_tokens,
    )
    return {
        "ok": True,
        "reserve": planned,
        "primary_max": primary_max,
        "needs_cross": False,
        "warnings": warnings + more,
    }


def narrate(
    role: str,
    *,
    text: str = "",
    facts: dict[str, Any] | None = None,
    gates: dict[str, Any] | None = None,
    risk_tier: str | None = None,
    transport: Transport | None = None,
    conn: Any | None = None,
    _test_ledger: dict[str, Any] | None = None,
    tenant_id: str | None = None,
    client_id: str | None = None,
    user_id: str = "agent",
    input_tokens: int | None = None,
    output_tokens_estimate: int | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    task = ROLE_TASK.get(role, "read")
    return complete(
        task=task,
        prompt=text,
        facts=facts,
        gates=gates,
        risk_tier=risk_tier,
        usage="background",
        role_name=role,
        transport=transport,
        conn=conn,
        _test_ledger=_test_ledger,
        tenant_id=tenant_id,
        client_id=client_id,
        user_id=user_id,
        input_tokens=input_tokens,
        output_tokens_estimate=output_tokens_estimate,
        now=now,
    )


def _scoped_light_price(fn: Callable[..., dict[str, Any]]) -> Callable[..., dict[str, Any]]:
    """The price of a same-vendor downgrade lives only for one call."""

    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> dict[str, Any]:
        _PRICE_OVERRIDE.light = None
        try:
            return fn(*args, **kwargs)
        finally:
            _PRICE_OVERRIDE.light = None

    return wrapper


@_scoped_light_price
def complete(
    *,
    task: str,
    prompt: str,
    facts: dict[str, Any] | None = None,
    gates: dict[str, Any] | None = None,
    risk_tier: str | None = None,
    usage: str = "background",
    role_name: str = "",
    transport: Transport | None = None,
    conn: Any | None = None,
    _test_ledger: dict[str, Any] | None = None,
    tenant_id: str | None = None,
    client_id: str | None = None,
    user_id: str = "",
    input_tokens: int | None = None,
    output_tokens_estimate: int | None = None,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
    now: datetime | None = None,
    cross_check: bool = True,
    model_override: str | None = None,
) -> dict[str, Any]:
    if not llm_enabled():
        return _stopped("llm_disabled")
    if task in MEDIA_TASKS:
        return _stopped("media_not_configured")
    provider = policy_param("agents.model_routing.provider").value
    if model_override is None and (
        provider != "anthropic" or policy_param("agents.model_routing.fallback_provider").value is not None
    ):
        return _stopped("provider_rejected")
    if usage == "chat" and role_name not in (policy_param("agents.role_monthly_cap_usd").value or {}):
        return _stopped("role_unmapped", extra={"role_name": role_name})
    masked = mask_text(prompt)
    if model_override:
        model, route_reason = model_override, "content_selection"
        try:
            _price_row(model)
        except KeyError:
            return _stopped("model_price_missing")
    else:
        model, route_reason = choose_model(task, risk_tier)
    if model is None:
        return _stopped("unknown_task")
    if input_tokens is None:
        return _stopped("token_estimate_required")
    limit = int(policy_param("llm.light_max_context_tokens").value)
    if model == policy_param("agents.model_routing.light").value and input_tokens > limit:
        return _stopped("light_context_exceeded")
    plan = _budget_plan(
        model,
        input_tokens,
        output_tokens_estimate,
        cross_check=cross_check,
        risk_tier=risk_tier,
        cache_read_tokens=cache_read_tokens,
        cache_write_tokens=cache_write_tokens,
    )
    if not plan["ok"]:
        return _stopped(str(plan["reason"]))
    if conn is None and _test_ledger is None:
        return _stopped("ledger_required")
    caller = transport or default_transport
    if conn is not None:
        return _complete_locked(
            conn,
            tenant_id=tenant_id or "",
            client_id=client_id or "",
            user_id=user_id,
            role_name=role_name,
            task=task,
            usage=usage,
            model=model,
            route_reason=route_reason,
            masked=masked,
            facts=facts or {},
            gates=gates,
            risk_tier=risk_tier,
            input_tokens=input_tokens,
            output_tokens_estimate=output_tokens_estimate,
            plan=plan,
            transport=caller,
            now=now,
            cross_check=cross_check,
            cache_read_tokens=cache_read_tokens,
            cache_write_tokens=cache_write_tokens,
        )
    return _complete_memory(
        _test_ledger or {},
        task=task,
        usage=usage,
        model=model,
        route_reason=route_reason,
        masked=masked,
        facts=facts or {},
        gates=gates,
        risk_tier=risk_tier,
        input_tokens=input_tokens,
        output_tokens_estimate=output_tokens_estimate,
        plan=plan,
        transport=caller,
        cross_check=cross_check,
        cache_read_tokens=cache_read_tokens,
        cache_write_tokens=cache_write_tokens,
        limit=limit,
    )


def _vendor_prices(model: str, route_reason: str, conn: Any | None = None, tenant_id: str = "") -> dict[str, dict[str, str]] | None:
    """Same-vendor prices for a downgrade. None keeps the policy light model for Anthropic."""
    if route_reason != "content_selection":
        return None
    from ptt_meta.llm_provider_select import vendor_of, vendor_prices

    vendor = vendor_of(model)
    if vendor == "anthropic":
        return None
    if vendor is None:
        return {}
    return vendor_prices(conn, tenant_id, vendor)


def _cheapest_same_vendor(model: str, prices: dict[str, dict[str, str]], input_tokens: int, output_tokens: int) -> str:
    """Cheapest candidate below the current cost with neither rate higher. Else the current model."""
    current_in, current_out = _unit_prices(model, input_tokens)

    def cost(pair: tuple[Decimal, Decimal]) -> Decimal:
        return pair[0] * input_tokens + pair[1] * output_tokens

    best, best_cost = model, cost((current_in, current_out))
    for name, row in prices.items():
        pair = (Decimal(row["input"]), Decimal(row["output"]))
        if name == model or pair[0] > current_in or pair[1] > current_out:
            continue
        if cost(pair) < best_cost:
            best, best_cost = name, cost(pair)
    return best


def _apply_light(decision: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
    if not decision.get("light_only"):
        return {"ok": True, "changed": False}
    tiers = set(policy_param("llm.strong_hard_risk_tiers").value or ())
    if kwargs["cross_check"] and kwargs["risk_tier"] in tiers:
        return {"ok": False, "reason": "cross_check_unfunded"}
    if kwargs["input_tokens"] > kwargs["limit"]:
        return {"ok": False, "reason": "light_context_exceeded", "downgraded": True}
    prices = kwargs.get("vendor_prices")
    if prices is None:
        model, route_reason = choose_model(kwargs["task"], kwargs["risk_tier"], light_only=True)
    else:
        model = _cheapest_same_vendor(
            kwargs["model"], prices, kwargs["input_tokens"], int(kwargs["plan"]["primary_max"])
        )
        route_reason = "light_only"
        if model != kwargs["model"]:
            _PRICE_OVERRIDE.light = {model: prices[model]}
    plan = _budget_plan(
        model or "",
        kwargs["input_tokens"],
        kwargs["output_tokens_estimate"],
        cross_check=False,
        risk_tier=kwargs["risk_tier"],
        cache_read_tokens=kwargs["cache_read_tokens"],
        cache_write_tokens=kwargs["cache_write_tokens"],
    )
    if not plan["ok"]:
        return plan
    plan["changed"] = True
    plan["model"] = model
    plan["route_reason"] = route_reason
    return plan


def _request(model: str, prompt: str, purpose: str, max_tokens: int) -> dict[str, Any]:
    return {"model": model, "prompt": prompt, "purpose": purpose, "max_tokens": max_tokens}


def _judge_primary(reply: dict[str, Any], max_tokens: int, model: str, input_tokens: int, reserve: Decimal, **caches: int) -> dict[str, Any]:
    if not reply.get("ok"):
        return {"action": "release", "reason": str(reply.get("reason") or "llm_error")}
    out = int(reply.get("output_tokens") or 0)
    used_in = int(reply["input_tokens"]) if reply.get("input_tokens") is not None else input_tokens
    actual, warnings = quote(
        model,
        used_in,
        out,
        cache_read_tokens=int(reply.get("cache_read_tokens") or caches.get("cache_read_tokens") or 0),
        cache_write_tokens=int(reply.get("cache_write_tokens") or caches.get("cache_write_tokens") or 0),
    )
    if actual > reserve:
        warnings.append("actual_over_reserve")
    if out > max_tokens:
        return {"action": "block", "reason": "max_tokens", "actual": actual, "out": out, "warnings": warnings, "text": ""}
    return {
        "action": "use",
        "text": str(reply.get("text") or ""),
        "actual": actual,
        "out": out,
        "warnings": warnings,
    }


def _ledger_add(ledger: dict[str, Any], delta: Decimal, row: dict[str, Any], *, usage: str) -> None:
    spent = ledger.setdefault("spent", {})
    for key in ("platform_day", "platform_month", "tenant_day", "tenant_month"):
        spent[key] = Decimal(str(spent.get(key, 0))) + delta
    if usage == "chat":
        spent["role_month"] = Decimal(str(spent.get("role_month", 0))) + delta
    ledger.setdefault("rows", []).append(row)


def _complete_memory(ledger: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
    plan = kwargs["plan"]
    model = kwargs["model"]
    route_reason = kwargs["route_reason"]
    usage = kwargs["usage"]
    decision = cap_decision(_decimals(ledger.get("spent") or {}), plan["reserve"], usage=usage)
    if decision["blocked"]:
        return _stopped("cb-06", alert=True, extra=decision)
    prices = _vendor_prices(model, route_reason) if decision.get("light_only") else None
    adjusted = _apply_light(decision, vendor_prices=prices, **kwargs)
    if not adjusted["ok"]:
        return _stopped(str(adjusted["reason"]), extra={"downgraded": True} if adjusted.get("downgraded") else None)
    if adjusted.get("changed"):
        plan = adjusted
        model = adjusted["model"]
        route_reason = adjusted["route_reason"]
        decision = cap_decision(_decimals(ledger.get("spent") or {}), plan["reserve"], usage=usage)
        if decision["blocked"]:
            return _stopped("cb-06", alert=True, extra=decision)
    _ledger_add(
        ledger,
        plan["reserve"],
        {"task": kwargs["task"], "model": model, "status": "reserved", "cost": plan["reserve"], "warning": ""},
        usage=usage,
    )
    reply = kwargs["transport"](_request(model, kwargs["masked"], "primary", plan["primary_max"]))
    _log_call(model, kwargs["input_tokens"], reply.get("output_tokens"), plan["reserve"])
    billed = str(reply.get("model") or model)
    judged = _judge_primary(
        reply,
        plan["primary_max"],
        billed,
        kwargs["input_tokens"],
        plan["reserve"],
        cache_read_tokens=kwargs["cache_read_tokens"],
        cache_write_tokens=kwargs["cache_write_tokens"],
    )
    if judged["action"] == "release":
        _ledger_add(ledger, -plan["reserve"], {"task": kwargs["task"], "status": "released", "cost": -plan["reserve"]}, usage=usage)
        return _stopped(str(judged["reason"]))
    _ledger_add(
        ledger,
        judged["actual"] - plan["reserve"],
        {
            "task": kwargs["task"],
            "model": billed,
            "status": "posted",
            "cost": judged["actual"],
            "warning": ",".join(judged["warnings"]),
            "output_tokens": judged["out"],
        },
        usage=usage,
    )
    if judged["action"] == "block":
        return _stopped("max_tokens")
    answer = _finish_answer(
        judged["text"],
        kwargs,
        ledger=ledger,
        conn=None,
        model=billed,
        route_reason=route_reason,
        decision=decision,
        plan=plan,
        actual=judged["actual"],
        out=judged["out"],
        warnings=judged["warnings"],
    )
    if reply.get("provider"):
        answer["provider"] = reply.get("provider")
    answer["model"] = billed
    return answer


def cap_decision(spent: dict[str, Decimal], estimate: Decimal, *, usage: str) -> dict[str, Any]:
    """Warn at 70%, light-only at 90%, stop at 100% of every cap that applies."""
    warn = Decimal(policy_param("llm.cap_warn_ratio").value)
    light = Decimal(policy_param("llm.cap_light_only_ratio").value)
    stop = Decimal(policy_param("llm.cap_stop_ratio").value)
    caps = {
        "platform_day": Decimal(policy_param("llm.daily_cap_usd").value),
        "platform_month": Decimal(policy_param("llm.monthly_cap_usd").value),
        "tenant_day": Decimal(policy_param("llm.tenant_daily_cap_usd").value),
        "tenant_month": Decimal(policy_param("llm.tenant_monthly_cap_usd").value),
    }
    if usage == "chat":
        caps["role_month"] = Decimal("0")
    ratios: dict[str, Decimal] = {}
    for key, cap in caps.items():
        if key == "role_month":
            continue
        ratios[key] = (spent.get(key, Decimal("0")) + estimate) / cap
    if usage == "chat":
        role_cap = spent.get("role_cap")
        if role_cap is not None and role_cap > 0:
            ratios["role_month"] = (spent.get("role_month", Decimal("0")) + estimate) / role_cap
    worst = max(ratios.values()) if ratios else Decimal("0")
    if worst >= stop:
        return {"blocked": True, "reason": "cb-06", "light_only": False, "warn": True, "ratios": ratios}
    return {
        "blocked": False,
        "reason": None,
        "light_only": worst >= light,
        "warn": worst >= warn,
        "ratios": ratios,
    }


def _complete_locked(conn: Any, **kwargs: Any) -> dict[str, Any]:
    tenant_id = kwargs["tenant_id"]
    usage = kwargs["usage"]
    role_name = kwargs["role_name"]
    now = kwargs["now"]
    plan = kwargs["plan"]
    model = kwargs["model"]
    route_reason = kwargs["route_reason"]
    row_id = str(uuid4())
    # Read before the locked transaction: the price read commits and would drop the lock.
    prices = _vendor_prices(model, route_reason, conn, tenant_id)
    previous = getattr(conn, "autocommit", True)
    conn.autocommit = False
    try:
        with tenant_context(tenant_id):
            apply_connection_scope(conn)
            _lock(conn)
            spent = _spent(conn, tenant_id, kwargs["user_id"], role_name, usage, now)
            decision = cap_decision(spent, plan["reserve"], usage=usage)
            if decision["blocked"]:
                conn.rollback()
                return _stopped("cb-06", alert=True, extra=decision)
            kwargs["limit"] = int(policy_param("llm.light_max_context_tokens").value)
            adjusted = _apply_light(decision, vendor_prices=prices, **kwargs)
            if not adjusted["ok"]:
                conn.rollback()
                extra = {"downgraded": True} if adjusted.get("downgraded") else None
                return _stopped(str(adjusted["reason"]), extra=extra)
            if adjusted.get("changed"):
                plan = adjusted
                model = adjusted["model"]
                route_reason = adjusted["route_reason"]
                decision = cap_decision(spent, plan["reserve"], usage=usage)
                if decision["blocked"]:
                    conn.rollback()
                    return _stopped("cb-06", alert=True, extra=decision)
            day, month = _periods(now)
            _insert_spend(
                conn,
                row_id=row_id,
                tenant_id=tenant_id,
                client_id=kwargs["client_id"],
                user_id=kwargs["user_id"],
                role_name=role_name,
                task=kwargs["task"],
                model=model,
                usage=usage,
                input_tokens=kwargs["input_tokens"],
                output_tokens=plan["primary_max"],
                cost=plan["reserve"],
                warning=",".join(plan["warnings"]),
                day=day,
                month=month,
                status="reserved",
            )
            _add_platform(conn, day, month, plan["reserve"])
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.autocommit = previous
    reply = kwargs["transport"](_request(model, kwargs["masked"], "primary", plan["primary_max"]))
    _log_call(model, kwargs["input_tokens"], reply.get("output_tokens"), plan["reserve"])
    billed = str(reply.get("model") or model)
    judged = _judge_primary(
        reply,
        plan["primary_max"],
        billed,
        kwargs["input_tokens"],
        plan["reserve"],
        cache_read_tokens=kwargs["cache_read_tokens"],
        cache_write_tokens=kwargs["cache_write_tokens"],
    )
    if judged["action"] == "release":
        _release(conn, tenant_id, row_id, plan["reserve"], now)
        return _stopped(str(judged["reason"]))
    _settle(
        conn,
        tenant_id,
        row_id,
        plan["reserve"],
        judged["actual"],
        judged["out"],
        ",".join(judged["warnings"]),
        now,
        model=billed,
        provider=str(reply.get("provider") or ""),
    )
    if judged["action"] == "block":
        return _stopped("max_tokens")
    accepted = _finish_answer(
        judged["text"],
        kwargs,
        ledger=None,
        conn=conn,
        model=billed,
        route_reason=route_reason,
        decision=decision,
        plan=plan,
        actual=judged["actual"],
        out=judged["out"],
        warnings=judged["warnings"],
    )
    accepted["cost_usd"] = str(judged["actual"])
    if reply.get("provider"):
        accepted["provider"] = reply.get("provider")
    return accepted


def _finish_answer(
    text: str,
    kwargs: dict[str, Any],
    *,
    ledger: dict[str, Any] | None,
    conn: Any | None,
    model: str,
    route_reason: str,
    decision: dict[str, Any],
    plan: dict[str, Any],
    actual: Decimal,
    out: int,
    warnings: list[str],
) -> dict[str, Any]:
    from ptt_meta.agent_roles import verify_before_write

    verified = verify_before_write(text, kwargs["facts"], kwargs["gates"])
    if not verified["ok"]:
        return {
            "ok": False,
            "reason": "verifier_blocked",
            "text": verified["text"],
            "mismatches": list(verified["mismatches"]),
            "llm": False,
            "writes_meta": False,
            "model": model,
            "loosens_gates": False,
        }
    if not plan["needs_cross"]:
        return _ok_answer(verified["text"], model, route_reason, decision, warnings)
    hard, _reason = choose_model("analysis", kwargs["risk_tier"], cross_check=True)
    cross_in_cost, _ignored = quote(hard or "", out, 0)
    _cross_in_price, cross_out_price = _unit_prices(hard or "", 0)
    left = plan["reserve"] - actual - cross_in_cost
    cross_max = _affordable_tokens(left, cross_out_price)
    if hard is None or cross_max < 1:
        return _stopped("cross_check_unfunded")
    check = kwargs["transport"](_request(hard, mask_text(text), "cross_check", cross_max))
    _log_call(hard, check.get("input_tokens"), check.get("output_tokens"), None)
    cout = int(check.get("output_tokens") or 0)
    cin = int(check["input_tokens"]) if check.get("input_tokens") is not None else out
    cross_actual, cross_warnings = quote(hard, cin, cout)
    remainder = plan["reserve"] - actual
    if cout > cross_max or cross_actual > remainder:
        cross_warnings.append("actual_over_reserve")
    _book_cross(ledger, conn, kwargs, hard, cross_actual, cin, cout, cross_warnings)
    if cout > cross_max:
        return _stopped("max_tokens")
    if check.get("block") is True:
        return _stopped("llm_cross_check")
    answer = _ok_answer(verified["text"], model, route_reason, decision, warnings)
    answer["cross_cost_usd"] = str(cross_actual)
    return answer


def _ok_answer(text: str, model: str, route_reason: str, decision: dict[str, Any], warnings: list[str]) -> dict[str, Any]:
    return {
        "ok": True,
        "reason": route_reason,
        "text": text,
        "llm": True,
        "writes_meta": False,
        "model": model,
        "warn": decision["warn"],
        "light_only": decision["light_only"],
        "price_warnings": warnings,
        "tools": ("read_metrics", "read_memory"),
    }


def _book_cross(
    ledger: dict[str, Any] | None,
    conn: Any | None,
    kwargs: dict[str, Any],
    model: str,
    cost: Decimal,
    input_tokens: int,
    output_tokens: int,
    warnings: list[str],
) -> None:
    if ledger is not None:
        _ledger_add(
            ledger,
            cost,
            {
                "task": "cross_check",
                "model": model,
                "status": "posted",
                "cost": cost,
                "warning": ",".join(warnings),
                "output_tokens": output_tokens,
            },
            usage=kwargs["usage"],
        )
        return
    if conn is None:
        return
    row_id = str(uuid4())
    previous = getattr(conn, "autocommit", True)
    conn.autocommit = False
    try:
        with tenant_context(kwargs["tenant_id"]):
            apply_connection_scope(conn)
            _lock(conn)
            day, month = _periods(kwargs["now"])
            _insert_spend(
                conn,
                row_id=row_id,
                tenant_id=kwargs["tenant_id"],
                client_id=kwargs["client_id"],
                user_id=kwargs["user_id"],
                role_name=kwargs["role_name"],
                task="cross_check",
                model=model,
                usage=kwargs["usage"],
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cost=cost,
                warning=",".join(warnings),
                day=day,
                month=month,
                status="posted",
            )
            _add_platform(conn, day, month, cost)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.autocommit = previous


def _cache_cost(
    cost: Decimal,
    warnings: list[str],
    table: dict[str, Any],
    input_price: Decimal,
    key: str,
    tokens: int,
) -> tuple[Decimal, list[str]]:
    if not tokens:
        return cost, warnings
    raw = table.get(key)
    if raw is None:
        warnings.append(f"{key}_missing_used_input")
        price = input_price
    else:
        price = Decimal(raw)
    return cost + price * Decimal(tokens) / _MILLION, warnings


def _decimals(spent: dict[str, Any]) -> dict[str, Decimal]:
    return {key: Decimal(str(value)) for key, value in spent.items() if value is not None}


def _periods(now: datetime | None) -> tuple[Any, Any]:
    zone = ZoneInfo(str(policy_param("llm.cap_timezone").value))
    moment = now or datetime.now(zone)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=zone)
    else:
        moment = moment.astimezone(zone)
    day = moment.date()
    return day, day.replace(day=1)


def _log_call(model: str | None, input_tokens: int | None, output_tokens: Any, cost: Decimal | None) -> None:
    logger.info(
        "llm_call model=%s input_tokens=%s output_tokens=%s cost_usd=%s",
        model,
        input_tokens,
        output_tokens,
        None if cost is None else str(cost),
    )


def _sentence(reason: str) -> str:
    return _SENTENCES.get(reason, "Không dùng bản này.")


def _stopped(reason: str, *, alert: bool = False, extra: dict[str, Any] | None = None) -> dict[str, Any]:
    body = {
        "ok": False,
        "reason": reason,
        "text": _sentence(reason),
        "llm": False,
        "writes_meta": False,
        "model": None,
        "alert": {"channel": "in_app", "message": _sentence(reason), "sent": False, "audience": "admin"} if alert else None,
    }
    if extra:
        body["cap"] = {key: str(value) if isinstance(value, Decimal) else value for key, value in extra.items() if key != "ratios"}
    return body


def _lock(conn: Any) -> None:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT pg_advisory_xact_lock(('x' || substr(md5(%s), 1, 16))::bit(64)::bigint)",
            (_LOCK,),
        )


def _spent(conn: Any, tenant_id: str, user_id: str, role_name: str, usage: str, now: datetime | None) -> dict[str, Decimal]:
    day, month = _periods(now)
    with conn.cursor() as cur:
        cur.execute(
            "SELECT COALESCE(SUM(cost_usd), 0) FROM meta_llm_platform_spend WHERE period_kind = 'day' AND period_start = %s",
            (day,),
        )
        platform_day = Decimal(str(cur.fetchone()[0]))
        cur.execute(
            "SELECT COALESCE(SUM(cost_usd), 0) FROM meta_llm_platform_spend WHERE period_kind = 'month' AND period_start = %s",
            (month,),
        )
        platform_month = Decimal(str(cur.fetchone()[0]))
        cur.execute(
            """
            SELECT COALESCE(SUM(cost_usd), 0) FROM meta_llm_spend
            WHERE tenant_id = %s::uuid AND period_day = %s AND status IN ('reserved', 'posted')
            """,
            (tenant_id, day),
        )
        tenant_day = Decimal(str(cur.fetchone()[0]))
        cur.execute(
            """
            SELECT COALESCE(SUM(cost_usd), 0) FROM meta_llm_spend
            WHERE tenant_id = %s::uuid AND period_month = %s AND status IN ('reserved', 'posted')
            """,
            (tenant_id, month),
        )
        tenant_month = Decimal(str(cur.fetchone()[0]))
        role_month = Decimal("0")
        role_cap = None
        if usage == "chat":
            caps = policy_param("agents.role_monthly_cap_usd").value or {}
            if role_name in caps:
                role_cap = Decimal(caps[role_name])
            cur.execute(
                """
                SELECT COALESCE(SUM(cost_usd), 0) FROM meta_llm_spend
                WHERE tenant_id = %s::uuid AND user_id = %s AND role_name = %s
                  AND period_month = %s AND usage_kind = 'chat' AND status IN ('reserved', 'posted')
                """,
                (tenant_id, user_id, role_name, month),
            )
            role_month = Decimal(str(cur.fetchone()[0]))
    spent = {
        "platform_day": platform_day,
        "platform_month": platform_month,
        "tenant_day": tenant_day,
        "tenant_month": tenant_month,
        "role_month": role_month,
    }
    if role_cap is not None:
        spent["role_cap"] = role_cap
    return spent


def _insert_spend(conn: Any, **kwargs: Any) -> None:
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO meta_llm_spend (
                id, tenant_id, client_id, user_id, role_name, task_name, model_name,
                usage_kind, input_tokens, output_tokens, cost_usd, price_warning,
                period_day, period_month, status
            ) VALUES (
                %s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s,
                %s, %s, %s, %s, %s, %s, %s, %s
            )
            """,
            (
                kwargs["row_id"],
                kwargs["tenant_id"],
                kwargs["client_id"],
                kwargs["user_id"],
                kwargs["role_name"],
                kwargs["task"],
                kwargs["model"],
                kwargs["usage"],
                kwargs["input_tokens"],
                kwargs["output_tokens"],
                kwargs["cost"],
                kwargs["warning"],
                kwargs["day"],
                kwargs["month"],
                kwargs["status"],
            ),
        )


def _add_platform(conn: Any, day: Any, month: Any, delta: Decimal) -> None:
    with conn.cursor() as cur:
        for kind, start in (("day", day), ("month", month)):
            cur.execute(
                """
                INSERT INTO meta_llm_platform_spend (period_kind, period_start, cost_usd)
                VALUES (%s, %s, %s)
                ON CONFLICT (period_kind, period_start)
                DO UPDATE SET cost_usd = meta_llm_platform_spend.cost_usd + EXCLUDED.cost_usd
                """,
                (kind, start, delta),
            )


def _release(conn: Any, tenant_id: str, row_id: str, estimate: Decimal, now: datetime | None) -> None:
    previous = getattr(conn, "autocommit", True)
    conn.autocommit = False
    try:
        with tenant_context(tenant_id):
            apply_connection_scope(conn)
            _lock(conn)
            day, month = _periods(now)
            with conn.cursor() as cur:
                cur.execute("DELETE FROM meta_llm_spend WHERE id = %s::uuid", (row_id,))
            _add_platform(conn, day, month, -estimate)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.autocommit = previous


def _settle(
    conn: Any,
    tenant_id: str,
    row_id: str,
    estimate: Decimal,
    actual: Decimal,
    output_tokens: int,
    warning: str,
    now: datetime | None,
    model: str = "",
    provider: str = "",
) -> None:
    previous = getattr(conn, "autocommit", True)
    conn.autocommit = False
    try:
        with tenant_context(tenant_id):
            apply_connection_scope(conn)
            _lock(conn)
            day, month = _periods(now)
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE meta_llm_spend
                    SET cost_usd = %s, output_tokens = %s, price_warning = %s, status = 'posted'
                    WHERE id = %s::uuid
                    """,
                    (actual, output_tokens, warning, row_id),
                )
                if model or provider:
                    cur.execute(
                        """
                        SELECT 1 FROM information_schema.columns
                        WHERE table_name = 'meta_llm_spend' AND column_name = 'provider'
                        """
                    )
                    if cur.fetchone():
                        cur.execute(
                            """
                            UPDATE meta_llm_spend
                            SET model_name = COALESCE(NULLIF(%s, ''), model_name),
                                provider = NULLIF(%s, '')
                            WHERE id = %s::uuid
                            """,
                            (model, provider, row_id),
                        )
            _add_platform(conn, day, month, actual - estimate)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.autocommit = previous

