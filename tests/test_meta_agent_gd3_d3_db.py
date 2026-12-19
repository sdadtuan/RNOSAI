"""GĐ3 D3 on Postgres: migration gd3-d3-k0-function (ptt_meta_k0_active SECURITY DEFINER + K0 trigger
guard), PostgresKillSwitchStore K0–K5 under strict RLS, CR hold/resume/expire lifecycle, and Part A
Postgres workflow/CR checks.

The static file checks always run. The Postgres suite runs only when PTT_META_GD3_D3_TEST_DATABASE_URL
points to a throwaway database whose name contains 'test' on a port other than 5432/5433, with the
project migrations, D1 (3 files), docs/qa/gd3-d1/seed-old-crs.sql, and D2 applied.
All application queries connect as gd3_d3_rls_app (LOGIN NOSUPERUSER NOBYPASSRLS).
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import re
import time
from typing import Any, Callable
import unittest
from urllib.parse import urlparse
import uuid

from ptt_meta.change_requests import (
    FLAG as CR_FLAG,
    ChangeItem,
    ObjectLockedError,
    PostgresChangeRequestRepository,
    create_change_request,
    transition_change_request,
)
from ptt_meta.kill_switches import (
    E_KILL_SWITCH,
    FLAG as KS_FLAG,
    PostgresKillSwitchStore,
    activate_kill_switch,
    deactivate_kill_switch,
    evaluate_kill_switches,
    format_k4_scope,
    should_stop_before_next_step,
)
from ptt_meta.workflow_port import (
    PostgresWorkflowAdapter,
    WorkflowConflict,
    WorkflowError,
    WorkflowIdempotencyConflict,
    tenant_transaction,
)

ROOT = Path(__file__).resolve().parents[1]
SPECS = ROOT / "docs" / "specs"
UP = SPECS / "2026-12-19-meta-agent-gd3-d3-k0-function.sql"
DOWN = SPECS / "2026-12-19-meta-agent-gd3-d3-k0-function.down.sql"
SNAPSHOT_SQL = ROOT / "docs" / "qa" / "gd3-d1" / "snapshot.sql"
SEED_SQL = ROOT / "docs" / "qa" / "gd3-d1" / "seed-old-crs.sql"

VERSION = "gd3-d3-k0-function"
PREREQ_VERSIONS = ("gd3-d1-risk-controls", "gd3-d2-cr-workflow")
TENANT_A = "d1000000-0000-4000-8000-00000000000a"  # platform tenant in seed
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
CLIENT_B = "d1000000-0000-4000-8000-0000000000cb"
APP_ROLE = "gd3_d3_rls_app"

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
)
APP_RO_TABLES = (
    "tenants",
    "meta_playbook_runs",
    "meta_recommendations",
)

ENV_ON = {
    KS_FLAG: "1",
    CR_FLAG: "1",
    "PTT_META_AGENT_DEFAULT_TENANT_ID": TENANT_A,
}
SEED_ROWS_SQL = "SELECT row_to_json(c)::text FROM campaign_write_requests c WHERE submitted_by = 'seed' ORDER BY id"


def _strip(sql: str) -> str:
    return re.sub(r"--.*", "", sql)


class TestD3MigrationFiles(unittest.TestCase):
    def test_version_and_prerequisites(self) -> None:
        up, down = UP.read_text(encoding="utf-8"), DOWN.read_text(encoding="utf-8")
        self.assertLessEqual(len(VERSION), 32, "legacy schema_migrations.version is VARCHAR(32)")
        self.assertIn(f"VALUES ('{VERSION}'", up)
        self.assertIn("ON CONFLICT (version) DO NOTHING", up)
        self.assertEqual(
            re.findall(r"DELETE FROM schema_migrations WHERE version = '([^']+)'", down),
            [VERSION],
        )
        for req in PREREQ_VERSIONS:
            self.assertIn(req, up)

    def test_security_definer_hardening_and_zero_bypassrls(self) -> None:
        up = _strip(UP.read_text(encoding="utf-8"))
        self.assertNotIn("BYPASSRLS", up.upper())
        self.assertNotIn("DISABLE ROW LEVEL SECURITY", up.upper())
        self.assertNotIn("NO FORCE ROW LEVEL SECURITY", up.upper())
        self.assertIn("RETURNS boolean", up)
        self.assertIn("SECURITY DEFINER", up)
        self.assertIn("STABLE", up)
        self.assertGreaterEqual(up.count("SET search_path = pg_catalog, public"), 2)
        self.assertIn("REVOKE ALL ON FUNCTION public.ptt_meta_k0_active() FROM PUBLIC", up)
        self.assertIn("SELECT EXISTS", up)
        self.assertIn("ptt_meta_kill_switches_guard_k0", up)
        self.assertEqual(re.findall(r"INSERT INTO (\w+)", up), ["schema_migrations"])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D3_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D3_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


def _connect(url: str, *, autocommit: bool = True, **kw: Any) -> Any:
    import psycopg2
    from psycopg2.extensions import make_dsn

    conn = psycopg2.connect(make_dsn(url, **kw) if kw else url, connect_timeout=3)
    conn.autocommit = autocommit
    return conn


def _run(conn: Any, path: Path) -> None:
    with conn.cursor() as cur:
        cur.execute("BEGIN")
        try:
            cur.execute(path.read_text(encoding="utf-8"))
        except Exception:
            cur.execute("ROLLBACK")
            raise
        cur.execute("COMMIT")


def _snapshot(conn: Any) -> list[str]:
    lines: list[str] = []
    with conn.cursor() as cur:
        for statement in (s.strip() for s in _strip(SNAPSHOT_SQL.read_text(encoding="utf-8")).split(";")):
            if statement:
                cur.execute(statement)
                lines.extend(row[0] for row in cur.fetchall())
    return lines


def _valid_policy_ctx(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "caps": ["meta_agent_rec:decide"],
        "in_client_scope": True,
        "data_age_minutes": 10,
        "hours_since_edit": 48,
        "seconds_since_edit": 3600,
        "learning_status": "SUCCESS",
        "local_time": "14:00",
    }
    base.update(overrides)
    return base


class _D3Case(unittest.TestCase):
    url: str
    admin: Any
    snapshots: dict[str, list[str]]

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
            cur.execute(
                "SELECT version FROM schema_migrations WHERE version = ANY(%s)",
                (list(PREREQ_VERSIONS),),
            )
            if len(cur.fetchall()) != len(PREREQ_VERSIONS):
                cls.admin.close()
                raise unittest.SkipTest("apply D1 and D2 migrations first")
        _run(cls.admin, SEED_SQL)
        cls.seed_rows = {"before": cls._seed_rows()}
        _run(cls.admin, DOWN)
        cls.snapshots = {"down0": _snapshot(cls.admin)}
        _run(cls.admin, UP)
        cls.snapshots["up1"] = _snapshot(cls.admin)
        _run(cls.admin, UP)
        cls.snapshots["up2"] = _snapshot(cls.admin)
        _run(cls.admin, DOWN)
        cls.snapshots["down1"] = _snapshot(cls.admin)
        _run(cls.admin, UP)
        cls.seed_rows["after"] = cls._seed_rows()
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {', '.join(APP_RW_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT ON {', '.join(APP_RO_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT EXECUTE ON FUNCTION public.ptt_meta_k0_active() TO {APP_ROLE}")
        cls.run_id = uuid.uuid4().hex[:10]

    @classmethod
    def _seed_rows(cls) -> list[str]:
        with cls.admin.cursor() as cur:
            cur.execute(SEED_ROWS_SQL)
            return [row[0] for row in cur.fetchall()]

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute("DELETE FROM meta_kill_switches WHERE level = 'K0' AND active")
            cur.execute(f"REVOKE EXECUTE ON FUNCTION public.ptt_meta_k0_active() FROM {APP_ROLE}")
            cur.execute(f"REVOKE ALL ON {', '.join((*APP_RW_TABLES, *APP_RO_TABLES))} FROM {APP_ROLE}")
        cls.admin.close()

    def app_connect(self) -> Callable[[], Any]:
        return lambda: _connect(self.url, autocommit=False, user=APP_ROLE)

    def k0_admin_connect(self) -> Callable[[], Any]:
        return lambda: _connect(self.url, autocommit=False)

    def key(self, name: str) -> str:
        return f"d3-{self.run_id}-{name}"


class TestD3MigrationAndK0Rls(_D3Case):
    def test_up_down_up_snapshots_and_seed_rows(self) -> None:
        s = self.snapshots
        self.assertEqual(s["down0"], s["down1"], "down must restore post-D2 schema byte-for-byte")
        self.assertEqual(s["up1"], s["up2"], "a second up must be a no-op")
        added = sorted(s_line for s_line in (set(s["up1"]) - set(s["down0"])) if not s_line.startswith("rows|"))
        self.assertEqual(
            added,
            [
                "function|ptt_meta_k0_active",
                "function|ptt_meta_kill_switches_guard_k0",
                f"migration|{VERSION}",
                "trigger|meta_kill_switches|ptt_meta_kill_switches_guard_k0",
            ],
        )
        removed = [s_line for s_line in (set(s["down0"]) - set(s["up1"])) if not s_line.startswith("rows|")]
        self.assertEqual(removed, [])
        self.assertEqual(len(self.seed_rows["before"]), 6)
        self.assertEqual(self.seed_rows["before"], self.seed_rows["after"])

    def test_catalog_security_definer_and_strict_rls_preserved(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """SELECT p.prosecdef, p.provolatile, p.prorettype::regtype::text, p.proconfig,
                          r.rolsuper,
                          has_function_privilege('public', p.oid, 'EXECUTE'),
                          has_function_privilege(%s, p.oid, 'EXECUTE')
                   FROM pg_proc p
                   JOIN pg_roles r ON r.oid = p.proowner
                   WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'ptt_meta_k0_active'""",
                (APP_ROLE,),
            )
            row = cur.fetchone()
            self.assertIsNotNone(row)
            prosecdef, provolatile, rettype, proconfig, owner_super, public_exec, app_exec = row
            self.assertTrue(prosecdef)
            self.assertEqual(provolatile, "s")
            self.assertEqual(rettype, "boolean")
            self.assertIn("search_path=pg_catalog, public", proconfig or [])
            self.assertTrue(owner_super, "ptt_meta_k0_active owner must bypass FORCE RLS cleanly")
            self.assertFalse(public_exec, "PUBLIC must not hold EXECUTE on ptt_meta_k0_active")
            self.assertTrue(app_exec)

            cur.execute(
                """SELECT c.relrowsecurity, c.relforcerowsecurity,
                          (SELECT string_agg(policyname, ',') FROM pg_policies p WHERE p.tablename = c.relname)
                   FROM pg_class c WHERE c.relname = 'meta_kill_switches' AND c.relkind = 'r'"""
            )
            self.assertEqual(cur.fetchall(), [(True, True, "ptt_meta_tenant_meta_kill_switches")])

            cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            self.assertEqual(cur.fetchone(), (False, False))

    def test_k0_visible_across_tenants_without_leaking_rows_and_guarded_against_tenant_writes(self) -> None:
        # Ensure no leftover K0 is active
        with self.admin.cursor() as cur:
            cur.execute("UPDATE meta_kill_switches SET active = FALSE, deactivated_at = NOW() WHERE level = 'K0' AND active")

        app_conn = _connect(self.url, autocommit=False, user=APP_ROLE)
        try:
            with app_conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT public.ptt_meta_k0_active()")
                self.assertFalse(cur.fetchone()[0])
            app_conn.rollback()

            # Platform admin inserts active K0 on TENANT_A
            k0_id = str(uuid.uuid4())
            with self.admin.cursor() as cur:
                cur.execute(
                    """INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
                       VALUES (%s, %s, 'K0', NULL, TRUE, 'd3-db-test', 'platform-root', NOW())""",
                    (k0_id, TENANT_A),
                )

            try:
                # From TENANT_B (NOSUPERUSER NOBYPASSRLS): ptt_meta_k0_active() is True, SELECT rows is 0!
                with app_conn.cursor() as cur:
                    cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                    cur.execute("SELECT public.ptt_meta_k0_active()")
                    self.assertTrue(cur.fetchone()[0])
                    cur.execute("SELECT COUNT(*) FROM meta_kill_switches WHERE level = 'K0'")
                    self.assertEqual(cur.fetchone()[0], 0, "Tenant B must never read Tenant A's K0 row")
                app_conn.rollback()

                # Even with app.tenant_id unset, ptt_meta_k0_active() works while table SELECT sees 0 rows
                with app_conn.cursor() as cur:
                    cur.execute("SELECT set_config('app.tenant_id', '', true)")
                    cur.execute("SELECT public.ptt_meta_k0_active()")
                    self.assertTrue(cur.fetchone()[0])
                    cur.execute("SELECT COUNT(*) FROM meta_kill_switches")
                    self.assertEqual(cur.fetchone()[0], 0)
                app_conn.rollback()
            finally:
                with self.admin.cursor() as cur:
                    cur.execute(
                        "UPDATE meta_kill_switches SET active = FALSE, deactivated_at = NOW() WHERE id = %s",
                        (k0_id,),
                    )

            with app_conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT public.ptt_meta_k0_active()")
                self.assertFalse(cur.fetchone()[0])
            app_conn.rollback()

            # Non-platform app role CANNOT insert or update level='K0', even if app.tenant_id = TENANT_A!
            for target_tenant in (TENANT_B, TENANT_A):
                with app_conn.cursor() as cur:
                    cur.execute("SELECT set_config('app.tenant_id', %s, true)", (target_tenant,))
                    with self.assertRaisesRegex(self.errors.RaiseException, "meta_kill_switches_k0_platform_only"):
                        cur.execute(
                            """INSERT INTO meta_kill_switches (tenant_id, level, active, reason, actor)
                               VALUES (%s, 'K0', TRUE, 'hijack', 'rogue-app')""",
                            (target_tenant,),
                        )
                app_conn.rollback()

            # App role CAN manage K1 on TENANT_B, but CANNOT mutate it into K0
            with app_conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute(
                    """INSERT INTO meta_kill_switches (tenant_id, level, active, reason, actor)
                       VALUES (%s, 'K1', FALSE, 'inactive-k1', 'tenant-b-admin') RETURNING id""",
                    (TENANT_B,),
                )
                k1_id = cur.fetchone()[0]
                cur.execute("SAVEPOINT sp_k1")
                with self.assertRaisesRegex(self.errors.RaiseException, "meta_kill_switches_k0_platform_only"):
                    cur.execute("UPDATE meta_kill_switches SET level = 'K0' WHERE id = %s", (k1_id,))
                cur.execute("ROLLBACK TO SAVEPOINT sp_k1")
            app_conn.rollback()
        finally:
            app_conn.close()


class TestD3LifecycleAndPartARegressions(_D3Case):
    def _advance_cr(
        self,
        repo: PostgresChangeRequestRepository,
        *,
        tenant_id: str,
        client_id: str,
        target_state: str,
        suffix: str,
        action: str = "increase_budget",
        source: str = "agent",
        object_level: str = "adset",
        ad_account_id: str = "act_d3_1",
        campaign_id: str | None = None,
        diff: dict[str, Any] | None = None,
    ) -> tuple[str, str]:
        obj_id = self.key(f"obj-{suffix}")
        created = create_change_request(
            repo,
            tenant_id=tenant_id,
            client_id=client_id,
            submitted_by="d3-agent",
            source=source,
            idempotency_key=self.key(f"cr-{suffix}"),
            items=[ChangeItem(object_level=object_level, object_id=obj_id, old_value=100, new_value=110)],
            action=action,
            campaign_id=campaign_id,
            ad_account_id=ad_account_id,
            currency="VND",
            diff=diff if diff is not None else {"pct": 10, "currency": "VND"},
            environ=ENV_ON,
        )
        cr_id = created.change_request.id
        chains = {
            "DRAFT": (),
            "APPROVED": (
                ("DRAFT", "POLICY_CHECK"),
                ("POLICY_CHECK", "PENDING_APPROVAL"),
                ("PENDING_APPROVAL", "APPROVED"),
            ),
            "SCHEDULED": (
                ("DRAFT", "POLICY_CHECK"),
                ("POLICY_CHECK", "PENDING_APPROVAL"),
                ("PENDING_APPROVAL", "APPROVED"),
                ("APPROVED", "SCHEDULED"),
            ),
            "QUEUED": (
                ("DRAFT", "POLICY_CHECK"),
                ("POLICY_CHECK", "PENDING_APPROVAL"),
                ("PENDING_APPROVAL", "APPROVED"),
                ("APPROVED", "SCHEDULED"),
                ("SCHEDULED", "QUEUED"),
            ),
            "EXECUTING": (
                ("DRAFT", "POLICY_CHECK"),
                ("POLICY_CHECK", "PENDING_APPROVAL"),
                ("PENDING_APPROVAL", "APPROVED"),
                ("APPROVED", "SCHEDULED"),
                ("SCHEDULED", "QUEUED"),
                ("QUEUED", "EXECUTING"),
            ),
        }
        for idx, (src, dst) in enumerate(chains[target_state]):
            transition_change_request(
                repo,
                tenant_id=tenant_id,
                cr_id=cr_id,
                from_state=src,
                to_state=dst,
                idempotency_key=self.key(f"step-{suffix}-{idx}"),
                actor_id="approver-pg",
                environ=ENV_ON,
            )
        return cr_id, obj_id

    def _status_of(self, tenant_id: str, cr_id: str) -> str:
        with tenant_transaction(self.app_connect(), tenant_id) as cur:
            cur.execute("SELECT status FROM campaign_write_requests WHERE tenant_id = %s AND id = %s", (tenant_id, cr_id))
            return str(cur.fetchone()[0])

    def test_postgres_k0_k3_k4_k5_hold_executing_latch_resume_and_24h_expire(self) -> None:
        now_box = [datetime.now(timezone.utc)]
        ks_store = PostgresKillSwitchStore(
            self.app_connect(),
            k0_connect=self.k0_admin_connect(),
            clock=lambda: now_box[0],
        )
        cr_repo = PostgresChangeRequestRepository(self.app_connect())

        # 1) K5 via meta_object_pins blocks agent/playbook, allows human, and expires cleanly
        pinned_obj = self.key("pinned-adset")
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            cur.execute(
                """INSERT INTO meta_object_pins (id, tenant_id, client_id, object_id, actor_id, until_at)
                   VALUES (%s, %s, %s, %s, 'buyer-pg', %s)""",
                (str(uuid.uuid4()), TENANT_A, CLIENT_A, pinned_obj, now_box[0] + timedelta(hours=1)),
            )
        self.assertEqual(
            evaluate_kill_switches(
                {"tenant_id": TENANT_A, "client_id": CLIENT_A, "object_id": pinned_obj, "source": "agent"},
                store=ks_store,
                environ=ENV_ON,
            ).level,
            "K5",
        )
        self.assertFalse(
            evaluate_kill_switches(
                {"tenant_id": TENANT_A, "client_id": CLIENT_A, "object_id": pinned_obj, "source": "human"},
                store=ks_store,
                environ=ENV_ON,
            ).blocked
        )

        # 2) K4 + K3 + K0 across TENANT_A and TENANT_B on real Postgres
        acc = self.key("act")
        cr_app_a, _ = self._advance_cr(
            cr_repo,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            target_state="APPROVED",
            suffix="k3-app",
            action="pause_review",
            ad_account_id=acc,
            diff={"playbook_code": "PB-13"},
        )
        cr_exec_a, _ = self._advance_cr(
            cr_repo,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            target_state="EXECUTING",
            suffix="k3-exec",
            ad_account_id=acc,
        )
        cr_que_b, locked_obj_b = self._advance_cr(
            cr_repo,
            tenant_id=TENANT_B,
            client_id=CLIENT_B,
            target_state="QUEUED",
            suffix="k0-tb",
            ad_account_id=self.key("act-b"),
        )

        # Activate K4 scoped to CLIENT_A:PB-13 -> holds cr_app_a, latches nothing else
        k4_scope = format_k4_scope("PB-13", CLIENT_A)
        act_k4 = activate_kill_switch(
            ks_store,
            tenant_id=TENANT_A,
            level="K4",
            scope_id=k4_scope,
            actor="ops-a",
            reason="pause PB-13",
            cr_repo=cr_repo,
            environ=ENV_ON,
        )
        self.assertEqual(act_k4.held_cr_ids, (cr_app_a,))
        self.assertEqual(self._status_of(TENANT_A, cr_app_a), "ON_HOLD")

        # Activate K3 on acc -> latches EXECUTING cr_exec_a without changing its EXECUTING status
        act_k3 = activate_kill_switch(
            ks_store,
            tenant_id=TENANT_A,
            level="K3",
            scope_id=acc,
            actor="ops-a",
            reason="freeze account",
            cr_repo=cr_repo,
            environ=ENV_ON,
        )
        self.assertEqual(act_k3.flagged_executing_cr_ids, (cr_exec_a,))
        self.assertEqual(self._status_of(TENANT_A, cr_exec_a), "EXECUTING")
        stop = should_stop_before_next_step(
            {"tenant_id": TENANT_A, "ad_account_id": acc},
            store=ks_store,
            cr_repo=cr_repo,
            cr_id=cr_exec_a,
            environ=ENV_ON,
        )
        self.assertTrue(stop.stop)
        self.assertEqual(stop.suggested_state, "PARTIAL")
        self.assertEqual(stop.reason_code, E_KILL_SWITCH)

        # Deactivate K3, still have K4 -> resume on K3 leaves cr_app_a ON_HOLD because K4 is still active!
        deact_k3 = deactivate_kill_switch(
            ks_store,
            tenant_id=TENANT_A,
            level="K3",
            scope_id=acc,
            actor="approver-a",
            reason="account ok",
            cr_repo=cr_repo,
            resume=True,
            policy_context=_valid_policy_ctx(),
            environ=ENV_ON,
        )
        assert deact_k3.resume is not None
        self.assertEqual(self._status_of(TENANT_A, cr_app_a), "ON_HOLD")
        self.assertTrue(any(s.cr_id == cr_app_a and s.reason == "kill_switch:K4" for s in deact_k3.resume.still_held))

        # Deactivate K4 -> cr_app_a passes pre_execute policy and moves ON_HOLD -> SCHEDULED
        deact_k4 = deactivate_kill_switch(
            ks_store,
            tenant_id=TENANT_A,
            level="K4",
            scope_id=k4_scope,
            actor="approver-a",
            reason="PB-13 verified",
            cr_repo=cr_repo,
            resume=True,
            policy_context=_valid_policy_ctx(),
            environ=ENV_ON,
        )
        assert deact_k4.resume is not None
        self.assertIn(cr_app_a, deact_k4.resume.scheduled_cr_ids)
        self.assertEqual(self._status_of(TENANT_A, cr_app_a), "SCHEDULED")

        # Activate K0 on platform TENANT_A -> iterates active tenants (TENANT_A & TENANT_B) and holds both!
        act_k0 = activate_kill_switch(
            ks_store,
            tenant_id=TENANT_A,
            level="K0",
            actor="platform-admin",
            reason="drill k0",
            cr_repo=cr_repo,
            environ=ENV_ON,
        )
        self.assertIn(cr_app_a, act_k0.held_cr_ids)
        self.assertIn(cr_que_b, act_k0.held_cr_ids)
        self.assertEqual(self._status_of(TENANT_B, cr_que_b), "ON_HOLD")

        # Advance virtual clock +25h and lift K0 -> ON_HOLD CRs expire (>= 24h) and release object locks!
        future_now = datetime.now(timezone.utc) + timedelta(hours=25)
        deact_k0 = deactivate_kill_switch(
            ks_store,
            tenant_id=TENANT_A,
            level="K0",
            actor="platform-approver",
            reason="drill finished",
            cr_repo=cr_repo,
            resume=True,
            now=future_now,
            policy_context=_valid_policy_ctx(),
            environ=ENV_ON,
        )
        assert deact_k0.resume is not None
        self.assertIn(cr_que_b, deact_k0.resume.expired_cr_ids)
        self.assertEqual(self._status_of(TENANT_B, cr_que_b), "EXPIRED")

        # Verify lock on locked_obj_b was deleted in Postgres so a new CR on locked_obj_b succeeds
        recreated = create_change_request(
            cr_repo,
            tenant_id=TENANT_B,
            client_id=CLIENT_B,
            submitted_by="d3-agent",
            source="agent",
            idempotency_key=self.key("recreate-after-expire"),
            items=[ChangeItem(object_level="adset", object_id=locked_obj_b, old_value=100, new_value=120)],
            action="increase_budget",
            ad_account_id=self.key("act-b"),
            currency="VND",
            environ=ENV_ON,
        )
        self.assertTrue(recreated.created)

    def test_part_a_postgres_parent_campaign_legacy_lock_and_workflow_lease_and_conflict(self) -> None:
        cr_repo = PostgresChangeRequestRepository(self.app_connect())
        # Seed has 'cmp-1' in status='pending_approval'/'approved' and 'cmp-2' in 'rejected' on TENANT_A
        with self.assertRaises(ObjectLockedError) as lock_err:
            create_change_request(
                cr_repo,
                tenant_id=TENANT_A,
                client_id=CLIENT_A,
                submitted_by="d3-agent",
                source="playbook",
                idempotency_key=self.key("pb13-under-legacy-camp"),
                items=[ChangeItem(object_level="adset", object_id=self.key("adset-child"), old_value="ACTIVE", new_value="PAUSED")],
                action="pause_review",
                campaign_id="cmp-1",
                environ=ENV_ON,
            )
        self.assertEqual(lock_err.exception.object_level, "campaign")
        self.assertEqual(lock_err.exception.object_id, "cmp-1")

        # 'cmp-2' is closed ('rejected'), so PB-13 adset CR under 'cmp-2' succeeds!
        ok_pb13 = create_change_request(
            cr_repo,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            submitted_by="d3-agent",
            source="playbook",
            idempotency_key=self.key("pb13-under-closed-camp"),
            items=[ChangeItem(object_level="adset", object_id=self.key("adset-child-ok"), old_value="ACTIVE", new_value="PAUSED")],
            action="pause_review",
            campaign_id="cmp-2",
            environ=ENV_ON,
        )
        self.assertTrue(ok_pb13.created)

        # PostgresWorkflowAdapter: blank workflow_id refused, duplicate key conflict detected, expired lease refused
        port = PostgresWorkflowAdapter(self.app_connect())
        for bad_wf in (None, "", "   "):
            with self.assertRaises(WorkflowError):
                port.enqueue(
                    job_type="noop",
                    payload={"x": 1},
                    idempotency_key=self.key("bad-wf"),
                    tenant_id=TENANT_A,
                    workflow_id=bad_wf,
                )

        wf_id = self.key("wf-job")
        jkey = self.key("job-key")
        j1 = port.enqueue(
            job_type="noop",
            payload={"a": 1, "b": 2},
            idempotency_key=jkey,
            tenant_id=TENANT_A,
            workflow_id=wf_id,
        )
        j_same = port.enqueue(
            job_type="noop",
            payload={"b": 2.0, "a": 1},
            idempotency_key=jkey,
            tenant_id=TENANT_A,
            workflow_id=wf_id,
        )
        self.assertEqual(j_same.job_id, j1.job_id)

        with self.assertRaises(WorkflowIdempotencyConflict):
            port.enqueue(
                job_type="noop",
                payload={"a": 999},
                idempotency_key=jkey,
                tenant_id=TENANT_A,
                workflow_id=wf_id,
            )

        # Claim with 250ms lease, let it expire, verify stale worker complete/fail raises WorkflowConflict
        lease_wf = self.key("wf-lease")
        jtype = self.key("lease_check")
        lease_job = port.enqueue(
            job_type=jtype,
            payload={"step": 1},
            idempotency_key=self.key("lease-key"),
            tenant_id=TENANT_A,
            workflow_id=lease_wf,
        )
        claimed = port.claim(
            worker_id="worker-slow",
            job_types=(jtype,),
            lease=timedelta(milliseconds=250),
            tenant_id=TENANT_A,
        )
        self.assertIsNotNone(claimed)
        assert claimed is not None
        self.assertEqual(claimed.job_id, lease_job.job_id)
        time.sleep(0.35)
        with self.assertRaises(WorkflowConflict):
            port.complete(lease_job.job_id, worker_id="worker-slow", tenant_id=TENANT_A)
        with self.assertRaises(WorkflowConflict):
            port.fail(lease_job.job_id, worker_id="worker-slow", error="late", tenant_id=TENANT_A)

        reclaimed = port.claim(
            worker_id="worker-fast",
            job_types=(jtype,),
            lease=timedelta(seconds=30),
            tenant_id=TENANT_A,
        )
        self.assertIsNotNone(reclaimed)
        assert reclaimed is not None
        self.assertEqual(reclaimed.job_id, lease_job.job_id)
        port.complete(lease_job.job_id, worker_id="worker-fast", tenant_id=TENANT_A)


if __name__ == "__main__":
    unittest.main()
