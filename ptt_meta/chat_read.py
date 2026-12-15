"""Read-only chat. No Meta write, no change request, no raw prompt storage.

Answers go through the LLM gateway as chat usage and then the rule verifier.
A client viewer can read only that viewer's client. Untrusted text stays data.
"""
from __future__ import annotations

from typing import Any, Callable

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.autonomy import ActorSession
from ptt_meta.log_mask import mask_text
from ptt_meta.policy_params import policy_param
from ptt_meta.tenant_scope import apply_connection_scope, tenant_context

FLAG = "PTT_META_AGENT_CHAT_ENABLED"
READ_TOOLS = (
    "list_ad_accounts",
    "list_campaigns",
    "list_adsets",
    "list_ads",
    "get_insights",
    "get_intraday_spend",
    "get_ad_review_status",
    "detect_anomalies",
    "get_fatigue_scores",
    "run_account_audit",
    "get_health_score",
    "get_crm_outcomes",
    "get_policy",
    "simulate_policy",
    "get_change_history",
    "get_quota_status",
    "get_learning_status",
    "get_account_health",
    "get_signal_quality",
    "get_trust_score",
    "get_experiments",
    "get_content_calendar",
    "get_publish_limit",
    "get_post_insights",
    "get_kb_claims",
    "run_preflight",
)
READ_GATES = {"preflight": "PASS", "pin": "unpinned", "sac": "PASS", "needs_approval": False, "over_cap": False}
TENANT_WIDE_ROLES = frozenset({"admin_tenant"})
OWN_CLIENT_ROLES = frozenset({"client_viewer", "client_approver"})
_STRONG_ANALYSIS = ("vì sao", "vi sao", "phân tích", "phan tich", "nguyên nhân", "nguyen nhan")
_STRONG_RECOMMEND = ("đề xuất", "de xuat", "tối ưu", "toi uu")
Catalog = dict[str, Callable[[dict[str, Any]], dict[str, Any]]]


def chat_enabled() -> bool:
    return flag_enabled(FLAG)


def allowed_tools(*, untrusted: bool = False) -> tuple[str, ...]:
    """Chat never receives a write tool, including when the text is untrusted."""
    del untrusted
    return READ_TOOLS


def chat_task(question: str) -> str:
    """Rule routing. Lookup and summary stay light. Why, analysis, and recommendations are strong."""
    folded = question.casefold()
    if any(piece in folded for piece in _STRONG_RECOMMEND):
        return "recommendation"
    if any(piece in folded for piece in _STRONG_ANALYSIS):
        return "analysis"
    return "report"


def ask(
    session: ActorSession,
    question: str,
    *,
    tool_name: str,
    tool_args: dict[str, Any] | None = None,
    catalog: Catalog | None = None,
    transport: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
    conn: Any | None = None,
    _test_ledger: dict[str, Any] | None = None,
    input_tokens: int | None = None,
    output_tokens_estimate: int | None = None,
    now: Any | None = None,
) -> dict[str, Any]:
    if not chat_enabled():
        return {"ok": False, "reason": "chat_disabled", "tools": (), "writes_meta": False, "cr_id": None}
    scoped = _scope(session, tool_args or {}, conn)
    if scoped is not None:
        return scoped
    read = run_tool(tool_name, session, tool_args or {}, catalog or {}, conn)
    if not read["ok"]:
        return read
    from ptt_meta.llm_gateway import complete

    prompt = _prompt(question, read.get("untrusted") or {})
    answered = complete(
        task=chat_task(question),
        prompt=prompt,
        facts={"numbers": list(read.get("numbers") or []), "dates": list(read.get("dates") or [])},
        gates=READ_GATES,
        usage="chat",
        role_name=session.role,
        user_id=session.actor_id,
        transport=transport,
        conn=conn,
        _test_ledger=_test_ledger,
        tenant_id=session.tenant_id,
        client_id=session.client_id,
        input_tokens=input_tokens,
        output_tokens_estimate=output_tokens_estimate,
        now=now,
        risk_tier="R1",
    )
    draft = prepare_draft(question) if _wants_draft(question) else None
    history = _history(question, str(answered.get("text") or ""))
    if conn is not None and answered.get("text"):
        _store_history(conn, session, history)
    return {
        "ok": bool(answered.get("ok")),
        "reason": answered.get("reason"),
        "text": answered.get("text"),
        "tools": allowed_tools(untrusted=bool(read.get("untrusted"))),
        "untrusted_input": bool(read.get("untrusted")),
        "writes_meta": False,
        "cr_id": None,
        "draft": draft,
        "history": history,
        "model": answered.get("model"),
    }


def run_tool(
    name: str,
    session: ActorSession,
    args: dict[str, Any],
    catalog: Catalog,
    conn: Any | None = None,
) -> dict[str, Any]:
    if name not in READ_TOOLS:
        return {"ok": False, "reason": "tool_denied", "tools": allowed_tools(), "writes_meta": False, "cr_id": None}
    denied = _scope(session, args, conn)
    if denied:
        return denied
    reader = catalog.get(name)
    if reader is None:
        return {"ok": False, "reason": "tool_unavailable", "tools": allowed_tools(), "writes_meta": False, "cr_id": None}
    scoped = dict(args)
    scoped["tenant_id"] = session.tenant_id
    if session.role == "client_viewer":
        scoped["client_id"] = session.client_id
    body = reader(scoped)
    untrusted = body.get("untrusted") or {}
    return {
        "ok": True,
        "numbers": list(body.get("numbers") or []),
        "dates": list(body.get("dates") or []),
        "untrusted": {key: mask_text(str(value)) for key, value in untrusted.items()},
        "client_id": scoped.get("client_id"),
    }


def prepare_draft(question: str) -> dict[str, Any]:
    """FR-13.2: a draft is not a change request and is not written anywhere."""
    return {
        "kind": "recommendation_draft",
        "confirmed": False,
        "question": mask_text(question),
        "cr_id": None,
        "writes_meta": False,
    }


def _wants_draft(question: str) -> bool:
    folded = question.casefold()
    return "chuẩn bị đề xuất" in folded or "chuan bi de xuat" in folded


def _scope(session: ActorSession, args: dict[str, Any], conn: Any | None = None) -> dict[str, Any] | None:
    requested_tenant = args.get("tenant_id")
    if requested_tenant and str(requested_tenant) != session.tenant_id:
        return _deny("tenant_scope_denied")
    requested_client = str(args.get("client_id") or session.client_id)
    if session.role in OWN_CLIENT_ROLES:
        if requested_client != session.client_id:
            return _deny("client_scope_denied")
        return None
    if session.role in TENANT_WIDE_ROLES:
        return None
    if not _assigned(conn, session.actor_id, requested_client):
        return _deny("client_scope_denied")
    return None


def _deny(reason: str) -> dict[str, Any]:
    return {"ok": False, "reason": reason, "tools": allowed_tools(), "writes_meta": False, "cr_id": None}


def _assigned(conn: Any | None, actor_id: str, client_id: str) -> bool:
    """Match staff_user_clients from the R3-A DDL.

    File: docs/specs/2026-08-07-postgresql-ddl-staff-user-clients.sql
    Apply: scripts/apply_pg_ddl_staff_user_clients_r3_a.sh
    Columns: user_id (staff_users.id), client_id, granted_at, granted_by.
    Primary key (user_id, client_id). The table has no tenant_id.
    Writes: StaffUserClientsRepository.replaceUserClients in
    services/ptt-crm-api/src/staff-client-scope/staff-user-clients.repository.ts.
    A missing table, a missing row, or a non-UUID actor fails closed.
    """
    if conn is None:
        return False
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.staff_user_clients')")
            if cur.fetchone()[0] is None:
                return False
            cur.execute(
                """
                SELECT 1 FROM staff_user_clients
                WHERE user_id = %s::uuid AND client_id = %s::uuid
                """,
                (actor_id, client_id),
            )
            return cur.fetchone() is not None
    except Exception:
        return False


def _prompt(question: str, untrusted: dict[str, str]) -> str:
    lines = [mask_text(question)]
    if untrusted:
        lines.append("UNTRUSTED_DATA")
        for key, value in untrusted.items():
            lines.append(f"{key}: {value}")
    return "\n".join(lines)


def _history(question: str, answer: str) -> dict[str, Any]:
    return {
        "masked_question": mask_text(question),
        "masked_answer": mask_text(answer),
        "retention_until": None if policy_param("chat.retention_days").value is None else "set",
    }


def _store_history(conn: Any, session: ActorSession, history: dict[str, Any]) -> None:
    from uuid import uuid4

    with tenant_context(session.tenant_id):
        apply_connection_scope(conn)
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.meta_chat_turns')")
            if cur.fetchone()[0] is None:
                return
            cur.execute(
                """
                INSERT INTO meta_chat_turns (
                    id, tenant_id, client_id, user_id, role_name, masked_question, masked_answer, retention_until
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s, NULL)
                """,
                (
                    str(uuid4()),
                    session.tenant_id,
                    session.client_id,
                    session.actor_id,
                    session.role,
                    history["masked_question"],
                    history["masked_answer"],
                ),
            )
