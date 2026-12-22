"""GĐ3 D10 on Postgres: L1 -> L2 promotion ledger per tenant (inactive meta_policies rows, no migration), an L2
auto-applied CR through MetaWriteMock with no signature and its automatic rollback, the expired DRAFT rollback refused
on a policy re-run, run_verify_pass over more than 100 CRs, the budget save path reading this tenant's snapshot, the
L3 playbooks PB-08 (breaker) and PB-01 (pause CRs waiting for a person), and proof that D10 adds no migration and
leaves the schema and RLS unchanged.

Runs only when PTT_META_GD3_D10_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, with the project migrations, D1, D2, D3 and docs/qa/gd3-d1/seed-old-crs.sql applied.
Application queries connect as gd3_d10_rls_app (LOGIN NOSUPERUSER NOBYPASSRLS). Meta is MetaWriteMock only; no key,
no token, no network, no model.
"""
from __future__ import annotations

import json
import os
import unittest
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterator
from unittest import mock as umock
from urllib.parse import urlparse

from ptt_meta.audit_stub import ListAuditSink
from ptt_meta.autonomy_promotion import (
    L2_FLAG,
    confirm_promotion,
    ledger_records,
    record_fact,
    request_promotion,
)
from ptt_meta.change_requests import (
    ChangeItem,
    ChangeRequestError,
    PostgresChangeRequestRepository,
    create_change_request,
    transition_change_request,
)
from ptt_meta.circuit_breakers import FLAG as CB_FLAG
from ptt_meta.circuit_breakers import PostgresCircuitBreakerStore
from ptt_meta.cr_approvals import CrApprovalError, approve_change_request
from ptt_meta.cr_rollback import AUTO_ACTOR, PROPOSAL_GRACE_HOURS, auto_rollback, expire_rollback_proposals, \
    request_rollback, run_rollback_pass
from ptt_meta.cr_server_inputs import run_policy_check_server
from ptt_meta.cr_verify import MockReader, run_verify_pass, verify_after_write
from ptt_meta.executor import execute_change_request
from ptt_meta.kill_switches import FLAG as KS_FLAG
from ptt_meta.kill_switches import InMemoryKillSwitchStore
from ptt_meta.l2_gate import FACT_KILL_ROLLBACK_TEST, FACT_TEST_ACCOUNT_TRIAL
from ptt_meta.l3_gate import L3_FLAG, promote_playbook_l3
from ptt_meta.meta_write_mock import FakeClock, MetaWriteMock
from ptt_meta.playbook_l3 import run_playbook
from ptt_meta.write_gateway import WriteQuotaGate
from tests.test_meta_agent_gd3_d3_db import SEED_SQL, _connect, _run, _snapshot
from tests.test_meta_agent_gd3_d8_db import fresh

ROOT = Path(__file__).resolve().parents[1]
REQUIRED_VERSIONS = ("gd3-d1-cr-core", "gd3-d2-cr-workflow", "gd3-d3-k0-function", "b4-tenant-rbac", "b5-gateway")
TENANT_A = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
CLIENT_B = "d1000000-0000-4000-8000-0000000000cb"
APP_ROLE = "gd3_d10_rls_app"
APP_RW_TABLES = ("campaign_write_requests", "change_request_items", "meta_cr_object_locks", "meta_workflow_state",
                 "meta_workflow_steps", "meta_workflow_jobs", "meta_workflow_timers",
                 "meta_policy_evaluations")
APP_INSERT_TABLES = ("change_request_approvals", "meta_change_verifications", "meta_policies")
APP_RO_TABLES = ("tenants", "meta_playbook_runs", "meta_recommendations", "tenant_role_templates", "tenant_role_assignments",
                 "meta_api_calls", "meta_entity_snapshots", "meta_autonomy_settings", "meta_trust_scores",
                 "meta_backtest_runs", "meta_shadow_actions", "daily_performance", "clients", "hub_campaign_map")
APP_UPSERT_TABLES = ("meta_circuit_breakers",)
APP_UPDATE_TABLES = ("client_channel_accounts",)
ENV = {"PTT_META_AGENT_CR_CORE_ENABLED": "1", "PTT_META_AGENT_POLICY_LIVE_ENABLED": "1",
       "PTT_META_AGENT_CR_APPROVAL_ENABLED": "1", "PTT_META_AGENT_EXECUTOR_ENABLED": "1",
       "PTT_META_AGENT_WRITE_GATEWAY_ENABLED": "1", "PTT_META_AGENT_ROLLBACK_ENABLED": "1"}
ENV_L2 = {**ENV, L2_FLAG: "1", KS_FLAG: "1", CB_FLAG: "1"}
ENV_L3 = {**ENV_L2, L3_FLAG: "1"}
CR_ONLY = {"PTT_META_AGENT_CR_CORE_ENABLED": "1"}
HCM = "Asia/Ho_Chi_Minh"
DAY = datetime(2026, 1, 1, 7, 0, tzinfo=timezone.utc)
DEC = "budget_decrease"
# Test values for the thresholds the catalogue leaves null (a tenant policy sets them; the code invents none).
THRESHOLDS = {
    "autonomy": {"max_level": "L2"},
    "trust_score": {"min_acceptance_rate": 0.6, "min_improvement_72h_rate": 0.5, "worsen_tolerance_pct": 10},
    "backtest": {"min_agreement_rate": 0.8, "max_false_positive_rate": 0.1},
}


class TestNoD10Migration(unittest.TestCase):
    def test_no_gd3_d10_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d10" in n or "gd3_d10" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D10_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D10_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


class _D10Case(unittest.TestCase):
    url: str
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        with cls.admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.schema_migrations') IS NOT NULL")
            if not cur.fetchone()[0]:
                cls.admin.close()
                raise unittest.SkipTest("apply the project migrations first")
            cur.execute("SELECT version FROM schema_migrations WHERE version = ANY(%s)", (list(REQUIRED_VERSIONS),))
            if len(cur.fetchall()) != len(REQUIRED_VERSIONS):
                cls.admin.close()
                raise unittest.SkipTest("apply the gateway, tenant RBAC, D1, D2 and D3 migrations first")
        _run(cls.admin, SEED_SQL)
        cls.schema_before = [s for s in _snapshot(cls.admin) if not s.startswith("rows|")]
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {', '.join(APP_RW_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT, INSERT ON {', '.join(APP_INSERT_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT ON {', '.join(APP_RO_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE ON {', '.join(APP_UPSERT_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT, UPDATE ON {', '.join(APP_UPDATE_TABLES)} TO {APP_ROLE}")
            cur.execute("DELETE FROM meta_policies WHERE tenant_id IN (%s, %s) AND scope IN ('platform', 'tenant')",
                        (TENANT_A, TENANT_B))
            cur.execute("INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active) "
                        "VALUES (%s, %s, 'tenant', NULL, 1000, %s::jsonb, TRUE)",
                        (str(uuid.uuid4()), TENANT_A, json.dumps(THRESHOLDS)))
        cls.run_id = uuid.uuid4().hex[:10]
        with cls.admin.cursor() as cur:
            for name, role in (("m1", "media_buyer"), ("p1", "approver"), ("a1", "admin_tenant")):
                cur.execute("INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                            (str(uuid.uuid4()), TENANT_A, cls.user(name), role))

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            tables = (*APP_RW_TABLES, *APP_INSERT_TABLES, *APP_RO_TABLES, *APP_UPSERT_TABLES, *APP_UPDATE_TABLES)
            cur.execute(f"REVOKE ALL ON {', '.join(tables)} FROM {APP_ROLE}")
            cur.execute("DELETE FROM meta_policies WHERE tenant_id = %s AND scope = 'tenant'", (TENANT_A,))
        cls.admin.close()

    @classmethod
    def user(cls, name: str) -> str:
        return f"d10-{cls.run_id}-{name}"

    def setUp(self) -> None:
        self.clock = FakeClock(DAY)
        self.mock = MetaWriteMock(clock=self.clock)
        self.ks = InMemoryKillSwitchStore(clock=self.clock)
        self.ks.tenants.update({TENANT_A, TENANT_B})
        self.cb = PostgresCircuitBreakerStore(self.app_connect(), clock=self.clock)
        self.gate = WriteQuotaGate(mock=self.mock, clock=self.clock, environ=ENV_L2, default_access_tier="limited",
                                   kill_switch_store=self.ks, breaker_store=self.cb)
        self.sink = ListAuditSink()
        patcher = umock.patch.dict(os.environ, {"PTT_META_CAMPAIGN_WRITE_STUB": "1"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def app_conn(self) -> Any:
        conn = _connect(self.url, autocommit=False, user=APP_ROLE)
        self.addCleanup(conn.close)
        return conn

    def app_connect(self) -> Callable[[], Any]:
        return lambda: _connect(self.url, autocommit=False, user=APP_ROLE)

    def repo(self) -> PostgresChangeRequestRepository:
        return PostgresChangeRequestRepository(self.app_connect())

    def key(self, name: str) -> str:
        return f"d10-{self.run_id}-{name}"

    def oid(self, name: str) -> str:
        return self.key(f"obj-{name}")

    def one(self, sql: str, *args: Any) -> Any:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()

    def exec(self, sql: str, *args: Any) -> None:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)

    def status(self, cr: str) -> str:
        return self.one("SELECT status FROM campaign_write_requests WHERE id = %s", cr)[0]

    def stores(self) -> dict[str, Any]:
        return {"kill_switch_store": self.ks, "breaker_store": self.cb, "write_gate": self.gate}

    # --- autonomy facts (seeded as the GĐ2 jobs would) ---

    def trust(self, account: str, action_type: str = DEC, *, day: datetime | None = None) -> None:
        self.exec(
            "INSERT INTO meta_trust_scores (id, tenant_id, client_id, ad_account_id, action_type, score_date, "
            "acceptance_rate, improve_72h_rate, rollback_rate, n_acceptance, n_improvement, n_rollback, n_decisions, "
            "shadow_agreement_rate, n_shadow, n_shadow_no_action, score, weak_indicator, eligible, reason, cb11_marked, "
            "cb11_reason) VALUES (%s, %s, %s, %s, %s, %s, 0.7, 0.6, 0.05, 40, 40, 2, 40, 0.85, 20, 0, 0.8, FALSE, "
            "TRUE, 'ok', FALSE, '')",
            str(uuid.uuid4()), TENANT_A, CLIENT_A, account, action_type, (day or DAY).date())

    def backtest(self, account: str, rule: str, at: datetime) -> None:
        self.exec(
            "INSERT INTO meta_backtest_runs (id, tenant_id, client_id, ad_account_id, rule_or_playbook, code_version, "
            "seed, metrics, passed, reason, l2_ready, run_at) VALUES (%s, %s, %s, %s, %s, 'v1', 's', '{}'::jsonb, "
            "TRUE, 'ok', TRUE, %s)",
            str(uuid.uuid4()), TENANT_A, CLIENT_A, account, rule, at)

    def account(self, name: str) -> str:
        acct = self.key(f"act-{name}")
        self.exec("INSERT INTO meta_autonomy_settings (id, tenant_id, client_id, ad_account_id, level, actor_id, "
                  "created_at) VALUES (%s, %s, %s, %s, 'L1', 'seed', %s)",
                  str(uuid.uuid4()), TENANT_A, CLIENT_A, acct, DAY - timedelta(days=40))
        self.trust(acct)
        self.backtest(acct, DEC, DAY - timedelta(days=1))
        self.exec("INSERT INTO client_channel_accounts (id, tenant_id, client_id, channel, external_account_id, meta, "
                  "token_scopes) VALUES (%s, %s, %s, 'meta', %s, '{}'::jsonb, ARRAY['ads_read', 'ads_management'])",
                  str(uuid.uuid4()), TENANT_A, CLIENT_A, acct)
        return acct

    def promote(self, acct: str, action_type: str = DEC) -> dict[str, Any]:
        recorded = record_fact(self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id=acct,
                               name=FACT_KILL_ROLLBACK_TEST, passed=True, actor_id=self.user("a1"), environ=ENV_L2,
                               now=self.clock())
        self.assertTrue(recorded["ok"], recorded)
        asked = request_promotion(self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id=acct,
                                  action_type=action_type, actor_id=self.user("a1"), environ=ENV_L2, now=self.clock())
        self.assertTrue(asked["ok"], asked)
        done = confirm_promotion(self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id=acct,
                                 pending_id=asked["pending_id"], actor_id=self.user("p1"), environ=ENV_L2,
                                 now=self.clock())
        self.assertTrue(done["ok"], done)
        return done

    def agent_cr(self, acct: str, name: str, old: Any = 100, new: Any = 95, env: dict[str, str] = ENV_L2) -> str:
        oid = self.oid(name)
        self.mock.seed(oid, acct, daily_budget=old)
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by="agent:loop", source="agent",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, old, new)],
            action="decrease_budget", account_timezone=HCM, ad_account_id=acct, currency="VND", environ=CR_ONLY,
        ).change_request.id
        run_policy_check_server(self.repo(), tenant_id=TENANT_A, cr_id=cr, fresh_facts=fresh(), stores=self.stores(),
                                environ=env, now=self.clock())
        return cr

    def tenant_b_cursor(self) -> Any:
        conn = self.app_conn()
        cur = conn.cursor()
        cur.execute("SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)",
                    (TENANT_B,))
        return conn, cur


class TestPromotionOnPostgres(_D10Case):
    def test_saved_and_read_per_tenant(self) -> None:
        acct = self.account("iso")
        self.promote(acct)
        with self.repo().unit(TENANT_A) as unit:
            self.assertEqual([r["kind"] for r in ledger_records(unit, CLIENT_A, acct)], ["fact", "pending", "promoted"])
            active = len(unit.active_policies())
        with self.repo().unit(TENANT_B) as unit:
            self.assertEqual(ledger_records(unit, CLIENT_A, acct), [])
        rows = self.one("SELECT COUNT(*), BOOL_OR(active), MIN(tenant_id::text), MAX(tenant_id::text) "
                        "FROM meta_policies WHERE scope = 'account' AND scope_id = %s", acct)
        self.assertEqual(rows, (3, False, TENANT_A, TENANT_A))
        with self.repo().unit(TENANT_A) as unit:
            self.assertEqual(len(unit.active_policies()), active)
        conn, cur = self.tenant_b_cursor()
        cur.execute("SELECT COUNT(*) FROM meta_policies WHERE scope_id = %s", (acct,))
        self.assertEqual(cur.fetchone()[0], 0)
        # S2-4: the application role has SELECT, INSERT only; a change or a removal is refused outright.
        for statement in ("UPDATE meta_policies SET active = TRUE WHERE scope_id = %s",
                          "DELETE FROM meta_policies WHERE scope_id = %s"):
            cur.execute("SAVEPOINT s2_4_no_change")
            with self.assertRaises(Exception) as refused:
                cur.execute(statement, (acct,))
            self.assertIn("permission denied", str(refused.exception))
            cur.execute("ROLLBACK TO SAVEPOINT s2_4_no_change")
        with self.assertRaises(Exception):
            cur.execute("INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active) "
                        "VALUES (%s, %s, 'account', %s, 0, '{\"meta_autonomy\": {}}'::jsonb, FALSE)",
                        (str(uuid.uuid4()), TENANT_A, acct))
        conn.rollback()
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_policies WHERE scope_id = %s", acct)[0], 3)
        refused = request_promotion(self.repo(), tenant_id=TENANT_B, client_id=CLIENT_A, ad_account_id=acct,
                                    action_type=DEC, actor_id=self.user("a1"), environ=ENV_L2, now=self.clock())
        self.assertFalse(refused["ok"])


class TestL2AutoOnPostgres(_D10Case):
    def test_auto_cr_runs_without_signatures_then_rolls_back(self) -> None:
        acct = self.account("auto")
        self.promote(acct)
        cr = self.agent_cr(acct, "auto")
        level, after, meta = self.one("SELECT autonomy_level, execute_after, meta_response FROM campaign_write_requests "
                                      "WHERE id = %s", cr)
        self.assertEqual((self.status(cr), level, after), ("SCHEDULED", "L2", DAY + timedelta(minutes=15)))
        self.assertEqual((meta["autonomy"]["auto_applied"], meta["autonomy"]["delay_minutes"]), (True, 15))
        out = execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, gate=self.gate, fresh_facts=fresh(),
                                     environ=ENV_L2, now=self.clock())
        self.assertEqual(out.outcome, "not_due")
        self.clock.advance(minutes=15)
        out = execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, gate=self.gate, fresh_facts=fresh(),
                                     environ=ENV_L2, now=self.clock())
        self.assertEqual(out.status, "SUCCESS")
        executed, undo = self.one("SELECT executed_at, undo_until FROM campaign_write_requests WHERE id = %s", cr)
        self.assertEqual(undo, executed + timedelta(hours=24))
        verified = verify_after_write(self.repo(), tenant_id=TENANT_A, cr_id=cr, reader=MockReader(self.mock),
                                      environ=ENV_L2, now=self.clock())
        self.assertEqual(verified.status, "MONITORING")
        self.assertEqual(self.one("SELECT COUNT(*) FROM change_request_approvals WHERE cr_id = %s", cr)[0], 0)
        steps = self.one("SELECT array_agg(idempotency_key ORDER BY created_at) FROM meta_workflow_steps "
                         "WHERE workflow_id = %s", f"cr:{cr}")[0] or []
        self.assertTrue(steps)
        self.clock.advance(minutes=1)
        rolled = auto_rollback(self.repo(), tenant_id=TENANT_A, cr_id=cr, mock=self.mock, fresh_facts=fresh(),
                               stores=self.stores(), environ=ENV_L2, now=self.clock())
        self.assertEqual(rolled.outcome, "created")
        rb = self.one("SELECT source, submitted_by, parent_cr_id::text, status FROM campaign_write_requests "
                      "WHERE id = %s", rolled.rollback_cr_id)
        # The reverse of a decrease is an increase: the independent-model guard still asks a person.
        self.assertEqual(rb, ("rollback", AUTO_ACTOR, cr, "PENDING_APPROVAL"))

    def test_flag_off_is_d9(self) -> None:
        acct = self.account("off")
        self.promote(acct)
        env = {k: v for k, v in ENV_L2.items() if k != L2_FLAG}
        cr = self.agent_cr(acct, "off", env=env)
        row = self.one("SELECT status, autonomy_level, execute_after FROM campaign_write_requests WHERE id = %s", cr)
        self.assertEqual(row, ("PENDING_APPROVAL", None, None))


class TestReviewD9OnPostgres(_D10Case):
    def scheduled(self, name: str) -> str:
        oid = self.oid(name)
        self.mock.seed(oid, self.key("act"), daily_budget=100)
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("creator"), source="agent",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, 100, 95)], action="decrease_budget",
            account_timezone=HCM, ad_account_id=self.key("act"), currency="VND", environ=CR_ONLY,
        ).change_request.id
        current = "DRAFT"
        for target in ("POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED"):
            transition_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, from_state=current, to_state=target,
                                      idempotency_key=f"t:{target}", environ=CR_ONLY)
            current = target
        return cr

    def monitoring(self, name: str) -> str:
        cr = self.scheduled(name)
        gate = WriteQuotaGate(mock=self.mock, clock=self.clock, environ=ENV, default_access_tier="limited")
        out = execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, gate=gate, fresh_facts=fresh(),
                                     environ=ENV, now=self.clock())
        self.assertEqual(out.status, "SUCCESS")
        verified = verify_after_write(self.repo(), tenant_id=TENANT_A, cr_id=cr, reader=MockReader(self.mock),
                                      environ=ENV, now=self.clock())
        self.assertEqual(verified.status, "MONITORING")
        self.clock.advance(minutes=1)
        return cr

    def approve_all(self, cr: str, gate: Any) -> str:
        for signer in ("p1", "m1", "a1"):
            if self.status(cr) != "PENDING_APPROVAL":
                break
            try:
                approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user(signer),
                                       action={}, context=fresh(), environ=ENV, now=self.clock(),
                                       stores={"write_gate": gate})
            except CrApprovalError:
                continue
        return self.status(cr)

    def test_expired_draft_rollback_refused_on_policy_rerun(self) -> None:
        cr = self.monitoring("stuck")
        gate = WriteQuotaGate(mock=self.mock, clock=self.clock, environ=ENV, default_access_tier="limited")
        rb = request_rollback(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("creator"),
                              reader=MockReader(self.mock), fresh_facts=fresh(), environ=ENV,
                              now=self.clock()).rollback_cr_id
        self.assertEqual(self.approve_all(rb, gate), "SCHEDULED")
        self.mock.objects[self.oid("stuck")]["daily_budget"] = 77
        with umock.patch("ptt_meta.cr_rollback.check_validity", return_value=None):
            run_rollback_pass(self.repo(), tenant_id=TENANT_A, gate=gate, fresh_facts=fresh(), environ=ENV,
                              now=self.clock())
        self.assertEqual(self.status(rb), "DRAFT")
        executed = self.one("SELECT executed_at FROM campaign_write_requests WHERE id = %s", cr)[0]
        self.clock.now = executed + timedelta(hours=24 + PROPOSAL_GRACE_HOURS)
        expired = expire_rollback_proposals(self.repo(), tenant_id=TENANT_A, environ=ENV, now=self.clock(),
                                            audit_sink=self.sink)
        self.assertIn(rb, [e.rollback_cr_id for e in expired])
        evaluations = self.one("SELECT COUNT(*) FROM meta_policy_evaluations WHERE cr_id = %s", rb)[0]
        with self.assertRaises(ChangeRequestError) as caught:
            run_policy_check_server(self.repo(), tenant_id=TENANT_A, cr_id=rb, fresh_facts=fresh(), environ=ENV,
                                    now=self.clock())
        self.assertEqual(caught.exception.code, "rollback_expired")
        self.assertEqual(self.status(rb), "DRAFT")
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_policy_evaluations WHERE cr_id = %s", rb)[0], evaluations)

    def test_verify_pass_reads_every_cr_past_100(self) -> None:
        mine = []
        for i in range(105):
            cr = create_change_request(
                self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by="c1", source="agent",
                idempotency_key=self.key(f"bulk-{i}"), items=[ChangeItem("adset", self.oid(f"bulk-{i}"), 100, 95)],
                action="decrease_budget", account_timezone=HCM, ad_account_id=self.key("act"), environ=CR_ONLY,
            ).change_request.id
            mine.append(cr)
        self.exec("UPDATE campaign_write_requests SET status = 'SUCCESS' WHERE id = ANY(%s::uuid[])", mine)
        seen: list[str] = []

        def verify(repo: Any, *, cr_id: str, **kw: Any) -> Any:
            seen.append(cr_id)
            return cr_id

        try:
            with umock.patch("ptt_meta.cr_verify.verify_after_write", verify):
                run_verify_pass(self.repo(), tenant_id=TENANT_A, mock=self.mock, environ=ENV, now=self.clock(),
                                limit=100)
        finally:
            self.exec("UPDATE campaign_write_requests SET status = 'CANCELLED' WHERE id = ANY(%s::uuid[])", mine)
        self.assertTrue(set(mine) <= set(seen))
        self.assertEqual(len(seen), len(set(seen)))

    def test_budget_save_path_reads_this_tenant_snapshot(self) -> None:
        from ptt_meta import budget_recommend
        from ptt_meta.recommendations import RecommendationStore

        mine, other = self.key("camp-a"), self.key("camp-b")
        for tenant, external_id, budget in ((TENANT_A, mine, "90000"), (TENANT_B, other, "50000")):
            self.exec("INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body) VALUES (%s, %s, %s, %s)",
                      str(uuid.uuid4()), tenant, external_id, json.dumps({"daily_budget": budget}))
        source = [{"external_campaign_id": c, "current_daily_spend_vnd": 71234.5, "suggested_daily_budget_vnd": 99000,
                   "recommendation_type": "increase", "change_pct": 10, "rationale": "r", "client_id": CLIENT_A}
                  for c in (mine, other)]
        conn = self.app_conn()

        @contextmanager
        def connection() -> Iterator[Any]:
            yield conn

        store = RecommendationStore()
        env = {"PTT_META_ROAS_ENABLED": "1", "PTT_META_AGENT_RECOMMENDATIONS_ENABLED": "1"}
        with umock.patch.dict(os.environ, env), umock.patch.object(budget_recommend, "pg_connection", connection), \
                umock.patch.object(budget_recommend, "_recommendations", return_value=source):
            budget_recommend.publish_budget_recommendations_from_fetch(store, TENANT_A, client_id=CLIENT_A)
        conn.rollback()
        olds = sorted((r.action["old"] is None, r.action["old"]) for r in store.rows.values())
        self.assertEqual([o for _, o in olds], [90000, None])


class TestPlaybooksOnPostgres(_D10Case):
    def ready(self, name: str, playbook: str) -> str:
        acct = self.account(name)
        self.promote(acct)
        self.clock.advance(days=29)
        self.trust(acct, day=self.clock())
        self.backtest(acct, playbook, self.clock() - timedelta(days=1))
        self.exec("INSERT INTO meta_shadow_actions (id, tenant_id, client_id, object_ref, action, proposed_at, "
                  "playbook_code, ad_account_id) VALUES (%s, %s, %s, %s, 'alert', %s, %s, %s)",
                  str(uuid.uuid4()), TENANT_A, CLIENT_A, self.oid(f"{name}-shadow"), self.clock() - timedelta(days=15),
                  playbook, acct)
        trial = record_fact(self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id=acct,
                            name=FACT_TEST_ACCOUNT_TRIAL, passed=True, actor_id=self.user("a1"), playbook_code=playbook,
                            environ=ENV_L3, now=self.clock())
        self.assertTrue(trial["ok"], trial)
        out = promote_playbook_l3(self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id=acct,
                                  playbook_code=playbook, actor_id=self.user("a1"), breaker_store=self.cb,
                                  environ=ENV_L3, now=self.clock())
        self.assertTrue(out["ok"], out)
        return acct

    def play(self, acct: str, playbook: str, facts: dict[str, Any], key: str = "r1") -> dict[str, Any]:
        return run_playbook(self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id=acct,
                            playbook_code=playbook, run_key=self.key(key), facts=facts, kill_switch_store=self.ks,
                            breaker_store=self.cb, write_gate=self.gate, fresh_facts=fresh(), account_timezone=HCM,
                            currency="VND", environ=ENV_L3, now=self.clock())

    def test_pb08_opens_a_breaker_of_this_tenant_only(self) -> None:
        acct = self.ready("pb08", "PB-08")
        out = self.play(acct, "PB-08", {"account_status": "DISABLED"})
        self.assertEqual((out["breaker"]["opened"], out["breaker"]["code"]), (True, "CB-08"))
        mine = [(r.breaker_code, r.state) for r in self.cb.list_breakers(TENANT_A) if r.scope_id == acct]
        self.assertEqual(mine, [("CB-08", "open")])
        self.assertEqual([r for r in self.cb.list_breakers(TENANT_B) if r.scope_id == acct], [])
        self.assertEqual(self.one("SELECT COUNT(*) FROM campaign_write_requests WHERE external_account_id = %s",
                                  acct)[0], 0)
        self.assertTrue(self.play(acct, "PB-08", {"account_status": "DISABLED"})["replayed"])

    def test_pb01_creates_pause_crs_waiting_for_a_person(self) -> None:
        acct = self.ready("pb01", "PB-01")
        self.exec("INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active) "
                  "VALUES (%s, %s, 'account', %s, 1, %s::jsonb, TRUE)",
                  str(uuid.uuid4()), TENANT_A, acct,
                  json.dumps({"caps": {"daily_spend_per_ad_account": 1000}, "risk": {"max_objects_per_request": 2}}))
        objects = [{"level": "adset", "object_id": self.oid("high"), "spend_today": 900},
                   {"level": "adset", "object_id": self.oid("low"), "spend_today": 100},
                   {"level": "campaign", "object_id": self.oid("mid"), "spend_today": 500}]
        for o in objects:
            self.mock.seed(o["object_id"], acct, status="ACTIVE")
        out = self.play(acct, "PB-01", {"ad_account_spend_today": 1500, "objects": objects})
        self.assertEqual([c["object_id"] for c in out["created"]], [self.oid("high"), self.oid("mid")])
        for created in out["created"]:
            row = self.one("SELECT status, source, diff->>'playbook_code' FROM campaign_write_requests WHERE id = %s",
                           created["cr_id"])
            self.assertEqual(row, ("PENDING_APPROVAL", "playbook", "PB-01"))
        conn, cur = self.tenant_b_cursor()
        cur.execute("SELECT COUNT(*) FROM campaign_write_requests WHERE external_account_id = %s", (acct,))
        self.assertEqual(cur.fetchone()[0], 0)
        conn.rollback()
        self.assertEqual(self.mock.calls, [])


class TestSchemaAndRoles(_D10Case):
    def test_no_bypassrls_and_schema_unchanged(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            self.assertEqual(cur.fetchone(), (False, False))
            cur.execute("SELECT rolname FROM pg_roles WHERE rolbypassrls AND NOT rolsuper")
            self.assertEqual(cur.fetchall(), [])
        after = [s for s in _snapshot(self.admin) if not s.startswith("rows|")]
        self.assertEqual(self.schema_before, after)


if __name__ == "__main__":
    unittest.main()
