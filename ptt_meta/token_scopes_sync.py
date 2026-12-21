"""S2-3: fill client_channel_accounts.token_scopes (and optionally a new encrypted token) for one Meta ad account.

    python -m ptt_meta.token_scopes_sync --tenant-id T --client-id C --external-account-id act_123 \
        (--scopes ads_read,ads_management | --from-debug-token) [--new-token] [--apply]

Dry run by default: nothing is written without --apply. The token is never an argument: --new-token reads it from
stdin (piped) or getpass; without --new-token the account's stored token is used (only --from-debug-token needs it).
--from-debug-token calls GET /debug_token once (manual operator use; the tests use a fake transport). The UPDATE is
filtered by tenant + client + channel 'meta' + ad account under legacy RLS; a new token is stored with
encrypt_token_versioned. Printed and audited: ad account, scope_class, key_id, rows. Never the token.

resolve_meta_write_token (the only write path) still needs PTT_META_AGENT_TOKEN_ROTATION_ENABLED=1, the pilot gate
and ads_management in token_scopes; this tool does not loosen any of them.
"""
from __future__ import annotations

import argparse
import getpass
import json
import logging
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Mapping, Sequence, TextIO

logger = logging.getLogger("ptt_meta.token_scopes_sync")

ACTOR = "operator:token_scopes_sync"
_SCOPE = re.compile(r"^[a-z_]{2,64}$")
SELECT_SQL = """
SELECT a.id::text AS id, a.tenant_id::text AS tenant_id, a.client_id::text AS client_id, a.external_account_id,
       a.token_scopes, a.access_token_encrypted, a.credential_ref, a.meta, a.token_status
FROM client_channel_accounts a
WHERE a.tenant_id = %(tenant_id)s::uuid AND a.client_id = %(client_id)s::uuid AND a.channel = 'meta'
  AND a.external_account_id = ANY(%(accounts)s)
"""
UPDATE_SQL = """
UPDATE client_channel_accounts SET token_scopes = %(scopes)s::text[]{token_set}
WHERE tenant_id = %(tenant_id)s::uuid AND client_id = %(client_id)s::uuid AND channel = 'meta'
  AND external_account_id = ANY(%(accounts)s)
"""

DebugTransport = Callable[[str, Mapping[str, str]], tuple[int, Any]]


class SyncError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def parse_scopes(raw: str) -> list[str]:
    scopes = sorted({part.strip().lower() for part in str(raw or "").split(",") if part.strip()})
    if not scopes or any(not _SCOPE.fullmatch(s) for s in scopes):
        raise SyncError("scopes_invalid")
    return scopes


def _default_transport(url: str, headers: Mapping[str, str]) -> tuple[int, Any]:
    request = urllib.request.Request(url, method="GET", headers=dict(headers))
    try:
        with urllib.request.urlopen(request, timeout=30) as resp:
            return int(resp.status), json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        try:
            return int(exc.code), json.loads(exc.read().decode("utf-8") or "{}")
        except ValueError:
            return int(exc.code), {}


def debug_token_scopes(token: str, *, environ: Mapping[str, str] | None = None,
                       transport: DebugTransport | None = None, base_url: str = "https://graph.facebook.com") -> list[str]:
    """Scopes of `token` from GET /debug_token (the token inspects itself). input_token is a query parameter of that
    endpoint, the access token goes in the Authorization header; nothing of either is logged."""
    from ptt_meta.graph_version import graph_api_version

    version = graph_api_version(environ)
    if not version:
        raise SyncError("graph_version_unset")
    url = f"{base_url.rstrip('/')}/{version}/debug_token?{urllib.parse.urlencode({'input_token': token})}"
    try:
        status, body = (transport or _default_transport)(url, {"Authorization": f"OAuth {token}"})
    except Exception as exc:
        raise SyncError("debug_token_unreachable") from exc
    data = body.get("data") if isinstance(body, Mapping) else None
    if status >= 400 or not isinstance(data, Mapping) or data.get("is_valid") is False:
        raise SyncError("debug_token_refused")
    scopes = data.get("scopes")
    if not isinstance(scopes, list) or not scopes:
        raise SyncError("debug_token_no_scopes")
    return parse_scopes(",".join(str(s) for s in scopes))


def read_token(stdin: TextIO, prompt: Callable[[str], str] = getpass.getpass) -> str:
    token = stdin.readline().strip() if not stdin.isatty() else prompt("Meta access token: ").strip()
    if not token:
        raise SyncError("token_empty")
    return token


def sync(connect: Callable[[], Any], *, tenant_id: str, client_id: str, external_account_id: str,
         scopes: Sequence[str] | None, from_debug_token: bool, new_token: str | None, apply: bool,
         environ: Mapping[str, str] | None = None, transport: DebugTransport | None = None,
         audit_sink: Any = None) -> dict[str, Any]:
    """One account. Returns the printable summary (no token)."""
    from ptt_meta.audit_stub import AuditEvent, record_audit
    from ptt_meta.cr_server_inputs import _dict_rows, legacy_rls
    from ptt_meta.real_write_pilot import account_candidates
    from ptt_meta.token_crypto import blob_key_id, encrypt_token_versioned
    from ptt_meta.token_vault import classify_token_scopes, normalize_ad_account_id, resolve_meta_access_token_detail

    accounts = account_candidates(external_account_id)
    if not accounts:
        raise SyncError("ad_account_invalid")
    conn = connect()
    try:
        with conn.cursor() as cur:
            legacy_rls(cur, tenant_id)
            cur.execute(SELECT_SQL, {"tenant_id": tenant_id, "client_id": client_id, "accounts": accounts})
            rows = _dict_rows(cur)
            if not rows:
                raise SyncError("account_not_found")
            if from_debug_token:
                token = new_token
                if not token:
                    found = resolve_meta_access_token_detail(dict(rows[0]), purpose="token_scopes_sync", actor=ACTOR,
                                                             environ=environ)
                    token = found.token
                if not token:
                    raise SyncError("token_missing")
                scopes = debug_token_scopes(token, environ=environ, transport=transport)
            if not scopes:
                raise SyncError("scopes_invalid")
            blob = encrypt_token_versioned(new_token, environ=environ) if new_token else None
            key_id = blob_key_id(blob) if blob is not None else blob_key_id(rows[0].get("access_token_encrypted"))
            updated = 0
            if apply:
                params: dict[str, Any] = {"tenant_id": tenant_id, "client_id": client_id, "accounts": accounts,
                                          "scopes": list(scopes)}
                token_set = ""
                if blob is not None:
                    params["blob"] = blob
                    token_set = ", access_token_encrypted = %(blob)s"
                legacy_rls(cur, tenant_id)
                cur.execute(UPDATE_SQL.format(token_set=token_set), params)
                updated = int(cur.rowcount or 0)
        if apply:
            conn.commit()
        else:
            conn.rollback()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    summary = {"ad_account": normalize_ad_account_id(external_account_id), "scope_class": classify_token_scopes(scopes),
               "key_id": key_id or "-", "rows": updated if apply else len(rows),
               "mode": "apply" if apply else "dry-run", "new_token": bool(new_token)}
    record_audit(AuditEvent(action="token_scopes.sync", actor=ACTOR, object_ref=summary["ad_account"],
                            tenant_id=tenant_id, after=dict(summary)), sink=audit_sink)
    return summary


def main(argv: Sequence[str] | None = None, *, connect: Callable[[], Any] | None = None, stdin: TextIO | None = None,
         stdout: TextIO | None = None, environ: Mapping[str, str] | None = None,
         transport: DebugTransport | None = None, audit_sink: Any = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m ptt_meta.token_scopes_sync")
    parser.add_argument("--tenant-id", required=True)
    parser.add_argument("--client-id", required=True)
    parser.add_argument("--external-account-id", required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--scopes", help="comma list, e.g. ads_read,ads_management")
    source.add_argument("--from-debug-token", action="store_true", help="GET /debug_token (manual use only)")
    parser.add_argument("--new-token", action="store_true", help="read a new token from stdin / getpass")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", default=True)
    mode.add_argument("--apply", action="store_true")
    args = parser.parse_args(argv)
    out = stdout or sys.stdout
    try:
        scopes = parse_scopes(args.scopes) if args.scopes else None
        token = read_token(stdin or sys.stdin) if args.new_token else None
        if connect is None:
            import psycopg2

            from ptt_meta.cr_api import database_url

            url = database_url()

            def connect() -> Any:
                return psycopg2.connect(url)

        summary = sync(connect, tenant_id=args.tenant_id.strip().lower(), client_id=args.client_id.strip().lower(),
                       external_account_id=args.external_account_id, scopes=scopes,
                       from_debug_token=bool(args.from_debug_token), new_token=token, apply=bool(args.apply),
                       environ=environ, transport=transport, audit_sink=audit_sink)
    except SyncError as exc:
        print(f"error={exc.code}", file=out)
        return 1
    except Exception as exc:
        print(f"error={exc.__class__.__name__}", file=out)
        return 1
    print(" ".join(f"{k}={summary[k]}" for k in ("ad_account", "scope_class", "key_id", "rows", "mode")), file=out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
