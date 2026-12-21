"""S2-3: the only transport the executor accepts for real Meta writes (executor._mock_of).

POST https://graph.facebook.com/{PTT_META_GRAPH_VERSION}/{object_id}, urllib, timeout 30 s, no retry. The token is a
form field of the body, never in the URL; neither the URL nor the body is logged, errors are logged as codes only.
The response headers are returned so WriteQuotaGate calibrates its quota (parse_usage_headers).

Right before every send it checks again, and refuses without any HTTP (MetaWriteResult with an internal code, so the
item fails with that code):
- real_write_mode (new flag, PILOT=1, STUB=0, K0 off, non-empty ad account list), the ad account in that list and the
  client / campaign pilot lists;
- the CR row: same tenant, EXECUTING, same ad account and client as the request; the 5 CRs a day of the L1 pilot;
- the L1 rules (real_write_pilot.l1_refusal), the budget step read live through GraphReader;
- PTT_META_GRAPH_VERSION set; the account row of (tenant, client, ad account) and a write-capable token from
  resolve_meta_write_token (WriteTokenError -> its code).

Success: HTTP 2xx with {"success": true} or {"id": ...}. Any other 2xx body is an unknown outcome (verify reads it
back). A timeout or a network error raises TimeoutError: unknown, never resent.
"""
from __future__ import annotations

import logging
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from typing import Any, Callable, Mapping

from ptt_meta.graph_reader import (
    FIELD,
    GRAPH_BASE,
    OBJECT_ID,
    TIMEOUT_SECONDS,
    AccountLoader,
    GraphReader,
    Opener,
    db_account_loader,
    is_timeout,
    read_json,
    wire_value,
)

logger = logging.getLogger(__name__)

WRITER_ACTOR = "system:gd3_executor"
E_REAL_WRITE_OFF = "real_write_mode_off"
E_CR_MISMATCH = "real_write_cr_mismatch"
E_ACCOUNT_NOT_FOUND = "write_account_not_found"
E_VALUE_INVALID = "write_value_invalid"


def _refused(code: str) -> Any:
    from ptt_meta.meta_write_mock import MetaWriteResult

    return MetaWriteResult(ok=False, error=code, applied=False)


class GraphWriteTransport:
    """Callable transport for WriteQuotaGate(transport=...). `real_graph` marks it for executor._mock_of."""

    real_graph = True

    def __init__(self, repo: Any, *, environ: Mapping[str, str] | None = None,
                 account_loader: AccountLoader | None = None, reader: GraphReader | None = None,
                 base_url: str = GRAPH_BASE, timeout: float = TIMEOUT_SECONDS, opener: Opener | None = None,
                 clock: Callable[[], datetime] | None = None) -> None:
        from ptt_meta.workflow_port import utc_now

        self.repo = repo
        self.environ = dict(environ) if environ is not None else None
        self.account_loader = account_loader or db_account_loader(repo)
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.opener = opener or urllib.request.urlopen
        self.clock = clock or utc_now
        self.reader = reader or GraphReader(repo, environ=self.environ, account_loader=self.account_loader,
                                            base_url=self.base_url, timeout=timeout, opener=self.opener)

    def __call__(self, req: Any) -> Any:
        refusal, url, data = self._prepare(req)
        if refusal is not None:
            logger.warning("real write refused before send: %s", refusal)
            return _refused(refusal)
        return self._post(url, data)

    # -- checks ----------------------------------------------------------------------------------------------------
    def _cr_refusal(self, req: Any) -> str | None:
        from ptt_meta.cr_server_inputs import lock_cr_row
        from ptt_meta.real_write_pilot import account_candidates, daily_limit_refusal
        from ptt_meta.workflow_port import as_utc

        tenant = str(req.tenant_id or "").strip().lower()
        if not tenant or not req.cr_id:
            return E_CR_MISMATCH
        with self.repo.unit(tenant) as unit:
            row = lock_cr_row(unit, str(req.cr_id))
            if row is None or row.get("status") != "EXECUTING":
                return E_CR_MISMATCH
            if str(row.get("tenant_id") or tenant).strip().lower() != tenant:
                return E_CR_MISMATCH
            if str(req.ad_account_id or "") not in account_candidates(row.get("external_account_id")):
                return E_CR_MISMATCH
            if str(row.get("client_id") or "") != str(req.client_id or ""):
                return E_CR_MISMATCH
            return daily_limit_refusal(unit, row, as_utc("now", self.clock()))

    def _prepare(self, req: Any) -> tuple[str | None, str, bytes]:
        from ptt_meta.campaign_write import campaign_write_allowed, pilot_ad_account_allowed, real_write_mode
        from ptt_meta.graph_version import GRAPH_VERSION_UNSET, graph_api_version
        from ptt_meta.real_write_pilot import l1_refusal
        from ptt_meta.token_vault import WriteTokenError, resolve_meta_write_token

        env = self.environ
        if not real_write_mode(env):
            return E_REAL_WRITE_OFF, "", b""
        allowed, reason = pilot_ad_account_allowed(req.ad_account_id, env)
        if not allowed:
            return str(reason), "", b""
        allowed, reason = campaign_write_allowed(client_id=str(req.client_id or ""),
                                                 external_campaign_id=str(req.campaign_id or ""),
                                                 ad_account_id=req.ad_account_id, environ=env)
        if not allowed:
            return str(reason or "pilot_blocked"), "", b""
        version = graph_api_version(env)
        if not version:
            return GRAPH_VERSION_UNSET, "", b""
        oid = str(req.object_id or "").strip()
        if not OBJECT_ID.fullmatch(oid) or not FIELD.fullmatch(str(req.field or "")):
            return E_VALUE_INVALID, "", b""
        try:
            refusal = self._cr_refusal(req)
        except Exception as exc:
            logger.warning("real write cr check failed: %s", exc.__class__.__name__)
            refusal = E_CR_MISMATCH
        if refusal is not None:
            return refusal, "", b""
        tenant = str(req.tenant_id).strip().lower()
        try:
            account = self.account_loader(tenant, str(req.client_id or ""), str(req.ad_account_id or ""))
        except Exception as exc:
            logger.warning("real write account read failed: %s", exc.__class__.__name__)
            account = None
        if not account:
            return E_ACCOUNT_NOT_FOUND, "", b""
        try:
            token = resolve_meta_write_token(dict(account), purpose="write", actor=WRITER_ACTOR, environ=env)
        except WriteTokenError as exc:
            return exc.code, "", b""
        refusal = l1_refusal(field=str(req.field), value=req.value, source=req.source, action=req.action,
                             current=lambda: self.reader.for_tenant(tenant).read(oid, str(req.field)))
        if refusal is not None:
            return refusal, "", b""
        try:
            value = wire_value(req.value)
        except Exception:
            return E_VALUE_INVALID, "", b""
        url = f"{self.base_url}/{version}/{urllib.parse.quote(oid)}"
        return None, url, urllib.parse.urlencode({str(req.field): value, "access_token": token}).encode("utf-8")

    # -- send ------------------------------------------------------------------------------------------------------
    def _post(self, url: str, data: bytes) -> Any:
        from ptt_meta.write_gateway import TransportResponse

        request = urllib.request.Request(url, data=data, method="POST",
                                         headers={"Content-Type": "application/x-www-form-urlencoded"})
        try:
            with self.opener(request, timeout=self.timeout) as resp:
                status = int(getattr(resp, "status", 200))
                headers = dict(resp.headers.items()) if getattr(resp, "headers", None) is not None else {}
                body = read_json(resp.read())
        except urllib.error.HTTPError as exc:
            headers = dict(exc.headers.items()) if exc.headers is not None else {}
            body = read_json(exc.read())
            error = body.get("error") if isinstance(body.get("error"), Mapping) else {}
            logger.warning("real write failed: http_%s code=%s", exc.code, error.get("code", "-"))
            return TransportResponse(int(exc.code), body if error else {"error": {}}, headers)
        except Exception as exc:
            logger.warning("real write failed: %s", "timeout" if is_timeout(exc) else "network_error")
            raise TimeoutError("graph_write_no_answer") from None
        if isinstance(body.get("error"), Mapping):
            logger.warning("real write failed: code=%s", body["error"].get("code", "-"))
            return TransportResponse(status if status >= 400 else 400, body, headers)
        if body.get("success") is True or body.get("id"):
            return TransportResponse(status, body, headers)
        logger.warning("real write answer unclear: http_%s", status)
        return TransportResponse(502, {"error": {"message": "unexpected_body"}}, headers)


def is_graph_write_transport(transport: Any) -> bool:
    return isinstance(transport, GraphWriteTransport)
