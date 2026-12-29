"""Content Agent E8 unit tests. Fake clock and Graph. No database and no network."""
from __future__ import annotations

import ast
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.content_publish import (
    PUBLISH_FLAG,
    REAL_FLAG,
    ContentPublish,
    PublishError,
    classify_graph_error,
    parse_filter_instant,
    parse_reschedule_instant,
    publish_enabled,
    publish_gate_check,
    publishing_policy,
)
from ptt_meta.content_publish_api import dispatch_publish
from ptt_meta.content_publish_graph import GRAPH_HOST, PublishGraphClient, PublishGraphError
from ptt_meta.content_publish_worker import run_once
from ptt_meta.policy_params import CONTENT_POLICY_DEFAULTS, POLICY_DEFAULTS, policy_param
from tests.meta_agent_net_guard import block_outbound_network

CLOCK = datetime(2026, 12, 28, 2, 0, tzinfo=timezone.utc)
TOKEN = "fake-e8-unit-token"
ROOT = Path(__file__).resolve().parents[1]


class _Deps:
    def __init__(self, environ, connect=None, transport=None, decrypt=None, media=None):
        self.environ = environ
        self.connect = connect
        self.clock = lambda: CLOCK
        self.content_publish_transport = transport
        self.content_publish_decrypt = decrypt
        self.content_publish_media_url = media


class _Who:
    kind = "staff"
    tenant = "e8000000-0000-4000-8000-00000000000a"
    actor = "admin-a"
    client = ""
    client_scope = "*"


class FakePublishGraph:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.urls: list[str] = []
        self.headers: list[dict[str, str]] = []
        self.quota_total = 37
        self.quota_usage = 2
        self.created: dict[str, dict[str, Any]] = {}
        self.fail_next: tuple[int, dict[str, Any]] | None = None
        self.fail_always: tuple[int, dict[str, Any]] | None = None
        self.raise_after_create: BaseException | None = None
        self.raise_before_create: BaseException | None = None
        self.raise_on_get: BaseException | None = None
        self.raise_on_photo_n: int | None = None
        self.feed_lookup_payload: dict[str, Any] | None = None
        self.feed_lookup_fail: tuple[int, dict[str, Any]] | None = None
        self.container_status_queues: dict[str, list[str]] = {}
        self.ig_status_sequence: list[str] = []
        self.force_container_status_once: str | None = None
        self._photo_posts = 0

    def __call__(
        self,
        method: str,
        url: str,
        headers: dict[str, str],
        body: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        parsed = urlparse(url)
        self.urls.append(url)
        self.headers.append(dict(headers))
        parts = parsed.path.strip("/").split("/", 1)
        clean = "/" + (parts[1] if len(parts) > 1 else parts[0])
        self.calls.append({"method": method, "path": clean, "body": dict(body or {})})
        if parsed.hostname != GRAPH_HOST:
            return 400, {"error": {"code": 1}}
        if TOKEN in url or "access_token" in url:
            return 400, {"error": {"code": 1}}
        if self.fail_always is not None:
            return self.fail_always
        if self.fail_next is not None:
            status, payload = self.fail_next
            self.fail_next = None
            return status, payload
        if method == "GET" and clean.endswith("/content_publishing_limit"):
            return 200, {"data": [{"quota_usage": self.quota_usage, "config": {"quota_total": self.quota_total}}]}
        if method == "GET" and (clean.endswith("/feed") or clean.endswith("/media")):
            if self.feed_lookup_fail is not None:
                return self.feed_lookup_fail
            if self.feed_lookup_payload is not None:
                return 200, dict(self.feed_lookup_payload)
            rows = []
            for key, value in self.created.items():
                row = {"id": key, **value}
                row.setdefault("created_time", "2026-12-28T02:00:00+00:00")
                row.setdefault("timestamp", "2026-12-28T02:00:00+00:00")
                rows.append(row)
            return 200, {"data": rows}
        if method == "GET":
            if self.raise_on_get is not None:
                exc = self.raise_on_get
                self.raise_on_get = None
                raise exc
            object_key = clean.lstrip("/")
            stored = self.created.get(object_key, {})
            queue = self.container_status_queues.get(object_key)
            if queue is not None and queue:
                status_code = queue.pop(0)
                return 200, {
                    "id": object_key,
                    "status_code": status_code,
                    "permalink": "https://example.invalid/p/1",
                    "created_time": "2026-12-28T04:00:00+0000",
                }
            status_code = stored.get("status_code", "FINISHED")
            if self.force_container_status_once and object_key in self.created:
                status_code = self.force_container_status_once
                self.force_container_status_once = None
            elif (
                self.ig_status_sequence
                and object_key in self.created
                and "/feed" not in clean
                and not clean.endswith("/media")
                and "content_publishing_limit" not in clean
            ):
                status_code = self.ig_status_sequence.pop(0)
            return 200, {
                "id": object_key,
                "permalink": "https://example.invalid/p/1",
                "is_published": stored.get("is_published", False),
                "scheduled_publish_time": stored.get("scheduled_publish_time"),
                "status_code": status_code,
                "is_ai_generated": stored.get("is_ai_generated"),
                "created_time": "2026-12-28T04:00:00+0000",
            }
        existing = clean.lstrip("/")
        if existing in self.created:
            self.created[existing].update(dict(body or {}))
            return 200, {"id": existing, "success": True, "post_id": existing}
        if method == "POST" and clean.endswith("/photos"):
            self._photo_posts += 1
            if self.raise_on_photo_n is not None and self._photo_posts == self.raise_on_photo_n:
                self.raise_on_photo_n = None
                raise ConnectionResetError("reset")
        if self.raise_before_create is not None:
            exc = self.raise_before_create
            self.raise_before_create = None
            raise exc
        object_id = f"obj{len(self.created) + 1}"
        stored = dict(body or {})
        stored.setdefault("created_time", "2026-12-28T02:00:00+00:00")
        stored.setdefault("timestamp", "2026-12-28T02:00:00+00:00")
        self.created[object_id] = stored
        if self.raise_after_create is not None:
            exc = self.raise_after_create
            self.raise_after_create = None
            raise exc
        return 200, {"id": object_id, "post_id": object_id, "video_id": object_id}


class TestFlagAndRoutes(unittest.TestCase):
    def test_flag_off_is_404_before_database_or_decrypt(self) -> None:
        def boom():
            raise AssertionError("database opened")

        def decrypt(_blob):
            raise AssertionError("token decrypted")

        status, body = dispatch_publish(
            _Deps({}, connect=boom, decrypt=decrypt), _Who(), "POST", "/content-publish/jobs", {},
            b'{"client_id":"e8000000-0000-4000-8000-0000000000ca"}',
        )
        self.assertEqual((status, body["error"]), (404, "content_publish_disabled"))

    def test_kind_client_is_404(self) -> None:
        who = _Who()
        who.kind = "client"
        status, body = dispatch_publish(
            _Deps({PUBLISH_FLAG: "1"}, connect=lambda: None), who, "GET", "/content-publish/jobs", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "not_found"))

    def test_bad_uuid_is_refused_before_database(self) -> None:
        def boom():
            raise AssertionError("database opened")

        status, body = dispatch_publish(
            _Deps({PUBLISH_FLAG: "1"}, connect=boom), _Who(), "GET",
            "/content-publish/jobs/not-a-uuid", {"client_id": _Who.tenant}, b"",
        )
        self.assertEqual((status, body["error"]), (400, "invalid_id"))

    def test_flag_reader_defaults_off(self) -> None:
        self.assertFalse(publish_enabled({}))
        self.assertTrue(publish_enabled({PUBLISH_FLAG: "1"}))
        self.assertFalse(content_flag_enabled(REAL_FLAG, {}))

    def test_worker_flag_off_does_not_open_database(self) -> None:
        def boom():
            raise AssertionError("database opened")

        result = run_once(connect=boom, environ={})
        self.assertEqual(result, {"ran": False, "reason": "content_publish_disabled"})

    def test_client_scope_none_is_fail_closed(self) -> None:
        service = ContentPublish(lambda: None)
        self.assertFalse(service._scope_allows(None, "e8000000-0000-4000-8000-0000000000ca"))
        self.assertFalse(service._scope_allows([], "e8000000-0000-4000-8000-0000000000ca"))
        self.assertTrue(service._scope_allows("*", "e8000000-0000-4000-8000-0000000000ca"))

    def test_real_flag_does_not_create_a_network_path(self) -> None:
        client = PublishGraphClient(transport=None, environ={REAL_FLAG: "1", "PTT_META_GRAPH_VERSION": "v21.0"})
        self.assertFalse(client.available)
        with self.assertRaises(PublishGraphError) as caught:
            client.request("GET", "/111222", TOKEN)
        self.assertEqual(caught.exception.code, "transport_missing")


class TestGraphWriter(unittest.TestCase):
    def test_records_requests_and_keeps_token_in_header(self) -> None:
        fake = FakePublishGraph()
        client = PublishGraphClient(transport=fake, environ={"PTT_META_GRAPH_VERSION": "v21.0"})
        with block_outbound_network():
            client.request("POST", "/111222/feed", TOKEN, {"message": "xin chao", "published": False})
            client.request("GET", "/17890001/content_publishing_limit", TOKEN, query={"fields": "quota_usage,config"})
        self.assertTrue(all(urlparse(url).hostname == GRAPH_HOST for url in fake.urls))
        self.assertTrue(all("graph.instagram.com" not in url for url in fake.urls))
        self.assertTrue(all(headers.get("Authorization") == f"OAuth {TOKEN}" for headers in fake.headers))
        self.assertTrue(all(TOKEN not in url for url in fake.urls))
        self.assertTrue(all("?" not in row["path"] for row in client.requests))
        self.assertNotIn("/me", [row["path"] for row in client.requests])

    def test_refuses_me_as_instagram_user_id(self) -> None:
        fake = FakePublishGraph()
        client = PublishGraphClient(transport=fake, environ={"PTT_META_GRAPH_VERSION": "v21.0"})
        with self.assertRaises(PublishGraphError) as caught:
            client.request("POST", "/me/media", TOKEN, {"image_url": "https://example.invalid/a.jpg"})
        self.assertEqual(caught.exception.code, "ig_user_id_invalid")
        self.assertEqual(fake.calls, [])

    def test_missing_transport_does_not_call_network(self) -> None:
        client = PublishGraphClient(transport=None, environ={"PTT_META_GRAPH_VERSION": "v21.0"})
        with block_outbound_network():
            with self.assertRaises(PublishGraphError) as caught:
                client.request("GET", "/111222", TOKEN)
        self.assertEqual(caught.exception.code, "transport_missing")


class TestPolicyAndErrors(unittest.TestCase):
    def test_publishing_defaults_stay_out_of_ads_catalogue(self) -> None:
        keys = {row.key for row in CONTENT_POLICY_DEFAULTS}
        self.assertIn("publishing.fb_mode", keys)
        self.assertEqual(policy_param("publishing.fb_mode").value, "meta_scheduled")
        self.assertEqual(policy_param("publishing.fb_push_ahead_hours").value, 24)
        self.assertEqual(policy_param("publishing.ig_container_lead_minutes").value, 30)
        self.assertIsNone(policy_param("publishing.ig_quota_reserve").value)
        self.assertIsNone(policy_param("publishing.max_late_minutes").value)
        self.assertTrue(policy_param("ai_disclosure.require_verified_before_publish").value)
        self.assertEqual(
            policy_param("ai_disclosure.fb_feed_method").value,
            "edit_after_create_then_verify_or_manual",
        )
        self.assertEqual(policy_param("publishing.max_attempts").value, 5)
        self.assertTrue(keys.isdisjoint({row.key for row in POLICY_DEFAULTS}))

    def test_invalid_policy_falls_back_to_safe_defaults(self) -> None:
        cleaned = publishing_policy({
            "publishing.ig_container_lead_minutes": 0,
            "publishing.fb_push_ahead_hours": 900,
            "publishing.fb_mode": "meta_scheduled",
        })
        self.assertEqual(cleaned["publishing.ig_container_lead_minutes"], 30)
        self.assertEqual(cleaned["publishing.fb_push_ahead_hours"], 24)

    def test_error_classification(self) -> None:
        self.assertEqual(classify_graph_error(4, None), "E_RATE_LIMIT")
        self.assertEqual(classify_graph_error(17, None), "E_RATE_LIMIT")
        self.assertEqual(classify_graph_error(32, None), "E_RATE_LIMIT")
        self.assertEqual(classify_graph_error(613, None), "E_RATE_LIMIT")
        self.assertEqual(classify_graph_error(80004, None), "E_RATE_LIMIT")
        self.assertEqual(classify_graph_error(190, None), "E_AUTH")
        self.assertEqual(classify_graph_error(100, None), "E_META_VALIDATION")
        self.assertEqual(classify_graph_error(None, 503), "E_TRANSIENT")

    def test_publish_gate_only_checks_e8_flag(self) -> None:
        self.assertFalse(publish_gate_check({}))
        self.assertTrue(publish_gate_check({PUBLISH_FLAG: "1"}))

    def test_publish_modules_do_not_hardcode_ig_quota_50_or_100(self) -> None:
        files = list((ROOT / "ptt_meta").glob("content_publish*.py"))
        self.assertTrue(files)
        for path in files:
            tree = ast.parse(path.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.Constant) and node.value in {50, 100}:
                    self.fail(f"{path.name} hardcodes quota {node.value}")

    def test_no_path_sets_is_ai_generated_false(self) -> None:
        for path in (ROOT / "ptt_meta").glob("content_publish*.py"):
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("is_ai_generated=false", text.replace(" ", "").lower())
            self.assertNotIn('"is_ai_generated": False', text)
            self.assertNotIn("'is_ai_generated': False", text)


class TestDispatchUnexpected(unittest.TestCase):
    def test_unexpected_error_is_500_without_traceback(self) -> None:
        def boom():
            raise RuntimeError("secret-token-should-not-leak")

        with mock.patch("ptt_meta.content_publish_api.logger") as logged:
            status, body = dispatch_publish(
                _Deps({PUBLISH_FLAG: "1"}, connect=boom), _Who(), "GET", "/content-publish/me", {}, b"",
            )
        self.assertEqual(status, 500)
        self.assertEqual(body["error"], "content_publish_failed")
        self.assertNotIn("secret-token-should-not-leak", str(body))
        self.assertNotIn("Traceback", str(body))
        self.assertTrue(logged.exception.called or logged.error.called)


class TestReviewParsers(unittest.TestCase):
    def test_bad_list_filter_is_400(self) -> None:
        with self.assertRaises(PublishError) as caught:
            parse_filter_instant("not-a-date")
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.code, "planned_at_invalid")

    def test_reschedule_rejects_date_only(self) -> None:
        with self.assertRaises(PublishError) as caught:
            parse_reschedule_instant("2026-12-29")
        self.assertEqual(caught.exception.status, 400)
        parsed = parse_reschedule_instant("2026-12-29T04:00:00+00:00")
        self.assertEqual(parsed.tzinfo, timezone.utc)

    def test_db_error_does_not_map_infrastructure_to_400(self) -> None:
        service = ContentPublish(lambda: None)

        class Infra(Exception):
            pgcode = "08006"

        with self.assertRaises(Infra):
            service._db_error(Infra())
        mapped = service._db_error(type("Data", (Exception,), {"pgcode": "23505"})())
        self.assertEqual(mapped.status, 409)

    def test_transport_reset_is_unknown(self) -> None:
        def boom(method, url, headers, body):
            raise ConnectionResetError("reset")

        client = PublishGraphClient(transport=boom, environ={"PTT_META_GRAPH_VERSION": "v21.0"})
        with self.assertRaises(PublishGraphError) as caught:
            client.request("POST", "/123/feed", TOKEN, {"message": "x"})
        self.assertEqual(caught.exception.code, "transport_unknown")
