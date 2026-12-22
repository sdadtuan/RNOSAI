"""GĐ3 D14 on Postgres: the small items from the D13 review (A1 decrypt log with gateway.decrypt, A3 the portal-only
flag on the Python side, A4 settled rollback CRs left out of the rollback pass) and A6, the Postgres store for
meta_recommendations (per-tenant job, legacy RLS, idempotency, decided rows never overwritten, GET read only).

Runs only when PTT_META_GD3_D14_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, prepared like D13 (project migrations, seed-old-crs.sql, D1, D2, D3). Application queries run as
the D10 application role (LOGIN NOSUPERUSER NOBYPASSRLS). Meta is MetaWriteMock only; no key, no token, no network,
no model.
"""
from __future__ import annotations

import json
import os
import unittest
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Iterator
from unittest import mock as umock

import tests.test_meta_agent_gd3_d10_db as d10
import tests.test_meta_agent_gd3_d13_db as d13
from ptt_meta.audit_log import PgAuditSink
from ptt_meta.audit_stub import AuditEvent, get_audit_sink, record_audit, set_audit_sink
from ptt_meta.change_requests import ChangeItem, create_change_request
from ptt_meta.cr_api import Deps, Identity, dispatch
from ptt_meta.cr_approvals import approve_change_request
from ptt_meta.cr_rollback import PASS_STATES, _rollback_pages, request_rollback, run_rollback_pass
from ptt_meta.cr_server_inputs import merge_cr_meta_response
from ptt_meta.cr_verify import MockReader
from ptt_meta.executor import execute_change_request
from ptt_meta.recommendation_pg_store import PostgresRecommendationStore
from ptt_meta.recommendations import Recommendation, RecommendationError, expires_at
from ptt_meta.write_gateway import WriteQuotaGate
from tests.test_meta_agent_gd3_d8_db import fresh

ROOT = d10.ROOT
TENANT_A, TENANT_B, CLIENT_A = d10.TENANT_A, d10.TENANT_B, d10.CLIENT_A
APP_ROLE = d10.APP_ROLE
API_ENV = d13.API_ENV
REC_ENV = {"PTT_META_ROAS_ENABLED": "1", "PTT_META_AGENT_RECOMMENDATIONS_ENABLED": "1"}
NEST_LIST_SQL = ("SELECT r.id, r.status, r.action FROM meta_recommendations r "
                 "LEFT JOIN clients c ON c.id = r.client_id AND c.tenant_id = r.tenant_id "
                 "WHERE r.tenant_id = %s::uuid ORDER BY r.created_at DESC")


class TestNoD14Migration(unittest.TestCase):
    def test_no_gd3_d14_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d14" in n or "gd3_d14" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D14_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D14_TEST_DATABASE_URL is not set")
    with umock.patch.dict(os.environ, {"PTT_META_GD3_D13_TEST_DATABASE_URL": url}):
        return d13._require_safe_url()


class _D14Case(d13._D13Case):
    @classmethod
    def setUpClass(cls) -> None:
        url = _require_safe_url()
        with umock.patch.dict(os.environ, {"PTT_META_GD3_D13_TEST_DATABASE_URL": url}):
            super().setUpClass()
        with cls.admin.cursor() as cur:
            cur.execute(f"GRANT SELECT, INSERT ON meta_recommendations TO {APP_ROLE}")

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute(f"REVOKE INSERT ON meta_recommendations FROM {APP_ROLE}")
        super().tearDownClass()


class TestDecryptLogD14(_D14Case):
    def test_decrypt_log_has_both_events_of_the_tenant_only(self) -> None:
        """A1: tokens/decrypt-log returns token_vault.decrypt and gateway.decrypt; gd3-audit filters gateway.decrypt."""
        ref = self.key("act-dec")
        previous = get_audit_sink()
        set_audit_sink(PgAuditSink())
        self.addCleanup(set_audit_sink, previous)
        env = {**d13.AUDIT_ENV, "DATABASE_URL": d13._as_app(self.url)}
        with umock.patch.dict(os.environ, env):
            for tenant in (TENANT_A, TENANT_B):
                for action in ("token_vault.decrypt", "gateway.decrypt"):
                    record_audit(AuditEvent(action=action, actor="meta_gateway", object_ref=ref, tenant_id=tenant,
                                            after={"purpose": "write", "result": "present", "key_id": "k-test",
                                                   "access_token": "EAAB-should-never-show"}))
            status, body = self.api("GET", "/tokens/decrypt-log", query={"object_ref": ref})
            filtered = self.api("GET", "/audit", query={"action": "gateway.decrypt", "object_ref": ref})[1]
            bad = self.api("GET", "/audit", query={"action": "Gateway.Decrypt"})
            other = self.api("GET", "/tokens/decrypt-log", actor="b1", tenant=TENANT_B, query={"object_ref": ref})[1]
        self.assertEqual(status, 200, body)
        self.assertEqual(sorted(r["action"] for r in body["rows"]), ["gateway.decrypt", "token_vault.decrypt"])
        self.assertEqual([r["action"] for r in filtered["rows"]], ["gateway.decrypt"])
        self.assertEqual(bad, (400, {"error": "action_invalid"}))
        self.assertEqual(len(other["rows"]), 2)
        self.assertNotIn("EAAB-should-never-show", json.dumps(body))
        self.assertNotIn("access_token", json.dumps(filtered))


class TestPortalOnlyFlagD14(_D14Case):
    def test_portal_flag_alone_keeps_staff_routes_disabled(self) -> None:
        """A3 (Python side): only the portal flag on → staff routes 404 by their own flags, portal needs CR_CORE too."""
        env = {"PTT_META_AGENT_PORTAL_SUMMARY_ENABLED": "1"}
        empty = Deps(repo=None, environ=env)
        for path in ("/change-requests", "/kill-switches", "/tokens", "/breakers"):
            status, body = self.api("GET", path, deps=empty)
            self.assertEqual((status, body["error"].endswith("_disabled")), (404, True), path)
        who = Identity(tenant=TENANT_A, actor="portal:x", kind="client", client=CLIENT_A, request_id="d14-portal-0001")
        self.assertEqual(dispatch(empty, who, "GET", "/portal/changes", {}, b""), (404, {"error": "gd3_cr_disabled"}))
        status, body = dispatch(self.deps({**env, "PTT_META_AGENT_CR_CORE_ENABLED": "1"}), who, "GET",
                                "/portal/changes", {}, b"")
        self.assertEqual(status, 200, body)


class TestRollbackPassSettledD14(_D14Case):
    monitoring = d13.TestReviewD10OnPostgres.monitoring

    def limited_gate(self) -> WriteQuotaGate:
        return WriteQuotaGate(mock=self.mock, clock=self.clock, environ=d10.ENV, default_access_tier="limited")

    def rollback_of(self, parent: str) -> str:
        rb = request_rollback(self.repo(), tenant_id=TENANT_A, cr_id=parent, actor_id=self.user("creator"),
                              reader=MockReader(self.mock), fresh_facts=fresh(), environ=d10.ENV,
                              now=self.clock()).rollback_cr_id
        for signer in ("p1", "m1", "a1"):
            if self.status(rb) != "PENDING_APPROVAL":
                break
            try:
                approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=rb, actor_id=self.user(signer),
                                       action={}, context=fresh(), environ=d10.ENV, now=self.clock(),
                                       stores={"write_gate": self.limited_gate()})
            except d10.CrApprovalError:
                continue
        self.assertEqual(self.status(rb), "SCHEDULED")
        return rb

    def plain(self, name: str) -> str:
        return create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by="c1", source="agent",
            idempotency_key=self.key(name), items=[ChangeItem("adset", self.oid(name), 100, 95)],
            action="decrease_budget", account_timezone=d10.HCM, ad_account_id=self.key("act-a1"), environ=d10.CR_ONLY,
        ).change_request.id

    def test_settled_rollbacks_are_not_scanned_again(self) -> None:
        """A4: settled FAILED/CANCELLED/EXPIRED/DRAFT rollback CRs are left out; SUCCESS (to verify) and a due
        SCHEDULED one still run; one still to settle is settled once; a second pass changes nothing."""
        due_parent, done_parent, settle_parent = self.monitoring("d14-due"), self.monitoring("d14-ok"), \
            self.monitoring("d14-settle")
        due = self.rollback_of(due_parent)
        to_verify = self.rollback_of(done_parent)
        self.clock.advance(minutes=16)
        self.assertEqual(execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=to_verify, gate=self.limited_gate(),
                                                fresh_facts=fresh(), environ=d10.ENV, now=self.clock()).status,
                         "SUCCESS")
        closed_parent = self.plain("d14-closed-parent")
        settled = [self.plain(f"d14-settled-{s}") for s in ("FAILED", "CANCELLED", "EXPIRED", "DRAFT")]
        pending_settle = self.plain("d14-pending-settle")
        for cr, status in zip(settled, ("FAILED", "CANCELLED", "EXPIRED", "DRAFT")):
            self.exec("UPDATE campaign_write_requests SET source = 'rollback', parent_cr_id = %s, status = %s "
                      "WHERE id = %s", closed_parent, status, cr)
        self.exec("UPDATE campaign_write_requests SET status = 'CANCELLED' WHERE id = %s", closed_parent)
        self.exec("UPDATE campaign_write_requests SET source = 'rollback', parent_cr_id = %s, status = 'FAILED', "
                  "execution_error = 'test_failed' WHERE id = %s", settle_parent, pending_settle)
        with self.repo().unit(TENANT_A) as unit:
            merge_cr_meta_response(unit.cur, tenant_id=TENANT_A, cr_id=settle_parent,
                                   patch={"rollback": {"cr_id": pending_settle}})
        try:
            flat = [c for page in _rollback_pages(self.repo(), TENANT_A, PASS_STATES, 2) for c in page]
            self.assertFalse(set(settled) & set(flat))
            self.assertTrue({due, to_verify, pending_settle} <= set(flat))
            out = run_rollback_pass(self.repo(), tenant_id=TENANT_A, gate=self.limited_gate(), reader=MockReader(self.mock),
                                    fresh_facts=fresh(), environ=d10.ENV, now=self.clock(), limit=2)
            self.assertIn(due, [r.cr_id for r in out.results])
            self.assertIn(to_verify, [r.cr_id for r in out.results])
            self.assertEqual(out.settled, [(pending_settle, "failed")])
            self.assertFalse(set(settled) & {r.cr_id for r in out.results})
            self.assertNotIn(self.status(due), ("SCHEDULED", "QUEUED"))
            self.assertNotEqual(self.status(to_verify), "SUCCESS")
            after = {cr: self.status(cr) for cr in (due, to_verify, pending_settle, *settled)}
            again = run_rollback_pass(self.repo(), tenant_id=TENANT_A, gate=self.limited_gate(),
                                      reader=MockReader(self.mock), fresh_facts=fresh(), environ=d10.ENV,
                                      now=self.clock(), limit=2)
            self.assertEqual((again.settled, again.cancelled, again.errors), ([], [], []))
            self.assertFalse({due, to_verify, pending_settle, *settled} & {r.cr_id for r in again.results})
            self.assertEqual({cr: self.status(cr) for cr in after}, after)
            self.assertEqual(_rollback_pages(self.repo(), TENANT_B, PASS_STATES, 2), [])
        finally:
            self.exec("UPDATE campaign_write_requests SET status = 'CANCELLED' WHERE id = ANY(%s::uuid[])",
                      [*settled, pending_settle])


def _rec(tenant: str, key: str, **over: Any) -> Recommendation:
    row = dict(tenant_id=tenant, client_id=CLIENT_A, ad_account_id="act_d14", type="budget", object_id=f"obj-{key}",
               action={"old": 1, "new": 2}, reason="r", evidence={"e": 1}, expected_impact={"i": 1},
               confidence="thấp", measurement_method="m", risk_level="chua_cau_hinh", playbook_code="",
               status="chờ duyệt", expires_at=expires_at(datetime.now(timezone.utc)), idempotency_key=key,
               data_fingerprint="fp", weak_label=None)
    row.update(over)
    return Recommendation(**row)


class TestRecommendationPgStoreD14(_D14Case):
    def count(self, tenant: str) -> int:
        return self.one("SELECT COUNT(*) FROM meta_recommendations WHERE tenant_id = %s", tenant)[0]

    def run_job(self, camps: tuple[str, str], env: dict[str, str] = REC_ENV) -> Any:
        from ptt_meta import budget_recommend
        from ptt_meta.budget_recommend_job import run_budget_recommendations_to_postgres

        source = [{"external_campaign_id": c, "current_daily_spend_vnd": 1000, "suggested_daily_budget_vnd": 99000,
                   "recommendation_type": "increase", "change_pct": 10, "rationale": "r", "client_id": CLIENT_A}
                  for c in camps]
        conn = self.app_conn()

        @contextmanager
        def connection() -> Iterator[Any]:
            yield conn

        with umock.patch.dict(os.environ, env), umock.patch.object(budget_recommend, "pg_connection", connection), \
                umock.patch.object(budget_recommend, "_recommendations", return_value=source):
            out = run_budget_recommendations_to_postgres(self.app_connect(), tenants=[TENANT_A, TENANT_B])
        conn.rollback()
        return out

    def test_job_saves_per_tenant_idempotent_and_never_overwrites(self) -> None:
        """A6: rows of A with action.old from A's snapshot, B isolated (RLS + SQL filter), re-run adds nothing, a
        decided row stays decided, flag off writes nothing, the Nest list query reads the rows."""
        camp_a, camp_b = self.key("rec-camp-a"), self.key("rec-camp-b")
        for tenant, external_id, budget in ((TENANT_A, camp_a, "90000"), (TENANT_B, camp_b, "50000")):
            self.exec("INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body) VALUES (%s, %s, %s, %s)",
                      str(uuid.uuid4()), tenant, external_id, json.dumps({"daily_budget": budget}))
        before = (self.count(TENANT_A), self.count(TENANT_B))
        off = self.run_job((camp_a, camp_b), env={"PTT_META_ROAS_ENABLED": "1"})
        self.assertEqual(off.skipped, "recommendations_disabled")
        self.assertEqual((self.count(TENANT_A), self.count(TENANT_B)), before)

        out = self.run_job((camp_a, camp_b))
        self.assertEqual(out.errors, [])
        self.assertEqual((out.published[TENANT_A], out.published[TENANT_B]), (2, 2))
        store_a, store_b = PostgresRecommendationStore(self.app_connect(), TENANT_A), \
            PostgresRecommendationStore(self.app_connect(), TENANT_B)
        olds_a = {r.action.get("external_campaign_id") or r.object_id: r.action["old"] for r in store_a.list_for(TENANT_A)
                  if r.object_id in (camp_a, camp_b) or r.action.get("external_campaign_id") in (camp_a, camp_b)}
        self.assertIn(90000, olds_a.values())
        self.assertNotIn(50000, olds_a.values())
        self.assertTrue(all(r.tenant_id == TENANT_B for r in store_b.list_for(TENANT_B)))
        ids_a = {r.id for r in store_a.list_for(TENANT_A)}
        self.assertFalse(ids_a & {r.id for r in store_b.list_for(TENANT_B)})

        conn, cur = self.tenant_b_cursor()
        cur.execute("SELECT COUNT(*) FROM meta_recommendations WHERE tenant_id = %s", (TENANT_A,))
        self.assertEqual(cur.fetchone()[0], 0)
        conn.rollback()

        decided = sorted(ids_a)[0]
        self.exec("UPDATE meta_recommendations SET status = 'từ chối' WHERE id = %s", decided)
        again = self.run_job((camp_a, camp_b))
        self.assertEqual((again.published[TENANT_A], again.published[TENANT_B]), (0, 0))
        self.assertEqual(self.one("SELECT status FROM meta_recommendations WHERE id = %s", decided)[0], "từ chối")

        conn = self.app_conn()
        with conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)",
                        (TENANT_A,))
            cur.execute(NEST_LIST_SQL, (TENANT_A,))
            listed = {str(r[0]) for r in cur.fetchall()}
        conn.rollback()
        self.assertTrue(ids_a <= listed)

    def test_store_guards(self) -> None:
        """A6: tenant mismatch refused, a CHECK violation is reported (nothing fixed up), put never overwrites."""
        store = PostgresRecommendationStore(self.app_connect(), TENANT_A)
        with self.assertRaises(RecommendationError) as wrong:
            store.put(_rec(TENANT_B, self.key("rec-wrong")))
        self.assertEqual(wrong.exception.code, "tenant_mismatch")
        with self.assertRaises(RecommendationError) as bad:
            store.put(_rec(TENANT_A, self.key("rec-bad"), confidence="rất cao"))
        self.assertTrue(bad.exception.code.startswith("check_violation:"), bad.exception.code)
        self.assertIsNone(store.get(TENANT_A, self.key("rec-bad")))
        first = _rec(TENANT_A, self.key("rec-once"))
        store.put(first)
        store.put(_rec(TENANT_A, self.key("rec-once"), reason="changed", status="hoãn"))
        kept = store.get(TENANT_A, self.key("rec-once"))
        self.assertEqual((kept.id, kept.reason, kept.status), (first.id, "r", "chờ duyệt"))
        self.assertEqual(store.by_id(TENANT_A, first.id).idempotency_key, self.key("rec-once"))
        self.assertIsNone(PostgresRecommendationStore(self.app_connect(), TENANT_B).by_id(TENANT_B, first.id))

    def test_strict_rls_without_context_shows_nothing(self) -> None:
        """S2-4: meta_recommendations has the strict GĐ3 policy. Without app.tenant_id the application role sees no
        row, even with app.meta_tenant_rls off; the store sets the tenant context, so its own rows stay readable."""
        PostgresRecommendationStore(self.app_connect(), TENANT_A).put(_rec(TENANT_A, self.key("rec-rls")))
        count = "SELECT COUNT(*) FROM meta_recommendations WHERE idempotency_key = %s"
        conn = self.app_conn()
        with conn.cursor() as cur:
            cur.execute(count, (self.key("rec-rls"),))
            self.assertEqual(cur.fetchone()[0], 0)
            cur.execute("SELECT set_config('app.meta_tenant_rls', 'off', true)")
            cur.execute(count, (self.key("rec-rls"),))
            self.assertEqual(cur.fetchone()[0], 0)
        conn.rollback()
        conn, cur = self.tenant_b_cursor()
        cur.execute(count, (self.key("rec-rls"),))
        self.assertEqual(cur.fetchone()[0], 0)
        conn.rollback()
        store = PostgresRecommendationStore(self.app_connect(), TENANT_A)
        self.assertEqual(store.get(TENANT_A, self.key("rec-rls")).idempotency_key, self.key("rec-rls"))

    def test_get_path_still_writes_nothing(self) -> None:
        """GET budget-recommendations (store=None) stays read only."""
        from ptt_meta import budget_recommend
        from ptt_meta.tenant_scope import tenant_context

        conn = self.app_conn()

        @contextmanager
        def connection() -> Iterator[Any]:
            yield conn

        before = self.write_counts()
        source = [{"external_campaign_id": "x", "current_daily_spend_vnd": 1, "suggested_daily_budget_vnd": 2,
                   "recommendation_type": "increase", "change_pct": 10, "rationale": "r", "client_id": CLIENT_A}]
        with umock.patch.dict(os.environ, REC_ENV), umock.patch.object(budget_recommend, "pg_connection", connection), \
                umock.patch.object(budget_recommend, "_recommendations", return_value=source), tenant_context(TENANT_A):
            payload = budget_recommend.fetch_budget_recommendations(client_id=CLIENT_A)
        conn.rollback()
        self.assertEqual(payload["read_only"], True)
        self.assertEqual(self.write_counts(), before)


class TestSchemaAndRolesD14(_D14Case):
    def test_no_bypassrls_and_schema_unchanged(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            self.assertEqual(cur.fetchone(), (False, False))
            cur.execute("SELECT rolname FROM pg_roles WHERE rolbypassrls AND NOT rolsuper")
            self.assertEqual(cur.fetchall(), [])
            cur.execute("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'meta_recommendations'")
            self.assertEqual(cur.fetchone(), (True, True))
        after = [s for s in d13._snapshot(self.admin) if not s.startswith("rows|")]
        self.assertEqual(self.schema_before, after)


if __name__ == "__main__":
    unittest.main()
