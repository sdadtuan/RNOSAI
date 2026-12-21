"""GĐ3 D6 on Postgres: approvals on real tables, append-only change_request_approvals, tenant roles from
tenant_role_assignments, row locks under concurrency, SLA with an injected clock, and proof that D6 adds no
migration.

Runs only when PTT_META_GD3_D6_TEST_DATABASE_URL points to a throwaway database whose name contains
'test' on a port other than 5432/5433, with the project migrations, D1, D2, D3 and
docs/qa/gd3-d1/seed-old-crs.sql applied. Application queries connect as gd3_d6_rls_app
(LOGIN NOSUPERUSER NOBYPASSRLS). change_request_approvals keeps strict RLS on app.tenant_id;
campaign_write_requests and tenant_role_assignments keep the C4 policy (isolation needs app.meta_tenant_rls = 'on').
"""
from __future__ import annotations

import os
import threading
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from ptt_meta.change_requests import (
    FLAG as CR_FLAG,
    ChangeItem,
    ChangeRequestError,
    PostgresChangeRequestRepository,
    create_change_request,
    transition_change_request,
)
from ptt_meta.cr_approvals import (
    FLAG,
    ApprovalBlockedByPolicy,
    ApprovalSlaExpired,
    approve_change_request,
    cancel_change_request,
    edit_and_approve_change_request,
    expire_overdue_approvals,
    recently_expired_identical,
    reject_change_request,
    tenant_write_readiness,
    user_roles_cur,
)
from ptt_meta.policy_params import POLICY_LIVE_FLAG
from ptt_meta.workflow_port import tenant_transaction
from tests.test_meta_agent_gd3_d3_db import SEED_SQL, _connect, _run, _snapshot

ROOT = Path(__file__).resolve().parents[1]
REQUIRED_VERSIONS = ("gd3-d1-cr-core", "gd3-d2-cr-workflow", "gd3-d3-k0-function", "b4-tenant-rbac")
TENANT_A = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
APP_ROLE = "gd3_d6_rls_app"
APP_RW_TABLES = (
    "campaign_write_requests",
    "change_request_items",
    "meta_cr_object_locks",
    "meta_workflow_state",
    "meta_workflow_steps",
    "meta_workflow_jobs",
    "meta_workflow_timers",
    "meta_policies",
    "meta_policy_evaluations",
)
APP_INSERT_TABLES = ("change_request_approvals",)
APP_RO_TABLES = ("tenants", "meta_playbook_runs", "meta_recommendations", "tenant_role_templates", "tenant_role_assignments")
ENV = {CR_FLAG: "1", POLICY_LIVE_FLAG: "1", FLAG: "1"}
HCM = "Asia/Ho_Chi_Minh"
# Fixed instants before any CR of this run entered PENDING_APPROVAL, so the SLA never decides these flows.
DAY = datetime(2026, 1, 1, 7, 0, tzinfo=timezone.utc)  # 14:00 HCM
NIGHT = datetime(2026, 1, 1, 22, 59, tzinfo=timezone.utc)  # 05:59 HCM
DEC = {"code": "budget_decrease", "pct": 5, "currency": "VND"}
STRICT_QUAL = "(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid)"


def fresh(**kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "caps": ["meta_agent_rec:decide"], "in_client_scope": True, "data_age_minutes": 10,
        "learning_status": "SUCCESS", "days_since_significant_edit": 30, "batches_this_week": 0,
        "days_since_last_scale_step": 10, "hours_since_edit": 48, "seconds_since_edit": 3600,
        "cr_count_today": 0, "shift_pct_today": 0, "budget_changes_24h": [],
    }
    base.update(kw)
    return base


class TestNoD6Migration(unittest.TestCase):
    def test_no_gd3_d6_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d6" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D6_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D6_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


class _D6Case(unittest.TestCase):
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
        cls.add_roles(TENANT_A, [("m1", "media_buyer"), ("m2", "media_buyer"), ("p1", "approver"), ("p2", "approver"),
                                 ("a1", "admin_tenant"), ("a2", "admin_tenant"), ("x1", "account_manager")])
        cls.add_roles(TENANT_B, [("pb", "approver"), ("ab", "admin_tenant")])

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute(f"REVOKE ALL ON {', '.join((*APP_RW_TABLES, *APP_INSERT_TABLES, *APP_RO_TABLES))} FROM {APP_ROLE}")
        cls.admin.close()

    @classmethod
    def user(cls, name: str) -> str:
        return f"d6-{cls.run_id}-{name}"

    @classmethod
    def add_roles(cls, tenant: str, rows: list[tuple[str, str]]) -> None:
        with cls.admin.cursor() as cur:
            for name, role in rows:
                cur.execute("INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                            (str(uuid.uuid4()), tenant, cls.user(name), role))

    def app_connect(self) -> Callable[[], Any]:
        return lambda: _connect(self.url, autocommit=False, user=APP_ROLE)

    def repo(self) -> PostgresChangeRequestRepository:
        return PostgresChangeRequestRepository(self.app_connect())

    def key(self, name: str) -> str:
        return f"d6-{self.run_id}-{name}"

    def pending(self, name: str, risk: str | None = "R2", tz: str | None = HCM) -> str:
        repo = self.repo()
        created = create_change_request(
            repo, tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("creator"), source="agent",
            idempotency_key=self.key(f"cr-{name}"),
            items=[ChangeItem(object_level="adset", object_id=self.key(f"obj-{name}"), old_value=100, new_value=95)],
            action="decrease_budget", risk_level=risk, account_timezone=tz, ad_account_id=self.key("act"),
            currency="VND", environ={CR_FLAG: "1"},
        )
        cr = created.change_request.id
        for a, b in (("DRAFT", "POLICY_CHECK"), ("POLICY_CHECK", "PENDING_APPROVAL")):
            transition_change_request(repo, tenant_id=TENANT_A, cr_id=cr, from_state=a, to_state=b,
                                      idempotency_key=f"t:{a}", environ={CR_FLAG: "1"})
        return cr

    def approve(self, cr: str, who: str, now: datetime = DAY, **kw: Any):
        return approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user(who),
                                      action=dict(DEC, object_id="x"), context=kw.pop("context", fresh()), now=now,
                                      environ=ENV, **kw)

    def admin_one(self, sql: str, *args: Any) -> Any:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()

    def status(self, cr: str) -> str:
        return self.admin_one("SELECT status FROM campaign_write_requests WHERE id = %s", cr)[0]

    def locks(self, cr: str) -> int:
        return int(self.admin_one("SELECT COUNT(*) FROM meta_cr_object_locks WHERE cr_id = %s", cr)[0])

    def approvals(self, cr: str) -> list[tuple[Any, ...]]:
        with self.admin.cursor() as cur:
            cur.execute("SELECT approver_id, role, decision, comment FROM change_request_approvals WHERE cr_id = %s "
                        "ORDER BY decided_at, created_at, id", (cr,))
            return cur.fetchall()

    def steps(self, cr: str) -> dict[str, tuple[Any, Any]]:
        with self.admin.cursor() as cur:
            cur.execute("SELECT idempotency_key, from_state, to_state FROM meta_workflow_steps WHERE tenant_id = %s "
                        "AND workflow_id = %s", (TENANT_A, f"cr:{cr}"))
            return {row[0]: (row[1], row[2]) for row in cur.fetchall()}

    def entered_at(self, cr: str) -> datetime:
        return self.admin_one("SELECT MAX(created_at) FROM meta_workflow_steps WHERE workflow_id = %s "
                              "AND to_state = 'PENDING_APPROVAL'", f"cr:{cr}")[0]

    def code(self, call: Callable[[], Any]) -> str:
        with self.assertRaises(ChangeRequestError) as caught:
            call()
        return caught.exception.code


class TestFlowsOnPostgres(_D6Case):
    def test_r2_schedules_with_steps_evaluation_and_lock(self) -> None:
        cr = self.pending("r2")
        out = self.approve(cr, "m1", comment="ok")
        self.assertEqual(out.states, ("APPROVED", "SCHEDULED"))
        self.assertEqual(self.status(cr), "SCHEDULED")
        self.assertEqual(self.approvals(cr), [(self.user("m1"), "media_buyer", "approve", "ok")])
        self.assertEqual(self.admin_one("SELECT approved_by, policy_evaluation_id::text FROM campaign_write_requests WHERE id = %s", cr),
                         (self.user("m1"), out.evaluation_id))
        self.assertEqual(self.admin_one("SELECT stage, cr_id::text FROM meta_policy_evaluations WHERE id = %s", out.evaluation_id),
                         ("approve", cr))
        self.assertEqual(self.locks(cr), 1)
        steps = self.steps(cr)
        self.assertEqual(steps[f"approval:{cr}:approved"], ("PENDING_APPROVAL", "APPROVED"))
        self.assertEqual(steps[f"approval:{cr}:scheduled"], ("APPROVED", "SCHEDULED"))
        self.assertTrue(self.approve(cr, "m1").replayed)
        self.assertEqual(len(self.approvals(cr)), 1)

    def test_self_wrong_role_and_other_tenant_role(self) -> None:
        cr = self.pending("roles")
        self.assertEqual(self.code(lambda: approve_change_request(
            self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("creator"), action=DEC, context=fresh(),
            now=DAY, environ=ENV)), "self_approval_forbidden")
        self.assertEqual(self.code(lambda: self.approve(cr, "x1")), "role_not_allowed")
        self.assertEqual(self.code(lambda: self.approve(cr, "pb")), "role_not_allowed")
        self.assertEqual(self.approvals(cr), [])
        with tenant_transaction(self.app_connect(), TENANT_A) as cur:
            self.assertEqual(user_roles_cur(cur, TENANT_A, self.user("pb")), [])
            self.assertEqual(user_roles_cur(cur, TENANT_A, self.user("p1")), ["approver"])
            ready = tenant_write_readiness(cur, TENANT_A)
        self.assertTrue(ready["write_allowed"])
        self.assertNotIn(self.user("ab"), ready["admin_user_refs"])

    def test_self_approval_with_role(self) -> None:
        self.add_roles(TENANT_A, [("creator", "media_buyer")])
        try:
            cr = self.pending("self")
            self.assertEqual(self.code(lambda: approve_change_request(
                self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("creator"), action=DEC, context=fresh(),
                now=DAY, environ=ENV)), "self_approval_forbidden")
        finally:
            with self.admin.cursor() as cur:
                cur.execute("DELETE FROM tenant_role_assignments WHERE user_ref = %s", (self.user("creator"),))

    def test_blackout_holds_with_steps_and_lock(self) -> None:
        cr = self.pending("night")
        out = self.approve(cr, "m1", now=NIGHT, context=fresh(local_time="12:00"))
        self.assertEqual(out.states, ("APPROVED", "SCHEDULED", "ON_HOLD"))
        self.assertEqual(self.status(cr), "ON_HOLD")
        self.assertEqual(self.locks(cr), 1)
        steps = self.steps(cr)
        self.assertEqual(steps[f"approval:{cr}:on_hold"], ("SCHEDULED", "ON_HOLD"))
        decision = self.admin_one("SELECT decision FROM meta_policy_evaluations WHERE id = %s", out.evaluation_id)[0]
        self.assertTrue(decision.endswith(";ON_HOLD"))

    def test_policy_deny_keeps_pending_and_evaluation(self) -> None:
        cr = self.pending("deny")
        with self.assertRaises(ApprovalBlockedByPolicy) as caught:
            self.approve(cr, "m1", context=fresh(data_age_minutes=99))
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        self.assertEqual(self.approvals(cr), [])
        self.assertEqual(self.admin_one("SELECT decision, stage FROM meta_policy_evaluations WHERE id = %s", caught.exception.evaluation_id),
                         ("DENY(E_STALE_DATA)", "approve"))
        self.assertEqual(self.locks(cr), 1)

    def test_terminal_states_release_locks(self) -> None:
        rejected = self.pending("rej", risk="R3")
        reject_change_request(self.repo(), tenant_id=TENANT_A, cr_id=rejected, actor_id=self.user("p1"), reason="sai",
                              environ=ENV, now=DAY)
        cancelled = self.pending("can")
        cancel_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cancelled, actor_id=self.user("a1"), environ=ENV)
        expired = self.pending("exp")
        with self.assertRaises(ApprovalSlaExpired):
            self.approve(expired, "m1", now=self.entered_at(expired) + timedelta(hours=4))
        self.assertEqual([self.status(c) for c in (rejected, cancelled, expired)], ["REJECTED", "CANCELLED", "EXPIRED"])
        self.assertEqual([self.locks(c) for c in (rejected, cancelled, expired)], [0, 0, 0])
        self.assertEqual(self.approvals(rejected), [(self.user("p1"), "approver", "reject", "sai")])
        self.assertEqual((self.approvals(cancelled), self.approvals(expired)), ([], []))
        self.assertEqual(self.steps(expired)[f"sla:expire:{expired}"], ("PENDING_APPROVAL", "EXPIRED"))

    def test_sla_with_injected_clock_and_idempotent_expiry(self) -> None:
        early = self.pending("sla-early")
        start = self.entered_at(early)
        out = reject_change_request(self.repo(), tenant_id=TENANT_A, cr_id=early, actor_id=self.user("m1"), reason="r",
                                    environ=ENV, now=start + timedelta(hours=4) - timedelta(seconds=1))
        self.assertEqual(out.states, ("REJECTED",))
        r3 = self.pending("sla-r3", risk="R3")
        due = self.entered_at(r3) + timedelta(hours=24)
        before = expire_overdue_approvals(self.repo(), tenant_id=TENANT_A, now=due - timedelta(seconds=1), environ=ENV)
        self.assertNotIn(r3, [r.change_request.id for r in before])
        first = expire_overdue_approvals(self.repo(), tenant_id=TENANT_A, now=due, environ=ENV)
        self.assertIn(r3, [r.change_request.id for r in first])
        again = expire_overdue_approvals(self.repo(), tenant_id=TENANT_A, now=due, environ=ENV)
        self.assertEqual(again, [])
        self.assertEqual((self.status(r3), self.locks(r3)), ("EXPIRED", 0))
        look = recently_expired_identical(self.repo(), tenant_id=TENANT_A, object_level="adset",
                                          object_id=self.key("obj-sla-r3"), action="decrease_budget", new_value=95)
        self.assertEqual(look["cr_ids"], [r3])
        later = recently_expired_identical(self.repo(), tenant_id=TENANT_A, object_level="adset",
                                           object_id=self.key("obj-sla-r3"), action="decrease_budget", new_value=95,
                                           now=datetime.now(timezone.utc) + timedelta(hours=25))
        self.assertFalse(later["blocked"])

    def test_edit_and_approve_in_place(self) -> None:
        cr = self.pending("edit", risk="R3")
        self.approve(cr, "m1")
        out = edit_and_approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("p1"),
                                              edits={"new_value": 90}, action=dict(DEC, pct=10, object_id="x"),
                                              context=fresh(), now=DAY, environ=ENV)
        self.assertEqual((out.states, out.missing_steps), (("PENDING_APPROVAL",), (("media_buyer",),)))
        new_value, meta = self.admin_one("SELECT new_value, meta_response FROM campaign_write_requests WHERE id = %s", cr)
        self.assertEqual(new_value, {"value": 90})
        self.assertEqual(meta["cr_edits"][0]["by"], self.user("p1"))
        self.assertEqual(self.admin_one("SELECT new_value FROM change_request_items WHERE cr_id = %s", cr)[0], 90)
        self.assertEqual(self.code(lambda: self.approve(cr, "m1")), "duplicate_approval")
        self.assertEqual(self.approve(cr, "m2").states, ("APPROVED", "SCHEDULED"))

    def test_concurrent_final_r4_signature_transitions_once(self) -> None:
        cr = self.pending("race", risk="R4")
        self.approve(cr, "p1")
        barrier = threading.Barrier(2)
        results: dict[str, Any] = {}

        def sign(who: str) -> None:
            barrier.wait()
            try:
                results[who] = self.approve(cr, who).states
            except ChangeRequestError as exc:
                results[who] = exc.code

        threads = [threading.Thread(target=sign, args=(who,)) for who in ("a1", "a2")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)
        self.assertEqual(sorted(map(str, results.values())), sorted([str(("APPROVED", "SCHEDULED")), "status_conflict"]))
        self.assertEqual(self.status(cr), "SCHEDULED")
        self.assertEqual(len(self.approvals(cr)), 2)
        self.assertEqual(sum(1 for k in self.steps(cr) if k == f"approval:{cr}:approved"), 1)


class TestApprovalsTable(_D6Case):
    def signed_cr(self, name: str) -> str:
        cr = self.pending(name)
        self.approve(cr, "m1")
        return cr

    def test_append_only_trigger_blocks_update_delete_truncate(self) -> None:
        cr = self.signed_cr("ao")
        for sql in ("UPDATE change_request_approvals SET comment = 'x' WHERE cr_id = %s",
                    "DELETE FROM change_request_approvals WHERE cr_id = %s"):
            with self.subTest(sql=sql), self.assertRaises(self.errors.RaiseException) as caught:
                with self.admin.cursor() as cur:
                    cur.execute(sql, (cr,))
            self.assertIn("change_request_approvals_append_only", str(caught.exception))
        with self.assertRaises(self.errors.RaiseException):
            with self.admin.cursor() as cur:
                cur.execute("TRUNCATE change_request_approvals")
        self.assertEqual(len(self.approvals(cr)), 1)

    def test_unique_check_and_tenant_isolation(self) -> None:
        cr = self.signed_cr("uq")
        conn = _connect(self.url, autocommit=False, user=APP_ROLE)
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                with self.assertRaises(self.errors.UniqueViolation):
                    cur.execute("INSERT INTO change_request_approvals (id, tenant_id, cr_id, approver_id, role, decision) "
                                "VALUES (%s, %s, %s, %s, 'media_buyer', 'approve')",
                                (str(uuid.uuid4()), TENANT_A, cr, self.user("m1")))
            conn.rollback()
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                with self.assertRaises(self.errors.CheckViolation):
                    cur.execute("INSERT INTO change_request_approvals (id, tenant_id, cr_id, approver_id, role, decision) "
                                "VALUES (%s, %s, %s, 'zz', 'media_buyer', 'maybe')", (str(uuid.uuid4()), TENANT_A, cr))
            conn.rollback()
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT COUNT(*) FROM change_request_approvals WHERE cr_id = %s", (cr,))
                self.assertEqual(cur.fetchone()[0], 0)
                with self.assertRaises(self.errors.InsufficientPrivilege):
                    cur.execute("INSERT INTO change_request_approvals (id, tenant_id, cr_id, approver_id, role, decision) "
                                "VALUES (%s, %s, %s, 'zz', 'approver', 'approve')", (str(uuid.uuid4()), TENANT_A, cr))
            conn.rollback()
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                cur.execute("SELECT COUNT(*) FROM tenant_role_assignments WHERE tenant_id = %s", (TENANT_B,))
                self.assertGreater(cur.fetchone()[0], 0, "C4 policy: app.tenant_id alone still shows tenant B roles")
                cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', true)")
                cur.execute("SELECT COUNT(*) FROM tenant_role_assignments WHERE tenant_id = %s", (TENANT_B,))
                self.assertEqual(cur.fetchone()[0], 0)
            conn.rollback()
        finally:
            conn.close()


class TestSchemaAndRoles(_D6Case):
    def test_approvals_rls_and_triggers_unchanged_no_bypassrls(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("""SELECT c.relrowsecurity, c.relforcerowsecurity, p.policyname, p.qual, p.with_check
                           FROM pg_class c JOIN pg_policies p ON p.tablename = c.relname
                           WHERE c.relname = 'change_request_approvals' AND c.relkind = 'r'""")
            rows = cur.fetchall()
            self.assertEqual(rows, [(True, True, "ptt_meta_tenant_change_request_approvals", STRICT_QUAL, STRICT_QUAL)])
            cur.execute("""SELECT tgname FROM pg_trigger WHERE tgrelid = 'change_request_approvals'::regclass
                           AND NOT tgisinternal AND tgenabled = 'O' ORDER BY tgname""")
            self.assertEqual([r[0] for r in cur.fetchall()],
                             ["ptt_meta_cr_approvals_block", "ptt_meta_cr_approvals_block_truncate"])
            cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            self.assertEqual(cur.fetchone(), (False, False))
            cur.execute("SELECT rolname FROM pg_roles WHERE rolbypassrls AND NOT rolsuper")
            self.assertEqual(cur.fetchall(), [])

    def test_schema_unchanged_by_d6_code(self) -> None:
        after = [s for s in _snapshot(self.admin) if not s.startswith("rows|")]
        self.assertEqual(self.schema_before, after)


if __name__ == "__main__":
    unittest.main()
