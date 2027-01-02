"""Signed internal routes for Content Agent E3. Nest calls these through the same signature as cr_api.

Flags are checked before any database access. Generation needs both the generation flag and the LLM flag.
The verifier flag is separate. Staff identity and client scope come from the signed headers.
"""
from __future__ import annotations

import json
import re
from typing import Any, Mapping

from ptt_meta.content_claim_verifier import VerifierError, load_claim_sets, require_verifier, verifier_enabled, verify_text
from ptt_meta.content_generation import AlreadyGenerated, ContentGeneration, GenerationError, generation_enabled
from ptt_meta.content_llm_transport import content_llm_transport

_ITEM = r"[0-9a-fA-F-]{36}"
_MODEL_ROUTE = re.compile(rf"^/content-generation/items/{_ITEM}/(caption|reels|variants)$")
ROUTES = (
    ("POST", re.compile(r"^/content-generation/briefs$"), "generation", "write"),
    ("POST", re.compile(rf"^/content-generation/items/(?P<item_id>{_ITEM})/caption$"), "generation", "write"),
    ("POST", re.compile(rf"^/content-generation/items/(?P<item_id>{_ITEM})/reels$"), "generation", "write"),
    ("POST", re.compile(rf"^/content-generation/items/(?P<item_id>{_ITEM})/variants$"), "generation", "write"),
    ("POST", re.compile(rf"^/content-generation/items/(?P<item_id>{_ITEM})/draft$"), "generation", "write"),
    ("GET", re.compile(rf"^/content-generation/items/(?P<item_id>{_ITEM})$"), "generation", "read"),
    ("GET", re.compile(r"^/content-generation/items$"), "generation", "read"),
    ("POST", re.compile(rf"^/content-generation/items/(?P<item_id>{_ITEM})/verify$"), "verifier", "write"),
)


def calls_model(method: str, path: str) -> bool:
    """True for the routes that wait for a model. Keep in step with meta-gd3-forward.ts."""
    return method.upper() == "POST" and _MODEL_ROUTE.fullmatch(path) is not None


def _status(code: str) -> int:
    if code == "generation_in_progress":
        return 409
    if code.endswith("_disabled"):
        return 404
    if code in {"client_not_found", "slot_not_found", "item_not_found", "not_found"}:
        return 404
    if code in {"client_scope_denied", "forbidden"}:
        return 403
    return 400


def _scope_ok(who: Any, client_id: str) -> bool:
    if who.kind != "staff":
        return False
    if who.client_scope == "*":
        return True
    return client_id.lower() in {str(item).lower() for item in who.client_scope}


def dispatch_content(deps: Any, who: Any, method: str, path: str, query: Mapping[str, str],
                     body: bytes, *, model_slots_full: bool = False) -> tuple[int, dict[str, Any]]:
    matched = None
    params: dict[str, str] = {}
    known = False
    for route_method, pattern, flag, access in ROUTES:
        found = pattern.fullmatch(path)
        if found:
            known = True
            if route_method == method.upper():
                matched = (flag, access)
                params = found.groupdict()
                break
    if matched is None:
        return (405 if known else 404), {"error": "method_not_allowed" if known else "not_found"}
    flag, access = matched
    if flag == "generation" and not generation_enabled(deps.environ):
        return 404, {"error": "content_generation_disabled"}
    if flag == "verifier" and not verifier_enabled(deps.environ):
        return 404, {"error": "content_claim_verifier_disabled"}
    if who.kind != "staff":
        return 404, {"error": "not_found"}
    if deps.connect is None:
        return 503, {"error": "content_unavailable"}
    payload: dict[str, Any] = {}
    if method.upper() == "POST":
        try:
            payload = json.loads(body.decode("utf-8") or "{}") if body else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            return 400, {"error": "body_invalid"}
        if not isinstance(payload, dict):
            return 400, {"error": "body_invalid"}
    client_id = str(payload.get("client_id") or query.get("client_id") or "")
    if not client_id:
        return 400, {"error": "client_id_required"}
    if not _scope_ok(who, client_id):
        return 403, {"error": "client_scope_denied"}
    service = ContentGeneration(deps.connect, transport=content_llm_transport)
    try:
        if model_slots_full:
            # Flags and scope are already checked. A duplicate of a running item still gets 409.
            with service._item_lock(who.tenant, client_id, params.get("item_id") or ""):
                return 503, {"error": "generation_busy"}
        if path == "/content-generation/briefs":
            return 200, {"ok": True, "item": service.save_brief(who.tenant, client_id, payload, actor=who.actor)}
        if path == "/content-generation/items" and method.upper() == "GET":
            return 200, {"ok": True, "rows": service.list_items(who.tenant, client_id)}
        item_id = params.get("item_id") or ""
        regenerate = payload.get("regenerate") is True
        if path.endswith("/caption"):
            return 200, {"ok": True, "item": service.generate_caption(who.tenant, client_id, item_id, actor=who.actor, regenerate=regenerate)}
        if path.endswith("/reels"):
            return 200, {"ok": True, "item": service.generate_reels(who.tenant, client_id, item_id, actor=who.actor, regenerate=regenerate)}
        if path.endswith("/variants"):
            return 200, {"ok": True, "item": service.generate_variant(
                who.tenant, client_id, item_id, actor=who.actor, variable=str(payload.get("variant_variable") or ""), regenerate=regenerate)}
        if path.endswith("/draft"):
            return 200, {"ok": True, "item": service.update_draft(who.tenant, client_id, item_id, payload)}
        if path.endswith("/verify"):
            require_verifier()
            return 200, {"ok": True, "item": _verify_item(deps, who.tenant, client_id, item_id)}
        return 200, {"ok": True, "item": service.get_item(who.tenant, client_id, item_id)}
    except AlreadyGenerated as exc:
        return 409, {"error": exc.code, "generated_at": exc.generated_at}
    except (GenerationError, VerifierError) as exc:
        return _status(exc.code), {"error": exc.code, **({"detail": exc.detail} if exc.detail else {})}


def _verify_item(deps: Any, tenant_id: str, client_id: str, item_id: str) -> dict[str, Any]:
    """Run the code verifier and store the verdict. Status stays draft, including NEEDS_EDIT."""
    service = ContentGeneration(deps.connect)
    # Reading a draft needs the generation flag in get_item. The verifier flag is enough to re-check, so read directly.
    conn = deps.connect()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)",
                (tenant_id,),
            )
            cur.execute(
                """
                SELECT i.caption, i.script, i.claims_used, i.status, c.planned_at
                FROM content_items i
                LEFT JOIN content_calendar c ON c.tenant_id = i.tenant_id AND c.id = i.calendar_id
                WHERE i.tenant_id = %s::uuid AND i.client_id = %s::uuid AND i.id = %s::uuid
                """,
                (tenant_id, client_id, item_id),
            )
            row = cur.fetchone()
            if row is None:
                raise GenerationError("item_not_found")
            planned = row[4].date() if hasattr(row[4], "date") else row[4]
            valid, stale = load_claim_sets(cur, tenant_id=tenant_id, client_id=client_id, as_of=planned)
            text = " ".join(part for part in (row[0], row[1]) if part)
            checked = verify_text(text, claims=valid, stale_claims=stale, claims_used=row[2] or [], planned_on=planned)
            cur.execute(
                """
                UPDATE content_items
                SET claim_verdict = %s, claim_check = %s::jsonb, claim_checked_at = NOW(), status = 'draft', updated_at = NOW()
                WHERE tenant_id = %s::uuid AND client_id = %s::uuid AND id = %s::uuid
                """,
                (checked["verdict"], json.dumps(checked, ensure_ascii=False), tenant_id, client_id, item_id),
            )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    del service
    return {"id": item_id, "status": "draft", "claim_verdict": checked["verdict"], "claim_check": checked}
