"""S2-2 on Postgres, application role (LOGIN NOSUPERUSER NOBYPASSRLS, real RLS):

- S2-1b: a recommendation DRAFT without currency / timezone takes them from client_channel_accounts at policy check
  (same transaction, legacy RLS + tenant + client filter); nothing is guessed, set values are kept, tenant B reads
  nothing of tenant A;
- the stub write state is shared: a new gate sees the value and the quota another gate wrote (stored stub writes);
  meta_api_calls cannot be written by the application role, which is why the quota counts the stored writes;
- the worker: life cycle to VERIFIED, ROLLED_BACK, EXPIRED (SLA and ON_HOLD), one worker at a time (advisory lock),
  K0, a failing tenant, flags off, and `python -m ptt_meta.gd3_worker --once` against the test database.

Runs only when PTT_META_GD3_S2_2_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, prepared like D10/D13/S2-1. MetaWriteMock only; no key, no token, no network, no model, no Meta.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import unittest
import uuid
from datetime import timedelta
from typing import Any
from unittest import mock as umock

import tests.test_meta_agent_gd3_d10_db as d10
import tests.test_meta_agent_gd3_d13_db as d13
import tests.test_meta_agent_s2_1_db as s21
from ptt_meta import gd3_worker
from ptt_meta.agent_flags import GD3_STUB_RUNTIME, GD3_WORKER
from ptt_meta.audit_log import PgAuditSink
from ptt_meta.audit_stub import get_audit_sink, set_audit_sink
from ptt_meta.change_requests import ChangeItem, create_change_request
from ptt_meta.cr_api_runtime import stub_write_gate
from ptt_meta.cr_server_inputs import fill_account_locale, run_policy_check_server
from ptt_meta.executor import execute_change_request
from ptt_meta.kill_switches import PostgresKillSwitchStore
from ptt_meta.write_gateway import WRITE_POINTS
from tests.meta_agent_net_guard import block_outbound_network
from tests.test_meta_agent_gd3_d3_db import _snapshot
from tests.test_meta_agent_gd3_d8_db import fresh

URL_ENV = "PTT_META_GD3_S2_2_TEST_DATABASE_URL"
TENANT_A, TENANT_B, CLIENT_A, CLIENT_B = d10.TENANT_A, d10.TENANT_B, d10.CLIENT_A, d10.CLIENT_B
HCM = d10.HCM
K0 = "PTT_META_AGENT_KILL_K0"
WORKER_ENV = {**d13.API_ENV, GD3_STUB_RUNTIME: "1", GD3_WORKER: "1"}
ROOT = d10.ROOT


class TestNoS22Migration(unittest.TestCase):
    def test_no_s2_2_sql_file(self) -> None:
        names = [p.name.lower() for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in names if "s2-2" in n or "s2_2" in n or "gd3-worker" in n], [])


class _S22Case(s21._S21Case):
    @classmethod
    def setUpClass(cls) -> None:
        url = os.environ.get(URL_ENV, "").strip()
        if not url:
            raise unittest.SkipTest(f"{URL_ENV} is not set")
        with umock.patch.dict(os.environ, {s21.URL_ENV: url}):
            super().setUpClass()

    def setUp(self) -> None:
        super().setUp()
        guard = block_outbound_network()
        guard.__enter__()
        self.addCleanup(guard.__exit__, None, None, None)
        env = umock.patch.dict(os.environ, {})
        env.start()
        self.addCleanup(env.stop)
        for name in ("DATABASE_URL", "PTT_DATABASE_URL"):
            os.environ.pop(name, None)
        self.env = dict(WORKER_ENV)
        self.kill = PostgresKillSwitchStore(self.app_connect())

    # --- data ---

    def locale_account(self, name: str, currency: Any = "VND", tz: Any = HCM) -> str:
        acct = self.account(name)
        self.exec("UPDATE client_channel_accounts SET currency = %s, timezone_name = %s WHERE tenant_id = %s "
                  "AND client_id = %s AND external_account_id = %s", currency, tz, TENANT_A, CLIENT_A, acct)
        return acct

    def rec_draft(self, acct: str, name: str, *, currency: Any = None, tz: Any = None) -> str:
        """As Nest makes it from a recommendation: human source, the creator's id, no currency, no timezone."""
        rec, oid = str(uuid.uuid4()), self.oid(name)
        self.exec("INSERT INTO meta_recommendations (id, tenant_id, client_id, ad_account_id, type, object_id, action, "
                  "reason, evidence, expected_impact, confidence, measurement_method, risk_level, playbook_code, status, "
                  "expires_at, idempotency_key, data_fingerprint) VALUES (%s, %s, %s, %s, 'budget', %s, '{}'::jsonb, "
                  "'FAKE s2-2', '{}'::jsonb, '{}'::jsonb, 'trung bình', 'FAKE', 'R2', 'FAKE', 'chờ duyệt', "
                  "NOW() + INTERVAL '1 day', %s, 'fake')", rec, TENANT_A, CLIENT_A, acct, oid, self.key(f"rec-{name}"))
        return create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("m1"), source="human",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, 100, 95)],
            action="decrease_budget", account_timezone=tz, ad_account_id=acct, currency=currency,
            recommendation_id=rec, environ=d10.CR_ONLY,
        ).change_request.id

    def locale(self, cr: str) -> tuple[Any, Any]:
        return tuple(self.one("SELECT currency, account_timezone FROM campaign_write_requests WHERE id = %s", cr))

    def entered(self, cr: str, state: str) -> Any:
        """Entry into `state` is stamped by the database clock; SLA and ON_HOLD expiry count from it."""
        return self.one("SELECT MAX(created_at) FROM meta_workflow_steps WHERE workflow_id = %s AND to_state = %s",
                        f"cr:{cr}", state)[0]

    def counts(self) -> dict[str, int]:
        out = {}
        for table in ("campaign_write_requests", "change_request_items", "meta_workflow_steps", "meta_workflow_timers",
                      "meta_policy_evaluations", "change_request_approvals", "meta_change_verifications",
                      "meta_cr_object_locks", "meta_api_calls"):
            out[table] = self.one(f"SELECT COUNT(*) FROM {table}")[0]
        return out

    # --- worker ---

    def worker(self, *, env: dict[str, str] | None = None, tenants: Any = None, lock: Any = None,
               run_id: str | None = None) -> gd3_worker.WorkerRun:
        return gd3_worker.run_once(self.repo(), environ=env or self.env, tenants=tenants or (lambda: [TENANT_A]),
                                   lock=lock or (lambda: gd3_worker.pg_session_lock(self.app_connect())),
                                   kill_store=self.kill, breaker_store=self.cb, clock=self.clock, run_id=run_id)

    def approve(self, cr: str) -> str:
        for signer in ("p1", "a1"):
            if self.status(cr) != "PENDING_APPROVAL":
                break
            status, body = self.api("POST", f"/change-requests/{cr}/approve", {}, actor=signer, deps=self.built())
            self.assertIn(status, (200, 403, 409), body)
        return self.status(cr)

    def monitoring_via_worker(self, name: str) -> str:
        acct = self.locale_account(name)
        cr = self.rec_draft(acct, name)
        self.assertEqual(self.worker().errors, [])
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        self.assertEqual(self.approve(cr), "SCHEDULED")
        run = self.worker()
        self.assertEqual(run.errors, [])
        self.assertEqual(self.status(cr), "MONITORING", run.steps)
        return cr


class TestAccountLocale(_S22Case):
    def check(self, cr: str) -> str:
        return run_policy_check_server(self.repo(), tenant_id=TENANT_A, cr_id=cr, fresh_facts=fresh(),
                                       stores=self.stores(), actor_id=self.user("m1"), environ=d10.ENV_L2,
                                       now=self.clock()).states[-1]

    def test_filled_from_the_account_and_stored(self) -> None:
        cr = self.rec_draft(self.locale_account("s22-fill"), "s22-fill")
        self.assertEqual(self.locale(cr), (None, None))
        self.assertEqual(self.check(cr), "PENDING_APPROVAL")
        self.assertEqual(self.locale(cr), ("VND", HCM))

    def test_no_row_or_no_currency_stays_deny_currency(self) -> None:
        bare = self.rec_draft(self.key("act-s22-none"), "s22-none")
        self.assertEqual(self.check(bare), "REJECTED_BY_POLICY")
        self.assertEqual(self.locale(bare), (None, None))
        nocur = self.rec_draft(self.locale_account("s22-nocur", currency=None), "s22-nocur")
        self.assertEqual(self.check(nocur), "REJECTED_BY_POLICY")
        self.assertEqual(self.locale(nocur), (None, HCM))
        decision = self.one("SELECT decision FROM meta_policy_evaluations WHERE cr_id = %s ORDER BY evaluated_at DESC "
                            "LIMIT 1", nocur)[0]
        self.assertIn("CURRENCY", decision)

    def test_set_values_are_not_overwritten(self) -> None:
        acct = self.locale_account("s22-keep", currency="USD", tz="America/Los_Angeles")
        cr = self.rec_draft(acct, "s22-keep", currency="VND")
        self.check(cr)
        self.assertEqual(self.locale(cr), ("VND", "America/Los_Angeles"))

    def test_tenant_b_reads_nothing_of_tenant_a(self) -> None:
        acct = self.locale_account("s22-rls")
        row = {"status": "DRAFT", "client_id": CLIENT_A, "external_account_id": acct, "currency": None,
               "account_timezone": None, "id": str(uuid.uuid4())}
        with self.repo().unit(TENANT_B) as unit:
            self.assertEqual(fill_account_locale(unit, dict(row, tenant_id=TENANT_B)), dict(row, tenant_id=TENANT_B))
        with self.repo().unit(TENANT_B) as unit:
            unit.cur.execute("SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)",
                             (TENANT_B,))
            unit.cur.execute("SELECT COUNT(*) FROM client_channel_accounts WHERE external_account_id = %s", (acct,))
            self.assertEqual(unit.cur.fetchone()[0], 0)

    def test_app_role_has_no_bypassrls_and_the_schema_is_unchanged(self) -> None:
        self.assertEqual(self.one("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = %s", d10.APP_ROLE),
                         (False, False))
        self.assertEqual([s for s in _snapshot(self.admin) if not s.startswith("rows|")], self.schema_before)


class TestSharedStubState(_S22Case):
    def scheduled(self, acct: str, name: str, old: int = 100, new: int = 95, oid: str | None = None) -> str:
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("m1"), source="human",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid or self.oid(name), old, new)],
            action="decrease_budget", account_timezone=HCM, ad_account_id=acct, currency="VND", environ=d10.CR_ONLY,
        ).change_request.id
        current = "DRAFT"
        for target in ("POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED"):
            d10.transition_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, from_state=current,
                                          to_state=target, idempotency_key=f"t:{target}", environ=d10.CR_ONLY)
            current = target
        return cr

    def stub_gate(self, persist: bool = False) -> Any:
        return stub_write_gate(self.env, kill_switch_store=self.kill, breaker_store=self.cb, repo=self.repo(),
                               clock=self.clock, persist_calls=persist)

    def execute(self, cr: str, gate: Any) -> str:
        return execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, gate=gate, fresh_facts=fresh(),
                                      environ=self.env, now=self.clock()).status

    def test_two_gates_one_quota_and_tenant_b_apart(self) -> None:
        acct = self.account("s22-quota")
        first, second = self.stub_gate(), self.stub_gate()
        self.assertEqual(self.execute(self.scheduled(acct, "s22-quota"), first), "SUCCESS")
        self.assertEqual([g.precheck_slot(TENANT_A, acct, None)[2] for g in (first, second)], [WRITE_POINTS] * 2)
        self.assertEqual(second.precheck_slot(TENANT_B, acct, None)[2], 0)
        self.clock.advance(seconds=301)
        self.assertEqual(second.precheck_slot(TENANT_A, acct, None)[2], 0)

    def test_a_new_gate_reads_the_stored_value(self) -> None:
        acct = self.account("s22-ac9")
        oid = self.oid("s22-ac9")
        first = self.scheduled(acct, "s22-ac9-1", oid=oid)
        self.assertEqual(self.execute(first, self.stub_gate()), "SUCCESS")
        self.exec("DELETE FROM meta_cr_object_locks WHERE cr_id = %s", first)
        self.clock.advance(minutes=1)
        stale = self.scheduled(acct, "s22-ac9-2", old=100, new=90, oid=oid)
        self.assertEqual(self.execute(stale, self.stub_gate()), "DRAFT")
        self.exec("DELETE FROM meta_cr_object_locks WHERE cr_id = %s", stale)
        current = self.scheduled(acct, "s22-ac9-3", old=95, new=90, oid=oid)
        self.assertEqual(self.execute(current, self.stub_gate()), "SUCCESS")

    def test_meta_api_calls_is_not_writable_by_the_application_role(self) -> None:
        acct = self.account("s22-calls")
        before = self.one("SELECT COUNT(*) FROM meta_api_calls")[0]
        with umock.patch.dict(os.environ, {"DATABASE_URL": d13._as_app(self.url)}), \
                self.assertLogs("ptt_meta.gateway", logging.WARNING) as logs:
            self.assertEqual(self.execute(self.scheduled(acct, "s22-calls"), self.stub_gate(persist=True)), "SUCCESS")
        self.assertIn("meta_api_calls write failed: InsufficientPrivilege", " ".join(logs.output))
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_api_calls")[0], before)


class TestWorker(_S22Case):
    def test_life_cycle_to_verified(self) -> None:
        cr = self.monitoring_via_worker("s22-life")
        self.assertEqual(self.locale(cr), ("VND", HCM))
        self.assertEqual(self.one("SELECT status FROM change_request_items WHERE cr_id = %s", cr)[0], "applied")
        for _ in range(12):
            if self.status(cr) != "MONITORING":
                break
            self.clock.advance(hours=24)
            self.assertEqual(self.worker().errors, [])
        self.assertEqual(self.status(cr), "VERIFIED")

    def test_rollback_to_rolled_back(self) -> None:
        cr = self.monitoring_via_worker("s22-rb")
        self.clock.advance(minutes=1)
        status, body = self.api("POST", f"/change-requests/{cr}/rollback", {}, actor="a1", deps=self.built())
        self.assertEqual(status, 200, body)
        rb = body["rollback_cr_id"]
        self.assertEqual(self.approve(rb), "SCHEDULED")
        self.assertEqual(self.worker().errors, [])
        self.assertEqual((self.status(cr), self.status(rb)), ("ROLLED_BACK", "VERIFIED"))

    def test_overdue_approval_expires(self) -> None:
        cr = self.rec_draft(self.locale_account("s22-sla"), "s22-sla")
        self.worker()
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        self.clock.now = self.entered(cr, "PENDING_APPROVAL") + timedelta(days=8)
        self.worker()
        self.assertEqual(self.status(cr), "EXPIRED")

    def test_on_hold_for_a_day_expires(self) -> None:
        cr = self.rec_draft(self.locale_account("s22-hold"), "s22-hold")
        self.worker()
        self.assertEqual(self.approve(cr), "SCHEDULED")
        self.clock.advance(hours=13)  # 03:00 in Ho Chi Minh
        self.worker()
        self.assertEqual(self.status(cr), "ON_HOLD")
        self.clock.now = self.entered(cr, "ON_HOLD") + timedelta(hours=24)
        self.worker()
        self.assertEqual(self.status(cr), "EXPIRED")

    def test_one_worker_at_a_time(self) -> None:
        cr = self.rec_draft(self.locale_account("s22-lock"), "s22-lock")
        inner: list[gd3_worker.WorkerRun] = []

        def tenants() -> list[str]:
            inner.append(self.worker())  # second worker, own connection, while the first holds the lock
            return [TENANT_A]

        outer = self.worker(tenants=tenants)
        self.assertEqual((outer.outcome, inner[0].outcome, inner[0].tenants), ("done", "locked", []))
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        self.assertEqual(self.worker().outcome, "done")  # released after the pass
        held = self.app_connect()()
        held.autocommit = True
        try:
            with held.cursor() as cur:
                cur.execute("SELECT pg_try_advisory_lock(%s)", (gd3_worker.WORKER_LOCK_KEY,))
                self.assertTrue(cur.fetchone()[0])
            self.assertEqual(self.worker().outcome, "locked")
        finally:
            held.close()

    def test_k0_writes_nothing(self) -> None:
        cr = self.rec_draft(self.locale_account("s22-k0"), "s22-k0")
        self.worker()
        self.assertEqual(self.approve(cr), "SCHEDULED")
        before = self.counts()
        run = self.worker(env={**self.env, K0: "1"})
        self.assertEqual((run.outcome, run.steps), ("k0", []))
        self.assertEqual((self.counts(), self.status(cr)), (before, "SCHEDULED"))

    def test_a_failing_tenant_does_not_stop_the_next(self) -> None:
        cr = self.rec_draft(self.locale_account("s22-iso"), "s22-iso")
        real = gd3_worker.pending_drafts

        def broken(repo: Any, tenant: str, limit: int) -> list[str]:
            if tenant == TENANT_B:
                raise RuntimeError("tenant B is broken")
            return real(repo, tenant, limit)

        with umock.patch.object(gd3_worker, "pending_drafts", side_effect=broken):
            run = self.worker(tenants=lambda: [TENANT_B, TENANT_A])
        self.assertEqual(run.errors, [{"tenant_id": TENANT_B, "code": "RuntimeError"}])
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")

    def test_flags_off_change_nothing(self) -> None:
        cr = self.rec_draft(self.locale_account("s22-off"), "s22-off")
        before = self.counts()
        for env in ({**d13.API_ENV}, {**d13.API_ENV, GD3_WORKER: "1"}, {**d13.API_ENV, GD3_STUB_RUNTIME: "1"}):
            self.assertEqual(self.worker(env=env).outcome, "disabled")
        with umock.patch.dict(os.environ, {s21.STUB: "0"}):
            self.assertEqual(self.worker().outcome, "disabled")
        self.assertEqual((self.counts(), self.status(cr), self.locale(cr)), (before, "DRAFT", (None, None)))

    def test_audit_request_id_is_the_run_id(self) -> None:
        cr = self.rec_draft(self.locale_account("s22-audit"), "s22-audit")
        self.worker()
        self.approve(cr)
        run_id = f"s22-{uuid.uuid4().hex[:12]}"
        previous = get_audit_sink()
        set_audit_sink(PgAuditSink())
        self.addCleanup(set_audit_sink, previous)
        with umock.patch.dict(os.environ, {**d13.AUDIT_ENV, "DATABASE_URL": d13._as_app(self.url)}):
            self.worker(run_id=run_id)
        self.assertEqual(self.status(cr), "MONITORING")
        rows = self.one("SELECT COUNT(*), COUNT(*) FILTER (WHERE request_id = %s) FROM meta_agent_audit_log "
                        "WHERE tenant_id = %s AND object_ref LIKE %s", run_id, TENANT_A, f"%{cr}%")
        self.assertGreater(rows[0], 0)
        self.assertEqual(rows[0], rows[1])

    def test_command_line_once(self) -> None:
        cr = self.rec_draft(self.locale_account("s22-cli"), "s22-cli")
        app = d13._as_app(self.url)
        env = {k: v for k, v in os.environ.items() if not k.startswith("PTT_META_") and k not in ("DATABASE_URL",
                                                                                                 "PTT_DATABASE_URL")}
        env.update({**WORKER_ENV, s21.STUB: "1", "PTT_META_GD3_API_TEST_MODE": "1",
                    "PTT_META_TENANT_TEST_DATABASE_URL": app, "DATABASE_URL": app})
        off = subprocess.run([sys.executable, "-m", "ptt_meta.gd3_worker", "--once"], cwd=ROOT, capture_output=True,
                             text=True, timeout=120, env={**env, GD3_WORKER: "0"})
        self.assertEqual(off.returncode, 0, off.stderr)
        self.assertEqual(json.loads(off.stderr.strip().splitlines()[-1])["event"], "disabled")
        done = subprocess.run([sys.executable, "-m", "ptt_meta.gd3_worker", "--once"], cwd=ROOT, capture_output=True,
                              text=True, timeout=300, env=env)
        events = [json.loads(line) for line in done.stderr.splitlines() if line.startswith("{")]
        end = [e for e in events if e["event"] == "end"]
        self.assertEqual(len(end), 1, done.stderr[-2000:])
        self.assertEqual(end[0]["outcome"], "done")
        self.assertIn(self.status(cr), ("PENDING_APPROVAL", "REJECTED_BY_POLICY"))
        self.assertNotEqual(self.status(cr), "DRAFT")
        for word in ("password", "token=", "secret"):
            self.assertNotIn(word, done.stderr.lower())


if __name__ == "__main__":
    unittest.main()
