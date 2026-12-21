"""S2-1 on Postgres: cr_api built by build_deps with the runtime stub (PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED=1 and
PTT_META_CAMPAIGN_WRITE_STUB=1) on the application role (LOGIN NOSUPERUSER NOBYPASSRLS, real RLS).

- approve: no ON_HOLD [WRITE_QUOTA] only because the gate is missing; quota exhausted, K0, a kill switch or an open
  breaker still hold;
- rollback / undo of a MONITORING stub CR: the reader reads the stub writes of the caller's tenant (no 503); a later
  write on the object is object_changed; tenant B reads nothing of tenant A; with the new flag off: 503 as on main;
- policy-check route: DRAFT -> PENDING_APPROVAL, replay, roles, tenant.

Runs only when PTT_META_GD3_S2_1_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, prepared like D10/D13. MetaWriteMock only; no key, no token, no network, no model, no Meta.
"""
from __future__ import annotations

import json
import os
import unittest
import uuid
from datetime import timedelta
from typing import Any
from unittest import mock as umock

import tests.test_meta_agent_gd3_d10_db as d10
import tests.test_meta_agent_gd3_d13_db as d13
from ptt_meta.agent_flags import GD3_STUB_RUNTIME
from ptt_meta.change_requests import ChangeItem, create_change_request
from ptt_meta.circuit_breakers import open_breaker
from ptt_meta.cr_api import Deps, build_deps
from ptt_meta.cr_api_runtime import DbStubReader
from ptt_meta.cr_verify import MockReader
from ptt_meta.gateway import LIMITED_POINTS
from ptt_meta.write_gateway import WriteQuotaGate
from tests.meta_agent_net_guard import block_outbound_network
from tests.test_meta_agent_gd3_d3_db import _snapshot
from tests.test_meta_agent_gd3_d8_db import fresh

URL_ENV = "PTT_META_GD3_S2_1_TEST_DATABASE_URL"
STUB = "PTT_META_CAMPAIGN_WRITE_STUB"
TENANT_A, TENANT_B, CLIENT_A = d10.TENANT_A, d10.TENANT_B, d10.CLIENT_A
API_ENV = d13.API_ENV
K0 = "PTT_META_AGENT_KILL_K0"
EXTRA_RO = ("meta_object_pins",)


class TestNoS21Migration(unittest.TestCase):
    def test_no_s2_1_sql_file(self) -> None:
        sql_files = [p.name for d in (d10.ROOT / "docs" / "specs", d10.ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "s2-1" in n.lower() or "s2_1" in n.lower()], [])


class _S21Case(d13._D13Case):
    @classmethod
    def setUpClass(cls) -> None:
        url = os.environ.get(URL_ENV, "").strip()
        if not url:
            raise unittest.SkipTest(f"{URL_ENV} is not set")
        with umock.patch.dict(os.environ, {"PTT_META_GD3_D13_TEST_DATABASE_URL": url}):
            super().setUpClass()
        # build_deps uses PostgresKillSwitchStore, which also reads the object pins (granted as in tests/gd3_e2e_seed.py).
        with cls.admin.cursor() as cur:
            cur.execute(f"GRANT SELECT ON {', '.join(EXTRA_RO)} TO {d10.APP_ROLE}")

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute(f"REVOKE ALL ON {', '.join(EXTRA_RO)} FROM {d10.APP_ROLE}")
        super().tearDownClass()

    def built(self, env: dict[str, str] = API_ENV, *, runtime: str = "1", stub: str = "1") -> Deps:
        """build_deps exactly as the cr_api process does (test mode, application role), with fixed fresh facts and the
        test clock so the policy reads stable values."""
        process = {"PTT_META_GD3_API_TEST_MODE": "1", "PTT_META_TENANT_TEST_DATABASE_URL": d13._as_app(self.url),
                   STUB: stub}
        with umock.patch.dict(os.environ, process):
            deps = build_deps(environ={**env, GD3_STUB_RUNTIME: runtime})
        deps.facts = lambda _row: fresh()
        deps.clock = self.clock
        return deps

    def holds(self, cr: str) -> list[str]:
        row = self.one("SELECT checks FROM meta_policy_evaluations WHERE cr_id = %s ORDER BY evaluated_at DESC LIMIT 1", cr)
        checks = (row or [None])[0] or []
        if isinstance(checks, str):
            checks = json.loads(checks)
        return sorted({c.get("rule_id") for c in checks if isinstance(c, dict) and c.get("on_hold")})

    def monitoring(self, name: str, acct: str) -> tuple[str, str]:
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
        return cr, oid

    def draft(self, acct: str, name: str) -> str:
        oid = self.oid(name)
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("creator"), source="human",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, 100, 95)],
            action="decrease_budget", account_timezone=d10.HCM, ad_account_id=acct, currency="VND", risk_level="R2",
            environ=d10.CR_ONLY,
        ).change_request.id
        self.assertEqual(self.status(cr), "DRAFT")
        return cr


class TestApproveWithTheStubGate(_S21Case):
    def test_missing_gate_no_longer_holds_and_main_behaviour_is_kept_without_the_flag(self) -> None:
        acct = self.account("s21-gate")
        stubbed, legacy = self.pending(acct, "s21-gate-on"), self.pending(acct, "s21-gate-off")
        with block_outbound_network():
            status, body = self.api("POST", f"/change-requests/{stubbed}/approve", {}, deps=self.built())
        self.assertEqual(status, 200, body)
        self.assertEqual((body["states"], body["on_hold"]), (["APPROVED", "SCHEDULED"], False), body)
        self.assertEqual((self.status(stubbed), self.holds(stubbed)), ("SCHEDULED", []))
        status, body = self.api("POST", f"/change-requests/{legacy}/approve", {}, deps=self.built(runtime="0"))
        self.assertEqual(status, 200, body)
        self.assertEqual((self.status(legacy), self.holds(legacy)), ("ON_HOLD", ["WRITE_QUOTA"]))
        status, body = self.api("POST", f"/change-requests/{self.pending(acct, 's21-gate-nostub')}/approve", {},
                                deps=self.built(stub="0"))
        self.assertEqual((status, body["on_hold"]), (200, True), body)

    def test_quota_exhausted_still_holds(self) -> None:
        acct = self.account("s21-quota")
        cr = self.pending(acct, "s21-quota")
        deps = self.built()
        gate = deps.write_gate
        gate.ledger.spend(gate._key(TENANT_A, acct), LIMITED_POINTS, gate.now())
        status, body = self.api("POST", f"/change-requests/{cr}/approve", {}, deps=deps)
        self.assertEqual((status, body["on_hold"]), (200, True), body)
        self.assertEqual((self.status(cr), self.holds(cr)), ("ON_HOLD", ["WRITE_QUOTA"]))

    def test_k0_kill_switch_and_open_breaker_still_hold(self) -> None:
        acct = self.account("s21-stops")
        k0 = self.pending(acct, "s21-k0")
        status, body = self.api("POST", f"/change-requests/{k0}/approve", {}, deps=self.built({**API_ENV, K0: "1"}))
        self.assertEqual((status, body["on_hold"]), (200, True), body)
        self.assertEqual((self.status(k0), self.holds(k0)), ("ON_HOLD", ["KILL_SWITCH"]))

        killed = self.pending(acct, "s21-kill")
        self.exec("INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at) "
                  "VALUES (%s, %s, 'K3', %s, TRUE, 's2-1 test', 'a1', NOW())", str(uuid.uuid4()), TENANT_A, acct)
        try:
            status, body = self.api("POST", f"/change-requests/{killed}/approve", {}, deps=self.built())
            self.assertEqual((status, body["on_hold"]), (200, True), body)
            self.assertEqual((self.status(killed), self.holds(killed)), ("ON_HOLD", ["KILL_SWITCH"]))
        finally:
            self.exec("UPDATE meta_kill_switches SET active = FALSE, deactivated_at = NOW() WHERE tenant_id = %s "
                      "AND scope_id = %s AND active", TENANT_A, acct)

        # The account name carries the run id, so this open breaker touches no other test.
        broken = self.pending(acct, "s21-breaker")
        open_breaker(self.cb, tenant_id=TENANT_A, code="CB-01", reason="s2-1 test", scope="ad_account", scope_id=acct,
                     environ=API_ENV, now=self.clock())
        status, body = self.api("POST", f"/change-requests/{broken}/approve", {}, deps=self.built())
        self.assertEqual((status, body["on_hold"]), (200, True), body)
        self.assertEqual((self.status(broken), self.holds(broken)), ("ON_HOLD", ["WRITE_BREAKER"]))


class TestRollbackWithTheDbReader(_S21Case):
    def test_rollback_of_a_monitoring_stub_cr_creates_a_rollback_cr(self) -> None:
        cr, oid = self.monitoring("s21-rb", self.account("s21-rb"))
        with block_outbound_network():
            status, body = self.api("POST", f"/change-requests/{cr}/rollback", {}, actor="a1", deps=self.built())
        self.assertEqual((status, body.get("outcome")), (200, "created"), body)
        child = self.one("SELECT source, parent_cr_id::text FROM campaign_write_requests WHERE id = %s",
                         body["rollback_cr_id"])
        self.assertEqual(child, ("rollback", cr))

    def test_undo_inside_the_window(self) -> None:
        cr, _ = self.monitoring("s21-undo", self.account("s21-undo"))
        self.exec("UPDATE campaign_write_requests SET undo_until = %s WHERE id = %s", self.clock() + timedelta(hours=1), cr)
        status, body = self.api("POST", f"/change-requests/{cr}/undo", {}, actor="a1", deps=self.built())
        self.assertEqual((status, body.get("outcome")), (200, "created"), body)

    def test_later_write_on_the_object_is_object_changed(self) -> None:
        acct = self.account("s21-changed")
        cr, oid = self.monitoring("s21-changed", acct)
        other = self.draft(acct, "s21-changed-later")
        later = (self.clock() + timedelta(minutes=5)).isoformat()
        execution = {"finished_at": later, "items": {oid: {"field": "daily_budget", "value": 80, "expected": 95,
                                                            "state": "applied"}}}
        self.exec("UPDATE change_request_items SET object_id = %s WHERE cr_id = %s", oid, other)
        self.exec("UPDATE campaign_write_requests SET meta_response = %s::jsonb WHERE id = %s",
                  json.dumps({"execution": execution}), other)
        status, body = self.api("POST", f"/change-requests/{cr}/rollback", {}, actor="a1", deps=self.built())
        self.assertEqual((status, body.get("outcome"), body.get("reason")), (200, "not_valid", "object_changed"), body)
        self.assertIsNone(body["rollback_cr_id"])
        self.exec("UPDATE campaign_write_requests SET status = 'CANCELLED' WHERE id = %s", other)

    def test_reader_is_bound_to_the_tenant(self) -> None:
        cr, oid = self.monitoring("s21-iso", self.account("s21-iso"))
        reader = self.built().reader
        self.assertIsInstance(reader, DbStubReader)
        self.assertEqual(reader.for_tenant(TENANT_A).read(oid, "daily_budget"), (True, 95))
        self.assertEqual(reader.for_tenant(TENANT_B).read(oid, "daily_budget"), (False, None))
        self.assertEqual(self.api("POST", f"/change-requests/{cr}/rollback", {}, actor="b1", tenant=TENANT_B,
                                  deps=self.built())[0], 404)
        self.assertEqual(self.status(cr), "MONITORING")

    def test_new_flag_off_keeps_503(self) -> None:
        cr, _ = self.monitoring("s21-503", self.account("s21-503"))
        for deps in (self.built(runtime="0"), self.built(stub="0")):
            self.assertEqual(self.api("POST", f"/change-requests/{cr}/rollback", {}, actor="a1", deps=deps),
                             (503, {"error": "reader_unavailable"}))
        self.assertEqual(self.status(cr), "MONITORING")


class TestPolicyCheckOnPostgres(_S21Case):
    def test_draft_to_pending_approval_then_replay(self) -> None:
        acct = self.account("s21-pc")
        cr = self.draft(acct, "s21-pc")
        with block_outbound_network():
            status, body = self.api("POST", f"/change-requests/{cr}/policy-check", {}, deps=self.built())
        self.assertEqual((status, body["status"], body["replayed"]), (200, "PENDING_APPROVAL", False), body)
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        count = "SELECT COUNT(*) FROM meta_policy_evaluations WHERE cr_id = %s"
        self.assertEqual(self.one(count, cr)[0], 1)
        status, again = self.api("POST", f"/change-requests/{cr}/policy-check", {}, actor="a1", deps=self.built())
        self.assertEqual((status, again["status"], again["replayed"]), (200, "PENDING_APPROVAL", True))
        self.assertEqual(self.one(count, cr)[0], 1)

    def test_not_dependent_on_the_runtime_stub(self) -> None:
        cr = self.draft(self.account("s21-pc-off"), "s21-pc-off")
        status, body = self.api("POST", f"/change-requests/{cr}/policy-check", {}, deps=self.built(runtime="0"))
        self.assertEqual((status, body["status"]), (200, "PENDING_APPROVAL"), body)

    def test_roles_tenant_and_flags(self) -> None:
        cr = self.draft(self.account("s21-pc-roles"), "s21-pc-roles")
        deps = self.built()
        for actor in ("m1", "x1"):
            self.assertEqual(self.api("POST", f"/change-requests/{cr}/policy-check", {}, actor=actor, deps=deps),
                             (403, {"error": "role_forbidden"}))
        self.assertEqual(self.api("POST", f"/change-requests/{cr}/policy-check", {}, actor="b1", tenant=TENANT_B,
                                  deps=deps), (404, {"error": "not_found"}))
        off = self.built({k: v for k, v in API_ENV.items() if k != "PTT_META_AGENT_EXECUTOR_ENABLED"})
        self.assertEqual(self.api("POST", f"/change-requests/{cr}/policy-check", {}, deps=off),
                         (404, {"error": "gd3_executor_disabled"}))
        self.assertEqual(self.status(cr), "DRAFT")
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_policy_evaluations WHERE cr_id = %s", cr)[0], 0)


class TestSchemaAndRolesS21(_S21Case):
    def test_no_bypassrls_and_schema_unchanged(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", (d10.APP_ROLE,))
            self.assertEqual(cur.fetchone(), (False, False))
            cur.execute("SELECT rolname FROM pg_roles WHERE rolbypassrls AND NOT rolsuper")
            self.assertEqual(cur.fetchall(), [])
        after = [s for s in _snapshot(self.admin) if not s.startswith("rows|")]
        self.assertEqual(self.schema_before, after)


if __name__ == "__main__":
    unittest.main()
