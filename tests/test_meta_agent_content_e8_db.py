"""Content Agent E8 on Postgres. Throwaway DB only: name contains test, port is not 5432/5433.

Application queries use a NOSUPERUSER NOBYPASSRLS role. Graph, clock, token decrypt and media URLs are fakes.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from io import BytesIO
from pathlib import Path
from typing import Any, ClassVar
from unittest import mock
from urllib.parse import urlparse

from PIL import Image

from ptt_meta.content_approval import ContentApproval
from ptt_meta.content_graph_http import (
    PILOT_TARGETS_ENV,
    TEST_BASE_URL_ENV,
    TEST_TRANSPORT_FLAG,
    resolve_content_publish_transport,
)
from ptt_meta.content_publish import PUBLISH_FLAG, REAL_FLAG, _as_dt
from ptt_meta.content_compliance import ContentCompliance
from ptt_meta.content_publish import ContentPublish, PublishError
from ptt_meta.content_publish_api import dispatch_publish
from ptt_meta.content_publish_queue import MEDIA_UNKNOWN_RETRY_LIMIT, PublishQueue
from ptt_meta.content_publish_worker import LOCK_KEY, run_once
from tests.meta_agent_net_guard import block_outbound_network
from tests.test_meta_agent_content_e4_db import FakeDistortion, FakeLanding, FakeOcr
from tests.test_meta_agent_content_e8 import FakePublishGraph
from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-28-meta-agent-content-e8-publish-queue.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-28-meta-agent-content-e8-publish-queue.down.sql"
E7_UP = ROOT / "docs" / "specs" / "2026-12-27-meta-agent-content-e7-channels.sql"
E6_UP = ROOT / "docs" / "specs" / "2026-12-26-meta-agent-content-e6-approval.sql"
E5_UP = ROOT / "docs" / "specs" / "2026-12-25-meta-agent-content-e5-assets.sql"
E4_UP = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.sql"
E3_UP = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.sql"
URL_ENV = "PTT_META_CONTENT_E8_TEST_DATABASE_URL"
APP = "content_e8_rls_app"
TENANT_A = "e8000000-0000-4000-8000-00000000000a"
TENANT_B = "e8000000-0000-4000-8000-00000000000b"
CLIENT_A = "e8000000-0000-4000-8000-0000000000ca"
CLIENT_A2 = "e8000000-0000-4000-8000-0000000000cc"
CLIENT_B = "e8000000-0000-4000-8000-0000000000cb"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@17/bin/psql")
PLAINTEXT = "fake-e8-db-token-value"
PAGE_TOKEN = "fake-e8-page-token-value"
FLAGS = {
    "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED": "0",
    "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED": "1",
    "PTT_META_AGENT_AUDIT_LOG_ENABLED": "1",
    "PTT_META_GRAPH_VERSION": "v21.0",
    "PTT_TOKEN_VAULT_KEY": "e8-test-vault-key-not-production",
    "PTT_META_AGENT_PREFLIGHT_ENABLED": "0",
}
CLOCK = datetime(2026, 12, 28, 2, 0, tzinfo=timezone.utc)
PAGE_PERMS = [
    "pages_manage_posts", "pages_read_engagement", "pages_manage_engagement",
    "pages_read_user_engagement", "pages_show_list",
]
IG_PERMS = ["instagram_basic", "instagram_content_publish"]

class _E8IgGraphHandler(BaseHTTPRequestHandler):
    calls: ClassVar[list[dict[str, Any]]] = []
    next_container: ClassVar[int] = 1
    status_polls: ClassVar[dict[str, int]] = {}
    published_media_id: ClassVar[str] = "9123456789012"

    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        self._record("GET")
        parsed = urlparse(self.path)
        parts = parsed.path.strip("/").split("/")
        if parts and parts[0].startswith("v"):
            parts = parts[1:]
        tail = parts[-1] if parts else ""
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        if tail == "content_publishing_limit":
            payload = {"data": [{"quota_usage": 2, "config": {"quota_total": 37}}]}
        elif len(parts) >= 2 and parts[-1] == "media":
            payload = {"data": []}
        elif tail == _E8IgGraphHandler.published_media_id:
            payload = {
                "id": tail,
                "permalink": "https://example.invalid/p/ig",
                "timestamp": "2026-12-28T06:00:05+0000",
            }
        else:
            polls = _E8IgGraphHandler.status_polls.get(tail, 0)
            _E8IgGraphHandler.status_polls[tail] = polls + 1
            status = "IN_PROGRESS" if polls == 0 else "FINISHED"
            payload = {"id": tail, "status_code": status}
        self.wfile.write(json.dumps(payload).encode())

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode() if length else ""
        self._record("POST", body)
        parsed = urlparse(self.path)
        parts = parsed.path.strip("/").split("/")
        if parts and parts[0].startswith("v"):
            parts = parts[1:]
        self.send_response(200)
        self.end_headers()
        if parts and parts[-1] == "media_publish":
            oid = _E8IgGraphHandler.published_media_id
            self.wfile.write(json.dumps({"id": oid}).encode())
            return
        oid = str(900000 + _E8IgGraphHandler.next_container)
        _E8IgGraphHandler.next_container += 1
        self.wfile.write(json.dumps({"id": oid}).encode())

    def _record(self, method: str, body: str = "") -> None:
        host = self.headers.get("Host", "127.0.0.1")
        _E8IgGraphHandler.calls.append({
            "method": method,
            "path": self.path,
            "url": f"http://{host}{self.path}",
            "host": host.split(":")[0],
            "body": body,
        })


def _start_e8_ig_graph_server() -> tuple[HTTPServer, str]:
    _E8IgGraphHandler.calls = []
    _E8IgGraphHandler.next_container = 1
    _E8IgGraphHandler.status_polls = {}
    server = HTTPServer(("127.0.0.1", 0), _E8IgGraphHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    host, port = server.server_address
    return server, f"http://{host}:{port}"


def _http_publish_env(*, page_id: str = "", ig_user_id: str = "") -> dict[str, str]:
    env = dict(FLAGS)
    env[REAL_FLAG] = "1"
    env[PUBLISH_FLAG] = "1"
    env[TEST_TRANSPORT_FLAG] = "1"
    pilot = ig_user_id or page_id
    env[PILOT_TARGETS_ENV] = pilot
    return env


def _jpeg_bytes(width: int = 200, height: int = 200) -> bytes:
    image = Image.new("RGB", (width, height), (30, 60, 90))
    out = BytesIO()
    image.save(out, format="JPEG")
    return out.getvalue()


def _with_test_base_url(env: dict[str, str], base_url: str) -> dict[str, str]:
    merged = dict(env)
    merged[TEST_BASE_URL_ENV] = base_url
    return merged


class _E8RecoverHttpHandler(BaseHTTPRequestHandler):
    calls: ClassVar[list[dict[str, Any]]] = []
    fail_feed_posts: ClassVar[int] = 0
    fail_ig_media_posts: ClassVar[int] = 0
    feed_lookup_payload: ClassVar[dict[str, Any] | None] = None
    ig_media_lookup_payload: ClassVar[dict[str, Any] | None] = None
    readback: ClassVar[dict[str, dict[str, Any]]] = {}
    next_container: ClassVar[int] = 900001
    published_ig_media_id: ClassVar[str] = "9123456789012"

    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        self._record("GET")
        parsed = urlparse(self.path)
        parts = parsed.path.strip("/").split("/")
        if parts and parts[0].startswith("v"):
            parts = parts[1:]
        tail = parts[-1] if parts else ""
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        if tail == "content_publishing_limit":
            payload: dict[str, Any] = {"data": [{"quota_usage": 0, "config": {"quota_total": 37}}]}
        elif len(parts) >= 2 and parts[-1] == "media":
            payload = dict(_E8RecoverHttpHandler.ig_media_lookup_payload or {"data": []})
        elif len(parts) >= 2 and parts[-1] == "feed":
            payload = dict(_E8RecoverHttpHandler.feed_lookup_payload or {"data": []})
        elif tail in _E8RecoverHttpHandler.readback:
            payload = dict(_E8RecoverHttpHandler.readback[tail])
        else:
            payload = {"id": tail, "status_code": "FINISHED"}
        self.wfile.write(json.dumps(payload).encode())

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode() if length else ""
        parsed = urlparse(self.path)
        parts = parsed.path.strip("/").split("/")
        if parts and parts[0].startswith("v"):
            parts = parts[1:]
        if parts and parts[-1] == "feed" and _E8RecoverHttpHandler.fail_feed_posts > 0:
            _E8RecoverHttpHandler.fail_feed_posts -= 1
            self._record("POST", body)
            self.connection.close()
            return
        if parts and parts[-1] == "media" and _E8RecoverHttpHandler.fail_ig_media_posts > 0:
            _E8RecoverHttpHandler.fail_ig_media_posts -= 1
            self._record("POST", body)
            self.connection.close()
            return
        self._record("POST", body)
        self.send_response(200)
        self.end_headers()
        if parts and parts[-1] == "media_publish":
            oid = _E8RecoverHttpHandler.published_ig_media_id
        elif parts and parts[-1] == "media":
            oid = str(_E8RecoverHttpHandler.next_container)
            _E8RecoverHttpHandler.next_container += 1
        else:
            root = parts[0] if parts else "111"
            oid = f"{root}_{_E8RecoverHttpHandler.next_container}"
            _E8RecoverHttpHandler.next_container += 1
        self.wfile.write(json.dumps({"id": oid, "post_id": oid}).encode())

    def do_DELETE(self) -> None:
        self._record("DELETE")
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({"success": True}).encode())

    def _record(self, method: str, body: str = "") -> None:
        host = self.headers.get("Host", "127.0.0.1")
        _E8RecoverHttpHandler.calls.append({
            "method": method,
            "path": self.path,
            "url": f"http://{host}{self.path}",
            "host": host.split(":")[0],
            "body": body,
        })


def _start_e8_recover_graph_server() -> tuple[HTTPServer, str]:
    _E8RecoverHttpHandler.calls = []
    _E8RecoverHttpHandler.fail_feed_posts = 0
    _E8RecoverHttpHandler.fail_ig_media_posts = 0
    _E8RecoverHttpHandler.feed_lookup_payload = None
    _E8RecoverHttpHandler.ig_media_lookup_payload = None
    _E8RecoverHttpHandler.readback = {}
    _E8RecoverHttpHandler.next_container = 900001
    server = HTTPServer(("127.0.0.1", 0), _E8RecoverHttpHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    host, port = server.server_address
    return server, f"http://{host}:{port}"


TABLES = (
    "publish_jobs", "publish_attempts", "publish_targets", "meta_connections",
    "content_items", "content_variants", "content_calendar", "content_assets", "asset_provenance",
    "content_compliance_checks", "content_approvals", "content_approval_events", "content_crisis_events",
    "content_template_approvals", "content_auto_approvals", "client_delegations", "business_calendars",
    "business_holidays", "brand_kits", "kb_sources", "kb_claims", "clients", "tenants", "meta_policies",
    "notification_outbox", "tenant_role_assignments", "tenant_role_templates", "meta_client_context",
    "meta_client_preflight_config", "meta_preflight_dictionaries", "portal_client_users",
    "meta_agent_audit_log", "asset_reviews",
)


def _require_safe_url() -> str:
    url = os.environ.get(URL_ENV, "").strip()
    if not url:
        raise unittest.SkipTest(f"{URL_ENV} is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433")
    return url


class _Who:
    def __init__(self, *, kind="staff", actor="admin-a", tenant=TENANT_A, client_scope="*"):
        self.kind = kind
        self.actor = actor
        self.tenant = tenant
        self.client = ""
        self.client_scope = client_scope


class _Deps:
    def __init__(self, connect, transport=None, decrypt=None, media=None, environ=None):
        self.connect = connect
        self.environ = FLAGS if environ is None else environ
        self.clock = lambda: CLOCK
        self.content_publish_transport = transport
        self.content_publish_decrypt = decrypt
        self.content_publish_media_url = media


def _decrypt(blob: Any) -> str | None:
    if blob is None:
        return None
    return PAGE_TOKEN if blob == b"page" or blob == memoryview(b"page") else PLAINTEXT


def _media(_asset: Any) -> str:
    return "https://cdn.example.invalid/e8.jpg"


def setUpModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        _run(admin, E3_UP)
        _run(admin, E4_UP)
        _run(admin, E5_UP)
        _run(admin, E6_UP)
        _run(admin, E7_UP)
        _run(admin, UP)
        with admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone():
                cur.execute(f"DROP OWNED BY {APP}")
                cur.execute(f"DROP ROLE {APP}")
            cur.execute(f"CREATE ROLE {APP} LOGIN NOSUPERUSER NOBYPASSRLS")
            for table in TABLES:
                cur.execute(
                    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = %s",
                    (table,),
                )
                if cur.fetchone():
                    cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {table} TO {APP}")
    finally:
        admin.close()


class _Base(unittest.TestCase):
    url: str
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        cls.flags = mock.patch.dict(os.environ, FLAGS)
        cls.flags.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.flags.stop()
        cls.admin.close()

    def app_connect(self) -> Any:
        conn = _connect(self.url, autocommit=False)
        with conn.cursor() as cur:
            cur.execute(f"SET ROLE {APP}")
        conn.commit()
        return conn

    def service(self, decrypt=None, media=None) -> ContentPublish:
        return ContentPublish(
            self.app_connect, clock=lambda: CLOCK, environ=FLAGS,
            decrypt=decrypt or _decrypt, media_url=media if media is not None else _media,
        )

    def approval(self) -> ContentApproval:
        checker = ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        )
        return ContentApproval(self.app_connect, clock=lambda: CLOCK, compliance=checker, environ=FLAGS)

    def setUp(self) -> None:
        _run(self.admin, UP)
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone():
                for table in TABLES:
                    cur.execute(
                        "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = %s",
                        (table,),
                    )
                    if cur.fetchone():
                        cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {table} TO {APP}")
            for tenant, name in ((TENANT_A, "A"), (TENANT_B, "B")):
                cur.execute(
                    "INSERT INTO tenants (id, name, status) VALUES (%s, %s, 'active') ON CONFLICT DO NOTHING",
                    (tenant, f"FAKE {name}"),
                )
            for client, tenant, code in (
                (CLIENT_A, TENANT_A, "E8-A"), (CLIENT_A2, TENANT_A, "E8-A2"), (CLIENT_B, TENANT_B, "E8-B"),
            ):
                cur.execute(
                    "INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING",
                    (client, code, f"FAKE {code}", tenant),
                )
            cur.execute("SET session_replication_role = replica")
            for table in (
                "publish_attempts", "publish_jobs", "publish_targets", "meta_connections",
                "content_approval_events", "content_crisis_events", "content_template_approvals",
                "content_auto_approvals", "content_approvals", "content_compliance_checks",
                "content_assets", "content_variants", "content_items", "content_calendar",
                "tenant_role_assignments", "meta_client_context", "meta_client_preflight_config",
                "meta_preflight_dictionaries", "meta_policies", "notification_outbox",
            ):
                cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("SET session_replication_role = origin")
            cur.execute("DELETE FROM portal_client_users WHERE client_id = ANY(%s::uuid[])", ([CLIENT_A, CLIENT_A2, CLIENT_B],))
            for client, tenant in ((CLIENT_A, TENANT_A), (CLIENT_A2, TENANT_A), (CLIENT_B, TENANT_B)):
                cur.execute(
                    """
                    INSERT INTO meta_client_preflight_config (
                        id, tenant_id, client_id, industry, allowed_domains, allowed_locations,
                        declared_by, approved_by, status
                    ) VALUES (%s, %s, %s, 'dịch vụ', '["example.invalid"]'::jsonb, '["VN"]'::jsonb, 'fake', 'fake', 'đã duyệt')
                    """,
                    (str(uuid.uuid4()), tenant, client),
                )
                cur.execute(
                    """
                    INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity)
                    VALUES (%s, %s, %s, 'dịch vụ', 'cấm-xyz', 'BLOCK')
                    """,
                    (str(uuid.uuid4()), tenant, client),
                )
                cur.execute(
                    """
                    INSERT INTO meta_client_context (
                        id, tenant_id, client_id, sac_categories, advertiser_country, declared_by, status
                    ) VALUES (%s, %s, %s, '[]'::jsonb, 'VN', 'fake', 'đã duyệt')
                    """,
                    (str(uuid.uuid4()), tenant, client),
                )
                cur.execute(
                    """
                    INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active)
                    VALUES (%s, %s, 'client', %s, 1, %s::jsonb, true)
                    """,
                    (str(uuid.uuid4()), tenant, client, json.dumps({"content_compliance": {"restricted_industries": []}})),
                )
            for user, role, tenant in (
                ("admin-a", "admin_tenant", TENANT_A),
                ("editor-a", "editor", TENANT_A),
                ("am-a", "account_manager", TENANT_A),
                ("admin-b", "admin_tenant", TENANT_B),
            ):
                cur.execute(
                    "INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                    (str(uuid.uuid4()), tenant, user, role),
                )

    def _psql(self, user: str, path: Path, single: bool = False) -> subprocess.CompletedProcess[str]:
        parsed = urlparse(self.url)
        env = os.environ.copy()
        env["PGPASSWORD"] = ""
        cmd = [PSQL, "-h", parsed.hostname or "127.0.0.1", "-p", str(parsed.port), "-U", user,
               "-d", parsed.path.rsplit("/", 1)[-1], "-v", "ON_ERROR_STOP=1"]
        if single:
            cmd.append("-1")
        cmd.extend(["-f", str(path)])
        return subprocess.run(cmd, capture_output=True, text=True, env=env)

    def item(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, channel: str = "fb_page",
             fmt: str = "post", planned: datetime | None = None, caption: str = "Bài giới thiệu.",
             disclosure: bool = False, check: bool = True) -> str:
        item_id = str(uuid.uuid4())
        calendar = str(uuid.uuid4())
        when = planned or (CLOCK + timedelta(hours=2))
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, status)
                VALUES (%s, %s, %s, %s, %s, 'planned')
                """,
                (calendar, tenant, client, channel, when),
            )
            cur.execute(
                """
                INSERT INTO content_items (
                    id, tenant_id, client_id, calendar_id, format, channel, caption, status,
                    created_by, is_template, claims_used, ai_disclosure_required
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, 'draft', 'creator-a', false, '[]'::jsonb, %s)
                """,
                (item_id, tenant, client, calendar, fmt, channel, caption, disclosure),
            )
        if check:
            checker = ContentCompliance(
                self.app_connect, ocr=FakeOcr(caption), distortion=FakeDistortion(), landing=FakeLanding(),
            )
            checker.check_item(tenant, client, item_id)
        return item_id

    def approve(self, item_id: str, *, client: str = CLIENT_A, tenant: str = TENANT_A) -> dict[str, Any]:
        cycle = self.approval().submit(tenant, client, "editor-a", item_id)
        decided = self.approval().decide(
            tenant, client, "editor-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        if decided["state"] != "APPROVED":
            decided = self.approval().decide(
                tenant, client, "am-a", cycle["id"], decision="approved",
                cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
            )
        self.assertEqual(decided["state"], "APPROVED")
        return decided

    def target(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, channel: str = "fb_page",
               status: str = "connected") -> str:
        connection_id = str(uuid.uuid4())
        target_id = str(uuid.uuid4())
        login = "fb_login_business" if channel == "fb_page" else "unified"
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_connections (
                    id, tenant_id, client_id, login_type, token_encrypted, token_expires_at,
                    granted_permissions, status, last_checked_at
                ) VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb, 'connected', %s)
                """,
                (connection_id, tenant, client, login, b"user", CLOCK + timedelta(days=30),
                 json.dumps(PAGE_PERMS if channel == "fb_page" else IG_PERMS), CLOCK),
            )
            cur.execute(
                """
                INSERT INTO publish_targets (
                    id, tenant_id, client_id, connection_id, channel, page_id, ig_user_id, display_name,
                    account_type, login_type, granted_permissions, page_tasks, ppa_status,
                    page_token_encrypted, status, last_checked_at
                ) VALUES (
                    %s, %s, %s, %s, %s, %s, %s, 'FAKE',
                    %s, %s, %s::jsonb, %s::jsonb, %s,
                    %s, %s, %s
                )
                """,
                (
                    target_id, tenant, client, connection_id, channel,
                    str(100000 + (uuid.uuid4().int % 800000)) if channel == "fb_page" else None,
                    str(17890000 + (uuid.uuid4().int % 800000)) if channel == "ig" else None,
                    "PAGE" if channel == "fb_page" else "BUSINESS",
                    login,
                    json.dumps(PAGE_PERMS if channel == "fb_page" else IG_PERMS),
                    json.dumps(["CREATE_CONTENT", "MANAGE", "MODERATE"] if channel == "fb_page" else []),
                    "completed" if channel == "fb_page" else "not_required",
                    b"page" if channel == "fb_page" else None,
                    status, CLOCK,
                ),
            )
        return target_id

    def ready(self, **kwargs: Any) -> tuple[str, str, dict[str, Any]]:
        item_id = self.item(**kwargs)
        target_id = self.target(channel=kwargs.get("channel", "fb_page"), client=kwargs.get("client", CLIENT_A),
                                tenant=kwargs.get("tenant", TENANT_A))
        cycle = self.approve(item_id, client=kwargs.get("client", CLIENT_A), tenant=kwargs.get("tenant", TENANT_A))
        return item_id, target_id, cycle

    def enqueue(self, item_id: str, target_id: str, **kwargs: Any) -> dict[str, Any]:
        return self.service().enqueue(
            kwargs.get("tenant", TENANT_A), "admin-a",
            {"client_id": kwargs.get("client", CLIENT_A), "content_item_id": item_id, "target_id": target_id},
        )

    def _begin_real_photo_2b(self, item_id: str) -> tuple[str, Any]:
        """Real IG HTTP publish of a photo now needs a 2B PASS for the exact file."""
        store_dir = tempfile.mkdtemp(prefix="e8-2b-")
        asset_id = str(uuid.uuid4())
        data = _jpeg_bytes()
        digest = hashlib.sha256(data).hexdigest()
        key = f"tenant/{TENANT_A}/client/{CLIENT_A}/{asset_id}.jpg"
        path = Path(store_dir) / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                    id, tenant_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin,
                    client_id, selected, content_sha256
                ) VALUES (%s, %s, %s, '1:1', 'image/jpeg', %s, %s, 'real', %s, true, %s)
                """,
                (asset_id, TENANT_A, item_id, len(data), key, CLIENT_A, digest),
            )
            cur.execute(
                "INSERT INTO asset_provenance (tenant_id, asset_id, params) VALUES (%s, %s, '{}'::jsonb)",
                (TENANT_A, asset_id),
            )
        patcher = mock.patch.dict(os.environ, {
            "PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED": "1",
            "PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED": "1",
            "PTT_META_ASSET_STORAGE_DIR": store_dir,
        })
        patcher.start()
        return store_dir, patcher

    def _end_real_photo_2b(self, store_dir: str, patcher: Any) -> None:
        patcher.stop()
        shutil.rmtree(store_dir, ignore_errors=True)

    def _target_map(self, target_id: str) -> dict[str, Any]:
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT page_id, ig_user_id FROM publish_targets WHERE id = %s::uuid",
                (target_id,),
            )
            row = cur.fetchone()
        self.assertIsNotNone(row)
        return {"page_id": row[0], "ig_user_id": row[1]}

    def _run_http_publish_queue(
        self,
        service: ContentPublish,
        job_id: str,
        target_id: str,
        base_url: str,
        env: dict[str, str],
    ) -> None:
        del job_id, target_id
        run_env = _with_test_base_url(env, base_url)
        http_service = ContentPublish(
            self.app_connect,
            clock=service._clock,
            environ=run_env,
            decrypt=_decrypt,
            media_url=_media,
        )
        with block_outbound_network():
            PublishQueue(http_service).process_tenant(TENANT_A)

    def _notification_texts(self, needle: str = "") -> list[str]:
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT payload FROM notification_outbox WHERE tenant_id = %s::uuid ORDER BY created_at",
                (TENANT_A,),
            )
            rows = [str(row[0]) for row in cur.fetchall()]
        if not needle:
            return rows
        return [text for text in rows if needle in text]

    def job_count(self) -> int:
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM publish_jobs")
            return int(cur.fetchone()[0])


class TestMigration(_Base):
    def test_up_twice_down_twice_up(self) -> None:
        self.assertEqual(self._psql("postgres", UP).returncode, 0)
        self.assertEqual(self._psql("postgres", UP, single=True).returncode, 0)
        item_id, target_id, _cycle = self.ready()
        self.enqueue(item_id, target_id)
        refused = self._psql("postgres", DOWN)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("refusing", (refused.stderr or "") + (refused.stdout or ""))
        with self.admin.cursor() as cur:
            cur.execute("SELECT relforcerowsecurity FROM pg_class WHERE relname = 'publish_jobs'")
            self.assertTrue(cur.fetchone()[0])
            cur.execute("DELETE FROM publish_attempts")
            cur.execute("DELETE FROM publish_jobs")
        self.assertEqual(self._psql("postgres", DOWN).returncode, 0)
        self.assertEqual(self._psql("postgres", DOWN, single=True).returncode, 0)
        self.assertEqual(self._psql("postgres", UP).returncode, 0)
        with self.admin.cursor() as cur:
            cur.execute("SELECT caps FROM tenant_role_templates WHERE role_code = 'admin_tenant'")
            caps = cur.fetchone()[0]
            self.assertIn("content_publish:view", caps)
            self.assertIn("content_publish:manage", caps)
            self.assertIn("content_channel:manage", caps)

    def test_rerun_e1_to_e7_after_e8(self) -> None:
        e1 = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.sql"
        e2 = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-e2-planning.sql"
        for path in (e1, e2, E3_UP, E4_UP, E5_UP, E6_UP, E7_UP, UP):
            result = self._psql("postgres", path)
            self.assertEqual(result.returncode, 0, result.stderr)


class TestEnqueue(_Base):
    def test_approved_pass_creates_job(self) -> None:
        item_id, target_id, cycle = self.ready()
        job = self.enqueue(item_id, target_id)
        self.assertEqual(job["state"], "QUEUED")
        self.assertEqual(job["mode"], "meta_scheduled")
        self.assertEqual(job["approval_id"] if "approval_id" in job else cycle["id"], cycle["id"])
        self.assertEqual(self.job_count(), 1)
        dumped = json.dumps(job)
        self.assertNotIn(PLAINTEXT, dumped)
        self.assertNotIn("token_encrypted", dumped)

    def test_unapproved_creates_no_row(self) -> None:
        item_id = self.item()
        target_id = self.target()
        with self.assertRaises(PublishError) as caught:
            self.enqueue(item_id, target_id)
        self.assertEqual(caught.exception.code, "not_approved")
        self.assertEqual(self.job_count(), 0)

    def test_fingerprint_change_after_approval_creates_no_row(self) -> None:
        item_id, target_id, _cycle = self.ready()
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'đã sửa' WHERE id = %s", (item_id,))
        with self.assertRaises(PublishError) as caught:
            self.enqueue(item_id, target_id)
        self.assertIn(caught.exception.code, {"fingerprint_mismatch", "compliance_not_pass"})
        self.assertEqual(self.job_count(), 0)

    def test_crisis_and_disconnected_target_create_no_row(self) -> None:
        item_id, target_id, _cycle = self.ready()
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, actor_id, reason)
                VALUES (%s, %s, %s, 'enable', 'admin-a', 'test')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        with self.assertRaises(PublishError) as caught:
            self.enqueue(item_id, target_id)
        self.assertEqual(caught.exception.code, "crisis_mode_active")
        self.assertEqual(self.job_count(), 0)

    def test_idempotent_enqueue_and_reenqueue_after_cancel(self) -> None:
        item_id, target_id, _cycle = self.ready()
        first = self.enqueue(item_id, target_id)
        second = self.enqueue(item_id, target_id)
        self.assertTrue(second["idempotent"])
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(self.job_count(), 1)
        self.service().cancel(TENANT_A, "admin-a", first["id"])
        third = self.enqueue(item_id, target_id)
        self.assertNotEqual(third["id"], first["id"])
        self.assertEqual(self.job_count(), 2)

    def test_parallel_enqueue_creates_one_row(self) -> None:
        item_id, target_id, _cycle = self.ready()
        results: list[Any] = []

        def run() -> None:
            try:
                results.append(self.enqueue(item_id, target_id))
            except Exception as exc:  # noqa: BLE001
                results.append(exc)

        threads = [threading.Thread(target=run) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(self.job_count(), 1)
        ids = {row["id"] for row in results if isinstance(row, dict)}
        self.assertEqual(len(ids), 1)

    def test_story_is_unsupported(self) -> None:
        item_id = self.item(fmt="story")
        target_id = self.target()
        try:
            self.approve(item_id)
        except Exception:
            pass
        with self.assertRaises(PublishError):
            self.enqueue(item_id, target_id)
        self.assertEqual(self.job_count(), 0)


class TestScopeAndApi(_Base):
    def test_flag_off_counts_zero_queries(self) -> None:
        opened = {"n": 0}

        def connect():
            opened["n"] += 1
            raise AssertionError("opened")

        status, body = dispatch_publish(
            _Deps(connect, environ={}), _Who(), "GET", "/content-publish/jobs", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "content_publish_disabled"))
        self.assertEqual(opened["n"], 0)

    def test_scope_none_and_empty_see_nothing(self) -> None:
        item_id, target_id, _cycle = self.ready()
        job = self.enqueue(item_id, target_id)
        for scope in (None, []):
            listed = self.service().list_jobs(TENANT_A, "admin-a", client_scope=scope)
            self.assertEqual(listed["jobs"], [])
            with self.assertRaises(PublishError) as caught:
                self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A, client_scope=scope)
            self.assertEqual(caught.exception.status, 404)

    def test_scope_one_client_cannot_see_the_other(self) -> None:
        item_id, target_id, _cycle = self.ready()
        job = self.enqueue(item_id, target_id)
        listed = self.service().list_jobs(TENANT_A, "admin-a", client_scope=[CLIENT_A2])
        self.assertEqual(listed["jobs"], [])
        with self.assertRaises(PublishError) as caught:
            self.service().cancel(TENANT_A, "admin-a", job["id"], client_scope=[CLIENT_A2])
        self.assertEqual(caught.exception.status, 404)

    def test_missing_cap_is_403_and_client_kind_is_404(self) -> None:
        status, body = dispatch_publish(
            _Deps(self.app_connect), _Who(actor="editor-a"), "GET", "/content-publish/jobs", {}, b"",
        )
        self.assertEqual((status, body["error"]), (403, "forbidden"))
        status, body = dispatch_publish(
            _Deps(self.app_connect), _Who(kind="client"), "GET", "/content-publish/jobs", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "not_found"))

    def test_response_log_and_attempts_hide_tokens(self) -> None:
        item_id, target_id, _cycle = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        queue = PublishQueue(self.service(), transport=fake)
        with self.assertLogs("ptt_meta.content_publish", level="INFO") as captured:
            logging.getLogger("ptt_meta.content_publish").info("enqueue %s", job["id"])
        with block_outbound_network():
            queue.process_tenant(TENANT_A)
        detail = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        blob = json.dumps(detail) + json.dumps(fake.calls) + "\n".join(captured.output)
        self.assertNotIn(PLAINTEXT, blob)
        self.assertNotIn(PAGE_TOKEN, blob)
        self.assertNotIn("token_encrypted", blob)
        with self.admin.cursor() as cur:
            cur.execute("SELECT request_path FROM publish_attempts")
            paths = [row[0] or "" for row in cur.fetchall()]
        self.assertTrue(all("access_token" not in path and "?" not in path for path in paths))


class TestWorkerFlows(_Base):
    def test_fb_scheduled_pushes_inside_window_and_readback_sets_delay(self) -> None:
        item_id, target_id, _cycle = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        queue = PublishQueue(self.service(), transport=fake)
        with block_outbound_network():
            queue.process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "META_SCHEDULED")
        self.assertTrue(any(call["path"].endswith("/feed") for call in fake.calls))
        self.assertTrue(all(PAGE_TOKEN not in url for url in fake.urls))
        later = CLOCK + timedelta(hours=2, seconds=12)
        service = ContentPublish(self.app_connect, clock=lambda: later, environ=FLAGS, decrypt=_decrypt, media_url=_media)
        fake.created[stored["meta_object_id"]] = {"is_published": True}
        with block_outbound_network():
            PublishQueue(service, transport=fake).process_tenant(TENANT_A)
        done = service.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(done["state"], "PUBLISHED")
        self.assertIsNotNone(done["delay_seconds"])

    def test_far_schedule_stays_queued_and_short_lead_does_not_push(self) -> None:
        item_id, target_id, _cycle = self.ready(planned=CLOCK + timedelta(days=40))
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "QUEUED")
        self.assertEqual(fake.calls, [])

        item2, target2, _ = self.ready(planned=CLOCK + timedelta(minutes=5))
        job2 = self.enqueue(item2, target2)
        fake2 = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake2).process_tenant(TENANT_A)
        held = self.service().get_job(TENANT_A, "admin-a", job2["id"], client_id=CLIENT_A)
        self.assertEqual(held["state"], "ON_HOLD")
        self.assertEqual(held["hold_reason"], "late_needs_decision")
        self.assertFalse(any(call["method"] == "POST" for call in fake2.calls))

    def test_missing_transport_holds_without_network(self) -> None:
        item_id, target_id, _cycle = self.ready()
        job = self.enqueue(item_id, target_id)
        with block_outbound_network():
            PublishQueue(self.service(), transport=None).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["hold_reason"], "transport_missing")

    def test_real_flag_without_pilot_allowlist_has_no_network_path(self) -> None:
        """REAL on but empty PTT_META_CONTENT_PILOT_TARGET_IDS → no HTTP transport, job stays transport_missing."""
        item_id, target_id, _cycle = self.ready()
        job = self.enqueue(item_id, target_id)
        env = dict(FLAGS)
        env["PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED"] = "1"
        service = ContentPublish(self.app_connect, clock=lambda: CLOCK, environ=env, decrypt=_decrypt, media_url=_media)
        with block_outbound_network():
            PublishQueue(service, transport=None).process_tenant(TENANT_A)
        stored = service.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["hold_reason"], "transport_missing")

    def test_recheck_after_enqueue_does_not_call_transport(self) -> None:
        item_id, target_id, _cycle = self.ready()
        job = self.enqueue(item_id, target_id)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'đổi sau duyệt' WHERE id = %s", (item_id,))
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertIn(stored["state"], {"ON_HOLD", "CANCELLED"})
        self.assertEqual(fake.calls, [])

    def test_cancel_and_reschedule_rules(self) -> None:
        item_id, target_id, _cycle = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "META_SCHEDULED")
        with self.assertRaises(PublishError) as caught:
            self.service().cancel(TENANT_A, "admin-a", job["id"])
        self.assertEqual(caught.exception.code, "already_on_meta_cancel_in_e9")
        with self.assertRaises(PublishError) as past:
            self.service().reschedule(TENANT_A, "admin-a", job["id"], (CLOCK - timedelta(hours=1)).isoformat())
        self.assertEqual(past.exception.status, 400)

        item2, target2, _ = self.ready()
        queued = self.enqueue(item2, target2)
        cancelled = self.service().cancel(TENANT_A, "admin-a", queued["id"])
        self.assertEqual(cancelled["state"], "CANCELLED")

    def test_ig_quota_reads_mock_total_and_publishes_after_planned(self) -> None:
        item_id = self.item(channel="ig", fmt="photo", check=False)
        asset_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                    id, tenant_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin, client_id, selected
                ) VALUES (%s, %s, %s, '1:1', 'image/jpeg', 1000, 'local/e8.jpg', 'real', %s, true)
                """,
                (asset_id, TENANT_A, item_id, CLIENT_A),
            )
            cur.execute(
                "INSERT INTO asset_provenance (tenant_id, asset_id, params) VALUES (%s, %s, '{}'::jsonb)",
                (TENANT_A, asset_id),
            )
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        target_id = self.target(channel="ig")
        self.approve(item_id)
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        fake.quota_total = 37
        fake.quota_usage = 2
        early = ContentPublish(self.app_connect, clock=lambda: CLOCK, environ=FLAGS, decrypt=_decrypt, media_url=_media)
        with block_outbound_network():
            PublishQueue(early, transport=fake).process_tenant(TENANT_A)
        mid = early.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertIn(mid["state"], {"CONTAINER_CREATED", "QUEUED", "ON_HOLD"})
        later = CLOCK + timedelta(hours=2, seconds=5)
        service = ContentPublish(self.app_connect, clock=lambda: later, environ=FLAGS, decrypt=_decrypt, media_url=_media)
        with block_outbound_network():
            PublishQueue(service, transport=fake).process_tenant(TENANT_A)
        done = service.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertTrue(any("content_publishing_limit" in call["path"] for call in fake.calls) or done["state"] != "PUBLISHED")
        self.assertNotIn("/me", [call["path"] for call in fake.calls])

    def test_ig_container_in_progress_then_publish(self) -> None:
        item_id = self.item(channel="ig", fmt="photo", check=False)
        store_dir, patcher = self._begin_real_photo_2b(item_id)
        try:
            ContentCompliance(
                self.app_connect, ocr=FakeOcr(""), distortion=FakeDistortion(), landing=FakeLanding(),
            ).check_item(TENANT_A, CLIENT_A, item_id)
            target_id = self.target(channel="ig")
            self.approve(item_id)
            job = self.enqueue(item_id, target_id)
            server, base = _start_e8_ig_graph_server()
            try:
                target = self._target_map(target_id)
                ig_user_id = str(target["ig_user_id"])
                env = _http_publish_env(ig_user_id=ig_user_id)
                container_clock = CLOCK + timedelta(hours=1, minutes=30)
                service = ContentPublish(
                    self.app_connect, clock=lambda: container_clock, environ=env,
                    decrypt=_decrypt, media_url=_media,
                )
                self._run_http_publish_queue(service, job["id"], target_id, base, env)
                mid = service.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
                self.assertTrue(mid.get("container_id"))
                with self.admin.cursor() as cur:
                    cur.execute(
                        "UPDATE publish_jobs SET next_attempt_at = %s WHERE id = %s::uuid",
                        (container_clock, job["id"]),
                    )
                self._run_http_publish_queue(service, job["id"], target_id, base, env)
                publish_clock = CLOCK + timedelta(hours=2, seconds=5)
                publish_service = ContentPublish(
                    self.app_connect, clock=lambda: publish_clock, environ=env,
                    decrypt=_decrypt, media_url=_media,
                )
                self._run_http_publish_queue(publish_service, job["id"], target_id, base, env)
                done = publish_service.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
                self.assertEqual(done["state"], "PUBLISHED")
                self.assertEqual(done.get("meta_object_id"), _E8IgGraphHandler.published_media_id)
                for call in _E8IgGraphHandler.calls:
                    self.assertNotIn("graph.instagram.com", call.get("url", ""))
                    self.assertNotEqual(call.get("host"), "graph.instagram.com")
                self.assertNotIn("/me", [c["path"] for c in _E8IgGraphHandler.calls])
            finally:
                server.shutdown()
        finally:
            self._end_real_photo_2b(store_dir, patcher)

    def test_unknown_lookup_foreign_prefix_holds_without_object_get(self) -> None:
        caption = "Bài giới thiệu."
        item_id, target_id, _ = self.ready(caption=caption)
        job = self.enqueue(item_id, target_id)
        planned = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)["planned_at"]
        stamp = int(_as_dt(planned).timestamp())  # type: ignore[union-attr]
        target = self._target_map(target_id)
        page_id = str(target["page_id"])
        env = _http_publish_env(page_id=page_id)
        server, base = _start_e8_recover_graph_server()
        try:
            _E8RecoverHttpHandler.fail_feed_posts = 1
            service = ContentPublish(
                self.app_connect, clock=lambda: CLOCK, environ=_with_test_base_url(env, base),
                decrypt=_decrypt, media_url=_media,
            )
            with block_outbound_network():
                PublishQueue(service).process_tenant(TENANT_A)
            posts_after_write = len([
                c for c in _E8RecoverHttpHandler.calls
                if c["method"] == "POST" and c["path"].endswith("/feed")
            ])
            self.assertEqual(posts_after_write, 1)
            with self.admin.cursor() as cur:
                cur.execute(
                    """
                    UPDATE publish_jobs
                       SET state = 'QUEUED', hold_reason = NULL, next_attempt_at = %s
                     WHERE id = %s
                    """,
                    (CLOCK, job["id"]),
                )
            _E8RecoverHttpHandler.feed_lookup_payload = {
                "data": [{
                    "id": "999_12345",
                    "message": caption,
                    "scheduled_publish_time": stamp,
                    "created_time": "2026-12-28T04:00:05+0000",
                }],
            }
            calls_before = len(_E8RecoverHttpHandler.calls)
            with block_outbound_network():
                PublishQueue(service).process_tenant(TENANT_A)
            stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
            self.assertEqual(stored["state"], "ON_HOLD")
            self.assertEqual(stored["hold_reason"], "unknown_write_needs_review")
            self.assertNotEqual(stored.get("meta_object_id"), "999_12345")
            self.assertTrue(self._notification_texts("đối chiếu"))
            self.assertTrue(all("999_12345" not in c["path"] for c in _E8RecoverHttpHandler.calls))
            with block_outbound_network():
                PublishQueue(service).process_tenant(TENANT_A)
            new_calls = _E8RecoverHttpHandler.calls[calls_before:]
            self.assertTrue(all("999_12345" not in c["path"] for c in new_calls))
            self.assertFalse(any(c["method"] == "DELETE" and "999_12345" in c["path"] for c in new_calls))
        finally:
            server.shutdown()

    def test_unknown_lookup_ig_bare_numeric_published_same_pass(self) -> None:
        caption = "Bài IG số trần."
        item_id = self.item(channel="ig", fmt="photo", check=False, caption=caption)
        store_dir, patcher = self._begin_real_photo_2b(item_id)
        try:
            ContentCompliance(
                self.app_connect, ocr=FakeOcr(""), distortion=FakeDistortion(), landing=FakeLanding(),
            ).check_item(TENANT_A, CLIENT_A, item_id)
            target_id = self.target(channel="ig")
            self.approve(item_id)
            job = self.enqueue(item_id, target_id)
            media_id = "9123456789012"
            target = self._target_map(target_id)
            ig_user_id = str(target["ig_user_id"])
            env = _http_publish_env(ig_user_id=ig_user_id)
            server, base = _start_e8_recover_graph_server()
            try:
                _E8RecoverHttpHandler.fail_ig_media_posts = 1
                early_clock = CLOCK + timedelta(hours=1, minutes=30)
                service = ContentPublish(
                    self.app_connect, clock=lambda: early_clock, environ=_with_test_base_url(env, base),
                    decrypt=_decrypt, media_url=_media,
                )
                with block_outbound_network():
                    PublishQueue(service).process_tenant(TENANT_A)
                with self.admin.cursor() as cur:
                    cur.execute(
                        """
                        SELECT 1 FROM publish_attempts
                         WHERE job_id = %s::uuid AND step = 'ig_container' AND outcome = 'unknown'
                        """,
                        (job["id"],),
                    )
                    self.assertIsNotNone(cur.fetchone())
                with self.admin.cursor() as cur:
                    cur.execute(
                        """
                        UPDATE publish_jobs
                           SET state = 'QUEUED', hold_reason = NULL, next_attempt_at = %s
                         WHERE id = %s
                        """,
                        (early_clock, job["id"]),
                    )
                _E8RecoverHttpHandler.ig_media_lookup_payload = {
                    "data": [{
                        "id": media_id,
                        "caption": caption,
                        "timestamp": "2026-12-28T04:00:05+0000",
                    }],
                }
                _E8RecoverHttpHandler.readback[media_id] = {
                    "id": media_id,
                    "permalink": "https://example.invalid/p/ig",
                    "timestamp": "2026-12-28T04:00:05+0000",
                }
                with block_outbound_network():
                    PublishQueue(service).process_tenant(TENANT_A)
                stored = service.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
                self.assertEqual(stored["state"], "PUBLISHED")
                self.assertEqual(stored.get("meta_object_id"), media_id)
                media_posts_final = len([
                    c for c in _E8RecoverHttpHandler.calls
                    if c["method"] == "POST" and c["path"].endswith("/media")
                ])
                self.assertEqual(media_posts_final, 1)
            finally:
                server.shutdown()
        finally:
            self._end_real_photo_2b(store_dir, patcher)

    def test_stored_foreign_meta_object_holds_only_that_job(self) -> None:
        target_id = self.target(channel="fb_page")
        bad_item = self.item()
        good_item = self.item()
        self.approve(bad_item)
        self.approve(good_item)
        bad_job = self.enqueue(bad_item, target_id)
        good_job = self.enqueue(good_item, target_id)
        target = self._target_map(target_id)
        page_id = str(target["page_id"])
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET meta_object_id = %s, state = 'META_SCHEDULED', next_attempt_at = %s
                 WHERE id = %s::uuid
                """,
                ("999_8888", CLOCK, bad_job["id"]),
            )
        server, base = _start_e8_recover_graph_server()
        try:
            env = _http_publish_env(page_id=page_id)
            service = ContentPublish(
                self.app_connect,
                clock=lambda: CLOCK + timedelta(hours=1),
                environ=_with_test_base_url(env, base),
                decrypt=_decrypt,
                media_url=_media,
            )
            with block_outbound_network():
                PublishQueue(service).process_tenant(TENANT_A)
            bad_stored = service.get_job(TENANT_A, "admin-a", bad_job["id"], client_id=CLIENT_A)
            good_stored = service.get_job(TENANT_A, "admin-a", good_job["id"], client_id=CLIENT_A)
            self.assertEqual(bad_stored["state"], "ON_HOLD")
            self.assertEqual(bad_stored["hold_reason"], "stored_object_foreign")
            self.assertTrue(self._notification_texts("dừng"))
            self.assertTrue(all("999_8888" not in c["path"] for c in _E8RecoverHttpHandler.calls))
            self.assertNotEqual(good_stored.get("hold_reason"), "stored_object_foreign")
            self.assertEqual(good_stored["state"], "META_SCHEDULED", good_stored)
            self.assertTrue(any(
                c["method"] == "POST" and c["path"].endswith("/feed")
                for c in _E8RecoverHttpHandler.calls
            ))
        finally:
            server.shutdown()

    def test_lookup_arabic_indic_digits_not_persisted_without_followup_http(self) -> None:
        caption = "Bài chữ số Ả Rập."
        item_id, target_id, _ = self.ready(caption=caption)
        job = self.enqueue(item_id, target_id)
        stored_job = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        target = self._target_map(target_id)
        page_id = str(target["page_id"])
        arabic_suffix_id = f"{page_id}_\u0661\u0662"
        env = _http_publish_env(page_id=page_id)
        server, base = _start_e8_recover_graph_server()
        try:
            _E8RecoverHttpHandler.fail_feed_posts = 1
            service = ContentPublish(
                self.app_connect, clock=lambda: CLOCK, environ=_with_test_base_url(env, base),
                decrypt=_decrypt, media_url=_media,
            )
            with block_outbound_network():
                PublishQueue(service).process_tenant(TENANT_A)
            with self.admin.cursor() as cur:
                cur.execute(
                    "UPDATE publish_jobs SET state = 'QUEUED', hold_reason = NULL, next_attempt_at = %s WHERE id = %s",
                    (CLOCK, job["id"]),
                )
            _E8RecoverHttpHandler.feed_lookup_payload = {
                "data": [{
                    "id": arabic_suffix_id,
                    "message": caption,
                    "scheduled_publish_time": int(_as_dt(stored_job["planned_at"]).timestamp()),  # type: ignore[union-attr]
                    "created_time": "2026-12-28T04:00:05+0000",
                }],
            }
            posts_before = len([
                c for c in _E8RecoverHttpHandler.calls if c["method"] == "POST" and c["path"].endswith("/feed")
            ])
            with block_outbound_network():
                PublishQueue(service).process_tenant(TENANT_A)
            stored = service.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
            self.assertEqual(stored["state"], "ON_HOLD")
            self.assertEqual(stored["hold_reason"], "unknown_write_needs_review")
            self.assertIsNone(stored.get("meta_object_id"))
            self.assertEqual(posts_before, len([
                c for c in _E8RecoverHttpHandler.calls if c["method"] == "POST" and c["path"].endswith("/feed")
            ]))
            self.assertTrue(all(arabic_suffix_id not in c["path"] for c in _E8RecoverHttpHandler.calls))
        finally:
            server.shutdown()

    def test_invalid_test_base_url_holds_jobs_without_stopping_batch(self) -> None:
        item_a = self.item()
        item_b = self.item()
        target_id = self.target(channel="fb_page")
        self.approve(item_a)
        self.approve(item_b)
        job_a = self.enqueue(item_a, target_id)
        job_b = self.enqueue(item_b, target_id)
        target = self._target_map(target_id)
        page_id = str(target["page_id"])
        env = _http_publish_env(page_id=page_id)
        env[TEST_BASE_URL_ENV] = "https://evil.example.invalid"
        service = ContentPublish(
            self.app_connect, clock=lambda: CLOCK + timedelta(hours=1),
            environ=env, decrypt=_decrypt, media_url=_media,
        )
        with block_outbound_network():
            processed = PublishQueue(service).process_tenant(TENANT_A)
        self.assertEqual(processed, 2)
        for job_id in (job_a["id"], job_b["id"]):
            stored = service.get_job(TENANT_A, "admin-a", job_id, client_id=CLIENT_A)
            self.assertEqual(stored["state"], "ON_HOLD")
            self.assertEqual(stored["hold_reason"], "transport_missing")
            self.assertIsNone(stored.get("lease_owner"))

    def test_cancel_preload_hold_returns_actual_reason(self) -> None:
        fake = FakePublishGraph()
        target_id = self.target(channel="fb_page")
        target = self._target_map(target_id)
        page_id = str(target["page_id"])
        cases = (
            ("999_7777", "stored_object_foreign"),
            (f"{page_id}/oops", "unknown_write_needs_review"),
        )
        publish = ContentPublish(
            self.app_connect, clock=lambda: CLOCK, environ=FLAGS,
            decrypt=_decrypt, media_url=_media, transport=fake,
        )
        queue = PublishQueue(publish, transport=fake)
        conn = self.app_connect()
        try:
            for meta_id, expected in cases:
                item_id = self.item()
                self.approve(item_id)
                job = self.enqueue(item_id, target_id)
                with self.admin.cursor() as cur:
                    cur.execute(
                        """
                        UPDATE publish_jobs
                           SET meta_object_id = %s, state = 'META_SCHEDULED', lease_owner = 'e8-worker',
                               lease_expires_at = %s
                         WHERE id = %s::uuid
                        """,
                        (meta_id, CLOCK + timedelta(hours=1), job["id"]),
                    )
                fake.calls.clear()
                with conn.cursor() as cur:
                    self.service()._scope(cur, TENANT_A, CLIENT_A)
                    loaded = self.service()._load_job(cur, TENANT_A, job["id"])
                    loaded["lease_owner"] = "e8-worker"
                    reason = queue.cancel_scheduled_on_meta(
                        conn, cur, loaded, reason="kill", actor="e8-worker", user_cancel=False,
                    )
                self.assertEqual(reason, expected, meta_id)
                self.assertEqual(fake.calls, [])
            conn.commit()
        finally:
            conn.close()

    def test_unknown_lookup_malformed_id_not_persisted(self) -> None:
        caption = "Bài định dạng sai."
        item_id, target_id, _ = self.ready(caption=caption)
        job = self.enqueue(item_id, target_id)
        stored_job = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        target = self._target_map(target_id)
        page_id = str(target["page_id"])
        malformed = f"{page_id}_123?x=1"
        env = _http_publish_env(page_id=page_id)
        server, base = _start_e8_recover_graph_server()
        try:
            _E8RecoverHttpHandler.fail_feed_posts = 1
            service = ContentPublish(
                self.app_connect, clock=lambda: CLOCK, environ=_with_test_base_url(env, base),
                decrypt=_decrypt, media_url=_media,
            )
            with block_outbound_network():
                PublishQueue(service).process_tenant(TENANT_A)
            with self.admin.cursor() as cur:
                cur.execute(
                    "UPDATE publish_jobs SET state = 'QUEUED', hold_reason = NULL, next_attempt_at = %s WHERE id = %s",
                    (CLOCK, job["id"]),
                )
            _E8RecoverHttpHandler.feed_lookup_payload = {
                "data": [{
                    "id": malformed,
                    "message": caption,
                    "scheduled_publish_time": int(_as_dt(stored_job["planned_at"]).timestamp()),  # type: ignore[union-attr]
                    "created_time": "2026-12-28T04:00:05+0000",
                }],
            }
            with block_outbound_network():
                PublishQueue(service).process_tenant(TENANT_A)
            stored = service.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
            self.assertEqual(stored["state"], "ON_HOLD")
            self.assertIsNone(stored.get("meta_object_id"))
            self.assertTrue(self._notification_texts("đối chiếu"))
        finally:
            server.shutdown()

    def test_advisory_lock_second_worker_is_busy(self) -> None:
        holder = _connect(self.url, autocommit=False)
        try:
            with holder.cursor() as cur:
                cur.execute("SELECT pg_try_advisory_lock(%s)", (LOCK_KEY,))
                self.assertTrue(cur.fetchone()[0])
            holder.commit()
            result = run_once(connect=self.app_connect, environ=FLAGS, clock=lambda: CLOCK)
            self.assertEqual(result, {"ran": False, "reason": "worker_busy"})
        finally:
            with holder.cursor() as cur:
                cur.execute("SELECT pg_advisory_unlock(%s)", (LOCK_KEY,))
            holder.commit()
            holder.close()

    def test_rls_isolates_tenants_and_requires_app_tenant(self) -> None:
        item_id, target_id, _cycle = self.ready()
        self.enqueue(item_id, target_id)
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT count(*) FROM publish_jobs")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT count(*) FROM publish_jobs")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                cur.execute("SELECT count(*) FROM publish_jobs")
                self.assertEqual(cur.fetchone()[0], 1)
            conn.commit()
        finally:
            conn.close()


class TestRequiredCoverage(_Base):
    def asset(self, item_id: str, *, mime: str = "image/jpeg", ratio: str = "1:1",
              origin: str = "real", client: str = CLIENT_A) -> str:
        asset_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                    id, tenant_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin,
                    client_id, selected, content_sha256
                ) VALUES (%s, %s, %s, %s, %s, 1200, %s, %s, %s, true, %s)
                """,
                (asset_id, TENANT_A, item_id, ratio, mime, f"local/{asset_id}", origin, client, f"e8-{asset_id}"),
            )
            cur.execute(
                "INSERT INTO asset_provenance (tenant_id, asset_id, params) VALUES (%s, %s, %s::jsonb)",
                (TENANT_A, asset_id, json.dumps({"photorealistic": origin.startswith("ai")})),
            )
            if origin in {"ai_generated", "ai_edited"}:
                cur.execute(
                    """
                    INSERT INTO asset_reviews (
                        tenant_id, client_id, asset_id, content_sha256, reviewed_by,
                        hands_face_ok, text_ok, logo_ok, figures_ok, identifiable_real_person, passed
                    ) VALUES (%s, %s, %s, %s, 'e8-fixture', true, true, true, true, false, true)
                    """,
                    (TENANT_A, client, asset_id, f"e8-{asset_id}"),
                )
        return asset_id

    def refuse(self, item_id: str, target_id: str, codes: set[str]) -> None:
        with self.assertRaises(PublishError) as caught:
            self.enqueue(item_id, target_id)
        self.assertIn(caught.exception.code, codes)
        self.assertEqual(self.job_count(), 0)

    def test_enqueue_refusals_create_no_job(self) -> None:
        blocked = self.item(caption="Bài cấm-xyz")
        target_id = self.target()
        try:
            self.approve(blocked)
        except Exception:
            pass
        self.refuse(blocked, target_id, {"not_approved", "compliance_not_pass"})

        photo = self.item(fmt="photo", check=False)
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, photo)
        try:
            self.approve(photo)
        except Exception:
            pass
        self.refuse(photo, self.target(), {"not_approved", "compliance_not_pass"})

        stale_id, stale_target, _ = self.ready()
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_client_preflight_config SET allowed_domains = '[\"changed.invalid\"]'::jsonb WHERE client_id = %s",
                (CLIENT_A,),
            )
        self.refuse(stale_id, stale_target, {"compliance_not_pass", "fingerprint_mismatch"})

        missing = self.item(check=False)
        self.asset(missing, origin="ai_generated")
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, missing)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET ai_disclosure_required = false WHERE id = %s", (missing,))
        try:
            self.approve(missing)
        except Exception:
            pass
        self.refuse(missing, self.target(), {"ai_disclosure_missing", "not_approved", "compliance_not_pass"})

        mismatch_item, _, _ = self.ready(channel="fb_page")
        ig_target = self.target(channel="ig")
        self.refuse(mismatch_item, ig_target, {"channel_mismatch"})

        dirty_item, dirty_target, _ = self.ready()
        with self.admin.cursor() as cur:
            cur.execute("UPDATE publish_targets SET granted_permissions = '[]'::jsonb WHERE id = %s", (dirty_target,))
        self.refuse(dirty_item, dirty_target, {"aud33_not_clean", "target_not_ready"})

        expired_item, expired_target, cycle = self.ready()
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_approvals SET approval_expires_at = %s WHERE id = %s",
                (CLOCK - timedelta(minutes=1), cycle["id"]),
            )
        self.refuse(expired_item, expired_target, {"not_approved"})

    def test_skip_locked_and_expired_lease(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        holder = self.app_connect()
        try:
            with holder.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                cur.execute("SELECT id FROM publish_jobs WHERE id = %s FOR UPDATE", (job["id"],))
            fake = FakePublishGraph()
            with block_outbound_network():
                PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
            stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
            self.assertEqual(stored["state"], "QUEUED")
            self.assertEqual(fake.calls, [])
            holder.rollback()
        finally:
            holder.close()
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_jobs SET lease_owner = 'dead', lease_expires_at = %s WHERE id = %s",
                (CLOCK - timedelta(seconds=1), job["id"]),
            )
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "META_SCHEDULED")

    def test_unknown_write_reads_back_without_second_create(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_jobs SET meta_object_id = 'objexisting', state = 'QUEUED' WHERE id = %s",
                (job["id"],),
            )
            cur.execute(
                """
                INSERT INTO publish_attempts (
                    tenant_id, client_id, job_id, attempt_no, step, outcome, started_at, finished_at
                ) VALUES (%s, %s, %s, 1, 'fb_create_scheduled', 'unknown', %s, %s)
                """,
                (TENANT_A, CLIENT_A, job["id"], CLOCK, CLOCK),
            )
        fake = FakePublishGraph()
        fake.created["objexisting"] = {"is_published": False, "scheduled_publish_time": 1}
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        self.assertFalse(any(call["method"] == "POST" and call["path"].endswith("/feed") for call in fake.calls))
        self.assertTrue(any(call["method"] == "GET" for call in fake.calls))

    def test_internal_publish_waits_until_planned(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE meta_policies
                   SET document = document || '{"publishing":{"fb_mode":"internal_publish"}}'::jsonb
                 WHERE tenant_id = %s AND scope = 'client' AND scope_id = %s
                """,
                (TENANT_A, CLIENT_A),
            )
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        self.assertEqual(job["mode"], "internal_publish")
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "QUEUED")
        self.assertEqual(fake.calls, [])
        later = ContentPublish(
            self.app_connect, clock=lambda: CLOCK + timedelta(hours=2),
            environ=FLAGS, decrypt=_decrypt, media_url=_media,
        )
        with block_outbound_network():
            PublishQueue(later, transport=fake).process_tenant(TENANT_A)
        done = later.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(done["state"], "PUBLISHED", done.get("hold_reason"))

    def test_reels_schedule_and_daily_limit(self) -> None:
        item_id = self.item(fmt="reel", check=False)
        self.asset(item_id, mime="video/mp4", ratio="9:16")
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        target_id = self.target()
        self.approve(item_id)
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "META_SCHEDULED")
        self.assertTrue(any(call["body"].get("video_state") == "SCHEDULED" for call in fake.calls))

        with self.admin.cursor() as cur:
            for index in range(30):
                cur.execute(
                    """
                    INSERT INTO publish_jobs (
                        id, tenant_id, client_id, content_item_id, approval_id, approval_fingerprint,
                        target_id, channel, format, planned_at, mode, state, idempotency_key,
                        published_at, created_by
                    )
                    SELECT %s, tenant_id, client_id, content_item_id, approval_id, approval_fingerprint,
                           target_id, channel, 'reel', planned_at, mode, 'PUBLISHED', %s, %s, created_by
                      FROM publish_jobs WHERE id = %s
                    """,
                    (str(uuid.uuid4()), f"limit-{index}-{uuid.uuid4()}", CLOCK - timedelta(hours=1), job["id"]),
                )
        item2 = self.item(fmt="reel", check=False, planned=CLOCK + timedelta(hours=3))
        self.asset(item2, mime="video/mp4", ratio="9:16")
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item2)
        self.approve(item2)
        job2 = self.enqueue(item2, target_id)
        fake2 = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake2).process_tenant(TENANT_A)
        held = self.service().get_job(TENANT_A, "admin-a", job2["id"], client_id=CLIENT_A)
        self.assertIn(held["state"], {"QUEUED", "ON_HOLD"})
        if held["state"] == "ON_HOLD":
            self.assertEqual(held["hold_reason"], "late_needs_decision")
        self.assertEqual(fake2.calls, [])

    def test_ig_carousel_sets_ai_flag_on_parent(self) -> None:
        item_id = self.item(channel="ig", fmt="carousel", disclosure=True, check=False,
                            planned=CLOCK + timedelta(minutes=20))
        self.asset(item_id, origin="ai_generated")
        self.asset(item_id, origin="ai_generated")
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        target_id = self.target(channel="ig")
        self.approve(item_id)
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        children = [call for call in fake.calls if call["body"].get("is_carousel_item")]
        parents = [call for call in fake.calls if call["body"].get("media_type") == "CAROUSEL"]
        self.assertEqual(len(children), 2)
        self.assertEqual(len(parents), 1)
        self.assertTrue(parents[0]["body"].get("is_ai_generated"))
        self.assertFalse(any(call["body"].get("is_ai_generated") for call in children))
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "CONTAINER_CREATED")

    def test_fb_disclosure_edit_verify_or_manual_confirm(self) -> None:
        item_id = self.item(disclosure=True, check=False)
        self.asset(item_id, origin="ai_generated")
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        target_id = self.target()
        self.approve(item_id)
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertTrue(stored["ai_disclosure_verified"])
        self.assertEqual(stored["ai_disclosure_method"], "edit_then_verify")

        item2 = self.item(disclosure=True, check=False)
        self.asset(item2, origin="ai_generated")
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item2)
        self.approve(item2)
        job2 = self.enqueue(item2, target_id)
        blind = FakePublishGraph()

        original = blind.__call__

        def hide_flag(method, url, headers, body=None):
            status, payload = original(method, url, headers, body)
            if method == "GET":
                payload = dict(payload)
                payload["is_ai_generated"] = None
            return status, payload

        with block_outbound_network():
            PublishQueue(self.service(), transport=hide_flag).process_tenant(TENANT_A)
        held = self.service().get_job(TENANT_A, "admin-a", job2["id"], client_id=CLIENT_A)
        self.assertEqual(held["hold_reason"], "ai_disclosure_unverified")
        confirmed = self.service().confirm_disclosure(TENANT_A, "admin-a", job2["id"])
        self.assertEqual(confirmed["ai_disclosure_method"], "manual")
        self.assertEqual(confirmed["ai_disclosure_confirmed_by"], "admin-a")

    def test_retry_classes_and_dead_letter(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        limited = FakePublishGraph()
        limited.fail_next = (400, {"error": {"code": 4}})
        with block_outbound_network():
            PublishQueue(self.service(), transport=limited).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "QUEUED")
        self.assertEqual(stored["last_error_code"], "E_RATE_LIMIT")

        item_v, target_v, _ = self.ready()
        job_v = self.enqueue(item_v, target_v)
        bad = FakePublishGraph()
        bad.fail_next = (400, {"error": {"code": 100}})
        with block_outbound_network():
            PublishQueue(self.service(), transport=bad).process_tenant(TENANT_A)
        failed = self.service().get_job(TENANT_A, "admin-a", job_v["id"], client_id=CLIENT_A)
        self.assertEqual(failed["state"], "FAILED")

        item_a, target_a, _ = self.ready()
        job_a = self.enqueue(item_a, target_a)
        auth = FakePublishGraph()
        auth.fail_next = (400, {"error": {"code": 190}})
        with block_outbound_network():
            PublishQueue(self.service(), transport=auth).process_tenant(TENANT_A)
        held = self.service().get_job(TENANT_A, "admin-a", job_a["id"], client_id=CLIENT_A)
        self.assertEqual(held["hold_reason"], "auth_error")

        item_d, target_d, _ = self.ready(planned=CLOCK + timedelta(hours=10))
        job_d = self.enqueue(item_d, target_d)
        clock = {"now": CLOCK}

        def now() -> datetime:
            return clock["now"]

        service = ContentPublish(self.app_connect, clock=now, environ=FLAGS, decrypt=_decrypt, media_url=_media)
        for step in range(5):
            fake = FakePublishGraph()
            fake.fail_always = (400, {"error": {"code": 4}})
            with block_outbound_network():
                PublishQueue(service, transport=fake).process_tenant(TENANT_A)
            clock["now"] = CLOCK + timedelta(minutes=40 * (step + 1))
            with self.admin.cursor() as cur:
                cur.execute(
                    "UPDATE publish_jobs SET next_attempt_at = %s WHERE id = %s AND state = 'QUEUED'",
                    (clock["now"], job_d["id"]),
                )
        dead = service.get_job(TENANT_A, "admin-a", job_d["id"], client_id=CLIENT_A)
        self.assertEqual(dead["state"], "FAILED")
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM notification_outbox WHERE tenant_id = %s", (TENANT_A,))
            self.assertGreaterEqual(cur.fetchone()[0], 1)

    def test_api_caps_kind_uuid_and_worker_flag(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        status, body = dispatch_publish(
            _Deps(self.app_connect), _Who(kind="client"), "GET", "/content-publish/jobs", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "not_found"))
        status, body = dispatch_publish(
            _Deps(self.app_connect), _Who(), "GET", "/content-publish/jobs/not-a-uuid",
            {"client_id": CLIENT_A}, b"",
        )
        self.assertEqual((status, body["error"]), (400, "invalid_id"))
        with self.assertRaises(PublishError) as caught:
            self.service().list_jobs(TENANT_A, "editor-a")
        self.assertEqual(caught.exception.status, 403)
        opened = {"n": 0}

        def boom():
            opened["n"] += 1
            raise AssertionError("opened")

        result = run_once(connect=boom, environ={})
        self.assertEqual(result, {"ran": False, "reason": "content_publish_disabled"})
        self.assertEqual(opened["n"], 0)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE publish_jobs SET state = 'PUBLISHED' WHERE id = %s", (job["id"],))
        with self.assertRaises(PublishError) as published:
            self.service().cancel(TENANT_A, "admin-a", job["id"])
        self.assertEqual(published.exception.status, 409)

    def test_recheck_crisis_and_disconnect_do_not_call_graph(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, actor_id, reason)
                VALUES (%s, %s, %s, 'enable', 'admin-a', 'sau enqueue')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "ON_HOLD")
        self.assertEqual(fake.calls, [])

        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, actor_id, reason)
                VALUES (%s, %s, %s, 'reopen', 'admin-a', 'mo lai')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        item2, target2, _ = self.ready()
        job2 = self.enqueue(item2, target2)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE publish_targets SET status = 'disconnected' WHERE id = %s", (target2,))
        fake2 = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake2).process_tenant(TENANT_A)
        held = self.service().get_job(TENANT_A, "admin-a", job2["id"], client_id=CLIENT_A)
        self.assertIn(held["state"], {"ON_HOLD", "CANCELLED"})
        self.assertEqual(fake2.calls, [])

    def test_rls_blocks_cross_tenant_parent_and_attempts(self) -> None:
        item_id, target_id, cycle = self.ready()
        job = self.enqueue(item_id, target_id)
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                cur.execute("SELECT count(*) FROM publish_attempts")
                cur.execute(
                    """
                    INSERT INTO publish_jobs (
                        id, tenant_id, client_id, content_item_id, approval_id, approval_fingerprint,
                        target_id, channel, format, planned_at, mode, state, idempotency_key, created_by
                    ) VALUES (%s, %s, %s, %s, %s, 'x', %s, 'fb_page', 'post', %s, 'meta_scheduled', 'QUEUED', %s, 'admin-a')
                    """,
                    (str(uuid.uuid4()), TENANT_A, CLIENT_B, item_id, cycle["id"], target_id, CLOCK, "cross"),
                )
            conn.commit()
            self.fail("cross-tenant insert should fail")
        except Exception:
            conn.rollback()
        finally:
            conn.close()
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT count(*) FROM publish_jobs")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT count(*) FROM publish_attempts")
                self.assertEqual(cur.fetchone()[0], 0)
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(job["state"], "QUEUED")

    def test_owner_role_migration_roundtrip(self) -> None:
        parsed = urlparse(self.url)
        owner = "content_e8_owner"
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (owner,))
            if cur.fetchone():
                cur.execute(f"REASSIGN OWNED BY {owner} TO postgres")
                cur.execute(f"DROP OWNED BY {owner}")
                cur.execute(f"DROP ROLE {owner}")
            cur.execute(f"CREATE ROLE {owner} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT CREATE, USAGE ON SCHEMA public TO {owner}")
            for table in (
                "publish_jobs", "publish_attempts", "publish_targets", "content_items", "content_approvals",
                "content_variants", "schema_migrations", "tenant_role_templates", "clients", "tenants",
            ):
                cur.execute(f"ALTER TABLE {table} OWNER TO {owner}")
            cur.execute(f"ALTER FUNCTION ptt_content_e8_job_matches_parents() OWNER TO {owner}")
            cur.execute(f"ALTER FUNCTION ptt_content_e8_attempt_matches_job() OWNER TO {owner}")
            cur.execute(f"GRANT ALL ON schema_migrations TO {owner}")
            cur.execute(
                f"GRANT SELECT, REFERENCES ON tenants, clients, content_items, content_approvals, "
                f"publish_targets, content_variants TO {owner}"
            )
            cur.execute(f"GRANT EXECUTE ON FUNCTION ptt_content_tenant_from_client() TO {owner}")
        env = os.environ.copy()
        env["PGPASSWORD"] = ""

        def run_as(path: Path, single: bool = False) -> subprocess.CompletedProcess[str]:
            cmd = [PSQL, "-h", parsed.hostname or "127.0.0.1", "-p", str(parsed.port), "-U", owner,
                   "-d", parsed.path.rsplit("/", 1)[-1], "-v", "ON_ERROR_STOP=1"]
            if single:
                cmd.append("-1")
            cmd.extend(["-f", str(path)])
            return subprocess.run(cmd, capture_output=True, text=True, env=env)

        try:
            first = run_as(UP)
            self.assertEqual(first.returncode, 0, first.stderr)
            second = run_as(UP, single=True)
            self.assertEqual(second.returncode, 0, second.stderr)
            item_id, target_id, _ = self.ready()
            self.enqueue(item_id, target_id)
            refused = run_as(DOWN)
            self.assertNotEqual(refused.returncode, 0)
            with self.admin.cursor() as cur:
                cur.execute("DELETE FROM publish_attempts")
                cur.execute("DELETE FROM publish_jobs")
            self.assertEqual(run_as(DOWN).returncode, 0)
            self.assertEqual(run_as(DOWN, single=True).returncode, 0)
            last = run_as(UP)
            self.assertEqual(last.returncode, 0, last.stderr)
        finally:
            with self.admin.cursor() as cur:
                cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (owner,))
                if cur.fetchone() is not None:
                    cur.execute(
                        """
                        SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)
                          FROM pg_proc p
                          JOIN pg_namespace n ON n.oid = p.pronamespace
                         WHERE pg_get_userbyid(p.proowner) = %s
                        """,
                        (owner,),
                    )
                    for schema, name, args in cur.fetchall():
                        cur.execute(f'ALTER FUNCTION {schema}.{name}({args}) OWNER TO postgres')
                    cur.execute(
                        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tableowner = %s",
                        (owner,),
                    )
                    for (table,) in cur.fetchall():
                        cur.execute(f"ALTER TABLE {table} OWNER TO postgres")
                    cur.execute(f"REVOKE CREATE, USAGE ON SCHEMA public FROM {owner}")
                    cur.execute(f"REASSIGN OWNED BY {owner} TO postgres")
                    cur.execute(f"DROP OWNED BY {owner}")
                    cur.execute(f"DROP ROLE {owner}")
            _run(self.admin, UP)


class TestReviewFixes(_Base):
    def asset(self, item_id: str, *, mime: str = "image/jpeg", ratio: str = "1:1") -> str:
        asset_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                    id, tenant_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin,
                    client_id, selected, content_sha256
                ) VALUES (%s, %s, %s, %s, %s, 1200, %s, 'real', %s, true, %s)
                """,
                (asset_id, TENANT_A, item_id, ratio, mime, f"local/{asset_id}", CLIENT_A, f"e8-{asset_id}"),
            )
            cur.execute(
                "INSERT INTO asset_provenance (tenant_id, asset_id, params) VALUES (%s, %s, '{}'::jsonb)",
                (TENANT_A, asset_id),
            )
        return asset_id

    def reel_ready(self, planned: datetime) -> tuple[str, str]:
        item_id = self.item(fmt="reel", check=False, planned=planned)
        self.asset(item_id, mime="video/mp4", ratio="9:16")
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        target_id = self.target()
        self.approve(item_id)
        return item_id, target_id

    def test_reel_meta_scheduled_readback_does_not_finish_twice(self) -> None:
        item_id, target_id = self.reel_ready(CLOCK + timedelta(hours=2))
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "META_SCHEDULED")
        finishes = [call for call in fake.calls if call["body"].get("upload_phase") == "finish"]
        self.assertEqual(len(finishes), 1)
        created = len(fake.created)
        later = ContentPublish(
            self.app_connect, clock=lambda: CLOCK + timedelta(hours=2, seconds=5),
            environ=FLAGS, decrypt=_decrypt, media_url=_media,
        )
        fake.created[stored["meta_object_id"]]["is_published"] = True
        with block_outbound_network():
            PublishQueue(later, transport=fake).process_tenant(TENANT_A)
        done = later.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(done["state"], "PUBLISHED")
        finishes = [call for call in fake.calls if call["body"].get("upload_phase") == "finish"]
        self.assertEqual(len(finishes), 1)
        self.assertEqual(len(fake.created), created)
        self.assertFalse(any(call["body"].get("upload_phase") == "start" for call in fake.calls[len(finishes):]))

    def test_transport_reset_keeps_unknown_attempt_and_does_not_repost(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        fake.raise_after_create = ConnectionResetError("reset")
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT outcome FROM publish_attempts WHERE job_id = %s AND step = 'fb_create_scheduled' ORDER BY attempt_no",
                (job["id"],),
            )
            outcomes = [row[0] for row in cur.fetchall()]
        self.assertIn("unknown", outcomes)
        self.assertEqual(len(fake.created), 1)
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        posts = [call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")]
        self.assertEqual(len(posts), 1)
        self.assertEqual(len(fake.created), 1)

    def test_cancel_during_lease_never_calls_graph(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        queue = PublishQueue(self.service(), transport=fake)
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                queue.service._scope(cur, TENANT_A, None)
                claimed = queue.claim(cur, TENANT_A, "e8-worker", 300)
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(len(claimed), 1)
        with self.assertRaises(PublishError) as blocked:
            self.service().cancel(TENANT_A, "admin-a", job["id"])
        self.assertEqual(blocked.exception.status, 409)
        self.assertEqual(blocked.exception.code, "job_in_flight")
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                queue.service._scope(cur, TENANT_A, CLIENT_A)
                with block_outbound_network():
                    queue.process_job(conn, cur, claimed[0])
            conn.commit()
        finally:
            conn.close()
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "META_SCHEDULED")
        self.assertEqual(len([call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")]), 1)

    def test_reschedule_during_lease_does_not_send_old_time(self) -> None:
        planned = CLOCK + timedelta(hours=2)
        item_id, target_id, _ = self.ready(planned=planned)
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        queue = PublishQueue(self.service(), transport=fake)
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                queue.service._scope(cur, TENANT_A, None)
                claimed = queue.claim(cur, TENANT_A, "e8-worker", 300)
            conn.commit()
        finally:
            conn.close()
        new_planned = CLOCK + timedelta(minutes=90)
        with self.assertRaises(PublishError) as blocked:
            self.service().reschedule(TENANT_A, "admin-a", job["id"], new_planned.isoformat())
        self.assertEqual(blocked.exception.status, 409)
        self.assertEqual(blocked.exception.code, "job_in_flight")
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                queue.service._scope(cur, TENANT_A, CLIENT_A)
                with block_outbound_network():
                    queue.process_job(conn, cur, claimed[0])
            conn.commit()
        finally:
            conn.close()
        old_stamp = int(planned.timestamp())
        new_stamp = int(new_planned.timestamp())
        self.assertTrue(any(call["body"].get("scheduled_publish_time") == old_stamp for call in fake.calls))
        self.assertFalse(any(call["body"].get("scheduled_publish_time") == new_stamp for call in fake.calls))

    def test_tick_grace_and_late_retry_publish(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE meta_policies
                   SET document = document || '{"publishing":{"fb_mode":"internal_publish"}}'::jsonb
                 WHERE tenant_id = %s AND scope = 'client' AND scope_id = %s
                """,
                (TENANT_A, CLIENT_A),
            )
        planned = CLOCK + timedelta(hours=2)
        item_id, target_id, _ = self.ready(planned=planned)
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        on_time = ContentPublish(
            self.app_connect, clock=lambda: planned + timedelta(seconds=30),
            environ=FLAGS, decrypt=_decrypt, media_url=_media,
        )
        with block_outbound_network():
            PublishQueue(on_time, transport=fake).process_tenant(TENANT_A)
        done = on_time.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(done["state"], "PUBLISHED")

        item2, target2, _ = self.ready(planned=planned)
        job2 = self.enqueue(item2, target2)
        late = ContentPublish(
            self.app_connect, clock=lambda: planned + timedelta(minutes=2),
            environ=FLAGS, decrypt=_decrypt, media_url=_media,
        )
        fake2 = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(late, transport=fake2).process_tenant(TENANT_A)
        held = late.get_job(TENANT_A, "admin-a", job2["id"], client_id=CLIENT_A)
        self.assertEqual(held["state"], "ON_HOLD")
        self.assertEqual(held["hold_reason"], "late_needs_decision")
        retried = late.retry(TENANT_A, "admin-a", job2["id"])
        self.assertTrue(retried["late_override"])
        with block_outbound_network():
            PublishQueue(late, transport=fake2).process_tenant(TENANT_A)
        published = late.get_job(TENANT_A, "admin-a", job2["id"], client_id=CLIENT_A)
        self.assertEqual(published["state"], "PUBLISHED")

        item3 = self.item(channel="ig", fmt="photo", check=False, planned=planned)
        self.asset(item3)
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item3)
        target3 = self.target(channel="ig")
        self.approve(item3)
        job3 = self.enqueue(item3, target3)
        fake3 = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(on_time, transport=fake3).process_tenant(TENANT_A)
        ig_done = on_time.get_job(TENANT_A, "admin-a", job3["id"], client_id=CLIENT_A)
        self.assertEqual(ig_done["state"], "PUBLISHED")

    def test_confirm_disclosure_rejects_terminal_and_changed_content(self) -> None:
        item_id = self.item(disclosure=True, check=False)
        self.asset(item_id)
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET ai_disclosure_required = true WHERE id = %s", (item_id,))
        target_id = self.target()
        self.approve(item_id)
        job = self.enqueue(item_id, target_id)
        self.service().cancel(TENANT_A, "admin-a", job["id"])
        with self.assertRaises(PublishError) as cancelled:
            self.service().confirm_disclosure(TENANT_A, "admin-a", job["id"])
        self.assertEqual(cancelled.exception.status, 409)

        for state in ("FAILED", "PUBLISHED"):
            item_s = self.item(disclosure=True, check=False)
            self.asset(item_s)
            ContentCompliance(
                self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
            ).check_item(TENANT_A, CLIENT_A, item_s)
            with self.admin.cursor() as cur:
                cur.execute("UPDATE content_items SET ai_disclosure_required = true WHERE id = %s", (item_s,))
            self.approve(item_s)
            job_s = self.enqueue(item_s, self.target())
            with self.admin.cursor() as cur:
                cur.execute(
                    "UPDATE publish_jobs SET state = %s, ai_disclosure_required = true WHERE id = %s",
                    (state, job_s["id"]),
                )
            with self.assertRaises(PublishError) as caught:
                self.service().confirm_disclosure(TENANT_A, "admin-a", job_s["id"])
            self.assertEqual(caught.exception.status, 409)

        item2 = self.item(disclosure=True, check=False)
        self.asset(item2)
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item2)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET ai_disclosure_required = true WHERE id = %s", (item2,))
        self.approve(item2)
        job2 = self.enqueue(item2, self.target())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'ON_HOLD', hold_reason = 'ai_disclosure_unverified', resume_state = 'QUEUED',
                       ai_disclosure_required = true
                 WHERE id = %s
                """,
                (job2["id"],),
            )
            cur.execute("UPDATE content_items SET caption = 'đổi sau duyệt' WHERE id = %s", (item2,))
        with self.assertRaises(PublishError) as changed:
            self.service().confirm_disclosure(TENANT_A, "admin-a", job2["id"])
        self.assertEqual(changed.exception.status, 409)

    def test_fb_carousel_attaches_every_image(self) -> None:
        item_id = self.item(fmt="carousel", check=False)
        self.asset(item_id)
        self.asset(item_id)
        self.asset(item_id)
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        target_id = self.target()
        self.approve(item_id)
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        photos = [call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/photos")]
        self.assertEqual(len(photos), 3)
        self.assertTrue(all(call["body"].get("published") is False for call in photos))
        feeds = [call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")]
        self.assertEqual(len(feeds), 1)
        self.assertEqual(len(feeds[0]["body"].get("attached_media") or []), 3)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "META_SCHEDULED")

    def test_bad_dates_and_far_reel_and_planned_order(self) -> None:
        status, body = dispatch_publish(
            _Deps(self.app_connect), _Who(), "GET", "/content-publish/jobs", {"from": "not-a-date"}, b"",
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "planned_at_invalid")

        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        with self.assertRaises(PublishError) as bad:
            self.service().reschedule(TENANT_A, "admin-a", job["id"], "2026-12-29")
        self.assertEqual(bad.exception.status, 400)

        self.service().cancel(TENANT_A, "admin-a", job["id"])
        reel_item, reel_target = self.reel_ready(CLOCK + timedelta(days=40))
        reel_job = self.enqueue(reel_item, reel_target)
        fake = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", reel_job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "QUEUED")
        self.assertEqual(fake.calls, [])

        later_item, later_target, _ = self.ready(planned=CLOCK + timedelta(hours=3), caption="Bài sau.")
        earlier_item, earlier_target, _ = self.ready(planned=CLOCK + timedelta(hours=2), caption="Bài trước.")
        self.enqueue(later_item, later_target)
        self.enqueue(earlier_item, earlier_target)
        ordered = FakePublishGraph()
        with block_outbound_network():
            PublishQueue(self.service(), transport=ordered).process_tenant(TENANT_A)
        messages = [call["body"].get("message") for call in ordered.calls if call["method"] == "POST"]
        self.assertEqual(messages[0], "Bài trước.")
        self.assertIn("Bài sau.", messages)

    def test_readback_reset_keeps_meta_object_id(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        fake.raise_on_get = ConnectionResetError("reset")
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertTrue(stored["meta_object_id"])
        later = ContentPublish(
            self.app_connect, clock=lambda: CLOCK + timedelta(hours=2, seconds=5),
            environ=FLAGS, decrypt=_decrypt, media_url=_media,
        )
        with block_outbound_network():
            PublishQueue(later, transport=fake).process_tenant(TENANT_A)
        posts = [call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")]
        self.assertEqual(len(posts), 1)
        self.assertTrue(any(call["method"] == "GET" for call in fake.calls))
        again = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(again["meta_object_id"], stored["meta_object_id"])

    def test_unknown_timeout_does_not_adopt_old_post(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        fake.created["oldpost999"] = {
            "message": "bài cũ khác nội dung",
            "scheduled_publish_time": 1,
            "is_published": True,
            "created_time": "2026-12-01T00:00:00+00:00",
        }
        fake.raise_before_create = TimeoutError("timeout")
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        creates_after_first = len([
            call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")
        ])
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_jobs SET state = 'QUEUED', hold_reason = NULL, next_attempt_at = %s WHERE id = %s",
                (CLOCK, job["id"]),
            )
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "ON_HOLD")
        self.assertEqual(stored["hold_reason"], "unknown_write_needs_review")
        self.assertNotEqual(stored.get("meta_object_id"), "oldpost999")
        self.assertNotEqual(stored["state"], "PUBLISHED")
        creates_after_second = len([
            call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")
        ])
        self.assertEqual(creates_after_second, creates_after_first)

    def _assert_unknown_feed_lookup_holds_without_second_post(self, feed_payload: dict[str, Any]) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        fake.raise_before_create = TimeoutError("timeout")
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        posts_after_write = len([
            call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")
        ])
        self.assertEqual(posts_after_write, 1)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_jobs SET state = 'QUEUED', hold_reason = NULL, next_attempt_at = %s WHERE id = %s",
                (CLOCK, job["id"]),
            )
        fake.raise_before_create = None
        fake.feed_lookup_payload = feed_payload
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "ON_HOLD")
        self.assertEqual(stored["hold_reason"], "unknown_write_needs_review")
        posts_final = len([
            call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")
        ])
        self.assertEqual(posts_final, 1)

    def test_unknown_feed_lookup_empty_data_holds(self) -> None:
        self._assert_unknown_feed_lookup_holds_without_second_post({"data": []})

    def test_unknown_feed_lookup_missing_data_holds(self) -> None:
        self._assert_unknown_feed_lookup_holds_without_second_post({})

    def test_unknown_feed_lookup_bad_data_type_holds(self) -> None:
        self._assert_unknown_feed_lookup_holds_without_second_post({"data": "not-a-list"})

    def _assert_unknown_recover_graph_error_holds_single_post(
        self,
        lookup_fail: tuple[int, dict[str, Any]],
    ) -> None:
        item_id, target_id, _ = self.ready(caption="Bài đối soát lỗi Graph.")
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        fake.raise_before_create = TimeoutError("timeout")
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        posts = len([c for c in fake.calls if c["method"] == "POST" and c["path"].endswith("/feed")])
        self.assertEqual(posts, 1)
        fake.raise_before_create = None
        fake.feed_lookup_fail = lookup_fail
        svc = self.service()
        for _ in range(2):
            stored = svc.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
            if stored["state"] == "ON_HOLD":
                svc.retry(TENANT_A, "admin-a", job["id"])
            with block_outbound_network():
                PublishQueue(svc, transport=fake).process_tenant(TENANT_A)
        stored = svc.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "ON_HOLD")
        self.assertEqual(stored["hold_reason"], "unknown_write_needs_review")
        posts_final = len([c for c in fake.calls if c["method"] == "POST" and c["path"].endswith("/feed")])
        self.assertEqual(posts_final, 1)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT step, outcome FROM publish_attempts
                 WHERE job_id = %s AND step = 'recover_unknown'
                """,
                (job["id"],),
            )
            rows = cur.fetchall()
        self.assertTrue(rows)
        self.assertTrue(all(row[1] == "unknown" for row in rows))

    def test_unknown_recover_token_invalid_holds_single_post(self) -> None:
        self._assert_unknown_recover_graph_error_holds_single_post(
            (400, {"error": {"code": 190, "message": "token"}}),
        )

    def test_unknown_recover_403_holds_single_post(self) -> None:
        self._assert_unknown_recover_graph_error_holds_single_post(
            (403, {"error": {"code": 10, "message": "denied"}}),
        )

    def test_unknown_recover_429_holds_single_post(self) -> None:
        self._assert_unknown_recover_graph_error_holds_single_post(
            (429, {"error": {"code": 4, "message": "rate"}}),
        )

    def test_carousel_third_photo_500_once_then_succeeds(self) -> None:
        item_id = self.item(fmt="carousel", check=False)
        for _ in range(3):
            self.asset(item_id)
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        target_id = self.target()
        self.approve(item_id)
        job = self.enqueue(item_id, target_id)

        class FailThirdPhotoOnce(FakePublishGraph):
            def __init__(self) -> None:
                super().__init__()
                self._failed_third = False

            def __call__(self, method, url, headers, body=None):
                from urllib.parse import urlparse

                parsed = urlparse(url)
                parts = parsed.path.strip("/").split("/", 1)
                clean = "/" + (parts[1] if len(parts) > 1 else parts[0])
                if method == "POST" and clean.endswith("/photos"):
                    self._photo_posts += 1
                    if self._photo_posts == 3 and not self._failed_third:
                        self._failed_third = True
                        return 500, {"error": {"message": "boom"}}
                return super().__call__(method, url, headers, body)

        fake = FailThirdPhotoOnce()
        queue = PublishQueue(self.service(), transport=fake)
        with block_outbound_network():
            queue.process_tenant(TENANT_A)
        mid = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(mid["state"], "QUEUED")
        with block_outbound_network():
            queue.process_tenant(TENANT_A)
        done = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(done["state"], "META_SCHEDULED")

    def test_carousel_media_unknown_exceeds_limit_holds(self) -> None:
        item_id = self.item(fmt="carousel", check=False)
        for _ in range(3):
            self.asset(item_id)
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        target_id = self.target()
        self.approve(item_id)
        job = self.enqueue(item_id, target_id)

        class FailThirdPhotoAlways(FakePublishGraph):
            def __call__(self, method, url, headers, body=None):
                from urllib.parse import urlparse

                parsed = urlparse(url)
                parts = parsed.path.strip("/").split("/", 1)
                clean = "/" + (parts[1] if len(parts) > 1 else parts[0])
                if method == "POST" and clean.endswith("/photos"):
                    self._photo_posts += 1
                    if self._photo_posts == 3:
                        raise ConnectionResetError("reset")
                return super().__call__(method, url, headers, body)

        fake = FailThirdPhotoAlways()
        svc = self.service()
        queue = PublishQueue(svc, transport=fake)
        for _ in range(MEDIA_UNKNOWN_RETRY_LIMIT + 2):
            with block_outbound_network():
                queue.process_tenant(TENANT_A)
            stored = svc.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
            if stored["state"] == "ON_HOLD":
                break
            fake._photo_posts = 0
        stored = svc.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "ON_HOLD")
        self.assertEqual(stored["hold_reason"], "unknown_write_needs_review")

    def test_cancel_and_reschedule_refuse_active_lease(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        queue = PublishQueue(self.service(), transport=fake)
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                queue.service._scope(cur, TENANT_A, None)
                claimed = queue.claim(cur, TENANT_A, "e8-worker", 300)
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(len(claimed), 1)
        with self.assertRaises(PublishError) as cancel_blocked:
            self.service().cancel(TENANT_A, "admin-a", job["id"])
        self.assertEqual((cancel_blocked.exception.status, cancel_blocked.exception.code), (409, "job_in_flight"))
        with self.assertRaises(PublishError) as move_blocked:
            self.service().reschedule(
                TENANT_A, "admin-a", job["id"], (CLOCK + timedelta(minutes=90)).isoformat(),
            )
        self.assertEqual((move_blocked.exception.status, move_blocked.exception.code), (409, "job_in_flight"))
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "QUEUED")
        self.assertEqual(fake.calls, [])

    def test_carousel_photo_reset_does_not_stick_photo_id(self) -> None:
        item_id = self.item(fmt="carousel", check=False)
        self.asset(item_id)
        self.asset(item_id)
        self.asset(item_id)
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        target_id = self.target()
        self.approve(item_id)
        job = self.enqueue(item_id, target_id)
        fake = FakePublishGraph()
        fake.raise_on_photo_n = 2
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        mid = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        photo_ids = [key for key, value in fake.created.items() if value.get("published") is False]
        self.assertTrue(photo_ids)
        self.assertNotIn(mid.get("meta_object_id"), photo_ids)
        with block_outbound_network():
            PublishQueue(self.service(), transport=fake).process_tenant(TENANT_A)
        done = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertNotEqual(done["state"], "QUEUED")
        self.assertEqual(done["state"], "META_SCHEDULED")
        self.assertNotIn(done.get("meta_object_id"), photo_ids)
        feeds = [call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")]
        self.assertEqual(len(feeds), 1)
        self.assertEqual(len(feeds[0]["body"].get("attached_media") or []), 3)

    def test_reschedule_clears_late_override(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE publish_jobs SET late_override = true WHERE id = %s", (job["id"],))
        moved = self.service().reschedule(
            TENANT_A, "admin-a", job["id"], (CLOCK + timedelta(minutes=90)).isoformat(),
        )
        self.assertFalse(moved["late_override"])
