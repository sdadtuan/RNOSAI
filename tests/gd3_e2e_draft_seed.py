"""GĐ3 D11 C2: the draft part of the thin end-to-end test (meta-gd3.cr-api.e2e.spec.ts). Runs after
tests.gd3_e2e_seed prepare on the same throwaway database; not a pytest module.

    python -m tests.gd3_e2e_draft_seed prepare <admin_url>
    python -m tests.gd3_e2e_draft_seed execute <admin_url> <cr_id> <upload_root>
    python -m tests.gd3_e2e_draft_seed state <admin_url> <cr_id>
    python -m tests.gd3_e2e_draft_seed audit <admin_url> <request_id>
    python -m tests.gd3_e2e_draft_seed counts <admin_url>

The grants are the deploy proposal of the D11 report; tests.gd3_e2e_seed cleanup drops them with the role. Meta is
MetaDraftMock (fake transport); the write token is random inside this process and never stored. No network, no model.
"""
from __future__ import annotations

import json
import secrets
import sys
import uuid
from datetime import datetime, timezone
from typing import Any

from tests.gd3_e2e_seed import APP_ROLE, CLIENT_A, FLAGS_ON, HCM, TENANT_A, _admin, _repo, _see_tenant, app_url

DRAFT_RO = ("creative_submissions", "meta_client_preflight_config", "meta_client_context", "meta_preflight_dictionaries",
            "meta_object_pins")
DRAFT_INSERT = ("meta_ad_creative_links", "meta_preflight_checks")
TOKEN_REF = "PTT_D11_E2E_WRITE_TOKEN"
CREATIVE_FILE = "e2e-ok.png"
DRAFT_ENV = {"PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED": "1", "PTT_META_AGENT_PREFLIGHT_ENABLED": "1",
             "PTT_META_CAMPAIGN_WRITE_PILOT": "1"}


def prepare(url: str) -> dict[str, Any]:
    run = uuid.uuid4().hex[:8]
    account = f"act_e2e_draft_{run}"
    creative = str(uuid.uuid4())
    conn = _admin(url)
    with conn.cursor() as cur:
        cur.execute(f"GRANT SELECT ON {', '.join(DRAFT_RO)} TO {APP_ROLE}")
        cur.execute(f"GRANT SELECT, INSERT ON {', '.join(DRAFT_INSERT)} TO {APP_ROLE}")
        cur.execute("INSERT INTO meta_client_preflight_config (id, tenant_id, client_id, industry, allowed_domains, "
                    "allowed_locations, declared_by, approved_by, status) VALUES (%s, %s, %s, 'retail', %s::jsonb, "
                    "%s::jsonb, 'am', 'ap', 'đã duyệt')",
                    (str(uuid.uuid4()), TENANT_A, CLIENT_A, json.dumps(["example.vn"]), json.dumps(["VN", "US"])))
        cur.execute("INSERT INTO meta_client_context (id, tenant_id, client_id, sac_categories, advertiser_country, "
                    "declared_by, approved_by, status) VALUES (%s, %s, %s, '[]'::jsonb, 'VN', 'am', 'ap', 'đã duyệt')",
                    (str(uuid.uuid4()), TENANT_A, CLIENT_A))
        cur.execute("INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity) "
                    "VALUES (%s, %s, %s, 'retail', 'chữa khỏi', 'BLOCK')", (str(uuid.uuid4()), TENANT_A, CLIENT_A))
        cur.execute("INSERT INTO client_channel_accounts (id, tenant_id, client_id, channel, external_account_id, meta, "
                    "token_scopes, credential_ref, currency, timezone_name) VALUES (%s, %s, %s, 'meta', %s, '{}'::jsonb, "
                    "ARRAY['ads_read', 'ads_management'], %s, 'VND', %s)",
                    (str(uuid.uuid4()), TENANT_A, CLIENT_A, account, TOKEN_REF, HCM))
        cur.execute("INSERT INTO creative_submissions (id, client_id, title, asset_url, status) "
                    "VALUES (%s, %s, 'Banner E2E', %s, 'approved')", (creative, CLIENT_A, CREATIVE_FILE))
    conn.close()
    return {"account": account, "creative": creative, "file": CREATIVE_FILE, "env": DRAFT_ENV}


def execute(url: str, cr: str, root: str) -> dict[str, Any]:
    """The executor run a worker would do after approval, on the application role, with the fake transport."""
    import psycopg2

    from ptt_meta.circuit_breakers import PostgresCircuitBreakerStore
    from ptt_meta.draft_campaigns import ROOT_ENV, PgDraftData
    from ptt_meta.executor import execute_change_request
    from ptt_meta.kill_switches import PostgresKillSwitchStore
    from ptt_meta.meta_draft_mock import MetaDraftMock
    from ptt_meta.write_gateway import WriteQuotaGate
    from tests.test_meta_agent_gd3_d8_db import fresh

    target = app_url(url)

    def connect() -> Any:
        return psycopg2.connect(target)

    token = "FAKE-" + secrets.token_hex(16)
    env = {**FLAGS_ON, **DRAFT_ENV, TOKEN_REF: token, ROOT_ENV: root}
    kill, breaker = PostgresKillSwitchStore(connect), PostgresCircuitBreakerStore(connect)
    fake = MetaDraftMock(clock=lambda: datetime.now(timezone.utc), id_prefix=f"{uuid.uuid4().hex[:8]}_")
    gate = WriteQuotaGate(transport=fake, environ=env, default_access_tier="limited", kill_switch_store=kill,
                          breaker_store=breaker)
    out = execute_change_request(_repo(url), tenant_id=TENANT_A, cr_id=cr, gate=gate, fresh_facts=fresh(),
                                 kill_switch_store=kill, breaker_store=breaker, environ=env,
                                 draft_data=PgDraftData(connect))
    conn = _admin(url)
    leaked = 0
    with conn.cursor() as cur:
        for table in ("campaign_write_requests", "change_request_items", "meta_agent_audit_log",
                      "meta_preflight_checks", "meta_ad_creative_links", "meta_policy_evaluations"):
            cur.execute(f"SELECT COUNT(*) FROM {table} t WHERE t::text LIKE %s", (f"%{token}%",))
            leaked += cur.fetchone()[0]
    conn.close()
    return {"status": out.status, "outcome": getattr(out, "outcome", None),
            "created": [[o["level"], o.get("status")] for o in fake.created()], "token_rows": leaked}


def state(url: str, cr: str) -> dict[str, Any]:
    conn = _admin(url)
    with conn.cursor() as cur:
        _see_tenant(cur)
        cur.execute("SELECT status, change_type, action, meta_response FROM campaign_write_requests WHERE id = %s", (cr,))
        status, change_type, action, meta = cur.fetchone()
        draft = (meta or {}).get("draft") or {}
        links: list[list[Any]] = []
        if draft.get("ad_id"):
            cur.execute("SELECT creative_submission_id::text, link_source, is_active FROM meta_ad_creative_links "
                        "WHERE client_id = %s AND external_ad_id = %s", (CLIENT_A, draft["ad_id"]))
            links = [list(r) for r in cur.fetchall()]
        cur.execute("SELECT action, request_id, actor FROM meta_agent_audit_log WHERE object_ref = %s "
                    "AND action LIKE 'gd3_api.%%' ORDER BY id", (cr,))
        audit = [list(r) for r in cur.fetchall()]
    conn.close()
    return {"status": status, "change_type": change_type, "action": action,
            "preflight": ((meta or {}).get("preflight") or {}).get("verdict"), "draft_status": draft.get("status"),
            "links": links, "audit": audit}


def audit(url: str, request_id: str) -> dict[str, Any]:
    conn = _admin(url)
    with conn.cursor() as cur:
        _see_tenant(cur)
        cur.execute("SELECT action, actor, tenant_id::text FROM meta_agent_audit_log WHERE request_id = %s ORDER BY id",
                    (request_id,))
        rows = [list(r) for r in cur.fetchall()]
    conn.close()
    return {"rows": rows}


def counts(url: str) -> dict[str, Any]:
    conn = _admin(url)
    with conn.cursor() as cur:
        _see_tenant(cur)
        cur.execute("SELECT COUNT(*) FROM campaign_write_requests WHERE tenant_id = %s", (TENANT_A,))
        crs = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM meta_ad_creative_links WHERE client_id = %s", (CLIENT_A,))
        links = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM meta_preflight_checks WHERE tenant_id = %s", (TENANT_A,))
        checks = cur.fetchone()[0]
    conn.close()
    return {"crs": crs, "links": links, "preflight_checks": checks}


def main(argv: list[str]) -> None:
    command, url, *rest = argv
    handlers = {"prepare": prepare, "execute": execute, "state": state, "audit": audit, "counts": counts}
    print(json.dumps(handlers[command](url, *rest), default=str))


if __name__ == "__main__":
    main(sys.argv[1:])
