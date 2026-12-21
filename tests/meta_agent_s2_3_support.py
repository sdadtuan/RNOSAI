"""S2-3 test support: a fake Graph API on 127.0.0.1 and fake encrypted tokens. Never Meta.

FakeGraph answers GET /{version}/{object_id}?fields=f and POST /{version}/{object_id} (form body) from its own
`objects`; `script` queues special answers (status, body, delay) for the next POSTs. Every request is recorded
(method, path, query, form, headers) so a test can count HTTP calls and check where the token went.
"""
from __future__ import annotations

import json
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

VERSION = "v99.0"
KEY_ENV = {"PTT_ENV": "test", "PTT_TOKEN_VAULT_KEYS": "s23k1:fake-s23-test-key-not-a-secret",
           "PTT_TOKEN_VAULT_ACTIVE_KEY_ID": "s23k1", "PTT_META_AGENT_TOKEN_ROTATION_ENABLED": "1"}
TOKEN_A = "FAKE-S23-TOKEN-TENANT-A-0001"
TOKEN_B = "FAKE-S23-TOKEN-TENANT-B-0002"


class FakeGraph:
    def __init__(self) -> None:
        self.objects: dict[str, dict[str, Any]] = {}
        self.requests: list[dict[str, Any]] = []
        self.script: list[tuple[int, Any, float]] = []
        self.read_script: list[tuple[int, Any]] = []
        self.lock = threading.Lock()
        graph = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:  # keep test output clean
                return

            def _send(self, status: int, body: Any, headers: dict[str, str] | None = None) -> None:
                raw = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                for name, value in (headers or {}).items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                try:
                    self.wfile.write(raw)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def _record(self, form: dict[str, str]) -> dict[str, Any]:
                parsed = urllib.parse.urlparse(self.path)
                entry = {"method": self.command, "path": parsed.path, "raw_path": self.path,
                         "query": dict(urllib.parse.parse_qsl(parsed.query)), "form": form,
                         "headers": {k.lower(): v for k, v in self.headers.items()}}
                with graph.lock:
                    graph.requests.append(entry)
                return entry

            def do_GET(self) -> None:  # noqa: N802
                entry = self._record({})
                oid = entry["path"].rsplit("/", 1)[-1]
                with graph.lock:
                    scripted = graph.read_script.pop(0) if graph.read_script else None
                if scripted is not None:
                    self._send(scripted[0], scripted[1])
                    return
                obj = graph.objects.get(oid)
                if obj is None:
                    self._send(400, {"error": {"code": 100, "error_subcode": 33, "message": "missing"}})
                    return
                field = entry["query"].get("fields", "")
                body = {"id": oid}
                if field in obj:
                    body[field] = obj[field]
                self._send(200, body)

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length") or 0)
                form = dict(urllib.parse.parse_qsl(self.rfile.read(length).decode()))
                entry = self._record(form)
                oid = entry["path"].rsplit("/", 1)[-1]
                with graph.lock:
                    scripted = graph.script.pop(0) if graph.script else None
                if scripted is not None:
                    status, body, delay = scripted
                    if delay:
                        time.sleep(delay)
                    self._send(status, body)
                    return
                with graph.lock:
                    obj = graph.objects.setdefault(oid, {})
                    for key, value in form.items():
                        if key != "access_token":
                            obj[key] = int(value) if value.isdigit() else value
                self._send(200, {"success": True},
                           {"X-Business-Use-Case-Usage": json.dumps({"1": [{"call_count": 1, "type": "ads_management"}]})})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    def start(self) -> "FakeGraph":
        self.thread.start()
        return self

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def posts(self) -> list[dict[str, Any]]:
        return [r for r in self.requests if r["method"] == "POST"]

    def gets(self) -> list[dict[str, Any]]:
        return [r for r in self.requests if r["method"] == "GET"]


def encrypted(token: str, env: dict[str, str]) -> bytes:
    from ptt_meta.token_crypto import encrypt_token_versioned

    return encrypt_token_versioned(token, environ=env)
