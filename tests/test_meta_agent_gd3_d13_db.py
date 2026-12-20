"""GĐ3 D13 on Postgres: the review-D10 fixes (rollback pass pages, per-tenant budget job, breaker demotion written
once), the internal GĐ3 API on the application role (same answer as the direct D6 call, tenant B blocked, request id
on the B4 audit chain which stays valid, notification_outbox rows with their dedupe key), and proof that D13 adds no
migration and leaves the schema and RLS unchanged.

Runs only when PTT_META_GD3_D13_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, prepared like D10 (project migrations, seed-old-crs.sql, D1, D2, D3). Application queries
connect as the D10 application role (LOGIN NOSUPERUSER NOBYPASSRLS) with a few extra grants for this file. Meta is
MetaWriteMock only; no key, no token, no network, no model, nothing is sent (the outbox is only written).
"""
from __future__ import annotations

import json
import os
import unittest
import uuid
from contextlib import contextmanager
from datetime import timedelta
from typing import Any, Iterator
from unittest import mock as umock
from urllib.parse import urlparse, urlunparse

import tests.test_meta_agent_gd3_d10_db as d10
from ptt_meta.audit_log import PgAuditSink, verify_audit_chain
from ptt_meta.audit_stub import get_audit_sink, set_audit_sink
from ptt_meta.autonomy_promotion import KIND_DEMOTED, ledger_records
from ptt_meta.change_requests import ChangeItem, create_change_request
from ptt_meta.circuit_breakers import open_breaker
from ptt_meta.cr_api import Deps, Identity, build_deps, dispatch
from ptt_meta.cr_approvals import approve_change_request
from ptt_meta.cr_rollback import _rollback_pages, request_rollback, run_rollback_pass
from ptt_meta.cr_verify import MockReader
from ptt_meta.gd3_notify import Notice, emit, run_notification_pass
from ptt_meta.kill_switches import activate_kill_switch, deactivate_kill_switch
from ptt_meta.write_gateway import WriteQuotaGate
from tests.test_meta_agent_gd3_d3_db import _snapshot
from tests.test_meta_agent_gd3_d8_db import fresh

ROOT = d10.ROOT
TENANT_A, TENANT_B, CLIENT_A = d10.TENANT_A, d10.TENANT_B, d10.CLIENT_A
APP_ROLE = d10.APP_ROLE
EXTRA_INSERT = ("meta_agent_audit_log", "notification_outbox")
EXTRA_RO = ("meta_kill_switches",)
DISPATCH = {"PTT_META_AGENT_ALERT_DISPATCH_ENABLED": "1"}
API_ENV = {**d10.ENV_L2, **DISPATCH, "PTT_META_AGENT_TOKEN_ROTATION_ENABLED": "1"}
AUDIT_ENV = {"PTT_META_AGENT_AUDIT_LOG_ENABLED": "1", "PTT_META_AGENT_TENANT_RLS_ENABLED": "1"}
CLOSED_NOISE = 401  # more than the old fixed LIMIT 400 of the rollback pass
PORTAL_ENV = {**API_ENV, "PTT_META_AGENT_PORTAL_SUMMARY_ENABLED": "1"}


class TestNoD13Migration(unittest.TestCase):
    def test_no_gd3_d13_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d13" in n or "gd3_d13" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D13_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D13_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


def _as_app(url: str) -> str:
    parsed = urlparse(url)
    host = parsed.hostname or "127.0.0.1"
    return urlunparse(parsed._replace(netloc=f"{APP_ROLE}@{host}:{parsed.port}"))


class _D13Case(d10._D10Case):
    @classmethod
    def setUpClass(cls) -> None:
        url = _require_safe_url()
        with umock.patch.dict(os.environ, {"PTT_META_GD3_D10_TEST_DATABASE_URL": url}):
            super().setUpClass()
        with cls.admin.cursor() as cur:
            cur.execute(f"GRANT SELECT, INSERT ON {', '.join(EXTRA_INSERT)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT ON {', '.join(EXTRA_RO)} TO {APP_ROLE}")
            # Deployment step written in the D3 migration header (the function is REVOKEd FROM PUBLIC).
            cur.execute(f"GRANT EXECUTE ON FUNCTION public.ptt_meta_k0_active() TO {APP_ROLE}")
            for tenant, name, role in ((TENANT_A, "x1", "account_manager"), (TENANT_B, "b1", "approver")):
                cur.execute("INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                            (str(uuid.uuid4()), tenant, cls.user(name), role))

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute(f"REVOKE ALL ON {', '.join(EXTRA_INSERT + EXTRA_RO)} FROM {APP_ROLE}")
            cur.execute(f"REVOKE EXECUTE ON FUNCTION public.ptt_meta_k0_active() FROM {APP_ROLE}")
        super().tearDownClass()

    def deps(self, env: dict[str, str] = API_ENV) -> Deps:
        return Deps(repo=self.repo(), environ=env, kill_store=self.ks, breaker_store=self.cb,
                    connect=self.app_connect(), write_gate=self.gate, reader=MockReader(self.mock),
                    facts=lambda _row: fresh(), clock=self.clock)

    def api(self, method: str, path: str, body: Any = None, *, actor: str = "p1", tenant: str = TENANT_A,
            rid: str | None = None, env: dict[str, str] = API_ENV, deps: Deps | None = None,
            query: dict[str, str] | None = None) -> tuple[int, dict[str, Any]]:
        who = Identity(tenant=tenant, actor=self.user(actor), kind="staff",
                       request_id=rid or f"d13-{uuid.uuid4().hex[:16]}")
        raw = json.dumps(body).encode() if body is not None else b""
        return dispatch(deps or self.deps(env), who, method, path, query or {}, raw)

    def pending(self, acct: str, name: str) -> str:
        cr = self.agent_cr(acct, name, env=d10.ENV)
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        return cr

    def write_counts(self) -> dict[str, int]:
        counts = {}
        for table in ("meta_recommendations", "campaign_write_requests", "meta_agent_audit_log", "notification_outbox",
                      "meta_policies"):
            if self.one("SELECT to_regclass(%s)", f"public.{table}")[0] is not None:
                counts[table] = self.one(f"SELECT COUNT(*) FROM {table}")[0]
        return counts

    def outbox(self, group_key: str) -> list[tuple[str, str]]:
        with self.admin.cursor() as cur:
            cur.execute("SELECT channel, recipient FROM notification_outbox WHERE tenant_id = %s AND group_key = %s "
                        "ORDER BY channel, recipient", (TENANT_A, group_key))
            return cur.fetchall()


class TestReviewD10OnPostgres(_D13Case):
    def monitoring(self, name: str) -> str:
        acct = self.key("act-a1")
        oid = self.oid(name)
        self.mock.seed(oid, acct, daily_budget=100)
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("creator"), source="agent",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, 100, 95)], action="decrease_budget",
            account_timezone=d10.HCM, ad_account_id=acct, currency="VND", environ=d10.CR_ONLY,
        ).change_request.id
        current = "DRAFT"
        for target in ("POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED"):
            d10.transition_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, from_state=current,
                                          to_state=target, idempotency_key=f"t:{target}", environ=d10.CR_ONLY)
            current = target
        gate = WriteQuotaGate(mock=self.mock, clock=self.clock, environ=d10.ENV, default_access_tier="limited")
        self.assertEqual(d10.execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, gate=gate,
                                                    fresh_facts=fresh(), environ=d10.ENV, now=self.clock()).status,
                         "SUCCESS")
        self.assertEqual(d10.verify_after_write(self.repo(), tenant_id=TENANT_A, cr_id=cr, reader=MockReader(self.mock),
                                                environ=d10.ENV, now=self.clock()).status, "MONITORING")
        self.clock.advance(minutes=1)
        return cr

    def test_a1_rollback_pass_pages_rollback_crs_only(self) -> None:
        gate = WriteQuotaGate(mock=self.mock, clock=self.clock, environ=d10.ENV, default_access_tier="limited")
        cr = self.monitoring("a1")
        rb = request_rollback(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("creator"),
                              reader=MockReader(self.mock), fresh_facts=fresh(), environ=d10.ENV,
                              now=self.clock()).rollback_cr_id
        for signer in ("p1", "m1", "a1"):
            if self.status(rb) != "PENDING_APPROVAL":
                break
            try:
                approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=rb, actor_id=self.user(signer), action={},
                                       context=fresh(), environ=d10.ENV, now=self.clock(), stores={"write_gate": gate})
            except d10.CrApprovalError:
                continue
        self.assertEqual(self.status(rb), "SCHEDULED")
        noise = []
        for i in range(CLOSED_NOISE):
            noise.append(create_change_request(
                self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by="c1", source="agent",
                idempotency_key=self.key(f"noise-{i}"), items=[ChangeItem("adset", self.oid(f"noise-{i}"), 100, 95)],
                action="decrease_budget", account_timezone=d10.HCM, ad_account_id=self.key("act-a1"),
                environ=d10.CR_ONLY,
            ).change_request.id)
        try:
            self.exec("UPDATE campaign_write_requests SET status = 'CANCELLED', created_at = %s "
                      "WHERE id = ANY(%s::uuid[])", d10.DAY - timedelta(days=3), noise)
            pages = _rollback_pages(self.repo(), TENANT_A, ("SCHEDULED", "QUEUED"), 1)
            flat = [c for page in pages for c in page]
            self.assertIn(rb, flat)
            self.assertFalse(set(noise) & set(flat))
            self.assertEqual(len(flat), len(set(flat)))
            self.assertEqual(_rollback_pages(self.repo(), TENANT_B, ("SCHEDULED", "QUEUED"), 1), [])
            self.clock.advance(minutes=16)
            out = run_rollback_pass(self.repo(), tenant_id=TENANT_A, gate=gate, reader=MockReader(self.mock),
                                    fresh_facts=fresh(), environ=d10.ENV, now=self.clock(), limit=2)
            self.assertIn(rb, [r.cr_id for r in out.results])
            self.assertNotEqual(self.status(rb), "SCHEDULED")
        finally:
            self.exec("UPDATE campaign_write_requests SET status = 'CANCELLED' WHERE id = ANY(%s::uuid[])", noise)

    def test_a2_budget_job_reads_each_tenant_snapshot(self) -> None:
        from ptt_meta import budget_recommend
        from ptt_meta.budget_recommend_job import run_budget_recommendations_per_tenant
        from ptt_meta.recommendations import RecommendationStore
        from ptt_meta.tenant_scope import tenant_context

        camp_a, camp_b = self.key("camp-a"), self.key("camp-b")
        for tenant, external_id, budget in ((TENANT_A, camp_a, "90000"), (TENANT_B, camp_b, "50000")):
            self.exec("INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body) VALUES (%s, %s, %s, %s)",
                      str(uuid.uuid4()), tenant, external_id, json.dumps({"daily_budget": budget}))
        source = [{"external_campaign_id": c, "current_daily_spend_vnd": 1000, "suggested_daily_budget_vnd": 99000,
                   "recommendation_type": "increase", "change_pct": 10, "rationale": "r", "client_id": CLIENT_A}
                  for c in (camp_a, camp_b)]
        conn = self.app_conn()

        @contextmanager
        def connection() -> Iterator[Any]:
            yield conn

        stores: dict[str, RecommendationStore] = {}
        env = {"PTT_META_ROAS_ENABLED": "1", "PTT_META_AGENT_RECOMMENDATIONS_ENABLED": "1"}
        tables_before = self.write_counts()
        with umock.patch.dict(os.environ, env), umock.patch.object(budget_recommend, "pg_connection", connection), \
                umock.patch.object(budget_recommend, "_recommendations", return_value=source):
            out = run_budget_recommendations_per_tenant(lambda t: stores.setdefault(t, RecommendationStore()),
                                                        connect=self.app_connect())
            again = run_budget_recommendations_per_tenant(lambda t: stores.setdefault(t, RecommendationStore()),
                                                          tenants=[TENANT_A, TENANT_B])
            with tenant_context(TENANT_A):
                get_payload = budget_recommend.fetch_budget_recommendations(client_id=CLIENT_A)
        conn.rollback()
        self.assertEqual((get_payload["read_only"], get_payload["count"]), (True, 2))
        self.assertEqual(self.write_counts(), tables_before)
        self.assertIn(TENANT_A, out.tenants)
        self.assertIn(TENANT_B, out.tenants)
        self.assertEqual(out.errors, [])
        olds = {t: {r.action.get("external_campaign_id") or r.object_id: r.action["old"]
                    for r in stores[t].list_for(t)} for t in (TENANT_A, TENANT_B)}
        self.assertEqual(sorted(v for v in olds[TENANT_A].values() if v is not None), [90000])
        self.assertEqual(sorted(v for v in olds[TENANT_B].values() if v is not None), [50000])
        self.assertEqual((again.published[TENANT_A], again.published[TENANT_B]), (0, 0))

    def test_a3_breaker_demotion_written_once(self) -> None:
        acct = self.account("a3")
        self.promote(acct)
        open_breaker(self.cb, tenant_id=TENANT_A, code="CB-05", reason="t", scope="ad_account", scope_id=acct,
                     environ=d10.ENV_L2, now=self.clock())
        for i in range(3):
            self.agent_cr(acct, f"a3-{i}")
        with self.repo().unit(TENANT_A) as unit:
            demoted = [r for r in ledger_records(unit, CLIENT_A, acct) if r["kind"] == KIND_DEMOTED]
        self.assertEqual([(d["level"], d["reason"]) for d in demoted], [("L1", "breaker:CB-05")])

    def test_a3_kill_switch_writes_no_ledger_row(self) -> None:
        acct = self.account("a3k")
        self.promote(acct)
        env = d10.ENV_L2
        activate_kill_switch(self.ks, tenant_id=TENANT_A, level="K3", scope_id=acct, actor="a1", reason="stop",
                             environ=env)
        with self.repo().unit(TENANT_A) as unit:
            before = len(ledger_records(unit, CLIENT_A, acct))
        held = self.agent_cr(acct, "a3k-held", env=env)
        self.assertNotEqual(self.status(held), "SCHEDULED")
        with self.repo().unit(TENANT_A) as unit:
            records = ledger_records(unit, CLIENT_A, acct)
        self.assertEqual(len(records), before)
        self.assertEqual([r for r in records if r["kind"] == KIND_DEMOTED], [])
        deactivate_kill_switch(self.ks, tenant_id=TENANT_A, level="K3", scope_id=acct, actor="a1", reason="ok",
                               environ=env)
        again = self.agent_cr(acct, "a3k-again", env=env)
        self.assertEqual(self.one("SELECT status, autonomy_level FROM campaign_write_requests WHERE id = %s", again),
                         ("SCHEDULED", "L2"))


class TestApiOnPostgres(_D13Case):
    def test_flags_off_answer_404_without_the_database(self) -> None:
        empty = Deps(repo=None, environ={})
        for method, path in (("GET", "/change-requests"), ("POST", "/change-requests/x/approve"),
                             ("GET", "/kill-switches"), ("GET", "/tokens"), ("GET", "/policy/effective")):
            status, body = self.api(method, path, {} if method == "POST" else None, deps=empty)
            self.assertEqual(status, 404, path)
            self.assertTrue(body["error"].endswith("_disabled"), body)

    def test_approve_through_the_api_equals_the_direct_call(self) -> None:
        acct = self.account("eq")
        via_api, direct = self.pending(acct, "eq-api"), self.pending(acct, "eq-direct")
        status, body = self.api("POST", f"/change-requests/{via_api}/approve", {"comment": "ok"})
        self.assertEqual(status, 200, body)
        result = approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=direct, actor_id=self.user("p1"),
                                        action={}, comment="ok", context=fresh(), environ=API_ENV, now=self.clock(),
                                        stores={"kill_switch_store": self.ks, "breaker_store": self.cb,
                                                "write_gate": self.gate})
        self.assertEqual(body["status"], self.status(via_api))
        self.assertEqual((body["states"], body["risk_level"], body["on_hold"]),
                         (list(result.states), result.risk_level, result.on_hold))
        self.assertEqual(self.status(via_api), self.status(direct))
        count = "SELECT COUNT(*) FROM change_request_approvals WHERE cr_id = %s"
        self.assertEqual(self.one(count, via_api), self.one(count, direct))
        self.assertEqual(body["access"], {"roles": ["approver"]})
        self.assertEqual(self.api("POST", f"/change-requests/{via_api}/approve", {}, actor="x1")[1]["error"],
                         "role_forbidden")

    def risk_pending(self, acct: str, name: str, risk: str) -> str:
        oid = self.oid(name)
        self.mock.seed(oid, acct, daily_budget=100)
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("creator"), source="human",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, 100, 95)],
            action="decrease_budget", account_timezone=d10.HCM, ad_account_id=acct, currency="VND",
            risk_level=risk, environ=d10.CR_ONLY,
        ).change_request.id
        current = "DRAFT"
        for target in ("POLICY_CHECK", "PENDING_APPROVAL"):
            d10.transition_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, from_state=current,
                                          to_state=target, idempotency_key=f"t:{target}", environ=d10.CR_ONLY)
            current = target
        return cr

    def direct_approve(self, cr: str, signer: str) -> tuple[int, Any]:
        try:
            result = approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user(signer),
                                            action={}, context=fresh(), environ=API_ENV, now=self.clock(),
                                            stores={"kill_switch_store": self.ks, "breaker_store": self.cb,
                                                    "write_gate": self.gate})
        except d10.CrApprovalError as exc:
            return 1, exc.code
        return 0, (list(result.states), result.risk_level, result.on_hold)

    def test_r2_r3_r4_through_the_api_equal_the_direct_calls(self) -> None:
        acct = self.account("risk")
        count = "SELECT COUNT(*) FROM change_request_approvals WHERE cr_id = %s"
        for risk in ("R2", "R3", "R4"):
            via_api, direct = self.risk_pending(acct, f"{risk}-api", risk), self.risk_pending(acct, f"{risk}-dir", risk)
            for signer in ("p1", "m1", "a1"):
                status, body = self.api("POST", f"/change-requests/{via_api}/approve", {}, actor=signer)
                expected = self.direct_approve(direct, signer)
                got = (0, (body["states"], body["risk_level"], body["on_hold"])) if status == 200 \
                    else (1, body["error"])
                self.assertEqual(got, expected, (risk, signer, body))
                self.assertEqual(self.status(via_api), self.status(direct), (risk, signer))
                self.assertEqual(self.one(count, via_api), self.one(count, direct), (risk, signer))
                if self.status(direct) != "PENDING_APPROVAL":
                    break
            self.assertEqual(self.one("SELECT risk_level FROM campaign_write_requests WHERE id = %s", via_api)[0],
                             risk)

    def test_portal_client_b_sees_nothing_of_client_a(self) -> None:
        acct = self.account("portal")
        cr = self.pending(acct, "portal")
        self.exec("UPDATE campaign_write_requests SET status = 'MONITORING' WHERE id = %s", cr)
        deps = self.deps(PORTAL_ENV)

        def portal(client: str, tenant: str = TENANT_A) -> tuple[int, dict[str, Any]]:
            who = Identity(tenant=tenant, actor=f"portal:{client}", kind="client", client=client,
                           request_id=f"d13-{uuid.uuid4().hex[:16]}")
            return dispatch(deps, who, "GET", "/portal/changes", {}, b"")

        status, mine = portal(CLIENT_A)
        self.assertEqual(status, 200, mine)
        self.assertIn(cr, [r["id"] for r in mine["rows"]])
        self.assertNotIn("access", mine)
        for row in mine["rows"]:
            self.assertFalse({"policy", "reason_codes", "submitted_by", "approvals", "audit"} & set(row), row)
        other = str(uuid.uuid4())
        self.assertEqual(portal(other)[1]["rows"], [])
        self.assertEqual(portal(CLIENT_A, TENANT_B)[1]["rows"], [])
        self.exec("UPDATE campaign_write_requests SET status = 'CANCELLED' WHERE id = %s", cr)

    def test_tenant_b_is_blocked(self) -> None:
        acct = self.account("iso")
        cr = self.pending(acct, "iso")
        self.assertEqual(self.api("GET", f"/change-requests/{cr}", actor="b1", tenant=TENANT_B)[0], 404)
        self.assertEqual(self.api("POST", f"/change-requests/{cr}/reject", {"reason": "x"}, actor="b1",
                                  tenant=TENANT_B)[0], 404)
        listed = self.api("GET", "/change-requests", actor="b1", tenant=TENANT_B)[1]
        self.assertNotIn(cr, [r["id"] for r in listed["rows"]])
        self.assertEqual(self.api("GET", f"/change-requests/{cr}", actor="p1", tenant=TENANT_B)[1]["error"],
                         "role_forbidden")
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        status, body = self.api("GET", f"/change-requests/{cr}", actor="x1")
        self.assertEqual((status, body["change_request"]["id"]), (200, cr))

    def test_request_id_on_the_audit_chain_which_stays_valid(self) -> None:
        acct = self.account("audit")
        cr = self.pending(acct, "audit")
        rid = f"d13-audit-{uuid.uuid4().hex[:12]}"
        previous = get_audit_sink()
        set_audit_sink(PgAuditSink())
        self.addCleanup(set_audit_sink, previous)
        env = {**AUDIT_ENV, "DATABASE_URL": _as_app(self.url)}
        with umock.patch.dict(os.environ, env):
            status, body = self.api("POST", f"/change-requests/{cr}/reject", {"reason": "sai ngân sách"}, rid=rid)
            self.assertEqual((status, body["status"]), (200, "REJECTED"))
            self.assertEqual(verify_audit_chain(TENANT_A)["ok"], True)
            listed = self.api("GET", "/audit", query={"action": "gd3_api.cr.reject", "object_ref": cr})[1]
        rows = self.one("SELECT action, request_id, actor FROM meta_agent_audit_log WHERE tenant_id = %s "
                        "AND object_ref = %s AND action = 'gd3_api.cr.reject'", TENANT_A, cr)
        self.assertEqual(rows, ("gd3_api.cr.reject", rid, self.user("p1")))
        self.assertEqual([r["request_id"] for r in listed.get("rows", [])], [rid], listed)
        conn, cur = self.tenant_b_cursor()
        cur.execute("SELECT COUNT(*) FROM meta_agent_audit_log WHERE object_ref = %s", (cr,))
        self.assertEqual(cur.fetchone()[0], 0)
        conn.rollback()

    def test_outbox_rows_dedupe_and_isolation(self) -> None:
        acct = self.account("notify")
        cr = self.pending(acct, "notify")
        self.assertEqual(self.api("POST", f"/change-requests/{cr}/reject", {"reason": "không cần"})[0], 200)
        key = f"gd3:cr_rejected:{cr}"
        self.assertEqual(self.outbox(key), [("in_app_ops", "ops")])
        emit(Notice(TENANT_A, "cr_rejected", cr, "REJECTED"), connect=self.app_connect(), environ=API_ENV)
        self.assertEqual(self.outbox(key), [("in_app_ops", "ops")])
        since = self.clock() - timedelta(minutes=1)
        open_breaker(self.cb, tenant_id=TENANT_A, code="CB-05", reason="t", scope="ad_account", scope_id=acct,
                     environ=API_ENV, now=self.clock())
        first = run_notification_pass(self.app_connect(), [TENANT_A], since=since, environ=API_ENV)
        run_notification_pass(self.app_connect(), [TENANT_A], since=since, environ=API_ENV)
        self.assertGreaterEqual(first[TENANT_A]["notices"], 1)
        breaker_keys = self.one("SELECT COUNT(*), COUNT(DISTINCT group_key) FROM notification_outbox "
                                "WHERE tenant_id = %s AND group_key LIKE %s", TENANT_A, f"gd3:breaker_opened:CB-05:{acct}:%")
        self.assertEqual(breaker_keys, (1, 1))
        self.assertEqual(self.one("SELECT COUNT(*) FROM notification_outbox WHERE tenant_id = %s AND status <> 'pending' "
                                  "AND group_key LIKE 'gd3:%%'", TENANT_A)[0], 0)
        conn, cur = self.tenant_b_cursor()
        cur.execute("SELECT COUNT(*) FROM notification_outbox WHERE group_key = %s", (key,))
        self.assertEqual(cur.fetchone()[0], 0)
        conn.rollback()
        off = run_notification_pass(self.app_connect(), [TENANT_A], since=since, environ=d10.ENV_L2)
        self.assertEqual(off, {})

    def test_views_never_return_secrets(self) -> None:
        acct = self.account("views")
        self.exec("UPDATE client_channel_accounts SET credential_ref = 'vault:secret-ref' "
                  "WHERE tenant_id = %s AND external_account_id = %s", TENANT_A, acct)
        status, body = self.api("GET", "/tokens")
        self.assertEqual(status, 200, body)
        mine = [a for a in body["accounts"] if a["external_account_id"] == acct]
        self.assertEqual(len(mine), 1)
        self.assertEqual(mine[0]["scope_class"], "write_capable")
        text = json.dumps(body)
        self.assertNotIn("credential_ref", text)
        self.assertNotIn("vault:secret-ref", text)
        self.assertNotIn("access_token_encrypted", text)
        status, kills = self.api("GET", "/kill-switches", actor="x1")
        self.assertEqual((status, kills["k0"]), (200, {"engaged": False}))
        self.assertEqual(self.api("GET", "/tokens", actor="x1")[1]["error"], "role_forbidden")

    def test_build_deps_in_test_mode_uses_the_test_database(self) -> None:
        env = {"PTT_META_GD3_API_TEST_MODE": "1", "PTT_META_TENANT_TEST_DATABASE_URL": _as_app(self.url)}
        with umock.patch.dict(os.environ, env):
            deps = build_deps(environ=API_ENV)
        status, body = self.api("GET", "/kill-switches", deps=deps)
        self.assertEqual(status, 200, body)
        with umock.patch.dict(os.environ, {"PTT_META_GD3_API_TEST_MODE": "1",
                                           "PTT_META_TENANT_TEST_DATABASE_URL": "postgresql://u@127.0.0.1:5432/prod"}):
            with self.assertRaises(RuntimeError):
                build_deps(environ=API_ENV)


class TestSchemaAndRolesD13(_D13Case):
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
