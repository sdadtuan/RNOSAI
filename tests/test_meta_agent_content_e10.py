"""Content Agent E10 unit tests. Fake clock and Graph. No database and no network."""
from __future__ import annotations

import unittest
from datetime import datetime, timezone
from pathlib import Path

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.content_insights import (
    INSIGHTS_FLAG,
    METRIC_SET_VERSION,
    insights_enabled,
    parse_insight_metrics,
)
from ptt_meta.content_insights_api import dispatch_insights
from ptt_meta.content_insights_worker import LOCK_KEY, run_once
from ptt_meta.content_publish_graph import PublishGraphClient, PublishGraphError
from ptt_meta.content_ranking import OBJECTIVE_METRIC, percentile_of
from ptt_meta.policy_params import CONTENT_POLICY_DEFAULTS, policy_param
from tests.meta_agent_net_guard import block_outbound_network

CLOCK = datetime(2026, 12, 30, 2, 0, tzinfo=timezone.utc)
ROOT = Path(__file__).resolve().parents[1]
PUBLISH = "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED"


class _Deps:
    def __init__(self, environ, connect=None):
        self.environ = environ
        self.connect = connect
        self.clock = lambda: CLOCK


class _Who:
    kind = "staff"
    tenant = "ea000000-0000-4000-8000-00000000000a"
    actor = "admin-a"
    client = ""
    client_scope = "*"


class TestFlagAndRoutes(unittest.TestCase):
    def test_flag_off_is_404_before_database(self) -> None:
        def boom():
            raise AssertionError("database opened")

        status, body = dispatch_insights(
            _Deps({PUBLISH: "1"}, connect=boom), _Who(), "GET", "/content-insights/me", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "content_insights_disabled"))

    def test_publish_flag_off_is_404(self) -> None:
        def boom():
            raise AssertionError("database opened")

        status, body = dispatch_insights(
            _Deps({INSIGHTS_FLAG: "1"}, connect=boom), _Who(), "GET", "/content-insights/posts",
            {"client_id": "ea000000-0000-4000-8000-0000000000ca"}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "content_insights_disabled"))

    def test_kind_client_is_404(self) -> None:
        who = _Who()
        who.kind = "client"
        status, body = dispatch_insights(
            _Deps({PUBLISH: "1", INSIGHTS_FLAG: "1"}, connect=lambda: None), who, "GET",
            "/content-insights/me", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "not_found"))

    def test_bad_uuid_is_refused_before_database(self) -> None:
        def boom():
            raise AssertionError("database opened")

        status, body = dispatch_insights(
            _Deps({PUBLISH: "1", INSIGHTS_FLAG: "1"}, connect=boom), _Who(), "POST",
            "/content-insights/boost-proposals/not-a-uuid/confirm", {}, b"{}",
        )
        self.assertEqual((status, body["error"]), (400, "invalid_id"))

    def test_flag_reader_defaults_off(self) -> None:
        self.assertFalse(content_flag_enabled(INSIGHTS_FLAG, {}))
        self.assertFalse(insights_enabled({INSIGHTS_FLAG: "1"}))
        self.assertTrue(insights_enabled({INSIGHTS_FLAG: "1", PUBLISH: "1"}))

    def test_worker_does_not_run_when_flag_off(self) -> None:
        result = run_once(connect=lambda: (_ for _ in ()).throw(AssertionError("db")), environ={})
        self.assertEqual(result, {"ran": False, "reason": "content_insights_disabled"})

    def test_insights_lock_is_unused_elsewhere(self) -> None:
        self.assertEqual(LOCK_KEY, 81726010)
        publish = (ROOT / "ptt_meta" / "content_publish_worker.py").read_text(encoding="utf-8")
        self.assertNotIn("81726010", publish)


class TestMetricsAndRanking(unittest.TestCase):
    def test_missing_metric_stays_null(self) -> None:
        metrics = parse_insight_metrics(
            {"data": [{"name": "post_impressions_unique", "values": [{"value": 9}]}]},
            {"reach": "post_impressions_unique", "engagement": "post_engaged_users", "clicks": "post_clicks"},
        )
        self.assertEqual(metrics["reach"], 9)
        self.assertIsNone(metrics["engagement"])
        self.assertIsNone(metrics["clicks"])
        self.assertEqual(METRIC_SET_VERSION, "e10-v21-organic")

    def test_objective_maps_to_rank_metric(self) -> None:
        self.assertEqual(OBJECTIVE_METRIC["awareness"], "reach")
        self.assertEqual(OBJECTIVE_METRIC["engagement"], "engagement")
        self.assertEqual(OBJECTIVE_METRIC["lead"], "clicks")
        self.assertEqual(OBJECTIVE_METRIC["sales"], "clicks")

    def test_percentile_uses_the_same_sample(self) -> None:
        self.assertGreater(percentile_of(30, [10, 20, 30]), percentile_of(10, [10, 20, 30]))

    def test_policy_defaults_keep_unset_caps_null(self) -> None:
        keys = {row.key: row.value for row in CONTENT_POLICY_DEFAULTS}
        self.assertIsNone(keys["content.top_post_percentile"])
        self.assertIsNone(keys["content.insights_min_posts_for_ranking"])
        self.assertIsNone(keys["content.boost_default_daily_budget"])
        self.assertIsNone(keys["content.boost_max_daily_budget"])
        self.assertIsNone(keys["content.boost_max_monthly_budget"])
        self.assertIsNone(keys["content.boost_budget_currency"])
        self.assertEqual(keys["content.insights_lookback_days"], 28)
        self.assertEqual(keys["PB-15"]["enabled"], False)
        self.assertEqual(policy_param("content.boost_proposal_ttl_hours").value, 72)


class TestGraphTransport(unittest.TestCase):
    def test_insights_get_uses_facebook_host_and_header_token(self) -> None:
        seen: list[tuple[str, str, dict[str, str]]] = []

        def transport(method, url, headers, body):
            seen.append((method, url, dict(headers)))
            return 200, {"data": []}

        client = PublishGraphClient(transport=transport, environ={"PTT_META_GRAPH_VERSION": "v21.0"})
        with block_outbound_network():
            client.request("GET", "/123456/insights", "secret-token", query={"metric": "reach"})
        self.assertEqual(seen[0][0], "GET")
        self.assertIn("graph.facebook.com", seen[0][1])
        self.assertNotIn("secret-token", seen[0][1])
        self.assertEqual(seen[0][2]["Authorization"], "OAuth secret-token")
        self.assertNotIn("/me/", seen[0][1])

    def test_no_transport_calls_nothing(self) -> None:
        client = PublishGraphClient(environ={"PTT_META_GRAPH_VERSION": "v21.0"})
        with self.assertRaises(PublishGraphError) as caught:
            client.request("GET", "/123456/insights", "secret-token")
        self.assertEqual(caught.exception.code, "transport_missing")

    def test_net_guard_blocks_graph(self) -> None:
        with block_outbound_network():
            status, body = dispatch_insights(_Deps({}), _Who(), "GET", "/content-insights/me", {}, b"")
        self.assertEqual(status, 404)

    def test_ads_modules_untouched(self) -> None:
        for name in ("kill_switches.py", "circuit_breakers.py", "draft_campaigns.py", "preflight.py"):
            text = (ROOT / "ptt_meta" / name).read_text(encoding="utf-8")
            self.assertNotIn("content_boost_proposals", text)
            self.assertNotIn("content_insights", text)


if __name__ == "__main__":
    unittest.main()
