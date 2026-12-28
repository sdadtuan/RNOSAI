"""Đợt 2A: unit tests cho content_graph_http (server giả localhost, net guard)."""
from __future__ import annotations

import json
import logging
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any
from unittest import mock

from ptt_meta.content_graph_http import (
    E_BODY_TOKEN,
    E_HOST,
    E_PILOT_DENIED,
    E_PILOT_EMPTY,
    PILOT_TARGETS_ENV,
    ContentGraphHttp,
    content_real_gate_ok,
    pilot_target_ids,
    resolve_content_channel_transport,
    resolve_content_publish_transport,
)
from ptt_meta.content_publish import PUBLISH_FLAG, REAL_FLAG
from tests.meta_agent_net_guard import block_outbound_network

BASE_ENV = {
    "PTT_META_GRAPH_VERSION": "v21.0",
    "PTT_TOKEN_VAULT_KEY": "step2a-test-vault-key-not-production",
    REAL_FLAG: "1",
    PUBLISH_FLAG: "1",
    "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED": "1",
    PILOT_TARGETS_ENV: "111,222",
}


class _Handler(BaseHTTPRequestHandler):
    calls: list[dict[str, Any]] = []

    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        self._record("GET")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"data": [{"id": "111"}]}).encode())

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode() if length else ""
        self._record("POST", body)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({"id": "post-1"}).encode())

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

    def test_runtime_refuses_non_graph_host(self) -> None:
        client = ContentGraphHttp(environ=BASE_ENV)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        with self.assertRaises(ValueError) as ctx:
            transport("GET", "https://evil.example/v21.0/111", {"Authorization": "OAuth x"}, None)
        self.assertEqual(str(ctx.exception), E_HOST)

    def test_allowlist_denies_unknown_page(self) -> None:
        self._server, base = _start_server()
        client = ContentGraphHttp(environ=BASE_ENV, base_url=base)
        transport = client.publish_transport(frozenset({"111"}), page_id="111")
        url = f"{base}/v21.0/999/feed"
        with self.assertRaises(ValueError) as ctx:
            transport("GET", url, {"Authorization": "OAuth x"}, None)
        self.assertEqual(str(ctx.exception), E_PILOT_DENIED)
        self.assertEqual(_Handler.calls, [])

    def test_gate_empty_allowlist_returns_none_transport(self) -> None:
        env = dict(BASE_ENV)
        env[PILOT_TARGETS_ENV] = ""
        self.assertIsNone(resolve_content_publish_transport(env, {}, {"page_id": "111"}))

    def test_gate_real_off(self) -> None:
        env = dict(BASE_ENV)
        env[REAL_FLAG] = "0"
        self.assertEqual(content_real_gate_ok(env, "publish"), "content_real_transport_off")

class TestFailClosedResolver(unittest.TestCase):
    def test_allowlist_empty_code(self) -> None:
        env = dict(BASE_ENV)
        env[PILOT_TARGETS_ENV] = ""
        self.assertEqual(content_real_gate_ok(env, "channel"), E_PILOT_EMPTY)
        self.assertIsNone(resolve_content_channel_transport(env))


if __name__ == "__main__":
    unittest.main()