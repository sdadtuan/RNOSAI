"""Đợt 2A: unit tests cho content_graph_http (server giả localhost, net guard)."""
from __future__ import annotations

import json
import logging
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any, ClassVar
from unittest import mock

from ptt_meta.content_graph_http import (
    E_BASE_URL,
    E_BODY_TOKEN,
    E_HOST,
    E_PILOT_DENIED,
    E_PILOT_EMPTY,
    E_REAL_OFF,
    E_RESPONSE,
    E_SESSION_OBJECT,
    PILOT_TARGETS_ENV,
    TEST_BASE_URL_ENV,
    TEST_TRANSPORT_FLAG,
    ContentGraphHttp,
    content_real_gate_ok,
    lookup_graph_object_id_acceptable,
    pilot_target_ids,
    resolve_content_channel_transport,
    resolve_content_publish_transport,
)
from ptt_meta.content_channels_graph import ChannelGraphError, ChannelGraphReader
from ptt_meta.content_publish import PUBLISH_FLAG, REAL_FLAG
from ptt_meta.content_publish_graph import PublishGraphClient, PublishGraphError

BASE_ENV = {
    "PTT_META_GRAPH_VERSION": "v21.0",
    "PTT_TOKEN_VAULT_KEY": "step2a-test-vault-key-not-production",
    REAL_FLAG: "1",
    PUBLISH_FLAG: "1",
    "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED": "1",
    PILOT_TARGETS_ENV: "111,222",
    TEST_TRANSPORT_FLAG: "1",
}


class _Handler(BaseHTTPRequestHandler):
    calls: ClassVar[list[dict[str, Any]]] = []
    scenario: ClassVar[str] = "ok"
    post_create_id: ClassVar[str] = "post-followup"
    get_payload_id: ClassVar[str | None] = None

    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        self._record("GET")
        if _Handler.scenario == "redirect":
            self.send_response(302)
            self.send_header("Location", "/elsewhere")
            self.end_headers()
            return
        if _Handler.scenario == "big_error":
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b"x" * (2 * 1024 * 1024 + 1))
            return
        if _Handler.scenario == "bad_json":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"{not-json")
            return
        if _Handler.scenario == "error_190":
            self.send_response(400)
            self.end_headers()
            self.wfile.write(json.dumps({"error": {"code": 190, "message": "token bad secret-token"}}).encode())
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        payload: dict[str, Any] = {"data": [{"id": "111"}]}
        if _Handler.get_payload_id is not None:
            payload["id"] = _Handler.get_payload_id
        self.wfile.write(json.dumps(payload).encode())

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode() if length else ""
        self._record("POST", body)
        if _Handler.scenario == "server_error":
            self.send_response(503)
            self.end_headers()
            self.wfile.write(json.dumps({"error": {"message": "unavailable"}}).encode())
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({"id": _Handler.post_create_id, "post_id": _Handler.post_create_id}).encode())

    def do_DELETE(self) -> None:
        self._record("DELETE")
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({"success": True}).encode())

    def _record(self, method: str, body: str = "") -> None:
        auth = self.headers.get("Authorization", "")
        _Handler.calls.append({
            "method": method,
            "path": self.path,
            "authorization": auth,
            "body": body,
            "access_token_in_query": "access_token=" in self.path,
        })


def _start_server() -> tuple[HTTPServer, str]:
    _Handler.calls = []
    server = HTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    return server, f"http://{host}:{port}"


class TestContentGraphHttp(unittest.TestCase):
    def setUp(self) -> None:
        _Handler.scenario = "ok"
        _Handler.post_create_id = "post-followup"
        _Handler.get_payload_id = None

    def tearDown(self) -> None:
        if hasattr(self, "_server"):
            self._server.shutdown()

    def test_get_uses_authorization_header_only(self) -> None:
        self._server, base = _start_server()
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        url = f"{base}/v21.0/111/feed"
        status, payload = transport("GET", url, {"Authorization": "OAuth secret-token"}, None)
        self.assertEqual(status, 200)
        self.assertEqual(_Handler.calls[0]["authorization"], "OAuth secret-token")
        self.assertFalse(_Handler.calls[0]["access_token_in_query"])
        self.assertEqual(client.request_count, 1)

    def test_rejects_access_token_in_post_body(self) -> None:
        self._server, base = _start_server()
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        url = f"{base}/v21.0/111/feed"
        with self.assertRaises(ValueError):
            transport("POST", url, {"Authorization": "OAuth x"}, {"access_token": "nope"})

    def test_rejects_empty_access_token_query(self) -> None:
        self._server, base = _start_server()
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        url = f"{base}/v21.0/111/feed?access_token="
        with self.assertRaises(ValueError) as ctx:
            transport("GET", url, {"Authorization": "OAuth x"}, None)
        self.assertEqual(str(ctx.exception), E_BODY_TOKEN)
        self.assertEqual(_Handler.calls, [])

    def test_runtime_refuses_wrong_host(self) -> None:
        client = ContentGraphHttp(environ=BASE_ENV, base_url="http://127.0.0.1:9")
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        with self.assertRaises(ValueError) as ctx:
            transport("GET", "https://evil.example/v21.0/111", {"Authorization": "OAuth x"}, None)
        self.assertEqual(str(ctx.exception), E_HOST)
        with self.assertRaises(OSError):
            transport("GET", "https://graph.facebook.com/v21.0/111", {"Authorization": "OAuth x"}, None)

    def test_default_base_url_rejects_foreign_host(self) -> None:
        with self.assertRaises(ValueError) as ctx:
            ContentGraphHttp(environ=BASE_ENV, base_url="https://evil.example")
        self.assertEqual(str(ctx.exception), E_BASE_URL)

    def test_non_loopback_base_rejected_even_with_test_flag(self) -> None:
        env = dict(BASE_ENV)
        with self.assertRaises(ValueError) as ctx:
            ContentGraphHttp(environ=env, base_url="http://evil.example:9")
        self.assertEqual(str(ctx.exception), E_BASE_URL)

    def test_loopback_base_requires_test_flag(self) -> None:
        env = dict(BASE_ENV)
        env[TEST_TRANSPORT_FLAG] = "0"
        with self.assertRaises(ValueError) as ctx:
            ContentGraphHttp(environ=env, base_url="http://127.0.0.1:9")
        self.assertEqual(str(ctx.exception), E_BASE_URL)

    def test_ipv6_loopback_base_url_uses_brackets(self) -> None:
        from ptt_meta.content_graph_http import resolve_graph_base_url

        base = "http://[::1]:19999"
        self.assertEqual(resolve_graph_base_url(BASE_ENV, base), base)
        seen: list[str] = []

        def fake_open(req: Any, timeout: float = 0) -> Any:
            seen.append(req.full_url)
            raise ConnectionError("blocked")

        client = ContentGraphHttp(environ=BASE_ENV, base_url=base, opener=fake_open)
        self.assertEqual(client.base_url, base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        with self.assertRaises(ConnectionError):
            transport("GET", "https://graph.facebook.com/v21.0/111/feed", {"Authorization": "OAuth x"}, None)
        self.assertEqual(len(seen), 1)
        self.assertIn("[::1]", seen[0])
        self.assertIn(":19999", seen[0])

    def test_invalid_test_base_url_env_resolver_returns_none(self) -> None:
        env = dict(BASE_ENV)
        env[TEST_BASE_URL_ENV] = "https://evil.example"
        calls_before = len(_Handler.calls)
        transport = resolve_content_publish_transport(env, {}, {"page_id": "111"})
        self.assertIsNone(transport)
        self.assertEqual(len(_Handler.calls), calls_before)

    def test_lookup_rejects_arabic_indic_digit_ids(self) -> None:
        job_fb = {"channel": "fb_page"}
        job_ig = {"channel": "ig"}
        self.assertFalse(lookup_graph_object_id_acceptable("111_\u0661\u0662", job_fb, page_id="111", ig_user_id=""))
        self.assertFalse(lookup_graph_object_id_acceptable("\u0661\u0662\u0663", job_ig, page_id="", ig_user_id="222"))
        self.assertTrue(lookup_graph_object_id_acceptable("111_12", job_fb, page_id="111", ig_user_id=""))
        self.assertTrue(lookup_graph_object_id_acceptable("9123", job_ig, page_id="", ig_user_id="222"))

    def test_allowlist_denies_unknown_page(self) -> None:
        self._server, base = _start_server()
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        url = f"{base}/v21.0/999/feed"
        with self.assertRaises(ValueError) as ctx:
            transport("GET", url, {"Authorization": "OAuth x"}, None)
        self.assertEqual(str(ctx.exception), E_PILOT_DENIED)
        self.assertEqual(_Handler.calls, [])

    def test_path_traversal_denied(self) -> None:
        self._server, base = _start_server()
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        for path in ("/v21.0/111/../999/feed", "/v21.0/%2e%2e/999/feed"):
            with self.subTest(path=path):
                with self.assertRaises(ValueError):
                    transport("GET", f"{base}{path}", {"Authorization": "OAuth x"}, None)
        self.assertEqual(_Handler.calls, [])

    def test_gate_empty_allowlist_returns_none_transport(self) -> None:
        env = dict(BASE_ENV)
        env[PILOT_TARGETS_ENV] = ""
        self.assertIsNone(resolve_content_publish_transport(env, {}, {"page_id": "111"}))

    def test_resolver_ignores_job_meta_object_without_pilot_target(self) -> None:
        env = dict(BASE_ENV)
        job = {"meta_object_id": "oldpost", "container_id": "ctr1"}
        target = {"page_id": "999"}
        self.assertIsNone(resolve_content_publish_transport(env, job, target))

    def test_gate_real_off(self) -> None:
        env = dict(BASE_ENV)
        env[REAL_FLAG] = "0"
        self.assertEqual(content_real_gate_ok(env, "publish"), E_REAL_OFF)

    def test_environ_none_reads_live_os_environ(self) -> None:
        self._server, base = _start_server()
        with mock.patch.dict("os.environ", {**BASE_ENV}, clear=False):
            client = ContentGraphHttp(environ=None, base_url=base)
            transport = client.publish_transport(frozenset({"111"}), page_id="111")
            transport("GET", f"{base}/v21.0/111", {"Authorization": "OAuth x"}, None)
            client2 = ContentGraphHttp(environ=None, base_url=base)
            with mock.patch.dict("os.environ", {REAL_FLAG: "0"}, clear=False):
                with self.assertRaises(ConnectionError):
                    client2.publish_transport(frozenset({"111"}), page_id="111")(
                        "GET", f"{base}/v21.0/111", {"Authorization": "OAuth x"}, None,
                    )

    def test_session_allows_followup_object_after_post(self) -> None:
        self._server, base = _start_server()
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        session = client.session_publish_transport(frozenset({"111"}), page_id="111")
        session("POST", f"{base}/v21.0/111/feed", {"Authorization": "OAuth x"}, {"message": "hi"})
        session.register_object("111_12345")
        status, _ = session("GET", f"{base}/v21.0/111_12345", {"Authorization": "OAuth x"}, None)
        self.assertEqual(status, 200)
        self.assertEqual(len(_Handler.calls), 2)

    def test_redirect_blocked(self) -> None:
        self._server, base = _start_server()
        _Handler.scenario = "redirect"
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        with self.assertRaises(ValueError):
            transport("GET", f"{base}/v21.0/111", {"Authorization": "OAuth x"}, None)

    def test_oversized_http_error_body(self) -> None:
        self._server, base = _start_server()
        _Handler.scenario = "big_error"
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        with self.assertRaises(ValueError) as ctx:
            transport("GET", f"{base}/v21.0/111/insights", {"Authorization": "OAuth x"}, None)
        self.assertEqual(str(ctx.exception), E_RESPONSE)

    def test_bad_json_response(self) -> None:
        self._server, base = _start_server()
        _Handler.scenario = "bad_json"
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        with self.assertRaises(ValueError):
            transport("GET", f"{base}/v21.0/111", {"Authorization": "OAuth x"}, None)

    def test_resolver_preloads_stored_meta_object_for_pilot(self) -> None:
        self._server, base = _start_server()
        job = {"meta_object_id": "111_10001", "container_id": "111_10002"}
        transport = resolve_content_publish_transport(
            BASE_ENV, job, {"page_id": "111"}, base_url=base,
        )
        self.assertIsNotNone(transport)
        status, _ = transport("GET", f"{base}/v21.0/111_10001", {"Authorization": "OAuth x"}, None)
        self.assertEqual(status, 200)
        transport("DELETE", f"{base}/v21.0/111_10001", {"Authorization": "OAuth x"}, None)
        self.assertTrue(any("/111_10001" in c["path"] for c in _Handler.calls))

    def test_non_pilot_with_stored_ids_gets_no_transport(self) -> None:
        self._server, base = _start_server()
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        job = {"meta_object_id": "999_10001"}
        transport = resolve_content_publish_transport(BASE_ENV, job, {"page_id": "999"})
        self.assertIsNone(transport)
        self.assertEqual(_Handler.calls, [])

    def test_session_denies_other_pilot_root_on_same_allowlist(self) -> None:
        self._server, base = _start_server()
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111", "222"}), page_id="111")
        with self.assertRaises(ValueError) as ctx:
            transport("GET", f"{base}/v21.0/222/feed", {"Authorization": "OAuth x"}, None)
        self.assertEqual(str(ctx.exception), E_PILOT_DENIED)
        self.assertEqual(_Handler.calls, [])

    def test_register_object_rejects_foreign_prefix(self) -> None:
        client = ContentGraphHttp(environ=BASE_ENV, base_url="http://127.0.0.1:1")
        session = client.session_publish_transport(frozenset({"111"}), page_id="111")
        with self.assertRaises(ValueError) as ctx:
            session.register_object("999_10001")
        self.assertEqual(str(ctx.exception), E_SESSION_OBJECT)

    def test_preload_stored_rejects_foreign_prefix_for_page_111(self) -> None:
        client = ContentGraphHttp(environ=BASE_ENV, base_url="http://127.0.0.1:1")
        session = client.session_publish_transport(frozenset({"111"}), page_id="111")
        with self.assertRaises(ValueError) as ctx:
            session.preload_stored_object("999_12345")
        self.assertEqual(str(ctx.exception), E_SESSION_OBJECT)
        session.preload_stored_object("111_99999")
        session.preload_stored_object("991122")

    def test_register_object_rejects_bare_numeric_id(self) -> None:
        client = ContentGraphHttp(environ=BASE_ENV, base_url="http://127.0.0.1:1")
        session = client.session_publish_transport(frozenset({"111"}), page_id="111")
        with self.assertRaises(ValueError) as ctx:
            session.register_object("999999")
        self.assertEqual(str(ctx.exception), E_SESSION_OBJECT)

    def test_preload_stored_bare_numeric_id_allows_followup_get(self) -> None:
        self._server, base = _start_server()
        job = {"meta_object_id": "9911223344"}
        transport = resolve_content_publish_transport(
            BASE_ENV, job, {"page_id": "111"}, base_url=base,
        )
        self.assertIsNotNone(transport)
        status, _ = transport("GET", f"{base}/v21.0/9911223344", {"Authorization": "OAuth x"}, None)
        self.assertEqual(status, 200)
        self.assertTrue(any("9911223344" in c["path"] for c in _Handler.calls))

    def test_runtime_refuses_wrong_port(self) -> None:
        self._server, base = _start_server()
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        host = base.rsplit(":", 1)[0]
        with self.assertRaises(ValueError):
            transport("GET", f"{host}:8443/v21.0/111", {"Authorization": "OAuth x"}, None)


class TestChannelReaderLocalTransport(unittest.TestCase):
    def tearDown(self) -> None:
        if hasattr(self, "_server"):
            self._server.shutdown()

    def test_redirect_and_bad_json_map_to_transport_errors(self) -> None:
        self._server, base = _start_server()
        http = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        channel = http.channel_transport(frozenset({"111"}))

        def _wrapped(url: str, headers: Any) -> tuple[int, dict[str, Any]]:
            parsed = url.replace("https://graph.facebook.com", base)
            return channel(parsed, headers)

        reader = ChannelGraphReader(transport=_wrapped, environ=dict(BASE_ENV))
        _Handler.scenario = "redirect"
        with self.assertRaises(ChannelGraphError) as caught:
            reader.get("/111", "tok", "id")
        self.assertEqual(caught.exception.code, "transport_unknown")
        _Handler.scenario = "bad_json"
        with self.assertRaises(ChannelGraphError) as caught2:
            reader.get("/111", "tok", "id")
        self.assertEqual(caught2.exception.code, "transport_unknown")


class TestPublishGraphTransportMapping(unittest.TestCase):
    def setUp(self) -> None:
        _Handler.scenario = "ok"
        _Handler.post_create_id = "post-followup"
        _Handler.get_payload_id = None

    def tearDown(self) -> None:
        if hasattr(self, "_server"):
            self._server.shutdown()

    def _client_with_local(self) -> tuple[ContentGraphHttp, PublishGraphClient, str]:
        self._server, base = _start_server()
        http = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = http.session_publish_transport(frozenset({"111"}), page_id="111")
        graph = PublishGraphClient(transport=_local_transport(transport, base), environ=BASE_ENV)
        return http, graph, base

    def test_post_5xx_maps_transport_unknown_single_request(self) -> None:
        _Handler.scenario = "server_error"
        http, graph, _base = self._client_with_local()
        with self.assertRaises(PublishGraphError) as ctx:
            graph.request("POST", "/111/feed", "tok", {"message": "x"})
        self.assertEqual(ctx.exception.code, "transport_unknown")
        self.assertEqual(http.request_count, 1)

    def test_timeout_maps_transport_unknown(self) -> None:
        self._server, base = _start_server()

        def boom(*_a: Any, **_k: Any) -> None:
            raise TimeoutError("slow")

        http = ContentGraphHttp(environ=BASE_ENV, base_url=base, opener=boom)
        transport = http.publish_transport(frozenset({"111"}), page_id="111")
        graph = PublishGraphClient(transport=_local_transport(transport, base), environ=BASE_ENV)
        with self.assertRaises(PublishGraphError) as ctx:
            graph.request("POST", "/111/feed", "tok", {"message": "x"})
        self.assertEqual(ctx.exception.code, "transport_unknown")
        self.assertEqual(http.request_count, 1)

    def test_post_foreign_prefix_object_id_transport_unknown(self) -> None:
        _Handler.post_create_id = "999_123"
        _http, graph, _base = self._client_with_local()
        with self.assertRaises(PublishGraphError) as ctx:
            graph.request("POST", "/111/feed", "tok", {"message": "x"})
        self.assertEqual(ctx.exception.code, "transport_unknown")
        self.assertFalse(any("/999_123" in c["path"] for c in _Handler.calls))

    def test_get_id_in_body_does_not_enable_delete(self) -> None:
        _Handler.get_payload_id = "999_999"
        _http, graph, _base = self._client_with_local()
        graph.request("GET", "/111/feed", "tok")
        with self.assertRaises(PublishGraphError) as ctx:
            graph.request("DELETE", "/999_999", "tok")
        self.assertEqual(ctx.exception.code, "content_pilot_target_denied")
        self.assertFalse(any(c["method"] == "DELETE" for c in _Handler.calls))

    def test_token_190_maps_token_invalid(self) -> None:
        _Handler.scenario = "error_190"
        http, graph, _base = self._client_with_local()
        with self.assertRaises(PublishGraphError) as ctx:
            graph.request("GET", "/111/insights", "tok")
        self.assertEqual(ctx.exception.code, "token_invalid")

    def test_delete_denied_for_non_pilot_target(self) -> None:
        self._server, base = _start_server()
        http = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = http.publish_transport(frozenset({"111"}), page_id="999")
        graph = PublishGraphClient(transport=_local_transport(transport, base), environ=BASE_ENV)
        with self.assertRaises(PublishGraphError) as ctx:
            graph.request("DELETE", "/999", "tok")
        self.assertEqual(ctx.exception.code, "content_pilot_target_denied")
        self.assertEqual(_Handler.calls, [])

    def test_error_message_masks_token_in_logs(self) -> None:
        _Handler.scenario = "error_190"
        http, graph, _base = self._client_with_local()
        with self.assertLogs("ptt_meta.content_graph_http", level=logging.WARNING) as captured:
            with self.assertRaises(PublishGraphError):
                graph.request("GET", "/111/insights", "secret-token")
        blob = "\n".join(record.getMessage() for record in captured.records)
        self.assertNotIn("secret-token", blob)


def _local_transport(transport: Any, base: str) -> Any:
    """Route PublishGraphClient graph.facebook.com URLs to the local fake server."""

    def _wrapped(method: str, url: str, headers: Any, body: Any = None) -> tuple[int, dict[str, Any]]:
        parsed = url.replace("https://graph.facebook.com", base)
        return transport(method, parsed, headers, body)

    if hasattr(transport, "register_object"):
        _wrapped.register_object = transport.register_object  # type: ignore[attr-defined]
    if hasattr(transport, "preload_stored_object"):
        _wrapped.preload_stored_object = transport.preload_stored_object  # type: ignore[attr-defined]
    return _wrapped


class TestFailClosedResolver(unittest.TestCase):
    def test_allowlist_empty_code(self) -> None:
        env = dict(BASE_ENV)
        env[PILOT_TARGETS_ENV] = ""
        self.assertEqual(content_real_gate_ok(env, "channel"), E_PILOT_EMPTY)
        self.assertIsNone(resolve_content_channel_transport(env))


if __name__ == "__main__":
    unittest.main()