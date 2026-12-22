"""GĐ3 D5 on Postgres: meta_policies per level, meta_policy_evaluations, run_policy_check on real tables,
and proof that D5 adds no migration.

Runs only when PTT_META_GD3_D5_TEST_DATABASE_URL points to a throwaway database whose name contains
'test' on a port other than 5432/5433, with the project migrations, D1, D2, D3 and
docs/qa/gd3-d1/seed-old-crs.sql applied. Application queries connect as gd3_d5_rls_app
(LOGIN NOSUPERUSER NOBYPASSRLS). meta_policies, meta_policy_evaluations and campaign_write_requests keep
their C4 policy, which only isolates tenants when app.meta_tenant_rls = 'on'; the tests prove both sides.
"""
from __future__ import annotations

import json
import os
import unittest
import uuid
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from ptt_meta.change_requests import (
    FLAG as CR_FLAG,
    ChangeItem,
    PolicyLiveDisabled,
    PostgresChangeRequestRepository,
    create_change_request,
    run_policy_check,
)
from ptt_meta.meta_policy import evaluate_policy, record_live_evaluation
from ptt_meta.autonomy_grant import GRANT_CTX_KEY, AutonomyGrant
from ptt_meta.meta_policy_live import L2_FLAG
from ptt_meta.policy_params import (
    POLICY_LIVE_FLAG,
    PostgresPolicyDocumentStore,
    list_active_policies_cur,
    resolve_policy_params,
)
from ptt_meta.workflow_port import tenant_transaction
from tests.test_meta_agent_gd3_d3_db import SEED_SQL, _connect, _run, _snapshot

ROOT = Path(__file__).resolve().parents[1]
REQUIRED_VERSIONS = ("gd3-d1-risk-controls", "gd3-d2-cr-workflow", "gd3-d3-k0-function")
TENANT_A = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
APP_ROLE = "gd3_d5_rls_app"
APP_RW_TABLES = (
    "campaign_write_requests",
    "change_request_items",
    "meta_cr_object_locks",
    "meta_workflow_state",
    "meta_workflow_steps",
    "meta_workflow_jobs",
    "meta_workflow_timers",
    "meta_policy_evaluations",
)
# S2-4: the application only reads and appends meta_policies (same rights as the pilot role rnosai_meta_app).
APP_INSERT_TABLES = ("meta_policies",)
APP_RO_TABLES = ("tenants", "meta_playbook_runs", "meta_recommendations")
BOTH = {CR_FLAG: "1", POLICY_LIVE_FLAG: "1"}
AUTO = {CR_FLAG: "1", POLICY_LIVE_FLAG: "1", L2_FLAG: "1"}
DEC = {"code": "budget_decrease", "pct": 5, "currency": "VND"}
LEGACY_QUAL = "current_setting('app.meta_tenant_rls'::text, true) IS DISTINCT FROM 'on'::text"


def _ctx(**kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "caps": ["meta_agent_rec:decide"], "in_client_scope": True, "source": "agent", "data_age_minutes": 10,
        "learning_status": "SUCCESS", "days_since_significant_edit": 30, "batches_this_week": 0,
        "hours_since_edit": 48, "seconds_since_edit": 3600, "cr_count_today": 0, "shift_pct_today": 0,
        "budget_changes_24h": [], "local_time": "14:00",
    }
    base.update(kw)
    return base


class TestNoD5Migration(unittest.TestCase):
    def test_no_gd3_d5_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d5" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D5_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D5_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


class _D5Case(unittest.TestCase):
    url: str
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        import psycopg2.errors

        cls.errors = psycopg2.errors
        with cls.admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.schema_migrations') IS NOT NULL")
            if not cur.fetchone()[0]:
                cls.admin.close()
                raise unittest.SkipTest("apply the project migrations first")
            cur.execute("SELECT version FROM schema_migrations WHERE version = ANY(%s)", (list(REQUIRED_VERSIONS),))
            if len(cur.fetchall()) != len(REQUIRED_VERSIONS):
                cls.admin.close()
                raise unittest.SkipTest("apply D1, D2 and D3 migrations first")
        _run(cls.admin, SEED_SQL)
        cls.schema_before = [s for s in _snapshot(cls.admin) if not s.startswith("rows|")]
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {', '.join(APP_RW_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT, INSERT ON {', '.join(APP_INSERT_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT ON {', '.join(APP_RO_TABLES)} TO {APP_ROLE}")
            # Earlier runs: tenant-wide policy rows would change every later resolution.
            cur.execute("DELETE FROM meta_policies WHERE tenant_id IN (%s, %s) AND scope IN ('platform', 'tenant')",
                        (TENANT_A, TENANT_B))
        cls.run_id = uuid.uuid4().hex[:10]

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute(f"REVOKE ALL ON {', '.join((*APP_RW_TABLES, *APP_INSERT_TABLES, *APP_RO_TABLES))} FROM {APP_ROLE}")
        cls.admin.close()

    def app_connect(self) -> Callable[[], Any]:
        return lambda: _connect(self.url, autocommit=False, user=APP_ROLE)

    def key(self, name: str) -> str:
        return f"d5-{self.run_id}-{name}"

    def add_policy(self, tenant: str, scope: str, scope_id: str | None, version: int, document: dict[str, Any],
                   active: bool = True) -> str:
        policy_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                "INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active) "
                "VALUES (%s, %s, %s, %s, %s, %s::jsonb, %s)",
                (policy_id, tenant, scope, scope_id, version, json.dumps(document), active),
            )
        return policy_id

    def drop_policies(self, ids: list[str]) -> None:
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM meta_policies WHERE id = ANY(%s::uuid[])", (ids,))

    def create_cr(self, repo: PostgresChangeRequestRepository, name: str, acc: str) -> str:
        created = create_change_request(
            repo, tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by="d5-agent", source="agent",
            idempotency_key=self.key(f"cr-{name}"),
            items=[ChangeItem(object_level="adset", object_id=self.key(f"obj-{name}"), old_value=100, new_value=95)],
            action="decrease_budget", ad_account_id=acc, currency="VND", environ={CR_FLAG: "1"},
        )
        return created.change_request.id

    def cr_row(self, cr_id: str) -> tuple[Any, ...]:
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
            cur.execute("SELECT status, policy_evaluation_id::text, risk_level, policy_version FROM campaign_write_requests "
                        "WHERE tenant_id = %s AND id = %s", (TENANT_A, cr_id))
            return cur.fetchone()

    def evaluations_for(self, cr_id: str) -> list[tuple[Any, ...]]:
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
            cur.execute("SELECT id::text, decision, stage, risk_level, checks FROM meta_policy_evaluations "
                        "WHERE tenant_id = %s AND cr_id = %s ORDER BY evaluated_at", (TENANT_A, cr_id))
            return cur.fetchall()


class TestPoliciesPerLevel(_D5Case):
    def test_override_order_active_rows_cap_and_tenant_isolation(self) -> None:
        acc = self.key("act-lvl")
        ids = [
            self.add_policy(TENANT_A, "tenant", None, 1, {"velocity.min_hours_between_edits": {"budget": 48, "status": 0, "targeting": 72}}),
            self.add_policy(TENANT_A, "tenant", None, 2, {"velocity.min_hours_between_edits": {"budget": 1}}, active=False),
            self.add_policy(TENANT_A, "client", CLIENT_A, 1, {"scaling": {"max_step_pct": 15}}),
            self.add_policy(TENANT_A, "account", acc, 3, {"data_freshness.max_age_minutes_by_action": {"protect": 30, "budget": 20, "structure_creative": 1440}}),
            self.add_policy(TENANT_B, "tenant", None, 7, {"velocity.min_hours_between_edits": {"budget": 2, "status": 0, "targeting": 72}}),
        ]
        try:
            store = PostgresPolicyDocumentStore(self.app_connect())
            a = resolve_policy_params(tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id=acc, store=store, environ=BOTH)
            self.assertEqual(a.get("velocity.min_hours_between_edits")["budget"], 48)
            self.assertEqual(a.source("velocity.min_hours_between_edits").version, 1)
            self.assertEqual(a.get("data_freshness.max_age_minutes_by_action")["budget"], 20)
            self.assertEqual(a.source("data_freshness.max_age_minutes_by_action").scope, "account")
            self.assertEqual(a.get("scaling.max_step_pct"), 10)
            self.assertEqual(a.cap_violations[0]["clamped_to"], 10)
            self.assertEqual(a.policy_version, 3)
            b = resolve_policy_params(tenant_id=TENANT_B, client_id=CLIENT_A, ad_account_id=acc, store=store, environ=BOTH)
            self.assertEqual(b.get("velocity.min_hours_between_edits")["budget"], 2)
            self.assertEqual(b.get("data_freshness.max_age_minutes_by_action")["budget"], 30)
            off = resolve_policy_params(tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id=acc, store=store, environ={})
            self.assertFalse(off.from_store)
            with tenant_transaction(self.app_connect(), TENANT_A) as cur:
                tenants = {doc.id for doc in list_active_policies_cur(cur, TENANT_A)}
            self.assertTrue(set(ids[:1] + ids[2:4]) <= tenants)
            self.assertNotIn(ids[1], tenants)
            self.assertNotIn(ids[4], tenants)
        finally:
            self.drop_policies(ids)

    def test_app_tenant_id_alone_does_not_isolate_legacy_tables(self) -> None:
        ids = [self.add_policy(TENANT_B, "account", self.key("act-b"), 1, {"scaling.max_step_pct": 5})]
        conn = _connect(self.url, autocommit=False, user=APP_ROLE)
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                cur.execute("SELECT COUNT(*) FROM meta_policies WHERE tenant_id = %s", (TENANT_B,))
                self.assertGreater(cur.fetchone()[0], 0, "C4 policy: app.tenant_id alone still shows tenant B")
                cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
                cur.execute("SELECT COUNT(*) FROM meta_policies WHERE tenant_id = %s", (TENANT_B,))
                self.assertEqual(cur.fetchone()[0], 0)
                with self.assertRaises(self.errors.InsufficientPrivilege):
                    cur.execute("INSERT INTO meta_policies (id, tenant_id, scope, version, document) "
                                "VALUES (%s, %s, 'tenant', 1, '{}'::jsonb)", (str(uuid.uuid4()), TENANT_B))
            conn.rollback()
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
                for table in ("meta_policies", "meta_policy_evaluations", "campaign_write_requests"):
                    cur.execute(f"SELECT COUNT(*) FROM {table}")
                    self.assertEqual(cur.fetchone()[0], 0, f"{table}: strict mode without tenant reads nothing")
            conn.rollback()
        finally:
            conn.close()
            self.drop_policies(ids)


class TestEvaluationsTable(_D5Case):
    def test_write_read_isolation_check_and_fk(self) -> None:
        result = evaluate_policy(dict(DEC, object_id="x"), _ctx(local_time="03:00"), stage="create", environ=BOTH)
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            eval_a = record_live_evaluation(cur, tenant_id=TENANT_A, result=result, environ=BOTH)
        self.assertIsNotNone(eval_a)
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            self.assertIsNone(record_live_evaluation(cur, tenant_id=TENANT_A, result=result, environ={}))
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
            cur.execute("SELECT decision, stage, risk_level, checks FROM meta_policy_evaluations WHERE id = %s", (eval_a,))
            decision, stage, risk, checks = cur.fetchone()
        self.assertEqual((decision, stage, risk), ("REQUIRE_APPROVAL(R2);ON_HOLD", "create", "R2"))
        self.assertEqual(checks[-1]["rule_id"], "POLICY_AUDIT")
        self.assertIn("blackout.windows_ad_account_tz", checks[-1]["param_sources"])
        with tenant_transaction(self.app_connect(), TENANT_B) as cur:
            cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
            cur.execute("SELECT COUNT(*) FROM meta_policy_evaluations WHERE id = %s", (eval_a,))
            self.assertEqual(cur.fetchone()[0], 0)

        conn = _connect(self.url, autocommit=False, user=APP_ROLE)
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true), set_config('app.tenant_id', %s, true)",
                            (TENANT_A,))
                with self.assertRaises(self.errors.CheckViolation):
                    cur.execute("INSERT INTO meta_policy_evaluations (id, tenant_id, decision, checks, explanation, stage) "
                                "VALUES (%s, %s, 'DENY', '[]'::jsonb, 'x', 'later')", (str(uuid.uuid4()), TENANT_A))
            conn.rollback()
        finally:
            conn.close()

        eval_b = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute("INSERT INTO meta_policy_evaluations (id, tenant_id, decision, checks, explanation, stage) "
                        "VALUES (%s, %s, 'DENY', '[]'::jsonb, 'b', 'create')", (eval_b, TENANT_B))
        repo = PostgresChangeRequestRepository(self.app_connect())
        cr = self.create_cr(repo, "fk", self.key("act-fk"))
        with self.assertRaises(self.errors.ForeignKeyViolation):
            with repo.unit(TENANT_A) as unit:
                unit.attach_policy(cr, eval_b, "R2", None)
        with repo.unit(TENANT_A) as unit:
            unit.attach_policy(cr, str(eval_a), "R2", None)
        self.assertEqual(self.cr_row(cr)[:3], ("DRAFT", eval_a, "R2"))


class _GrantHook:
    """GĐ3 D10: ALLOW_AUTO needs a server grant; stands in for autonomy_promotion.AutonomyHook here."""

    def __init__(self, account: str) -> None:
        self.account = account

    def prepare(self, unit: Any, row: Any, action: Any, context: dict[str, Any], params: Any) -> None:
        context[GRANT_CTX_KEY] = AutonomyGrant(TENANT_A, None, self.account, str(action["code"]), "L2")

    def finish(self, *_args: Any) -> None:
        return None


class TestRunPolicyCheckOnPostgres(_D5Case):
    def run_check(self, repo: Any, cr: str, environ: dict[str, str], acc: str, params: Any = None, **kw: Any):
        return run_policy_check(repo, tenant_id=TENANT_A, cr_id=cr, action=dict(DEC, object_id=self.key("o")),
                                context=_ctx(ad_account_id=acc, **kw), environ=environ, params=params,
                                autonomy=_GrantHook(acc) if environ is AUTO else None)

    def locks(self, cr_id: str) -> int:
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            cur.execute("SELECT COUNT(*) FROM meta_cr_object_locks WHERE tenant_id = %s AND cr_id = %s", (TENANT_A, cr_id))
            return int(cur.fetchone()[0])

    def test_end_to_end_states_locks_evaluation_and_replay(self) -> None:
        repo = PostgresChangeRequestRepository(self.app_connect())
        acc = self.key("act-e2e")

        deny = self.create_cr(repo, "deny", acc)
        self.assertEqual(self.locks(deny), 1)
        out = self.run_check(repo, deny, BOTH, acc, data_age_minutes=99)
        self.assertEqual(out.states, ("POLICY_CHECK", "REJECTED_BY_POLICY"))
        self.assertEqual(self.cr_row(deny)[:2], ("REJECTED_BY_POLICY", out.evaluation_id))
        self.assertEqual(self.locks(deny), 0)
        rows = self.evaluations_for(deny)
        self.assertEqual([(r[1], r[2]) for r in rows], [("DENY(E_STALE_DATA)", "create")])

        pending = self.create_cr(repo, "pending", acc)
        self.assertEqual(self.run_check(repo, pending, BOTH, acc).states, ("POLICY_CHECK", "PENDING_APPROVAL"))
        self.assertEqual(self.cr_row(pending)[2], "R2")
        self.assertEqual(self.locks(pending), 1)

        auto = self.create_cr(repo, "auto", acc)
        self.assertEqual(self.run_check(repo, auto, AUTO, acc, params={"autonomy.max_level": "L2"}).states,
                         ("POLICY_CHECK", "SCHEDULED"))
        held = self.create_cr(repo, "held", acc)
        out_held = self.run_check(repo, held, AUTO, acc, params={"autonomy.max_level": "L2"}, local_time="03:00")
        self.assertEqual(out_held.states, ("POLICY_CHECK", "SCHEDULED", "ON_HOLD"))
        self.assertEqual(self.cr_row(held)[0], "ON_HOLD")
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            cur.execute("SELECT idempotency_key, from_state, to_state FROM meta_workflow_steps "
                        "WHERE tenant_id = %s AND workflow_id = %s", (TENANT_A, f"cr:{held}"))
            steps = {row[0]: (row[1], row[2]) for row in cur.fetchall()}
        key = f"policy:create:{held}"
        self.assertEqual(steps, {
            "cr:start": (None, "DRAFT"),
            key: ("DRAFT", "POLICY_CHECK"),
            f"{key}:scheduled": ("POLICY_CHECK", "SCHEDULED"),
            f"{key}:on_hold": ("SCHEDULED", "ON_HOLD"),
        })

        again = self.run_check(repo, pending, BOTH, acc, data_age_minutes=99)
        self.assertTrue(again.replayed)
        self.assertEqual(again.evaluation_id, self.cr_row(pending)[1])
        self.assertEqual(len(self.evaluations_for(pending)), 1)
        self.assertEqual(self.cr_row(pending)[0], "PENDING_APPROVAL")

    def test_account_policy_row_drives_the_decision(self) -> None:
        repo = PostgresChangeRequestRepository(self.app_connect())
        acc = self.key("act-pol")
        ids = [self.add_policy(TENANT_A, "account", acc, 6,
                               {"data_freshness": {"max_age_minutes_by_action": {"protect": 30, "budget": 5, "structure_creative": 1440}}})]
        try:
            cr = self.create_cr(repo, "pol", acc)
            out = self.run_check(repo, cr, BOTH, acc, data_age_minutes=10)
            self.assertEqual(out.states[-1], "REJECTED_BY_POLICY")
            self.assertEqual(self.cr_row(cr)[3], 6)
            checks = self.evaluations_for(cr)[0][4]
            self.assertEqual(checks[-1]["param_sources"]["data_freshness.max_age_minutes_by_action"]["policy_id"], ids[0])
        finally:
            self.drop_policies(ids)

    def test_either_flag_off_keeps_draft(self) -> None:
        repo = PostgresChangeRequestRepository(self.app_connect())
        acc = self.key("act-off")
        cr = self.create_cr(repo, "off", acc)
        for env in ({CR_FLAG: "1"}, {POLICY_LIVE_FLAG: "1"}):
            with self.subTest(env=env), self.assertRaises(PolicyLiveDisabled):
                self.run_check(repo, cr, env, acc)
        self.assertEqual(self.cr_row(cr)[:2], ("DRAFT", None))
        self.assertEqual(self.evaluations_for(cr), [])


class TestSchemaAndRoles(_D5Case):
    def test_legacy_policies_unchanged_and_no_bypassrls_role(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, p.policyname, p.qual
                   FROM pg_class c JOIN pg_policies p ON p.tablename = c.relname
                   WHERE c.relname IN ('meta_policies', 'meta_policy_evaluations', 'campaign_write_requests')
                     AND c.relkind = 'r' ORDER BY c.relname"""
            )
            rows = cur.fetchall()
            self.assertEqual([(r[0], r[1], r[2], r[3]) for r in rows], [
                ("campaign_write_requests", True, True, "ptt_meta_tenant_campaign_write_requests"),
                ("meta_policies", True, True, "ptt_meta_tenant_meta_policies"),
                ("meta_policy_evaluations", True, True, "ptt_meta_tenant_meta_policy_evaluations"),
            ])
            for row in rows:
                self.assertIn(LEGACY_QUAL, row[4])
            cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            self.assertEqual(cur.fetchone(), (False, False))
            cur.execute("SELECT rolname FROM pg_roles WHERE rolbypassrls AND NOT rolsuper")
            self.assertEqual(cur.fetchall(), [])

    def test_schema_unchanged_by_d5_code(self) -> None:
        after = [s for s in _snapshot(self.admin) if not s.startswith("rows|")]
        self.assertEqual(self.schema_before, after)


if __name__ == "__main__":
    unittest.main()
