"""Content Agent E7 unit tests. Fake clock and Graph. No database and no network."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from ptt_meta.content_channel_audit import aud33_clean, evaluate_target
from ptt_meta.content_channels import CHANNEL_FLAG, channels_enabled
from ptt_meta.content_channels_api import dispatch_channels
from ptt_meta.content_channels_graph import ChannelGraphError, ChannelGraphReader
from tests.meta_agent_net_guard import block_outbound_network

CLOCK = datetime(2026, 12, 25, 2, 0, tzinfo=timezone.utc)
TOKEN = "fake-e7-unit-token"


class _Deps:
    def __init__(self, environ, connect=None, transport=None, decrypt=None):
        self.environ = environ
        self.connect = connect
        self.clock = lambda: CLOCK
        self.content_channel_transport = transport
        self.content_channel_decrypt = decrypt


class _Who:
    kind = "staff"
    tenant = "e7000000-0000-4000-8000-00000000000a"
    actor = "admin-a"
    client = ""
    client_scope = "*"


class FakeGraph:
    def __init__(self) -> None:
        self.paths: list[str] = []
        self.urls: list[str] = []
        self.headers: list[dict[str, str]] = []

    def __call__(self, url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        parsed = urlparse(url)
        self.urls.append(url)
        self.headers.append(dict(headers))
        parts = parsed.path.strip("/").split("/", 1)
        clean = "/" + (parts[1] if len(parts) > 1 else parts[0])
        self.paths.append(clean)
        if parsed.hostname != "graph.facebook.com":
            return 400, {"error": {"code": 1}}
        if clean == "/me/permissions":
            return 200, {"data": [
                {"permission": "pages_manage_posts", "status": "granted"},
                {"permission": "pages_read_engagement", "status": "granted"},
                {"permission": "pages_manage_engagement", "status": "granted"},
                {"permission": "pages_read_user_engagement", "status": "granted"},
                {"permission": "pages_show_list", "status": "granted"},
                {"permission": "instagram_basic", "status": "granted"},
                {"permission": "instagram_content_publish", "status": "granted"},
            ]}
        if clean == "/me/assigned_instagram_accounts":
            return 200, {"data": [{"id": "17890001"}]}
        if clean == "/me/accounts":
            return 200, {"data": [{
                "id": "111222", "name": "Page",
                "tasks": ["CREATE_CONTENT", "MANAGE", "MODERATE"],
                "access_token": "page-token",
            }]}
        if clean == "/me":
            return 200, {"id": "999000"}
        if clean == "/17890001":
            return 200, {"id": "17890001", "username": "shop", "account_type": "BUSINESS"}
        if clean == "/111222":
            return 200, {
                "id": "111222", "name": "Page",
                "tasks": ["CREATE_CONTENT", "MANAGE", "MODERATE"],
                "page_ppa_status": "completed",
            }
        return 404, {"error": {"code": 100}}


class TestFlagAndRoutes(unittest.TestCase):
    def test_flag_off_is_404_before_database_or_decrypt(self) -> None:
        def boom():
            raise AssertionError("database opened")

        def decrypt(_blob):
            raise AssertionError("token decrypted")

        status, body = dispatch_channels(
            _Deps({}, connect=boom, decrypt=decrypt), _Who(), "POST", "/content-channels/connections", {},
            b'{"access_token":"secret"}',
        )
        self.assertEqual((status, body["error"]), (404, "content_channel_connect_disabled"))

    def test_kind_client_is_404(self) -> None:
        who = _Who()
        who.kind = "client"
        status, body = dispatch_channels(
            _Deps({CHANNEL_FLAG: "1"}, connect=lambda: None), who, "GET", "/content-channels", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "not_found"))

    def test_bad_uuid_is_refused_before_database(self) -> None:
        def boom():
            raise AssertionError("database opened")

        status, body = dispatch_channels(
            _Deps({CHANNEL_FLAG: "1"}, connect=boom), _Who(), "GET",
            "/content-channels/targets/not-a-uuid", {"client_id": _Who.tenant}, b"",
        )
        self.assertEqual((status, body["error"]), (400, "invalid_id"))

    def test_flag_reader_defaults_off(self) -> None:
        self.assertFalse(channels_enabled({}))
        self.assertTrue(channels_enabled({CHANNEL_FLAG: "1"}))

    def test_invalid_token_expires_at_is_400_before_database(self) -> None:
        def boom():
            raise AssertionError("database opened")

        env = {CHANNEL_FLAG: "1", "PTT_TOKEN_VAULT_KEY": "e7-unit-vault-key-not-production"}
        with mock.patch.dict("os.environ", env):
            status, body = dispatch_channels(
                _Deps(env, connect=boom),
                _Who(), "POST", "/content-channels/connections", {},
                b'{"client_id":"e7000000-0000-4000-8000-0000000000ca","login_type":"unified",'
                b'"access_token":"fake-e7-unit-token","token_expires_at":"not-a-datetime"}',
            )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "token_expires_at_invalid")
        self.assertNotIn("fake-e7-unit-token", str(body))

    def test_client_scope_none_is_fail_closed(self) -> None:
        from ptt_meta.content_channels import ContentChannels

        service = ContentChannels(lambda: None)
        self.assertFalse(service._scope_allows(None, "e7000000-0000-4000-8000-0000000000ca"))
        self.assertFalse(service._scope_allows([], "e7000000-0000-4000-8000-0000000000ca"))
        self.assertTrue(service._scope_allows("*", "e7000000-0000-4000-8000-0000000000ca"))


class TestGraphReader(unittest.TestCase):
    def test_records_paths_and_never_uses_instagram_host(self) -> None:
        fake = FakeGraph()
        reader = ChannelGraphReader(transport=fake, environ={"PTT_META_GRAPH_VERSION": "v21.0"})
        with block_outbound_network():
            reader.assigned_instagram_ids(TOKEN)
            reader.me_id(TOKEN)
            reader.permissions(TOKEN)
        self.assertIn("/me/assigned_instagram_accounts", reader.paths)
        self.assertIn("/me", reader.paths)
        self.assertTrue(all("graph.instagram.com" not in url for url in fake.urls))
        self.assertTrue(all(headers.get("Authorization") == f"OAuth {TOKEN}" for headers in fake.headers))
        self.assertTrue(all(TOKEN not in url for url in fake.urls))

    def test_missing_transport_does_not_call_network(self) -> None:
        reader = ChannelGraphReader(transport=None, environ={"PTT_META_GRAPH_VERSION": "v21.0"})
        with block_outbound_network():
            with self.assertRaises(ChannelGraphError) as caught:
                reader.permissions(TOKEN)
        self.assertEqual(caught.exception.code, "transport_missing")
        self.assertEqual(reader.paths, [])


class TestAud33(unittest.TestCase):
    def test_clean_when_connected_and_complete(self) -> None:
        target = {
            "id": "t1", "client_id": "c1", "channel": "fb_page", "status": "connected",
            "granted_permissions": [
                "pages_manage_posts", "pages_read_engagement", "pages_manage_engagement",
                "pages_read_user_engagement", "pages_show_list",
            ],
            "page_tasks": ["CREATE_CONTENT", "MANAGE", "MODERATE"], "ppa_status": "completed",
            "last_checked_at": CLOCK,
        }
        connection = {"status": "connected", "token_expires_at": CLOCK + timedelta(days=30)}
        findings = evaluate_target(target, connection, clock=lambda: CLOCK, environ={})
        self.assertEqual(findings, [])
        self.assertTrue(aud33_clean(target, findings))

    def test_missing_permission_ppa_and_expiry(self) -> None:
        target = {
            "id": "t1", "client_id": "c1", "channel": "fb_page", "status": "connected",
            "granted_permissions": ["pages_show_list"], "page_tasks": [], "ppa_status": "unknown",
            "last_checked_at": CLOCK,
        }
        connection = {"status": "connected", "token_expires_at": CLOCK + timedelta(days=2)}
        findings = evaluate_target(target, connection, clock=lambda: CLOCK, environ={}, linked_ig=True)
        reasons = {item["reason"] for item in findings}
        self.assertIn("missing_permission", reasons)
        self.assertIn("missing_page_task", reasons)
        self.assertIn("ppa_unverified", reasons)
        self.assertIn("token_expiring", reasons)
        self.assertFalse(aud33_clean(target, findings))

    def test_ig_publish_alias_and_personal(self) -> None:
        target = {
            "id": "t2", "client_id": "c1", "channel": "ig", "status": "connected",
            "account_type": "CREATOR",
            "granted_permissions": ["instagram_basic", "instagram_content_publishing"],
            "last_checked_at": CLOCK,
        }
        connection = {"status": "connected"}
        findings = evaluate_target(target, connection, clock=lambda: CLOCK, environ={})
        self.assertEqual(findings, [])
        personal = dict(target, status="ineligible", account_type="PERSONAL")
        reasons = {item["reason"] for item in evaluate_target(personal, connection, clock=lambda: CLOCK)}
        self.assertIn("ig_not_professional", reasons)

    def test_missing_manage_or_moderate_page_task(self) -> None:
        target = {
            "id": "t1", "client_id": "c1", "channel": "fb_page", "status": "connected",
            "granted_permissions": [
                "pages_manage_posts", "pages_read_engagement", "pages_manage_engagement",
                "pages_read_user_engagement", "pages_show_list",
            ],
            "page_tasks": ["CREATE_CONTENT"], "ppa_status": "completed",
            "last_checked_at": CLOCK,
        }
        connection = {"status": "connected", "token_expires_at": CLOCK + timedelta(days=30)}
        findings = evaluate_target(target, connection, clock=lambda: CLOCK, environ={})
        reasons = {item["reason"] for item in findings}
        evidence = " ".join(str(item.get("evidence") or "") for item in findings)
        self.assertIn("missing_page_task", reasons)
        self.assertIn("MANAGE", evidence)
        self.assertIn("MODERATE", evidence)
        self.assertFalse(aud33_clean(target, findings))

    def test_unverified_and_expired(self) -> None:
        target = {
            "id": "t3", "client_id": "c1", "channel": "ig", "status": "unverified",
            "last_checked_at": None,
        }
        connection = {"status": "connected", "token_expires_at": CLOCK - timedelta(days=1)}
        reasons = {item["reason"] for item in evaluate_target(target, connection, clock=lambda: CLOCK)}
        self.assertIn("not_verified", reasons)
        self.assertIn("token_expired", reasons)


if __name__ == "__main__":
    unittest.main()
