"""Read-only MetaGateway (T0.5, FR-9.6, FR-9.9, FR-9.16).

Graph reads go through here only when PTT_META_AGENT_GATEWAY_ENABLED is on.
The token is decrypted here and is not written to meta_api_calls or logs.
Quota points and the block time come from Appendix E. The operating tier is
configuration (access_tier or PTT_META_GATEWAY_QUOTA_POINTS), not a guess.
"""
from __future__ import annotations

import json
import logging
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from typing import Any, Callable

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, record_audit
from ptt_meta.graph_version import GRAPH_VERSION_UNSET, graph_api_version

logger = logging.getLogger(__name__)

GATEWAY_FLAG = "PTT_META_AGENT_GATEWAY_ENABLED"
READ_POINTS = 1
WINDOW_SECONDS = 300
LIMITED_POINTS = 60
FULL_POINTS = 9000
LIMITED_BLOCK_SECONDS = 300
FULL_BLOCK_SECONDS = 60
EDIT_BLOCK_SECONDS = 30

Transport = Callable[[str], tuple[int, dict[str, Any]]]


@dataclass(frozen=True)
class ApiCallRecord:
    request_id: str
    ad_account_id: str
    endpoint: str
    method: str
    points_est: int
    error_code: str | None
    error_subcode: str | None
    latency_ms: int
    internal_error: str | None = None
    backoff_seconds: int | None = None


_calls: list[ApiCallRecord] = []
_quota: dict[str, list[float]] = {}
_clock: Callable[[], float] = time.monotonic
_transport: Transport | None = None


def gateway_enabled() -> bool:
    return flag_enabled(GATEWAY_FLAG)


def recorded_calls() -> list[ApiCallRecord]:
    return list(_calls)


def reset_gateway_state() -> None:
    _calls.clear()
    _quota.clear()
    global _transport
    _transport = None


def set_clock(clock: Callable[[], float] | None) -> None:
    global _clock
    _clock = clock or time.monotonic


def set_transport(transport: Transport | None) -> None:
    global _transport
    _transport = transport


def quota_limit(access_tier: str | None, environ: dict[str, str] | None = None) -> int | None:
    import os

    source = environ if environ is not None else os.environ
    raw = str(source.get("PTT_META_GATEWAY_QUOTA_POINTS") or "").strip()
    if raw.isdigit() and int(raw) > 0:
        return int(raw)
    tier = (access_tier or "").strip().lower()
    if tier == "limited":
        return LIMITED_POINTS
    if tier == "full":
        return FULL_POINTS
    return None


def block_seconds(access_tier: str | None, kind: str) -> int:
    if kind == "edit":
        return EDIT_BLOCK_SECONDS
    if (access_tier or "").strip().lower() == "full":
        return FULL_BLOCK_SECONDS
    return LIMITED_BLOCK_SECONDS


def classify_graph_error(body: dict[str, Any] | None) -> tuple[str | None, str | None, str | None]:
    """Return (internal_code, meta_code, meta_subcode). None internal means success."""
    if not isinstance(body, dict):
        return "E_META_VALIDATION", None, None
    err = body.get("error")
    if not isinstance(err, dict):
        return None, None, None
    code = err.get("code")
    subcode = err.get("error_subcode")
    code_text = str(code) if code is not None else None
    sub_text = str(subcode) if subcode is not None else None
    if code in (190, 102) or code_text in {"190", "102"}:
        return "E_AUTH", code_text, sub_text
    if code in (80004,) or code_text == "80004" or code in (4,) or code_text == "4":
        return "E_RATE_LIMIT", code_text, sub_text
    if code in (613,) or code_text == "613":
        return "E_EDIT_TOO_SOON", code_text, sub_text
    return "E_META_VALIDATION", code_text, sub_text


def _recent(ad_account_id: str) -> list[float]:
    now = _clock()
    recent = [stamp for stamp in _quota.get(ad_account_id, []) if now - stamp < WINDOW_SECONDS]
    _quota[ad_account_id] = recent
    return recent


def _consume(ad_account_id: str) -> None:
    _quota.setdefault(ad_account_id, []).append(_clock())


def _default_transport(url: str) -> tuple[int, dict[str, Any]]:
    try:
        with urllib.request.urlopen(url, timeout=30) as resp:
            data = json.loads(resp.read().decode())
            return int(getattr(resp, "status", 200)), data if isinstance(data, dict) else {"data": data}
    except urllib.error.HTTPError as exc:
        try:
            data = json.loads(exc.read().decode())
        except (json.JSONDecodeError, OSError, AttributeError):
            data = {"error": {"code": exc.code, "message": "graph_http_error"}}
        if not isinstance(data, dict):
            data = {"error": {"code": exc.code}}
        return int(exc.code), data
    except (urllib.error.URLError, json.JSONDecodeError, TimeoutError, OSError):
        return 0, {"error": {"message": "graph_transport_error"}}


def _remember(record: ApiCallRecord, tenant_id: str | None) -> None:
    _calls.append(record)
    _persist(record, tenant_id)


def _persist(record: ApiCallRecord, tenant_id: str | None) -> None:
    if not tenant_id:
        return
    try:
        from ptt_jobs.db import pg_connection
        from ptt_meta.tenant_scope import bind_tenant, tenant_context

        sql = """
            INSERT INTO meta_api_calls (
                id, tenant_id, request_id, ad_account_id, endpoint, method,
                points_est, error_code, error_subcode, latency_ms
            ) VALUES (
                %s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s, %s, %s
            )
        """
        params = (
            str(uuid.uuid4()),
            tenant_id,
            record.request_id,
            record.ad_account_id,
            record.endpoint,
            record.method,
            record.points_est,
            record.error_code,
            record.error_subcode,
            record.latency_ms,
        )
        with tenant_context(tenant_id):
            with pg_connection() as conn:
                with conn.cursor() as cur:
                    bound_sql, bound_params = bind_tenant(sql, params, [])
                    cur.execute(bound_sql, bound_params)
                conn.commit()
    except Exception as exc:
        logger.warning("meta_api_calls write failed: %s", exc.__class__.__name__)


def _resolve_logged(account: dict[str, Any], ad_account_id: str, tenant_id: str | None, purpose: str) -> str | None:
    """GĐ3 D9: one gateway.decrypt event per decryption with actor, process, key_id and result (refused included),
    never the token."""
    from ptt_meta.token_vault import StrictTokenVaultError, TokenResolution, resolve_meta_access_token_detail

    def audit(found: TokenResolution) -> None:
        record_audit(
            AuditEvent(
                action="gateway.decrypt",
                actor="meta_gateway",
                object_ref=ad_account_id,
                tenant_id=tenant_id,
                after={"purpose": purpose, "result": found.result, "key_id": found.key_id, "source": found.source,
                       "process": os.getpid()},
            )
        )

    try:
        found = resolve_meta_access_token_detail(account, purpose=purpose, actor="meta_gateway", audit=False)
    except StrictTokenVaultError:
        audit(TokenResolution(None, None, None, "refused"))
        raise
    audit(found)
    return found.token


def read_graph(
    *,
    account: dict[str, Any] | None,
    ad_account_id: str,
    path: str,
    params: dict[str, str] | None = None,
    purpose: str,
    transport: Transport | None = None,
) -> tuple[dict[str, Any], ApiCallRecord]:
    """One read. Does not retry. The returned body has no access token."""
    started = time.monotonic()
    endpoint = path.split("?", 1)[0]
    tier = None
    tenant_id = None
    if isinstance(account, dict):
        tier = account.get("access_tier")
        raw_tenant = account.get("tenant_id")
        tenant_id = str(raw_tenant).strip() if raw_tenant else None
    limit = quota_limit(str(tier) if tier else None)
    request_id = uuid.uuid4().hex

    def finish(
        body: dict[str, Any],
        *,
        internal: str | None,
        meta_code: str | None,
        meta_sub: str | None,
        points: int,
        backoff: int | None,
    ) -> tuple[dict[str, Any], ApiCallRecord]:
        latency = int((time.monotonic() - started) * 1000)
        record = ApiCallRecord(
            request_id=request_id,
            ad_account_id=ad_account_id,
            endpoint=endpoint,
            method="GET",
            points_est=points,
            error_code=meta_code if meta_code else internal,
            error_subcode=meta_sub,
            latency_ms=latency,
            internal_error=internal,
            backoff_seconds=backoff,
        )
        _remember(record, tenant_id)
        safe = dict(body)
        safe.pop("access_token", None)
        paging = safe.get("paging")
        if isinstance(paging, dict):
            paging.pop("next", None)
            paging.pop("previous", None)
        if internal:
            safe["_graph_error"] = internal
            safe["_graph_error_code"] = internal
        return safe, record

    if limit is None:
        return finish({}, internal="E_QUOTA_EXHAUSTED", meta_code=None, meta_sub=None, points=0, backoff=None)
    if len(_recent(ad_account_id)) >= limit:
        return finish(
            {},
            internal="E_QUOTA_EXHAUSTED",
            meta_code=None,
            meta_sub=None,
            points=0,
            backoff=block_seconds(str(tier) if tier else None, "rate"),
        )
    if not isinstance(account, dict):
        return finish({}, internal="E_AUTH", meta_code=None, meta_sub=None, points=0, backoff=None)

    from ptt_meta.token_crypto import rotation_enabled
    from ptt_meta.token_vault import resolve_meta_access_token

    if rotation_enabled():
        token = _resolve_logged(account, ad_account_id, tenant_id, purpose)
    else:
        token = resolve_meta_access_token(account)
        record_audit(
            AuditEvent(
                action="gateway.decrypt",
                actor="meta_gateway",
                object_ref=ad_account_id,
                tenant_id=tenant_id,
                after={"purpose": purpose, "result": "present" if token else "missing"},
            )
        )
    if not token:
        return finish({}, internal="E_AUTH", meta_code=None, meta_sub=None, points=0, backoff=None)
    _consume(ad_account_id)

    version = graph_api_version()
    if not version:
        return finish({}, internal=GRAPH_VERSION_UNSET, meta_code=None, meta_sub=None, points=0, backoff=None)
    query = dict(params or {})
    query["access_token"] = token
    url = f"https://graph.facebook.com/{version}/{path.lstrip('/')}?{urllib.parse.urlencode(query)}"
    send = transport or _transport or _default_transport
    try:
        _status, body = send(url)
    except Exception:
        logger.warning("meta gateway transport failed: %s", "transport_error")
        return finish({}, internal="E_META_VALIDATION", meta_code=None, meta_sub=None, points=READ_POINTS, backoff=None)
    if not isinstance(body, dict):
        body = {"data": body}
    internal, meta_code, meta_sub = classify_graph_error(body)
    kind = "edit" if internal == "E_EDIT_TOO_SOON" else "rate"
    backoff = block_seconds(str(tier) if tier else None, kind) if internal in {"E_RATE_LIMIT", "E_EDIT_TOO_SOON"} else None
    return finish(body, internal=internal, meta_code=meta_code, meta_sub=meta_sub, points=READ_POINTS, backoff=backoff)


def dataset_quality_request(dataset_id: str) -> dict[str, Any]:
    """GET dataset_quality. The Graph version comes from configuration."""
    version = graph_api_version()
    if not version:
        return {"ok": False, "error": GRAPH_VERSION_UNSET, "method": "GET", "path": "dataset_quality"}
    return {
        "method": "GET",
        "path": "dataset_quality",
        "version": version,
        "params": {"dataset_id": dataset_id},
    }


def read_dataset_quality(
    *,
    account: dict[str, Any] | None,
    dataset_id: str,
    transport: Transport | None = None,
) -> dict[str, Any]:
    """Read Dataset Quality only through an injected mock transport."""
    spec = dataset_quality_request(dataset_id)
    if spec.get("error") == GRAPH_VERSION_UNSET:
        return {"ok": False, "error": GRAPH_VERSION_UNSET, "request": spec, "body": {}}
    if transport is None:
        return {"ok": False, "error": "mock_required", "request": spec, "body": {}}
    body, record = read_graph(
        account=account,
        ad_account_id=str((account or {}).get("external_account_id") or ""),
        path=spec["path"],
        params={key: str(value) for key, value in spec["params"].items()},
        purpose="dataset_quality",
        transport=transport,
    )
    return {"ok": record.internal_error is None, "error": record.internal_error, "request": spec, "body": body}
