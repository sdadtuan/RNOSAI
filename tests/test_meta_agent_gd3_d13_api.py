"""GĐ3 D13 part B: the internal API (ptt_meta/cr_api.py) in memory. Flags before the database, roles from
tenant_role_assignments, client and tenant isolation, strict input, no secret in an answer, request_id on every audit
event, outbox rows written once, signed identity on the Flask entry point. No DB, no network, no model, no Meta."""
from __future__ import annotations

import json
import time
import unittest
import uuid
from datetime import timedelta
from typing import Any
from unittest import mock as umock

from ptt_meta.alert_dispatch import ALERT_DISPATCH_FLAG
from ptt_meta.audit_stub import ListAuditSink, get_audit_sink, set_audit_sink
from ptt_meta.change_requests import ChangeItem
from ptt_meta.cr_api import DISABLED, FLAGS, ROUTES, Deps, Identity, dispatch
from ptt_meta.cr_api_signature import HEADERS, KEY_ENV, sign
from ptt_meta.cr_verify import MockReader
from ptt_meta.gd3_notify import MemoryOutbox, Notice, emit
from ptt_meta.l2_gate import FACT_KILL_ROLLBACK_TEST
from tests.meta_agent_gd3_d7_support import ACT, CLIENT, OTHER, TENANT, fresh
from tests.test_meta_agent_gd3_d10_autonomy import DEC, L2Base

OTHER_CLIENT = "d7000000-0000-4000-8000-0000000000cb"
L3 = "PTT_META_AGENT_L3_PLAYBOOKS_ENABLED"
ROLLBACK = "PTT_META_AGENT_ROLLBACK_ENABLED"
TOKEN = "PTT_META_AGENT_TOKEN_ROTATION_ENABLED"
PORTAL = "PTT_META_AGENT_PORTAL_SUMMARY_ENABLED"
FORGED = ("actor", "actor_id", "tenant_id", "role", "roles", "autonomy_level", "grant", "caps")


class NoDatabase:
    """A repo that fails the test when a route touches it."""

    def unit(self, tenant_id: str) -> Any:
        raise AssertionError("the database was touched while a flag is off")


class ApiBase(L2Base):
    def setUp(self) -> None:
        super().setUp()
        self.env.update({ROLLBACK: "1", L3: "1", TOKEN: "1", ALERT_DISPATCH_FLAG: "1"})
        self.store.role_assignments.append((OTHER, "p9", "approver"))
        self.outbox = MemoryOutbox()
        self.deps = Deps(repo=self.repo, environ=self.env, kill_store=self.ks, breaker_store=self.cb,
                         write_gate=self.gate, reader=MockReader(self.mock), facts=lambda row: fresh(), clock=self.clock,
                         outbox=self.outbox)
        self.sink = ListAuditSink()
        previous = get_audit_sink()
        set_audit_sink(self.sink)
        self.addCleanup(set_audit_sink, previous)

    def call(self, method: str, path: str, body: Any = None, *, actor: str = "p1", tenant: str = TENANT,
             scope: Any = "*", kind: str = "staff", client: str = "", query: dict[str, str] | None = None,
             deps: Deps | None = None, request_id: str | None = None) -> tuple[int, dict[str, Any]]:
        who = Identity(tenant=tenant, actor=actor, kind=kind, client=client, client_scope=scope,
                       request_id=request_id or f"req-{uuid.uuid4().hex[:12]}")
        raw = b"" if body is None else json.dumps(body).encode()
        return dispatch(deps or self.deps, who, method, path, query or {}, raw)

    def pending_cr(self, risk: str = "R1", submitted_by: str = "c1", oid: str = "as-1") -> str:
        cr = self.create([ChangeItem("adset", oid, 100, 95)], submitted_by=submitted_by, risk_level=risk,
                         key=uuid.uuid4().hex[:8])
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL")
        return cr


class TestFlagsFirst(ApiBase):
    def test_every_route_answers_404_disabled_without_touching_the_database(self) -> None:
        deps = Deps(repo=NoDatabase(), environ={})
        for route in ROUTES:
            path = route.pattern.pattern.strip("^$")
            for name, value in (("cr_id", CLIENT), ("ad_account_id", ACT), ("pending_id", CLIENT),
                                ("experiment_id", CLIENT), ("audience_id", CLIENT), ("run_id", CLIENT)):
                path = path.replace(f"(?P<{name}>[^/]+)", value)
            with self.subTest(route=route.name):
                status, body = self.call(route.method, path, {}, deps=deps,
                                         kind=route.kind, client=CLIENT if route.kind == "client" else "")
                self.assertEqual(status, 404)
                self.assertEqual(body["error"], DISABLED[route.flags[0]])

    def test_each_flag_alone_is_not_enough_for_approve(self) -> None:
        cr = self.pending_cr()
        for missing in ("cr_core", "approval"):
            env = {k: v for k, v in self.env.items() if k != FLAGS[missing]}
            status, body = self.call("POST", f"/change-requests/{cr}/approve", {}, deps=Deps(repo=NoDatabase(), environ=env))
            self.assertEqual((status, body["error"]), (404, DISABLED[missing]))
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_unknown_route_and_method(self) -> None:
        self.assertEqual(self.call("GET", "/nope")[0], 404)
        self.assertEqual(self.call("DELETE", "/change-requests")[0], 405)


class TestRolesAndInput(ApiBase):
    def test_no_role_in_tenant_is_403(self) -> None:
        self.assertEqual(self.call("GET", "/change-requests", actor="stranger"), (403, {"error": "role_forbidden"}))

    def test_account_manager_reads_but_does_not_approve(self) -> None:
        cr = self.pending_cr()
        status, body = self.call("GET", f"/change-requests/{cr}", actor="x1")
        self.assertEqual((status, body["access"]), (200, {"roles": ["account_manager"]}))
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/approve", {}, actor="x1")[1]["error"], "role_forbidden")
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_forged_identity_fields_are_rejected(self) -> None:
        cr = self.pending_cr()
        for key in FORGED:
            with self.subTest(field=key):
                status, body = self.call("POST", f"/change-requests/{cr}/approve", {key: "a1"})
                self.assertEqual((status, body["error"], body["fields"]), (400, "unknown_fields", [key]))
        status, body = self.call("GET", "/change-requests", query={"tenant_id": OTHER})
        self.assertEqual((status, body["error"]), (400, "unknown_fields"))
        self.assertEqual(self.store.approvals, [])

    def test_bad_ids_and_body(self) -> None:
        self.assertEqual(self.call("GET", "/change-requests/not-a-uuid")[1]["error"], "cr_id_invalid")
        status, body = dispatch(self.deps, Identity(TENANT, "p1", "staff", "req-12345678"), "POST",
                                f"/change-requests/{CLIENT}/reject", {}, b"[1]")
        self.assertEqual((status, body["error"]), (400, "body_invalid"))
        self.assertEqual(self.call("GET", "/change-requests", query={"limit": "999"})[1]["error"], "limit_invalid")
        self.assertEqual(self.call("GET", "/change-requests", query={"cursor": "x"})[1]["error"], "cursor_invalid")


class TestChangeRequests(ApiBase):
    def test_list_and_detail_scope(self) -> None:
        cr = self.pending_cr()
        status, body = self.call("GET", "/change-requests")
        self.assertEqual((status, [r["id"] for r in body["rows"]]), (200, [cr]))
        self.assertEqual(self.call("GET", "/change-requests", scope=frozenset({OTHER_CLIENT}))[1]["rows"], [])
        self.assertEqual(self.call("GET", f"/change-requests/{cr}", scope=frozenset({OTHER_CLIENT})),
                         (403, {"error": "client_scope_denied"}))
        self.assertEqual(self.call("GET", "/change-requests", scope=frozenset({OTHER_CLIENT}),
                                   query={"client_id": CLIENT})[1]["error"], "client_scope_denied")
        status, body = self.call("GET", f"/change-requests/{cr}", scope=frozenset({CLIENT}))
        detail = body["change_request"]
        self.assertEqual((status, detail["status"], detail["undo_open"]), (200, "PENDING_APPROVAL", False))
        self.assertTrue(detail["missing_steps"])

    def test_other_tenant_sees_404(self) -> None:
        cr = self.pending_cr()
        self.assertEqual(self.call("GET", f"/change-requests/{cr}", actor="p9", tenant=OTHER), (404, {"error": "not_found"}))
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/reject", {"reason": "x"}, actor="p9", tenant=OTHER)[0], 404)
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_get_writes_nothing(self) -> None:
        cr = self.pending_cr()
        before = (len(self.store.workflow.steps), len(self.store.approvals), len(self.store.evaluations))
        self.call("GET", "/change-requests")
        self.call("GET", f"/change-requests/{cr}")
        self.assertEqual((len(self.store.workflow.steps), len(self.store.approvals), len(self.store.evaluations)), before)
        self.assertEqual(self.outbox.rows, [])

    def test_approve_equals_the_direct_call_and_notifies_once(self) -> None:
        cr = self.pending_cr("R1")
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {"comment": "ok"}, actor="m1")
        self.assertEqual(status, 200, body)
        self.assertIn(body["status"], ("APPROVED", "SCHEDULED"))
        self.assertEqual(self.row(cr)["status"], body["status"])
        self.assertEqual([(r["channel"], r["dedupe_key"]) for r in self.outbox.rows],
                         [("in_app_ops", f"gd3:cr_approved:{cr}")])
        emit(Notice(TENANT, "cr_approved", cr, body["status"]), memory=self.outbox, environ=self.env)
        self.assertEqual(len(self.outbox.rows), 1)

    def test_creator_cannot_approve_and_duplicate_is_refused(self) -> None:
        self.store.role_assignments.append((TENANT, "c1", "approver"))
        cr = self.pending_cr("R2")
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/approve", {}, actor="c1"),
                         (403, {"error": "self_approval_forbidden"}))
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/approve", {}, actor="m1")[0], 200)
        again = self.call("POST", f"/change-requests/{cr}/approve", {}, actor="m1")[1]
        self.assertTrue(again["replayed"] if "replayed" in again else again["error"] == "duplicate_approval")
        self.assertEqual(len([a for a in self.store.approvals if a["approver_id"] == "m1"]), 1)

    def test_reject_needs_a_reason(self) -> None:
        cr = self.pending_cr()
        for body in ({}, {"reason": "   "}):
            self.assertEqual(self.call("POST", f"/change-requests/{cr}/reject", body), (400, {"error": "reason_required"}))
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")
        status, out = self.call("POST", f"/change-requests/{cr}/reject", {"reason": "ngân sách sai"})
        self.assertEqual((status, out["status"]), (200, "REJECTED"))
        self.assertEqual([r["dedupe_key"] for r in self.outbox.rows], [f"gd3:cr_rejected:{cr}"])

    def test_cancel_routes_by_status(self) -> None:
        cr = self.pending_cr()
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/cancel", {}, actor="m1")[1]["error"], "cancel_forbidden")
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/cancel", {}, actor="a1")[1]["status"], "CANCELLED")
        scheduled = self.scheduled(key="s1")
        no_executor = Deps(**{**self.deps.__dict__, "environ": {k: v for k, v in self.deps.environ.items()
                                                                 if k != FLAGS["executor"]}})
        self.assertEqual(self.call("POST", f"/change-requests/{scheduled}/cancel", {}, actor="a1", deps=no_executor),
                         (404, {"error": "gd3_executor_disabled"}))
        status, body = self.call("POST", f"/change-requests/{scheduled}/cancel", {"reason": "x"}, actor="a1")
        self.assertEqual((status, body["status"]), (200, "CANCELLED"))
        self.assertEqual(self.call("POST", f"/change-requests/{scheduled}/cancel", {}, actor="a1")[0], 409)

    def test_rollback_needs_a_reader_and_undo_needs_the_window(self) -> None:
        cr = self.monitoring()
        no_reader = Deps(**{**self.deps.__dict__, "reader": None, "notices": []})
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/rollback", {}, deps=no_reader),
                         (503, {"error": "reader_unavailable"}))
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/undo", {})[1]["error"], "undo_not_available")
        self.row(cr)["undo_until"] = self.clock() - timedelta(minutes=1)
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/undo", {})[1]["error"], "undo_window_closed")
        self.row(cr)["undo_until"] = self.clock() + timedelta(hours=1)
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/undo", {}, actor="c1")[1]["error"], "role_forbidden")
        self.assertEqual(self.call("POST", f"/change-requests/{cr}/undo", {}, actor="p1")[1]["error"], "rollback_forbidden")
        status, body = self.call("POST", f"/change-requests/{cr}/undo", {}, actor="a1")
        self.assertEqual((status, body["outcome"]), (200, "created"), body)
        self.assertEqual(body["rollback_waits_for_person"], body["rollback_status"] == "PENDING_APPROVAL")

    def test_no_secret_in_answers(self) -> None:
        cr = self.pending_cr()
        self.row(cr)["meta_response"] = {"execution": {"access_token": "EAAB-secret"}, "credential_ref": "vault:x"}
        text = json.dumps(self.call("GET", f"/change-requests/{cr}")[1])
        for needle in ("EAAB-secret", "credential_ref", "vault:x"):
            self.assertNotIn(needle, text)

    def test_request_id_on_every_audit_event(self) -> None:
        cr = self.pending_cr()
        self.sink.events.clear()
        self.call("POST", f"/change-requests/{cr}/reject", {"reason": "x"}, request_id="req-d13-audit-1")
        self.assertEqual([e.action for e in self.sink.events], ["gd3_api.cr.reject"])
        self.sink.events.clear()
        self.call("POST", "/kill-switches/activate", {"level": "K3", "scope_id": ACT, "client_id": CLIENT, "reason": "x"},
                  request_id="req-d13-audit-2")
        self.assertGreaterEqual(len(self.sink.events), 2)
        self.assertEqual({e.request_id for e in self.sink.events}, {"req-d13-audit-2"})
        self.sink.events.clear()
        self.call("GET", "/change-requests")
        self.assertEqual(self.sink.events, [])


class TestAutonomy(ApiBase):
    def test_fact_needs_evidence_and_an_admin(self) -> None:
        path = f"/autonomy/accounts/{ACT}/facts"
        base = {"client_id": CLIENT, "name": FACT_KILL_ROLLBACK_TEST, "passed": True}
        for detail in (None, {}, {"note": ""}, {"note": "  ", "link": None}, "text"):
            body = dict(base, **({} if detail is None else {"detail": detail}))
            self.assertEqual(self.call("POST", path, body, actor="a1"), (400, {"error": "evidence_required"}))
        self.assertEqual(self.call("POST", path, dict(base, detail={"note": "ok"}), actor="p1")[1]["error"], "role_forbidden")
        with self.repo.unit(TENANT) as unit:
            from ptt_meta.autonomy_promotion import ledger_records

            self.assertEqual(ledger_records(unit, CLIENT, ACT), [])
        status, body = self.call("POST", path, dict(base, detail={"note": "đã thử trên tài khoản test", "run": "r-1"}),
                                 actor="a1")
        self.assertEqual(status, 200, body)
        status, body = self.call("GET", f"/autonomy/accounts/{ACT}/ledger", query={"client_id": CLIENT})
        self.assertEqual([r["detail"]["run"] for r in body["records"]], ["r-1"])

    def test_gate_request_confirm_two_people(self) -> None:
        self.facts(DEC)["trust"]["score_date"] = self.clock().date()
        self.call("POST", f"/autonomy/accounts/{ACT}/facts",
                  {"client_id": CLIENT, "name": FACT_KILL_ROLLBACK_TEST, "passed": True, "detail": {"note": "ok"}}, actor="a1")
        status, gate = self.call("GET", f"/autonomy/accounts/{ACT}/l2-gate", query={"client_id": CLIENT, "action_type": DEC})
        self.assertEqual((status, len(gate["conditions"])), (200, 12))
        status, asked = self.call("POST", f"/autonomy/accounts/{ACT}/promotions", {"client_id": CLIENT, "action_type": DEC},
                                  actor="a1")
        self.assertEqual(status, 200, asked)
        confirm = f"/autonomy/accounts/{ACT}/promotions/{asked['pending_id']}/confirm"
        self.assertEqual(self.call("POST", confirm, {"client_id": CLIENT}, actor="a1")[0], 403)
        status, done = self.call("POST", confirm, {"client_id": CLIENT}, actor="p1")
        self.assertEqual(status, 200, done)

    def test_demote_needs_a_reason_and_notifies(self) -> None:
        path = f"/autonomy/accounts/{ACT}/demote"
        self.assertEqual(self.call("POST", path, {"client_id": CLIENT}, actor="m1")[1]["error"], "reason_required")
        status, body = self.call("POST", path, {"client_id": CLIENT, "reason": "xấu đi"}, actor="m1")
        self.assertEqual(status, 200, body)
        self.assertEqual([r["dedupe_key"].split(":")[1] for r in self.outbox.rows], ["autonomy_demoted"] * len(self.outbox.rows))
        self.assertEqual({r["channel"] for r in self.outbox.rows}, {"in_app_ops"})

    def test_client_scope_on_autonomy(self) -> None:
        status, body = self.call("GET", f"/autonomy/accounts/{ACT}/ledger", query={"client_id": CLIENT},
                                 scope=frozenset({OTHER_CLIENT}))
        self.assertEqual((status, body["error"]), (403, "client_scope_denied"))
        self.assertEqual(self.call("GET", f"/autonomy/accounts/bad-acc!/ledger", query={"client_id": CLIENT})[1]["error"],
                         "ad_account_id_invalid")


class TestSafety(ApiBase):
    def test_k0_is_not_reachable_and_k1_needs_admin_or_approver(self) -> None:
        self.assertEqual(self.call("POST", "/kill-switches/activate", {"level": "K0", "reason": "x"}, actor="a1"),
                         (403, {"error": "k0_not_via_api"}))
        self.assertEqual(self.call("POST", "/kill-switches/activate", {"level": "K1", "reason": "x"}, actor="m1")[1]["error"],
                         "role_forbidden")
        self.assertEqual(self.call("POST", "/kill-switches/activate", {"level": "K3", "scope_id": ACT}, actor="p1")[1]["error"],
                         "reason_required")
        status, body = self.call("POST", "/kill-switches/activate",
                                 {"level": "K3", "scope_id": ACT, "client_id": CLIENT, "reason": "dừng gấp"}, actor="p1")
        self.assertEqual((status, body["level"]), (200, "K3"), body)
        listed = self.call("GET", "/kill-switches")[1]
        self.assertEqual([(s["level"], s["scope_id"]) for s in listed["switches"]], [("K3", ACT)])
        self.assertEqual(listed["k0"], {"engaged": False})
        self.assertEqual(self.call("POST", "/kill-switches/deactivate",
                                   {"level": "K3", "scope_id": ACT, "client_id": CLIENT, "reason": "ok"}, actor="m1")[1]["error"],
                         "role_forbidden")

    def test_assigned_staff_must_name_a_client_in_scope(self) -> None:
        body = {"level": "K3", "scope_id": ACT, "reason": "x"}
        self.assertEqual(self.call("POST", "/kill-switches/activate", body, scope=frozenset({CLIENT}))[1]["error"],
                         "client_id_invalid")
        self.assertEqual(self.call("POST", "/kill-switches/activate", dict(body, client_id=OTHER_CLIENT),
                                   scope=frozenset({CLIENT}))[1]["error"], "client_scope_denied")
        self.assertEqual(self.call("POST", "/kill-switches/activate", {"level": "K2", "scope_id": OTHER_CLIENT, "reason": "x"},
                                   scope=frozenset({CLIENT}))[1]["error"], "client_scope_denied")

    def test_breakers_list_and_reset_need_a_reason(self) -> None:
        status, body = self.call("GET", "/breakers")
        self.assertEqual((status, len(body["catalog"])), (200, 11))
        self.assertEqual(self.call("POST", "/breakers/reset", {"code": "CB-01", "scope": "ad_account", "scope_id": ACT},
                                   actor="p1")[1]["error"], "reason_required")
        self.assertEqual(self.call("POST", "/breakers/reset", {"code": "CB-01", "reason": "x"}, actor="m1")[1]["error"],
                         "role_forbidden")

    def test_audit_and_tokens_are_for_admin_and_approver(self) -> None:
        for path in ("/audit", "/tokens", "/tokens/decrypt-log"):
            self.assertEqual(self.call("GET", path, actor="m1")[1]["error"], "role_forbidden")
            self.assertEqual(self.call("GET", path, actor="a1")[0], 200)
        self.assertEqual(self.call("GET", "/tokens/full-access", actor="a1"), (503, {"error": "database_unavailable"}))
        self.assertEqual(self.call("GET", "/audit", actor="a1", query={"action": "gd3_api.cr.reject"})[0], 200)
        for bad in ("Drop", "a;b", "x." * 6 + "y"):
            self.assertEqual(self.call("GET", "/audit", actor="a1", query={"action": bad})[1]["error"], "action_invalid")


class TestPortal(ApiBase):
    def test_portal_sees_only_its_executed_changes_without_internal_fields(self) -> None:
        self.env[PORTAL] = "1"
        done = self.monitoring()
        self.pending_cr(oid="as-2")
        status, body = self.call("GET", "/portal/changes", kind="client", client=CLIENT, actor="portal:u1")
        self.assertEqual((status, [r["id"] for r in body["rows"]]), (200, [done]))
        self.assertNotIn("access", body)
        self.assertEqual(set(body["rows"][0]), {"id", "status", "source", "action", "object_level", "old_value",
                                                "new_value", "currency", "executed_at", "parent_cr_id"})
        other = self.call("GET", "/portal/changes", kind="client", client=OTHER_CLIENT, actor="portal:u2")
        self.assertEqual(other[1]["rows"], [])
        self.assertEqual(self.call("GET", f"/change-requests/{done}", kind="client", client=CLIENT)[0], 404)

    def test_portal_flag_off(self) -> None:
        self.assertEqual(self.call("GET", "/portal/changes", kind="client", client=CLIENT),
                         (404, {"error": "portal_summary_disabled"}))


class TestNotifications(ApiBase):
    def test_flags_and_zalo(self) -> None:
        notice = Notice(TENANT, "cr_failed", CLIENT, "FAILED")
        self.assertEqual(emit(notice, memory=self.outbox, environ={}), {"skipped": "notifications_disabled"})
        out = emit(notice, memory=self.outbox, environ={**self.env, "PTT_META_AGENT_ZALO_ENABLED": "1"})
        self.assertEqual((out, sorted(r["channel"] for r in self.outbox.rows)), ({"written": 2}, ["in_app_ops", "zalo"]))

    def test_a_failing_outbox_never_breaks_the_answer(self) -> None:
        def broken() -> Any:
            raise RuntimeError("db down")

        deps = Deps(**{**self.deps.__dict__, "outbox": None, "connect": broken, "notices": []})
        cr = self.pending_cr()
        status, body = self.call("POST", f"/change-requests/{cr}/reject", {"reason": "x"}, deps=deps)
        self.assertEqual((status, body["status"]), (200, "REJECTED"))
        self.assertEqual(deps.notices, [{"event": "cr_rejected", "error": "RuntimeError"}])


class TestSignedEntry(ApiBase):
    KEY = "test-only-gd3-key"

    def headers(self, method: str, path: str, body: bytes, **over: str) -> dict[str, str]:
        values = {"tenant": TENANT, "client": "", "client_scope": "*", "actor": "p1", "kind": "staff",
                  "request_id": "req-signed-0001", "timestamp": str(int(time.time())), "nonce": uuid.uuid4().hex}
        values.update(over)
        sig = sign(self.KEY, method, path, body, values["tenant"], values["client"], values["client_scope"],
                   values["actor"], values["kind"], values["request_id"], values["timestamp"], values["nonce"])
        return {**{HEADERS[k]: v for k, v in values.items()}, HEADERS["signature"]: sig}

    def test_signature_required_and_request_id_echoed(self) -> None:
        from ptt_meta.cr_api import create_app

        app = create_app(lambda: self.deps).test_client()
        path = "/api/v1/meta-gd3/change-requests"
        with umock.patch.dict("os.environ", {KEY_ENV: self.KEY}):
            self.assertEqual(app.get(path).status_code, 401)
            ok = app.get(path, headers=self.headers("GET", path, b""))
            self.assertEqual((ok.status_code, ok.headers["X-Request-Id"]), (200, "req-signed-0001"))
            forged = self.headers("GET", path, b"")
            forged[HEADERS["request_id"]] = "req-forged-0002"
            self.assertEqual(app.get(path, headers=forged).status_code, 401)
            replay = self.headers("GET", path, b"")
            self.assertEqual(app.get(path, headers=replay).status_code, 200)
            self.assertEqual(app.get(path, headers=replay).status_code, 401)
            self.assertEqual(app.get(path, headers={**self.headers("GET", path, b""), "X-Tenant-Id": OTHER}).status_code, 200)
        with umock.patch.dict("os.environ", {KEY_ENV: ""}):
            self.assertEqual(app.get(path, headers=self.headers("GET", path, b"")).get_json(), {"error": "gd3_api_key_unset"})

    def test_shared_vector_with_nest(self) -> None:
        sig = sign("vector-key", "POST", "/api/v1/meta-gd3/change-requests/x/reject", b'{"reason":"r"}', TENANT, "",
                   "*", "u1", "staff", "req-vector-0001", "1700000000", "n1")
        self.assertEqual(sig, VECTOR)


VECTOR = "4306241a72c0ccfcbc33b3dfef98e25236f43ea4a0d7b843c2ac192d103e57b7"


if __name__ == "__main__":
    unittest.main()
