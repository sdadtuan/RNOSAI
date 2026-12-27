"""Content Agent E9 unit tests. Fake clock and Graph. No database and no network."""
from __future__ import annotations

import ast
import unittest
from datetime import datetime, timezone
from pathlib import Path

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.content_breaker import evaluate_cb12
from ptt_meta.content_kill import K6_FLAG, evaluate_publish_kill, graph_object_missing, safety_enabled
from ptt_meta.content_publish_graph import PublishGraphError
from ptt_meta.content_publish import publish_gate_check, publishing_policy
from ptt_meta.content_safety_api import dispatch_safety
from ptt_meta.policy_params import CONTENT_POLICY_DEFAULTS, policy_param
from tests.meta_agent_net_guard import block_outbound_network

CLOCK = datetime(2026, 12, 29, 2, 0, tzinfo=timezone.utc)
ROOT = Path(__file__).resolve().parents[1]
PUBLISH = "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED"


class _Deps:
    def __init__(self, environ, connect=None):
        self.environ = environ
        self.connect = connect
        self.clock = lambda: CLOCK


class _Who:
    kind = "staff"
    tenant = "e9000000-0000-4000-8000-00000000000a"
    actor = "admin-a"
    client = ""
    client_scope = "*"


class TestFlagAndRoutes(unittest.TestCase):
    def test_flag_off_is_404_before_database(self) -> None:
        def boom():
            raise AssertionError("database opened")

        status, body = dispatch_safety(
            _Deps({PUBLISH: "1"}, connect=boom), _Who(), "GET", "/content-safety/me", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "content_safety_disabled"))

    def test_publish_flag_off_is_404(self) -> None:
        def boom():
            raise AssertionError("database opened")

        status, body = dispatch_safety(
            _Deps({K6_FLAG: "1"}, connect=boom), _Who(), "POST", "/content-safety/kill-switches/activate", {},
            b'{"scope":"tenant","reason":"x"}',
        )
        self.assertEqual((status, body["error"]), (404, "content_safety_disabled"))

    def test_kind_client_is_404(self) -> None:
        who = _Who()
        who.kind = "client"
        status, body = dispatch_safety(
            _Deps({PUBLISH: "1", K6_FLAG: "1"}, connect=lambda: None), who, "GET", "/content-safety/me", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "not_found"))

    def test_bad_uuid_is_refused_before_database(self) -> None:
        def boom():
            raise AssertionError("database opened")

        status, body = dispatch_safety(
            _Deps({PUBLISH: "1", K6_FLAG: "1"}, connect=boom), _Who(), "POST",
            "/content-safety/post-requests/not-a-uuid/approve", {}, b"{}",
        )
        self.assertEqual((status, body["error"]), (400, "invalid_id"))

    def test_flag_reader_defaults_off(self) -> None:
        self.assertFalse(content_flag_enabled(K6_FLAG, {}))
        self.assertFalse(safety_enabled({K6_FLAG: "1"}))
        self.assertTrue(safety_enabled({K6_FLAG: "1", PUBLISH: "1"}))

    def test_e8_gate_unchanged_when_e9_off(self) -> None:
        self.assertTrue(publish_gate_check({PUBLISH: "1"}))
        self.assertFalse(publish_gate_check({}))

    def test_kill_read_error_fails_closed(self) -> None:
        class Boom:
            def execute(self, *_args, **_kwargs):
                raise RuntimeError("db down")

            def fetchone(self):
                return None

            def fetchall(self):
                return []

        decision = evaluate_publish_kill(
            Boom(), "e9000000-0000-4000-8000-00000000000a",
            "e9000000-0000-4000-8000-0000000000ca", None,
            {PUBLISH: "1", K6_FLAG: "1"},
        )
        self.assertTrue(decision.blocked)
        self.assertTrue(decision.unknown)
        self.assertEqual(decision.reason, "kill_state_unknown")
        breaker = evaluate_cb12(Boom(), "e9000000-0000-4000-8000-00000000000a",
                                "e9000000-0000-4000-8000-0000000000t1", {PUBLISH: "1", K6_FLAG: "1"})
        self.assertTrue(breaker.blocked)
        self.assertEqual(breaker.reason, "breaker_state_unknown")

    def test_policy_defaults(self) -> None:
        keys = {row.key: row.value for row in CONTENT_POLICY_DEFAULTS}
        self.assertEqual(keys["publishing.kill_sla_seconds"], 60)
        self.assertEqual(keys["publishing.breaker_consecutive_failures"], 3)
        self.assertEqual(policy_param("publishing.kill_sla_seconds").value, 60)
        cleaned = publishing_policy({})
        self.assertEqual(cleaned["publishing.kill_sla_seconds"], 60)
        self.assertEqual(cleaned["publishing.breaker_consecutive_failures"], 3)


class TestGraphMissing(unittest.TestCase):
    def test_missing_object_requires_404_or_code_100_subcode_33(self) -> None:
        self.assertTrue(graph_object_missing(PublishGraphError("graph_error", http_status=404)))
        self.assertTrue(graph_object_missing(PublishGraphError(
            "graph_error", http_status=400, meta_code=100, meta_subcode=33,
            message="Unsupported get request.",
        )))
        self.assertFalse(graph_object_missing(PublishGraphError(
            "graph_error", http_status=403, meta_code=200,
            message="Permissions error: does not exist or missing",
        )))
        self.assertFalse(graph_object_missing(PublishGraphError(
            "graph_error", http_status=400, meta_code=100,
            message="Object does not exist",
        )))
        self.assertFalse(graph_object_missing(PublishGraphError(
            "graph_error", http_status=400, meta_code=4,
            message="Application request limit reached",
        )))


class TestStaticGuards(unittest.TestCase):
    def test_kill_switches_module_untouched_levels(self) -> None:
        text = (ROOT / "ptt_meta" / "kill_switches.py").read_text(encoding="utf-8")
        self.assertIn('LEVELS = (LEVEL_K0, LEVEL_K1, LEVEL_K2, LEVEL_K3, LEVEL_K4, LEVEL_K5)', text)
        self.assertNotIn("K6", text.split("LEVELS", 1)[1][:80])

    def test_breaker_catalog_has_no_cb12(self) -> None:
        text = (ROOT / "ptt_meta" / "circuit_breakers.py").read_text(encoding="utf-8")
        self.assertNotIn("CB-12", text)

    def test_no_is_ai_generated_false_outside_r3(self) -> None:
        allowed = {ROOT / "ptt_meta" / "content_post_requests.py"}
        for path in (ROOT / "ptt_meta").glob("content_*.py"):
            if path in allowed:
                continue
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("is_ai_generated\": False", text)
            self.assertNotIn("is_ai_generated=False", text)
            self.assertNotIn('"is_ai_generated": False', text)

    def test_published_delete_only_in_r3_module(self) -> None:
        queue = (ROOT / "ptt_meta" / "content_publish_queue.py").read_text(encoding="utf-8")
        self.assertIn("DELETE", queue)
        tree = ast.parse(queue)
        self.assertTrue(any(isinstance(node, ast.FunctionDef) and node.name == "cancel_scheduled_on_meta" for node in ast.walk(tree)))
        r3 = (ROOT / "ptt_meta" / "content_post_requests.py").read_text(encoding="utf-8")
        self.assertIn('graph.request("DELETE"', r3)

    def test_net_guard_blocks_graph(self) -> None:
        with block_outbound_network():
            status, body = dispatch_safety(
                _Deps({}), _Who(), "GET", "/content-safety/me", {}, b"",
            )
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main()
