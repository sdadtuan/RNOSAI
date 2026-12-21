"""S2-1 (no DB): cr_api dry-run wiring. build_deps flag matrix (WriteQuotaGate on MetaWriteMock, never a transport;
the reader of stub writes), the value that reader derives, rollback / undo through the API without 503, and the
server-to-server policy-check route (roles, client scope, tenant, flags, replay, AC-27 lock).
No DB, no network, no model, no Meta."""
from __future__ import annotations

import json
import os
import unittest
import uuid
from datetime import timedelta
from typing import Any
from unittest import mock as umock

import tests.test_meta_agent_gd3_d13_api as d13api
import tests.test_meta_agent_gd3_hotfix_ac27 as ac27
from ptt_meta.agent_flags import CATALOG, GD3_STUB_RUNTIME, gd3_flag_names, gd3_stub_runtime_enabled
from ptt_meta.change_requests import ChangeItem, ChangeRequestError
from ptt_meta.cr_api import PROMOTE, ROUTES, Deps, Identity, build_deps, dispatch
from ptt_meta.cr_api_runtime import STUB_ACCESS_TIER, DbStubReader, current_value, stub_runtime_enabled
from ptt_meta.executor import ExecutorError, _mock_of
from ptt_meta.write_gateway import WriteQuotaGate
from tests.meta_agent_gd3_d7_support import CLIENT, EXECUTOR, OTHER, TENANT, fresh
from tests.meta_agent_net_guard import block_outbound_network

STUB = "PTT_META_CAMPAIGN_WRITE_STUB"
TEST_DB = {"PTT_META_GD3_API_TEST_MODE": "1",
           "PTT_META_TENANT_TEST_DATABASE_URL": "postgresql://s21@127.0.0.1:55999/s21_unit_test"}


def _deps(flag: str | None, stub: str | None) -> Deps:
    env = {} if flag is None else {GD3_STUB_RUNTIME: flag}
    process = {**TEST_DB, **({} if stub is None else {STUB: stub})}
    with umock.patch.dict(os.environ, process, clear=False):
        if stub is None:
            os.environ.pop(STUB, None)
        return build_deps(environ=env)


class TestFlag(unittest.TestCase):
    def test_new_flag_is_off_by_default_and_outside_the_gd3_catalog(self) -> None:
        self.assertFalse(gd3_stub_runtime_enabled({}))
        for raw in ("0", "", "off", "no", "2"):
            self.assertFalse(gd3_stub_runtime_enabled({GD3_STUB_RUNTIME: raw}), raw)
        for raw in ("1", "true", " On "):
            self.assertTrue(gd3_stub_runtime_enabled({GD3_STUB_RUNTIME: raw}), raw)
        self.assertNotIn(GD3_STUB_RUNTIME, [f.name for f in CATALOG])
        self.assertNotIn(GD3_STUB_RUNTIME, gd3_flag_names())
        self.assertEqual(len(gd3_flag_names()), 16)

    def test_runtime_needs_both_the_flag_and_the_write_stub(self) -> None:
        with umock.patch.dict(os.environ, {STUB: "1"}):
            self.assertTrue(stub_runtime_enabled({GD3_STUB_RUNTIME: "1"}))
            self.assertFalse(stub_runtime_enabled({}))
        with umock.patch.dict(os.environ, {STUB: "0"}):
            self.assertFalse(stub_runtime_enabled({GD3_STUB_RUNTIME: "1"}))


class TestBuildDepsMatrix(unittest.TestCase):
    def test_flag_off_keeps_main_behaviour(self) -> None:
        for stub in (None, "0", "1"):
            with self.subTest(stub=stub):
                deps = _deps(None, stub)
                self.assertEqual((deps.write_gate, deps.reader), (None, None))
                deps = _deps("0", stub)
                self.assertEqual((deps.write_gate, deps.reader), (None, None))

    def test_flag_on_without_the_write_stub_still_none(self) -> None:
        for stub in (None, "0"):
            with self.subTest(stub=stub):
                deps = _deps("1", stub)
                self.assertEqual((deps.write_gate, deps.reader), (None, None))

    def test_flag_and_stub_give_a_mock_gate_and_the_db_reader(self) -> None:
        deps = _deps("1", "1")
        gate = deps.write_gate
        self.assertIsInstance(gate, WriteQuotaGate)
        self.assertIsNone(gate.transport)
        self.assertIsNotNone(_mock_of(gate))  # the executor accepts it: mock only
        self.assertTrue(gate._persist_calls)
        self.assertEqual(gate._tier, STUB_ACCESS_TIER)
        self.assertIs(gate.kill_switch_store, deps.kill_store)
        self.assertIs(gate.breaker_store, deps.breaker_store)
        self.assertIsInstance(deps.reader, DbStubReader)
        self.assertIs(deps.reader.repo, deps.repo)

    def test_executor_still_refuses_a_gate_with_a_transport(self) -> None:
        gate = WriteQuotaGate(transport=object(), mock=None, environ={})
        with self.assertRaises(ExecutorError) as caught:
            _mock_of(gate)
        self.assertEqual(caught.exception.code, "write_transport_not_allowed")


def _row(cr: str, entry: dict[str, Any], *, created: str = "2026-12-19T00:00:00+00:00",
         finished: str | None = None) -> dict[str, Any]:
    return {"cr_id": cr, "created_at": created, "executed_at": None, "finished_at": finished, "entry": entry}


class TestCurrentValue(unittest.TestCase):
    def test_latest_applied_write_wins(self) -> None:
        rows = [
            _row("a", {"field": "daily_budget", "value": 95, "expected": 100, "state": "applied"},
                 finished="2026-12-19T01:00:00+00:00"),
            _row("b", {"field": "daily_budget", "value": 80, "expected": 95, "state": "applied"},
                 finished="2026-12-19T03:00:00+00:00"),
            _row("c", {"field": "daily_budget", "value": 70, "expected": 80, "state": "failed"},
                 finished="2026-12-19T04:00:00+00:00"),
        ]
        self.assertEqual(current_value(rows, "daily_budget"), (True, 80))

    def test_earliest_expected_when_nothing_applied(self) -> None:
        rows = [
            _row("late", {"field": "daily_budget", "value": 50, "expected": 90, "state": "planned"},
                 created="2026-12-19T05:00:00+00:00"),
            _row("early", {"field": "daily_budget", "value": 60, "expected": 100, "state": "failed"},
                 created="2026-12-19T01:00:00+00:00"),
        ]
        self.assertEqual(current_value(rows, "daily_budget"), (True, 100))

    def test_no_data_or_other_field_is_missing(self) -> None:
        self.assertEqual(current_value([], "daily_budget"), (False, None))
        rows = [_row("a", {"field": "status", "value": "PAUSED", "expected": "ACTIVE", "state": "applied"})]
        self.assertEqual(current_value(rows, "daily_budget"), (False, None))
        self.assertEqual(current_value([_row("a", "not-a-dict")], "daily_budget"), (False, None))  # type: ignore[arg-type]

    def test_unbound_reader_refuses(self) -> None:
        with self.assertRaises(ChangeRequestError) as caught:
            DbStubReader(repo=None).read("as-1", "daily_budget")
        self.assertEqual(caught.exception.code, "reader_tenant_required")


class StubApiBase(d13api.ApiBase):
    def setUp(self) -> None:
        super().setUp()
        self.stub_deps = Deps(**{**self.deps.__dict__, "reader": DbStubReader(self.repo), "notices": []})

    def later_write(self, oid: str, value: Any, expected: Any) -> str:
        """Another stub write on the same object, finished after the original one."""
        other = self.create([ChangeItem("adset", f"tmp-{uuid.uuid4().hex[:6]}", expected, value)],
                            key=uuid.uuid4().hex[:8])
        for item in self.store.items:
            if item["cr_id"] == other:
                item["object_id"] = oid
        later = (self.clock() + timedelta(minutes=5)).isoformat()
        self.row(other)["meta_response"] = {"execution": {"finished_at": later, "items": {
            oid: {"field": "daily_budget", "value": value, "expected": expected, "state": "applied"}}}}
        return other


class TestStubReaderThroughTheApi(StubApiBase):
    def test_reader_sees_the_stub_write_and_only_for_its_tenant(self) -> None:
        cr = self.monitoring()
        self.assertEqual(self.stub_deps.reader.for_tenant(TENANT).read("as-1", "daily_budget"), (True, 95))
        self.assertEqual(self.stub_deps.reader.for_tenant(OTHER).read("as-1", "daily_budget"), (False, None))
        self.assertEqual(self.stub_deps.reader.for_tenant(TENANT).read("as-unknown", "daily_budget"), (False, None))
        self.assertEqual(self.row(cr)["status"], "MONITORING")

    def test_rollback_creates_a_rollback_cr_instead_of_503(self) -> None:
        cr = self.monitoring()
        with block_outbound_network():
            status, body = self.call("POST", f"/change-requests/{cr}/rollback", {}, actor="a1", deps=self.stub_deps)
        self.assertEqual((status, body["outcome"]), (200, "created"), body)
        self.assertTrue(body["rollback_cr_id"])
        child = self.row(body["rollback_cr_id"])
        self.assertEqual((child["source"], str(child["parent_cr_id"])), ("rollback", cr))

    def test_undo_inside_the_window_creates_a_rollback_cr(self) -> None:
        cr = self.monitoring()
        self.row(cr)["undo_until"] = self.clock() + timedelta(hours=1)
        status, body = self.call("POST", f"/change-requests/{cr}/undo", {}, actor="a1", deps=self.stub_deps)
        self.assertEqual((status, body["outcome"]), (200, "created"), body)

    def test_object_changed_after_the_write_is_not_valid(self) -> None:
        cr = self.monitoring()
        self.later_write("as-1", 80, 95)
        status, body = self.call("POST", f"/change-requests/{cr}/rollback", {}, actor="a1", deps=self.stub_deps)
        self.assertEqual((status, body["outcome"], body["reason"]), (200, "not_valid", "object_changed"), body)
        self.assertIsNone(body["rollback_cr_id"])

    def test_without_the_reader_the_answer_stays_503(self) -> None:
        cr = self.monitoring()
        none = Deps(**{**self.deps.__dict__, "reader": None, "notices": []})
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/rollback", {}, actor="a1", deps=none),
                         (503, {"error": "reader_unavailable"}))

    def test_reader_errors_fail_closed(self) -> None:
        cr = self.monitoring()

        class Broken:
            def unit(self, tenant_id: str) -> Any:
                raise RuntimeError("db down")

        broken = Deps(**{**self.deps.__dict__, "reader": DbStubReader(Broken()), "notices": []})
        status, body = self.call("POST", f"/change-requests/{cr}/rollback", {}, actor="a1", deps=broken)
        self.assertEqual((status, body["outcome"], body["reason"]), (200, "not_valid", "read_failed"), body)


class PolicyCheckBase(ac27.AncestryBase):
    def setUp(self) -> None:
        super().setUp()
        self.store.role_assignments.append((OTHER, "p9", "approver"))
        self.deps = Deps(repo=self.repo, environ=self.env, write_gate=self.gate, facts=lambda row: fresh(),
                         clock=self.clock)

    def check(self, cr: str, *, actor: str = "p1", tenant: str = TENANT, scope: Any = "*", body: Any = None,
              deps: Deps | None = None) -> tuple[int, dict[str, Any]]:
        who = Identity(tenant=tenant, actor=actor, kind="staff", request_id=f"s21-{uuid.uuid4().hex[:12]}",
                       client_scope=scope)
        raw = b"" if body is None else json.dumps(body).encode()
        return dispatch(deps or self.deps, who, "POST", f"/change-requests/{cr}/policy-check", {}, raw)

    def evaluations(self, cr: str) -> int:
        return len([e for e in self.store.evaluations if e["cr_id"] == cr])


class TestPolicyCheckRoute(PolicyCheckBase):
    def test_route_is_promote_only_behind_cr_core_and_executor(self) -> None:
        route = {r.name: r for r in ROUTES}["cr.policy_check"]
        self.assertEqual((route.method, route.flags, route.roles, route.body, route.kind),
                         ("POST", ("cr_core", "executor"), PROMOTE, frozenset(), "staff"))

    def test_draft_goes_to_pending_approval_and_a_second_call_is_a_replay(self) -> None:
        cr = self.budget("pc-pending")
        twin = self.budget("pc-twin", oid="as-twin")
        self.assertEqual(self.row(cr)["status"], "DRAFT")
        with block_outbound_network():
            status, body = self.check(cr)
        self.assertEqual(status, 200, body)
        self.assertEqual((body["cr_id"], body["status"], body["replayed"]), (cr, "PENDING_APPROVAL", False))
        self.assertEqual(body["status"], self.policy(twin))
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")
        self.assertEqual(self.evaluations(cr), 1)
        status, again = self.check(cr, actor="a1")
        self.assertEqual((status, again["status"], again["replayed"]), (200, "PENDING_APPROVAL", True))
        self.assertEqual(self.evaluations(cr), 1)

    def test_ac27_lock_rejects_by_policy(self) -> None:
        self.store.performance.append(ac27.perf(None, "as-9", "cmp-1", level="adset"))
        exp_id = self.running()
        cr = self.budget("pc-locked", oid="as-9")
        status, body = self.check(cr)
        self.assertEqual((status, body["status"]), (200, "REJECTED_BY_POLICY"), body)
        self.assertTrue(body["decision_code"])
        self.assertEqual(self.lock(cr)["experiment_ids"], [exp_id])
        self.assertEqual(self.check(cr)[1]["status"], "REJECTED_BY_POLICY")

    def test_not_draft_answers_the_current_status(self) -> None:
        cr = self.budget("pc-walked")
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL")
        self.assertEqual(self.check(cr), (200, {"ok": True, "cr_id": cr, "status": "PENDING_APPROVAL",
                                                "decision_code": None, "replayed": True,
                                                "access": {"roles": ["approver"]}}))
        self.assertEqual(self.evaluations(cr), 0)

    def test_media_buyer_and_account_manager_are_refused(self) -> None:
        cr = self.budget("pc-roles")
        for actor in ("m1", "x1"):
            with self.subTest(actor=actor):
                self.assertEqual(self.check(cr, actor=actor), (403, {"error": "role_forbidden"}))
        self.assertEqual(self.row(cr)["status"], "DRAFT")

    def test_client_scope_tenant_and_body(self) -> None:
        cr = self.budget("pc-scope")
        self.assertEqual(self.check(cr, scope=frozenset({str(uuid.uuid4())})), (403, {"error": "client_scope_denied"}))
        self.assertEqual(self.check(cr, scope=frozenset({CLIENT}))[0], 200)
        other = self.budget("pc-tenant", oid="as-t")
        self.assertEqual(self.check(other, actor="p9", tenant=OTHER), (404, {"error": "not_found"}))
        self.assertEqual(self.row(other)["status"], "DRAFT")
        status, body = self.check(other, body={"actor": "a1"})
        self.assertEqual((status, body["error"], body["fields"]), (400, "unknown_fields", ["actor"]))

    def test_executor_flag_off_is_404_and_nothing_changes(self) -> None:
        cr = self.budget("pc-off")
        env = {k: v for k, v in self.env.items() if k != EXECUTOR}
        off = Deps(**{**self.deps.__dict__, "environ": env})
        self.assertEqual(self.check(cr, deps=off), (404, {"error": "gd3_executor_disabled"}))
        self.assertEqual((self.row(cr)["status"], self.evaluations(cr)), ("DRAFT", 0))


if __name__ == "__main__":
    unittest.main()
