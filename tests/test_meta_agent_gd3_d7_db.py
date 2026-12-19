"""GĐ3 D7 on Postgres: durable timers on meta_workflow_timers (duplicate key, due order, idempotent fire/cancel,
SKIP LOCKED between two workers, tenant isolation, restart), the executor on real tables (full flow to SUCCESS with
the pre_execute evaluation, E_CONFLICT -> DRAFT, locks per final state, RLS, merge-only meta_response, two workers),
and proof that D7 adds no migration and leaves the schema unchanged.

Runs only when PTT_META_GD3_D7_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, with the project migrations, D1, D2, D3 and docs/qa/gd3-d1/seed-old-crs.sql applied.
Application queries connect as gd3_d7_rls_app (LOGIN NOSUPERUSER NOBYPASSRLS). Meta is MetaWriteMock only.
"""
from __future__ import annotations

import os
import threading
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from unittest import mock as umock
from urllib.parse import urlparse

from ptt_meta.change_requests import (
    ChangeItem,
    ChangeRequestError,
    PostgresChangeRequestRepository,
    create_change_request,
    transition_change_request,
)
from ptt_meta.cr_approvals import approve_change_request
from ptt_meta.cr_server_inputs import lock_cr_row, merge_cr_meta_response, run_policy_check_server
from ptt_meta.executor import cancel_scheduled_change_request, execute_change_request, resume_held_crs_live
from ptt_meta.meta_write_mock import FakeClock, MetaWriteMock
from ptt_meta.workflow_port import (
    PostgresWorkflowAdapter,
    WorkflowError,
    WorkflowNotFound,
    due_timers_in_transaction,
    tenant_transaction,
)
from ptt_meta.write_gateway import WriteQuotaGate
from tests.test_meta_agent_gd3_d3_db import SEED_SQL, _connect, _run, _snapshot

ROOT = Path(__file__).resolve().parents[1]
REQUIRED_VERSIONS = ("gd3-d1-cr-core", "gd3-d2-cr-workflow", "gd3-d3-k0-function", "b4-tenant-rbac")
TENANT_A = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
APP_ROLE = "gd3_d7_rls_app"
APP_RW_TABLES = ("campaign_write_requests", "change_request_items", "meta_cr_object_locks", "meta_workflow_state",
                 "meta_workflow_steps", "meta_workflow_jobs", "meta_workflow_timers", "meta_policies",
                 "meta_policy_evaluations")
APP_INSERT_TABLES = ("change_request_approvals",)
APP_RO_TABLES = ("tenants", "meta_playbook_runs", "meta_recommendations", "tenant_role_templates", "tenant_role_assignments")
ENV = {"PTT_META_AGENT_CR_CORE_ENABLED": "1", "PTT_META_AGENT_POLICY_LIVE_ENABLED": "1",
       "PTT_META_AGENT_CR_APPROVAL_ENABLED": "1", "PTT_META_AGENT_EXECUTOR_ENABLED": "1",
       "PTT_META_AGENT_WRITE_GATEWAY_ENABLED": "1"}
CR_ONLY = {"PTT_META_AGENT_CR_CORE_ENABLED": "1"}
HCM = "Asia/Ho_Chi_Minh"
DAY = datetime(2026, 1, 1, 7, 0, tzinfo=timezone.utc)  # 14:00 HCM, before any step of this run
NIGHT = datetime(2026, 1, 1, 20, 0, tzinfo=timezone.utc)  # 03:00 HCM (Jan 2)


def fresh(**kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "caps": ["meta_agent_rec:decide"], "in_client_scope": True, "data_age_minutes": 10,
        "learning_status": "SUCCESS", "days_since_significant_edit": 30, "batches_this_week": 0,
        "days_since_last_scale_step": 10, "hours_since_edit": 48, "seconds_since_edit": 3600,
        "cr_count_today": 0, "shift_pct_today": 0, "budget_changes_24h": [],
    }
    base.update(kw)
    return base


class TestNoD7Migration(unittest.TestCase):
    def test_no_gd3_d7_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d7" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D7_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D7_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


class _D7Case(unittest.TestCase):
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
                raise unittest.SkipTest("apply the tenant RBAC, D1, D2 and D3 migrations first")
        _run(cls.admin, SEED_SQL)
        cls.schema_before = [s for s in _snapshot(cls.admin) if not s.startswith("rows|")]
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {', '.join(APP_RW_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT, INSERT ON {', '.join(APP_INSERT_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT ON {', '.join(APP_RO_TABLES)} TO {APP_ROLE}")
            cur.execute("DELETE FROM meta_policies WHERE tenant_id IN (%s, %s) AND scope IN ('platform', 'tenant')",
                        (TENANT_A, TENANT_B))
        cls.run_id = uuid.uuid4().hex[:10]
        with cls.admin.cursor() as cur:
            for name, role in (("m1", "media_buyer"), ("a1", "admin_tenant")):
                cur.execute("INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                            (str(uuid.uuid4()), TENANT_A, cls.user(name), role))

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute(f"REVOKE ALL ON {', '.join((*APP_RW_TABLES, *APP_INSERT_TABLES, *APP_RO_TABLES))} FROM {APP_ROLE}")
        cls.admin.close()

    @classmethod
    def user(cls, name: str) -> str:
        return f"d7-{cls.run_id}-{name}"

    def setUp(self) -> None:
        self.clock = FakeClock(DAY)
        self.mock = MetaWriteMock(clock=self.clock)
        self.gate = WriteQuotaGate(mock=self.mock, clock=self.clock, environ=ENV, default_access_tier="limited")
        patcher = umock.patch.dict(os.environ, {"PTT_META_CAMPAIGN_WRITE_STUB": "1"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def app_connect(self) -> Callable[[], Any]:
        return lambda: _connect(self.url, autocommit=False, user=APP_ROLE)

    def repo(self) -> PostgresChangeRequestRepository:
        return PostgresChangeRequestRepository(self.app_connect())

    def key(self, name: str) -> str:
        return f"d7-{self.run_id}-{name}"

    def create(self, name: str, *, old: Any = 100, new: Any = 95, action: str = "decrease_budget",
               seed: bool = True, **kw: Any) -> str:
        oid = self.key(f"obj-{name}")
        if seed:
            self.mock.seed(oid, self.key("act"), daily_budget=old)
        created = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("creator"), source="agent",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, old, new)], action=action,
            account_timezone=HCM, ad_account_id=self.key("act"), currency="VND", environ=CR_ONLY, **kw,
        )
        return created.change_request.id

    def scheduled(self, name: str, **kw: Any) -> str:
        cr = self.create(name, **kw)
        current = "DRAFT"
        for target in ("POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED"):
            transition_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, from_state=current, to_state=target,
                                      idempotency_key=f"t:{target}", environ=CR_ONLY)
            current = target
        return cr

    def execute(self, cr: str, *, tenant: str = TENANT_A, now: datetime = DAY, **kw: Any):
        return execute_change_request(self.repo(), tenant_id=tenant, cr_id=cr, gate=self.gate, fresh_facts=fresh(),
                                      environ=ENV, now=now, **kw)

    def one(self, sql: str, *args: Any) -> Any:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()

    def status(self, cr: str) -> str:
        return self.one("SELECT status FROM campaign_write_requests WHERE id = %s", cr)[0]

    def locks(self, cr: str) -> int:
        return int(self.one("SELECT COUNT(*) FROM meta_cr_object_locks WHERE cr_id = %s", cr)[0])

    def steps(self, cr: str) -> dict[str, tuple[Any, Any]]:
        with self.admin.cursor() as cur:
            cur.execute("SELECT idempotency_key, from_state, to_state FROM meta_workflow_steps WHERE tenant_id = %s "
                        "AND workflow_id = %s", (TENANT_A, f"cr:{cr}"))
            return {row[0]: (row[1], row[2]) for row in cur.fetchall()}


class TestTimersOnPostgres(_D7Case):
    def port(self) -> PostgresWorkflowAdapter:
        return PostgresWorkflowAdapter(self.app_connect())

    def schedule(self, name: str, run_at: datetime, *, tenant: str = TENANT_A, deadline: datetime | None = None):
        return self.port().schedule_timer(workflow_id=f"cr:{self.key(name)}", tenant_id=tenant, kind="execute_after",
                                          run_at=run_at, deadline_at=deadline or run_at,
                                          idempotency_key=self.key(f"timer-{name}"))

    def test_duplicate_key_due_order_and_idempotent_fire_cancel(self) -> None:
        base = datetime(2001, 1, 1, tzinfo=timezone.utc)
        late = self.schedule("late", base + timedelta(minutes=2))
        early = self.schedule("early", base + timedelta(minutes=1), deadline=base + timedelta(hours=4))
        self.assertEqual(self.schedule("late", base).timer_id, late.timer_id)
        self.assertEqual((early.run_at, early.deadline_at), (base + timedelta(minutes=1), base + timedelta(hours=4)))
        ours = {late.timer_id, early.timer_id}
        due = [t.timer_id for t in self.port().due_timers(tenant_id=TENANT_A, limit=1000, now=base + timedelta(minutes=5))
               if t.timer_id in ours]
        self.assertEqual(due, [early.timer_id, late.timer_id])
        before = [t.timer_id for t in self.port().due_timers(tenant_id=TENANT_A, limit=1000, now=base + timedelta(seconds=90))
                  if t.timer_id in ours]
        self.assertEqual(before, [early.timer_id])
        self.assertEqual(self.port().fire_timer(early.timer_id, tenant_id=TENANT_A).status, "fired")
        self.assertEqual(self.port().cancel_timer(early.timer_id, tenant_id=TENANT_A).status, "fired")
        self.assertEqual(self.port().cancel_timer(late.timer_id, tenant_id=TENANT_A).status, "cancelled")
        self.assertEqual(self.port().fire_timer(late.timer_id, tenant_id=TENANT_A).status, "cancelled")
        with self.assertRaises(WorkflowNotFound):
            self.port().fire_timer(str(uuid.uuid4()), tenant_id=TENANT_A)

    def test_tenant_isolation_and_restart(self) -> None:
        timer = self.schedule("iso", datetime(2001, 1, 2, tzinfo=timezone.utc))
        far = datetime(2002, 1, 1, tzinfo=timezone.utc)
        self.assertNotIn(timer.timer_id, [t.timer_id for t in self.port().due_timers(tenant_id=TENANT_B, limit=1000, now=far)])
        with self.assertRaises(WorkflowNotFound):
            self.port().cancel_timer(timer.timer_id, tenant_id=TENANT_B)
        with self.assertRaises(WorkflowError):
            self.port().due_timers()
        restarted = PostgresWorkflowAdapter(self.app_connect())  # a new worker on new connections
        self.assertIn(timer.timer_id, [t.timer_id for t in restarted.due_timers(tenant_id=TENANT_A, limit=1000, now=far)])
        self.assertEqual(self.one("SELECT status FROM meta_workflow_timers WHERE id = %s", timer.timer_id)[0], "pending")

    def test_invalid_input(self) -> None:
        now = datetime(2001, 1, 3, tzinfo=timezone.utc)
        with self.assertRaises(ValueError):
            self.schedule("bad-order", now, deadline=now - timedelta(seconds=1))
        with self.assertRaises(ValueError):
            self.schedule("naive", now.replace(tzinfo=None))
        self.assertIsNone(self.one("SELECT id FROM meta_workflow_timers WHERE idempotency_key = ANY(%s)",
                                   [self.key("timer-bad-order"), self.key("timer-naive")]))

    def test_two_workers_never_get_the_same_due_timer(self) -> None:
        base = datetime(2001, 2, 1, tzinfo=timezone.utc)
        mine = {self.schedule(f"race-{n}", base + timedelta(seconds=n)).timer_id for n in range(4)}
        first, second = _connect(self.url, autocommit=False, user=APP_ROLE), _connect(self.url, autocommit=False, user=APP_ROLE)
        try:
            got = []
            for conn in (first, second):
                with conn.cursor() as cur:
                    cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                    rows = due_timers_in_transaction(cur, tenant_id=TENANT_A, limit=1000, now=base + timedelta(minutes=1))
                    got.append({t.timer_id for t in rows} & mine)
            self.assertEqual(got[0], mine)  # the first transaction holds the row locks
            self.assertEqual(got[1], set())  # SKIP LOCKED: the second worker gets none of them
        finally:
            for conn in (first, second):
                conn.rollback()
                conn.close()


class TestExecutorOnPostgres(_D7Case):
    def test_full_flow_to_success(self) -> None:
        cr = self.create("flow")
        checked = run_policy_check_server(self.repo(), tenant_id=TENANT_A, cr_id=cr, fresh_facts=fresh(local_time="03:00"),
                                          stores={"write_gate": self.gate}, environ=ENV, now=DAY)
        self.assertEqual(checked.states, ("POLICY_CHECK", "PENDING_APPROVAL"))
        approved = approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("m1"),
                                          action={"code": "budget_increase"}, context=fresh(), environ=ENV, now=DAY,
                                          stores={"write_gate": self.gate})
        self.assertEqual(approved.states, ("APPROVED", "SCHEDULED"))
        out = self.execute(cr)
        self.assertEqual((out.status, out.states), ("SUCCESS", ("QUEUED", "EXECUTING", "SUCCESS")))
        steps = self.steps(cr)
        for key, pair in ((f"exec:{cr}:queued:1", ("SCHEDULED", "QUEUED")), (f"exec:{cr}:executing:1", ("QUEUED", "EXECUTING")),
                          (f"exec:{cr}:success:1", ("EXECUTING", "SUCCESS"))):
            self.assertEqual(steps[key], pair)
        self.assertEqual(self.one("SELECT stage, cr_id::text FROM meta_policy_evaluations WHERE id = %s", out.evaluation_id),
                         ("pre_execute", cr))
        executed_at, meta = self.one("SELECT executed_at, meta_response FROM campaign_write_requests WHERE id = %s", cr)
        self.assertIsNotNone(executed_at)
        self.assertEqual(meta["execution"]["items"][self.key("obj-flow")]["state"], "applied")
        self.assertEqual(self.one("SELECT status FROM change_request_items WHERE cr_id = %s", cr)[0], "applied")
        self.assertEqual(self.mock.objects[self.key("obj-flow")]["daily_budget"], 95)
        self.assertEqual(self.locks(cr), 1)
        self.assertTrue(self.execute(cr).replayed)
        self.assertEqual(len(self.mock.calls), 1)

    def test_conflict_and_locks_per_final_state(self) -> None:
        conflict = self.scheduled("conflict")
        self.mock.objects[self.key("obj-conflict")]["daily_budget"] = 150
        self.assertEqual(self.execute(conflict).status, "DRAFT")
        failed = self.scheduled("failed", new=-5)
        self.assertEqual(self.execute(failed).status, "FAILED")
        self.assertEqual(self.one("SELECT execution_error FROM campaign_write_requests WHERE id = %s", failed)[0], "E_INVALID")
        partial = self.scheduled("partial")
        self.mock.inject_fault("timeout", object_id=self.key("obj-partial"))
        self.assertEqual(self.execute(partial).status, "PARTIAL")
        cancelled = self.scheduled("cancelled")
        cancel_scheduled_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cancelled, actor_id=self.user("a1"), environ=ENV)
        held = self.scheduled("held")
        self.assertEqual(self.execute(held, now=NIGHT).status, "ON_HOLD")
        entered = self.one("SELECT MAX(created_at) FROM meta_workflow_steps WHERE workflow_id = %s AND to_state = 'ON_HOLD'",
                           f"cr:{held}")[0]
        resume_held_crs_live(self.repo(), tenant_id=TENANT_A, gate=self.gate, fresh_facts=fresh(), environ=ENV,
                             now=entered + timedelta(hours=24))
        states = {cr: self.status(cr) for cr in (conflict, failed, partial, cancelled, held)}
        self.assertEqual(list(states.values()), ["DRAFT", "FAILED", "PARTIAL", "CANCELLED", "EXPIRED"])
        self.assertEqual([self.locks(cr) for cr in states], [1, 0, 1, 0, 0])
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_workflow_timers WHERE workflow_id = %s AND status = 'pending'",
                                  f"cr:{held}")[0], 0)

    def test_rls_other_tenant_cannot_execute(self) -> None:
        cr = self.scheduled("rls")
        with self.assertRaises(ChangeRequestError) as caught:
            self.execute(cr, tenant=TENANT_B)
        self.assertEqual(caught.exception.code, "not_found")
        with tenant_transaction(self.app_connect(), TENANT_B) as cur:
            from ptt_meta.change_requests import _PgUnit

            self.assertIsNone(lock_cr_row(_PgUnit(cur, TENANT_B), cr))
            cur.execute("SELECT COUNT(*) FROM campaign_write_requests WHERE id = %s", (cr,))
            self.assertEqual(cur.fetchone()[0], 0)  # app.meta_tenant_rls is on for the rest of this transaction
        self.assertEqual((self.status(cr), self.mock.calls), ("SCHEDULED", []))

    def test_merge_keeps_edits_and_halt(self) -> None:
        cr = self.scheduled("merge")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE campaign_write_requests SET meta_response = %s::jsonb WHERE id = %s",
                        ('{"cr_edits": [{"void_approval_ids": ["x"]}], "kill_switch_halt": {"level": "K2"}}', cr))
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            with self.assertRaises(ValueError):
                merge_cr_meta_response(cur, tenant_id=TENANT_A, cr_id=cr, patch={"cr_edits": []})
        self.assertEqual(self.execute(cr).status, "SUCCESS")
        meta = self.one("SELECT meta_response FROM campaign_write_requests WHERE id = %s", cr)[0]
        self.assertEqual(meta["cr_edits"], [{"void_approval_ids": ["x"]}])
        self.assertEqual(meta["kill_switch_halt"], {"level": "K2"})
        self.assertEqual(meta["execution"]["outcome"], "success")

    def test_two_workers_execute_once(self) -> None:
        cr = self.scheduled("race")
        barrier = threading.Barrier(2)
        results: dict[str, Any] = {}

        def work(name: str) -> None:
            barrier.wait()
            try:
                results[name] = self.execute(cr, worker_id=name).outcome
            except ChangeRequestError as exc:
                results[name] = exc.code

        threads = [threading.Thread(target=work, args=(n,)) for n in ("w1", "w2")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(60)
        self.assertIn("success", results.values(), results)
        self.assertEqual(self.status(cr), "SUCCESS")
        self.assertEqual(len([c for c in self.mock.calls if c[2].ok and not c[2].replayed]), 1)
        executing = [k for k, pair in self.steps(cr).items() if pair == ("QUEUED", "EXECUTING")]
        self.assertEqual(len(executing), 1)


class TestSchemaAndRoles(_D7Case):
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
