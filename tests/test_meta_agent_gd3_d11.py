"""GĐ3 D11 (no DB): server-side facts for cr_api (part A1). No network, no model, no Meta."""
from __future__ import annotations

import json
import unittest
import uuid
from types import SimpleNamespace
from typing import Any

from ptt_meta.change_requests import ChangeItem
from ptt_meta.cr_api import Deps, Identity, dispatch
from ptt_meta.cr_api_facts import DECIDE_CAP, caps_for_roles, cr_api_facts, in_client_scope, server_facts
from ptt_meta.cr_approvals import approve_change_request
from tests.meta_agent_gd3_d7_support import CLIENT, TENANT
from tests.test_meta_agent_gd3_d13_api import OTHER_CLIENT, ApiBase

ALL_ROLES = ("admin_tenant", "approver", "media_buyer", "account_manager", "client_viewer", "client_approver")


class TestFactPieces(unittest.TestCase):
    def test_caps_only_for_decide_roles(self) -> None:
        for role in ALL_ROLES:
            with self.subTest(role=role):
                expected = [DECIDE_CAP] if role in ("admin_tenant", "approver", "media_buyer") else []
                self.assertEqual(caps_for_roles([role]), expected)
        self.assertEqual(caps_for_roles([]), [])
        self.assertEqual(caps_for_roles(["account_manager", "client_viewer", "client_approver"]), [])

    def test_client_scope_fails_closed(self) -> None:
        self.assertTrue(in_client_scope("*", CLIENT))
        self.assertTrue(in_client_scope(frozenset({CLIENT.upper()}), CLIENT))
        self.assertTrue(in_client_scope([CLIENT], CLIENT.upper()))
        self.assertFalse(in_client_scope(frozenset({OTHER_CLIENT}), CLIENT))
        self.assertFalse(in_client_scope(frozenset(), CLIENT))
        self.assertFalse(in_client_scope(None, CLIENT))
        self.assertFalse(in_client_scope("all", CLIENT))
        self.assertFalse(in_client_scope("*", ""))
        self.assertFalse(in_client_scope("*", None))


class FactsApiBase(ApiBase):
    def setUp(self) -> None:
        super().setUp()
        self.deps.facts = None
        self.deps.server_facts = cr_api_facts

    def human_cr(self, risk: str = "R2") -> str:
        cr = self.create([ChangeItem("adset", f"as-{uuid.uuid4().hex[:6]}", 100, 95)], submitted_by="c1",
                         risk_level=risk, key=uuid.uuid4().hex[:8], source="human")
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL")
        return cr

    def facts_for(self, cr: str, actor: str, scope: Any = "*", body: dict[str, Any] | None = None) -> dict[str, Any]:
        who = Identity(tenant=TENANT, actor=actor, kind="staff", request_id="req-facts-1", client_scope=scope)
        call = SimpleNamespace(who=who, deps=self.deps, body=body or {}, query={}, now=self.clock())
        return cr_api_facts(call, self.row(cr))


class TestServerFacts(FactsApiBase):
    def test_caps_come_from_tenant_roles_never_from_the_body(self) -> None:
        cr = self.human_cr()
        forged = {"caps": [DECIDE_CAP], "in_client_scope": True, "data_age_minutes": 1, "actor": "p1"}
        self.assertEqual(self.facts_for(cr, "x1", body=forged)["caps"], [])
        self.assertEqual(self.facts_for(cr, "stranger", body=forged)["caps"], [])
        self.assertEqual(self.facts_for(cr, "p1")["caps"], [DECIDE_CAP])
        self.assertEqual(self.facts_for(cr, "m1")["caps"], [DECIDE_CAP])
        self.assertEqual(self.facts_for(cr, "a1")["caps"], [DECIDE_CAP])

    def test_client_scope_and_missing_snapshot(self) -> None:
        cr = self.human_cr()
        self.assertTrue(self.facts_for(cr, "p1", scope=frozenset({CLIENT.upper()}))["in_client_scope"])
        self.assertFalse(self.facts_for(cr, "p1", scope=frozenset({OTHER_CLIENT}))["in_client_scope"])
        self.assertFalse(self.facts_for(cr, "p1", scope=frozenset())["in_client_scope"])
        self.assertIsNone(self.facts_for(cr, "p1")["data_age_minutes"])

    def test_role_removed_mid_way_loses_the_cap(self) -> None:
        cr = self.human_cr()
        self.assertEqual(self.facts_for(cr, "p1")["caps"], [DECIDE_CAP])
        self.store.role_assignments[:] = [r for r in self.store.role_assignments if r[1] != "p1"]
        self.assertEqual(self.facts_for(cr, "p1")["caps"], [])
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {})
        self.assertEqual((status, body["error"]), (403, "role_forbidden"))
        self.assertEqual(self.store.approvals, [])

    def test_tenant_b_reads_no_role_of_tenant_a(self) -> None:
        cr = self.human_cr()
        with self.repo.unit("d7000000-0000-4000-8000-00000000000b") as unit:
            facts = server_facts(unit, self.row(cr), actor="p1", client_scope="*", now=self.clock())
        self.assertEqual(facts["caps"], [])


class TestApproveWithServerFacts(FactsApiBase):
    def test_r2_approval_passes_the_cap_step_like_the_direct_call(self) -> None:
        api, twin = self.human_cr(), self.human_cr()
        status, body = self.call("POST", f"/change-requests/{api}/approve", {"comment": "ok"})
        self.assertEqual(status, 200, body)
        with self.repo.unit(TENANT) as unit:
            facts = server_facts(unit, self.row(twin), actor="p1", client_scope="*", now=self.clock())
        direct = approve_change_request(self.repo, tenant_id=TENANT, cr_id=twin, actor_id="p1", action={},
                                        context=facts, environ=self.env, now=self.clock(),
                                        stores={"kill_switch_store": self.ks, "breaker_store": self.cb,
                                                "write_gate": self.gate})
        self.assertEqual(body["states"], list(direct.states))
        self.assertEqual(body["states"][:2], ["APPROVED", "SCHEDULED"])
        self.assertEqual(self.row(api)["status"], self.row(twin)["status"])
        decisions = [e["decision"] for e in self.store.evaluations if e["cr_id"] == api]
        self.assertFalse(any("DENY" in d for d in decisions), decisions)

    def test_r3_needs_two_different_people(self) -> None:
        cr = self.human_cr("R3")
        status, first = self.call("POST", f"/change-requests/{cr}/approve", {}, actor="p1")
        self.assertEqual((status, first["status"]), (200, "PENDING_APPROVAL"))
        self.assertEqual(first["missing_steps"], [["media_buyer"]])
        status, again = self.call("POST", f"/change-requests/{cr}/approve", {}, actor="p1")
        self.assertEqual((status, again["replayed"], again["status"]), (200, True, "PENDING_APPROVAL"))
        status, second = self.call("POST", f"/change-requests/{cr}/approve", {}, actor="m1")
        self.assertEqual(status, 200, second)
        self.assertEqual(second["states"][:2], ["APPROVED", "SCHEDULED"])
        self.assertEqual(sorted(a["approver_id"] for a in self.store.approvals if a["cr_id"] == cr), ["m1", "p1"])

    def test_staff_outside_the_client_scope_and_forged_body(self) -> None:
        cr = self.human_cr()
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {}, scope=frozenset({OTHER_CLIENT}))
        self.assertEqual((status, body["error"]), (403, "client_scope_denied"))
        for key in ("caps", "in_client_scope", "data_age_minutes", "actor", "tenant_id", "role"):
            with self.subTest(field=key):
                status, body = self.call("POST", f"/change-requests/{cr}/approve", {key: True})
                self.assertEqual((status, body["error"]), (400, "unknown_fields"))
        self.assertEqual([a for a in self.store.approvals if a["cr_id"] == cr], [])
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_agent_cr_without_snapshot_stays_blocked_on_freshness(self) -> None:
        cr = self.pending_cr("R2")
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {})
        self.assertEqual((status, body["error"]), (409, "approval_blocked_by_policy"))
        self.assertTrue(body["decision_code"].startswith("DENY(E_STALE_DATA)"), body)
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_kill_switch_still_holds_after_the_signature(self) -> None:
        from ptt_meta.kill_switches import activate_kill_switch

        activate_kill_switch(self.ks, tenant_id=TENANT, level="K1", scope_id=None, actor="a1", reason="test",
                             cr_repo=self.repo, environ=self.env)
        cr = self.human_cr()
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {})
        self.assertEqual(status, 200, body)
        self.assertTrue(body["on_hold"])
        self.assertEqual(body["states"][-1], "ON_HOLD")

    def test_injected_facts_still_win_for_tests(self) -> None:
        cr = self.human_cr()
        deps = Deps(repo=self.repo, environ=self.env, kill_store=self.ks, breaker_store=self.cb, write_gate=self.gate,
                    facts=lambda row: {"caps": []}, server_facts=cr_api_facts, clock=self.clock)
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {}, deps=deps)
        self.assertEqual((status, body["error"]), (409, "approval_blocked_by_policy"))
        self.assertTrue(json.dumps(body).count("CAP"))


if __name__ == "__main__":
    unittest.main()
