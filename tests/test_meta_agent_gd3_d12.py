"""GĐ3 D12 (no DB): A1 draft roles, A2 multi-encoded status scan, then experiments / audiences / creative bandit.
No network, no model, no Meta, no real PII (every customer value below is fake and marked FAKE)."""
from __future__ import annotations

import json
import unittest
import uuid
from typing import Any

from ptt_meta.cr_api import DECIDE, ROUTES, Deps, Identity, dispatch
from ptt_meta.draft_gateway import MAX_DEPTH, find_non_paused
from tests.meta_agent_gd3_d7_support import CLIENT, TENANT, fresh
from tests.meta_agent_gd3_d11_support import CREATIVE, DraftBase, spec


def _encode(value: Any, times: int) -> Any:
    for _ in range(times):
        value = json.dumps(value)
    return value


# --- Part A1: the account manager cannot ask for a draft ------------------------------------------------------------


class DraftApiBase(DraftBase):
    def setUp(self) -> None:
        super().setUp()
        self.deps = Deps(repo=self.repo, environ=self.env, write_gate=self.gate, facts=lambda row: fresh(),
                         clock=self.clock, draft_data=self.data)

    def api(self, method: str, path: str, body: Any = None, *, actor: str = "m1", scope: Any = "*",
            tenant: str = TENANT, rid: str = "req-d12-api") -> tuple[int, dict[str, Any]]:
        who = Identity(tenant=tenant, actor=actor, kind="staff", request_id=rid, client_scope=scope)
        raw = b"" if body is None else json.dumps(body).encode()
        return dispatch(self.deps, who, method, path, {}, raw)


class TestA1DraftRoles(DraftApiBase):
    def test_route_table(self) -> None:
        roles = {route.name: route.roles for route in ROUTES}
        self.assertEqual(roles["draft.create"], DECIDE)
        self.assertEqual(roles["draft.preflight"], DECIDE)
        self.assertNotIn("account_manager", roles["draft.create"] | roles["draft.preflight"])
        self.assertIn("account_manager", roles["creative.upload"])
        self.assertIn("account_manager", roles["draft.detail"])

    def test_account_manager_is_refused_before_any_write(self) -> None:
        self.sink.events.clear()
        for path in ("/draft-campaigns", "/draft-campaigns/preflight"):
            with self.subTest(path=path):
                self.assertEqual(self.api("POST", path, spec(), actor="x1"), (403, {"error": "role_forbidden"}))
        self.assertEqual((self.store.rows, self.store.items, self.data.checks, self.fake.calls), ({}, [], [], []))
        self.assertFalse([e for e in self.sink.events if e.action.startswith(("gd3_api.draft", "draft."))])

    def test_account_manager_keeps_view_and_upload_check(self) -> None:
        status, body = self.api("POST", "/draft-campaigns", spec())
        self.assertEqual(status, 200, body)
        self.assertEqual(self.api("GET", f"/draft-campaigns/{body['cr_id']}", actor="x1")[0], 200)
        status, out = self.api("POST", "/creatives/upload", {"client_id": CLIENT, "creative_submission_id": CREATIVE},
                               actor="x1")
        self.assertEqual((status, out["status"]), (200, "checked"), out)

    def test_decide_roles_still_create(self) -> None:
        for actor in ("m1", "p1", "a1"):
            with self.subTest(actor=actor):
                status, body = self.api("POST", "/draft-campaigns", spec(idempotency_key=f"a1-{actor}"), actor=actor)
                self.assertEqual((status, body.get("status")), (200, "PENDING_APPROVAL"), body)


# --- Part A2: JSON text decoding to JSON text is scanned again -------------------------------------------------------


class TestA2MultiEncoded(unittest.TestCase):
    def test_active_at_every_depth_and_encoding(self) -> None:
        shapes = {
            "top": lambda v: {"x": v},
            "targeting": lambda v: {"adset": {"targeting": {"nested": v}}},
            "ads": lambda v: {"adsets": [{"status": "PAUSED", "ads": [{"status": "PAUSED", "creative": v}]}]},
        }
        for times in (2, 3):
            for name, wrap in shapes.items():
                for payload in ({"status": "ACTIVE"}, {"Effective_Status": "ACTIVE"}, {"a": {"configured_status": "X"}}):
                    with self.subTest(times=times, shape=name, payload=payload):
                        found = find_non_paused(wrap(_encode(payload, times)))
                        self.assertEqual(len(found), 1, found)
                        self.assertEqual(found[0].count("<json>"), times)

    def test_paused_encoded_is_not_refused(self) -> None:
        for times in (1, 2, 3):
            with self.subTest(times=times):
                self.assertEqual(find_non_paused({"x": _encode({"status": "PAUSED"}, times)}), [])
                self.assertEqual(find_non_paused({"x": _encode("plain text", times)}), [])

    def test_depth_limit_and_unreadable(self) -> None:
        deep = find_non_paused({"x": _encode({"status": "PAUSED"}, MAX_DEPTH + 2)})
        self.assertEqual(len(deep), 1)
        self.assertTrue(deep[0].endswith("<too_deep>"), deep)
        self.assertEqual(MAX_DEPTH, 12)
        broken = json.dumps('{"status": "ACTIVE"')
        self.assertEqual(find_non_paused({"x": broken}), ["$.x<json><unreadable_json>"])
        self.assertEqual(find_non_paused({"x": '"{\\"status\\": \\"ACT'}), ["$.x<unreadable_json>"])


class TestA2Api(DraftApiBase):
    def test_double_encoded_active_is_refused_with_audit(self) -> None:
        bodies = {
            "top": spec(status=_encode({"status": "ACTIVE"}, 1)),
            "headline": spec(headline=_encode({"status": "ACTIVE"}, 2)),
            "keywords": spec(keywords=[_encode({"adsets": [{"ads": [{"status": "ACTIVE"}]}]}, 3)]),
        }
        for name, body in bodies.items():
            with self.subTest(name=name):
                self.sink.events.clear()
                rid = f"req-d12-a2-{name}"
                status, out = self.api("POST", "/draft-campaigns", body, rid=rid)
                self.assertEqual((status, out["error"]), (400, "draft_status_not_paused"), out)
                event = [e for e in self.sink.events if e.action == "gd3_api.draft.refused"][0]
                self.assertEqual((event.request_id, event.tenant_id), (rid, TENANT))
        self.assertEqual((self.store.rows, self.fake.calls), ({}, []))


if __name__ == "__main__":
    unittest.main()
