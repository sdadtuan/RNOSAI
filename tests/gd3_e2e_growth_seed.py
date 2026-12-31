"""GĐ3 D12 C2: the experiments / audiences / bandit part of the thin end-to-end test (meta-gd3.cr-api.e2e.spec.ts).
Runs after tests.gd3_e2e_seed prepare on the same throwaway database; not a pytest module.

    python -m tests.gd3_e2e_growth_seed prepare <admin_url>
    python -m tests.gd3_e2e_growth_seed lock <admin_url> <account> <object_id> <name> [adset|ad]
    python -m tests.gd3_e2e_growth_seed execute_audience <admin_url> <cr_id> <list_root>
    python -m tests.gd3_e2e_growth_seed pii <admin_url> <canary> [<canary> ...]
    python -m tests.gd3_e2e_growth_seed state <admin_url> <cr_id>
    python -m tests.gd3_e2e_growth_seed counts <admin_url>

Grants are the deploy proposal of the D12 report (the app role reads meta_entities); tests.gd3_e2e_seed cleanup drops
them with the role. Every customer value is fake and marked FAKE; the write token is random inside this process and
never stored. Meta is MetaAudienceMock (fake transport). No network, no model.
"""
from __future__ import annotations

import json
import secrets
import sys
import uuid
from datetime import date, timedelta
from typing import Any

from tests.gd3_e2e_seed import APP_ROLE, CLIENT_A, FLAGS_ON, HCM, TENANT_A, _admin, _repo, _see_tenant, app_url

GROWTH_RO = ("meta_entities",)
TOKEN_REF = "PTT_D12_E2E_WRITE_TOKEN"
GROWTH_ENV = {"PTT_META_AGENT_EXPERIMENTS_ENABLED": "1", "PTT_META_AGENT_AUDIENCES_ENABLED": "1",
              "PTT_META_AGENT_BANDIT_ENABLED": "1"}
# Account-scope policy for the test account only (a tenant-scope row would replace the seeded tenant document).
PARAMS = {"incrementality.alpha": 0.05, "incrementality.power": 0.8, "incrementality.mde_relative": 0.2,
          "incrementality.min_test_days": 14, "incrementality.max_test_days": 28,
          "creative_bandit.algorithm": "thompson_sampling", "creative_bandit.max_new_ads_per_batch": 1, "creative_bandit.max_explore_share": 0.5,
          "creative_bandit.min_impressions_per_arm": 5000}
LIST_FILE = "e2e-fake-list.csv"


def prepare(url: str) -> dict[str, Any]:
    run = uuid.uuid4().hex[:8]
    account = f"act_e2e_growth_{run}"
    adsets = {name: f"as_e2e_{name}_{run}" for name in ("arm_a", "arm_b", "ok", "ok2", "learn")}
    conn = _admin(url)
    with conn.cursor() as cur:
        cur.execute(f"GRANT SELECT ON {', '.join(GROWTH_RO)} TO {APP_ROLE}")
        cur.execute("INSERT INTO client_channel_accounts (id, tenant_id, client_id, channel, external_account_id, meta, "
                    "token_scopes, credential_ref, currency, timezone_name) VALUES (%s, %s, %s, 'meta', %s, '{}'::jsonb, "
                    "ARRAY['ads_read', 'ads_management'], %s, 'VND', %s)",
                    (str(uuid.uuid4()), TENANT_A, CLIENT_A, account, TOKEN_REF, HCM))
        cur.execute("INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active) "
                    "VALUES (%s, %s, 'account', %s, 1, %s::jsonb, TRUE)",
                    (str(uuid.uuid4()), TENANT_A, account, json.dumps(PARAMS)))
        for name, status in (("ok", "SUCCESS"), ("ok2", "SUCCESS"), ("learn", "LEARNING")):
            cur.execute("INSERT INTO meta_entities (id, tenant_id, external_id, entity_type, learning_status) "
                        "VALUES (%s, %s, %s, 'adset', %s)", (str(uuid.uuid4()), TENANT_A, adsets[name], status))
        day = date.today() - timedelta(days=1)
        # Same numbers for "ok" and "ok2": the same seed must give the same draws. One day per ad (the older grain
        # index has no ad id).
        for name in ("ok", "ok2", "learn"):
            for offset, (ad, impressions, conversions, reach) in enumerate(
                    ((f"{adsets[name]}_ad1", 9000, 90, 8000), (f"{adsets[name]}_ad2", 9000, 40, 2000))):
                cur.execute("INSERT INTO daily_performance (client_id, external_campaign_id, performance_date, "
                            "impressions, reach, conversions, insight_level, external_adset_id, external_ad_id, "
                            "tenant_id) VALUES (%s, %s, %s, %s, %s, %s, 'ad', %s, %s, %s)",
                            (CLIENT_A, f"cmp_e2e_{run}", day - timedelta(days=offset), impressions, reach, conversions,
                             adsets[name], ad, TENANT_A))
        # AC-27 hotfix: the only link from this arm ad to its ad set / campaign is this insight row.
        cur.execute("INSERT INTO daily_performance (client_id, external_campaign_id, performance_date, impressions, "
                    "insight_level, external_adset_id, external_ad_id, tenant_id) VALUES (%s, %s, %s, 100, 'ad', %s, "
                    "%s, %s)", (CLIENT_A, f"cmp_e2e_{run}", day, adsets["arm_a"], f"{adsets['arm_a']}_ad1", TENANT_A))
    conn.close()
    return {"account": account, "adsets": adsets, "campaign": f"cmp_e2e_{run}", "env": GROWTH_ENV,
            "list_file": LIST_FILE, "arm_ad": f"{adsets['arm_a']}_ad1"}


def lock(url: str, account: str, adset: str, name: str, level: str = "adset") -> dict[str, Any]:
    """A human budget CR on an object of the test (level "ad": a pause_ad CR without its parent campaign), created and
    policy-checked on the application role (the same create-stage check as every CR)."""
    import psycopg2

    from ptt_meta.change_requests import ChangeItem, create_change_request
    from ptt_meta.circuit_breakers import PostgresCircuitBreakerStore
    from ptt_meta.cr_server_inputs import run_policy_check_server
    from ptt_meta.kill_switches import PostgresKillSwitchStore
    from tests.test_meta_agent_gd3_d8_db import fresh

    target = app_url(url)

    def connect() -> Any:
        return psycopg2.connect(target)

    env = {**FLAGS_ON, **GROWTH_ENV}
    stores = {"kill_switch_store": PostgresKillSwitchStore(connect), "breaker_store": PostgresCircuitBreakerStore(connect)}
    repo = _repo(url)
    item, action = ((ChangeItem("ad", adset, "ACTIVE", "PAUSED"), "pause_ad") if level == "ad"
                    else (ChangeItem("adset", adset, 100000, 95000), "decrease_budget"))
    cr = create_change_request(
        repo, tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by="e2e00000-0000-4000-8000-00000000a003",
        source="human", idempotency_key=f"e2e-d12-lock-{name}-{uuid.uuid4().hex[:6]}",
        items=[item], action=action, ad_account_id=account, currency="VND", account_timezone=HCM,
        environ=env).change_request.id
    run_policy_check_server(repo, tenant_id=TENANT_A, cr_id=cr, fresh_facts=fresh(), stores=stores, environ=env)
    conn = _admin(url)
    with conn.cursor() as cur:
        cur.execute("SELECT status FROM campaign_write_requests WHERE id = %s", (cr,))
        status = cur.fetchone()[0]
        cur.execute("SELECT checks FROM meta_policy_evaluations WHERE cr_id = %s ORDER BY evaluated_at DESC LIMIT 1",
                    (cr,))
        raw = cur.fetchone()[0]
    conn.close()
    checks = json.loads(raw) if isinstance(raw, str) else raw
    locked = [c for c in checks if c.get("rule_id") == "EXPERIMENT_LOCK" and c.get("result") == "FAIL"]
    return {"cr_id": cr, "status": status, "locked": bool(locked),
            "reason_code": locked[0].get("reason_code") if locked else None,
            "fails": sorted({str(c.get("rule_id")) for c in checks if c.get("result") == "FAIL"})}


def execute_audience(url: str, cr: str, root: str) -> dict[str, Any]:
    """The executor run a worker would do after approval, on the application role, with the fake audience transport."""
    import psycopg2

    from ptt_meta.audiences import ROOT_ENV
    from ptt_meta.circuit_breakers import PostgresCircuitBreakerStore
    from ptt_meta.draft_campaigns import PgDraftData
    from ptt_meta.executor import execute_change_request
    from ptt_meta.kill_switches import PostgresKillSwitchStore
    from ptt_meta.meta_audience_mock import MetaAudienceMock
    from ptt_meta.write_gateway import WriteQuotaGate
    from tests.test_meta_agent_gd3_d8_db import fresh

    target = app_url(url)

    def connect() -> Any:
        return psycopg2.connect(target)

    token = "FAKE-" + secrets.token_hex(16)
    env = {**FLAGS_ON, **GROWTH_ENV, "PTT_META_CAMPAIGN_WRITE_PILOT": "1", TOKEN_REF: token, ROOT_ENV: root}
    kill, breaker = PostgresKillSwitchStore(connect), PostgresCircuitBreakerStore(connect)
    fake = MetaAudienceMock(id_prefix=f"{uuid.uuid4().hex[:6]}_")
    gate = WriteQuotaGate(transport=fake, environ=env, default_access_tier="limited", kill_switch_store=kill,
                          breaker_store=breaker)
    out = execute_change_request(_repo(url), tenant_id=TENANT_A, cr_id=cr, gate=gate, fresh_facts=fresh(),
                                 kill_switch_store=kill, breaker_store=breaker, environ=env,
                                 draft_data=PgDraftData(connect))
    return {"status": out.status, "reason": out.reason, "calls": len(fake.calls),
            "rows": [c[2] for c in fake.calls], "token_rows": pii(url, token)["rows"]}


def pii(url: str, *canaries: str) -> dict[str, Any]:
    """Rows of any public table whose text contains one of the canaries."""
    conn = _admin(url)
    found = 0
    tables: list[str] = []
    with conn.cursor() as cur:
        cur.execute("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")
        for (table,) in cur.fetchall():
            for canary in canaries:
                cur.execute(f'SELECT COUNT(*) FROM public."{table}" t WHERE t::text LIKE %s', (f"%{canary}%",))
                count = cur.fetchone()[0]
                if count:
                    found += count
                    tables.append(table)
    conn.close()
    return {"rows": found, "tables": sorted(set(tables))}


def state(url: str, cr: str) -> dict[str, Any]:
    conn = _admin(url)
    with conn.cursor() as cur:
        _see_tenant(cur)
        cur.execute("SELECT status, risk_level, change_type, action, source, diff FROM campaign_write_requests "
                    "WHERE id = %s", (cr,))
        status, risk, change_type, action, source, diff = cur.fetchone()
        cur.execute("SELECT COUNT(*) FROM change_request_approvals WHERE cr_id = %s", (cr,))
        approvals = cur.fetchone()[0]
    conn.close()
    return {"status": status, "risk_level": risk, "change_type": change_type, "action": action, "source": source,
            "proposed_by": (diff or {}).get("proposed_by"), "approvals": approvals}


def counts(url: str) -> dict[str, Any]:
    conn = _admin(url)
    with conn.cursor() as cur:
        _see_tenant(cur)
        cur.execute("SELECT COUNT(*) FROM campaign_write_requests WHERE tenant_id = %s", (TENANT_A,))
        crs = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM meta_policies WHERE tenant_id = %s AND active = FALSE AND "
                    "(document ? 'meta_gd3_experiment' OR document ? 'meta_gd3_audience' OR document ? 'meta_gd3_bandit')",
                    (TENANT_A,))
        ledger = cur.fetchone()[0]
    conn.close()
    return {"crs": crs, "ledger": ledger}


def main(argv: list[str]) -> None:
    command, url, *rest = argv
    handlers = {"prepare": prepare, "lock": lock, "execute_audience": execute_audience, "pii": pii, "state": state,
                "counts": counts}
    print(json.dumps(handlers[command](url, *rest), default=str))


if __name__ == "__main__":
    main(sys.argv[1:])
