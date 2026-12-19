"""GĐ3 D4 on Postgres: meta_circuit_breakers under strict RLS via PostgresCircuitBreakerStore,
verify_k0_function_owner (A1), D3 regressions (re-sweep, halt clearing, K5 parent campaign), and
proof that D4 adds no migration.

Runs only when PTT_META_GD3_D4_TEST_DATABASE_URL points to a throwaway database whose name contains
'test' on a port other than 5432/5433, with the project migrations, D1, D2, D3 and
docs/qa/gd3-d1/seed-old-crs.sql applied. Application queries connect as gd3_d4_rls_app
(LOGIN NOSUPERUSER NOBYPASSRLS). The A1 negative case changes the function owner inside one admin
transaction that is always rolled back.
"""
from __future__ import annotations

import os
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from ptt_meta.audit_stub import ListAuditSink
from ptt_meta.change_requests import (
    FLAG as CR_FLAG,
    ChangeItem,
    PostgresChangeRequestRepository,
    create_change_request,
    transition_change_request,
)
from ptt_meta.circuit_breakers import (
    FLAG as CB_FLAG,
    PostgresCircuitBreakerStore,
    evaluate_breakers,
    finish_half_open,
    hold_crs_for_breaker,
    open_breaker,
    record_write_outcome,
    try_half_open,
)
from ptt_meta.kill_switches import (
    FLAG as KS_FLAG,
    PostgresKillSwitchStore,
    activate_kill_switch,
    deactivate_kill_switch,
    evaluate_kill_switches,
    verify_k0_function_owner,
)
from ptt_meta.workflow_port import tenant_transaction
from tests.test_meta_agent_gd3_d3_db import SEED_SQL, _connect, _run, _snapshot

ROOT = Path(__file__).resolve().parents[1]
REQUIRED_VERSIONS = ("gd3-d1-risk-controls", "gd3-d2-cr-workflow", "gd3-d3-k0-function")
TENANT_A = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
APP_ROLE = "gd3_d4_rls_app"
FN_OWNER_ROLE = "gd3_d4_fn_owner_tmp"
APP_RW_TABLES = (
    "campaign_write_requests",
    "change_request_items",
    "meta_cr_object_locks",
    "meta_workflow_state",
    "meta_workflow_steps",
    "meta_workflow_jobs",
    "meta_workflow_timers",
    "meta_kill_switches",
    "meta_object_pins",
    "meta_circuit_breakers",
)
APP_RO_TABLES = ("tenants", "meta_playbook_runs", "meta_recommendations")
ENV_ON = {KS_FLAG: "1", CR_FLAG: "1", CB_FLAG: "1", "PTT_META_AGENT_DEFAULT_TENANT_ID": TENANT_A}
VALID_POLICY = {
    "caps": ["meta_agent_rec:decide"],
    "in_client_scope": True,
    "data_age_minutes": 10,
    "hours_since_edit": 48,
    "seconds_since_edit": 3600,
    "learning_status": "SUCCESS",
    "local_time": "14:00",
}


class TestNoD4Migration(unittest.TestCase):
    def test_no_gd3_d4_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d4" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D4_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D4_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


class _D4Case(unittest.TestCase):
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
            cur.execute(f"GRANT SELECT ON {', '.join(APP_RO_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT EXECUTE ON FUNCTION public.ptt_meta_k0_active() TO {APP_ROLE}")
            cur.execute("UPDATE meta_kill_switches SET active = FALSE, deactivated_at = NOW() WHERE level = 'K0' AND active")
        cls.run_id = uuid.uuid4().hex[:10]

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute("UPDATE meta_kill_switches SET active = FALSE, deactivated_at = NOW() WHERE level = 'K0' AND active")
            cur.execute(f"REVOKE EXECUTE ON FUNCTION public.ptt_meta_k0_active() FROM {APP_ROLE}")
            cur.execute(f"REVOKE ALL ON {', '.join((*APP_RW_TABLES, *APP_RO_TABLES))} FROM {APP_ROLE}")
        cls.admin.close()

    def app_connect(self) -> Callable[[], Any]:
        return lambda: _connect(self.url, autocommit=False, user=APP_ROLE)

    def key(self, name: str) -> str:
        return f"d4-{self.run_id}-{name}"


class TestBreakerTableUnderRls(_D4Case):
    def test_store_round_trip_open_half_open_closed_keeps_meta(self) -> None:
        now_box = [datetime.now(timezone.utc)]
        store = PostgresCircuitBreakerStore(self.app_connect(), clock=lambda: now_box[0])
        audit = ListAuditSink()
        acc = self.key("act-rt")
        row, changed = open_breaker(store, tenant_id=TENANT_A, code="CB-01", scope_id=acc, reason="auth_error",
                                    environ=ENV_ON, audit_sink=audit)
        self.assertTrue(changed)
        self.assertEqual(row.state, "open")
        opened_at = row.opened_at
        now_box[0] += timedelta(minutes=15)
        half = try_half_open(store, tenant_id=TENANT_A, code="CB-01", scope_id=acc, environ=ENV_ON, audit_sink=audit)
        self.assertEqual(half.state, "half_open")
        self.assertIn("half_open_at", half.meta)
        closed = finish_half_open(store, tenant_id=TENANT_A, code="CB-01", scope_id=acc, read_ok=True, write_ok=True,
                                  environ=ENV_ON, audit_sink=audit)
        self.assertEqual(closed.state, "closed")
        again = store.get_breaker(TENANT_A, scope="ad_account", scope_id=acc, breaker_code="CB-01")
        assert again is not None
        self.assertEqual(again.id, row.id)
        self.assertEqual(again.opened_at, opened_at)
        self.assertNotIn("half_open_at", again.meta)
        self.assertIn("closed_at", again.meta)
        self.assertEqual([h["to"] for h in again.meta["history"]], ["open", "half_open", "closed"])
        self.assertEqual([e.action for e in audit.events],
                         ["circuit_breaker.opened", "circuit_breaker.half_open", "circuit_breaker.closed"])
        self.assertIsNone(store.get_breaker(TENANT_B, scope="ad_account", scope_id=acc, breaker_code="CB-01"))

    def test_tenant_isolation_and_evaluate_on_postgres(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM meta_circuit_breakers WHERE tenant_id = %s", (TENANT_B,))
        store = PostgresCircuitBreakerStore(self.app_connect())
        acc = self.key("act-iso")
        open_breaker(store, tenant_id=TENANT_A, code="CB-08", scope_id=acc, reason="DISABLED", environ=ENV_ON)
        self.assertTrue(any(r.scope_id == acc for r in store.list_breakers(TENANT_A)))
        self.assertFalse(any(r.scope_id == acc for r in store.list_breakers(TENANT_B, include_closed=True)))
        self.assertTrue(evaluate_breakers({"tenant_id": TENANT_A, "ad_account_id": acc}, store=store,
                                          environ=ENV_ON).blocked)
        self.assertFalse(evaluate_breakers({"tenant_id": TENANT_B, "ad_account_id": acc}, store=store,
                                           environ=ENV_ON).blocked)

        opened = [
            record_write_outcome(store, tenant_id=TENANT_B, ad_account_id=self.key(f"act-b{i}"), ok=False,
                                 error_code="E_AUTH", environ=ENV_ON).opened
            for i in range(3)
        ]
        self.assertEqual(opened, [("CB-01",), ("CB-01",), ("CB-01", "CB-02")])
        cb02 = store.get_breaker(TENANT_B, scope="tenant", scope_id=None, breaker_code="CB-02")
        self.assertEqual(cb02.state, "open")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE meta_circuit_breakers SET state = 'closed' WHERE tenant_id = %s AND breaker_code = 'CB-02'",
                        (TENANT_B,))

    def test_raw_rls_checks_and_unique_index(self) -> None:
        conn = _connect(self.url, autocommit=False, user=APP_ROLE)
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT COUNT(*) FROM meta_circuit_breakers")
                self.assertEqual(cur.fetchone()[0], 0, "no app.tenant_id -> no rows")
                with self.assertRaises(self.errors.InsufficientPrivilege):
                    cur.execute(
                        "INSERT INTO meta_circuit_breakers (tenant_id, scope, breaker_code) VALUES (%s, 'tenant', 'CB-05')",
                        (TENANT_A,),
                    )
            conn.rollback()
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                with self.assertRaises(self.errors.InsufficientPrivilege):
                    cur.execute(
                        "INSERT INTO meta_circuit_breakers (tenant_id, scope, breaker_code) VALUES (%s, 'tenant', 'CB-05')",
                        (TENANT_B,),
                    )
            conn.rollback()
            for bad_col, bad_val in (("breaker_code", "CB-12"), ("state", "broken")):
                with conn.cursor() as cur:
                    cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                    code_val = bad_val if bad_col == "breaker_code" else "CB-05"
                    state_val = bad_val if bad_col == "state" else "closed"
                    with self.assertRaises(self.errors.CheckViolation, msg=bad_col):
                        cur.execute(
                            "INSERT INTO meta_circuit_breakers (tenant_id, scope, scope_id, breaker_code, state) "
                            "VALUES (%s, 'ad_account', %s, %s, %s)",
                            (TENANT_A, self.key("chk"), code_val, state_val),
                        )
                conn.rollback()
            for scope, scope_id in (("ad_account", self.key("uniq")), ("tenant", None)):
                with conn.cursor() as cur:
                    cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                    insert = ("INSERT INTO meta_circuit_breakers (tenant_id, scope, scope_id, breaker_code) "
                              "VALUES (%s, %s, %s, 'CB-06')")
                    cur.execute(insert, (TENANT_A, scope, scope_id))
                    with self.assertRaises(self.errors.UniqueViolation):
                        cur.execute(insert, (TENANT_A, scope, scope_id))
                conn.rollback()
        finally:
            conn.close()

    def test_strict_rls_unchanged_and_no_bypassrls_role(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                          (SELECT string_agg(policyname, ',' ORDER BY policyname) FROM pg_policies p
                           WHERE p.tablename = c.relname)
                   FROM pg_class c WHERE c.relname IN ('meta_circuit_breakers', 'meta_kill_switches')
                     AND c.relkind = 'r' ORDER BY c.relname"""
            )
            self.assertEqual(
                cur.fetchall(),
                [
                    ("meta_circuit_breakers", True, True, "ptt_meta_tenant_meta_circuit_breakers"),
                    ("meta_kill_switches", True, True, "ptt_meta_tenant_meta_kill_switches"),
                ],
            )
            cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            self.assertEqual(cur.fetchone(), (False, False))
            cur.execute("SELECT rolname FROM pg_roles WHERE rolbypassrls AND NOT rolsuper")
            self.assertEqual(cur.fetchall(), [])

    def test_schema_unchanged_by_d4_code(self) -> None:
        after = [s for s in _snapshot(self.admin) if not s.startswith("rows|")]
        self.assertEqual(self.schema_before, after)
        self.assertIn("function|ptt_meta_k0_active", after)


class TestK0FunctionOwner(_D4Case):
    def test_superuser_owner_passes(self) -> None:
        check = verify_k0_function_owner(self.admin)
        self.assertTrue(check.ok, check)
        self.assertTrue(check.rolsuper or check.rolbypassrls)

    def test_non_superuser_owner_fails_and_function_goes_blind(self) -> None:
        k0_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute("BEGIN")
            try:
                cur.execute(f"CREATE ROLE {FN_OWNER_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS")
                cur.execute(f"GRANT SELECT ON meta_kill_switches TO {FN_OWNER_ROLE}")
                cur.execute(f"ALTER FUNCTION public.ptt_meta_k0_active() OWNER TO {FN_OWNER_ROLE}")
                cur.execute(
                    """INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
                       VALUES (%s, %s, 'K0', NULL, TRUE, 'd4-owner-test', 'platform-root', NOW())""",
                    (k0_id, TENANT_A),
                )
                cur.execute(f"SET LOCAL ROLE {APP_ROLE}")
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT public.ptt_meta_k0_active()")
                self.assertFalse(cur.fetchone()[0], "a FORCE-RLS-bound owner cannot see the platform K0 row")
                cur.execute("RESET ROLE")
                check = verify_k0_function_owner(self.admin)
                self.assertFalse(check.ok)
                self.assertEqual((check.owner, check.rolsuper, check.rolbypassrls), (FN_OWNER_ROLE, False, False))
                self.assertEqual(check.reason, "owner_bound_by_force_rls")
            finally:
                cur.execute("ROLLBACK")
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (FN_OWNER_ROLE,))
            self.assertIsNone(cur.fetchone())
            cur.execute("SELECT COUNT(*) FROM meta_kill_switches WHERE id = %s", (k0_id,))
            self.assertEqual(cur.fetchone()[0], 0)
        self.assertTrue(verify_k0_function_owner(self.admin).ok)


class TestD3RegressionsOnPostgres(_D4Case):
    CHAIN = (
        ("DRAFT", "POLICY_CHECK"),
        ("POLICY_CHECK", "PENDING_APPROVAL"),
        ("PENDING_APPROVAL", "APPROVED"),
        ("APPROVED", "SCHEDULED"),
        ("SCHEDULED", "QUEUED"),
        ("QUEUED", "EXECUTING"),
    )
    STEPS = {"APPROVED": 3, "SCHEDULED": 4, "QUEUED": 5, "EXECUTING": 6}

    def _cr(self, repo: PostgresChangeRequestRepository, state: str, suffix: str, *, acc: str,
            source: str = "agent", campaign_id: str | None = None, action: str = "increase_budget") -> str:
        created = create_change_request(
            repo,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            submitted_by="d4-agent",
            source=source,
            idempotency_key=self.key(f"cr-{suffix}"),
            items=[ChangeItem(object_level="adset", object_id=self.key(f"obj-{suffix}"), old_value=100, new_value=110)],
            action=action,
            campaign_id=campaign_id,
            ad_account_id=acc,
            currency="VND",
            diff={"pct": 10, "currency": "VND"},
            environ=ENV_ON,
        )
        cr_id = created.change_request.id
        for idx, (src, dst) in enumerate(self.CHAIN[: self.STEPS[state]]):
            transition_change_request(repo, tenant_id=TENANT_A, cr_id=cr_id, from_state=src, to_state=dst,
                                      idempotency_key=self.key(f"step-{suffix}-{idx}"), actor_id="approver-pg",
                                      environ=ENV_ON)
        return cr_id

    def _row(self, cr_id: str) -> tuple[str, Any]:
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            cur.execute("SELECT status, meta_response FROM campaign_write_requests WHERE tenant_id = %s AND id = %s",
                        (TENANT_A, cr_id))
            status, meta = cur.fetchone()
        return str(status), meta or {}

    def test_resweep_halt_clear_parent_campaign_and_breaker_hold(self) -> None:
        ks = PostgresKillSwitchStore(self.app_connect())
        repo = PostgresChangeRequestRepository(self.app_connect())
        acc = self.key("act-reg")

        activate_kill_switch(ks, tenant_id=TENANT_A, level="K3", scope_id=acc, actor="ops", reason="row only",
                             environ=ENV_ON)
        cr_sch = self._cr(repo, "SCHEDULED", "sch", acc=acc)
        cr_exec = self._cr(repo, "EXECUTING", "exec", acc=acc)
        again = activate_kill_switch(ks, tenant_id=TENANT_A, level="K3", scope_id=acc, actor="ops",
                                     reason="re-sweep", cr_repo=repo, environ=ENV_ON)
        self.assertTrue(again.already_active)
        self.assertEqual(again.held_cr_ids, (cr_sch,))
        self.assertEqual(again.flagged_executing_cr_ids, (cr_exec,))
        self.assertEqual(self._row(cr_sch)[0], "ON_HOLD")
        self.assertIn("kill_switch_halt", self._row(cr_exec)[1])

        out = deactivate_kill_switch(ks, tenant_id=TENANT_A, level="K3", scope_id=acc, actor="approver",
                                     reason="ok", cr_repo=repo, resume=True, policy_context=dict(VALID_POLICY),
                                     environ=ENV_ON)
        assert out.resume is not None
        self.assertIn(cr_exec, out.resume.cleared_halt_cr_ids)
        status, meta = self._row(cr_exec)
        self.assertEqual(status, "EXECUTING")
        self.assertNotIn("kill_switch_halt", meta)
        with tenant_transaction(self.app_connect(), TENANT_B) as cur:
            # campaign_write_requests predates GĐ3 and only isolates tenants in strict mode.
            cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
            cur.execute("SELECT COUNT(*) FROM campaign_write_requests WHERE id = %s", (cr_exec,))
            self.assertEqual(cur.fetchone()[0], 0)

        parent = self.key("cmp-parent")
        acc2 = self.key("act-k5")
        cr_child = self._cr(repo, "SCHEDULED", "child", acc=acc2, campaign_id=parent)
        cr_human = self._cr(repo, "SCHEDULED", "human", acc=acc2, campaign_id=parent, source="human")
        k5 = activate_kill_switch(ks, tenant_id=TENANT_A, level="K5", scope_id=parent, client_id=CLIENT_A,
                                  actor="buyer", reason="hands off", cr_repo=repo, environ=ENV_ON)
        self.assertEqual(k5.held_cr_ids, (cr_child,))
        self.assertEqual(self._row(cr_human)[0], "SCHEDULED")
        self.assertTrue(evaluate_kill_switches(
            {"tenant_id": TENANT_A, "client_id": CLIENT_A, "object_id": self.key("new"), "campaign_id": parent,
             "source": "agent"}, store=ks, environ=ENV_ON).blocked)
        deactivate_kill_switch(ks, tenant_id=TENANT_A, level="K5", scope_id=parent, client_id=CLIENT_A,
                               actor="buyer", reason="done", environ=ENV_ON)

        cb_store = PostgresCircuitBreakerStore(self.app_connect())
        acc3 = self.key("act-cb")
        cr_cb = self._cr(repo, "APPROVED", "cb", acc=acc3)
        row, _ = open_breaker(cb_store, tenant_id=TENANT_A, code="CB-01", scope_id=acc3, reason="auth",
                              environ=ENV_ON)
        self.assertEqual(hold_crs_for_breaker(ks, repo, row=row, environ=ENV_ON), (cr_cb,))
        self.assertEqual(self._row(cr_cb)[0], "ON_HOLD")
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            cur.execute(
                "SELECT reason FROM meta_workflow_steps WHERE tenant_id = %s AND workflow_id = %s AND to_state = 'ON_HOLD'",
                (TENANT_A, f"cr:{cr_cb}"),
            )
            self.assertEqual([r[0] for r in cur.fetchall()], ["breaker:CB-01"])


if __name__ == "__main__":
    unittest.main()
