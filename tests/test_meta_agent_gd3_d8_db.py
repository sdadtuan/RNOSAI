"""GĐ3 D8 on Postgres: read back -> MONITORING -> checkpoints -> VERIFIED, PARTIAL reconciliation, rollback CR with
the object locks moved and handed back, meta_change_verifications (UNIQUE, CHECK, strict RLS), the unconditional
approve stage, two workers on one checkpoint / one rollback request, and proof that D8 adds no migration and leaves
the schema unchanged.

Runs only when PTT_META_GD3_D8_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, with the project migrations, D1, D2, D3 and docs/qa/gd3-d1/seed-old-crs.sql applied.
Application queries connect as gd3_d8_rls_app (LOGIN NOSUPERUSER NOBYPASSRLS). Meta is MetaWriteMock only.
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
    _PgUnit,
    create_change_request,
    run_policy_check,
    transition_change_request,
)
from ptt_meta.cr_approvals import CrApprovalError, approve_change_request
from ptt_meta.cr_rollback import request_rollback, run_rollback_pass
from ptt_meta.cr_verify import MockReader, insert_verification, run_checkpoint, verify_after_write
from ptt_meta.executor import execute_change_request
from ptt_meta.meta_write_mock import FakeClock, MetaWriteMock
from ptt_meta.workflow_port import tenant_transaction
from ptt_meta.write_gateway import WriteQuotaGate
from tests.test_meta_agent_gd3_d3_db import SEED_SQL, _connect, _run, _snapshot

ROOT = Path(__file__).resolve().parents[1]
REQUIRED_VERSIONS = ("gd3-d1-cr-core", "gd3-d2-cr-workflow", "gd3-d3-k0-function", "b4-tenant-rbac")
TENANT_A = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
APP_ROLE = "gd3_d8_rls_app"
APP_RW_TABLES = ("campaign_write_requests", "change_request_items", "meta_cr_object_locks", "meta_workflow_state",
                 "meta_workflow_steps", "meta_workflow_jobs", "meta_workflow_timers", "meta_policies",
                 "meta_policy_evaluations")
APP_INSERT_TABLES = ("change_request_approvals", "meta_change_verifications")
APP_RO_TABLES = ("tenants", "meta_playbook_runs", "meta_recommendations", "tenant_role_templates", "tenant_role_assignments",
                 "meta_circuit_breakers")
ENV = {"PTT_META_AGENT_CR_CORE_ENABLED": "1", "PTT_META_AGENT_POLICY_LIVE_ENABLED": "1",
       "PTT_META_AGENT_CR_APPROVAL_ENABLED": "1", "PTT_META_AGENT_EXECUTOR_ENABLED": "1",
       "PTT_META_AGENT_WRITE_GATEWAY_ENABLED": "1", "PTT_META_AGENT_ROLLBACK_ENABLED": "1"}
D6_ENV = {"PTT_META_AGENT_CR_CORE_ENABLED": "1", "PTT_META_AGENT_POLICY_LIVE_ENABLED": "1",
          "PTT_META_AGENT_CR_APPROVAL_ENABLED": "1"}
CR_ONLY = {"PTT_META_AGENT_CR_CORE_ENABLED": "1"}
HCM = "Asia/Ho_Chi_Minh"
DAY = datetime(2026, 1, 1, 7, 0, tzinfo=timezone.utc)  # 14:00 HCM


def fresh(**kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "caps": ["meta_agent_rec:decide"], "in_client_scope": True, "data_age_minutes": 10,
        "learning_status": "SUCCESS", "days_since_significant_edit": 30, "batches_this_week": 0,
        "days_since_last_scale_step": 10, "hours_since_edit": 48, "seconds_since_edit": 3600,
        "cr_count_today": 0, "shift_pct_today": 0, "budget_changes_24h": [],
    }
    base.update(kw)
    return base


def stable(row: Any, hours: int) -> dict[str, Any]:
    return {"before": {"results_per_day": 100, "results": 50}, "after": {"results_per_day": 95, "results": 50}}


class TestNoD8Migration(unittest.TestCase):
    def test_no_gd3_d8_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d8" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D8_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D8_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


class _D8Case(unittest.TestCase):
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
            for name, role in (("m1", "media_buyer"), ("p1", "approver"), ("a1", "admin_tenant")):
                cur.execute("INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                            (str(uuid.uuid4()), TENANT_A, cls.user(name), role))

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute(f"REVOKE ALL ON {', '.join((*APP_RW_TABLES, *APP_INSERT_TABLES, *APP_RO_TABLES))} FROM {APP_ROLE}")
        cls.admin.close()

    @classmethod
    def user(cls, name: str) -> str:
        return f"d8-{cls.run_id}-{name}"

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
        return f"d8-{self.run_id}-{name}"

    def oid(self, name: str) -> str:
        return self.key(f"obj-{name}")

    def scheduled(self, name: str, *, old: Any = 100, new: Any = 95, source: str = "agent") -> str:
        oid = self.oid(name)
        self.mock.seed(oid, self.key("act"), daily_budget=old)
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("creator"), source=source,
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, old, new)], action="decrease_budget",
            account_timezone=HCM, ad_account_id=self.key("act"), currency="VND", environ=CR_ONLY,
        ).change_request.id
        current = "DRAFT"
        for target in ("POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED"):
            transition_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, from_state=current, to_state=target,
                                      idempotency_key=f"t:{target}", environ=CR_ONLY)
            current = target
        return cr

    def execute(self, cr: str) -> Any:
        return execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, gate=self.gate, fresh_facts=fresh(),
                                      environ=ENV, now=self.clock())

    def verify(self, cr: str) -> Any:
        return verify_after_write(self.repo(), tenant_id=TENANT_A, cr_id=cr, reader=MockReader(self.mock), environ=ENV,
                                  now=self.clock())

    def monitoring(self, name: str, **kw: Any) -> str:
        cr = self.scheduled(name, **kw)
        self.assertEqual(self.execute(cr).status, "SUCCESS")
        self.assertEqual(self.verify(cr).status, "MONITORING")
        self.clock.advance(minutes=1)
        return cr

    def checkpoint(self, cr: str, hours: int, metrics: Any = stable) -> Any:
        return run_checkpoint(self.repo(), tenant_id=TENANT_A, cr_id=cr, checkpoint_hours=hours,
                              reader=MockReader(self.mock), metrics=metrics, environ=ENV, now=self.clock())

    def approve_all(self, cr: str) -> str:
        for signer in ("p1", "m1", "a1"):
            if self.status(cr) != "PENDING_APPROVAL":
                break
            try:
                approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user(signer),
                                       action={}, context=fresh(), environ=ENV, now=self.clock(),
                                       stores={"write_gate": self.gate})
            except CrApprovalError:
                continue
        return self.status(cr)

    def one(self, sql: str, *args: Any) -> Any:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()

    def status(self, cr: str) -> str:
        return self.one("SELECT status FROM campaign_write_requests WHERE id = %s", cr)[0]

    def holders(self, name: str) -> list[str]:
        with self.admin.cursor() as cur:
            cur.execute("SELECT cr_id::text FROM meta_cr_object_locks WHERE object_id = %s", (self.oid(name),))
            return [r[0] for r in cur.fetchall()]

    def locks(self, cr: str) -> int:
        return int(self.one("SELECT COUNT(*) FROM meta_cr_object_locks WHERE cr_id = %s", cr)[0])


class TestVerifyOnPostgres(_D8Case):
    def test_full_flow_to_verified(self) -> None:
        cr = self.scheduled("flow", source="human")
        self.assertEqual(self.execute(cr).status, "SUCCESS")
        out = self.verify(cr)
        self.assertEqual((out.status, out.verification_status, out.checkpoints), ("MONITORING", "pending", (6, 24)))
        status, vs, meta = self.one("SELECT status, verification_status, meta_response FROM campaign_write_requests "
                                    "WHERE id = %s", cr)
        self.assertEqual((status, vs, meta["verification"]["readback"][self.oid("flow")]["result"]),
                         ("MONITORING", "pending", "match"))
        self.assertEqual(meta["execution"]["outcome"], "success")
        timers = self.one("SELECT COUNT(*) FROM meta_workflow_timers WHERE workflow_id = %s AND kind = 'verify_checkpoint'",
                          f"cr:{cr}")[0]
        self.assertEqual(timers, 2)
        self.assertEqual(self.locks(cr), 1)
        self.assertEqual(self.checkpoint(cr, 6).verdict, "stable")
        last = self.checkpoint(cr, 24)
        self.assertEqual((last.status, last.verification_status), ("VERIFIED", "verified"))
        self.assertEqual((self.status(cr), self.locks(cr)), ("VERIFIED", 0))
        rows = self.one("SELECT COUNT(*) FROM meta_change_verifications WHERE cr_id = %s", cr)[0]
        self.assertEqual(rows, 2)

    def test_partial_unknown_is_reconciled(self) -> None:
        cr = self.scheduled("partial")
        self.mock.inject_fault("timeout", object_id=self.oid("partial"), applied=True)
        self.assertEqual(self.execute(cr).status, "PARTIAL")
        out = self.verify(cr)
        self.assertEqual((out.status, out.items), ("MONITORING", {self.oid("partial"): "applied"}))
        self.assertEqual(self.one("SELECT status FROM change_request_items WHERE cr_id = %s", cr)[0], "applied")
        self.assertIsNotNone(self.one("SELECT executed_at FROM campaign_write_requests WHERE id = %s", cr)[0])

    def test_two_workers_one_checkpoint(self) -> None:
        cr = self.monitoring("race-cp", source="human")
        barrier = threading.Barrier(2)
        results: list[Any] = []

        def work() -> None:
            barrier.wait()
            results.append(self.checkpoint(cr, 6))

        threads = [threading.Thread(target=work) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(60)
        self.assertEqual(sorted(r.replayed for r in results), [False, True])
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_change_verifications WHERE cr_id = %s", cr)[0], 1)


class TestVerificationTable(_D8Case):
    def test_unique_check_and_rls(self) -> None:
        cr = self.monitoring("table", source="human")
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            unit = _PgUnit(cur, TENANT_A)
            first, inserted = insert_verification(unit, cr_id=cr, checkpoint_hours=6, metrics_before={"a": 1},
                                                  metrics_after={"a": 2}, verdict="stable")
            again, inserted_again = insert_verification(unit, cr_id=cr, checkpoint_hours=6, metrics_before=None,
                                                        metrics_after=None, verdict="worsened")
        self.assertEqual((inserted, inserted_again, again["id"], again["verdict"]), (True, False, first["id"], "stable"))
        import psycopg2

        with self.assertRaises(psycopg2.errors.CheckViolation):
            with tenant_transaction(self.app_connect(), TENANT_A) as cur:
                insert_verification(_PgUnit(cur, TENANT_A), cr_id=cr, checkpoint_hours=0, metrics_before=None,
                                    metrics_after=None, verdict="stable")
        with tenant_transaction(self.app_connect(), TENANT_B) as cur:
            cur.execute("SELECT COUNT(*) FROM meta_change_verifications WHERE cr_id = %s", (cr,))
            self.assertEqual(cur.fetchone()[0], 0)
        with self.assertRaises(psycopg2.Error):
            with tenant_transaction(self.app_connect(), TENANT_B) as cur:
                cur.execute("INSERT INTO meta_change_verifications (tenant_id, cr_id, checkpoint_hours, verdict) "
                            "VALUES (%s, %s, 48, 'stable')", (TENANT_A, cr))
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_change_verifications WHERE cr_id = %s", cr)[0], 1)


class TestRollbackOnPostgres(_D8Case):
    def test_rollback_moves_the_lock_and_ends_rolled_back(self) -> None:
        cr = self.monitoring("rb")
        out = request_rollback(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("creator"),
                               reader=MockReader(self.mock), fresh_facts=fresh(), environ=ENV, now=self.clock())
        rb = out.rollback_cr_id
        self.assertEqual((out.status, self.holders("rb")), ("PENDING_APPROVAL", [rb]))
        source, parent = self.one("SELECT source, parent_cr_id::text FROM campaign_write_requests WHERE id = %s", rb)
        self.assertEqual((source, parent), ("rollback", cr))
        with tenant_transaction(self.app_connect(), TENANT_B) as cur:
            cur.execute("SELECT COUNT(*) FROM meta_cr_object_locks WHERE object_id = %s", (self.oid("rb"),))
            self.assertEqual(cur.fetchone()[0], 0)
        self.assertEqual(self.approve_all(rb), "SCHEDULED")
        run_rollback_pass(self.repo(), tenant_id=TENANT_A, gate=self.gate, fresh_facts=fresh(), environ=ENV,
                          now=self.clock())
        self.assertEqual(self.mock.objects[self.oid("rb")]["daily_budget"], 100)
        self.assertEqual((self.status(rb), self.status(cr)), ("VERIFIED", "ROLLED_BACK"))
        self.assertEqual(self.one("SELECT verification_status FROM campaign_write_requests WHERE id = %s", cr)[0],
                         "rolled_back")
        self.assertEqual(self.holders("rb"), [])

    def test_failed_rollback_hands_the_lock_back(self) -> None:
        cr = self.monitoring("rb-fail")
        rb = request_rollback(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("creator"),
                              reader=MockReader(self.mock), fresh_facts=fresh(), environ=ENV,
                              now=self.clock()).rollback_cr_id
        self.assertEqual(self.approve_all(rb), "SCHEDULED")
        self.mock.inject_fault("E_AUTH", object_id=self.oid("rb-fail"))
        out = run_rollback_pass(self.repo(), tenant_id=TENANT_A, gate=self.gate, fresh_facts=fresh(), environ=ENV,
                                now=self.clock())
        self.assertEqual((self.status(rb), self.status(cr), self.holders("rb-fail")), ("FAILED", "MONITORING", [cr]))
        self.assertEqual(out.settled, [(rb, "failed")])

    def test_two_workers_one_rollback_request(self) -> None:
        cr = self.monitoring("rb-race")
        barrier = threading.Barrier(2)
        results: list[Any] = []

        def work() -> None:
            barrier.wait()
            try:
                results.append(request_rollback(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("creator"),
                                                reader=MockReader(self.mock), fresh_facts=fresh(), environ=ENV,
                                                now=self.clock()).rollback_cr_id)
            except ChangeRequestError as exc:
                results.append(exc.code)

        threads = [threading.Thread(target=work) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(60)
        rollbacks = self.one("SELECT COUNT(*) FROM campaign_write_requests WHERE parent_cr_id = %s", cr)[0]
        self.assertEqual(rollbacks, 1)
        rb = self.one("SELECT id::text FROM campaign_write_requests WHERE parent_cr_id = %s", cr)[0]
        self.assertEqual(results, [rb, rb])
        self.assertEqual(self.holders("rb-race"), [rb])
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_policy_evaluations WHERE cr_id = %s", rb)[0], 1)


class TestApproveOnPostgres(_D8Case):
    def test_caller_action_is_ignored_with_the_d7_flag_off(self) -> None:
        oid = self.oid("approve")
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("creator"), source="agent",
            idempotency_key=self.key("cr-approve"), items=[ChangeItem("adset", oid, 100, 120)], action="increase_budget",
            account_timezone=HCM, ad_account_id=self.key("act"), currency="VND", environ=CR_ONLY,
        ).change_request.id
        run_policy_check(self.repo(), tenant_id=TENANT_A, cr_id=cr, action={"code": "budget_increase", "pct": 20,
                                                                          "currency": "VND", "object_id": oid},
                         context=fresh(), environ=D6_ENV, now=DAY)
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        forged = {"code": "budget_decrease", "pct": 5, "currency": "VND", "object_id": oid}
        out = approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("m1"), action=forged,
                                     context=fresh(), params={"forged": True}, environ=D6_ENV, now=DAY)
        self.assertEqual(out.context_audit["caller_action_ignored"], forged)
        self.assertEqual((out.context_audit["server_action"]["code"], out.context_audit["server_action"]["pct"]),
                         ("budget_increase", 20.0))
        self.assertTrue(out.context_audit["caller_params_ignored"])


class TestSchemaAndRoles(_D8Case):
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
