"""LLM gateway. Models and caps come from policy_params. This module does not open a socket.

A caller passes a transport. The default transport reads ANTHROPIC_API_KEY and
returns an error. Tests pass a mock. Output is masked, priced, and then checked
by the rule verifier. A model cross-check can only add a block.
"""
from __future__ import annotations

import logging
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
TEMPLATE = "Chưa có lời diễn giải. Dùng số liệu đã kiểm."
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


def quote(
    model: str,
    input_tokens: int,
    output_tokens: int,
    *,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
) -> tuple[Decimal, list[str]]:
    table = policy_param("llm.prices").value["usd_per_million"][model]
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


def narrate(
    role: str,
    *,
    text: str = "",
    facts: dict[str, Any] | None = None,
    gates: dict[str, Any] | None = None,
    risk_tier: str | None = None,
    transport: Transport | None = None,
    conn: Any | None = None,
    spent: dict[str, Decimal] | None = None,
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
        spent=spent,
        tenant_id=tenant_id,
        client_id=client_id,
        user_id=user_id,
        input_tokens=input_tokens,
        output_tokens_estimate=output_tokens_estimate,
        now=now,
    )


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
    spent: dict[str, Decimal] | None = None,
    tenant_id: str | None = None,
    client_id: str | None = None,
    user_id: str = "",
    input_tokens: int | None = None,
    output_tokens_estimate: int | None = None,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
    now: datetime | None = None,
    cross_check: bool = True,
) -> dict[str, Any]:
    if not llm_enabled():
        return _stopped("llm_disabled")
    if task in MEDIA_TASKS:
        return _stopped("media_not_configured")
    provider = policy_param("agents.model_routing.provider").value
    if provider != "anthropic" or policy_param("agents.model_routing.fallback_provider").value is not None:
        return _stopped("provider_rejected")
    if usage == "chat" and role_name not in (policy_param("agents.role_monthly_cap_usd").value or {}):
        return _stopped("role_unmapped", extra={"role_name": role_name})
    masked = mask_text(prompt)
    model, route_reason = choose_model(task, risk_tier)
    if model is None:
        return _stopped("unknown_task")
    if input_tokens is None:
        return _stopped("token_estimate_required")
    limit = int(policy_param("llm.light_max_context_tokens").value)
    if model == policy_param("agents.model_routing.light").value and input_tokens > limit:
        return _stopped("light_context_exceeded")
    output_tokens = 0 if output_tokens_estimate is None else output_tokens_estimate
    estimate, price_warnings = quote(
        model,
        input_tokens,
        output_tokens,
        cache_read_tokens=cache_read_tokens,
        cache_write_tokens=cache_write_tokens,
    )
    if output_tokens_estimate is None:
        estimate = max(estimate, Decimal(policy_param("llm.task_cap_usd").value))
        price_warnings.append("output_unknown_reserved_task_cap")
    if estimate > Decimal(policy_param("llm.task_cap_usd").value):
        return _stopped("task_cap")
    if conn is None and spent is None:
        return _stopped("ledger_required")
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
            output_tokens=output_tokens,
            estimate=estimate,
            price_warnings=price_warnings,
            transport=transport or default_transport,
            now=now,
            cross_check=cross_check,
            cache_read_tokens=cache_read_tokens,
            cache_write_tokens=cache_write_tokens,
        )
    decision = cap_decision(_decimals(spent or {}), estimate, usage=usage)
    if decision["blocked"]:
        return _stopped(decision["reason"], alert=decision["reason"] == "cb-06", extra=decision)
    forced = decision["light_only"]
    if forced:
        model, route_reason = choose_model(task, risk_tier, light_only=True)
        if input_tokens > limit:
            return _stopped("light_context_exceeded", extra={"downgraded": True})
        estimate, price_warnings = quote(model, input_tokens, output_tokens)
    reply = (transport or default_transport)({"model": model, "prompt": masked, "purpose": "primary"})
    _log_call(model, input_tokens, reply.get("output_tokens"), estimate)
    if not reply.get("ok"):
        return _stopped(str(reply.get("reason") or "llm_error"))
    return _accept_text(
        str(reply.get("text") or ""),
        facts or {},
        gates,
        model=model,
        route_reason=route_reason,
        decision=decision,
        price_warnings=price_warnings,
        risk_tier=risk_tier,
        transport=transport or default_transport,
        masked=masked,
        cross_check=cross_check and not forced,
        input_tokens=input_tokens,
    )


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
    estimate = kwargs["estimate"]
    usage = kwargs["usage"]
    role_name = kwargs["role_name"]
    now = kwargs["now"]
    row_id = str(uuid4())
    previous = getattr(conn, "autocommit", True)
    conn.autocommit = False
    try:
        with tenant_context(tenant_id):
            apply_connection_scope(conn)
            _lock(conn)
            spent = _spent(conn, tenant_id, kwargs["user_id"], role_name, usage, now)
            decision = cap_decision(spent, estimate, usage=usage)
            if decision["blocked"]:
                conn.rollback()
                return _stopped("cb-06", alert=True, extra=decision)
            model = kwargs["model"]
            route_reason = kwargs["route_reason"]
            input_tokens = kwargs["input_tokens"]
            limit = int(policy_param("llm.light_max_context_tokens").value)
            if decision["light_only"]:
                model, route_reason = choose_model(kwargs["task"], kwargs["risk_tier"], light_only=True)
                if input_tokens > limit:
                    conn.rollback()
                    return _stopped("light_context_exceeded", extra={"downgraded": True})
                estimate, warnings = quote(model, input_tokens, kwargs["output_tokens"])
                kwargs["price_warnings"] = warnings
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
                input_tokens=input_tokens,
                output_tokens=kwargs["output_tokens"],
                cost=estimate,
                warning=",".join(kwargs["price_warnings"]),
                day=day,
                month=month,
                status="reserved",
            )
            _add_platform(conn, day, month, estimate)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.autocommit = previous
    reply = kwargs["transport"]({"model": model, "prompt": kwargs["masked"], "purpose": "primary"})
    _log_call(model, input_tokens, reply.get("output_tokens"), estimate)
    if not reply.get("ok"):
        _release(conn, tenant_id, row_id, estimate, now)
        return _stopped(str(reply.get("reason") or "llm_error"))
    actual_out = int(reply.get("output_tokens") if reply.get("output_tokens") is not None else kwargs["output_tokens"])
    actual, warnings = quote(
        model,
        int(reply.get("input_tokens") if reply.get("input_tokens") is not None else input_tokens),
        actual_out,
        cache_read_tokens=int(reply.get("cache_read_tokens") or kwargs["cache_read_tokens"]),
        cache_write_tokens=int(reply.get("cache_write_tokens") or kwargs["cache_write_tokens"]),
    )
    _settle(conn, tenant_id, row_id, estimate, actual, actual_out, ",".join(warnings), now)
    cross_id = None
    cross_reserve = Decimal(policy_param("llm.task_cap_usd").value)
    tiers = set(policy_param("llm.strong_hard_risk_tiers").value or ())
    if kwargs["cross_check"] and not decision["light_only"] and kwargs["risk_tier"] in tiers:
        cross_id = _try_reserve(
            conn,
            tenant_id=tenant_id,
            client_id=kwargs["client_id"],
            user_id=kwargs["user_id"],
            role_name=role_name,
            task="cross_check",
            model=policy_param("agents.model_routing.strong_hard").value,
            usage="background",
            cost=cross_reserve,
            now=now,
        )
    accepted = _accept_text(
        str(reply.get("text") or ""),
        kwargs["facts"],
        kwargs["gates"],
        model=model,
        route_reason=route_reason,
        decision=decision,
        price_warnings=warnings,
        risk_tier=kwargs["risk_tier"],
        transport=kwargs["transport"],
        masked=kwargs["masked"],
        cross_check=cross_id is not None,
        input_tokens=input_tokens,
    )
    accepted["cost_usd"] = str(actual)
    if cross_id is not None:
        usage = accepted.get("cross_usage") or {}
        if usage.get("input_tokens") is None:
            _release(conn, tenant_id, cross_id, cross_reserve, now)
        else:
            cross_cost, cross_warnings = quote(
                str(usage["model"]),
                int(usage["input_tokens"]),
                int(usage.get("output_tokens") or 0),
            )
            _settle(conn, tenant_id, cross_id, cross_reserve, cross_cost, int(usage.get("output_tokens") or 0), ",".join(cross_warnings), now)
            accepted["cross_cost_usd"] = str(cross_cost)
    return accepted


def _accept_text(
    text: str,
    facts: dict[str, Any],
    gates: dict[str, Any] | None,
    *,
    model: str,
    route_reason: str,
    decision: dict[str, Any],
    price_warnings: list[str],
    risk_tier: str | None,
    transport: Transport,
    masked: str,
    cross_check: bool,
    input_tokens: int,
) -> dict[str, Any]:
    from ptt_meta.agent_roles import verify_before_write

    verified = verify_before_write(text, facts, gates)
    extra_block = None
    cross_usage = None
    if verified["ok"] and cross_check and risk_tier in set(policy_param("llm.strong_hard_risk_tiers").value or ()):
        extra_block, cross_usage = _cross_block(transport, text, risk_tier)
    if not verified["ok"] or extra_block:
        mismatches = list(verified["mismatches"])
        if extra_block:
            mismatches.append(extra_block)
        return {
            "ok": False,
            "reason": "verifier_blocked" if not verified["ok"] else extra_block,
            "text": verified["text"] if not verified["ok"] else TEMPLATE,
            "mismatches": mismatches,
            "llm": False,
            "writes_meta": False,
            "model": model,
            "loosens_gates": False,
            "cross_usage": cross_usage,
        }
    return {
        "ok": True,
        "reason": route_reason,
        "text": verified["text"],
        "llm": True,
        "writes_meta": False,
        "model": model,
        "warn": decision["warn"],
        "light_only": decision["light_only"],
        "price_warnings": price_warnings,
        "tools": ("read_metrics", "read_memory"),
        "cross_usage": cross_usage,
    }


def _cross_block(transport: Transport, text: str, risk_tier: str | None) -> tuple[str | None, dict[str, Any] | None]:
    """A second model may add a block. It cannot clear a block the rule verifier already made."""
    hard, _reason = choose_model("analysis", risk_tier, cross_check=True)
    check = transport({"model": hard, "prompt": mask_text(text), "purpose": "cross_check"})
    _log_call(hard, check.get("input_tokens"), check.get("output_tokens"), None)
    usage = {"model": hard, "input_tokens": check.get("input_tokens"), "output_tokens": check.get("output_tokens")}
    if check.get("block") is True:
        return "llm_cross_check", usage
    return None, usage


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


def _stopped(reason: str, *, alert: bool = False, extra: dict[str, Any] | None = None) -> dict[str, Any]:
    body = {
        "ok": False,
        "reason": reason,
        "text": TEMPLATE,
        "llm": False,
        "writes_meta": False,
        "model": None,
        "alert": {"channel": "in_app", "message": TEMPLATE, "sent": False, "audience": "admin"} if alert else None,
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


def _try_reserve(conn: Any, **kwargs: Any) -> str | None:
    row_id = str(uuid4())
    previous = getattr(conn, "autocommit", True)
    conn.autocommit = False
    try:
        with tenant_context(kwargs["tenant_id"]):
            apply_connection_scope(conn)
            _lock(conn)
            spent = _spent(conn, kwargs["tenant_id"], kwargs["user_id"], kwargs["role_name"], kwargs["usage"], kwargs["now"])
            decision = cap_decision(spent, kwargs["cost"], usage=kwargs["usage"])
            if decision["blocked"] or decision["light_only"]:
                conn.rollback()
                return None
            day, month = _periods(kwargs["now"])
            _insert_spend(
                conn,
                row_id=row_id,
                tenant_id=kwargs["tenant_id"],
                client_id=kwargs["client_id"],
                user_id=kwargs["user_id"],
                role_name=kwargs["role_name"],
                task=kwargs["task"],
                model=kwargs["model"],
                usage=kwargs["usage"],
                input_tokens=0,
                output_tokens=0,
                cost=kwargs["cost"],
                warning="cross_check_reserve",
                day=day,
                month=month,
                status="reserved",
            )
            _add_platform(conn, day, month, kwargs["cost"])
        conn.commit()
        return row_id
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.autocommit = previous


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
            _add_platform(conn, day, month, actual - estimate)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.autocommit = previous

