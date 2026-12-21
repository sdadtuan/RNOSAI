"""S2-3: cr_verify.Reader over the Meta Graph API (one GET per read, no retry).

The executor (AC-9 and the L1 budget step), verify and rollback read through it in real-write mode. A read is bound
to one tenant (for_tenant); the object's client and ad account come from that tenant's change-request items, the
token from resolve_meta_access_token on the tenant's client_channel_accounts row (legacy RLS + tenant filter), so a
tenant never reads with another tenant's token. The token goes in the Authorization header, never in the URL, and
neither the URL nor the token is logged. gateway.read_graph is not used: its quota_limit returns None without an
access tier (E_QUOTA_EXHAUSTED), and it puts the token in the query string.

A read error raises GraphReadError: read_back records it as unread and the executor waits (fail closed). An object
Meta reports as missing (code 100, subcode 33) reads as (False, None).
"""
from __future__ import annotations

import json
import logging
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Mapping

from ptt_meta.change_requests import ChangeRequestError

logger = logging.getLogger(__name__)

GRAPH_BASE = "https://graph.facebook.com"
TIMEOUT_SECONDS = 30
READER_ACTOR = "system:gd3_graph_reader"
# One path segment of the Graph URL: never a slash, a dot or a query character.
OBJECT_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
FIELD = re.compile(r"^[a-z_]{1,64}$")

OBJECT_ACCOUNT_SQL = """
SELECT DISTINCT r.client_id::text AS client_id, r.external_account_id
FROM change_request_items i
JOIN campaign_write_requests r ON r.tenant_id = i.tenant_id AND r.id = i.cr_id
WHERE i.tenant_id = %(tenant_id)s::uuid AND r.tenant_id = %(tenant_id)s::uuid AND i.object_id = %(object_id)s
"""

AccountLoader = Callable[[str, str, str], "Mapping[str, Any] | None"]
Opener = Callable[..., Any]


class GraphReadError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def db_account_loader(repo: Any) -> AccountLoader:
    """The active client_channel_accounts row (with token columns) of (tenant, client, ad account), read in its own
    tenant transaction under legacy RLS; None when absent or in memory."""

    def load(tenant: str, client_id: str, ad_account_id: str) -> Mapping[str, Any] | None:
        from ptt_meta.change_requests import _InMemoryUnit
        from ptt_meta.cr_server_inputs import _dict_rows, legacy_rls
        from ptt_meta.draft_campaigns import ACCOUNT_SQL, TOKEN_COLUMNS
        from ptt_meta.real_write_pilot import account_candidates

        if not tenant or not client_id:
            return None
        with repo.unit(tenant) as unit:
            if isinstance(unit, _InMemoryUnit):
                return None
            legacy_rls(unit.cur, unit.tenant)
            sql = ACCOUNT_SQL.format(token_columns=TOKEN_COLUMNS)
            for account in account_candidates(ad_account_id):
                unit.cur.execute(sql, {"tenant_id": unit.tenant, "client_id": client_id, "account": account})
                rows = _dict_rows(unit.cur)
                if rows:
                    return rows[0]
        return None

    return load


def wire_value(value: Any) -> str:
    """A WRITE_FIELDS value as Meta's form field: integral numbers without a decimal point, text unchanged."""
    if isinstance(value, bool):
        raise GraphReadError("value_invalid")
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def coerce(field: str, value: Any) -> Any:
    """Budgets arrive as strings ("10000"): integral ones become int, like normalize_value stores them."""
    from ptt_meta.cr_server_inputs import BUDGET_FIELDS, normalize_value

    if field in BUDGET_FIELDS and isinstance(value, str):
        text = value.strip()
        if text.lstrip("-").isdigit():
            return int(text)
        try:
            return normalize_value(field, float(text))
        except ValueError:
            return value
    return normalize_value(field, value)


def read_json(raw: bytes) -> dict[str, Any]:
    try:
        body = json.loads(raw.decode("utf-8") or "{}")
    except (UnicodeDecodeError, ValueError):
        return {}
    return body if isinstance(body, dict) else {"data": body}


def is_timeout(exc: BaseException) -> bool:
    if isinstance(exc, (socket.timeout, TimeoutError)):
        return True
    reason = getattr(exc, "reason", None)
    return isinstance(reason, (socket.timeout, TimeoutError))


class GraphReader:
    """Holds the repository; verify / rollback / the executor bind it to a tenant (for_tenant). Unbound reads refuse."""

    def __init__(self, repo: Any, *, environ: Mapping[str, str] | None = None,
                 account_loader: AccountLoader | None = None, base_url: str = GRAPH_BASE,
                 timeout: float = TIMEOUT_SECONDS, opener: Opener | None = None) -> None:
        self.repo = repo
        self.environ = environ
        self.account_loader = account_loader or db_account_loader(repo)
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.opener = opener or urllib.request.urlopen

    def for_tenant(self, tenant_id: str) -> "TenantGraphReader":
        return TenantGraphReader(self, str(tenant_id or "").strip().lower())

    def read(self, object_id: str, field: str) -> tuple[bool, Any]:
        raise ChangeRequestError("reader_tenant_required", "bind the reader to a tenant first (for_tenant)")


class TenantGraphReader:
    def __init__(self, parent: GraphReader, tenant: str) -> None:
        self.parent = parent
        self.tenant = tenant

    def object_account(self, object_id: str) -> tuple[str, str]:
        """(client_id, ad account) of an object from this tenant's CR items; unknown or ambiguous refuses."""
        from ptt_meta.change_requests import _InMemoryUnit
        from ptt_meta.cr_server_inputs import _dict_rows, legacy_rls

        with self.parent.repo.unit(self.tenant) as unit:
            if isinstance(unit, _InMemoryUnit):
                pairs = set()
                for item in unit.store.items:
                    if item["tenant_id"] != unit.tenant or str(item["object_id"]) != object_id:
                        continue
                    row = unit.store.rows.get((unit.tenant, item["cr_id"])) or {}
                    pairs.add((str(row.get("client_id") or ""), str(row.get("external_account_id") or "")))
            else:
                legacy_rls(unit.cur, unit.tenant)
                unit.cur.execute(OBJECT_ACCOUNT_SQL, {"tenant_id": unit.tenant, "object_id": object_id})
                pairs = {(str(r["client_id"] or ""), str(r["external_account_id"] or "")) for r in _dict_rows(unit.cur)}
        if len(pairs) != 1:
            raise GraphReadError("object_account_unknown" if not pairs else "object_account_ambiguous")
        return next(iter(pairs))

    def read(self, object_id: str, field: str) -> tuple[bool, Any]:
        from ptt_meta.campaign_write import pilot_ad_account_allowed
        from ptt_meta.graph_version import graph_api_version
        from ptt_meta.token_vault import resolve_meta_access_token

        env = self.parent.environ
        oid = str(object_id or "").strip()
        if not OBJECT_ID.fullmatch(oid) or not FIELD.fullmatch(str(field or "")):
            raise GraphReadError("read_request_invalid")
        client_id, ad_account = self.object_account(oid)
        allowed, reason = pilot_ad_account_allowed(ad_account, env)
        if not allowed:
            raise GraphReadError(str(reason))
        version = graph_api_version(env)
        if not version:
            raise GraphReadError("graph_version_unset")
        account = self.parent.account_loader(self.tenant, client_id, ad_account)
        if not account:
            raise GraphReadError("read_account_not_found")
        token = resolve_meta_access_token(dict(account), purpose="read", actor=READER_ACTOR, environ=env)
        if not token:
            raise GraphReadError("read_token_missing")
        url = f"{self.parent.base_url}/{version}/{urllib.parse.quote(oid)}?{urllib.parse.urlencode({'fields': field})}"
        request = urllib.request.Request(url, method="GET", headers={"Authorization": f"OAuth {token}"})
        try:
            with self.parent.opener(request, timeout=self.parent.timeout) as resp:
                body = read_json(resp.read())
        except urllib.error.HTTPError as exc:
            error = read_json(exc.read()).get("error")
            code = str(error.get("code")) if isinstance(error, Mapping) else ""
            sub = str(error.get("error_subcode")) if isinstance(error, Mapping) else ""
            if code == "100" and sub == "33":
                return False, None
            logger.warning("graph read failed: http_%s code=%s", exc.code, code or "-")
            raise GraphReadError(f"graph_read_http_{exc.code}") from None
        except Exception as exc:
            code = "graph_read_timeout" if is_timeout(exc) else "graph_read_network"
            logger.warning("graph read failed: %s", code)
            raise GraphReadError(code) from None
        if isinstance(body.get("error"), Mapping):
            logger.warning("graph read failed: body_error")
            raise GraphReadError("graph_read_error")
        return True, coerce(field, body.get(field))
