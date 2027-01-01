"""GĐ3 D14 B7: seed and inspect the throwaway database of the thin end-to-end test
(services/ptt-crm-api/src/meta-agent/meta-gd3.cr-api.e2e.spec.ts: real Nest GĐ3 routes -> real ptt_meta.cr_api process
-> temporary Postgres). Not a pytest module.

    python -m tests.gd3_e2e_seed prepare <admin_url>
    python -m tests.gd3_e2e_seed direct <admin_url> <cr_id> <actor> [<client_scope json>]
    python -m tests.gd3_e2e_seed state <admin_url> <cr_id>
    python -m tests.gd3_e2e_seed kills <admin_url> <scope_id>
    python -m tests.gd3_e2e_seed recommendation <admin_url> <ad_account_id> [pause_adset|decrease_budget]
    python -m tests.gd3_e2e_seed rec_state <admin_url> <recommendation_id>
    python -m tests.gd3_e2e_seed monitoring_stub <admin_url>
    python -m tests.gd3_e2e_seed cleanup <admin_url>

The admin URL must name a database containing 'test' on a port other than 5432/5433. The cr_api process and the
direct calls connect as gd3_e2e_rls_app (LOGIN NOSUPERUSER NOBYPASSRLS). No key, no token, no network, no model.
"""
from __future__ import annotations

import json
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse, urlunparse

ROOT = Path(__file__).resolve().parents[1]
SEED_SQL = ROOT / "docs" / "qa" / "gd3-d1" / "seed-old-crs.sql"
APP_ROLE = "gd3_e2e_rls_app"
TENANT_A = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
CLIENT_B = "d1000000-0000-4000-8000-0000000000cb"
CLIENT_C = "d1000000-0000-4000-8000-0000000000cc"  # D11: a second client of tenant A, outside the scoped users
HCM = "Asia/Ho_Chi_Minh"
REQUIRED_VERSIONS = ("gd3-d1-cr-core", "gd3-d2-cr-workflow", "gd3-d3-k0-function", "b4-tenant-rbac", "b5-gateway")
USERS = {
    "approver_a": ("e2e00000-0000-4000-8000-00000000a001", TENANT_A, "approver", [CLIENT_A]),
    "admin_a": ("e2e00000-0000-4000-8000-00000000a002", TENANT_A, "admin_tenant", []),
    "buyer_a": ("e2e00000-0000-4000-8000-00000000a003", TENANT_A, "media_buyer", [CLIENT_A]),
    "am_a": ("e2e00000-0000-4000-8000-00000000a004", TENANT_A, "account_manager", [CLIENT_A]),
    "buyer_gone": ("e2e00000-0000-4000-8000-00000000a005", TENANT_A, "media_buyer", [CLIENT_A]),
    "approver_b": ("e2e00000-0000-4000-8000-00000000b001", TENANT_B, "approver", [CLIENT_B]),
}
FLAGS_ON = {
    "PTT_META_AGENT_CR_CORE_ENABLED": "1", "PTT_META_AGENT_CR_APPROVAL_ENABLED": "1",
    "PTT_META_AGENT_EXECUTOR_ENABLED": "1", "PTT_META_AGENT_ROLLBACK_ENABLED": "1",
    "PTT_META_AGENT_KILL_SWITCH_ENABLED": "1", "PTT_META_AGENT_BREAKERS_ENABLED": "1",
    "PTT_META_AGENT_POLICY_LIVE_ENABLED": "1", "PTT_META_AGENT_L2_AUTO_ENABLED": "1",
    "PTT_META_AGENT_TOKEN_ROTATION_ENABLED": "1", "PTT_META_AGENT_PORTAL_SUMMARY_ENABLED": "1",
    "PTT_META_AGENT_WRITE_GATEWAY_ENABLED": "1", "PTT_META_AGENT_AUDIT_LOG_ENABLED": "1",
    "PTT_META_AGENT_TENANT_RLS_ENABLED": "1",
}
THRESHOLDS = {
    "autonomy": {"max_level": "L2"},
    "trust_score": {"min_acceptance_rate": 0.6, "min_improvement_72h_rate": 0.5, "worsen_tolerance_pct": 10},
    "backtest": {"min_agreement_rate": 0.8, "max_false_positive_rate": 0.1},
    # The default 00:00-06:00 account-time blackout would hold every CR when the suite runs at night; no window keeps
    # the end-to-end run independent of the wall clock (blackout itself is covered by the D5 tests).
    "blackout.windows_ad_account_tz": [],
}
RW = ("campaign_write_requests", "change_request_items", "meta_cr_object_locks", "meta_workflow_state",
      "meta_workflow_steps", "meta_workflow_jobs", "meta_workflow_timers", "meta_policy_evaluations")
INSERT_ONLY = ("change_request_approvals", "meta_change_verifications", "meta_agent_audit_log", "notification_outbox",
               "meta_policies")
RO = ("tenants", "meta_playbook_runs", "meta_recommendations", "tenant_role_templates", "tenant_role_assignments",
      "meta_api_calls", "meta_entity_snapshots", "meta_autonomy_settings", "meta_trust_scores", "meta_backtest_runs",
      "meta_shadow_actions", "daily_performance", "clients", "hub_campaign_map", "meta_object_pins")
UPSERT = ("meta_circuit_breakers", "meta_kill_switches")
UPDATE = ("client_channel_accounts",)


def _safe(url: str) -> str:
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1] or parsed.port in (None, 5432, 5433):
        raise SystemExit("refusing: database name must contain 'test' and the port must not be 5432/5433")
    return url


def app_url(url: str) -> str:
    parsed = urlparse(_safe(url))
    return urlunparse(parsed._replace(netloc=f"{APP_ROLE}@{parsed.hostname or '127.0.0.1'}:{parsed.port}"))


def _admin(url: str) -> Any:
    import psycopg2

    conn = psycopg2.connect(_safe(url))
    conn.autocommit = True
    return conn


def _see_tenant(cur: Any, tenant: str = TENANT_A) -> None:
    """FORCE RLS on approvals and kill switches hides rows from a NOSUPERUSER owner until app.tenant_id is set."""
    cur.execute("SELECT set_config('app.tenant_id', %s, false)", (tenant,))


def _repo(url: str) -> Any:
    import psycopg2

    from ptt_meta.change_requests import PostgresChangeRequestRepository

    target = app_url(url)
    return PostgresChangeRequestRepository(lambda: psycopg2.connect(target))


def _pending(url: str, run: str, name: str, risk: str, client: str = CLIENT_A) -> str:
    from ptt_meta.change_requests import ChangeItem, create_change_request, transition_change_request

    repo = _repo(url)
    env = {"PTT_META_AGENT_CR_CORE_ENABLED": "1"}
    cr = create_change_request(
        repo, tenant_id=TENANT_A, client_id=client, submitted_by="e2e-creator", source="human",
        idempotency_key=f"e2e-{run}-{name}", items=[ChangeItem("adset", f"e2e-{run}-obj-{name}", 100, 95)],
        action="decrease_budget", account_timezone=HCM, ad_account_id=f"act_e2e_{run}", currency="VND",
        risk_level=risk, environ=env,
    ).change_request.id
    current = "DRAFT"
    for target in ("POLICY_CHECK", "PENDING_APPROVAL"):
        transition_change_request(repo, tenant_id=TENANT_A, cr_id=cr, from_state=current, to_state=target,
                                  idempotency_key=f"t:{target}", environ=env)
        current = target
    return cr


def prepare(url: str) -> dict[str, Any]:
    conn = _admin(url)
    with conn.cursor() as cur:
        cur.execute("SELECT version FROM schema_migrations WHERE version = ANY(%s)", (list(REQUIRED_VERSIONS),))
        if len(cur.fetchall()) != len(REQUIRED_VERSIONS):
            raise SystemExit("apply the gateway, tenant RBAC, D1, D2 and D3 migrations first")
        cur.execute(SEED_SQL.read_text(encoding="utf-8"))
        cur.execute("INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, 'D11C', 'd11 client c', %s) "
                    "ON CONFLICT (id) DO NOTHING", (CLIENT_C, TENANT_A))
        cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
        if cur.fetchone() is None:
            cur.execute(f"CREATE ROLE {APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS")
        cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {', '.join(RW)} TO {APP_ROLE}")
        cur.execute(f"GRANT SELECT, INSERT ON {', '.join(INSERT_ONLY)} TO {APP_ROLE}")
        cur.execute(f"GRANT SELECT ON {', '.join(RO)} TO {APP_ROLE}")
        cur.execute(f"GRANT SELECT, INSERT, UPDATE ON {', '.join(UPSERT)} TO {APP_ROLE}")
        cur.execute(f"GRANT SELECT, UPDATE ON {', '.join(UPDATE)} TO {APP_ROLE}")
        cur.execute(f"GRANT EXECUTE ON FUNCTION public.ptt_meta_k0_active() TO {APP_ROLE}")
        cur.execute("DELETE FROM meta_policies WHERE tenant_id IN (%s, %s) AND scope IN ('platform', 'tenant')",
                    (TENANT_A, TENANT_B))
        cur.execute("INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active) "
                    "VALUES (%s, %s, 'tenant', NULL, 1000, %s::jsonb, TRUE)",
                    (str(uuid.uuid4()), TENANT_A, json.dumps(THRESHOLDS)))
        refs = [u[0] for u in USERS.values()]
        cur.execute("DELETE FROM tenant_role_assignments WHERE user_ref = ANY(%s)", (refs,))
        cur.execute("DELETE FROM staff_user_clients WHERE user_id = ANY(%s::uuid[])", (refs,))
        for name, (user, tenant, role, clients) in USERS.items():
            cur.execute("INSERT INTO staff_users (id, email, password_hash, display_name, position_id) "
                        "VALUES (%s, %s, '!', %s, 1) ON CONFLICT (id) DO NOTHING",
                        (user, f"{name}@e2e.test", f"E2E {name}"))
            cur.execute("INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                        (str(uuid.uuid4()), tenant, user, role))
            for client in clients:
                cur.execute("INSERT INTO staff_user_clients (user_id, client_id) VALUES (%s, %s)", (user, client))
        cur.execute("INSERT INTO meta_tenant_portal_settings (tenant_id, portal_summary_enabled) VALUES (%s, TRUE) "
                    "ON CONFLICT (tenant_id) DO UPDATE SET portal_summary_enabled = TRUE", (TENANT_A,))
        _see_tenant(cur)
        cur.execute("UPDATE meta_kill_switches SET active = FALSE, deactivated_at = NOW() WHERE active")
        _see_tenant(cur, TENANT_B)
        cur.execute("UPDATE meta_kill_switches SET active = FALSE, deactivated_at = NOW() WHERE active")
        _see_tenant(cur)
    run = uuid.uuid4().hex[:8]
    crs = {name: _pending(url, run, name, risk) for name, risk in
           (("api_r2", "R2"), ("direct_r2", "R2"), ("api_r3", "R3"), ("direct_r3", "R3"), ("reject", "R2"),
            ("portal", "R2"), ("hidden", "R2"), ("buyer", "R2"), ("gone", "R2"), ("killed", "R2"))}
    crs["outside"] = _pending(url, run, "outside", "R2", client=CLIENT_C)
    with conn.cursor() as cur:
        cur.execute("UPDATE campaign_write_requests SET status = 'MONITORING', executed_at = NOW() WHERE id = %s",
                    (crs["portal"],))
    conn.close()
    return {"app_url": app_url(url), "tenant_a": TENANT_A, "tenant_b": TENANT_B, "client_a": CLIENT_A,
            "client_b": CLIENT_B, "client_c": CLIENT_C, "users": {k: v[0] for k, v in USERS.items()}, "crs": crs,
            "account": f"act_e2e_{run}", "flags": FLAGS_ON}


def direct(url: str, cr: str, actor: str, scope: str = '"*"') -> dict[str, Any]:
    """The D6 call with what build_deps gives the cr_api process: Postgres stores, no write gate and the D11
    server-side facts read on the application role for this actor and client scope."""
    import psycopg2

    from ptt_meta.change_requests import ChangeRequestError
    from ptt_meta.circuit_breakers import PostgresCircuitBreakerStore
    from ptt_meta.cr_api_facts import server_facts
    from ptt_meta.cr_api_views import cr_row
    from ptt_meta.cr_approvals import approve_change_request, server_now
    from ptt_meta.kill_switches import PostgresKillSwitchStore

    target = app_url(url)

    def connect() -> Any:
        return psycopg2.connect(target)

    raw_scope = json.loads(scope)
    client_scope = raw_scope if raw_scope == "*" else frozenset(raw_scope)
    repo = _repo(url)
    now = server_now()
    with repo.unit(TENANT_A) as unit:
        facts = server_facts(unit, cr_row(unit, cr) or {}, actor=actor, client_scope=client_scope, now=now)
    stores = {"kill_switch_store": PostgresKillSwitchStore(connect), "breaker_store": PostgresCircuitBreakerStore(connect)}
    try:
        result = approve_change_request(repo, tenant_id=TENANT_A, cr_id=cr, actor_id=actor, action={},
                                        context=facts, environ=FLAGS_ON, stores=stores, now=now)
    except ChangeRequestError as exc:
        return {"error": exc.code, "facts": facts}
    return {"states": list(result.states), "risk_level": result.risk_level, "on_hold": result.on_hold, "facts": facts}


def state(url: str, cr: str) -> dict[str, Any]:
    conn = _admin(url)
    with conn.cursor() as cur:
        _see_tenant(cur)
        cur.execute("SELECT status, risk_level FROM campaign_write_requests WHERE id = %s", (cr,))
        status, risk = cur.fetchone()
        cur.execute("SELECT approver_id, decision FROM change_request_approvals WHERE cr_id = %s ORDER BY 1", (cr,))
        approvals = [list(r) for r in cur.fetchall()]
        cur.execute("SELECT action, request_id, actor, tenant_id::text FROM meta_agent_audit_log WHERE object_ref = %s "
                    "AND action LIKE 'gd3_api.%%' ORDER BY id", (cr,))
        audit = [list(r) for r in cur.fetchall()]
        cur.execute("SELECT stage, decision, checks FROM meta_policy_evaluations WHERE cr_id = %s ORDER BY evaluated_at",
                    (cr,))
        rows = cur.fetchall()
    conn.close()
    evaluations = [[stage, decision] for stage, decision, _ in rows]
    holds = [sorted({c.get("rule_id") for c in (checks or []) if isinstance(c, dict) and c.get("on_hold")})
             for _, _, checks in rows]
    return {"status": status, "risk_level": risk, "approvals": approvals, "audit": audit, "evaluations": evaluations,
            "holds": holds}


def kills(url: str, scope_id: str) -> dict[str, Any]:
    conn = _admin(url)
    with conn.cursor() as cur:
        _see_tenant(cur)
        cur.execute("SELECT level, active, reason, actor, tenant_id::text FROM meta_kill_switches WHERE scope_id = %s "
                    "ORDER BY activated_at", (scope_id,))
        rows = [list(r) for r in cur.fetchall()]
        cur.execute("SELECT action, request_id, actor FROM meta_agent_audit_log WHERE object_ref = 'kill.activate' "
                    "OR object_ref = 'kill.deactivate' ORDER BY id")
        audit = [list(r) for r in cur.fetchall()]
    conn.close()
    return {"rows": rows, "audit": audit}


S21_RECOMMENDATIONS = {
    "pause_adset": ("PB-02", {"old": "ACTIVE", "new": "PAUSED"}),
    "decrease_budget": ("FR-6.1", {"old": 100000, "new": 90000}),
}


def recommendation(url: str, account: str, kind: str = "pause_adset", locale: str = "") -> dict[str, Any]:
    """S2-1: one pending R2 recommendation of client A (pause an ad set, or decrease a campaign budget). FAKE values only.
    S2-2: locale="locale" also registers the ad account of client A with a currency and a timezone (FAKE)."""
    playbook, action = S21_RECOMMENDATIONS[kind]
    run = uuid.uuid4().hex[:8]
    rec, oid = str(uuid.uuid4()), f"e2e-{run}-obj-s21-{kind}"
    conn = _admin(url)
    with conn.cursor() as cur:
        _see_tenant(cur)
        if locale == "locale":
            cur.execute(
                "INSERT INTO client_channel_accounts (id, tenant_id, client_id, channel, external_account_id, meta, "
                "currency, timezone_name) VALUES (%s, %s, %s, 'meta', %s, '{}'::jsonb, 'VND', 'Asia/Ho_Chi_Minh') "
                "ON CONFLICT DO NOTHING", (str(uuid.uuid4()), TENANT_A, CLIENT_A, account))
        cur.execute(
            "INSERT INTO meta_recommendations (id, tenant_id, client_id, ad_account_id, type, object_id, action, reason, "
            "evidence, expected_impact, confidence, measurement_method, risk_level, playbook_code, status, expires_at, "
            "idempotency_key, data_fingerprint) VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb, "
            "'FAKE s2-1 e2e', '{}'::jsonb, '{}'::jsonb, 'trung bình', 'FAKE', 'R2', %s, 'chờ duyệt', "
            "NOW() + INTERVAL '1 day', %s, 'fake')",
            (rec, TENANT_A, CLIENT_A, account, kind, oid, json.dumps(action), playbook, f"e2e-s21-{run}"))
    conn.close()
    return {"recommendation_id": rec, "object_id": oid}


def rec_state(url: str, rec: str) -> dict[str, Any]:
    conn = _admin(url)
    with conn.cursor() as cur:
        _see_tenant(cur)
        cur.execute("SELECT status FROM meta_recommendations WHERE id = %s", (rec,))
        status = cur.fetchone()[0]
        cur.execute("SELECT id::text, status FROM campaign_write_requests WHERE recommendation_id = %s", (rec,))
        crs = [list(r) for r in cur.fetchall()]
    conn.close()
    return {"status": status, "crs": crs}


def cr_locale(url: str, cr: str) -> dict[str, Any]:
    """S2-2: currency and account_timezone stored on one CR."""
    conn = _admin(url)
    with conn.cursor() as cur:
        cur.execute("SELECT currency, account_timezone FROM campaign_write_requests WHERE id = %s", (cr,))
        currency, tz = cur.fetchone()
    conn.close()
    return {"currency": currency, "account_timezone": tz}


def monitoring_stub(url: str) -> dict[str, Any]:
    """S2-1: a MONITORING CR of client A whose stub write is stored the way the executor stores it
    (meta_response.execution.items[oid] applied, change_request_items applied): 100 -> 95 on daily_budget."""
    run = uuid.uuid4().hex[:8]
    cr = _pending(url, run, "s21-monitoring", "R2")
    oid = f"e2e-{run}-obj-s21-monitoring"
    execution = {"cycle": 1, "outcome": "success", "outcome_reason": "all_items_applied",
                 "finished_at": datetime.now(timezone.utc).isoformat(),
                 "items": {oid: {"field": "daily_budget", "value": 95, "expected": 100, "expected_source": "item",
                                 "meta_call_key": f"e2e-{run}-s21", "state": "applied", "attempts": 1}}}
    conn = _admin(url)
    with conn.cursor() as cur:
        cur.execute("UPDATE campaign_write_requests SET status = 'MONITORING', executed_at = NOW(), "
                    "meta_response = COALESCE(meta_response, '{}'::jsonb) || %s::jsonb WHERE id = %s",
                    (json.dumps({"execution": execution}), cr))
        cur.execute("UPDATE change_request_items SET status = 'applied' WHERE cr_id = %s", (cr,))
    conn.close()
    return {"cr_id": cr, "object_id": oid}


def cleanup(url: str) -> dict[str, Any]:
    conn = _admin(url)
    with conn.cursor() as cur:
        cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
        if cur.fetchone() is not None:
            cur.execute(f"DROP OWNED BY {APP_ROLE}")
            cur.execute(f"DROP ROLE {APP_ROLE}")
    conn.close()
    return {"ok": True}


def main(argv: list[str]) -> None:
    command, url, *rest = argv
    handlers = {"prepare": prepare, "direct": direct, "state": state, "kills": kills, "cleanup": cleanup}
    handlers.update({"recommendation": recommendation, "rec_state": rec_state, "monitoring_stub": monitoring_stub})
    handlers["cr_locale"] = cr_locale
    print(json.dumps(handlers[command](url, *rest), default=str))


if __name__ == "__main__":
    main(sys.argv[1:])
